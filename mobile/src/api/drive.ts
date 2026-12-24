import {config} from '../config';
import {acceptRevision, trialLink, trialHolding, trialPayload} from '../features/live/storyTrial';
import type {
  DrivePingResult,
  StoryFinishReason,
  StoryFinishResult,
} from '@heycity/shared';
import { apiFetch } from './client';
import { toDriveBackendVoiceId, type CanonicalGuideId } from '../localization/guideIds';

export type PingResult = DrivePingResult;
export type { StoryFinishReason, StoryFinishResult };

function guestHeaders(guestId?: string): Record<string, string> | undefined {
  return guestId ? { 'x-hey-city-guest-id': guestId } : undefined;
}

export async function startDriveSession(params: {
  mode?: 'walking' | 'vehicle';
  autoMode?: boolean;
  themeTags?: string[];
  narrationStyle?: string;
  lengthSec?: number;
  leadTimeMin?: number;
  voiceId?: string;
  guideId?: CanonicalGuideId;
  language?: string;
  autoplay?: boolean;
  guestId?: string;
  resumeSessionId?: string;
  pendingFinish?: { momentId: string; reason: 'ended' | 'skipped' };
}): Promise<{ sessionId: string; mode?: 'walking' | 'vehicle'; resumed?: boolean }> {
  const { guideId, guestId, ...body } = params;
  return apiFetch('/drive/session/start', {
    method: 'POST',
    headers: guestHeaders(guestId),
    body: {
      ...body,
      ...(config.standalonePilot && !guestId ? {comparisonSha:config.buildSha} : {}),
      voiceId: guideId ? toDriveBackendVoiceId(guideId) : body.voiceId,
    },
  });
}

export async function stopDriveSession(sessionId: string, guestId?: string): Promise<void> {
  await apiFetch('/drive/session/stop', {
    method: 'POST',
    headers: guestHeaders(guestId),
    body: { sessionId },
  });
}

export async function finishDriveStory(
  sessionId: string,
  reason: StoryFinishReason,
  guestId?: string,
  momentId?: string,
): Promise<StoryFinishResult> {
  return apiFetch('/drive/session/story/finish', {
    method: 'POST',
    headers: guestHeaders(guestId),
    body: { sessionId, reason, momentId },
  });
}

export async function pingDriveSession(
  sessionId: string,
  lat: number,
  lng: number,
  heading: number | null,
  speed: number | null,
  timestamp: number,
  accuracyMeters?: number,
  forceAheadRefresh = false,
  guestId?: string,
  discoveryOnly = false,
  dismissedPoiIds?: string[]
): Promise<PingResult> {
  const link = trialLink();
  const result = await apiFetch<PingResult & {comparisonRevision?: number}>('/drive/session/ping', {
    method: 'POST',
    headers: guestHeaders(guestId),
    body: { sessionId, lat, lng, heading, speed, timestamp, accuracyMeters, forceAheadRefresh, discoveryOnly:discoveryOnly || trialHolding(sessionId), dismissedPoiIds, ...trialPayload(sessionId) },
  });
  // A switch may have committed just as Settings lost its connection or focus.
  if (link?.id === sessionId && result.comparisonRevision != null) acceptRevision(link, result.comparisonRevision);
  return result;
}

export async function forceAheadDiscoveryRefresh(params: {
  sessionId: string;
  lat: number;
  lng: number;
  heading: number | null;
  speed: number | null;
  timestamp: number;
  accuracyMeters?: number;
  guestId?: string;
}): Promise<Pick<PingResult, 'aheadDiscovery'>> {
  const { guestId, ...body } = params;
  return apiFetch('/drive/session/ahead-discovery/refresh', {
    method: 'POST',
    headers: guestHeaders(guestId),
    body,
  });
}

/** Explicit selection reuses the canonical server pipeline, including ownership and evidence. */
export async function selectDriveStory(params: {
  sessionId: string;
  poiId: string;
  level: 'short' | 'long';
  language: string;
  clientRequestId: string;
  guideId?: 'dana' | 'arthur';
  guestId?: string;
  signal?: AbortSignal;
}): Promise<import('@heycity/shared').SelectedStoryResult> {
  const { sessionId, guestId, signal, ...body } = params;
  return apiFetch(`/sessions/${encodeURIComponent(sessionId)}/select`, {
    method: 'POST', headers: guestHeaders(guestId), body:{...body,...trialPayload(sessionId)}, signal,
  });
}

export async function reportNarrativePlayback(sessionId:string,momentId:string,status:'playing'|'paused'|'failed',clientSha:string,latencyMs:number,guestId?:string,failure?:string,tellLatencyMs?:number):Promise<void> {
  await apiFetch(`/sessions/${encodeURIComponent(sessionId)}/narrative-events`,{method:'POST',headers:guestHeaders(guestId),body:{momentId,status,clientSha,latencyMs,failure,tellLatencyMs}});
}


export async function reportNarrativeSurfaced(sessionId: string, poiId: string, clientSha: string): Promise<void> {
  await apiFetch(`/sessions/${encodeURIComponent(sessionId)}/narrative-events`, { method: 'POST', body: { poiId, status: 'surfaced', clientSha } });
}

export async function updateDriveGuide(sessionId: string, guideId: string, language: string, guestId?: string): Promise<void> {
  await apiFetch(`/sessions/${encodeURIComponent(sessionId)}/guide`, {
    method: 'PUT', headers: guestHeaders(guestId), body: { guideId, language },
  });
}
