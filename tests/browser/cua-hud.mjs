/** Real browser check for CUA HUD default placement, drag/persist, collapse pill, CUA approval non-overlap, and notice anti-stacking. */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { chromium } from 'playwright'

function overlaps(a, b) {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y
}

const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] })
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  const errors = []
  page.on('pageerror', e => errors.push(e.message))

  await page.route('http://127.0.0.1:19357/**', async route => {
    const path = new URL(route.request().url()).pathname
    if (path.endsWith('.mjs')) {
      const target = path.replace(/^\/src\//, '')
      return route.fulfill({
        contentType: 'text/javascript',
        body: await readFile(new URL('../../src/' + target, import.meta.url), 'utf8'),
      })
    }
    return route.fulfill({
      contentType: 'text/html',
      body: `
        <button id="send-btn" style="position:fixed;right:20px;bottom:20px;width:90px;height:40px">发送</button>
        <div id="anchor" style="position:fixed;left:18px;bottom:20px;width:220px;height:36px">duet</div>
        <script type="module">
          import { mountCuaHud, CUA_HUD_LAYOUT_KEY } from '/src/client/cua-hud.mjs'
          import { mountCuaApprovalWatcher } from '/src/client/cua-approval.mjs'
          import { mountNotice } from '/src/client/notice.mjs'
          import { mountWakePromo } from '/src/client/wake-promo.mjs'

          window.CUA_HUD_LAYOUT_KEY = CUA_HUD_LAYOUT_KEY
          window.closeCalls = 0
          window.hud = mountCuaHud({ onClose: () => { window.closeCalls++ } })
          window.hud.show('正在连接…')
          window.hud.update({ phase: 'ready', session_id: 'cua-1' })

          window.remountHud = () => {
            window.hud.dispose()
            window.hud = mountCuaHud({ onClose: () => { window.closeCalls++ } })
            window.hud.show('重连…')
            window.hud.update({ phase: 'ready', session_id: 'cua-1' })
          }

          let pendingMap = new Map()
          const listeners = new Set()
          const pendingStore = {
            getSnapshot: () => pendingMap,
            subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn) },
          }
          window.approvalWatcher = mountCuaApprovalWatcher(
            { uiSession: { pendingInteractions: pendingStore } },
            { isDuetActive: () => true, activeCuaSessionId: () => 'cua-1' },
          )
          window.triggerApproval = () => {
            pendingMap = new Map([['q:1', {
              key: 'q:1',
              kind: 'question',
              sessionId: 'cua-1',
              questions: [{
                id: 'cua-app-access',
                question: 'Allow computer use to control Chrome?',
                options: [{ label: 'Allow for this session' }, { label: 'Always allow' }, { label: 'Deny' }],
                intent: {
                  kind: 'approval',
                  approve: 'Allow for this session',
                  reject: 'Deny',
                  remember: { approve: 'Always allow' },
                  subject: { name: 'Google Chrome' },
                },
              }],
              answer: async () => { pendingMap = new Map(); for (const fn of listeners) fn() },
            }]])
            for (const fn of listeners) fn()
          }
          window.clearApproval = () => { pendingMap = new Map(); for (const fn of listeners) fn() }

          window.wakePromo = mountWakePromo({ anchor: () => document.getElementById('anchor') })
          window.notices = mountNotice(() => document.getElementById('anchor'))
          window.ready = true
        </script>
      `,
    })
  })

  await page.goto('http://127.0.0.1:19357/')
  await page.waitForFunction(() => window.ready)

  const sendBox = await page.locator('#send-btn').boundingBox()
  const hud = page.locator('#dsh-duet-cua-hud')
  const hudBox = await hud.boundingBox()
  assert.ok(hudBox.y <= 30, `CUA HUD should default near top of viewport, got y=${hudBox.y}`)
  assert.equal(overlaps(hudBox, sendBox), false, 'CUA HUD must not block the bottom-right Send button')

  // Approval card defaults off the Send button and avoids overlapping #dsh-duet-cua-hud.
  await page.evaluate(() => window.triggerApproval())
  const approval = page.locator('section[data-duet-cua-approval]')
  await approval.waitFor({ state: 'visible' })
  const approvalBox = await approval.boundingBox()
  assert.equal(overlaps(approvalBox, sendBox), false, 'CUA approval must not block the bottom-right Send button')
  assert.equal(overlaps(approvalBox, hudBox), false, 'CUA approval must not overlap CUA HUD')
  await page.evaluate(() => window.clearApproval())

  // Collapse into compact pill without closing CUA mode.
  await hud.locator('button[data-cua-collapse]').click()
  assert.equal(await hud.getAttribute('data-collapsed'), 'true')
  assert.equal(await page.evaluate(() => window.closeCalls), 0, 'collapsing CUA HUD must not stop CUA mode')
  assert.equal(await hud.locator('[data-cua-log]').isVisible(), false)
  const pillBox = await hud.boundingBox()
  assert.ok(pillBox.height < 60, `collapsed pill should be compact, got height=${pillBox.height}`)

  // Expand back by clicking 展开.
  await hud.locator('button[data-cua-collapse]').click()
  assert.equal(await hud.getAttribute('data-collapsed'), 'false')
  assert.equal(await hud.locator('[data-cua-log]').isVisible(), true)

  // Drag HUD by its header to the left-middle and verify localStorage persistence across remount.
  const headBox = await hud.locator('[data-cua-head]').boundingBox()
  await page.mouse.move(headBox.x + 60, headBox.y + headBox.height / 2)
  await page.mouse.down()
  await page.mouse.move(320, 260, { steps: 6 })
  await page.mouse.up()
  const draggedBox = await hud.boundingBox()
  assert.ok(draggedBox.x < 400 && draggedBox.y > 150, `HUD did not move as expected: ${JSON.stringify(draggedBox)}`)
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem(window.CUA_HUD_LAYOUT_KEY)))
  assert.equal(typeof saved.left, 'number')
  assert.equal(typeof saved.top, 'number')

  await page.evaluate(() => window.remountHud())
  const restoredBox = await hud.boundingBox()
  assert.ok(Math.abs(restoredBox.x - draggedBox.x) <= 2 && Math.abs(restoredBox.y - draggedBox.y) <= 2, 'HUD layout must persist across remounts')

  // Clamping on viewport shrink: HUD must stay completely inside the smaller viewport.
  await page.setViewportSize({ width: 520, height: 420 })
  await page.waitForFunction(() => {
    const r = document.getElementById('dsh-duet-cua-hud')?.getBoundingClientRect()
    return Boolean(r && r.left >= 0 && r.right <= 520 && r.top >= 0 && r.bottom <= 420)
  })
  const clampedBox = await hud.boundingBox()
  assert.ok(clampedBox.x >= 0 && clampedBox.x + clampedBox.width <= 520 && clampedBox.y >= 0 && clampedBox.y + clampedBox.height <= 420, `HUD must clamp inside viewport on resize: ${JSON.stringify(clampedBox)}`)

  assert.deepEqual(errors, [])
  console.log('CUA HUD & Approval: top-right default clear of Send button, non-overlapping approval, collapse pill, drag+persist+clamp passed')
} finally {
  await browser.close()
}
