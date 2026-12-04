import type { VercelRequest, VercelResponse } from '@vercel/node';
import { requireCreator, sendAuthErrorResponse } from '../_lib/auth.js';
import { applyCorsHeaders } from '../_lib/cors.js';
import { isValidId } from '../_lib/dbMappers.js';
import { DriveClientError, listDriveFolderFiles } from '../_lib/driveClient.js';
import { extractDriveFolderId, planFolderImport } from '../_lib/folderParser.js';

interface ImportFolderRequestBody {
  storyId?: unknown;
  folderId?: unknown;
}

function parseBody(req: VercelRequest): ImportFolderRequestBody {
  if (!req.body) return {};
  if (typeof req.body === 'string') {
    try {
      return JSON.parse(req.body) as ImportFolderRequestBody;
    } catch {
      return {};
    }
  }
  return req.body as ImportFolderRequestBody;
}

function slugPart(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
}

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  if (applyCorsHeaders(req, res)) return;
  res.setHeader('Cache-Control', 'private, no-store');

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    res.status(405).json({
      code: 'method_not_allowed',
      error: 'Use POST /api/media/import-folder.',
    });
    return;
  }

  const body = parseBody(req);
  const storyId =
    typeof body.storyId === 'string' && isValidId(body.storyId.trim())
      ? body.storyId.trim()
      : null;
  const folderId =
    typeof body.folderId === 'string' ? extractDriveFolderId(body.folderId) : null;

  if (!storyId) {
    res.status(400).json({
      code: 'invalid_request',
      error: 'Please select a valid story before importing from Google Drive.',
    });
    return;
  }

  if (!folderId) {
    res.status(400).json({
      code: 'invalid_folder_id',
      error: 'Please enter a valid Google Drive folder ID or shared Google Drive folder URL.',
    });
    return;
  }

  try {
    // 1. Require authenticated Creator or Admin
    const auth = await requireCreator(req);
    const { supabase, uid, isAdmin } = auth;

    const { data: storyRow } = await supabase
      .from('stories')
      .select('id, creator_owner_uid')
      .eq('id', storyId)
      .maybeSingle();

    if (!storyRow) {
      res.status(404).json({
        code: 'story_not_found',
        error: 'The selected story could not be found.',
      });
      return;
    }

    const storyOwnerUid = String(storyRow.creator_owner_uid ?? '');
    if (!isAdmin && storyOwnerUid !== uid) {
      res.status(403).json({
        code: 'no_access',
        error: 'You can only import episodes into stories that you own.',
      });
      return;
    }

    // 2. List files in the shared Google Drive folder
    const driveFiles = await listDriveFolderFiles(folderId);

    // 3. Load existing episodes for this story so we never overwrite them
    const { data: existingEps } = await supabase
      .from('episodes')
      .select('episode_number, media_ref, audio_ref, video_media_ref')
      .eq('story_id', storyId);

    const existingList = existingEps ?? [];
    const existingEpisodeNumbers = new Set<number>();
    let storyHasVideo = false;
    let storyHasAudio = false;

    for (const epRow of existingList) {
      const num = Number(epRow.episode_number);
      if (Number.isFinite(num) && num >= 1) {
        existingEpisodeNumbers.add(num);
      }
      const mRef = epRow.media_ref as Record<string, unknown> | null;
      if (epRow.video_media_ref || mRef?.type === 'video') {
        storyHasVideo = true;
      }
      if (epRow.audio_ref || mRef?.type === 'audio') {
        storyHasAudio = true;
      }
    }

    // 4. Parse naming convention EP01_audio.* / EP01_video.* and merge same-episode tracks
    const plan = planFolderImport(driveFiles, existingEpisodeNumbers);

    const created: Array<{
      episodeId: string;
      episodeNumber: number;
      title: string;
      hasAudio: boolean;
      hasVideo: boolean;
      files: string[];
    }> = [];

    if (plan.toCreate.length > 0) {
      const nowIso = new Date().toISOString();
      const ownerForEpisodes = storyOwnerUid || uid;
      const rowsToInsert: Array<Record<string, unknown>> = [];

      for (const item of plan.toCreate) {
        const padded = String(item.episodeNumber).padStart(2, '0');
        const episodeId = `ep-${slugPart(storyId) || 'story'}-drive-${padded}-${Date.now().toString(36).slice(-4)}`;

        const audioRef = item.audioFile
          ? { provider: 'drive' as const, id: item.audioFile.id, type: 'audio' as const }
          : null;
        const videoMediaRef = item.videoFile
          ? { provider: 'drive' as const, id: item.videoFile.id, type: 'video' as const }
          : null;

        const primaryRef = audioRef ?? videoMediaRef;
        if (!primaryRef) continue;

        if (audioRef) storyHasAudio = true;
        if (videoMediaRef) storyHasVideo = true;

        const title = `Episode ${item.episodeNumber} (Draft)`;
        const titleHi = `एपिसोड ${item.episodeNumber} (ड्राफ़्ट)`;

        rowsToInsert.push({
          id: episodeId,
          story_id: storyId,
          creator_owner_uid: ownerForEpisodes,
          episode_number: item.episodeNumber,
          title,
          title_hi: titleHi,
          description:
            'Draft episode imported from Google Drive. Edit title, description, and duration in Creator Studio.',
          description_hi:
            'Google Drive से आयात किया गया ड्राफ़्ट एपिसोड। क्रिएटर स्टूडियो में शीर्षक और अवधि अपडेट करें।',
          duration_sec: item.estimatedDurationSec,
          price_stars: item.episodeNumber <= 2 ? 0 : 10,
          media_ref: primaryRef,
          audio_ref: audioRef,
          video_media_ref: videoMediaRef,
          is_ending: false,
          is_deleted: false,
          published_at: nowIso,
          created_at: nowIso,
          updated_at: nowIso,
        });

        created.push({
          episodeId,
          episodeNumber: item.episodeNumber,
          title,
          hasAudio: Boolean(audioRef),
          hasVideo: Boolean(videoMediaRef),
          files: [item.audioFile?.name, item.videoFile?.name].filter(
            (name): name is string => Boolean(name)
          ),
        });
      }

      if (rowsToInsert.length > 0) {
        const { error: insertErr } = await supabase.from('episodes').insert(rowsToInsert);
        if (insertErr) throw new Error(insertErr.message);

        const nextFormat =
          storyHasAudio && storyHasVideo ? 'hybrid' : storyHasVideo ? 'video' : 'audio';

        await supabase
          .from('stories')
          .update({
            episode_count: existingList.length + rowsToInsert.length,
            format: nextFormat,
            updated_at: nowIso,
          })
          .eq('id', storyId);
      }
    }

    res.status(200).json({
      storyId,
      totalFilesScanned: driveFiles.length,
      created,
      skipped: plan.skipped,
      invalid: plan.invalid,
    });
  } catch (err) {
    if (sendAuthErrorResponse(res, err)) return;
    if (err instanceof DriveClientError) {
      res.status(err.status).json({ code: err.code, error: err.message });
      return;
    }
    console.error('[api/media/import-folder] Unexpected error:', err);
    res.status(500).json({
      code: 'import_error',
      error: 'Unable to import files from Google Drive right now.',
    });
  }
}
