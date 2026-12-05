import React from 'react';
import { Text, View, Pressable } from 'react-native';
import { useTranslation } from 'react-i18next';
import { NotificationPreferences } from '../../../services/api';
import { styles } from './styles';
export function SchedulingSection({ p, saving, change, timeRow }: any) {
  const { t } = useTranslation();
  return <View style={styles.section}><Text accessibilityRole="header" style={styles.heading}>{t('notificationPreferences.reminderTiming')}</Text><Text style={styles.hint}>{t('notificationPreferences.notScheduled')}</Text>{timeRow(t('notificationPreferences.preferredTime'), p.preferredTime, 'preferredTime')}<Text style={styles.rowLabel}>{t('notificationPreferences.days')}</Text><View style={styles.days}>{Array.from({ length: 7 }, (_, day) => { const label = t(`notificationPreferences.dayNames.${day}`); const selected = p.reminderDays.includes(day); return <Pressable key={day} accessibilityRole="checkbox" accessibilityLabel={label} accessibilityState={{ checked: selected, disabled: saving }} disabled={saving} onPress={() => change((current: NotificationPreferences) => ({ ...current, reminderDays: selected ? current.reminderDays.filter(d => d !== day) : [...current.reminderDays, day].sort((a, b) => a - b) }))} style={[styles.day, selected && styles.daySelected]}><Text style={selected ? styles.daySelectedText : undefined}>{label}</Text></Pressable>; })}</View></View>;
}
