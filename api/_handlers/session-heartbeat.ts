import type { VercelRequest, VercelResponse } from '@vercel/node';
import { requireAuth, sendAuthErrorResponse } from '../_lib/auth.js';
import { applyCorsHeaders } from '../_lib/cors.js';
import { sanitizeDeviceInfo } from '../_lib/dbMappers.js';
import {
  isDeviceWarningImmuneRole,
  parseTimestampMs,
  resolveServerRoleTier,
  shouldWriteProfileLastSeen,
} from '../_lib/sessionPresenceCore.js';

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

/**
 * POST /api/session/heartbeat
 *
 * Updates the signed-in user's live interaction presence (`active` vs `inactive`)
 * in `public.sessions` and verifies that the current browser still owns the active
 * single-device session. If another device took over or an admin revoked the session,
 * returns HTTP 401 `SESSION_REPLACED` so the displaced device logs out immediately.
 * Chief (Owner) and Co-Chief (Co-owner) are exempt from single-device displacement.
 */
export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  if (applyCorsHeaders(req, res)) return;
  res.setHeader('Cache-Control', 'private, no-store');

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    res.status(405).json({ code: 'method_not_allowed', error: 'Use POST /api/session/heartbeat.' });
    return;
  }

  try {
    const auth = await requireAuth(req, { skipSessionCheck: true });
    const { supabase, uid } = auth;
    const body = parseBody(req);

    const sessionId =
      typeof body.sessionId === 'string' ? body.sessionId.trim().slice(0, 128) : '';
    const deviceId =
      typeof body.deviceId === 'string' ? body.deviceId.trim().slice(0, 128) : '';
    const presence: 'active' | 'inactive' =
      body.presence === 'inactive' ? 'inactive' : 'active';

    if (!sessionId) {
      res.status(400).json({ code: 'missing_session_id', error: 'Missing sessionId.' });
      return;
    }

    const [{ data: existing, error: existingErr }, { data: settingsRow }] = await Promise.all([
      supabase
        .from('sessions')
        .select('user_id, session_id, device_info, updated_at')
        .eq('user_id', uid)
        .maybeSingle(),
      supabase
        .from('site_settings')
        .select('branding')
        .eq('id', 'main')
        .maybeSingle(),
    ]);

    if (existingErr) {
      throw new Error(`Failed to read session: ${existingErr.message}`);
    }

    const branding =
      settingsRow?.branding && typeof settingsRow.branding === 'object'
        ? (settingsRow.branding as Record<string, unknown>)
        : null;
    const roleDirectory =
      branding?.roleDirectory && typeof branding.roleDirectory === 'object'
        ? (branding.roleDirectory as Record<string, unknown>)
        : null;
    const actorTier = resolveServerRoleTier({
      uid,
      dbRole: auth.profile.role,
      roleDirectory,
    });
    const isImmune = isDeviceWarningImmuneRole(actorTier);

    const currentSid =
      typeof existing?.session_id === 'string' ? existing.session_id.trim() : '';
    if (!isImmune && (!currentSid || currentSid.startsWith('revoked_') || currentSid !== sessionId)) {
      res.status(401).json({
        ok: false,
        code: 'SESSION_REPLACED',
        error:
          'Your session ended because this account was signed in on another device or signed out.',
      });
      return;
    }

    const prevLastSeenMs = parseTimestampMs(auth.profile.lastSeen);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    if (isImmune && currentSid !== sessionId) {
      if (
        presence === 'active' &&
        shouldWriteProfileLastSeen({ previousLastSeenMs: prevLastSeenMs, nowMs })
      ) {
        await supabase.from('profiles').update({ last_seen: nowIso }).eq('id', uid);
      }
      res.status(200).json({
        ok: true,
        immune: true,
        sessionId,
        presence,
        updatedAt: nowMs,
      });
      return;
    }

    const prevInfo = sanitizeDeviceInfo(existing?.device_info);
    const incomingInfo = body.deviceInfo ? sanitizeDeviceInfo(body.deviceInfo) : null;
    const presenceChanged = prevInfo.presence !== presence;

    const nextDeviceInfo = {
      ...prevInfo,
      ...(incomingInfo
        ? {
            label: incomingInfo.label,
            platform: incomingInfo.platform,
            userAgent: incomingInfo.userAgent,
          }
        : {}),
      deviceId: deviceId || prevInfo.deviceId || sessionId,
      presence,
      lastInteractionAt:
        presence === 'active' ? nowMs : prevInfo.lastInteractionAt ?? nowMs,
    };

    const { error: updateErr } = await supabase
      .from('sessions')
      .update({
        device_info: nextDeviceInfo,
        updated_at: nowIso,
      })
      .eq('user_id', uid)
      .eq('session_id', sessionId);

    if (updateErr) {
      throw new Error(`Failed to update session presence: ${updateErr.message}`);
    }

    if (
      presence === 'active' &&
      shouldWriteProfileLastSeen({
        previousLastSeenMs: prevLastSeenMs,
        nowMs,
        presenceChanged,
      })
    ) {
      await supabase
        .from('profiles')
        .update({ last_seen: nowIso })
        .eq('id', uid);
    }

    res.status(200).json({
      ok: true,
      sessionId,
      presence,
      updatedAt: nowMs,
    });
  } catch (err) {
    if (sendAuthErrorResponse(res, err)) return;
    console.error('[api/session/heartbeat] Unexpected error:', err);
    res.status(500).json({
      code: 'internal_error',
      error: 'Unable to update session presence right now.',
    });
  }
}
