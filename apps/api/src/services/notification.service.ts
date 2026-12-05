/**
 * Notification Service
 * Handles push notifications via Expo's push notification service — the app is an
 * Expo/EAS-managed project with no native Firebase SDK linked, so device tokens are
 * Expo push tokens (ExponentPushToken[...]) rather than raw FCM registration tokens.
 */

import { Expo } from 'expo-server-sdk';
import Notification from '../models/Notification';
import { User } from '../models/User';
import PushDevice from '../models/PushDevice';
import PushDelivery from '../models/PushDelivery';
import { NotificationCategory } from './notificationPreferences.service';
import { sendQueuedDelivery, processPushDeliveries } from './pushDelivery.service';

interface NotificationPayload {
  title: string;
  body: string;
  data?: Record<string, string>;
}

class NotificationService {
  /** Adopt unambiguous legacy tokens; never guess which account owns a shared token. */
  private async ownsToken(userId: string, token: string, platform: string): Promise<boolean> {
    let device = await PushDevice.findOne({ token }).lean();
    if (!device) {
      const owners = await User.find({ 'deviceTokens.token': token }).select('_id').limit(2).lean();
      if (owners.length !== 1 || owners[0]._id.toString() !== userId) return false;
      try {
        device = await PushDevice.findOneAndUpdate(
          { token }, { $setOnInsert: { token, userId, platform } },
          { upsert: true, new: true }
        ).lean();
      } catch (error: any) {
        if (error.code !== 11000) throw error;
        device = await PushDevice.findOne({ token }).lean();
      }
    }
    return !!device && device.active !== false && device.userId.toString() === userId;
  }
  /**
   * Send job completion notification to a user's devices
   */
  async sendJobCompletionNotification(
    userId: string,
    jobId: string,
    jobType: 'note' | 'chat' | 'quiz' | 'flashcard' | 'youtube',
    status: 'completed' | 'failed'
  ): Promise<boolean> {
    try {
      console.log(`📢 Sending notification for job ${jobId} (${status})`);

      // Get user's device tokens
      const user = await User.findById(userId);
      if (!user || !user.deviceTokens || user.deviceTokens.length === 0) {
        console.warn(`⚠️ No device tokens found for user ${userId}`);
        return false;
      }

      // Prepare notification payload
      const title = status === 'completed' ? '✅ Task Complete!' : '❌ Task Failed';
      const jobLabel = this.getJobLabel(jobType);
      const body =
        status === 'completed'
          ? `Your ${jobLabel} has been successfully created.`
          : `Failed to create your ${jobLabel}. Please try again.`;

      const payload = this.createPayload(title, body, {
        jobId,
        jobType,
        status,
        // Successful callers currently pass the persisted note or chat ID here.
        // Failed note jobs may instead pass an ephemeral job ID.
        ...(status === 'completed' ? { resourceId: jobId } : {}),
      });

      // Send to all device tokens
      let sentCount = 0;
      let unresolved = false;
      let suppressedCount = 0;
      let failedCount = 0;
      const errors: string[] = [];

      for (const deviceToken of user.deviceTokens) {
        try {
          if (!await this.ownsToken(userId, deviceToken.token, deviceToken.platform)) continue;
          if (deviceToken.platform !== 'ios' && deviceToken.platform !== 'android') continue;
          const result = await this.enqueueDelivery(userId, deviceToken.token, deviceToken.platform, payload, 'results');
          if (result === 'accepted') sentCount++;
          else if (result === 'pending' || result === 'empty' || result === 'unknown') unresolved = true;
          else if (result === 'suppressed') suppressedCount++;
          else failedCount++;
        } catch (error: any) {
          console.error('❌ Failed to send push to a device');
          errors.push(error.message);
          failedCount++;
        }
      }

      // Log notification in database
      await this.logNotification(userId, jobId, jobType, status, sentCount > 0, unresolved, suppressedCount > 0 && failedCount === 0);

      console.log(`📤 Expo accepted ${sentCount}/${user.deviceTokens.length} device submissions`);
      return sentCount > 0;
    } catch (error: any) {
      console.error('❌ Failed to send job completion notification:', error.message);
      return false;
    }
  }

  /**
   * Send notification via Expo's push notification service
   */
  private async enqueueDelivery(userId: string, deviceToken: string, platform: 'ios' | 'android', payload: NotificationPayload, category: NotificationCategory): Promise<'accepted' | 'failed' | 'suppressed' | 'pending' | 'unknown' | 'empty'> {
    if (!Expo.isExpoPushToken(deviceToken)) {
      throw new Error('Invalid Expo push token');
    }

    const delivery = await PushDelivery.create({ userId, token: deviceToken, platform, ...payload, category });
    return sendQueuedDelivery(delivery._id.toString());
  }

  /**
   * Get human-readable job label
   */
  private getJobLabel(jobType: string): string {
    const labels: Record<string, string> = {
      note: 'Note',
      chat: 'Chat message',
      quiz: 'Quiz',
      flashcard: 'Flashcard set',
      youtube: 'YouTube note',
    };
    return labels[jobType] || 'Task';
  }

  /**
   * Create notification payload, normalizing data values to strings
   */
  private createPayload(
    title: string,
    body: string,
    data?: Record<string, any>
  ): NotificationPayload {
    const stringData: Record<string, string> = {};
    if (data) {
      for (const [key, value] of Object.entries(data)) {
        stringData[key] = String(value);
      }
    }

    return {
      title,
      body,
      data: stringData,
    };
  }

  /**
   * Log notification in database for tracking
   */
  private async logNotification(
    userId: string,
    jobId: string,
    jobType: string,
    status: string,
    success: boolean,
    unresolved: boolean,
    suppressed: boolean
  ): Promise<void> {
    try {
      await Notification.create({
        userId,
        jobId,
        jobType,
        status,
        type: status === 'completed' ? 'job_completed' : 'job_failed',
        title: status === 'completed' ? '✅ Task Complete!' : '❌ Task Failed',
        body:
          status === 'completed'
            ? `Your ${jobType} has been created successfully.`
            : `Failed to create your ${jobType}.`,
        deliveryStatus: success ? 'sent' : unresolved ? 'pending' : suppressed ? 'suppressed' : 'failed',
        sentAt: success ? new Date() : undefined,
      });

      console.log(`💾 Notification logged in database`);
    } catch (error: any) {
      console.error('❌ Failed to log notification:', error.message);
    }
  }

  /**
   * Send a campaign notification to every device matching a user filter,
   * optionally restricted to one platform. Each device has its own durable
   * delivery record so a partial failure can be retried independently.
   */
  async sendCampaign(
    userFilter: Record<string, any>,
    platform: 'ios' | 'android' | 'all',
    title: string,
    body: string,
    data?: Record<string, any>,
    category: 'productUpdates' | 'promotions' = 'productUpdates'
  ): Promise<{
    audienceCount: number;
    sentCount: number;
    failedCount: number;
    pendingCount: number;
    suppressedCount: number;
    unknownCount: number;
    sentByPlatform: { ios: number; android: number };
    failedByPlatform: { ios: number; android: number };
  }> {
    const users = await User.find(userFilter).select('deviceTokens').lean();
    const payload = this.createPayload(title, body, data);

    const recipients: { userId: string; token: string; platform: 'ios' | 'android' }[] = [];

    for (const user of users) {
      for (const deviceToken of user.deviceTokens || []) {
        if (deviceToken.platform !== 'ios' && deviceToken.platform !== 'android') continue;
        if (platform !== 'all' && deviceToken.platform !== platform) continue;
        if (!Expo.isExpoPushToken(deviceToken.token)) continue;
        if (!await this.ownsToken(user._id.toString(), deviceToken.token, deviceToken.platform)) continue;

        recipients.push({ userId: user._id.toString(), token: deviceToken.token, platform: deviceToken.platform });
      }
    }

    const sentByPlatform = { ios: 0, android: 0 };
    const failedByPlatform = { ios: 0, android: 0 };
    let pendingCount = 0;
    let suppressedCount = 0;
    let unknownCount = 0;
    // Bound parallel work; do not create one unbounded promise per recipient.
    for (let i = 0; i < recipients.length; i += 10) {
      await Promise.all(recipients.slice(i, i + 10).map(async recipient => {
        try {
          const result = await this.enqueueDelivery(recipient.userId, recipient.token, recipient.platform, payload, category);
          if (result === 'accepted') sentByPlatform[recipient.platform]++;
          else if (result === 'pending' || result === 'empty') pendingCount++;
          else if (result === 'unknown') unknownCount++;
          else if (result === 'suppressed') suppressedCount++;
          else failedByPlatform[recipient.platform]++;
        } catch (error: any) {
          console.error('❌ Campaign delivery failed:', error.message);
          failedByPlatform[recipient.platform]++;
        }
      }));
    }

    return {
      audienceCount: recipients.length,
      sentCount: sentByPlatform.ios + sentByPlatform.android,
      failedCount: failedByPlatform.ios + failedByPlatform.android,
      pendingCount,
      suppressedCount,
      unknownCount,
      sentByPlatform,
      failedByPlatform,
    };
  }

  /**
   * Retry failed notifications
   */
  async retryFailedNotifications(): Promise<void> {
    // Only retry tracked per-device deliveries; legacy aggregate failures cannot be
    // retried safely because they do not identify which devices received the push.
    await processPushDeliveries();
  }

  /**
   * Get notification statistics
   */
  async getNotificationStats(userId: string): Promise<{
    total: number;
    sent: number;
    failed: number;
    pending: number;
    suppressed: number;
  }> {
    try {
      const total = await Notification.countDocuments({ userId });
      const sent = await Notification.countDocuments({ userId, deliveryStatus: 'sent' });
      const failed = await Notification.countDocuments({ userId, deliveryStatus: 'failed' });
      const pending = await Notification.countDocuments({ userId, deliveryStatus: 'pending' });
      const suppressed = await Notification.countDocuments({ userId, deliveryStatus: 'suppressed' });

      return { total, sent, failed, pending, suppressed };
    } catch (error: any) {
      console.error('❌ Failed to get notification stats:', error.message);
      return { total: 0, sent: 0, failed: 0, pending: 0, suppressed: 0 };
    }
  }
}

export default new NotificationService();
