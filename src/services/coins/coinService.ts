import {recordWalletRead} from '../diagnostics/perfDiagnostics';
import {matchingPurchase} from '../payments/confirmation';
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
import { CACHE_TTLS, publicAppCache } from '../cache/appCache';
import { DEFAULT_COIN_PACKAGES } from '../payments/PaymentProvider';
import { checkoutGateway } from '../payments/checkoutGateway';
import {
  isUncertainUnlockOutcome,
  removePendingPaymentRef,
} from './walletSync';

export type CoinRuntimeMode = 'server' | 'supabase';

export interface WalletBundle {
  wallet: CoinWallet;
  transactions: CoinTransaction[];
  unlocks: EpisodeUnlockRecord[];
  walletOk?: boolean;
  transactionsOk?: boolean;
  unlocksOk?: boolean;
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
  priceChanged?: boolean;
  pendingVerification?: boolean;
  reconciled?: boolean;
  unreachable?: boolean;
  serverPrice?: number;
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

function normalizeUnlockRecord(
  raw: Record<string, unknown>,
  fallbackUid: string
): EpisodeUnlockRecord {
  const rawEpisodeId = raw.episodeId ?? raw.episode_id ?? '';
  const rawStoryId = raw.storyId ?? raw.story_id ?? '';
  const rawUid = raw.uid ?? raw.user_id ?? fallbackUid;
  const rawCreatorId = raw.creatorId ?? raw.creator_id ?? '';
  const rawTxId = raw.transactionId ?? raw.transaction_id ?? '';
  const rawPrice = raw.pricePaidCoins ?? raw.price_paid_stars ?? 0;
  return {
    id: String(raw.id ?? '').trim(),
    uid: String(rawUid).trim(),
    episodeId: String(rawEpisodeId).trim(),
    storyId: String(rawStoryId).trim(),
    creatorId: String(rawCreatorId).trim(),
    pricePaidCoins:
      typeof rawPrice === 'number' && Number.isFinite(rawPrice)
        ? Math.max(0, Math.floor(rawPrice))
        : 0,
    transactionId: String(rawTxId).trim(),
    unlockedAt: isoToMs(raw.unlockedAt ?? raw.unlocked_at),
  };
}

const WALLET_COLUMNS = 'user_id,stars,lifetime_purchased,lifetime_spent,updated_at';
const TRANSACTION_COLUMNS =
  'id,user_id,type,stars,balance_after,razorpay_order_id,amount_inr,episode_id,story_id,creator_id,note,created_at';
const UNLOCK_COLUMNS =
  'id,user_id,episode_id,story_id,creator_id,price_paid_stars,transaction_id,unlocked_at';
const COIN_PACKAGE_COLUMNS =
  'id,name,name_hi,coins,bonus_coins,price_inr,active,sort_order,created_at,updated_at';
const ECONOMY_SETTINGS_COLUMNS =
  'id,daily_free_enabled,daily_free_limit,updated_at,updated_by_uid';

const PUBLIC_ECONOMY_CACHE_KEY = 'economy:public_config';

export function invalidateEconomyConfigCache(): void {
  publicAppCache.invalidate(PUBLIC_ECONOMY_CACHE_KEY);
}

async function fetchDirectUnlocksForUser(
  uid: string
): Promise<{ ok: boolean; unlocks: EpisodeUnlockRecord[] }> {
  try {
    const primary = await supabase
      .from('unlocks')
      .select(UNLOCK_COLUMNS)
      .eq('user_id', uid)
      .order('unlocked_at', { ascending: false })
      .limit(500);
    if (!primary.error && Array.isArray(primary.data)) {
      return {
        ok: true,
        unlocks: primary.data
          .map((raw) => normalizeUnlockRecord(raw as Record<string, unknown>, uid))
          .filter((u) => Boolean(u.episodeId)),
      };
    }

    const fallback = await supabase
      .from('unlocks')
      .select(UNLOCK_COLUMNS)
      .eq('user_id', uid)
      .limit(500);
    if (!fallback.error && Array.isArray(fallback.data)) {
      return {
        ok: true,
        unlocks: fallback.data
          .map((raw) => normalizeUnlockRecord(raw as Record<string, unknown>, uid))
          .filter((u) => Boolean(u.episodeId)),
      };
    }
    return { ok: false, unlocks: [] };
  } catch {
    return { ok: false, unlocks: [] };
  }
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
 * cached in publicAppCache with request coalescing so repeated boot/wallet
 * refreshes do not issue duplicate queries.
 */
export async function fetchPublicEconomyConfig(
  options?: { forceRefresh?: boolean }
): Promise<{
  packages: CoinPackage[];
  economySettings: EconomySettings;
}> {
  if (!isSupabaseConfigured) {
    return {
      packages: DEFAULT_COIN_PACKAGES,
      economySettings: DEFAULT_ECONOMY_SETTINGS,
    };
  }

  return publicAppCache.getOrLoad(
    PUBLIC_ECONOMY_CACHE_KEY,
    CACHE_TTLS.ECONOMY_CONFIG_MS,
    async () => {
      const [pkgRes, ecoRes] = await Promise.all([
        supabase
          .from('coin_packages')
          .select(COIN_PACKAGE_COLUMNS)
          .eq('active', true)
          .order('sort_order', { ascending: true }),
        supabase
          .from('economy_settings')
          .select(ECONOMY_SETTINGS_COLUMNS)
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
    },
    {
      forceRefresh: options?.forceRefresh,
    }
  ).catch(() => ({
    packages: DEFAULT_COIN_PACKAGES,
    economySettings: DEFAULT_ECONOMY_SETTINGS,
  }));
}

/**
 * Fetches the authenticated user's Star wallet, ledger transactions, and episode unlocks.
 * Prefers the backend `/api/coins/wallet` route (which already returns packages & settings)
 * and only queries public economy config directly if the API route omits them or is unreachable.
 */
export async function fetchWalletBundle(user: User | null): Promise<WalletBundle> {
  if (!user || !isSupabaseConfigured) {
    const publicConfig = await fetchPublicEconomyConfig();
    return {
      wallet: createEmptyWallet(user?.id ?? 'guest'),
      transactions: [],
      unlocks: [],
      walletOk: true,
      transactionsOk: true,
      unlocksOk: true,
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
      unlocksOk?: boolean;
      packages?: CoinPackage[];
      economySettings?: EconomySettings;
    }>('/api/coins/wallet', { method: 'GET' });

    if (apiRes.ok && apiRes.data?.wallet) {
      const transactions = Array.isArray(apiRes.data.transactions) ? apiRes.data.transactions : [];
      let unlocks = (Array.isArray(apiRes.data.unlocks) ? apiRes.data.unlocks : [])
        .map((raw) => normalizeUnlockRecord(raw as unknown as Record<string, unknown>, user.id))
        .filter((u) => Boolean(u.episodeId));
      let unlocksOk = apiRes.data.unlocksOk !== false;

      const hasSpendTxForEpisode = transactions.some(
        (tx) => tx.type === 'spend' && Boolean(tx.episodeId)
      );
      if (!unlocksOk || (unlocks.length === 0 && hasSpendTxForEpisode)) {
        const directUnlocks = await fetchDirectUnlocksForUser(user.id);
        if (directUnlocks.ok) {
          unlocks = directUnlocks.unlocks;
          unlocksOk = true;
        }
      }

      const hasApiPackages = Array.isArray(apiRes.data.packages) && apiRes.data.packages.length > 0;
      const hasApiEco = Boolean(apiRes.data.economySettings);
      const fallbackConfig =
        hasApiPackages && hasApiEco ? null : await fetchPublicEconomyConfig();
      const packages = hasApiPackages
        ? (apiRes.data.packages as CoinPackage[])
        : fallbackConfig!.packages;
      const economySettings = hasApiEco
        ? (apiRes.data.economySettings as EconomySettings)
        : fallbackConfig!.economySettings;

      // Keep the shared public economy cache warm from the API response so subsequent
      // catalog/wallet views skip redundant Supabase reads.
      if (hasApiPackages && hasApiEco) {
        publicAppCache.set(
          PUBLIC_ECONOMY_CACHE_KEY,
          { packages, economySettings },
          CACHE_TTLS.ECONOMY_CONFIG_MS
        );
      }

      return {
        wallet: apiRes.data.wallet,
        transactions,
        unlocks,
        walletOk: apiRes.data.wallet.uid === user.id,
        transactionsOk: Array.isArray(apiRes.data.transactions),
        unlocksOk,
        packages,
        economySettings,
        mode: 'server',
      };
    }
  } catch {
    // Fall through to read-only Supabase queries
  }

  const publicConfig = await fetchPublicEconomyConfig();

  try {
    const [walletRes, txRes, directUnlocks] = await Promise.all([
      supabase.from('wallets').select(WALLET_COLUMNS).eq('user_id', user.id).maybeSingle(),
      supabase
        .from('transactions')
        .select(TRANSACTION_COLUMNS)
        .eq('user_id', user.id)
        .order('created_at', { ascending: false })
        .limit(100),
      fetchDirectUnlocksForUser(user.id),
    ]);

    const walletOk = !walletRes.error;
    const transactionsOk = !txRes.error;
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
      orderId: typeof raw.razorpay_order_id === 'string' ? raw.razorpay_order_id : undefined,
      type: (raw.type as CoinTransactionType) ?? 'purchase',
      amount: Number(raw.stars ?? 0),
      balanceAfter: Number(raw.balance_after ?? 0),
      episodeId: typeof raw.episode_id === 'string' ? raw.episode_id : null,
      storyId: typeof raw.story_id === 'string' ? raw.story_id : null,
      creatorId: typeof raw.creator_id === 'string' ? raw.creator_id : null,
      createdAt: isoToMs(raw.created_at),
      note: String(raw.note ?? ''),
    }));

    return {
      wallet,
      transactions,
      unlocks: directUnlocks.unlocks,
      walletOk,
      transactionsOk,
      unlocksOk: directUnlocks.ok,
      packages: publicConfig.packages,
      economySettings: publicConfig.economySettings,
      mode: 'supabase',
    };
  } catch {
    return {
      wallet: createEmptyWallet(user.id),
      transactions: [],
      unlocks: [],
      walletOk: false,
      transactionsOk: false,
      unlocksOk: false,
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
export async function purchaseStarPack(
  user: User | null,
  coinPackage: CoinPackage,
  prefill?: { name?: string; email?: string },
  recheckOnly = false
): Promise<PurchaseResult> {
  if (!user) {
    return { ok: false, mode: 'server', error: 'Sign in first to purchase stars.' };
  }

  const checkout = await checkoutGateway.checkout(user, coinPackage, prefill, recheckOnly);

  if (checkout.cancelled) {
    return { ok: false, mode: 'server', cancelled: true };
  }

  if (!checkout.ok) {
    if (checkout.paymentId) {
      try {
        recordWalletRead('verification_fallback');
        const refreshed = await fetchWalletBundle(user);
        const paymentId = checkout.paymentId;
        const matchingTx = refreshed.transactions.find(tx =>
          matchingPurchase(tx, user.id, paymentId, coinPackage.coins + coinPackage.bonusCoins)
        );
        if (matchingTx && refreshed.wallet.uid === user.id && refreshed.walletOk !== false) {
          checkoutGateway.clear(user.id, coinPackage.id, paymentId);
          removePendingPaymentRef(user.id, { paymentId, packageId: coinPackage.id });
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
  story?: Story | null,
  options?: { expectedPriceCoins?: number }
): Promise<UnlockResult> {
  const effectivePrice = resolveEffectiveEpisodePrice(episode, story);
  const expectedPriceCoins =
    typeof options?.expectedPriceCoins === 'number' &&
    Number.isSafeInteger(options.expectedPriceCoins) &&
    options.expectedPriceCoins >= 0
      ? options.expectedPriceCoins
      : effectivePrice;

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
    unlocked?: boolean;
    alreadyUnlocked?: boolean;
    freeEpisode?: boolean;
    effectivePrice?: number;
    requiredCoins?: number;
    currentBalance?: number;
    shortfall?: number;
    wallet?: CoinWallet;
    transaction?: CoinTransaction;
    unlock?: EpisodeUnlockRecord;
  }>('/api/coins/unlock', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      episodeId: episode.id,
      expectedPrice: expectedPriceCoins,
    }),
  });

  if (res.code === 'price_changed') {
    const serverPrice = res.data?.effectivePrice ?? res.data?.requiredCoins ?? effectivePrice;
    return {
      ok: false,
      mode: 'server',
      priceChanged: true,
      serverPrice,
      requiredCoins: serverPrice,
      error:
        res.error ||
        `Episode price updated to ${serverPrice} Stars. Please review and confirm before unlocking.`,
    };
  }

  if (res.status === 402 || res.code === 'insufficient_balance') {
    return {
      ok: false,
      mode: 'server',
      insufficientBalance: true,
      requiredCoins: res.data?.requiredCoins ?? res.data?.effectivePrice ?? effectivePrice,
      currentBalance: res.data?.currentBalance ?? 0,
      shortfall: res.data?.shortfall ?? effectivePrice,
      error: res.error || 'Not enough stars.',
    };
  }

  if (isUncertainUnlockOutcome(res)) {
    return {
      ok: false,
      mode: 'server',
      unreachable: Boolean(res.unreachable),
      pendingVerification: true,
      error:
        res.error ||
        'Connection interrupted while confirming unlock. Checking your wallet before retrying.',
    };
  }

  if (!res.ok || res.data?.unlocked !== true || (!res.data.freeEpisode && res.data.unlock?.episodeId !== episode.id)) {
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
