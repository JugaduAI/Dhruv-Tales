import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  AlertCircle,
  Bookmark,
  Check,
  ChevronDown,
  ChevronUp,
  Film,
  Gift,
  Headphones,
  Heart,
  ListVideo,
  Loader2,
  Lock,
  Maximize2,
  Minimize2,
  Music2,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  RotateCw,
  Sparkles,
  Star,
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
import { getEpisodeFormats } from '../services/interactive/storyGraph';
import type { Episode } from '../types';
import {
  formatCreatorHandle,
  getCreatorInitials,
  resolveActiveSlideIndex,
  resolveSteppedSlideIndex,
} from '../utils/shortsReelLogic';
import { sanitizeSafeUrl } from '../utils/validation';
import { ChoiceOverlay } from './ChoiceOverlay';
import { StoryArtwork } from './StoryArtwork';

interface VerticalShortsPlayerProps {
  isExpanded: boolean;
}

export const VerticalShortsPlayer: React.FC<VerticalShortsPlayerProps> = ({ isExpanded }) => {
  const { lang, t } = useLanguage();
  const navigate = useNavigate();
  const {
    profile,
    creators,
    wallet,
    dailyUnlocks,
    episodeUnlocks,
    economySettings,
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
  const programmaticScrollUntilRef = useRef<number>(0);
  const feedbackTimerRef = useRef<number | null>(null);
  const lastAlignedEpisodeIdRef = useRef<string | null>(null);

  const [focusedIndex, setFocusedIndex] = useState<number>(Math.max(0, currentEpisodeIndex));
  const [videoFitMode, setVideoFitMode] = useState<'cover' | 'contain'>('cover');
  const [tapFeedback, setTapFeedback] = useState<'play' | 'pause' | null>(null);
  const [episodesDrawerOpen, setEpisodesDrawerOpen] = useState(false);
  const [unlockBusyEpId, setUnlockBusyEpId] = useState<string | null>(null);
  const [unlockError, setUnlockError] = useState<string | null>(null);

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

  const activateSlideIndex = useCallback(
    (targetIdx: number) => {
      if (!currentStory || slides.length === 0) return;
      const clamped = Math.max(0, Math.min(slides.length - 1, targetIdx));
      const targetEp = slides[clamped];
      if (!targetEp) return;

      setFocusedIndex(clamped);
      setUnlockError(null);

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
      }
    },
    [slides.length, activateSlideIndex]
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
    });
    return () => window.cancelAnimationFrame(frame);
  }, [isExpanded, currentEpisode, slides]);

  // Reset alignment tracker when minimized so re-expanding snaps immediately
  useEffect(() => {
    if (!isExpanded) {
      lastAlignedEpisodeIdRef.current = null;
      setEpisodesDrawerOpen(false);
    }
  }, [isExpanded]);

  // Cleanup timers on unmount
  useEffect(() => {
    return () => {
      if (scrollDebounceRef.current) window.clearTimeout(scrollDebounceRef.current);
      if (feedbackTimerRef.current) window.clearTimeout(feedbackTimerRef.current);
    };
  }, []);

  // Scroll snap detection: automatically transitions to Ep 2, Ep 3, etc. as user scrolls
  const handleFeedScroll = useCallback(() => {
    const container = feedRef.current;
    if (!container || !isExpanded || slides.length <= 1) return;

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
      if (settledIdx !== focusedIndex || slides[settledIdx]?.id !== currentEpisode?.id) {
        activateSlideIndex(settledIdx);
      }
    }, 130);
  }, [isExpanded, slides, focusedIndex, currentEpisode?.id, activateSlideIndex]);

  // Keyboard navigation (ArrowDown / ArrowUp -> next/prev slide, Space -> play/pause, Left/Right -> ±15s, M -> mute)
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

      if (e.key === 'Escape') {
        if (episodesDrawerOpen) {
          setEpisodesDrawerOpen(false);
        } else {
          setIsExpanded(false);
        }
        return;
      }

      if (episodesDrawerOpen) return;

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
        skipBy(15);
      } else if (e.key === 'ArrowLeft' || e.key === 'j' || e.key === 'J') {
        e.preventDefault();
        skipBy(-15);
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
    focusedIndex,
    slides.length,
    scrollToSlide,
    togglePlayPause,
    skipBy,
    toggleMute,
    setIsExpanded,
  ]);

  const handleStageTap = useCallback(() => {
    if (activeChoicePoint) return;
    const nextVisual = isPlaying ? 'pause' : 'play';
    setTapFeedback(nextVisual);
    if (feedbackTimerRef.current) window.clearTimeout(feedbackTimerRef.current);
    feedbackTimerRef.current = window.setTimeout(() => setTapFeedback(null), 480);
    void togglePlayPause();
  }, [activeChoicePoint, isPlaying, togglePlayPause]);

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

  if (!currentStory || !currentEpisode) return null;

  const storyTitle = lang === 'hi' ? currentStory.titleHi : currentStory.title;
  const creatorHandle = formatCreatorHandle(creator, currentStory.creatorName);
  const creatorInitials = getCreatorInitials(creator?.name || currentStory.creatorName);
  const posterImageSrc = sanitizeSafeUrl(currentStory.coverUrl || currentStory.backdropUrl);
  const creatorAvatar = posterImageSrc;
  const followingCreator = isBookmarked('creator_follow', currentStory.creatorId);
  const favorited = isBookmarked('story_favorite', currentStory.id);
  const bookmarked = isBookmarked('story_bookmark', currentStory.id);

  const canStepPrev = focusedIndex > 0;
  const canStepNext = focusedIndex < slides.length - 1;

  return (
    <div
      role={isExpanded ? 'dialog' : undefined}
      aria-modal={isExpanded ? 'true' : undefined}
      aria-label={t('player.nowPlaying')}
      aria-hidden={!isExpanded}
      data-testid="full-player-dialog"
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

          const safeDuration = Math.max(1, isCurrentEp ? duration || ep.durationSec : ep.durationSec);
          const slideCurrentTime = isCurrentEp ? currentTime : 0;
          const progressPct = Math.min(100, (slideCurrentTime / safeDuration) * 100);
          const canAffordCoins = wallet.balance >= effectivePrice;
          const canUseDaily = economySettings.dailyFreeEnabled && remainingDaily > 0;

          return (
            <section
              key={ep.id}
              data-testid={`shorts-slide-${ep.episodeNumber}`}
              data-episode-id={ep.id}
              data-active={isFocusedSlide ? 'true' : 'false'}
              aria-label={`${t('common.episode')} ${ep.episodeNumber}: ${epTitle}`}
              className="relative h-[100dvh] w-full snap-start snap-always flex items-center justify-center md:py-4"
            >
              {/* 9:16 YouTube Shorts / Reels Viewport Card */}
              <div
                data-testid={isCurrentEp ? 'portrait-video-frame' : undefined}
                className="relative h-full w-full md:h-[calc(100dvh-2rem)] md:w-auto md:aspect-[9/16] md:max-w-[calc(100vw-11rem)] md:rounded-[24px] overflow-hidden bg-black md:border md:border-white/[0.1] md:shadow-[0_24px_80px_rgba(0,0,0,0.88)]"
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

                {/* TOP, BOTTOM & RIGHT-RAIL MEASURED GRADIENT SCRIMS (guarantees crisp white text legibility) */}
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-x-0 top-0 h-28 bg-gradient-to-b from-black/75 via-black/30 to-transparent z-10"
                />
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-x-0 bottom-0 h-72 bg-gradient-to-t from-black/95 via-black/60 to-transparent z-10"
                />
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-y-0 right-0 w-24 bg-gradient-to-l from-black/55 via-black/20 to-transparent z-10"
                />

                {/* CENTER TAP TARGET (Play / Pause on Tap like YouTube Shorts & Reels) */}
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

                {/* TOP FLOATING BAR */}
                <div className="absolute inset-x-0 top-0 z-20 flex items-center justify-between gap-2 px-3 pt-3 safe-top pointer-events-none">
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

                {/* LOCKED EPISODE INLINE UNLOCK CARD (when user scrolls to a paid episode) */}
                {!access.allowed && (
                  <div className="absolute inset-0 z-20 flex items-center justify-center pl-4 pr-16 sm:px-6">
                    <div
                      data-testid={`shorts-locked-card-${ep.episodeNumber}`}
                      className="w-full max-w-[275px] sm:max-w-[300px] rounded-2xl bg-[#111116]/94 backdrop-blur-xl border border-[#E5A93C]/40 p-5 text-center space-y-4 shadow-2xl"
                    >
                      <div className="w-12 h-12 rounded-full bg-[#E5A93C]/15 border border-[#E5A93C]/40 flex items-center justify-center mx-auto text-[#F3C669]">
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

                      <div className="space-y-2.5">
                        {canUseDaily && (
                          <button
                            type="button"
                            disabled={unlockBusyEpId === ep.id}
                            onClick={() => void handleInlineDailyUnlock(ep)}
                            className="w-full min-h-[44px] px-4 rounded-xl bg-emerald-500/20 border border-emerald-400/45 text-emerald-200 hover:bg-emerald-500/30 text-xs font-semibold inline-flex items-center justify-center gap-2 transition-colors disabled:opacity-50"
                          >
                            <Gift className="w-4 h-4" aria-hidden="true" />
                            {lang === 'hi'
                              ? `मुफ़्त डेली अनलॉक (${remainingDaily} शेष)`
                              : `Use Daily Free Unlock (${remainingDaily} left)`}
                          </button>
                        )}

                        {canAffordCoins ? (
                          <button
                            type="button"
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
                            onClick={() => {
                              setIsExpanded(false);
                              navigate('/wallet');
                            }}
                            className="w-full min-h-[44px] px-4 rounded-xl bg-[#E5A93C] text-[#0B0B0E] hover:bg-[#F3C669] text-xs font-semibold inline-flex items-center justify-center gap-2 transition-colors"
                          >
                            <Star className="w-4 h-4 fill-current" aria-hidden="true" />
                            {t('wallet.openWalletCta')}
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
                  <div className="absolute inset-x-3 bottom-16 z-30 max-h-[65%] overflow-y-auto">
                    <ChoiceOverlay
                      choicePoint={activeChoicePoint}
                      onSelectOption={(opt) => void chooseBranchOption(opt)}
                      onRewind={dismissChoiceAndRewind}
                    />
                  </div>
                )}

                {/* RIGHT-HAND VERTICAL SHORTS ACTION RAIL */}
                <div className="absolute right-2.5 bottom-14 z-20 flex flex-col items-center gap-2.5">
                  {/* Favorite / Like */}
                  <button
                    type="button"
                    onClick={() => void toggleBookmark('story_favorite', currentStory.id)}
                    aria-pressed={favorited}
                    aria-label={favorited ? t('story.favorited') : t('story.favorite')}
                    className="min-w-[44px] min-h-[44px] flex flex-col items-center justify-center gap-0.5 text-white group"
                  >
                    <span
                      className={`w-11 h-11 rounded-full backdrop-blur-md border flex items-center justify-center shadow-lg transition-colors ${
                        favorited
                          ? 'bg-rose-500/35 border-rose-400/75 text-rose-300'
                          : 'bg-black/60 border-white/20 text-white group-hover:bg-black/80'
                      }`}
                    >
                      <Heart
                        className={`w-5 h-5 ${favorited ? 'fill-current' : ''}`}
                        aria-hidden="true"
                      />
                    </span>
                    <span className="text-[10px] font-semibold text-white drop-shadow-[0_1px_3px_rgba(0,0,0,0.95)]">
                      {favorited
                        ? lang === 'hi'
                          ? 'पसंद'
                          : 'Liked'
                        : lang === 'hi'
                          ? 'लाइक'
                          : 'Like'}
                    </span>
                  </button>

                  {/* Save / Bookmark */}
                  <button
                    type="button"
                    onClick={() => void toggleBookmark('story_bookmark', currentStory.id)}
                    aria-pressed={bookmarked}
                    aria-label={bookmarked ? t('story.bookmarked') : t('story.bookmark')}
                    className="min-w-[44px] min-h-[44px] flex flex-col items-center justify-center gap-0.5 text-white group"
                  >
                    <span
                      className={`w-11 h-11 rounded-full backdrop-blur-md border flex items-center justify-center shadow-lg transition-colors ${
                        bookmarked
                          ? 'bg-[#E5A93C]/35 border-[#E5A93C]/80 text-[#F3C669]'
                          : 'bg-black/60 border-white/20 text-white group-hover:bg-black/80'
                      }`}
                    >
                      <Bookmark
                        className={`w-5 h-5 ${bookmarked ? 'fill-current' : ''}`}
                        aria-hidden="true"
                      />
                    </span>
                    <span className="text-[10px] font-semibold text-white drop-shadow-[0_1px_3px_rgba(0,0,0,0.95)]">
                      {bookmarked
                        ? lang === 'hi'
                          ? 'सेव्ड'
                          : 'Saved'
                        : lang === 'hi'
                          ? 'सेव'
                          : 'Save'}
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
                        onClick={() =>
                          void switchFormat(activeFormat === 'video' ? 'audio' : 'video')
                        }
                        aria-label={t('player.switchFormat')}
                        className="min-w-[44px] min-h-[44px] flex flex-col items-center justify-center gap-0.5 text-white group"
                      >
                        <span className="w-11 h-11 rounded-full bg-[#E5A93C] border border-[#F3C669] text-[#0B0B0E] group-hover:bg-[#F3C669] flex items-center justify-center shadow-lg transition-colors">
                          {activeFormat === 'video' ? (
                            <Headphones className="w-5 h-5" aria-hidden="true" />
                          ) : (
                            <Film className="w-5 h-5" aria-hidden="true" />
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
                      onClick={toggleMute}
                      aria-label={isMuted ? 'Unmute audio' : 'Mute audio'}
                      className="min-w-[44px] min-h-[44px] flex flex-col items-center justify-center gap-0.5 text-white group"
                    >
                      <span className="w-11 h-11 rounded-full bg-black/60 backdrop-blur-md border border-white/20 text-white group-hover:bg-black/80 flex items-center justify-center shadow-lg transition-colors">
                        {isMuted ? (
                          <VolumeX className="w-5 h-5 text-rose-300" aria-hidden="true" />
                        ) : (
                          <Volume2 className="w-5 h-5" aria-hidden="true" />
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
                      onClick={cyclePlaybackRate}
                      aria-label={`${t('player.speed')} ${playbackRate}x`}
                      className="min-w-[44px] min-h-[44px] flex flex-col items-center justify-center gap-0.5 text-white group"
                    >
                      <span className="w-11 h-11 rounded-full bg-black/60 backdrop-blur-md border border-white/20 text-white group-hover:bg-black/80 flex items-center justify-center text-xs font-mono-tabular font-semibold shadow-lg transition-colors">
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
                    onClick={() => setEpisodesDrawerOpen(true)}
                    aria-label={t('story.episodesHeading')}
                    className="min-w-[44px] min-h-[44px] flex flex-col items-center justify-center gap-0.5 text-white group"
                  >
                    <span className="w-11 h-11 rounded-full bg-black/60 backdrop-blur-md border border-white/20 text-white group-hover:bg-black/80 flex items-center justify-center shadow-lg transition-colors">
                      <ListVideo className="w-5 h-5" aria-hidden="true" />
                    </span>
                    <span className="text-[10px] font-semibold text-white drop-shadow-[0_1px_3px_rgba(0,0,0,0.95)] tabular-nums">
                      {lang === 'hi' ? 'एपिसोड' : 'Episodes'}
                    </span>
                  </button>
                </div>

                {/* BOTTOM-LEFT YOUTUBE SHORTS OVERLAY (Creator + White Subscribe Pill + Title + Audio Strip) */}
                {!(isCurrentEp && activeChoicePoint) && (
                  <div className="absolute inset-x-0 bottom-7 z-20 pl-3.5 pr-[72px] pb-2 space-y-2.5 pointer-events-none">
                    {isCurrentEp && errorMessage && (
                      <p
                        role="alert"
                        className="pointer-events-auto text-xs text-rose-200 bg-rose-950/75 backdrop-blur-md border border-rose-500/30 rounded-lg px-3 py-1.5"
                      >
                        {errorMessage}
                      </p>
                    )}

                    {/* Creator Avatar + @handle + Crisp White Subscribe Pill (Matches Reference) */}
                    <div className="pointer-events-auto flex items-center gap-2.5 flex-wrap">
                      <div className="w-9 h-9 rounded-full overflow-hidden border border-white/25 bg-[#1C1C24] shrink-0 flex items-center justify-center text-xs font-bold text-[#F3C669]">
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

                      <span className="text-sm font-semibold text-white drop-shadow truncate max-w-[165px] sm:max-w-[200px]">
                        {creatorHandle}
                      </span>

                      <button
                        type="button"
                        data-testid={isCurrentEp ? 'shorts-subscribe-btn' : undefined}
                        aria-pressed={followingCreator}
                        onClick={() => void toggleBookmark('creator_follow', currentStory.creatorId)}
                        className={`min-h-[34px] px-3.5 py-1.5 rounded-full text-xs font-semibold transition-colors whitespace-nowrap ${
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

                    {/* Episode Title & Optional One-Line Hook */}
                    <div className="space-y-0.5">
                      <h2 className="font-display text-base sm:text-lg font-bold text-white leading-snug line-clamp-2 drop-shadow-[0_1px_6px_rgba(0,0,0,0.85)]">
                        Ep {ep.episodeNumber} · {epTitle}
                      </h2>
                      {epDesc && (
                        <p className="text-xs text-white/80 line-clamp-1 drop-shadow">
                          {epDesc}
                        </p>
                      )}
                    </div>

                    {/* Bottom Compact Series / Audio-Video Pill + Quick Skip & Swipe-Up Hint */}
                    <div className="pointer-events-auto flex items-center justify-between gap-2 flex-wrap">
                      <div className="inline-flex items-center gap-2 max-w-full px-2.5 py-1 rounded-full bg-black/50 backdrop-blur-md border border-white/12 text-[11px] text-white/90">
                        {isActiveVideoSlide ? (
                          <Film className="w-3.5 h-3.5 text-[#E5A93C] shrink-0" aria-hidden="true" />
                        ) : (
                          <Music2
                            className="w-3.5 h-3.5 text-[#E5A93C] shrink-0"
                            aria-hidden="true"
                          />
                        )}
                        <span className="truncate max-w-[150px] sm:max-w-[190px]">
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
                          onClick={() => scrollToSlide(idx + 1, 'smooth', true)}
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

                {/* BOTTOM-EDGE TIMELINE & RAZOR-THIN SHORTS SCRUBBER */}
                {access.allowed && !(isCurrentEp && activeChoicePoint) && (
                  <div className="absolute inset-x-0 bottom-0 z-20 px-3 pb-2 safe-bottom bg-gradient-to-t from-black/85 to-transparent">
                    <div className="flex items-center justify-between text-[10px] font-mono-tabular text-white/80 mb-1.5">
                      <span>
                        {formatDuration(slideCurrentTime)} / {formatDuration(safeDuration)}
                      </span>
                      {isCurrentEp && (
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => skipBy(-15)}
                            aria-label={t('player.skipBack')}
                            className="px-1.5 py-0.5 rounded text-white/85 hover:text-white hover:bg-white/15 inline-flex items-center gap-0.5 transition-colors"
                          >
                            <RotateCcw className="w-3 h-3" aria-hidden="true" />
                            <span>15s</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => skipBy(15)}
                            aria-label={t('player.skipForward')}
                            className="px-1.5 py-0.5 rounded text-white/85 hover:text-white hover:bg-white/15 inline-flex items-center gap-0.5 transition-colors"
                          >
                            <span>15s</span>
                            <RotateCw className="w-3 h-3" aria-hidden="true" />
                          </button>
                        </div>
                      )}
                    </div>
                    <div className="relative h-3 flex items-center group">
                      <div className="w-full h-[3px] group-hover:h-[4px] rounded-full bg-white/25 overflow-hidden transition-[height] duration-150">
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
                        type="range"
                        min={0}
                        max={safeDuration}
                        step={1}
                        value={Math.min(safeDuration, slideCurrentTime)}
                        onChange={(e) => {
                          if (isCurrentEp) {
                            seekTo(Number(e.target.value));
                          }
                        }}
                        className="dt-shorts-scrubber absolute inset-0 w-full h-full"
                      />
                    </div>
                  </div>
                )}
              </div>
            </section>
          );
        })}
      </div>

      {/* DESKTOP SIDE UP/DOWN SHORTS NAVIGATION CHEVRONS (YouTube Shorts Web Pattern) */}
      {isExpanded && slides.length > 1 && (
        <div className="hidden md:flex fixed right-6 top-1/2 -translate-y-1/2 z-30 flex-col items-center gap-3">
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
    </div>
  );
};
