import crypto from 'node:crypto';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import {
  requireAuth,
  sendAuthErrorResponse,
} from '../_lib/auth.js';
import { applyCorsHeaders } from '../_lib/cors.js';
import { sanitizeDeviceInfo } from '../_lib/dbMappers.js';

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

function sanitizeSessionId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length < 8 || trimmed.length > 128) return null;
  if (!/^[a-zA-Z0-9_-]+$/.test(trimmed)) return null;
  if (trimmed.startsWith('revoked_')) return null;
  return trimmed;
}

/**
 * POST /api/session/register
 * Called after login with a fresh client-generated sessionId (e.g. crypto.randomUUID()).
 * Upserts public.sessions so any older device immediately receives 401 SESSION_REPLACED.
 */
export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  if (applyCorsHeaders(req, res)) return;
  res.setHeader('Cache-Control', 'private, no-store');

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    res.status(405).json({ code: 'method_not_allowed', error: 'Use POST /api/session/register.' });
    return;
  }

  try {
    // Skip session check here because this call is registering the new session
    const auth = await requireAuth(req, { skipSessionCheck: true });
    const { supabase, uid } = auth;

    const body = parseBody(req);
    const sessionId =
      sanitizeSessionId(body.sessionId) ??
      sanitizeSessionId(body.deviceId) ??
      crypto.randomUUID();
    const deviceInfo = sanitizeDeviceInfo(body.deviceInfo);
    const nowIso = new Date().toISOString();
    const nowMs = Date.now();

    const { error: upsertErr } = await supabase.from('sessions').upsert(
      {
        user_id: uid,
        session_id: sessionId,
        device_info: deviceInfo,
        updated_at: nowIso,
      },
      { onConflict: 'user_id' }
    );

    if (upsertErr) {
      throw new Error(`Failed to upsert session: ${upsertErr.message}`);
    }

    await Promise.all([
      supabase
        .from('profiles')
        .update({ last_seen: nowIso, updated_at: nowIso })
        .eq('id', uid),
      supabase.from('session_logs').insert({
        user_id: uid,
        device_id: sessionId,
        device_info: deviceInfo,
        event_type: 'login_registered',
        warning_count_after: auth.profile.warningCount ?? 0,
        banned_after: false,
        note: `Active session registered on ${deviceInfo.label}.`,
      }),
    ]);

    res.status(200).json({
      status: 'active',
      banned: false,
      sessionId,
      warningCount: auth.profile.warningCount ?? 0,
      profile: auth.profile,
      activeDevice: {
        deviceId: sessionId,
        sessionId,
        deviceInfo,
        registeredAt: nowMs,
        lastSeen: nowMs,
      },
    });
  } catch (err) {
    if (sendAuthErrorResponse(res, err)) return;
    console.error('[api/session/register] Unexpected error:', err);
    res.status(500).json({
      code: 'internal_error',
      error: 'Unable to register device session right now.',
    });
  }
}
