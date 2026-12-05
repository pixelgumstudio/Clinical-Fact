import { Expo } from 'expo-server-sdk';
import PushDelivery from '../models/PushDelivery';
import PushDevice from '../models/PushDevice';
import OptionalPushFrequency from '../models/OptionalPushFrequency';
import { User } from '../models/User';
import { categories, getPreferences, quietUntil, NotificationCategory } from './notificationPreferences.service';
import { deliveryLogicalKey, reserveOptionalPush } from './optionalPushFrequency.service';

const expo = new Expo();
const MINUTE = 60_000;
const LEASE = 2 * MINUTE;
const MAX_ATTEMPTS = 4;
const RETRYABLE = new Set(['MessageRateExceeded', 'InternalServerError', 'ServiceUnavailable']);

async function removeInvalidDevice(userId: any, token: string) {
  // Do not remove a token that has since been assigned to another account.
  const removed = await PushDevice.updateOne({ userId, token, active: { $ne: false } }, { $set: { active: false } });
  if (removed.matchedCount) await User.updateOne({ _id: userId }, { $pull: { deviceTokens: { token } } });
}

/** Claim one send atomically so multiple API instances cannot send the same row. */
export async function sendQueuedDelivery(id?: string): Promise<'accepted' | 'failed' | 'suppressed' | 'pending' | 'unknown' | 'empty'> {
  const now = new Date();
  const delivery = await PushDelivery.findOneAndUpdate(
    { ...(id ? { _id: id } : {}), state: 'queued', nextAttemptAt: { $lte: now } },
    { $set: { state: 'sending', leaseUntil: new Date(now.getTime() + LEASE) }, $inc: { attempts: 1 } },
    { new: true }
  ).lean();
  if (!delivery) return 'empty';

  const owner = await PushDevice.findOne({ token: delivery.token, userId: delivery.userId, active: { $ne: false } }).lean();
  if (!owner) {
    await PushDelivery.updateOne({ _id: delivery._id, state: 'sending' }, { $set: { state: 'failed', lastError: 'Device no longer belongs to recipient' } });
    return 'failed';
  }

  // Legacy campaigns have no trustworthy category and may contain promotions. Never
  // infer consent from their payload; only old job messages have a safe default.
  const isKnownCategory = delivery.category && categories.includes(delivery.category as NotificationCategory);
  if (!isKnownCategory && (delivery.data?.campaignId || !delivery.data?.jobId || !delivery.data?.jobType)) {
    await PushDelivery.updateOne({ _id: delivery._id, state: 'sending' }, { $set: { state: 'suppressed', lastError: 'Unclassified legacy notification' }, $unset: { leaseUntil: 1 }, $inc: { attempts: -1 } });
    return 'suppressed';
  }
  const category: NotificationCategory = isKnownCategory ? delivery.category as NotificationCategory : 'results';
  try {
    const user = await User.exists({ _id: delivery.userId, ...(delivery.eventKey ? { isBanned: { $ne: true } } : {}) });
    const preferences = user ? await getPreferences(delivery.userId) : null;
    if (!preferences || !preferences[category]) {
      const state = preferences ? 'suppressed' : 'failed';
      await PushDelivery.updateOne({ _id: delivery._id, state: 'sending' }, { $set: { state, lastError: preferences ? 'Notification preference disabled' : 'Recipient missing' }, $unset: { leaseUntil: 1 }, $inc: { attempts: -1 } });
      return state;
    }
    if (category === 'studyReminders') {
      const { isStudyReminderCurrent } = await import('./studyReminderScheduler.service');
      if (!await isStudyReminderCurrent(delivery.userId.toString(), delivery.data || {})) {
        await PushDelivery.updateOne({ _id: delivery._id, state: 'sending' }, { $set: { state: 'suppressed', lastError: 'Study reminder schedule changed' }, $unset: { leaseUntil: 1 }, $inc: { attempts: -1 } });
        return 'suppressed';
      }
    }
    const until = category === 'results' || category === 'account' ? null : quietUntil(preferences, now);
    if (until) {
      await PushDelivery.updateOne({ _id: delivery._id, state: 'sending' }, { $set: { state: 'queued', nextAttemptAt: until }, $unset: { leaseUntil: 1 }, $inc: { attempts: -1 } });
      return 'pending';
    }
    if (delivery.data && ('ruleId' in delivery.data || 'ruleRevision' in delivery.data)) {
      const { isRuleDeliveryEligible } = await import('./notificationRule.service');
      if (!await isRuleDeliveryEligible(delivery.data.ruleId, delivery.userId.toString(), delivery.data.ruleRevision)) {
        await PushDelivery.updateOne({ _id: delivery._id, state: 'sending' }, { $set: { state: 'suppressed', lastError: 'Rule eligibility changed' }, $unset: { leaseUntil: 1 }, $inc: { attempts: -1 } });
        return 'suppressed';
      }
    }
    if (['learningSuggestions', 'productUpdates', 'promotions'].includes(category)) {
      const allowed = await reserveOptionalPush(delivery.userId.toString(), deliveryLogicalKey(delivery), delivery._id.toString(), now);
      // An account deletion can race a worker that already passed its first user check.
      if (!await User.exists({ _id: delivery.userId })) {
        await OptionalPushFrequency.deleteOne({ _id: delivery.userId });
        await PushDelivery.updateOne({ _id: delivery._id, state: 'sending' }, { $set: { state: 'suppressed', lastError: 'Recipient missing' }, $unset: { leaseUntil: 1 }, $inc: { attempts: -1 } });
        return 'suppressed';
      }
      if (!allowed) {
        await PushDelivery.updateOne({ _id: delivery._id, state: 'sending' }, { $set: { state: 'suppressed', lastError: 'Optional notification frequency cap' }, $unset: { leaseUntil: 1 }, $inc: { attempts: -1 } });
        return 'suppressed';
      }
    }
    if (category === 'studyReminders') {
      const { commitStudyReminderDelivery } = await import('./studyReminderScheduler.service');
      if (!await commitStudyReminderDelivery(delivery.userId.toString(), delivery.data || {})) {
        await PushDelivery.updateOne({ _id: delivery._id, state: 'sending' }, { $set: { state: 'suppressed', lastError: 'Study reminder no longer current' }, $unset: { leaseUntil: 1 }, $inc: { attempts: -1 } });
        return 'suppressed';
      }
    }
  } catch (error) {
    // A preference lookup failure must never result in a send.
    await PushDelivery.updateOne({ _id: delivery._id, state: 'sending' }, { $set: { state: 'queued', nextAttemptAt: new Date(Date.now() + MINUTE), lastError: 'Preference check failed' }, $unset: { leaseUntil: 1 }, $inc: { attempts: -1 } });
    return 'pending';
  }

  try {
    const [ticket] = await expo.sendPushNotificationsAsync([{
      to: delivery.token, title: delivery.title, body: delivery.body,
      data: delivery.data, sound: 'default',
    }]);
    if (!ticket) throw new Error('Expo returned no ticket');
    if (ticket.status === 'ok') {
      await PushDelivery.updateOne({ _id: delivery._id, state: 'sending' }, { $set: {
        state: 'receipt_pending', ticketId: ticket.id, nextAttemptAt: new Date(Date.now() + 15 * MINUTE),
      }, $unset: { leaseUntil: 1 } });
      return 'accepted';
    }
    const code = ticket.details?.error || 'ExpoRejected';
    if (code === 'DeviceNotRegistered') await removeInvalidDevice(delivery.userId, delivery.token);
    const retry = RETRYABLE.has(code) && delivery.attempts < MAX_ATTEMPTS;
    await PushDelivery.updateOne({ _id: delivery._id, state: 'sending' }, { $set: {
      state: retry ? 'queued' : 'failed', lastError: code,
      nextAttemptAt: new Date(Date.now() + Math.min(60, 2 ** delivery.attempts) * MINUTE),
    }, $unset: { leaseUntil: 1 } });
    return retry ? 'pending' : 'failed';
  } catch (error: any) {
    // The request might have reached Expo. Retrying blindly could deliver twice.
    await PushDelivery.updateOne({ _id: delivery._id, state: 'sending' }, { $set: {
      state: 'unknown', lastError: 'Submission outcome unknown',
    }, $unset: { leaseUntil: 1 } });
    console.warn('[push] Expo submission outcome unknown:', error?.message);
    return 'unknown';
  }
}

export async function checkNextReceipt(): Promise<boolean> {
  const now = new Date();
  const delivery = await PushDelivery.findOneAndUpdate(
    { state: 'receipt_pending', nextAttemptAt: { $lte: now } },
    { $set: { state: 'checking_receipt', leaseUntil: new Date(now.getTime() + LEASE) }, $inc: { receiptAttempts: 1 } },
    { new: true }
  ).lean();
  if (!delivery) return false;
  try {
    const receipts = await expo.getPushNotificationReceiptsAsync([delivery.ticketId!]);
    const receipt = receipts[delivery.ticketId!];
    if (!receipt) {
      await PushDelivery.updateOne({ _id: delivery._id, state: 'checking_receipt' }, { $set: {
        state: delivery.receiptAttempts >= 96 ? 'unknown' : 'receipt_pending',
        nextAttemptAt: new Date(Date.now() + 15 * MINUTE),
      }, $unset: { leaseUntil: 1 } });
      return true;
    }
    if (receipt.status === 'ok') {
      // Expo's receipt confirms APNs/FCM acceptance, not display on the device.
      await PushDelivery.updateOne({ _id: delivery._id, state: 'checking_receipt' }, { $set: { state: 'provider_accepted' }, $unset: { leaseUntil: 1 } });
      return true;
    }
    const code = receipt.details?.error || 'ReceiptError';
    if (code === 'DeviceNotRegistered') await removeInvalidDevice(delivery.userId, delivery.token);
    const retry = RETRYABLE.has(code) && delivery.attempts < MAX_ATTEMPTS;
    await PushDelivery.updateOne({ _id: delivery._id, state: 'checking_receipt' }, { $set: {
      state: retry ? 'queued' : 'failed', lastError: code,
      nextAttemptAt: new Date(Date.now() + Math.min(60, 2 ** delivery.attempts) * MINUTE),
    }, $unset: { leaseUntil: 1, ticketId: 1 } });
  } catch (error: any) {
    await PushDelivery.updateOne({ _id: delivery._id, state: 'checking_receipt' }, { $set: {
      state: 'receipt_pending', nextAttemptAt: new Date(Date.now() + 15 * MINUTE),
    }, $unset: { leaseUntil: 1 } });
    console.warn('[push] Receipt lookup failed:', error?.message);
  }
  return true;
}

export async function processPushDeliveries(): Promise<void> {
  const now = new Date();
  // A crashed sender may have reached Expo: record uncertainty instead of duplicating it.
  await PushDelivery.updateMany({ state: 'sending', leaseUntil: { $lt: now } }, { $set: { state: 'unknown', lastError: 'Sender stopped before recording ticket' }, $unset: { leaseUntil: 1 } });
  await PushDelivery.updateMany({ state: 'checking_receipt', leaseUntil: { $lt: now } }, { $set: { state: 'receipt_pending', nextAttemptAt: now }, $unset: { leaseUntil: 1 } });
  for (let i = 0; i < 100; i++) {
    if (await sendQueuedDelivery() === 'empty') break;
  }
  for (let i = 0; i < 100; i++) {
    if (!await checkNextReceipt()) break;
  }
}

export function startPushDeliveryWorker(): void {
  const run = () => void processPushDeliveries().catch(error => console.error('[push] Worker failed:', error));
  run();
  setInterval(run, MINUTE);
}
