import { randomUUID } from 'crypto';
import { setInterval, clearInterval } from 'timers';
import mongoose from 'mongoose';
import NotificationPreferences from '../models/NotificationPreferences';
import StudyReminderClaim from '../models/StudyReminderClaim';
import { User } from '../models/User';
import { defaults } from './notificationPreferences.service';
import { enqueueAutomatedForUser } from './automatedNotification.service';
import Quiz from '../models/Quiz';
import FlashcardSet from '../models/FlashcardSet';

const MINUTE = 60_000;
const WINDOW = 12 * 60;
const MAX_CACHED_ZONES = 512;
const PAGE_SIZE = 200;
const LEASE = 2 * MINUTE;
const CLAIM_RETENTION = 8 * 24 * 60 * MINUTE;
const clockPattern = /^([01]\d|2[0-3]):[0-5]\d$/;

type Schedule = { studyReminders?: boolean | null; preferredTime?: string | null; reminderDays?: number[] | null; quietHours?: { timeZone?: string | null } | null; updatedAt?: Date | null };

function scheduleOf(p: Schedule) {
  return { time: p.preferredTime ?? defaults.preferredTime, days: p.reminderDays ?? defaults.reminderDays, zone: p.quietHours?.timeZone ?? defaults.quietHours.timeZone };
}

// Each zone keeps a rolling 12-hour index of actual UTC instants. One new
// minute is formatted per zone on ordinary ticks; startup costs 720 per zone.
type LocalMinute = { minute: number; date: string; time: string; day: number };
const zoneCache = new Map<string, { entries: LocalMinute[]; lookup: Map<string, LocalMinute>; formatter: Intl.DateTimeFormat }>();
const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
function zoneMinutes(zone: string, now: Date): { entries: LocalMinute[]; lookup: Map<string, LocalMinute> } {
  const current = Math.floor(now.getTime() / MINUTE);
  let cached = zoneCache.get(zone);
  if (!cached) {
    cached = { entries: [], lookup: new Map(), formatter: new Intl.DateTimeFormat('en-US', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }) };
  }
  const format = (minute: number): LocalMinute => {
    const p = Object.fromEntries(cached!.formatter.formatToParts(new Date(minute * MINUTE)).map(part => [part.type, part.value]));
    return { minute, date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}`, day: weekdays.indexOf(p.weekday) };
  };
  const last = cached.entries[cached.entries.length - 1]?.minute;
  if (last === undefined || current < last || current - last >= WINDOW) {
    cached.entries = [];
    for (let minute = current - WINDOW + 1; minute <= current; minute++) cached.entries.push(format(minute));
  } else {
    for (let minute = last + 1; minute <= current; minute++) cached.entries.push(format(minute));
    while (cached.entries[0].minute <= current - WINDOW) cached.entries.shift();
  }
  if (last !== current) {
    cached.lookup.clear();
    for (const entry of cached.entries) cached.lookup.set(`${entry.date}|${entry.time}|${entry.day}`, entry);
  }
  zoneCache.delete(zone);
  zoneCache.set(zone, cached);
  if (zoneCache.size > MAX_CACHED_ZONES) zoneCache.delete(zoneCache.keys().next().value!);
  return cached;
}

/** Search actual instants, only on today's local date, within the last 12 hours. */
export function findDueStudyReminder(p: Schedule, now: Date): { localDate: string; scheduledAt: string } | null {
  if (p.studyReminders !== true) return null;
  const { time, days, zone } = scheduleOf(p);
  if (!clockPattern.test(time) || !Array.isArray(days) || !Number.isFinite(now.getTime())) return null;
  try {
    const { entries, lookup } = zoneMinutes(zone, now);
    const today = entries[entries.length - 1];
    if (!days.includes(today.day)) return null;
    const local = lookup.get(`${today.date}|${time}|${today.day}`);
    return local ? { localDate: local.date, scheduledAt: new Date(local.minute * MINUTE).toISOString() } : null;
  } catch { /* Invalid saved zone: do not schedule. */ }
  return null;
}

function scheduleSnapshot(p: Schedule): string {
  const { time, days, zone } = scheduleOf(p);
  return JSON.stringify([time, [...days].sort((a, b) => a - b), zone]);
}

/** Call from the delivery worker for payloads carrying studyReminderDate. */
export async function isStudyReminderCurrent(userId: string, data: Record<string, any>): Promise<boolean> {
  if (!data || typeof data.studyReminderDate !== 'string' || typeof data.studyReminderScheduledAt !== 'string' || typeof data.studyReminderSchedule !== 'string') return false;
  const [p, user] = await Promise.all([
    NotificationPreferences.findOne({ userId }).lean(),
    User.exists({ _id: userId, hasCompletedSignup: true, isBanned: { $ne: true } }),
  ]);
  if (!p || !user || p.studyReminders !== true || scheduleSnapshot(p) !== data.studyReminderSchedule) return false;
  const scheduled = new Date(data.studyReminderScheduledAt);
  if (!Number.isFinite(scheduled.getTime())) return false;
  try {
    const { time, days, zone } = scheduleOf(p);
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(scheduled).map(part => [part.type, part.value]));
    return `${parts.year}-${parts.month}-${parts.day}` === data.studyReminderDate && `${parts.hour}:${parts.minute}` === time && days.includes(weekdays.indexOf(parts.weekday));
  } catch { return false; }
}

/**
 * Worker integration: call immediately before Expo submission, after quiet hours
 * and category checks. Once committed, no schedule can replace this local date.
 * All devices for this same generation may submit; ambiguous outcomes stay committed.
 */
export async function commitStudyReminderDelivery(userId: string, data: Record<string, any>): Promise<boolean> {
  if (!await isStudyReminderCurrent(userId, data) || typeof data.studyReminderGeneration !== 'string') return false;
  const id = `studyReminder:${userId}:${data.studyReminderDate}`;
  const result = await StudyReminderClaim.updateOne(
    { _id: id, userId, generation: data.studyReminderGeneration, schedule: data.studyReminderSchedule, state: { $in: ['queued', 'committed'] } },
    { $set: { state: 'committed' } }
  );
  return result.matchedCount === 1;
}

async function claim(eventKey: string, userId: string, schedule: string, now: Date): Promise<{ token: string; generation: string } | null> {
  const token = randomUUID();
  const generation = randomUUID();
  try {
    const row = await StudyReminderClaim.findOneAndUpdate(
      { _id: eventKey, $or: [
        { completed: false, leaseUntil: { $lte: now }, state: { $ne: 'committed' } },
        { completed: true, state: 'queued', schedule: { $ne: schedule }, leaseUntil: { $lte: now } },
      ] },
      [{ $set: {
        userId: { $ifNull: ['$userId', new mongoose.Types.ObjectId(userId)] },
        generation: { $cond: [{ $eq: ['$schedule', schedule] }, { $ifNull: ['$generation', generation] }, generation] },
        schedule, state: 'queued', completed: false, leaseToken: token,
        leaseUntil: new Date(now.getTime() + LEASE), expiresAt: new Date(now.getTime() + CLAIM_RETENTION),
      } }],
      { upsert: true, new: true }
    ).lean();
    return row?.generation ? { token, generation: row.generation } : null;
  } catch (error: any) {
    if (error.code === 11000) return null;
    throw error;
  }
}

export async function runStudyReminderScheduler(now = new Date()): Promise<void> {
  let after: mongoose.Types.ObjectId | undefined;
  for (;;) {
    const rows = await NotificationPreferences.find({ studyReminders: true, ...(after ? { _id: { $gt: after } } : {}) }).sort({ _id: 1 }).limit(PAGE_SIZE).lean();
    if (!rows.length) break;
    after = rows[rows.length - 1]._id;
    for (const p of rows) {
      const due = findDueStudyReminder(p, now);
      if (!due) continue;
      const userId = p.userId.toString();
      const eventKey = `studyReminder:${userId}:${due.localDate}`;
      const schedule = scheduleSnapshot(p);
      const claimed = await claim(eventKey, userId, schedule, now);
      if (!claimed) continue;
      const { token, generation } = claimed;
      try {
        const [quiz, flashcards] = await Promise.all([
          Quiz.findOne({ userId: p.userId }).sort({ updatedAt: -1 }).select('updatedAt').lean(),
          FlashcardSet.findOne({ userId: p.userId }).sort({ updatedAt: -1 }).select('updatedAt').lean(),
        ]);
        const useFlashcards = !!flashcards && (!quiz || new Date(flashcards.updatedAt).getTime() > new Date(quiz.updatedAt).getTime());
        const destination = useFlashcards ? 'flashcards' : quiz ? 'study' : 'chat';
        const body = useFlashcards ? 'Review your flashcards and keep learning.' : quiz ? 'Continue learning with a quiz.' : 'Start studying with Clinical Facts.';
        const data = { destination, studyReminderDate: due.localDate, studyReminderScheduledAt: due.scheduledAt, studyReminderSchedule: schedule, studyReminderGeneration: generation };
        if (!(await isStudyReminderCurrent(userId, data))) {
          await StudyReminderClaim.deleteOne({ _id: eventKey, leaseToken: token, state: 'queued' });
          continue;
        }
        await enqueueAutomatedForUser(userId, 'Time to study', body, 'studyReminders', data, `${eventKey}:${generation}`);
        await StudyReminderClaim.updateOne({ _id: eventKey, leaseToken: token }, { $set: { completed: true, leaseUntil: new Date(0) } });
      } catch (error) {
        // Retry within the bounded window; the enqueue event key must be idempotent.
        await StudyReminderClaim.updateOne({ _id: eventKey, leaseToken: token }, { $set: { leaseUntil: new Date(0) } });
        console.error('[study reminders] enqueue failed', error);
      }
    }
  }
}

/** Start after MongoDB connects. Returns a stop function. */
export function startStudyReminderScheduler(): () => void {
  let running = false;
  let stopped = false;
  let initialized = false;
  const tick = async () => {
    if (running || stopped) return;
    running = true;
    try {
      if (!initialized) {
        await NotificationPreferences.collection.createIndex({ studyReminders: 1, _id: 1 });
        await StudyReminderClaim.init();
        initialized = true;
      }
      await runStudyReminderScheduler();
    } catch (error) { console.error('[study reminders] scheduler failed', error); }
    finally { running = false; }
  };
  void tick();
  const timer = setInterval(() => void tick(), MINUTE);

  return () => { stopped = true; clearInterval(timer); };
}


