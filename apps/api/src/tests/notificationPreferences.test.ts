import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import userRoutes from '../routes/user.routes';
import { User } from '../models/User';
import NotificationPreferences from '../models/NotificationPreferences';
import { defaults, quietUntil, validatePatch } from '../services/notificationPreferences.service';
import { generateAccessToken } from '../utils/jwt';
const { MongoMemoryServer } = require('mongodb-memory-server');
const app = express(); app.use(express.json()); app.use('/api/v1/user', userRoutes);

describe('notification preferences', () => {
  let mongo: any; let auth: string;
  beforeAll(async () => {
    mongo = await MongoMemoryServer.create(); await mongoose.connect(mongo.getUri());
    const user = await User.create({ email: 'preferences@example.com', username: 'prefs', name: 'Prefs' });
    auth = `Bearer ${generateAccessToken({ userId: user.id, email: user.email, username: user.username })}`;
  });
  afterAll(async () => { await mongoose.disconnect(); await mongo.stop(); });
  it('requires authentication and keeps settings isolated between accounts', async () => {
    expect((await request(app).get('/api/v1/user/notification-preferences')).status).toBe(401);
    const other = await User.create({ email: 'other-prefs@example.com', username: 'otherprefs', name: 'Other' });
    const otherAuth = `Bearer ${generateAccessToken({ userId: other.id, email: other.email, username: other.username })}`;
    expect((await request(app).patch('/api/v1/user/notification-preferences').set('Authorization', otherAuth).send({ promotions: true })).status).toBe(200);
    expect((await request(app).get('/api/v1/user/notification-preferences').set('Authorization', auth)).body.data.preferences.promotions).toBe(false);
    expect((await request(app).get('/api/v1/user/notification-preferences').set('Authorization', otherAuth)).body.data.preferences.promotions).toBe(true);
    await NotificationPreferences.deleteMany({ userId: other.id });
  });
  it('returns defaults and merges partial updates', async () => {
    const get = () => request(app).get('/api/v1/user/notification-preferences').set('Authorization', auth);
    expect((await get()).body.data.preferences).toEqual(defaults);
    const patch = (body: any) => request(app).patch('/api/v1/user/notification-preferences').set('Authorization', auth).send(body);
    expect((await patch({ productUpdates: true, quietHours: { enabled: true, timeZone: 'America/New_York' } })).status).toBe(200);
    expect((await patch({ quietHours: { start: '21:00' } })).body.data.preferences).toEqual({ ...defaults, productUpdates: true, quietHours: { ...defaults.quietHours, enabled: true, start: '21:00', timeZone: 'America/New_York' } });
    expect(await NotificationPreferences.countDocuments()).toBe(1);
    for (const body of [{ results: 1 }, { quietHours: { timeZone: 'No/Such' } }, { preferredTime: '24:00' }, { reminderDays: [7] }, { extra: true }]) expect((await patch(body)).status).toBe(400);
  });
  it('activates consented categories once without overwriting an explicit opt-out', async () => {
    const user = await User.create({ email: 'onboarding-prefs@example.com', username: 'onboardingprefs', name: 'Onboarding' });
    const token = `Bearer ${generateAccessToken({ userId: user.id, email: user.email, username: user.username })}`;
    const consent = () => request(app).post('/api/v1/user/notification-preferences/onboarding-consent').set('Authorization', token).send({ timeZone: 'Africa/Lagos' });
    expect((await request(app).post('/api/v1/user/notification-preferences/onboarding-consent').send({ timeZone: 'UTC' })).status).toBe(401);
    const first = await consent();
    expect(first.status).toBe(200);
    expect(first.body.data.preferences).toMatchObject({ studyReminders: true, learningSuggestions: true, productUpdates: true, promotions: false, quietHours: { timeZone: 'Africa/Lagos' } });
    await request(app).patch('/api/v1/user/notification-preferences').set('Authorization', token).send({ productUpdates: false, studyReminders: false });
    const again = await consent();
    expect(again.body.data.preferences).toMatchObject({ productUpdates: false, studyReminders: false, learningSuggestions: true, promotions: false });
    expect((await request(app).post('/api/v1/user/notification-preferences/onboarding-consent').set('Authorization', token).send({ timeZone: 'Not/AZone' })).status).toBe(400);
  });
});

describe('quiet hours', () => {
  const prefs = (start: string, end: string, timeZone: string) => ({ ...defaults, quietHours: { enabled: true, start, end, timeZone } });
  it('handles overnight UTC and equal boundaries', () => {
    expect(quietUntil(prefs('22:00', '07:00', 'UTC'), new Date('2026-01-01T23:30:00Z'))?.toISOString()).toBe('2026-01-02T07:00:00.000Z');
    expect(quietUntil(prefs('07:00', '07:00', 'UTC'), new Date('2026-01-01T07:00:00Z'))).toBeNull();
  });
  it('resolves skipped and repeated local times using actual instants', () => {
    expect(quietUntil(prefs('01:00', '02:30', 'America/New_York'), new Date('2026-03-08T06:30:00Z'))?.toISOString()).toBe('2026-03-08T07:00:00.000Z');
    expect(quietUntil(prefs('22:00', '02:30', 'America/New_York'), new Date('2026-11-01T05:30:00Z'))?.toISOString()).toBe('2026-11-01T07:30:00.000Z');
  });
  it('validates strict input', () => {
    expect(() => validatePatch({ quietHours: { start: '7:00' } })).toThrow();
    expect(() => validatePatch({ reminderDays: [1, 1] })).toThrow();
  });
});
