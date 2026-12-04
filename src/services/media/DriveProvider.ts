import { supabase } from '../../lib/supabase';
import type { Episode, MediaRef, UserProfile } from '../../types';
import { fetchApiJson, resolveApiUrl } from '../api/apiClient';
import { slugify } from '../studio/studioAnalytics';
import {
  buildDirectDrivePlaybackUrl,
  parseBatchEpisodeLines,
} from './driveFallback';
import type {
  MediaPlaybackResolution,
  MediaProvider,
  MediaUploadMetadata,
} from './MediaProvider';

export class DriveMediaError extends Error {
  code?: string;
  status?: number;

  constructor(message: string, code?: string, status?: number) {
    super(message);
    this.name = 'DriveMediaError';
    this.code = code;
    this.status = status;
  }
}

export interface DriveImportResult {
  importedCount: number;
  skippedCount: number;
  mode: 'drive-api' | 'direct-supabase';
  episodes: Episode[];
  message: string;
}

export type DriveFolderImportResult = DriveImportResult;

function extractDriveFolderId(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  if (/^[a-zA-Z0-9_-]{12,120}$/.test(trimmed) && !trimmed.includes('/')) {
    return trimmed;
  }
  const match = trimmed.match(/folders\/([a-zA-Z0-9_-]{10,120})/i);
  if (match?.[1]) return match[1];
  try {
    const url = new URL(trimmed);
    const idParam = url.searchParams.get('id')?.trim();
    if (idParam && /^[a-zA-Z0-9_-]{10,120}$/.test(idParam)) {
      return idParam;
    }
  } catch {
    return null;
  }
  return null;
}

export class DriveProvider implements MediaProvider {
  readonly providerType = 'drive' as const;
  readonly displayName = 'Google Drive Private Stream';
  readonly isImplemented = true;
  readonly isProductionProtected = true;

  async checkAccess(
    _mediaRef: MediaRef,
    user: UserProfile | null,
    episode?: Episode
  ): Promise<boolean> {
    if (!episode) return true;
    if ((episode.priceCoins ?? 0) <= 0) return true;
    return Boolean(user && !user.banned && !user.isDisabled);
  }

  async getPlaybackUrl(
    mediaRef: MediaRef,
    _user: UserProfile | null,
    episode?: Episode
  ): Promise<MediaPlaybackResolution> {
    const format = mediaRef.type === 'video' ? 'video' : 'audio';

    if (!episode?.id) {
      return {
        url: buildDirectDrivePlaybackUrl(mediaRef.id),
        mimeType: format === 'video' ? 'video/mp4' : 'audio/mpeg',
        provider: 'drive',
        isSimulatedMedia: false,
        isProductionProtected: false,
        label: 'Google Drive Direct Fallback',
      };
    }

    const res = await fetchApiJson<{
      ok?: boolean;
      streamUrl?: string;
      url?: string;
      mimeType?: string;
      expiresAt?: number;
      error?: string;
      code?: string;
    }>('/api/media/authorize', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        episodeId: episode.id,
        format,
      }),
    });

    if (res.unreachable) {
      throw new DriveMediaError(
        res.error ||
          'Private Google Drive streaming requires the backend server (/api/media/authorize). Configure your deployment server and Google Drive service account to stream Drive episodes.',
        'api_unreachable',
        res.status
      );
    }

    const rawStreamUrl = res.data?.streamUrl || res.data?.url;
    if (!res.ok || !rawStreamUrl) {
      throw new DriveMediaError(
        res.error || 'Could not authorize playback for this private Google Drive episode.',
        res.code,
        res.status
      );
    }

    const resolvedStreamUrl = rawStreamUrl.startsWith('/')
      ? resolveApiUrl(rawStreamUrl)
      : rawStreamUrl;

    return {
      url: resolvedStreamUrl,
      mimeType: res.data?.mimeType ?? (format === 'video' ? 'video/mp4' : 'audio/mpeg'),
      provider: 'drive',
      isSimulatedMedia: false,
      isProductionProtected: true,
      expiresAt: res.data?.expiresAt,
      label: 'Authorized Private Drive Stream',
    };
  }

  async upload(_file: File, _metadata?: MediaUploadMetadata): Promise<MediaRef> {
    throw new DriveMediaError(
      'Direct browser uploads to Google Drive are not enabled. Upload files to your configured Drive folder and link or import them from Creator Studio.',
      'upload_not_supported'
    );
  }
}

export const DriveMediaProvider = DriveProvider;

export async function importEpisodesFromDriveFolder(params: {
  storyId: string;
  folderUrlOrId: string;
  defaultPriceCoins: number;
}): Promise<DriveImportResult> {
  const folderId = extractDriveFolderId(params.folderUrlOrId);
  if (!folderId) {
    throw new DriveMediaError('Please paste a valid Google Drive folder URL or Folder ID.');
  }

  const res = await fetchApiJson<{
    ok?: boolean;
    importedCount?: number;
    skippedCount?: number;
    episodes?: Episode[];
    message?: string;
    error?: string;
  }>('/api/media/import-folder', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      storyId: params.storyId,
      folderId,
      defaultPriceCoins: params.defaultPriceCoins,
    }),
  });

  if (res.unreachable) {
    throw new DriveMediaError(
      'Automatic Google Drive folder scanning requires the backend server (/api/media/import-folder). Use the "Paste Drive File Links" tab below to import episodes directly into Supabase.',
      'api_unreachable',
      res.status
    );
  }

  if (!res.ok) {
    throw new DriveMediaError(
      res.error || 'Failed to import episodes from Google Drive folder.',
      res.code,
      res.status
    );
  }

  return {
    importedCount: Number(res.data?.importedCount ?? 0),
    skippedCount: Number(res.data?.skippedCount ?? 0),
    mode: 'drive-api',
    episodes: Array.isArray(res.data?.episodes) ? res.data!.episodes : [],
    message: res.data?.message || 'Imported episodes from Google Drive folder.',
  };
}

export async function importEpisodesFromDirectLinks(params: {
  storyId: string;
  ownerUid: string;
  existingEpisodes: Episode[];
  rawLines: string;
  defaultPriceCoins: number;
}): Promise<DriveImportResult> {
  const existingNumbers = params.existingEpisodes.map((ep) => ep.episodeNumber);
  const plan = parseBatchEpisodeLines(params.rawLines, existingNumbers);

  if (plan.groups.length === 0) {
    const firstErr = plan.invalid[0]?.reason || plan.skipped[0]?.reason;
    throw new DriveMediaError(
      firstErr ||
        'No valid Google Drive file links or IDs found. Paste one link per line (e.g. "Episode 1 | https://drive.google.com/file/d/FILE_ID/view").'
    );
  }

  const createdEpisodes: Episode[] = [];
  const rowsToInsert: Record<string, unknown>[] = [];
  const skippedCount = plan.skipped.length;
  let hasVideo = params.existingEpisodes.some(
    (ep) => ep.videoMediaRef?.id || ep.mediaRef.type === 'video'
  );
  const safePriceCoins = Math.max(
    0,
    Math.min(100_000, Math.floor(Number(params.defaultPriceCoins) || 0))
  );
  const nowIso = new Date().toISOString();

  for (const group of plan.groups) {
    const id = `ep-${slugify(params.storyId).slice(0, 20)}-drv-${group.episodeNumber}-${Date.now().toString(36)}-${Math.random()
      .toString(36)
      .slice(2, 5)}`;

    const audioRef: MediaRef = {
      provider: group.audioRef.provider,
      id: group.audioRef.id,
      type: 'audio',
    };
    const videoMediaRef: MediaRef | undefined = group.videoMediaRef
      ? {
          provider: group.videoMediaRef.provider,
          id: group.videoMediaRef.id,
          type: 'video',
        }
      : undefined;

    if (videoMediaRef) {
      hasVideo = true;
    }

    const mediaRef: MediaRef = audioRef;

    rowsToInsert.push({
      id,
      story_id: params.storyId,
      creator_owner_uid: params.ownerUid,
      episode_number: group.episodeNumber,
      title: group.title.slice(0, 160),
      title_hi: group.title.slice(0, 160),
      description: 'Imported from Google Drive.',
      description_hi: 'गूगल ड्राइव से आयातित।',
      duration_sec: 300,
      price_stars: safePriceCoins,
      media_ref: mediaRef,
      audio_ref: audioRef,
      video_media_ref: videoMediaRef ?? null,
      is_ending: false,
      is_deleted: false,
      published_at: nowIso,
      created_at: nowIso,
    });

    createdEpisodes.push({
      id,
      storyId: params.storyId,
      creatorOwnerUid: params.ownerUid,
      episodeNumber: group.episodeNumber,
      title: group.title.slice(0, 160),
      titleHi: group.title.slice(0, 160),
      description: 'Imported from Google Drive.',
      descriptionHi: 'गूगल ड्राइव से आयातित।',
      durationSec: 300,
      priceCoins: safePriceCoins,
      mediaRef,
      audioRef,
      videoMediaRef,
      isEnding: false,
      publishedAt: nowIso,
      createdAt: nowIso,
    });
  }

  const { error: insertErr } = await supabase.from('episodes').insert(rowsToInsert);
  if (insertErr) {
    throw new DriveMediaError(
      insertErr.message || 'Failed to save imported episodes to Supabase.'
    );
  }

  const totalCount = params.existingEpisodes.length + createdEpisodes.length;
  const { error: updateErr } = await supabase
    .from('stories')
    .update({
      episode_count: totalCount,
      format: hasVideo ? 'hybrid' : 'audio',
      updated_at: new Date().toISOString(),
    })
    .eq('id', params.storyId);

  if (updateErr) {
    console.warn('Could not update story episode count after Drive link import:', updateErr);
  }

  return {
    importedCount: createdEpisodes.length,
    skippedCount,
    mode: 'direct-supabase',
    episodes: createdEpisodes,
    message: `Imported ${createdEpisodes.length} Drive episode${createdEpisodes.length === 1 ? '' : 's'}${
      skippedCount > 0 ? ` (${skippedCount} skipped)` : ''
    }.`,
  };
}
