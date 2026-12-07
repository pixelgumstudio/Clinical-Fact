import Purchases from 'react-native-purchases';
import { getSubscriptionStatus } from '../revenuecat';

jest.mock('react-native-purchases', () => ({
  __esModule: true,
  default: { getCustomerInfo: jest.fn() },
  LOG_LEVEL: {},
}));
jest.mock('react-native-purchases-ui', () => ({ __esModule: true, default: {}, PAYWALL_RESULT: {} }));
jest.mock('../../i18n', () => ({ __esModule: true, default: { t: (key: string) => key } }));
jest.mock('../../navigation/navigationRef', () => ({ navigationRef: {} }));
jest.mock('../analytics', () => ({ captureEvent: jest.fn() }));

it('reads the active entitlement from the customer information returned by RevenueCat', async () => {
  (Purchases.getCustomerInfo as jest.Mock).mockResolvedValue({
    entitlements: { active: { 'Clinical Fact Pro': { isActive: true, willRenew: true } } },
  });
  await expect(getSubscriptionStatus()).resolves.toBe('premium');
});

it('returns free when there is no active entitlement', async () => {
  (Purchases.getCustomerInfo as jest.Mock).mockResolvedValue({ entitlements: { active: {} } });
  await expect(getSubscriptionStatus()).resolves.toBe('free');
});
