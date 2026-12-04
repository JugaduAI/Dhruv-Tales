import type { VercelRequest, VercelResponse } from '@vercel/node';
import { requireAuth, sendAuthErrorResponse, writeAuditLog } from '../_lib/auth.js';
import { validatePriceChangePermission } from '../_lib/coinEngine.js';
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
    res.status(405).json({ code: 'method_not_allowed', error: 'Use POST /api/coins/pricing.' });
    return;
  }

  try {
    const auth = await requireAuth(req);
    const { supabase } = auth;

    const body = parseBody(req);
    const target = body.target;
    if (target !== 'episode_price' && target !== 'story_override') {
      res.status(400).json({
        code: 'invalid_target',
        error: 'target must be "episode_price" or "story_override".',
      });
      return;
    }

    const rawPrice = body.priceCoins;
    const priceCoins = rawPrice === null ? null : typeof rawPrice === 'number' ? rawPrice : NaN;

    const permission = validatePriceChangePermission({
      actorRole: auth.role,
      target,
      isExistingResource: true,
      newPriceCoins: priceCoins,
    });

    if (!permission.allowed) {
      const status = permission.code === 'invalid_price' ? 400 : 403;
      res.status(status).json({
        code: permission.code ?? 'forbidden',
        error: permission.error ?? 'Not authorized to change pricing.',
      });
      return;
    }

    const nowIso = new Date().toISOString();

    if (target === 'episode_price') {
      const episodeId = typeof body.episodeId === 'string' ? body.episodeId.trim() : '';
      if (!isValidId(episodeId)) {
        res.status(400).json({ code: 'invalid_episode', error: 'Provide a valid episodeId.' });
        return;
      }

      const { data: epRow } = await supabase
        .from('episodes')
        .select('id, title, price_stars')
        .eq('id', episodeId)
        .maybeSingle();

      if (!epRow) {
        res.status(404).json({ code: 'episode_not_found', error: 'Episode not found.' });
        return;
      }

      const prevPrice = Number(epRow.price_stars ?? 0);
      const epTitle = String(epRow.title ?? episodeId);

      const { error: updateErr } = await supabase
        .from('episodes')
        .update({ price_stars: priceCoins, updated_at: nowIso })
        .eq('id', episodeId);

      if (updateErr) throw new Error(updateErr.message);

      await writeAuditLog(supabase, {
        adminId: auth.uid,
        adminEmail: auth.email,
        action: 'episode_price_change',
        target: 'episodes',
        targetId: episodeId,
        summary: `Changed episode "${epTitle}" price from ${prevPrice} to ${priceCoins} stars`,
        details: { previousPrice: prevPrice, nextPrice: priceCoins },
      });

      res.status(200).json({
        updated: true,
        target: 'episode_price',
        episodeId,
        priceCoins,
      });
      return;
    }

    // target === 'story_override'
    const storyId = typeof body.storyId === 'string' ? body.storyId.trim() : '';
    if (!isValidId(storyId)) {
      res.status(400).json({ code: 'invalid_story', error: 'Provide a valid storyId.' });
      return;
    }

    const { data: storyRow } = await supabase
      .from('stories')
      .select('id, title, price_override_coins')
      .eq('id', storyId)
      .maybeSingle();

    if (!storyRow) {
      res.status(404).json({ code: 'story_not_found', error: 'Story not found.' });
      return;
    }

    const storyTitle = String(storyRow.title ?? storyId);
    const { error: storyUpdateErr } = await supabase
      .from('stories')
      .update({ price_override_coins: priceCoins, updated_at: nowIso })
      .eq('id', storyId);

    if (storyUpdateErr) throw new Error(storyUpdateErr.message);

    await writeAuditLog(supabase, {
      adminId: auth.uid,
      adminEmail: auth.email,
      action: 'story_price_override',
      target: 'stories',
      targetId: storyId,
      summary:
        priceCoins === null
          ? `Cleared story-level Star price override for "${storyTitle}"`
          : `Set story-level Star price override for "${storyTitle}" to ${priceCoins} stars`,
      details: { previousOverride: storyRow.price_override_coins, nextOverride: priceCoins },
    });

    res.status(200).json({
      updated: true,
      target: 'story_override',
      storyId,
      priceOverrideCoins: priceCoins,
    });
  } catch (err) {
    if (sendAuthErrorResponse(res, err)) return;
    console.error('[api/coins/pricing] Unexpected error:', err);
    res.status(500).json({
      code: 'internal_error',
      error: 'Unable to update pricing right now.',
    });
  }
}
