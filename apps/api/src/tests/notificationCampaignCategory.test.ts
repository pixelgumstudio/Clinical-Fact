import { sendCampaign } from '../controllers/adminNotification.controller';
import notificationService from '../services/notification.service';
import NotificationCampaign from '../models/NotificationCampaign';
import analyticsService from '../services/analytics.service';

describe('campaign notification categories', () => {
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
