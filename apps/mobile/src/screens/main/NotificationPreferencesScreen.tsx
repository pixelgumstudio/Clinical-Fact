import React, { useCallback, useEffect, useState } from 'react';
import { Alert, ActivityIndicator, AppState, Linking, Modal, Platform, Pressable, ScrollView, Text, View } from 'react-native';
import DateTimePicker from '@react-native-community/datetimepicker';
import * as Notifications from 'expo-notifications';
import { useFocusEffect, useNavigation, usePreventRemove } from '@react-navigation/native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Button, Icon, theme } from '@clinicalfact/design-system';
import { useTranslation } from 'react-i18next';
import notificationService from '../../services/notificationService';
import { useNotificationPreferences } from '../../hooks/useNotificationPreferences';
import { styles } from './notificationPreferences/styles';
import { CategorySection, ToggleRow } from './notificationPreferences/CategorySection';
import { PermissionSection } from './notificationPreferences/PermissionSection';
import { QuietHoursSection } from './notificationPreferences/QuietHoursSection';
import { SchedulingSection } from './notificationPreferences/SchedulingSection';

type TimeField = 'start' | 'end' | 'preferredTime';
const toDate = (value: string) => { const d = new Date(); const [h, m] = value.split(':').map(Number); d.setHours(h, m, 0, 0); return d; };
const toTime = (value: Date) => `${String(value.getHours()).padStart(2, '0')}:${String(value.getMinutes()).padStart(2, '0')}`;

export const NotificationPreferencesScreen = () => {
  const { t } = useTranslation();
  const navigation = useNavigation();
  const { preferences: p, loading, saving, dirty, error, saved, change, save, load } = useNotificationPreferences();
  usePreventRemove(dirty || saving, ({ data }) => { if (saving) return; Alert.alert(t('notificationPreferences.discardTitle'), t('notificationPreferences.discardBody'), [{ text: t('notificationPreferences.cancel'), style: 'cancel' }, { text: t('notificationPreferences.discard'), style: 'destructive', onPress: () => navigation.dispatch(data.action) }]); });
  const [permission, setPermission] = useState('unknown');
  const [canAsk, setCanAsk] = useState(false);
  const [permissionError, setPermissionError] = useState(false);
  const [picker, setPicker] = useState<TimeField | null>(null);
  const [pickerValue, setPickerValue] = useState(new Date());
  const deviceZone = (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch { return ''; } })();
  const refreshPermission = useCallback(async () => {
    try { const result = await Notifications.getPermissionsAsync(); setPermission(result.status); setCanAsk(result.canAskAgain); setPermissionError(false); }
    catch { setPermission('unknown'); setPermissionError(true); }
  }, []);
  useFocusEffect(useCallback(() => { void refreshPermission(); }, [refreshPermission]));
  useEffect(() => { const listener = AppState.addEventListener('change', state => { if (state === 'active') void refreshPermission(); }); return () => listener.remove(); }, [refreshPermission]);
  const setTime = (field: TimeField, date: Date) => change(current => field === 'preferredTime' ? { ...current, preferredTime: toTime(date) } : { ...current, quietHours: { ...current.quietHours, [field]: toTime(date) } });
  const openTime = (field: TimeField, value: string) => { setPickerValue(toDate(value)); setPicker(field); };
  const validZone = (() => { if (!p?.quietHours.timeZone || p.quietHours.timeZone !== p.quietHours.timeZone.trim() || /^(?:[+-]|GMT[+-]|UTC[+-])/i.test(p.quietHours.timeZone)) return false; try { new Intl.DateTimeFormat('en', { timeZone: p.quietHours.timeZone.trim() }); return true; } catch { return false; } })();
  const button = (label: string, action: () => void, disabled = false) => <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled }} disabled={disabled} onPress={action} style={[styles.action, disabled && styles.disabled]}><Text style={styles.actionText}>{label}</Text></Pressable>;
  const row = (label: string, value: boolean, onValueChange: (v: boolean) => void) => <ToggleRow label={label} value={value} onChange={onValueChange} disabled={saving} />;
  const timeRow = (label: string, value: string, field: TimeField) => <View style={styles.row}><Text style={styles.rowLabel}>{label}</Text>{button(`${label}: ${value}`, () => openTime(field, value), saving)}</View>;
  const permissionLabel = permission === 'granted' ? t('notificationPreferences.permissionGranted') : permission === 'denied' ? t('notificationPreferences.permissionDenied') : permission === 'undetermined' ? t('notificationPreferences.permissionUndetermined') : t('notificationPreferences.permissionUnknown');
  return <SafeAreaView style={styles.container} edges={['top', 'bottom']}>
    <View style={styles.header}><Pressable accessibilityRole="button" accessibilityLabel={t('notificationPreferences.back')} onPress={() => navigation.goBack()} style={styles.back}><Icon name="backFill" size={24} color={theme.colors.grey[600]} /></Pressable><Text accessibilityRole="header" style={styles.title}>{t('notificationPreferences.title')}</Text></View>
    <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
      {loading && !p ? <><ActivityIndicator /><Text>{t('notificationPreferences.loading')}</Text></> : null}
      {error === 'load' ? <><Text accessibilityRole="alert" style={styles.error}>{t('notificationPreferences.loadError')}</Text>{button(t('notificationPreferences.retry'), () => void load())}</> : null}
      {p && <>
        <PermissionSection permissionLabel={permissionLabel} permissionError={permissionError} setPermissionError={setPermissionError} permission={permission} canAsk={canAsk} refreshPermission={refreshPermission} button={button} />
        <CategorySection p={p} saving={saving} change={change} />
        <QuietHoursSection p={p} saving={saving} change={change} timeRow={timeRow} validZone={validZone} deviceZone={deviceZone} button={button} row={row} />
        <SchedulingSection p={p} saving={saving} change={change} timeRow={timeRow} />
        {error === 'save' && <Text accessibilityRole="alert" style={styles.error}>{t('notificationPreferences.saveError')}</Text>}{saved && <Text accessibilityLiveRegion="polite">{t('notificationPreferences.saved')}</Text>}{dirty && <Text>{t('notificationPreferences.unsaved')}</Text>}
        <Button onPress={() => void save()} disabled={!dirty || saving || !validZone}>{saving ? t('notificationPreferences.saving') : t('notificationPreferences.save')}</Button>
      </>}
    </ScrollView>
    {picker && Platform.OS === 'android' && <DateTimePicker value={pickerValue} mode="time" is24Hour onChange={(event, date) => { const field = picker; setPicker(null); if (event.type === 'set' && date) setTime(field, date); }} />}
    {picker && Platform.OS !== 'android' && <Modal transparent animationType="slide" onRequestClose={() => setPicker(null)}><View style={styles.overlay}><View style={styles.picker}><DateTimePicker value={pickerValue} mode="time" display="spinner" is24Hour onChange={(_, date) => { if (date) setPickerValue(date); }} />{button(t('notificationPreferences.done'), () => { setTime(picker, pickerValue); setPicker(null); })}{button(t('notificationPreferences.cancel'), () => setPicker(null))}</View></View></Modal>}
  </SafeAreaView>;
};
