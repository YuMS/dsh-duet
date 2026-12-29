import test from 'node:test'
import assert from 'node:assert/strict'
import {runningDshVersion} from '../../src/host/runtime-metadata.mjs'
import {dshHostKind, diagnosticPayload} from '../../src/shared/diagnostics.mjs'

test('version comes from the actual CLI package, not neighbouring dependencies',()=>{
  const io={realpathSync:()=>'/runtime/dsh/lib/bin.js',readFileSync:path=>{
    const p=path.replaceAll('\\','/')
    if(p==='/runtime/dsh/package.json')return JSON.stringify({name:'@deepseek-ai/dsh',version:'0.2.2-rc.5'})
    return JSON.stringify({name:'unrelated',version:'99.0.0'})
  }}
  assert.equal(runningDshVersion('symlink',io),'0.2.2-rc.5')
  assert.equal(runningDshVersion('absent',{realpathSync(){throw Error('missing')}}),'')
  assert.equal(runningDshVersion('',{...io,readFileSync:()=>'{"name":"dsh-duet","version":"0.3.4"}'}),'')
})
test('DSH surface is independent of avatar presentation; diagnostics retain bounded metadata',()=>{
  assert.equal(dshHostKind({location:{protocol:'dsh-app:'}}),'desktop')
  assert.equal(dshHostKind({location:{protocol:'https:'},avatar:{presentation:'desktop'}}),'web')
  assert.equal(dshHostKind({}),'unknown')
  const value=diagnosticPayload({event:'browser.connection_start',host_kind:'desktop',dsh_version:'0.2.2-rc.5',client_os:'macos',host_os:'linux'})
  assert.deepEqual(value,{event:'browser.connection_start',host_kind:'desktop',dsh_version:'0.2.2-rc.5',client_os:'macos',host_os:'linux'})
  const invalid=diagnosticPayload({event:'proxy.failed',host_kind:'custom',dsh_version:'/private/path',user_agent:'private'})
  assert.deepEqual(invalid,{event:'proxy.failed'})
})
test('Desktop resolves the CLI in its own bundled runtime, not the plugin dependencies',()=>{
  const io={realpathSync:()=>'/desktop-host/lib/index.js',readFileSync:path=>{
    const p=path.replaceAll('\\','/')
    if (p === '/desktop-host/package.json') return '{"name":"@deepseek-ai/dsh-desktop-host","version":"0.2.2-rc.5"}'
    if (p === '/desktop/runtime/node_modules/@deepseek-ai/dsh/package.json') return '{"name":"@deepseek-ai/dsh","version":"0.2.2-rc.5"}'
    throw Error('missing')
  }}
  assert.equal(runningDshVersion('entry',io,'/desktop/runtime'),'0.2.2-rc.5')
  assert.equal(runningDshVersion('entry',io,'/missing'),'')
})
test('Desktop bundled CLI falls back to sibling @deepseek-ai/dsh when argv[2] is a subcommand',()=>{
  const io={realpathSync:()=>'/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js',readFileSync:path=>{
    const p=path.replaceAll('\\','/')
    if (p === '/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/package.json') {
      return '{"name":"@deepseek-ai/dsh-desktop-host","version":"0.4.0-rc.1"}'
    }
    if (p === '/app.asar/dsh/node_modules/@deepseek-ai/dsh/package.json') {
      return '{"name":"@deepseek-ai/dsh","version":"0.4.0-rc.1"}'
    }
    throw Error('missing')
  }}
  assert.equal(runningDshVersion('cli',io,'web'),'0.4.0-rc.1')
  assert.equal(runningDshVersion('cli',io,undefined),'0.4.0-rc.1')
})
