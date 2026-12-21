import type { RealtimeVoiceTransport } from './realtimeVoice';
export type NativeBenchmarkProvider = 'openai' | 'gemini';

/** The only provider-specific mobile selection point. Product lifecycle/UI remain neutral. */
export async function createNativeRealtimeVoiceTransport(
  benchmarkProvider?: NativeBenchmarkProvider,
): Promise<RealtimeVoiceTransport> {
  if (benchmarkProvider === 'gemini') {
    const {NativeGeminiVoiceTransport} = await import('./nativeGeminiVoiceTransport');
    return new NativeGeminiVoiceTransport();
  }
  const {NativeWebRtcVoiceTransport} = await import('./nativeWebRtcVoiceTransport');
  const {OpenAIRealtimeCodec} = await import('./openAIRealtimeCodec');
  return new NativeWebRtcVoiceTransport(new OpenAIRealtimeCodec());
}
