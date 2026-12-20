/** Desktop transport without a cookie jar: real storage, locks, frames and rating UI. */
import assert from 'node:assert/strict'
import {readFile,mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {chromium} from 'playwright'
import {RemoteFeedback} from '../../src/host/feedback-files.mjs'
import {FeedbackService} from '../../src/host/feedback-store.mjs'
import {DuetSettings,settingsWriteAllowed} from '../../src/host/settings.mjs'
const dir=await mkdtemp(join(tmpdir(),'duet-browser-identity-'))
const store=new RemoteFeedback(()=>({}),{keyPath:join(dir,'key')})
const rows=[];store.insert=async row=>{rows.push(row);return {archive_id:'fixture'}}
const feedback=new FeedbackService(store)
const base={endpoints:{online:'wss://fixture.invalid/ws',tts_only:'wss://fixture.invalid/ws'}}
const settings=new DuetSettings(base,{path:join(dir,'voice.json')})
let issued=0,configCalls=0,failed=false,workspaceHeaders,diagnosticHeaders,wakeDownloadHeaders,wakeCancelHeaders,cuaApplyHeaders,cuaOsSettingsHeaders
const errors=[]
const browser=await chromium.launch({headless:true})
try{
  const context=await browser.newContext()
  await context.route('http://localhost:19212/**',async route=>{
    const req=route.request(),path=new URL(req.url()).pathname
    if(path==='/client/identity.mjs')return route.fulfill({contentType:'text/javascript',body:`
      import {createIdentityClient} from '/implementation/identity.mjs';
      const client=createIdentityClient({location:{protocol:'dsh-app:'},localStorage,navigator,fetch:window.fetch.bind(window)});
      export const identityFetch=client.fetch,identityVoiceProtocols=client.voiceProtocols;`})
    if(path.endsWith('.mjs')){
      const source=path==='/implementation/identity.mjs'?'client/identity.mjs':path.slice(1)
      return route.fulfill({contentType:'text/javascript',body:await readFile(new URL('../../src/'+source,import.meta.url),'utf8')})
    }
    if(path==='/duplex-control/api/voice/config'){
      configCalls++
      assert.equal(req.headers()['x-duet-identity-transport'],'local-v1')
      assert.equal(req.headers().cookie,undefined)
      if(failed)return route.fulfill({status:503,json:{}})
      const token=store.ensureCredential({headers:req.headers()},{setHeader(){issued++}})
      // Simulate the Desktop response bridge: discard Set-Cookie.
      return route.fulfill({json:{...settings.public(),feedback_enabled:true,feedback_identity:token}})
    }
    if(path==='/duplex-control/api/voice/diagnostic'){
      diagnosticHeaders={...req.headers()};delete diagnosticHeaders.origin;delete diagnosticHeaders.cookie
      assert.equal(diagnosticHeaders['x-duet-identity-transport'],'local-v1')
      const verified=Boolean(feedback.user({headers:diagnosticHeaders}))
      assert.ok(settingsWriteAllowed({headers:diagnosticHeaders},{verifiedLocalIdentity:verified}))
      return route.fulfill({status:202,json:{ok:true}})
    }
    if(path==='/duplex-control/api/voice/dedicated-workspace'){
      workspaceHeaders={...req.headers()};delete workspaceHeaders.origin;delete workspaceHeaders.cookie
      assert.equal(req.method(),'POST')
      assert.equal(workspaceHeaders['x-duet-identity-transport'],'local-v1')
      assert.ok(workspaceHeaders['x-duet-identity'])
      const verified=Boolean(feedback.user({headers:workspaceHeaders}))
      assert.ok(settingsWriteAllowed({headers:workspaceHeaders},{verifiedLocalIdentity:verified}))
      return route.fulfill({json:{ok:true,workspace_id:'fixture-workspace'}})
    }
    if(path==='/duplex-control/api/duet/nickname'){
      // Desktop strips Origin/cookies: use the same signed-identity boundary as Host.
      const headers={...req.headers()};delete headers.origin;delete headers.cookie
      let verified=false
      try{verified=headers['x-duet-identity-transport']==='local-v1'&&Boolean(feedback.user({headers}))}catch{}
      if(!settingsWriteAllowed({headers},{verifiedLocalIdentity:verified}))return route.fulfill({status:403,json:{detail:'same-origin nickname request required'}})
      const input=req.postDataJSON(),saved=await settings.renameNickname(input.nickname,input.revision)
      return route.fulfill({json:{ok:true,nickname:saved.nickname,revision:saved.revision}})
    }
    if(path==='/duplex-control/api/wake/model/download'||path==='/duplex-control/api/wake/model/cancel'){
      const headers={...req.headers()};delete headers.origin;delete headers.cookie
      assert.equal(req.method(),'POST')
      assert.equal(headers['x-duet-identity-transport'],'local-v1')
      assert.ok(headers['x-duet-identity'])
      const verified=Boolean(feedback.user({headers}))
      assert.ok(settingsWriteAllowed({headers},{verifiedLocalIdentity:verified}))
      if(path.endsWith('/download'))wakeDownloadHeaders=headers
      else wakeCancelHeaders=headers
      return route.fulfill({status:path.endsWith('/download')?202:200,json:{ok:true}})
    }
    if(path==='/duplex-control/api/voice/cua-apply-model'||path==='/duplex-control/api/voice/cua-open-os-settings'){
      const headers={...req.headers()};delete headers.origin;delete headers.cookie
      assert.equal(req.method(),'POST')
      assert.equal(headers['x-duet-identity-transport'],'local-v1')
      assert.ok(headers['x-duet-identity'])
      const verified=Boolean(feedback.user({headers}))
      assert.ok(settingsWriteAllowed({headers},{verifiedLocalIdentity:verified}))
      if(path.endsWith('/cua-apply-model'))cuaApplyHeaders=headers
      else cuaOsSettingsHeaders=headers
      return route.fulfill({status:200,json:{ok:true}})
    }
    if(path==='/duplex-control/api/feedback'){
      const result=await feedback.submit({headers:req.headers()},req.postDataJSON())
      return route.fulfill({status:201,json:result})
    }
    return route.fulfill({contentType:'text/html',body:`<button id="anchor">duet</button>
      ${path==='/'?'<iframe src="/frame"></iframe>':''}
      <script type="module">
      import {identityFetch,identityVoiceProtocols} from '/client/identity.mjs';
      import {mountRating} from '/client/feedback.mjs';
      window.load=()=>identityFetch('/duplex-control/api/voice/config');
      window.protocols=identityVoiceProtocols;
      window.reportFailure=async()=>(await identityFetch('/duplex-control/api/voice/diagnostic',{method:'POST',headers:{'Content-Type':'application/json','X-Duplex-Settings':'1'},body:JSON.stringify({event:'browser.open_failed'})})).status;
      window.createWorkspace=async()=>(await identityFetch('/duplex-control/api/voice/dedicated-workspace',{method:'POST',headers:{'Content-Type':'application/json','X-Duplex-Settings':'1'},body:JSON.stringify({})})).json();
      window.rename=async nickname=>(await identityFetch('/duplex-control/api/duet/nickname',{method:'POST',headers:{'Content-Type':'application/json','X-Duplex-Settings':'1'},body:JSON.stringify({nickname,revision:0})})).json();
      window.wakeDownload=async()=>(await identityFetch('/duplex-control/api/wake/model/download',{method:'POST',headers:{'Content-Type':'application/json','X-Duplex-Settings':'1'},body:'{}'})).status;
      window.wakeCancel=async()=>(await identityFetch('/duplex-control/api/wake/model/cancel',{method:'POST',headers:{'Content-Type':'application/json','X-Duplex-Settings':'1'},body:'{}'})).status;
      window.cuaApply=async()=>(await identityFetch('/duplex-control/api/voice/cua-apply-model',{method:'POST',headers:{'Content-Type':'application/json','X-Duplex-Settings':'1'},body:'{}'})).status;
      window.cuaOpenOs=async()=>(await identityFetch('/duplex-control/api/voice/cua-open-os-settings',{method:'POST',headers:{'Content-Type':'application/json','X-Duplex-Settings':'1'},body:JSON.stringify({permission:'accessibility'})})).status;
      window.show=ticket=>mountRating(document.querySelector('#anchor'),ticket);
      await load();window.ready=true;
      </script>`})
  })
  const page=await context.newPage();page.on('pageerror',e=>errors.push(e.message))
  const other=await context.newPage();other.on('pageerror',e=>errors.push(e.message))
  await Promise.all([page.goto('http://localhost:19212/'),other.goto('http://localhost:19212/other')])
  await Promise.all([page.waitForFunction(()=>window.ready),other.waitForFunction(()=>window.ready)])
  await page.frames()[1].waitForFunction(()=>window.ready)
  assert.equal(configCalls,3);assert.equal(issued,1)
  const protocols=await page.evaluate(()=>protocols())
  assert.equal(protocols[0],'duet-voice-v1')
  assert.deepEqual(await other.evaluate(()=>protocols()),protocols)
  assert.deepEqual(await page.frames()[1].evaluate(()=>protocols()),protocols)
  const renamed=await page.frames()[1].evaluate(()=>rename('小多'))
  assert.equal(renamed.ok,true,'Desktop iframe nickname POST must carry the signed identity')
  assert.equal(renamed.nickname,'小多')
  assert.equal(new DuetSettings(base,{path:settings.path}).public().nickname,'小多','nickname survives Host settings reload')
  const token=protocols[1].slice('duet-identity.'.length)
  assert.equal(await page.evaluate(()=>reportFailure()),202)
  assert.equal(diagnosticHeaders['x-duet-identity'],token)
  const workspace=await page.frames()[1].evaluate(()=>createWorkspace())
  assert.equal(workspace.workspace_id,'fixture-workspace')
  assert.equal(workspaceHeaders['x-duet-identity'],token,'Desktop workspace POST must reuse the existing signed identity')
  assert.equal(workspaceHeaders['x-duet-identity-transport'],'local-v1')
  assert.equal(await page.frames()[1].evaluate(()=>wakeDownload()),202)
  assert.equal(wakeDownloadHeaders['x-duet-identity'],token,'Desktop wake download POST must carry the signed identity')
  assert.equal(await page.frames()[1].evaluate(()=>wakeCancel()),200)
  assert.equal(wakeCancelHeaders['x-duet-identity'],token,'Desktop wake cancel POST must carry the signed identity')
  assert.equal(await page.frames()[1].evaluate(()=>cuaApply()),200)
  assert.equal(cuaApplyHeaders['x-duet-identity'],token,'Desktop CUA apply model POST must carry the signed identity')
  assert.equal(await page.frames()[1].evaluate(()=>cuaOpenOs()),200)
  assert.equal(cuaOsSettingsHeaders['x-duet-identity'],token,'Desktop CUA OS settings POST must carry the signed identity')
  assert.equal(issued,1,'Creating a workspace must not replace the identity')
  const ticket=feedback.open({headers:{'sec-websocket-protocol':protocols.join(',')}},'fixture-session','online')
  assert.ok(ticket);feedback.close(ticket)
  await page.evaluate(ticket=>show(ticket),ticket)
  const rating=page.getByRole('region',{name:'本次语音体验评分'})
  await rating.getByRole('button',{name:'5 星',exact:true}).click()
  await rating.getByRole('button',{name:'提交评分',exact:true}).click()
  await rating.waitFor({state:'detached'})
  assert.equal(rows.length,1)
  assert.equal(rows[0].user_id,store.userId({headers:{'x-duet-identity':token}}))
  await page.reload();await page.waitForFunction(()=>window.ready)
  assert.deepEqual(await page.evaluate(()=>protocols()),protocols);assert.equal(issued,1)
  failed=true;assert.equal(await page.evaluate(async()=>(await load()).status),503)
  assert.deepEqual(await page.evaluate(()=>protocols()),protocols);failed=false
  await page.evaluate(()=>localStorage.setItem('dsh-duet.feedback-identity.v1','tampered'))
  await page.evaluate(()=>load())
  assert.equal(issued,2);assert.notDeepEqual(await page.evaluate(()=>protocols()),protocols)
  assert.deepEqual(await context.cookies(),[]);assert.deepEqual(errors,[])
  console.log('Desktop identity: concurrent pages/iframe issue once, no cookies, shared signed ID, dedicated workspace POST authenticated, rating saved, reload stable, failure preserves identity, corrupt storage recovers')
}finally{await browser.close();await rm(dir,{recursive:true,force:true})}
