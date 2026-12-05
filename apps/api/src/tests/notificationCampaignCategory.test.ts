import { sendCampaign } from '../controllers/adminNotification.controller';
import notificationService from '../services/notification.service';
import NotificationCampaign from '../models/NotificationCampaign';
import analyticsService from '../services/analytics.service';

describe('campaign notification categories', () => {
  afterEach(() => jest.restoreAllMocks());
  const response = () => {
    const res: any = {};
    res.status = jest.fn().mockReturnValue(res);
    res.json = jest.fn().mockReturnValue(res);
    return res;
  };

  it('rejects unknown categories before sending', async () => {
    const send = jest.spyOn(notificationService, 'sendCampaign');
    const res = response();
    await sendCampaign({ body: { title: 'Update', body: 'Details', category: 'results' } } as any, res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(send).not.toHaveBeenCalled();
  });

  it.each([[], ['bad-id'], 'bad', ['507f1f77bcf86cd799439011', 'bad-id']])('rejects invalid explicit recipients without falling back to all users: %s', async userIds => {
    const send = jest.spyOn(notificationService, 'sendCampaign');
    const res = response();
    await sendCampaign({ body: { title: 'Update', body: 'Details', userIds } } as any, res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(send).not.toHaveBeenCalled();
  });

  it('targets exactly the supplied user ID', async () => {
    const send = jest.spyOn(notificationService, 'sendCampaign').mockResolvedValue({ audienceCount: 0, sentCount: 0, failedCount: 0, pendingCount: 0, unknownCount: 0, suppressedCount: 0, sentByPlatform: { ios: 0, android: 0 }, failedByPlatform: { ios: 0, android: 0 } });
    jest.spyOn(NotificationCampaign, 'create').mockResolvedValue({} as any);
    jest.spyOn(analyticsService, 'capture').mockImplementation(() => {});
    const id = '507f1f77bcf86cd799439011';
    await sendCampaign({ body: { title: 'Update', body: 'Details', userIds: [id] } } as any, response());
    expect(send).toHaveBeenCalledWith({ _id: { $in: [id] } }, 'all', 'Update', 'Details', expect.any(Object), 'productUpdates');
  });

  it('passes the selected promotion category and records an entirely opted-out audience as suppressed', async () => {
    const send = jest.spyOn(notificationService, 'sendCampaign').mockResolvedValue({
      audienceCount: 1, sentCount: 0, failedCount: 0, pendingCount: 0, unknownCount: 0, suppressedCount: 1,
      sentByPlatform: { ios: 0, android: 0 }, failedByPlatform: { ios: 0, android: 0 },
    });
    const create = jest.spyOn(NotificationCampaign, 'create').mockResolvedValue({} as any);
    jest.spyOn(analyticsService, 'capture').mockImplementation(() => {});
    const res = response();
    await sendCampaign({ body: { title: 'Offer', body: 'Details', category: 'promotions' } } as any, res);
    expect(send).toHaveBeenCalledWith(expect.any(Object), 'all', 'Offer', 'Details', expect.any(Object), 'promotions');
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ category: 'promotions', status: 'suppressed' }));
  });
});
