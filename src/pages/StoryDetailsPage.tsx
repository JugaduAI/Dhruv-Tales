import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import {
  ArrowLeft,
  Bookmark,
  Check,
  ChevronLeft,
  ChevronRight,
  Film,
  Heart,
  Loader2,
  MessageCircle,
  Pause,
  Play,
  RefreshCw,
  Sparkles,
  Star,
  UserCheck,
  UserPlus,
} from 'lucide-react';
import { EpisodeEngagementSheet } from '../components/EpisodeEngagementSheet';
import { EpisodeUnlockModal } from '../components/EpisodeUnlockModal';
import { FreeDemoReelsSection } from '../components/FreeDemoReelsSection';
import {
  LIKE_3D_DURATION_MS,
  LikeHeart3DBurst,
  preloadLike3DLayers,
} from '../components/LikeHeart3DBurst';
import { StoryArtwork } from '../components/StoryArtwork';
import { StoryConstellation } from '../components/StoryConstellation';
import { StoryStarRating } from '../components/StoryStarRating';
import { useAudioPlayer } from '../hooks/useAudioPlayer';
import { useAppData } from '../hooks/useAuthAndActivity';
import { useLanguage } from '../hooks/useLanguage';
import {
  canAccessEpisode,
  formatDuration,
  formatPlayCount,
  getRemainingDailyUnlocks,
  resolveEffectiveEpisodePrice,
} from '../services/access/episodeAccess';
import {
  cacheCreatorFollowerCount,
  fetchStorySocialSnapshot,
  submitStoryStarRating,
  subscribeStorySocialRealtime,
} from '../services/engagement/socialMetricsService';
import { getEpisodeFormats } from '../services/interactive/storyGraph';
import { prefetchMediaPlaybackUrl, selectPrimaryPlaybackRef } from '../services/media';
import {
  formatEpisodeDurationOrUnknown,
  resolveDisplayEpisodeDurationSec,
} from '../services/media/durationHelper';
import {
  computeEpisodePageForNumber,
  DEFAULT_EPISODES_PAGE_SIZE,
  mergeUniqueEpisodes,
  resolveAuthoritativeEpisodeCount,
} from '../services/player/episodeWindow';
import {
  fetchEpisodeById,
  fetchEpisodeByNumber,
  fetchEpisodesPage,
  fetchStoryById,
} from '../services/supabase/catalogService';
import {
  isEpisodeMediaUnavailable,
  MEDIA_UNAVAILABLE_SHORT,
} from '../utils/mediaAvailability';
import {
  applyOptimisticStarRating,
  formatFollowerCount,
  type StoryRatingSummary,
} from '../utils/socialMetrics';
import type { Episode } from '../types';

export const StoryDetailsPage: React.FC = () => {
  const { storyId } = useParams<{ storyId: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const { lang, t } = useLanguage();
  const {
    authUser,
    profile,
    preferredFormat,
    categories,
    creators,
    stories,
    episodes,
    catalogLoading,
    history,
    dailyUnlocks,
    userChoices,
    wallet,
    walletLoading,
    episodeUnlocks,
    economySettings,
    toggleBookmark,
    isBookmarked,
    claimDailyUnlock,
    unlockEpisodeWithCoins,
    upsertStories,
    upsertEpisodes,
  } = useAppData();
  const {
    currentEpisode,
    isPlaying,
    playEpisode,
    replayFromChoice,
    togglePlayPause,
  } = useAudioPlayer();

  const [feedbackMsg, setFeedbackMsg] = useState<{ type: 'info' | 'warn'; text: string } | null>(
    null
  );
  const [unlockModalEpisode, setUnlockModalEpisode] = useState<Episode | null>(null);
  const [engagementEpisode, setEngagementEpisode] = useState<Episode | null>(null);

  const [storyLookupLoading, setStoryLookupLoading] = useState(false);
  const attemptedStoryLookupRef = useRef<Set<string>>(new Set());

  const [episodePage, setEpisodePage] = useState(1);
  const [pagedEpisodes, setPagedEpisodes] = useState<Episode[]>([]);
  const [episodesTotalCount, setEpisodesTotalCount] = useState(0);
  const [episodesCountLoaded, setEpisodesCountLoaded] = useState(false);
  const [episodesHasMore, setEpisodesHasMore] = useState(false);
  const [episodesLoading, setEpisodesLoading] = useState(false);
  const [episodesError, setEpisodesError] = useState<string | null>(null);
  const [episodesRetryTick, setEpisodesRetryTick] = useState(0);
  const episodesForceRefreshRef = useRef(false);
  const [resumedTargetEp, setResumedTargetEp] = useState<Episode | null>(null);

  const story = useMemo(() => stories.find((s) => s.id === storyId) ?? null, [stories, storyId]);

  // Fetch story on demand if navigated directly to a story outside bounded homepage sections
  useEffect(() => {
    if (!storyId || story) {
      setStoryLookupLoading(false);
      return;
    }
    if (attemptedStoryLookupRef.current.has(storyId)) return;
    attemptedStoryLookupRef.current.add(storyId);
    let cancelled = false;
    setStoryLookupLoading(true);
    void fetchStoryById(storyId)
      .then((fetched) => {
        if (!cancelled && fetched) {
          upsertStories([fetched]);
        }
      })
      .finally(() => {
        if (!cancelled) setStoryLookupLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [story, storyId, upsertStories]);

  // Reset pagination window when switching stories
  useEffect(() => {
    setEpisodePage(1);
    setPagedEpisodes([]);
    setEpisodesTotalCount(0);
    setEpisodesCountLoaded(false);
    setEpisodesHasMore(false);
    setEpisodesError(null);
    setResumedTargetEp(null);
    episodesForceRefreshRef.current = false;
  }, [storyId]);

  // Load 25 episodes per page from Supabase on demand
  useEffect(() => {
    if (!story) return;
    let cancelled = false;
    const forceRefresh = episodesForceRefreshRef.current;
    episodesForceRefreshRef.current = false;
    setEpisodesLoading(true);
    setEpisodesError(null);

    void fetchEpisodesPage({
      storyId: story.id,
      page: episodePage,
      pageSize: DEFAULT_EPISODES_PAGE_SIZE,
      forceRefresh,
    })
      .then((res) => {
        if (cancelled) return;
        if (res.error) {
          setEpisodesError(res.error);
          return;
        }
        setPagedEpisodes(res.episodes);
        setEpisodesTotalCount(res.totalCount);
        setEpisodesCountLoaded(true);
        setEpisodesHasMore(res.hasMore);
        if (res.episodes.length > 0) {
          upsertEpisodes(res.episodes);
        }
      })
      .catch((err) => {
        if (cancelled) return;
        setEpisodesError(
          err instanceof Error
            ? err.message
            : lang === 'hi'
              ? 'एपिसोड लोड नहीं हो सके।'
              : 'Could not load episodes.'
        );
      })
      .finally(() => {
        if (!cancelled) setEpisodesLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [episodePage, episodesRetryTick, lang, story?.id, upsertEpisodes]);

  const cachedStoryEpisodes = useMemo(() => {
    if (!story) return [];
    return episodes
      .filter((e) => e.storyId === story.id)
      .sort((a, b) => a.episodeNumber - b.episodeNumber);
  }, [episodes, story]);

  const mergedStoryEpisodes = useMemo(() => {
    if (!story) return [];
    let merged = mergeUniqueEpisodes(cachedStoryEpisodes, pagedEpisodes);
    if (resumedTargetEp && resumedTargetEp.storyId === story.id) {
      merged = mergeUniqueEpisodes(merged, [resumedTargetEp]);
    }
    return merged;
  }, [cachedStoryEpisodes, pagedEpisodes, resumedTargetEp, story]);

  const storyEpisodes = pagedEpisodes;

  const category = useMemo(
    () => (story ? categories.find((c) => c.id === story.genreId) : undefined),
    [categories, story]
  );

  const creator = useMemo(
    () => (story ? creators.find((c) => c.id === story.creatorId) : undefined),
    [creators, story]
  );

  const latestStoryProgress = useMemo(() => {
    if (!story) return null;
    return history.find((h) => h.storyId === story.id) ?? null;
  }, [history, story]);

  const remainingDaily = useMemo(
    () => getRemainingDailyUnlocks(dailyUnlocks, economySettings),
    [dailyUnlocks, economySettings]
  );

  // Live 1–5 star rating & creator follower count (synced in real time)
  const [liveRating, setLiveRating] = useState<StoryRatingSummary>({
    average: 0,
    count: 0,
    userStars: null,
  });
  const [liveFollowersCount, setLiveFollowersCount] = useState<number>(
    creator?.followersCount ?? 0
  );
  const [ratingBusy, setRatingBusy] = useState(false);
  const [likeBurstKey, setLikeBurstKey] = useState<number | null>(null);

  useEffect(() => {
    preloadLike3DLayers();
  }, []);

  useEffect(() => {
    if (!likeBurstKey) return;
    const timer = window.setTimeout(() => setLikeBurstKey(null), LIKE_3D_DURATION_MS + 60);
    return () => window.clearTimeout(timer);
  }, [likeBurstKey]);

  useEffect(() => {
    if (!story) return;
    let active = true;
    const baseFollowers = creator?.followersCount ?? 0;
    setLiveFollowersCount(baseFollowers);

    const refreshSocial = () => {
      void fetchStorySocialSnapshot(
        story.id,
        story.creatorId,
        profile?.uid ?? null,
        baseFollowers
      ).then((snap) => {
        if (!active) return;
        setLiveRating(snap.rating);
        setLiveFollowersCount(snap.followersCount);
      });
    };

    refreshSocial();
    const unsub = subscribeStorySocialRealtime(story.id, story.creatorId, refreshSocial);
    return () => {
      active = false;
      unsub();
    };
  }, [story?.id, story?.creatorId, creator?.followersCount, profile?.uid]);

  const handleRateStory = async (stars: number | null) => {
    if (!story) return;
    if (!profile?.uid) {
      setFeedbackMsg({
        type: 'warn',
        text:
          lang === 'hi'
            ? 'रेटिंग देने के लिए कृपया पहले साइन इन करें।'
            : 'Please sign in to rate this story.',
      });
      return;
    }
    const prev = liveRating;
    setLiveRating(applyOptimisticStarRating(prev, stars));
    setRatingBusy(true);
    const res = await submitStoryStarRating(story.id, profile.uid, stars);
    setRatingBusy(false);
    if (res.error) {
      setLiveRating(prev);
      setFeedbackMsg({ type: 'warn', text: res.error });
    } else if (stars !== null) {
      setFeedbackMsg({
        type: 'info',
        text:
          lang === 'hi'
            ? `आपकी ${stars}/5 स्टार रेटिंग सेव हो गई।`
            : `Your ${stars}/5 star rating has been saved.`,
      });
    }
  };

  const isOwnChannel = Boolean(
    story &&
      profile?.uid &&
      ((creator?.ownerUid && creator.ownerUid === profile.uid) ||
        (story.creatorOwnerUid && story.creatorOwnerUid === profile.uid))
  );

  const handleToggleCreatorFollow = async () => {
    if (!story) return;
    if (isOwnChannel) {
      setFeedbackMsg({
        type: 'info',
        text:
          lang === 'hi'
            ? 'आप अपने खुद के चैनल को फ़ॉलो नहीं कर सकते।'
            : 'You cannot follow your own channel.',
      });
      return;
    }
    if (!profile?.uid) {
      setFeedbackMsg({
        type: 'warn',
        text:
          lang === 'hi'
            ? 'फ़ॉलो करने के लिए कृपया पहले साइन इन करें।'
            : 'Please sign in to follow this creator.',
      });
      return;
    }
    const wasFollowing = isBookmarked('creator_follow', story.creatorId);
    const optimisticNext = Math.max(0, liveFollowersCount + (wasFollowing ? -1 : 1));
    setLiveFollowersCount(optimisticNext);
    cacheCreatorFollowerCount(story.creatorId, optimisticNext);
    const nextActive = await toggleBookmark('creator_follow', story.creatorId);
    if (nextActive === wasFollowing) {
      setLiveFollowersCount(liveFollowersCount);
      cacheCreatorFollowerCount(story.creatorId, liveFollowersCount);
    }
  };

  // Direct Episode resume (e.g., Ep 85) WITHOUT downloading Episodes 1–84
  useEffect(() => {
    if (!story) return;
    const savedId = latestStoryProgress?.episodeId;
    const savedNum = latestStoryProgress?.episodeNumber;
    const inMemory =
      (savedId && mergedStoryEpisodes.find((e) => e.id === savedId)) ||
      (savedNum && mergedStoryEpisodes.find((e) => e.episodeNumber === savedNum)) ||
      (!latestStoryProgress && mergedStoryEpisodes.find((e) => e.episodeNumber === 1)) ||
      null;
    if (inMemory) {
      if (latestStoryProgress && (!resumedTargetEp || resumedTargetEp.id !== inMemory.id)) {
        setResumedTargetEp(inMemory);
      }
      return;
    }

    // Avoid a redundant Episode 1 query while page 1 is already responsible for loading it
    if (!latestStoryProgress && episodePage === 1 && (episodesLoading || (!episodesError && pagedEpisodes.length === 0))) {
      return;
    }

    let cancelled = false;
    const loadSingleTarget = async () => {
      let fetched: Episode | null = null;
      if (savedId) {
        fetched = await fetchEpisodeById(savedId);
      }
      if (!fetched && typeof savedNum === 'number' && savedNum > 0) {
        fetched = await fetchEpisodeByNumber(story.id, savedNum);
      }
      if (!fetched && !latestStoryProgress && episodePage !== 1) {
        fetched = await fetchEpisodeByNumber(story.id, 1);
      }
      if (!cancelled && fetched) {
        setResumedTargetEp(fetched);
        upsertEpisodes([fetched]);
      }
    };

    void loadSingleTarget();
    return () => {
      cancelled = true;
    };
  }, [
    episodePage,
    episodesError,
    episodesLoading,
    latestStoryProgress?.episodeId,
    latestStoryProgress?.episodeNumber,
    mergedStoryEpisodes,
    pagedEpisodes.length,
    resumedTargetEp,
    story?.id,
    upsertEpisodes,
  ]);

  const primaryTargetEp = useMemo(() => {
    if (!story) return null;
    if (latestStoryProgress) {
      return (
        mergedStoryEpisodes.find((e) => e.id === latestStoryProgress.episodeId) ||
        mergedStoryEpisodes.find((e) => e.episodeNumber === latestStoryProgress.episodeNumber) ||
        resumedTargetEp ||
        null
      );
    }
    return (
      mergedStoryEpisodes.find((e) => e.episodeNumber === 1) ||
      pagedEpisodes[0] ||
      resumedTargetEp ||
      null
    );
  }, [latestStoryProgress, mergedStoryEpisodes, pagedEpisodes, resumedTargetEp, story]);

  // Prefetch signed playback URL ONLY for the single preferred format of the primary target episode
  useEffect(() => {
    if (!story || !primaryTargetEp) return;
    if (isEpisodeMediaUnavailable(primaryTargetEp)) return;
    const access = canAccessEpisode(profile, primaryTargetEp, {
      story,
      episodeUnlocks,
      dailyUnlocks,
      economySettings,
    });
    if (!access.allowed) return;
    const formats = getEpisodeFormats(primaryTargetEp);
    const primaryRef = selectPrimaryPlaybackRef(formats, preferredFormat, primaryTargetEp.mediaRef);
    if (!primaryRef) return;
    const controller = new AbortController();
    void prefetchMediaPlaybackUrl(primaryRef, profile, primaryTargetEp, {
      signal: controller.signal,
    });
    return () => {
      controller.abort();
    };
  }, [story, primaryTargetEp, profile, preferredFormat, episodeUnlocks, dailyUnlocks, economySettings]);

  // Auto-open the Star Unlock modal (or play if already unlocked) when routed via ?unlock=<episodeId>
  const requestedUnlockEpId = searchParams.get('unlock');
  useEffect(() => {
    if (!requestedUnlockEpId || !story) return;
    if (authUser && walletLoading) return;
    let cancelled = false;

    const handleDeepLinkUnlock = async () => {
      let target = mergedStoryEpisodes.find((e) => e.id === requestedUnlockEpId) ?? null;
      if (!target) {
        target = await fetchEpisodeById(requestedUnlockEpId);
        if (cancelled) return;
        if (target) {
          upsertEpisodes([target]);
        }
      }

      const nextParams = new URLSearchParams(searchParams);
      nextParams.delete('unlock');
      setSearchParams(nextParams, { replace: true });
      if (!target) return;

      const access = canAccessEpisode(profile, target, {
        story,
        episodeUnlocks,
        dailyUnlocks,
        economySettings,
      });
      if (access.allowed) {
        void playEpisode(story, target);
      } else {
        setUnlockModalEpisode(target);
      }
    };

    void handleDeepLinkUnlock();
    return () => {
      cancelled = true;
    };
  }, [
    requestedUnlockEpId,
    story,
    mergedStoryEpisodes,
    authUser,
    walletLoading,
    profile,
    episodeUnlocks,
    dailyUnlocks,
    economySettings,
    playEpisode,
    searchParams,
    setSearchParams,
    upsertEpisodes,
  ]);

  // If the unlock modal is open and hydrated unlocks confirm the episode is already owned, play immediately
  useEffect(() => {
    if (!unlockModalEpisode || !story) return;
    const access = canAccessEpisode(profile, unlockModalEpisode, {
      story,
      episodeUnlocks,
      dailyUnlocks,
      economySettings,
    });
    if (access.allowed) {
      const target = unlockModalEpisode;
      setUnlockModalEpisode(null);
      void playEpisode(story, target);
    }
  }, [unlockModalEpisode, story, profile, episodeUnlocks, dailyUnlocks, economySettings, playEpisode]);

  if ((catalogLoading || storyLookupLoading) && !story) {
    return (
      <div className="max-w-6xl mx-auto px-4 sm:px-6 py-10 space-y-8 animate-pulse">
        <div className="h-5 w-20 rounded bg-[#1C1C22]" />
        <div className="grid grid-cols-1 md:grid-cols-[260px_1fr] gap-8">
          <div className="aspect-[3/4] rounded-2xl bg-[#141418]" />
          <div className="space-y-4">
            <div className="h-4 w-48 rounded bg-[#1C1C22]" />
            <div className="h-10 w-3/4 rounded bg-[#141418]" />
            <div className="h-24 w-full rounded bg-[#141418]" />
          </div>
        </div>
      </div>
    );
  }

  if (!story) {
    return (
      <div className="max-w-3xl mx-auto px-4 sm:px-6 py-16 text-center space-y-4">
        <h1 className="font-display text-3xl font-semibold text-[#F5F3EE]">
          {t('story.notFoundTitle')}
        </h1>
        <p className="text-sm text-[#A39E93]">{t('story.notFoundBody')}</p>
        <Link
          to="/"
          className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-[#E5A93C] text-[#0B0B0E] text-sm font-semibold"
        >
          <ArrowLeft className="w-4 h-4" />
          {t('common.back')}
        </Link>
      </div>
    );
  }

  const bookmarked = isBookmarked('story_bookmark', story.id);
  const favorited = isBookmarked('story_favorite', story.id);
  const followingCreator = isBookmarked('creator_follow', story.creatorId);

  const title = lang === 'hi' ? story.titleHi : story.title;
  const synopsis = lang === 'hi' ? story.synopsisHi : story.synopsis;
  const genreLabel = category ? (lang === 'hi' ? category.nameHi : category.nameEn) : story.genreId;
  const langLabel =
    story.language === 'hi'
      ? t('common.hindi')
      : story.language === 'en'
        ? t('common.english')
        : t('common.bilingual');

  const handleEpisodeClick = async (ep: Episode) => {
    setFeedbackMsg(null);
    if (isEpisodeMediaUnavailable(ep)) {
      setFeedbackMsg({
        type: 'info',
        text:
          lang === 'hi'
            ? 'मीडिया उपलब्ध नहीं है। क्रिएटर स्टूडियो से इस एपिसोड की नई फ़ाइल अपलोड की जाएगी।'
            : 'Media unavailable for this episode. Your unlocks and progress are preserved.',
      });
      return;
    }
    if (currentEpisode?.id === ep.id) {
      await togglePlayPause();
      return;
    }

    const access = canAccessEpisode(profile, ep, {
      story,
      episodeUnlocks,
      dailyUnlocks,
      economySettings,
    });
    if (access.allowed) {
      const priorEntry = history.find((h) => h.episodeId === ep.id);
      await playEpisode(story, ep, priorEntry?.completed ? 0 : undefined);
      return;
    }

    if (authUser && walletLoading) {
      return;
    }

    // Paid locked episode — open transparent Coin Unlock dialog
    setUnlockModalEpisode(ep);
  };

  const primaryTargetUnavailable = primaryTargetEp
    ? isEpisodeMediaUnavailable(primaryTargetEp)
    : false;

  const totalEpisodeCount = resolveAuthoritativeEpisodeCount({
    storyEpisodeCount: story.episodeCount,
    serverTotalCount: episodesTotalCount,
    serverCountLoaded: episodesCountLoaded,
    loadedPageLength: pagedEpisodes.length,
  });
  const totalEpisodePages = Math.max(1, Math.ceil(Math.max(totalEpisodeCount, 1) / DEFAULT_EPISODES_PAGE_SIZE));
  const resumePageNumber = latestStoryProgress
    ? computeEpisodePageForNumber(latestStoryProgress.episodeNumber, DEFAULT_EPISODES_PAGE_SIZE)
    : null;

  const handlePrimaryPlay = () => {
    if (primaryTargetEp && !primaryTargetUnavailable) {
      void handleEpisodeClick(primaryTargetEp);
    }
  };

  return (
    <div className="max-w-6xl mx-auto px-4 sm:px-6 py-6 sm:py-10 space-y-10">
      {/* Back navigation */}
      <Link
        to="/"
        className="min-h-[44px] inline-flex items-center gap-2 text-xs font-medium text-[#A39E93] hover:text-[#F5F3EE] transition-colors"
      >
        <ArrowLeft className="w-4 h-4" aria-hidden="true" />
        {t('common.back')}
      </Link>

      {/* Story Header Split */}
      <section className="grid grid-cols-1 md:grid-cols-[260px_1fr] lg:grid-cols-[300px_1fr] gap-8 items-start">
        <div className="w-56 sm:w-64 md:w-full mx-auto md:mx-0 rounded-2xl overflow-hidden border border-white/10 shadow-2xl shadow-black/50">
          <StoryArtwork story={story} aspect="poster" />
        </div>

        <div className="space-y-5">
          {/* Quiet editorial metadata */}
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-[#E5A93C] tabular-nums">
            <span>{genreLabel}</span>
            <span aria-hidden="true" className="text-[#9B968B]">·</span>
            <span className="text-[#A39E93]">{langLabel}</span>
            <span aria-hidden="true" className="text-[#9B968B]">·</span>
            <span className="text-[#A39E93]">
              {totalEpisodeCount}{' '}
              {lang === 'hi'
                ? t('common.episodes')
                : totalEpisodeCount === 1
                  ? 'Episode'
                  : 'Episodes'}
            </span>
            <span aria-hidden="true" className="text-[#9B968B]">·</span>
            <span className="text-[#A39E93]">
              {liveRating.count > 0 ? (
                <>★ {liveRating.average.toFixed(1)} ({liveRating.count})</>
              ) : (
                <span>{lang === 'hi' ? 'नया' : 'New'}</span>
              )}
              {story.totalPlays > 0 ? ` · ${formatPlayCount(story.totalPlays)} ${t('common.plays')}` : ''}
            </span>
          </div>

          <h1 className="font-display text-3xl sm:text-4xl lg:text-5xl font-semibold text-[#F5F3EE] leading-[1.12] text-balance">
            {title}
          </h1>

          {/* Creator Row with Live Follow toggle */}
          <div className="flex flex-wrap items-center justify-between gap-4 py-3 border-y border-white/[0.08]">
            <div>
              <p className="text-sm font-semibold text-[#F5F3EE]">{story.creatorName}</p>
              <p className="text-xs text-[#9B968B] tabular-nums" data-testid="creator-live-followers">
                {creator?.handle ?? '@dhruvtales'} · {formatFollowerCount(liveFollowersCount, lang === 'hi' ? 'hi' : 'en')}
              </p>
            </div>
            {isOwnChannel ? (
              <span
                data-testid="creator-own-channel-label"
                className="min-h-[40px] px-4 rounded-xl text-xs font-medium inline-flex items-center border border-white/10 bg-[#141418] text-[#A39E93] whitespace-nowrap"
              >
                {lang === 'hi' ? 'आपका चैनल' : 'Your Channel'}
              </span>
            ) : (
              <button
                type="button"
                onClick={() => void handleToggleCreatorFollow()}
                aria-pressed={followingCreator}
                data-testid="creator-follow-btn"
                className={`min-h-[44px] px-4 rounded-xl text-xs font-semibold inline-flex items-center gap-2 transition-colors whitespace-nowrap ${
                  followingCreator
                    ? 'bg-[#25252E] text-[#F5F3EE] border border-[#E5A93C]/40'
                    : 'bg-[#141418] text-[#F5F3EE] border border-white/15 hover:border-[#E5A93C]/50'
                }`}
              >
                {followingCreator ? (
                  <UserCheck className="w-4 h-4 text-[#E5A93C]" aria-hidden="true" />
                ) : (
                  <UserPlus className="w-4 h-4" aria-hidden="true" />
                )}
                {followingCreator ? t('story.followingCreator') : t('story.followCreator')}
              </button>
            )}
          </div>

          {/* Primary Actions */}
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={handlePrimaryPlay}
              disabled={!primaryTargetEp || primaryTargetUnavailable}
              className={
                !primaryTargetEp || primaryTargetUnavailable
                  ? 'min-h-[46px] px-6 rounded-xl bg-[#1C1C22] border border-[#E5A93C]/25 text-[#E5A93C]/80 text-sm font-medium cursor-not-allowed inline-flex items-center gap-2 whitespace-nowrap'
                  : 'min-h-[46px] px-6 rounded-xl bg-[#E5A93C] text-[#0B0B0E] text-sm font-semibold hover:bg-[#F3C669] transition-colors inline-flex items-center gap-2 whitespace-nowrap'
              }
            >
              {primaryTargetUnavailable ? (
                MEDIA_UNAVAILABLE_SHORT
              ) : (
                <>
                  <Play className="w-4 h-4 fill-current" aria-hidden="true" />
                  {latestStoryProgress
                    ? latestStoryProgress.completed
                      ? `${lang === 'hi' ? 'पुनः चलाएँ Ep.' : 'Replay Ep.'} ${latestStoryProgress.episodeNumber}`
                      : `${t('story.resumeEpisode')} ${latestStoryProgress.episodeNumber}`
                    : t('story.playFirst')}
                </>
              )}
            </button>

            <button
              type="button"
              onClick={() => void toggleBookmark('story_bookmark', story.id)}
              aria-pressed={bookmarked}
              className={`min-h-[46px] px-4 rounded-xl text-xs font-medium inline-flex items-center gap-2 border transition-colors whitespace-nowrap ${
                bookmarked
                  ? 'bg-[#E5A93C]/15 border-[#E5A93C]/50 text-[#F3C669]'
                  : 'bg-[#141418] border-white/15 text-[#F5F3EE] hover:border-white/30'
              }`}
            >
              <Bookmark
                className={`w-4 h-4 ${bookmarked ? 'fill-current' : ''}`}
                aria-hidden="true"
              />
              {bookmarked ? t('story.bookmarked') : t('story.bookmark')}
            </button>

            <button
              type="button"
              data-testid="story-favorite-btn"
              onClick={() => {
                if (!favorited) setLikeBurstKey(Date.now());
                void toggleBookmark('story_favorite', story.id);
              }}
              aria-pressed={favorited}
              className={`relative overflow-visible min-h-[46px] px-4 rounded-xl text-xs font-medium inline-flex items-center gap-2 border transition-colors whitespace-nowrap ${
                favorited
                  ? 'bg-rose-500/15 border-rose-400/40 text-rose-300'
                  : 'bg-[#141418] border-white/15 text-[#F5F3EE] hover:border-white/30'
              }`}
            >
              {likeBurstKey && (
                <LikeHeart3DBurst burstKey={likeBurstKey} size={170} centered />
              )}
              <Heart
                className={`w-4 h-4 ${favorited ? 'fill-current' : ''} ${likeBurstKey ? 'dt-like-btn-pop' : ''}`}
                aria-hidden="true"
              />
              {favorited ? t('story.favorited') : t('story.favorite')}
            </button>
          </div>

          {/* Live 1–5 Star Rating */}
          <StoryStarRating
            rating={liveRating}
            lang={lang === 'hi' ? 'hi' : 'en'}
            disabled={ratingBusy}
            onRate={(stars) => void handleRateStory(stars)}
          />

          {/* Synopsis */}
          <div className="space-y-2 pt-2">
            <h2 className="text-xs font-semibold text-[#A39E93]">{t('story.synopsisHeading')}</h2>
            <p className="text-sm sm:text-base text-[#D6D2C9] leading-relaxed max-w-2xl">
              {synopsis}
            </p>
            <p className="text-xs text-[#9B968B] pt-1">
              {story.format === 'hybrid' ? t('common.hybridFormat') : t('common.audioOnly')}
              {story.isInteractive ? ` · ${t('common.interactiveReady')}` : ''}
            </p>
          </div>
        </div>
      </section>

      {/* Interactive Story Constellation Map with Glowing Light Trail */}
      {story.isInteractive && (
        <StoryConstellation
          story={story}
          episodes={mergedStoryEpisodes}
          userChoices={userChoices}
          activeEpisodeId={currentEpisode?.id}
          onPlayEpisode={(ep) => void playEpisode(story, ep)}
          onReplayFromChoice={(ep) => void replayFromChoice(story, ep)}
        />
      )}

      {/* Feedback Notice */}
      {feedbackMsg && (
        <div
          role="status"
          className={`rounded-xl px-4 py-3 text-xs flex flex-wrap items-center justify-between gap-3 border ${
            feedbackMsg.type === 'info'
              ? 'bg-[#E5A93C]/10 border-[#E5A93C]/35 text-[#F3C669]'
              : 'bg-[#1C1C22] border-white/15 text-[#F5F3EE]'
          }`}
        >
          <span>{feedbackMsg.text}</span>
          {feedbackMsg.type === 'warn' && (
            <Link
              to="/wallet"
              className="font-semibold text-[#E5A93C] hover:underline whitespace-nowrap"
            >
              {t('wallet.openWalletCta')} →
            </Link>
          )}
        </div>
      )}

      {/* Free Demo & Intro Reels uploaded by creator for this story or its episodes */}
      <FreeDemoReelsSection
        stories={[story]}
        episodes={mergedStoryEpisodes}
        storyId={story.id}
      />

      {/* Episode List (25 per page, server-side pagination) */}
      <section className="space-y-4">
        <div className="flex flex-wrap items-end justify-between gap-4 border-b border-white/[0.08] pb-3">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-3">
              <h2 className="font-display text-2xl font-semibold text-[#F5F3EE]">
                {t('story.episodesHeading')} ({totalEpisodeCount})
              </h2>
              {resumePageNumber !== null && resumePageNumber !== episodePage && latestStoryProgress && (
                <button
                  type="button"
                  data-testid="jump-to-resume-page-btn"
                  onClick={() => setEpisodePage(resumePageNumber)}
                  className="min-h-[34px] px-3 rounded-lg bg-[#E5A93C]/12 border border-[#E5A93C]/35 text-[#F3C669] hover:bg-[#E5A93C]/20 text-xs font-medium transition-colors tabular-nums"
                >
                  {lang === 'hi'
                    ? `एपिसोड ${latestStoryProgress.episodeNumber} पर जाएँ`
                    : `Jump to Ep ${latestStoryProgress.episodeNumber}`}
                </button>
              )}
            </div>
            {typeof story.priceOverrideCoins === 'number' && (
              <p className="text-xs text-[#E5A93C]">
                {t('story.storyPriceOverrideBanner', {
                  price: String(story.priceOverrideCoins),
                })}
              </p>
            )}
          </div>
          {economySettings.dailyFreeEnabled && economySettings.dailyFreeLimit > 0 && (
            <p className="text-xs text-[#A39E93] tabular-nums">
              {t('story.dailyUnlockQuota')}:{' '}
              <strong className="text-[#E5A93C]">
                {remainingDaily}/{economySettings.dailyFreeLimit}
              </strong>{' '}
              {t('story.dailyUnlockRemaining')}
            </p>
          )}
        </div>

        <div
          data-testid="story-episodes-list"
          data-episode-page={episodePage}
          data-episode-total={totalEpisodeCount}
          className="divide-y divide-white/[0.06] rounded-2xl bg-[#141418] border border-white/[0.08] overflow-hidden"
        >
          {episodesLoading && storyEpisodes.length === 0 ? (
            <div className="p-8 flex items-center justify-center gap-2 text-xs text-[#A39E93]">
              <Loader2 className="w-4 h-4 animate-spin text-[#E5A93C]" aria-hidden="true" />
              <span>{lang === 'hi' ? 'एपिसोड लोड हो रहे हैं…' : 'Loading episodes…'}</span>
            </div>
          ) : episodesError ? (
            <div className="p-8 text-center space-y-3">
              <p className="text-xs text-red-300">{episodesError}</p>
              <button
                type="button"
                onClick={() => {
                  episodesForceRefreshRef.current = true;
                  setEpisodesRetryTick((v) => v + 1);
                }}
                className="min-h-[40px] px-4 rounded-xl bg-[#1C1C22] border border-white/15 text-[#F3C669] hover:border-[#E5A93C] text-xs font-semibold inline-flex items-center gap-1.5"
              >
                <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                {t('common.refresh')}
              </button>
            </div>
          ) : storyEpisodes.length === 0 ? (
            <div className="p-8 text-center text-xs text-[#A39E93]">
              {lang === 'hi'
                ? 'इस पृष्ठ पर कोई एपिसोड उपलब्ध नहीं है।'
                : 'No episodes available on this page.'}
            </div>
          ) : storyEpisodes.map((ep) => {
            const effectivePrice = resolveEffectiveEpisodePrice(ep, story);
            const access = canAccessEpisode(profile, ep, {
              story,
              episodeUnlocks,
              dailyUnlocks,
              economySettings,
            });
            const epProgress = history.find((h) => h.episodeId === ep.id);
            const epFormats = getEpisodeFormats(ep);
            const pct =
              epProgress && epProgress.durationSec > 0
                ? Math.min(100, Math.round((epProgress.positionSec / epProgress.durationSec) * 100))
                : 0;
            const isActive = currentEpisode?.id === ep.id;
            const epUnavailable = isEpisodeMediaUnavailable(ep);
            const epTitle = lang === 'hi' ? ep.titleHi : ep.title;
            const epDesc = lang === 'hi' ? ep.descriptionHi : ep.description;

            return (
              <div
                key={ep.id}
                className={`p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4 transition-colors ${
                  isActive ? 'bg-[#1C1C22]' : 'hover:bg-white/[0.02]'
                }`}
              >
                <div className="flex items-start gap-4 min-w-0 flex-1">
                  <span className="font-mono-tabular text-xs text-[#9B968B] pt-1 w-6 shrink-0">
                    {String(ep.episodeNumber).padStart(2, '0')}
                  </span>

                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-sm sm:text-base font-semibold text-[#F5F3EE]">
                        {epTitle}
                      </h3>
                    </div>
                    {epDesc && (
                      <p className="text-xs text-[#A39E93] leading-relaxed line-clamp-2">
                        {epDesc}
                      </p>
                    )}

                    {/* Clean unboxed episode metadata */}
                    <div className="flex flex-wrap items-center gap-2 text-[11px] text-[#9B968B] tabular-nums pt-0.5">
                      <span className="font-mono-tabular">
                        {formatEpisodeDurationOrUnknown(
                          resolveDisplayEpisodeDurationSec(ep),
                          formatDuration
                        )}
                      </span>
                      <span aria-hidden="true">·</span>
                      {access.reason === 'free_episode' && (
                        <span className="text-emerald-400">{t('common.free')}</span>
                      )}
                      {access.reason === 'coin_unlocked' && (
                        <span className="text-[#6BAE8E] inline-flex items-center gap-1">
                          <Check className="w-3 h-3" aria-hidden="true" />
                          {t('story.unlockedPermanently')}
                        </span>
                      )}
                      {access.reason === 'daily_unlock_claimed' && (
                        <span className="text-[#E5A93C] inline-flex items-center gap-1">
                          <Check className="w-3 h-3" aria-hidden="true" />
                          {t('common.unlocked')}
                        </span>
                      )}
                      {access.reason === 'admin_or_creator_owner' && (
                        <span className="text-[#E5A93C]">{t('common.unlocked')}</span>
                      )}
                      {!access.allowed && (
                        <span className="text-[#F3C669] inline-flex items-center gap-1 tabular-nums">
                          <Star className="w-3 h-3 text-[#E5A93C] fill-[#E5A93C]" aria-hidden="true" />
                          {effectivePrice} {t('coins.unit')}
                        </span>
                      )}

                      {epFormats.canSwitch && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="text-[#D6D2C9] inline-flex items-center gap-1">
                            <Film className="w-3 h-3 text-[#E5A93C]" aria-hidden="true" />
                            {t('story.audioAndVideo')}
                          </span>
                        </>
                      )}

                      {ep.choicePoint && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="text-[#F3C669] inline-flex items-center gap-1">
                            <Sparkles className="w-3 h-3" aria-hidden="true" />
                            {t('story.interactiveChoice')}
                          </span>
                        </>
                      )}

                      {ep.isEnding && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="text-emerald-400">{t('story.endingEpisode')}</span>
                        </>
                      )}

                      {epProgress && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="text-[#F5F3EE]">
                            {epProgress.completed ? t('library.completedLabel') : `${pct}%`}
                          </span>
                        </>
                      )}
                    </div>

                    {pct > 0 && (
                      <div className="h-1 w-40 max-w-full rounded-full bg-white/10 overflow-hidden mt-1.5">
                        <div className="h-full bg-[#E5A93C]" style={{ width: `${pct}%` }} />
                      </div>
                    )}
                  </div>
                </div>

                {/* Action Button */}
                <div className="shrink-0 pl-10 sm:pl-0 flex items-center gap-2">
                  <button
                    type="button"
                    data-testid={`episode-discuss-btn-${ep.episodeNumber}`}
                    onClick={() => setEngagementEpisode(ep)}
                    aria-label={
                      lang === 'hi'
                        ? `एपिसोड ${ep.episodeNumber} टिप्पणी और प्रतिक्रियाएँ`
                        : `Discuss Episode ${ep.episodeNumber}`
                    }
                    title={lang === 'hi' ? 'चर्चा और प्रतिक्रियाएँ' : 'Comments & Reactions'}
                    className="min-w-[42px] min-h-[44px] rounded-xl bg-[#1C1C22] border border-white/10 text-[#A39E93] hover:text-[#F5F3EE] hover:border-[#E5A93C]/50 inline-flex items-center justify-center transition-colors"
                  >
                    <MessageCircle className="w-4 h-4" aria-hidden="true" />
                  </button>

                  {epUnavailable ? (
                    <span
                      data-testid={`episode-unavailable-badge-${ep.episodeNumber}`}
                      className="min-h-[44px] px-4 rounded-xl bg-amber-500/10 border border-amber-400/30 text-amber-200 text-xs font-medium inline-flex items-center whitespace-nowrap"
                    >
                      {lang === 'hi' ? 'मीडिया उपलब्ध नहीं' : MEDIA_UNAVAILABLE_SHORT}
                    </span>
                  ) : access.allowed ? (
                    <button
                      type="button"
                      data-testid={`episode-play-btn-${ep.episodeNumber}`}
                      onClick={() => void handleEpisodeClick(ep)}
                      aria-label={
                        isActive && isPlaying
                          ? `Pause Episode ${ep.episodeNumber}`
                          : `Play Episode ${ep.episodeNumber}`
                      }
                      className={`min-h-[44px] px-4 rounded-xl text-xs font-semibold inline-flex items-center gap-2 transition-colors whitespace-nowrap ${
                        isActive
                          ? 'bg-[#E5A93C] text-[#0B0B0E]'
                          : 'bg-[#1C1C22] border border-white/10 text-[#F5F3EE] hover:border-[#E5A93C]/50'
                      }`}
                    >
                      {isActive && isPlaying ? (
                        <>
                          <Pause className="w-3.5 h-3.5 fill-current" aria-hidden="true" />
                          {t('player.pause')}
                        </>
                      ) : (
                        <>
                          <Play className="w-3.5 h-3.5 fill-current" aria-hidden="true" />
                          {t('player.play')}
                        </>
                      )}
                    </button>
                  ) : authUser && walletLoading && effectivePrice > 0 ? (
                    <span
                      data-testid={`episode-checking-btn-${ep.episodeNumber}`}
                      className="min-h-[44px] px-4 rounded-xl bg-[#1C1C22] border border-white/10 text-[#A39E93] text-xs font-medium inline-flex items-center whitespace-nowrap"
                    >
                      {lang === 'hi' ? 'जाँच हो रही है…' : 'Checking…'}
                    </span>
                  ) : (
                    <button
                      type="button"
                      data-testid={`episode-unlock-btn-${ep.episodeNumber}`}
                      onClick={() => void handleEpisodeClick(ep)}
                      className="min-h-[44px] px-4 rounded-xl bg-[#E5A93C]/15 border border-[#E5A93C]/45 text-[#F3C669] hover:bg-[#E5A93C] hover:text-[#0B0B0E] text-xs font-semibold inline-flex items-center gap-2 transition-colors whitespace-nowrap tabular-nums"
                    >
                      <Star className="w-3.5 h-3.5 fill-current" aria-hidden="true" />
                      {effectivePrice} {t('coins.unit')}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        {totalEpisodePages > 1 && (
          <nav
            aria-label={lang === 'hi' ? 'एपिसोड पृष्ठ नेविगेशन' : 'Episode pages'}
            data-testid="episodes-pagination"
            className="flex flex-wrap items-center justify-between gap-3 pt-1"
          >
            <p className="text-xs text-[#A39E93] tabular-nums">
              {lang === 'hi'
                ? `पृष्ठ ${episodePage} / ${totalEpisodePages} · कुल ${totalEpisodeCount} एपिसोड`
                : `Page ${episodePage} of ${totalEpisodePages} · ${totalEpisodeCount} episodes`}
            </p>
            <div className="flex items-center gap-2">
              <button
                type="button"
                data-testid="episodes-page-prev"
                disabled={episodePage <= 1 || episodesLoading}
                onClick={() => setEpisodePage((p) => Math.max(1, p - 1))}
                className="min-h-[40px] px-3.5 rounded-xl bg-[#141418] border border-white/10 text-xs font-medium text-[#F5F3EE] hover:border-[#E5A93C]/50 disabled:opacity-40 disabled:cursor-not-allowed inline-flex items-center gap-1.5 transition-colors"
              >
                <ChevronLeft className="w-3.5 h-3.5" aria-hidden="true" />
                {lang === 'hi' ? 'पिछला' : 'Previous'}
              </button>
              <button
                type="button"
                data-testid="episodes-page-next"
                disabled={(!episodesHasMore && episodePage >= totalEpisodePages) || episodesLoading}
                onClick={() => setEpisodePage((p) => Math.min(totalEpisodePages, p + 1))}
                className="min-h-[40px] px-3.5 rounded-xl bg-[#141418] border border-white/10 text-xs font-medium text-[#F5F3EE] hover:border-[#E5A93C]/50 disabled:opacity-40 disabled:cursor-not-allowed inline-flex items-center gap-1.5 transition-colors"
              >
                {lang === 'hi' ? 'अगला' : 'Next'}
                <ChevronRight className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            </div>
          </nav>
        )}
      </section>

      {/* Coin Unlock Modal */}
      {unlockModalEpisode && (
        <EpisodeUnlockModal
          story={story}
          episode={unlockModalEpisode}
          walletBalance={wallet.balance}
          dailyFreeEnabled={economySettings.dailyFreeEnabled}
          remainingDailyFree={remainingDaily}
          dailyFreeLimit={economySettings.dailyFreeLimit}
          onUnlockWithCoins={async (price) => {
            const target = unlockModalEpisode;
            const res = await unlockEpisodeWithCoins(target, story, price);
            if (res.unlocked) {
              setUnlockModalEpisode(null);
              setFeedbackMsg({
                type: 'info',
                text: res.alreadyUnlocked
                  ? t('story.alreadyUnlockedInfo')
                  : t('story.coinUnlockSuccess', { price: String(res.effectivePrice) }),
              });
              await playEpisode(story, target, undefined, undefined, undefined, res.unlock);
              return { ok: true };
            }
            return {
              ok: false,
              error: res.error,
              insufficientBalance: res.insufficientBalance,
              shortfall: res.shortfall,
              priceChanged: res.priceChanged,
              serverPrice: res.serverPrice,
              pendingVerification: res.pendingVerification,
            };
          }}
          onUseDailyFree={async () => {
            const target = unlockModalEpisode;
            const unlockedEntry = await claimDailyUnlock(story.id, target.id);
            if (!unlockedEntry) throw new Error(lang === 'hi' ? 'आज का फ़्री अनलॉक उपलब्ध नहीं है।' : 'Daily unlock unavailable. Refresh the story.');
            setUnlockModalEpisode(null);
            setFeedbackMsg({ type: 'info', text: t('story.unlockSuccess') });
            await playEpisode(story, target, undefined, unlockedEntry);
          }}
          onClose={() => setUnlockModalEpisode(null)}
        />
      )}

      {/* Per-Episode Comments & Reactions Sheet */}
      {engagementEpisode && (
        <EpisodeEngagementSheet
          episode={engagementEpisode}
          onClose={() => setEngagementEpisode(null)}
        />
      )}
    </div>
  );
};
