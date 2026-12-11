import { isSupabaseConfigured, supabase } from '../../lib/supabase';
import type { MediaRef, StoryTrailerRecord } from '../../types';

const STORAGE_KEY = 'dhruvtales_story_trailers_v1';
export const TRAILERS_UPDATED_EVENT = 'dhruvtales:trailers-updated';

function readTrailerMap(): Record<string, StoryTrailerRecord> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return {};
    return parsed as Record<string, StoryTrailerRecord>;
  } catch {
    return {};
  }
}

function writeTrailerMap(map: Record<string, StoryTrailerRecord>): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
    window.dispatchEvent(new CustomEvent(TRAILERS_UPDATED_EVENT));
  } catch {
    // Ignore quota or storage restriction errors
  }
}

export function getAllStoryTrailers(): Record<string, StoryTrailerRecord> {
  return readTrailerMap();
}

export function getStoryTrailer(storyId: string): StoryTrailerRecord | null {
  if (!storyId) return null;
  const map = readTrailerMap();
  return map[storyId] ?? null;
}

/**
 * Saves a Creator Studio Story Trailer / Preview locally and best-effort mirrors it
 * to Supabase `stories.trailer_media_ref` if that optional column exists in Postgres.
 */
export async function saveStoryTrailer(input: {
  storyId: string;
  title?: string;
  audioRef?: MediaRef | null;
  videoRef?: MediaRef | null;
  durationSec?: number;
}): Promise<StoryTrailerRecord> {
  const nowIso = new Date().toISOString();
  const record: StoryTrailerRecord = {
    storyId: input.storyId,
    title: input.title?.trim() || undefined,
    audioRef: input.audioRef ?? null,
    videoRef: input.videoRef ?? null,
    durationSec:
      typeof input.durationSec === 'number' && Number.isFinite(input.durationSec) && input.durationSec > 0
        ? Math.round(input.durationSec)
        : undefined,
    updatedAt: nowIso,
  };

  const map = readTrailerMap();
  map[input.storyId] = record;
  writeTrailerMap(map);

  // Best-effort DB persistence when optional column `trailer_media_ref` exists (silently ignored if unmigrated)
  if (isSupabaseConfigured && !input.storyId.startsWith('demo-')) {
    const preferredRef = record.videoRef ?? record.audioRef ?? null;
    try {
      await supabase
        .from('stories')
        .update({ trailer_media_ref: preferredRef, updated_at: nowIso } as Record<string, unknown>)
        .eq('id', input.storyId);
    } catch {
      // Safe fallback: local store already persisted the trailer cleanly
    }
  }

  return record;
}

export async function removeStoryTrailer(storyId: string): Promise<void> {
  if (!storyId) return;
  const map = readTrailerMap();
  delete map[storyId];
  writeTrailerMap(map);

  if (isSupabaseConfigured && !storyId.startsWith('demo-')) {
    try {
      await supabase
        .from('stories')
        .update({ trailer_media_ref: null, updated_at: new Date().toISOString() } as Record<string, unknown>)
        .eq('id', storyId);
    } catch {
      // Safe fallback
    }
  }
}
