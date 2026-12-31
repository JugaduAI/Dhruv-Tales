import { containsDiagnostic } from './publicDiagnostics.js';
/**
 * Zero-Node-built-in Admin CMS validation, sanitization, ID generation,
 * and role-tier permission helpers shared between Cloudflare Workers
 * (`api/_lib/universalEdgeHandler.ts`) and Node/Vercel (`api/_handlers/admin-cms.ts`).
 */
import type {
  ContentLanguage,
  CoverTheme,
  StoryFormat,
  StoryVisibility,
} from '../../src/types/index.js';
import type { ResettableCollection } from './freshLaunchPure.js';
import type { ServerPlatformRoleTier } from './sessionPresenceCore.js';
import { sanitizeSafeUrl } from './siteSettingsPure.js';

export const CMS_UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const RESET_TABLE_MAP: Partial<Record<ResettableCollection, string>> = {
  auditLogs: 'audit_logs',
  stories: 'stories',
  episodes: 'episodes',
  creators: 'creators',
  interactiveChoices: 'story_choices',
  wallets: 'wallets',
  coinTransactions: 'transactions',
  episodeUnlocks: 'unlocks',
  listeningHistory: 'listening_history',
  bookmarks: 'bookmarks',
  dailyUnlocks: 'daily_unlocks',
  userChoices: 'story_choices',
  creatorRequests: 'creator_requests',
  sessions: 'sessions',
};

export const CHIEF_ONLY_CMS_ACTIONS = new Set([
  'story_hard_delete',
  'episode_hard_delete',
  'audit_logs_clear',
  'fresh_launch_reset',
]);

export function canActorRunCmsAction(
  action: string,
  actorTier: ServerPlatformRoleTier
): boolean {
  if (actorTier !== 'chief' && actorTier !== 'co_chief' && actorTier !== 'incharge') {
    return false;
  }
  if (CHIEF_ONLY_CMS_ACTIONS.has(action)) {
    return actorTier === 'chief';
  }
  return true;
}

export function slugifyCmsId(input: string): string {
  return (
    input
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'item'
  );
}

export function isValidCmsRecordId(id: string): boolean {
  return (
    typeof id === 'string' &&
    id.length >= 1 &&
    id.length <= 160 &&
    !id.includes('/') &&
    !id.includes('..')
  );
}

export function randomHex(byteCount = 2): string {
  const bytes = new Uint8Array(Math.max(1, Math.min(16, byteCount)));
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

export function sanitizeStoryPayload(
  payload: Record<string, unknown>,
  opts: { isEdit: boolean; actorUid: string; nowIso: string }
):
  | { ok: true; id: string; title: string; visibility: StoryVisibility; row: Record<string, unknown> }
  | { ok: false; code: string; error: string } {
  const title = String(payload.title ?? '').trim().slice(0, 140);
  const titleHi = (String(payload.titleHi ?? '').trim() || title).slice(0, 140);
  const synopsis = String(payload.synopsis ?? '').trim().slice(0, 1200);
  const synopsisHi = (String(payload.synopsisHi ?? '').trim() || synopsis).slice(0, 1200);
  if (!title || !synopsis) {
    return { ok: false, code: 'invalid_story', error: 'Title and synopsis are required.' };
  }

  const id = opts.isEdit
    ? String(payload.id ?? '').trim()
    : `story-${slugifyCmsId(title)}-${randomHex(2)}`;
  if (!isValidCmsRecordId(id)) {
    return { ok: false, code: 'invalid_id', error: 'Invalid story ID.' };
  }

  const genreId = String(payload.genreId ?? 'mythology').trim().slice(0, 64);
  const creatorId = String(payload.creatorId ?? 'creator-admin').trim().slice(0, 64);
  const creatorName = String(payload.creatorName ?? 'Dhruv Tales Studio').trim().slice(0, 100);
  const rawOwner = String(payload.creatorOwnerUid ?? opts.actorUid).trim();
  const creatorOwnerUid = CMS_UUID_REGEX.test(rawOwner) ? rawOwner : opts.actorUid;
  const language = (['en', 'hi', 'bilingual'].includes(String(payload.language))
    ? payload.language
    : 'bilingual') as ContentLanguage;
  const visibility = (['published', 'draft', 'archived'].includes(String(payload.visibility))
    ? payload.visibility
    : 'published') as StoryVisibility;
  const format = (['audio', 'video', 'hybrid'].includes(String(payload.format))
    ? payload.format
    : 'audio') as StoryFormat;
  const coverTheme = String(payload.coverTheme ?? 'mythology-gold').slice(0, 40) as CoverTheme;
  const coverUrl = sanitizeSafeUrl(payload.coverUrl) || null;
  const backdropUrl = sanitizeSafeUrl(payload.backdropUrl) || null;
  const priceOverrideCoins =
    payload.priceOverrideCoins === null ||
    payload.priceOverrideCoins === '' ||
    payload.priceOverrideCoins === undefined
      ? null
      : Math.max(0, Math.min(100_000, Math.floor(Number(payload.priceOverrideCoins) || 0)));

  if (opts.isEdit) {
    return {
      ok: true,
      id,
      title,
      visibility,
      row: {
        title,
        title_hi: titleHi,
        synopsis,
        synopsis_hi: synopsisHi,
        genre_id: genreId,
        language,
        creator_id: creatorId,
        creator_name: creatorName,
        cover_theme: coverTheme,
        cover_url: coverUrl,
        backdrop_url: backdropUrl,
        visibility,
        format,
        is_interactive: Boolean(payload.isInteractive),
        is_trending: Boolean(payload.isTrending),
        is_editors_pick: Boolean(payload.isEditorsPick),
        is_popular: Boolean(payload.isPopular),
        is_featured: Boolean(payload.isFeatured),
        price_override_coins: priceOverrideCoins,
        updated_at: opts.nowIso,
      },
    };
  }

  return {
    ok: true,
    id,
    title,
    visibility,
    row: {
      id,
      slug: slugifyCmsId(title),
      title,
      title_hi: titleHi,
      synopsis,
      synopsis_hi: synopsisHi,
      genre_id: genreId,
      language,
      creator_id: creatorId,
      creator_owner_uid: creatorOwnerUid,
      creator_name: creatorName,
      cover_url: coverUrl,
      backdrop_url: backdropUrl,
      cover_theme: coverTheme,
      rating: 0,
      total_plays: 0,
      episode_count: 0,
      is_trending: Boolean(payload.isTrending),
      is_editors_pick: Boolean(payload.isEditorsPick),
      is_popular: Boolean(payload.isPopular),
      is_featured: Boolean(payload.isFeatured),
      visibility,
      format,
      is_interactive: Boolean(payload.isInteractive),
      price_override_coins: priceOverrideCoins,
      is_deleted: false,
      deleted_at: null,
      deleted_by_uid: null,
      published_at: opts.nowIso,
      created_at: opts.nowIso,
      updated_at: opts.nowIso,
    },
  };
}

export type StrictRevisionParseResult =
  | { present: false; valid: true; value: null }
  | { present: true; valid: true; value: number }
  | { present: true; valid: false; code: 'invalid_expected_revision'; error: string };

/**
 * Strictly validates an expected media revision precondition.
 * - Omitted / undefined / null -> { present: false, valid: true, value: null }
 * - Integer >= 0 (including 0) -> { present: true, valid: true, value }
 * - Negative, float, NaN, Infinity, string, boolean, object -> invalid (never silently bypassed!)
 */
export function parseStrictNonNegativeRevision(raw: unknown, label = 'Expected media revision'): StrictRevisionParseResult {
  if (raw === undefined || raw === null) {
    return { present: false, valid: true, value: null };
  }
  if (typeof raw !== 'number' || !Number.isInteger(raw) || !Number.isSafeInteger(raw) || raw < 0) {
    return {
      present: true,
      valid: false,
      code: 'invalid_expected_revision',
      error: `${label} must be a non-negative integer.`,
    };
  }
  return { present: true, valid: true, value: raw };
}

export interface EpisodeOptionalFieldUpdates {
  updateChoicePoint: boolean;
  choicePoint: Record<string, unknown> | null;
  updateIsEnding: boolean;
  isEnding: boolean;
  updateTitleHi: boolean;
  updateDescription: boolean;
  updateDescriptionHi: boolean;
  updateDurationSec: boolean;
  updatePriceStars: boolean;
  updateEpisodeNumber: boolean;
  updateAudioSlot: boolean;
  updateVideoSlot: boolean;
}

/**
 * Resolves explicit PATCH-style update intent for optional episode fields.
 * Omitted properties ALWAYS preserve their current database value on edit.
 * Clearing `choicePoint` requires intentional `updateChoicePoint: true` or `clearChoicePoint: true`
 * (an accidental `choicePoint: null` without explicit intent NEVER wipes interactive choices).
 */
export function resolveEpisodeOptionalFieldUpdates(
  payload: Record<string, unknown>,
  isEdit: boolean
): EpisodeOptionalFieldUpdates {
  const has = (k: string) => Object.prototype.hasOwnProperty.call(payload, k);
  const rawCp = payload.choicePoint;
  const isValidCpObj = Boolean(rawCp && typeof rawCp === 'object' && !Array.isArray(rawCp));

  let updateChoicePoint: boolean;
  let choicePoint: Record<string, unknown> | null;
  if (!isEdit) {
    updateChoicePoint = isValidCpObj;
    choicePoint = isValidCpObj ? (rawCp as Record<string, unknown>) : null;
  } else if (typeof payload.updateChoicePoint === 'boolean') {
    updateChoicePoint = payload.updateChoicePoint;
    choicePoint = updateChoicePoint && isValidCpObj ? (rawCp as Record<string, unknown>) : null;
  } else if (payload.clearChoicePoint === true) {
    updateChoicePoint = true;
    choicePoint = null;
  } else if (has('choicePoint') && isValidCpObj) {
    updateChoicePoint = true;
    choicePoint = rawCp as Record<string, unknown>;
  } else {
    updateChoicePoint = false;
    choicePoint = null;
  }

  let updateIsEnding: boolean;
  let isEnding: boolean;
  if (!isEdit) {
    updateIsEnding = true;
    isEnding = Boolean(payload.isEnding);
  } else if (typeof payload.updateIsEnding === 'boolean') {
    updateIsEnding = payload.updateIsEnding;
    isEnding = Boolean(payload.isEnding);
  } else if (has('isEnding') && typeof payload.isEnding === 'boolean') {
    updateIsEnding = true;
    isEnding = payload.isEnding;
  } else {
    updateIsEnding = false;
    isEnding = false;
  }

  const updateTitleHi = !isEdit
    ? true
    : typeof payload.updateTitleHi === 'boolean'
      ? payload.updateTitleHi
      : has('titleHi') && payload.titleHi !== undefined;
  const updateDescription = !isEdit
    ? true
    : typeof payload.updateDescription === 'boolean'
      ? payload.updateDescription
      : has('description') && payload.description !== undefined;
  const updateDescriptionHi = !isEdit
    ? true
    : typeof payload.updateDescriptionHi === 'boolean'
      ? payload.updateDescriptionHi
      : has('descriptionHi') && payload.descriptionHi !== undefined;
  const updateDurationSec = !isEdit
    ? true
    : typeof payload.updateDurationSec === 'boolean'
      ? payload.updateDurationSec
      : has('durationSec') && payload.durationSec !== undefined;
  const updatePriceStars = !isEdit
    ? true
    : typeof payload.updatePriceStars === 'boolean'
      ? payload.updatePriceStars
      : (has('priceCoins') && payload.priceCoins !== undefined) ||
        (has('priceStars') && payload.priceStars !== undefined);
  const updateEpisodeNumber = !isEdit
    ? true
    : typeof payload.updateEpisodeNumber === 'boolean'
      ? payload.updateEpisodeNumber
      : has('episodeNumber') && payload.episodeNumber !== undefined;

  const updateAudioSlot = !isEdit
    ? typeof payload.updateAudioSlot === 'boolean'
      ? payload.updateAudioSlot
      : true
    : payload.updateAudioSlot === true;
  const updateVideoSlot = !isEdit
    ? typeof payload.updateVideoSlot === 'boolean'
      ? payload.updateVideoSlot
      : true
    : payload.updateVideoSlot === true;

  return {
    updateChoicePoint,
    choicePoint,
    updateIsEnding,
    isEnding,
    updateTitleHi,
    updateDescription,
    updateDescriptionHi,
    updateDurationSec,
    updatePriceStars,
    updateEpisodeNumber,
    updateAudioSlot,
    updateVideoSlot,
  };
}

export function sanitizeEpisodePayload(
  payload: Record<string, unknown>,
  opts: { isEdit: boolean; actorUid: string; storyOwnerUid?: string | null; nowIso: string }
):
  | {
      ok: true;
      id: string;
      storyId: string;
      episodeNumber: number;
      title: string;
      priceStars: number;
      fieldUpdates: EpisodeOptionalFieldUpdates;
      row: Record<string, unknown>;
    }
  | { ok: false; code: string; error: string } {
  const storyId = String(payload.storyId ?? '').trim();
  const title = String(payload.title ?? '').trim().slice(0, 160);
  const titleHi = (String(payload.titleHi ?? '').trim() || title).slice(0, 160);
  if (!isValidCmsRecordId(storyId) || !title) {
    return { ok: false, code: 'invalid_episode', error: 'storyId and title are required.' };
  }
  const id = opts.isEdit
    ? String(payload.id ?? '').trim()
    : `ep-${storyId.slice(0, 24)}-${randomHex(3)}`;
  if (!isValidCmsRecordId(id)) {
    return { ok: false, code: 'invalid_id', error: 'Invalid episode ID.' };
  }

  const fieldUpdates = resolveEpisodeOptionalFieldUpdates(payload, opts.isEdit);
  const episodeNumber = Math.max(1, Math.min(500, Math.floor(Number(payload.episodeNumber) || 1)));
  const durationSec = Math.max(10, Math.min(86400, Math.floor(Number(payload.durationSec) || 180)));
  const priceStars = Math.max(
    0,
    Math.min(100_000, Math.floor(Number(payload.priceCoins ?? payload.priceStars) || 0))
  );
  const description = String(payload.description ?? '').trim().slice(0, 600);
  const descriptionHi = (String(payload.descriptionHi ?? '').trim() || description).slice(0, 600);
  const provider = payload.provider === 's3' ? 's3' : 'demo';
  const mediaId = String(payload.mediaId ?? id).trim().slice(0, 320) || id;
  const mediaType = payload.mediaType === 'video' ? 'video' : 'audio';
  const videoObjectPath =
    typeof payload.videoObjectPath === 'string' ? payload.videoObjectPath.trim().slice(0, 320) : '';

  const mediaRef = { provider, id: mediaId, type: mediaType };
  const videoMediaRef = videoObjectPath
    ? { provider: 's3', id: videoObjectPath, type: 'video' }
    : mediaType === 'video'
      ? mediaRef
      : null;

  const rawAudioDur = Number(payload.audioDurationSec);
  const rawVideoDur = Number(payload.videoDurationSec);
  const audioDurationSec =
    Number.isFinite(rawAudioDur) && rawAudioDur > 0
      ? Math.max(1, Math.min(86400, Math.round(rawAudioDur)))
      : fieldUpdates.updateAudioSlot && mediaType === 'audio' && provider === 's3'
        ? durationSec
        : null;
  const videoDurationSec =
    Number.isFinite(rawVideoDur) && rawVideoDur > 0
      ? Math.max(1, Math.min(86400, Math.round(rawVideoDur)))
      : fieldUpdates.updateVideoSlot && videoMediaRef && mediaType === 'video' && provider === 's3'
        ? durationSec
        : null;

  if (opts.isEdit) {
    return {
      ok: true,
      id,
      storyId,
      episodeNumber,
      title,
      priceStars,
      fieldUpdates,
      row: {
        title,
        ...(fieldUpdates.updateEpisodeNumber ? { episode_number: episodeNumber } : {}),
        ...(fieldUpdates.updateTitleHi ? { title_hi: titleHi } : {}),
        ...(fieldUpdates.updateDescription ? { description } : {}),
        ...(fieldUpdates.updateDescriptionHi ? { description_hi: descriptionHi } : {}),
        ...(fieldUpdates.updateDurationSec ? { duration_sec: durationSec } : {}),
        ...(fieldUpdates.updateAudioSlot && audioDurationSec !== null
          ? { audio_duration_sec: audioDurationSec }
          : {}),
        ...(fieldUpdates.updateVideoSlot && videoDurationSec !== null
          ? { video_duration_sec: videoDurationSec }
          : {}),
        ...(fieldUpdates.updatePriceStars ? { price_stars: priceStars } : {}),
        ...(fieldUpdates.updateAudioSlot && mediaType === 'audio'
          ? { audio_ref: mediaRef, media_ref: mediaRef }
          : {}),
        ...(fieldUpdates.updateVideoSlot ? { video_media_ref: videoMediaRef } : {}),
        ...(fieldUpdates.updateChoicePoint ? { choice_point: fieldUpdates.choicePoint } : {}),
        ...(fieldUpdates.updateIsEnding ? { is_ending: fieldUpdates.isEnding } : {}),
      },
    };
  }

  const ownerCandidate =
    typeof opts.storyOwnerUid === 'string' && opts.storyOwnerUid.trim()
      ? opts.storyOwnerUid.trim()
      : opts.actorUid;
  const creatorOwnerUid = CMS_UUID_REGEX.test(ownerCandidate) ? ownerCandidate : opts.actorUid;

  return {
    ok: true,
    id,
    storyId,
    episodeNumber,
    title,
    priceStars,
    fieldUpdates,
    row: {
      id,
      story_id: storyId,
      creator_owner_uid: creatorOwnerUid,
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
      audio_ref: mediaType === 'audio' ? mediaRef : null,
      video_media_ref: videoMediaRef,
      is_deleted: false,
      deleted_at: null,
      deleted_by_uid: null,
      published_at: opts.nowIso,
      created_at: opts.nowIso,
    },
  };
}

export function sanitizeCreatorPayload(
  payload: Record<string, unknown>,
  opts: { isEdit: boolean; actorUid: string }
):
  | { ok: true; id: string; name: string; handle: string; row: Record<string, unknown> }
  | { ok: false; code: string; error: string } {
  const name = String(payload.name ?? '').trim().slice(0, 100);
  const rawHandle = String(payload.handle ?? '').trim();
  const handle = (
    rawHandle.startsWith('@') ? rawHandle : `@${rawHandle || slugifyCmsId(name)}`
  ).slice(0, 60);
  if (!name) {
    return { ok: false, code: 'invalid_creator', error: 'Creator name is required.' };
  }
  const id = opts.isEdit
    ? String(payload.id ?? '').trim()
    : `creator-${slugifyCmsId(name)}-${randomHex(2)}`;
  if (!isValidCmsRecordId(id)) {
    return { ok: false, code: 'invalid_id', error: 'Invalid creator ID.' };
  }
  const language = (['en', 'hi', 'bilingual'].includes(String(payload.language))
    ? payload.language
    : 'bilingual') as ContentLanguage;
  const bioEn = String(payload.bioEn ?? '').trim().slice(0, 400);
  const bioHi = (String(payload.bioHi ?? '').trim() || bioEn).slice(0, 400);
  const rawOwner = String(payload.ownerUid ?? opts.actorUid).trim();
  const ownerUid = CMS_UUID_REGEX.test(rawOwner) ? rawOwner : opts.actorUid;
  const accentPalette = String(payload.accentPalette ?? '#E5A93C').trim().slice(0, 40);

  if (opts.isEdit) {
    return {
      ok: true,
      id,
      name,
      handle,
      row: {
        name,
        handle,
        bio_en: bioEn,
        bio_hi: bioHi,
        language,
        verified: Boolean(payload.verified),
        accent_palette: accentPalette,
      },
    };
  }

  return {
    ok: true,
    id,
    name,
    handle,
    row: {
      id,
      owner_uid: ownerUid,
      name,
      handle,
      bio_en: bioEn,
      bio_hi: bioHi,
      language,
      followers_count: 0,
      stories_count: 0,
      verified: Boolean(payload.verified),
      accent_palette: accentPalette,
    },
  };
}

export function sanitizeUserProfileAdminUpdatePayload(
  payload: Record<string, unknown>,
  opts: { nowIso: string }
):
  | { ok: true; targetUid: string; displayName: string; row: Record<string, unknown> }
  | { ok: false; code: string; error: string } {
  const targetUid = String(payload.uid ?? '').trim();
  const displayName = String(payload.displayName ?? '').trim().slice(0, 80);
  const bio = String(payload.bio ?? '').trim().slice(0, 300);
  if (!CMS_UUID_REGEX.test(targetUid) || !displayName) {
    return {
      ok: false,
      code: 'invalid_user',
      error: 'Valid uid and displayName are required.',
    };
  }
  return {
    ok: true,
    targetUid,
    displayName,
    row: {
      display_name: displayName,
      bio,
      updated_at: opts.nowIso,
    },
  };
}

/**
 * Strips potentially sensitive database/SQL/PostgREST/token details before returning
 * an error message to the client.
 */
export function sanitizePublicErrorMessage(err: unknown, fallback: string): string {
  if (!err || !(err instanceof Error)) return fallback;
  const msg = err.message.trim();
  if (!msg) return fallback;
  const lower = msg.toLowerCase();
  if (containsDiagnostic(msg)) return fallback;
  if (
    lower.includes('sql') ||
    lower.includes('postgres') ||
    lower.includes('postgrest') ||
    lower.includes('pgrst') ||
    lower.includes('relation ') ||
    lower.includes('column ') ||
    lower.includes('constraint') ||
    lower.includes('service_role') ||
    lower.includes('secret') ||
    lower.includes('apikey') ||
    lower.includes('authorization') ||
    lower.includes('bearer ')
  ) {
    return fallback;
  }
  return msg.slice(0, 240);
}
