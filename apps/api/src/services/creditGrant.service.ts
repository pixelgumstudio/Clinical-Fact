import { createHash, randomUUID } from 'crypto';
import mongoose from 'mongoose';
import CreditGrantOperation from '../models/CreditGrantOperation';
import PushDelivery from '../models/PushDelivery';
import { User } from '../models/User';
import { enqueueAutomatedForUserWithStatus } from './automatedNotification.service';
import { getPreferences } from './notificationPreferences.service';

export type CreditFeature = 'notes' | 'quizzes' | 'flashcards' | 'chats' | 'medicalChats';
export class CreditGrantConflictError extends Error {
  readonly code = 'CREDIT_GRANT_CONFLICT';
  constructor() { super('Idempotency key already used for a different credit grant'); this.name = 'CreditGrantConflictError'; }
}
const features: CreditFeature[] = ['notes', 'quizzes', 'flashcards', 'chats', 'medicalChats'];
const LEASE_MS = 60_000;
const RETRY_MS = 60_000;
const RETENTION_SAFETY_MS = 29 * 24 * 60 * 60 * 1000;
const MAX_USERS = 10000;

type Input = { key: string; userIds: string[]; feature: CreditFeature; amount: number };
type Result = { operationId: string; status: 'pending' | 'completed' | 'partial'; matched: number; modified: number; missing: number; notificationPending: number; notificationReview: number };
function result(op: any): Result {
  const applied = op.recipients.filter((r: any) => r.grant === 'applied').length;
  return { operationId: op._id, status: op.recipients.some((r: any) => r.grant === 'pending') ? 'pending' : op.recipients.some((r: any) => r.grant === 'missing') ? 'partial' : 'completed', matched: applied, modified: applied, missing: op.recipients.filter((r: any) => r.grant === 'missing').length, notificationPending: op.recipients.filter((r: any) => r.grant === 'applied' && r.notification === 'pending').length, notificationReview: op.recipients.filter((r: any) => r.notification === 'review').length };
}

export async function submitCreditGrant(input: Input): Promise<Result> {
  if (!input || typeof input.key !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(input.key)) throw new Error('Invalid idempotency key');
  if (!Array.isArray(input.userIds) || !input.userIds.length || input.userIds.length > MAX_USERS || input.userIds.some(id => typeof id !== 'string' || !/^[0-9a-f]{24}$/i.test(id))) throw new Error('Invalid userIds');
  if (!features.includes(input.feature) || !Number.isSafeInteger(input.amount) || input.amount <= 0) throw new Error('Invalid credit grant');
  const key = input.key.toLowerCase();
  const userIds = [...new Set(input.userIds.map(id => id.toLowerCase()))].sort();
  const fingerprint = createHash('sha256').update(JSON.stringify([userIds, input.feature, input.amount])).digest('hex');
  try {
    await CreditGrantOperation.collection.insertOne({ _id: key, fingerprint, userIds, feature: input.feature, amount: input.amount, recipients: userIds.map(userId => ({ userId, grant: 'pending', notification: 'pending' })), completed: false, nextAttemptAt: new Date(), createdAt: new Date(), updatedAt: new Date() } as any);
  } catch (error: any) { if (error.code !== 11000) throw error; }
  const op = await CreditGrantOperation.findById(key).lean() as any;
  if (!op) throw new Error('Credit grant operation unavailable');
  if (op.fingerprint !== fingerprint) throw new CreditGrantConflictError();
  // Best effort bounded processing; a competing owner or failure is explicitly pending.
  try { await processCreditGrantOperation(key); } catch { /* worker retries */ }
  return result(await CreditGrantOperation.findById(key).lean());
}

/** Claim one operation with a renewable, fenced lease. Returns whether a claim was acquired. */
export async function processCreditGrantOperation(key?: string): Promise<boolean> {
  await Promise.all([CreditGrantOperation.init(), PushDelivery.init()]);
  const token = randomUUID();
  const now = new Date();
  const query: any = { completed: false, nextAttemptAt: { $lte: now }, $or: [{ leaseUntil: { $exists: false } }, { leaseUntil: { $lte: now } }] };
  if (key) { query._id = key; delete query.nextAttemptAt; }
  const op = await CreditGrantOperation.findOneAndUpdate(query, { $set: { leaseToken: token, leaseUntil: new Date(Date.now() + LEASE_MS) } }, { new: true, sort: { nextAttemptAt: 1 } }).lean() as any;
  if (!op) return false;
  const owner = { _id: op._id, leaseToken: token, leaseUntil: { $gt: new Date() } };
  const renew = async () => {
    const r = await CreditGrantOperation.updateOne({ ...owner, leaseUntil: { $gt: new Date() } }, { $set: { leaseUntil: new Date(Date.now() + LEASE_MS) } });
    if (!r.matchedCount) throw new Error('Credit grant lease lost');
  };
  const save = async (userId: string, changes: Record<string, unknown>) => {
    const fields: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(changes)) fields[`recipients.$.${k}`] = v;
    const r = await CreditGrantOperation.updateOne({ ...owner, leaseUntil: { $gt: new Date() }, 'recipients.userId': userId }, { $set: fields });
    if (!r.matchedCount) throw new Error('Credit grant lease lost');
  };
  try {
    for (const recipient of op.recipients) {
      await renew();
      if (recipient.grant === 'pending') {
        const marker = `creditGrantMarkers.${op._id.replace(/-/g, '')}`;
        const id = new mongoose.Types.ObjectId(recipient.userId);
        await User.collection.updateOne({ _id: id, [marker]: { $exists: false } }, { $inc: { [`bonusCredits.${op.feature}`]: op.amount }, $set: { [marker]: true } });
        const user = await User.collection.findOne({ _id: id }, { projection: { [marker]: 1 } });
        const applied = !!(user as any)?.creditGrantMarkers?.[op._id.replace(/-/g, '')];
        recipient.grant = applied ? 'applied' : 'missing';
        await save(recipient.userId, { grant: recipient.grant, ...(applied ? {} : { notification: 'suppressed' }) });
      }
      if (recipient.grant !== 'applied' || recipient.notification !== 'pending') continue;
      await renew();
      const user = await User.findById(recipient.userId).select('isBanned').lean();
      if (!user || user.isBanned || !(await getPreferences(recipient.userId)).account) {
        await save(recipient.userId, { notification: 'suppressed' });
        continue;
      }
      if (recipient.enqueueStartedAt && Date.now() - new Date(recipient.enqueueStartedAt).getTime() >= RETENTION_SAFETY_MS) {
        await save(recipient.userId, { notification: 'review' });
        continue;
      }
      if (!recipient.enqueueStartedAt) {
        recipient.enqueueStartedAt = new Date();
        await save(recipient.userId, { enqueueStartedAt: recipient.enqueueStartedAt });
      }
      const delivery = await enqueueAutomatedForUserWithStatus(recipient.userId, 'Credits added', `${op.amount} ${op.feature} credits were added to your account.`, 'account', { destination: 'home' }, `credit-grant:${op._id}:${recipient.userId}`);
      if (delivery.durable) await save(recipient.userId, { notification: 'enqueued' });
      else {
        // No delivery was written: reset the ambiguity window so a later device can register.
        await save(recipient.userId, { enqueueStartedAt: null });
      }
    }
    const latest = await CreditGrantOperation.findById(op._id).lean() as any;
    const complete = latest.recipients.every((r: any) => r.grant !== 'pending' && r.notification !== 'pending');
    await CreditGrantOperation.updateOne({ ...owner, leaseUntil: { $gt: new Date() } }, { $set: { completed: complete, nextAttemptAt: new Date(Date.now() + RETRY_MS) }, $unset: { leaseToken: 1, leaseUntil: 1 } });
    return true;
  } catch (error) {
    await CreditGrantOperation.updateOne({ _id: op._id, leaseToken: token }, { $set: { nextAttemptAt: new Date(Date.now() + RETRY_MS) }, $unset: { leaseToken: 1, leaseUntil: 1 } });
    throw error;
  }
}

/** Start after MongoDB connects; returns a stop function. One operation per tick. */
export function startCreditGrantWorker(intervalMs = 5000): () => void {
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 100) throw new Error('Invalid worker interval');
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try { await processCreditGrantOperation(); } catch (error) { console.error('[credit grant worker]', error); } finally { running = false; }
  };
  void tick();
  const timer = setInterval(() => { void tick(); }, intervalMs);
  (timer as any).unref?.();
  return () => clearInterval(timer);
}


