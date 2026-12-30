import crypto from 'node:crypto';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import type { AdminSessionActionType, AuditActionType } from '../../src/types/index.js';
import { requireAdmin, sendAuthErrorResponse, writeAuditLog } from '../_lib/auth.js';
import { applyCorsHeaders } from '../_lib/cors.js';
import { isValidUuid } from '../_lib/dbMappers.js';
import {
  getServerRoleRank,
  resolveServerRoleTier,
} from '../_lib/sessionPresenceCore.js';

const ALLOWED_ACTIONS = new Set<AdminSessionActionType>([
  'ban',
  'unban',
  'reset_warnings',
  'force_logout',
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
    res.status(405).json({ code: 'method_not_allowed', error: 'Use POST /api/session/admin.' });
    return;
  }

  try {
    const auth = await requireAdmin(req);
    const { supabase } = auth;

    const body = parseBody(req);
    const targetUid = typeof body.targetUid === 'string' ? body.targetUid.trim() : '';
    const action = body.action as AdminSessionActionType;
    const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 300) : '';
    const warningCountOverride =
      typeof body.warningCount === 'number' && Number.isFinite(body.warningCount)
        ? Math.max(0, Math.min(10, Math.floor(body.warningCount)))
        : 0;

    if (!isValidUuid(targetUid)) {
      res.status(400).json({ code: 'invalid_user', error: 'Provide a valid targetUid.' });
      return;
    }
    if (!ALLOWED_ACTIONS.has(action)) {
      res.status(400).json({
        code: 'invalid_action',
        error: 'action must be "ban", "unban", "reset_warnings", or "force_logout".',
      });
      return;
    }
    if ((action === 'ban' || action === 'force_logout') && targetUid === auth.uid) {
      res.status(400).json({
        code: 'invalid_request',
        error: 'You cannot ban or force-logout your own administrator account.',
      });
      return;
    }

    const [{ data: targetProfile, error: targetErr }, { data: settingsRow }] = await Promise.all([
      supabase
        .from('profiles')
        .select('id,email,phone_number,display_name,role,banned,is_disabled,warning_count,ban_reason')
        .eq('id', targetUid)
        .maybeSingle(),
      supabase.from('site_settings').select('branding').eq('id', 'main').maybeSingle(),
    ]);

    if (targetErr) {
      throw new Error(targetErr.message);
    }
    if (!targetProfile) {
      res.status(404).json({ code: 'user_not_found', error: 'User profile not found.' });
      return;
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
      uid: auth.uid,
      dbRole: auth.profile.role,
      roleDirectory,
    });
    const targetTier = resolveServerRoleTier({
      uid: targetUid,
      dbRole: String(targetProfile.role ?? 'listener'),
      roleDirectory,
    });
    if (targetUid !== auth.uid && getServerRoleRank(actorTier) <= getServerRoleRank(targetTier)) {
      res.status(403).json({
        code: 'forbidden_hierarchy',
        error: 'You cannot moderate a user with an equal or higher role.',
      });
      return;
    }

    const targetLabel = String(
      targetProfile.email || targetProfile.phone_number || targetProfile.display_name || targetUid
    );
    const nowIso = new Date().toISOString();

    let nextBanned = Boolean(targetProfile.banned);
    let nextIsDisabled = Boolean(targetProfile.is_disabled);
    let nextWarningCount =
      typeof targetProfile.warning_count === 'number' ? targetProfile.warning_count : 0;
    let nextBanReason: string | null =
      typeof targetProfile.ban_reason === 'string' ? targetProfile.ban_reason : null;
    let clearedActiveDevice = false;
    let auditAction: AuditActionType = 'user_force_logout';
    let sessionEventType = 'admin_force_logout';
    let summary = '';

    const profileUpdate: Record<string, unknown> = { updated_at: nowIso };

    if (action === 'ban') {
      nextBanned = true;
      nextIsDisabled = true;
      nextBanReason = reason || 'Banned by administrator.';
      profileUpdate.banned = true;
      profileUpdate.is_disabled = true;
      profileUpdate.banned_at = nowIso;
      profileUpdate.ban_reason = nextBanReason;
      clearedActiveDevice = true;
      auditAction = 'user_ban';
      sessionEventType = 'admin_ban';
      summary = `Banned user ${targetLabel}: ${nextBanReason}`;
    } else if (action === 'unban') {
      nextBanned = false;
      nextIsDisabled = false;
      nextBanReason = null;
      nextWarningCount = Math.min(2, warningCountOverride);
      profileUpdate.banned = false;
      profileUpdate.is_disabled = false;
      profileUpdate.banned_at = null;
      profileUpdate.ban_reason = null;
      profileUpdate.warning_count = nextWarningCount;
      auditAction = 'user_unban';
      sessionEventType = 'admin_unban';
      summary = `Unbanned user ${targetLabel}${reason ? `: ${reason}` : ''}`;
    } else if (action === 'reset_warnings') {
      nextWarningCount = warningCountOverride;
      profileUpdate.warning_count = nextWarningCount;
      auditAction = 'user_warnings_reset';
      sessionEventType = 'admin_reset_warnings';
      summary = `Set warnings for ${targetLabel} to ${nextWarningCount}${reason ? `: ${reason}` : ''}`;
    } else {
      // force_logout: overwrite sessions.session_id with a revoked marker so any existing device immediately gets 401 SESSION_REPLACED
      clearedActiveDevice = true;
      auditAction = 'user_force_logout';
      sessionEventType = 'admin_force_logout';
      summary = `Forced logout on all devices for ${targetLabel}${reason ? `: ${reason}` : ''}`;
    }

    const { error: updateErr } = await supabase
      .from('profiles')
      .update(profileUpdate)
      .eq('id', targetUid);

    if (updateErr) {
      throw new Error(updateErr.message);
    }

    if (clearedActiveDevice) {
      const revokedToken = `revoked_${crypto.randomUUID()}`;
      await supabase.from('sessions').upsert(
        {
          user_id: targetUid,
          session_id: revokedToken,
          device_info: { label: 'Revoked by admin' },
          updated_at: nowIso,
        },
        { onConflict: 'user_id' }
      );
    } else if (action === 'unban') {
      await supabase.from('sessions').delete().eq('user_id', targetUid);
    }

    // Best-effort Auth ban/unban via Supabase Admin Auth API
    try {
      if (action === 'ban') {
        await supabase.auth.admin.updateUserById(targetUid, { ban_duration: '876000h' });
      } else if (action === 'unban') {
        await supabase.auth.admin.updateUserById(targetUid, { ban_duration: 'none' });
      }
    } catch (authAdminErr) {
      console.warn('[api/session/admin] Supabase auth.admin update warning:', authAdminErr);
    }

    await Promise.all([
      supabase.from('session_logs').insert({
        user_id: targetUid,
        device_id: null,
        device_info: null,
        event_type: sessionEventType,
        warning_count_after: nextWarningCount,
        banned_after: nextBanned,
        note: summary,
      }),
      writeAuditLog(supabase, {
        adminId: auth.uid,
        adminEmail: auth.email,
        action: auditAction,
        target: 'profiles',
        targetId: targetUid,
        summary,
        details: {
          action,
          reason: reason || null,
          banned: nextBanned,
          warningCount: nextWarningCount,
        },
      }),
    ]);

    res.status(200).json({
      ok: true,
      action,
      targetUid,
      banned: nextBanned,
      warningCount: nextWarningCount,
      clearedActiveDevice,
      summary,
    });
  } catch (err) {
    if (sendAuthErrorResponse(res, err)) return;
    console.error('[api/session/admin] Unexpected error:', err);
    res.status(500).json({
      code: 'internal_error',
      error: 'Unable to apply admin session action right now.',
    });
  }
}
