import type { User } from '@supabase/supabase-js';
import type {
  ActiveDeviceSession,
  AdminSessionActionType,
  UserProfile,
} from '../../types';
import {
  clearActiveSessionId,
  createFreshSessionId,
  fetchApiJson,
  getActiveSessionId,
  setActiveSessionId,
} from '../api/apiClient';

export interface DeviceInfoSummary {
  label: string;
  platform: string;
  userAgent?: string;
}

const DEVICE_ID_STORAGE_KEY = 'dhruv_tales_device_id_v1';
const BANNED_NOTICE_STORAGE_KEY = 'dhruv_tales_banned_notice_v1';
const SESSION_REPLACED_STORAGE_KEY = 'dhruv_tales_session_replaced_v1';
export const UNBAN_BROADCAST_CHANNEL = 'dhruv_tales_unban_sync';
export const UNBAN_STORAGE_KEY = 'dhruv_tales_unban_signal_v1';

export interface SessionRegistrationResult {
  status: 'registered' | 'blocked' | 'banned' | 'skipped' | 'error';
  userId?: string;
  sessionId?: string;
  activeDevice?: ActiveDeviceSession | null;
  activeDeviceLabel?: string;
  profile?: UserProfile | null;
  warningCount?: number;
  maxWarnings?: number;
  banned?: boolean;
  reason?: string | null;
  message?: string;
}

export interface BannedNotice {
  userId?: string | null;
  warningCount?: number;
  reason: string;
  bannedAt: number;
}

export interface SessionReplacedNotice {
  message: string;
  replacedAt: number;
}

export function getOrCreateDeviceId(): string {
  try {
    const existing = localStorage.getItem(DEVICE_ID_STORAGE_KEY)?.trim();
    if (existing && /^[a-zA-Z0-9_-]{8,128}$/.test(existing)) {
      return existing;
    }
    const generated = createFreshSessionId();
    localStorage.setItem(DEVICE_ID_STORAGE_KEY, generated);
    return generated;
  } catch {
    return `dev_ephemeral_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  }
}

export function getCurrentDeviceInfo(): DeviceInfoSummary {
  if (typeof navigator === 'undefined') {
    return { label: 'Web Browser', platform: 'Web' };
  }
  const ua = navigator.userAgent || '';
  const platform =
    (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform ||
    navigator.platform ||
    'Web';

  let browser = 'Browser';
  if (/Edg\//i.test(ua)) browser = 'Edge';
  else if (/Chrome\//i.test(ua) && !/Chromium/i.test(ua)) browser = 'Chrome';
  else if (/Firefox\//i.test(ua)) browser = 'Firefox';
  else if (/Safari\//i.test(ua) && !/Chrome/i.test(ua)) browser = 'Safari';

  let os = platform;
  if (/Android/i.test(ua)) os = 'Android';
  else if (/iPhone|iPad|iPod/i.test(ua)) os = 'iOS';
  else if (/Mac OS X|Macintosh/i.test(ua)) os = 'macOS';
  else if (/Windows/i.test(ua)) os = 'Windows';
  else if (/Linux/i.test(ua)) os = 'Linux';

  return {
    label: `${browser} on ${os}`.slice(0, 120),
    platform: String(os).slice(0, 60),
    userAgent: ua.slice(0, 200),
  };
}

export function savePendingBannedNotice(
  reason?: string | null,
  options?: { userId?: string | null; warningCount?: number }
): void {
  try {
    const notice: BannedNotice = {
      userId: options?.userId?.trim() || null,
      warningCount:
        typeof options?.warningCount === 'number' && Number.isFinite(options.warningCount)
          ? Math.max(0, Math.floor(options.warningCount))
          : 3,
      reason:
        reason?.trim() ||
        'Your account has been suspended by an administrator. Contact support for assistance.',
      bannedAt: Date.now(),
    };
    sessionStorage.setItem(BANNED_NOTICE_STORAGE_KEY, JSON.stringify(notice));
  } catch {
    // Ignore restricted frame storage errors
  }
}

export function clearPendingBannedNotice(): void {
  try {
    sessionStorage.removeItem(BANNED_NOTICE_STORAGE_KEY);
  } catch {
    // Ignore restricted frame storage errors
  }
}

export function loadPendingBannedNotice(): BannedNotice | null {
  try {
    const raw = sessionStorage.getItem(BANNED_NOTICE_STORAGE_KEY);
    if (!raw) return null;
    sessionStorage.removeItem(BANNED_NOTICE_STORAGE_KEY);
    const parsed = JSON.parse(raw) as Partial<BannedNotice>;
    if (typeof parsed.reason === 'string') {
      return {
        userId: typeof parsed.userId === 'string' && parsed.userId.trim() ? parsed.userId.trim() : null,
        warningCount:
          typeof parsed.warningCount === 'number' && Number.isFinite(parsed.warningCount)
            ? Math.max(0, Math.floor(parsed.warningCount))
            : 3,
        reason: parsed.reason,
        bannedAt: typeof parsed.bannedAt === 'number' ? parsed.bannedAt : Date.now(),
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function broadcastAccountUnbanned(userId: string): void {
  const cleanUid = userId.trim();
  if (!cleanUid) return;
  const payload = { type: 'ACCOUNT_UNBANNED', uid: cleanUid, at: Date.now() };
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      const bc = new BroadcastChannel(UNBAN_BROADCAST_CHANNEL);
      bc.postMessage(payload);
      bc.close();
    }
  } catch {
    // Ignore BroadcastChannel errors
  }
  try {
    localStorage.setItem(UNBAN_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage errors
  }
}

export async function checkAccountBanStatus(
  userId: string
): Promise<{ checked: boolean; banned: boolean }> {
  const cleanUid = userId.trim();
  if (!cleanUid) return { checked: false, banned: true };
  try {
    const res = await fetchApiJson<{ ok?: boolean; banned?: boolean }>(
      `/api/session/status?uid=${encodeURIComponent(cleanUid)}`,
      {
        method: 'GET',
        cache: 'no-store',
      }
    );
    if (res.ok && res.data && typeof res.data.banned === 'boolean') {
      return { checked: true, banned: res.data.banned };
    }
    return { checked: false, banned: true };
  } catch {
    return { checked: false, banned: true };
  }
}

export function savePendingSessionReplacedNotice(message?: string): void {
  try {
    const notice: SessionReplacedNotice = {
      message:
        message?.trim() ||
        'You were signed out because your account was logged in on another device.',
      replacedAt: Date.now(),
    };
    sessionStorage.setItem(SESSION_REPLACED_STORAGE_KEY, JSON.stringify(notice));
  } catch {
    // Ignore restricted frame storage errors
  }
}

export function loadPendingSessionReplacedNotice(): SessionReplacedNotice | null {
  try {
    const raw = sessionStorage.getItem(SESSION_REPLACED_STORAGE_KEY);
    if (!raw) return null;
    sessionStorage.removeItem(SESSION_REPLACED_STORAGE_KEY);
    const parsed = JSON.parse(raw) as Partial<SessionReplacedNotice>;
    if (typeof parsed.message === 'string') {
      return {
        message: parsed.message,
        replacedAt: typeof parsed.replacedAt === 'number' ? parsed.replacedAt : Date.now(),
      };
    }
    return null;
  } catch {
    return null;
  }
}

const recentLocalSessionIds = new Set<string>();
let activeSessionRegistrationCount = 0;

export function isOwnRecentSessionId(sessionId: string): boolean {
  return Boolean(sessionId && recentLocalSessionIds.has(sessionId));
}

export function isSessionRegistrationInFlight(): boolean {
  return activeSessionRegistrationCount > 0;
}

/**
 * Registers a fresh random `session_id` on `/api/session/register` right after login.
 * Upserts the user's single row in `public.sessions`, invalidating any previous device.
 */
export async function registerDeviceSession(
  user: User | null,
  options?: { forceNewSessionId?: boolean; accessToken?: string | null }
): Promise<SessionRegistrationResult> {
  if (!user) return { status: 'skipped' };

  const existing = getActiveSessionId();
  if (existing) {
    recentLocalSessionIds.add(existing);
  }
  const sessionId =
    options?.forceNewSessionId || !existing ? createFreshSessionId() : existing;
  recentLocalSessionIds.add(sessionId);
  setActiveSessionId(sessionId);

  const deviceId = getOrCreateDeviceId();
  const deviceInfo = getCurrentDeviceInfo();

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-Session-Id': sessionId,
  };
  if (options?.accessToken) {
    headers.Authorization = `Bearer ${options.accessToken}`;
  }

  activeSessionRegistrationCount += 1;
  try {
    const res = await fetchApiJson<{
      ok?: boolean;
      sessionId?: string;
      activeDevice?: ActiveDeviceSession;
      activeDeviceLabel?: string;
      profile?: UserProfile;
      warningCount?: number;
      maxWarnings?: number;
      code?: string;
      reason?: string;
      error?: string;
    }>('/api/session/register', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        sessionId,
        deviceId,
        deviceInfo,
      }),
    });

    if (res.status === 403 && res.code === 'account_banned') {
      clearActiveSessionId();
      return {
        status: 'banned',
        userId: user.id,
        banned: true,
        warningCount: typeof res.data?.warningCount === 'number' ? res.data.warningCount : 3,
        maxWarnings: typeof res.data?.maxWarnings === 'number' ? res.data.maxWarnings : 3,
        reason: res.data?.reason ?? res.error ?? null,
      };
    }

    if (res.status === 409 && res.code === 'DEVICE_ALREADY_ACTIVE') {
      clearActiveSessionId();
      return {
        status: 'blocked',
        warningCount: typeof res.data?.warningCount === 'number' ? res.data.warningCount : 1,
        maxWarnings: typeof res.data?.maxWarnings === 'number' ? res.data.maxWarnings : 3,
        activeDeviceLabel: res.data?.activeDeviceLabel ?? 'another device',
        message:
          res.data?.error ??
          res.error ??
          'This account is already signed in on another active device.',
      };
    }

    if (res.unreachable) {
      return { status: 'skipped', sessionId };
    }

    if (!res.ok) {
      return {
        status: 'error',
        sessionId,
        message: res.error || 'Could not register session.',
      };
    }

    const confirmedId = res.data?.sessionId ?? sessionId;
    if (confirmedId) {
      recentLocalSessionIds.add(confirmedId);
    }

    return {
      status: 'registered',
      sessionId: confirmedId,
      activeDevice: res.data?.activeDevice ?? null,
      profile: res.data?.profile ?? null,
    };
  } finally {
    activeSessionRegistrationCount = Math.max(0, activeSessionRegistrationCount - 1);
  }
}

/**
 * Sends a lightweight active/inactive interaction heartbeat and checks whether
 * this device still owns the single-device session.
 */
export async function sendSessionHeartbeat(
  user: User | null,
  presence: 'active' | 'inactive',
  options?: { keepalive?: boolean }
): Promise<'ok' | 'replaced' | 'skipped'> {
  if (!user) return 'skipped';
  const sessionId = getActiveSessionId();
  if (!sessionId) return 'skipped';

  const deviceId = getOrCreateDeviceId();
  const deviceInfo = getCurrentDeviceInfo();

  try {
    const res = await fetchApiJson<{ ok?: boolean; code?: string; error?: string }>(
      '/api/session/heartbeat',
      {
        method: 'POST',
        keepalive: Boolean(options?.keepalive),
        headers: {
          'Content-Type': 'application/json',
          'X-Session-Id': sessionId,
        },
        body: JSON.stringify({
          sessionId,
          deviceId,
          presence,
          deviceInfo,
        }),
      }
    );

    if (res.status === 401 && res.code === 'SESSION_REPLACED') {
      return 'replaced';
    }
    if (res.ok) return 'ok';
    return 'skipped';
  } catch {
    return 'skipped';
  }
}

/**
 * Releases the current device's session on clean logout.
 */
export async function logoutDeviceSession(user: User | null): Promise<void> {
  const sessionId = getActiveSessionId();
  const deviceId = getOrCreateDeviceId();
  clearActiveSessionId();

  if (!user) return;

  try {
    await fetchApiJson('/api/session/logout', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(sessionId ? { 'X-Session-Id': sessionId } : {}),
      },
      body: JSON.stringify({ sessionId, deviceId }),
    });
  } catch {
    // Non-blocking on sign-out
  }
}

/**
 * Admin session enforcement actions (ban, unban, reset_warnings, force_logout)
 * executed exclusively on the server via `/api/session/admin`.
 */
export async function runAdminSessionActionApi(
  _adminUser: User,
  payload: {
    targetUid: string;
    action: AdminSessionActionType;
    warningCount?: number;
    reason?: string;
  }
): Promise<{
  ok: boolean;
  unreachable?: boolean;
  summary?: string;
  error?: string;
}> {
  const res = await fetchApiJson<{
    ok?: boolean;
    summary?: string;
    error?: string;
  }>('/api/session/admin', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  if (res.unreachable) {
    return {
      ok: false,
      unreachable: true,
      error:
        res.error ||
        'Admin session enforcement requires the backend server (/api/session/admin) with SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY configured.',
    };
  }

  if (!res.ok) {
    return {
      ok: false,
      error: res.error || 'Session enforcement action failed.',
    };
  }

  return {
    ok: true,
    summary: res.data?.summary,
  };
}
