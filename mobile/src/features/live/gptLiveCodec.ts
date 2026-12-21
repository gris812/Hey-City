import type { LiveDisconnectReceipt } from '@heycity/shared';
import type { RealtimeClientEvent } from './realtimeVoice';

export const liveTiming = { walkingKmh:7, fixAgeMs:30000, graceMs:400, closeMs:1800, channelMs:12000, idleMs:25000, maxMs:120000, maxEvents:4096, maxText:1000 };
type Fragment = { text:string; start:number; end:number };
type Emit = (event:RealtimeClientEvent)=>void;
type Sender = (payload:string)=>void;

/** WebRTC Live has no final transcript event. A delegation fences one caller
 * utterance by provider offset. No timer or transcript alone can run M3. */
export class GptLiveCodec {
  private seen = new Set<string>();
  private delegated = new Set<string>();
  private fragments:Fragment[] = [];
  private fence = -1;
  private pending?: {id:string; offset:number; timer:ReturnType<typeof setTimeout>};
  private closing = false;
  private drained?:()=>void;
  private confirmed = false;
  private reason:LiveDisconnectReceipt['reason'] = 'unconfirmed';
  private usage?:number;
  private paused = false;
  private standbyMs = 0;
  private since = 0;
  private connected = 0;
  private startupMs = 0;
  private key = '';
  private origin = 0;

  constructor(private readonly now=()=>Date.now(), private readonly timing=liveTiming) {}
  start(key:string, standby:boolean, startedAt:number) {
    this.key = key;
    this.origin = startedAt;
    this.paused = standby;
    this.since = this.connected = this.now();
  }
  ready() { this.startupMs = this.now()-this.origin; }
  receive(raw:string, emit:Emit, send:Sender) {
    try {
      const e = JSON.parse(raw);
      if (!e || typeof e.type !== 'string' || this.confirmed) return;
      if (e.type === 'session.closed' || e.type === 'session.usage.updated') {
        const seconds=e.usage?.seconds;
        if (Number.isFinite(seconds) && seconds>=0) this.usage=seconds; // cumulative snapshot
        if (e.type === 'session.closed') {
          this.confirmed=true;
          this.reason=['close_requested','expired','content','remote_hangup'].includes(e.reason) ? e.reason : 'other';
          this.drained?.();
          if (!this.closing) emit({type:'closed'});
        }
        return;
      }
      if (this.closing) return;
      if (e.type==='session.paused' || e.type==='session.resumed') {
        this.account();
        this.paused=e.type==='session.paused';
        return;
      }
      if (e.type==='error' || e.type==='session.error' || e.type==='session.command.rejected') throw Error();
      if (e.type!=='session.input_transcript.delta' && e.type!=='session.delegation.created') return;
      if (typeof e.event_id !== 'string' || !e.event_id || this.seen.size >= this.timing.maxEvents) throw Error();
      if (this.seen.has(e.event_id)) return;
      this.seen.add(e.event_id);
      if (e.type==='session.input_transcript.delta') {
        const {delta:text,start_ms:start,end_ms:end}=e;
        if (typeof text!=='string' || !Number.isFinite(start) || !Number.isFinite(end) || start<0 || end<start || end>this.timing.maxMs) throw Error();
        if (!text || end <= this.fence) return;
        if (start < this.fence) throw Error();
        if (this.pending && end > this.pending.offset) {
          // A correction arrived before commit. Discard the pending turn.
          this.dropPending();
          if (start < this.fence) throw Error();
        }
        if (!this.fragments.length) emit({type:'speech_started'});
        this.fragments.push({text,start,end});
        if (this.fragments.reduce((n,f)=>n+f.text.length,0)>this.timing.maxText) throw Error();
        return;
      }
      const id=e.delegation?.id, offset=e.offset_ms;
      if (e.delegation?.target!=='client' || !Number.isFinite(offset) || offset<0 || offset>this.timing.maxMs ||
          typeof id!=='string' || !/^[A-Za-z0-9_-]{1,120}$/.test(id)) throw Error();
      if (this.delegated.has(id) || offset<=this.fence || (this.pending && offset<=this.pending.offset)) return;
      this.delegated.add(id);
      send(JSON.stringify({type:'session.thinking.append',event_id:'ack_'+this.delegated.size,delegation_id:id,content:''}));
      this.dropPending();
      if (this.fragments.some(f=>f.end>offset)) {
        this.fence=offset;
        this.fragments=this.fragments.filter(f=>f.end>offset);
        return;
      }
      this.pending={id,offset,timer:setTimeout(()=>{
        if (this.closing || this.pending?.id!==id) return;
        const parts=this.fragments.sort((a,b)=>a.start-b.start);
        const text=parts.map(f=>f.text).join('').trim();
        this.dropPending();
        if (!text) return;
        emit({type:'speech_ended'});
        emit({type:'user_turn',turn:{providerId:'gpt_live',voiceTurnId:id,isFinal:true,text,
          startedAt:new Date(this.connected+parts[0].start).toISOString(),
          endedAt:new Date(this.connected+parts[parts.length-1].end).toISOString()}});
      },this.timing.graceMs)};
    } catch { emit({type:'error',code:'invalid_live_event'}); }
  }
  private dropPending() {
    if (!this.pending) return;
    clearTimeout(this.pending.timer);
    this.fence=this.pending.offset;
    this.fragments=this.fragments.filter(f=>f.end>this.fence);
    this.pending=undefined;
  }
  private account() {
    const now=this.now();
    if (this.paused) this.standbyMs+=Math.max(0,now-this.since);
    this.since=now;
  }
  async drain(send?:Sender):Promise<LiveDisconnectReceipt|undefined> {
    this.closing=true;
    this.dropPending();
    this.fragments=[];
    if (!this.key) return;
    if (!this.confirmed && send) await new Promise<void>(resolve=>{
      const timer=setTimeout(resolve,this.timing.closeMs);
      this.drained=()=>{clearTimeout(timer);resolve();};
      try {send(JSON.stringify({type:'session.close',event_id:'close_1'}));} catch {this.drained();}
    });
    this.account();
    const elapsed=Math.max(0,this.since-this.connected);
    return {providerSessionId:this.key,reason:this.reason,confirmed:this.confirmed,seconds:this.usage,
      activeSeconds:Math.max(0,elapsed-this.standbyMs)/1000,standbySeconds:this.standbyMs/1000,
      startupMs:this.startupMs,delegations:this.delegated.size};
  }
}
