/**
 * Edge-safe pure logic for strict single-device login enforcement,
 * 3-strike concurrent-device warning & automatic ban progression,
 * and live user interaction presence (active vs inactive).
 * Zero Node.js built-ins — safe across Cloudflare Workers, Vercel, Node, and browser.
 */

export type UserPresenceState = 'active' | 'inactive';

/** Mark a signed-in user inactive after 60 seconds without interaction. */
export const USER_INACTIVE_TIMEOUT_MS = 60_000;

/** Send an active presence + session-validity heartbeat every 45 seconds (leader tab only). */
export const SESSION_HEARTBEAT_INTERVAL_MS = 45_000;

/**
 * Fallback staleness window for live Admin Panel presence: 3x the 45s heartbeat interval
 * so active users never flicker inactive while dead/crashed tabs drop off cleanly.
 */
export const ACTIVE_SESSION_STALE_MS = 135_000;

/**
 * Minimum gap between routine `profiles.last_seen` writes when presence state hasn't changed.
 * Keeps `last_seen` accurate without hammering `profiles` UPDATE triggers/Realtime broadcasts.
 */
export const PROFILE_LAST_SEEN_MIN_WRITE_MS = 60_000;

export function shouldWriteProfileLastSeen(params: {
  previousLastSeenMs?: number | null;
  nowMs?: number;
  presenceChanged?: boolean;
  minGapMs?: number;
}): boolean {
  if (params.presenceChanged) return true;
  const prev = typeof params.previousLastSeenMs === 'number' ? params.previousLastSeenMs : 0;
  if (!Number.isFinite(prev) || prev <= 0) return true;
  const now = params.nowMs ?? Date.now();
  const minGap = params.minGapMs ?? PROFILE_LAST_SEEN_MIN_WRITE_MS;
  return now - prev >= minGap;
}

/**
 * Maximum concurrent-device warnings before automatic account ban.
 * Strike 1 -> Warning 1 of 3
 * Strike 2 -> Warning 2 of 3
 * Strike 3 -> Automatic ban (3 of 3) + immediate revocation of all active sessions
 */
export const MAX_MULTI_DEVICE_WARNINGS = 3;

/**
 * Safety TTL for an unrevoked single-device session lock if a device was abandoned
 * permanently without ever clicking Sign Out (24 hours).
 * While within this window, switching tabs or going idle NEVER releases the single-device
 * lock — only an explicit Sign Out or Admin Force Logout releases it.
 */
export const SESSION_LOCK_TTL_MS = 24 * 60 * 60 * 1000;

export interface SessionRowLike {
  session_id?: string | null;
  device_info?: Record<string, unknown> | null;
  updated_at?: string | number | null;
}

export interface SingleDeviceConflictResult {
  blocked: boolean;
  activeDeviceLabel?: string;
  lastSeenMs?: number | null;
}

export interface MultiDeviceStrikeResult {
  action: 'warn' | 'ban';
  warningCount: number;
  maxWarnings: number;
  eventType: 'violation_warning' | 'violation_ban';
  message: string;
  banReason: string | null;
  note: string;
}

export interface ComputedUserPresence {
  status: UserPresenceState;
  lastSeenMs: number | null;
  deviceLabel: string | null;
}

export function parseTimestampMs(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value;
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

export function extractSessionDeviceId(row: SessionRowLike | null | undefined): string {
  if (!row) return '';
  const info = row.device_info && typeof row.device_info === 'object' ? row.device_info : null;
  if (info && typeof info.deviceId === 'string' && info.deviceId.trim()) {
    return info.deviceId.trim();
  }
  if (typeof row.session_id === 'string' && row.session_id.trim()) {
    return row.session_id.trim();
  }
  return '';
}

export function extractSessionPresence(row: SessionRowLike | null | undefined): UserPresenceState {
  if (!row) return 'inactive';
  const info = row.device_info && typeof row.device_info === 'object' ? row.device_info : null;
  if (info && info.presence === 'inactive') {
    return 'inactive';
  }
  return 'active';
}

export function extractSessionDeviceLabel(row: SessionRowLike | null | undefined): string {
  const info = row?.device_info && typeof row.device_info === 'object' ? row.device_info : null;
  if (info && typeof info.label === 'string' && info.label.trim()) {
    return info.label.trim().slice(0, 120);
  }
  return 'another device';
}

export function extractSessionLastActivityMs(row: SessionRowLike | null | undefined): number {
  if (!row) return 0;
  const info = row.device_info && typeof row.device_info === 'object' ? row.device_info : null;
  const interactionMs = info ? parseTimestampMs(info.lastInteractionAt) : 0;
  const updatedMs = parseTimestampMs(row.updated_at);
  return Math.max(interactionMs, updatedMs);
}

/**
 * Returns true if the stored session row represents a live, actively interacting device
 * (used for live Admin Panel Active vs Inactive presence indicators).
 */
export function isSessionCurrentlyActive(
  row: SessionRowLike | null | undefined,
  nowMs: number = Date.now()
): boolean {
  if (!row || typeof row.session_id !== 'string') return false;
  const sid = row.session_id.trim();
  if (!sid || sid.startsWith('revoked_')) return false;
  if (extractSessionPresence(row) === 'inactive') return false;

  const lastActivityMs = extractSessionLastActivityMs(row);
  if (lastActivityMs <= 0) return false;
  return nowMs - lastActivityMs <= ACTIVE_SESSION_STALE_MS;
}

/**
 * Returns true if the stored session row still holds an unrevoked single-device lock
 * (independent of whether the user temporarily switched tabs or went idle).
 */
export function isSessionLockHeld(
  row: SessionRowLike | null | undefined,
  nowMs: number = Date.now()
): boolean {
  if (!row || typeof row.session_id !== 'string') return false;
  const sid = row.session_id.trim();
  if (!sid || sid.startsWith('revoked_')) return false;

  const lastActivityMs = extractSessionLastActivityMs(row);
  if (lastActivityMs <= 0) return true;
  return nowMs - lastActivityMs <= SESSION_LOCK_TTL_MS;
}

/**
 * Checks whether a new sign-in from `incomingDeviceId` conflicts with an existing
 * signed-in session on a DIFFERENT device.
 *
 * - Same `sessionId` or same `deviceId` (reload, token refresh, or re-login on the
 *   same browser) is ALWAYS allowed and never counts as a multi-device violation.
 * - Different `deviceId` while another device holds an unrevoked session (even if
 *   that tab is currently in the background or idle) is BLOCKED (`blocked: true`),
 *   triggering a warning strike and auto-ban on the 3rd violation.
 * - Clean Sign Out (`/api/session/logout`) or Admin Force Logout (`revoked_*`)
 *   releases the lock so switching devices cleanly never triggers a warning.
 */
export function checkSingleDeviceConflict(params: {
  existingSession: SessionRowLike | null | undefined;
  incomingDeviceId?: string | null;
  incomingSessionId?: string | null;
  nowMs?: number;
}): SingleDeviceConflictResult {
  const { existingSession, incomingDeviceId, incomingSessionId, nowMs = Date.now() } = params;
  if (!existingSession || typeof existingSession.session_id !== 'string') {
    return { blocked: false };
  }
  const existingSid = existingSession.session_id.trim();
  if (!existingSid || existingSid.startsWith('revoked_')) {
    return { blocked: false };
  }

  const cleanIncomingSid = typeof incomingSessionId === 'string' ? incomingSessionId.trim() : '';
  if (cleanIncomingSid && existingSid === cleanIncomingSid) {
    return { blocked: false };
  }

  const cleanIncomingDeviceId = typeof incomingDeviceId === 'string' ? incomingDeviceId.trim() : '';
  const existingDeviceId = extractSessionDeviceId(existingSession);
  if (cleanIncomingDeviceId && existingDeviceId && cleanIncomingDeviceId === existingDeviceId) {
    return { blocked: false };
  }

  if (isSessionLockHeld(existingSession, nowMs)) {
    return {
      blocked: true,
      activeDeviceLabel: extractSessionDeviceLabel(existingSession),
      lastSeenMs: extractSessionLastActivityMs(existingSession) || null,
    };
  }

  return { blocked: false };
}

/**
 * Pure 3-strike multi-device violation state machine:
 * - Strike 1 -> warn (1 of 3)
 * - Strike 2 -> warn (2 of 3)
 * - Strike 3+ -> auto-ban (3 of 3) and revoke all active sessions
 */
export function evaluateMultiDeviceStrike(params: {
  currentWarningCount?: number | null;
  maxWarnings?: number;
  activeDeviceLabel?: string | null;
  incomingDeviceLabel?: string | null;
}): MultiDeviceStrikeResult {
  const maxWarnings = Math.max(1, Math.floor(params.maxWarnings ?? MAX_MULTI_DEVICE_WARNINGS));
  const rawCurrent =
    typeof params.currentWarningCount === 'number' && Number.isFinite(params.currentWarningCount)
      ? Math.max(0, Math.floor(params.currentWarningCount))
      : 0;
  const nextWarningCount = rawCurrent + 1;
  const activeLabel = params.activeDeviceLabel?.trim() || 'another device';
  const incomingLabel = params.incomingDeviceLabel?.trim() || 'another device';

  if (nextWarningCount >= maxWarnings) {
    const banReason = `Account banned after reaching ${nextWarningCount} of ${maxWarnings} concurrent device warnings.`;
    return {
      action: 'ban',
      warningCount: nextWarningCount,
      maxWarnings,
      eventType: 'violation_ban',
      message: banReason,
      banReason,
      note: `Auto-banned after ${nextWarningCount}/${maxWarnings} concurrent login attempts (${incomingLabel} while signed in on ${activeLabel}).`,
    };
  }

  return {
    action: 'warn',
    warningCount: nextWarningCount,
    maxWarnings,
    eventType: 'violation_warning',
    message: `Warning ${nextWarningCount} of ${maxWarnings}: this account is already in use on another device (${activeLabel}).`,
    banReason: null,
    note: `Warning ${nextWarningCount}/${maxWarnings}: blocked concurrent login from ${incomingLabel} while signed in on ${activeLabel}.`,
  };
}

/**
 * Verifies that a logout caller actually owns the stored `public.sessions` row before
 * deleting it, preventing a blocked secondary device from releasing Device 1's lock.
 */
export function doesLogoutOwnSession(params: {
  existingSession: SessionRowLike | null | undefined;
  requestedSessionId?: string | null;
  requestedDeviceId?: string | null;
}): boolean {
  const { existingSession, requestedSessionId, requestedDeviceId } = params;
  if (!existingSession || typeof existingSession.session_id !== 'string') {
    return false;
  }
  const existingSid = existingSession.session_id.trim();
  if (!existingSid || existingSid.startsWith('revoked_')) {
    return false;
  }
  const cleanSid = typeof requestedSessionId === 'string' ? requestedSessionId.trim() : '';
  if (cleanSid && existingSid === cleanSid) {
    return true;
  }
  const cleanDeviceId = typeof requestedDeviceId === 'string' ? requestedDeviceId.trim() : '';
  const existingDeviceId = extractSessionDeviceId(existingSession);
  if (cleanDeviceId && existingDeviceId && cleanDeviceId === existingDeviceId) {
    return true;
  }
  return false;
}

/**
 * Computes live active/inactive presence status for a UserProfile in the Admin Panel.
 */
export function computeUserPresence(
  profile: {
    activeDevice?: {
      sessionId?: string;
      deviceId?: string;
      lastSeen?: number;
      presence?: UserPresenceState;
      lastInteractionAt?: number;
      deviceInfo?: {
        label?: string;
        presence?: UserPresenceState;
        lastInteractionAt?: number;
      };
    } | null;
    lastSeen?: string | number | null;
  },
  nowMs: number = Date.now()
): ComputedUserPresence {
  const active = profile.activeDevice;
  const profileLastSeen = parseTimestampMs(profile.lastSeen);

  if (active && (!active.sessionId || !active.sessionId.startsWith('revoked_'))) {
    const presenceFlag = active.presence ?? active.deviceInfo?.presence ?? 'active';
    const lastInteraction = Math.max(
      parseTimestampMs(active.lastInteractionAt),
      parseTimestampMs(active.deviceInfo?.lastInteractionAt),
      parseTimestampMs(active.lastSeen),
      profileLastSeen
    );
    const isFresh = lastInteraction > 0 && nowMs - lastInteraction <= ACTIVE_SESSION_STALE_MS;
    return {
      status: presenceFlag === 'active' && isFresh ? 'active' : 'inactive',
      lastSeenMs: lastInteraction || null,
      deviceLabel: active.deviceInfo?.label?.trim() || null,
    };
  }

  return {
    status: 'inactive',
    lastSeenMs: profileLastSeen || null,
    deviceLabel: null,
  };
}

export function formatRelativeLastSeen(
  lastSeenMs: number | null | undefined,
  nowMs: number = Date.now(),
  lang: string = 'en'
): string {
  if (!lastSeenMs || !Number.isFinite(lastSeenMs) || lastSeenMs <= 0) {
    return lang === 'hi' ? 'कभी नहीं' : 'Never';
  }
  const diffSec = Math.max(0, Math.floor((nowMs - lastSeenMs) / 1000));
  if (diffSec < 45) return lang === 'hi' ? 'अभी' : 'Just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return lang === 'hi' ? `${diffMin} मिनट पहले` : `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return lang === 'hi' ? `${diffHr} घंटे पहले` : `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  return lang === 'hi' ? `${diffDay} दिन पहले` : `${diffDay}d ago`;
}

export type ServerPlatformRoleTier =
  | 'chief'
  | 'co_chief'
  | 'incharge'
  | 'kalakaar'
  | 'chaska';

const SERVER_ROLE_RANKS: Record<ServerPlatformRoleTier, number> = {
  chief: 5,
  co_chief: 4,
  incharge: 3,
  kalakaar: 2,
  chaska: 1,
};

export function normalizeServerRoleTier(value: unknown): ServerPlatformRoleTier | null {
  if (typeof value !== 'string') return null;
  const v = value.trim().toLowerCase();
  if (v === 'chief' || v === 'sovereign') return 'chief';
  if (v === 'co_chief' || v === 'co-chief') return 'co_chief';
  if (v === 'incharge' || v === 'sutradhar' || v === 'sentinel') return 'incharge';
  if (v === 'kalakaar' || v === 'creator') return 'kalakaar';
  if (v === 'chaska' || v === 'voyager' || v === 'listener') return 'chaska';
  return null;
}

export function resolveServerRoleTier(params: {
  uid: string;
  dbRole?: string | null;
  roleDirectory?: Record<string, unknown> | null;
}): ServerPlatformRoleTier {
  const role = String(params.dbRole ?? '').trim().toLowerCase();
  if (role === 'listener') return 'chaska';
  if (role === 'admin') {
    const rawMapped =
      params.roleDirectory && typeof params.roleDirectory === 'object'
        ? params.roleDirectory[params.uid]
        : null;
    const mapped = normalizeServerRoleTier(rawMapped);
    if (mapped && (mapped === 'chief' || mapped === 'co_chief' || mapped === 'incharge')) {
      return mapped;
    }
    return 'chief';
  }
  if (role === 'creator') return 'kalakaar';
  return 'chaska';
}

export function getServerRoleRank(tier: ServerPlatformRoleTier): number {
  return SERVER_ROLE_RANKS[tier];
}

/**
 * Device warning immunity applies STRICTLY to Chief (Owner) and Co-Chief (Co-owner).
 * Incharge (Admin), Kalakaar (Creator), and Chaska (Listener) remain subject to single-device limits.
 */
export function isDeviceWarningImmuneRole(tier: ServerPlatformRoleTier): boolean {
  return tier === 'chief' || tier === 'co_chief';
}

