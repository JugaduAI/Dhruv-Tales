import type { RewardedAdConfig } from '../../src/types/index.js';

export const REWARDED_AD_NOTE_PREFIX = '[Ad Reward]';

export const DEFAULT_REWARDED_AD_CONFIG: RewardedAdConfig = {
  enabled: true,
  rewardStars: 5,
  dailyLimit: 5,
  adDurationSec: 10,
  provider: 'preview_timer',
};

/**
 * Pure server-side helpers for rewarded ad config normalization and daily quota checks.
 * Kept inside api/_lib so both Vercel Node functions and edge runtimes share it without
 * importing runtime code from ../../src/.
 */
export function sanitizeRewardedAdConfig(
  raw?: Partial<RewardedAdConfig> | null
): RewardedAdConfig {
  const clampInt = (value: unknown, fallback: number, min: number, max: number) =>
    typeof value === 'number' && Number.isFinite(value)
      ? Math.max(min, Math.min(max, Math.floor(value)))
      : fallback;

  return {
    enabled:
      typeof raw?.enabled === 'boolean'
        ? raw.enabled
        : DEFAULT_REWARDED_AD_CONFIG.enabled,
    rewardStars: clampInt(
      raw?.rewardStars,
      DEFAULT_REWARDED_AD_CONFIG.rewardStars,
      1,
      100
    ),
    dailyLimit: clampInt(
      raw?.dailyLimit,
      DEFAULT_REWARDED_AD_CONFIG.dailyLimit,
      0,
      50
    ),
    adDurationSec: clampInt(
      raw?.adDurationSec,
      DEFAULT_REWARDED_AD_CONFIG.adDurationSec,
      3,
      60
    ),
    provider:
      raw?.provider === 'custom_adapter' ? 'custom_adapter' : 'preview_timer',
  };
}

export function canWatchRewardedAd(
  rawConfig: Partial<RewardedAdConfig> | null | undefined,
  watchedTodayCount: number
): {
  allowed: boolean;
  remainingToday: number;
  reason?: 'disabled' | 'daily_limit_reached';
} {
  const config = sanitizeRewardedAdConfig(rawConfig);
  const safeCount = Math.max(
    0,
    Math.floor(Number.isFinite(watchedTodayCount) ? watchedTodayCount : 0)
  );
  if (!config.enabled) {
    return { allowed: false, remainingToday: 0, reason: 'disabled' };
  }
  const remainingToday = Math.max(0, config.dailyLimit - safeCount);
  if (remainingToday <= 0) {
    return {
      allowed: false,
      remainingToday: 0,
      reason: 'daily_limit_reached',
    };
  }
  return { allowed: true, remainingToday };
}

export function getStartOfUtcDayIso(nowMs: number = Date.now()): string {
  const now = new Date(nowMs);
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
  ).toISOString();
}

export function buildRewardedAdNote(
  adapter: unknown,
  rewardStars: number
): string {
  const adapterLabel =
    adapter === 'custom_adapter' ? 'custom_adapter' : 'preview_timer';
  return `${REWARDED_AD_NOTE_PREFIX} Completed rewarded ad (${adapterLabel}) · +${rewardStars} Stars`;
}
