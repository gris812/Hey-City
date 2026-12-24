import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { AppState, Modal, Pressable, StyleSheet, Text, View } from 'react-native';
import { Audio } from 'expo-av';
import type { FactMode, FactReason, FactStatus, ListeningPair } from '@heycity/shared';
import { apiFetch } from '../../api/client';
import { config } from '../../config';
import { colors } from '../../theme';
import { acceptRevision, listenTrial, parked, trialLink, type TrialLink } from './storyTrial';
import { resolveVoiceSampleUrl } from '../guides/voiceSampleUrl';

const messages: Record<FactReason, [string, string]> = {
  off: ['Эксперимент отключён', 'Experiment disabled'],
  credentials: ['Нет доступа к Jev', 'No Jev access'],
  expired: ['Период теста истёк', 'Trial expired'],
  budget: ['Лимит исчерпан или не задан', 'Limit unavailable or reached'],
  backoff: ['Пауза после ошибки', 'Waiting after error'],
  timeout: ['Jev не ответил вовремя', 'Jev timed out'],
  provider: ['Jev недоступен', 'Jev unavailable'],
  invalid: ['Неполный ответ Jev', 'Invalid Jev response'],
  sparse: ['Мало фактов для выбора', 'Too few facts to rank'],
  continuation: ['Продолжение рассказа', 'Story continuation'],
  ineligible: ['Нет подходящей пары', 'No eligible pair'],
  pending: ['Ожидание нового рассказа', 'Waiting for a new story'],
  incompatible: ['Нет связи или несовместимая версия', 'Offline or incompatible version'],
  audio: ['Аудио недоступно', 'Audio unavailable'],
};
const name = (mode: FactMode) => (mode === 'jev' ? 'Jev 1.16' : 'Standard');
function button(label: string, press: () => void, disabled = false, selected = false) {
  return (
    <Pressable
      key={label}
      accessibilityRole="button"
      accessibilityState={{ disabled, selected }}
      disabled={disabled}
      onPress={press}
      style={[s.button, selected && s.active, disabled && s.disabled]}
    >
      <Text style={[s.label, selected && s.white]}>{label}</Text>
    </Pressable>
  );
}

type Props = { ru: boolean; onPreview: (open: boolean) => void };
export function StoryComparison({ ru, onPreview }: Props) {
  const link = useSyncExternalStore(listenTrial, trialLink, trialLink);
  return link ? (
    <Panel onPreview={onPreview} key={link.id} ru={ru} link={link} />
  ) : (
    <Text style={s.note}>
      {ru ? 'Сравнение рассказов доступно после запуска прогулки.' : 'Start exploring to compare stories.'}
    </Text>
  );
}
function Panel({ ru, link, onPreview }: Props & { link: TrialLink }) {
  const [info, setInfo] = useState<FactStatus>();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<FactReason>();
  const [ready, setReady] = useState(false);
  const [open, setOpen] = useState(false);
  const [pair, setPair] = useState<ListeningPair>();
  const [playing, setPlaying] = useState<number>();
  const [heard, setHeard] = useState(0);
  const [vote, setVote] = useState<number>();
  const [saved, setSaved] = useState<boolean>();
  const choose = (choice: number) => {
    if (heard !== 3 || !pair || !active() || !link.hold || vote != null) return;
    setVote(choice);
    const controller = request.current;
    void apiFetch<{ recorded: boolean }>('/sessions/story-comparison', {
      method: 'POST',
      body: {
        sessionId: link.id,
        sha: config.buildSha,
        revision: link.revision,
        action: 'vote',
        id: pair.id,
        choice,
      },
    }).then(
      (r) => {
        if (request.current === controller) setSaved(r.recorded);
      },
      () => {
        if (request.current === controller) setSaved(false);
      },
    );
  };
  const sound = useRef<Audio.Sound | undefined>(undefined);
  const generation = useRef(0);
  const request = useRef<AbortController | undefined>(undefined);
  const updating = useRef<AbortController | undefined>(undefined);
  const active = () => parked(link) && AppState.currentState === 'active';
  const post = <T,>(action: string, mode?: FactMode, signal?: AbortSignal) =>
    apiFetch<T>('/sessions/story-comparison', {
      method: 'POST',
      signal,
      body: { action, sessionId: link.id, revision: link.revision, mode, sha: config.buildSha },
    });
  const stop = async () => {
    ++generation.current;
    const prior = sound.current;
    sound.current = undefined;
    setPlaying(undefined);
    if (prior) await prior.unloadAsync().catch(() => {});
  };
  const close = () => {
    request.current?.abort();
    link.hold = false;
    onPreview(false);
    void stop();
    setOpen(false);
    setPair(undefined);
  };
  const refresh = async (mode?: FactMode) => {
    if ((updating.current && !mode) || trialLink() !== link || (mode && !active())) return;
    updating.current?.abort();
    if (mode) {
      setBusy(true);
      setProblem(undefined);
    }
    const controller = new AbortController();
    updating.current = controller;
    const timer = setTimeout(() => controller.abort(), 6000);
    try {
      const status = await post<FactStatus>(mode ? 'select' : 'status', mode, controller.signal);
      if (updating.current === controller && acceptRevision(link, status.revision)) {
        setInfo(status);
        setReady(active() && status.parked);
        setProblem((p) => (p === 'incompatible' ? undefined : p));
      }
    } catch {
      if (updating.current !== controller) return;
      setReady(false);
      setProblem('incompatible');
    } finally {
      clearTimeout(timer);
      if (updating.current === controller) {
        updating.current = undefined;
        setBusy(false);
      }
    }
  };
  useEffect(() => {
    void refresh();
    const check = setInterval(() => {
      if (!active()) setReady(false);
      if (link.hold && (!active() || link.busy())) close();
    }, 500);
    const poll = setInterval(() => {
      if (!link.hold && AppState.currentState === 'active') void refresh();
    }, 7000);
    const listener = AppState.addEventListener('change', (state) => {
      if (state !== 'active') close();
      else void refresh();
    });
    return () => {
      clearInterval(check);
      clearInterval(poll);
      listener.remove();
      updating.current?.abort();
      updating.current = undefined;
      close();
    };
  }, [link]);

  const compare = async () => {
    if (!active() || link.busy() || link.hold) return;
    link.hold = true;
    onPreview(true);
    setOpen(true);
    setSaved(undefined);
    setHeard(0);
    setVote(undefined);
    setProblem(undefined);
    const controller = new AbortController();
    request.current = controller;
    try {
      const response = await post<{ pair?: ListeningPair; reason?: FactReason }>(
        'pair',
        undefined,
        controller.signal,
      );
      if (controller.signal.aborted) return;
      if (!response.pair || !active() || link.busy()) {
        setProblem(response.reason ?? 'ineligible');
        close();
        return;
      }
      setPair(response.pair);
    } catch {
      if (!controller.signal.aborted) {
        setProblem('audio');
        close();
      }
    }
  };
  const play = async (index: number) => {
    if (!pair || !active() || link.busy()) return;
    const stopping = stop();
    const ticket = generation.current;
    await stopping;
    const valid = () => ticket === generation.current && link.hold && active() && !link.busy();
    if (!valid()) return;
    setPlaying(index);
    try {
      await Audio.setAudioModeAsync({
        allowsRecordingIOS: false,
        playsInSilentModeIOS: true,
        staysActiveInBackground: false,
      });
      if (!valid()) return;
      const uri = resolveVoiceSampleUrl(pair.samples[index], config.apiBase);
      if (!uri.startsWith(config.apiBase + '/media/')) throw new Error('Invalid preview origin');
      const loaded = await Audio.Sound.createAsync({ uri }, { shouldPlay: false }, (status) => {
        if (!valid()) return;
        if (status.isLoaded && status.didJustFinish) {
          setHeard((mask) => mask | (1 << index));
          void stop();
        }
        if (!status.isLoaded && status.error) {
          setProblem('audio');
          close();
        }
      });
      if (!valid()) {
        await loaded.sound.unloadAsync();
        return;
      }
      sound.current = loaded.sound;
      await loaded.sound.playAsync();
    } catch {
      if (valid()) {
        setProblem('audio');
        close();
      }
    }
  };
  const reason = problem ?? info?.reason;
  const canChange = ready && !busy;
  return (
    <View style={s.card}>
      <Text style={s.heading}>{ru ? 'Сравнение рассказов' : 'Story comparison'}</Text>
      <View style={s.row}>
        {(['standard', 'jev'] as const).map((mode) =>
          button(
            name(mode),
            () => void refresh(mode),
            !canChange || (mode === 'jev' && !info?.enabled),
            mode === (info?.selected ?? 'standard'),
          ),
        )}
      </View>
      <Text style={s.note}>
        {ru ? 'Выбран' : 'Selected'} · {name(info?.selected ?? 'standard')} {ru ? 'Применён' : 'Effective'} ·{' '}
        {name(info?.effective ?? 'standard')}
      </Text>
      {reason && <Text style={s.note}>{messages[reason][ru ? 0 : 1]}</Text>}
      <Text style={s.note}>
        {!ready
          ? ru
            ? 'Остановитесь и дождитесь сигнала GPS.'
            : 'Stop safely and wait for GPS.'
          : ru
            ? 'Новый режим применяется со следующего рассказа.'
            : 'Applies to the next new story.'}
      </Text>
      {info && (
        <Text style={s.small}>
          Jev {info.hits} · {ru ? 'пропуск' : 'bypass'} {info.bypasses} · {ru ? 'возврат' : 'fallback'}{' '}
          {info.fallbacks}
          {info.rankingMs != null ? ' · ' + info.rankingMs + ' ms' : ''}
          {info.cacheHit ? ' · cache' : ''}
        </Text>
      )}
      {info?.selected === 'jev' && (
        <>
          {info.lastSubject && <Text style={s.label}>{info.lastSubject}</Text>}
          {button(
            ru ? 'Сравнить два рассказа' : 'Listen to both',
            compare,
            !canChange || !info.audioAllowed || link.busy(),
          )}
          {!info.audioAllowed && (
            <Text style={s.note}>
              {ru
                ? 'Нужен завершённый рассказ и доступный лимит прослушиваний.'
                : 'Finish a story first. An audio allowance is required.'}
            </Text>
          )}
        </>
      )}
      <Modal visible={open} transparent animationType="fade" onRequestClose={close}>
        <View style={s.backdrop}>
          <View style={s.card}>
            <Text style={s.heading}>{pair?.subject ?? (ru ? 'Подготовка рассказов…' : 'Preparing stories…')}</Text>
            {pair && (
              <>
                <Text style={s.note}>
                  {ru
                    ? 'Прослушайте оба варианта до конца. Какой интереснее?'
                    : 'Listen to both in full. Which is more interesting?'}
                </Text>
                <View style={s.row}>
                  {[0, 1].map((i) =>
                    button(
                      (playing === i ? '■ ' : '▶ ') + (i ? 'B' : 'A') + (heard & (1 << i) ? ' ✓' : ''),
                      () => (playing === i ? void stop() : void play(i)),
                      false,
                      playing === i,
                    ),
                  )}
                </View>
                {heard === 3 && (
                  <View style={s.row}>
                    {['A', ru ? 'Равно' : 'Tie', 'B'].map((label, i) =>
                      button(label, () => choose(i), vote != null, vote === i),
                    )}
                  </View>
                )}
                {vote != null && (
                  <>
                    <Text style={s.note}>
                      {saved === true
                        ? ru
                          ? 'Оценка сохранена'
                          : 'Preference saved'
                        : saved === false
                          ? ru
                            ? 'Оценка не записана или уже учтена'
                            : 'Already rated or not recorded'
                          : ''}
                    </Text>
                    <Text style={s.label}>
                      {pair.standardIndex === 0 ? 'A · Standard    B · Jev 1.16' : 'A · Jev 1.16    B · Standard'}
                    </Text>
                    <Text style={s.note}>
                      {pair.sameOrder
                        ? ru
                          ? 'Порядок фактов совпал.'
                          : 'Identical fact order.'
                        : pair.sameSet
                          ? ru
                            ? 'Те же факты в другом порядке.'
                            : 'Same facts, different order.'
                          : ru
                            ? 'Набор фактов изменился.'
                            : 'Different fact sets.'}
                      {pair.sameOpening
                        ? ru
                          ? ' Первые два совпали.'
                          : ' Same opening two.'
                        : ru
                          ? ' Первые два отличаются.'
                          : ' Different opening two.'}
                    </Text>
                    <Text style={s.small}>
                      Jev {pair.rankingMs} ms{pair.scoringCacheHit ? ' · cache' : ''} · {ru ? 'кэш' : 'cache'} A/B{' '}
                      {pair.cacheHits.map((x) => (x ? '✓' : '–')).join('/')} · {ru ? 'текст' : 'text'}{' '}
                      {pair.generationMs.join('/')} ms · TTS {pair.ttsMs.join('/')} ms
                    </Text>
                  </>
                )}
              </>
            )}
            {button(ru ? 'Закрыть' : 'Close', close)}
          </View>
        </View>
      </Modal>
    </View>
  );
}
const s = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: '#0B171180', justifyContent: 'center', padding: 20 },
  card: { backgroundColor: colors.surface, borderRadius: 20, padding: 16, gap: 12, marginBottom: 16 },
  heading: { color: colors.foreground, fontSize: 19, fontWeight: '700' },
  note: { color: colors.foreground, fontSize: 14, lineHeight: 20 },
  small: { color: colors.textMuted, fontSize: 12 },
  row: { flexDirection: 'row', gap: 8 },
  button: {
    flexGrow: 1,
    minHeight: 46,
    paddingHorizontal: 12,
    borderRadius: 14,
    backgroundColor: colors.primarySoft,
    alignItems: 'center',
    justifyContent: 'center',
  },
  label: { color: colors.primary, fontSize: 16, fontWeight: '600' },
  active: { backgroundColor: colors.primary },
  white: { color: colors.surface },
  disabled: { opacity: 0.55 },
});
