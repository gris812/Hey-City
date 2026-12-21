import React, { useEffect, useRef, useState } from 'react';
import { AppState, Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import * as Speech from 'expo-speech';
import samples from '../../../../server/src/services/voiceComparison.json';
import { useGuideVoicePreview } from './useGuideVoicePreview';
import { useAppTranslation, type SupportedLocale } from '../../localization';
import { colors, spacing, typography } from '../../theme';

export function VoiceComparison({language,guestId}:{language:SupportedLocale;guestId?:string}) {
  const { locale, t } = useAppTranslation();
  const ru = locale === 'ru';
  const preview = useGuideVoicePreview({language,guestId});
  const [voices,setVoices] = useState<Speech.Voice[]>([]);
  const [label,setLabel] = useState('');
  const [latency,setLatency] = useState<number>();
  const [error,setError] = useState(false);
  const generation = useRef(0);
  const started = useRef(0);
  const stop = async () => {
    generation.current++;
    setLabel('');
    setError(false);
    setLatency(undefined);
    await Promise.all([preview.stop(),Speech.stop().catch(()=>{})]);
  };
  useEffect(()=>{
    let active = true;
    if (Platform.OS === 'ios') void Speech.getAvailableVoicesAsync().then(list=>{
      if (active) setVoices(list.filter(v=>v.language.toLowerCase().startsWith(language)));
    }).catch(()=>{});
    const subscription = AppState.addEventListener('change',state=>{ if (state!=='active') void stop(); });
    return ()=>{ active=false; subscription.remove(); generation.current++; void preview.stop(); void Speech.stop().catch(()=>{}); };
  },[language,preview.stop]);
  useEffect(()=>{
    if (preview.state === 'playing') setLatency(Date.now()-started.current);
  },[preview.state]);
  const play = async (name:string, run:(ticket:number)=>void) => {
    const stopped = stop();
    const ticket = generation.current;
    await stopped;
    if (ticket !== generation.current || AppState.currentState !== 'active') return;
    started.current = Date.now();
    setLabel(name);
    run(ticket);
  };
  return <View style={styles.section}>
    <Text style={styles.heading}>{ru?'Сравнение голосов':'Compare voices'} · {language.toUpperCase()}</Text>
    <Text style={styles.text}>{samples[language]}</Text>
    {(['dana','arthur'] as const).map(guide=>
      <View style={styles.row} key={guide}>{(['current','alternative'] as const).map(variant=>{
        const name = t('guide.'+guide as 'guide.dana'|'guide.arthur') + ' · ' +
          (variant==='current' ? (ru?'сейчас':'current') : guide==='dana'?'Nova':'Ash');
        return <Pressable accessibilityRole="button" key={variant} style={styles.button}
          onPress={()=>void play(name,()=>void preview.compare(guide,variant))}><Text style={styles.link}>▶ {name}</Text></Pressable>;
      })}</View>)}
    {voices.length>0 && <ScrollView horizontal>{voices.map(v=>
      <Pressable accessibilityRole="button" style={styles.button} key={v.identifier}
        onPress={()=>void play(v.name,ticket=>Speech.speak(samples[language],{voice:v.identifier,language:v.language,
          onStart:()=>{ if (generation.current===ticket) setLatency(Date.now()-started.current); },
          onError:()=>{ if (generation.current===ticket) setError(true); },
        }))}><Text style={styles.link}>▶ iOS · {v.name} ({v.language})</Text></Pressable>
    )}</ScrollView>}
    {!!label && <Pressable accessibilityRole="button" style={styles.button} onPress={()=>void stop()}>
      <Text style={styles.text}>■ {label} · {error || preview.state==='error' ? (ru?'Ошибка':'Failed') : latency===undefined ? '…' : latency+' ms'}</Text>
    </Pressable>}
  </View>;
}
const styles = StyleSheet.create({
  section:{padding:spacing.md,backgroundColor:colors.surface,gap:spacing.sm},
  row:{flexDirection:'row',flexWrap:'wrap'},
  heading:{...typography.body,color:colors.foreground,fontWeight:'700'},
  text:{...typography.body,color:colors.foreground},
  link:{...typography.body,color:colors.primary},
  button:{minHeight:44,paddingHorizontal:spacing.sm,justifyContent:'center'},
});
