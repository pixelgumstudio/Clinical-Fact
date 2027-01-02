import { useEffect } from 'react';
import { AppState, DeviceEventEmitter, Platform } from 'react-native';
import * as Notifications from 'expo-notifications';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useAuthStore } from '../store/authStore';
import api from '../services/api';
import notificationService from '../services/notificationService';

export function useDevicePushRegistration(userId?: string) {
  // Register this device for push notifications once the user is signed in — the
  // backend needs a userId to attach the token to, so this can't run before login.
  useEffect(() => {
    if (!userId) return;

    let cancelled = false;
    const register = async (devicePushToken?: Notifications.DevicePushToken) => {
      try {
        if ((await Notifications.getPermissionsAsync()).status !== 'granted') return;
        const token = await notificationService.getDevicePushToken(devicePushToken);
        if (!token || cancelled || useAuthStore.getState().user?.id !== userId) return;
        const platform = Platform.OS === 'ios' ? 'ios' : Platform.OS === 'android' ? 'android' : 'web';
        const response = await api.registerDeviceToken(token, platform);
        if (!response.success) console.warn('Failed to register push token:', response.message);
        else {
          const key = `@clinicalfact:push-token:${userId}`;
          const previous = await AsyncStorage.getItem(key);
          if (previous && previous !== token) {
            const removed = await api.unregisterDeviceToken(previous);
            // Keep the old token locally so a transient failure is retried next time.
            if (!removed.success) return;
          }
          await AsyncStorage.setItem(key, token);
        }
      } catch (error) {
        console.warn('Failed to register push token:', error);
      }
    };
    void register();
    const permissionListener = DeviceEventEmitter.addListener('notificationPermissionGranted', () => { void register(); });
    const tokenListener = Notifications.addPushTokenListener((devicePushToken) => { void register(devicePushToken); });
    const appListener = AppState.addEventListener('change', (state) => {
      if (state === 'active') void register();
    });

    return () => {
      cancelled = true;
      permissionListener.remove();
      tokenListener.remove();
      appListener.remove();
    };
  }, [userId]);
}
