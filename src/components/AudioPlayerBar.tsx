import React from 'react';
import {
  ChevronUp,
  Film,
  Headphones,
  Loader2,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  X,
} from 'lucide-react';
import { useAudioPlayer } from '../hooks/useAudioPlayer';
import { useLanguage } from '../hooks/useLanguage';
import { formatDuration } from '../services/access/episodeAccess';
import { StoryArtwork } from './StoryArtwork';
import { VerticalShortsPlayer } from './VerticalShortsPlayer';

export const AudioPlayerBar: React.FC = () => {
  const { lang, t } = useLanguage();
  const {
    currentStory,
    currentEpisode,
    activeFormat,
    canSwitchFormat,
    isPlaying,
    isLoadingMedia,
    currentTime,
    duration,
    playbackRate,
    isExpanded,
    switchFormat,
    togglePlayPause,
    skipBy,
    cyclePlaybackRate,
    setIsExpanded,
    closePlayer,
  } = useAudioPlayer();

  if (!currentStory || !currentEpisode) return null;

  const storyTitle = lang === 'hi' ? currentStory.titleHi : currentStory.title;
  const epTitle = lang === 'hi' ? currentEpisode.titleHi : currentEpisode.title;
  const safeDuration = Math.max(1, duration || currentEpisode.durationSec);
  const progressPct = Math.min(100, (currentTime / safeDuration) * 100);

  return (
    <>
      {/* Persistent Mini-Player (synced 1:1 with the Vertical Shorts/Reels Player) */}
      {!isExpanded && (
        <aside
          aria-label={t('player.nowPlaying')}
          data-testid="mini-player"
          onContextMenu={(e) => e.preventDefault()}
          className="fixed mini-player-mobile-offset left-0 right-0 z-40 bg-[#141418]/95 backdrop-blur-md border-t border-white/10 select-none"
        >
          {/* Thin top progress hairline */}
          <div className="h-[2px] w-full bg-white/10">
            <div
              className="h-full bg-[#E5A93C] transition-[width] duration-200"
              style={{ width: `${progressPct}%` }}
            />
          </div>

          <div className="max-w-7xl mx-auto px-3 sm:px-6 h-16 flex items-center justify-between gap-3">
            {/* Artwork + Track Info (expand into Shorts/Reels player) */}
            <button
              type="button"
              onClick={() => setIsExpanded(true)}
              aria-label={t('player.expand')}
              className="flex items-center gap-3 min-w-0 text-left flex-1 py-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E5A93C] rounded-lg"
            >
              <div className="w-11 h-11 rounded-lg overflow-hidden shrink-0 border border-white/10">
                <StoryArtwork story={currentStory} aspect="square" />
              </div>
              <div className="min-w-0">
                <p className="text-sm font-semibold text-[#F5F3EE] truncate">
                  Ep {currentEpisode.episodeNumber}: {epTitle}
                </p>
                <p className="text-xs text-[#A39E93] truncate">
                  {storyTitle} ·{' '}
                  <span className="text-[#E5A93C]">
                    {activeFormat === 'video' ? t('player.videoMode') : t('player.audioMode')}
                  </span>{' '}
                  ·{' '}
                  <span className="font-mono-tabular">
                    {formatDuration(currentTime)} / {formatDuration(safeDuration)}
                  </span>
                </p>
              </div>
            </button>

            {/* Controls */}
            <div className="flex items-center gap-1 sm:gap-2 shrink-0">
              {canSwitchFormat && (
                <button
                  type="button"
                  data-testid="mini-format-toggle"
                  onClick={() => void switchFormat(activeFormat === 'audio' ? 'video' : 'audio')}
                  aria-label={t('player.switchFormat')}
                  className="hidden sm:inline-flex min-h-[44px] px-3 rounded-lg bg-[#1C1C22] border border-[#E5A93C]/35 text-xs font-medium text-[#F3C669] hover:border-[#E5A93C] items-center gap-1.5 transition-colors whitespace-nowrap"
                >
                  {activeFormat === 'audio' ? (
                    <>
                      <Film className="w-3.5 h-3.5" aria-hidden="true" />
                      {t('player.videoMode')}
                    </>
                  ) : (
                    <>
                      <Headphones className="w-3.5 h-3.5" aria-hidden="true" />
                      {t('player.audioMode')}
                    </>
                  )}
                </button>
              )}

              <button
                type="button"
                onClick={() => skipBy(-15)}
                aria-label={t('player.skipBack')}
                className="hidden sm:flex min-w-[44px] min-h-[44px] items-center justify-center rounded-lg text-[#A39E93] hover:text-[#F5F3EE] hover:bg-white/5 transition-colors"
              >
                <RotateCcw className="w-4 h-4" />
              </button>

              <button
                type="button"
                onClick={() => void togglePlayPause()}
                aria-label={isPlaying ? t('player.pause') : t('player.play')}
                className="min-w-[44px] min-h-[44px] rounded-full bg-[#E5A93C] text-[#0B0B0E] hover:bg-[#F3C669] flex items-center justify-center transition-colors"
              >
                {isLoadingMedia ? (
                  <Loader2 className="w-5 h-5 animate-spin" />
                ) : isPlaying ? (
                  <Pause className="w-5 h-5 fill-current" />
                ) : (
                  <Play className="w-5 h-5 fill-current ml-0.5" />
                )}
              </button>

              <button
                type="button"
                onClick={() => skipBy(15)}
                aria-label={t('player.skipForward')}
                className="hidden sm:flex min-w-[44px] min-h-[44px] items-center justify-center rounded-lg text-[#A39E93] hover:text-[#F5F3EE] hover:bg-white/5 transition-colors"
              >
                <RotateCw className="w-4 h-4" />
              </button>

              <button
                type="button"
                onClick={cyclePlaybackRate}
                aria-label={`${t('player.speed')} ${playbackRate}x`}
                className="hidden md:flex min-w-[44px] min-h-[44px] px-2.5 rounded-lg border border-white/10 text-xs font-mono-tabular text-[#F5F3EE] hover:border-[#E5A93C]/50 items-center justify-center transition-colors whitespace-nowrap"
              >
                {playbackRate}x
              </button>

              <button
                type="button"
                onClick={() => setIsExpanded(true)}
                aria-label={t('player.expand')}
                className="min-w-[44px] min-h-[44px] flex items-center justify-center rounded-lg text-[#A39E93] hover:text-[#F5F3EE] transition-colors"
              >
                <ChevronUp className="w-5 h-5" />
              </button>

              <button
                type="button"
                onClick={closePlayer}
                aria-label={t('player.closePlayer')}
                className="min-w-[44px] min-h-[44px] flex items-center justify-center rounded-lg text-[#A39E93] hover:text-[#F5F3EE] transition-colors"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>
        </aside>
      )}

      {/*
        Vertical YouTube Shorts / Reels Full-Screen Player (Video + Audio + Interactive Choices).
        Kept mounted offscreen when activeFormat === 'video' and minimized so the HTML5 <video>
        element never unmounts or interrupts playback when collapsing/expanding.
      */}
      {(isExpanded || activeFormat === 'video') && (
        <VerticalShortsPlayer isExpanded={isExpanded} />
      )}
    </>
  );
};
