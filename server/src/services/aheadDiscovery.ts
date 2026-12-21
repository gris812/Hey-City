import { aheadDiscoveryRankingPolicy as ranking } from '../policies/discoveryRankingPolicy';
import type { AheadDiscoveryDiagnostic, MovementContext } from '@heycity/shared';
import { aheadDiscovery, discoveryConfig } from '../config';
import { distanceMeters } from './geo';
import { createCandidateGeometry, deriveHeadingFromMovement, projectedSearchPoint, validateMovementContext } from './aheadDiscoveryGeometry';
import { filterAheadCandidates } from './aheadDiscoveryFiltering';
import { chooseBestCandidate, scoreCandidate } from './aheadDiscoveryScoring';
import { googleAheadDiscoveryProvider } from './googleAheadDiscoveryProvider';
import { discoverySearchProfile } from './discoverySearchProfile';
import type { DiscoveryCandidate, DiscoveryDataProvider, ProviderDiscoveryCandidate } from './aheadDiscoveryTypes';

type AheadDiscoverySessionState = {
  previousMovement: MovementContext | null;
  progress: Map<string, { distance: number; passed: boolean }>;
  candidates: ProviderDiscoveryCandidate[];
  nearbyFallbackUntil?: number;
  nearbyFallbackExpiry?: number;
  recentCandidates?: Map<string, ProviderDiscoveryCandidate>;
  lastRefreshedAtMs: number | null;
  lastAttemptedAtMs: number | null;
  refreshInProgress: boolean;
  selectedTarget?: DiscoveryCandidate;
  lastErrorCode?: string;
  searchedMovement?: MovementContext;
};

const states = new Map<string, AheadDiscoverySessionState>();

/** Explicit selection lookup: retain taxonomy/evidence eligibility, deliberately bypass heading.
 * Automatic ranking continues to use filterAheadCandidates with real geometry below. */
export function sessionDiscoveryCandidate(sessionId: string, providerId: string): DiscoveryCandidate | undefined {
  const state = states.get(sessionId);
  const current = state?.candidates.find(c => c.providerId === providerId);
  const candidate = current ?? (state?.nearbyFallbackExpiry && Date.now() < state.nearbyFallbackExpiry
    ? state.recentCandidates?.get(providerId) : undefined);
  if (!candidate || !state?.previousMovement) return undefined;
  const geometry = { ...candidate, ...createCandidateGeometry(state.previousMovement, candidate) };
  if (!current && geometry.distanceMeters > aheadDiscovery.targetDistanceMaxM) return undefined;
  // Override heading only for eligibility, retaining truthful relative direction in the plan.
  return filterAheadCandidates([{ ...geometry, isAhead: true }]).included.length ? geometry : undefined;
}

/** Current map candidates eligible for explicit selection, without another provider call. */
export function sessionStoryDiscoveryCandidates(sessionId: string): DiscoveryCandidate[] {
  return (states.get(sessionId)?.candidates ?? []).flatMap(candidate => {
    const eligible = sessionDiscoveryCandidate(sessionId, candidate.providerId);
    return eligible ? [eligible] : [];
  });
}

function getState(sessionId: string): AheadDiscoverySessionState {
  const existing = states.get(sessionId);
  if (existing) return existing;
  const state: AheadDiscoverySessionState = {
    previousMovement: null, progress: new Map(),
    candidates: [],
    lastRefreshedAtMs: null,
    lastAttemptedAtMs: null,
    refreshInProgress: false,
  };
  states.set(sessionId, state);
  return state;
}

export function clearAheadDiscoverySession(sessionId: string): void {
  states.delete(sessionId);
}

export function createMovementContext(input: {
  latitude: number;
  longitude: number;
  headingDegrees: number | null;
  speedKmh: number | null;
  accuracyMeters?: number;
  timestampMs: number;
}): MovementContext {
  return {
    latitude: input.latitude,
    longitude: input.longitude,
    headingDegrees:
      typeof input.headingDegrees === 'number' && input.headingDegrees >= 0
        ? input.headingDegrees
        : null,
    speedMps: typeof input.speedKmh === 'number' ? input.speedKmh / 3.6 : null,
    accuracyMeters: input.accuracyMeters ?? 25,
    timestamp: new Date(input.timestampMs).toISOString(),
  };
}

export async function evaluateAheadDiscovery(input: {
  sessionId: string;
  movement: MovementContext;
  forceRefresh?: boolean;
  provider?: DiscoveryDataProvider;
  nowMs?: number;
}): Promise<AheadDiscoveryDiagnostic> {
  const provider = input.provider ?? googleAheadDiscoveryProvider;
  const nowMs = input.nowMs ?? Date.now();
  const state = getState(input.sessionId);
  if (state.nearbyFallbackUntil !== undefined && nowMs >= state.nearbyFallbackUntil) {
    state.nearbyFallbackUntil = undefined;
    state.recentCandidates = undefined;
  }
  const stableHeading = deriveHeadingFromMovement(state.previousMovement, input.movement);
  const movement = { ...input.movement, headingDegrees: stableHeading };
  state.previousMovement = movement;

  const validationHold = validateMovementContext(movement, nowMs);
  if (validationHold && validationHold !== 'missing_heading') {
    logAheadDiscovery('ahead_discovery_hold', {
      sessionId: input.sessionId,
      holdReason: validationHold,
    });
    return createDiagnostic({
      state,
      movement,
      forced: Boolean(input.forceRefresh),
      decision: { type: 'hold', reason: validationHold },
      loading: false,
      refreshDue: false,
    });
  }

  const moved = state.searchedMovement && distanceMeters(state.searchedMovement.latitude, state.searchedMovement.longitude, movement.latitude, movement.longitude) >= aheadDiscovery.movementRefreshMeters;
  const movementRefresh = Boolean(moved && nowMs - (state.lastAttemptedAtMs ?? 0) >= aheadDiscovery.movementRefreshSeconds * 1000);
  const refreshDue = isRefreshDue(state, nowMs, Boolean(input.forceRefresh) || movementRefresh);
  if (refreshDue) {
    if (state.refreshInProgress) {
      logAheadDiscovery('ahead_discovery_hold', {
        sessionId: input.sessionId,
        holdReason: 'refresh_in_progress',
      });
      return createDiagnostic({
        state,
        movement,
        forced: Boolean(input.forceRefresh),
        decision: { type: 'hold', reason: 'refresh_in_progress' },
        loading: true,
        refreshDue,
      });
    }
    await refreshProviderCandidates(input.sessionId, state, movement, provider, nowMs, Boolean(input.forceRefresh));
  }

  return evaluateCandidateSet({
    sessionId: input.sessionId,
    state,
    movement,
    forced: Boolean(input.forceRefresh),
    refreshDue,
  });
}

function isRefreshDue(
  state: AheadDiscoverySessionState,
  nowMs: number,
  forceRefresh: boolean
): boolean {
  if (forceRefresh) return true;
  // An empty provider response is still a completed, billable refresh. Retrying it on
  // every GPS ping creates a paid request loop precisely where no POIs were found.
  if (!state.lastAttemptedAtMs) return true;
  if (state.lastErrorCode) return nowMs - state.lastAttemptedAtMs >= aheadDiscovery.providerErrorBackoffSeconds * 1000;
  return nowMs - state.lastAttemptedAtMs >= aheadDiscovery.providerRefreshMinutes * 60 * 1000;
}

async function refreshProviderCandidates(
  sessionId: string,
  state: AheadDiscoverySessionState,
  movement: MovementContext,
  provider: DiscoveryDataProvider,
  nowMs: number,
  forced: boolean
): Promise<void> {
  state.refreshInProgress = true;
  state.lastAttemptedAtMs = nowMs;
  state.searchedMovement = movement;
  const startedAt = Date.now();
  logAheadDiscovery('ahead_discovery_provider_refresh_started', {
    sessionId,
    forced,
    stableHeading: movement.headingDegrees,
  });

  try {
    const refreshed = await provider.searchAhead({
      movement,
      projectedPoint: projectedSearchPoint(movement),
      radiusMeters: discoverySearchProfile(movement).radiusMeters,
      limit: aheadDiscovery.providerLimit,
    });
    rememberMapCandidates(state, nowMs);
    state.candidates = [...new Map(refreshed.map(candidate => [candidate.providerId, candidate])).values()];
    state.lastRefreshedAtMs = nowMs;
    state.lastErrorCode = undefined;
    logAheadDiscovery('ahead_discovery_provider_refresh_completed', {
      sessionId,
      candidateCount: state.candidates.length,
      providerLatencyMs: Date.now() - startedAt,
    });
  } catch (e) {
    rememberMapCandidates(state, nowMs);
    state.candidates = [];
    state.lastErrorCode = safeErrorCode(e);
    logAheadDiscovery('ahead_discovery_provider_refresh_failed', {
      sessionId,
      providerLatencyMs: Date.now() - startedAt,
      providerErrorCode: state.lastErrorCode,
    });
  } finally {
    state.refreshInProgress = false;
  }
}

function rememberMapCandidates(state: AheadDiscoverySessionState, nowMs: number) {
  // An empty refresh can retire automatic offers without invalidating nearby map selections.
  // Repeated empty results never extend the original fallback deadline.
  if (!state.candidates.length) return;
  state.recentCandidates = new Map(state.candidates.map(candidate => [candidate.providerId, candidate]));
  const ttl = discoveryConfig.nearbyCacheTtlSeconds * 1000;
  state.nearbyFallbackUntil = nowMs + ttl;
  // Selection can run while GPS polling is suspended. Enforce the same TTL on wall time.
  state.nearbyFallbackExpiry = Date.now() + ttl;
}

function evaluateCandidateSet(input: {
  sessionId: string;
  state: AheadDiscoverySessionState;
  movement: MovementContext;
  forced: boolean;
  refreshDue: boolean;
}): AheadDiscoveryDiagnostic {
  const candidates = input.state.candidates.map((candidate) => ({
    ...candidate,
    ...createCandidateGeometry(input.movement, candidate),
  }));
  const moving = (input.movement.speedMps ?? 0) * 3.6 >= aheadDiscovery.walkingHeadingThresholdKmh;
  const history = input.state.progress;
  for (const c of candidates) {
    const prior = history.get(c.providerId);
    const noise = input.movement.accuracyMeters ?? aheadDiscovery.minGpsAccuracyMeters;
    const approaching = prior && prior.distance - c.distanceMeters > noise;
    const directed = moving && input.movement.headingDegrees !== null;
    // Heading jitter or pausing at a light cannot re-offer a passed POI.
    const passed = prior?.passed
      ? !(directed && approaching && c.headingDeltaDegrees <= ranking.reapproachAngle)
      : directed && c.headingDeltaDegrees >= ranking.passedAngle && c.distanceMeters > noise;
    c.approach = passed ? 'passed' : approaching ? 'approaching' : directed && c.isAhead ? 'ahead' : 'nearby';
    history.delete(c.providerId);
    history.set(c.providerId, { distance: c.distanceMeters, passed });
    if (history.size > ranking.historyLimit) history.delete(history.keys().next().value!);
    // A verified current locality is area context, not an upcoming stop. Projected cities must be ahead.
    const area = c.targetType === 'city' && !c.projectedSettlement;
    c.isAhead = area || (!passed && (!moving || c.isAhead));
  }
  // Provider candidates can remain cached while the journey crosses into another city.
  // Keep city context only inside its context radius, regardless of the heading override.
  const filtered = filterAheadCandidates(candidates.filter(candidate =>
    candidate.targetType !== 'city' || candidate.distanceMeters <= aheadDiscovery.cityContextRadiusMeters));
  if (input.state.selectedTarget &&
      !filtered.included.some(candidate => candidate.providerId === input.state.selectedTarget?.providerId)) {
    input.state.selectedTarget = undefined;
  }

  for (const excluded of filtered.excluded) {
    logAheadDiscovery('ahead_discovery_candidate_filtered', {
      sessionId: input.sessionId,
      selectedTargetId: excluded.providerId,
      selectedTargetName: excluded.name,
      exclusionReason: excluded.reason,
    });
  }

  if (input.state.lastErrorCode && input.state.candidates.length === 0) {
    logAheadDiscovery('ahead_discovery_hold', {
      sessionId: input.sessionId,
      holdReason: 'provider_unavailable',
      providerErrorCode: input.state.lastErrorCode,
    });
    return createDiagnostic({
      state: input.state,
      movement: input.movement,
      forced: input.forced,
      decision: { type: 'hold', reason: 'provider_unavailable' },
      loading: false,
      refreshDue: input.refreshDue,
      filtered,
    });
  }

  if (candidates.length === 0) {
    logAheadDiscovery('ahead_discovery_hold', {
      sessionId: input.sessionId,
      holdReason: 'no_candidates',
    });
    return createDiagnostic({
      state: input.state,
      movement: input.movement,
      forced: input.forced,
      decision: { type: 'hold', reason: 'no_candidates' },
      loading: false,
      refreshDue: input.refreshDue,
      filtered,
    });
  }

  if (filtered.included.length === 0) {
    const reason = filtered.excluded.some((item) => item.reason === 'behind_user')
      ? 'no_candidate_ahead'
      : 'all_candidates_filtered';
    logAheadDiscovery('ahead_discovery_hold', { sessionId: input.sessionId, holdReason: reason });
    return createDiagnostic({
      state: input.state,
      movement: input.movement,
      forced: input.forced,
      decision: { type: 'hold', reason },
      loading: false,
      refreshDue: input.refreshDue,
      filtered,
    });
  }

  const currentTarget = input.state.selectedTarget
    ? {
        ...input.state.selectedTarget,
        ...createCandidateGeometry(input.movement, input.state.selectedTarget),
      }
    : undefined;
  const selection = chooseBestCandidate(filtered.included, currentTarget, input.movement);
  if (!selection.selected) {
    logAheadDiscovery('ahead_discovery_hold', {
      sessionId: input.sessionId,
      holdReason: 'no_candidates',
    });
    return createDiagnostic({
      state: input.state,
      movement: input.movement,
      forced: input.forced,
      decision: { type: 'hold', reason: 'no_candidates' },
      loading: false,
      refreshDue: input.refreshDue,
      filtered,
    });
  }

  input.state.selectedTarget = selection.selected.candidate;
  const refreshedAt = input.state.lastRefreshedAtMs
    ? new Date(input.state.lastRefreshedAtMs).toISOString()
    : new Date().toISOString();
  const nextRefreshAt = nextRefreshIso(input.state);
  const eventType = selection.retained
    ? 'ahead_discovery_target_retained'
    : selection.replaced
      ? 'ahead_discovery_target_replaced'
      : 'ahead_discovery_target_selected';
  logAheadDiscovery(eventType, {
    sessionId: input.sessionId,
    selectedTargetId: selection.selected.candidate.providerId,
    selectedTargetName: selection.selected.candidate.name,
    selectedTargetType: selection.selected.candidate.targetType,
    score: selection.selected.score,
    reasons: selection.selected.reasons,
  });

  return createDiagnostic({
    state: input.state,
    movement: input.movement,
    forced: input.forced,
    loading: false,
    refreshDue: input.refreshDue,
    filtered,
    decision: {
      type: 'target_selected',
      target: selection.selected.candidate,
      score: selection.selected.score,
      reasons: selection.selected.reasons,
      refreshedAt,
      nextProviderRefreshAt: nextRefreshAt ?? refreshedAt,
    },
  });
}

function createDiagnostic(input: {
  state: AheadDiscoverySessionState;
  movement: MovementContext;
  forced: boolean;
  loading: boolean;
  refreshDue: boolean;
  decision: AheadDiscoveryDiagnostic['decision'];
  filtered?: ReturnType<typeof filterAheadCandidates>;
}): AheadDiscoveryDiagnostic {
  const mapCandidates = input.state.candidates.length ? input.state.candidates
    : Array.from(input.state.recentCandidates?.values() ?? []);
  const included = input.filtered?.included ?? [];
  const excluded = input.filtered?.excluded ?? [];
  return {
    provider: 'google',
    movement: input.movement,
    providerRefresh: {
      configuredIntervalMinutes: aheadDiscovery.providerRefreshMinutes,
      lastRefreshedAt: input.state.lastRefreshedAtMs
        ? new Date(input.state.lastRefreshedAtMs).toISOString()
        : null,
      nextRefreshAt: nextRefreshIso(input.state),
      refreshDue: input.refreshDue,
      loading: input.loading,
      forced: input.forced,
      errorCode: input.state.lastErrorCode,
    },
    decision: input.decision,
    candidateCount: input.state.candidates.length,
    includedCandidateCount: included.length,
    excludedCandidateCount: excluded.length,
    exclusionReasonsSummary: input.filtered?.summary ?? {},
    nearbyCandidates: filterAheadCandidates(mapCandidates.map(candidate => ({
      ...candidate, ...createCandidateGeometry(input.movement, candidate), isAhead: true,
    }))).included.filter(c => c.distanceMeters <= aheadDiscovery.targetDistanceMaxM)
      .sort((a, b) => a.distanceMeters - b.distanceMeters).slice(0, 8)
      .map(candidate => ({ ...candidate, ...createCandidateGeometry(input.movement, candidate),
        approach: input.state.progress.get(candidate.providerId)?.passed ? 'passed' as const :
          included.find(c => c.providerId === candidate.providerId)?.approach })),
    topCandidates: narrativeShortlist(included, input.movement, input.state.selectedTarget?.providerId),
    excludedCandidates: excluded.slice(0, 8),
  };
}

function nextRefreshIso(state: AheadDiscoverySessionState): string | null {
  if (!state.lastAttemptedAtMs) return null;
  return new Date(
    state.lastAttemptedAtMs + aheadDiscovery.providerRefreshMinutes * 60 * 1000
  ).toISOString();
}

function safeErrorCode(error: unknown): string {
  const message = (error as Error).message || 'provider_unavailable';
  if ((error as Error).name === 'AheadDiscoveryProviderError' && /^[a-zA-Z0-9_]+$/.test(message)) return message;
  if (message.includes('missing_google_key')) return 'missing_google_key';
  if (message.includes('quota_or_rate_limit')) return 'quota_or_rate_limit';
  if (message.includes('timeout')) return 'timeout';
  if (message.includes('malformed')) return 'malformed_provider_response';
  return 'provider_unavailable';
}

function logAheadDiscovery(event: string, payload: Record<string, unknown>): void {
  console.info(JSON.stringify({ event, timestamp: new Date().toISOString(), ...payload }));
}

// Retain a locality fallback, without forcing it ahead of an imminent landmark.
function narrativeShortlist(included: DiscoveryCandidate[], movement: MovementContext, current?: string) {
  const ranked = included.map(c => scoreCandidate(c, current, movement))
    .sort((a, b) => b.score - a.score);
  const top = ranked.slice(0, ranking.shortlistSize);
  const area = ranked.find(({candidate:c}) => c.targetType === 'city' && !c.projectedSettlement);
  if (area && !top.includes(area)) top.splice(-1, 1, area);
  return top.map(item => ({ ...item.candidate, score: item.score, reasons: item.reasons }));
}
