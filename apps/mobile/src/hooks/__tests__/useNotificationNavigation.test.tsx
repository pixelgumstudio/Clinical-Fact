import { act, renderHook } from '@testing-library/react-native/pure';
import * as Notifications from 'expo-notifications';
import { navigationRef } from '../../navigation/navigationRef';
import { useAuthStore } from '../../store/authStore';
import { useNotificationNavigation } from '../useNotificationNavigation';

jest.mock('expo-notifications', () => ({
  addNotificationResponseReceivedListener: jest.fn(),
  getLastNotificationResponseAsync: jest.fn(),
  clearLastNotificationResponseAsync: jest.fn(),
}));
jest.mock('../../navigation/navigationRef', () => ({ navigationRef: { isReady: jest.fn(), navigate: jest.fn() } }));
jest.mock('../../store/authStore', () => ({ useAuthStore: { getState: jest.fn() } }));
jest.mock('../../services/api', () => ({ __esModule: true, default: { getJobStatus: jest.fn() } }));
jest.mock('../../services/analytics', () => ({ captureEvent: jest.fn() }));

describe('notification navigation', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    (Notifications.addNotificationResponseReceivedListener as jest.Mock).mockReturnValue({ remove: jest.fn() });
    (Notifications.getLastNotificationResponseAsync as jest.Mock).mockResolvedValue(null);
    (Notifications.clearLastNotificationResponseAsync as jest.Mock).mockResolvedValue(undefined);
    (navigationRef.isReady as jest.Mock).mockReturnValue(false);
    (useAuthStore.getState as jest.Mock).mockReturnValue({ isAuthenticated: false });
  });
  afterEach(() => { jest.useRealTimers(); jest.clearAllMocks(); });

  it('holds a study reminder until the authenticated navigator is ready', async () => {
    const hook = await renderHook(() => useNotificationNavigation());
    const listener = (Notifications.addNotificationResponseReceivedListener as jest.Mock).mock.calls[0][0];
    await act(async () => listener({ notification: { request: { identifier: 'one', content: { data: { destination: 'study' } } } } }));
    expect(navigationRef.navigate).not.toHaveBeenCalled();
    expect(Notifications.clearLastNotificationResponseAsync).not.toHaveBeenCalled();
    (navigationRef.isReady as jest.Mock).mockReturnValue(true);
    (useAuthStore.getState as jest.Mock).mockReturnValue({ isAuthenticated: true });
    await act(async () => { jest.advanceTimersByTime(1000); });
    expect(navigationRef.navigate).toHaveBeenCalledWith('QuizHistoryScreen');
    expect(Notifications.clearLastNotificationResponseAsync).toHaveBeenCalled();
    await hook.unmount();
  });

  it('ignores destinations outside the allowlist', async () => {
    (navigationRef.isReady as jest.Mock).mockReturnValue(true);
    (useAuthStore.getState as jest.Mock).mockReturnValue({ isAuthenticated: true });
    const hook = await renderHook(() => useNotificationNavigation());
    const listener = (Notifications.addNotificationResponseReceivedListener as jest.Mock).mock.calls[0][0];
    await act(async () => listener({ notification: { request: { identifier: 'two', content: { data: { destination: 'arbitrary' } } } } }));
    expect(navigationRef.navigate).not.toHaveBeenCalled();
    await hook.unmount();
  });

  it('opens flashcard history for flashcard reminders', async () => {
    (navigationRef.isReady as jest.Mock).mockReturnValue(true);
    (useAuthStore.getState as jest.Mock).mockReturnValue({ isAuthenticated: true });
    const hook = await renderHook(() => useNotificationNavigation());
    const listener = (Notifications.addNotificationResponseReceivedListener as jest.Mock).mock.calls[0][0];
    await act(async () => listener({ notification: { request: { identifier: 'cards', content: { data: { destination: 'flashcards' } } } } }));
    expect(navigationRef.navigate).toHaveBeenCalledWith('FlashcardHistoryScreen');
    await hook.unmount();
  });
});
