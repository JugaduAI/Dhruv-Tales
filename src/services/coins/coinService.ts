import type { User } from '@supabase/supabase-js';
import { createEmptyWallet } from '../../../api/_lib/coinEngine';
import { isSupabaseConfigured, supabase } from '../../lib/supabase';
import type {
  CoinPackage,
  CoinTransaction,
  CoinTransactionType,
  CoinWallet,
  EconomySettings,
  Episode,
  EpisodeUnlockRecord,
  Story,
} from '../../types';
import { DEFAULT_ECONOMY_SETTINGS, resolveEffectiveEpisodePrice } from '../access/episodeAccess';
import { fetchApiJson } from '../api/apiClient';
import { DEFAULT_COIN_PACKAGES } from '../payments/PaymentProvider';
import { runRazorpayCheckout } from '../payments/razorpayClient';

export type CoinRuntimeMode = 'server' | 'supabase';

export interface WalletBundle {
  wallet: CoinWallet;
  transactions: CoinTransaction[];
  unlocks: EpisodeUnlockRecord[];
  packages: CoinPackage[];
  economySettings: EconomySettings;
  mode: CoinRuntimeMode;
}

export interface PurchaseResult {
  ok: boolean;
  mode: CoinRuntimeMode;
  wallet?: CoinWallet;
  transaction?: CoinTransaction;
  paymentId?: string;
  alreadyProcessed?: boolean;
  cancelled?: boolean;
  error?: string;
}

export interface UnlockResult {
  ok: boolean;
  mode: CoinRuntimeMode;
  alreadyUnlocked?: boolean;
  freeEpisode?: boolean;
  insufficientBalance?: boolean;
  requiredCoins?: number;
  currentBalance?: number;
  shortfall?: number;
  wallet?: CoinWallet;
  transaction?: CoinTransaction;
  unlock?: EpisodeUnlockRecord;
  error?: string;
}

function isoToMs(val: unknown, fallback = 0): number {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string') {
    const parsed = Date.parse(val);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

/**
 * Purges any legacy demo wallet entries from browser localStorage.
 */
export function clearLegacyDemoWalletStorage(): void {
  try {
    const keysToRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (k && k.startsWith('dhruv_tales_demo_coin_wallet_')) {
        keysToRemove.push(k);
      }
    }
    keysToRemove.forEach((k) => localStorage.removeItem(k));
  } catch {
    // Ignore restricted storage frames
  }
}

/**
 * Loads public star packages and economy settings from Supabase (read-only),
 * falling back to default package tiers when unconfigured or empty.
 */
export async function fetchPublicEconomyConfig(): Promise<{
  packages: CoinPackage[];
  economySettings: EconomySettings;
}> {
  if (!isSupabaseConfigured) {
    return {
      packages: DEFAULT_COIN_PACKAGES,
      economySettings: DEFAULT_ECONOMY_SETTINGS,
    };
  }

  try {
    const [pkgRes, ecoRes] = await Promise.all([
      supabase
        .from('coin_packages')
        .select('*')
        .eq('active', true)
        .order('sort_order', { ascending: true }),
      supabase
        .from('economy_settings')
        .select('*')
        .eq('id', 'economy')
        .maybeSingle(),
    ]);

    const dbPackages: CoinPackage[] = (pkgRes.data ?? []).map((raw) => ({
      id: String(raw.id),
      name: String(raw.name ?? 'Star Pack'),
      nameHi: typeof raw.name_hi === 'string' ? raw.name_hi : undefined,
      coins: Number(raw.coins ?? 10),
      bonusCoins: Number(raw.bonus_coins ?? 0),
      priceInr: Number(raw.price_inr ?? 0),
      active: Boolean(raw.active),
      sortOrder: Number(raw.sort_order ?? 0),
      createdAt: isoToMs(raw.created_at),
      updatedAt: isoToMs(raw.updated_at),
    }));

    const eco = ecoRes.data;
    const economySettings: EconomySettings = eco
      ? {
          id: 'economy',
          dailyFreeEnabled:
            typeof eco.daily_free_enabled === 'boolean' ? eco.daily_free_enabled : true,
          dailyFreeLimit:
            typeof eco.daily_free_limit === 'number'
              ? Math.max(0, Math.min(20, Math.floor(eco.daily_free_limit)))
              : DEFAULT_ECONOMY_SETTINGS.dailyFreeLimit,
          updatedAt: isoToMs(eco.updated_at),
          updatedByUid: typeof eco.updated_by_uid === 'string' ? eco.updated_by_uid : undefined,
        }
      : DEFAULT_ECONOMY_SETTINGS;

    return {
      packages: dbPackages.length > 0 ? dbPackages : DEFAULT_COIN_PACKAGES,
      economySettings,
    };
  } catch {
    return {
      packages: DEFAULT_COIN_PACKAGES,
      economySettings: DEFAULT_ECONOMY_SETTINGS,
    };
  }
}

/**
 * Fetches the authenticated user's Star wallet, ledger transactions, and episode unlocks.
 * Prefers the backend `/api/coins/wallet` route and falls back to RLS-protected direct Supabase reads.
 */
export async function fetchWalletBundle(user: User | null): Promise<WalletBundle> {
  const publicConfig = await fetchPublicEconomyConfig();

  if (!user || !isSupabaseConfigured) {
    return {
      wallet: createEmptyWallet(user?.id ?? 'guest'),
      transactions: [],
      unlocks: [],
      packages: publicConfig.packages,
      economySettings: publicConfig.economySettings,
      mode: 'supabase',
    };
  }

  try {
    const apiRes = await fetchApiJson<{
      wallet: CoinWallet;
      transactions?: CoinTransaction[];
      unlocks?: EpisodeUnlockRecord[];
      packages?: CoinPackage[];
      economySettings?: EconomySettings;
    }>('/api/coins/wallet', { method: 'GET' });

    if (apiRes.ok && apiRes.data?.wallet) {
      return {
        wallet: apiRes.data.wallet,
        transactions: Array.isArray(apiRes.data.transactions) ? apiRes.data.transactions : [],
        unlocks: Array.isArray(apiRes.data.unlocks) ? apiRes.data.unlocks : [],
        packages:
          Array.isArray(apiRes.data.packages) && apiRes.data.packages.length > 0
            ? apiRes.data.packages
            : publicConfig.packages,
        economySettings: apiRes.data.economySettings ?? publicConfig.economySettings,
        mode: 'server',
      };
    }
  } catch {
    // Fall through to read-only Supabase queries
  }

  try {
    const [walletRes, txRes, unlockRes] = await Promise.all([
      supabase.from('wallets').select('*').eq('user_id', user.id).maybeSingle(),
      supabase
        .from('transactions')
        .select('*')
        .eq('user_id', user.id)
        .order('created_at', { ascending: false })
        .limit(100),
      supabase
        .from('unlocks')
        .select('*')
        .eq('user_id', user.id)
        .order('unlocked_at', { ascending: false }),
    ]);

    const rawW = walletRes.data;
    const wallet: CoinWallet = rawW
      ? {
          uid: String(rawW.user_id ?? user.id),
          balance: Number(rawW.stars ?? 0),
          lifetimePurchased: Number(rawW.lifetime_purchased ?? 0),
          lifetimeSpent: Number(rawW.lifetime_spent ?? 0),
          updatedAt: isoToMs(rawW.updated_at),
        }
      : createEmptyWallet(user.id);

    const transactions: CoinTransaction[] = (txRes.data ?? []).map((raw) => ({
      id: String(raw.id),
      uid: String(raw.user_id ?? user.id),
      type: (raw.type as CoinTransactionType) ?? 'purchase',
      amount: Number(raw.stars ?? 0),
      balanceAfter: Number(raw.balance_after ?? 0),
      episodeId: typeof raw.episode_id === 'string' ? raw.episode_id : null,
      storyId: typeof raw.story_id === 'string' ? raw.story_id : null,
      creatorId: typeof raw.creator_id === 'string' ? raw.creator_id : null,
      createdAt: isoToMs(raw.created_at),
      note: String(raw.note ?? ''),
    }));

    const unlocks: EpisodeUnlockRecord[] = (unlockRes.data ?? []).map((raw) => ({
      id: String(raw.id),
      uid: String(raw.user_id ?? user.id),
      episodeId: String(raw.episode_id ?? ''),
      storyId: String(raw.story_id ?? ''),
      creatorId: String(raw.creator_id ?? ''),
      pricePaidCoins: Number(raw.price_paid_stars ?? 0),
      transactionId: String(raw.transaction_id ?? ''),
      unlockedAt: isoToMs(raw.unlocked_at),
    }));

    return {
      wallet,
      transactions,
      unlocks,
      packages: publicConfig.packages,
      economySettings: publicConfig.economySettings,
      mode: 'supabase',
    };
  } catch {
    return {
      wallet: createEmptyWallet(user.id),
      transactions: [],
      unlocks: [],
      packages: publicConfig.packages,
      economySettings: publicConfig.economySettings,
      mode: 'supabase',
    };
  }
}

/**
 * Runs Razorpay Standard Checkout and credits Stars via server-verified `/api/verify-payment`.
 * Clients can NEVER write to wallets or transactions directly (enforced by Postgres RLS).
 */
export async function purchaseCoinPackageWithRazorpay(
  user: User | null,
  coinPackage: CoinPackage,
  prefill?: { name?: string; email?: string }
): Promise<PurchaseResult> {
  if (!user) {
    return { ok: false, mode: 'server', error: 'Sign in first to purchase stars.' };
  }

  const checkout = await runRazorpayCheckout(user, coinPackage, prefill);

  if (checkout.cancelled) {
    return { ok: false, mode: 'server', cancelled: true };
  }

  if (!checkout.ok) {
    if (checkout.paymentId) {
      try {
        const refreshed = await fetchWalletBundle(user);
        const safePaymentId = checkout.paymentId.replace(/[^a-zA-Z0-9_-]/g, '');
        const matchingTx = refreshed.transactions.find(
          (tx) =>
            tx.id === `rzp_${safePaymentId}` ||
            (typeof tx.note === 'string' && tx.note.includes(checkout.paymentId!))
        );
        if (matchingTx) {
          return {
            ok: true,
            mode: refreshed.mode,
            wallet: refreshed.wallet,
            transaction: matchingTx,
            paymentId: checkout.paymentId,
            alreadyProcessed: true,
          };
        }
      } catch {
        // Return original error below
      }
    }

    return {
      ok: false,
      mode: 'server',
      error: checkout.error || 'Payment could not be completed.',
    };
  }

  return {
    ok: true,
    mode: 'server',
    wallet: checkout.wallet,
    transaction: checkout.transaction,
    paymentId: checkout.paymentId,
    alreadyProcessed: checkout.alreadyProcessed,
  };
}

/**
 * Permanently unlocks a paid episode via the server-authoritative `/api/coins/unlock` endpoint
 * (which invokes the atomic Postgres RPC `unlock_episode` with `FOR UPDATE` row locking).
 */
export async function unlockEpisodeWithCoinsApi(
  user: User | null,
  episode: Episode,
  story?: Story | null
): Promise<UnlockResult> {
  const effectivePrice = resolveEffectiveEpisodePrice(episode, story);

  if (!user) {
    return {
      ok: false,
      mode: 'server',
      error: 'Sign in first to unlock episodes with stars.',
    };
  }

  if (effectivePrice === 0) {
    return {
      ok: true,
      mode: 'server',
      freeEpisode: true,
    };
  }

  const res = await fetchApiJson<{
    ok?: boolean;
    error?: string;
    code?: string;
    alreadyUnlocked?: boolean;
    freeEpisode?: boolean;
    requiredCoins?: number;
    currentBalance?: number;
    shortfall?: number;
    wallet?: CoinWallet;
    transaction?: CoinTransaction;
    unlock?: EpisodeUnlockRecord;
  }>('/api/coins/unlock', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ episodeId: episode.id }),
  });

  if (res.unreachable) {
    return {
      ok: false,
      mode: 'server',
      error:
        res.error ||
        'Unlock server (/api/coins/unlock) is unreachable. Deploy with the API server enabled and check your Supabase environment variables.',
    };
  }

  if (res.status === 402 || res.code === 'insufficient_balance') {
    return {
      ok: false,
      mode: 'server',
      insufficientBalance: true,
      requiredCoins: res.data?.requiredCoins ?? effectivePrice,
      currentBalance: res.data?.currentBalance ?? 0,
      shortfall: res.data?.shortfall ?? effectivePrice,
      error: res.error || 'Not enough stars.',
    };
  }

  if (!res.ok) {
    return {
      ok: false,
      mode: 'server',
      error: res.error || 'Could not unlock episode.',
    };
  }

  return {
    ok: true,
    mode: 'server',
    alreadyUnlocked: Boolean(res.data?.alreadyUnlocked),
    freeEpisode: Boolean(res.data?.freeEpisode),
    wallet: res.data?.wallet,
    transaction: res.data?.transaction,
    unlock: res.data?.unlock,
  };
}

export async function updatePricingViaApi(
  _user: User,
  payload:
    | { targetType: 'episode'; episodeId: string; priceCoins: number }
    | { targetType: 'story'; storyId: string; priceOverrideCoins: number | null }
): Promise<{ ok: boolean; unreachable?: boolean; error?: string }> {
  const res = await fetchApiJson<{ ok?: boolean; error?: string }>('/api/coins/pricing', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  if (res.unreachable) {
    return { ok: false, unreachable: true, error: res.error };
  }
  if (!res.ok) {
    return { ok: false, error: res.error || 'Pricing update failed.' };
  }
  return { ok: true };
}

export async function adminAdjustWalletViaApi(
  _user: User,
  payload: {
    targetUid: string;
    type: Extract<CoinTransactionType, 'admin_adjust' | 'bonus' | 'refund'>;
    amount: number;
    note: string;
    episodeId?: string | null;
    storyId?: string | null;
  }
): Promise<{
  ok: boolean;
  unreachable?: boolean;
  wallet?: CoinWallet;
  transaction?: CoinTransaction;
  error?: string;
}> {
  const res = await fetchApiJson<{
    ok?: boolean;
    wallet?: CoinWallet;
    transaction?: CoinTransaction;
    error?: string;
  }>('/api/coins/admin-adjust', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  if (res.unreachable) {
    return { ok: false, unreachable: true, error: res.error };
  }
  if (!res.ok) {
    return { ok: false, error: res.error || 'Wallet adjustment failed.' };
  }
  return {
    ok: true,
    wallet: res.data?.wallet,
    transaction: res.data?.transaction,
  };
}
