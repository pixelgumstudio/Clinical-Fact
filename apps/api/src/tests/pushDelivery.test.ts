import mongoose from 'mongoose';
import { Expo } from 'expo-server-sdk';
import PushDevice from '../models/PushDevice';
import PushDelivery from '../models/PushDelivery';
import { User } from '../models/User';
import NotificationPreferences from '../models/NotificationPreferences';
import { checkNextReceipt, processPushDeliveries, sendQueuedDelivery } from '../services/pushDelivery.service';
import { runStudyReminderScheduler } from '../services/studyReminderScheduler.service';
import StudyReminderClaim from '../models/StudyReminderClaim';

const { MongoMemoryServer } = require('mongodb-memory-server');

describe('per-device push delivery', () => {
  let mongo: any;
  const userId = new mongoose.Types.ObjectId();
  const token = 'ExpoPushToken[test-device]';

  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri());
    await PushDevice.init();
    await PushDelivery.init();
    await StudyReminderClaim.init();
  });
  beforeEach(async () => {
    await PushDelivery.deleteMany({});
    await PushDevice.deleteMany({});
    await User.deleteMany({});
    await NotificationPreferences.deleteMany({});
    await StudyReminderClaim.deleteMany({});
    await User.create({ _id: userId, email: 'push@example.com', username: 'push', name: 'Push' });
    await PushDevice.create({ token, userId, platform: 'ios' });
  });
  afterAll(async () => {
    await mongoose.disconnect();
    await mongo.stop();
  });

  const createDelivery = () => PushDelivery.create({
    userId, token, platform: 'ios', title: 'Ready', body: 'Open the app', data: { jobId: 'job', jobType: 'note' },
  });

  it('records a ticket, then records provider acceptance from the receipt', async () => {
    jest.spyOn(Expo.prototype, 'sendPushNotificationsAsync').mockResolvedValue([{ status: 'ok', id: 'ticket-1' }]);
    jest.spyOn(Expo.prototype, 'getPushNotificationReceiptsAsync').mockResolvedValue({ 'ticket-1': { status: 'ok' } });
    const row = await createDelivery();
    expect(await sendQueuedDelivery(row.id)).toBe('accepted');
    expect((await PushDelivery.findById(row.id))?.state).toBe('receipt_pending');
    await PushDelivery.updateOne({ _id: row.id }, { nextAttemptAt: new Date(0) });
    await checkNextReceipt();
    expect((await PushDelivery.findById(row.id))?.state).toBe('provider_accepted');
  });

  it('does not send a queued push after its token transfers to another account', async () => {
    const send = jest.spyOn(Expo.prototype, 'sendPushNotificationsAsync');
    const row = await createDelivery();
    await PushDevice.updateOne({ token }, { userId: new mongoose.Types.ObjectId() });
    expect(await sendQueuedDelivery(row.id)).toBe('failed');
    expect(send).not.toHaveBeenCalled();
  });

  it('retries an explicit rate-limit ticket but not an ambiguous network failure', async () => {
    const send = jest.spyOn(Expo.prototype, 'sendPushNotificationsAsync');
    send.mockResolvedValueOnce([{ status: 'error', message: 'slow down', details: { error: 'MessageRateExceeded' } }]);
    const retryable = await createDelivery();
    expect(await sendQueuedDelivery(retryable.id)).toBe('pending');
    expect((await PushDelivery.findById(retryable.id))?.state).toBe('queued');
    send.mockRejectedValueOnce(new Error('connection reset'));
    const ambiguous = await createDelivery();
    expect(await sendQueuedDelivery(ambiguous.id)).toBe('unknown');
    expect((await PushDelivery.findById(ambiguous.id))?.state).toBe('unknown');
    await processPushDeliveries();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('removes an invalid token only while it still belongs to the recipient', async () => {
    await User.updateOne({ _id: userId }, { $set: { deviceTokens: [{ token, platform: 'ios' }] } });
    jest.spyOn(Expo.prototype, 'sendPushNotificationsAsync').mockResolvedValue([{ status: 'error', message: 'gone', details: { error: 'DeviceNotRegistered' } }]);
    const row = await createDelivery();
    expect(await sendQueuedDelivery(row.id)).toBe('failed');
    expect((await PushDevice.findOne({ token }))?.active).toBe(false);
    expect((await User.findById(userId))?.deviceTokens).toHaveLength(0);
  });

  it('does not deactivate a new owner when a late invalid-token receipt arrives', async () => {
    jest.spyOn(Expo.prototype, 'sendPushNotificationsAsync').mockResolvedValue([{ status: 'ok', id: 'late-ticket' }]);
    jest.spyOn(Expo.prototype, 'getPushNotificationReceiptsAsync').mockResolvedValue({
      'late-ticket': { status: 'error', message: 'gone', details: { error: 'DeviceNotRegistered' } },
    });
    const row = await createDelivery();
    await sendQueuedDelivery(row.id);
    const newUser = new mongoose.Types.ObjectId();
    await PushDevice.updateOne({ token }, { userId: newUser });
    await PushDelivery.updateOne({ _id: row.id }, { nextAttemptAt: new Date(0) });
    await checkNextReceipt();
    const device = await PushDevice.findOne({ token });
    expect(device?.userId.toString()).toBe(newUser.toString());
    expect(device?.active).toBe(true);
  });

  it('rechecks opt-out after a retry was queued', async () => {
    const send = jest.spyOn(Expo.prototype, 'sendPushNotificationsAsync');
    send.mockResolvedValueOnce([{ status: 'error', message: 'slow', details: { error: 'MessageRateExceeded' } }]);
    const row = await createDelivery();
    expect(await sendQueuedDelivery(row.id)).toBe('pending');
    await NotificationPreferences.create({ userId, results: false });
    await PushDelivery.updateOne({ _id: row.id }, { nextAttemptAt: new Date(0) });
    expect(await sendQueuedDelivery(row.id)).toBe('suppressed');
    expect((await PushDelivery.findById(row.id))?.state).toBe('suppressed');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('defers optional deliveries without consuming attempts and rechecks preferences', async () => {
    const send = jest.spyOn(Expo.prototype, 'sendPushNotificationsAsync');
    const now = new Date();
    const start = new Date(now.getTime() - 60_000).toISOString().slice(11, 16);
    const end = new Date(now.getTime() + 10 * 60_000).toISOString().slice(11, 16);
    await NotificationPreferences.create({ userId, promotions: true, quietHours: { enabled: true, start, end, timeZone: 'UTC' } });
    const row = await PushDelivery.create({ userId, token, platform: 'ios', title: 'Offer', body: 'Hi', category: 'promotions' });
    expect(await sendQueuedDelivery(row.id)).toBe('pending');
    const deferred = await PushDelivery.findById(row.id);
    expect(deferred?.state).toBe('queued');
    expect(deferred?.attempts).toBe(0);
    expect(deferred!.nextAttemptAt!.getTime()).toBeGreaterThan(now.getTime());
    await NotificationPreferences.updateOne({ userId }, { promotions: false });
    await PushDelivery.updateOne({ _id: row.id }, { nextAttemptAt: new Date(0) });
    expect(await sendQueuedDelivery(row.id)).toBe('suppressed');
    expect((await PushDelivery.findById(row.id))?.state).toBe('suppressed');
    expect(send).not.toHaveBeenCalled();
  });

  it('treats legacy campaign payload category as untrusted', async () => {
    const send = jest.spyOn(Expo.prototype, 'sendPushNotificationsAsync');
    await NotificationPreferences.create({ userId, productUpdates: true, promotions: false });
    const row = await PushDelivery.create({ userId, token, platform: 'ios', title: 'Campaign', body: 'Hi', data: { campaignId: 'c', category: 'results', jobId: 'x', jobType: 'note' } });
    expect(await sendQueuedDelivery(row.id)).toBe('suppressed');
    expect((await PushDelivery.findById(row.id))?.state).toBe('suppressed');
    expect(send).not.toHaveBeenCalled();
  });

  it('leaves an interrupted send unknown rather than sending it again', async () => {
    const send = jest.spyOn(Expo.prototype, 'sendPushNotificationsAsync');
    const row = await createDelivery();
    await PushDelivery.updateOne({ _id: row.id }, { state: 'sending', leaseUntil: new Date(0) });
    await processPushDeliveries();
    expect((await PushDelivery.findById(row.id))?.state).toBe('unknown');
    expect(send).not.toHaveBeenCalled();
  });

  it('queues and sends a due opt-in study reminder through the real delivery pipeline', async () => {
    const now = new Date();
    await User.updateOne({ _id: userId }, { hasCompletedSignup: true });
    await NotificationPreferences.create({ userId, studyReminders: true, preferredTime: now.toISOString().slice(11, 16), reminderDays: [now.getUTCDay()], quietHours: { enabled: false, timeZone: 'UTC' } });
    const send = jest.spyOn(Expo.prototype, 'sendPushNotificationsAsync').mockResolvedValue([{ status: 'ok', id: 'study-ticket' }]);
    await runStudyReminderScheduler(now);
    const delivery = await PushDelivery.findOne({ category: 'studyReminders' });
    expect(delivery).not.toBeNull();
    expect(await sendQueuedDelivery(delivery!.id)).toBe('accepted');
    expect(send).toHaveBeenCalledWith([expect.objectContaining({ data: expect.objectContaining({ destination: 'study' }) })]);
  });

  it('suppresses a queued study reminder if the user changes the schedule', async () => {
    const now = new Date();
    await User.updateOne({ _id: userId }, { hasCompletedSignup: true });
    await NotificationPreferences.create({ userId, studyReminders: true, preferredTime: now.toISOString().slice(11, 16), reminderDays: [now.getUTCDay()], quietHours: { enabled: false, timeZone: 'UTC' } });
    const send = jest.spyOn(Expo.prototype, 'sendPushNotificationsAsync');
    await runStudyReminderScheduler(now);
    const delivery = await PushDelivery.findOne({ category: 'studyReminders' });
    expect(delivery).not.toBeNull();
    await NotificationPreferences.updateOne({ userId }, { reminderDays: [] });
    expect(await sendQueuedDelivery(delivery!.id)).toBe('suppressed');
    expect(send).not.toHaveBeenCalled();
  });
});
