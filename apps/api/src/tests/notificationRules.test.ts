import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import { User } from '../models/User';
import ChatSession from '../models/ChatSession';
import PushDevice from '../models/PushDevice';
import PushDelivery from '../models/PushDelivery';
import NotificationPreferences from '../models/NotificationPreferences';
import NotificationRule from '../models/NotificationRule';
import NotificationRuleClaim from '../models/NotificationRuleClaim';
import { listRules, createRule, updateRule, deleteRule, runRule, previewRule } from '../controllers/adminNotificationRule.controller';
import { isRuleDeliveryEligible, previewAudience, runRuleById } from '../services/notificationRule.service';
import { enqueueAutomatedForUserWithStatus } from '../services/automatedNotification.service';
import { sendQueuedDelivery } from '../services/pushDelivery.service';
import { Expo } from 'expo-server-sdk';

const { MongoMemoryServer } = require('mongodb-memory-server');
const app = express(); app.use(express.json());
app.get('/rules', listRules); app.post('/rules', createRule); app.post('/rules/preview', previewRule);
app.patch('/rules/:id', updateRule); app.delete('/rules/:id', deleteRule); app.post('/rules/:id/run', runRule);
const base = { name: 'First chat', triggerType: 'no_first_chat', triggerParams: { days: 0 }, title: 'Hello', body: 'Start a chat', cooldownDays: 7 };

describe('automated notification rules', () => {
  let mongo: any;
  const id = new mongoose.Types.ObjectId();
  const token = 'ExpoPushToken[rule-test]';
  beforeAll(async () => {
    mongo = await MongoMemoryServer.create(); await mongoose.connect(mongo.getUri());
    await Promise.all([PushDevice.init(), PushDelivery.init(), NotificationRuleClaim.init()]);
  });
  beforeEach(async () => {
    await Promise.all([User.deleteMany({}), ChatSession.deleteMany({}), PushDevice.deleteMany({}), PushDelivery.deleteMany({}), NotificationPreferences.deleteMany({}), NotificationRule.deleteMany({}), NotificationRuleClaim.deleteMany({})]);
    await User.create({ _id: id, email: 'rules@example.com', username: 'rules', name: 'Rules' });
    await PushDevice.create({ userId: id, token, platform: 'ios' });
    await NotificationPreferences.create({ userId: id, learningSuggestions: true, productUpdates: true });
  });
  afterAll(async () => { await mongoose.disconnect(); await mongo.stop(); });

  it('provides CRUD, defaults disabled, and rejects unsafe inputs', async () => {
    const created = await request(app).post('/rules').send(base);
    expect(created.status).toBe(200);
    expect(created.body.data).toMatchObject({ isActive: false, category: 'learningSuggestions', data: { destination: 'chat' } });
    const ruleId = created.body.data._id;
    expect((await request(app).get('/rules')).body.data).toHaveLength(1);
    expect((await request(app).patch(`/rules/${ruleId}`).send({ isActive: 'false' })).status).toBe(400);
    expect((await request(app).post('/rules').send({ ...base, isActive: true })).status).toBe(400);
    expect((await request(app).post('/rules').send({ ...base, cooldownDays: 0 })).status).toBe(400);
    expect((await request(app).post('/rules').send({ ...base, scheduledAt: null })).status).toBe(200);
    expect((await request(app).patch(`/rules/${ruleId}`).send({ scheduledAt: null })).status).toBe(200);
    expect((await request(app).patch(`/rules/${ruleId}`).send({ data: { destination: 'https://bad' } })).status).toBe(400);
    expect((await request(app).post('/rules').send({ ...base, triggerType: 'subscription_expiring' })).status).toBe(400);
    expect((await request(app).post('/rules/preview').send({ triggerType: 'no_first_chat', triggerParams: { days: 0 }, audienceFilter: { $where: 'true' } })).status).toBe(400);
    expect((await request(app).post(`/rules/${ruleId}/run`).send({})).body.data.sent).toBe(0);
    await NotificationRuleClaim.create({ ruleId, userId: id });
    expect((await request(app).delete(`/rules/${ruleId}`)).body.data.deleted).toBe(true);
    expect(await NotificationRuleClaim.countDocuments({ ruleId })).toBe(0);
  });
  it('checks actual user messages and excludes banned accounts in preview and delivery', async () => {
    await ChatSession.create({ userId: id, title: 'Empty', sourceType: 'medical_qa', messages: [] });
    expect((await previewAudience(base)).matched).toBe(1);
    const rule = await NotificationRule.create({ ...base, isActive: true, category: 'learningSuggestions', data: { destination: 'chat' } });
    expect(await isRuleDeliveryEligible(rule.id, id.toString(), '0')).toBe(true);
    await ChatSession.updateOne({ userId: id }, { $push: { messages: { role: 'user', content: 'Question' } } });
    expect((await previewAudience(base)).matched).toBe(0);
    expect(await isRuleDeliveryEligible(rule.id, id.toString(), '0')).toBe(false);
    await ChatSession.deleteMany({}); await User.updateOne({ _id: id }, { isBanned: true });
    expect((await previewAudience(base)).matched).toBe(0);
  });
  it('matches the five triggers and enforces the actual audience filters', async () => {
    const old = new Date(Date.now() - 10 * 86400000);
    await User.collection.updateOne({ _id: id }, { $set: { createdAt: old, lastActiveAt: old, hasCompletedSignup: false, subscription: 'FREE' } });
    for (const triggerType of ['inactive_days', 'signup_incomplete', 'zero_content_after_signup', 'no_first_chat']) {
      expect((await previewAudience({ triggerType, triggerParams: { days: 3 }, audienceFilter: { plan: 'FREE' } })).matched).toBe(1);
      expect((await previewAudience({ triggerType, triggerParams: { days: 3 }, audienceFilter: { plan: 'PRO' } })).matched).toBe(0);
    }
    expect((await previewAudience({ triggerType: 'scheduled_broadcast', triggerParams: {}, audienceFilter: { plan: 'FREE' } })).matched).toBe(1);
    expect((await previewAudience({ triggerType: 'scheduled_broadcast', triggerParams: {}, audienceFilter: { targetUserIds: [] } })).matched).toBe(0);
  });
  it('accepts the admin create and edit payload with a cleared schedule', async () => {
    const payload = { name: 'Inactive', triggerType: 'inactive_days', triggerParams: { days: 7 }, audienceFilter: {}, title: 'Hello', body: 'Come back', cooldownDays: 7, category: 'learningSuggestions', scheduledAt: null, isActive: false };
    const created = await request(app).post('/rules').send(payload);
    expect(created.status).toBe(200);
    const { isActive, ...edit } = payload;
    expect((await request(app).patch(`/rules/${created.body.data._id}`).send(edit)).status).toBe(200);
    expect((await request(app).post('/rules/preview').send({ triggerType: payload.triggerType, triggerParams: payload.triggerParams, audienceFilter: {}, category: payload.category })).status).toBe(200);
  });
  it('does not start cooldown when no durable delivery can be created', async () => {
    await PushDevice.deleteMany({});
    const rule = await NotificationRule.create({ ...base, isActive: true, category: 'learningSuggestions', data: { destination: 'chat' } });
    expect((await runRuleById(rule.id)).sent).toBe(0);
    expect((await NotificationRuleClaim.findOne({ ruleId: rule._id }))?.completedAt).toBeFalsy();
    await PushDevice.create({ userId: id, token, platform: 'ios' });
    expect((await runRuleById(rule.id)).sent).toBe(1);
  });
  it('deduplicates concurrent runs and marks cooldown only after enqueue', async () => {
    const rule = await NotificationRule.create({ ...base, isActive: true, category: 'learningSuggestions', data: { destination: 'chat' } });
    const results = await Promise.all(Array.from({ length: 8 }, () => runRuleById(rule.id)));
    expect(results.reduce((n, r) => n + r.sent, 0)).toBe(1);
    expect(await PushDelivery.countDocuments()).toBe(1);
    expect((await NotificationRuleClaim.findOne({ ruleId: rule._id }))?.completedAt).toBeTruthy();
    expect((await runRuleById(rule.id)).sent).toBe(0);
  });
  it('recovers a partially enqueued event without duplicates', async () => {
    const rule = await NotificationRule.create({ ...base, isActive: true, category: 'learningSuggestions', data: { destination: 'chat' } });
    await NotificationRuleClaim.create({ ruleId: rule._id, userId: id, eventId: 'prior-event', leaseUntil: new Date(0) });
    await enqueueAutomatedForUserWithStatus(id.toString(), base.title, base.body, 'learningSuggestions', { destination: 'chat', ruleId: rule.id, ruleRevision: '0' }, `rule:${rule.id}:prior-event`);
    expect((await runRuleById(rule.id)).sent).toBe(1);
    expect(await PushDelivery.countDocuments()).toBe(1);
    expect((await NotificationRuleClaim.findOne({ ruleId: rule._id }))?.completedAt).toBeTruthy();
  });
  it('does not consume a future broadcast, and keeps its queued delivery valid after completion', async () => {
    const rule = await NotificationRule.create({ ...base, triggerType: 'scheduled_broadcast', triggerParams: {}, scheduledAt: new Date(Date.now() + 3600000), isActive: true, category: 'productUpdates', data: { destination: 'home' } });
    expect((await runRuleById(rule.id)).sent).toBe(0);
    expect((await NotificationRule.findById(rule.id))?.isActive).toBe(true);
    await NotificationRule.updateOne({ _id: rule._id }, { scheduledAt: new Date(0) });
    expect((await runRuleById(rule.id)).sent).toBe(1);
    expect((await NotificationRule.findById(rule.id))?.isActive).toBe(false);
    expect(await isRuleDeliveryEligible(rule.id, id.toString(), '0')).toBe(true);
    expect((await request(app).patch(`/rules/${rule.id}`).send({ isActive: false })).status).toBe(200);
    expect(await isRuleDeliveryEligible(rule.id, id.toString(), '0')).toBe(false);
    await NotificationRule.updateOne({ _id: rule._id }, { isActive: true });
    expect((await runRuleById(rule.id)).sent).toBe(0);
    expect(await PushDelivery.countDocuments()).toBe(1);
  });
  it('invalidates queued state-based messages when a rule is edited or paused', async () => {
    const rule = await NotificationRule.create({ ...base, isActive: true, category: 'learningSuggestions', data: { destination: 'chat' } });
    expect(await isRuleDeliveryEligible(rule.id, id.toString(), '0')).toBe(true);
    expect((await request(app).patch(`/rules/${rule.id}`).send({ body: 'Updated message' })).status).toBe(200);
    expect(await isRuleDeliveryEligible(rule.id, id.toString(), '0')).toBe(false);
    expect(await isRuleDeliveryEligible(rule.id, id.toString(), '1')).toBe(true);
    expect((await request(app).patch(`/rules/${rule.id}`).send({ isActive: false })).status).toBe(200);
    expect(await isRuleDeliveryEligible(rule.id, id.toString(), '1')).toBe(false);
  });
  it('suppresses a deferred message if the user completes the action', async () => {
    const rule = await NotificationRule.create({ ...base, isActive: true, category: 'learningSuggestions', data: { destination: 'chat' } });
    await runRuleById(rule.id);
    const delivery = await PushDelivery.findOne();
    expect(delivery).toBeTruthy();
    await ChatSession.create({ userId: id, title: 'First chat', sourceType: 'medical_qa', messages: [{ role: 'user', content: 'Question' }] });
    const send = jest.spyOn(Expo.prototype, 'sendPushNotificationsAsync');
    expect(await sendQueuedDelivery(delivery!.id)).toBe('suppressed');
    expect(send).not.toHaveBeenCalled();
  });
  it('sends an eligible rule delivery through the worker', async () => {
    const rule = await NotificationRule.create({ ...base, isActive: true, category: 'learningSuggestions', data: { destination: 'chat' } });
    const send = jest.spyOn(Expo.prototype, 'sendPushNotificationsAsync').mockResolvedValue([{ status: 'ok', id: 'rule-ticket' }]);
    await runRuleById(rule.id);
    const delivery = await PushDelivery.findOne();
    expect(await sendQueuedDelivery(delivery!.id)).toBe('accepted');
    expect(send).toHaveBeenCalledTimes(1);
    expect((await PushDelivery.findById(delivery!._id))?.state).toBe('receipt_pending');
  });
});
