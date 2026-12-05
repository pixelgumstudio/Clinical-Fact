import notificationService from '../notificationService';
import { api } from '../api';
import { enableOnboardingNotifications } from '../onboardingNotifications';

jest.mock('../notificationService', () => ({ __esModule: true, default: { requestPermissions: jest.fn() } }));
jest.mock('../api', () => ({ api: { enableOnboardingNotifications: jest.fn() } }));

beforeEach(() => jest.clearAllMocks());

it('does not enable categories when device permission is denied', async () => {
  (notificationService.requestPermissions as jest.Mock).mockResolvedValue(false);
  await expect(enableOnboardingNotifications()).resolves.toBe(false);
  expect(api.enableOnboardingNotifications).not.toHaveBeenCalled();
});

it('saves consent when device permission is granted', async () => {
  (notificationService.requestPermissions as jest.Mock).mockResolvedValue(true);
  (api.enableOnboardingNotifications as jest.Mock).mockResolvedValue({ success: true });
  await expect(enableOnboardingNotifications()).resolves.toBe(true);
  expect(api.enableOnboardingNotifications).toHaveBeenCalledWith(expect.any(String));
});

it('reports failed saving so onboarding can offer a retry', async () => {
  (notificationService.requestPermissions as jest.Mock).mockResolvedValue(true);
  (api.enableOnboardingNotifications as jest.Mock).mockResolvedValue({ success: false, message: 'Unavailable' });
  await expect(enableOnboardingNotifications()).rejects.toThrow('Unavailable');
});
