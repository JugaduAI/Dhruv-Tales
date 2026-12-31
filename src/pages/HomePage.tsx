import React, { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ArrowRight, Play, RefreshCw } from 'lucide-react';
import { GenreCardGrid } from '../components/GenreCardGrid';
import { GenreRollSliderModal } from '../components/GenreRollSliderModal';
import { StoryArtwork } from '../components/StoryArtwork';
import { StoryCarousel } from '../components/StoryCarousel';
import { useAudioPlayer } from '../hooks/useAudioPlayer';
import { useAppData } from '../hooks/useAuthAndActivity';
import { useLanguage } from '../hooks/useLanguage';
import { canAccessEpisode, formatPlayCount } from '../services/access/episodeAccess';
import {
  buildFeaturedHeroSlides,
  getNextSlideIndex,
  resolveSectionStories,
} from '../services/siteSettings/siteSettingsPure';
import { collectMissingReferenceIds } from '../services/player/episodeWindow';
import { resolveStoryContinueEntry } from '../services/player/progressSync';
import {
  fetchEpisodeById,
  fetchEpisodeByNumber,
  fetchStoriesByIds,
} from '../services/supabase/catalogService';
import type { Category, ListeningHistoryEntry, Story } from '../types';

const HomeSkeleton: React.FC = () => (
  <div className="max-w-7xl mx-auto px-4 sm:px-6 py-8 space-y-12 animate-pulse">
    <div className="h-[360px] sm:h-[440px] rounded-2xl bg-[#141418] border border-white/5" />
    <div className="space-y-4">
      <div className="h-7 w-48 rounded bg-[#1C1C22]" />
      <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 gap-4">
        {Array.from({ length: 6 }).map((_, idx) => (
          <div key={idx} className="space-y-3">
            <div className="aspect-[3/4] rounded-xl bg-[#141418]" />
            <div className="h-4 w-3/4 rounded bg-[#1C1C22]" />
            <div className="h-3 w-1/2 rounded bg-[#141418]" />
          </div>
        ))}
      </div>
    </div>
  </div>
);

export const HomePage: React.FC = () => {
  const { lang, t } = useLanguage();
  const navigate = useNavigate();
  const {
    profile,
    categories,
    stories,
    episodes,
    genreCounts,
    history,
    dailyUnlocks,
    episodeUnlocks,
    economySettings,
    siteSettings,
    catalogLoading,
    catalogError,
    refreshCatalog,
    upsertStories,
    upsertEpisodes,
  } = useAppData();
  const role = profile?.role ?? 'user';
  const { playEpisode } = useAudioPlayer();
  const [slideIndex, setSlideIndex] = useState(0);
  const [activeGenreModal, setActiveGenreModal] = useState<Category | null>(null);
  const attemptedHistoryStoryIdsRef = React.useRef<Set<string>>(new Set());

  const categoriesById = useMemo(() => {
    const map: Record<string, Category> = {};
    categories.forEach((c) => {
      map[c.id] = c;
    });
    return map;
  }, [categories]);

  const storiesById = useMemo(() => {
    const map = new Map<string, Story>();
    stories.forEach((s) => map.set(s.id, s));
    return map;
  }, [stories]);

  const progressByStoryId = useMemo(() => {
    const map: Record<string, ListeningHistoryEntry> = {};
    const storyIds = new Set(history.map((item) => item.storyId));
    for (const storyId of storyIds) {
      const entry = resolveStoryContinueEntry(history, storyId);
      if (entry) {
        map[storyId] = entry;
      }
    }
    return map;
  }, [history]);

  const activeBanners = useMemo(
    () =>
      [...siteSettings.heroBanners]
        .filter((b) => b.active)
        .sort((a, b) => a.sortOrder - b.sortOrder),
    [siteSettings.heroBanners]
  );

  const heroSlides = useMemo(
    () => buildFeaturedHeroSlides(stories, activeBanners),
    [stories, activeBanners]
  );

  const safeSlideIdx =
    heroSlides.length > 0 ? slideIndex % heroSlides.length : 0;
  const activeSlide = heroSlides[safeSlideIdx] ?? null;
  const currentBanner = activeSlide?.banner ?? null;
  const heroStory = activeSlide?.story ?? null;

  useEffect(() => {
    if (heroSlides.length <= 1) {
      return;
    }
    const timer = window.setInterval(() => {
      if (!document.hidden) setSlideIndex((prev) => getNextSlideIndex(prev, heroSlides.length, 1));
    }, 5000);
    return () => window.clearInterval(timer);
  }, [heroSlides.length]);

  useEffect(() => {
    if (history.length === 0) return;
    const knownIds = new Set<string>([
      ...stories.map((s) => s.id),
      ...Array.from(attemptedHistoryStoryIdsRef.current),
    ]);
    const missingIds = collectMissingReferenceIds(
      history.map((item) => item.storyId),
      knownIds,
      12
    );
    if (missingIds.length === 0) return;
    missingIds.forEach((id) => attemptedHistoryStoryIdsRef.current.add(id));
    let cancelled = false, completed = false;
    const release = () => {
      missingIds.forEach(id => attemptedHistoryStoryIdsRef.current.delete(id));
    };
    void fetchStoriesByIds(missingIds).then((fetched) => {
      completed = true;
      if (!cancelled && fetched.length > 0) {
        upsertStories(fetched);
      }
    }).catch(() => { if (!cancelled) release(); });
    return () => {
      if (!completed) release();
      cancelled = true;
    };
  }, [history, stories, upsertStories]);

  const continueListeningStories = useMemo(() => {
    const seen = new Set<string>();
    const list: Story[] = [];
    for (const item of history) {
      if (seen.has(item.storyId)) continue;
      const inProgress = progressByStoryId[item.storyId];
      if (!inProgress) continue;
      const story = storiesById.get(item.storyId);
      if (story) {
        seen.add(story.id);
        list.push(story);
      }
    }
    return list;
  }, [history, progressByStoryId, storiesById]);

  const orderedSections = useMemo(
    () =>
      [...siteSettings.homepageSections]
        .filter((s) => s.visible)
        .sort((a, b) => a.sortOrder - b.sortOrder),
    [siteSettings.homepageSections]
  );

  if (catalogLoading && stories.length === 0) {
    return <HomeSkeleton />;
  }

  const handlePlayHeroStory = async () => {
    if (!heroStory) return;
    const saved = progressByStoryId[heroStory.id];
    const storyEps = episodes
      .filter((e) => e.storyId === heroStory.id)
      .sort((a, b) => a.episodeNumber - b.episodeNumber);
    let targetEp =
      (saved && storyEps.find((e) => e.id === saved.episodeId)) ||
      (saved
        ? storyEps.find((e) => e.episodeNumber === saved.episodeNumber)
        : storyEps.find((e) => e.episodeNumber === 1)) ||
      null;

    if (!targetEp) {
      if (saved?.episodeId) {
        targetEp = await fetchEpisodeById(saved.episodeId);
      }
      if (!targetEp) {
        targetEp = await fetchEpisodeByNumber(heroStory.id, saved?.episodeNumber ?? 1);
      }
      if (targetEp) {
        upsertEpisodes([targetEp]);
      }
    }

    if (!targetEp) {
      navigate(`/story/${heroStory.id}`);
      return;
    }

    const access = canAccessEpisode(profile, targetEp, {
      story: heroStory,
      episodeUnlocks,
      dailyUnlocks,
      economySettings,
    });
    if (!access.allowed) {
      navigate(`/story/${heroStory.id}?unlock=${encodeURIComponent(targetEp.id)}`);
      return;
    }

    void playEpisode(heroStory, targetEp);
  };

  const heroGenre = heroStory ? categoriesById[heroStory.genreId] : undefined;
  const heroProgress = heroStory ? progressByStoryId[heroStory.id] : undefined;

  // Use custom banner title/subtitle only if Admin created a custom banner (not empty default placeholder with no storyId)
  const useCustomBannerCopy = Boolean(
    currentBanner &&
      (currentBanner.id !== 'banner-featured-default' || !heroStory)
  );
  const heroBadge =
    useCustomBannerCopy && currentBanner
      ? (lang === 'hi' ? currentBanner.badgeHi : currentBanner.badgeEn) || t('home.featuredLabel')
      : t('home.featuredLabel');
  const heroTitle =
    useCustomBannerCopy && currentBanner
      ? (lang === 'hi' ? currentBanner.titleHi || currentBanner.titleEn : currentBanner.titleEn)
      : heroStory
        ? lang === 'hi'
          ? heroStory.titleHi
          : heroStory.title
        : siteSettings.branding.appNameEn;
  const heroSubtitle =
    useCustomBannerCopy && currentBanner
      ? (lang === 'hi' ? currentBanner.subtitleHi || currentBanner.subtitleEn : currentBanner.subtitleEn)
      : heroStory
        ? lang === 'hi'
          ? heroStory.synopsisHi
          : heroStory.synopsis
        : '';
  const heroCtaLabel = heroProgress
    ? `${t('home.resumeListening')} ${heroProgress.episodeNumber}`
    : useCustomBannerCopy && currentBanner
      ? (lang === 'hi' ? currentBanner.ctaLabelHi : currentBanner.ctaLabelEn) || t('home.listenNow')
      : t('home.listenNow');

  const getSeeAllRoute = (source: string): string => {
    switch (source) {
      case 'auto_continue':
        return '/library';
      case 'auto_editors_pick':
        return '/search?sort=rating';
      case 'auto_recent':
        return '/search?sort=recent';
      default:
        return '/search?sort=popular';
    }
  };

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 py-6 sm:py-8 space-y-12 sm:space-y-14">
      {/* Live catalog error notice with Retry action */}
      {catalogError && (
        <div
          role="alert"
          data-testid="home-catalog-error"
          className="rounded-xl bg-[#141418] border border-red-400/40 px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs text-[#F5F3EE]"
        >
          <span>{catalogError}</span>
          <button
            type="button"
            onClick={() => void refreshCatalog()}
            className="min-h-[44px] px-4 rounded-xl bg-[#1C1C22] border border-white/15 text-[#F3C669] hover:border-[#E5A93C] font-semibold inline-flex items-center gap-1.5 whitespace-nowrap transition-colors"
          >
            <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
            {t('common.refresh')}
          </button>
        </div>
      )}

      {/* Dynamic Hero Banner / Featured Story Auto-Slider */}
      {activeSlide && (
        <section
          aria-label={t('home.featuredLabel')}
          aria-roledescription={heroSlides.length > 1 ? 'carousel' : undefined}
          data-testid="home-hero-banner"
          data-slide-count={heroSlides.length}
          data-active-slide-index={safeSlideIdx}
          className="relative rounded-2xl overflow-hidden border border-white/[0.08] bg-[var(--bg-surface,#141418)] min-h-[380px] sm:min-h-[450px] flex items-end"
        >
          <div key={activeSlide.id} className="absolute inset-0 transition-opacity duration-500">
            {currentBanner?.imageUrl ? (
              <img
                src={currentBanner.imageUrl}
                alt=""
                className="w-full h-full object-cover"
              />
            ) : heroStory ? (
              <StoryArtwork
                story={heroStory}
                aspect="landscape"
                useBackdrop
                className="w-full h-full aspect-auto"
              />
            ) : null}
            <div className="absolute inset-0 bg-gradient-to-t from-[#0B0B0E]/78 via-[#0B0B0E]/28 to-transparent sm:bg-gradient-to-r sm:from-[#0B0B0E]/66 sm:via-[#0B0B0E]/18 to-transparent" />
            <div className="absolute inset-x-0 bottom-0 h-36 bg-gradient-to-t from-[#0B0B0E]/55 to-transparent sm:from-[#0B0B0E]/35 pointer-events-none" />
          </div>

          <div className="relative z-10 w-full max-w-2xl p-6 sm:p-10 lg:p-12 space-y-4">
            <p className="text-xs font-medium text-[var(--accent-gold,#E5A93C)] tracking-wide drop-shadow-[0_1px_6px_rgba(0,0,0,0.95)]">
              {heroBadge}
              {heroGenre && (
                <>
                  {' · '}
                  {lang === 'hi' ? heroGenre.nameHi : heroGenre.nameEn}
                </>
              )}
            </p>

            <h1 className="font-display text-3xl sm:text-5xl font-semibold text-[#F5F3EE] leading-[1.1] text-balance drop-shadow-[0_2px_14px_rgba(0,0,0,0.9)]">
              {heroTitle}
            </h1>

            <p className="text-sm sm:text-base text-[#F5F2EB] leading-relaxed line-clamp-3 max-w-xl drop-shadow-[0_1px_10px_rgba(0,0,0,0.92)]">
              {heroSubtitle}
            </p>

            {heroStory && (
              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-[#F0ECE2]/92 tabular-nums drop-shadow-[0_1px_6px_rgba(0,0,0,0.95)]">
                <span className="text-[#FFFFFF] font-semibold">{heroStory.creatorName}</span>
                <span aria-hidden="true">·</span>
                <span>
                  {heroStory.language === 'hi'
                    ? t('common.hindi')
                    : heroStory.language === 'en'
                      ? t('common.english')
                      : t('common.bilingual')}
                </span>
                <span aria-hidden="true">·</span>
                <span>
                  {heroStory.episodeCount}{' '}
                  {lang === 'en' && heroStory.episodeCount === 1
                    ? 'Episode'
                    : t('common.episodes')}
                </span>
                <span aria-hidden="true">·</span>
                <span className="font-medium text-[#F5F3EE]">
                  <span className="text-[#F3C669]">★</span> {heroStory.rating.toFixed(1)}
                </span>
                <span aria-hidden="true">·</span>
                <span>
                  {formatPlayCount(heroStory.totalPlays)} {t('common.plays')}
                </span>
              </div>
            )}

            <div className="flex flex-wrap items-center gap-3 pt-2">
              {heroStory && (
                <>
                  <button
                    type="button"
                    onClick={() => void handlePlayHeroStory()}
                    className="min-h-[44px] px-6 py-2.5 rounded-xl bg-[var(--accent-gold,#E5A93C)] text-[#0B0B0E] text-sm font-semibold hover:bg-[var(--accent-gold-hover,#F3C669)] transition-colors inline-flex items-center gap-2 whitespace-nowrap"
                  >
                    <Play className="w-4 h-4 fill-current" aria-hidden="true" />
                    {heroCtaLabel}
                  </button>

                  <Link
                    to={`/story/${heroStory.id}`}
                    className="min-h-[44px] px-5 py-2.5 rounded-xl bg-[#141418]/85 border border-white/15 text-sm font-medium text-[#F5F3EE] hover:border-white/35 transition-colors inline-flex items-center gap-2 whitespace-nowrap"
                  >
                    {t('home.viewDetails')}
                    <ArrowRight className="w-4 h-4" aria-hidden="true" />
                  </Link>
                </>
              )}
            </div>
          </div>
        </section>
      )}

      {/* Clean Empty or Error State when Live Catalog has 0 Published Stories */}
      {!catalogLoading && stories.length === 0 && (
        <section
          data-testid="home-empty-catalog"
          className="rounded-2xl bg-[var(--bg-surface,#141418)] border border-white/[0.08] p-6 sm:p-10 text-center space-y-4"
        >
          {catalogError ? (
            <>
              <p className="text-xs uppercase tracking-[0.18em] text-red-300 font-medium">
                {lang === 'hi' ? 'कैटलॉग लोड नहीं हो सका' : 'Catalog Unavailable'}
              </p>
              <h2 className="font-display text-2xl sm:text-3xl font-semibold text-[#F5F3EE]">
                {lang === 'hi'
                  ? 'अभी कहानियाँ लोड करने में समस्या आ रही है'
                  : 'Could Not Load Stories Right Now'}
              </h2>
              <p className="text-sm text-[#A39E93] max-w-xl mx-auto leading-relaxed">
                {catalogError}
              </p>
              <div className="pt-2">
                <button
                  type="button"
                  onClick={() => void refreshCatalog()}
                  className="min-h-[44px] px-5 py-2.5 rounded-xl bg-[var(--accent-gold,#E5A93C)] text-[#0B0B0E] text-sm font-semibold hover:bg-[var(--accent-gold-hover,#F3C669)] transition-colors inline-flex items-center gap-2"
                >
                  <RefreshCw className="w-4 h-4" aria-hidden="true" />
                  {t('common.refresh')}
                </button>
              </div>
            </>
          ) : (
            <>
              <p className="text-xs uppercase tracking-[0.18em] text-[var(--accent-gold,#E5A93C)] font-medium">
                {lang === 'hi' ? 'लाइव कैटलॉग तैयार है' : 'Live Catalog Ready'}
              </p>
              <h2 className="font-display text-2xl sm:text-3xl font-semibold text-[#F5F3EE]">
                {lang === 'hi'
                  ? 'नई मूल कहानियाँ जल्द प्रकाशित हो रही हैं'
                  : 'Original Stories Launching Soon'}
              </h2>
              <p className="text-sm text-[#A39E93] max-w-xl mx-auto leading-relaxed">
                {lang === 'hi'
                  ? 'कैटलॉग अभी तैयार है। जैसे ही क्रिएटर्स अपनी कहानियाँ प्रकाशित करेंगे, वे यहाँ तुरंत दिखाई देंगी।'
                  : 'Stories published by creators will appear here immediately.'}
              </p>
            </>
          )}
          {(role === 'admin' || role === 'creator') && (
            <div className="flex flex-wrap items-center justify-center gap-3 pt-2">
              {role === 'admin' && (
                <Link
                  to="/admin"
                  className="min-h-[44px] px-5 py-2.5 rounded-xl bg-[var(--accent-gold,#E5A93C)] text-[#0B0B0E] text-sm font-semibold hover:bg-[var(--accent-gold-hover,#F3C669)] transition-colors inline-flex items-center gap-2"
                >
                  {t('profile.openAdmin')}
                  <ArrowRight className="w-4 h-4" aria-hidden="true" />
                </Link>
              )}
              <Link
                to="/studio"
                className="min-h-[44px] px-5 py-2.5 rounded-xl bg-[#1C1C22] border border-white/15 text-sm font-medium text-[#F5F3EE] hover:border-white/35 transition-colors inline-flex items-center gap-2"
              >
                {t('profile.openStudio')}
                <ArrowRight className="w-4 h-4" aria-hidden="true" />
              </Link>
            </div>
          )}
        </section>
      )}

      {/* Genres Row (no See all link; clicking opens Roll-Transition Story Preview Slider) */}
      <section className="space-y-4">
        <div className="flex items-end justify-between gap-4">
          <h2 className="font-display text-xl sm:text-2xl font-semibold tracking-tight text-[#F5F3EE]">
            {t('home.browseGenres')}
          </h2>
        </div>
        <GenreCardGrid
          categories={categories}
          stories={stories}
          genreCounts={genreCounts}
          lang={lang}
          onSelectGenre={setActiveGenreModal}
        />
      </section>

      {/* Dynamic Admin-Ordered Homepage Sections */}
      {orderedSections.map((section) => {
        const sectionTitle =
          lang === 'hi' ? section.titleHi || section.titleEn : section.titleEn;
        const sectionStories =
          section.source === 'auto_continue'
            ? continueListeningStories.slice(0, section.maxItems ?? 6)
            : resolveSectionStories(section, stories);

        if (sectionStories.length === 0) return null;

        return (
          <StoryCarousel
            key={section.id}
            title={sectionTitle}
            stories={sectionStories}
            categoriesById={categoriesById}
            progressByStoryId={progressByStoryId}
            seeAllTo={getSeeAllRoute(section.source)}
          />
        );
      })}

      {/* Editable Site Footer + Legal Links */}
      <footer
        data-testid="home-site-footer"
        className="border-t border-white/[0.08] pt-8 pb-4 space-y-6"
      >
        <div className="flex flex-col lg:flex-row lg:items-start lg:justify-between gap-6">
          <div className="space-y-2.5 max-w-xl">
            <h2 className="font-display text-lg font-semibold text-[#F5F3EE]">
              {lang === 'hi'
                ? siteSettings.branding.appNameHi || siteSettings.branding.appNameEn
                : siteSettings.branding.appNameEn}
            </h2>
            <p className="text-xs text-[#A39E93] leading-relaxed">
              {lang === 'hi'
                ? siteSettings.footer.aboutHi || siteSettings.footer.aboutEn
                : siteSettings.footer.aboutEn}
            </p>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2 pt-1 text-xs">
              <Link
                to="/legal/terms"
                data-testid="footer-legal-terms"
                className="text-[#D6D2C9] hover:text-[#F3C669] transition-colors"
              >
                {lang === 'hi'
                  ? siteSettings.legalPages.terms.titleHi
                  : siteSettings.legalPages.terms.titleEn}
              </Link>
              <Link
                to="/legal/privacy"
                data-testid="footer-legal-privacy"
                className="text-[#D6D2C9] hover:text-[#F3C669] transition-colors"
              >
                {lang === 'hi'
                  ? siteSettings.legalPages.privacy.titleHi
                  : siteSettings.legalPages.privacy.titleEn}
              </Link>
              <Link
                to="/legal/refund"
                data-testid="footer-legal-refund"
                className="text-[#D6D2C9] hover:text-[#F3C669] transition-colors"
              >
                {lang === 'hi'
                  ? siteSettings.legalPages.refund.titleHi
                  : siteSettings.legalPages.refund.titleEn}
              </Link>
              {siteSettings.branding.supportEmail && (
                <span className="text-[#9B968B]">
                  {siteSettings.branding.supportEmail}
                </span>
              )}
            </div>
            <p className="text-[11px] text-[#7E796F]">
              {lang === 'hi'
                ? siteSettings.footer.copyrightHi || siteSettings.footer.copyrightEn
                : siteSettings.footer.copyrightEn}
            </p>
          </div>
        </div>
      </footer>

      {/* Circular 3D Roll-Transition Genre Story Preview Slider */}
      {activeGenreModal && (
        <GenreRollSliderModal
          category={activeGenreModal}
          stories={stories}
          episodes={episodes}
          expectedStoryCount={genreCounts[activeGenreModal.id]}
          onStoriesLoaded={upsertStories}
          onClose={() => setActiveGenreModal(null)}
        />
      )}
    </div>
  );
};
