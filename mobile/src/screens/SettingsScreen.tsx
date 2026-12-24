import { StoryComparison } from '../features/live/StoryComparison';
import { VoiceComparison } from '../features/guides/VoiceComparison';
import { useIsFocused } from '@react-navigation/native';
import * as Application from 'expo-application';
import { config } from '../config';
import React, { useEffect, useState } from 'react';
import {
  Alert,
  Image,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { useNavigation } from '@react-navigation/native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { getProfile, updatePrivacy } from '../api/me';
import { useAuth } from '../context/AuthContext';
import {
  guestProfileDefaults,
  shouldLoadProfile,
} from '../context/appIdentity';
import {
  supportedLocales,
  type GuidePreference,
  type SupportedLocale,
  useAppTranslation,
} from '../localization';
import { colors, radius, spacing, typography } from '../theme';
import { LocationSimulationPanel } from '../dev/locationSimulation';
import { GuideProfileModal } from '../components/explore/GuideProfileModal';
import { useGuideVoicePreview } from '../features/guides/useGuideVoicePreview';
import { guideAvatarImages, guideFullProfileImages, guideSelectionImages } from '../presentation/guideAssets';

const guideOptions: Array<{ id: GuidePreference }> = [
  { id: 'dana' },
  { id: 'arthur' },
];

const guideImages = { ...guideSelectionImages, dana: guideAvatarImages.dana };

export function SettingsScreen() {
  const { identity, logout, preferences, updatePreferences } = useAuth();
  const navigation = useNavigation();
  const focused = useIsFocused();
  const insets = useSafeAreaInsets();
  const { t } = useAppTranslation();
  const [historyEnabled, setHistoryEnabled] = useState(guestProfileDefaults.historyEnabled);
  const [loading, setLoading] = useState(false);
  const [guideProfileOpen, setGuideProfileOpen] = useState<GuidePreference | null>(null);
  const [storyPreview, setStoryPreview] = useState(false);
  const voicePreview = useGuideVoicePreview({
    language: preferences.guideLanguage,
    guestId: identity.status === 'guest' ? identity.guestId : undefined,
  });

  useEffect(() => {
    if (!shouldLoadProfile(identity)) return;
    getProfile().then((p) => setHistoryEnabled(p.historyEnabled));
  }, [identity]);

  const selectGuide = async (guide: GuidePreference) => {
    await updatePreferences({ preferredGuideId: guide });
  };

  const handleHistoryToggle = async (value: boolean) => {
    if (!shouldLoadProfile(identity)) {
      Alert.alert(t('common.account'), t('live.accountRequired'));
      return;
    }
    setLoading(true);
    try {
      await updatePrivacy(value);
      setHistoryEnabled(value);
    } catch (e) {
      Alert.alert(t('common.error'), (e as Error).message);
    } finally {
      setLoading(false);
    }
  };

  const fullGuideProfiles = {
    dana: {
      image: guideFullProfileImages.dana,
      imageResizeMode: 'contain' as const,
      name: t('guide.dana'),
      role: t('guide.danaRole'),
      body: t('guide.danaFullCopy'),
      interests: [t('guide.interest.hiddenGems'), t('guide.interest.localLife'), t('guide.interest.atmosphere')],
      quote: t('guide.danaQuote'),
      chooseLabel: t('guide.chooseDana'),
      voiceGreeting:
        preferences.guideLanguage === 'ru'
          ? 'Привет! Я Dana. Я помогу замечать характер города, его людей и детали, мимо которых легко пройти.'
          : 'Hi, I’m Dana. I’ll help you notice the city’s character, its people, and the details that are easy to miss.',
    },
    arthur: {
      image: guideFullProfileImages.arthur,
      imageResizeMode: 'contain' as const,
      name: t('guide.arthur'),
      role: t('guide.arthurRole'),
      body: t('guide.arthurFullCopy'),
      interests: [t('guide.interest.history'), t('guide.interest.architecture'), t('guide.interest.context')],
      quote: t('guide.arthurQuote'),
      chooseLabel: t('guide.chooseArthur'),
      voiceGreeting:
        preferences.guideLanguage === 'ru'
          ? 'Здравствуйте. Я Arthur. Вместе мы разберёмся, как история, архитектура и решения людей сформировали город вокруг нас.'
          : 'Hello. I’m Arthur. Together we’ll see how history, architecture, and human decisions shaped the city around us.',
    },
  };

  return (
    <View style={styles.screen}>
      <ScrollView
        style={styles.container}
        contentInsetAdjustmentBehavior="never"
        nestedScrollEnabled
        alwaysBounceVertical
        showsVerticalScrollIndicator
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={[
          styles.content,
          { paddingTop: insets.top + spacing.lg, paddingBottom: insets.bottom + 120 },
        ]}
      >
        <Text style={styles.title}>{t('settings.title')}</Text>

        <View style={styles.section}>
          <Text style={styles.sectionTitle}>{t('settings.account')}</Text>
          {identity.status === 'authenticated' ? (
            <TouchableOpacity style={styles.accountButton} onPress={() => logout()}>
              <Text style={styles.accountButtonText}>{t('settings.signOut')}</Text>
            </TouchableOpacity>
          ) : (
            <TouchableOpacity style={styles.accountButton} onPress={() => navigation.navigate('Login' as never)}>
              <Text style={styles.accountButtonText}>{t('settings.signInSignUp')}</Text>
            </TouchableOpacity>
          )}
        </View>

        <View style={styles.section}>
          <Text style={styles.sectionTitle}>{t('settings.guideInterests')}</Text>
          <View style={styles.avatarRow}>
            {guideOptions.map((guide) => {
              const active = preferences.preferredGuideId === guide.id;
              return (
                <TouchableOpacity
                  key={guide.id}
                  style={[
                    styles.avatarOption,
                    guide.id === 'arthur' && styles.avatarOptionArthur,
                    active && styles.avatarOptionActive,
                  ]}
                  onPress={() => setGuideProfileOpen(guide.id)}
                  accessibilityLabel={`${t('guide.viewFullProfile')}: ${t(`guide.${guide.id}`)}`}
                  activeOpacity={0.85}
                >
                  <Image source={guideImages[guide.id]} style={styles.avatarImage} resizeMode="contain" />
                  <View style={styles.avatarNameOverlay}>
                    <Text style={styles.avatarName}>{t(`guide.${guide.id}`)}</Text>
                  </View>
                </TouchableOpacity>
              );
            })}
          </View>
        </View>

        {focused && !guideProfileOpen && config.standalonePilot && identity.status==='authenticated' &&
          <StoryComparison onPreview={setStoryPreview} ru={preferences.appLanguage==='ru'} />}
        {focused && !storyPreview && !guideProfileOpen && config.apiBase === 'https://staging-api.heycity.stolbergco.com' &&
          <VoiceComparison key={preferences.guideLanguage} language={preferences.guideLanguage} guestId={identity.status === 'guest' ? identity.guestId : undefined} />}

        <View style={styles.section}>
          <Text style={styles.sectionTitle}>{t('settings.language')}</Text>
          <Text style={styles.hint}>{t('onboarding.appLanguage')}</Text>
          <View style={styles.chipRow}>
            {supportedLocales.map((locale) => (
              <TouchableOpacity
                key={locale}
                style={[styles.chip, preferences.appLanguage === locale && styles.chipActive]}
                onPress={() => void updatePreferences({ appLanguage: locale as SupportedLocale })}
                accessibilityLabel={`${t('onboarding.appLanguage')}: ${t(`language.${locale}`)}`}
              >
                <Text style={styles.chipText}>{t(`language.${locale}`)}</Text>
              </TouchableOpacity>
            ))}
          </View>

          <Text style={styles.hint}>{t('onboarding.guideLanguage')}</Text>
          <View style={styles.chipRow}>
            {supportedLocales.map((locale) => (
              <TouchableOpacity
                key={locale}
                style={[styles.chip, preferences.guideLanguage === locale && styles.chipActive]}
                onPress={() => void updatePreferences({ guideLanguage: locale as SupportedLocale })}
                accessibilityLabel={`${t('onboarding.guideLanguage')}: ${t(`language.${locale}`)}`}
              >
                <Text style={styles.chipText}>{t(`language.${locale}`)}</Text>
              </TouchableOpacity>
            ))}
          </View>
        </View>

        <View style={styles.section}>
          <Text style={styles.sectionTitle}>{t('settings.units')}</Text>
          <View style={styles.chipRow}>
            {(['metric', 'imperial'] as const).map((measurementUnits) => (
              <TouchableOpacity key={measurementUnits} accessibilityRole="button"
                accessibilityState={{ selected: preferences.measurementUnits === measurementUnits }}
                accessibilityLabel={t(`settings.units.${measurementUnits}`)}
                style={[styles.chip, preferences.measurementUnits === measurementUnits && styles.chipActive]}
                onPress={() => void updatePreferences({ measurementUnits })}>
                <Text style={styles.chipText}>{t(`settings.units.${measurementUnits}`)}</Text>
              </TouchableOpacity>
            ))}
          </View>
        </View>

        <View style={styles.section}>
          <Text style={styles.sectionTitle}>{t('settings.audioText')}</Text>
          <Text style={styles.hint}>{t('settings.audioHint')}</Text>
          <View style={styles.row}>
            <Text style={styles.label}>{t('settings.autoplayStories')}</Text>
            <Switch value disabled />
          </View>
        </View>

        <View style={styles.section}>
          <Text style={styles.sectionTitle}>{t('settings.appLaunch')}</Text>
          <View style={styles.row}>
            <Text style={styles.label}>{t('settings.onboardingAtLaunch')}</Text>
            <Switch
              value={preferences.showOnboardingAtLaunch}
              onValueChange={(showOnboardingAtLaunch) =>
                void updatePreferences({ showOnboardingAtLaunch })
              }
            />
          </View>
        </View>

        <View style={styles.section}>
          <Text style={styles.sectionTitle}>{t('settings.historyPrivacy')}</Text>
          <View style={styles.row}>
            <Text style={styles.label}>{t('settings.saveHistory')}</Text>
            <Switch value={historyEnabled} onValueChange={handleHistoryToggle} disabled={loading} />
          </View>
          <Text style={styles.hint}>{t('settings.historyHint')}</Text>
        </View>

        <View style={styles.section}>
          <Text style={styles.sectionTitle}>{t('settings.about')}</Text>
          <Text selectable style={styles.hint}>{Application.nativeApplicationVersion ?? '1.0.0'} ({Application.nativeBuildVersion ?? 'unknown'}) · {config.buildSha.slice(0, 12)}</Text>
          <Text style={styles.hint}>Version 1.0.0</Text>
        </View>

        {__DEV__ && (
          <View style={styles.section}>
            <Text style={styles.sectionTitle}>{t('settings.developerTools')}</Text>
            <Text style={styles.buildLabel}>Native M4 corrective build</Text>
            <LocationSimulationPanel />
          </View>
        )}
      </ScrollView>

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
        }}
        onBack={() => setGuideProfileOpen(null)}
        onBackToGuides={() => setGuideProfileOpen(null)}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.background },
  container: { flex: 1, backgroundColor: colors.background },
  content: { flexGrow: 1, paddingHorizontal: spacing.lg, gap: spacing.md },
  title: { ...typography.title, color: colors.foreground, fontSize: 30, lineHeight: 36 },
  buildLabel: { ...typography.caption, color: colors.textMuted },
  section: {
    padding: spacing.sm,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
    gap: spacing.md,
  },
  sectionTitle: { ...typography.label, color: colors.foreground },
  avatarRow: { flexDirection: 'row', gap: spacing.sm },
  avatarOption: {
    flex: 1,
    alignItems: 'center',
    borderRadius: radius.md,
    borderWidth: 0,
    borderColor: colors.border,
    backgroundColor: colors.surfaceMuted,
    minHeight: 168,
    overflow: 'hidden',
    borderBottomWidth: 4,
    borderBottomColor: colors.dana,
  },
  avatarOptionActive: { borderWidth: 2, borderColor: colors.foreground, backgroundColor: colors.surface },
  avatarOptionArthur: { borderBottomColor: colors.arthur },
  avatarImage: {
    width: '100%',
    height: '100%',
    position: 'absolute',
  },
  avatarNameOverlay: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    padding: spacing.sm,
    backgroundColor: 'rgba(28,28,30,0.12)',
  },
  avatarName: { color: colors.surface, fontSize: 30, lineHeight: 34, textAlign: 'center' },
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  chip: {
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.md,
    borderRadius: radius.pill,
    backgroundColor: colors.surfaceMuted,
  },
  chipActive: { backgroundColor: colors.dana },
  chipText: { ...typography.caption, color: colors.foreground },
  row: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  label: { ...typography.body, color: colors.foreground },
  hint: { ...typography.caption, color: colors.textMuted },
  dangerButton: {
    paddingVertical: spacing.sm,
    alignItems: 'center',
    borderWidth: 1,
    borderColor: colors.danger,
    borderRadius: radius.pill,
  },
  dangerButtonText: { ...typography.caption, color: colors.danger },
  accountButton: {
    backgroundColor: colors.foreground,
    paddingVertical: spacing.md,
    borderRadius: radius.pill,
    alignItems: 'center',
  },
  accountButtonText: { ...typography.label, color: colors.surface },
});
