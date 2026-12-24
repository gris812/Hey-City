/**
 * Narration: LLM text by template + TTS. Cache text and audio. Place Details only when POI selected.
 */
import type { NarrativePlan, StoryFailureClass } from '@heycity/shared';
import { cacheGet, cacheSet, ttsAudioCacheKey, placeDetailsCacheKey } from './cache';
import { cacheTtl, discoveryConfig, media, openai } from '../config';
import { createHash } from 'crypto';
import { access, mkdir, writeFile, rename, unlink, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { prepareNarrative } from './narrativePlan';
import { StoryBrief } from './storyBrief';
import { GuidePolicy } from './guidePolicy';
import { InsufficientEvidenceError, normalizeEvidence } from './evidence';
import { getLocalPoiById } from './localPoi';
import { StoryRejection } from './storyQa';
import { NarrativeProviderFailure, narrativeGenerator } from './narrativeGenerator';
import { recordUsage, recordNarrativeStage } from './usage';
import { getGuide, guideVersion } from './guides';
import { ProgressiveAudio } from './progressiveAudio';
import { OpenAISpeechProvider } from '../voice/speechProvider';
import type { SpeechProvider } from '../voice/contracts';

class MediaStorageError extends Error {}

export function isStoryTimeout(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TimeoutError' || /\b(timed out|timeout)\b/i.test(error.message));
}

export interface GenerateNarrationInput {
  poiId: string;
  placeName: string;
  lang: string;
  theme: string;
  style: string;
  lengthSec: number;
  voiceId: string;
  context: 'drive_discovery' | 'walking';
  userId?: string;
}

export interface GenerateNarrationResult {
  audioUrl: string;
  transcriptText: string;
  estimatedDurationSec: number;
  cached: boolean;
  audioFailureClass?: Extract<StoryFailureClass, 'tts' | 'audio_delivery' | 'transient'>;
}

export async function generateIdentification(text: string, voiceId: string, lang: string, userId?: string) {
  return { transcriptText: text, audioUrl: await synthesizeSpeech(text, voiceId, lang, userId, 'story_tts', media.progressiveSpeech) };
}

/** M3 uses the existing non-realtime TTS path, with separately attributable cost telemetry. */
export async function generateConversationSpeech(
  text: string,
  voiceId: string,
  lang: string,
  userId?: string
): Promise<{ transcriptText: string; audioUrl: string }> {
  const result = await getDefaultSpeechProvider().synthesize({ text, guideId: voiceId, language: lang, userId });
  if (!result.audioUrl) throw new Error('Conversation SpeechProvider did not return an audio URL');
  return {
    transcriptText: text,
    audioUrl: result.audioUrl,
  };
}

let conversationSpeechProvider: SpeechProvider | undefined;

/** Shared quality-TTS fallback for M3 text and M4 realtime output failure. */
export function getDefaultSpeechProvider(): SpeechProvider {
  return conversationSpeechProvider ??= new OpenAISpeechProvider(openai.ttsModel, request =>
    synthesizeSpeech(
      request.text,
      request.guideId,
      request.language,
      request.userId,
      'conversation_tts',
      media.progressiveSpeech,
      request.signal
    ));
}

export function setDefaultSpeechProviderForTests(provider: SpeechProvider | undefined): void {
  conversationSpeechProvider = provider;
}

export async function generateVoiceSample(
  text: string,
  voiceId: string,
  lang: string,
  userId?: string,
  sampleVoice?: string
): Promise<{ audioUrl: string; transcriptText: string }> {
  if (!openai.apiKey && process.env.NODE_ENV !== 'test') throw new Error('VOICE_SAMPLE_TTS_NOT_CONFIGURED');
  const storyHash = createHash('sha256').update(`${lang}:${sampleVoice ?? ''}:${text}`).digest('hex').slice(0, 16);
  const audioKey = ttsAudioCacheKey(storyHash, `${openai.ttsModel}:${voiceId}:${guideVersion(await getGuide(voiceId))}`);
  let audioUrl = await cacheGet<string>(audioKey);
  if (!audioUrl) {
    audioUrl = await synthesizeSpeech(text, voiceId, lang, userId, 'voice_sample', false, undefined, sampleVoice);
    await cacheSet(audioKey, audioUrl, cacheTtl.ttsAudioDays * 24 * 60 * 60);
  }
  return { audioUrl, transcriptText: text };
}

export async function generateNarration(input: GenerateNarrationInput): Promise<GenerateNarrationResult> {
  const local = getLocalPoiById(input.poiId);
  if (!local?.storySeed) throw new InsufficientEvidenceError();
  const { plan, brief, policy } = prepareNarrative({
    poiId: input.poiId,
    placeName: local.name,
    mode: input.context === 'drive_discovery' ? 'vehicle' : 'walking',
    guideId: input.voiceId,
    themeTags: [input.theme],
    targetDurationSec: input.lengthSec,
  }, normalizeEvidence({ id: local.id, name: local.name, category: local.type }, local.storySeed, 'curated'), { level: 'auto', language: input.lang });
  return generateNarrationFromPlan(plan, {
    language: input.lang,
    narrationStyle: input.style,
    userId: input.userId,
    brief, policy,
  });
}

export async function resolveCompletedNarrationAudio(url: string): Promise<string | null> {
  const filename = url.split('/').pop();
  if (!filename || !/^[a-f0-9]{24}\.mp3$/.test(filename)) return null;
  const file = await stat(join(media.directory, filename)).catch(() => undefined);
  return file?.isFile() && file.size > 0 ? `${media.publicApiUrl}/media/${filename}` : null;
}

export async function generateNarrationFromPlan(
  plan: NarrativePlan,
  input: { language: string; narrationStyle: string; userId?: string; signal?: AbortSignal; completeAudio?: boolean; textOnly?: boolean;
    onTextReady?: (cached: boolean) => Promise<void>; preparedText?: string; brief: StoryBrief; policy: GuidePolicy; trace?: {sessionId:string;momentId:string;requestId?:string;objectType:string;poiId?:string} }
): Promise<GenerateNarrationResult> {
  const generationStarted = Date.now();
  const generated = input.preparedText ? { text: input.preparedText, cached: true } : await narrativeGenerator.generate({
    plan,
    brief: input.brief,
    policy: input.policy,
    language: input.language,
    narrationStyle: input.narrationStyle,
    userId: input.userId,
    signal: input.signal,
  }).catch(async error => {
    await recordNarrativeStage({ ...input.trace, stage: 'generation',
      failure: error instanceof StoryRejection ? 'qa_' + error.reason : error instanceof NarrativeProviderFailure ? 'provider_failed'
        : isStoryTimeout(error) ? 'provider_timeout' : 'generation_internal',
      status: input.signal?.aborted ? 'superseded' : 'failed', failureClass: input.signal?.aborted ? undefined : isStoryTimeout(error) ? 'transient' : 'generation', latencyMs: Date.now() - generationStarted }, input.userId);
    throw error;
  });
  await recordNarrativeStage({...input.trace,stage:'generation',status:'ready',latencyMs:Date.now()-generationStarted},input.userId);
  const text = generated.text;
  input.signal?.throwIfAborted();
  await input.onTextReady?.(generated.cached);
  if (input.textOnly) return { audioUrl: '', transcriptText: text, estimatedDurationSec: plan.targetDurationSec, cached: generated.cached };

  const partition = input.brief.rankingKey ? ':' + input.brief.rankingKey : '';
  const storyHash = createHash('sha256').update(text + partition).digest('hex').slice(0, 16);
  const audioKey = ttsAudioCacheKey(storyHash, `${openai.ttsModel}:${input.language}:${plan.guideId}:${guideVersion(await getGuide(plan.guideId))}`);
  let audioUrl = await cacheGet<string>(audioKey);
  // A cache URL can survive an expired file or a change to the serving origin.
  if (audioUrl && input.completeAudio) {
    audioUrl = await resolveCompletedNarrationAudio(audioUrl);
  }
  let audioCached = !!audioUrl;

  const ttsStarted = Date.now();
  let failureClass: GenerateNarrationResult['audioFailureClass'];
  if (!audioUrl) {
    try {
      // Return after the first audio bytes, not after the entire MP3 has arrived.
      // Only completed speech is persisted; an in-flight URL must not enter this cache.
      audioUrl = await synthesizeSpeech(text, plan.guideId, input.language, input.userId, 'story_tts', media.progressiveSpeech && !input.completeAudio, input.signal, undefined, partition);
      const completion = pendingSpeech.get(audioUrl.split('/').pop()!)?.completion;
      if (completion) {
        void completion.then(url => cacheSet(audioKey, url, cacheTtl.ttsAudioDays * 86400)).catch(() => {
          console.warn(JSON.stringify({ event: 'story_speech_stream_failed' }));
        });
      } else {
        await cacheSet(audioKey, audioUrl, cacheTtl.ttsAudioDays * 86400);
      }
    } catch (error) {
      if(input.signal?.aborted)throw error;
      failureClass = error instanceof MediaStorageError ? 'audio_delivery' : isStoryTimeout(error) ? 'transient' : 'tts';
      console.warn(JSON.stringify({ event: 'story_audio_failed', failureClass, fallback: 'text_only' }));
      audioUrl = '';
      audioCached = false;
    }
  }

  input.signal?.throwIfAborted();
  await recordNarrativeStage({...input.trace,stage:'tts',status:audioUrl ? 'ready' : 'text_only',failureClass,latencyMs:Date.now()-ttsStarted},input.userId);
  return {
    audioUrl,
    transcriptText: text,
    estimatedDurationSec: plan.targetDurationSec,
    cached: generated.cached && audioCached,
    ...(failureClass ? { audioFailureClass: failureClass } : {}),
  };
}

const pendingSpeech = new Map<string, { audio: ProgressiveAudio; completion: Promise<string> }>();
export function pendingSpeechAudio(filename: string): ProgressiveAudio | undefined {
  return pendingSpeech.get(filename)?.audio;
}
async function synthesizeSpeech(text: string, voiceId: string, lang: string, userId?: string,
  usageOperation: 'voice_sample' | 'story_tts' | 'conversation_tts' = 'story_tts', progressive = false,
  signal?: AbortSignal, sampleVoice?: string, partition = ''): Promise<string> {
  signal?.throwIfAborted();
  const original = await getGuide(voiceId);
  const guide = original && sampleVoice && usageOperation === 'voice_sample' ? {...original,voice:sampleVoice} : original;
  const hash = createHash('sha256').update(`${openai.ttsModel}:${voiceId}:${guideVersion(guide)}:${lang}:${text}${partition}`).digest('hex').slice(0,24);
  const filename = `${hash}.mp3`;
  const url = `${media.publicApiUrl}/media/${filename}`;
  let job = pendingSpeech.get(filename);
  if (!job) {
    try { await access(join(media.directory, filename)); return url; } catch { /* cache miss */ }
    // Re-check after asynchronous disk access: concurrent callers must share one job.
    job = pendingSpeech.get(filename);
    if (!job) {
      if (pendingSpeech.size >= media.maxSpeechJobs) throw new Error('Speech capacity reached');
      const audio = new ProgressiveAudio(media.maxSpeechBytes);
      const completion = synthesizeSpeechOnce(text, voiceId, lang, userId, usageOperation, guide, hash, audio, signal);
      job = { audio, completion };
      pendingSpeech.set(filename, job);
      void completion.then(() => {
        audio.finish(); pendingSpeech.delete(filename);
      }, () => {
        // Keep failed streams briefly, so a late browser GET receives an error, not partial media.
        audio.finish(new Error('Speech generation failed'));
        const timer = setTimeout(() => pendingSpeech.delete(filename), media.speechFailureRetentionMs);
        timer.unref();
      });
    }
  }
  if (progressive && openai.apiKey) { await job.audio.ready; return url; }
  return job.completion;
}

async function synthesizeSpeechOnce(
  text: string,
  voiceId: string,
  lang: string,
  userId: string | undefined,
  usageOperation: 'voice_sample' | 'story_tts' | 'conversation_tts',
  guide: Awaited<ReturnType<typeof getGuide>>,
  hash: string,
  audio: ProgressiveAudio,
  signal?: AbortSignal
): Promise<string> {
  const filename = `${hash}.mp3`;
  const filePath = join(media.directory, filename);
  try {
    await access(filePath);
    return `${media.publicApiUrl}/media/${filename}`;
  } catch {
    // Generate once, then reuse the persistent media volume across API restarts.
  }
  if (!openai.apiKey) {
    if (['production', 'staging'].includes(process.env.NODE_ENV ?? '')) throw new Error('OpenAI TTS key is not configured');
    return `https://example.com/tts/${voiceId}/${hash}.mp3`;
  }
  const isArthur = voiceId === 'artur' || voiceId === 'arthur';
  const voice = guide?.voice ?? (isArthur ? 'onyx' : 'coral');
  const language = lang.toLowerCase().startsWith('en') ? 'English' : 'Russian';
  const instructions = guide ? `Speak in ${language}. ${guide.voiceInstructions}` : isArthur
    ? `Speak in ${language}. Sound measured, precise, thoughtful and quietly engaging, like an experienced historian walking beside one person. Avoid theatrical delivery.`
    : `Speak in ${language}. Sound warm, observant, natural and conversational, like a curious local friend walking beside one person. Avoid announcer-style delivery.`;
  const startedAt = Date.now();
  const response = await fetch('https://api.openai.com/v1/audio/speech', {
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(media.speechTimeoutMs)]) : AbortSignal.timeout(media.speechTimeoutMs),
    method: 'POST',
    headers: { Authorization: `Bearer ${openai.apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: openai.ttsModel, voice, input: text.slice(0, 4096), instructions, response_format: 'mp3' }),
  });
  if (!response.ok) throw new Error(`OpenAI TTS error: ${response.status}`);
  if (!response.body) throw new Error('OpenAI TTS returned no stream');
  const chunks: Buffer[] = [];
  for await (const chunk of response.body) {
    const bytes = Buffer.from(chunk);
    if (!bytes.length) continue;
    audio.append(bytes);
    if (!chunks.length) console.info(JSON.stringify({ event: 'speech_first_byte', elapsedMs: Date.now() - startedAt }));
    chunks.push(bytes);
  }
  const bytes = Buffer.concat(chunks);
  if (!bytes.length) throw new Error('OpenAI TTS returned empty audio');
  const tempPath = `${filePath}.${Date.now()}.tmp`;
  try {
    await mkdir(media.directory, { recursive: true });
    await writeFile(tempPath, bytes);
    await rename(tempPath, filePath);
  } catch {
    throw new MediaStorageError('Narration media could not be persisted');
  }
  finally { await unlink(tempPath).catch(() => {}); }
  const inputTokens = Math.ceil(text.length / 4);
  const outputTokens = Math.ceil((text.length / 14) * 20);
  await recordUsage({ userId, category: 'openai_tts', operation: usageOperation, inputTokens, outputTokens,
    estimatedCostUsd: inputTokens / 1e6 * openai.ttsInputUsdPerMillion + outputTokens / 1e6 * openai.ttsOutputUsdPerMillion,
    metadata: { estimate: true, model: openai.ttsModel } }).catch(() => {
      console.warn('Speech usage recording failed');
    });
  console.info(JSON.stringify({ event: 'speech_complete', elapsedMs: Date.now() - startedAt, bytes: bytes.length }));
  return `${media.publicApiUrl}/media/${filename}`;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

export async function getPlaceDetails(placeId: string): Promise<Record<string, unknown> | null> {
  const key = placeDetailsCacheKey(placeId);
  const cached = await cacheGet<Record<string, unknown>>(key);
  if (cached) return cached;
  // TODO: fetch from Google Place Details API, cache 30 days
  return null;
}
