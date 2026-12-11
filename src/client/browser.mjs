import { DuetState, PLUGIN_VERSION } from '../shared/state.mjs?v=0.4.1'
import { DuetAudio, AUDIO_STOP_PROTOCOL } from './audio.mjs?v=0.4.1'
import { HarnessRPCExecutor, rpcNavigationSession } from './rpc.mjs?v=0.4.1'
import { composerAccess, observeComposer, focusedSession, openLocalSession } from './composer.mjs?v=0.4.1'
import { startComposerBridge } from './composer-bridge.mjs?v=0.4.1'
import { mountTutorial } from './tutorial.mjs?v=0.4.1'
import { mountAvatarTasks } from './avatar-tasks.mjs'
import { tutorialAdapter } from './tutorial-adapter.mjs?v=0.4.1'
import { mountRating } from './feedback.mjs?v=0.4.1'
import { createAudioUploadConsent } from './consent.mjs?v=0.4.1'
import { bindDuetShortcuts } from './shortcuts.mjs?v=0.4.1'
import { nativeInteractions } from './interactions.mjs?v=0.4.1'
import { mountConnectionHint } from './connection-hint.mjs?v=0.4.1'
import { mountControlsLayout } from './controls-layout.mjs?v=0.4.1'
import { mountNotice } from './notice.mjs?v=0.4.1'
import { browserSessionCatalog, sessionCreationPayload } from './workspaces.mjs?v=0.4.1'
import { workModeOnboarding } from './work-mode.mjs'
import { agentEntryNavigation } from './agent-entry.mjs'
import { workModeIssue, noteTaskVisit } from '../shared/work-mode.mjs'
import { voiceSocketUrl, bindSettingsLink } from './transport.mjs?v=0.4.1'
import { identityFetch, identityVoiceProtocols } from './identity.mjs?v=0.4.1'
import { sessionLabel } from '../shared/catalog.mjs?v=0.4.1'
import { resultNotification } from '../shared/result-notification.mjs?v=0.4.1'
import { HarnessSync } from './harness-sync.mjs?v=0.4.1'
import { LocalSync } from './local-sync.mjs?v=0.4.1'
import { diagnosticPayload, diagnosticFailure, browserOperatingSystem, dshHostKind } from '../shared/diagnostics.mjs?v=0.4.1'
import { mountAvatar } from './avatar.mjs'
import { mountAvatarSurfaces } from './avatar-surfaces.mjs'
import { audioUnlockPanel } from '../shared/avatar-ui.mjs'
import { LocalWakeEngine } from './wake-engine.mjs'
import { WakeCapture } from './wake-capture.mjs'
import { mountWakePromo, shouldShowWakePromo } from './wake-promo.mjs'
import { readWakePreferences, subscribeWakePreferences, effectiveWakeKeyword } from '../shared/wake-preferences.mjs'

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
  let tutorial, teaching, ratingPanel, connectionHint, wakePromo, stopControlsLayout, stopSettings, avatar
  const syncWakeDot = () => {
    const dot = controls?.querySelector('[data-duet-wake-dot]')
    if (dot) dot.hidden = !shouldShowWakePromo(wakePreferences)
  }
  const openSettings = (hash = '', { embedded = false } = {}) => {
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
    if (upgrade) { ratingPanel?.dispose(); ratingPanel = null }
    notices.show(text, { upgrade, ...details })
  }
  const draw = state => {
    if (state.mode !== 'online') { wakeCapture.stop(); activeMicSink = null }
    if (state.mode === 'off') { audio.stop(); releaseOwner() }
    if (pollGeneration !== state.generation) {
      pollGeneration = state.generation; nextPollAt = 0; pollFailureSince = null; pollFailures = 0
    }
    if (!controls) return
    for (const [kind, active] of [['mic', state.mode === 'online'], ['speaker', state.mode === 'tts_only']]) {
      const button = controls.querySelector(`[data-voice=${kind}]`)
      button.setAttribute('aria-pressed', String(active))
      button.setAttribute('aria-label', `${active ? '关闭' : '打开'}${kind === 'mic' ? '交互模式' : '播报模式'}`)
      button.title = button.getAttribute('aria-label')
      const pending = active && !state.ready
      button.style.background = active && !pending ? '#dcefff' : 'transparent'
      button.style.color = active && !pending ? '#185a89' : 'currentColor'
      button.dataset.pending = String(pending)
      button.setAttribute('aria-busy', String(pending))
      button.querySelector('[data-connecting-ring]').hidden = !pending
      if (pending) button.title = `正在开启${kind === 'mic' ? '交互模式' : '播报模式'}`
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
      teaching: Boolean(tutorial?.active), guidance:connectionGuidance,
      workMode:connectionWorkMode, connectionId:clientTraceId })
  }
  const connectAttempt = (mode, receive) => {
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
    let ws, closed = false, release, ready = false, stopComposer, stopBridge, agentMode = false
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
      get ordinaryOnlineResults() { return agentMode && mode === 'online' },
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
      const issue = workModeIssue(configuration)
      if(issue){void workMode.show();throw Error(issue)}
      agentMode = configuration.work_mode === 'agent'
      autoSwitchSession = configuration.agent_options?.auto_switch_session !== false
      if(closed)return
      connectionWorkMode=agentMode?'agent':'direct'
      if (mode === 'online') await ensureWakeReady(wakePreferences)
      if (closed) return
      if (mode === 'online' && !agentMode) stopBridge = startComposerBridge(ctx, connectionTraceId, fetch, localSync,
        (text,id)=>avatar?.inputWritten(text,id))
      const flacSupported = Boolean(await DuetAudio.probeFlacDecodeSupport?.())
      if (closed) return
      ws = new WebSocket(voiceSocketUrl({ mode, plugin_version: PLUGIN_VERSION, client_os: clientOs, host_kind: hostKind, client_trace_id: connectionTraceId, page_id: pageId }), identityVoiceProtocols())
      ws.binaryType = 'arraybuffer'
      ws.onopen = () => {
        send({
          type: 'session.update',
          client: {
            audio_stop_protocol: AUDIO_STOP_PROTOCOL,
            audio_text_protocol: 'audio_text_delta_v1',
            ...(flacSupported && DuetAudio.FLAC_PROTOCOL ? { audio_output_protocol: DuetAudio.FLAC_PROTOCOL } : {}),
            ...(mode === 'online' ? { sleep_protocol: 'sleep_standby_v1' } : {}),
          },
          ...(mode === 'online' ? { session: { idle_sleep_ms: state.wakeEnabled ? state.idleSleepMs : null } } : {}),
        })
        if (mode === 'online' && !agentMode) stopComposer = observeComposer(ctx, composer, send)
      }
      ws.onmessage = async event => {
        if (closed) return
        if (event.data instanceof ArrayBuffer || ArrayBuffer.isView(event.data)) {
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
                if (state.mode === 'online') {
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
              receive({ type: 'ready', sleepSupported: message.session?.config?.sleep_protocol === 'sleep_standby_v1' })
              if(agentMode&&mode==='online')agentEntry.connected()
              try { audio.connectedChime() } catch { /* A notification must not break voice. */ }
            }
          }
          if (message.type === 'response.output_text.delta' && typeof message.delta === 'string' && message.delta.trim()) {
            receive({type:'assistant.activity'})
          }
          const audioMessage = typeof message.response_id === 'string'
            ? {...message,response_id:audioPrefix + message.response_id} : message
          if (audio.event(audioMessage, sendPlayback, visible => {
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
  const connect = (mode, receive) => {
    try { return connectAttempt(mode,receive) }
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
      if (error?.message !== 'wake_model_not_downloaded') {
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
    for (const [kind, path] of [['mic', '<path d="M7.5 3.75 3 8.25m0 0 4.5 4.5M3 8.25h18m-4.5 3L21 15.75m0 0-4.5 4.5M21 15.75H3"/>'], ['speaker', '<path d="M19.114 5.636a9 9 0 0 1 0 12.728M16.463 8.288a5.25 5.25 0 0 1 0 7.424M6.75 8.25l4.72-4.72a.75.75 0 0 1 1.28.53v15.88a.75.75 0 0 1-1.28.53l-4.72-4.72H4.51c-.88 0-1.704-.507-1.938-1.354A9.009 9.009 0 0 1 2.25 12c0-.83.112-1.633.322-2.396C2.806 8.756 3.63 8.25 4.51 8.25H6.75Z"/>']]) {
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
        const requestedMode = kind === 'mic' ? 'online' : 'tts_only'
        const checkWorkspace = () => {
          if (state.mode === requestedMode) return true // Closing is always allowed.
          return true
        }
        if (!checkWorkspace()) return
        const activate = () => {
          if (disposed || tutorial?.active) return
          if (!checkWorkspace()) return
          // Unlock playback inside user activation, before any network await.
          const enabling = kind === 'mic' ? state.mode !== 'online' : state.mode !== 'tts_only'
          if (enabling) { unlockPanel?.remove();unlockPanel=null;void audio.prepare().catch(() => state.fail('audio_permission_denied')) }
          const ticket = !enabling && state.ready ? state.connection?.feedbackTicket : null
          // Capture the ended connection, never consult the next session after await.
          void (async()=>{
            await (kind === 'mic' ? state.toggleMic() : state.toggleSpeaker())
            if(ticket && !disposed){ratingPanel?.dispose();ratingPanel=mountRating(controls,ticket,{origin})}
          })()
        }
        audioConsent.cancel()
        const mode = kind === 'mic' ? 'online' : 'tts_only'
        if (state.mode !== mode) {
          // Unlock within the click, before configuration fetch loses user activation.
          void audio.prepare().catch(()=>{})
          void workMode.ready().then(ok=>{if(ok&&!disposed)audioConsent.request(activate,undefined,{origin})})
            .catch(()=>notice('暂时无法读取工作方式，请稍后重试。'))
        }
        else activate()
      }
      button.onclick=()=>changeMode('page')
      modeActions.set(kind==='mic'?'online':'tts_only',changeMode)
      controls.append(button)
    }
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
  avatar = mountAvatar({controls:()=>controls, audio, state:()=>state, notice, requestWake, onStateChange:value=>state.connection?.report({event:'browser.avatar_state',avatar_state:value}), onSurfaceAction:surfaces.action, onMenuAction:value=>avatarTasks?.action(value), focusedSession:()=>focusedSession(ctx), requestMode:mode=>{
    if (!['online','tts_only'].includes(mode)) return
    // Native IPC cannot grant browser user activation. First-use consent and
    // audio permission remain in the owning DSH page, never bypassed by a pet.
    if (state.mode !== mode && audio.context?.state !== 'running') {
      unlockPanel?.remove()
      unlockPanel=audioUnlockPanel({
        onEnable:()=>{unlockPanel?.remove();unlockPanel=null;controls?.querySelector(`[data-voice=${mode==='online'?'mic':'speaker'}]`)?.click()},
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
  wakePromo=mountWakePromo({anchor:()=>controls,onOpenSettings:()=>{syncWakeDot();openSettings('#wake-settings',{embedded:avatar?.presentation?.()?.native===true})},onDismiss:syncWakeDot})
  if(!disposed&&controls&&!tutorial?.active&&shouldShowWakePromo(wakePreferences)){wakePromo.show();surfaces.sync()}
  const teachingObserver = new MutationObserver(mountTeaching)
  teachingObserver.observe(document.body, { subtree: true, childList: true })
  return () => {
    disposed = true
    wakeRevision++; stopWakePreferences(); nicknameChannel?.close(); wakeCapture.dispose(); releaseOwner()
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
    document.removeEventListener('visibilitychange', visibility)
    window.removeEventListener('error', pageError)
    window.removeEventListener('unhandledrejection', pageError)
    controls?.remove()
    void state.dispose().finally(() => audio.context?.close())
  }
}
