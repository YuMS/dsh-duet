import assert from 'node:assert/strict'
import test from 'node:test'
import { diagnosticPayload, diagnosticFailure, browserOperatingSystem } from '../../src/shared/diagnostics.mjs'
import { ConnectionDiagnostics, DiagnosticOutbox } from '../../src/host/diagnostics.mjs'
import { mkdtempSync, readdirSync, statSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DuetState } from '../../src/shared/state.mjs'

test('voice avatar snapshots survive the diagnostic outbox with bounded structural fields', async () => {
  const avatar={protocol:'avatar_voice_v1',sequence:2,enabled:true,visible:true,presentation:'desktop'}
  const value={event:'browser.avatar_state',event_id:'avatar2',elapsed_ms:123,
    voice_session_id:'voice1',avatar_state:{...avatar,title:'private'}}
  assert.deepEqual(diagnosticPayload(value).avatar_state,avatar)
  assert.equal(diagnosticPayload({...value,avatar_state:{...avatar,visible:1}}).avatar_state,undefined)
  assert.equal(diagnosticPayload({...value,avatar_state:{...avatar,sequence:-1}}).avatar_state,undefined)
  let body
  const d=new ConnectionDiagnostics({client_trace_id:'owner',page_id:'page',voice_session_id:'real'},async(_url,opts)=>{
    body=JSON.parse(opts.body);return {ok:true}
  })
  d.add(value)
  d.offer({protocol:'client_diagnostics_v1',ticket:'test'},{},'wss://example.test/ws')
  await d.flush();clearTimeout(d.timer)
  assert.deepEqual(body.events[0].avatar_state,avatar)
  assert.equal(body.events[0].voice_session_id,'real')
  assert.equal(body.events[0].client_trace_id,'owner')
})

test('coarse browser OS detection works without collecting detailed user agent', () => {
  for (const [nav, expected] of [
    [{userAgentData:{platform:'Windows'},platform:'Win32'}, 'windows'],
    [{platform:'MacIntel',maxTouchPoints:0}, 'macos'],
    [{platform:'MacIntel',maxTouchPoints:5}, 'ios'],
    [{platform:'iPhone'}, 'ios'],
    [{platform:'Linux x86_64'}, 'linux'],
    [{platform:'Linux armv8l',userAgent:'Mozilla/5.0 (Linux; Android 14)'}, 'android'],
    [{platform:'Linux x86_64',userAgent:'Mozilla/5.0 (X11; CrOS x86_64)'}, 'chromeos'],
    [{userAgent:'Mozilla/5.0 (Windows NT 10.0)'}, 'windows'],
    [{}, 'unknown'], [null, 'unknown'],
  ]) assert.equal(browserOperatingSystem(nav),expected)
  assert.deepEqual(diagnosticPayload({event:'proxy.failed',client_os:'windows',host_os:'linux',
    user_agent:'private',os_version:'private'}),{event:'proxy.failed',client_os:'windows',host_os:'linux'})
  assert.equal(diagnosticPayload({event:'proxy.failed',client_os:'arbitrary text'}).client_os,'unknown')
})

test('OS metadata survives diagnostic upload and cannot be overridden by browser events', async () => {
  let body
  const d=new ConnectionDiagnostics({client_os:'windows',host_os:'linux'},async(_url,opts)=>{
    body=JSON.parse(opts.body);return {ok:true}
  })
  d.add({event:'proxy.failed',code:'test_error',host_os:'macos'})
  d.offer({protocol:'client_diagnostics_v1',ticket:'test'},{},'wss://example.test/ws')
  await d.flush(); clearTimeout(d.timer)
  assert.equal(body.events[0].client_os,'windows')
  assert.equal(body.events[0].host_os,'linux')
})

test('diagnostic whitelist removes content, devices, stack and credentials', () => {
  assert.equal(diagnosticPayload({event:'harness.rpc.request',message:'private'}),null)
  const row=diagnosticPayload({event:'browser.microphone_failed',event_id:'id',name:'NotAllowedError',phase:'permission',
    stack:'private',message:'private',device_id:'private',authorization:'secret',reason:'a private sentence',code:'/private/path',elapsed_ms:NaN})
  assert.deepEqual(row,{event:'browser.microphone_failed',event_id:'id',name:'NotAllowedError',reason:'unknown',phase:'permission'})
})

test('remote upload is capability-gated, bounded, deduplicated and best effort', async () => {
  const sent=[]
  const d=new ConnectionDiagnostics({mode:'online',client_trace_id:'trace'},async(url,opts)=>{
    sent.push({url,opts,body:JSON.parse(opts.body)});return {ok:true}
  })
  d.add({event:'browser.connection_close',event_id:'one',reason:'user_off'})
  await d.flush();assert.equal(sent.length,0,'old server never receives new requests')
  d.offer({protocol:'client_diagnostics_v1',ticket:'opaque'}, {authorization:'test-token'}, 'wss://voice.example/ws?secret=remove')
  d.add({event:'browser.connection_close',event_id:'one',reason:'user_off'})
  await d.flush();clearTimeout(d.timer);d.timer=null
  assert.equal(sent[0].url,'https://voice.example/client-diagnostics')
  assert.equal(sent[0].opts.headers.Authorization,'test-token')
  assert.equal(sent[0].opts.redirect,'error')
  assert.equal(sent[0].body.events.length,1)
  for(let i=0;i<200;i++)d.add({event:'browser.ws_error',event_id:'e'+i})
  assert.equal(d.count,96)
  clearTimeout(d.timer);d.timer=null
  d.fetcher=async()=>{throw Error('offline')}
  for(let i=0;i<3;i++){await d.flush();clearTimeout(d.timer);d.timer=null}
  assert.equal(d.failures,3)
})

test('close reasons distinguish switching, user stop, errors and unmount while retaining idle_release whitelist',async()=>{
  const reasons=[]
  let now=0
  const state=new DuetState({now:()=>now,connect:()=>({close:async d=>reasons.push(d),playing:()=>false})})
  await state.setMode('online');await state.setMode('tts_only');await state.setMode('off')
  await state.setMode('online');state.fail('microphone_unavailable');await state.retiring
  await state.setMode('tts_only');state.hidden=true;state.tick();now=61000;state.tick();await state.retiring
  await state.setMode('online');await state.dispose()
  assert.deepEqual(reasons.map(r=>r.reason),['mode_switch','user_off','error','mode_switch','unmount'])
  assert.equal(reasons[2].code,'microphone_unavailable')
  assert.equal(diagnosticPayload({event:'browser.connection_close',reason:'idle_release'}).reason,'idle_release')
})

test('failed terminal diagnostics survive restart and keep their idempotency IDs', async()=>{
  const root=mkdtempSync(join(tmpdir(),'duet-outbox-'))
  let box, recovered
  try {
    box=new DiagnosticOutbox({root,fetcher:async()=>{throw Error('offline')}})
    const d=new ConnectionDiagnostics({mode:'online'},box.fetcher,box)
    d.offer({protocol:'client_diagnostics_v1',ticket:'opaque'},{authorization:'test'},'https://unused.example/ws'.replace('https:','wss:'))
    d.add({event:'browser.connection_close',event_id:'terminal',reason:'user_off'})
    clearTimeout(d.timer);d.timer=null
    for(let i=0;i<4;i++){await d.flush();assert.ok(d.timer);clearTimeout(d.timer);d.timer=null}
    assert.equal(d.pending.length,1,'four transient failures must not drop the ending')
    const files=readdirSync(root).filter(n=>n.endsWith('.json'))
    assert.equal(files.length,1)
    if(process.platform!=='win32')assert.equal(statSync(join(root,files[0])).mode & 0o777,0o600)
    box.dispose()
    const sent=[]
    recovered=new DiagnosticOutbox({root,isOwnerAlive:()=>false,fetcher:async(_url,opts)=>{
      sent.push(JSON.parse(opts.body));return {ok:true,status:200}
    }})
    const restored=[...recovered.active][0]
    clearTimeout(restored.timer);restored.timer=null
    await restored.flush()
    assert.equal(sent[0].events[0].event_id,'terminal')
    assert.equal(sent[0].events[0].sequence,0)
    assert.equal(readdirSync(root).filter(n=>n.endsWith('.json')).length,0)
  } finally { box?.dispose();recovered?.dispose();rmSync(root,{recursive:true,force:true}) }
})

test('outbox expiry and permanent rejection stop retries',async()=>{
  const root=mkdtempSync(join(tmpdir(),'duet-outbox-'))
  let now=0
  const box=new DiagnosticOutbox({root,now:()=>now,fetcher:async()=>({ok:false,status:403})})
  try{
    const d=new ConnectionDiagnostics({},box.fetcher,box)
    d.offer({protocol:'client_diagnostics_v1',ticket:'opaque'},{authorization:''},'wss://example.test/ws')
    d.add({event:'proxy.browser_closed',code:1006})
    clearTimeout(d.timer);d.timer=null
    await d.flush()
    assert.equal(d.pending.length,0);assert.equal(d.timer,null)
    d.add({event:'proxy.upstream_closed',code:1006})
    clearTimeout(d.timer);d.timer=null
    now=7*60*60*1000
    await d.flush()
    assert.equal(d.pending.length,0)
    assert.equal(readdirSync(root).filter(n=>n.endsWith('.json')).length,0)
  }finally{box.dispose();rmSync(root,{recursive:true,force:true})}
})

test('normal telemetry cannot consume the terminal event reserve',()=>{
  const d=new ConnectionDiagnostics({})
  for(let i=0;i<100;i++)d.add({event:'browser.audio_ready',event_id:'ready'+i})
  assert.equal(d.count,80)
  d.add({event:'proxy.browser_closed',code:1006})
  assert.equal(d.count,81)
})

test('startup failure can upload without a voice ticket and survives host restart', async()=>{
  const root=mkdtempSync(join(tmpdir(),'duet-startup-outbox-'))
  let box,recovered
  const metadata={mode:'online',client_trace_id:'startup-test',page_id:'page',plugin_version:'0.3.5',
    host_version:'0.3.5',dsh_version:'0.2.2-alpha.3',host_kind:'desktop',client_os:'macos',host_os:'macos'}
  try {
    box=new DiagnosticOutbox({root,fetcher:async()=>{throw Error('offline')}})
    const d=new ConnectionDiagnostics(metadata,box.fetcher,box)
    d.arm({authorization:'test-auth'},'wss://example.test/ws?discard=1')
    d.add({event:'browser.connection_start'})
    await d.flush();assert.equal(d.attempts,0,'arming does not make an extra request on success')
    d.add({event:'proxy.failed',event_id:'failure',...diagnosticFailure(Error('cannot get property "llm" without inject'),'agent_prepare')})
    await d.flush();clearTimeout(d.timer);d.timer=null
    assert.equal(d.pending.length,2)
    assert.equal(readdirSync(root).length,1)
    box.dispose()
    const sent=[]
    recovered=new DiagnosticOutbox({root,isOwnerAlive:()=>false,fetcher:async(url,options)=>{
      sent.push({url,options,body:JSON.parse(options.body)});return {ok:true,status:200}
    }})
    const restored=[...recovered.active][0]
    clearTimeout(restored.timer);restored.timer=null
    await restored.flush()
    assert.equal(sent[0].url,'https://example.test/client-diagnostics')
    assert.equal(sent[0].body.ticket,undefined)
    assert.equal(sent[0].body.attempt.protocol,'duet_connection_attempt_v1')
    assert.equal(sent[0].body.attempt.dsh_version,metadata.dsh_version)
    assert.equal(sent[0].body.events[1].code,'dsh_dependency_unavailable')
    assert.equal(sent[0].body.events[1].phase,'agent_prepare')
    assert.equal(sent[0].body.events[1].event_id,'failure')
    assert.ok(!JSON.stringify(sent[0].body).includes('cannot get property'))
    assert.equal(readdirSync(root).length,0)
  } finally {box?.dispose();recovered?.dispose();rmSync(root,{recursive:true,force:true})}
})

test('normal voice diagnostics keep the signed ticket instead of creating an attempt',async()=>{
  let body
  const d=new ConnectionDiagnostics({mode:'tts_only',client_trace_id:'t',page_id:'p'},async(_url,options)=>{
    body=JSON.parse(options.body);return {ok:true}
  })
  d.arm({},'wss://default.example/ws')
  d.offer({protocol:'client_diagnostics_v1',ticket:'signed'},{},'wss://selected.example/ws')
  d.add({event:'proxy.failed',code:'test_error'})
  await d.flush();clearTimeout(d.timer)
  assert.equal(body.ticket,'signed');assert.equal(body.attempt,undefined)
})

test('wake failure subcodes survive diagnosticPayload on both browser.wake_failed and browser.connection_close', () => {
  const failed = diagnosticPayload({
    event: 'browser.wake_failed', event_id: 'wf1', code: 'wake_audio_backlog', name: 'Error', keyword: 'private',
  })
  assert.deepEqual(failed, { event: 'browser.wake_failed', event_id: 'wf1', code: 'wake_audio_backlog', name: 'Error' })
  const closed = diagnosticPayload({
    event: 'browser.connection_close', event_id: 'wc1', reason: 'error', code: 'wake_worker_error', mode_to: 'off',
  })
  assert.deepEqual(closed, {
    event: 'browser.connection_close', event_id: 'wc1', reason: 'error', code: 'wake_worker_error', mode_to: 'off',
  })
})
