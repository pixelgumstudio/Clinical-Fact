import React from 'react';
import { Pressable, Text, View } from 'react-native';
import { Switch } from '@clinicalfact/design-system';
import { useTranslation } from 'react-i18next';
import { NotificationPreferences } from '../../../services/api';
import { styles } from './styles';
type Category = 'results' | 'studyReminders' | 'learningSuggestions' | 'account' | 'productUpdates' | 'promotions';
const categories: Category[] = ['results', 'studyReminders', 'learningSuggestions', 'account', 'productUpdates', 'promotions'];
export const ToggleRow = ({ label, value, disabled, onChange }: { label: string; value: boolean; disabled: boolean; onChange: (value: boolean) => void }) => <Pressable accessibilityRole="switch" accessibilityLabel={label} accessibilityState={{ checked: value, disabled }} disabled={disabled} onPress={() => onChange(!value)} style={styles.row}><Text style={styles.rowLabel}>{label}</Text><View pointerEvents="none" accessible={false}><Switch value={value} onValueChange={onChange} disabled={disabled} /></View></Pressable>;
export function CategorySection({ p, saving, change }: { p: NotificationPreferences; saving: boolean; change: (fn: (current: NotificationPreferences) => NotificationPreferences) => void }) {
  const { t } = useTranslation();
  return <View style={styles.section}><Text accessibilityRole="header" style={styles.heading}>{t('notificationPreferences.categories')}</Text>{categories.map(key => <ToggleRow key={key} label={t(`notificationPreferences.${key}`)} value={p[key]} disabled={saving} onChange={value => change(current => ({ ...current, [key]: value }))} />)}</View>;
}
