import mongoose from 'mongoose';
import { User } from '../models/User';
import PushDelivery from '../models/PushDelivery';
import PushDevice from '../models/PushDevice';
import NotificationPreferences from '../models/NotificationPreferences';
import { enqueueAutomatedForUser } from '../services/automatedNotification.service';

const { MongoMemoryServer } = require('mongodb-memory-server');

describe('automated notification enqueue', () => {
  let mongo: any;
  const id = new mongoose.Types.ObjectId();
  const token = 'ExpoPushToken[automated-test]';
  const enqueue = () => enqueueAutomatedForUser(id.toString(), 'Hello', 'Study today', 'studyReminders', { destination: 'study' }, 'reminder-1');
  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri());
    await Promise.all([PushDelivery.init(), PushDevice.init()]);
  });
  beforeEach(async () => {
    await Promise.all([User.deleteMany({}), PushDelivery.deleteMany({}), PushDevice.deleteMany({}), NotificationPreferences.deleteMany({})]);
    await User.create({ _id: id, email: 'auto@example.com', username: 'automated', name: 'Automated' });
    await PushDevice.create({ userId: id, token, platform: 'ios' });
    await NotificationPreferences.create({ userId: id, studyReminders: true });
  });
  afterAll(async () => { await mongoose.disconnect(); await mongo.stop(); });

  it('deduplicates concurrent producers durably per token', async () => {
    const results = await Promise.all(Array.from({ length: 10 }, enqueue));
    expect(results.reduce((sum, result) => sum + result.queued, 0)).toBe(1);
    expect(await PushDelivery.countDocuments()).toBe(1);
    expect((await enqueue()).queued).toBe(0);
  });
  it('does not enqueue for banned or opted-out accounts', async () => {
    await User.updateOne({ _id: id }, { isBanned: true });
    expect((await enqueue()).queued).toBe(0);
    await User.updateOne({ _id: id }, { isBanned: false });
    await NotificationPreferences.updateOne({ userId: id }, { studyReminders: false });
    expect((await enqueue()).queued).toBe(0);
  });
  it('honors the account preference and deduplicates account updates', async () => {
    const send = () => enqueueAutomatedForUser(id.toString(), 'Account update', 'Your credits have been updated.', 'account', { destination: 'home' }, 'credit-event-1');
    expect((await send()).queued).toBe(1);
    expect((await send()).queued).toBe(0);
    await NotificationPreferences.updateOne({ userId: id }, { account: false });
    expect((await enqueueAutomatedForUser(id.toString(), 'Account update', 'Your credits have been updated.', 'account', { destination: 'home' }, 'credit-event-2')).queued).toBe(0);
  });
  it('rejects arbitrary destination and payload fields', async () => {
    await expect(enqueueAutomatedForUser(id.toString(), 'A', 'B', 'studyReminders', { destination: 'https://example.com' }, 'bad')).rejects.toThrow();
    await expect(enqueueAutomatedForUser(id.toString(), 'A', 'B', 'studyReminders', { diagnosis: 'private' }, 'bad')).rejects.toThrow();
  });
});
