import { isSupabaseConfigured, supabase } from '../../lib/supabase';
import type { Category, Creator, Episode, SiteSettings, Story } from '../../types';
import {
  CACHE_TTLS,
  invalidateCatalogCaches,
  publicAppCache,
} from '../cache/appCache';
import {
  DEFAULT_EPISODES_PAGE_SIZE,
  HOMEPAGE_SECTION_LIMIT,
  mergeUniqueStories,
} from '../player/episodeWindow';
import { DEFAULT_CATEGORIES } from './defaultCategories';
import {
  mapCategoryRow,
  mapCreatorRow,
  mapEpisodeRow,
  mapStoryRow,
  type DbRow,
} from './mappers';

export { DEFAULT_EPISODES_PAGE_SIZE, HOMEPAGE_SECTION_LIMIT };

export interface CatalogBundle {
  categories: Category[];
  creators: Creator[];
  stories: Story[];
  episodes: Episode[];
  genreCounts?: Record<string, number>;
  source: 'supabase';
  isDemoFallback?: boolean;
  error?: string;
}

export interface HomepageQueryPlan {
  sectionLimit: number;
  pinnedStoryIds: string[];
  sections: Array<'popular' | 'recent' | 'rating' | 'featured'>;
}

export interface RawCatalogQueryResult {
  categories: { data: DbRow[] | null; error: { message?: string } | null };
  creators: { data: DbRow[] | null; error: { message?: string } | null };
  stories: { data: DbRow[] | null; error: { message?: string } | null };
  episodes: { data: DbRow[] | null; error: { message?: string } | null };
}

export interface PaginatedStoriesResult {
  stories: Story[];
  totalCount: number;
  page: number;
  pageSize: number;
  hasMore: boolean;
  error?: string;
}

export interface PaginatedEpisodesResult {
  episodes: Episode[];
  totalCount: number;
  page: number;
  pageSize: number;
  hasMore: boolean;
  error?: string;
}

export interface StoryQueryFilters {
  query?: string;
  genreId?: string;
  language?: string;
  creatorId?: string;
  sortBy?: 'popular' | 'rating' | 'recent';
  page?: number;
  pageSize?: number;
  includeNonPublished?: boolean;
}

// Explicit column projections — avoid broad select('*') over-fetching
export const CATEGORY_COLUMNS =
  'id,slug,name_en,name_hi,description_en,description_hi,accent_hex,sort_order,is_active';

export const CREATOR_COLUMNS =
  'id,owner_uid,name,handle,folder_slug,bio_en,bio_hi,language,followers_count,stories_count,verified,accent_palette';

export const STORY_COLUMNS =
  'id,folder_id,slug,title,title_hi,synopsis,synopsis_hi,genre_id,language,creator_id,creator_owner_uid,creator_name,cover_url,backdrop_url,cover_theme,rating,rating_count,total_plays,episode_count,is_trending,is_editors_pick,is_popular,is_featured,visibility,format,is_interactive,price_override_coins,is_deleted,deleted_at,deleted_by_uid,published_at,created_at,updated_at';

export const EPISODE_COLUMNS_LEGACY =
  'id,story_id,creator_owner_uid,episode_number,title,title_hi,description,description_hi,duration_sec,price_stars,is_paid,media_ref,audio_ref,video_media_ref,choice_point,is_ending,is_deleted,soft_delete_tag,deleted_at,deleted_by_uid,published_at,created_at,updated_at';

export const EPISODE_COLUMNS_PHASE36 =
  'id,story_id,creator_owner_uid,episode_number,title,title_hi,description,description_hi,duration_sec,audio_duration_sec,video_duration_sec,audio_media_revision,video_media_revision,price_stars,is_paid,media_ref,audio_ref,video_media_ref,choice_point,is_ending,is_deleted,soft_delete_tag,deleted_at,deleted_by_uid,published_at,created_at,updated_at';

export const EPISODE_COLUMNS =
  'id,story_id,creator_owner_uid,episode_number,title,title_hi,description,description_hi,duration_sec,audio_duration_sec,video_duration_sec,audio_duration_state,video_duration_state,audio_media_revision,video_media_revision,price_stars,is_paid,media_ref,audio_ref,video_media_ref,choice_point,is_ending,is_deleted,soft_delete_tag,deleted_at,deleted_by_uid,published_at,created_at,updated_at';

type EpisodeColumnTier = 'phase37' | 'phase36' | 'legacy';
let episodeColumnTier: EpisodeColumnTier | null = null;

export function getActiveEpisodeColumns(): string {
  if (episodeColumnTier === 'legacy') return EPISODE_COLUMNS_LEGACY;
  if (episodeColumnTier === 'phase36') return EPISODE_COLUMNS_PHASE36;
  return EPISODE_COLUMNS;
}

export function isMissingEpisodeDurationStateColumnError(
  err: { message?: string; code?: string } | null | undefined
): boolean {
  if (!err) return false;
  const hay = `${err.code ?? ''} ${err.message ?? ''}`.toLowerCase();
  return (
    (hay.includes('audio_duration_state') || hay.includes('video_duration_state')) &&
    (hay.includes('does not exist') || hay.includes('schema cache') || hay.includes('pgrst204') || hay.includes('42703'))
  );
}

export function isMissingEpisodeDurationColumnError(err: { message?: string; code?: string } | null | undefined): boolean {
  if (!err) return false;
  const hay = `${err.code ?? ''} ${err.message ?? ''}`.toLowerCase();
  return (
    (hay.includes('audio_duration_sec') ||
      hay.includes('video_duration_sec') ||
      hay.includes('audio_duration_state') ||
      hay.includes('video_duration_state') ||
      hay.includes('audio_media_revision') ||
      hay.includes('video_media_revision')) &&
    (hay.includes('does not exist') || hay.includes('schema cache') || hay.includes('pgrst204') || hay.includes('42703'))
  );
}

export interface EpisodeFallbackResult {
  data: unknown;
  count?: number | null;
  error: { message?: string; code?: string } | null;
}

export async function runWithEpisodeColumnsFallback(
  runner: (columns: string) => PromiseLike<EpisodeFallbackResult>
): Promise<EpisodeFallbackResult> {
  const firstCols = getActiveEpisodeColumns();
  const res = await runner(firstCols);
  if (res.error && firstCols === EPISODE_COLUMNS && isMissingEpisodeDurationStateColumnError(res.error)) {
    episodeColumnTier = 'phase36';
    const res36 = await runner(EPISODE_COLUMNS_PHASE36);
    if (res36.error && isMissingEpisodeDurationColumnError(res36.error)) {
      episodeColumnTier = 'legacy';
      return runner(EPISODE_COLUMNS_LEGACY);
    }
    return res36;
  }
  if (res.error && firstCols === EPISODE_COLUMNS && isMissingEpisodeDurationColumnError(res.error)) {
    episodeColumnTier = 'legacy';
    return runner(EPISODE_COLUMNS_LEGACY);
  }
  if (res.error && firstCols === EPISODE_COLUMNS_PHASE36 && isMissingEpisodeDurationColumnError(res.error)) {
    episodeColumnTier = 'legacy';
    return runner(EPISODE_COLUMNS_LEGACY);
  }
  if (!res.error) {
    if (firstCols === EPISODE_COLUMNS) episodeColumnTier = 'phase37';
    else if (firstCols === EPISODE_COLUMNS_PHASE36) episodeColumnTier = 'phase36';
    else episodeColumnTier = 'legacy';
  }
  return res;
}

function sanitizeCatalogErrorMessage(rawMessage?: string | null): string {
  const lower = (rawMessage ?? '').toLowerCase();
  if (
    lower.includes('network') ||
    lower.includes('fetch') ||
    lower.includes('timeout')
  ) {
    return 'Unable to reach the story catalog. Check your connection and try again.';
  }
  return 'Unable to load the live story catalog right now. Please try again.';
}

/**
 * Pure pagination bounds helper (1-indexed page numbers, deterministic clamping).
 */
export function computePaginationRange(
  page = 1,
  pageSize = 15,
  maxPageSize = 50
): { page: number; pageSize: number; from: number; to: number } {
  const safePage = Number.isFinite(page) ? Math.max(1, Math.floor(page)) : 1;
  const safeSize = Number.isFinite(pageSize)
    ? Math.max(1, Math.min(maxPageSize, Math.floor(pageSize)))
    : 15;
  const from = (safePage - 1) * safeSize;
  const to = from + safeSize - 1;
  return { page: safePage, pageSize: safeSize, from, to };
}

/**
 * Sanitizes free-text query for PostgREST `.or(...ilike...)` filters to avoid
 * breaking query syntax with commas, parentheses, or wildcard flooding.
 */
export function sanitizePostgrestSearchTerm(raw: string | undefined): string {
  if (!raw) return '';
  return raw
    .replace(/[%_,()*\\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

/**
 * Pure mapper/normalizer for live catalog query responses.
 * Never injects demo/fake stories when the database is empty or errors.
 */
export function normalizeCatalogQueryResult(res: RawCatalogQueryResult): CatalogBundle {
  const categories = (res.categories.data ?? []).map(mapCategoryRow);
  const creators = (res.creators.data ?? []).map(mapCreatorRow);
  const stories = (res.stories.data ?? []).map(mapStoryRow);
  const episodes = (res.episodes.data ?? []).map(mapEpisodeRow);
  const firstError =
    res.categories.error || res.creators.error || res.stories.error || res.episodes.error;

  return {
    categories: categories.length > 0 ? categories : DEFAULT_CATEGORIES,
    creators,
    stories,
    episodes,
    source: 'supabase',
    isDemoFallback: false,
    ...(firstError ? { error: sanitizeCatalogErrorMessage(firstError.message) } : {}),
  };
}

export function buildEmptyCatalogBundle(errorMessage?: string): CatalogBundle {
  return {
    categories: DEFAULT_CATEGORIES,
    creators: [],
    stories: [],
    episodes: [],
    source: 'supabase',
    isDemoFallback: false,
    ...(errorMessage ? { error: errorMessage } : {}),
  };
}

/**
 * Helper to fetch all rows for a query across PostgREST 1,000-row API caps
 * using deterministic `.range()` paging.
 */
async function fetchAllPagedRows(
  buildQuery: (from: number, to: number) => PromiseLike<{
    data: unknown[] | null;
    error: { message?: string } | null;
  }>,
  chunkSize = 1000,
  maxRows = Number.POSITIVE_INFINITY
): Promise<{ data: DbRow[]; error: { message?: string } | null }> {
  const all: DbRow[] = [];
  let offset = 0;

  while (offset < maxRows) {
    const end = Number.isFinite(maxRows)
      ? Math.min(offset + chunkSize, maxRows) - 1
      : offset + chunkSize - 1;
    const { data, error } = await buildQuery(offset, end);
    if (error) {
      return { data: all, error };
    }
    const batch = (data ?? []) as DbRow[];
    all.push(...batch);
    if (batch.length < chunkSize) {
      break;
    }
    offset += chunkSize;
  }

  return { data: all, error: null };
}

export async function fetchCategoriesCached(forceRefresh = false): Promise<Category[]> {
  if (!isSupabaseConfigured) return DEFAULT_CATEGORIES;
  return publicAppCache.getOrLoad(
    'catalog:categories',
    CACHE_TTLS.CATEGORIES_MS,
    async () => {
      const { data, error } = await supabase
        .from('categories')
        .select(CATEGORY_COLUMNS)
        .eq('is_active', true)
        .order('sort_order', { ascending: true });
      if (error || !data || data.length === 0) return DEFAULT_CATEGORIES;
      return (data as DbRow[]).map(mapCategoryRow);
    },
    { forceRefresh }
  );
}

export async function fetchCreatorsCached(forceRefresh = false): Promise<Creator[]> {
  if (!isSupabaseConfigured) return [];
  return publicAppCache.getOrLoad(
    'catalog:creators',
    CACHE_TTLS.CREATOR_META_MS,
    async () => {
      const { data, error } = await supabase
        .from('creators')
        .select(CREATOR_COLUMNS)
        .order('followers_count', { ascending: false })
        .order('id', { ascending: true });
      if (error || !data) return [];
      return (data as DbRow[]).map(mapCreatorRow);
    },
    { forceRefresh }
  );
}

/**
 * Fetches a single story's public metadata on demand with a 7-minute cache.
 */
export async function fetchStoryById(
  storyId: string,
  options?: { forceRefresh?: boolean }
): Promise<Story | null> {
  const cleanId = storyId.trim();
  if (!cleanId || !isSupabaseConfigured) return null;

  return publicAppCache.getOrLoad(
    `catalog:story:${cleanId}`,
    CACHE_TTLS.STORY_META_MS,
    async () => {
      const { data, error } = await supabase
        .from('stories')
        .select(STORY_COLUMNS)
        .eq('id', cleanId)
        .eq('is_deleted', false)
        .maybeSingle();
      if (error || !data) return null;
      return mapStoryRow(data as DbRow);
    },
    {
      forceRefresh: options?.forceRefresh,
      shouldCache: (val) => val !== null,
    }
  );
}

/**
 * Server-side paginated story search & filtering across the ENTIRE database
 * (covers records beyond currently loaded pages and beyond 1,000 rows).
 */
export async function fetchStoriesPage(
  filters: StoryQueryFilters = {},
  options?: { forceRefresh?: boolean }
): Promise<PaginatedStoriesResult> {
  const { page, pageSize, from, to } = computePaginationRange(
    filters.page ?? 1,
    filters.pageSize ?? 15,
    50
  );

  if (!isSupabaseConfigured) {
    return {
      stories: [],
      totalCount: 0,
      page,
      pageSize,
      hasMore: false,
      error: 'Story catalog service is not configured for this environment.',
    };
  }

  const cleanTerm = sanitizePostgrestSearchTerm(filters.query);
  const genre = filters.genreId && filters.genreId !== 'all' ? filters.genreId : '';
  const lang = filters.language && filters.language !== 'all' ? filters.language : '';
  const creator = filters.creatorId && filters.creatorId !== 'all' ? filters.creatorId : '';
  const sortBy = filters.sortBy ?? 'popular';
  const cacheKey = `catalog:search:${sortBy}:${genre}:${lang}:${creator}:${filters.includeNonPublished ? 'all' : 'pub'}:${page}:${pageSize}:${cleanTerm.toLowerCase()}`;

  return publicAppCache.getOrLoad(
    cacheKey,
    CACHE_TTLS.SEARCH_MS,
    async () => {
      try {
        let query = supabase
          .from('stories')
          .select(STORY_COLUMNS, { count: 'exact' })
          .eq('is_deleted', false);

        if (!filters.includeNonPublished) {
          query = query.eq('visibility', 'published');
        }
        if (genre) {
          query = query.eq('genre_id', genre);
        }
        if (lang) {
          query = query.eq('language', lang);
        }
        if (creator) {
          query = query.eq('creator_id', creator);
        }
        if (cleanTerm) {
          const pattern = `%${cleanTerm}%`;
          query = query.or(
            `title.ilike.${pattern},title_hi.ilike.${pattern},synopsis.ilike.${pattern},creator_name.ilike.${pattern}`
          );
        }

        if (sortBy === 'rating') {
          query = query.order('rating', { ascending: false }).order('total_plays', { ascending: false });
        } else if (sortBy === 'recent') {
          query = query.order('updated_at', { ascending: false });
        } else {
          query = query.order('total_plays', { ascending: false });
        }

        // Deterministic tie-breaker so pagination never duplicates or skips rows
        const { data, error, count } = await query.order('id', { ascending: true }).range(from, to);

        if (error) {
          return {
            stories: [],
            totalCount: 0,
            page,
            pageSize,
            hasMore: false,
            error: sanitizeCatalogErrorMessage(error.message),
          };
        }

        const stories = ((data ?? []) as DbRow[]).map(mapStoryRow);
        const totalCount = typeof count === 'number' ? count : stories.length;
        return {
          stories,
          totalCount,
          page,
          pageSize,
          hasMore: from + stories.length < totalCount,
        };
      } catch (err) {
        return {
          stories: [],
          totalCount: 0,
          page,
          pageSize,
          hasMore: false,
          error: sanitizeCatalogErrorMessage(err instanceof Error ? err.message : undefined),
        };
      }
    },
    {
      forceRefresh: options?.forceRefresh,
      shouldCache: (res) => !res.error,
    }
  );
}

/**
 * Fetches a page of episodes for a single story (default 25 episodes per page)
 * with deterministic ordering (`episode_number asc, id asc`).
 */
export async function fetchEpisodesPage(params: {
  storyId: string;
  page?: number;
  pageSize?: number;
  includeDeleted?: boolean;
  forceRefresh?: boolean;
}): Promise<PaginatedEpisodesResult> {
  const cleanStoryId = params.storyId.trim();
  const { page, pageSize, from, to } = computePaginationRange(
    params.page ?? 1,
    params.pageSize ?? 25,
    100
  );

  if (!cleanStoryId || !isSupabaseConfigured) {
    return {
      episodes: [],
      totalCount: 0,
      page,
      pageSize,
      hasMore: false,
    };
  }

  const cacheKey = `catalog:episodes:${cleanStoryId}:${params.includeDeleted ? 'all' : 'act'}:${page}:${pageSize}`;
  return publicAppCache.getOrLoad(
    cacheKey,
    CACHE_TTLS.EPISODE_META_MS,
    async () => {
      const { data, error, count } = await runWithEpisodeColumnsFallback(async (cols) => {
        let query = supabase
          .from('episodes')
          .select(cols, { count: 'exact' })
          .eq('story_id', cleanStoryId);

        if (!params.includeDeleted) {
          query = query.eq('is_deleted', false);
        }

        return query
          .order('episode_number', { ascending: true })
          .order('id', { ascending: true })
          .range(from, to);
      });

      if (error) {
        return {
          episodes: [],
          totalCount: 0,
          page,
          pageSize,
          hasMore: false,
          error: sanitizeCatalogErrorMessage(error.message),
        };
      }

      const episodes = (Array.isArray(data) ? (data as DbRow[]) : []).map(mapEpisodeRow);
      if (!params.includeDeleted) {
        for (const ep of episodes) {
          cacheEpisodeRecord(ep);
        }
      }
      const totalCount = typeof count === 'number' ? count : episodes.length;
      return {
        episodes,
        totalCount,
        page,
        pageSize,
        hasMore: from + episodes.length < totalCount,
      };
    },
    {
      forceRefresh: params.forceRefresh,
      shouldCache: (res) => !res.error,
    }
  );
}

/**
 * Cross-populates both episode ID and (storyId, episodeNumber) cache entries
 * for active (non-deleted) episodes so Story Details, Continue Listening, and
 * player initialization reuse one fetched record without duplicate queries.
 */
export function cacheEpisodeRecord(ep: Episode, cache = publicAppCache): void {
  if (!ep || ep.isDeleted) return;
  cache.set(`catalog:episode:${ep.id}`, ep, CACHE_TTLS.EPISODE_META_MS);
  cache.set(
    `catalog:episode:${ep.storyId}:num:${ep.episodeNumber}`,
    ep,
    CACHE_TTLS.EPISODE_META_MS
  );
}

/**
 * Fetches a single episode directly by ID using shared cache + in-flight
 * promise deduplication. Exported helper allows deterministic unit testing.
 */
export async function loadEpisodeByIdWithCache(
  episodeId: string,
  loader: () => Promise<Episode | null>,
  options?: { forceRefresh?: boolean; cache?: typeof publicAppCache }
): Promise<Episode | null> {
  const cleanId = episodeId.trim();
  if (!cleanId) return null;
  const cache = options?.cache ?? publicAppCache;

  return cache.getOrLoad(
    `catalog:episode:${cleanId}`,
    CACHE_TTLS.EPISODE_META_MS,
    loader,
    {
      forceRefresh: options?.forceRefresh,
      shouldCache: (val) => val !== null && !val.isDeleted,
      onCommit: (ep) => {
        if (ep && !ep.isDeleted) {
          cache.set(
            `catalog:episode:${ep.storyId}:num:${ep.episodeNumber}`,
            ep,
            CACHE_TTLS.EPISODE_META_MS
          );
        }
      },
    }
  );
}

/**
 * Fetches a single episode directly by ID (e.g. resuming Episode 85 from Continue Listening
 * or opening a deep link) WITHOUT downloading Episodes 1–84.
 */
export async function fetchEpisodeById(
  episodeId: string,
  options?: { forceRefresh?: boolean }
): Promise<Episode | null> {
  const cleanId = episodeId.trim();
  if (!cleanId || !isSupabaseConfigured) return null;

  return loadEpisodeByIdWithCache(
    cleanId,
    async () => {
      const { data, error } = await runWithEpisodeColumnsFallback((cols) =>
        supabase
          .from('episodes')
          .select(cols)
          .eq('id', cleanId)
          .eq('is_deleted', false)
          .maybeSingle()
      );
      if (error || !data) return null;
      return mapEpisodeRow(data as DbRow);
    },
    options
  );
}

/**
 * Fetches a single episode by (storyId, episodeNumber) without loading preceding episodes.
 */
export async function fetchEpisodeByNumber(
  storyId: string,
  episodeNumber: number
): Promise<Episode | null> {
  const cleanStoryId = storyId.trim();
  if (!cleanStoryId || !Number.isFinite(episodeNumber) || episodeNumber < 1 || !isSupabaseConfigured) {
    return null;
  }

  const normalizedNum = Math.floor(episodeNumber);
  const key = `catalog:episode:${cleanStoryId}:num:${normalizedNum}`;
  return publicAppCache.getOrLoad(
    key,
    CACHE_TTLS.EPISODE_META_MS,
    async () => {
      const { data, error } = await runWithEpisodeColumnsFallback((cols) =>
        supabase
          .from('episodes')
          .select(cols)
          .eq('story_id', cleanStoryId)
          .eq('episode_number', normalizedNum)
          .eq('is_deleted', false)
          .maybeSingle()
      );
      if (error || !data) return null;
      const ep = mapEpisodeRow(data as DbRow);
      if (!ep.isDeleted) {
        publicAppCache.set(`catalog:episode:${ep.id}`, ep, CACHE_TTLS.EPISODE_META_MS);
      }
      return ep;
    },
    { shouldCache: (val) => val !== null && !val.isDeleted }
  );
}

/**
 * Resolves the nearest active (non-deleted) episode strictly after (`next`) or
 * strictly before (`previous`) a given episode number using a single indexed
 * query (`idx_episodes_story_active_num`), handling numbering gaps after deletion.
 */
export async function fetchNearestEpisode(
  storyId: string,
  fromEpisodeNumber: number,
  direction: 'next' | 'previous',
  options?: { forceRefresh?: boolean }
): Promise<Episode | null> {
  const cleanStoryId = storyId.trim();
  if (!cleanStoryId || !Number.isFinite(fromEpisodeNumber) || !isSupabaseConfigured) {
    return null;
  }
  const normalizedFrom = Math.floor(fromEpisodeNumber);
  if (direction === 'previous' && normalizedFrom <= 1) return null;

  const cacheKey = `catalog:episode:${cleanStoryId}:${direction}:${normalizedFrom}`;
  return publicAppCache.getOrLoad(
    cacheKey,
    CACHE_TTLS.EPISODE_META_MS,
    async () => {
      const { data, error } = await runWithEpisodeColumnsFallback((cols) => {
        const base = supabase
          .from('episodes')
          .select(cols)
          .eq('story_id', cleanStoryId)
          .eq('is_deleted', false);

        const query =
          direction === 'next'
            ? base.gt('episode_number', normalizedFrom).order('episode_number', { ascending: true })
            : base.lt('episode_number', normalizedFrom).order('episode_number', { ascending: false });

        return query.order('id', { ascending: true }).limit(1).maybeSingle();
      });
      if (error || !data) return null;
      const ep = mapEpisodeRow(data as DbRow);
      cacheEpisodeRecord(ep);
      return ep;
    },
    {
      forceRefresh: options?.forceRefresh,
      shouldCache: (val) => val !== null && !val.isDeleted,
    }
  );
}

/**
 * Pure helper computing bounded homepage section queries (10–15 stories per section)
 * plus any pinned story IDs from active hero banners or manual homepage sections.
 */
export function buildHomepageStorySectionsQueryPlan(
  siteSettings?: Pick<SiteSettings, 'heroBanners' | 'homepageSections'>,
  sectionLimit = HOMEPAGE_SECTION_LIMIT
): HomepageQueryPlan {
  const safeLimit = Math.max(10, Math.min(15, Math.floor(sectionLimit || HOMEPAGE_SECTION_LIMIT)));
  const pinned = new Set<string>();

  if (siteSettings?.heroBanners) {
    for (const banner of siteSettings.heroBanners) {
      if (banner?.active && typeof banner.storyId === 'string' && banner.storyId.trim()) {
        pinned.add(banner.storyId.trim());
      }
    }
  }
  if (siteSettings?.homepageSections) {
    for (const section of siteSettings.homepageSections) {
      if (!section?.visible) continue;
      if (section.source === 'manual_stories' && Array.isArray(section.storyIds)) {
        for (const id of section.storyIds.slice(0, safeLimit)) {
          if (typeof id === 'string' && id.trim()) pinned.add(id.trim());
        }
      }
    }
  }

  return {
    sectionLimit: safeLimit,
    pinnedStoryIds: Array.from(pinned).slice(0, 30),
    sections: ['popular', 'recent', 'rating', 'featured'],
  };
}

/**
 * Fetches exact published story counts per genre using head-only COUNT queries
 * so counts stay accurate even beyond 5,000 stories without downloading rows.
 */
export async function fetchGenreStoryCounts(
  categories: Category[],
  options?: { forceRefresh?: boolean }
): Promise<Record<string, number>> {
  if (!isSupabaseConfigured || categories.length === 0) return {};
  const cacheKey = `catalog:genre_counts:${categories.map((c) => c.id).sort().join(',')}`;

  return publicAppCache.getOrLoad(
    cacheKey,
    CACHE_TTLS.HOMEPAGE_MS,
    async () => {
      const entries = await Promise.all(
        categories.map(async (cat) => {
          const { count, error } = await supabase
            .from('stories')
            .select('id', { count: 'exact', head: true })
            .eq('is_deleted', false)
            .eq('visibility', 'published')
            .eq('genre_id', cat.id);
          return [cat.id, !error && typeof count === 'number' ? count : 0] as const;
        })
      );
      return Object.fromEntries(entries);
    },
    { forceRefresh: options?.forceRefresh }
  );
}

/**
 * Fetches specific stories by ID in bounded batches (populates per-story cache).
 */
export async function fetchStoriesByIds(
  ids: string[],
  options?: { forceRefresh?: boolean; maxIds?: number }
): Promise<Story[]> {
  if (!isSupabaseConfigured) return [];
  const cap = Math.max(1, Math.min(100, options?.maxIds ?? 50));
  const uniqueIds = Array.from(
    new Set(ids.map((id) => (typeof id === 'string' ? id.trim() : '')).filter(Boolean))
  ).slice(0, cap);
  if (uniqueIds.length === 0) return [];

  const results: Story[] = [];
  const missing: string[] = [];

  for (const id of uniqueIds) {
    if (!options?.forceRefresh) {
      const cached = publicAppCache.get<Story>(`catalog:story:${id}`);
      if (cached) {
        results.push(cached);
        continue;
      }
    }
    missing.push(id);
  }

  for (let i = 0; i < missing.length; i += 25) {
    const chunk = missing.slice(i, i + 25);
    const { data, error } = await supabase
      .from('stories')
      .select(STORY_COLUMNS)
      .in('id', chunk)
      .eq('is_deleted', false);
    if (error || !data) continue;
    for (const row of data as DbRow[]) {
      const story = mapStoryRow(row);
      publicAppCache.set(`catalog:story:${story.id}`, story, CACHE_TTLS.STORY_META_MS);
      results.push(story);
    }
  }

  return results;
}

/**
 * Fetches specific episodes by ID in bounded batches using shared per-episode
 * in-flight promises under `catalog:episode:<id>`.
 *
 * Deduplicates in ALL orders:
 *  - single -> batch
 *  - batch -> single
 *  - overlapping batches ([a, b] + [b, c])
 *  - identical concurrent batches
 *
 * Cleans up in-flight promises on both resolve and reject, never caches null or
 * deleted records, and guards writes against mid-flight invalidation or forceRefresh.
 */
export async function fetchEpisodesByIdsWithCache(
  ids: string[],
  batchLoader: (chunk: string[]) => Promise<Episode[]>,
  options?: { forceRefresh?: boolean; maxIds?: number; cache?: typeof publicAppCache }
): Promise<Episode[]> {
  const cache = options?.cache ?? publicAppCache;
  const cap = Math.max(1, Math.min(100, options?.maxIds ?? 50));
  const uniqueIds = Array.from(
    new Set(ids.map((id) => (typeof id === 'string' ? id.trim() : '')).filter(Boolean))
  ).slice(0, cap);
  if (uniqueIds.length === 0) return [];

  const resultsById = new Map<string, Episode>();
  const pendingPromises: Array<Promise<Episode | null>> = [];
  const missing: string[] = [];

  for (const id of uniqueIds) {
    if (!options?.forceRefresh) {
      const cached = cache.get<Episode>(`catalog:episode:${id}`);
      if (cached) {
        resultsById.set(cached.id, cached);
        continue;
      }
      const pending = cache.getInFlight<Episode | null>(`catalog:episode:${id}`);
      if (pending) {
        pendingPromises.push(pending);
        continue;
      }
    }
    missing.push(id);
  }

  for (let i = 0; i < missing.length; i += 25) {
    const chunk = missing.slice(i, i + 25);
    let rawBatch: Promise<Episode[]>;
    try {
      rawBatch = batchLoader(chunk);
    } catch (err) {
      rawBatch = Promise.reject(err);
    }

    const batchMapPromise = rawBatch.then((loaded) => {
      const byId = new Map<string, Episode>();
      for (const ep of loaded) {
        if (ep && ep.id && !ep.isDeleted) {
          byId.set(ep.id, ep);
        }
      }
      return byId;
    });

    for (const id of chunk) {
      const epKey = `catalog:episode:${id}`;
      const perEpPromise: Promise<Episode | null> = batchMapPromise.then((byId) => {
        const ep = byId.get(id) ?? null;
        if (ep && !ep.isDeleted && cache.getInFlight(epKey) === perEpPromise) {
          cacheEpisodeRecord(ep, cache);
        }
        return ep;
      });
      cache.registerInFlight(epKey, perEpPromise);
      pendingPromises.push(perEpPromise);
    }
  }

  const settled = pendingPromises.length > 0 ? await Promise.all(pendingPromises) : [];
  for (const ep of settled) {
    if (ep && !ep.isDeleted) {
      resultsById.set(ep.id, ep);
    }
  }

  return Array.from(resultsById.values());
}

/**
 * Fetches specific episodes by ID in bounded batches (populates per-episode cache
 * and deduplicates against concurrent single-episode in-flight requests).
 */
export async function fetchEpisodesByIds(
  ids: string[],
  options?: { forceRefresh?: boolean; maxIds?: number }
): Promise<Episode[]> {
  if (!isSupabaseConfigured) return [];
  return fetchEpisodesByIdsWithCache(
    ids,
    async (chunk) => {
      const { data, error } = await runWithEpisodeColumnsFallback((cols) =>
        supabase
          .from('episodes')
          .select(cols)
          .in('id', chunk)
          .eq('is_deleted', false)
      );
      if (error || !data) return [];
      return (data as DbRow[]).map(mapEpisodeRow);
    },
    options
  );
}

/**
 * Bounded, section-based homepage catalog loader (Phase 2.1).
 * Fetches ONLY 10–15 stories per section (popular, recent, rating, featured, + pinned hero/manual IDs),
 * exact head-only genre counts, categories, and creators.
 * NEVER globally downloads episode metadata (`episodes: []`).
 */
export async function fetchHomepageCatalogBundle(
  siteSettings?: Pick<SiteSettings, 'heroBanners' | 'homepageSections'>,
  options?: { forceRefresh?: boolean; sectionLimit?: number }
): Promise<CatalogBundle> {
  if (!isSupabaseConfigured) {
    return buildEmptyCatalogBundle(
      'Story catalog service is not configured for this environment.'
    );
  }

  const plan = buildHomepageStorySectionsQueryPlan(siteSettings, options?.sectionLimit);
  const pinnedKey = [...plan.pinnedStoryIds].sort().join(',');
  const cacheKey = `catalog:homepage:sections:${plan.sectionLimit}:${pinnedKey}`;

  return publicAppCache.getOrLoad(
    cacheKey,
    CACHE_TTLS.HOMEPAGE_MS,
    async () => {
      try {
        const rangeEnd = plan.sectionLimit - 1;
        const [categories, creators, popularRes, recentRes, ratingRes, featuredRes, pinnedStories] =
          await Promise.all([
            fetchCategoriesCached(options?.forceRefresh),
            fetchCreatorsCached(options?.forceRefresh),
            supabase
              .from('stories')
              .select(STORY_COLUMNS)
              .eq('is_deleted', false)
              .eq('visibility', 'published')
              .order('total_plays', { ascending: false })
              .order('id', { ascending: true })
              .range(0, rangeEnd),
            supabase
              .from('stories')
              .select(STORY_COLUMNS)
              .eq('is_deleted', false)
              .eq('visibility', 'published')
              .order('updated_at', { ascending: false })
              .order('id', { ascending: true })
              .range(0, rangeEnd),
            supabase
              .from('stories')
              .select(STORY_COLUMNS)
              .eq('is_deleted', false)
              .eq('visibility', 'published')
              .order('rating', { ascending: false })
              .order('total_plays', { ascending: false })
              .order('id', { ascending: true })
              .range(0, rangeEnd),
            supabase
              .from('stories')
              .select(STORY_COLUMNS)
              .eq('is_deleted', false)
              .eq('visibility', 'published')
              .or('is_featured.eq.true,is_trending.eq.true')
              .order('total_plays', { ascending: false })
              .order('id', { ascending: true })
              .range(0, rangeEnd),
            plan.pinnedStoryIds.length > 0
              ? fetchStoriesByIds(plan.pinnedStoryIds, {
                  forceRefresh: options?.forceRefresh,
                  maxIds: 30,
                })
              : Promise.resolve([] as Story[]),
          ]);

        const firstError =
          popularRes.error || recentRes.error || ratingRes.error || featuredRes.error;

        let merged: Story[] = [];
        const addRows = (rows: unknown[] | null) => {
          if (!rows) return;
          const mapped = (rows as DbRow[]).map(mapStoryRow);
          for (const st of mapped) {
            publicAppCache.set(`catalog:story:${st.id}`, st, CACHE_TTLS.STORY_META_MS);
          }
          merged = mergeUniqueStories(merged, mapped);
        };

        addRows(featuredRes.data);
        addRows(popularRes.data);
        addRows(recentRes.data);
        addRows(ratingRes.data);
        merged = mergeUniqueStories(merged, pinnedStories);

        const genreCounts = await fetchGenreStoryCounts(categories, {
          forceRefresh: options?.forceRefresh,
        });

        return {
          categories: categories.length > 0 ? categories : DEFAULT_CATEGORIES,
          creators,
          stories: merged,
          episodes: [],
          genreCounts,
          source: 'supabase',
          isDemoFallback: false,
          ...(firstError ? { error: sanitizeCatalogErrorMessage(firstError.message) } : {}),
        };
      } catch (err) {
        return buildEmptyCatalogBundle(
          sanitizeCatalogErrorMessage(err instanceof Error ? err.message : undefined)
        );
      }
    },
    {
      forceRefresh: options?.forceRefresh,
      shouldCache: (bundle) => !bundle.error,
    }
  );
}

/**
 * Legacy full-catalog fetcher retained for explicit maintenance/test compatibility.
 * Production homepage boot uses `fetchHomepageCatalogBundle` (bounded, zero global episodes).
 */
export async function fetchCatalog(options?: {
  forceRefresh?: boolean;
  includeEpisodes?: boolean;
  storyLimit?: number;
}): Promise<CatalogBundle> {
  if (!isSupabaseConfigured) {
    return buildEmptyCatalogBundle(
      'Story catalog service is not configured for this environment.'
    );
  }

  const includeEpisodes = options?.includeEpisodes ?? true;
  const storyLimit = options?.storyLimit ?? 0;
  const cacheKey = `catalog:homepage:${includeEpisodes ? 'full' : 'lite'}:${storyLimit}`;

  return publicAppCache.getOrLoad(
    cacheKey,
    CACHE_TTLS.HOMEPAGE_MS,
    async () => {
      try {
        const storyPromise =
          storyLimit > 0
            ? supabase
                .from('stories')
                .select(STORY_COLUMNS)
                .eq('is_deleted', false)
                .order('total_plays', { ascending: false })
                .order('id', { ascending: true })
                .range(0, storyLimit - 1)
                .then(({ data, error }) => ({
                  data: (data as DbRow[] | null) ?? null,
                  error,
                }))
            : fetchAllPagedRows(
                (from, to) =>
                  supabase
                    .from('stories')
                    .select(STORY_COLUMNS)
                    .eq('is_deleted', false)
                    .order('total_plays', { ascending: false })
                    .order('id', { ascending: true })
                    .range(from, to),
                1000
              );

        const epPromise = includeEpisodes
          ? fetchAllPagedRows(
              (from, to) =>
                runWithEpisodeColumnsFallback((cols) =>
                  supabase
                    .from('episodes')
                    .select(cols)
                    .eq('is_deleted', false)
                    .order('episode_number', { ascending: true })
                    .order('id', { ascending: true })
                    .range(from, to)
                ).then((res) => ({
                  data: Array.isArray(res.data) ? res.data : null,
                  error: res.error,
                })),
              1000
            )
          : Promise.resolve({ data: [] as DbRow[], error: null });

        const [catRes, creatorRes, storyRes, epRes] = await Promise.all([
          supabase
            .from('categories')
            .select(CATEGORY_COLUMNS)
            .eq('is_active', true)
            .order('sort_order', { ascending: true }),
          supabase
            .from('creators')
            .select(CREATOR_COLUMNS)
            .order('followers_count', { ascending: false })
            .order('id', { ascending: true }),
          storyPromise,
          epPromise,
        ]);

        return normalizeCatalogQueryResult({
          categories: { data: (catRes.data as DbRow[] | null) ?? null, error: catRes.error },
          creators: { data: (creatorRes.data as DbRow[] | null) ?? null, error: creatorRes.error },
          stories: { data: (storyRes.data as DbRow[] | null) ?? null, error: storyRes.error },
          episodes: { data: (epRes.data as DbRow[] | null) ?? null, error: epRes.error },
        });
      } catch (err) {
        return buildEmptyCatalogBundle(
          sanitizeCatalogErrorMessage(err instanceof Error ? err.message : undefined)
        );
      }
    },
    {
      forceRefresh: options?.forceRefresh,
      shouldCache: (bundle) => !bundle.error,
    }
  );
}

export { invalidateCatalogCaches };
