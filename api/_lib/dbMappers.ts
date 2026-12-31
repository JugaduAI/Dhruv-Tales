import type {
  ActiveDeviceSession,
  AuditActionType,
  AuditLogEntry,
  Category,
  CoinPackage,
  CoinTransaction,
  CoinTransactionType,
  ContentLanguage,
  CoverTheme,
  Creator,
  DailyUnlockEntry,
  DeviceInfo,
  EconomySettings,
  Episode,
  EpisodeUnlockRecord,
  ListeningHistoryEntry,
  MediaRef,
  SessionEventType,
  SessionLogEntry,
  SiteSettings,
  Story,
  StoryFormat,
  StoryVisibility,
  UserProfile,
  UserRole,
} from '../../src/types/index.js';
import {
  isLegacyDriveUrl,
  isUnavailableMediaProvider,
} from '../../src/utils/mediaAvailability.js';

export type DbRow = Record<string, unknown>;

export function isValidId(value: string): boolean {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 160 &&
    !/[\\/\s]/.test(value)
  );
}

export function isValidUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

export function toMillis(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : fallback;
  }
  return fallback;
}

export function toIsoString(value: unknown, fallback?: string): string {
  if (typeof value === 'string' && value.trim()) return value;
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(value).toISOString();
  }
  return fallback ?? new Date().toISOString();
}

export function normalizeRole(raw: unknown): UserRole {
  const cleaned = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (cleaned === 'admin') return 'admin';
  if (cleaned === 'creator') return 'creator';
  return 'listener';
}

export function deriveInitials(name: string): string {
  const cleaned = (name || '').trim();
  if (!cleaned) return 'DT';
  const parts = cleaned.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  }
  return cleaned.slice(0, 2).toUpperCase();
}

export function sanitizeDeviceInfo(raw: unknown): DeviceInfo {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const label =
    typeof r.label === 'string' && r.label.trim()
      ? r.label.trim().slice(0, 120)
      : 'Unknown device';
  const platform =
    typeof r.platform === 'string' && r.platform.trim()
      ? r.platform.trim().slice(0, 60)
      : undefined;
  const userAgent =
    typeof r.userAgent === 'string' && r.userAgent.trim()
      ? r.userAgent.trim().slice(0, 240)
      : undefined;
  const deviceId =
    typeof r.deviceId === 'string' && r.deviceId.trim()
      ? r.deviceId.trim().slice(0, 128)
      : undefined;
  const presence =
    r.presence === 'inactive' ? 'inactive' : r.presence === 'active' ? 'active' : undefined;
  const lastInteractionAt =
    typeof r.lastInteractionAt === 'number' && Number.isFinite(r.lastInteractionAt) && r.lastInteractionAt > 0
      ? r.lastInteractionAt
      : undefined;
  return {
    label,
    ...(platform ? { platform } : {}),
    ...(userAgent ? { userAgent } : {}),
    ...(deviceId ? { deviceId } : {}),
    ...(presence ? { presence } : {}),
    ...(lastInteractionAt ? { lastInteractionAt } : {}),
  };
}

export function mapSessionRowToActiveDevice(row: DbRow | null | undefined): ActiveDeviceSession | null {
  if (!row || typeof row.session_id !== 'string' || !row.session_id.trim()) return null;
  if (row.session_id.startsWith('revoked_')) return null;
  const updatedMs = toMillis(row.updated_at, Date.now());
  const deviceInfo = sanitizeDeviceInfo(row.device_info);
  return {
    deviceId: deviceInfo.deviceId || row.session_id,
    sessionId: row.session_id,
    deviceInfo,
    presence: deviceInfo.presence ?? 'active',
    lastInteractionAt: deviceInfo.lastInteractionAt ?? updatedMs,
    registeredAt: updatedMs,
    lastSeen: updatedMs,
  };
}

export function mapProfileRow(row: DbRow, sessionRow?: DbRow | null): UserProfile {
  const role = normalizeRole(row.role);
  const displayName =
    typeof row.display_name === 'string' && row.display_name.trim()
      ? row.display_name.trim()
      : 'Listener';
  return {
    uid: String(row.id ?? ''),
    email: typeof row.email === 'string' ? row.email : '',
    phoneNumber: typeof row.phone_number === 'string' ? row.phone_number : undefined,
    displayName,
    userCode: typeof row.user_code === 'string' && row.user_code.trim() ? row.user_code.trim() : undefined,
    bio: typeof row.bio === 'string' ? row.bio : '',
    preferredLanguage:
      typeof row.preferred_language === 'string' && row.preferred_language.trim()
        ? row.preferred_language.trim()
        : 'en',
    preferredFormat: row.preferred_format === 'video' ? 'video' : 'audio',
    role,
    admin: role === 'admin',
    isDisabled: Boolean(row.is_disabled),
    warningCount:
      typeof row.warning_count === 'number' && Number.isFinite(row.warning_count)
        ? Math.max(0, Math.floor(row.warning_count))
        : 0,
    banned: Boolean(row.banned),
    bannedAt: row.banned_at ? toMillis(row.banned_at, 0) || null : null,
    banReason: typeof row.ban_reason === 'string' ? row.ban_reason : null,
    activeDevice: sessionRow ? mapSessionRowToActiveDevice(sessionRow) : null,
    lastSeen: row.last_seen ? toMillis(row.last_seen, 0) || null : null,
    avatarInitials:
      typeof row.avatar_initials === 'string' && row.avatar_initials.trim()
        ? row.avatar_initials.trim().slice(0, 4)
        : deriveInitials(displayName),
    avatarUrl: typeof row.avatar_url === 'string' ? row.avatar_url : null,
    createdAt: row.created_at ? toMillis(row.created_at, 0) : undefined,
    updatedAt: row.updated_at ? toMillis(row.updated_at, 0) : undefined,
  };
}

export function mapCategoryRow(row: DbRow): Category {
  return {
    id: String(row.id ?? ''),
    slug: String(row.slug ?? row.id ?? ''),
    nameEn: String(row.name_en ?? ''),
    nameHi: String(row.name_hi ?? row.name_en ?? ''),
    descriptionEn: typeof row.description_en === 'string' ? row.description_en : '',
    descriptionHi: typeof row.description_hi === 'string' ? row.description_hi : '',
    accentHex: typeof row.accent_hex === 'string' ? row.accent_hex : '#E5A93C',
    sortOrder: typeof row.sort_order === 'number' ? row.sort_order : 0,
    isActive: row.is_active !== false,
  };
}

export function mapCreatorRow(row: DbRow): Creator {
  const language: ContentLanguage =
    row.language === 'en' || row.language === 'hi' || row.language === 'bilingual'
      ? row.language
      : 'bilingual';
  return {
    id: String(row.id ?? ''),
    ownerUid: typeof row.owner_uid === 'string' ? row.owner_uid : '',
    name: String(row.name ?? ''),
    handle: String(row.handle ?? ''),
    folderSlug:
      typeof row.folder_slug === 'string' && row.folder_slug.trim()
        ? row.folder_slug.trim()
        : undefined,
    bioEn: typeof row.bio_en === 'string' ? row.bio_en : '',
    bioHi: typeof row.bio_hi === 'string' ? row.bio_hi : '',
    language,
    followersCount: typeof row.followers_count === 'number' ? row.followers_count : 0,
    storiesCount: typeof row.stories_count === 'number' ? row.stories_count : 0,
    verified: Boolean(row.verified),
    accentPalette: typeof row.accent_palette === 'string' ? row.accent_palette : '#E5A93C',
  };
}

export function mapStoryRow(row: DbRow): Story {
  const visibility: StoryVisibility =
    row.visibility === 'published' || row.visibility === 'archived' ? row.visibility : 'draft';
  const format: StoryFormat =
    row.format === 'video' || row.format === 'hybrid' ? row.format : 'audio';
  const language: ContentLanguage =
    row.language === 'en' || row.language === 'hi' || row.language === 'bilingual'
      ? row.language
      : 'bilingual';
  const priceOverrideCoins =
    typeof row.price_override_coins === 'number' && Number.isFinite(row.price_override_coins)
      ? Math.max(0, Math.floor(row.price_override_coins))
      : null;

  return {
    id: String(row.id ?? ''),
    folderId:
      typeof row.folder_id === 'string' && row.folder_id.trim()
        ? row.folder_id.trim()
        : undefined,
    slug: String(row.slug ?? row.id ?? ''),
    title: String(row.title ?? ''),
    titleHi: String(row.title_hi ?? row.title ?? ''),
    synopsis: typeof row.synopsis === 'string' ? row.synopsis : '',
    synopsisHi: typeof row.synopsis_hi === 'string' ? row.synopsis_hi : '',
    genreId: typeof row.genre_id === 'string' ? row.genre_id : 'mythology',
    language,
    creatorId: typeof row.creator_id === 'string' ? row.creator_id : '',
    creatorOwnerUid: typeof row.creator_owner_uid === 'string' ? row.creator_owner_uid : '',
    creatorName: typeof row.creator_name === 'string' ? row.creator_name : '',
    coverUrl: typeof row.cover_url === 'string' && row.cover_url ? row.cover_url : undefined,
    backdropUrl:
      typeof row.backdrop_url === 'string' && row.backdrop_url ? row.backdrop_url : undefined,
    coverTheme: (typeof row.cover_theme === 'string' ? row.cover_theme : 'mythology-gold') as CoverTheme,
    rating: Number(row.rating ?? 4.5) || 4.5,
    totalPlays: typeof row.total_plays === 'number' ? row.total_plays : 0,
    episodeCount: typeof row.episode_count === 'number' ? row.episode_count : 0,
    isTrending: Boolean(row.is_trending),
    isEditorsPick: Boolean(row.is_editors_pick),
    isPopular: Boolean(row.is_popular),
    isFeatured: Boolean(row.is_featured),
    visibility,
    format,
    isInteractive: Boolean(row.is_interactive),
    priceOverrideCoins,
    isDeleted: Boolean(row.is_deleted),
    deletedAt: row.deleted_at ? toMillis(row.deleted_at, 0) || null : null,
    deletedByUid: typeof row.deleted_by_uid === 'string' ? row.deleted_by_uid : null,
    publishedAt: toIsoString(row.published_at),
    createdAt: row.created_at ? toIsoString(row.created_at) : undefined,
    updatedAt: row.updated_at ? toIsoString(row.updated_at) : undefined,
  };
}

function parseMediaRef(raw: unknown): MediaRef | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === 'string' ? r.id.trim() : '';
  const type = r.type === 'video' ? 'video' : 'audio';
  if (!id) return undefined;
  if (
    isUnavailableMediaProvider(r.provider) ||
    r.provider === 'youtube' ||
    r.provider === 'gcs' ||
    isLegacyDriveUrl(id)
  ) {
    return { provider: 'unavailable', id, type };
  }
  const provider = r.provider === 's3' ? 's3' : 'demo';
  return { provider, id, type };
}

export function mapEpisodeRow(row: DbRow): Episode {
  const mediaRef = parseMediaRef(row.media_ref) ?? {
    provider: 'demo',
    id: String(row.id ?? 'demo'),
    type: 'audio',
  };
  const audioRef = parseMediaRef(row.audio_ref);
  const videoMediaRef = parseMediaRef(row.video_media_ref);
  const rawPrice =
    typeof row.price_stars === 'number' && Number.isFinite(row.price_stars)
      ? Math.max(0, Math.floor(row.price_stars))
      : 0;

  return {
    id: String(row.id ?? ''),
    storyId: String(row.story_id ?? ''),
    creatorOwnerUid: typeof row.creator_owner_uid === 'string' ? row.creator_owner_uid : '',
    episodeNumber: typeof row.episode_number === 'number' ? row.episode_number : 1,
    title: String(row.title ?? ''),
    titleHi: String(row.title_hi ?? row.title ?? ''),
    description: typeof row.description === 'string' ? row.description : '',
    descriptionHi: typeof row.description_hi === 'string' ? row.description_hi : '',
    durationSec: typeof row.duration_sec === 'number' ? row.duration_sec : 180,
    ...(typeof row.audio_duration_sec === 'number' && row.audio_duration_sec > 0
      ? { audioDurationSec: row.audio_duration_sec }
      : {}),
    ...(typeof row.video_duration_sec === 'number' && row.video_duration_sec > 0
      ? { videoDurationSec: row.video_duration_sec }
      : {}),
    ...(row.audio_duration_state === 'verified' ||
    row.audio_duration_state === 'unknown' ||
    row.audio_duration_state === 'legacy'
      ? { audioDurationState: row.audio_duration_state }
      : {}),
    ...(row.video_duration_state === 'verified' ||
    row.video_duration_state === 'unknown' ||
    row.video_duration_state === 'legacy'
      ? { videoDurationState: row.video_duration_state }
      : {}),
    priceCoins: rawPrice,
    mediaRef,
    ...(audioRef ? { audioRef } : {}),
    ...(videoMediaRef ? { videoMediaRef } : {}),
    ...(row.choice_point && typeof row.choice_point === 'object'
      ? { choicePoint: row.choice_point as Episode['choicePoint'] }
      : {}),
    isEnding: Boolean(row.is_ending),
    isDeleted: Boolean(row.is_deleted),
    softDeleteTag:
      typeof row.soft_delete_tag === 'string' && row.soft_delete_tag.trim()
        ? row.soft_delete_tag.trim()
        : null,
    deletedAt: row.deleted_at ? toMillis(row.deleted_at, 0) || null : null,
    deletedByUid: typeof row.deleted_by_uid === 'string' ? row.deleted_by_uid : null,
    publishedAt: toIsoString(row.published_at),
    createdAt: row.created_at ? toIsoString(row.created_at) : undefined,
  };
}

export function mapWalletRow(uid: string, row: DbRow | null | undefined) {
  return {
    uid,
    balance:
      typeof row?.stars === 'number' && Number.isFinite(row.stars)
        ? Math.max(0, Math.floor(row.stars))
        : 0,
    lifetimePurchased:
      typeof row?.lifetime_purchased === 'number' && Number.isFinite(row.lifetime_purchased)
        ? Math.max(0, Math.floor(row.lifetime_purchased))
        : 0,
    lifetimeSpent:
      typeof row?.lifetime_spent === 'number' && Number.isFinite(row.lifetime_spent)
        ? Math.max(0, Math.floor(row.lifetime_spent))
        : 0,
    updatedAt: toMillis(row?.updated_at, Date.now()),
  };
}

export function mapTransactionRow(row: DbRow): CoinTransaction {
  const type = (
    row.type === 'purchase' ||
    row.type === 'spend' ||
    row.type === 'admin_adjust' ||
    row.type === 'bonus' ||
    row.type === 'refund'
      ? row.type
      : 'admin_adjust'
  ) as CoinTransactionType;

  return {
    id: String(row.id ?? ''),
    uid: String(row.user_id ?? ''),
    ...(typeof row.razorpay_order_id === 'string' ? { orderId: row.razorpay_order_id } : {}),
    type,
    amount: typeof row.stars === 'number' ? Math.trunc(row.stars) : 0,
    balanceAfter:
      typeof row.balance_after === 'number' ? Math.max(0, Math.trunc(row.balance_after)) : 0,
    episodeId: typeof row.episode_id === 'string' ? row.episode_id : null,
    storyId: typeof row.story_id === 'string' ? row.story_id : null,
    creatorId: typeof row.creator_id === 'string' ? row.creator_id : null,
    createdAt: toMillis(row.created_at, Date.now()),
    note: typeof row.note === 'string' ? row.note : '',
  };
}

export function mapUnlockRow(row: DbRow): EpisodeUnlockRecord {
  const rawEpisodeId = row.episode_id ?? row.episodeId ?? '';
  const rawStoryId = row.story_id ?? row.storyId ?? '';
  const rawUid = row.user_id ?? row.uid ?? '';
  return {
    id: String(row.id ?? '').trim(),
    uid: String(rawUid).trim(),
    episodeId: String(rawEpisodeId).trim(),
    storyId: String(rawStoryId).trim(),
    creatorId: typeof row.creator_id === 'string' ? row.creator_id : typeof row.creatorId === 'string' ? row.creatorId : '',
    pricePaidCoins:
      typeof row.price_paid_stars === 'number'
        ? Math.max(0, Math.floor(row.price_paid_stars))
        : typeof row.pricePaidCoins === 'number'
          ? Math.max(0, Math.floor(row.pricePaidCoins))
          : 0,
    transactionId:
      typeof row.transaction_id === 'string'
        ? row.transaction_id
        : typeof row.transactionId === 'string'
          ? row.transactionId
          : '',
    unlockedAt: toMillis(row.unlocked_at ?? row.unlockedAt, Date.now()),
  };
}

export function mapDailyUnlockRow(row: DbRow): DailyUnlockEntry {
  return {
    id: String(row.id ?? ''),
    userId: String(row.user_id ?? ''),
    storyId: String(row.story_id ?? ''),
    episodeId: String(row.episode_id ?? ''),
    unlockDate: String(row.unlock_date ?? ''),
    createdAt: toMillis(row.created_at, Date.now()),
  };
}

export function mapCoinPackageRow(row: DbRow): CoinPackage {
  return {
    id: String(row.id ?? ''),
    name: String(row.name ?? 'Star Pack'),
    nameHi: typeof row.name_hi === 'string' ? row.name_hi : undefined,
    coins: typeof row.coins === 'number' ? Math.max(0, Math.floor(row.coins)) : 0,
    bonusCoins:
      typeof row.bonus_coins === 'number' ? Math.max(0, Math.floor(row.bonus_coins)) : 0,
    priceInr: Number(row.price_inr ?? 0) || 0,
    active: row.active !== false,
    sortOrder: typeof row.sort_order === 'number' ? row.sort_order : 0,
    createdAt: row.created_at ? toMillis(row.created_at, 0) : undefined,
    updatedAt: row.updated_at ? toMillis(row.updated_at, 0) : undefined,
  };
}

export function mapEconomySettingsRow(row: DbRow | null | undefined): EconomySettings {
  return {
    id: 'economy',
    dailyFreeEnabled: row?.daily_free_enabled !== false,
    dailyFreeLimit:
      typeof row?.daily_free_limit === 'number' && Number.isFinite(row.daily_free_limit)
        ? Math.max(0, Math.min(20, Math.floor(row.daily_free_limit)))
        : 1,
    updatedAt: row?.updated_at ? toMillis(row.updated_at, 0) : undefined,
    updatedByUid: typeof row?.updated_by_uid === 'string' ? row.updated_by_uid : undefined,
  };
}

export function mapListeningHistoryRow(row: DbRow): ListeningHistoryEntry {
  return {
    id: String(row.id ?? ''),
    userId: String(row.user_id ?? ''),
    storyId: String(row.story_id ?? ''),
    storyOwnerUid: typeof row.story_owner_uid === 'string' ? row.story_owner_uid : undefined,
    episodeId: String(row.episode_id ?? ''),
    episodeNumber: typeof row.episode_number === 'number' ? row.episode_number : 1,
    positionSec: typeof row.position_sec === 'number' ? row.position_sec : 0,
    durationSec: typeof row.duration_sec === 'number' ? row.duration_sec : 1,
    completed: Boolean(row.completed),
    updatedAt: toMillis(row.updated_at, Date.now()),
  };
}

export function mapSessionLogRow(row: DbRow): SessionLogEntry {
  return {
    id: String(row.id ?? ''),
    uid: String(row.user_id ?? ''),
    deviceId: typeof row.device_id === 'string' ? row.device_id : null,
    deviceInfo: row.device_info ? sanitizeDeviceInfo(row.device_info) : null,
    eventType: (typeof row.event_type === 'string'
      ? row.event_type
      : 'login_registered') as SessionEventType,
    warningCountAfter:
      typeof row.warning_count_after === 'number' ? row.warning_count_after : 0,
    bannedAfter: Boolean(row.banned_after),
    note: typeof row.note === 'string' ? row.note : '',
    createdAt: toMillis(row.created_at, Date.now()),
  };
}

export function mapAuditLogRow(row: DbRow): AuditLogEntry {
  return {
    id: String(row.id ?? ''),
    actorUid: typeof row.admin_id === 'string' ? row.admin_id : '',
    actorEmail: typeof row.admin_email === 'string' ? row.admin_email : '',
    action: String(row.action ?? 'story_update') as AuditActionType,
    targetCollection: String(row.target ?? ''),
    targetId: String(row.target_id ?? ''),
    summary: String(row.summary ?? ''),
    createdAt: toMillis(row.created_at, Date.now()),
  };
}

export function mapSiteSettingsRow(row: DbRow): Partial<SiteSettings> {
  return {
    id: 'main',
    branding: (row.branding && typeof row.branding === 'object'
      ? row.branding
      : undefined) as SiteSettings['branding'],
    footer: (row.footer && typeof row.footer === 'object'
      ? row.footer
      : undefined) as SiteSettings['footer'],
    heroBanners: Array.isArray(row.hero_banners)
      ? (row.hero_banners as SiteSettings['heroBanners'])
      : undefined,
    homepageSections: Array.isArray(row.homepage_sections)
      ? (row.homepage_sections as SiteSettings['homepageSections'])
      : undefined,
    languages: Array.isArray(row.languages)
      ? (row.languages as SiteSettings['languages'])
      : undefined,
    defaultLanguage:
      typeof row.default_language === 'string' ? row.default_language : undefined,
    legalPages: (row.legal_pages && typeof row.legal_pages === 'object'
      ? row.legal_pages
      : undefined) as SiteSettings['legalPages'],
    updatedAt: row.updated_at ? toMillis(row.updated_at, 0) : undefined,
    updatedByUid: typeof row.updated_by_uid === 'string' ? row.updated_by_uid : undefined,
  };
}

export function resolveS3RefForFormat(
  episode: Episode,
  format: 'audio' | 'video'
): { ref: MediaRef | null; resolvedFormat: 'audio' | 'video' } {
  if (format === 'video') {
    if (episode.videoMediaRef?.provider === 's3' && episode.videoMediaRef.id) {
      return { ref: episode.videoMediaRef, resolvedFormat: 'video' };
    }
    if (episode.mediaRef?.provider === 's3' && episode.mediaRef.type === 'video' && episode.mediaRef.id) {
      return { ref: episode.mediaRef, resolvedFormat: 'video' };
    }
    if (episode.audioRef?.provider === 's3' && episode.audioRef.id) {
      return { ref: episode.audioRef, resolvedFormat: 'audio' };
    }
    if (episode.mediaRef?.provider === 's3' && episode.mediaRef.id) {
      return {
        ref: episode.mediaRef,
        resolvedFormat: episode.mediaRef.type === 'video' ? 'video' : 'audio',
      };
    }
    return { ref: null, resolvedFormat: 'video' };
  }

  if (episode.audioRef?.provider === 's3' && episode.audioRef.id) {
    return { ref: episode.audioRef, resolvedFormat: 'audio' };
  }
  if (episode.mediaRef?.provider === 's3' && episode.mediaRef.type === 'audio' && episode.mediaRef.id) {
    return { ref: episode.mediaRef, resolvedFormat: 'audio' };
  }
  if (episode.videoMediaRef?.provider === 's3' && episode.videoMediaRef.id) {
    return { ref: episode.videoMediaRef, resolvedFormat: 'video' };
  }
  if (episode.mediaRef?.provider === 's3' && episode.mediaRef.id) {
    return {
      ref: episode.mediaRef,
      resolvedFormat: episode.mediaRef.type === 'video' ? 'video' : 'audio',
    };
  }
  return { ref: null, resolvedFormat: 'audio' };
}

export function getDefaultMimeTypeForFormat(format: 'audio' | 'video'): string {
  return format === 'video' ? 'video/mp4' : 'audio/mpeg';
}
