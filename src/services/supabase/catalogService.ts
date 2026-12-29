import { isSupabaseConfigured, supabase } from '../../lib/supabase';
import type { Category, Creator, Episode, Story } from '../../types';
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

export async function fetchCatalog(): Promise<CatalogBundle> {
  if (!isSupabaseConfigured) {
    return buildEmptyCatalogBundle(
      'Story catalog service is not configured for this environment.'
    );
  }

  try {
    const [catRes, creatorRes, storyRes, epRes] = await Promise.all([
      supabase
        .from('categories')
        .select('*')
        .eq('is_active', true)
        .order('sort_order', { ascending: true }),
      supabase.from('creators').select('*').order('followers_count', { ascending: false }),
      supabase
        .from('stories')
        .select('*')
        .eq('is_deleted', false)
        .order('total_plays', { ascending: false }),
      supabase
        .from('episodes')
        .select('*')
        .eq('is_deleted', false)
        .order('episode_number', { ascending: true }),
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
}
