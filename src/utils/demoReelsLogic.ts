import type {
  Episode,
  EpisodeDemoReelRecord,
  MediaRef,
  Story,
  StoryTrailerRecord,
} from '../types';

export interface DemoReelItem {
  id: string;
  scope: 'story' | 'episode';
  story: Story;
  episode?: Episode;
  title?: string;
  mediaRef: MediaRef;
  mediaKind: 'video' | 'audio';
  durationSec?: number;
  updatedAt: string;
}

export interface BuildUploadedDemoReelsInput {
  stories: Story[];
  episodes: Episode[];
  storyTrailers: Record<string, StoryTrailerRecord>;
  episodeReels: Record<string, EpisodeDemoReelRecord>;
  /** When provided, only returns uploaded demo/intro reels belonging to that story. */
  storyId?: string;
}

function hasValidMediaRef(ref: MediaRef | null | undefined): ref is MediaRef {
  return Boolean(ref && typeof ref.id === 'string' && ref.id.trim().length > 0);
}

function pickPreferredRef(
  videoRef?: MediaRef | null,
  audioRef?: MediaRef | null
): MediaRef | null {
  if (hasValidMediaRef(videoRef)) return videoRef;
  if (hasValidMediaRef(audioRef)) return audioRef;
  return null;
}

function toTimestamp(iso?: string): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * Pure selector that returns ONLY real creator-uploaded free demo/intro reels
 * (story-level trailers and episode-level demo/intro reels).
 * Never synthesizes fallback items for stories or episodes without an uploaded reel.
 */
export function buildUploadedDemoReels(input: BuildUploadedDemoReelsInput): DemoReelItem[] {
  const { stories, episodes, storyTrailers, episodeReels, storyId } = input;
  const storiesById = new Map<string, Story>();
  for (const story of stories) {
    if (storyId && story.id !== storyId) continue;
    storiesById.set(story.id, story);
  }

  if (storiesById.size === 0) return [];

  const episodesById = new Map<string, Episode>();
  for (const ep of episodes) {
    if (storiesById.has(ep.storyId)) {
      episodesById.set(ep.id, ep);
    }
  }

  const items: DemoReelItem[] = [];

  // 1. Story-level uploaded intro reels / trailers
  for (const story of storiesById.values()) {
    const saved = storyTrailers[story.id];
    const savedPreferred = saved ? pickPreferredRef(saved.videoRef, saved.audioRef) : null;
    const dbRef = hasValidMediaRef(story.trailerMediaRef) ? story.trailerMediaRef : null;
    const preferred = savedPreferred ?? dbRef;

    if (!preferred) continue;

    items.push({
      id: `story-reel:${story.id}`,
      scope: 'story',
      story,
      title: saved?.title?.trim() || undefined,
      mediaRef: preferred,
      mediaKind: preferred.type === 'video' ? 'video' : 'audio',
      durationSec: saved?.durationSec,
      updatedAt: saved?.updatedAt || story.updatedAt || story.publishedAt || '',
    });
  }

  // 2. Episode-level uploaded demo / intro reels
  for (const record of Object.values(episodeReels)) {
    if (!record || typeof record !== 'object') continue;
    const story = storiesById.get(record.storyId);
    if (!story) continue;
    const episode = episodesById.get(record.episodeId);
    if (!episode || episode.storyId !== story.id) continue;

    const preferred = pickPreferredRef(record.videoRef, record.audioRef);
    if (!preferred) continue;

    items.push({
      id: `episode-reel:${story.id}:${episode.id}`,
      scope: 'episode',
      story,
      episode,
      title: record.title?.trim() || undefined,
      mediaRef: preferred,
      mediaKind: preferred.type === 'video' ? 'video' : 'audio',
      durationSec: record.durationSec,
      updatedAt: record.updatedAt || episode.createdAt || episode.publishedAt || '',
    });
  }

  if (storyId) {
    // Scoped to a single story: Story Intro Reel first, then Episode Demo Reels in episode order
    items.sort((a, b) => {
      if (a.scope !== b.scope) return a.scope === 'story' ? -1 : 1;
      const aNum = a.episode?.episodeNumber ?? 0;
      const bNum = b.episode?.episodeNumber ?? 0;
      return aNum - bNum;
    });
    return items;
  }

  // Catalog-wide: newest uploaded reels appear first
  items.sort((a, b) => toTimestamp(b.updatedAt) - toTimestamp(a.updatedAt));
  return items;
}
