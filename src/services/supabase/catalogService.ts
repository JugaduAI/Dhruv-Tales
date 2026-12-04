import { isSupabaseConfigured, supabase } from '../../lib/supabase';
import type { Category, Creator, Episode, Story } from '../../types';
import { DEFAULT_CATEGORIES } from './defaultCategories';
import { DEMO_CATALOG } from './demoCatalog';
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

function buildDemoCatalogBundle(): CatalogBundle {
  return {
    categories: DEMO_CATALOG.categories,
    creators: DEMO_CATALOG.creators,
    stories: DEMO_CATALOG.stories,
    episodes: DEMO_CATALOG.episodes,
    source: 'supabase',
    isDemoFallback: true,
  };
}

export async function fetchCatalog(): Promise<CatalogBundle> {
  if (!isSupabaseConfigured) {
    return buildDemoCatalogBundle();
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

    // When live Supabase catalog has no stories yet (or before schema grants are applied),
    // automatically show the built-in demo catalog so the full website can be tested end-to-end.
    if (stories.length === 0) {
      return {
        categories: categories.length > 0 ? categories : DEMO_CATALOG.categories,
        creators: creators.length > 0 ? creators : DEMO_CATALOG.creators,
        stories: DEMO_CATALOG.stories,
        episodes: DEMO_CATALOG.episodes,
        source: 'supabase',
        isDemoFallback: true,
      };
    }

    const firstError = catRes.error || creatorRes.error || storyRes.error || epRes.error;

    return {
      categories: categories.length > 0 ? categories : DEFAULT_CATEGORIES,
      creators,
      stories,
      episodes,
      source: 'supabase',
      isDemoFallback: false,
      ...(firstError ? { error: firstError.message } : {}),
    };
  } catch {
    return buildDemoCatalogBundle();
  }
}
