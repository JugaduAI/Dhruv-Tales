import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  AlertCircle,
  Bookmark,
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  ExternalLink,
  Film,
  Gauge,
  Gift,
  Headphones,
  Heart,
  Info,
  Loader2,
  Lock,
  Maximize2,
  MessageCircle,
  Minimize2,
  MoreHorizontal,
  Music2,
  Pause,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  RotateCw,
  SkipForward,
  Sparkles,
  Star,
  Tv,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { PLAYBACK_SPEEDS, useAudioPlayer } from '../hooks/useAudioPlayer';
import { useAppData } from '../hooks/useAuthAndActivity';
import { useLanguage } from '../hooks/useLanguage';
import {
  LIKE_3D_DURATION_MS,
  LikeHeart3DBurst,
  preloadLike3DLayers,
} from './LikeHeart3DBurst';
import {
  canAccessEpisode,
  formatDuration,
  getRemainingDailyUnlocks,
  resolveEffectiveEpisodePrice,
} from '../services/access/episodeAccess';
import {
  getLocalAdWatchedCountToday,
  REWARDED_AD_UPDATED_EVENT,
} from '../services/ads/rewardedAdService';
import { getEpisodeFormats } from '../services/interactive/storyGraph';
import {
  ENGAGEMENT_UPDATED_EVENT,
  getEpisodeEngagement,
  setEpisodeEmojiReaction,
  subscribeEpisodeEngagementRealtime,
  type EpisodeEngagementSnapshot,
} from '../services/engagement/episodeEngagementService';
import type { Episode } from '../types';
import { prefetchMediaPlaybackUrl, selectPrimaryPlaybackRef } from '../services/media';
import {
  formatEpisodeDurationOrUnknown,
  resolveDisplayEpisodeDurationSec,
} from '../services/media/durationHelper';
import {
  canWatchRewardedAd,
  DEFAULT_LIKE_EMOJI,
  EPISODE_REACTIONS,
  EXTENDED_REACTION_EMOJIS,
  extractFirstReactionEmoji,
  isLikelyTouchDevice,
  sanitizeRewardedAdConfig,
} from '../utils/retentionLogic';
import {
  computeVerticalCylinderRollTransform,
  formatCreatorHandle,
  getCreatorInitials,
  getEpisodeBookmarkTargetId,
  IDLE_FADE_DELAY_MS,
  resolveActiveSlideIndex,
  resolveSteppedSlideIndex,
  shouldHidePlayerControls,
  shouldShowIdleParticles,
} from '../utils/shortsReelLogic';
import { sanitizeSafeUrl } from '../utils/validation';
import { ChoiceOverlay } from './ChoiceOverlay';
import { EpisodeEngagementSheet } from './EpisodeEngagementSheet';
import { IdleAmbientParticles } from './IdleAmbientParticles';
import { RewardedAdModal } from './RewardedAdModal';
import { StoryArtwork } from './StoryArtwork';

interface VerticalShortsPlayerProps {
  isExpanded: boolean;
}

export const VerticalShortsPlayer: React.FC<VerticalShortsPlayerProps> = ({ isExpanded }) => {
  const { lang, t } = useLanguage();
  const navigate = useNavigate();
  const {
    authUser,
    profile,
    creators,
    wallet,
    walletLoading,
    dailyUnlocks,
    episodeUnlocks,
    economySettings,
    siteSettings,
    toggleBookmark,
    isBookmarked,
    claimDailyUnlock,
    unlockEpisodeWithCoins,
  } = useAppData();

  const {
    currentStory,
    currentEpisode,
    storyEpisodes,
    currentEpisodeIndex,
    mediaResolution,
    activeFormat,
    canSwitchFormat,
    activeVideoUrl,
    isPlaying,
    isLoadingMedia,
    currentTime,
    duration,
    playbackRate,
    isMuted,
    errorMessage,
    videoError,
    activeChoicePoint,
    autoPlayEnabled,
    autoPlayNextEpisode,
    autoPlayRemainingSec,
    setAutoPlayEnabled,
    confirmAutoPlayNext,
    cancelAutoPlay,
    attachVideoElement,
    playEpisode,
    pausePlayback,
    switchFormat,
    retryVideoLoad,
    togglePlayPause,
    seekTo,
    skipBy,
    setPlaybackRate,
    toggleMute,
    chooseBranchOption,
    dismissChoiceAndRewind,
    openChoicePreview,
    setIsExpanded,
    closePlayer,
  } = useAudioPlayer();

  const feedRef = useRef<HTMLDivElement | null>(null);
  const scrollDebounceRef = useRef<number | null>(null);
  const scrollRafRef = useRef<number | null>(null);
  const programmaticScrollUntilRef = useRef<number>(0);
  const feedbackTimerRef = useRef<number | null>(null);
  const idleTimerRef = useRef<number | null>(null);
  const lastPointerPosRef = useRef<{ x: number; y: number } | null>(null);
  const lastAlignedEpisodeIdRef = useRef<string | null>(null);

  const [focusedIndex, setFocusedIndex] = useState<number>(Math.max(0, currentEpisodeIndex));
  const [scrollFloatIndex, setScrollFloatIndex] = useState<number>(Math.max(0, currentEpisodeIndex));
  const [videoFitMode, setVideoFitMode] = useState<'cover' | 'contain'>('cover');
  const [tapFeedback, setTapFeedback] = useState<'play' | 'pause' | null>(null);
  const [episodesDrawerOpen, setEpisodesDrawerOpen] = useState(false);
  const [detailsEpisode, setDetailsEpisode] = useState<Episode | null>(null);
  const [moreMenuEpisode, setMoreMenuEpisode] = useState<Episode | null>(null);
  const [engagementEpisode, setEngagementEpisode] = useState<Episode | null>(null);
  const [reactionPickerEpId, setReactionPickerEpId] = useState<string | null>(null);
  const [reactionMoreEmojisOpen, setReactionMoreEmojisOpen] = useState(false);
  const [customEmojiInput, setCustomEmojiInput] = useState('');
  const customEmojiInputRef = useRef<HTMLInputElement | null>(null);
  const [reactionBurst, setReactionBurst] = useState<{
    id: number;
    emoji: string;
    x: number;
    y: number;
    epId: string;
  } | null>(null);
  const [activeEngagement, setActiveEngagement] = useState<EpisodeEngagementSnapshot>(() =>
    currentEpisode
      ? getEpisodeEngagement(currentEpisode.id, authUser?.id ?? null)
      : {
          counts: { love: 0, fire: 0, goosebumps: 0, mindblown: 0 },
          emojiCounts: {},
          totalReactions: 0,
          myReaction: null,
          myEmoji: null,
          comments: [],
        }
  );
  const singleTapTimerRef = useRef<number | null>(null);
  const lastStageTapRef = useRef<{ time: number; x: number; y: number }>({ time: 0, x: 0, y: 0 });
  const longPressTimerRef = useRef<number | null>(null);
  const longPressTriggeredRef = useRef(false);
  const burstTimerRef = useRef<number | null>(null);
  const [showAdModal, setShowAdModal] = useState(false);
  const [isScrubbing, setIsScrubbing] = useState(false);
  const [isIdle, setIsIdle] = useState(false);
  const [unlockBusyEpId, setUnlockBusyEpId] = useState<string | null>(null);
  const [quote, setQuote] = useState<{id:string;price:number}|null>(null);
  const [unlockError, setUnlockError] = useState<string | null>(null);
  const [adWatchedToday, setAdWatchedToday] = useState<number>(() =>
    getLocalAdWatchedCountToday(authUser?.id)
  );

  const adConfig = useMemo(
    () => sanitizeRewardedAdConfig(siteSettings.branding.rewardedAdConfig),
    [siteSettings.branding.rewardedAdConfig]
  );
  const adEligibility = useMemo(
    () => canWatchRewardedAd(adConfig, adWatchedToday),
    [adConfig, adWatchedToday]
  );

  useEffect(() => {
    setAdWatchedToday(getLocalAdWatchedCountToday(authUser?.id));
    const onAdUpdated = () => setAdWatchedToday(getLocalAdWatchedCountToday(authUser?.id));
    window.addEventListener(REWARDED_AD_UPDATED_EVENT, onAdUpdated);
    return () => window.removeEventListener(REWARDED_AD_UPDATED_EVENT, onAdUpdated);
  }, [authUser?.id]);

  const slides = useMemo(() => {
    if (storyEpisodes.length > 0) return storyEpisodes;
    return currentEpisode ? [currentEpisode] : [];
  }, [storyEpisodes, currentEpisode]);

  const creator = useMemo(
    () => (currentStory ? creators.find((c) => c.id === currentStory.creatorId) : undefined),
    [creators, currentStory]
  );

  const remainingDaily = useMemo(
    () => getRemainingDailyUnlocks(dailyUnlocks, economySettings),
    [dailyUnlocks, economySettings]
  );

  const checkEpisodeAccess = useCallback(
    (ep: Episode) => {
      if (!currentStory) {
        return { allowed: false, reason: 'locked_paid' as const, effectivePriceCoins: ep.priceCoins };
      }
      return canAccessEpisode(profile, ep, {
        story: currentStory,
        episodeUnlocks,
        dailyUnlocks,
        economySettings,
      });
    },
    [currentStory, profile, episodeUnlocks, dailyUnlocks, economySettings]
  );

  const activeFocusedEpisode = slides[focusedIndex] ?? currentEpisode ?? null;
  const focusedAccessAllowed = activeFocusedEpisode
    ? checkEpisodeAccess(activeFocusedEpisode).allowed
    : false;
  const hasOverlayOpen = Boolean(
    episodesDrawerOpen ||
      detailsEpisode ||
      moreMenuEpisode ||
      engagementEpisode ||
      showAdModal ||
      activeChoicePoint ||
      autoPlayNextEpisode
  );

  // Schedule or reset the 12-second inactivity fade-out timer
  const resetIdleTimer = useCallback(() => {
    if (idleTimerRef.current) {
      window.clearTimeout(idleTimerRef.current);
      idleTimerRef.current = null;
    }
    setIsIdle(false);

    if (
      !isExpanded ||
      !isPlaying ||
      hasOverlayOpen ||
      isScrubbing ||
      !focusedAccessAllowed
    ) {
      return;
    }

    idleTimerRef.current = window.setTimeout(() => {
      setIsIdle(true);
    }, IDLE_FADE_DELAY_MS);
  }, [isExpanded, isPlaying, hasOverlayOpen, isScrubbing, focusedAccessAllowed]);

  useEffect(() => {
    resetIdleTimer();
    return () => {
      if (idleTimerRef.current) {
        window.clearTimeout(idleTimerRef.current);
        idleTimerRef.current = null;
      }
    };
  }, [resetIdleTimer, currentEpisode?.id, focusedIndex]);

  const handleUserInteraction = useCallback(() => {
    resetIdleTimer();
  }, [resetIdleTimer]);

  const handlePointerMoveWake = useCallback(
    (e: React.PointerEvent<HTMLDivElement> | React.MouseEvent<HTMLDivElement>) => {
      const prev = lastPointerPosRef.current;
      const movedEnough =
        !prev || Math.abs(e.clientX - prev.x) >= 4 || Math.abs(e.clientY - prev.y) >= 4;
      if (!isIdle && !movedEnough) {
        return;
      }
      lastPointerPosRef.current = { x: e.clientX, y: e.clientY };
      resetIdleTimer();
    },
    [isIdle, resetIdleTimer]
  );

  const activateSlideIndex = useCallback(
    (targetIdx: number) => {
      if (!currentStory || slides.length === 0) return;
      const clamped = Math.max(0, Math.min(slides.length - 1, targetIdx));
      const targetEp = slides[clamped];
      if (!targetEp) return;

      setFocusedIndex(clamped);
      setScrollFloatIndex(clamped);
      setUnlockError(null);
      setDetailsEpisode(null);
      setMoreMenuEpisode(null);
      setEngagementEpisode(null);

      if (currentEpisode?.id === targetEp.id) return;

      const access = checkEpisodeAccess(targetEp);
      if (access.allowed) {
        const keepFormat = activeFormat === 'video' ? 'video' : undefined;
        void playEpisode(currentStory, targetEp, undefined, undefined, keepFormat, undefined, {
          autoExpand: true,
        });
      } else {
        // Pause active episode cleanly while the user views this locked slide's inline unlock card
        pausePlayback();
      }
    },
    [currentStory, slides, currentEpisode?.id, checkEpisodeAccess, activeFormat, playEpisode, pausePlayback]
  );

  const scrollToSlide = useCallback(
    (targetIdx: number, behavior: ScrollBehavior = 'smooth', triggerPlayback = true) => {
      const container = feedRef.current;
      const clamped = Math.max(0, Math.min(slides.length - 1, targetIdx));
      resetIdleTimer();
      if (container && container.clientHeight > 0) {
        programmaticScrollUntilRef.current = Date.now() + (behavior === 'smooth' ? 520 : 120);
        container.scrollTo({
          top: clamped * container.clientHeight,
          behavior,
        });
      }
      if (triggerPlayback) {
        activateSlideIndex(clamped);
      } else {
        setFocusedIndex(clamped);
        setScrollFloatIndex(clamped);
      }
    },
    [slides.length, activateSlideIndex, resetIdleTimer]
  );

  // Align feed scroll position when opening expanded view or when currentEpisode changes externally
  useEffect(() => {
    if (!isExpanded || !currentEpisode || slides.length === 0) return;
    const idx = slides.findIndex((e) => e.id === currentEpisode.id);
    if (idx < 0) return;

    const isFreshOpen = lastAlignedEpisodeIdRef.current !== currentEpisode.id;
    lastAlignedEpisodeIdRef.current = currentEpisode.id;

    const frame = window.requestAnimationFrame(() => {
      const container = feedRef.current;
      if (!container || container.clientHeight <= 0) return;
      const currentScrollIdx = resolveActiveSlideIndex(
        container.scrollTop,
        container.clientHeight,
        slides.length
      );
      if (currentScrollIdx !== idx) {
        programmaticScrollUntilRef.current = Date.now() + (isFreshOpen ? 160 : 480);
        container.scrollTo({
          top: idx * container.clientHeight,
          behavior: isFreshOpen ? 'auto' : 'smooth',
        });
      }
      setFocusedIndex(idx);
      setScrollFloatIndex(idx);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [isExpanded, currentEpisode, slides]);

  // Reset alignment tracker when minimized so re-expanding snaps immediately
  useEffect(() => {
    if (!isExpanded) {
      lastAlignedEpisodeIdRef.current = null;
      setEpisodesDrawerOpen(false);
      setDetailsEpisode(null);
      setMoreMenuEpisode(null);
      setEngagementEpisode(null);
      setShowAdModal(false);
      setIsIdle(false);
    }
  }, [isExpanded]);

  // Cleanup timers on unmount
  useEffect(() => {
    return () => {
      if (scrollDebounceRef.current) window.clearTimeout(scrollDebounceRef.current);
      if (scrollRafRef.current) window.cancelAnimationFrame(scrollRafRef.current);
      if (feedbackTimerRef.current) window.clearTimeout(feedbackTimerRef.current);
      if (idleTimerRef.current) window.clearTimeout(idleTimerRef.current);
    };
  }, []);

  // Scroll snap detection + continuous cylindrical roll progress during vertical scrolling
  const handleFeedScroll = useCallback(() => {
    const container = feedRef.current;
    if (!container || !isExpanded || slides.length <= 1) return;

    resetIdleTimer();

    if (scrollRafRef.current === null && container.clientHeight > 0) {
      scrollRafRef.current = window.requestAnimationFrame(() => {
        scrollRafRef.current = null;
        const el = feedRef.current;
        if (!el || el.clientHeight <= 0) return;
        const floatIdx = Math.max(
          0,
          Math.min(slides.length - 1, el.scrollTop / el.clientHeight)
        );
        setScrollFloatIndex(floatIdx);
      });
    }

    const nextIdx = resolveActiveSlideIndex(
      container.scrollTop,
      container.clientHeight,
      slides.length
    );

    if (Date.now() < programmaticScrollUntilRef.current) {
      setFocusedIndex(nextIdx);
      return;
    }

    if (scrollDebounceRef.current) {
      window.clearTimeout(scrollDebounceRef.current);
    }

    scrollDebounceRef.current = window.setTimeout(() => {
      const el = feedRef.current;
      if (!el) return;
      const settledIdx = resolveActiveSlideIndex(el.scrollTop, el.clientHeight, slides.length);
      setScrollFloatIndex(settledIdx);
      if (settledIdx !== focusedIndex || slides[settledIdx]?.id !== currentEpisode?.id) {
        activateSlideIndex(settledIdx);
      }
    }, 130);
  }, [isExpanded, slides, focusedIndex, currentEpisode?.id, activateSlideIndex, resetIdleTimer]);

  // Keyboard navigation (ArrowDown / ArrowUp -> next/prev slide, Space -> play/pause, Left/Right -> ±10s, M -> mute)
  useEffect(() => {
    if (!isExpanded || activeChoicePoint) return;

    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }

      resetIdleTimer();

      if (e.key === 'Escape') {
        if (showAdModal) {
          setShowAdModal(false);
        } else if (engagementEpisode) {
          setEngagementEpisode(null);
        } else if (detailsEpisode) {
          setDetailsEpisode(null);
        } else if (moreMenuEpisode) {
          setMoreMenuEpisode(null);
        } else if (episodesDrawerOpen) {
          setEpisodesDrawerOpen(false);
        } else {
          setIsExpanded(false);
        }
        return;
      }

      if (episodesDrawerOpen || moreMenuEpisode || detailsEpisode || engagementEpisode || showAdModal) return;

      if (e.key === 'ArrowDown' || e.key === 'PageDown') {
        e.preventDefault();
        const nextIdx = resolveSteppedSlideIndex(focusedIndex, 1, slides.length);
        if (nextIdx !== focusedIndex) scrollToSlide(nextIdx, 'smooth', true);
      } else if (e.key === 'ArrowUp' || e.key === 'PageUp') {
        e.preventDefault();
        const prevIdx = resolveSteppedSlideIndex(focusedIndex, -1, slides.length);
        if (prevIdx !== focusedIndex) scrollToSlide(prevIdx, 'smooth', true);
      } else if (e.key === ' ' || e.key === 'k' || e.key === 'K') {
        e.preventDefault();
        void togglePlayPause();
      } else if (e.key === 'ArrowRight' || e.key === 'l' || e.key === 'L') {
        e.preventDefault();
        skipBy(10);
      } else if (e.key === 'ArrowLeft' || e.key === 'j' || e.key === 'J') {
        e.preventDefault();
        skipBy(-10);
      } else if (e.key === 'm' || e.key === 'M') {
        e.preventDefault();
        toggleMute();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    isExpanded,
    activeChoicePoint,
    episodesDrawerOpen,
    moreMenuEpisode,
    detailsEpisode,
    engagementEpisode,
    showAdModal,
    focusedIndex,
    slides.length,
    scrollToSlide,
    togglePlayPause,
    skipBy,
    toggleMute,
    setIsExpanded,
    resetIdleTimer,
  ]);

  // Sync live comments & emoji reactions for the active episode
  useEffect(() => {
    if (!currentEpisode?.id) return;
    const epId = currentEpisode.id;
    const uid = authUser?.id ?? null;
    setActiveEngagement(getEpisodeEngagement(epId, uid));
    const onLocalUpdate = () => setActiveEngagement(getEpisodeEngagement(epId, uid));
    window.addEventListener(ENGAGEMENT_UPDATED_EVENT, onLocalUpdate);
    const unsub = subscribeEpisodeEngagementRealtime(epId, uid, (next) => {
      setActiveEngagement(next);
    });
    return () => {
      window.removeEventListener(ENGAGEMENT_UPDATED_EVENT, onLocalUpdate);
      unsub();
    };
  }, [currentEpisode?.id, authUser?.id]);

  // Close reaction popover when switching episodes or pressing Escape
  useEffect(() => {
    setReactionPickerEpId(null);
    setReactionMoreEmojisOpen(false);
  }, [focusedIndex]);

  useEffect(() => {
    if (!reactionPickerEpId) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setReactionPickerEpId(null);
        setReactionMoreEmojisOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [reactionPickerEpId]);

  useEffect(() => {
    preloadLike3DLayers();
  }, []);

  useEffect(() => {
    if (!reactionPickerEpId) {
      setCustomEmojiInput('');
    }
  }, [reactionPickerEpId]);

  // Prefetch signed playback URL strictly for the focused accessible slide & active format
  useEffect(() => {
    if (!isExpanded || !currentStory || slides.length === 0) return;
    const focusedEp = slides[focusedIndex];
    if (!focusedEp) return;
    const access = checkEpisodeAccess(focusedEp);
    if (!access.allowed) return;
    const formats = getEpisodeFormats(focusedEp);
    const primaryRef = selectPrimaryPlaybackRef(formats, activeFormat, focusedEp.mediaRef);
    if (!primaryRef) return;
    const controller = new AbortController();
    void prefetchMediaPlaybackUrl(primaryRef, profile, focusedEp, {
      signal: controller.signal,
    });
    return () => {
      controller.abort();
    };
  }, [isExpanded, currentStory, slides, focusedIndex, activeFormat, profile, checkEpisodeAccess]);

  const triggerReactionBurst = useCallback(
    (epId: string, emoji: string, x?: number, y?: number) => {
      setReactionBurst({ id: Date.now(), emoji, x: x ?? -1, y: y ?? -1, epId });
      if (burstTimerRef.current) window.clearTimeout(burstTimerRef.current);
      const ttl = emoji === DEFAULT_LIKE_EMOJI ? LIKE_3D_DURATION_MS + 60 : 820;
      burstTimerRef.current = window.setTimeout(() => setReactionBurst(null), ttl);
    },
    []
  );

  const applyMergedReaction = useCallback(
    (ep: Episode, emoji: string, opts?: { forceSet?: boolean; burstCoords?: { x: number; y: number } }) => {
      const uid = authUser?.id ?? null;
      if (!uid) {
        setEngagementEpisode(ep);
        return;
      }
      const res = setEpisodeEmojiReaction(ep.id, uid, emoji, { forceSet: opts?.forceSet });
      if (res.snapshot) {
        setActiveEngagement(res.snapshot);
      }
      const epTargetId = getEpisodeBookmarkTargetId(ep.id);
      const currentlyLiked = isBookmarked('story_favorite', epTargetId);
      if (res.activeEmoji && !currentlyLiked) {
        void toggleBookmark('story_favorite', epTargetId);
      } else if (!res.activeEmoji && currentlyLiked) {
        void toggleBookmark('story_favorite', epTargetId);
      }
      if (opts?.burstCoords) {
        triggerReactionBurst(ep.id, emoji, opts.burstCoords.x, opts.burstCoords.y);
      } else if (res.activeEmoji === DEFAULT_LIKE_EMOJI) {
        triggerReactionBurst(ep.id, DEFAULT_LIKE_EMOJI);
      }
    },
    [authUser?.id, isBookmarked, toggleBookmark, triggerReactionBurst]
  );

  const handleStageTap = useCallback(
    (e: React.MouseEvent<HTMLButtonElement>) => {
      if (activeChoicePoint) return;
      if (reactionPickerEpId) {
        setReactionPickerEpId(null);
        setReactionMoreEmojisOpen(false);
        return;
      }
      resetIdleTimer();

      const now = Date.now();
      const rect = e.currentTarget.getBoundingClientRect();
      const relX = e.clientX > 0 ? e.clientX - rect.left : rect.width / 2;
      const relY = e.clientY > 0 ? e.clientY - rect.top : rect.height / 2;
      const elapsed = now - lastStageTapRef.current.time;

      if (elapsed > 0 && elapsed < 260 && currentEpisode) {
        // Double-tap / double-click anywhere → Like by default with floating heart burst!
        if (singleTapTimerRef.current) {
          window.clearTimeout(singleTapTimerRef.current);
          singleTapTimerRef.current = null;
        }
        lastStageTapRef.current = { time: 0, x: 0, y: 0 };
        applyMergedReaction(currentEpisode, DEFAULT_LIKE_EMOJI, {
          forceSet: true,
          burstCoords: { x: relX, y: relY },
        });
        return;
      }

      lastStageTapRef.current = { time: now, x: relX, y: relY };
      if (singleTapTimerRef.current) window.clearTimeout(singleTapTimerRef.current);
      singleTapTimerRef.current = window.setTimeout(() => {
        singleTapTimerRef.current = null;
        const nextVisual = isPlaying ? 'pause' : 'play';
        setTapFeedback(nextVisual);
        if (feedbackTimerRef.current) window.clearTimeout(feedbackTimerRef.current);
        feedbackTimerRef.current = window.setTimeout(() => setTapFeedback(null), 480);
        void togglePlayPause();
      }, 240);
    },
    [activeChoicePoint, reactionPickerEpId, resetIdleTimer, currentEpisode, applyMergedReaction, isPlaying, togglePlayPause]
  );

  const handleInlineCoinUnlock = async (ep: Episode) => {
    if (!currentStory || unlockBusyEpId) return;
    setUnlockBusyEpId(ep.id);
    setUnlockError(null);
    try {
      const res = await unlockEpisodeWithCoins(ep, currentStory, quote?.id === ep.id ? quote.price : undefined);
      if (res.priceChanged && typeof res.serverPrice === 'number') {
        setQuote({id:ep.id,price:res.serverPrice});
        setUnlockError(lang === 'hi' ? 'नई कीमत देखकर फिर पुष्टि करें।' : 'Price changed. Review and confirm again.');
        return;
      }
      if (res.unlocked) {
        const keepFormat = activeFormat === 'video' ? 'video' : undefined;
        await playEpisode(currentStory, ep, 0, undefined, keepFormat, res.unlock, {
          autoExpand: true,
        });
      } else {
        setUnlockError(
          res.error ||
            (lang === 'hi'
              ? 'इस एपिसोड को अनलॉक करने के लिए पर्याप्त स्टार्स नहीं हैं।'
              : 'Not enough Stars to unlock this episode.')
        );
      }
    } finally {
      setUnlockBusyEpId(null);
    }
  };

  const handleInlineDailyUnlock = async (ep: Episode) => {
    if (!currentStory || unlockBusyEpId) return;
    setUnlockBusyEpId(ep.id);
    setUnlockError(null);
    try {
      const unlockedEntry = await claimDailyUnlock(currentStory.id, ep.id);
      if (!unlockedEntry) throw new Error(lang === 'hi' ? 'आज का फ़्री अनलॉक उपलब्ध नहीं है।' : 'Daily unlock unavailable. Refresh the story.');
      const keepFormat = activeFormat === 'video' ? 'video' : undefined;
      await playEpisode(currentStory, ep, 0, unlockedEntry, keepFormat, undefined, {
        autoExpand: true,
      });
    } catch (err) {
      setUnlockError(err instanceof Error ? err.message : 'Unable to claim daily free unlock.');
    } finally {
      setUnlockBusyEpId(null);
    }
  };

  if (!currentStory || !currentEpisode) return null;

  const storyTitle = lang === 'hi' ? currentStory.titleHi : currentStory.title;
  const creatorHandle = formatCreatorHandle(creator, currentStory.creatorName);
  const creatorInitials = getCreatorInitials(creator?.name || currentStory.creatorName);
  const posterImageSrc = sanitizeSafeUrl(currentStory.coverUrl || currentStory.backdropUrl);
  const creatorAvatar = posterImageSrc;
  const followingCreator = isBookmarked('creator_follow', currentStory.creatorId);
  const isOwnChannel = Boolean(
    profile?.uid &&
      ((creator?.ownerUid && creator.ownerUid === profile.uid) ||
        (currentStory.creatorOwnerUid && currentStory.creatorOwnerUid === profile.uid))
  );

  const idleInput = {
    isExpanded,
    isPlaying,
    isIdle,
    hasOverlayOpen,
    isScrubbing,
    accessAllowed: focusedAccessAllowed,
  };
  const controlsHidden = shouldHidePlayerControls(idleInput);
  const showIdleParticles = shouldShowIdleParticles(idleInput);
  const chromeFadeClass = controlsHidden
    ? 'opacity-0 pointer-events-none transition-opacity duration-500 ease-out'
    : 'opacity-100 transition-opacity duration-300 ease-out';

  const canStepPrev = focusedIndex > 0;
  const canStepNext = focusedIndex < slides.length - 1;

  return (
    <div
      role={isExpanded ? 'dialog' : undefined}
      aria-modal={isExpanded ? 'true' : undefined}
      aria-label={t('player.nowPlaying')}
      aria-hidden={!isExpanded}
      data-testid="full-player-dialog"
      data-controls-hidden={controlsHidden ? 'true' : 'false'}
      data-idle-particles-active={showIdleParticles ? 'true' : 'false'}
      onPointerDown={handleUserInteraction}
      onPointerMove={handlePointerMoveWake}
      onMouseMove={handlePointerMoveWake}
      onTouchStart={handleUserInteraction}
      onWheel={handleUserInteraction}
      onContextMenu={(e) => e.preventDefault()}
      className={
        isExpanded
          ? 'fixed inset-0 z-50 h-[100dvh] w-full bg-[#070709] select-none overflow-hidden'
          : 'fixed -left-[9999px] top-0 w-[180px] h-[320px] overflow-hidden opacity-0 pointer-events-none'
      }
    >
      {/* Subtle Desktop Ambient Backdrop */}
      {isExpanded && posterImageSrc && (
        <div
          aria-hidden="true"
          className="hidden md:block pointer-events-none fixed inset-0 z-0 opacity-[0.14] scale-110 blur-3xl"
        >
          <img
            src={posterImageSrc}
            alt=""
            referrerPolicy="no-referrer"
            className="w-full h-full object-cover"
          />
        </div>
      )}

      {/* Vertical Snap-Scroll Reel Feed (Ep 1 -> Ep 2 -> Ep 3...) */}
      <div
        ref={feedRef}
        data-testid="shorts-reel-feed"
        onScroll={handleFeedScroll}
        className="relative z-10 h-[100dvh] w-full overflow-y-scroll snap-y snap-mandatory overscroll-y-contain"
      >
        {slides.map((ep, idx) => {
          const epTitle = lang === 'hi' ? ep.titleHi : ep.title;
          const epDesc = lang === 'hi' ? ep.descriptionHi : ep.description;
          const epFormats = getEpisodeFormats(ep);
          const access = checkEpisodeAccess(ep);
          const effectivePrice = quote?.id === ep.id ? quote.price : resolveEffectiveEpisodePrice(ep, currentStory);
          const isCurrentEp = ep.id === currentEpisode.id;
          const isFocusedSlide = idx === focusedIndex;
          const isActiveVideoSlide = isCurrentEp && activeFormat === 'video' && access.allowed;
          const isActiveAudioSlide = isCurrentEp && activeFormat === 'audio' && access.allowed;
          const nextEpInSeries = slides[idx + 1] ?? null;

          // Per-episode independent Like & Save scoping (liking Ep 1 will NEVER mark Ep 2 as liked!)
          const epTargetId = getEpisodeBookmarkTargetId(ep.id);
          const epLiked = isBookmarked('story_favorite', epTargetId);
          const epSaved = isBookmarked('story_bookmark', epTargetId);

          const safeDuration = Math.max(1, isCurrentEp ? duration || ep.durationSec : ep.durationSec);
          const slideCurrentTime = isCurrentEp ? currentTime : 0;
          const progressPct = Math.min(100, (slideCurrentTime / safeDuration) * 100);
          const canAffordCoins = wallet.balance >= effectivePrice;
          const canUseDaily = economySettings.dailyFreeEnabled && remainingDaily > 0;

          // Smooth unbroken 3D vertical cylindrical roll while scrolling between episodes
          const rollXf = computeVerticalCylinderRollTransform(idx - scrollFloatIndex);
          const isFlatRest = rollXf.rotateXDeg === 0 && rollXf.translateZ === 0;

          return (
            <section
              key={ep.id}
              data-testid={`shorts-slide-${ep.episodeNumber}`}
              data-episode-id={ep.id}
              data-active={isFocusedSlide ? 'true' : 'false'}
              aria-label={`${t('common.episode')} ${ep.episodeNumber}: ${epTitle}`}
              style={{ perspective: '1100px' }}
              className="relative h-[100dvh] w-full snap-start snap-always flex items-center justify-center md:py-4"
            >
              {/* 9:16 YouTube Shorts / Reels Viewport Card with Cylindrical Roll Pitch */}
              <div
                data-testid={isCurrentEp ? 'portrait-video-frame' : undefined}
                style={
                  isFlatRest
                    ? undefined
                    : {
                        transform: `translate3d(0px, 0px, ${rollXf.translateZ.toFixed(1)}px) rotateX(${rollXf.rotateXDeg.toFixed(2)}deg) scale(${rollXf.scale.toFixed(4)})`,
                        opacity: rollXf.opacity,
                        willChange: 'transform, opacity',
                      }
                }
                className="relative h-full w-full md:h-[calc(100dvh-2rem)] md:w-auto md:aspect-[9/16] md:max-w-[calc(100vw-11rem)] md:rounded-[24px] overflow-hidden bg-black md:border md:border-white/[0.1] md:shadow-[0_24px_80px_rgba(0,0,0,0.88)] transition-[opacity] duration-150"
              >
                {/* MEDIA LAYER: Active Video OR Full-Bleed Animated Audio/Preview Poster */}
                {isActiveVideoSlide ? (
                  <video
                    ref={attachVideoElement}
                    src={activeVideoUrl ?? undefined}
                    playsInline
                    preload="metadata"
                    controlsList="nodownload noplaybackrate"
                    disablePictureInPicture={false}
                    className={`w-full h-full bg-black block ${
                      videoFitMode === 'cover' ? 'object-cover' : 'object-contain'
                    }`}
                  />
                ) : (
                  <div className="relative w-full h-full overflow-hidden bg-[#0E0E13]">
                    {posterImageSrc ? (
                      <img
                        src={posterImageSrc}
                        alt={storyTitle}
                        referrerPolicy="no-referrer"
                        className={`w-full h-full object-cover transition-transform duration-[9000ms] ease-out ${
                          isActiveAudioSlide && isPlaying ? 'scale-[1.06]' : 'scale-100'
                        } ${!access.allowed ? 'blur-[6px] brightness-[0.45] scale-105' : ''}`}
                      />
                    ) : (
                      <div
                        className={`w-full h-full ${!access.allowed ? 'blur-[4px] brightness-[0.5]' : ''}`}
                      >
                        <StoryArtwork
                          story={currentStory}
                          aspect="poster"
                          className="!aspect-auto w-full h-full"
                        />
                      </div>
                    )}

                    {/* Subtle warm cinematic vignette for audio canvas */}
                    <div
                      aria-hidden="true"
                      className="absolute inset-0 bg-[radial-gradient(circle_at_center,transparent_32%,rgba(0,0,0,0.62)_100%)] pointer-events-none"
                    />
                  </div>
                )}

                {/* SUBTLE AMBIENT CINEMATIC PARTICLES OVERLAY WHEN IDLE DURING PLAYBACK */}
                {isCurrentEp && access.allowed && (
                  <IdleAmbientParticles active={showIdleParticles} />
                )}

                {/* TOP, BOTTOM & RIGHT-RAIL GRADIENT SCRIMS (fade out cleanly in idle mode) */}
                <div
                  aria-hidden="true"
                  className={`pointer-events-none absolute inset-x-0 top-0 h-28 bg-gradient-to-b from-black/75 via-black/30 to-transparent z-10 ${chromeFadeClass}`}
                />
                <div
                  aria-hidden="true"
                  className={`pointer-events-none absolute inset-x-0 bottom-0 h-80 bg-gradient-to-t from-black/95 via-black/65 to-transparent z-10 ${chromeFadeClass}`}
                />
                <div
                  aria-hidden="true"
                  className={`pointer-events-none absolute inset-y-0 right-0 w-24 bg-gradient-to-l from-black/55 via-black/20 to-transparent z-10 ${chromeFadeClass}`}
                />

                {/* FULL-SCREEN TAP TARGET (Tap anywhere on screen to pause/resume & wake controls) */}
                {access.allowed && !(isCurrentEp && activeChoicePoint) && !(isActiveVideoSlide && videoError) && (
                  <button
                    type="button"
                    data-testid={isCurrentEp ? 'video-play-pause-btn' : undefined}
                    onClick={
                      isCurrentEp
                        ? handleStageTap
                        : () => scrollToSlide(idx, 'smooth', true)
                    }
                    aria-label={
                      isCurrentEp
                        ? isPlaying
                          ? t('player.pause')
                          : t('player.play')
                        : `${t('player.play')} ${t('common.episode')} ${ep.episodeNumber}`
                    }
                    className="absolute inset-0 z-10 flex items-center justify-center bg-transparent focus-visible:outline-none"
                  >
                    {isCurrentEp && isLoadingMedia ? (
                      <span className="w-16 h-16 rounded-full bg-black/55 backdrop-blur-md border border-white/15 flex items-center justify-center text-[#F3C669]">
                        <Loader2 className="w-7 h-7 animate-spin" aria-hidden="true" />
                      </span>
                    ) : isCurrentEp && tapFeedback ? (
                      <span className="w-16 h-16 rounded-full bg-black/60 backdrop-blur-md border border-white/20 flex items-center justify-center text-white transition-transform duration-150 scale-105">
                        {tapFeedback === 'pause' ? (
                          <Pause className="w-7 h-7 fill-current" aria-hidden="true" />
                        ) : (
                          <Play className="w-7 h-7 fill-current ml-0.5" aria-hidden="true" />
                        )}
                      </span>
                    ) : isCurrentEp && !isPlaying ? (
                      <span className="w-16 h-16 rounded-full bg-black/55 backdrop-blur-md border border-white/20 flex items-center justify-center text-white shadow-xl transition-transform duration-150 hover:scale-105">
                        <Play className="w-7 h-7 fill-current ml-0.5" aria-hidden="true" />
                      </span>
                    ) : null}
                  </button>
                )}

                {/* DOUBLE-TAP / LIKE 3D GLASS-HEART & EMOJI BURST OVERLAY */}
                {reactionBurst && reactionBurst.epId === ep.id && (
                  reactionBurst.emoji === DEFAULT_LIKE_EMOJI ? (
                    <LikeHeart3DBurst
                      burstKey={reactionBurst.id}
                      size={260}
                      centered={reactionBurst.x < 0 || reactionBurst.y < 0}
                      x={reactionBurst.x >= 0 ? reactionBurst.x : undefined}
                      y={reactionBurst.y >= 0 ? reactionBurst.y : undefined}
                    />
                  ) : (
                    <div
                      key={reactionBurst.id}
                      aria-hidden="true"
                      style={{
                        left: reactionBurst.x >= 0 ? reactionBurst.x : '50%',
                        top: reactionBurst.y >= 0 ? reactionBurst.y : '50%',
                      }}
                      className="pointer-events-none absolute z-30 text-6xl drop-shadow-[0_8px_24px_rgba(0,0,0,0.65)] dt-reaction-burst select-none"
                    >
                      {reactionBurst.emoji}
                    </div>
                  )
                )}

                {/* TOP FLOATING BAR (fades away after 12s idle playback) */}
                <div
                  className={`absolute inset-x-0 top-0 z-20 flex items-center justify-between gap-2 px-3 pt-3 safe-top pointer-events-none ${chromeFadeClass}`}
                >
                  <button
                    type="button"
                    onClick={() => setIsExpanded(false)}
                    aria-label={t('player.collapse')}
                    className="pointer-events-auto min-w-[44px] min-h-[44px] rounded-full bg-black/45 backdrop-blur-md border border-white/15 text-white hover:bg-black/65 flex items-center justify-center transition-colors"
                  >
                    <ChevronDown className="w-5 h-5" aria-hidden="true" />
                  </button>

                  <div className="pointer-events-auto flex items-center gap-2">
                    <span className="px-3 py-1.5 rounded-full bg-black/45 backdrop-blur-md border border-white/10 text-[11px] font-mono-tabular font-semibold text-white/95">
                      Ep {ep.episodeNumber} / {slides.length}
                    </span>

                    {isCurrentEp && currentEpisode.choicePoint && !activeChoicePoint && (
                      <button
                        type="button"
                        data-testid="open-choice-btn"
                        onClick={openChoicePreview}
                        className="min-h-[36px] px-3 rounded-full bg-[#E5A93C] text-[#0B0B0E] text-xs font-semibold inline-flex items-center gap-1.5 shadow-md hover:bg-[#F3C669] transition-colors"
                      >
                        <Sparkles className="w-3.5 h-3.5" aria-hidden="true" />
                        {t('player.jumpToChoice')}
                      </button>
                    )}
                  </div>

                  <div className="pointer-events-auto flex items-center gap-1.5">
                    {isActiveVideoSlide && (
                      <button
                        type="button"
                        onClick={() =>
                          setVideoFitMode((prev) => (prev === 'cover' ? 'contain' : 'cover'))
                        }
                        aria-label={
                          videoFitMode === 'cover'
                            ? 'Fit full video frame'
                            : 'Fill vertical screen'
                        }
                        title={
                          videoFitMode === 'cover'
                            ? 'Fit full frame'
                            : 'Fill 9:16 screen'
                        }
                        className="min-w-[44px] min-h-[44px] rounded-full bg-black/45 backdrop-blur-md border border-white/15 text-white hover:bg-black/65 flex items-center justify-center transition-colors"
                      >
                        {videoFitMode === 'cover' ? (
                          <Minimize2 className="w-4 h-4" aria-hidden="true" />
                        ) : (
                          <Maximize2 className="w-4 h-4" aria-hidden="true" />
                        )}
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={closePlayer}
                      aria-label={t('player.closePlayer')}
                      className="min-w-[44px] min-h-[44px] rounded-full bg-black/45 backdrop-blur-md border border-white/15 text-white hover:bg-black/65 flex items-center justify-center transition-colors"
                    >
                      <X className="w-5 h-5" aria-hidden="true" />
                    </button>
                  </div>
                </div>

                {/* LOCKED EPISODE INLINE UNLOCK CARD (SEPARATE Watch Ad & Buy Stars buttons) */}
                {!access.allowed && authUser && walletLoading && effectivePrice > 0 && (
                    <div className="absolute inset-0 z-20 flex items-center justify-center">
                      <div className="w-11 h-11 rounded-full bg-black/70 backdrop-blur-md border border-[#E5A93C]/35 flex items-center justify-center text-[#E5A93C]">
                        <Loader2 className="w-5 h-5 animate-spin" aria-hidden="true" />
                      </div>
                    </div>
                )}
                {!access.allowed && !(authUser && walletLoading && effectivePrice > 0) && (
                    <div className="absolute inset-0 z-20 flex items-center justify-center pl-4 pr-16 sm:px-6">
                      <div
                        data-testid={`shorts-locked-card-${ep.episodeNumber}`}
                        className="w-full max-w-[280px] sm:max-w-[308px] rounded-2xl bg-[#111116]/94 backdrop-blur-xl border border-[#E5A93C]/40 p-5 text-center space-y-3.5 shadow-2xl"
                      >
                        <div className="w-11 h-11 rounded-full bg-[#E5A93C]/15 border border-[#E5A93C]/40 flex items-center justify-center mx-auto text-[#F3C669]">
                          <Lock className="w-5 h-5" aria-hidden="true" />
                        </div>
                        <div className="space-y-1">
                          <p className="text-xs font-mono-tabular text-[#E5A93C]">
                            {t('common.episode')} {ep.episodeNumber}
                          </p>
                          <h3 className="font-display text-lg font-semibold text-[#F5F3EE] leading-snug">
                            {epTitle}
                          </h3>
                          <p className="text-xs text-[#A39E93] tabular-nums">
                            {lang === 'hi'
                              ? `अनलॉक करने के लिए ${effectivePrice} स्टार्स चाहिए · बैलेंस: ${wallet.balance} ★`
                              : `Unlock for ${effectivePrice} Stars · Balance: ${wallet.balance} ★`}
                          </p>
                        </div>

                        {unlockError && (
                          <p
                            role="alert"
                            className="text-xs text-rose-300 bg-rose-950/50 border border-rose-500/25 rounded-lg px-3 py-2"
                          >
                            {unlockError}
                          </p>
                        )}

                        <div className="space-y-2">
                          {canUseDaily && (
                            <button
                              type="button"
                              disabled={unlockBusyEpId === ep.id}
                              onClick={() => void handleInlineDailyUnlock(ep)}
                              className="w-full min-h-[42px] px-4 rounded-xl bg-[#1C1C22] border border-white/15 text-[#F5F3EE] hover:border-[#E5A93C]/50 text-xs font-semibold inline-flex items-center justify-center gap-2 transition-colors disabled:opacity-50"
                            >
                              <Gift className="w-4 h-4 text-[#E5A93C]" aria-hidden="true" />
                              {lang === 'hi'
                                ? `मुफ़्त डेली अनलॉक (${remainingDaily} शेष)`
                                : `Use Daily Free Unlock (${remainingDaily} left)`}
                            </button>
                          )}

                          {/* SEPARATE Rewarded Ad Button */}
                          {adConfig.enabled && (
                            <button
                              type="button"
                              data-testid={`shorts-watch-ad-btn-${ep.episodeNumber}`}
                              disabled={!adEligibility.allowed}
                              onClick={() => setShowAdModal(true)}
                              className="w-full min-h-[44px] px-4 rounded-xl bg-emerald-500/20 border border-emerald-400/45 text-emerald-200 hover:bg-emerald-500/30 disabled:opacity-50 text-xs font-semibold inline-flex items-center justify-center gap-2 transition-colors"
                            >
                              <Tv className="w-4 h-4" aria-hidden="true" />
                              {adEligibility.allowed
                                ? lang === 'hi'
                                  ? `विज्ञापन देखें और +${adConfig.rewardStars} स्टार्स कमाएँ`
                                  : `Watch Ad & Earn +${adConfig.rewardStars} Stars`
                                : lang === 'hi'
                                  ? 'आज की विज्ञापन सीमा पूरी'
                                  : 'Daily Ad Limit Reached'}
                            </button>
                          )}

                          {/* SEPARATE Buy Stars / Unlock with Stars Button */}
                          {canAffordCoins ? (
                            <button
                              type="button"
                              data-testid={`shorts-buy-stars-btn-${ep.episodeNumber}`}
                              disabled={unlockBusyEpId === ep.id}
                              onClick={() => void handleInlineCoinUnlock(ep)}
                              className="w-full min-h-[44px] px-4 rounded-xl bg-[#E5A93C] text-[#0B0B0E] hover:bg-[#F3C669] text-xs font-semibold inline-flex items-center justify-center gap-2 transition-colors disabled:opacity-50"
                            >
                              {unlockBusyEpId === ep.id ? (
                                <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                              ) : (
                                <Star className="w-4 h-4 fill-current" aria-hidden="true" />
                              )}
                              {lang === 'hi'
                                ? `${effectivePrice} स्टार्स से अनलॉक करें`
                                : `Unlock for ${effectivePrice} Stars`}
                            </button>
                          ) : (
                            <button
                              type="button"
                              data-testid={`shorts-buy-stars-btn-${ep.episodeNumber}`}
                              onClick={() => {
                                setIsExpanded(false);
                                navigate('/wallet');
                              }}
                              className="w-full min-h-[44px] px-4 rounded-xl bg-[#E5A93C] text-[#0B0B0E] hover:bg-[#F3C669] text-xs font-semibold inline-flex items-center justify-center gap-2 transition-colors"
                            >
                              <Star className="w-4 h-4 fill-current" aria-hidden="true" />
                              {lang === 'hi' ? 'स्टार्स खरीदें' : 'Buy Stars'}
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                )}

                {/* VIDEO ERROR OVERLAY */}
                {isActiveVideoSlide && videoError && (
                  <div className="absolute inset-0 z-20 flex items-center justify-center p-5 bg-black/75 backdrop-blur-sm">
                    <div className="w-full max-w-[300px] rounded-2xl bg-[#141418] border border-white/10 p-5 text-center space-y-3">
                      <AlertCircle className="w-8 h-8 text-rose-400 mx-auto" aria-hidden="true" />
                      <p className="text-xs text-[#D6D2C9] leading-relaxed">{videoError}</p>
                      <div className="flex flex-wrap items-center justify-center gap-2">
                        {!videoError.toLowerCase().includes('media unavailable') && (
                          <button
                            type="button"
                            onClick={() => void retryVideoLoad()}
                            className="min-h-[44px] px-4 rounded-xl bg-[#E5A93C] text-[#0B0B0E] text-xs font-semibold inline-flex items-center gap-1.5"
                          >
                            <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                            Retry
                          </button>
                        )}
                        {canSwitchFormat && (
                          <button
                            type="button"
                            onClick={() => void switchFormat('audio')}
                            className="min-h-[44px] px-4 rounded-xl bg-[#1C1C22] border border-white/15 text-[#F5F3EE] text-xs font-semibold inline-flex items-center gap-1.5"
                          >
                            <Headphones className="w-3.5 h-3.5" aria-hidden="true" />
                            {t('player.audioMode')}
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                )}

                {/* INTERACTIVE CHOICE OVERLAY */}
                {isCurrentEp && activeChoicePoint && (
                  <div className="absolute inset-x-3 bottom-24 z-30 max-h-[60%] overflow-y-auto">
                    <ChoiceOverlay
                      choicePoint={activeChoicePoint}
                      onSelectOption={(opt) => void chooseBranchOption(opt)}
                      onRewind={dismissChoiceAndRewind}
                    />
                  </div>
                )}

                {/* RIGHT-HAND VERTICAL SHORTS ACTION RAIL (compact; Save, Speed & Details live inside More) */}
                <div
                  className={`absolute right-2.5 bottom-[114px] z-20 flex flex-col items-center gap-2 ${chromeFadeClass}`}
                >
                  {/* Merged Per-Episode Like + Reaction Button (tap = like, hold = 4 emojis + ⌄ picker) */}
                  <div className="relative flex flex-col items-center">
                    {reactionPickerEpId === ep.id && (
                      <div
                        data-testid="shorts-reaction-popover"
                        onClick={(e) => e.stopPropagation()}
                        className="absolute right-[52px] top-0 z-40 h-10 dt-reaction-popover flex items-center gap-0.5 px-1 rounded-full bg-[#121218]/95 backdrop-blur-xl border border-white/15 shadow-2xl"
                      >
                        {EPISODE_REACTIONS.map((item) => {
                          const selected = activeEngagement.myEmoji === item.emoji;
                          return (
                            <button
                              key={item.kind}
                              type="button"
                              data-testid={`shorts-react-emoji-${item.kind}`}
                              aria-label={lang === 'hi' ? item.labelHi : item.labelEn}
                              onClick={() => {
                                applyMergedReaction(ep, item.emoji, { forceSet: true });
                                setReactionPickerEpId(null);
                                setReactionMoreEmojisOpen(false);
                              }}
                              className={`w-8 h-8 rounded-full flex items-center justify-center p-0 transition-transform hover:scale-115 active:scale-95 shrink-0 ${
                                selected ? 'bg-[#E5A93C]/25 ring-1 ring-[#E5A93C]' : 'hover:bg-white/10'
                              }`}
                            >
                              <span className="text-[19px] leading-none flex items-center justify-center select-none">
                                {item.emoji}
                              </span>
                            </button>
                          );
                        })}
                        {isLikelyTouchDevice() ? (
                          <label
                            data-testid="shorts-react-more-chevron"
                            title={lang === 'hi' ? 'कीबोर्ड से इमोजी चुनें' : 'Pick emoji from keyboard'}
                            className={`relative w-8 h-8 rounded-full border flex items-center justify-center transition-colors shrink-0 cursor-pointer focus-within:ring-2 focus-within:ring-[#E5A93C]/70 ${
                              reactionMoreEmojisOpen
                                ? 'bg-[#E5A93C]/30 border-[#F3C669] text-[#F3C669]'
                                : 'bg-[#3C3019]/85 border-[#E5A93C]/85 text-[#F3C669] hover:bg-[#E5A93C]/25'
                            }`}
                          >
                            <Plus
                              className="w-4 h-4 stroke-[2.5] pointer-events-none"
                              aria-hidden="true"
                            />
                            <input
                              ref={customEmojiInputRef}
                              type="text"
                              data-testid="shorts-emoji-keyboard-input"
                              value={customEmojiInput}
                              onFocus={() => setReactionMoreEmojisOpen(true)}
                              onBlur={() => setReactionMoreEmojisOpen(false)}
                              onChange={(e) => {
                                const val = e.target.value;
                                const picked = extractFirstReactionEmoji(val);
                                if (picked) {
                                  applyMergedReaction(ep, picked, { forceSet: true });
                                  setCustomEmojiInput('');
                                  setReactionPickerEpId(null);
                                  setReactionMoreEmojisOpen(false);
                                } else {
                                  setCustomEmojiInput('');
                                }
                              }}
                              enterKeyHint="done"
                              autoComplete="off"
                              autoCorrect="off"
                              spellCheck={false}
                              aria-label={lang === 'hi' ? 'कीबोर्ड से इमोजी चुनें' : 'Pick emoji from keyboard'}
                              className="absolute inset-0 w-full h-full opacity-0 cursor-pointer rounded-full text-transparent caret-transparent bg-transparent border-0 outline-none"
                            />
                          </label>
                        ) : (
                          <button
                            type="button"
                            data-testid="shorts-react-more-chevron"
                            aria-expanded={reactionMoreEmojisOpen}
                            aria-label={lang === 'hi' ? 'और इमोजी चुनें' : 'More emojis'}
                            title={lang === 'hi' ? 'और इमोजी चुनें' : 'More emojis'}
                            onClick={(e) => {
                              e.stopPropagation();
                              setReactionMoreEmojisOpen((prev) => !prev);
                            }}
                            className={`w-8 h-8 rounded-full border flex items-center justify-center transition-colors shrink-0 cursor-pointer ${
                              reactionMoreEmojisOpen
                                ? 'bg-[#E5A93C]/30 border-[#F3C669] text-[#F3C669]'
                                : 'bg-[#3C3019]/85 border-[#E5A93C]/85 text-[#F3C669] hover:bg-[#E5A93C]/25'
                            }`}
                          >
                            <Plus
                              className={`w-4 h-4 stroke-[2.5] transition-transform ${reactionMoreEmojisOpen ? 'rotate-45' : ''}`}
                              aria-hidden="true"
                            />
                          </button>
                        )}

                        {reactionMoreEmojisOpen && !isLikelyTouchDevice() && (
                          <div
                            data-testid="shorts-desktop-emoji-picker"
                            onClick={(e) => e.stopPropagation()}
                            className="absolute right-0 bottom-[48px] z-50 w-[252px] p-2.5 rounded-2xl bg-[#121218]/98 backdrop-blur-xl border border-white/15 shadow-2xl grid grid-cols-6 gap-1"
                          >
                            {EXTENDED_REACTION_EMOJIS.map((emoji) => {
                              const selected = activeEngagement.myEmoji === emoji;
                              return (
                                <button
                                  key={emoji}
                                  type="button"
                                  data-testid={`shorts-desktop-emoji-${emoji}`}
                                  onClick={() => {
                                    applyMergedReaction(ep, emoji, { forceSet: true });
                                    setReactionPickerEpId(null);
                                    setReactionMoreEmojisOpen(false);
                                  }}
                                  className={`w-9 h-9 rounded-full flex items-center justify-center text-[20px] leading-none transition-transform hover:scale-115 active:scale-95 ${
                                    selected ? 'bg-[#E5A93C]/25 ring-1 ring-[#E5A93C]' : 'hover:bg-white/10'
                                  }`}
                                >
                                  <span className="leading-none flex items-center justify-center select-none">
                                    {emoji}
                                  </span>
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    )}

                    <button
                      type="button"
                      data-testid={`shorts-like-btn-${ep.episodeNumber}`}
                      onPointerDown={(e) => {
                        e.stopPropagation();
                        resetIdleTimer();
                        longPressTriggeredRef.current = false;
                        if (longPressTimerRef.current) window.clearTimeout(longPressTimerRef.current);
                        longPressTimerRef.current = window.setTimeout(() => {
                          longPressTriggeredRef.current = true;
                          setReactionPickerEpId(ep.id);
                          setReactionMoreEmojisOpen(false);
                        }, 420);
                      }}
                      onPointerUp={() => {
                        if (longPressTimerRef.current) {
                          window.clearTimeout(longPressTimerRef.current);
                          longPressTimerRef.current = null;
                        }
                      }}
                      onPointerCancel={() => {
                        if (longPressTimerRef.current) {
                          window.clearTimeout(longPressTimerRef.current);
                          longPressTimerRef.current = null;
                        }
                      }}
                      onPointerLeave={() => {
                        if (longPressTimerRef.current) {
                          window.clearTimeout(longPressTimerRef.current);
                          longPressTimerRef.current = null;
                        }
                      }}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        setReactionPickerEpId(ep.id);
                        setReactionMoreEmojisOpen(false);
                      }}
                      onClick={(e) => {
                        e.stopPropagation();
                        resetIdleTimer();
                        if (longPressTriggeredRef.current) {
                          longPressTriggeredRef.current = false;
                          return;
                        }
                        if (reactionPickerEpId === ep.id) {
                          setReactionPickerEpId(null);
                          setReactionMoreEmojisOpen(false);
                          return;
                        }
                        const targetEmoji =
                          isCurrentEp && activeEngagement.myEmoji
                            ? activeEngagement.myEmoji
                            : DEFAULT_LIKE_EMOJI;
                        applyMergedReaction(ep, targetEmoji);
                      }}
                      aria-pressed={Boolean(isCurrentEp && (activeEngagement.myEmoji || epLiked))}
                      aria-label={
                        lang === 'hi'
                          ? `एपिसोड ${ep.episodeNumber} लाइक या रिएक्ट करें (दबाए रखें)`
                          : `Like or hold to react to Ep ${ep.episodeNumber}`
                      }
                      className="min-w-[44px] min-h-[44px] flex flex-col items-center justify-center gap-0.5 text-white group select-none"
                    >
                      <span
                        className={`w-10 h-10 rounded-full backdrop-blur-md border flex items-center justify-center shadow-lg transition-colors ${
                          isCurrentEp && (activeEngagement.myEmoji || epLiked)
                            ? 'bg-rose-500/35 border-rose-400/75 text-rose-300'
                            : 'bg-black/60 border-white/20 text-white group-hover:bg-black/80'
                        } ${
                          reactionBurst &&
                          reactionBurst.epId === ep.id &&
                          reactionBurst.emoji === DEFAULT_LIKE_EMOJI
                            ? 'dt-like-btn-pop'
                            : ''
                        }`}
                      >
                        {isCurrentEp && activeEngagement.myEmoji && activeEngagement.myEmoji !== DEFAULT_LIKE_EMOJI ? (
                          <span className="w-full h-full flex items-center justify-center text-[20px] leading-none select-none">
                            {activeEngagement.myEmoji}
                          </span>
                        ) : (
                          <Heart
                            className={`w-4 h-4 ${isCurrentEp && (activeEngagement.myEmoji || epLiked) ? 'fill-current' : ''}`}
                            aria-hidden="true"
                          />
                        )}
                      </span>
                      <span className="text-[10px] font-semibold text-white drop-shadow-[0_1px_3px_rgba(0,0,0,0.95)] tabular-nums">
                        {isCurrentEp && activeEngagement.totalReactions > 0
                          ? activeEngagement.totalReactions
                          : epLiked
                            ? lang === 'hi'
                              ? 'पसंद'
                              : 'Liked'
                            : lang === 'hi'
                              ? 'लाइक'
                              : 'Like'}
                      </span>
                    </button>
                  </div>

                  {/* Per-Episode Comments & Reactions (Sign-In Required to react/comment) */}
                  <button
                    type="button"
                    data-testid={`shorts-comments-btn-${ep.episodeNumber}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      resetIdleTimer();
                      setEngagementEpisode(ep);
                    }}
                    aria-label={
                      lang === 'hi'
                        ? `एपिसोड ${ep.episodeNumber} टिप्पणी और प्रतिक्रियाएँ`
                        : `Episode ${ep.episodeNumber} comments and reactions`
                    }
                    className="min-w-[44px] min-h-[44px] flex flex-col items-center justify-center gap-0.5 text-white group"
                  >
                    <span className="w-10 h-10 rounded-full bg-black/60 backdrop-blur-md border border-white/20 text-white group-hover:bg-black/80 group-hover:border-[#E5A93C]/65 flex items-center justify-center shadow-lg transition-colors">
                      <MessageCircle className="w-4 h-4" aria-hidden="true" />
                    </span>
                    <span className="text-[10px] font-semibold text-white drop-shadow-[0_1px_3px_rgba(0,0,0,0.95)]">
                      {lang === 'hi' ? 'चर्चा' : 'Discuss'}
                    </span>
                  </button>

                  {/* Audio ⇄ Video Switcher (shown on hybrid unlocked episodes) */}
                  {isCurrentEp && access.allowed && epFormats.canSwitch && (
                    <div data-testid="format-switcher" className="flex flex-col items-center">
                      <button
                        type="button"
                        data-testid={
                          activeFormat === 'video' ? 'switch-to-audio-btn' : 'switch-to-video-btn'
                        }
                        onClick={(e) => {
                          e.stopPropagation();
                          resetIdleTimer();
                          void switchFormat(activeFormat === 'video' ? 'audio' : 'video');
                        }}
                        aria-label={t('player.switchFormat')}
                        className="min-w-[44px] min-h-[44px] flex flex-col items-center justify-center gap-0.5 text-white group"
                      >
                        <span className="w-10 h-10 rounded-full bg-[#E5A93C] border border-[#F3C669] text-[#0B0B0E] group-hover:bg-[#F3C669] flex items-center justify-center shadow-lg transition-colors">
                          {activeFormat === 'video' ? (
                            <Headphones className="w-4 h-4" aria-hidden="true" />
                          ) : (
                            <Film className="w-4 h-4" aria-hidden="true" />
                          )}
                        </span>
                        <span className="text-[10px] font-semibold text-white drop-shadow-[0_1px_3px_rgba(0,0,0,0.95)]">
                          {activeFormat === 'video'
                            ? t('player.audioMode')
                            : t('player.videoMode')}
                        </span>
                      </button>
                    </div>
                  )}

                  {/* Mute / Unmute (shown on unlocked slides) */}
                  {access.allowed && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        resetIdleTimer();
                        toggleMute();
                      }}
                      aria-label={isMuted ? 'Unmute audio' : 'Mute audio'}
                      className="min-w-[44px] min-h-[44px] flex flex-col items-center justify-center gap-0.5 text-white group"
                    >
                      <span className="w-10 h-10 rounded-full bg-black/60 backdrop-blur-md border border-white/20 text-white group-hover:bg-black/80 flex items-center justify-center shadow-lg transition-colors">
                        {isMuted ? (
                          <VolumeX className="w-4 h-4 text-rose-300" aria-hidden="true" />
                        ) : (
                          <Volume2 className="w-4 h-4" aria-hidden="true" />
                        )}
                      </span>
                      <span className="text-[10px] font-semibold text-white drop-shadow-[0_1px_3px_rgba(0,0,0,0.95)]">
                        {isMuted
                          ? lang === 'hi'
                            ? 'म्यूट'
                            : 'Muted'
                          : lang === 'hi'
                            ? 'साउंड'
                            : 'Sound'}
                      </span>
                    </button>
                  )}

                  {/* More Menu (houses Save, Playback Speed & Episode Details) */}
                  <button
                    type="button"
                    data-testid={isCurrentEp ? 'shorts-more-btn' : `shorts-more-btn-${ep.episodeNumber}`}
                    aria-expanded={moreMenuEpisode?.id === ep.id}
                    aria-label={lang === 'hi' ? 'और विकल्प' : 'More options'}
                    onClick={(e) => {
                      e.stopPropagation();
                      resetIdleTimer();
                      setMoreMenuEpisode(ep);
                    }}
                    className="min-w-[44px] min-h-[44px] flex flex-col items-center justify-center gap-0.5 text-white group"
                  >
                    <span
                      className={`w-10 h-10 rounded-full backdrop-blur-md border flex items-center justify-center shadow-lg transition-colors ${
                        epSaved
                          ? 'bg-black/60 border-[#E5A93C]/70 text-[#F3C669] group-hover:bg-black/80'
                          : 'bg-black/60 border-white/20 text-white group-hover:bg-black/80 group-hover:border-[#E5A93C]/65'
                      }`}
                    >
                      <MoreHorizontal className="w-4 h-4" aria-hidden="true" />
                    </span>
                    <span className="text-[10px] font-semibold text-white drop-shadow-[0_1px_3px_rgba(0,0,0,0.95)]">
                      {lang === 'hi' ? 'और' : 'More'}
                    </span>
                  </button>
                </div>

                {/* BOTTOM-LEFT OVERLAY (positioned cleanly above the raised seek slider & transport bar) */}
                {!(isCurrentEp && activeChoicePoint) && (
                  <div
                    className={`absolute inset-x-0 bottom-[112px] z-20 pl-3.5 pr-[72px] pb-1.5 space-y-2 pointer-events-none ${chromeFadeClass}`}
                  >
                    {isCurrentEp && errorMessage && (
                      <p
                        role="alert"
                        className="pointer-events-auto text-xs text-rose-200 bg-rose-950/75 backdrop-blur-md border border-rose-500/30 rounded-lg px-3 py-1.5"
                      >
                        {errorMessage}
                      </p>
                    )}

                    {/* Creator Avatar + @handle + Crisp White Subscribe Pill */}
                    <div className="pointer-events-auto flex items-center gap-2 flex-wrap">
                      <div className="w-8 h-8 rounded-full overflow-hidden border border-white/25 bg-[#1C1C24] shrink-0 flex items-center justify-center text-xs font-bold text-[#F3C669]">
                        {creatorAvatar ? (
                          <img
                            src={creatorAvatar}
                            alt={currentStory.creatorName}
                            referrerPolicy="no-referrer"
                            className="w-full h-full object-cover"
                          />
                        ) : (
                          <span>{creatorInitials}</span>
                        )}
                      </div>

                      <span className="text-xs sm:text-sm font-semibold text-white drop-shadow truncate max-w-[150px] sm:max-w-[190px]">
                        {creatorHandle}
                      </span>

                      {!isOwnChannel && (
                        <button
                          type="button"
                          data-testid={isCurrentEp ? 'shorts-subscribe-btn' : undefined}
                          aria-pressed={followingCreator}
                          onClick={(e) => {
                            e.stopPropagation();
                            resetIdleTimer();
                            void toggleBookmark('creator_follow', currentStory.creatorId);
                          }}
                          className={`min-h-[32px] px-3 py-1 rounded-full text-xs font-semibold transition-colors whitespace-nowrap ${
                            followingCreator
                              ? 'bg-white/20 backdrop-blur-md text-white border border-white/30 hover:bg-white/30'
                              : 'bg-white text-[#0B0B0E] hover:bg-white/90 shadow-md'
                          }`}
                        >
                          {followingCreator
                            ? lang === 'hi'
                              ? 'सब्सक्राइब्ड'
                              : 'Subscribed'
                            : lang === 'hi'
                              ? 'सब्सक्राइब'
                              : 'Subscribe'}
                        </button>
                      )}
                    </div>

                    {/* Episode Title & Compact One-Line Hook */}
                    <div className="space-y-0.5">
                      <h2 className="font-display text-sm sm:text-base font-bold text-white leading-snug line-clamp-1 drop-shadow-[0_1px_6px_rgba(0,0,0,0.85)]">
                        Ep {ep.episodeNumber} · {epTitle}
                      </h2>
                      {epDesc && (
                        <p className="text-[11px] text-white/80 line-clamp-1 drop-shadow">
                          {epDesc}
                        </p>
                      )}
                    </div>

                    {/* Episodes Pill (replaces story title pill with identical shape & icon) + Next Episode Quick Pill */}
                    <div className="pointer-events-auto flex items-center justify-between gap-2 flex-wrap">
                      <button
                        type="button"
                        data-testid={isCurrentEp ? 'shorts-episodes-btn' : `shorts-episodes-btn-${ep.episodeNumber}`}
                        aria-expanded={episodesDrawerOpen}
                        aria-label={t('story.episodesHeading')}
                        onClick={(e) => {
                          e.stopPropagation();
                          resetIdleTimer();
                          setEpisodesDrawerOpen(true);
                        }}
                        className="inline-flex items-center gap-1.5 max-w-full px-2.5 py-1 rounded-full bg-black/50 hover:bg-black/70 backdrop-blur-md border border-white/12 hover:border-[#E5A93C]/50 text-[11px] text-white/95 active:scale-[0.98] transition-all cursor-pointer"
                      >
                        {isActiveVideoSlide ? (
                          <Film className="w-3.5 h-3.5 text-[#E5A93C] shrink-0" aria-hidden="true" />
                        ) : (
                          <Music2
                            className="w-3.5 h-3.5 text-[#E5A93C] shrink-0"
                            aria-hidden="true"
                          />
                        )}
                        <span className="truncate max-w-[140px] sm:max-w-[180px] font-medium">
                          {lang === 'hi' ? 'एपिसोड' : 'Episodes'}
                        </span>
                        {isCurrentEp && isPlaying && (
                          <span
                            aria-hidden="true"
                            className="inline-flex items-end gap-[2px] h-3 shrink-0"
                          >
                            <span className="w-[2px] h-3 bg-[#E5A93C] rounded-full dt-eq-bar" />
                            <span className="w-[2px] h-3 bg-[#E5A93C] rounded-full dt-eq-bar dt-eq-bar-delay-1" />
                            <span className="w-[2px] h-3 bg-[#E5A93C] rounded-full dt-eq-bar dt-eq-bar-delay-2" />
                          </span>
                        )}
                      </button>

                      {nextEpInSeries && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            scrollToSlide(idx + 1, 'smooth', true);
                          }}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-white/12 hover:bg-white/20 backdrop-blur-md text-[11px] text-white/90 transition-colors"
                        >
                          <span>
                            {lang === 'hi'
                              ? `अगला: एपिसोड ${nextEpInSeries.episodeNumber}`
                              : `Next: Ep ${nextEpInSeries.episodeNumber}`}
                          </span>
                          <ChevronDown className="w-3 h-3" aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  </div>
                )}

                {/* RAISED SEEK SLIDER + TRANSPORT BAR (-10s, PLAY/PAUSE, +10s) DIRECTLY BELOW IT */}
                {access.allowed && !(isCurrentEp && activeChoicePoint) && (
                  <div
                    data-testid={`shorts-bottom-controls-${ep.episodeNumber}`}
                    onClick={(e) => e.stopPropagation()}
                    className={`absolute inset-x-0 bottom-0 z-20 px-4 pt-2 pb-3.5 safe-bottom bg-gradient-to-t from-black/95 via-black/75 to-transparent space-y-2 ${chromeFadeClass}`}
                  >
                    {/* Raised Seek Slider + Timecodes */}
                    <div className="space-y-1">
                      <div className="flex items-center justify-between text-[10px] font-mono-tabular text-white/85">
                        <span>{formatDuration(slideCurrentTime)}</span>
                        <span>{formatDuration(safeDuration)}</span>
                      </div>
                      <div className="relative h-5 flex items-center group">
                        <div className="w-full h-[4px] group-hover:h-[5px] rounded-full bg-white/25 overflow-hidden transition-[height] duration-150">
                          <div
                            className="h-full bg-[#E5A93C] rounded-full"
                            style={{ width: `${progressPct}%` }}
                          />
                        </div>
                        <label htmlFor={`shorts-seek-${ep.id}`} className="sr-only">
                          Seek playback position
                        </label>
                        <input
                          id={`shorts-seek-${ep.id}`}
                          data-testid={`shorts-seek-slider-${ep.episodeNumber}`}
                          type="range"
                          min={0}
                          max={safeDuration}
                          step={1}
                          value={Math.min(safeDuration, slideCurrentTime)}
                          onPointerDown={() => {
                            setIsScrubbing(true);
                            resetIdleTimer();
                          }}
                          onPointerUp={() => {
                            setIsScrubbing(false);
                            resetIdleTimer();
                          }}
                          onChange={(e) => {
                            resetIdleTimer();
                            if (isCurrentEp) {
                              seekTo(Number(e.target.value));
                            }
                          }}
                          className="dt-shorts-scrubber absolute inset-0 w-full h-full"
                        />
                      </div>
                    </div>

                    {/* Centered Transport Row directly below seek slider: -10s | Play/Pause | +10s */}
                    <div className="flex items-center justify-center gap-6 pt-0.5">
                      <button
                        type="button"
                        data-testid={`shorts-skip-back-${ep.episodeNumber}`}
                        onClick={() => {
                          resetIdleTimer();
                          if (isCurrentEp) skipBy(-10);
                        }}
                        aria-label={lang === 'hi' ? '10 सेकंड पीछे' : 'Rewind 10 seconds'}
                        className="min-h-[44px] px-3.5 rounded-full bg-white/10 hover:bg-white/20 border border-white/15 text-white text-xs font-mono-tabular font-semibold inline-flex items-center gap-1.5 backdrop-blur-md transition-colors active:scale-95"
                      >
                        <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>-10s</span>
                      </button>

                      <button
                        type="button"
                        data-testid={`shorts-transport-play-${ep.episodeNumber}`}
                        onClick={() => {
                          resetIdleTimer();
                          if (isCurrentEp) {
                            void togglePlayPause();
                          } else {
                            scrollToSlide(idx, 'smooth', true);
                          }
                        }}
                        aria-label={
                          isCurrentEp && isPlaying ? t('player.pause') : t('player.play')
                        }
                        className="w-12 h-12 rounded-full bg-[#E5A93C] hover:bg-[#F3C669] text-[#0B0B0E] flex items-center justify-center shadow-[0_6px_20px_rgba(229,169,60,0.4)] transition-transform active:scale-95"
                      >
                        {isCurrentEp && isPlaying ? (
                          <Pause className="w-5 h-5 fill-current" aria-hidden="true" />
                        ) : (
                          <Play className="w-5 h-5 fill-current ml-0.5" aria-hidden="true" />
                        )}
                      </button>

                      <button
                        type="button"
                        data-testid={`shorts-skip-fwd-${ep.episodeNumber}`}
                        onClick={() => {
                          resetIdleTimer();
                          if (isCurrentEp) skipBy(10);
                        }}
                        aria-label={lang === 'hi' ? '10 सेकंड आगे' : 'Forward 10 seconds'}
                        className="min-h-[44px] px-3.5 rounded-full bg-white/10 hover:bg-white/20 border border-white/15 text-white text-xs font-mono-tabular font-semibold inline-flex items-center gap-1.5 backdrop-blur-md transition-colors active:scale-95"
                      >
                        <span>+10s</span>
                        <RotateCw className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </section>
          );
        })}
      </div>

      {/* DESKTOP SIDE UP/DOWN SHORTS NAVIGATION CHEVRONS (fades out cleanly in idle mode) */}
      {isExpanded && slides.length > 1 && (
        <div
          className={`hidden md:flex fixed right-6 top-1/2 -translate-y-1/2 z-30 flex-col items-center gap-3 ${chromeFadeClass}`}
        >
          <button
            type="button"
            data-testid="shorts-prev-ep-btn"
            disabled={!canStepPrev}
            onClick={() => scrollToSlide(focusedIndex - 1, 'smooth', true)}
            aria-label={t('player.prevEpisode')}
            className="w-12 h-12 rounded-full bg-[#18181F]/90 backdrop-blur-md border border-white/12 text-white hover:bg-[#24242F] hover:border-[#E5A93C]/50 disabled:opacity-30 disabled:pointer-events-none flex items-center justify-center shadow-xl transition-colors"
          >
            <ChevronUp className="w-6 h-6" aria-hidden="true" />
          </button>

          <span className="text-[11px] font-mono-tabular text-[#A39E93] tabular-nums">
            {focusedIndex + 1}/{slides.length}
          </span>

          <button
            type="button"
            data-testid="shorts-next-ep-btn"
            disabled={!canStepNext}
            onClick={() => scrollToSlide(focusedIndex + 1, 'smooth', true)}
            aria-label={t('player.nextEpisode')}
            className="w-12 h-12 rounded-full bg-[#18181F]/90 backdrop-blur-md border border-white/12 text-white hover:bg-[#24242F] hover:border-[#E5A93C]/50 disabled:opacity-30 disabled:pointer-events-none flex items-center justify-center shadow-xl transition-colors"
          >
            <ChevronDown className="w-6 h-6" aria-hidden="true" />
          </button>
        </div>
      )}

      {/* EPISODE DETAILS SHEET (Opened by the "i" button above Like) */}
      {isExpanded && detailsEpisode && (
        <div
          data-testid="shorts-details-backdrop"
          className="fixed inset-0 z-40 bg-black/70 backdrop-blur-sm flex items-end md:items-center md:justify-end"
          onClick={() => setDetailsEpisode(null)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={lang === 'hi' ? 'एपिसोड विवरण' : 'Episode Details'}
            data-testid="shorts-details-sheet"
            onClick={(e) => e.stopPropagation()}
            className="w-full md:w-[390px] max-h-[80dvh] md:h-full md:max-h-full bg-[#121218] border-t md:border-t-0 md:border-l border-white/12 rounded-t-3xl md:rounded-none flex flex-col overflow-hidden shadow-2xl"
          >
            <div className="px-5 py-4 border-b border-white/[0.08] flex items-center justify-between gap-3 shrink-0">
              <div className="min-w-0">
                <p className="text-[11px] uppercase tracking-[0.14em] text-[#E5A93C] font-semibold">
                  {lang === 'hi' ? 'एपिसोड विवरण' : 'Episode Details'}
                </p>
                <h3 className="font-display text-lg font-semibold text-[#F5F3EE] truncate">
                  Ep {detailsEpisode.episodeNumber} ·{' '}
                  {lang === 'hi' ? detailsEpisode.titleHi : detailsEpisode.title}
                </h3>
              </div>
              <button
                type="button"
                data-testid="shorts-details-close"
                onClick={() => setDetailsEpisode(null)}
                aria-label={lang === 'hi' ? 'विवरण बंद करें' : 'Close episode details'}
                className="min-w-[44px] min-h-[44px] rounded-full bg-white/5 hover:bg-white/10 text-[#F5F3EE] flex items-center justify-center transition-colors"
              >
                <X className="w-5 h-5" aria-hidden="true" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-5 space-y-5">
              {/* Metadata Row */}
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-[#1B1B24] border border-white/10 text-[#F5F3EE] font-mono-tabular">
                  <Clock className="w-3.5 h-3.5 text-[#E5A93C]" aria-hidden="true" />
                  {formatEpisodeDurationOrUnknown(
                    resolveDisplayEpisodeDurationSec(detailsEpisode),
                    formatDuration
                  )}
                </span>
                <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-[#1B1B24] border border-white/10 text-[#F5F3EE]">
                  {detailsEpisode.videoMediaRef ? (
                    <>
                      <Film className="w-3.5 h-3.5 text-[#E5A93C]" aria-hidden="true" />
                      {detailsEpisode.audioRef ? 'Audio + Video' : 'Video'}
                    </>
                  ) : (
                    <>
                      <Headphones className="w-3.5 h-3.5 text-[#E5A93C]" aria-hidden="true" />
                      Audio
                    </>
                  )}
                </span>
                <span className="inline-flex items-center gap-1 px-3 py-1 rounded-full bg-[#E5A93C]/15 border border-[#E5A93C]/40 text-[#F3C669] tabular-nums">
                  <Star className="w-3.5 h-3.5 fill-current" aria-hidden="true" />
                  {resolveEffectiveEpisodePrice(detailsEpisode, currentStory) === 0
                    ? t('common.free')
                    : `${resolveEffectiveEpisodePrice(detailsEpisode, currentStory)} ${t('coins.unit')}`}
                </span>
              </div>

              {/* Episode Description */}
              <div className="space-y-2">
                <h4 className="text-xs font-semibold uppercase tracking-wider text-[#A39E93]">
                  {lang === 'hi' ? 'इस एपिसोड के बारे में' : 'About this Episode'}
                </h4>
                <p className="text-sm text-[#E4E0D8] leading-relaxed whitespace-pre-line">
                  {(lang === 'hi'
                    ? detailsEpisode.descriptionHi || detailsEpisode.description
                    : detailsEpisode.description || detailsEpisode.descriptionHi) ||
                    (lang === 'hi'
                      ? currentStory.synopsisHi || currentStory.synopsis
                      : currentStory.synopsis || currentStory.synopsisHi) ||
                    (lang === 'hi'
                      ? 'इस एपिसोड का संक्षिप्त विवरण जल्द जोड़ा जाएगा।'
                      : 'Episode synopsis coming soon.')}
                </p>
              </div>

              {/* Series & Creator Card */}
              <div className="rounded-2xl bg-[#181820] border border-white/[0.08] p-4 space-y-2">
                <p className="text-[11px] uppercase tracking-wider text-[#A39E93]">
                  {lang === 'hi' ? 'कहानी और रचनाकार' : 'Series & Creator'}
                </p>
                <p className="font-display text-base font-semibold text-[#F5F3EE]">
                  {storyTitle}
                </p>
                <p className="text-xs text-[#E5A93C]">
                  {currentStory.creatorName} · {creatorHandle}
                </p>
                {currentStory.synopsis && (
                  <p className="text-xs text-[#A39E93] leading-relaxed line-clamp-3 pt-1">
                    {lang === 'hi'
                      ? currentStory.synopsisHi || currentStory.synopsis
                      : currentStory.synopsis}
                  </p>
                )}
              </div>

              {/* Playback Preferences: Auto-play Next */}
              <div className="space-y-2.5">
                <label className="w-full min-h-[48px] px-4 rounded-xl bg-[#181820] border border-white/[0.08] flex items-center justify-between gap-3 cursor-pointer">
                  <span className="text-xs font-medium text-[#F5F3EE]">
                    {lang === 'hi' ? 'अगला एपिसोड अपने-आप चलाएँ' : 'Auto-play next episode'}
                  </span>
                  <input
                    type="checkbox"
                    data-testid="shorts-autoplay-toggle"
                    checked={autoPlayEnabled}
                    onChange={(e) => setAutoPlayEnabled(e.target.checked)}
                    className="w-4 h-4 accent-[#E5A93C]"
                  />
                </label>
              </div>

              {/* Quick Link to Full Story Page */}
              <button
                type="button"
                onClick={() => {
                  setDetailsEpisode(null);
                  setIsExpanded(false);
                  navigate(`/story/${currentStory.id}`);
                }}
                className="w-full min-h-[44px] px-4 rounded-xl bg-[#E5A93C] hover:bg-[#F3C669] text-[#0B0B0E] text-xs font-semibold inline-flex items-center justify-center gap-2 transition-colors"
              >
                <ExternalLink className="w-4 h-4" aria-hidden="true" />
                {lang === 'hi' ? 'पूरी कहानी का पेज खोलें' : 'Open Full Story Page'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MORE OPTIONS BOTTOM SHEET (Save, Playback Speed & Episode Details) */}
      {isExpanded && moreMenuEpisode && (() => {
        const moreTargetId = getEpisodeBookmarkTargetId(moreMenuEpisode.id);
        const moreEpSaved = isBookmarked('story_bookmark', moreTargetId);
        const moreEpAccess = checkEpisodeAccess(moreMenuEpisode);
        const moreEpTitle = lang === 'hi' ? moreMenuEpisode.titleHi : moreMenuEpisode.title;

        return (
          <div
            data-testid="shorts-more-backdrop"
            className="fixed inset-0 z-40 bg-black/45 backdrop-blur-[3px] flex items-end justify-center dt-backdrop-fade-in"
            onClick={() => setMoreMenuEpisode(null)}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-label={lang === 'hi' ? 'और विकल्प' : 'More options'}
              data-testid="shorts-more-sheet"
              onClick={(e) => e.stopPropagation()}
              className="w-full md:w-[440px] md:max-w-[92vw] max-h-[50dvh] bg-gradient-to-t from-[#0D0D12]/95 via-[#121218]/90 to-[#16161F]/80 backdrop-blur-xl border-t md:border-x border-white/15 rounded-t-3xl flex flex-col overflow-hidden shadow-[0_-20px_60px_rgba(0,0,0,0.65)] dt-sheet-slide-up"
            >
              <div className="pt-2.5 pb-1 flex justify-center shrink-0" aria-hidden="true">
                <span className="w-10 h-1 rounded-full bg-white/25" />
              </div>

              <div className="px-5 py-2.5 border-b border-white/[0.08] flex items-center justify-between gap-3 shrink-0">
                <div className="min-w-0">
                  <p className="text-[10px] uppercase tracking-[0.14em] text-[#E5A93C] font-semibold">
                    {t('common.episode')} {moreMenuEpisode.episodeNumber}
                  </p>
                  <h3 className="font-display text-sm font-semibold text-[#F5F3EE] truncate">
                    {moreEpTitle}
                  </h3>
                </div>
                <button
                  type="button"
                  data-testid="shorts-more-close"
                  onClick={() => setMoreMenuEpisode(null)}
                  aria-label={lang === 'hi' ? 'बंद करें' : 'Close more options'}
                  className="min-w-[40px] min-h-[40px] rounded-full bg-white/5 hover:bg-white/10 text-[#F5F3EE] flex items-center justify-center transition-colors shrink-0"
                >
                  <X className="w-4 h-4" aria-hidden="true" />
                </button>
              </div>

              <div className="flex-1 min-h-0 overflow-y-auto px-3 pt-2.5 pb-[calc(1.5rem+env(safe-area-inset-bottom,0px))] space-y-1.5">
                {/* Save / Bookmark */}
                <button
                  type="button"
                  data-testid="shorts-more-save-btn"
                  aria-pressed={moreEpSaved}
                  onClick={() => {
                    resetIdleTimer();
                    void toggleBookmark('story_bookmark', moreTargetId);
                  }}
                  className={`w-full min-h-[48px] px-4 rounded-xl flex items-center justify-between gap-3 transition-colors ${
                    moreEpSaved
                      ? 'bg-[#E5A93C]/15 border border-[#E5A93C]/40 text-[#F3C669]'
                      : 'bg-white/[0.04] hover:bg-white/[0.08] border border-white/[0.06] text-[#F5F3EE]'
                  }`}
                >
                  <span className="inline-flex items-center gap-3 text-sm font-medium">
                    <Bookmark
                      className={`w-4 h-4 ${moreEpSaved ? 'fill-current text-[#F3C669]' : 'text-[#E5A93C]'}`}
                      aria-hidden="true"
                    />
                    {moreEpSaved
                      ? lang === 'hi'
                        ? 'सेव्ड'
                        : 'Saved'
                      : lang === 'hi'
                        ? 'एपिसोड सेव करें'
                        : 'Save Episode'}
                  </span>
                  {moreEpSaved && <Check className="w-4 h-4 text-[#E5A93C]" aria-hidden="true" />}
                </button>

                {/* Episode Details */}
                <button
                  type="button"
                  data-testid="shorts-more-details-btn"
                  onClick={() => {
                    const target = moreMenuEpisode;
                    setMoreMenuEpisode(null);
                    setDetailsEpisode(target);
                  }}
                  className="w-full min-h-[48px] px-4 rounded-xl bg-white/[0.04] hover:bg-white/[0.08] border border-white/[0.06] text-[#F5F3EE] flex items-center justify-between gap-3 transition-colors"
                >
                  <span className="inline-flex items-center gap-3 text-sm font-medium">
                    <Info className="w-4 h-4 text-[#E5A93C]" aria-hidden="true" />
                    {lang === 'hi' ? 'एपिसोड विवरण' : 'Details'}
                  </span>
                  <ChevronUp className="w-4 h-4 rotate-90 text-[#A39E93]" aria-hidden="true" />
                </button>

                {/* Playback Speed Selector */}
                {moreEpAccess.allowed && (
                  <div
                    data-testid="shorts-more-speed-section"
                    className="rounded-xl bg-white/[0.04] border border-white/[0.06] px-4 py-3 space-y-2.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-3 text-sm font-medium text-[#F5F3EE]">
                        <Gauge className="w-4 h-4 text-[#E5A93C]" aria-hidden="true" />
                        {lang === 'hi' ? 'प्लेबैक स्पीड' : 'Speed'}
                      </span>
                      <span className="text-xs font-mono-tabular font-semibold text-[#F3C669]">
                        {playbackRate}x
                      </span>
                    </div>
                    <div className="grid grid-cols-6 gap-1.5">
                      {PLAYBACK_SPEEDS.map((rate) => {
                        const active = playbackRate === rate;
                        return (
                          <button
                            key={rate}
                            type="button"
                            data-testid={`shorts-speed-option-${rate}`}
                            aria-pressed={active}
                            onClick={() => {
                              resetIdleTimer();
                              setPlaybackRate(rate);
                            }}
                            className={`min-h-[36px] rounded-lg text-[11px] font-mono-tabular font-semibold transition-colors ${
                              active
                                ? 'bg-[#E5A93C] text-[#0B0B0E]'
                                : 'bg-white/[0.06] hover:bg-white/[0.12] text-[#E4E0D8]'
                            }`}
                          >
                            {rate}x
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        );
      })()}

      {/* EPISODES QUICK HALF-SCREEN DRAWER SHEET (Faded bottom-to-up slide, scrollable to end) */}
      {isExpanded && episodesDrawerOpen && (
        <div
          data-testid="shorts-episodes-backdrop"
          className="fixed inset-0 z-40 bg-black/45 backdrop-blur-[3px] flex items-end justify-center dt-backdrop-fade-in"
          onClick={() => setEpisodesDrawerOpen(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={t('story.episodesHeading')}
            data-testid="shorts-episodes-sheet"
            onClick={(e) => e.stopPropagation()}
            className="w-full md:w-[440px] md:max-w-[92vw] h-[50dvh] max-h-[50dvh] bg-gradient-to-t from-[#0D0D12]/94 via-[#121218]/86 to-[#16161F]/76 backdrop-blur-xl border-t md:border-x border-white/15 rounded-t-3xl flex flex-col overflow-hidden shadow-[0_-20px_60px_rgba(0,0,0,0.65)] dt-sheet-slide-up"
          >
            <div className="pt-2.5 pb-1 flex justify-center shrink-0" aria-hidden="true">
              <span className="w-10 h-1 rounded-full bg-white/25" />
            </div>

            <div className="px-5 py-3 border-b border-white/[0.08] flex items-center justify-between gap-3 shrink-0">
              <div className="min-w-0">
                <p className="text-[11px] text-[#E5A93C] truncate">{storyTitle}</p>
                <h3 className="font-display text-base sm:text-lg font-semibold text-[#F5F3EE]">
                  {t('story.episodesHeading')} ({slides.length})
                </h3>
              </div>
              <button
                type="button"
                data-testid="shorts-episodes-close"
                onClick={() => setEpisodesDrawerOpen(false)}
                aria-label="Close episodes list"
                className="min-w-[40px] min-h-[40px] rounded-full bg-white/5 hover:bg-white/10 text-[#F5F3EE] flex items-center justify-center transition-colors shrink-0"
              >
                <X className="w-5 h-5" aria-hidden="true" />
              </button>
            </div>

            <div
              data-testid="shorts-episodes-list"
              className="flex-1 min-h-0 overflow-y-auto overscroll-y-contain divide-y divide-white/[0.06] px-2 pt-2 pb-[calc(2rem+env(safe-area-inset-bottom,0px))]"
            >
              {slides.map((ep, idx) => {
                const epTitle = lang === 'hi' ? ep.titleHi : ep.title;
                const access = checkEpisodeAccess(ep);
                const price = resolveEffectiveEpisodePrice(ep, currentStory);
                const isSelected = idx === focusedIndex;

                return (
                  <button
                    key={ep.id}
                    type="button"
                    data-testid={`shorts-episodes-item-${ep.episodeNumber}`}
                    onClick={() => {
                      setEpisodesDrawerOpen(false);
                      scrollToSlide(idx, 'smooth', true);
                    }}
                    className={`w-full min-h-[56px] px-3.5 py-3 rounded-xl text-left flex items-center justify-between gap-3 transition-colors ${
                      isSelected
                        ? 'bg-[#E5A93C]/15 border border-[#E5A93C]/40'
                        : 'hover:bg-white/[0.05]'
                    }`}
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <span
                        className={`font-mono-tabular text-xs w-6 shrink-0 ${
                          isSelected ? 'text-[#E5A93C] font-bold' : 'text-[#9B968B]'
                        }`}
                      >
                        {String(ep.episodeNumber).padStart(2, '0')}
                      </span>
                      <div className="min-w-0">
                        <p className="text-sm font-semibold text-[#F5F3EE] truncate">{epTitle}</p>
                        <p className="text-[11px] text-[#A39E93] font-mono-tabular">
                          {formatEpisodeDurationOrUnknown(
                            resolveDisplayEpisodeDurationSec(ep),
                            formatDuration
                          )}
                        </p>
                      </div>
                    </div>

                    <div className="shrink-0">
                      {!access.allowed ? (
                        <span className="inline-flex items-center gap-1 text-xs font-semibold text-[#F3C669] tabular-nums">
                          <Lock className="w-3.5 h-3.5" aria-hidden="true" />
                          {price} ★
                        </span>
                      ) : isSelected ? (
                        <span className="inline-flex items-center gap-1 text-xs font-semibold text-[#E5A93C]">
                          <Check className="w-4 h-4" aria-hidden="true" />
                        </span>
                      ) : (
                        <Play className="w-4 h-4 text-[#A39E93]" aria-hidden="true" />
                      )}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}
      {/* AUTO-PLAY NEXT EPISODE COUNTDOWN BANNER */}
      {isExpanded && autoPlayNextEpisode && (
        <div
          data-testid="autoplay-next-banner"
          className="fixed bottom-24 left-1/2 -translate-x-1/2 z-40 w-[calc(100%-2rem)] max-w-sm rounded-2xl bg-[#141418]/95 backdrop-blur-xl border border-[#E5A93C]/50 p-4 shadow-2xl space-y-3"
        >
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-[#E5A93C]">
                {lang === 'hi'
                  ? `अगला एपिसोड · ${autoPlayRemainingSec}s में शुरू`
                  : `Up Next · Playing in ${autoPlayRemainingSec}s`}
              </p>
              <p className="text-sm font-semibold text-[#F5F3EE] truncate">
                Ep {autoPlayNextEpisode.episodeNumber}:{' '}
                {lang === 'hi' ? autoPlayNextEpisode.titleHi : autoPlayNextEpisode.title}
              </p>
            </div>
            <span className="w-9 h-9 rounded-full border border-[#E5A93C]/60 bg-[#E5A93C]/15 text-[#F3C669] font-mono-tabular text-sm font-bold flex items-center justify-center shrink-0">
              {autoPlayRemainingSec}
            </span>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              data-testid="autoplay-cancel-btn"
              onClick={cancelAutoPlay}
              className="flex-1 min-h-[40px] px-3 rounded-xl border border-white/15 bg-white/5 text-xs font-semibold text-[#D6D2C9] hover:text-[#F5F3EE] transition-colors"
            >
              {lang === 'hi' ? 'रद्द करें' : 'Cancel'}
            </button>
            <button
              type="button"
              data-testid="autoplay-play-now-btn"
              onClick={() => void confirmAutoPlayNext()}
              className="flex-1 min-h-[40px] px-3 rounded-xl bg-[#E5A93C] text-[#0B0B0E] text-xs font-semibold hover:bg-[#F3C669] inline-flex items-center justify-center gap-1.5 transition-colors"
            >
              <SkipForward className="w-3.5 h-3.5" aria-hidden="true" />
              {lang === 'hi' ? 'अभी चलाएँ' : 'Play Now'}
            </button>
          </div>
        </div>
      )}

      {/* PER-EPISODE COMMENTS & REACTIONS SHEET */}
      {isExpanded && engagementEpisode && (
        <EpisodeEngagementSheet
          episode={engagementEpisode}
          onClose={() => setEngagementEpisode(null)}
        />
      )}

      {/* REWARDED AD MODAL (SEPARATE FROM BUY STARS) */}
      {isExpanded && showAdModal && (
        <RewardedAdModal onClose={() => setShowAdModal(false)} />
      )}
    </div>
  );
};

