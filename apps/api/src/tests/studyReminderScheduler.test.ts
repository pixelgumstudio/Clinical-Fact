import mongoose from 'mongoose';
import NotificationPreferences from '../models/NotificationPreferences';
import StudyReminderClaim from '../models/StudyReminderClaim';
import { User } from '../models/User';
import Quiz from '../models/Quiz';
import FlashcardSet from '../models/FlashcardSet';
import { findDueStudyReminder, isStudyReminderCurrent, commitStudyReminderDelivery, runStudyReminderScheduler } from '../services/studyReminderScheduler.service';
import { enqueueAutomatedForUser } from '../services/automatedNotification.service';

jest.mock('../services/automatedNotification.service', () => ({ enqueueAutomatedForUser: jest.fn() }));
const enqueue = enqueueAutomatedForUser as jest.Mock;
const { MongoMemoryServer } = require('mongodb-memory-server');
const pref = (time: string, zone = 'UTC', days = [0, 1, 2, 3, 4, 5, 6]) => ({ studyReminders: true, preferredTime: time, reminderDays: days, quietHours: { timeZone: zone } });

describe('study reminder time matching', () => {
  it('matches UTC, time zone and bounded catch-up', () => {
    expect(findDueStudyReminder(pref('09:00'), new Date('2026-12-07T09:04:59Z'))?.localDate).toBe('2026-12-07');
    expect(findDueStudyReminder(pref('09:00'), new Date('2026-12-07T20:59:00Z'))?.localDate).toBe('2026-12-07');
    expect(findDueStudyReminder(pref('09:00'), new Date('2026-12-07T21:00:00Z'))).toBeNull();
    expect(findDueStudyReminder(pref('23:00'), new Date('2026-12-08T00:01:00Z'))).toBeNull();
    expect(findDueStudyReminder(pref('10:00', 'Africa/Lagos'), new Date('2026-12-07T09:00:00Z'))?.localDate).toBe('2026-12-07');
    expect(findDueStudyReminder({ ...pref('09:00'), studyReminders: false }, new Date('2026-12-07T09:00:00Z'))).toBeNull();
    expect(findDueStudyReminder(pref('09:00', 'UTC', [0]), new Date('2026-12-07T09:00:00Z'))).toBeNull();
  });
  it('skips DST gaps and gives both fold instants the same local date', () => {
    expect(findDueStudyReminder(pref('02:30', 'America/New_York'), new Date('2026-03-08T07:30:00Z'))).toBeNull();
    const first = findDueStudyReminder(pref('01:30', 'America/New_York'), new Date('2026-11-01T05:30:00Z'));
    const second = findDueStudyReminder(pref('01:30', 'America/New_York'), new Date('2026-11-01T06:30:00Z'));
    expect(first?.localDate).toBe('2026-11-01');
    expect(second?.localDate).toBe(first?.localDate);
  });
});

describe('durable study reminders', () => {
  let mongo: any;
  const userId = new mongoose.Types.ObjectId();
  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri());
    await StudyReminderClaim.init();
  });
  beforeEach(async () => {
    await Promise.all([NotificationPreferences.deleteMany({}), StudyReminderClaim.deleteMany({}), User.deleteMany({}), Quiz.deleteMany({}), FlashcardSet.deleteMany({})]);
    enqueue.mockReset().mockResolvedValue({ queued: 1 });
    await User.create({ _id: userId, email: 'study@example.com', username: 'study', name: 'Study', hasCompletedSignup: true });
  });
  afterAll(async () => { await mongoose.disconnect(); await mongo.stop(); });
  const now = new Date('2026-12-07T09:00:00Z');
  it('deduplicates concurrent workers and restarts, including zero devices', async () => {
    await NotificationPreferences.create({ userId, ...pref('09:00') });
    enqueue.mockResolvedValue({ queued: 0 });
    await Promise.all([runStudyReminderScheduler(now), runStudyReminderScheduler(now)]);
    await runStudyReminderScheduler(now);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue.mock.calls[0][4]).toMatchObject({ destination: 'chat', studyReminderDate: '2026-12-07' });
    expect(enqueue.mock.calls[0][5]).toBe(`studyReminder:${userId}:2026-12-07:${enqueue.mock.calls[0][4].studyReminderGeneration}`);
  });
  it('directs the reminder to the most recently updated study type', async () => {
    await NotificationPreferences.create({ userId, ...pref('09:00') });
    await Quiz.collection.insertOne({ userId, updatedAt: new Date('2026-12-05') });
    await FlashcardSet.collection.insertOne({ userId, updatedAt: new Date('2026-12-06') });
    await runStudyReminderScheduler(now);
    expect(enqueue.mock.calls[0][4].destination).toBe('flashcards');
    await StudyReminderClaim.deleteMany({});
    await Quiz.collection.updateOne({ userId }, { $set: { updatedAt: new Date('2026-12-07') } });
    await runStudyReminderScheduler(now);
    expect(enqueue.mock.calls[1][4].destination).toBe('study');
  });
  it('rejects missing, banned, incomplete or opted-out users', async () => {
    await NotificationPreferences.create({ userId, ...pref('09:00') });
    await User.updateOne({ _id: userId }, { isBanned: true });
    await runStudyReminderScheduler(now);
    await StudyReminderClaim.deleteMany({});
    await User.updateOne({ _id: userId }, { isBanned: false, hasCompletedSignup: false });
    await runStudyReminderScheduler(now);
    await StudyReminderClaim.deleteMany({});
    await User.deleteMany({});
    await runStudyReminderScheduler(now);
    expect(enqueue).not.toHaveBeenCalled();
  });
  it('invalidates a queued reminder when preferences change', async () => {
    await NotificationPreferences.create({ userId, ...pref('09:00') });
    await runStudyReminderScheduler(now);
    const data = enqueue.mock.calls[0][4];
    expect(await isStudyReminderCurrent(userId.toString(), data)).toBe(true);
    await NotificationPreferences.updateOne({ userId }, { promotions: true });
    expect(await isStudyReminderCurrent(userId.toString(), data)).toBe(true);
    await NotificationPreferences.updateOne({ userId }, { preferredTime: '10:00' });
    expect(await isStudyReminderCurrent(userId.toString(), data)).toBe(false);
  });

  it('replaces a queued schedule and refuses the old generation', async () => {
    await NotificationPreferences.create({ userId, ...pref('09:00') });
    await runStudyReminderScheduler(now);
    const old = enqueue.mock.calls[0][4];
    await NotificationPreferences.updateOne({ userId }, { preferredTime: '10:00' });
    await Promise.all([runStudyReminderScheduler(new Date('2026-12-07T10:00:00Z')), runStudyReminderScheduler(new Date('2026-12-07T10:00:00Z'))]);
    expect(enqueue).toHaveBeenCalledTimes(2);
    const replacement = enqueue.mock.calls[1][4];
    expect(replacement.studyReminderGeneration).not.toBe(old.studyReminderGeneration);
    expect(await commitStudyReminderDelivery(userId.toString(), old)).toBe(false);
    expect(await commitStudyReminderDelivery(userId.toString(), replacement)).toBe(true);
  });
  it('validates deferred deliveries without rolling back the scheduler cache', async () => {
    await NotificationPreferences.create({ userId, ...pref('09:00', 'Asia/Tokyo') });
    const scheduled = new Date('2026-12-07T00:00:00Z');
    await runStudyReminderScheduler(scheduled);
    const data = enqueue.mock.calls[0][4];
    const later = new Date('2026-12-07T03:00:00Z');
    findDueStudyReminder(pref('09:00', 'Asia/Tokyo'), later);
    const formats = jest.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts');
    expect(await isStudyReminderCurrent(userId.toString(), data)).toBe(true);
    findDueStudyReminder(pref('09:00', 'Asia/Tokyo'), later);
    expect(formats).toHaveBeenCalledTimes(1);
    formats.mockRestore();
  });
  it('does not replace after submission has been committed', async () => {
    await NotificationPreferences.create({ userId, ...pref('09:00') });
    await runStudyReminderScheduler(now);
    const first = enqueue.mock.calls[0][4];
    expect(await commitStudyReminderDelivery(userId.toString(), first)).toBe(true);
    await NotificationPreferences.updateOne({ userId }, { preferredTime: '10:00' });
    await runStudyReminderScheduler(new Date('2026-12-07T10:00:00Z'));
    expect(enqueue).toHaveBeenCalledTimes(1);
  });
  it('recovers an outage but never sends yesterday on catch-up', async () => {
    await NotificationPreferences.create({ userId, ...pref('09:00') });
    await runStudyReminderScheduler(new Date('2026-12-07T15:00:00Z'));
    expect(enqueue).toHaveBeenCalledTimes(1);
    await StudyReminderClaim.deleteMany({});
    await NotificationPreferences.updateOne({ userId }, { preferredTime: '23:00' });
    await runStudyReminderScheduler(new Date('2026-12-08T00:15:00Z'));
    expect(enqueue).toHaveBeenCalledTimes(1);
  });
  it('preserves an in-progress generation after a lease expires', async () => {
    await NotificationPreferences.create({ userId, ...pref('09:00') });
    enqueue.mockRejectedValueOnce(new Error('interrupted'));
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    await runStudyReminderScheduler(now);
    await runStudyReminderScheduler(new Date('2026-12-07T09:01:00Z'));
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(enqueue.mock.calls[0][5]).toBe(enqueue.mock.calls[1][5]);
    spy.mockRestore();
  });
  it('deduplicates the repeated DST hour', async () => {
    await NotificationPreferences.create({ userId, ...pref('01:30', 'America/New_York') });
    await runStudyReminderScheduler(new Date('2026-11-01T05:30:00Z'));
    await runStudyReminderScheduler(new Date('2026-11-01T06:30:00Z'));
    expect(enqueue).toHaveBeenCalledTimes(1);
  });
});
