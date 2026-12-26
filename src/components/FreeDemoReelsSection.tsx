import React, { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowRight, Clapperboard, Film, Mic, Play } from 'lucide-react';
import { MinimalTrailerPopup } from './MinimalTrailerPopup';
import { StoryArtwork } from './StoryArtwork';
import { useLanguage } from '../hooks/useLanguage';
import {
  getAllEpisodeDemoReels,
  getAllStoryTrailers,
  TRAILERS_UPDATED_EVENT,
} from '../services/media/trailerStore';
import { buildUploadedDemoReels, type DemoReelItem } from '../utils/demoReelsLogic';
import type { Episode, Story } from '../types';

interface FreeDemoReelsSectionProps {
  stories: Story[];
  episodes: Episode[];
  /** When set, scopes reels strictly to that story and its episodes. */
  storyId?: string;
  /** Optional custom heading override. */
  titleOverride?: string;
}

function formatDurationBadge(sec?: number): string | null {
  if (!sec || !Number.isFinite(sec) || sec <= 0) return null;
  const total = Math.round(sec);
  const mins = Math.floor(total / 60);
  const rem = total % 60;
  return `${mins}:${String(rem).padStart(2, '0')}`;
}

export const FreeDemoReelsSection: React.FC<FreeDemoReelsSectionProps> = ({
  stories,
  episodes,
  storyId,
  titleOverride,
}) => {
  const { lang } = useLanguage();
  const [storeVersion, setStoreVersion] = useState(0);
  const [activeReel, setActiveReel] = useState<DemoReelItem | null>(null);

  useEffect(() => {
    const onUpdated = () => setStoreVersion((v) => v + 1);
    window.addEventListener(TRAILERS_UPDATED_EVENT, onUpdated);
    return () => window.removeEventListener(TRAILERS_UPDATED_EVENT, onUpdated);
  }, []);

  const reels = useMemo(() => {
    // storeVersion intentionally invalidates localStorage reads on live creator uploads/removals
    void storeVersion;
    const storyTrailers = getAllStoryTrailers();
    const episodeReels = getAllEpisodeDemoReels();
    return buildUploadedDemoReels({
      stories,
      episodes,
      storyTrailers,
      episodeReels,
      storyId,
    });
  }, [episodes, stories, storyId, storeVersion]);

  if (reels.length === 0) return null;

  const heading =
    titleOverride ||
    (storyId
      ? lang === 'hi'
        ? 'मुफ़्त डेमो और इंट्रो रील्स'
        : 'Free Demo & Intro Reels'
      : lang === 'hi'
        ? 'क्रिएटर्स की मुफ़्त डेमो और इंट्रो रील्स'
        : 'Free Demo & Intro Reels');

  const subtitle = storyId
    ? lang === 'hi'
      ? 'इस कहानी और इसके एपिसोड की क्रिएटर द्वारा अपलोड की गई मुफ़्त झलक देखें।'
      : 'Free intro and episode preview reels uploaded by the creator for this story.'
    : lang === 'hi'
      ? 'बिना स्टार्स खर्च किए क्रिएटर्स द्वारा अपलोड की गई कहानी और एपिसोड की मुफ़्त झलक देखें।'
      : 'Watch or listen to free story and episode previews uploaded directly by creators.';

  return (
    <section
      data-testid={storyId ? 'story-free-demo-reels-section' : 'home-free-demo-reels-section'}
      className="space-y-4"
    >
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="space-y-1">
          <div className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.14em] text-[#E5A93C]">
            <Clapperboard className="w-3.5 h-3.5" aria-hidden="true" />
            <span>{lang === 'hi' ? 'मुफ़्त प्रीव्यू' : 'Free Preview'}</span>
          </div>
          <h2 className="font-display text-xl sm:text-2xl font-semibold tracking-tight text-[#F5F3EE]">
            {heading}
          </h2>
          <p className="text-xs text-[#A39E93] max-w-2xl">{subtitle}</p>
        </div>

        <span className="text-xs text-[#9B968B] tabular-nums">
          {reels.length}{' '}
          {lang === 'hi'
            ? reels.length === 1
              ? 'रील'
              : 'रील्स'
            : reels.length === 1
              ? 'reel'
              : 'reels'}
        </span>
      </div>

      <div
        className={
          storyId
            ? 'grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4'
            : 'flex gap-4 overflow-x-auto pb-2 snap-x snap-mandatory [scrollbar-width:none] [&::-webkit-scrollbar]:hidden'
        }
      >
        {reels.map((item) => {
          const storyTitle =
            lang === 'hi' ? item.story.titleHi || item.story.title : item.story.title;
          const epTitle = item.episode
            ? lang === 'hi'
              ? item.episode.titleHi || item.episode.title
              : item.episode.title
            : null;
          const scopeLabel =
            item.scope === 'story'
              ? lang === 'hi'
                ? 'कहानी इंट्रो'
                : 'Story Intro'
              : lang === 'hi'
                ? `एपि. ${item.episode?.episodeNumber ?? 0} डेमो`
                : `Ep ${item.episode?.episodeNumber ?? 0} Demo`;
          const displayTitle = item.title || epTitle || storyTitle;
          const durationLabel = formatDurationBadge(item.durationSec);

          return (
            <article
              key={item.id}
              data-testid={`demo-reel-card-${item.scope}`}
              className={`group rounded-2xl bg-[#141418] border border-white/[0.08] hover:border-[#E5A93C]/45 overflow-hidden transition-all duration-300 flex flex-col ${
                storyId ? '' : 'w-[280px] sm:w-[310px] shrink-0 snap-start'
              }`}
            >
              <button
                type="button"
                onClick={() => setActiveReel(item)}
                data-testid={`demo-reel-play-${item.scope}`}
                aria-label={`${lang === 'hi' ? 'मुफ़्त रील चलाएँ' : 'Play free reel'}: ${displayTitle}`}
                className="relative aspect-[16/10] w-full overflow-hidden bg-[#0B0B0E] text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E5A93C]/70"
              >
                <StoryArtwork
                  story={item.story}
                  aspect="landscape"
                  useBackdrop
                  className="w-full h-full aspect-auto transition-transform duration-500 group-hover:scale-[1.04]"
                />
                <div className="absolute inset-0 bg-gradient-to-t from-[#0B0B0E]/90 via-[#0B0B0E]/30 to-[#0B0B0E]/20" />

                {/* Top metadata */}
                <div className="absolute top-3 inset-x-3 flex items-center justify-between gap-2 text-[11px] font-medium">
                  <span className="inline-flex items-center gap-1.5 text-[#F3C669] bg-black/55 backdrop-blur-sm border border-[#E5A93C]/30 rounded-full px-2.5 py-0.5">
                    {item.mediaKind === 'video' ? (
                      <Film className="w-3 h-3" aria-hidden="true" />
                    ) : (
                      <Mic className="w-3 h-3" aria-hidden="true" />
                    )}
                    {scopeLabel}
                  </span>
                  <span className="text-emerald-300 bg-black/55 backdrop-blur-sm border border-emerald-400/25 rounded-full px-2 py-0.5">
                    {lang === 'hi' ? 'मुफ़्त' : 'Free'}
                  </span>
                </div>

                {/* Center play circle */}
                <div className="absolute inset-0 flex items-center justify-center">
                  <span className="w-12 h-12 rounded-full bg-black/60 border border-white/25 text-[#F5F3EE] group-hover:bg-[#E5A93C] group-hover:text-[#0B0B0E] group-hover:border-[#E5A93C] flex items-center justify-center backdrop-blur-sm transition-colors">
                    <Play className="w-5 h-5 fill-current translate-x-0.5" aria-hidden="true" />
                  </span>
                </div>

                {/* Bottom format & duration line */}
                <div className="absolute bottom-2.5 inset-x-3 flex items-center justify-between text-[11px] text-[#D6D2C9]/90">
                  <span>
                    {item.mediaKind === 'video'
                      ? lang === 'hi'
                        ? 'वीडियो रील'
                        : 'Video Reel'
                      : lang === 'hi'
                        ? 'ऑडियो रील'
                        : 'Audio Reel'}
                  </span>
                  {durationLabel && <span className="font-mono-tabular">{durationLabel}</span>}
                </div>
              </button>

              <div className="p-3.5 flex-1 flex flex-col justify-between gap-2">
                <div className="space-y-0.5 min-w-0">
                  <h3 className="text-sm font-semibold text-[#F5F3EE] truncate">
                    {displayTitle}
                  </h3>
                  <p className="text-xs text-[#A39E93] truncate">
                    {storyId ? item.story.creatorName : storyTitle}
                    {!storyId && item.episode ? ` · Ep ${item.episode.episodeNumber}` : ''}
                  </p>
                </div>

                {!storyId && (
                  <Link
                    to={`/story/${item.story.id}`}
                    className="inline-flex items-center gap-1 text-[11px] font-medium text-[#E5A93C] hover:text-[#F3C669] transition-colors w-fit"
                  >
                    {lang === 'hi' ? 'पूरी कहानी देखें' : 'Open story'}
                    <ArrowRight className="w-3 h-3" aria-hidden="true" />
                  </Link>
                )}
              </div>
            </article>
          );
        })}
      </div>

      {activeReel && (
        <MinimalTrailerPopup
          story={activeReel.story}
          episodes={episodes}
          mediaRefOverride={activeReel.mediaRef}
          episodeOverride={activeReel.episode}
          reelTitle={
            activeReel.title ||
            (activeReel.episode
              ? lang === 'hi'
                ? activeReel.episode.titleHi || activeReel.episode.title
                : activeReel.episode.title
              : lang === 'hi'
                ? activeReel.story.titleHi || activeReel.story.title
                : activeReel.story.title)
          }
          reelBadge={
            activeReel.scope === 'story'
              ? lang === 'hi'
                ? 'मुफ़्त इंट्रो'
                : 'Free Intro'
              : lang === 'hi'
                ? `एपि. ${activeReel.episode?.episodeNumber ?? 0} डेमो`
                : `Ep ${activeReel.episode?.episodeNumber ?? 0} Demo`
          }
          onClose={() => setActiveReel(null)}
        />
      )}
    </section>
  );
};
