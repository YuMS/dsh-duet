/** Floating live text HUD for always-on CUA Direct mode (draggable, collapsible, off the Send button). */

export const CUA_HUD_LAYOUT_KEY = 'dsh-duet.cua-hud.layout.v1'

const HUD_CSS = `
#dsh-duet-cua-hud{position:fixed;top:16px;right:18px;width:390px;max-width:calc(100vw - 36px);box-sizing:border-box;z-index:100018;display:flex;flex-direction:column;border-radius:14px;border:1px solid light-dark(#cbd5e1,#2b3d35);background:light-dark(rgba(255,255,255,.96),rgba(16,24,21,.96));color:light-dark(#15221c,#e6f3ec);color-scheme:light dark;box-shadow:0 14px 40px rgba(0,0,0,.28);backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px);font-family:Inter,"PingFang SC",system-ui,sans-serif;font-size:13px;line-height:1.45;overflow:hidden}
#dsh-duet-cua-hud[hidden]{display:none}
#dsh-duet-cua-hud[data-collapsed=true]{width:auto;max-width:min(340px,calc(100vw - 24px));border-radius:999px}
#dsh-duet-cua-hud [data-cua-head]{display:flex;align-items:center;gap:8px;padding:9px 12px;border-bottom:1px solid light-dark(#e2e8f0,#22332b);background:light-dark(#f2fbf6,#13201b);user-select:none;cursor:grab;touch-action:none}
#dsh-duet-cua-hud[data-dragging=true] [data-cua-head]{cursor:grabbing}
#dsh-duet-cua-hud[data-collapsed=true] [data-cua-head]{border-bottom:0;padding:7px 12px;gap:7px}
#dsh-duet-cua-hud [data-cua-dot]{width:8px;height:8px;border-radius:50%;background:#10b981;flex:0 0 auto;box-shadow:0 0 0 3px rgba(16,185,129,.22)}
#dsh-duet-cua-hud[data-busy=true] [data-cua-dot]{background:#f59e0b;box-shadow:0 0 0 3px rgba(245,158,11,.25)}
#dsh-duet-cua-hud[data-error=true] [data-cua-dot]{background:#ef4444;box-shadow:0 0 0 3px rgba(239,68,68,.25)}
#dsh-duet-cua-hud [data-cua-title]{font-weight:600;font-size:13px;white-space:nowrap}
#dsh-duet-cua-hud [data-cua-badge]{font-size:11px;padding:1px 6px;border-radius:999px;background:light-dark(#dcfce7,#1a3a2b);color:light-dark(#0f6a46,#6ee7b7);white-space:nowrap}
#dsh-duet-cua-hud [data-cua-pill-status]{display:none;font-size:11.5px;color:light-dark(#3b5447,#9dc0ae);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:130px}
#dsh-duet-cua-hud[data-collapsed=true] [data-cua-badge]{display:none}
#dsh-duet-cua-hud[data-collapsed=true] [data-cua-pill-status]{display:inline}
#dsh-duet-cua-hud[data-collapsed=true] [data-cua-status],
#dsh-duet-cua-hud[data-collapsed=true] [data-cua-speech],
#dsh-duet-cua-hud[data-collapsed=true] [data-cua-log],
#dsh-duet-cua-hud[data-collapsed=true] button[data-cua-open]{display:none}
#dsh-duet-cua-hud [data-cua-actions]{margin-left:auto;display:flex;align-items:center;gap:4px;flex:0 0 auto}
#dsh-duet-cua-hud button{border:1px solid light-dark(#cbd5e1,#2f443a);background:light-dark(#fff,#1b2b24);color:inherit;border-radius:7px;padding:3px 8px;font:500 11.5px/1.2 Inter,"PingFang SC",system-ui,sans-serif;cursor:pointer}
#dsh-duet-cua-hud button:hover{background:light-dark(#f1f5f9,#243830)}
#dsh-duet-cua-hud button[data-cua-stop]{border-color:rgba(239,68,68,.45);color:light-dark(#b91c1c,#fca5a5)}
#dsh-duet-cua-hud button[hidden]{display:none}
#dsh-duet-cua-hud [data-cua-status]{padding:6px 12px;font-size:12px;color:light-dark(#3b5447,#9dc0ae);border-bottom:1px solid light-dark(#eef2f6,#1d2c25);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#dsh-duet-cua-hud [data-cua-speech]{padding:7px 12px;font-size:12.5px;line-height:1.5;color:light-dark(#153b59,#d5ebff);background:light-dark(#edf6ff,#142535);border-bottom:1px solid light-dark(#d4e6f7,#22384c);white-space:pre-wrap;word-break:break-word}
#dsh-duet-cua-hud [data-cua-speech]:empty{display:none}
#dsh-duet-cua-hud [data-cua-log]{display:flex;flex-direction:column;gap:8px;padding:10px 12px;max-height:230px;overflow-y:auto}
#dsh-duet-cua-hud [data-cua-item]{display:flex;flex-direction:column;gap:3px}
#dsh-duet-cua-hud [data-cua-cmd]{font-weight:600;color:light-dark(#0f4c36,#86efac);word-break:break-word}
#dsh-duet-cua-hud [data-cua-thinking]{font-size:11.5px;line-height:1.45;color:light-dark(#52685b,#92afa0);border-left:2px solid light-dark(#b7d9c6,#2c4f3e);padding-left:7px;max-height:92px;overflow-y:auto;white-space:pre-wrap;word-break:break-word}
#dsh-duet-cua-hud [data-cua-thinking]:empty{display:none}
#dsh-duet-cua-hud [data-cua-reply]{color:light-dark(#1e293b,#e2ece7);white-space:pre-wrap;word-break:break-word}
#dsh-duet-cua-hud [data-cua-meta]{font-size:11px;color:light-dark(#64748b,#7d9a8c)}
#dsh-duet-cua-hud [data-cua-empty]{font-size:12px;color:light-dark(#64748b,#8ba699)}
`

function safeStorage(storage) {
  if (storage) return storage
  try { return globalThis.localStorage } catch { return null }
}

function readHudLayout(storage) {
  const store = safeStorage(storage)
  if (!store) return { left: null, top: null, collapsed: false }
  try {
    const raw = JSON.parse(store.getItem(CUA_HUD_LAYOUT_KEY) || '{}')
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { left: null, top: null, collapsed: false }
    const left = typeof raw.left === 'number' && Number.isFinite(raw.left) ? raw.left : null
    const top = typeof raw.top === 'number' && Number.isFinite(raw.top) ? raw.top : null
    return { left, top, collapsed: raw.collapsed === true }
  } catch {
    return { left: null, top: null, collapsed: false }
  }
}

function saveHudLayout(layout, storage) {
  const store = safeStorage(storage)
  if (!store) return
  try { store.setItem(CUA_HUD_LAYOUT_KEY, JSON.stringify(layout)) } catch {}
}

export function mountCuaHud({ onStop = () => {}, onOpenSession = () => {}, onClose = () => {}, storage } = {}) {
  const doc = document
  let style = doc.querySelector('style[data-duet-cua-hud-style]')
  if (!style) {
    style = doc.createElement('style')
    style.dataset.duetCuaHudStyle = ''
    style.textContent = HUD_CSS
    ;(doc.head || doc.documentElement).append(style)
  }
  const root = doc.createElement('section')
  root.id = 'dsh-duet-cua-hud'
  root.hidden = true
  root.setAttribute('aria-label', '电脑操作 (CUA) 实时输出')
  root.innerHTML = `
    <div data-cua-head title="拖动标题栏可移动位置">
      <span data-cua-dot aria-hidden="true"></span>
      <span data-cua-title>电脑操作 (CUA)</span>
      <span data-cua-badge>可拖动</span>
      <span data-cua-pill-status>待命</span>
      <div data-cua-actions>
        <button type="button" data-cua-collapse aria-expanded="true" title="收起浮窗，电脑操作继续在后台运行">收起</button>
        <button type="button" data-cua-stop hidden>停止</button>
        <button type="button" data-cua-open hidden>会话</button>
        <button type="button" data-cua-close>退出</button>
      </div>
    </div>
    <div data-cua-status>正在连接电脑操作…</div>
    <div data-cua-speech></div>
    <div data-cua-log><div data-cua-empty>直接说话下发电脑操作指令，结果会实时出字显示。</div></div>
  `
  doc.body.append(root)
  const headEl = root.querySelector('[data-cua-head]')
  const pillStatusEl = root.querySelector('[data-cua-pill-status]')
  const statusEl = root.querySelector('[data-cua-status]')
  const speechEl = root.querySelector('[data-cua-speech]')
  const logEl = root.querySelector('[data-cua-log]')
  const collapseBtn = root.querySelector('[data-cua-collapse]')
  const stopBtn = root.querySelector('[data-cua-stop]')
  const openBtn = root.querySelector('[data-cua-open]')
  const closeBtn = root.querySelector('[data-cua-close]')
  let sessionId = null
  let activeItem = null
  const items = []
  let layout = readHudLayout(storage)

  const clampPosition = (left, top) => {
    const margin = 8
    const width = root.offsetWidth || (layout.collapsed ? 220 : 390)
    const height = root.offsetHeight || (layout.collapsed ? 42 : 160)
    const maxLeft = Math.max(margin, (globalThis.innerWidth || 1280) - width - margin)
    const maxTop = Math.max(margin, (globalThis.innerHeight || 720) - height - margin)
    return {
      left: Math.round(Math.max(margin, Math.min(left, maxLeft))),
      top: Math.round(Math.max(margin, Math.min(top, maxTop))),
    }
  }

  const applyPosition = () => {
    if (layout.left === null || layout.top === null) {
      root.style.left = ''
      root.style.top = ''
      root.style.right = '18px'
      root.style.bottom = 'auto'
      return
    }
    const clamped = clampPosition(layout.left, layout.top)
    root.style.right = 'auto'
    root.style.bottom = 'auto'
    root.style.left = `${clamped.left}px`
    root.style.top = `${clamped.top}px`
  }

  const applyCollapsed = (collapsed, { persist = false } = {}) => {
    layout = { ...layout, collapsed: collapsed === true }
    root.dataset.collapsed = String(layout.collapsed)
    collapseBtn.textContent = layout.collapsed ? '展开' : '收起'
    collapseBtn.setAttribute('aria-expanded', String(!layout.collapsed))
    collapseBtn.title = layout.collapsed ? '展开电脑操作浮窗' : '收起浮窗，电脑操作继续在后台运行'
    if (persist) saveHudLayout(layout, storage)
    if (!root.hidden) applyPosition()
  }

  applyCollapsed(layout.collapsed)

  collapseBtn.onclick = () => applyCollapsed(!layout.collapsed, { persist: true })
  stopBtn.onclick = () => onStop()
  openBtn.onclick = () => { if (sessionId) onOpenSession(sessionId) }
  closeBtn.onclick = () => onClose()

  let drag = null
  const onPointerMove = event => {
    if (!drag || event.pointerId !== drag.pointerId) return
    const dx = event.clientX - drag.startX
    const dy = event.clientY - drag.startY
    if (!drag.moved && Math.hypot(dx, dy) < 4) return
    drag.moved = true
    root.dataset.dragging = 'true'
    const next = clampPosition(drag.origLeft + dx, drag.origTop + dy)
    layout = { ...layout, left: next.left, top: next.top }
    applyPosition()
  }
  const endDrag = event => {
    if (!drag || event.pointerId !== drag.pointerId) return
    const wasMoved = drag.moved
    drag = null
    delete root.dataset.dragging
    try { headEl.releasePointerCapture?.(event.pointerId) } catch {}
    window.removeEventListener('pointermove', onPointerMove)
    window.removeEventListener('pointerup', endDrag)
    window.removeEventListener('pointercancel', endDrag)
    if (wasMoved) {
      saveHudLayout(layout, storage)
    } else if (layout.collapsed) {
      applyCollapsed(false, { persist: true })
    }
  }
  const onHeadPointerDown = event => {
    if (event.button !== 0) return
    if (event.target?.closest?.('button,a,input')) return
    const rect = root.getBoundingClientRect()
    drag = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      origLeft: rect.left,
      origTop: rect.top,
      moved: false,
    }
    try { headEl.setPointerCapture?.(event.pointerId) } catch {}
    window.addEventListener('pointermove', onPointerMove)
    window.addEventListener('pointerup', endDrag)
    window.addEventListener('pointercancel', endDrag)
  }
  headEl.addEventListener('pointerdown', onHeadPointerDown)
  const onResize = () => { if (!root.hidden) applyPosition() }
  window.addEventListener('resize', onResize)
  const resizeObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(onResize) : null
  resizeObserver?.observe(root)

  const setStatus = (text, { busy = false, error = false, shortText = null } = {}) => {
    statusEl.textContent = text
    if (pillStatusEl) {
      pillStatusEl.textContent = shortText || (error ? '异常' : busy ? '执行中' : '待命')
    }
    root.dataset.busy = String(busy)
    root.dataset.error = String(error)
    stopBtn.hidden = !busy
  }

  const ensureActiveItem = (commandText = null) => {
    const empty = logEl.querySelector('[data-cua-empty]')
    if (empty) empty.remove()
    if (commandText !== null || !activeItem) {
      const wrap = doc.createElement('div')
      wrap.dataset.cuaItem = ''
      const cmd = doc.createElement('div')
      cmd.dataset.cuaCmd = ''
      cmd.textContent = commandText !== null ? `你：${commandText}` : '系统初始化'
      const thinking = doc.createElement('div')
      thinking.dataset.cuaThinking = ''
      const reply = doc.createElement('div')
      reply.dataset.cuaReply = ''
      const meta = doc.createElement('div')
      meta.dataset.cuaMeta = ''
      wrap.append(cmd, thinking, reply, meta)
      logEl.append(wrap)
      activeItem = { wrap, cmd, thinking, reply, meta, finalText: false }
      items.push(activeItem)
      while (items.length > 12) items.shift().wrap.remove()
    }
    logEl.scrollTop = logEl.scrollHeight
    return activeItem
  }

  const fmtElapsed = ms => (typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? `${(ms / 1000).toFixed(1)}s` : '')

  return {
    show(text = '正在连接 CUA 电脑操作…') {
      root.hidden = false
      setStatus(text, { busy: true, shortText: '连接中' })
      applyPosition()
    },
    hide() {
      root.hidden = true
      if (speechEl) speechEl.textContent = ''
      setStatus('已关闭', { busy: false, shortText: '已关闭' })
    },
    setCollapsed(collapsed, options = { persist: true }) {
      applyCollapsed(collapsed, options)
    },
    updateSpeech(text) {
      if (!speechEl) return
      const clean = typeof text === 'string' ? text.trim() : ''
      speechEl.textContent = clean ? `💬 ${clean}` : ''
    },
    update(frame) {
      if (!frame || typeof frame !== 'object') return
      const wasHidden = root.hidden
      root.hidden = false
      if (typeof frame.session_id === 'string' && frame.session_id) {
        sessionId = frame.session_id
        openBtn.hidden = false
      }
      if (frame.phase === 'ready') {
        setStatus(frame.text || '电脑操作已就绪 — 直接说指令即可', { busy: false, shortText: '待命' })
      } else if (frame.phase === 'warming') {
        setStatus(frame.text || '正在预热电脑操作环境…', { busy: true, shortText: '预热中' })
        const item = ensureActiveItem('启动常驻 CUA')
        item.reply.textContent = '正在扫描当前应用与窗口…'
      } else if (frame.phase === 'command') {
        setStatus(`正在执行：${frame.text || ''}`, { busy: true, shortText: '执行中' })
        const item = ensureActiveItem(frame.text || '')
        item.thinking.textContent = ''
        item.reply.textContent = '思考中…'
        item.meta.textContent = ''
        item.finalText = false
      } else if (frame.phase === 'thinking') {
        const text = typeof frame.text === 'string' ? frame.text.trim() : ''
        if (text) {
          setStatus('💭 正在思考下一步操作…', { busy: true, shortText: '思考中' })
          const item = ensureActiveItem()
          item.thinking.textContent = `💭 ${text}`
          item.thinking.scrollTop = item.thinking.scrollHeight
          logEl.scrollTop = logEl.scrollHeight
        }
      } else if (frame.phase === 'tool') {
        const detail = typeof frame.detail === 'string' && frame.detail.trim()
          ? frame.detail.trim()
          : (frame.tool === 'cua_run_code' ? '正在操作电脑…' : `正在调用 ${frame.tool || '工具'}…`)
        const label = `⚡ ${detail}`
        setStatus(label, { busy: true, shortText: detail })
        const item = ensureActiveItem()
        if (!item.finalText) {
          item.reply.textContent = label
        }
        logEl.scrollTop = logEl.scrollHeight
      } else if (frame.phase === 'approval') {
        const label = typeof frame.text === 'string' && frame.text.trim() ? frame.text.trim() : '🔐 等待授权确认…'
        setStatus(label, { busy: true, shortText: '等待授权' })
        const item = ensureActiveItem()
        if (!item.finalText) item.reply.textContent = label
        logEl.scrollTop = logEl.scrollHeight
      } else if (frame.phase === 'delta') {
        const item = ensureActiveItem()
        if (typeof frame.text === 'string' && frame.text) {
          item.finalText = true
          item.reply.textContent = frame.text
        }
        logEl.scrollTop = logEl.scrollHeight
      } else if (frame.phase === 'reply') {
        const item = ensureActiveItem()
        if (typeof frame.text === 'string' && frame.text) {
          item.finalText = true
          item.reply.textContent = frame.text
        }
        const dur = fmtElapsed(frame.elapsed_ms)
        if (dur) item.meta.textContent = `耗时 ${dur}`
        logEl.scrollTop = logEl.scrollHeight
      } else if (frame.phase === 'idle') {
        const dur = fmtElapsed(frame.elapsed_ms)
        if (activeItem && typeof frame.text === 'string' && frame.text) {
          activeItem.finalText = true
          activeItem.reply.textContent = frame.text
        }
        if (activeItem && dur) activeItem.meta.textContent = `完成 · ${dur}`
        setStatus(dur ? `待命（上一步 ${dur}）— 直接继续说指令` : '待命 — 直接继续说指令', { busy: false, shortText: '待命' })
      } else if (frame.phase === 'stopped') {
        if (activeItem) activeItem.meta.textContent = '已手动停止'
        setStatus(frame.text || '已停止当前操作 — 待命', { busy: false, shortText: '待命' })
      } else if (frame.phase === 'error') {
        const item = ensureActiveItem()
        item.reply.textContent = `出错：${frame.text || '执行失败'}`
        setStatus(`执行异常：${frame.text || '请重试'}`, { busy: false, error: true, shortText: '执行异常' })
      }
      if (wasHidden) applyPosition()
    },
    dispose() {
      headEl.removeEventListener('pointerdown', onHeadPointerDown)
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerup', endDrag)
      window.removeEventListener('pointercancel', endDrag)
      window.removeEventListener('resize', onResize)
      resizeObserver?.disconnect()
      root.remove()
    },
  }
}
