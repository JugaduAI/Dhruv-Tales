import type { VercelRequest, VercelResponse } from '@vercel/node';
import type { CoinTransactionType } from '../../src/types/index.js';
import { requireAdmin, sendAuthErrorResponse, writeAuditLog } from '../_lib/auth.js';
import { applyCorsHeaders } from '../_lib/cors.js';
import { isValidId, isValidUuid } from '../_lib/dbMappers.js';

const ALLOWED_TYPES = new Set<Extract<CoinTransactionType, 'admin_adjust' | 'bonus' | 'refund'>>([
  'admin_adjust',
  'bonus',
  'refund',
]);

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
    res.status(405).json({ code: 'method_not_allowed', error: 'Use POST /api/coins/admin-adjust.' });
    return;
  }

  try {
    const auth = await requireAdmin(req);
    const { supabase } = auth;

    const body = parseBody(req);
    const targetUid = typeof body.targetUid === 'string' ? body.targetUid.trim() : '';
    const txType = body.type as Extract<CoinTransactionType, 'admin_adjust' | 'bonus' | 'refund'>;
    const amount = typeof body.amount === 'number' ? Math.trunc(body.amount) : NaN;
    const note = typeof body.note === 'string' ? body.note.trim() : '';
    const episodeId =
      typeof body.episodeId === 'string' && isValidId(body.episodeId.trim())
        ? body.episodeId.trim()
        : null;
    const storyId =
      typeof body.storyId === 'string' && isValidId(body.storyId.trim())
        ? body.storyId.trim()
        : null;

    if (!isValidUuid(targetUid)) {
      res.status(400).json({ code: 'invalid_user', error: 'Provide a valid targetUid.' });
      return;
    }
    if (!ALLOWED_TYPES.has(txType)) {
      res.status(400).json({
        code: 'invalid_type',
        error: 'type must be "admin_adjust", "bonus", or "refund".',
      });
      return;
    }
    if (!Number.isFinite(amount) || amount === 0) {
      res.status(400).json({
        code: 'invalid_adjustment',
        error: 'Amount must be a non-zero integer.',
      });
      return;
    }
    if (note.length < 3) {
      res.status(400).json({
        code: 'reason_required',
        error: 'A written reason is required when adding or deducting stars (minimum 3 characters).',
      });
      return;
    }

    const { data: rpcResult, error: rpcError } = await supabase.rpc('admin_adjust_wallet', {
      p_user: targetUid,
      p_type: txType,
      p_stars: amount,
      p_note: note,
      p_episode_id: episodeId,
      p_story_id: storyId,
    });

    if (rpcError || !rpcResult || typeof rpcResult !== 'object') {
      throw new Error(rpcError?.message || 'admin_adjust_wallet RPC failed.');
    }

    const result = rpcResult as {
      ok?: boolean;
      error?: string;
      wallet?: { balance?: number } & Record<string, unknown>;
      transaction?: Record<string, unknown>;
    };

    if (!result.ok) {
      res.status(400).json({
        code: 'invalid_adjustment',
        error: result.error ?? 'Unable to apply wallet adjustment.',
      });
      return;
    }

    await writeAuditLog(supabase, {
      adminId: auth.uid,
      adminEmail: auth.email,
      action: 'wallet_admin_adjust',
      target: 'wallets',
      targetId: targetUid,
      summary: `Admin ${txType} of ${amount > 0 ? `+${amount}` : amount} stars for ${targetUid} (new balance: ${result.wallet?.balance ?? 0}) — ${note}`.slice(
        0,
        400
      ),
      details: {
        type: txType,
        amount,
        note,
        episodeId,
        storyId,
        newBalance: result.wallet?.balance ?? null,
      },
    });

    res.status(200).json({
      wallet: result.wallet,
      transaction: result.transaction,
    });
  } catch (err) {
    if (sendAuthErrorResponse(res, err)) return;
    console.error('[api/coins/admin-adjust] Unexpected error:', err);
    res.status(500).json({
      code: 'internal_error',
      error: 'Unable to adjust user Star wallet right now.',
    });
  }
}
