import {validUnlockResult} from '../_lib/starResults.js';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { requireAuth, sendAuthErrorResponse } from '../_lib/auth.js';
import { applyCorsHeaders } from '../_lib/cors.js';
import { isValidId } from '../_lib/dbMappers.js';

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
    res.status(405).json({ code: 'method_not_allowed', error: 'Use POST /api/coins/unlock.' });
    return;
  }

  try {
    const auth = await requireAuth(req);
    const { supabase, uid } = auth;

    const body = parseBody(req);
    const episodeId = typeof body.episodeId === 'string' ? body.episodeId.trim() : '';
    if (!isValidId(episodeId)) {
      res.status(400).json({ code: 'invalid_episode', error: 'Provide a valid episodeId.' });
      return;
    }

    const rawExpectedPrice = body.expectedPrice;
    const hasExpectedPrice =
      typeof rawExpectedPrice === 'number' &&
      Number.isSafeInteger(rawExpectedPrice) &&
      rawExpectedPrice >= 0;

    if (!hasExpectedPrice) { res.status(400).json({code:'price_required',error:'Refresh the episode price.'}); return; }
    {
      const [epRes, existingUnlockRes] = await Promise.all([
        supabase
          .from('episodes')
          .select('id,story_id,price_stars,is_deleted')
          .eq('id', episodeId)
          .maybeSingle(),
        supabase
          .from('unlocks')
          .select('id')
          .eq('user_id', uid)
          .eq('episode_id', episodeId)
          .maybeSingle(),
      ]);

      if (epRes.error || existingUnlockRes.error) throw new Error('Price check unavailable');
      if (!epRes.data || epRes.data.is_deleted !== false) { res.status(404).json({code:'episode_not_found',error:'Episode unavailable.'}); return; }
      if (!epRes.data.story_id || !Number.isSafeInteger(epRes.data.price_stars)) throw new Error('Invalid episode');
      if (!existingUnlockRes.data) {
        const storyId = typeof epRes.data.story_id === 'string' ? epRes.data.story_id : '';
        let serverPrice = Math.max(0, Number(epRes.data.price_stars ?? 0));
        if (storyId) {
          const storyRes = await supabase
            .from('stories')
            .select('price_override_coins')
            .eq('id', storyId)
            .maybeSingle();
          if (storyRes.error || !storyRes.data ||
              (storyRes.data.price_override_coins !== null && !Number.isSafeInteger(storyRes.data.price_override_coins))) {
            throw new Error('Story unavailable');
          }
          if (
            !storyRes.error &&
            storyRes.data &&
            typeof storyRes.data.price_override_coins === 'number' &&
            Number.isFinite(storyRes.data.price_override_coins) &&
            storyRes.data.price_override_coins >= 0
          ) {
            serverPrice = Math.floor(storyRes.data.price_override_coins);
          }
        }
        if (serverPrice > rawExpectedPrice) {
          res.status(409).json({
            code: 'price_changed',
            error: `Episode price updated to ${serverPrice} Stars. Please review and confirm before unlocking.`,
            effectivePrice: serverPrice,
            requiredCoins: serverPrice,
            expectedPrice: rawExpectedPrice,
          });
          return;
        }
      }
    }

    const { data: rpcResult, error: rpcError } = await supabase.rpc('unlock_episode_checked', {
      p_user: uid,
      p_episode: episodeId,
      p_max_price: rawExpectedPrice,
    });

    if (rpcError || !rpcResult || typeof rpcResult !== 'object') {
      throw new Error(rpcError?.message || 'unlock_episode RPC failed.');
    }

    const result = rpcResult as Record<string, unknown>;
    if (result.status === 'price_changed' && typeof result.effectivePrice === 'number' &&
        Number.isSafeInteger(result.effectivePrice) && result.effectivePrice > rawExpectedPrice) {
      res.status(409).json({code:'price_changed',error:'Review the updated price.',effectivePrice:result.effectivePrice}); return;
    }
    if (result.status === 'daily_access') {
      res.status(409).json({code:'daily_access',error:'Already unlocked. Refresh this story.'}); return;
    }
    if (!validUnlockResult(result, uid, episodeId)) {
      throw new Error('Unconfirmed unlock result');
    }
    const status = String(result.status ?? '');

    if (status === 'episode_not_found') {
      res.status(404).json({ code: 'episode_not_found', error: 'Episode not found.' });
      return;
    }

    if (status === 'invalid_request') {
      res.status(400).json({
        code: 'invalid_episode',
        error: String(result.error ?? 'Provide a valid episodeId.'),
      });
      return;
    }

    if (status === 'free_episode') {
      res.status(200).json({
        unlocked: true,
        alreadyUnlocked: false,
        freeEpisode: true,
        effectivePrice: 0,
        wallet: result.wallet,
      });
      return;
    }

    if (status === 'already_unlocked') {
      res.status(200).json({
        unlocked: true,
        alreadyUnlocked: true,
        effectivePrice: result.effectivePrice,
        wallet: result.wallet,
        unlock: result.unlock,
      });
      return;
    }

    if (status === 'insufficient_balance') {
      res.status(402).json({
        code: 'insufficient_balance',
        error: String(result.error ?? 'Insufficient Star balance to unlock this episode.'),
        effectivePrice: result.effectivePrice,
        requiredCoins: result.effectivePrice,
        currentBalance: result.currentBalance,
        shortfall: result.shortfall,
      });
      return;
    }

    res.status(200).json({
      unlocked: true,
      alreadyUnlocked: false,
      effectivePrice: result.effectivePrice,
      wallet: result.wallet,
      transaction: result.transaction,
      unlock: result.unlock,
    });
  } catch (err) {
    if (sendAuthErrorResponse(res, err)) return;
    console.error('[api/coins/unlock] Unexpected error:', err);
    res.status(500).json({
      code: 'internal_error',
      error: 'Unable to unlock this episode right now.',
    });
  }
}
