import AsyncStorage from '@react-native-async-storage/async-storage';
import { useAuthStore } from '../authStore';
import { api } from '../../services/api';
import { clearTokens, getAccessToken } from '../../services/tokenStorage';

jest.mock('@react-native-async-storage/async-storage', () => ({ getItem: jest.fn().mockResolvedValue(null), setItem: jest.fn().mockResolvedValue(undefined), removeItem: jest.fn().mockResolvedValue(undefined) }));
jest.mock('@sentry/react-native', () => ({ setUser: jest.fn() }));
jest.mock('../../services/tokenStorage', () => ({ getAccessToken: jest.fn(), clearTokens: jest.fn(), saveTokens: jest.fn() }));
jest.mock('../../services/api', () => ({ api: { getMe: jest.fn(), updateOnboarding: jest.fn().mockResolvedValue({ success: true }) } }));
jest.mock('../../services/notificationService', () => ({ __esModule: true, default: {} }));
jest.mock('../../lib/queryClient', () => ({ queryClient: { clear: jest.fn() } }));
jest.mock('../signupStore', () => ({ useSignupStore: { getState: () => ({ resetSignup: jest.fn() }) } }));
jest.mock('../../i18n', () => ({ __esModule: true, default: { t: (key: string) => key } }));

async function initialize() {
  useAuthStore.getState().initialize();
  for (let i = 0; i < 50 && !useAuthStore.getState().isInitialized; i++) await new Promise(resolve => setTimeout(resolve, 1));
  expect(useAuthStore.getState().isInitialized).toBe(true);
}

beforeEach(() => {
  jest.clearAllMocks();
  (getAccessToken as jest.Mock).mockResolvedValue('saved-access-token');
  (AsyncStorage.getItem as jest.Mock).mockResolvedValue(null);
  useAuthStore.setState({ isInitialized: false, isAuthenticated: false, user: null, initializationError: false });
});

it('preserves saved tokens and offers retry when the API rate limits startup', async () => {
  (api.getMe as jest.Mock).mockResolvedValue({ success: false, status: 429, message: 'Too many requests' });
  await initialize();
  expect(clearTokens).not.toHaveBeenCalled();
  expect(useAuthStore.getState().initializationError).toBe(true);
  (api.getMe as jest.Mock).mockResolvedValue({ success: true, data: { user: { id: 'user-1', email: 'test@example.com', hasCompletedSignup: true } } });
  await initialize();
  expect(useAuthStore.getState()).toMatchObject({ isAuthenticated: true, initializationError: false, needsProfileSetup: false });
  expect(clearTokens).not.toHaveBeenCalled();
});

it('restores a completed account without repeating onboarding', async () => {
  (api.getMe as jest.Mock).mockResolvedValue({ success: true, data: { user: { id: 'user-1', email: 'test@example.com', hasCompletedSignup: true, onboarding: { firstChatPending: false, walkthroughPending: false } } } });
  await initialize();
  expect(useAuthStore.getState()).toMatchObject({ isAuthenticated: true, needsProfileSetup: false, user: { onboarding: { firstChatPending: false, walkthroughPending: false } } });
  expect(clearTokens).not.toHaveBeenCalled();
});

it('keeps an unfinished server sync from showing a completed tour again on this device', async () => {
  (AsyncStorage.getItem as jest.Mock).mockImplementation(async (key: string) => key.endsWith(':walkthroughPending') ? '1' : null);
  (api.getMe as jest.Mock).mockResolvedValue({ success: true, data: { user: { id: 'user-1', email: 'test@example.com', hasCompletedSignup: true, onboarding: { firstChatPending: false, walkthroughPending: true } } } });
  await initialize();
  expect(useAuthStore.getState().user?.onboarding?.walkthroughPending).toBe(false);
  expect(api.updateOnboarding).toHaveBeenCalledWith({ walkthroughPending: false });
});
