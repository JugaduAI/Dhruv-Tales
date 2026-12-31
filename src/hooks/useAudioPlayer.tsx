import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type {
  DailyUnlockEntry,
  Episode,
  EpisodeChoicePoint,
  EpisodeUnlockRecord,
  InteractiveChoiceOption,
  PlaybackFormat,
  Story,
} from '../types';
import { canAccessEpisode } from '../services/access/episodeAccess';
import {
  getEpisodeFormats,
  resolveEffectiveFormat,
  shouldTriggerChoicePoint,
} from '../services/interactive/storyGraph';
import {
  classifyProviderCategory,
  getMediaProvider,
  invalidatePlaybackUrlCache,
  mediaDiagnostics,
  PlaybackAuthError,
  prefetchMediaPlaybackUrl,
  selectPrimaryPlaybackRef,
  type MediaPlaybackResolution,
} from '../services/media';
import {
  clampPlaybackPosition,
  resolveInitialPlaybackDurationSec,
} from '../services/media/durationHelper';
import {
  isMediaRefUnavailable,
  MEDIA_UNAVAILABLE_MESSAGE,
} from '../utils/mediaAvailability';
import {
  AUTOPLAY_COUNTDOWN_SEC,
  shouldShowAutoPlayCountdown,
} from '../utils/retentionLogic';
import {
  buildProgressScopeId,
  getResumeStartPosition,
  normalizeProgressSnapshot,
  PlaybackProgressCoordinator,
  SEEK_SYNC_DEBOUNCE_MS,
  type ProgressSyncReason,
} from '../services/player/progressSync';
import { resolveAdjacentEpisodeTarget } from '../services/player/episodeWindow';
import {
  fetchEpisodeById,
  fetchEpisodeByNumber,
  fetchNearestEpisode,
} from '../services/supabase/catalogService';
import { useAppData } from './useAuthAndActivity';

export const PLAYBACK_SPEEDS = [0.75, 1, 1.25, 1.5, 1.75, 2] as const;
const AUTOPLAY_STORAGE_KEY = 'dhruv_tales_autoplay_next_v1';

function readStoredAutoPlay(): boolean {
  try {
    const raw = window.localStorage.getItem(AUTOPLAY_STORAGE_KEY);
    if (raw === '0' || raw === 'false') return false;
    return true;
  } catch {
    return true;
  }
}

interface PendingMediaHandoff {
  targetFormat: PlaybackFormat;
  episodeId: string;
  positionSec: number;
  playbackRate: number;
  shouldPlay: boolean;
  url: string;
}

interface AudioPlayerContextValue {
  currentStory: Story | null;
  currentEpisode: Episode | null;
  storyEpisodes: Episode[];
  currentEpisodeIndex: number;
  mediaResolution: MediaPlaybackResolution | null;
  activeFormat: PlaybackFormat;
  canSwitchFormat: boolean;
  hasVideoFormat: boolean;
  activeVideoUrl: string | null;
  isPlaying: boolean;
  isLoadingMedia: boolean;
  currentTime: number;
  duration: number;
  playbackRate: number;
  volume: number;
  isMuted: boolean;
  isExpanded: boolean;
  errorMessage: string | null;
  videoError: string | null;
  activeChoicePoint: EpisodeChoicePoint | null;
  hasPrevious: boolean;
  hasNext: boolean;
  autoPlayEnabled: boolean;
  autoPlayNextEpisode: Episode | null;
  autoPlayRemainingSec: number;
  setAutoPlayEnabled: (enabled: boolean) => void;
  confirmAutoPlayNext: () => Promise<void>;
  cancelAutoPlay: () => void;
  attachVideoElement: (el: HTMLVideoElement | null) => void;
  playEpisode: (
    story: Story,
    episode: Episode,
    customStartSec?: number,
    newlyUnlocked?: DailyUnlockEntry,
    forcedFormat?: PlaybackFormat,
    newlyUnlockedCoin?: EpisodeUnlockRecord,
    options?: { autoExpand?: boolean }
  ) => Promise<void>;
  pausePlayback: () => void;
  playLocalFileForEpisode: (file: File, story: Story, episode: Episode) => Promise<void>;
  switchFormat: (nextFormat: PlaybackFormat) => Promise<void>;
  retryVideoLoad: () => Promise<void>;
  togglePlayPause: () => Promise<void>;
  seekTo: (seconds: number) => void;
  skipBy: (deltaSeconds: number) => void;
  setPlaybackRate: (rate: number) => void;
  cyclePlaybackRate: () => void;
  setVolume: (vol: number) => void;
  toggleMute: () => void;
  playNextEpisode: () => Promise<void>;
  playPreviousEpisode: () => Promise<void>;
  chooseBranchOption: (option: InteractiveChoiceOption) => Promise<void>;
  dismissChoiceAndRewind: () => void;
  openChoicePreview: () => void;
  replayFromChoice: (story: Story, episode: Episode) => Promise<void>;
  setIsExpanded: (expanded: boolean) => void;
  closePlayer: () => void;
  syncEpisodeMediaUpdate: (updatedEpisode: Episode) => void;
}

const AudioPlayerContext = createContext<AudioPlayerContextValue | null>(null);

export const AudioPlayerProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const {
    profile,
    preferredFormat,
    setPreferredFormat,
    episodes,
    upsertEpisodes,
    history,
    dailyUnlocks,
    episodeUnlocks,
    economySettings,
    userChoices,
    saveProgress,
    recordUserChoice,
    pruneStoryChoicesFromEpisode,
  } = useAppData();

  const audioElRef = useRef<HTMLAudioElement | null>(null);
  const videoElRef = useRef<HTMLVideoElement | null>(null);
  const [videoElVersion, setVideoElVersion] = useState(0);

  const lastSavedSecRef = useRef<number>(-10);
  const progressCoordinatorRef = useRef<PlaybackProgressCoordinator>(new PlaybackProgressCoordinator());
  const seekSyncTimerRef = useRef<number | null>(null);
  const profileUidRef = useRef<string | null>(profile?.uid ?? null);
  profileUidRef.current = profile?.uid ?? null;
  const triggeredChoicesRef = useRef<Set<string>>(new Set());
  const pendingHandoffRef = useRef<PendingMediaHandoff | null>(null);
  const mediaExpiresAtRef = useRef<number | null>(null);
  const refreshedExpiredUrlRef = useRef<string | null>(null);
  const isRefreshingSignedUrlRef = useRef<boolean>(false);
  const errorRefreshAttemptsRef = useRef<number>(0);
  const fallbackCandidatesRef = useRef<string[]>([]);
  const candidateIdxRef = useRef<number>(0);
  const playbackLoadSeqRef = useRef<number>(0);
  const playbackAbortRef = useRef<AbortController | null>(null);
  const lastLoadStartMsRef = useRef<number | null>(null);
  const prefetchedNextForEpIdRef = useRef<string | null>(null);
  const nextPrefetchAbortRef = useRef<AbortController | null>(null);

  const [currentStory, setCurrentStory] = useState<Story | null>(null);
  const [currentEpisode, setCurrentEpisode] = useState<Episode | null>(null);
  const [mediaResolution, setMediaResolution] = useState<MediaPlaybackResolution | null>(null);
  const [activeFormat, setActiveFormat] = useState<PlaybackFormat>('audio');
  const [activeVideoUrl, setActiveVideoUrl] = useState<string | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isLoadingMedia, setIsLoadingMedia] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [playbackRate, setPlaybackRateState] = useState<number>(1);
  const [volume, setVolumeState] = useState<number>(0.9);
  const [isMuted, setIsMutedState] = useState<boolean>(false);
  const [isExpanded, setIsExpanded] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [videoError, setVideoError] = useState<string | null>(null);
  const [activeChoicePoint, setActiveChoicePoint] = useState<EpisodeChoicePoint | null>(null);
  const [autoPlayEnabled, setAutoPlayEnabledState] = useState<boolean>(readStoredAutoPlay);
  const [autoPlayNextEpisode, setAutoPlayNextEpisode] = useState<Episode | null>(null);
  const [autoPlayRemainingSec, setAutoPlayRemainingSec] = useState<number>(0);

  // Refs for synchronous reads inside event callbacks & beforeunload
  const activeFormatRef = useRef<PlaybackFormat>('audio');
  const currentStoryRef = useRef<Story | null>(null);
  const currentEpisodeRef = useRef<Episode | null>(null);
  const durationRef = useRef<number>(0);
  const playbackRateRef = useRef<number>(1);
  const volumeRef = useRef<number>(0.9);
  const isMutedRef = useRef<boolean>(false);
  const isPlayingRef = useRef<boolean>(false);
  const isExpandedRef = useRef<boolean>(false);
  const mediaResolutionRef = useRef<MediaPlaybackResolution | null>(null);
  const autoPlayEnabledRef = useRef<boolean>(autoPlayEnabled);
  const autoPlayTimerRef = useRef<number | null>(null);

  activeFormatRef.current = activeFormat;
  currentStoryRef.current = currentStory;
  currentEpisodeRef.current = currentEpisode;
  durationRef.current = duration;
  playbackRateRef.current = playbackRate;
  volumeRef.current = volume;
  isMutedRef.current = isMuted;
  isPlayingRef.current = isPlaying;
  isExpandedRef.current = isExpanded;
  mediaResolutionRef.current = mediaResolution;
  autoPlayEnabledRef.current = autoPlayEnabled;

  const cancelAutoPlay = useCallback(() => {
    if (autoPlayTimerRef.current !== null) {
      window.clearInterval(autoPlayTimerRef.current);
      autoPlayTimerRef.current = null;
    }
    setAutoPlayNextEpisode(null);
    setAutoPlayRemainingSec(0);
  }, []);

  const setAutoPlayEnabled = useCallback(
    (enabled: boolean) => {
      setAutoPlayEnabledState(enabled);
      autoPlayEnabledRef.current = enabled;
      try {
        window.localStorage.setItem(AUTOPLAY_STORAGE_KEY, enabled ? '1' : '0');
      } catch {
        // Ignore storage write errors
      }
      if (!enabled) {
        cancelAutoPlay();
      }
    },
    [cancelAutoPlay]
  );

  useEffect(() => {
    return () => {
      if (autoPlayTimerRef.current !== null) {
        window.clearInterval(autoPlayTimerRef.current);
        autoPlayTimerRef.current = null;
      }
    };
  }, []);

  // Lazy-initialize single HTMLAudioElement instance with metadata preload (no eager full download)
  if (!audioElRef.current && typeof Audio !== 'undefined') {
    audioElRef.current = new Audio();
    audioElRef.current.preload = 'metadata';
  }

  const getActiveMediaElement = useCallback((): HTMLMediaElement | null => {
    return activeFormatRef.current === 'video' ? videoElRef.current : audioElRef.current;
  }, []);

  const tryNextMediaCandidate = useCallback(
    (el: HTMLMediaElement | null, format: PlaybackFormat): boolean => {
      const nextIdx = candidateIdxRef.current + 1;
      const nextUrl = fallbackCandidatesRef.current[nextIdx];
      if (!nextUrl || !el) return false;

      candidateIdxRef.current = nextIdx;
      if (pendingHandoffRef.current) {
        pendingHandoffRef.current = { ...pendingHandoffRef.current, url: nextUrl };
      }
      if (format === 'video') {
        setActiveVideoUrl(nextUrl);
        el.setAttribute('src', nextUrl);
      } else {
        el.src = nextUrl;
      }
      el.load();
      return true;
    },
    []
  );

  const formatInfo = useMemo(() => {
    if (!currentEpisode) {
      return { hasAudio: false, hasVideo: false, canSwitch: false, audioRef: null, videoRef: null };
    }
    return getEpisodeFormats(currentEpisode);
  }, [currentEpisode]);

  const storyEpisodes = useMemo(() => {
    if (!currentStory) return [];
    return episodes
      .filter((e) => e.storyId === currentStory.id)
      .sort((a, b) => a.episodeNumber - b.episodeNumber);
  }, [currentStory, episodes]);

  const currentIdx = useMemo(() => {
    if (!currentEpisode) return -1;
    return storyEpisodes.findIndex((e) => e.id === currentEpisode.id);
  }, [currentEpisode, storyEpisodes]);

  const currentStoryTotalCount = useMemo(() => {
    if (!currentStory) return 0;
    const maxLoaded =
      storyEpisodes.length > 0 ? storyEpisodes[storyEpisodes.length - 1].episodeNumber : 0;
    return Math.max(currentStory.episodeCount || 0, currentEpisode?.episodeNumber ?? 0, maxLoaded);
  }, [currentStory, currentEpisode?.episodeNumber, storyEpisodes]);
  const currentStoryTotalCountRef = useRef<number>(currentStoryTotalCount);
  currentStoryTotalCountRef.current = currentStoryTotalCount;

  const prevTarget = useMemo(
    () =>
      resolveAdjacentEpisodeTarget({
        currentEpisode,
        loadedStoryEpisodes: storyEpisodes,
        totalEpisodesCount: currentStoryTotalCount,
        direction: 'previous',
      }),
    [currentEpisode, storyEpisodes, currentStoryTotalCount]
  );

  const nextTarget = useMemo(
    () =>
      resolveAdjacentEpisodeTarget({
        currentEpisode,
        loadedStoryEpisodes: storyEpisodes,
        totalEpisodesCount: currentStoryTotalCount,
        direction: 'next',
      }),
    [currentEpisode, storyEpisodes, currentStoryTotalCount]
  );

  const hasPrevious = prevTarget.hasTarget;
  const hasNext = useMemo(() => {
    if (!currentEpisode) return false;
    if (currentEpisode.isEnding) return false;
    if (currentEpisode.choicePoint) return true;
    return nextTarget.hasTarget;
  }, [currentEpisode, nextTarget.hasTarget]);
  const storyEpisodesRef = useRef<Episode[]>(storyEpisodes);
  storyEpisodesRef.current = storyEpisodes;
  const currentIdxRef = useRef<number>(currentIdx);
  currentIdxRef.current = currentIdx;

  const resolveAndLoadAdjacentEpisode = useCallback(
    async (
      story: Story,
      episode: Episode,
      direction: 'next' | 'previous'
    ): Promise<Episode | null> => {
      const target = resolveAdjacentEpisodeTarget({
        currentEpisode: episode,
        loadedStoryEpisodes: storyEpisodesRef.current,
        totalEpisodesCount: Math.max(
          story.episodeCount || 0,
          currentStoryTotalCountRef.current,
          episode.episodeNumber
        ),
        direction,
      });
      if (target.episode) return target.episode;
      if (!target.hasTarget) return null;

      let fetched: Episode | null = null;
      if (target.fetchNumber) {
        fetched = await fetchEpisodeByNumber(story.id, target.fetchNumber);
      }
      // Gap fallback: resolve the nearest active episode when an intermediate episode was deleted
      if (!fetched) {
        fetched = await fetchNearestEpisode(story.id, episode.episodeNumber, direction);
      }
      if (fetched) {
        upsertEpisodes([fetched]);
      }
      return fetched;
    },
    [upsertEpisodes]
  );

  // Prefetch next episode ONLY once playback is near the end (<= 30s left or >= 85% progress)
  // for the single active format. Alternate format is never eagerly prefetched.
  const isNearEpisodeEnd =
    isPlaying &&
    duration > 0 &&
    (duration - currentTime <= 30 || currentTime / duration >= 0.85);

  useEffect(() => {
    if (!currentStory || !currentEpisode || !isNearEpisodeEnd) return;
    if (prefetchedNextForEpIdRef.current === currentEpisode.id) return;
    let active = true;
    const controller = new AbortController();
    nextPrefetchAbortRef.current?.abort();
    nextPrefetchAbortRef.current = controller;

    const prefetchNext = async () => {
      const nextEp =
        nextTarget.episode ??
        (nextTarget.hasTarget
          ? await resolveAndLoadAdjacentEpisode(currentStory, currentEpisode, 'next')
          : null);
      if (!active || controller.signal.aborted || !nextEp) return;
      if (isMediaRefUnavailable(nextEp.mediaRef) && !nextEp.audioRef && !nextEp.videoMediaRef) {
        return;
      }
      const access = canAccessEpisode(profile, nextEp, {
        story: currentStory,
        episodeUnlocks,
        dailyUnlocks,
        economySettings,
      });
      if (!access.allowed) return;
      const nextFormats = getEpisodeFormats(nextEp);
      const preferredRef = selectPrimaryPlaybackRef(nextFormats, activeFormat, nextEp.mediaRef);
      if (!preferredRef) return;
      prefetchedNextForEpIdRef.current = currentEpisode.id;
      void prefetchMediaPlaybackUrl(preferredRef, profile, nextEp, {
        signal: controller.signal,
      });
    };

    void prefetchNext();
    return () => {
      active = false;
      controller.abort();
      if (nextPrefetchAbortRef.current === controller) {
        nextPrefetchAbortRef.current = null;
      }
    };
  }, [
    isNearEpisodeEnd,
    currentStory,
    currentEpisode,
    nextTarget.episode,
    nextTarget.hasTarget,
    nextTarget.fetchNumber,
    activeFormat,
    profile,
    episodeUnlocks,
    dailyUnlocks,
    economySettings,
    resolveAndLoadAdjacentEpisode,
  ]);

  const persistProgress = useCallback(
    (
      posSec: number,
      durSec: number,
      completed = false,
      reason: ProgressSyncReason = completed ? 'completed' : 'pause'
    ) => {
      const story = currentStoryRef.current;
      const episode = currentEpisodeRef.current;
      if (!story || !episode) return;

      // Never fabricate completion when media duration is unknown/invalid
      if (reason === 'completed' && !(Number.isFinite(durSec) && durSec > 0 && durSec <= 86_400)) {
        return;
      }

      const scopeId = buildProgressScopeId(profileUidRef.current);
      const effectiveCompletedInput =
        reason === 'replay_start'
          ? false
          : completed || progressCoordinatorRef.current.isEpisodeCompleted(scopeId, episode.id);
      const snapshot = normalizeProgressSnapshot({
        scopeId,
        storyId: story.id,
        storyOwnerUid: story.creatorOwnerUid,
        episodeId: episode.id,
        episodeNumber: episode.episodeNumber,
        positionSec: posSec,
        durationSec:
          durSec > 0
            ? durSec
            : resolveInitialPlaybackDurationSec({
                episode,
                format: activeFormatRef.current === 'video' ? 'video' : 'audio',
              }),
        completed: effectiveCompletedInput,
        attemptId: progressCoordinatorRef.current.getAttemptId(episode.id),
      });

      const decision = progressCoordinatorRef.current.evaluate(snapshot, reason);
      if (!decision.saveLocal && !decision.syncCloud) {
        return;
      }

      const seq = progressCoordinatorRef.current.nextWriteSeq();
      void saveProgress(
        {
          storyId: snapshot.storyId,
          storyOwnerUid: snapshot.storyOwnerUid,
          episodeId: snapshot.episodeId,
          episodeNumber: snapshot.episodeNumber,
          positionSec: snapshot.positionSec,
          durationSec: snapshot.durationSec,
          completed: decision.effectiveCompleted,
        },
        {
          syncCloud: decision.syncCloud,
          attemptId: decision.attemptId,
          writeSeq: seq,
          scopeId,
          isReplay: reason === 'replay_start',
        }
      ).then((cloudOk) => {
        if (decision.syncCloud && !cloudOk) {
          progressCoordinatorRef.current.markCloudFailed(decision.snapshotKey);
        }
        progressCoordinatorRef.current.markWriteCompleted(seq);
      });
    },
    [saveProgress]
  );

  // Reset progress coordinator whenever signed-in user changes
  useEffect(() => {
    const scopeId = buildProgressScopeId(profile?.uid);
    progressCoordinatorRef.current.setScope(scopeId);
  }, [profile?.uid]);

  // Seed hydrated completion state into the coordinator without issuing any write
  // (only for episodes not already promoted to an explicit replay attempt in this session)
  useEffect(() => {
    const scopeId = buildProgressScopeId(profile?.uid);
    for (const item of history) {
      if (item.completed && progressCoordinatorRef.current.getAttemptId(item.episodeId) === 1) {
        progressCoordinatorRef.current.seedEpisodeCompleted(
          scopeId,
          item.episodeId,
          item.durationSec,
          item.updatedAt
        );
      }
    }
  }, [history, profile?.uid]);

  // Clear pending seek debounce timer on unmount
  useEffect(() => {
    return () => {
      if (seekSyncTimerRef.current !== null) {
        window.clearTimeout(seekSyncTimerRef.current);
        seekSyncTimerRef.current = null;
      }
    };
  }, []);

  const applyPendingHandoff = useCallback((el: HTMLMediaElement, expectedFormat: PlaybackFormat) => {
    const handoff = pendingHandoffRef.current;
    if (!handoff || handoff.targetFormat !== expectedFormat) return;
    if (currentEpisodeRef.current?.id !== handoff.episodeId) {
      pendingHandoffRef.current = null;
      return;
    }
    if (el.readyState < 1) return;

    pendingHandoffRef.current = null;

    const elDur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : durationRef.current;
    const safeMax = elDur > 0.5 ? elDur - 0.25 : handoff.positionSec;
    const targetPos = Math.max(0, Math.min(safeMax, handoff.positionSec));

    el.playbackRate = handoff.playbackRate;
    el.volume = isMutedRef.current ? 0 : volumeRef.current;
    el.muted = isMutedRef.current;

    try {
      el.currentTime = targetPos;
    } catch {
      // Some engines ignore currentTime before SEEKABLE; fallback state stays accurate
    }

    setPlaybackRateState(handoff.playbackRate);
    playbackRateRef.current = handoff.playbackRate;
    setCurrentTime(targetPos);
    if (Number.isFinite(el.duration) && el.duration > 0) {
      setDuration(el.duration);
    }
    setIsLoadingMedia(false);
    setVideoError(null);

    if (handoff.shouldPlay) {
      void el
        .play()
        .then(() => {
          el.playbackRate = handoff.playbackRate;
          setIsPlaying(true);
        })
        .catch((err) => {
          setIsPlaying(false);
          const errName = err instanceof Error ? err.name : '';
          const errMsg = err instanceof Error ? err.message : '';
          if (errName === 'NotSupportedError' || /no supported source/i.test(errMsg)) {
            tryNextMediaCandidate(el, expectedFormat);
          }
        });
    } else {
      el.pause();
      setIsPlaying(false);
    }
  }, [tryNextMediaCandidate]);

  const attachVideoElement = useCallback(
    (el: HTMLVideoElement | null) => {
      if (videoElRef.current === el) return;
      videoElRef.current = el;
      setVideoElVersion((v) => v + 1);
      if (el) {
        el.volume = isMutedRef.current ? 0 : volumeRef.current;
        el.muted = isMutedRef.current;
        el.playbackRate = playbackRateRef.current;
        if (el.readyState >= 1) {
          applyPendingHandoff(el, 'video');
        }
      }
    },
    [applyPendingHandoff]
  );

  const triggerChoiceOverlayForEpisode = useCallback(
    (episode: Episode, mediaEl: HTMLMediaElement | null) => {
      if (!episode.choicePoint) return;
      triggeredChoicesRef.current.add(episode.choicePoint.id);
      if (mediaEl) {
        mediaEl.pause();
        persistProgress(mediaEl.currentTime, mediaEl.duration || durationRef.current, false);
      }
      setIsPlaying(false);
      setActiveChoicePoint(episode.choicePoint);
      setIsExpanded(true);
    },
    [persistProgress]
  );

  const loadMediaForEpisode = useCallback(
    async (
      story: Story,
      episode: Episode,
      targetFormat: PlaybackFormat,
      startSec: number,
      rate: number,
      shouldAutoPlay: boolean,
      initialDurationSec?: number,
      isRefreshRetry = false
    ) => {
      // Cancel any superseded in-flight playback authorization request
      const loadSeq = playbackLoadSeqRef.current + 1;
      playbackLoadSeqRef.current = loadSeq;
      playbackAbortRef.current?.abort();
      const abortController = new AbortController();
      playbackAbortRef.current = abortController;
      if (!isRefreshRetry) {
        prefetchedNextForEpIdRef.current = null;
      }
      lastLoadStartMsRef.current = typeof performance !== 'undefined' ? performance.now() : Date.now();

      const formats = getEpisodeFormats(episode);
      const mediaRef = selectPrimaryPlaybackRef(formats, targetFormat, episode.mediaRef) ?? episode.mediaRef;

      setIsLoadingMedia(true);
      setErrorMessage(null);
      setVideoError(null);

      // Pause both elements before loading the target stream
      audioElRef.current?.pause();
      videoElRef.current?.pause();

      if (isMediaRefUnavailable(mediaRef)) {
        fallbackCandidatesRef.current = [];
        candidateIdxRef.current = 0;
        pendingHandoffRef.current = null;
        mediaExpiresAtRef.current = null;
        setActiveVideoUrl(null);
        audioElRef.current?.removeAttribute('src');
        videoElRef.current?.removeAttribute('src');
        setActiveFormat(targetFormat);
        activeFormatRef.current = targetFormat;
        setIsLoadingMedia(false);
        setIsPlaying(false);
        if (targetFormat === 'video') {
          setVideoError(MEDIA_UNAVAILABLE_MESSAGE);
        } else {
          setErrorMessage(MEDIA_UNAVAILABLE_MESSAGE);
        }
        return;
      }

      if (isRefreshRetry) {
        invalidatePlaybackUrlCache(episode.id, targetFormat);
        mediaDiagnostics.recordRetry(targetFormat, 'other');
      }

      const provider = getMediaProvider(mediaRef.provider);
      let resolution: MediaPlaybackResolution;
      try {
        resolution =
          mediaRef.provider === 's3'
            ? await (provider as {
                getPlaybackUrl: (
                  ref: typeof mediaRef,
                  u: typeof profile,
                  ep?: Episode,
                  opts?: { forceRefresh?: boolean; signal?: AbortSignal }
                ) => Promise<MediaPlaybackResolution>;
              }).getPlaybackUrl(mediaRef, profile, episode, {
                forceRefresh: isRefreshRetry,
                signal: abortController.signal,
              })
            : await provider.getPlaybackUrl(mediaRef, profile, episode);
      } catch (err) {
        if (
          playbackLoadSeqRef.current !== loadSeq ||
          abortController.signal.aborted ||
          (err instanceof PlaybackAuthError && err.code === 'aborted')
        ) {
          return;
        }
        setIsLoadingMedia(false);
        setIsPlaying(false);
        const message =
          err instanceof PlaybackAuthError && err.code === 'missing'
            ? MEDIA_UNAVAILABLE_MESSAGE
            : err instanceof Error
              ? err.message
              : 'Unable to load this episode right now.';
        if (targetFormat === 'video') {
          setVideoError(message);
        } else {
          setErrorMessage(message);
        }
        if (isRefreshRetry) {
          throw err;
        }
        return;
      }

      // Discard stale async responses if user switched episode/format while authorizing
      if (playbackLoadSeqRef.current !== loadSeq || abortController.signal.aborted) {
        return;
      }
      if (playbackAbortRef.current === abortController) {
        playbackAbortRef.current = null;
      }

      setMediaResolution(resolution);
      mediaResolutionRef.current = resolution;
      mediaExpiresAtRef.current = resolution.expiresAt ?? null;
      if (!isRefreshRetry) {
        refreshedExpiredUrlRef.current = null;
        errorRefreshAttemptsRef.current = 0;
      }

      const candidateSet = new Set<string>();
      if (resolution.url) candidateSet.add(resolution.url);
      for (const fallback of resolution.fallbackUrls ?? []) {
        if (fallback) candidateSet.add(fallback);
      }
      fallbackCandidatesRef.current = Array.from(candidateSet);
      candidateIdxRef.current = 0;

      const effectiveInitialDuration =
        typeof initialDurationSec === 'number' &&
        Number.isFinite(initialDurationSec) &&
        initialDurationSec > 0
          ? initialDurationSec
          : resolveInitialPlaybackDurationSec({ episode, format: targetFormat });

      const handoff: PendingMediaHandoff = {
        targetFormat,
        episodeId: episode.id,
        positionSec: startSec,
        playbackRate: rate,
        shouldPlay: shouldAutoPlay,
        url: resolution.url,
      };
      pendingHandoffRef.current = handoff;

      setActiveFormat(targetFormat);
      activeFormatRef.current = targetFormat;
      setCurrentTime(startSec);
      setDuration(effectiveInitialDuration);
      durationRef.current = effectiveInitialDuration;
      lastSavedSecRef.current = startSec;

      if (targetFormat === 'video') {
        setActiveVideoUrl(resolution.url);
        const video = videoElRef.current;
        if (video) {
          const currentAttrSrc = video.getAttribute('src');
          if (currentAttrSrc !== resolution.url) {
            video.setAttribute('src', resolution.url);
            video.load();
          } else if (video.readyState >= 1) {
            applyPendingHandoff(video, 'video');
          }
        }
      } else {
        setActiveVideoUrl(null);
        const audio = audioElRef.current;
        if (audio) {
          audio.src = resolution.url;
          audio.playbackRate = rate;
          audio.volume = isMutedRef.current ? 0 : volumeRef.current;
          audio.muted = isMutedRef.current;
          audio.load();
          if (audio.readyState >= 1) {
            applyPendingHandoff(audio, 'audio');
          }
        }
      }

      persistProgress(startSec, effectiveInitialDuration, false);
    },
    [profile, persistProgress, applyPendingHandoff]
  );

  const isSignedUrlExpiringSoon = useCallback((bufferMs = 20_000): boolean => {
    const exp = mediaExpiresAtRef.current;
    if (!exp) return false;
    return Date.now() + bufferMs >= exp;
  }, []);

  const refreshSignedStreamIfNeeded = useCallback(
    async (options: { force?: boolean; targetPos?: number; shouldPlay?: boolean } = {}): Promise<boolean> => {
      const story = currentStoryRef.current;
      const episode = currentEpisodeRef.current;
      if (!story || !episode) return false;

      const format = activeFormatRef.current;
      const formats = getEpisodeFormats(episode);
      const activeRef =
        format === 'video' && formats.videoRef
          ? formats.videoRef
          : formats.audioRef ?? episode.mediaRef;

      const el = getActiveMediaElement();
      const currentUrl = el?.getAttribute('src') ?? el?.src ?? '';
      const isSignedStream =
        activeRef.provider === 's3' ||
        currentUrl.includes('/api/media/proxy') ||
        currentUrl.includes('/api/storage/stream');
      if (!isSignedStream) return false;
      if (!options.force && !isSignedUrlExpiringSoon()) return false;
      if (isRefreshingSignedUrlRef.current) return true;
      if (options.force && (errorRefreshAttemptsRef.current >= 1 || (currentUrl && refreshedExpiredUrlRef.current === currentUrl))) {
        return false;
      }

      isRefreshingSignedUrlRef.current = true;
      if (options.force) {
        errorRefreshAttemptsRef.current += 1;
      }
      if (currentUrl) {
        refreshedExpiredUrlRef.current = currentUrl;
      }

      const pos =
        typeof options.targetPos === 'number'
          ? options.targetPos
          : el && Number.isFinite(el.currentTime)
            ? el.currentTime
            : currentTime;
      const shouldPlay =
        typeof options.shouldPlay === 'boolean' ? options.shouldPlay : isPlayingRef.current;

      try {
        await loadMediaForEpisode(
          story,
          episode,
          format,
          pos,
          playbackRateRef.current,
          shouldPlay,
          durationRef.current ||
            resolveInitialPlaybackDurationSec({
              episode,
              format,
            }),
          true
        );
        return true;
      } catch (err) {
        if (err instanceof PlaybackAuthError && err.code === 'aborted') {
          return false;
        }
        const msg =
          err instanceof PlaybackAuthError && err.code === 'missing'
            ? MEDIA_UNAVAILABLE_MESSAGE
            : err instanceof Error
              ? err.message
              : 'Unable to refresh media authorization.';
        setIsLoadingMedia(false);
        setIsPlaying(false);
        if (format === 'video') {
          setVideoError(msg);
        } else {
          setErrorMessage(msg);
        }
        return false;
      } finally {
        isRefreshingSignedUrlRef.current = false;
      }
    },
    [currentTime, getActiveMediaElement, isSignedUrlExpiringSoon, loadMediaForEpisode]
  );

  const playEpisode = useCallback(
    async (
      story: Story,
      episode: Episode,
      customStartSec?: number,
      newlyUnlocked?: DailyUnlockEntry,
      forcedFormat?: PlaybackFormat,
      newlyUnlockedCoin?: EpisodeUnlockRecord,
      options?: { autoExpand?: boolean }
    ) => {
      setErrorMessage(null);
      setVideoError(null);
      setActiveChoicePoint(null);

      const effectiveDailyUnlocks = newlyUnlocked ? [...dailyUnlocks, newlyUnlocked] : dailyUnlocks;
      const effectiveCoinUnlocks = newlyUnlockedCoin
        ? [...episodeUnlocks, newlyUnlockedCoin]
        : episodeUnlocks;
      const access = canAccessEpisode(profile, episode, {
        story,
        episodeUnlocks: effectiveCoinUnlocks,
        dailyUnlocks: effectiveDailyUnlocks,
        economySettings,
      });
      if (!access.allowed) {
        setErrorMessage(
          `This episode requires ${access.effectivePriceCoins} Stars to unlock permanently.`
        );
        return;
      }

      // Reset triggered choice marker for this episode so re-listening can trigger its choice again
      if (episode.choicePoint) {
        triggeredChoicesRef.current.delete(episode.choicePoint.id);
      }
      // Cancel any pending debounced seek sync from the previous episode before switching refs
      if (seekSyncTimerRef.current !== null) {
        window.clearTimeout(seekSyncTimerRef.current);
        seekSyncTimerRef.current = null;
      }
      cancelAutoPlay();

      setCurrentStory(story);
      setCurrentEpisode(episode);
      currentStoryRef.current = story;
      currentEpisodeRef.current = episode;

      const resolvedFormat = forcedFormat
        ? resolveEffectiveFormat(episode, forcedFormat)
        : resolveEffectiveFormat(episode, preferredFormat);

      const shouldAutoExpand =
        typeof options?.autoExpand === 'boolean' ? options.autoExpand : true;
      if (shouldAutoExpand || resolvedFormat === 'video') {
        setIsExpanded(true);
      }

      const prior = history.find((h) => h.episodeId === episode.id);
      const resumeAt = getResumeStartPosition(prior, customStartSec);
      const initialDurationSec = resolveInitialPlaybackDurationSec({
        episode,
        format: resolvedFormat,
        priorHistory: prior,
      });

      // Establish a new monotonic playback attempt ONLY for intentional replay of a completed episode
      const scopeId = buildProgressScopeId(profileUidRef.current);
      const wasCompleted =
        Boolean(prior?.completed) ||
        progressCoordinatorRef.current.isEpisodeCompleted(scopeId, episode.id);
      const isIntentionalReplay =
        wasCompleted &&
        (customStartSec === 0 || resumeAt === 0 || (typeof customStartSec === 'number' && customStartSec < Math.max(1, initialDurationSec - 1)));
      if (isIntentionalReplay) {
        lastSavedSecRef.current = resumeAt;
        persistProgress(resumeAt, initialDurationSec || 1, false, 'replay_start');
      }

      try {
        await loadMediaForEpisode(
          story,
          episode,
          resolvedFormat,
          resumeAt,
          playbackRateRef.current,
          true,
          initialDurationSec
        );
      } catch (err) {
        setIsLoadingMedia(false);
        setErrorMessage(err instanceof Error ? err.message : 'Unable to resolve media stream.');
      }
    },
    [
      cancelAutoPlay,
      dailyUnlocks,
      episodeUnlocks,
      economySettings,
      profile,
      preferredFormat,
      history,
      loadMediaForEpisode,
      persistProgress,
    ]
  );

  const switchFormat = useCallback(
    async (nextFormat: PlaybackFormat) => {
      const story = currentStoryRef.current;
      const episode = currentEpisodeRef.current;
      if (!story || !episode) return;

      const formats = getEpisodeFormats(episode);
      if (!formats.canSwitch) return;
      if (nextFormat === activeFormatRef.current && !videoError) return;

      const outgoing = getActiveMediaElement();
      const outgoingHasMedia = Boolean(outgoing && outgoing.readyState >= 1);
      const preservedPos =
        outgoingHasMedia && outgoing && Number.isFinite(outgoing.currentTime)
          ? outgoing.currentTime
          : currentTime;
      const preservedRate =
        outgoingHasMedia && outgoing && Number.isFinite(outgoing.playbackRate) && outgoing.playbackRate > 0
          ? outgoing.playbackRate
          : playbackRateRef.current;
      const preservedPlaying = outgoingHasMedia && outgoing ? !outgoing.paused : isPlayingRef.current;

      // Persist user's preferred format to their profile (Supabase or guest storage)
      void setPreferredFormat(nextFormat);

      if (nextFormat === 'video') {
        setIsExpanded(true);
      }

      try {
        await loadMediaForEpisode(
          story,
          episode,
          nextFormat,
          preservedPos,
          preservedRate,
          preservedPlaying
        );
      } catch (err) {
        setIsLoadingMedia(false);
        if (nextFormat === 'video') {
          setVideoError(err instanceof Error ? err.message : 'Video stream could not be loaded.');
        } else {
          setErrorMessage(err instanceof Error ? err.message : 'Audio stream could not be loaded.');
        }
      }
    },
    [currentTime, getActiveMediaElement, loadMediaForEpisode, setPreferredFormat, videoError]
  );

  const retryVideoLoad = useCallback(async () => {
    const story = currentStoryRef.current;
    const episode = currentEpisodeRef.current;
    if (!story || !episode) return;
    setVideoError(null);
    await loadMediaForEpisode(
      story,
      episode,
      'video',
      currentTime,
      playbackRateRef.current,
      isPlayingRef.current
    );
  }, [currentTime, loadMediaForEpisode]);

  const playLocalFileForEpisode = useCallback(
    async (file: File, story: Story, episode: Episode) => {
      setErrorMessage(null);
      setIsLoadingMedia(true);
      try {
        const demoProvider = getMediaProvider('demo');
        const uploadedRef = await demoProvider.upload(file, {
          storyId: story.id,
          episodeId: episode.id,
          title: episode.title,
        });
        const isVideo = uploadedRef.type === 'video';
        const patchedEpisode: Episode = {
          ...episode,
          priceCoins: 0,
          mediaRef: isVideo ? episode.mediaRef : uploadedRef,
          audioRef: isVideo ? episode.audioRef ?? episode.mediaRef : uploadedRef,
          videoMediaRef: isVideo ? uploadedRef : episode.videoMediaRef,
        };
        await playEpisode(story, patchedEpisode, 0, undefined, isVideo ? 'video' : 'audio');
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : 'Could not load local media file.');
      } finally {
        setIsLoadingMedia(false);
      }
    },
    [playEpisode]
  );

  const pausePlayback = useCallback(() => {
    const el = getActiveMediaElement();
    if (el && !el.paused) {
      el.pause();
      const scopeId = buildProgressScopeId(profileUidRef.current);
      const ep = currentEpisodeRef.current;
      const isCompleted = ep ? progressCoordinatorRef.current.isEpisodeCompleted(scopeId, ep.id) : false;
      persistProgress(el.currentTime, el.duration || durationRef.current, isCompleted, 'pause');
    }
    audioElRef.current?.pause();
    videoElRef.current?.pause();
    setIsPlaying(false);
  }, [getActiveMediaElement, persistProgress]);

  const togglePlayPause = useCallback(async () => {
    if (activeChoicePoint) return;
    const el = getActiveMediaElement();
    if (!el || !currentEpisodeRef.current) return;

    if (!el.paused) {
      el.pause();
      setIsPlaying(false);
      const scopeId = buildProgressScopeId(profileUidRef.current);
      const isCompleted = progressCoordinatorRef.current.isEpisodeCompleted(
        scopeId,
        currentEpisodeRef.current.id
      );
      persistProgress(el.currentTime, el.duration || durationRef.current, isCompleted, 'pause');
    } else {
      if (isSignedUrlExpiringSoon()) {
        await refreshSignedStreamIfNeeded({
          force: false,
          targetPos: Number.isFinite(el.currentTime) ? el.currentTime : currentTime,
          shouldPlay: true,
        });
        return;
      }
      try {
        await el.play();
        setIsPlaying(true);
      } catch (err) {
        const errName = err instanceof Error ? err.name : '';
        const errMsg = err instanceof Error ? err.message : '';
        if (errName === 'NotSupportedError' || /no supported source/i.test(errMsg)) {
          if (tryNextMediaCandidate(el, activeFormatRef.current)) {
            return;
          }
          setErrorMessage(
            'This episode media link could not be decoded. Make sure the file is shared as "Anyone with the link" or attach a direct HTTPS audio/video URL in Creator Studio.'
          );
          return;
        }
        if (errName === 'NotAllowedError') {
          setErrorMessage('Tap Play again to start audio in your browser.');
          return;
        }
        setErrorMessage('Playback could not start right now. Please try again.');
      }
    }
  }, [
    activeChoicePoint,
    currentTime,
    getActiveMediaElement,
    isSignedUrlExpiringSoon,
    persistProgress,
    refreshSignedStreamIfNeeded,
    tryNextMediaCandidate,
  ]);

  const seekTo = useCallback(
    (seconds: number) => {
      const el = getActiveMediaElement();
      const maxDur =
        el && Number.isFinite(el.duration) && el.duration > 0 ? el.duration : durationRef.current;
      const clamped = Math.max(0, Math.min(maxDur || 0, seconds));

      const scopeId = buildProgressScopeId(profileUidRef.current);
      const activeEp = currentEpisodeRef.current;
      const isEpCompleted = activeEp
        ? progressCoordinatorRef.current.isEpisodeCompleted(scopeId, activeEp.id)
        : false;

      if (isSignedUrlExpiringSoon(5_000)) {
        setCurrentTime(clamped);
        lastSavedSecRef.current = clamped;
        persistProgress(clamped, maxDur, isEpCompleted, 'seek');
        void refreshSignedStreamIfNeeded({
          force: false,
          targetPos: clamped,
          shouldPlay: isPlayingRef.current,
        });
        return;
      }

      if (el) {
        try {
          el.currentTime = clamped;
        } catch {
          // ignore if not yet seekable
        }
      }
      setCurrentTime(clamped);
      lastSavedSecRef.current = clamped;
      // Save local immediately, debounce cloud sync across rapid scrubbing/seeks (never downgrade completed)
      if (currentStoryRef.current && activeEp && !isEpCompleted) {
        const attemptId = progressCoordinatorRef.current.getAttemptId(activeEp.id);
        const seq = progressCoordinatorRef.current.nextWriteSeq();
        void saveProgress(
          {
            storyId: currentStoryRef.current.id,
            storyOwnerUid: currentStoryRef.current.creatorOwnerUid,
            episodeId: activeEp.id,
            episodeNumber: activeEp.episodeNumber,
            positionSec: Math.round(clamped),
            durationSec: Math.max(1, Math.round(maxDur || activeEp.durationSec || 1)),
            completed: false,
          },
          { syncCloud: false, attemptId, writeSeq: seq, scopeId }
        );
      }
      if (seekSyncTimerRef.current !== null) {
        window.clearTimeout(seekSyncTimerRef.current);
      }
      seekSyncTimerRef.current = window.setTimeout(() => {
        seekSyncTimerRef.current = null;
        const latestEp = currentEpisodeRef.current;
        const latestCompleted = latestEp
          ? progressCoordinatorRef.current.isEpisodeCompleted(
              buildProgressScopeId(profileUidRef.current),
              latestEp.id
            )
          : false;
        persistProgress(clamped, maxDur, latestCompleted, 'seek');
      }, SEEK_SYNC_DEBOUNCE_MS);

      // Check if seeking directly into/past a choice point should open it
      const ep = currentEpisodeRef.current;
      const alreadyTriggeredId =
        ep?.choicePoint && triggeredChoicesRef.current.has(ep.choicePoint.id) ? ep.id : null;
      if (ep && shouldTriggerChoicePoint(ep, clamped, maxDur, alreadyTriggeredId)) {
        triggerChoiceOverlayForEpisode(ep, el);
      }
    },
    [
      getActiveMediaElement,
      isSignedUrlExpiringSoon,
      persistProgress,
      refreshSignedStreamIfNeeded,
      saveProgress,
      triggerChoiceOverlayForEpisode,
    ]
  );

  const skipBy = useCallback(
    (deltaSeconds: number) => {
      const el = getActiveMediaElement();
      const base = el && Number.isFinite(el.currentTime) ? el.currentTime : currentTime;
      seekTo(base + deltaSeconds);
    },
    [currentTime, getActiveMediaElement, seekTo]
  );

  const setPlaybackRate = useCallback((rate: number) => {
    setPlaybackRateState(rate);
    playbackRateRef.current = rate;
    if (audioElRef.current) audioElRef.current.playbackRate = rate;
    if (videoElRef.current) videoElRef.current.playbackRate = rate;
  }, []);

  const cyclePlaybackRate = useCallback(() => {
    const idx = PLAYBACK_SPEEDS.indexOf(playbackRate as (typeof PLAYBACK_SPEEDS)[number]);
    const next = PLAYBACK_SPEEDS[(idx + 1) % PLAYBACK_SPEEDS.length];
    setPlaybackRate(next);
  }, [playbackRate, setPlaybackRate]);

  const setVolume = useCallback((vol: number) => {
    const clamped = Math.max(0, Math.min(1, vol));
    setVolumeState(clamped);
    volumeRef.current = clamped;
    const mutedNow = clamped === 0;
    setIsMutedState(mutedNow);
    isMutedRef.current = mutedNow;
    if (audioElRef.current) {
      audioElRef.current.volume = clamped;
      audioElRef.current.muted = mutedNow;
    }
    if (videoElRef.current) {
      videoElRef.current.volume = clamped;
      videoElRef.current.muted = mutedNow;
    }
  }, []);

  const toggleMute = useCallback(() => {
    const nextMuted = !isMutedRef.current;
    setIsMutedState(nextMuted);
    isMutedRef.current = nextMuted;
    if (audioElRef.current) audioElRef.current.muted = nextMuted;
    if (videoElRef.current) videoElRef.current.muted = nextMuted;
  }, []);

  const chooseBranchOption = useCallback(
    async (option: InteractiveChoiceOption) => {
      const story = currentStoryRef.current;
      const episode = currentEpisodeRef.current;
      if (!story || !episode) return;

      await recordUserChoice({
        storyId: story.id,
        episodeId: episode.id,
        choicePointId: episode.choicePoint?.id ?? `cp-${episode.id}`,
        optionId: option.id,
        optionLabelEn: option.labelEn,
        optionLabelHi: option.labelHi,
        nextEpisodeId: option.nextEpisodeId,
      });

      // Mark current episode completed as the user advances to the chosen branch
      const branchDur =
        durationRef.current ||
        resolveInitialPlaybackDurationSec({
          episode,
          format: activeFormatRef.current === 'video' ? 'video' : 'audio',
        });
      persistProgress(branchDur, branchDur, true, 'completed');
      setActiveChoicePoint(null);

      let nextEp = episodes.find(
        (e) => e.storyId === story.id && e.id === option.nextEpisodeId
      );
      if (!nextEp) {
        const fetched = await fetchEpisodeById(option.nextEpisodeId);
        if (fetched) {
          upsertEpisodes([fetched]);
          nextEp = fetched;
        }
      }
      if (nextEp) {
        const keepFormat = activeFormatRef.current === 'video' ? 'video' : undefined;
        await playEpisode(story, nextEp, 0, undefined, keepFormat);
      }
    },
    [episodes, persistProgress, playEpisode, recordUserChoice, upsertEpisodes]
  );

  const dismissChoiceAndRewind = useCallback(() => {
    const ep = currentEpisodeRef.current;
    if (ep?.choicePoint) {
      triggeredChoicesRef.current.delete(ep.choicePoint.id);
    }
    setActiveChoicePoint(null);
    const el = getActiveMediaElement();
    const target = Math.max(0, currentTime - 8);
    if (el) {
      el.currentTime = target;
      setCurrentTime(target);
      void el.play().then(() => setIsPlaying(true)).catch(() => setIsPlaying(false));
    }
  }, [currentTime, getActiveMediaElement]);

  const openChoicePreview = useCallback(() => {
    const ep = currentEpisodeRef.current;
    if (!ep?.choicePoint) return;
    triggerChoiceOverlayForEpisode(ep, getActiveMediaElement());
  }, [getActiveMediaElement, triggerChoiceOverlayForEpisode]);

  const replayFromChoice = useCallback(
    async (story: Story, episode: Episode) => {
      await pruneStoryChoicesFromEpisode(story.id, episode.id);
      if (episode.choicePoint) {
        triggeredChoicesRef.current.delete(episode.choicePoint.id);
      }
      const triggerSec = episode.choicePoint?.triggerAtSec;
      const startAt =
        typeof triggerSec === 'number' ? Math.max(0, triggerSec - 4) : 0;
      setIsExpanded(true);
      await playEpisode(story, episode, startAt);
    },
    [playEpisode, pruneStoryChoicesFromEpisode]
  );

  const playNextEpisode = useCallback(async () => {
    const story = currentStoryRef.current;
    const ep = currentEpisodeRef.current;
    if (!story || !ep || ep.isEnding) return;

    if (ep.choicePoint) {
      const existingChoice = userChoices.find(
        (c) => c.storyId === story.id && c.episodeId === ep.id
      );
      if (existingChoice) {
        let chosenEp = storyEpisodesRef.current.find((e) => e.id === existingChoice.nextEpisodeId);
        if (!chosenEp) {
          const fetched = await fetchEpisodeById(existingChoice.nextEpisodeId);
          if (fetched) {
            upsertEpisodes([fetched]);
            chosenEp = fetched;
          }
        }
        if (chosenEp) {
          const keepFormat = activeFormatRef.current === 'video' ? 'video' : undefined;
          await playEpisode(story, chosenEp, 0, undefined, keepFormat);
          return;
        }
      }
      triggerChoiceOverlayForEpisode(ep, getActiveMediaElement());
      return;
    }

    const nextEp = await resolveAndLoadAdjacentEpisode(story, ep, 'next');
    if (nextEp) {
      const keepFormat = activeFormatRef.current === 'video' ? 'video' : undefined;
      await playEpisode(story, nextEp, undefined, undefined, keepFormat, undefined, {
        autoExpand: isExpandedRef.current,
      });
    }
  }, [
    getActiveMediaElement,
    playEpisode,
    resolveAndLoadAdjacentEpisode,
    triggerChoiceOverlayForEpisode,
    upsertEpisodes,
    userChoices,
  ]);

  const playPreviousEpisode = useCallback(async () => {
    const story = currentStoryRef.current;
    const ep = currentEpisodeRef.current;
    if (!story || !ep || !hasPrevious) return;
    const prevEp = await resolveAndLoadAdjacentEpisode(story, ep, 'previous');
    if (prevEp) {
      const keepFormat = activeFormatRef.current === 'video' ? 'video' : undefined;
      await playEpisode(story, prevEp, undefined, undefined, keepFormat, undefined, {
        autoExpand: isExpandedRef.current,
      });
    }
  }, [hasPrevious, playEpisode, resolveAndLoadAdjacentEpisode]);

  const confirmAutoPlayNext = useCallback(async () => {
    const targetEp = autoPlayNextEpisode;
    const story = currentStoryRef.current;
    cancelAutoPlay();
    if (!story || !targetEp) return;
    const keepFormat = activeFormatRef.current === 'video' ? 'video' : undefined;
    await playEpisode(story, targetEp, 0, undefined, keepFormat, undefined, {
      autoExpand: isExpandedRef.current,
    });
  }, [autoPlayNextEpisode, cancelAutoPlay, playEpisode]);

  const startAutoPlayCountdown = useCallback(
    (nextEp: Episode) => {
      cancelAutoPlay();
      setAutoPlayNextEpisode(nextEp);
      setAutoPlayRemainingSec(AUTOPLAY_COUNTDOWN_SEC);

      autoPlayTimerRef.current = window.setInterval(() => {
        setAutoPlayRemainingSec((prev) => {
          if (prev <= 1) {
            if (autoPlayTimerRef.current !== null) {
              window.clearInterval(autoPlayTimerRef.current);
              autoPlayTimerRef.current = null;
            }
            const story = currentStoryRef.current;
            setAutoPlayNextEpisode(null);
            if (story) {
              const keepFormat = activeFormatRef.current === 'video' ? 'video' : undefined;
              void playEpisode(story, nextEp, 0, undefined, keepFormat, undefined, {
                autoExpand: isExpandedRef.current,
              });
            }
            return 0;
          }
          return prev - 1;
        });
      }, 1000);
    },
    [cancelAutoPlay, playEpisode]
  );

  const closePlayer = useCallback(() => {
    cancelAutoPlay();
    if (seekSyncTimerRef.current !== null) {
      window.clearTimeout(seekSyncTimerRef.current);
      seekSyncTimerRef.current = null;
    }
    fallbackCandidatesRef.current = [];
    candidateIdxRef.current = 0;
    const el = getActiveMediaElement();
    const ep = currentEpisodeRef.current;
    const scopeId = buildProgressScopeId(profileUidRef.current);
    const isCompleted = ep ? progressCoordinatorRef.current.isEpisodeCompleted(scopeId, ep.id) : false;
    if (el) {
      el.pause();
      if (ep) {
        persistProgress(el.currentTime, el.duration || durationRef.current, isCompleted, 'close');
      }
    }
    audioElRef.current?.pause();
    videoElRef.current?.pause();
    setIsPlaying(false);
    setIsExpanded(false);
    setActiveChoicePoint(null);
    setCurrentStory(null);
    setCurrentEpisode(null);
    setMediaResolution(null);
    setActiveVideoUrl(null);
    setVideoError(null);
  }, [cancelAutoPlay, getActiveMediaElement, persistProgress]);

  const syncEpisodeMediaUpdate = useCallback(
    (updatedEpisode: Episode) => {
      invalidatePlaybackUrlCache(updatedEpisode.id);
      upsertEpisodes([updatedEpisode]);
      if (currentEpisodeRef.current?.id === updatedEpisode.id) {
        currentEpisodeRef.current = updatedEpisode;
        setCurrentEpisode(updatedEpisode);
        const formatDur =
          activeFormatRef.current === 'video'
            ? updatedEpisode.videoDurationSec
            : updatedEpisode.audioDurationSec;
        const nextDur = resolveInitialPlaybackDurationSec({
          episode: updatedEpisode,
          format: activeFormatRef.current,
        });
        if (typeof formatDur === 'number' && formatDur > 0) {
          setDuration(formatDur);
          durationRef.current = formatDur;
          setCurrentTime((prev) => clampPlaybackPosition(prev, formatDur));
          const activeEl = getActiveMediaElement();
          if (activeEl && Number.isFinite(activeEl.currentTime) && activeEl.currentTime > formatDur) {
            try {
              activeEl.currentTime = formatDur;
            } catch {
              // ignore seek errors while media reloads
            }
          }
        } else if (nextDur > 0) {
          setDuration(nextDur);
          durationRef.current = nextDur;
          setCurrentTime((prev) => clampPlaybackPosition(prev, nextDur));
          const activeEl = getActiveMediaElement();
          if (activeEl && Number.isFinite(activeEl.currentTime) && activeEl.currentTime > nextDur) {
            try {
              activeEl.currentTime = nextDur;
            } catch {
              // ignore seek errors while media reloads
            }
          }
        } else {
          // Restored historical version or unmeasured format has no verified duration —
          // clear stale duration and wait for authoritative loadedmetadata.
          setDuration(0);
          durationRef.current = 0;
          setCurrentTime(0);
        }
        const activeStory = currentStoryRef.current;
        if (activeStory && isPlayingRef.current) {
          void loadMediaForEpisode(
            activeStory,
            updatedEpisode,
            activeFormatRef.current,
            0,
            playbackRateRef.current,
            true,
            typeof formatDur === 'number' && formatDur > 0 ? formatDur : undefined,
            false
          );
        }
      }
    },
    [upsertEpisodes, loadMediaForEpisode]
  );

  // Attach shared DOM event listeners to BOTH <audio> and <video>
  const bindMediaListeners = useCallback(
    (el: HTMLMediaElement, format: PlaybackFormat) => {
      const isCurrentFormat = () => activeFormatRef.current === format;
      const isCurrentSourceUrl = () => {
        const expectedUrl = mediaResolutionRef.current?.url;
        const currentAttrSrc = el.getAttribute('src');
        if (!expectedUrl || !currentAttrSrc) return true;
        return currentAttrSrc === expectedUrl;
      };

      const onLoadedMetadata = () => {
        if (!isCurrentFormat() || !isCurrentSourceUrl()) return;
        errorRefreshAttemptsRef.current = 0;
        if (lastLoadStartMsRef.current !== null) {
          const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
          mediaDiagnostics.recordStartup(
            now - lastLoadStartMsRef.current,
            format,
            classifyProviderCategory({
              url: mediaResolutionRef.current?.url,
              provider: mediaResolutionRef.current?.provider,
            })
          );
          lastLoadStartMsRef.current = null;
        }
        if (Number.isFinite(el.duration) && el.duration > 0 && el.duration <= 86400) {
          setDuration(el.duration);
          durationRef.current = el.duration;
        }
        applyPendingHandoff(el, format);
      };

      const onDurationChange = () => {
        if (!isCurrentFormat() || !isCurrentSourceUrl()) return;
        if (Number.isFinite(el.duration) && el.duration > 0 && el.duration <= 86400) {
          setDuration(el.duration);
          durationRef.current = el.duration;
        }
      };

      const onCanPlay = () => {
        if (!isCurrentFormat() || !isCurrentSourceUrl()) return;
        setIsLoadingMedia(false);
        applyPendingHandoff(el, format);
      };

      const onWaiting = () => {
        if (!isCurrentFormat() || !isCurrentSourceUrl()) return;
        setIsLoadingMedia(true);
      };

      const onTimeUpdate = () => {
        if (!isCurrentFormat() || !isCurrentSourceUrl()) return;
        const d =
          Number.isFinite(el.duration) && el.duration > 0 && el.duration <= 86400
            ? el.duration
            : durationRef.current;
        const t = clampPlaybackPosition(el.currentTime, d);
        setCurrentTime(t);

        // Hybrid sync: coordinator saves local every ~5s and syncs Supabase every ~30s
        if (Math.abs(t - lastSavedSecRef.current) >= 5) {
          lastSavedSecRef.current = t;
          const activeEp = currentEpisodeRef.current;
          const isCompleted = activeEp
            ? progressCoordinatorRef.current.isEpisodeCompleted(
                buildProgressScopeId(profileUidRef.current),
                activeEp.id
              )
            : false;
          persistProgress(t, d, isCompleted, 'tick');
        }

        // Check interactive choicePoint trigger
        const ep = currentEpisodeRef.current;
        const alreadyTriggeredId =
          ep?.choicePoint && triggeredChoicesRef.current.has(ep.choicePoint.id) ? ep.id : null;
        if (ep && shouldTriggerChoicePoint(ep, t, d, alreadyTriggeredId)) {
          triggerChoiceOverlayForEpisode(ep, el);
        }
      };

      const onEnded = () => {
        if (!isCurrentFormat() || !isCurrentSourceUrl()) return;
        setIsPlaying(false);
        const d =
          Number.isFinite(el.duration) && el.duration > 0 && el.duration <= 86_400
            ? el.duration
            : durationRef.current;
        const ep = currentEpisodeRef.current;

        if (ep?.choicePoint && !triggeredChoicesRef.current.has(ep.choicePoint.id)) {
          triggerChoiceOverlayForEpisode(ep, el);
          return;
        }

        if (seekSyncTimerRef.current !== null) {
          window.clearTimeout(seekSyncTimerRef.current);
          seekSyncTimerRef.current = null;
        }
        persistProgress(d, d, true, 'completed');

        const storyNow = currentStoryRef.current;
        if (ep && storyNow) {
          const startCountdownIfReady = (nextEp: Episode | null) => {
            if (
              currentEpisodeRef.current?.id !== ep.id ||
              !shouldShowAutoPlayCountdown({
                autoPlayEnabled: autoPlayEnabledRef.current,
                hasNextEpisode: Boolean(nextEp),
                hasChoicePoint: Boolean(ep.choicePoint),
                isEnding: Boolean(ep.isEnding),
                episodeEnded: true,
                cancelledForEpisode: false,
              }) ||
              !nextEp
            ) {
              return;
            }
            startAutoPlayCountdown(nextEp);
          };

          const target = resolveAdjacentEpisodeTarget({
            currentEpisode: ep,
            loadedStoryEpisodes: storyEpisodesRef.current,
            totalEpisodesCount: Math.max(
              storyNow.episodeCount || 0,
              currentStoryTotalCountRef.current,
              ep.episodeNumber
            ),
            direction: 'next',
          });
          if (target.episode) {
            startCountdownIfReady(target.episode);
          } else if (target.hasTarget) {
            void resolveAndLoadAdjacentEpisode(storyNow, ep, 'next').then(startCountdownIfReady);
          }
        }
      };

      const onPause = () => {
        if (!isCurrentFormat() || !isCurrentSourceUrl()) return;
        setIsPlaying(false);
        const ep = currentEpisodeRef.current;
        if (ep && el.currentTime > 0) {
          lastSavedSecRef.current = el.currentTime;
          const isCompleted = progressCoordinatorRef.current.isEpisodeCompleted(
            buildProgressScopeId(profileUidRef.current),
            ep.id
          );
          persistProgress(el.currentTime, el.duration || durationRef.current, isCompleted, 'pause');
        }
      };

      const onPlay = () => {
        if (!isCurrentFormat()) return;
        setIsPlaying(true);
        setIsLoadingMedia(false);
      };

      const onError = () => {
        if (!isCurrentFormat()) return;

        // If a short-lived signed CDN or proxy URL expired mid-playback, transparently re-authorize once
        const currentSrc = el.getAttribute('src') ?? el.src ?? '';
        const isSignedStreamUrl =
          currentSrc.includes('/api/storage/stream') ||
          currentSrc.includes('/api/media/proxy') ||
          mediaResolutionRef.current?.isProductionProtected === true;
        const likelyTokenExpiry = isSignedUrlExpiringSoon(60_000) || el.readyState >= 1;
        if (
          isSignedStreamUrl &&
          likelyTokenExpiry &&
          !isRefreshingSignedUrlRef.current &&
          errorRefreshAttemptsRef.current < 1 &&
          refreshedExpiredUrlRef.current !== currentSrc
        ) {
          void refreshSignedStreamIfNeeded({
            force: true,
            targetPos: Number.isFinite(el.currentTime) ? el.currentTime : 0,
            shouldPlay: isPlayingRef.current,
          });
          return;
        }

        if (tryNextMediaCandidate(el, format)) {
          return;
        }

        setIsLoadingMedia(false);
        setIsPlaying(false);
        if (format === 'video') {
          setVideoError(
            'Unable to load the video stream right now. Please try again or switch to Audio.'
          );
        } else {
          setErrorMessage(
            'Unable to load this episode audio right now. Verify the media file is uploaded in Creator Studio and try again.'
          );
        }
      };

      el.addEventListener('loadedmetadata', onLoadedMetadata);
      el.addEventListener('durationchange', onDurationChange);
      el.addEventListener('canplay', onCanPlay);
      el.addEventListener('waiting', onWaiting);
      el.addEventListener('timeupdate', onTimeUpdate);
      el.addEventListener('ended', onEnded);
      el.addEventListener('pause', onPause);
      el.addEventListener('play', onPlay);
      el.addEventListener('error', onError);

      return () => {
        el.removeEventListener('loadedmetadata', onLoadedMetadata);
        el.removeEventListener('durationchange', onDurationChange);
        el.removeEventListener('canplay', onCanPlay);
        el.removeEventListener('waiting', onWaiting);
        el.removeEventListener('timeupdate', onTimeUpdate);
        el.removeEventListener('ended', onEnded);
        el.removeEventListener('pause', onPause);
        el.removeEventListener('play', onPlay);
        el.removeEventListener('error', onError);
      };
    },
    [
      applyPendingHandoff,
      isSignedUrlExpiringSoon,
      persistProgress,
      refreshSignedStreamIfNeeded,
      startAutoPlayCountdown,
      triggerChoiceOverlayForEpisode,
      tryNextMediaCandidate,
    ]
  );

  useEffect(() => {
    const audio = audioElRef.current;
    if (!audio) return;
    return bindMediaListeners(audio, 'audio');
  }, [bindMediaListeners]);

  useEffect(() => {
    const video = videoElRef.current;
    if (!video) return;
    return bindMediaListeners(video, 'video');
  }, [bindMediaListeners, videoElVersion]);

  // Save resume position on page exit / tab hide using explicit flush reasons
  useEffect(() => {
    const flushOnReason = (reason: 'pagehide' | 'visibility_hidden') => {
      if (seekSyncTimerRef.current !== null) {
        window.clearTimeout(seekSyncTimerRef.current);
        seekSyncTimerRef.current = null;
      }
      const el = getActiveMediaElement();
      const ep = currentEpisodeRef.current;
      if (el && ep) {
        const isCompleted = progressCoordinatorRef.current.isEpisodeCompleted(
          buildProgressScopeId(profileUidRef.current),
          ep.id
        );
        persistProgress(el.currentTime, el.duration || durationRef.current, isCompleted, reason);
      }
    };
    const handlePageExit = () => flushOnReason('pagehide');
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        flushOnReason('visibility_hidden');
      }
    };
    window.addEventListener('pagehide', handlePageExit);
    window.addEventListener('beforeunload', handlePageExit);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      window.removeEventListener('pagehide', handlePageExit);
      window.removeEventListener('beforeunload', handlePageExit);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [getActiveMediaElement, persistProgress]);

  // Wire browser MediaSession API for lock-screen / hardware media controls
  useEffect(() => {
    if (
      typeof navigator === 'undefined' ||
      !('mediaSession' in navigator) ||
      !currentStory ||
      !currentEpisode
    ) {
      return;
    }

    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: `Ep ${currentEpisode.episodeNumber}: ${currentEpisode.title}`,
        artist: currentStory.creatorName,
        album: currentStory.title,
        artwork: currentStory.coverUrl
          ? [{ src: currentStory.coverUrl, sizes: '512x512', type: 'image/jpeg' }]
          : [],
      });
      navigator.mediaSession.setActionHandler('play', () => void togglePlayPause());
      navigator.mediaSession.setActionHandler('pause', () => void togglePlayPause());
      navigator.mediaSession.setActionHandler('seekbackward', () => skipBy(-15));
      navigator.mediaSession.setActionHandler('seekforward', () => skipBy(15));
      navigator.mediaSession.setActionHandler(
        'previoustrack',
        hasPrevious ? () => void playPreviousEpisode() : null
      );
      navigator.mediaSession.setActionHandler(
        'nexttrack',
        hasNext ? () => void playNextEpisode() : null
      );
    } catch {
      // Some embedded browsers restrict MediaSession handlers
    }
  }, [
    currentStory,
    currentEpisode,
    togglePlayPause,
    skipBy,
    hasPrevious,
    hasNext,
    playPreviousEpisode,
    playNextEpisode,
  ]);

  return (
    <AudioPlayerContext.Provider
      value={{
        currentStory,
        currentEpisode,
        storyEpisodes,
        currentEpisodeIndex: currentIdx,
        mediaResolution,
        activeFormat,
        canSwitchFormat: formatInfo.canSwitch,
        hasVideoFormat: formatInfo.hasVideo,
        activeVideoUrl,
        isPlaying,
        isLoadingMedia,
        currentTime,
        duration,
        playbackRate,
        volume,
        isMuted,
        isExpanded,
        errorMessage,
        videoError,
        activeChoicePoint,
        hasPrevious,
        hasNext,
        autoPlayEnabled,
        autoPlayNextEpisode,
        autoPlayRemainingSec,
        setAutoPlayEnabled,
        confirmAutoPlayNext,
        cancelAutoPlay,
        attachVideoElement,
        playEpisode,
        pausePlayback,
        playLocalFileForEpisode,
        switchFormat,
        retryVideoLoad,
        togglePlayPause,
        seekTo,
        skipBy,
        setPlaybackRate,
        cyclePlaybackRate,
        setVolume,
        toggleMute,
        playNextEpisode,
        playPreviousEpisode,
        chooseBranchOption,
        dismissChoiceAndRewind,
        openChoicePreview,
        replayFromChoice,
        setIsExpanded,
        closePlayer,
        syncEpisodeMediaUpdate,
      }}
    >
      {children}
    </AudioPlayerContext.Provider>
  );
};

export function useAudioPlayer(): AudioPlayerContextValue {
  const ctx = useContext(AudioPlayerContext);
  if (!ctx) {
    throw new Error('useAudioPlayer must be used within AudioPlayerProvider');
  }
  return ctx;
}
