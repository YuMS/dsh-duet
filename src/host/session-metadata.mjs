/** Shared, connection-scoped diagnostics for both voice modes. No account identity. */
import {randomUUID} from 'node:crypto'
import {PLUGIN_VERSION} from '../shared/state.mjs'
import {operatingSystem, releaseVersion} from '../shared/diagnostics.mjs'
import {runtimeMetadata} from './runtime-metadata.mjs'

function identifier(value){
  return typeof value==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(value)?value:''
}
export function sessionMetadata(params,mode,anonymousUserId,runtime=runtimeMetadata){
  if(!['online','tts_only'].includes(mode))throw Error('invalid_voice_mode')
  return Object.freeze({name:'dsh-duet',version:(params.get('plugin_version')||'').slice(0,64),
    protocol_major:1,metadata_version:'duet_session_v1',mode,
    host_version:PLUGIN_VERSION,page_binding:'connection_owner_v1',
    host_kind:['web','desktop'].includes(params.get('host_kind'))?params.get('host_kind'):'unknown',
    ...(releaseVersion(runtime.dsh_version)?{dsh_version:runtime.dsh_version}:{}),
    client_os:operatingSystem(params.get('client_os')),
    host_os:operatingSystem(({win32:'windows',darwin:'macos'})[process.platform] || process.platform),
    client_trace_id:identifier(params.get('client_trace_id'))||randomUUID(),
    page_id:identifier(params.get('page_id')),
    ...(typeof anonymousUserId==='string'&&/^anon_[a-f0-9]{32}$/.test(anonymousUserId)
      ?{anonymous_user_id:anonymousUserId,identity_kind:'anonymous_browser'}:{})})
}
