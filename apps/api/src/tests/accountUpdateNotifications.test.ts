import { revenueCatWebhook } from '../controllers/webhook.controller';
import { manageUserQuota, bulkUserAction } from '../controllers/admin.controller';
import { User } from '../models/User';
import { enqueueAutomatedForUser } from '../services/automatedNotification.service';
jest.mock('../services/automatedNotification.service', () => ({ enqueueAutomatedForUser: jest.fn() }));
jest.mock('../queue/transcription.queue', () => ({ transcriptionQueue: {} }));
const id = '507f1f77bcf86cd799439011';
const id2 = '507f1f77bcf86cd799439012';
const enqueue = enqueueAutomatedForUser as jest.Mock;
const response = () => { const r: any = {}; r.status = jest.fn().mockReturnValue(r); r.json = jest.fn().mockReturnValue(r); return r; };
describe('account notifications', () => {
  beforeEach(() => { process.env.REVENUECAT_WEBHOOK_SECRET = 'secret'; enqueue.mockResolvedValue({ queued: 1 }); });
  afterEach(() => { delete process.env.REVENUECAT_WEBHOOK_SECRET; });
  const webhook = async (type: string, eventId: string, authorization = 'secret') => {
    const res = response();
    await revenueCatWebhook({ headers: { authorization }, body: { event: { type, id: eventId, app_user_id: id } } } as any, res);
    return res;
  };
  it.each(['INITIAL_PURCHASE', 'BILLING_ISSUE', 'EXPIRATION'])('uses a stable event key for %s', async type => {
    jest.spyOn(User, 'findById').mockResolvedValue({ _id: id, subscription: type === 'EXPIRATION' ? 'FREE' : 'PRO' } as any);
    await webhook(type, 'event-1'); await webhook(type, 'event-1');
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(enqueue).toHaveBeenCalledWith(id, 'Subscription update', expect.any(String), 'account', { destination: 'home' }, 'revenuecat:event-1');
  });
  it('skips unauthenticated, unidentified and unrelated events', async () => {
    jest.spyOn(User, 'findById').mockResolvedValue({ _id: id, subscription: 'PRO' } as any);
    expect((await webhook('BILLING_ISSUE', 'e', 'wrong')).status).toHaveBeenCalledWith(401);
    await webhook('BILLING_ISSUE', ''); await webhook('RENEWAL', 'e');
    delete process.env.REVENUECAT_WEBHOOK_SECRET; await webhook('BILLING_ISSUE', 'e');
    expect(enqueue).not.toHaveBeenCalled();
  });
  it('does not fail a successful single credit grant if enqueue fails', async () => {
    jest.spyOn(User, 'findByIdAndUpdate').mockReturnValue({ select: jest.fn().mockResolvedValue({ _id: id }) } as any);
    enqueue.mockRejectedValue(new Error('failed'));
    const res = response();
    await manageUserQuota({ params: { id }, body: { action: 'grant_bonus', feature: 'notes', amount: 2 } } as any, res);
    expect(res.status).not.toHaveBeenCalledWith(500);
    expect(enqueue).toHaveBeenCalledWith(id, 'Account update', 'Your credits have been updated.', 'account', { destination: 'home' }, expect.stringMatching(/^admin-credit:/));
    expect(res.json).toHaveBeenCalled();
  });
  it('queues distinct keys for bulk recipients', async () => {
    jest.spyOn(User, 'find').mockReturnValue({ select: () => ({ lean: async () => [{ _id: id }, { _id: id2 }] }) } as any);
    jest.spyOn(User, 'updateMany').mockResolvedValue({ matchedCount: 2, modifiedCount: 2 } as any);
    const res = response();
    await bulkUserAction({ body: { userIds: [id, id2], action: 'grant_bonus_credits', feature: 'notes', amount: 3 } } as any, res);
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(enqueue.mock.calls.map(call => call[0])).toEqual([id, id2]);
    expect(enqueue.mock.calls[0][5]).not.toEqual(enqueue.mock.calls[1][5]);
  });
});
