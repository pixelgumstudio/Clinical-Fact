// apps/mobile/src/services/api.ts

import { Platform } from 'react-native';
import EventSource from 'react-native-sse';
import { getAccessToken, getRefreshToken, saveTokens } from './tokenStorage';
import i18n from '../i18n';
import { localizeServerMessage } from '../utils/serverMessages';

// Get API URL from environment variable or use platform-specific defaults
const getApiUrl = () => {
  const envApiUrl = process.env.EXPO_PUBLIC_API_URL;

  if (envApiUrl) {
    const standardized = envApiUrl.endsWith('/') ? envApiUrl.slice(0, -1) : envApiUrl;
    if (__DEV__) console.log('Using API URL from .env:', standardized);
    return standardized;
  }

  if (__DEV__) console.warn('EXPO_PUBLIC_API_URL not set in .env, using platform defaults');

  if (Platform.OS === 'android') {
    return 'http://10.0.2.2:3002/api/v1';
  }
  if (Platform.OS === 'ios') {
    return 'http://localhost:3002/api/v1';
  }
  return 'http://localhost:3002/api/v1';
};

const API_URL = getApiUrl();

if (__DEV__) {
  console.log('API URL Base:', API_URL);
}

// --- Interfaces ---

export interface ApiResponse<T = any> {
  success: boolean;
  message: string;
  status?: number;
  code?: string;
  data?: T;
  error?: string;
  quotaExceeded?: boolean;
  feature?: string;
}

/** Mirrors apps/api's MedicalSearchFilters shape (docs/medical-chat/TRD.md §5). */
export interface MedicalChatFilters {
  dateRange?: { from?: number; to?: number };
  sourceCategories?: {
    scientificArticles?: boolean;
    books?: boolean;
    guidelines?: boolean;
    healthlineConsumerSources?: boolean;
  };
  articleTypes?: {
    metaAnalyses?: boolean;
    reviewArticles?: boolean;
    clinicalTrials?: boolean;
  };
  /** Europe PMC always runs regardless of this — these two are ADDED alongside it. Both
   *  default on when unset. */
  sources?: {
    semanticScholar?: boolean;
    pubmed?: boolean;
    openFda?: boolean;
  };
}

/** One unified, sequentially-numbered citation card — mirrors apps/api's MedicalCitation.
 *  `type` determines which of the optional fields are populated and how the card renders:
 *  'literature' uses authors/journal/year/doi/abstract/provider, 'drug_label' uses
 *  brandName/genericName/indications/dosage/warnings/interactions, 'attached' only has a title. */
export interface MedicalChatSource {
  index: number;
  type: 'attached' | 'literature' | 'drug_label';
  title: string;
  fileId?: string;
  page?: number;
  excerpt?: string;
  // literature only
  authors?: string;
  journal?: string;
  year?: string;
  doi?: string;
  abstract?: string;
  /** Which literature API this came from (Europe PMC / Semantic Scholar / PubMed) — used as a
   *  fallback grouping label when the paper itself has no journal metadata. */
  provider?: string;
  // drug_label only
  brandName?: string;
  genericName?: string;
  indications?: string;
  dosage?: string;
  warnings?: string;
  interactions?: string;
}

export interface MedicalChatImage {
  url: string;
  title: string;
  contextUrl: string;
  license?: string;
  attribution?: string;
  attributionRequired: boolean;
}

export interface MedicalChatGroundingSource {
  uri: string;
  title: string;
}

/** Emitted once, right after retrieval finishes and before the LLM starts generating —
 *  standard doc-RAG chats always send `sources: []` (unchanged from the old response shape);
 *  medical_live chats send real citations/images/groundingSources. */
export interface ChatStreamMetadataPayload {
  sources: MedicalChatSource[];
  images?: MedicalChatImage[];
  groundingSources?: MedicalChatGroundingSource[];
}

/** Emitted once, after the assistant reply is generated and persisted. `messageIndex` is the
 *  message's position in the session's `messages` array — chat messages have no persisted
 *  document id (see chat.controller.ts), so this is a position, not a real id. */
export interface ChatStreamDonePayload {
  messageIndex?: number;
  messageCount: number;
  title?: string;
  followUpQuestions: string[];
  status: string;
  /** The server sends the title and follow-up chips afterwards as an `extras` event on the same connection. */
  extrasPending?: boolean;
}

/** Follow-up chips and (first exchange only) the auto-generated title, sent after `done`. */
export interface ChatStreamExtrasPayload {
  messageIndex?: number;
  title?: string;
  followUpQuestions: string[];
}

export interface User {
  id: string;
  email: string;
  name: string;
  username: string;
  subscription: 'FREE' | 'PRO';
  profilePicture?: string;
  authProvider: 'local' | 'google' | 'apple' | 'phone';
  isEmailVerified: boolean;
  isPhoneVerified?: boolean;
  hasCompletedSignup: boolean;
  onboarding?: OnboardingState;
  goals?: string[];
  contentTypes?: string[];
  reviewStyle?: string;
  preferredLanguage?: string;
  studyLanguage?: string | null;
  createdAt: string;
}

/** First-run steps still to do, kept on the account so they follow the user across devices. The server
 *  sets both when registration completes; accounts that predate it report neither. */
export interface OnboardingState {
  firstChatPending: boolean;
  walkthroughPending: boolean;
}

export interface CompleteSignupData {
  goals?: string[];
  contentTypes?: string[];
  reviewStyle?: string;
  frustrations?: string[];
  referralSource?: string;
  name?: string;
  username?: string;
}

export interface NotificationPreferences {
  results: boolean; studyReminders: boolean; learningSuggestions: boolean; account: boolean;
  productUpdates: boolean; promotions: boolean;
  quietHours: { enabled: boolean; start: string; end: string; timeZone: string };
  preferredTime: string; reminderDays: number[];
}

export type NotificationPreferencesPatch = Partial<Omit<NotificationPreferences, 'quietHours'>> & { quietHours?: Partial<NotificationPreferences['quietHours']> };

// --- API Client ---

/** True when a JWT is expired or will be within `marginSeconds`. An unreadable token counts as fine
 *  (the server decides) so a decoding quirk can never block a request. */
const isTokenExpiring = (token: string, marginSeconds = 60): boolean => {
  try {
    const payload = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = payload + '='.repeat((4 - (payload.length % 4)) % 4);
    const { exp } = JSON.parse(atob(padded));
    return typeof exp === 'number' && exp * 1000 - Date.now() < marginSeconds * 1000;
  } catch {
    return false;
  }
};

/** Swaps the API's English message for the user's language when it's a known one. */
const localizeBody = <B,>(body: B): B => {
  if (body && typeof (body as any).message === 'string') {
    (body as any).message = localizeServerMessage((body as any).message);
  }
  return body;
};

class ApiClient {
  private baseUrl: string;
  private defaultTimeout: number = 30000;

  // ── Token-refresh queue ───────────────────────────────────────────────────
  // When an access token expires, multiple in-flight requests may all receive
  // a 401 simultaneously. Without a queue they would each trigger an independent
  // refresh call, causing a race where only the last rotation "wins" and the
  // others get revoked tokens. The queue serialises the refresh: the first 401
  // triggers one real refresh call; every subsequent 401 that arrives while the
  // refresh is in progress is parked here and replayed with the new token once
  // the single refresh resolves.
  private refreshInFlight: Promise<string | null> | null = null;
  private refreshRejected = false;

  // Registered by App.tsx after mount to avoid a circular dependency between
  // api.ts (which imports tokenStorage) and authStore.ts (which imports api).
  private forceLogoutHandler: (() => Promise<void>) | null = null;

  setForceLogoutHandler(handler: () => Promise<void>): void {
    this.forceLogoutHandler = handler;
  }

  constructor() {
    this.baseUrl = API_URL;
  }

  private async fetchWithTimeout(
    url: string,
    options: RequestInit = {},
    timeout: number = this.defaultTimeout
  ): Promise<Response> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeout);

    try {
      const response = await fetch(url, { ...options, signal: controller.signal });
      clearTimeout(timeoutId);
      return response;
    } catch (error: any) {
      clearTimeout(timeoutId);
      if (error.name === 'AbortError') {
        throw new Error('Request timed out. Please check your network connection.');
      }
      throw error;
    }
  }

  private async getAuthToken(): Promise<string | null> {
    return getAccessToken();
  }

  /**
   * The access token for a streaming connection (chat, job updates). Ordinary requests recover from
   * an expired token by refreshing and retrying (see request()), but an EventSource connection
   * can't: it just fails with 401. So a chat message sent after the 1-hour token had expired
   * failed — and so did every Retry — until some other request happened to refresh it. This
   * refreshes first when the token is expired or about to be, sharing the one refresh with any
   * request()-triggered refresh so two never race on the same refresh token.
   */
  private async getFreshAuthToken(): Promise<string | null> {
    const token = await this.getAuthToken();
    if (!token || !isTokenExpiring(token)) return token;
    return (await this.refreshTokenShared()) ?? token;
  }

  private refreshTokenShared(): Promise<string | null> {
    if (this.refreshInFlight) return this.refreshInFlight;
    this.refreshInFlight = this.attemptTokenRefresh().catch(() => null).finally(() => { this.refreshInFlight = null; });
    return this.refreshInFlight;
  }

  private async attemptTokenRefresh(): Promise<string | null> {
    this.refreshRejected = false;
    try {
      const refreshToken = await getRefreshToken();
      if (!refreshToken) { this.refreshRejected = true; return null; }

      const response = await this.request<{ tokens: { accessToken: string; refreshToken: string } }>(
        '/auth/refresh-token',
        { method: 'POST', body: JSON.stringify({ refreshToken }) }
      );

      if (response.success && response.data?.tokens) {
        const { accessToken, refreshToken: newRefresh } = response.data.tokens;
        await saveTokens(accessToken, newRefresh);
        return accessToken;
      }
      this.refreshRejected = response.status === 401;
      return null;
    } catch {
      return null;
    }
  }

  private async request<T>(
    endpoint: string,
    options: RequestInit = {},
    requiresAuth = false,
    timeout?: number
  ): Promise<ApiResponse<T>> {
    const cleanEndpoint = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;
    const fullUrl = `${this.baseUrl}${cleanEndpoint}`;

    const buildHeaders = (token?: string | null): Record<string, string> => {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...(options.headers as Record<string, string>),
      };
      if (options.body instanceof FormData) {
        delete headers['Content-Type'];
      }
      if (token) {
        headers['Authorization'] = `Bearer ${token}`;
      }
      return headers;
    };

    try {
      let token = requiresAuth ? await this.getAuthToken() : null;

      if (__DEV__) console.log(`📡 API Request: ${options.method || 'GET'} ${fullUrl}`);
      const response = await this.fetchWithTimeout(
        fullUrl,
        { ...options, headers: buildHeaders(token) },
        timeout
      );
      if (__DEV__) console.log(`📥 Response status: ${response.status}`);

      const contentType = response.headers.get('content-type');
      let body: any;
      if (contentType && contentType.includes('application/json')) {
        body = await response.json();
      } else {
        const text = await response.text();
        return {
          success: false,
          status: response.status,
          message: i18n.t('services.api.serverReturnedNonJSONResponse', { status: response.status }),
          error: text,
        } as any;
      }

      // ── Token-expired interceptor ───────────────────────────────────────
      if (requiresAuth && response.status === 401 && body?.code === 'TOKEN_EXPIRED') {
        const newToken = await this.refreshTokenShared();
        if (newToken) {
          if (__DEV__) console.log('✅ Token refreshed — retrying original request');
          const retryRes = await this.fetchWithTimeout(
            fullUrl,
            { ...options, headers: buildHeaders(newToken) },
            timeout
          );
          if (retryRes.headers.get('content-type')?.includes('application/json')) {
            return localizeBody({ ...await retryRes.json(), status: retryRes.status });
          }
          return { success: false, message: 'Unable to restore your session. Please try again.', status: retryRes.status };
        } else if (this.refreshRejected) {
          if (this.forceLogoutHandler) {
            await this.forceLogoutHandler();
          }
          return localizeBody({ ...body, status: 401 });
        }
        return { success: false, message: 'Unable to restore your session. Please try again.', status: 503, code: 'SESSION_RESTORE_UNAVAILABLE' };
      }
      // ── End token-expired interceptor ───────────────────────────────────

      return localizeBody({ ...body, status: response.status });
    } catch (error: any) {
      if (__DEV__) console.error('❌ API request error:', error);
      return {
        success: false,
        message: error.message || i18n.t('services.api.networkErrorPleaseCheckYourConnection'),
      };
    }
  }


  // --- Auth / OTP / Google Endpoints ---

  async sendOtp(email: string): Promise<ApiResponse<{ email: string; expiresIn: number }>> {
    return this.request('/otp/send', { method: 'POST', body: JSON.stringify({ email }) });
  }

  async verifyOtp(email: string, otp: string): Promise<ApiResponse<{
    user: User;
    tokens: { accessToken: string; refreshToken: string };
    isNewUser: boolean;
    needsProfileSetup: boolean;
  }>> {
    return this.request('/otp/verify/signup', { method: 'POST', body: JSON.stringify({ email, otp }) });
  }

  async googleAuth(idToken?: string, accessToken?: string): Promise<ApiResponse<{
    user: User;
    tokens: { accessToken: string; refreshToken: string };
    isNewUser: boolean;
    needsProfileSetup: boolean;
  }>> {
    return this.request('/auth/google', {
      method: 'POST',
      body: JSON.stringify({ idToken, accessToken }),
    });
  }

  async appleAuth(identityToken: string, firstName?: string, lastName?: string, email?: string): Promise<ApiResponse<{
    user: User;
    tokens: { accessToken: string; refreshToken: string };
    isNewUser: boolean;
    needsProfileSetup: boolean;
  }>> {
    return this.request('/auth/apple', {
      method: 'POST',
      body: JSON.stringify({ identityToken, firstName, lastName, email }),
    });
  }

  async refreshToken(refreshToken: string): Promise<ApiResponse<{
    tokens: { accessToken: string; refreshToken: string };
  }>> {
    return this.request('/auth/refresh-token', {
      method: 'POST',
      body: JSON.stringify({ refreshToken }),
    });
  }

  async getNotificationPreferences(): Promise<ApiResponse<{ preferences: NotificationPreferences }>> {
    return this.request('/user/notification-preferences', { method: 'GET' }, true);
  }

  async enableOnboardingNotifications(timeZone: string): Promise<ApiResponse<{ preferences: NotificationPreferences }>> {
    return this.request('/user/notification-preferences/onboarding-consent', { method: 'POST', body: JSON.stringify({ timeZone }) }, true);
  }

  async updateNotificationPreferences(preferences: NotificationPreferencesPatch): Promise<ApiResponse<{ preferences: NotificationPreferences }>> {
    return this.request('/user/notification-preferences', { method: 'PATCH', body: JSON.stringify(preferences) }, true);
  }

  async getMe(): Promise<ApiResponse<{ user: User }>> {
    return this.request('/auth/me', { method: 'GET' }, true);
  }

  async updateProfile(data: {
    name?: string;
    username?: string;
    preferredLanguage?: string;
    studyLanguage?: string | null;
  }): Promise<ApiResponse<{ user: User }>> {
    return this.request('/auth/profile', { method: 'PUT', body: JSON.stringify(data) }, true);
  }

  async updateUserLanguage(languageCode: string): Promise<ApiResponse<{ user: User }>> {
    return this.updateProfile({ preferredLanguage: languageCode });
  }

  async updateUserStudyLanguage(languageCode: string | null): Promise<ApiResponse<{ user: User }>> {
    return this.updateProfile({ studyLanguage: languageCode });
  }

  async updateNoteStudyLanguage(noteId: string, languageCode: string | null): Promise<ApiResponse<any>> {
    return this.request(`/notes/${noteId}`, {
      method: 'PATCH',
      body: JSON.stringify({ studyLanguage: languageCode }),
    }, true);
  }

  async uploadProfilePicture(file: {
    uri: string;
    name: string;
    type: string;
  }): Promise<ApiResponse<{ user: { id: string; profilePicture: string } }>> {
    const formData = new FormData();
    const ext = file.name?.split('.').pop()?.toLowerCase();
    const mimeMap: Record<string, string> = {
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      png: 'image/png',
      webp: 'image/webp',
      heic: 'image/heic',
    };
    const safeMimeType = mimeMap[ext || ''] || 'image/jpeg';
    formData.append('file', { uri: file.uri, name: file.name, type: safeMimeType } as any);
    return this.request('/auth/profile/picture', { method: 'POST', body: formData }, true, 30000);
  }

  async completeSignup(data: CompleteSignupData): Promise<ApiResponse<{ user: User }>> {
    return this.request('/auth/complete-signup', {
      method: 'POST',
      body: JSON.stringify(data),
    }, true);
  }

  /** Marks first-run steps as done on the account (the server only accepts `false`). */
  async updateOnboarding(done: Partial<OnboardingState>): Promise<ApiResponse<{ onboarding: OnboardingState }>> {
    return this.request('/auth/onboarding', { method: 'PUT', body: JSON.stringify(done) }, true);
  }

  async skipSignup(): Promise<ApiResponse<{ user: User }>> {
    return this.request('/auth/skip-signup', { method: 'POST' }, true);
  }

  async checkUsernameAvailability(
    username: string
  ): Promise<ApiResponse<{ available: boolean; username: string }>> {
    return this.request('/auth/check-username', {
      method: 'POST',
      body: JSON.stringify({ username }),
    });
  }

  async deleteAccount(): Promise<ApiResponse<{ deleted: boolean }>> {
    return this.request('/auth/account', { method: 'DELETE' }, true);
  }

  // --- File Upload Endpoints ---

 async uploadImageWithOCR(file: {
    uri: string;
    name: string;
    type: string;
  }): Promise<ApiResponse<{
    fileId: string;
    fileKey: string;
    fileName: string;
    originalName: string;
    size: number;
    fileType: string;
    mimeType: string;
    ocrResult: { text: string; confidence: number; error?: string };
  }>> {
    const formData = new FormData();

    // 📸 The Android MIME Type Fix
    const extension = file.name?.split('.').pop()?.toLowerCase();
    const imageMimeTypes: Record<string, string> = {
      'jpg': 'image/jpeg',
      'jpeg': 'image/jpeg',
      'png': 'image/png',
      'webp': 'image/webp',
      'heic': 'image/heic',
    };
    
    // Check our dictionary based on the extension. If it's unknown, fallback to a safe image/jpeg.
    const safeMimeType = imageMimeTypes[extension || ''] || 'image/jpeg';

    formData.append('file', { 
      uri: file.uri, 
      name: file.name, 
      type: safeMimeType // 🛡️ Replaced the raw file.type with our safe type!
    } as any);

    return this.request('/upload/image-ocr', { method: 'POST', body: formData }, true, 60000);
  }

  
  async uploadPDFWithExtraction(formData: FormData): Promise<ApiResponse<{
    fileId: string;
    fileKey: string;
    fileName: string;
    originalName: string;
    size: number;
    fileType: string;
    mimeType: string;
    status: 'processing' | 'completed' | 'failed';
  }>> {
    return this.request('/upload/pdf-extract', { method: 'POST', body: formData }, true, 120000);
  }

  async getPDFExtractionStatus(fileId: string): Promise<ApiResponse<{ status: 'processing' | 'completed' | 'failed'; error?: string; ocrPagesCompleted?: number; ocrPagesTotal?: number }>> {
    return this.request(`/upload/pdf/${encodeURIComponent(fileId)}/status`, {}, true);
  }

  async getUploadedFileUrl(fileId: string): Promise<ApiResponse<{ url: string }>> {
    return this.request(`/upload/${encodeURIComponent(fileId)}/url`, {}, true);
  }

  async waitForPDFExtraction(fileId: string, onProgress?: (completed: number, total: number) => void): Promise<void> {
    for (let attempt = 0; attempt < 900; attempt++) {
      const result = await this.getPDFExtractionStatus(fileId);
      if (!result.success || !result.data) throw new Error(result.message || 'Could not check document processing.');
      if (result.data.ocrPagesTotal && typeof result.data.ocrPagesCompleted === 'number') onProgress?.(result.data.ocrPagesCompleted, result.data.ocrPagesTotal);
      if (result.data.status === 'completed') return;
      if (result.data.status === 'failed') throw new Error(result.data.error || 'Could not extract text from this document.');
      await new Promise(resolve => setTimeout(resolve, 2000));
    }
    throw new Error('Document processing is taking too long. Please try again.');
  }

  async uploadAudioWithTranscription(file: {
    uri: string;
    name: string;
    type: string;
  }): Promise<ApiResponse<{
    fileId: string;
    fileKey: string;
    fileName: string;
    originalName: string;
    size: number;
    fileType: string;
    mimeType: string;
    transcription: { text: string; language?: string; duration?: number; error?: string };
  }>> {
    const formData = new FormData();
    formData.append('file', { uri: file.uri, name: file.name, type: file.type } as any);
    return this.request('/upload/audio-transcribe', { method: 'POST', body: formData }, true, 60000);
  }

  // --- Notes Endpoints ---

  async createNote(
    data: { content: string; sourceType: string; title?: string; metadata?: any; folderId?: string } | FormData
  ): Promise<ApiResponse<any>> {
    const isFormData = data instanceof FormData;
    const timeout = isFormData ? 600000 : 30000;
    return this.request('/notes/generate', {
      method: 'POST',
      body: isFormData ? (data as any) : JSON.stringify(data),
    }, true, timeout);
  }

  async getNotes(params?: {
    page?: number;
    limit?: number;
    folderId?: string;
    sourceType?: string;
    status?: string;
  }): Promise<ApiResponse<{
    notes: any[];
    pagination: { page: number; limit: number; total: number; pages: number };
  }>> {
    const queryParams = new URLSearchParams();
    if (params?.page) queryParams.append('page', params.page.toString());
    if (params?.limit) queryParams.append('limit', params.limit.toString());
    if (params?.folderId) queryParams.append('folderId', params.folderId);
    if (params?.sourceType) queryParams.append('sourceType', params.sourceType);
    if (params?.status) queryParams.append('status', params.status);

    const query = queryParams.toString();
    return this.request(query ? `/notes?${query}` : '/notes', { method: 'GET' }, true);
  }

  async getNoteById(noteId: string): Promise<ApiResponse<any>> {
    return this.request(`/notes/${noteId}`, { method: 'GET' }, true);
  }

  async updateNote(
    noteId: string,
    data: { title?: string; content?: string; summary?: string; folderId?: string }
  ): Promise<ApiResponse<any>> {
    return this.request(`/notes/${noteId}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    }, true);
  }

  async deleteNote(noteId: string): Promise<ApiResponse<any>> {
    return this.request(`/notes/${noteId}`, { method: 'DELETE' }, true);
  }

  async searchNotes(query: string, limit?: number): Promise<ApiResponse<any>> {
    const params = new URLSearchParams({ q: query });
    if (limit) params.append('limit', limit.toString());
    return this.request(`/notes/search?${params.toString()}`, { method: 'GET' }, true);
  }

  async shareNote(noteId: string): Promise<ApiResponse<{ isShared: boolean; shareableLink?: string; url?: string }>> {
    return this.request(`/notes/${noteId}/share`, { method: 'POST' }, true);
  }

  async getSharedNote(shareableLink: string): Promise<ApiResponse<any>> {
    return this.request(`/notes/shared/${shareableLink}`, { method: 'GET' }, false);
  }

  async saveSharedNote(shareableLink: string): Promise<ApiResponse<any>> {
    return this.request(`/notes/shared/${shareableLink}/save`, { method: 'POST' }, true);
  }

  async exportNote(
    noteId: string,
    exportType: string,
    format: string,
    targetLanguage?: string
  ): Promise<ApiResponse<{ title: string; textContent: string; htmlContent: string; filename: string }>> {
    return this.request(`/notes/${noteId}/export`, {
      method: 'POST',
      body: JSON.stringify({ exportType, format, ...(targetLanguage ? { targetLanguage } : {}) }),
    }, true);
  }

  async translateNote(
    noteId: string,
    targetLanguage: string,
    sourceLanguage?: string
  ): Promise<ApiResponse<any>> {
    return this.request(`/notes/${noteId}/translate`, {
      method: 'PUT',
      body: JSON.stringify({ targetLanguage, sourceLanguage }),
    }, true, 60000);
  }

  async retranscribeNote(noteId: string): Promise<ApiResponse<any>> {
    return this.request(`/notes/${noteId}/retranscribe`, { method: 'PUT' }, true, 120000);
  }

  async moveNoteToFolder(noteId: string, folderId: string | null): Promise<ApiResponse<any>> {
    return this.request(`/notes/${noteId}/move`, {
      method: 'POST',
      body: JSON.stringify({ folderId }),
    }, true);
  }

  // --- Device Token / Push Notification Endpoints ---

  async registerDeviceToken(
    token: string,
    platform: 'ios' | 'android' | 'web',
    deviceName?: string
  ): Promise<ApiResponse<any>> {
    return this.request('/user/device-tokens', {
      method: 'POST',
      body: JSON.stringify({ token, platform, deviceName }),
    }, true);
  }

  async unregisterDeviceToken(token: string): Promise<ApiResponse<any>> {
    return this.request(`/user/device-tokens/${encodeURIComponent(token)}`, { method: 'DELETE' }, true);
  }

  // --- Folder Endpoints ---

  async getFolders(params?: { folderType?: 'note' | 'chat' }): Promise<ApiResponse<any>> {
    const query = params?.folderType ? `?folderType=${params.folderType}` : '';
    return this.request(`/folders${query}`, { method: 'GET' }, true);
  }

  async createFolder(data: { name: string; color?: string; folderType?: 'note' | 'chat' }): Promise<ApiResponse<any>> {
    return this.request('/folders', { method: 'POST', body: JSON.stringify(data) }, true);
  }

  async updateFolder(
    folderId: string,
    data: { name?: string; color?: string }
  ): Promise<ApiResponse<any>> {
    return this.request(`/folders/${folderId}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    }, true);
  }

  async deleteFolder(folderId: string): Promise<ApiResponse<any>> {
    return this.request(`/folders/${folderId}`, { method: 'DELETE' }, true);
  }

  // --- Quiz Endpoints ---

  async generateQuiz(
    noteId: string,
    questionCount: number = 10,
    difficulty: string = 'medium',
    questionTypes: string[] = ['multiple-choice'],
    quizType: string = 'standard',
    targetLanguage?: string
  ): Promise<ApiResponse<any>> {
    return this.request('/quizzes/generate', {
      method: 'POST',
      body: JSON.stringify({ noteId, questionCount, difficulty, questionTypes, quizType, targetLanguage }),
    }, true, 90000);
  }

  async generateQuizFromText(
    content: string,
    title: string = 'Quiz',
    questionCount: number = 10,
    difficulty: string = 'medium',
    questionTypes: string[] = ['multiple-choice'],
    targetLanguage?: string,
    chatSessionId?: string
  ): Promise<ApiResponse<any>> {
    return this.request('/quizzes/generate-from-text', {
      method: 'POST',
      body: JSON.stringify({ content, title, questionCount, difficulty, questionTypes, targetLanguage, chatSessionId }),
    }, true, 90000);
  }

  async getQuizzes(page: number = 1, limit: number = 20): Promise<ApiResponse<any>> {
    return this.request(`/quizzes?page=${page}&limit=${limit}`, { method: 'GET' }, true);
  }

  /** One row per source note/chat (aggregated last/best score + attempt count) instead of
   *  one row per generated quiz — powers the top-level Quiz History list. */
  async getQuizGroups(): Promise<ApiResponse<any>> {
    return this.request('/quizzes/groups', { method: 'GET' }, true);
  }

  /** Every quiz attempt generated under a single note or chat session. */
  async getQuizGroupDetail(params: { noteId?: string; chatSessionId?: string }): Promise<ApiResponse<any>> {
    const query = params.noteId
      ? `noteId=${params.noteId}`
      : `chatSessionId=${params.chatSessionId}`;
    return this.request(`/quizzes/group?${query}`, { method: 'GET' }, true);
  }

  async getQuizzesByNote(noteId: string): Promise<ApiResponse<any>> {
    return this.request(`/quizzes/note/${noteId}`, { method: 'GET' }, true);
  }

  async getQuizById(quizId: string): Promise<ApiResponse<any>> {
    return this.request(`/quizzes/${quizId}`, { method: 'GET' }, true);
  }

  async submitQuiz(quizId: string, answers: any[]): Promise<ApiResponse<any>> {
    return this.request(`/quizzes/${quizId}/submit`, {
      method: 'POST',
      body: JSON.stringify({ answers }),
    }, true);
  }

  async deleteQuiz(quizId: string): Promise<ApiResponse<any>> {
    return this.request(`/quizzes/${quizId}`, { method: 'DELETE' }, true);
  }

  // Quiz Export Methods
  async exportQuizQuestions(quizId: string, format: 'pdf' | 'txt' = 'pdf'): Promise<any> {
    const response = await this.request<{ content: string; encoding: string; mimeType: string; filename: string }>(
      `/quizzes/${quizId}/export/questions?format=${format}`,
      { method: 'GET' },
      true
    );
    return response.data;
  }

  async exportQuizAnswers(quizId: string, format: 'pdf' | 'txt' = 'pdf'): Promise<any> {
    const response = await this.request<{ content: string; encoding: string; mimeType: string; filename: string }>(
      `/quizzes/${quizId}/export/answers?format=${format}`,
      { method: 'GET' },
      true
    );
    return response.data;
  }

  // --- Flashcard Endpoints ---

  async generateFlashcards(
    noteId: string,
    cardCount: number = 20,
    difficulty: string = 'medium',
    focusTopics: string[] = [],
    targetLanguage?: string
  ): Promise<ApiResponse<any>> {
    return this.request('/flashcards/generate', {
      method: 'POST',
      body: JSON.stringify({ noteId, cardCount, difficulty, focusTopics, targetLanguage }),
    }, true, 90000);
  }

  async generateFlashcardsFromText(
    content: string,
    title: string = 'Flashcards',
    cardCount: number = 20,
    difficulty: string = 'medium',
    focusTopics: string[] = [],
    targetLanguage?: string,
    chatSessionId?: string
  ): Promise<ApiResponse<any>> {
    return this.request('/flashcards/generate-from-text', {
      method: 'POST',
      body: JSON.stringify({ content, title, cardCount, difficulty, focusTopics, targetLanguage, chatSessionId }),
    }, true, 90000);
  }

  async getFlashcardSets(noteId?: string): Promise<ApiResponse<any>> {
    const query = noteId ? `?noteId=${noteId}` : '';
    return this.request(`/flashcards${query}`, { method: 'GET' }, true);
  }

  /** Flashcard sets generated from the same note/chat as a quiz — powers the
   *  "Flashcard history" tab on QuizGroupDetailScreen. */
  async getFlashcardSetsBySource(params: { noteId?: string; chatSessionId?: string }): Promise<ApiResponse<any>> {
    const query = params.noteId
      ? `noteId=${params.noteId}`
      : `chatSessionId=${params.chatSessionId}`;
    return this.request(`/flashcards?${query}`, { method: 'GET' }, true);
  }

  /** One row per source note/chat (aggregated progress + set count) instead of one row per
   *  generated set — powers the top-level Flashcard History list. */
  async getFlashcardGroups(): Promise<ApiResponse<any>> {
    return this.request('/flashcards/groups', { method: 'GET' }, true);
  }

  /** Every flashcard set generated under a single note or chat session. */
  async getFlashcardGroupDetail(params: { noteId?: string; chatSessionId?: string }): Promise<ApiResponse<any>> {
    const query = params.noteId
      ? `noteId=${params.noteId}`
      : `chatSessionId=${params.chatSessionId}`;
    return this.request(`/flashcards/group?${query}`, { method: 'GET' }, true);
  }

  /**
   * Get flashcard sets for a specific note
   * GET /api/v1/flashcards?noteId={noteId}
   */
  async getFlashcardsByNote(noteId: string): Promise<ApiResponse<any[]>> {
    return this.request(`/flashcards?noteId=${noteId}`, { method: 'GET' }, true);
  }

  async getFlashcardSet(setId: string): Promise<ApiResponse<any>> {
    return this.request(`/flashcards/${setId}`, { method: 'GET' }, true);
  }

  async updateFlashcard(
    setId: string,
    cardId: string,
    updates: { front?: string; back?: string; color?: string; mastered?: boolean }
  ): Promise<ApiResponse<any>> {
    return this.request(`/flashcards/${setId}/cards/${cardId}`, {
      method: 'PUT',
      body: JSON.stringify(updates),
    }, true);
  }

  async reviewFlashcard(
    setId: string,
    cardId: string,
    mastered: boolean
  ): Promise<ApiResponse<any>> {
    return this.request(`/flashcards/${setId}/cards/${cardId}/review`, {
      method: 'POST',
      body: JSON.stringify({ mastered }),
    }, true);
  }

  async getFlashcardStatistics(setId: string): Promise<ApiResponse<any>> {
    return this.request(`/flashcards/${setId}/statistics`, { method: 'GET' }, true);
  }

  async deleteFlashcardSet(setId: string): Promise<ApiResponse<any>> {
    return this.request(`/flashcards/${setId}`, { method: 'DELETE' }, true);
  }

  // Flashcard Export Methods
  async exportFlashcardQuestions(setId: string, format: 'pdf' | 'txt' = 'pdf'): Promise<any> {
    const response = await this.request<{ content: string; encoding: string; mimeType: string; filename: string }>(
      `/flashcards/${setId}/export/questions?format=${format}`,
      { method: 'GET' },
      true
    );
    return response.data;
  }

  async exportFlashcardAnswers(setId: string, format: 'pdf' | 'txt' = 'pdf'): Promise<any> {
    const response = await this.request<{ content: string; encoding: string; mimeType: string; filename: string }>(
      `/flashcards/${setId}/export/answers?format=${format}`,
      { method: 'GET' },
      true
    );
    return response.data;
  }

  // --- YouTube Endpoints ---

  async getYouTubeVideoInfo(youtubeUrl: string): Promise<ApiResponse<{
    videoId: string;
    title: string;
    description: string;
    thumbnail: string;
    duration: string;
    durationSeconds: number;
    channelTitle: string;
    viewCount?: string;
    publishedAt?: string;
  }>> {
    return this.request('/youtube/info', {
      method: 'POST',
      body: JSON.stringify({ youtubeUrl }),
    }, false, 90000);
  }

  async getYouTubeTranscript(youtubeUrl: string): Promise<ApiResponse<{
    videoId: string;
    transcript: string;
    duration: number;
    segments?: Array<{ text: string; start: number; duration: number }>;
  }>> {
    return this.request('/youtube/transcript', {
      method: 'POST',
      body: JSON.stringify({ youtubeUrl }),
    }, false, 90000);
  }

  async checkYouTubeTranscript(youtubeUrl: string): Promise<ApiResponse<{ hasTranscript: boolean }>> {
    return this.request('/youtube/check-transcript', {
      method: 'POST',
      body: JSON.stringify({ youtubeUrl }),
    }, false, 45000);
  }

  async generateNoteFromYouTube(youtubeUrl: string): Promise<ApiResponse<{
    noteId: string;
    title?: string;
    summary?: string;
    content?: string;
    createdAt?: string;
    metadata?: any;
    processingStatus: string;
  }>> {
    return this.request('/youtube/generate-note', {
      method: 'POST',
      body: JSON.stringify({ youtubeUrl }),
    }, true, 120000);
  }

  async getYouTubeNoteStatus(noteId: string): Promise<ApiResponse<{
    noteId: string;
    title: string;
    summary: string;
    content: string;
    processingStatus: string;
    processingProgress: number;
    error?: string;
  }>> {
    return this.request(`/youtube/note-status/${noteId}`, { method: 'GET' }, true);
  }

  async getFullYouTubeData(youtubeUrl: string): Promise<ApiResponse<{
    info: {
      videoId: string;
      title: string;
      description: string;
      thumbnail: string;
      duration: string;
      durationHuman: string;
      channelTitle: string;
    } | null;
    transcript: { videoId: string; transcript: string; duration: number };
  }>> {
    return this.request('/youtube/full-data', {
      method: 'POST',
      body: JSON.stringify({ youtubeUrl }),
    }, false, 120000);
  }

  // --- Chat Endpoints ---

  async createChatSessionFromNote(noteId: string, folderId?: string): Promise<ApiResponse<any>> {
    return this.request('/chat/create-from-note', {
      method: 'POST',
      body: JSON.stringify({ noteId, folderId }),
    }, true);
  }

  async createChatSessionFromDocument(fileId: string, folderId?: string): Promise<ApiResponse<any>> {
    return this.request('/chat/create-from-document', {
      method: 'POST',
      body: JSON.stringify({ fileId, folderId }),
    }, true);
  }

  /** Standalone "ask anything" medical Q&A session — no note or document required. */
  async createMedicalChatSession(): Promise<ApiResponse<any>> {
    return this.request('/chat/medical', {
      method: 'POST',
      body: JSON.stringify({}),
    }, true);
  }

  /** Attach an additional note or file to an existing chat session (mid-conversation "+"). */
  async attachSourceToSession(sessionId: string, source: { noteId?: string; fileId?: string }): Promise<ApiResponse<any>> {
    return this.request(`/chat/${sessionId}/attach`, {
      method: 'POST',
      body: JSON.stringify(source),
    }, true);
  }

  async getChatSessions(params?: {
    page?: number;
    limit?: number;
    folderId?: string;
  }): Promise<ApiResponse<{
    sessions: any[];
    pagination: { page: number; limit: number; total: number; pages: number };
  }>> {
    const queryParams = new URLSearchParams();
    if (params?.page) queryParams.append('page', params.page.toString());
    if (params?.limit) queryParams.append('limit', params.limit.toString());
    if (params?.folderId) queryParams.append('folderId', params.folderId);

    const query = queryParams.toString();
    return this.request(query ? `/chat?${query}` : '/chat', { method: 'GET' }, true);
  }

  async getChatSession(sessionId: string): Promise<ApiResponse<any>> {
    return this.request(`/chat/${sessionId}`, { method: 'GET' }, true);
  }

  /** Builds a URL for a previously-uploaded file's raw bytes (e.g. a chat message's attached
   *  image), served through the API itself rather than a MinIO URL — MinIO's own port isn't
   *  guaranteed reachable from the device (firewall/Docker networking), whereas this app already
   *  depends on the API's port being reachable to work at all. Auth is passed as a query param
   *  (the `authenticate` middleware supports this) since <Image> can't easily attach a custom
   *  Authorization header per-platform. */
  async getFileContentUrl(fileId: string): Promise<string> {
    const token = await this.getAuthToken();
    return `${this.baseUrl}/upload/${fileId}/content${token ? `?token=${encodeURIComponent(token)}` : ''}`;
  }

  /**
   * Streams a chat message reply over Server-Sent Events. Replaces the old sendChatMessage +
   * job-polling flow now that POST /chat/:sessionId/message itself streams the response instead
   * of returning a jobId. react-native-sse's EventSource supports POST + a body directly, so no
   * separate "start" request is needed. pollingInterval/timeoutBeforeConnection are both 0: this
   * is a one-shot request/response stream, not a live feed, so the library's own auto-reconnect
   * (which would otherwise silently re-POST the same message ~5s after the stream completes)
   * must stay disabled.
   *
   * Returns a `close` function — call it to cancel the in-flight generation (e.g. "Stop
   * Generating", or on screen leave); the backend detects the dropped connection and aborts
   * the LLM call server-side.
   */
  streamChatMessage(
    sessionId: string,
    message: string,
    options: {
      deepResearch?: boolean;
      mode?: 'medical_live';
      filters?: MedicalChatFilters;
      excludeImageUrls?: string[];
      attachmentFileId?: string;
      documentOnly?: boolean;
    },
    callbacks: {
      onMetadata: (metadata: ChatStreamMetadataPayload) => void;
      onChunk: (text: string) => void;
      onDone: (data: ChatStreamDonePayload) => void;
      onExtras?: (data: ChatStreamExtrasPayload) => void;
      onError: (message: string, quotaExceeded?: boolean) => void;
    }
  ): () => void {
    let es: InstanceType<typeof EventSource> | null = null;
    let closed = false;

    const close = () => {
      closed = true;
      es?.close();
    };

    (async () => {
      const token = await this.getFreshAuthToken();
      if (closed) return;

      es = new EventSource(`${this.baseUrl}/chat/${sessionId}/message`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          message,
          deepResearch: options.deepResearch,
          mode: options.mode,
          filters: options.filters,
          excludeImageUrls: options.excludeImageUrls,
          attachmentFileId: options.attachmentFileId,
          documentOnly: options.documentOnly,
        }),
        pollingInterval: 0,
        timeoutBeforeConnection: 0,
      });

      es.addEventListener('metadata', (event: any) => {
        if (closed || !event.data) return;
        try {
          callbacks.onMetadata(JSON.parse(event.data));
        } catch {
          // ignore malformed frame
        }
      });

      es.addEventListener('chunk', (event: any) => {
        if (closed || !event.data) return;
        try {
          const { text } = JSON.parse(event.data);
          if (text) callbacks.onChunk(text);
        } catch {
          // ignore malformed frame
        }
      });

      es.addEventListener('done', (event: any) => {
        if (closed) return;
        let keepOpenForExtras = false;
        try {
          const payload: ChatStreamDonePayload = event.data
            ? JSON.parse(event.data)
            : { messageCount: 0, followUpQuestions: [], status: 'completed' };
          keepOpenForExtras = payload.extrasPending === true;
          callbacks.onDone(payload);
        } catch {
          callbacks.onDone({ messageCount: 0, followUpQuestions: [], status: 'completed' });
        } finally {
          // The answer is complete. Stay connected only while the server still has the title and
          // follow-up chips to send (with a cap, so a stalled call can't hold the connection open);
          // closing here, as before, is what stops the library from reconnecting and re-posting.
          if (keepOpenForExtras) {
            setTimeout(close, 25000);
          } else {
            close();
          }
        }
      });

      es.addEventListener('extras' as any, (event: any) => {
        if (closed) return;
        try {
          if (event.data) callbacks.onExtras?.(JSON.parse(event.data));
        } catch {
          // ignore malformed frame
        } finally {
          close();
        }
      });

      // react-native-sse reuses its built-in 'error' event both for our server-sent
      // `event: error` frames (which carry `.data`, a JSON string) and for real connection-level
      // failures (network drop, non-2xx status, timeout — which carry `.message`, no `.data`).
      // A pre-stream rejection (e.g. quota exceeded) is the latter case: the server responds
      // with a plain 402 JSON body before ever setting SSE headers, so it arrives here as raw
      // JSON text in `.message`, not as a proper `data:` frame.
      es.addEventListener('error', (event: any) => {
        if (closed) return;
        let errorMessage = i18n.t('services.api.connectionErrorPleaseTryAgain');
        let quotaExceeded = false;
        if (event?.data) {
          try {
            errorMessage = localizeServerMessage(JSON.parse(event.data).message) || errorMessage;
          } catch {
            // keep default
          }
        } else if (event?.message) {
          try {
            const parsed = JSON.parse(event.message);
            errorMessage = localizeServerMessage(parsed.message) || errorMessage;
            quotaExceeded = parsed.quotaExceeded === true;
          } catch {
            errorMessage = event.message;
          }
        }
        callbacks.onError(errorMessage, quotaExceeded);
        close();
      });
    })();

    return close;
  }

  async getJobStatus(jobId: string): Promise<ApiResponse<{
    jobId: string;
    status: 'pending' | 'active' | 'completed' | 'failed';
    result: any;
    error: string | null;
    userMessage?: string | null;
  }>> {
    return this.request(`/jobs/${jobId}`, { method: 'GET' }, true);
  }

  listenToJobStream(
    jobId: string,
    onUpdate: (data: { jobId: string; status: 'completed' | 'failed'; result: any; error: string | null; userMessage?: string | null }) => void,
    onError: (error: any) => void,
    timeoutMs?: number
  ): () => void {
    let es: InstanceType<typeof EventSource> | null = null;
    let closed = false;
    let timeoutId: ReturnType<typeof setTimeout> | null = null;

    const close = () => {
      closed = true;
      if (timeoutId) clearTimeout(timeoutId);
      es?.close();
    };

    (async () => {
      const token = await this.getFreshAuthToken();
      if (closed) return;

      const url = token
        ? `${this.baseUrl}/jobs/${jobId}/stream?token=${encodeURIComponent(token)}`
        : `${this.baseUrl}/jobs/${jobId}/stream`;
      es = new EventSource(url, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });

      if (timeoutMs) {
        timeoutId = setTimeout(() => {
          if (!closed) {
            onError(new Error('Stream timed out'));
            close();
          }
        }, timeoutMs);
      }

      es.addEventListener('message', (event: any) => {
        try {
          const data = JSON.parse(event.data);
          if (data.status === 'completed' || data.status === 'failed') {
            onUpdate(data);
            close();
          }
        } catch {
          // ignore malformed frames
        }
      });

      es.addEventListener('error', (event: any) => {
        if (!closed) {
          onError(event);
          close();
        }
      });
    })();

    return close;
  }

  async moveChatToFolder(sessionId: string, folderId: string | null): Promise<ApiResponse<any>> {
    return this.request(`/chat/${sessionId}/move-to-folder`, {
      method: 'PUT',
      body: JSON.stringify({ folderId }),
    }, true);
  }

  async getChatStatistics(sessionId: string): Promise<ApiResponse<{
    totalMessages: number;
    userMessages: number;
    assistantMessages: number;
    embeddingStatus: string;
    chunksCount: number;
    createdAt: string;
    lastActivity: string;
  }>> {
    return this.request(`/chat/${sessionId}/statistics`, { method: 'GET' }, true);
  }

  async updateChatSession(sessionId: string, data: { title: string }): Promise<ApiResponse<any>> {
    return this.request(`/chat/${sessionId}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    }, true);
  }

  async deleteChatSession(sessionId: string): Promise<ApiResponse<any>> {
    return this.request(`/chat/${sessionId}`, { method: 'DELETE' }, true);
  }

  async togglePinChatSession(sessionId: string): Promise<ApiResponse<any>> {
    return this.request(`/chat/${sessionId}/pin`, { method: 'PUT' }, true);
  }

  async submitFeedback(payload: {
    noteId?: string;
    isPositive: boolean;
    comment?: string;
  }): Promise<ApiResponse<null>> {
    return this.request('/internal-feedback', {
      method: 'POST',
      body: JSON.stringify(payload),
    }, true);
  }

  // --- Referral Endpoints ---

  async validateReferralCode(code: string): Promise<ApiResponse<{ valid: boolean; type?: 'partner' | 'user' }>> {
    return this.request('/referrals/validate', {
      method: 'POST',
      body: JSON.stringify({ code }),
    });
  }

  async applyReferralCode(code: string): Promise<ApiResponse<{ success: boolean }>> {
    return this.request('/referrals/apply', {
      method: 'POST',
      body: JSON.stringify({ code }),
    }, true);
  }

  async getReferredFriends(page: number = 1, limit: number = 20): Promise<ApiResponse<any>> {
    return this.request(`/referrals/friends?page=${page}&limit=${limit}`, { method: 'GET' }, true);
  }

  // --- Quiz & Flashcard Export Endpoints ---

  async getQuizExport(
    quizId: string,
    type: 'questions' | 'answers',
    format: 'pdf' | 'docx'
  ): Promise<ArrayBuffer> {
    const token = await this.getAuthToken();
    const url = `${this.baseUrl}/quizzes/${quizId}/export/${type}?format=${format}`;

    const response = await fetch(url, {
      method: 'GET',
      headers: {
        ...(token && { Authorization: `Bearer ${token}` }),
      },
    });

    if (!response.ok) {
      throw new Error(`Failed to export quiz: ${response.statusText}`);
    }

    return response.arrayBuffer();
  }

  async getFlashcardExport(
    setId: string,
    type: 'questions' | 'answers',
    format: 'pdf' | 'docx'
  ): Promise<ArrayBuffer> {
    const token = await this.getAuthToken();
    const url = `${this.baseUrl}/flashcards/${setId}/export/${type}?format=${format}`;

    const response = await fetch(url, {
      method: 'GET',
      headers: {
        ...(token && { Authorization: `Bearer ${token}` }),
      },
    });

    if (!response.ok) {
      throw new Error(`Failed to export flashcard: ${response.statusText}`);
    }

    return response.arrayBuffer();
  }

  // --- Flashcard Sync Endpoints ---

  async getFlashcards(): Promise<ApiResponse<any>> {
    return this.request('/flashcards', { method: 'GET' }, true);
  }

  async createFlashcard(data: {
    title: string;
    cards: any[];
    totalCards: number;
    noteId?: string;
  }): Promise<ApiResponse<any>> {
    return this.request('/flashcards', {
      method: 'POST',
      body: JSON.stringify(data),
    }, true);
  }
}

export const api = new ApiClient();
export default api;
