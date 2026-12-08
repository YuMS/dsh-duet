/** One-time startup discovery card for sleep & local wake-word settings. */
import { WAKE_PREFERENCES_KEY, readWakePreferences } from '../shared/wake-preferences.mjs'

export const WAKE_PROMO_KEY = 'dsh-duet.wake-promo.v1'

function browserStorage() {
  try { return globalThis.localStorage } catch { return null }
}

export function shouldShowWakePromo(preferences = readWakePreferences(), storage = browserStorage()) {
  if (preferences?.enabled === true) return false
  try {
    if (storage?.getItem?.(WAKE_PROMO_KEY)) return false
  } catch { return false }
  return true
}

export function dismissWakePromo(reason = 'dismissed', storage = browserStorage()) {
  try { storage?.setItem?.(WAKE_PROMO_KEY, String(reason || 'dismissed')) } catch {}
}

export function mountWakePromo({ anchor, onOpenSettings = () => {}, onDismiss = () => {}, storage = browserStorage() }) {
  const panel = document.createElement('section')
  panel.dataset.duetWakePromo = ''
  panel.dataset.duetAvatarSurface = '25'
  panel.setAttribute('role', 'region')
  panel.setAttribute('aria-label', '新功能提醒：休眠与唤醒')
  panel.hidden = true
  panel.style.cssText = 'position:fixed;z-index:100019;box-sizing:border-box;width:300px;max-width:calc(100vw - 24px);padding:14px 16px;border:1px solid #2f4539;border-radius:16px;background:#141e19f7;color:#e5eee8;font:13px/1.6 Inter,"PingFang SC",system-ui,sans-serif;box-shadow:0 16px 40px rgba(0,0,0,.42),0 0 0 1px rgba(179,233,203,.08);pointer-events:auto'

  const header = document.createElement('div')
  header.style.cssText = 'display:flex;align-items:center;gap:8px;margin-bottom:6px'
  const badge = document.createElement('span')
  badge.dataset.wakeNewBadge = ''
  badge.textContent = 'NEW'
  badge.style.cssText = 'display:inline-flex;align-items:center;padding:2px 7px;border-radius:999px;font-size:10px;font-weight:700;letter-spacing:.6px;line-height:1.3;background:#ed9b3526;color:#f7c57a;border:1px solid #ed9b3560;flex-shrink:0'
  const heading = document.createElement('h3')
  heading.textContent = '支持自动休眠与语音唤醒'
  heading.style.cssText = 'margin:0;font-size:14px;font-weight:650;color:#eef6f1'
  header.append(badge, heading)

  const body = document.createElement('p')
  body.textContent = '交互模式空闲后可自动休眠，叫一声名字就能随时唤醒，去设置里开启试试吧。'
  body.style.cssText = 'margin:0 0 12px;color:#a8bbb0;font-size:12.5px;line-height:1.6'

  const actions = document.createElement('div')
  actions.style.cssText = 'display:flex;align-items:center;justify-content:flex-end;gap:8px'
  const closeButton = document.createElement('button')
  closeButton.type = 'button'
  closeButton.dataset.wakePromoDismiss = ''
  closeButton.textContent = '知道了'
  closeButton.style.cssText = 'padding:6px 12px;border:1px solid #354b3e;border-radius:9px;background:#1f2e26;color:#cfe0d5;font:500 12px/1.2 Inter,"PingFang SC",system-ui,sans-serif;cursor:pointer'

  const openButton = document.createElement('button')
  openButton.type = 'button'
  openButton.dataset.wakePromoOpen = ''
  openButton.textContent = '前往设置'
  openButton.style.cssText = 'padding:6px 13px;border:1px solid transparent;border-radius:9px;background:#b3e9cb;color:#12281b;font:600 12px/1.2 Inter,"PingFang SC",system-ui,sans-serif;cursor:pointer'

  actions.append(closeButton, openButton)
  panel.append(header, body, actions)
  document.body.append(panel)

  let disposed = false
  const position = () => {
    if (panel.hidden || disposed) return
    const control = anchor?.()
    if (!control?.isConnected) return
    const rect = control.getBoundingClientRect()
    const box = panel.getBoundingClientRect()
    const left = Math.max(12, Math.min(rect.left, innerWidth - box.width - 12))
    const top = rect.top >= box.height + 24 ? rect.top - box.height - 10 : rect.bottom + 10
    panel.style.left = `${left}px`
    panel.style.top = `${Math.max(12, Math.min(top, innerHeight - box.height - 12))}px`
  }

  const hide = () => { panel.hidden = true }
  const dismiss = (reason = 'dismissed') => {
    dismissWakePromo(reason, storage)
    hide()
  }

  openButton.onclick = () => {
    dismiss('seen')
    onOpenSettings()
  }
  closeButton.onclick = () => {
    dismiss('dismissed')
    onDismiss()
  }

  const onKeydown = event => {
    if (!panel.hidden && event.key === 'Escape') {
      dismiss('dismissed')
      onDismiss()
    }
  }
  const onStorage = event => {
    if (event.key !== null && event.key !== WAKE_PROMO_KEY && event.key !== WAKE_PREFERENCES_KEY) return
    if (!shouldShowWakePromo(readWakePreferences(storage), storage)) {
      hide()
      onDismiss()
    }
  }

  window.addEventListener('resize', position)
  window.addEventListener('scroll', position, true)
  window.addEventListener('storage', onStorage)
  document.addEventListener('keydown', onKeydown)
  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(position) : null
  observer?.observe(panel)

  return {
    get visible() { return !panel.hidden && !disposed },
    show() {
      if (disposed || !shouldShowWakePromo(readWakePreferences(storage), storage)) return false
      panel.hidden = false
      position()
      return true
    },
    hide,
    dismiss,
    dispose() {
      disposed = true
      hide()
      observer?.disconnect()
      panel.remove()
      window.removeEventListener('resize', position)
      window.removeEventListener('scroll', position, true)
      window.removeEventListener('storage', onStorage)
      document.removeEventListener('keydown', onKeydown)
    },
  }
}
