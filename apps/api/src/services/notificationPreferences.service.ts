import mongoose from 'mongoose';
import NotificationPreferences from '../models/NotificationPreferences';

export const categories = ['results', 'studyReminders', 'learningSuggestions', 'account', 'productUpdates', 'promotions'] as const;
export type NotificationCategory = typeof categories[number];
export const defaults = { results: true, studyReminders: false, learningSuggestions: false, account: true, productUpdates: false, promotions: false, quietHours: { enabled: false, start: '22:00', end: '07:00', timeZone: 'UTC' }, preferredTime: '09:00', reminderDays: [1, 2, 3, 4, 5] };
export type Preferences = typeof defaults;
const timePattern = /^([01]\d|2[0-3]):[0-5]\d$/;
const isObject = (v: any) => v !== null && typeof v === 'object' && !Array.isArray(v);

export function validatePatch(value: any): Record<string, any> {
  if (!isObject(value)) throw new Error('Expected an object');
  const allowed = [...categories, 'quietHours', 'preferredTime', 'reminderDays'];
  if (Object.keys(value).some(k => !allowed.includes(k as any))) throw new Error('Unknown preference');
  const changes: Record<string, any> = {};
  for (const key of categories) if (key in value) {
    if (typeof value[key] !== 'boolean') throw new Error('Expected boolean');
    changes[key] = value[key];
  }
  if ('preferredTime' in value) {
    if (typeof value.preferredTime !== 'string' || !timePattern.test(value.preferredTime)) throw new Error('Invalid preferred time');
    changes.preferredTime = value.preferredTime;
  }
  if ('reminderDays' in value) {
    if (!Array.isArray(value.reminderDays) || value.reminderDays.some((d: any) => !Number.isInteger(d) || d < 0 || d > 6) || new Set(value.reminderDays).size !== value.reminderDays.length) throw new Error('Invalid reminder days');
    changes.reminderDays = value.reminderDays;
  }
  if ('quietHours' in value) {
    const q = value.quietHours;
    if (!isObject(q) || Object.keys(q).some(k => !['enabled', 'start', 'end', 'timeZone'].includes(k))) throw new Error('Invalid quiet hours');
    if ('enabled' in q && typeof q.enabled !== 'boolean') throw new Error('Invalid quiet hours enabled');
    for (const k of ['start', 'end']) if (k in q && (typeof q[k] !== 'string' || !timePattern.test(q[k]))) throw new Error('Invalid quiet hours time');
    if ('timeZone' in q) {
      if (typeof q.timeZone !== 'string' || /^(?:[+-]|GMT[+-]|UTC[+-])/i.test(q.timeZone)) throw new Error('Invalid time zone');
      try { new Intl.DateTimeFormat('en', { timeZone: q.timeZone }); } catch { throw new Error('Invalid time zone'); }
    }
    for (const [k, v] of Object.entries(q)) changes[`quietHours.${k}`] = v;
  }
  return changes;
}

export async function getPreferences(userId: any): Promise<Preferences> {
  const saved = await NotificationPreferences.findOne({ userId }).lean();
  return { ...defaults, ...Object.fromEntries(categories.map(k => [k, saved?.[k] ?? defaults[k]])), quietHours: { ...defaults.quietHours, ...(saved?.quietHours || {}) }, preferredTime: saved?.preferredTime ?? defaults.preferredTime, reminderDays: saved?.reminderDays ?? defaults.reminderDays };
}

export async function patchPreferences(userId: any, changes: Record<string, any>): Promise<Preferences> {
  if (Object.keys(changes).length) {
    try {
      await NotificationPreferences.updateOne({ userId }, { $set: changes, $setOnInsert: { userId } }, { upsert: true, runValidators: true, setDefaultsOnInsert: false });
    } catch (error: any) {
      // Concurrent first writes can race on the unique userId index.
      if (error.code !== 11000) throw error;
      await NotificationPreferences.updateOne({ userId }, { $set: changes }, { runValidators: true });
    }
  }
  return getPreferences(userId);
}

/** Apply onboarding consent only to settings the user has never explicitly set. */
export async function enableOnboardingNotifications(userId: any, timeZone: string): Promise<Preferences> {
  validatePatch({ quietHours: { timeZone } });
  const id = new mongoose.Types.ObjectId(userId);
  const update = [{ $set: {
    userId: id,
    productUpdates: { $ifNull: ['$productUpdates', true] },
    learningSuggestions: { $ifNull: ['$learningSuggestions', true] },
    studyReminders: { $ifNull: ['$studyReminders', true] },
    'quietHours.timeZone': { $ifNull: ['$quietHours.timeZone', timeZone] },
  } }];
  try {
    await NotificationPreferences.updateOne({ userId: id }, update, { upsert: true });
  } catch (error: any) {
    if (error.code !== 11000) throw error;
    await NotificationPreferences.updateOne({ userId: id }, update);
  }
  return getPreferences(userId);
}

// Search actual instants, so skipped and repeated local times follow the zone's DST rules.
export function quietUntil(p: Preferences, now: Date): Date | null {
  const q = p.quietHours;
  // Equal boundaries represent an empty quiet period, not a full day.
  if (!q.enabled || q.start === q.end) return null;
  const formatter = new Intl.DateTimeFormat('en-GB', { timeZone: q.timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const quiet = (date: Date) => {
    const parts = formatter.formatToParts(date);
    const local = `${parts.find(x => x.type === 'hour')!.value}:${parts.find(x => x.type === 'minute')!.value}`;
    return q.start < q.end ? local >= q.start && local < q.end : local >= q.start || local < q.end;
  };
  if (!quiet(now)) return null;
  let next = Math.floor(now.getTime() / 60000) * 60000 + 60000;
  for (let i = 0; i < 2880; i++, next += 60000) if (!quiet(new Date(next))) return new Date(next);
  throw new Error('Cannot determine quiet hours end');
}
