import { ActionGate, RequestScope } from '../utils/requestScope';
import {PaymentRecoveryPanel} from '../components/PaymentRecoveryPanel';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  BadgeCheck,
  Ban,
  BarChart3,
  BookOpen,
  CheckCircle2,
  ClipboardList,
  Copy,
  FolderKanban,
  Gift,
  Globe,
  HardDrive,
  Layers,
  LogOut,
  Minus,
  MonitorSmartphone,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  ScrollText,
  Search,
  Settings,
  ShieldCheck,
  Star,
  Trash2,
  Tv,
  UserCheck,
  Users,
  Wallet,
  X,
} from 'lucide-react';
import { AdminAnalyticsPanel } from '../components/admin/AdminAnalyticsPanel';
import {
  AdminCreatorEditorModal,
  AdminEpisodeEditorModal,
  AdminStoryEditorModal,
  AdminUserEditModal,
} from '../components/admin/AdminContentManagers';
import { AdminLaunchCleanupPanel } from '../components/admin/AdminLaunchCleanupPanel';
import { AdminSiteSettingsPanel } from '../components/admin/AdminSiteSettingsPanel';
import { AdminStorageDashboard } from '../components/admin/AdminStorageDashboard';
import { useAudioPlayer } from '../hooks/useAudioPlayer';
import { useAppData } from '../hooks/useAuthAndActivity';
import { DEFAULT_SITE_SETTINGS } from '../services/siteSettings/siteSettingsPure';
import {
  hasAnyUnavailableEpisodeMedia,
  isMediaRefUnavailable,
  MEDIA_UNAVAILABLE_SHORT,
} from '../utils/mediaAvailability';
import { useLanguage } from '../hooks/useLanguage';
import { adminAdjustWalletViaApi, updatePricingViaApi } from '../services/coins/coinService';
import {
  adminDeleteCreatorCms,
  adminRestoreEpisode,
  adminRestoreStory,
  adminSaveSiteSettings,
  adminSoftDeleteEpisode,
  adminSoftDeleteStory,
} from '../services/supabase/adminCmsService';
import { sanitizeRewardedAdConfig } from '../utils/retentionLogic';
import {
  adminChangeUserRole,
  adminDeleteCategory,
  adminDeleteCoinPackage,
  adminDeleteEpisode,
  adminDeleteStory,
  adminReviewCreatorRequest,
  adminSaveCategory,
  adminSaveCoinPackage,
  adminToggleCreatorVerified,
  adminUpdateEconomySettings,
  adminUpdateEpisodePrice,
  adminUpdateStoryModeration,
  adminUpdateStoryPriceOverride,
  fetchAdminDashboardBundle,
  fetchAdminDashboardCounts,
  fetchAdminSessionsSnapshot,
  resolveAdminSummaryCounts,
  type AdminDashboardBundle,
  type AdminDashboardCounts,
} from '../services/supabase/adminService';
import { formatInr } from '../services/payments/PaymentProvider';
import {
  broadcastAccountUnbanned,
  runAdminSessionActionApi,
} from '../services/session/sessionService';
import { useBilingualAutoTranslate } from '../services/translate/translateService';
import { isSupabaseConfigured, supabase } from '../lib/supabase';
import {
  computeUserPresence,
  formatRelativeLastSeen,
} from '../../api/_lib/sessionPresenceCore';
import { getSafeErrorMessage } from '../utils/validation';
import {
  canActorChangeUserRole,
  canActorModerateUser,
  getAllowedAdminTabsForTier,
  getAssignableRoleTiersForActor,
  getRoleDefinition,
  getRoleLabel,
  PLATFORM_ROLE_ORDER,
  resolveUserRoleTier,
  ROLE_HIERARCHY,
} from '../utils/roleHierarchy';
import type {
  AdminSessionActionType,
  Category,
  CoinPackage,
  CoinTransactionType,
  Creator,
  CreatorRequest,
  Episode,
  PlatformRoleTier,
  Story,
  StoryVisibility,
  UserProfile,
} from '../types';

type AdminTab =
  | 'analytics'
  | 'users'
  | 'requests'
  | 'stories'
  | 'economy'
  | 'creators'
  | 'categories'
  | 'site'
  | 'storage'
  | 'audit';

export const AdminDashboardPage: React.FC = () => {
  const { lang, t } = useLanguage();
  const {
    firebaseUser,
    profile,
    siteSettings,
    applyLocalSiteSettings,
    refreshCatalog,
    refreshWallet,
    refreshProfileAndRequest,
  } = useAppData();
  const { playEpisode } = useAudioPlayer();

  const roleDirectory = siteSettings.branding.roleDirectory;
  const actorTier = useMemo(
    () => resolveUserRoleTier(profile, roleDirectory),
    [profile, roleDirectory]
  );
  const actorRoleDef = getRoleDefinition(actorTier);
  const allowedTabs = useMemo(() => getAllowedAdminTabsForTier(actorTier), [actorTier]);

  const [activeTab, setActiveTab] = useState<AdminTab>(allowedTabs[0] ?? 'stories');

  useEffect(() => {
    if (allowedTabs.length > 0 && !allowedTabs.includes(activeTab)) {
      setActiveTab(allowedTabs[0]);
    }
  }, [allowedTabs, activeTab]);
  const [inspectUserId, setInspectUserId] = useState<string | null>(null);
  const [storyViewMode, setStoryViewMode] = useState<'active' | 'trash'>('active');
  const [storyModal, setStoryModal] = useState<{ open: boolean; story: Story | null }>({
    open: false,
    story: null,
  });
  const [episodeModal, setEpisodeModal] = useState<{
    open: boolean;
    episode: Episode | null;
    defaultStoryId?: string;
  }>({ open: false, episode: null });
  const [creatorModal, setCreatorModal] = useState<{ open: boolean; creator: Creator | null }>({
    open: false,
    creator: null,
  });
  const [editingUser, setEditingUser] = useState<UserProfile | null>(null);
  const [bundle, setBundle] = useState<AdminDashboardBundle | null>(null);
  const [serverCounts, setServerCounts] = useState<AdminDashboardCounts | null>(null);
  const [countsError, setCountsError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(
    null
  );

  // Filters
  const [userSearch, setUserSearch] = useState('');
  const [storySearch, setStorySearch] = useState('');
  const [expandedStoryId, setExpandedStoryId] = useState<string | null>(null);
  const [reviewNotes, setReviewNotes] = useState<Record<string, string>>({});

  // Coin pricing drafts
  const [episodePriceDrafts, setEpisodePriceDrafts] = useState<Record<string, string>>({});
  const [storyOverrideDrafts, setStoryOverrideDrafts] = useState<Record<string, string>>({});

  // Daily free settings form
  const [dailyFreeEnabled, setDailyFreeEnabled] = useState(true);
  const [dailyFreeLimit, setDailyFreeLimit] = useState(2);

  // Rewarded ads settings form (persisted inside site_settings.branding.rewardedAdConfig)
  const initialAdCfg = useMemo(
    () => sanitizeRewardedAdConfig(siteSettings.branding.rewardedAdConfig),
    [siteSettings.branding.rewardedAdConfig]
  );
  const [adEnabled, setAdEnabled] = useState(initialAdCfg.enabled);
  const [adRewardStars, setAdRewardStars] = useState(initialAdCfg.rewardStars);
  const [adDailyLimit, setAdDailyLimit] = useState(initialAdCfg.dailyLimit);
  const [adDurationSec, setAdDurationSec] = useState(initialAdCfg.adDurationSec);

  useEffect(() => {
    setAdEnabled(initialAdCfg.enabled);
    setAdRewardStars(initialAdCfg.rewardStars);
    setAdDailyLimit(initialAdCfg.dailyLimit);
    setAdDurationSec(initialAdCfg.adDurationSec);
  }, [initialAdCfg]);

  // Coin package modal state
  const [pkgModalOpen, setPkgModalOpen] = useState(false);
  const [editingPkg, setEditingPkg] = useState(false);
  const [pkgForm, setPkgForm] = useState<CoinPackage>({
    id: '',
    name: '',
    nameHi: '',
    coins: 100,
    bonusCoins: 10,
    priceInr: 99,
    active: true,
    sortOrder: 1,
  });

  // Admin wallet adjustment form
  const [adjTargetUid, setAdjTargetUid] = useState('');
  const [adjMode, setAdjMode] = useState<'add' | 'deduct'>('add');
  const [adjType, setAdjType] = useState<Extract<CoinTransactionType, 'admin_adjust' | 'bonus' | 'refund'>>('bonus');
  const [adjAmount, setAdjAmount] = useState('50');
  const [adjNote, setAdjNote] = useState('');

  // Category modal state
  const [categoryModalOpen, setCategoryModalOpen] = useState(false);
  const [editingCategory, setEditingCategory] = useState(false);
  const [catForm, setCatForm] = useState<Category>({
    id: '',
    slug: '',
    nameEn: '',
    nameHi: '',
    descriptionEn: '',
    descriptionHi: '',
    accentHex: '#E5A93C',
    sortOrder: 9,
    isActive: true,
  });

  // Ban / Unban modal state
  const [sessionModal, setSessionModal] = useState<{
    mode: 'ban' | 'unban';
    user: UserProfile;
  } | null>(null);
  const [sessionModalReason, setSessionModalReason] = useState('');
  const [unbanWarningCount, setUnbanWarningCount] = useState<number>(0);
  const [presenceNowMs, setPresenceNowMs] = useState<number>(() => Date.now());
  const { translatingTarget: modalTranslating, scheduleTranslation: scheduleModalTranslation } =
    useBilingualAutoTranslate();

  const bundleScope = React.useRef(new RequestScope());
  const mutationGate = React.useRef(new ActionGate());
  const currentTab = React.useRef(activeTab);
  currentTab.current = activeTab;
  const loadBundle = useCallback(async (options?: { silent?: boolean }) => {
    const current = bundleScope.current.begin();
    const tab = currentTab.current;
    const silent = Boolean(options?.silent);
    if (!silent) {
      setLoading(true);
    }
    try {
      const [data, countsOutcome] = await Promise.all([
        fetchAdminDashboardBundle({ activeTab: tab }),
        fetchAdminDashboardCounts()
          .then((counts) => ({ ok: true as const, counts }))
          .catch((err) => ({
            ok: false as const,
            error: getSafeErrorMessage(err, 'Unable to load authoritative counts.'),
          })),
      ]);
      if (!current() || currentTab.current !== tab) return;
      setBundle(data);
      if (countsOutcome.ok) {
        setServerCounts(countsOutcome.counts);
        setCountsError(null);
      } else {
        // Preserve previous valid serverCounts on transient failure; never coerce to fake 0
        setCountsError(countsOutcome.error);
      }
      if (!silent) {
        setDailyFreeEnabled(data.economySettings.dailyFreeEnabled);
        setDailyFreeLimit(data.economySettings.dailyFreeLimit);
      }
      setAdjTargetUid((prev) => prev || data.users[0]?.uid || '');
      setPresenceNowMs(Date.now());
    } catch (err) {
      if (current() && !silent) {
        setFeedback({
          type: 'error',
          text: getSafeErrorMessage(err, 'Unable to load Admin Dashboard data.'),
        });
      }
    } finally {
      if (current()) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    const scope = bundleScope.current;
    void loadBundle();
    return () => scope.invalidate();
  }, [loadBundle, activeTab]);

  // Targeted Admin Live Presence: patch individual Realtime row updates directly into state
  // (0 extra DB queries per event) + lightweight 60s single-query session fallback poll (60 queries/hr vs 4,950/hr!)
  useEffect(() => {
    const channel = isSupabaseConfigured
      ? supabase
          .channel('admin-live-presence')
          .on(
            'postgres_changes',
            { event: '*', schema: 'public', table: 'sessions' },
            (payload) => {
              const row = (payload.new || payload.old) as Record<string, unknown> | null;
              const targetUid = typeof row?.user_id === 'string' ? row.user_id : '';
              if (!targetUid) return;
              const isDeleted = payload.eventType === 'DELETE';
              const nextInfo =
                !isDeleted && row?.device_info && typeof row.device_info === 'object'
                  ? (row.device_info as Record<string, unknown>)
                  : null;
              setBundle((prev) => {
                if (!prev) return prev;
                return {
                  ...prev,
                  users: prev.users.map((u) => {
                    if (u.uid !== targetUid) return u;
                    if (isDeleted || !row?.session_id) {
                      return { ...u, activeDevice: null };
                    }
                    const updatedMs = row.updated_at ? Date.parse(String(row.updated_at)) || Date.now() : Date.now();
                    const prevInfo = u.activeDevice?.deviceInfo;
                    return {
                      ...u,
                      activeDevice: {
                        sessionId: String(row.session_id),
                        deviceId: typeof nextInfo?.deviceId === 'string' ? nextInfo.deviceId : u.activeDevice?.deviceId ?? String(row.session_id),
                        registeredAt: u.activeDevice?.registeredAt ?? updatedMs,
                        lastSeen: updatedMs,
                        presence: nextInfo?.presence === 'inactive' ? 'inactive' : 'active',
                        lastInteractionAt:
                          typeof nextInfo?.lastInteractionAt === 'number'
                            ? nextInfo.lastInteractionAt
                            : updatedMs,
                        deviceInfo: nextInfo
                          ? {
                              label: typeof nextInfo.label === 'string' ? nextInfo.label : prevInfo?.label ?? 'Browser',
                              platform: typeof nextInfo.platform === 'string' ? nextInfo.platform : prevInfo?.platform ?? 'web',
                              userAgent: typeof nextInfo.userAgent === 'string' ? nextInfo.userAgent : prevInfo?.userAgent ?? '',
                              deviceId: typeof nextInfo.deviceId === 'string' ? nextInfo.deviceId : prevInfo?.deviceId,
                              presence: nextInfo.presence === 'inactive' ? 'inactive' : 'active',
                              lastInteractionAt:
                                typeof nextInfo.lastInteractionAt === 'number'
                                  ? nextInfo.lastInteractionAt
                                  : updatedMs,
                            }
                          : prevInfo ?? {
                              label: 'Browser',
                              platform: 'web',
                              userAgent: '',
                              presence: 'active',
                              lastInteractionAt: updatedMs,
                            },
                      },
                    };
                  }),
                };
              });
              setPresenceNowMs(Date.now());
            }
          )
          .on(
            'postgres_changes',
            { event: 'UPDATE', schema: 'public', table: 'profiles' },
            (payload) => {
              const row = payload.new as Record<string, unknown> | null;
              if (!row) return;
              const targetUid = typeof row.id === 'string' ? row.id : '';
              if (!targetUid) return;
              setBundle((prev) => {
                if (!prev) return prev;
                return {
                  ...prev,
                  users: prev.users.map((u) => {
                    if (u.uid !== targetUid) return u;
                    return {
                      ...u,
                      ...(typeof row.banned === 'boolean' ? { banned: row.banned } : {}),
                      ...(typeof row.is_disabled === 'boolean' ? { isDisabled: row.is_disabled } : {}),
                      ...(typeof row.warning_count === 'number' ? { warningCount: row.warning_count } : {}),
                      ...(row.last_seen
                        ? { lastSeen: Date.parse(String(row.last_seen)) || u.lastSeen }
                        : {}),
                    };
                  }),
                };
              });
              setPresenceNowMs(Date.now());
            }
          )
          .subscribe()
      : null;

    // Lightweight presence-only fallback (1 query/60s = 60 queries/idle hr, <300/hr target)
    let watching = true;
    let polling = false;
    const presencePoll = window.setInterval(() => {
      if (document.visibilityState !== 'visible' || polling) return;
      polling = true;
      void fetchAdminSessionsSnapshot()
        .then((sessionByUid) => {
          if (!watching) return;
          setBundle((prev) => {
            if (!prev) return prev;
            return {
              ...prev,
              users: prev.users.map((u) => {
                const row = sessionByUid.get(u.uid);
                if (!row || !row.session_id) return { ...u, activeDevice: null };
                const info =
                  row.device_info && typeof row.device_info === 'object'
                    ? (row.device_info as Record<string, unknown>)
                    : null;
                const prevInfo = u.activeDevice?.deviceInfo;
                const updatedMs = row.updated_at ? Date.parse(String(row.updated_at)) || Date.now() : Date.now();
                return {
                  ...u,
                  activeDevice: {
                    sessionId: String(row.session_id),
                    deviceId: typeof info?.deviceId === 'string' ? info.deviceId : u.activeDevice?.deviceId ?? String(row.session_id),
                    registeredAt: u.activeDevice?.registeredAt ?? updatedMs,
                    lastSeen: updatedMs,
                    presence: info?.presence === 'inactive' ? 'inactive' : 'active',
                    lastInteractionAt:
                      typeof info?.lastInteractionAt === 'number' ? info.lastInteractionAt : updatedMs,
                    deviceInfo: info
                      ? {
                          label: typeof info.label === 'string' ? info.label : prevInfo?.label ?? 'Browser',
                          platform: typeof info.platform === 'string' ? info.platform : prevInfo?.platform ?? 'web',
                          userAgent: typeof info.userAgent === 'string' ? info.userAgent : prevInfo?.userAgent ?? '',
                          deviceId: typeof info.deviceId === 'string' ? info.deviceId : prevInfo?.deviceId,
                          presence: info.presence === 'inactive' ? 'inactive' : 'active',
                          lastInteractionAt:
                            typeof info.lastInteractionAt === 'number' ? info.lastInteractionAt : updatedMs,
                        }
                      : prevInfo ?? {
                          label: 'Browser',
                          platform: 'web',
                          userAgent: '',
                          presence: 'active',
                          lastInteractionAt: updatedMs,
                        },
                  },
                };
              }),
            };
          });
          setPresenceNowMs(Date.now());
        })
        .catch(() => {
          // Ignore transient background presence refresh failure
        }).finally(() => { polling = false; });
    }, 60_000);

    const clockInterval = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        setPresenceNowMs(Date.now());
      }
    }, 30_000);

    return () => {
      watching = false;
      window.clearInterval(presencePoll);
      window.clearInterval(clockInterval);
      if (channel) {
        void supabase.removeChannel(channel);
      }
    };
  }, []);

  const presenceSummary = useMemo(() => {
    const usersList = bundle?.users ?? [];
    let activeCount = 0;
    for (const u of usersList) {
      if (!u.banned && !u.isDisabled && computeUserPresence(u, presenceNowMs).status === 'active') {
        activeCount += 1;
      }
    }
    return {
      activeCount,
      inactiveCount: Math.max(0, usersList.length - activeCount),
    };
  }, [bundle, presenceNowMs]);

  useEffect(() => {
    if (!categoryModalOpen && !pkgModalOpen && !sessionModal) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setCategoryModalOpen(false);
        setPkgModalOpen(false);
        setSessionModal(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [categoryModalOpen, pkgModalOpen, sessionModal]);

  const summaryCounts = useMemo(
    () => resolveAdminSummaryCounts(serverCounts, bundle, { countsError: Boolean(countsError) }),
    [serverCounts, bundle, countsError]
  );

  const pendingRequestsCount = summaryCounts.pendingRequests;

  const filteredUsers = useMemo(() => {
    const q = userSearch.trim().toLowerCase();
    const list = bundle?.users ?? [];
    if (!q) return list;
    return list.filter(
      (u) =>
        u.displayName.toLowerCase().includes(q) ||
        u.email.toLowerCase().includes(q) ||
        (u.phoneNumber ?? '').toLowerCase().includes(q) ||
        (u.userCode ?? '').toLowerCase().includes(q) ||
        u.uid.toLowerCase().includes(q) ||
        u.role.toLowerCase().includes(q)
    );
  }, [bundle, userSearch]);

  const activeStoriesCount = summaryCounts.stories;

  const trashedStoriesCount = summaryCounts.deletedStories;

  const activeEpisodesCount = summaryCounts.episodes;

  const standaloneTrashedEpisodes = useMemo(() => {
    const deletedStoryIds = new Set(
      (bundle?.stories ?? []).filter((s) => Boolean(s.isDeleted)).map((s) => s.id)
    );
    return (bundle?.episodes ?? []).filter(
      (e) => Boolean(e.isDeleted) && !deletedStoryIds.has(e.storyId)
    );
  }, [bundle]);

  const filteredStories = useMemo(() => {
    const q = storySearch.trim().toLowerCase();
    const list = (bundle?.stories ?? []).filter((s) =>
      storyViewMode === 'trash' ? Boolean(s.isDeleted) : !s.isDeleted
    );
    if (!q) return list;
    return list.filter(
      (s) =>
        s.title.toLowerCase().includes(q) ||
        s.titleHi.toLowerCase().includes(q) ||
        s.creatorName.toLowerCase().includes(q) ||
        s.visibility.toLowerCase().includes(q)
    );
  }, [bundle, storySearch, storyViewMode]);

  const runAdminMutation = async (
    key: string,
    fn: () => Promise<{ summary: string }>,
    syncPublicCatalog = false
  ) => {
    if (!mutationGate.current.enter(key)) return;
    setBusyId(key);
    setFeedback(null);
    try {
      const logEntry = await fn();
      await loadBundle();
      if (syncPublicCatalog) {
        await refreshCatalog();
      }
      setFeedback({ type: 'success', text: `${logEntry.summary} (Audit log recorded)` });
    } catch (err) {
      setFeedback({
        type: 'error',
        text: getSafeErrorMessage(err, 'Admin action failed.'),
      });
    } finally {
      mutationGate.current.leave(key);
      setBusyId(prev => prev === key ? null : prev);
    }
  };

  const handleRoleChange = (target: UserProfile, nextTier: PlatformRoleTier) => {
    if (!profile) return;
    const currentTier = resolveUserRoleTier(target, roleDirectory);
    if (currentTier === nextTier) return;
    if (!canActorChangeUserRole(actorTier, profile.uid, target.uid, currentTier, nextTier)) {
      setFeedback({
        type: 'error',
        text:
          actorTier === 'co_chief'
            ? lang === 'hi'
              ? 'को-चीफ़ (Co-Chief) मुख्य ओनर (Chief) की भूमिका नहीं बदल या सौंप सकते।'
              : 'Co-Chief cannot modify or assign the Chief (Owner) role.'
            : lang === 'hi'
              ? 'केवल चीफ़ (Chief) या को-चीफ़ (Co-Chief) अन्य खातों की भूमिका बदल सकते हैं।'
              : 'Only a Chief (Owner) or Co-Chief (Co-owner) can change platform roles.',
      });
      return;
    }
    void runAdminMutation(`role-${target.uid}`, async () => {
      const { auditLog, nextRoleDirectory } = await adminChangeUserRole(
        profile,
        target,
        nextTier,
        roleDirectory
      );
      applyLocalSiteSettings({
        ...siteSettings,
        branding: {
          ...siteSettings.branding,
          roleDirectory: nextRoleDirectory,
        },
      });
      return auditLog;
    });
  };

  const executeAdminSessionAction = async (
    target: UserProfile,
    action: AdminSessionActionType,
    options?: { warningCount?: number; reason?: string }
  ) => {
    if (!firebaseUser || !profile) return;
    if (!mutationGate.current.enter(`session-${action}-${target.uid}`)) return;
    setBusyId(`session-${action}-${target.uid}`);
    setFeedback(null);
    try {
      const res = await runAdminSessionActionApi(firebaseUser, {
        targetUid: target.uid,
        action,
        warningCount: options?.warningCount,
        reason: options?.reason,
      });
      if (!res.ok) {
        throw new Error(res.error || 'Admin session action requires the backend API server.');
      }
      if (action === 'unban') {
        broadcastAccountUnbanned(target.uid);
      }
      await loadBundle();
      setFeedback({
        type: 'success',
        text: `${res.summary ?? 'Session action applied'} (Audit log recorded)`,
      });
    } catch (err) {
      setFeedback({
        type: 'error',
        text: getSafeErrorMessage(err, 'Session enforcement action failed.'),
      });
    } finally {
      mutationGate.current.leave(`session-${action}-${target.uid}`);
      setBusyId(prev => prev === `session-${action}-${target.uid}` ? null : prev);
    }
  };

  const openSessionModal = (mode: 'ban' | 'unban', target: UserProfile) => {
    setSessionModal({ mode, user: target });
    setSessionModalReason('');
    setUnbanWarningCount(0);
  };

  const handleConfirmSessionModal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!sessionModal) return;
    const { mode, user } = sessionModal;
    await executeAdminSessionAction(user, mode, {
      warningCount: mode === 'unban' ? unbanWarningCount : undefined,
      reason: sessionModalReason.trim() || undefined,
    });
    setSessionModal(null);
  };

  const handleReviewRequest = (req: CreatorRequest, decision: 'approved' | 'rejected') => {
    if (!profile) return;
    const note = reviewNotes[req.id] ?? '';
    void runAdminMutation(
      `req-${req.id}`,
      () => adminReviewCreatorRequest(profile, req, decision, note),
      true
    );
  };

  const handleStoryVisibility = (story: Story, visibility: StoryVisibility) => {
    if (!profile || story.visibility === visibility) return;
    void runAdminMutation(
      `vis-${story.id}`,
      () =>
        adminUpdateStoryModeration(
          profile,
          story,
          { visibility },
          `Set "${story.title}" visibility to ${visibility}`
        ),
      true
    );
  };

  const handleStoryCuration = (
    story: Story,
    field: 'isFeatured' | 'isEditorsPick' | 'isTrending'
  ) => {
    if (!profile) return;
    const nextValue = !story[field];
    void runAdminMutation(
      `${field}-${story.id}`,
      () =>
        adminUpdateStoryModeration(
          profile,
          story,
          { [field]: nextValue },
          `Set ${field}=${String(nextValue)} on "${story.title}"`
        ),
      true
    );
  };

  const handleSoftDeleteStory = (story: Story) => {
    if (!profile || !bundle) return;
    const epIds = bundle.episodes.filter((e) => e.storyId === story.id).map((e) => e.id);
    void runAdminMutation(
      `soft-del-story-${story.id}`,
      async () => {
        await adminSoftDeleteStory(firebaseUser, profile, story, epIds);
        return { summary: `Moved "${story.title}" and ${epIds.length} episode(s) to Trash` };
      },
      true
    );
  };

  const handleRestoreStory = (story: Story) => {
    if (!profile || !bundle) return;
    const epIds = bundle.episodes.filter((e) => e.storyId === story.id).map((e) => e.id);
    void runAdminMutation(
      `restore-story-${story.id}`,
      async () => {
        await adminRestoreStory(firebaseUser, profile, story, epIds);
        return { summary: `Restored "${story.title}" from Trash as draft` };
      },
      true
    );
  };

  const handleDeleteStory = (story: Story) => {
    if (!profile || !bundle) return;
    const epIds = bundle.episodes.filter((e) => e.storyId === story.id).map((e) => e.id);
    void runAdminMutation(
      `del-story-${story.id}`,
      () => adminDeleteStory(profile, story, epIds),
      true
    );
  };

  const handleEpisodePriceSave = (ep: Episode) => {
    if (!profile) return;
    const raw = episodePriceDrafts[ep.id] ?? String(ep.priceCoins ?? 0);
    const parsed = Math.max(0, Math.min(100_000, Math.floor(Number(raw))));
    if (!Number.isFinite(parsed) || parsed < 0) return;

    void runAdminMutation(
      `ep-price-${ep.id}`,
      async () => {
        if (firebaseUser) {
          const apiRes = await updatePricingViaApi(firebaseUser, {
            targetType: 'episode',
            episodeId: ep.id,
            priceCoins: parsed,
          });
          if (apiRes.ok) {
            return {
              summary: `Updated Episode ${ep.episodeNumber} price to ${parsed} stars`,
            };
          }
          if (!apiRes.unreachable) {
            throw new Error(apiRes.error || 'Episode pricing update failed.');
          }
        }
        return adminUpdateEpisodePrice(profile, ep, parsed);
      },
      true
    );
  };

  const handleStoryPriceOverride = (story: Story, nextOverride: number | null) => {
    if (!profile) return;
    void runAdminMutation(
      `story-override-${story.id}`,
      async () => {
        if (firebaseUser) {
          const apiRes = await updatePricingViaApi(firebaseUser, {
            targetType: 'story',
            storyId: story.id,
            priceOverrideCoins: nextOverride,
          });
          if (apiRes.ok) {
            return {
              summary:
                nextOverride === null
                  ? `Cleared story star override for "${story.title}"`
                  : `Set story star override for "${story.title}" to ${nextOverride} stars`,
            };
          }
          if (!apiRes.unreachable) {
            throw new Error(apiRes.error || 'Story price override update failed.');
          }
        }
        return adminUpdateStoryPriceOverride(profile, story, nextOverride);
      },
      true
    );
  };

  const handleSaveEconomySettings = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!profile) return;
    await runAdminMutation(
      'economy-settings',
      async () => {
        const res = await adminUpdateEconomySettings(profile, {
          dailyFreeEnabled,
          dailyFreeLimit,
        });
        await refreshWallet();
        return res.log;
      },
      false
    );
  };

  const handleSaveRewardedAdSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!profile) return;
    const nextConfig = sanitizeRewardedAdConfig({
      enabled: adEnabled,
      rewardStars: adRewardStars,
      dailyLimit: adDailyLimit,
      adDurationSec: adDurationSec,
      provider: siteSettings.branding.rewardedAdConfig?.provider ?? 'preview_timer',
    });
    const nextSettings = {
      ...siteSettings,
      branding: {
        ...siteSettings.branding,
        rewardedAdConfig: nextConfig,
      },
    };
    await runAdminMutation(
      'rewarded-ad-settings',
      async () => {
        const { saved } = await adminSaveSiteSettings(
          firebaseUser,
          profile,
          nextSettings,
          `Updated rewarded ads: enabled=${nextConfig.enabled}, +${nextConfig.rewardStars}★, limit=${nextConfig.dailyLimit}/day`
        );
        applyLocalSiteSettings(saved);
        return {
          summary: `Saved Rewarded Ads (+${nextConfig.rewardStars} Stars, ${nextConfig.dailyLimit}/day, ${nextConfig.adDurationSec}s)`,
        };
      },
      false
    );
  };

  const openAddPackage = () => {
    setEditingPkg(false);
    setPkgForm({
      id: '',
      name: '',
      nameHi: '',
      coins: 100,
      bonusCoins: 15,
      priceInr: 99,
      active: true,
      sortOrder: (bundle?.coinPackages.length ?? 0) + 1,
    });
    setPkgModalOpen(true);
  };

  const openEditPackage = (pkg: CoinPackage) => {
    setEditingPkg(true);
    setPkgForm({ ...pkg });
    setPkgModalOpen(true);
  };

  const handleSaveCoinPackage = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!profile || !pkgForm.name.trim()) return;
    await runAdminMutation(
      'pkg-save',
      async () => {
        const res = await adminSaveCoinPackage(profile, pkgForm, editingPkg);
        await refreshWallet();
        return res.log;
      },
      false
    );
    setPkgModalOpen(false);
  };

  const handleTogglePackageActive = (pkg: CoinPackage) => {
    if (!profile) return;
    void runAdminMutation(
      `pkg-active-${pkg.id}`,
      async () => {
        const res = await adminSaveCoinPackage(profile, { ...pkg, active: !pkg.active }, true);
        await refreshWallet();
        return res.log;
      },
      false
    );
  };

  const handleDeleteCoinPackage = (pkg: CoinPackage) => {
    if (!profile) return;
    void runAdminMutation(
      `pkg-del-${pkg.id}`,
      async () => {
        const log = await adminDeleteCoinPackage(profile, pkg);
        await refreshWallet();
        return log;
      },
      false
    );
  };

  const handleAdminWalletAdjust = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!firebaseUser || !adjTargetUid) return;
    const rawAmount = Math.trunc(Math.abs(Number(adjAmount)));
    if (!Number.isFinite(rawAmount) || rawAmount <= 0) {
      setFeedback({ type: 'error', text: t('admin.adjustAmountInvalid') });
      return;
    }
    const trimmedReason = adjNote.trim();
    if (trimmedReason.length < 3) {
      setFeedback({ type: 'error', text: t('admin.adjustNoteRequired') });
      return;
    }

    const signedAmount = adjMode === 'deduct' ? -rawAmount : rawAmount;
    const effectiveType: Extract<CoinTransactionType, 'admin_adjust' | 'bonus' | 'refund'> =
      adjMode === 'deduct' ? 'admin_adjust' : adjType;

    if (!mutationGate.current.enter('wallet-adjust')) return;
    setBusyId('wallet-adjust');
    setFeedback(null);
    try {
      const adjustPayload = {
        targetUid: adjTargetUid,
        type: effectiveType,
        amount: signedAmount,
        note: trimmedReason,
      };
      const apiRes = await adminAdjustWalletViaApi(firebaseUser, adjustPayload);
      if (!apiRes.ok || !apiRes.wallet) {
        throw new Error(apiRes.error || 'Wallet adjustments require the backend API server.');
      }
      const finalWallet = apiRes.wallet;
      await Promise.all([loadBundle(), refreshWallet()]);
      setAdjNote('');
      setFeedback({
        type: 'success',
        text: `${signedAmount > 0 ? `Added +${signedAmount}` : `Deducted ${signedAmount}`} stars. New balance: ${finalWallet.balance} stars.`,
      });
    } catch (err) {
      setFeedback({
        type: 'error',
        text: getSafeErrorMessage(err, 'Star adjustment failed.'),
      });
    } finally {
      mutationGate.current.leave('wallet-adjust');
      setBusyId(prev => prev === 'wallet-adjust' ? null : prev);
    }
  };

  const handleSoftDeleteEpisode = (ep: Episode) => {
    if (!profile) return;
    void runAdminMutation(
      `ep-soft-del-${ep.id}`,
      async () => {
        await adminSoftDeleteEpisode(firebaseUser, profile, ep);
        return { summary: `Moved Episode ${ep.episodeNumber} "${ep.title}" to Trash` };
      },
      true
    );
  };

  const handleRestoreEpisode = (ep: Episode) => {
    if (!profile) return;
    void runAdminMutation(
      `ep-restore-${ep.id}`,
      async () => {
        await adminRestoreEpisode(firebaseUser, profile, ep);
        return { summary: `Restored Episode ${ep.episodeNumber} "${ep.title}" from Trash` };
      },
      true
    );
  };

  const handleDeleteEpisode = (ep: Episode) => {
    if (!profile) return;
    void runAdminMutation(`ep-del-${ep.id}`, () => adminDeleteEpisode(profile, ep), true);
  };

  const handleToggleCreatorVerified = (creator: Creator) => {
    if (!profile) return;
    void runAdminMutation(
      `creator-${creator.id}`,
      () => adminToggleCreatorVerified(profile, creator, !creator.verified),
      true
    );
  };

  const handleDeleteCreator = (creator: Creator) => {
    if (!profile) return;
    void runAdminMutation(
      `creator-del-${creator.id}`,
      async () => {
        await adminDeleteCreatorCms(firebaseUser, profile, creator);
        if (creator.ownerUid === profile.uid) {
          await refreshProfileAndRequest();
        }
        return {
          summary: `Deleted creator "${creator.name}" and revoked Studio access if no other studios remain`,
        };
      },
      true
    );
  };

  const handleInspectUserAnalytics = (uid: string) => {
    setInspectUserId(uid);
    setActiveTab('analytics');
  };

  const openAddCategory = () => {
    setEditingCategory(false);
    setCatForm({
      id: '',
      slug: '',
      nameEn: '',
      nameHi: '',
      descriptionEn: '',
      descriptionHi: '',
      accentHex: '#E5A93C',
      sortOrder: (bundle?.categories.length ?? 0) + 1,
      isActive: true,
    });
    setCategoryModalOpen(true);
  };

  const openEditCategory = (cat: Category) => {
    setEditingCategory(true);
    setCatForm({ ...cat });
    setCategoryModalOpen(true);
  };

  const handleSaveCategory = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!profile || !catForm.nameEn.trim()) return;
    await runAdminMutation(
      `cat-save`,
      () => adminSaveCategory(profile, catForm, editingCategory),
      true
    );
    setCategoryModalOpen(false);
  };

  const handleToggleCategoryActive = (cat: Category) => {
    if (!profile) return;
    void runAdminMutation(
      `cat-vis-${cat.id}`,
      () => adminSaveCategory(profile, { ...cat, isActive: !cat.isActive }, true),
      true
    );
  };

  const handleDeleteCategory = (cat: Category) => {
    if (!profile) return;
    void runAdminMutation(`cat-del-${cat.id}`, () => adminDeleteCategory(profile, cat), true);
  };

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 py-6 sm:py-10 space-y-8">
      {/* Admin Header */}
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-2.5">
            <span className="text-xs font-medium text-[#E5A93C] tracking-wide">
              {lang === 'hi' ? 'ध्रुव टेल्स एडमिन' : 'Dhruv Tales Admin'}
            </span>
            <span
              data-testid="admin-actor-role-badge"
              className={`px-2.5 py-0.5 rounded-full border text-[11px] font-medium whitespace-nowrap ${actorRoleDef.badgeClass}`}
            >
              {getRoleLabel(actorTier, lang)}
            </span>
          </div>
          <h1 className="font-display text-3xl sm:text-4xl font-semibold text-[#F5F3EE]">
            {lang === 'hi' ? 'एडमिन डैशबोर्ड' : 'Admin Dashboard'}
          </h1>
          <p className="text-sm text-[#A39E93] max-w-2xl leading-relaxed">
            {lang === 'hi'
              ? 'कहानियाँ, क्रिएटर आवेदन, यूज़र, स्टार वॉलेट और ऐप की सेटिंग्स एक ही आसान जगह से संभालें।'
              : 'Manage stories, people, stars, and app settings from one simple place.'}
          </p>
        </div>

        <button
          type="button"
          onClick={() => void loadBundle()}
          disabled={loading}
          className="min-h-[42px] px-4 rounded-xl bg-[#141418] border border-white/15 text-xs font-medium text-[#F5F3EE] hover:border-white/30 inline-flex items-center gap-2 transition-colors"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
          {t('common.refresh')}
        </button>
      </header>

      {/* Feedback Banner */}
      {feedback && (
        <div
          role={feedback.type === 'error' ? 'alert' : 'status'}
          className={`rounded-xl px-4 py-3 text-xs border flex items-center justify-between gap-3 ${
            feedback.type === 'success'
              ? 'bg-[#141418] border-[#E5A93C]/45 text-[#F3C669]'
              : 'bg-rose-950/40 border-rose-500/35 text-rose-200'
          }`}
        >
          <span className="inline-flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0" aria-hidden="true" />
            {feedback.text}
          </span>
          <button
            type="button"
            aria-label={t('common.close')}
            onClick={() => setFeedback(null)}
            className="text-current opacity-70 hover:opacity-100"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* 4 Clean Summary Cards */}
      <section className="space-y-2 tabular-nums">
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3.5">
          <div className="rounded-2xl bg-[#141418] border border-white/[0.08] p-4 sm:p-5 space-y-1.5">
            <div className="flex items-center justify-between text-xs text-[#A39E93]">
              <span>{t('admin.statUsers')}</span>
              <Users className="w-4 h-4 text-[#E5A93C]" aria-hidden="true" />
            </div>
            <div className="flex items-baseline justify-between gap-2">
              <p className="font-display text-2xl sm:text-3xl font-semibold text-[#F5F3EE]">
                {summaryCounts.isAvailable ? summaryCounts.users : '—'}
              </p>
              {bundle && (
                <span className="text-[11px] font-medium text-emerald-400">
                  {presenceSummary.activeCount} {lang === 'hi' ? 'सक्रिय' : 'online'}
                </span>
              )}
            </div>
          </div>

          <div className="rounded-2xl bg-[#141418] border border-white/[0.08] p-4 sm:p-5 space-y-1.5">
            <div className="flex items-center justify-between text-xs text-[#A39E93]">
              <span>{t('admin.statStories')}</span>
              <BookOpen className="w-4 h-4 text-[#E5A93C]" aria-hidden="true" />
            </div>
            <p className="font-display text-2xl sm:text-3xl font-semibold text-[#F5F3EE]">
              {summaryCounts.isAvailable ? activeStoriesCount : '—'}
            </p>
          </div>

          <div className="rounded-2xl bg-[#141418] border border-white/[0.08] p-4 sm:p-5 space-y-1.5">
            <div className="flex items-center justify-between text-xs text-[#A39E93]">
              <span>{t('admin.statEpisodes')}</span>
              <Layers className="w-4 h-4 text-[#E5A93C]" aria-hidden="true" />
            </div>
            <p className="font-display text-2xl sm:text-3xl font-semibold text-[#F5F3EE]">
              {summaryCounts.isAvailable ? activeEpisodesCount : '—'}
            </p>
          </div>

          <button
            type="button"
            disabled={!allowedTabs.includes('requests')}
            onClick={() => allowedTabs.includes('requests') && setActiveTab('requests')}
            className="text-left rounded-2xl bg-[#141418] border border-white/[0.08] hover:border-[#E5A93C]/40 disabled:hover:border-white/[0.08] p-4 sm:p-5 space-y-1.5 transition-colors"
          >
            <div className="flex items-center justify-between text-xs text-[#A39E93]">
              <span>{t('admin.statPendingReqs')}</span>
              <ClipboardList className="w-4 h-4 text-[#E5A93C]" aria-hidden="true" />
            </div>
            <p className="font-display text-2xl sm:text-3xl font-semibold text-[#F3C669]">
              {summaryCounts.isAvailable ? pendingRequestsCount : '—'}
            </p>
          </button>
        </div>
        {countsError && (
          <p role="status" className="text-xs text-[#F3C669]/90 px-1">
            {summaryCounts.status === 'stale'
              ? lang === 'hi'
                ? 'लाइव काउंट अपडेट नहीं हो सके — पिछली सही संख्याएँ दिखाई जा रही हैं।'
                : 'Unable to refresh live counts — showing last verified totals.'
              : lang === 'hi'
                ? 'सर्वर काउंट अभी उपलब्ध नहीं हैं।'
                : 'Server counts are temporarily unavailable.'}
          </p>
        )}
      </section>

      {/* Simplified 5-Group Navigation (strictly filtered by role permissions) */}
      {(() => {
        const allGroups: Array<{
          id: string;
          label: string;
          icon: React.FC<{ className?: string }>;
          tabs: Array<{ id: AdminTab; label: string; hint: string; icon: React.FC<{ className?: string }> }>;
        }> = [
          {
            id: 'overview',
            label: lang === 'hi' ? 'सारांश' : 'Overview',
            icon: BarChart3,
            tabs: [
              {
                id: 'analytics',
                label: lang === 'hi' ? 'एनालिटिक्स' : 'Overview',
                hint:
                  lang === 'hi'
                    ? 'प्लेटफ़ॉर्म की कुल गतिविधि, कमाई और सबसे ज़्यादा सुनी जाने वाली कहानियाँ देखें।'
                    : 'Track total plays, star unlocks, and top-performing stories at a glance.',
                icon: BarChart3,
              },
            ],
          },
          {
            id: 'content',
            label: lang === 'hi' ? 'कंटेंट' : 'Content',
            icon: BookOpen,
            tabs: [
              {
                id: 'stories',
                label: lang === 'hi' ? 'कहानियाँ व एपिसोड' : 'Stories & Episodes',
                hint:
                  lang === 'hi'
                    ? 'नई कहानियाँ जोड़ें, एपिसोड अपडेट करें, प्राइस सेट करें या ट्रैश से रीस्टोर करें।'
                    : 'Publish, edit, price, hide, or restore stories and episodes.',
                icon: BookOpen,
              },
              {
                id: 'categories',
                label: lang === 'hi' ? 'श्रेणियाँ' : 'Genres',
                hint:
                  lang === 'hi'
                    ? 'होम पेज और एक्सप्लोर में दिखने वाली श्रेणियाँ जोड़ें या व्यवस्थित करें।'
                    : 'Manage the genres and categories shown across Home and Explore.',
                icon: FolderKanban,
              },
            ],
          },
          {
            id: 'people',
            label: lang === 'hi' ? 'लोग' : 'People',
            icon: Users,
            tabs: [
              {
                id: 'requests',
                label:
                  pendingRequestsCount > 0
                    ? `${lang === 'hi' ? 'क्रिएटर आवेदन' : 'Creator Requests'} (${pendingRequestsCount})`
                    : lang === 'hi'
                      ? 'क्रिएटर आवेदन'
                      : 'Creator Requests',
                hint:
                  lang === 'hi'
                    ? 'नए क्रिएटर आवेदनों को मंज़ूर या अस्वीकार करें। अस्वीकार करने पर नाम व हैंडल फिर से उपलब्ध हो जाते हैं।'
                    : 'Approve or reject new creator applications. Rejected names become available again.',
                icon: UserCheck,
              },
              {
                id: 'creators',
                label: lang === 'hi' ? 'क्रिएटर्स' : 'Creators',
                hint:
                  lang === 'hi'
                    ? 'क्रिएटर प्रोफ़ाइल, वेरिफ़िकेशन और उनके फ़ोल्डर यहाँ से प्रबंधित करें।'
                    : 'View creators, toggle verification badges, and inspect follower counts.',
                icon: BadgeCheck,
              },
              {
                id: 'users',
                label: lang === 'hi' ? 'यूज़र्स' : 'Users',
                hint:
                  lang === 'hi'
                    ? 'यूज़र खाते खोजें, रोल बदलें, डिवाइस लॉगआउट करें या बैन/अनबैन संभालें।'
                    : 'Search listener accounts, manage roles, force logout, or handle bans.',
                icon: Users,
              },
            ],
          },
          {
            id: 'stars',
            label: lang === 'hi' ? 'स्टार्स व वॉलेट' : 'Stars & Wallet',
            icon: Star,
            tabs: [
              {
                id: 'economy',
                label: lang === 'hi' ? 'स्टार्स व प्राइसिंग' : 'Stars & Wallet',
                hint:
                  lang === 'hi'
                    ? 'दैनिक मुफ़्त अनलॉक, स्टार पैकेज और किसी यूज़र के वॉलेट में स्टार्स जोड़ें या घटाएँ।'
                    : 'Configure daily free unlocks, star packs, ad rewards, and wallet adjustments.',
                icon: Star,
              },
            ],
          },
          {
            id: 'settings',
            label: lang === 'hi' ? 'सेटिंग्स' : 'Settings',
            icon: Settings,
            tabs: [
              {
                id: 'site',
                label: lang === 'hi' ? 'होमपेज व लुक' : 'Homepage & Look',
                hint:
                  lang === 'hi'
                    ? 'हीरो बैनर, होम सेक्शन, भाषाएँ और ऐप ब्रांडिंग बिना कोड बदले तुरंत अपडेट करें।'
                    : 'Update hero banners, homepage rows, branding, and legal text live.',
                icon: Globe,
              },
              {
                id: 'storage',
                label: lang === 'hi' ? 'मीडिया स्टोरेज' : 'Media Storage',
                hint:
                  lang === 'hi'
                    ? 'स्टोरेज उपयोग, बैंडविड्थ और पुरानी बदली हुई फ़ाइलों का मैन्युअल क्लीनअप देखें।'
                    : 'Monitor storage space, bandwidth, and safely clean up old replaced files.',
                icon: HardDrive,
              },
            ],
          },
          {
            id: 'audit',
            label: lang === 'hi' ? 'ऑडिट लॉग' : 'Audit Log',
            icon: ScrollText,
            tabs: [
              {
                id: 'audit',
                label: lang === 'hi' ? 'ऑडिट लॉग' : 'Audit Log',
                hint: actorRoleDef.canLaunchCleanup
                  ? lang === 'hi'
                    ? 'एडमिन टीम के सभी प्रमुख बदलावों का इतिहास और लॉन्च क्लीनअप नियंत्रण।'
                    : 'Review the full history of admin actions and launch cleanup tools.'
                  : lang === 'hi'
                    ? 'एडमिन टीम के सभी प्रमुख बदलावों का केवल पढ़ने योग्य इतिहास (Read-only)।'
                    : 'Read-only history of admin actions across the platform.',
                icon: ScrollText,
              },
            ],
          },
        ];

        const visibleGroups = allGroups
          .map((g) => ({
            ...g,
            tabs: g.tabs.filter((tab) => allowedTabs.includes(tab.id)),
          }))
          .filter((g) => g.tabs.length > 0);

        const activeGroup =
          visibleGroups.find((g) => g.tabs.some((tab) => tab.id === activeTab)) ??
          visibleGroups[0];
        const activeTabMeta =
          activeGroup?.tabs.find((tab) => tab.id === activeTab) ?? activeGroup?.tabs[0];

        return (
          <nav aria-label="Admin sections" className="space-y-3">
            {/* Primary navigation tabs wrap cleanly so Audit Log & all tabs stay visible on Windows without side-scrolling */}
            <div className="flex flex-wrap items-center gap-1.5 border-b border-white/[0.08]">
              {visibleGroups.map((group) => {
                const Icon = group.icon;
                const isActive = activeGroup?.id === group.id;
                const groupPending =
                  group.id === 'people' && pendingRequestsCount > 0 ? pendingRequestsCount : 0;
                return (
                  <button
                    key={group.id}
                    type="button"
                    onClick={() => {
                      const nextTab = group.tabs[0]?.id;
                      if (nextTab) setActiveTab(nextTab);
                    }}
                    className={`min-h-[44px] px-4 py-2.5 text-sm font-medium border-b-2 inline-flex items-center gap-2 whitespace-nowrap transition-colors ${
                      isActive
                        ? 'border-[#E5A93C] text-[#F5F3EE]'
                        : 'border-transparent text-[#A39E93] hover:text-[#F5F3EE]'
                    }`}
                  >
                    <Icon className="w-4 h-4 shrink-0" aria-hidden="true" />
                    <span>{group.label}</span>
                    {groupPending > 0 && (
                      <span className="ml-0.5 px-1.5 py-0.5 rounded-full bg-[#E5A93C]/20 text-[#F3C669] text-[10px] font-semibold tabular-nums">
                        {groupPending}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>

            {/* Secondary sub-tabs when a group holds multiple pages */}
            {activeGroup && activeGroup.tabs.length > 1 && (
              <div className="flex flex-wrap items-center gap-2">
                {activeGroup.tabs.map((tab) => {
                  const Icon = tab.icon;
                  const isActive = activeTab === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => setActiveTab(tab.id)}
                      className={`min-h-[38px] px-3.5 rounded-xl text-xs font-medium inline-flex items-center gap-1.5 transition-colors border ${
                        isActive
                          ? 'bg-[#E5A93C]/15 border-[#E5A93C]/45 text-[#F3C669]'
                          : 'bg-[#141418] border-white/[0.08] text-[#A39E93] hover:text-[#F5F3EE] hover:border-white/20'
                      }`}
                    >
                      <Icon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                      {tab.label}
                    </button>
                  );
                })}
              </div>
            )}

            {/* Plain-language 1-line guide for the current screen */}
            {activeTabMeta && (
              <p className="text-xs text-[#9E988D]">{activeTabMeta.hint}</p>
            )}
          </nav>
        );
      })()}

      {/* TAB 0: ADMIN ANALYTICS DASHBOARD */}
      {activeTab === 'analytics' && bundle && (
        <AdminAnalyticsPanel
          firebaseUser={firebaseUser}
          users={bundle.users}
          wallets={bundle.wallets}
          stories={bundle.stories}
          episodes={bundle.episodes}
          creators={bundle.creators}
          categories={bundle.categories}
          initialInspectUserId={inspectUserId}
          onClearInitialInspect={() => setInspectUserId(null)}
        />
      )}

      {/* TAB 0B: LIVE SITE SETTINGS, BANNERS, HOMEPAGE SECTIONS, LANGUAGES & LEGAL */}
      {activeTab === 'site' && profile && (
        <AdminSiteSettingsPanel
          firebaseUser={firebaseUser}
          actor={profile}
          siteSettings={siteSettings}
          stories={bundle?.stories ?? []}
          onSavedSiteSettings={applyLocalSiteSettings}
          onRefreshDashboard={async () => {
            await loadBundle();
            await refreshCatalog();
          }}
        />
      )}

      {/* TAB 0C: MEDIA STORAGE (Chief & Co-Chief) */}
      {activeTab === 'storage' && (
        <AdminStorageDashboard />
      )}

      {/* TAB 1: USERS */}
      {activeTab === 'users' && (
        <section className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="relative flex-1 min-w-[240px] max-w-md">
              <Search
                className="w-4 h-4 text-[#8A857B] absolute left-3.5 top-1/2 -translate-y-1/2"
                aria-hidden="true"
              />
              <input
                type="search"
                value={userSearch}
                onChange={(e) => setUserSearch(e.target.value)}
                placeholder={t('admin.searchUsersPlaceholder')}
                className="w-full h-11 pl-10 pr-4 rounded-xl bg-[#141418] border border-white/10 text-sm text-[#F5F3EE] placeholder:text-[#78736A] focus:outline-none focus:border-[#E5A93C]"
              />
            </div>
            <div className="flex items-center gap-4 text-xs text-[#A39E93] tabular-nums">
              <span className="inline-flex items-center gap-1.5 text-emerald-400 font-medium">
                <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" aria-hidden="true" />
                {lang === 'hi' ? 'सक्रिय' : 'Active now'}: {presenceSummary.activeCount}
              </span>
              <span className="inline-flex items-center gap-1.5 text-[#A39E93]">
                <span className="w-2 h-2 rounded-full bg-[#78736A]" aria-hidden="true" />
                {lang === 'hi' ? 'निष्क्रिय' : 'Inactive'}: {presenceSummary.inactiveCount}
              </span>
            </div>
          </div>

          {/* 5-Tier Role Hierarchy Overview */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2.5">
            {PLATFORM_ROLE_ORDER.map((tier) => {
              const def = ROLE_HIERARCHY[tier];
              return (
                <div
                  key={tier}
                  className="rounded-xl bg-[#141418] border border-white/[0.08] p-3.5 space-y-1.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span
                      className={`px-2.5 py-0.5 rounded-full border text-[11px] font-semibold ${def.badgeClass}`}
                    >
                      {getRoleLabel(tier, lang)}
                    </span>
                    <span className="text-[11px] font-mono-tabular text-[#8A857B]">
                      {lang === 'hi' ? `स्तर ${def.rank}` : `Rank ${def.rank}`}
                    </span>
                  </div>
                  <p className="text-[11px] text-[#A39E93] leading-relaxed">
                    {lang === 'hi' ? def.subtitleHi : def.subtitleEn}
                  </p>
                </div>
              );
            })}
          </div>

          <div className="rounded-2xl bg-[#141418] border border-white/[0.08] overflow-x-auto">
            <table className="w-full text-left text-xs sm:text-sm border-collapse">
              <thead>
                <tr className="border-b border-white/[0.08] bg-[#0B0B0E]/60 text-[#A39E93]">
                  <th className="py-3.5 px-5 font-medium">User</th>
                  <th className="py-3.5 px-4 font-medium">{t('admin.roleCol')}</th>
                  <th className="py-3.5 px-4 font-medium">{t('admin.deviceCol')}</th>
                  <th className="py-3.5 px-4 font-medium">{t('admin.statusCol')}</th>
                  <th className="py-3.5 px-5 font-medium text-right">{t('admin.actionsCol')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/[0.06]">
                {filteredUsers.map((u) => {
                  const isSelf = u.uid === profile?.uid;
                  const targetTier = resolveUserRoleTier(u, roleDirectory);
                  const targetRoleDef = getRoleDefinition(targetTier);
                  const canEditRole = profile
                    ? canActorChangeUserRole(actorTier, profile.uid, u.uid, targetTier)
                    : false;
                  const assignableTiers = getAssignableRoleTiersForActor(actorTier);
                  const canModerateTarget = profile
                    ? canActorModerateUser(actorTier, targetTier, profile.uid, u.uid)
                    : false;
                  const isBannedOrDisabled = Boolean(u.banned || u.isDisabled);
                  const warningCount = u.warningCount ?? 0;
                  const rowBusy = busyId?.endsWith(`-${u.uid}`) ?? false;
                  const livePresence = computeUserPresence(u, presenceNowMs);
                  const isLiveActive = !isBannedOrDisabled && livePresence.status === 'active';
                  return (
                    <tr key={u.uid} className="hover:bg-white/[0.02]">
                      <td className="py-3.5 px-5">
                        <p className="font-medium text-[#F5F3EE]">{u.displayName}</p>
                        <div className="flex items-center gap-1.5 mt-0.5 flex-wrap">
                          <span className="text-[11px] font-mono-tabular text-[#D6D2C9]">
                            ID: {u.userCode || 'Pending'}
                          </span>
                          {u.userCode && (
                            <button
                              type="button"
                              aria-label={`Copy ID for ${u.displayName}`}
                              title="Copy 11-digit User ID"
                              onClick={() => {
                                void navigator.clipboard?.writeText(u.userCode!);
                              }}
                              className="p-0.5 rounded text-[#E5A93C] hover:bg-white/10"
                            >
                              <Copy className="w-3 h-3" aria-hidden="true" />
                            </button>
                          )}
                        </div>
                        <p className="text-xs text-[#8A857B]">
                          {u.email || u.phoneNumber || u.uid}
                        </p>
                        {u.email && u.phoneNumber && (
                          <p className="text-[11px] text-[#78736A]">{u.phoneNumber}</p>
                        )}
                      </td>
                      <td className="py-3.5 px-4">
                        {canEditRole ? (
                          <select
                            data-testid={`user-role-select-${u.uid}`}
                            aria-label={`Change role for ${u.email || u.phoneNumber || u.uid}`}
                            disabled={busyId === `role-${u.uid}`}
                            value={targetTier}
                            onChange={(e) =>
                              handleRoleChange(u, e.target.value as PlatformRoleTier)
                            }
                            className="h-9 px-2.5 rounded-lg bg-[#0B0B0E] border border-white/15 text-xs text-[#F5F3EE] focus:border-[#E5A93C] focus:outline-none"
                          >
                            {assignableTiers.map((tier) => (
                              <option key={tier} value={tier}>
                                {getRoleLabel(tier, lang)}
                              </option>
                            ))}
                          </select>
                        ) : (
                          <span
                            className={`inline-flex items-center px-2.5 py-1 rounded-full border text-xs font-semibold ${targetRoleDef.badgeClass}`}
                          >
                            {getRoleLabel(targetTier, lang)}
                          </span>
                        )}
                      </td>
                      <td className="py-3.5 px-4">
                        <div className="space-y-1 text-xs">
                          <p className="text-[#D6D2C9] inline-flex items-center gap-1.5">
                            <MonitorSmartphone
                              className="w-3.5 h-3.5 text-[#E5A93C] shrink-0"
                              aria-hidden="true"
                            />
                            <span className="truncate max-w-[180px]">
                              {u.activeDevice?.deviceInfo.label ?? t('admin.noActiveDevice')}
                            </span>
                          </p>
                          {targetRoleDef.isDeviceWarningImmune ? (
                            <p className="text-[11px] font-medium text-emerald-400/90">
                              {lang === 'hi' ? 'डिवाइस सीमा से छूट' : 'No device limits'}
                            </p>
                          ) : (
                            <p
                              className={`tabular-nums ${
                                warningCount >= 3
                                  ? 'text-rose-400 font-semibold'
                                  : warningCount > 0
                                    ? 'text-[#F3C669] font-medium'
                                    : 'text-[#8A857B]'
                              }`}
                            >
                              {t('admin.warningsShort', { count: String(warningCount) })}
                            </p>
                          )}
                        </div>
                      </td>
                      <td className="py-3.5 px-4 whitespace-nowrap">
                        {u.banned ? (
                          <span className="text-xs font-medium text-rose-400">
                            {t('admin.bannedLabel')}
                          </span>
                        ) : u.isDisabled ? (
                          <span className="text-xs font-medium text-amber-300">
                            {t('admin.disabledLabel')}
                          </span>
                        ) : isLiveActive ? (
                          <div className="space-y-0.5">
                            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-400">
                              <span
                                className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse"
                                aria-hidden="true"
                              />
                              {lang === 'hi' ? 'अभी सक्रिय' : 'Active now'}
                            </span>
                            <p className="text-[11px] text-[#8A857B] tabular-nums">
                              {formatRelativeLastSeen(livePresence.lastSeenMs, presenceNowMs, lang)}
                            </p>
                          </div>
                        ) : (
                          <div className="space-y-0.5">
                            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[#A39E93]">
                              <span
                                className="w-2 h-2 rounded-full bg-[#78736A]"
                                aria-hidden="true"
                              />
                              {lang === 'hi' ? 'निष्क्रिय' : 'Inactive'}
                            </span>
                            <p className="text-[11px] text-[#78736A] tabular-nums">
                              {formatRelativeLastSeen(livePresence.lastSeenMs, presenceNowMs, lang)}
                            </p>
                          </div>
                        )}
                      </td>
                      <td className="py-3.5 px-5 text-right">
                        <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
                          <button
                            type="button"
                            onClick={() => handleInspectUserAnalytics(u.uid)}
                            className="min-h-[36px] px-2.5 rounded-lg text-xs font-medium border border-[#E5A93C]/35 text-[#F3C669] hover:bg-[#E5A93C]/10 inline-flex items-center gap-1.5 transition-colors"
                          >
                            <BarChart3 className="w-3.5 h-3.5" aria-hidden="true" />
                            {t('admin.inspectUserBtn')}
                          </button>
                          {actorRoleDef.canManageRoles && (
                            <button
                              type="button"
                              onClick={() => setEditingUser(u)}
                              className="min-h-[36px] px-2.5 rounded-lg text-xs font-medium border border-white/15 text-[#D6D2C9] hover:border-white/30 hover:text-[#F5F3EE] inline-flex items-center gap-1.5 transition-colors"
                            >
                              <Pencil className="w-3.5 h-3.5" aria-hidden="true" />
                              {t('common.edit')}
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={rowBusy || isSelf || !canModerateTarget}
                            onClick={() => void executeAdminSessionAction(u, 'force_logout')}
                            className="min-h-[36px] px-2.5 rounded-lg text-xs font-medium border border-white/15 text-[#D6D2C9] hover:border-[#E5A93C]/50 hover:text-[#F5F3EE] inline-flex items-center gap-1.5 transition-colors disabled:opacity-35"
                          >
                            <LogOut className="w-3.5 h-3.5" aria-hidden="true" />
                            {t('admin.forceLogoutBtn')}
                          </button>
                          <button
                            type="button"
                            disabled={rowBusy || warningCount === 0 || !canModerateTarget}
                            onClick={() => void executeAdminSessionAction(u, 'reset_warnings')}
                            className="min-h-[36px] px-2.5 rounded-lg text-xs font-medium border border-[#E5A93C]/35 text-[#F3C669] hover:bg-[#E5A93C]/10 inline-flex items-center gap-1.5 transition-colors disabled:opacity-35"
                          >
                            <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
                            {t('admin.resetWarningsBtn')}
                          </button>
                          {isBannedOrDisabled ? (
                            <button
                              type="button"
                              disabled={rowBusy || isSelf || !canModerateTarget}
                              onClick={() => openSessionModal('unban', u)}
                              className="min-h-[36px] px-3 rounded-lg text-xs font-medium border border-emerald-500/40 text-emerald-300 hover:bg-emerald-500/10 transition-colors disabled:opacity-35"
                            >
                              {t('admin.unbanBtn')}
                            </button>
                          ) : (
                            <button
                              type="button"
                              disabled={rowBusy || isSelf || !canModerateTarget}
                              onClick={() => openSessionModal('ban', u)}
                              className="min-h-[36px] px-3 rounded-lg text-xs font-medium border border-rose-500/40 text-rose-300 hover:bg-rose-500/10 inline-flex items-center gap-1.5 transition-colors disabled:opacity-35"
                            >
                              <Ban className="w-3.5 h-3.5" aria-hidden="true" />
                              {t('admin.banBtn')}
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* TAB 2: CREATOR REQUESTS */}
      {activeTab === 'requests' && (
        <section className="space-y-4">
          {(bundle?.creatorRequests ?? []).length === 0 ? (
            <div className="rounded-2xl bg-[#141418] border border-white/[0.08] p-10 text-center text-sm text-[#A39E93]">
              {t('admin.noRequests')}
            </div>
          ) : (
            <div className="space-y-3">
              {(bundle?.creatorRequests ?? []).map((req) => (
                <div
                  key={req.id}
                  className="rounded-2xl bg-[#141418] border border-white/[0.08] p-5 space-y-4"
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-x-2.5 text-xs">
                        <span
                          className={`font-semibold capitalize ${
                            req.status === 'pending'
                              ? 'text-[#E5A93C]'
                              : req.status === 'approved'
                                ? 'text-emerald-400'
                                : 'text-rose-400'
                          }`}
                        >
                          {req.status}
                        </span>
                        <span className="text-[#55524B]">·</span>
                        <span className="text-[#A39E93]">{req.handle}</span>
                        <span className="text-[#55524B]">·</span>
                        <span className="text-[#A39E93] uppercase">{req.language}</span>
                      </div>
                      <h3 className="font-display text-lg font-semibold text-[#F5F3EE]">
                        {req.studioName}
                      </h3>
                      <p className="text-xs text-[#8A857B]">
                        {req.userName} ({req.userEmail})
                      </p>
                    </div>
                  </div>

                  <p className="text-xs sm:text-sm text-[#D6D2C9] leading-relaxed">{req.pitch}</p>
                  {req.sampleLink && (
                    <p className="text-xs text-[#E5A93C] break-all">Sample: {req.sampleLink}</p>
                  )}

                  {req.status === 'pending' && (
                    <div className="flex flex-col sm:flex-row sm:items-center gap-2.5 pt-2 border-t border-white/[0.06]">
                      <input
                        type="text"
                        placeholder={t('admin.reviewNotePlaceholder')}
                        value={reviewNotes[req.id] ?? ''}
                        onChange={(e) =>
                          setReviewNotes({ ...reviewNotes, [req.id]: e.target.value })
                        }
                        className="flex-1 h-10 px-3.5 rounded-xl bg-[#0B0B0E] border border-white/10 text-xs text-[#F5F3EE]"
                      />
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          disabled={busyId === `req-${req.id}`}
                          onClick={() => handleReviewRequest(req, 'approved')}
                          className="min-h-[40px] px-4 rounded-xl bg-[#E5A93C] text-[#0B0B0E] text-xs font-semibold hover:bg-[#F3C669]"
                        >
                          {t('admin.approveBtn')}
                        </button>
                        <button
                          type="button"
                          disabled={busyId === `req-${req.id}`}
                          onClick={() => handleReviewRequest(req, 'rejected')}
                          className="min-h-[40px] px-4 rounded-xl border border-rose-500/40 text-rose-300 text-xs font-semibold hover:bg-rose-500/10"
                        >
                          {t('admin.rejectBtn')}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {/* TAB 3: STORIES & EPISODES CMS + SOFT-DELETE TRASH */}
      {activeTab === 'stories' && (
        <section className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="relative flex-1 min-w-[240px] max-w-md">
              <Search
                className="w-4 h-4 text-[#8A857B] absolute left-3.5 top-1/2 -translate-y-1/2"
                aria-hidden="true"
              />
              <input
                type="search"
                value={storySearch}
                onChange={(e) => setStorySearch(e.target.value)}
                placeholder={t('admin.searchStoriesPlaceholder')}
                className="w-full h-11 pl-10 pr-4 rounded-xl bg-[#141418] border border-white/10 text-sm text-[#F5F3EE] placeholder:text-[#78736A] focus:outline-none focus:border-[#E5A93C]"
              />
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div className="inline-flex rounded-xl bg-[#141418] border border-white/10 p-1">
                <button
                  type="button"
                  onClick={() => setStoryViewMode('active')}
                  className={`min-h-[36px] px-3 rounded-lg text-xs font-medium transition-colors ${
                    storyViewMode === 'active'
                      ? 'bg-[#E5A93C] text-[#0B0B0E]'
                      : 'text-[#A39E93] hover:text-[#F5F3EE]'
                  }`}
                >
                  {t('admin.activeLabel')} ({activeStoriesCount})
                </button>
                <button
                  type="button"
                  onClick={() => setStoryViewMode('trash')}
                  className={`min-h-[36px] px-3 rounded-lg text-xs font-medium transition-colors ${
                    storyViewMode === 'trash'
                      ? 'bg-rose-500/85 text-white'
                      : 'text-[#A39E93] hover:text-[#F5F3EE]'
                  }`}
                >
                  {t('admin.trashTabLabel')} ({trashedStoriesCount + standaloneTrashedEpisodes.length})
                </button>
              </div>

              <button
                type="button"
                onClick={() => setStoryModal({ open: true, story: null })}
                className="min-h-[44px] px-4 rounded-xl bg-[#E5A93C] text-[#0B0B0E] text-xs font-semibold hover:bg-[#F3C669] inline-flex items-center gap-2"
              >
                <Plus className="w-4 h-4" aria-hidden="true" />
                {t('admin.newStoryBtn')}
              </button>
            </div>
          </div>

          {storyViewMode === 'trash' && filteredStories.length === 0 && standaloneTrashedEpisodes.length === 0 && (
            <div className="rounded-2xl bg-[#141418] border border-white/[0.08] p-10 text-center text-sm text-[#A39E93]">
              {t('admin.trashEmpty')}
            </div>
          )}

          <div className="space-y-3">
            {filteredStories.map((story) => {
              const allStoryEps = (bundle?.episodes ?? []).filter((e) => e.storyId === story.id);
              const activeStoryEps = allStoryEps.filter((e) => !e.isDeleted);
              const trashedStoryEps = allStoryEps.filter((e) => Boolean(e.isDeleted));
              const displayEps = storyViewMode === 'trash' ? allStoryEps : activeStoryEps;
              const expanded = expandedStoryId === story.id;
              return (
                <div
                  key={story.id}
                  className="rounded-2xl bg-[#141418] border border-white/[0.08] p-5 space-y-4"
                >
                  <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
                    <div className="space-y-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-x-2 text-xs">
                        {story.isDeleted ? (
                          <span className="text-rose-400 font-semibold">
                            {t('admin.inTrashBadge')}
                          </span>
                        ) : (
                          <span
                            className={
                              story.visibility === 'published'
                                ? 'text-emerald-400 font-medium'
                                : story.visibility === 'draft'
                                  ? 'text-[#E5A93C] font-medium'
                                  : 'text-rose-400 font-medium'
                            }
                          >
                            {story.visibility}
                          </span>
                        )}
                        <span className="text-[#55524B]">·</span>
                        <span className="text-[#A39E93]">{story.creatorName}</span>
                        <span className="text-[#55524B]">·</span>
                        <span className="text-[#A39E93] uppercase">{story.language}</span>
                        <span className="text-[#55524B]">·</span>
                        <span className="text-[#A39E93] tabular-nums">
                          {displayEps.length} {t('common.episodes')}
                        </span>
                      </div>
                      <h3 className="font-display text-lg font-semibold text-[#F5F3EE] truncate">
                        {lang === 'hi' ? story.titleHi : story.title}
                      </h3>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      {!story.isDeleted ? (
                        <>
                          <select
                            aria-label={`Visibility for ${story.title}`}
                            value={story.visibility}
                            onChange={(e) =>
                              handleStoryVisibility(story, e.target.value as StoryVisibility)
                            }
                            className="h-9 px-2.5 rounded-lg bg-[#0B0B0E] border border-white/15 text-xs text-[#F5F3EE]"
                          >
                            <option value="published">{t('admin.publishAction')}</option>
                            <option value="draft">{t('admin.draftAction')}</option>
                            <option value="archived">{t('admin.hideAction')}</option>
                          </select>

                          <button
                            type="button"
                            onClick={() => handleStoryCuration(story, 'isFeatured')}
                            className={`min-h-[36px] px-3 rounded-lg text-xs font-medium border transition-colors ${
                              story.isFeatured
                                ? 'bg-[#E5A93C]/20 border-[#E5A93C]/60 text-[#F3C669]'
                                : 'bg-[#0B0B0E] border-white/10 text-[#A39E93]'
                            }`}
                          >
                            {t('admin.featuredLabel')}
                          </button>

                          <button
                            type="button"
                            onClick={() => handleStoryCuration(story, 'isEditorsPick')}
                            className={`min-h-[36px] px-3 rounded-lg text-xs font-medium border transition-colors ${
                              story.isEditorsPick
                                ? 'bg-[#E5A93C]/20 border-[#E5A93C]/60 text-[#F3C669]'
                                : 'bg-[#0B0B0E] border-white/10 text-[#A39E93]'
                            }`}
                          >
                            {t('admin.editorsPickLabel')}
                          </button>

                          <button
                            type="button"
                            onClick={() => handleStoryCuration(story, 'isTrending')}
                            className={`min-h-[36px] px-3 rounded-lg text-xs font-medium border transition-colors ${
                              story.isTrending
                                ? 'bg-[#E5A93C]/20 border-[#E5A93C]/60 text-[#F3C669]'
                                : 'bg-[#0B0B0E] border-white/10 text-[#A39E93]'
                            }`}
                          >
                            {t('admin.trendingLabel')}
                          </button>

                          <button
                            type="button"
                            onClick={() => setStoryModal({ open: true, story })}
                            className="min-h-[36px] px-3 rounded-lg bg-[#0B0B0E] border border-white/15 text-xs text-[#F5F3EE] hover:border-[#E5A93C]/50 inline-flex items-center gap-1.5"
                          >
                            <Pencil className="w-3.5 h-3.5" aria-hidden="true" />
                            {t('common.edit')}
                          </button>

                          <button
                            type="button"
                            onClick={() => setExpandedStoryId(expanded ? null : story.id)}
                            className="min-h-[36px] px-3 rounded-lg bg-[#1C1C22] border border-white/10 text-xs text-[#F5F3EE]"
                          >
                            {t('admin.manageEpisodesBtn')} ({activeStoryEps.length})
                          </button>

                          <button
                            type="button"
                            disabled={busyId === `soft-del-story-${story.id}`}
                            onClick={() => handleSoftDeleteStory(story)}
                            aria-label={`${t('admin.moveToTrashBtn')} ${story.title}`}
                            title={t('admin.moveToTrashBtn')}
                            className="min-h-[36px] px-2.5 rounded-lg border border-rose-500/30 text-rose-300 hover:bg-rose-500/10 inline-flex items-center gap-1 text-xs"
                          >
                            <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                            <span className="hidden xl:inline">{t('admin.moveToTrashBtn')}</span>
                          </button>
                        </>
                      ) : (
                        <>
                          <button
                            type="button"
                            disabled={busyId === `restore-story-${story.id}`}
                            onClick={() => handleRestoreStory(story)}
                            className="min-h-[36px] px-3 rounded-lg border border-emerald-500/40 text-emerald-300 hover:bg-emerald-500/10 text-xs font-medium inline-flex items-center gap-1.5"
                          >
                            <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
                            {t('admin.restoreBtn')}
                          </button>
                          {actorRoleDef.canDeletePermanently && (
                            <button
                              type="button"
                              disabled={busyId === `del-story-${story.id}`}
                              onClick={() => handleDeleteStory(story)}
                              className="min-h-[36px] px-3 rounded-lg border border-rose-500/40 text-rose-300 hover:bg-rose-500/15 text-xs font-medium inline-flex items-center gap-1.5"
                            >
                              <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                              {t('admin.deletePermanentlyBtn')}
                            </button>
                          )}
                        </>
                      )}
                    </div>
                  </div>

                  {/* Expandable Story Override & Episode CMS */}
                  {expanded && !story.isDeleted && (
                    <div className="pt-3 border-t border-white/[0.06] space-y-3">
                      {/* Story-Level Coin Price Override + Add Episode */}
                      <div className="rounded-xl bg-[#0B0B0E] border border-[#E5A93C]/25 px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
                        <div className="space-y-0.5">
                          <p className="font-semibold text-[#F3C669] flex items-center gap-1.5">
                            <Star className="w-3.5 h-3.5 text-[#E5A93C] fill-[#E5A93C]" aria-hidden="true" />
                            {t('admin.storyPriceOverrideLabel')}
                          </p>
                          <p className="text-[#A39E93]">
                            {typeof story.priceOverrideCoins === 'number'
                              ? t('admin.storyOverrideActive', {
                                  price: String(story.priceOverrideCoins),
                                })
                              : t('admin.storyOverrideNone')}
                          </p>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <input
                            type="number"
                            min={0}
                            max={100000}
                            aria-label={`Story price override in stars for ${story.title}`}
                            placeholder="Stars"
                            value={
                              storyOverrideDrafts[story.id] ??
                              (typeof story.priceOverrideCoins === 'number'
                                ? String(story.priceOverrideCoins)
                                : '')
                            }
                            onChange={(e) =>
                              setStoryOverrideDrafts({
                                ...storyOverrideDrafts,
                                [story.id]: e.target.value,
                              })
                            }
                            className="w-24 h-9 px-2.5 rounded-lg bg-[#141418] border border-white/15 text-xs text-[#F5F3EE] tabular-nums"
                          />
                          <button
                            type="button"
                            disabled={busyId === `story-override-${story.id}`}
                            onClick={() => {
                              const raw =
                                storyOverrideDrafts[story.id] ??
                                (typeof story.priceOverrideCoins === 'number'
                                  ? String(story.priceOverrideCoins)
                                  : '');
                              if (raw.trim() === '') return;
                              const parsed = Math.max(
                                0,
                                Math.min(100_000, Math.floor(Number(raw) || 0))
                              );
                              handleStoryPriceOverride(story, parsed);
                            }}
                            className="h-9 px-3 rounded-lg bg-[#E5A93C] text-[#0B0B0E] text-xs font-semibold hover:bg-[#F3C669] disabled:opacity-50"
                          >
                            {t('admin.applyOverrideBtn')}
                          </button>
                          {typeof story.priceOverrideCoins === 'number' && (
                            <button
                              type="button"
                              disabled={busyId === `story-override-${story.id}`}
                              onClick={() => {
                                setStoryOverrideDrafts((prev) => ({ ...prev, [story.id]: '' }));
                                handleStoryPriceOverride(story, null);
                              }}
                              className="h-9 px-3 rounded-lg border border-white/15 text-xs text-[#D6D2C9] hover:text-[#F5F3EE]"
                            >
                              {t('admin.clearOverrideBtn')}
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() =>
                              setEpisodeModal({ open: true, episode: null, defaultStoryId: story.id })
                            }
                            className="h-9 px-3 rounded-lg bg-[#1C1C22] border border-[#E5A93C]/40 text-xs font-medium text-[#F3C669] hover:bg-[#E5A93C] hover:text-[#0B0B0E] inline-flex items-center gap-1"
                          >
                            <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                            {t('admin.newEpisodeBtn')}
                          </button>
                        </div>
                      </div>

                      {activeStoryEps.map((ep) => {
                        const draftVal = episodePriceDrafts[ep.id] ?? String(ep.priceCoins ?? 0);
                        const needsReplacement = hasAnyUnavailableEpisodeMedia(ep);
                        const hasPlayableVideo =
                          Boolean(ep.videoMediaRef) && !isMediaRefUnavailable(ep.videoMediaRef);
                        return (
                          <div
                            key={ep.id}
                            className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[#0B0B0E] border border-white/[0.06] px-4 py-2.5 text-xs"
                          >
                            <div className="flex flex-wrap items-center gap-2 min-w-0">
                              <span className="text-[#F5F3EE] truncate">
                                Ep {ep.episodeNumber}: {lang === 'hi' ? ep.titleHi : ep.title}
                              </span>
                              {needsReplacement && (
                                <span className="px-2 py-0.5 rounded-full bg-amber-500/15 border border-amber-400/35 text-amber-200 text-[10px] font-medium whitespace-nowrap">
                                  {MEDIA_UNAVAILABLE_SHORT}
                                </span>
                              )}
                            </div>
                            <div className="flex flex-wrap items-center gap-2">
                              {hasPlayableVideo && (
                                <button
                                  type="button"
                                  onClick={() => void playEpisode(story, ep, 0, undefined, 'video')}
                                  className="h-8 px-2.5 rounded-lg bg-[#E5A93C]/15 border border-[#E5A93C]/40 text-xs font-medium text-[#F3C669] hover:bg-[#E5A93C] hover:text-[#0B0B0E] inline-flex items-center gap-1 transition-colors"
                                >
                                  <Play className="w-3 h-3 fill-current" aria-hidden="true" />
                                  {t('studio.videoPreviewBtn')}
                                </button>
                              )}
                              <button
                                type="button"
                                data-testid={`admin-ep-edit-${ep.id}`}
                                onClick={() =>
                                  setEpisodeModal({
                                    open: true,
                                    episode: ep,
                                    defaultStoryId: story.id,
                                  })
                                }
                                className={`h-8 px-2.5 rounded-lg border text-xs inline-flex items-center gap-1 ${
                                  needsReplacement
                                    ? 'bg-amber-500/15 border-amber-400/40 text-amber-200 hover:bg-amber-500/25 font-medium'
                                    : 'bg-[#141418] border-white/15 text-[#D6D2C9] hover:text-[#F5F3EE]'
                                }`}
                              >
                                <Pencil className="w-3 h-3" aria-hidden="true" />
                                {needsReplacement ? 'Replace Media' : t('common.edit')}
                              </button>
                              <label className="inline-flex items-center gap-1.5 text-[#A39E93]">
                                <Star className="w-3.5 h-3.5 text-[#E5A93C] fill-[#E5A93C]" aria-hidden="true" />
                                <input
                                  type="number"
                                  min={0}
                                  max={100000}
                                  aria-label={`Price in stars for Episode ${ep.episodeNumber}`}
                                  value={draftVal}
                                  onChange={(e) =>
                                    setEpisodePriceDrafts({
                                      ...episodePriceDrafts,
                                      [ep.id]: e.target.value,
                                    })
                                  }
                                  className="w-20 h-8 px-2 rounded-lg bg-[#141418] border border-white/15 text-xs text-[#F5F3EE] tabular-nums"
                                />
                              </label>
                              <button
                                type="button"
                                data-testid={`admin-save-ep-price-${ep.id}`}
                                disabled={busyId === `ep-price-${ep.id}`}
                                onClick={() => handleEpisodePriceSave(ep)}
                                className="h-8 px-2.5 rounded-lg bg-[#1C1C22] border border-[#E5A93C]/40 text-xs font-medium text-[#F3C669] hover:bg-[#E5A93C] hover:text-[#0B0B0E] transition-colors"
                              >
                                {t('common.save')}
                              </button>
                              <button
                                type="button"
                                disabled={busyId === `ep-soft-del-${ep.id}`}
                                onClick={() => handleSoftDeleteEpisode(ep)}
                                aria-label={`${t('admin.moveToTrashBtn')} Episode ${ep.episodeNumber}`}
                                title={t('admin.moveToTrashBtn')}
                                className="h-8 px-2.5 rounded-lg border border-rose-500/30 text-rose-300 hover:bg-rose-500/10"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </div>
                        );
                      })}

                      {trashedStoryEps.length > 0 && (
                        <div className="pt-2 space-y-2">
                          <p className="text-[11px] uppercase tracking-wider text-rose-300/80 font-semibold">
                            {t('admin.trashedEpisodesHeading')} ({trashedStoryEps.length})
                          </p>
                          {trashedStoryEps.map((ep) => (
                            <div
                              key={ep.id}
                              className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-rose-950/20 border border-rose-500/25 px-4 py-2 text-xs"
                            >
                              <div className="min-w-0 space-y-0.5">
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className="text-[#D6D2C9] truncate">
                                    Ep {ep.episodeNumber}: {lang === 'hi' ? ep.titleHi : ep.title}
                                  </span>
                                  {(ep.softDeleteTag || ep.isDeleted) && (
                                    <span className="px-1.5 py-0.5 rounded bg-amber-500/15 border border-amber-400/35 text-amber-200 font-mono text-[10px] font-semibold">
                                      {ep.softDeleteTag || '_dot'}
                                    </span>
                                  )}
                                </div>
                                {ep.audioRef?.id && (
                                  <p className="text-[10px] text-[#8A857B] font-mono break-all">
                                    {ep.audioRef.id}
                                  </p>
                                )}
                              </div>
                              <div className="flex items-center gap-2">
                                <button
                                  type="button"
                                  disabled={busyId === `ep-restore-${ep.id}`}
                                  onClick={() => handleRestoreEpisode(ep)}
                                  className="h-8 px-2.5 rounded-lg border border-emerald-500/40 text-emerald-300 hover:bg-emerald-500/10 inline-flex items-center gap-1"
                                >
                                  <RotateCcw className="w-3 h-3" aria-hidden="true" />
                                  {t('admin.restoreBtn')}
                                </button>
                                <button
                                  type="button"
                                  disabled={busyId === `ep-del-${ep.id}`}
                                  onClick={() => handleDeleteEpisode(ep)}
                                  className="h-8 px-2.5 rounded-lg border border-rose-500/40 text-rose-300 hover:bg-rose-500/15 inline-flex items-center gap-1"
                                >
                                  <Trash2 className="w-3 h-3" aria-hidden="true" />
                                  {t('admin.deletePermanentlyBtn')}
                                </button>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {/* Standalone soft-deleted episodes from active stories */}
          {storyViewMode === 'trash' && standaloneTrashedEpisodes.length > 0 && (
            <div className="rounded-2xl bg-[#141418] border border-rose-500/25 p-5 space-y-3">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-rose-300">
                {t('admin.trashedEpisodesHeading')} ({standaloneTrashedEpisodes.length})
              </h3>
              <div className="space-y-2">
                {standaloneTrashedEpisodes.map((ep) => {
                  const parent = (bundle?.stories ?? []).find((s) => s.id === ep.storyId);
                  return (
                    <div
                      key={ep.id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[#0B0B0E] border border-white/[0.06] px-4 py-2.5 text-xs"
                    >
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <p className="text-[#F5F3EE] font-medium truncate">
                            Ep {ep.episodeNumber}: {lang === 'hi' ? ep.titleHi : ep.title}
                          </p>
                          <span
                            data-testid={`admin-ep-dot-badge-${ep.id}`}
                            className="px-1.5 py-0.5 rounded bg-amber-500/15 border border-amber-400/35 text-amber-200 font-mono text-[10px] font-semibold"
                          >
                            {ep.softDeleteTag || '_dot'}
                          </span>
                        </div>
                        {parent && (
                          <p className="text-[11px] text-[#8A857B] truncate">
                            {parent.title} · Media file kept safely (hidden in app)
                          </p>
                        )}
                        {(ep.audioRef?.id || ep.videoMediaRef?.id) && (
                          <p className="text-[10px] text-[#7E7970] font-mono break-all">
                            {ep.audioRef?.id || ep.videoMediaRef?.id}
                          </p>
                        )}
                      </div>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          disabled={busyId === `ep-restore-${ep.id}`}
                          onClick={() => handleRestoreEpisode(ep)}
                          className="h-8 px-2.5 rounded-lg border border-emerald-500/40 text-emerald-300 hover:bg-emerald-500/10 inline-flex items-center gap-1"
                        >
                          <RotateCcw className="w-3 h-3" aria-hidden="true" />
                          {t('admin.restoreBtn')}
                        </button>
                        <button
                          type="button"
                          disabled={busyId === `ep-del-${ep.id}`}
                          onClick={() => handleDeleteEpisode(ep)}
                          className="h-8 px-2.5 rounded-lg border border-rose-500/40 text-rose-300 hover:bg-rose-500/15 inline-flex items-center gap-1"
                        >
                          <Trash2 className="w-3 h-3" aria-hidden="true" />
                          {t('admin.deletePermanentlyBtn')}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </section>
      )}

      {/* TAB 3B: COINS & ECONOMY */}
      {activeTab === 'economy' && (
        <section className="space-y-8">
          {profile && (actorTier==='chief'||actorTier==='co_chief') && (
            <PaymentRecoveryPanel key={profile.uid} hindi={lang==='hi'} />
          )}
          {/* Daily Free Episode Settings */}
          <form
            onSubmit={handleSaveEconomySettings}
            className="rounded-2xl bg-[#141418] border border-white/[0.08] p-6 space-y-4"
          >
            <div className="flex items-start justify-between gap-4">
              <div className="space-y-1">
                <h2 className="font-display text-xl font-semibold text-[#F5F3EE] flex items-center gap-2">
                  <Gift className="w-5 h-5 text-[#E5A93C]" aria-hidden="true" />
                  {t('admin.dailyFreeHeading')}
                </h2>
                <p className="text-xs text-[#A39E93]">{t('admin.dailyFreeDesc')}</p>
              </div>
            </div>

            <div className="flex flex-wrap items-end gap-5">
              <label className="min-h-[44px] inline-flex items-center gap-2.5 text-sm text-[#F5F3EE] cursor-pointer">
                <input
                  type="checkbox"
                  checked={dailyFreeEnabled}
                  onChange={(e) => setDailyFreeEnabled(e.target.checked)}
                  className="w-4 h-4 accent-[#E5A93C]"
                />
                {t('admin.dailyFreeEnabledLabel')}
              </label>

              <div className="space-y-1">
                <label htmlFor="admin-daily-limit" className="text-xs text-[#A39E93] block">
                  {t('admin.dailyFreeLimitLabel')}
                </label>
                <input
                  id="admin-daily-limit"
                  type="number"
                  min={0}
                  max={20}
                  disabled={!dailyFreeEnabled}
                  value={dailyFreeLimit}
                  onChange={(e) =>
                    setDailyFreeLimit(Math.max(0, Math.min(20, Math.floor(Number(e.target.value) || 0))))
                  }
                  className="w-28 h-11 px-3 rounded-xl bg-[#0B0B0E] border border-white/10 text-sm text-[#F5F3EE] tabular-nums disabled:opacity-50"
                />
              </div>

              <button
                type="submit"
                disabled={busyId === 'economy-settings'}
                className="min-h-[44px] px-5 rounded-xl bg-[#E5A93C] text-[#0B0B0E] text-xs font-semibold hover:bg-[#F3C669] disabled:opacity-50"
              >
                {t('admin.saveEconomyBtn')}
              </button>
            </div>
          </form>

          {/* Rewarded Ads (Watch Ad & Earn Stars) Admin Controls */}
          <form
            onSubmit={handleSaveRewardedAdSettings}
            data-testid="admin-rewarded-ads-form"
            className="rounded-2xl bg-[#141418] border border-emerald-500/20 p-6 space-y-4"
          >
            <div className="space-y-1">
              <h2 className="font-display text-xl font-semibold text-[#F5F3EE] flex items-center gap-2">
                <Tv className="w-5 h-5 text-emerald-400" aria-hidden="true" />
                {lang === 'hi' ? 'रिवॉर्डेड विज्ञापन (विज्ञापन देखें और स्टार्स कमाएँ)' : 'Rewarded Ads (Watch & Earn Stars)'}
              </h2>
              <p className="text-xs text-[#A39E93]">
                {lang === 'hi'
                  ? 'पूरा विज्ञापन देखने के बाद मिलने वाले स्टार्स, प्रति दिन सीमा और अवधि नियंत्रित करें। खरीदें (Buy Stars) बटन से अलग दिखता है।'
                  : 'Control Stars earned after completing an ad, daily watch cap, and preview timer duration. Kept separate from Buy Stars.'}
              </p>
            </div>

            <div className="flex flex-wrap items-end gap-4">
              <label className="min-h-[44px] inline-flex items-center gap-2.5 text-sm text-[#F5F3EE] cursor-pointer">
                <input
                  type="checkbox"
                  data-testid="admin-ad-enabled-checkbox"
                  checked={adEnabled}
                  onChange={(e) => setAdEnabled(e.target.checked)}
                  className="w-4 h-4 accent-emerald-400"
                />
                {lang === 'hi' ? 'रिवॉर्डेड विज्ञापन चालू रखें' : 'Enable Rewarded Ads'}
              </label>

              <div className="space-y-1">
                <label htmlFor="admin-ad-stars" className="text-xs text-[#A39E93] block">
                  {lang === 'hi' ? 'प्रति विज्ञापन स्टार्स' : 'Stars per Ad'}
                </label>
                <input
                  id="admin-ad-stars"
                  data-testid="admin-ad-stars-input"
                  type="number"
                  min={1}
                  max={100}
                  disabled={!adEnabled}
                  value={adRewardStars}
                  onChange={(e) =>
                    setAdRewardStars(Math.max(1, Math.min(100, Math.floor(Number(e.target.value) || 1))))
                  }
                  className="w-24 h-11 px-3 rounded-xl bg-[#0B0B0E] border border-white/10 text-sm text-[#F5F3EE] tabular-nums disabled:opacity-50"
                />
              </div>

              <div className="space-y-1">
                <label htmlFor="admin-ad-limit" className="text-xs text-[#A39E93] block">
                  {lang === 'hi' ? 'दैनिक सीमा (UTC)' : 'Daily Limit (UTC)'}
                </label>
                <input
                  id="admin-ad-limit"
                  data-testid="admin-ad-limit-input"
                  type="number"
                  min={0}
                  max={50}
                  disabled={!adEnabled}
                  value={adDailyLimit}
                  onChange={(e) =>
                    setAdDailyLimit(Math.max(0, Math.min(50, Math.floor(Number(e.target.value) || 0))))
                  }
                  className="w-24 h-11 px-3 rounded-xl bg-[#0B0B0E] border border-white/10 text-sm text-[#F5F3EE] tabular-nums disabled:opacity-50"
                />
              </div>

              <div className="space-y-1">
                <label htmlFor="admin-ad-duration" className="text-xs text-[#A39E93] block">
                  {lang === 'hi' ? 'अवधि (सेकंड)' : 'Duration (sec)'}
                </label>
                <input
                  id="admin-ad-duration"
                  data-testid="admin-ad-duration-input"
                  type="number"
                  min={3}
                  max={60}
                  disabled={!adEnabled}
                  value={adDurationSec}
                  onChange={(e) =>
                    setAdDurationSec(Math.max(3, Math.min(60, Math.floor(Number(e.target.value) || 3))))
                  }
                  className="w-24 h-11 px-3 rounded-xl bg-[#0B0B0E] border border-white/10 text-sm text-[#F5F3EE] tabular-nums disabled:opacity-50"
                />
              </div>

              <button
                type="submit"
                data-testid="admin-ad-save-btn"
                disabled={busyId === 'rewarded-ad-settings'}
                className="min-h-[44px] px-5 rounded-xl bg-emerald-500 text-[#0B0B0E] text-xs font-semibold hover:bg-emerald-400 disabled:opacity-50"
              >
                {lang === 'hi' ? 'विज्ञापन सेटिंग्स सेव करें' : 'Save Ad Settings'}
              </button>
            </div>
          </form>

          {/* Coin Packages CRUD */}
          <div className="rounded-2xl bg-[#141418] border border-white/[0.08] p-6 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="space-y-1">
                <h2 className="font-display text-xl font-semibold text-[#F5F3EE] flex items-center gap-2">
                  <Star className="w-5 h-5 text-[#E5A93C] fill-[#E5A93C]" aria-hidden="true" />
                  {t('admin.coinPackagesHeading')}
                </h2>
                <p className="text-xs text-[#A39E93]">{t('admin.coinPackagesDesc')}</p>
              </div>
              <button
                type="button"
                onClick={openAddPackage}
                className="min-h-[44px] px-4 rounded-xl bg-[#E5A93C] text-[#0B0B0E] text-xs font-semibold hover:bg-[#F3C669] inline-flex items-center gap-2"
              >
                <Plus className="w-4 h-4" aria-hidden="true" />
                {t('admin.newPackageBtn')}
              </button>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {(bundle?.coinPackages ?? []).map((pkg) => (
                <div
                  key={pkg.id}
                  className="rounded-xl bg-[#0B0B0E] border border-white/[0.08] p-4 flex flex-wrap items-center justify-between gap-3"
                >
                  <div className="space-y-1 min-w-0">
                    <div className="flex items-center gap-2 text-xs">
                      <span className="text-[#E5A93C] tabular-nums">#{pkg.sortOrder}</span>
                      <span className={pkg.active ? 'text-emerald-400' : 'text-[#8A857B]'}>
                        {pkg.active ? t('admin.activeLabel') : t('common.archived')}
                      </span>
                    </div>
                    <p className="text-sm font-semibold text-[#F5F3EE] truncate">
                      {pkg.name} {pkg.nameHi ? `· ${pkg.nameHi}` : ''}
                    </p>
                    <p className="text-xs text-[#A39E93] tabular-nums">
                      {pkg.coins} + {pkg.bonusCoins} bonus ={' '}
                      <strong className="text-[#F3C669]">{pkg.coins + pkg.bonusCoins}</strong>{' '}
                      {t('coins.unit')} · {formatInr(pkg.priceInr)}
                    </p>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => handleTogglePackageActive(pkg)}
                      className="min-h-[36px] px-3 rounded-lg bg-[#141418] border border-white/10 text-xs text-[#D6D2C9]"
                    >
                      {pkg.active ? t('admin.hideAction') : t('admin.enableBtn')}
                    </button>
                    <button
                      type="button"
                      onClick={() => openEditPackage(pkg)}
                      className="min-h-[36px] px-3 rounded-lg bg-[#1C1C22] border border-white/10 text-xs text-[#F5F3EE]"
                    >
                      {t('common.edit')}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDeleteCoinPackage(pkg)}
                      aria-label={`${t('common.delete')} ${pkg.name}`}
                      className="min-h-[36px] px-2.5 rounded-lg border border-rose-500/30 text-rose-300"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Admin Star Adjustment (Add / Deduct with Mandatory Reason) */}
          {(() => {
            const selectedUserWallet = (bundle?.wallets ?? []).find((w) => w.uid === adjTargetUid);
            const currentBalance = selectedUserWallet?.balance ?? 0;
            const parsedPositive = Math.trunc(Math.abs(Number(adjAmount) || 0));
            const signedDelta = adjMode === 'deduct' ? -parsedPositive : parsedPositive;
            const projectedBalance = currentBalance + signedDelta;
            const wouldGoNegative = projectedBalance < 0;
            const reasonTooShort = adjNote.trim().length < 3;

            return (
              <form
                onSubmit={handleAdminWalletAdjust}
                data-testid="admin-star-adjust-form"
                className="rounded-2xl bg-[#141418] border border-white/[0.08] p-6 space-y-4"
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="space-y-1">
                    <h2 className="font-display text-xl font-semibold text-[#F5F3EE] flex items-center gap-2">
                      <Wallet className="w-5 h-5 text-[#E5A93C]" aria-hidden="true" />
                      {t('admin.walletAdjustHeading')}
                    </h2>
                    <p className="text-xs text-[#A39E93]">{t('admin.walletAdjustDesc')}</p>
                  </div>

                  {/* Add / Subtract Segmented Toggle */}
                  <div
                    role="group"
                    aria-label={lang === 'hi' ? 'स्टार्स जोड़ें या घटाएँ' : 'Add or deduct stars'}
                    className="inline-flex rounded-xl bg-[#0B0B0E] border border-white/10 p-1 gap-1"
                  >
                    <button
                      type="button"
                      data-testid="admin-adjust-mode-add"
                      aria-pressed={adjMode === 'add'}
                      onClick={() => setAdjMode('add')}
                      className={`min-h-[38px] px-3.5 rounded-lg text-xs font-semibold inline-flex items-center gap-1.5 transition-colors ${
                        adjMode === 'add'
                          ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                          : 'text-[#A39E93] hover:text-[#F5F3EE]'
                      }`}
                    >
                      <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                      {lang === 'hi' ? 'स्टार्स जोड़ें' : 'Add Stars'}
                    </button>
                    <button
                      type="button"
                      data-testid="admin-adjust-mode-deduct"
                      aria-pressed={adjMode === 'deduct'}
                      onClick={() => {
                        setAdjMode('deduct');
                        setAdjType('admin_adjust');
                      }}
                      className={`min-h-[38px] px-3.5 rounded-lg text-xs font-semibold inline-flex items-center gap-1.5 transition-colors ${
                        adjMode === 'deduct'
                          ? 'bg-rose-500/20 text-rose-300 border border-rose-500/40'
                          : 'text-[#A39E93] hover:text-[#F5F3EE]'
                      }`}
                    >
                      <Minus className="w-3.5 h-3.5" aria-hidden="true" />
                      {lang === 'hi' ? 'स्टार्स घटाएँ' : 'Deduct Stars'}
                    </button>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
                  <div className="space-y-1 sm:col-span-2">
                    <label htmlFor="adj-user" className="text-xs text-[#A39E93] block">
                      {t('admin.selectUserLabel')}
                    </label>
                    <select
                      id="adj-user"
                      value={adjTargetUid}
                      onChange={(e) => setAdjTargetUid(e.target.value)}
                      className="w-full h-11 px-3 rounded-xl bg-[#0B0B0E] border border-white/10 text-sm text-[#F5F3EE]"
                    >
                      {(bundle?.users ?? []).map((u) => {
                        const userWallet = (bundle?.wallets ?? []).find((w) => w.uid === u.uid);
                        return (
                          <option key={u.uid} value={u.uid}>
                            {u.displayName} ({u.email || u.phoneNumber || u.uid}) —{' '}
                            {userWallet?.balance ?? 0} {t('coins.unit').toLowerCase()}
                          </option>
                        );
                      })}
                    </select>
                  </div>

                  <div className="space-y-1">
                    <label htmlFor="adj-type" className="text-xs text-[#A39E93] block">
                      {t('admin.adjustTypeLabel')}
                    </label>
                    <select
                      id="adj-type"
                      value={adjMode === 'deduct' ? 'admin_adjust' : adjType}
                      disabled={adjMode === 'deduct'}
                      onChange={(e) =>
                        setAdjType(
                          e.target.value as Extract<
                            CoinTransactionType,
                            'admin_adjust' | 'bonus' | 'refund'
                          >
                        )
                      }
                      className="w-full h-11 px-3 rounded-xl bg-[#0B0B0E] border border-white/10 text-sm text-[#F5F3EE] disabled:opacity-70"
                    >
                      {adjMode === 'deduct' ? (
                        <option value="admin_adjust">
                          {lang === 'hi' ? 'मैन्युअल कटौती' : 'Manual Deduction'}
                        </option>
                      ) : (
                        <>
                          <option value="bonus">{t('wallet.txTypeBonus')}</option>
                          <option value="refund">{t('wallet.txTypeRefund')}</option>
                          <option value="admin_adjust">{t('wallet.txTypeAdmin')}</option>
                        </>
                      )}
                    </select>
                  </div>

                  <div className="space-y-1">
                    <label htmlFor="adj-amount" className="text-xs text-[#A39E93] block">
                      {adjMode === 'deduct'
                        ? lang === 'hi'
                          ? 'घटाने के स्टार्स'
                          : 'Stars to Deduct'
                        : lang === 'hi'
                          ? 'जोड़ने के स्टार्स'
                          : 'Stars to Add'}
                    </label>
                    <input
                      id="adj-amount"
                      data-testid="admin-adjust-amount-input"
                      type="number"
                      min={1}
                      step={1}
                      value={adjAmount}
                      onChange={(e) => setAdjAmount(e.target.value.replace(/^-/, ''))}
                      className="w-full h-11 px-3 rounded-xl bg-[#0B0B0E] border border-white/10 text-sm text-[#F5F3EE] tabular-nums"
                    />
                  </div>
                </div>

                {/* Live Balance Preview */}
                {adjTargetUid && (
                  <div className="rounded-xl bg-[#0B0B0E] border border-white/[0.06] px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs tabular-nums">
                    <span className="text-[#A39E93] inline-flex items-center gap-1.5">
                      <Star className="w-3.5 h-3.5 text-[#E5A93C] fill-[#E5A93C]" aria-hidden="true" />
                      {lang === 'hi' ? 'वर्तमान बैलेंस:' : 'Current balance:'}{' '}
                      <strong className="text-[#F5F3EE]">
                        {currentBalance.toLocaleString()} {t('coins.unit')}
                      </strong>
                    </span>
                    <span className={wouldGoNegative ? 'text-rose-400 font-semibold' : 'text-[#D6D2C9]'}>
                      {lang === 'hi' ? 'समायोजन के बाद:' : 'After adjustment:'}{' '}
                      <strong
                        className={
                          wouldGoNegative
                            ? 'text-rose-400'
                            : adjMode === 'deduct'
                              ? 'text-amber-300'
                              : 'text-emerald-400'
                        }
                      >
                        {projectedBalance.toLocaleString()} {t('coins.unit')}
                      </strong>
                      {wouldGoNegative &&
                        (lang === 'hi'
                          ? ' (अपर्याप्त बैलेंस — शून्य से कम नहीं हो सकता)'
                          : ' (Insufficient balance — cannot drop below 0)')}
                    </span>
                  </div>
                )}

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <label htmlFor="adj-reason" className="text-xs font-medium text-[#D6D2C9]">
                      {lang === 'hi' ? 'कारण (अनिवार्य)' : 'Reason (required)'}{' '}
                      <span className="text-rose-400">*</span>
                    </label>
                    <span className="text-[11px] text-[#8A857B] tabular-nums">
                      {adjNote.trim().length} / 240
                    </span>
                  </div>
                  <div className="flex flex-col sm:flex-row gap-3">
                    <input
                      id="adj-reason"
                      data-testid="admin-adjust-reason-input"
                      type="text"
                      required
                      minLength={3}
                      maxLength={240}
                      placeholder={t('admin.adjustNotePlaceholder')}
                      value={adjNote}
                      onChange={(e) => setAdjNote(e.target.value)}
                      className="flex-1 h-11 px-3.5 rounded-xl bg-[#0B0B0E] border border-white/10 text-sm text-[#F5F3EE] focus:border-[#E5A93C]/60 focus:outline-none"
                    />
                    <button
                      type="submit"
                      data-testid="admin-adjust-submit-btn"
                      disabled={busyId === 'wallet-adjust' || wouldGoNegative}
                      className={`min-h-[44px] px-5 rounded-xl text-xs font-semibold disabled:opacity-50 whitespace-nowrap transition-colors ${
                        adjMode === 'deduct'
                          ? 'bg-rose-500 text-white hover:bg-rose-400'
                          : 'bg-[#E5A93C] text-[#0B0B0E] hover:bg-[#F3C669]'
                      }`}
                    >
                      {adjMode === 'deduct'
                        ? lang === 'hi'
                          ? `-${parsedPositive || 0} स्टार्स घटाएँ`
                          : `Deduct ${parsedPositive || 0} Stars`
                        : lang === 'hi'
                          ? `+${parsedPositive || 0} स्टार्स जोड़ें`
                          : `Add ${parsedPositive || 0} Stars`}
                    </button>
                  </div>
                  {reasonTooShort && adjNote.length > 0 && (
                    <p className="text-[11px] text-amber-300">{t('admin.adjustNoteRequired')}</p>
                  )}
                </div>
              </form>
            );
          })()}
        </section>
      )}

      {/* TAB 4: CREATORS CRUD */}
      {activeTab === 'creators' && (
        <section className="space-y-4">
          <div className="flex justify-end">
            <button
              type="button"
              onClick={() => setCreatorModal({ open: true, creator: null })}
              className="min-h-[44px] px-5 rounded-xl bg-[#E5A93C] text-[#0B0B0E] text-xs font-semibold hover:bg-[#F3C669] inline-flex items-center gap-2"
            >
              <Plus className="w-4 h-4" aria-hidden="true" />
              {t('admin.newCreatorBtn')}
            </button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {(bundle?.creators ?? []).map((creator) => (
              <div
                key={creator.id}
                className="rounded-2xl bg-[#141418] border border-white/[0.08] p-5 flex flex-wrap items-center justify-between gap-4"
              >
                <div className="space-y-1 min-w-0">
                  <div className="flex items-center gap-2">
                    <h3 className="font-display text-lg font-semibold text-[#F5F3EE] truncate">
                      {creator.name}
                    </h3>
                    <span
                      className={`text-[11px] font-medium ${
                        creator.verified ? 'text-emerald-400' : 'text-[#8A857B]'
                      }`}
                    >
                      {creator.verified ? t('admin.verifiedLabel') : t('admin.unverifiedLabel')}
                    </span>
                  </div>
                  <p className="text-xs text-[#A39E93] tabular-nums">
                    {creator.handle} · {creator.storiesCount} stories · {creator.followersCount}{' '}
                    followers
                  </p>
                  {creator.folderSlug && (
                    <p className="text-[11px] font-mono text-[#7E7970] break-all">
                      Folder: Dhruv-Tales/{creator.folderSlug}/
                    </p>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <button
                    type="button"
                    disabled={busyId === `creator-${creator.id}`}
                    onClick={() => handleToggleCreatorVerified(creator)}
                    className="min-h-[36px] px-3 rounded-lg bg-[#0B0B0E] border border-white/15 text-xs font-medium text-[#F5F3EE] hover:border-[#E5A93C]/50 whitespace-nowrap"
                  >
                    {creator.verified ? t('admin.unverifyBtn') : t('admin.verifyBtn')}
                  </button>
                  <button
                    type="button"
                    onClick={() => setCreatorModal({ open: true, creator })}
                    className="min-h-[36px] px-3 rounded-lg bg-[#1C1C22] border border-white/10 text-xs text-[#F5F3EE] inline-flex items-center gap-1"
                  >
                    <Pencil className="w-3 h-3" aria-hidden="true" />
                    {t('common.edit')}
                  </button>
                  <button
                    type="button"
                    disabled={busyId === `creator-del-${creator.id}`}
                    onClick={() => handleDeleteCreator(creator)}
                    aria-label={`${t('common.delete')} ${creator.name}`}
                    className="min-h-[36px] px-2.5 rounded-lg border border-rose-500/30 text-rose-300 hover:bg-rose-500/10"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* TAB 5: CATEGORIES CRUD */}
      {activeTab === 'categories' && (
        <section className="space-y-4">
          <div className="flex justify-end">
            <button
              type="button"
              onClick={openAddCategory}
              className="min-h-[44px] px-5 rounded-xl bg-[#E5A93C] text-[#0B0B0E] text-xs font-semibold hover:bg-[#F3C669] inline-flex items-center gap-2"
            >
              <Plus className="w-4 h-4" aria-hidden="true" />
              {t('admin.newCategoryBtn')}
            </button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {(bundle?.categories ?? []).map((cat) => (
              <div
                key={cat.id}
                className="rounded-2xl bg-[#141418] border border-white/[0.08] p-4 flex items-center justify-between gap-3"
              >
                <div className="space-y-0.5 min-w-0">
                  <div className="flex items-center gap-2 text-xs">
                    <span className="text-[#E5A93C] tabular-nums">#{cat.sortOrder}</span>
                    <span className={cat.isActive ? 'text-emerald-400' : 'text-[#8A857B]'}>
                      {cat.isActive ? t('admin.activeLabel') : t('common.archived')}
                    </span>
                  </div>
                  <p className="text-sm font-semibold text-[#F5F3EE] truncate">
                    {cat.nameEn} · {cat.nameHi}
                  </p>
                  <p className="text-[11px] text-[#8A857B]">{cat.id}</p>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => handleToggleCategoryActive(cat)}
                    className="min-h-[36px] px-3 rounded-lg bg-[#0B0B0E] border border-white/10 text-xs text-[#D6D2C9]"
                  >
                    {cat.isActive ? t('admin.hideAction') : t('admin.enableBtn')}
                  </button>
                  <button
                    type="button"
                    onClick={() => openEditCategory(cat)}
                    className="min-h-[36px] px-3 rounded-lg bg-[#1C1C22] border border-white/10 text-xs text-[#F5F3EE]"
                  >
                    {t('common.edit')}
                  </button>
                  <button
                    type="button"
                    onClick={() => handleDeleteCategory(cat)}
                    aria-label={`${t('common.delete')} ${cat.nameEn}`}
                    className="min-h-[36px] px-2.5 rounded-lg border border-rose-500/30 text-rose-300"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* TAB 6: AUDIT LOGS & FRESH LAUNCH CLEANUP */}
      {activeTab === 'audit' && (
        <section className="space-y-5">
          {actorRoleDef.canLaunchCleanup && (
            <AdminLaunchCleanupPanel
              firebaseUser={firebaseUser}
              actor={profile}
              auditLogCount={summaryCounts.auditLogs}
              counts={{
                stories: summaryCounts.stories + summaryCounts.deletedStories,
                episodes: summaryCounts.episodes,
                creators: summaryCounts.creators,
                wallets: (bundle?.wallets ?? []).length,
                users: summaryCounts.users,
              }}
              onCompleted={async (message, didResetSiteSettings) => {
                if (didResetSiteSettings) {
                  applyLocalSiteSettings(DEFAULT_SITE_SETTINGS);
                }
                await Promise.all([loadBundle(), refreshCatalog(), refreshWallet()]);
                setFeedback({ type: 'success', text: message });
              }}
              onError={(message) => setFeedback({ type: 'error', text: message })}
            />
          )}

          <div className="rounded-xl bg-[#141418] border border-white/[0.08] px-4 py-3 text-xs text-[#A39E93] flex items-center gap-2.5">
            <ShieldCheck className="w-4 h-4 text-[#E5A93C] shrink-0" aria-hidden="true" />
            <span>{t('admin.auditNotice')}</span>
          </div>

          {(bundle?.auditLogs ?? []).length === 0 ? (
            <div className="rounded-2xl bg-[#141418] border border-white/[0.08] p-10 text-center text-sm text-[#A39E93]">
              {t('admin.noAuditLogs')}
            </div>
          ) : (
            <div className="rounded-2xl bg-[#141418] border border-white/[0.08] overflow-x-auto">
              <table className="w-full text-left text-xs border-collapse tabular-nums">
                <thead>
                  <tr className="border-b border-white/[0.08] bg-[#0B0B0E]/60 text-[#A39E93]">
                    <th className="py-3 px-4 font-medium">Timestamp</th>
                    <th className="py-3 px-4 font-medium">Admin</th>
                    <th className="py-3 px-4 font-medium">Action</th>
                    <th className="py-3 px-4 font-medium">Target</th>
                    <th className="py-3 px-4 font-medium">Summary</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/[0.06]">
                  {(bundle?.auditLogs ?? []).map((entry) => (
                    <tr key={entry.id} className="hover:bg-white/[0.02]">
                      <td className="py-3 px-4 text-[#8A857B] whitespace-nowrap">
                        {new Date(entry.createdAt).toLocaleString()}
                      </td>
                      <td className="py-3 px-4 text-[#D6D2C9] whitespace-nowrap">
                        {entry.actorEmail}
                      </td>
                      <td className="py-3 px-4 text-[#E5A93C] font-medium whitespace-nowrap">
                        {entry.action}
                      </td>
                      <td className="py-3 px-4 text-[#A39E93] whitespace-nowrap">
                        {entry.targetCollection}/{entry.targetId}
                      </td>
                      <td className="py-3 px-4 text-[#F5F3EE]">{entry.summary}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {/* CATEGORY MODAL */}
      {categoryModalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={t('admin.newCategoryBtn')}
          className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
        >
          <form
            onSubmit={handleSaveCategory}
            className="w-full max-w-md rounded-2xl bg-[#141418] border border-white/15 p-6 space-y-4"
          >
            <div className="flex items-center justify-between">
              <h2 className="font-display text-xl font-semibold text-[#F5F3EE]">
                {editingCategory ? t('common.edit') : t('admin.newCategoryBtn')}
              </h2>
              <button
                type="button"
                aria-label={t('common.close')}
                onClick={() => setCategoryModalOpen(false)}
                className="min-w-[44px] min-h-[44px] rounded-lg bg-[#0B0B0E] border border-white/10 text-[#A39E93] hover:text-[#F5F3EE] flex items-center justify-center shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {!editingCategory && (
              <div className="space-y-1">
                <label className="text-xs text-[#A39E93] block">{t('admin.categoryIdLabel')}</label>
                <input
                  type="text"
                  placeholder="e.g. sci-fi-myth"
                  value={catForm.id}
                  onChange={(e) => setCatForm({ ...catForm, id: e.target.value })}
                  className="w-full h-11 px-3 rounded-xl bg-[#0B0B0E] border border-white/10 text-sm text-[#F5F3EE]"
                />
              </div>
            )}

            <div className="space-y-1">
              <div className="flex items-center justify-between">
                <label className="text-xs text-[#A39E93] block">{t('admin.categoryNameEn')}</label>
                {modalTranslating.categoryName === 'en' && (
                  <span className="text-[11px] text-[#E5A93C]">Translating…</span>
                )}
              </div>
              <input
                type="text"
                required
                value={catForm.nameEn}
                onChange={(e) => {
                  const val = e.target.value;
                  setCatForm((prev) => ({ ...prev, nameEn: val }));
                  scheduleModalTranslation('categoryName', val, 'en', (translated) => {
                    setCatForm((prev) => ({ ...prev, nameHi: translated }));
                  });
                }}
                className="w-full h-11 px-3 rounded-xl bg-[#0B0B0E] border border-white/10 text-sm text-[#F5F3EE]"
              />
            </div>

            <div className="space-y-1">
              <div className="flex items-center justify-between">
                <label className="text-xs text-[#A39E93] block">{t('admin.categoryNameHi')}</label>
                {modalTranslating.categoryName === 'hi' && (
                  <span className="text-[11px] text-[#E5A93C]">अनुवाद हो रहा है…</span>
                )}
              </div>
              <input
                type="text"
                value={catForm.nameHi}
                onChange={(e) => {
                  const val = e.target.value;
                  setCatForm((prev) => ({ ...prev, nameHi: val }));
                  scheduleModalTranslation('categoryName', val, 'hi', (translated) => {
                    setCatForm((prev) => ({ ...prev, nameEn: translated }));
                  });
                }}
                className="w-full h-11 px-3 rounded-xl bg-[#0B0B0E] border border-white/10 text-sm text-[#F5F3EE]"
              />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <label className="text-xs text-[#A39E93] block">
                  {t('admin.categorySortOrder')}
                </label>
                <input
                  type="number"
                  min={0}
                  max={1000}
                  value={catForm.sortOrder}
                  onChange={(e) =>
                    setCatForm({ ...catForm, sortOrder: Number(e.target.value) || 0 })
                  }
                  className="w-full h-11 px-3 rounded-xl bg-[#0B0B0E] border border-white/10 text-sm text-[#F5F3EE] tabular-nums"
                />
              </div>
              <div className="flex items-end pb-2">
                <label className="flex items-center gap-2 text-xs text-[#D6D2C9] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={catForm.isActive}
                    onChange={(e) => setCatForm({ ...catForm, isActive: e.target.checked })}
                    className="w-4 h-4 accent-[#E5A93C]"
                  />
                  {t('admin.categoryActive')}
                </label>
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setCategoryModalOpen(false)}
                className="min-h-[44px] px-4 rounded-xl bg-[#1C1C22] text-xs font-medium text-[#F5F3EE]"
              >
                {t('common.cancel')}
              </button>
              <button
                type="submit"
                className="min-h-[44px] px-5 rounded-xl bg-[#E5A93C] text-[#0B0B0E] text-xs font-semibold hover:bg-[#F3C669]"
              >
                {t('admin.saveCategoryBtn')}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* COIN PACKAGE MODAL */}
      {pkgModalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={t('admin.newPackageBtn')}
          className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
        >
          <form
            onSubmit={handleSaveCoinPackage}
            className="w-full max-w-md rounded-2xl bg-[#141418] border border-white/15 p-6 space-y-4"
          >
            <div className="flex items-center justify-between">
              <h2 className="font-display text-xl font-semibold text-[#F5F3EE]">
                {editingPkg ? t('common.edit') : t('admin.newPackageBtn')}
              </h2>
              <button
                type="button"
                aria-label={t('common.close')}
                onClick={() => setPkgModalOpen(false)}
                className="min-w-[44px] min-h-[44px] rounded-lg bg-[#0B0B0E] border border-white/10 text-[#A39E93] hover:text-[#F5F3EE] flex items-center justify-center shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1">
                <div className="flex items-center justify-between">
                  <label className="text-xs text-[#A39E93] block">{t('admin.packageNameEn')}</label>
                  {modalTranslating.packageName === 'en' && (
                    <span className="text-[11px] text-[#E5A93C]">Translating…</span>
                  )}
                </div>
                <input
                  type="text"
                  required
                  maxLength={80}
                  value={pkgForm.name}
                  onChange={(e) => {
                    const val = e.target.value;
                    setPkgForm((prev) => ({ ...prev, name: val }));
                    scheduleModalTranslation('packageName', val, 'en', (translated) => {
                      setPkgForm((prev) => ({ ...prev, nameHi: translated }));
                    });
                  }}
                  className="w-full h-11 px-3 rounded-xl bg-[#0B0B0E] border border-white/10 text-sm text-[#F5F3EE]"
                />
              </div>
              <div className="space-y-1">
                <div className="flex items-center justify-between">
                  <label className="text-xs text-[#A39E93] block">{t('admin.packageNameHi')}</label>
                  {modalTranslating.packageName === 'hi' && (
                    <span className="text-[11px] text-[#E5A93C]">अनुवाद हो रहा है…</span>
                  )}
                </div>
                <input
                  type="text"
                  maxLength={80}
                  value={pkgForm.nameHi ?? ''}
                  onChange={(e) => {
                    const val = e.target.value;
                    setPkgForm((prev) => ({ ...prev, nameHi: val }));
                    scheduleModalTranslation('packageName', val, 'hi', (translated) => {
                      setPkgForm((prev) => ({ ...prev, name: translated }));
                    });
                  }}
                  className="w-full h-11 px-3 rounded-xl bg-[#0B0B0E] border border-white/10 text-sm text-[#F5F3EE]"
                />
              </div>
            </div>

            <div className="grid grid-cols-3 gap-3">
              <div className="space-y-1">
                <label className="text-xs text-[#A39E93] block">{t('admin.packageCoins')}</label>
                <input
                  type="number"
                  min={1}
                  max={1000000}
                  required
                  value={pkgForm.coins}
                  onChange={(e) =>
                    setPkgForm({ ...pkgForm, coins: Math.max(1, Number(e.target.value) || 1) })
                  }
                  className="w-full h-11 px-3 rounded-xl bg-[#0B0B0E] border border-white/10 text-sm text-[#F5F3EE] tabular-nums"
                />
              </div>
              <div className="space-y-1">
                <label className="text-xs text-[#A39E93] block">{t('admin.packageBonus')}</label>
                <input
                  type="number"
                  min={0}
                  max={1000000}
                  value={pkgForm.bonusCoins}
                  onChange={(e) =>
                    setPkgForm({
                      ...pkgForm,
                      bonusCoins: Math.max(0, Number(e.target.value) || 0),
                    })
                  }
                  className="w-full h-11 px-3 rounded-xl bg-[#0B0B0E] border border-white/10 text-sm text-[#F5F3EE] tabular-nums"
                />
              </div>
              <div className="space-y-1">
                <label className="text-xs text-[#A39E93] block">{t('admin.packagePriceInr')}</label>
                <input
                  type="number"
                  min={0}
                  max={1000000}
                  required
                  value={pkgForm.priceInr}
                  onChange={(e) =>
                    setPkgForm({
                      ...pkgForm,
                      priceInr: Math.max(0, Number(e.target.value) || 0),
                    })
                  }
                  className="w-full h-11 px-3 rounded-xl bg-[#0B0B0E] border border-white/10 text-sm text-[#F5F3EE] tabular-nums"
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <label className="text-xs text-[#A39E93] block">
                  {t('admin.categorySortOrder')}
                </label>
                <input
                  type="number"
                  min={0}
                  max={1000}
                  value={pkgForm.sortOrder}
                  onChange={(e) =>
                    setPkgForm({ ...pkgForm, sortOrder: Number(e.target.value) || 0 })
                  }
                  className="w-full h-11 px-3 rounded-xl bg-[#0B0B0E] border border-white/10 text-sm text-[#F5F3EE] tabular-nums"
                />
              </div>
              <div className="flex items-end pb-2">
                <label className="flex items-center gap-2 text-xs text-[#D6D2C9] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={pkgForm.active}
                    onChange={(e) => setPkgForm({ ...pkgForm, active: e.target.checked })}
                    className="w-4 h-4 accent-[#E5A93C]"
                  />
                  {t('admin.packageActiveLabel')}
                </label>
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setPkgModalOpen(false)}
                className="min-h-[44px] px-4 rounded-xl bg-[#1C1C22] text-xs font-medium text-[#F5F3EE]"
              >
                {t('common.cancel')}
              </button>
              <button
                type="submit"
                className="min-h-[44px] px-5 rounded-xl bg-[#E5A93C] text-[#0B0B0E] text-xs font-semibold hover:bg-[#F3C669]"
              >
                {t('admin.savePackageBtn')}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* BAN / UNBAN USER MODAL */}
      {sessionModal && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={
            sessionModal.mode === 'ban' ? t('admin.banModalTitle') : t('admin.unbanModalTitle')
          }
          className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
        >
          <form
            onSubmit={handleConfirmSessionModal}
            className="w-full max-w-md rounded-2xl bg-[#141418] border border-white/15 p-6 space-y-4"
          >
            <div className="flex items-center justify-between gap-2">
              <h2 className="font-display text-xl font-semibold text-[#F5F3EE]">
                {sessionModal.mode === 'ban'
                  ? t('admin.banModalTitle')
                  : t('admin.unbanModalTitle')}
              </h2>
              <button
                type="button"
                aria-label={t('common.close')}
                onClick={() => setSessionModal(null)}
                className="min-w-[44px] min-h-[44px] rounded-lg bg-[#0B0B0E] border border-white/10 text-[#A39E93] hover:text-[#F5F3EE] flex items-center justify-center shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="rounded-xl bg-[#0B0B0E] border border-white/10 px-4 py-3 text-xs space-y-0.5">
              <p className="font-medium text-[#F5F3EE]">{sessionModal.user.displayName}</p>
              <p className="text-[#8A857B]">
                {sessionModal.user.email || sessionModal.user.phoneNumber || sessionModal.user.uid}
              </p>
            </div>

            <p className="text-xs text-[#A39E93] leading-relaxed">
              {sessionModal.mode === 'ban' ? t('admin.banModalDesc') : t('admin.unbanModalDesc')}
            </p>

            {sessionModal.mode === 'unban' && (
              <div className="space-y-1.5">
                <label
                  htmlFor="admin-unban-warnings"
                  className="text-xs font-medium text-[#A39E93] block"
                >
                  {t('admin.unbanWarningCountLabel')}
                </label>
                <select
                  id="admin-unban-warnings"
                  value={unbanWarningCount}
                  onChange={(e) => setUnbanWarningCount(Number(e.target.value) || 0)}
                  className="w-full h-11 px-3 rounded-xl bg-[#0B0B0E] border border-white/10 text-sm text-[#F5F3EE]"
                >
                  <option value={0}>0 / 3 (Reset to clean slate)</option>
                  <option value={1}>1 / 3</option>
                  <option value={2}>2 / 3 (Final warning)</option>
                </select>
              </div>
            )}

            <div className="space-y-1.5">
              <label
                htmlFor="admin-session-reason"
                className="text-xs font-medium text-[#A39E93] block"
              >
                {sessionModal.mode === 'ban'
                  ? t('admin.banReasonInputLabel')
                  : t('admin.unbanReasonInputLabel')}
              </label>
              <input
                id="admin-session-reason"
                type="text"
                maxLength={240}
                placeholder={
                  sessionModal.mode === 'ban'
                    ? t('admin.banReasonPlaceholder')
                    : t('admin.unbanReasonPlaceholder')
                }
                value={sessionModalReason}
                onChange={(e) => setSessionModalReason(e.target.value)}
                className="w-full h-11 px-3.5 rounded-xl bg-[#0B0B0E] border border-white/10 text-sm text-[#F5F3EE] placeholder:text-[#78736A]"
              />
            </div>

            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setSessionModal(null)}
                className="min-h-[44px] px-4 rounded-xl bg-[#1C1C22] text-xs font-medium text-[#F5F3EE]"
              >
                {t('common.cancel')}
              </button>
              <button
                type="submit"
                className={`min-h-[44px] px-5 rounded-xl text-xs font-semibold transition-colors ${
                  sessionModal.mode === 'ban'
                    ? 'bg-rose-600 text-white hover:bg-rose-500'
                    : 'bg-emerald-500 text-[#0B0B0E] hover:bg-emerald-400'
                }`}
              >
                {sessionModal.mode === 'ban'
                  ? t('admin.confirmBanBtn')
                  : t('admin.confirmUnbanBtn')}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* CMS MODALS: STORY, EPISODE, CREATOR, USER */}
      {storyModal.open && profile && (
        <AdminStoryEditorModal
          firebaseUser={firebaseUser}
          actor={profile}
          story={storyModal.story}
          categories={bundle?.categories ?? []}
          creators={bundle?.creators ?? []}
          onClose={() => setStoryModal({ open: false, story: null })}
          onSaved={async () => {
            await loadBundle();
            await refreshCatalog();
            setFeedback({
              type: 'success',
              text: `${storyModal.story ? 'Updated' : 'Created'} story (Audit log recorded)`,
            });
          }}
        />
      )}

      {episodeModal.open && profile && (
        <AdminEpisodeEditorModal
          firebaseUser={firebaseUser}
          actor={profile}
          episode={episodeModal.episode}
          stories={(bundle?.stories ?? []).filter((s) => !s.isDeleted)}
          defaultStoryId={episodeModal.defaultStoryId}
          onClose={() => setEpisodeModal({ open: false, episode: null })}
          onSaved={async () => {
            await loadBundle();
            await refreshCatalog();
            setFeedback({
              type: 'success',
              text: `${episodeModal.episode ? 'Updated' : 'Created'} episode (Audit log recorded)`,
            });
          }}
        />
      )}

      {creatorModal.open && profile && (
        <AdminCreatorEditorModal
          firebaseUser={firebaseUser}
          actor={profile}
          creator={creatorModal.creator}
          onClose={() => setCreatorModal({ open: false, creator: null })}
          onSaved={async () => {
            await loadBundle();
            await refreshCatalog();
            setFeedback({
              type: 'success',
              text: `${creatorModal.creator ? 'Updated' : 'Created'} creator profile (Audit log recorded)`,
            });
          }}
        />
      )}

      {editingUser && profile && (
        <AdminUserEditModal
          firebaseUser={firebaseUser}
          actor={profile}
          target={editingUser}
          onClose={() => setEditingUser(null)}
          onSaved={async () => {
            await loadBundle();
            setFeedback({
              type: 'success',
              text: `Updated user "${editingUser.email || editingUser.uid}" (Audit log recorded)`,
            });
          }}
        />
      )}
    </div>
  );
};
