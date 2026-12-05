import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { fileURLToPath } from 'node:url'

const CLIENT = fileURLToPath(new URL('../client.js', import.meta.url))

/** 极简 DOM 替身：只实现 client.js 用到的节点操作。 */
function makeElement(tag) {
  const listeners = new Map()
  return {
    tagName: tag.toUpperCase(),
    style: {},
    className: '',
    textContent: '',
    dataset: {},
    attributes: {},
    children: [],
    listeners,
    setAttribute(key, value) {
      this.attributes[key] = value
    },
    addEventListener(type, listener) {
      listeners.set(type, listener)
    },
    removeEventListener(type) {
      listeners.delete(type)
    },
    append(...nodes) {
      this.children.push(...nodes)
    },
    appendChild(node) {
      this.children.push(node)
    },
    contains(node) {
      return node === this || this.children.includes(node)
    },
    remove() {},
    closest() {
      return null
    },
    get offsetWidth() {
      return 80
    },
    get offsetHeight() {
      return 30
    },
  }
}

function makeEnvironment() {
  const documentListeners = new Map()
  const body = makeElement('body')
  const head = makeElement('head')
  const document = {
    body,
    head,
    createElement: makeElement,
    querySelector: () => null,
    addEventListener(type, listener) {
      documentListeners.set(type, listener)
    },
    removeEventListener(type) {
      documentListeners.delete(type)
    },
  }

  const stored = []
  const selection = {
    text: '',
    collapsed: true,
    anchorNode: null,
    focusNode: null,
    toString() {
      return this.text
    },
    getRangeAt() {
      return { getBoundingClientRect: () => ({ left: 100, top: 200, width: 80, height: 20, bottom: 220 }) }
    },
  }

  const window = {
    localStorage: {
      getItem: () => null,
      setItem: (_key, value) => stored.push(value),
    },
    getSelection: () => selection,
    innerWidth: 1200,
    setTimeout: (fn) => {
      fn()
      return 0
    },
    clearTimeout: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
  }

  return { document, window, selection, stored, documentListeners, body }
}

function makeContext() {
  const defs = []
  const opened = []
  const registered = []
  const injected = []
  const ctx = {
    effect(fn) {
      const dispose = fn()
      assert.equal(typeof dispose, 'function')
    },
    sidebarRightTabs: {
      register(definition) {
        defs.push(definition)
        return () => {}
      },
    },
    sidebarRight: {
      isExpanded: () => false,
      toggleExpanded() {
        opened.push('toggle')
      },
      openTab(kind) {
        opened.push(kind)
      },
    },
    slots: {
      inject(name, callback) {
        injected.push(name)
        callback()
        return () => {}
      },
      register(spec, component) {
        registered.push({ spec, component })
        return () => {}
      },
    },
  }
  return { ctx, defs, opened, registered, injected }
}

async function loadPlugin(environment) {
  const reactor = { factory: null, id: null }
  environment.window.__ModuleLoader__ = {
    load(definition) {
      reactor.id = definition.id
      reactor.factory = definition.factory
    },
  }

  const code = await readFile(CLIENT, 'utf8')
  runInNewContext(code, {
    window: environment.window,
    document: environment.document,
    console,
    setTimeout: environment.window.setTimeout,
    clearTimeout: environment.window.clearTimeout,
    TextDecoder,
    AbortController,
    fetch: () => Promise.reject(new Error('fetch 不在本测试范围内')),
  })

  assert.equal(reactor.id, 'dsh-sidechat')
  const React = {
    createElement: () => ({}),
    useState: () => [undefined, () => {}],
    useEffect: () => {},
    useRef: () => ({ current: null }),
  }
  const plugin = reactor.factory((id) => {
    assert.equal(id, 'react')
    return React
  })
  return plugin
}

test('注册右侧栏 tab 类型、tab body 与全局浮层', async () => {
  const environment = makeEnvironment()
  const plugin = await loadPlugin(environment)
  assert.equal(plugin.name, 'dsh-sidechat')
  assert.equal(plugin.inject.join(','), 'slots,sidebarRightTabs,sidebarRight,layout')

  const { ctx, defs, registered, injected, opened } = makeContext()
  plugin.apply(ctx)

  assert.equal(defs.length, 1)
  assert.equal(defs[0].id, 'dsh-sidechat')
  assert.equal(defs[0].kind, 'sidechat')
  assert.equal(defs[0].title(), '侧边对话')
  assert.equal(defs[0].guide[0].title(), '侧边对话')

  assert.equal(injected.join(','), 'main,sidebar.panellist,sidebar.right.pane.tab')
  const main = registered.find((entry) => entry.spec.name === 'main')
  assert.equal(main.spec.key, 'web-qa')
  assert.equal(typeof main.component, 'function')
  const nav = registered.find((entry) => entry.spec.name === 'sidebar.panellist')
  assert.equal(nav.spec.id, 'web-qa')
  assert.equal(nav.spec.label(), '侧边对话')
  assert.equal(typeof nav.component, 'function')
  const body = registered.find((entry) => entry.spec.name === 'sidebar.right.pane.tab')
  assert.equal(body.spec.key, 'dsh-sidechat')
  assert.equal(typeof body.component, 'function')

  assert.equal(environment.body.children.length, 1)
  const bar = environment.body.children[0]
  assert.equal(bar.className, 'dsc-selbar')
  assert.equal(bar.children.length, 2)
  assert.equal(bar.children[0].textContent, '引用原文')
  assert.equal(bar.children[1].textContent, '侧边对话')
  assert.equal(environment.document.head.children.length, 1)

  // 尚未选中文字时点「引用原文」不应打开侧边面板。
  const clickQuote = bar.children[0].listeners.get('click')
  clickQuote({ preventDefault() {}, stopPropagation() {} })
  assert.deepEqual(opened, [])
})

test('选中文字后浮出浮层，「引用原文」点击主对话自带的引用按钮', async () => {
  const environment = makeEnvironment()
  const plugin = await loadPlugin(environment)
  const { ctx, opened } = makeContext()
  plugin.apply(ctx)

  let quoteClicks = 0
  const native = {
    textContent: '引用文本',
    isConnected: true,
    style: {},
    parentElement: null,
    closest(selector) {
      return selector === 'button, [role="button"]' ? native : null
    },
    getBoundingClientRect: () => ({ width: 60, height: 24 }),
    click() {
      quoteClicks += 1
    },
  }
  environment.document.querySelectorAll = () => [native]

  const bar = environment.body.children[0]
  const textNode = { nodeType: 3, parentElement: { closest: () => null } }
  environment.selection.collapsed = false
  environment.selection.text = '第一行\n第二行'
  environment.selection.anchorNode = textNode
  environment.selection.focusNode = textNode

  environment.documentListeners.get('mouseup')({ target: environment.document.body })
  assert.equal(bar.style.display, 'flex')
  assert.equal(bar.style.left, '100px')

  bar.children[0].listeners.get('click')({ preventDefault() {}, stopPropagation() {} })
  assert.equal(quoteClicks, 1)
  assert.deepEqual(opened, [])
  assert.equal(bar.style.display, 'none')
})

test('选中文字后点「侧边对话」打开面板并发送', async () => {
  const environment = makeEnvironment()
  const plugin = await loadPlugin(environment)
  const { ctx, opened } = makeContext()
  plugin.apply(ctx)

  const bar = environment.body.children[0]
  const textNode = { nodeType: 3, parentElement: { closest: () => null } }
  environment.selection.collapsed = false
  environment.selection.text = '片段'
  environment.selection.anchorNode = textNode
  environment.selection.focusNode = textNode

  environment.documentListeners.get('mouseup')({ target: environment.document.body })
  bar.children[1].listeners.get('click')({ preventDefault() {}, stopPropagation() {} })

  assert.deepEqual(opened, ['toggle', 'sidechat'])
})
