import { config } from '../config';
import { RouteChoice } from '../components/explore/RouteChoice';
import { isStoryAutoSuppressed } from '../features/live/storyAvailabilityCache';
import { explorePlaybackTarget } from '../presentation/livePresentation';
import { returningGreeting } from '../context/appIdentity';
import { distanceMeters } from '../demo/guidedTour/distance';
import { useMeasurements } from '../localization/useMeasurements';
import React, { useState, useEffect, useMemo } from 'react';
import {
  AppState,
  Alert,
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  Switch,
  ScrollView,
  Image,
  Modal,
  Linking,
  useWindowDimensions,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useExplorationKeepAwake } from '../features/live/useExplorationKeepAwake';
import { shouldKeepExplorationAwake } from '../features/live/explorationWakeLock';
import { useNavigation, useIsFocused } from '@react-navigation/native';
import { useBottomTabBarHeight } from '@react-navigation/bottom-tabs';
import MapView, { Marker, Polyline, type Region } from 'react-native-maps';
import { LiveControls } from '../components/live/LiveControls';
import { LiveStatusPill } from '../components/live/LiveStatusPill';
import { StoryPanel } from '../components/live/StoryPanel';
import {
  createExploreHomeViewModel,
  openTranscriptOverlay,
  selectLiveForegroundPhase,
  type LiveOverlay,
} from '../presentation/liveForeground';
import { colors, radius, spacing, typography } from '../theme';
import { useAuth } from '../context/AuthContext';
import { useAppTranslation } from '../localization';
import type { TranslationKey } from '../localization/translations';
import type { GuidePreference, SupportedLocale } from '../localization/preferences';
import { NarrativeOverlay } from '../components/explore/NarrativeOverlay';
import { ApproachingTargetView } from '../components/explore/ApproachingTargetView';
import { ActiveStoryView } from '../components/explore/ActiveStoryView';
import { AtTargetView } from '../components/explore/AtTargetView';
import {
  ExploreHomeView,
  type ExploreActiveTarget,
  type ExploreNearbyPlace,
} from '../components/explore/ExploreHomeView';
import { canOpenDriveDetails, drivePlace, driveStopFixAgeMs, driveStory, isDriveMapSelectionRelevant, shouldUseDrivePresentation } from '../presentation/driveView';
import { DiscoveryPlaceSheet } from '../components/explore/DiscoveryPlaceSheet';
import { GuideQuickPreviewSheet } from '../components/explore/GuideQuickPreviewSheet';
import { GuideProfileModal } from '../components/explore/GuideProfileModal';
import { GuidedNavigationView } from '../components/explore/GuidedNavigationView';
import { TourPreferencesSheet } from '../components/explore/TourPreferencesSheet';
import { TranscriptSheet } from '../components/explore/TranscriptSheet';
import { resolveTargetMedia, tourB, tourBTargets } from '../demo/tours';
import {
  createInitialGuidedTourState,
  defaultExplorationMode,
  startGuidedTour,
  tourBLocationEvents,
  type ExplorationMode,
} from '../demo/guidedTour';
import { useDriveDiscoverySession } from '../features/live/useDriveDiscoverySession';
import { useExploreNarrative } from '../features/live/useExploreNarrative';
import { createSnapshotLocation, useGuidedTourDemo } from '../features/live/useGuidedTourDemo';
import { useGuideVoicePreview } from '../features/guides/useGuideVoicePreview';
import { guideAvatarImages, guideFullProfileImages, guideSelectionImages } from '../presentation/guideAssets';

const THEME_TAGS = [
  'history',
  'architecture',
  'cinema_culture',
  'food_coffee',
  'religion',
  'engineering_infrastructure',
  'mixed',
];

const STYLES = [
  'documentary',
  'light_ironic',
  'detective',
  'romantic',
  'tech',
  'mini_lecture',
];

const guideImages = guideAvatarImages;

const targetImageSources = {
  'trinity-church-demo': require('../../assets/Places/trinity-church-demo.png'),
} as const;

const guideProfiles = {
  dana: {
    roleKey: 'guide.danaRole',
    quickCopyKey: 'guide.danaQuickCopy',
    fullCopyKey: 'guide.danaFullCopy',
    interests: ['Hidden Gems', 'Local Life', 'Atmosphere'],
    interestKeys: ['guide.interest.hiddenGems', 'guide.interest.localLife', 'guide.interest.atmosphere'],
    sample: 'Look up - this corner is easy to miss.',
    chooseKey: 'guide.chooseDana',
  },
  arthur: {
    roleKey: 'guide.arthurRole',
    quickCopyKey: 'guide.arthurQuickCopy',
    fullCopyKey: 'guide.arthurFullCopy',
    interests: ['History', 'Architecture', 'Context'],
    interestKeys: ['guide.interest.history', 'guide.interest.architecture', 'guide.interest.context'],
    sample: 'This building connects finance and civic history.',
    chooseKey: 'guide.chooseArthur',
  },
} as const;

const interestOptions = [
  'History',
  'Architecture',
  'Hidden Gems',
  'Local Life',
  'Food & Drink',
  'Art & Culture',
  'Atmosphere',
  'Context',
];

const M4_BENCHMARK_SCENARIOS = ['B1', 'B2', 'B3', 'B4', 'B5', 'B6'] as const;

type SharePreviewState = 'ready' | 'invalid_link' | 'unsupported_location';

export function LiveScreen() {
  const { identity, preferences, updatePreferences } = useAuth();
  const { t } = useAppTranslation();
  const measurements = useMeasurements();
  const navigation = useNavigation();
  const focused = useIsFocused();
  const insets = useSafeAreaInsets();
  const tabBarHeight = useBottomTabBarHeight();
  const { height: windowHeight } = useWindowDimensions();
  const [mode, setMode] = useState<ExplorationMode>(defaultExplorationMode);
  const [routeSaveModal, setRouteSaveModal] = useState<'guest' | 'saved' | null>(null);
  const [liveOverlay, setLiveOverlay] = useState<LiveOverlay>(null);
  const [guideProfileOpen, setGuideProfileOpen] = useState<GuidePreference | null>(null);
  const [guideProfileReturnTo, setGuideProfileReturnTo] = useState<'explore' | 'tour_preferences'>('explore');
  const [selectedExplorePlace, setSelectedExplorePlace] = useState<ExploreNearbyPlace | null>(null);
  const [greeting, setGreeting] = useState(() => identity.status === 'authenticated' && preferences.onboardingCompleted
    ? returningGreeting(new Date().getHours()) : undefined);
  useEffect(() => {
    const timer = setTimeout(() => setGreeting(undefined), 6000);
    return () => clearTimeout(timer);
  }, []);
  const [mapTarget, setMapTarget] = useState<ExploreNearbyPlace>();
  const [explorationStopped, setExplorationStopped] = useState(false);
  const [selectedInterests, setSelectedInterests] = useState<string[]>(['Hidden Gems', 'Local Life']);
  const [sharePreviewOpen, setSharePreviewOpen] = useState(false);
  const [sharePreviewState, setSharePreviewState] = useState<SharePreviewState>('ready');
  const [benchmarkPanelOpen, setBenchmarkPanelOpen] = useState(false);
  const drive = useDriveDiscoverySession({
    identity,
    guideId: preferences.preferredGuideId,
    guideLanguage: preferences.guideLanguage,
  });
  const voicePreview = useGuideVoicePreview({
    language: preferences.guideLanguage,
    guestId: identity.status === 'guest' ? identity.guestId : undefined,
  });
  const guided = useGuidedTourDemo({
    mode,
    preferredGuideId: preferences.preferredGuideId,
    guideLanguage: preferences.guideLanguage,
    autoplay: drive.autoplay,
  });
  const exploreNarrative = useExploreNarrative({
    mode,
    guideId: preferences.preferredGuideId,
    guideLanguage: preferences.guideLanguage,
  });
  const {
    pinnedTarget, setPinnedTarget,
    driveDiscoveryOn,
    sessionId,
    sessionError,
    storyNotice, discoveryNotice, dismissDiscoveryNotice, dismissedPoiIds, failedInEncounter, stopTracking, suppressAutomaticTarget,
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
    selectionAvailability, storyAvailabilityFor, recordVisiblePlace,
    startSession,
    stopSession,
    toggleTheme,
    finishStory,
    pausePlayback,
    resumePlayback,
    forceAheadRefresh,
    realtimeVoiceState,
    activateRealtimeVoice,
    closeRealtimeVoiceSession,
    locationSettingsRequired,
    openLocationSettings,
    apiCompatibilityStatus,
    apiBuildSha,
    appBuildSha,
    apiBase,
    realtimeBenchmarkEnabled,
    realtimeBenchmarkProvider,
    selectRealtimeBenchmarkProvider,
    realtimeBenchmarkScenario,
    setRealtimeBenchmarkScenario,
    realtimeBenchmarkExportStatus,
    exportRealtimeBenchmark,
    playRealtimeBenchmarkNoise,
  } = drive;
  const {
    tourState,
    activeGuideId,
    activeGuideLanguage,
    currentTarget,
    narrativeTarget,
    activeNarrative,
    currentTargetTitle,
    approachText,
    completedRouteCoordinates,
    upcomingRouteCoordinates,
    guidedTargetMarkers,
    narrativeRemainingMs,
    arrivalDelayRemainingMs,
    startTour: startGuidedTourDemo,
    stopTour,
    continueTour,
    startStory,
    pauseTour,
    resumeTour,
    applySnapshotState,
  } = guided;
  useExplorationKeepAwake(shouldKeepExplorationAwake({ focused, foreground: true, scenario: mode,
    sessionActive: Boolean(sessionId) && driveDiscoveryOn, tourState: tourState.journeyState, tourPaused: tourState.isPaused }));
  useEffect(() => { if (!focused || liveOverlay) dismissStoryNotice(); }, [focused, liveOverlay, dismissStoryNotice]);
  const selectStoryForPlace = (place: ExploreNearbyPlace, level: 'short' | 'long' = 'short') => {
    setSelectedExplorePlace(null);
    setMapTarget(undefined);
    void tellPlaceNow(place, level);
  };
  const retryExploration = () => {
    const target = presentation.playback?.target;
    if (target?.id && target.latitude !== undefined && target.longitude !== undefined &&
        (presentation.playbackState === 'error' || presentation.playbackState === 'text_only')) {
      void tellPlaceNow({ id: target.id, title: target.name, coordinate: { latitude: target.latitude, longitude: target.longitude } });
    } else if (sessionId) void forceAheadRefresh();
    else void startSession();
  };
  const liveMovement = lastResult?.aheadDiscovery?.movement;
  const passiveMapUserCoordinate = deviceLocation ?? (liveMovement
    ? { latitude: liveMovement.latitude, longitude: liveMovement.longitude }
    : exploreNarrative.target?.coordinates ?? tourState.location ?? tourB.startCoordinate);
  const guidedMapHeight = Math.max(520, windowHeight - tabBarHeight);
  const tourRegion: Region = useMemo(
    () => ({
      latitude: 40.7097,
      longitude: -74.0148,
      latitudeDelta: 0.009,
      longitudeDelta: 0.009,
    }),
    []
  );
  const exploreRegion: Region = useMemo(
    () => ({
      latitude: passiveMapUserCoordinate.latitude,
      longitude: passiveMapUserCoordinate.longitude,
      latitudeDelta: 0.018,
      longitudeDelta: 0.018,
    }),
    [passiveMapUserCoordinate.latitude, passiveMapUserCoordinate.longitude]
  );
  const aheadDecision = lastResult?.aheadDiscovery?.decision;
  const automaticTarget = aheadDecision?.type === 'target_selected' ? aheadDecision.target : null;
  const aheadTarget = automaticTarget && automaticTarget.approach !== 'passed' && !dismissedPoiIds.includes(automaticTarget.providerId) && !failedInEncounter(automaticTarget.providerId) &&
    !isStoryAutoSuppressed(storyAvailabilityFor(automaticTarget.providerId)) ? automaticTarget : null;
  const liveDistance = (latitude: number, longitude: number, fallback: number) =>
    deviceLocation ? distanceMeters(deviceLocation, { latitude, longitude }) : fallback;
  const aheadCandidates = lastResult?.aheadDiscovery?.topCandidates ?? [];
  const exploreNearbyPlaces: ExploreNearbyPlace[] = (lastResult?.aheadDiscovery?.nearbyCandidates ?? aheadCandidates).slice(0, 8).map((candidate) => ({
    id: candidate.providerId,
    coordinate: {
      latitude: candidate.latitude,
      longitude: candidate.longitude,
    },
    title: candidate.name,
    targetType: candidate.targetType,
    distanceMeters: liveDistance(candidate.latitude, candidate.longitude, candidate.distanceMeters),
    isAhead: candidate.isAhead,
    approach: candidate.approach,
    selected: candidate.providerId === aheadTarget?.providerId,
  }));
  const driveView = shouldUseDrivePresentation(movementMode, Boolean(sessionId));
  const driveDetailsAllowed = !driveView || canOpenDriveDetails(lastMotion, Date.now());
  const driveDetailsOpen = Boolean(selectedExplorePlace || liveOverlay?.kind === 'transcript');
  useEffect(() => {
    if (!driveView || !driveDetailsOpen) return;
    const closeUnsafeDetails = () => {
      setSelectedExplorePlace(null);
      setLiveOverlay(current => current?.kind === 'transcript' ? null : current);
    };
    if (!lastMotion || !canOpenDriveDetails(lastMotion, Date.now())) {
      closeUnsafeDetails();
      return;
    }
    const timeout = setTimeout(closeUnsafeDetails, lastMotion.timestampMs + driveStopFixAgeMs - Date.now());
    return () => clearTimeout(timeout);
  }, [driveView, driveDetailsOpen, lastMotion]);
  const storyPlaces: ExploreNearbyPlace[] = driveView ? [] :
    (presentation.playback?.storyDiscoveries ?? []).map(place => ({
      id: place.providerId, title: place.name, targetType: place.targetType,
      coordinate: { latitude: place.latitude, longitude: place.longitude },
      distanceMeters: liveDistance(place.latitude, place.longitude, Number.NaN),
    }));
  const selectablePlaces = [...storyPlaces, ...exploreNearbyPlaces.filter(place => !storyPlaces.some(storyPlace => storyPlace.id === place.id))];
  const playbackSubject = explorePlaybackTarget(presentation);
  const cardTarget = playbackSubject ?? explicitTarget ?? pinnedTarget;
  const cardMetadata = cardTarget && (selectablePlaces.find(place => place.id === cardTarget.id) ??
    (pinnedTarget?.id === cardTarget.id ? pinnedTarget : undefined));
  const exploreActiveTarget: ExploreActiveTarget | undefined = cardTarget ? {
    ...cardTarget,
    targetType: cardMetadata?.targetType ?? 'other_significant_place',
    distanceMeters: liveDistance(cardTarget.coordinate.latitude, cardTarget.coordinate.longitude, cardMetadata?.distanceMeters ?? Number.NaN),
    isAhead: cardMetadata?.isAhead ?? false,
    selected: true,
    isNarrating: presentation.playback?.poiId === cardTarget.id && presentation.playbackState === 'playing',
  } : aheadTarget ? {
    id: aheadTarget.providerId,
    coordinate: { latitude: aheadTarget.latitude, longitude: aheadTarget.longitude },
    title: aheadTarget.name,
    targetType: aheadTarget.targetType,
    distanceMeters: liveDistance(aheadTarget.latitude, aheadTarget.longitude, aheadTarget.distanceMeters),
    isAhead: aheadTarget.isAhead,
    selected: true,
    isNarrating: false,
  } : undefined;
  const forDrive = (place: ExploreNearbyPlace | undefined) => place ? {
    ...place, distanceMeters: liveDistance(place.coordinate.latitude, place.coordinate.longitude, place.distanceMeters),
  } : undefined;
  const expiredMapTarget = driveView && mapTarget &&
    !isDriveMapSelectionRelevant(mapTarget.id, selectedExplorePlace?.id, exploreNearbyPlaces, aheadTarget?.providerId)
    ? mapTarget : undefined;
  useEffect(() => {
    if (expiredMapTarget) setMapTarget(current => current === expiredMapTarget ? undefined : current);
  }, [expiredMapTarget]);
  const visibleMapTarget = expiredMapTarget ? undefined : mapTarget;
  const ownedTarget = explicitTarget ?? visibleMapTarget;
  const selectedMetadata = ownedTarget && (selectablePlaces.find(place => place.id === ownedTarget.id) ??
    (visibleMapTarget?.id === ownedTarget.id ? visibleMapTarget : undefined));
  const vehicleCandidate = driveView ? drivePlace({
    selected: forDrive(ownedTarget ? {
      ...ownedTarget, targetType: selectedMetadata?.targetType, distanceMeters: selectedMetadata?.distanceMeters ?? Number.NaN,
    } : undefined),
    pinned: forDrive(pinnedTarget),
    ahead: [...aheadCandidates, ...(lastResult?.aheadDiscovery?.nearbyCandidates ?? [])]
      .filter(candidate => candidate.approach !== 'passed' && candidate.isAhead && !dismissedPoiIds.includes(candidate.providerId) && !failedInEncounter(candidate.providerId) &&
        !isStoryAutoSuppressed(storyAvailabilityFor(candidate.providerId)))
      .filter(candidate => candidate.providerId === lastResult?.suggestedPoiId &&
        (storyAvailabilityFor(candidate.providerId) === 'ready' ||
          (lastResult?.storyEvidenceHint?.poiId === candidate.providerId && lastResult.storyEvidenceHint.status === 'ready')))
      .map(candidate => forDrive({ id: candidate.providerId, title: candidate.name, targetType: candidate.targetType,
        coordinate: { latitude: candidate.latitude, longitude: candidate.longitude }, distanceMeters: candidate.distanceMeters }))[0],
  }) : undefined;
  const vehicleStory = driveView ? driveStory(presentation) : undefined;
  const surfacedPoiId = focused && mode === 'city_explorer' && !driveDetailsOpen && !vehicleStory &&
    lastResult?.storyExperiencePilot && vehicleCandidate?.place.id;
  useEffect(() => {
    if (!sessionId || !surfacedPoiId) return;
    // Report only an actually rendered card that remained long enough to be visible.
    const timer = setTimeout(() => {
      if (AppState.currentState === 'active') recordVisiblePlace(sessionId, surfacedPoiId);
    }, 1000);
    return () => clearTimeout(timer);
  }, [recordVisiblePlace, sessionId, surfacedPoiId]);
  const showStoryNotice = storyNotice && vehicleStory?.phase !== 'error' && vehicleStory?.phase !== 'text_only';
  const backendWalkingStoryVisible = Boolean(
    mode === 'city_explorer' &&
    presentation.activeTarget &&
    (presentation.playbackState === 'playing' ||
      presentation.playbackState === 'paused' ||
      presentation.playbackState === 'loading' ||
      presentation.playbackState === 'preparing' ||
      presentation.playbackState === 'text_only' ||
      presentation.playbackState === 'error')
  );
  const backendWalkingStoryText =
    presentation.playback?.transcript ?? t('walking.storyLoading');
  const foregroundPhase = selectLiveForegroundPhase({
    mode,
    journeyState: tourState.journeyState,
    narrativeState: tourState.narrativeState,
    isPaused: tourState.isPaused,
    driveSessionActive: Boolean(sessionId),
    driveDiscoveryOn,
    overlayKind: liveOverlay?.kind ?? null,
  });
  const mapFirstForeground =
    mode === 'city_explorer' ||
    foregroundPhase === 'guided_navigating' ||
    foregroundPhase === 'guided_approaching' ||
    foregroundPhase === 'guided_at_target' ||
    foregroundPhase === 'guided_story_active' ||
    foregroundPhase === 'guided_story_paused' ||
    foregroundPhase === 'guided_story_complete';
  const exploreHomeViewModel = createExploreHomeViewModel({
    areaName: t('live.cityExplorer'),
    guideId: preferences.preferredGuideId,
    guideName: t(`guide.${preferences.preferredGuideId}`),
    guideLanguage: preferences.guideLanguage,
    ambientCopy: t(`live.walkNaturally.${preferences.preferredGuideId}`),
    primaryStatusLabel: sessionError
      ? t('common.error')
      : sessionId
        ? t(driveView ? 'vehicle.modeStatus' : 'walking.modeStatus')
        : t('app.loading'),
    secondaryActionLabel: t('walking.chooseWalk'),
  });
  const getLocalizedGuideProfile = (guideId: GuidePreference) => {
    const profile = guideProfiles[guideId];
    return {
      role: t(profile.roleKey as TranslationKey),
      quickCopy: t(profile.quickCopyKey as TranslationKey),
      fullCopy: t(profile.fullCopyKey as TranslationKey),
      interests: profile.interestKeys.map((key) => t(key as TranslationKey)),
      sample: profile.sample,
      chooseLabel: t(profile.chooseKey as TranslationKey),
    };
  };
  const selectedQuickPreviewGuideId =
    liveOverlay?.kind === 'guide_quick_preview' ? liveOverlay.guideId : null;
  const selectedQuickPreviewReturnTo =
    liveOverlay?.kind === 'guide_quick_preview' ? liveOverlay.returnTo : null;
  const selectedQuickPreviewProfile = selectedQuickPreviewGuideId
    ? getLocalizedGuideProfile(selectedQuickPreviewGuideId)
    : null;
  const stopProgressLabel = t('tour.stopProgress')
    .replace('{current}', String(currentTarget?.sequence ?? narrativeTarget?.sequence ?? 1))
    .replace('{total}', String(tourBTargets.length));
  const distanceLabel =
    typeof tourState.distanceToCurrentTargetMeters === 'number'
      ? tourState.distanceToCurrentTargetMeters <= 95
        ? t('tour.aboutOneMinAway')
        : measurements.distance(tourState.distanceToCurrentTargetMeters)
      : undefined;
  const targetForArrival = narrativeTarget ?? currentTarget;
  const targetCategoryLabel = targetForArrival
    ? t(`tour.category.${targetForArrival.targetType}` as TranslationKey)
    : '';
  const targetMedia = targetForArrival
    ? resolveTargetMedia(targetForArrival, activeGuideLanguage, false, targetImageSources)
    : {};
  const fullGuideProfiles = {
    dana: {
      image: guideFullProfileImages.dana,
      imageResizeMode: 'contain' as const,
      name: t('guide.dana'),
      role: getLocalizedGuideProfile('dana').role,
      body: getLocalizedGuideProfile('dana').fullCopy,
      interests: getLocalizedGuideProfile('dana').interests,
      quote: t('guide.danaQuote'),
      chooseLabel: getLocalizedGuideProfile('dana').chooseLabel,
      voiceGreeting:
        preferences.guideLanguage === 'ru'
          ? 'Привет! Я Dana. Я помогу замечать характер города, его людей и детали, мимо которых легко пройти.'
          : 'Hi, I’m Dana. I’ll help you notice the city’s character, its people, and the details that are easy to miss.',
    },
    arthur: {
      image: guideFullProfileImages.arthur,
      imageResizeMode: 'contain' as const,
      name: t('guide.arthur'),
      role: getLocalizedGuideProfile('arthur').role,
      body: getLocalizedGuideProfile('arthur').fullCopy,
      interests: getLocalizedGuideProfile('arthur').interests,
      quote: t('guide.arthurQuote'),
      chooseLabel: getLocalizedGuideProfile('arthur').chooseLabel,
      voiceGreeting:
        preferences.guideLanguage === 'ru'
          ? 'Здравствуйте. Я Arthur. Вместе мы разберёмся, как история, архитектура и решения людей сформировали город вокруг нас.'
          : 'Hello. I’m Arthur. Together we’ll see how history, architecture, and human decisions shaped the city around us.',
    },
  };
  const openTourPreferences = () => setLiveOverlay({ kind: 'tour_preferences' });
  const openGuideQuickPreview = (
    guideId: GuidePreference,
    returnTo: 'explore' | 'tour_preferences' = 'tour_preferences'
  ) => setLiveOverlay({ kind: 'guide_quick_preview', guideId, returnTo });
  const openTranscript = () => setLiveOverlay(openTranscriptOverlay(foregroundPhase));
  const closeForegroundOverlay = () => setLiveOverlay(null);
  const restoreGuideSurfaceOrigin = (returnTo: 'explore' | 'tour_preferences') => {
    setLiveOverlay(returnTo === 'tour_preferences' ? { kind: 'tour_preferences' } : null);
  };

  useEffect(() => {
    if (mode !== 'city_explorer' || identity.status === 'loading' || sessionId || explorationStopped) return;
    void startSession();
  }, [identity.status, mode, sessionId, startSession, explorationStopped]);

  const startTour = () => {
    if (movementMode === 'vehicle') return;
    setMode('guided_tour');
    setLiveOverlay(null);
    startGuidedTourDemo();
  };

  const confirmStopTour = () => {
    Alert.alert('End tour?', 'Your current walk will stop. The route summary remains available after completion.', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'End Tour', style: 'destructive', onPress: stopTour },
    ]);
  };
  const selectGuide = async (guideId: GuidePreference) => {
    if (movementMode === 'vehicle') return;
    await updatePreferences({ preferredGuideId: guideId });
    setSelectedInterests([...guideProfiles[guideId].interests.slice(0, 2)]);
  };
  const chooseGuideFromPreview = async (guideId: GuidePreference) => {
    const returnTo = liveOverlay?.kind === 'guide_quick_preview' ? liveOverlay.returnTo : 'explore';
    await selectGuide(guideId);
    restoreGuideSurfaceOrigin(returnTo);
  };
  const selectLanguage = async (guideLanguage: SupportedLocale) => {
    await updatePreferences({ guideLanguage });
  };
  const toggleInterest = (interest: string) => {
    setSelectedInterests((current) => {
      if (current.includes(interest)) return current.filter((item) => item !== interest);
      if (current.length >= 3) {
        Alert.alert('Choose up to 3 interests', 'Remove one interest before adding another.');
        return current;
      }
      return [...current, interest];
    });
  };
  const saveRoute = () => {
    if (identity.status === 'authenticated') {
      setRouteSaveModal('saved');
      return;
    }
    setRouteSaveModal('guest');
  };
  const shareRoute = () => {
    setSharePreviewState('ready');
    setSharePreviewOpen(true);
  };
  const canRoute = () => focused && (!driveView || canOpenDriveDetails(lastMotion, Date.now()));
  const requestedRoute = !driveView && focused && !selectedExplorePlace && !liveOverlay && drive.navigationHandoff;

  useEffect(() => {
    if (!__DEV__) return;

    const applyTask002SnapshotPhase = (url?: string | null) => {
      const phase = url?.match(/[?&]task002Phase=([^&]+)/)?.[1];
      if (!phase) return;

      const decodedPhase = decodeURIComponent(phase);
      const baseState = createInitialGuidedTourState(preferences.preferredGuideId, preferences.guideLanguage);
      const firstTarget = tourBTargets[0];
      const snapshotLocation = createSnapshotLocation(firstTarget);

      setLiveOverlay(null);
      setGuideProfileOpen(null);
      setSharePreviewOpen(false);
      setRouteSaveModal(null);
      exploreNarrative.reset();

      if (decodedPhase === 'explore') {
        setMode('city_explorer');
        applySnapshotState(baseState, null);
        return;
      }

      if (decodedPhase === 'preferences') {
        setMode('city_explorer');
        applySnapshotState(baseState, null);
        setLiveOverlay({ kind: 'tour_preferences' });
        return;
      }

      if (decodedPhase === 'preferences_arthur') {
        void updatePreferences({ preferredGuideId: 'arthur' });
        setSelectedInterests(['History', 'Architecture']);
        setMode('city_explorer');
        applySnapshotState(createInitialGuidedTourState('arthur', preferences.guideLanguage), null);
        setLiveOverlay({ kind: 'tour_preferences' });
        return;
      }

      if (decodedPhase === 'quick_dana' || decodedPhase === 'quick_arthur') {
        const guideId = decodedPhase === 'quick_arthur' ? 'arthur' : 'dana';
        void updatePreferences({ preferredGuideId: guideId });
        setMode('city_explorer');
        applySnapshotState(createInitialGuidedTourState(guideId, preferences.guideLanguage), null);
        setLiveOverlay({ kind: 'guide_quick_preview', guideId, returnTo: 'tour_preferences' });
        return;
      }

      if (decodedPhase === 'profile_dana' || decodedPhase === 'profile_arthur') {
        const guideId = decodedPhase === 'profile_arthur' ? 'arthur' : 'dana';
        void updatePreferences({ preferredGuideId: guideId });
        setMode('city_explorer');
        applySnapshotState(createInitialGuidedTourState(guideId, preferences.guideLanguage), null);
        setGuideProfileReturnTo('tour_preferences');
        setGuideProfileOpen(guideId);
        return;
      }

      if (decodedPhase === 'russian_dense') {
        void updatePreferences({ guideLanguage: 'ru', preferredGuideId: 'arthur' });
        setSelectedInterests(['History', 'Architecture', 'Context']);
        setMode('city_explorer');
        applySnapshotState(createInitialGuidedTourState('arthur', 'ru'), null);
        setLiveOverlay({ kind: 'tour_preferences' });
        return;
      }

      if (decodedPhase === 'drive_idle') {
        setMode('drive_discovery');
        applySnapshotState(baseState, null);
        return;
      }

      setMode('guided_tour');

      if (decodedPhase === 'navigating') {
        applySnapshotState(
          {
            ...startGuidedTour(baseState),
            location: {
              ...tourB.startCoordinate,
              heading: 24,
              speedKmh: 4.2,
              timestampMs: Date.now(),
            },
            distanceToCurrentTargetMeters: 440,
          },
          null,
          tourBLocationEvents.length
        );
        return;
      }

      if (decodedPhase === 'approaching' || decodedPhase === 'russian_approaching') {
        const guideId = decodedPhase === 'russian_approaching' ? 'arthur' : preferences.preferredGuideId;
        const guideLanguage = decodedPhase === 'russian_approaching' ? 'ru' : preferences.guideLanguage;
        if (decodedPhase === 'russian_approaching') {
          void updatePreferences({ appLanguage: 'ru', guideLanguage, preferredGuideId: guideId });
        }
        applySnapshotState(
          {
            ...startGuidedTour(createInitialGuidedTourState(guideId, guideLanguage)),
            journeyState: 'approaching',
            narrativeState: 'approach',
            currentTargetId: firstTarget.id,
            location: {
              latitude: firstTarget.coordinates.latitude + 0.00045,
              longitude: firstTarget.coordinates.longitude,
              heading: 180,
              speedKmh: 4.2,
              timestampMs: Date.now(),
            },
            distanceToCurrentTargetMeters: 82,
          },
          null,
          tourBLocationEvents.length
        );
        return;
      }

      if (decodedPhase === 'at_target_image' || decodedPhase === 'at_target_fallback') {
        const target = decodedPhase === 'at_target_fallback' ? tourBTargets[1] : firstTarget;
        applySnapshotState(
          {
            ...baseState,
            journeyState: 'at_target',
            narrativeState: 'arrival',
            currentTargetIndex: target.sequence - 1,
            currentTargetId: target.id,
            arrivedTargetIds: [target.id],
            location: createSnapshotLocation(target),
            distanceToCurrentTargetMeters: 0,
            isPaused: true,
          },
          null,
          tourBLocationEvents.length,
          null
        );
        return;
      }

      if (decodedPhase === 'active_story' || decodedPhase === 'story_paused' || decodedPhase === 'transcript' || decodedPhase === 'restored') {
        applySnapshotState(
          {
            ...baseState,
            journeyState: decodedPhase === 'story_paused' ? 'paused' : 'narrating',
            narrativeState: 'arrival',
            currentTargetId: firstTarget.id,
            arrivedTargetIds: [firstTarget.id],
            location: snapshotLocation,
            distanceToCurrentTargetMeters: 0,
            isPaused: decodedPhase === 'story_paused',
          },
          decodedPhase === 'story_paused' ? 7000 : 5000
        );
        if (decodedPhase === 'transcript') {
          setLiveOverlay({ kind: 'transcript', returnPhase: 'guided_story_active' });
        }
        return;
      }

      if (decodedPhase === 'story_complete') {
        applySnapshotState(
          {
            ...baseState,
            journeyState: 'waiting_to_continue',
            narrativeState: 'completed',
            currentTargetId: firstTarget.id,
            arrivedTargetIds: [firstTarget.id],
            narratedTargetIds: [firstTarget.id],
            location: snapshotLocation,
            distanceToCurrentTargetMeters: 0,
            autoContinueRemainingMs: tourB.continueDelaySec * 1000,
          },
          null
        );
      }
    };

    void Linking.getInitialURL().then(applyTask002SnapshotPhase);
    const subscription = Linking.addEventListener('url', ({ url }) => applyTask002SnapshotPhase(url));
    return () => subscription.remove();
  }, [preferences.preferredGuideId, preferences.guideLanguage, updatePreferences]);

  return (
    <>
      <ScrollView
        style={styles.container}
        scrollEnabled={!mapFirstForeground}
        contentContainerStyle={[
          styles.content,
          {
            paddingHorizontal: mapFirstForeground ? 0 : spacing.lg,
            paddingTop: mapFirstForeground ? 0 : insets.top + spacing.lg,
            paddingBottom: mapFirstForeground ? 0 : tabBarHeight + insets.bottom + 48,
          },
        ]}
      >
      {mode === 'city_explorer' && (
        <ExploreHomeView
          height={Math.max(driveView ? 0 : 520, windowHeight - tabBarHeight)}
          topInset={insets.top}
          region={exploreRegion}
          markers={selectablePlaces}
          nearbyPlaces={selectablePlaces.filter(place => place.approach !== 'passed' && !dismissedPoiIds.includes(place.id))}
          greeting={greeting && !driveView && identity.status === 'authenticated' ? t(greeting) : undefined}
          mapTarget={explicitTarget ? undefined : visibleMapTarget}
          vehicleCameraActive={focused && Boolean(sessionId)}
          currentLocation={deviceLocation ?? undefined}
          onStopTracking={place => {
            setMapTarget(current => current?.id === place.id ? undefined : current);
            setPinnedTarget(current => current?.id === place.id ? undefined : current);
            setSelectedExplorePlace(null);
            stopTracking(place.id);
          }}
          activeTarget={exploreActiveTarget}
          storySubject={playbackSubject && exploreActiveTarget?.id === playbackSubject.id ? exploreActiveTarget : undefined}
          guideImage={guideImages[vehicleStory?.guideId ?? preferences.preferredGuideId]}
          viewModel={exploreHomeViewModel}
          onOpenMenu={() => navigation.navigate('Settings' as never)}
          onOpenGuide={() => openGuideQuickPreview(preferences.preferredGuideId, 'explore')}
          onChooseGuidedWalk={openTourPreferences}
          vehicleMode={driveView}
          driveCandidate={vehicleCandidate}
          vehicleStory={vehicleStory}
          onPauseDriveStory={pausePlayback}
          onResumeDriveStory={resumePlayback}
          onStopDriveStory={() => void finishStory('skipped')}
          onDriveTranscript={() => { if (canOpenDriveDetails(lastMotion, Date.now())) openTranscript(); }}
          onSelectPlace={place => {
            if (driveView && !canOpenDriveDetails(lastMotion, Date.now())) return;
            if (explicitTarget?.id !== place.id) dismissExplicitTarget(place.id);
            dismissStoryNotice();
            setMapTarget(place);
            setSelectedExplorePlace(!driveView || canOpenDriveDetails(lastMotion, Date.now()) ? place : null);
          }}
          motion={lastMotion}
          onTellNow={selectStoryForPlace}
          storyAvailabilityFor={storyAvailabilityFor}
          onEndExploration={() => { setExplorationStopped(true); setMapTarget(undefined); setPinnedTarget(undefined); void stopSession(); }}
          voiceState={realtimeVoiceState}
          voiceLabel={preferences.appLanguage === 'ru'
            ? (realtimeVoiceState === 'closed' ? 'Говорить' : 'Закончить')
            : (realtimeVoiceState === 'closed' ? 'Talk' : 'End voice')}
          onToggleVoice={realtimeBenchmarkEnabled && !!realtimeBenchmarkProvider && movementMode === 'walking' && identity.status === 'authenticated' && !driveView && backendWalkingStoryVisible ? () => {
            if (realtimeVoiceState === 'closed' || realtimeVoiceState === 'error' || realtimeVoiceState === 'permission_error') {
              void activateRealtimeVoice();
            } else {
              void closeRealtimeVoiceSession();
            }
          } : undefined}
          storyNotice={focused ? (showStoryNotice ? storyNotice : discoveryNotice) ?? undefined : undefined}
          onDismissStoryNotice={showStoryNotice ? dismissStoryNotice : dismissDiscoveryNotice}
          onRetryNotice={!showStoryNotice && discoveryNotice ? retryExploration : undefined}
          statusMessage={explorationStopped ? t('walking.explorationStopped') : sessionError ?? undefined}
          onRetry={explorationStopped ? () => { setExplorationStopped(false); void startSession(); } : sessionError ? (locationSettingsRequired ? () => void openLocationSettings() : retryExploration) : undefined}
        >
          {realtimeBenchmarkEnabled && (
            <TouchableOpacity
              accessibilityRole="button"
              accessibilityLabel="Open M4 benchmark controls"
              style={[styles.benchmarkFab, { top: insets.top + 204 }]}
              onPress={() => setBenchmarkPanelOpen(true)}
            >
              <Text style={styles.benchmarkFabText}>M4</Text>
            </TouchableOpacity>
          )}
          {!driveView && backendWalkingStoryVisible && presentation.activeTarget ? (
            <NarrativeOverlay
              title={presentation.activeTarget.name}
              guideName={t(`guide.${presentation.activeGuideId}`)}
              guideImage={guideImages[presentation.activeGuideId]}
              text={backendWalkingStoryText}
              playbackState={presentation.playbackState}
              progress={presentation.audioProgress}
              continueLabel={t('walking.finishStory')}
              onPause={pausePlayback}
              onResume={resumePlayback}
              onContinue={() => void finishStory('skipped')}
              onSkip={() => void finishStory('skipped')}
              onTranscript={openTranscript}
            />
          ) : !driveView && exploreNarrative.narrative && exploreNarrative.target ? (
            <NarrativeOverlay
              title={exploreNarrative.narrative.title}
              guideName={t(`guide.${preferences.preferredGuideId}`)}
              guideImage={guideImages[preferences.preferredGuideId]}
              text={exploreNarrative.narrative.arrivalText}
              playbackState={exploreNarrative.isPaused ? 'paused' : 'playing'}
              progress={1}
              onPause={exploreNarrative.pause}
              onResume={exploreNarrative.resume}
              onContinue={exploreNarrative.close}
              onTranscript={openTranscript}
            />
          ) : null}
        </ExploreHomeView>
      )}

      {foregroundPhase === 'guided_tour_complete' && (
        <View style={styles.completionScreen}>
          <View style={styles.completionReward}>
            <Text style={styles.completionRewardIcon}>✓</Text>
          </View>
          <Text style={styles.completionTitle}>Downtown Manhattan</Text>
          <Text style={styles.completionSubtitle}>Walk complete!</Text>
          <Text style={styles.completionSubtitle}>
            {t('tour.visitedCount').replace('{count}', String(tourBTargets.length))}
          </Text>
          <View style={styles.completionMetricRow}>
            <View style={styles.completionMetricCard}>
              <Text style={styles.completionMetricValue}>4</Text>
              <Text style={styles.completionMetricLabel}>Stops</Text>
            </View>
            <View style={styles.completionMetricCard}>
              <Text style={styles.completionMetricValue}>{measurements.distance(2300)}</Text>
              <Text style={styles.completionMetricLabel}>Distance</Text>
            </View>
            <View style={styles.completionMetricCard}>
              <Text style={styles.completionMetricValue}>52 min</Text>
              <Text style={styles.completionMetricLabel}>Duration</Text>
            </View>
          </View>
          <View style={styles.completionGuideNote}>
            <Text style={styles.completionGuideName}>{t(`guide.${activeGuideId}`)}</Text>
            <Text style={styles.completionGuideText}>
              {tourB.completionNarratives[activeGuideId][activeGuideLanguage]}
            </Text>
          </View>
          <View style={styles.completedList}>
            {tourBTargets.map((target) => (
              <View key={target.id} style={styles.completedRow}>
                <Text style={styles.completedCheck}>✓</Text>
                <Text style={styles.completedName}>
                  {target.narratives[activeGuideId][activeGuideLanguage].title}
                </Text>
              </View>
            ))}
          </View>
          <TouchableOpacity style={[styles.completionButton, styles.completionButtonPrimary]} onPress={saveRoute}>
            <Text style={styles.completionButtonPrimaryText}>{t('tour.saveRoute')}</Text>
          </TouchableOpacity>
          <TouchableOpacity style={styles.completionButton} onPress={shareRoute}>
            <Text style={styles.completionButtonText}>Share Route</Text>
          </TouchableOpacity>
          <TouchableOpacity style={styles.completionButton} onPress={stopTour}>
            <Text style={styles.completionButtonText}>{t('tour.runAgain')}</Text>
          </TouchableOpacity>
        </View>
      )}

      {foregroundPhase === 'guided_navigating' && (
        <GuidedNavigationView
          height={guidedMapHeight}
          region={tourRegion}
          completedRouteCoordinates={completedRouteCoordinates}
          upcomingRouteCoordinates={upcomingRouteCoordinates}
          targets={guidedTargetMarkers}
          userCoordinate={tourState.location}
          currentTargetTitle={currentTargetTitle}
          currentTargetSequence={currentTarget?.sequence ?? 1}
          totalTargets={tourBTargets.length}
          guideImage={guideImages[activeGuideId]}
          guideName={t(`guide.${activeGuideId}`)}
          journeyStateLabel={t(`journey.${tourState.journeyState}`)}
          distanceMeters={tourState.distanceToCurrentTargetMeters}
          approachText={approachText}
          isPaused={tourState.isPaused}
          onTogglePause={tourState.isPaused ? resumeTour : pauseTour}
          onTranscript={openTranscript}
          onEndTour={confirmStopTour}
        />
      )}

      {foregroundPhase === 'guided_approaching' && (
        <ApproachingTargetView
          height={guidedMapHeight}
          region={tourRegion}
          completedRouteCoordinates={completedRouteCoordinates}
          upcomingRouteCoordinates={upcomingRouteCoordinates}
          targets={guidedTargetMarkers}
          userCoordinate={tourState.location}
          currentTargetTitle={currentTargetTitle}
          currentTargetSequence={currentTarget?.sequence ?? 1}
          totalTargets={tourBTargets.length}
          guideImage={guideImages[activeGuideId]}
          guideName={t(`guide.${activeGuideId}`)}
          titleLabel={t('tour.approachingPrefix')}
          message={t('tour.storyBeginsArrival')}
          distanceLabel={distanceLabel}
          stopProgressLabel={stopProgressLabel}
          pauseLabel={t('tour.pause')}
          resumeLabel={t('tour.resume')}
          endTourLabel={t('tour.finish')}
          isPaused={tourState.isPaused}
          onTogglePause={tourState.isPaused ? resumeTour : pauseTour}
          onEndTour={confirmStopTour}
        />
      )}

      {foregroundPhase === 'guided_at_target' && activeNarrative && targetForArrival && (
        <AtTargetView
          height={guidedMapHeight}
          region={tourRegion}
          completedRouteCoordinates={completedRouteCoordinates}
          upcomingRouteCoordinates={upcomingRouteCoordinates}
          targets={guidedTargetMarkers}
          userCoordinate={tourState.location}
          targetTitle={activeNarrative.title}
          categoryLabel={targetCategoryLabel}
          guideName={t(`guide.${activeGuideId}`)}
          guideImage={guideImages[activeGuideId]}
          stopProgressLabel={stopProgressLabel}
          media={targetMedia}
          fallbackTitle={t('tour.atTargetFallbackTitle')}
          fallbackBody={t('tour.atTargetFallbackBody')}
          startStoryLabel={t('tour.startStory')}
          onStartStory={startStory}
        />
      )}

      {(foregroundPhase === 'guided_story_active' ||
        foregroundPhase === 'guided_story_paused' ||
        foregroundPhase === 'guided_story_complete') &&
        activeNarrative &&
        narrativeTarget && (
          <ActiveStoryView
            height={guidedMapHeight}
            region={tourRegion}
            completedRouteCoordinates={completedRouteCoordinates}
            upcomingRouteCoordinates={upcomingRouteCoordinates}
            targets={guidedTargetMarkers}
            userCoordinate={tourState.location}
            title={activeNarrative.title}
            guideName={t(`guide.${activeGuideId}`)}
            guideImage={guideImages[activeGuideId]}
            text={activeNarrative.arrivalText}
            playbackState={
              foregroundPhase === 'guided_story_complete'
                ? 'completed'
                : foregroundPhase === 'guided_story_paused'
                  ? 'paused'
                  : 'playing'
            }
            progress={
              narrativeRemainingMs === null
                ? 1
                : 1 - narrativeRemainingMs / Math.max(1, activeNarrative.estimatedDurationSec * 1000)
            }
            autoContinueRemainingMs={tourState.autoContinueRemainingMs}
            onPause={pauseTour}
            onResume={resumeTour}
            onContinue={continueTour}
            onTranscript={openTranscript}
          />
        )}

      {mode === 'drive_discovery' && (
        <>
          <TouchableOpacity
            style={styles.settingsTrigger}
            onPress={() => setSettingsOpen(!settingsOpen)}
          >
            <Text style={styles.settingsTriggerText}>
              {settingsOpen ? 'Скрыть настройки' : 'Настройки Drive Discovery'}
            </Text>
          </TouchableOpacity>

          {settingsOpen && (
            <View style={styles.settingsBox}>
              <Text style={styles.settingsLabel}>Тематики</Text>
              <View style={styles.chipRow}>
                {THEME_TAGS.map((t) => (
                  <TouchableOpacity
                    key={t}
                    style={[styles.chip, themes.includes(t) && styles.chipActive]}
                    onPress={() => toggleTheme(t)}
                  >
                    <Text style={[styles.chipText, themes.includes(t) && styles.chipTextActive]}>{t}</Text>
                  </TouchableOpacity>
                ))}
              </View>
              <Text style={styles.settingsLabel}>Стиль: {style}</Text>
              <View style={styles.chipRow}>
                {STYLES.map((s) => (
                  <TouchableOpacity
                    key={s}
                    style={[styles.chip, style === s && styles.chipActive]}
                    onPress={() => setStyle(s)}
                  >
                    <Text style={[styles.chipText, style === s && styles.chipTextActive]}>{s}</Text>
                  </TouchableOpacity>
                ))}
              </View>
              <Text style={styles.settingsLabel}>Длина: {lengthSec} сек</Text>
              <Text style={styles.settingsLabel}>Начинать за: {leadTimeMin} мин до подъезда</Text>
              <View style={styles.row}>
                <Text style={styles.settingsLabel}>Авто-плей</Text>
                <Switch value={autoplay} onValueChange={setAutoplay} />
              </View>
            </View>
          )}

          {sessionError && (
            <Text style={styles.errorText}>{sessionError}</Text>
          )}

          {!sessionId ? (
            <StoryPanel
              presentation={presentation}
              actions={
                <LiveControls
                  presentation={presentation}
                  muted={muted}
                  sessionActive={false}
                  onStartSession={startSession}
                  onEndSession={stopSession}
                  onPausePlayback={pausePlayback}
                  onResumePlayback={resumePlayback}
                  onSkipStory={() => void finishStory('skipped')}
                  onToggleMute={() => setMuted(!muted)}
                />
              }
            />
          ) : (
            <>
              <LiveStatusPill presentation={presentation} />
              <View style={styles.panelWrap}>
                <StoryPanel
                  presentation={presentation}
                  actions={
                    <LiveControls
                      presentation={presentation}
                      muted={muted}
                      sessionActive
                      onStartSession={startSession}
                      onEndSession={stopSession}
                      onPausePlayback={pausePlayback}
                      onResumePlayback={resumePlayback}
                      onSkipStory={() => void finishStory('skipped')}
                      onToggleMute={() => setMuted(!muted)}
                    />
                  }
                />
              </View>
              {lastResult?.estimatedDurationSec && (
                <Text style={styles.playingLabel}>
                  Estimated story length: {lastResult.estimatedDurationSec} sec
                </Text>
              )}
              {lastMotion && (
                <Text style={styles.motionLabel}>
                  Speed {measurements.speed(lastMotion.speedKmh)} · Heading {lastMotion.heading === null ? 'missing' : `${Math.round(lastMotion.heading)}°`}
                </Text>
              )}
              {lastResult?.circuitLimited && (
                <Text style={styles.warnText}>Временно ограничено (лимиты API)</Text>
              )}
              {lastResult?.aheadDiscovery && (
                <View style={styles.aheadDebugPanel}>
                  <View style={styles.row}>
                    <Text style={styles.aheadDebugTitle}>Ahead Discovery diagnostics</Text>
                    <TouchableOpacity
                      style={[styles.smallDebugButton, aheadRefreshLoading && styles.smallDebugButtonDisabled]}
                      disabled={aheadRefreshLoading}
                      onPress={() => void forceAheadRefresh()}
                    >
                      <Text style={styles.smallDebugButtonText}>
                        {aheadRefreshLoading ? 'Refreshing' : 'Force refresh'}
                      </Text>
                    </TouchableOpacity>
                  </View>
                  <Text style={styles.aheadDebugText}>
                    Movement: {lastResult.aheadDiscovery.movement.latitude.toFixed(5)}, {lastResult.aheadDiscovery.movement.longitude.toFixed(5)}
                  </Text>
                  <Text style={styles.aheadDebugText}>
                    Speed: {measurements.speed(lastResult.aheadDiscovery.movement.speedMps === null ? null : lastResult.aheadDiscovery.movement.speedMps * 3.6)} · Heading: {lastResult.aheadDiscovery.movement.headingDegrees ?? 'missing'}° · GPS ±{measurements.distance(lastResult.aheadDiscovery.movement.accuracyMeters)}
                  </Text>
                  <Text style={styles.aheadDebugText}>
                    Provider: {lastResult.aheadDiscovery.provider} · interval {lastResult.aheadDiscovery.providerRefresh.configuredIntervalMinutes} min · next {lastResult.aheadDiscovery.providerRefresh.nextRefreshAt ?? 'not scheduled'}
                  </Text>
                  {aheadRefreshStatus && <Text style={styles.aheadDebugText}>Manual refresh: {aheadRefreshStatus}</Text>}
                  {lastResult.aheadDiscovery.decision.type === 'target_selected' ? (
                    <>
                      <Text style={styles.aheadDebugSelected}>
                        Target: {lastResult.aheadDiscovery.decision.target.name}
                      </Text>
                      <Text style={styles.aheadDebugText}>
                        Type: {lastResult.aheadDiscovery.decision.target.targetType} · Score {lastResult.aheadDiscovery.decision.score}
                      </Text>
                      <Text style={styles.aheadDebugText}>
                        Distance: {measurements.distance(lastResult.aheadDiscovery.decision.target.distanceMeters)} · Bearing {lastResult.aheadDiscovery.decision.target.bearingDegrees}° · Δ {lastResult.aheadDiscovery.decision.target.headingDeltaDegrees}°
                      </Text>
                      <Text style={styles.aheadDebugText}>
                        Reasons: {lastResult.aheadDiscovery.decision.reasons.join('; ')}
                      </Text>
                    </>
                  ) : (
                    <Text style={styles.warnText}>Hold: {lastResult.aheadDiscovery.decision.reason}</Text>
                  )}
                  <Text style={styles.aheadDebugText}>
                    Candidates: {lastResult.aheadDiscovery.candidateCount} total · {lastResult.aheadDiscovery.includedCandidateCount} eligible · {lastResult.aheadDiscovery.excludedCandidateCount} excluded
                  </Text>
                  {lastResult.aheadDiscovery.topCandidates.slice(0, 3).map((candidate) => (
                    <Text key={candidate.providerId} style={styles.aheadDebugText}>
                      Top: {candidate.name} · {candidate.targetType} · {candidate.score}
                    </Text>
                  ))}
                  {lastResult.aheadDiscovery.excludedCandidates.slice(0, 3).map((candidate) => (
                    <Text key={candidate.providerId} style={styles.aheadDebugMuted}>
                      Excluded: {candidate.name} · {candidate.reason}
                    </Text>
                  ))}
                </View>
              )}
            </>
          )}
        </>
      )}

      </ScrollView>

      <TourPreferencesSheet
        visible={liveOverlay?.kind === 'tour_preferences'}
        topInset={insets.top}
        guideIds={['dana', 'arthur']}
        selectedGuideId={preferences.preferredGuideId}
        selectedLanguage={preferences.guideLanguage}
        selectedInterests={selectedInterests}
        interestOptions={interestOptions}
        guideImages={guideImages}
        guideProfiles={{
          dana: { role: getLocalizedGuideProfile('dana').role },
          arthur: { role: getLocalizedGuideProfile('arthur').role },
        }}
        tourTitle={tourB.title[preferences.guideLanguage]}
        routeMeta={`4 stops - ${measurements.distance(2300)} - 52 min - ${t(`guide.${preferences.preferredGuideId}`)}`}
        startWalkLabel={t('tour.startWalk')}
        moreSettingsLabel={t('tour.moreSettings')}
        selectedLabel={t('guide.selected')}
        chooseGuideLabel={(guideId) => getLocalizedGuideProfile(guideId).chooseLabel}
        previewGuideLabel={(guideId) => `${t('guide.viewFullProfile')}: ${t(`guide.${guideId}`)}`}
        getGuideName={(guideId) => t(`guide.${guideId}`)}
        getLanguageName={(locale) => t(`language.${locale}`)}
        onSelectGuide={(guideId) => void selectGuide(guideId)}
        onOpenGuidePreview={(guideId) => openGuideQuickPreview(guideId, 'tour_preferences')}
        onToggleInterest={toggleInterest}
        onSelectLanguage={(locale) => void selectLanguage(locale)}
        onStartWalk={startTour}
        onMoreSettings={() => {
          closeForegroundOverlay();
          navigation.navigate('Settings' as never);
        }}
      />

      {selectedQuickPreviewGuideId && selectedQuickPreviewProfile && selectedQuickPreviewReturnTo && (
        <GuideQuickPreviewSheet
          visible={liveOverlay?.kind === 'guide_quick_preview'}
          topInset={insets.top}
          guideImage={guideImages[selectedQuickPreviewGuideId]}
          guideName={t(`guide.${selectedQuickPreviewGuideId}`)}
          role={selectedQuickPreviewProfile.role}
          shortCopy={selectedQuickPreviewProfile.quickCopy}
          suggestedInterests={selectedQuickPreviewProfile.interests}
          chooseLabel={selectedQuickPreviewProfile.chooseLabel}
          fullProfileLabel={t('guide.viewFullProfile')}
          closeLabel={t('guide.quickPreview.close')}
          selected={preferences.preferredGuideId === selectedQuickPreviewGuideId}
          selectedLabel={t('guide.selected')}
          onChoose={() => void chooseGuideFromPreview(selectedQuickPreviewGuideId)}
          onViewFullProfile={() => {
            setGuideProfileReturnTo(selectedQuickPreviewReturnTo);
            setLiveOverlay(null);
            setGuideProfileOpen(selectedQuickPreviewGuideId);
          }}
          onClose={() => restoreGuideSurfaceOrigin(selectedQuickPreviewReturnTo)}
        />
      )}

      <Modal
        visible={realtimeBenchmarkEnabled && benchmarkPanelOpen}
        transparent
        animationType="slide"
        onRequestClose={() => setBenchmarkPanelOpen(false)}
      >
        <View style={styles.benchmarkBackdrop}>
          <View style={[
            styles.benchmarkSheet,
            {
              paddingBottom: insets.bottom + spacing.md,
              marginTop: insets.top + spacing.md,
            },
          ]}>
            <View style={styles.benchmarkHeader}>
              <View style={styles.benchmarkHeaderCopy}>
                <Text style={styles.aheadDebugTitle}>M4 live/native benchmark</Text>
                <Text style={styles.aheadDebugMuted}>Development build only · controlled test speech · no raw audio retained</Text>
              </View>
              <TouchableOpacity
                accessibilityRole="button"
                style={styles.benchmarkCloseButton}
                onPress={() => setBenchmarkPanelOpen(false)}
              >
                <Text style={styles.benchmarkCloseText}>×</Text>
              </TouchableOpacity>
            </View>

            <Text style={styles.benchmarkMeta} numberOfLines={2}>API: {apiBase}</Text>
            <Text style={styles.benchmarkMeta}>Backend: {apiCompatibilityStatus}</Text>
            <Text style={styles.benchmarkMeta} numberOfLines={1}>App build: {appBuildSha}</Text>
            <Text style={styles.benchmarkMeta} numberOfLines={1}>Backend build: {apiBuildSha}</Text>

            <Text style={styles.benchmarkSectionTitle}>Provider</Text>
            <View style={styles.benchmarkChoiceRow}>
              {(['openai', 'gemini', 'gpt_live'] as const).filter(provider=>!config.standalonePilot || provider==='gpt_live').map(provider => (
                <TouchableOpacity
                  key={provider}
                  style={[
                    styles.benchmarkChoiceButton,
                    realtimeBenchmarkProvider === provider && styles.benchmarkChoiceButtonSelected,
                  ]}
                  onPress={() => void selectRealtimeBenchmarkProvider(provider)}
                >
                  <Text
                    style={[
                      styles.benchmarkChoiceText,
                      realtimeBenchmarkProvider === provider && styles.benchmarkChoiceTextSelected,
                    ]}
                  >
                    {provider === 'openai' ? 'Realtime' : provider === 'gemini' ? 'Gemini' : 'GPT-Live'}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>

            <Text style={styles.benchmarkSectionTitle}>Scenario</Text>
            <View style={styles.benchmarkScenarioRow}>
              {M4_BENCHMARK_SCENARIOS.map(scenario => (
                <TouchableOpacity
                  key={scenario}
                  style={[
                    styles.benchmarkScenarioButton,
                    realtimeBenchmarkScenario === scenario && styles.benchmarkScenarioButtonSelected,
                  ]}
                  onPress={() => setRealtimeBenchmarkScenario(scenario)}
                >
                  <Text style={styles.benchmarkScenarioText}>{scenario}</Text>
                </TouchableOpacity>
              ))}
            </View>

            <View style={styles.benchmarkSummaryCard}>
              <Text style={styles.benchmarkSummaryText}>
                {realtimeBenchmarkProvider ? (realtimeBenchmarkProvider === 'openai' ? 'OpenAI' : realtimeBenchmarkProvider === 'gemini' ? 'Gemini' : 'GPT-Live 1.2 + TTS') : 'Select provider'} · {realtimeBenchmarkScenario}
              </Text>
              <Text style={styles.aheadDebugMuted}>
                Use scripted questions while parked or walking. Tap Talk during a story. End voice to resume. Export includes test transcripts.
              </Text>
            </View>

            {realtimeBenchmarkScenario === 'B4' && (
              <TouchableOpacity style={styles.benchmarkSecondaryButton} onPress={() => void playRealtimeBenchmarkNoise()}>
                <Text style={styles.benchmarkSecondaryText}>Play fixed road-noise fixture · 0.35</Text>
              </TouchableOpacity>
            )}

            <TouchableOpacity style={styles.benchmarkPrimaryButton} onPress={() => void exportRealtimeBenchmark()}>
              <Text style={styles.benchmarkPrimaryText}>Export benchmark JSON</Text>
            </TouchableOpacity>

            {realtimeBenchmarkExportStatus && (
              <Text style={styles.benchmarkStatusText}>{realtimeBenchmarkExportStatus}</Text>
            )}
          </View>
        </View>
      </Modal>

      <GuideProfileModal
        visible={Boolean(guideProfileOpen)}
        topInset={insets.top}
        initialGuideId={guideProfileOpen ?? preferences.preferredGuideId}
        profiles={fullGuideProfiles}
        backLabel={t('common.back')}
        backToGuidesLabel={t('guide.backToGuides')}
        voiceSampleLabel={t('guide.voiceSample')}
        voicePlaceholderLabel={t('guide.voicePlaceholder')}
        voiceLoadingLabel={t('guide.voiceLoading')}
        voicePlayingLabel={t('guide.voicePlaying')}
        voiceErrorLabel={t('guide.voiceError')}
        voiceRetryLabel={t('guide.voiceRetry')}
        swipeLabel={t('guide.swipeHint')}
        voicePreviewState={voicePreview.state}
        voicePreviewError={voicePreview.error}
        onVoiceSample={voicePreview.play}
        onRetryVoiceSample={voicePreview.retry}
        onStopVoiceSample={voicePreview.stop}
        onChoose={(guideId) => {
          void selectGuide(guideId);
          setGuideProfileOpen(null);
          restoreGuideSurfaceOrigin(guideProfileReturnTo);
        }}
        onBack={() => {
          setGuideProfileOpen(null);
          restoreGuideSurfaceOrigin(guideProfileReturnTo);
        }}
        onBackToGuides={() => {
          setGuideProfileOpen(null);
          setLiveOverlay({ kind: 'tour_preferences' });
        }}
      />

      <TranscriptSheet
        visible={driveDetailsAllowed && liveOverlay?.kind === 'transcript'}
        topInset={insets.top}
        title={
          presentation.activeTarget?.name ??
          activeNarrative?.title ??
          exploreNarrative.narrative?.title ??
          t('walking.storyTitle')
        }
        body={
          presentation.playback?.transcript ??
          activeNarrative?.arrivalText ??
          exploreNarrative.narrative?.arrivalText ??
          t('walking.transcriptUnavailable')
        }
        onClose={closeForegroundOverlay}
      />

      {requestedRoute && <Modal transparent visible animationType="slide" onRequestClose={drive.dismissNavigation}>
        <View style={{flex:1,justifyContent:'flex-end',paddingBottom:insets.bottom}}>
          <RouteChoice key={JSON.stringify(requestedRoute.destination)} action={requestedRoute} safe={canRoute} onClose={drive.dismissNavigation} />
        </View>
      </Modal>}
      <DiscoveryPlaceSheet
        visible={driveDetailsAllowed && Boolean(selectedExplorePlace)}
        bottomInset={insets.bottom}
        place={selectedExplorePlace ? { ...selectedExplorePlace, distanceMeters: liveDistance(selectedExplorePlace.coordinate.latitude, selectedExplorePlace.coordinate.longitude, selectedExplorePlace.distanceMeters) } : undefined}
        guideName={t(`guide.${preferences.preferredGuideId}`)}
        guideImage={guideImages[preferences.preferredGuideId]}
        hasActiveStory={Boolean(
          selectedExplorePlace &&
          presentation.activeTarget?.id === selectedExplorePlace.id &&
          presentation.playback?.transcript
        )}
        onClose={() => {
          if (driveView && selectedExplorePlace) suppressAutomaticTarget(selectedExplorePlace.id);
          setSelectedExplorePlace(null);
          setMapTarget(undefined);
          dismissExplicitTarget();
        }}
        onPin={() => {
          if (!selectedExplorePlace) return;
          setPinnedTarget(selectedExplorePlace);
          setMapTarget(undefined);
          setSelectedExplorePlace(null);
        }}
        onTellNow={() => { if (selectedExplorePlace) selectStoryForPlace(selectedExplorePlace); }}
        onTellMore={selectedExplorePlace && selectionAvailability?.poiId === selectedExplorePlace.id && selectionAvailability.availability.long &&
          storyAvailabilityFor(selectedExplorePlace.id, 'long') !== 'unavailable'
          ? () => selectStoryForPlace(selectedExplorePlace, 'long') : undefined}
        storyAvailability={selectedExplorePlace ? storyAvailabilityFor(selectedExplorePlace.id) : 'unknown'}
        vehicleMode={driveView}
        canRoute={canRoute}
        onOpenStory={() => { setSelectedExplorePlace(null); setMapTarget(undefined); }}
      />

      <Modal visible={sharePreviewOpen} animationType="slide">
        <ScrollView style={styles.modalScreen} contentContainerStyle={[styles.modalContent, { paddingTop: insets.top + spacing.lg }]}>
          <Text style={styles.modalTitle}>Downtown Manhattan Walk</Text>
          <Text style={styles.modalSubtitle}>No account required to start.</Text>
          {sharePreviewState === 'invalid_link' ? (
            <View style={styles.routeUnavailableCard}>
              <Text style={styles.routeSummaryTitle}>This tour link is no longer available.</Text>
              <Text style={styles.routeSummaryMeta}>Open Explore to start a nearby walk instead.</Text>
            </View>
          ) : sharePreviewState === 'unsupported_location' ? (
            <View style={styles.routeUnavailableCard}>
              <Text style={styles.routeSummaryTitle}>This shared tour is outside the supported area.</Text>
              <Text style={styles.routeSummaryMeta}>Hey City can still show the stop list while live guidance stays disabled.</Text>
            </View>
          ) : (
            <>
              <View style={styles.shareMapPreview}>
                <MapView style={StyleSheet.absoluteFillObject} initialRegion={tourRegion} region={tourRegion}>
                  <Polyline coordinates={tourB.fullRouteCoordinates} strokeColor={colors.primaryOrange} strokeWidth={5} />
                  {tourBTargets.map((target) => (
                    <Marker key={target.id} coordinate={target.coordinates} title={target.narratives[activeGuideId][activeGuideLanguage].title} />
                  ))}
                </MapView>
              </View>
              <View style={styles.routeSummaryCard}>
                <Text style={styles.routeSummaryTitle}>{t(`guide.${activeGuideId}`)} created a walk for you</Text>
                <Text style={styles.routeSummaryMeta}>4 stops - {measurements.distance(2300)} - 52 min</Text>
              </View>
              <View style={styles.completedList}>
                {tourBTargets.map((target) => (
                  <View key={target.id} style={styles.completedRow}>
                    <Text style={styles.completedCheck}>{target.sequence}</Text>
                    <Text style={styles.completedName}>{target.narratives[activeGuideId][activeGuideLanguage].title}</Text>
                  </View>
                ))}
              </View>
              <TouchableOpacity style={[styles.completionButton, styles.completionButtonPrimary]} onPress={() => {
                setSharePreviewOpen(false);
                startTour();
              }}>
                <Text style={styles.completionButtonPrimaryText}>Start Tour</Text>
              </TouchableOpacity>
            </>
          )}
          <TouchableOpacity style={styles.completionButton} onPress={() => setSharePreviewOpen(false)}>
            <Text style={styles.completionButtonText}>Preview Route</Text>
          </TouchableOpacity>
          <TouchableOpacity style={styles.modalPlainButton} onPress={() => setSharePreviewOpen(false)}>
            <Text style={styles.completionButtonText}>Close</Text>
          </TouchableOpacity>
        </ScrollView>
      </Modal>

      <Modal transparent visible={Boolean(routeSaveModal)} animationType="fade">
        <View style={styles.saveModalBackdrop}>
          <View style={styles.saveModalCard}>
            <Text style={styles.saveModalIcon}>{routeSaveModal === 'saved' ? '✓' : '▣'}</Text>
            <Text style={styles.saveModalTitle}>
              {routeSaveModal === 'saved' ? t('tour.routeSaved') : t('tour.saveRequiresAccount')}
            </Text>
            <TouchableOpacity
              style={[styles.completionButton, styles.completionButtonPrimary]}
              onPress={() => {
                if (routeSaveModal === 'saved') {
                  setRouteSaveModal(null);
                  return;
                }
                setRouteSaveModal(null);
                navigation.navigate('Login' as never);
              }}
            >
              <Text style={styles.completionButtonPrimaryText}>
                {routeSaveModal === 'saved' ? t('common.ready') : t('settings.signIn')}
              </Text>
            </TouchableOpacity>
            {routeSaveModal === 'guest' && (
              <>
                <TouchableOpacity style={styles.completionButton} onPress={() => navigation.navigate('Login' as never)}>
                  <Text style={styles.completionButtonText}>{t('settings.signInSignUp')}</Text>
                </TouchableOpacity>
                <TouchableOpacity style={styles.modalPlainButton} onPress={() => setRouteSaveModal(null)}>
                  <Text style={styles.completionButtonText}>{t('tour.notNow')}</Text>
                </TouchableOpacity>
              </>
            )}
          </View>
        </View>
      </Modal>
    </>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.background },
  content: {
    paddingHorizontal: spacing.lg,
    paddingBottom: 40,
  },
  screenTitle: {
    ...typography.title,
    color: colors.foreground,
    marginBottom: spacing.md,
  },
  modeRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 12, marginBottom: 20 },
  modeChip: {
    paddingVertical: 10,
    paddingHorizontal: 14,
    borderRadius: radius.pill,
    backgroundColor: colors.surfaceMuted,
    flexShrink: 1,
  },
  modeChipActive: { backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.primaryOrange },
  modeChipText: { color: colors.textMuted, fontSize: 16, fontWeight: '600' },
  modeChipTextActive: { color: colors.primaryOrange },
  exploreStage: {
    overflow: 'hidden',
    borderRadius: radius.xl,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surfaceMuted,
    marginBottom: spacing.sm,
  },
  exploreTopOverlay: {
    position: 'absolute',
    top: spacing.md,
    left: spacing.md,
    right: spacing.md,
    zIndex: 20,
    gap: spacing.sm,
  },
  areaChip: {
    alignSelf: 'flex-start',
    overflow: 'hidden',
    paddingVertical: 10,
    paddingHorizontal: 14,
    borderRadius: radius.pill,
    backgroundColor: 'rgba(255,255,255,0.92)',
    color: colors.foreground,
    fontSize: 14,
    lineHeight: 18,
    fontWeight: '700',
  },
  modeRowCompact: {
    alignSelf: 'flex-start',
    flexDirection: 'row',
    gap: spacing.xs,
    padding: 4,
    borderRadius: radius.pill,
    backgroundColor: 'rgba(243,240,234,0.9)',
  },
  modeChipCompact: {
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: spacing.md,
    borderRadius: radius.pill,
  },
  modeChipCompactActive: {
    borderWidth: 1,
    borderColor: colors.primaryOrange,
    backgroundColor: colors.surface,
  },
  modeChipCompactText: { color: colors.textMuted, fontSize: 16, lineHeight: 20, fontWeight: '700' },
  modeChipCompactTextActive: { color: colors.primaryOrange },
  exploreGuideCapsule: {
    position: 'absolute',
    left: spacing.md,
    right: spacing.md,
    bottom: spacing.md,
    zIndex: 25,
    minHeight: 204,
    alignItems: 'stretch',
    gap: spacing.md,
    padding: spacing.md,
    borderRadius: radius.xl,
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.72)',
    backgroundColor: 'rgba(255,255,255,0.95)',
    shadowColor: colors.foreground,
    shadowOffset: { width: 0, height: 12 },
    shadowOpacity: 0.14,
    shadowRadius: 26,
    elevation: 8,
  },
  capsuleHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
  },
  capsuleGuideName: { ...typography.body, color: colors.foreground, fontWeight: '700' },
  capsuleBody: { ...typography.body, color: colors.foreground },
  routeMetaText: { ...typography.caption, color: colors.textMuted, marginTop: spacing.xs },
  capsuleActions: { gap: spacing.sm, alignItems: 'stretch' },
  capsuleSecondaryButton: {
    minHeight: 40,
    justifyContent: 'center',
    paddingHorizontal: spacing.md,
    borderRadius: radius.pill,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
  },
  capsuleSecondaryText: { ...typography.caption, color: colors.foreground, textAlign: 'center' },
  contextSurface: {
    marginTop: spacing.md,
    gap: spacing.md,
  },
  contextTitle: {
    ...typography.body,
    fontWeight: '600',
    color: colors.foreground,
  },
  cityExplorerCard: {
    marginTop: spacing.md,
    flexDirection: 'row',
    gap: spacing.md,
    alignItems: 'center',
    padding: spacing.md,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
  },
  cityExplorerGuide: {
    width: 72,
    height: 72,
    borderRadius: 36,
  },
  cityExplorerText: { flex: 1 },
  passiveMapWrap: {
    height: 360,
    borderRadius: radius.lg,
    overflow: 'hidden',
    borderWidth: 1,
    borderColor: colors.border,
    marginBottom: spacing.md,
  },
  mapWrap: {
    borderRadius: radius.lg,
    overflow: 'hidden',
    borderWidth: 1,
    borderColor: colors.border,
    marginBottom: spacing.md,
  },
  mapInfoOverlay: {
    position: 'absolute',
    left: spacing.md,
    right: spacing.md,
    bottom: spacing.md,
    gap: spacing.sm,
    padding: spacing.md,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.48)',
    backgroundColor: 'rgba(255,253,248,0.56)',
    shadowColor: colors.foreground,
    shadowOffset: { width: 0, height: 14 },
    shadowOpacity: 0.12,
    shadowRadius: 26,
    elevation: 9,
    zIndex: 30,
  },
  tourHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  guidedTopOverlay: {
    position: 'absolute',
    top: spacing.md,
    left: spacing.md,
    right: spacing.md,
    zIndex: 24,
    alignItems: 'center',
    gap: spacing.sm,
  },
  guidedTopChip: {
    overflow: 'hidden',
    maxWidth: '100%',
    paddingVertical: 10,
    paddingHorizontal: 14,
    borderRadius: radius.pill,
    backgroundColor: 'rgba(255,255,255,0.94)',
    color: colors.foreground,
    fontSize: 14,
    lineHeight: 18,
    fontWeight: '700',
    textAlign: 'center',
  },
  guidedStopChip: {
    overflow: 'hidden',
    paddingVertical: 8,
    paddingHorizontal: 12,
    borderRadius: radius.pill,
    backgroundColor: 'rgba(255,255,255,0.88)',
    color: colors.foreground,
    fontSize: 13,
    lineHeight: 17,
    fontWeight: '600',
  },
  guidedGuideAvatar: {
    width: 56,
    height: 56,
    borderRadius: 28,
    backgroundColor: colors.surfaceMuted,
  },
  tourInfoText: { flex: 1 },
  currentObjectLabel: {
    ...typography.caption,
    color: colors.textMuted,
    marginBottom: 2,
  },
  mapMetrics: { gap: 2 },
  controlsRow: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  completionBox: { gap: spacing.sm, marginTop: spacing.sm },
  approachBox: {
    marginTop: spacing.sm,
    padding: spacing.sm,
    borderRadius: radius.sm,
    backgroundColor: 'rgba(244,240,232,0.62)',
  },
  controlButton: {
    minWidth: 72,
    paddingVertical: 8,
    paddingHorizontal: spacing.sm,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(244,240,232,0.86)',
  },
  controlButtonPrimary: { backgroundColor: colors.primaryOrange },
  controlButtonText: {
    ...typography.caption,
    color: colors.foreground,
  },
  controlButtonTextPrimary: {
    color: colors.surface,
  },
  compactPauseButton: {
    width: 44,
    height: 44,
    borderRadius: radius.md,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(255,253,248,0.86)',
    shadowColor: colors.foreground,
    shadowOffset: { width: 0, height: 8 },
    shadowOpacity: 0.1,
    shadowRadius: 14,
    elevation: 5,
  },
  compactPauseText: { ...typography.label, color: colors.foreground },
  completionScreen: {
    padding: spacing.md,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
    gap: spacing.md,
    alignItems: 'stretch',
  },
  completionReward: {
    alignSelf: 'center',
    width: 128,
    height: 128,
    borderRadius: 64,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.primaryOrangeLight,
  },
  completionRewardIcon: {
    overflow: 'hidden',
    width: 56,
    height: 56,
    borderRadius: 28,
    backgroundColor: colors.primaryOrange,
    color: colors.surface,
    fontSize: 32,
    lineHeight: 56,
    textAlign: 'center',
    fontWeight: '700',
  },
  completionTitle: {
    ...typography.title,
    color: colors.foreground,
    fontSize: 28,
    lineHeight: 34,
    textAlign: 'center',
  },
  completionSubtitle: { ...typography.body, color: colors.textMuted, textAlign: 'center' },
  completionMetricRow: {
    flexDirection: 'row',
    gap: spacing.sm,
  },
  completionMetricCard: {
    flex: 1,
    minHeight: 76,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.md,
    backgroundColor: colors.surfaceMuted,
  },
  completionMetricValue: { ...typography.body, color: colors.foreground, fontWeight: '700' },
  completionMetricLabel: { ...typography.caption, color: colors.textMuted, marginTop: spacing.xs },
  completionGuideNote: {
    gap: spacing.xs,
    padding: spacing.md,
    borderRadius: radius.md,
    backgroundColor: 'rgba(244,240,232,0.7)',
  },
  completionGuideName: { ...typography.caption, color: colors.textMuted },
  completionGuideText: { ...typography.body, color: colors.foreground },
  completedList: {
    gap: spacing.sm,
    padding: spacing.md,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.background,
  },
  completedRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  completedCheck: { color: '#34C759', fontSize: 16, fontWeight: '700' },
  completedName: { ...typography.caption, color: colors.foreground, flex: 1 },
  completionButton: {
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.md,
    borderRadius: radius.md,
    backgroundColor: colors.surfaceMuted,
    alignItems: 'center',
  },
  completionButtonPrimary: { backgroundColor: colors.primaryOrange },
  completionButtonText: { ...typography.caption, color: colors.foreground },
  completionButtonPrimaryText: { ...typography.caption, color: colors.surface },
  saveModalBackdrop: {
    flex: 1,
    justifyContent: 'center',
    padding: spacing.lg,
    backgroundColor: 'rgba(28,28,30,0.38)',
  },
  saveModalCard: {
    gap: spacing.md,
    padding: spacing.lg,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.62)',
    backgroundColor: 'rgba(255,253,248,0.9)',
  },
  saveModalIcon: { fontSize: 36, textAlign: 'center', color: colors.foreground },
  saveModalTitle: { ...typography.label, color: colors.foreground, textAlign: 'center' },
  modalPlainButton: { alignItems: 'center', paddingVertical: spacing.sm },
  settingsTrigger: { marginBottom: 12 },
  settingsTriggerText: { color: colors.foreground, fontSize: 14 },
  settingsBox: {
    backgroundColor: colors.surface,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    padding: spacing.md,
    marginBottom: 20,
  },
  settingsLabel: { color: colors.textMuted, fontSize: 12, marginBottom: 8 },
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 12 },
  chip: {
    paddingVertical: 6,
    paddingHorizontal: 12,
    borderRadius: radius.pill,
    backgroundColor: colors.surfaceMuted,
  },
  chipActive: { backgroundColor: colors.primaryOrange },
  chipText: { color: colors.textMuted, fontSize: 12 },
  chipTextActive: { color: colors.surface },
  row: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginTop: 8 },
  panelWrap: { marginTop: spacing.md },
  playingLabel: { marginTop: 12, color: colors.textMuted, fontSize: 14 },
  motionLabel: { marginTop: 8, color: colors.textMuted, fontSize: 12 },
  errorText: { marginBottom: spacing.md, color: colors.danger, fontSize: 13 },
  warnText: { marginTop: 8, color: colors.warning, fontSize: 12 },
  benchmarkFab: {
    position: 'absolute',
    right: spacing.md,
    zIndex: 45,
    width: 48,
    height: 48,
    borderRadius: 24,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: colors.foreground,
    backgroundColor: colors.surface,
  },
  benchmarkFabText: { ...typography.caption, color: colors.foreground, fontWeight: '800' },
  benchmarkBackdrop: {
    flex: 1,
    justifyContent: 'flex-end',
    backgroundColor: 'rgba(20,20,20,0.28)',
  },
  benchmarkSheet: {
    maxHeight: '82%',
    gap: spacing.md,
    paddingTop: spacing.lg,
    paddingHorizontal: spacing.lg,
    borderTopLeftRadius: radius.xl,
    borderTopRightRadius: radius.xl,
    backgroundColor: colors.background,
  },
  benchmarkHeader: { flexDirection: 'row', alignItems: 'flex-start', gap: spacing.md },
  benchmarkHeaderCopy: { flex: 1, gap: spacing.xs },
  benchmarkCloseButton: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
  },
  benchmarkCloseText: { color: colors.foreground, fontSize: 28, lineHeight: 30 },
  benchmarkMeta: { ...typography.caption, color: colors.textMuted },
  benchmarkSectionTitle: { ...typography.label, color: colors.foreground },
  benchmarkChoiceRow: { flexDirection: 'row', gap: spacing.sm },
  benchmarkChoiceButton: {
    flex: 1,
    minHeight: 48,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
  },
  benchmarkChoiceButtonSelected: {
    borderColor: colors.primaryOrange,
    backgroundColor: colors.primaryOrangeLight,
  },
  benchmarkChoiceText: { ...typography.body, color: colors.foreground, fontWeight: '700' },
  benchmarkChoiceTextSelected: { color: colors.primaryOrange },
  benchmarkScenarioRow: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  benchmarkScenarioButton: {
    minWidth: 48,
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
  },
  benchmarkScenarioButtonSelected: { borderColor: colors.primaryOrange, borderWidth: 2 },
  benchmarkScenarioText: { ...typography.caption, color: colors.foreground, fontWeight: '700' },
  benchmarkSummaryCard: {
    gap: spacing.xs,
    padding: spacing.md,
    borderRadius: radius.md,
    backgroundColor: colors.surfaceMuted,
  },
  benchmarkSummaryText: { ...typography.body, color: colors.foreground, fontWeight: '700' },
  benchmarkPrimaryButton: {
    minHeight: 52,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.md,
    backgroundColor: colors.primaryOrange,
  },
  benchmarkPrimaryText: { ...typography.body, color: colors.surface, fontWeight: '700' },
  benchmarkSecondaryButton: {
    minHeight: 48,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
  },
  benchmarkSecondaryText: { ...typography.caption, color: colors.foreground, fontWeight: '700' },
  benchmarkStatusText: { ...typography.caption, color: colors.foreground },
  aheadDebugPanel: {
    gap: spacing.xs,
    padding: spacing.md,
    marginTop: spacing.md,
    marginBottom: spacing.md,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
  },
  exploreAheadPanel: {
    position: 'absolute',
    left: spacing.md,
    right: spacing.md,
    top: 132,
    zIndex: 24,
    gap: spacing.xs,
    padding: spacing.md,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: 'rgba(255,255,255,0.94)',
  },
  aheadDebugTitle: { ...typography.body, color: colors.foreground, fontWeight: '700', flex: 1 },
  aheadDebugText: { ...typography.caption, color: colors.foreground },
  aheadDebugSelected: { ...typography.body, color: colors.primaryOrange, fontWeight: '700' },
  aheadDebugMuted: { ...typography.caption, color: colors.textMuted },
  smallDebugButton: {
    minHeight: 44,
    paddingHorizontal: spacing.sm,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.pill,
    backgroundColor: colors.primaryOrange,
  },
  smallDebugButtonDisabled: { opacity: 0.56 },
  benchmarkButtonSelected: { borderWidth: 3, borderColor: colors.foreground },
  smallDebugButtonText: { ...typography.caption, color: colors.surface, fontWeight: '700' },
  previewButton: {
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: spacing.md,
    borderRadius: radius.pill,
    backgroundColor: colors.primaryOrange,
  },
  previewButtonText: { ...typography.body, color: colors.surface, fontWeight: '700', textAlign: 'center' },
  secondaryRouteButton: {
    minHeight: 44,
    marginTop: spacing.sm,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.pill,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
  },
  secondaryRouteButtonText: { ...typography.caption, color: colors.foreground },
  modalScreen: { flex: 1, backgroundColor: colors.background },
  modalContent: { paddingHorizontal: spacing.lg, paddingBottom: 64, gap: spacing.md },
  modalTitle: { ...typography.title, color: colors.foreground, fontSize: 30, lineHeight: 36 },
  modalSubtitle: { ...typography.body, color: colors.textMuted },
  sectionHeading: { ...typography.label, color: colors.foreground },
  preferenceGuideRow: { flexDirection: 'row', gap: spacing.sm },
  preferenceGuideCard: {
    flex: 1,
    minHeight: 190,
    padding: spacing.sm,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
    position: 'relative',
  },
  preferenceGuideCardSelected: {
    borderWidth: 2,
    borderColor: colors.primaryOrange,
    backgroundColor: colors.primaryOrangeLight,
  },
  preferenceGuideImage: { width: 76, height: 76, borderRadius: 38, marginBottom: spacing.sm },
  preferenceGuideName: { ...typography.body, color: colors.foreground, fontWeight: '600' },
  preferenceGuideRole: { ...typography.caption, color: colors.textMuted, marginTop: 2 },
  preferenceCheck: {
    position: 'absolute',
    top: spacing.sm,
    right: spacing.sm,
    overflow: 'hidden',
    width: 24,
    height: 24,
    borderRadius: 12,
    color: colors.surface,
    backgroundColor: colors.primaryOrange,
    textAlign: 'center',
    lineHeight: 24,
    fontWeight: '700',
  },
  preferenceHint: { ...typography.caption, color: colors.warning },
  languageRow: { flexDirection: 'row', gap: spacing.sm },
  languageButton: {
    flex: 1,
    minHeight: 48,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.pill,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
  },
  languageButtonActive: {
    borderColor: colors.primaryOrange,
    backgroundColor: colors.primaryOrangeLight,
  },
  languageButtonText: { ...typography.body, color: colors.foreground },
  languageButtonTextActive: { color: colors.primaryOrange, fontWeight: '600' },
  routeSummaryCard: {
    padding: spacing.md,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
  },
  routeSummaryTitle: { ...typography.body, color: colors.foreground, fontWeight: '600' },
  routeSummaryMeta: { ...typography.caption, color: colors.textMuted, marginTop: spacing.xs },
  transcriptBody: { ...typography.body, color: colors.foreground },
  shareMapPreview: {
    height: 360,
    borderRadius: radius.lg,
    overflow: 'hidden',
    borderWidth: 1,
    borderColor: colors.border,
  },
  routeUnavailableCard: {
    minHeight: 220,
    justifyContent: 'center',
    gap: spacing.sm,
    padding: spacing.lg,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
  },
});
