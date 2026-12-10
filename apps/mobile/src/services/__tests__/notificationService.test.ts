import * as Notifications from 'expo-notifications';
import notificationService from '../notificationService';

jest.mock('expo-device', () => ({ isDevice: true }));
jest.mock('expo-constants', () => ({ __esModule: true, default: { expoConfig: { extra: { eas: { projectId: 'test-project' } } } } }));
jest.mock('expo-notifications', () => ({
  setNotificationHandler: jest.fn(),
  getExpoPushTokenAsync: jest.fn().mockResolvedValue({ data: 'ExpoPushToken[test]' }),
  setNotificationChannelAsync: jest.fn(),
  AndroidImportance: { DEFAULT: 3 },
}));

it('uses the native token from the listener without requesting it again', async () => {
  const devicePushToken = { type: 'ios', data: 'native-token' } as Notifications.DevicePushToken;
  await expect(notificationService.getDevicePushToken(devicePushToken)).resolves.toBe('ExpoPushToken[test]');
  expect(Notifications.getExpoPushTokenAsync).toHaveBeenCalledWith({ projectId: 'test-project', devicePushToken });
});

it('suppresses chat banners while the app is foregrounded but shows other results', async () => {
  const handler = (Notifications.setNotificationHandler as jest.Mock).mock.calls[0][0];
  const notification = (jobType: string) => ({ request: { content: { data: { jobType } } } });
  expect(await handler.handleNotification(notification('chat'))).toMatchObject({ shouldShowBanner: false, shouldPlaySound: false });
  expect(await handler.handleNotification(notification('quiz'))).toMatchObject({ shouldShowBanner: true, shouldPlaySound: true });
});
