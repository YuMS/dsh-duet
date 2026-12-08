import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { chromium } from 'playwright'

// Real rebuilt WASM in Chromium loading zh-en-3M FP32 files into MEMFS.
const modelDir = process.env.DUET_WAKE_MODEL_DIR || '/tmp/duet-wake-zh-en'
const englishFixture = process.env.DUET_WAKE_EN_FIXTURE || '/tmp/duet-wake-zh-en-gh/sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20/test_wavs/en_0.wav'
const root = new URL('../../', import.meta.url)
const manifest = JSON.parse(await readFile(new URL('assets/wake/manifest.json', root), 'utf8'))
const modelFiles = Object.fromEntries(Object.entries(manifest.model.files).map(([k, v]) => [k, v.sha256]))

const server = createServer(async (req, res) => {
  try {
    const path = new URL(req.url, 'http://127.0.0.1').pathname
    if (path === '/') { res.setHeader('Content-Type', 'text/html'); res.end('<!doctype html><title>Isolated wake test</title>'); return }
    let target
    if (path === '/fixture-en.wav' && existsSync(englishFixture)) target = englishFixture
    else if (path === '/duplex-control/api/wake/model') {
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ ready: true, state: 'ready', files: modelFiles }))
      return
    }
    else if (/^\/duet\/wake\/model\/(encoder\.onnx|decoder\.onnx|joiner\.onnx|tokens\.txt)$/.test(path)) {
      target = `${modelDir}/${path.split('/').at(-1)}`
    }
    else if (/^\/duet\/assets\/client\/wake-(engine\.mjs|worker\.js)$/.test(path)) target = new URL('src/client/' + path.split('/').at(-1), root)
    else if (/^\/duet\/wake\/(manifest\.json|pronunciations\.json|vendor\/(sherpa-onnx-kws\.js|sherpa-onnx-wasm-kws-main\.(js|wasm)))$/.test(path)) {
      target = new URL('assets/wake/' + path.slice('/duet/wake/'.length), root)
    }
    else { res.writeHead(404).end(); return }
    res.setHeader('Content-Type', path.endsWith('.wasm') ? 'application/wasm' : /\.(mjs|js)$/.test(path) ? 'text/javascript' : path.endsWith('.json') ? 'application/json' : 'application/octet-stream')
    res.end(await readFile(target))
  } catch { res.writeHead(500).end() }
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const origin = `http://127.0.0.1:${server.address().port}`
const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] })
try {
  const page = await browser.newPage(), external = [], errors = []
  page.on('request', req => { if (!req.url().startsWith(origin)) external.push(req.url()) })
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(origin)
  const loaded = await page.evaluate(async () => {
    const { LocalWakeEngine } = await import('/duet/assets/client/wake-engine.mjs')
    window.wakeErrors = []; window.wakeHits = []
    window.engine = new LocalWakeEngine({ onWake: hit => wakeHits.push(hit), onError: error => wakeErrors.push(error.message) })
    const en = await engine.prepare({ keyword: 'duet', threshold: 0.25 })
    await engine.listen(); engine.feed(new Float32Array(1600)); engine.stop()
    const twoWord = await engine.prepare({ keyword: 'Hey Duet', threshold: 0.25 })
    const cn = await engine.prepare({ keyword: '小奏', threshold: 0.25 })
    const mixed = await engine.prepare({ keyword: '小D', threshold: 0.25 })
    return { en, twoWord, cn, mixed }
  })
  assert.equal(loaded.en.keyword, 'duet')
  assert.equal(loaded.en.phonemes, 'D UW0 EH1 T')
  assert.equal(loaded.twoWord.keyword, 'Hey Duet')
  assert.equal(loaded.cn.keyword, '小奏')
  assert.equal(loaded.mixed.keyword, '小D')

  if (existsSync(englishFixture)) {
    await page.evaluate(async () => {
      await engine.prepare({ keyword: 'light up', threshold: 0.10 })
      await engine.listen()
      const context = new AudioContext({ sampleRate: 16000 })
      const buffer = await context.decodeAudioData(await (await fetch('/fixture-en.wav')).arrayBuffer())
      const pcm = new Float32Array(buffer.length + 16000)
      pcm.set(buffer.getChannelData(0))
      await context.close()
      for (let i = 0; i < pcm.length && engine.listening; i += 1600) {
        engine.feed(pcm.subarray(i, i + 1600))
        await new Promise(resolve => setTimeout(resolve, 15))
      }
    })
    await page.waitForFunction(() => wakeHits.length > 0, { timeout: 15000 })
    const hit = await page.evaluate(() => wakeHits[0])
    assert.equal(hit.keyword, 'light up')
    assert.ok(hit.score > 0.5 && hit.score <= 1, `expected real acoustic score, got ${hit.score}`)
  }

  const result = await page.evaluate(async () => {
    engine.stop()
    let tooShort = '', invalid = ''
    try { await engine.prepare({ keyword: '奏' }) } catch (e) { tooShort = e.message }
    try { await engine.prepare({ keyword: '<script>' }) } catch (e) { invalid = e.message }
    engine.dispose()
    return { tooShort, invalid, errors: wakeErrors, listening: engine.listening, worker: !!engine.worker }
  })
  assert.equal(result.tooShort, 'wake_keyword_too_short')
  assert.equal(result.invalid, 'wake_keyword_invalid')
  assert.equal(result.listening, false); assert.equal(result.worker, false)
  assert.deepEqual(result.errors, []); assert.deepEqual(external, []); assert.deepEqual(errors, [])
  console.log('Local bilingual WASM wake: MEMFS load, zh/en/mixed G2P, score output, instant stream switch and teardown passed')
} finally { await browser.close(); await new Promise(resolve => server.close(resolve)) }
