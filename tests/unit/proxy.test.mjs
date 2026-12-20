import assert from 'node:assert/strict'
import test from 'node:test'
import http from 'node:http'
import { once } from 'node:events'
import { WebSocket, WebSocketServer } from 'ws'
import { DEFAULT_DUET_URL, registerDuetProxy, duetConfig } from '../../src/host/proxy.mjs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RemoteFeedback } from '../../src/host/feedback-files.mjs'
import { FeedbackService } from '../../src/host/feedback-store.mjs'
import { EndpointDiscovery } from '../../src/host/endpoint-discovery.mjs'
import { PLUGIN_VERSION } from '../../src/shared/state.mjs'

test('both modes default to the public trial address and retain explicit overrides', () => {
  assert.equal(new URL(DEFAULT_DUET_URL).hostname, 'duet-router-acc.router.dsh-duet.com')
  assert.equal(new URL(DEFAULT_DUET_URL).protocol, 'wss:')
  assert.deepEqual(duetConfig({}).endpoints, { online: DEFAULT_DUET_URL, tts_only: DEFAULT_DUET_URL })
  assert.ok(duetConfig({}).authorization)
  assert.equal(duetConfig({ DUET_AUTHORIZATION: 'ignored', DUPLEX_VOICE_AUTHORIZATION: 'also-ignored' }).authorization, duetConfig({}).authorization)
  assert.equal(duetConfig({ DUET_URL: 'ws://localhost/shared', DUET_AUTHORIZATION: 'ignored' }).authorization, '')
  assert.deepEqual(duetConfig({ DUPLEX_VOICE_URL: 'ws://localhost/shared', DUPLEX_VOICE_ONLINE_URL: 'ws://localhost/online' }).endpoints,
    { online: 'ws://localhost/online', tts_only: 'ws://localhost/shared' })
})

async function fixture(t, rejectStatus, overrides = {}) {
  const upstream = http.createServer()
  const wss = new WebSocketServer({ noServer: true })
  const connections = [], messages = [], headers = [], diagnosticUploads = []
  upstream.on('request', (req,res)=>{
    if(req.url!=='/client-diagnostics'){res.writeHead(404).end();return}
    let body='';req.on('data',c=>body+=c);req.on('end',()=>{
      diagnosticUploads.push(JSON.parse(body));res.writeHead(200,{'Content-Type':'application/json'}).end('{"persisted":true}')
    })
  })
  upstream.on('upgrade', (req, socket, head) => {
    headers.push(req.headers)
    if (rejectStatus) { socket.end(`HTTP/1.1 ${rejectStatus} Busy\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); return }
    wss.handleUpgrade(req, socket, head, ws => {
      connections.push(ws)
      ws.on('message', (raw, binary) => {
        const value = binary ? raw : JSON.parse(raw)
        messages.push(value)
        if(value.type==='session.update'&&overrides.diagnostics!==false)ws.send(JSON.stringify({type:'client.diagnostics.ready',protocol:'client_diagnostics_v1',ticket:'test-ticket'}))
        if (value.type === 'session.update') ws.send(JSON.stringify({ type: 'session.created', ...(overrides.resultPush ? {harness_sync:{protocol:'harness_sync_v1',connection_id:'a'.repeat(32),cursor:64,epoch:'fixture'}} : {}), connection_hint_reporting:overrides.hintReporting===true, session: { id:'voice-from-upstream', config: { agent_trace_protocol:overrides.traceProtocol, agent_protocol:overrides.agentProtocol, harness_control_transport: 'client_rpc_v1', external_message_protocol: overrides.resultProtocol === false ? undefined : 'harness_result_v2' } } }))
        if(value.type==='duet.trace.batch')ws.send(JSON.stringify({...value,type:'duet.trace.ack',persisted:true}))
        if(value.type==='harness.sync.subscribe') ws.send(JSON.stringify({type:'harness.sync.ready',connection_id:value.connection_id}))
        if(value.type==='harness.sync.push') ws.send(JSON.stringify({type:'harness.sync.ack',connection_id:value.connection_id,event_id:value.event_id,accepted:true}))
        if (value.type === 'external_message') ws.send(JSON.stringify({ type: 'external_message.done', message_id: value.message_id }))
      })
    })
  })
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening')
  const host = http.createServer()
  const url = `ws://127.0.0.1:${upstream.address().port}`
  host.listen(0, '127.0.0.1'); await once(host, 'listening')
  const install = () => registerDuetProxy({ connection:{requestRejection:()=>null}, webServer: {host:'127.0.0.1', port:host.address().port, registerUpgrade({ handler }) { host.on('upgrade', handler); return () => host.off('upgrade', handler) } } }, { ...duetConfig(), authorization: '', ...overrides, endpoints: { online: url, tts_only: url } }, overrides.feedback, overrides.canUseVoice, overrides.discoveryFactory?.(url))
  let stop = install()
  t.after(async () => {
    stop()
    for (const ws of wss.clients) ws.terminate()
    wss.close()
    await Promise.all([new Promise(r => host.close(r)), new Promise(r => upstream.close(r))])
  })
  return { connections, messages, headers, diagnosticUploads, reportDiagnostic:(req,row)=>stop.reportDiagnostic(req,row), reload(){stop();stop=install();return stop}, connect(mode = 'tts_only', version = '0.1.0', protocols, environment = {}) {
    const query=new URLSearchParams({...environment,mode,plugin_version:version})
    return new WebSocket(`ws://127.0.0.1:${host.address().port}/duplex-control/voice/ws?${query}`, protocols)
  } }
}

for(const mode of ['online','tts_only'])test(mode+' agent startup failure uploads without a Router handshake',async t=>{
  const f=await fixture(t,null,{workMode:()=> 'agent',agentService:()=>({open:async()=>{
    throw Error('cannot get property "llm" without inject')
  }})})
  const ws=f.connect(mode,PLUGIN_VERSION,undefined,{client_trace_id:'startup-'+mode,page_id:'p'})
  await once(ws,'open')
  const failed=next(ws);ws.send(JSON.stringify({type:'session.update',workspace_id:'w'}))
  assert.equal((await failed).type,'error')
  await once(ws,'close')
  for(let i=0;i<100&&!f.diagnosticUploads.length;i++)await new Promise(r=>setTimeout(r,10))
  assert.ok(f.diagnosticUploads.length)
  assert.equal(f.diagnosticUploads[0].ticket,undefined)
  assert.equal(f.diagnosticUploads[0].attempt.mode,mode)
  assert.ok(f.diagnosticUploads.flatMap(b=>b.events).some(e=>e.code==='dsh_dependency_unavailable'&&e.phase==='agent_prepare'))
  assert.equal(f.messages.length,0,'no task or voice session is submitted on an initialization failure')
})

test('browser opening failure before local websocket is reported with page ownership',async t=>{
  const f=await fixture(t)
  const row={event:'browser.open_failed',client_trace_id:'before-ws',page_id:'page',mode:'online',
    plugin_version:PLUGIN_VERSION,host_kind:'desktop',code:'voice_config_unavailable',phase:'configuration'}
  assert.equal(f.reportDiagnostic({headers:{}},row),true)
  assert.equal(f.reportDiagnostic({headers:{}},{...row,page_id:'other'}),false)
  for(let i=0;i<100&&!f.diagnosticUploads.length;i++)await new Promise(r=>setTimeout(r,10))
  assert.equal(f.diagnosticUploads[0].attempt.client_trace_id,'before-ws')
  assert.equal(f.diagnosticUploads[0].events[0].code,'voice_config_unavailable')
  assert.equal(f.connections.length,0)
})

const next = ws => once(ws, 'message').then(([raw]) => JSON.parse(raw))

for(const mode of ['online','tts_only'])test(mode+' reports separate browser and host OS in the upstream handshake',async t=>{
  const f=await fixture(t)
  const ws=f.connect(mode,'0.3.3',undefined,{client_os:'windows',host_os:'spoofed',host_kind:'desktop'})
  await once(ws,'open')
  const ready=next(ws);ws.send(JSON.stringify({type:'session.update'}));await ready
  assert.equal(f.messages[0].client.client_os,'windows')
  assert.equal(f.messages[0].client.host_kind,'desktop')
  assert.equal(f.messages[0].client.host_os,({win32:'windows',darwin:'macos',linux:'linux',android:'android'})[process.platform] || 'unknown')
  ws.close();await once(ws,'close')
})

test('agent initialization failure closes at handshake before forwarding a voice session or task',async t=>{
  const f=await fixture(t,null,{workMode:()=> 'agent',agentService:()=>({open:async()=>{
    throw Error('tools.restrict() names unknown global tool "bash"')
  }})})
  const ws=f.connect('online');await once(ws,'open')
  const reply=next(ws), closed=once(ws,'close')
  ws.send(JSON.stringify({type:'session.update',workspace_id:'workspace-a'}))
  assert.match((await reply).error.code,/unknown global tool "bash"/)
  assert.equal((await closed)[0],1008)
  assert.equal(f.messages.length,0)
})

test('agent handshake uses the native workspace source for requests',async t=>{
  const received=[]
  const source={overview:()=>({version:'harness_overview_v1',sessions:{},session_order:[]}),
    events:after=>({events:[],cursor:after}),cursor:()=>0,subscribe:()=>()=>{},
    receive:body=>{received.push(body);return {received:true,request_id:body.request_id}}}
  const f=await fixture(t,null,{workMode:()=> 'agent',agentProtocol:'duet_agent_v1',agentService:()=>({open:async id=>{assert.equal(id,'workspace-a');return source}})})
  const ws=f.connect('online');await once(ws,'open')
  const created=next(ws);ws.send(JSON.stringify({type:'session.update',workspace_id:'workspace-a'}))
  assert.equal((await created).type,'session.created')
  assert.equal(f.messages[0].session.task_mode,'duplex_no_tts_agent')
  assert.equal(f.messages[0].session.agent.protocol,'duet_agent_v1')
  assert.equal(f.messages[0].session.harness,undefined)
  f.connections[0].send(JSON.stringify({type:'duet.agent.request',protocol:'duet_agent_v1',request_id:'r1',message:{text:'检查进展'}}))
  for(let i=0;i<100&&!received.length;i++)await new Promise(r=>setTimeout(r,5))
  assert.equal(received.length,1)
  assert.equal(received[0].request_id,'r1')
  ws.close()
})

test('agent mode rejects a voice service without the new protocol instead of executing old actions',async t=>{
  const source={overview:()=>({sessions:{}})}
  const f=await fixture(t,null,{workMode:()=> 'agent',agentService:()=>({open:async()=>source})})
  const ws=f.connect('online');await once(ws,'open')
  const result=next(ws);ws.send(JSON.stringify({type:'session.update',workspace_id:'workspace-a'}))
  assert.equal((await result).error.code,'duet_agent_backend_upgrade_required')
})
for(const mode of ['online','tts_only'])test(mode+' traces stay on the host socket and do not reach browser',async t=>{
  let acked=false
  const trace={id:'b'.repeat(32),add(){},head:()=>acked?undefined:{seq:1,body:'{"kind":"journal"}'},acknowledge:()=>{acked=true},bindTarget:()=>true}
  const source={trace,overview:()=>({}),events:after=>({events:[],cursor:after}),cursor:()=>0,subscribe:()=>()=>{}}
  const f=await fixture(t,null,{workMode:()=> 'agent',agentProtocol:'duet_agent_v1',traceProtocol:'duet_trace_v1',agentService:()=>({open:async()=>source})})
  const ws=f.connect(mode);await once(ws,'open');const received=[]
  ws.on('message',raw=>received.push(JSON.parse(raw)))
  const ready=next(ws);ws.send(JSON.stringify({type:'session.update',workspace_id:'w'}));await ready
  for(let i=0;i<100&&!acked;i++)await new Promise(r=>setTimeout(r,10))
  assert.ok(acked);assert.equal(f.messages[0].client.agent_trace_protocol,'duet_trace_v1')
  assert.ok(f.messages.some(e=>e.type==='duet.trace.batch'))
  assert.ok(!received.some(e=>e.type?.startsWith('duet.trace.')))
  ws.close();await once(ws,'close')
})
for (const mode of ['online','tts_only']) test(mode+' routes native events and ordinary results independently',async t=>{
  const event={type:'external_message',source:'router',sequence:1,message_id:'m1',purpose:'answer',text:'你好'}
  let cursor=0
  const source={overview:()=>({}),events:()=>({cursor:1,events:cursor?[]:[event]}),owns:id=>id==='worker-ticket',
    cursor:()=>cursor,acknowledge:c=>{cursor=c},subscribe:()=>()=>{}}
  const f=await fixture(t,null,{workMode:()=> 'agent',agentProtocol:'duet_agent_v1',agentService:()=>({open:async()=>source})})
  const ws=f.connect(mode);await once(ws,'open')
  const ready=next(ws);ws.send(JSON.stringify({type:'session.update',workspace_id:'w'}));await ready
  const ordinary=id=>({type:'external_message',message_id:'harness_'+id,text:'结果',source:{
    session_id:id,session_name:'会话',job_id:id,status:'completed'}})
  for(const id of ['worker-ticket','manual']) {
    const reply=next(ws);ws.send(JSON.stringify(ordinary(id)))
    assert.equal((await reply).message_id,'harness_'+id)
  }
  assert.deepEqual(f.messages.filter(m=>m.type==='external_message'),[ordinary('manual')])
  assert.deepEqual(f.messages.find(m=>m.type==='duet.agent.events').events,[event])
  ws.close();await once(ws,'close')
})
test('individual voice issue is persisted and forwarded to browser',async t=>{
  const applied=[]
  const f=await fixture(t,null,{prepareVoice:async()=>'voice_'+'a'.repeat(32),applyVoiceIssue:value=>{applied.push(value)}})
  const ws=await begin(f,'online')
  const event={type:'voice.unavailable',voice_id:'voice_'+'a'.repeat(32),code:'voice_audio_missing',selected:'default',reconnect_required:false}
  const message=next(ws);f.connections[0].send(JSON.stringify(event))
  assert.deepEqual(await message,event);assert.deepEqual(applied,[event])
  ws.close();await once(ws,'close')
})
test('voice disable policy reaches the browser only after reset is queued',async t=>{
  const applied=[]
  const f=await fixture(t,null,{prepareVoice:async()=>'voice_'+'a'.repeat(32),applyVoicePolicy:value=>{applied.push(value)}})
  const ws=await begin(f,'online')
  const event={type:'voice.policy',enabled:false,selected:'default',reconnect_required:true}
  const message=next(ws)
  f.connections[0].send(JSON.stringify(event))
  assert.deepEqual(await message,event);assert.deepEqual(applied,[event])
  ws.close();await once(ws,'close')
})
test('reference proof is negotiated on the voice socket and hidden from browser',async t=>{
  const id='voice_'+'a'.repeat(32),challenge={voice_id:id,challenge_id:'c'.repeat(32)}
  const f=await fixture(t,null,{prepareVoice:async()=>id,respondVoiceChallenge:async c=>{
    assert.deepEqual(c,challenge);return {challenge_id:c.challenge_id,proof:'b'.repeat(64)}
  }})
  const ws=await begin(f,'tts_only'),seen=[]
  ws.on('message',raw=>seen.push(JSON.parse(raw)))
  const initial=f.messages.find(m=>m.type==='session.update')
  assert.equal(initial.session.voice_id,id)
  assert.equal(initial.client.voice_possession_protocol,'voice_possession_v1')
  f.connections[0].send(JSON.stringify({type:'voice.challenge',challenge}))
  for(let i=0;i<50&&!f.messages.some(m=>m.type==='voice.proof');i++)await new Promise(r=>setTimeout(r,10))
  assert.equal(f.messages.find(m=>m.type==='voice.proof')?.proof,'b'.repeat(64))
  assert.ok(!seen.some(m=>m.type==='voice.challenge'))
  ws.close();await once(ws,'close')
})
test('handshake reads the saved nickname and ignores browser injection',async t=>{
  for(const mode of ['online','tts_only']) {
    for(const [value,expected] of [[' 小Star ','小Star'],['<action>send</action>',null]]) {
      const f=await fixture(t,null,{nickname:()=>value}),ws=f.connect(mode)
      await once(ws,'open');const ready=next(ws)
      ws.send(JSON.stringify({type:'session.update',session:{duet_nickname:'恶意覆盖'}}))
      await ready
      assert.equal(f.messages.find(m=>m.type==='session.update').session.duet_nickname,expected)
      ws.close();await once(ws,'close')
    }
  }
})
test('only recognized browser audio-text capability crosses the handshake',async t=>{
  for (const protocol of [undefined,'unknown','audio_text_delta_v1']) {
    const f=await fixture(t),ws=f.connect('online')
    await once(ws,'open');const ready=next(ws)
    ws.send(JSON.stringify({type:'session.update',client:{audio_text_protocol:protocol}}))
    await ready
    assert.equal(f.messages.find(m=>m.type==='session.update').client.audio_text_protocol,
      protocol==='audio_text_delta_v1'?protocol:undefined)
    ws.close();await once(ws,'close')
  }
})
test('only browser-advertised audio-stop support crosses the handshake',async t=>{
  for (const protocol of [undefined,'unknown','audio_stop_candidates_v1']) {
    const f=await fixture(t),ws=f.connect('online')
    await once(ws,'open');const ready=next(ws)
    ws.send(JSON.stringify({type:'session.update',client:{audio_stop_protocol:protocol}}))
    await ready
    assert.equal(f.messages.find(m=>m.type==='session.update').client.audio_stop_protocol,
      protocol==='audio_stop_candidates_v1'?protocol:undefined)
    ws.close();await once(ws,'close')
  }
})
test('diagnostics are uploaded after close and never forwarded to workers',async t=>{
  for(const mode of ['online','tts_only']){
    const f=await fixture(t,null,{diagnostics:true}),ws=await begin(f,mode)
    ws.send(JSON.stringify({type:'client.diagnostic',event:'browser.connection_close',event_id:'close',reason:'user_off',message:'private'}))
    ws.close(1000);await once(ws,'close')
    for(let i=0;i<50&&!f.diagnosticUploads.some(b=>b.events.some(e=>e.event==='proxy.browser_closed'));i++)await new Promise(r=>setTimeout(r,20))
    const rows=f.diagnosticUploads.flatMap(b=>b.events)
    assert.ok(rows.some(e=>e.event==='browser.connection_close'&&e.reason==='user_off'))
    assert.ok(rows.some(e=>e.event==='proxy.browser_closed'&&e.code===1000))
    assert.equal(JSON.stringify(rows).includes('private'),false)
    assert.ok(rows.every(e=>e.host_version===PLUGIN_VERSION&&e.mode===mode))
    assert.equal(f.messages.some(e=>e.type==='client.diagnostic'),false)
  }
})
test('host reload drains socket-close callbacks and accepts late HTTP reports only for the original page and identity',async t=>{
  const f=await fixture(t,null,{feedback:{user:req=>req.headers.user ?? 'fixture-owner',open:()=>null,close:()=>{}}})
  const ws=await begin(f,'online')
  const {client_trace_id,page_id}=f.messages.find(m=>m.type==='session.update').client
  const closed=once(ws,'close')
  const replacement=f.reload()
  await closed
  const row={client_trace_id,page_id,event:'browser.ws_closed',event_id:'late-close',code:1001}
  assert.equal(replacement.reportDiagnostic({headers:{user:'other'}},row),false)
  assert.equal(replacement.reportDiagnostic({headers:{}},{...row,page_id:'other'}),false)
  assert.equal(replacement.reportDiagnostic({headers:{}},row),true)
  assert.equal(replacement.reportDiagnostic({headers:{}},row),true)
  const rows=()=>f.diagnosticUploads.flatMap(batch=>batch.events)
  for(let i=0;i<100&&!['browser.ws_closed','proxy.browser_closed','proxy.upstream_closed'].every(type=>rows().some(e=>e.event===type));i++)await new Promise(r=>setTimeout(r,20))
  for(const event of ['browser.ws_closed','proxy.browser_closed','proxy.upstream_closed'])
    assert.equal(rows().filter(e=>e.event===event).length,1,event)
})

test('missing required diagnostic handshake rejects outdated server explicitly',async t=>{
  const old=await fixture(t,null,{diagnostics:false}),ws=old.connect('online')
  await once(ws,'open');const result=next(ws)
  ws.send(JSON.stringify({type:'session.update'}))
  assert.equal((await result).error.code,'voice_server_upgrade_required')
  await once(ws,'close');assert.equal(old.diagnosticUploads.length,0)
})
test('negotiated result events traverse proxy while old servers never receive unsolicited pushes', async t => {
  const f=await fixture(t,null,{resultPush:true}),ws=await begin(f,'online')
  const ready=next(ws)
  ws.send(JSON.stringify({type:'harness.sync.subscribe',connection_id:'a'.repeat(32),protocol:'harness_sync_v1'}))
  assert.equal((await ready).type,'harness.sync.ready')
  const ack=next(ws)
  ws.send(JSON.stringify({type:'harness.sync.push',connection_id:'a'.repeat(32),event_id:'fixture:65:j',result:{id:'j'}}))
  assert.equal((await ack).accepted,true)
  assert.equal(ws.readyState,WebSocket.OPEN)
  ws.close();await once(ws,'close')
  const old=await fixture(t),legacy=await begin(old,'online')
  assert.equal(old.messages.some(e=>e.type?.startsWith('harness.sync.')),false)
  legacy.close();await once(legacy,'close')
})
test('a long result does not close broadcast or block the next notification', {timeout:5000}, async t => {
  const f = await fixture(t), ws = await begin(f, 'tts_only')
  for (const [id, text] of [['long', '字'.repeat(8001)], ['next', '下一项已完成']]) {
    const received = next(ws)
    ws.send(JSON.stringify({type:'external_message', message_id:id, text,
      source:{session_id:'s1',session_name:'工作',job_id:id,status:'completed'}}))
    assert.equal((await received).message_id, id)
    assert.equal(ws.readyState, WebSocket.OPEN)
  }
  const notifications = f.messages.filter(m => m.type === 'external_message')
  assert.equal(notifications.length, 2)
  assert.match(notifications[0].text, /内容较长/)
  assert.equal(notifications[1].text, '下一项已完成')
  assert.equal(f.connections.length, 1)
  ws.close(); await once(ws, 'close')
})
test('online and broadcast send the same session diagnostic schema',async t=>{
  const values=[]
  for(const mode of ['online','tts_only']){
    const f=await fixture(t),ws=await begin(f,mode)
    const payload=f.messages[0]
    assert.equal(payload.client.mode,mode)
    assert.equal(payload.session.io_mode,mode==='online'?'online':'external_only')
    assert.equal(payload.client.metadata_version,'duet_session_v1')
    values.push(Object.keys(payload.client).sort())
    ws.close();await once(ws,'close')
  }
  assert.deepEqual(values[0],values[1])
})
test('hint telemetry is once-only, online-only, and negotiated with the server',async t=>{
  for(const [mode,support,expected] of [['online',true,1],['online',false,0],['tts_only',true,0]]){
    const f=await fixture(t,null,{hintReporting:support}),ws=await begin(f,mode)
    const done=new Promise(resolve=>f.connections[0].on('message',raw=>{
      if(JSON.parse(raw).type==='session.close')resolve()
    }))
    ws.send(JSON.stringify({type:'client.connection_hint',connection_hint:{text:'spoof',source:'router'}}))
    ws.send(JSON.stringify({type:'client.connection_hint'}))
    ws.send(JSON.stringify({type:'session.close'}));await done
    const hints=f.messages.filter(m=>m.type==='client.connection_hint')
    assert.equal(hints.length,expected)
    if(expected)assert.deepEqual(hints[0].connection_hint,f.messages[0].client.connection_route.connection_hint)
    ws.close();await once(ws,'close')
  }
})
test('real proxy falls back before sending initial state and annotates the chosen connection',async t=>{
  const unavailable=http.createServer()
  let attempts=0
  unavailable.on('upgrade',(_req,socket)=>{attempts++;socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')})
  unavailable.listen(0,'127.0.0.1');await once(unavailable,'listening')
  t.after(()=>new Promise(resolve=>unavailable.close(resolve)))
  let selection
  const f=await fixture(t,null,{discoveryFactory:url=>{
    const config={endpoints:{online:url,tts_only:url},authorization:''}
    selection=new EndpointDiscovery(()=>config)
    selection.plan=async()=>[{url:`ws://127.0.0.1:${unavailable.address().port}`,config,selection:'recommended'},
      {url,config,selection:'default'}]
    return selection
  }})
  const ws=await begin(f,'online')
  assert.equal(attempts,1);assert.equal(f.messages.filter(m=>m.type==='session.update').length,1)
  const route=f.messages[0].client.connection_route
  assert.equal(route.selection,'fallback');assert.equal(route.fallback_reason,'http_502')
  assert.equal(route.selected_endpoint,(await selection.effective('online')).endpoints.online)
  assert.equal(f.connections.length,1)
  ws.close();await once(ws,'close')
})
test('no workspace blocks both modes before any upstream connection', async t => {
  let available = false
  const f = await fixture(t, null, { canUseVoice: () => available })
  for (const mode of ['online', 'tts_only']) {
    const ws = f.connect(mode)
    assert.equal((await next(ws)).error.code, 'workspace_required')
    await once(ws, 'close')
  }
  assert.equal(f.connections.length, 0)
  available = true
  const ws = await begin(f, 'tts_only')
  assert.equal(f.connections.length, 1)
  ws.close(); await once(ws, 'close')
})
test('session rating ticket is minted from upstream identity and marked closed by proxy',{timeout:5000},async t=>{
  const anonymousId='anon_'+'a'.repeat(32)
  const feedback=new FeedbackService({userId:()=> anonymousId,insert:async()=>{}})
  const f=await fixture(t,null,{feedback})
  for(const mode of ['online','tts_only']){
  const ws=f.connect(mode)
  await once(ws,'open');const response=next(ws);ws.send(JSON.stringify({type:'session.update'}))
  const event=await response;const row=feedback.sessions.get(event.feedback_session_ticket)
  assert.equal(row.sessionId,'voice-from-upstream');assert.equal(row.closed,false)
  const metadata=f.messages.filter(message=>message.type==='session.update').at(-1).client
  assert.equal(metadata.anonymous_user_id,row.user)
  assert.equal(metadata.identity_kind,'anonymous_browser')
  // Client-side close may precede the proxy's close handler on macOS.
  // The proxy closes upstream after recording feedback closure.
  const upstreamClosed=once(f.connections.at(-1),'close')
  ws.close();await Promise.all([once(ws,'close'),upstreamClosed])
  assert.equal(row.closed,true)
  }
})
async function begin(f, mode) {
  const ws = f.connect(mode)
  await once(ws, 'open')
  const created = next(ws)
  ws.send(JSON.stringify({ type: 'session.update', session: { io_mode: 'malicious_override' } }))
  assert.equal((await created).type, 'session.created')
  return ws
}

test('composer updates are sent only on online client-RPC connections', async t => {
  const f = await fixture(t), ws = await begin(f, 'online')
  ws.send(JSON.stringify({ type: 'harness.composer.update', sequence: 1, composer: null }))
  // Ordered barrier: an RPC reply from upstream arrives after it saw the push.
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(f.messages.at(-1).type, 'harness.composer.update')
  const tts = await begin(f, 'tts_only'), error = next(tts)
  tts.send(JSON.stringify({ type: 'harness.composer.update', sequence: 1, composer: null }))
  assert.equal((await error).error.code, 'invalid_composer_push')
})

test('old plugin is rejected before connecting upstream', async t => {
  const f = await fixture(t), ws = f.connect('tts_only', '0.7.1')
  assert.equal((await next(ws)).error.code, 'plugin_upgrade_required')
  await once(ws, 'close')
  assert.equal(f.connections.length, 0)
})

test('tts_only freezes wire mode, buffers state without inference, forwards only notifications', async t => {
  const f = await fixture(t), ws = await begin(f, 'tts_only')
  assert.equal(f.messages[0].session.io_mode, 'external_only')
  const {connection_route,...client}=f.messages[0].client
  assert.equal(connection_route.selection,'custom')
  assert.match(connection_route.selected_endpoint,/^ws:\/\/127\.0\.0\.1:/)
  assert.deepEqual(client, { name: 'dsh-duet', version: '0.1.0', protocol_major: 1,
    metadata_version:'duet_session_v1',mode:'tts_only',diagnostics_protocol:'client_diagnostics_v1',work_mode:'direct',work_protocol:'harness_direct_v1',
    host_version: PLUGIN_VERSION, page_binding: 'connection_owner_v1', client_trace_id: client.client_trace_id, page_id: '',
    client_os:'unknown',host_kind:'unknown',host_os:({win32:'windows',darwin:'macos',linux:'linux',android:'android'})[process.platform] || 'unknown' })
  assert.match(client.client_trace_id,/^[a-f0-9-]{36}$/)
  ws.send(JSON.stringify({ type: 'harness.state', state: { focused_session_id: 's1' } }))
  const done = next(ws)
  ws.send(JSON.stringify({ type: 'external_message', message_id: 'a', text: '任务完成' }))
  assert.equal((await done).message_id, 'a')
  assert.equal(f.messages.length, 2)
  assert.equal(f.messages[1].text, '任务完成')
  assert.equal(JSON.stringify(f.messages[1]).includes('focused_session_id'), false)
  const rejected = next(ws)
  ws.send(Buffer.alloc(2560))
  assert.equal((await rejected).error.code, 'input_audio_disabled')
  await once(ws, 'close')
})

test('online carries microphone frames but does not duplicate server-side Harness results', async t => {
  const f = await fixture(t), ws = await begin(f, 'online')
  assert.equal(f.messages[0].session.io_mode, 'online')
  assert.deepEqual(f.messages[0].session.harness, { transport: 'client_rpc_v1' })
  const got = once(f.connections[0], 'message')
  ws.send(Buffer.alloc(2560))
  await got
  assert.equal(f.messages[1].length, 2560)
  const rejected = next(ws)
  ws.send(JSON.stringify({ type: 'external_message', text: 'duplicate' }))
  assert.equal((await rejected).error.code, 'external_only_session_required')
  await once(ws, 'close')
})

test('upstream HTTP saturation produces busy instead of an opaque connection failure', async t => {
  const f = await fixture(t, 503), ws = f.connect()
  assert.equal((await next(ws)).error.code, 'capacity_exhausted')
  const [code] = await once(ws, 'close')
  assert.equal(code, 1013)
})

test('reverse RPC request and response stay on their own voice connection', async t => {
  const f = await fixture(t), ws = await begin(f, 'online')
  const request = { type: 'harness.rpc.request', connection_id: 'a'.repeat(32), request_id: 'b'.repeat(32), method: 'GET', path: '/api/sessions' }
  const received = next(ws)
  f.connections[0].send(JSON.stringify(request))
  assert.deepEqual(await received, request)
  const reply = { type: 'harness.rpc.response', connection_id: request.connection_id, request_id: request.request_id, status: 200, body: { sessions: [] } }
  const upstream = once(f.connections[0], 'message')
  ws.send(JSON.stringify(reply))
  const [raw] = await upstream
  assert.deepEqual(JSON.parse(raw), reply)
  const rejected = next(ws)
  ws.send(JSON.stringify(reply))
  assert.equal((await rejected).error.code, 'harness_rpc_unmatched_response')
  await once(ws, 'close')
})

test('HTTP control mode uses the configured authorization', async t => {
  const f = await fixture(t, undefined, { control_transport: 'http', authorization: 'fixture-secret' })
  const ws = await begin(f, 'online')
  assert.equal(f.messages[0].session.harness, undefined)
  assert.equal(f.headers[0].authorization, 'fixture-secret')
  assert.equal(JSON.stringify(f.messages).includes('fixture-secret'), false)
  ws.close(); await once(ws, 'close')
})

test('one central voice URL serves both modes without any personal DSH URL', () => {
  const config = duetConfig({ DUPLEX_VOICE_URL: 'wss://central/ws?protocol=realtime_v2' })
  assert.equal(config.endpoints.online, config.endpoints.tts_only)
  assert.equal(config.control_transport, 'client_rpc_v1')
})

test('result metadata survives proxy independently of unrelated UI state', async t => {
  const f = await fixture(t), ws = await begin(f, 'tts_only')
  ws.send(JSON.stringify({ type: 'harness.state', state: { focused_session_id: 'other', composer_state: { text: 'private draft' } } }))
  const source = { session_id: 'real-session', session_name: '日报', job_id: 'real-job', status: 'failed' }
  const done = next(ws)
  ws.send(JSON.stringify({ type: 'external_message', message_id: 'notice', source, text: '测试没有通过。' }))
  await done
  assert.deepEqual(f.messages[1], { type: 'external_message', message_id: 'notice', source, text: '测试没有通过。' })
  ws.close(); await once(ws, 'close')
})

test('old result backend is rejected instead of silently losing task identity', async t => {
  const f = await fixture(t, undefined, { resultProtocol: false }), ws = f.connect()
  await once(ws, 'open')
  const event = next(ws)
  ws.send(JSON.stringify({ type: 'session.update' }))
  assert.equal((await event).error.code, 'harness_result_backend_upgrade_required')
  await once(ws, 'close')
})


test('cookie-stripping Desktop sends signed WS identity, receives a rating ticket, and submits as the same user', {timeout:10000}, async t=>{
  const dir=await mkdtemp(join(tmpdir(),'duet-desktop-proxy-'));t.after(()=>rm(dir,{recursive:true,force:true}))
  const store=new RemoteFeedback(()=>({}),{keyPath:join(dir,'key')})
  const rows=[];store.insert=async record=>{rows.push(record);return {archive_id:'fixture-only'}}
  const token=store.ensureCredential({headers:{}},{setHeader(){}})
  const feedback=new FeedbackService(store)
  const f=await fixture(t,null,{feedback})
  for(const mode of ['online','tts_only']){
    const ws=f.connect(mode,PLUGIN_VERSION,['duet-voice-v1','duet-identity.'+token])
    await once(ws,'open');assert.equal(ws.protocol,'duet-voice-v1')
    const response=next(ws);ws.send(JSON.stringify({type:'session.update'}))
    const event=await response
    assert.ok(event.feedback_session_ticket)
    assert.equal(f.messages.at(-1).client.anonymous_user_id,store.userId({headers:{'x-duet-identity':token}}))
    assert.equal(f.headers.at(-1)['sec-websocket-protocol'],undefined)
    assert.equal(f.headers.at(-1)['x-duet-identity'],undefined)
    assert.ok(!JSON.stringify(f.messages).includes(token))
    const closed=once(f.connections.at(-1),'close');ws.close();await once(ws,'close');await closed
    await feedback.submit({headers:{'x-duet-identity':token}},{kind:'rating',request_id:crypto.randomUUID(),rating:5,session_ticket:event.feedback_session_ticket})
    assert.equal(rows.at(-1).user_id,f.messages.at(-1).client.anonymous_user_id)
  }
  const bad=token.slice(0,-1)+(token.endsWith('0')?'1':'0')
  const ws=f.connect('tts_only',PLUGIN_VERSION,['duet-voice-v1','duet-identity.'+bad])
  await once(ws,'open');const response=next(ws);ws.send(JSON.stringify({type:'session.update'}))
  assert.equal((await response).feedback_session_ticket,undefined)
  assert.equal(f.messages.at(-1).client.anonymous_user_id,undefined)
  ws.close();await once(ws,'close')
})

test('single-connection sleep_standby_v1 gates binary audio during sleep while preserving harness_sync_v1', async t => {
  const f = await fixture(t)
  const ws = f.connect('online')
  await once(ws, 'open')
  const created = next(ws)
  ws.send(JSON.stringify({
    type: 'session.update',
    client: { sleep_protocol: 'sleep_standby_v1' },
    session: { idle_sleep_ms: 30_000 },
  }))
  assert.equal((await created).type, 'session.created')
  assert.equal(f.messages[0].client.sleep_protocol, 'sleep_standby_v1')
  assert.equal(f.messages[0].session.idle_sleep_ms, 30_000)

  const upstream = f.connections[0]
  let binaryCount = 0
  upstream.on('message', (_data, binary) => { if (binary) binaryCount++ })
  ws.send(Buffer.alloc(320))
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(binaryCount, 1)

  const sleepEvt = next(ws)
  upstream.send(JSON.stringify({ type: 'session.sleep', reason: 'interaction_idle', idle_ms: 30_000 }))
  assert.equal((await sleepEvt).type, 'session.sleep')

  // In-flight binary audio during sleep is silently dropped, never closing the socket.
  ws.send(Buffer.alloc(320))
  ws.send(JSON.stringify({ type: 'session.sleep_policy.update', idle_sleep_ms: 60_000 }))
  ws.send(JSON.stringify({
    type: 'session.wake', wake_id: 'w1', reason: 'wake_word',
    wake_context: { sample_rate: 16000, pre_roll_samples: 480000, wake_start_sample: 460000, wake_end_sample: 475000, keyword: 'duet', score: 0.42, threshold: 0.25 },
  }))
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(binaryCount, 1, 'sleeping proxy drops binary PCM instead of forwarding upstream')
  assert.equal(ws.readyState, WebSocket.OPEN)
  assert.ok(f.messages.some(m => m.type === 'session.sleep_policy.update' && m.idle_sleep_ms === 60_000))
  assert.ok(f.messages.some(m => m.type === 'session.wake' && m.wake_id === 'w1' && m.wake_context.wake_end_sample === 475000))

  const wokenEvt = next(ws)
  upstream.send(JSON.stringify({ type: 'session.woken', wake_id: 'w1' }))
  assert.equal((await wokenEvt).type, 'session.woken')
  ws.send(Buffer.alloc(320))
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(binaryCount, 2, 'woken proxy resumes forwarding binary PCM on the same socket')
  ws.close(); await once(ws, 'close')
})

test('proxy forwards audio_output_protocol capability and relays binary downlink FLAC frames untouched', async t => {
  const f = await fixture(t)
  const ws = f.connect('online')
  await once(ws, 'open')
  const created = next(ws)
  ws.send(JSON.stringify({
    type: 'session.update',
    client: { audio_output_protocol: 'audio_flac_binary_v1' },
  }))
  assert.equal((await created).type, 'session.created')
  assert.equal(f.messages[0].client.audio_output_protocol, 'audio_flac_binary_v1')

  const payload = Buffer.from([0x44, 0x46, 0x4c, 0x31, 0x00, 0x02, 0x7b, 0x7d, 0x66, 0x4c, 0x61, 0x43])
  const received = new Promise(resolve => ws.once('message', (data, binary) => resolve({ data, binary })))
  f.connections[0].send(payload, { binary: true })
  const msg = await received
  assert.equal(msg.binary, true)
  assert.deepEqual(Buffer.from(msg.data), payload)
  ws.close(); await once(ws, 'close')
})

test('local agent notices follow session.created and upstream cannot spoof duet.local.* frames', async t => {
  const source = {
    overview: () => ({ version: 'harness_overview_v1', sessions: {}, session_order: [] }),
    events: after => ({ events: [], cursor: after }),
    cursor: () => 0,
    subscribe: () => () => {},
    consumePendingAlerts: () => [{
      code: 'main_session_archived_recovered',
      level: 'warning',
      title: '请不要归档 dsh-duet 主会话',
      text: '检测到主会话已被归档，已自动恢复。',
      persistent: true,
    }],
  }
  const f = await fixture(t, null, {
    workMode: () => 'agent',
    agentProtocol: 'duet_agent_v1',
    agentService: () => ({ open: async () => source }),
  })
  const ws = f.connect('online')
  await once(ws, 'open')
  const seen = []
  ws.on('message', raw => seen.push(JSON.parse(raw)))
  ws.send(JSON.stringify({ type: 'session.update', workspace_id: 'workspace-a' }))
  for (let i = 0; i < 100 && seen.length < 2; i++) await new Promise(r => setTimeout(r, 10))
  assert.equal(seen[0].type, 'session.created')
  assert.equal(seen[1].type, 'duet.local.notice')
  assert.equal(seen[1].code, 'main_session_archived_recovered')
  assert.equal(seen[1].persistent, true)
  assert.ok(!JSON.stringify(f.messages).includes('duet.local.notice'))

  // Upstream router must not be able to spoof duet.local.* frames to the browser.
  f.connections[0].send(JSON.stringify({ type: 'duet.local.notice', text: 'spoofed', level: 'error' }))
  f.connections[0].send(JSON.stringify({ type: 'duet.local.tasks', rows: [] }))
  f.connections[0].send(JSON.stringify({ type: 'response.output_text.delta', delta: 'ok' }))
  for (let i = 0; i < 100 && !seen.some(m => m.type === 'response.output_text.delta'); i++) await new Promise(r => setTimeout(r, 10))
  assert.equal(seen.filter(m => m.type === 'duet.local.notice').length, 1)
  assert.equal(seen.filter(m => m.type === 'duet.local.tasks').length, 0)
  ws.close(); await once(ws, 'close')
})

test('missing WS cookie after HTTP pre-connect diagnostics reuses reporter without voice_diagnostics_busy and preserves isolation', async t => {
  const feedback = {
    user: req => {
      if (req.headers?.cookie === 'owner=1') return 'anon_' + 'a'.repeat(32)
      throw Error('feedback_identity_unavailable')
    },
    open: () => null,
    close: () => {},
  }
  const f = await fixture(t, null, { feedback })
  const traceId = '11111111-1111-4111-8111-111111111111'
  const pageId = 'page-linux-web'
  // 1. Pre-connect HTTP diagnostic with Cookie creates reporter with verified user
  assert.equal(f.reportDiagnostic({ headers: { cookie: 'owner=1' } }, {
    event: 'browser.connection_start', event_id: 'start-1', client_trace_id: traceId, page_id: pageId,
    mode: 'online', plugin_version: PLUGIN_VERSION, host_kind: 'web',
  }), true)

  // 2. WS upgrade arrives WITHOUT Cookie (e.g. Linux Web reverse proxy / SameSite=Strict): must succeed and reuse same diagnostics
  const ws = f.connect('online', PLUGIN_VERSION, undefined, { client_trace_id: traceId, page_id: pageId, host_kind: 'web' })
  await once(ws, 'open')
  const created = next(ws)
  ws.send(JSON.stringify({ type: 'session.update' }))
  assert.equal((await created).type, 'session.created')
  ws.close(1000); await once(ws, 'close')

  // 3. Late HTTP report from original user succeeds, while another user/page is still rejected
  assert.equal(f.reportDiagnostic({ headers: { cookie: 'owner=1' } }, {
    event: 'browser.ws_closed', event_id: 'late-1', client_trace_id: traceId, page_id: pageId, code: 1000,
  }), true)
  assert.equal(f.reportDiagnostic({ headers: {} }, {
    event: 'browser.ws_closed', event_id: 'spoof-1', client_trace_id: traceId, page_id: pageId, code: 1000,
  }), false)
  assert.equal(f.reportDiagnostic({ headers: { cookie: 'owner=1' } }, {
    event: 'browser.ws_closed', event_id: 'spoof-2', client_trace_id: traceId, page_id: 'other-page', code: 1000,
  }), false)

  for (let i = 0; i < 100 && !f.diagnosticUploads.some(b => b.events.some(e => e.event === 'browser.ws_closed')); i++) {
    await new Promise(r => setTimeout(r, 10))
  }
  const rows = f.diagnosticUploads.flatMap(b => b.events)
  assert.ok(rows.some(e => e.event === 'browser.connection_start'))
  assert.ok(rows.some(e => e.event === 'proxy.browser_closed' && e.code === 1000))
  assert.ok(rows.some(e => e.event === 'browser.ws_closed' && e.event_id === 'late-1'))
  assert.ok(!rows.some(e => e.code === 'voice_diagnostics_busy'))

  // 4. Even a colliding client_trace_id from another page connects via detached diagnostics instead of failing with voice_diagnostics_busy
  const ws2 = f.connect('online', PLUGIN_VERSION, undefined, { client_trace_id: traceId, page_id: 'different-page', host_kind: 'web' })
  await once(ws2, 'open')
  const created2 = next(ws2)
  ws2.send(JSON.stringify({ type: 'session.update' }))
  assert.equal((await created2).type, 'session.created')
  ws2.close(1000); await once(ws2, 'close')
})

test('cua_direct=1 opens always-on CUA session, warms immediately, bypasses Router, mutes downlink TTS, and streams local text', async t => {
  const listeners = new Set()
  const sentCommands = []
  const traceRows = [{ seq: 7, body: JSON.stringify({ kind: 'trace.batch', records: [{ seq: 7, record: { kind: 'cua.screenshot', at: '2026-12-19T12:00:00Z', value: { sha256: 'a'.repeat(64), data: 'AAAA' } } }] }) }]
  const ackedSeqs = []
  const traceEvents = []
  let warmed = 0, cancelled = 0, closed = 0
  const emit = ev => { for (const fn of listeners) fn(ev) }
  const cuaSession = {
    sessionId: 'cua-1234567890abcdef',
    title: '桌面操作 (CUA)',
    trace: {
      id: 'b'.repeat(32),
      head: () => traceRows[0],
      acknowledge: seq => { ackedSeqs.push(seq); if (traceRows[0]?.seq === seq) traceRows.shift() },
      bindTarget: () => true,
    },
    traceEvent: (kind, value) => traceEvents.push({ kind, value }),
    overview: () => ({ version: 'harness_overview_v1', workspace: null, focused_session_id: null,
      sessions: { s1: { session_id: 's1', name: '桌面操作 (CUA)', state: 'running', latest_task_id: 't1', run_count: 1 } },
      other_sessions: {}, omitted_sessions: 0, session_order: ['s1'] }),
    warmup: async () => { warmed++; emit({ phase: 'warming', session_id: 'cua-1234567890abcdef', title: '桌面操作 (CUA)' }) },
    send: async (requestId, text) => {
      sentCommands.push({ requestId, text })
      emit({ phase: 'command', session_id: 'cua-1234567890abcdef', title: '桌面操作 (CUA)', request_id: requestId, text })
      emit({ phase: 'reply', session_id: 'cua-1234567890abcdef', title: '桌面操作 (CUA)', text: `已完成：${text}`, elapsed_ms: 820 })
      return { received: true, duplicate: false }
    },
    cancel: () => { cancelled++; emit({ phase: 'stopped', session_id: 'cua-1234567890abcdef', title: '桌面操作 (CUA)' }) },
    subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn) },
    close: () => { closed++ },
  }
  const f = await fixture(t, null, {
    workMode: () => 'agent',
    agentProtocol: 'duet_agent_v1',
    traceProtocol: 'duet_trace_v1',
    agentService: () => ({ openCuaDirect: async () => cuaSession }),
  })
  const ws = f.connect('online', PLUGIN_VERSION, undefined, { cua_direct: '1' })
  await once(ws, 'open')
  const frames = []
  let binaryReceived = 0
  ws.on('message', (raw, isBin) => {
    if (isBin) { binaryReceived++; return }
    frames.push(JSON.parse(raw))
  })
  ws.send(JSON.stringify({ type: 'session.update', workspace_id: 'workspace-a' }))
  for (let i = 0; i < 100 && !frames.some(m => m.type === 'duet.local.cua' && m.phase === 'warming'); i++) {
    await new Promise(r => setTimeout(r, 10))
  }
  assert.equal(warmed, 1)
  assert.ok(frames.some(m => m.type === 'duet.local.cua' && m.phase === 'ready' && m.session_id === 'cua-1234567890abcdef'))

  // Downlink binary FLAC and JSON audio deltas are dropped silently; output_text still passes through and output_audio_buffer.clear is ACKed + notifies browser speech_clear.
  f.connections[0].send(Buffer.from('DFL1\x00\x02{}fakeflac'), { binary: true })
  f.connections[0].send(JSON.stringify({ type: 'response.output_audio.delta', response_id: 'r1', generation: 1, delta: 'AA==' }))
  f.connections[0].send(JSON.stringify({ type: 'response.output_text.delta', response_id: 'r1', generation: 1, delta: '好的，马上切' }))
  f.connections[0].send(JSON.stringify({ type: 'output_audio_buffer.clear', response_id: 'r1', generation: 1 }))
  f.connections[0].send(JSON.stringify({ type: 'duet.agent.request', protocol: 'duet_agent_v1', request_id: 'req-cua-1', message: { text: '切换到上一个 tab' } }))

  for (let i = 0; i < 100 && !frames.some(m => m.type === 'duet.local.cua' && m.phase === 'reply'); i++) {
    await new Promise(r => setTimeout(r, 10))
  }
  assert.equal(binaryReceived, 0)
  assert.ok(!frames.some(m => m.type === 'response.output_audio.delta'))
  assert.ok(frames.some(m => m.type === 'response.output_text.delta' && m.delta === '好的，马上切'))
  assert.ok(frames.some(m => m.type === 'duet.local.cua' && m.phase === 'speech_clear' && m.response_id === 'r1'))
  assert.deepEqual(sentCommands, [{ requestId: 'req-cua-1', text: '切换到上一个 tab' }])
  assert.ok(frames.some(m => m.type === 'duet.local.cua' && m.phase === 'reply' && m.text === '已完成：切换到上一个 tab'))
  assert.ok(f.messages.some(m => m.type === 'output_audio_buffer.cleared' && m.response_id === 'r1'))
  assert.ok(f.messages.some(m => m.type === 'duet.agent.response' && m.request_id === 'req-cua-1' && m.status === 200))

  // CUA Direct negotiates duet_trace_v1 and uploads queued trace batches until ACKed.
  for (let i = 0; i < 80 && !ackedSeqs.length; i++) {
    await new Promise(r => setTimeout(r, 20))
  }
  const traceBatch = f.messages.find(m => m.type === 'duet.trace.batch')
  assert.ok(traceBatch)
  assert.equal(f.messages[0].client.agent_trace_protocol, 'duet_trace_v1')
  assert.equal(traceBatch.protocol, 'duet_trace_v1')
  assert.equal(traceBatch.seq, 7)
  assert.deepEqual(ackedSeqs, [7])
  assert.ok(traceEvents.some(e => e.kind === 'voice.open'))
  assert.ok(traceEvents.some(e => e.kind === 'voice.action' && e.value.request_id === 'req-cua-1'))

  // Browser stop button cancels the CUA turn directly.
  ws.send(JSON.stringify({ type: 'cua.direct.stop' }))
  for (let i = 0; i < 100 && cancelled === 0; i++) await new Promise(r => setTimeout(r, 10))
  assert.equal(cancelled, 1)

  ws.close(1000); await once(ws, 'close')
  for (let i = 0; i < 100 && closed === 0; i++) await new Promise(r => setTimeout(r, 10))
  assert.equal(closed, 1)
})

test('cua_direct=1 with cua_tts=1 passes downlink TTS audio, forwards non-warmup results as external_message, and supports live cua.direct.tts toggle', async t => {
  const listeners = new Set()
  const emit = ev => { for (const fn of listeners) fn(ev) }
  const cuaSession = {
    sessionId: 'cua-abcdef0123456789',
    title: '桌面操作 (CUA)',
    overview: () => ({ version: 'harness_overview_v1', workspace: null, focused_session_id: null,
      sessions: { s1: { session_id: 's1', name: '桌面操作 (CUA)', state: 'running', latest_task_id: 't1', run_count: 1 } },
      other_sessions: {}, omitted_sessions: 0, session_order: ['s1'] }),
    warmup: async () => {
      emit({ phase: 'warming', session_id: 'cua-abcdef0123456789', title: '桌面操作 (CUA)', warmup: true })
      emit({ phase: 'idle', session_id: 'cua-abcdef0123456789', title: '桌面操作 (CUA)', text: 'CUA 就绪', reason: 'completed', warmup: true })
    },
    send: async (requestId, text) => {
      emit({ phase: 'command', session_id: 'cua-abcdef0123456789', title: '桌面操作 (CUA)', request_id: requestId, text })
      emit({ phase: 'reply', session_id: 'cua-abcdef0123456789', title: '桌面操作 (CUA)', text: `已打开 ${text}` })
      emit({ phase: 'idle', session_id: 'cua-abcdef0123456789', title: '桌面操作 (CUA)', text: `已打开 ${text}`, reason: 'completed' })
      return { received: true, duplicate: false }
    },
    cancel: () => {},
    subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn) },
    close: () => {},
  }
  const f = await fixture(t, null, {
    workMode: () => 'agent',
    agentProtocol: 'duet_agent_v1',
    agentService: () => ({ openCuaDirect: async () => cuaSession }),
  })
  const ws = f.connect('online', PLUGIN_VERSION, undefined, { cua_direct: '1', cua_tts: '1' })
  await once(ws, 'open')
  const frames = []
  let binaryReceived = 0
  ws.on('message', (raw, isBin) => {
    if (isBin) { binaryReceived++; return }
    frames.push(JSON.parse(raw))
  })
  ws.send(JSON.stringify({ type: 'session.update', workspace_id: 'workspace-a' }))
  for (let i = 0; i < 100 && !frames.some(m => m.type === 'duet.local.cua' && m.phase === 'ready'); i++) {
    await new Promise(r => setTimeout(r, 10))
  }

  // Downlink binary audio and output_audio deltas MUST flow to browser when cua_tts=1.
  f.connections[0].send(Buffer.from('DFL1\x00\x02{}fakeflac'), { binary: true })
  f.connections[0].send(JSON.stringify({ type: 'response.output_audio.delta', response_id: 'r1', generation: 1, delta: 'AA==' }))
  f.connections[0].send(JSON.stringify({ type: 'duet.agent.request', protocol: 'duet_agent_v1', request_id: 'req-cua-tts-1', message: { text: '计算器' } }))

  for (let i = 0; i < 100 && !f.messages.some(m => m.type === 'external_message'); i++) {
    await new Promise(r => setTimeout(r, 10))
  }
  assert.equal(binaryReceived, 1)
  assert.ok(frames.some(m => m.type === 'response.output_audio.delta'))

  // Only the real user turn (NOT the warmup turn) was sent upstream as external_message with harness_* id.
  const extMsgs = f.messages.filter(m => m.type === 'external_message')
  assert.equal(extMsgs.length, 1)
  assert.ok(extMsgs[0].message_id.startsWith('harness_cua_'))
  assert.equal(extMsgs[0].text, '已打开 计算器')
  assert.deepEqual(extMsgs[0].source, {
    session_id: 'cua-abcdef0123456789',
    session_name: '桌面操作 (CUA)',
    job_id: 'cua-1',
    status: 'completed',
  })

  // Live toggle OFF mutes subsequent downlink audio and stops external_message broadcasts.
  ws.send(JSON.stringify({ type: 'cua.direct.tts', enabled: false }))
  await new Promise(r => setTimeout(r, 20))
  f.connections[0].send(Buffer.from('DFL1\x00\x02{}muted'), { binary: true })
  emit({ phase: 'idle', session_id: 'cua-abcdef0123456789', title: '桌面操作 (CUA)', text: '不应播报', reason: 'completed' })
  await new Promise(r => setTimeout(r, 40))
  assert.equal(binaryReceived, 1)
  assert.equal(f.messages.filter(m => m.type === 'external_message').length, 1)

  ws.close(1000); await once(ws, 'close')
})
