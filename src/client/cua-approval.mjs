/** Floating prompt for DSH CUA per-app & system-input approval questions (projects onto the always-on-top desktop avatar). */

const APPROVAL_CSS = `
section[data-duet-cua-approval]{position:fixed;right:18px;top:16px;width:340px;max-width:calc(100vw - 36px);z-index:2147483605;box-sizing:border-box;padding:16px 18px;border-radius:16px;border:1.5px solid light-dark(#e6b85c,#b5822a);background:light-dark(#fffdf7,#1b2420);color:light-dark(#1d2e24,#eaf4ee);color-scheme:light dark;box-shadow:0 18px 48px rgba(0,0,0,.32);font:13.5px/1.55 system-ui,-apple-system,"PingFang SC",sans-serif;text-align:start}
section[data-duet-cua-approval][hidden]{display:none}
section[data-duet-cua-approval] h3{margin:0 0 8px;font-size:15px;font-weight:700;line-height:1.35}
section[data-duet-cua-approval] p{margin:0 0 12px;font-size:12.5px;color:light-dark(#4a5e52,#aec2b6)}
section[data-duet-cua-approval] [data-cua-approval-actions]{display:flex;flex-wrap:wrap;gap:8px}
section[data-duet-cua-approval] button{padding:7px 13px;border-radius:9px;border:1px solid light-dark(#c8d6cd,#3a4f43);background:light-dark(#fff,#223029);color:inherit;font:600 12.5px/1.35 inherit;cursor:pointer}
section[data-duet-cua-approval] button[data-primary=true]{background:light-dark(#1e7a50,#9ae3bc);border-color:transparent;color:light-dark(#fff,#10261a)}
section[data-duet-cua-approval] button:disabled{opacity:.55;cursor:default}
section[data-duet-cua-approval] [data-cua-approval-status]{margin:8px 0 0;font-size:12px;color:light-dark(#a02630,#ffb0b8)}
section[data-duet-cua-approval] [data-cua-approval-status]:empty{display:none}
`

const DUET_MANAGED_SESSION_RE = /^(?:cua-|worker-|orchestrator-)/

function extractSubjectName(item) {
  const explicit = item?.intent?.subject?.name
  if (typeof explicit === 'string' && explicit.trim()) return explicit.trim()
  const question = typeof item?.question === 'string' ? item.question : ''
  const m = /\bcontrol\s+(.+?)\?\s*$/i.exec(question)
  if (m && m[1]?.trim() && !/^this application/i.test(m[1].trim())) return m[1].trim()
  return ''
}

export function selectCuaApproval(pending) {
  if (!pending || pending.kind !== 'question' || !Array.isArray(pending.questions) || pending.questions.length !== 1) return null
  const item = pending.questions[0]
  if (!item || typeof item.id !== 'string') return null
  const isCuaId = item.id === 'cua-app-access' || item.id === 'cua-system-input' || item.id.startsWith('cua-')
  if (!isCuaId || item.intent?.kind !== 'approval') return null
  return {
    pending,
    item,
    intent: item.intent,
    subjectName: extractSubjectName(item),
  }
}

export function buildCuaApprovalChoices(approval) {
  const { item, intent } = approval
  const optionLabels = new Set(
    (Array.isArray(item.options) ? item.options : [])
      .map(o => (typeof o?.label === 'string' ? o.label : ''))
      .filter(Boolean),
  )
  const hasOption = label => typeof label === 'string' && label.length > 0 && (optionLabels.size === 0 || optionLabels.has(label))
  const choices = []
  if (item.id === 'cua-app-access') {
    if (hasOption(intent.remember?.approve)) {
      choices.push({ id: 'always', label: '始终允许', value: intent.remember.approve, primary: true })
    }
    if (hasOption(intent.approve)) {
      choices.push({ id: 'session', label: '仅本次允许', value: intent.approve, primary: choices.length === 0 })
    }
    if (hasOption(intent.reject)) {
      choices.push({ id: 'deny', label: '拒绝', value: intent.reject, primary: false })
    }
  } else {
    if (hasOption(intent.approve)) {
      choices.push({ id: 'session', label: '允许本次会话', value: intent.approve, primary: true })
    }
    if (hasOption(intent.reject)) {
      choices.push({ id: 'deny', label: '拒绝', value: intent.reject, primary: false })
    }
  }
  if (choices.length === 0 && Array.isArray(item.options)) {
    for (const [idx, opt] of item.options.entries()) {
      if (typeof opt?.label === 'string' && opt.label) {
        choices.push({ id: `opt_${idx}`, label: opt.label, value: opt.label, primary: idx === 0 })
      }
    }
  }
  return choices
}

export function formatCuaApprovalPrompt(approval) {
  const { item, subjectName } = approval
  if (item.id === 'cua-system-input') {
    return {
      heading: '⌨️ 允许使用系统级输入？',
      detail: '电脑操作请求使用全局鼠标与键盘输入（仅本次会话生效）。点击下方按钮即可直接确认，无需切回 DSH。',
      bubble: '🔐 请确认是否允许使用系统级输入\n点击上方按钮即可直接授权',
    }
  }
  if (subjectName) {
    return {
      heading: `🔐 允许控制「${subjectName}」？`,
      detail: `电脑操作请求访问、截屏并控制「${subjectName}」。点击下方按钮即可直接允许，无需切回 DSH。`,
      bubble: `🔐 请允许操作「${subjectName}」\n点击上方按钮即可直接授权`,
    }
  }
  return {
    heading: '🔐 允许电脑操作控制此应用？',
    detail: '电脑操作请求获取应用控制权限。点击下方按钮即可直接允许，无需切回 DSH。',
    bubble: '🔐 需要允许应用控制权限\n点击上方按钮即可直接授权',
  }
}

export function mountCuaApprovalWatcher(ctx, {
  isDuetActive = () => false,
  activeCuaSessionId = () => null,
  onSync = () => {},
  onPendingChange = () => {},
} = {}) {
  const pendingStore = ctx?.uiSession?.pendingInteractions
  const statusStore = pendingStore ? null : ctx?.uiSession?.sessionStatus
  const store = pendingStore ?? statusStore
  if (!store || typeof store.getSnapshot !== 'function') {
    return { refresh() {}, dispose() {} }
  }

  let disposed = false
  let root = null
  let styleEl = null
  let activeKey = null
  let submittingKey = null
  let lastNotifiedKey = null
  let osNotification = null

  const listPending = () => {
    try {
      const snap = store.getSnapshot()
      if (!snap || typeof snap.values !== 'function') return []
      return pendingStore
        ? [...snap.values()]
        : [...snap.values()].map(row => row?.pendingInteraction).filter(Boolean)
    } catch {
      return []
    }
  }

  const pickApproval = () => {
    const activeSid = activeCuaSessionId()
    const duetOn = isDuetActive() === true
    const matches = []
    for (const entry of listPending()) {
      const approval = selectCuaApproval(entry)
      if (!approval) continue
      const sid = String(entry.sessionId || '')
      const isActiveCua = Boolean(activeSid && sid === activeSid)
      const isManaged = DUET_MANAGED_SESSION_RE.test(sid)
      if (!duetOn && !isActiveCua && !isManaged) continue
      matches.push({ approval, priority: isActiveCua ? 2 : isManaged ? 1 : 0 })
    }
    matches.sort((a, b) => b.priority - a.priority)
    return matches[0]?.approval ?? null
  }

  const closeOsNotification = () => {
    try { osNotification?.close?.() } catch {}
    osNotification = null
  }

  const positionPanel = () => {
    if (!root?.isConnected) return
    const vw = globalThis.innerWidth || 1280
    const vh = globalThis.innerHeight || 720
    const box = root.getBoundingClientRect()
    const margin = 16
    let top = margin
    let right = 18
    const hud = document.getElementById('dsh-duet-cua-hud')
    if (hud && !hud.hidden) {
      const hr = hud.getBoundingClientRect()
      const left = vw - right - box.width
      const overlaps = left < hr.right && left + box.width > hr.left && top < hr.bottom && top + box.height > hr.top
      if (overlaps) {
        if (hr.bottom + 10 + box.height <= vh - 96) {
          top = Math.round(hr.bottom + 10)
        } else if (hr.left - 12 - box.width >= margin) {
          right = Math.round(vw - hr.left + 12)
        }
      }
    }
    root.style.bottom = 'auto'
    root.style.top = `${Math.max(8, Math.min(top, Math.max(8, vh - box.height - 8)))}px`
    root.style.right = `${Math.max(8, Math.min(right, Math.max(8, vw - box.width - 8)))}px`
  }

  const clearPanel = () => {
    closeOsNotification()
    if (root) {
      window.removeEventListener('resize', positionPanel)
      root.remove()
      root = null
    }
    if (activeKey !== null) {
      activeKey = null
      submittingKey = null
      onPendingChange(null)
      onSync()
    }
  }

  const ensureStyle = () => {
    if (styleEl?.isConnected) return
    styleEl = document.querySelector('style[data-duet-cua-approval-style]')
    if (!styleEl) {
      styleEl = document.createElement('style')
      styleEl.dataset.duetCuaApprovalStyle = ''
      styleEl.textContent = APPROVAL_CSS
      ;(document.head || document.documentElement).append(styleEl)
    }
  }

  const maybeNotifyOs = (key, copy) => {
    if (lastNotifiedKey === key) return
    lastNotifiedKey = key
    try {
      if (typeof Notification === 'function' && Notification.permission === 'granted' && (document.hidden || !document.hasFocus())) {
        closeOsNotification()
        osNotification = new Notification(copy.heading, { body: copy.detail, tag: 'dsh-duet-cua-approval' })
        osNotification.onclick = () => {
          try { window.focus() } catch {}
          closeOsNotification()
        }
      }
    } catch { /* OS notification is best-effort only. */ }
  }

  const renderApproval = approval => {
    const key = String(approval.pending.key || `${approval.pending.sessionId}:${approval.item.id}`)
    const copy = formatCuaApprovalPrompt(approval)
    const choices = buildCuaApprovalChoices(approval)
    if (activeKey === key && root?.isConnected) { positionPanel(); return }

    ensureStyle()
    root?.remove()
    const section = document.createElement('section')
    section.dataset.duetCuaApproval = ''
    section.dataset.duetAvatarSurface = '180'
    section.setAttribute('role', 'alertdialog')
    section.setAttribute('aria-label', copy.heading)

    const heading = document.createElement('h3')
    heading.textContent = copy.heading
    const detail = document.createElement('p')
    detail.textContent = copy.detail
    const actions = document.createElement('div')
    actions.dataset.cuaApprovalActions = ''
    const status = document.createElement('p')
    status.dataset.cuaApprovalStatus = ''
    status.setAttribute('role', 'status')

    const buttons = []
    for (const choice of choices) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.textContent = choice.label
      btn.dataset.cuaApprovalChoice = choice.id
      if (choice.primary) btn.dataset.primary = 'true'
      btn.onclick = async () => {
        if (disposed || submittingKey === key) return
        submittingKey = key
        for (const b of buttons) b.disabled = true
        status.textContent = '正在提交授权…'
        onSync()
        try {
          await approval.pending.answer({
            answers: [{ id: approval.item.id, selected: [choice.value] }],
          })
          if (!disposed && activeKey === key) {
            clearPanel()
          }
        } catch (error) {
          if (disposed) return
          submittingKey = null
          // If the prompt was already settled or timed out in DSH, refresh cleanly removes it.
          const stillThere = pickApproval()
          if (!stillThere || String(stillThere.pending.key || '') !== key) {
            clearPanel()
            return
          }
          for (const b of buttons) b.disabled = false
          status.textContent = `授权提交失败：${error instanceof Error ? error.message : String(error)}，可在 DSH 窗口中直接点击允许。`
          onSync()
        }
      }
      buttons.push(btn)
      actions.append(btn)
    }

    section.append(heading, detail, actions, status)
    document.body.append(section)
    root = section
    positionPanel()
    window.addEventListener('resize', positionPanel)
    activeKey = key
    submittingKey = null
    maybeNotifyOs(key, copy)
    onPendingChange({
      key,
      id: approval.item.id,
      sessionId: approval.pending.sessionId || null,
      subjectName: approval.subjectName,
      heading: copy.heading,
      bubble: copy.bubble,
    })
    onSync()
  }

  const refresh = () => {
    if (disposed) return
    const approval = pickApproval()
    if (!approval) {
      clearPanel()
      return
    }
    renderApproval(approval)
  }

  const unsubscribe = typeof store.subscribe === 'function' ? store.subscribe(refresh) : () => {}
  refresh()

  return {
    refresh,
    dispose() {
      disposed = true
      try { unsubscribe?.() } catch {}
      clearPanel()
      styleEl?.remove()
      styleEl = null
    },
  }
}
