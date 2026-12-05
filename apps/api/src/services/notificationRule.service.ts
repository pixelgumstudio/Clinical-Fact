import { randomUUID } from 'crypto';
import mongoose from 'mongoose';
import NotificationRule from '../models/NotificationRule';
import NotificationRuleClaim from '../models/NotificationRuleClaim';
import PushDevice from '../models/PushDevice';
import PushDelivery from '../models/PushDelivery';
import OptionalPushFrequency from '../models/OptionalPushFrequency';
import { User } from '../models/User';
import Note from '../models/Note';
import Quiz from '../models/Quiz';
import FlashcardSet from '../models/FlashcardSet';
import Chat from '../models/Chat';
import ChatSession from '../models/ChatSession';
import { enqueueAutomatedForUserWithStatus } from './automatedNotification.service';

const DAY = 86400000;
const LEASE = 60 * 60 * 1000;
const types = ['inactive_days', 'signup_incomplete', 'zero_content_after_signup', 'no_first_chat', 'scheduled_broadcast'];
const object = (v: any) => v && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const keys = (v: any, allowed: string[]) => object(v) && Object.keys(v).every(k => allowed.includes(k));
const text = (v: any, max: number) => typeof v === 'string' && !!v.trim() && v.length <= max;
const date = (v: any) => typeof v === 'string' && /^\d{4}-\d\d-\d\d(?:T.*Z)?$/.test(v) && Number.isFinite(Date.parse(v));

/** Validate the complete, merged rule (also used for preview input). */
export function validateRule(input: any, preview = false): any {
  const allowed = ['name', 'description', 'triggerType', 'triggerParams', 'audienceFilter', 'title', 'body', 'category', 'data', 'cooldownDays', 'isActive', 'scheduledAt', 'channel', 'sequenceGroup'];
  if (!keys(input, allowed)) throw new Error('Unknown or invalid rule fields');
  if (!types.includes(input.triggerType)) throw new Error('Invalid triggerType');
  const p = input.triggerParams ?? {};
  if (!keys(p, input.triggerType === 'scheduled_broadcast' ? [] : ['days'])) throw new Error('Invalid triggerParams');
  if (input.triggerType !== 'scheduled_broadcast' && (!Number.isInteger(p.days) || p.days < (input.triggerType === 'inactive_days' ? 1 : 0) || p.days > 3650)) throw new Error('Invalid triggerParams.days');
  const a = input.audienceFilter ?? {};
  if (!keys(a, ['plan', 'goals', 'contentTypes', 'frustrations', 'referralSource', 'reviewStyle', 'lastActiveWithinDays', 'signupDateFrom', 'signupDateTo', 'targetUserIds', 'hasNotes', 'studyMethod'])) throw new Error('Invalid audienceFilter');
  if (a.plan !== undefined && !['ALL', 'FREE', 'PRO'].includes(a.plan)) throw new Error('Invalid audience plan');
  for (const k of ['goals', 'contentTypes', 'frustrations', 'targetUserIds']) if (a[k] !== undefined && (!Array.isArray(a[k]) || a[k].length > 100 || a[k].some((x: any) => !text(x, 100) || (k === 'targetUserIds' && !mongoose.isValidObjectId(x))))) throw new Error(`Invalid ${k}`);
  for (const k of ['referralSource', 'reviewStyle']) if (a[k] !== undefined && !text(a[k], 100)) throw new Error(`Invalid ${k}`);
  if (a.lastActiveWithinDays !== undefined && (!Number.isInteger(a.lastActiveWithinDays) || a.lastActiveWithinDays < 0 || a.lastActiveWithinDays > 3650)) throw new Error('Invalid lastActiveWithinDays');
  for (const k of ['signupDateFrom', 'signupDateTo']) if (a[k] !== undefined && !date(a[k])) throw new Error(`Invalid ${k}`);
  if (a.signupDateFrom && a.signupDateTo && new Date(a.signupDateFrom) > new Date(a.signupDateTo)) throw new Error('Invalid signup range');
  if (a.hasNotes !== undefined && ![true, false, 'true', 'false'].includes(a.hasNotes)) throw new Error('Invalid hasNotes');
  if (a.studyMethod !== undefined && !['quiz', 'flashcards', 'either', 'none'].includes(a.studyMethod)) throw new Error('Invalid studyMethod');
  if (input.scheduledAt != null && !date(input.scheduledAt)) throw new Error('Invalid scheduledAt');
  if (!preview && input.triggerType === 'scheduled_broadcast' && !input.scheduledAt) throw new Error('scheduledAt is required');
  if (input.category !== undefined && !['learningSuggestions', 'productUpdates', 'promotions'].includes(input.category)) throw new Error('Invalid category');
  if (preview) return { triggerType: input.triggerType, triggerParams: p, audienceFilter: a, scheduledAt: input.scheduledAt };
  if (!text(input.name, 120) || !text(input.title, 120) || !text(input.body, 500)) throw new Error('name, title and body are required');
  for (const s of [input.title, input.body]) {
    const stripped = s.replace(/\{\{\s*days\s*\}\}/g, '');
    if (/[{}]/.test(stripped) || (s.includes('{{') && input.triggerType === 'scheduled_broadcast')) throw new Error('Unsupported template placeholder');
  }
  for (const k of ['description', 'sequenceGroup']) if (input[k] !== undefined && (typeof input[k] !== 'string' || input[k].length > 500)) throw new Error(`Invalid ${k}`);
  if (input.channel !== undefined && input.channel !== 'push') throw new Error('Only push is supported');
  if (input.isActive !== undefined && typeof input.isActive !== 'boolean') throw new Error('Invalid isActive');
  if (input.cooldownDays !== undefined && (!Number.isInteger(input.cooldownDays) || input.cooldownDays < (input.triggerType === 'scheduled_broadcast' ? 0 : 1) || input.cooldownDays > 3650)) throw new Error('Invalid cooldownDays');
  const category = input.category ?? (input.triggerType === 'scheduled_broadcast' ? 'productUpdates' : 'learningSuggestions');
  if (!['learningSuggestions', 'productUpdates', 'promotions'].includes(category)) throw new Error('Invalid category');
  const data = input.data ?? {};
  if (!keys(data, ['destination']) || (data.destination !== undefined && !['study', 'chat', 'home'].includes(data.destination))) throw new Error('Invalid data');
  return { ...input, triggerParams: p, audienceFilter: a, category, data: { destination: data.destination ?? (input.triggerType === 'no_first_chat' ? 'chat' : 'home') }, cooldownDays: input.cooldownDays ?? 7, isActive: input.isActive ?? false };
}

function userFilter(rule: any, now: Date): any {
  const a = rule.audienceFilter || {}, p = rule.triggerParams || {};
  const parts: any[] = [{ isBanned: { $ne: true } }];
  const cutoff = new Date(now.getTime() - (p.days || 0) * DAY);
  if (rule.triggerType === 'inactive_days') parts.push({ lastActiveAt: { $ne: null, $lte: cutoff } });
  if (rule.triggerType === 'signup_incomplete') parts.push({ hasCompletedSignup: false, createdAt: { $lte: cutoff } });
  if (['zero_content_after_signup', 'no_first_chat'].includes(rule.triggerType)) parts.push({ createdAt: { $lte: cutoff } });
  if (a.plan && a.plan !== 'ALL') parts.push({ subscription: a.plan });
  for (const k of ['goals', 'contentTypes', 'frustrations']) if (a[k]?.length) parts.push({ [k]: { $in: a[k] } });
  for (const k of ['referralSource', 'reviewStyle']) if (a[k]) parts.push({ [k]: a[k] });
  if (a.lastActiveWithinDays !== undefined) parts.push({ lastActiveAt: { $gte: new Date(now.getTime() - a.lastActiveWithinDays * DAY) } });
  if (a.signupDateFrom) parts.push({ createdAt: { $gte: new Date(a.signupDateFrom) } });
  if (a.signupDateTo) { const d = new Date(a.signupDateTo); if (a.signupDateTo.length === 10) d.setUTCHours(23, 59, 59, 999); parts.push({ createdAt: { $lte: d } }); }
  if (a.targetUserIds !== undefined) parts.push({ _id: { $in: a.targetUserIds.map((x: string) => new mongoose.Types.ObjectId(x)) } });
  return { $and: parts };
}

async function matchesContent(rule: any, userId: any): Promise<boolean> {
  const a = rule.audienceFilter || {};
  const needsNotes = rule.triggerType === 'zero_content_after_signup' || a.hasNotes !== undefined;
  const needsStudy = rule.triggerType === 'zero_content_after_signup' || a.studyMethod;
  const [note, quiz, cards, chat, session] = await Promise.all([
    needsNotes ? Note.exists({ userId, deletedAt: null }) : null,
    needsStudy ? Quiz.exists({ userId }) : null,
    needsStudy ? FlashcardSet.exists({ userId }) : null,
    rule.triggerType === 'no_first_chat' ? Chat.exists({ userId, 'messages.role': 'user' }) : null,
    rule.triggerType === 'no_first_chat' ? ChatSession.exists({ userId, 'messages.role': 'user' }) : null,
  ]);
  if (rule.triggerType === 'zero_content_after_signup' && (note || quiz || cards)) return false;
  if (rule.triggerType === 'no_first_chat' && (chat || session)) return false;
  if (a.hasNotes !== undefined && Boolean(note) !== (a.hasNotes === true || a.hasNotes === 'true')) return false;
  if (a.studyMethod === 'quiz' && !quiz || a.studyMethod === 'flashcards' && !cards || a.studyMethod === 'either' && !quiz && !cards || a.studyMethod === 'none' && (quiz || cards)) return false;
  return true;
}

async function matches(rule: any, userId: any, now = new Date()): Promise<boolean> {
  return !!await User.exists({ $and: [userFilter(rule, now), { _id: userId }] }) && await matchesContent(rule, userId);
}

/** Fail closed for removed or paused state-based rules. Completed broadcasts remain valid. */
export async function isRuleDeliveryEligible(ruleId: string, userId: string, ruleRevision: string): Promise<boolean> {
  if (!mongoose.isValidObjectId(ruleId) || !mongoose.isValidObjectId(userId) || !/^(0|[1-9]\d*)$/.test(ruleRevision || '')) return false;
  const rule = await NotificationRule.findById(ruleId).lean();
  if (!rule || rule.revision !== Number(ruleRevision) || (!rule.isActive && (rule.triggerType !== 'scheduled_broadcast' || rule.completedRevision !== rule.revision))) return false;
  return matches(rule, userId);
}

export async function previewAudience(input: any): Promise<{ matched: number }> {
  const rule = validateRule(input, true);
  let matched = 0;
  for await (const user of User.find(userFilter(rule, new Date())).select('_id').lean().cursor()) if (await matchesContent(rule, user._id)) matched++;
  return { matched };
}

async function claim(rule: any, userId: any, now: Date): Promise<any> {
  await NotificationRuleClaim.updateOne({ ruleId: rule._id, userId }, { $setOnInsert: { ruleId: rule._id, userId } }, { upsert: true }).catch((e: any) => { if (e.code !== 11000) throw e; });
  const old = await NotificationRuleClaim.findOne({ ruleId: rule._id, userId }).lean();
  if (!old || (old.leaseUntil && old.leaseUntil > now) || (old.completedAt && (rule.triggerType === 'scheduled_broadcast' || old.completedAt.getTime() > now.getTime() - rule.cooldownDays * DAY))) return null;
  const leaseToken = randomUUID();
  return NotificationRuleClaim.findOneAndUpdate({ _id: old._id, updatedAt: old.updatedAt, $or: [{ leaseUntil: { $exists: false } }, { leaseUntil: null }, { leaseUntil: { $lte: now } }] }, { $set: { eventId: old.eventId || randomUUID(), leaseToken, leaseUntil: new Date(now.getTime() + LEASE) } }, { new: true }).lean();
}

export async function runRuleById(id: string, dryRun = false): Promise<{ matched: number; sent: number; skippedCooldown: number }> {
  const rule = await NotificationRule.findById(id).lean();
  if (!rule) throw new Error('Notification rule not found');
  if (dryRun) { const { matched } = await previewAudience({ triggerType: rule.triggerType, triggerParams: rule.triggerParams, audienceFilter: rule.audienceFilter }); return { matched, sent: 0, skippedCooldown: 0 }; }
  const now = new Date();
  if (!rule.isActive || (rule.triggerType !== 'scheduled_broadcast' && rule.cooldownDays < 1) || (rule.triggerType === 'scheduled_broadcast' && (!rule.scheduledAt || rule.scheduledAt > now))) return { matched: 0, sent: 0, skippedCooldown: 0 };
  const leaseToken = randomUUID();
  const locked = await NotificationRule.findOneAndUpdate({ _id: id, isActive: true, $or: [{ leaseUntil: { $exists: false } }, { leaseUntil: null }, { leaseUntil: { $lte: now } }] }, { $set: { leaseToken, leaseUntil: new Date(now.getTime() + LEASE) } }, { new: true }).lean();
  if (!locked) return { matched: 0, sent: 0, skippedCooldown: 0 };
  let matched = 0, sent = 0, skippedCooldown = 0, busy = false;
  try {
    for await (const user of User.find(userFilter(locked, now)).select('_id').lean().cursor()) {
      if (!await matchesContent(locked, user._id)) continue;
      matched++;
      const current = await NotificationRule.exists({ _id: id, isActive: true, leaseToken, revision: locked.revision });
      if (!current) { busy = true; break; }
      const acquired = await claim(locked, user._id, new Date());
      if (!acquired) {
        skippedCooldown++;
        if (await NotificationRuleClaim.exists({ ruleId: locked._id, userId: user._id, leaseUntil: { $gt: new Date() } })) busy = true;
        continue;
      }
      try {
        const render = (s: string) => s.replace(/\{\{\s*days\s*\}\}/g, String((locked.triggerParams as any)?.days));
        const outcome = await enqueueAutomatedForUserWithStatus(user._id.toString(), render(locked.title), render(locked.body), locked.category as any, { destination: (locked.data as any).destination, ruleId: id, ruleRevision: String(locked.revision) }, `rule:${id}:${acquired.eventId}`);
        if (outcome.durable) {
          sent++;
          await NotificationRuleClaim.updateOne({ _id: acquired._id, leaseToken: acquired.leaseToken }, { $set: { completedAt: new Date() }, $unset: { leaseUntil: 1, leaseToken: 1, eventId: 1 } });
        } else await NotificationRuleClaim.updateOne({ _id: acquired._id, leaseToken: acquired.leaseToken }, { $unset: { leaseUntil: 1, leaseToken: 1 } });
      } catch (error) {
        await NotificationRuleClaim.updateOne({ _id: acquired._id, leaseToken: acquired.leaseToken }, { $unset: { leaseUntil: 1, leaseToken: 1 } });
        throw error;
      }
    }
    await NotificationRule.updateOne({ _id: id, leaseToken, revision: locked.revision, isActive: true }, { $set: { lastRunAt: new Date(), lastRunMatched: matched, lastRunSent: sent, ...(locked.triggerType === 'scheduled_broadcast' && !busy ? { isActive: false, completedRevision: locked.revision } : {}) } });
    return { matched, sent, skippedCooldown };
  } finally { await NotificationRule.updateOne({ _id: id, leaseToken }, { $unset: { leaseUntil: 1, leaseToken: 1 } }); }
}

export async function processNotificationRules(): Promise<void> {
  for await (const rule of NotificationRule.find({ isActive: true }).select('_id').lean().cursor()) {
    try { await runRuleById(rule._id.toString()); } catch (error) { console.error('[notification rules] run failed', error); }
  }
}

/** Await after connecting MongoDB and before starting any enqueue or delivery worker. */
export async function initializeNotificationRuleIndexes(): Promise<void> {
  await Promise.all([PushDevice.createIndexes(), PushDelivery.createIndexes(), NotificationRuleClaim.createIndexes(), OptionalPushFrequency.createIndexes()]);
}

export function startNotificationRuleScheduler(intervalMs = 60_000): () => void {
  const run = () => void processNotificationRules().catch(error => console.error('[notification rules] scheduler failed', error));
  run();
  const timer = setInterval(run, intervalMs);
  return () => clearInterval(timer);
}
