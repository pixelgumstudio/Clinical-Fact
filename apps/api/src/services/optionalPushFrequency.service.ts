import { createHash } from 'crypto';
import mongoose from 'mongoose';
import OptionalPushFrequency from '../models/OptionalPushFrequency';
import PushDelivery from '../models/PushDelivery';

const DAY = 24 * 60 * 60 * 1000;
const WEEK = 7 * DAY;
// Rollout requires old senders stopped; only pre-start rows are migration evidence.
const migrationCutoff = new Date();
const categories = ['learningSuggestions', 'productUpdates', 'promotions'];

export function logicalPushKey(kind: string, userId: string, eventId: string): string {
  return createHash('sha256').update(JSON.stringify([kind, userId.toLowerCase(), eventId])).digest('hex');
}

/** Old ungrouped rows count separately, conservatively, because their siblings cannot be identified. */
export function deliveryLogicalKey(delivery: any): string {
  if (typeof delivery.logicalEventId === 'string' && /^[a-f\d]{64}$/.test(delivery.logicalEventId)) return delivery.logicalEventId;
  if (typeof delivery.data?.campaignId === 'string' && delivery.data.campaignId.length > 0 && delivery.data.campaignId.length <= 200) return logicalPushKey('campaign', delivery.userId.toString(), delivery.data.campaignId);
  return logicalPushKey('legacy-delivery', delivery.userId.toString(), delivery._id.toString());
}

/** Reserve once per user/logical event. The compare-and-swap is shared by all API instances. */
export async function reserveOptionalPush(userId: string, logicalEventId: string, currentDeliveryId: string, now = new Date()): Promise<boolean> {
  const uid = new mongoose.Types.ObjectId(userId);
  let row = await OptionalPushFrequency.findById(uid).lean();
  if (!row) {
    // Include prior attempts and unknown outcomes, even if they later failed. Rows
    // created before this process started may be ungroupable and are overcounted.
    const prior = await PushDelivery.find({ userId: uid, category: { $in: categories }, createdAt: { $lt: migrationCutoff }, updatedAt: { $gte: new Date(now.getTime() - WEEK) }, attempts: { $gt: 0 }, $or: [{ _id: { $ne: currentDeliveryId } }, { attempts: { $gt: 1 } }] }).select('_id userId data logicalEventId updatedAt').lean();
    const deduped = new Map<string, Date>();
    for (const item of prior) {
      const key = deliveryLogicalKey(item);
      const at = item.updatedAt > now ? now : item.updatedAt;
      if (!deduped.has(key) || deduped.get(key)! < at) deduped.set(key, at);
    }
    const recent = [...deduped].map(([key, at]) => ({ key, at })).sort((a, b) => b.at.getTime() - a.at.getTime()).slice(0, 3);
    try { await OptionalPushFrequency.create({ _id: uid, events: recent, revision: 0 }); }
    catch (error: any) { if (error.code !== 11000) throw error; }
  }
  for (;;) {
    row = await OptionalPushFrequency.findById(uid).lean();
    if (!row) throw new Error('Optional push frequency record missing');
    const events = row.events.filter(e => e.at.getTime() > now.getTime() - WEEK);
    const existing = events.find(e => e.key === logicalEventId);
    if (events.some(e => e.key !== logicalEventId && e.at.getTime() > now.getTime() - DAY)) return false;
    if (!existing && events.length >= 3) return false;
    // Every sibling or retry refreshes the window; concurrent workers must not
    // move the timestamp backwards if their clocks are slightly out of order.
    const at = existing && existing.at > now ? existing.at : now;
    const next = [...events.filter(e => e.key !== logicalEventId), { key: logicalEventId, at }];
    const result = await OptionalPushFrequency.updateOne({ _id: uid, revision: row.revision }, { $set: { events: next }, $inc: { revision: 1 } });
    if (result.modifiedCount === 1) return true;
  }
}
