/**
 * Edge-safe pure logic for strict single-device login enforcement and live
 * user interaction presence (active vs inactive).
 * Zero Node.js built-ins — safe across Cloudflare Workers, Vercel, Node, and browser.
 */

export type UserPresenceState = 'active' | 'inactive';

/** Mark a signed-in user inactive after 60 seconds without interaction. */
export const USER_INACTIVE_TIMEOUT_MS = 60_000;

/** Send an active presence + session-validity heartbeat every 25 seconds while interacting. */
export const SESSION_HEARTBEAT_INTERVAL_MS = 25_000;

/**
 * Fallback staleness window: if a browser crashes or drops offline without sending
 * an inactive beacon, its session automatically transitions to inactive after 90s.
 */
export const ACTIVE_SESSION_STALE_MS = 90_000;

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
 * Returns true if the stored session row represents a live, actively interacting device.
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
 * Checks whether a new sign-in from `incomingDeviceId` must be blocked because
 * the account is already actively signed in on a DIFFERENT device.
 *
 * - Same `deviceId` (page reload, token refresh, or re-login on the same browser) is ALWAYS allowed.
 * - Different `deviceId` while the other device is actively interacting (heartbeat within 90s and
 *   not marked inactive) is BLOCKED (`blocked: true`).
 * - Once the first device logs out OR becomes inactive (idle >= 60s / tab hidden / closed),
 *   a new device is allowed to sign in, and the old session ID is superseded.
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

  if (isSessionCurrentlyActive(existingSession, nowMs)) {
    return {
      blocked: true,
      activeDeviceLabel: extractSessionDeviceLabel(existingSession),
      lastSeenMs: extractSessionLastActivityMs(existingSession) || null,
    };
  }

  return { blocked: false };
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
