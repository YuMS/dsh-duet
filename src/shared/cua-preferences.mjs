/** CUA Direct mode preferences, DSH version comparison, and recommended model helpers. */

export const CUA_PREFS_KEY = 'dsh.duet.cua.v1'
export const CUA_PREFS_CHANNEL = 'dsh-duet.cua.v1'

export const DEFAULT_RECOMMENDED_CUA_MODEL = Object.freeze({
  provider: 'deepseek-account',
  model: 'deepseek-flash',
  reasoningEffort: 'low',
  label: 'DeepSeek-V4.1-Flash',
})

export const DEFAULT_MIN_CUA_DSH_VERSION = '0.3.0-rc.2'

export const CUA_PREFS_DEFAULTS = Object.freeze({
  voiceBroadcast: false,
  voiceBroadcastChosen: false,
})

function safeStorage(storage) {
  if (storage) return storage
  try { return globalThis.localStorage } catch { return null }
}

export function normalizeCuaPreferences(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...CUA_PREFS_DEFAULTS }
  return {
    voiceBroadcast: raw.voiceBroadcast === true,
    voiceBroadcastChosen: raw.voiceBroadcastChosen === true,
  }
}

export function readCuaPreferences(storage) {
  const store = safeStorage(storage)
  if (!store) return { ...CUA_PREFS_DEFAULTS }
  try {
    const text = store.getItem(CUA_PREFS_KEY)
    if (!text) return { ...CUA_PREFS_DEFAULTS }
    return normalizeCuaPreferences(JSON.parse(text))
  } catch {
    return { ...CUA_PREFS_DEFAULTS }
  }
}

export function saveCuaPreferences(patch, storage) {
  const current = readCuaPreferences(storage)
  const next = normalizeCuaPreferences({ ...current, ...patch })
  const store = safeStorage(storage)
  try { store?.setItem(CUA_PREFS_KEY, JSON.stringify(next)) } catch {}
  try {
    if (typeof BroadcastChannel === 'function') {
      const ch = new BroadcastChannel(CUA_PREFS_CHANNEL)
      ch.postMessage(next)
      ch.close()
    }
  } catch {}
  return next
}

export function subscribeCuaPreferences(listener, storage) {
  const onStorage = event => {
    if (event.key && event.key !== CUA_PREFS_KEY) return
    try { listener(readCuaPreferences(storage)) } catch {}
  }
  const hasWin = typeof window !== 'undefined' && typeof window.addEventListener === 'function'
  if (hasWin) window.addEventListener('storage', onStorage)
  let ch = null
  try {
    if (typeof BroadcastChannel === 'function') {
      ch = new BroadcastChannel(CUA_PREFS_CHANNEL)
      ch.onmessage = event => {
        try { listener(normalizeCuaPreferences(event.data)) } catch {}
      }
    }
  } catch { ch = null }
  return () => {
    if (hasWin) window.removeEventListener('storage', onStorage)
    try { ch?.close() } catch {}
  }
}

export function parseDshVersion(value) {
  if (typeof value !== 'string') return null
  const m = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?$/.exec(value.trim())
  if (!m) return null
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre: m[4] ? m[4].split('.').map(part => (/^\d+$/.test(part) ? Number(part) : part)) : null,
  }
}

export function compareDshVersions(a, b) {
  const pa = parseDshVersion(a)
  const pb = parseDshVersion(b)
  if (!pa || !pb) return null
  for (const field of ['major', 'minor', 'patch']) {
    if (pa[field] !== pb[field]) return Math.sign(pa[field] - pb[field])
  }
  if (!pa.pre && !pb.pre) return 0
  if (!pa.pre) return 1
  if (!pb.pre) return -1
  const len = Math.max(pa.pre.length, pb.pre.length)
  for (let i = 0; i < len; i++) {
    if (i >= pa.pre.length) return -1
    if (i >= pb.pre.length) return 1
    const xa = pa.pre[i], xb = pb.pre[i]
    if (xa === xb) continue
    if (typeof xa === 'number' && typeof xb === 'number') return Math.sign(xa - xb)
    if (typeof xa === 'number') return -1
    if (typeof xb === 'number') return 1
    return xa < xb ? -1 : 1
  }
  return 0
}

export function normalizeRecommendedCuaModel(value) {
  if (value === null) return null
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const provider = typeof value.provider === 'string' ? value.provider.trim() : ''
  const model = typeof value.model === 'string' ? value.model.trim() : ''
  if (!provider || !model || provider.length > 128 || model.length > 128) return undefined
  const effort = typeof value.reasoningEffort === 'string' && value.reasoningEffort.trim() && value.reasoningEffort.trim().length <= 64
    ? value.reasoningEffort.trim() : undefined
  const label = typeof value.label === 'string' && value.label.trim() && value.label.trim().length <= 128
    ? value.label.trim() : undefined
  return {
    provider,
    model,
    ...(effort ? { reasoningEffort: effort } : {}),
    ...(label ? { label } : {}),
  }
}

export function matchesRecommendedModel(current, recommended, { ignoreProvider = false } = {}) {
  if (!recommended) return true
  if (!current || typeof current !== 'object') return false
  if (!ignoreProvider && recommended.provider && current.provider !== recommended.provider) return false
  if (current.model !== recommended.model) return false
  if (recommended.reasoningEffort) {
    const curEffort = typeof current.reasoningEffort === 'string' ? current.reasoningEffort.toLowerCase() : ''
    if (curEffort !== recommended.reasoningEffort.toLowerCase()) return false
  }
  return true
}

export function formatReasoningEffortLabel(effort, catalogName = null) {
  if (typeof catalogName === 'string' && catalogName.trim()) return catalogName.trim()
  if (typeof effort !== 'string' || !effort.trim()) return ''
  const trimmed = effort.trim()
  return `${trimmed[0].toUpperCase()}${trimmed.slice(1)}`
}

export function stripTrailingEffortFromLabel(label, effort) {
  if (typeof label !== 'string') return ''
  const trimmed = label.trim()
  if (!trimmed || typeof effort !== 'string' || !effort.trim()) return trimmed
  const escaped = effort.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return trimmed.replace(new RegExp(`(?:\\s+|\\s*[·/-]\\s*)${escaped}$`, 'i'), '').trim() || trimmed
}

export function formatCuaModelLabel(model, { modelName = null, effortName = null, effortIsDefault = false } = {}) {
  if (!model || typeof model !== 'object') return '未设置'
  const rawName = (typeof modelName === 'string' && modelName.trim())
    ? modelName.trim()
    : (typeof model.label === 'string' && model.label.trim())
      ? stripTrailingEffortFromLabel(model.label, model.reasoningEffort)
      : (model.model || '')
  const effortLabel = formatReasoningEffortLabel(model.reasoningEffort, effortName)
  if (!rawName) return '未设置'
  if (!effortLabel) return rawName
  return `${rawName}（思考等级：${effortLabel}${effortIsDefault ? '，默认' : ''}）`
}
