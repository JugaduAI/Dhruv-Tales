import { isSupabaseConfigured, supabase } from '../../lib/supabase';
import type {
  ContentLanguage,
  CoverTheme,
  Creator,
  CreatorRequest,
  Episode,
  EpisodeChoicePoint,
  ListeningHistoryEntry,
  MediaRef,
  Story,
  StoryFormat,
  StoryVisibility,
  UserProfile,
  UserRole,
} from '../../types';
import { slugify } from '../studio/studioAnalytics';
import {
  mapCreatorRequestRow,
  mapEpisodeRow,
  mapListeningHistoryRow,
  mapStoryRow,
  type DbRow,
} from './mappers';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function requireConfigured(): void {
  if (!isSupabaseConfigured) {
    throw new Error(
      'Supabase is not configured yet. Configure VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY to use Creator Studio.'
    );
  }
}

export async function fetchMyCreatorRequest(uid: string): Promise<CreatorRequest | null> {
  if (!uid || !isSupabaseConfigured) return null;
  const { data, error } = await supabase
    .from('creator_requests')
    .select('*')
    .eq('user_id', uid)
    .maybeSingle();
  if (error || !data) return null;
  return mapCreatorRequestRow(data as DbRow);
}

export async function submitCreatorRequest(
  profile: UserProfile,
  form: {
    studioName: string;
    handle: string;
    language: ContentLanguage;
    pitch: string;
    sampleLink?: string;
  }
): Promise<CreatorRequest> {
  requireConfigured();
  const nowIso = new Date().toISOString();
  const cleanStudio = form.studioName.trim().slice(0, 100);
  const rawHandle = form.handle.trim();
  const cleanHandle = (
    rawHandle.startsWith('@') ? rawHandle : `@${rawHandle || slugify(cleanStudio)}`
  ).slice(0, 60);

  const row = {
    id: profile.uid,
    user_id: profile.uid,
    user_email: profile.email || '',
    user_name: profile.displayName || 'Listener',
    studio_name: cleanStudio,
    handle: cleanHandle,
    language: form.language,
    pitch: form.pitch.trim().slice(0, 1000),
    sample_link: form.sampleLink?.trim() || null,
    status: 'pending' as const,
    review_note: null,
    reviewed_by_uid: null,
    created_at: nowIso,
    updated_at: nowIso,
  };

  const { data, error } = await supabase
    .from('creator_requests')
    .upsert(row, { onConflict: 'id' })
    .select('*')
    .single();
  if (error || !data) {
    throw new Error(error?.message || 'Could not submit creator application.');
  }
  return mapCreatorRequestRow(data as DbRow);
}

export async function deleteCreatorRequestForAccount(uid: string): Promise<void> {
  if (!uid || !isSupabaseConfigured) return;
  await supabase.from('creator_requests').delete().eq('user_id', uid);
}

export async function fetchCreatorOwnStories(ownerUid: string): Promise<Story[]> {
  if (!ownerUid || !isSupabaseConfigured) return [];
  const { data, error } = await supabase
    .from('stories')
    .select('*')
    .eq('creator_owner_uid', ownerUid)
    .eq('is_deleted', false)
    .order('updated_at', { ascending: false });
  if (error) {
    throw new Error(error.message);
  }
  return (data ?? []).map((row) => mapStoryRow(row as DbRow));
}

export async function fetchCreatorAnalyticsHistory(
  ownerUid: string
): Promise<ListeningHistoryEntry[]> {
  if (!ownerUid || !isSupabaseConfigured) return [];
  const { data, error } = await supabase
    .from('listening_history')
    .select('*')
    .eq('story_owner_uid', ownerUid)
    .order('updated_at', { ascending: false })
    .limit(500);
  if (error) {
    return [];
  }
  return (data ?? []).map((row) => mapListeningHistoryRow(row as DbRow));
}

export interface StudioStoryFormInput {
  id?: string;
  title: string;
  titleHi: string;
  synopsis: string;
  synopsisHi: string;
  genreId: string;
  language: ContentLanguage;
  coverTheme: CoverTheme;
  coverUrl?: string;
  visibility: StoryVisibility;
  format: StoryFormat;
  isInteractive: boolean;
}

export async function saveCreatorStoryToFirestore(
  form: StudioStoryFormInput,
  ownerUid: string,
  creatorProfile: Creator | null | undefined
): Promise<Story> {
  requireConfigured();
  const nowIso = new Date().toISOString();
  const title = form.title.trim().slice(0, 140);
  const titleHi = (form.titleHi.trim() || title).slice(0, 140);
  const synopsis = form.synopsis.trim().slice(0, 1200);
  const synopsisHi = (form.synopsisHi.trim() || synopsis).slice(0, 1200);
  const isEdit = Boolean(form.id);
  const id = form.id?.trim() || `story-${slugify(title)}-${Date.now().toString(36)}`;
  const safeOwnerUid = UUID_REGEX.test(ownerUid) ? ownerUid : null;

  if (isEdit) {
    const { data, error } = await supabase
      .from('stories')
      .update({
        title,
        title_hi: titleHi,
        synopsis,
        synopsis_hi: synopsisHi,
        genre_id: form.genreId,
        language: form.language,
        cover_theme: form.coverTheme,
        cover_url: form.coverUrl?.trim() || null,
        visibility: form.visibility,
        format: form.format,
        is_interactive: form.isInteractive,
        updated_at: nowIso,
      })
      .eq('id', id)
      .select('*')
      .single();
    if (error || !data) throw new Error(error?.message || 'Unable to update story.');
    return mapStoryRow(data as DbRow);
  }

  const { data, error } = await supabase
    .from('stories')
    .insert({
      id,
      slug: slugify(title),
      title,
      title_hi: titleHi,
      synopsis,
      synopsis_hi: synopsisHi,
      genre_id: form.genreId,
      language: form.language,
      creator_id: creatorProfile?.id ?? `creator-${ownerUid.slice(0, 8)}`,
      creator_owner_uid: safeOwnerUid,
      creator_name: creatorProfile?.name ?? 'Creator Studio',
      cover_theme: form.coverTheme,
      cover_url: form.coverUrl?.trim() || null,
      rating: 4.8,
      total_plays: 0,
      episode_count: 0,
      is_trending: false,
      is_editors_pick: false,
      is_popular: false,
      is_featured: false,
      visibility: form.visibility,
      format: form.format,
      is_interactive: form.isInteractive,
      is_deleted: false,
      published_at: nowIso,
      created_at: nowIso,
      updated_at: nowIso,
    })
    .select('*')
    .single();
  if (error || !data) throw new Error(error?.message || 'Unable to create story.');
  return mapStoryRow(data as DbRow);
}

export async function deleteCreatorStoryFromFirestore(
  storyId: string,
  _episodeIds: string[]
): Promise<void> {
  requireConfigured();
  await supabase.from('episodes').delete().eq('story_id', storyId);
  const { error } = await supabase.from('stories').delete().eq('id', storyId);
  if (error) throw new Error(error.message);
}

export interface StudioEpisodeFormInput {
  id?: string;
  storyId: string;
  episodeNumber: number;
  title: string;
  titleHi: string;
  description?: string;
  descriptionHi?: string;
  durationSec: number;
  priceCoins: number;
  isEnding?: boolean;
  audioRef?: MediaRef;
  videoMediaRef?: MediaRef | null;
  choicePoint?: EpisodeChoicePoint | null;
}

export async function saveCreatorEpisodeToFirestore(
  form: StudioEpisodeFormInput,
  ownerUid: string,
  totalEpisodesAfter: number,
  storyHasAnyVideo: boolean,
  storyHasAnyChoice: boolean,
  actorRole: UserRole = 'creator'
): Promise<Episode> {
  requireConfigured();
  const nowIso = new Date().toISOString();
  const isEdit = Boolean(form.id);
  const id = form.id?.trim() || `ep-${form.storyId.slice(0, 24)}-${Date.now().toString(36)}`;
  const title = form.title.trim().slice(0, 160);
  const titleHi = (form.titleHi.trim() || title).slice(0, 160);
  const description = (form.description ?? '').trim().slice(0, 600);
  const descriptionHi = ((form.descriptionHi ?? '').trim() || description).slice(0, 600);
  const durationSec = Math.max(10, Math.min(86400, Math.round(form.durationSec || 180)));
  const priceStars = Math.max(0, Math.min(100_000, Math.floor(form.priceCoins || 0)));
  const mediaRef: MediaRef = form.audioRef ?? form.videoMediaRef ?? {
    provider: 'demo',
    id,
    type: 'audio',
  };
  const safeOwnerUid = UUID_REGEX.test(ownerUid) ? ownerUid : null;

  let savedRow: DbRow;

  if (isEdit) {
    const updatePayload: Record<string, unknown> = {
      episode_number: Math.max(1, Math.floor(form.episodeNumber || 1)),
      title,
      title_hi: titleHi,
      description,
      description_hi: descriptionHi,
      duration_sec: durationSec,
      media_ref: mediaRef,
      audio_ref: form.audioRef ?? null,
      video_media_ref: form.videoMediaRef ?? null,
      choice_point: form.choicePoint ?? null,
      is_ending: Boolean(form.isEnding),
      updated_at: nowIso,
    };
    // Only admins may change price_stars after creation (DB trigger guard_episode_price_lock enforces this too)
    if (actorRole === 'admin') {
      updatePayload.price_stars = priceStars;
    }

    const { data, error } = await supabase
      .from('episodes')
      .update(updatePayload)
      .eq('id', id)
      .select('*')
      .single();
    if (error || !data) throw new Error(error?.message || 'Unable to update episode.');
    savedRow = data as DbRow;
  } else {
    const { data, error } = await supabase
      .from('episodes')
      .insert({
        id,
        story_id: form.storyId,
        creator_owner_uid: safeOwnerUid,
        episode_number: Math.max(1, Math.floor(form.episodeNumber || 1)),
        title,
        title_hi: titleHi,
        description,
        description_hi: descriptionHi,
        duration_sec: durationSec,
        price_stars: priceStars,
        media_ref: mediaRef,
        audio_ref: form.audioRef ?? null,
        video_media_ref: form.videoMediaRef ?? null,
        choice_point: form.choicePoint ?? null,
        is_ending: Boolean(form.isEnding),
        is_deleted: false,
        published_at: nowIso,
        created_at: nowIso,
        updated_at: nowIso,
      })
      .select('*')
      .single();
    if (error || !data) throw new Error(error?.message || 'Unable to save episode.');
    savedRow = data as DbRow;
  }

  // Keep parent story episode count and format flags in sync
  const storyPatch: Record<string, unknown> = {
    episode_count: Math.max(0, totalEpisodesAfter),
    is_interactive: storyHasAnyChoice,
    updated_at: nowIso,
  };
  if (storyHasAnyVideo) {
    storyPatch.format = form.audioRef ? 'hybrid' : 'video';
  }
  await supabase.from('stories').update(storyPatch).eq('id', form.storyId);

  return mapEpisodeRow(savedRow);
}

export async function persistReorderedEpisodesToFirestore(
  reordered: Episode[]
): Promise<void> {
  requireConfigured();
  const nowIso = new Date().toISOString();
  await Promise.all(
    reordered.map(async (ep, idx) => {
      const { error } = await supabase
        .from('episodes')
        .update({
          episode_number: ep.episodeNumber || idx + 1,
          updated_at: nowIso,
        })
        .eq('id', ep.id);
      if (error) throw new Error(error.message);
    })
  );
}

export async function deleteCreatorEpisodeFromFirestore(
  storyId: string,
  episodeId: string,
  remainingEpisodes: Episode[]
): Promise<void> {
  requireConfigured();
  const { error } = await supabase.from('episodes').delete().eq('id', episodeId);
  if (error) throw new Error(error.message);

  const renumbered = remainingEpisodes.map((ep, idx) => ({
    ...ep,
    episodeNumber: idx + 1,
  }));
  if (renumbered.length > 0) {
    await persistReorderedEpisodesToFirestore(renumbered);
  }
  await supabase
    .from('stories')
    .update({
      episode_count: renumbered.length,
      updated_at: new Date().toISOString(),
    })
    .eq('id', storyId);
}
