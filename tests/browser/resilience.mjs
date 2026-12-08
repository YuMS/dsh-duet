/** Integration fixture: every request and audio device is fake; no user sessions. */
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {chromium} from 'playwright'
const browser=await chromium.launch({headless:true,args:['--no-sandbox']})
try {
  const context=await browser.newContext({viewport:{width:800,height:600}})
  let configHang=false,pollFail=false,configRequests=0,pollRequests=0
  const diagnostics=[]
  await context.route('http://127.0.0.1:19361/**',async route=>{
    const path=new URL(route.request().url()).pathname
    if(path==='/duet/assets/client/avatar.mjs')return route.fulfill({contentType:'text/javascript',body:`export function mountAvatar({onStateChange}) {
      let value={enabled:false,visible:false,presentation:'off'};
      window.setAvatarState=next=>{value=next;onStateChange(next)};
      return {snapshot:()=>value,presentation:()=>({mode:value.presentation}),syncToggle(){},dispose(){},cancelInput(){},event(){},localState(){}};
    }`})
    if(path==='/duet/assets/client/audio.mjs')return route.fulfill({contentType:'text/javascript',body:'export const AUDIO_STOP_PROTOCOL="audio_stop_candidates_v1"; export class DuetAudio {prepare(){return Promise.resolve()}startMic(send,failed,report){window.captureFailed=failed;report({event:"browser.microphone_granted"});report({event:"browser.capture_started"});send(new ArrayBuffer(2560));return Promise.resolve()}stop(){}event(){}progress(){}playing(){return false}connectedChime(){}}'})
    if(path.endsWith('.mjs'))return route.fulfill({contentType:'text/javascript',body:await readFile(new URL('../../src/'+path.replace('/duet/assets/',''),import.meta.url),'utf8')})
    if(path.includes('/api/')){
      if(path.endsWith('/voice/diagnostic'))diagnostics.push(route.request().postDataJSON())
      if(path.endsWith('/voice/config')){configRequests++;if(configHang)return}
      if(path.endsWith('/sessions')){pollRequests++;if(pollFail)return route.fulfill({status:503,json:{}})}
      const body=path.endsWith('/voice/config')?{work_mode:'direct',work_mode_choice_version:1}:path.endsWith('/sessions')?{sessions:[]}:path.endsWith('/results')?{current_cursor:0,next_cursor:0,results:[]}:path.endsWith('/health')?{focus_epoch:'fixture'}:{}
      return route.fulfill({json:body})
    }
    return route.fulfill({contentType:'text/html',body:`<div id="sidebar" style="position:absolute;bottom:20px;left:0;width:80px;overflow:hidden;transform:translateZ(0)"><span id="dsh-duet-entry"></span></div><script type="module">
      localStorage.setItem('dsh-duplex-tutorial-v1','dismissed');localStorage.setItem('dsh-duet.data-upload-consent.v3','accepted');
      window.hasWorkspace=true;window.ws=[];window.listeners=[];
      class WS extends EventTarget {static OPEN=1;static CLOSED=3;static CLOSING=2;readyState=1;bufferedAmount=0;constructor(){super();ws.push(this);this.id='voice-'+ws.length;setTimeout(()=>{this.onopen?.();this.onmessage?.({data:JSON.stringify({type:'session.created',session:{id:this.id}})})},0)}send(){}close(){this.readyState=3;this.dispatchEvent(new Event('close'));this.onclose?.({code:1000,reason:'',was_clean:true})}};window.WebSocket=WS;
      const ctx={sessions:{list:{getSnapshot:()=>({current:null,byId:{}}),subscribe:f=>{listeners.push(f);return()=>listeners.splice(listeners.indexOf(f),1)}},scope:()=>null},workspaces:{list:{getSnapshot:()=>({phase:'ready',items:hasWorkspace?[{id:'fixture'}]:[]})}},uiSession:{pendingInteractions:{getSnapshot:()=>new Map()}},conversation:{}};
      const {mountDuet}=await import('/duet/assets/client/browser.mjs');window.dispose=mountDuet(ctx);
    </script>`})
  })
  const page=await context.newPage(),errors=[];page.on('pageerror',e=>errors.push(e.message))
  await page.clock.install();await page.goto('http://127.0.0.1:19361/');await page.locator('#dsh-duet-entry').waitFor()
  const mode=()=>page.locator('#dsh-duet-controls').getAttribute('data-mode')
  const step=async ms=>{await page.clock.runFor(ms);await page.waitForTimeout(30)}
  await page.evaluate(()=>{hasWorkspace=false});await page.locator('#dsh-duet-entry').hover();await page.locator('[data-voice=speaker]').click()
  const notice=page.locator('[data-duet-notice]')
  await step(100)
  assert.equal(await mode(),'tts_only','input mode supports Ungrouped without registered workspaces')
  await page.evaluate(()=>setAvatarState({enabled:true,visible:true,presentation:'desktop'}));await step(20)
  await page.evaluate(()=>setAvatarState({enabled:false,visible:false,presentation:'off'}));await step(20)
  await page.locator('[data-voice=speaker]').click();await step(100)
  await page.evaluate(()=>{hasWorkspace=true})
  const beforeIdle=pollRequests;for(let i=0;i<10;i++)await step(1000)
  assert.ok(pollRequests-beforeIdle<=3,'off mode should poll at most every 5 seconds')
  const beforeEvent=pollRequests;await page.evaluate(()=>listeners.forEach(f=>f()));await step(1000);await step(1000)
  assert.ok(pollRequests>beforeEvent,'DSH state change should wake polling')
  configHang=true;await page.locator('#dsh-duet-entry').hover();await page.locator('[data-voice=speaker]').click()
  while(configRequests<1)await page.waitForTimeout(10)
  await page.locator('#dsh-duet-entry').hover();await page.locator('[data-voice=speaker]').click();configHang=false
  await page.locator('#dsh-duet-entry').hover();await page.locator('[data-voice=speaker]').click();await step(100)
  await page.waitForFunction(()=>document.querySelector('[data-voice=speaker]').getAttribute('aria-busy')==='false')
  assert.equal(await mode(),'tts_only','cancelled fetch must not keep the voice lock')
  pollFail=true;await step(1100);assert.equal(await mode(),'tts_only','one 503 must not close voice')
  pollFail=false;await step(1100);assert.equal(await mode(),'tts_only')
  pollFail=true;for(let i=0;i<18;i++)await step(1000)
  assert.equal(await mode(),'off','sustained sync failure must terminate safely');pollFail=false
  configHang=true;await page.locator('#dsh-duet-entry').hover();await page.locator('[data-voice=speaker]').click();await step(11000)
  await page.waitForFunction(()=>document.querySelector('#dsh-duet-controls').dataset.mode==='off')
  assert.match(await notice.innerText(),/连接超时/);configHang=false
  await page.locator('#dsh-duet-entry').hover();await page.locator('[data-voice=mic]').click();await step(100)
  await page.waitForFunction(()=>Boolean(window.captureFailed))
  assert.equal(await mode(),'online')
  await page.evaluate(()=>setAvatarState({enabled:true,visible:true,presentation:'web'}));await step(20)
  await page.evaluate(()=>captureFailed('microphone_disconnected'))
  assert.equal(await mode(),'off');assert.match(await notice.innerText(),/麦克风已断开/)
  await page.evaluate(()=>dispose());assert.equal(await notice.count(),0)
  await page.waitForTimeout(100)
  for(const event of ['browser.audio_prepare_started','browser.microphone_started','browser.microphone_granted','browser.capture_started','browser.first_input_audio','browser.capture_failed'])assert.ok(diagnostics.some(d=>d.event===event),event)
  assert.ok(diagnostics.some(d=>d.event==='browser.connection_close'&&d.reason==='error'&&d.code==='microphone_disconnected'))
  assert.ok(diagnostics.some(d=>d.event==='browser.connection_close'&&d.reason==='user_off'))
  assert.ok(diagnostics.some(d=>d.event==='browser.open_failed'&&d.phase==='configuration'))
  const timeout=diagnostics.find(d=>d.event==='browser.connection_close'&&d.code==='voice_start_timeout')
  assert.ok(timeout)
  assert.ok(diagnostics.some(d=>d.event==='browser.connection_start'&&d.client_trace_id===timeout.client_trace_id),
    'an attempt is recorded even when configuration fails before WebSocket creation')
  assert.ok(diagnostics.filter(d=>d.event==='browser.first_input_audio').every(d=>d.bytes===2560&&d.elapsed_ms>=0))
  for(const mode of ['online','tts_only']){
    const starts=diagnostics.filter(d=>d.event==='browser.connection_start'&&d.mode===mode)
    assert.ok(starts.length)
    for(const start of starts){
      assert.equal(start.avatar_state.sequence,0)
      const rows=diagnostics.filter(d=>d.client_trace_id===start.client_trace_id&&d.avatar_state).sort((a,b)=>a.avatar_state.sequence-b.avatar_state.sequence)
      assert.ok(rows.some(d=>d.event==='browser.connection_close'))
      assert.deepEqual(rows.map(d=>d.avatar_state.sequence),rows.map((_,i)=>i))
      const ids=new Set(rows.map(d=>d.voice_session_id).filter(Boolean));assert.ok(ids.size<=1)
    }
    assert.ok(diagnostics.some(d=>d.mode===mode&&d.event==='browser.avatar_state'&&d.avatar_state.visible&&d.voice_session_id))
  }
  assert.deepEqual(errors,[])
  console.log('Resilience: cancelled startup, timeout, poll retry/recovery/failure, idle polling, event wake, capture fault, unclipped notices passed')
}finally{await browser.close()}
