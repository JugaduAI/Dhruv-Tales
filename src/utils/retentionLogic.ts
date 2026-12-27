import type { RewardedAdConfig } from '../types/index.js';

export const AUTOPLAY_COUNTDOWN_SEC = 5;
export const REWARDED_AD_NOTE_PREFIX = '[Ad Reward]';

export const DEFAULT_REWARDED_AD_CONFIG: RewardedAdConfig = {
  enabled: true,
  rewardStars: 5,
  dailyLimit: 5,
  adDurationSec: 10,
  provider: 'preview_timer',
};

export type EpisodeReactionKind = 'love' | 'fire' | 'goosebumps' | 'mindblown';

export interface EpisodeReactionMeta {
  kind: EpisodeReactionKind;
  emoji: string;
  labelEn: string;
  labelHi: string;
}

export const EPISODE_REACTIONS: EpisodeReactionMeta[] = [
  { kind: 'love', emoji: '❤️', labelEn: 'Love', labelHi: 'प्यार' },
  { kind: 'fire', emoji: '🔥', labelEn: 'Fire', labelHi: 'कमाल' },
  { kind: 'goosebumps', emoji: '✨', labelEn: 'Chills', labelHi: 'रोंगटे' },
  { kind: 'mindblown', emoji: '🤯', labelEn: 'Twist', labelHi: 'धमाका' },
];

export const DEFAULT_LIKE_EMOJI = '❤️';

export const EXTENDED_REACTION_EMOJIS: readonly string[] = [
  '😍', '😂', '👏', '😊', '🙏', '🤩',
  '💯', '😮', '🤗', '🥳', '👑', '🎯',
  '💫', '🌟', '⚡', '💔', '😢', '🤔',
  '👌', '🙌', '💖', '😎', '😭', '🥰',
  '👍', '🤣', '🎉', '💪', '😘', '😱',
];

export function isLikelyTouchDevice(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const coarse = window.matchMedia('(pointer: coarse)').matches;
    const hasTouch = (navigator.maxTouchPoints ?? 0) > 0;
    return coarse && hasTouch;
  } catch {
    return false;
  }
}

export function reactionKindToEmoji(kind: EpisodeReactionKind): string {
  const match = EPISODE_REACTIONS.find((r) => r.kind === kind);
  return match?.emoji ?? DEFAULT_LIKE_EMOJI;
}

export function emojiToReactionKind(emoji: string): EpisodeReactionKind | null {
  const match = EPISODE_REACTIONS.find((r) => r.emoji === emoji);
  return match?.kind ?? null;
}

/**
 * Validates any reaction emoji (the 4 defaults or any safe Unicode pictograph
 * chosen from the user's keyboard without ASCII markup/control chars).
 */
export function isValidReactionEmoji(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 16) return false;
  if (/[<>'"`\\;=(){}[\]a-zA-Z0-9]/.test(trimmed)) return false;
  return /\p{Extended_Pictographic}|\p{Emoji_Presentation}/u.test(trimmed);
}

/**
 * Extracts the first valid single emoji grapheme from arbitrary keyboard input.
 * Safely handles variation selectors, skin tones, and ZWJ emoji sequences.
 */
export function extractFirstReactionEmoji(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed) return null;

  const SegmenterCtor = (
    Intl as unknown as {
      Segmenter?: new (
        locales?: string | string[],
        options?: { granularity: 'grapheme' }
      ) => { segment(text: string): Iterable<{ segment: string }> };
    }
  ).Segmenter;

  if (typeof SegmenterCtor === 'function') {
    const segmenter = new SegmenterCtor(undefined, { granularity: 'grapheme' });
    for (const part of segmenter.segment(trimmed)) {
      const candidate = part.segment.trim();
      if (isValidReactionEmoji(candidate)) {
        return candidate;
      }
    }
    return null;
  }

  for (const ch of Array.from(trimmed)) {
    if (isValidReactionEmoji(ch)) {
      return ch;
    }
  }
  return null;
}

export const MAX_COMMENT_LENGTH = 500;
export const MIN_COMMENT_LENGTH = 2;

export function getTodayUtcDateKey(nowMs: number = Date.now()): string {
  const d = new Date(nowMs);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function sanitizeRewardedAdConfig(raw?: Partial<RewardedAdConfig> | null): RewardedAdConfig {
  const clampInt = (value: unknown, fallback: number, min: number, max: number) =>
    typeof value === 'number' && Number.isFinite(value)
      ? Math.max(min, Math.min(max, Math.floor(value)))
      : fallback;

  return {
    enabled: typeof raw?.enabled === 'boolean' ? raw.enabled : DEFAULT_REWARDED_AD_CONFIG.enabled,
    rewardStars: clampInt(raw?.rewardStars, DEFAULT_REWARDED_AD_CONFIG.rewardStars, 1, 100),
    dailyLimit: clampInt(raw?.dailyLimit, DEFAULT_REWARDED_AD_CONFIG.dailyLimit, 0, 50),
    adDurationSec: clampInt(raw?.adDurationSec, DEFAULT_REWARDED_AD_CONFIG.adDurationSec, 3, 60),
    provider: raw?.provider === 'custom_adapter' ? 'custom_adapter' : 'preview_timer',
  };
}

export function canWatchRewardedAd(
  rawConfig: Partial<RewardedAdConfig> | null | undefined,
  watchedTodayCount: number
): { allowed: boolean; remainingToday: number; reason?: 'disabled' | 'daily_limit_reached' } {
  const config = sanitizeRewardedAdConfig(rawConfig);
  const safeCount = Math.max(0, Math.floor(Number.isFinite(watchedTodayCount) ? watchedTodayCount : 0));
  if (!config.enabled) {
    return { allowed: false, remainingToday: 0, reason: 'disabled' };
  }
  const remainingToday = Math.max(0, config.dailyLimit - safeCount);
  if (remainingToday <= 0) {
    return { allowed: false, remainingToday: 0, reason: 'daily_limit_reached' };
  }
  return { allowed: true, remainingToday };
}

export function shouldShowAutoPlayCountdown(input: {
  autoPlayEnabled: boolean;
  hasNextEpisode: boolean;
  isEnding: boolean;
  hasChoicePoint: boolean;
  episodeEnded: boolean;
  cancelledForEpisode: boolean;
}): boolean {
  return (
    input.autoPlayEnabled &&
    input.hasNextEpisode &&
    !input.isEnding &&
    !input.hasChoicePoint &&
    input.episodeEnded &&
    !input.cancelledForEpisode
  );
}

export function validateEpisodeComment(text: string): {
  valid: boolean;
  cleaned: string;
  errorKey?: 'empty' | 'too_short' | 'too_long';
} {
  const cleaned = typeof text === 'string' ? text.trim().replace(/\s+/g, ' ') : '';
  if (!cleaned) {
    return { valid: false, cleaned: '', errorKey: 'empty' };
  }
  if (cleaned.length < MIN_COMMENT_LENGTH) {
    return { valid: false, cleaned, errorKey: 'too_short' };
  }
  if (cleaned.length > MAX_COMMENT_LENGTH) {
    return { valid: false, cleaned: cleaned.slice(0, MAX_COMMENT_LENGTH), errorKey: 'too_long' };
  }
  return { valid: true, cleaned };
}

export function isValidReactionKind(value: unknown): value is EpisodeReactionKind {
  return (
    value === 'love' ||
    value === 'fire' ||
    value === 'goosebumps' ||
    value === 'mindblown'
  );
}

export function buildEpisodeEngagementKey(episodeId: string): string {
  const safe = typeof episodeId === 'string' ? episodeId.trim() : '';
  return `ep:${safe}`;
}
