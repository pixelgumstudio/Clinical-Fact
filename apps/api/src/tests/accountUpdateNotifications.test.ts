import { revenueCatWebhook } from '../controllers/webhook.controller';
import { User } from '../models/User';
import { enqueueAutomatedForUser } from '../services/automatedNotification.service';
jest.mock('../services/automatedNotification.service', () => ({ enqueueAutomatedForUser: jest.fn() }));
jest.mock('../queue/transcription.queue', () => ({ transcriptionQueue: {} }));
const id = '507f1f77bcf86cd799439011';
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
});
