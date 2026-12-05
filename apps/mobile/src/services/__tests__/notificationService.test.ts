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
