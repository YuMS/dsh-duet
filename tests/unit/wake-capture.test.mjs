import assert from 'node:assert/strict'
import test from 'node:test'
import { WakeCapture } from '../../src/client/wake-capture.mjs'

const settle = () => new Promise(resolve => setImmediate(resolve))
const pcm = (value, count = 1600) => new Int16Array(count).fill(value).buffer
const values = buffers => buffers.map(buffer => new Int16Array(buffer)[0])
function fixture(options = {}) {
  let now = 0, playing = false
  const hits = [], errors = [], outputs = []
  const engine = {
    processed: [], listens: 0, stops: 0, disposed: false, config: { threshold: 0.30 },
    async prepare(config) { this.config = config },
    async listen() { this.listens++; return true },
    stop() { this.stops++ },
    process(samples) { this.processed.push(samples.slice()); return true },
    dispose() { this.disposed = true },
  }
  const capture = new WakeCapture({
    engine, onWake: hit => hits.push(hit), onError: error => errors.push(error.message),
    playing: () => playing, now: () => now, ...options,
  })
  return {
    engine, capture, hits, errors, outputs, sink: buffer => outputs.push(buffer.slice(0)),
    time(value) { now = value }, playing(value) { playing = value },
  }
}

test('sleeping microphone stays local and defaults to 30s pre-roll with 40s continuation ceiling', async () => {
  const f = fixture()
  assert.equal(f.capture.ringLimit, 30 * 16000 * 2)
  assert.equal(f.capture.queueLimit, 40 * 16000 * 2)
  f.capture.feed(pcm(1)); assert.equal(f.engine.processed.length, 0)
  f.capture.active(f.sink); f.capture.feed(pcm(2))
  assert.deepEqual(values(f.outputs), [2])
  await f.capture.sleep(); f.time(600)
  f.capture.feed(pcm(3))
  assert.deepEqual(values(f.outputs), [2])
  assert.equal(f.engine.processed.length, 1)
  assert.equal(f.engine.processed[0][0], 3 / 32768)
  assert.equal(f.capture.phase, 'sleeping')
})

test('wake carries pre-roll + continuation with exact wake_context sample offsets and coalesced chunks', async () => {
  const f = fixture({ preRollSeconds: 0.2, maxBufferedSeconds: 1 })
  await f.capture.sleep(); f.time(600)
  const input = pcm(1)
  f.capture.feed(input); new Int16Array(input).fill(99)
  f.capture.feed(pcm(2)); f.capture.feed(pcm(3))
  assert.equal(f.capture.ringBytes, 6400) // 3200 samples (0.2s)
  f.engine.onWake({ keyword: 'duet', score: 0.44, detectedAt: 0.30, timestamps: [0.15, 0.25] })
  f.capture.feed(pcm(4)); f.capture.feed(pcm(5))
  assert.equal(f.hits.length, 1)
  assert.deepEqual(f.hits[0].wakeContext, {
    sample_rate: 16000,
    pre_roll_samples: 3200,
    wake_start_sample: 800,
    wake_end_sample: 2400,
    keyword: 'duet',
    score: 0.44,
    threshold: 0.30,
  })
  assert.deepEqual(f.outputs, [])
  f.capture.active(f.sink, { chunkBytes: 3200 }); f.capture.feed(pcm(6))
  assert.deepEqual(values(f.outputs), [2, 3, 4, 5, 6])
  assert.equal(f.capture.queueBytes, 0)
})

test('watermark chunked flush pauses above highWaterBytes and resumes cleanly in order', async () => {
  const f = fixture({ preRollSeconds: 1, maxBufferedSeconds: 2 })
  await f.capture.sleep(); f.time(600)
  for (let i = 1; i <= 4; i++) f.capture.feed(pcm(i, 1600)) // 4 * 3200 = 12800 bytes
  f.engine.onWake({ keyword: 'duet', score: 0.5 })
  let buffered = 0, throttleOnce = true
  f.capture.active(buf => {
    f.sink(buf)
    if (throttleOnce) { buffered += buf.byteLength; throttleOnce = false }
  }, { bufferedAmount: () => buffered, highWaterBytes: 6400, chunkBytes: 6400, delayMs: 15 })
  assert.equal(f.outputs.length, 1, 'stops once watermark is reached')
  assert.equal(f.outputs[0].byteLength, 6400)
  assert.equal(f.capture.flushing, true)
  f.capture.feed(pcm(5, 1600)) // arrives while paused: queued behind
  buffered = 0
  await new Promise(resolve => setTimeout(resolve, 45))
  assert.equal(f.capture.flushing, false)
  assert.equal(f.capture.queueBytes, 0)
  f.capture.dispose()
  const totalBytes = f.outputs.reduce((n, b) => n + b.byteLength, 0)
  assert.equal(totalBytes, 5 * 3200)
  const merged = new Int16Array(totalBytes / 2)
  let off = 0
  for (const b of f.outputs) { const a = new Int16Array(b); merged.set(a, off); off += a.length }
  assert.equal(merged[0], 1)
  assert.equal(merged[1600], 2)
  assert.equal(merged[3200], 3)
  assert.equal(merged[4800], 4)
  assert.equal(merged[6400], 5)
})

test('cancelWake discards buffered speech and rearms local KWS on wake failure', async () => {
  const f = fixture({ preRollSeconds: 0.5, maxBufferedSeconds: 1 })
  await f.capture.sleep(); f.time(600); f.capture.feed(pcm(1))
  f.engine.onWake({ keyword: 'duet', score: 0.4 })
  f.capture.feed(pcm(2))
  assert.equal(f.capture.phase, 'connecting')
  assert.equal(await f.capture.cancelWake(), true)
  assert.equal(f.capture.phase, 'sleeping')
  assert.equal(f.capture.armed, true)
  assert.equal(f.capture.queueBytes, 0)
})

test('ring trimming is sample-exact even when one frame exceeds the ring', async () => {
  const f = fixture({ preRollSeconds: 0.025 })
  await f.capture.sleep(); f.time(600)
  const source = new Int16Array(1600)
  for (let i = 0; i < source.length; i++) source[i] = i
  f.capture.feed(source.buffer)
  assert.equal(f.capture.ringBytes, 800)
  assert.equal(new Int16Array(f.capture.ring[0])[0], 1200)
  f.engine.onWake({ keyword: '小奏' }); f.capture.active(f.sink)
  assert.equal(f.outputs[0].byteLength, 800)
})

test('manual wake uploads no prior ambient audio and echo guard rearms cleanly', async () => {
  const f = fixture()
  await f.capture.sleep(); f.time(600); f.capture.feed(pcm(7))
  f.capture.manualWake(); f.capture.feed(pcm(8)); f.capture.active(f.sink)
  assert.deepEqual(values(f.outputs), [8])
  await f.capture.sleep(); f.time(1200); f.capture.feed(pcm(1))
  f.playing(true); f.engine.onWake({ keyword: '小奏' })
  assert.equal(f.hits.length, 0); assert.equal(f.capture.ringBytes, 0)
  f.playing(false); f.time(1300); f.capture.feed(pcm(3)); await settle()
  assert.equal(f.capture.armed, true)
})

test('wake ring and continuation limits must be finite and ordered', () => {
  for (const options of [{ preRollSeconds: NaN }, { maxBufferedSeconds: Infinity },
    { preRollSeconds: -1 }, { maxBufferedSeconds: 0 }, { preRollSeconds: 41 }]) {
    assert.throws(() => fixture(options), /configuration_invalid/)
  }
})

test('drifted sherpa-onnx timestamps over long sleep never leak stale pre-roll into model', async () => {
  // Reproduces real live bug: 17.44s pre-roll (279040 samples), sherpa-onnx reports timestamps [0.32, 0.52].
  const f = fixture({ preRollSeconds: 30, maxBufferedSeconds: 40 })
  await f.capture.sleep(); f.time(600)
  for (let i = 0; i < 218; i++) f.capture.feed(pcm(1, 1280)) // 218 * 1280 = 279040 samples (17.44s)
  assert.equal(f.capture.ringBytes, 279040 * 2)
  f.engine.onWake({ keyword: 'duet', score: 0.4445, detectedAt: 17.44, detectedSamples: 279040, timestamps: [0.32, 0.52] })
  assert.equal(f.hits.length, 1)
  assert.deepEqual(f.hits[0].wakeContext, {
    sample_rate: 16000,
    pre_roll_samples: 279040,
    wake_start_sample: 275840, // 279040 - 0.20s * 16000
    wake_end_sample: 279040,   // NOT 8320!
    keyword: 'duet',
    score: 0.4445,
    threshold: 0.30,
  })
})

test('in-flight audio captured after worker detection is preserved after wake_end_sample', async () => {
  const f = fixture({ preRollSeconds: 30, maxBufferedSeconds: 40 })
  await f.capture.sleep(); f.time(600)
  for (let i = 0; i < 219; i++) f.capture.feed(pcm(1, 1280)) // 219 * 1280 = 280320 samples (17.52s)
  // Worker detected at 279040 while 1 chunk (1280 samples = 80ms) of post-wake speech arrived in flight.
  f.engine.onWake({ keyword: 'duet', score: 0.5, detectedAt: 17.44, detectedSamples: 279040, timestamps: [0.32, 0.52] })
  assert.equal(f.hits.length, 1)
  assert.equal(f.hits[0].wakeContext.pre_roll_samples, 280320)
  assert.equal(f.hits[0].wakeContext.wake_end_sample, 279040)
  assert.equal(f.hits[0].wakeContext.wake_start_sample, 275840)
})
