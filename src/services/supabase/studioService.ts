import { isSupabaseConfigured, supabase } from '../../lib/supabase';
import type {
  ContentLanguage,
  CoverTheme,
  Creator,
  CreatorRequest,
  Episode,
  EpisodeChoicePoint,
  ListeningHistoryEntry,
  MediaRef,
  Story,
  StoryFormat,
  StoryVisibility,
  UserProfile,
  UserRole,
} from '../../types';
import { slugify } from '../studio/studioAnalytics';
import { invalidatePlaybackUrlCache } from '../media';
import {
  getPrivateCache,
  invalidateCatalogCaches,
} from '../cache/appCache';
import {
  DUPLICATE_CREATOR_ERROR,
  formatCreatorHandle,
  generateStoryFolderId,
  normalizeCreatorIdentity,
  normalizeHandleForCompare,
  SOFT_DELETE_TAG,
  validateNoEmoji,
} from '../../utils/identityRules';
import {
  getActiveEpisodeColumns,
  runWithEpisodeColumnsFallback,
  STORY_COLUMNS,
} from './catalogService';
import {
  mapCreatorRequestRow,
  mapEpisodeRow,
  mapListeningHistoryRow,
  mapStoryRow,
  type DbRow,
} from './mappers';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CREATOR_REQUEST_COLUMNS =
  'id,user_id,user_email,user_name,studio_name,handle,language,pitch,sample_link,status,review_note,reviewed_by_uid,created_at,updated_at';
const STUDIO_HISTORY_COLUMNS =
  'id,user_id,story_id,story_owner_uid,episode_id,episode_number,position_sec,duration_sec,completed,updated_at';

function escapePostgrestIlikeValue(raw: string): string {
  return raw
    .replace(/[%_,()*\\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100);
}

function requireConfigured(): void {
  if (!isSupabaseConfigured) {
    throw new Error(
      'Supabase is not configured yet. Configure VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY to use Creator Studio.'
    );
  }
}

export async function fetchMyCreatorRequest(uid: string): Promise<CreatorRequest | null> {
  if (!uid || !isSupabaseConfigured) return null;
  const { data, error } = await supabase
    .from('creator_requests')
    .select(CREATOR_REQUEST_COLUMNS)
    .eq('user_id', uid)
    .maybeSingle();
  if (error || !data) return null;
  return mapCreatorRequestRow(data as DbRow);
}

export async function submitCreatorRequest(
  profile: UserProfile,
  form: {
    studioName: string;
    handle: string;
    language: ContentLanguage;
    pitch: string;
    sampleLink?: string;
  }
): Promise<CreatorRequest> {
  requireConfigured();
  const nowIso = new Date().toISOString();
  const cleanStudio = form.studioName.trim().slice(0, 100);
  if (!cleanStudio) {
    throw new Error('Studio name is required.');
  }
  const studioEmojiCheck = validateNoEmoji(cleanStudio, 'Studio Name');
  if (!studioEmojiCheck.valid) {
    throw new Error(studioEmojiCheck.error);
  }

  const rawHandleInput = form.handle.trim() || cleanStudio;
  const handleEmojiCheck = validateNoEmoji(rawHandleInput, 'Creator Handle');
  if (!handleEmojiCheck.valid) {
    throw new Error(handleEmojiCheck.error);
  }
  const cleanHandle = formatCreatorHandle(rawHandleInput, cleanStudio).slice(0, 60);

  // Case-insensitive uniqueness check against approved creators + pending/approved requests
  // (Rejected requests release their name and handle automatically.)
  const targetNameKey = normalizeCreatorIdentity(cleanStudio);
  const targetHandleKey = normalizeHandleForCompare(cleanHandle);

  const safeNamePattern = escapePostgrestIlikeValue(cleanStudio);
  const safeHandlePattern = escapePostgrestIlikeValue(cleanHandle);

  let creatorQuery = supabase
    .from('creators')
    .select('id, owner_uid, name, handle')
    .limit(20);
  let requestQuery = supabase
    .from('creator_requests')
    .select('id, user_id, studio_name, handle, status')
    .in('status', ['pending', 'approved'])
    .limit(20);

  if (safeNamePattern && safeHandlePattern) {
    creatorQuery = creatorQuery.or(
      `name.ilike.*${safeNamePattern}*,handle.ilike.*${safeHandlePattern}*`
    );
    requestQuery = requestQuery.or(
      `studio_name.ilike.*${safeNamePattern}*,handle.ilike.*${safeHandlePattern}*`
    );
  } else if (safeNamePattern) {
    creatorQuery = creatorQuery.ilike('name', `%${safeNamePattern}%`);
    requestQuery = requestQuery.ilike('studio_name', `%${safeNamePattern}%`);
  } else if (safeHandlePattern) {
    creatorQuery = creatorQuery.ilike('handle', `%${safeHandlePattern}%`);
    requestQuery = requestQuery.ilike('handle', `%${safeHandlePattern}%`);
  }

  const [existingCreatorsRes, existingRequestsRes] = await Promise.all([
    creatorQuery,
    requestQuery,
  ]);

  const conflictCreator = (existingCreatorsRes.data ?? []).find((row) => {
    const c = row as { owner_uid?: string; name?: string; handle?: string };
    if (c.owner_uid === profile.uid) return false;
    return (
      normalizeCreatorIdentity(c.name ?? '') === targetNameKey ||
      normalizeHandleForCompare(c.handle ?? '') === targetHandleKey
    );
  });
  if (conflictCreator) {
    throw new Error(DUPLICATE_CREATOR_ERROR);
  }

  const conflictRequest = (existingRequestsRes.data ?? []).find((row) => {
    const r = row as { user_id?: string; studio_name?: string; handle?: string };
    if (r.user_id === profile.uid) return false;
    return (
      normalizeCreatorIdentity(r.studio_name ?? '') === targetNameKey ||
      normalizeHandleForCompare(r.handle ?? '') === targetHandleKey
    );
  });
  if (conflictRequest) {
    throw new Error(DUPLICATE_CREATOR_ERROR);
  }

  const row = {
    id: profile.uid,
    user_id: profile.uid,
    user_email: profile.email || '',
    user_name: profile.displayName || 'Listener',
    studio_name: cleanStudio,
    handle: cleanHandle,
    language: form.language,
    pitch: form.pitch.trim().slice(0, 1000),
    sample_link: form.sampleLink?.trim() || null,
    status: 'pending' as const,
    review_note: null,
    reviewed_by_uid: null,
    created_at: nowIso,
    updated_at: nowIso,
  };

  const { data, error } = await supabase
    .from('creator_requests')
    .upsert(row, { onConflict: 'id' })
    .select(CREATOR_REQUEST_COLUMNS)
    .maybeSingle();
  if (error || !data) {
    const errCode = (error as { code?: string } | null)?.code;
    const errMsg = error?.message || '';
    if (errCode === '23505' || errMsg.toLowerCase().includes('duplicate key') || errMsg.toLowerCase().includes('unique')) {
      throw new Error(DUPLICATE_CREATOR_ERROR);
    }
    throw new Error(errMsg || 'Could not submit creator application.');
  }
  return mapCreatorRequestRow(data as DbRow);
}

export async function deleteCreatorRequestForAccount(uid: string): Promise<void> {
  if (!uid || !isSupabaseConfigured) return;
  await supabase.from('creator_requests').delete().eq('user_id', uid);
}

export async function fetchCreatorOwnStories(ownerUid: string): Promise<Story[]> {
  if (!ownerUid || !isSupabaseConfigured) return [];
  const { data, error } = await supabase
    .from('stories')
    .select(STORY_COLUMNS)
    .eq('creator_owner_uid', ownerUid)
    .eq('is_deleted', false)
    .order('updated_at', { ascending: false });
  if (error) {
    throw new Error(error.message);
  }
  return (data ?? []).map((row) => mapStoryRow(row as DbRow));
}

export interface StudioWorkspaceData {
  stories: Story[];
  episodes: Episode[];
  history: ListeningHistoryEntry[];
  truncated: {
    stories: boolean;
    episodes: boolean;
    history: boolean;
  };
}

export const STUDIO_STORIES_LIMIT = 500;
export const STUDIO_EPISODES_LIMIT = 2000;
export const STUDIO_HISTORY_LIMIT = 500;
export const STUDIO_SUMMARY_CACHE_TTL_MS = 60_000;

export interface CreatorStudioSummary {
  scopeOwnerUid: string | null;
  totalStories: number;
  publishedStories: number;
  draftStories: number;
  archivedStories: number;
  totalEpisodes: number;
  totalPlays: number;
  uniqueListeners: number;
  completedListens: number;
}

function toSafeNonNegInt(value: unknown): number | null {
  const num = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  if (!Number.isFinite(num) || num < 0) return null;
  return Math.floor(num);
}

/**
 * Strictly validates the JSON payload returned by public.get_creator_studio_summary.
 * Returns null if the payload is missing or malformed so callers never show fabricated zeros.
 */
export function parseCreatorStudioSummary(raw: unknown): CreatorStudioSummary | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;

  const totalStories = toSafeNonNegInt(row.totalStories);
  const publishedStories = toSafeNonNegInt(row.publishedStories);
  const draftStories = toSafeNonNegInt(row.draftStories);
  const archivedStories = toSafeNonNegInt(row.archivedStories);
  const totalEpisodes = toSafeNonNegInt(row.totalEpisodes);
  const totalPlays = toSafeNonNegInt(row.totalPlays);
  const uniqueListeners = toSafeNonNegInt(row.uniqueListeners);
  const completedListens = toSafeNonNegInt(row.completedListens);

  if (
    totalStories === null ||
    publishedStories === null ||
    draftStories === null ||
    archivedStories === null ||
    totalEpisodes === null ||
    totalPlays === null ||
    uniqueListeners === null ||
    completedListens === null
  ) {
    return null;
  }

  const scopeOwnerUid =
    row.scopeOwnerUid === null || row.scopeOwnerUid === undefined
      ? null
      : typeof row.scopeOwnerUid === 'string' && row.scopeOwnerUid.trim()
        ? row.scopeOwnerUid.trim()
        : null;

  return {
    scopeOwnerUid,
    totalStories,
    publishedStories,
    draftStories,
    archivedStories,
    totalEpisodes,
    totalPlays,
    uniqueListeners,
    completedListens,
  };
}

export function invalidateCreatorStudioSummaryCache(callerScopeUid: string): void {
  if (!callerScopeUid) return;
  getPrivateCache(callerScopeUid).invalidatePrefix('studio:summary:');
}

export async function fetchCreatorStudioSummary(
  ownerUid: string | null,
  callerScopeUid: string,
  options?: { forceRefresh?: boolean }
): Promise<CreatorStudioSummary | null> {
  if (!callerScopeUid || !isSupabaseConfigured) return null;
  const normalizedOwner =
    typeof ownerUid === 'string' && UUID_REGEX.test(ownerUid.trim()) ? ownerUid.trim() : null;
  if (ownerUid !== null && normalizedOwner === null) {
    return null;
  }

  const cacheKey = `studio:summary:${normalizedOwner ?? 'platform'}`;
  const privateCache = getPrivateCache(callerScopeUid);
  return privateCache.getOrLoad<CreatorStudioSummary | null>(
    cacheKey,
    STUDIO_SUMMARY_CACHE_TTL_MS,
    async () => {
      const { data, error } = await supabase.rpc('get_creator_studio_summary', {
        p_owner_uid: normalizedOwner,
      });
      if (error || !data) {
        return null;
      }
      return parseCreatorStudioSummary(data);
    },
    {
      forceRefresh: options?.forceRefresh,
      shouldCache: (val) => val !== null,
    }
  );
}

export async function fetchStudioWorkspaceData(
  ownerUid: string,
  isAdmin: boolean
): Promise<StudioWorkspaceData> {
  if (!ownerUid || !isSupabaseConfigured) {
    return {
      stories: [],
      episodes: [],
      history: [],
      truncated: { stories: false, episodes: false, history: false },
    };
  }

  const storiesQuery = isAdmin
    ? supabase
        .from('stories')
        .select(STORY_COLUMNS)
        .eq('is_deleted', false)
        .order('updated_at', { ascending: false })
        .limit(STUDIO_STORIES_LIMIT)
    : supabase
        .from('stories')
        .select(STORY_COLUMNS)
        .eq('creator_owner_uid', ownerUid)
        .eq('is_deleted', false)
        .order('updated_at', { ascending: false })
        .limit(STUDIO_STORIES_LIMIT);

  const episodesPromise = runWithEpisodeColumnsFallback((cols) =>
    isAdmin
      ? supabase
          .from('episodes')
          .select(cols)
          .eq('is_deleted', false)
          .order('episode_number', { ascending: true })
          .limit(STUDIO_EPISODES_LIMIT)
      : supabase
          .from('episodes')
          .select(cols)
          .eq('creator_owner_uid', ownerUid)
          .eq('is_deleted', false)
          .order('episode_number', { ascending: true })
          .limit(STUDIO_EPISODES_LIMIT)
  );

  const historyQuery = isAdmin
    ? supabase
        .from('listening_history')
        .select(STUDIO_HISTORY_COLUMNS)
        .order('updated_at', { ascending: false })
        .limit(STUDIO_HISTORY_LIMIT)
    : supabase
        .from('listening_history')
        .select(STUDIO_HISTORY_COLUMNS)
        .eq('story_owner_uid', ownerUid)
        .order('updated_at', { ascending: false })
        .limit(STUDIO_HISTORY_LIMIT);

  const [storiesRes, episodesRes, historyRes] = await Promise.all([
    storiesQuery,
    episodesPromise,
    historyQuery,
  ]);

  if (storiesRes.error) {
    throw new Error(storiesRes.error.message);
  }
  if (episodesRes.error) {
    throw new Error(episodesRes.error.message);
  }

  const storiesRows = storiesRes.data ?? [];
  const episodesRows = Array.isArray(episodesRes.data) ? episodesRes.data : [];
  const historyRows = historyRes.error ? [] : (historyRes.data ?? []);

  return {
    stories: storiesRows.map((row) => mapStoryRow(row as DbRow)),
    episodes: episodesRows.map((row) => mapEpisodeRow(row as DbRow)),
    history: historyRows.map((row) => mapListeningHistoryRow(row as DbRow)),
    truncated: {
      stories: storiesRows.length >= STUDIO_STORIES_LIMIT,
      episodes: episodesRows.length >= STUDIO_EPISODES_LIMIT,
      history: !historyRes.error && historyRows.length >= STUDIO_HISTORY_LIMIT,
    },
  };
}

export async function fetchCreatorAnalyticsHistory(
  ownerUid: string
): Promise<ListeningHistoryEntry[]> {
  if (!ownerUid || !isSupabaseConfigured) return [];
  const { data, error } = await supabase
    .from('listening_history')
    .select(STUDIO_HISTORY_COLUMNS)
    .eq('story_owner_uid', ownerUid)
    .order('updated_at', { ascending: false })
    .limit(500);
  if (error) {
    return [];
  }
  return (data ?? []).map((row) => mapListeningHistoryRow(row as DbRow));
}

export interface StudioStoryFormInput {
  id?: string;
  title: string;
  titleHi: string;
  synopsis: string;
  synopsisHi: string;
  genreId: string;
  language: ContentLanguage;
  coverTheme: CoverTheme;
  coverUrl?: string;
  backdropUrl?: string;
  visibility: StoryVisibility;
  format: StoryFormat;
  isInteractive: boolean;
}

export async function saveCreatorStoryToFirestore(
  form: StudioStoryFormInput,
  ownerUid: string,
  creatorProfile: Creator | null | undefined
): Promise<Story> {
  requireConfigured();
  const nowIso = new Date().toISOString();
  const title = (form.title.trim() || form.titleHi.trim()).slice(0, 140);
  const titleHi = (form.titleHi.trim() || title).slice(0, 140);
  const titleEmojiCheck = validateNoEmoji(title, 'Story Title');
  if (!titleEmojiCheck.valid) {
    throw new Error(titleEmojiCheck.error);
  }
  const titleHiEmojiCheck = validateNoEmoji(titleHi, 'Story Title (Hindi)');
  if (!titleHiEmojiCheck.valid) {
    throw new Error(titleHiEmojiCheck.error);
  }
  const synopsis = (form.synopsis.trim() || form.synopsisHi.trim()).slice(0, 1200);
  const synopsisHi = (form.synopsisHi.trim() || synopsis).slice(0, 1200);
  const isEdit = Boolean(form.id);
  const id = form.id?.trim() || `story-${slugify(title)}-${Date.now().toString(36)}`;
  const safeOwnerUid = UUID_REGEX.test(ownerUid) ? ownerUid : null;

  if (isEdit) {
    if (id.startsWith('demo-')) {
      throw new Error(
        'Built-in demo stories are read-only previews. Click "Create New Story" to publish your own story in Supabase.'
      );
    }
    const { data, error } = await supabase
      .from('stories')
      .update({
        title,
        title_hi: titleHi,
        synopsis,
        synopsis_hi: synopsisHi,
        genre_id: form.genreId,
        language: form.language,
        cover_theme: form.coverTheme,
        cover_url: form.coverUrl?.trim() || null,
        backdrop_url: form.backdropUrl?.trim() || null,
        visibility: form.visibility,
        format: form.format,
        is_interactive: form.isInteractive,
        updated_at: nowIso,
      })
      .eq('id', id)
      .select(STORY_COLUMNS)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) {
      throw new Error(
        'Could not update this story — it was either removed or your account does not have permission to edit it.'
      );
    }
    invalidateCatalogCaches(id);
    return mapStoryRow(data as DbRow);
  }

  const folderId = generateStoryFolderId();
  const { data, error } = await supabase
    .from('stories')
    .insert({
      id,
      folder_id: folderId,
      slug: slugify(title),
      title,
      title_hi: titleHi,
      synopsis,
      synopsis_hi: synopsisHi,
      genre_id: form.genreId,
      language: form.language,
      creator_id: creatorProfile?.id ?? `creator-${ownerUid.slice(0, 8)}`,
      creator_owner_uid: safeOwnerUid,
      creator_name: creatorProfile?.name ?? 'Creator Studio',
      cover_theme: form.coverTheme,
      cover_url: form.coverUrl?.trim() || null,
      backdrop_url: form.backdropUrl?.trim() || null,
      rating: 4.8,
      total_plays: 0,
      episode_count: 0,
      is_trending: false,
      is_editors_pick: false,
      is_popular: false,
      is_featured: false,
      visibility: form.visibility,
      format: form.format,
      is_interactive: form.isInteractive,
      is_deleted: false,
      published_at: nowIso,
      created_at: nowIso,
      updated_at: nowIso,
    })
    .select(STORY_COLUMNS)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) {
    throw new Error(
      'Story could not be created. Verify your account has Creator or Admin role in Supabase.'
    );
  }
  invalidateCatalogCaches(id);
  return mapStoryRow(data as DbRow);
}

export async function deleteCreatorStoryFromFirestore(
  storyId: string,
  _episodeIds: string[]
): Promise<void> {
  requireConfigured();
  await supabase.from('episodes').delete().eq('story_id', storyId);
  const { error } = await supabase.from('stories').delete().eq('id', storyId);
  if (error) throw new Error(error.message);
  invalidateCatalogCaches(storyId);
}

export interface StudioEpisodeFormInput {
  id?: string;
  storyId: string;
  episodeNumber: number;
  title: string;
  titleHi: string;
  description?: string;
  descriptionHi?: string;
  durationSec: number;
  audioDurationSec?: number | null;
  videoDurationSec?: number | null;
  priceCoins: number;
  isEnding?: boolean;
  audioRef?: MediaRef;
  videoMediaRef?: MediaRef | null;
  choicePoint?: EpisodeChoicePoint | null;
}

export async function saveCreatorEpisodeToFirestore(
  form: StudioEpisodeFormInput,
  ownerUid: string,
  totalEpisodesAfter: number,
  storyHasAnyVideo: boolean,
  storyHasAnyChoice: boolean,
  actorRole: UserRole = 'creator'
): Promise<Episode> {
  requireConfigured();
  const nowIso = new Date().toISOString();
  const isEdit = Boolean(form.id);
  const id = form.id?.trim() || `ep-${form.storyId.slice(0, 24)}-${Date.now().toString(36)}`;
  const title = form.title.trim().slice(0, 160);
  const titleHi = (form.titleHi.trim() || title).slice(0, 160);
  const description = (form.description ?? '').trim().slice(0, 600);
  const descriptionHi = ((form.descriptionHi ?? '').trim() || description).slice(0, 600);
  const durationSec = Math.max(1, Math.min(86400, Math.round(form.durationSec || 180)));
  const priceStars = Math.max(0, Math.min(100_000, Math.floor(form.priceCoins || 0)));
  const mediaRef: MediaRef = form.audioRef ?? form.videoMediaRef ?? {
    provider: 'demo',
    id,
    type: 'audio',
  };
  const safeOwnerUid = UUID_REGEX.test(ownerUid) ? ownerUid : null;

  const storyId = form.storyId.trim();
  if (!storyId || storyId.startsWith('demo-')) {
    throw new Error(
      'Built-in demo stories are read-only previews. Create a new story in Creator Studio first, then add episodes to it.'
    );
  }

  let savedRow: DbRow;

  const audioDurationSec =
    typeof form.audioDurationSec === 'number' && Number.isFinite(form.audioDurationSec) && form.audioDurationSec > 0
      ? Math.max(1, Math.min(86400, Math.round(form.audioDurationSec)))
      : null;
  const videoDurationSec =
    typeof form.videoDurationSec === 'number' && Number.isFinite(form.videoDurationSec) && form.videoDurationSec > 0
      ? Math.max(1, Math.min(86400, Math.round(form.videoDurationSec)))
      : null;
  const isMissingDurationCol = (err: { message?: string } | null | undefined) => {
    const lower = (err?.message ?? '').toLowerCase();
    return (
      (lower.includes('audio_duration_sec') || lower.includes('video_duration_sec')) &&
      (lower.includes('does not exist') || lower.includes('schema cache') || lower.includes('pgrst204') || lower.includes('42703'))
    );
  };
  const stripDurationCols = (payload: Record<string, unknown>) => {
    const copy = { ...payload };
    delete copy.audio_duration_sec;
    delete copy.video_duration_sec;
    return copy;
  };

  if (isEdit) {
    if (id.startsWith('demo-')) {
      throw new Error(
        'Built-in demo episodes cannot be edited. Create your own story and episodes in Creator Studio.'
      );
    }
    const updatePayload: Record<string, unknown> = {
      episode_number: Math.max(1, Math.floor(form.episodeNumber || 1)),
      title,
      title_hi: titleHi,
      description,
      description_hi: descriptionHi,
      duration_sec: durationSec,
      ...(audioDurationSec !== null ? { audio_duration_sec: audioDurationSec } : {}),
      ...(videoDurationSec !== null ? { video_duration_sec: videoDurationSec } : {}),
      media_ref: mediaRef,
      audio_ref: form.audioRef ?? null,
      video_media_ref: form.videoMediaRef ?? null,
      choice_point: form.choicePoint ?? null,
      is_ending: Boolean(form.isEnding),
      updated_at: nowIso,
    };
    // Only admins may change price_stars after creation (DB trigger guard_episode_price_lock enforces this too)
    if (actorRole === 'admin') {
      updatePayload.price_stars = priceStars;
    }

    const activeCols = getActiveEpisodeColumns();
    let { data, error } = await supabase
      .from('episodes')
      .update(updatePayload)
      .eq('id', id)
      .select(activeCols)
      .maybeSingle();
    if (error && isMissingDurationCol(error)) {
      ({ data, error } = await supabase
        .from('episodes')
        .update(stripDurationCols(updatePayload))
        .eq('id', id)
        .select(activeCols)
        .maybeSingle());
    }
    if (error) throw new Error(error.message);
    if (!data) {
      throw new Error(
        'Could not update this episode — it was either removed or your account does not have permission to edit it.'
      );
    }
    savedRow = data as unknown as DbRow;
  } else {
    // Verify the parent story exists in public.stories before inserting to avoid raw FK errors
    const { data: parentStory, error: parentErr } = await supabase
      .from('stories')
      .select('id')
      .eq('id', storyId)
      .eq('is_deleted', false)
      .maybeSingle();

    if (parentErr) {
      throw new Error(parentErr.message);
    }
    if (!parentStory) {
      throw new Error(
        'The selected story does not exist in Supabase yet. Please create and save a new story first, then add episodes to it.'
      );
    }

    const insertPayload: Record<string, unknown> = {
      id,
      story_id: storyId,
      creator_owner_uid: safeOwnerUid,
      episode_number: Math.max(1, Math.floor(form.episodeNumber || 1)),
      title,
      title_hi: titleHi,
      description,
      description_hi: descriptionHi,
      duration_sec: durationSec,
      ...(audioDurationSec !== null ? { audio_duration_sec: audioDurationSec } : {}),
      ...(videoDurationSec !== null ? { video_duration_sec: videoDurationSec } : {}),
      price_stars: priceStars,
      media_ref: mediaRef,
      audio_ref: form.audioRef ?? null,
      video_media_ref: form.videoMediaRef ?? null,
      choice_point: form.choicePoint ?? null,
      is_ending: Boolean(form.isEnding),
      is_deleted: false,
      published_at: nowIso,
      created_at: nowIso,
      updated_at: nowIso,
    };

    const activeCols = getActiveEpisodeColumns();
    let { data, error } = await supabase
      .from('episodes')
      .insert(insertPayload)
      .select(activeCols)
      .maybeSingle();
    if (error && isMissingDurationCol(error)) {
      ({ data, error } = await supabase
        .from('episodes')
        .insert(stripDurationCols(insertPayload))
        .select(activeCols)
        .maybeSingle());
    }
    if (error) throw new Error(error.message);
    if (!data) {
      throw new Error(
        'Episode could not be saved. Verify your account has Creator or Admin role and owns the parent story.'
      );
    }
    savedRow = data as unknown as DbRow;
  }

  // Keep parent story episode count and format flags in sync
  const storyPatch: Record<string, unknown> = {
    episode_count: Math.max(0, totalEpisodesAfter),
    is_interactive: storyHasAnyChoice,
    updated_at: nowIso,
  };
  if (storyHasAnyVideo) {
    storyPatch.format = form.audioRef ? 'hybrid' : 'video';
  }
  await supabase.from('stories').update(storyPatch).eq('id', form.storyId);

  const savedEpisode = mapEpisodeRow(savedRow);
  invalidatePlaybackUrlCache(savedEpisode.id);
  invalidateCatalogCaches(savedEpisode.storyId);
  return savedEpisode;
}

export async function persistReorderedEpisodesToFirestore(
  reordered: Episode[]
): Promise<void> {
  requireConfigured();
  const nowIso = new Date().toISOString();
  await Promise.all(
    reordered.map(async (ep, idx) => {
      const { error } = await supabase
        .from('episodes')
        .update({
          episode_number: ep.episodeNumber || idx + 1,
          updated_at: nowIso,
        })
        .eq('id', ep.id);
      if (error) throw new Error(error.message);
    })
  );
}

export async function deleteCreatorEpisodeFromFirestore(
  storyId: string,
  episodeId: string,
  remainingEpisodes: Episode[],
  actorUid?: string
): Promise<void> {
  requireConfigured();

  // Preferred path: SECURITY DEFINER RPC marks is_deleted=true, soft_delete_tag='_dot',
  // renumbers active episodes, and writes an Admin notification into audit_logs.
  // Backblaze B2 file is NEVER renamed or deleted automatically.
  const rpcRes = await supabase.rpc('creator_soft_delete_episode', {
    p_episode_id: episodeId,
  });

  if (!rpcRes.error) {
    invalidatePlaybackUrlCache(episodeId);
    invalidateCatalogCaches(storyId);
    return;
  }

  // Fallback if SQL migration hasn't been applied yet: perform soft-delete directly
  // so the episode disappears from both listeners and Creator Studio.
  const nowIso = new Date().toISOString();
  const { error } = await supabase
    .from('episodes')
    .update({
      is_deleted: true,
      soft_delete_tag: SOFT_DELETE_TAG,
      deleted_at: nowIso,
      ...(actorUid && UUID_REGEX.test(actorUid) ? { deleted_by_uid: actorUid } : {}),
      updated_at: nowIso,
    })
    .eq('id', episodeId);
  if (error) {
    throw new Error(error.message);
  }

  const renumbered = remainingEpisodes.map((ep, idx) => ({
    ...ep,
    episodeNumber: idx + 1,
  }));
  if (renumbered.length > 0) {
    await persistReorderedEpisodesToFirestore(renumbered);
  }
  await supabase
    .from('stories')
    .update({
      episode_count: renumbered.length,
      updated_at: nowIso,
    })
    .eq('id', storyId);
  invalidatePlaybackUrlCache(episodeId);
  invalidateCatalogCaches(storyId);
}
