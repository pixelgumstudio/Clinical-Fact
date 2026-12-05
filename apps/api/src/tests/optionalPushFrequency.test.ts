import mongoose from 'mongoose';
import { Expo } from 'expo-server-sdk';
import { User } from '../models/User';
import PushDevice from '../models/PushDevice';
import PushDelivery from '../models/PushDelivery';
import NotificationPreferences from '../models/NotificationPreferences';
import OptionalPushFrequency from '../models/OptionalPushFrequency';
import StudyReminderClaim from '../models/StudyReminderClaim';
import { logicalPushKey, reserveOptionalPush } from '../services/optionalPushFrequency.service';
import { enqueueAutomatedForUser } from '../services/automatedNotification.service';
import { sendQueuedDelivery } from '../services/pushDelivery.service';
import * as study from '../services/studyReminderScheduler.service';

const { MongoMemoryServer } = require('mongodb-memory-server');
const DAY = 86400000;

describe('optional push frequency cap', () => {
  let mongo: any;
  const id = new mongoose.Types.ObjectId();
  const userId = id.toString();
  const token = 'ExpoPushToken[cap-one]';
  const second = 'ExpoPushToken[cap-two]';
  beforeAll(async () => {
    mongo = await MongoMemoryServer.create(); await mongoose.connect(mongo.getUri());
    await Promise.all([PushDelivery.init(), PushDevice.init(), OptionalPushFrequency.createIndexes(), StudyReminderClaim.init()]);
  });
  beforeEach(async () => {
    await Promise.all([User.deleteMany({}), PushDevice.deleteMany({}), PushDelivery.deleteMany({}), NotificationPreferences.deleteMany({}), OptionalPushFrequency.deleteMany({}), StudyReminderClaim.deleteMany({})]);
    await User.create({ _id: id, email: 'cap@example.com', username: 'capuser', name: 'Cap User' });
    await PushDevice.insertMany([{ userId: id, token, platform: 'ios' }, { userId: id, token: second, platform: 'android' }]);
    await NotificationPreferences.create({ userId: id, learningSuggestions: true, productUpdates: true, promotions: true, studyReminders: true });
  });
  afterAll(async () => { await mongoose.disconnect(); await mongo.stop(); });

  it('atomically admits one concurrent logical event per user', async () => {
    const now = new Date();
    const attempts = await Promise.all(Array.from({ length: 20 }, (_, i) => reserveOptionalPush(userId, logicalPushKey('test', userId, String(i)), new mongoose.Types.ObjectId().toString(), now)));
    expect(attempts.filter(Boolean)).toHaveLength(1);
    expect((await OptionalPushFrequency.findById(id))?.events).toHaveLength(1);
  });
  it('uses rolling windows and keeps late retries from bypassing the daily limit', async () => {
    const t = Date.now(), key = (s: string) => logicalPushKey('test', userId, s), delivery = new mongoose.Types.ObjectId().toString();
    expect(await reserveOptionalPush(userId, key('a'), delivery, new Date(t))).toBe(true);
    expect(await reserveOptionalPush(userId, key('b'), delivery, new Date(t + DAY - 1))).toBe(false);
    expect(await reserveOptionalPush(userId, key('b'), delivery, new Date(t + DAY))).toBe(true);
    expect(await reserveOptionalPush(userId, key('a'), delivery, new Date(t + DAY + 1))).toBe(false);
    expect(await reserveOptionalPush(userId, key('c'), delivery, new Date(t + 2 * DAY))).toBe(true);
    expect(await reserveOptionalPush(userId, key('d'), delivery, new Date(t + 3 * DAY))).toBe(false);
    expect(await reserveOptionalPush(userId, key('d'), delivery, new Date(t + 7 * DAY))).toBe(true);
  });
  it('groups automated siblings, suppresses a different campaign, and retains slot on retry', async () => {
    jest.spyOn(Expo.prototype, 'sendPushNotificationsAsync').mockResolvedValue([{ status: 'ok', id: 'ticket' }]);
    await enqueueAutomatedForUser(userId, 'Study', 'Continue', 'learningSuggestions', { destination: 'home' }, 'one-event');
    const rows = await PushDelivery.find().lean();
    expect(rows).toHaveLength(2);
    expect(rows[0].logicalEventId).toBe(rows[1].logicalEventId);
    expect(rows[0].eventKey).not.toBe(rows[1].eventKey);
    expect(await Promise.all(rows.map(x => sendQueuedDelivery(x._id.toString())))).toEqual(['accepted', 'accepted']);
    const campaign = await PushDelivery.create({ userId: id, token, platform: 'ios', title: 'News', body: 'News', category: 'productUpdates', data: { campaignId: 'campaign' } });
    expect(await sendQueuedDelivery(campaign.id)).toBe('suppressed');
    expect((await OptionalPushFrequency.findById(id))?.events).toHaveLength(1);
  });
  it('keeps one slot for provider retry and for an unknown submission outcome', async () => {
    const send = jest.spyOn(Expo.prototype, 'sendPushNotificationsAsync');
    send.mockResolvedValueOnce([{ status: 'error', message: 'slow', details: { error: 'MessageRateExceeded' } }]);
    send.mockRejectedValueOnce(new Error('uncertain'));
    await enqueueAutomatedForUser(userId, 'Study', 'Continue', 'learningSuggestions', { destination: 'home' }, 'retry');
    const row = await PushDelivery.findOne({ token });
    expect(await sendQueuedDelivery(row!.id)).toBe('pending');
    await PushDelivery.updateOne({ _id: row!._id }, { nextAttemptAt: new Date(0) });
    expect(await sendQueuedDelivery(row!.id)).toBe('unknown');
    expect((await OptionalPushFrequency.findById(id))?.events).toHaveLength(1);
    const competing = await PushDelivery.create({ userId: id, token, platform: 'ios', title: 'News', body: 'News', category: 'productUpdates', data: { campaignId: 'different' } });
    expect(await sendQueuedDelivery(competing.id)).toBe('suppressed');
  });
  it('groups campaign devices and exempts study reminders and transactional messages', async () => {
    jest.spyOn(Expo.prototype, 'sendPushNotificationsAsync').mockResolvedValue([{ status: 'ok', id: 'ticket' }]);
    jest.spyOn(study, 'isStudyReminderCurrent').mockResolvedValue(true);
    jest.spyOn(study, 'commitStudyReminderDelivery').mockResolvedValue(true);
    const first = await PushDelivery.create({ userId: id, token, platform: 'ios', title: 'News', body: 'News', category: 'productUpdates', data: { campaignId: 'same' } });
    const sibling = await PushDelivery.create({ userId: id, token: second, platform: 'android', title: 'News', body: 'News', category: 'productUpdates', data: { campaignId: 'same' } });
    expect(await sendQueuedDelivery(first.id)).toBe('accepted');
    expect(await sendQueuedDelivery(sibling.id)).toBe('accepted');
    for (const category of ['studyReminders', 'results', 'account']) {
      const row = await PushDelivery.create({ userId: id, token, platform: 'ios', title: 'Notice', body: 'Notice', category, data: {} });
      expect(await sendQueuedDelivery(row.id)).toBe('accepted');
    }
    expect((await OptionalPushFrequency.findById(id))?.events).toHaveLength(1);
  });
  it('does not consume a slot for opt-out, quiet hours, or invalid ownership', async () => {
    await NotificationPreferences.updateOne({ userId: id }, { learningSuggestions: false });
    const row = await PushDelivery.create({ userId: id, token, platform: 'ios', title: 'N', body: 'N', category: 'learningSuggestions' });
    expect(await sendQueuedDelivery(row.id)).toBe('suppressed');
    expect(await OptionalPushFrequency.findById(id)).toBeNull();
    await NotificationPreferences.updateOne({ userId: id }, { learningSuggestions: true, quietHours: { enabled: true, start: '00:00', end: '23:59', timeZone: 'UTC' } });
    const quiet = await PushDelivery.create({ userId: id, token, platform: 'ios', title: 'N', body: 'N', category: 'learningSuggestions' });
    if (new Date().getUTCHours() !== 23 || new Date().getUTCMinutes() !== 59) expect(await sendQueuedDelivery(quiet.id)).toBe('pending');
    await NotificationPreferences.updateOne({ userId: id }, { 'quietHours.enabled': false });
    await PushDevice.updateOne({ token }, { userId: new mongoose.Types.ObjectId() });
    const invalid = await PushDelivery.create({ userId: id, token, platform: 'ios', title: 'N', body: 'N', category: 'learningSuggestions' });
    expect(await sendQueuedDelivery(invalid.id)).toBe('failed');
    expect(await OptionalPushFrequency.findById(id)).toBeNull();
  });
  it('conservatively migrates prior attempts and groups historical campaigns', async () => {
    const prior = await PushDelivery.create({ userId: id, token, platform: 'ios', title: 'N', body: 'N', category: 'promotions', data: { campaignId: 'historical' }, state: 'unknown', attempts: 1 });
    const sibling = await PushDelivery.create({ userId: id, token: second, platform: 'android', title: 'N', body: 'N', category: 'promotions', data: { campaignId: 'historical' }, state: 'receipt_pending', attempts: 1 });
    const old = new Date(Date.now() - 60 * 60 * 1000);
    await PushDelivery.collection.updateMany({ _id: { $in: [prior._id, sibling._id] } }, { $set: { createdAt: old, updatedAt: old } });
    const admitted = await reserveOptionalPush(userId, logicalPushKey('test', userId, 'new'), new mongoose.Types.ObjectId().toString());
    expect(admitted).toBe(false);
    expect((await OptionalPushFrequency.findById(id))?.events).toHaveLength(1);
  });
  it('replaces a quiet-hours-deferred study reminder and only sends the new generation', async () => {
    const now = new Date(), weekday = now.getUTCDay();
    const start = new Date(now.getTime() - 60000).toISOString().slice(11, 16);
    const end = new Date(now.getTime() + 600000).toISOString().slice(11, 16);
    await User.updateOne({ _id: id }, { hasCompletedSignup: true });
    await NotificationPreferences.updateOne({ userId: id }, { preferredTime: now.toISOString().slice(11, 16), reminderDays: [weekday], quietHours: { enabled: true, start, end, timeZone: 'UTC' } });
    const send = jest.spyOn(Expo.prototype, 'sendPushNotificationsAsync').mockResolvedValue([{ status: 'ok', id: 'replacement' }]);
    await study.runStudyReminderScheduler(now);
    const original = await PushDelivery.findOne({ token, category: 'studyReminders' });
    expect(original).toBeTruthy();
    expect(await sendQueuedDelivery(original!.id)).toBe('pending');
    await NotificationPreferences.updateOne({ userId: id }, { reminderDays: [weekday, (weekday + 1) % 7], 'quietHours.enabled': false });
    await study.runStudyReminderScheduler(now);
    const replacement = await PushDelivery.findOne({ token, category: 'studyReminders', _id: { $ne: original!._id } });
    expect(replacement).toBeTruthy();
    await PushDelivery.updateOne({ _id: original!._id }, { nextAttemptAt: new Date(0) });
    expect(await sendQueuedDelivery(original!.id)).toBe('suppressed');
    expect(await sendQueuedDelivery(replacement!.id)).toBe('accepted');
    expect(send).toHaveBeenCalledTimes(1);
    expect(await OptionalPushFrequency.findById(id)).toBeNull();
  });
});
