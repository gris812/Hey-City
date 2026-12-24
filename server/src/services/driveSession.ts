import { planStory, rememberStory, observeStop, startTrial } from './factRanking';
/**
 * Drive Discovery session state: active session per user, last story time, next POI, mute.
 */
import type {
  DiscoveryMode,
  DiscoveryDecision,
  DrivePingResult,
  NarrativePlan,
  StoryFinishReason,
  StoryFinishResult,
  SelectedStoryResult,
} from '@heycity/shared';
import { resolveStoryDiscoveries } from './storyDiscoveries';
import { randomUUID } from 'node:crypto';
import { storyPreparation, discoveryConfig, driveDiscovery, poi, aheadDiscovery as discoverySettings, journeyMemory } from '../config';
import { cachedDiscoveryKnowledge, discoveryEvidence } from './discoveryKnowledge';
import { isCityNarrativeCategory } from '../policies/narrativeDepthPolicy';
import { aheadDiscoveryRankingPolicy as ranking } from '../policies/discoveryRankingPolicy';
import type { DiscoveryCandidate } from '@heycity/shared';
import { EvidenceBundle, InsufficientEvidenceError, normalizeEvidence, publicAttribution, specificCallbackTopics, storyAvailability } from './evidence';
import type { StoryContinuationState } from './storyBrief';
import type { DiscoveryCandidate as StoryCandidate } from './driveDecision';
import { NearbyPlace } from './googlePlaces';
import { isCircuitOpen } from './budget';
import { wasPoiListenedRecently } from './history';
import { recordJourneyHistory } from './history';
import { createJourneyState, JourneyState } from './journeyContext';
import { distanceMeters, encodeGeohash, headingBucket, speedBucket } from './geo';
import { recordExperienceDecision, recordExperienceEvent, ExperienceDecisionEvent, recordUsage } from './usage';
import { evaluateDiscoveryDecision, getPingSkipReason } from './driveDecision';
import { findLocalPoiCandidates, localCandidateToNearbyPlace } from './localPoi';
import { prepareNarrative } from './narrativePlan';
import { generateNarrationFromPlan } from './narration';
import { invalidateStoryPreparation, offerStoryPreparation, storyPreparationEnabledFor } from './storyPreparation';
import { requestContext } from './requestContext';
import {
  clearAheadDiscoverySession,
  sessionStoryDiscoveryCandidates,
  createMovementContext,
  evaluateAheadDiscovery,
} from './aheadDiscovery';
import { ConversationRuntime } from './conversationRuntime';
import type { RealtimeVoiceSession } from './realtimeVoiceSession';

export interface DriveSessionParams {
  mode?: DiscoveryMode;
  autoMode?: boolean;
  themeTags: string[];
  narrationStyle: string;
  lengthSec: number;
  leadTimeMin: number;
  voiceId: string;
  language: string;
  autoplay: boolean;
}

export interface DriveSession {
  id: string;
  userId: string;
  params: DriveSessionParams;
  muted: boolean;
  startedAt: string;
  lastPlacesAt: number;
  lastMatrixAt: number;
  lastStoryStartedAt: number;
  lastCandidates: NearbyPlace[];
  alreadyListening: boolean;
  storyRequest?: AbortController;
  selectedRequestId?: string;
  /** Bounded per-session explicit request replay; no duplicate generation/accounting on retries. */
  selectionRequests?: Map<string, { key: string; result: Promise<SelectedStoryResult> }>;
  selectionRevision?: number;
  storyContinuation?: StoryContinuationState;
  experienceOffer?: { id: string; poiId: string };
  experienceOffers?: number;
  deliveredArtifact?: { momentId: string; artifactId: string; guideId: string };
  journeyState: JourneyState;
  /** Exactly one M3 runtime is owned by this DriveSession. */
  conversationRuntime: ConversationRuntime;
  /** Lazily created on explicit voice activation; normal narration has zero realtime cost. */
  realtimeVoiceSession?: RealtimeVoiceSession;
  lastExperienceDecision?: string;
  lastExperienceAtMs?: number;
  lastDecisionCandidates?: ExperienceDecisionEvent['candidates'];
  areaAnchor?: { latitude: number; longitude: number };
  spokenProviderIds?: Set<string>;
  knowledgeOffset?: number;
  failedUntil?: Map<string, number>;
  pendingMode?: DiscoveryMode;
  pendingModeSamples: number;
  lastModeObservationAt?: number;
  nextPoi?: {
    place: NearbyPlace;
    etaSec: number;
    distanceM?: number;
  };
}

const sessions = new Map<string, DriveSession>();

export function createSession(userId: string, params: DriveSessionParams): DriveSession {
  const id = `drive_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
  const journeyState = createJourneyState(id, {
    entities: journeyMemory.recentEntities, topics: journeyMemory.recentTopics,
    outcomes: journeyMemory.recentOutcomes, questions: journeyMemory.recentQuestions,
    callbacks: journeyMemory.callbacks, evidenceRefs: journeyMemory.usedEvidenceRefs,
    callbackMinCompletedGap: journeyMemory.callbackMinCompletedGap,
    narrativeSignatures: journeyMemory.narrativeSignatures, areaTtlMs: journeyMemory.areaTtlMs,
  });
  const session: DriveSession = {
    id,
    userId,
    params,
    muted: false,
    startedAt: new Date().toISOString(),
    lastPlacesAt: 0,
    lastMatrixAt: 0,
    lastStoryStartedAt: 0,
    lastCandidates: [],
    alreadyListening: false,
    pendingModeSamples: 0,
    journeyState,
    conversationRuntime: new ConversationRuntime(journeyState),
  };
  sessions.set(id, session);
  return session;
}

export function updateSessionMode(session: DriveSession, speedKmh: number, observedAt?: number, accuracyMeters?: number): DiscoveryMode {
  const currentMode = session.params.mode ?? 'vehicle';
  if (!session.params.autoMode) return currentMode;
  if (observedAt !== undefined) {
    // Cached/out-of-order fixes are not a second confirmation sample.
    if (session.lastModeObservationAt !== undefined && observedAt <= session.lastModeObservationAt) return currentMode;
    if (session.lastModeObservationAt !== undefined &&
        observedAt - session.lastModeObservationAt > discoveryConfig.gpsStaleSeconds * 1000) {
      session.pendingMode = undefined;
      session.pendingModeSamples = 0;
    }
    session.lastModeObservationAt = observedAt;
  }
  if (!Number.isFinite(speedKmh) || speedKmh < 0 || (accuracyMeters !== undefined &&
      (!Number.isFinite(accuracyMeters) || accuracyMeters < 0 || accuracyMeters > discoverySettings.minGpsAccuracyMeters))) {
    session.pendingMode = undefined;
    session.pendingModeSamples = 0;
    return currentMode;
  }

  const candidateMode = currentMode === 'walking'
    ? (speedKmh >= discoveryConfig.vehicleMinSpeedKmh ? 'vehicle' : 'walking')
    : (speedKmh <= discoveryConfig.walkingMaxSpeedKmh ? 'walking' : 'vehicle');

  if (candidateMode === currentMode) {
    session.pendingMode = undefined;
    session.pendingModeSamples = 0;
    return currentMode;
  }

  if (session.pendingMode === candidateMode) {
    session.pendingModeSamples += 1;
  } else {
    session.pendingMode = candidateMode;
    session.pendingModeSamples = 1;
  }

  if (session.pendingModeSamples < discoveryConfig.modeSwitchConfirmSamples) return currentMode;

  session.params.mode = candidateMode;
  session.pendingMode = undefined;
  session.pendingModeSamples = 0;
  return candidateMode;
}

export function getSession(sessionId: string): DriveSession | null {
  return sessions.get(sessionId) ?? null;
}

/** Reattach a cold client without restoring detached microphone or playback ownership. */
export async function resumeDriveJourney(sessionId: string, userId: string, finished?: { momentId: string; reason: 'ended' | 'skipped' }) {
  const session = getSession(sessionId);
  if (!session || session.userId !== userId) return null;
  session.storyRequest?.abort();
  invalidateStoryPreparation(session);
  if (session.realtimeVoiceSession) {
    await session.realtimeVoiceSession.close('drive_session_ended').catch(() => console.warn('drive_resume_voice_close_failed'));
  }
  session.conversationRuntime.clear();
  const moment = session.journeyState.getActiveMoment();
  if (moment) {
    await finishActiveStory(session.id, finished?.momentId === moment.momentId ? finished.reason : 'skipped', moment.momentId);
  }
  return getSession(sessionId) === session ? session : null;
}

export function stopSession(sessionId: string): boolean {
  const session = sessions.get(sessionId);
  if (session) startTrial(session, undefined);
  session?.storyRequest?.abort();
  invalidateStoryPreparation(session);
  // Invalidate synchronously inside close before releasing DriveSession. The
  // provider cleanup remains best-effort so this legacy synchronous API stays compatible.
  if (session?.realtimeVoiceSession) void session.realtimeVoiceSession.close('drive_session_ended');
  session?.conversationRuntime.clear();
  session?.journeyState.markSuperseded();
  clearAheadDiscoverySession(sessionId);
  return sessions.delete(sessionId);
}

export function setMuted(sessionId: string, muted: boolean): void {
  const s = sessions.get(sessionId);
  if (s) s.muted = muted;
  if (muted) invalidateStoryPreparation(s);
}

export async function finishActiveStory(
  sessionId: string,
  reason: StoryFinishReason = 'ended',
  momentId?: string,
  listenedSeconds?: number,
): Promise<StoryFinishResult | null> {
  const session = sessions.get(sessionId);
  if (!session) return null;

  const activeStoryWasPlaying = session.alreadyListening;
  const moment = session.journeyState.getActiveMoment();
  if (!moment || !momentId || moment.momentId !== momentId) {
    return {ok:false,stale:true,activeStoryWasPlaying:false,reason};
  }
  session.alreadyListening = false;
  session.nextPoi = undefined;
  if (reason !== 'ended') session.storyContinuation = undefined;
  if (reason === 'ended' || reason === 'skipped') (session.spokenProviderIds ??= new Set()).add(moment.entityId);
  session.conversationRuntime.storyFinished(momentId);
  if (moment) {
    session.journeyState.finishStory({ momentId: moment.momentId, reason: reason === 'ended' ? 'completed' : reason,
      listenedSeconds: Number.isFinite(listenedSeconds) && (listenedSeconds ?? 0) >= 0 ? Math.min(86400, listenedSeconds!) : undefined });
    if (reason === 'ended' && moment.level === 'long') session.storyContinuation = undefined;
    const snap = session.journeyState.getSnapshot();
    if (reason === 'ended') {
      if (moment.callbackId) session.journeyState.recordCallbackUsed(moment.callbackId);
      await recordJourneyHistory(session.userId, {
        poiId: moment.entityId, placeId: moment.entityId,
        mode: session.params.mode === 'walking' ? 'walking' : 'drive_discovery',
        theme: session.params.themeTags[0], style: session.params.narrationStyle,
        metadata: { momentId: moment.momentId, storyLevel: moment.level, outcome: 'completed',
          topicKeys: [...moment.topicKeys], evidenceRefs: [...moment.evidenceRefs],
          guideId: session.deliveredArtifact?.momentId === momentId ? session.deliveredArtifact.guideId : session.params.voiceId,
          artifactId: session.deliveredArtifact?.momentId === momentId ? session.deliveredArtifact.artifactId : undefined,
          placeName: moment.entityName,
          area: snap.area.source === 'unknown' ? undefined : { ...snap.area },
        },
      });
    }
    await recordExperienceEvent('story_outcome', experienceEvent(session, {
      type: 'trigger_story', selectedTargetId: moment.entityId,
      outcome: reason,
    }, 0, new Date().toISOString(), listenedSeconds, momentId), session.userId);
    if (reason === 'ended' && moment.callbackId) await recordExperienceEvent('callback_used',
      experienceEvent(session, {type:'trigger_story',selectedTargetId:moment.entityId,
        momentRelationship:'callback'}), session.userId);
  }

  return {
    ok: true,
    activeStoryWasPlaying,
    reason,
  };
}

export interface PingResult extends Omit<DrivePingResult, 'poi'> {
  poi?: NearbyPlace;
}

export async function pingSession(
  sessionId: string,
  lat: number,
  lng: number,
  heading: number | null,
  speedKmh: number,
  timestamp: number,
  accuracyMeters?: number,
  forceAheadRefresh = false,
  discoveryOnly = false,
  dismissedPoiIds: ReadonlySet<string> = new Set(),
): Promise<PingResult> {
  const session = sessions.get(sessionId);
  if (!session) {
    return { nextAction: 'NONE' };
  }

  const selectionRevision = session.selectionRevision;
  const now = timestamp || Date.now();
  observeStop(session,speedKmh,now,accuracyMeters);
  const activeMode = updateSessionMode(session, speedKmh, now, accuracyMeters);
  if (session.realtimeVoiceSession?.snapshot().providerId === 'gpt_live' &&
      (activeMode !== 'walking' || !(speedKmh >= 0 && speedKmh <= discoveryConfig.walkingMaxSpeedKmh))) {
    void session.realtimeVoiceSession.close('client_closed');
  }
  const movement = createMovementContext({
    latitude: lat,
    longitude: lng,
    headingDegrees: typeof heading === 'number' && Number.isFinite(heading) ? heading : null,
    speedKmh: speedKmh < 0 ? null : speedKmh,
    accuracyMeters,
    timestampMs: now,
  });
  const aheadDiscovery = await evaluateAheadDiscovery({
    sessionId,
    movement,
    forceRefresh: forceAheadRefresh,
    nowMs: now,
  });
  if (sessions.get(sessionId) !== session) return {nextAction:'NONE'};
  const at = new Date(now).toISOString();
  session.journeyState.updateMovement({mode: activeMode, latitude: lat, longitude: lng,
    headingDegrees: heading ?? undefined, speedKmh, observedAt: at});
  const areaCandidates = aheadDiscovery.topCandidates
    .filter(candidate => !candidate.projectedSettlement && ['city', 'town', 'locality', 'region'].includes(candidate.targetType) &&
      candidate.distanceMeters <= discoverySettings.cityContextRadiusMeters)
    .map(candidate => ({
      ...(candidate.targetType === 'region' ? {region: candidate.name} :
        candidate.targetType === 'city' ? {city: candidate.name} : {locality: candidate.name}),
      areaType: candidate.targetType, source: 'discovery' as const, distanceMeters: candidate.distanceMeters,
    }));
  if (areaCandidates.length) {
    session.journeyState.updateAreaFromCandidates(areaCandidates, at);
    session.areaAnchor = {latitude: lat, longitude: lng};
  } else if (session.areaAnchor && distanceMeters(session.areaAnchor.latitude, session.areaAnchor.longitude, lat, lng) > journeyMemory.areaMoveMeters) {
    session.journeyState.updateArea({source:'unknown'}, at);
    session.areaAnchor = undefined;
  }
  const leadTimeSec = session.params.leadTimeMin * 60;
  const speed = Math.max(speedKmh / 3.6, 1);
  const isArea = (c: DiscoveryCandidate) => c.targetType === 'city' && !c.projectedSettlement &&
    c.distanceMeters <= discoverySettings.cityContextRadiusMeters;
  const inWindow = (c: DiscoveryCandidate) => isArea(c) || c.distanceMeters <= driveDiscovery.fallbackDistanceM ||
    c.distanceMeters / speed <= leadTimeSec;
  const vehicle = activeMode === 'vehicle';
  for (const [id, until] of session.failedUntil ?? []) if (until <= now) session.failedUntil!.delete(id);
  // A local marker outside the five ranked cards is still eligible for audio.
  const pool = new Map<string,DiscoveryCandidate>();
  for (const c of aheadDiscovery.topCandidates) pool.set(c.providerId,c);
  for (const c of aheadDiscovery.nearbyCandidates ?? []) {
    if (!pool.has(c.providerId) && !isCityNarrativeCategory(c.targetType) && c.isAhead && inWindow(c) &&
        aheadDiscovery.decision.type === 'target_selected') pool.set(c.providerId,c);
  }
  const narrativeCandidates = [...pool.values()].filter(c =>
    (c.approach !== 'passed' || isArea(c)) && !dismissedPoiIds.has(c.providerId) &&
    !session.spokenProviderIds?.has(c.providerId) && !session.failedUntil?.has(c.providerId));
  const ranked = (await Promise.all(narrativeCandidates.map(async candidate => {
    const cached = await cachedDiscoveryKnowledge(candidate).catch(() => null);
    const ready = !!cached?.evidence && storyAvailability(cached.evidence).short;
    const local = !isCityNarrativeCategory(candidate.targetType);
    const eta = candidate.distanceMeters / speed;
    return { candidate, ready, local, blocked: !!cached && !ready,
      viable: !vehicle || !local || eta >= ranking.preparationSeconds };
  }))).filter(item => !item.blocked);
  // Prefer relevant nearby features with enough runway. Never enlarge the lookup budget.
  if (vehicle) ranked.sort((a,b) =>
    Number(inWindow(b.candidate)) - Number(inWindow(a.candidate)) ||
    Number(b.local && b.viable) - Number(a.local && a.viable) ||
    Number(b.ready) - Number(a.ready) ||
    Number(isArea(b.candidate)) - Number(isArea(a.candidate)));
  const rankedCandidates = ranked.map(item => item.candidate);
  const target = rankedCandidates.find(c => c.approach !== 'passed');
  const suggested = ranked.find(({candidate,ready}) => ready && candidate.approach !== 'passed' && inWindow(candidate))?.candidate;
  if (storyPreparationEnabledFor(session.userId) && target && !forceAheadRefresh && !dismissedPoiIds.has(target.providerId) &&
      session.experienceOffer?.poiId !== target.providerId &&
      (session.experienceOffers ?? 0) < storyPreparation.sessionOffers) {
    const id = randomUUID();
    session.experienceOffer = { id, poiId: target.providerId };
    session.experienceOffers = (session.experienceOffers ?? 0) + 1;
    void recordUsage({ anonymous: true, category: 'product', operation: 'story_offer',
      metadata: { offerId: id, poiId: target.providerId, source: 'ahead_discovery',
        objectType: target.targetType, movementMode: activeMode, sourceSha: process.env.GIT_SHA ?? 'unknown' },
    }).catch(() => console.warn('story_offer_telemetry_unavailable'));
  }
  offerStoryPreparation(session, target && !forceAheadRefresh && !session.pendingMode &&
    !dismissedPoiIds.has(target.providerId) && !session.spokenProviderIds?.has(target.providerId) &&
    !isCircuitOpen(session.userId) ? target : undefined, speedKmh);
  if (discoveryOnly) {
    const canOffer = !session.pendingMode && !session.alreadyListening && !session.conversationRuntime.blocksNarration() &&
      !session.storyRequest && !session.muted && !isCircuitOpen(session.userId);
    return { nextAction: 'NONE', mode: activeMode, speedKmh, aheadDiscovery, suggestedPoiId: canOffer ? suggested?.providerId : undefined };
  }
  if (session.pendingMode) {
    return { nextAction: 'NONE', mode: activeMode, speedKmh, aheadDiscovery };
  }
  if (session.storyRequest) {
    return {nextAction:'NONE',mode:activeMode,speedKmh,aheadDiscovery,
      decision:{type:'hold',reason:'already_listening'}};
  }
  const userId = session.userId;
  const circuitOpen = isCircuitOpen(userId);
  const skipReason = activeMode === 'walking'
    ? (circuitOpen ? 'circuit_open' : session.muted ? 'muted' : null)
    : getPingSkipReason({ circuitOpen, muted: session.muted, speedKmh });
  if (skipReason) {
    return {
      nextAction: 'NONE',
      mode: activeMode,
      speedKmh,
      circuitLimited: skipReason === 'circuit_open',
      decision: {
        type: 'hold',
        reason: skipReason === 'circuit_open' ? 'budget_guardrail' : 'speed_too_low',
      },
      aheadDiscovery,
    };
  }

  const localCandidates = await Promise.all(
    findLocalPoiCandidates({
      lat,
      lng,
      speedKmh,
      themeTags: session.params.themeTags,
      limit: poi.kDestinations,
    }).filter(candidate => !dismissedPoiIds.has(candidate.poiId) && !session.spokenProviderIds?.has(candidate.poiId)).map(async (candidate) => ({
      ...candidate,
      listenedRecently: await wasPoiListenedRecently(
        userId,
        candidate.poiId,
        poi.repeatCooldownHours
      ),
    }))
  );

  const live = rankedCandidates;
  const livePlaces = new Map(live.map(candidate => [candidate.providerId, {
    place_id: candidate.providerId, name: candidate.name, types: candidate.providerTypes,
    geometry: { location: { lat: candidate.latitude, lng: candidate.longitude } },
  }]));
  const storyCandidates: StoryCandidate[] = [];
  const evidenceByPoi = new Map<string, EvidenceBundle>();
  // Retrieve facts only for a bounded shortlist when a new story can start.
  if (!session.alreadyListening && !session.conversationRuntime.blocksNarration() &&
      (!session.lastStoryStartedAt || now - session.lastStoryStartedAt >= discoveryConfig.discoveryCooldownSeconds * 1000)) {
    const offset = session.knowledgeOffset ?? 0;
    const pendingKnowledge = [...live.slice(offset), ...live.slice(0, offset)];
    const proven = ranked.find(item => item.ready && item.viable && item.local && inWindow(item.candidate));
    if (proven && vehicle) pendingKnowledge.unshift(...pendingKnowledge.splice(pendingKnowledge.indexOf(proven.candidate), 1));
    const eligible: typeof live = [];
    for (const candidate of pendingKnowledge) {
      if (!inWindow(candidate) || await wasPoiListenedRecently(userId, candidate.providerId, poi.repeatCooldownHours)) continue;
      eligible.push(candidate);
    }
    const limit = discoverySettings.knowledgeCandidateLimit;
    const shortlist = eligible.slice(0,limit);
    const area = eligible.find(isArea);
    if (vehicle && limit > 1 && area && !shortlist.includes(area)) shortlist.splice(-1,1,area);
    const evaluated = await Promise.all(shortlist.map(async candidate => ({
      candidate, evidence: await discoveryEvidence(candidate).catch(() => null),
    })));
    // Rotation spreads lookups across misses, never overrides actual relevance.
    evaluated.sort((a,b) => live.indexOf(a.candidate) - live.indexOf(b.candidate));
    const next = evaluated.find(({ evidence }) => evidence && storyAvailability(evidence).short);
    const last = next?.candidate ?? shortlist.filter(c => !isArea(c)).at(-1) ?? shortlist.at(-1);
    if (last) session.knowledgeOffset = next ? 0 : (live.indexOf(last) + 1) % Math.max(1, live.length);
    if (next?.evidence) {
      const { candidate, evidence } = next;
      const cityNearby = isArea(candidate);
      evidenceByPoi.set(candidate.providerId, evidence);
      storyCandidates.push({ poiId: candidate.providerId, placeName: candidate.name,
        distanceMeters: cityNearby ? 0 : candidate.distanceMeters,
        etaSeconds: cityNearby ? undefined : candidate.distanceMeters / Math.max(speedKmh / 3.6, 1) });
    }
  }
  for (const candidate of localCandidates) {
    const evidence = normalizeEvidence({ id: candidate.poiId, name: candidate.placeName, category: 'curated_place' }, candidate.storySeed ?? '', 'curated');
    if (storyAvailability(evidence).short) { evidenceByPoi.set(candidate.poiId, evidence); storyCandidates.push(candidate); }
  }
  session.lastCandidates = [...livePlaces.values(), ...localCandidates.map(localCandidateToNearbyPlace)];
  session.lastDecisionCandidates = storyCandidates.slice(0, 12).map(candidate => ({
    id: candidate.poiId,
    distanceBucket: candidate.distanceMeters < 500 ? 'near' : candidate.distanceMeters < 3000 ? 'mid' : 'far',
  }));

  const decision = evaluateDiscoveryDecision({
    mode: activeMode,
    speedKmh,
    gpsAgeSeconds: 0,
    alreadyListening: session.alreadyListening || session.conversationRuntime.blocksNarration(),
    budgetGuardrail: false,
    lastStoryStartedAtMs: session.lastStoryStartedAt,
    nowMs: now,
    leadTimeSec,
    guideId: session.params.voiceId,
    themeTags: session.params.themeTags,
    candidates: storyCandidates,
    targetDurationSec: session.params.lengthSec,
  });

  if (decision.type === 'hold') {
    await recordDecisionIfChanged(session, {type:'hold',holdReason:decision.reason}, now, storyCandidates.length);
    return { nextAction: 'NONE', mode: activeMode, speedKmh, decision, aheadDiscovery,
      suggestedPoiId: !session.alreadyListening && !session.conversationRuntime.blocksNarration() ? suggested?.providerId : undefined };
  }

  const place = livePlaces.get(decision.poiId) ?? localCandidateToNearbyPlace({
    poiId: decision.poiId,
    placeName: decision.narrativePlanInput.placeName,
    distanceMeters: decision.distanceMeters,
    etaSeconds: decision.etaSeconds,
    storySeed: decision.narrativePlanInput.storySeed,
  });
  const selectedEvidence = evidenceByPoi.get(decision.poiId)!;
  const topicKeys = [...new Set([...session.params.themeTags.filter(tag => tag !== 'mixed'), selectedEvidence.category, ...specificCallbackTopics(selectedEvidence)])];
  session.journeyState.selectCallback({entityId:decision.poiId,topicKeys,at});
  const momentId = `moment_${randomUUID()}`;
  let planned;
  try {
    const input = {...decision.narrativePlanInput};
    const options = { level: 'auto' as const, language: session.params.language, journey: session.journeyState.getSnapshot(at) };
    if (session.selectionRevision !== selectionRevision || session.storyRequest || sessions.get(sessionId) !== session)
      return {nextAction:'NONE',mode:activeMode,speedKmh,aheadDiscovery};
    planned = await requestContext.run({ userId, storyCorrelationId: momentId }, () =>
      planStory(session, ranking => prepareNarrative(input, selectedEvidence, {...options, ranking}), session.params.narrationStyle));
  } catch (error) {
    if (!(error instanceof InsufficientEvidenceError)) throw error;
    await recordDecisionIfChanged(session, {type:'hold',holdReason:'anti_repeat'}, now, storyCandidates.length);
    return { nextAction:'NONE',mode:activeMode,speedKmh,decision:{type:'hold',reason:'anti_repeat'},aheadDiscovery };
  }
  const { plan: narrativePlan, brief, policy } = planned;
  if (session.storyRequest || session.selectionRevision !== selectionRevision || sessions.get(sessionId) !== session) {
    return {nextAction:'NONE',mode:activeMode,speedKmh,aheadDiscovery,
      decision:{type:'hold',reason:'already_listening'}};
  }
  invalidateStoryPreparation(session);
  // The public decision carries product fields, never legacy source prose.
  delete decision.narrativePlanInput.storySeed;
  const request = new AbortController();
  session.storyRequest = request;
  session.alreadyListening = true;
  let narration;
  try {
    narration = await requestContext.run({ userId, storyCorrelationId: momentId }, () => generateNarrationFromPlan(narrativePlan, {
      brief, policy, language: session.params.language,
      narrationStyle: session.params.narrationStyle, userId, signal: request.signal, completeAudio: true,
      trace: { sessionId, momentId, poiId: decision.poiId, objectType: selectedEvidence.category },
    }));
    request.signal.throwIfAborted();
    if (sessions.get(sessionId) !== session || session.storyRequest !== request) throw new Error('Story request superseded');
  } catch (error) {
    if (request.signal.aborted || sessions.get(sessionId) !== session || session.storyRequest !== request)
      return {nextAction:'NONE',mode:activeMode,speedKmh,aheadDiscovery,
        decision:{type:'hold',reason:'already_listening'}};
    // A temporary failure belongs to this POI only. Keep the map and session live.
    (session.failedUntil ??= new Map()).set(decision.poiId, now + discoverySettings.providerErrorBackoffSeconds * 1000);
    return {nextAction:'NONE',mode:activeMode,speedKmh,aheadDiscovery,
      decision:{type:'hold',reason:'no_candidate'}};
  } finally {
    if (session.storyRequest === request) {
      session.storyRequest = undefined;
      if (!narration) session.alreadyListening = false;
    }
  }
  session.storyContinuation = undefined;

  rememberStory(session,planned);
  session.journeyState.startStory({momentId,entityId:decision.poiId,entityName:place.name,
    category:selectedEvidence.category,level:'auto',guideId:policy.id,callbackId:brief.journey?.callback?.id,startedAt:at});
  session.journeyState.recordNarration({momentId,evidenceRefs:brief.selectedEvidenceRefs,topicKeys,
    narrativeSignature:`${policy.id}:${brief.moment.relationship}:${brief.moment.intent}:${brief.beats.map(beat=>beat.kind).join(',')}`,at});
  session.conversationRuntime.activateStory({
    momentId, subjectId: decision.poiId, subjectName: place.name, level: 'auto',
    plan: { moment: narrativePlan.moment, narrativeAngle: narrativePlan.narrativeAngle, evidenceRefs: narrativePlan.evidenceRefs },
    evidence: selectedEvidence, guideId: policy.id, language: session.params.language,
  });

  session.nextPoi = {
    place,
    etaSec: decision.etaSeconds ?? 999999,
    distanceM: decision.distanceMeters,
  };
  session.lastStoryStartedAt = now;
  session.alreadyListening = Boolean(narration.audioUrl);
  (session.spokenProviderIds ??= new Set()).add(decision.poiId);

  await recordDecisionIfChanged(session, {type:'trigger_story',selectedTargetId:decision.poiId,
    triggerReason:decision.triggerReason,momentRelationship:brief.moment.relationship},now,storyCandidates.length);
  session.deliveredArtifact = narration.audioUrl ? { momentId, artifactId: momentId, guideId: policy.id } : undefined;
  await recordSessionStoryStarted(session, decision.poiId, momentId);
  if (sessions.get(sessionId) !== session || session.journeyState.getActiveMoment()?.momentId !== momentId)
    return {nextAction:'NONE',mode:activeMode,speedKmh,aheadDiscovery,
      decision:{type:'hold',reason:'already_listening'}};

  return {
    nextAction: 'PLAY',
    momentId,
    mode: activeMode,
    speedKmh,
    poi: place,
    audioUrl: narration.audioUrl,
    textPreview: narration.transcriptText.slice(0, 200),
    decision,
    narrativePlan,
    transcriptText: narration.transcriptText,
    estimatedDurationSec: narration.estimatedDurationSec,
    attribution: publicAttribution(selectedEvidence),
    storyDiscoveries: resolveStoryDiscoveries(brief, narration.transcriptText, { latitude: place.geometry.location.lat,
      longitude: place.geometry.location.lng }, sessionStoryDiscoveryCandidates(sessionId), discoverySettings.cityContextRadiusMeters),
    aheadDiscovery,
  };
}

function experienceEvent(session: DriveSession, decision: {
  type: 'hold' | 'trigger_story'; selectedTargetId?: string; triggerReason?: string;
  holdReason?: string; momentRelationship?: string; outcome?: StoryFinishReason | 'superseded';
}, candidateDensity = 0, at = new Date().toISOString(), listenedSeconds?: number, momentId?: string): ExperienceDecisionEvent {
  const movement = session.journeyState.getSnapshot(at).movement;
  return {
    sessionId: session.id, at, momentId,
    offerId: decision.selectedTargetId && decision.selectedTargetId === session.experienceOffer?.poiId ? session.experienceOffer?.id : undefined,
    context: {
      movementMode: movement?.mode ?? session.params.mode ?? 'vehicle',
      locationBucket: movement ? encodeGeohash(movement.latitude, movement.longitude, 5) : 'unknown',
      headingBucket: movement?.headingDegrees === undefined ? undefined : headingBucket(movement.headingDegrees),
      speedBucket: movement?.speedKmh === undefined ? undefined : speedBucket(movement.speedKmh),
      areaType: session.journeyState.getSnapshot(at).area.areaType,
      candidateDensity,
    },
    candidates: session.lastDecisionCandidates ?? [],
    decision: { type: decision.type, selectedTargetId: decision.selectedTargetId,
      triggerReason: decision.triggerReason, holdReason: decision.holdReason,
      momentRelationship: decision.momentRelationship },
    outcome: decision.outcome ? {
      completed: decision.outcome === 'ended', skipped: decision.outcome === 'skipped',
      paused: decision.outcome === 'paused',
      superseded: decision.outcome === 'superseded',
      listenedSeconds: Number.isFinite(listenedSeconds) ? listenedSeconds : undefined,
    } : undefined,
  };
}

async function recordDecisionIfChanged(session: DriveSession, decision: Parameters<typeof experienceEvent>[1],
  atMs: number, candidateDensity: number): Promise<void> {
  const key = `${decision.type}:${decision.selectedTargetId ?? decision.holdReason ?? ''}`;
  if (session.lastExperienceDecision === key && decision.type === 'hold') return;
  if (decision.type === 'hold' && session.lastExperienceAtMs !== undefined &&
      atMs - session.lastExperienceAtMs < journeyMemory.decisionTelemetryMinMs) return;
  session.lastExperienceDecision = key;
  session.lastExperienceAtMs = atMs;
  await recordExperienceDecision(experienceEvent(session, decision, candidateDensity, new Date(atMs).toISOString()), session.userId);
}

/** Explicit selection shares the same bounded product telemetry boundary as automatic narration. */
export async function recordSessionStoryStarted(session: DriveSession, poiId: string, momentId: string): Promise<void> {
  await recordExperienceEvent('story_delivered', experienceEvent(session,
    {type:'trigger_story',selectedTargetId:poiId}, 0, undefined, undefined, momentId), session.userId);
}

export async function recordSessionSuperseded(session: DriveSession, entityId: string, momentId: string): Promise<void> {
  await recordExperienceEvent('story_outcome', experienceEvent(session,
    {type:'trigger_story',selectedTargetId:entityId,outcome:'superseded'}, 0, undefined, undefined, momentId), session.userId);
}
