/** Desired voice mode and cloud-authoritative single-connection sleep standby. */
export const PLUGIN_VERSION = '0.5.0'
export const IDLE_RELEASE_MS = 60_000
export const INTERACTION_IDLE_MS = 180_000
export const WAKE_REQUEST_TIMEOUT_MS = 15_000

const safeVersion = value => typeof value === 'string' && value.length <= 32 && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value) ? value : ''
const compareVersions = (a, b) => a.split('.').reduce((result, v, i) => result || Math.sign(Number(v) - Number(b.split('.')[i])), 0)

/** Display only upgrades the installed client has not received yet. */
export function updateDetails(info = {}, current = PLUGIN_VERSION) {
  const target = safeVersion(info.recommended_client_version)
  const entries = new Map()
  if (safeVersion(current) && target && compareVersions(target, current) > 0) {
    for (const row of (Array.isArray(info.release_history) ? info.release_history.slice(0, 64) : [])) {
      if (!safeVersion(row?.version) || typeof row.notes !== 'string' || !row.notes.trim()) continue
      if (compareVersions(row.version, current) > 0 && compareVersions(row.version, target) <= 0) {
        entries.set(row.version, {version: row.version, notes: row.notes.slice(0, 1000).trim()})
      }
    }
    if (!entries.has(target) && typeof info.recommended_release_notes === 'string' && info.recommended_release_notes.trim()) {
      entries.set(target, {version: target, notes: info.recommended_release_notes.slice(0, 1000).trim()})
    }
  }
  let remaining = 16000
  const releases = [...entries.values()].sort((a, b) => compareVersions(b.version, a.version)).filter(row => {
    remaining -= row.notes.length
    return remaining >= 0
  })
  return {currentVersion: current, targetVersion: target, releases,
    releaseNotes: info.recommended_release_notes}
}
export function compatibilityNotice(code, details = {}, mode = 'online') {
  const key = mode === 'tts_only' ? 'tts_only' : 'online'
  const info = details.compatibility || {}
  const policy = details.policy || {}
  const required = safeVersion(info.modes?.[key]?.min_client_version)
    || safeVersion(policy[key + '_min_client_version']) || safeVersion(policy.min_client_version)
  const current = `当前插件 ${PLUGIN_VERSION}`
  if (code === 'plugin_upgrade_required') {
    const other = key === 'online' ? 'tts_only' : 'online'
    const alternative = info.modes?.[other]?.available === true ? `；仍可手动开启${other === 'online' ? '交互' : '播报'}模式` : ''
    return `${current}，${required ? `此模式需要 ${required} 或更高版本` : '请升级插件后再连接'}${alternative}。`
  }
  if (code === 'client_protocol_unsupported') return `${current}与服务协议不兼容，请更新插件；若已是最新版，请联系服务管理员。`
  if (code === 'client_version_unsupported') return `${current}暂不受服务支持，请联系服务管理员，不必反复重连。`
  return null
}

export class DuetState {
  constructor({ connect, changed = () => {}, notice = () => {}, now = Date.now,
    onSleep = () => {}, onWaking = () => {}, onWoken = () => {}, onWakeFailed = () => {},
    wakeTimeoutMs = WAKE_REQUEST_TIMEOUT_MS,
    createWakeId = () => globalThis.crypto?.randomUUID?.() ?? `wake-${Date.now()}-${Math.random().toString(16).slice(2)}` }) {
    Object.assign(this, { connect, changed, notice, now, onSleep, onWaking, onWoken, onWakeFailed, wakeTimeoutMs, createWakeId })
    this.mode = 'off'
    this.connection = null
    this.suspended = false
    this.hidden = false
    this.running = false
    this.idleSince = null
    this.generation = 0
    this.pending = new Map()
    this.sent = new Set()
    this.state = null
    this.ready = false
    this.retiring = Promise.resolve()
    this.recommendationShown = null
    this.wakeEnabled = false
    this.idleSleepMs = null
    this.sleepSupported = false
    this.sleeping = false
    this.waking = false
    this.pendingWakeId = null
    this.wakeTimer = null
  }

  /** Single persistent WebSocket: sleep_standby and cua direct stay on the online transport. */
  get transportMode() { return this.mode === 'cua' ? 'online' : this.mode }

  clearWakeTimer() {
    if (this.wakeTimer) { clearTimeout(this.wakeTimer); this.wakeTimer = null }
  }

  async configureWake({enabled = false, idleSleepMs = null} = {}) {
    this.wakeEnabled = Boolean(enabled)
    this.idleSleepMs = this.wakeEnabled && Number.isInteger(idleSleepMs) && idleSleepMs > 0 ? idleSleepMs : null
    if (this.mode === 'online' && this.ready && this.sleepSupported && this.connection) {
      this.connection.send({ type: 'session.sleep_policy.update', idle_sleep_ms: this.idleSleepMs })
      if (!this.wakeEnabled && this.sleeping && !this.waking) {
        this.wake({ reason: 'sleep_disabled', force: true })
        return
      }
    }
    this.changed(this)
  }

  wake({ reason = 'wake_word', wakeContext = null, force = false } = {}) {
    if (this.mode !== 'online' || !this.ready || !this.sleeping || this.waking || !this.connection) return false
    if (!this.wakeEnabled && !force) return false
    const wakeId = this.createWakeId()
    this.waking = true
    this.pendingWakeId = wakeId
    this.clearWakeTimer()
    const generation = this.generation
    this.wakeTimer = setTimeout(() => {
      this.wakeTimer = null
      if (generation !== this.generation || !this.waking || this.pendingWakeId !== wakeId) return
      this.receive({ type: 'session.wake_failed', wake_id: wakeId, code: 'wake_timeout', retryable: true })
    }, this.wakeTimeoutMs)
    this.wakeTimer.unref?.()
    this.connection.send({
      type: 'session.wake',
      wake_id: wakeId,
      reason,
      ...(wakeContext ? { wake_context: wakeContext } : {}),
    })
    try { this.onWaking({ wakeId, reason, wakeContext }) } catch {}
    this.changed(this)
    return true
  }

  toggleMic() { return this.setMode(this.mode === 'online' ? 'off' : 'online') }
  toggleSpeaker() { return this.setMode(this.mode === 'tts_only' ? 'off' : 'tts_only') }
  toggleCua() { return this.setMode(this.mode === 'cua' ? 'off' : 'cua') }

  async setMode(mode, details = {}) {
    if (!['off', 'tts_only', 'online', 'cua'].includes(mode)) throw new Error('invalid_voice_mode')
    if (mode === this.mode && !this.suspended) return
    const reason = details.reason || (mode === 'off' ? 'user_off' : 'mode_switch')
    this.mode = mode
    this.clearWakeTimer()
    this.sleeping = false
    this.waking = false
    this.sleepSupported = false
    this.pendingWakeId = null
    this.suspended = false
    this.idleSince = null
    if (mode === 'off') this.pending.clear()
    // Online notifications belong to the negotiated Harness stream (or legacy adapter).
    if (mode === 'online' || mode === 'cua') this.pending.clear()
    await this.replaceConnection({...details, reason, mode_to:mode})
  }

  async replaceConnection(details = {reason:'reconnect'}) {
    const generation = ++this.generation
    const previous = this.connection
    this.connection = null
    this.ready = false
    this.clearWakeTimer()
    this.sleeping = false
    this.waking = false
    this.sleepSupported = false
    this.pendingWakeId = null
    this.sent.clear()
    if (previous) this.retiring = this.retiring.then(() => previous.close(details)).catch(() => {})
    this.changed(this)
    await this.retiring
    if (generation !== this.generation || this.mode === 'off') return
    // Remind on every new connection, while deduplicating its compatibility events.
    this.recommendationShown = null
    try {
      this.connection = this.connect(this.transportMode, event => {
        if (generation !== this.generation) return
        this.receive(event)
      }, {...details, desiredMode:this.mode})
    } catch (error) { this.fail(error.message) }
  }

  receive(event) {
    if(event.type==='voice.unavailable'&&event.selected==='default'){
      const message={voice_disabled:'此音色已被服务端停用，已切换为默认音色。',
        voice_audio_missing:'参考音频已丢失，已使用默认音色。请到设置中重新上传原音频。',
        voice_not_found:'此音色已不存在，已使用默认音色。请到设置中重新新增音色。'}[event.code]
      if(message){this.notice(message);if(event.reconnect_required===true&&this.mode!=='off')void this.replaceConnection({reason:'voice_unavailable'})}
    }else if(event.type==='voice.policy'&&event.enabled===false&&event.selected==='default'){
      this.notice('自定义音色暂不可用，已切换为默认音色。')
      if(event.reconnect_required===true&&this.mode!=='off')void this.replaceConnection({reason:'voice_policy_changed'})
    } else if (event.type === 'compatibility') {
      const recommended = safeVersion(event.compatibility?.recommended_client_version)
      const newer = recommended && compareVersions(recommended, PLUGIN_VERSION) > 0
      if (newer && this.recommendationShown !== recommended) {
        this.recommendationShown = recommended
        this.notice(`当前插件 ${PLUGIN_VERSION}，推荐更新到 ${recommended}。当前连接可以继续使用。`, {
          upgrade: true, ...updateDetails(event.compatibility),
        })
      }
    } else if (event.type === 'ready') {
      this.ready = true
      this.sleepSupported = event.sleepSupported === true
      this.connection?.sendState(this.state)
      this.flush()
    } else if (event.type === 'session.sleep') {
      if (this.mode === 'online' && this.ready && !this.sleeping) {
        this.clearWakeTimer()
        this.pendingWakeId = null
        this.waking = false
        this.sleeping = true
        try { this.onSleep(event) } catch {}
      }
    } else if (event.type === 'session.woken') {
      if (this.mode === 'online' && this.waking && (!event.wake_id || event.wake_id === this.pendingWakeId)) {
        this.clearWakeTimer()
        this.pendingWakeId = null
        this.waking = false
        this.sleeping = false
        try { this.onWoken(event) } catch {}
      }
    } else if (event.type === 'session.wake_failed') {
      if (this.mode === 'online' && this.waking && (!event.wake_id || event.wake_id === this.pendingWakeId)) {
        this.clearWakeTimer()
        this.pendingWakeId = null
        this.waking = false
        this.notice('暂时无法唤醒语音，请稍后再试。')
        try { this.onWakeFailed(event) } catch {}
      }
    } else if (event.type === 'session.sleep_policy.updated') {
      if (event.idle_sleep_ms === null || (Number.isInteger(event.idle_sleep_ms) && event.idle_sleep_ms > 0)) {
        this.idleSleepMs = event.idle_sleep_ms
      }
    } else if (event.type === 'external_message.done' ||
        (event.type === 'external_message.accepted' && this.connection?.ordinaryOnlineResults)) {
      this.pending.delete(event.message_id)
      this.sent.delete(event.message_id)
      this.flush()
    } else if (event.type === 'error' || (event.type === 'warning' && event.warning?.code === 'malformed_dense_action')) {
      // A rejected model action is not a dead transport. Never execute/retry it,
      // but leave the user able to clarify instead of closing their microphone.
      if ((event.code || event.warning?.code) === 'malformed_dense_action') {
        this.notice('这次操作指令格式有误，未执行。语音仍已连接，请重新说明。')
      } else this.fail(event.code, event)
    }
    this.changed(this)
  }

  fail(code, details = {}) {
    if(code==='agent_mode_disabled'){
      this.notice('当前语音服务仅支持输入模式。');void this.setMode('off',{reason:'error',code});return
    }
    if (code === 'duet_agent_backend_upgrade_required' || code === 'duet_agent_unavailable') {
      this.notice('代理模式暂不可用，请检查任务模块与语音服务配置，或在设置中切回输入模式。')
      void this.setMode('off', {reason:'error',code}); return
    }
    const compatibility = compatibilityNotice(code, details, this.mode)
    if (compatibility) {
      this.notice(compatibility, { upgrade: code !== 'client_version_unsupported',
        ...updateDetails({...details.policy, ...details.compatibility}) })
      void this.setMode('off', {reason:'error',code})
      return
    }
    if (code === 'agent_main_session_archived') {
      this.notice('dsh-duet 主会话已被归档，语音后台任务无法执行。请不要归档主会话，并前往 DSH 侧边栏「已归档会话」手动取消归档后重试。', {
        title: 'dsh-duet 主会话已被归档', tone: 'error', persistent: true,
      })
      void this.setMode('off', { reason: 'error', code }); return
    }
    const policyNotices = {
      agent_main_session_missing: 'dsh-duet 主会话不可用，请重新开启语音或重启 DSH 后再试。',
      agent_state_locked: '工作区代理正在初始化或被另一实例占用，请稍候几秒后重试。',
      work_mode_choice_required:'请先选择输入模式或代理模式。',
      agent_permission_required:'请先在设置中同意代理模式的权限。',
      work_mode_protocol_mismatch:'语音服务与当前工作方式不匹配，请重新连接或在设置中切换工作方式。',
      duet_agent_workspace_in_use:'这个工作区已有代理语音连接，请先关闭另一处连接。',
      workspace_selection_required:'请在设置中选择代理工作区。',
      workspace_required: '请先在 DSH 中创建 workspace，再开启 duet。',
      workspace_loading: '正在加载 workspace，请稍后再试。',
      workspace_unavailable: '无法读取 workspace，请刷新 DSH 后重试。',
      microphone_unavailable: '无法使用所选麦克风，请在设置中检查设备与浏览器权限',
      microphone_disconnected: '麦克风已断开或权限已撤销，交互模式已关闭。请检查设备后重新开启。',
      audio_capture_failed: '麦克风采集异常，交互模式已关闭。请检查设备后重新开启。',
      voice_start_timeout: '连接超时，请检查网络或麦克风授权后重新开启。',
      harness_sync_failed: '无法继续同步 DSH 会话，语音已关闭。请检查 DSH 后重新开启。',
      interaction_mode_unavailable: '交互模式暂时不可用，请稍后再试',
      broadcast_mode_unavailable: '播报模式暂时不可用，请稍后再试',
      voice_server_upgrade_required: '语音服务版本需要更新，请联系服务管理员。',
      client_protocol_unsupported: '插件与服务器协议不兼容，请更新插件或联系服务管理员',
      client_version_unsupported: '当前插件版本暂不受服务器支持，请联系服务管理员',
    }
    if (policyNotices[code]) {
      this.notice(policyNotices[code])
      void this.setMode('off', {reason:'error',code})
      return
    }
    const busy = ['capacity_exhausted', 'server_busy', 'external_message_queue_full', 'busy'].includes(code)
    const upgrade = code === 'plugin_upgrade_required'
    const backendUpgrade = ['harness_result_backend_upgrade_required', 'harness_rpc_backend_upgrade_required'].includes(code)
    this.notice(code === 'voice_settings_changed' ? '连接配置已更新，请重新打开语音' : upgrade ? '请升级 duet 插件后再连接' : backendUpgrade ? '语音服务器需要更新协议，请稍后再试' : busy ? '服务器忙，请稍后再试' : code === 'voice_tab_in_use' ? '另一个 Harness 页面正在使用语音' : '语音连接不可用，请稍后重试')
    void this.setMode('off', {reason: code === 'voice_settings_changed' ? 'settings_changed' : 'error', code})
  }

  update({ hidden, running, state, results = [] }) {
    this.hidden = hidden
    this.running = running
    if (JSON.stringify(state) !== JSON.stringify(this.state)) {
      this.state = state
      if (this.ready) this.connection?.sendState(state)
    }
    if (this.transportMode === 'tts_only' || this.connection?.ordinaryOnlineResults) {
      for (const result of results) {
        if (this.pending.size >= 64) { this.fail('external_message_queue_full'); break }
        this.pending.set(result.message_id, result)
      }
    }
    this.flush()
    this.tick()
  }

  flush() {
    if (!this.ready || (this.transportMode !== 'tts_only' && !this.connection?.ordinaryOnlineResults)) return
    // One notification at a time; preserve the next one until generation finishes.
    if (this.sent.size) return
    const result = this.pending.values().next().value
    if (result) {
      this.sent.add(result.message_id)
      this.connection.send(result)
    }
  }

  tick() {
    // Sleep is cloud-authoritative (session.sleep); broadcast stays connected without idle_release.
  }

  async dispose() { await this.setMode('off', {reason:'unmount'}); await this.retiring }
}
