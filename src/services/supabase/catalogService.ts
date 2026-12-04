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
  error?: string;
}

export async function fetchCatalog(): Promise<CatalogBundle> {
  if (!isSupabaseConfigured) {
    return {
      categories: DEFAULT_CATEGORIES,
      creators: [],
      stories: [],
      episodes: [],
      source: 'supabase',
    };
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

    const categories = (catRes.data ?? []).map((row) => mapCategoryRow(row as DbRow));
    const creators = (creatorRes.data ?? []).map((row) => mapCreatorRow(row as DbRow));
    const stories = (storyRes.data ?? []).map((row) => mapStoryRow(row as DbRow));
    const episodes = (epRes.data ?? []).map((row) => mapEpisodeRow(row as DbRow));

    const firstError = catRes.error || creatorRes.error || storyRes.error || epRes.error;

    return {
      categories: categories.length > 0 ? categories : DEFAULT_CATEGORIES,
      creators,
      stories,
      episodes,
      source: 'supabase',
      ...(firstError ? { error: firstError.message } : {}),
    };
  } catch (err) {
    return {
      categories: DEFAULT_CATEGORIES,
      creators: [],
      stories: [],
      episodes: [],
      source: 'supabase',
      error: err instanceof Error ? err.message : 'Unable to load catalog.',
    };
  }
}
