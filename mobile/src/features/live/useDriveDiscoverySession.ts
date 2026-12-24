import {bindTrial, updateTrialMotion} from './storyTrial';
import { liveTiming } from './gptLiveCodec';
import { StoryAvailabilityCache } from './storyAvailabilityCache';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Linking } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import { canActivateInteractiveVoice, canPollJourney, readJourneyCheckpoint, saveJourneyCheckpoint, type JourneyPin, type PendingJourneyFinish } from './journeyCheckpoint';
import * as Location from 'expo-location';
import { Audio } from 'expo-av';
import {
  finishDriveStory,
  reportNarrativePlayback,
  reportNarrativeSurfaced,
  forceAheadDiscoveryRefresh,
  pingDriveSession,
  startDriveSession,
  selectDriveStory,
  updateDriveGuide,
  stopDriveSession,
  type PingResult,
  type StoryFinishReason,
} from '../../api/drive';
import {
  cancelConversation as cancelConversationRequest,
  interruptConversation,
  resumeConversation as resumeConversationRequest,
  sendConversationTurn as sendConversationTurnRequest,
} from '../../api/conversation';
import type { ConversationTurnResult, MapAction, NavigationAction, ResumeDirective } from '@heycity/shared';
import { ApiRequestError } from '../../api/client';
import { getProfile } from '../../api/me';
import { apiConfigurationProblem, config } from '../../config';
import { checkApiCompatibility } from '../../api/health';
import { requestForegroundLocationPermission } from '../../location/permissions';
import {
  guestProfileDefaults,
  shouldLoadProfile,
  type AppIdentityState,
} from '../../context/appIdentity';
import {
  mapDriveSessionToPresentation,
  type PlaybackState,
} from '../../presentation';
import { fromBackendGuideId } from '../../localization/guideIds';
import { resolveVoiceSampleUrl } from '../guides/voiceSampleUrl';
import { selectionFailurePresentation, ExplicitStorySelection } from './explicitStorySelection';
import type { StoryAvailability } from '@heycity/shared';
import { gpsSpeedKmh } from './motion';
import type { StoryPlaybackIdentity } from '../../presentation/livePresentation';
import type { GuidePreference, SupportedLocale } from '../../localization/preferences';
import { clearRuntimeInterval } from './runtimeControllerContracts';
import { ConversationPlayback, isCurrentConversationTurn } from './conversationPlayback';
import {
  bargeInRealtimeVoice,
  closeRealtimeVoice,
  connectRealtimeVoice,
  reportRealtimeVoiceUsage,
  requestRealtimeVoiceFallback,
  submitRealtimeVoiceTurn,
} from '../../api/realtimeVoice';
import type { RealtimeVoiceClientSession, RealtimeVoiceClientState } from './realtimeVoice';
import type { NativeBenchmarkProvider } from './realtimeVoiceTransportFactory';
import type {
  M4BenchmarkScenario,
  M4NativeBenchmarkRecorder,
} from './realtimeVoiceBenchmark';

export type DriveMotion = { latitude: number; longitude: number; speedKmh: number | null; heading: number | null; timestampMs: number; accuracyMeters?: number };
export type DriveIntervalRef = { current: ReturnType<typeof setInterval> | null };

export function clearDrivePingInterval(
  intervalRef: DriveIntervalRef,
  clearIntervalFn: (id: ReturnType<typeof setInterval>) => void = clearInterval
): void {
  clearRuntimeInterval(intervalRef, clearIntervalFn);
}

export function useDriveDiscoverySession(input: {
  identity: AppIdentityState;
  guideId: GuidePreference;
  guideLanguage: SupportedLocale;
}) {
  const { identity, guideId, guideLanguage } = input;
  const [driveDiscoveryOn, setDriveDiscoveryOn] = useState(false);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [storyNotice, setStoryNotice] = useState<string | null>(null);
  const [discoveryNotice, setDiscoveryNotice] = useState<string | null>(null);
  const discoveryTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const storyAvailabilityCache = useRef(new StoryAvailabilityCache());
  const [, refreshStoryAvailability] = useState(0);
  const checkingLevel = useRef<'short' | 'long'>('short');
  const dismissedTargets = useRef(new Set<string>());
  const [dismissedPoiIds, setDismissedPoiIds] = useState<string[]>([]);
  const dismissDiscoveryNotice = useCallback(() => {
    clearTimeout(discoveryTimer.current);
    setDiscoveryNotice(null);
  }, []);
  const notifyDiscoveryFailure = useCallback(() => {
    clearTimeout(discoveryTimer.current);
    setDiscoveryNotice(guideLanguage === 'ru' ? 'Не удалось обновить места рядом. Проверьте соединение.' : 'Could not update nearby places. Check your connection.');
    discoveryTimer.current = setTimeout(() => setDiscoveryNotice(null), 8000);
  }, [guideLanguage]);
  useEffect(() => () => clearTimeout(discoveryTimer.current), []);
  const [explicitTarget, setExplicitTarget] = useState<{id:string; title:string; coordinate:{latitude:number; longitude:number}}>();
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const dismissStoryNotice = useCallback(() => {
    clearTimeout(noticeTimer.current);
    setStoryNotice(null);
  }, []);
  const notifyStoryFailure = useCallback((message: string) => {
    clearTimeout(noticeTimer.current);
    setStoryNotice(message);
    noticeTimer.current = setTimeout(() => setStoryNotice(null), 8000);
  }, []);
  useEffect(() => () => clearTimeout(noticeTimer.current), []);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [themes, setThemes] = useState<string[]>(['mixed']);
  const [style, setStyle] = useState('documentary');
  const [lengthSec, setLengthSec] = useState(90);
  const [leadTimeMin, setLeadTimeMin] = useState(2);
  const [autoplay, setAutoplay] = useState(true);
  const [muted, setMuted] = useState(false);
  const [lastResult, setLastResult] = useState<PingResult | null>(null);
  const [playingName, setPlayingName] = useState<string | null>(null);
  const [playback, setPlayback] = useState<StoryPlaybackIdentity | undefined>();
  const [audioProgress, setAudioProgress] = useState<number | undefined>();
  const [selectionAvailability, setSelectionAvailability] = useState<{ poiId: string; availability: StoryAvailability } | null>(null);
  const [movementMode, setMovementMode] = useState<'walking' | 'vehicle' | undefined>();
  const movementModeRef = useRef(movementMode);
  movementModeRef.current = movementMode;
  const [localPlaybackState, setLocalPlaybackState] = useState<PlaybackState>('idle');
  const [lastMotion, setLastMotion] = useState<DriveMotion | null>(null);
  const [deviceLocation, setDeviceLocation] = useState<{ latitude: number; longitude: number } | null>(null);
  const [aheadRefreshLoading, setAheadRefreshLoading] = useState(false);
  const [aheadRefreshStatus, setAheadRefreshStatus] = useState<string | null>(null);
  const [conversationResult, setConversationResult] = useState<ConversationTurnResult | null>(null);
  const [conversationMapActions, setConversationMapActions] = useState<MapAction[]>([]);
  const [navigationHandoff, setNavigationHandoff] = useState<NavigationAction | null>(null);
  const [realtimeVoiceState, setRealtimeVoiceState] = useState<RealtimeVoiceClientState>('closed');
  const [locationSettingsRequired, setLocationSettingsRequired] = useState(false);
  const [apiCompatibilityStatus, setApiCompatibilityStatus] = useState<'unknown' | 'compatible' | 'incompatible'>('unknown');
  const [apiBuildSha, setApiBuildSha] = useState<string>('unknown');
  const [realtimeBenchmarkProvider, setRealtimeBenchmarkProvider] = useState<NativeBenchmarkProvider | null>(null);
  const [realtimeBenchmarkScenario, setRealtimeBenchmarkScenario] = useState<M4BenchmarkScenario>('B1');
  const [realtimeBenchmarkExportStatus, setRealtimeBenchmarkExportStatus] = useState<string | null>(null);
  useEffect(()=>{
    if (!config.m4NativeBenchmarkEnabled) return;
    void SecureStore.getItemAsync('heycity.m4.stage').then(last=>{
      if (last) setRealtimeBenchmarkExportStatus(status=>status ?? 'Previous M4 phase · '+last);
    }).catch(()=>{});
  },[]);
  const pingIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const activeSessionIdRef = useRef<string | null>(null);
  const mounted = useRef(true);
  const storedOwner = useRef<string | undefined>(undefined);
  const keepJourneyHistory = useRef(false);
  const [pinnedTarget, updatePinnedTarget] = useState<JourneyPin>();
  const pinRef = useRef<JourneyPin | undefined>(undefined);
  const explicitSelectionRef = useRef(new ExplicitStorySelection());
  const guideSync = useRef<{key:string; promise:Promise<void>} | undefined>(undefined);
  const syncGuide = useCallback((id:string, guest?:string) => {
    const key = JSON.stringify([id, guideId, guideLanguage]);
    if (guideSync.current?.key === key) return guideSync.current.promise;
    const promise = (guideSync.current?.promise.catch(() => undefined) ?? Promise.resolve()).then(() => {
      if (activeSessionIdRef.current === id) return updateDriveGuide(id, guideId, guideLanguage, guest);
    });
    guideSync.current = {key, promise};
    void promise.catch(() => { if (guideSync.current?.promise === promise) guideSync.current = undefined; });
    return promise;
  }, [guideId, guideLanguage]);
  const startingRef = useRef(false);
  const requestRevisionRef = useRef(0);
  const discoverySequence = useRef(0);
  const appliedDiscovery = useRef(0);
  const activeMomentIdRef = useRef<string | null>(null);
  const pendingFinish = useRef<PendingJourneyFinish | undefined>(undefined);
  const checkpoint = useCallback(() => {
    const owner = storedOwner.current;
    const id = activeSessionIdRef.current;
    if (!owner || !id) return Promise.resolve();
    return saveJourneyCheckpoint(SecureStore, {
      owner, sessionId: id, savedAt: Date.now(), finish: pendingFinish.current,
      dismissed: keepJourneyHistory.current ? [...dismissedTargets.current] : [],
      pin: keepJourneyHistory.current ? pinRef.current : undefined,
    });
  }, []);
  const setPinnedTarget = useCallback((next?: JourneyPin | ((previous?: JourneyPin) => JourneyPin | undefined)) => {
    pinRef.current = typeof next === 'function' ? next(pinRef.current) : next;
    updatePinnedTarget(pinRef.current);
    void checkpoint();
  }, [checkpoint]);
  const flushFinish = useCallback(async (id: string) => {
    const current = pendingFinish.current;
    if (!current || current.sessionId !== id) return;
    await finishDriveStory(id, current.reason, sessionGuestIdRef.current, current.momentId);
    if (pendingFinish.current === current) {
      pendingFinish.current = undefined;
      void checkpoint();
    }
  }, [checkpoint]);
  const dismissExplicitTarget = useCallback((inspectingId?: string) => {
    if (inspectingId && explicitSelectionRef.current.retryablePoiId === inspectingId) return;
    if (!activeMomentIdRef.current && !explicitSelectionRef.current.isPreparing) {
      explicitSelectionRef.current.cancel();
      setExplicitTarget(undefined);
    }
    dismissStoryNotice();
  }, [dismissStoryNotice]);
  const profileRef = useRef<Awaited<ReturnType<typeof getProfile>> | null>(null);
  const lastHeadingRef = useRef<number | null>(null);
  const storySoundRef = useRef<Audio.Sound | null>(null);
  const conversationSoundRef = useRef<Audio.Sound | null>(null);
  const benchmarkNoiseSoundRef = useRef<Audio.Sound | null>(null);
  const conversationPlaybackRef = useRef(new ConversationPlayback());
  const conversationTurnRevisionRef = useRef(0);
  const pendingResumeRef = useRef<ResumeDirective | null>(null);
  const voiceAttempt = useRef(0);
  const openingVoice = useRef(false);
  const voiceClosing = useRef(false);
  const requestingPermission = useRef(false);
  const pendingFallbackStop = useRef<(() => Promise<void>) | undefined>(undefined);
  const realtimeVoiceRef = useRef<RealtimeVoiceClientSession | null>(null);
  const realtimeBenchmarkRecorderRef = useRef<M4NativeBenchmarkRecorder | null>(null);
  const realtimeBenchmarkRepetitionRef = useRef<Record<string, number>>({});
  const guestId = identity.status === 'guest' ? identity.guestId : undefined;
  const ownerKey = identity.status === 'authenticated' ? identity.token : identity.status === 'guest' ? identity.guestId : 'loading';
  const ownerKeyRef = useRef(ownerKey);
  ownerKeyRef.current = ownerKey;
  const sessionOwnerRef = useRef<string | null>(null);
  useEffect(()=>{
    if (!sessionId || !config.standalonePilot || identity.status!=='authenticated' || sessionOwnerRef.current!==ownerKey) return;
    return bindTrial({id:sessionId,revision:0,hold:false,parkedUntil:0,
      busy:()=>!!activeMomentIdRef.current || explicitSelectionRef.current.isPreparing || activeSessionIdRef.current!==sessionId,
      invalidate:()=>{
        if(activeSessionIdRef.current!==sessionId) return;
        ++requestRevisionRef.current;
        const selection=explicitSelectionRef.current;
        if(!activeMomentIdRef.current && (selection.isPreparing || selection.retryablePoiId)){
          selection.cancel();
          setPlayback(undefined);
          setLocalPlaybackState('idle');
          setSessionError(null);
        }
        storyAvailabilityCache.current.replacePreparedAudio(undefined);
        refreshStoryAvailability(count=>count+1);
      }});
  },[sessionId,ownerKey,identity.status]);

  const sessionGuestIdRef = useRef<string | undefined>(undefined);

  const startSession = useCallback(async () => {
    if (!mounted.current || startingRef.current || activeSessionIdRef.current || identity.status === 'loading') return;
    startingRef.current = true;
    setSessionError(null);

    try {
      const configProblem = apiConfigurationProblem();
      if (configProblem) {
        setSessionError(configProblem);
        return;
      }

      const permission = await requestForegroundLocationPermission();
      if (permission !== 'granted') {
        setLocationSettingsRequired(permission === 'restricted');
        setSessionError(permission === 'restricted'
          ? 'Location access is disabled for Hey City. Open iPhone Settings and allow location access.'
          : 'Location permission is required for nearby stories. Please allow location access and try again.');
        return;
      }
      setLocationSettingsRequired(false);

      try {
        const initialLocation = await Promise.race([
          Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced }),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error('location_timeout')), 10_000)),
        ]);
        setDeviceLocation({
          latitude: initialLocation.coords.latitude,
          longitude: initialLocation.coords.longitude,
        });
      } catch {
        setSessionError('Hey City could not get your current location. Check Location Services and try again.');
        return;
      }

      const compatibility = await checkApiCompatibility();
      setApiCompatibilityStatus(compatibility.compatible ? 'compatible' : 'incompatible');
      setApiBuildSha(compatibility.buildSha || 'unknown');
      if (!compatibility.reachable) {
        setSessionError(`Hey City API is unreachable from this iPhone. API: ${config.apiBase}`);
        return;
      }

      const profile = shouldLoadProfile(identity)
        ? await getProfile()
        : null;
      if (profile) profileRef.current = profile;
      const owner = JSON.stringify([config.apiBase, profile?.id ?? guestId]);
      const keepHistory = profile?.historyEnabled === true;
      const saved = await readJourneyCheckpoint(SecureStore, owner, keepHistory)
        .catch(() => { console.warn('journey_checkpoint_read_failed'); return undefined; });
      if (!mounted.current || ownerKeyRef.current !== ownerKey) return;
      const { sessionId: id, mode, resumed } = await startDriveSession({
        resumeSessionId: saved?.sessionId,
        pendingFinish: saved?.finish,
        // Start conservatively until the server confirms walking from reliable fixes.
        mode: 'vehicle',
        autoMode: true,
        themeTags: themes,
        narrationStyle: style,
        lengthSec,
        leadTimeMin,
        voiceId: profile?.driveDiscovery.voiceId,
        guideId,
        language: guideLanguage,
        autoplay,
        guestId,
      });
      if (!mounted.current || ownerKeyRef.current !== ownerKey) {
        if (!resumed) void stopDriveSession(id, guestId).catch(() => console.warn('native_stale_session_stop_failed'));
        throw new Error(guideLanguage === 'ru' ? 'Аккаунт изменился. Запустите исследование ещё раз.' : 'Account changed. Please retry exploration.');
      }
      if (storedOwner.current !== owner) {
        dismissedTargets.current = new Set(saved?.dismissed);
        pinRef.current = saved?.pin;
      }
      storedOwner.current = owner;
      keepJourneyHistory.current = keepHistory;
      setDismissedPoiIds([...dismissedTargets.current]);
      updatePinnedTarget(pinRef.current);
      pendingFinish.current = undefined;
      sessionOwnerRef.current = ownerKey;
      sessionGuestIdRef.current = guestId;
      activeSessionIdRef.current = id;
      ++requestRevisionRef.current;
      setSessionId(id);
      setMovementMode(mode ?? 'vehicle');
      void checkpoint();
      console.info(JSON.stringify({ event: 'native_drive_journey', outcome: resumed ? 'resumed' : saved ? 'replaced' : 'started', mode: mode ?? 'vehicle' }));
      setPlayback(undefined);
      activeMomentIdRef.current = null;
      conversationTurnRevisionRef.current += 1;
      setConversationResult(null);
      setConversationMapActions([]);
      setNavigationHandoff(null);
      setDriveDiscoveryOn(true);
      setLocalPlaybackState('idle');
    } catch (e) {
      setSessionError((e as Error).message);
      console.warn('heycity_session_start_failed');
    } finally {
      startingRef.current = false;
    }
  }, [autoplay, checkpoint, guestId, guideId, guideLanguage, identity, leadTimeMin, lengthSec, ownerKey, style, themes]);

  const clearConversationPlayback = useCallback(async () => {
    pendingResumeRef.current = null;
    const conversationSound = conversationSoundRef.current;
    conversationSoundRef.current = null;
    if (conversationSound) await conversationSound.unloadAsync().catch(() => console.warn('native_audio_unload_failed'));
    await conversationPlaybackRef.current.clear().catch(() => console.warn('native_audio_unload_failed'));
    storySoundRef.current = null;
  }, []);

  const reportPlaybackError = useCallback((code: string) => {
    // Deliberately exclude raw exception messages, URLs, GPS and transcript text.
    console.warn(JSON.stringify({ event: 'native_story_error', code }));
    notifyStoryFailure(guideLanguage === 'ru'
      ? 'Не удалось воспроизвести рассказ. Попробуйте ещё раз или пропустите его.'
      : 'Story audio could not play. Try again or skip this story.');
  }, [guideLanguage, notifyStoryFailure]);

  const stopSession = useCallback(async (preserveJourney = false) => {
    const id = activeSessionIdRef.current;
    const ownerGuestId = sessionGuestIdRef.current;
    if (!id) return;
    activeSessionIdRef.current = null;
    pendingFinish.current = undefined;
    if (!preserveJourney) {
      storedOwner.current = undefined;
      pinRef.current = undefined;
      updatePinnedTarget(undefined);
      void saveJourneyCheckpoint(SecureStore);
      dismissedTargets.current.clear();
      setDismissedPoiIds([]);
    }
    storyAvailabilityCache.current.clear();
    dismissDiscoveryNotice();
    explicitSelectionRef.current.cancel();
    setExplicitTarget(undefined);
    dismissStoryNotice();
    ++requestRevisionRef.current;
    activeMomentIdRef.current = null;
    conversationTurnRevisionRef.current += 1;
    clearDrivePingInterval(pingIntervalRef);
    setSessionId(null);
    setDriveDiscoveryOn(false);
    setLastResult(null);
    setPlayingName(null);
    setPlayback(undefined);
    setMovementMode(undefined);
    setLocalPlaybackState('idle');
    const voice = realtimeVoiceRef.current;
    realtimeVoiceRef.current = null;
    if (voice) await voice.dispose().catch(() => reportPlaybackError('voice_dispose_failed'));
    await clearConversationPlayback().catch(() => reportPlaybackError('audio_unload_failed'));
    if (!preserveJourney) await stopDriveSession(id, ownerGuestId).catch(() => console.warn('native_session_stop_failed'));
  }, [clearConversationPlayback, dismissDiscoveryNotice, dismissStoryNotice, reportPlaybackError]);

  useEffect(() => {
    // Auth changes must never reuse a session owned by the previous guest/account.
    if (activeSessionIdRef.current && sessionOwnerRef.current !== ownerKey) void stopSession();
  }, [ownerKey, stopSession]);

  const suppressAutomaticTarget = useCallback((poiId: string) => {
    const dismissed = dismissedTargets.current;
    if (dismissed.has(poiId)) return;
    dismissed.add(poiId);
    setDismissedPoiIds([...dismissed]);
    void checkpoint();
  }, [checkpoint]);

  const loadStoryPlayback = useCallback(async (story: StoryPlaybackIdentity, audioUrl?: string, tellStartedAt?: number) => {
    if (activeSessionIdRef.current !== story.sessionId || activeMomentIdRef.current === story.momentId) return;
    activeMomentIdRef.current = story.momentId;
    setPlayback(story);
    setLocalPlaybackState(audioUrl ? 'loading' : 'text_only');
    setAudioProgress(undefined);
    setPlayingName(story.target.name);
    const loadStarted = Date.now();
    const reported = new Set<string>();
    const report = async (status: 'playing' | 'paused' | 'failed', failure?: string) => {
      if (reported.has(status)) return;
      reported.add(status);
      await reportNarrativePlayback(story.sessionId, story.momentId, status, config.buildSha, Date.now() - loadStarted, guestId, failure, tellStartedAt === undefined ? undefined : Date.now() - tellStartedAt)
        .catch(() => console.warn('native_narrative_telemetry_unavailable'));
    };
    const fail = (code: string) => {
      if (activeSessionIdRef.current !== story.sessionId || activeMomentIdRef.current !== story.momentId) return;
      console.warn(JSON.stringify({ event: 'native_narrative_stage', stage: 'playback', failure: code, sessionId: story.sessionId, momentId: story.momentId, clientSha: config.buildSha }));
      if (code === 'audio_missing') {
        notifyStoryFailure(guideLanguage === 'ru'
          ? 'Текст рассказа доступен. Аудио недоступно.'
          : 'The story text is available. Audio is unavailable.');
      } else reportPlaybackError(code);
      void report('failed', code);
      const level = explicitSelectionRef.current.holdsAutomaticNarration ? checkingLevel.current : 'short';
      storyAvailabilityCache.current.record(story.poiId, level, code === 'audio_missing' ? 'text_only' : 'temporary_failure', 120_000);
      refreshStoryAvailability(count => count + 1);
      if (explicitSelectionRef.current.holdsAutomaticNarration) {
        explicitSelectionRef.current.retryAfterAudioFailure();
        if (code === 'audio_missing') return; // Explicit text-only story retains transcript controls.
        explicitSelectionRef.current.releaseFailedOwnership();
        setExplicitTarget(current => current?.id === story.poiId ? undefined : current);
      }
      if (code !== 'audio_missing') {
        storyAvailabilityCache.current.suppressForEncounter(story.poiId);
        setPlayback(undefined);
        setPlayingName(null);
        setLocalPlaybackState('idle');
        setAudioProgress(undefined);
      }
      activeMomentIdRef.current = null;
      pendingFinish.current = { sessionId: story.sessionId, momentId: story.momentId, reason: 'skipped' };
      void checkpoint();
      void flushFinish(story.sessionId)
        .catch(() => console.warn('failed_story_release_failed'));
    };
    let resolvedUrl: string | undefined;
    try { resolvedUrl = audioUrl ? resolveVoiceSampleUrl(audioUrl, config.apiBase) : undefined; }
    catch { setLocalPlaybackState('error'); fail('audio_url_invalid'); return; }
    await conversationPlaybackRef.current.loadStory(story, resolvedUrl, {
      create: async (url, listener) => {
        await Audio.setAudioModeAsync({ playsInSilentModeIOS: true });
        const { sound } = await Audio.Sound.createAsync({ uri: url }, { shouldPlay: false }, listener);
        return sound;
      },
      onState: (state, current, progress) => {
        if (activeSessionIdRef.current !== story.sessionId || activeMomentIdRef.current !== story.momentId) return;
        if (state === 'playing' && !reported.has('playing')) {
          storyAvailabilityCache.current.clearOutcome(story.poiId, explicitSelectionRef.current.holdsAutomaticNarration ? checkingLevel.current : 'short');
          refreshStoryAvailability(count => count + 1);
        }
        if (state === 'playing' || state === 'paused') void report(state);
        setPlayback(current);
        setLocalPlaybackState(state);
        setAudioProgress(progress);
      },
      onEnded: (ended) => {
        if (activeSessionIdRef.current !== ended.sessionId || activeMomentIdRef.current !== ended.momentId) return;
        activeMomentIdRef.current = null;
        suppressAutomaticTarget(ended.poiId);
        explicitSelectionRef.current.markEnded();
        setExplicitTarget(current => current?.id === ended.poiId ? undefined : current);
        pendingFinish.current = { sessionId: ended.sessionId, momentId: ended.momentId, reason: 'ended' };
        void checkpoint();
        void flushFinish(ended.sessionId)
          .catch(() => console.warn('completion_report_failed'));
      },
      onError: fail,
    });
  }, [checkpoint, flushFinish, guestId, guideLanguage, notifyStoryFailure, reportPlaybackError, suppressAutomaticTarget]);

  const tellPlaceNow = useCallback(async (place: { id: string; title: string; coordinate: { latitude: number; longitude: number } }, level: 'short' | 'long' = 'short') => {
    const id = activeSessionIdRef.current;
    if (!id || storyAvailabilityCache.current.state(place.id, level) === 'unavailable') return;
    const choice = { sessionId: id, poiId: place.id, name: place.title,
      latitude: place.coordinate.latitude, longitude: place.coordinate.longitude,
      level, language: guideLanguage, guideId };
    const tellStartedAt = Date.now();
    await explicitSelectionRef.current.select(choice, {
      preparing: selected => {
        checkingLevel.current = selected.level;
        dismissStoryNotice();
        setExplicitTarget(place);
        ++requestRevisionRef.current;
        ++conversationTurnRevisionRef.current;
        activeMomentIdRef.current = null;
        setSessionError(null);
        setSelectionAvailability(null);
        setPlayback({ sessionId: id, momentId: '', poiId: selected.poiId, guideId,
          target: { id: selected.poiId, name: selected.name, latitude: selected.latitude, longitude: selected.longitude } });
        setLocalPlaybackState('preparing');
        setAudioProgress(undefined);
      },
      stopPlayback: async () => {
        // Invalidate both original-story and conversation callbacks before loading a selection.
        const voice = realtimeVoiceRef.current;
        realtimeVoiceRef.current = null;
        const clearing = clearConversationPlayback();
        if (voice) await voice.dispose();
        await clearing;
      },
      request: async (selected, clientRequestId, signal) => {
        await syncGuide(id, guestId);
        if (signal.aborted) throw new Error('Story selection cancelled');
        return selectDriveStory({ sessionId: id, poiId: selected.poiId, level: selected.level, language: selected.language, guideId: selected.guideId, clientRequestId, guestId, signal });
      },
      selected: async (selected, result) => {
        if (activeSessionIdRef.current !== id) return;
        if (!result.momentId || result.poiId !== selected.poiId) throw new Error('Invalid selection response');
        if (selected.level === 'short') {
          storyAvailabilityCache.current.resetContinuation(selected.poiId);
          if (!result.audioUrl) storyAvailabilityCache.current.record(selected.poiId, 'short', 'text_only');
        }
        if (selected.level === 'long' && !result.audioUrl) storyAvailabilityCache.current.record(selected.poiId, 'long', 'text_only');
        refreshStoryAvailability(count => count + 1);
        setSelectionAvailability({ poiId: result.poiId, availability: result.availability });
        await loadStoryPlayback({ sessionId: id, momentId: result.momentId, poiId: result.poiId,
          guideId: fromBackendGuideId(result.guideId), target: { id: result.poiId, name: result.name,
            latitude: selected.latitude, longitude: selected.longitude }, transcript: result.transcriptText, storyDiscoveries: result.storyDiscoveries }, result.audioUrl, tellStartedAt);
      },
      newRequestForError: error => error instanceof ApiRequestError && error.allowNewStoryAttempt,
      failed: (choice, error, stage) => {
        if (activeSessionIdRef.current !== id) return;
        // No audio exists for an evidence/generation rejection. Clear the preparation owner
        // instead of rendering a second, misleading playback error/loading transcript.
        activeMomentIdRef.current = null;
        setPlayback(undefined);
        setPlayingName(null);
        setAudioProgress(undefined);
        const definitiveEvidence = error instanceof ApiRequestError && error.status === 422 &&
          Boolean(error.evidenceTtlMs && error.storyEvidenceRevision);
        const failure = selectionFailurePresentation(stage, definitiveEvidence ? 422 : undefined);
        setLocalPlaybackState(failure.playbackState);
        // Failure belongs to the request, independent of the presentation at tap time.
        if (choice.level === 'short') storyAvailabilityCache.current.suppressForEncounter(choice.poiId);
        setExplicitTarget(current => current?.id === choice.poiId ? undefined : current);
        if (!definitiveEvidence) {
          storyAvailabilityCache.current.record(choice.poiId, choice.level, 'temporary_failure', 120_000);
          refreshStoryAvailability(count => count + 1);
        }
        if (failure.kind === 'evidence' && error instanceof ApiRequestError &&
            error.evidenceTtlMs && error.storyEvidenceRevision) {
          const cache = storyAvailabilityCache.current;
          cache.observeRevision(error.storyEvidenceRevision);
          cache.record(choice.poiId, choice.level, 'unavailable', error.evidenceTtlMs);
          refreshStoryAvailability(count => count + 1);
        }
        // Endpoint errors are intentionally not logged; they can contain provider payloads.
        if (failure.kind === 'playback') {
          reportPlaybackError('audio_unload_failed');
          return;
        }
        notifyStoryFailure(failure.kind === 'evidence'
          ? (guideLanguage === 'ru' ? 'Недостаточно проверенной информации об этом объекте.' : 'Not enough verified information about this place.')
          : (guideLanguage === 'ru' ? 'Рассказ временно недоступен. Попробуйте ещё раз.' : 'Story is temporarily unavailable. Try again.'));
      },
    });
  }, [clearConversationPlayback, guestId, guideId, guideLanguage, loadStoryPlayback, reportPlaybackError, syncGuide, dismissStoryNotice, notifyStoryFailure]);

  useEffect(() => {
    if (!shouldLoadProfile(identity)) {
      profileRef.current = null;
      setThemes(guestProfileDefaults.themeTags);
      setStyle(guestProfileDefaults.narrationStyle);
      setAutoplay(guestProfileDefaults.autoplay);
      return;
    }

    getProfile().then((p) => {
      profileRef.current = p;
      setThemes(p.driveDiscovery.themeTags.length ? p.driveDiscovery.themeTags : ['mixed']);
      setStyle(p.driveDiscovery.narrationStyle);
      setLengthSec(p.driveDiscovery.lengthSec);
      setLeadTimeMin(p.driveDiscovery.leadTimeMin);
      setAutoplay(p.driveDiscovery.autoplay);
    });
  }, [identity]);

  const openLocationSettings = useCallback(async () => {
    await Linking.openSettings();
  }, []);

  useEffect(() => {
    if (!locationSettingsRequired || sessionId) return;
    const subscription = AppState.addEventListener('change', state => {
      if (state !== 'active') return;
      void Location.getForegroundPermissionsAsync().then(permission => {
        if (mounted.current && permission.status === 'granted') {
          setLocationSettingsRequired(false);
          setSessionError(null);
          void startSession();
        }
      });
    });
    return () => subscription.remove();
  }, [locationSettingsRequired, sessionId, startSession]);

  useEffect(() => {
    if (!sessionId) return;
    let disposed = false;
    let inFlight = false;
    const runPing = async () => {
      if (inFlight || disposed || !canPollJourney(AppState.currentState, activeSessionIdRef.current, sessionId)) return;
      inFlight = true;
      const revision = requestRevisionRef.current;
      const sequence = ++discoverySequence.current;
      try {
        const loc = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced });
        if (disposed || activeSessionIdRef.current !== sessionId) return;
        setDeviceLocation({ latitude: loc.coords.latitude, longitude: loc.coords.longitude });
        const heading = typeof loc.coords.heading === 'number' && loc.coords.heading >= 0 ? loc.coords.heading : null;
        const speedKmh = gpsSpeedKmh(loc.coords.speed);
        setLastMotion({ latitude: loc.coords.latitude, longitude: loc.coords.longitude, speedKmh, heading, timestampMs: loc.timestamp, accuracyMeters: loc.coords.accuracy ?? undefined });
        const accuracy = typeof loc.coords.accuracy === 'number' && loc.coords.accuracy > 0 ? loc.coords.accuracy : undefined;
        updateTrialMotion(sessionId,speedKmh,loc.timestamp,accuracy);
        await syncGuide(sessionId, guestId);
        if (disposed || activeSessionIdRef.current !== sessionId) return;
        const dismissed = dismissedTargets.current;
        const availability = storyAvailabilityCache.current;
        const exclusions = [...new Set([...dismissed, ...availability.unavailableIds()])].slice(-128);
        await flushFinish(sessionId);
        if (disposed || !canPollJourney(AppState.currentState, activeSessionIdRef.current, sessionId)) return;
        if (sequence <= appliedDiscovery.current) return;
        const result = await pingDriveSession(sessionId, loc.coords.latitude, loc.coords.longitude,
          heading, speedKmh, loc.timestamp, accuracy, false, guestId, muted || !!activeMomentIdRef.current || explicitSelectionRef.current.holdsAutomaticNarration, exclusions);
        if (disposed || activeSessionIdRef.current !== sessionId) return;
        const newerDiscovery = sequence > appliedDiscovery.current;
        if (newerDiscovery) {
          appliedDiscovery.current = sequence;
          const ahead = result.aheadDiscovery;
          if (ahead && !ahead.providerRefresh.loading && !ahead.providerRefresh.errorCode)
            availability.observeCandidates([...(ahead.nearbyCandidates ?? []), ...ahead.topCandidates].map(p => p.providerId));
          dismissDiscoveryNotice();
        }
        if (newerDiscovery && revision === requestRevisionRef.current) {
          const changed = availability.observeRevision(result.storyEvidenceRevision);
          const hint = result.storyEvidenceHint;
          if (hint?.status === 'unavailable' && availability.state(hint.poiId) !== 'text_only')
            availability.record(hint.poiId, 'short', 'unavailable', hint.ttlMs);
          const preparedChanged = availability.replacePreparedAudio(result.preparedAudio);
          if (changed || hint || preparedChanged) refreshStoryAvailability(count => count + 1);
        }
        if (newerDiscovery && result.mode) setMovementMode(result.mode);
        if (result.nextAction === 'PLAY' && result.poi && result.momentId &&
            (!newerDiscovery || AppState.currentState !== 'active' || revision !== requestRevisionRef.current || explicitSelectionRef.current.holdsAutomaticNarration ||
              activeMomentIdRef.current || dismissed.has(result.poi.place_id) || availability.unavailableIds().includes(result.poi.place_id))) {
          if (activeMomentIdRef.current !== result.momentId)
            void finishDriveStory(sessionId, 'skipped', guestId, result.momentId).catch(() => console.warn('dismissed_story_release_failed'));
          if (newerDiscovery) setLastResult(current => ({ ...(current ?? { nextAction: 'NONE' as const }), aheadDiscovery: result.aheadDiscovery ?? current?.aheadDiscovery }));
          return;
        }
        if (!newerDiscovery) return;
        // Discovery can advance while the current audio identity remains intact.
        if (revision !== requestRevisionRef.current) {
          if (result.aheadDiscovery) setLastResult(current => ({
            ...(current ?? { nextAction: 'NONE' as const }), aheadDiscovery: result.aheadDiscovery,
          }));
          return;
        }
        setLastResult(current => ({ ...result, aheadDiscovery: result.aheadDiscovery ?? current?.aheadDiscovery }));
        if (!muted && !activeMomentIdRef.current && !explicitSelectionRef.current.holdsAutomaticNarration && revision === requestRevisionRef.current && result.nextAction === 'PLAY' && result.poi && result.momentId) {
          void loadStoryPlayback({ sessionId, momentId: result.momentId, poiId: result.poi.place_id,
            guideId: fromBackendGuideId(result.narrativePlan?.guideId),
            target: { id: result.poi.place_id, name: result.poi.name,
              latitude: result.poi.geometry.location.lat, longitude: result.poi.geometry.location.lng },
            transcript: result.transcriptText ?? result.textPreview, storyDiscoveries: result.storyDiscoveries }, result.audioUrl);
        }
      } catch (error) {
        if (!disposed && activeSessionIdRef.current === sessionId && sequence > appliedDiscovery.current) {
          if (error instanceof ApiRequestError && error.status === 404) {
            await checkpoint();
            await stopSession(true);
            return;
          }
          console.warn(JSON.stringify({ event: 'native_discovery_ping_failed' }));
          notifyDiscoveryFailure();
        }
      } finally { inFlight = false; }
    };
    void runPing();
    pingIntervalRef.current = setInterval(runPing, config.pingIntervalSec * 1000);
    const lifecycle = AppState.addEventListener('change', state => {
      console.info(JSON.stringify({ event: 'native_drive_app_state', state, hasStory: Boolean(activeMomentIdRef.current) }));
      if (state === 'active') void runPing();
      else {
        if (state === 'background' || !requestingPermission.current) ++voiceAttempt.current;
        void checkpoint();
        const voice = realtimeVoiceRef.current;
        realtimeVoiceRef.current = null;
        if (voice) void voice.dispose().catch(() => console.warn('native_voice_dispose_failed'));
      }
    });
    return () => { disposed = true; lifecycle.remove(); clearDrivePingInterval(pingIntervalRef); };
  }, [checkpoint, guestId, dismissDiscoveryNotice, notifyDiscoveryFailure, flushFinish, guideLanguage, loadStoryPlayback, muted, sessionId, stopSession, syncGuide]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      activeSessionIdRef.current = null;
      explicitSelectionRef.current.cancel();
      ++requestRevisionRef.current;
      activeMomentIdRef.current = null;
      clearDrivePingInterval(pingIntervalRef);
      void realtimeVoiceRef.current?.dispose().catch(() => console.warn('native_voice_dispose_failed'));
      realtimeVoiceRef.current = null;
      void benchmarkNoiseSoundRef.current?.unloadAsync().catch(() => console.warn('native_noise_unload_failed'));
      benchmarkNoiseSoundRef.current = null;
      void clearConversationPlayback();
    };
  }, [clearConversationPlayback]);

  const toggleTheme = (theme: string) => {
    setThemes((prev) =>
      prev.includes(theme) ? prev.filter((item) => item !== theme) : [...prev, theme]
    );
  };

  const finishStory = async (reason: StoryFinishReason) => {
    const id = activeSessionIdRef.current;
    const momentId = activeMomentIdRef.current;
    if (reason === 'paused') { await conversationPlaybackRef.current.pause(); return; }
    const poiId = playback?.poiId ?? explicitTarget?.id;
    if (poiId) suppressAutomaticTarget(poiId);
    explicitSelectionRef.current.cancel();
    setExplicitTarget(undefined);
    dismissStoryNotice();
    if (!id) return;
    if (!momentId) {
      ++requestRevisionRef.current;
      setPlayback(undefined);
      setLocalPlaybackState('idle');
      return;
    }
    // Closing/skipping a story is not proof that it was heard to completion.
    activeMomentIdRef.current = null;
    ++voiceAttempt.current;
    const voice=realtimeVoiceRef.current;
    realtimeVoiceRef.current=null;
    if (voice) await voice.dispose().catch(()=>undefined);
    if (activeMomentIdRef.current || activeSessionIdRef.current!==id) return;
    ++requestRevisionRef.current;
    const revision = requestRevisionRef.current;
    await conversationPlaybackRef.current.clear().catch(() => console.warn('audio_unload_failed'));
    if (revision !== requestRevisionRef.current || activeSessionIdRef.current !== id) return;
    setLocalPlaybackState('idle');
    setPlayback(undefined);
    setPlayingName(null);
    pendingFinish.current = { sessionId: id, momentId, reason: 'skipped' };
    void checkpoint();
    await flushFinish(id).catch(() => console.warn('skip_report_failed'));
  };

  const stopTracking = (poiId: string) => {
    suppressAutomaticTarget(poiId);
    if (explicitTarget?.id === poiId || playback?.poiId === poiId) void finishStory('skipped');
    dismissStoryNotice();
  };

  const pausePlayback = () => { void conversationPlaybackRef.current.pause(); };
  const resumePlayback = () => {
    if (openingVoice.current || voiceClosing.current) return;
    const voice=realtimeVoiceRef.current;
    if (voice && voice.getState()!=='closed') { void closeRealtimeVoiceSession(); return; }
    if (conversationPlaybackRef.current.getSuspended()) { void resumeConversation(); return; }
    void conversationPlaybackRef.current.resume();
  };

  const applyResumeDirective = useCallback(async (directive: ResumeDirective): Promise<void> => {
    if (directive.action === 'resume_existing') {
      if (!sessionId || activeSessionIdRef.current !== sessionId || activeMomentIdRef.current !== directive.momentId) return;
      const confirmed = await resumeConversationRequest(sessionId, directive.momentId, guestId).catch(() => null);
      if (activeSessionIdRef.current !== sessionId || activeMomentIdRef.current !== directive.momentId || confirmed?.resume?.action !== 'resume_existing' || confirmed.resume.momentId !== directive.momentId) return;
      await conversationPlaybackRef.current.resumeOriginal(confirmed.resume.momentId);
      return;
    }
    if (directive.action === 'abandon_previous') {
      // Do not call the legacy finish endpoint: a partial story is not completed.
      activeMomentIdRef.current = null;
      setPlayingName(null);
      setPlayback(undefined);
      setLocalPlaybackState('idle');
      await conversationPlaybackRef.current.clear().catch(() => console.warn('native_audio_unload_failed'));
      storySoundRef.current = null;
    }
  }, [guestId, sessionId]);

  /** Public transport boundary for a future voice input layer; M3 adds no input UI. */
  const beginConversation = useCallback(async (onLocalPause?: () => void): Promise<boolean> => {
    const currentSessionId = sessionId;
    const momentId = activeMomentIdRef.current;
    if (!currentSessionId || !momentId) return false;
    const revision = ++conversationTurnRevisionRef.current;
    setLocalPlaybackState('paused');
    const suspended = await conversationPlaybackRef.current.pauseForConversation();
    if (!suspended || currentSessionId !== activeSessionIdRef.current || revision !== conversationTurnRevisionRef.current) return false;
    onLocalPause?.();
    try {
      const confirmation=await interruptConversation(currentSessionId, {
        momentId,
        listenedSeconds: Math.floor(suspended.positionMillis / 1000),
      }, guestId);
      if (!confirmation.ok || confirmation.momentId!==momentId) return false;
    } catch {
      if (currentSessionId===activeSessionIdRef.current && momentId===activeMomentIdRef.current &&
          revision===conversationTurnRevisionRef.current && AppState.currentState==='active') {
        await conversationPlaybackRef.current.resumeOriginal(momentId);
      }
      return false;
    }
    return currentSessionId === activeSessionIdRef.current && activeMomentIdRef.current===momentId && revision === conversationTurnRevisionRef.current;
  }, [guestId, sessionId]);

  const playConversationResponse = useCallback(async (audioUrl: string, directive: ResumeDirective) => {
    const responseRevision = conversationTurnRevisionRef.current;
    const responseSessionId = activeSessionIdRef.current;
    const isCurrent = () => responseRevision === conversationTurnRevisionRef.current && responseSessionId === activeSessionIdRef.current;
    pendingResumeRef.current = directive;
    const oldSound = conversationSoundRef.current;
    conversationSoundRef.current = null;
    if (oldSound) await oldSound.unloadAsync().catch(() => console.warn('native_audio_unload_failed'));
    try {
      const { sound } = await Audio.Sound.createAsync({ uri: audioUrl }, { shouldPlay: true }, (status) => {
        if (isCurrent() && status.isLoaded && status.didJustFinish) {
          const resume = pendingResumeRef.current;
          pendingResumeRef.current = null;
          if (resume) void applyResumeDirective(resume);
        }
      });
      if (!isCurrent()) { await sound.unloadAsync(); return; }
      conversationSoundRef.current = sound;
    } catch (error) {
      if (!isCurrent()) return;
      reportPlaybackError('conversation_audio_failed');
      const resume = pendingResumeRef.current;
      pendingResumeRef.current = null;
      if (resume) await applyResumeDirective(resume);
    }
  }, [applyResumeDirective]);

  const sendConversationTurn = useCallback(async (text: string): Promise<ConversationTurnResult | null> => {
    const currentSessionId = sessionId;
    if (!currentSessionId || !text.trim()) return null;
    const revision = ++conversationTurnRevisionRef.current;
    const clientTurnId = `m3-${Date.now()}-${revision}`;
    const result = await sendConversationTurnRequest(currentSessionId, { text: text.trim(), clientTurnId }, guestId);
    if (!isCurrentConversationTurn(currentSessionId, revision, activeSessionIdRef.current, conversationTurnRevisionRef.current)) return null;
    setConversationResult(result);
    setConversationMapActions(result.mapActions ?? []);
    setNavigationHandoff(result.navigationAction ?? null);
    if (result.audioUrl) void playConversationResponse(result.audioUrl, result.resume);
    else void applyResumeDirective(result.resume);
    return result;
  }, [applyResumeDirective, guestId, playConversationResponse, sessionId]);

  const resumeConversation = useCallback(async () => {
    const momentId = conversationPlaybackRef.current.getSuspended()?.momentId;
    if (!momentId) return;
    await applyResumeDirective({ action: 'resume_existing', momentId });
  }, [applyResumeDirective]);

  const cancelConversation = useCallback(async () => {
    if (!sessionId) return;
    conversationTurnRevisionRef.current += 1;
    await cancelConversationRequest(sessionId, undefined, guestId);
    setConversationResult(null);
    setConversationMapActions([]);
    setNavigationHandoff(null);
  }, [guestId, sessionId]);

  const prepareRealtimeVoice = useCallback(async (): Promise<boolean> => {
    if (requestingPermission.current) return false;
    const attempt = ++voiceAttempt.current;
    // Persist only build and lifecycle phase so a native crash cannot erase the last boundary.
    const mark = async (phase:string) => {
      if (!config.m4NativeBenchmarkEnabled) return;
      await SecureStore.setItemAsync('heycity.m4.stage',JSON.stringify({build:config.buildSha,phase,at:Date.now()})).catch(()=>{});
    };
    const selectedMoment=activeMomentIdRef.current;
    const activationAllowed = () => selectedMoment===activeMomentIdRef.current && mounted.current && attempt === voiceAttempt.current && Boolean(sessionId) && activeSessionIdRef.current === sessionId &&
      canActivateInteractiveVoice({ benchmark: config.m4NativeBenchmarkEnabled,
        foreground: AppState.currentState === 'active', mode: movementModeRef.current, authenticated: identity.status === 'authenticated' });
    if (!sessionId || !activationAllowed()) return false;
    const compatibility = await checkApiCompatibility();
    if (!activationAllowed()) return false;
    setApiCompatibilityStatus(compatibility.compatible ? 'compatible' : 'incompatible');
    if (realtimeBenchmarkProvider==='gpt_live' && !compatibility.capabilities.includes('m4_gpt_live_pilot')) {
      setSessionError('GPT-Live pilot is disabled on this server.');
      return false;
    }
    if (config.standalonePilot && compatibility.buildSha !== config.buildSha) {
      setSessionError('M4 requires the matching staging build.');
      return false;
    }
    if (!compatibility.compatible) {
      setSessionError(compatibility.reachable
        ? `Connected backend is not compatible with M4 realtime voice. API: ${config.apiBase}`
        : `Hey City API is unreachable from this iPhone. API: ${config.apiBase}`);
      return false;
    }
    if (!realtimeVoiceRef.current) {
      try {
        // react-native-webrtc is intentionally loaded only on explicit activation.
        // Expo Go lacks this module; the caught error points users to a dev/native build.
        if (config.m4NativeBenchmarkEnabled && !realtimeBenchmarkProvider) {
          setSessionError('Select a voice provider in the M4 benchmark control before Talk.');
          return false;
        }
        await mark('microphone_permission');
        if (!activationAllowed()) return false;
        requestingPermission.current = true;
        const permission = await Audio.requestPermissionsAsync().finally(()=>{ requestingPermission.current = false; });
        if (!permission.granted || !activationAllowed()) {
          if (!permission.granted) setRealtimeVoiceState('permission_error');
          await mark('permission_or_focus_denied');
          return false;
        }
        await mark('transport_loading');
        const [{ RealtimeVoiceClientSession }, { createNativeRealtimeVoiceTransport }] = await Promise.all([
          import('./realtimeVoice'),
          import('./realtimeVoiceTransportFactory'),
        ]);
        const benchmarkProvider = config.m4NativeBenchmarkEnabled
          ? realtimeBenchmarkProvider ?? undefined
          : undefined;
        if (!activationAllowed()) return false;
        const transport = await createNativeRealtimeVoiceTransport(benchmarkProvider);
        if (!activationAllowed()) return false;
        if (benchmarkProvider) {
          const [benchmark, nativeBenchmark] = await Promise.all([
            import('./realtimeVoiceBenchmark'),
            import('./realtimeVoiceBenchmarkNative'),
          ]);
          realtimeBenchmarkRecorderRef.current ??= new benchmark.M4NativeBenchmarkRecorder(
            await nativeBenchmark.createNativeBenchmarkEnvironment(),
          );
          const repetitionKey = `${benchmarkProvider}:${realtimeBenchmarkScenario}:${guideId}:${guideLanguage}`;
          const repetition = (realtimeBenchmarkRepetitionRef.current[repetitionKey] ?? 0) + 1;
          realtimeBenchmarkRepetitionRef.current[repetitionKey] = repetition;
          realtimeBenchmarkRecorderRef.current.beginTrial({
            scenario: realtimeBenchmarkScenario,
            repetition,
            provider: benchmarkProvider,
            guide: guideId,
            language: guideLanguage,
          });
          setRealtimeBenchmarkExportStatus(`${benchmarkProvider} ${realtimeBenchmarkScenario} run ${repetition} recording`);
        }
        if (!activationAllowed()) return false;
        realtimeVoiceRef.current = new RealtimeVoiceClientSession({
          sessionId,
          transport,
          ...(benchmarkProvider ? { benchmarkProvider } : {}),
          interruptInitialStory: async onPause => {
            await mark('pause_original');
            if (activeSessionIdRef.current !== sessionId || AppState.currentState !== 'active' ||
                movementModeRef.current !== 'walking') return false;
            const interrupted = await beginConversation(onPause);
            if (interrupted) await mark('native_capture');
            return interrupted;
          },
          connect: request => connectRealtimeVoice(sessionId, request),
          submitTurn: realtimeTurn => submitRealtimeVoiceTurn(sessionId, realtimeTurn),
          bargeIn: () => bargeInRealtimeVoice(sessionId),
          closeRemote: receipt => {
            if (receipt) realtimeBenchmarkRecorderRef.current?.recordLiveReceipt(receipt);
            return closeRealtimeVoice(sessionId,undefined,receipt);
          },
          reportUsage: report => reportRealtimeVoiceUsage(sessionId, report),
          requestFallback: input => requestRealtimeVoiceFallback(sessionId, input),
          onGroundedResult: result => {
            setConversationResult(result);
            setConversationMapActions(result.mapActions ?? []);
            setNavigationHandoff(result.navigationAction ?? null);
          },
          onAnswerComplete: async result => {
            if (mounted.current && AppState.currentState==='active' && activeSessionIdRef.current===sessionId) {
              await Audio.setAudioModeAsync({allowsRecordingIOS:false,playsInSilentModeIOS:true}).catch(()=>{});
              await applyResumeDirective(result.resume);
            }
          },
          playFallbackAudio: async (audioUrl,onPlaying) => {
            const revision = voiceAttempt.current;
            await pendingFallbackStop.current?.();
            if (revision!==voiceAttempt.current) throw Error('superseded');
            let failed=false, started=false;
            let finish!: () => void;
            const done = new Promise<void>(resolve=>{finish=resolve;});
            let sound:Audio.Sound | undefined;
            const stop = async () => {
              if (pendingFallbackStop.current === stop) pendingFallbackStop.current = undefined;
              const old = sound;
              sound = undefined;
              if (old) await old.unloadAsync().catch(()=>{});
              finish();
            };
            pendingFallbackStop.current = stop;
            try {
              const loaded = await Audio.Sound.createAsync({uri:resolveVoiceSampleUrl(audioUrl,config.apiBase)},{shouldPlay:false},status=>{
                if (status.isLoaded && status.isPlaying && !started && pendingFallbackStop.current===stop) {
                  started=true;
                  onPlaying?.();
                }
                if (!status.isLoaded && status.error) { failed=true; finish(); }
                if (status.isLoaded && didFinish(status)) finish();
              });
              sound = loaded.sound;
              if (pendingFallbackStop.current !== stop || AppState.currentState !== 'active' ||
                  revision!==voiceAttempt.current || activeSessionIdRef.current!==sessionId ||
                  conversationPlaybackRef.current.getSuspended()?.momentId!==activeMomentIdRef.current) throw Error('superseded');
              await sound.playAsync();
              await done;
              if (failed || !started) throw Error('playback_failed');
            } finally { await stop(); }
          },
          stopFallbackAudio: async () => { await pendingFallbackStop.current?.(); },
          onStateChange: state => {
            if (mounted.current && activeSessionIdRef.current === sessionId) setRealtimeVoiceState(state);
            void mark(state);
          },
          onClosed: async () => {
            if (mounted.current && AppState.currentState === 'active' && activeSessionIdRef.current === sessionId) {
              await Audio.setAudioModeAsync({allowsRecordingIOS:false,playsInSilentModeIOS:true}).catch(()=>{});
              await resumeConversation();
            }
          },
          ...(benchmarkProvider ? {
            onBenchmarkEvent: event => realtimeBenchmarkRecorderRef.current?.record(event),
          } : {}),
          inactivityTimeoutMs: benchmarkProvider==='gpt_live' ? liveTiming.idleMs : 45_000,
          maximumMs: benchmarkProvider==='gpt_live' ? liveTiming.maxMs : undefined,
        });
      } catch {
        setRealtimeVoiceState('error');
        setSessionError('Realtime voice requires a development/native build; Expo Go is not supported.');
        return false;
      }
    }
    if (config.m4NativeBenchmarkEnabled && realtimeBenchmarkProvider) {
      const recorder = realtimeBenchmarkRecorderRef.current;
      if (recorder && !recorder.hasActiveTrial()) {
        const repetitionKey = `${realtimeBenchmarkProvider}:${realtimeBenchmarkScenario}:${guideId}:${guideLanguage}`;
        const repetition = (realtimeBenchmarkRepetitionRef.current[repetitionKey] ?? 0) + 1;
        realtimeBenchmarkRepetitionRef.current[repetitionKey] = repetition;
        recorder.beginTrial({
          scenario: realtimeBenchmarkScenario,
          repetition,
          provider: realtimeBenchmarkProvider,
          guide: guideId,
          language: guideLanguage,
        });
        setRealtimeBenchmarkExportStatus(`${realtimeBenchmarkProvider} ${realtimeBenchmarkScenario} run ${repetition} recording`);
      }
    }
    const voice = realtimeVoiceRef.current;
    if (!voice || !activationAllowed()) return false;
    await mark('activation');
    if (!activationAllowed() || voice !== realtimeVoiceRef.current) return false;
    const activated = await voice.activate();
    if (!activated && config.m4NativeBenchmarkEnabled) {
      realtimeBenchmarkRecorderRef.current?.finishTrial({ notes: 'activation_failed_fail_closed' });
      setRealtimeBenchmarkExportStatus('Activation failed; closed attempt recorded');
    }
    return activated;
  }, [applyResumeDirective, beginConversation, guideId, guideLanguage, identity.status, realtimeBenchmarkProvider, realtimeBenchmarkScenario, resumeConversation, sessionId]);


  const activateRealtimeVoice = useCallback(async () => {
    if (openingVoice.current || voiceClosing.current || !sessionId || !realtimeBenchmarkProvider || !activeMomentIdRef.current ||
        !canActivateInteractiveVoice({benchmark:config.m4NativeBenchmarkEnabled, foreground:AppState.currentState==='active',
          mode:movementModeRef.current, authenticated:identity.status==='authenticated'})) return false;
    if (realtimeBenchmarkProvider==='gpt_live' && (lastMotion?.speedKmh == null ||
        lastMotion.speedKmh>liveTiming.walkingKmh || Date.now()-lastMotion.timestampMs>liveTiming.fixAgeMs)) return false;
    openingVoice.current=true;
    const moment=activeMomentIdRef.current;
    const attempt=voiceAttempt.current;
    const playback=conversationPlaybackRef.current;
    // Stop the actual owner before health, permission, native import or SDP.
    const pausedHere=localPlaybackState==='playing';
    let activated=false;
    try {
      if (pausedHere) await playback.pause();
      if (moment!==activeMomentIdRef.current || attempt!==voiceAttempt.current) return false;
      activated=await prepareRealtimeVoice();
      return activated;
    } finally {
      openingVoice.current=false;
      if (!activated && pausedHere && !playback.getSuspended() && moment===activeMomentIdRef.current &&
          sessionId===activeSessionIdRef.current && AppState.currentState==='active') await playback.resume();
    }
  }, [sessionId,realtimeBenchmarkProvider,identity.status,prepareRealtimeVoice,localPlaybackState,lastMotion]);

  const closeRealtimeVoiceSession = useCallback(async () => {
    ++voiceAttempt.current;
    const voice = realtimeVoiceRef.current;
    voiceClosing.current=true;
    try { if (voice) await voice.close(); }
    catch { setSessionError('Voice session cleanup failed'); }
    finally { voiceClosing.current=false; }
    setRealtimeVoiceState('closed');
    if (config.m4NativeBenchmarkEnabled) {
      const trial = realtimeBenchmarkRecorderRef.current?.finishTrial();
      if (trial) setRealtimeBenchmarkExportStatus(`${trial.provider} ${trial.scenario} run ${trial.repetition} saved in memory`);
    }
  }, []);

  useEffect(() => {
    if (openingVoice.current && (movementMode!=='walking' || identity.status!=='authenticated' ||
        (realtimeBenchmarkProvider==='gpt_live' && (lastMotion?.speedKmh==null || lastMotion.speedKmh>liveTiming.walkingKmh)))) {
      ++voiceAttempt.current;
    }
    if (!realtimeVoiceRef.current || realtimeVoiceRef.current.getState()==='closed' || (movementMode === 'walking' && identity.status==='authenticated' &&
        (realtimeBenchmarkProvider!=='gpt_live' || (lastMotion?.speedKmh != null && lastMotion.speedKmh<=liveTiming.walkingKmh)))) return;
    void closeRealtimeVoiceSession();
  }, [closeRealtimeVoiceSession, movementMode,identity.status,realtimeBenchmarkProvider,lastMotion]);

  const selectRealtimeBenchmarkProvider = useCallback(async (provider: NativeBenchmarkProvider) => {
    ++voiceAttempt.current;
    const voice = realtimeVoiceRef.current;
    realtimeVoiceRef.current = null;
    if (voice) await voice.dispose().catch(() => {});
    const benchmarkNoise = benchmarkNoiseSoundRef.current;
    benchmarkNoiseSoundRef.current = null;
    if (benchmarkNoise) await benchmarkNoise.unloadAsync().catch(() => console.warn('native_audio_unload_failed'));
    realtimeBenchmarkRecorderRef.current?.finishTrial({ notes: 'provider_changed' });
    setRealtimeVoiceState('closed');
    setRealtimeBenchmarkProvider(provider);
  }, []);

  const exportRealtimeBenchmark = useCallback(async (): Promise<boolean> => {
    const recorder = realtimeBenchmarkRecorderRef.current;
    if (!recorder) {
      setRealtimeBenchmarkExportStatus('No benchmark run to export');
      return false;
    }
    recorder.finishTrial();
    const nativeBenchmark = await import('./realtimeVoiceBenchmarkNative');
    const saved = await nativeBenchmark.saveNativeBenchmarkArtifact(recorder.artifact);
    const shared = await nativeBenchmark.shareNativeBenchmarkArtifact(saved.jsonUri);
    setRealtimeBenchmarkExportStatus(shared ? 'Benchmark JSON exported' : `Saved: ${saved.jsonUri}`);
    return true;
  }, []);

  const playRealtimeBenchmarkNoise = useCallback(async (): Promise<void> => {
    const previous = benchmarkNoiseSoundRef.current;
    benchmarkNoiseSoundRef.current = null;
    if (previous) await previous.unloadAsync().catch(() => console.warn('native_audio_unload_failed'));
    const { sound } = await Audio.Sound.createAsync(
      require('../../../assets/m4-road-noise-v1.wav'),
      { shouldPlay: true, volume: 0.35 },
      status => {
        if (status.isLoaded && didFinish(status)) {
          void sound.unloadAsync().catch(() => console.warn('native_audio_unload_failed'));
          if (benchmarkNoiseSoundRef.current === sound) benchmarkNoiseSoundRef.current = null;
        }
      },
    );
    benchmarkNoiseSoundRef.current = sound;
    setRealtimeBenchmarkExportStatus('B4 controlled road-noise fixture playing at app volume 0.35');
  }, []);

  useEffect(() => {
    if (!realtimeVoiceRef.current) return;
    void closeRealtimeVoiceSession();
  }, [closeRealtimeVoiceSession, guideId, guideLanguage]);

  const forceAheadRefresh = async () => {
    if (!sessionId) return;
    const sequence = ++discoverySequence.current;
    setAheadRefreshLoading(true);
    setAheadRefreshStatus(null);
    try {
      const loc = await Location.getCurrentPositionAsync({
        accuracy: Location.Accuracy.Balanced,
      });
      const heading =
        typeof loc.coords.heading === 'number' && loc.coords.heading >= 0
          ? loc.coords.heading
          : lastHeadingRef.current;
      if (sessionId !== activeSessionIdRef.current || sequence <= appliedDiscovery.current) return;
      const result = await forceAheadDiscoveryRefresh({
        sessionId,
        lat: loc.coords.latitude,
        lng: loc.coords.longitude,
        heading,
        speed: gpsSpeedKmh(loc.coords.speed),
        timestamp: loc.timestamp,
        accuracyMeters:
          typeof loc.coords.accuracy === 'number' && loc.coords.accuracy > 0
            ? loc.coords.accuracy
            : undefined,
        guestId,
      });
      if (sessionId !== activeSessionIdRef.current || sequence <= appliedDiscovery.current || !result.aheadDiscovery) return;
      appliedDiscovery.current = sequence;
      setLastResult((current) => ({
        ...(current ?? { nextAction: 'NONE' as const }),
        aheadDiscovery: result.aheadDiscovery,
      }));
      dismissDiscoveryNotice();
      setAheadRefreshStatus(result.aheadDiscovery?.decision.type ?? 'ok');
    } catch (e) {
      if (sessionId === activeSessionIdRef.current && sequence > appliedDiscovery.current) setAheadRefreshStatus((e as Error).message);
    } finally {
      setAheadRefreshLoading(false);
    }
  };

  useEffect(() => {
    if (!sessionId) return;
    const timer = setInterval(() => {
      if (storyAvailabilityCache.current.expire()) refreshStoryAvailability(count => count + 1);
    }, 1000);
    return () => clearInterval(timer);
  }, [sessionId]);

  const recordVisiblePlace = useCallback((id: string, poiId: string) => {
    if (activeSessionIdRef.current === id)
      void reportNarrativeSurfaced(id, poiId, config.buildSha).catch(() => console.warn('story_surfaced_telemetry_unavailable'));
  }, []);
  const storyAvailabilityFor = (poiId: string, level: 'short' | 'long' = 'short') =>
    playback?.poiId === poiId && checkingLevel.current === level &&
    (localPlaybackState === 'preparing' || localPlaybackState === 'loading')
      ? 'checking' as const : playback?.poiId === poiId && localPlaybackState === 'playing'
        ? 'ready' as const : storyAvailabilityCache.current.state(poiId, level);

  const presentation = mapDriveSessionToPresentation(lastResult, {
    sessionActive: Boolean(sessionId),
    playbackState: localPlaybackState,
    playback,
    movementMode,
    audioProgress,
  });

  return {
    pinnedTarget, setPinnedTarget,
    driveDiscoveryOn,
    sessionId,
    sessionError,
    storyNotice,
    discoveryNotice,
    dismissDiscoveryNotice,
    dismissedPoiIds,
    failedInEncounter: (id: string) => storyAvailabilityCache.current.failedInEncounter(id),
    stopTracking,
    suppressAutomaticTarget,
    dismissStoryNotice,
    dismissExplicitTarget,
    explicitTarget,
    settingsOpen,
    setSettingsOpen,
    themes,
    style,
    setStyle,
    lengthSec,
    leadTimeMin,
    autoplay,
    setAutoplay,
    muted,
    setMuted,
    lastResult,
    lastMotion,
    movementMode,
    deviceLocation,
    aheadRefreshLoading,
    aheadRefreshStatus,
    presentation,
    tellPlaceNow,
    selectionAvailability,
    storyAvailabilityFor,
    recordVisiblePlace,
    startSession,
    stopSession,
    toggleTheme,
    finishStory,
    pausePlayback,
    resumePlayback,
    forceAheadRefresh,
    beginConversation,
    sendConversationTurn,
    resumeConversation,
    cancelConversation,
    conversationResult,
    conversationMapActions,
    navigationHandoff,
    dismissNavigation: () => setNavigationHandoff(null),
    realtimeVoiceState,
    activateRealtimeVoice,
    closeRealtimeVoiceSession,
    locationSettingsRequired,
    openLocationSettings,
    apiCompatibilityStatus,
    apiBuildSha,
    appBuildSha: config.buildSha,
    apiBase: config.apiBase,
    realtimeBenchmarkEnabled: config.m4NativeBenchmarkEnabled && identity.status==='authenticated' && movementMode==='walking',
    realtimeBenchmarkProvider,
    selectRealtimeBenchmarkProvider,
    realtimeBenchmarkScenario,
    setRealtimeBenchmarkScenario,
    realtimeBenchmarkExportStatus,
    exportRealtimeBenchmark,
    playRealtimeBenchmarkNoise,
  };
}

function didFinish(status: { didJustFinish?: boolean }): boolean {
  return status.didJustFinish === true;
}
