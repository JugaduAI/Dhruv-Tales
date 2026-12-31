import type { Story } from '../../types';
import { CACHE_TTLS, publicAppCache } from './appCache';

// Register individual promises synchronously so overlapping batches and
// single-story reads can share one network call without caching private data.
export async function batchStories(
  ids: string[], load: (chunk: string[]) => Promise<Story[]>,
  forceRefresh = false, cache = publicAppCache
): Promise<Story[]> {
  const missing: string[] = [];
  const jobs = new Map<string, Promise<Story | null>>();
  const reads = [...new Set(ids)].map(id => cache.getOrLoad<Story|null>(
    'catalog:story:' + id, CACHE_TTLS.STORY_META_MS, () => {
      missing.push(id);
      return Promise.resolve().then(() => jobs.get(id) ?? null);
    }, { forceRefresh, shouldCache: story => !!story && !story.isDeleted && story.visibility === 'published' }
  ));
  for (let i=0; i<missing.length; i+=25) {
    const chunk = missing.slice(i,i+25);
    const byId = Promise.resolve().then(() => load(chunk))
      .then(rows => new Map(rows.filter(row => !row.isDeleted && row.visibility === 'published').map(row => [row.id,row])));
    for (const id of chunk) jobs.set(id, byId.then(rows => rows.get(id) ?? null));
  }
  return (await Promise.all(reads)).filter((row): row is Story => !!row && !row.isDeleted && row.visibility === 'published');
}
