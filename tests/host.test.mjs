import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { apply, toProviderMessages } from '../index.js'

/** 一个最小的宿主：只提供 index.js 用到的三个契约（register / getOrigin / llm）。 */
function fakeHost({ stream }) {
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
        if (name !== 'agentDefaultModel') return undefined
        return { currentSelection: () => ({ provider: 'fake', model: 'fake-1' }) }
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
