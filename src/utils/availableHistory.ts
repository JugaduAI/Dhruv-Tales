import type { Story, Episode } from '../types';
export function availableHistory<T extends {storyId: string; episodeId: string}>(
  history: readonly T[], stories: readonly Pick<Story,'id'|'visibility'|'isDeleted'>[],
  episodes: readonly Pick<Episode,'id'|'storyId'|'isDeleted'>[]
): T[] {
  const available = new Set(stories.filter(s => !s.isDeleted && s.visibility === 'published').map(s => s.id));
  const byId = new Map(episodes.filter(e => !e.isDeleted).map(e => [e.id, e.storyId]));
  return history.filter(h => available.has(h.storyId) && byId.get(h.episodeId) === h.storyId);
}
