/** Actual mountDuet/audio/state; devices, DSH and every network message are fixtures. */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { chromium } from 'playwright'

const origin = 'http://127.0.0.1:19379'
const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] })
try {
  const context = await browser.newContext({ viewport: { width: 1000, height: 700 } })
  const errors = [], diagnostics = [], unexpected = []
  await context.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname
    if (!request.url().startsWith(origin)) { unexpected.push(request.url()); return route.abort() }
    if (path === '/duet/assets/client/avatar.mjs') return route.fulfill({ contentType: 'text/javascript', body: `
      export function mountAvatar({state, requestWake}) {
        window.voiceState=state;
        window.avatarRequestWake=requestWake;
        return {snapshot:()=>({enabled:false,visible:false,presentation:'off'}), presentation:()=>({mode:'off'}),
          syncToggle(){}, dispose(){}, cancelInput(){}, event(){}, localState(){}, inputWritten(){}};
      }` })
    if (path === '/duet/assets/client/wake-engine.mjs') return route.fulfill({ contentType: 'text/javascript', body: `
      export class LocalWakeEngine {
        constructor(){window.localWake=this;this.listening=false;this.frames=[];this.prepareCount=0;this.config=null}
        async prepare(options){this.options=options;this.config=options;this.prepareCount++;return options}
        async listen(){this.listening=true;this.frames=[];return true}
        process(pcm){if(this.listening)this.frames.push([...pcm]);return this.listening}
        stop(){this.listening=false}
        dispose(){this.stop();this.disposed=true}
        trigger(score=0.44){if(this.listening){this.listening=false;this.onWake({keyword:this.options.keyword,score,detectedAt:0.3,timestamps:[0.15,0.25]})}}
      }` })
    if (path.endsWith('.mjs')) return route.fulfill({ contentType: 'text/javascript',
      body: await readFile(new URL('../../src/' + path.replace('/duet/assets/', ''), import.meta.url), 'utf8') })
    if (path.includes('/api/')) {
      if (path.endsWith('/voice/diagnostic')) diagnostics.push(request.postDataJSON())
      const json = path.endsWith('/voice/config') ? { work_mode: 'direct', work_mode_choice_version: 1, nickname: 'duet' }
        : path.endsWith('/wake/model') ? { ready: true, state: 'ready', files: { 'encoder.onnx': 'a'.repeat(64) } }
        : path.endsWith('/sessions') ? { sessions: [{ session_id: 's1', label: '工作草稿', running: false }] }
        : path.endsWith('/results') ? { current_cursor: 0, next_cursor: 0, results: [] }
        : path.endsWith('/health') ? { focus_epoch: 'fixture', result_cursor: 0 }
        : path.endsWith('/requests') ? { requests: [] } : {}
      return route.fulfill({ json })
    }
    return route.fulfill({ contentType: 'text/html', body: `<!doctype html>
      <div id="sidebar" style="width:340px"><span id="dsh-duet-entry"></span></div>
      <script type="module">
        localStorage.setItem('dsh-duplex-tutorial-v1','dismissed');
        localStorage.setItem('dsh-duet.data-upload-consent.v3','accepted');
        window.sockets=[];window.tracks=[];window.captureNodes=[];window.getUserMediaCalls=0;window.oscillators=0;
        window.draft={draft:'用户没发送的草稿',draftRev:1,phase:'plain'};
        window.inputListeners=[];window.sessionListeners=[];
        class Track extends EventTarget {readyState='live';muted=false;stop(){this.readyState='ended'}}
        Object.defineProperty(navigator,'mediaDevices',{configurable:true,value:{
          async getUserMedia(){getUserMediaCalls++;const track=new Track();tracks.push(track);
            return {getTracks:()=>[track],getAudioTracks:()=>[track]}}
        }});
        const param=()=>({value:0,setValueAtTime(){},linearRampToValueAtTime(){},exponentialRampToValueAtTime(){},cancelScheduledValues(){}});
        class Node extends EventTarget {
          constructor(){super();this.gain=param();this.frequency=param();this.port={};}
          connect(other){return other} disconnect(){} start(){}
          stop(){queueMicrotask(()=>this.onended?.())}
        }
        class AC extends EventTarget {
          state='running';sampleRate=48000;baseLatency=.01;destination=new Node();audioWorklet={addModule:async()=>{}};
          get currentTime(){return performance.now()/1000} resume(){this.state='running';return Promise.resolve()} close(){this.state='closed';return Promise.resolve()}
          createMediaStreamSource(){return new Node()} createGain(){return new Node()} createOscillator(){oscillators++;return new Node()}
          createBuffer(channels,length,rate){return {getChannelData:()=>new Float32Array(length),duration:length/rate}}
          createBufferSource(){const node=new Node();node.start=()=>setTimeout(()=>node.onended?.(),100);return node}
        }
        window.AudioContext=AC;
        window.AudioWorkletNode=class extends Node{constructor(){super();captureNodes.push(this)}};
        window.emitPCM=(value,length=1280)=>{
          const pcm=new Int16Array(length).fill(value);captureNodes.at(-1)?.port.onmessage?.({data:pcm.buffer});
        };
        class WS extends EventTarget {
          static OPEN=1;static CLOSED=3;static CLOSING=2;readyState=1;bufferedAmount=0;sent=[];
          constructor(url){super();this.url=String(url);this.mode=new URL(url).searchParams.get('mode');this.id='fixture-'+sockets.length;sockets.push(this);
            setTimeout(()=>{this.onopen?.();if(this.mode)this.created()},0)}
          receive(value){return this.onmessage?.({data:JSON.stringify(value)})}
          created(){return this.receive({type:'session.created',session:{id:this.id,config:{sleep_protocol:'sleep_standby_v1',idle_sleep_ms:30000}}})}
          send(value){
            if(value instanceof ArrayBuffer){
              const arr=new Int16Array(value);
              const chunks=[];for(let i=0;i<arr.length;i+=1280)chunks.push(arr[i]);
              this.sent.push({pcm:chunks});return
            }
            const message=JSON.parse(value);this.sent.push(message);
            if(!this.mode&&['harness.sync.subscribe','harness.sync.heartbeat','harness.sync.refresh'].includes(message.type))
              queueMicrotask(()=>this.receive({type:'harness.sync.snapshot',protocol:'harness_sync_v1',epoch:'fixture',cursor:0,
                sessions:[{session_id:'s1',label:'工作草稿',running:false}],results:[],health:{focus_epoch:'fixture',result_cursor:0}}));
          }
          close(){if(this.readyState===3)return;this.readyState=3;this.dispatchEvent(new Event('close'));this.onclose?.({code:1000,reason:'duet_client_close',wasClean:true})}
        }
        window.WebSocket=WS;
        window.voiceSockets=()=>sockets.filter(s=>s.mode);
        window.latestVoice=()=>voiceSockets().at(-1);
        const input={state:{getSnapshot:()=>({...draft}),subscribe:fn=>{inputListeners.push(fn);return()=>inputListeners.splice(inputListeners.indexOf(fn),1)}},setDraft:text=>{draft.draft=text;draft.draftRev++}};
        const ctx={
          sessions:{list:{getSnapshot:()=>({current:'s1',byId:{s1:{updatedAt:1}}}),subscribe:fn=>{sessionListeners.push(fn);return()=>sessionListeners.splice(sessionListeners.indexOf(fn),1)}},scope:id=>({id})},
          workspaces:{list:{getSnapshot:()=>({phase:'ready',items:[{workspaceId:'workspace-1',sessionIds:['s1']}]}),subscribe:()=>()=>{}}},
          uiSession:{pendingInteractions:{getSnapshot:()=>new Map()}},conversation:{input:{for:()=>input}},
        };
        const {mountDuet}=await import('/duet/assets/client/browser.mjs');window.dispose=mountDuet(ctx);window.mounted=true;
      </script>` })
  })
  const page = await context.newPage()
  page.on('pageerror', error => errors.push(error.message))
  await page.clock.install()
  await page.goto(origin)
  await page.waitForFunction(() => window.mounted)
  const step = async ms => { await page.clock.fastForward(ms); await page.waitForTimeout(40) }
  const state = () => page.evaluate(() => ({
    mode: voiceState().mode, sleeping: voiceState().sleeping, ready: voiceState().ready,
    waking: voiceState().waking, wakeEnabled: voiceState().wakeEnabled,
    prepareCount: localWake.prepareCount, oscillators,
    sockets: voiceSockets().map(s => ({
      mode: s.mode, closed: s.readyState === 3,
      pcm: s.sent.filter(e => e.pcm).flatMap(e => e.pcm),
      controls: s.sent.filter(e => !e.pcm),
    })),
    mic: getUserMediaCalls, tracks: tracks.map(t => t.readyState),
  }))
  const click = async kind => { await page.locator('[data-voice=' + kind + ']').click(); await step(100) }

  // Enable wake while off: lazy loading MUST NOT prepare worker before online!
  await page.evaluate(async () => {
    const { saveWakePreferences } = await import('/duet/assets/shared/wake-preferences.mjs')
    saveWakePreferences({ enabled: true, idleMs: 30_000, threshold: 0.30 })
  })
  await step(50)
  assert.equal((await state()).prepareCount, 0, 'lazy WASM loading skips prepare while voice is off')

  await click('mic')
  await page.waitForFunction(() => voiceState().ready)
  assert.equal((await state()).prepareCount, 1)
  assert.equal((await state()).sockets.length, 1)
  assert.equal(await page.locator('[data-duet-connection-hint]').isVisible(), true, 'connection hint shows once on initial online connect')
  const oscAfterConnect = (await state()).oscillators
  await page.evaluate(() => emitPCM(11))
  assert.deepEqual((await state()).sockets[0].pcm, [11])

  // Cloud-authoritative sleep on the SAME single WebSocket!
  await page.evaluate(() => latestVoice().receive({ type: 'session.sleep', reason: 'interaction_idle', idle_ms: 30_000 }))
  await step(600)
  const asleep = await state()
  assert.equal(asleep.sockets.length, 1, 'sleep never opens a second socket')
  assert.equal(asleep.sleeping, true)
  assert.equal(asleep.waking, false)
  assert.equal(asleep.oscillators, oscAfterConnect, 'entering sleep has zero sound effects')
  assert.equal(await page.locator('[data-wake-sleep]').isVisible(), true)
  assert.equal(await page.locator('[data-duet-connection-hint]').isVisible(), false, 'sleep hides connection hint')

  await page.evaluate(() => { emitPCM(21); emitPCM(22) })
  assert.deepEqual((await state()).sockets[0].pcm, [11], 'sleep PCM stays local')

  // First wake fails quota: avatar stays sleeping on the same socket, re-arms local KWS
  await page.evaluate(() => { localWake.trigger(0.41); emitPCM(23) })
  await step(50)
  assert.equal((await state()).sleeping, true)
  assert.equal((await state()).waking, true)
  const firstWake = (await state()).sockets[0].controls.find(m => m.type === 'session.wake')
  assert.equal(firstWake.reason, 'wake_word')
  assert.equal(firstWake.wake_context.keyword, 'duet')
  await page.evaluate(id => latestVoice().receive({ type: 'session.wake_failed', wake_id: id, code: 'capacity_exhausted', retryable: true }), firstWake.wake_id)
  await step(600)
  assert.equal((await state()).sleeping, true)
  assert.equal((await state()).waking, false)

  // Second wake succeeds on the SAME socket, uploads pre-roll + continuation, silent (no chime)!
  await page.evaluate(() => { emitPCM(31); emitPCM(32); localWake.trigger(0.46); emitPCM(33) })
  await step(50)
  const secondWake = (await state()).sockets[0].controls.filter(m => m.type === 'session.wake').at(-1)
  await page.evaluate(id => latestVoice().receive({ type: 'session.woken', wake_id: id }), secondWake.wake_id)
  await step(50)
  const awake = await state()
  assert.equal(awake.sockets.length, 1, 'entire lifecycle uses ONE WebSocket')
  assert.equal(awake.sleeping, false)
  assert.equal(awake.waking, false)
  assert.equal(awake.oscillators, oscAfterConnect, 'waking has zero sound effects')
  assert.deepEqual(awake.sockets[0].pcm, [11, 31, 32, 33])
  assert.equal(await page.locator('[data-wake-sleep]').isVisible(), false)
  assert.equal(await page.locator('[data-duet-connection-hint]').isVisible(), false, 'wake-word wake never re-shows connection hint')

  // Manual tap-to-wake from avatar uploads zero pre-roll
  await page.evaluate(() => latestVoice().receive({ type: 'session.sleep', reason: 'interaction_idle', idle_ms: 30_000 }))
  await step(600)
  await page.evaluate(() => { emitPCM(41); avatarRequestWake() })
  await step(50)
  const manualWake = (await state()).sockets[0].controls.filter(m => m.type === 'session.wake').at(-1)
  assert.equal(manualWake.reason, 'manual_wake')
  assert.equal(manualWake.wake_context, undefined)
  await page.evaluate(id => latestVoice().receive({ type: 'session.woken', wake_id: id }), manualWake.wake_id)
  await step(50)
  assert.deepEqual((await state()).sockets[0].pcm, [11, 31, 32, 33], 'manual wake does not upload ambient pre-roll')
  assert.equal(await page.locator('[data-duet-connection-hint]').isVisible(), false, 'manual wake never re-shows connection hint')

  await click('mic')
  assert.equal((await state()).mode, 'off')
  assert.deepEqual((await state()).tracks, ['ended'])
  await page.evaluate(() => dispose())
  await step(100)
  assert.deepEqual(errors, [])
  assert.deepEqual(unexpected, [])
  assert.ok(diagnostics.some(row => row.event === 'browser.interaction_sleep'))
  assert.ok(diagnostics.some(row => row.event === 'browser.wake_detected'))
  assert.ok(diagnostics.some(row => row.event === 'browser.wake_woken'))
  console.log('Single-connection sleep_standby_v1: lazy worker, silent sleep/wake, wake_failed recovery, exact PCM handoff, manual wake and cleanup passed')
} finally { await browser.close() }
