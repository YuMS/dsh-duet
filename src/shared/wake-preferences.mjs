/** Wake preferences stay in this browser; no microphone or network starts here. */
import { WAKE_KEYWORD_RE } from './wake-phonemes.mjs'

export const WAKE_PREFERENCES_KEY = 'dsh-duet.wake.v1'
export const WAKE_IDLE_TIERS = Object.freeze([10_000, 30_000, 60_000, 180_000])
export const DEFAULT_WAKE_IDLE_MS = 30_000
export const DEFAULT_WAKE_THRESHOLD = 0.25
export const TEST_WAKE_THRESHOLD = 0.10
export const MIN_WAKE_THRESHOLD = 0.10
export const MAX_WAKE_THRESHOLD = 0.60
export const DEFAULT_WAKE_PREFERENCES = Object.freeze({
  enabled: false,
  idleMs: DEFAULT_WAKE_IDLE_MS,
  threshold: DEFAULT_WAKE_THRESHOLD,
  keyword: '',
})

function browserStorage() {
  try { return globalThis.localStorage } catch { return null }
}

export function normalizeWakeIdleMs(value) {
  const num = Number(value)
  if (!WAKE_IDLE_TIERS.includes(num)) throw Error('invalid_wake_idle_ms')
  return num
}

export function normalizeWakeThreshold(value) {
  const num = Number(value)
  if (!Number.isFinite(num) || num < MIN_WAKE_THRESHOLD || num > MAX_WAKE_THRESHOLD) {
    throw Error('invalid_wake_threshold')
  }
  return Math.round(num * 100) / 100
}

export function normalizeWakeKeyword(value, { allowEmpty = true } = {}) {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string' && /[\r\n\t\u0000-\u001f]/.test(value)) throw Error('invalid_wake_keyword')
  const keyword = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ').normalize('NFC') : ''
  if (!keyword) {
    if (allowEmpty) return ''
    throw Error('invalid_wake_keyword')
  }
  if (keyword.length > 24 || !WAKE_KEYWORD_RE.test(keyword)) throw Error('invalid_wake_keyword')
  return keyword
}

export function effectiveWakeKeyword(preferences, nickname) {
  const custom = typeof preferences?.keyword === 'string' ? preferences.keyword.trim() : ''
  if (custom) return custom
  const name = typeof nickname === 'string' ? nickname.trim() : ''
  return name || 'duet'
}

export function recommendWakeThreshold(scores) {
  if (!Array.isArray(scores)) return null
  const valid = scores.filter(s => Number.isFinite(s) && s > 0 && s <= 1).sort((a, b) => a - b)
  if (!valid.length) return null
  let base = valid[0]
  if (valid.length >= 4) {
    const median = valid[Math.floor(valid.length / 2)]
    if (valid[0] < median * 0.5) base = valid[1]
  }
  const raw = Math.round((base * 0.80) / 0.05) * 0.05
  return Math.round(Math.min(0.45, Math.max(0.15, raw)) * 100) / 100
}

export function readWakePreferences(storage = browserStorage()) {
  try {
    const value = JSON.parse(storage?.getItem(WAKE_PREFERENCES_KEY) || 'null')
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { ...DEFAULT_WAKE_PREFERENCES }
    const enabled = value.enabled === true
    const idleMs = WAKE_IDLE_TIERS.includes(Number(value.idleMs)) ? Number(value.idleMs) : DEFAULT_WAKE_IDLE_MS
    let threshold = DEFAULT_WAKE_THRESHOLD
    try { if (value.threshold !== undefined) threshold = normalizeWakeThreshold(value.threshold) } catch {}
    let keyword = ''
    try { keyword = normalizeWakeKeyword(value.keyword, { allowEmpty: true }) } catch {}
    return { enabled, idleMs, threshold, keyword }
  } catch { return { ...DEFAULT_WAKE_PREFERENCES } }
}

const listeners = new Set()
let channel = null
const notify = () => {
  const value = readWakePreferences()
  for (const listener of listeners) {
    try { listener({ ...value }) } catch { /* One view cannot block other owners. */ }
  }
}
const storageChanged = event => {
  if (event.key === WAKE_PREFERENCES_KEY || event.key === null) notify()
}

export function saveWakePreferences(patch, storage = browserStorage()) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw Error('invalid_wake_preferences')
  const current = readWakePreferences(storage)
  const value = {
    enabled: Object.hasOwn(patch, 'enabled') ? patch.enabled === true : current.enabled,
    idleMs: Object.hasOwn(patch, 'idleMs') ? normalizeWakeIdleMs(patch.idleMs) : current.idleMs,
    threshold: Object.hasOwn(patch, 'threshold') ? normalizeWakeThreshold(patch.threshold) : current.threshold,
    keyword: Object.hasOwn(patch, 'keyword') ? normalizeWakeKeyword(patch.keyword, { allowEmpty: true }) : current.keyword,
  }
  if (!storage) throw Error('wake_storage_unavailable')
  storage.setItem(WAKE_PREFERENCES_KEY, JSON.stringify(value))
  notify()
  // Broadcast only a change signal: neither audio nor arbitrary user data.
  try {
    if (channel) channel.postMessage('changed')
    else if (typeof globalThis.BroadcastChannel === 'function' && globalThis.document) {
      const transient = new BroadcastChannel(WAKE_PREFERENCES_KEY)
      try { transient.postMessage('changed') } finally { transient.close() }
    }
  } catch { /* The storage event remains a cross-page fallback. */ }
  return value
}

export function subscribeWakePreferences(listener) {
  if (typeof listener !== 'function') throw TypeError('wake_listener_required')
  if (!listeners.size) {
    globalThis.addEventListener?.('storage', storageChanged)
    try {
      if (typeof globalThis.BroadcastChannel === 'function' && globalThis.document) {
        channel = new BroadcastChannel(WAKE_PREFERENCES_KEY)
        channel.onmessage = notify
      }
    } catch { channel = null }
  }
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
    if (!listeners.size) {
      globalThis.removeEventListener?.('storage', storageChanged)
      channel?.close(); channel = null
    }
  }
}
