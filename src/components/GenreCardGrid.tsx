import React, { useState } from 'react';
import {
  getGenreThemeVisual,
  type GenreAnimationKind,
} from '../utils/genreShowcaseLogic';
import { resolveGenreCountMap } from '../services/player/episodeWindow';
import type { Category, LanguageCode, Story } from '../types';

interface GenreCardGridProps {
  categories: Category[];
  stories: Story[];
  genreCounts?: Record<string, number>;
  lang: LanguageCode;
  onSelectGenre: (category: Category) => void;
}

/**
 * Rich, layered 2D atmospheric motion art seamlessly blended into each genre's
 * background photography (volumetric light rays, painted spectral mist, drifting
 * rose petals, diya embers, fireflies, shooting stars — never wireframe icons).
 */
const GenreAtmosphericVisual: React.FC<{ kind: GenreAnimationKind }> = ({ kind }) => {
  switch (kind) {
    case 'mythology':
      return (
        <div
          aria-hidden="true"
          data-genre-animation="mythology-2d-vfx"
          className="pointer-events-none absolute inset-0 overflow-hidden mix-blend-screen"
        >
          {/* Sweeping warm golden temple sunbeam */}
          <div
            className="dt-vfx-gold-ray absolute -top-6 right-0 w-24 h-28"
            style={{
              background:
                'linear-gradient(180deg, rgba(251,191,36,0.52) 0%, rgba(245,158,11,0.16) 55%, rgba(245,158,11,0) 100%)',
              filter: 'blur(6px)',
            }}
          />
          {/* Rising glowing diya embers */}
          <span
            className="dt-vfx-ember-a absolute right-4 bottom-2 w-1.5 h-1.5 rounded-full bg-amber-200"
            style={{ boxShadow: '0 0 8px 2px rgba(251,191,36,0.85)' }}
          />
          <span
            className="dt-vfx-ember-b absolute right-10 bottom-1 w-1 h-1 rounded-full bg-orange-200"
            style={{ boxShadow: '0 0 6px 2px rgba(249,115,22,0.8)' }}
          />
          <span
            className="dt-vfx-ember-c absolute right-7 bottom-3 w-1 h-1 rounded-full bg-yellow-100"
            style={{ boxShadow: '0 0 6px 1px rgba(253,224,71,0.9)' }}
          />
        </div>
      );

    case 'horror':
      return (
        <div
          aria-hidden="true"
          data-genre-animation="horror-2d-vfx"
          className="pointer-events-none absolute inset-0 overflow-hidden"
        >
          {/* Faint stormy lightning flicker */}
          <div
            className="dt-vfx-flash absolute inset-0 mix-blend-screen"
            style={{
              background:
                'radial-gradient(circle at 78% 18%, rgba(216,180,254,0.45), transparent 65%)',
            }}
          />
          {/* Layered illustrated 2D spectral spirit wisp (soft volumetric shading, no wireframe strokes) */}
          <svg
            viewBox="0 0 96 68"
            className="dt-vfx-spectral absolute -right-1 -top-1 w-20 h-16 mix-blend-screen"
            fill="none"
          >
            <defs>
              <radialGradient id="dtGhostAura" cx="52%" cy="38%" r="54%">
                <stop offset="0%" stopColor="#F5F3FF" stopOpacity="0.72" />
                <stop offset="48%" stopColor="#A78BFA" stopOpacity="0.34" />
                <stop offset="100%" stopColor="#4C1D95" stopOpacity="0" />
              </radialGradient>
              <linearGradient id="dtGhostBody" x1="50%" y1="6%" x2="50%" y2="100%">
                <stop offset="0%" stopColor="#EDE9FE" stopOpacity="0.82" />
                <stop offset="55%" stopColor="#C4B5FD" stopOpacity="0.38" />
                <stop offset="100%" stopColor="#6D28D9" stopOpacity="0" />
              </linearGradient>
              <filter id="dtGhostBlur" x="-30%" y="-30%" width="160%" height="160%">
                <feGaussianBlur stdDeviation="2.2" />
              </filter>
            </defs>
            <ellipse cx="54" cy="30" rx="28" ry="22" fill="url(#dtGhostAura)" filter="url(#dtGhostBlur)" />
            <path
              d="M52 10c-10 0-16 8-15 19 .7 7-5 14-12 20 9-1 14-4 19-2 4 1.6 6 7 11 9 2-6 6-9 11-11 6-2 11 1 16-3-7-5-11-11-11-18 0-9-8-14-19-14Z"
              fill="url(#dtGhostBody)"
              filter="url(#dtGhostBlur)"
            />
            <ellipse cx="47" cy="24" rx="2.1" ry="1.4" fill="#F5F3FF" fillOpacity="0.95" />
            <ellipse cx="56" cy="24" rx="2.1" ry="1.4" fill="#F5F3FF" fillOpacity="0.95" />
          </svg>
          {/* Low rolling haunted mist */}
          <div
            className="dt-vfx-fog absolute -bottom-3 inset-x-0 h-9 mix-blend-screen"
            style={{
              background:
                'radial-gradient(ellipse at 70% 80%, rgba(196,181,253,0.42) 0%, rgba(124,58,237,0.14) 55%, transparent 80%)',
              filter: 'blur(7px)',
            }}
          />
        </div>
      );

    case 'thriller':
      return (
        <div
          aria-hidden="true"
          data-genre-animation="thriller-2d-vfx"
          className="pointer-events-none absolute inset-0 overflow-hidden mix-blend-screen"
        >
          {/* Cinematic sweeping blue-crimson city searchlight */}
          <div
            className="dt-vfx-searchlight absolute -top-8 left-1/3 w-16 h-32"
            style={{
              background:
                'linear-gradient(180deg, rgba(56,189,248,0.55) 0%, rgba(59,130,246,0.16) 60%, transparent 100%)',
              filter: 'blur(7px)',
            }}
          />
          <div
            className="absolute inset-0"
            style={{
              background:
                'radial-gradient(circle at 90% 20%, rgba(244,63,94,0.22), transparent 55%)',
            }}
          />
        </div>
      );

    case 'romance':
      return (
        <div
          aria-hidden="true"
          data-genre-animation="romance-2d-vfx"
          className="pointer-events-none absolute inset-0 overflow-hidden"
        >
          {/* Warm rosy cinema light leak */}
          <div
            className="absolute -right-4 -top-4 w-24 h-24 rounded-full mix-blend-screen"
            style={{
              background:
                'radial-gradient(circle, rgba(251,113,133,0.42) 0%, rgba(244,63,94,0.12) 55%, transparent 75%)',
              filter: 'blur(8px)',
            }}
          />
          {/* Softly shaded illustrated 2D rose petals drifting */}
          <svg
            viewBox="0 0 24 24"
            className="dt-vfx-petal-a absolute right-3 top-2 w-4 h-4 drop-shadow-[0_0_6px_rgba(251,113,133,0.65)]"
            fill="none"
          >
            <defs>
              <linearGradient id="dtPetalGradA" x1="0%" y1="0%" x2="100%" y2="100%">
                <stop offset="0%" stopColor="#FFE4E6" stopOpacity="0.95" />
                <stop offset="60%" stopColor="#FB7185" stopOpacity="0.88" />
                <stop offset="100%" stopColor="#BE123C" stopOpacity="0.6" />
              </linearGradient>
            </defs>
            <path
              d="M12 2C7 4.5 4 9.5 6 15.5c1.4 4.2 5.2 6 8.5 5 3.6-1.1 5.5-5.3 4.3-10.3C17.8 6.2 15.2 3.2 12 2Z"
              fill="url(#dtPetalGradA)"
            />
          </svg>
          <svg
            viewBox="0 0 24 24"
            className="dt-vfx-petal-b absolute right-10 top-1 w-3 h-3 opacity-80"
            fill="none"
          >
            <path
              d="M12 2C7 4.5 4 9.5 6 15.5c1.4 4.2 5.2 6 8.5 5 3.6-1.1 5.5-5.3 4.3-10.3C17.8 6.2 15.2 3.2 12 2Z"
              fill="#FDA4AF"
              fillOpacity="0.85"
            />
          </svg>
        </div>
      );

    case 'mystery':
      return (
        <div
          aria-hidden="true"
          data-genre-animation="mystery-2d-vfx"
          className="pointer-events-none absolute inset-0 overflow-hidden mix-blend-screen"
        >
          {/* Swaying warm lantern glow orb cutting through fog */}
          <div
            className="dt-vfx-lantern-orb absolute right-3 top-2 w-16 h-16 rounded-full"
            style={{
              background:
                'radial-gradient(circle, rgba(254,240,138,0.52) 0%, rgba(56,189,248,0.22) 48%, transparent 74%)',
              filter: 'blur(6px)',
            }}
          />
          <div
            className="dt-vfx-fog absolute -bottom-2 inset-x-0 h-8"
            style={{
              background:
                'radial-gradient(ellipse at 65% 80%, rgba(148,163,184,0.34), transparent 75%)',
              filter: 'blur(7px)',
            }}
          />
        </div>
      );

    case 'drama':
      return (
        <div
          aria-hidden="true"
          data-genre-animation="drama-2d-vfx"
          className="pointer-events-none absolute inset-0 overflow-hidden mix-blend-screen"
        >
          {/* Crossing velvet stage spotlight beams */}
          <div
            className="dt-vfx-stage-a absolute -top-4 right-5 w-14 h-28"
            style={{
              background:
                'linear-gradient(180deg, rgba(251,191,36,0.48) 0%, rgba(245,158,11,0.14) 65%, transparent 100%)',
              clipPath: 'polygon(42% 0%, 58% 0%, 100% 100%, 0% 100%)',
              filter: 'blur(4px)',
            }}
          />
          <div
            className="dt-vfx-stage-b absolute -top-4 right-12 w-12 h-28"
            style={{
              background:
                'linear-gradient(180deg, rgba(244,63,94,0.4) 0%, rgba(190,18,60,0.12) 65%, transparent 100%)',
              clipPath: 'polygon(42% 0%, 58% 0%, 100% 100%, 0% 100%)',
              filter: 'blur(4px)',
            }}
          />
        </div>
      );

    case 'folklore':
      return (
        <div
          aria-hidden="true"
          data-genre-animation="folklore-2d-vfx"
          className="pointer-events-none absolute inset-0 overflow-hidden mix-blend-screen"
        >
          {/* Enchanted glowing forest fireflies */}
          <span
            className="dt-vfx-firefly-a absolute right-4 bottom-4 w-2 h-2 rounded-full bg-emerald-200"
            style={{ boxShadow: '0 0 10px 3px rgba(110,231,183,0.9)' }}
          />
          <span
            className="dt-vfx-firefly-b absolute right-11 bottom-3 w-1.5 h-1.5 rounded-full bg-lime-200"
            style={{ boxShadow: '0 0 8px 3px rgba(190,242,100,0.85)' }}
          />
          <span
            className="dt-vfx-ember-c absolute right-8 bottom-2 w-1 h-1 rounded-full bg-teal-100"
            style={{ boxShadow: '0 0 6px 2px rgba(94,234,212,0.85)' }}
          />
        </div>
      );

    case 'scifi':
      return (
        <div
          aria-hidden="true"
          data-genre-animation="scifi-2d-vfx"
          className="pointer-events-none absolute inset-0 overflow-hidden mix-blend-screen"
        >
          {/* Shimmering cosmic aurora wave */}
          <div
            className="dt-vfx-aurora absolute -top-3 right-0 w-28 h-14 rounded-full"
            style={{
              background:
                'radial-gradient(ellipse, rgba(129,140,248,0.48) 0%, rgba(56,189,248,0.22) 55%, transparent 78%)',
              filter: 'blur(8px)',
            }}
          />
          {/* Shooting starlight meteor streak */}
          <span
            className="dt-vfx-meteor absolute right-4 top-5 w-10 h-[1.5px] rounded-full"
            style={{
              background:
                'linear-gradient(90deg, rgba(255,255,255,0) 0%, rgba(199,210,254,0.95) 75%, #FFFFFF 100%)',
              boxShadow: '0 0 8px rgba(165,180,252,0.9)',
            }}
          />
        </div>
      );

    case 'crime':
      return (
        <div
          aria-hidden="true"
          data-genre-animation="crime-2d-vfx"
          className="pointer-events-none absolute inset-0 overflow-hidden mix-blend-screen"
        >
          <span className="dt-vfx-rain-a absolute right-5 top-0 w-[1px] h-7 bg-gradient-to-b from-transparent via-slate-200/80 to-transparent" />
          <span className="dt-vfx-rain-b absolute right-10 top-1 w-[1px] h-6 bg-gradient-to-b from-transparent via-rose-200/75 to-transparent" />
          <span className="dt-vfx-rain-a absolute right-14 top-0 w-[1px] h-5 bg-gradient-to-b from-transparent via-sky-200/70 to-transparent" />
        </div>
      );

    default:
      return (
        <div
          aria-hidden="true"
          data-genre-animation={`${kind}-2d-vfx`}
          className="pointer-events-none absolute inset-0 overflow-hidden mix-blend-screen"
        >
          <span
            className="dt-vfx-bokeh-a absolute right-4 top-3 w-4 h-4 rounded-full"
            style={{
              background:
                'radial-gradient(circle, rgba(254,240,138,0.72) 0%, rgba(251,191,36,0) 75%)',
            }}
          />
          <span
            className="dt-vfx-bokeh-b absolute right-10 top-6 w-3 h-3 rounded-full"
            style={{
              background:
                'radial-gradient(circle, rgba(253,186,116,0.65) 0%, rgba(251,146,60,0) 75%)',
            }}
          />
        </div>
      );
  }
};

export const GenreCardGrid: React.FC<GenreCardGridProps> = ({
  categories,
  stories,
  genreCounts,
  lang,
  onSelectGenre,
}) => {
  const [failedImages, setFailedImages] = useState<Record<string, boolean>>({});
  const resolvedCounts = resolveGenreCountMap(categories, stories, genreCounts);

  return (
    <div
      data-testid="browse-genre-grid"
      className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-2.5"
    >
      {categories.map((cat) => {
        const count = resolvedCounts[cat.id] ?? 0;
        const label = lang === 'hi' ? cat.nameHi || cat.nameEn : cat.nameEn;
        const theme = getGenreThemeVisual(cat.slug || cat.id, cat.nameEn);
        const showPhoto = !failedImages[cat.id];

        return (
          <button
            key={cat.id}
            type="button"
            data-testid={`genre-card-${cat.id}`}
            aria-label={`${label} — ${count} ${lang === 'hi' ? 'कहानियाँ' : 'series'}`}
            onClick={() => onSelectGenre(cat)}
            style={{ backgroundImage: theme.fallbackGradient }}
            className="group relative min-h-[72px] p-3.5 rounded-xl overflow-hidden border border-white/[0.12] hover:border-[#E5A93C]/65 text-left flex flex-col justify-between transition-all duration-300 ease-out hover:-translate-y-0.5 hover:scale-[1.03] hover:shadow-[0_14px_28px_rgba(0,0,0,0.65)] focus-visible:outline-none"
          >
            {/* Curated genre photographic background with subtle living Ken Burns drift */}
            {showPhoto && (
              <img
                src={theme.imageUrl}
                alt=""
                loading="lazy"
                decoding="async"
                onError={() =>
                  setFailedImages((prev) => ({
                    ...prev,
                    [cat.id]: true,
                  }))
                }
                className="dt-genre-photo-drift absolute inset-0 w-full h-full object-cover"
              />
            )}

            {/* Measured dark cinema scrim for crisp text legibility */}
            <div
              aria-hidden="true"
              style={{
                background: `linear-gradient(180deg, rgba(11,11,14,0.28) 0%, ${theme.scrimTint} 50%, rgba(11,11,14,0.88) 100%)`,
              }}
              className="absolute inset-0 transition-opacity duration-300 group-hover:opacity-85"
            />

            {/* Layered 2D atmospheric visual motion (no prototype icons) */}
            <GenreAtmosphericVisual kind={theme.key} />

            {/* Subtle diagonal shimmer gleam on hover */}
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 opacity-0 group-hover:opacity-100 transition-opacity duration-500 dt-genre-hover-gleam"
            />

            {/* Crisp foreground label + story count */}
            <span className="relative z-10 text-sm font-semibold text-[#F5F3EE] group-hover:text-[#F3C669] transition-colors truncate drop-shadow-sm">
              {label}
            </span>
            <span className="relative z-10 text-[11px] text-[#D6D2C9]/90 tabular-nums mt-1 drop-shadow-sm">
              {count} {lang === 'hi' ? 'कहानियाँ' : 'series'}
            </span>
            <span
              aria-hidden="true"
              className="pointer-events-none absolute bottom-0 left-3 right-3 h-[2px] rounded-full bg-gradient-to-r from-transparent via-[#E5A93C] to-transparent opacity-0 group-hover:opacity-90 transition-opacity duration-300"
            />
          </button>
        );
      })}
    </div>
  );
};
