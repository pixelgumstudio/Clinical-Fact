import notificationService from './notificationService';
import { api } from './api';

/** The user's permission choice gates account-level onboarding preferences. */
export async function enableOnboardingNotifications(): Promise<boolean> {
  if (!await notificationService.requestPermissions()) return false;
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const response = await api.enableOnboardingNotifications(timeZone);
  if (!response.success) throw new Error(response.message);
  return true;
}
