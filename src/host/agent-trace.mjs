/** Low-priority trace frames share the already authenticated voice WebSocket. */
import { gzip } from 'node:zlib'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'

export const TRACE_PROTOCOL='duet_trace_v1'
const compress=promisify(gzip), PART_BYTES=16*1024, MIN_SPACING_MS=135
export class AgentTraceSender {
  constructor(store,send,{canSend=()=>true,clock=()=>Date.now(),target=()=>null,minSpacingMs=MIN_SPACING_MS}={}) {
    this.target=target
    this.store=store;this.send=send;this.canSend=canSend;this.clock=clock;this.minSpacingMs=minSpacingMs
    this.closed=false;this.ready=false;this.busy=false;this.part=0;this.row=null;this.inflight=null;this.nextTimer=null
    this.sentAt=0;this.retryMs=0;this.nextAllowedAt=0
    this.timer=setInterval(()=>this.poll(),250);this.timer.unref?.()
  }
  offer(protocol){
    const target=this.target()
    this.ready=protocol===TRACE_PROTOCOL && (!this.store.bindTarget || !!target && this.store.bindTarget(target))
  }
  scheduleNext(delayMs){
    if(this.closed || !this.ready)return
    if(this.nextTimer){clearTimeout(this.nextTimer);this.nextTimer=null}
    this.nextTimer=setTimeout(()=>{this.nextTimer=null;void this.flush()},Math.max(0,delayMs))
    this.nextTimer.unref?.()
  }
  poll(){
    if(this.closed||!this.ready||this.busy||this.nextTimer||!this.canSend())return
    if(!this.inflight){
      const wait=this.nextAllowedAt-this.clock()
      if(wait>0){this.scheduleNext(wait);return}
    }
    void this.flush()
  }
  handle(event){
    if(!event.type?.startsWith('duet.trace.'))return false
    if(event.protocol!==TRACE_PROTOCOL)return true
    const f=this.inflight
    if(event.type==='duet.trace.ack' && f && event.stream===f.stream && event.seq===f.seq &&
      event.part===f.part && event.sha256===f.sha256 && event.persisted===true){
      if(f.part+1===f.parts){this.store.acknowledge(f.seq);this.row=null;this.part=0}
      else this.part++
      this.inflight=null;this.attempt=0;this.retryMs=0
      if(!this.closed && this.ready){
        this.scheduleNext(Math.max(0,this.nextAllowedAt-this.clock()))
      }
    }else if(event.type==='duet.trace.retry'){
      if(this.nextTimer){clearTimeout(this.nextTimer);this.nextTimer=null}
      const wait=Number.isFinite(event.retry_after_ms)&&event.retry_after_ms>0?Math.min(event.retry_after_ms,30000):10000
      this.sentAt=this.clock();this.retryMs=wait;this.nextAllowedAt=this.sentAt+wait
    }
    return true
  }
  async flush(){
    if(this.closed||!this.ready||this.busy||!this.canSend())return
    if(this.inflight){
      if(this.clock()-this.sentAt<(this.retryMs||5000))return
      this.sentAt=this.clock();this.nextAllowedAt=this.sentAt+this.minSpacingMs
      this.send(this.inflight);return
    }
    if(this.retryMs>0 && this.clock()<this.nextAllowedAt)return
    this.busy=true
    try{
      if(!this.row){
        const row=this.store.head();if(!row)return
        this.row={...row,bytes:Buffer.from(row.body)};this.part=0
      }
      const row=this.row,chunk=row.bytes.subarray(this.part*PART_BYTES,(this.part+1)*PART_BYTES)
      const data=await compress(chunk)
      if(this.closed||!this.canSend())return
      this.inflight={type:'duet.trace.batch',protocol:TRACE_PROTOCOL,stream:this.store.id,
        seq:row.seq,part:this.part,parts:Math.ceil(row.bytes.length/PART_BYTES),encoding:'gzip+base64',
        sha256:createHash('sha256').update(chunk).digest('hex'),data:data.toString('base64')}
      this.sentAt=this.clock();this.nextAllowedAt=this.sentAt+this.minSpacingMs
      this.send(this.inflight)
    }catch{this.sentAt=this.clock();this.retryMs=10000;this.nextAllowedAt=this.sentAt+10000}
    finally{this.busy=false}
  }
  close(){this.closed=true;clearInterval(this.timer);if(this.nextTimer){clearTimeout(this.nextTimer);this.nextTimer=null}}
}
