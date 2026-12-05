/**
 * dsh-sidechat —— 客户端半边。
 *
 * 两个部分：
 *   1. 右侧栏（right sidebar）里的一个官方 tab 类型：面板本体是一段紧凑的
 *      流式对话界面，数据来自同源的 /plugins/dsh-sidechat/api。
 *   2. 全局划词浮层：在页面任意位置选中文字后浮出「插入 / 直接问」，
 *      点击后把文本写进侧栏对话框（或直接发送）。浮层用原生 DOM 实现，
 *      与面板共用一个模块级 store，所以面板没打开时也能用。
 *
 * 所有注册都挂在 ctx.effect 上，插件卸载即撤销；对话与草稿存在 localStorage。
 */
window.__ModuleLoader__.load({
  id: 'dsh-sidechat',
  factory(require) {
    var React = require('react')
    var h = React.createElement
    var useState = React.useState
    var useEffect = React.useEffect
    var useRef = React.useRef

    /** tab 类型实现 id（也是 body 注册的 key） */ 
    var TAB_ID = 'dsh-sidechat'
    /** tab 类型判别值，`openTab` 用它 */
    var KIND = 'sidechat'
    /** 面板标题（tab chip 与引导页卡片共用） */
    var TITLE = '侧栏对话'
    var API = '/plugins/dsh-sidechat/api'
    var STORAGE_KEY = 'dsh.sidechat.v1'
    var MAX_MESSAGES = 100

    // ── 模块级 store ────────────────────────────────────────────────────────

    var state = {
      messages: [],
      draft: '',
      provider: null,
      model: null,
      catalog: null,
      catalogError: null,
      deepThink: false,
      streaming: false,
      focusPending: false,
      pendingAsk: null,
      tick: 0,
    }

    /** 面板引用注入的 ctx，供划词浮层打开 tab。 */
    var pluginCtx = null

    var listeners = new Set()
    var saveTimer = 0
    var emitTimer = 0
    var abortController = null
    var catalogLoading = false
    var submitLock = false
    /** 用户是否停在列表底部：决定流式输出时要不要自动跟随。 */
    var stickBottom = true

    function loadPersisted() {
      try {
        var raw = window.localStorage.getItem(STORAGE_KEY)
        if (!raw) return
        var saved = JSON.parse(raw)
        if (Array.isArray(saved.messages)) state.messages = saved.messages.slice(-MAX_MESSAGES)
        if (typeof saved.draft === 'string') state.draft = saved.draft
        if (typeof saved.provider === 'string') state.provider = saved.provider
        if (typeof saved.model === 'string') state.model = saved.model
        if (typeof saved.deepThink === 'boolean') state.deepThink = saved.deepThink
      } catch (error) {
        // 坏数据不应阻止面板出现：忽略并从空对话开始。
        void error
      }
    }

    function save() {
      window.clearTimeout(saveTimer)
      saveTimer = window.setTimeout(function () {
        try {
          window.localStorage.setItem(STORAGE_KEY, JSON.stringify({
            messages: state.messages.slice(-MAX_MESSAGES),
            draft: state.draft,
            provider: state.provider,
            model: state.model,
            deepThink: state.deepThink,
          }))
        } catch (error) {
          void error
        }
      }, 400)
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

    loadPersisted()

    // ── 对话引擎（与 React 解耦，面板未挂载也能跑） ─────────────────────────

    function requestMessages(exclude) {
      var out = []
      state.messages.forEach(function (message) {
        if (message === exclude) return
        if (message.error !== undefined && message.content === '') return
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

    function sendMessage(text) {
      var content = String(text == null ? '' : text).trim()
      if (content === '' || state.streaming || submitLock) return Promise.resolve()
      submitLock = true
      var userMessage = { role: 'user', content: content }
      var assistant = { role: 'assistant', content: '', reasoning: '', error: undefined }
      state.messages.push(userMessage, assistant)
      state.draft = ''
      state.streaming = true
      state.pendingAsk = null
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
          messages: requestMessages(assistant),
          provider: state.provider,
          model: state.model,
          reasoningEffort: reasoningEffort(),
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
          if (error && error.name === 'AbortError') assistant.error = '已停止'
          else assistant.error = (error && error.message) || String(error)
        })
        .then(function () {
          window.clearTimeout(emitTimer)
          emitTimer = 0
          submitLock = false
          state.streaming = false
          abortController = null
          if (assistant.content === '' && assistant.reasoning === '' && assistant.error === undefined) {
            assistant.error = '模型没有返回内容'
          }
          save()
          emit()
        })
    }

    function stopStreaming() {
      if (abortController !== null) abortController.abort()
    }

    function clearChat() {
      if (state.streaming) stopStreaming()
      state.messages = []
      state.pendingAsk = null
      save()
      emit()
    }

    function insertText(text) {
      if (String(text == null ? '' : text).trim() === '') return false
      var block = quote(text)
      state.draft = state.draft === '' ? block : state.draft + '\n\n' + block
      state.focusPending = true
      save()
      emit()
      return true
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

    function askAbout(text) {
      openPanel()
      state.pendingAsk = askPrompt(text)
      emit()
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

    function selectedValue() {
      if (!state.provider || !state.model) return ''
      return state.provider + '::' + state.model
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
        button('插入', function () {
          if (insertText(lastText)) openPanel()
        }),
        button('直接问', function () {
          askAbout(lastText)
        })
      )

      function hide() {
        bar.style.display = 'none'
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
          rect = selection.getRangeAt(0).getBoundingClientRect()
        } catch (error) {
          void error
        }
        if (rect === null || (rect.width === 0 && rect.height === 0)) {
          var focus = selection.focusNode
          var element = focus === null ? null : (focus.nodeType === 1 ? focus : focus.parentElement)
          if (element === null) return hide()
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

    var CSS = [
      // 视觉基线取自官方开源 chat-demo（deepseek-ai/chat-demo，MIT）的输入区：
      // 24px 圆角卡片、34px 圆形发送键、18px 药丸开关，颜色全部走 DSH 设计令牌。
      '.dsc-panel{display:flex;flex-direction:column;height:100%;min-height:0;background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-primary,#1f2024);font:14px/1.6 system-ui,-apple-system,"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif;}',
      '.dsc-head{display:flex;align-items:center;gap:8px;padding:10px 12px 6px;flex:0 0 auto;min-width:0;}',
      '.dsc-select{flex:1 1 auto;max-width:190px;min-width:0;height:30px;font:12.5px/1.2 inherit;color:var(--dsw-alias-label-primary,#1f2024);background:transparent;border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.1));border-radius:15px;padding:0 10px;outline:none;cursor:pointer;}',
      '.dsc-btn{flex:0 0 auto;font:12.5px/1 inherit;color:var(--dsw-alias-label-secondary,#8a8f99);background:transparent;border:0;border-radius:14px;padding:7px 9px;cursor:pointer;white-space:nowrap;}',
      '.dsc-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(38,49,72,.06));color:var(--dsw-alias-label-primary,#1f2024);}',
      '.dsc-list{flex:1 1 auto;min-height:0;overflow:auto;padding:6px 14px 14px;display:flex;flex-direction:column;gap:16px;}',
      '.dsc-hero{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;padding:44px 6px 30px;text-align:center;}',
      '.dsc-logo{width:38px;height:38px;background:var(--dsw-alias-brand-primary,#4d6bfe);-webkit-mask:url("/plugins/dsh-sidechat/api/logo.svg") center/contain no-repeat;mask:url("/plugins/dsh-sidechat/api/logo.svg") center/contain no-repeat;}',
      '.dsc-hero-title{margin-top:4px;font-size:20px;line-height:1.4;font-weight:600;letter-spacing:.2px;}',
      '.dsc-hero-sub{max-width:260px;font-size:12.5px;line-height:1.75;color:var(--dsw-alias-label-secondary,#8a8f99);}',
      '.dsc-user{align-self:flex-end;max-width:88%;white-space:pre-wrap;word-break:break-word;background:var(--dsw-alias-button-ghost-active-fill,rgba(77,107,254,.08));color:var(--dsw-alias-label-primary,#1f2024);border-radius:14px;padding:8px 12px;font-size:14px;line-height:1.6;}',
      '.dsc-bot{display:flex;align-self:stretch;align-items:flex-start;gap:8px;}',
      '.dsc-avatar{flex:0 0 auto;width:22px;height:22px;margin-top:3px;border-radius:50%;background:var(--dsw-alias-brand-primary,#4d6bfe);-webkit-mask:url("/plugins/dsh-sidechat/api/logo.svg") center/contain no-repeat;mask:url("/plugins/dsh-sidechat/api/logo.svg") center/contain no-repeat;}',
      '.dsc-bot-body{flex:1 1 auto;min-width:0;word-break:break-word;}',
      '.dsc-think{margin-bottom:8px;padding:8px 10px;border-radius:10px;background:var(--dsw-alias-bg-layer-3,rgba(127,127,127,.08));font-size:12.5px;color:var(--dsw-alias-label-secondary,#8a8f99);}',
      '.dsc-think summary{cursor:pointer;user-select:none;font-weight:500;}',
      '.dsc-think-body{white-space:pre-wrap;margin-top:4px;line-height:1.65;}',
      '.dsc-rich{white-space:normal;font-size:14px;line-height:1.72;}',
      '.dsc-gap{height:.55em;}',
      '.dsc-code{margin:8px 0;padding:10px 12px;border-radius:12px;background:var(--dsw-alias-markdown-code-block,rgba(127,127,127,.12));overflow:auto;font:12px/1.55 ui-monospace,SFMono-Regular,Consolas,"Cascadia Mono",monospace;}',
      '.dsc-code code{font:inherit;}',
      '.dsc-inline-code{padding:1px 5px;border-radius:5px;background:var(--dsw-alias-markdown-inline-code,rgba(127,127,127,.14));font:12px/1.45 ui-monospace,SFMono-Regular,Consolas,monospace;}',
      '.dsc-error{margin-top:6px;color:var(--dsw-alias-state-error-primary,#d9534f);font-size:12px;line-height:1.6;white-space:pre-wrap;}',
      '.dsc-catalog{padding:0 14px 4px;color:var(--dsw-alias-state-warning-primary,#c58a00);font-size:11.5px;}',
      '.dsc-composer{flex:0 0 auto;margin:0 10px 10px;border-radius:24px;border:1px solid var(--dsw-alias-border-l2-darkmode-thin,var(--dsw-alias-border-l2,rgba(0,0,0,.1)));background:var(--dsw-specific-input-major,var(--dsw-alias-bg-layer-2,#fff));box-shadow:0 4px 10px rgba(0,0,0,.02),0 2px 4px rgba(0,0,0,.04);overflow:hidden;cursor:text;}',
      '.dsc-input{display:block;box-sizing:border-box;width:100%;min-height:56px;max-height:200px;margin:0;padding:12px 14px 0 16px;border:0;outline:none;resize:none;background:transparent;color:inherit;font:16px/24px inherit;caret-color:var(--dsw-alias-brand-text,var(--dsw-alias-brand-primary,#4d6bfe));}',
      '.dsc-input::placeholder{color:var(--dsw-alias-label-caption,#a8adb8);}',
      '.dsc-tools{display:flex;align-items:center;gap:8px;padding:10px 10px;margin-top:2px;}',
      '.dsc-toggles{display:flex;flex:1 1 auto;min-width:0;gap:8px;}',
      '.dsc-chip{display:inline-flex;flex:0 0 auto;align-items:center;gap:4px;height:32px;padding:0 10px;border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.1));border-radius:16px;background:transparent;color:var(--dsw-alias-label-primary,#1f2024);font:500 12.5px/20px inherit;white-space:nowrap;cursor:pointer;transition:background .2s,border-color .2s,color .2s;}',
      '.dsc-chip:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(38,49,72,.06));}',
      '.dsc-chip.on{border-color:var(--dsw-alias-button-ghost-active-border,rgba(77,107,254,.45));background:var(--dsw-alias-button-ghost-active-fill,rgba(77,107,254,.08));color:var(--dsw-alias-brand-text,var(--dsw-alias-brand-primary,#4d6bfe));}',
      '.dsc-chip:disabled{opacity:.4;cursor:not-allowed;}',
      '.dsc-spark{flex:0 0 auto;width:14px;height:14px;}',
      '.dsc-send{display:flex;align-items:center;justify-content:center;flex:0 0 auto;width:34px;height:34px;margin-left:auto;padding:0;border:0;border-radius:50%;background:var(--dsw-alias-button-primary-fill,var(--dsw-alias-brand-primary,#4d6bfe));color:#fff;cursor:pointer;transition:background .2s,opacity .2s;}',
      '.dsc-send svg{width:16px;height:16px;}',
      '.dsc-send:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover,#5f7bff);}',
      '.dsc-send:disabled{opacity:.4;cursor:not-allowed;}',
      '.dsc-send.stop{background:var(--dsw-alias-label-primary,#1f2024);}',
      '.dsc-send.stop svg{width:12px;height:12px;}',
      '.dsc-selbar{position:fixed;z-index:2147483000;display:none;gap:4px;padding:4px;border-radius:10px;background:var(--dsw-alias-bg-layer-3,#1f2024);box-shadow:0 6px 22px rgba(0,0,0,.28);user-select:none;}',
      '.dsc-selbar-btn{font:12px/1 system-ui,sans-serif;color:#fff;background:transparent;border:0;border-radius:7px;padding:7px 10px;cursor:pointer;white-space:nowrap;}',
      '.dsc-selbar-btn:hover{background:rgba(255,255,255,.16);}',
      '.dsc-chip:focus-visible,.dsc-send:focus-visible,.dsc-btn:focus-visible,.dsc-select:focus-visible,.dsc-selbar-btn:focus-visible,.dsc-entry:focus-visible,.dsc-iconbtn:focus-visible,.dsc-action:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#4d6bfe);outline-offset:1px;}',
      // ── 顶部品牌栏 ─────────────────────────────────────────────────────────
      '.dsc-head{padding:8px 10px;gap:6px;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.06));}',
      '.dsc-brand{display:flex;flex:0 0 auto;align-items:center;gap:5px;color:var(--dsw-alias-label-primary,#1f2024);}',
      '.dsc-brand-icon{width:18px;height:18px;background:var(--dsw-alias-brand-primary,#4d6bfe);-webkit-mask:url("/plugins/dsh-sidechat/api/logo.svg") center/contain no-repeat;mask:url("/plugins/dsh-sidechat/api/logo.svg") center/contain no-repeat;}',
      '.dsc-brand-name{font-size:13px;font-weight:600;letter-spacing:.1px;}',
      '.dsc-model{position:relative;display:flex;flex:1 1 auto;justify-content:flex-end;min-width:0;}',
      '.dsc-model .dsc-select{max-width:160px;border:0;background:transparent;padding:0 20px 0 6px;height:28px;border-radius:14px;appearance:none;-webkit-appearance:none;text-overflow:ellipsis;color:var(--dsw-alias-label-secondary,#8a8f99);}',
      '.dsc-model .dsc-select:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(38,49,72,.06));color:var(--dsw-alias-label-primary,#1f2024);}',
      '.dsc-chevron{position:absolute;right:5px;top:50%;width:12px;height:12px;margin-top:-6px;pointer-events:none;color:var(--dsw-alias-label-caption,#a8adb8);}',
      '.dsc-iconbtn{display:flex;flex:0 0 auto;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary,#8a8f99);cursor:pointer;}',
      '.dsc-iconbtn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(38,49,72,.06));color:var(--dsw-alias-label-primary,#1f2024);}',
      '.dsc-iconbtn svg{width:16px;height:16px;}',
      // ── 首页：招呼 + 输入卡居中 ─────────────────────────────────────────────
      '.dsc-panel-home .dsc-home{flex:1 1 auto;min-height:0;overflow:auto;display:flex;flex-direction:column;justify-content:safe center;gap:18px;padding:12px 14px 24px;}',
      '.dsc-panel-home .dsc-hero{padding:0 4px;}',
      '.dsc-panel-home .dsc-composer{margin:0;}',
      '.dsc-hero-title{font-size:21px;}',
      // ── 消息操作 / 代码块 ───────────────────────────────────────────────────
      '.dsc-actions{display:flex;gap:2px;margin-top:2px;opacity:0;transition:opacity .15s;}',
      '.dsc-bot:hover .dsc-actions,.dsc-bot:focus-within .dsc-actions{opacity:1;}',
      '.dsc-action{display:flex;align-items:center;justify-content:center;width:26px;height:26px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-caption,#a8adb8);cursor:pointer;}',
      '.dsc-action:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(38,49,72,.06));color:var(--dsw-alias-label-primary,#1f2024);}',
      '.dsc-action svg{width:14px;height:14px;}',
      '.dsc-code-wrap{margin:8px 0;border-radius:12px;background:var(--dsw-alias-markdown-code-block,rgba(127,127,127,.12));overflow:hidden;}',
      '.dsc-code-wrap .dsc-code{margin:0;border-radius:0;background:transparent;}',
      '.dsc-code-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 10px;border-bottom:1px solid rgba(127,127,127,.14);font:11px/1.4 ui-monospace,Consolas,monospace;color:var(--dsw-alias-label-caption,#a8adb8);}',
      '.dsc-code-copy{padding:3px 8px;border:0;border-radius:6px;background:transparent;color:inherit;font:11px/1.4 inherit;cursor:pointer;}',
      '.dsc-code-copy:hover{background:rgba(127,127,127,.16);color:var(--dsw-alias-label-primary,#1f2024);}',
      // ── 轻量 Markdown ──────────────────────────────────────────────────────
      '.dsc-h1{margin:8px 0 2px;font-size:17px;font-weight:600;}',
      '.dsc-h2{margin:8px 0 2px;font-size:15.5px;font-weight:600;}',
      '.dsc-h3{margin:6px 0 2px;font-size:14px;font-weight:600;}',
      '.dsc-li{display:flex;gap:6px;padding-left:2px;}',
      '.dsc-li-dot{flex:0 0 auto;color:var(--dsw-alias-label-caption,#a8adb8);}',
      '.dsc-quote{padding:1px 0 1px 10px;border-left:2px solid var(--dsw-alias-brand-primary,#4d6bfe);color:var(--dsw-alias-label-secondary,#8a8f99);}',
      '.dsc-link{color:var(--dsw-alias-brand-text,var(--dsw-alias-brand-primary,#4d6bfe));text-decoration:none;border-bottom:1px solid currentColor;}',
      '.dsc-cursor{display:inline-block;width:7px;height:15px;margin-left:2px;vertical-align:-2px;border-radius:2px;background:var(--dsw-alias-brand-primary,#4d6bfe);animation:dsc-blink 1s steps(2,start) infinite;}',
      '@keyframes dsc-blink{0%,49%{opacity:1}50%,100%{opacity:0}}',
      // ── 回到底部 / 附件键 ───────────────────────────────────────────────────
      '.dsc-scroll{position:absolute;right:16px;bottom:132px;display:flex;align-items:center;justify-content:center;width:30px;height:30px;border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.1));border-radius:50%;background:var(--dsw-alias-bg-layer-2,#fff);color:var(--dsw-alias-label-secondary,#8a8f99);box-shadow:0 2px 8px rgba(0,0,0,.08);cursor:pointer;z-index:2;}',
      '.dsc-scroll:hover{color:var(--dsw-alias-label-primary,#1f2024);}',
      '.dsc-scroll svg{width:14px;height:14px;}',
      '.dsc-panel{position:relative;}',
      '.dsc-attach{display:flex;flex:0 0 auto;align-items:center;justify-content:center;width:30px;height:30px;padding:0;border:0;border-radius:50%;background:transparent;color:var(--dsw-alias-label-caption,#a8adb8);cursor:not-allowed;opacity:.6;}',
      '.dsc-attach svg{width:16px;height:16px;}',
      '.dsc-toggles{overflow-x:auto;scrollbar-width:none;}',
      '.dsc-toggles::-webkit-scrollbar{display:none;}',
      // ── 左侧栏入口 ─────────────────────────────────────────────────────────
      '.dsc-entry{display:flex;align-items:center;gap:8px;width:100%;height:36px;padding:0 8px;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary,#8a8f99);font:13px/1 inherit;text-align:left;white-space:nowrap;overflow:hidden;cursor:pointer;}',
      '.dsc-entry:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(38,49,72,.06));color:var(--dsw-alias-label-primary,#1f2024);}',
      '.dsc-entry:not(.dsc-entry-wide){justify-content:center;width:36px;height:36px;margin:0 auto;padding:0;}',
      '.dsc-entry-icon{flex:0 0 auto;width:18px;height:18px;background:currentColor;-webkit-mask:url("/plugins/dsh-sidechat/api/logo.svg") center/contain no-repeat;mask:url("/plugins/dsh-sidechat/api/logo.svg") center/contain no-repeat;}',
      '.dsc-entry-label{overflow:hidden;text-overflow:ellipsis;}',
      // ── 流式等待点 ─────────────────────────────────────────────────────────
      '.dsc-typing{display:flex;gap:4px;padding:4px 0 0;}',
      '.dsc-dot{width:5px;height:5px;border-radius:50%;background:var(--dsw-alias-label-caption,#a8adb8);animation:dsc-pulse 1.2s ease-in-out infinite;}',
      '.dsc-dot:nth-child(2){animation-delay:.15s;}',
      '.dsc-dot:nth-child(3){animation-delay:.3s;}',
      '@keyframes dsc-pulse{0%,80%,100%{opacity:.25}40%{opacity:1}}',
    ].join('')

    function installStyles() {
      if (document.querySelector('style[data-dsh-sidechat]') !== null) return function () {}
      var style = document.createElement('style')
      style.setAttribute('data-dsh-sidechat', 'styles')
      style.textContent = CSS
      document.head.append(style)
      return function () {
        style.remove()
      }
    }

    // ── React 面板 ──────────────────────────────────────────────────────────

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

    /** 带语言标签与复制按钮的代码块。 */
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

    /** 轻量 Markdown：标题、列表、引用、链接、粗体、行内代码；其余按纯文本。 */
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

    function modelOptions() {
      var catalog = state.catalog
      if (catalog === null) {
        return [h('option', { key: 'loading', value: '' }, state.catalogError === null ? '加载模型…' : '模型不可用')]
      }
      var options = []
      var seen = false
      catalog.providers.forEach(function (provider) {
        provider.models.forEach(function (model) {
          var value = provider.id + '::' + model.id
          if (value === selectedValue()) seen = true
          options.push(h('option', { key: value, value: value }, provider.name + ' · ' + model.name))
        })
      })
      if (!seen && selectedValue() !== '') {
        options.unshift(h('option', { key: 'current', value: selectedValue() }, state.model + '（默认）'))
      }
      if (options.length === 0) {
        options.push(h('option', { key: 'empty', value: '' }, '没有可用模型'))
      }
      return options
    }

    /** 按当前时间给一句和官方首页一致的问候。 */
    function greeting() {
      var hour = new Date().getHours()
      if (hour < 5) return '夜深了，开始聊天吧'
      if (hour < 12) return '早上好，开始聊天吧'
      if (hour < 18) return '下午好，开始聊天吧'
      return '晚上好，开始聊天吧'
    }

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
      return h('svg', { className: 'dsc-spark', viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
        h('path', { d: 'M8 1.6l1.35 3.8L13 6.75l-3.65 1.35L8 11.9 6.65 8.1 3 6.75 6.65 5.4z', fill: 'currentColor' }))
    }

    function globeIcon() {
      return h('svg', { className: 'dsc-spark', viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
        h('circle', { cx: 8, cy: 8, r: 5.6, stroke: 'currentColor', strokeWidth: 1.25 }),
        h('path', {
          d: 'M2.4 8h11.2M8 2.4c3 3 3 8.2 0 11.2M8 2.4c-3 3-3 8.2 0 11.2',
          stroke: 'currentColor',
          strokeWidth: 1.1,
        }))
    }

    function chevronIcon() {
      return h('svg', { className: 'dsc-chevron', viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
        h('path', { d: 'M4 6l4 4 4-4', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round' }))
    }

    function plusIcon() {
      return h('svg', { viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
        h('path', { d: 'M8 3v10M3 8h10', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round' }))
    }

    function attachIcon() {
      return h('svg', { viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
        h('path', {
          d: 'M10.6 4.2 5.9 8.9a2.2 2.2 0 0 0 3.1 3.1l4.8-4.8a3.8 3.8 0 0 0-5.4-5.4L3.6 6.6a5.4 5.4 0 0 0 7.6 7.6l3.2-3.2',
          stroke: 'currentColor',
          strokeWidth: 1.3,
          strokeLinecap: 'round',
        }))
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

    /** 重新生成某条回答：从它前面的用户消息开始重放，丢弃旧分支。 */
    function regenerate(index) {
      if (state.streaming) return
      var target = state.messages[index]
      if (!target || target.role !== 'assistant') return
      var userIndex = index - 1
      while (userIndex >= 0 && state.messages[userIndex].role !== 'user') userIndex -= 1
      if (userIndex < 0) return
      var text = state.messages[userIndex].content
      state.messages = state.messages.slice(0, userIndex)
      save()
      emit()
      void sendMessage(text)
    }

    function SideChatBody() {
      var snap = useStore()
      var listRef = useRef(null)
      var inputRef = useRef(null)

      useEffect(function () {
        loadCatalog()
      }, [])

      useEffect(function () {
        // 划词「插入」可能发生在面板尚未打开时：挂载后会补一次聚焦。
        if (!state.focusPending) return
        state.focusPending = false
        var input = inputRef.current
        if (input === null) return
        input.focus()
        try {
          input.setSelectionRange(input.value.length, input.value.length)
        } catch (error) {
          void error
        }
      }, [snap.tick])

      useEffect(function () {
        if (state.pendingAsk === null) return
        var text = state.pendingAsk
        state.pendingAsk = null
        var input = inputRef.current
        if (input !== null) input.style.height = ''
        void sendMessage(text)
      }, [snap.tick])

      useEffect(function () {
        var list = listRef.current
        if (list !== null && stickBottom) list.scrollTop = list.scrollHeight
      }, [snap.tick, snap.messages.length])

      /** 提交：先收起输入框高度，再交给带互斥锁的发送引擎。 */
      var submit = function () {
        var input = inputRef.current
        if (input !== null) input.style.height = ''
        void sendMessage(state.draft)
      }

      var onModelChange = function (event) {
        var value = event.target.value
        var split = value.indexOf('::')
        if (split < 0) return
        state.provider = value.slice(0, split)
        state.model = value.slice(split + 2)
        save()
        emit()
      }

      var onInput = function (event) {
        state.draft = event.target.value
        // 跟着内容长高，最多 200px；超出后交给 textarea 自己滚动。
        event.target.style.height = 'auto'
        event.target.style.height = Math.min(event.target.scrollHeight, 200) + 'px'
        save()
        emit()
      }

      var onKeyDown = function (event) {
        if (event.key !== 'Enter' || event.shiftKey) return
        if (event.nativeEvent && event.nativeEvent.isComposing) return
        event.preventDefault()
        submit()
      }

      var toggleDeep = function () {
        state.deepThink = !state.deepThink
        save()
        emit()
      }

      var hasMessages = snap.messages.length > 0
      var deepAvailable = reasoningEfforts().length > 0
      var atBottomState = useState(true)
      var atBottom = atBottomState[0]
      var setAtBottom = atBottomState[1]

      var onListScroll = function (event) {
        var el = event.target
        var bottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48
        stickBottom = bottom
        setAtBottom(bottom)
      }

      var jumpToBottom = function () {
        var list = listRef.current
        if (list !== null) list.scrollTop = list.scrollHeight
        stickBottom = true
        setAtBottom(true)
      }

      var header = h('div', { className: 'dsc-head' },
        h('div', { className: 'dsc-brand' },
          h('span', { className: 'dsc-brand-icon', 'aria-hidden': 'true' }),
          h('span', { className: 'dsc-brand-name' }, 'DeepSeek')),
        h('div', { className: 'dsc-model' },
          h('select', {
            className: 'dsc-select',
            value: selectedValue(),
            onChange: onModelChange,
            title: '选择模型',
            'aria-label': '选择模型',
          }, modelOptions()),
          chevronIcon()),
        h('button', {
          type: 'button',
          className: 'dsc-iconbtn',
          onClick: clearChat,
          title: '新对话',
          'aria-label': '新对话',
        }, plusIcon()))

      var composer = h('div', { className: 'dsc-composer' },
        h('textarea', {
          className: 'dsc-input',
          ref: inputRef,
          value: snap.draft,
          placeholder: '给 DeepSeek 发送消息',
          rows: 1,
          onChange: onInput,
          onKeyDown: onKeyDown,
          'aria-label': '给 DeepSeek 发送消息',
        }),
        h('div', { className: 'dsc-tools' },
          h('div', { className: 'dsc-toggles' },
            h('button', {
              type: 'button',
              className: 'dsc-chip' + (snap.deepThink && deepAvailable ? ' on' : ''),
              onClick: toggleDeep,
              disabled: !deepAvailable,
              title: deepAvailable ? '切换深度思考' : '当前模型未提供深度思考档位',
              'aria-pressed': snap.deepThink && deepAvailable ? 'true' : 'false',
            }, sparkIcon(), h('span', null, '深度思考')),
            h('button', {
              type: 'button',
              className: 'dsc-chip',
              disabled: true,
              title: '当前通道未接入联网搜索',
            }, globeIcon(), h('span', null, '智能搜索'))),
          h('button', {
            type: 'button',
            className: 'dsc-attach',
            disabled: true,
            title: '暂不支持附件',
            'aria-label': '附件（暂不支持）',
          }, attachIcon()),
          snap.streaming
            ? h('button', {
              type: 'button',
              className: 'dsc-send stop',
              onClick: stopStreaming,
              title: '停止生成',
              'aria-label': '停止生成',
            }, stopIcon())
            : h('button', {
              type: 'button',
              className: 'dsc-send',
              onClick: submit,
              disabled: snap.draft.trim() === '',
              title: '发送',
              'aria-label': '发送',
            }, sendIcon())))

      var catalogError = snap.catalogError !== null
        ? h('div', { className: 'dsc-catalog' }, '模型列表加载失败：' + snap.catalogError)
        : null

      if (!hasMessages) {
        return h('div', { className: 'dsc-panel dsc-panel-home', 'data-dsh-sidechat': 'panel' },
          header,
          catalogError,
          h('div', { className: 'dsc-home' },
            h('div', { className: 'dsc-hero' },
              h('div', { className: 'dsc-logo', 'aria-hidden': 'true' }),
              h('div', { className: 'dsc-hero-title' }, greeting()),
              h('div', { className: 'dsc-hero-sub' }, '直接提问，或在页面里选中文字后用「插入 / 直接问」带进来。')),
            composer))
      }

      return h('div', { className: 'dsc-panel', 'data-dsh-sidechat': 'panel' },
        header,
        catalogError,
        h('div', { className: 'dsc-list', ref: listRef, onScroll: onListScroll },
          snap.messages.map(function (message, index) {
            if (message.role === 'user') {
              return h('div', { key: index, className: 'dsc-user' }, message.content)
            }
            var last = index === snap.messages.length - 1
            return h('div', { key: index, className: 'dsc-bot' },
              h('div', { className: 'dsc-avatar', 'aria-hidden': 'true' }),
              h('div', { className: 'dsc-bot-body' },
                message.reasoning
                  ? h('details', { className: 'dsc-think' },
                    h('summary', null, '深度思考'),
                    h('div', { className: 'dsc-think-body' }, message.reasoning))
                  : null,
                message.content
                  ? h('div', { className: 'dsc-rich' }, renderRich(message.content))
                  : (message.error === undefined ? h('div', { className: 'dsc-hero-sub' }, '正在生成…') : null),
                last && snap.streaming
                  ? h('div', { className: 'dsc-typing' },
                    h('span', { className: 'dsc-dot' }),
                    h('span', { className: 'dsc-dot' }),
                    h('span', { className: 'dsc-dot' }))
                  : null,
                message.error !== undefined
                  ? h('div', { className: 'dsc-error' }, message.error)
                  : null,
                h('div', { className: 'dsc-actions' },
                  message.content
                    ? h('button', {
                      type: 'button',
                      className: 'dsc-action',
                      title: '复制回答',
                      'aria-label': '复制回答',
                      onClick: function () {
                        copyText(message.content).catch(function () {})
                      },
                    }, copyIcon())
                    : null,
                  last && !snap.streaming
                    ? h('button', {
                      type: 'button',
                      className: 'dsc-action',
                      title: '重新生成',
                      'aria-label': '重新生成',
                      onClick: function () { regenerate(index) },
                    }, retryIcon())
                    : null)
              ))
          })),
        atBottom
          ? null
          : h('button', {
            type: 'button',
            className: 'dsc-scroll',
            onClick: jumpToBottom,
            title: '回到底部',
            'aria-label': '回到底部',
          }, downIcon()),
        composer)
    }

    /** 左侧栏入口：点击打开/聚焦右侧栏对话。 */
    function openFromEntry() {
      state.focusPending = true
      emit()
      openPanel()
    }

    function SidebarEntry(props) {
      var wide = !!(props && props.wide)
      return h('button', {
        type: 'button',
        className: 'dsc-entry' + (wide ? ' dsc-entry-wide' : ''),
        onClick: openFromEntry,
        title: TITLE,
        'aria-label': '打开侧栏对话',
      },
      h('span', { className: 'dsc-entry-icon', 'aria-hidden': 'true' }),
      wide ? h('span', { className: 'dsc-entry-label' }, TITLE) : null)
    }

    // ── 插件体 ──────────────────────────────────────────────────────────────

    return {
      name: TAB_ID,
      inject: ['slots', 'sidebarRightTabs', 'sidebarRight'],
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
                return '选中文字可直接插入或提问'
              },
            }],
          })
        }, 'dsh-sidechat: tab type')

        ctx.effect(function () {
          return ctx.slots.inject('sidebar.footer.action', function () {
            return ctx.slots.register({
              name: 'sidebar.footer.action',
              id: 'sidechat',
            }, SidebarEntry)
          })
        }, 'dsh-sidechat: sidebar entry')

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
