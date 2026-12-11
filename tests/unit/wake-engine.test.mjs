import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { LocalWakeEngine } from '../../src/client/wake-engine.mjs'
import { resolveWakeKeyword } from '../../src/shared/wake-phonemes.mjs'

const fakeFiles = {
  'encoder.onnx': 'a'.repeat(64),
  'decoder.onnx': 'b'.repeat(64),
  'joiner.onnx': 'c'.repeat(64),
  'tokens.txt': 'd'.repeat(64),
}

class FakeWorker {
  constructor() { this.messages = []; this.terminated = false }
  postMessage(message, transfer) {
    this.messages.push({ message, transfer })
    if (message.type !== 'samples') queueMicrotask(() => this.reply(message.id, {
      keyword: message.keyword, threshold: message.threshold, phonemes: 'D UW0 EH1 T',
    }))
  }
  reply(id, value) { this.onmessage?.({ data: { id, ...value } }) }
  terminate() { this.terminated = true }
}
const flush = () => new Promise(resolve => setImmediate(resolve))

test('bilingual G2P resolves Chinese, English, multi-word, and mixed nicknames with safe Sherpa tags', () => {
  const dict = JSON.parse(readFileSync(new URL('../../assets/wake/pronunciations.json', import.meta.url), 'utf8'))
  dict.allowed = new Set(dict.tokens)
  const duet = resolveWakeKeyword('duet', dict)
  assert.equal(duet.keyword, 'duet')
  assert.equal(duet.phonemes, 'D UW0 EH1 T')
  const twoWord = resolveWakeKeyword('Hey Duet', dict)
  assert.equal(twoWord.tag, 'Hey_Duet')
  assert.ok(twoWord.phonemes.includes('D UW0 EH1 T'))
  const cn = resolveWakeKeyword('小奏', dict)
  assert.equal(cn.phonemes, 'x iǎo z òu')
  const mixed = resolveWakeKeyword('小D', dict)
  assert.equal(mixed.phonemes, 'x iǎo D IY1')
  assert.throws(() => resolveWakeKeyword('奏', dict), /wake_keyword_too_short/)
  assert.throws(() => resolveWakeKeyword('<script>', dict), /wake_keyword_invalid/)
})

test('wake engine forwards score and supports continuous calibration mode with debounce', async () => {
  let now = 1000
  const worker = new FakeWorker(), hits = []
  const engine = new LocalWakeEngine({
    createWorker: () => worker,
    modelFiles: fakeFiles,
    continuous: true,
    cooldownMs: 800,
    now: () => now,
    onWake: hit => hits.push(hit),
  })
  await engine.start({ keyword: 'duet', threshold: 0.10 })
  engine.feed(new Float32Array(1600))
  const first = worker.messages.at(-1).message
  worker.reply(first.id, { results: [{ keyword: 'duet', score: 0.42, detectedAt: 1.0, detectedSamples: 16000 }], samples: 16000 })
  await flush()
  assert.equal(hits.length, 1)
  assert.equal(hits[0].score, 0.42)
  assert.equal(hits[0].detectedSamples, 16000)
  assert.equal(engine.listening, true, 'continuous mode keeps listening')

  now = 1400 // within 800ms cooldown
  engine.feed(new Float32Array(1600))
  worker.reply(worker.messages.at(-1).message.id, { results: [{ keyword: 'duet', score: 0.40, detectedAt: 1.4 }], samples: 22400 })
  await flush()
  assert.equal(hits.length, 1, 'debounced duplicate within cooldown')

  now = 1900 // past cooldown
  engine.feed(new Float32Array(1600))
  worker.reply(worker.messages.at(-1).message.id, { results: [{ keyword: 'duet', score: 0.37, detectedAt: 1.9 }], samples: 30400 })
  await flush()
  assert.equal(hits.length, 2)
  assert.equal(hits[1].score, 0.37)
  engine.dispose()
})

test('single-shot wake engine stops on first hit and handles backlog/errors explicitly', async () => {
  const worker = new FakeWorker(), hits = [], errors = []
  const engine = new LocalWakeEngine({
    createWorker: () => worker,
    modelFiles: fakeFiles,
    onWake: hit => hits.push(hit),
    onError: e => errors.push(e.message),
  })
  assert.equal(engine.feed(new Float32Array(1600)), false)
  await engine.start({ keyword: 'duet', threshold: 0.25 })
  const input = new Float32Array(1600).fill(0.1)
  assert.equal(engine.feed(input), true)
  const frame = worker.messages.at(-1)
  assert.notEqual(frame.message.samples.buffer, input.buffer)
  worker.reply(frame.message.id, { results: [{ keyword: 'duet', score: 0.51, detectedAt: 1.2 }], samples: 19200 })
  await flush()
  assert.equal(hits.length, 1)
  assert.equal(hits[0].score, 0.51)
  assert.equal(engine.listening, false)
  assert.equal(engine.feed(input), false)
  assert.deepEqual(errors, [])
  engine.dispose()
  assert.equal(worker.terminated, true)
})

test('missing downloaded model rejects prepare with wake_model_not_downloaded', async () => {
  const engine = new LocalWakeEngine({
    fetchModelStatus: async () => ({ ready: false, state: 'idle', files: null }),
  })
  await assert.rejects(engine.prepare(), /wake_model_not_downloaded/)
  engine.dispose()
})

test('wake engine distinguishes wake_audio_backlog, wake_worker_error, and propagates worker errorName', async () => {
  const worker1 = new FakeWorker(), errs1 = []
  const e1 = new LocalWakeEngine({
    createWorker: () => worker1,
    modelFiles: fakeFiles,
    onError: err => errs1.push({ message: err.message, name: err.name }),
  })
  await e1.start({ keyword: 'duet', threshold: 0.25 })
  // Exceed 2s (32000 samples) backlog without worker replying
  e1.feed(new Float32Array(20000))
  assert.equal(e1.feed(new Float32Array(20000)), false)
  assert.deepEqual(errs1, [{ message: 'wake_audio_backlog', name: 'Error' }])
  e1.dispose()

  const worker2 = new FakeWorker(), errs2 = []
  const e2 = new LocalWakeEngine({
    createWorker: () => worker2,
    modelFiles: fakeFiles,
    onError: err => errs2.push({ message: err.message, name: err.name }),
  })
  await e2.start({ keyword: 'duet', threshold: 0.25 })
  worker2.onerror()
  assert.deepEqual(errs2, [{ message: 'wake_worker_error', name: 'Error' }])
  e2.dispose()

  const worker3 = new FakeWorker(), errs3 = []
  const e3 = new LocalWakeEngine({
    createWorker: () => worker3,
    modelFiles: fakeFiles,
    onError: err => errs3.push({ message: err.message, name: err.name }),
  })
  await e3.start({ keyword: 'duet', threshold: 0.25 })
  e3.feed(new Float32Array(1600))
  const msg = worker3.messages.at(-1).message
  worker3.reply(msg.id, { error: 'wake_stream_initialization_failed', errorName: 'RangeError' })
  await flush()
  assert.deepEqual(errs3, [{ message: 'wake_stream_initialization_failed', name: 'RangeError' }])
  e3.dispose()
})
