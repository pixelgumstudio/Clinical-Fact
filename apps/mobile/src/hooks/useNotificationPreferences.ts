import { useCallback, useRef, useState } from 'react';
import { useFocusEffect } from '@react-navigation/native';
import { api, NotificationPreferences, NotificationPreferencesPatch } from '../services/api';

export function useNotificationPreferences() {
  const [preferences, setPreferences] = useState<NotificationPreferences | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState<'load' | 'save' | null>(null);
  const [saved, setSaved] = useState(false);
  const baseline = useRef<NotificationPreferences | null>(null);
  const dirtyRef = useRef(false);
  const savingRef = useRef(false);
  const requestRef = useRef(0);

  const load = useCallback(async () => {
    if (dirtyRef.current || savingRef.current) return;
    const request = ++requestRef.current;
    setLoading(true); setError(null);
    try {
      const response = await api.getNotificationPreferences();
      if (request !== requestRef.current || dirtyRef.current || savingRef.current) return;
      if (response.success && response.data?.preferences) { baseline.current = response.data.preferences; setPreferences(response.data.preferences); }
      else setError('load');
    } catch { if (request === requestRef.current) setError('load'); }
    finally { if (request === requestRef.current) setLoading(false); }
  }, []);
  useFocusEffect(useCallback(() => { void load(); return () => { requestRef.current++; }; }, [load]));

  const change = useCallback((update: (value: NotificationPreferences) => NotificationPreferences) => {
    if (savingRef.current) return;
    dirtyRef.current = true; setDirty(true); setSaved(false); setError(null); setLoading(false);
    setPreferences(current => current ? update(current) : current);
  }, []);
  const save = useCallback(async () => {
    if (!preferences || savingRef.current) return;
    savingRef.current = true; requestRef.current++; setSaving(true); setError(null);
    try {
      const original = baseline.current;
      if (!original) return;
      const patch: NotificationPreferencesPatch = {};
      const keys = ['results', 'studyReminders', 'learningSuggestions', 'account', 'productUpdates', 'promotions', 'preferredTime'] as const;
      for (const key of keys) if (preferences[key] !== original[key]) (patch as any)[key] = preferences[key];
      if (JSON.stringify(preferences.reminderDays) !== JSON.stringify(original.reminderDays)) patch.reminderDays = preferences.reminderDays;
      const quiet: NonNullable<NotificationPreferencesPatch['quietHours']> = {};
      for (const key of ['enabled', 'start', 'end', 'timeZone'] as const) if (preferences.quietHours[key] !== original.quietHours[key]) (quiet as any)[key] = preferences.quietHours[key];
      if (Object.keys(quiet).length) patch.quietHours = quiet;
      const response = await api.updateNotificationPreferences(patch);
      if (response.success && response.data?.preferences) {
        baseline.current = response.data.preferences; setPreferences(response.data.preferences); dirtyRef.current = false; setDirty(false); setSaved(true);
      } else setError('save');
    } catch { setError('save'); }
    finally { savingRef.current = false; setSaving(false); }
  }, [preferences]);
  return { preferences, loading, saving, dirty, error, saved, change, save, load };
}
