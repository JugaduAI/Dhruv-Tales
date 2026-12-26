import type { User } from '@supabase/supabase-js';
import type { CoinTransaction, CoinWallet, RewardedAdConfig } from '../../types';
import {
  DEFAULT_REWARDED_AD_CONFIG,
  getTodayUtcDateKey,
  sanitizeRewardedAdConfig,
} from '../../utils/retentionLogic';
import { buildApiUnavailableMessage, fetchApiJson } from '../api/apiClient';

export interface RewardedAdSessionResult {
  completed: boolean;
  cancelled?: boolean;
  provider: 'preview_timer' | 'custom_adapter';
  watchedSeconds: number;
}

/**
 * Swappable adapter interface so AdSense/IMA/Unity/AdMob SDKs can drop in
 * later without changing UI components or wallet reward accounting.
 */
export interface RewardedAdAdapter {
  id: 'preview_timer' | 'custom_adapter';
  displayName: string;
  usesBuiltInTimer: boolean;
  showAd?: (config: RewardedAdConfig) => Promise<RewardedAdSessionResult>;
}

const DEFAULT_AD_ADAPTER: RewardedAdAdapter = {
  id: 'preview_timer',
  displayName: 'Sponsored Preview',
  usesBuiltInTimer: true,
};

let activeAdapter: RewardedAdAdapter = DEFAULT_AD_ADAPTER;

export function registerRewardedAdAdapter(adapter: RewardedAdAdapter): void {
  activeAdapter = adapter;
}

export function getActiveRewardedAdAdapter(): RewardedAdAdapter {
  return activeAdapter;
}

const AD_COUNT_STORAGE_PREFIX = 'dhruv_tales_rewarded_ad_count_v1:';
export const REWARDED_AD_UPDATED_EVENT = 'dhruv-tales:rewarded-ad-updated';

function getStorageKey(uid: string | null | undefined, dateKey = getTodayUtcDateKey()): string {
  const safeUid = uid && uid.trim() ? uid.trim() : 'guest';
  return `${AD_COUNT_STORAGE_PREFIX}${safeUid}:${dateKey}`;
}

export function getLocalAdWatchedCountToday(uid?: string | null): number {
  if (typeof window === 'undefined') return 0;
  try {
    const raw = window.localStorage.getItem(getStorageKey(uid));
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
  } catch {
    return 0;
  }
}

export function incrementLocalAdWatchedCountToday(uid?: string | null, nextCount?: number): number {
  if (typeof window === 'undefined') return 0;
  try {
    const current = getLocalAdWatchedCountToday(uid);
    const updated = typeof nextCount === 'number' && Number.isFinite(nextCount)
      ? Math.max(current, Math.floor(nextCount))
      : current + 1;
    window.localStorage.setItem(getStorageKey(uid), String(updated));
    window.dispatchEvent(new CustomEvent(REWARDED_AD_UPDATED_EVENT, { detail: { uid, count: updated } }));
    return updated;
  } catch {
    return 0;
  }
}

export interface ClaimAdRewardResult {
  ok: boolean;
  starsAwarded?: number;
  watchedToday?: number;
  dailyLimit?: number;
  wallet?: CoinWallet;
  transaction?: CoinTransaction;
  requiresSignIn?: boolean;
  error?: string;
}

/**
 * Claims Stars strictly AFTER a rewarded ad has completed watching.
 * Calls the server-authoritative `/api/coins/ad-reward` endpoint which verifies
 * admin config, enforces daily cap against Postgres transactions, and credits the wallet.
 */
export async function claimRewardedAdCompletion(
  user: User | null,
  rawConfig?: Partial<RewardedAdConfig> | null
): Promise<ClaimAdRewardResult> {
  const config = sanitizeRewardedAdConfig(rawConfig ?? DEFAULT_REWARDED_AD_CONFIG);
  if (!user) {
    return {
      ok: false,
      requiresSignIn: true,
      error: 'Please sign in to earn and save Stars in your wallet.',
    };
  }

  const res = await fetchApiJson<{
    ok?: boolean;
    starsAwarded?: number;
    watchedToday?: number;
    dailyLimit?: number;
    wallet?: CoinWallet;
    transaction?: CoinTransaction;
    error?: string;
    code?: string;
  }>('/api/coins/ad-reward', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      completed: true,
      adapter: activeAdapter.id,
      durationSec: config.adDurationSec,
    }),
  });

  if (!res.ok) {
    return {
      ok: false,
      error: res.unreachable
        ? buildApiUnavailableMessage('/api/coins/ad-reward', res)
        : res.error || 'Could not credit rewarded ad Stars right now.',
    };
  }

  const watchedToday = incrementLocalAdWatchedCountToday(user.id, res.data?.watchedToday);
  return {
    ok: true,
    starsAwarded: res.data?.starsAwarded ?? config.rewardStars,
    watchedToday,
    dailyLimit: res.data?.dailyLimit ?? config.dailyLimit,
    wallet: res.data?.wallet,
    transaction: res.data?.transaction,
  };
}
