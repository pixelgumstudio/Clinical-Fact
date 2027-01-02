import { AppState, DeviceEventEmitter, Platform } from 'react-native';
import { renderHook, waitFor, cleanup } from '@testing-library/react-native/pure';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Notifications from 'expo-notifications';
import * as Device from 'expo-device';
import api from '../../src/services/api';
import { useDevicePushRegistration } from '../../src/hooks/useDevicePushRegistration';
import service from '../../src/services/notificationService';

jest.mock('expo-notifications', () => ({
  getPermissionsAsync: jest.fn(), requestPermissionsAsync: jest.fn(),
  getExpoPushTokenAsync: jest.fn(), setNotificationHandler: jest.fn(),
  addPushTokenListener: jest.fn(), setNotificationChannelAsync: jest.fn(),
  scheduleNotificationAsync: jest.fn(), AndroidImportance: { DEFAULT: 3 },
  SchedulableTriggerInputTypes: { TIME_INTERVAL: 'timeInterval' },
}));
jest.mock('expo-device', () => ({ __esModule: true, get isDevice() { return true; } }));
jest.mock('expo-constants', () => ({ expoConfig: { extra: { eas: { projectId: 'test-project' } } } }));
jest.mock('../../src/store/authStore', () => ({ useAuthStore: { getState: () => ({ user: { id: 'demo' } }) } }));
jest.mock('../../src/services/api', () => ({ __esModule: true, default: { registerDeviceToken: jest.fn(), unregisterDeviceToken: jest.fn() } }));
jest.mock('@react-native-async-storage/async-storage', () => require('@react-native-async-storage/async-storage/jest/async-storage-mock'));

const permission = (status: string) => ({ status } as Awaited<ReturnType<typeof Notifications.getPermissionsAsync>>);
const token = { type: 'expo', data: 'test-token' } as const;

afterEach(async () => {
  await cleanup();
  jest.restoreAllMocks();
});

beforeEach(async () => {
  jest.mocked(Notifications.getExpoPushTokenAsync).mockClear();
  jest.mocked(Notifications.requestPermissionsAsync).mockClear();
  jest.mocked(api.registerDeviceToken).mockClear();
  await AsyncStorage.clear();
  jest.mocked(Notifications.getPermissionsAsync).mockResolvedValue(permission('granted'));
  jest.mocked(Notifications.getExpoPushTokenAsync).mockResolvedValue(token);
  jest.mocked(api.registerDeviceToken).mockResolvedValue({ success: true, message: 'ok' });
  jest.mocked(api.unregisterDeviceToken).mockResolvedValue({ success: true, message: 'ok' });
});

test('requests permission only when needed and recovers after a denial', async () => {
  jest.mocked(Notifications.getPermissionsAsync).mockResolvedValueOnce(permission('undetermined'));
  jest.mocked(Notifications.requestPermissionsAsync).mockResolvedValueOnce(permission('denied'));
  expect(await service.initializeNotifications()).toBeNull();
  expect(Notifications.getExpoPushTokenAsync).not.toHaveBeenCalled();
  expect(await service.initializeNotifications()).toBe('test-token');
  expect(Notifications.requestPermissionsAsync).toHaveBeenCalledTimes(1);
  service.showLocalNotification('Ready', 'Open quiz', { jobType: 'quiz' });
  expect(Notifications.scheduleNotificationAsync).toHaveBeenCalledWith(expect.objectContaining({
    content: { title: 'Ready', body: 'Open quiz', data: { jobType: 'quiz' } },
  }));
});

test('reports permission grants to the registration listener', async () => {
  const emit = jest.spyOn(DeviceEventEmitter, 'emit');
  jest.mocked(Notifications.requestPermissionsAsync).mockResolvedValue(permission('granted'));
  expect(await service.requestPermissions()).toBe(true);
  expect(emit).toHaveBeenCalledWith('notificationPermissionGranted');
});

test('returns null on simulators and token provider failures', async () => {
  const physical = jest.spyOn(Device, 'isDevice', 'get').mockReturnValue(false);
  expect(await service.getDevicePushToken()).toBeNull();
  expect(Notifications.getExpoPushTokenAsync).not.toHaveBeenCalled();
  physical.mockRestore();
  jest.mocked(Notifications.getExpoPushTokenAsync).mockRejectedValueOnce(new Error('provider unavailable'));
  expect(await service.getDevicePushToken()).toBeNull();
});

test('registers the signed-in device, replaces its old token and removes listeners on unmount', async () => {
  const removeToken = jest.fn(), removeState = jest.fn();
  jest.mocked(Notifications.addPushTokenListener).mockReturnValue({ remove: removeToken });
  jest.spyOn(AppState, 'addEventListener').mockReturnValue({ remove: removeState });
  const permissions = jest.spyOn(DeviceEventEmitter, 'addListener');
  await AsyncStorage.setItem('@clinicalfact:push-token:demo', 'previous');
  const hook = await renderHook(() => useDevicePushRegistration('demo'));
  await waitFor(async () => expect(await AsyncStorage.getItem('@clinicalfact:push-token:demo')).toBe('test-token'));
  expect(api.registerDeviceToken).toHaveBeenCalledWith('test-token', Platform.OS);
  expect(api.unregisterDeviceToken).toHaveBeenCalledWith('previous');
  const index = permissions.mock.calls.findIndex(([name]) => name === 'notificationPermissionGranted');
  const removePermission = jest.spyOn(permissions.mock.results[index].value, 'remove');
  await hook.unmount();
  for (const remove of [removeToken, removeState, removePermission]) expect(remove).toHaveBeenCalledTimes(1);
});

test('signed-out users do not register a device', async () => {
  jest.mocked(api.registerDeviceToken).mockClear();
  await renderHook(() => useDevicePushRegistration(undefined));
  expect(api.registerDeviceToken).not.toHaveBeenCalled();
});

test('keeps the saved token when registration fails', async () => {
  jest.mocked(api.registerDeviceToken).mockResolvedValueOnce({ success: false, message: 'offline' });
  jest.mocked(api.unregisterDeviceToken).mockClear();
  jest.mocked(Notifications.addPushTokenListener).mockReturnValue({ remove: jest.fn() });
  await AsyncStorage.setItem('@clinicalfact:push-token:demo', 'previous');
  await renderHook(() => useDevicePushRegistration('demo'));
  await waitFor(() => expect(api.registerDeviceToken).toHaveBeenCalledWith('test-token', Platform.OS));
  expect(await AsyncStorage.getItem('@clinicalfact:push-token:demo')).toBe('previous');
  expect(api.unregisterDeviceToken).not.toHaveBeenCalled();
});
