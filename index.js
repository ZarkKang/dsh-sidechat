/**
 * dsh-sidechat —— 宿主半边。
 *
 * 只做两件事：
 *   1. `GET  /plugins/dsh-sidechat/api/models`：把宿主已注册的 provider / model
 *      目录交给右侧栏面板做模型选择，并附带当前默认模型。
 *   2. `POST /plugins/dsh-sidechat/api/chat`：用宿主自己的 `ctx.llm` 流式调用
 *      当前登录账号的模型，把增量以 SSE 下发给面板。浏览器侧永远拿不到任何凭据。
 *
 * 不依赖 `@deepseek-ai/*` 的任何运行时导出：插件装在 profile 的 node_modules
 * 之外，只有 ctx 上的服务是稳定契约。消息对象按 dsh-llm 的 Message 纯数据形状
 * 构造（id / role / content / source），避免跨包 import 解析失败。
 */

import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

/** 本插件所有路由的共同前缀（必须比 client-modules 占用的 `/plugins` 更长）。 */
const BASE = '/plugins/dsh-sidechat'
const MODELS_PATH = `${BASE}/api/models`
const CHAT_PATH = `${BASE}/api/chat`
const PRESETS_PATH = `${BASE}/api/presets`
const CLOSE_PATH = `${BASE}/api/close`
const LOGO_PATH = `${BASE}/api/logo.svg`

/** 仓库自带的 DeepSeek 鲸鱼标记（与 DSH 前端同一资产）。 */
const LOGO_FILE = fileURLToPath(new URL('./assets/logo.svg', import.meta.url))

/** 请求体上限：侧栏对话只发文本，1MB 足以覆盖长选区。 */
const MAX_BODY_BYTES = 1024 * 1024
/** 最多回放的历史消息条数：侧栏是轻量对话，不做长上下文管理。 */
const MAX_HISTORY = 60

/** 侧栏助手的人设：简短、直接，能理解“这是我在界面上选中的内容”。 */
const SYSTEM_PROMPT = [
  '你是 DeepSeek Harness 右侧栏里的对话助手。',
  '回答要简洁、直接，默认使用中文（用户使用其他语言时跟随用户）。',
  '用户可能把界面上选中的文字发给你，请在回答中结合这段内容。',
].join('\n')

/** 一个面板会话最多同时保留几个 Agent（超出后按最久未用拆掉）。 */
const MAX_AGENT_SESSIONS = 6
/** 走预设时单轮的最长等待：预设可能带工具，卡住时要能主动收尾。 */
const AGENT_TURN_TIMEOUT_MS = 120000
/** 预设 id 的合法形状：只允许标识符字符，避免拼进会话元数据时出问题。 */
const PRESET_ID_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * 历史对话压成一段纯文本：走预设时新会话拿不到旧会话的持久历史，
 * 用一条注入消息把上下文补回去（不唤醒驱动器，落在下一个步骤）。
 * @param {Array<{role: string, content: string}>} turns 除最后一条以外的历史
 * @returns {string} 供模型阅读的历史记录
 */
export const renderHistory = (turns) => {
  const lines = []
  for (const turn of turns) {
    const text = typeof turn?.content === 'string' ? turn.content.trim() : ''
    if (text === '') continue
    lines.push(`${turn.role === 'assistant' ? '助手' : '用户'}：${text}`)
  }
  if (lines.length === 0) return ''
  return [
    '以下是这段对话此前的记录，仅供参考，不要复述，也不要把它当成新的用户请求：',
    '',
    ...lines,
  ].join('\n')
}

/**
 * 从会话日志里取最后一条 assistant 文本。
 * 流式事件偶尔收不到（或被 scope 过滤掉），用它能兜住「其实有回答」的情况。
 * @param {unknown} events 会话事件数组
 * @returns {string} 文本；没有则空串
 */
export const lastAssistantText = (events) => {
  if (!Array.isArray(events)) return ''
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event === null || typeof event !== 'object' || event.type !== 'assistant/message') continue
    const parts = event.data?.message?.content
    if (!Array.isArray(parts)) continue
    let text = ''
    for (const part of parts) {
      if (part?.type === 'text' && typeof part.text === 'string') text += part.text
    }
    if (text.trim() !== '') return text
  }
  return ''
}

/**
 * 读 agent 会话里的事件；不同版本可能暴露成方法或属性，逐个试。
 * @param {unknown} agent Agent 实例
 * @returns {Array<object> | undefined} 事件数组
 */
const sessionEventsOf = (agent) => {
  const session = agent?.session
  if (session === undefined || session === null) return undefined
  for (const key of ['transcript', 'events', 'log']) {
    try {
      const value = session[key]
      const list = typeof value === 'function' ? value.call(session) : value
      if (Array.isArray(list)) return list
    } catch {
      // 这个读法不可用：换下一个。
    }
  }
  return undefined
}

/**
 * 把注册表返回的预设整理成面板需要的形状。
 * @param {unknown} roster `remoteExportList()` 的返回值
 * @returns {Array<{id: string, name: string, description: string, isDefault: boolean, broken: string | null}>}
 */
export const describePresets = (roster) => {
  const list = Array.isArray(roster?.presets) ? roster.presets : []
  return list
    .filter((row) => row !== null && typeof row === 'object' && typeof row.id === 'string')
    .map((row) => ({
      id: row.id,
      name: typeof row.name === 'string' && row.name !== '' ? row.name : row.id,
      description: typeof row.description === 'string' ? row.description : '',
      isDefault: row.isDefault === true,
      broken: typeof row.broken === 'string' ? row.broken : null,
    }))
}

/** 写一个 JSON 响应；所有控制面接口共用。 */
const sendJson = (res, status, body) => {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(text)),
    'cache-control': 'no-store',
  })
  res.end(text)
}

/**
 * 读请求体，带上限。
 * 超限时只停止累积并 reject，不 destroy socket —— 调用方还要回 413。
 */
const readBody = (req, limit) =>
  new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let done = false
    req.on('data', (chunk) => {
      if (done) return
      size += chunk.length
      if (size > limit) {
        done = true
        chunks.length = 0
        reject(Object.assign(new Error('payload too large'), { code: 'TOO_LARGE' }))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (!done) resolve(Buffer.concat(chunks))
    })
    req.on('error', (error) => {
      if (!done) {
        done = true
        reject(error)
      }
    })
  })

/**
 * 判定请求是否来自本机页面：
 * Host 必须是环回地址（防 DNS rebinding），带 Origin 时必须与本站一致（防跨站 POST）。
 */
const isLocalTrusted = (req, expectedOrigin) => {
  const host = req.headers.host
  if (typeof host !== 'string') return false
  const hostname = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.split(':')[0]
  const loopback =
    hostname === 'localhost' ||
    hostname === '[::1]' ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname)
  if (!loopback) return false
  const origin = req.headers.origin
  if (origin !== undefined && origin !== expectedOrigin) return false
  const site = req.headers['sec-fetch-site']
  if (typeof site === 'string' && site !== 'same-origin' && site !== 'none') return false
  return true
}

const errorMessage = (error) => (error instanceof Error ? error.message : String(error))

/**
 * 对外只暴露固定文案：上游错误细节留在宿主日志里，避免把账号/内部信息带回页面。
 * @param {unknown} error 上游异常
 * @returns {{code: string, message: string}} 固定错误码与文案
 */
const publicError = (error) => {
  const raw = `${error?.code ?? ''} ${errorMessage(error)}`.toLowerCase()
  if (/auth|401|403|unauthorized|credentials|login/.test(raw)) {
    return { code: 'AUTH', message: '账号鉴权失败，请在 DSH 中重新登录后重试' }
  }
  if (/rate|429|too many|quota|limit/.test(raw)) {
    return { code: 'RATE_LIMIT', message: '请求过于频繁或额度不足，请稍后重试' }
  }
  if (/abort|cancel/.test(raw)) {
    return { code: 'ABORTED', message: '已停止' }
  }
  return { code: 'UPSTREAM', message: '模型调用失败，请稍后重试' }
}

/**
 * 浏览器侧消息 → dsh-llm 的 Message 纯数据形状。
 * @param {unknown} input 浏览器传来的 `[{role, content}]`
 * @param {string} provider 本次调用的 provider 路由
 * @param {string} model 本次调用的模型 id
 * @returns {Array<object>} 可直接交给 ctx.llm.stream 的消息数组
 */
export const toProviderMessages = (input, provider, model) => {
  const list = Array.isArray(input) ? input.slice(-MAX_HISTORY) : []
  const messages = []
  for (const item of list) {
    if (item === null || typeof item !== 'object') continue
    const role = item.role === 'assistant' ? 'assistant' : 'user'
    const text = typeof item.content === 'string' ? item.content : ''
    if (text === '') continue
    messages.push({
      id: randomUUID(),
      role,
      content: [{ type: 'text', text }],
      source: role === 'assistant'
        ? { kind: 'model', provider, model }
        : { kind: 'user' },
    })
  }
  return messages
}

export const name = 'dsh-sidechat'

/** webServer 注册路由；llm 提供账号模型调用。 */
export const inject = ['webServer', 'llm']

/**
 * 注册本插件的全部路由。
 * @param {object} ctx cordis 上下文
 */
export function apply(ctx) {
  /**
   * 读宿主当前的默认模型选择。
   * `agentDefaultModel` 不是必选依赖：取不到时回退到账号路由的常用模型。
   */
  const readDefaults = () => {
    try {
      const service = ctx.get('agentDefaultModel')
      const selection = service && typeof service.currentSelection === 'function'
        ? service.currentSelection()
        : undefined
      if (selection && typeof selection.provider === 'string' && typeof selection.model === 'string') {
        return selection
      }
    } catch {
      // 设置服务尚未就绪：按未知处理。
    }
    return undefined
  }

  /** 列表里挑默认值：优先宿主默认，其次账号路由。 */
  const resolutionOf = (payload) => {
    const fallback = readDefaults()
    const provider = typeof payload?.provider === 'string' && payload.provider !== ''
      ? payload.provider
      : fallback?.provider ?? 'deepseek-account'
    const model = typeof payload?.model === 'string' && payload.model !== ''
      ? payload.model
      : fallback?.model ?? 'deepseek-flash'
    return { provider, model }
  }

  // ── 预设（Agent 运行）──────────────────────────────────────────────────────

  /** 面板会话 id → 这个会话复用的 DSH Agent，走预设时才建立。 */
  const agentSessions = new Map()

  /**
   * 读一个宿主服务。
   * 隔离 scope 里读不到时 cordis 可能抛错而不是返回 undefined，这里统一兜住。
   * @param {string} serviceName 服务名
   * @returns {unknown} 找到的服务，或 undefined
   */
  const lookupService = (serviceName) => {
    try {
      return ctx.get(serviceName)
    } catch {
      return undefined
    }
  }

  /** 读取按预设运行所需的服务；缺哪个一并记下来，方便页面显示原因。 */
  const agentRuntime = () => {
    const agents = lookupService('agents')
    const presets = lookupService('agentPresets')
    const missing = []
    if (agents === undefined) missing.push('agents')
    if (presets === undefined) missing.push('agentPresets')
    return { agents, presets, missing }
  }

  /**
   * 拆掉一个面板会话对应的 Agent。
   * Agent 的会话是 `origin: 'side'`，不会出现在宿主会话列表里，拆掉即可回收。
   * @param {string} conversationId 面板会话 id
   */
  const disposeAgent = async (conversationId) => {
    const entry = agentSessions.get(conversationId)
    if (entry === undefined) return
    agentSessions.delete(conversationId)
    try {
      await entry.handle.dispose()
    } catch (error) {
      ctx.logger?.warn?.(`dsh-sidechat: dispose agent failed: ${errorMessage(error)}`)
    }
  }

  /** 超过上限时先拆最久没用到的那个，避免面板开很多会话后挂着大量 Agent。 */
  const trimAgentSessions = async () => {
    while (agentSessions.size > MAX_AGENT_SESSIONS) {
      const oldest = agentSessions.keys().next()
      if (oldest.done === true) return
      await disposeAgent(oldest.value)
    }
  }

  const presetsHandler = async (req, res) => {
    if (!isLocalTrusted(req, ctx.webServer.getOrigin())) {
      sendJson(res, 403, { error: { message: 'dsh-sidechat: untrusted origin' } })
      return
    }
    const runtime = agentRuntime()
    if (runtime.missing.length > 0) {
      const detail = `宿主缺少服务：${runtime.missing.join(' / ')}`
      ctx.logger?.warn?.(`dsh-sidechat: presets unavailable (${detail})`)
      sendJson(res, 200, { available: false, presets: [], detail })
      return
    }
    try {
      const roster = await runtime.presets.remoteExportList()
      sendJson(res, 200, { available: true, presets: describePresets(roster) })
    } catch (error) {
      const detail = `预设目录读取失败：${errorMessage(error)}`
      ctx.logger?.warn?.(`dsh-sidechat: ${detail}`)
      sendJson(res, 200, { available: false, presets: [], detail })
    }
  }

  const closeHandler = async (req, res) => {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: { message: 'dsh-sidechat: method not allowed' } })
      return
    }
    if (!isLocalTrusted(req, ctx.webServer.getOrigin())) {
      sendJson(res, 403, { error: { message: 'dsh-sidechat: untrusted origin' } })
      return
    }
    let payload
    try {
      payload = JSON.parse((await readBody(req, 4096)).toString('utf8'))
    } catch {
      sendJson(res, 400, { error: { message: '请求格式不正确' } })
      return
    }
    const conversationId = typeof payload?.conversationId === 'string' ? payload.conversationId : ''
    if (conversationId !== '') await disposeAgent(conversationId)
    sendJson(res, 200, { ok: true })
  }

  /**
   * 用一个预设跑一轮：建（或复用）一个 side 会话，把用户消息送进 Agent，
   * 把流式增量转发成 SSE。
   * @param {object} input 本次请求的上下文
   * @param {string} input.conversationId 面板会话 id
   * @param {string} input.preset 预设 id
   * @param {string} input.provider provider 路由
   * @param {string} input.model 模型 id
   * @param {string | undefined} input.reasoningEffort 推理档位
   * @param {Array<{role: string, content: string}>} input.turns 面板里的完整消息
   * @param {(event: object) => void} input.send SSE 发送函数
   * @param {AbortController} input.controller 浏览器断开的信号
   */
  const runPresetTurn = async ({
    conversationId,
    preset,
    provider,
    model,
    reasoningEffort,
    turns,
    send,
    controller,
  }) => {
    const runtime = agentRuntime()
    if (runtime.missing.length > 0) {
      send({ type: 'error', code: 'NO_RUNTIME', message: '宿主没有提供 Agent 预设能力' })
      return
    }

    let entry = agentSessions.get(conversationId)
    // 会话里换预设：Agent 一旦开跑就锁定组合，只能换一个新的 side 会话。
    if (entry !== undefined && entry.preset !== preset) {
      await disposeAgent(conversationId)
      entry = undefined
    }

    if (entry === undefined) {
      const agentOptions = { provider, model }
      if (reasoningEffort !== undefined) agentOptions.reasoningEffort = reasoningEffort
      try {
        const handle = await runtime.agents.create({
          sessionId: `sidechat-${randomUUID()}`,
          agentOptions,
          // side 会话不进宿主的会话列表，也不会被自动恢复。
          meta: { origin: 'side', agentPreset: preset },
          setup: async (agentCtx) => {
            await runtime.presets.mount(agentCtx, preset)
          },
        })
        entry = { handle, preset, seeded: false }
        agentSessions.set(conversationId, entry)
        await trimAgentSessions()
      } catch (error) {
        ctx.logger?.warn?.(`dsh-sidechat: create preset agent failed: ${errorMessage(error)}`)
        const publicMessage = publicError(error)
        send({ type: 'error', code: publicMessage.code, message: `预设启动失败：${publicMessage.message}` })
        return
      }
    }

    const agent = entry.handle.agent
    let gotText = false
    /** 最近一次模型请求失败的原因，用来在空结果时给出可执行的提示。 */
    let lastFailure
    const isSameAgent = (payload) => payload?.agent === agent || payload?.agent?.id === agent.id
    const onStream = (payload) => {
      if (isSameAgent(payload) !== true) return
      const frame = payload.frame
      if (frame === null || typeof frame !== 'object' || frame.type !== 'chunk') return
      const chunk = frame.chunk
      if (chunk === null || typeof chunk !== 'object') return
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string' && chunk.text !== '') {
        gotText = true
        send({ type: 'delta', text: chunk.text })
        return
      }
      if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string' && chunk.text !== '') {
        send({ type: 'reasoning', text: chunk.text })
      }
    }
    // 订阅但不改变行为：返回 undefined 表示交给后续监听器（重试策略）处理。
    const onRequestError = (payload) => {
      if (isSameAgent(payload) === true) lastFailure = payload.failure
      return undefined
    }
    const subscribe = (eventName, listener) => {
      if (typeof ctx.on !== 'function') return undefined
      try {
        return ctx.on(eventName, listener)
      } catch (error) {
        ctx.logger?.warn?.(`dsh-sidechat: subscribe ${eventName} failed: ${errorMessage(error)}`)
        return undefined
      }
    }
    const offStream = subscribe('agent/assistant-stream', onStream)
    const offFailure = subscribe('agent/request-error', onRequestError)

    const abort = () => {
      try {
        agent.cancel({ kind: 'user' })
      } catch (error) {
        ctx.logger?.warn?.(`dsh-sidechat: cancel agent failed: ${errorMessage(error)}`)
      }
    }
    controller.signal.addEventListener('abort', abort, { once: true })

    let timer
    try {
      // 新会话拿不到面板里的旧历史：用一次注入补上，不唤醒驱动器。
      if (!entry.seeded) {
        entry.seeded = true
        const history = renderHistory(turns.slice(0, -1))
        if (history !== '') {
          agent.inject({ content: [{ type: 'text', text: history }], source: { kind: 'dsh-sidechat' } })
        }
      }

      const last = turns[turns.length - 1]
      const text = typeof last?.content === 'string' ? last.content : ''
      await agent.followup({ content: [{ type: 'text', text }], source: { kind: 'user' } })

      // followup 之后的驱动器接手是异步的：先等到 running，再等完全停稳。
      for (let i = 0; i < 50 && agent.status !== 'running'; i += 1) await sleep(20)

      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => resolve('timeout'), AGENT_TURN_TIMEOUT_MS)
        timer.unref?.()
      })
      const aborted = new Promise((resolve) => {
        controller.signal.addEventListener('abort', () => resolve('aborted'), { once: true })
      })
      const outcome = await Promise.race([agent.whenIdle().then(() => 'idle'), timeout, aborted])

      if (outcome === 'timeout') {
        ctx.logger?.warn?.(`dsh-sidechat: preset turn timed out (${preset})`)
        abort()
        await disposeAgent(conversationId)
        send({ type: 'error', code: 'TIMEOUT', message: '预设响应超时（可能在等待工具审批），已停止本次请求' })
        return
      }
      if (outcome === 'aborted') return
      // 流式帧没收到时，从会话日志里补最后一轮回答，避免误报空结果。
      if (!gotText) {
        const recovered = lastAssistantText(sessionEventsOf(agent))
        if (recovered !== '') {
          gotText = true
          send({ type: 'delta', text: recovered })
        }
      }
      if (!gotText) {
        if (lastFailure !== undefined) {
          const failure = publicError({
            code: lastFailure.type ?? lastFailure.code ?? '',
            message: errorMessage(lastFailure.message ?? ''),
          })
          send({ type: 'error', code: failure.code, message: `预设调用模型失败：${failure.message}` })
          return
        }
        send({ type: 'error', code: 'EMPTY', message: '预设执行结束但没有返回文本内容' })
        return
      }
      send({ type: 'done' })
    } catch (error) {
      ctx.logger?.warn?.(`dsh-sidechat: preset turn failed: ${errorMessage(error)}`)
      const publicMessage = publicError(error)
      send({ type: 'error', code: publicMessage.code, message: `预设执行失败：${publicMessage.message}` })
    } finally {
      clearTimeout(timer)
      controller.signal.removeEventListener('abort', abort)
      if (typeof offStream === 'function') offStream()
      if (typeof offFailure === 'function') offFailure()
    }
  }

  // ── 模型目录 ──────────────────────────────────────────────────────────────

  const modelsHandler = async (_req, res) => {
    if (!isLocalTrusted(_req, ctx.webServer.getOrigin())) {
      sendJson(res, 403, { error: { message: 'dsh-sidechat: untrusted origin' } })
      return
    }
    const providers = []
    for (const info of ctx.llm.listProviders()) {
      let models = []
      try {
        models = await ctx.llm.listModels(info.id)
      } catch (error) {
        // 账号目录请求失败不影响其它 provider：该 provider 返回空列表。
        ctx.logger?.warn?.(`dsh-sidechat: listModels(${info.id}) failed: ${errorMessage(error)}`)
      }
      providers.push({
        id: info.id,
        name: info.name,
        models: models.map((model) => ({
          id: model.id,
          name: model.name,
          reasoning: model.reasoning && Array.isArray(model.reasoning.efforts) && model.reasoning.efforts.length > 0
            ? {
              efforts: model.reasoning.efforts.map((effort) => ({ id: effort.id, name: effort.name })),
              defaultEffort: model.reasoning.defaultEffort ?? null,
            }
            : null,
        })),
      })
    }
    const fallback = readDefaults()
    sendJson(res, 200, {
      providers,
      default: fallback === undefined
        ? null
        : { provider: fallback.provider, model: fallback.model, reasoningEffort: fallback.reasoningEffort ?? null },
    })
  }

  // ── 品牌标记 ──────────────────────────────────────────────────────────────

  let logoCache
  const logoHandler = async (req, res) => {
    if (!isLocalTrusted(req, ctx.webServer.getOrigin())) {
      sendJson(res, 403, { error: { message: 'dsh-sidechat: untrusted origin' } })
      return
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(res, 405, { error: { message: 'dsh-sidechat: method not allowed' } })
      return
    }
    try {
      logoCache ??= await readFile(LOGO_FILE)
      res.writeHead(200, {
        'content-type': 'image/svg+xml; charset=utf-8',
        'content-length': String(logoCache.length),
        'cache-control': 'public, max-age=86400',
      })
      if (req.method === 'HEAD') res.end()
      else res.end(logoCache)
    } catch (error) {
      ctx.logger?.warn?.(`dsh-sidechat: logo unavailable: ${errorMessage(error)}`)
      sendJson(res, 404, { error: { message: '资源不存在' } })
    }
  }

  // ── 流式对话 ──────────────────────────────────────────────────────────────

  const chatHandler = async (req, res) => {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: { message: 'dsh-sidechat: method not allowed' } })
      return
    }
    if (!isLocalTrusted(req, ctx.webServer.getOrigin())) {
      sendJson(res, 403, { error: { message: 'dsh-sidechat: untrusted origin' } })
      return
    }

    let payload
    try {
      payload = JSON.parse((await readBody(req, MAX_BODY_BYTES)).toString('utf8'))
    } catch (error) {
      const tooLarge = error?.code === 'TOO_LARGE'
      ctx.logger?.warn?.(`dsh-sidechat: bad chat request: ${errorMessage(error)}`)
      sendJson(res, tooLarge ? 413 : 400, {
        error: { message: tooLarge ? '请求体过大' : '请求格式不正确' },
      })
      return
    }

    const { provider, model } = resolutionOf(payload)
    const messages = toProviderMessages(payload?.messages, provider, model)
    if (messages.length === 0) {
      sendJson(res, 400, { error: { message: '对话内容为空' } })
      return
    }
    const reasoningEffort = typeof payload?.reasoningEffort === 'string'
      && /^[a-zA-Z0-9_-]{1,40}$/.test(payload.reasoningEffort)
      ? payload.reasoningEffort
      : undefined
    const conversationId = typeof payload?.conversationId === 'string' && payload.conversationId !== ''
      ? payload.conversationId.slice(0, 80)
      : 'default'
    const preset = typeof payload?.preset === 'string' && PRESET_ID_PATTERN.test(payload.preset)
      ? payload.preset
      : ''
    const turns = (Array.isArray(payload?.messages) ? payload.messages : [])
      .slice(-MAX_HISTORY)
      .map((turn) => ({
        role: turn?.role === 'assistant' ? 'assistant' : 'user',
        content: typeof turn?.content === 'string' ? turn.content : '',
      }))
      .filter((turn) => turn.content !== '')

    // 浏览器断开（关闭面板、点“停止”）就中断上游调用，不留悬挂连接。
    const controller = new AbortController()
    res.on('close', () => controller.abort())

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    res.flushHeaders()

    const send = (event) => {
      if (!res.writableEnded && !res.destroyed) {
        res.write(`data: ${JSON.stringify(event)}\n\n`)
      }
    }

    // 选了预设且宿主具备 Agent 能力：按预设组合跑一轮；否则维持纯模型对话。
    if (preset !== '' && agentRuntime().missing.length === 0) {
      try {
        await runPresetTurn({
          conversationId,
          preset,
          provider,
          model,
          reasoningEffort,
          turns,
          send,
          controller,
        })
      } finally {
        res.end()
      }
      return
    }

    let finished = false
    try {
      const options = {
        provider,
        model,
        messages,
        system: SYSTEM_PROMPT,
        signal: controller.signal,
      }
      if (reasoningEffort !== undefined) options.reasoningEffort = reasoningEffort
      const stream = ctx.llm.stream(options)
      for await (const chunk of stream) {
        if (chunk === null || typeof chunk !== 'object') continue
        if (chunk.type === 'text-delta' && typeof chunk.text === 'string' && chunk.text !== '') {
          send({ type: 'delta', text: chunk.text })
          continue
        }
        if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string' && chunk.text !== '') {
          send({ type: 'reasoning', text: chunk.text })
          continue
        }
        if (chunk.type === 'finish') {
          finished = true
          const reason = chunk.reason ?? {}
          if (reason.kind === 'error' || reason.kind === 'aborted') {
            ctx.logger?.warn?.(`dsh-sidechat: upstream error: ${errorMessage(reason.failure)}`)
            const publicMessage = publicError(reason.failure)
            send({ type: 'error', code: publicMessage.code, message: publicMessage.message })
          } else {
            send({ type: 'done' })
          }
        }
      }
      // 迭代器没有给出 finish（异常实现）：补一个 done，面板不会一直转圈。
      if (!finished) send({ type: 'done' })
    } catch (error) {
      ctx.logger?.warn?.(`dsh-sidechat: stream failed: ${errorMessage(error)}`)
      const publicMessage = publicError(error)
      send({ type: 'error', code: publicMessage.code, message: publicMessage.message })
    } finally {
      res.end()
    }
  }

  ctx.effect(() => {
    const disposers = [
      ctx.webServer.register({ kind: 'exact', path: MODELS_PATH, handler: modelsHandler }),
      ctx.webServer.register({ kind: 'exact', path: CHAT_PATH, handler: chatHandler }),
      ctx.webServer.register({ kind: 'exact', path: PRESETS_PATH, handler: presetsHandler }),
      ctx.webServer.register({ kind: 'exact', path: CLOSE_PATH, handler: closeHandler }),
      ctx.webServer.register({ kind: 'exact', path: LOGO_PATH, handler: logoHandler }),
    ]
    return () => {
      for (const dispose of disposers) dispose()
    }
  }, 'dsh-sidechat: routes')

  // 插件卸载（DSH 退出、热重载）时把还挂着的 Agent 一起拆掉。
  ctx.effect(() => () => {
    for (const conversationId of [...agentSessions.keys()]) {
      void disposeAgent(conversationId)
    }
  }, 'dsh-sidechat: agents')

  ctx.logger?.info?.(`dsh-sidechat: api ready at ${BASE}/api`)
}
