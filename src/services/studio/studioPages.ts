import { getPrivateCache } from '../cache/appCache';
import type { Episode } from '../../types';

export const PAGE_SIZE = 50;
export function pageBounds(page: number) {
  if (!Number.isSafeInteger(page) || page < 0 || page > 1_000_000) throw new Error('Invalid page');
  const start = page * PAGE_SIZE;
  return [start, start + PAGE_SIZE] as const; // one extra row for hasNext
}

export function titleFilter(input: string, episodes = false) {
  const term = input.normalize('NFC').replace(/[^\p{L}\p{M}\p{N} .'-]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 100);
  if (!term) return '';
  const number = episodes && /^[1-9]\d{0,3}$/.test(term) ? ',episode_number.eq.' + term : '';
  return 'title.ilike.%' + term + '%,title_hi.ilike.%' + term + '%' + number;
}

export function nextNumber(rows: Pick<Episode, 'episodeNumber'>[]) {
  return rows.reduce((n, row) => Math.max(n, row.episodeNumber + 1), 1);
}

export async function editSet(load: (page: number) => Promise<{items: Episode[]; more: boolean}>) {
  const rows: Episode[] = [];
  const seen = new Set<string>();
  for (let page = 0; ; page++) {
    const {items, more} = await load(page);
    for (const item of items) {
      if (seen.has(item.id)) throw new Error('Episode list changed. Refresh and retry.');
      seen.add(item.id);
      rows.push(item);
    }
    if (!more) return rows;
    if (!items.length) throw new Error('Incomplete episode list');
  }
}

type Counts = { plays: number; completions: number; incomplete: number; completionRatePct: number; avgProgressPct: number | null };
export type Analytics = Omit<Counts,'plays'|'completions'> & {
  totalTrackedPlays: number; totalCompletions: number; uniqueListeners: number; totalEpisodes: number;
  maxPlays: number; page: number; storyId: string; ownerUid: string | null;
  episodes: (Counts & {episodeId: string; episodeNumber: number; title: string; titleHi: string})[];
};
const count = (x: number) => Number.isSafeInteger(x) && x >= 0;
function metrics(x: Counts) {
  return count(x.plays) && count(x.completions) && count(x.incomplete) &&
    x.incomplete + x.completions === x.plays && count(x.completionRatePct) && x.completionRatePct <= 100 &&
    (x.avgProgressPct === null || (count(x.avgProgressPct) && x.avgProgressPct <= 100));
}
export function parseAnalytics(raw: unknown, id: string, owner: string, page: number): Analytics {
  const a = raw as Analytics;
  if (!a || a.storyId !== id || a.page !== page || a.ownerUid !== (owner || null) ||
      !count(a.totalEpisodes) || !count(a.uniqueListeners) || a.uniqueListeners > a.totalTrackedPlays ||
      !count(a.maxPlays) || !metrics({...a, plays:a.totalTrackedPlays, completions:a.totalCompletions}) ||
      !Array.isArray(a.episodes) || a.episodes.length !== Math.min(PAGE_SIZE, Math.max(0,a.totalEpisodes-page*PAGE_SIZE)) ||
      !a.episodes.every(e => e && typeof e.episodeId === 'string' && typeof e.title === 'string' &&
        typeof e.titleHi === 'string' && count(e.episodeNumber) && metrics(e) && e.plays <= a.maxPlays)) {
    throw new Error('Analytics unavailable');
  }
  return a;
}
export function studioRead<T>(uid: string, parts: unknown[], loader: () => Promise<T>) {
  return getPrivateCache(uid).getOrLoad('studio:v5:' + JSON.stringify(parts), 30000, loader);
}
export function invalidateStudio(uid: string) {
  getPrivateCache(uid).invalidatePrefix('studio:v5:');
}
