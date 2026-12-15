import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { apply, describePresets, lastAssistantText, renderHistory, toProviderMessages } from '../index.js'

/** 一个最小的宿主：只提供 index.js 用到的契约（register / getOrigin / llm / 可选的 Agent 预设）。 */
function fakeHost({ stream, runtime }) {
  const routes = new Map()
  const host = {
    port: 0,
    routes,
    ctx: {
      webServer: {
        register(spec) {
          routes.set(spec.path, spec.handler)
          return () => routes.delete(spec.path)
        },
        getOrigin() {
          return `http://127.0.0.1:${host.port}`
        },
      },
      llm: {
        listProviders: () => [{ id: 'fake', name: 'Fake Provider' }],
        listModels: async (provider) => [{ provider, id: 'fake-1', name: 'Fake One' }],
        stream,
      },
      get(name) {
        if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'fake', model: 'fake-1' }) }
        if (runtime === undefined) return undefined
        if (name === 'agents') return runtime.agents
        if (name === 'agentPresets') return runtime.presets
        return undefined
      },
      on(name, listener) {
        if (runtime === undefined) return () => {}
        return runtime.subscribe(name, listener)
      },
      effect(fn) {
        return fn()
      },
      logger: { info() {}, warn() {} },
    },
  }
  return host
}

async function withServer(host, fn) {
  const server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0]
    const handler = host.routes.get(path)
    if (handler === undefined) {
      res.writeHead(404)
      res.end('not found')
      return
    }
    Promise.resolve(handler(req, res)).catch(() => res.destroy())
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  host.port = server.address().port
  apply(host.ctx)
  try {
    await fn(`http://127.0.0.1:${host.port}`)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

async function* okStream() {
  yield { type: 'reasoning-delta', index: 0, text: '想一想' }
  yield { type: 'text-delta', index: 1, text: '你好' }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

test('GET /models 返回 provider 目录与默认模型', async () => {
  const host = fakeHost({ stream: okStream })
  await withServer(host, async (origin) => {
    const response = await fetch(`${origin}/plugins/dsh-sidechat/api/models`)
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.providers[0].id, 'fake')
    assert.equal(body.providers[0].models[0].id, 'fake-1')
    assert.deepEqual(body.default, { provider: 'fake', model: 'fake-1', reasoningEffort: null })
  })
})

test('POST /chat 以 SSE 下发推理与正文增量', async () => {
  let received
  const host = fakeHost({
    stream: (options) => {
      received = options
      return okStream()
    },
  })
  await withServer(host, async (origin) => {
    const response = await fetch(`${origin}/plugins/dsh-sidechat/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: '你好' }] }),
    })
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/)
    const text = await response.text()
    assert.match(text, /"type":"reasoning"/)
    assert.match(text, /"type":"delta"/)
    assert.match(text, /你好/)
    assert.match(text, /"type":"done"/)
    assert.equal(received.provider, 'fake')
    assert.equal(received.model, 'fake-1')
    assert.equal(received.messages[0].role, 'user')
    assert.deepEqual(received.messages[0].content, [{ type: 'text', text: '你好' }])
  })
})

test('GET /logo.svg 返回仓库自带的品牌标记', async () => {
  const host = fakeHost({ stream: okStream })
  await withServer(host, async (origin) => {
    const response = await fetch(`${origin}/plugins/dsh-sidechat/api/logo.svg`)
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type') ?? '', /image\/svg\+xml/)
    assert.match(await response.text(), /<svg/)
  })
})

test('POST /chat 透传合法的 reasoningEffort', async () => {
  let received
  const host = fakeHost({
    stream: (options) => {
      received = options
      return okStream()
    },
  })
  await withServer(host, async (origin) => {
    await fetch(`${origin}/plugins/dsh-sidechat/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        messages: [{ role: 'user', content: 'hi' }],
        reasoningEffort: 'high',
      }),
    }).then((response) => response.text())
    assert.equal(received.reasoningEffort, 'high')
  })
})

test('POST /chat 空对话返回 400', async () => {
  const host = fakeHost({ stream: okStream })
  await withServer(host, async (origin) => {
    const response = await fetch(`${origin}/plugins/dsh-sidechat/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [] }),
    })
    assert.equal(response.status, 400)
  })
})

test('toProviderMessages 保留角色并把助手消息标记为 model 来源', () => {
  const messages = toProviderMessages([
    { role: 'user', content: '问题' },
    { role: 'assistant', content: '回答' },
  ], 'fake', 'fake-1')
  assert.equal(messages.length, 2)
  assert.deepEqual(messages[0].source, { kind: 'user' })
  assert.deepEqual(messages[1].source, { kind: 'model', provider: 'fake', model: 'fake-1' })
  assert.equal(typeof messages[0].id, 'string')
})

test('finish:error 下发错误事件而不是 done', async () => {

  const host = fakeHost({
    stream: async function* errorStream() {
      yield { type: 'finish', reason: { kind: 'error', failure: { message: '余额不足', code: 'AUTH' } } }
    },
  })
  await withServer(host, async (origin) => {
    const response = await fetch(`${origin}/plugins/dsh-sidechat/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    })
    const text = await response.text()
    // 对外只给固定文案，上游细节不落到页面。
    assert.match(text, /"code":"AUTH"/)
    assert.doesNotMatch(text, /余额不足/)
    assert.doesNotMatch(text, /"type":"done"/)
  })
})

/** 假的 Agent 预设运行环境：记录建了哪些会、挂了哪个预设、注入了什么。 */
function fakeRuntime() {
  const mounted = []
  const created = []
  const disposed = []
  const abandoned = []
  const listeners = new Map()

  const subscriber = (name, listener) => {
    const set = listeners.get(name) ?? new Set()
    set.add(listener)
    listeners.set(name, set)
    return () => set.delete(listener)
  }
  const emit = (name, payload) => {
    for (const listener of listeners.get(name) ?? []) listener(payload)
  }

  const presets = {
    async remoteExportList() {
      return {
        presets: [
          { id: 'standard', name: '标准', description: '完整能力', isDefault: true },
          { id: 'chat', name: '聊天' },
          { id: 'broken', name: '坏的', broken: '挂载失败' },
        ],
      }
    },
    async mount(_agentCtx, id) {
      mounted.push(id)
      return { id }
    },
  }

  const agents = {
    async create(options) {
      let idleResolve = null
      const agent = {
        id: options.sessionId,
        status: 'idle',
        injected: [],
        followups: [],
        inject(message) {
          this.injected.push(message)
        },
        async followup(message) {
          this.followups.push(message)
          this.status = 'running'
          setTimeout(() => {
            emit('agent/assistant-stream', {
              agent,
              frame: { type: 'chunk', chunk: { type: 'text-delta', text: '预设回答' } },
            })
            this.status = 'idle'
            if (idleResolve !== null) idleResolve()
          }, 0)
        },
        whenIdle() {
          return new Promise((resolve) => {
            idleResolve = resolve
          })
        },
        cancel() {
          abandoned.push(this.id)
          this.status = 'idle'
          if (idleResolve !== null) idleResolve()
        },
      }
      created.push({ options, agent })
      if (typeof options.setup === 'function') await options.setup({}, agent)
      return {
        agent,
        async dispose() {
          disposed.push(agent.id)
        },
      }
    },
  }

  return { presets, agents, mounted, created, disposed, abandoned, subscribe: subscriber }
}

test('describePresets 归一化注册表返回值', () => {
  const rows = describePresets({
    presets: [
      { id: 'standard', name: '标准', description: '完整', isDefault: true },
      { id: 'chat' },
      { name: '没有 id' },
      null,
    ],
  })
  assert.equal(rows.length, 2)
  assert.deepEqual(rows[0], {
    id: 'standard',
    name: '标准',
    description: '完整',
    isDefault: true,
    broken: null,
  })
  assert.equal(rows[1].name, 'chat')
  assert.equal(rows[1].isDefault, false)
})

test('lastAssistantText 取最后一条有文本的 assistant 消息', () => {
  const events = [
    { type: 'user/message', data: {} },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '第一轮' }] } } },
    {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'reasoning', text: '想一想' }, { type: 'text', text: '第二轮' }] } },
    },
  ]
  assert.equal(lastAssistantText(events), '第二轮')
  assert.equal(lastAssistantText(undefined), '')
  assert.equal(lastAssistantText([
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '   ' }] } } },
  ]), '')
})

test('renderHistory 只拼接非空消息', () => {
  const text = renderHistory([
    { role: 'user', content: '问题' },
    { role: 'assistant', content: '  ' },
    { role: 'assistant', content: '回答' },
  ])
  assert.match(text, /用户：问题/)
  assert.match(text, /助手：回答/)
  assert.equal(renderHistory([]), '')
})

test('GET /presets 在宿主没有预设能力时返回 available=false 并说明缺什么', async () => {
  const host = fakeHost({ stream: okStream })
  await withServer(host, async (origin) => {
    const response = await fetch(`${origin}/plugins/dsh-sidechat/api/presets`)
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.available, false)
    assert.deepEqual(body.presets, [])
    assert.match(body.detail, /agents/)
    assert.match(body.detail, /agentPresets/)
  })
})

test('GET /presets 返回内置与自定义预设', async () => {
  const runtime = fakeRuntime()
  const host = fakeHost({ stream: okStream, runtime })
  await withServer(host, async (origin) => {
    const body = await (await fetch(`${origin}/plugins/dsh-sidechat/api/presets`)).json()
    assert.equal(body.available, true)
    assert.deepEqual(body.presets.map((row) => row.id), ['standard', 'chat', 'broken'])
    assert.equal(body.presets[0].isDefault, true)
    assert.equal(body.presets[2].broken, '挂载失败')
  })
})

test('带 preset 的 /chat 走 Agent：挂预设、转发增量、复用同一个 side 会话', async () => {
  const runtime = fakeRuntime()
  const host = fakeHost({ stream: okStream, runtime })
  await withServer(host, async (origin) => {
    const first = await fetch(`${origin}/plugins/dsh-sidechat/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        conversationId: 'c1',
        preset: 'standard',
        messages: [
          { role: 'user', content: '第一问' },
          { role: 'assistant', content: '第一答' },
          { role: 'user', content: '第二问' },
        ],
      }),
    })
    const text = await first.text()
    assert.match(text, /"type":"delta"/)
    assert.match(text, /预设回答/)
    assert.match(text, /"type":"done"/)

    assert.equal(runtime.mounted[0], 'standard')
    assert.equal(runtime.created.length, 1)
    const { options, agent } = runtime.created[0]
    assert.deepEqual(options.meta, { origin: 'side', agentPreset: 'standard' })
    assert.equal(options.agentOptions.provider, 'fake')
    // 新会话用注入补上下文，最后一条才进 followup。
    assert.equal(agent.injected.length, 1)
    assert.match(agent.injected[0].content[0].text, /第一答/)
    assert.deepEqual(agent.followups[0].content, [{ type: 'text', text: '第二问' }])

    const second = await fetch(`${origin}/plugins/dsh-sidechat/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        conversationId: 'c1',
        preset: 'standard',
        messages: [{ role: 'user', content: '第三问' }],
      }),
    })
    await second.text()
    // 同一个面板会话复用同一个 Agent，不会重开会话，也不重复注入历史。
    assert.equal(runtime.created.length, 1)
    assert.equal(agent.injected.length, 1)
    assert.equal(agent.followups.length, 2)

    // 换预设：旧 Agent 拆掉，新会话按新预设重建。
    const third = await fetch(`${origin}/plugins/dsh-sidechat/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        conversationId: 'c1',
        preset: 'chat',
        messages: [{ role: 'user', content: '换个预设' }],
      }),
    })
    await third.text()
    assert.equal(runtime.disposed.length, 1)
    assert.equal(runtime.created.length, 2)
    assert.equal(runtime.mounted[1], 'chat')
  })
})

test('POST /close 拆掉会话对应的 Agent', async () => {
  const runtime = fakeRuntime()
  const host = fakeHost({ stream: okStream, runtime })
  await withServer(host, async (origin) => {
    await fetch(`${origin}/plugins/dsh-sidechat/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        conversationId: 'c9',
        preset: 'standard',
        messages: [{ role: 'user', content: '你好' }],
      }),
    }).then((response) => response.text())

    const closed = await fetch(`${origin}/plugins/dsh-sidechat/api/close`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ conversationId: 'c9' }),
    })
    assert.equal(closed.status, 200)
    assert.equal(runtime.disposed.length, 1)
  })
})

