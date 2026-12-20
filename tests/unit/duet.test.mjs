import assert from 'node:assert/strict'
import test from 'node:test'
import { DuetState, IDLE_RELEASE_MS } from '../../src/shared/state.mjs'
import { diagnosticFailure } from '../../src/shared/diagnostics.mjs'
import { DuetAudio } from '../../src/client/audio.mjs'

test('connection chime has two short voices and stops with the connection', () => {
  const audio = new DuetAudio(), voices=[]
  audio.context={state:'running',currentTime:10,destination:{},createGain:()=>({gain:{setValueAtTime(){},linearRampToValueAtTime(){},exponentialRampToValueAtTime(){}},connect(){},disconnect(){}}),
    createOscillator:()=>{const voice={frequency:{},connect(gain){return gain},disconnect(){},start(t){this.begin=t},stop(t){this.end=t;this.stops=(this.stops||0)+1}};voices.push(voice);return voice}}
  audio.connectedChime()
  assert.equal(voices.length,2)
  assert.deepEqual(voices.map(v=>v.frequency.value),[523.25,659.25])
  assert.equal(voices[0].begin,10)
  assert.ok(voices[1].end-10<0.5)
  audio.stop()
  assert.ok(voices.every(v=>v.stops===2))
  assert.equal(audio.tones.size,0)
})
import { compatibleVersion, externalWithState } from '../../src/host/proxy.mjs'

const flush = () => new Promise(resolve => setImmediate(resolve))
function fixture() {
  let now = 0
  const connections = [], notices = [], noticeCalls = []
  const state = new DuetState({ now: () => now, notice: (text, options) => { notices.push(text); noticeCalls.push({ text, options }) }, connect(mode, receive) {
    const c = { mode, receive, closed: false, messages: [], states: [], playing: () => false, async close() { this.closed = true }, send(x) { this.messages.push(x) }, sendState(x) { this.states.push(x) } }
    connections.push(c)
    return c
  } })
  return { state, connections, notices, noticeCalls, advance(ms) { now += ms; state.tick() } }
}

test('ordinary results in agent online mode advance on ingress, independently of playback',async()=>{
  const {state,connections}=fixture()
  await state.toggleMic()
  const c=connections[0];c.ordinaryOnlineResults=true;c.receive({type:'ready'})
  const results=['harness_a','harness_b'].map(message_id=>({message_id}))
  state.update({hidden:false,running:false,state:{},results})
  assert.deepEqual(c.messages,[results[0]])
  c.receive({type:'external_message.accepted',message_id:'harness_a'})
  assert.deepEqual(c.messages,results)
  c.receive({type:'external_message.done',message_id:'agent:m1'})
  assert.equal(state.pending.size,1)
  c.receive({type:'external_message.accepted',message_id:'harness_b'})
  assert.equal(state.pending.size,0)
})

test('default off does not connect or queue model work', () => {
  const f = fixture()
  f.state.update({ hidden: false, running: true, state: {}, results: [{ message_id: 'old' }] })
  assert.equal(f.state.mode, 'off')
  assert.equal(f.connections.length, 0)
  assert.equal(f.state.pending.size, 0)
})

test('recorded malformed answer_question error is nonfatal; genuine transport failure still closes', async () => {
  const f = fixture()
  await f.state.toggleMic()
  const c = f.connections[0]
  c.receive({ type: 'ready' })
  // Captured from 9058e790d9a849c0941b2f6e255335e6 at 246.4626s.
  c.receive({ type: 'error', code: 'malformed_dense_action', message: 'answer_question payload must be canonical JSON' })
  await flush()
  assert.equal(f.state.mode, 'online')
  assert.equal(c.closed, false)
  assert.equal(f.state.ready, true)
  assert.match(f.notices.at(-1), /未执行/)
  assert.deepEqual(c.messages, []) // no invented correction or automatic mutation retry
  c.receive({ type: 'warning', warning: { code: 'malformed_dense_action' } })
  assert.equal(f.state.mode, 'online')
  assert.match(f.notices.at(-1), /未执行/)
  assert.deepEqual(c.messages, [])
  c.receive({ type: 'error', code: 'voice_disconnected' })
  await flush()
  assert.equal(f.state.mode, 'off')
  assert.equal(c.closed, true)
})

test('mic/speaker transitions recreate and close every old connection', async () => {
  const f = fixture()
  await f.state.toggleSpeaker()
  assert.equal(f.state.mode, 'tts_only')
  await f.state.toggleMic()
  assert.equal(f.state.mode, 'online')
  assert.ok(f.connections[0].closed)
  await f.state.toggleMic()
  assert.equal(f.state.mode, 'off')
  await f.state.toggleMic()
  assert.equal(f.state.mode, 'online')
  await f.state.toggleSpeaker()
  assert.equal(f.state.mode, 'tts_only')
  await f.state.toggleSpeaker()
  assert.equal(f.state.mode, 'off')
  assert.equal(f.connections.length, 4)
  assert.ok(f.connections.every(c => c.closed))
})

test('background broadcast stays connected without idle auto-disconnect and delivers results', async () => {
  const f = fixture()
  await f.state.toggleSpeaker()
  f.connections[0].receive({ type: 'ready' })
  f.state.update({ hidden: true, running: false, state: {} })
  f.advance(IDLE_RELEASE_MS * 3)
  await flush()
  assert.equal(f.state.mode, 'tts_only')
  assert.equal(f.state.suspended, false)
  assert.equal(f.connections.length, 1)
  assert.equal(f.connections[0].closed, false)
  f.state.update({ hidden: true, running: false, state: {}, results: [{ type: 'external_message', message_id: 'fast', text: '完成' }] })
  await flush()
  assert.equal(f.connections.length, 1)
  assert.equal(f.connections[0].messages[0].message_id, 'fast')
})

test('running jobs reset idle clock and online never auto-disconnects', async () => {
  const f = fixture()
  await f.state.toggleSpeaker()
  f.state.update({ hidden: true, running: false, state: {} })
  f.advance(59000)
  f.state.update({ hidden: true, running: true, state: {} })
  f.advance(60000)
  assert.equal(f.state.suspended, false)
  await f.state.toggleMic()
  f.state.update({ hidden: true, running: false, state: {} })
  f.advance(120000)
  assert.equal(f.state.suspended, false)
})

test('state-only updates do not enqueue notifications; results are ordered once', async () => {
  const f = fixture()
  await f.state.toggleSpeaker()
  const c = f.connections[0]
  c.receive({ type: 'ready' })
  f.state.update({ hidden: false, running: false, state: { text: '草稿' } })
  assert.equal(c.messages.length, 0)
  f.state.update({ hidden: false, running: true, state: {}, results: [{ message_id: 'a' }, { message_id: 'b' }] })
  assert.equal(c.messages.length, 1)
  c.receive({ type: 'external_message.done', message_id: 'a' })
  assert.equal(c.messages[1].message_id, 'b')
})

test('busy and incompatible clients go off with non-modal notice, no reconnect', async () => {
  for (const code of ['capacity_exhausted', 'plugin_upgrade_required', 'interaction_mode_unavailable',
    'broadcast_mode_unavailable', 'client_protocol_unsupported', 'client_version_unsupported']) {
    const f = fixture()
    await f.state.toggleMic()
    f.connections[0].receive({ type: 'error', code })
    await flush()
    assert.equal(f.state.mode, 'off')
    assert.ok(f.connections[0].closed)
    assert.equal(f.notices.length, 1)
    if (code === 'interaction_mode_unavailable') assert.match(f.notices[0], /交互模式暂时不可用/)
    if (code === 'broadcast_mode_unavailable') assert.match(f.notices[0], /播报模式暂时不可用/)
    f.state.update({ hidden: false, running: true, state: {} })
    assert.equal(f.connections.length, 1)
  }
})

test('rapid toggles and stale callbacks cannot revive retired connections', async () => {
  const f = fixture()
  await f.state.toggleSpeaker()
  const old = f.connections[0]
  const a = f.state.setMode('online'), b = f.state.setMode('off')
  await Promise.all([a, b])
  old.receive({ type: 'ready' })
  assert.equal(f.state.mode, 'off')
  assert.equal(f.state.ready, false)
  assert.equal(f.connections.length, 1)
})

test('server compatibility is a configured semver range, missing and future versions fail closed', () => {
  for (const v of ['', '0.7.1', '0.8.0', '0.10.0', '1.0.0', '0.9.0junk']) assert.equal(compatibleVersion(v), false)
  assert.equal(compatibleVersion('0.1.0'), true)
  assert.equal(compatibleVersion('0.1.10'), true)
  assert.equal(compatibleVersion('0.2.0'), true)
  assert.equal(compatibleVersion('0.2.99'), true)
  assert.equal(compatibleVersion('0.3.0'), true)
  assert.equal(compatibleVersion('0.3.99'), true)
  assert.equal(compatibleVersion('0.4.0'), true)
  assert.equal(compatibleVersion('0.4.99'), true)
  assert.equal(compatibleVersion('0.5.0'), true)
  assert.equal(compatibleVersion('0.5.99'), true)
  assert.equal(compatibleVersion('0.6.0'), false)
  assert.equal(compatibleVersion('0.2.0', '0.1.0', '0.2.0'), false)
  assert.equal(compatibleVersion('0.8.3', '0.8.2', '0.9.0'), true)
  const state = { composer_state: { text: '未发送草稿' } }
  const out = externalWithState({ type: 'external_message', message_id: 'a', text: '任务完成' }, state)
  assert.equal(out.text, '任务完成')
  assert.equal(out.text.includes('未发送草稿'), false)
})

test('PCM acknowledgements follow playback time, not received bytes; old audio stays cleared', () => {
  const audio = new DuetAudio(), sent = []
  audio.context = { currentTime: 0, destination: {}, createBuffer: (_, n) => ({ getChannelData: () => new Float32Array(n) }), createGain: () => ({connect(){},disconnect(){},gain:{setValueAtTime(){},linearRampToValueAtTime(){}}}), createBufferSource: () => ({ connect() {}, disconnect() {}, start() {}, stop() { this.onended?.() } }) }
  const event = { type: 'response.output_audio.delta', response_id: 'r', generation: 1, sample_rate: 16000, delta: Buffer.alloc(32000).toString('base64') }
  audio.event(event, x => sent.push(x))
  audio.progress(x => sent.push(x))
  assert.equal(sent.length, 0)
  audio.context.currentTime = 0.54
  audio.progress(x => sent.push(x))
  assert.equal(sent[0].played_samples, 8000)
  audio.event({ type: 'output_audio_buffer.clear', response_id: 'r', generation: 1 }, x => sent.push(x))
  audio.event(event, x => sent.push(x))
  assert.equal(audio.nodes.size, 0)
})

test('agent main session archived failure shows persistent error notice and turns voice off', async () => {
  const f = fixture()
  await f.state.toggleMic()
  f.connections[0].receive({ type: 'error', code: 'agent_main_session_archived' })
  await flush()
  assert.equal(f.state.mode, 'off')
  assert.equal(f.connections[0].closed, true)
  assert.equal(f.noticeCalls.length, 1)
  assert.match(f.noticeCalls[0].text, /不要归档主会话/)
  assert.equal(f.noticeCalls[0].options?.tone, 'error')
  assert.equal(f.noticeCalls[0].options?.persistent, true)
  assert.match(f.noticeCalls[0].options?.title || '', /主会话已被归档/)

  await f.state.toggleMic()
  f.connections[1].receive({ type: 'error', code: 'agent_main_session_missing' })
  await flush()
  assert.equal(f.state.mode, 'off')
  assert.match(f.noticeCalls[1].text, /主会话不可用/)

  assert.equal(diagnosticFailure('Lock file is already being held', 'agent_prepare').code, 'agent_state_locked')
  assert.equal(diagnosticFailure('cannot pin session: the session is archived', 'agent_prepare').code, 'agent_main_session_archived')
  assert.equal(diagnosticFailure('SQLITE_BUSY: database is locked', 'agent_prepare').code, 'agent_sqlite_busy')
  assert.equal(diagnosticFailure('ENOENT: no such file or directory', 'agent_prepare').code, 'agent_path_not_found')
  assert.equal(diagnosticFailure('EPERM: operation not permitted', 'agent_prepare').code, 'agent_permission_denied')
})
