import React, { useEffect, useRef, useState } from 'react';
import { AlertCircle, Loader2, Play, X } from 'lucide-react';
import { StoryArtwork } from './StoryArtwork';
import { useAudioPlayer } from '../hooks/useAudioPlayer';
import { useAppData } from '../hooks/useAuthAndActivity';
import { useLanguage } from '../hooks/useLanguage';
import { getMediaProvider } from '../services/media';
import { getStoryTrailer, TRAILERS_UPDATED_EVENT } from '../services/media/trailerStore';
import { fetchEpisodeByNumber } from '../services/supabase/catalogService';
import { isMediaRefUnavailable, MEDIA_UNAVAILABLE_SHORT } from '../utils/mediaAvailability';
import { resolveStoryTrailerMediaRef } from '../utils/shortsReelLogic';
import type { Episode, MediaRef, Story } from '../types';

interface MinimalTrailerPopupProps {
  story: Story;
  episodes: Episode[];
  onClose: () => void;
  /** Optional explicit reel MediaRef (used when playing a specific story/episode demo reel). */
  mediaRefOverride?: MediaRef | null;
  /** Optional episode context associated with mediaRefOverride. */
  episodeOverride?: Episode;
  /** Optional minimal caption label shown quietly at top-left. */
  reelTitle?: string;
  /** Optional short scope label (e.g. "Free Intro" or "Ep 2 Demo"). */
  reelBadge?: string;
}

/**
 * Ultra-minimal, distraction-free in-screen trailer/demo popup.
 * Intentionally contains NO extra controls (no likes, shares, speed, episode lists):
 * only the playing video or audio, tap-to-pause/resume, a minimal close button,
 * and a faded translucent bottom seek slider for forwarding/backwarding.
 */
export const MinimalTrailerPopup: React.FC<MinimalTrailerPopupProps> = ({
  story,
  episodes,
  onClose,
  mediaRefOverride,
  episodeOverride,
  reelTitle,
  reelBadge,
}) => {
  const { lang } = useLanguage();
  const { profile } = useAppData();
  const { pausePlayback } = useAudioPlayer();

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);

  const [mediaKind, setMediaKind] = useState<'video' | 'audio'>('audio');
  const [streamUrl, setStreamUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [unavailable, setUnavailable] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [seeking, setSeeking] = useState(false);
  const [sliderActive, setSliderActive] = useState(false);
  const [trailerVersion, setTrailerVersion] = useState(0);

  // Re-resolve if a creator updates the story's trailer while open
  useEffect(() => {
    const onUpdated = () => setTrailerVersion((v) => v + 1);
    window.addEventListener(TRAILERS_UPDATED_EVENT, onUpdated);
    return () => window.removeEventListener(TRAILERS_UPDATED_EVENT, onUpdated);
  }, []);

  // Ensure global player pauses immediately when trailer opens
  useEffect(() => {
    pausePlayback();
  }, [pausePlayback]);

  // Escape closes trailer popup without closing the whole page unexpectedly
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [onClose]);

  // Resolve trailer/demo media URL (prefers dedicated Creator Studio Trailer / Preview first, then Episode 1, then playable demo preview)
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setUnavailable(false);
    setStreamUrl(null);
    setCurrentTime(0);
    setDuration(0);
    setIsPlaying(false);

    const resolveTrailer = async () => {
      const savedTrailer = getStoryTrailer(story.id);
      let candidateEpisodes = episodes;
      if (
        mediaRefOverride === undefined &&
        !savedTrailer &&
        !candidateEpisodes.some((ep) => ep.storyId === story.id && ep.episodeNumber === 1)
      ) {
        const fetchedEp1 = await fetchEpisodeByNumber(story.id, 1);
        if (cancelled) return;
        if (fetchedEp1) {
          candidateEpisodes = [fetchedEp1, ...candidateEpisodes];
        }
      }
      const resolvedFromStore = resolveStoryTrailerMediaRef(
        story,
        candidateEpisodes,
        savedTrailer
      );
      const preferredRef =
        mediaRefOverride !== undefined ? mediaRefOverride : resolvedFromStore.mediaRef;
      const targetEp = episodeOverride ?? resolvedFromStore.episode;

      if (preferredRef && isMediaRefUnavailable(preferredRef)) {
        if (!cancelled) {
          setUnavailable(true);
          setLoading(false);
        }
        return;
      }

      const requiresAuthStream =
        preferredRef !== null && preferredRef.provider === 's3';

      if (preferredRef && (profile || !requiresAuthStream)) {
        try {
          const provider = getMediaProvider(preferredRef.provider);
          const resolved = await provider.getPlaybackUrl(preferredRef, profile, targetEp);
          if (!cancelled && resolved.url) {
            setMediaKind(preferredRef.type === 'video' ? 'video' : 'audio');
            setStreamUrl(resolved.url);
            setLoading(false);
            return;
          }
        } catch {
          if (!cancelled) {
            setUnavailable(true);
            setLoading(false);
          }
          return;
        }
      }

      // When no media ref is attached at all, show clean unavailable state instead of fake stream
      if (!preferredRef) {
        if (!cancelled) {
          setUnavailable(true);
          setLoading(false);
        }
        return;
      }

      // Guest attempted to open a private S3 reel before signing in
      if (!cancelled) {
        setUnavailable(true);
        setLoading(false);
      }
    };

    void resolveTrailer();
    return () => {
      cancelled = true;
    };
  }, [episodeOverride, episodes, mediaRefOverride, profile, story, trailerVersion]);

  // Auto-start playback once streamUrl mounts
  useEffect(() => {
    if (!streamUrl) return;
    const el = mediaKind === 'video' ? videoRef.current : audioRef.current;
    if (!el) return;

    const attemptPlay = async () => {
      try {
        await el.play();
        setIsPlaying(true);
      } catch {
        // Autoplay policy blocked; user can tap to play
        setIsPlaying(false);
      }
    };
    void attemptPlay();
  }, [mediaKind, streamUrl]);

  const handleTogglePlay = () => {
    const el = mediaKind === 'video' ? videoRef.current : audioRef.current;
    if (!el) return;
    if (el.paused) {
      void el.play().then(() => setIsPlaying(true)).catch(() => setIsPlaying(false));
    } else {
      el.pause();
      setIsPlaying(false);
    }
  };

  const handleSeek = (nextSec: number) => {
    const el = mediaKind === 'video' ? videoRef.current : audioRef.current;
    setCurrentTime(nextSec);
    if (el && Number.isFinite(nextSec)) {
      el.currentTime = nextSec;
    }
  };

  const handleMediaError = () => {
    setIsPlaying(false);
    setLoading(false);
    setUnavailable(true);
    setStreamUrl(null);
  };

  const safeDuration = Number.isFinite(duration) && duration > 0 ? duration : 1;
  const progressPct = Math.min(100, Math.max(0, (currentTime / safeDuration) * 100));
  const title = lang === 'hi' ? story.titleHi || story.title : story.title;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`${title} ${lang === 'hi' ? 'ट्रेलर' : 'Trailer'}`}
      data-testid="minimal-trailer-popup"
      onClick={onClose}
      className="fixed inset-0 z-[70] bg-black/85 backdrop-blur-md flex items-center justify-center p-4"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="relative w-full max-w-[380px] sm:max-w-[440px] aspect-[4/5] sm:aspect-video rounded-[24px] overflow-hidden bg-black border border-white/15 shadow-[0_28px_70px_rgba(0,0,0,0.85)]"
      >
        {/* Optional quiet reel caption when opened from Free Demo & Intro Reels */}
        {(reelBadge || reelTitle) && (
          <div className="absolute top-3 left-3 right-16 z-30 pointer-events-none space-y-0.5">
            {reelBadge && (
              <span className="inline-block text-[10px] font-semibold uppercase tracking-[0.12em] text-[#F3C669] bg-black/55 backdrop-blur-sm border border-[#E5A93C]/30 rounded-full px-2.5 py-0.5">
                {reelBadge}
              </span>
            )}
            {reelTitle && (
              <p className="text-xs font-medium text-white/95 drop-shadow truncate">
                {reelTitle}
              </p>
            )}
          </div>
        )}

        {/* Minimal close button */}
        <button
          type="button"
          onClick={onClose}
          aria-label={lang === 'hi' ? 'ट्रेलर बंद करें' : 'Close trailer'}
          data-testid="minimal-trailer-close"
          className="absolute top-3 right-3 z-30 w-10 h-10 rounded-full bg-black/55 hover:bg-black/80 text-white/90 flex items-center justify-center backdrop-blur-sm transition-colors"
        >
          <X className="w-4 h-4" aria-hidden="true" />
        </button>

        {/* Tap-to-play/pause full-bleed media surface */}
        <button
          type="button"
          onClick={handleTogglePlay}
          aria-label={
            isPlaying
              ? lang === 'hi'
                ? 'ट्रेलर रोकें'
                : 'Pause trailer'
              : lang === 'hi'
                ? 'ट्रेलर चलाएँ'
                : 'Play trailer'
          }
          className="relative w-full h-full block bg-black focus-visible:outline-none"
        >
          {mediaKind === 'video' && streamUrl ? (
            <video
              ref={videoRef}
              src={streamUrl}
              playsInline
              preload="metadata"
              onTimeUpdate={(e) => {
                if (!seeking) setCurrentTime(e.currentTarget.currentTime);
              }}
              onLoadedMetadata={(e) => setDuration(e.currentTarget.duration || 0)}
              onPlay={() => setIsPlaying(true)}
              onPause={() => setIsPlaying(false)}
              onEnded={() => setIsPlaying(false)}
              onError={() => void handleMediaError()}
              className="w-full h-full object-contain bg-black"
            />
          ) : (
            <div className="relative w-full h-full">
              <StoryArtwork
                story={story}
                aspect="landscape"
                useBackdrop
                className="w-full h-full aspect-auto"
              />
              <div className="absolute inset-0 bg-gradient-to-t from-black/75 via-black/15 to-black/25" />
              {streamUrl && (
                <audio
                  ref={audioRef}
                  src={streamUrl}
                  preload="metadata"
                  onTimeUpdate={(e) => {
                    if (!seeking) setCurrentTime(e.currentTarget.currentTime);
                  }}
                  onLoadedMetadata={(e) => setDuration(e.currentTarget.duration || 0)}
                  onPlay={() => setIsPlaying(true)}
                  onPause={() => setIsPlaying(false)}
                  onEnded={() => setIsPlaying(false)}
                  onError={() => void handleMediaError()}
                />
              )}
            </div>
          )}

          {/* Subtle center indicator for loading, unavailable, or paused */}
          {loading ? (
            <div className="absolute inset-0 flex items-center justify-center bg-black/35">
              <Loader2 className="w-8 h-8 text-[#F3C669] animate-spin" aria-hidden="true" />
            </div>
          ) : unavailable ? (
            <div
              data-testid="minimal-trailer-unavailable"
              className="absolute inset-0 flex flex-col items-center justify-center bg-black/80 p-6 text-center space-y-2.5"
            >
              <AlertCircle className="w-8 h-8 text-amber-400" aria-hidden="true" />
              <p className="text-sm font-semibold text-[#F5F3EE]">
                {lang === 'hi' ? 'मीडिया उपलब्ध नहीं है' : MEDIA_UNAVAILABLE_SHORT}
              </p>
              <p className="text-xs text-[#A39E93] max-w-[260px] leading-relaxed">
                {lang === 'hi'
                  ? 'यह रील अभी उपलब्ध नहीं है। क्रिएटर स्टूडियो से नई फ़ाइल अपलोड करें।'
                  : 'This preview cannot be played right now. Replace it in Creator Studio.'}
              </p>
            </div>
          ) : !isPlaying ? (
            <div className="absolute inset-0 flex items-center justify-center bg-black/25">
              <span className="w-14 h-14 rounded-full bg-black/65 border border-white/25 text-[#F5F3EE] flex items-center justify-center backdrop-blur-sm">
                <Play className="w-6 h-6 fill-current translate-x-0.5" aria-hidden="true" />
              </span>
            </div>
          ) : null}
        </button>

        {/* Faded translucent slider for forwarding / backwarding the audio or video */}
        <div
          onMouseEnter={() => setSliderActive(true)}
          onMouseLeave={() => setSliderActive(false)}
          className={`absolute inset-x-0 bottom-0 z-20 px-4 pt-6 pb-3.5 bg-gradient-to-t from-black/80 to-transparent transition-opacity duration-300 ${
            sliderActive || seeking || !isPlaying ? 'opacity-95' : 'opacity-40'
          }`}
        >
          <input
            type="range"
            min={0}
            max={safeDuration}
            step={0.1}
            value={Math.min(currentTime, safeDuration)}
            aria-label={lang === 'hi' ? 'ट्रेलर आगे या पीछे करें' : 'Seek trailer forward or backward'}
            data-testid="minimal-trailer-slider"
            onPointerDown={() => setSeeking(true)}
            onPointerUp={() => setSeeking(false)}
            onFocus={() => setSliderActive(true)}
            onBlur={() => setSliderActive(false)}
            onChange={(e) => handleSeek(Number(e.target.value))}
            style={{
              background: `linear-gradient(to right, rgba(243,198,105,0.92) ${progressPct}%, rgba(255,255,255,0.22) ${progressPct}%)`,
            }}
            className="dt-trailer-slider w-full h-1 rounded-full"
          />
        </div>
      </div>
    </div>
  );
};
