import React from 'react';
import { Text, View, Linking } from 'react-native';
import { useTranslation } from 'react-i18next';
import notificationService from '../../../services/notificationService';
import { styles } from './styles';
export function PermissionSection({ permissionLabel, permissionError, setPermissionError, permission, canAsk, refreshPermission, button }: any) {
  const { t } = useTranslation();
  return <View style={styles.section}><Text accessibilityRole="header" style={styles.heading}>{t('notificationPreferences.permission')}</Text><Text accessibilityLiveRegion="polite">{permissionLabel}</Text><Text style={styles.hint}>{t('notificationPreferences.permissionHelp')}</Text>{permissionError && <Text style={styles.error}>{t('notificationPreferences.permissionError')}</Text>}{permission !== 'granted' && (canAsk ? button(t('notificationPreferences.requestPermission'), () => { void notificationService.requestPermissions().then(refreshPermission); }) : button(t('notificationPreferences.openSettings'), () => { void Linking.openSettings().catch(() => setPermissionError(true)); }))}</View>;
}
