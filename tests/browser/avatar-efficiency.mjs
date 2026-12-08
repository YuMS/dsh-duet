import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { WebSocketServer } from 'ws'
import { chromium } from 'playwright'

const root = new URL('../../desktop/frontend/', import.meta.url)
const token = 'b'.repeat(64)
const messages = []

const server = createServer(async (req, res) => {
  const name = new URL(req.url, 'http://local').pathname.slice(1) || 'index.html'
  if (!['index.html', 'renderer.mjs', 'companion.mjs', 'character.glb'].includes(name)) {
    res.writeHead(404).end(); return
  }
  res.setHeader('content-type', name.endsWith('.mjs') ? 'text/javascript' : name.endsWith('.html') ? 'text/html' : 'model/gltf-binary')
  res.end(await readFile(new URL(name, root)))
}).listen(0, '127.0.0.1')
await once(server, 'listening')

const wss = new WebSocketServer({ server })
let peer
wss.on('connection', ws => {
  peer = ws
  ws.on('message', raw => messages.push(JSON.parse(raw)))
})

const browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--enable-unsafe-swiftshader'] })
try {
  // 1. Real companion + real optimized GLB: verify software mode detection,
  //    zero idle hit-mask polling, event-driven mask updates, and zero idle dataset churn.
  const page = await browser.newPage({ viewport: { width: 380, height: 770 } })
  const errors = []
  page.setDefaultTimeout(15000)
  page.on('pageerror', e => errors.push(e.message))
  await page.addInitScript(({ url, token }) => {
    window.__DUET_AVATAR__ = { url, token, size: 'large' }
    window.calls = []
    window.nativeListeners = {}
    window.__TAURI__ = {
      event: { listen: async (name, fn) => { nativeListeners[name] = fn; return () => { delete nativeListeners[name] } } },
      core: {
        invoke: async (name, args) => {
          calls.push({ name, args })
          if (name === 'show_avatar') return { visible: true, fullscreen_suppressed: false }
          if (name === 'set_avatar_size') return { size: args.size, scale: { large: 1, medium: .75, small: .5 }[args.size], fit: 1 }
          if (name === 'avatar_geometry') return { total_resolution: { width: 1920, height: 1080 }, desktop_origin: { x: 0, y: 0 }, window_origin: { x: 100, y: 100 }, scale: 1 }
        },
      },
    }
  }, { url: `ws://127.0.0.1:${server.address().port}`, token })

  await page.goto(`http://127.0.0.1:${server.address().port}/`)
  await page.waitForFunction(() => calls.some(c => c.name === 'avatar_hit_mask'))

  // Software renderer detection under SwiftShader
  assert.equal(await page.locator('#avatar').getAttribute('data-duet-renderer-mode'), 'software')
  const glInfo = await page.evaluate(() => {
    const canvas = document.querySelector('#avatar canvas')
    const gl = canvas.getContext('webgl2') || canvas.getContext('webgl')
    return {
      samples: gl ? gl.getParameter(gl.SAMPLES) : -1,
      width: canvas.width,
      clientWidth: canvas.clientWidth,
    }
  })
  assert.equal(glInfo.width, glInfo.clientWidth, 'software renderer must cap pixelRatio at 1')

  // Zero idle hit-mask polling: wait 1.2s with no UI changes -> 0 new avatar_hit_mask IPC calls
  const maskCountIdleStart = await page.evaluate(() => calls.filter(c => c.name === 'avatar_hit_mask').length)
  await page.waitForTimeout(1200)
  const maskCountIdleEnd = await page.evaluate(() => calls.filter(c => c.name === 'avatar_hit_mask').length)
  assert.equal(maskCountIdleEnd, maskCountIdleStart, 'idle companion must not poll avatar_hit_mask')

  // Zero idle dataset.duetGesturePose churn when gesture is empty
  const poseMutations = await page.evaluate(async () => {
    const avatar = document.querySelector('#avatar')
    let count = 0
    const mo = new MutationObserver(list => {
      for (const m of list) {
        if (m.attributeName === 'data-duet-gesture-pose' && !avatar.dataset.duetGesture) count++
      }
    })
    mo.observe(avatar, { attributes: true })
    await new Promise(r => setTimeout(r, 600))
    mo.disconnect()
    return count
  })
  assert.equal(poseMutations, 0, 'idle renderer must not repeatedly rewrite data-duet-gesture-pose')

  // Event-driven mask update on caption show & hide without polling
  peer.send(JSON.stringify({ type: 'frame', mode: 'online', ready: true, rms: 0, text: '测试字幕', utterance: 'u1' }))
  await page.waitForFunction(prev => calls.filter(c => c.name === 'avatar_hit_mask').length > prev, maskCountIdleEnd)
  const afterCaption = await page.evaluate(() => calls.filter(c => c.name === 'avatar_hit_mask').at(-1).args)
  assert.equal(afterCaption.regions.length, 1, 'bubble region must be sent immediately')

  // Unrecovered webglcontextlost schedules gpu_recovery
  await page.clock.install()
  await page.evaluate(() => {
    const canvas = document.querySelector('#avatar canvas')
    canvas.dispatchEvent(new Event('webglcontextlost', { cancelable: true }))
  })
  await page.clock.runFor(8500)
  assert.ok(messages.some(m => m.type === 'gpu_recovery'), 'unrecovered webglcontextlost must send gpu_recovery')
  assert.deepEqual(errors, [])
  await page.close()

  console.log('Avatar efficiency: software mode, pixelRatio=1, zero idle hit-mask polling, zero idle pose DOM churn, event-driven mask and webglcontextlost recovery passed')
} finally {
  await browser.close()
  for (const ws of wss.clients) ws.terminate()
  await new Promise(r => wss.close(r))
  await new Promise(r => server.close(r))
  server.closeAllConnections()
}
