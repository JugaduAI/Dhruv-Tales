import type { Creator, Episode, MediaRef, Story, StoryTrailerRecord } from '../types';

export type ShortsSlideStatus = 'active' | 'locked' | 'preview';

export interface ShortsSlideDescriptor {
  index: number;
  episode: Episode;
  status: ShortsSlideStatus;
  isCurrentEpisode: boolean;
  isUnlocked: boolean;
}

/** Prefix used to store per-episode Likes & Saves cleanly inside public.bookmarks without colliding with story-level IDs. */
export const EPISODE_BOOKMARK_PREFIX = 'ep:';

/** Default inactivity duration (12 seconds — within the 10-15s cinematic idle window) before playback overlays fade out. */
export const IDLE_FADE_DELAY_MS = 12_000;

/**
 * Generates an episode-scoped bookmark target ID so liking or saving Episode 1
 * only affects Episode 1 and never auto-likes/saves Episode 2, 3, etc.
 */
export function getEpisodeBookmarkTargetId(episodeId: string): string {
  const clean = (episodeId || '').trim();
  if (!clean) return '';
  return clean.startsWith(EPISODE_BOOKMARK_PREFIX)
    ? clean
    : `${EPISODE_BOOKMARK_PREFIX}${clean}`;
}

/** Returns true if a bookmark targetId refers to an individual episode rather than a whole story. */
export function isEpisodeBookmarkTarget(targetId: string): boolean {
  return typeof targetId === 'string' && targetId.startsWith(EPISODE_BOOKMARK_PREFIX) && targetId.length > EPISODE_BOOKMARK_PREFIX.length;
}

/** Extracts the raw episode ID from an episode-scoped bookmark targetId, or null if it is a story-level bookmark. */
export function extractEpisodeIdFromBookmarkTarget(targetId: string): string | null {
  if (!isEpisodeBookmarkTarget(targetId)) return null;
  return targetId.slice(EPISODE_BOOKMARK_PREFIX.length);
}

export interface PlayerIdleStateInput {
  isExpanded: boolean;
  isPlaying: boolean;
  isIdle: boolean;
  hasOverlayOpen: boolean;
  isScrubbing: boolean;
  accessAllowed: boolean;
}

/**
 * Determines whether all Shorts player UI controls/overlays should fade out for distraction-free viewing.
 * Never hides while paused, locked, scrubbing, or when Details / Episodes / Choice sheets are open.
 */
export function shouldHidePlayerControls(input: PlayerIdleStateInput): boolean {
  return (
    input.isExpanded &&
    input.isPlaying &&
    input.isIdle &&
    input.accessAllowed &&
    !input.hasOverlayOpen &&
    !input.isScrubbing
  );
}

/**
 * Determines whether subtle ambient cinematic particle overlays should fade in during idle playback.
 */
export function shouldShowIdleParticles(input: PlayerIdleStateInput): boolean {
  return shouldHidePlayerControls(input);
}

export interface VerticalCylinderRollTransform {
  rotateXDeg: number;
  translateZ: number;
  scale: number;
  opacity: number;
}

/**
 * Computes a smooth, unbroken 3D vertical cylindrical roll transform for a Shorts slide
 * based on its normalized scroll distance `offset` from the viewport center (-1 .. +1).
 * At rest (offset === 0), the card sits completely flat at full scale & opacity.
 */
export function computeVerticalCylinderRollTransform(
  offset: number
): VerticalCylinderRollTransform {
  const clamped = Math.max(-1.15, Math.min(1.15, Number.isFinite(offset) ? offset : 0));
  const absO = Math.abs(clamped);
  if (absO < 0.01) {
    return { rotateXDeg: 0, translateZ: 0, scale: 1, opacity: 1 };
  }
  const rotateXDeg = -(clamped * 22) || 0;
  const arcRad = Math.min(Math.PI * 0.42, absO * Math.PI * 0.36);
  const translateZ = -((1 - Math.cos(arcRad)) * 88) || 0;
  const scale = Math.max(0.88, 1 - absO * 0.1);
  const opacity = Math.max(0.45, 1 - absO * 0.42);
  return { rotateXDeg, translateZ, scale, opacity };
}

/**
 * Resolves the highest-priority playable MediaRef for a Story's Trailer / Preview:
 * 1. Dedicated Creator Studio video trailer
 * 2. Dedicated Creator Studio audio trailer
 * 3. Story-level trailerMediaRef (if present from DB)
 * 4. Episode 1 video mediaRef
 * 5. Episode 1 audio/mediaRef
 */
export function resolveStoryTrailerMediaRef(
  story: Pick<Story, 'id' | 'trailerMediaRef'>,
  episodes: Episode[],
  savedTrailer?: StoryTrailerRecord | null
): { mediaRef: MediaRef | null; episode?: Episode; source: 'trailer' | 'episode' | 'none' } {
  if (savedTrailer?.videoRef?.id?.trim()) {
    return { mediaRef: savedTrailer.videoRef, source: 'trailer' };
  }
  if (savedTrailer?.audioRef?.id?.trim()) {
    return { mediaRef: savedTrailer.audioRef, source: 'trailer' };
  }
  if (story.trailerMediaRef?.id?.trim()) {
    return { mediaRef: story.trailerMediaRef, source: 'trailer' };
  }

  const storyEps = episodes
    .filter((ep) => ep.storyId === story.id)
    .sort((a, b) => a.episodeNumber - b.episodeNumber);
  const firstEp = storyEps[0];

  if (firstEp?.videoMediaRef?.id?.trim()) {
    return { mediaRef: firstEp.videoMediaRef, episode: firstEp, source: 'episode' };
  }
  if (firstEp?.mediaRef?.id?.trim()) {
    return { mediaRef: firstEp.mediaRef, episode: firstEp, source: 'episode' };
  }
  return { mediaRef: null, episode: firstEp, source: 'none' };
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
