import { bulkUserAction, manageUserQuota } from '../controllers/admin.controller';
import { submitCreditGrant } from '../services/creditGrant.service';
import { User } from '../models/User';

jest.mock('../services/creditGrant.service', () => ({ submitCreditGrant: jest.fn() }));
jest.mock('../queue/transcription.queue', () => ({ transcriptionQueue: {} }));
const grant = submitCreditGrant as jest.Mock;
const key = '406bce7e-4620-4782-b0a8-896c631c2fdd';
const id = '507f1f77bcf86cd799439011';
const response = () => { const res: any = {}; res.status = jest.fn().mockReturnValue(res); res.json = jest.fn().mockReturnValue(res); return res; };

describe('credit grant endpoints', () => {
  beforeEach(() => { jest.clearAllMocks(); });
  it('requires an idempotency key before granting', async () => {
    const res = response();
    await manageUserQuota({ params: { id }, headers: {}, body: { action: 'grant_bonus', feature: 'notes', amount: 1 } } as any, res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(grant).not.toHaveBeenCalled();
  });
  it('preserves the key and reports an unfinished operation as retryable', async () => {
    grant.mockResolvedValue({ status: 'pending' });
    const res = response();
    await bulkUserAction({ headers: { 'idempotency-key': key }, body: { userIds: [id], action: 'grant_bonus_credits', feature: 'notes', amount: 2 } } as any, res);
    expect(grant).toHaveBeenCalledWith({ key, userIds: [id], feature: 'notes', amount: 2 });
    expect(res.status).toHaveBeenCalledWith(503);
  });
  it('returns conflict when a key is reused with different grant details', async () => {
    grant.mockRejectedValue({ code: 'CREDIT_GRANT_CONFLICT' });
    const res = response();
    await bulkUserAction({ headers: { 'idempotency-key': key }, body: { userIds: [id], action: 'grant_bonus_credits', feature: 'notes', amount: 2 } } as any, res);
    expect(res.status).toHaveBeenCalledWith(409);
  });
  it('reports missing users without retrying already completed grants', async () => {
    grant.mockResolvedValue({ status: 'partial', matched: 1, modified: 1, missing: 1 });
    const res = response();
    await bulkUserAction({ headers: { 'idempotency-key': key }, body: { userIds: [id], action: 'grant_bonus_credits', feature: 'notes', amount: 2 } } as any, res);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true, data: expect.objectContaining({ missing: 1 }) }));
  });
  it('returns the user after a completed single grant', async () => {
    grant.mockResolvedValue({ status: 'completed', matched: 1, modified: 1 });
    jest.spyOn(User, 'findById').mockReturnValue({ select: jest.fn().mockResolvedValue({ toObject: () => ({ _id: id }) }) } as any);
    const res = response();
    await manageUserQuota({ params: { id }, headers: { 'idempotency-key': key }, body: { action: 'grant_bonus', feature: 'notes', amount: 1 } } as any, res);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true, data: expect.objectContaining({ _id: id }) }));
  });
});
