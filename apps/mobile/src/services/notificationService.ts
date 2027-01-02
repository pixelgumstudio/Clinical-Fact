import * as Notifications from 'expo-notifications';
import * as Device from 'expo-device';
import Constants from 'expo-constants';
import { DeviceEventEmitter, Platform } from 'react-native';

// Chat replies are already visible while the app is open; other results still show.
Notifications.setNotificationHandler({
  handleNotification: async (notification) => {
    const show = notification.request.content.data?.jobType !== 'chat';
    return { shouldShowAlert: show, shouldShowBanner: show, shouldShowList: show, shouldPlaySound: show, shouldSetBadge: false };
  },
});

class NotificationService {
  private isNotificationsAvailable = true;

  /** Requests permission, registers the Android notification channel, and returns this
   *  device's Expo push token — or null if unavailable (simulator, permission denied, etc). */
  async initializeNotifications(): Promise<string | null> {
    try {
      if (!Device.isDevice) {
        console.log('Must use physical device for Notifications');
        this.isNotificationsAvailable = false;
        return null;
      }

      if (Platform.OS === 'android') {
        await Notifications.setNotificationChannelAsync('default', {
          name: 'default',
          importance: Notifications.AndroidImportance.DEFAULT,
        });
      }

      // Cast required: PermissionResponse base type doesn't resolve correctly in this
      // expo-notifications version (the 'expo' re-export is missing the type).
      const existingPermissions = await Notifications.getPermissionsAsync();
      const existingStatus = (existingPermissions as any).status as string;
      let finalStatus = existingStatus;

      if (existingStatus !== 'granted') {
        const requested = await Notifications.requestPermissionsAsync();
        finalStatus = (requested as any).status as string;
      }

      if (finalStatus !== 'granted') {
        console.warn('Failed to get push token for push notification!');
        this.isNotificationsAvailable = false;
        return null;
      }

      this.isNotificationsAvailable = true;
      return this.getDevicePushToken();
    } catch (error) {
      console.error('Error initializing notifications:', error);
      this.isNotificationsAvailable = false;
      return null;
    }
  }

  async requestPermissions(): Promise<boolean> {
    try {
      if (Platform.OS === 'android') {
        await Notifications.setNotificationChannelAsync('default', { name: 'default', importance: Notifications.AndroidImportance.DEFAULT });
      }
      const result = await Notifications.requestPermissionsAsync();
      const granted = (result as any).status === 'granted';
      this.isNotificationsAvailable = granted;
      if (granted) DeviceEventEmitter.emit('notificationPermissionGranted');
      return granted;
    } catch (error) {
      console.error('Error requesting notification permissions:', error);
      return false;
    }
  }

  async getDevicePushToken(devicePushToken?: Notifications.DevicePushToken): Promise<string | null> {
    try {
      if (!Device.isDevice) return null;
      if (Platform.OS === 'android') {
        await Notifications.setNotificationChannelAsync('default', {
          name: 'default',
          importance: Notifications.AndroidImportance.DEFAULT,
        });
      }
      const projectId =
        Constants.expoConfig?.extra?.eas?.projectId ?? Constants.easConfig?.projectId;
      if (!projectId) {
        console.warn('No EAS projectId configured — cannot request an Expo push token');
        return null;
      }
      // Passing a token received from the listener avoids fetching the native
      // token again, which emits another event and otherwise loops indefinitely.
      const token = await Notifications.getExpoPushTokenAsync({ projectId, ...(devicePushToken ? { devicePushToken } : {}) });
      return token.data;
    } catch (error) {
      console.warn('Could not get device push token:', error);
      return null;
    }
  }

  handleNotificationReceived(notification: Notifications.Notification): void {
    if (!this.isNotificationsAvailable) return;
    console.log('Notification received:', notification);
  }

  handleNotificationResponse(response: Notifications.NotificationResponse): void {
    if (!this.isNotificationsAvailable) return;
    console.log('Notification response:', response);
  }

  showLocalNotification(title: string, body: string, data?: Record<string, any>): void {
    if (!this.isNotificationsAvailable) {
      console.log('Local notification (unavailable in dev):', title, body);
      return;
    }
    Notifications.scheduleNotificationAsync({
      content: {
        title,
        body,
        data: data || {},
      },
      trigger: { type: Notifications.SchedulableTriggerInputTypes.TIME_INTERVAL, seconds: 1 },
    });
  }
}

export default new NotificationService();
