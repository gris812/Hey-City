import {
  mediaDevices,
  RTCPeerConnection,
  RTCSessionDescription,
  type MediaStream,
} from 'react-native-webrtc';
import { GptLiveCodec, liveTiming } from './gptLiveCodec';
import type { LiveDisconnectReceipt, RealtimeClientCommand, RealtimeClientConnection } from '@heycity/shared';
import type {
  RealtimeClientEvent,
  RealtimeVoiceTransport,
  Unsubscribe,
} from './realtimeVoice';

/** Provider-specific data-channel payloads are isolated in a codec, not UI/session code. */
export interface NativeRealtimeEventCodec {
  decode(payload: string): RealtimeClientEvent | null;
  encodeCommand(command: RealtimeClientCommand): string | string[] | undefined;
  configure?(input: { providerId: string; generation: number }): void;
}

/**
 * Native WebRTC requires an Expo development/native build. react-native-webrtc
 * cannot be loaded by Expo Go; see REALTIME_VOICE.md.
 */
export class NativeWebRtcVoiceTransport implements RealtimeVoiceTransport {
  readonly kind = 'native' as const;
  private readonly codec?: NativeRealtimeEventCodec;
  private live?: GptLiveCodec;
  private started = 0;
  private peer?: RTCPeerConnection;
  private stream?: MediaStream;
  private channel?: ReturnType<RTCPeerConnection['createDataChannel']>;
  private handlers = new Set<(event: RealtimeClientEvent) => void>();

  constructor(codec: NativeRealtimeEventCodec | undefined, private readonly microphoneOnly = false) {
    this.codec = codec;
  }

  async createClientOffer(): Promise<string> {
    this.started=Date.now();
    if (this.microphoneOnly) this.live=new GptLiveCodec();
    const peer = this.peer = new RTCPeerConnection();
    const stream = await mediaDevices.getUserMedia({ audio: true, video: false });
    if (this.peer !== peer) {
      for (const track of stream.getTracks()) track.stop();
      throw new Error('capture_cancelled');
    }
    this.stream = stream;
    peer.onconnectionstatechange = () => {
      if (this.peer === peer && (peer.connectionState === 'failed' || (this.live && peer.connectionState === 'disconnected'))) this.emit({type:'closed'});
    };
    for (const track of this.stream.getTracks()) {
      track.enabled = false;
      if (this.live) peer.addTransceiver(track,{direction:'sendonly',streams:[stream]});
      else peer.addTrack(track,stream);
    }
    const channel = this.channel = peer.createDataChannel(this.live ? 'oai-events' : 'hey-city-realtime-events');
    if (this.live) {
      channel.onclose = () => { if (this.peer===peer) this.emit({type:'closed'}); };
      channel.onerror = () => { if (this.peer===peer) this.emit({type:'error',code:'live_channel'}); };
    }
    this.channel.onmessage = (event: { data?: unknown }) => {
      if (this.peer !== peer || typeof event.data !== 'string') return;
      if (this.live) {
        this.live.receive(event.data,e=>this.emit(e),payload=>channel.send(payload));
        return;
      }
      const normalized = this.codec?.decode(event.data);
      if (normalized) this.emit(normalized);
    };
    const offer = await this.peer.createOffer({ offerToReceiveAudio: !this.live });
    if (this.peer !== peer) throw new Error('offer_cancelled');
    await peer.setLocalDescription(offer);
    return offer.sdp ?? '';
  }

  async connect(connection: RealtimeClientConnection): Promise<void> {
    if (!this.peer || connection.connection.kind !== 'webrtc_answer') throw new Error('native_webrtc_answer_missing');
    const channel=this.channel;
    if (this.live) {
      const sections=connection.connection.answerSdp.split(/^m=/m).slice(1);
      const audio=sections.find(s=>/^audio [1-9]/.test(s));
      if (connection.providerId!=='gpt_live' || connection.model!=='gpt-live-1.2' || !channel ||
          sections.length!==2 || !sections.some(s=>/^application [1-9]/.test(s)) ||
          audio?.match(/^a=(sendonly|sendrecv|recvonly|inactive)\r?$/gm)?.map(s=>s.trim()).join()!=='a=recvonly') throw Error('unsafe_live_answer');
      this.live.start(connection.providerSessionId, !!connection.connection.standby,this.started);
    }
    await this.peer.setRemoteDescription(new RTCSessionDescription({ type: 'answer', sdp: connection.connection.answerSdp }));
    if (this.live && channel) {
      if (channel.readyState !== 'open') await new Promise<void>((resolve,reject)=>{
        const timer=setTimeout(()=>reject(Error('live_channel_timeout')),liveTiming.channelMs);
        channel.onopen=()=>{clearTimeout(timer);resolve();};
      });
      if (this.channel!==channel) throw Error('closed');
      this.live.ready();
    }
  }

  configureSession(input: { providerId: string; generation: number }): void {
    this.codec?.configure?.(input);
  }

  async startCapture(): Promise<void> {
    if (!this.stream) throw new Error('microphone_not_ready');
    for (const track of this.stream.getAudioTracks()) track.enabled = true;
  }

  async stopCapture(): Promise<void> {
    for (const track of this.stream?.getAudioTracks() ?? []) track.enabled = false;
  }

  async interruptOutput(): Promise<void> {
    for (const receiver of this.peer?.getReceivers() ?? []) {
      if (receiver.track) receiver.track.enabled = false;
    }
    this.sendEncoded(this.codec?.encodeCommand({ type: 'cancel_response' }));
  }

  async applyCommands(commands: RealtimeClientCommand[]): Promise<void> {
    for (const command of commands) {
      if (command.type === 'cancel_response') {
        await this.interruptOutput();
        continue;
      }
      if (command.type === 'close') {
        await this.close();
        continue;
      }
      const payload = this.codec?.encodeCommand(command);
      if (!payload || this.channel?.readyState !== 'open') throw new Error('realtime_data_channel_not_ready');
      this.sendEncoded(payload);
    }
  }

  async close(): Promise<LiveDisconnectReceipt|void> {
    const channel=this.channel;
    const receipt=await this.live?.drain(channel?.readyState==='open' ? payload=>channel.send(payload) : undefined);
    this.live=undefined;
    for (const track of this.stream?.getTracks() ?? []) track.stop();
    this.stream = undefined;
    const peer = this.peer;
    this.peer = undefined;
    this.channel?.close();
    this.channel = undefined;
    peer?.close();
    this.handlers.clear();
    return receipt;
  }

  onEvent(handler: (event: RealtimeClientEvent) => void): Unsubscribe {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  private emit(event: RealtimeClientEvent): void {
    if (!this.microphoneOnly && event.type === 'response_started') {
      for (const receiver of this.peer?.getReceivers() ?? []) {
        if (receiver.track) receiver.track.enabled = true;
      }
    }
    for (const handler of this.handlers) handler(event);
  }

  private sendEncoded(payload: string | string[] | undefined): void {
    if (!payload || this.channel?.readyState !== 'open') return;
    for (const item of Array.isArray(payload) ? payload : [payload]) this.channel.send(item);
  }
}
