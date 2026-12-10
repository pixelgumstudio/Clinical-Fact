import mongoose from 'mongoose';
import { randomUUID } from 'crypto';
import { User } from '../models/User';
import Operation from '../models/CreditGrantOperation';
import PushDelivery from '../models/PushDelivery';
import PushDevice from '../models/PushDevice';
import Preferences from '../models/NotificationPreferences';
import { submitCreditGrant, processCreditGrantOperation } from '../services/creditGrant.service';
import * as notifications from '../services/automatedNotification.service';
const { MongoMemoryServer } = require('mongodb-memory-server');
describe('credit grants', () => {
 let mongo: any;
 beforeAll(async () => { mongo = await MongoMemoryServer.create(); await mongoose.connect(mongo.getUri()); await Promise.all([Operation.init(), PushDelivery.init(), PushDevice.init()]); });
 afterAll(async () => { await mongoose.disconnect(); await mongo.stop(); });
 beforeEach(async () => { await Promise.all([User.deleteMany({}), Operation.deleteMany({}), PushDelivery.deleteMany({}), PushDevice.deleteMany({}), Preferences.deleteMany({})]); });
 const user = (n: number) => User.create({ email: `grant${n}@example.com`, username: `grant${n}`, name: 'Grant Test' });
 const input = (ids: string[]) => ({ key: randomUUID(), userIds: ids, feature: 'notes' as const, amount: 3 });
 it('handles concurrent replay and detects conflicting requests', async () => {
  const a = await user(1), b = await user(2); const req = input([a.id, b.id, a.id]);
  await Promise.all(Array.from({ length: 12 }, (_, i) => submitCreditGrant({ ...req, userIds: i % 2 ? [b.id, a.id] : req.userIds })));
  expect(await submitCreditGrant(req)).toMatchObject({ status: 'completed', matched: 2, modified: 2, notificationPending: 2 });
  expect((await User.findById(a.id))!.bonusCredits.notes).toBe(3);
  await expect(submitCreditGrant({ ...req, amount: 4 })).rejects.toMatchObject({ code: 'CREDIT_GRANT_CONFLICT' });
 });
 it('recovers after an increment and expired lease', async () => {
  const a = await user(1); const req = input([a.id]);
  const spy = jest.spyOn(User.collection, 'findOne').mockRejectedValueOnce(new Error('crash'));
  expect((await submitCreditGrant(req)).status).toBe('pending'); spy.mockRestore();
  await Operation.updateOne({ _id: req.key }, { $set: { leaseToken: 'dead', leaseUntil: new Date(0), nextAttemptAt: new Date(0) } });
  await Promise.all([processCreditGrantOperation(), processCreditGrantOperation()]);
  expect(await submitCreditGrant(req)).toMatchObject({ status: 'completed', modified: 1 });
  expect((await User.findById(a.id))!.bonusCredits.notes).toBe(3);
 });
 it('retries failed enqueue, honors consent, and keeps missing devices pending', async () => {
  const a = await user(1); const req = input([a.id]);
  const spy = jest.spyOn(notifications, 'enqueueAutomatedForUserWithStatus').mockRejectedValueOnce(new Error('crash')).mockResolvedValue({ queued: 1, durable: true });
  expect(await submitCreditGrant(req)).toMatchObject({ status: 'completed', notificationPending: 1 });
  await submitCreditGrant(req); expect(spy.mock.calls[0][5]).toBe(spy.mock.calls[1][5]); spy.mockRestore();
  await Preferences.create({ userId: a._id, account: false }); const opted = input([a.id]);
  await submitCreditGrant(opted); expect((await Operation.findById(opted.key))!.recipients[0].notification).toBe('suppressed');
  const b = await user(2); const pending = input([b.id]); expect(await submitCreditGrant(pending)).toMatchObject({ notificationPending: 1 });
  await PushDevice.create({ userId: b._id, token: 'ExponentPushToken[abcdefghijklmnopqrstuvwxyz]', platform: 'ios', active: true });
  expect(await submitCreditGrant(pending)).toMatchObject({ notificationPending: 0 });
  await PushDelivery.deleteMany({}); await submitCreditGrant(pending); expect(await PushDelivery.countDocuments()).toBe(0);
 });
 it('reports missing recipients and flags expired ambiguous enqueue for review', async () => {
  const a = await user(1); const req = input([a.id, new mongoose.Types.ObjectId().toString()]);
  const spy = jest.spyOn(notifications, 'enqueueAutomatedForUserWithStatus').mockRejectedValueOnce(new Error('crash'));
  await submitCreditGrant(req);
  await Operation.updateOne({ _id: req.key, 'recipients.userId': a.id }, { $set: { 'recipients.$.enqueueStartedAt': new Date(Date.now() - 31 * 86400000) } });
  expect(await submitCreditGrant(req)).toMatchObject({ status: 'partial', matched: 1, missing: 1, notificationReview: 1 });
  expect(spy).toHaveBeenCalledTimes(1);
 });
});

