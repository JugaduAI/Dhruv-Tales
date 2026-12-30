import { isSupabaseConfigured, supabase } from '../../lib/supabase';
import type {
  AuditActionType,
  AuditLogEntry,
  Category,
  CoinPackage,
  CoinWallet,
  Creator,
  CreatorRequest,
  EconomySettings,
  Episode,
  PlatformRoleTier,
  Story,
  StoryVisibility,
  UserProfile,
} from '../../types';
import {
  getRoleDefinition,
  mapTierToDbRole,
  resolveUserRoleTier,
} from '../../utils/roleHierarchy';
import { DEFAULT_ECONOMY_SETTINGS } from '../access/episodeAccess';
import { DEFAULT_COIN_PACKAGES } from '../payments/PaymentProvider';
import { slugify } from '../studio/studioAnalytics';
import {
  buildCreatorFolderName,
  DUPLICATE_CREATOR_ERROR,
  generateUserCode,
  isValidUserCode,
  parseStructuredStoragePath,
} from '../../utils/identityRules';
import { DEFAULT_CATEGORIES } from './defaultCategories';
import {
  mapAuditLogRow,
  mapCategoryRow,
  mapCoinPackageRow,
  mapCreatorRequestRow,
  mapCreatorRow,
  mapEconomySettingsRow,
  mapEpisodeRow,
  mapProfileRow,
  mapStoryRow,
  mapWalletRow,
  type DbRow,
} from './mappers';

import {
  CATEGORY_COLUMNS,
  CREATOR_COLUMNS,
  EPISODE_COLUMNS,
  runWithEpisodeColumnsFallback,
  STORY_COLUMNS,
} from './catalogService';
import { invalidateCatalogCaches } from '../cache/appCache';
import { invalidateEconomyConfigCache } from '../coins/coinService';
import { invalidatePlaybackUrlCache } from '../media';

export interface AdminDashboardBundle {
  users: UserProfile[];
  creatorRequests: CreatorRequest[];
  stories: Story[];
  episodes: Episode[];
  creators: Creator[];
  categories: Category[];
  wallets: CoinWallet[];
  coinPackages: CoinPackage[];
  economySettings: EconomySettings;
  auditLogs: AuditLogEntry[];
}

export interface AdminDashboardCounts {
  users: number;
  bannedUsers: number;
  pendingRequests: number;
  stories: number;
  deletedStories: number;
  episodes: number;
  creators: number;
  auditLogs: number;
}

export interface AdminPagedResult<T> {
  items: T[];
  totalCount: number;
  page: number;
  pageSize: number;
  hasMore: boolean;
}

export const ADMIN_PROFILE_COLUMNS =
  'id,email,phone_number,display_name,avatar_url,avatar_initials,bio,preferred_language,preferred_format,user_code,role,banned,is_disabled,warning_count,banned_at,ban_reason,last_seen,created_at,updated_at';
export const ADMIN_SESSION_COLUMNS = 'user_id,session_id,device_info,updated_at';
export const ADMIN_REQUEST_COLUMNS =
  'id,user_id,user_email,user_name,studio_name,handle,language,pitch,sample_link,status,review_note,reviewed_by_uid,created_at,updated_at';
export const ADMIN_WALLET_COLUMNS =
  'user_id,stars,lifetime_purchased,lifetime_spent,updated_at';
export const ADMIN_PACKAGE_COLUMNS =
  'id,name,name_hi,coins,bonus_coins,price_inr,active,sort_order,created_at,updated_at';
export const ADMIN_ECONOMY_COLUMNS =
  'id,daily_free_enabled,daily_free_limit,updated_at,updated_by_uid';
export const ADMIN_AUDIT_COLUMNS =
  'id,admin_id,admin_email,action,target,target_id,summary,created_at';

function computeAdminPage(page = 1, pageSize = 50): { page: number; pageSize: number; from: number; to: number } {
  const safePage = Math.max(1, Math.floor(page));
  const safeSize = Math.max(1, Math.min(200, Math.floor(pageSize)));
  const from = (safePage - 1) * safeSize;
  return { page: safePage, pageSize: safeSize, from, to: from + safeSize - 1 };
}

function requireConfigured(): void {
  if (!isSupabaseConfigured) {
    throw new Error(
      'Supabase is not configured yet. Configure VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY to use Admin tools.'
    );
  }
}

async function recordAdminAudit(
  actor: UserProfile,
  action: AuditActionType,
  targetCollection: string,
  targetId: string,
  summary: string
): Promise<AuditLogEntry> {
  const nowIso = new Date().toISOString();
  const id = `audit_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

  await supabase.from('audit_logs').insert({
    id,
    admin_id: actor.uid,
    admin_email: actor.email || '',
    action,
    target: targetCollection,
    target_id: targetId,
    summary,
    details: {},
    created_at: nowIso,
  });

  if (
    targetCollection === 'stories' ||
    targetCollection === 'episodes' ||
    targetCollection === 'creators' ||
    targetCollection === 'categories'
  ) {
    invalidateCatalogCaches(targetCollection === 'stories' ? targetId : undefined);
    if (targetCollection === 'episodes') {
      invalidatePlaybackUrlCache(targetId);
    } else if (targetCollection === 'stories') {
      invalidatePlaybackUrlCache();
    }
  }

  return {
    id,
    actorUid: actor.uid,
    actorEmail: actor.email || '',
    action,
    targetCollection,
    targetId,
    summary,
    createdAt: Date.now(),
  };
}

export interface AdminCountQueryResponse {
  count: number | null;
  error?: { message?: string } | null;
}

/**
 * Validates exact Supabase `head: true` count responses so failed or null count
 * queries never silently become `0` and masquerade as authoritative data.
 */
export function parseAdminCountQueryResults(responses: {
  users: AdminCountQueryResponse;
  bannedUsers: AdminCountQueryResponse;
  pendingRequests: AdminCountQueryResponse;
  stories: AdminCountQueryResponse;
  deletedStories: AdminCountQueryResponse;
  episodes: AdminCountQueryResponse;
  creators: AdminCountQueryResponse;
  auditLogs: AdminCountQueryResponse;
}): AdminDashboardCounts {
  const failed: string[] = [];
  const readExact = (key: string, res: AdminCountQueryResponse): number => {
    if (res.error || typeof res.count !== 'number' || !Number.isFinite(res.count) || res.count < 0) {
      failed.push(key);
      return 0;
    }
    return Math.floor(res.count);
  };

  const parsed: AdminDashboardCounts = {
    users: readExact('users', responses.users),
    bannedUsers: readExact('bannedUsers', responses.bannedUsers),
    pendingRequests: readExact('pendingRequests', responses.pendingRequests),
    stories: readExact('stories', responses.stories),
    deletedStories: readExact('deletedStories', responses.deletedStories),
    episodes: readExact('episodes', responses.episodes),
    creators: readExact('creators', responses.creators),
    auditLogs: readExact('auditLogs', responses.auditLogs),
  };

  if (failed.length > 0) {
    throw new Error(`Unable to load authoritative admin counts (${failed.join(', ')}).`);
  }

  return parsed;
}

/**
 * Lightweight exact DB row counts (head: true — transfers zero row payloads).
 * Throws when unconfigured or when any count query errors/returns null so the UI
 * preserves previous valid counts or shows an unavailable state instead of fake 0.
 */
export async function fetchAdminDashboardCounts(): Promise<AdminDashboardCounts> {
  requireConfigured();

  // Primary path (Phase 4): single atomic PostgreSQL aggregate RPC (8 round-trips -> 1).
  try {
    const rpcRes = await supabase.rpc('get_admin_dashboard_counts');
    if (!rpcRes.error && rpcRes.data && typeof rpcRes.data === 'object') {
      const d = rpcRes.data as Record<string, unknown>;
      const toNonNegInt = (v: unknown): number | null =>
        typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : null;
      const users = toNonNegInt(d.users);
      const bannedUsers = toNonNegInt(d.bannedUsers);
      const pendingRequests = toNonNegInt(d.pendingRequests);
      const stories = toNonNegInt(d.stories);
      const deletedStories = toNonNegInt(d.deletedStories);
      const episodes = toNonNegInt(d.episodes);
      const creators = toNonNegInt(d.creators);
      const auditLogs = toNonNegInt(d.auditLogs);
      if (
        users !== null &&
        bannedUsers !== null &&
        pendingRequests !== null &&
        stories !== null &&
        deletedStories !== null &&
        episodes !== null &&
        creators !== null &&
        auditLogs !== null
      ) {
        return {
          users,
          bannedUsers,
          pendingRequests,
          stories,
          deletedStories,
          episodes,
          creators,
          auditLogs,
        };
      }
    }
  } catch {
    // Fall through to parallel head-only count queries if Phase 4 RPC is not yet deployed
  }

  const [
    usersRes,
    bannedRes,
    pendingReqRes,
    storiesRes,
    deletedStoriesRes,
    episodesRes,
    creatorsRes,
    auditRes,
  ] = await Promise.all([
    supabase.from('profiles').select('id', { count: 'exact', head: true }),
    supabase.from('profiles').select('id', { count: 'exact', head: true }).eq('banned', true),
    supabase.from('creator_requests').select('id', { count: 'exact', head: true }).eq('status', 'pending'),
    supabase.from('stories').select('id', { count: 'exact', head: true }).eq('is_deleted', false),
    supabase.from('stories').select('id', { count: 'exact', head: true }).eq('is_deleted', true),
    supabase.from('episodes').select('id', { count: 'exact', head: true }).eq('is_deleted', false),
    supabase.from('creators').select('id', { count: 'exact', head: true }),
    supabase.from('audit_logs').select('id', { count: 'exact', head: true }),
  ]);

  return parseAdminCountQueryResults({
    users: usersRes,
    bannedUsers: bannedRes,
    pendingRequests: pendingReqRes,
    stories: storiesRes,
    deletedStories: deletedStoriesRes,
    episodes: episodesRes,
    creators: creatorsRes,
    auditLogs: auditRes,
  });
}

export type AdminSummaryCountStatus = 'authoritative' | 'stale' | 'unavailable' | 'fallback';

export interface ResolvedAdminSummaryCounts {
  users: number;
  stories: number;
  deletedStories: number;
  episodes: number;
  pendingRequests: number;
  creators: number;
  auditLogs: number;
  isServerAuthoritative: boolean;
  isAvailable: boolean;
  status: AdminSummaryCountStatus;
}

/**
 * Resolves Admin Dashboard summary statistics independently of partially loaded
 * tab bundles (e.g. when the default Analytics tab skips fetching episode rows).
 * Preserves previous valid server counts on refresh failure, or marks counts
 * `unavailable` when no valid server counts exist and the count query failed.
 */
export function resolveAdminSummaryCounts(
  serverCounts: AdminDashboardCounts | null,
  bundle: AdminDashboardBundle | null,
  options?: { countsError?: boolean }
): ResolvedAdminSummaryCounts {
  const hasError = Boolean(options?.countsError);
  if (serverCounts) {
    return {
      users: Math.max(0, serverCounts.users),
      stories: Math.max(0, serverCounts.stories),
      deletedStories: Math.max(0, serverCounts.deletedStories),
      episodes: Math.max(0, serverCounts.episodes),
      pendingRequests: Math.max(0, serverCounts.pendingRequests),
      creators: Math.max(0, serverCounts.creators),
      auditLogs: Math.max(0, serverCounts.auditLogs),
      isServerAuthoritative: true,
      isAvailable: true,
      status: hasError ? 'stale' : 'authoritative',
    };
  }
  if (hasError) {
    return {
      users: 0,
      stories: 0,
      deletedStories: 0,
      episodes: 0,
      pendingRequests: 0,
      creators: 0,
      auditLogs: 0,
      isServerAuthoritative: false,
      isAvailable: false,
      status: 'unavailable',
    };
  }
  return {
    users: bundle?.users.length ?? 0,
    stories: (bundle?.stories ?? []).filter((s) => !s.isDeleted).length,
    deletedStories: (bundle?.stories ?? []).filter((s) => Boolean(s.isDeleted)).length,
    episodes: (bundle?.episodes ?? []).filter((e) => !e.isDeleted).length,
    pendingRequests: (bundle?.creatorRequests ?? []).filter((r) => r.status === 'pending').length,
    creators: bundle?.creators.length ?? 0,
    auditLogs: bundle?.auditLogs.length ?? 0,
    isServerAuthoritative: false,
    isAvailable: bundle !== null,
    status: 'fallback',
  };
}

export async function fetchAdminUsersPage(options?: {
  page?: number;
  pageSize?: number;
  search?: string;
}): Promise<AdminPagedResult<UserProfile>> {
  const { page, pageSize, from, to } = computeAdminPage(options?.page ?? 1, options?.pageSize ?? 50);
  if (!isSupabaseConfigured) {
    return { items: [], totalCount: 0, page, pageSize, hasMore: false };
  }
  let query = supabase
    .from('profiles')
    .select(ADMIN_PROFILE_COLUMNS, { count: 'exact' });
  const term = (options?.search ?? '').replace(/[%_,()]/g, ' ').trim().slice(0, 80);
  if (term) {
    const p = `%${term}%`;
    query = query.or(`display_name.ilike.${p},email.ilike.${p},user_code.ilike.${p}`);
  }
  const { data, error, count } = await query
    .order('created_at', { ascending: false })
    .order('id', { ascending: true })
    .range(from, to);
  if (error) throw new Error(error.message);

  const profileRows = (data ?? []) as DbRow[];
  const userIds = profileRows.map((r) => String(r.id ?? '')).filter(Boolean);
  const sessionByUid = new Map<string, DbRow>();
  if (userIds.length > 0) {
    const { data: sessionRows } = await supabase
      .from('sessions')
      .select(ADMIN_SESSION_COLUMNS)
      .in('user_id', userIds);
    for (const s of (sessionRows ?? []) as DbRow[]) {
      if (typeof s.user_id === 'string') sessionByUid.set(s.user_id, s);
    }
  }
  const items = profileRows.map((r) => mapProfileRow(r, sessionByUid.get(String(r.id ?? '')) ?? null));
  const totalCount = typeof count === 'number' ? count : items.length;
  return { items, totalCount, page, pageSize, hasMore: from + items.length < totalCount };
}

export async function fetchAdminEpisodesForStory(
  storyId: string,
  options?: { page?: number; pageSize?: number }
): Promise<AdminPagedResult<Episode>> {
  const { page, pageSize, from, to } = computeAdminPage(options?.page ?? 1, options?.pageSize ?? 50);
  if (!isSupabaseConfigured || !storyId) {
    return { items: [], totalCount: 0, page, pageSize, hasMore: false };
  }
  const { data, error, count } = await runWithEpisodeColumnsFallback((cols) =>
    supabase
      .from('episodes')
      .select(cols, { count: 'exact' })
      .eq('story_id', storyId)
      .order('episode_number', { ascending: true })
      .order('id', { ascending: true })
      .range(from, to)
  );
  if (error) throw new Error(error.message);
  const items = ((data ?? []) as DbRow[]).map(mapEpisodeRow);
  const totalCount = typeof count === 'number' ? count : items.length;
  return { items, totalCount, page, pageSize, hasMore: from + items.length < totalCount };
}

export async function fetchAdminAuditLogsPage(options?: {
  page?: number;
  pageSize?: number;
  action?: string;
}): Promise<AdminPagedResult<AuditLogEntry>> {
  const { page, pageSize, from, to } = computeAdminPage(options?.page ?? 1, options?.pageSize ?? 50);
  if (!isSupabaseConfigured) {
    return { items: [], totalCount: 0, page, pageSize, hasMore: false };
  }
  let query = supabase
    .from('audit_logs')
    .select(ADMIN_AUDIT_COLUMNS, { count: 'exact' });
  if (options?.action && options.action !== 'all') {
    query = query.eq('action', options.action);
  }
  const { data, error, count } = await query
    .order('created_at', { ascending: false })
    .order('id', { ascending: true })
    .range(from, to);
  if (error) throw new Error(error.message);
  const items = ((data ?? []) as DbRow[]).map(mapAuditLogRow);
  const totalCount = typeof count === 'number' ? count : items.length;
  return { items, totalCount, page, pageSize, hasMore: from + items.length < totalCount };
}

export async function fetchAdminSessionsSnapshot(): Promise<Map<string, DbRow>> {
  const sessionByUid = new Map<string, DbRow>();
  if (!isSupabaseConfigured) return sessionByUid;
  const { data } = await supabase
    .from('sessions')
    .select(ADMIN_SESSION_COLUMNS)
    .order('updated_at', { ascending: false })
    .limit(200);
  for (const row of (data ?? []) as DbRow[]) {
    if (typeof row.user_id === 'string') {
      sessionByUid.set(row.user_id, row);
    }
  }
  return sessionByUid;
}

export async function fetchAdminDashboardBundle(options?: {
  activeTab?: string;
}): Promise<AdminDashboardBundle> {
  if (!isSupabaseConfigured) {
    return {
      users: [],
      creatorRequests: [],
      stories: [],
      episodes: [],
      creators: [],
      categories: DEFAULT_CATEGORIES,
      wallets: [],
      coinPackages: DEFAULT_COIN_PACKAGES,
      economySettings: DEFAULT_ECONOMY_SETTINGS,
      auditLogs: [],
    };
  }

  // Explicit columns — eliminates select('*') over-fetching while keeping all tabs populated
  const tab = options?.activeTab;
  const includeEpisodes = !tab || tab === 'stories' || tab === 'economy';

  const [
    profilesRes,
    sessionsRes,
    reqRes,
    storiesRes,
    episodesRes,
    creatorsRes,
    categoriesRes,
    walletsRes,
    packagesRes,
    economyRes,
    auditRes,
  ] = await Promise.all([
    supabase
      .from('profiles')
      .select(ADMIN_PROFILE_COLUMNS)
      .order('created_at', { ascending: false })
      .limit(200),
    supabase
      .from('sessions')
      .select(ADMIN_SESSION_COLUMNS)
      .order('updated_at', { ascending: false })
      .limit(200),
    supabase
      .from('creator_requests')
      .select(ADMIN_REQUEST_COLUMNS)
      .order('created_at', { ascending: false })
      .limit(100),
    supabase
      .from('stories')
      .select(STORY_COLUMNS)
      .order('updated_at', { ascending: false })
      .limit(200),
    includeEpisodes
      ? runWithEpisodeColumnsFallback((cols) =>
          supabase
            .from('episodes')
            .select(cols)
            .order('episode_number', { ascending: true })
            .limit(500)
        )
      : Promise.resolve({ data: [] as DbRow[], error: null }),
    supabase
      .from('creators')
      .select(CREATOR_COLUMNS)
      .order('followers_count', { ascending: false })
      .limit(200),
    supabase
      .from('categories')
      .select(CATEGORY_COLUMNS)
      .order('sort_order', { ascending: true })
      .limit(100),
    supabase.from('wallets').select(ADMIN_WALLET_COLUMNS).limit(200),
    supabase
      .from('coin_packages')
      .select(ADMIN_PACKAGE_COLUMNS)
      .order('sort_order', { ascending: true })
      .limit(50),
    supabase
      .from('economy_settings')
      .select(ADMIN_ECONOMY_COLUMNS)
      .eq('id', 'economy')
      .maybeSingle(),
    supabase
      .from('audit_logs')
      .select(ADMIN_AUDIT_COLUMNS)
      .order('created_at', { ascending: false })
      .limit(100),
  ]);

  const sessionByUid = new Map<string, DbRow>();
  for (const row of (sessionsRes.data ?? []) as DbRow[]) {
    if (typeof row.user_id === 'string') {
      sessionByUid.set(row.user_id, row);
    }
  }

  const users = ((profilesRes.data ?? []) as DbRow[]).map((row) =>
    mapProfileRow(row, sessionByUid.get(String(row.id ?? '')) ?? null)
  );
  const creatorRequests = ((reqRes.data ?? []) as DbRow[]).map(mapCreatorRequestRow);
  const stories = ((storiesRes.data ?? []) as DbRow[]).map(mapStoryRow);
  const episodes = ((episodesRes.data ?? []) as DbRow[]).map(mapEpisodeRow);
  const creators = ((creatorsRes.data ?? []) as DbRow[]).map(mapCreatorRow);
  const categories = ((categoriesRes.data ?? []) as DbRow[]).map(mapCategoryRow);
  const wallets = ((walletsRes.data ?? []) as DbRow[]).map(mapWalletRow);
  const coinPackages = ((packagesRes.data ?? []) as DbRow[]).map(mapCoinPackageRow);
  const economySettings = mapEconomySettingsRow(
    (economyRes.data as DbRow | null) ?? null
  );
  const auditLogs = ((auditRes.data ?? []) as DbRow[]).map(mapAuditLogRow);

  return {
    users,
    creatorRequests,
    stories,
    episodes,
    creators,
    categories: categories.length > 0 ? categories : DEFAULT_CATEGORIES,
    wallets,
    coinPackages: coinPackages.length > 0 ? coinPackages : DEFAULT_COIN_PACKAGES,
    economySettings,
    auditLogs,
  };
}

export async function adminChangeUserRole(
  actor: UserProfile,
  target: UserProfile,
  nextTier: PlatformRoleTier,
  currentRoleDirectory?: Record<string, PlatformRoleTier>
): Promise<{ auditLog: AuditLogEntry; nextRoleDirectory: Record<string, PlatformRoleTier> }> {
  requireConfigured();
  const nowIso = new Date().toISOString();
  const dbRole = mapTierToDbRole(nextTier);
  const prevTier = resolveUserRoleTier(target, currentRoleDirectory);

  const { error } = await supabase
    .from('profiles')
    .update({
      role: dbRole,
      updated_at: nowIso,
    })
    .eq('id', target.uid);
  if (error) throw new Error(error.message);

  // Persist the exact 5-tier role assignment inside site_settings.branding.roleDirectory
  // so Chief / Co-Chief / Incharge / Kalakaar / Chaska sync live without violating Postgres role checks.
  const { data: settingsRow } = await supabase
    .from('site_settings')
    .select('branding')
    .eq('id', 'main')
    .maybeSingle();

  const existingBranding =
    settingsRow?.branding && typeof settingsRow.branding === 'object'
      ? (settingsRow.branding as Record<string, unknown>)
      : {};
  const existingDirectory =
    existingBranding.roleDirectory && typeof existingBranding.roleDirectory === 'object'
      ? ({ ...(existingBranding.roleDirectory as Record<string, PlatformRoleTier>) })
      : ({ ...(currentRoleDirectory ?? {}) });

  if (nextTier === 'chaska') {
    delete existingDirectory[target.uid];
  } else {
    existingDirectory[target.uid] = nextTier;
  }

  const { error: settingsErr } = await supabase.from('site_settings').upsert(
    {
      id: 'main',
      branding: {
        ...existingBranding,
        roleDirectory: existingDirectory,
      },
      updated_by_uid: actor.uid,
      updated_at: nowIso,
    },
    { onConflict: 'id' }
  );
  if (settingsErr) {
    throw new Error(settingsErr.message);
  }

  const prevLabel = getRoleDefinition(prevTier).nameEn;
  const nextLabel = getRoleDefinition(nextTier).nameEn;
  const auditLog = await recordAdminAudit(
    actor,
    'user_role_change',
    'profiles',
    target.uid,
    `Changed role for ${target.displayName} (${target.email || target.uid}) from ${prevLabel} to ${nextLabel}`
  );

  return {
    auditLog,
    nextRoleDirectory: existingDirectory,
  };
}

export async function adminReviewCreatorRequest(
  actor: UserProfile,
  req: CreatorRequest,
  decision: 'approved' | 'rejected',
  reviewNote?: string
): Promise<AuditLogEntry> {
  requireConfigured();
  const nowIso = new Date().toISOString();

  if (decision === 'approved') {
    // Ensure creator studio profile exists with an immutable <slug>_<11digitUserCode> folder_slug
    const { data: existingCreator } = await supabase
      .from('creators')
      .select('id')
      .eq('owner_uid', req.userId)
      .maybeSingle();

    if (!existingCreator) {
      const { data: applicantProfile } = await supabase
        .from('profiles')
        .select('user_code')
        .eq('id', req.userId)
        .maybeSingle();
      const rawCode = (applicantProfile as { user_code?: string | null } | null)?.user_code;
      const userCode = isValidUserCode(rawCode) ? rawCode.trim() : generateUserCode();
      const folderSlug = buildCreatorFolderName(req.studioName, userCode);

      const { error: insertErr } = await supabase.from('creators').insert({
        id: `creator-${slugify(req.studioName)}-${Date.now().toString(36)}`,
        owner_uid: req.userId,
        name: req.studioName.slice(0, 100),
        handle: req.handle.slice(0, 60),
        folder_slug: folderSlug,
        bio_en: req.pitch.slice(0, 400),
        bio_hi: req.pitch.slice(0, 400),
        language: req.language,
        followers_count: 0,
        stories_count: 0,
        verified: true,
        accent_palette: '#E5A93C',
      });
      if (insertErr) {
        const msg = insertErr.message || '';
        if (insertErr.code === '23505' || msg.toLowerCase().includes('unique') || msg.toLowerCase().includes('duplicate')) {
          throw new Error(DUPLICATE_CREATOR_ERROR);
        }
        throw new Error(msg || 'Failed to create studio profile.');
      }
    }

    const { error: roleErr } = await supabase
      .from('profiles')
      .update({
        role: 'creator',
        updated_at: nowIso,
      })
      .eq('id', req.userId)
      .neq('role', 'admin');
    if (roleErr) throw new Error(roleErr.message);
  }

  const { error: reqErr } = await supabase
    .from('creator_requests')
    .update({
      status: decision,
      review_note: reviewNote?.trim() || null,
      reviewed_by_uid: actor.uid,
      updated_at: nowIso,
    })
    .eq('id', req.id);
  if (reqErr) throw new Error(reqErr.message);

  return recordAdminAudit(
    actor,
    decision === 'approved' ? 'creator_request_approve' : 'creator_request_reject',
    'creator_requests',
    req.id,
    `${decision === 'approved' ? 'Approved' : 'Rejected'} creator application for "${req.studioName}" (${req.userEmail})`
  );
}

export async function adminUpdateStoryModeration(
  actor: UserProfile,
  story: Story,
  patch: Partial<{
    visibility: StoryVisibility;
    isTrending: boolean;
    isEditorsPick: boolean;
    isPopular: boolean;
    isFeatured: boolean;
  }>,
  summary: string
): Promise<AuditLogEntry> {
  requireConfigured();
  const dbPatch: Record<string, unknown> = {
    updated_at: new Date().toISOString(),
  };
  if (patch.visibility !== undefined) dbPatch.visibility = patch.visibility;
  if (patch.isTrending !== undefined) dbPatch.is_trending = patch.isTrending;
  if (patch.isEditorsPick !== undefined) dbPatch.is_editors_pick = patch.isEditorsPick;
  if (patch.isPopular !== undefined) dbPatch.is_popular = patch.isPopular;
  if (patch.isFeatured !== undefined) dbPatch.is_featured = patch.isFeatured;

  const { error } = await supabase.from('stories').update(dbPatch).eq('id', story.id);
  if (error) throw new Error(error.message);

  const action: AuditActionType =
    patch.visibility !== undefined ? 'story_visibility_change' : 'story_curation_toggle';

  return recordAdminAudit(actor, action, 'stories', story.id, summary);
}

export async function adminDeleteStory(
  actor: UserProfile,
  story: Story,
  episodeIds: string[]
): Promise<AuditLogEntry> {
  requireConfigured();
  await supabase.from('episodes').delete().eq('story_id', story.id);
  const { error } = await supabase.from('stories').delete().eq('id', story.id);
  if (error) throw new Error(error.message);

  return recordAdminAudit(
    actor,
    'story_delete',
    'stories',
    story.id,
    `Permanently deleted story "${story.title}" and ${episodeIds.length} episode(s)`
  );
}

export async function adminUpdateEpisodePrice(
  actor: UserProfile,
  episode: Episode,
  nextPriceCoins: number
): Promise<AuditLogEntry> {
  requireConfigured();
  const safePrice = Math.max(0, Math.min(100_000, Math.floor(nextPriceCoins)));
  const { error } = await supabase
    .from('episodes')
    .update({
      price_stars: safePrice,
      updated_at: new Date().toISOString(),
    })
    .eq('id', episode.id);
  if (error) throw new Error(error.message);

  return recordAdminAudit(
    actor,
    'episode_price_change',
    'episodes',
    episode.id,
    `Updated Episode ${episode.episodeNumber} "${episode.title}" price to ${safePrice} Stars`
  );
}

export async function adminUpdateStoryPriceOverride(
  actor: UserProfile,
  story: Story,
  priceOverrideCoins: number | null
): Promise<AuditLogEntry> {
  requireConfigured();
  const safeOverride =
    priceOverrideCoins === null
      ? null
      : Math.max(0, Math.min(100_000, Math.floor(priceOverrideCoins)));

  const { error } = await supabase
    .from('stories')
    .update({
      price_override_coins: safeOverride,
      updated_at: new Date().toISOString(),
    })
    .eq('id', story.id);
  if (error) throw new Error(error.message);

  return recordAdminAudit(
    actor,
    'story_price_override',
    'stories',
    story.id,
    safeOverride === null
      ? `Cleared story-level Star price override on "${story.title}"`
      : `Set story-level Star price override on "${story.title}" to ${safeOverride} Stars`
  );
}

export async function adminUpdateEconomySettings(
  actor: UserProfile,
  settings: {
    dailyFreeEnabled: boolean;
    dailyFreeLimit: number;
  }
): Promise<{ settings: EconomySettings; log: AuditLogEntry }> {
  requireConfigured();
  const safeLimit = Math.max(0, Math.min(20, Math.floor(settings.dailyFreeLimit)));
  const nowIso = new Date().toISOString();

  const { error } = await supabase.from('economy_settings').upsert(
    {
      id: 'economy',
      daily_free_enabled: Boolean(settings.dailyFreeEnabled),
      daily_free_limit: safeLimit,
      updated_by_uid: actor.uid,
      updated_at: nowIso,
    },
    { onConflict: 'id' }
  );
  if (error) throw new Error(error.message);
  invalidateEconomyConfigCache();

  const saved: EconomySettings = {
    id: 'economy',
    dailyFreeEnabled: Boolean(settings.dailyFreeEnabled),
    dailyFreeLimit: safeLimit,
    updatedAt: Date.now(),
    updatedByUid: actor.uid,
  };

  const log = await recordAdminAudit(
    actor,
    'economy_settings_update',
    'economy_settings',
    'economy',
    `Updated daily free unlocks: ${saved.dailyFreeEnabled ? `enabled (${saved.dailyFreeLimit}/day)` : 'disabled'}`
  );

  return { settings: saved, log };
}

export async function adminSaveCoinPackage(
  actor: UserProfile,
  pkg: Omit<CoinPackage, 'id'> & { id?: string },
  isEdit: boolean
): Promise<{ pkg: CoinPackage; log: AuditLogEntry }> {
  requireConfigured();
  const nowIso = new Date().toISOString();
  const id =
    isEdit && pkg.id?.trim()
      ? pkg.id.trim()
      : `pack-${slugify(pkg.name)}-${Date.now().toString(36)}`;

  const cleanCoins = Math.max(1, Math.min(1_000_000, Math.floor(Number(pkg.coins) || 10)));
  const cleanBonus = Math.max(0, Math.min(1_000_000, Math.floor(Number(pkg.bonusCoins) || 0)));
  const cleanPriceInr = Math.max(0, Math.min(1_000_000, Number(pkg.priceInr) || 0));
  const cleanSort = Math.floor(Number(pkg.sortOrder) || 0);

  const row = {
    id,
    name: pkg.name.trim().slice(0, 80),
    name_hi: (pkg.nameHi?.trim() || pkg.name.trim()).slice(0, 80),
    coins: cleanCoins,
    bonus_coins: cleanBonus,
    price_inr: cleanPriceInr,
    active: pkg.active !== false,
    sort_order: cleanSort,
    updated_at: nowIso,
  };

  const { error } = await supabase.from('coin_packages').upsert(row, { onConflict: 'id' });
  if (error) throw new Error(error.message);
  invalidateEconomyConfigCache();

  const saved: CoinPackage = {
    id,
    name: row.name,
    nameHi: row.name_hi,
    coins: cleanCoins,
    bonusCoins: cleanBonus,
    priceInr: cleanPriceInr,
    active: row.active,
    sortOrder: cleanSort,
    updatedAt: Date.now(),
  };

  const log = await recordAdminAudit(
    actor,
    isEdit ? 'coin_package_update' : 'coin_package_create',
    'coin_packages',
    id,
    `${isEdit ? 'Updated' : 'Created'} Star package "${saved.name}" (${saved.coins}+${saved.bonusCoins} Stars @ ₹${saved.priceInr})`
  );

  return { pkg: saved, log };
}

export async function adminDeleteCoinPackage(
  actor: UserProfile,
  pkg: CoinPackage
): Promise<AuditLogEntry> {
  requireConfigured();
  const { error } = await supabase.from('coin_packages').delete().eq('id', pkg.id);
  if (error) throw new Error(error.message);
  invalidateEconomyConfigCache();

  return recordAdminAudit(
    actor,
    'coin_package_delete',
    'coin_packages',
    pkg.id,
    `Deleted Star package "${pkg.name}" (${pkg.id})`
  );
}

export async function adminDeleteEpisode(
  actor: UserProfile,
  episode: Episode
): Promise<AuditLogEntry> {
  requireConfigured();

  // Preserve stored media files on episode deletion so retained versions can be
  // reviewed and manually removed safely via Media Manager (never bypass protections).
  const retainedPaths = new Set<string>();
  for (const ref of [episode.mediaRef, episode.audioRef, episode.videoMediaRef]) {
    if (ref?.provider === 's3' && ref.id && parseStructuredStoragePath(ref.id)) {
      retainedPaths.add(ref.id.trim());
    }
  }

  const { error } = await supabase.from('episodes').delete().eq('id', episode.id);
  if (error) throw new Error(error.message);

  return recordAdminAudit(
    actor,
    'episode_delete',
    'episodes',
    episode.id,
    `Permanently deleted Episode ${episode.episodeNumber} "${episode.title}"${
      retainedPaths.size > 0
        ? ` (${retainedPaths.size} stored media file(s) retained for manual review in Media Manager)`
        : ''
    }`
  );
}

export async function adminToggleCreatorVerified(
  actor: UserProfile,
  creator: Creator,
  verified: boolean
): Promise<AuditLogEntry> {
  requireConfigured();
  const { error } = await supabase
    .from('creators')
    .update({
      verified,
      updated_at: new Date().toISOString(),
    })
    .eq('id', creator.id);
  if (error) throw new Error(error.message);

  return recordAdminAudit(
    actor,
    'creator_verify_toggle',
    'creators',
    creator.id,
    `${verified ? 'Verified' : 'Unverified'} creator "${creator.name}" (${creator.handle})`
  );
}

export async function adminSaveCategory(
  actor: UserProfile,
  cat: Omit<Category, 'id'> & { id?: string },
  isEdit: boolean
): Promise<AuditLogEntry> {
  requireConfigured();
  const slug = slugify(cat.slug || cat.nameEn);
  const id = isEdit && cat.id?.trim() ? cat.id.trim() : slug;
  const nowIso = new Date().toISOString();

  const { error } = await supabase.from('categories').upsert(
    {
      id,
      slug,
      name_en: cat.nameEn.trim().slice(0, 80),
      name_hi: (cat.nameHi.trim() || cat.nameEn.trim()).slice(0, 80),
      description_en: (cat.descriptionEn ?? '').trim().slice(0, 300),
      description_hi: (cat.descriptionHi ?? '').trim().slice(0, 300),
      accent_hex: (cat.accentHex ?? '#E5A93C').trim().slice(0, 20),
      sort_order: Math.floor(Number(cat.sortOrder) || 0),
      is_active: cat.isActive !== false,
      updated_at: nowIso,
    },
    { onConflict: 'id' }
  );
  if (error) throw new Error(error.message);

  return recordAdminAudit(
    actor,
    isEdit ? 'category_update' : 'category_create',
    'categories',
    id,
    `${isEdit ? 'Updated' : 'Created'} category "${cat.nameEn}" (${id})`
  );
}

export async function adminDeleteCategory(
  actor: UserProfile,
  cat: Category
): Promise<AuditLogEntry> {
  requireConfigured();
  const { error } = await supabase.from('categories').delete().eq('id', cat.id);
  if (error) throw new Error(error.message);

  return recordAdminAudit(
    actor,
    'category_delete',
    'categories',
    cat.id,
    `Deleted category "${cat.nameEn}" (${cat.id})`
  );
}
