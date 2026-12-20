/** Host-only endpoint settings; trial authentication comes from the package. */
import { readFileSync } from 'node:fs'
import { mkdir, writeFile, rename, unlink } from 'node:fs/promises'
import { dirname } from 'node:path'
import { defaultStateFile } from './storage-paths.mjs'
import { randomUUID } from 'node:crypto'
import { duetEnv } from './environment.mjs'
import { publicServiceAuthorization, isPublicTrialEndpoint } from './service-defaults.mjs'
import { migrateRetiredSettings } from './settings-migration.mjs'
import { normalizeNickname } from '../shared/nickname.mjs'
import { WORK_MODE_VERSION, agentOptions } from '../shared/work-mode.mjs'

export function normalizeWorkMode(value = 'direct') {
  if (!['direct', 'agent'].includes(value)) throw Error('invalid_work_mode')
  return value
}

export function normalizeBackendURL(value) {
  if (typeof value !== 'string' || value.length > 2048) throw new Error('invalid_backend_url')
  const url = new URL(value.trim())
  const baseAddress = url.pathname === '/'
  if (url.protocol === 'http:') url.protocol = 'ws:'
  else if (url.protocol === 'https:') url.protocol = 'wss:'
  if (url.pathname === '/') url.pathname = '/ws'
  if (baseAddress && !url.searchParams.has('protocol')) url.searchParams.set('protocol', 'realtime_v2')
  return url.toString()
}

export function validateBackendURL(value, insecureOrigin = null) {
  if (typeof value !== 'string' || value.length > 2048) throw new Error('invalid_backend_url')
  const url = new URL(value)
  if (!['ws:', 'wss:'].includes(url.protocol) || url.username || url.password || url.hash) throw new Error('invalid_backend_url')
  // Credentials never belong in URLs or logs.
  if ([...url.searchParams.keys()].some(k => k !== 'protocol')) throw new Error('backend_url_query_not_allowed')
  if (url.protocol === 'ws:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && url.origin !== insecureOrigin && !isPublicTrialEndpoint(url.toString())) throw new Error('backend_requires_wss')
  return url.toString()
}

export class DuetSettings {
  constructor(base, { path, debug = false } = {}) {
    this.base = base
    this.path = path || duetEnv('SETTINGS_FILE') || defaultStateFile('voice.json')
    this.debug = debug
    this.saved = null
    this.revision = 0
    this.writing = false
    try {
      const data = JSON.parse(readFileSync(this.path, 'utf8'))
      this.saved = this.validate(migrateRetiredSettings(data, this.path))
    } catch (error) { if (error.code !== 'ENOENT') throw new Error('invalid_voice_settings_file') }
  }

  validate(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('invalid_voice_settings')
    const work_mode = normalizeWorkMode(data.work_mode)
    const work = {work_mode, work_mode_choice_version:data.work_mode_choice_version===WORK_MODE_VERSION?WORK_MODE_VERSION:0,
      agent_permission_version:data.agent_permission_version===WORK_MODE_VERSION?WORK_MODE_VERSION:0,
      agent_options:agentOptions(data.agent_options)}
    if (data.backend_url === undefined && (data.nickname != null || data.agent_options !== undefined)) {
      return { ...(data.nickname != null ? { nickname: normalizeNickname(data.nickname) } : {}), ...work }
    }
    const backend_url = validateBackendURL(data.backend_url, data.insecure_origin)
    const url = new URL(backend_url)
    const insecure_origin = url.protocol === 'ws:' && url.origin === data.insecure_origin ? url.origin : null
    return { backend_url, ...work, ...(insecure_origin ? { insecure_origin } : {}),
      ...(data.nickname != null ? {nickname:normalizeNickname(data.nickname)} : {}) }
  }

  effective() {
    const endpoints = this.saved?.backend_url ? { online: this.saved.backend_url, tts_only: this.saved.backend_url } : this.base.endpoints
    return { ...this.base, endpoints, authorization: publicServiceAuthorization(endpoints) }
  }

  public() {
    const config = this.effective()
    const endpoints = Object.fromEntries(Object.entries(config.endpoints).map(([mode, value]) => {
      const url = new URL(value)
      url.username = ''; url.password = ''
      for (const key of [...url.searchParams.keys()]) if (key !== 'protocol') url.searchParams.delete(key)
      return [mode, url.toString()]
    }))
    return {
      min_version: config.min_version, max_version_exclusive: config.max_version_exclusive,
      modes: Object.keys(config.endpoints), endpoints,
      backend_url: endpoints.online, config_source: this.saved?.backend_url ? 'plugin_settings' : 'environment_or_default',
      auth_configured: Boolean(config.authorization),
      debug: this.debug, revision: this.revision,
      nickname: this.saved?.nickname ?? null,
      work_mode: this.saved?.work_mode ?? 'direct',
      work_mode_choice_version:this.saved?.work_mode_choice_version??0,
      agent_permission_version:this.saved?.agent_permission_version??0,
      agent_options:agentOptions(this.saved?.agent_options),
      insecure_transport: new URL(config.endpoints.online).protocol !== 'wss:',
    }
  }

  async save(input) {
    if (this.writing) throw new Error('settings_write_in_progress')
    if (!input || input.revision !== this.revision) throw new Error('settings_revision_conflict')
    // A deliberate, authenticated per-origin opt-in, never a global TLS bypass.
    const normalized = normalizeBackendURL(input.backend_url)
    const insecureOrigin = input.allow_insecure_http === true ? new URL(normalized).origin : this.saved?.insecure_origin
    const url = validateBackendURL(normalized, insecureOrigin)
    const explicit=input.work_mode!==undefined
    const permission=input.agent_permission===true?WORK_MODE_VERSION:input.agent_permission===false?0:this.saved?.agent_permission_version??0
    const next = this.validate({ backend_url: url, insecure_origin: insecureOrigin,
      work_mode_choice_version:explicit?WORK_MODE_VERSION:this.saved?.work_mode_choice_version,
      agent_permission_version:permission,
      agent_options:input.agent_options===undefined?this.saved?.agent_options:input.agent_options,
      work_mode: input.work_mode === undefined ? this.saved?.work_mode : input.work_mode,
      nickname: input.nickname === undefined ? this.saved?.nickname : input.nickname })
    if(next.work_mode==='agent'&&(!permission||!next.agent_options.workspace_id))throw Error(!permission?'agent_permission_required':'workspace_selection_required')
    return this.persist(next, input.revision)
  }

  async persist(next, revision) {
    if (this.writing) throw new Error('settings_write_in_progress')
    if (revision !== this.revision) throw new Error('settings_revision_conflict')
    this.writing = true
    const temp = `${this.path}.${randomUUID()}.tmp`
    try {
      await mkdir(dirname(this.path), { recursive: true, mode: 0o700 })
      await writeFile(temp, JSON.stringify(next) + '\n', { mode: 0o600, flag: 'wx' })
      await rename(temp, this.path)
      this.saved = next
      this.revision++
      return this.public()
    } finally { this.writing = false; await unlink(temp).catch(() => {}) }
  }

  async renameNickname(nickname, revision = this.revision) {
    return this.persist({...this.saved, nickname:normalizeNickname(nickname)}, revision)
  }

  async updateExecutorModel(model, revision = this.revision) {
    const current = this.public()
    const next = this.validate({
      ...(this.saved || {}),
      work_mode: this.saved?.work_mode ?? current.work_mode,
      agent_options: {
        ...current.agent_options,
        executor_model: model,
      },
    })
    return this.persist(next, revision)
  }
}

export function settingsWriteAllowed(req, { verifiedLocalIdentity = false } = {}) {
  try {
    return req.headers['x-duplex-settings'] === '1'
      && ((req.headers.origin === undefined && verifiedLocalIdentity) || new URL(req.headers.origin).host === req.headers.host)
      && String(req.headers['content-type'] || '').startsWith('application/json')
  } catch { return false }
}
