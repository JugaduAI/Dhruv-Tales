import type { Creator, Episode } from '../types';

export type ShortsSlideStatus = 'active' | 'locked' | 'preview';

export interface ShortsSlideDescriptor {
  index: number;
  episode: Episode;
  status: ShortsSlideStatus;
  isCurrentEpisode: boolean;
  isUnlocked: boolean;
}

/**
 * Given a vertical snap-scroll container's scrollTop and slide height,
 * returns the clamped active slide index (0-based).
 */
export function resolveActiveSlideIndex(
  scrollTop: number,
  slideHeight: number,
  totalSlides: number
): number {
  if (totalSlides <= 0) return 0;
  if (!Number.isFinite(slideHeight) || slideHeight <= 0) return 0;
  if (!Number.isFinite(scrollTop) || scrollTop <= 0) return 0;

  const rawIndex = Math.round(scrollTop / slideHeight);
  return Math.max(0, Math.min(totalSlides - 1, rawIndex));
}

/**
 * Determines whether a vertical wheel or touch swipe gesture has crossed
 * the navigation threshold and returns the step direction (-1, 0, or 1).
 */
export function resolveVerticalStepDirection(
  deltaY: number,
  thresholdPx = 36
): -1 | 0 | 1 {
  if (!Number.isFinite(deltaY) || Math.abs(deltaY) < thresholdPx) {
    return 0;
  }
  return deltaY > 0 ? 1 : -1;
}

/**
 * Computes the next valid slide index for a step (-1 or +1) within [0, totalSlides - 1].
 */
export function resolveSteppedSlideIndex(
  currentIndex: number,
  direction: -1 | 0 | 1,
  totalSlides: number
): number {
  if (totalSlides <= 0) return 0;
  const clampedCurrent = Math.max(0, Math.min(totalSlides - 1, currentIndex));
  return Math.max(0, Math.min(totalSlides - 1, clampedCurrent + direction));
}

/**
 * Formats a Shorts-style @handle from an optional Creator record or fallback display name.
 */
export function formatCreatorHandle(
  creator: Pick<Creator, 'handle' | 'name'> | undefined,
  fallbackName: string
): string {
  const existingHandle = creator?.handle?.trim();
  if (existingHandle) {
    return existingHandle.startsWith('@') ? existingHandle : `@${existingHandle}`;
  }
  const source = (creator?.name || fallbackName || 'dhruvtales').trim();
  const slug = source
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 24);
  return `@${slug || 'dhruvtales'}`;
}

/**
 * Extracts 1-2 uppercase initials for the creator avatar badge when no photo URL is set.
 */
export function getCreatorInitials(name: string): string {
  const clean = (name || '').trim();
  if (!clean) return 'DT';
  const parts = clean.split(/\s+/).filter(Boolean);
  if (parts.length === 1) {
    return parts[0].slice(0, 2).toUpperCase();
  }
  return `${parts[0][0] ?? ''}${parts[1][0] ?? ''}`.toUpperCase() || 'DT';
}

/**
 * Resolves the display state for each slide inside the vertical Shorts/Reels feed.
 */
export function buildShortsSlideDescriptors(
  episodes: Episode[],
  focusedIndex: number,
  currentEpisodeId: string | null,
  isEpisodeUnlocked: (episode: Episode) => boolean
): ShortsSlideDescriptor[] {
  return episodes.map((episode, index) => {
    const isUnlocked = isEpisodeUnlocked(episode);
    const isCurrentEpisode = episode.id === currentEpisodeId;
    let status: ShortsSlideStatus = 'preview';
    if (!isUnlocked) {
      status = 'locked';
    } else if (index === focusedIndex && isCurrentEpisode) {
      status = 'active';
    }
    return {
      index,
      episode,
      status,
      isCurrentEpisode,
      isUnlocked,
    };
  });
}
