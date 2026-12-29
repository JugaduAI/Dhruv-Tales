import type { Category, Episode, Story } from '../../types';

export const HOMEPAGE_SECTION_LIMIT = 15;
export const DEFAULT_EPISODES_PAGE_SIZE = 25;
export const MAX_ON_DEMAND_BATCH_IDS = 50;

/**
 * Computes the 1-indexed episode page that contains a given episode number
 * (e.g., Episode 85 with pageSize 25 -> page 4).
 */
export function computeEpisodePageForNumber(
  episodeNumber: number,
  pageSize = DEFAULT_EPISODES_PAGE_SIZE
): number {
  const safeSize = Number.isFinite(pageSize) && pageSize > 0 ? Math.floor(pageSize) : DEFAULT_EPISODES_PAGE_SIZE;
  const safeNum = Number.isFinite(episodeNumber) && episodeNumber > 0 ? Math.floor(episodeNumber) : 1;
  return Math.floor((safeNum - 1) / safeSize) + 1;
}

/**
 * Merges stories by ID while preserving existing order and preferring newer records.
 */
export function mergeUniqueStories(existing: Story[], incoming: Story[]): Story[] {
  if (incoming.length === 0) return existing;
  const byId = new Map<string, Story>();
  for (const s of existing) {
    if (s && s.id) byId.set(s.id, s);
  }
  for (const s of incoming) {
    if (s && s.id) byId.set(s.id, s);
  }
  return Array.from(byId.values());
}

/**
 * Merges episodes by ID with deterministic ordering by (storyId, episodeNumber asc, id asc).
 */
export function mergeUniqueEpisodes(existing: Episode[], incoming: Episode[]): Episode[] {
  if (incoming.length === 0) return existing;
  const byId = new Map<string, Episode>();
  for (const ep of existing) {
    if (ep && ep.id) byId.set(ep.id, ep);
  }
  for (const ep of incoming) {
    if (ep && ep.id) byId.set(ep.id, ep);
  }
  return Array.from(byId.values()).sort((a, b) => {
    if (a.storyId !== b.storyId) return a.storyId.localeCompare(b.storyId);
    if (a.episodeNumber !== b.episodeNumber) return a.episodeNumber - b.episodeNumber;
    return a.id.localeCompare(b.id);
  });
}

export interface AdjacentEpisodeInput {
  currentEpisode: Episode | null;
  loadedStoryEpisodes: Episode[];
  totalEpisodesCount: number;
  direction: 'next' | 'previous';
}

export interface AdjacentEpisodeTarget {
  /** Present when the adjacent episode is already in memory. */
  episode: Episode | null;
  /** Non-null when the adjacent episode must be fetched on demand by episode_number. */
  fetchNumber: number | null;
  /** True when another episode exists in the requested direction (even across page boundaries). */
  hasTarget: boolean;
}

/**
 * Resolves the next or previous episode across arbitrary pagination windows
 * (including direct Episode 85 resume and catalogs exceeding 5,000 episodes).
 */
export function resolveAdjacentEpisodeTarget(
  input: AdjacentEpisodeInput
): AdjacentEpisodeTarget {
  const { currentEpisode, loadedStoryEpisodes, totalEpisodesCount, direction } = input;
  if (!currentEpisode) {
    return { episode: null, fetchNumber: null, hasTarget: false };
  }

  const sameStory = loadedStoryEpisodes
    .filter((e) => e.storyId === currentEpisode.storyId && !e.isDeleted)
    .sort((a, b) => a.episodeNumber - b.episodeNumber || a.id.localeCompare(b.id));

  const maxKnownCount = Math.max(
    Number.isFinite(totalEpisodesCount) ? Math.floor(totalEpisodesCount) : 0,
    currentEpisode.episodeNumber,
    sameStory.length > 0 ? sameStory[sameStory.length - 1].episodeNumber : 0
  );

  if (direction === 'previous') {
    if (currentEpisode.episodeNumber <= 1) {
      return { episode: null, fetchNumber: null, hasTarget: false };
    }
    const targetNum = currentEpisode.episodeNumber - 1;
    const exactMatch = sameStory.find((e) => e.episodeNumber === targetNum) ?? null;
    if (exactMatch) {
      return { episode: exactMatch, fetchNumber: null, hasTarget: true };
    }
    // Check immediately preceding loaded episode only if contiguous; otherwise fetch exact targetNum
    return { episode: null, fetchNumber: targetNum, hasTarget: true };
  }

  // direction === 'next'
  if (currentEpisode.isEnding) {
    return { episode: null, fetchNumber: null, hasTarget: false };
  }

  const targetNum = currentEpisode.episodeNumber + 1;
  const exactMatch = sameStory.find((e) => e.episodeNumber === targetNum) ?? null;
  if (exactMatch) {
    return { episode: exactMatch, fetchNumber: null, hasTarget: true };
  }

  // Non-contiguous branch/custom numbering fallback if another episode immediately follows in memory
  const currentIdx = sameStory.findIndex((e) => e.id === currentEpisode.id);
  if (maxKnownCount >= targetNum) {
    return { episode: null, fetchNumber: targetNum, hasTarget: true };
  }

  if (currentIdx >= 0 && currentIdx < sameStory.length - 1) {
    return { episode: sameStory[currentIdx + 1], fetchNumber: null, hasTarget: true };
  }

  return { episode: null, fetchNumber: null, hasTarget: false };
}

/**
 * Returns deduplicated, bounded IDs that are referenced by user activity / reels
 * but not yet present in memory.
 */
export function collectMissingReferenceIds(
  candidateIds: Array<string | null | undefined>,
  loadedIds: Set<string>,
  maxIds = MAX_ON_DEMAND_BATCH_IDS
): string[] {
  const missing: string[] = [];
  const seen = new Set<string>();
  const cap = Number.isFinite(maxIds) && maxIds > 0 ? Math.floor(maxIds) : MAX_ON_DEMAND_BATCH_IDS;

  for (const raw of candidateIds) {
    const clean = typeof raw === 'string' ? raw.trim() : '';
    if (!clean || seen.has(clean) || loadedIds.has(clean)) continue;
    seen.add(clean);
    missing.push(clean);
    if (missing.length >= cap) break;
  }

  return missing;
}

/**
 * Resolves the story count for each genre card, preferring exact server counts
 * when available and falling back to loaded stories.
 */
export function resolveGenreCountMap(
  categories: Category[],
  loadedStories: Story[],
  serverCounts?: Record<string, number>
): Record<string, number> {
  const result: Record<string, number> = {};
  for (const cat of categories) {
    const serverCount = serverCounts?.[cat.id];
    if (typeof serverCount === 'number' && Number.isFinite(serverCount) && serverCount >= 0) {
      result[cat.id] = Math.floor(serverCount);
    } else {
      result[cat.id] = loadedStories.filter((s) => s.genreId === cat.id).length;
    }
  }
  return result;
}
