import { create } from 'zustand';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Sentry from '@sentry/react-native';
import { api, OnboardingState } from '../services/api';
import { saveTokens, clearTokens, getAccessToken } from '../services/tokenStorage';
import notificationService from '../services/notificationService';
import { queryClient } from '../lib/queryClient';
import { useSignupStore } from './signupStore';
import i18n from '../i18n';

/** Wipe the in-memory query cache. Called on every login so the new user starts fresh. */
function clearQueryCache() {
  queryClient.clear();
}

export interface ReviewStatus {
  lastPromptedDate?: string;
  promptsThisYear: number;
  hasOptedOut: boolean;
}

export interface FreeUsageFeature {
  count: number;
}

export interface FreeUsage {
  notes?: FreeUsageFeature;
  quizzes?: FreeUsageFeature;
  flashcards?: FreeUsageFeature;
  chats?: FreeUsageFeature;
  medicalChats?: FreeUsageFeature;
}

export interface User {
  id?: string;
  email: string;
  name?: string;
  username?: string;
  profilePicture?: string;
  isPro?: boolean;
  subscription?: 'FREE' | 'PRO';
  subscriptionPlan?: 'weekly' | 'monthly' | 'annual';
  authProvider?: 'local' | 'google' | 'apple' | 'phone';
  isEmailVerified?: boolean;
  hasCompletedSignup?: boolean;
  onboarding?: OnboardingState;
  goals?: string[];
  contentTypes?: string[];
  reviewStyle?: string;
  preferredLanguage?: string;
  studyLanguage?: string | null;
  notesCount?: number;
  freeUsage?: FreeUsage;
  bonusCredits?: Partial<Record<keyof FreeUsage, number>>;
  reviewStatus?: ReviewStatus;
  createdAt?: string;
  referral_code?: string;
  my_referral_code?: string;
  referral_count?: number;
}

interface AuthState {
  isAuthenticated: boolean;
  user: User | null;
  hasCompletedOnboarding: boolean;
  isFirstTimeUser: boolean;
  needsProfileSetup: boolean;
  isLoading: boolean;
  isInitialized: boolean;
  initializationError: boolean;
  // One-shot, in-memory signal set the moment a first-time user finishes onboarding —
  // lets MainTabNavigator land them on Chat instead of Home just this once, then gets
  // cleared. Never persisted, so a later cold start always resets it to false.

  // Auth actions
  sendOtp: (email: string) => Promise<{ error: Error | null }>;
  verifyOtp: (email: string, token: string) => Promise<{ error: Error | null }>;
  signInWithGoogle: (idToken: string, accessToken?: string) => Promise<{ error: Error | null }>;
  signInWithApple: (identityToken: string, firstName?: string, lastName?: string, email?: string) => Promise<{ error: Error | null }>;
  signOut: () => Promise<void>;

  // App-level actions
  updateUser: (userData: Partial<User>) => void;
  setAuthState: (u: any, tokens: { accessToken: string; refreshToken: string }, isNewUser: boolean, needsProfileSetup: boolean) => Promise<void>;
  setOnboardingComplete: () => void;
  /** Marks a first-run step done: immediately in the app, then on the account. */
  completeOnboardingStep: (step: keyof OnboardingState) => void;
  persistOnboardingFlag: () => void;
  setFirstTimeUser: (isFirstTime: boolean) => void;
  setNeedsProfileSetup: (needs: boolean) => void;
  completeSignup: (data: any) => Promise<void>;
  skipSignup: () => Promise<void>;

  // Lifecycle
  initialize: () => () => void;
}

/** Map API user to local User shape */
function mapUser(u: any): User {
  // Normalize subscription: DB may have null for legacy accounts — treat as FREE
  const subscription: User['subscription'] = u.subscription === 'PRO' ? 'PRO' : 'FREE';
  return {
    id: u.id,
    email: u.email,
    name: u.name,
    username: u.username,
    profilePicture: u.profilePicture,
    subscription,
    authProvider: u.authProvider,
    isEmailVerified: u.isEmailVerified,
    hasCompletedSignup: u.hasCompletedSignup ?? false,
    onboarding: u.onboarding,
    goals: u.goals,
    contentTypes: u.contentTypes,
    reviewStyle: u.reviewStyle,
    preferredLanguage: u.preferredLanguage,
    studyLanguage: u.studyLanguage,
    isPro: subscription === 'PRO',
    notesCount: u.notesCount ?? 0,
    freeUsage: u.freeUsage,
    bonusCredits: u.bonusCredits,
    reviewStatus: u.reviewStatus ?? { promptsThisYear: 0, hasOptedOut: false },
    createdAt: u.createdAt,
    referral_code: u.referral_code,
    my_referral_code: u.my_referral_code,
    referral_count: u.referral_count,
  };
}

async function restoreLocalOnboarding(u: any): Promise<any> {
  if (!u?.id || !u.onboarding) return u;
  const onboarding = { ...u.onboarding };
  for (const step of ['firstChatPending', 'walkthroughPending'] as const) {
    if (onboarding[step] && await AsyncStorage.getItem(`@clinicalfact:onboarding:${u.id}:${step}`).catch(() => null) === '1') {
      onboarding[step] = false;
      void api.updateOnboarding({ [step]: false }).catch(() => {});
    }
  }
  return { ...u, onboarding };
}

export const useAuthStore = create<AuthState>((set, get) => ({
  isAuthenticated: false,
  initializationError: false,
  user: null,
  hasCompletedOnboarding: false,
  isFirstTimeUser: true,
  needsProfileSetup: false,
  isLoading: false,
  isInitialized: false,

  // ─── Auth actions ──────────────────────────────────────────────────────────

  sendOtp: async (email) => {
    set({ isLoading: true });
    try {
      const response = await api.sendOtp(email);
      set({ isLoading: false });
      if (!response.success) {
        return { error: new Error(response.message || i18n.t('store.authStore.failedToSendOTP')) };
      }
      return { error: null };
    } catch (err: any) {
      set({ isLoading: false });
      return { error: new Error(err.message || i18n.t('store.authStore.failedToSendOTP')) };
    }
  },

  verifyOtp: async (email, token) => {
    set({ isLoading: true });
    try {
      const response = await api.verifyOtp(email, token);
      if (!response.success || !response.data?.tokens) {
        set({ isLoading: false });
        return { error: new Error(response.message || i18n.t('store.authStore.invalidOTP')) };
      }

      const { tokens, user: u, needsProfileSetup, isNewUser } = response.data;
      await clearQueryCache();
      await saveTokens(tokens.accessToken, tokens.refreshToken);

      const mapped = mapUser(await restoreLocalOnboarding(u));
      set({
        isAuthenticated: true,
        user: mapped,
        isFirstTimeUser: isNewUser ?? false,
        needsProfileSetup: needsProfileSetup ?? !u.hasCompletedSignup,
        isLoading: false,
        isInitialized: true,
      });
      Sentry.setUser({ id: mapped.id, email: mapped.email });

      return { error: null };
    } catch (err: any) {
      set({ isLoading: false });
      return { error: new Error(err.message || i18n.t('store.authStore.failedToVerifyOTP')) };
    }
  },

  signInWithGoogle: async (idToken, accessToken) => {
    set({ isLoading: true });
    try {
      const response = await api.googleAuth(idToken, accessToken);
      if (!response.success || !response.data?.tokens) {
        set({ isLoading: false });
        return { error: new Error(response.message || i18n.t('store.authStore.googleAuthenticationFailed')) };
      }

      const { tokens, user: u, needsProfileSetup, isNewUser } = response.data;
      await clearQueryCache();
      await saveTokens(tokens.accessToken, tokens.refreshToken);

      const mapped = mapUser(await restoreLocalOnboarding(u));
      set({
        isAuthenticated: true,
        user: mapped,
        isFirstTimeUser: isNewUser ?? false,
        needsProfileSetup: needsProfileSetup ?? !u.hasCompletedSignup,
        isLoading: false,
        isInitialized: true,
      });
      Sentry.setUser({ id: mapped.id, email: mapped.email });

      return { error: null };
    } catch (err: any) {
      set({ isLoading: false });
      return { error: new Error(err.message || i18n.t('store.authStore.googleAuthenticationFailed')) };
    }
  },

  signInWithApple: async (identityToken, firstName, lastName, email) => {
    set({ isLoading: true });
    try {
      const response = await api.appleAuth(identityToken, firstName, lastName, email);
      if (!response.success || !response.data?.tokens) {
        set({ isLoading: false });
        return { error: new Error(response.message || i18n.t('store.authStore.appleAuthenticationFailed')) };
      }

      const { tokens, user: u, needsProfileSetup, isNewUser } = response.data;
      await clearQueryCache();
      await saveTokens(tokens.accessToken, tokens.refreshToken);

      const mapped = mapUser(await restoreLocalOnboarding(u));
      set({
        isAuthenticated: true,
        user: mapped,
        isFirstTimeUser: isNewUser ?? false,
        needsProfileSetup: needsProfileSetup ?? !u.hasCompletedSignup,
        isLoading: false,
        isInitialized: true,
      });
      Sentry.setUser({ id: mapped.id, email: mapped.email });

      return { error: null };
    } catch (err: any) {
      set({ isLoading: false });
      return { error: new Error(err.message || i18n.t('store.authStore.appleAuthenticationFailed')) };
    }
  },

  signOut: async () => {
    // 0. Best-effort: stop this device from receiving push notifications for the account
    //    that's about to be signed out. Must happen before tokens are cleared below since
    //    unregistering requires an authenticated request.
    try {
      const userId = get().user?.id;
      const key = userId ? `@clinicalfact:push-token:${userId}` : null;
      const cached = key ? await AsyncStorage.getItem(key) : null;
      const current = await notificationService.getDevicePushToken();
      const tokens = Array.from(new Set([cached, current].filter((token): token is string => !!token)));
      let allRemoved = true;
      for (const token of tokens) {
        const result = await api.unregisterDeviceToken(token);
        if (!result.success) allRemoved = false;
      }
      if (key && allRemoved) await AsyncStorage.removeItem(key);
    } catch {
      // Non-fatal — the token will just go stale server-side until the next login re-registers it.
    }

    // 1. Abort any in-flight requests so they cannot write stale data back to
    //    the cache after we clear it.
    await queryClient.cancelQueries();

    // 2. Wipe the JS-memory cache immediately. With the cache empty the
    //    persister has nothing to serialize, closing the window where a
    //    throttled write could resurrect old data after we wipe the disk.
    queryClient.clear();

    // 3. Outlast the persister's 1-second throttle. The persister in App.tsx
    //    is configured with throttleTime: 1000. Any write that was already
    //    queued before step 2 will flush during this window — writing an empty
    //    cache — so no stale snapshot can land on disk after we wipe below.
    await new Promise<void>((r) => setTimeout(r, 1100));

    // 4. Scorched-earth disk wipe. We do NOT rely on currentUserId because
    //    it may be undefined (cold-start race) or point to only one of several
    //    orphaned keys. Delete every key that matches our cache prefix so no
    //    note data survives on the device regardless of session state.
    const allKeys = await AsyncStorage.getAllKeys();
    const cacheKeys = allKeys.filter((k) => k.startsWith('clinicalfact-query-cache-'));
    if (cacheKeys.length > 0) {
      await AsyncStorage.multiRemove(cacheKeys);
    }

    // 5. Clear auth tokens and reset Zustand state.
    await Promise.all([
      clearTokens(),
      AsyncStorage.removeItem('@clinicalfact:signup_complete'),
    ]);
    set({
      user: null,
      isAuthenticated: false,
      hasCompletedOnboarding: false,
      isFirstTimeUser: true,
      needsProfileSetup: false,
          isLoading: false,
    });
    Sentry.setUser(null);

    // 6. Wipe persisted wizard stores so a fresh user never sees stale form data.
    useSignupStore.getState().resetSignup();
  },

  // ─── App-level actions ────────────────────────────────────────────────────

  updateUser: (userData) => {
    const currentUser = get().user;
    if (!currentUser) return;
    set({ user: { ...currentUser, ...userData } });
  },

  setAuthState: async (u, tokens, isNewUser, needsProfileSetup) => {
    await clearQueryCache();
    await saveTokens(tokens.accessToken, tokens.refreshToken);
    const mapped = mapUser(await restoreLocalOnboarding(u));
    set({
      isAuthenticated: true,
      user: mapped,
      isFirstTimeUser: isNewUser,
      needsProfileSetup,
      isLoading: false,
      isInitialized: true,
    });
    Sentry.setUser({ id: mapped.id, email: mapped.email });
  },

  setOnboardingComplete: () => {
    const currentUser = get().user;
    set({
      hasCompletedOnboarding: true,
      isFirstTimeUser: false,
      needsProfileSetup: false,
      ...(currentUser && { user: { ...currentUser, hasCompletedSignup: true } }),
    });
    AsyncStorage.setItem('@clinicalfact:signup_complete', '1').catch(() => {});
  },

  completeOnboardingStep: (step) => {
    const current = get().user;
    if (current?.onboarding?.[step]) {
      set({ user: { ...current, onboarding: { ...current.onboarding, [step]: false } } });
    }
    // Keep an account-scoped local record if the server is temporarily unreachable.
    if (current?.id) AsyncStorage.setItem(`@clinicalfact:onboarding:${current.id}:${step}`, '1').catch(() => {});
    api.updateOnboarding({ [step]: false }).catch(() => {});
  },

  // Writes only the crash-protection AsyncStorage flag without touching in-memory
  // auth state. Used mid-onboarding so a hard-kill during the paywall doesn't
  // replay the whole signup flow, while preserving the navKey guard for the
  // DemoVideo → Paywall steps that still need to run.
  persistOnboardingFlag: () => {
    AsyncStorage.setItem('@clinicalfact:signup_complete', '1').catch(() => {});
  },

  setFirstTimeUser: (isFirstTime) => set({ isFirstTimeUser: isFirstTime }),

  setNeedsProfileSetup: (needs) => set({ needsProfileSetup: needs }),

  completeSignup: async (data) => {
    set({ isLoading: true });
    try {
      const response = await api.completeSignup(data);
      if (response.success && response.data?.user) {
        set({
          user: mapUser(response.data.user),
          needsProfileSetup: false,
          isLoading: false,
        });
        useSignupStore.getState().resetSignup();
      } else {
        throw new Error(response.message || i18n.t('store.authStore.failedToCompleteSignup'));
      }
    } catch (error) {
      set({ isLoading: false });
      throw error;
    }
  },

  skipSignup: async () => {
    set({ isLoading: true });
    try {
      const response = await api.skipSignup();
      if (response.success && response.data?.user) {
        set({
          user: mapUser(response.data.user),
          needsProfileSetup: false,
          isLoading: false,
        });
        useSignupStore.getState().resetSignup();
      } else {
        throw new Error(response.message || i18n.t('store.authStore.failedToSkipSignup'));
      }
    } catch (error) {
      set({ isLoading: false });
      throw error;
    }
  },

  // ─── Lifecycle ────────────────────────────────────────────────────────────

  initialize: () => {
    set({ initializationError: false, isInitialized: false });
    (async () => {
      try {
        const accessToken = await getAccessToken();

        if (!accessToken) {
          set({ isInitialized: true, isLoading: false });
          return;
        }

        // Try fetching user profile with current token
        const response = await api.getMe();

        if (response.success && response.data?.user) {
          const u = response.data.user;
          const restoredUser = await restoreLocalOnboarding(u);
          set({
            isAuthenticated: true,
            user: mapUser(restoredUser),
            needsProfileSetup: !u.hasCompletedSignup,
            hasCompletedOnboarding: !!u.hasCompletedSignup,
            isFirstTimeUser: false,
            isLoading: false,
            isInitialized: true,
          });
          Sentry.setUser({ id: u.id, email: u.email });
        } else if (response.status === 401) {
          // Only an explicit authentication rejection ends the saved session.
          await clearTokens();
          set({ isInitialized: true, isLoading: false });
        } else {
          set({ initializationError: true, isInitialized: true, isLoading: false });
        }
      } catch {
        set({ initializationError: true, isInitialized: true, isLoading: false });
      }
    })();

    // Return no-op unsubscribe (no listener to clean up)
    return () => {};
  },
}));
