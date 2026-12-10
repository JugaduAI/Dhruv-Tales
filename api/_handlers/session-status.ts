import type { VercelRequest, VercelResponse } from '@vercel/node';
import { applyCorsHeaders } from '../_lib/cors.js';
import { isValidUuid } from '../_lib/dbMappers.js';
import { getSupabaseAdmin } from '../_lib/supabaseAdmin.js';

/**
 * GET /api/session/status?uid=<uuid>
 *
 * Minimal, privacy-safe endpoint polled by the AccountBannedScreen overlay so that
 * as soon as an administrator unbans an account, the locked screen refreshes
 * automatically without exposing any user PII (returns only `{ ok, banned }`).
 */
export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  if (applyCorsHeaders(req, res)) return;
  res.setHeader('Cache-Control', 'private, no-store, max-age=0');

  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    res.status(405).json({ code: 'method_not_allowed', error: 'Use GET /api/session/status.' });
    return;
  }

  const rawUid = Array.isArray(req.query.uid) ? req.query.uid[0] : req.query.uid;
  const uid = typeof rawUid === 'string' ? rawUid.trim() : '';

  if (!isValidUuid(uid)) {
    res.status(400).json({ code: 'invalid_user', error: 'Valid uid query parameter is required.' });
    return;
  }

  try {
    const supabase = getSupabaseAdmin();
    const { data, error } = await supabase
      .from('profiles')
      .select('banned, is_disabled')
      .eq('id', uid)
      .maybeSingle();

    if (error) {
      throw new Error(error.message);
    }

    const banned = Boolean(data?.banned || data?.is_disabled);
    res.status(200).json({
      ok: true,
      banned,
    });
  } catch (err) {
    console.error('[api/session/status] Unexpected error:', err);
    res.status(503).json({
      ok: false,
      code: 'status_unavailable',
      error: 'Unable to check account status right now.',
    });
  }
}
