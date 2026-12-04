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
      supabase.from('wallets').select('*').eq('user_id', uid).maybeSingle(),
      supabase
        .from('transactions')
        .select('*')
        .eq('user_id', uid)
        .order('created_at', { ascending: false })
        .limit(200),
      supabase
        .from('unlocks')
        .select('*')
        .eq('user_id', uid)
        .order('unlocked_at', { ascending: false })
        .limit(500),
      supabase.from('coin_packages').select('*').eq('active', true).order('sort_order', { ascending: true }),
      supabase.from('economy_settings').select('*').eq('id', 'economy').maybeSingle(),
    ]);

    const wallet = mapWalletRow(uid, (walletRes.data as DbRow | null) ?? null);
    const transactions = ((txRes.data as DbRow[] | null) ?? []).map(mapTransactionRow);
    const unlocks = ((unlocksRes.data as DbRow[] | null) ?? []).map(mapUnlockRow);
    const dbPackages = ((pkgRes.data as DbRow[] | null) ?? []).map(mapCoinPackageRow);
    const packages = dbPackages.length > 0 ? dbPackages : DEFAULT_COIN_PACKAGES;
    const economySettings = mapEconomySettingsRow((economyRes.data as DbRow | null) ?? null);

    res.status(200).json({
      wallet,
      transactions,
      unlocks,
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
