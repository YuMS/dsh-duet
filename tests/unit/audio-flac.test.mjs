import test from 'node:test'
import assert from 'node:assert/strict'
import { DuetAudio, parseFlacAudioFrame, AUDIO_OUTPUT_FLAC_PROTOCOL } from '../../src/client/audio.mjs'
import { HarnessRPCExecutor } from '../../src/client/rpc.mjs'
import { DuetState } from '../../src/shared/state.mjs'
import { ConnectionDiagnostics } from '../../src/host/diagnostics.mjs'
import { diagnosticPayload } from '../../src/shared/diagnostics.mjs'
import { LocalWakeEngine } from '../../src/client/wake-engine.mjs'
import { WakeCapture } from '../../src/client/wake-capture.mjs'

function buildDfl1Frame(meta, flacPayload = new Uint8Array([0x66, 0x4c, 0x61, 0x43, 0x00, 0x01])) {
  const metaBytes = new TextEncoder().encode(JSON.stringify(meta))
  const frame = new Uint8Array(6 + metaBytes.length + flacPayload.length)
  frame.set([0x44, 0x46, 0x4c, 0x31], 0)
  frame[4] = (metaBytes.length >> 8) & 0xff
  frame[5] = metaBytes.length & 0xff
  frame.set(metaBytes, 6)
  frame.set(flacPayload, 6 + metaBytes.length)
  return frame.buffer
}

function fakeAudioContext(decodeImpl, { sampleRate = 44100 } = {}) {
  const started = []
  const ctx = {
    currentTime: 0,
    sampleRate,
    state: 'running',
    destination: {},
    started,
    decodeAudioData(buf) {
      return decodeImpl(buf)
    },
    createBuffer(channels, length, sr) {
      const ch = new Float32Array(length)
      return { numberOfChannels: channels, length, sampleRate: sr, duration: length / sr, getChannelData: () => ch }
    },
    createBufferSource() {
      const node = {
        buffer: null,
        onended: null,
        connect() { return this },
        disconnect() {},
        start(when) { started.push({ node, when }) },
        stop() { node.onended?.() },
      }
      return node
    },
    createGain() {
      return {
        gain: { setValueAtTime() {}, linearRampToValueAtTime() {}, value: 1 },
        connect() { return this },
        disconnect() {},
      }
    },
  }
  return ctx
}

test('parseFlacAudioFrame parses valid DFL1 binary frames and rejects malformed input', () => {
  const meta = {
    type: 'response.output_audio.delta',
    codec: 'flac',
    response_id: 'r1',
    generation: 0,
    sample_rate: 48000,
    sample_count: 4800,
  }
  const parsed = parseFlacAudioFrame(buildDfl1Frame(meta))
  assert.deepEqual(parsed.meta, meta)
  assert.equal(new Uint8Array(parsed.flacBuffer)[0], 0x66)
  assert.throws(() => parseFlacAudioFrame(new ArrayBuffer(4)), /invalid_audio_binary_frame/)
  const badMagic = new Uint8Array(20)
  assert.throws(() => parseFlacAudioFrame(badMagic.buffer), /invalid_audio_binary_magic/)
  assert.equal(AUDIO_OUTPUT_FLAC_PROTOCOL, 'audio_flac_binary_v1')
})

test('DuetAudio.binaryEvent preserves strict FIFO scheduling, waits for output_audio.done, and tracks 48kHz samples on 44.1kHz AudioContext', async () => {
  const resolvers = []
  const ctx = fakeAudioContext(() => new Promise(resolve => resolvers.push(resolve)), { sampleRate: 44100 })
  const audio = new DuetAudio()
  audio.context = ctx
  const sent = []
  const send = msg => sent.push(msg)

  const f1 = buildDfl1Frame({
    type: 'response.output_audio.delta', response_id: 'r1', generation: 0,
    segment_id: 1, sample_rate: 48000, sample_count: 4800, text: '你好',
  })
  const f2 = buildDfl1Frame({
    type: 'response.output_audio.delta', response_id: 'r1', generation: 0,
    segment_id: 1, sample_rate: 48000, sample_count: 4800, text: '世界',
  })
  assert.equal(audio.binaryEvent(f1, send, { prefix: 'p/' }), true)
  assert.equal(audio.binaryEvent(f2, send, { prefix: 'p/' }), true)
  // output_audio.done arrives BEFORE decode finishes
  audio.event({ type: 'response.output_audio.done', response_id: 'p/r1', generation: 0 }, send)

  // Chunk #2 finishes decoding BEFORE chunk #1!
  resolvers[1]({ duration: 0.1, sampleRate: 44100, length: 4410, id: 'chunk2' })
  await Promise.resolve()
  assert.equal(ctx.started.length, 0, 'chunk #2 must wait for chunk #1')

  resolvers[0]({ duration: 0.1, sampleRate: 44100, length: 4410, id: 'chunk1' })
  await audio.decodeChain

  assert.equal(ctx.started.length, 2)
  assert.equal(ctx.started[0].node.buffer.id, 'chunk1')
  assert.equal(ctx.started[1].node.buffer.id, 'chunk2')
  assert.ok(Math.abs(ctx.started[1].when - (ctx.started[0].when + 0.1)) < 1e-6)
  const r = audio.responses.get('p/r1:0')
  assert.equal(r.done, true)
  assert.equal(r.received, 9600)
  // Verify playedAt stays in 48kHz server sample units
  assert.equal(audio.playedAt(r, ctx.started[0].when + 0.05), 2400)
})

test('DuetAudio.binaryEvent discards in-flight FLAC decode after output_audio_buffer.clear', async () => {
  let resolveDecode
  const ctx = fakeAudioContext(() => new Promise(r => { resolveDecode = r }))
  const audio = new DuetAudio()
  audio.context = ctx
  const f1 = buildDfl1Frame({
    type: 'response.output_audio.delta', response_id: 'r2', generation: 1,
    sample_rate: 48000, sample_count: 4800,
  })
  audio.binaryEvent(f1, () => {})
  audio.event({ type: 'output_audio_buffer.clear', response_id: 'r2', generation: 1 }, () => {})
  resolveDecode({ duration: 0.1, sampleRate: 48000, length: 4800 })
  await audio.decodeChain
  assert.equal(ctx.started.length, 0)
})

test('DuetAudio adaptive jitter buffer rises on underruns and decays on smooth playback', async () => {
  const ctx = fakeAudioContext(async () => ({ duration: 0.1, sampleRate: 48000, length: 4800 }), { sampleRate: 48000 })
  const audio = new DuetAudio()
  audio.context = ctx
  const send = () => {}
  const makeFrame = () => buildDfl1Frame({
    type: 'response.output_audio.delta', response_id: 'rj', generation: 0,
    sample_rate: 48000, sample_count: 4800,
  })

  // Chunk 1 at t=0 -> baseline lead 0.04s, ends at 0.14s
  audio.binaryEvent(makeFrame(), send)
  await audio.decodeChain
  assert.ok(Math.abs(audio.jitterLead - 0.04) < 1e-6)

  // Simulate network stall: chunk 2 arrives at t=0.30 (after nextTime 0.14) -> underrun!
  ctx.currentTime = 0.30
  audio.binaryEvent(makeFrame(), send)
  await audio.decodeChain
  assert.ok(audio.jitterLead > 0.09, `expected jitterLead to rise, got ${audio.jitterLead}`)

  // Smooth chunks arrive while ahead of currentTime -> jitterLead decays back down
  const elevated = audio.jitterLead
  for (let i = 0; i < 4; i++) {
    audio.binaryEvent(makeFrame(), send)
    await audio.decodeChain
  }
  assert.ok(audio.jitterLead < elevated)
})

test('HarnessRPCExecutor.resetConnection permits post-wake backend connection_id', async () => {
  const sent = []
  const rpc = new HarnessRPCExecutor(msg => sent.push(msg), async () => new Response(JSON.stringify({ ok: true }), { status: 200 }))
  const req1 = {
    type: 'harness.rpc.request',
    connection_id: 'a'.repeat(32),
    request_id: '1'.repeat(32),
    method: 'GET',
    path: '/api/health',
  }
  const req2 = {
    type: 'harness.rpc.request',
    connection_id: 'b'.repeat(32),
    request_id: '2'.repeat(32),
    method: 'GET',
    path: '/api/health',
  }
  await rpc.execute(req1)
  await assert.rejects(() => rpc.execute(req2), /harness_rpc_wrong_connection/)
  rpc.resetConnection()
  await rpc.execute(req2)
  assert.equal(sent.length, 2)
  assert.equal(sent[1].connection_id, 'b'.repeat(32))
})

test('DuetState closes voice_settings_changed with reason settings_changed instead of error', async () => {
  const closedWith = []
  const state = new DuetState({
    connect: (_mode, receive) => ({
      send() {},
      sendState() {},
      async close(details) { closedWith.push(details) },
      triggerSettingsChanged() { receive({ type: 'error', code: 'voice_settings_changed' }) },
    }),
  })
  await state.setMode('online')
  state.connection.triggerSettingsChanged()
  await state.retiring
  assert.equal(closedWith.length, 1)
  assert.equal(closedWith[0].reason, 'settings_changed')
  assert.equal(closedWith[0].code, 'voice_settings_changed')
})

test('ConnectionDiagnostics flushes terminal events immediately without waiting 150ms', async () => {
  let posted = []
  const d = new ConnectionDiagnostics(
    { client_trace_id: 't1', page_id: 'p1', plugin_version: '0.4.1', mode: 'online' },
    async (_url, init) => {
      posted.push(JSON.parse(init.body))
      return new Response('{}', { status: 200 })
    },
  )
  d.offer({ protocol: 'client_diagnostics_v1', ticket: 'abc.def' }, { authorization: '' }, 'wss://example.com/ws')
  d.add({ event: 'browser.connection_start' })
  // Terminal event arrives immediately and must preempt the 150ms timer
  d.add({ event: 'browser.connection_close', reason: 'user_off' })
  await new Promise(r => setTimeout(r, 30))
  assert.equal(posted.length, 1)
  assert.equal(posted[0].events.length, 2)
  assert.equal(posted[0].events[1].event, 'browser.connection_close')
})

test('WakeCapture and LocalWakeEngine capture diagnostic context before terminating and diagnosticPayload retains it', async () => {
  let worker
  let clock = 1000
  const errors = []
  const engine = new LocalWakeEngine({
    now: () => clock,
    modelFiles: { 'encoder.onnx': 'a'.repeat(64) },
    createWorker: () => {
      worker = {
        postMessage(msg) {
          if (msg.type === 'init') queueMicrotask(() => worker.onmessage({ data: { id: msg.id } }))
          else if (msg.type === 'configure') queueMicrotask(() => worker.onmessage({ data: { id: msg.id, keyword: 'duet', threshold: 0.25, phonemes: 'D UW0 EH1 T' } }))
          else if (msg.type === 'reset') queueMicrotask(() => worker.onmessage({ data: { id: msg.id } }))
          // Intentionally stall 'samples' to trigger wake_audio_backlog
        },
        terminate() {},
      }
      return worker
    },
  })
  const capture = new WakeCapture({ engine, now: () => clock, onError: err => errors.push(err) })
  await capture.prepare({ keyword: 'duet', threshold: 0.25 })
  clock = 2000
  await capture.sleep()
  clock = 15000 // past echo guard, 13s into sleep
  const chunk = new Int16Array(1600).buffer
  for (let i = 0; i < 25; i++) capture.feed(chunk)
  assert.equal(errors.length, 1)
  assert.equal(errors[0].message, 'wake_audio_backlog')
  assert.ok(errors[0].wakeDetails.queued_samples >= 32000)
  assert.ok(errors[0].wakeDetails.pending_count >= 20)
  assert.equal(errors[0].wakeDetails.sleep_ms, 13000)
  assert.equal(errors[0].wakeDetails.last_request, 'samples')
  assert.equal(errors[0].wakeDetails.phase, 'wake_sleeping')
  assert.equal(errors[0].wakeDetails.worker_uptime_ms, 14000)

  const sanitized = diagnosticPayload({
    event: 'browser.wake_failed',
    event_id: 'evt-wake-1',
    code: errors[0].message,
    name: errors[0].name,
    ...errors[0].wakeDetails,
  })
  assert.equal(sanitized.code, 'wake_audio_backlog')
  assert.equal(sanitized.queued_samples, errors[0].wakeDetails.queued_samples)
  assert.equal(sanitized.pending_count, errors[0].wakeDetails.pending_count)
  assert.equal(sanitized.sleep_ms, 13000)
  assert.equal(sanitized.last_request, 'samples')
  assert.equal(sanitized.phase, 'wake_sleeping')
})
