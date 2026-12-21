import type { RealtimeVoiceTransport } from './realtimeVoice';
export type NativeBenchmarkProvider = 'openai' | 'gemini' | 'gpt_live';

/** The only provider-specific mobile selection point. Product lifecycle/UI remain neutral. */
export async function createNativeRealtimeVoiceTransport(
  benchmarkProvider?: NativeBenchmarkProvider,
): Promise<RealtimeVoiceTransport> {
  if (benchmarkProvider === 'gemini') {
    const {NativeGeminiVoiceTransport} = await import('./nativeGeminiVoiceTransport');
    return new NativeGeminiVoiceTransport();
  }
  const {NativeWebRtcVoiceTransport} = await import('./nativeWebRtcVoiceTransport');
  if (benchmarkProvider === 'gpt_live') {
    return new NativeWebRtcVoiceTransport(undefined, true);
  }
  const {OpenAIRealtimeCodec} = await import('./openAIRealtimeCodec');
  return new NativeWebRtcVoiceTransport(new OpenAIRealtimeCodec());
}
