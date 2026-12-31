import type { VercelRequest, VercelResponse } from '@vercel/node';
import { requireAuth, sendAuthErrorResponse } from '../_lib/auth.js';
import { applyCorsHeaders } from '../_lib/cors.js';
import {
  mapCoinPackageRow,
  mapEconomySettingsRow,
  mapTransactionRow,
  mapUnlockRow,
  mapWalletRow,
  type DbRow,
} from '../_lib/dbMappers.js';
import { DEFAULT_COIN_PACKAGES } from '../_lib/defaultCoinPackages.js';

const WALLET_COLUMNS = 'user_id,stars,lifetime_purchased,lifetime_spent,updated_at';
const TRANSACTION_COLUMNS =
  'id,user_id,type,stars,balance_after,razorpay_order_id,episode_id,story_id,creator_id,note,created_at';
const UNLOCK_COLUMNS =
  'id,user_id,episode_id,story_id,creator_id,price_paid_stars,transaction_id,unlocked_at';
const COIN_PACKAGE_COLUMNS =
  'id,name,name_hi,coins,bonus_coins,price_inr,active,sort_order,created_at,updated_at';
const ECONOMY_SETTINGS_COLUMNS =
  'id,daily_free_enabled,daily_free_limit,updated_at,updated_by_uid';

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  if (applyCorsHeaders(req, res)) return;
  res.setHeader('Cache-Control', 'private, no-store');

  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    res.status(405).json({ code: 'method_not_allowed', error: 'Use GET /api/coins/wallet.' });
    return;
  }

  try {
    const auth = await requireAuth(req);
    const { supabase, uid } = auth;

    const [walletRes, txRes, unlocksRes, pkgRes, economyRes] = await Promise.all([
      supabase.from('wallets').select(WALLET_COLUMNS).eq('user_id', uid).maybeSingle(),
      supabase
        .from('transactions')
        .select(TRANSACTION_COLUMNS)
        .eq('user_id', uid)
        .order('created_at', { ascending: false })
        .limit(200),
      supabase
        .from('unlocks')
        .select(UNLOCK_COLUMNS)
        .eq('user_id', uid)
        .order('unlocked_at', { ascending: false })
        .limit(500),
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

    if (walletRes.error || txRes.error) {
      console.error('[api/coins/wallet] Failed to query wallet or transactions:', walletRes.error ?? txRes.error);
      res.status(500).json({
        code: 'wallet_read_failed',
        error: 'Unable to load Star wallet right now.',
      });
      return;
    }

    const wallet = mapWalletRow(uid, (walletRes.data as DbRow | null) ?? null);
    const transactions = ((txRes.data as DbRow[] | null) ?? []).map(mapTransactionRow);

    let rawUnlockRows: DbRow[] = [];
    let unlocksOk = !unlocksRes.error;
    if (!unlocksRes.error && Array.isArray(unlocksRes.data)) {
      rawUnlockRows = unlocksRes.data as DbRow[];
    } else {
      const retryUnlocks = await supabase
        .from('unlocks')
        .select(UNLOCK_COLUMNS)
        .eq('user_id', uid)
        .limit(500);
      if (!retryUnlocks.error && Array.isArray(retryUnlocks.data)) {
        rawUnlockRows = retryUnlocks.data as DbRow[];
        unlocksOk = true;
      } else {
        console.error('[api/coins/wallet] Failed to query unlocks:', unlocksRes.error ?? retryUnlocks.error);
      }
    }

    const unlocks = rawUnlockRows.map(mapUnlockRow).filter((u) => Boolean(u.episodeId));
    const dbPackages = ((pkgRes.data as DbRow[] | null) ?? []).map(mapCoinPackageRow);
    const packages = dbPackages.length > 0 ? dbPackages : DEFAULT_COIN_PACKAGES;
    const economySettings = mapEconomySettingsRow((economyRes.data as DbRow | null) ?? null);

    res.status(200).json({
      wallet,
      transactions,
      unlocks,
      unlocksOk,
      packages,
      economySettings,
    });
  } catch (err) {
    if (sendAuthErrorResponse(res, err)) return;
    console.error('[api/coins/wallet] Unexpected error:', err);
    res.status(500).json({
      code: 'internal_error',
      error: 'Unable to load Star wallet right now.',
    });
  }
}
