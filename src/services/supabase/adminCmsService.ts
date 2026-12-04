import type { User } from '@supabase/supabase-js';
import {
  computeAdminAnalyticsReport,
  computePerUserAnalytics,
  resolveDateRangeBounds,
} from '../../../api/_lib/analyticsEngine';
import type { FreshLaunchResetOptions } from '../../../api/_lib/freshLaunchPure';
import { isSupabaseConfigured, supabase } from '../../lib/supabase';
import type {
  AdminAnalyticsReport,
  AnalyticsDateRangePreset,
  AnalyticsTimeGranularity,
  Category,
  CoinWallet,
  ContentLanguage,
  CoverTheme,
  Creator,
  Episode,
  PerUserAnalyticsDetail,
  SiteSettings,
  Story,
  StoryFormat,
  StoryVisibility,
  UserProfile,
} from '../../types';
import { fetchApiJson } from '../api/apiClient';
import { sanitizeSiteSettings } from '../siteSettings/siteSettingsPure';
import {
  mapListeningHistoryRow,
  mapSessionLogRow,
  mapTransactionRow,
  type DbRow,
} from './mappers';

export interface AdminAnalyticsQueryParams {
  preset: AnalyticsDateRangePreset;
  granularity: AnalyticsTimeGranularity;
  from?: string;
  to?: string;
}

export interface AdminAnalyticsFallbackContext {
  users: UserProfile[];
  wallets: CoinWallet[];
  stories: Story[];
  episodes: Episode[];
  creators: Creator[];
  categories: Category[];
}

async function callAdminCmsApi<T = Record<string, unknown>>(
  action: string,
  payload: Record<string, unknown>
): Promise<{ ok: boolean; unreachable: boolean; data: T | null; error?: string }> {
  const res = await fetchApiJson<T & { error?: string }>('/api/admin/cms', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, payload }),
  });

  return {
    ok: res.ok,
    unreachable: res.unreachable,
    data: res.data,
    error: res.error,
  };
}

export async function fetchAdminAnalyticsReport(
  _adminUser: User | null,
  params: AdminAnalyticsQueryParams,
  fallbackCtx: AdminAnalyticsFallbackContext
): Promise<AdminAnalyticsReport> {
  const qs = new URLSearchParams({
    range: params.preset,
    granularity: params.granularity,
  });
  if (params.from) qs.set('from', params.from);
  if (params.to) qs.set('to', params.to);

  const apiRes = await fetchApiJson<AdminAnalyticsReport & { ok?: boolean }>(
    `/api/admin/analytics?${qs.toString()}`,
    { method: 'GET' }
  );

  if (apiRes.ok && apiRes.data && apiRes.data.kpis) {
    return apiRes.data;
  }

  // Client-side RLS fallback when backend server is not reachable
  const nowMs = Date.now();
  const customStartMs = params.from ? Date.parse(params.from) : null;
  const customEndMs = params.to ? Date.parse(`${params.to}T23:59:59.999Z`) : null;
  const { startMs, endMs } = resolveDateRangeBounds(
    params.preset,
    nowMs,
    customStartMs,
    customEndMs
  );

  let transactions = [] as ReturnType<typeof mapTransactionRow>[];
  let history = [] as ReturnType<typeof mapListeningHistoryRow>[];

  if (isSupabaseConfigured) {
    const [txRes, histRes] = await Promise.all([
      supabase
        .from('transactions')
        .select('*')
        .order('created_at', { ascending: false })
        .limit(3000),
      supabase
        .from('listening_history')
        .select('*')
        .order('updated_at', { ascending: false })
        .limit(3000),
    ]);
    transactions = ((txRes.data ?? []) as DbRow[]).map(mapTransactionRow);
    history = ((histRes.data ?? []) as DbRow[]).map(mapListeningHistoryRow);
  }

  return computeAdminAnalyticsReport({
    source: 'client-fallback',
    nowMs,
    preset: params.preset,
    granularity: params.granularity,
    customStartMs,
    customEndMs,
    pagination: {
      transactionsScanned: transactions.length,
      historyScanned: history.length,
      truncated: false,
    },
    users: fallbackCtx.users,
    wallets: fallbackCtx.wallets,
    stories: fallbackCtx.stories,
    episodes: fallbackCtx.episodes,
    creators: fallbackCtx.creators,
    categories: fallbackCtx.categories,
    transactions,
    history,
  });
}

export async function fetchPerUserAnalyticsDetail(
  _adminUser: User | null,
  uid: string,
  params: AdminAnalyticsQueryParams,
  fallbackCtx: AdminAnalyticsFallbackContext
): Promise<PerUserAnalyticsDetail> {
  const qs = new URLSearchParams({
    userId: uid,
    range: params.preset,
    granularity: params.granularity,
  });
  if (params.from) qs.set('from', params.from);
  if (params.to) qs.set('to', params.to);

  const apiRes = await fetchApiJson<PerUserAnalyticsDetail & { detail?: PerUserAnalyticsDetail }>(
    `/api/admin/analytics?${qs.toString()}`,
    { method: 'GET' }
  );

  if (apiRes.ok && apiRes.data) {
    if (apiRes.data.detail) return apiRes.data.detail;
    if (apiRes.data.uid) return apiRes.data;
  }

  const targetUser = fallbackCtx.users.find((u) => u.uid === uid);
  if (!targetUser) {
    throw new Error('User profile not found.');
  }

  const nowMs = Date.now();
  const customStartMs = params.from ? Date.parse(params.from) : null;
  const customEndMs = params.to ? Date.parse(`${params.to}T23:59:59.999Z`) : null;
  const { startMs, endMs } = resolveDateRangeBounds(
    params.preset,
    nowMs,
    customStartMs,
    customEndMs
  );

  let transactions = [] as ReturnType<typeof mapTransactionRow>[];
  let history = [] as ReturnType<typeof mapListeningHistoryRow>[];
  let sessions = [] as ReturnType<typeof mapSessionLogRow>[];

  if (isSupabaseConfigured) {
    const [txRes, histRes, sessRes] = await Promise.all([
      supabase
        .from('transactions')
        .select('*')
        .eq('user_id', uid)
        .order('created_at', { ascending: false })
        .limit(1000),
      supabase
        .from('listening_history')
        .select('*')
        .eq('user_id', uid)
        .order('updated_at', { ascending: false })
        .limit(1000),
      supabase
        .from('session_logs')
        .select('*')
        .eq('user_id', uid)
        .order('created_at', { ascending: false })
        .limit(200),
    ]);
    transactions = ((txRes.data ?? []) as DbRow[]).map(mapTransactionRow);
    history = ((histRes.data ?? []) as DbRow[]).map(mapListeningHistoryRow);
    sessions = ((sessRes.data ?? []) as DbRow[]).map(mapSessionLogRow);
  }

  const wallet = fallbackCtx.wallets.find((w) => w.uid === uid) ?? {
    uid,
    balance: 0,
    lifetimePurchased: 0,
    lifetimeSpent: 0,
    updatedAt: nowMs,
  };

  return computePerUserAnalytics({
    user: targetUser,
    wallet,
    stories: fallbackCtx.stories,
    episodes: fallbackCtx.episodes,
    transactions,
    history,
    sessions,
    startMs,
    endMs,
  });
}

export async function adminSaveSiteSettings(
  _adminUser: User | null,
  actor: UserProfile,
  draft: SiteSettings,
  summary: string
): Promise<{ saved: SiteSettings }> {
  const sanitized = sanitizeSiteSettings(draft);
  const apiRes = await callAdminCmsApi<{ ok?: boolean; settings?: SiteSettings }>(
    'site_settings_save',
    { settings: sanitized, summary }
  );

  if (apiRes.ok && apiRes.data?.settings) {
    return { saved: sanitizeSiteSettings(apiRes.data.settings) };
  }
  if (!apiRes.unreachable) {
    throw new Error(apiRes.error || 'Unable to save site settings.');
  }

  if (!isSupabaseConfigured) {
    throw new Error('Supabase is not configured yet.');
  }

  const nowIso = new Date().toISOString();
  const { error } = await supabase.from('site_settings').upsert(
    {
      id: 'main',
      branding: sanitized.branding,
      footer: sanitized.footer,
      hero_banners: sanitized.heroBanners,
      homepage_sections: sanitized.homepageSections,
      languages: sanitized.languages,
      default_language: sanitized.defaultLanguage,
      legal_pages: sanitized.legalPages,
      updated_by_uid: actor.uid,
      updated_at: nowIso,
    },
    { onConflict: 'id' }
  );
  if (error) throw new Error(error.message);

  await supabase.from('audit_logs').insert({
    id: `audit_${Date.now().toString(36)}`,
    admin_id: actor.uid,
    admin_email: actor.email || '',
    action: 'site_settings_update',
    target: 'site_settings',
    target_id: 'main',
    summary,
    details: {},
    created_at: nowIso,
  });

  return {
    saved: {
      ...sanitized,
      updatedAt: Date.now(),
      updatedByUid: actor.uid,
    },
  };
}

export interface AdminStoryCmsInput {
  id?: string;
  title: string;
  titleHi: string;
  synopsis: string;
  synopsisHi: string;
  genreId: string;
  language: ContentLanguage;
  creatorId: string;
  creatorName: string;
  creatorOwnerUid: string;
  coverUrl?: string;
  coverTheme: CoverTheme;
  visibility: StoryVisibility;
  format: StoryFormat;
  isInteractive: boolean;
  isTrending?: boolean;
  isEditorsPick?: boolean;
  isPopular?: boolean;
  isFeatured?: boolean;
  priceOverrideCoins?: number | null;
}

export async function adminSaveStoryCms(
  _adminUser: User | null,
  _actor: UserProfile,
  payload: AdminStoryCmsInput,
  isEdit: boolean
): Promise<{ id: string }> {
  const apiRes = await callAdminCmsApi<{ ok?: boolean; id?: string }>(
    isEdit ? 'story_update' : 'story_create',
    payload as unknown as Record<string, unknown>
  );
  if (apiRes.ok && apiRes.data?.id) {
    return { id: apiRes.data.id };
  }
  throw new Error(
    apiRes.error || 'Unable to save story via /api/admin/cms. Check server configuration.'
  );
}

export async function adminSoftDeleteStory(
  _adminUser: User | null,
  actor: UserProfile,
  story: Story,
  episodeIds: string[]
): Promise<void> {
  const apiRes = await callAdminCmsApi('story_soft_delete', {
    id: story.id,
    title: story.title,
    episodeIds,
  });
  if (apiRes.ok) return;
  if (!apiRes.unreachable) {
    throw new Error(apiRes.error || 'Unable to move story to trash.');
  }

  const nowIso = new Date().toISOString();
  const { error } = await supabase
    .from('stories')
    .update({
      is_deleted: true,
      visibility: 'archived',
      deleted_at: nowIso,
      deleted_by_uid: actor.uid,
      updated_at: nowIso,
    })
    .eq('id', story.id);
  if (error) throw new Error(error.message);

  await supabase
    .from('episodes')
    .update({
      is_deleted: true,
      deleted_at: nowIso,
      deleted_by_uid: actor.uid,
    })
    .eq('story_id', story.id);
}

export async function adminRestoreStory(
  _adminUser: User | null,
  _actor: UserProfile,
  story: Story,
  episodeIds: string[]
): Promise<void> {
  const apiRes = await callAdminCmsApi('story_restore', {
    id: story.id,
    title: story.title,
    episodeIds,
  });
  if (apiRes.ok) return;
  if (!apiRes.unreachable) {
    throw new Error(apiRes.error || 'Unable to restore story from trash.');
  }

  const nowIso = new Date().toISOString();
  const { error } = await supabase
    .from('stories')
    .update({
      is_deleted: false,
      visibility: 'draft',
      deleted_at: null,
      deleted_by_uid: null,
      updated_at: nowIso,
    })
    .eq('id', story.id);
  if (error) throw new Error(error.message);

  await supabase
    .from('episodes')
    .update({
      is_deleted: false,
      deleted_at: null,
      deleted_by_uid: null,
    })
    .eq('story_id', story.id);
}

export interface AdminEpisodeCmsInput {
  id?: string;
  storyId: string;
  creatorOwnerUid: string;
  episodeNumber: number;
  title: string;
  titleHi: string;
  description?: string;
  descriptionHi?: string;
  durationSec: number;
  priceCoins: number;
  provider: 'demo' | 'drive';
  mediaId: string;
  mediaType: 'audio' | 'video';
  videoDriveId?: string;
}

export async function adminSaveEpisodeCms(
  _adminUser: User | null,
  _actor: UserProfile,
  payload: AdminEpisodeCmsInput,
  isEdit: boolean
): Promise<{ id: string }> {
  const apiRes = await callAdminCmsApi<{ ok?: boolean; id?: string }>(
    isEdit ? 'episode_update' : 'episode_create',
    payload as unknown as Record<string, unknown>
  );
  if (apiRes.ok && apiRes.data?.id) {
    return { id: apiRes.data.id };
  }
  throw new Error(
    apiRes.error || 'Unable to save episode via /api/admin/cms. Check server configuration.'
  );
}

export async function adminSoftDeleteEpisode(
  _adminUser: User | null,
  actor: UserProfile,
  episode: Episode
): Promise<void> {
  const apiRes = await callAdminCmsApi('episode_soft_delete', {
    id: episode.id,
    title: episode.title,
  });
  if (apiRes.ok) return;
  if (!apiRes.unreachable) {
    throw new Error(apiRes.error || 'Unable to move episode to trash.');
  }

  const { error } = await supabase
    .from('episodes')
    .update({
      is_deleted: true,
      deleted_at: new Date().toISOString(),
      deleted_by_uid: actor.uid,
    })
    .eq('id', episode.id);
  if (error) throw new Error(error.message);
}

export async function adminRestoreEpisode(
  _adminUser: User | null,
  _actor: UserProfile,
  episode: Episode
): Promise<void> {
  const apiRes = await callAdminCmsApi('episode_restore', {
    id: episode.id,
    title: episode.title,
  });
  if (apiRes.ok) return;
  if (!apiRes.unreachable) {
    throw new Error(apiRes.error || 'Unable to restore episode from trash.');
  }

  const { error } = await supabase
    .from('episodes')
    .update({
      is_deleted: false,
      deleted_at: null,
      deleted_by_uid: null,
    })
    .eq('id', episode.id);
  if (error) throw new Error(error.message);
}

export interface AdminCreatorCmsInput {
  id?: string;
  ownerUid: string;
  name: string;
  handle: string;
  bioEn?: string;
  bioHi?: string;
  language: ContentLanguage;
  verified: boolean;
  accentPalette?: string;
}

export async function adminSaveCreatorCms(
  _adminUser: User | null,
  _actor: UserProfile,
  payload: AdminCreatorCmsInput,
  isEdit: boolean
): Promise<{ id: string }> {
  const apiRes = await callAdminCmsApi<{ ok?: boolean; id?: string }>(
    isEdit ? 'creator_update' : 'creator_create',
    payload as unknown as Record<string, unknown>
  );
  if (apiRes.ok && apiRes.data?.id) {
    return { id: apiRes.data.id };
  }
  throw new Error(
    apiRes.error || 'Unable to save creator via /api/admin/cms. Check server configuration.'
  );
}

export async function adminDeleteCreatorCms(
  _adminUser: User | null,
  _actor: UserProfile,
  creator: Creator
): Promise<void> {
  const apiRes = await callAdminCmsApi('creator_delete', {
    id: creator.id,
    name: creator.name,
  });
  if (apiRes.ok) return;
  if (!apiRes.unreachable) {
    throw new Error(apiRes.error || 'Unable to delete creator.');
  }

  const { error } = await supabase.from('creators').delete().eq('id', creator.id);
  if (error) throw new Error(error.message);
}

export async function adminUpdateUserDisplayName(
  _adminUser: User | null,
  _actor: UserProfile,
  target: UserProfile,
  displayName: string,
  bio: string
): Promise<void> {
  const apiRes = await callAdminCmsApi('user_update', {
    uid: target.uid,
    displayName: displayName.trim(),
    bio: bio.trim(),
  });
  if (apiRes.ok) return;
  if (!apiRes.unreachable) {
    throw new Error(apiRes.error || 'Unable to update user profile.');
  }

  const { error } = await supabase
    .from('profiles')
    .update({
      display_name: displayName.trim().slice(0, 80),
      bio: bio.trim().slice(0, 300),
      updated_at: new Date().toISOString(),
    })
    .eq('id', target.uid);
  if (error) throw new Error(error.message);
}

export async function adminClearAuditLogs(
  _adminUser: User | null,
  confirmPhrase: string
): Promise<{ deleted: number }> {
  const apiRes = await callAdminCmsApi<{ ok?: boolean; deleted?: number }>('audit_logs_clear', {
    confirmPhrase,
  });
  if (apiRes.ok) {
    return { deleted: apiRes.data?.deleted ?? 0 };
  }
  throw new Error(
    apiRes.error || 'Clearing audit logs requires the backend server (/api/admin/cms).'
  );
}

export async function adminFreshLaunchReset(
  _adminUser: User | null,
  _actor: UserProfile,
  options: FreshLaunchResetOptions,
  confirmPhrase: string
): Promise<{
  totalDeleted: number;
  deletedByCollection: Record<string, number>;
  siteSettingsReset: boolean;
}> {
  const apiRes = await callAdminCmsApi<{
    ok?: boolean;
    totalDeleted?: number;
    deletedByCollection?: Record<string, number>;
    siteSettingsReset?: boolean;
  }>('fresh_launch_reset', {
    options,
    confirmPhrase,
  });

  if (apiRes.ok && apiRes.data) {
    return {
      totalDeleted: apiRes.data.totalDeleted ?? 0,
      deletedByCollection: apiRes.data.deletedByCollection ?? {},
      siteSettingsReset: Boolean(apiRes.data.siteSettingsReset),
    };
  }
  throw new Error(
    apiRes.error || 'Fresh launch reset requires the backend server (/api/admin/cms).'
  );
}
