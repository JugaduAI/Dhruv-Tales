import React, { useState } from 'react';
import { Star } from 'lucide-react';
import type { StoryRatingSummary } from '../utils/socialMetrics';

interface StoryStarRatingProps {
  rating: StoryRatingSummary;
  lang: 'en' | 'hi';
  disabled?: boolean;
  onRate: (stars: number | null) => void;
}

export const StoryStarRating: React.FC<StoryStarRatingProps> = ({
  rating,
  lang,
  disabled = false,
  onRate,
}) => {
  const [hoverStars, setHoverStars] = useState<number | null>(null);
  const activeDisplay = hoverStars ?? rating.userStars ?? 0;

  const avgText = rating.count > 0 ? rating.average.toFixed(1) : '—';
  const countText =
    rating.count > 0
      ? lang === 'hi'
        ? `${rating.count} रेटिंग`
        : rating.count === 1
          ? '1 rating'
          : `${rating.count} ratings`
      : lang === 'hi'
        ? 'पहली रेटिंग दें'
        : 'Be the first to rate';

  return (
    <div
      data-testid="story-star-rating"
      className="flex flex-wrap items-center justify-between gap-3 py-3 border-b border-white/[0.08]"
    >
      <div className="flex items-center gap-3">
        <div
          role="radiogroup"
          aria-label={lang === 'hi' ? 'कहानी को 1 से 5 स्टार रेट करें' : 'Rate this story from 1 to 5 stars'}
          onMouseLeave={() => setHoverStars(null)}
          className="inline-flex items-center gap-0.5"
        >
          {[1, 2, 3, 4, 5].map((value) => {
            const filled = value <= activeDisplay;
            const selected = rating.userStars === value;
            return (
              <button
                key={value}
                type="button"
                role="radio"
                aria-checked={selected}
                aria-label={
                  lang === 'hi'
                    ? `${value} स्टार रेट करें`
                    : `Rate ${value} ${value === 1 ? 'star' : 'stars'}`
                }
                disabled={disabled}
                onMouseEnter={() => setHoverStars(value)}
                onFocus={() => setHoverStars(value)}
                onBlur={() => setHoverStars(null)}
                onClick={() => onRate(selected ? null : value)}
                className="min-w-[36px] min-h-[36px] inline-flex items-center justify-center rounded-lg transition-transform hover:scale-110 active:scale-95 disabled:opacity-50"
              >
                <Star
                  className={`w-5 h-5 transition-colors ${
                    filled
                      ? 'text-[#E5A93C] fill-[#E5A93C]'
                      : 'text-white/25 hover:text-[#E5A93C]/65'
                  }`}
                  aria-hidden="true"
                />
              </button>
            );
          })}
        </div>

        <div className="text-xs tabular-nums">
          <span className="font-semibold text-[#F5F3EE]">{avgText}</span>
          <span className="text-white/30 mx-1.5" aria-hidden="true">·</span>
          <span className="text-[#A39E93]">{countText}</span>
        </div>
      </div>

      {rating.userStars !== null && (
        <span className="text-[11px] font-medium text-[#E5A93C] tabular-nums">
          {lang === 'hi'
            ? `आपकी रेटिंग: ${rating.userStars}/5`
            : `Your rating: ${rating.userStars}/5`}
        </span>
      )}
    </div>
  );
};
