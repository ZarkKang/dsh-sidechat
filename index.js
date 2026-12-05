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
      ctx.webServer.register({ kind: 'exact', path: LOGO_PATH, handler: logoHandler }),
    ]
    return () => {
      for (const dispose of disposers) dispose()
    }
  }, 'dsh-sidechat: routes')

  ctx.logger?.info?.(`dsh-sidechat: api ready at ${BASE}/api`)
}
