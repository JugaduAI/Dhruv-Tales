import { isSupabaseConfigured, supabase } from '../../lib/supabase';
import type { Category, Creator, Episode, Story } from '../../types';
import {
  CACHE_TTLS,
  invalidateCatalogCaches,
  publicAppCache,
} from '../cache/appCache';
import { DEFAULT_CATEGORIES } from './defaultCategories';
import {
  mapCategoryRow,
  mapCreatorRow,
  mapEpisodeRow,
  mapStoryRow,
  type DbRow,
} from './mappers';

export interface CatalogBundle {
  categories: Category[];
  creators: Creator[];
  stories: Story[];
  episodes: Episode[];
  source: 'supabase';
  isDemoFallback?: boolean;
  error?: string;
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

export const EPISODE_COLUMNS =
  'id,story_id,creator_owner_uid,episode_number,title,title_hi,description,description_hi,duration_sec,price_stars,is_paid,media_ref,audio_ref,video_media_ref,choice_point,is_ending,is_deleted,soft_delete_tag,deleted_at,deleted_by_uid,published_at,created_at,updated_at';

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
    .replace(/[%_,()]/g, ' ')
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
  maxRows = 5000
): Promise<{ data: DbRow[]; error: { message?: string } | null }> {
  const all: DbRow[] = [];
  let offset = 0;

  while (offset < maxRows) {
    const end = Math.min(offset + chunkSize, maxRows) - 1;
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
      let query = supabase
        .from('episodes')
        .select(EPISODE_COLUMNS, { count: 'exact' })
        .eq('story_id', cleanStoryId);

      if (!params.includeDeleted) {
        query = query.eq('is_deleted', false);
      }

      const { data, error, count } = await query
        .order('episode_number', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to);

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

      const episodes = ((data ?? []) as DbRow[]).map(mapEpisodeRow);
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
 * Fetches a single episode directly by ID (e.g. resuming Episode 85 from Continue Listening
 * or opening a deep link) WITHOUT downloading Episodes 1–84.
 */
export async function fetchEpisodeById(
  episodeId: string,
  options?: { forceRefresh?: boolean }
): Promise<Episode | null> {
  const cleanId = episodeId.trim();
  if (!cleanId || !isSupabaseConfigured) return null;

  return publicAppCache.getOrLoad(
    `catalog:episode:${cleanId}`,
    CACHE_TTLS.EPISODE_META_MS,
    async () => {
      const { data, error } = await supabase
        .from('episodes')
        .select(EPISODE_COLUMNS)
        .eq('id', cleanId)
        .eq('is_deleted', false)
        .maybeSingle();
      if (error || !data) return null;
      return mapEpisodeRow(data as DbRow);
    },
    {
      forceRefresh: options?.forceRefresh,
      shouldCache: (val) => val !== null,
    }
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

  const key = `catalog:episode:${cleanStoryId}:num:${Math.floor(episodeNumber)}`;
  return publicAppCache.getOrLoad(
    key,
    CACHE_TTLS.EPISODE_META_MS,
    async () => {
      const { data, error } = await supabase
        .from('episodes')
        .select(EPISODE_COLUMNS)
        .eq('story_id', cleanStoryId)
        .eq('episode_number', Math.floor(episodeNumber))
        .eq('is_deleted', false)
        .maybeSingle();
      if (error || !data) return null;
      return mapEpisodeRow(data as DbRow);
    },
    { shouldCache: (val) => val !== null }
  );
}

/**
 * Fetches the live catalog bundle with explicit columns, TTL caching, and
 * deterministic pagination past PostgREST's 1,000-row API cap.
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
                1000,
                5000
              );

        const epPromise = includeEpisodes
          ? fetchAllPagedRows(
              (from, to) =>
                supabase
                  .from('episodes')
                  .select(EPISODE_COLUMNS)
                  .eq('is_deleted', false)
                  .order('episode_number', { ascending: true })
                  .order('id', { ascending: true })
                  .range(from, to),
              1000,
              5000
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
