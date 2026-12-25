import React, { useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowRight, ChevronLeft, ChevronRight, Film, Headphones, Play, Sparkles } from 'lucide-react';
import { useLanguage } from '../hooks/useLanguage';
import { formatPlayCount } from '../services/access/episodeAccess';
import type { Category, Episode, Story } from '../types';
import { MinimalTrailerPopup } from './MinimalTrailerPopup';
import { StoryArtwork } from './StoryArtwork';

interface HomePreviewReelProps {
  stories: Story[];
  episodes: Episode[];
  categoriesById: Record<string, Category>;
}

export const HomePreviewReel: React.FC<HomePreviewReelProps> = ({
  stories,
  episodes,
  categoriesById,
}) => {
  const { lang } = useLanguage();
  const trackRef = useRef<HTMLDivElement | null>(null);
  const [trailerStory, setTrailerStory] = useState<Story | null>(null);

  const reelStories = useMemo(() => {
    const scored = [...stories].sort((a, b) => {
      const aBoost = (a.isTrending ? 2 : 0) + (a.isFeatured ? 1 : 0);
      const bBoost = (b.isTrending ? 2 : 0) + (b.isFeatured ? 1 : 0);
      if (bBoost !== aBoost) return bBoost - aBoost;
      return b.totalPlays - a.totalPlays;
    });
    return scored.slice(0, 10);
  }, [stories]);

  if (reelStories.length === 0) return null;

  const scrollTrack = (dir: -1 | 1) => {
    const el = trackRef.current;
    if (!el) return;
    el.scrollBy({ left: dir * Math.min(340, Math.max(240, el.clientWidth * 0.72)), behavior: 'smooth' });
  };

  return (
    <section
      aria-label={lang === 'hi' ? 'झलक रील (प्रीव्यू)' : 'Quick Preview Reel'}
      data-testid="home-preview-reel"
      className="space-y-4"
    >
      <div className="flex items-end justify-between gap-4">
        <div className="space-y-0.5">
          <p className="text-[11px] uppercase tracking-[0.16em] text-[#E5A93C] font-semibold inline-flex items-center gap-1.5">
            <Sparkles className="w-3.5 h-3.5" aria-hidden="true" />
            {lang === 'hi' ? 'स्वाइप करें और झलक देखें' : 'Swipe & Preview'}
          </p>
          <h2 className="font-display text-xl sm:text-2xl font-semibold tracking-tight text-[#F5F3EE]">
            {lang === 'hi' ? 'प्रीव्यू रील' : 'Preview Reel'}
          </h2>
        </div>

        <div className="hidden sm:flex items-center gap-2">
          <button
            type="button"
            onClick={() => scrollTrack(-1)}
            aria-label={lang === 'hi' ? 'पीछे स्क्रॉल करें' : 'Scroll previews left'}
            className="w-9 h-9 rounded-full bg-[#141418] border border-white/10 hover:border-[#E5A93C]/50 text-[#D6D2C9] hover:text-[#F5F3EE] flex items-center justify-center transition-colors"
          >
            <ChevronLeft className="w-4 h-4" aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={() => scrollTrack(1)}
            aria-label={lang === 'hi' ? 'आगे स्क्रॉल करें' : 'Scroll previews right'}
            className="w-9 h-9 rounded-full bg-[#141418] border border-white/10 hover:border-[#E5A93C]/50 text-[#D6D2C9] hover:text-[#F5F3EE] flex items-center justify-center transition-colors"
          >
            <ChevronRight className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>
      </div>

      <div
        ref={trackRef}
        className="flex gap-4 overflow-x-auto snap-x snap-mandatory pb-2 carousel-scroll -mx-4 px-4 sm:mx-0 sm:px-0"
      >
        {reelStories.map((story) => {
          const title = lang === 'hi' ? story.titleHi || story.title : story.title;
          const genre = categoriesById[story.genreId];
          const genreLabel = genre ? (lang === 'hi' ? genre.nameHi : genre.nameEn) : '';
          const storyEps = episodes.filter((e) => e.storyId === story.id);
          const hasVideo = story.format === 'video' || story.format === 'hybrid';

          return (
            <article
              key={story.id}
              data-testid={`preview-reel-card-${story.id}`}
              className="snap-start shrink-0 w-[236px] sm:w-[260px] rounded-2xl overflow-hidden bg-[#141418] border border-white/[0.1] hover:border-[#E5A93C]/50 transition-all duration-300 group flex flex-col justify-between shadow-[0_12px_32px_-12px_rgba(0,0,0,0.8)]"
            >
              <div className="relative aspect-[3/4] overflow-hidden bg-[#0D0D12]">
                <div className="w-full h-full transition-transform duration-700 ease-out group-hover:scale-[1.06]">
                  <StoryArtwork story={story} aspect="poster" className="w-full h-full !aspect-auto" />
                </div>
                <div
                  aria-hidden="true"
                  className="absolute inset-0 bg-gradient-to-t from-[#0B0B0E] via-[#0B0B0E]/35 to-transparent"
                />

                {/* Top quiet metadata */}
                <div className="absolute top-3 left-3 right-3 flex items-center justify-between gap-2 text-[10px] font-semibold">
                  <span className="px-2.5 py-1 rounded-full bg-black/60 backdrop-blur-md border border-white/15 text-[#F5F3EE] inline-flex items-center gap-1">
                    {hasVideo ? (
                      <Film className="w-3 h-3 text-[#E5A93C]" aria-hidden="true" />
                    ) : (
                      <Headphones className="w-3 h-3 text-[#E5A93C]" aria-hidden="true" />
                    )}
                    {hasVideo ? (lang === 'hi' ? 'वीडियो' : 'Video') : (lang === 'hi' ? 'ऑडियो' : 'Audio')}
                  </span>
                  <span className="px-2 py-1 rounded-full bg-black/60 backdrop-blur-md border border-white/10 text-[#E5A93C] tabular-nums">
                    {storyEps.length || story.episodeCount} {lang === 'hi' ? 'एपि.' : 'Ep'}
                  </span>
                </div>

                {/* Center tap-to-preview play hint */}
                <button
                  type="button"
                  data-testid={`preview-reel-trailer-btn-${story.id}`}
                  onClick={() => setTrailerStory(story)}
                  aria-label={
                    lang === 'hi' ? `${title} ट्रेलर देखें` : `Preview trailer for ${title}`
                  }
                  className="absolute inset-0 flex items-center justify-center focus-visible:outline-none"
                >
                  <span className="w-12 h-12 rounded-full bg-black/55 backdrop-blur-md border border-white/25 group-hover:bg-[#E5A93C] group-hover:border-[#F3C669] group-hover:text-[#0B0B0E] text-white flex items-center justify-center shadow-xl transition-all duration-200 group-hover:scale-105">
                    <Play className="w-5 h-5 fill-current ml-0.5" aria-hidden="true" />
                  </span>
                </button>

                {/* Bottom title + metadata */}
                <div className="pointer-events-none absolute inset-x-0 bottom-0 p-3.5 space-y-1">
                  {genreLabel && (
                    <p className="text-[10px] font-semibold uppercase tracking-wider text-[#E5A93C]">
                      {genreLabel}
                    </p>
                  )}
                  <h3 className="font-display text-base font-semibold text-[#F5F3EE] leading-snug line-clamp-1">
                    {title}
                  </h3>
                  <p className="text-[11px] text-[#A39E93] tabular-nums truncate">
                    {story.creatorName} · {formatPlayCount(story.totalPlays)}{' '}
                    {lang === 'hi' ? 'प्ले' : 'plays'}
                  </p>
                </div>
              </div>

              {/* Action Footer */}
              <div className="p-2.5 grid grid-cols-2 gap-2 bg-[#111116] border-t border-white/[0.06]">
                <button
                  type="button"
                  onClick={() => setTrailerStory(story)}
                  className="min-h-[38px] px-2 rounded-xl bg-white/[0.06] hover:bg-white/[0.12] border border-white/10 text-[11px] font-semibold text-[#F5F3EE] inline-flex items-center justify-center gap-1 transition-colors whitespace-nowrap"
                >
                  <Play className="w-3 h-3 fill-current text-[#E5A93C]" aria-hidden="true" />
                  {lang === 'hi' ? 'ट्रेलर' : 'Preview'}
                </button>
                <Link
                  to={`/story/${story.id}`}
                  className="min-h-[38px] px-2 rounded-xl bg-[#E5A93C] hover:bg-[#F3C669] text-[11px] font-semibold text-[#0B0B0E] inline-flex items-center justify-center gap-1 transition-colors whitespace-nowrap"
                >
                  {lang === 'hi' ? 'खोलें' : 'Open'}
                  <ArrowRight className="w-3 h-3" aria-hidden="true" />
                </Link>
              </div>
            </article>
          );
        })}
      </div>

      {trailerStory && (
        <MinimalTrailerPopup
          story={trailerStory}
          episodes={episodes.filter((e) => e.storyId === trailerStory.id)}
          onClose={() => setTrailerStory(null)}
        />
      )}
    </section>
  );
};
