import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowRight, Clapperboard, Film, Mic, Play } from 'lucide-react';
import { MinimalTrailerPopup } from '../components/MinimalTrailerPopup';
import { StoryArtwork } from '../components/StoryArtwork';
import { useAppData } from '../hooks/useAuthAndActivity';
import { useLanguage } from '../hooks/useLanguage';
import {
  getAllEpisodeDemoReels,
  getAllStoryTrailers,
  TRAILERS_UPDATED_EVENT,
} from '../services/media/trailerStore';
import { collectMissingReferenceIds } from '../services/player/episodeWindow';
import { fetchEpisodesByIds, fetchStoriesByIds } from '../services/supabase/catalogService';
import { buildUploadedDemoReels, type DemoReelItem } from '../utils/demoReelsLogic';
import { isMediaRefUnavailable, MEDIA_UNAVAILABLE_SHORT } from '../utils/mediaAvailability';
import { canAccessCreatorStudio } from '../utils/roleHierarchy';

type ReelScopeFilter = 'all' | 'story' | 'episode';

function formatDurationBadge(sec?: number): string | null {
  if (!sec || !Number.isFinite(sec) || sec <= 0) return null;
  const total = Math.round(sec);
  const mins = Math.floor(total / 60);
  const rem = total % 60;
  return `${mins}:${String(rem).padStart(2, '0')}`;
}

export const DemoReelsPage: React.FC = () => {
  const { lang } = useLanguage();
  const { profile, stories, episodes, siteSettings, upsertStories, upsertEpisodes } = useAppData();
  const [storeVersion, setStoreVersion] = useState(0);
  const [filter, setFilter] = useState<ReelScopeFilter>('all');
  const [activeReel, setActiveReel] = useState<DemoReelItem | null>(null);
  const attemptedStoryIdsRef = useRef<Set<string>>(new Set());
  const attemptedEpisodeIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    const onUpdated = () => setStoreVersion((v) => v + 1);
    window.addEventListener(TRAILERS_UPDATED_EVENT, onUpdated);
    return () => window.removeEventListener(TRAILERS_UPDATED_EVENT, onUpdated);
  }, []);

  useEffect(() => {
    void storeVersion;
    const storyTrailers = getAllStoryTrailers();
    const episodeReels = getAllEpisodeDemoReels();
    const missingStoryIds = collectMissingReferenceIds(
      [
        ...Object.keys(storyTrailers),
        ...Object.values(episodeReels).map((r) => r.storyId),
      ],
      new Set<string>([...stories.map((s) => s.id), ...Array.from(attemptedStoryIdsRef.current)])
    );
    const missingEpisodeIds = collectMissingReferenceIds(
      Object.keys(episodeReels),
      new Set<string>([...episodes.map((e) => e.id), ...Array.from(attemptedEpisodeIdsRef.current)])
    );
    if (missingStoryIds.length === 0 && missingEpisodeIds.length === 0) return;
    missingStoryIds.forEach((id) => attemptedStoryIdsRef.current.add(id));
    missingEpisodeIds.forEach((id) => attemptedEpisodeIdsRef.current.add(id));
    let cancelled = false;
    void Promise.all([
      missingStoryIds.length > 0 ? fetchStoriesByIds(missingStoryIds) : Promise.resolve([]),
      missingEpisodeIds.length > 0 ? fetchEpisodesByIds(missingEpisodeIds) : Promise.resolve([]),
    ]).then(([fetchedStories, fetchedEpisodes]) => {
      if (cancelled) return;
      if (fetchedStories.length > 0) upsertStories(fetchedStories);
      if (fetchedEpisodes.length > 0) upsertEpisodes(fetchedEpisodes);
    });
    return () => {
      cancelled = true;
    };
  }, [episodes, stories, storeVersion, upsertEpisodes, upsertStories]);

  const allReels = useMemo(() => {
    void storeVersion;
    return buildUploadedDemoReels({
      stories,
      episodes,
      storyTrailers: getAllStoryTrailers(),
      episodeReels: getAllEpisodeDemoReels(),
    });
  }, [episodes, stories, storeVersion]);

  const storyCount = useMemo(
    () => allReels.filter((r) => r.scope === 'story').length,
    [allReels]
  );
  const episodeCount = useMemo(
    () => allReels.filter((r) => r.scope === 'episode').length,
    [allReels]
  );

  const visibleReels = useMemo(() => {
    if (filter === 'all') return allReels;
    return allReels.filter((r) => r.scope === filter);
  }, [allReels, filter]);

  const canOpenStudio = canAccessCreatorStudio(profile, siteSettings.branding.roleDirectory);

  const tabs: Array<{ id: ReelScopeFilter; label: string; count: number }> = [
    { id: 'all', label: lang === 'hi' ? 'सभी' : 'All', count: allReels.length },
    {
      id: 'story',
      label: lang === 'hi' ? 'कहानी इंट्रो' : 'Story Intros',
      count: storyCount,
    },
    {
      id: 'episode',
      label: lang === 'hi' ? 'एपिसोड डेमो' : 'Episode Demos',
      count: episodeCount,
    },
  ];

  return (
    <div
      data-testid="demo-reels-page"
      className="max-w-7xl mx-auto px-4 sm:px-6 py-6 sm:py-10 space-y-8"
    >
      {/* Page Header */}
      <header className="space-y-2 border-b border-white/[0.08] pb-5">
        <div className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.14em] text-[#E5A93C]">
          <Clapperboard className="w-3.5 h-3.5" aria-hidden="true" />
          <span>{lang === 'hi' ? 'मुफ़्त प्रीव्यू' : 'Free Previews'}</span>
        </div>
        <h1 className="font-display text-2xl sm:text-4xl font-semibold tracking-tight text-[#F5F3EE]">
          {lang === 'hi' ? 'मुफ़्त डेमो और इंट्रो रील्स' : 'Free Demo & Intro Reels'}
        </h1>
        <p className="text-sm text-[#A39E93] max-w-2xl leading-relaxed">
          {lang === 'hi'
            ? 'बिना स्टार्स खर्च किए क्रिएटर्स द्वारा अपलोड की गई कहानी और एपिसोड की मुफ़्त झलक देखें या सुनें।'
            : 'Watch or listen to free intro and episode preview reels uploaded directly by creators — no Stars required.'}
        </p>
      </header>

      {/* Filter Tabs (shown when at least one reel exists) */}
      {allReels.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          {tabs.map((tab) => {
            const active = filter === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                data-testid={`demo-reels-filter-${tab.id}`}
                onClick={() => setFilter(tab.id)}
                className={`min-h-[40px] px-4 rounded-xl text-xs font-semibold border transition-colors inline-flex items-center gap-2 tabular-nums ${
                  active
                    ? 'bg-[#E5A93C] border-[#E5A93C] text-[#0B0B0E]'
                    : 'bg-[#141418] border-white/[0.08] text-[#D6D2C9] hover:border-[#E5A93C]/45'
                }`}
              >
                <span>{tab.label}</span>
                <span
                  className={
                    active ? 'text-[#0B0B0E]/75' : 'text-[#9B968B]'
                  }
                >
                  {tab.count}
                </span>
              </button>
            );
          })}
        </div>
      )}

      {/* Empty State vs Grid */}
      {visibleReels.length === 0 ? (
        <section
          data-testid="demo-reels-empty-state"
          className="rounded-2xl bg-[#141418] border border-white/[0.08] p-8 sm:p-12 text-center space-y-4"
        >
          <span className="w-12 h-12 rounded-2xl bg-[#E5A93C]/12 border border-[#E5A93C]/30 text-[#E5A93C] flex items-center justify-center mx-auto">
            <Clapperboard className="w-6 h-6" aria-hidden="true" />
          </span>
          <h2 className="font-display text-xl sm:text-2xl font-semibold text-[#F5F3EE]">
            {allReels.length === 0
              ? lang === 'hi'
                ? 'अभी कोई मुफ़्त डेमो रील अपलोड नहीं हुई है'
                : 'No Free Demo Reels Uploaded Yet'
              : lang === 'hi'
                ? 'इस फ़िल्टर में कोई रील नहीं है'
                : 'No Reels in This Category'}
          </h2>
          <p className="text-sm text-[#A39E93] max-w-lg mx-auto leading-relaxed">
            {allReels.length === 0
              ? lang === 'hi'
                ? 'जैसे ही क्रिएटर्स किसी कहानी या एपिसोड की मुफ़्त डेमो या इंट्रो रील अपलोड करेंगे, वह तुरंत यहाँ दिखाई देगी।'
                : 'As soon as creators upload a free intro or episode demo reel in Creator Studio, it will appear right here for listeners to preview.'
              : lang === 'hi'
                ? 'सभी उपलब्ध मुफ़्त डेमो और इंट्रो रील्स देखने के लिए "सभी" चुनें।'
                : 'Switch back to All to browse every uploaded free demo and intro reel.'}
          </p>
          <div className="flex flex-wrap items-center justify-center gap-3 pt-1">
            {allReels.length > 0 && filter !== 'all' && (
              <button
                type="button"
                onClick={() => setFilter('all')}
                className="min-h-[44px] px-5 rounded-xl bg-[#E5A93C] text-[#0B0B0E] text-xs font-semibold hover:bg-[#F3C669] transition-colors"
              >
                {lang === 'hi' ? 'सभी रील्स देखें' : 'Show All Reels'}
              </button>
            )}
            {canOpenStudio && (
              <Link
                to="/studio"
                className="min-h-[44px] px-5 rounded-xl bg-[#E5A93C] text-[#0B0B0E] text-xs font-semibold hover:bg-[#F3C669] transition-colors inline-flex items-center gap-2"
              >
                {lang === 'hi' ? 'स्टूडियो में रील अपलोड करें' : 'Upload Reel in Studio'}
                <ArrowRight className="w-4 h-4" aria-hidden="true" />
              </Link>
            )}
            <Link
              to="/"
              className="min-h-[44px] px-5 rounded-xl bg-[#1C1C22] border border-white/15 text-[#F5F3EE] text-xs font-medium hover:border-[#E5A93C]/45 transition-colors inline-flex items-center gap-2"
            >
              {lang === 'hi' ? 'कहानियाँ ब्राउज़ करें' : 'Browse Stories'}
              <ArrowRight className="w-4 h-4" aria-hidden="true" />
            </Link>
          </div>
        </section>
      ) : (
        <section
          aria-label={lang === 'hi' ? 'मुफ़्त डेमो और इंट्रो रील्स' : 'Free Demo & Intro Reels'}
          className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5"
        >
          {visibleReels.map((item) => {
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
            const isUnavailable = isMediaRefUnavailable(item.mediaRef);

            return (
              <article
                key={item.id}
                data-testid={`demo-reel-card-${item.scope}`}
                className="group rounded-2xl bg-[#141418] border border-white/[0.08] hover:border-[#E5A93C]/45 overflow-hidden transition-all duration-300 flex flex-col"
              >
                <button
                  type="button"
                  disabled={isUnavailable}
                  onClick={() => {
                    if (!isUnavailable) setActiveReel(item);
                  }}
                  data-testid={`demo-reel-play-${item.scope}`}
                  aria-label={
                    isUnavailable
                      ? `${MEDIA_UNAVAILABLE_SHORT}: ${displayTitle}`
                      : `${lang === 'hi' ? 'मुफ़्त रील चलाएँ' : 'Play free reel'}: ${displayTitle}`
                  }
                  className="relative aspect-[16/10] w-full overflow-hidden bg-[#0B0B0E] text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E5A93C]/70 disabled:cursor-not-allowed"
                >
                  <StoryArtwork
                    story={item.story}
                    aspect="landscape"
                    useBackdrop
                    className={`w-full h-full aspect-auto transition-transform duration-500 ${isUnavailable ? 'opacity-50' : 'group-hover:scale-[1.04]'}`}
                  />
                  <div className="absolute inset-0 bg-gradient-to-t from-[#0B0B0E]/90 via-[#0B0B0E]/30 to-[#0B0B0E]/20" />

                  <div className="absolute top-3 inset-x-3 flex items-center justify-between gap-2 text-[11px] font-medium">
                    <span className="inline-flex items-center gap-1.5 text-[#F3C669] bg-black/55 backdrop-blur-sm border border-[#E5A93C]/30 rounded-full px-2.5 py-0.5">
                      {item.mediaKind === 'video' ? (
                        <Film className="w-3 h-3" aria-hidden="true" />
                      ) : (
                        <Mic className="w-3 h-3" aria-hidden="true" />
                      )}
                      {scopeLabel}
                    </span>
                    <span
                      className={`bg-black/55 backdrop-blur-sm border rounded-full px-2 py-0.5 ${
                        isUnavailable
                          ? 'text-amber-300 border-amber-400/35'
                          : 'text-emerald-300 border-emerald-400/25'
                      }`}
                    >
                      {isUnavailable
                        ? lang === 'hi'
                          ? 'अनुपलब्ध'
                          : MEDIA_UNAVAILABLE_SHORT
                        : lang === 'hi'
                          ? 'मुफ़्त'
                          : 'Free'}
                    </span>
                  </div>

                  <div className="absolute inset-0 flex items-center justify-center">
                    {isUnavailable ? (
                      <span className="px-3.5 py-1.5 rounded-full bg-black/75 border border-amber-400/35 text-xs font-medium text-amber-200 backdrop-blur-sm">
                        {lang === 'hi' ? 'मीडिया उपलब्ध नहीं है' : MEDIA_UNAVAILABLE_SHORT}
                      </span>
                    ) : (
                      <span className="w-12 h-12 rounded-full bg-black/60 border border-white/25 text-[#F5F3EE] group-hover:bg-[#E5A93C] group-hover:text-[#0B0B0E] group-hover:border-[#E5A93C] flex items-center justify-center backdrop-blur-sm transition-colors">
                        <Play className="w-5 h-5 fill-current translate-x-0.5" aria-hidden="true" />
                      </span>
                    )}
                  </div>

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

                <div className="p-4 flex-1 flex flex-col justify-between gap-2.5">
                  <div className="space-y-0.5 min-w-0">
                    <h2 className="text-sm sm:text-base font-semibold text-[#F5F3EE] truncate">
                      {displayTitle}
                    </h2>
                    <p className="text-xs text-[#A39E93] truncate">
                      {storyTitle}
                      {item.episode ? ` · Ep ${item.episode.episodeNumber}` : ''}
                      {' · '}
                      {item.story.creatorName}
                    </p>
                  </div>

                  <Link
                    to={`/story/${item.story.id}`}
                    className="inline-flex items-center gap-1 text-xs font-medium text-[#E5A93C] hover:text-[#F3C669] transition-colors w-fit"
                  >
                    {lang === 'hi' ? 'पूरी कहानी खोलें' : 'Open story'}
                    <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
                  </Link>
                </div>
              </article>
            );
          })}
        </section>
      )}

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
    </div>
  );
};
