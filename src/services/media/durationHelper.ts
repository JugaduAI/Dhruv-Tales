import type { Episode, ListeningHistoryEntry, PlaybackFormat } from '../../types';

/**
 * Resolves the authoritative initial duration for playback BEFORE media
 * metadata finishes loading from the CDN.
 *
 * CRITICAL (Phase 3.3 Fix):
 * Previously, `useAudioPlayer` preferred `priorHistory.durationSec` over
 * `episode.durationSec`, causing replaced/restored episodes (e.g. 18s -> 24s)
 * to briefly display the old duration until `loadedmetadata` fired.
 *
 * Now:
 * 1. Format-specific authoritative episode duration (`audioDurationSec` / `videoDurationSec`)
 * 2. General authoritative `episode.durationSec`
 * 3. `priorHistory.durationSec` ONLY as a last resort when the episode has no valid duration
 */
export function resolveInitialPlaybackDurationSec(input: {
  episode: Pick<Episode, 'durationSec' | 'audioDurationSec' | 'videoDurationSec'>;
  format: PlaybackFormat;
  priorHistory?: Pick<ListeningHistoryEntry, 'durationSec'> | null;
}): number {
  const formatSpecific =
    input.format === 'video' ? input.episode.videoDurationSec : input.episode.audioDurationSec;
  if (typeof formatSpecific === 'number' && Number.isFinite(formatSpecific) && formatSpecific > 0) {
    return Math.max(1, Math.round(formatSpecific));
  }

  if (
    typeof input.episode.durationSec === 'number' &&
    Number.isFinite(input.episode.durationSec) &&
    input.episode.durationSec > 0
  ) {
    return Math.max(1, Math.round(input.episode.durationSec));
  }

  const priorDur = input.priorHistory?.durationSec;
  if (typeof priorDur === 'number' && Number.isFinite(priorDur) && priorDur > 0) {
    return Math.max(1, Math.round(priorDur));
  }

  return 0;
}

/**
 * Returns a new Episode snapshot after a media version replacement or restoration,
 * keeping audio and video references & durations strictly independent.
 */
export function applyEpisodeMediaVersionUpdate(
  episode: Episode,
  update: {
    category: 'audio' | 'video';
    objectPath: string;
    durationSec?: number | null;
    audioMediaRevision?: number;
    videoMediaRevision?: number;
  }
): Episode {
  const hasExplicitUnknown = update.durationSec === null;
  const cleanDur =
    typeof update.durationSec === 'number' && Number.isFinite(update.durationSec) && update.durationSec > 0
      ? Math.max(1, Math.min(86400, Math.round(update.durationSec)))
      : null;

  const nextRef = {
    provider: 's3' as const,
    id: update.objectPath,
    type: update.category,
  };

  const revisionPatch = {
    ...(typeof update.audioMediaRevision === 'number'
      ? { audioMediaRevision: update.audioMediaRevision }
      : {}),
    ...(typeof update.videoMediaRevision === 'number'
      ? { videoMediaRevision: update.videoMediaRevision }
      : {}),
  };

  if (update.category === 'audio') {
    const nextAudioDur = hasExplicitUnknown ? undefined : (cleanDur ?? episode.audioDurationSec);
    const base: Episode = {
      ...episode,
      ...revisionPatch,
      mediaRef: nextRef,
      audioRef: nextRef,
      durationSec: nextAudioDur ?? episode.videoDurationSec ?? 1,
    };
    if (nextAudioDur !== undefined) {
      base.audioDurationSec = nextAudioDur;
    } else {
      delete base.audioDurationSec;
    }
    return base;
  }

  const nextVideoDur = hasExplicitUnknown ? undefined : (cleanDur ?? episode.videoDurationSec);
  const base: Episode = {
    ...episode,
    ...revisionPatch,
    videoMediaRef: nextRef,
    durationSec: episode.audioDurationSec ? episode.durationSec : (nextVideoDur ?? 1),
  };
  if (nextVideoDur !== undefined) {
    base.videoDurationSec = nextVideoDur;
  } else {
    delete base.videoDurationSec;
  }
  return base;
}
