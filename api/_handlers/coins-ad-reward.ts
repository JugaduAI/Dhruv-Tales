import type { VercelRequest, VercelResponse } from '@vercel/node';
import { requireAuth, sendAuthErrorResponse } from '../_lib/auth.js';
import { applyCorsHeaders } from '../_lib/cors.js';
import { sanitizeSiteSettings } from '../_lib/siteSettingsPure.js';
import {
  canWatchRewardedAd,
  REWARDED_AD_NOTE_PREFIX,
  sanitizeRewardedAdConfig,
} from '../../src/utils/retentionLogic.js';

function parseBody(req: VercelRequest): Record<string, unknown> {
  if (!req.body) return {};
  if (typeof req.body === 'string') {
    try {
      return JSON.parse(req.body) as Record<string, unknown>;
    } catch {
      return {};
    }
  }
  return req.body as Record<string, unknown>;
}

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  if (applyCorsHeaders(req, res)) return;
  res.setHeader('Cache-Control', 'private, no-store');

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    res.status(405).json({ code: 'method_not_allowed', error: 'Use POST /api/coins/ad-reward.' });
    return;
  }

  try {
    const auth = await requireAuth(req);
    const { supabase, uid } = auth;
    const body = parseBody(req);

    if (body.completed !== true) {
      res.status(400).json({
        code: 'ad_not_completed',
        error: 'Stars are awarded only after finishing the rewarded ad.',
      });
      return;
    }

    // Load admin-configurable rewardedAdConfig from site_settings.branding
    const { data: settingsRow } = await supabase
      .from('site_settings')
      .select('branding')
      .eq('id', 'main')
      .maybeSingle();

    const settings = sanitizeSiteSettings(settingsRow ? { branding: settingsRow.branding } : null);
    const adConfig = sanitizeRewardedAdConfig(settings.branding.rewardedAdConfig);

    // Count rewarded ad claims made by this user today (UTC day boundary)
    const now = new Date();
    const startOfDayUtc = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
    ).toISOString();

    const { count, error: countErr } = await supabase
      .from('transactions')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', uid)
      .eq('type', 'bonus')
      .gte('created_at', startOfDayUtc)
      .ilike('note', `${REWARDED_AD_NOTE_PREFIX}%`);

    if (countErr) {
      throw new Error(`Unable to verify daily rewarded ad quota: ${countErr.message}`);
    }

    const watchedToday = count ?? 0;
    const eligibility = canWatchRewardedAd(adConfig, watchedToday);
    if (!eligibility.allowed) {
      res.status(429).json({
        code: eligibility.reason ?? 'daily_limit_reached',
        error:
          eligibility.reason === 'disabled'
            ? 'Rewarded ads are currently paused by an administrator.'
            : `Daily rewarded ad limit reached (${adConfig.dailyLimit}/${adConfig.dailyLimit}). Try again tomorrow.`,
      });
      return;
    }

    const adapterLabel =
      body.adapter === 'custom_adapter' ? 'custom_adapter' : 'preview_timer';
    const note = `${REWARDED_AD_NOTE_PREFIX} Completed rewarded ad (${adapterLabel}) · +${adConfig.rewardStars} Stars`;

    const { data: rpcResult, error: rpcError } = await supabase.rpc('admin_adjust_wallet', {
      p_user: uid,
      p_type: 'bonus',
      p_stars: adConfig.rewardStars,
      p_note: note,
      p_episode_id: null,
      p_story_id: null,
    });

    if (rpcError || !rpcResult || typeof rpcResult !== 'object') {
      throw new Error(rpcError?.message || 'admin_adjust_wallet RPC failed for ad reward.');
    }

    const result = rpcResult as {
      ok?: boolean;
      error?: string;
      wallet?: Record<string, unknown>;
      transaction?: Record<string, unknown>;
    };

    if (!result.ok) {
      res.status(400).json({
        code: 'reward_credit_failed',
        error: result.error ?? 'Unable to credit rewarded ad Stars right now.',
      });
      return;
    }

    res.status(200).json({
      ok: true,
      starsAwarded: adConfig.rewardStars,
      watchedToday: watchedToday + 1,
      dailyLimit: adConfig.dailyLimit,
      wallet: result.wallet,
      transaction: result.transaction,
    });
  } catch (err) {
    if (sendAuthErrorResponse(res, err)) return;
    console.error('[api/coins/ad-reward] Unexpected error:', err);
    res.status(500).json({
      code: 'internal_error',
      error: 'Unable to credit rewarded ad Stars right now.',
    });
  }
}
