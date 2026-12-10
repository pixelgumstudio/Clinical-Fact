import { Request, Response } from 'express';
import mongoose from 'mongoose';
import { randomUUID } from 'crypto';
import { enqueueAutomatedForUser } from '../services/automatedNotification.service';
import { User } from '../models/User';
import Note from '../models/Note';
import FlashcardSet from '../models/FlashcardSet';
import Quiz from '../models/Quiz';
import ChatSession from '../models/ChatSession';
import { Feedback } from '../models/Feedback';
import { ReferralPartner } from '../models/ReferralPartner';
import { transcriptionQueue } from '../queue/transcription.queue';
import { successResponse, errorResponse, paginatedResponse, ERROR_CODES } from '../utils/response';
import { buildUserFilter, USER_SORT_OPTIONS } from '../utils/userFilters';
import { countQueriesByUser, getUserQueryStats, getQueryAnalytics } from '../utils/queryStats';
import { submitCreditGrant } from '../services/creditGrant.service';

async function notifyAccountUpdate(userId: string, eventKey: string, body: string): Promise<void> {
  try {
    await enqueueAutomatedForUser(userId, 'Account update', body, 'account', { destination: 'home' }, eventKey);
  } catch {
    console.error('[admin] Could not enqueue account notification');
  }
}

async function notifyAccountUpdates(users: Array<{ _id: any }>, prefix: string, body: string): Promise<void> {
  const operationId = randomUUID();
  for (let offset = 0; offset < users.length; offset += 10) {
    await Promise.all(users.slice(offset, offset + 10).map(user =>
      notifyAccountUpdate(user._id.toString(), `${prefix}:${operationId}:${user._id}`, body)
    ));
  }
}

// GET /admin/stats
export const getStats = async (_req: Request, res: Response) => {
  try {
    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const startOf7Days = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    const startOf30Days = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

    const [
      totalUsers,
      proUsers,
      freeUsers,
      totalNotes,
      notesToday,
      notesThisWeek,
      notesThisMonth,
      failedNotes,
      totalFlashcardSets,
      totalQuizzes,
      totalChats,
      queueCounts,
      sourceTypeBreakdown,
      signupsLast30Days,
      notesLast30Days,
    ] = await Promise.all([
      User.countDocuments(),
      User.countDocuments({ subscription: 'PRO' }),
      User.countDocuments({ subscription: 'FREE' }),
      Note.countDocuments({ deletedAt: null }),
      Note.countDocuments({ createdAt: { $gte: startOfToday }, deletedAt: null }),
      Note.countDocuments({ createdAt: { $gte: startOf7Days }, deletedAt: null }),
      Note.countDocuments({ createdAt: { $gte: startOf30Days }, deletedAt: null }),
      Note.countDocuments({ processingStatus: 'failed' }),
      FlashcardSet.countDocuments(),
      Quiz.countDocuments(),
      ChatSession.countDocuments(),
      transcriptionQueue.getJobCounts('waiting', 'active', 'completed', 'failed', 'delayed'),
      Note.aggregate([
        { $match: { deletedAt: null } },
        { $group: { _id: '$sourceType', count: { $sum: 1 } } },
        { $sort: { count: -1 } },
      ]),
      User.aggregate([
        { $match: { createdAt: { $gte: startOf30Days } } },
        {
          $group: {
            _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } },
            count: { $sum: 1 },
          },
        },
        { $sort: { _id: 1 } },
      ]),
      Note.aggregate([
        { $match: { createdAt: { $gte: startOf30Days }, deletedAt: null } },
        {
          $group: {
            _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } },
            count: { $sum: 1 },
          },
        },
        { $sort: { _id: 1 } },
      ]),
    ]);

    res.json(successResponse({
      users: { total: totalUsers, pro: proUsers, free: freeUsers },
      notes: {
        total: totalNotes,
        today: notesToday,
        thisWeek: notesThisWeek,
        thisMonth: notesThisMonth,
        failed: failedNotes,
      },
      content: { flashcardSets: totalFlashcardSets, quizzes: totalQuizzes, chats: totalChats },
      queue: queueCounts,
      charts: {
        sourceTypeBreakdown: sourceTypeBreakdown.map((s) => ({ type: s._id, count: s.count })),
        signupsLast30Days,
        notesLast30Days,
      },
    }));
  } catch (error: any) {
    console.error('[admin] getStats error:', error);
    res.status(500).json(errorResponse('Failed to fetch stats', ERROR_CODES.SERVER_ERROR));
  }
};

// GET /admin/users
export const getUsers = async (req: Request, res: Response) => {
  try {
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.min(100, parseInt(req.query.limit as string) || 20);
    const sortBy = (req.query.sortBy as string) || 'createdAt';

    const filter = buildUserFilter(req.query as any);

    const [users, total] = await Promise.all([
      User.find(filter)
        .select('-password')
        .sort(USER_SORT_OPTIONS[sortBy] ?? { createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      User.countDocuments(filter),
    ]);

    const userIds = users.map((u) => u._id);
    const [noteCounts, queryCountMap] = await Promise.all([
      Note.aggregate([
        { $match: { userId: { $in: userIds }, deletedAt: null } },
        { $group: { _id: '$userId', count: { $sum: 1 } } },
      ]),
      countQueriesByUser(userIds),
    ]);
    const noteCountMap = Object.fromEntries(noteCounts.map((n) => [n._id.toString(), n.count]));

    const enriched = users.map((u) => ({
      ...u,
      noteCount: noteCountMap[u._id.toString()] ?? 0,
      queryCount: queryCountMap[u._id.toString()] ?? 0,
    }));

    res.json(paginatedResponse(enriched, page, limit, total));
  } catch (error: any) {
    console.error('[admin] getUsers error:', error);
    res.status(500).json(errorResponse('Failed to fetch users', ERROR_CODES.SERVER_ERROR));
  }
};

// GET /admin/users/:id
export const getUserDetail = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      res.status(400).json(errorResponse('Invalid user ID', ERROR_CODES.VALIDATION_ERROR));
      return;
    }

    const [user, notes, flashcardSets, quizzes, queries] = await Promise.all([
      User.findById(id).select('-password').lean(),
      Note.find({ userId: id, deletedAt: null }).select('title sourceType processingStatus createdAt').sort({ createdAt: -1 }).limit(50).lean(),
      FlashcardSet.find({ userId: id }).select('title totalCards createdAt').sort({ createdAt: -1 }).limit(20).lean(),
      Quiz.find({ userId: id }).select('title createdAt').sort({ createdAt: -1 }).limit(20).lean(),
      getUserQueryStats(new mongoose.Types.ObjectId(id)),
    ]);

    if (!user) {
      res.status(404).json(errorResponse('User not found', ERROR_CODES.NOT_FOUND));
      return;
    }

    res.json(successResponse({ user, notes, flashcardSets, quizzes, queries }));
  } catch (error: any) {
    console.error('[admin] getUserDetail error:', error);
    res.status(500).json(errorResponse('Failed to fetch user', ERROR_CODES.SERVER_ERROR));
  }
};

// GET /admin/content?page=1&limit=20&status=&sourceType=
export const getContent = async (req: Request, res: Response) => {
  try {
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.min(100, parseInt(req.query.limit as string) || 20);
    const status = req.query.status as string;
    const sourceType = req.query.sourceType as string;

    const filter: Record<string, any> = { deletedAt: null };
    if (status) filter.processingStatus = status;
    if (sourceType) filter.sourceType = sourceType;

    const [notes, total] = await Promise.all([
      Note.find(filter)
        .select('title sourceType processingStatus error userId createdAt')
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .populate('userId', 'email name')
        .lean(),
      Note.countDocuments(filter),
    ]);

    res.json(paginatedResponse(notes, page, limit, total));
  } catch (error: any) {
    console.error('[admin] getContent error:', error);
    res.status(500).json(errorResponse('Failed to fetch content', ERROR_CODES.SERVER_ERROR));
  }
};

// PATCH /admin/users/:id/plan
export const updateUserPlan = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { subscription } = req.body;

    if (!mongoose.isValidObjectId(id)) {
      res.status(400).json(errorResponse('Invalid user ID', ERROR_CODES.VALIDATION_ERROR));
      return;
    }

    if (subscription !== 'FREE' && subscription !== 'PRO') {
      res.status(400).json(errorResponse('subscription must be FREE or PRO', ERROR_CODES.VALIDATION_ERROR));
      return;
    }

    const previous = await User.findByIdAndUpdate(id, { subscription }, { new: false }).select('-password');
    const user = previous ? await User.findById(id).select('-password') : null;
    if (!user) {
      res.status(404).json(errorResponse('User not found', ERROR_CODES.NOT_FOUND));
      return;
    }

    if (previous && previous.subscription !== subscription) {
      await notifyAccountUpdate(id, `admin-plan:${randomUUID()}:${id}`, subscription === 'PRO' ? 'Your Pro access is active.' : 'Your subscription has been updated.');
    }
    res.json(successResponse(user, `Plan updated to ${subscription}`));
  } catch (error: any) {
    console.error('[admin] updateUserPlan error:', error);
    res.status(500).json(errorResponse('Failed to update plan', ERROR_CODES.SERVER_ERROR));
  }
};

// PATCH /admin/users/:id/ban
export const toggleUserBan = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { banned } = req.body;

    if (!mongoose.isValidObjectId(id)) {
      res.status(400).json(errorResponse('Invalid user ID', ERROR_CODES.VALIDATION_ERROR));
      return;
    }

    const user = await User.findByIdAndUpdate(id, { isBanned: Boolean(banned) }, { new: true }).select('-password');
    if (!user) {
      res.status(404).json(errorResponse('User not found', ERROR_CODES.NOT_FOUND));
      return;
    }

    res.json(successResponse(user, banned ? 'User banned' : 'User unbanned'));
  } catch (error: any) {
    console.error('[admin] toggleUserBan error:', error);
    res.status(500).json(errorResponse('Failed to update ban status', ERROR_CODES.SERVER_ERROR));
  }
};

const QUOTA_FEATURES = ['notes', 'quizzes', 'flashcards', 'chats', 'medicalChats'] as const;
type QuotaFeature = (typeof QUOTA_FEATURES)[number];

function isQuotaFeature(value: any): value is QuotaFeature {
  return QUOTA_FEATURES.includes(value);
}

function creditRequestKey(req: Request): string | null {
  const value = req.headers['idempotency-key'];
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value) ? value.toLowerCase() : null;
}

function creditGrantError(res: Response, error: any): boolean {
  if (error?.code === 'CREDIT_GRANT_CONFLICT') {
    res.status(409).json(errorResponse('This idempotency key was already used for a different grant', ERROR_CODES.CONFLICT));
    return true;
  }
  return false;
}

// GET /admin/users/ids — every user id matching the Users-page filters,
// unpaginated. Powers "select all N matching this filter" in the bulk-select UI.
export const getUserIds = async (req: Request, res: Response) => {
  try {
    const filter = buildUserFilter(req.query as any);
    const users = await User.find(filter).select('_id').lean();
    res.json(successResponse({ ids: users.map((u) => u._id.toString()), total: users.length }));
  } catch (error: any) {
    console.error('[admin] getUserIds error:', error);
    res.status(500).json(errorResponse('Failed to fetch user ids', ERROR_CODES.SERVER_ERROR));
  }
};

// PATCH /admin/users/bulk
export const bulkUserAction = async (req: Request, res: Response) => {
  try {
    const { userIds, action, amount, feature } = req.body;

    if (!Array.isArray(userIds) || userIds.length === 0) {
      res.status(400).json(errorResponse('userIds must be a non-empty array', ERROR_CODES.VALIDATION_ERROR));
      return;
    }

    if (action === 'upgrade_pro') {
      const changedUsers = await User.find({ _id: { $in: userIds }, subscription: { $ne: 'PRO' } }).select('_id').lean();
      const result = await User.updateMany({ _id: { $in: userIds } }, { $set: { subscription: 'PRO' } });
      await notifyAccountUpdates(changedUsers, 'admin-plan', 'Your Pro access is active.');
      res.json(successResponse({ matched: result.matchedCount, modified: result.modifiedCount }));
      return;
    }

    if (action === 'grant_bonus_credits') {
      const quotaFeature = isQuotaFeature(feature) ? feature : 'notes';
      const grantAmount = amount === undefined ? 1 : Number(amount);
      const key = creditRequestKey(req);
      if (!key || userIds.length > 10000 || !Number.isSafeInteger(grantAmount) || grantAmount <= 0 || userIds.some((id: any) => typeof id !== 'string' || !mongoose.isValidObjectId(id))) {
        res.status(400).json(errorResponse('A valid Idempotency-Key, up to 10,000 user IDs and a positive whole credit amount are required', ERROR_CODES.VALIDATION_ERROR));
        return;
      }
      const result = await submitCreditGrant({ key, userIds, feature: quotaFeature, amount: grantAmount });
      if (result.status === 'pending') {
        res.status(503).json(errorResponse('Credit grant is still processing. Retry this request with the same key.', ERROR_CODES.SERVICE_UNAVAILABLE));
        return;
      }
      res.json(successResponse(result));
      return;
    }

    res.status(400).json(errorResponse('Unsupported bulk action', ERROR_CODES.VALIDATION_ERROR));
  } catch (error: any) {
    if (creditGrantError(res, error)) return;
    console.error('[admin] bulkUserAction error:', error);
    res.status(500).json(errorResponse('Failed to apply bulk action', ERROR_CODES.SERVER_ERROR));
  }
};

// PATCH /admin/users/:id/quota
export const manageUserQuota = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { action, amount, feature } = req.body;

    if (!mongoose.isValidObjectId(id)) {
      res.status(400).json(errorResponse('Invalid user ID', ERROR_CODES.VALIDATION_ERROR));
      return;
    }

    const quotaFeature = isQuotaFeature(feature) ? feature : undefined;

    if (action === 'reset_daily') {
      const update = quotaFeature
        ? { $set: { [`freeUsage.${quotaFeature}.count`]: 0 } }
        : { $set: Object.fromEntries(QUOTA_FEATURES.map((f) => [`freeUsage.${f}.count`, 0])) };
      const user = await User.findByIdAndUpdate(id, update, { new: true }).select('-password');
      if (!user) {
        res.status(404).json(errorResponse('User not found', ERROR_CODES.NOT_FOUND));
        return;
      }
      res.json(successResponse(user, 'Daily usage reset'));
      return;
    }

    if (action === 'grant_bonus') {
      if (!quotaFeature) {
        res.status(400).json(errorResponse('feature is required for grant_bonus', ERROR_CODES.VALIDATION_ERROR));
        return;
      }
      const grantAmount = amount === undefined ? 1 : Number(amount);
      const key = creditRequestKey(req);
      if (!key || !Number.isSafeInteger(grantAmount) || grantAmount <= 0) {
        res.status(400).json(errorResponse('A valid Idempotency-Key and whole credit amount are required', ERROR_CODES.VALIDATION_ERROR));
        return;
      }
      const result = await submitCreditGrant({ key, userIds: [id], feature: quotaFeature, amount: grantAmount });
      if (result.status === 'pending') {
        res.status(503).json(errorResponse('Credit grant is still processing. Retry this request with the same key.', ERROR_CODES.SERVICE_UNAVAILABLE));
        return;
      }
      const user = await User.findById(id).select('-password');
      if (!user) {
        res.status(404).json(errorResponse('User not found', ERROR_CODES.NOT_FOUND));
        return;
      }
      res.json(successResponse({ ...user.toObject(), creditGrant: result }, `Granted ${grantAmount} ${quotaFeature} credit(s)`));
      return;
    }

    res.status(400).json(errorResponse('Unsupported quota action', ERROR_CODES.VALIDATION_ERROR));
  } catch (error: any) {
    if (creditGrantError(res, error)) return;
    console.error('[admin] manageUserQuota error:', error);
    res.status(500).json(errorResponse('Failed to update quota', ERROR_CODES.SERVER_ERROR));
  }
};

// GET /admin/revenue
export const getRevenue = async (_req: Request, res: Response) => {
  try {
    const twelveMonthsAgo = new Date();
    twelveMonthsAgo.setMonth(twelveMonthsAgo.getMonth() - 12);

    const [totalPro, totalFree, totalUsers, proByMonth, recentProUsers] = await Promise.all([
      User.countDocuments({ subscription: 'PRO' }),
      User.countDocuments({ subscription: 'FREE' }),
      User.countDocuments(),
      User.aggregate([
        { $match: { subscription: 'PRO', createdAt: { $gte: twelveMonthsAgo } } },
        {
          $group: {
            _id: { $dateToString: { format: '%Y-%m', date: '$createdAt' } },
            count: { $sum: 1 },
          },
        },
        { $sort: { _id: 1 } },
      ]),
      User.find({ subscription: 'PRO' })
        .select('name email createdAt')
        .sort({ createdAt: -1 })
        .limit(20)
        .lean(),
    ]);

    res.json(successResponse({ totalPro, totalFree, totalUsers, proByMonth, recentProUsers }));
  } catch (error: any) {
    console.error('[admin] getRevenue error:', error);
    res.status(500).json(errorResponse('Failed to fetch revenue data', ERROR_CODES.SERVER_ERROR));
  }
};

// GET /admin/analytics/queries?days=30
export const getQueriesAnalytics = async (req: Request, res: Response) => {
  try {
    const days = Math.min(90, Math.max(1, parseInt(req.query.days as string) || 30));
    res.json(successResponse(await getQueryAnalytics(days)));
  } catch (error: any) {
    console.error('[admin] getQueriesAnalytics error:', error);
    res.status(500).json(errorResponse('Failed to fetch query analytics', ERROR_CODES.SERVER_ERROR));
  }
};

// GET /admin/queue
export const getQueueStats = async (_req: Request, res: Response) => {
  try {
    const [counts, activeJobs, waitingJobs] = await Promise.all([
      transcriptionQueue.getJobCounts('waiting', 'active', 'completed', 'failed', 'delayed'),
      transcriptionQueue.getActive(),
      transcriptionQueue.getWaiting(0, 9),
    ]);

    const formatJob = (job: any) => ({
      id: job.id,
      data: job.data,
      progress: job.progress,
      attemptsMade: job.attemptsMade,
      timestamp: job.timestamp,
      processedOn: job.processedOn,
    });

    res.json(successResponse({
      counts,
      activeJobs: activeJobs.map(formatJob),
      waitingJobs: waitingJobs.map(formatJob),
    }));
  } catch (error: any) {
    console.error('[admin] getQueueStats error:', error);
    res.status(500).json(errorResponse('Failed to fetch queue stats', ERROR_CODES.SERVER_ERROR));
  }
};

// GET /admin/feedback?page=1&limit=20&isPositive=false&startDate=2024-01-01&endDate=2024-12-31
export const getFeedback = async (req: Request, res: Response) => {
  try {
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.min(100, parseInt(req.query.limit as string) || 20);
    const { isPositive, startDate, endDate } = req.query;

    const filter: Record<string, any> = {};

    // isPositive filter: accept "true" / "false" strings from query params
    if (isPositive === 'true') {
      filter.isPositive = true;
    } else if (isPositive === 'false') {
      filter.isPositive = false;
    }

    if (startDate || endDate) {
      filter.createdAt = {};
      if (startDate) filter.createdAt.$gte = new Date(startDate as string);
      if (endDate) {
        const end = new Date(endDate as string);
        end.setHours(23, 59, 59, 999);
        filter.createdAt.$lte = end;
      }
    }

    const [feedback, total] = await Promise.all([
      Feedback.find(filter)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .populate('userId', 'email name')
        .populate('noteId', 'title')
        .lean(),
      Feedback.countDocuments(filter),
    ]);

    res.json(paginatedResponse(feedback, page, limit, total));
  } catch (error: any) {
    console.error('[admin] getFeedback error:', error);
    res.status(500).json(errorResponse('Failed to fetch feedback', ERROR_CODES.SERVER_ERROR));
  }
};

// GET /admin/referrals/summary
export const getReferralsSummary = async (_req: Request, res: Response) => {
  try {
    const summary = await ReferralPartner.aggregate([
      {
        $lookup: {
          from: 'users',
          localField: '_id',
          foreignField: 'referred_by_partner',
          as: 'referred_users',
        },
      },
      {
        $lookup: {
          from: 'referralconversions',
          localField: '_id',
          foreignField: 'partner_id',
          as: 'conversions',
        },
      },
      {
        $project: {
          code: 1,
          name: 1,
          description: 1,
          is_active: 1,
          total_referrals: { $size: '$referred_users' },
          free_users: {
            $size: {
              $filter: {
                input: '$referred_users',
                as: 'u',
                cond: { $eq: ['$$u.subscription', 'FREE'] },
              },
            },
          },
          paid_users: {
            $size: {
              $filter: {
                input: '$referred_users',
                as: 'u',
                cond: { $eq: ['$$u.subscription', 'PRO'] },
              },
            },
          },
          total_paid_conversions: 1,
          total_revenue: 1,
          conversion_rate: {
            $cond: [
              { $gt: [{ $size: '$referred_users' }, 0] },
              {
                $multiply: [
                  {
                    $divide: [
                      { $size: '$conversions' },
                      { $size: '$referred_users' },
                    ],
                  },
                  100,
                ],
              },
              0,
            ],
          },
          commission_owed: {
            $multiply: [{ $size: '$conversions' }, 1000],
          },
          createdAt: 1,
        },
      },
      { $sort: { total_paid_conversions: -1 } },
    ]);

    res.json(successResponse(summary));
  } catch (error: any) {
    console.error('[admin] getReferralsSummary error:', error);
    res.status(500).json(errorResponse('Failed to fetch referrals summary', ERROR_CODES.SERVER_ERROR));
  }
};

// GET /admin/referrals/:id/users
export const getReferralPartnerUsers = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    if (!mongoose.isValidObjectId(id)) {
      res.status(400).json(errorResponse('Invalid partner ID', ERROR_CODES.VALIDATION_ERROR));
      return;
    }

    const partner = await ReferralPartner.findById(id).lean();
    if (!partner) {
      res.status(404).json(errorResponse('Referral partner not found', ERROR_CODES.NOT_FOUND));
      return;
    }

    const page  = Math.max(1, parseInt(req.query.page  as string) || 1);
    const limit = Math.min(100, parseInt(req.query.limit as string) || 50);
    const filter = { referred_by_partner: new mongoose.Types.ObjectId(id) };

    const [users, total] = await Promise.all([
      User.find(filter)
        .select('name email subscription referral_code createdAt lastActiveAt')
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      User.countDocuments(filter),
    ]);

    res.json(paginatedResponse(users, page, limit, total));
  } catch (error: any) {
    console.error('[admin] getReferralPartnerUsers error:', error);
    res.status(500).json(errorResponse('Failed to fetch partner users', ERROR_CODES.SERVER_ERROR));
  }
};

// POST /admin/referrals
export const createReferralPartner = async (req: Request, res: Response) => {
  try {
    const { code, name, description } = req.body;

    if (!code || !name) {
      res.status(400).json(errorResponse('Code and name are required', ERROR_CODES.VALIDATION_ERROR));
      return;
    }

    const normalizedCode = code.toUpperCase().trim();

    const existing = await ReferralPartner.findOne({ code: normalizedCode });
    if (existing) {
      res.status(409).json(errorResponse('Referral code already exists', ERROR_CODES.VALIDATION_ERROR));
      return;
    }

    const partner = new ReferralPartner({
      code: normalizedCode,
      name: name.trim(),
      description: description?.trim(),
      is_active: true,
    });

    await partner.save();
    res.json(successResponse(partner, 'Referral partner created'));
  } catch (error: any) {
    console.error('[admin] createReferralPartner error:', error);
    res.status(500).json(errorResponse('Failed to create referral partner', ERROR_CODES.SERVER_ERROR));
  }
};

// PATCH /admin/referrals/:id
export const updateReferralPartner = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { name, description, is_active } = req.body;

    if (!mongoose.isValidObjectId(id)) {
      res.status(400).json(errorResponse('Invalid partner ID', ERROR_CODES.VALIDATION_ERROR));
      return;
    }

    const updates: Record<string, any> = {};
    if (name !== undefined) updates.name = name.trim();
    if (description !== undefined) updates.description = description?.trim();
    if (is_active !== undefined) updates.is_active = Boolean(is_active);

    const partner = await ReferralPartner.findByIdAndUpdate(id, updates, { new: true });
    if (!partner) {
      res.status(404).json(errorResponse('Referral partner not found', ERROR_CODES.NOT_FOUND));
      return;
    }

    res.json(successResponse(partner, 'Referral partner updated'));
  } catch (error: any) {
    console.error('[admin] updateReferralPartner error:', error);
    res.status(500).json(errorResponse('Failed to update referral partner', ERROR_CODES.SERVER_ERROR));
  }
};

// DELETE /admin/referrals/:id
export const deleteReferralPartner = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    if (!mongoose.isValidObjectId(id)) {
      res.status(400).json(errorResponse('Invalid partner ID', ERROR_CODES.VALIDATION_ERROR));
      return;
    }

    const partner = await ReferralPartner.findById(id);
    if (!partner) {
      res.status(404).json(errorResponse('Referral partner not found', ERROR_CODES.NOT_FOUND));
      return;
    }

    if (partner.total_paid_conversions > 0) {
      res.status(400).json(
        errorResponse(
          'Cannot delete a partner that has existing referrals. Deactivate it instead.',
          ERROR_CODES.VALIDATION_ERROR
        )
      );
      return;
    }

    await ReferralPartner.findByIdAndDelete(id);
    res.json(successResponse({ deleted: true }, 'Referral partner deleted'));
  } catch (error: any) {
    console.error('[admin] deleteReferralPartner error:', error);
    res.status(500).json(errorResponse('Failed to delete referral partner', ERROR_CODES.SERVER_ERROR));
  }
};
