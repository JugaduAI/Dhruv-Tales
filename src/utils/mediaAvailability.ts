import type { Episode, MediaRef } from '../types/index.js';

export const MEDIA_UNAVAILABLE_MESSAGE =
  'Media unavailable. Please check back later or re-upload this file in Creator Studio.';

export const MEDIA_UNAVAILABLE_SHORT = 'Media unavailable';

const LEGACY_DRIVE_HOST_REGEX =
  /(^|\.)((drive|docs)\.google\.com|drive\.usercontent\.google\.com|googleusercontent\.com)$/i;

/**
 * Returns true if a URL string points to a deprecated Google Drive host.
 * Runtime-agnostic (zero network calls, safe in Cloudflare Workers & browser).
 */
export function isLegacyDriveUrl(rawValue: string | null | undefined): boolean {
  if (typeof rawValue !== 'string') return false;
  const trimmed = rawValue.trim();
  if (!trimmed) return false;
  if (/^drive:/i.test(trimmed)) return true;

  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    if (LEGACY_DRIVE_HOST_REGEX.test(host)) return true;
    if (host === 'www.googleapis.com' && parsed.pathname.toLowerCase().startsWith('/drive/')) {
      return true;
    }
    if (host === 'googleapis.com' && parsed.pathname.toLowerCase().startsWith('/drive/')) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Returns true if a raw provider string from the database represents removed/unavailable storage.
 */
export function isUnavailableMediaProvider(rawProvider: unknown): boolean {
  if (typeof rawProvider !== 'string') return false;
  const normalized = rawProvider.trim().toLowerCase();
  return normalized === 'drive' || normalized === 'unavailable';
}

/**
 * Returns true if a MediaRef cannot be streamed because it is missing or points to removed legacy storage.
 */
export function isMediaRefUnavailable(ref: MediaRef | null | undefined): boolean {
  if (!ref) return true;
  if (isUnavailableMediaProvider(ref.provider)) return true;
  if (typeof ref.id !== 'string' || !ref.id.trim()) return true;
  return isLegacyDriveUrl(ref.id);
}

/**
 * Returns true if an episode has NO playable audio or video reference remaining.
 * Keeps purchases, unlocks, and history untouched while preventing broken player requests.
 */
export function isEpisodeMediaUnavailable(
  episode: Pick<Episode, 'mediaRef' | 'audioRef' | 'videoMediaRef'> | null | undefined
): boolean {
  if (!episode) return true;
  const refs = [episode.audioRef, episode.videoMediaRef, episode.mediaRef].filter(
    (r): r is MediaRef => Boolean(r)
  );
  if (refs.length === 0) return true;
  return refs.every((r) => isMediaRefUnavailable(r));
}

/**
 * Returns true if ANY attached slot on an episode (primary mediaRef, audioRef, or videoMediaRef)
 * is unavailable or points to removed legacy storage and should be replaced in Studio / Admin.
 */
export function hasAnyUnavailableEpisodeMedia(
  episode: Pick<Episode, 'mediaRef' | 'audioRef' | 'videoMediaRef'> | null | undefined
): boolean {
  if (!episode) return false;
  if (episode.mediaRef && isMediaRefUnavailable(episode.mediaRef)) return true;
  if (episode.audioRef && isMediaRefUnavailable(episode.audioRef)) return true;
  if (episode.videoMediaRef && isMediaRefUnavailable(episode.videoMediaRef)) return true;
  return false;
}

/**
 * Filters out legacy Google Drive thumbnail/backdrop URLs so <img> tags never trigger failed requests.
 */
export function sanitizeDisplayImageUrl(rawUrl: string | null | undefined): string | undefined {
  if (typeof rawUrl !== 'string') return undefined;
  const trimmed = rawUrl.trim();
  if (!trimmed) return undefined;
  if (isLegacyDriveUrl(trimmed)) return undefined;
  return trimmed;
}

/**
 * Validates that a relative object path uses a safe storage prefix with no traversal.
 */
export function isValidRelativeStoragePath(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes('..') || trimmed.includes('\\')) return false;
  return /^(audio|video|trailers|demos|thumbnails)\/[a-zA-Z0-9._-]+\/[a-zA-Z0-9._/-]+$/.test(
    trimmed
  );
}
