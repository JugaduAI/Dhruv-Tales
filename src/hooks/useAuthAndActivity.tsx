import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react';
import type { User } from '@supabase/supabase-js';
import { createEmptyWallet } from '../../api/_lib/coinEngine';
import {
  SESSION_HEARTBEAT_INTERVAL_MS,
  USER_INACTIVE_TIMEOUT_MS,
} from '../../api/_lib/sessionPresenceCore';
import {
  isDeviceWarningImmuneTier,
  resolveUserRoleTier,
} from '../utils/roleHierarchy';
import { isSupabaseConfigured, supabase, pendingRecoveryUid, clearPendingRecovery } from '../lib/supabase';
import {
  DEFAULT_ECONOMY_SETTINGS,
  getRemainingDailyUnlocks,
  getTodayDateKey,
  resolveEffectiveEpisodePrice,
} from '../services/access/episodeAccess';
import {
  clearActiveSessionId,
  getActiveSessionId,
  registerAccountBannedHandler,
  registerSessionReplacedHandler,
} from '../services/api/apiClient';
import {
  clearLegacyDemoWalletStorage,
  fetchPublicEconomyConfig,
  fetchWalletBundle,
  purchaseStarPack,
  unlockEpisodeWithCoinsApi,
  type CoinRuntimeMode,
} from '../services/coins/coinService';
import {
  broadcastWalletInvalidation,
  isValidWalletInvalidationMessage,
  loadPendingPaymentRefs,
  reconcileWalletOrders,
  removePendingPaymentRef,
  UnlockFlightGuard,
  WALLET_BROADCAST_CHANNEL,
  WALLET_INVALIDATION_STORAGE_KEY,
  WALLET_LIFECYCLE_STALE_MS,
  WalletSyncCoordinator,
  type WalletRefreshReason,
} from '../services/coins/walletSync';
import {
  DEFAULT_COIN_PACKAGES,
  type CoinCheckoutReceipt,
} from '../services/payments/PaymentProvider';
import { CheckoutCancelled, checkoutGateway } from '../services/payments/checkoutGateway';
import { withCheckout, isCheckingOut } from '../services/payments/checkoutScope';
import { recordWalletRead } from '../services/diagnostics/perfDiagnostics';
import {
  checkAccountBanStatus,
  clearPendingBannedNotice,
  isOwnRecentSessionId,
  isSessionRegistrationInFlight,
  loadPendingBannedNotice,
  loadPendingSessionReplacedNotice,
  logoutDeviceSession,
  registerDeviceSession,
  savePendingBannedNotice,
  savePendingSessionReplacedNotice,
  sendSessionHeartbeat,
  UNBAN_BROADCAST_CHANNEL,
  UNBAN_STORAGE_KEY,
  type SessionReplacedNotice,
} from '../services/session/sessionService';
import {
  clearAllPrivateCaches,
  setActivePrivateCacheUser,
} from '../services/cache/appCache';
import { invalidatePlaybackUrlCache } from '../services/media';
import {
  buildProgressScopeId,
  createProgressSnapshotId,
  mergeHydratedHistoryWithPending,
  normalizeProgressSnapshot,
  PlaybackWriteTracker,
  readPendingProgressQueue,
  writePendingProgressQueue,
} from '../services/player/progressSync';
import { SerializedProgressWriter } from '../services/player/progressWriteQueue';
import {
  broadcastHeartbeatEvent,
  createTabId,
  HEARTBEAT_BROADCAST_CHANNEL,
  releaseHeartbeatLease,
  tryAcquireHeartbeatLease,
} from '../services/session/heartbeatCoordinator';
import {
  applySiteBrandingToDocument,
  DEFAULT_SITE_SETTINGS,
  fetchSiteSettings,
  loadCachedSiteSettings,
  saveCachedSiteSettings,
} from '../services/siteSettings/siteSettingsService';
import {
  buildFallbackUserProfile,
  computeBookmarkToggle,
  computeInitials,
} from '../services/supabase/activityPersistence';
import {
  deleteAccountAndData,
  hasOAuthCallbackParamsInLocation,
  resendVerificationEmail,
  signInWithEmail,
  signInWithGoogleAccount,
  signOutAccount,
  signUpWithEmail,
  syncUserProfileDetailed,
  tryCompleteOAuthFromCurrentUrl,
  updateUserPreferredFormat,
  updateUserProfileRecord,
} from '../services/supabase/authService';
import { normalizeRole } from '../services/supabase/mappers';
import {
  fetchEpisodeById,
  fetchHomepageCatalogBundle,
  fetchStoryById,
  invalidateCatalogCaches,
} from '../services/supabase/catalogService';
import {
  mergeUniqueEpisodes,
  mergeUniqueStories,
} from '../services/player/episodeWindow';
import { DEFAULT_CATEGORIES } from '../services/supabase/defaultCategories';
import {
  deleteCreatorRequestForAccount,
  fetchMyCreatorRequest,
  submitCreatorRequest as submitCreatorRequestToSupabase,
} from '../services/supabase/studioService';
import {
  deleteUserChoices,
  fetchUserActivity,
  loadGuestActivity,
  loadLocalActivityForUser,
  recordDailyUnlock,
  saveGuestActivity,
  readPendingHistory,
  saveListeningProgress,
  saveLocalActivityForUser,
  saveUserChoice,
  toggleBookmark as toggleBookmarkInSupabase,
  type UserActivityState,
} from '../services/supabase/userActivityService';
import type {
  BookmarkEntry,
  BookmarkTargetType,
  Category,
  CoinPackage,
  CoinTransaction,
  CoinWallet,
  ContentLanguage,
  Creator,
  CreatorRequest,
  DailyUnlockEntry,
  EconomySettings,
  Episode,
  EpisodeUnlockRecord,
  LanguageCode,
  ListeningHistoryEntry,
  PlaybackFormat,
  SiteSettings,
  Story,
  UserChoiceEntry,
  UserProfile,
} from '../types';
import { useLanguage } from './useLanguage';

export interface DeviceWarningState {
  warningCount: number;
  maxWarnings: number;
  activeDeviceLabel?: string;
  message?: string;
}

export interface AccountBannedState {
  userId?: string | null;
  warningCount: number;
  banReason: string;
  supportContact: string;
}

const DEFAULT_SUPPORT_CONTACT = 'support@dhruvtales.com';
const CACHED_PROFILE_PREFIX = 'dhruv_tales_verified_profile_v1:';

function loadCachedProfileForUser(uid: string): UserProfile | null {
  if (typeof window === 'undefined' || !uid) return null;
  try {
    const raw = window.localStorage.getItem(`${CACHED_PROFILE_PREFIX}${uid}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as UserProfile;
    if (parsed && parsed.uid === uid && parsed.role) {
      return parsed;
    }
  } catch {
    // Ignore corrupt cache
  }
  return null;
}

function saveCachedProfileForUser(profile: UserProfile | null): void {
  if (typeof window === 'undefined' || !profile?.uid) return;
  try {
    window.localStorage.setItem(`${CACHED_PROFILE_PREFIX}${profile.uid}`, JSON.stringify(profile));
  } catch {
    // Ignore storage quota errors
  }
}

interface AppDataContextValue {
  // Auth & Profile
  authUser: User | null;
  /** Backwards-compatible alias referencing the same Supabase User object. */
  firebaseUser: User | null;
  profile: UserProfile | null;
  profileSyncError: string | null;
  authReady: boolean;
  recoveryUid: string | null;
  finishRecovery: () => void;
  isVerifiedUser: boolean;
  creatorRequest: CreatorRequest | null;
  deviceWarning: DeviceWarningState | null;
  accountBanned: AccountBannedState | null;
  sessionReplaced: SessionReplacedNotice | null;
  dismissDeviceWarning: () => void;
  dismissAccountBanned: () => void;
  dismissSessionReplaced: () => void;
  loginWithGoogle: () => Promise<void>;
  loginWithEmail: (email: string, password: string) => Promise<void>;
  registerWithEmail: (
    email: string,
    password: string,
    displayName: string
  ) => Promise<{ needsEmailConfirmation?: boolean }>;
  logout: () => Promise<void>;
  sendVerification: () => Promise<void>;
  refreshVerificationStatus: () => Promise<boolean>;
  updateProfile: (updates: {
    displayName: string;
    bio: string;
    preferredLanguage: LanguageCode;
    preferredFormat?: PlaybackFormat;
    avatarUrl?: string | null;
  }) => Promise<void>;
  preferredFormat: PlaybackFormat;
  setPreferredFormat: (format: PlaybackFormat) => Promise<void>;
  deleteAccount: () => Promise<void>;
  submitCreatorRequest: (form: {
    studioName: string;
    handle: string;
    language: ContentLanguage;
    pitch: string;
    sampleLink?: string;
  }) => Promise<CreatorRequest>;
  refreshProfileAndRequest: () => Promise<void>;

  // Live Catalog
  categories: Category[];
  creators: Creator[];
  stories: Story[];
  episodes: Episode[];
  genreCounts: Record<string, number>;
  catalogLoading: boolean;
  catalogSource: 'supabase';
  catalogError: string | null;
  refreshCatalog: (options?: { forceRefresh?: boolean }) => Promise<void>;
  upsertStories: (incoming: Story[]) => void;
  upsertEpisodes: (incoming: Episode[]) => void;
  ensureStoryLoaded: (storyId: string) => Promise<Story | null>;
  ensureEpisodeLoaded: (episodeId: string) => Promise<Episode | null>;

  // Site Settings
  siteSettings: SiteSettings;
  refreshSiteSettings: () => Promise<void>;
  applyLocalSiteSettings: (next: SiteSettings) => void;

  // Star Wallet & Episode Unlocks
  wallet: CoinWallet;
  coinTransactions: CoinTransaction[];
  episodeUnlocks: EpisodeUnlockRecord[];
  coinPackages: CoinPackage[];
  economySettings: EconomySettings;
  walletLoading: boolean;
  walletMode: CoinRuntimeMode;
  walletSyncError: string | null;
  pendingPaymentChecking: boolean;
  refreshWallet: (options?: {
    reason?: WalletRefreshReason;
    staleAfterMs?: number;
    force?: boolean;
  }) => Promise<void>;
  applyWalletUpdate: (nextWallet: CoinWallet, nextTransaction?: CoinTransaction) => void;
  buyStarPack: (
    pkg: CoinPackage, recheckOnly?: boolean
  ) => Promise<{
    receipt: CoinCheckoutReceipt;
    wallet: CoinWallet;
    transaction?: CoinTransaction;
  }>;
  unlockEpisodeWithCoins: (
    episode: Episode,
    story?: Story | null,
    confirmedPrice?: number
  ) => Promise<{
    unlocked: boolean;
    alreadyUnlocked?: boolean;
    effectivePrice: number;
    unlock?: EpisodeUnlockRecord;
    wallet?: CoinWallet;
    error?: string;
    insufficientBalance?: boolean;
    requiredCoins?: number;
    currentBalance?: number;
    shortfall?: number;
    priceChanged?: boolean;
    serverPrice?: number;
    pendingVerification?: boolean;
    reconciled?: boolean;
  }>;
  isEpisodeCoinUnlocked: (episodeId: string) => boolean;

  // Activity (History, Bookmarks, Daily Unlocks, Interactive Choices)
  history: ListeningHistoryEntry[];
  bookmarks: BookmarkEntry[];
  dailyUnlocks: DailyUnlockEntry[];
  userChoices: UserChoiceEntry[];
  dailyUnlocksRemaining: number;
  saveProgress: (
    entry: Omit<ListeningHistoryEntry, 'id' | 'userId' | 'updatedAt'>,
    options?: {
      syncCloud?: boolean;
      attemptId?: number;
      writeSeq?: number;
      scopeId?: string;
      isReplay?: boolean;
    }
  ) => Promise<boolean>;
  toggleBookmark: (targetType: BookmarkTargetType, targetId: string) => Promise<boolean>;
  isBookmarked: (targetType: BookmarkTargetType, targetId: string) => boolean;
  claimDailyUnlock: (storyId: string, episodeId: string) => Promise<DailyUnlockEntry | undefined>;
  recordUserChoice: (
    entry: Omit<UserChoiceEntry, 'id' | 'userId' | 'chosenAt'>
  ) => Promise<void>;
  pruneStoryChoicesFromEpisode: (storyId: string, fromEpisodeId: string) => Promise<void>;
  resetStoryChoices: (storyId: string) => Promise<void>;
  getStoryChoices: (storyId: string) => UserChoiceEntry[];
}

const AppDataContext = createContext<AppDataContextValue | null>(null);

function isAccountVerified(user: User | null): boolean {
  if (!user) return false;
  return Boolean(user.email_confirmed_at || user.phone);
}

export const AppDataProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { lang, setLang } = useLanguage();

  const [authUser, setAuthUser] = useState<User | null>(null);
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [profileSyncError, setProfileSyncError] = useState<string | null>(null);
  const [creatorRequest, setCreatorRequest] = useState<CreatorRequest | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [deviceWarning, setDeviceWarning] = useState<DeviceWarningState | null>(null);
  const [accountBanned, setAccountBanned] = useState<AccountBannedState | null>(() => {
    const pending = loadPendingBannedNotice();
    return pending
      ? {
          userId: pending.userId ?? null,
          warningCount: pending.warningCount ?? 3,
          banReason: pending.reason,
          supportContact: DEFAULT_SUPPORT_CONTACT,
        }
      : null;
  });
  const [sessionReplaced, setSessionReplaced] = useState<SessionReplacedNotice | null>(() =>
    loadPendingSessionReplacedNotice()
  );

  // Live Catalog state
  const [categories, setCategories] = useState<Category[]>(DEFAULT_CATEGORIES);
  const [creators, setCreators] = useState<Creator[]>([]);
  const creatorsRef = useRef<Creator[]>(creators);
  creatorsRef.current = creators;
  const [stories, setStories] = useState<Story[]>([]);
  const storiesRef = useRef<Story[]>(stories);
  storiesRef.current = stories;
  const [episodes, setEpisodes] = useState<Episode[]>([]);
  const episodesRef = useRef<Episode[]>(episodes);
  episodesRef.current = episodes;
  const [genreCounts, setGenreCounts] = useState<Record<string, number>>({});
  const [catalogLoading, setCatalogLoading] = useState(true);
  const [catalogSource] = useState<'supabase'>('supabase');
  const [catalogError, setCatalogError] = useState<string | null>(null);

  // Site Settings
  const [siteSettings, setSiteSettings] = useState<SiteSettings>(() => loadCachedSiteSettings());
  const siteSettingsRef = useRef<SiteSettings>(siteSettings);
  siteSettingsRef.current = siteSettings;

  // Star Wallet & Economy state
  const [wallet, setWallet] = useState<CoinWallet>(() => createEmptyWallet('guest'));
  const [coinTransactions, setCoinTransactions] = useState<CoinTransaction[]>([]);
  const [episodeUnlocks, setEpisodeUnlocks] = useState<EpisodeUnlockRecord[]>([]);
  const [coinPackages, setCoinPackages] = useState<CoinPackage[]>(DEFAULT_COIN_PACKAGES);
  const [economySettings, setEconomySettings] = useState<EconomySettings>(DEFAULT_ECONOMY_SETTINGS);
  const [walletLoading, setWalletLoading] = useState(false);
  const [walletMode, setWalletMode] = useState<CoinRuntimeMode>('supabase');
  const [walletSyncError, setWalletSyncError] = useState<string | null>(null);
  const [pendingPaymentChecking, setPendingPaymentChecking] = useState(false);
  const episodeUnlocksRef = useRef<EpisodeUnlockRecord[]>(episodeUnlocks);
  episodeUnlocksRef.current = episodeUnlocks;

  // Personal Activity state
  const [activity, setActivity] = useState<UserActivityState>(() => loadGuestActivity());
  const activityRef = useRef<UserActivityState>(activity);
  activityRef.current = activity;

  const langRef = useRef<LanguageCode>(lang);
  langRef.current = lang;

  const [recoveryUid,setRecoveryUid] = useState<string|null>(null);
  const authUserRef = useRef<User | null>(authUser);
  // Update the identity ref synchronously at transitions, never from a stale render.

  const sessionRegisteredForUidRef = useRef<string | null>(null);
  const hydratingForUidRef = useRef<string | null>(null);
  const authSeqRef = useRef(0);
  const hasObservedAuthEventRef = useRef(false);
  const [tabId] = useState(createTabId);
  const tabIdRef = useRef(tabId);
  const walletSyncRef = useRef<WalletSyncCoordinator>(new WalletSyncCoordinator());
  const unlockGuardRef = useRef<UnlockFlightGuard>(new UnlockFlightGuard());
  const dailyUnlockInFlightRef = useRef<Set<string>>(new Set());
  const reconcileAbortRef = useRef<AbortController | null>(null);
  const writeTrackerRef = useRef<PlaybackWriteTracker>(new PlaybackWriteTracker());
  const progressWriterRef = useRef<SerializedProgressWriter | null>(null);
  if (!progressWriterRef.current) {
    progressWriterRef.current = new SerializedProgressWriter({
      readRemote: readPendingHistory,
      persist: (uid, snapshot) =>
        saveListeningProgress(uid, {
          storyId: snapshot.storyId,
          storyOwnerUid: snapshot.storyOwnerUid,
          episodeId: snapshot.episodeId,
          episodeNumber: snapshot.episodeNumber,
          positionSec: snapshot.positionSec,
          durationSec: snapshot.durationSec,
          completed: snapshot.completed,
        }),
      pendingStore: {
        read: readPendingProgressQueue,
        write: writePendingProgressQueue,
      },
    });
  }

  const isVerifiedUser = isAccountVerified(authUser);

  const preferredFormat: PlaybackFormat =
    profile?.preferredFormat === 'video' || activity.preferredFormat === 'video'
      ? 'video'
      : 'audio';

  const forceLocalSignOut = useCallback(async () => {
    authSeqRef.current += 1;
    authUserRef.current = null;
    hydratingForUidRef.current = null;
    sessionRegisteredForUidRef.current = null;
    clearActiveSessionId();
    invalidatePlaybackUrlCache();
    clearAllPrivateCaches();
    writeTrackerRef.current.clearScope();
    progressWriterRef.current?.invalidateScope();
    walletSyncRef.current.invalidateScope();
    unlockGuardRef.current.invalidate();
    dailyUnlockInFlightRef.current.clear();
    reconcileAbortRef.current?.abort();
    reconcileAbortRef.current = null;
    try {
      await signOutAccount();
    } catch {
      // Ignore sign-out errors during forced logout
    }
    if (authUserRef.current) return;
    setAuthUser(null);
    setProfile(null);
    setProfileSyncError(null);
    setCreatorRequest(null);
    setActivity(loadGuestActivity());
    setWallet(createEmptyWallet('guest'));
    setWalletSyncError(null);
    setPendingPaymentChecking(false);
    setCoinTransactions([]);
    setEpisodeUnlocks([]);
  }, []);

  const triggerSessionReplaced = useCallback(
    (message?: string) => {
      const msg =
        message ||
        'You were signed out because your account was logged in on another device.';
      savePendingSessionReplacedNotice(msg);
      setSessionReplaced({ message: msg, replacedAt: Date.now() });
      void forceLocalSignOut();
    },
    [forceLocalSignOut]
  );

  const triggerBannedNotice = useCallback(
    (reason?: string | null, warningCount = 3, userId?: string | null) => {
      const resolvedUid = userId?.trim() || authUserRef.current?.id || null;
      const msg =
        reason?.trim() ||
        'Your account has been suspended by an administrator. Contact support for assistance.';
      const cleanWarnings = Math.max(0, Math.floor(warningCount));
      savePendingBannedNotice(msg, { userId: resolvedUid, warningCount: cleanWarnings });
      setDeviceWarning(null);
      setAccountBanned((prev) => ({
        userId: resolvedUid ?? prev?.userId ?? null,
        warningCount: cleanWarnings,
        banReason: msg,
        supportContact: DEFAULT_SUPPORT_CONTACT,
      }));
      void forceLocalSignOut();
    },
    [forceLocalSignOut]
  );

  // Register global 401 SESSION_REPLACED & 403 account_banned interceptors from apiClient
  useEffect(() => {
    registerSessionReplacedHandler((message) => {
      if (isSessionRegistrationInFlight()) return;
      triggerSessionReplaced(message);
    });
    registerAccountBannedHandler((reason) => {
      triggerBannedNotice(reason, 3, authUserRef.current?.id ?? null);
    });
    return () => {
      registerSessionReplacedHandler(null);
      registerAccountBannedHandler(null);
    };
  }, [triggerSessionReplaced, triggerBannedNotice]);

  // Live unban watcher: as soon as an admin unbans this user, automatically clear
  // the Account Banned screen and refresh the page cleanly.
  useEffect(() => {
    if (!accountBanned) return;
    const bannedUid = accountBanned.userId?.trim() || '';
    let triggeredReload = false;

    const handleUnbanned = () => {
      if (triggeredReload) return;
      triggeredReload = true;
      clearPendingBannedNotice();
      setAccountBanned(null);
      window.location.reload();
    };

    const matchesUid = (candidate: unknown) => {
      if (typeof candidate !== 'string' || !candidate.trim()) return false;
      return !bannedUid || candidate.trim() === bannedUid;
    };

    // 1. Instant same-browser cross-tab notification via BroadcastChannel
    let bc: BroadcastChannel | null = null;
    try {
      if (typeof BroadcastChannel !== 'undefined') {
        bc = new BroadcastChannel(UNBAN_BROADCAST_CHANNEL);
        bc.onmessage = (event: MessageEvent<{ type?: string; uid?: string }>) => {
          if (event.data?.type === 'ACCOUNT_UNBANNED' && matchesUid(event.data.uid)) {
            handleUnbanned();
          }
        };
      }
    } catch {
      // Ignore BroadcastChannel errors
    }

    // 2. Same-browser cross-tab fallback via localStorage event
    const onStorage = (event: StorageEvent) => {
      if (event.key !== UNBAN_STORAGE_KEY || !event.newValue) return;
      try {
        const parsed = JSON.parse(event.newValue) as { type?: string; uid?: string };
        if (parsed.type === 'ACCOUNT_UNBANNED' && matchesUid(parsed.uid)) {
          handleUnbanned();
        }
      } catch {
        // Ignore malformed payloads
      }
    };
    window.addEventListener('storage', onStorage);

    // 3. Cross-device live detection via Supabase Realtime + 3s server status check
    let realtimeChannel: ReturnType<typeof supabase.channel> | null = null;
    let pollTimer: number | null = null;
    let initialCheckTimer: number | null = null;
    let checking = false;

    const pollBanStatus = async () => {
      if (!bannedUid || triggeredReload || checking) return;
      checking = true;
      try {
        const result = await checkAccountBanStatus(bannedUid);
        if (result.checked && !result.banned) {
          handleUnbanned();
        }
      } finally {
        checking = false;
      }
    };

    const onFocusOrVisible = () => {
      if (document.visibilityState === 'visible') {
        void pollBanStatus();
      }
    };

    if (bannedUid) {
      if (isSupabaseConfigured) {
        realtimeChannel = supabase
          .channel(`unban-watch-${bannedUid}`)
          .on(
            'postgres_changes',
            {
              event: 'UPDATE',
              schema: 'public',
              table: 'profiles',
              filter: `id=eq.${bannedUid}`,
            },
            (payload) => {
              const next = payload.new as Record<string, unknown>;
              if (next.banned === false && next.is_disabled === false) {
                handleUnbanned();
              }
            }
          )
          .subscribe();
      }

      initialCheckTimer = window.setTimeout(() => {
        void pollBanStatus();
      }, 1_200);

      // Relaxed fallback poll (30s) since Realtime + BroadcastChannel handle instant unban updates
      pollTimer = window.setInterval(() => {
        if (document.visibilityState === 'visible') {
          void pollBanStatus();
        }
      }, 30_000);

      window.addEventListener('focus', onFocusOrVisible);
      document.addEventListener('visibilitychange', onFocusOrVisible);
    }

    return () => {
      triggeredReload = true;
      if (bc) {
        try {
          bc.close();
        } catch {
          // Ignore close errors
        }
      }
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('focus', onFocusOrVisible);
      document.removeEventListener('visibilitychange', onFocusOrVisible);
      if (initialCheckTimer !== null) window.clearTimeout(initialCheckTimer);
      if (pollTimer !== null) window.clearInterval(pollTimer);
      if (realtimeChannel) {
        void supabase.removeChannel(realtimeChannel);
      }
    };
  }, [accountBanned]);

  useEffect(() => {
    clearLegacyDemoWalletStorage();
  }, []);

  const dismissDeviceWarning = useCallback(() => setDeviceWarning(null), []);
  const dismissAccountBanned = useCallback(() => {
    clearPendingBannedNotice();
    setAccountBanned(null);
  }, []);
  const dismissSessionReplaced = useCallback(() => setSessionReplaced(null), []);

  const refreshSiteSettings = useCallback(async () => {
    const live = await fetchSiteSettings();
    setSiteSettings(live);
    applySiteBrandingToDocument(live);
  }, []);

  const applyLocalSiteSettings = useCallback((next: SiteSettings) => {
    setSiteSettings(next);
    saveCachedSiteSettings(next);
    applySiteBrandingToDocument(next);
  }, []);

  useEffect(() => {
    applySiteBrandingToDocument(siteSettings);
    void refreshSiteSettings();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const upsertStories = useCallback((incoming: Story[]) => {
    if (!incoming || incoming.length === 0) return;
    setStories((prev) => {
      const merged = mergeUniqueStories(prev, incoming);
      storiesRef.current = merged;
      return merged;
    });
  }, []);

  const upsertEpisodes = useCallback((incoming: Episode[]) => {
    if (!incoming || incoming.length === 0) return;
    setEpisodes((prev) => {
      const merged = mergeUniqueEpisodes(prev, incoming);
      episodesRef.current = merged;
      return merged;
    });
  }, []);

  const ensureStoryLoaded = useCallback(
    async (storyId: string): Promise<Story | null> => {
      const cleanId = storyId.trim();
      if (!cleanId) return null;
      const existing = storiesRef.current.find((s) => s.id === cleanId);
      if (existing) return existing;
      const fetched = await fetchStoryById(cleanId);
      if (fetched) {
        upsertStories([fetched]);
      }
      return fetched;
    },
    [upsertStories]
  );

  const ensureEpisodeLoaded = useCallback(
    async (episodeId: string): Promise<Episode | null> => {
      const cleanId = episodeId.trim();
      if (!cleanId) return null;
      const existing = episodesRef.current.find((e) => e.id === cleanId);
      if (existing) return existing;
      const fetched = await fetchEpisodeById(cleanId);
      if (fetched) {
        upsertEpisodes([fetched]);
      }
      return fetched;
    },
    [upsertEpisodes]
  );

  const refreshCatalog = useCallback(async (options?: { forceRefresh?: boolean }) => {
    const forceRefresh = options?.forceRefresh ?? true;
    setCatalogLoading(true);
    try {
      if (forceRefresh) {
        invalidateCatalogCaches();
      }
      const [bundle, economyConfig] = await Promise.all([
        fetchHomepageCatalogBundle(siteSettingsRef.current, { forceRefresh }),
        fetchPublicEconomyConfig(),
      ]);
      setCategories(bundle.categories.length > 0 ? bundle.categories : DEFAULT_CATEGORIES);
      setCreators(bundle.creators);
      setStories((prev) => {
        // On forced refresh replace stale homepage slice cleanly; preserve none from deleted stories
        if (forceRefresh) {
          storiesRef.current = bundle.stories;
          return bundle.stories;
        }
        const merged = mergeUniqueStories(bundle.stories, prev);
        storiesRef.current = merged;
        return merged;
      });
      if (forceRefresh) {
        // Clear cached episode metadata only when explicitly refreshing catalog after admin/creator edits
        episodesRef.current = [];
        setEpisodes([]);
      }
      setGenreCounts(bundle.genreCounts ?? {});
      setCatalogError(bundle.error ?? null);
      setCoinPackages(economyConfig.packages);
      setEconomySettings(economyConfig.economySettings);
    } finally {
      setCatalogLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshCatalog({ forceRefresh: false });
  }, [refreshCatalog]);

  const loadWalletForUser = useCallback(
    async (
      user: User | null,
      options?: {
        reason?: WalletRefreshReason;
        staleAfterMs?: number;
        force?: boolean;
      }
    ) => {
      if (!user) {
        walletSyncRef.current.invalidateScope();
        setWallet(createEmptyWallet('guest'));
        setCoinTransactions([]);
        setEpisodeUnlocks([]);
        setWalletSyncError(null);
        setWalletLoading(false);
        return;
      }

      const reason = options?.reason ?? 'init';
      const staleAfterMs = options?.staleAfterMs ?? 0;
      const force = options?.force ?? (staleAfterMs <= 0);
      const shouldShowLoading = reason === 'init';
      if (shouldShowLoading) setWalletLoading(true);

      try {
        return await walletSyncRef.current.runFetch(
          user.id,
          reason,
          () => { recordWalletRead(reason); return fetchWalletBundle(user); },
          {
            staleAfterMs,
            force,
            onAccept: (bundle) => {
              if (authUserRef.current?.id !== user.id) return;
              setWallet(bundle.wallet);
              setWalletSyncError(null);
              if (bundle.transactionsOk !== false) {
                setCoinTransactions(bundle.transactions);
              }
              if (bundle.unlocksOk !== false) {
                setEpisodeUnlocks(bundle.unlocks);
                try {
                  localStorage.setItem(
                    `dhruv_tales_unlocks_${user.id}`,
                    JSON.stringify(bundle.unlocks)
                  );
                } catch {
                  // Ignore storage quota errors
                }
              } else {
                // Transient unlocks fetch failure: preserve existing/cached verified unlocks
                try {
                  const cachedRaw = localStorage.getItem(`dhruv_tales_unlocks_${user.id}`);
                  if (cachedRaw) {
                    const cached = JSON.parse(cachedRaw) as EpisodeUnlockRecord[];
                    if (Array.isArray(cached) && cached.length > 0) {
                      setEpisodeUnlocks((prev) => (prev.length > 0 ? prev : cached));
                    }
                  }
                } catch {
                  // Ignore malformed cache
                }
              }
              setCoinPackages(bundle.packages);
              setEconomySettings(bundle.economySettings);
              setWalletMode(bundle.mode);
            },
            onError: () => {
              if (authUserRef.current?.id !== user.id) return;
              // Never wipe a confirmed wallet balance to 0 on transient network/API failure
              setWalletSyncError(
                langRef.current === 'hi'
                  ? 'वॉलेट अभी ताज़ा नहीं हो पाया। पिछला सुरक्षित बैलेंस दिखाया जा रहा है।'
                  : 'Could not refresh wallet right now. Showing last confirmed balance.'
              );
            },
          }
        );
      } finally {
        if (shouldShowLoading) setWalletLoading(false);
      }
    },
    []
  );

  const refreshWallet = useCallback(
    async (options?: {
      reason?: WalletRefreshReason;
      staleAfterMs?: number;
      force?: boolean;
    }) => {
      await loadWalletForUser(authUserRef.current, {
        reason: options?.reason ?? 'manual',
        staleAfterMs: options?.staleAfterMs ?? 0,
        force: options?.force ?? (options?.staleAfterMs === undefined),
      });
    },
    [loadWalletForUser]
  );

  const applyWalletUpdate = useCallback(
    (nextWallet: CoinWallet, nextTransaction?: CoinTransaction) => {
      const activeUid = authUserRef.current?.id;
      if (!activeUid || nextWallet.uid !== activeUid) return;
      if (!walletSyncRef.current.applyConfirmedMutation(activeUid, nextWallet)) return;
      setWallet(nextWallet);
      setWalletSyncError(null);
      if (nextTransaction) {
        setCoinTransactions((prev) => [
          nextTransaction,
          ...prev.filter((t) => t.id !== nextTransaction.id),
        ]);
      }
      broadcastWalletInvalidation(activeUid, 'post_adjust', tabIdRef.current);
    },
    []
  );

  const syncGuest = useCallback(
    (updater: Partial<UserActivityState>) => {
      setActivity((prev) => {
        const next: UserActivityState = {
          ...prev,
          ...updater,
        };
        if (authUserRef.current) {
          saveLocalActivityForUser(authUserRef.current.id, next);
        } else {
          saveGuestActivity(next);
        }
        return next;
      });
    },
    []
  );

  const hydrateAuthenticatedUser = useCallback(
    async (user: User, isFreshLogin: boolean, accessToken?: string | null) => {
      const seq = ++authSeqRef.current;
      hydratingForUidRef.current = user.id;
      authUserRef.current = user;
      setAuthUser(user);

      let serverProfile: UserProfile | null = null;
      let calledSessionRegister = false;

      // Register single-device session once per user login (never mint a competing second session ID for the same UID)
      const needsRegistration =
        sessionRegisteredForUidRef.current !== user.id || !getActiveSessionId();
      if (needsRegistration) {
        const shouldForceNew = isFreshLogin && sessionRegisteredForUidRef.current !== user.id;
        sessionRegisteredForUidRef.current = user.id;
        calledSessionRegister = true;
        const regResult = await registerDeviceSession(user, {
          forceNewSessionId: shouldForceNew,
          accessToken,
        });
        if (authSeqRef.current !== seq) return;
        if (regResult.status === 'banned') {
          triggerBannedNotice(regResult.reason, regResult.warningCount ?? 3, user.id);
          setAuthReady(true);
          return;
        }
        if (regResult.status === 'blocked') {
          setDeviceWarning({
            warningCount: regResult.warningCount ?? 1,
            maxWarnings: regResult.maxWarnings ?? 3,
            activeDeviceLabel: regResult.activeDeviceLabel,
            message:
              regResult.message ||
              'This account is already in use on another device. Sign out on that device before signing in here.',
          });
          await forceLocalSignOut();
          setAuthReady(true);
          return;
        }
        serverProfile = regResult.profile ?? null;
      }

      try {
        const [syncResult, req, remoteActivity] = await Promise.all([
          syncUserProfileDetailed(user, langRef.current).catch((err) => ({
            profile: buildFallbackUserProfile(user, langRef.current),
            fromFallback: true,
            error: err instanceof Error ? err.message : 'Unable to sync profile.',
          })),
          fetchMyCreatorRequest(user.id).catch(() => null),
          fetchUserActivity(user.id).catch(() => null),
        ]);

        if (authSeqRef.current !== seq) return;

        // If the browser's direct Supabase `profiles` SELECT failed (e.g. missing table GRANT),
        // fall back to the server-authoritative profile returned by /api/session/register when available.
        let resolvedProfile = syncResult.profile;
        let nextSyncError: string | null = syncResult.fromFallback ? (syncResult.error || "Profile verification pending") : null;

        if (syncResult.fromFallback) {
          if (!serverProfile && !calledSessionRegister) {
            const regResult = await registerDeviceSession(user, {
              forceNewSessionId: false,
              accessToken,
            }).catch(() => null);
            if (authSeqRef.current !== seq) return;
            if (regResult?.status === 'banned') {
              triggerBannedNotice(regResult.reason, regResult.warningCount ?? 3, user.id);
              setAuthReady(true);
              return;
            }
            if (regResult?.status === 'blocked') {
              setDeviceWarning({
                warningCount: regResult.warningCount ?? 1,
                maxWarnings: regResult.maxWarnings ?? 3,
                activeDeviceLabel: regResult.activeDeviceLabel,
                message:
                  regResult.message ||
                  'This account is already in use on another device. Sign out on that device before signing in here.',
              });
              await forceLocalSignOut();
              setAuthReady(true);
              return;
            }
            serverProfile = regResult?.profile ?? null;
          }
          if (serverProfile) {
            resolvedProfile = serverProfile;
            nextSyncError = null;
          } else {
            // Offline or transient network outage: preserve last verified cached profile so Admins/Creators are never downgraded to Listener
            const cachedProfile = loadCachedProfileForUser(user.id);
            if (cachedProfile) {
              resolvedProfile = cachedProfile;
            }
          }
        }

        if (authSeqRef.current !== seq) return;

        if (resolvedProfile.banned || resolvedProfile.isDisabled) {
          triggerBannedNotice(
            resolvedProfile.banReason,
            resolvedProfile.warningCount ?? 3,
            user.id
          );
          setAuthReady(true);
          return;
        }

        if (!nextSyncError) {
          saveCachedProfileForUser(resolvedProfile);
        }

        // Keep authUser, profile, and walletLoading strictly synchronized before marking authReady
        authUserRef.current = user;
        setAuthUser(user);
        setProfile(resolvedProfile);
        setProfileSyncError(nextSyncError);
        setCreatorRequest(req);
        setWalletLoading(true);
        try {
          const cachedRaw = localStorage.getItem(`dhruv_tales_unlocks_${user.id}`);
          if (cachedRaw) {
            const cached = JSON.parse(cachedRaw) as EpisodeUnlockRecord[];
            if (Array.isArray(cached) && cached.length > 0) {
              setEpisodeUnlocks((prev) => (prev.length > 0 ? prev : cached));
            }
          }
        } catch {
          // Ignore cache read error
        }
        setAuthReady(true);
        if (resolvedProfile.preferredLanguage && resolvedProfile.preferredLanguage !== langRef.current) {
          setLang(resolvedProfile.preferredLanguage);
        }

        const localCache = loadLocalActivityForUser(user.id);
        const userScopeId = buildProgressScopeId(user.id);
        const pendingQueue = readPendingProgressQueue(userScopeId);
        if (remoteActivity) {
          const baseHistory =
            remoteActivity.history.length > 0 || !remoteActivity.failedCollections.includes('listeningHistory')
              ? remoteActivity.history
              : localCache.history;
          const merged: UserActivityState = {
            history:
              pendingQueue.length > 0
                ? mergeHydratedHistoryWithPending(userScopeId, baseHistory, pendingQueue)
                : baseHistory,
            bookmarks:
              remoteActivity.bookmarks.length > 0 || !remoteActivity.failedCollections.includes('bookmarks')
                ? remoteActivity.bookmarks
                : localCache.bookmarks,
            dailyUnlocks:
              remoteActivity.dailyUnlocks.length > 0 || !remoteActivity.failedCollections.includes('dailyUnlocks')
                ? remoteActivity.dailyUnlocks
                : localCache.dailyUnlocks,
            userChoices:
              remoteActivity.userChoices.length > 0 || !remoteActivity.failedCollections.includes('userChoices')
                ? remoteActivity.userChoices
                : localCache.userChoices,
            preferredFormat: resolvedProfile.preferredFormat ?? localCache.preferredFormat ?? 'audio',
          };
          setActivity(merged);
          saveLocalActivityForUser(user.id, merged);
        } else {
          setActivity({
            ...localCache,
            history:
              pendingQueue.length > 0
                ? mergeHydratedHistoryWithPending(userScopeId, localCache.history, pendingQueue)
                : localCache.history,
            preferredFormat: resolvedProfile.preferredFormat ?? localCache.preferredFormat ?? 'audio',
          });
        }

        await loadWalletForUser(user);
      } finally {
        if (authSeqRef.current === seq) setAuthReady(true);
      }
    },
    [setLang, loadWalletForUser, triggerBannedNotice, forceLocalSignOut]
  );

  // Supabase Auth session bootstrap + live auth state listener
  useEffect(() => {
    if (!isSupabaseConfigured) {
      setAuthReady(true);
      return;
    }

    let active = true;
    let pendingTimer: number | undefined;
    const cancelPending = () => {
      window.clearTimeout(pendingTimer);
      pendingTimer = undefined;
    };

    const clearSignedOutState = () => {
      cancelPending();
      setRecoveryUid(null);
      authSeqRef.current += 1;
      authUserRef.current = null;
      hydratingForUidRef.current = null;
      sessionRegisteredForUidRef.current = null;
      invalidatePlaybackUrlCache();
      clearAllPrivateCaches();
      writeTrackerRef.current.clearScope();
      progressWriterRef.current?.invalidateScope();
      walletSyncRef.current.invalidateScope();
      unlockGuardRef.current.invalidate();
      dailyUnlockInFlightRef.current.clear();
      reconcileAbortRef.current?.abort();
      reconcileAbortRef.current = null;
      setAuthUser(null);
      setProfile(null);
      setProfileSyncError(null);
      setCreatorRequest(null);
      setActivity(loadGuestActivity());
      setWallet(createEmptyWallet('guest'));
      setWalletSyncError(null);
      setPendingPaymentChecking(false);
      setCoinTransactions([]);
      setEpisodeUnlocks([]);
      setAuthReady(true);
    };

    // Defer async Supabase work out of onAuthStateChange via setTimeout(0) so the callback
    // returns synchronously and releases Supabase v2's internal navigator.locks auth lock.
    const scheduleHydrate = (
      nextUser: User,
      isFresh: boolean,
      accessToken?: string | null
    ) => {
      const prevUid = authUserRef.current?.id ?? null;
      if (prevUid && prevUid !== nextUser.id) {
        authSeqRef.current++;
        setRecoveryUid(id => id === nextUser.id ? id : null);
        cancelPending();
        hydratingForUidRef.current = null;
        sessionRegisteredForUidRef.current = null;
        clearActiveSessionId();
        clearAllPrivateCaches();
        setAuthReady(false);
        setProfile(null);
        setProfileSyncError(null);
        setCreatorRequest(null);
        setActivity(loadLocalActivityForUser(nextUser.id));
        const prevScope = buildProgressScopeId(prevUid);
        invalidatePlaybackUrlCache();
        writeTrackerRef.current.clearScope(prevScope);
        progressWriterRef.current?.invalidateScope(prevScope);
        walletSyncRef.current.invalidateScope(prevUid);
        unlockGuardRef.current.invalidate();
        dailyUnlockInFlightRef.current.clear();
        reconcileAbortRef.current?.abort();
        reconcileAbortRef.current = null;
        setWallet(createEmptyWallet(nextUser.id));
        setCoinTransactions([]);
        setEpisodeUnlocks([]);
        setWalletSyncError(null);
        setPendingPaymentChecking(false);
      }
      authUserRef.current = nextUser;
      setAuthUser(nextUser);

      if (hydratingForUidRef.current === nextUser.id) {
        return;
      }

      hydratingForUidRef.current = nextUser.id;
      cancelPending();
      const generation = authSeqRef.current;
      pendingTimer = window.setTimeout(() => {
        pendingTimer = undefined;
        if (!active || generation !== authSeqRef.current || authUserRef.current?.id !== nextUser.id) return;
        void hydrateAuthenticatedUser(nextUser, isFresh, accessToken);
      }, 0);

    };

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((event, session) => {
      if (!active) return;
      hasObservedAuthEventRef.current = true;
      const nextUser = session?.user ?? null;

      if (!nextUser) {
        if (event === 'SIGNED_OUT') {
          clearSignedOutState();
        } else if (!authUserRef.current && !hasOAuthCallbackParamsInLocation()) {
          clearSignedOutState();
        }
        return;
      }

      if (event === 'INITIAL_SESSION' && pendingRecoveryUid() === nextUser.id) setRecoveryUid(nextUser.id);
      if (event === 'PASSWORD_RECOVERY') {
        setRecoveryUid(nextUser.id);
        scheduleHydrate(nextUser, true, session?.access_token ?? null);
      } else if (event === 'SIGNED_IN') {
        scheduleHydrate(nextUser, true, session?.access_token ?? null);
      } else if (event === 'INITIAL_SESSION') {
        scheduleHydrate(nextUser, false, session?.access_token ?? null);
      } else if (event === 'USER_UPDATED' || event === 'TOKEN_REFRESHED') {
        scheduleHydrate(nextUser, false, session?.access_token ?? null);
      }
    });

    void (async () => {
      try {
        // Explicitly complete any ?code=... or #access_token=... OAuth redirect params and clean the URL bar
        const oauthResult = await tryCompleteOAuthFromCurrentUrl();
        if (!active) return;
        if (oauthResult.user) {
          scheduleHydrate(oauthResult.user, true, oauthResult.accessToken);
          return;
        }
        if (oauthResult.error) {
          console.warn('OAuth callback completion failed:', oauthResult.error);
        }

        const { data } = await supabase.auth.getSession();
        if (!active) return;
        const sessionUser = data.session?.user ?? null;
        if (sessionUser) {
          scheduleHydrate(sessionUser, false, data.session?.access_token ?? null);
        } else if (!authUserRef.current) {
          clearSignedOutState();
        }
        // If authUserRef.current is already set (e.g. from onAuthStateChange), let hydrateAuthenticatedUser
        // flip authReady=true once profile resolves so ProtectedRoute never flashes "Guest (Signed Out)".
      } catch {
        if (active && !authUserRef.current) setAuthReady(true);
      }
    })();

    return () => {
      active = false;
      cancelPending();
      authSeqRef.current++;
      hydratingForUidRef.current = null;
      subscription.unsubscribe();
    };
  }, [hydrateAuthenticatedUser]);

  // Real-time Supabase listener for instant ban/disable & single-device session replacement
  useEffect(() => {
    if (!authUser || !isSupabaseConfigured) return;

    const channel = supabase
      .channel(`user-guard-${authUser.id}`)
      .on(
        'postgres_changes',
        {
          event: 'UPDATE',
          schema: 'public',
          table: 'profiles',
          filter: `id=eq.${authUser.id}`,
        },
        (payload) => {
          const next = payload.new as Record<string, unknown>;
          if (next.banned === true || next.is_disabled === true) {
            triggerBannedNotice(
              typeof next.ban_reason === 'string' ? next.ban_reason : null,
              typeof next.warning_count === 'number' ? next.warning_count : 3,
              authUser.id
            );
          } else {
            const hasRoleUpdate = typeof next.role === 'string' && next.role.trim().length > 0;
            const nextRole = hasRoleUpdate ? normalizeRole(next.role) : null;
            setProfileSyncError(null);
            setProfile((prev) =>
              prev
                ? {
                    ...prev,
                    displayName:
                      typeof next.display_name === 'string' ? next.display_name : prev.displayName,
                    role: nextRole ?? prev.role,
                    admin: nextRole ? nextRole === 'admin' : prev.admin,
                    warningCount:
                      typeof next.warning_count === 'number'
                        ? next.warning_count
                        : prev.warningCount,
                  }
                : prev
            );
          }
        }
      )
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'sessions',
          filter: `user_id=eq.${authUser.id}`,
        },
        (payload) => {
          const next = (payload.new ?? {}) as Record<string, unknown>;
          const remoteSessionId = typeof next.session_id === 'string' ? next.session_id.trim() : '';
          const localSessionId = getActiveSessionId();
          if (!remoteSessionId || !localSessionId) return;
          if (remoteSessionId.startsWith('revoked_ban_')) {
            triggerBannedNotice(
              'Account banned after reaching 3 of 3 concurrent device warnings.',
              3,
              authUser.id
            );
            return;
          }
          if (remoteSessionId.startsWith('revoked_')) {
            triggerSessionReplaced(
              'Your session was signed out by an administrator. Please sign in again.'
            );
            return;
          }
          // Chief (Owner) & Co-Chief (Co-owner) are exempt from single-device displacement
          const currentRoleTier = resolveUserRoleTier(
            profile,
            siteSettings.branding.roleDirectory
          );
          if (isDeviceWarningImmuneTier(currentRoleTier)) {
            return;
          }
          // Ignore echoes of our own recent session IDs or events arriving mid-registration
          if (
            isSessionRegistrationInFlight() ||
            remoteSessionId === localSessionId ||
            isOwnRecentSessionId(remoteSessionId)
          ) {
            return;
          }
          triggerSessionReplaced(
            'You were signed out because your account was logged in on another device.'
          );
        }
      )
      .subscribe();

    return () => {
      void supabase.removeChannel(channel);
    };
  }, [authUser, profile, siteSettings.branding.roleDirectory, triggerBannedNotice, triggerSessionReplaced]);

  // Live user interaction & inactivity presence tracker + single-device heartbeat validation
  useEffect(() => {
    if (!authUser || !isSupabaseConfigured) return;

    let disposed = false;
    let isCurrentlyActive = document.visibilityState === 'visible';
    let lastInteractionMs = Date.now();
    let lastMouseMoveMs = 0;
    let idleTimer: number | null = null;
    const tabId = createTabId();

    setActivePrivateCacheUser(authUser.id);

    // Cross-tab BroadcastChannel listener so displaced session logs out all tabs immediately
    let hbChannel: BroadcastChannel | null = null;
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        hbChannel = new BroadcastChannel(HEARTBEAT_BROADCAST_CHANNEL);
        hbChannel.onmessage = (evt) => {
          const msg = evt.data as { type?: string; uid?: string } | null;
          if (!disposed && msg?.type === 'session_replaced' && msg.uid === authUser.id) {
            triggerSessionReplaced(
              'You were signed out because your account was logged in on another device or signed out.'
            );
          }
        };
      } catch {
        hbChannel = null;
      }
    }

    const pushPresence = (
      presence: 'active' | 'inactive',
      keepalive = false,
      forceClaim = false
    ) => {
      if (disposed || isSessionRegistrationInFlight()) return;
      if (
        !forceClaim &&
        !keepalive &&
        !tryAcquireHeartbeatLease(authUser.id, tabId, { forceClaim: false })
      ) {
        return;
      }
      if (forceClaim) {
        tryAcquireHeartbeatLease(authUser.id, tabId, { forceClaim: true });
      }
      void sendSessionHeartbeat(authUser, presence, { keepalive }).then((status) => {
        if (!disposed && status === 'replaced') {
          broadcastHeartbeatEvent({ type: 'session_replaced', uid: authUser.id });
          triggerSessionReplaced(
            'You were signed out because your account was logged in on another device or signed out.'
          );
        }
      });
    };

    const scheduleIdleTimer = () => {
      if (idleTimer !== null) {
        window.clearTimeout(idleTimer);
      }
      idleTimer = window.setTimeout(() => {
        if (disposed) return;
        if (isCurrentlyActive) {
          isCurrentlyActive = false;
          pushPresence('inactive');
        }
      }, USER_INACTIVE_TIMEOUT_MS);
    };

    const markUserInteracting = () => {
      const now = Date.now();
      lastInteractionMs = now;
      if (document.visibilityState !== 'visible') return;
      scheduleIdleTimer();
      if (!isCurrentlyActive) {
        isCurrentlyActive = true;
        pushPresence('active', false, true);
      }
    };

    const onMouseMove = () => {
      const now = Date.now();
      if (now - lastMouseMoveMs < 2_000) return;
      lastMouseMoveMs = now;
      markUserInteracting();
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        if (idleTimer !== null) {
          window.clearTimeout(idleTimer);
          idleTimer = null;
        }
        if (isCurrentlyActive) {
          isCurrentlyActive = false;
          pushPresence('inactive', true);
        }
      } else {
        lastInteractionMs = Date.now();
        isCurrentlyActive = true;
        scheduleIdleTimer();
        pushPresence('active', false, true);
      }
    };

    const onPageHide = () => {
      isCurrentlyActive = false;
      releaseHeartbeatLease(authUser.id, tabId);
      pushPresence('inactive', true);
    };

    if (isCurrentlyActive) {
      tryAcquireHeartbeatLease(authUser.id, tabId, { forceClaim: true });
      scheduleIdleTimer();
    }

    const heartbeatInterval = window.setInterval(() => {
      if (disposed || document.visibilityState !== 'visible') return;
      const idleMs = Date.now() - lastInteractionMs;
      if (idleMs >= USER_INACTIVE_TIMEOUT_MS) {
        if (isCurrentlyActive) {
          isCurrentlyActive = false;
          pushPresence('inactive');
        }
        return;
      }
      if (isCurrentlyActive) {
        pushPresence('active');
      }
    }, SESSION_HEARTBEAT_INTERVAL_MS);

    const interactionEvents: Array<keyof WindowEventMap> = [
      'pointerdown',
      'keydown',
      'touchstart',
      'scroll',
      'wheel',
      'focus',
    ];
    interactionEvents.forEach((evt) =>
      window.addEventListener(evt, markUserInteracting, { passive: true })
    );
    window.addEventListener('mousemove', onMouseMove, { passive: true });
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pagehide', onPageHide);

    return () => {
      disposed = true;
      releaseHeartbeatLease(authUser.id, tabId);
      if (hbChannel) {
        try {
          hbChannel.close();
        } catch {
          // Ignore close errors
        }
      }
      if (idleTimer !== null) {
        window.clearTimeout(idleTimer);
      }
      window.clearInterval(heartbeatInterval);
      interactionEvents.forEach((evt) =>
        window.removeEventListener(evt, markUserInteracting)
      );
      window.removeEventListener('mousemove', onMouseMove);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('pagehide', onPageHide);
    };
  }, [authUser, triggerSessionReplaced]);

  const loginWithGoogle = useCallback(async () => {
    await signInWithGoogleAccount();
  }, []);

  const loginWithEmail = useCallback(async (email: string, password: string) => {
    await signInWithEmail(email, password);
  }, []);

  const registerWithEmail = useCallback(
    async (email: string, password: string, displayName: string) => {
      const result = await signUpWithEmail(email, password, displayName, langRef.current);
      return { needsEmailConfirmation: result.needsEmailConfirmation };
    },
    []
  );

  const logout = useCallback(async () => {
    const current = authUserRef.current;
    authSeqRef.current += 1;
    authUserRef.current = null;
    hydratingForUidRef.current = null;
    sessionRegisteredForUidRef.current = null;
    const logoutVersion = authSeqRef.current;
    await logoutDeviceSession(current);
    if (authSeqRef.current !== logoutVersion || authUserRef.current) return;
    invalidatePlaybackUrlCache();
    clearAllPrivateCaches();
    await signOutAccount();
    if (authUserRef.current) return;
    setAuthUser(null);
    setProfile(null);
    setProfileSyncError(null);
    setCreatorRequest(null);
    setActivity(loadGuestActivity());
    setWallet(createEmptyWallet('guest'));
    setCoinTransactions([]);
    setEpisodeUnlocks([]);
  }, []);

  const sendVerification = useCallback(async () => {
    const email = authUserRef.current?.email ?? profile?.email;
    if (!email) {
      throw new Error('No email address is attached to this account.');
    }
    await resendVerificationEmail(email);
  }, [profile?.email]);

  const refreshVerificationStatus = useCallback(async () => {
    const generation = authSeqRef.current;
    const { data } = await supabase.auth.getUser();
    if (data.user && generation === authSeqRef.current && data.user.id === authUserRef.current?.id) {
      authUserRef.current = data.user;
      setAuthUser(data.user);
      return isAccountVerified(data.user);
    }
    return false;
  }, []);

  const updateProfile = useCallback(
    async (updates: {
      displayName: string;
      bio: string;
      preferredLanguage: LanguageCode;
      preferredFormat?: PlaybackFormat;
      avatarUrl?: string | null;
    }) => {
      if (!authUser) throw new Error('You must be signed in to update your profile.');
      const trimmedName = updates.displayName.trim();
      const trimmedBio = updates.bio.trim();
      await updateUserProfileRecord(authUser.id, {
        displayName: trimmedName,
        bio: trimmedBio,
        preferredLanguage: updates.preferredLanguage,
        preferredFormat: updates.preferredFormat,
        avatarUrl: updates.avatarUrl,
      });
      if (authUserRef.current?.id !== authUser.id) return;
      setLang(updates.preferredLanguage);
      setProfile((prev) =>
        prev
          ? {
              ...prev,
              displayName: trimmedName,
              bio: trimmedBio,
              preferredLanguage: updates.preferredLanguage,
              preferredFormat: updates.preferredFormat ?? prev.preferredFormat,
              avatarInitials: computeInitials(trimmedName),
              avatarUrl: updates.avatarUrl !== undefined ? updates.avatarUrl : prev.avatarUrl,
            }
          : prev
      );
      if (updates.preferredFormat) {
        syncGuest({ preferredFormat: updates.preferredFormat });
      }
    },
    [authUser, setLang, syncGuest]
  );

  const setPreferredFormat = useCallback(
    async (format: PlaybackFormat) => {
      syncGuest({ preferredFormat: format });
      setProfile((prev) => (prev ? { ...prev, preferredFormat: format } : prev));
      if (authUser) {
        try {
          await updateUserPreferredFormat(authUser.id, format);
        } catch (err) {
          console.warn('Could not persist preferredFormat to Supabase:', err);
        }
      }
    },
    [authUser, syncGuest]
  );

  const deleteAccount = useCallback(async () => {
    const current = authUserRef.current;
    if (!current) return;
    authSeqRef.current += 1;
    authUserRef.current = null;
    hydratingForUidRef.current = null;
    sessionRegisteredForUidRef.current = null;
    walletSyncRef.current.invalidateScope();
    unlockGuardRef.current.invalidate();
    dailyUnlockInFlightRef.current.clear();
    reconcileAbortRef.current?.abort();
    reconcileAbortRef.current = null;
    await logoutDeviceSession(current);
    await deleteCreatorRequestForAccount(current.id).catch(() => undefined);
    await deleteAccountAndData(current);
    if (authUserRef.current) return;
    setAuthUser(null);
    setProfile(null);
    setProfileSyncError(null);
    setCreatorRequest(null);
    setActivity(loadGuestActivity());
    setWallet(createEmptyWallet('guest'));
    setWalletSyncError(null);
    setPendingPaymentChecking(false);
    setCoinTransactions([]);
    setEpisodeUnlocks([]);
  }, []);

  const buyStarPack = useCallback(
    async (coinPackage: CoinPackage, recheckOnly = false) => {
      const requestUser = authUserRef.current ?? authUser;
      if (!requestUser) throw new Error('Sign in before checkout.');
      const result = await withCheckout(requestUser.id, () => purchaseStarPack(requestUser, coinPackage, {
        name: profile?.displayName,
        email: profile?.email ?? requestUser?.email ?? undefined,
      }, recheckOnly), () => {
        if (authUserRef.current?.id === requestUser.id && loadPendingPaymentRefs(requestUser.id).length)
          window.dispatchEvent(new Event('dt:verify-wallet'));
      });
      if (!requestUser || authUserRef.current?.id !== requestUser.id ||
          (result.wallet && result.wallet.uid !== requestUser.id)) {
        throw new Error('Account changed. Check the original wallet before paying again.');
      }
      if (result.cancelled) {
        throw new CheckoutCancelled();
      }
      if (!result.ok || !result.wallet) {
        throw new Error(result.error ?? 'Payment verification failed.');
      }

      if (walletSyncRef.current.applyConfirmedMutation(requestUser.id, result.wallet)) {
        setWallet(result.wallet);
        setWalletSyncError(null);
      }
      setWalletMode(result.mode);
      if (result.transaction) {
        setCoinTransactions((prev) => [
          result.transaction!,
          ...prev.filter((t) => t.id !== result.transaction!.id),
        ]);
      }
      removePendingPaymentRef(requestUser.id, {
        paymentId: result.paymentId,
        packageId: coinPackage.id,
      });
      broadcastWalletInvalidation(requestUser.id, 'post_checkout', tabIdRef.current);

      const baseCoins = Math.max(0, Math.floor(coinPackage.coins));
      const bonusCoins = Math.max(0, Math.floor(coinPackage.bonusCoins));
      const totalCoins = baseCoins + bonusCoins;
      const receipt: CoinCheckoutReceipt = {
        provider: checkoutGateway.id,
        receiptId: result.paymentId ?? result.transaction?.id ?? `receipt_${Date.now()}`,
        packageId: coinPackage.id,
        packageName: coinPackage.name,
        baseCoins,
        bonusCoins,
        coinsCredited: totalCoins,
        totalCoins,
        priceInr: Math.max(0, coinPackage.priceInr),
        isSimulated: false,
        completedAt: Date.now(),
        message: result.alreadyProcessed
          ? 'This payment was already processed and credited to your wallet.'
          : `Payment verified — credited ${totalCoins} Stars to your wallet.`,
      };

      return {
        receipt,
        wallet: result.wallet,
        transaction: result.transaction,
      };
    },
    [authUser, profile?.displayName, profile?.email]
  );

  const unlockEpisodeWithCoins = useCallback(
    async (episode: Episode, story?: Story | null, confirmedPrice?: number) => {
      const requestUser = authUserRef.current ?? authUser;
      const effectivePrice = resolveEffectiveEpisodePrice(episode, story);
      if (!requestUser) {
        return {
          unlocked: false,
          effectivePrice,
          error:
            langRef.current === 'hi'
              ? 'स्टार्स से एपिसोड अनलॉक करने के लिए पहले साइन इन करें।'
              : 'Sign in first to unlock episodes with stars.',
        };
      }

      return unlockGuardRef.current.run(requestUser.id, episode.id, async () => {
        const result = await unlockEpisodeWithCoinsApi(requestUser, episode, story, {
          expectedPriceCoins: confirmedPrice ?? effectivePrice,
        });
        if (
          authUserRef.current?.id !== requestUser.id ||
          (result.wallet && result.wallet.uid !== requestUser.id) ||
          (result.unlock && result.unlock.uid !== requestUser.id)
        ) {
          return {
            unlocked: false,
            effectivePrice,
            error: 'Account changed. Refresh your wallet.',
          };
        }

        if (result.ok) {
          if (result.wallet && walletSyncRef.current.applyConfirmedMutation(requestUser.id, result.wallet)) {
            setWallet(result.wallet);
            setWalletSyncError(null);
          }
          setWalletMode(result.mode);
          if (result.transaction) {
            setCoinTransactions((prev) => [
              result.transaction!,
              ...prev.filter((t) => t.id !== result.transaction!.id),
            ]);
          }
          if (result.unlock) {
            setEpisodeUnlocks((prev) => {
              const next = [
                result.unlock!,
                ...prev.filter((u) => u.episodeId.trim() !== result.unlock!.episodeId.trim()),
              ];
              try {
                localStorage.setItem(`dhruv_tales_unlocks_${requestUser.id}`, JSON.stringify(next));
              } catch {
                // Ignore storage quota errors
              }
              return next;
            });
          } else if (result.alreadyUnlocked) {
            void loadWalletForUser(requestUser, { reason: 'post_unlock', force: true });
          }
          if (!result.freeEpisode) {
            broadcastWalletInvalidation(requestUser.id, 'post_unlock', tabIdRef.current);
          }
          return {
            unlocked: true,
            alreadyUnlocked: result.alreadyUnlocked,
            effectivePrice: result.unlock?.pricePaidCoins ?? (result.freeEpisode ? 0 : effectivePrice),
            unlock: result.unlock,
            wallet: result.wallet,
          };
        }

        // Uncertain network/gateway outcome: reconcile ONCE via authoritative wallet read
        // instead of retrying a spending mutation blindly.
        if (result.pendingVerification) {
          try {
            const read = await loadWalletForUser(requestUser, {reason:'post_unlock',force:true});
            const refreshed = read?.accepted ? read.data : undefined;
            if (authUserRef.current?.id === requestUser.id && refreshed && refreshed.unlocksOk !== false) {
              const existingUnlock = refreshed.unlocks.find(
                (u) => u.uid === requestUser.id && u.episodeId.trim() === episode.id.trim()
              );
              if (existingUnlock) {
                broadcastWalletInvalidation(requestUser.id, 'post_unlock', tabIdRef.current);
                return {
                  unlocked: true,
                  alreadyUnlocked: true,
                  reconciled: true,
                  effectivePrice,
                  unlock: existingUnlock,
                  wallet: refreshed.wallet,
                };
              }
            }
          } catch {
            // Preserve pendingVerification error below without re-spending
          }
          return {
            unlocked: false,
            effectivePrice,
            pendingVerification: true,
            error:
              langRef.current === 'hi'
                ? 'नेटवर्क रुकावट के कारण अनलॉक की पुष्टि लंबित है। दोबारा भुगतान से पहले वॉलेट जाँच लें।'
                : 'Connection interrupted while confirming unlock. Please check your wallet before retrying.',
          };
        }

        if (result.insufficientBalance) {
          // Keep displayed balance synchronized if server reported a different authoritative balance
          void loadWalletForUser(requestUser, { reason: 'post_unlock', staleAfterMs: 0, force: true });
          return {
            unlocked: false,
            effectivePrice: result.requiredCoins ?? effectivePrice,
            error: result.error,
            insufficientBalance: true,
            requiredCoins: result.requiredCoins,
            currentBalance: result.currentBalance,
            shortfall: result.shortfall,
          };
        }

        if (result.priceChanged) {
          return {
            unlocked: false,
            effectivePrice: result.serverPrice ?? effectivePrice,
            error: result.error,
            priceChanged: true,
            serverPrice: result.serverPrice,
            requiredCoins: result.requiredCoins,
          };
        }

        return {
          unlocked: false,
          effectivePrice,
          error: result.error,
        };
      });
    },
    [authUser, loadWalletForUser]
  );

  const isEpisodeCoinUnlocked = useCallback(
    (episodeId: string) => episodeUnlocks.some((u) => u.episodeId.trim() === episodeId.trim()),
    [episodeUnlocks]
  );

  // Lifecycle & cross-tab wallet synchronization (event-driven, freshness-throttled, zero idle polling)
  useEffect(() => {
    if (!authUser || typeof window === 'undefined') return;
    const uid = authUser.id;

    const triggerLifecycleRefresh = (reason: WalletRefreshReason, force = false) => {
      if (authUserRef.current?.id !== uid) return;
      if (!force && isCheckingOut(uid)) return;
      if (startPendingCheck()) return;
      void loadWalletForUser(authUserRef.current, {
        reason,
        staleAfterMs: force ? 0 : WALLET_LIFECYCLE_STALE_MS,
        force,
      });
    };

    const onFocus = () => triggerLifecycleRefresh('focus');
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        triggerLifecycleRefresh('visibility');
      }
    };
    const onPageShow = () => triggerLifecycleRefresh('pageshow');
    const onOnline = () => triggerLifecycleRefresh('online');

    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pageshow', onPageShow);
    window.addEventListener('online', onOnline);

    let channel: BroadcastChannel | null = null;
    try {
      if (typeof BroadcastChannel !== 'undefined') {
        channel = new BroadcastChannel(WALLET_BROADCAST_CHANNEL);
        channel.onmessage = (event: MessageEvent) => {
          if (isValidWalletInvalidationMessage(event.data, uid, tabIdRef.current)) {
            triggerLifecycleRefresh('cross_tab', true);
          }
        };
      }
    } catch {
      channel = null;
    }

    const onStorage = (event: StorageEvent) => {
      if (event.key !== WALLET_INVALIDATION_STORAGE_KEY || !event.newValue) return;
      try {
        const parsed = JSON.parse(event.newValue);
        if (isValidWalletInvalidationMessage(parsed, uid, tabIdRef.current)) {
          triggerLifecycleRefresh('cross_tab', true);
        }
      } catch {
        // Ignore malformed cross-tab messages
      }
    };
    window.addEventListener('storage', onStorage);

    // Reuse the normal guarded wallet read. A pending order bypasses the
    // idle freshness window, even if checkout disappeared before its callback.
    let lastCheck = 0;
    const startPendingCheck = () => {
      if (authUserRef.current?.id !== uid) return false;
      if (isCheckingOut(uid) || reconcileAbortRef.current) return true;
      const refs = loadPendingPaymentRefs(uid).filter(r => r.paymentId || r.orderId);
      if (!refs.length || Date.now() - lastCheck < 2000) return false;
      const controller = new AbortController();
      reconcileAbortRef.current = controller;
      const active = () => !controller.signal.aborted && authUserRef.current?.id === uid;
      setPendingPaymentChecking(true);
      void (async () => {
        try {
          await reconcileWalletOrders({
            uid, signal:controller.signal,
            pending: () => active() ? loadPendingPaymentRefs(uid).filter(r => r.paymentId || r.orderId) : [],
            read: async () => {
              const read = await loadWalletForUser(authUser, {reason:'reconcile_payment', force:true});
              return active() && read?.accepted ? read.data : undefined;
            },
            confirmed: item => {
              removePendingPaymentRef(uid, {paymentId:item.paymentId,orderId:item.orderId});
              broadcastWalletInvalidation(uid, 'reconcile_payment', tabIdRef.current);
            },
          });
        } finally {
          if (reconcileAbortRef.current === controller) {
            reconcileAbortRef.current = null;
            lastCheck = Date.now();
            setPendingPaymentChecking(false);
          }
        }
      })();
      return true;
    };
    window.addEventListener('dt:verify-wallet', startPendingCheck);
    startPendingCheck();

    return () => {
      window.removeEventListener('dt:verify-wallet', startPendingCheck);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pageshow', onPageShow);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('storage', onStorage);
      channel?.close();
      reconcileAbortRef.current?.abort();
      reconcileAbortRef.current = null;
      setPendingPaymentChecking(false);
    };
  }, [authUser, loadWalletForUser]);

  // Flush any offline-queued listening progress through the shared serialized writer
  useEffect(() => {
    if (!authUser || typeof window === 'undefined') return;
    const scopeId = buildProgressScopeId(authUser.id);
    const flushPendingQueue = () => {
      if (!progressWriterRef.current) return;
      void progressWriterRef.current.flushPending(scopeId, authUser.id);
    };
    flushPendingQueue();
    const onOnline = () => {
      flushPendingQueue();
    };
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, [authUser]);

  const saveProgress = useCallback(
    async (
      entry: Omit<ListeningHistoryEntry, 'id' | 'userId' | 'updatedAt'>,
      options?: {
        syncCloud?: boolean;
        attemptId?: number;
        writeSeq?: number;
        scopeId?: string;
        isReplay?: boolean;
      }
    ): Promise<boolean> => {
      const activeUser = authUserRef.current;
      const uid = activeUser?.id ?? 'guest';
      const currentScopeId = buildProgressScopeId(activeUser?.id ?? null);
      const scopeId = options?.scopeId || currentScopeId;
      // Drop stale writes targeting a previous account after sign-out/account switch
      if (scopeId !== currentScopeId) {
        return false;
      }

      const now = Date.now();
      const attemptId =
        typeof options?.attemptId === 'number' && options.attemptId > 0
          ? Math.floor(options.attemptId)
          : 1;
      const writeSeq =
        typeof options?.writeSeq === 'number' && options.writeSeq > 0
          ? Math.floor(options.writeSeq)
          : 0;

      const accepted = writeTrackerRef.current.register({
        scopeId,
        episodeId: entry.episodeId,
        attemptId,
        seq: writeSeq,
        updatedAt: now,
        completed: Boolean(entry.completed),
      });
      if (!accepted) {
        return true;
      }

      const id = `${uid}_${entry.episodeId}`.slice(0, 128);
      const localEntry: ListeningHistoryEntry = {
        ...entry,
        completed: Boolean(entry.completed),
        id,
        userId: uid,
        updatedAt: now,
      };

      const nextHistory = [
        localEntry,
        ...activityRef.current.history.filter((h) => h.episodeId !== entry.episodeId),
      ].sort((a, b) => b.updatedAt - a.updatedAt);

      syncGuest({ history: nextHistory });

      const shouldSyncCloud = options?.syncCloud !== false;
      if (activeUser && shouldSyncCloud && progressWriterRef.current) {
        const snap = normalizeProgressSnapshot({
          scopeId,
          storyId: entry.storyId,
          storyOwnerUid: entry.storyOwnerUid,
          episodeId: entry.episodeId,
          episodeNumber: entry.episodeNumber,
          positionSec: entry.positionSec,
          durationSec: entry.durationSec,
          completed: Boolean(entry.completed),
          updatedAt: now,
          attemptId,
          seq: writeSeq > 0 ? writeSeq : undefined,
          snapshotId: createProgressSnapshotId(),
          sessionEpoch: progressWriterRef.current.sessionEpoch,
          isReplay: Boolean(options?.isReplay),
        });

        const result = await progressWriterRef.current.enqueue({
          userId: activeUser.id,
          snapshot: snap,
          source: 'live',
        });

        if (!result.ok && result.status === 'failed') {
          console.warn('Could not persist listening progress (queued for retry):', result.error);
          return false;
        }
        return result.ok;
      }
      return true;
    },
    [syncGuest]
  );

  const toggleBookmark = useCallback(
    async (targetType: BookmarkTargetType, targetId: string): Promise<boolean> => {
      const uid = authUser?.id ?? 'guest';

      // Guard: creators can never follow/subscribe to their own channel
      if (targetType === 'creator_follow' && authUser?.id) {
        const targetCreator = creatorsRef.current.find((c) => c.id === targetId);
        if (targetCreator?.ownerUid && targetCreator.ownerUid === authUser.id) {
          return false;
        }
      }

      const { currentlyActive, nextActive, nextBookmarks } = computeBookmarkToggle(
        activityRef.current.bookmarks,
        uid,
        targetType,
        targetId
      );

      syncGuest({ bookmarks: nextBookmarks });

      if (authUser) {
        try {
          await toggleBookmarkInSupabase(authUser.id, targetType, targetId, currentlyActive);
        } catch (err) {
          console.warn('Could not persist bookmark toggle:', err);
          // Revert optimistic local state if the server rejected the write (e.g. self-follow guard)
          syncGuest({
            bookmarks: computeBookmarkToggle(
              activityRef.current.bookmarks,
              uid,
              targetType,
              targetId
            ).nextBookmarks,
          });
          return currentlyActive;
        }
      }

      return nextActive;
    },
    [authUser, syncGuest]
  );

  const isBookmarked = useCallback(
    (targetType: BookmarkTargetType, targetId: string) =>
      activity.bookmarks.some((b) => b.targetType === targetType && b.targetId === targetId),
    [activity.bookmarks]
  );

  const claimDailyUnlock = useCallback(
    async (storyId: string, episodeId: string): Promise<DailyUnlockEntry | undefined> => {
      if (!economySettings.dailyFreeEnabled) return undefined;
      const uid = authUserRef.current?.id ?? 'guest';
      const trimmedEpId = episodeId.trim();
      const flightKey = `${uid}|${trimmedEpId}`;

      // Do not consume a daily allowance for an already purchased or already daily-unlocked episode
      const existingDaily = activityRef.current.dailyUnlocks.find(
        (u) => u.episodeId.trim() === trimmedEpId
      );
      if (existingDaily) return existingDaily;
      if (episodeUnlocksRef.current.some((u) => u.episodeId.trim() === trimmedEpId)) {
        return undefined;
      }
      if (dailyUnlockInFlightRef.current.has(flightKey)) {
        return undefined;
      }

      dailyUnlockInFlightRef.current.add(flightKey);
      try {
        const targetEp =
          episodesRef.current.find((e) => e.id === episodeId) ??
          (await ensureEpisodeLoaded(episodeId));
        const targetStory =
          storiesRef.current.find((s) => s.id === storyId) ??
          (await ensureStoryLoaded(storyId));
        if (targetEp && resolveEffectiveEpisodePrice(targetEp, targetStory ?? undefined) === 0) {
          return undefined;
        }

        const remaining = getRemainingDailyUnlocks(
          activityRef.current.dailyUnlocks,
          economySettings
        );
        if (remaining <= 0) return undefined;

        const unlockDate = getTodayDateKey();
        const id = `${uid}_${episodeId}`.slice(0, 128);
        const localEntry: DailyUnlockEntry = {
          id,
          userId: uid,
          storyId,
          episodeId,
          unlockDate,
          createdAt: Date.now(),
        };

        // Only the server can grant an authenticated daily entitlement.
        if (authUserRef.current) {
          const granted = await recordDailyUnlock(uid, storyId, episodeId, unlockDate);
          if (!granted || authUserRef.current?.id !== uid) return undefined;
          Object.assign(localEntry, granted);
        }
        syncGuest({dailyUnlocks:[localEntry,
          ...activityRef.current.dailyUnlocks.filter(u => u.episodeId !== episodeId)]});
        return localEntry;
      } finally {
        dailyUnlockInFlightRef.current.delete(flightKey);
      }
    },
    [economySettings, ensureEpisodeLoaded, ensureStoryLoaded, syncGuest]
  );

  const recordUserChoice = useCallback(
    async (entry: Omit<UserChoiceEntry, 'id' | 'userId' | 'chosenAt'>) => {
      const uid = authUser?.id ?? 'guest';
      const id = `${uid}_${entry.storyId}_${entry.episodeId}`.slice(0, 128);
      const localEntry: UserChoiceEntry = {
        ...entry,
        id,
        userId: uid,
        chosenAt: Date.now(),
      };
      const nextChoices = [
        ...activityRef.current.userChoices.filter((c) => c.id !== id),
        localEntry,
      ];
      syncGuest({ userChoices: nextChoices });

      if (authUser) {
        try {
          await saveUserChoice(authUser.id, entry);
        } catch (err) {
          console.warn('Could not persist interactive choice:', err);
        }
      }
    },
    [authUser, syncGuest]
  );

  const pruneStoryChoicesFromEpisode = useCallback(
    async (storyId: string, fromEpisodeId: string) => {
      const storyChoices = activityRef.current.userChoices
        .filter((c) => c.storyId === storyId)
        .sort((a, b) => a.chosenAt - b.chosenAt);
      const idx = storyChoices.findIndex((c) => c.episodeId === fromEpisodeId);
      if (idx < 0) return;

      const toRemove = storyChoices.slice(idx);
      const removeIds = new Set(toRemove.map((c) => c.id));
      const nextChoices = activityRef.current.userChoices.filter((c) => !removeIds.has(c.id));
      syncGuest({ userChoices: nextChoices });

      if (authUser) {
        try {
          await deleteUserChoices(toRemove.map((c) => c.id));
        } catch (err) {
          console.warn('Could not prune interactive choices:', err);
        }
      }
    },
    [authUser, syncGuest]
  );

  const resetStoryChoices = useCallback(
    async (storyId: string) => {
      const toRemove = activityRef.current.userChoices.filter((c) => c.storyId === storyId);
      if (toRemove.length === 0) return;
      const nextChoices = activityRef.current.userChoices.filter((c) => c.storyId !== storyId);
      syncGuest({ userChoices: nextChoices });

      if (authUser) {
        try {
          await deleteUserChoices(toRemove.map((c) => c.id));
        } catch (err) {
          console.warn('Could not reset interactive choices:', err);
        }
      }
    },
    [authUser, syncGuest]
  );

  const getStoryChoices = useCallback(
    (storyId: string) =>
      activity.userChoices
        .filter((c) => c.storyId === storyId)
        .sort((a, b) => a.chosenAt - b.chosenAt),
    [activity.userChoices]
  );

  const submitCreatorRequest = useCallback(
    async (form: {
      studioName: string;
      handle: string;
      language: ContentLanguage;
      pitch: string;
      sampleLink?: string;
    }) => {
      if (!authUser || !profile) {
        throw new Error('Sign in before applying to become a creator.');
      }
      const created = await submitCreatorRequestToSupabase(profile, form);
      setCreatorRequest(created);
      return created;
    },
    [authUser, profile]
  );

  const refreshVersion = useRef(0);
  const refreshProfileAndRequest = useCallback(async () => {
    const version = ++refreshVersion.current;
    const generation = authSeqRef.current;
    const current = authUserRef.current;
    if (!current) return;
    const stillCurrent = () => generation === authSeqRef.current &&
      version === refreshVersion.current && authUserRef.current?.id === current.id;
    const [syncResult, req] = await Promise.all([
      syncUserProfileDetailed(current, langRef.current).catch((err) => ({
        profile: buildFallbackUserProfile(current, langRef.current),
        fromFallback: true,
        error: err instanceof Error ? err.message : 'Unable to refresh profile.',
      })),
      fetchMyCreatorRequest(current.id).catch(() => null),
    ]);

    if (!stillCurrent()) return;
    let resolvedProfile = syncResult.profile;
    let nextSyncError: string | null = syncResult.fromFallback ? (syncResult.error || "Profile verification pending") : null;

    if (syncResult.fromFallback) {
      const regResult = await registerDeviceSession(current, { forceNewSessionId: false }).catch(
        () => null
      );
      if (!stillCurrent()) return;
      if (regResult?.status === 'banned') {
        triggerBannedNotice(regResult.reason, regResult.warningCount ?? 3, current.id);
        return;
      }
      if (regResult?.profile) {
        resolvedProfile = regResult.profile;
        nextSyncError = null;
      } else {
        const cachedProfile = loadCachedProfileForUser(current.id);
        if (cachedProfile) {
          resolvedProfile = cachedProfile;
        }
      }
    }

    if (resolvedProfile.banned || resolvedProfile.isDisabled) {
      triggerBannedNotice(
        resolvedProfile.banReason,
        resolvedProfile.warningCount ?? 3,
        current.id
      );
      return;
    }

    if (!nextSyncError) {
      saveCachedProfileForUser(resolvedProfile);
    }

    setProfile(resolvedProfile);
    setProfileSyncError(nextSyncError);
    setCreatorRequest(req);
  }, [triggerBannedNotice]);

  // Auto-refresh profile when the user returns to this tab or regains internet connectivity
  const lastFocusRefreshRef = useRef<number>(0);
  useEffect(() => {
    if (!authUser || !isSupabaseConfigured || typeof window === 'undefined') return;

    const handleReturnToTab = () => {
      if (document.visibilityState === 'hidden') return;
      const now = Date.now();
      if (now - lastFocusRefreshRef.current < 15_000) return;
      lastFocusRefreshRef.current = now;
      void refreshProfileAndRequest();
    };

    const handleBackOnline = () => {
      lastFocusRefreshRef.current = Date.now();
      void refreshProfileAndRequest();
      void refreshCatalog();
    };

    window.addEventListener('focus', handleReturnToTab);
    window.addEventListener('online', handleBackOnline);
    document.addEventListener('visibilitychange', handleReturnToTab);
    return () => {
      window.removeEventListener('focus', handleReturnToTab);
      window.removeEventListener('online', handleBackOnline);
      document.removeEventListener('visibilitychange', handleReturnToTab);
    };
  }, [authUser, refreshProfileAndRequest, refreshCatalog]);

  const dailyUnlocksRemaining = getRemainingDailyUnlocks(activity.dailyUnlocks, economySettings);

  return (
    <AppDataContext.Provider
      value={{
        authUser,
        firebaseUser: authUser,
        profile,
        profileSyncError,
        authReady,
        recoveryUid,
        finishRecovery: () => { clearPendingRecovery(); setRecoveryUid(null); },
        isVerifiedUser,
        creatorRequest,
        deviceWarning,
        accountBanned,
        sessionReplaced,
        dismissDeviceWarning,
        dismissAccountBanned,
        dismissSessionReplaced,
        loginWithGoogle,
        loginWithEmail,
        registerWithEmail,
        logout,
        sendVerification,
        refreshVerificationStatus,
        updateProfile,
        preferredFormat,
        setPreferredFormat,
        deleteAccount,
        submitCreatorRequest,
        refreshProfileAndRequest,
        categories,
        creators,
        stories,
        episodes,
        genreCounts,
        catalogLoading,
        catalogSource,
        catalogError,
        refreshCatalog,
        upsertStories,
        upsertEpisodes,
        ensureStoryLoaded,
        ensureEpisodeLoaded,
        siteSettings,
        refreshSiteSettings,
        applyLocalSiteSettings,
        wallet,
        coinTransactions,
        episodeUnlocks,
        coinPackages,
        economySettings,
        walletLoading,
        walletMode,
        walletSyncError,
        pendingPaymentChecking,
        refreshWallet,
        applyWalletUpdate,
        buyStarPack,
        unlockEpisodeWithCoins,
        isEpisodeCoinUnlocked,
        history: activity.history,
        bookmarks: activity.bookmarks,
        dailyUnlocks: activity.dailyUnlocks,
        userChoices: activity.userChoices,
        dailyUnlocksRemaining,
        saveProgress,
        toggleBookmark,
        isBookmarked,
        claimDailyUnlock,
        recordUserChoice,
        pruneStoryChoicesFromEpisode,
        resetStoryChoices,
        getStoryChoices,
      }}
    >
      {children}
    </AppDataContext.Provider>
  );
};

export function useAppData(): AppDataContextValue {
  const ctx = useContext(AppDataContext);
  if (!ctx) {
    throw new Error('useAppData must be used within AppDataProvider');
  }
  return ctx;
}
