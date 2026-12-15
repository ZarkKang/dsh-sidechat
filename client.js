/**
 * dsh-sidechat —— 客户端半边。
 *
 * 三块能力，共用一份模块级 store 与 localStorage：
 *   1. 「侧边对话」全局面板（`sidebar.panellist` + `main`）：左侧是本地会话历史，
 *      右侧是完整的对话区，视觉对齐 chat.deepseek.com 的主区。
 *   2. 右侧栏 tab（`sidebar.right.pane.tab`）：同一份对话的紧凑视图，适合边看边问。
 *   3. 全局划词浮层：选中任意正文后浮出「引用原文 / 侧边对话」。
 *      「引用原文」复用主对话自带的引用能力，把选中内容送进主输入框。
 *
 * 对话按会话存：新建、切换、重命名、删除、搜索都在本地完成，不上传服务器。
 */
window.__ModuleLoader__.load({
  id: 'dsh-sidechat',
  factory(require) {
    var React = require('react')
    var h = React.createElement
    var useState = React.useState
    var useEffect = React.useEffect
    var useRef = React.useRef

    /** 右侧栏 tab 类型 id（也是 body 注册 key） */
    var TAB_ID = 'dsh-sidechat'
    /** 右侧栏 tab 判别值 */
    var KIND = 'sidechat'
    /** 右侧栏 tab 标题 */
    var TITLE = '侧边对话'
    /** 主区面板 id：同时作为 `main` 的 key 与 `sidebar.panellist` 的 id */
    var PANEL_ID = 'web-qa'
    /** 左栏入口名 */
    var PANEL_LABEL = '侧边对话'
    var API = '/plugins/dsh-sidechat/api'
    var LOGO_URL = API + '/logo.svg'
    var STORAGE_KEY = 'dsh.sidechat.v2'
    var LEGACY_KEY = 'dsh.sidechat.v1'
    var MAX_MESSAGES = 160
    var MAX_CONVERSATIONS = 50
    /** 侧边对话默认使用的 DSH 预设；宿主没有这个预设时回退到注册表默认项。 */
    var DEFAULT_PRESET = 'chat'

    // ── 模块级 store ────────────────────────────────────────────────────────

    var state = {
      conversations: [],
      activeId: null,
      provider: null,
      model: null,
      catalog: null,
      catalogError: null,
      presets: null,
      presetsAvailable: false,
      presetsError: null,
      deepThink: false,
      streaming: false,
      streamingId: null,
      focusPending: false,
      notice: null,
      tick: 0,
    }

    /** 注入的 ctx：划词浮层用它打开右侧栏 / 判断当前面板。 */
    var pluginCtx = null

    var listeners = new Set()
    var saveTimer = 0
    var emitTimer = 0
    var noticeTimer = 0
    var abortController = null
    var catalogLoading = false
    var presetsLoading = false
    /** 预设读取失败只提示一次，避免每次开面板都弹。 */
    var presetNoticeShown = false
    /** 当前实际可用的默认预设（目录读不到时为 null）。 */
    var defaultPresetId = DEFAULT_PRESET
    var submitLock = false
    /** 是否停在列表底部：决定流式输出时要不要自动跟随。 */
    var stickBottom = true

    function newId() {
      return 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7)
    }

    function createConversation() {
      var now = Date.now()
      return {
        id: newId(),
        title: '新对话',
        createdAt: now,
        updatedAt: now,
        draft: '',
        preset: defaultPresetId,
        presetTouched: false,
        messages: [],
      }
    }

    function normalizeConversation(raw) {
      if (raw === null || typeof raw !== 'object' || typeof raw.id !== 'string') return null
      var messages = Array.isArray(raw.messages) ? raw.messages.filter(function (message) {
        return message !== null && typeof message === 'object'
          && (message.role === 'user' || message.role === 'assistant')
          && typeof message.content === 'string'
      }) : []
      // 没有记录预设（老数据）时按默认预设；显式选过「不使用预设」的保持 none。
      var preset = typeof raw.preset === 'string' && raw.preset !== ''
        ? raw.preset
        : raw.presetTouched === true
          ? null
          : DEFAULT_PRESET
      return {
        id: raw.id,
        title: typeof raw.title === 'string' && raw.title !== '' ? raw.title : '新对话',
        createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : Date.now(),
        updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : Date.now(),
        draft: typeof raw.draft === 'string' ? raw.draft : '',
        preset: preset,
        presetTouched: raw.presetTouched === true,
        messages: messages.slice(-MAX_MESSAGES),
      }
    }

    function loadPersisted() {
      try {
        var raw = window.localStorage.getItem(STORAGE_KEY)
        if (raw !== null) {
          var saved = JSON.parse(raw)
          var list = Array.isArray(saved.conversations) ? saved.conversations : []
          state.conversations = list.map(normalizeConversation).filter(function (item) { return item !== null })
          if (typeof saved.activeId === 'string') state.activeId = saved.activeId
          if (typeof saved.provider === 'string') state.provider = saved.provider
          if (typeof saved.model === 'string') state.model = saved.model
          if (typeof saved.deepThink === 'boolean') state.deepThink = saved.deepThink
        } else {
          // 从 0.1.x 的单会话结构迁移：不丢用户已有的对话。
          var legacy = window.localStorage.getItem(LEGACY_KEY)
          if (legacy !== null) {
            var old = JSON.parse(legacy)
            var migrated = createConversation()
            if (Array.isArray(old.messages)) {
              migrated.messages = old.messages.filter(function (message) {
                return message !== null && typeof message === 'object' && typeof message.content === 'string'
              }).slice(-MAX_MESSAGES)
              var firstUser = migrated.messages.filter(function (message) { return message.role === 'user' })[0]
              if (firstUser) migrated.title = titleFor(firstUser.content)
            }
            if (typeof old.provider === 'string') state.provider = old.provider
            if (typeof old.model === 'string') state.model = old.model
            if (typeof old.deepThink === 'boolean') state.deepThink = old.deepThink
            state.conversations = [migrated]
            state.activeId = migrated.id
          }
        }
      } catch (error) {
        void error
      }
      if (state.conversations.length === 0) {
        var first = createConversation()
        state.conversations = [first]
        state.activeId = first.id
      }
      if (findConversation(state.activeId) === null) {
        state.activeId = state.conversations[0].id
      }
      reorderConversations()
    }

    function findConversation(id) {
      for (var i = 0; i < state.conversations.length; i += 1) {
        if (state.conversations[i].id === id) return state.conversations[i]
      }
      return null
    }

    function ensureConversation() {
      var existing = findConversation(state.activeId)
      if (existing !== null) return existing
      if (state.conversations.length > 0) {
        state.activeId = state.conversations[0].id
        return state.conversations[0]
      }
      var fresh = createConversation()
      state.conversations.unshift(fresh)
      state.activeId = fresh.id
      return fresh
    }

    function activeConversation() {
      return ensureConversation()
    }

    function reorderConversations() {
      state.conversations.sort(function (a, b) {
        return b.updatedAt - a.updatedAt
      })
    }

    function titleFor(text) {
      var line = String(text == null ? '' : text).replace(/\s+/g, ' ').trim()
      line = line.replace(/^[>#*\-\s]+/, '')
      if (line === '') return '新对话'
      return line.length > 30 ? line.slice(0, 30) + '…' : line
    }

    function save() {
      window.clearTimeout(saveTimer)
      saveTimer = window.setTimeout(function () {
        var list = state.conversations.slice(0, MAX_CONVERSATIONS)
        // localStorage 有配额：超限时逐步丢弃最旧的会话，而不是整份写入失败。
        for (var attempt = 0; attempt < 6; attempt += 1) {
          try {
            window.localStorage.setItem(STORAGE_KEY, JSON.stringify({
              conversations: list.map(function (conv) {
                return {
                  id: conv.id,
                  title: conv.title,
                  createdAt: conv.createdAt,
                  updatedAt: conv.updatedAt,
                  draft: conv.draft,
                  preset: conv.preset,
                  presetTouched: conv.presetTouched === true,
                  messages: conv.messages.slice(-MAX_MESSAGES),
                }
              }),
              activeId: state.activeId,
              provider: state.provider,
              model: state.model,
              deepThink: state.deepThink,
            }))
            return
          } catch (error) {
            if (list.length <= 1) return
            list = list.slice(0, Math.max(1, Math.floor(list.length / 2)))
          }
        }
      }, 350)
    }

    function emit() {
      state.tick += 1
      listeners.forEach(function (listener) {
        try {
          listener()
        } catch (error) {
          console.error('dsh-sidechat: store listener failed', error)
        }
      })
    }

    /** 流式期间把高频增量合并成 ~60ms 一次重绘。 */
    function emitSoon() {
      if (emitTimer !== 0) return
      emitTimer = window.setTimeout(function () {
        emitTimer = 0
        emit()
      }, 60)
    }

    function subscribe(listener) {
      listeners.add(listener)
      return function () {
        listeners.delete(listener)
      }
    }

    function notify(text) {
      state.notice = String(text)
      emit()
      window.clearTimeout(noticeTimer)
      noticeTimer = window.setTimeout(function () {
        state.notice = null
        emit()
      }, 3600)
    }

    loadPersisted()

    // ── 会话操作 ────────────────────────────────────────────────────────────

    function selectConversation(id) {
      if (findConversation(id) === null) return
      if (state.activeId === id) return
      state.activeId = id
      state.focusPending = true
      stickBottom = true
      save()
      emit()
    }

    function newConversation() {
      var current = findConversation(state.activeId)
      // 当前会话还是空的：直接复用它，避免历史里堆一串「新对话」。
      if (current !== null && current.messages.length === 0) {
        current.draft = ''
        state.focusPending = true
        save()
        emit()
        return current
      }
      var conv = createConversation()
      state.conversations.unshift(conv)
      state.activeId = conv.id
      state.focusPending = true
      state.notice = null
      stickBottom = true
      save()
      emit()
      return conv
    }

    function renameConversation(id, title) {
      var conv = findConversation(id)
      if (conv === null) return
      var next = String(title == null ? '' : title).replace(/\s+/g, ' ').trim()
      conv.title = next === '' ? '新对话' : next.slice(0, 40)
      save()
      emit()
    }

    function deleteConversation(id) {
      if (findConversation(id) === null) return
      if (state.streamingId === id) stopStreaming()
      // 让宿主把这条会话背后可能存在的预设 Agent 一起拆掉。
      fetch(API + '/close', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ conversationId: id }),
      }).catch(function () {})
      state.conversations = state.conversations.filter(function (conv) { return conv.id !== id })
      if (state.conversations.length === 0) {
        var fresh = createConversation()
        state.conversations = [fresh]
        state.activeId = fresh.id
      } else if (state.activeId === id) {
        state.activeId = state.conversations[0].id
      }
      save()
      emit()
    }

    // ── 对话引擎（与 React 解耦，面板未挂载也能跑） ─────────────────────────

    function requestMessages(conv, exclude) {
      var out = []
      conv.messages.forEach(function (message) {
        if (message === exclude) return
        if (message.content === '') return
        out.push({ role: message.role, content: message.content })
      })
      return out
    }

    function readErrorBody(response) {
      return response.json().then(
        function (body) {
          return (body && body.error && body.error.message) || ('HTTP ' + response.status)
        },
        function () {
          return 'HTTP ' + response.status
        }
      )
    }

    /** 解析宿主下发的 SSE 行。 */
    async function* readEvents(body) {
      var reader = body.getReader()
      var decoder = new TextDecoder()
      var buffer = ''
      for (;;) {
        var chunk = await reader.read()
        if (chunk.done) break
        buffer += decoder.decode(chunk.value, { stream: true })
        var split = buffer.indexOf('\n\n')
        while (split >= 0) {
          var frame = buffer.slice(0, split)
          buffer = buffer.slice(split + 2)
          var lines = frame.split('\n')
          for (var i = 0; i < lines.length; i += 1) {
            var line = lines[i]
            if (line.indexOf('data:') !== 0) continue
            var data = line.slice(5).trim()
            if (data !== '') yield JSON.parse(data)
          }
          split = buffer.indexOf('\n\n')
        }
      }
    }

    /** 在当前模型目录里找一条模型记录。 */
    function findModel(provider, model) {
      var catalog = state.catalog
      if (catalog === null) return null
      for (var i = 0; i < catalog.providers.length; i += 1) {
        var entry = catalog.providers[i]
        if (entry.id !== provider) continue
        for (var j = 0; j < entry.models.length; j += 1) {
          if (entry.models[j].id === model) return entry.models[j]
        }
      }
      return null
    }

    /** 当前模型暴露的推理档位；没有元数据时返回空数组。 */
    function reasoningEfforts() {
      var info = findModel(state.provider, state.model)
      return info && info.reasoning && Array.isArray(info.reasoning.efforts) ? info.reasoning.efforts : []
    }

    /** 「深度思考」打开时选一个最高档；没有档位就不传，避免上游 400。 */
    function reasoningEffort() {
      if (!state.deepThink) return null
      var efforts = reasoningEfforts()
      if (efforts.length === 0) return null
      var preferred = null
      for (var i = 0; i < efforts.length; i += 1) {
        if (/high|高|深/i.test(efforts[i].id + ' ' + efforts[i].name)) preferred = efforts[i]
      }
      return (preferred || efforts[efforts.length - 1]).id
    }

    function sendMessage(text, conversationId) {
      var content = String(text == null ? '' : text).trim()
      if (content === '' || state.streaming || submitLock) return Promise.resolve()
      var conv = conversationId ? findConversation(conversationId) : activeConversation()
      if (conv === null) conv = activeConversation()
      submitLock = true
      var userMessage = { role: 'user', content: content }
      var assistant = { role: 'assistant', content: '', reasoning: '', error: undefined }
      conv.messages.push(userMessage, assistant)
      conv.draft = ''
      if (conv.title === '' || conv.title === '新对话') conv.title = titleFor(content)
      conv.updatedAt = Date.now()
      reorderConversations()
      state.streaming = true
      state.streamingId = conv.id
      state.focusPending = true
      stickBottom = true
      save()
      emit()

      abortController = new AbortController()
      var signal = abortController.signal

      return fetch(API + '/chat', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        signal: signal,
        body: JSON.stringify({
          messages: requestMessages(conv, assistant),
          provider: state.provider,
          model: state.model,
          reasoningEffort: reasoningEffort(),
          conversationId: conv.id,
          preset: conv.preset || undefined,
        }),
      })
        .then(function (response) {
          if (!response.ok) {
            return readErrorBody(response).then(function (message) {
              throw new Error(message)
            })
          }
          if (response.body === null) throw new Error('宿主没有返回流式响应')
          return (async function () {
            for await (var event of readEvents(response.body)) {
              if (event.type === 'delta') {
                assistant.content += event.text
                emitSoon()
              } else if (event.type === 'reasoning') {
                assistant.reasoning += event.text
                emitSoon()
              } else if (event.type === 'error') {
                assistant.error = event.message || '模型调用失败'
                break
              } else if (event.type === 'done') {
                break
              }
            }
          })()
        })
        .catch(function (error) {
          if (error && error.name === 'AbortError') assistant.error = 'ABORTED'
          else assistant.error = (error && error.message) || String(error)
        })
        .then(function () {
          window.clearTimeout(emitTimer)
          emitTimer = 0
          submitLock = false
          state.streaming = false
          state.streamingId = null
          abortController = null
          if (assistant.content === '' && assistant.reasoning === '' && assistant.error === undefined) {
            assistant.error = '模型没有返回内容'
          }
          conv.updatedAt = Date.now()
          save()
          emit()
        })
    }

    function stopStreaming() {
      if (abortController !== null) abortController.abort()
    }

    function regenerate(index) {
      if (state.streaming) return
      var conv = activeConversation()
      var target = conv.messages[index]
      if (!target || target.role !== 'assistant') return
      var userIndex = index - 1
      while (userIndex >= 0 && conv.messages[userIndex].role !== 'user') userIndex -= 1
      if (userIndex < 0) return
      var text = conv.messages[userIndex].content
      conv.messages = conv.messages.slice(0, userIndex)
      save()
      emit()
      void sendMessage(text, conv.id)
    }

    function quote(text) {
      return String(text == null ? '' : text)
        .replace(/\r\n/g, '\n')
        .split('\n')
        .map(function (line) { return line === '' ? '>' : '> ' + line })
        .join('\n')
    }

    function askPrompt(text) {
      return '请解读下面这段内容，并说明其中的关键点：\n\n' + quote(text)
    }

    /** 主对话自带划词引用按钮的文案；中文界面为「引用文本」。 */
    var NATIVE_QUOTE_LABELS = ['引用文本', '引用原文']

    /**
     * 找主对话自带的引用按钮。
     *
     * 只认「小尺寸 + 可点击容器」的节点，避免把正文里恰好出现的同名文字当成按钮。
     */
    function findNativeQuoteLabel() {
      if (typeof document.querySelectorAll !== 'function') return null
      var nodes = document.querySelectorAll('button, [role="button"], span, div')
      var best = null
      for (var i = 0; i < nodes.length; i += 1) {
        var node = nodes[i]
        if (node.closest('[data-dsh-sidechat]')) continue
        if (node.closest('button, [role="button"]') === null) continue
        var text = (node.textContent || '').trim()
        if (NATIVE_QUOTE_LABELS.indexOf(text) < 0) continue
        var rect = node.getBoundingClientRect()
        if (rect.width === 0 || rect.height === 0) continue
        if (rect.width > 220 || rect.height > 48) continue
        var area = rect.width * rect.height
        if (best === null || area < best.area) best = { node: node, area: area }
      }
      return best === null ? null : best.node
    }

    /** 从文本标签向上找到整个药丸容器（用于临时隐藏）。 */
    function nativeQuoteRoot(label) {
      var root = label
      var node = label
      for (var i = 0; i < 4; i += 1) {
        var parent = node.parentElement
        if (parent === null) break
        if (parent.closest('[data-dsh-sidechat]')) break
        if ((parent.textContent || '').trim() !== (label.textContent || '').trim()) break
        var rect = parent.getBoundingClientRect()
        if (rect.width > 280 || rect.height > 64) break
        root = parent
        node = parent
      }
      return root
    }

    /** 兜底：原生按钮找不到时，把引用写进主对话输入框。 */
    function quoteIntoMainComposer(text) {
      if (typeof document.querySelectorAll !== 'function') return false
      var nodes = document.querySelectorAll('[contenteditable="true"], textarea')
      var target = null
      for (var i = nodes.length - 1; i >= 0; i -= 1) {
        var node = nodes[i]
        if (node.closest('[data-dsh-sidechat]')) continue
        if (node.getAttribute('aria-hidden') === 'true') continue
        var rect = node.getBoundingClientRect()
        if (rect.width < 120 || rect.height < 18) continue
        if (rect.bottom < 0 || rect.top > window.innerHeight) continue
        target = node
        break
      }
      if (target === null) return false
      var payload = quote(text) + '\n'
      try {
        target.focus()
      } catch (error) {
        void error
      }
      if (target.tagName === 'TEXTAREA') {
        var desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(target), 'value')
        var start = typeof target.selectionStart === 'number' ? target.selectionStart : target.value.length
        var end = typeof target.selectionEnd === 'number' ? target.selectionEnd : start
        var next = target.value.slice(0, start) + payload + target.value.slice(end)
        if (desc && typeof desc.set === 'function') desc.set.call(target, next)
        else target.value = next
        target.dispatchEvent(new Event('input', { bubbles: true }))
        return true
      }
      try {
        var data = new DataTransfer()
        data.setData('text/plain', payload)
        target.dispatchEvent(new ClipboardEvent('paste', {
          clipboardData: data,
          bubbles: true,
          cancelable: true,
        }))
        return true
      } catch (error) {
        void error
        return false
      }
    }

    /** 引用原文：优先复用主对话自带的引用按钮。 */
    function quoteIntoMain(text, nativeLabel) {
      if (String(text == null ? '' : text).trim() === '') return false
      var label = nativeLabel !== null && nativeLabel !== undefined && nativeLabel.isConnected
        ? nativeLabel
        : findNativeQuoteLabel()
      if (label !== null) {
        label.click()
        return true
      }
      if (quoteIntoMainComposer(text)) return true
      console.warn('dsh-sidechat: 没找到主对话的引用入口，无法写入引用')
      return false
    }

    /** 当前主区是否正显示「侧边对话」面板。 */
    function isWebPanelActive() {
      if (pluginCtx === null || !pluginCtx.layout) return false
      try {
        return pluginCtx.layout.panelInfo.getSnapshot().activePanelId === PANEL_ID
      } catch (error) {
        return false
      }
    }

    function askAbout(text) {
      if (String(text == null ? '' : text).trim() === '') return
      if (!isWebPanelActive()) openPanel()
      var conv = activeConversation()
      void sendMessage(askPrompt(text), conv.id)
    }

    function openPanel() {
      if (pluginCtx === null) return
      try {
        if (typeof pluginCtx.sidebarRight.isExpanded === 'function' && !pluginCtx.sidebarRight.isExpanded()) {
          pluginCtx.sidebarRight.toggleExpanded()
        }
        pluginCtx.sidebarRight.openTab(KIND)
      } catch (error) {
        console.warn('dsh-sidechat: could not open the right sidebar', error)
      }
    }

    function loadCatalog() {
      if (catalogLoading || state.catalog !== null) return
      catalogLoading = true
      fetch(API + '/models', { credentials: 'same-origin' })
        .then(function (response) {
          if (!response.ok) throw new Error('HTTP ' + response.status)
          return response.json()
        })
        .then(function (body) {
          state.catalog = body
          state.catalogError = null
          var fallback = body && body.default
          if (fallback && (!state.provider || !state.model)) {
            state.provider = fallback.provider
            state.model = fallback.model
          }
        })
        .catch(function (error) {
          state.catalogError = (error && error.message) || String(error)
        })
        .then(function () {
          catalogLoading = false
          emit()
        })
    }

    function retryCatalog() {
      if (catalogLoading) return
      state.catalog = null
      state.catalogError = null
      catalogLoading = false
      loadCatalog()
      if (state.presetsError !== null) loadPresets()
      emit()
    }

    /** 拉取宿主的 Agent 预设目录；上次失败时允许再次尝试。 */
    function loadPresets() {
      if (presetsLoading) return
      if (state.presets !== null && state.presetsError === null) return
      presetsLoading = true
      fetch(API + '/presets', { credentials: 'same-origin' })
        .then(function (response) {
          if (!response.ok) throw new Error('HTTP ' + response.status)
          return response.json()
        })
        .then(function (body) {
          state.presets = Array.isArray(body && body.presets) ? body.presets : []
          state.presetsAvailable = !!(body && body.available)
          state.presetsError = body && (body.detail || body.error) ? String(body.detail || body.error) : null
          applyDefaultPreset()
        })
        .catch(function (error) {
          state.presets = []
          state.presetsAvailable = false
          state.presetsError = (error && error.message) || String(error)
          // 读不到目录就退回纯模型对话，避免把不可用的预设带进请求。
          defaultPresetId = null
        })
        .then(function () {
          presetsLoading = false
          // 预设读不到时没有可交互的入口，用一次轻提示说明原因。
          if (state.presetsError !== null && !presetNoticeShown) {
            presetNoticeShown = true
            notify('Agent 预设不可用：' + state.presetsError)
          }
          emit()
        })
    }

    /**
     * 让「默认预设」跟随宿主实际目录：
     * 有 chat 就用 chat；没有就用宿主标记的默认项，再没有就用第一个可用项。
     * 只调整用户没手动选过、且还没开聊的空会话。
     */
    function applyDefaultPreset() {
      var list = state.presets
      if (!Array.isArray(list) || list.length === 0) {
        defaultPresetId = null
        return
      }
      var ids = list.map(function (preset) { return preset.id })
      var preferred = DEFAULT_PRESET
      if (ids.indexOf(preferred) < 0) {
        var fallback = null
        var i
        for (i = 0; i < list.length; i += 1) {
          if (list[i].isDefault === true && list[i].broken !== true) { fallback = list[i]; break }
        }
        if (fallback === null) {
          for (i = 0; i < list.length; i += 1) {
            if (list[i].broken !== true) { fallback = list[i]; break }
          }
        }
        preferred = fallback === null ? null : fallback.id
      }
      defaultPresetId = preferred
      var changed = false
      state.conversations.forEach(function (conv) {
        if (conv.presetTouched === true) return
        if (conv.messages.length > 0) return
        if (conv.preset === preferred) return
        conv.preset = preferred
        changed = true
      })
      if (changed) save()
    }

    /** 找到当前会话选中的预设记录。 */
    function findPreset(id) {
      if (state.presets === null || !id) return null
      for (var i = 0; i < state.presets.length; i += 1) {
        if (state.presets[i].id === id) return state.presets[i]
      }
      return null
    }

    /** 切换当前会话使用的预设；空字符串表示回到纯模型对话。 */
    function pickPreset(conv, value) {
      var next = String(value || '')
      conv.preset = next === '' ? null : next
      conv.presetTouched = true
      save()
      emit()
    }

    function presetOptions(conv) {
      var options = [{ value: '', label: '不使用预设', title: '普通模型对话，不加载预设的工具与提示词' }]
      var list = state.presets || []
      var seen = false
      list.forEach(function (preset) {
        if (preset.id === conv.preset) seen = true
        var label = preset.name || preset.id
        if (preset.broken) label += '（不可用）'
        options.push({
          value: preset.id,
          label: label,
          title: preset.broken || preset.description || preset.id,
          disabled: !!preset.broken,
        })
      })
      if (conv.preset && !seen) {
        options.push({ value: conv.preset, label: conv.preset + '（不可用）', disabled: true })
      }
      return options
    }

    /** 有预设目录时才显示预设入口；读不到就整块不渲染。 */
    function hasPresets() {
      return Array.isArray(state.presets) && state.presets.length > 0
    }

    function presetTitle(conv) {
      if (state.presetsError) return '预设目录读取失败：' + state.presetsError
      if (!conv.preset) return '使用普通模型对话（不加载预设的工具与提示词）'
      var preset = findPreset(conv.preset)
      if (preset === null) return conv.preset
      var text = preset.name || preset.id
      if (preset.description) text += ' · ' + preset.description
      return text
    }

    function selectedValue() {
      if (!state.provider || !state.model) return ''
      return state.provider + '::' + state.model
    }

    function pickModel(value) {
      var parts = String(value).split('::')
      if (parts.length !== 2 || parts[0] === '' || parts[1] === '') return
      state.provider = parts[0]
      state.model = parts[1]
      save()
      emit()
    }

    // ── 划词浮层（原生 DOM，全局常驻） ───────────────────────────────────────

    function installSelectionBar() {
      var bar = document.createElement('div')
      bar.className = 'dsc-selbar'
      bar.setAttribute('data-dsh-sidechat', 'selection-bar')
      bar.setAttribute('role', 'toolbar')
      bar.setAttribute('aria-label', '选中文字操作')
      bar.style.display = 'none'

      var lastText = ''
      var pendingShow = 0
      /** 被我们临时藏起来的主对话引用按钮。 */
      var hiddenQuote = null
      var quoteTimer = 0

      function button(label, onClick) {
        var node = document.createElement('button')
        node.type = 'button'
        node.textContent = label
        node.className = 'dsc-selbar-btn'
        node.addEventListener('mousedown', function (event) {
          // 保住选区：按下按钮时不要清掉选中的文字。
          event.preventDefault()
          event.stopPropagation()
        })
        node.addEventListener('click', function (event) {
          event.preventDefault()
          event.stopPropagation()
          onClick()
          hide()
        })
        return node
      }

      bar.append(
        button('引用原文', function () {
          quoteIntoMain(lastText, hiddenQuote === null ? null : hiddenQuote.label)
        }),
        button('侧边对话', function () {
          askAbout(lastText)
        })
      )

      function restoreNativeQuote() {
        if (hiddenQuote === null) return
        if (hiddenQuote.root.isConnected) hiddenQuote.root.style.display = hiddenQuote.display
        hiddenQuote = null
      }

      /** 把主对话自带的「引用文本」药丸藏起来，避免和我们的双按钮重复。 */
      function hideNativeQuote() {
        var label = findNativeQuoteLabel()
        if (label === null) return
        var root = nativeQuoteRoot(label)
        if (root === null) return
        if (hiddenQuote !== null && hiddenQuote.root === root) {
          // React 重渲染可能把 display 写回去，这里再压一次。
          root.style.display = 'none'
          hiddenQuote.label = label
          return
        }
        restoreNativeQuote()
        hiddenQuote = { root: root, label: label, display: root.style.display }
        root.style.display = 'none'
      }

      function hide() {
        window.clearTimeout(quoteTimer)
        quoteTimer = 0
        bar.style.display = 'none'
        restoreNativeQuote()
      }

      function insideBar(node) {
        return node !== null && node !== undefined && bar.contains(node)
      }

      function selectionOwnerElement(selection) {
        var node = selection.anchorNode
        if (node === null) return null
        return node.nodeType === 1 ? node : node.parentElement
      }

      function showForSelection() {
        var selection = window.getSelection()
        if (!selection || selection.isCollapsed) return hide()
        var text = selection.toString().trim()
        if (text === '') return hide()
        var owner = selectionOwnerElement(selection)
        if (owner !== null && owner.closest('[data-dsh-sidechat], textarea, input, [contenteditable]:not([contenteditable="false"])')) {
          return hide()
        }

        var rect = null
        try {
          var range = selection.getRangeAt(0)
          var rects = typeof range.getClientRects === 'function' ? range.getClientRects() : null
          if (rects !== null && rects.length > 0) {
            // 多行选区贴在最后一行的上方，比整段包围盒更接近鼠标位置。
            rect = rects[rects.length - 1]
          } else if (typeof range.getBoundingClientRect === 'function') {
            rect = range.getBoundingClientRect()
          }
        } catch (error) {
          void error
        }
        if (rect === null || (rect.width === 0 && rect.height === 0)) {
          var focus = selection.focusNode
          var element = focus === null ? null : (focus.nodeType === 1 ? focus : focus.parentElement)
          if (element === null || typeof element.getBoundingClientRect !== 'function') return hide()
          rect = element.getBoundingClientRect()
        }
        if (rect === null) return hide()

        lastText = text
        bar.style.display = 'flex'
        bar.style.visibility = 'hidden'
        var width = bar.offsetWidth
        var height = bar.offsetHeight
        var left = rect.left + rect.width / 2 - width / 2
        left = Math.max(8, Math.min(window.innerWidth - width - 8, left))
        var top = rect.top - height - 8
        if (top < 8) top = rect.bottom + 8
        bar.style.left = Math.round(left) + 'px'
        bar.style.top = Math.round(top) + 'px'
        bar.style.visibility = 'visible'

        // 原生引用药丸比我们的浮层晚一帧渲染，补两次检查。
        window.clearTimeout(quoteTimer)
        quoteTimer = window.setTimeout(function () {
          hideNativeQuote()
          quoteTimer = window.setTimeout(hideNativeQuote, 220)
        }, 60)
      }

      function scheduleShow() {
        window.clearTimeout(pendingShow)
        pendingShow = window.setTimeout(showForSelection, 0)
      }

      function onMouseUp(event) {
        if (insideBar(event.target)) return
        scheduleShow()
      }

      function onKeyUp(event) {
        if (event.shiftKey || event.key === 'Shift') scheduleShow()
      }

      function onSelectionChange() {
        var selection = window.getSelection()
        if (!selection || selection.isCollapsed) hide()
      }

      function onPointerDown(event) {
        if (!insideBar(event.target)) hide()
      }

      function onScroll(event) {
        if (event.target && insideBar(event.target)) return
        hide()
      }

      function onResize() {
        hide()
      }

      function onKeyDown(event) {
        if (event.key === 'Escape') hide()
      }

      document.body.append(bar)
      document.addEventListener('mouseup', onMouseUp, true)
      document.addEventListener('keyup', onKeyUp, true)
      document.addEventListener('selectionchange', onSelectionChange)
      document.addEventListener('mousedown', onPointerDown, true)
      document.addEventListener('keydown', onKeyDown, true)
      window.addEventListener('scroll', onScroll, true)
      window.addEventListener('resize', onResize)

      return function () {
        window.clearTimeout(pendingShow)
        window.clearTimeout(quoteTimer)
        restoreNativeQuote()
        document.removeEventListener('mouseup', onMouseUp, true)
        document.removeEventListener('keyup', onKeyUp, true)
        document.removeEventListener('selectionchange', onSelectionChange)
        document.removeEventListener('mousedown', onPointerDown, true)
        document.removeEventListener('keydown', onKeyDown, true)
        window.removeEventListener('scroll', onScroll, true)
        window.removeEventListener('resize', onResize)
        bar.remove()
      }
    }

    // ── 样式 ────────────────────────────────────────────────────────────────

    /** 用 mask 复用宿主里的 DeepSeek 标记，颜色跟随主题。 */
    var WHALE_MASK = 'url(' + LOGO_URL + ') center/contain no-repeat'

    var CSS = [
      // 基础
      '.dsc-page,.dsc-chat{height:100%;min-height:0;color:var(--dsw-alias-label-primary,#1b1c1f);background:var(--dsw-alias-bg-base,#fff);font-family:system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,"PingFang SC","Microsoft YaHei",sans-serif;}',
      '.dsc-page{display:flex;flex-direction:row;overflow:hidden;}',
      '.dsc-chat{position:relative;display:flex;flex-direction:column;min-width:0;}',
      '.dsc-chat.is-full{flex:1;}',
      '.dsc-chat.is-side{height:100%;}',

      // 历史栏
      '.dsc-hist{flex:0 0 252px;width:252px;min-height:0;display:flex;flex-direction:column;gap:6px;padding:10px 8px 8px;border-right:1px solid var(--dsw-alias-border-l1,#ececef);background:var(--dsw-alias-bg-layer-1,#fafafa);}',
      '.dsc-hist-brand{display:flex;align-items:center;gap:8px;height:34px;padding:0 7px;min-width:0;}',
      '.dsc-hist-brand .dsc-whale{width:20px;height:20px;}',
      '.dsc-hist-name{flex:1;min-width:0;font-size:13px;font-weight:600;letter-spacing:.2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
      '.dsc-hist-badge{flex:0 0 auto;font-size:10px;line-height:16px;padding:0 6px;border-radius:8px;color:var(--dsw-alias-label-caption,#8a8a93);border:1px solid var(--dsw-alias-border-l1,#e6e6e9);}',
      '.dsc-newchat{display:flex;align-items:center;justify-content:center;gap:6px;height:36px;border-radius:10px;border:1px solid var(--dsw-alias-border-l2,#e2e2e6);background:var(--dsw-alias-bg-base,#fff);color:inherit;font:500 13px/1 system-ui,sans-serif;cursor:pointer;transition:background .15s,border-color .15s;}',
      '.dsc-newchat:hover{background:var(--dsw-alias-button-ghost-active-fill,rgba(0,0,0,.05));border-color:var(--dsw-alias-border-l2-darkmode-thin,#d6d6db);}',
      '.dsc-newchat svg{width:14px;height:14px;flex:0 0 auto;}',
      '.dsc-search{height:30px;padding:0 9px;border-radius:8px;border:1px solid transparent;background:var(--dsw-alias-bg-layer-2,#f1f1f4);color:inherit;font:400 12px/1 system-ui,sans-serif;outline:none;}',
      '.dsc-search::placeholder{color:var(--dsw-alias-label-caption,#9c9ca5);}',
      '.dsc-search:focus{border-color:var(--dsw-alias-brand-primary,#4d6bfe);background:var(--dsw-alias-bg-base,#fff);}',
      '.dsc-hist-scroll{flex:1;min-height:0;overflow:auto;padding:2px 0 4px;}',
      '.dsc-group{font-size:11px;line-height:18px;color:var(--dsw-alias-label-caption,#9a9aa3);padding:8px 9px 3px;letter-spacing:.2px;}',
      '.dsc-item{position:relative;display:flex;align-items:center;gap:4px;height:32px;padding:0 5px 0 9px;border-radius:8px;font-size:13px;cursor:pointer;color:var(--dsw-alias-label-secondary,#4a4a52);}',
      '.dsc-item:hover{background:var(--dsw-alias-button-ghost-active-fill,rgba(0,0,0,.05));}',
      '.dsc-item.is-active{background:var(--dsw-alias-button-ghost-active-fill,rgba(77,107,254,.1));color:var(--dsw-alias-brand-primary,#3f5ce0);font-weight:500;}',
      '.dsc-item-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
      '.dsc-item-actions{display:none;align-items:center;gap:1px;flex:0 0 auto;}',
      '.dsc-item:hover .dsc-item-actions{display:flex;}',
      '.dsc-item.is-active .dsc-item-actions{display:none;}',
      '.dsc-rename{flex:1;min-width:0;height:24px;padding:0 5px;border-radius:5px;border:1px solid var(--dsw-alias-brand-primary,#4d6bfe);background:var(--dsw-alias-bg-base,#fff);color:inherit;font:400 12px/1 system-ui,sans-serif;outline:none;}',
      '.dsc-hist-empty{padding:18px 9px;font-size:12px;line-height:20px;color:var(--dsw-alias-label-caption,#9a9aa3);}',
      '.dsc-hist-foot{flex:0 0 auto;padding:6px 9px 2px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-caption,#a0a0a8);border-top:1px solid var(--dsw-alias-border-l1,#ececef);}',

      // 顶栏
      '.dsc-top{flex:0 0 48px;height:48px;display:flex;align-items:center;gap:8px;padding:0 14px;border-bottom:1px solid var(--dsw-alias-border-l1,#ececef);min-width:0;}',
      '.dsc-chat.is-side .dsc-top{flex-basis:44px;height:44px;padding:0 10px;gap:6px;}',
      '.dsc-brand{display:flex;align-items:center;gap:7px;min-width:0;font-size:13px;font-weight:600;}',
      '.dsc-brand .dsc-whale{width:19px;height:19px;}',
      '.dsc-top-title{flex:1;min-width:0;font-size:13px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
      '.dsc-top-spacer{flex:1;}',
      '.dsc-whale{display:inline-block;flex:0 0 auto;background:currentColor;-webkit-mask:' + WHALE_MASK + ';mask:' + WHALE_MASK + ';}',

      // 胶囊按钮与下拉菜单（模型 / 预设共用同一套外形）
      '.dsc-pill{position:relative;display:inline-flex;flex:0 1 auto;min-width:0;}',
      '.dsc-pill-btn{display:inline-flex;align-items:center;gap:5px;min-width:0;max-width:100%;height:30px;padding:0 10px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2,#e2e2e6);background:transparent;color:var(--dsw-alias-label-secondary,#4a4a52);font:500 12.5px/1 system-ui,sans-serif;cursor:pointer;transition:background .12s,border-color .12s,color .12s;}',
      '.dsc-pill-btn:hover{background:var(--dsw-alias-button-ghost-active-fill,rgba(0,0,0,.05));border-color:var(--dsw-alias-border-l2-darkmode-thin,#d6d6db);}',
      '.dsc-pill.is-open .dsc-pill-btn{border-color:var(--dsw-alias-brand-primary,#93a4ff);color:var(--dsw-alias-brand-primary,#3f5ce0);background:rgba(77,107,254,.08);}',
      '.dsc-pill-prefix{flex:0 0 auto;font-weight:400;opacity:.62;}',
      '.dsc-pill-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
      '.dsc-pill .dsc-chevron{position:static;width:11px;height:11px;margin:0;flex:0 0 auto;opacity:.7;}',
      '.dsc-model-pill .dsc-pill-btn{max-width:190px;}',
      '.dsc-chat.is-side .dsc-model-pill .dsc-pill-btn{max-width:132px;height:26px;padding:0 8px;font-size:11.5px;}',      '.dsc-preset .dsc-pill-btn{gap:4px;}',
      '.dsc-chat.is-side .dsc-preset .dsc-pill-btn{height:26px;padding:0 8px;font-size:11.5px;}',
      '.dsc-chat.is-side .dsc-preset .dsc-pill-label{max-width:76px;}',
      '.dsc-menu{position:absolute;top:calc(100% + 6px);left:0;z-index:40;min-width:186px;max-width:min(300px,78vw);max-height:284px;overflow:auto;padding:4px;border-radius:12px;border:1px solid var(--dsw-alias-border-l1,#e6e6ea);background:var(--dsw-alias-bg-base,#fff);box-shadow:0 12px 32px rgba(16,20,35,.18);}',
      '.dsc-menu.is-up{top:auto;bottom:calc(100% + 6px);}',
      '.dsc-model-pill .dsc-menu{left:auto;right:0;}',
      '.dsc-menu-item{display:flex;align-items:center;gap:8px;width:100%;padding:7px 9px;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-primary,#1b1c1f);font:400 12.5px/18px system-ui,sans-serif;text-align:left;cursor:pointer;}',
      '.dsc-menu-item:hover{background:var(--dsw-alias-button-ghost-active-fill,rgba(0,0,0,.06));}',
      '.dsc-menu-item.is-active{color:var(--dsw-alias-brand-primary,#3f5ce0);font-weight:500;}',
      '.dsc-menu-item.is-disabled{opacity:.45;cursor:default;}',
      '.dsc-menu-item.is-disabled:hover{background:transparent;}',
      '.dsc-menu-text{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
      '.dsc-check{flex:0 0 auto;width:13px;height:13px;}',
      '.dsc-chevron{position:absolute;right:7px;top:50%;width:12px;height:12px;margin-top:-6px;pointer-events:none;opacity:.7;}',

      // 主体
      '.dsc-body{position:relative;flex:1;min-height:0;display:flex;flex-direction:column;}',
      '.dsc-home{flex:1;min-height:0;overflow:auto;display:flex;flex-direction:column;justify-content:safe center;align-items:center;gap:18px;padding:24px 16px 22px;}',
      '.dsc-hero{display:flex;flex-direction:column;align-items:center;gap:9px;text-align:center;padding:0 4px;}',
      '.dsc-hero-mark{width:56px;height:56px;display:block;background:currentColor;-webkit-mask:' + WHALE_MASK + ';mask:' + WHALE_MASK + ';opacity:.92;}',
      '.dsc-chat.is-side .dsc-hero-mark{width:40px;height:40px;}',
      '.dsc-hello{margin:0;font-size:24px;line-height:32px;font-weight:600;letter-spacing:.1px;}',
      '.dsc-chat.is-side .dsc-hello{font-size:19px;line-height:26px;}',
      '.dsc-sub{margin:0;max-width:420px;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary,#6b6b75);}',
      '.dsc-chat.is-side .dsc-sub{font-size:12px;line-height:18px;}',
      '.dsc-home .dsc-composer{width:100%;max-width:700px;}',
      '.dsc-chat.is-side .dsc-home{justify-content:safe center;gap:16px;padding:18px 12px 16px;}',

      // 消息列表
      '.dsc-list{flex:1;min-height:0;overflow:auto;padding:20px 20px 4px;}',
      '.dsc-chat.is-side .dsc-list{padding:10px 12px 2px;}',
      '.dsc-thread{display:flex;flex-direction:column;gap:24px;width:100%;max-width:780px;margin:0 auto;}',
      '.dsc-chat.is-side .dsc-thread{gap:18px;}',
      '.dsc-row-user{display:flex;justify-content:flex-end;}',
      '.dsc-bubble{max-width:88%;padding:9px 14px;border-radius:14px;border-top-right-radius:5px;background:var(--dsw-alias-bg-layer-2,#eef1fb);color:var(--dsw-alias-label-primary,#1b1c1f);font-size:14px;line-height:23px;white-space:pre-wrap;word-break:break-word;overflow-wrap:anywhere;}',
      '.dsc-chat.is-side .dsc-bubble{max-width:90%;font-size:13px;line-height:21px;}',
      '.dsc-row-ai{display:flex;align-items:flex-start;gap:10px;}',
      '.dsc-avatar{flex:0 0 26px;width:26px;height:26px;border-radius:50%;background:var(--dsw-alias-bg-layer-2,#f2f2f5);color:var(--dsw-alias-label-primary,#1b1c1f);display:flex;align-items:center;justify-content:center;margin-top:1px;}',
      '.dsc-avatar .dsc-whale{width:15px;height:15px;}',
      '.dsc-md{flex:1;min-width:0;font-size:14px;line-height:24px;word-break:break-word;overflow-wrap:anywhere;}',
      '.dsc-chat.is-side .dsc-md{font-size:13px;line-height:22px;}',
      '.dsc-md p,.dsc-md div{margin:0;}',
      '.dsc-h1{font-size:20px;line-height:28px;font-weight:600;margin:14px 0 6px;}',
      '.dsc-h2{font-size:17px;line-height:25px;font-weight:600;margin:12px 0 5px;}',
      '.dsc-h3{font-size:15px;line-height:23px;font-weight:600;margin:10px 0 4px;}',
      '.dsc-md>:first-child{margin-top:0;}',
      '.dsc-gap{height:8px;}',
      '.dsc-li{display:flex;gap:7px;padding:1px 0;}',
      '.dsc-li-dot{flex:0 0 auto;color:var(--dsw-alias-label-secondary,#6b6b75);}',
      '.dsc-quote{margin:6px 0;padding:2px 0 2px 11px;border-left:2px solid var(--dsw-alias-border-l2,#dcdce1);color:var(--dsw-alias-label-secondary,#55555f);}',
      '.dsc-link{color:var(--dsw-alias-brand-primary,#4d6bfe);text-decoration:none;}',
      '.dsc-link:hover{text-decoration:underline;}',
      '.dsc-inline-code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.9em;padding:1px 5px;border-radius:5px;background:var(--dsw-alias-markdown-code-block,#f1f2f6);}',
      '.dsc-code-wrap{margin:9px 0;border-radius:10px;border:1px solid var(--dsw-alias-border-l1,#e6e6ea);overflow:hidden;background:var(--dsw-alias-markdown-code-block,#f6f7fa);}',
      '.dsc-code-head{display:flex;align-items:center;justify-content:space-between;height:30px;padding:0 6px 0 11px;font-size:11px;color:var(--dsw-alias-label-caption,#8a8a93);border-bottom:1px solid var(--dsw-alias-border-l1,#e6e6ea);}',
      '.dsc-code-copy{height:22px;padding:0 7px;border:0;border-radius:5px;background:transparent;color:var(--dsw-alias-label-secondary,#5a5a64);font:400 11px/1 system-ui,sans-serif;cursor:pointer;}',
      '.dsc-code-copy:hover{background:var(--dsw-alias-button-ghost-active-fill,rgba(0,0,0,.06));}',
      '.dsc-code{margin:0;padding:10px 12px;overflow:auto;font:400 12.5px/20px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;}',
      '.dsc-think{margin-bottom:8px;border-radius:9px;background:var(--dsw-alias-bg-layer-1,#f7f7f9);border:1px solid var(--dsw-alias-border-l1,#ececf0);font-size:12px;line-height:19px;color:var(--dsw-alias-label-secondary,#66666f);}',
      '.dsc-think summary{padding:7px 10px;cursor:pointer;list-style:none;user-select:none;}',
      '.dsc-think summary::-webkit-details-marker{display:none;}',
      '.dsc-think-body{padding:0 10px 8px;white-space:pre-wrap;}',
      '.dsc-typing{display:inline-flex;gap:4px;align-items:center;height:22px;}',
      '.dsc-dot{width:5px;height:5px;border-radius:50%;background:currentColor;opacity:.35;animation:dsc-pulse 1.1s infinite ease-in-out;}',
      '.dsc-dot:nth-child(2){animation-delay:.16s;}',
      '.dsc-dot:nth-child(3){animation-delay:.32s;}',
      '@keyframes dsc-pulse{0%,80%,100%{opacity:.25;transform:translateY(0);}40%{opacity:.9;transform:translateY(-2px);}}',
      '.dsc-actions{display:flex;align-items:center;gap:2px;margin-top:5px;opacity:0;transition:opacity .12s;}',
      '.dsc-row-ai:hover .dsc-actions{opacity:1;}',
      '.dsc-action{display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-caption,#8a8a93);cursor:pointer;}',
      '.dsc-action:hover{background:var(--dsw-alias-button-ghost-active-fill,rgba(0,0,0,.06));color:var(--dsw-alias-label-primary,#1b1c1f);}',
      '.dsc-action svg{width:14px;height:14px;}',
      '.dsc-error{margin-top:6px;padding:8px 10px;border-radius:9px;border:1px solid rgba(214,74,74,.35);background:rgba(214,74,74,.07);color:#b23a3a;font-size:12px;line-height:19px;}',
      '.dsc-error-code{margin-top:3px;font-family:ui-monospace,Consolas,monospace;font-size:10.5px;opacity:.75;word-break:break-all;}',
      '.dsc-retry{margin-left:6px;border:0;background:transparent;color:inherit;font:500 12px/1 system-ui,sans-serif;text-decoration:underline;cursor:pointer;padding:0;}',

      // 回到底部
      '.dsc-jump{position:absolute;left:50%;bottom:12px;transform:translateX(-50%);width:32px;height:32px;border-radius:50%;border:1px solid var(--dsw-alias-border-l2,#dedee3);background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-secondary,#5f5f69);display:flex;align-items:center;justify-content:center;cursor:pointer;box-shadow:0 4px 14px rgba(0,0,0,.12);z-index:2;}',
      '.dsc-jump svg{width:15px;height:15px;}',

      // 输入卡
      '.dsc-dock{flex:0 0 auto;box-sizing:border-box;width:100%;max-width:780px;margin:0 auto;padding:6px 16px 14px;}',
      '.dsc-chat.is-side .dsc-dock{padding:4px 10px 10px;max-width:none;}',
      '.dsc-composer{width:100%;box-sizing:border-box;border:1px solid var(--dsw-alias-border-l2-darkmode-thin,var(--dsw-alias-border-l2,#e0e0e4));border-radius:24px;background:var(--dsw-specific-input-major,var(--dsw-alias-bg-layer-1,#fff));box-shadow:0 6px 22px rgba(20,24,40,.05);transition:border-color .15s,box-shadow .15s;}',
      '.dsc-composer:focus-within{border-color:var(--dsw-alias-brand-primary,#93a4ff);box-shadow:0 8px 26px rgba(20,24,40,.09);}',
      '.dsc-input{display:block;width:100%;box-sizing:border-box;min-height:56px;max-height:200px;padding:14px 17px 4px;border:0;background:transparent;color:inherit;font:400 15px/23px system-ui,sans-serif;resize:none;outline:none;overflow-y:auto;}',
      '.dsc-input::placeholder{color:var(--dsw-alias-label-caption,#9c9ca5);}',
      '.dsc-chat.is-side .dsc-input{min-height:50px;padding:12px 13px 2px;font-size:14px;line-height:22px;}',
      '.dsc-tools{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:0 10px 10px 12px;}',
      '.dsc-chat.is-side .dsc-tools{padding:0 7px 7px 9px;}',
      '.dsc-chips{display:flex;align-items:center;gap:7px;min-width:0;}',
      '.dsc-chip{display:inline-flex;align-items:center;gap:5px;height:30px;padding:0 11px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2,#e4e4e8);background:transparent;color:var(--dsw-alias-label-secondary,#565660);font:500 12.5px/20px system-ui,sans-serif;cursor:pointer;white-space:nowrap;transition:background .12s,color .12s,border-color .12s;}',
      '.dsc-chip:hover:not(:disabled){background:var(--dsw-alias-button-ghost-active-fill,rgba(0,0,0,.05));}',
      '.dsc-chip.is-on{color:var(--dsw-alias-brand-primary,#3f5ce0);border-color:var(--dsw-alias-brand-primary,#93a4ff);background:rgba(77,107,254,.08);}',
      '.dsc-chip:disabled{opacity:.4;cursor:default;}',
      '.dsc-chip svg{width:14px;height:14px;}',
      // 右侧栏很窄：药丸之间收紧，避免把发送键挤出可见区。
      '.dsc-chat.is-side .dsc-chips{gap:5px;}',
      '.dsc-chat.is-side .dsc-chip{height:26px;padding:0 9px;font-size:11.5px;gap:4px;}',
      '.dsc-chat.is-side .dsc-chip svg{width:12px;height:12px;}',
      '.dsc-right{display:flex;align-items:center;gap:6px;flex:0 0 auto;}',
      '.dsc-send{display:inline-flex;align-items:center;justify-content:center;width:34px;height:34px;border:0;border-radius:50%;background:var(--dsw-alias-button-primary-fill,#4d6bfe);color:#fff;cursor:pointer;transition:opacity .12s,transform .12s;}',
      '.dsc-send:hover:not(:disabled){transform:translateY(-1px);}',
      '.dsc-send:disabled{opacity:.4;cursor:default;transform:none;}',
      '.dsc-send svg{width:17px;height:17px;}',
      '.dsc-send.is-stop{background:var(--dsw-alias-bg-layer-2,#2b2d33);color:var(--dsw-alias-label-primary,#fff);}',
      '.dsc-chat.is-side .dsc-send{width:30px;height:30px;}',
      '.dsc-chat.is-side .dsc-send svg{width:15px;height:15px;}',
      '.dsc-note{text-align:center;font-size:11px;line-height:16px;color:var(--dsw-alias-label-caption,#a2a2aa);padding:0 10px;}',
      '.dsc-catalog-error{display:flex;align-items:center;justify-content:center;gap:6px;margin:0 auto 8px;max-width:700px;font-size:12px;line-height:18px;color:#b23a3a;}',
      '.dsc-catalog-error button{border:0;background:transparent;color:inherit;text-decoration:underline;cursor:pointer;font:inherit;padding:0;}',

      // 轻提示
      '.dsc-toast{position:absolute;left:50%;top:58px;transform:translateX(-50%);max-width:80%;padding:7px 12px;border-radius:9px;background:rgba(28,30,36,.92);color:#fff;font-size:12px;line-height:18px;z-index:5;pointer-events:none;box-shadow:0 6px 18px rgba(0,0,0,.18);}',

      // 顶部导航图标（sidebar.panellist）
      '.dsc-nav-icon{display:inline-flex;align-items:center;justify-content:center;color:inherit;}',
      '.dsc-nav-icon.is-active{color:var(--dsw-alias-brand-primary,#4d6bfe);}',

      // 划词浮层：固定深色，避免浅色主题下白底白字
      '.dsc-selbar{position:fixed;z-index:2147483001;display:none;align-items:center;gap:2px;padding:3px;border-radius:10px;background:#23262e;border:1px solid rgba(255,255,255,.15);box-shadow:0 10px 28px rgba(0,0,0,.34);-webkit-app-region:no-drag;}',
      '.dsc-selbar-btn{height:28px;padding:0 11px;border:0;border-radius:7px;background:transparent;color:#fff;font:500 12px/1 system-ui,sans-serif;cursor:pointer;white-space:nowrap;}',
      '.dsc-selbar-btn:hover{background:rgba(255,255,255,.14);}',
      '.dsc-selbar-btn:focus-visible{outline:1px solid rgba(255,255,255,.6);outline-offset:1px;}',
    ]

    function installStyles() {
      var node = document.createElement('style')
      node.setAttribute('data-dsh-sidechat', 'styles')
      node.textContent = CSS.join('\n')
      document.head.append(node)
      return function () {
        node.remove()
      }
    }

    // ── React 基础 ──────────────────────────────────────────────────────────

    function useStore() {
      var force = useState(0)[1]
      useEffect(function () {
        var unsubscribe = subscribe(function () {
          force(function (value) { return value + 1 })
        })
        return function () {
          unsubscribe()
        }
      }, [])
      return state
    }

    function copyText(text) {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        return navigator.clipboard.writeText(text)
      }
      return Promise.reject(new Error('剪贴板不可用'))
    }

    // ── Markdown 渲染 ───────────────────────────────────────────────────────

    function CodeBlock(props) {
      var copiedState = useState(false)
      var copied = copiedState[0]
      var setCopied = copiedState[1]
      return h('div', { className: 'dsc-code-wrap' },
        h('div', { className: 'dsc-code-head' },
          h('span', null, props.lang || 'text'),
          h('button', {
            type: 'button',
            className: 'dsc-code-copy',
            onClick: function () {
              copyText(props.code).then(function () {
                setCopied(true)
                window.setTimeout(function () { setCopied(false) }, 1200)
              }, function () {})
            },
          }, copied ? '已复制' : '复制')),
        h('pre', { className: 'dsc-code' }, h('code', null, props.code)))
    }

    function renderInline(text) {
      var nodes = []
      var pattern = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\(https?:\/\/[^)\s]+\))/g
      var last = 0
      var match
      var key = 0
      while ((match = pattern.exec(text)) !== null) {
        if (match.index > last) nodes.push(text.slice(last, match.index))
        var token = match[0]
        if (token.indexOf('**') === 0) {
          nodes.push(h('strong', { key: 'b' + (key += 1) }, token.slice(2, -2)))
        } else if (token.charAt(0) === '`') {
          nodes.push(h('code', { key: 'c' + (key += 1), className: 'dsc-inline-code' }, token.slice(1, -1)))
        } else {
          var link = /^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/.exec(token)
          nodes.push(h('a', {
            key: 'a' + (key += 1),
            className: 'dsc-link',
            href: link[2],
            target: '_blank',
            rel: 'noreferrer noopener',
          }, link[1]))
        }
        last = match.index + token.length
      }
      if (last < text.length) nodes.push(text.slice(last))
      return nodes
    }

    function renderPlain(text, key) {
      var lines = text.split('\n')
      return h('div', { key: key }, lines.map(function (line, index) {
        var trimmed = line.trim()
        if (trimmed === '') return h('div', { key: index, className: 'dsc-gap' })
        var heading = /^(#{1,3})\s+(.*)$/.exec(trimmed)
        if (heading !== null) {
          return h('div', { key: index, className: 'dsc-h' + heading[1].length }, renderInline(heading[2]))
        }
        var bullet = /^[-*]\s+(.*)$/.exec(line)
        if (bullet !== null) {
          return h('div', { key: index, className: 'dsc-li' },
            h('span', { className: 'dsc-li-dot' }, '•'),
            h('span', null, renderInline(bullet[1])))
        }
        var ordered = /^(\d+)[.)]\s+(.*)$/.exec(trimmed)
        if (ordered !== null) {
          return h('div', { key: index, className: 'dsc-li' },
            h('span', { className: 'dsc-li-dot' }, ordered[1] + '.'),
            h('span', null, renderInline(ordered[2])))
        }
        var quoteLine = /^>\s?(.*)$/.exec(line)
        if (quoteLine !== null) {
          return h('div', { key: index, className: 'dsc-quote' }, renderInline(quoteLine[1]))
        }
        return h('div', { key: index }, renderInline(line))
      }))
    }

    function renderRich(text) {
      var out = []
      var pattern = /```([^\n`]*)\n?([\s\S]*?)```/g
      var last = 0
      var match
      var index = 0
      while ((match = pattern.exec(text)) !== null) {
        if (match.index > last) out.push(renderPlain(text.slice(last, match.index), 'p' + (index += 1)))
        out.push(h(CodeBlock, { key: 'code' + (index += 1), lang: match[1].trim(), code: match[2] }))
        last = match.index + match[0].length
      }
      if (last < text.length) out.push(renderPlain(text.slice(last), 'p' + (index + 1)))
      return out
    }

    // ── 小工具 ──────────────────────────────────────────────────────────────

    function greeting() {
      var hour = new Date().getHours()
      if (hour < 5) return '夜深了，开始聊天吧'
      if (hour < 12) return '早上好，开始聊天吧'
      if (hour < 18) return '下午好，开始聊天吧'
      return '晚上好，开始聊天吧'
    }

    function friendlyError(raw) {
      var text = String(raw == null ? '' : raw)
      if (text.indexOf('AUTH') >= 0) return '账号未登录或授权已失效，请先在 DSH 里登录 DeepSeek。'
      if (text.indexOf('RATE_LIMIT') >= 0) return '请求太频繁，请稍后再试。'
      if (text.indexOf('ABORTED') >= 0) return '已停止生成。'
      if (text.indexOf('UPSTREAM') >= 0) return '上游服务暂时不可用，请稍后再试。'
      if (text.indexOf('没有返回内容') >= 0) return text
      return text === '' ? '模型调用失败' : text
    }

    function dayLabel(ts) {
      var now = new Date()
      var startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
      if (ts >= startToday) return '今天'
      if (ts >= startToday - 86400000) return '昨天'
      if (ts >= startToday - 6 * 86400000) return '7 天内'
      return '更早'
    }

    function modelOptions() {
      var catalog = state.catalog
      if (catalog === null) {
        return [{ value: '', label: state.catalogError === null ? '加载模型…' : '模型不可用', disabled: true }]
      }
      var options = []
      var seen = false
      catalog.providers.forEach(function (provider) {
        provider.models.forEach(function (model) {
          var value = provider.id + '::' + model.id
          if (value === selectedValue()) seen = true
          options.push({ value: value, label: model.name, title: provider.name + ' · ' + model.name })
        })
      })
      if (!seen && selectedValue() !== '') {
        options.unshift({ value: selectedValue(), label: state.model + '（默认）' })
      }
      if (options.length === 0) {
        options.push({ value: '', label: '没有可用模型', disabled: true })
      }
      return options
    }

    // ── 图标 ────────────────────────────────────────────────────────────────

    function sendIcon() {
      return h('svg', { viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
        h('path', {
          d: 'M8 13V3m0 0 4 4M8 3 4 7',
          stroke: 'currentColor',
          strokeWidth: 1.8,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }))
    }

    function stopIcon() {
      return h('svg', { viewBox: '0 0 16 16', 'aria-hidden': 'true' },
        h('rect', { x: 3.5, y: 3.5, width: 9, height: 9, rx: 2.5, fill: 'currentColor' }))
    }

    function sparkIcon() {
      return h('svg', { viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
        h('path', { d: 'M8 1.6l1.35 3.8L13 6.75l-3.65 1.35L8 11.9 6.65 8.1 3 6.75 6.65 5.4z', fill: 'currentColor' }))
    }

    function chevronIcon() {
      return h('svg', { className: 'dsc-chevron', viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
        h('path', { d: 'M4 6l4 4 4-4', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round' }))
    }

    function checkIcon() {
      return h('svg', { className: 'dsc-check', viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
        h('path', { d: 'M3.5 8.5 6.5 11.5 12.5 4.5', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round' }))
    }

    function plusIcon() {
      return h('svg', { viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
        h('path', { d: 'M8 3v10M3 8h10', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round' }))
    }

    function copyIcon() {
      return h('svg', { viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
        h('rect', { x: 5.5, y: 5.5, width: 7, height: 7, rx: 1.5, stroke: 'currentColor', strokeWidth: 1.3 }),
        h('path', { d: 'M10.5 5.5V4A1.5 1.5 0 0 0 9 2.5H4A1.5 1.5 0 0 0 2.5 4v5A1.5 1.5 0 0 0 4 10.5h1.5', stroke: 'currentColor', strokeWidth: 1.3 }))
    }

    function retryIcon() {
      return h('svg', { viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
        h('path', {
          d: 'M13 8a5 5 0 1 1-1.6-3.7M13 3v3h-3',
          stroke: 'currentColor',
          strokeWidth: 1.3,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }))
    }

    function downIcon() {
      return h('svg', { viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
        h('path', { d: 'M8 3v9m0 0 3.5-3.5M8 12 4.5 8.5', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }))
    }

    function pencilIcon() {
      return h('svg', { viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
        h('path', {
          d: 'M11.3 2.7a1.6 1.6 0 0 1 2.3 2.3l-7 7L3.3 13l.9-3.3z',
          stroke: 'currentColor',
          strokeWidth: 1.25,
          strokeLinejoin: 'round',
        }))
    }

    function trashIcon() {
      return h('svg', { viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
        h('path', {
          d: 'M3.5 4.5h9M6 4.5V3.2c0-.4.3-.7.7-.7h2.6c.4 0 .7.3.7.7v1.3M5 4.5l.6 8c0 .5.4.8.8.8h3.2c.4 0 .8-.3.8-.8l.6-8',
          stroke: 'currentColor',
          strokeWidth: 1.2,
          strokeLinecap: 'round',
        }))
    }

    function navIcon(size) {
      return h('svg', { viewBox: '0 0 20 20', width: size, height: size, fill: 'none', 'aria-hidden': 'true' },
        h('circle', { cx: 10, cy: 10, r: 7.1, stroke: 'currentColor', strokeWidth: 1.5 }),
        h('path', {
          d: 'M2.9 10h14.2M10 2.9c3.7 3.9 3.7 10.3 0 14.2M10 2.9c-3.7 3.9-3.7 10.3 0 14.2',
          stroke: 'currentColor',
          strokeWidth: 1.25,
        }))
    }

    // ── 组件：单条消息 ──────────────────────────────────────────────────────

    // ── 组件：胶囊菜单（模型 / 预设共用）──────────────────────────────────────

    /**
     * 一个药丸按钮 + 自绘下拉菜单，替代原生 select（原生弹层在深色主题下不可控）。
     * @param {object} props value / options / onSelect / prefix / title / placement
     */
    function MenuPill(props) {
      var openState = useState(false)
      var open = openState[0]
      var setOpen = openState[1]
      var rootRef = useRef(null)

      useEffect(function () {
        if (!open) return undefined
        function onDocClick(event) {
          var node = rootRef.current
          if (node !== null && typeof node.contains === 'function' && !node.contains(event.target)) setOpen(false)
        }
        function onKey(event) {
          if (event.key === 'Escape') setOpen(false)
        }
        document.addEventListener('mousedown', onDocClick)
        document.addEventListener('keydown', onKey)
        return function () {
          document.removeEventListener('mousedown', onDocClick)
          document.removeEventListener('keydown', onKey)
        }
      }, [open])

      var options = props.options || []
      var current = null
      for (var i = 0; i < options.length; i += 1) {
        if (options[i].value === props.value) current = options[i]
      }

      return h('div', {
        className: 'dsc-pill'
          + (props.className ? ' ' + props.className : '')
          + (open ? ' is-open' : ''),
        ref: rootRef,
        title: props.title,
      },
      h('button', {
        type: 'button',
        className: 'dsc-pill-btn',
        'aria-haspopup': 'listbox',
        'aria-expanded': open ? 'true' : 'false',
        onClick: function () { setOpen(!open) },
      },
      props.prefix ? h('span', { className: 'dsc-pill-prefix' }, props.prefix) : null,
      h('span', { className: 'dsc-pill-label' }, current ? current.label : (props.placeholder || '')),
      chevronIcon()),
      open
        ? h('div', {
          className: 'dsc-menu' + (props.placement === 'up' ? ' is-up' : ''),
          role: 'listbox',
        }, options.map(function (option) {
          var active = option.value === props.value
          return h('button', {
            key: 'o:' + option.value + ':' + option.label,
            type: 'button',
            role: 'option',
            'aria-selected': active ? 'true' : 'false',
            disabled: option.disabled === true,
            title: option.title || undefined,
            className: 'dsc-menu-item' + (active ? ' is-active' : '') + (option.disabled ? ' is-disabled' : ''),
            onClick: function () {
              setOpen(false)
              if (option.disabled !== true) props.onSelect(option.value)
            },
          },
          h('span', { className: 'dsc-menu-text' }, option.label),
          active ? checkIcon() : null)
        }))
        : null)
    }

    function MessageRow(props) {
      var message = props.message
      var index = props.index
      var streamingHere = props.streamingHere

      if (message.role === 'user') {
        return h('div', { className: 'dsc-row-user' },
          h('div', { className: 'dsc-bubble' }, message.content))
      }

      var empty = message.content === '' && (message.reasoning === undefined || message.reasoning === '')
      return h('div', { className: 'dsc-row-ai' },
        h('span', { className: 'dsc-avatar', 'aria-hidden': 'true' }, h('span', { className: 'dsc-whale' })),
        h('div', { className: 'dsc-md' },
          message.reasoning
            ? h('details', { className: 'dsc-think' },
              h('summary', null, '已深度思考'),
              h('div', { className: 'dsc-think-body' }, message.reasoning))
            : null,
          message.content !== ''
            ? renderRich(message.content)
            : (streamingHere && message.error === undefined
              ? h('div', { className: 'dsc-typing', 'aria-label': '正在生成' },
                h('span', { className: 'dsc-dot' }),
                h('span', { className: 'dsc-dot' }),
                h('span', { className: 'dsc-dot' }))
              : null),
          message.error !== undefined
            ? h('div', { className: 'dsc-error' },
              friendlyError(message.error),
              message.error !== friendlyError(message.error)
                ? h('div', { className: 'dsc-error-code' }, '错误详情：' + message.error)
                : null,
              !streamingHere && index > 0
                ? h('button', {
                  type: 'button',
                  className: 'dsc-retry',
                  onClick: function () { regenerate(index) },
                }, '重试')
                : null)
            : null,
          !empty && message.content !== ''
            ? h('div', { className: 'dsc-actions' },
              h('button', {
                type: 'button',
                className: 'dsc-action',
                title: '复制回答',
                'aria-label': '复制回答',
                onClick: function () {
                  copyText(message.content).catch(function () {})
                },
              }, copyIcon()),
              !streamingHere
                ? h('button', {
                  type: 'button',
                  className: 'dsc-action',
                  title: '重新生成',
                  'aria-label': '重新生成',
                  onClick: function () { regenerate(index) },
                }, retryIcon())
                : null)
            : null))
    }

    // ── 组件：输入卡 ────────────────────────────────────────────────────────

    function Composer(props) {
      var conv = props.conv
      var full = props.full
      var streamingHere = props.streamingHere
      var blocked = props.blocked
      var inputRef = useRef(null)
      var snap = useStore()

      useEffect(function () {
        var node = inputRef.current
        if (node === null) return
        node.style.height = 'auto'
        node.style.height = Math.min(node.scrollHeight, 200) + 'px'
      })

      useEffect(function () {
        if (!state.focusPending) return
        var node = inputRef.current
        if (node === null) return
        node.focus()
        var end = node.value.length
        try {
          node.setSelectionRange(end, end)
        } catch (error) {
          void error
        }
        state.focusPending = false
      })

      function submit() {
        if (state.streaming || blocked) return
        var text = conv.draft
        if (String(text).trim() === '') return
        void sendMessage(text, conv.id)
      }

      var efforts = reasoningEfforts()
      var deepDisabled = efforts.length === 0

      return h('div', { className: 'dsc-composer' },
        h('textarea', {
          ref: inputRef,
          className: 'dsc-input',
          rows: 1,
          value: conv.draft,
          placeholder: '给 DeepSeek 发送消息',
          'aria-label': '给 DeepSeek 发送消息',
          onChange: function (event) {
            conv.draft = event.target.value
            emit()
            save()
          },
          onKeyDown: function (event) {
            var composing = (event.nativeEvent && event.nativeEvent.isComposing) || event.keyCode === 229
            if (event.key === 'Enter' && !event.shiftKey && !composing) {
              event.preventDefault()
              submit()
            }
          },
        }),
        h('div', { className: 'dsc-tools' },
          h('div', { className: 'dsc-chips' },
            hasPresets()
              ? h(MenuPill, {
                className: 'dsc-preset',
                prefix: '预设',
                value: conv.preset || '',
                title: presetTitle(conv),
                options: presetOptions(conv),
                placement: 'up',
                onSelect: function (value) { pickPreset(conv, value) },
              })
              : null,
            h('button', {
              type: 'button',
              className: 'dsc-chip' + (snap.deepThink ? ' is-on' : ''),
              disabled: deepDisabled,
              title: deepDisabled ? '当前模型没有可用的深度思考档位' : '深度思考',
              onClick: function () {
                state.deepThink = !state.deepThink
                save()
                emit()
              },
            }, sparkIcon(), '深度思考')),
          h('div', { className: 'dsc-right' },
            streamingHere
              ? h('button', {
                type: 'button',
                className: 'dsc-send is-stop',
                title: '停止生成',
                'aria-label': '停止生成',
                onClick: stopStreaming,
              }, stopIcon())
              : h('button', {
                type: 'button',
                className: 'dsc-send',
                title: blocked ? '另一个对话正在生成' : '发送',
                'aria-label': '发送',
                disabled: blocked || String(conv.draft).trim() === '',
                onClick: submit,
              }, sendIcon()))))
    }

    // ── 组件：对话主区 ──────────────────────────────────────────────────────

    function ChatPanel(props) {
      var full = !!props.full
      var snap = useStore()
      var listRef = useRef(null)
      var bottomState = useState(true)
      var atBottom = bottomState[0]
      var setAtBottom = bottomState[1]
      var conv = findConversation(snap.activeId) || snap.conversations[0]
      var loadedRef = useRef(false)

      useEffect(function () {
        if (!loadedRef.current) {
          loadedRef.current = true
          loadCatalog()
          loadPresets()
        }
      }, [])

      // 切换会话时回到该会话底部。
      useEffect(function () {
        stickBottom = true
        setAtBottom(true)
      }, [snap.activeId])

      useEffect(function () {
        var node = listRef.current
        if (node !== null && stickBottom) node.scrollTop = node.scrollHeight
      })

      if (!conv) return null
      var messages = conv.messages
      var empty = messages.length === 0
      var streamingHere = snap.streaming && snap.streamingId === conv.id
      var blocked = snap.streaming && !streamingHere

      function onListScroll(event) {
        var node = event.target
        var nearBottom = node.scrollHeight - node.scrollTop - node.clientHeight < 48
        stickBottom = nearBottom
        setAtBottom(nearBottom)
      }

      function jumpToBottom() {
        var node = listRef.current
        if (node === null) return
        stickBottom = true
        setAtBottom(true)
        node.scrollTop = node.scrollHeight
      }

      var modelPill = h(MenuPill, {
        className: 'dsc-model-pill',
        value: selectedValue(),
        placeholder: '模型',
        title: snap.catalogError !== null ? '模型目录加载失败：' + snap.catalogError : '切换模型',
        options: modelOptions(),
        onSelect: pickModel,
      })

      var top = h('div', { className: 'dsc-top' },
        full
          ? h('span', { className: 'dsc-top-title' }, conv.title)
          : h('span', { className: 'dsc-brand' },
            h('span', { className: 'dsc-whale', 'aria-hidden': 'true' }),
            h('span', null, TITLE)),
        full ? null : h('div', { className: 'dsc-top-spacer' }),
        modelPill,
        h('button', {
          type: 'button',
          className: 'dsc-action',
          title: '新对话',
          'aria-label': '新对话',
          onClick: newConversation,
        }, plusIcon()))

      var catalogError = snap.catalogError !== null
        ? h('div', { className: 'dsc-catalog-error' },
          '模型目录加载失败：' + snap.catalogError,
          h('button', { type: 'button', onClick: retryCatalog }, '重试'))
        : null

      var composer = h(Composer, {
        conv: conv,
        full: full,
        streamingHere: streamingHere,
        blocked: blocked,
      })

      var body
      if (empty) {
        body = h('div', { className: 'dsc-home' },
          h('div', { className: 'dsc-hero' },
            h('span', { className: 'dsc-hero-mark', 'aria-hidden': 'true' }),
            h('h1', { className: 'dsc-hello' }, greeting()),
            h('p', { className: 'dsc-sub' }, '直接提问，或在页面里选中文字后用「引用原文 / 侧边对话」。')),
          catalogError,
          composer,
          full ? h('div', { className: 'dsc-note' }, '内容由 AI 生成，请仔细甄别') : null)
      } else {
        body = h('div', { className: 'dsc-body' },
          h('div', {
            className: 'dsc-list',
            ref: listRef,
            onScroll: onListScroll,
          },
          h('div', { className: 'dsc-thread' }, messages.map(function (message, index) {
            return h(MessageRow, {
              key: conv.id + ':' + index,
              message: message,
              index: index,
              streamingHere: streamingHere,
            })
          }))),
          atBottom
            ? null
            : h('button', {
              type: 'button',
              className: 'dsc-jump',
              title: '回到底部',
              'aria-label': '回到底部',
              onClick: jumpToBottom,
            }, downIcon()))
      }

      return h('div', {
        className: 'dsc-chat' + (full ? ' is-full' : ' is-side'),
        // 标记自身 UI：划词浮层不在自己的面板里弹出。
        'data-dsh-sidechat': 'chat',
      },
        top,
        body,
        empty
          ? null
          : h('div', { className: 'dsc-dock' },
            catalogError,
            composer,
            full ? h('div', { className: 'dsc-note' }, '内容由 AI 生成，请仔细甄别') : null),
        snap.notice !== null ? h('div', { className: 'dsc-toast', role: 'status' }, snap.notice) : null)
    }

    // ── 组件：历史栏 ────────────────────────────────────────────────────────

    function HistoryPane() {
      var snap = useStore()
      var queryState = useState('')
      var query = queryState[0]
      var setQuery = queryState[1]
      var editState = useState(null)
      var editingId = editState[0]
      var setEditingId = editState[1]
      var valueState = useState('')
      var editValue = valueState[0]
      var setEditValue = valueState[1]

      var needle = query.trim().toLowerCase()
      var list = snap.conversations.filter(function (conv) {
        if (needle === '') return true
        if (conv.title.toLowerCase().indexOf(needle) >= 0) return true
        for (var i = 0; i < conv.messages.length; i += 1) {
          if (String(conv.messages[i].content).toLowerCase().indexOf(needle) >= 0) return true
        }
        return false
      })

      var groups = []
      list.forEach(function (conv) {
        var label = dayLabel(conv.updatedAt)
        var group = null
        for (var i = 0; i < groups.length; i += 1) {
          if (groups[i].label === label) group = groups[i]
        }
        if (group === null) {
          group = { label: label, items: [] }
          groups.push(group)
        }
        group.items.push(conv)
      })

      function commitRename() {
        if (editingId !== null) renameConversation(editingId, editValue)
        setEditingId(null)
      }

      return h('div', { className: 'dsc-hist', 'data-dsh-sidechat': 'history' },
        h('div', { className: 'dsc-hist-brand' },
          h('span', { className: 'dsc-whale', 'aria-hidden': 'true' }),
          h('span', { className: 'dsc-hist-name' }, PANEL_LABEL),
          h('span', { className: 'dsc-hist-badge' }, '本地')),
        h('button', {
          type: 'button',
          className: 'dsc-newchat',
          onClick: newConversation,
        }, plusIcon(), '新对话'),
        h('input', {
          className: 'dsc-search',
          value: query,
          placeholder: '搜索对话',
          'aria-label': '搜索对话',
          onChange: function (event) { setQuery(event.target.value) },
        }),
        h('div', { className: 'dsc-hist-scroll' },
          groups.length === 0
            ? h('div', { className: 'dsc-hist-empty' }, needle === '' ? '还没有对话。' : '没有匹配的对话。')
            : groups.map(function (group) {
              return h('div', { key: group.label },
                h('div', { className: 'dsc-group' }, group.label),
                group.items.map(function (conv) {
                  var active = conv.id === snap.activeId
                  return h('div', {
                    key: conv.id,
                    className: 'dsc-item' + (active ? ' is-active' : ''),
                    title: conv.title,
                    onClick: function () {
                      if (editingId === conv.id) return
                      selectConversation(conv.id)
                    },
                  },
                  editingId === conv.id
                    ? h('input', {
                      className: 'dsc-rename',
                      value: editValue,
                      autoFocus: true,
                      onClick: function (event) { event.stopPropagation() },
                      onChange: function (event) { setEditValue(event.target.value) },
                      onBlur: commitRename,
                      onKeyDown: function (event) {
                        if (event.key === 'Enter') {
                          event.preventDefault()
                          commitRename()
                        } else if (event.key === 'Escape') {
                          event.preventDefault()
                          setEditingId(null)
                        }
                      },
                    })
                    : h('span', { className: 'dsc-item-title' }, conv.title),
                  h('span', { className: 'dsc-item-actions' },
                    h('button', {
                      type: 'button',
                      className: 'dsc-action',
                      title: '重命名',
                      'aria-label': '重命名',
                      onClick: function (event) {
                        event.stopPropagation()
                        setEditingId(conv.id)
                        setEditValue(conv.title)
                      },
                    }, pencilIcon()),
                    h('button', {
                      type: 'button',
                      className: 'dsc-action',
                      title: '删除对话',
                      'aria-label': '删除对话',
                      onClick: function (event) {
                        event.stopPropagation()
                        if (window.confirm('删除「' + conv.title + '」？此操作不可撤销。')) {
                          deleteConversation(conv.id)
                        }
                      },
                    }, trashIcon())))
                }))
            })),
        h('div', { className: 'dsc-hist-foot' }, '对话只保存在本机 · ' + snap.conversations.length + ' 个'))
    }

    function WebQAPanel() {
      return h('div', { className: 'dsc-page' },
        h(HistoryPane),
        h(ChatPanel, { full: true }))
    }

    function PanelIcon(props) {
      var size = props && typeof props.size === 'number' ? props.size : 20
      return h('span', {
        className: 'dsc-nav-icon' + (props && props.active ? ' is-active' : ''),
        style: { width: size + 'px', height: size + 'px' },
      }, navIcon(size))
    }

    function SideChatBody() {
      return h(ChatPanel, { full: false })
    }

    // ── 插件体 ──────────────────────────────────────────────────────────────

    return {
      name: TAB_ID,
      inject: ['slots', 'sidebarRightTabs', 'sidebarRight', 'layout'],
      apply: function (ctx) {
        pluginCtx = ctx

        ctx.effect(function () {
          return installStyles()
        }, 'dsh-sidechat: styles')

        ctx.effect(function () {
          return installSelectionBar()
        }, 'dsh-sidechat: selection bar')

        ctx.effect(function () {
          return ctx.sidebarRightTabs.register({
            id: TAB_ID,
            kind: KIND,
            priority: 'extension',
            title: function () {
              return TITLE
            },
            guide: [{
              id: 'sidechat',
              order: 20,
              title: function () {
                return TITLE
              },
              description: function () {
                return '选中文字可引用到主对话，或发起侧边对话'
              },
            }],
          })
        }, 'dsh-sidechat: tab type')

        // 主区面板：网页速答的完整页面（左历史 + 右对话）
        ctx.effect(function () {
          return ctx.slots.inject('main', function () {
            return ctx.slots.register({ name: 'main', key: PANEL_ID }, WebQAPanel)
          })
        }, 'dsh-sidechat: web panel')

        // 左侧栏顶部导航图标：每一项都按 id 派发到同名 main 面板
        ctx.effect(function () {
          return ctx.slots.inject('sidebar.panellist', function () {
            return ctx.slots.register({
              name: 'sidebar.panellist',
              id: PANEL_ID,
              order: 12,
              label: function () {
                return PANEL_LABEL
              },
            }, PanelIcon)
          })
        }, 'dsh-sidechat: web panel icon')

        ctx.effect(function () {
          return ctx.slots.inject('sidebar.right.pane.tab', function () {
            return ctx.slots.register({
              name: 'sidebar.right.pane.tab',
              key: TAB_ID,
            }, SideChatBody)
          })
        }, 'dsh-sidechat: tab body')
      },
    }
  },
})
