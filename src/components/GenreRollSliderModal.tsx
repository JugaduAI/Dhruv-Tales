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
  computeCylinderMetrics,
  computeCylinderRotationDeg,
  computeShortestStepDelta,
  getCylinderSlotOffset,
  getGenreThemeVisual,
  resolveCylinderSlotStoryIndex,
  resolveHorizontalSwipeAction,
} from '../utils/genreShowcaseLogic';
import type { Category, Episode, Story } from '../types';

interface GenreRollSliderModalProps {
  category: Category;
  stories: Story[];
  episodes: Episode[];
  onClose: () => void;
}

export const GenreRollSliderModal: React.FC<GenreRollSliderModalProps> = ({
  category,
  stories,
  episodes,
  onClose,
}) => {
  const { lang } = useLanguage();
  const navigate = useNavigate();

  const genreStories = useMemo(
    () => stories.filter((s) => s.genreId === category.id),
    [stories, category.id]
  );

  // Unbounded integer step so the 3D cylindrical drum rolls infinitely in BOTH directions
  // (swiping RIGHT at start decrements to -1, rolling the cylinder smoothly clockwise!)
  const [virtualStep, setVirtualStep] = useState(0);
  const [dragOffsetX, setDragOffsetX] = useState(0);
  const [isDragging, setIsDragging] = useState(false);
  const [trailerStory, setTrailerStory] = useState<Story | null>(null);
  const [cardWidth, setCardWidth] = useState<number>(() =>
    typeof window !== 'undefined' && window.innerWidth < 540 ? 290 : 340
  );

  const dragStartRef = useRef<{ x: number; y: number; pointerId: number } | null>(null);
  const lastWheelRollAtRef = useRef<number>(0);

  // Responsive cylinder face width
  useEffect(() => {
    const syncWidth = () => {
      setCardWidth(window.innerWidth < 540 ? 290 : 340);
    };
    window.addEventListener('resize', syncWidth);
    return () => window.removeEventListener('resize', syncWidth);
  }, []);

  // Reset cylinder whenever category changes
  useEffect(() => {
    setVirtualStep(0);
    setDragOffsetX(0);
    setIsDragging(false);
    setTrailerStory(null);
  }, [category.id]);

  const metrics = useMemo(
    () => computeCylinderMetrics(genreStories.length, cardWidth),
    [genreStories.length, cardWidth]
  );

  const rollCylinder = useCallback(
    (direction: 'prev' | 'next') => {
      if (genreStories.length === 0) return;
      setVirtualStep((prev) => (direction === 'prev' ? prev - 1 : prev + 1));
    },
    [genreStories.length]
  );

  const jumpToStory = useCallback(
    (targetIdx: number) => {
      if (genreStories.length <= 1) return;
      setVirtualStep((prev) => {
        const delta = computeShortestStepDelta(prev, targetIdx, genreStories.length);
        return prev + delta;
      });
    },
    [genreStories.length]
  );

  // Keyboard navigation
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (trailerStory) return;
      if (e.key === 'Escape') {
        onClose();
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        rollCylinder('next');
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        rollCylinder('prev');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, rollCylinder, trailerStory]);

  // Smooth mouse-wheel / trackpad cylindrical rolling
  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (trailerStory || genreStories.length === 0) return;
    const primaryDelta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    if (Math.abs(primaryDelta) < 12) return;
    const now = Date.now();
    if (now - lastWheelRollAtRef.current < 300) return;
    lastWheelRollAtRef.current = now;
    rollCylinder(primaryDelta > 0 ? 'next' : 'prev');
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('button, a')) return;
    dragStartRef.current = { x: e.clientX, y: e.clientY, pointerId: e.pointerId };
    setIsDragging(true);
    setDragOffsetX(0);
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore synthetic events
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragStartRef.current) return;
    const dx = e.clientX - dragStartRef.current.x;
    setDragOffsetX(Math.max(-cardWidth * 1.1, Math.min(cardWidth * 1.1, dx)));
  };

  const finishPointerDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragStartRef.current) return;
    const dx = e.clientX - dragStartRef.current.x;
    const pointerId = dragStartRef.current.pointerId;
    dragStartRef.current = null;
    setIsDragging(false);
    setDragOffsetX(0);

    try {
      e.currentTarget.releasePointerCapture(pointerId);
    } catch {
      // Ignore
    }

    const action = resolveHorizontalSwipeAction(dx, 42);
    if (action) {
      rollCylinder(action);
    }
  };

  const activeStoryIndex = resolveCylinderSlotStoryIndex(virtualStep, genreStories.length);
  const rotationDeg = computeCylinderRotationDeg(
    virtualStep,
    metrics.stepAngleDeg,
    isDragging ? dragOffsetX : 0,
    cardWidth
  );
  const genreLabel = lang === 'hi' ? category.nameHi || category.nameEn : category.nameEn;
  const genreVisual = getGenreThemeVisual(category.slug || category.id, category.nameEn);

  const cylinderSlots = useMemo(
    () => Array.from({ length: metrics.slotCount }, (_, i) => i),
    [metrics.slotCount]
  );

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`${genreLabel} ${lang === 'hi' ? 'कहानी प्रीव्यू' : 'Story Preview'}`}
      data-testid="genre-roll-slider-modal"
      data-active-index={activeStoryIndex}
      data-virtual-step={virtualStep}
      data-rotation-deg={Math.round(rotationDeg)}
      data-story-count={genreStories.length}
      onClick={onClose}
      onWheel={handleWheel}
      className="fixed inset-0 z-50 bg-black/82 backdrop-blur-md flex flex-col items-center justify-center p-4 sm:p-6 overflow-hidden"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-[920px] flex flex-col items-center gap-4"
      >
        {/* Top Header */}
        <div className="w-full max-w-[440px] flex items-center justify-between gap-3 px-1">
          <div className="min-w-0">
            <p className="text-[11px] uppercase tracking-[0.18em] text-[#E5A93C] font-semibold">
              {genreLabel}
            </p>
            <p className="text-xs text-[#A39E93]">
              {genreStories.length > 0
                ? lang === 'hi'
                  ? `सिलेंडर रोल करें (स्वाइप या स्क्रॉल) · ${activeStoryIndex + 1} / ${genreStories.length}`
                  : `Swipe or scroll to roll · ${activeStoryIndex + 1} of ${genreStories.length}`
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

        {/* True 3D Cylindrical Drum Stage */}
        {genreStories.length > 0 ? (
          <>
            <div className="relative w-full flex items-center justify-center">
              {/* Left Cylinder Roll Arrow */}
              <button
                type="button"
                onClick={() => rollCylinder('prev')}
                aria-label={lang === 'hi' ? 'पिछली कहानी रोल करें' : 'Roll to previous story'}
                data-testid="genre-slider-prev"
                className="hidden sm:flex absolute left-2 md:left-6 z-30 w-11 h-11 rounded-full bg-[#141418]/90 border border-white/15 text-[#F5F3EE] hover:border-[#E5A93C] hover:text-[#F3C669] items-center justify-center transition-colors backdrop-blur-sm"
              >
                <ChevronLeft className="w-5 h-5" aria-hidden="true" />
              </button>

              {/* 3D Perspective Cylinder Viewport */}
              <div
                data-testid="genre-cylinder-viewport"
                onPointerDown={handlePointerDown}
                onPointerMove={handlePointerMove}
                onPointerUp={finishPointerDrag}
                onPointerCancel={finishPointerDrag}
                className="dt-cylinder-viewport relative w-full h-[452px] sm:h-[468px] flex items-center justify-center overflow-visible select-none touch-pan-y cursor-grab active:cursor-grabbing"
              >
                {/* Rotating 3D Cylindrical Drum */}
                <div
                  data-testid="genre-cylinder-drum"
                  className="dt-cylinder-drum"
                  style={{
                    width: `${cardWidth}px`,
                    height: '436px',
                    transform: `translateZ(-${metrics.radiusPx}px) rotateY(${rotationDeg}deg)`,
                    transition: isDragging
                      ? 'none'
                      : 'transform 640ms cubic-bezier(0.22, 1, 0.36, 1)',
                  }}
                >
                  {cylinderSlots.map((slotIndex) => {
                    const storyIdx = resolveCylinderSlotStoryIndex(
                      slotIndex,
                      genreStories.length
                    );
                    const story = genreStories[storyIdx];
                    const slotOffset = getCylinderSlotOffset(
                      slotIndex,
                      virtualStep,
                      metrics.slotCount
                    );
                    const absOffset = Math.abs(slotOffset);
                    const isFront = slotOffset === 0;
                    const isFlank = absOffset === 1;
                    const faceAngle = slotIndex * metrics.stepAngleDeg;

                    return (
                      <div
                        key={`cylinder-slot-${slotIndex}`}
                        data-testid={isFront ? 'genre-slider-card' : `genre-cylinder-flank-${slotIndex}`}
                        data-cylinder-face={isFront ? 'front' : isFlank ? 'flank' : 'back'}
                        onClick={
                          isFlank
                            ? () => rollCylinder(slotOffset < 0 ? 'prev' : 'next')
                            : undefined
                        }
                        style={{
                          transform: `rotateY(${faceAngle}deg) translateZ(${metrics.radiusPx}px)`,
                          opacity: isFront ? 1 : isFlank ? 0.62 : 0.12,
                          pointerEvents: isFront || isFlank ? 'auto' : 'none',
                          transition: isDragging
                            ? 'none'
                            : 'opacity 480ms cubic-bezier(0.22, 1, 0.36, 1)',
                        }}
                        className={`dt-cylinder-face rounded-[28px] overflow-hidden bg-[#141418] border shadow-[0_28px_70px_rgba(0,0,0,0.78)] flex flex-col ${
                          isFront
                            ? 'border-[#E5A93C]/35'
                            : 'border-white/10 cursor-pointer'
                        }`}
                      >
                        {/* Cylindrical edge dimming veil on curved side faces */}
                        {!isFront && (
                          <div
                            aria-hidden="true"
                            className="pointer-events-none absolute inset-0 z-20 bg-black/38"
                          />
                        )}

                        {/* Top Artwork */}
                        <div className="relative h-[188px] w-full overflow-hidden bg-[#0B0B0E] shrink-0">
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
                              ★ {story.rating.toFixed(1)}
                            </span>
                          </div>
                        </div>

                        {/* Story Brief + 2 Unique Buttons */}
                        <div className="flex-1 px-5 pt-3.5 pb-5 flex flex-col justify-between text-center">
                          <div className="space-y-1.5">
                            <h2
                              data-testid={isFront ? 'genre-slider-story-title' : undefined}
                              className="font-display text-2xl font-semibold text-[#F5F3EE] leading-tight line-clamp-1"
                            >
                              {lang === 'hi' ? story.titleHi || story.title : story.title}
                            </h2>
                            <p className="text-xs text-[#E5A93C] font-medium truncate">
                              {story.creatorName}
                            </p>
                            <p className="text-xs sm:text-[13px] text-[#C8C3B8] leading-relaxed line-clamp-3 pt-1">
                              {lang === 'hi'
                                ? story.synopsisHi || story.synopsis
                                : story.synopsis}
                            </p>
                          </div>

                          <div className="grid grid-cols-2 gap-2.5 pt-3">
                            <button
                              type="button"
                              tabIndex={isFront ? 0 : -1}
                              data-testid={isFront ? 'genre-slider-trailer-btn' : undefined}
                              onClick={(e) => {
                                e.stopPropagation();
                                setTrailerStory(story);
                              }}
                              className="min-h-[44px] px-3 rounded-2xl bg-[#1C1C24] border border-[#E5A93C]/50 hover:border-[#F3C669] hover:bg-[#23232E] text-[#F3C669] text-xs font-semibold inline-flex items-center justify-center gap-1.5 transition-all active:scale-[0.98]"
                            >
                              <Clapperboard className="w-4 h-4 shrink-0" aria-hidden="true" />
                              <span>{lang === 'hi' ? 'ट्रेलर देखें' : 'Preview Trailer'}</span>
                            </button>

                            <button
                              type="button"
                              tabIndex={isFront ? 0 : -1}
                              data-testid={isFront ? 'genre-slider-details-btn' : undefined}
                              onClick={(e) => {
                                e.stopPropagation();
                                onClose();
                                navigate(`/story/${story.id}`);
                              }}
                              className="min-h-[44px] px-3 rounded-2xl bg-[#E5A93C] hover:bg-[#F3C669] text-[#0B0B0E] text-xs font-semibold inline-flex items-center justify-center gap-1.5 transition-all active:scale-[0.98] shadow-[0_10px_24px_rgba(229,169,60,0.28)]"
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
              </div>

              {/* Right Cylinder Roll Arrow */}
              <button
                type="button"
                onClick={() => rollCylinder('next')}
                aria-label={lang === 'hi' ? 'अगली कहानी रोल करें' : 'Roll to next story'}
                data-testid="genre-slider-next"
                className="hidden sm:flex absolute right-2 md:right-6 z-30 w-11 h-11 rounded-full bg-[#141418]/90 border border-white/15 text-[#F5F3EE] hover:border-[#E5A93C] hover:text-[#F3C669] items-center justify-center transition-colors backdrop-blur-sm"
              >
                <ChevronRight className="w-5 h-5" aria-hidden="true" />
              </button>
            </div>

            {/* Centered Pagination Dots (○ ● ○) */}
            <div
              data-testid="genre-slider-dots"
              className="flex items-center justify-center gap-2.5"
            >
              {genreStories.map((story, idx) => {
                const isCurrent = idx === activeStoryIndex;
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
            className="w-full max-w-[360px] rounded-[28px] overflow-hidden bg-[#141418] border border-white/[0.12] shadow-2xl"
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
                {lang === 'hi'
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
