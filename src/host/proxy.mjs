import { requestRejection } from './auth.mjs'
/** Same-origin voice relay; endpoint and compatibility policy belong to the DSH host. */
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import { DuetTrace } from './trace.mjs'
import { ConnectionDiagnostics, acquireHostDiagnostics } from './diagnostics.mjs'
import { DIAGNOSTICS_PROTOCOL, diagnosticPayload, diagnosticFailure, isConnectionFailure } from '../shared/diagnostics.mjs'
import { PLUGIN_VERSION } from '../shared/state.mjs'
import { duetEnv } from './environment.mjs'
import { EndpointDiscovery, connectEndpoint } from './endpoint-discovery.mjs'
import {sessionMetadata} from './session-metadata.mjs'
import {VOICE_PROTOCOL} from '../shared/identity.mjs'
import { broadcastText } from '../shared/result-notification.mjs'
import { sessionLabel } from '../shared/catalog.mjs'
import { normalizeNickname } from '../shared/nickname.mjs'
import { AgentConnection, AGENT_PROTOCOL, overviewDelta } from './agent-connection.mjs'
import { AgentTraceSender } from './agent-trace.mjs'
import { workModeIssue } from '../shared/work-mode.mjs'
import { DEFAULT_DUET_URL, publicServiceAuthorization } from './service-defaults.mjs'
export { DEFAULT_DUET_URL } from './service-defaults.mjs'
const require = createRequire(import.meta.url)

export function compatibleVersion(version, min = '0.1.0', maxExclusive = '0.6.0') {
  const parse = v => /^\d+\.\d+\.\d+$/.test(v || '') ? v.split('.').map(Number) : null
  const compare = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
  const v = parse(version), low = parse(min), high = parse(maxExclusive)
  return Boolean(v && low && high && compare(v, low) >= 0 && compare(v, high) < 0)
}

export function duetConfig(env = process.env) {
  const endpoints = {
    online: duetEnv('ONLINE_URL', env) || duetEnv('URL', env) || DEFAULT_DUET_URL,
    tts_only: duetEnv('TTS_ONLY_URL', env) || duetEnv('URL', env) || DEFAULT_DUET_URL,
  }
  return {
    min_version: duetEnv('MIN_VERSION', env) || '0.1.0',
    max_version_exclusive: duetEnv('MAX_VERSION_EXCLUSIVE', env) || '0.6.0',
    control_transport: duetEnv('CONTROL_TRANSPORT', env) || 'client_rpc_v1',
    authorization: publicServiceAuthorization(endpoints),
    endpoints,
  }
}

export function externalWithState(message, _state) {
  if (message.type !== 'external_message' || typeof message.text !== 'string') throw new Error('invalid_external_message')
  // Keep authoritative result metadata separate from result text and UI state.
  const text = broadcastText(message.text)
  const source = message.source
  if (source !== undefined) {
    const limits = { session_id: 256, session_name: 512, job_id: 256, status: 16 }
    if (!source || typeof source !== 'object' || Array.isArray(source) ||
        Object.keys(source).length !== 4 || Object.entries(limits).some(([key, limit]) =>
          typeof source[key] !== 'string' || !source[key].trim() || source[key].length > limit || source[key].includes('\0')) ||
        !['completed', 'failed'].includes(source.status)) throw new Error('invalid_external_message_source')
  }
  return { type: 'external_message', message_id: message.message_id, text,
    ...(source === undefined ? {} : { source: { ...source, session_name: sessionLabel(source.session_name, source.session_id) } }) }
}

export function registerDuetProxy(ctx, config = duetConfig(), feedback = null, canUseVoice = () => true, discovery = new EndpointDiscovery(() => config)) {
  if (!['http', 'client_rpc_v1'].includes(config.control_transport || 'http')) throw new Error('invalid_harness_transport')
  if (!compatibleVersion(config.min_version, config.min_version, config.max_version_exclusive)) throw new Error('invalid_plugin_version_policy')
  for (const target of Object.values(config.endpoints)) {
    const url = new URL(target)
    if (!['ws:', 'wss:'].includes(url.protocol) || url.username || url.password || url.hash) throw new Error('invalid_voice_endpoint')
  }
  const { WebSocket, WebSocketServer } = require('ws')
  const server = new WebSocketServer({ noServer: true, maxPayload: 2_100_000,
    handleProtocols: protocols => protocols.has(VOICE_PROTOCOL) ? VOICE_PROTOCOL : false })
  const connections = new Map()
  const {reporters, outbox:diagnosticOutbox, release:releaseDiagnostics} =
    acquireHostDiagnostics(ctx.webServer, config.diagnosticOptions)
  const reporterFor = (metadata, user, connected = false) => {
    const existing = reporters.get(metadata.client_trace_id)
    if (existing) {
      if (existing.page_id === metadata.page_id) {
        if (existing.user === user) return existing
        // Same page, owner-authenticated WS upgrade lacked Cookie (e.g. reverse proxy / SameSite=Strict):
        // reuse the existing reporter while preserving its verified HTTP user for late keepalive reports.
        if (connected && (!user || !existing.user)) {
          if (!existing.user && user) existing.user = user
          return existing
        }
      }
      if (!connected) return null
      // Never block voice admission or poison an unrelated reporter on trace ID collision.
      const detached = new ConnectionDiagnostics({client_trace_id:metadata.client_trace_id,
        page_id:metadata.page_id, plugin_version:metadata.version, host_version:PLUGIN_VERSION,
        client_os:metadata.client_os, host_os:metadata.host_os, host_kind:metadata.host_kind,
        dsh_version:metadata.dsh_version, mode:metadata.mode},diagnosticOutbox.fetcher,diagnosticOutbox)
      detached.arm(config,config.endpoints[metadata.mode])
      return {diagnostics:detached,page_id:metadata.page_id,user,detached:true}
    }
    if (reporters.size >= 128 && !connected) return null
    const diagnostics = new ConnectionDiagnostics({client_trace_id:metadata.client_trace_id,
      page_id:metadata.page_id, plugin_version:metadata.version, host_version:PLUGIN_VERSION,
      client_os:metadata.client_os, host_os:metadata.host_os, host_kind:metadata.host_kind,
      dsh_version:metadata.dsh_version, mode:metadata.mode},diagnosticOutbox.fetcher,diagnosticOutbox)
    diagnostics.arm(config,config.endpoints[metadata.mode])
    const entry = {diagnostics,page_id:metadata.page_id,user}
    reporters.set(metadata.client_trace_id,entry)
    const timer=setTimeout(()=>{if(reporters.get(metadata.client_trace_id)===entry && !entry.connected)reporters.delete(metadata.client_trace_id)},120000)
    timer.unref()
    return entry
  }
  const stop = ctx.webServer.registerUpgrade({
    path: '/duplex-control/voice/ws',
    handler(req, socket, head, peer) {
      const rejection = requestRejection(ctx, req, peer)
      if (rejection) { socket.end(`HTTP/1.1 ${rejection} Forbidden\r\nConnection: close\r\n\r\n`); return }
      // No browser-selected target URLs and no cross-origin drive-by microphone sessions.
      const origin = req.headers.origin
      let sameOrigin = !origin
      try { if (origin) sameOrigin = new URL(origin).host === req.headers.host } catch { sameOrigin = false }
      if (!sameOrigin) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
        return
      }
      server.handleUpgrade(req, socket, head, front => {
        front.on('error', () => {})
        const params = new URL(req.url, 'http://localhost').searchParams
        const trace = new DuetTrace({ mode: params.get('mode'), plugin_version: params.get('plugin_version'),
          host_plugin_version: PLUGIN_VERSION, page_id: (params.get('page_id') || '').slice(0, 64),
          client_trace_id: (params.get('client_trace_id') || '').slice(0, 64),
          backend_origin: new URL(config.endpoints[params.get('mode')] || config.endpoints.online).origin,
          control_transport: config.control_transport }, { ...config.traceOptions, secrets: [config.authorization] })
        front.once('close', (code, reason) => {
          trace.event('browser.closed', { code, reason: reason.toString() })
          const timer = setTimeout(() => { void trace.close() }, 1500); timer.unref()
        })
        let back, feedbackTicket = null, connectionRoute, selectedConfig, diagnostics
        let chosenVoice = 'default'
        const policy = config.workPolicy?.()
        const agentMode = (policy?.work_mode ?? config.workMode?.()) === 'agent'
        let agentConnection
        let voiceChallengeStarted = false
        const opening = new AbortController()
        front.once('close', () => feedback?.close(feedbackTicket))
        let state = null
        let initialized = false
        let terminal = false
        let sleeping = false
        let sleepProtocol = false
        const mode = params.get('mode')
        const cuaDirect = mode === 'online' && params.get('cua_direct') === '1'
        let cuaTts = cuaDirect && params.get('cua_tts') === '1'
        let cuaBroadcastSeq = 0
        const useAgentProtocol = agentMode || cuaDirect
        let cuaSession = null, cuaStop = null, cuaReady = false, cuaOverview = null, cuaTraceSender = null
        const sendCuaFrame = frame => {
          trace.event('cua.local', frame)
          if (!terminal && front.readyState === WebSocket.OPEN) {
            front.send(JSON.stringify({ type: 'duet.local.cua', ...frame }))
          }
        }
        const closeCua = () => {
          if (cuaReady) cuaSession?.traceEvent?.('voice.close', { mode: 'cua_direct', session_id: cuaSession?.sessionId })
          cuaTraceSender?.close(); cuaTraceSender = null
          cuaStop?.(); cuaStop = null
          cuaSession?.close(); cuaSession = null
          cuaReady = false; cuaOverview = null
        }
        const fail = (code, phase = 'opening') => {
          if (terminal) return
          terminal = true
          opening.abort()
          trace.event('proxy.failed', { code })
          diagnostics?.add({event:'proxy.failed',...diagnosticFailure(code,phase)})
          if (front.readyState === WebSocket.OPEN) front.send(JSON.stringify({ type: 'error', error: { code } }))
          front.close(code === 'capacity_exhausted' ? 1013 : 1008)
          back?.close()
          agentConnection?.close()
          closeCua()
        }
        let anonymousUserId
        try{anonymousUserId=feedback?.user(req)}catch{ /* Identity is optional, not admission. */ }
        const clientMetadata={...sessionMetadata(params,['online','tts_only'].includes(mode)?mode:'online',anonymousUserId),work_mode:useAgentProtocol?'agent':'direct',
          ...(useAgentProtocol?{agent_trace_protocol:'duet_trace_v1'}:{}),
          work_protocol:useAgentProtocol?'duet_agent_v1':'harness_direct_v1'}
        const reporter = reporterFor(clientMetadata,anonymousUserId,true)
        if (!reporter) { fail('voice_diagnostics_busy'); return }
        reporter.connected = true
        diagnostics = reporter.diagnostics
        // Allow keepalive HTTP diagnostics to arrive after the browser socket closed.
        front.once('close', () => { const timer=setTimeout(()=>{
          if (reporters.get(clientMetadata.client_trace_id) === reporter) reporters.delete(clientMetadata.client_trace_id)
        },30000); timer.unref() })
        trace.event('session.metadata',clientMetadata)
        if (!compatibleVersion(params.get('plugin_version'), config.min_version, config.max_version_exclusive)) { fail('plugin_upgrade_required'); return }
        if (!['online', 'tts_only'].includes(mode)) { fail('invalid_voice_mode'); return }
        if (cuaDirect && policy?.work_mode_policy === 'direct_only') { fail('agent_mode_disabled'); return }
        if(policy && !cuaDirect) {
          const issue=workModeIssue(policy)
          if(issue){fail(issue);return}
        }
        if (!canUseVoice()) { fail('workspace_required'); return }
        connections.set(front, { mode, ready: false, trace })
        front.on('close', () => connections.delete(front))
        const target = config.endpoints[mode]
        if (!target) { fail('voice_mode_unavailable'); return }
        const clientRPC = !useAgentProtocol && mode === 'online' && config.control_transport === 'client_rpc_v1'
        const rpcRequests = new Map()
        const pending = []
        const startup = setTimeout(() => fail('voice_start_timeout'), 20000)
        let hintReporting=false,hintReported=false
        let firstInput = false
        let resultPushConnection = null
        const sendUpstream = (data, binary) => {
          if (!binary) {
            const message = JSON.parse(data.toString())
            if (message.type === 'session.update') data = JSON.stringify({...message,
              session: {...message.session, ...(chosenVoice!=='default'?{voice_id:chosenVoice}:{})},
              client: {...message.client, connection_route: connectionRoute,
                ...(chosenVoice!=='default'?{voice_possession_protocol:'voice_possession_v1'}:{})}})
          }
          trace.frame('upstream.send', data, binary)
          back.send(data, {binary})
        }
        const forward = (data, binary = false) => {
          if (back?.readyState === WebSocket.OPEN) sendUpstream(data, binary)
          else if (pending.length < 8) pending.push([data, binary])
          else fail('voice_not_ready')
        }
        front.on('message', (raw, binary) => {
          if (terminal) return
          trace.frame('browser.receive', raw, binary)
          try {
            if (binary) {
              if (mode !== 'online' || !initialized) throw new Error('input_audio_disabled')
              if (sleeping) return
              forward(raw, true)
              if (!firstInput) { firstInput=true; diagnostics.add({event:'proxy.first_input_audio',bytes:raw.length}) }
              return
            }
            const message = JSON.parse(raw.toString())
            if (message.type === 'client.diagnostic') { diagnostics.add(message); return }
            if (message.type === 'client.connection_hint') {
              if(hintReporting&&!hintReported&&mode==='online'&&connections.get(front)?.ready){
                hintReported=true
                forward(JSON.stringify({type:'client.connection_hint',connection_hint:connectionRoute.connection_hint}))
              }
              return
            }
            if (message.type === 'harness.state') {
              if (!message.state || typeof message.state !== 'object' || JSON.stringify(message.state).length > 100_000) throw new Error('invalid_harness_state')
              state = message.state
              // Keep state available to host diagnostics, separate from speech.
              // State-only updates never invoke a model or become a notification.
              return
            }
            if (message.type === 'session.update') {
              if (initialized) throw new Error('voice_mode_requires_reconnect')
              initialized = true
              let nickname = null
              try { nickname = normalizeNickname(config.nickname?.()) } catch { /* Default identity. */ }
              sleepProtocol = mode === 'online' && message.client?.sleep_protocol === 'sleep_standby_v1'
              let idleSleepMs
              if (sleepProtocol && message.session && Object.hasOwn(message.session, 'idle_sleep_ms')) {
                const candidate = message.session.idle_sleep_ms
                if (candidate !== null && (!Number.isInteger(candidate) || candidate < 10_000 || candidate > 180_000)) {
                  throw new Error('invalid_idle_sleep_ms')
                }
                idleSleepMs = candidate
              }
              const update = { type: 'session.update',
                client: {...clientMetadata, diagnostics_protocol:DIAGNOSTICS_PROTOCOL,
                  ...(sleepProtocol ? { sleep_protocol: 'sleep_standby_v1' } : {}),
                  ...(message.client?.audio_text_protocol === 'audio_text_delta_v1'
                    ? {audio_text_protocol:'audio_text_delta_v1'} : {}),
                  ...(message.client?.audio_stop_protocol === 'audio_stop_candidates_v1'
                    ? {audio_stop_protocol:'audio_stop_candidates_v1'} : {}),
                  ...(message.client?.audio_output_protocol === 'audio_flac_binary_v1'
                    ? {audio_output_protocol:'audio_flac_binary_v1'} : {})},
                session: {
                type: 'realtime', preset_id: 'server_default',
                duet_nickname: nickname,
                io_mode:mode === 'tts_only'?'external_only':'online',
                ...(sleepProtocol && idleSleepMs !== undefined ? { idle_sleep_ms: idleSleepMs } : {}),
                ...(useAgentProtocol?{work_mode:'agent',work_protocol:'duet_agent_v1'}:{}),
                ...(clientRPC ? { harness: { transport: 'client_rpc_v1' } } : {}),
                audio: { input: { format: { type: 'audio/pcm', rate: 16000 } } },
                debug: { enabled: false, slot_grid: false },
              } }
              if (cuaDirect) {
                const service = config.agentService?.()
                if (!service?.openCuaDirect) { fail('duet_agent_unavailable', 'agent_prepare'); return }
                const workspaceId = policy?.agent_options?.workspace_id ?? message.workspace_id ?? ctx.workspaceRegistry?.list?.()[0]?.id
                const refreshCuaState = () => {
                  if (!cuaReady || !cuaSession || !cuaOverview || terminal) return
                  const next = structuredClone(cuaSession.overview())
                  const delta = overviewDelta(cuaOverview, next)
                  if (Object.keys(delta.set).length || delta.unset.length) {
                    forward(JSON.stringify({ type: 'duet.agent.state', protocol: AGENT_PROTOCOL, delta }))
                  }
                  cuaOverview = next
                }
                void service.openCuaDirect(workspaceId, policy?.agent_options).then(session => {
                  if (terminal || front.readyState !== WebSocket.OPEN) { session.close(); return }
                  cuaSession = session
                  cuaOverview = structuredClone(session.overview())
                  if (session.trace) {
                    cuaTraceSender = new AgentTraceSender(session.trace, msg => forward(JSON.stringify(msg)), {
                      target: () => new URL(target).origin,
                      canSend: () => !terminal && back?.readyState === WebSocket.OPEN && back.bufferedAmount < 16 * 1024 && pending.length === 0,
                    })
                  }
                  cuaStop = session.subscribe(ev => {
                    sendCuaFrame(ev)
                    if (['command', 'reply', 'idle', 'error', 'stopped'].includes(ev.phase)) refreshCuaState()
                    if (cuaReady && cuaTts && !terminal && !ev.warmup
                        && ((ev.phase === 'idle' && ev.reason !== 'aborted') || ev.phase === 'error')
                        && typeof ev.text === 'string' && ev.text.trim()) {
                      const status = ev.phase === 'error' ? 'failed' : 'completed'
                      const text = broadcastText(ev.text.trim())
                      if (text) {
                        cuaBroadcastSeq += 1
                        const notification = externalWithState({
                          type: 'external_message',
                          message_id: `harness_cua_${randomUUID()}`,
                          text,
                          source: {
                            session_id: session.sessionId,
                            session_name: sessionLabel(session.title, session.sessionId),
                            job_id: `cua-${cuaBroadcastSeq}`,
                            status,
                          },
                        }, state)
                        forward(JSON.stringify(notification))
                      }
                    }
                  })
                  forward(JSON.stringify({ ...update,
                    session: { ...update.session, task_mode: 'duplex_no_tts_agent',
                      agent: { protocol: AGENT_PROTOCOL, overview: cuaOverview } } }))
                }).catch(error => fail(error.message, 'agent_prepare'))
              } else if (agentMode) {
                agentConnection = new AgentConnection(config.agentService?.(), message => forward(JSON.stringify(message)),
                  frame=>{if(!terminal && front.readyState===WebSocket.OPEN)front.send(JSON.stringify(frame))},
                  {target:()=>new URL(target).origin,
                    canSend:()=>!terminal && back?.readyState===WebSocket.OPEN && back.bufferedAmount<16*1024 && pending.length===0,
                    taskActivity:config.taskActivity})
                void agentConnection.prepare(policy?.agent_options?.workspace_id ?? message.workspace_id,policy?.agent_options).then(agent => {
                  if (!terminal && front.readyState === WebSocket.OPEN) forward(JSON.stringify({...update,
                    session:{...update.session, task_mode:'duplex_no_tts_agent', agent}}))
                }).catch(error => fail(error.message,'agent_prepare'))
              } else forward(JSON.stringify(update))
              return
            }
            if (!initialized) throw new Error('session_not_started')
            if (message.type?.startsWith('harness.sync.')) {
              if (!clientRPC || !resultPushConnection || message.connection_id !== resultPushConnection ||
                  !['subscribe','state','heartbeat','push','fallback'].some(kind => message.type === `harness.sync.${kind}`) || raw.length > (['harness.sync.subscribe','harness.sync.state'].includes(message.type) ? 2_000_000 : 100_000)) throw Error('invalid_harness_sync')
              forward(raw.toString()); return
            }
            if (message.type === 'harness.composer.update') {
              if (!clientRPC || raw.length > 100_000) throw new Error('invalid_composer_push')
              forward(raw.toString())
              return
            }
            if (message.type === 'harness.rpc.response') {
              if (!clientRPC || rpcRequests.get(message.request_id) !== message.connection_id) throw new Error('harness_rpc_unmatched_response')
              rpcRequests.delete(message.request_id)
              forward(raw.toString())
              return
            }
            if (message.type === 'external_message') {
              if (!agentMode && mode !== 'tts_only') throw new Error('external_only_session_required')
              const notification = externalWithState(message, state)
              if (agentMode && (!agentConnection?.ready || !notification.source)) throw Error('invalid_external_message_source')
              if (agentMode && agentConnection.source.owns(notification.source.session_id)) {
                // The native event stream is authoritative. Release the page's single-flight queue.
                front.send(JSON.stringify({type:'external_message.done',message_id:notification.message_id,status:'handled_by_agent'}))
              } else forward(JSON.stringify(notification))
            } else if (message.type === 'session.sleep_policy.update') {
              if (mode !== 'online' || !sleepProtocol) throw new Error('unsupported_voice_event')
              const ms = message.idle_sleep_ms
              if (ms !== null && (!Number.isInteger(ms) || ms < 10_000 || ms > 180_000)) throw new Error('invalid_idle_sleep_ms')
              forward(JSON.stringify({ type: 'session.sleep_policy.update', idle_sleep_ms: ms }))
            } else if (message.type === 'session.wake') {
              if (mode !== 'online' || !sleepProtocol) throw new Error('unsupported_voice_event')
              if (typeof message.wake_id !== 'string' || !message.wake_id || message.wake_id.length > 128) throw new Error('invalid_wake_request')
              if (!['wake_word', 'manual_wake', 'sleep_disabled'].includes(message.reason)) throw new Error('invalid_wake_request')
              let wakeContext
              if (message.wake_context !== undefined) {
                const wc = message.wake_context
                if (!wc || typeof wc !== 'object' || Array.isArray(wc) || JSON.stringify(wc).length > 2048) throw new Error('invalid_wake_context')
                if (wc.sample_rate !== 16000 || !Number.isInteger(wc.pre_roll_samples) || wc.pre_roll_samples < 0 || wc.pre_roll_samples > 16000 * 60 ||
                    !Number.isInteger(wc.wake_start_sample) || !Number.isInteger(wc.wake_end_sample) ||
                    wc.wake_start_sample < 0 || wc.wake_end_sample < wc.wake_start_sample || wc.wake_end_sample > wc.pre_roll_samples) {
                  throw new Error('invalid_wake_context')
                }
                wakeContext = {
                  sample_rate: 16000,
                  pre_roll_samples: wc.pre_roll_samples,
                  wake_start_sample: wc.wake_start_sample,
                  wake_end_sample: wc.wake_end_sample,
                  ...(typeof wc.keyword === 'string' && wc.keyword.length <= 64 ? { keyword: wc.keyword } : {}),
                  ...(Number.isFinite(wc.score) && wc.score >= 0 && wc.score <= 1 ? { score: wc.score } : {}),
                  ...(Number.isFinite(wc.threshold) && wc.threshold > 0 && wc.threshold <= 1 ? { threshold: wc.threshold } : {}),
                }
              }
              forward(JSON.stringify({ type: 'session.wake', wake_id: message.wake_id, reason: message.reason,
                ...(wakeContext ? { wake_context: wakeContext } : {}) }))
            } else if (message.type === 'cua.direct.stop') {
              if (!cuaDirect) throw new Error('unsupported_voice_event')
              cuaSession?.cancel()
              return
            } else if (message.type === 'cua.direct.tts') {
              if (!cuaDirect || typeof message.enabled !== 'boolean') throw new Error('unsupported_voice_event')
              cuaTts = message.enabled
              return
            } else if (['output_audio_buffer.playback_progress', 'output_audio_buffer.cleared', 'session.close'].includes(message.type)) {
              forward(raw.toString())
            } else throw new Error('unsupported_voice_event')
          } catch (error) { fail(error.message || 'invalid_voice_event') }
        })
        void (async () => {
        chosenVoice = await config.prepareVoice?.() || 'default'
        if (opening.signal.aborted || front.readyState !== WebSocket.OPEN) return
        const routes = await discovery.plan(mode)
        const selected = await connectEndpoint(WebSocket, routes, {signal: opening.signal, trace})
        if (opening.signal.aborted || front.readyState !== WebSocket.OPEN) { selected.socket.close(); return }
        back = selected.socket
        if (selected.fallbackReason) discovery.failed()
        discovery.used(mode, selected.route)
        connectionRoute = {...discovery.metadata(selected.route, selected.fallbackReason), attempted_endpoint:routes[0].url}
        selectedConfig = {...selected.route.config, endpoints: {online:selected.route.url,tts_only:selected.route.url}}
        diagnostics.arm(selectedConfig,selected.route.url)
        trace.event('endpoint.selected', connectionRoute)
        back.on('message', (data, binary) => {
          if (terminal) return
          if (!binary) {
            try {
              const offer = JSON.parse(data.toString())
              if(offer.type==='voice.unavailable'&&offer.selected==='default'){
                chosenVoice='default'
                Promise.resolve(config.applyVoiceIssue?.(offer)).catch(()=>{
                  trace.event('voice.issue_persist_failed',{code:'voice_links_unavailable'})
                })
              }
              if(offer.type==='voice.policy'&&offer.enabled===false&&offer.selected==='default'){
                chosenVoice='default'
                // Queue persistence before forwarding: the reconnect waits for it.
                Promise.resolve(config.applyVoicePolicy?.(offer)).catch(()=>{
                  trace.event('voice.policy_persist_failed', {code:'voice_links_unavailable'})
                })
              }
              if (offer.type === 'voice.challenge') {
                if(chosenVoice==='default'||voiceChallengeStarted||!config.respondVoiceChallenge){fail('voice_proof_invalid');return}
                voiceChallengeStarted=true
                Promise.resolve(config.respondVoiceChallenge(offer.challenge)).then(proof=>{
                  if(!terminal&&back.readyState===WebSocket.OPEN)back.send(JSON.stringify({type:'voice.proof',...proof}))
                }).catch(()=>fail('voice_proof_invalid'))
                return // Original-file proof and nonce never enter browser/trace.
              }
              if (offer.type === 'client.diagnostics.ready') {
                diagnostics.offer(offer, selectedConfig, selected.route.url)
                return
              }
            } catch { /* Other frames follow normal validation. */ }
          }
          trace.frame('upstream.receive', data, binary)
          if (cuaDirect && !cuaTts && binary) return // Silent text-only CUA mode drops downlink TTS audio frames.
          if (!binary) {
            try {
              const event = JSON.parse(data.toString())
              if(event.type?.startsWith('duet.local.'))return // local native UI frames are never server-directed
              if(event.type?.startsWith('duet.trace.')){agentConnection?.handle(event);cuaTraceSender?.handle(event);return}
              if (cuaDirect) {
                if (!cuaTts) {
                  if (event.type === 'response.output_audio.delta' || event.type === 'response.output_audio.done') return
                  if (event.type === 'output_audio_buffer.clear') {
                    sendCuaFrame({ phase: 'speech_clear', response_id: event.response_id, generation: event.generation })
                    forward(JSON.stringify({ type: 'output_audio_buffer.cleared', response_id: event.response_id,
                      generation: event.generation, played_samples: 0, audio_stop_protocol: 'audio_stop_candidates_v1',
                      selected_stop_sample: null, stop_reason: 'immediate_fallback' }))
                    return
                  }
                }
                if (event.type?.startsWith('duet.agent.')) {
                  if (!cuaReady || !cuaSession || event.protocol !== AGENT_PROTOCOL) { fail('invalid_duet_agent_event'); return }
                  if (event.type === 'duet.agent.ack') return
                  if (event.type === 'duet.agent.refresh') {
                    const next = structuredClone(cuaSession.overview())
                    const delta = overviewDelta(cuaOverview || {}, next)
                    if (Object.keys(delta.set).length || delta.unset.length) {
                      forward(JSON.stringify({ type: 'duet.agent.state', protocol: AGENT_PROTOCOL, delta }))
                    }
                    cuaOverview = next
                    return
                  }
                  if (event.type === 'duet.agent.request') {
                    const { request_id, message } = event
                    if (typeof request_id !== 'string' || !/^[A-Za-z0-9_.:-]{1,256}$/.test(request_id)) { fail('invalid_agent_request_id'); return }
                    const text = typeof message?.text === 'string' ? message.text.trim() : ''
                    if (!text || text.length > 16000) {
                      const errBody = { error_code: 'invalid_agent_message' }
                      cuaSession.traceEvent?.('voice.receipt', { request_id, status: 400, body: errBody })
                      forward(JSON.stringify({ type: 'duet.agent.response', protocol: AGENT_PROTOCOL, request_id, status: 400, body: errBody }))
                      return
                    }
                    cuaSession.traceEvent?.('voice.action', { request_id, message: { text } })
                    void cuaSession.send(request_id, text).then(body => {
                      const respBody = { protocol: AGENT_PROTOCOL, request_id, ...body }
                      cuaSession?.traceEvent?.('voice.receipt', { request_id, status: 200, body: respBody })
                      if (!terminal) forward(JSON.stringify({ type: 'duet.agent.response', protocol: AGENT_PROTOCOL, request_id, status: 200, body: respBody }))
                    }).catch(error => {
                      const errBody = { error_code: error?.message || 'agent_delivery_unconfirmed' }
                      cuaSession?.traceEvent?.('voice.receipt', { request_id, status: 503, body: errBody })
                      if (!terminal) forward(JSON.stringify({ type: 'duet.agent.response', protocol: AGENT_PROTOCOL, request_id, status: 503, body: errBody }))
                    })
                    return
                  }
                  fail('unsupported_duet_agent_event'); return
                }
              }
              if (mode === 'online' && event.type === 'session.sleep') {
                sleeping = true
                trace.event('proxy.sleep', { reason: event.reason, idle_ms: event.idle_ms })
              } else if (mode === 'online' && event.type === 'session.woken') {
                sleeping = false
                trace.event('proxy.woken', { wake_id: event.wake_id })
              }
              if (agentMode && event.type?.startsWith('duet.agent.')) {
                if ((mode === 'tts_only' || sleeping) && event.type === 'duet.agent.request') {
                  fail('input_audio_disabled'); return
                }
                try { agentConnection.handle(event) } catch(error) { fail(error.message) }
                return
              }
              if (event.type === 'harness.rpc.request') {
                if (!clientRPC || sleeping || rpcRequests.size >= 8) { fail('invalid_harness_rpc'); return }
                rpcRequests.set(event.request_id, event.connection_id)
              }
              if (event.type === 'session.created') {
                diagnostics.metadata.voice_session_id = event.session?.id
                if(event.session?.config?.work_mode && event.session.config.work_mode !== (useAgentProtocol?'agent':'direct')) {
                  fail('work_mode_protocol_mismatch'); return
                }
                if (useAgentProtocol && event.session?.config?.agent_protocol !== AGENT_PROTOCOL) {
                  fail('duet_agent_backend_upgrade_required'); return
                }
                if (!diagnostics.target) { fail('voice_server_upgrade_required'); return }
                if (clientRPC && event.harness_sync?.protocol === 'harness_sync_v1') resultPushConnection = event.harness_sync.connection_id
                hintReporting=event.connection_hint_reporting===true
                if (clientRPC && event.session?.config?.harness_control_transport !== 'client_rpc_v1') { fail('harness_rpc_backend_upgrade_required'); return }
                if (!useAgentProtocol && mode === 'tts_only' && event.session?.config?.external_message_protocol !== 'harness_result_v2') { fail('harness_result_backend_upgrade_required'); return }
                const connection = connections.get(front)
                if (connection) connection.ready = true
                clearTimeout(startup)
                if(!feedbackTicket)feedbackTicket=feedback?.open(req,event.session?.id,mode,selectedConfig)
                data=JSON.stringify({...event, connection_route: connectionRoute,
                  ...(feedbackTicket?{feedback_session_ticket:feedbackTicket}:{})})
                if (front.readyState === WebSocket.OPEN) front.send(data, { binary })
                if (cuaDirect) {
                  cuaReady = true
                  cuaTraceSender?.offer(event.session?.config?.agent_trace_protocol)
                  cuaSession.traceEvent?.('voice.open', { voice_session_id: event.session?.id, mode: 'cua_direct', session_id: cuaSession.sessionId, title: cuaSession.title })
                  cuaSession.traceEvent?.('journal', { session_id: cuaSession.sessionId, event: { type: 'session/title', data: { title: cuaSession.title } } })
                  sendCuaFrame({ phase: 'ready', session_id: cuaSession.sessionId, title: cuaSession.title })
                  void cuaSession.warmup()
                } else if (agentMode) {
                  try { agentConnection.offer(event) } catch(error) { fail(error.message); return }
                }
                return
              }
            } catch { /* Upstream framing is passed through. */ }
          }
          if (front.readyState === WebSocket.OPEN) front.send(data, { binary })
        })
        back.on('error', error => { trace.event('upstream.error', { message: error.message, stack: error.stack }); fail('voice_upstream_unavailable') })
        back.on('unexpected-response', (_request, response) => {
          response.resume()
          trace.event('upstream.handshake_failed', { status: response.statusCode })
          diagnostics.add({event:'proxy.handshake_failed',status:response.statusCode})
          fail([429, 503].includes(response.statusCode) ? 'capacity_exhausted' : response.statusCode === 426 ? 'plugin_upgrade_required' : 'voice_upstream_unavailable')
        })
        back.on('close', (code, reason) => {
          trace.event('upstream.closed', { code, reason: reason.toString() })
          diagnostics.add({event:'proxy.upstream_closed',code})
          clearTimeout(startup)
          if (code === 1013) fail('capacity_exhausted')
          else front.close(code === 1000 ? 1000 : 1011)
        })
        for (const [data, binary] of pending.splice(0)) sendUpstream(data, binary)
        })().catch(error => {
          diagnostics.add({event:'proxy.handshake_failed',status:error.status,phase:'upstream_connect'})
          if (!opening.signal.aborted) fail([429,503].includes(error.status)?'capacity_exhausted':error.status===426?'plugin_upgrade_required':'voice_upstream_unavailable')
        })
        front.on('error', error => { trace.event('browser.error', { message: error.message }); opening.abort(); back?.close() })
        front.on('close', (code, reason) => {
          terminal = true
          diagnostics.add({event:'proxy.browser_closed',code})
          trace.event('rpc.pending_at_close', { request_ids: [...rpcRequests.keys()] })
          opening.abort(); clearTimeout(startup); back?.close(1000, 'duet_browser_closed')
          agentConnection?.close()
          closeCua()
          const timer = setTimeout(() => back?.terminate(), 1000)
          timer.unref()
        })
      })
    },
  })
  const dispose = () => { stop(); for (const socket of server.clients) socket.close(1001); server.close(); releaseDiagnostics() }
  dispose.snapshot = () => ({
    online: [...connections.values()].filter(c => c.mode === 'online' && c.ready).length,
    tts_only: [...connections.values()].filter(c => c.mode === 'tts_only' && c.ready).length,
    connecting: [...connections.values()].filter(c => !c.ready).length,
    traces: [...connections.values()].map(c => c.trace.snapshot()),
  })
  dispose.reportDiagnostic = (req, row) => {
    const safe = diagnosticPayload(row)
    if (!safe?.client_trace_id) return false
    let entry = reporters.get(safe.client_trace_id)
    if (!entry && safe.page_id && ['online','tts_only'].includes(safe.mode) && (safe.event==='browser.connection_start' || isConnectionFailure(safe))) {
      let user
      try { user=feedback?.user(req) } catch { return false }
      const params=new URLSearchParams({...safe,plugin_version:safe.plugin_version || ''})
      entry=reporterFor(sessionMetadata(params,safe.mode,user),user)
    }
    if (!entry || entry.page_id !== row.page_id) return false
    if (entry.user) {
      let reqUser
      try { reqUser = feedback?.user(req) } catch { return false }
      if (reqUser !== entry.user) return false
    }
    return entry.diagnostics.add(row)
  }
  dispose.closeConnections = code => {
    for (const socket of connections.keys()) {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'error', error: { code } }))
      socket.close(1000)
    }
  }
  return dispose
}
