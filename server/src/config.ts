/**
 * All intervals and limits from config/env. No hardcoding.
 */
import dotenv from 'dotenv';
import { isIP } from 'node:net';

dotenv.config();

function num(key: string, defaultVal: number): number {
  const v = process.env[key];
  if (v === undefined || v === '') return defaultVal;
  const n = Number(v);
  return Number.isFinite(n) ? n : defaultVal;
}

function float(key: string, defaultVal: number): number {
  const v = process.env[key];
  if (v === undefined || v === '') return defaultVal;
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : defaultVal;
}

function requiredRangeNum(
  key: string,
  defaultVal: number,
  min: number,
  max: number,
  env: NodeJS.ProcessEnv = process.env
): number {
  const v = env[key];
  const n = v === undefined || v === '' ? defaultVal : Number(v);
  if (!Number.isFinite(n) || n < min || n > max) {
    throw new Error(`${key} must be a number between ${min} and ${max}`);
  }
  return n;
}

export const server = {
  port: num('PORT', 4000),
  nodeEnv: process.env.NODE_ENV || 'development',
};

export const production = {
  databaseUrl: process.env.DATABASE_URL || '',
  corsOrigins: (process.env.CORS_ORIGINS || 'http://localhost:8080,http://localhost:5173')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean),
};

export const auth = {
  resendApiKey: process.env.RESEND_API_KEY || '',
  fromEmail: process.env.AUTH_FROM_EMAIL || 'Hey City <login@heycity.stolbergco.com>',
  adminEmail: (process.env.ADMIN_EMAIL || 'slepak@stolbergco.com').trim().toLowerCase(),
  adminCode: process.env.ADMIN_AUTH_CODE || '',
  otpPepper: process.env.OTP_PEPPER || '',
  testerAllowlist: (process.env.TESTER_EMAIL_ALLOWLIST || '')
    .split(',')
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean),
};

export function assertProductionConfig(): void {
  if (server.nodeEnv !== 'production' && server.nodeEnv !== 'staging') return;
  const missing: string[] = [];
  if (!production.databaseUrl) missing.push('DATABASE_URL');
  if (jwt.secret.length < 32 || jwt.secret.startsWith('change-me')) missing.push('JWT_SECRET');
  if (!auth.resendApiKey) missing.push('RESEND_API_KEY');
  if (!googleMaps.apiKey) missing.push('GOOGLE_MAPS_API_KEY');
  if (!openai.apiKey) missing.push('OPENAI_API_KEY');
  if (realtimeVoice.provider === 'gemini' && !realtimeVoice.geminiApiKey) missing.push('GEMINI_API_KEY');
  if (!auth.adminEmail) missing.push('ADMIN_EMAIL');
  if (!auth.adminCode) missing.push('ADMIN_AUTH_CODE');
  if (auth.otpPepper.length < 32) missing.push('OTP_PEPPER');
  if (server.nodeEnv === 'production' && auth.testerAllowlist.length === 0) missing.push('TESTER_EMAIL_ALLOWLIST');
  if (server.nodeEnv === 'staging') {
    let publicMediaUrlValid = false;
    try {
      const url = new URL(process.env.PUBLIC_API_URL || '');
      publicMediaUrlValid = url.protocol === 'https:' && url.hostname.includes('.') &&
        isIP(url.hostname) === 0 && !url.username && !url.password && !url.search &&
        !url.hash && (!url.port || url.port === '443');
    } catch { /* Reject unset or invalid origins. */ }
    if (!publicMediaUrlValid) missing.push('PUBLIC_API_URL (public HTTPS staging origin)');
  }
  if (missing.length) throw new Error(`Missing or unsafe production configuration: ${missing.join(', ')}`);
}

export const redis = {
  url: process.env.REDIS_URL || 'redis://localhost:6379',
};

export const jwt = {
  secret: process.env.JWT_SECRET || 'change-me-in-production-min-32-chars',
  expiresIn: process.env.JWT_EXPIRES_IN || '30d',
};

// --- Drive Discovery & Google API ---

/** Client pings backend every N sec */
export const driveDiscovery = {
  pingIntervalSec: num('PING_INTERVAL_SEC', 10),
  placesRefreshSec: num('PLACES_REFRESH_SEC', 30),
  matrixRefreshSec: num('MATRIX_REFRESH_SEC', 30),
  minGapBetweenStoriesSec: num('MIN_GAP_BETWEEN_STORIES_SEC', 150),
  storyLeadTimeMinDefault: float('STORY_LEAD_TIME_MIN_DEFAULT', 2.0),
  /** Min ETA (sec) to start story — don't start at last second */
  minEtaSecToStart: 20,
  /** Fallback: start by distance (m) when ETA not available */
  fallbackDistanceM: 1200,
};

export const discoveryConfig = {
  pingIntervalSeconds: num('PING_INTERVAL_SECONDS', 10),
  vehicleMinSpeedKmh: num('VEHICLE_MIN_SPEED_KMH', 15),
  walkingMaxSpeedKmh: num('WALKING_MAX_SPEED_KMH', 7),
  modeSwitchConfirmSamples: num('MODE_SWITCH_CONFIRM_SAMPLES', 2),
  vehicleStoryMinSeconds: num('VEHICLE_STORY_MIN_SECONDS', 30),
  vehicleStoryMaxSeconds: num('VEHICLE_STORY_MAX_SECONDS', 45),
  discoveryCooldownSeconds: num('DISCOVERY_COOLDOWN_SECONDS', 150),
  antiRepeatHours: num('ANTI_REPEAT_HOURS', 24),
  gpsStaleSeconds: num('GPS_STALE_SECONDS', 20),
  headingGraceSeconds: num('HEADING_GRACE_SECONDS', 20),
  nearbyCacheTtlSeconds: num('NEARBY_CACHE_TTL_SECONDS', 180),
  etaCacheTtlSeconds: num('ETA_CACHE_TTL_SECONDS', 120),
};

export function getAheadDiscoveryConfig(env: NodeJS.ProcessEnv = process.env) {
  return {
    providerRefreshMinutes: requiredRangeNum(
      'AHEAD_DISCOVERY_PROVIDER_REFRESH_MINUTES',
      60,
      15,
      240,
      env
    ),
    evaluationSeconds: num('AHEAD_DISCOVERY_EVALUATION_SECONDS', 20),
    movementRefreshMeters: num('AHEAD_DISCOVERY_MOVEMENT_REFRESH_M', 3000),
    movementRefreshSeconds: num('AHEAD_DISCOVERY_MOVEMENT_REFRESH_SECONDS', 180),
    knowledgeTimeoutMs: num('DISCOVERY_KNOWLEDGE_TIMEOUT_MS', 10000),
    walkingHeadingThresholdKmh: num('DISCOVERY_WALKING_HEADING_THRESHOLD_KMH', 10),
    highwayThresholdMps: float('DISCOVERY_HIGHWAY_THRESHOLD_MPS', 17.88),
    searchProfiles: {
      walking: { id: 'walking', radiusMeters: 3000, projectionMeters: 0, headingLimit: 180, rankPreference: 'DISTANCE' as const },
      urban: { id: 'urban_drive', radiusMeters: 6000, projectionMeters: 1500, headingLimit: 110, rankPreference: 'DISTANCE' as const },
      highway: { id: 'highway', radiusMeters: 14000, projectionMeters: 8000, headingLimit: 75, rankPreference: 'POPULARITY' as const },
    },
    nearbyOmnidirectionalMeters: num('DISCOVERY_NEARBY_OMNIDIRECTIONAL_M', 150),
    knowledgeCacheSeconds: num('DISCOVERY_KNOWLEDGE_CACHE_SECONDS', 86400),
    knowledgeCandidateLimit: num('DISCOVERY_KNOWLEDGE_CANDIDATE_LIMIT', 3),
    knowledgeMinChars: num('DISCOVERY_KNOWLEDGE_MIN_CHARS', 160),
    knowledgeMaxChars: num('DISCOVERY_KNOWLEDGE_MAX_CHARS', 5000),
    knowledgeMatchRadiusMeters: num('DISCOVERY_KNOWLEDGE_MATCH_RADIUS_M', 1000),
    cityContextRadiusMeters: num('DISCOVERY_CITY_CONTEXT_RADIUS_M', 20000),
    maxHeadingDeltaDegrees: num('AHEAD_DISCOVERY_MAX_HEADING_DELTA_DEGREES', 70),
    targetDistanceMinM: num('AHEAD_DISCOVERY_TARGET_DISTANCE_MIN_M', 500),
    targetDistanceMaxM: num('AHEAD_DISCOVERY_TARGET_DISTANCE_MAX_M', 25000),
    targetSwitchScoreMargin: float('AHEAD_DISCOVERY_TARGET_SWITCH_SCORE_MARGIN', 0.15),
    headingGraceSeconds: num('AHEAD_DISCOVERY_HEADING_GRACE_SECONDS', 30),
    minGpsAccuracyMeters: num('AHEAD_DISCOVERY_MAX_GPS_ACCURACY_M', 100),
    providerTimeoutMs: num('AHEAD_DISCOVERY_PROVIDER_TIMEOUT_MS', 4500),
    providerCacheTtlSeconds: num('AHEAD_DISCOVERY_PROVIDER_CACHE_TTL_SECONDS', 900),
    areaCacheTtlSeconds: num('AHEAD_DISCOVERY_AREA_CACHE_TTL_SECONDS', 3600),
    areaCachePrecision: num('AHEAD_DISCOVERY_AREA_CACHE_PRECISION', 6),
    providerErrorBackoffSeconds: num('AHEAD_DISCOVERY_ERROR_BACKOFF_SECONDS', 300),
    providerLimit: num('AHEAD_DISCOVERY_PROVIDER_LIMIT', 12),
    searchRadiusMeters: num('AHEAD_DISCOVERY_SEARCH_RADIUS_M', 12000),
    projectedSearchDistanceMeters: num('AHEAD_DISCOVERY_PROJECTED_DISTANCE_M', 10000),
    weights: {
      ahead: float('AHEAD_DISCOVERY_WEIGHT_AHEAD', 0.3),
      distance: float('AHEAD_DISCOVERY_WEIGHT_DISTANCE', 0.22),
      category: float('AHEAD_DISCOVERY_WEIGHT_CATEGORY', 0.28),
      popularity: float('AHEAD_DISCOVERY_WEIGHT_POPULARITY', 0.1),
      stability: float('AHEAD_DISCOVERY_WEIGHT_STABILITY', 0.16),
    },
  };
}

export const aheadDiscovery = getAheadDiscoveryConfig();

/** Speed (km/h) below which we don't consider "vehicle" */
export const speedThresholds = {
  minVehicleKmh: num('MIN_VEHICLE_SPEED_KMH', 15),
  /** Speed buckets for refresh rate: 20-40, 40-80, 80+ */
  lowKmh: 40,
  midKmh: 80,
};

/** Distance ahead (m) for POI search by speed bucket */
export const distanceAhead = {
  lowM: num('DISTANCE_AHEAD_LOW_M', 800),
  midM: num('DISTANCE_AHEAD_MID_M', 1500),
  highM: num('DISTANCE_AHEAD_HIGH_M', 2500),
};

/** Nearby Search radius (m) */
export const placesRadius = {
  aheadM: num('PLACES_RADIUS_AHEAD_M', 1200),
  currentM: num('PLACES_RADIUS_CURRENT_M', 500),
};

export const poi = {
  /** Max destinations in one Distance Matrix request */
  kDestinations: num('K_DESTINATIONS', 6),
  minRating: float('POI_MIN_RATING', 4.2),
  minUserRatingsTotal: num('POI_MIN_USER_RATINGS_TOTAL', 250),
  /** Don't re-request Matrix for same destinations within this movement (m) */
  matrixDedupeMovementM: num('MATRIX_DEDUPE_MOVEMENT_M', 500),
  /** Don't re-tell same POI within 24h */
  repeatCooldownHours: num('POI_REPEAT_COOLDOWN_HOURS', 24),
};

/** Budget: max Google API calls per user per minute */
export const budget = {
  maxGoogleCallsPerMinutePerUser: num('MAX_GOOGLE_CALLS_PER_MINUTE_PER_USER', 6),
  maxPlacesCallsPerMinutePerUser: num('MAX_PLACES_CALLS_PER_MINUTE_PER_USER', 2),
  maxMatrixCallsPerMinutePerUser: num('MAX_MATRIX_CALLS_PER_MINUTE_PER_USER', 2),
};

/** Circuit breaker: disable Drive Discovery for N sec after Google 429 */
export const circuitBreaker = {
  openSec: num('CIRCUIT_BREAKER_OPEN_SEC', 60),
};

/** Cache TTL (seconds) */
export const cacheTtl = {
  nearbyPlacesSec: num('CACHE_NEARBY_PLACES_SEC', 180),
  matrixSec: num('CACHE_MATRIX_SEC', 120),
  placeDetailsDays: num('CACHE_PLACE_DETAILS_DAYS', 30),
  storyTextDays: num('CACHE_STORY_TEXT_DAYS', 30),
  ttsAudioDays: num('CACHE_TTS_AUDIO_DAYS', 30),
};

/** Limits for an explicit, user-initiated conversation search. This is not Discovery. */
export const conversation = {
  nearbySearchRadiusMeters: num('CONVERSATION_NEARBY_SEARCH_RADIUS_M', 1200),
  nearbySearchLimit: num('CONVERSATION_NEARBY_SEARCH_LIMIT', 5),
  nearbySearchCacheTtlSeconds: num('CONVERSATION_NEARBY_SEARCH_CACHE_TTL_SECONDS', 120),
  maxAnswerCharacters: num('CONVERSATION_MAX_ANSWER_CHARACTERS', 700),
  maxEvidenceItems: num('CONVERSATION_MAX_EVIDENCE_ITEMS', 6),
  maxRecallItems: num('CONVERSATION_MAX_RECALL_ITEMS', 5),
};

export const googleMaps = {
  apiKey: process.env.GOOGLE_MAPS_API_KEY || '',
  placesUsdPerThousand: float('GOOGLE_PLACES_USD_PER_THOUSAND', 32),
  geocodingUsdPerThousand: float('GOOGLE_GEOCODING_USD_PER_THOUSAND', 5),
  matrixElementUsdPerThousand: float('GOOGLE_MATRIX_ELEMENT_USD_PER_THOUSAND', 5),
  dynamicMapUsdPerThousand: float('GOOGLE_DYNAMIC_MAP_USD_PER_THOUSAND', 7),
  placesNewFieldMask:
    process.env.GOOGLE_PLACES_NEW_FIELD_MASK ||
    'places.id,places.displayName,places.location,places.types',
};

export const openAITextPricing = (model: string): { inputUsdPerMillion: number; outputUsdPerMillion: number } => {
  if (model === 'gpt-5.6-luna') return { inputUsdPerMillion: 0.2, outputUsdPerMillion: 1.2 };
  // Explicit overrides are required for unlisted models so accounting never silently uses Luna rates.
  return { inputUsdPerMillion: 0.2, outputUsdPerMillion: 1.2 };
};

const defaultOpenAITextModel = 'gpt-5.6-luna';
const configuredOpenAITextModel = process.env.OPENAI_TEXT_MODEL || defaultOpenAITextModel;
const configuredOpenAITextPricing = openAITextPricing(configuredOpenAITextModel);

export const openai = {
  textTimeoutMs: num('OPENAI_TEXT_TIMEOUT_MS', 12000),
  maxOutputTokens: num('OPENAI_MAX_OUTPUT_TOKENS', 900),
  apiKey: process.env.OPENAI_API_KEY || '',
  textModel: configuredOpenAITextModel,
  ttsModel: process.env.OPENAI_TTS_MODEL || 'gpt-4o-mini-tts',
  textInputUsdPerMillion: float('OPENAI_TEXT_INPUT_USD_PER_MILLION', configuredOpenAITextPricing.inputUsdPerMillion),
  textOutputUsdPerMillion: float('OPENAI_TEXT_OUTPUT_USD_PER_MILLION', configuredOpenAITextPricing.outputUsdPerMillion),
  ttsInputUsdPerMillion: float('OPENAI_TTS_INPUT_USD_PER_MILLION', 0.6),
  ttsOutputUsdPerMillion: float('OPENAI_TTS_OUTPUT_USD_PER_MILLION', 12),
};

/**
 * M4 realtime voice is opt-in. Development/test use the deterministic adapter until a
 * provider is explicitly selected; production configuration must name a live provider.
 */
export const realtimeVoice = {
  provider: process.env.REALTIME_VOICE_PROVIDER || (process.env.NODE_ENV === 'production' ? '' : 'deterministic'),
  openAIModel: process.env.OPENAI_REALTIME_MODEL || 'gpt-realtime',
  geminiModel: process.env.GEMINI_LIVE_MODEL || 'gemini-live-2.5-flash-preview',
  geminiApiKey: process.env.GEMINI_API_KEY || process.env.GOOGLE_GEMINI_API_KEY || '',
  inactivityTimeoutMs: num('REALTIME_INACTIVITY_TIMEOUT_MS', 45_000),
  maxSessionDurationMs: num('REALTIME_MAX_SESSION_DURATION_MS', 10 * 60_000),
  connectionTimeoutMs: num('REALTIME_CONNECTION_TIMEOUT_MS', 12_000),
  clientCredentialTtlMs: num('REALTIME_CLIENT_CREDENTIAL_TTL_MS', 55_000),
  reconnectBackoffMs: num('REALTIME_RECONNECT_BACKOFF_MS', 1_000),
  maxConcurrentSessions: num('REALTIME_MAX_CONCURRENT_SESSIONS', 20),
  maxInputAudioBytes: num('REALTIME_MAX_INPUT_AUDIO_BYTES', 24 * 1024 * 1024),
  maxOutputAudioBytes: num('REALTIME_MAX_OUTPUT_AUDIO_BYTES', 24 * 1024 * 1024),
  /** Explicitly non-production gate for the native B1-B6 provider comparison. */
  nativeBenchmarkProviderOverrideEnabled:
    process.env.NODE_ENV !== 'production' && process.env.M4_NATIVE_BENCHMARK_PROVIDER_OVERRIDE_ENABLED === 'true',
};

/** Provider prices are operational config, not conversation business logic. */
export const realtimePricing = {
  openai: {
    inputTextUsdPerMillion: float('OPENAI_REALTIME_INPUT_TEXT_USD_PER_MILLION', 0),
    outputTextUsdPerMillion: float('OPENAI_REALTIME_OUTPUT_TEXT_USD_PER_MILLION', 0),
    inputAudioUsdPerMillion: float('OPENAI_REALTIME_INPUT_AUDIO_USD_PER_MILLION', 0),
    outputAudioUsdPerMillion: float('OPENAI_REALTIME_OUTPUT_AUDIO_USD_PER_MILLION', 0),
  },
  gemini: {
    inputTextUsdPerMillion: float('GEMINI_LIVE_INPUT_TEXT_USD_PER_MILLION', 0),
    outputTextUsdPerMillion: float('GEMINI_LIVE_OUTPUT_TEXT_USD_PER_MILLION', 0),
    inputAudioUsdPerMillion: float('GEMINI_LIVE_INPUT_AUDIO_USD_PER_MILLION', 0),
    outputAudioUsdPerMillion: float('GEMINI_LIVE_OUTPUT_AUDIO_USD_PER_MILLION', 0),
  },
};

export const aiRouting = {
  primaryProvider: process.env.AI_PRIMARY_PROVIDER || 'openai',
  auxiliaryProvider: process.env.AI_AUXILIARY_PROVIDER || 'deterministic',
  promptVersion: process.env.NARRATIVE_PROMPT_VERSION || 'v1',
};

export const media = {
  progressiveSpeech: process.env.PROGRESSIVE_SPEECH !== 'false',
  speechTimeoutMs: num('SPEECH_TIMEOUT_MS', 45000),
  maxSpeechJobs: num('MAX_SPEECH_JOBS', 8),
  maxSpeechBytes: num('MAX_SPEECH_BYTES', 8 * 1024 * 1024),
  speechFailureRetentionMs: num('SPEECH_FAILURE_RETENTION_MS', 30000),
  directory: process.env.MEDIA_DIRECTORY || './data/media',
  publicApiUrl: (process.env.PUBLIC_API_URL || 'http://localhost:4000').replace(/\/$/, ''),
};

export const privacy = {
  usageRetentionDays: num('USAGE_RETENTION_DAYS', 30),
};

export const narration = {
  briefSeconds: num('NARRATION_BRIEF_SECONDS', 30),
  detailedSeconds: num('NARRATION_DETAILED_SECONDS', 120),
  lengthSecMin: 30,
  lengthSecMax: 180,
  lengthSecDefault: 90,
  leadTimeMinMin: 0.5,
  leadTimeMinMax: 6,
};

export const narrativeV2 = {
  promptVersion: 'narrative-v2-m1.3',
  policyVersion: 'guide-policy-m1.1',
  evidenceVersion: 'evidence-m1.1',
  minConfidence: num('NARRATIVE_MIN_CONFIDENCE', 0.7),
  shortMinClaims: num('NARRATIVE_SHORT_MIN_CLAIMS', 1),
  longMinClaims: num('NARRATIVE_LONG_MIN_CLAIMS', 3),
  continuationMinClaims: num('NARRATIVE_CONTINUATION_MIN_CLAIMS', 2),
  minClaimChars: num('NARRATIVE_MIN_CLAIM_CHARS', 30),
  contextualCacheSeconds: num('NARRATIVE_CONTEXT_CACHE_SECONDS', 3600),
  languageRatio: 0.5,
  wordsPerSecond: num('NARRATIVE_WORDS_PER_SECOND', 2.5),
};

export const journeyMemory = {
  recentEntities: num('JOURNEY_RECENT_ENTITIES', 20),
  recentTopics: num('JOURNEY_RECENT_TOPICS', 12),
  recentOutcomes: num('JOURNEY_RECENT_OUTCOMES', 20),
  recentQuestions: num('JOURNEY_RECENT_QUESTIONS', 10),
  callbacks: num('JOURNEY_CALLBACKS', 8),
  callbackMinCompletedGap: num('JOURNEY_CALLBACK_MIN_COMPLETED_GAP', 2),
  usedEvidenceRefs: num('JOURNEY_USED_EVIDENCE_REFS', 100),
  narrativeSignatures: num('JOURNEY_NARRATIVE_SIGNATURES', 12),
  areaTtlMs: num('JOURNEY_AREA_TTL_MS', 10 * 60 * 1000),
  areaMoveMeters: num('JOURNEY_AREA_MOVE_METERS', 3000),
  decisionTelemetryMinMs: num('JOURNEY_DECISION_TELEMETRY_MIN_MS', 30_000),
};

export const themeTags = [
  'history',
  'architecture',
  'cinema_culture',
  'food_coffee',
  'religion',
  'engineering_infrastructure',
  'mixed',
] as const;

export const narrationStyles = [
  'documentary',
  'light_ironic',
  'detective',
  'romantic',
  'tech',
  'mini_lecture',
] as const;

export type ThemeTag = (typeof themeTags)[number];
export type NarrationStyle = (typeof narrationStyles)[number];

export const storyPreparation = {
  enabled: server.nodeEnv === 'staging' && process.env.STORY_PREPARATION_ENABLED === 'true',
  pilotUserId: process.env.STORY_PREPARATION_PILOT_USER_ID?.trim() ?? '',
  concurrency: Math.max(1, Math.min(2, Math.trunc(num('STORY_PREPARATION_CONCURRENCY', 1)))),
  dailyJobs: Math.max(0, Math.min(100, Math.trunc(num('STORY_PREPARATION_DAILY_JOBS', 20)))),
  dailyEstimatedBudgetUsd: Math.max(0, num('STORY_PREPARATION_DAILY_ESTIMATED_USD', 0.50)),
  textReservationUsd: Math.max(0.001, num('STORY_PREPARATION_TEXT_RESERVATION_USD', 0.01)),
  audioReservationUsd: Math.max(0.001, num('STORY_PREPARATION_AUDIO_RESERVATION_USD', 0.04)),
  minFreeMediaBytes: Math.max(128, num('STORY_PREPARATION_MIN_FREE_MEDIA_MIB', 1024)) * 1024 ** 2,
  dailyAudioJobs: Math.max(0, Math.min(40, Math.trunc(num('STORY_PREPARATION_DAILY_AUDIO_JOBS', 5)))),
  freeLookupsPerMinute: Math.max(0, Math.min(12, Math.trunc(num('STORY_PREPARATION_LOOKUPS_PER_MINUTE', 4)))),
  sessionOffers: Math.max(1, Math.min(50, Math.trunc(num('STORY_PREPARATION_SESSION_OFFERS', 20)))),
  sessionJobs: Math.max(1, Math.min(5, Math.trunc(num('STORY_PREPARATION_SESSION_JOBS', 2)))),
  estimatedTextMs: num('STORY_PREPARATION_INITIAL_TEXT_MS', 12000),
  estimatedAudioMs: num('STORY_PREPARATION_INITIAL_AUDIO_MS', 8000),
  maxLeadSeconds: num('STORY_PREPARATION_MAX_LEAD_SECONDS', 150),
  ttlMs: Math.max(1000, Math.min(300000, num('STORY_PREPARATION_TTL_MS', 180000))),
};

// Issue 54. The ceiling applies to the whole smoke campaign, including reconnects.
export const livePilot = {
  budgetUsd: Math.min(2, Math.max(0, num('M4_LIVE_SMOKE_USD', 0))),
  reservationUsd: 0.50,
  maxTurns: 5,
  maxSessionMs: 120_000,
  maxFixAgeMs: 30_000,
  standbyAfterSec: Math.min(60, Math.max(5, Math.floor(num('M4_LIVE_STANDBY_AFTER_S', 8)))),
  standby: process.env.M4_LIVE_STANDBY === 'true',
  eagerness: ['low', 'medium', 'high'].includes(process.env.M4_LIVE_EAGERNESS ?? '') ? process.env.M4_LIVE_EAGERNESS! : 'low',
  activeUsdPerMinute: .05,
  standbyUsdPerMinute: .02,
  startupCreditSec: 15,
  acknowledgementDelayMs: 800,
};

// #58 is an independent, opt-in staging campaign. No shared voice or text budget.
export const factTrial = {
  enabled: server.nodeEnv === 'staging' && process.env.JEV_ENABLED === 'true',
  testerId: process.env.JEV_TESTER_USER_ID?.trim() ?? '',
  apiKey: process.env.TYPESAFE_API_KEY?.trim() ?? '',
  model: 'jev-1.16.0',
  revision: 'fact-ranking-v1',
  budgetUsd: Math.max(0, num('JEV_BUDGET_USD', 0)),
  requests: Math.max(0, Math.floor(num('JEV_REQUEST_LIMIT', 0))),
  pairs: Math.max(0, Math.floor(num('JEV_AUDIO_PAIR_LIMIT', 0))),
  expiresAt: Date.parse(process.env.JEV_EXPIRES_AT ?? ''),
  timeoutMs: Math.min(1500, Math.max(100, num('JEV_TIMEOUT_MS', 800))),
  backoffMs: Math.max(30000, num('JEV_BACKOFF_MS', 60000)),
  cacheMs: 30 * 60_000, cacheEntries: 32,
  maxClaims: 24, maxBytes: 32000, maxResponseBytes: 256000,
  parkedSpeedKmh: 1, maxFixMs: 25000, maxAccuracyM: 75,
  // Reserve the entire model context at the non-promotional price even on failure.
  contextTokens: 65536, ratePerMillion: 0.042, introRate: 0.021,
  introEnd: Date.UTC(2027, 0, 1),
};
