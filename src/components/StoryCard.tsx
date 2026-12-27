import React, { memo } from 'react';
import { Link } from 'react-router-dom';
import { Play } from 'lucide-react';
import type { Category, ListeningHistoryEntry, Story } from '../types';
import { useLanguage } from '../hooks/useLanguage';
import { formatPlayCount } from '../services/access/episodeAccess';
import { StoryArtwork } from './StoryArtwork';

interface StoryCardProps {
  story: Story;
  category?: Category;
  progress?: ListeningHistoryEntry;
  compact?: boolean;
}

export const StoryCard: React.FC<StoryCardProps> = memo(
  ({
    story,
    category,
    progress,
    compact = false,
  }) => {
  const { lang, t } = useLanguage();
  const title = lang === 'hi' ? story.titleHi : story.title;
  const genreLabel = category
    ? lang === 'hi'
      ? category.nameHi
      : category.nameEn
    : story.genreId;
  const langLabel =
    story.language === 'hi'
      ? t('common.hindi')
      : story.language === 'en'
        ? t('common.english')
        : t('common.bilingual');

  const pct =
    progress && progress.durationSec > 0
      ? Math.min(100, Math.round((progress.positionSec / progress.durationSec) * 100))
      : null;

  return (
    <Link
      to={`/story/${story.id}`}
      className={`group block shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E5A93C] rounded-xl transition-all duration-300 ease-out will-change-transform hover:scale-[1.03] hover:-translate-y-1.5 ${
        compact ? 'w-[164px] sm:w-[190px]' : 'w-full'
      }`}
    >
      <div className="relative rounded-xl overflow-hidden border border-white/[0.08] bg-[#141418] shadow-[0_8px_22px_-8px_rgba(0,0,0,0.68)] transition-all duration-300 ease-out group-hover:border-[#E5A93C]/50 group-hover:shadow-[0_22px_44px_-12px_rgba(0,0,0,0.92),0_0_24px_-6px_rgba(229,169,60,0.26)]">
        <div className="transition-transform duration-500 ease-out group-hover:scale-[1.06]">
          <StoryArtwork story={story} aspect="poster" />
        </div>

        {/* Subtle cinematic vignette lift on hover */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/45 via-transparent to-transparent opacity-0 group-hover:opacity-100 transition-opacity duration-300"
        />

        {/* Subtle play affordance on hover */}
        <div className="absolute right-3 bottom-3 w-10 h-10 rounded-full bg-[#0B0B0E]/90 border border-[#E5A93C]/55 text-[#E5A93C] flex items-center justify-center opacity-0 scale-90 group-hover:opacity-100 group-hover:scale-100 group-focus-visible:opacity-100 group-focus-visible:scale-100 transition-all duration-300 ease-out shadow-lg shadow-black/70">
          <Play className="w-4 h-4 fill-current ml-0.5" aria-hidden="true" />
        </div>

        {/* Resume progress bar at bottom edge when listening history exists */}
        {pct !== null && (
          <div className="absolute inset-x-0 bottom-0 h-1 bg-black/60">
            <div
              className="h-full bg-[#E5A93C]"
              style={{ width: `${Math.max(6, pct)}%` }}
            />
          </div>
        )}
      </div>

      {/* Unboxed editorial metadata (zero static pills) */}
      <div className="mt-3 space-y-1">
        <h3 className="font-display text-[15px] font-semibold text-[#F5F3EE] leading-snug line-clamp-1 group-hover:text-[#F3C669] transition-colors duration-200">
          {title}
        </h3>
        <p className="text-xs text-[#A39E93] truncate">{story.creatorName}</p>
        <div className="flex items-center gap-1.5 text-[11px] text-[#9B968B] tabular-nums truncate">
          <span>{genreLabel}</span>
          <span aria-hidden="true">·</span>
          <span>{langLabel}</span>
          <span aria-hidden="true">·</span>
          <span>
            {story.episodeCount}{' '}
            {lang === 'hi'
              ? t('common.episodes')
              : story.episodeCount === 1
                ? 'Episode'
                : 'Episodes'}
          </span>
        </div>
        {progress ? (
          <p className="text-[11px] text-[#E5A93C] tabular-nums">
            {t('common.episode')} {progress.episodeNumber} · {pct}%
          </p>
        ) : (
          <p className="text-[11px] text-[#9B968B] tabular-nums">
            {story.rating > 0 ? `★ ${story.rating.toFixed(1)}` : lang === 'hi' ? 'नया' : 'New'}
            {' · '}
            {formatPlayCount(story.totalPlays)} {t('common.plays')}
          </p>
        )}
      </div>
    </Link>
  );
});

StoryCard.displayName = 'StoryCard';
