import type { VercelRequest, VercelResponse } from '@vercel/node';
import { requireAuth, sendAuthErrorResponse } from '../_lib/auth.js';
import { applyCorsHeaders } from '../_lib/cors.js';
import { doesLogoutOwnSession } from '../_lib/sessionPresenceCore.js';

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
    res.status(405).json({ code: 'method_not_allowed', error: 'Use POST /api/session/logout.' });
    return;
  }

  try {
    const auth = await requireAuth(req, { skipSessionCheck: true });
    const { supabase, uid } = auth;
    const body = parseBody(req);
    const requestedSessionId =
      typeof body.sessionId === 'string' && body.sessionId.trim()
        ? body.sessionId.trim()
        : auth.sessionId;
    const requestedDeviceId =
      typeof body.deviceId === 'string' && body.deviceId.trim() ? body.deviceId.trim() : null;

    const { data: existingSession } = await supabase
      .from('sessions')
      .select('session_id, device_info')
      .eq('user_id', uid)
      .maybeSingle();

    let clearedActiveDevice = false;
    if (
      doesLogoutOwnSession({
        existingSession: existingSession as Record<string, unknown> | null,
        requestedSessionId,
        requestedDeviceId,
      })
    ) {
      await supabase.from('sessions').delete().eq('user_id', uid);
      clearedActiveDevice = true;
    }

    const nowIso = new Date().toISOString();
    await Promise.all([
      supabase
        .from('profiles')
        .update({ last_seen: nowIso, updated_at: nowIso })
        .eq('id', uid),
      supabase.from('session_logs').insert({
        user_id: uid,
        device_id: requestedSessionId ?? null,
        device_info: null,
        event_type: 'logout',
        warning_count_after: auth.profile.warningCount ?? 0,
        banned_after: Boolean(auth.profile.banned),
        note: clearedActiveDevice
          ? 'User signed out and released active device session.'
          : 'User signed out from a non-active device.',
      }),
    ]);

    res.status(200).json({
      loggedOut: true,
      clearedActiveDevice,
    });
  } catch (err) {
    if (sendAuthErrorResponse(res, err)) return;
    console.error('[api/session/logout] Unexpected error:', err);
    res.status(500).json({
      code: 'internal_error',
      error: 'Unable to sign out device session right now.',
    });
  }
}
