import { randomUUID } from 'node:crypto';
import { livePilot, realtimeVoice, server } from '../config';
import { transaction } from '../services/database';
import type { RealtimeClientConnection, RealtimeConversationProvider, RealtimeSessionConfig, RealtimeCloseReason } from './contracts';
import { ProviderSessionBase } from './providerSessionBase';

const endpoint = 'https://api.openai.com/v1/live/sessions';
const model = 'gpt-live-1.2';
export const liveEnabled = () => ['staging','development','test'].includes(server.nodeEnv) &&
  realtimeVoice.nativeBenchmarkProviderOverrideEnabled && livePilot.budgetUsd >= livePilot.reservationUsd;

// Fail closed across processes and restarts. Failed starts also consume one reservation.
// Reservations are guardrails, never entered as provider charges.
export async function reserveSmokeSlot(): Promise<void> {
  await transaction(async run => {
    await run("SELECT pg_advisory_xact_lock(hashtext('m4_live_smoke_54'))");
    const [row] = await run<{n:string}>("SELECT count(*) AS n FROM usage_events WHERE operation='m4_live_smoke_54'");
    if ((Number(row.n) + 1) * livePilot.reservationUsd > livePilot.budgetUsd) throw new Error('Pilot limit reached');
    await run("INSERT INTO usage_events(category,operation) VALUES ('realtime_voice','m4_live_smoke_54')");
  });
}

type Options = { apiKey:string; fetchImpl:typeof fetch; reserve?:()=>Promise<void> };

export class GptLiveProvider implements RealtimeConversationProvider {
  readonly id = 'gpt_live';
  constructor(private readonly options: Options) {}
  async createSession(config: RealtimeSessionConfig) {
    if (!liveEnabled() || !this.options.apiKey || config.clientTransport !== 'native') throw new Error('Live unavailable');
    return new GptLiveSession(this.options);
  }
}

// The pilot negotiates outbound microphone audio only. Never install an audio
// answer capable of sending independent model speech into the device mixer.
export function audioOnlySdp(sdp: unknown, direction: 'sendonly'|'recvonly'): sdp is string {
  if (typeof sdp !== 'string' || sdp.length > 64000 || !sdp.startsWith('v=0')) return false;
  const sections = sdp.split(/^m=/m).slice(1);
  const audio = sections.find(s => /^audio [1-9]/.test(s));
  return sections.length === 2 && !!audio && sections.some(s => /^application [1-9]/.test(s)) &&
    audio.match(/^a=(sendonly|recvonly|inactive|sendrecv)\r?$/gm)?.map(s => s.trim()).join() === 'a=' + direction;
}

class GptLiveSession extends ProviderSessionBase {
  readonly model = model;
  readonly providerSessionId = randomUUID();
  readonly groundedRenderingSupport = 'tts_only' as const;
  private remoteId?: string;
  private issued = false;
  constructor(private readonly options: Options) { super(); }
  private request(url:string, body?:unknown) {
    return this.options.fetchImpl(url, {
      method:body ? 'POST' : 'GET',
      headers:{Authorization:'Bearer ' + this.options.apiKey, 'Content-Type':'application/json'},
      ...(body ? {body:JSON.stringify(body)} : {}),
      signal:AbortSignal.timeout(realtimeVoice.connectionTimeoutMs),
    });
  }
  async issueClientConnection(request?:{clientSdp?:string}):Promise<RealtimeClientConnection> {
    this.assertOpen();
    if (this.issued || !audioOnlySdp(request?.clientSdp,'sendonly')) throw new Error('Expected a microphone-only offer');
    this.issued = true;
    const access = await this.request('https://api.openai.com/v1/models/' + model);
    if (!access.ok || (await access.json() as {id?:string}).id !== model) throw new Error('Live access unavailable');
    this.assertOpen();
    await (this.options.reserve ?? reserveSmokeSlot)();
    this.assertOpen();
    const response = await this.request(endpoint, {
      session:{
        model, store:false, speech_eagerness:livePilot.eagerness,
        instructions:'Delegate every caller turn to the client. Never answer, acknowledge, suggest a location or take action independently. The application handles all playback.',
        delegation:{type:'client', acknowledgement_delay_ms:livePilot.acknowledgementDelayMs},
        ...(livePilot.standby ? {wake_policy:{type:'speech'}, idle_timeout_s:livePilot.standbyAfterSec} : {}),
      },
      transport:{type:'webrtc', sdp:request.clientSdp},
    });
    if (!response.ok) throw new Error('Live connection rejected');
    const data = await response.json() as {session?:{id?:string;model?:string};transport?:{type?:string;sdp?:string}};
    const id = data.session?.id;
    if (typeof id !== 'string' || !id || id.length > 256) throw new Error('Invalid Live response');
    this.remoteId = id;
    if (this.closed || data.transport?.type !== 'webrtc' || !audioOnlySdp(data.transport.sdp,'recvonly') ||
        (data.session?.model && data.session.model !== model)) {
      await this.hangup();
      throw new Error('Unsafe Live negotiation');
    }
    return {providerId:'gpt_live', providerSessionId:this.providerSessionId, transport:'native',model,
      expiresAt:new Date(Date.now()+livePilot.maxSessionMs).toISOString(),
      connection:{kind:'webrtc_answer',answerSdp:data.transport.sdp, standby:livePilot.standby}};
  }
  async submitAnswer():Promise<never> { throw new Error('Live requires grounded SpeechProvider'); }
  async cancelResponse() { /* Remote audio is never negotiated. M3 and the local player cancel. */ }
  async close(reason:RealtimeCloseReason) {
    await super.close(reason);
    await this.hangup();
  }
  private async hangup() {
    const id = this.remoteId;
    if (!id) return;
    this.remoteId = undefined;
    // Best effort only. A WebRTC disconnect is confirmed by session.closed, not HTTP.
    await this.request(endpoint + '/' + encodeURIComponent(id) + '/hangup', {}).catch(()=>undefined);
  }
}
