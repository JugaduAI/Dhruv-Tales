import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  ChevronLeft,
  ChevronRight,
  Clapperboard,
  Compass,
  X,
} from 'lucide-react';
import { MinimalTrailerPopup } from './MinimalTrailerPopup';
import { StoryArtwork } from './StoryArtwork';
import { useLanguage } from '../hooks/useLanguage';
import {
  computeConcaveRollTransform,
  easeOutQuart,
  getGenreThemeVisual,
  resolveHorizontalSwipeAction,
  stepCircularIndex,
} from '../utils/genreShowcaseLogic';
import {
  HOMEPAGE_SECTION_LIMIT,
  mergeUniqueStories,
} from '../services/player/episodeWindow';
import { fetchStoriesPage } from '../services/supabase/catalogService';
import type { Category, Episode, Story } from '../types';

interface GenreRollSliderModalProps {
  category: Category;
  stories: Story[];
  episodes: Episode[];
  expectedStoryCount?: number;
  onStoriesLoaded?: (stories: Story[]) => void;
  onClose: () => void;
}

interface RollTransitionState {
  fromIndex: number;
  toIndex: number;
  /** +1 = rolling rightward (outgoing exits right, incoming rolls in from left); -1 = rolling leftward */
  direction: 1 | -1;
  /** Normalized progress 0..1 */
  progress: number;
}

const ROLL_DURATION_MS = 500;

export const GenreRollSliderModal: React.FC<GenreRollSliderModalProps> = ({
  category,
  stories,
  episodes,
  expectedStoryCount,
  onStoriesLoaded,
  onClose,
}) => {
  const { lang } = useLanguage();
  const navigate = useNavigate();

  const [fetchedGenreStories, setFetchedGenreStories] = useState<Story[]>([]);
  const [loadingGenreStories, setLoadingGenreStories] = useState(false);

  const localGenreStories = useMemo(
    () => stories.filter((s) => s.genreId === category.id),
    [stories, category.id]
  );

  const genreStories = useMemo(
    () => mergeUniqueStories(localGenreStories, fetchedGenreStories),
    [localGenreStories, fetchedGenreStories]
  );

  useEffect(() => {
    setFetchedGenreStories([]);
    const targetCount =
      typeof expectedStoryCount === 'number' && expectedStoryCount >= 0
        ? Math.min(expectedStoryCount, HOMEPAGE_SECTION_LIMIT)
        : HOMEPAGE_SECTION_LIMIT;
    if (localGenreStories.length >= targetCount && targetCount > 0) {
      setLoadingGenreStories(false);
      return;
    }
    if (expectedStoryCount === 0) {
      setLoadingGenreStories(false);
      return;
    }
    let cancelled = false;
    setLoadingGenreStories(true);
    void fetchStoriesPage({
      genreId: category.id,
      page: 1,
      pageSize: HOMEPAGE_SECTION_LIMIT,
      sortBy: 'popular',
    })
      .then((res) => {
        if (cancelled) return;
        if (res.stories.length > 0) {
          setFetchedGenreStories(res.stories);
          onStoriesLoaded?.(res.stories);
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingGenreStories(false);
      });
    return () => {
      cancelled = true;
    };
  }, [category.id, expectedStoryCount, localGenreStories.length, onStoriesLoaded]);

  const [activeIndex, setActiveIndex] = useState(0);
  const [dragNorm, setDragNorm] = useState(0); // live drag offset normalized to [-1, +1]
  const [isDragging, setIsDragging] = useState(false);
  const [rollAnim, setRollAnim] = useState<RollTransitionState | null>(null);
  const [rollCount, setRollCount] = useState(0);
  const [trailerStory, setTrailerStory] = useState<Story | null>(null);
  const [cardWidth, setCardWidth] = useState<number>(() =>
    typeof window !== 'undefined' && window.innerWidth < 500 ? 316 : 380
  );

  const modalRef = useRef<HTMLDivElement | null>(null);
  const dragStartRef = useRef<{ x: number; y: number; pointerId: number } | null>(null);
  const rafRef = useRef<number | null>(null);
  const lastWheelRollAtRef = useRef<number>(0);

  // Responsive card width
  useEffect(() => {
    const syncWidth = () => {
      setCardWidth(window.innerWidth < 500 ? 316 : 380);
    };
    window.addEventListener('resize', syncWidth);
    return () => window.removeEventListener('resize', syncWidth);
  }, []);

  // STRICT BACKGROUND SCROLL LOCK while popup is open (scrollbar, mouse wheel, trackpad, touch)
  useEffect(() => {
    if (typeof document === 'undefined' || typeof window === 'undefined') return;
    const html = document.documentElement;
    const body = document.body;

    const prevHtmlOverflow = html.style.overflow;
    const prevBodyOverflow = body.style.overflow;
    const prevHtmlOverscroll = html.style.overscrollBehavior;
    const prevBodyOverscroll = body.style.overscrollBehavior;
    const prevBodyPaddingRight = body.style.paddingRight;

    const scrollbarGap = Math.max(0, window.innerWidth - html.clientWidth);
    html.style.overflow = 'hidden';
    body.style.overflow = 'hidden';
    html.style.overscrollBehavior = 'none';
    body.style.overscrollBehavior = 'none';
    if (scrollbarGap > 0) {
      body.style.paddingRight = `${scrollbarGap}px`;
    }

    return () => {
      html.style.overflow = prevHtmlOverflow;
      body.style.overflow = prevBodyOverflow;
      html.style.overscrollBehavior = prevHtmlOverscroll;
      body.style.overscrollBehavior = prevBodyOverscroll;
      body.style.paddingRight = prevBodyPaddingRight;
    };
  }, []);

  // Cancel any in-flight rAF on unmount
  useEffect(() => {
    return () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
      }
    };
  }, []);

  // Reset state whenever category changes
  useEffect(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    setActiveIndex(0);
    setDragNorm(0);
    setIsDragging(false);
    setRollAnim(null);
    setTrailerStory(null);
  }, [category.id]);

  // Smooth rAF-driven unbroken concave cylindrical roll animation
  const startConcaveRoll = useCallback(
    (
      fromIndex: number,
      toIndex: number,
      direction: 1 | -1,
      startProgress = 0
    ) => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }

      const clampedStart = Math.max(0, Math.min(0.95, startProgress));
      const remainingDuration = Math.max(180, Math.round(ROLL_DURATION_MS * (1 - clampedStart)));
      const startedAt = performance.now();

      setRollCount((c) => c + 1);
      setRollAnim({ fromIndex, toIndex, direction, progress: clampedStart });

      const tick = (now: number) => {
        const elapsed = now - startedAt;
        const linearT = Math.min(1, elapsed / remainingDuration);
        const eased = easeOutQuart(linearT);
        const progress = clampedStart + (1 - clampedStart) * eased;

        if (linearT < 1) {
          setRollAnim({ fromIndex, toIndex, direction, progress });
          rafRef.current = requestAnimationFrame(tick);
        } else {
          rafRef.current = null;
          setActiveIndex(toIndex);
          setRollAnim(null);
        }
      };

      rafRef.current = requestAnimationFrame(tick);
    },
    []
  );

  // Spring back to center if user dragged less than swipe threshold
  const snapBackToCenter = useCallback((fromDragNorm: number) => {
    if (Math.abs(fromDragNorm) < 0.005) {
      setDragNorm(0);
      return;
    }
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    const startedAt = performance.now();
    const duration = 260;
    const tick = (now: number) => {
      const linearT = Math.min(1, (now - startedAt) / duration);
      const eased = easeOutQuart(linearT);
      if (linearT < 1) {
        setDragNorm(fromDragNorm * (1 - eased));
        rafRef.current = requestAnimationFrame(tick);
      } else {
        rafRef.current = null;
        setDragNorm(0);
      }
    };
    rafRef.current = requestAnimationFrame(tick);
  }, []);

  const rollDirection = useCallback(
    (action: 'prev' | 'next', initialDragProgress = 0) => {
      const total = genreStories.length;
      if (total === 0) return;

      const current = rollAnim ? rollAnim.toIndex : activeIndex % total;
      // action === 'prev' (swipe right): outgoing exits right (+1), incoming rolls in from left
      // action === 'next' (swipe left): outgoing exits left (-1), incoming rolls in from right
      const delta = action === 'prev' ? -1 : 1;
      const nextIdx = stepCircularIndex(current, delta, total);
      const dir: 1 | -1 = action === 'prev' ? 1 : -1;

      startConcaveRoll(current, nextIdx, dir, initialDragProgress);
    },
    [activeIndex, genreStories.length, rollAnim, startConcaveRoll]
  );

  const jumpToStory = useCallback(
    (targetIdx: number) => {
      const total = genreStories.length;
      if (total <= 1) return;
      const current = rollAnim ? rollAnim.toIndex : activeIndex % total;
      if (targetIdx === current) return;
      const dir: 1 | -1 = targetIdx > current ? -1 : 1;
      startConcaveRoll(current, targetIdx, dir, 0);
    },
    [activeIndex, genreStories.length, rollAnim, startConcaveRoll]
  );

  // Native non-passive wheel & touchmove interception on the modal overlay so background NEVER scrolls
  useEffect(() => {
    const el = modalRef.current;
    if (!el) return;

    const handleNativeWheel = (e: WheelEvent) => {
      // Prevent background page from moving up or down!
      e.preventDefault();
      if (trailerStory || genreStories.length === 0) return;

      const primaryDelta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      if (Math.abs(primaryDelta) < 10) return;
      const now = Date.now();
      if (now - lastWheelRollAtRef.current < 340) return;
      lastWheelRollAtRef.current = now;

      rollDirection(primaryDelta > 0 ? 'next' : 'prev');
    };

    const handleNativeTouchMove = (e: TouchEvent) => {
      // Block vertical rubber-band scroll behind the modal on touch devices
      e.preventDefault();
    };

    el.addEventListener('wheel', handleNativeWheel, { passive: false });
    el.addEventListener('touchmove', handleNativeTouchMove, { passive: false });
    return () => {
      el.removeEventListener('wheel', handleNativeWheel);
      el.removeEventListener('touchmove', handleNativeTouchMove);
    };
  }, [genreStories.length, rollDirection, trailerStory]);

  // Keyboard navigation
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (trailerStory) return;
      if (e.key === 'Escape') {
        onClose();
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        rollDirection('next');
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        rollDirection('prev');
      } else if (
        e.key === 'PageDown' ||
        e.key === 'PageUp' ||
        e.key === 'ArrowDown' ||
        e.key === 'ArrowUp' ||
        e.key === ' '
      ) {
        // Keep keyboard scrolling from nudging the background webpage while popup is open
        e.preventDefault();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, rollDirection, trailerStory]);

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('button, a')) return;
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
      if (rollAnim) {
        setActiveIndex(rollAnim.toIndex);
        setRollAnim(null);
      }
    }
    dragStartRef.current = { x: e.clientX, y: e.clientY, pointerId: e.pointerId };
    setIsDragging(true);
    setDragNorm(0);
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore synthetic pointer events
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragStartRef.current) return;
    const dx = e.clientX - dragStartRef.current.x;
    const normalized = Math.max(-0.98, Math.min(0.98, dx / cardWidth));
    setDragNorm(normalized);
  };

  const finishPointerDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragStartRef.current) return;
    const dx = e.clientX - dragStartRef.current.x;
    const pointerId = dragStartRef.current.pointerId;
    dragStartRef.current = null;
    setIsDragging(false);

    try {
      e.currentTarget.releasePointerCapture(pointerId);
    } catch {
      // Ignore
    }

    const action = resolveHorizontalSwipeAction(dx, 42);
    const currentNorm = Math.max(-0.95, Math.min(0.95, dx / cardWidth));
    if (action) {
      setDragNorm(0);
      rollDirection(action, Math.abs(currentNorm));
    } else {
      snapBackToCenter(currentNorm);
    }
  };

  const totalStories = genreStories.length;
  const safeActiveIndex = totalStories > 0 ? activeIndex % totalStories : 0;
  const displayIndex = rollAnim ? rollAnim.toIndex : safeActiveIndex;
  const genreLabel = lang === 'hi' ? category.nameHi || category.nameEn : category.nameEn;
  const genreVisual = getGenreThemeVisual(category.slug || category.id, category.nameEn);

  // Build ONLY the unbroken card(s) needed right now:
  // - At rest: ONLY ONE single centered card!
  // - While dragging or rolling: the unbroken outgoing card + unbroken incoming card along the concave cylinder!
  const visibleCards = useMemo(() => {
    if (totalStories === 0) return [];

    if (rollAnim) {
      const { fromIndex, toIndex, direction, progress } = rollAnim;
      // direction === +1 (swipe right): outgoing moves 0 -> +1, incoming moves -1 -> 0
      // direction === -1 (swipe left):  outgoing moves 0 -> -1, incoming moves +1 -> 0
      const outgoingU = direction * progress;
      const incomingU = -direction * (1 - progress);
      return [
        {
          key: `outgoing-${fromIndex}-${direction}`,
          story: genreStories[fromIndex],
          u: outgoingU,
          isPrimary: false,
        },
        {
          key: `incoming-${toIndex}-${direction}`,
          story: genreStories[toIndex],
          u: incomingU,
          isPrimary: true,
        },
      ];
    }

    if (isDragging || Math.abs(dragNorm) > 0.002) {
      const dir: 1 | -1 = dragNorm >= 0 ? 1 : -1;
      const neighborIdx = stepCircularIndex(safeActiveIndex, dir === 1 ? -1 : 1, totalStories);
      const outgoingU = dragNorm;
      const incomingU = dragNorm - dir;
      return [
        {
          key: `drag-neighbor-${neighborIdx}-${dir}`,
          story: genreStories[neighborIdx],
          u: incomingU,
          isPrimary: false,
        },
        {
          key: `drag-current-${safeActiveIndex}`,
          story: genreStories[safeActiveIndex],
          u: outgoingU,
          isPrimary: true,
        },
      ];
    }

    // At rest: ONE clean centered card!
    return [
      {
        key: `rest-${safeActiveIndex}`,
        story: genreStories[safeActiveIndex],
        u: 0,
        isPrimary: true,
      },
    ];
  }, [dragNorm, genreStories, isDragging, rollAnim, safeActiveIndex, totalStories]);

  const isRollingNow = Boolean(rollAnim) || isDragging || Math.abs(dragNorm) > 0.002;

  return (
    <div
      ref={modalRef}
      role="dialog"
      aria-modal="true"
      aria-label={`${genreLabel} ${lang === 'hi' ? 'कहानी प्रीव्यू' : 'Story Preview'}`}
      data-testid="genre-roll-slider-modal"
      data-active-index={displayIndex}
      data-roll-count={rollCount}
      data-is-rolling={isRollingNow ? 'true' : 'false'}
      data-visible-card-count={visibleCards.length}
      data-story-count={totalStories}
      onClick={onClose}
      className="fixed inset-0 z-50 bg-black/82 backdrop-blur-md flex flex-col items-center justify-center p-4 sm:p-6 overflow-hidden overscroll-none"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-[540px] flex flex-col items-center gap-4"
      >
        {/* Top Header */}
        <div className="w-full max-w-[390px] flex items-center justify-between gap-3 px-1">
          <div className="min-w-0">
            <p className="text-[11px] uppercase tracking-[0.18em] text-[#E5A93C] font-semibold">
              {genreLabel}
            </p>
            <p className="text-xs text-[#A39E93]">
              {totalStories > 0
                ? lang === 'hi'
                  ? `रोल करने के लिए स्वाइप या स्क्रॉल करें · ${displayIndex + 1} / ${totalStories}`
                  : `Swipe or scroll to roll · ${displayIndex + 1} of ${totalStories}`
                : loadingGenreStories
                  ? lang === 'hi'
                    ? 'कहानियाँ लोड हो रही हैं…'
                    : 'Loading stories…'
                  : lang === 'hi'
                    ? 'जल्द आ रही कहानियाँ'
                    : 'Stories arriving soon'}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={lang === 'hi' ? 'बंद करें' : 'Close genre preview'}
            data-testid="genre-slider-close"
            className="w-10 h-10 rounded-full bg-[#141418]/90 border border-white/15 text-[#F5F3EE] hover:border-[#E5A93C]/60 flex items-center justify-center transition-colors shrink-0"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        {/* Concave Cylindrical Roll Stage (Single clean card at rest; unbroken curved roll on transition) */}
        {totalStories > 0 ? (
          <>
            <div className="relative w-full flex items-center justify-center gap-3">
              {/* Left Arrow */}
              <button
                type="button"
                onClick={() => rollDirection('prev')}
                aria-label={lang === 'hi' ? 'पिछली कहानी रोल करें' : 'Roll to previous story'}
                data-testid="genre-slider-prev"
                className={`hidden sm:flex z-30 w-11 h-11 rounded-full bg-[#141418]/90 border border-white/15 text-[#F5F3EE] hover:border-[#E5A93C] hover:text-[#F3C669] items-center justify-center shrink-0 transition-all duration-200 ${
                  isRollingNow ? 'opacity-0 pointer-events-none' : 'opacity-100'
                }`}
              >
                <ChevronLeft className="w-5 h-5" aria-hidden="true" />
              </button>

              {/* 3D Perspective Viewport */}
              <div
                data-testid="genre-cylinder-viewport"
                onPointerDown={handlePointerDown}
                onPointerMove={handlePointerMove}
                onPointerUp={finishPointerDrag}
                onPointerCancel={finishPointerDrag}
                style={{
                  width: `${cardWidth}px`,
                  height: '442px',
                  perspective: '1080px',
                  perspectiveOrigin: '50% 50%',
                }}
                className="relative flex items-center justify-center overflow-visible select-none touch-none cursor-grab active:cursor-grabbing"
              >
                {visibleCards.map(({ key, story, u, isPrimary }) => {
                  const xf = computeConcaveRollTransform(u, cardWidth);
                  const isCenteredRest = !isRollingNow && isPrimary;

                  return (
                    <div
                      key={key}
                      data-testid={isPrimary ? 'genre-slider-card' : 'genre-slider-rolling-card'}
                      style={{
                        transform: isCenteredRest
                          ? 'translate3d(0px, 0px, 0px) rotateY(0deg) scale(1)'
                          : `translate3d(${xf.translateX.toFixed(1)}px, 0px, ${xf.translateZ.toFixed(1)}px) rotateY(${xf.rotateYDeg.toFixed(2)}deg) scale(${xf.scale.toFixed(4)})`,
                        opacity: isCenteredRest ? 1 : xf.opacity,
                        filter: isCenteredRest ? 'none' : `brightness(${xf.brightness.toFixed(2)})`,
                        zIndex: isPrimary ? 20 : 10,
                        transformStyle: 'preserve-3d',
                        backfaceVisibility: 'hidden',
                        WebkitBackfaceVisibility: 'hidden',
                        willChange: 'transform, opacity',
                      }}
                      className="absolute inset-0 rounded-[28px] overflow-hidden bg-[#141418] border border-white/[0.13] shadow-[0_28px_70px_rgba(0,0,0,0.78)] flex flex-col"
                    >
                      {/* Top Story Artwork */}
                      <div className="relative h-[196px] w-full overflow-hidden bg-[#0B0B0E] shrink-0">
                        <StoryArtwork
                          story={story}
                          aspect="landscape"
                          useBackdrop
                          className="w-full h-full aspect-auto"
                        />
                        <div className="absolute inset-0 bg-gradient-to-t from-[#141418] via-black/20 to-transparent" />
                        <div className="absolute bottom-2.5 left-4 right-4 flex items-center justify-between text-[11px] text-[#E8E4DC] tabular-nums">
                          <span className="px-2.5 py-0.5 rounded-full bg-black/60 border border-white/15 backdrop-blur-sm">
                            {story.episodeCount}{' '}
                            {lang === 'hi'
                              ? 'एपिसोड'
                              : story.episodeCount === 1
                                ? 'Episode'
                                : 'Episodes'}
                          </span>
                          <span className="px-2.5 py-0.5 rounded-full bg-black/60 border border-white/15 backdrop-blur-sm text-[#F3C669]">
                            {story.rating > 0
                              ? `★ ${story.rating.toFixed(1)}`
                              : lang === 'hi'
                                ? 'नया'
                                : 'New'}
                          </span>
                        </div>
                      </div>

                      {/* Story Brief + 2 Unique Buttons */}
                      <div className="flex-1 px-6 pt-3.5 pb-5 flex flex-col justify-between text-center">
                        <div className="space-y-1.5">
                          <h2
                            data-testid={isPrimary ? 'genre-slider-story-title' : undefined}
                            className="font-display text-2xl font-semibold text-[#F5F3EE] leading-tight line-clamp-1"
                          >
                            {lang === 'hi' ? story.titleHi || story.title : story.title}
                          </h2>
                          <p className="text-xs text-[#E5A93C] font-medium truncate">
                            {story.creatorName}
                          </p>
                          <p className="text-xs sm:text-sm text-[#C8C3B8] leading-relaxed line-clamp-3 pt-1">
                            {lang === 'hi'
                              ? story.synopsisHi || story.synopsis
                              : story.synopsis}
                          </p>
                        </div>

                        <div className="grid grid-cols-2 gap-2.5 pt-3">
                          <button
                            type="button"
                            tabIndex={isPrimary ? 0 : -1}
                            data-testid={isPrimary ? 'genre-slider-trailer-btn' : undefined}
                            onClick={(e) => {
                              e.stopPropagation();
                              setTrailerStory(story);
                            }}
                            className="min-h-[46px] px-3.5 rounded-2xl bg-[#1C1C24] border border-[#E5A93C]/50 hover:border-[#F3C669] hover:bg-[#23232E] text-[#F3C669] text-xs sm:text-sm font-semibold inline-flex items-center justify-center gap-2 transition-all active:scale-[0.98]"
                          >
                            <Clapperboard className="w-4 h-4 shrink-0" aria-hidden="true" />
                            <span>{lang === 'hi' ? 'ट्रेलर देखें' : 'Preview Trailer'}</span>
                          </button>

                          <button
                            type="button"
                            tabIndex={isPrimary ? 0 : -1}
                            data-testid={isPrimary ? 'genre-slider-details-btn' : undefined}
                            onClick={(e) => {
                              e.stopPropagation();
                              onClose();
                              navigate(`/story/${story.id}`);
                            }}
                            className="min-h-[46px] px-3.5 rounded-2xl bg-[#E5A93C] hover:bg-[#F3C669] text-[#0B0B0E] text-xs sm:text-sm font-semibold inline-flex items-center justify-center gap-2 transition-all active:scale-[0.98] shadow-[0_10px_24px_rgba(229,169,60,0.28)]"
                          >
                            <Compass className="w-4 h-4 shrink-0" aria-hidden="true" />
                            <span>{lang === 'hi' ? 'कहानी विवरण' : 'Story Details'}</span>
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* Right Arrow */}
              <button
                type="button"
                onClick={() => rollDirection('next')}
                aria-label={lang === 'hi' ? 'अगली कहानी रोल करें' : 'Roll to next story'}
                data-testid="genre-slider-next"
                className={`hidden sm:flex z-30 w-11 h-11 rounded-full bg-[#141418]/90 border border-white/15 text-[#F5F3EE] hover:border-[#E5A93C] hover:text-[#F3C669] items-center justify-center shrink-0 transition-all duration-200 ${
                  isRollingNow ? 'opacity-0 pointer-events-none' : 'opacity-100'
                }`}
              >
                <ChevronRight className="w-5 h-5" aria-hidden="true" />
              </button>
            </div>

            {/* Centered Pagination Dots (○ ● ○) */}
            <div
              data-testid="genre-slider-dots"
              className="flex items-center justify-center gap-2.5 pt-1"
            >
              {genreStories.map((story, idx) => {
                const isCurrent = idx === displayIndex;
                return (
                  <button
                    key={story.id}
                    type="button"
                    aria-label={`${lang === 'hi' ? 'कहानी' : 'Story'} ${idx + 1}`}
                    aria-current={isCurrent ? 'true' : undefined}
                    onClick={() => jumpToStory(idx)}
                    className="p-1.5 flex items-center justify-center"
                  >
                    <span
                      className={`block w-2.5 h-2.5 rounded-full transition-all duration-300 ${
                        isCurrent
                          ? 'bg-[#F3C669] scale-125 shadow-[0_0_10px_rgba(243,198,105,0.65)]'
                          : 'bg-transparent border-[1.75px] border-white/65 hover:border-[#F3C669]'
                      }`}
                    />
                  </button>
                );
              })}
            </div>
          </>
        ) : (
          /* Clean Empty Genre Card */
          <div
            data-testid="genre-slider-empty"
            className="w-full max-w-[380px] rounded-[28px] overflow-hidden bg-[#141418] border border-white/[0.12] shadow-2xl"
          >
            <div
              style={{ backgroundImage: genreVisual.fallbackGradient }}
              className="relative h-44 w-full overflow-hidden"
            >
              <img
                src={genreVisual.imageUrl}
                alt=""
                className="w-full h-full object-cover opacity-75"
              />
              <div className="absolute inset-0 bg-gradient-to-t from-[#141418] via-black/35 to-transparent" />
            </div>
            <div className="px-6 pb-6 pt-3 text-center space-y-3">
              <h2 className="font-display text-2xl font-semibold text-[#F5F3EE]">
                {genreLabel}
              </h2>
              <p className="text-xs sm:text-sm text-[#A39E93] leading-relaxed">
                {loadingGenreStories
                  ? lang === 'hi'
                    ? 'इस शैली की कहानियाँ लोड की जा रही हैं…'
                    : 'Loading stories for this genre…'
                  : lang === 'hi'
                    ? 'इस शैली की नई मूल कहानियाँ जल्द आ रही हैं। तब तक अन्य शैलियों का आनंद लें।'
                    : 'New original stories for this genre are arriving soon. Explore other genres in the meantime.'}
              </p>
              <button
                type="button"
                onClick={onClose}
                className="min-h-[44px] px-6 rounded-2xl bg-[#E5A93C] hover:bg-[#F3C669] text-[#0B0B0E] text-sm font-semibold transition-colors"
              >
                {lang === 'hi' ? 'अन्य शैलियाँ देखें' : 'Explore Other Genres'}
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Minimal In-Screen Trailer Popup */}
      {trailerStory && (
        <MinimalTrailerPopup
          story={trailerStory}
          episodes={episodes}
          onClose={() => setTrailerStory(null)}
        />
      )}
    </div>
  );
};
