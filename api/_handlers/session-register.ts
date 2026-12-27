import crypto from 'node:crypto';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import {
  requireAuth,
  sendAuthErrorResponse,
} from '../_lib/auth.js';
import { applyCorsHeaders } from '../_lib/cors.js';
import { sanitizeDeviceInfo } from '../_lib/dbMappers.js';
import {
  checkSingleDeviceConflict,
  evaluateMultiDeviceStrike,
  isDeviceWarningImmuneRole,
  resolveServerRoleTier,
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
 * Called after login with a fresh client-generated sessionId + persistent deviceId.
 * Enforces strict single-device login with 3-strike warning & auto-ban for Incharge,
 * Kalakaar, and Chaska accounts. Chief (Owner) and Co-Chief (Co-owner) are strictly immune.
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
    const deviceId =
      sanitizeSessionId(body.deviceId) ??
      sanitizeSessionId(body.sessionId) ??
      sessionId;
    const baseDeviceInfo = sanitizeDeviceInfo(body.deviceInfo);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const [{ data: existingSession }, { data: settingsRow }] = await Promise.all([
      supabase
        .from('sessions')
        .select('session_id, device_info, updated_at')
        .eq('user_id', uid)
        .maybeSingle(),
      supabase
        .from('site_settings')
        .select('branding')
        .eq('id', 'main')
        .maybeSingle(),
    ]);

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

    if (isImmune) {
      const deviceInfo = {
        ...baseDeviceInfo,
        deviceId,
        presence: 'active' as const,
        lastInteractionAt: nowMs,
      };
      const existingSid =
        typeof existingSession?.session_id === 'string'
          ? existingSession.session_id.trim()
          : '';
      // Keep an existing valid session row intact when another device connects for Chief/Co-Chief
      // so neither device ever triggers a conflict or session-replaced popup.
      if (!existingSid || existingSid.startsWith('revoked_')) {
        await supabase.from('sessions').upsert(
          {
            user_id: uid,
            session_id: sessionId,
            device_info: deviceInfo,
            updated_at: nowIso,
          },
          { onConflict: 'user_id' }
        );
      }
      await supabase
        .from('profiles')
        .update({ last_seen: nowIso, updated_at: nowIso })
        .eq('id', uid);

      res.status(200).json({
        status: 'active',
        immune: true,
        banned: false,
        sessionId,
        warningCount: 0,
        profile: auth.profile,
        activeDevice: {
          deviceId,
          sessionId,
          deviceInfo,
          presence: 'active',
          lastInteractionAt: nowMs,
          registeredAt: nowMs,
          lastSeen: nowMs,
        },
      });
      return;
    }

    // Enforce strict single-device login: block if a DIFFERENT device holds an active session lock
    const conflict = checkSingleDeviceConflict({
      existingSession: existingSession as Record<string, unknown> | null,
      incomingDeviceId: deviceId,
      incomingSessionId: sessionId,
      nowMs,
    });

    if (conflict.blocked) {
      const strike = evaluateMultiDeviceStrike({
        currentWarningCount: auth.profile.warningCount ?? 0,
        activeDeviceLabel: conflict.activeDeviceLabel,
        incomingDeviceLabel: baseDeviceInfo.label,
      });

      if (strike.action === 'ban') {
        const revokedSessionId = `revoked_ban_${crypto.randomUUID()}`;
        await Promise.all([
          supabase
            .from('profiles')
            .update({
              warning_count: strike.warningCount,
              banned: true,
              is_disabled: true,
              banned_at: nowIso,
              ban_reason: strike.banReason,
              updated_at: nowIso,
            })
            .eq('id', uid),
          supabase.from('sessions').upsert(
            {
              user_id: uid,
              session_id: revokedSessionId,
              device_info: {
                label: 'Banned (multi-device violation)',
                platform: baseDeviceInfo.platform,
                presence: 'inactive',
              },
              updated_at: nowIso,
            },
            { onConflict: 'user_id' }
          ),
          supabase.from('session_logs').insert({
            user_id: uid,
            device_id: deviceId,
            device_info: { ...baseDeviceInfo, deviceId },
            event_type: strike.eventType,
            warning_count_after: strike.warningCount,
            banned_after: true,
            note: strike.note,
          }),
        ]);

        res.status(403).json({
          ok: false,
          status: 'banned',
          code: 'account_banned',
          banned: true,
          warningCount: strike.warningCount,
          maxWarnings: strike.maxWarnings,
          reason: strike.banReason,
          error: strike.banReason,
        });
        return;
      }

      await Promise.all([
        supabase
          .from('profiles')
          .update({
            warning_count: strike.warningCount,
            updated_at: nowIso,
          })
          .eq('id', uid),
        supabase.from('session_logs').insert({
          user_id: uid,
          device_id: deviceId,
          device_info: { ...baseDeviceInfo, deviceId },
          event_type: strike.eventType,
          warning_count_after: strike.warningCount,
          banned_after: false,
          note: strike.note,
        }),
      ]);

      res.status(409).json({
        ok: false,
        status: 'blocked',
        code: 'DEVICE_ALREADY_ACTIVE',
        warningCount: strike.warningCount,
        maxWarnings: strike.maxWarnings,
        activeDeviceLabel: conflict.activeDeviceLabel ?? 'another device',
        lastSeen: conflict.lastSeenMs ?? null,
        error: strike.message,
      });
      return;
    }

    const deviceInfo = {
      ...baseDeviceInfo,
      deviceId,
      presence: 'active' as const,
      lastInteractionAt: nowMs,
    };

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
        device_id: deviceId,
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
        deviceId,
        sessionId,
        deviceInfo,
        presence: 'active',
        lastInteractionAt: nowMs,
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
