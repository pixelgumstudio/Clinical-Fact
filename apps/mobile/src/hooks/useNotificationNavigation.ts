import i18n from '../i18n';
import { useEffect } from 'react';
import * as Notifications from 'expo-notifications';
import { navigationRef } from '../navigation/navigationRef';
import api from '../services/api';
import { captureEvent } from '../services/analytics';
import { useAuthStore } from '../store/authStore';

type NotificationData = {
  jobId?: string;
  jobType?: string;
  resourceId?: string;
  status?: string;
  campaignId?: string;
  destination?: string;
};

/** Wait for authentication and navigation before consuming a notification tap. */
export function useNotificationNavigation() {
  useEffect(() => {
    let pending: NotificationData | null = null;
    let processing = false;
    let disposed = false;
    let lastResponseId: string | undefined;

    const drain = async () => {
      if (!pending || processing || !navigationRef.isReady() || !useAuthStore.getState().isAuthenticated) return;
      const data = pending;
      pending = null;
      processing = true;
      try {
        // Automated messages use a small allowlist, never an arbitrary screen from push data.
        if (data.destination === 'study') {
          navigationRef.navigate('QuizHistoryScreen');
          return;
        }
        if (data.destination === 'flashcards') {
          navigationRef.navigate('FlashcardHistoryScreen');
          return;
        }
        if (data.destination === 'chat') {
          navigationRef.navigate('ChatConversation');
          return;
        }
        if (data.destination === 'home') {
          navigationRef.navigate('MainTabs');
          return;
        }
        // Previous app versions receive jobId as a persisted resource ID on success.
        let id = data.resourceId || (data.status === 'completed' ? data.jobId : undefined);
        if (!id && data.jobId) {
          const response = await api.getJobStatus(data.jobId);
          id = response.data?.result?._id || response.data?.result?.id;
        }
        if (disposed || !id) return;
        switch (data.jobType) {
          case 'note':
          case 'youtube':
            navigationRef.navigate('NoteDetail', { noteId: id, title: i18n.t('common.note') });
            break;
          case 'quiz':
            navigationRef.navigate('QuizReview', { quizId: id, title: i18n.t('quiz.title'), mode: 'review' });
            break;
          case 'flashcard':
            navigationRef.navigate('FlashcardReview', { setId: id, title: i18n.t('flashcards.title') });
            break;
          case 'chat':
            navigationRef.navigate('ChatConversation', { chatId: id });
            break;
        }
      } catch (error) {
        console.warn('Failed to handle notification tap:', error);
      } finally {
        processing = false;
        // Keep the native response until it can be handled after sign-in, including
        // across another cold start. Do not clear a newer response that arrived meanwhile.
        if (!disposed && !pending) void Notifications.clearLastNotificationResponseAsync();
      }
    };

    const receive = (response: Notifications.NotificationResponse) => {
      const responseId = response.notification.request.identifier;
      if (responseId === lastResponseId) return;
      lastResponseId = responseId;
      const data = response.notification.request.content.data as NotificationData | undefined;
      if (!data) return;
      if (data.jobType || data.campaignId || ['study', 'flashcards', 'chat', 'home'].includes(data.destination || '')) {
        captureEvent('notification_opened', { jobType: data.jobType, campaignId: data.campaignId, destination: data.destination });
      }
      if (data.jobId || data.resourceId || ['study', 'flashcards', 'chat', 'home'].includes(data.destination || '')) {
        pending = data;
        void drain();
      } else {
        void Notifications.clearLastNotificationResponseAsync();
      }
    };

    const subscription = Notifications.addNotificationResponseReceivedListener(receive);
    void Notifications.getLastNotificationResponseAsync().then((response) => {
      if (response && !disposed) receive(response);
    });
    const timer = setInterval(() => void drain(), 1000);
    return () => {
      disposed = true;
      clearInterval(timer);
      subscription.remove();
    };
  }, []);
}
