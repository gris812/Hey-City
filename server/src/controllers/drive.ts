import { startTrial, trialFor } from '../services/factRanking';
import { cachedStoryEvidenceHint, storyEvidenceRevision } from '../services/discoveryKnowledge';
import { preparedAudioHint, storyPreparationEnabledFor } from '../services/storyPreparation';
import { discoveryConfig, poi } from '../config';
import type { StoryFinishReason } from '@heycity/shared';
import { Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import { getUserById } from '../services/user';
import {
  createSession,
  finishActiveStory,
  getSession,
  resumeDriveJourney,
  stopSession,
  pingSession,
  DriveSessionParams,
  recordSessionSuperseded,
} from '../services/driveSession';
import { findLocalPoiCandidates, localCandidateToNearbyPlace } from '../services/localPoi';
import { recordUsage } from '../services/usage';
import { getGuide, listGuides } from '../services/guides';
import { getRecentJourneyHistory } from '../services/history';

export async function startSession(req: AuthRequest, res: Response): Promise<void> {
  if (!req.user) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  const isGuest = req.user.userId.startsWith('guest_');
  const user = isGuest ? null : await getUserById(req.user.userId);
  if (!isGuest && !user) {
    res.status(404).json({ error: 'User not found' });
    return;
  }

  const body = req.body || {};
  if (typeof body.resumeSessionId === 'string' && /^drive_\d+_[a-z0-9]+$/.test(body.resumeSessionId)) {
    const pending = body.pendingFinish;
    const recovered = await resumeDriveJourney(body.resumeSessionId, req.user.userId,
      typeof pending?.momentId === 'string' && (pending.reason === 'ended' || pending.reason === 'skipped')
        ? { momentId: pending.momentId, reason: pending.reason } : undefined);
    if (recovered) {
      startTrial(recovered,body.comparisonSha);
      console.info(JSON.stringify({ event: 'drive_journey_resumed', mode: recovered.params.mode }));
      res.json({ sessionId: recovered.id, mode: recovered.params.mode, resumed: true });
      return;
    }
  }
  const guide = await getGuide(String(body.voiceId ?? user?.driveDiscovery.voiceId ?? 'dana'));
  if (body.voiceId && !guide?.active && !['default', 'ru-m', 'en-f', 'en-m'].includes(body.voiceId)) {
    res.status(400).json({ error: 'Guide is unavailable. Select another guide.' }); return;
  }
  const selectedGuide = guide?.active ? guide : (await listGuides())[0];
  const lang =
    !user || user.driveDiscovery.languageDefault === 'auto'
      ? 'ru'
      : user.driveDiscovery.languageDefault;
  const params: DriveSessionParams = {
    mode: body.mode === 'walking' ? 'walking' : 'vehicle',
    autoMode: body.autoMode === true,
    themeTags: Array.isArray(body.themeTags) ? body.themeTags : user?.driveDiscovery.themeTags ?? ['mixed'],
    narrationStyle: body.narrationStyle ?? user?.driveDiscovery.narrationStyle ?? 'documentary',
    lengthSec: typeof body.lengthSec === 'number' ? body.lengthSec : user?.driveDiscovery.lengthSec ?? 90,
    leadTimeMin: typeof body.leadTimeMin === 'number' ? body.leadTimeMin : user?.driveDiscovery.leadTimeMin ?? 2,
    voiceId: selectedGuide.id,
    language: body.language ?? lang,
    autoplay: typeof body.autoplay === 'boolean' ? body.autoplay : user?.driveDiscovery.autoplay ?? true,
  };

  const session = createSession(req.user.userId, params);
  startTrial(session,body.comparisonSha);
  if (user?.historyEnabled) {
    const history = await getRecentJourneyHistory(user.id);
    session.journeyState.hydrateRecentHistory(history);
    const cutoff = Date.now() - poi.repeatCooldownHours * 60 * 60 * 1000;
    session.spokenProviderIds = new Set(history.filter(item => Date.parse(item.at) >= cutoff).map(item => item.entityId));
  }
  await recordUsage({ userId: req.user.userId, category: 'product', operation: 'session_started' });
  res.json({ sessionId: session.id, mode: session.params.mode, resumed: false });
}

export async function stopSessionHandler(req: AuthRequest, res: Response): Promise<void> {
  if (!req.user) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  const sessionId = req.body?.sessionId;
  if (!sessionId) {
    res.status(400).json({ error: 'sessionId required' });
    return;
  }
  const session = getSession(sessionId);
  if (!session || session.userId !== req.user.userId) {
    res.status(404).json({ error: 'Session not found' });
    return;
  }
  const active = session.journeyState.getActiveMoment();
  stopSession(sessionId);
  if (active) await recordSessionSuperseded(session, active.entityId, active.momentId);
  await recordUsage({ userId: req.user.userId, category: 'product', operation: 'session_ended' });
  res.json({ ok: true });
}

export async function pingSessionHandler(req: AuthRequest, res: Response): Promise<void> {
  if (!req.user) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  const { sessionId, lat, lng, heading, speed, timestamp, accuracyMeters, forceAheadRefresh } = req.body || {};
  if (
    typeof sessionId !== 'string' ||
    typeof lat !== 'number' ||
    typeof lng !== 'number'
  ) {
    res.status(400).json({ error: 'sessionId, lat, lng required' });
    return;
  }
  const session = getSession(sessionId);
  if (!session || session.userId !== req.user.userId) {
    res.status(404).json({ error: 'Session not found' });
    return;
  }

  const headingDeg = typeof heading === 'number' ? heading : null;
  const ts = typeof timestamp === 'number' ? timestamp : Date.now();
  const speedKmh = observedSpeedKmh(speed, ts);
  const accuracy = typeof accuracyMeters === 'number' ? accuracyMeters : undefined;

  const dismissed = req.body.dismissedPoiIds;
  const dismissedPoiIds = new Set<string>(Array.isArray(dismissed)
    ? dismissed.slice(0, 128).filter(id => typeof id === 'string' && id.length <= 200)
    : []);
  const result = await pingSession(
    sessionId,
    lat,
    lng,
    headingDeg,
    speedKmh,
    ts,
    accuracy,
    forceAheadRefresh === true,
    req.body.discoveryOnly === true || (trialFor(session)?.revision ?? 0) !== (req.body.comparisonRevision ?? 0),
    dismissedPoiIds
  );

  const decision = result.aheadDiscovery?.decision;
  const suggested = [...(result.aheadDiscovery?.topCandidates ?? []), ...(result.aheadDiscovery?.nearbyCandidates ?? [])]
    .find(place => place.providerId === result.suggestedPoiId);
  const hintTarget = suggested ?? (decision?.type === 'target_selected' ? decision.target : undefined);
  const storyEvidenceHint = hintTarget ? await cachedStoryEvidenceHint(hintTarget).catch(() => undefined) : undefined;
  const preparedAudio = hintTarget ? await preparedAudioHint(session, hintTarget.providerId) : undefined;
  res.json({ ...result, comparisonRevision: trialFor(session)?.revision, storyEvidenceRevision, storyEvidenceHint, preparedAudio, storyExperiencePilot: storyPreparationEnabledFor(session.userId) || undefined });
}

export async function forceAheadDiscoveryRefresh(req: AuthRequest, res: Response): Promise<void> {
  if (!req.user) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  const { sessionId, lat, lng, heading, speed, timestamp, accuracyMeters } = req.body || {};
  if (
    typeof sessionId !== 'string' ||
    typeof lat !== 'number' ||
    typeof lng !== 'number'
  ) {
    res.status(400).json({ error: 'sessionId, lat, lng required' });
    return;
  }
  const session = getSession(sessionId);
  if (!session || session.userId !== req.user.userId) {
    res.status(404).json({ error: 'Session not found' });
    return;
  }

  const result = await pingSession(
    sessionId,
    lat,
    lng,
    typeof heading === 'number' ? heading : null,
    observedSpeedKmh(speed, typeof timestamp === 'number' ? timestamp : Date.now()),
    typeof timestamp === 'number' ? timestamp : Date.now(),
    typeof accuracyMeters === 'number' ? accuracyMeters : undefined,
    true,
    true // Refresh is discovery-only; never generate an unconsumed PLAY response.
  );
  res.json({ aheadDiscovery: result.aheadDiscovery });
}

export async function finishActiveStoryHandler(req: AuthRequest, res: Response): Promise<void> {
  if (!req.user) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  const sessionId = req.body?.sessionId;
  if (!sessionId) {
    res.status(400).json({ error: 'sessionId required' });
    return;
  }
  const session = getSession(sessionId);
  if (!session || session.userId !== req.user.userId) {
    res.status(404).json({ error: 'Session not found' });
    return;
  }

  const bodyReason = req.body?.reason;
  const momentId = req.body?.momentId;
  if (typeof momentId !== 'string' || !momentId) { res.status(400).json({error:'momentId required'}); return; }
  const reason: StoryFinishReason =
    bodyReason === 'skipped' || bodyReason === 'paused' || bodyReason === 'ended'
      ? bodyReason
      : 'ended';
  const listenedSeconds = req.body?.listenedSeconds;
  const result = await finishActiveStory(sessionId, reason, momentId,
    typeof listenedSeconds === 'number' && Number.isFinite(listenedSeconds) ? listenedSeconds : undefined);
  res.json(result);
}

export async function canonicalSessionContext(req: AuthRequest, res: Response): Promise<void> {
  req.body = {
    ...req.body,
    sessionId: req.params.sessionId,
  };
  await pingSessionHandler(req, res);
}

export async function canonicalStoryEnd(req: AuthRequest, res: Response): Promise<void> {
  req.body = {
    ...req.body,
    sessionId: req.params.sessionId,
  };
  await finishActiveStoryHandler(req, res);
}

export async function canonicalSessionEnd(req: AuthRequest, res: Response): Promise<void> {
  req.body = {
    ...req.body,
    sessionId: req.params.sessionId,
  };
  await stopSessionHandler(req, res);
}

export async function getPoiCandidates(req: AuthRequest, res: Response): Promise<void> {
  if (!req.user) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  const { lat, lng, heading, speed, themeTags } = req.body || {};
  if (typeof lat !== 'number' || typeof lng !== 'number') {
    res.status(400).json({ error: 'lat, lng required' });
    return;
  }
  const headingDeg = typeof heading === 'number' ? heading : 0;
  const speedKmh = typeof speed === 'number' ? speed : 40;
  const tags = Array.isArray(themeTags) ? themeTags : ['mixed'];

  try {
    const candidates = findLocalPoiCandidates({
      lat,
      lng,
      speedKmh,
      themeTags: tags,
      limit: 6,
    }).map(localCandidateToNearbyPlace);
    res.json({ candidates });
  } catch (e) {
    console.error('getPoiCandidates', e, headingDeg);
    res.status(500).json({ error: 'Local POI seed unavailable' });
  }
}

/** Unknown/stale speed must not count as a confirmed stop. Uses the existing GPS age limit. */
export function observedSpeedKmh(speed: unknown, timestamp: number, now = Date.now()): number {
  return typeof speed === 'number' && Number.isFinite(speed) && speed >= 0 &&
    Number.isFinite(timestamp) && timestamp <= now && now - timestamp <= discoveryConfig.gpsStaleSeconds * 1000
    ? speed : -1;
}
