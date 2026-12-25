import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  AlertCircle,
  Bookmark,
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  Download,
  ExternalLink,
  Film,
  Gift,
  Headphones,
  Heart,
  Info,
  ListVideo,
  Loader2,
  Lock,
  Maximize2,
  MessageCircle,
  Minimize2,
  Music2,
  Pause,
  Play,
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
import { useAudioPlayer } from '../hooks/useAudioPlayer';
import { useAppData } from '../hooks/useAuthAndActivity';
import { useLanguage } from '../hooks/useLanguage';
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
  loadOfflineEpisodes,
  OFFLINE_CACHE_UPDATED_EVENT,
  removeEpisodeFromOffline,
  saveEpisodeForOffline,
} from '../services/offline/offlineCacheService';
import type { Episode } from '../types';
import {
  canWatchRewardedAd,
  evaluateTeaserProgress,
  sanitizeRewardedAdConfig,
  TEASER_DURATION_SEC,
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
    cyclePlaybackRate,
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
  const [engagementEpisode, setEngagementEpisode] = useState<Episode | null>(null);
  const [showAdModal, setShowAdModal] = useState(false);
  const [isScrubbing, setIsScrubbing] = useState(false);
  const [isIdle, setIsIdle] = useState(false);
  const [unlockBusyEpId, setUnlockBusyEpId] = useState<string | null>(null);
  const [unlockError, setUnlockError] = useState<string | null>(null);
  const [teaserEpId, setTeaserEpId] = useState<string | null>(null);
  const [teaserElapsedSec, setTeaserElapsedSec] = useState<number>(0);
  const [teaserExpiredEpIds, setTeaserExpiredEpIds] = useState<Record<string, boolean>>({});
  const [offlineIds, setOfflineIds] = useState<Set<string>>(
    () => new Set(loadOfflineEpisodes().map((r) => r.episodeId))
  );
  const [savingOfflineId, setSavingOfflineId] = useState<string | null>(null);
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

  useEffect(() => {
    const syncOffline = () => {
      setOfflineIds(new Set(loadOfflineEpisodes().map((r) => r.episodeId)));
    };
    window.addEventListener(OFFLINE_CACHE_UPDATED_EVENT, syncOffline);
    return () => window.removeEventListener(OFFLINE_CACHE_UPDATED_EVENT, syncOffline);
  }, []);

  // 15-second free teaser timer for locked paid episodes (provider-agnostic preview, zero 401 errors)
  useEffect(() => {
    if (!teaserEpId || !isExpanded) return;
    const timer = window.setInterval(() => {
      setTeaserElapsedSec((prev) => {
        const next = prev + 1;
        if (next >= TEASER_DURATION_SEC) {
          setTeaserEpId(null);
          setTeaserExpiredEpIds((old) => ({ ...old, [teaserEpId]: true }));
          return TEASER_DURATION_SEC;
        }
        return next;
      });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [teaserEpId, isExpanded]);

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
      setEngagementEpisode(null);
      setTeaserEpId(null);
      setTeaserElapsedSec(0);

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
      setEngagementEpisode(null);
      setShowAdModal(false);
      setTeaserEpId(null);
      setTeaserElapsedSec(0);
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
        } else if (episodesDrawerOpen) {
          setEpisodesDrawerOpen(false);
        } else {
          setIsExpanded(false);
        }
        return;
      }

      if (episodesDrawerOpen || detailsEpisode || engagementEpisode || showAdModal) return;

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

  const handleStageTap = useCallback(() => {
    if (activeChoicePoint) return;
    resetIdleTimer();
    const nextVisual = isPlaying ? 'pause' : 'play';
    setTapFeedback(nextVisual);
    if (feedbackTimerRef.current) window.clearTimeout(feedbackTimerRef.current);
    feedbackTimerRef.current = window.setTimeout(() => setTapFeedback(null), 480);
    void togglePlayPause();
  }, [activeChoicePoint, isPlaying, togglePlayPause, resetIdleTimer]);

  const handleInlineCoinUnlock = async (ep: Episode) => {
    if (!currentStory || unlockBusyEpId) return;
    setUnlockBusyEpId(ep.id);
    setUnlockError(null);
    try {
      const res = await unlockEpisodeWithCoins(ep, currentStory);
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

  const handleToggleOfflineEpisode = async (ep: Episode) => {
    if (!currentStory || savingOfflineId) return;
    setSavingOfflineId(ep.id);
    try {
      if (offlineIds.has(ep.id)) {
        await removeEpisodeFromOffline(ep.id);
      } else {
        const directUrl =
          currentEpisode?.id === ep.id
            ? activeVideoUrl || mediaResolution?.url || null
            : null;
        await saveEpisodeForOffline(currentStory, ep, directUrl);
      }
    } finally {
      setSavingOfflineId(null);
    }
  };

  const handleStartTeaser = (ep: Episode) => {
    resetIdleTimer();
    pausePlayback();
    setUnlockError(null);
    setTeaserExpiredEpIds((old) => {
      const next = { ...old };
      delete next[ep.id];
      return next;
    });
    setTeaserElapsedSec(0);
    setTeaserEpId(ep.id);
  };

  if (!currentStory || !currentEpisode) return null;

  const storyTitle = lang === 'hi' ? currentStory.titleHi : currentStory.title;
  const creatorHandle = formatCreatorHandle(creator, currentStory.creatorName);
  const creatorInitials = getCreatorInitials(creator?.name || currentStory.creatorName);
  const posterImageSrc = sanitizeSafeUrl(currentStory.coverUrl || currentStory.backdropUrl);
  const creatorAvatar = posterImageSrc;
  const followingCreator = isBookmarked('creator_follow', currentStory.creatorId);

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
          const effectivePrice = resolveEffectiveEpisodePrice(ep, currentStory);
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
                    preload="auto"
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

                {/* LOCKED EPISODE INLINE UNLOCK CARD (15s Free Teaser + SEPARATE Watch Ad & Buy Stars buttons) */}
                {!access.allowed && (() => {
                  const isTeaserPlaying = teaserEpId === ep.id;
                  const teaserProgress = evaluateTeaserProgress(
                    isTeaserPlaying ? teaserElapsedSec : 0,
                    TEASER_DURATION_SEC
                  );
                  const teaserEnded = Boolean(teaserExpiredEpIds[ep.id]);

                  if (isTeaserPlaying) {
                    return (
                      <div
                        data-testid={`shorts-teaser-overlay-${ep.episodeNumber}`}
                        className="absolute inset-0 z-20 flex flex-col items-center justify-center p-6 text-center bg-black/25"
                      >
                        <div className="space-y-4 w-full max-w-[260px]">
                          <div className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-black/75 border border-[#E5A93C]/60 text-[#F3C669] text-xs font-mono-tabular font-semibold">
                            <span className="w-2 h-2 rounded-full bg-[#E5A93C] animate-pulse" aria-hidden="true" />
                            <span>
                              {lang === 'hi'
                                ? `मुफ़्त टीज़र · ${teaserProgress.remainingSec}s शेष`
                                : `Free Teaser · ${teaserProgress.remainingSec}s left`}
                            </span>
                          </div>

                          <div className="flex items-end justify-center gap-1.5 h-10" aria-hidden="true">
                            <span className="w-1.5 h-8 bg-[#E5A93C] rounded-full dt-eq-bar" />
                            <span className="w-1.5 h-10 bg-[#F3C669] rounded-full dt-eq-bar dt-eq-bar-delay-1" />
                            <span className="w-1.5 h-7 bg-[#E5A93C] rounded-full dt-eq-bar dt-eq-bar-delay-2" />
                            <span className="w-1.5 h-9 bg-[#F3C669] rounded-full dt-eq-bar" />
                            <span className="w-1.5 h-6 bg-[#E5A93C] rounded-full dt-eq-bar dt-eq-bar-delay-1" />
                          </div>

                          <div className="space-y-1">
                            <p className="font-display text-lg font-semibold text-[#F5F3EE] drop-shadow">
                              {epTitle}
                            </p>
                            <p className="text-xs text-[#D6D2C9] line-clamp-2 drop-shadow">
                              {epDesc ||
                                (lang === 'hi'
                                  ? 'पूरी कहानी सुनने के लिए अनलॉक करें।'
                                  : 'Unlock to continue listening to the full episode.')}
                            </p>
                          </div>

                          <div className="w-full h-1.5 rounded-full bg-white/20 overflow-hidden">
                            <div
                              className="h-full bg-[#E5A93C] transition-[width] duration-700 ease-linear"
                              style={{ width: `${teaserProgress.progressPct}%` }}
                            />
                          </div>

                          <button
                            type="button"
                            data-testid={`shorts-stop-teaser-btn-${ep.episodeNumber}`}
                            onClick={() => setTeaserEpId(null)}
                            className="min-h-[40px] px-4 rounded-xl bg-black/70 border border-white/20 text-[#F5F3EE] text-xs font-semibold hover:bg-black/85 transition-colors"
                          >
                            {lang === 'hi' ? 'अनलॉक विकल्प देखें' : 'Show Unlock Options'}
                          </button>
                        </div>
                      </div>
                    );
                  }

                  return (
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

                        {teaserEnded && (
                          <p
                            data-testid={`shorts-teaser-ended-${ep.episodeNumber}`}
                            className="text-[11px] text-[#F3C669] bg-[#E5A93C]/12 border border-[#E5A93C]/30 rounded-lg px-3 py-1.5"
                          >
                            {lang === 'hi'
                              ? '15 सेकंड का टीज़र समाप्त — जारी रखने के लिए अनलॉक करें या विज्ञापन देखें।'
                              : '15s teaser ended — unlock or watch an ad to continue.'}
                          </p>
                        )}

                        {unlockError && (
                          <p
                            role="alert"
                            className="text-xs text-rose-300 bg-rose-950/50 border border-rose-500/25 rounded-lg px-3 py-2"
                          >
                            {unlockError}
                          </p>
                        )}

                        <div className="space-y-2">
                          {/* 15s Free Teaser Button */}
                          <button
                            type="button"
                            data-testid={`shorts-play-teaser-btn-${ep.episodeNumber}`}
                            onClick={() => handleStartTeaser(ep)}
                            className="w-full min-h-[42px] px-4 rounded-xl bg-white/10 border border-white/20 text-[#F5F3EE] hover:bg-white/18 text-xs font-semibold inline-flex items-center justify-center gap-2 transition-colors"
                          >
                            <Play className="w-3.5 h-3.5 fill-current text-[#F3C669]" aria-hidden="true" />
                            {teaserEnded
                              ? lang === 'hi'
                                ? '15s टीज़र फिर से चलाएँ'
                                : 'Replay 15s Free Teaser'
                              : lang === 'hi'
                                ? '15s मुफ़्त टीज़र चलाएँ'
                                : 'Play 15s Free Teaser'}
                          </button>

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
                  );
                })()}

                {/* VIDEO ERROR OVERLAY */}
                {isActiveVideoSlide && videoError && (
                  <div className="absolute inset-0 z-20 flex items-center justify-center p-5 bg-black/75 backdrop-blur-sm">
                    <div className="w-full max-w-[300px] rounded-2xl bg-[#141418] border border-white/10 p-5 text-center space-y-3">
                      <AlertCircle className="w-8 h-8 text-rose-400 mx-auto" aria-hidden="true" />
                      <p className="text-xs text-[#D6D2C9] leading-relaxed">{videoError}</p>
                      <div className="flex flex-wrap items-center justify-center gap-2">
                        <button
                          type="button"
                          onClick={() => void retryVideoLoad()}
                          className="min-h-[44px] px-4 rounded-xl bg-[#E5A93C] text-[#0B0B0E] text-xs font-semibold inline-flex items-center gap-1.5"
                        >
                          <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                          Retry
                        </button>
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

                {/* RIGHT-HAND VERTICAL SHORTS ACTION RAIL (fades out after 12s idle playback) */}
                <div
                  className={`absolute right-2.5 bottom-[114px] z-20 flex flex-col items-center gap-2 ${chromeFadeClass}`}
                >
                  {/* Episode Details (i) Button — Directly ABOVE the Like button */}
                  <button
                    type="button"
                    data-testid={`shorts-info-btn-${ep.episodeNumber}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      resetIdleTimer();
                      setDetailsEpisode(ep);
                    }}
                    aria-label={
                      lang === 'hi'
                        ? `एपिसोड ${ep.episodeNumber} विवरण`
                        : `Episode ${ep.episodeNumber} details`
                    }
                    className="min-w-[44px] min-h-[44px] flex flex-col items-center justify-center gap-0.5 text-white group"
                  >
                    <span className="w-10 h-10 rounded-full bg-black/60 backdrop-blur-md border border-white/20 text-white group-hover:bg-black/80 group-hover:border-[#E5A93C]/65 flex items-center justify-center shadow-lg transition-colors">
                      <Info className="w-4 h-4" aria-hidden="true" />
                    </span>
                    <span className="text-[10px] font-semibold text-white drop-shadow-[0_1px_3px_rgba(0,0,0,0.95)]">
                      {lang === 'hi' ? 'विवरण' : 'Details'}
                    </span>
                  </button>

                  {/* Per-Episode Favorite / Like (scoped strictly to THIS episode) */}
                  <button
                    type="button"
                    data-testid={`shorts-like-btn-${ep.episodeNumber}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      resetIdleTimer();
                      void toggleBookmark('story_favorite', epTargetId);
                    }}
                    aria-pressed={epLiked}
                    aria-label={
                      epLiked
                        ? `${t('story.favorited')} Ep ${ep.episodeNumber}`
                        : `${t('story.favorite')} Ep ${ep.episodeNumber}`
                    }
                    className="min-w-[44px] min-h-[44px] flex flex-col items-center justify-center gap-0.5 text-white group"
                  >
                    <span
                      className={`w-10 h-10 rounded-full backdrop-blur-md border flex items-center justify-center shadow-lg transition-colors ${
                        epLiked
                          ? 'bg-rose-500/35 border-rose-400/75 text-rose-300'
                          : 'bg-black/60 border-white/20 text-white group-hover:bg-black/80'
                      }`}
                    >
                      <Heart
                        className={`w-4 h-4 ${epLiked ? 'fill-current' : ''}`}
                        aria-hidden="true"
                      />
                    </span>
                    <span className="text-[10px] font-semibold text-white drop-shadow-[0_1px_3px_rgba(0,0,0,0.95)]">
                      {epLiked
                        ? lang === 'hi'
                          ? 'पसंद'
                          : 'Liked'
                        : lang === 'hi'
                          ? 'लाइक'
                          : 'Like'}
                    </span>
                  </button>

                  {/* Per-Episode Save / Bookmark (scoped strictly to THIS episode) */}
                  <button
                    type="button"
                    data-testid={`shorts-save-btn-${ep.episodeNumber}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      resetIdleTimer();
                      void toggleBookmark('story_bookmark', epTargetId);
                    }}
                    aria-pressed={epSaved}
                    aria-label={
                      epSaved
                        ? `${t('story.bookmarked')} Ep ${ep.episodeNumber}`
                        : `${t('story.bookmark')} Ep ${ep.episodeNumber}`
                    }
                    className="min-w-[44px] min-h-[44px] flex flex-col items-center justify-center gap-0.5 text-white group"
                  >
                    <span
                      className={`w-10 h-10 rounded-full backdrop-blur-md border flex items-center justify-center shadow-lg transition-colors ${
                        epSaved
                          ? 'bg-[#E5A93C]/35 border-[#E5A93C]/80 text-[#F3C669]'
                          : 'bg-black/60 border-white/20 text-white group-hover:bg-black/80'
                      }`}
                    >
                      <Bookmark
                        className={`w-4 h-4 ${epSaved ? 'fill-current' : ''}`}
                        aria-hidden="true"
                      />
                    </span>
                    <span className="text-[10px] font-semibold text-white drop-shadow-[0_1px_3px_rgba(0,0,0,0.95)]">
                      {epSaved
                        ? lang === 'hi'
                          ? 'सेव्ड'
                          : 'Saved'
                        : lang === 'hi'
                          ? 'सेव'
                          : 'Save'}
                    </span>
                  </button>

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

                  {/* Playback Speed (shown on unlocked slides) */}
                  {access.allowed && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        resetIdleTimer();
                        cyclePlaybackRate();
                      }}
                      aria-label={`${t('player.speed')} ${playbackRate}x`}
                      className="min-w-[44px] min-h-[44px] flex flex-col items-center justify-center gap-0.5 text-white group"
                    >
                      <span className="w-10 h-10 rounded-full bg-black/60 backdrop-blur-md border border-white/20 text-white group-hover:bg-black/80 flex items-center justify-center text-[11px] font-mono-tabular font-semibold shadow-lg transition-colors">
                        {playbackRate}x
                      </span>
                      <span className="text-[10px] font-semibold text-white drop-shadow-[0_1px_3px_rgba(0,0,0,0.95)]">
                        {lang === 'hi' ? 'स्पीड' : 'Speed'}
                      </span>
                    </button>
                  )}

                  {/* Episodes Queue Sheet */}
                  <button
                    type="button"
                    data-testid={isCurrentEp ? 'shorts-episodes-btn' : undefined}
                    onClick={(e) => {
                      e.stopPropagation();
                      resetIdleTimer();
                      setEpisodesDrawerOpen(true);
                    }}
                    aria-label={t('story.episodesHeading')}
                    className="min-w-[44px] min-h-[44px] flex flex-col items-center justify-center gap-0.5 text-white group"
                  >
                    <span className="w-10 h-10 rounded-full bg-black/60 backdrop-blur-md border border-white/20 text-white group-hover:bg-black/80 flex items-center justify-center shadow-lg transition-colors">
                      <ListVideo className="w-4 h-4" aria-hidden="true" />
                    </span>
                    <span className="text-[10px] font-semibold text-white drop-shadow-[0_1px_3px_rgba(0,0,0,0.95)] tabular-nums">
                      {lang === 'hi' ? 'एपिसोड' : 'Episodes'}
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

                    {/* Series Strip + Next Episode Quick Pill */}
                    <div className="pointer-events-auto flex items-center justify-between gap-2 flex-wrap">
                      <div className="inline-flex items-center gap-1.5 max-w-full px-2.5 py-1 rounded-full bg-black/50 backdrop-blur-md border border-white/12 text-[11px] text-white/90">
                        {isActiveVideoSlide ? (
                          <Film className="w-3.5 h-3.5 text-[#E5A93C] shrink-0" aria-hidden="true" />
                        ) : (
                          <Music2
                            className="w-3.5 h-3.5 text-[#E5A93C] shrink-0"
                            aria-hidden="true"
                          />
                        )}
                        <span className="truncate max-w-[140px] sm:max-w-[180px]">
                          {storyTitle}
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
                      </div>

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
                  {formatDuration(detailsEpisode.durationSec)}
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

              {/* Playback Preferences: Auto-play Next + Provider-Agnostic Offline Download */}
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

                {checkEpisodeAccess(detailsEpisode).allowed && (
                  <button
                    type="button"
                    data-testid="shorts-offline-save-btn"
                    disabled={savingOfflineId === detailsEpisode.id}
                    onClick={() => void handleToggleOfflineEpisode(detailsEpisode)}
                    className={`w-full min-h-[44px] px-4 rounded-xl border text-xs font-semibold inline-flex items-center justify-center gap-2 transition-colors disabled:opacity-50 ${
                      offlineIds.has(detailsEpisode.id)
                        ? 'bg-emerald-500/15 border-emerald-400/45 text-emerald-200 hover:bg-emerald-500/25'
                        : 'bg-[#181820] border-white/12 text-[#F5F3EE] hover:border-[#E5A93C]/50'
                    }`}
                  >
                    {savingOfflineId === detailsEpisode.id ? (
                      <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                    ) : offlineIds.has(detailsEpisode.id) ? (
                      <Check className="w-4 h-4" aria-hidden="true" />
                    ) : (
                      <Download className="w-4 h-4" aria-hidden="true" />
                    )}
                    {offlineIds.has(detailsEpisode.id)
                      ? lang === 'hi'
                        ? 'ऑफ़लाइन सेव्ड (हटाएँ)'
                        : 'Saved Offline (Remove)'
                      : lang === 'hi'
                        ? 'ऑफ़लाइन के लिए सेव करें'
                        : 'Save for Offline'}
                  </button>
                )}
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

      {/* EPISODES QUICK DRAWER SHEET */}
      {isExpanded && episodesDrawerOpen && (
        <div
          className="fixed inset-0 z-40 bg-black/65 backdrop-blur-sm flex items-end md:items-center md:justify-end"
          onClick={() => setEpisodesDrawerOpen(false)}
        >
          <div
            role="region"
            aria-label={t('story.episodesHeading')}
            onClick={(e) => e.stopPropagation()}
            className="w-full md:w-[380px] max-h-[75dvh] md:h-full md:max-h-full bg-[#121217] border-t md:border-t-0 md:border-l border-white/12 rounded-t-3xl md:rounded-none flex flex-col overflow-hidden shadow-2xl"
          >
            <div className="px-5 py-4 border-b border-white/[0.08] flex items-center justify-between gap-3 shrink-0">
              <div className="min-w-0">
                <p className="text-[11px] text-[#E5A93C] truncate">{storyTitle}</p>
                <h3 className="font-display text-lg font-semibold text-[#F5F3EE]">
                  {t('story.episodesHeading')} ({slides.length})
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setEpisodesDrawerOpen(false)}
                aria-label="Close episodes list"
                className="min-w-[44px] min-h-[44px] rounded-full bg-white/5 hover:bg-white/10 text-[#F5F3EE] flex items-center justify-center transition-colors"
              >
                <X className="w-5 h-5" aria-hidden="true" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto divide-y divide-white/[0.06] p-2">
              {slides.map((ep, idx) => {
                const epTitle = lang === 'hi' ? ep.titleHi : ep.title;
                const access = checkEpisodeAccess(ep);
                const price = resolveEffectiveEpisodePrice(ep, currentStory);
                const isSelected = idx === focusedIndex;

                return (
                  <button
                    key={ep.id}
                    type="button"
                    onClick={() => {
                      setEpisodesDrawerOpen(false);
                      scrollToSlide(idx, 'smooth', true);
                    }}
                    className={`w-full min-h-[56px] px-3.5 py-3 rounded-xl text-left flex items-center justify-between gap-3 transition-colors ${
                      isSelected
                        ? 'bg-[#E5A93C]/15 border border-[#E5A93C]/40'
                        : 'hover:bg-white/[0.04]'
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
                          {formatDuration(ep.durationSec)}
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

