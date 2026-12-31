import type { Episode, ListeningHistoryEntry, MediaDurationState, PlaybackFormat } from '../../types';

function isValidDurationSec(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 86400;
}

function hasAssignedRef(ref: { id?: string | null } | null | undefined): boolean {
  return Boolean(ref && typeof ref.id === 'string' && ref.id.trim().length > 0);
}

/**
 * Resolves the authoritative initial duration for playback BEFORE media
 * metadata finishes loading from the CDN.
 *
 * Phase 3.7.1 rules:
 * 1. Valid format-specific duration (`audioDurationSec` / `videoDurationSec`).
 * 2. If the requested format has explicit provenance state `'unknown'`, return `0`
 *    (NEVER fall back to stale `episode.durationSec` or `priorHistory.durationSec`).
 * 3. Never leak the opposite format's verified duration onto the active format.
 * 4. Trustworthy `'legacy'` (or pre-3.7.1 null-state) rows fall back to `episode.durationSec`.
 * 5. `priorHistory.durationSec` is used ONLY as a last resort for non-unknown legacy rows
 *    when `episode.durationSec` is missing/invalid.
 */
export function resolveInitialPlaybackDurationSec(input: {
  episode: Pick<
    Episode,
    | 'durationSec'
    | 'audioDurationSec'
    | 'videoDurationSec'
    | 'audioDurationState'
    | 'videoDurationState'
  >;
  format: PlaybackFormat;
  priorHistory?: Pick<ListeningHistoryEntry, 'durationSec'> | null;
}): number {
  const audioDur = input.episode.audioDurationSec;
  const videoDur = input.episode.videoDurationSec;
  const audioState: MediaDurationState | undefined = input.episode.audioDurationState;
  const videoState: MediaDurationState | undefined = input.episode.videoDurationState;
  const hasValidAudio = isValidDurationSec(audioDur);
  const hasValidVideo = isValidDurationSec(videoDur);

  if (input.format === 'video') {
    if (hasValidVideo) return Math.max(1, Math.round(videoDur));
    if (videoState === 'unknown') return 0;
    // Never display audio's duration as if it were the verified video duration.
    if (hasValidAudio || audioState === 'unknown') return 0;
  } else {
    if (hasValidAudio) return Math.max(1, Math.round(audioDur));
    if (audioState === 'unknown') return 0;
    // Never display video's duration as if it were the verified audio duration.
    if (hasValidVideo || videoState === 'unknown') return 0;
  }

  if (isValidDurationSec(input.episode.durationSec)) {
    return Math.max(1, Math.round(input.episode.durationSec));
  }

  const priorDur = input.priorHistory?.durationSec;
  if (isValidDurationSec(priorDur)) {
    return Math.max(1, Math.round(priorDur));
  }

  return 0;
}

/**
 * Resolves the honest duration to display on episode cards, rows, and detail sheets.
 * Returns `0` when the primary active format's duration provenance is explicitly `'unknown'`,
 * allowing the UI to render `—` instead of a stale `episodes.duration_sec` fallback.
 */
export function resolveDisplayEpisodeDurationSec(
  episode: Pick<
    Episode,
    | 'durationSec'
    | 'audioDurationSec'
    | 'videoDurationSec'
    | 'audioDurationState'
    | 'videoDurationState'
    | 'audioRef'
    | 'videoMediaRef'
    | 'mediaRef'
  >
): number {
  const hasAudio = hasAssignedRef(episode.audioRef) || (hasAssignedRef(episode.mediaRef) && episode.mediaRef?.type !== 'video');
  const hasVideo = hasAssignedRef(episode.videoMediaRef) || (hasAssignedRef(episode.mediaRef) && episode.mediaRef?.type === 'video');
  const primaryFormat: PlaybackFormat = !hasAudio && hasVideo ? 'video' : 'audio';
  return resolveInitialPlaybackDurationSec({
    episode,
    format: primaryFormat,
  });
}

/**
 * Formats an episode duration or returns an honest unknown placeholder (`—`)
 * when duration is missing, zero, or explicitly unknown.
 */
export function formatEpisodeDurationOrUnknown(
  seconds: number | null | undefined,
  formatFn: (sec: number) => string
): string {
  if (!isValidDurationSec(seconds)) return '—';
  return formatFn(Math.max(1, Math.round(seconds)));
}

/**
 * Clamps playback/seek time safely against NaN, Infinity, negative values,
 * and durations that have not finished loading yet.
 */
export function clampPlaybackPosition(positionSec: number, durationSec: number): number {
  if (!Number.isFinite(positionSec) || positionSec <= 0) return 0;
  if (!Number.isFinite(durationSec) || durationSec <= 0) return positionSec;
  return Math.min(durationSec, Math.max(0, positionSec));
}

/**
 * Returns a new Episode snapshot after a media version replacement or restoration,
 * keeping audio and video references, durations, and provenance states strictly independent.
 */
export function applyEpisodeMediaVersionUpdate(
  episode: Episode,
  update: {
    category: 'audio' | 'video';
    objectPath: string;
    durationSec?: number | null;
    audioDurationState?: MediaDurationState;
    videoDurationState?: MediaDurationState;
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

  const hasAudioSlot =
    hasAssignedRef(episode.audioRef) ||
    (hasAssignedRef(episode.mediaRef) && episode.mediaRef?.type !== 'video');

  if (update.category === 'audio') {
    const nextAudioDur = hasExplicitUnknown ? undefined : (cleanDur ?? episode.audioDurationSec);
    const nextAudioState: MediaDurationState =
      update.audioDurationState ??
      (nextAudioDur !== undefined ? 'verified' : 'unknown');
    const base: Episode = {
      ...episode,
      ...revisionPatch,
      mediaRef: nextRef,
      audioRef: nextRef,
      audioDurationState: nextAudioState,
      // Keep DB CHECK>=1 constraint shape on episode.durationSec while audioDurationState='unknown' prevents stale reads.
      durationSec: nextAudioDur ?? episode.durationSec ?? episode.videoDurationSec ?? 1,
    };
    if (nextAudioDur !== undefined) {
      base.audioDurationSec = nextAudioDur;
    } else {
      delete base.audioDurationSec;
    }
    return base;
  }

  const nextVideoDur = hasExplicitUnknown ? undefined : (cleanDur ?? episode.videoDurationSec);
  const nextVideoState: MediaDurationState =
    update.videoDurationState ??
    (nextVideoDur !== undefined ? 'verified' : 'unknown');
  const isVideoOnly = !hasAudioSlot;
  const base: Episode = {
    ...episode,
    ...revisionPatch,
    videoMediaRef: nextRef,
    videoDurationState: nextVideoState,
    // Primary-format rule: video updates episodes.durationSec ONLY for video-only episodes.
    durationSec: isVideoOnly ? (nextVideoDur ?? episode.durationSec ?? 1) : episode.durationSec,
  };
  if (nextVideoDur !== undefined) {
    base.videoDurationSec = nextVideoDur;
  } else {
    delete base.videoDurationSec;
  }
  return base;
}

export function episodeTimeLabel(ep: Parameters<typeof resolveDisplayEpisodeDurationSec>[0],
  format: (sec: number) => string, lang: string): string {
  const audio = hasAssignedRef(ep.audioRef) || (hasAssignedRef(ep.mediaRef) && ep.mediaRef?.type !== 'video');
  const video = hasAssignedRef(ep.videoMediaRef) || (hasAssignedRef(ep.mediaRef) && ep.mediaRef?.type === 'video');
  if (audio && video) {
    const a = resolveInitialPlaybackDurationSec({episode: ep, format: 'audio'});
    const v = resolveInitialPlaybackDurationSec({episode: ep, format: 'video'});
    if (a !== v) {
      const label = (n: number) => formatEpisodeDurationOrUnknown(n, format);
      return lang === 'hi' ? `ऑडियो ${label(a)} · वीडियो ${label(v)}` : `Audio ${label(a)} · Video ${label(v)}`;
    }
  }
  return formatEpisodeDurationOrUnknown(resolveDisplayEpisodeDurationSec(ep), format);
}
