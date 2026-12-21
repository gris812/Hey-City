import React, { useEffect, useRef, useState } from 'react';
import { AppState, Linking, Platform, Pressable, StyleSheet, Switch, Text, View } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import type { NavigationAction } from '@heycity/shared';
import { useAppTranslation } from '../../localization';
import { colors, radius, spacing, typography } from '../../theme';
import { openRoute, routeApps, type RouteApp } from '../../features/live/navigationHandoff';

const key = 'heycity.routeApp.v1';
const apps = (Object.keys(routeApps) as RouteApp[]).filter(id => id !== 'apple' || Platform.OS === 'ios');

export function RouteChoice({action, onClose, safe}: {
  action:NavigationAction; onClose:()=>void; safe:()=>boolean;
}) {
  const {locale,t} = useAppTranslation();
  const ru = locale === 'ru';
  const [remember,setRemember] = useState(false);
  const [preferred,setPreferred] = useState<RouteApp>();
  const [failed,setFailed] = useState<RouteApp>();
  const [busy,setBusy] = useState(false);
  const mounted = useRef(false);
  const safety = useRef(safe);
  safety.current = safe;
  useEffect(()=>{
    mounted.current = true;
    let current = true;
    void SecureStore.getItemAsync(key).then(value=>{
      const saved = apps.find(id=>id===value);
      if (current && saved) { setPreferred(saved); setRemember(true); }
    }).catch(()=>{});
    return ()=>{ mounted.current = false; current = false; };
  },[]);
  const choose = async (id:RouteApp) => {
    if (busy) return;
    setBusy(true);
    const ok = await openRoute(action,id,Linking,()=>mounted.current && AppState.currentState==='active' && safety.current());
    if (ok) {
      await (remember ? SecureStore.setItemAsync(key,id) : SecureStore.deleteItemAsync(key)).catch(()=>{});
      if (mounted.current) onClose();
    } else if (mounted.current) { setFailed(id); setBusy(false); }
  };
  return <View style={styles.body}>
    <Text style={styles.heading}>{action.destination.name}</Text>
    <Text style={styles.text}>{ru ? 'Открыть маршрут в' : 'Open directions in'}</Text>
    {[...apps].sort((a,b)=>Number(b===preferred)-Number(a===preferred)).map(id=>
      <Pressable accessibilityRole="button" key={id} disabled={busy} onPress={()=>void choose(id)} style={styles.row}>
        <Text style={styles.link}>{routeApps[id].name}{preferred === id ? '  ✓' : ''}</Text>
      </Pressable>)}
    {failed && <Text accessibilityRole="alert" style={styles.text}>{routeApps[failed].name} · {t('walking.mapsErrorBody')}</Text>}
    <View style={styles.toggle}>
      <Text style={styles.text}>{ru ? 'Запомнить выбор' : 'Remember choice'}</Text>
      <Switch value={remember} onValueChange={setRemember} />
    </View>
    <Pressable accessibilityRole="button" style={styles.row} onPress={onClose}><Text style={styles.link}>{t('common.close')}</Text></Pressable>
  </View>;
}
const styles = StyleSheet.create({
  body:{padding:spacing.md,backgroundColor:colors.surface,borderRadius:radius.lg,gap:spacing.sm},
  heading:{...typography.body,color:colors.foreground,fontWeight:'700'},
  text:{...typography.body,color:colors.foreground,flexShrink:1},
  link:{...typography.body,color:colors.primary,fontWeight:'600'},
  row:{minHeight:44,justifyContent:'center'},
  toggle:{flexDirection:'row',alignItems:'center',justifyContent:'space-between'},
});
