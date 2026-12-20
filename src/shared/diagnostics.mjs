/** Only structural connection diagnostics may leave the user's DSH. */
export const DIAGNOSTICS_PROTOCOL = 'client_diagnostics_v1'
export const CONNECTION_ATTEMPT_PROTOCOL = 'duet_connection_attempt_v1'
export function diagnosticFailure(error, phase = 'opening') {
  const message = typeof error === 'string' ? error : error?.message || ''
  const rawCode = typeof error === 'object' && error !== null && typeof error.code === 'string' ? error.code : ''
  const text = `${rawCode} ${message}`
  let code
  if (/cannot get property .*without inject|dependencies_unavailable/.test(message)) code = 'dsh_dependency_unavailable'
  else if (/cannot pin session|WorkspaceArchivedSessionPinError|session is archived/i.test(text)) code = 'agent_main_session_archived'
  else if (/\bELOCKED\b|Lock file is already being held|agent_state_locked/i.test(text)) code = 'agent_state_locked'
  else if (/SQLITE_BUSY|database is locked/i.test(text)) code = 'agent_sqlite_busy'
  else if (/SQLITE_CORRUPT|database disk image is malformed/i.test(text)) code = 'agent_sqlite_corrupt'
  else if (/SQLITE_READONLY|readonly database/i.test(text)) code = 'agent_sqlite_readonly'
  else if (/SQLITE_/i.test(text)) code = 'agent_sqlite_error'
  else if (/\bENOSPC\b|no space left/i.test(text)) code = 'agent_disk_full'
  else if (/\bEACCES\b|\bEPERM\b|permission denied/i.test(text)) code = 'agent_permission_denied'
  else if (/\bENOENT\b|no such file or directory/i.test(text)) code = 'agent_path_not_found'
  else if (phase === 'agent_prepare' && /(?:model|provider).*(?:not found|unavailable|unknown)|unknown.*model/i.test(text)) code = 'agent_model_unavailable'
  else if (/^[a-z][a-z0-9_]{0,63}$/.test(message)) code = message
  else code = phase === 'agent_prepare' ? 'agent_initialization_failed' : 'voice_initialization_failed'
  return {code, phase, ...(error?.name ? {name:error.name} : {})}
}
export function isConnectionFailure(row) {
  return /failed|error$/.test(row?.event || '') || row?.reason === 'error' ||
    (row?.event === 'browser.ws_closed' && row.was_clean === false)
}
export function releaseVersion(value) {
  return typeof value === 'string' && value.length <= 64 && /^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(value) ? value : ''
}
export function dshHostKind(globals = globalThis) {
  if (globals.location?.protocol === 'dsh-app:') return 'desktop'
  return ['http:', 'https:'].includes(globals.location?.protocol) ? 'web' : 'unknown'
}
const operatingSystems = new Set(['windows', 'macos', 'linux', 'android', 'ios', 'chromeos', 'unknown'])
export function operatingSystem(value) {
  return operatingSystems.has(value) ? value : 'unknown'
}
/** Coarse platform only: do not upload UA, OS version or device identifiers. */
export function browserOperatingSystem(nav = globalThis.navigator) {
  const platform = String(nav?.userAgentData?.platform || nav?.platform || '').slice(0, 128)
  const ua = String(nav?.userAgent || '').slice(0, 1024)
  if (/android/i.test(platform + ' ' + ua)) return 'android'
  if (/iphone|ipad|ipod|ios/i.test(platform + ' ' + ua) || (/mac/i.test(platform) && nav?.maxTouchPoints > 1)) return 'ios'
  if (/cros|chrome\s?os/i.test(platform + ' ' + ua)) return 'chromeos'
  if (/win/i.test(platform)) return 'windows'
  if (/mac/i.test(platform)) return 'macos'
  if (/linux/i.test(platform)) return 'linux'
  if (/windows/i.test(ua)) return 'windows'
  if (/macintosh|mac os x/i.test(ua)) return 'macos'
  if (/linux/i.test(ua)) return 'linux'
  return 'unknown'
}
const events = new Set([
  'browser.avatar_state',
  'browser.connection_start', 'browser.connection_close', 'browser.pagehide',
  'browser.audio_prepare_started', 'browser.audio_prepare_failed', 'browser.audio_ready',
  'browser.microphone_started', 'browser.microphone_granted', 'browser.microphone_failed',
  'browser.capture_started', 'browser.capture_failed', 'browser.first_input_audio',
  'browser.server_error', 'browser.message_failed', 'browser.ws_closed', 'browser.ws_error',
  'browser.open_failed', 'proxy.failed', 'proxy.handshake_failed', 'proxy.upstream_closed',
  'proxy.browser_closed', 'proxy.first_input_audio',
  'browser.interaction_sleep', 'browser.wake_detected', 'browser.wake_woken', 'browser.wake_failed',
])
const reasons = new Set(['user_off', 'mode_switch', 'idle_release', 'page_unload', 'unmount', 'error', 'reconnect', 'settings_changed', 'unknown'])
const names = new Set(['NotAllowedError', 'NotFoundError', 'NotReadableError', 'OverconstrainedError', 'SecurityError', 'AbortError', 'InvalidStateError', 'NotSupportedError', 'TypeError', 'RangeError', 'Error', 'ErrorEvent', 'WasmAbort'])
export function diagnosticPayload(value) {
  if (!value || !events.has(value.event)) return null
  const out = { event: value.event }
  const avatar = avatarSnapshot(value.avatar_state)
  if (avatar) out.avatar_state = avatar
  if (typeof value.voice_session_id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value.voice_session_id)) out.voice_session_id = value.voice_session_id
  for (const key of ['client_os', 'host_os']) if (value[key] !== undefined) out[key] = operatingSystem(value[key])
  for (const key of ['event_id', 'client_trace_id', 'page_id']) if (typeof value[key] === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value[key])) out[key] = value[key]
  for (const key of ['plugin_version', 'host_version', 'dsh_version']) if (releaseVersion(value[key])) out[key] = value[key]
  if (['web', 'desktop', 'unknown'].includes(value.host_kind)) out.host_kind = value.host_kind
  for (const key of ['elapsed_ms', 'buffered_bytes', 'bytes', 'context_sample_rate', 'base_latency', 'status', 'queued_samples', 'pending_count', 'sleep_ms', 'worker_uptime_ms', 'listen_ms', 'processed_samples']) if (Number.isFinite(value[key]) && value[key] >= 0 && value[key] <= 1e12) out[key] = value[key]
  if (['init', 'configure', 'reset', 'samples'].includes(value.last_request)) out.last_request = value.last_request
  if (Number.isInteger(value.code) && value.code >= 1000 && value.code <= 4999) out.code = value.code
  // Never send arbitrary exception messages, stack traces, device labels or URLs.
  if (typeof value.code === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(value.code)) out.code = value.code
  if (value.name) out.name = names.has(value.name) ? value.name : 'OtherError'
  if (value.reason) out.reason = reasons.has(value.reason) ? value.reason : 'unknown'
  for (const key of ['mode', 'mode_to']) if (['off', 'online', 'tts_only'].includes(value[key])) out[key] = value[key]
  if (['running', 'suspended', 'closed', 'interrupted'].includes(value.context_state)) out.context_state = value.context_state
  if (['visible', 'hidden'].includes(value.visibility)) out.visibility = value.visibility
  if (['permission', 'capture', 'audio_context', 'opening', 'configuration', 'agent_prepare', 'upstream_connect', 'wake_init', 'wake_listen', 'wake_sleeping', 'wake_connecting', 'wake_active', 'wake_worker'].includes(value.phase)) out.phase = value.phase
  if (typeof value.was_clean === 'boolean') out.was_clean = value.was_clean
  return out
}

/** Session-scoped evidence; never include window titles, task content or geometry. */
export function avatarSnapshot(value) {
  if (!value || value.protocol !== 'avatar_voice_v1' ||
      !Number.isSafeInteger(value.sequence) || value.sequence < 0 || value.sequence > 1000000 ||
      typeof value.enabled !== 'boolean' || ![true, false, null].includes(value.visible) ||
      !['off','web','desktop','connecting','recovering','fallback','other','unavailable','unknown'].includes(value.presentation)) return null
  return {protocol:'avatar_voice_v1', sequence:value.sequence, enabled:value.enabled,
    visible:value.visible, presentation:value.presentation}
}
