import { createHash } from 'crypto';
import { Expo } from 'expo-server-sdk';
import PushDelivery from '../models/PushDelivery';
import PushDevice from '../models/PushDevice';
import { User } from '../models/User';
import { getPreferences } from './notificationPreferences.service';
import { logicalPushKey } from './optionalPushFrequency.service';

type Category = 'studyReminders' | 'learningSuggestions' | 'account' | 'productUpdates' | 'promotions';

/** Persist deliveries only. The delivery worker rechecks consent, ownership and quiet hours. */
export async function enqueueAutomatedForUser(
  userId: string, title: string, body: string, category: Category,
  data: Record<string, string>, eventKey: string
): Promise<{ queued: number }> {
  const { queued } = await enqueueAutomatedForUserWithStatus(userId, title, body, category, data, eventKey);
  return { queued };
}

/** Internal variant reports an already-persisted event after an interrupted enqueue. */
export async function enqueueAutomatedForUserWithStatus(
  userId: string, title: string, body: string, category: Category,
  data: Record<string, string>, eventKey: string
): Promise<{ queued: number; durable: boolean }> {
  if (!title?.trim() || !body?.trim() || !eventKey?.trim() || !['studyReminders', 'learningSuggestions', 'account', 'productUpdates', 'promotions'].includes(category)) throw new Error('Invalid automated notification');
  const allowedKeys = ['destination', 'ruleId', 'ruleRevision', 'studyReminderDate', 'studyReminderScheduledAt', 'studyReminderSchedule', 'studyReminderGeneration'];
  if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).some(key => !allowedKeys.includes(key) || typeof data[key] !== 'string') || (data.destination !== undefined && !['study', 'flashcards', 'chat', 'home'].includes(data.destination))) throw new Error('Invalid notification data');
  if (data.studyReminderDate !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(data.studyReminderDate)) throw new Error('Invalid reminder date');
  if (data.ruleId !== undefined && !/^[a-f\d]{24}$/.test(data.ruleId)) throw new Error('Invalid rule id');
  if ((data.ruleId === undefined) !== (data.ruleRevision === undefined) || (data.ruleRevision !== undefined && (!/^(0|[1-9]\d*)$/.test(data.ruleRevision) || !Number.isSafeInteger(Number(data.ruleRevision))))) throw new Error('Invalid rule revision');
  if (data.studyReminderSchedule !== undefined && data.studyReminderSchedule.length > 300) throw new Error('Invalid reminder schedule');
  if (data.studyReminderGeneration !== undefined && !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(data.studyReminderGeneration)) throw new Error('Invalid reminder generation');
  for (const key of ['studyReminderScheduledAt']) {
    if (data[key] !== undefined && (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(data[key]) || !Number.isFinite(Date.parse(data[key])))) throw new Error('Invalid reminder timestamp');
  }
  const user = await User.findOne({ _id: userId, isBanned: { $ne: true } }).select('deviceTokens').lean();
  if (!user || !(await getPreferences(userId))[category]) return { queued: 0, durable: false };
  userId = user._id.toString();
  const logicalEventId = logicalPushKey('automated', userId, eventKey);
  const owned = await PushDevice.find({ userId, active: { $ne: false }, platform: { $in: ['ios', 'android'] } }).lean();
  const devices = new Map(owned.map(d => [d.token, d]));
  // Adopt legacy tokens only when one account claims the token and no authoritative
  // PushDevice exists. A concurrent registration always wins the unique token race.
  for (const legacy of user.deviceTokens || []) {
    if (devices.has(legacy.token) || !['ios', 'android'].includes(legacy.platform) || !Expo.isExpoPushToken(legacy.token)) continue;
    let device = await PushDevice.findOne({ token: legacy.token }).lean();
    if (!device) {
      const owners = await User.find({ 'deviceTokens.token': legacy.token }).select('_id').limit(2).lean();
      if (owners.length !== 1 || owners[0]._id.toString() !== userId) continue;
      try {
        device = await PushDevice.findOneAndUpdate({ token: legacy.token }, { $setOnInsert: { token: legacy.token, userId, platform: legacy.platform, active: true } }, { upsert: true, new: true }).lean();
      } catch (error: any) {
        if (error.code !== 11000) throw error;
        device = await PushDevice.findOne({ token: legacy.token }).lean();
      }
    }
    if (device && device.active !== false && device.userId.toString() === userId && ['ios', 'android'].includes(device.platform)) devices.set(device.token, device);
  }
  let queued = 0;
  let durable = false;
  for (const device of devices.values()) {
    if (!Expo.isExpoPushToken(device.token)) continue;
    const dedupe = createHash('sha256').update(JSON.stringify([eventKey, userId, device.token])).digest('hex');
    try {
      const result = await PushDelivery.updateOne({ eventKey: dedupe }, { $setOnInsert: { eventKey: dedupe, logicalEventId, userId, token: device.token, platform: device.platform, title, body, category, data, state: 'queued' } }, { upsert: true });
      queued += result.upsertedCount;
      durable = true;
    } catch (error: any) {
      if (error.code !== 11000) throw error;
      if (await PushDelivery.exists({ eventKey: dedupe })) durable = true;
    }
  }
  return { queued, durable };
}
