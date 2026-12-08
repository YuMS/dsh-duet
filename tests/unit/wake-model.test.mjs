import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WakeModelManager } from '../../src/host/wake-model.mjs'

const sha = buf => createHash('sha256').update(buf).digest('hex')

function sampleModel() {
  const payloads = {
    'encoder.onnx': Buffer.from('fake-encoder-weights'),
    'decoder.onnx': Buffer.from('fake-decoder-weights'),
    'joiner.onnx': Buffer.from('fake-joiner-weights'),
    'tokens.txt': Buffer.from('<blk> 0\nD 1\n'),
  }
  const files = Object.fromEntries(Object.entries(payloads).map(([name, buf]) => [name, {
    modelscopePath: `onnx/${name}`,
    githubPath: `pkg/${name}`,
    bytes: buf.length,
    sha256: sha(buf),
  }]))
  return {
    payloads,
    model: {
      id: 'test-zh-en-model',
      license: 'Apache-2.0',
      precision: 'fp32',
      mirrors: { modelscope: 'https://ms.example/repo/', githubArchive: 'https://gh.example/model.tar.bz2' },
      files,
    },
  }
}

function streamBody(buf) {
  return new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(buf)); controller.close() },
  })
}

test('WakeModelManager downloads from ModelScope, verifies SHA-256, and serves immutable files', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'duet-wake-model-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { payloads, model } = sampleModel()
  const requested = []
  const manager = new WakeModelManager({
    model, dir,
    fetcher: async url => {
      requested.push(url)
      const name = Object.keys(payloads).find(k => url.endsWith(k))
      return new Response(streamBody(payloads[name]), { status: 200 })
    },
  })
  assert.equal((await manager.status()).ready, false)
  assert.equal(await manager.resolveModelFile('encoder.onnx'), null)
  await manager.download()
  await manager.inflight
  const status = await manager.status()
  assert.equal(status.ready, true)
  assert.equal(status.source, 'modelscope')
  assert.equal(status.progress, 1)
  assert.equal(requested.length, 4)

  const resolved = await manager.resolveModelFile('encoder.onnx', `?v=${model.files['encoder.onnx'].sha256}`)
  assert.match(resolved.cacheControl, /immutable/)
  assert.equal(await manager.resolveModelFile('../secret'), null)
})

test('WakeModelManager falls back to GitHub archive when ModelScope fails or corrupts checksum', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'duet-wake-model-gh-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { payloads, model } = sampleModel()
  const manager = new WakeModelManager({
    model, dir,
    fetcher: async url => {
      if (url.startsWith('https://ms.example/')) {
        return new Response(streamBody(Buffer.from('corrupt-bytes-wrong!')), { status: 200 })
      }
      return new Response(streamBody(Buffer.from('fake-tar-bz2')), { status: 200, headers: { 'content-length': '12' } })
    },
    extractTar: async (_archive, outDir) => {
      mkdirSync(join(outDir, 'pkg'), { recursive: true })
      for (const [name, buf] of Object.entries(payloads)) writeFileSync(join(outDir, 'pkg', name), buf)
    },
  })
  await manager.download()
  await manager.inflight
  const status = await manager.status()
  assert.equal(status.ready, true)
  assert.equal(status.source, 'github')
})
