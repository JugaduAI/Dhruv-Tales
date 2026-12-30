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
import {
  commitEpisodeMediaSelection,
  StorageApiError,
} from '../media/storageUploadClient';
import { sanitizeSiteSettings } from '../siteSettings/siteSettingsPure';
import {
  mapListeningHistoryRow,
  mapSessionLogRow,
  mapTransactionRow,
  type DbRow,
} from './mappers';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FALLBACK_TX_COLUMNS =
  'id,user_id,type,stars,balance_after,amount_inr,episode_id,story_id,creator_id,note,created_at';
const FALLBACK_HISTORY_COLUMNS =
  'id,user_id,story_id,story_owner_uid,episode_id,episode_number,position_sec,duration_sec,completed,updated_at';
const FALLBACK_SESSION_LOG_COLUMNS =
  'id,user_id,device_id,device_info,event_type,warning_count_after,banned_after,note,created_at';

function toSafeUuid(value: string | null | undefined): string | null {
  const trimmed = (value ?? '').trim();
  return UUID_REGEX.test(trimmed) ? trimmed : null;
}

function slugifyAdminTitle(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'item'
  );
}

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
): Promise<{
  ok: boolean;
  status: number;
  code?: string;
  unreachable: boolean;
  data: T | null;
  error?: string;
}> {
  const res = await fetchApiJson<T & { error?: string; code?: string }>('/api/admin/cms', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, payload }),
  });

  return {
    ok: res.ok,
    status: res.status,
    code: res.code,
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

  const apiRes = await fetchApiJson<{
    ok?: boolean;
    report?: AdminAnalyticsReport;
    kpis?: AdminAnalyticsReport['kpis'];
    error?: string;
  }>(`/api/admin/analytics?${qs.toString()}`, { method: 'GET' });

  if (apiRes.ok && apiRes.data) {
    if (apiRes.data.report?.kpis) return apiRes.data.report;
    if (apiRes.data.kpis) return apiRes.data as unknown as AdminAnalyticsReport;
  }

  if (!apiRes.ok && !apiRes.unreachable) {
    throw new Error(apiRes.error || 'Unable to load admin analytics report.');
  }

  // Client-side RLS fallback only when backend server is unreachable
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
        .select(FALLBACK_TX_COLUMNS)
        .order('created_at', { ascending: false })
        .limit(3000),
      supabase
        .from('listening_history')
        .select(FALLBACK_HISTORY_COLUMNS)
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

  const apiRes = await fetchApiJson<{
    ok?: boolean;
    userDetail?: PerUserAnalyticsDetail;
    detail?: PerUserAnalyticsDetail;
    uid?: string;
    error?: string;
  }>(`/api/admin/analytics?${qs.toString()}`, { method: 'GET' });

  if (apiRes.ok && apiRes.data) {
    if (apiRes.data.userDetail) return apiRes.data.userDetail;
    if (apiRes.data.detail) return apiRes.data.detail;
    if (apiRes.data.uid) return apiRes.data as unknown as PerUserAnalyticsDetail;
  }

  if (!apiRes.ok && !apiRes.unreachable) {
    throw new Error(apiRes.error || 'Unable to load user analytics detail.');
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
        .select(FALLBACK_TX_COLUMNS)
        .eq('user_id', uid)
        .order('created_at', { ascending: false })
        .limit(1000),
      supabase
        .from('listening_history')
        .select(FALLBACK_HISTORY_COLUMNS)
        .eq('user_id', uid)
        .order('updated_at', { ascending: false })
        .limit(1000),
      supabase
        .from('session_logs')
        .select(FALLBACK_SESSION_LOG_COLUMNS)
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
  backdropUrl?: string;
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
  actor: UserProfile,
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
  if (!apiRes.unreachable) {
    throw new Error(apiRes.error || 'Unable to save story.');
  }
  if (!isSupabaseConfigured) {
    throw new Error('Supabase is not configured yet.');
  }

  const nowIso = new Date().toISOString();
  const title = payload.title.trim().slice(0, 140);
  const titleHi = (payload.titleHi.trim() || title).slice(0, 140);
  const synopsis = payload.synopsis.trim().slice(0, 1200);
  const synopsisHi = (payload.synopsisHi.trim() || synopsis).slice(0, 1200);
  const id = payload.id?.trim() || `story-${slugifyAdminTitle(title)}-${Date.now().toString(36)}`;

  if (id.startsWith('demo-')) {
    throw new Error(
      'Built-in demo stories are read-only previews. Create a new story to save it in Supabase.'
    );
  }

  const safeOwnerUid = toSafeUuid(payload.creatorOwnerUid) ?? toSafeUuid(actor.uid);
  const priceOverride =
    payload.priceOverrideCoins === null || payload.priceOverrideCoins === undefined
      ? null
      : Math.max(0, Math.min(100_000, Math.floor(payload.priceOverrideCoins)));

  if (isEdit) {
    const { data, error } = await supabase
      .from('stories')
      .update({
        title,
        title_hi: titleHi,
        synopsis,
        synopsis_hi: synopsisHi,
        genre_id: payload.genreId,
        language: payload.language,
        creator_id: payload.creatorId || 'creator-admin',
        creator_owner_uid: safeOwnerUid,
        creator_name: payload.creatorName || 'Dhruv Tales Studio',
        cover_url: payload.coverUrl?.trim() || null,
        backdrop_url: payload.backdropUrl?.trim() || null,
        cover_theme: payload.coverTheme,
        visibility: payload.visibility,
        format: payload.format,
        is_interactive: Boolean(payload.isInteractive),
        is_trending: Boolean(payload.isTrending),
        is_editors_pick: Boolean(payload.isEditorsPick),
        is_popular: Boolean(payload.isPopular),
        is_featured: Boolean(payload.isFeatured),
        price_override_coins: priceOverride,
        updated_at: nowIso,
      })
      .eq('id', id)
      .select('id')
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) {
      throw new Error('Could not update this story — verify it exists and your account has Admin role.');
    }
  } else {
    const { data, error } = await supabase
      .from('stories')
      .insert({
        id,
        slug: slugifyAdminTitle(title),
        title,
        title_hi: titleHi,
        synopsis,
        synopsis_hi: synopsisHi,
        genre_id: payload.genreId,
        language: payload.language,
        creator_id: payload.creatorId || 'creator-admin',
        creator_owner_uid: safeOwnerUid,
        creator_name: payload.creatorName || 'Dhruv Tales Studio',
        cover_url: payload.coverUrl?.trim() || null,
        backdrop_url: payload.backdropUrl?.trim() || null,
        cover_theme: payload.coverTheme,
        rating: 0,
        total_plays: 0,
        episode_count: 0,
        visibility: payload.visibility,
        format: payload.format,
        is_interactive: Boolean(payload.isInteractive),
        is_trending: Boolean(payload.isTrending),
        is_editors_pick: Boolean(payload.isEditorsPick),
        is_popular: Boolean(payload.isPopular),
        is_featured: Boolean(payload.isFeatured),
        price_override_coins: priceOverride,
        is_deleted: false,
        published_at: nowIso,
        created_at: nowIso,
        updated_at: nowIso,
      })
      .select('id')
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) {
      throw new Error('Could not create story — verify your account has Admin role in Supabase.');
    }
  }

  await supabase.from('audit_logs').insert({
    id: `audit_${Date.now().toString(36)}`,
    admin_id: toSafeUuid(actor.uid),
    admin_email: actor.email || '',
    action: isEdit ? 'story_update' : 'story_create',
    target: 'stories',
    target_id: id,
    summary: `${isEdit ? 'Updated' : 'Created'} story "${title}"`,
    details: { visibility: payload.visibility, format: payload.format },
    created_at: nowIso,
  });

  return { id };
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
  audioDurationSec?: number | null;
  videoDurationSec?: number | null;
  priceCoins: number;
  provider: 'demo' | 's3';
  mediaId: string;
  mediaType: 'audio' | 'video';
  videoObjectPath?: string;
  isEnding?: boolean;
  choicePoint?: Record<string, unknown> | null;
  clearChoicePoint?: boolean;
  expectedAudioRevision?: number | null;
  expectedVideoRevision?: number | null;
  expectedAudioPath?: string | null;
  expectedVideoPath?: string | null;
  updateAudioSlot?: boolean;
  updateVideoSlot?: boolean;
  updateChoicePoint?: boolean;
  updateIsEnding?: boolean;
  updateTitleHi?: boolean;
  updateDescription?: boolean;
  updateDescriptionHi?: boolean;
  updateDurationSec?: boolean;
  updatePriceStars?: boolean;
  updateEpisodeNumber?: boolean;
}

export async function adminSaveEpisodeCms(
  _adminUser: User | null,
  actor: UserProfile,
  payload: AdminEpisodeCmsInput,
  isEdit: boolean
): Promise<{ id: string }> {
  const apiRes = await callAdminCmsApi<{
    ok?: boolean;
    id?: string;
    mediaCommitted?: boolean;
    code?: string;
  }>(
    isEdit ? 'episode_update' : 'episode_create',
    payload as unknown as Record<string, unknown>
  );
  if (apiRes.ok && apiRes.data?.id) {
    if (!apiRes.data.mediaCommitted) {
      const audioCandidate =
        payload.mediaType === 'audio' && payload.provider === 's3' ? payload.mediaId.trim() : null;
      const videoCandidate =
        payload.videoObjectPath?.trim() ||
        (payload.mediaType === 'video' && payload.provider === 's3' ? payload.mediaId.trim() : null);
      if (
        (audioCandidate && audioCandidate.startsWith('Dhruv-Tales/')) ||
        (videoCandidate && videoCandidate.startsWith('Dhruv-Tales/'))
      ) {
        await commitEpisodeMediaSelection({
          storyId: payload.storyId.trim(),
          episodeId: apiRes.data.id,
          audioObjectPath: audioCandidate,
          videoObjectPath: videoCandidate,
          audioDurationSec: payload.audioDurationSec ?? null,
          videoDurationSec: payload.videoDurationSec ?? null,
          episodeDurationSec: payload.durationSec,
          expectedAudioRevision: payload.expectedAudioRevision,
          expectedVideoRevision: payload.expectedVideoRevision,
          expectedAudioPath: payload.expectedAudioPath,
          expectedVideoPath: payload.expectedVideoPath,
        });
      }
    }
    return { id: apiRes.data.id };
  }
  if (!apiRes.unreachable) {
    throw new StorageApiError(
      apiRes.error || 'Unable to save episode.',
      apiRes.status || 500,
      apiRes.code || apiRes.data?.code || 'save_failed'
    );
  }
  const hasOcc =
    typeof payload.expectedAudioRevision === 'number' ||
    typeof payload.expectedVideoRevision === 'number' ||
    payload.expectedAudioPath !== undefined ||
    payload.expectedVideoPath !== undefined;
  if (hasOcc || (isEdit && (payload.updateAudioSlot === true || payload.updateVideoSlot === true))) {
    throw new StorageApiError(
      'Unable to reach the atomic save server API. Please check your connection and retry so concurrent edits remain protected.',
      503,
      'atomic_api_unreachable'
    );
  }
  if (!isSupabaseConfigured) {
    throw new Error('Supabase is not configured yet.');
  }

  const storyId = payload.storyId.trim();
  if (!storyId || storyId.startsWith('demo-')) {
    throw new Error(
      'Built-in demo stories are read-only previews. Create a real story first, then add episodes to it.'
    );
  }

  const nowIso = new Date().toISOString();
  const id = payload.id?.trim() || `ep-${storyId.slice(0, 24)}-${Date.now().toString(36)}`;
  if (id.startsWith('demo-')) {
    throw new Error('Built-in demo episodes cannot be edited.');
  }

  const title = payload.title.trim().slice(0, 160);
  const titleHi = (payload.titleHi.trim() || title).slice(0, 160);
  const description = (payload.description ?? '').trim().slice(0, 600);
  const descriptionHi = ((payload.descriptionHi ?? '').trim() || description).slice(0, 600);
  const durationSec = Math.max(10, Math.min(86400, Math.round(payload.durationSec || 180)));
  const priceStars = Math.max(0, Math.min(100_000, Math.floor(payload.priceCoins || 0)));
  const episodeNumber = Math.max(1, Math.min(1000, Math.floor(payload.episodeNumber || 1)));
  const mediaRef = {
    provider: payload.provider,
    id: payload.mediaId.trim(),
    type: payload.mediaType,
  };
  const audioRef = payload.mediaType === 'audio' ? mediaRef : null;
  const videoObjectPath = payload.videoObjectPath?.trim();
  const videoMediaRef = videoObjectPath
    ? { provider: 's3' as const, id: videoObjectPath, type: 'video' as const }
    : payload.mediaType === 'video'
      ? mediaRef
      : null;

  const audioDurationSec =
    typeof payload.audioDurationSec === 'number' && Number.isFinite(payload.audioDurationSec) && payload.audioDurationSec > 0
      ? Math.max(1, Math.min(86400, Math.round(payload.audioDurationSec)))
      : null;
  const videoDurationSec =
    typeof payload.videoDurationSec === 'number' && Number.isFinite(payload.videoDurationSec) && payload.videoDurationSec > 0
      ? Math.max(1, Math.min(86400, Math.round(payload.videoDurationSec)))
      : null;
  const isMissingDurationCol = (err: { message?: string } | null | undefined) => {
    const lower = (err?.message ?? '').toLowerCase();
    return (
      (lower.includes('audio_duration_sec') || lower.includes('video_duration_sec')) &&
      (lower.includes('does not exist') || lower.includes('schema cache') || lower.includes('pgrst204') || lower.includes('42703'))
    );
  };
  const stripDurationCols = (row: Record<string, unknown>) => {
    const copy = { ...row };
    delete copy.audio_duration_sec;
    delete copy.video_duration_sec;
    return copy;
  };

  if (isEdit) {
    const updRow: Record<string, unknown> = {
      title,
      ...(payload.updateEpisodeNumber !== false ? { episode_number: episodeNumber } : {}),
      ...(payload.updateTitleHi !== false ? { title_hi: titleHi } : {}),
      ...(payload.updateDescription !== false ? { description } : {}),
      ...(payload.updateDescriptionHi !== false ? { description_hi: descriptionHi } : {}),
      ...(payload.updateDurationSec !== false ? { duration_sec: durationSec } : {}),
      ...(payload.updateAudioSlot === true && audioDurationSec !== null
        ? { audio_duration_sec: audioDurationSec }
        : {}),
      ...(payload.updateVideoSlot === true && videoDurationSec !== null
        ? { video_duration_sec: videoDurationSec }
        : {}),
      ...(payload.updatePriceStars !== false ? { price_stars: priceStars } : {}),
      ...(payload.updateAudioSlot === true ? { media_ref: mediaRef, audio_ref: audioRef } : {}),
      ...(payload.updateVideoSlot === true ? { video_media_ref: videoMediaRef } : {}),
      ...(payload.updateChoicePoint === true || payload.clearChoicePoint === true
        ? { choice_point: payload.clearChoicePoint === true ? null : (payload.choicePoint ?? null) }
        : {}),
      ...(payload.updateIsEnding === true && typeof payload.isEnding === 'boolean'
        ? { is_ending: payload.isEnding }
        : {}),
      updated_at: nowIso,
    };
    let { data, error } = await supabase
      .from('episodes')
      .update(updRow)
      .eq('id', id)
      .select('id')
      .maybeSingle();
    if (error && isMissingDurationCol(error)) {
      ({ data, error } = await supabase
        .from('episodes')
        .update(stripDurationCols(updRow))
        .eq('id', id)
        .select('id')
        .maybeSingle());
    }
    if (error) throw new Error(error.message);
    if (!data) {
      throw new Error('Could not update this episode — verify it exists and your account has Admin role.');
    }
  } else {
    const { data: parentStory, error: parentErr } = await supabase
      .from('stories')
      .select('id')
      .eq('id', storyId)
      .eq('is_deleted', false)
      .maybeSingle();
    if (parentErr) throw new Error(parentErr.message);
    if (!parentStory) {
      throw new Error(
        'The selected story does not exist in Supabase yet. Please create and save the story first.'
      );
    }

    const safeOwnerUid = toSafeUuid(payload.creatorOwnerUid) ?? toSafeUuid(actor.uid);
    const insRow: Record<string, unknown> = {
      id,
      story_id: storyId,
      creator_owner_uid: safeOwnerUid,
      episode_number: episodeNumber,
      title,
      title_hi: titleHi,
      description,
      description_hi: descriptionHi,
      duration_sec: durationSec,
      ...(audioDurationSec !== null ? { audio_duration_sec: audioDurationSec } : {}),
      ...(videoDurationSec !== null ? { video_duration_sec: videoDurationSec } : {}),
      price_stars: priceStars,
      media_ref: mediaRef,
      audio_ref: audioRef,
      video_media_ref: videoMediaRef,
      is_ending: false,
      is_deleted: false,
      published_at: nowIso,
      created_at: nowIso,
      updated_at: nowIso,
    };
    let { data, error } = await supabase
      .from('episodes')
      .insert(insRow)
      .select('id')
      .maybeSingle();
    if (error && isMissingDurationCol(error)) {
      ({ data, error } = await supabase
        .from('episodes')
        .insert(stripDurationCols(insRow))
        .select('id')
        .maybeSingle());
    }
    if (error) throw new Error(error.message);
    if (!data) {
      throw new Error('Could not save episode — verify your account has Admin role in Supabase.');
    }
  }

  const audioCommitPath =
    audioRef?.provider === 's3' && audioRef.id.startsWith('Dhruv-Tales/') ? audioRef.id : null;
  const videoCommitPath =
    videoMediaRef?.provider === 's3' && videoMediaRef.id.startsWith('Dhruv-Tales/')
      ? videoMediaRef.id
      : null;
  if (audioCommitPath || videoCommitPath) {
    await commitEpisodeMediaSelection({
      storyId,
      episodeId: id,
      audioObjectPath: audioCommitPath,
      videoObjectPath: videoCommitPath,
      audioDurationSec,
      videoDurationSec,
      episodeDurationSec: durationSec,
    });
  }

  // Keep parent story episode_count synced
  const { count } = await supabase
    .from('episodes')
    .select('id', { count: 'exact', head: true })
    .eq('story_id', storyId)
    .eq('is_deleted', false);
  if (typeof count === 'number') {
    await supabase
      .from('stories')
      .update({ episode_count: count, updated_at: nowIso })
      .eq('id', storyId);
  }

  await supabase.from('audit_logs').insert({
    id: `audit_${Date.now().toString(36)}`,
    admin_id: toSafeUuid(actor.uid),
    admin_email: actor.email || '',
    action: isEdit ? 'episode_update' : 'episode_create',
    target: 'episodes',
    target_id: id,
    summary: `${isEdit ? 'Updated' : 'Created'} episode "${title}"`,
    details: { storyId, episodeNumber, priceStars },
    created_at: nowIso,
  });

  return { id };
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
      soft_delete_tag: null,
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
  actor: UserProfile,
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
  if (!apiRes.unreachable) {
    throw new Error(apiRes.error || 'Unable to save creator.');
  }
  if (!isSupabaseConfigured) {
    throw new Error('Supabase is not configured yet.');
  }

  const nowIso = new Date().toISOString();
  const name = payload.name.trim().slice(0, 100);
  const rawHandle = payload.handle.trim();
  const handle = (rawHandle.startsWith('@') ? rawHandle : `@${rawHandle || slugifyAdminTitle(name)}`).slice(0, 60);
  const id = payload.id?.trim() || `creator-${slugifyAdminTitle(name)}-${Date.now().toString(36)}`;
  const safeOwnerUid = toSafeUuid(payload.ownerUid) ?? toSafeUuid(actor.uid);

  if (isEdit) {
    const { data, error } = await supabase
      .from('creators')
      .update({
        owner_uid: safeOwnerUid,
        name,
        handle,
        bio_en: (payload.bioEn ?? '').trim().slice(0, 600),
        bio_hi: (payload.bioHi ?? payload.bioEn ?? '').trim().slice(0, 600),
        language: payload.language,
        verified: Boolean(payload.verified),
        accent_palette: payload.accentPalette || '#E5A93C',
        updated_at: nowIso,
      })
      .eq('id', id)
      .select('id')
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) {
      throw new Error('Could not update creator — verify it exists and your account has Admin role.');
    }
  } else {
    const { data, error } = await supabase
      .from('creators')
      .insert({
        id,
        owner_uid: safeOwnerUid,
        name,
        handle,
        bio_en: (payload.bioEn ?? '').trim().slice(0, 600),
        bio_hi: (payload.bioHi ?? payload.bioEn ?? '').trim().slice(0, 600),
        language: payload.language,
        verified: Boolean(payload.verified),
        accent_palette: payload.accentPalette || '#E5A93C',
        followers_count: 0,
        stories_count: 0,
        created_at: nowIso,
        updated_at: nowIso,
      })
      .select('id')
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) {
      throw new Error('Could not create creator — verify your account has Admin role in Supabase.');
    }
  }

  return { id };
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

  // Immediately revoke Studio access if this user has no other creator records and is not an admin
  const ownerUid = creator.ownerUid?.trim();
  if (ownerUid) {
    const { count: remainingCount } = await supabase
      .from('creators')
      .select('id', { count: 'exact', head: true })
      .eq('owner_uid', ownerUid);

    if ((remainingCount ?? 0) === 0) {
      const { data: ownerProfile } = await supabase
        .from('profiles')
        .select('role')
        .eq('id', ownerUid)
        .maybeSingle();

      if (ownerProfile?.role === 'creator') {
        await supabase
          .from('profiles')
          .update({ role: 'listener', updated_at: new Date().toISOString() })
          .eq('id', ownerUid)
          .eq('role', 'creator');
      }
    }
  }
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
