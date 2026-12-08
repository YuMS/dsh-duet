import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { chromium } from 'playwright'

const settings = await readFile(new URL('../../src/client/settings.html', import.meta.url), 'utf8')
const section = settings.match(/<section class="panel" id="wake-settings"[\s\S]*?<\/section>/)[0]
// Verify strict copy constraints from user requirements
assert.ok(!section.includes('用于连续输入'), 'copy must not mention 连续输入与唤醒优化')
assert.ok(!section.includes('唤醒优化'), 'copy must not mention 唤醒优化')
assert.ok(!section.includes('手动点击'), 'copy must not mention 手动点击')
assert.ok(section.includes('唤醒前的一小段音频'), 'copy must disclose uploading a short clip before wake-up')
assert.match(settings, /<a href="#wake-settings"><span>休眠与唤醒<\/span><span class="new-badge" data-wake-new-badge>NEW<\/span><\/a>/, 'settings nav must show NEW badge on wake item')
assert.match(section, /<h2><span>休眠与唤醒<\/span><span class="new-badge" data-wake-new-badge>NEW<\/span><\/h2>/, 'wake section heading must show NEW badge')

const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] })
try {
  const context = await browser.newContext(), errors = []
  let modelReady = false, downloadStarted = false
  await context.route('http://localhost:19231/**', async route => {
    const req = route.request(), path = new URL(req.url()).pathname
    if (path === '/') {
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<meta charset="utf-8">${section}<script type="module">
        import {mountWakeSettings} from '/client/wake-settings.mjs';
        window.micRequests = 0;
        window.fakeEngines = [];
        class FakeEngine {
          constructor(opts){ this.opts=opts; fakeEngines.push(this); }
          async prepare(cfg){ this.cfg=cfg; return cfg; }
          async listen(){ this.listening=true; return true; }
          process(){}
          dispose(){ this.disposed=true; }
          emit(score){ this.opts.onWake({keyword:this.cfg.keyword, score}); }
        }
        window.AudioContext = class {
          audioWorklet={addModule:async()=>{}}; destination={};
          async resume(){} async close(){}
          createMediaStreamSource(){return {connect(x){return x},disconnect(){}}}
          createGain(){return {gain:{value:0},connect(x){return x},disconnect(){}}}
        };
        window.AudioWorkletNode = class { port={}; connect(x){return x} disconnect(){} };
        window.disposeWake = mountWakeSettings(document.getElementById('wake-settings'), {
          createEngine: opts => new FakeEngine(opts),
          getUserMedia: async () => { window.micRequests++; return { getTracks:()=>[{stop(){}}] }; },
          pollIntervalMs: 30,
        });
        window.mounted = true;
      </script>` })
    }
    if (path === '/duplex-control/api/voice/config') {
      return route.fulfill({ json: { nickname: '小奏' } })
    }
    if (path === '/duplex-control/api/wake/model') {
      return route.fulfill({ json: modelReady
        ? { ready: true, state: 'ready', downloaded_bytes: 13000000, total_bytes: 13000000, progress: 1, files: { 'encoder.onnx': 'a'.repeat(64) } }
        : downloadStarted
          ? { ready: false, state: 'downloading', downloaded_bytes: 6500000, total_bytes: 13000000, progress: 0.5, files: null }
          : { ready: false, state: 'idle', downloaded_bytes: 0, total_bytes: 13000000, progress: 0, files: null } })
    }
    if (path === '/duplex-control/api/wake/model/download') {
      downloadStarted = true
      setTimeout(() => { modelReady = true }, 80)
      return route.fulfill({ status: 202, json: { ready: false, state: 'downloading', downloaded_bytes: 1000000, total_bytes: 13000000, progress: 0.08, files: null } })
    }
    if (path === '/embedded-host') {
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<meta charset="utf-8"><a id="open" href="/embedded-frame">open</a><script type="module">
        import { bindSettingsLink } from '/client/transport.mjs';
        window.parentMicRequests = 0;
        window.parentMicStopped = 0;
        window.parentPort = null;
        Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: {
          async getUserMedia() {
            window.parentMicRequests++;
            return { getTracks: () => [{ stop() { window.parentMicStopped++; } }] };
          },
        } });
        window.AudioContext = class {
          audioWorklet = { addModule: async () => {} }; destination = {};
          async resume() {} async close() {}
          createMediaStreamSource() { return { connect(x) { return x }, disconnect() {} } }
          createGain() { return { gain: { value: 0 }, connect(x) { return x }, disconnect() {} } }
        };
        window.AudioWorkletNode = class { constructor() { this.port = {}; window.parentPort = this.port; } connect(x) { return x } disconnect() {} };
        bindSettingsLink(document.getElementById('open'), window, { embedded: true });
        window.hostReady = true;
      </script>` })
    }
    if (path === '/embedded-frame') {
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<meta charset="utf-8">${section}<script type="module">
        import { mountWakeSettings } from '/client/wake-settings.mjs';
        window.iframeMicRequests = 0;
        window.receivedFrames = [];
        window.failNextEngine = false;
        Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: {
          async getUserMedia() { window.iframeMicRequests++; throw new DOMException('Denied in subframe', 'NotAllowedError'); },
        } });
        class FakeEmbeddedEngine {
          constructor(opts) { this.opts = opts; }
          async prepare(cfg) { if (window.failNextEngine) { window.failNextEngine = false; throw Error('wake_wasm_failed'); } this.cfg = cfg; return cfg; }
          async listen() { this.listening = true; return true; }
          process(pcm) { if (pcm instanceof Float32Array) window.receivedFrames.push(pcm.length); }
          dispose() { this.disposed = true; }
        }
        window.disposeEmbeddedWake = mountWakeSettings(document.getElementById('wake-settings'), {
          createEngine: opts => new FakeEmbeddedEngine(opts),
          pollIntervalMs: 30,
        });
        window.embeddedReady = true;
      </script>` })
    }
    if (path === '/promo-host') {
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<meta charset="utf-8"><div id="controls" style="position:fixed;left:24px;bottom:24px">duet</div><script type="module">
        import { bindSettingsLink } from '/client/transport.mjs';
        import { mountWakePromo, shouldShowWakePromo } from '/client/wake-promo.mjs';
        window.shouldShow = shouldShowWakePromo;
        window.mountPromo = () => mountWakePromo({
          anchor: () => document.getElementById('controls'),
          onOpenSettings: () => {
            const link = document.createElement('a');
            link.href = '/duet/#wake-settings';
            bindSettingsLink(link, window, { embedded: true });
            link.click();
          },
        });
        window.promo = window.mountPromo();
        window.promoShown = window.promo.show();
        window.promoHostReady = true;
      </script>` })
    }
    if (path === '/duet/') {
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: settings })
    }
    if (path.startsWith('/duet/assets/')) {
      const rel = path.slice('/duet/assets/'.length)
      return route.fulfill({ contentType: 'text/javascript', body: await readFile(new URL('../../src/' + rel, import.meta.url), 'utf8') })
    }
    if (['/client/wake-settings.mjs', '/client/wake-promo.mjs', '/client/transport.mjs', '/shared/wake-preferences.mjs', '/shared/wake-phonemes.mjs', '/client/wake-engine.mjs', '/client/microphone.mjs', '/client/identity.mjs', '/shared/identity.mjs'].includes(path)) {
      return route.fulfill({ contentType: 'text/javascript', body: await readFile(new URL('../../src' + path, import.meta.url), 'utf8') })
    }
    return route.fulfill({ status: 404 })
  })
  const page = await context.newPage()
  page.on('pageerror', e => errors.push(e.message))
  await page.goto('http://localhost:19231/')
  await page.waitForFunction(() => window.mounted)

  const idle = page.locator('[data-wake-idle]')
  assert.equal(await idle.inputValue(), 'off')
  assert.equal(await page.evaluate(() => window.micRequests), 0)

  // Selecting 30s triggers automatic model download and unlocks calibration once ready
  await idle.selectOption('30000')
  await page.waitForFunction(() => !document.querySelector('[data-wake-calibration]').hidden)
  assert.equal(await page.locator('[data-wake-word-display]').textContent(), '小奏')
  assert.equal(await page.evaluate(() => window.micRequests), 0, 'enabling does not open mic before user clicks test')

  // Interactive calibration test: 0.10 threshold, shows per-call score, recommends threshold
  await page.locator('[data-wake-test]').click()
  await page.waitForFunction(() => window.fakeEngines.length === 1 && window.fakeEngines[0].listening)
  assert.equal(await page.evaluate(() => window.fakeEngines[0].cfg.threshold), 0.10)
  assert.equal(await page.evaluate(() => window.micRequests), 1)

  await page.evaluate(() => {
    window.fakeEngines[0].emit(0.42)
    window.fakeEngines[0].emit(0.38)
    window.fakeEngines[0].emit(0.45)
  })
  assert.equal(await page.locator('[data-wake-hit]').count(), 3)
  assert.match(await page.locator('[data-wake-recommend-text]').textContent(), /0\.30/)
  await page.locator('[data-wake-apply-recommend]').click()
  assert.equal(await page.locator('[data-wake-threshold-value]').textContent(), '0.30')
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('dsh-duet.wake.v1')).threshold), 0.30)

  await page.locator('[data-wake-test]').click()
  assert.equal(await page.evaluate(() => window.fakeEngines[0].disposed), true)
  await page.evaluate(() => window.disposeWake())

  // Embedded Desktop iframe: main-frame capture bridge bypasses subframe NotAllowedError,
  // handles cross-realm Float32Array, cleans up on dialog close, and separates engine errors.
  modelReady = true
  await page.goto('http://localhost:19231/embedded-host')
  await page.waitForFunction(() => window.hostReady)
  await page.locator('#open').click()
  const iframeEl = page.locator('dialog iframe')
  assert.equal(await iframeEl.getAttribute('allow'), 'microphone')
  const frame = page.frameLocator('dialog iframe')
  await frame.locator('[data-wake-calibration]').waitFor({ state: 'visible' })
  // Engine failure reports engine error, NOT microphone permission error
  const childFrame = page.frames().find(f => f.url().endsWith('/embedded-frame'))
  await childFrame.evaluate(() => { window.failNextEngine = true })
  await frame.locator('[data-wake-test]').click()
  await childFrame.waitForFunction(() => document.querySelector('[data-wake-status]')?.textContent?.includes('wake_wasm_failed'))
  assert.equal(await page.evaluate(() => window.parentMicRequests), 0)
  // Normal test uses parent main-frame capture bridge (never iframe's blocked getUserMedia)
  await frame.locator('[data-wake-test]').click()
  await page.waitForFunction(() => window.parentMicRequests === 1 && window.parentPort !== null)
  assert.equal(await childFrame.evaluate(() => window.iframeMicRequests), 0)
  await page.evaluate(() => { window.parentPort.onmessage({ data: new Float32Array(1600) }) })
  await childFrame.waitForFunction(() => window.receivedFrames.length === 1 && window.receivedFrames[0] === 1600)
  // Closing dialog automatically stops main-frame mic capture
  await page.locator('dialog button', { hasText: '关闭设置' }).click()
  await page.waitForFunction(() => window.parentMicStopped === 1)

  // Startup wake promo reminder: appears once when wake is off, jumps directly to #wake-settings with NEW badges
  await page.evaluate(() => { localStorage.removeItem('dsh-duet.wake-promo.v1'); localStorage.removeItem('dsh-duet.wake.v1') })
  await page.goto('http://localhost:19231/promo-host')
  await page.waitForFunction(() => window.promoHostReady)
  assert.equal(await page.evaluate(() => window.promoShown), true)
  const promo = page.locator('[data-duet-wake-promo]')
  assert.equal(await promo.isVisible(), true)
  assert.equal(await promo.locator('[data-wake-new-badge]').textContent(), 'NEW')
  await promo.locator('[data-wake-promo-open]').click()
  assert.equal(await promo.isVisible(), false)
  assert.equal(await page.evaluate(() => localStorage.getItem('dsh-duet.wake-promo.v1')), 'seen')
  const settingsFrame = page.frameLocator('dialog[data-duet-settings-dialog] iframe[data-duet-settings-frame]')
  await settingsFrame.locator('#wake-settings [data-wake-new-badge]').waitFor({ state: 'visible' })
  assert.equal(await settingsFrame.locator('.settings-nav a[href="#wake-settings"] [data-wake-new-badge]').textContent(), 'NEW')
  assert.equal(await settingsFrame.locator('.settings-nav a[href="#wake-settings"]').getAttribute('aria-current'), 'true')
  await page.locator('dialog button', { hasText: '关闭设置' }).click()
  // Re-mounting after dismissal or when wake is enabled must not re-show
  assert.equal(await page.evaluate(() => { const p = window.mountPromo(); const shown = p.show(); p.dispose(); return shown }), false)
  await page.evaluate(() => {
    localStorage.removeItem('dsh-duet.wake-promo.v1')
    localStorage.setItem('dsh-duet.wake.v1', JSON.stringify({ enabled: true, idleMs: 30000, threshold: 0.25, keyword: '' }))
  })
  assert.equal(await page.evaluate(() => { const p = window.mountPromo(); const shown = p.show(); p.dispose(); return shown }), false)

  assert.deepEqual(errors, [])
  console.log(JSON.stringify({ ok: true, download: true, calibration: true, recommended: 0.30, copyChecked: true, embeddedBridge: true, wakePromo: true }))
} finally { await browser.close() }
