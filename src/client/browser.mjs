import { DuetState, PLUGIN_VERSION } from '../shared/state.mjs?v=0.5.1'
import { DuetAudio, AUDIO_STOP_PROTOCOL } from './audio.mjs?v=0.5.1'
import { HarnessRPCExecutor, rpcNavigationSession } from './rpc.mjs?v=0.5.1'
import { composerAccess, observeComposer, focusedSession, openLocalSession } from './composer.mjs?v=0.5.1'
import { startComposerBridge } from './composer-bridge.mjs?v=0.5.1'
import { mountTutorial } from './tutorial.mjs?v=0.5.1'
import { mountAvatarTasks } from './avatar-tasks.mjs'
import { tutorialAdapter } from './tutorial-adapter.mjs?v=0.5.1'
import { mountRating } from './feedback.mjs?v=0.5.1'
import { createAudioUploadConsent } from './consent.mjs?v=0.5.1'
import { bindDuetShortcuts } from './shortcuts.mjs?v=0.5.1'
import { nativeInteractions } from './interactions.mjs?v=0.5.1'
import { mountConnectionHint } from './connection-hint.mjs?v=0.5.1'
import { mountControlsLayout } from './controls-layout.mjs?v=0.5.1'
import { mountNotice } from './notice.mjs?v=0.5.1'
import { browserSessionCatalog, sessionCreationPayload } from './workspaces.mjs?v=0.5.1'
import { workModeOnboarding } from './work-mode.mjs'
import { agentEntryNavigation } from './agent-entry.mjs'
import { workModeIssue, noteTaskVisit } from '../shared/work-mode.mjs'
import { voiceSocketUrl, bindSettingsLink } from './transport.mjs?v=0.5.1'
import { identityFetch, identityVoiceProtocols } from './identity.mjs?v=0.5.1'
import { sessionLabel } from '../shared/catalog.mjs?v=0.5.1'
import { resultNotification } from '../shared/result-notification.mjs?v=0.5.1'
import { HarnessSync } from './harness-sync.mjs?v=0.5.1'
import { LocalSync } from './local-sync.mjs?v=0.5.1'
import { diagnosticPayload, diagnosticFailure, browserOperatingSystem, dshHostKind } from '../shared/diagnostics.mjs?v=0.5.1'
import { mountAvatar } from './avatar.mjs'
import { mountAvatarSurfaces } from './avatar-surfaces.mjs'
import { audioUnlockPanel } from '../shared/avatar-ui.mjs'
import { LocalWakeEngine } from './wake-engine.mjs'
import { WakeCapture } from './wake-capture.mjs'
import { mountWakePromo, shouldShowWakePromo } from './wake-promo.mjs'
import { readWakePreferences, subscribeWakePreferences, effectiveWakeKeyword } from '../shared/wake-preferences.mjs'
import { readCuaPreferences, subscribeCuaPreferences } from '../shared/cua-preferences.mjs'
import { mountCuaHud } from './cua-hud.mjs?v=0.5.1'
import { runCuaPreflight } from './cua-preflight.mjs?v=0.5.1'
import { mountCuaApprovalWatcher } from './cua-approval.mjs?v=0.5.1'

export function mountDuet(ctx) {
  const pageId = crypto.randomUUID()
  const clientOs = browserOperatingSystem()
  const hostKind = dshHostKind()
  const audio = new DuetAudio()
  const audioConsent = createAudioUploadConsent()
  let workModeChosen=false
  const workMode = workModeOnboarding(()=>{workModeChosen=true;mountTeaching()})
  let disposed = false, controls, pollRunning = false, cursor = null, resultEpoch = null
  let nextPollAt = 0, pollController, pollWakePending = false, pollFailureSince = null, pollFailures = 0, pollGeneration = -1
  const notices = mountNotice(() => controls)
  let agentTasks
  const labels = new Map()
  const resultResume = {}
  let localSync,avatarTasks,closeMenuSettings
  let clientTraceId = null, diagnosticCount = 0, hintShownConnectionId = null
  let connectionGuidance = null, reportHintShown = null, connectionWorkMode = null
  let tutorial, teaching, ratingPanel, connectionHint, wakePromo, stopControlsLayout, stopSettings, avatar, cuaHud, cuaApproval
  let cuaBubbleCmd = ''
  let cuaBubbleThinking = ''
  let cuaBubbleStep = ''
  let cuaActiveSessionId = null
  let cuaPendingApproval = null
  let cuaSpeechKey = ''
  let cuaSpeechBuf = ''
  let cuaSpeechTimer = null
  const cuaSpeechSeen = new Set()
  let cuaVoiceBroadcast = readCuaPreferences().voiceBroadcast
  let cuaPreflightRunning = false
  const applyCuaVoiceBroadcast = enabled => {
    const next = enabled === true
    if (next === cuaVoiceBroadcast) return
    cuaVoiceBroadcast = next
    draw(state)
    if (state.mode === 'cua' && state.connection) {
      if (cuaVoiceBroadcast) void audio.prepare().catch(() => {})
      state.connection.send({ type: 'cua.direct.tts', enabled: cuaVoiceBroadcast })
      clearCuaSpeech()
      if (!cuaVoiceBroadcast) audio.clear?.()
    }
  }
  const clearCuaSpeech = () => {
    clearTimeout(cuaSpeechTimer); cuaSpeechTimer = null
    cuaSpeechKey = ''; cuaSpeechBuf = ''; cuaSpeechSeen.clear()
    avatar?.setCuaSpeechText?.('')
    cuaHud?.updateSpeech?.('')
  }
  const ingestCuaSpeech = message => {
    if (!message || typeof message !== 'object') return
    if (message.event_id) {
      if (cuaSpeechSeen.has(message.event_id)) return
      cuaSpeechSeen.add(message.event_id)
      while (cuaSpeechSeen.size > 512) cuaSpeechSeen.delete(cuaSpeechSeen.values().next().value)
    }
    const key = `${message.response_id ?? ''}:${message.generation ?? 0}`
    if (key !== cuaSpeechKey) {
      cuaSpeechKey = key
      cuaSpeechBuf = ''
    }
    if (message.type === 'response.output_text.delta') {
      if (typeof message.full_text === 'string' && message.full_text) {
        cuaSpeechBuf = message.full_text.slice(-2000)
      } else if (typeof message.delta === 'string' && message.delta) {
        cuaSpeechBuf = (cuaSpeechBuf + message.delta).slice(-2000)
      }
    } else if (message.type === 'response.output_text.done') {
      if (typeof message.text === 'string' && message.text) {
        cuaSpeechBuf = message.text.slice(-2000)
      }
    }
    const shown = cuaSpeechBuf.trim()
    if (!shown) return
    avatar?.setCuaSpeechText?.(shown)
    cuaHud?.updateSpeech?.(shown)
    clearTimeout(cuaSpeechTimer)
    cuaSpeechTimer = setTimeout(() => {
      cuaSpeechTimer = null
      cuaSpeechBuf = ''
      avatar?.setCuaSpeechText?.('')
      cuaHud?.updateSpeech?.('')
    }, 5000)
  }
  const useAvatarCuaBubble = () => avatar?.snapshot?.().enabled === true
  const clipHead = (text, max) => {
    const clean = String(text || '').replace(/\s+/gu, ' ').trim()
    return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean
  }
  const clipTail = (text, max) => {
    const clean = String(text || '').replace(/\n{2,}/gu, '\n').trim()
    return clean.length > max ? `…${clean.slice(-(max - 1))}` : clean
  }
  const formatCuaBubble = frame => {
    if (cuaPendingApproval?.bubble) return cuaPendingApproval.bubble
    const dur = typeof frame?.elapsed_ms === 'number' && Number.isFinite(frame.elapsed_ms) && frame.elapsed_ms > 0
      ? ` (${(frame.elapsed_ms / 1000).toFixed(1)}s)` : ''
    const header = cuaBubbleCmd ? `你：${clipHead(cuaBubbleCmd, 32)}` : ''
    if (frame?.phase === 'ready') {
      cuaBubbleThinking = ''; cuaBubbleStep = ''
      return '🖥️ 电脑操作已就绪\n直接说指令即可'
    }
    if (frame?.phase === 'warming') {
      cuaBubbleThinking = ''; cuaBubbleStep = ''
      return '🖥️ 正在预热电脑操作环境…'
    }
    if (frame?.phase === 'command') {
      cuaBubbleCmd = String(frame.text || '').trim().slice(0, 80)
      cuaBubbleThinking = ''
      cuaBubbleStep = ''
      return `你：${clipHead(cuaBubbleCmd, 36)}\n💭 正在思考…`
    }
    if (frame?.phase === 'thinking') {
      cuaBubbleThinking = String(frame.text || '').trim()
      const thought = clipTail(cuaBubbleThinking, header ? 182 : 218)
      return [header, thought ? `💭 ${thought}` : '💭 正在思考…'].filter(Boolean).join('\n')
    }
    if (frame?.phase === 'tool') {
      const detail = typeof frame.detail === 'string' && frame.detail.trim()
        ? frame.detail.trim()
        : (frame.tool === 'cua_run_code' ? '操作电脑中…' : `调用 ${frame.tool || '工具'}…`)
      cuaBubbleStep = clipHead(detail, 64)
      const thoughtLine = cuaBubbleThinking ? `💭 ${clipTail(cuaBubbleThinking, 112)}` : ''
      return [header, thoughtLine, `⚡ ${cuaBubbleStep}`].filter(Boolean).join('\n')
    }
    if (frame?.phase === 'delta') {
      cuaBubbleStep = ''
      const body = clipTail(String(frame.text || '').trim(), header ? 186 : 224)
      return [header, body].filter(Boolean).join('\n')
    }
    if (frame?.phase === 'reply' || frame?.phase === 'idle') {
      cuaBubbleThinking = ''; cuaBubbleStep = ''
      const body = clipTail(String(frame.text || '').trim() || '已完成', header ? 176 : 214)
      return [header, `✓ ${body}${dur}`].filter(Boolean).join('\n')
    }
    if (frame?.phase === 'stopped') {
      cuaBubbleThinking = ''; cuaBubbleStep = ''
      return '⏹ 已停止当前操作 — 待命'
    }
    if (frame?.phase === 'error') {
      cuaBubbleThinking = ''; cuaBubbleStep = ''
      return `⚠ ${clipTail(String(frame.text || '执行出错').trim(), 220)}`
    }
    return ''
  }
  const syncWakeDot = () => {
    const dot = controls?.querySelector('[data-duet-wake-dot]')
    if (dot) dot.hidden = !shouldShowWakePromo(wakePreferences)
  }
  const openSettings = (hash = '', { embedded = false } = {}) => {
    connectionHint?.dismiss()
    wakePromo?.hide()
    closeMenuSettings?.()
    closeMenuSettings = null
    const link = document.createElement('a')
    link.href = `/duet/${hash}`
    if (embedded || location.protocol === 'dsh-app:') {
      closeMenuSettings = bindSettingsLink(link, globalThis, { embedded: true })
      link.click()
    } else {
      link.target = '_blank'
      link.rel = 'noopener noreferrer'
      link.click()
    }
  }
  const modeActions=new Map()
  let unlockPanel
  let wakePreferences = readWakePreferences(), wakeRevision = 0, wakePrepared = false, currentNickname = null
  let activeMicSink = null, ownerRelease = null
  const releaseOwner = () => { ownerRelease?.(); ownerRelease = null }
  const wakeFailureCode = error => (
    typeof error?.message === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(error.message)
      ? error.message
      : 'wake_engine_failed'
  )
  const reportWakeEvent = data => {
    if (state.connection) state.connection.report(data)
    else diagnostic(data)
  }
  const wakeCapture = new WakeCapture({engine:new LocalWakeEngine(),
    playing:()=>audio.playing(),
    onWake:hit=>{
      reportWakeEvent({event:'browser.wake_detected',keyword:hit.keyword || effectiveWakeKeyword(wakePreferences, currentNickname)})
      void state.wake({reason:'wake_word', wakeContext:hit.wakeContext})
    },
    onError:error=>{
      const code = wakeFailureCode(error)
      reportWakeEvent({event:'browser.wake_failed',...(error?.wakeDetails || {}),code,...(error?.name?{name:error.name}:{})})
      notice('本地唤醒暂不可用，请重新打开交互模式。')
      void state.setMode('off',{reason:'error',code})
    }})
  const capturePCM = pcm => {
    if (state.mode === 'cua') { activeMicSink?.(pcm); return }
    if (state.mode !== 'online') return
    if (wakePrepared && state.wakeEnabled) wakeCapture.feed(pcm)
    else if (!state.sleeping) activeMicSink?.(pcm)
  }
  const surfaces = mountAvatarSurfaces({avatar:()=>avatar,canActivate:()=>audio.context?.state==='running'})
  const diagnostic = data => {
    if (++diagnosticCount > 100 && !diagnosticPayload(data)) return
    const bounded = Object.fromEntries(Object.entries(data).map(([k, v]) => [k, typeof v === 'string' ? v.slice(0, 4000) : v]))
    const body = JSON.stringify({ client_trace_id: clientTraceId, plugin_version: PLUGIN_VERSION, page_id: pageId,
      utc: new Date().toISOString(), visibility: document.visibilityState, ...bounded, client_os: clientOs, host_kind: hostKind })
    if (body.length > 24000) return
    void identityFetch('/duplex-control/api/voice/diagnostic', { method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-Duplex-Settings': '1' }, body, keepalive: true }).catch(() => {})
  }
  const pageError = event => diagnostic({ event: 'browser.error', message: String(event.message || event.reason?.message || event.reason), stack: event.error?.stack || event.reason?.stack })
  window.addEventListener('error', pageError)
  window.addEventListener('unhandledrejection', pageError)
  const notice = (text, { upgrade = false, ...details } = {}) => {
    connectionHint?.dismiss()
    wakePromo?.hide()
    if (upgrade) { ratingPanel?.dispose(); ratingPanel = null }
    notices.show(text, { upgrade, ...details })
  }
  const draw = state => {
    if (state.mode !== 'online' && state.mode !== 'cua') { wakeCapture.stop(); activeMicSink = null }
    if (state.mode !== 'online') wakeCapture.stop()
    if (state.mode !== 'cua') { cuaHud?.hide(); cuaBubbleCmd = ''; cuaBubbleThinking = ''; cuaBubbleStep = ''; cuaActiveSessionId = null; clearCuaSpeech(); avatar?.setCuaText?.('') }
    cuaApproval?.refresh()
    if (state.mode === 'off') { audio.stop(); releaseOwner() }
    if (pollGeneration !== state.generation) {
      pollGeneration = state.generation; nextPollAt = 0; pollFailureSince = null; pollFailures = 0
    }
    if (!controls) return
    const cuaTtsButton = controls.querySelector('[data-cua-tts]')
    if (cuaTtsButton) {
      const cuaActive = state.mode === 'cua'
      const ttsOn = cuaActive && cuaVoiceBroadcast === true
      cuaTtsButton.hidden = !cuaActive
      cuaTtsButton.disabled = !cuaActive
      cuaTtsButton.style.display = cuaActive ? 'flex' : 'none'
      cuaTtsButton.setAttribute('aria-pressed', String(ttsOn))
      cuaTtsButton.setAttribute('aria-label', ttsOn ? '关闭电脑操作声音' : '开启电脑操作声音')
      cuaTtsButton.title = ttsOn ? '电脑操作声音：已开启（点击关闭）' : '电脑操作声音：已关闭（点击开启）'
      cuaTtsButton.style.background = ttsOn ? '#d8f5e5' : 'transparent'
      cuaTtsButton.style.color = ttsOn ? '#0f6a46' : 'currentColor'
      cuaTtsButton.style.opacity = ttsOn ? '1' : '.72'
      if (cuaTtsButton.dataset.ttsState !== String(ttsOn)) {
        cuaTtsButton.dataset.ttsState = String(ttsOn)
        cuaTtsButton.innerHTML = `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ttsOn ? '<path d="M19.114 5.636a9 9 0 0 1 0 12.728M16.463 8.288a5.25 5.25 0 0 1 0 7.424M6.75 8.25l4.72-4.72a.75.75 0 0 1 1.28.53v15.88a.75.75 0 0 1-1.28.53l-4.72-4.72H4.51c-.88 0-1.704-.507-1.938-1.354A9.009 9.009 0 0 1 2.25 12c0-.83.112-1.633.322-2.396C2.806 8.756 3.63 8.25 4.51 8.25H6.75Z"/>' : '<path d="M17.25 9.75 19.5 12m0 0 2.25 2.25M19.5 12l2.25-2.25M19.5 12l-2.25 2.25m-10.5-6 4.72-4.72a.75.75 0 0 1 1.28.53v15.88a.75.75 0 0 1-1.28.53l-4.72-4.72H4.51c-.88 0-1.704-.507-1.938-1.354A9.009 9.009 0 0 1 2.25 12c0-.83.112-1.633.322-2.396C2.806 8.756 3.63 8.25 4.51 8.25H6.75Z"/>'}</svg>`
      }
    }
    const modeLabel = { mic: '交互模式', speaker: '播报模式', cua: '电脑操作模式' }
    for (const [kind, active] of [['mic', state.mode === 'online'], ['speaker', state.mode === 'tts_only'], ['cua', state.mode === 'cua']]) {
      const button = controls.querySelector(`[data-voice=${kind}]`)
      if (!button) continue
      const visible = state.mode === 'off' || active
      button.hidden = !visible
      button.style.display = visible ? 'flex' : 'none'
      button.setAttribute('aria-pressed', String(active))
      button.setAttribute('aria-label', `${active ? '关闭' : '打开'}${modeLabel[kind]}`)
      button.title = button.getAttribute('aria-label')
      const pending = active && !state.ready
      button.style.background = active && !pending ? (kind === 'cua' ? '#d8f5e5' : '#dcefff') : 'transparent'
      button.style.color = active && !pending ? (kind === 'cua' ? '#0f6a46' : '#185a89') : 'currentColor'
      button.dataset.pending = String(pending)
      button.setAttribute('aria-busy', String(pending))
      button.querySelector('[data-connecting-ring]').hidden = !pending
      if (pending) button.title = `正在开启${modeLabel[kind]}`
      if (kind === 'mic') {
        const waking = state.sleeping && state.waking
        button.toggleAttribute('data-sleeping', state.sleeping)
        button.toggleAttribute('data-waking', waking)
        const sleeping = button.querySelector('[data-wake-sleep]')
        if (sleeping) sleeping.hidden = !state.sleeping || waking
        if (waking) {
          button.title = '正在唤醒交互模式…'
          button.setAttribute('aria-label', button.title)
          button.dataset.pending = 'true'; button.setAttribute('aria-busy', 'true')
          button.querySelector('[data-connecting-ring]').hidden = false
        } else if (state.sleeping) {
          button.title = '交互模式休眠中，点击关闭'
          button.setAttribute('aria-label', button.title)
          button.dataset.pending = 'false'; button.setAttribute('aria-busy', 'false')
          button.querySelector('[data-connecting-ring]').hidden = true
        }
      }
    }
    controls.dataset.mode = state.mode
    controls.dataset.sleeping = String(state.sleeping)
    controls.dataset.waking = String(state.waking)
    const mark = controls.querySelector('[data-duet-mark]')
    mark.style.color = state.ready && !state.sleeping ? '#7fd6a6' : '#ed9b35'
    mark.title = state.waking ? '正在唤醒' : state.sleeping ? '交互休眠' : state.ready ? '语音已连接' : '语音未连接'
    connectionHint?.update({ mode: state.mode, ready: state.ready, sleeping: state.sleeping,
      alreadyShown: Boolean(clientTraceId && hintShownConnectionId === clientTraceId),
      teaching: Boolean(tutorial?.active || notices.visible?.()), guidance:connectionGuidance,
      workMode:connectionWorkMode, connectionId:clientTraceId })
  }
  const connectAttempt = (mode, receive, details = {}) => {
    const cuaDirect = details?.desiredMode === 'cua'
    if (!audioConsent.granted()) throw Error('data_upload_consent_required')
    clientTraceId = crypto.randomUUID(); diagnosticCount = 0
    connectionGuidance = null; reportHintShown = null; connectionWorkMode = null
    const connectionTraceId = clientTraceId
    const started = performance.now()
    let avatarSequence=0, voiceSessionId=null, lastAvatarSnapshot
    const avatarEvents=new Set(['browser.connection_start','browser.connection_close','browser.pagehide','browser.ws_closed','browser.avatar_state'])
    let firstInput = false
    const report = data => {
      if(data.event==='browser.avatar_state'&&(closed||ws?.readyState!==WebSocket.OPEN))return
      const row = {...data, event_id:crypto.randomUUID(), client_trace_id:connectionTraceId,
        page_id:pageId, plugin_version:PLUGIN_VERSION, client_os:clientOs, host_kind:hostKind, mode, elapsed_ms:Math.round(performance.now()-started), visibility:document.visibilityState}
      if(avatarEvents.has(row.event)){
        if(!closed||!lastAvatarSnapshot)lastAvatarSnapshot=data.avatar_state||avatar?.snapshot?.()||{enabled:false,visible:null,presentation:'unknown'}
        row.avatar_state={...lastAvatarSnapshot,protocol:'avatar_voice_v1',sequence:avatarSequence++}
      }
      if(voiceSessionId)row.voice_session_id=voiceSessionId
      diagnostic(row)
      const payload = diagnosticPayload(row)
      if (payload && ws?.readyState === WebSocket.OPEN && !closed && ws.bufferedAmount < 100000) {
        try { ws.send(JSON.stringify({type:'client.diagnostic', ...payload})) } catch { /* HTTP fallback remains best effort. */ }
      }
    }
    let ws, closed = false, release, ready = false, stopComposer, stopBridge, agentMode = false, cuaSessionOpened = false
    report({event:'browser.connection_start',phase:'opening'})
    const opening = new AbortController()
    let autoSwitchSession=true
    const agentEntry=agentEntryNavigation(ctx,opening.signal,()=>autoSwitchSession)
    const startupTimer = setTimeout(() => {
      if (!closed) receive({ type: 'error', code: 'voice_start_timeout' })
    }, 45000)
    const send = message => {
      if (agentMode && ['harness.state','harness.composer.update'].includes(message?.type)) return
      if (ws?.readyState !== WebSocket.OPEN || closed) return
      if (ws.bufferedAmount > 1_000_000) { receive({ type: 'error', code: 'voice_backpressure' }); return }
      ws.send(message instanceof ArrayBuffer ? message : JSON.stringify(message))
      if (message instanceof ArrayBuffer && !firstInput) {
        firstInput = true; report({event:'browser.first_input_audio',bytes:message.byteLength})
      }
    }
    // Queued playback may outlive a sleep/wake socket. Keep its response IDs and
    // progress bound to the original socket, not a later server's response_1.
    const audioPrefix = connectionTraceId + '/'
    const sendPlayback = message => send({...message,
      ...(typeof message.response_id === 'string' && message.response_id.startsWith(audioPrefix)
        ? {response_id:message.response_id.slice(audioPrefix.length)} : {})})
    const composer = composerAccess(ctx, id => sessionLabel(labels.get(id), id))
    const interactions = nativeInteractions(ctx)
    const resultPush = new HarnessSync(send, localSync, () => ({
      sessions: browserSessionCatalog(ctx, localSync.snapshot?.sessions || []).map(s => ({
        session_id:s.session_id, label:s.label, active:s.active, running:Boolean(s.running), updated_at:s.updated_at,
      })),
      interactions: interactions.snapshot(),
    }), report, resultResume)
    const stopInteractions = interactions.subscribe(() => resultPush.changed())
    const rpc = new HarnessRPCExecutor(send, fetch, report, async (request, signal) => {
      const result=(await interactions(request, signal)) ?? await composer.execute(request, signal)
      if(request.method==='PUT' && /\/composer$/.test(request.path) && result?.composer && !signal.aborted)
        avatar?.inputWritten(result.composer.text,result.composer.session_id)
      return result
    }, rows =>
        browserSessionCatalog(ctx, rows).map(row => ({ ...row, active: row.session_id === focusedSession(ctx) })), {
          id: connectionTraceId,
          focused: () => focusedSession(ctx),
          syncSupported: () => localSync?.active && interactions.supportsSync,
          creationPayload: payload => sessionCreationPayload(ctx, payload),
          completed: async (request, body, signal) => {
            const id = rpcNavigationSession(request, body)
            if (id) await openLocalSession(ctx, id, signal)
          },
        })
    const connection = {
      resultPush,
      get ordinaryOnlineResults() { return !cuaDirect && agentMode && mode === 'online' },
      feedbackTicket: null,
      report,
      send,
      resetRpc: () => rpc.resetConnection(),
      bufferedAmount: () => ws?.bufferedAmount ?? 0,
      sendState: state => { if (state) send({ type: 'harness.state', state }) },
      playing: () => audio.playing(),
      async close(details = {reason:'unknown'}) {
        if(closed)return
        report({ event: 'browser.connection_close', ...details, buffered_bytes: ws?.bufferedAmount })
        // Explicit mode changes start a fresh listening window. An unexpected
        // socket close retains only this page's last acknowledged cursor.
        if (mode === 'online' && ws?.readyState === WebSocket.OPEN) {
          delete resultResume.cursor; delete resultResume.epoch
        }
        closed = true
        if (cuaDirect) { cuaHud?.hide(); cuaBubbleCmd = ''; cuaBubbleThinking = ''; cuaBubbleStep = ''; cuaActiveSessionId = null; clearCuaSpeech(); avatar?.setCuaText?.('') }
        agentTasks?.reset()
        clearTimeout(startupTimer)
        opening.abort()
        resultPush.close()
        stopInteractions?.()
        stopComposer?.()
        stopBridge?.(); stopBridge = null
        rpc.close()
        if (activeMicSink === send) activeMicSink = null
        audio.stop(); releaseOwner()
        avatar?.cancelInput()
        if (ws && ws.readyState !== WebSocket.CLOSED) {
          await new Promise(resolve => {
            const timer = setTimeout(resolve, 1200)
            ws.addEventListener('close', () => { clearTimeout(timer); resolve() }, { once: true })
            if (ws.readyState < WebSocket.CLOSING) ws.close(1000, 'duet_client_close')
          })
        }
        release?.()
      },
    }
    const open = async () => {
      if (closed) return
      // Refresh Desktop-compatible feedback before the WS handshake.
      const configTimer = setTimeout(() => opening.abort(Error('voice_start_timeout')), 10000)
      let identity
      try { identity = await identityFetch('/duplex-control/api/voice/config', {credentials:'same-origin',cache:'no-store',signal:opening.signal}) }
      finally { clearTimeout(configTimer) }
      if(!identity.ok)throw Error('voice_config_unavailable')
      const configuration = await identity.json()
      currentNickname = configuration.nickname || null
      if (!cuaDirect) {
        const issue = workModeIssue(configuration)
        if(issue){void workMode.show();throw Error(issue)}
      } else if (configuration.work_mode_policy === 'direct_only') {
        throw Error('agent_mode_disabled')
      }
      agentMode = cuaDirect || configuration.work_mode === 'agent'
      autoSwitchSession = configuration.agent_options?.auto_switch_session !== false
      if(closed)return
      connectionWorkMode=agentMode?'agent':'direct'
      if (mode === 'online' && !cuaDirect) await ensureWakeReady(wakePreferences)
      if (closed) return
      if (mode === 'online' && !agentMode) stopBridge = startComposerBridge(ctx, connectionTraceId, fetch, localSync,
        (text,id)=>avatar?.inputWritten(text,id))
      const flacSupported = Boolean(await DuetAudio.probeFlacDecodeSupport?.())
      if (closed) return
      if (cuaDirect) {
        cuaBubbleCmd = ''
        cuaBubbleThinking = ''
        cuaBubbleStep = ''
        cuaActiveSessionId = null
        clearCuaSpeech()
        if (useAvatarCuaBubble()) {
          cuaHud?.hide()
          avatar?.setCuaText?.('🖥️ 电脑操作 (CUA)\n正在连接并预热…')
        } else {
          cuaHud ??= mountCuaHud({
            onStop: () => state.connection?.send({ type: 'cua.direct.stop' }),
            onOpenSession: id => void openLocalSession(ctx, id),
            onClose: () => void state.setMode('off', { reason: 'user_off' }),
          })
          cuaHud.show('正在连接并启动常驻 CUA…')
        }
      }
      ws = new WebSocket(voiceSocketUrl({ mode, ...(cuaDirect ? { cua_direct: '1', ...(cuaVoiceBroadcast ? { cua_tts: '1' } : {}) } : {}), plugin_version: PLUGIN_VERSION, client_os: clientOs, host_kind: hostKind, client_trace_id: connectionTraceId, page_id: pageId }), identityVoiceProtocols())
      ws.binaryType = 'arraybuffer'
      ws.onopen = () => {
        send({
          type: 'session.update',
          client: {
            audio_stop_protocol: AUDIO_STOP_PROTOCOL,
            audio_text_protocol: 'audio_text_delta_v1',
            ...(flacSupported && DuetAudio.FLAC_PROTOCOL ? { audio_output_protocol: DuetAudio.FLAC_PROTOCOL } : {}),
            ...(mode === 'online' && !cuaDirect ? { sleep_protocol: 'sleep_standby_v1' } : {}),
          },
          ...(mode === 'online' && !cuaDirect ? { session: { idle_sleep_ms: state.wakeEnabled ? state.idleSleepMs : null } } : {}),
        })
        if (mode === 'online' && !agentMode) stopComposer = observeComposer(ctx, composer, send)
      }
      ws.onmessage = async event => {
        if (closed) return
        if (event.data instanceof ArrayBuffer || ArrayBuffer.isView(event.data)) {
          if (cuaDirect && !cuaVoiceBroadcast) return // Silent CUA Direct mode drops downlink TTS audio.
          try {
            audio.binaryEvent(event.data, sendPlayback, {
              prefix: audioPrefix,
              onError: error => {
                report({ event: 'browser.message_failed', event_type: 'response.output_audio.delta',
                  message: String(error?.message || error), stack: error?.stack })
                if (!closed) receive({ type: 'error', code: 'voice_stream_failed' })
              },
            })
          } catch (error) {
            report({ event: 'browser.message_failed', event_type: 'binary_audio',
              message: String(error?.message || error), stack: error?.stack })
            if (!closed) receive({ type: 'error', code: 'voice_stream_failed' })
          }
          return
        }
        let message
        try {
          message = JSON.parse(event.data)
          if(message.type==='duet.local.cua'){
            if (message.phase === 'speech_clear') {
              clearCuaSpeech()
              return
            }
            if (typeof message.session_id === 'string' && message.session_id) {
              cuaActiveSessionId = message.session_id
              cuaApproval?.refresh()
            }
            const bubbleText = formatCuaBubble(message)
            if (useAvatarCuaBubble()) {
              cuaHud?.hide()
              if (bubbleText) avatar?.setCuaText?.(bubbleText)
            } else {
              cuaHud ??= mountCuaHud({
                onStop: () => state.connection?.send({ type: 'cua.direct.stop' }),
                onOpenSession: id => void openLocalSession(ctx, id),
                onClose: () => void state.setMode('off', { reason: 'user_off' }),
              })
              cuaHud.update(message)
            }
            if(!cuaSessionOpened && typeof message.session_id==='string' && message.session_id){
              cuaSessionOpened=true
              void openLocalSession(ctx,message.session_id,opening.signal).catch(()=>{})
            }
            return
          }
          if(message.type==='duet.local.notice'){
            if(typeof message.text==='string' && message.text.trim()){
              notice(message.text,{
                title:typeof message.title==='string'?message.title:undefined,
                tone:message.level==='error'?'error':message.level==='warning'?'warning':'info',
                persistent:message.persistent===true,
              })
            }
            return
          }
          if(message.type==='duet.local.tasks'){
            if(agentMode&&mode==='online')agentEntry.frame(message)
            if(agentMode)try{
              const {agentTaskPanel}=await import('./agent-tasks.mjs')
              if(closed||disposed)return
              agentTasks??=agentTaskPanel(ctx,()=>controls,text=>notice(text),()=>avatar?.presentation())
              agentTasks.update(message,autoSwitchSession&&(mode==='online'||message.focus_reason==='result'))
            }catch{/* A missing presentation module must not stop the voice connection. */}
            return
          }
          if (resultPush.event(message)) return
          if(message.type==='voice.policy'){receive(message);return}
          if (message.type === 'harness.rpc.request') {
            if (mode !== 'online') throw new Error('harness_rpc_requires_online')
            await rpc.execute(message)
            return
          }
          if (message.type === 'error') {
            report({ event: 'browser.server_error', code: message.error?.code || message.code,
              message: message.error?.message || message.message })
            receive({ type: 'error', code: message.error?.code || message.code,
              compatibility: message.error?.compatibility, policy: message.error?.policy }); return
          }
          if (message.type === 'session.created' && !ready) {
            voiceSessionId=message.session?.id||null
            report({event:'browser.avatar_state'})
            if (message.harness_rpc_max_bytes === 2_000_000) rpc.maxBytes = 2_000_000
            if (mode === 'online' && !agentMode) resultPush.offer(message.harness_sync)
            connectionGuidance=message.connection_route?.connection_hint
            reportHintShown=hint=>{
              report({event:'browser.connection_hint_shown',connection_hint:hint})
              if(message.connection_hint_reporting===true)send({type:'client.connection_hint',connection_hint:hint})
            }
            report({event:'browser.endpoint_selected', connection_route:message.connection_route})
            if (message.compatibility) receive({ type: 'compatibility', compatibility: message.compatibility })
            connection.feedbackTicket = message.feedback_session_ticket || null
            ready = true
            report({event:'browser.audio_prepare_started'})
            try { await audio.prepare() }
            catch (error) {
              report({event:'browser.audio_prepare_failed',name:error?.name,phase:'audio_context',context_state:audio.context?.state})
              throw error
            }
            if (closed) return
            if (mode === 'online') {
              let phase = 'permission'
              report({event:'browser.microphone_started',phase})
              try {
                activeMicSink = send
                if (wakePrepared && state.wakeEnabled) wakeCapture.active(send, { bufferedAmount: () => ws?.bufferedAmount ?? 0 })
                await audio.startMic(capturePCM, code => {
                if (state.mode === 'online' || state.mode === 'cua') {
                  state.connection?.report({event:'browser.capture_failed',code})
                  state.fail(code)
                }
              }, event => {
                if (event.event === 'browser.microphone_granted') phase = 'capture'
                report(event)
              }) }
              catch (error) {
                report({ event: 'browser.microphone_failed', name: error?.name, phase })
                if (!closed) receive({ type: 'error', code: 'microphone_unavailable' })
                return
              }
            }
            report({ event: 'browser.audio_ready', context_sample_rate: audio.context?.sampleRate,
              context_state: audio.context?.state, base_latency: audio.context?.baseLatency,
              user_agent: navigator.userAgent })
            if (!closed) {
              clearTimeout(startupTimer)
              receive({ type: 'ready', sleepSupported: !cuaDirect && message.session?.config?.sleep_protocol === 'sleep_standby_v1' })
              if(agentMode&&mode==='online'&&!cuaDirect)agentEntry.connected()
              if (!cuaDirect) try { audio.connectedChime() } catch { /* A notification must not break voice. */ }
            }
          }
          if (cuaDirect && !cuaVoiceBroadcast) {
            if (message.type === 'output_audio_buffer.clear') {
              clearCuaSpeech()
              send({ type: 'output_audio_buffer.cleared', response_id: message.response_id, generation: message.generation,
                played_samples: 0, audio_stop_protocol: AUDIO_STOP_PROTOCOL, selected_stop_sample: null, stop_reason: 'immediate_fallback' })
              return
            }
            if (message.type === 'response.output_audio.delta' || message.type === 'response.output_audio.done') {
              return
            }
            if (message.type === 'response.output_text.delta' || message.type === 'response.output_text.done') {
              ingestCuaSpeech(message)
              if (message.type === 'response.output_text.delta' && typeof message.delta === 'string' && message.delta.trim()) {
                receive({type:'assistant.activity'})
              }
              return
            }
          }
          if (message.type === 'response.output_text.delta' && typeof message.delta === 'string' && message.delta.trim()) {
            receive({type:'assistant.activity'})
          }
          const audioMessage = typeof message.response_id === 'string'
            ? {...message,response_id:audioPrefix + message.response_id} : message
          if (audio.event(audioMessage, sendPlayback, visible => {
            if (cuaDirect && !useAvatarCuaBubble() && (visible?.type === 'response.output_text.delta' || visible?.type === 'response.output_text.done')) {
              const spoken = audio.avatarSample?.()?.text || ''
              if (spoken) cuaHud?.updateSpeech?.(spoken)
            }
            avatar?.event(visible); teaching?.observe(visible); receive(visible)
          })) return
          avatar?.event(message)
          teaching?.observe(message)
          receive(message)
        } catch (error) {
          report({ event: 'browser.message_failed', event_type: message?.type, request_id: message?.request_id,
            path: message?.path, message: String(error?.message || error), stack: error?.stack })
          if (!closed) receive({ type: 'error', code: 'voice_stream_failed' })
        }
      }
      ws.onclose = event => {
        if(!closed)agentTasks?.reset()
        resultPush.close()
        stopInteractions?.()
        stopComposer?.()
        stopBridge?.(); stopBridge = null
        report({ event: 'browser.ws_closed', code: event.code, reason: event.reason, was_clean: event.wasClean })
        rpc.close()
        release?.()
        if (!closed) receive({ type: 'error', code: event.code === 1013 ? 'capacity_exhausted' : 'voice_disconnected' })
      }
      ws.onerror = () => { report({ event: 'browser.ws_error' }); if (!closed) receive({ type: 'error', code: 'voice_connection_failed' }) }
    }
    if (ownerRelease) {
      release = releaseOwner
      queueMicrotask(()=>{if(!closed)void open().catch(error=>{
        report({event:'browser.open_failed',...diagnosticFailure(error,'configuration')})
        if(!closed)receive({type:'error',code:error.message||'voice_connection_failed'})
      })})
    } else if (navigator.locks) {
      void navigator.locks.request('dsh-duplex-voice-owner', { ifAvailable: true }, async lock => {
        if (closed) return
        if (!lock) { receive({ type: 'error', code: 'voice_tab_in_use' }); return }
        const held = new Promise(resolve => { ownerRelease = resolve; release = releaseOwner })
        // Opening may hang; ownership ends when close() releases it, not when
        // a fetch or browser permission request eventually resolves.
        void open().catch(error => { report({event:'browser.open_failed',...diagnosticFailure(error,'configuration')}); if (!closed) receive({type:'error',code:opening.signal.aborted?'voice_start_timeout':error.message||'voice_connection_failed'}) })
        await held
      }).catch(() => { if (!closed) receive({ type: 'error', code: 'voice_connection_failed' }) })
    } else queueMicrotask(() => receive({ type: 'error', code: 'voice_lock_unavailable' }))
    return connection
  }
  const connect = (mode, receive, details) => {
    try { return connectAttempt(mode,receive,details) }
    catch(error) {
      if(audioConsent.granted())try { diagnostic({event:'browser.open_failed',mode,
        ...diagnosticFailure(error,'opening')}) } catch { /* Preserve the original startup failure. */ }
      throw error
    }
  }
  const state = new DuetState({
    connect,
    changed: draw,
    notice,
    onSleep: () => {
      if (clientTraceId) hintShownConnectionId = clientTraceId
      activeMicSink = null
      if (wakePrepared) void wakeCapture.sleep()
      reportWakeEvent({ event: 'browser.interaction_sleep' })
    },
    onWoken: () => {
      const conn = state.connection
      if (!conn) return
      conn.resetRpc?.()
      activeMicSink = conn.send
      if (wakePrepared) wakeCapture.active(conn.send, { bufferedAmount: () => conn.bufferedAmount() })
      reportWakeEvent({ event: 'browser.wake_woken' })
    },
    onWakeFailed: event => {
      if (wakePrepared) void wakeCapture.cancelWake()
      reportWakeEvent({ event: 'browser.wake_failed', code: event?.code || 'wake_failed' })
    },
  })
  const ensureWakeReady = async preferences => {
    wakePreferences = preferences
    const revision = ++wakeRevision
    if (!preferences.enabled) {
      wakePrepared = false
      wakeCapture.stop()
      await state.configureWake({ enabled: false, idleSleepMs: null })
      return false
    }
    const keyword = effectiveWakeKeyword(preferences, currentNickname)
    try {
      await wakeCapture.prepare({ keyword, threshold: preferences.threshold })
      if (disposed || revision !== wakeRevision) return false
      wakePrepared = true
      await state.configureWake({ enabled: true, idleSleepMs: preferences.idleMs })
      if (state.mode === 'online' && state.ready) {
        if (state.sleeping && !state.waking) await wakeCapture.sleep()
        else if (!state.sleeping && activeMicSink) wakeCapture.active(activeMicSink, { bufferedAmount: () => state.connection?.bufferedAmount?.() ?? 0 })
      }
      return true
    } catch (error) {
      if (disposed || revision !== wakeRevision) return false
      wakePrepared = false
      if (error?.message === 'wake_worker_http_error' && error?.wakeDetails?.status === 404) {
        notice('唤醒组件未找到（可能刚更新插件），请重启 DSH 后重试；当前交互模式仍可正常使用。')
      } else if (error?.message !== 'wake_model_not_downloaded') {
        notice('唤醒模型加载失败，交互模式仍可正常使用。请在设置中重试。')
      }
      reportWakeEvent({ event: 'browser.wake_failed', ...(error?.wakeDetails || {}), code: wakeFailureCode(error), ...(error?.name ? { name: error.name } : {}) })
      await state.configureWake({ enabled: false, idleSleepMs: null })
      return false
    }
  }
  const configureWake = async preferences => {
    wakePreferences = preferences
    if (preferences.enabled) { wakePromo?.dismiss('enabled'); syncWakeDot() }
    if (!preferences.enabled) {
      await ensureWakeReady(preferences)
      return
    }
    // Lazy WASM loading: do not spin up a 128 MiB worker while voice is off.
    if (state.mode !== 'online') return
    await ensureWakeReady(preferences)
  }
  const stopWakePreferences = subscribeWakePreferences(preferences => void configureWake(preferences))
  const stopCuaPreferences = subscribeCuaPreferences(preferences => {
    applyCuaVoiceBroadcast(preferences.voiceBroadcast === true)
  })
  const nicknameChannel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('dsh-duet.nickname.v1') : null
  if (nicknameChannel) {
    nicknameChannel.onmessage = event => {
      if (typeof event.data?.nickname === 'string' || event.data?.nickname === null) {
        currentNickname = event.data.nickname || null
        if (state.mode === 'online' && wakePreferences.enabled) void ensureWakeReady(wakePreferences)
      }
    }
  }
  const requestWake = () => {
    if (state.mode !== 'online' || !state.sleeping || state.waking) return
    wakeCapture.manualWake()
    void state.wake({ reason: 'manual_wake' })
  }
  const pageHide = () => {
    state.connection?.report({event:'browser.pagehide',reason:'page_unload'})
    void state.setMode('off', {reason:'page_unload'})
  }
  window.addEventListener('pagehide', pageHide)
  const mount = () => {
    const entry = document.getElementById('dsh-duet-entry')
    if (!entry || document.getElementById('dsh-duet-controls')) return
    controls = document.createElement('div')
    controls.id = 'dsh-duet-controls'
    controls.style.cssText = 'display:flex;gap:4px;position:relative;padding:6px 8px;align-items:center;margin:4px 8px;max-width:100%'
    const style = document.createElement('style')
    style.textContent = '@keyframes duet-connecting-snake{from{stroke-dashoffset:0}to{stroke-dashoffset:-100}} #dsh-duet-controls [data-connecting-ring]{position:absolute;inset:0;pointer-events:none} #dsh-duet-controls [data-connecting-ring] svg{display:block;width:100%;height:100%;overflow:visible} #dsh-duet-controls [data-connecting-ring] rect{fill:none;stroke:#ed9b35;stroke-width:2;stroke-linecap:round;stroke-dasharray:28 72;animation:duet-connecting-snake 1.6s linear infinite!important} #dsh-duet-controls [data-connecting-ring][hidden]{display:none}'
    controls.append(style)
    const parent = entry.parentElement
    parent.insertBefore(controls, entry)
    entry.style.cssText = 'font-family:Inter,"PingFang SC",sans-serif;font-size:28px;font-weight:700;letter-spacing:-1.1px;line-height:1.1;color:inherit;margin-right:auto;padding:4px;cursor:default;user-select:none'
    entry.textContent = 'duet'
    const dot = document.createElement('span')
    dot.textContent = '.'; dot.dataset.duetMark = ''; dot.style.color = '#ed9b35'
    entry.append(dot)
    controls.append(entry)
    const avatarButton=document.createElement('button')
    avatarButton.type='button';avatarButton.dataset.duetAvatarToggle=''
    avatarButton.style.cssText='position:relative;flex-shrink:0;border:0;border-radius:6px;background:transparent;cursor:pointer;padding:5px;display:flex'
    avatarButton.innerHTML='<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="9" r="3"/><path d="M5.6 18.2a6.7 6.7 0 0 1 12.8 0"/></svg>'
    avatarButton.onclick=()=>avatar?.toggle()
    controls.append(avatarButton)
    // Heroicons 24/outline (MIT); all controls share the same optical box/stroke.
    for (const [kind, path] of [
      ['mic', '<path d="M7.5 3.75 3 8.25m0 0 4.5 4.5M3 8.25h18m-4.5 3L21 15.75m0 0-4.5 4.5M21 15.75H3"/>'],
      ['speaker', '<path d="M19.114 5.636a9 9 0 0 1 0 12.728M16.463 8.288a5.25 5.25 0 0 1 0 7.424M6.75 8.25l4.72-4.72a.75.75 0 0 1 1.28.53v15.88a.75.75 0 0 1-1.28.53l-4.72-4.72H4.51c-.88 0-1.704-.507-1.938-1.354A9.009 9.009 0 0 1 2.25 12c0-.83.112-1.633.322-2.396C2.806 8.756 3.63 8.25 4.51 8.25H6.75Z"/>'],
      ['cua', '<path d="M9 17.25v1.007a3 3 0 0 1-.879 2.122L7.5 21h9l-.621-.621A3 3 0 0 1 15 18.257V17.25m6-12V15a2.25 2.25 0 0 1-2.25 2.25H5.25A2.25 2.25 0 0 1 3 15V5.25m18 0A2.25 2.25 0 0 0 18.75 3H5.25A2.25 2.25 0 0 0 3 5.25m18 0V12a2.25 2.25 0 0 1-2.25 2.25H5.25A2.25 2.25 0 0 1 3 12V5.25"/>'],
    ]) {
      const button = document.createElement('button')
      button.type = 'button'
      button.dataset.voice = kind
      button.style.cssText = 'position:relative;border:0;border-radius:6px;background:transparent;cursor:pointer;padding:5px;display:flex'
      button.innerHTML = `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`
      const ring = document.createElement('span')
      ring.dataset.connectingRing = ''; ring.hidden = true; ring.setAttribute('aria-hidden', 'true')
      // The rectangle stays fixed; only the short stroke advances around its
      // perimeter. Outer radius 6 matches the original button, not a circle.
      ring.innerHTML = '<svg viewBox="0 0 30 30" preserveAspectRatio="none" aria-hidden="true"><rect x="1" y="1" width="28" height="28" rx="5" pathLength="100"/></svg>'
      button.append(ring)
      if (kind === 'mic') {
        const sleeping = document.createElement('span')
        sleeping.dataset.wakeSleep = ''; sleeping.hidden = true
        sleeping.setAttribute('aria-hidden','true')
        sleeping.textContent = 'ᶻᶻᶻ'
        sleeping.style.cssText = 'position:absolute;right:-5px;top:-7px;font:bold 15px Georgia,serif;color:#678fa8;pointer-events:none;letter-spacing:-1px'
        button.append(sleeping)
      }
      const changeMode = origin => {
        if (tutorial?.active) { notice('请先结束教学，再切换模式。'); return }
        const requestedMode = kind === 'mic' ? 'online' : kind === 'cua' ? 'cua' : 'tts_only'
        const checkWorkspace = () => {
          if (state.mode === requestedMode) return true // Closing is always allowed.
          return true
        }
        if (!checkWorkspace()) return
        const activate = () => {
          if (disposed || tutorial?.active) return
          if (!checkWorkspace()) return
          // Unlock playback inside user activation, before any network await.
          const enabling = state.mode !== requestedMode
          if (enabling) { unlockPanel?.remove();unlockPanel=null;void audio.prepare().catch(() => state.fail('audio_permission_denied')) }
          const ticket = !enabling && state.ready && kind !== 'cua' ? state.connection?.feedbackTicket : null
          // Capture the ended connection, never consult the next session after await.
          void (async()=>{
            if (enabling && kind === 'cua') {
              if (cuaPreflightRunning) return
              cuaPreflightRunning = true
              let pre
              try { pre = await runCuaPreflight({ origin }) }
              finally { cuaPreflightRunning = false }
              if (disposed || !pre?.ok) {
                if (pre?.error === 'cua_readiness_unavailable') notice('暂时无法检查电脑操作环境，请稍后重试。')
                return
              }
              cuaVoiceBroadcast = pre.voiceBroadcast === true
              draw(state)
              void audio.prepare().catch(() => {})
            }
            await (kind === 'mic' ? state.toggleMic() : kind === 'cua' ? state.toggleCua() : state.toggleSpeaker())
            if(ticket && !disposed){
              wakePromo?.hide()
              connectionHint?.dismiss()
              ratingPanel?.dispose()
              ratingPanel=mountRating(controls,ticket,{origin})
            }
          })()
        }
        audioConsent.cancel()
        const mode = requestedMode
        if (state.mode !== mode) {
          // Unlock within the click, before configuration fetch loses user activation.
          void audio.prepare().catch(()=>{})
          void workMode.ready().then(ok=>{if(ok&&!disposed)audioConsent.request(activate,undefined,{origin})})
            .catch(()=>notice('暂时无法读取工作方式，请稍后重试。'))
        }
        else activate()
      }
      button.onclick=()=>changeMode('page')
      modeActions.set(kind==='mic'?'online':kind==='cua'?'cua':'tts_only',changeMode)
      controls.append(button)
    }
    const cuaTtsButton = document.createElement('button')
    cuaTtsButton.type = 'button'
    cuaTtsButton.dataset.cuaTts = ''
    cuaTtsButton.hidden = true
    cuaTtsButton.disabled = true
    cuaTtsButton.style.cssText = 'position:relative;border:0;border-radius:6px;background:transparent;cursor:pointer;padding:5px;display:none'
    cuaTtsButton.onclick = () => {
      if (state.mode !== 'cua') return
      applyCuaVoiceBroadcast(!cuaVoiceBroadcast)
    }
    controls.append(cuaTtsButton)
    const settings = document.createElement('a')
    settings.href = '/duet/'
    settings.target = '_blank'
    settings.rel = 'noopener noreferrer'
    stopSettings?.()
    stopSettings = bindSettingsLink(settings)
    settings.title = 'duet 设置'
    settings.setAttribute('aria-label', 'duet 设置')
    settings.style.cssText = 'position:relative;display:flex;color:inherit;padding:5px;border-radius:6px'
    settings.innerHTML = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.594 3.94c.09-.542.56-.94 1.11-.94h2.593c.55 0 1.02.398 1.11.94l.213 1.281c.063.374.313.686.645.87.074.04.147.083.22.127.325.196.72.257 1.075.124l1.217-.456a1.125 1.125 0 0 1 1.37.49l1.296 2.247a1.125 1.125 0 0 1-.26 1.431l-1.003.827c-.293.241-.438.613-.43.992a7.723 7.723 0 0 1 0 .255c-.008.378.137.75.43.991l1.004.827c.424.35.534.955.26 1.43l-1.298 2.247a1.125 1.125 0 0 1-1.369.491l-1.217-.456c-.355-.133-.75-.072-1.076.124a6.47 6.47 0 0 1-.22.128c-.331.183-.581.495-.644.869l-.213 1.281c-.09.543-.56.94-1.11.94h-2.594c-.55 0-1.019-.398-1.11-.94l-.213-1.281c-.062-.374-.312-.686-.644-.87a6.52 6.52 0 0 1-.22-.127c-.325-.196-.72-.257-1.076-.124l-1.217.456a1.125 1.125 0 0 1-1.369-.49l-1.297-2.247a1.125 1.125 0 0 1 .26-1.431l1.004-.827c.292-.24.437-.613.43-.991a6.932 6.932 0 0 1 0-.255c.007-.38-.138-.751-.43-.992l-1.004-.827a1.125 1.125 0 0 1-.26-1.43l1.297-2.247a1.125 1.125 0 0 1 1.37-.491l1.216.456c.356.133.751.072 1.076-.124.072-.044.146-.086.22-.128.332-.183.582-.495.644-.869l.214-1.28Z"/><path d="M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z"/></svg>'
    const wakeDot = document.createElement('span')
    wakeDot.dataset.duetWakeDot = ''
    wakeDot.setAttribute('aria-hidden', 'true')
    wakeDot.style.cssText = 'position:absolute;top:3px;right:3px;width:6px;height:6px;border-radius:50%;background:#ed9b35;pointer-events:none'
    wakeDot.hidden = !shouldShowWakePromo(wakePreferences)
    settings.append(wakeDot)
    controls.append(settings)
    stopControlsLayout?.()
    stopControlsLayout = mountControlsLayout(controls)
    connectionHint?.dispose()
    connectionHint = mountConnectionHint(controls,{onShown:hint=>{if(clientTraceId)hintShownConnectionId=clientTraceId;reportHintShown?.(hint)},onSettings:()=>settings.click()})
    draw(state)
    avatar?.syncToggle()
    syncWakeDot()
  }
  mount()
  avatar = mountAvatar({controls:()=>controls, audio, state:()=>state, notice, requestWake, getCuaTts:()=>state.mode==='cua'&&cuaVoiceBroadcast===true, requestCuaTts:enabled=>{if(state.mode==='cua')applyCuaVoiceBroadcast(enabled)}, onStateChange:value=>state.connection?.report({event:'browser.avatar_state',avatar_state:value}), onSurfaceAction:surfaces.action, onMenuAction:value=>avatarTasks?.action(value), focusedSession:()=>focusedSession(ctx), requestMode:mode=>{
    if (!['online','tts_only','cua'].includes(mode)) return
    // Native IPC cannot grant browser user activation. First-use consent and
    // audio permission remain in the owning DSH page, never bypassed by a pet.
    if (state.mode !== mode && audio.context?.state !== 'running') {
      unlockPanel?.remove()
      unlockPanel=audioUnlockPanel({
        onEnable:()=>{unlockPanel?.remove();unlockPanel=null;controls?.querySelector(`[data-voice=${mode==='online'?'mic':mode==='cua'?'cua':'speaker'}]`)?.click()},
        onCancel:()=>{unlockPanel?.remove();unlockPanel=null},
      })
      document.body.append(unlockPanel);surfaces.sync();return
    }
    modeActions.get(mode)?.('avatar')
  }})
  const stopShortcuts = bindDuetShortcuts(kind => controls?.querySelector(`[data-voice=${kind}]`)?.click())
  const observer = new MutationObserver(mount)
  observer.observe(document.body, { subtree: true, childList: true })

  const api = async (path, signal) => {
    const response = await fetch(`/duplex-control/api/${path}`, { cache: 'no-store',
      signal, headers: { 'X-Duet-Native-Interactions': '1',
        ...(path === 'sessions' ? { 'X-Duet-Catalog-Scope': 'page' } : {}) } })
    if (!response.ok) throw Object.assign(new Error('harness_unavailable'), {status:response.status})
    return response.json()
  }
  const poll = async () => {
    if (disposed || pollRunning) return
    pollRunning = true
    pollWakePending = false
    const generation = state.generation, controller = new AbortController(), startedAt = Date.now()
    pollController = controller
    const timeout = setTimeout(() => controller.abort(), 5000)
    try {
      const pushing = state.connection?.resultPush?.active === true
      const cached = localSync?.active ? localSync.snapshot : null
      const [catalog, health] = cached ? [{sessions:cached.sessions}, cached.health]
        : await Promise.all([api('sessions',controller.signal), api('health',controller.signal)])
      const headOnly = pushing || cursor === null || resultEpoch !== health.focus_epoch
      const completed = headOnly ? {results:[],current_cursor:health.result_cursor,next_cursor:health.result_cursor}
        : cached ? {results:[...localSync.results.values()].filter(j => j.completion_seq > cursor),
          next_cursor:cached.cursor,current_cursor:cached.health.result_cursor}
        : await api(`results?after=${cursor}&limit=20`,controller.signal)
      if (disposed) return
      catalog.sessions = browserSessionCatalog(ctx, catalog.sessions)
      for (const s of catalog.sessions) labels.set(s.session_id, s.label)
      const bootstrap = cursor === null || resultEpoch !== health.focus_epoch
      let composer
      const id = focusedSession(ctx)
      const scope = id ? ctx.sessions.scope(id) : undefined
      if (scope) {
        try { composer = { session_name: sessionLabel(labels.get(id), id), text: ctx.conversation.input.for(scope).state.getSnapshot().draft } } catch { /* Session input is still mounting; do not invent an empty draft. */ }
      }
      state.update({
        hidden: document.visibilityState !== 'visible',
        running: catalog.sessions.some(s => s.running),
        state: { focused_session_id: id || null, ...(composer ? { composer_state: composer } : {}), sessions: catalog.sessions.map(s => ({ session_id: s.session_id, session_name: s.label, running: s.running })) },
        results: bootstrap ? [] : completed.results.map(job => resultNotification(job, labels.get(job.session_id))),
      })
      resultEpoch = health.focus_epoch
      cursor = bootstrap ? completed.current_cursor : completed.next_cursor
      state.connection?.resultPush?.changed()
      if (pollFailures >= 3 && state.mode !== 'off') notice('会话同步已恢复。')
      pollFailureSince = null; pollFailures = 0
    } catch (error) {
      if (!disposed && generation === state.generation && state.mode !== 'off') {
        diagnostic({ event: 'browser.poll_failed', message: String(error?.message || error), stack: error?.stack })
        pollFailureSince ??= Date.now(); pollFailures++
        if ([401,403].includes(error.status) || (pollFailures >= 3 && Date.now()-pollFailureSince >= 15000)) state.fail('harness_sync_failed')
        else if (pollFailures === 3) notice('会话同步暂时中断，正在重试。')
      }
    }
    finally {
      clearTimeout(timeout); controller.abort(); pollController = null; pollRunning = false
      nextPollAt = pollWakePending ? 0 : startedAt + (state.mode !== 'off' || tutorial?.active ? 1000 : document.hidden ? 15000 : 5000)
    }
  }
  const timer = setInterval(() => { if (!localSync?.active && Date.now() >= nextPollAt) void poll(); state.tick() }, 1000)
  const wakePoll = () => { pollWakePending = true; nextPollAt = 0; localSync?.refresh(); void poll() }
  let lastVisit=null
  const observeTaskFocus=()=>{
    if(document.hidden || !document.hasFocus())return
    const id=focusedSession(ctx)
    agentTasks?.observe()
    if(id!==lastVisit){noteTaskVisit(id);lastVisit=id}
  }
  const unwatchSessions = ctx.sessions.list.subscribe?.(()=>{observeTaskFocus();wakePoll()})
  window.addEventListener('focus',observeTaskFocus)
  document.addEventListener('visibilitychange',observeTaskFocus)
  const unwatchWorkspaces = ctx.workspaces?.list?.subscribe?.(wakePoll)
  let lastView = localStorage.getItem('dsh.workspace.view.v5')
  const viewChanged = () => { queueMicrotask(() => {
    const value = localStorage.getItem('dsh.workspace.view.v5')
    if (value !== lastView) { lastView = value; wakePoll() }
  }) }
  window.addEventListener('storage', viewChanged)
  document.addEventListener('click', viewChanged)
  localSync = new LocalSync({onChange: () => { pollWakePending = true; void poll() }})
  localSync.start()
  const progress = setInterval(() => { if (state.connection) audio.progress(state.connection.send) }, 200)
  const visibility = () => { state.hidden = document.visibilityState !== 'visible'; state.tick(); void poll() }
  document.addEventListener('visibilitychange', visibility)
  void poll()
  teaching = tutorialAdapter(ctx, state, audio, async signal => {
    await audioConsent.ensure(signal)
    const deadline = Date.now() + 15000
    while (cursor === null) {
      signal.throwIfAborted()
      if (Date.now() > deadline) throw Error('会话结果同步尚未就绪，请稍后重试教学')
      await poll(); await new Promise(resolve => setTimeout(resolve, 150))
    }
  }, (context, id) => startComposerBridge(context, id, fetch, localSync))
  const mountTeaching = () => {
    if (!disposed && workModeChosen && !tutorial && controls) tutorial = mountTutorial({ controls, adapter: teaching })
  }
  void workMode.ready({passive:true}).catch(()=>{})
  avatarTasks=mountAvatarTasks({ctx,sync:localSync,avatar:()=>avatar,tutorial:()=>tutorial,settings:()=>openSettings('',{embedded:true})})
  cuaApproval=mountCuaApprovalWatcher(ctx,{
    isDuetActive:()=>state.mode==='cua'||state.mode==='online',
    activeCuaSessionId:()=>cuaActiveSessionId,
    onSync:()=>surfaces.sync(),
    onPendingChange:pending=>{
      cuaPendingApproval=pending
      if (pending) { wakePromo?.hide(); connectionHint?.dismiss() }
      if (state.mode==='cua') {
        if (pending) {
          if (useAvatarCuaBubble()) avatar?.setCuaText?.(pending.bubble)
          else cuaHud?.update({ phase: 'approval', text: pending.heading })
        } else if (cuaBubbleStep || cuaBubbleThinking) {
          const restored = formatCuaBubble(cuaBubbleStep ? { phase: 'tool', detail: cuaBubbleStep } : { phase: 'thinking', text: cuaBubbleThinking })
          if (useAvatarCuaBubble() && restored) avatar?.setCuaText?.(restored)
        }
      }
    },
  })
  wakePromo=mountWakePromo({anchor:()=>controls,onOpenSettings:()=>{syncWakeDot();openSettings('#wake-settings',{embedded:avatar?.presentation?.()?.native===true})},onDismiss:syncWakeDot})
  if(!disposed&&controls&&!tutorial?.active&&!notices.visible?.()&&shouldShowWakePromo(wakePreferences)){wakePromo.show();surfaces.sync()}
  const teachingObserver = new MutationObserver(mountTeaching)
  teachingObserver.observe(document.body, { subtree: true, childList: true })
  return () => {
    disposed = true
    wakeRevision++; stopWakePreferences(); stopCuaPreferences(); nicknameChannel?.close(); wakeCapture.dispose(); releaseOwner()
    wakePromo?.dispose()
    agentTasks?.reset()
    workMode.dispose()
    avatarTasks?.dispose();closeMenuSettings?.()
    surfaces.dispose();unlockPanel?.remove()
    avatar?.dispose()
    window.removeEventListener('pagehide', pageHide)
    pollController?.abort()
    unwatchSessions?.(); unwatchWorkspaces?.()
    window.removeEventListener('focus',observeTaskFocus)
    document.removeEventListener('visibilitychange',observeTaskFocus)
    localSync.close()
    window.removeEventListener('storage', viewChanged)
    document.removeEventListener('click', viewChanged)
    notices.dispose()
    stopShortcuts()
    observer.disconnect()
    teachingObserver.disconnect()
    tutorial?.dispose()
    audioConsent.cancel()
    ratingPanel?.dispose()
    connectionHint?.dispose()
    clearInterval(timer); clearInterval(progress)
    stopControlsLayout?.()
    stopSettings?.()
    cuaHud?.dispose()
    cuaApproval?.dispose()
    clearCuaSpeech()
    document.removeEventListener('visibilitychange', visibility)
    window.removeEventListener('error', pageError)
    window.removeEventListener('unhandledrejection', pageError)
    controls?.remove()
    void state.dispose().finally(() => audio.context?.close())
  }
}
