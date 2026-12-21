import { discoveryConfig, livePilot } from '../config';
import type { ConversationSessionContext } from './conversationService';
import { recordUsage } from './usage';

export function liveMoment(session:ConversationSessionContext) {
  const motion = session.journeyState.getSnapshot().movement;
  if (motion?.mode !== 'walking' || typeof motion.speedKmh !== 'number' ||
      !(motion.speedKmh >= 0 && motion.speedKmh <= discoveryConfig.walkingMaxSpeedKmh) ||
      !(Math.abs(Date.now()-Date.parse(motion.observedAt)) <= livePilot.maxFixAgeMs)) return;
  return session.conversationRuntime.getSnapshot().suspendedStory?.momentId;
}

export function liveAudioUsd(active:number, standby:number, wakeOnSpeech:boolean) {
  const billed = wakeOnSpeech ? active : Math.max(active,livePilot.startupCreditSec);
  return (billed * livePilot.activeUsdPerMinute + standby * livePilot.standbyUsdPerMinute) / 60;
}

// Client timing is diagnostic only. It cannot reduce budget reservations or grant access.
export class LivePilotMeter {
  readonly started = Date.now();
  tools = 0;
  turns = 0;
  workUsd = 0;
  constructor(readonly moment:string) {}
  get spent() { return this.workUsd + liveAudioUsd(livePilot.maxSessionMs/1000,0,false); }
  async finish(userId:string, receipt:unknown) {
    const r = (receipt ?? {}) as Record<string,unknown>;
    const bounded = (v:unknown,max:number) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max ? v : undefined;
    const elapsed = (Date.now()-this.started)/1000;
    const seconds = bounded(r.seconds,elapsed+1);
    const standby = livePilot.standby ? bounded(r.standbySeconds,elapsed+1) ?? 0 : 0;
    const active = bounded(r.activeSeconds,elapsed+1) ?? Math.max(0,elapsed-standby);
    const reason = typeof r.reason==='string' && ['close_requested','expired','content','remote_hangup','other'].includes(r.reason) ? r.reason : 'unconfirmed';
    const confirmed = r.confirmed === true && reason !== 'unconfirmed';
    const audioUsd = liveAudioUsd(active,standby,livePilot.standby);
    // Provider-work charges already have individual ledger rows. Do not double count.
    await recordUsage({userId,category:'realtime_voice',operation:'gpt-live-1.2',estimatedCostUsd:audioUsd,
      metadata:{confirmed,reason,seconds,active,standby,elapsed,startupMs:bounded(r.startupMs,elapsed*1000+1000),
        delegations:bounded(r.delegations,1000), turns:this.turns, tools:this.tools,workUsd:this.workUsd,
        estimatedTotalUsd:audioUsd+this.workUsd, eagerness:livePilot.eagerness, wakeOnSpeech:livePilot.standby}});
  }
}
