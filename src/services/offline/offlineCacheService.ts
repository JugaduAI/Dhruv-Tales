import type { Episode, Story } from '../../types';

export const OFFLINE_CACHE_NAME = 'dhruv-tales-offline-episodes-v1';
const OFFLINE_MANIFEST_KEY = 'dhruv_tales_offline_manifest_v1';
export const OFFLINE_CACHE_UPDATED_EVENT = 'dhruv-tales:offline-cache-updated';

export interface OfflineEpisodeRecord {
  episodeId: string;
  storyId: string;
  storyTitle: string;
  storyTitleHi: string;
  episodeNumber: number;
  title: string;
  titleHi: string;
  durationSec: number;
  coverUrl?: string;
  cachedUrl?: string | null;
  mediaCached: boolean;
  sizeBytes: number | null;
  savedAt: number;
}

export function loadOfflineEpisodes(): OfflineEpisodeRecord[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(OFFLINE_MANIFEST_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is OfflineEpisodeRecord => Boolean(item && typeof item.episodeId === 'string'))
      .sort((a, b) => b.savedAt - a.savedAt);
  } catch {
    return [];
  }
}

function saveOfflineManifest(records: OfflineEpisodeRecord[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(OFFLINE_MANIFEST_KEY, JSON.stringify(records));
    window.dispatchEvent(new CustomEvent(OFFLINE_CACHE_UPDATED_EVENT, { detail: records }));
  } catch {
    // Ignore storage quota errors
  }
}

export function isEpisodeSavedOffline(episodeId: string): boolean {
  return loadOfflineEpisodes().some((r) => r.episodeId === episodeId);
}

/**
 * Provider-agnostic offline saver using the browser Cache API.
 * Never depends on Google Drive — caches any CORS-accessible HTTP/HTTPS/blob media URL
 * alongside episode metadata so the Downloads tab works across future storage providers.
 */
export async function saveEpisodeForOffline(
  story: Story,
  episode: Episode,
  resolvedMediaUrl?: string | null
): Promise<OfflineEpisodeRecord> {
  let mediaCached = false;
  let sizeBytes: number | null = null;
  const cachedUrl = resolvedMediaUrl && /^https?:\/\//i.test(resolvedMediaUrl) ? resolvedMediaUrl : null;

  if (cachedUrl && typeof window !== 'undefined' && 'caches' in window) {
    try {
      const cache = await window.caches.open(OFFLINE_CACHE_NAME);
      const response = await fetch(cachedUrl, { credentials: 'omit' });
      if (response.ok) {
        const clone = response.clone();
        const blob = await clone.blob();
        sizeBytes = blob.size;
        await cache.put(cachedUrl, response);
        mediaCached = true;
      }
    } catch {
      // Still keep the metadata saved cleanly if media host forbids CORS caching
      mediaCached = false;
    }
  }

  const record: OfflineEpisodeRecord = {
    episodeId: episode.id,
    storyId: story.id,
    storyTitle: story.title,
    storyTitleHi: story.titleHi,
    episodeNumber: episode.episodeNumber,
    title: episode.title,
    titleHi: episode.titleHi,
    durationSec: episode.durationSec,
    coverUrl: story.coverUrl,
    cachedUrl,
    mediaCached,
    sizeBytes,
    savedAt: Date.now(),
  };

  const existing = loadOfflineEpisodes().filter((r) => r.episodeId !== episode.id);
  saveOfflineManifest([record, ...existing]);
  return record;
}

export async function removeEpisodeFromOffline(episodeId: string): Promise<void> {
  const existing = loadOfflineEpisodes();
  const target = existing.find((r) => r.episodeId === episodeId);
  if (target?.cachedUrl && typeof window !== 'undefined' && 'caches' in window) {
    try {
      const cache = await window.caches.open(OFFLINE_CACHE_NAME);
      await cache.delete(target.cachedUrl);
    } catch {
      // Ignore cache delete errors
    }
  }
  saveOfflineManifest(existing.filter((r) => r.episodeId !== episodeId));
}
