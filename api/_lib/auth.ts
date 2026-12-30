import type { IncomingMessage, ServerResponse } from 'node:http';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { AuditActionType, UserProfile, UserRole } from '../../src/types/index.js';
import {
  deriveInitials,
  mapProfileRow,
  normalizeRole,
  type DbRow,
} from './dbMappers.js';
import { getSupabaseAdmin, ServerConfigError } from './supabaseAdmin.js';

const AUTH_PROFILE_COLUMNS =
  'id,email,phone_number,display_name,user_code,bio,preferred_language,preferred_format,role,is_disabled,warning_count,banned,banned_at,ban_reason,last_seen,avatar_initials,avatar_url,created_at,updated_at';
const AUTH_SESSION_COLUMNS = 'user_id,session_id,device_info,updated_at';

export class AuthError extends Error {
  status: number;
  code: string;

  constructor(message: string, code = 'unauthorized', status = 401) {
    super(message);
    this.name = 'AuthError';
    this.code = code;
    this.status = status;
  }
}

export class SessionReplacedError extends AuthError {
  constructor(
    message = 'You have been signed out because your account was signed in on another device.'
  ) {
    super(message, 'SESSION_REPLACED', 401);
    this.name = 'SessionReplacedError';
  }
}

export class AccountBannedError extends AuthError {
  banReason: string | null;

  constructor(
    message = 'Your account has been suspended. Please contact support.',
    banReason: string | null = null
  ) {
    super(message, 'account_banned', 403);
    this.name = 'AccountBannedError';
    this.banReason = banReason;
  }
}

export class ForbiddenError extends AuthError {
  constructor(message = 'You do not have permission to perform this action.', code = 'forbidden') {
    super(message, code, 403);
    this.name = 'ForbiddenError';
  }
}

export interface AuthenticatedContext {
  uid: string;
  email: string;
  role: UserRole;
  isAdmin: boolean;
  isCreator: boolean;
  profile: UserProfile;
  sessionId: string | null;
  supabase: SupabaseClient;
}

export interface AuthCheckOptions {
  /** Skip X-Session-Id matching (used by /api/session/register and /api/session/logout). */
  skipSessionCheck?: boolean;
}

export function extractBearerToken(
  authorizationHeader: string | string[] | undefined
): string | null {
  const raw = Array.isArray(authorizationHeader)
    ? authorizationHeader[0]
    : authorizationHeader;
  if (!raw || typeof raw !== 'string') return null;
  const match = raw.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || null;
}

export function extractSessionIdHeader(
  headers: IncomingMessage['headers']
): string | null {
  const raw = headers['x-session-id'];
  const val = Array.isArray(raw) ? raw[0] : raw;
  if (!val || typeof val !== 'string') return null;
  const trimmed = val.trim();
  return trimmed.length > 0 && trimmed.length <= 160 ? trimmed : null;
}

/**
 * Pure single-device session validation helper (unit-tested in auth.test.ts).
 * - If no session row is registered yet (e.g. brand-new login before /api/session/register), allow.
 * - If a session row exists and starts with "revoked_" (admin force_logout), always reject.
 * - If a session row exists and headerSessionId is missing or differs, reject with SESSION_REPLACED.
 */
export function evaluateSessionMatch(
  registeredSessionId: string | null | undefined,
  headerSessionId: string | null | undefined
): { valid: true } | { valid: false; code: 'SESSION_REPLACED'; reason: string } {
  const registered = typeof registeredSessionId === 'string' ? registeredSessionId.trim() : '';
  if (!registered) {
    return { valid: true };
  }
  if (registered.startsWith('revoked_')) {
    return {
      valid: false,
      code: 'SESSION_REPLACED',
      reason: 'Your session was ended by an administrator. Please sign in again.',
    };
  }
  const provided = typeof headerSessionId === 'string' ? headerSessionId.trim() : '';
  if (!provided || provided !== registered) {
    return {
      valid: false,
      code: 'SESSION_REPLACED',
      reason: 'Your account was signed in on another device. Please sign in again to continue here.',
    };
  }
  return { valid: true };
}

async function loadOrCreateProfile(
  supabase: SupabaseClient,
  user: { id: string; email?: string | null; phone?: string | null; user_metadata?: Record<string, unknown> }
): Promise<DbRow> {
  const { data: existing, error: fetchError } = await supabase
    .from('profiles')
    .select(AUTH_PROFILE_COLUMNS)
    .eq('id', user.id)
    .maybeSingle();

  if (fetchError) {
    throw new Error(`Failed to load user profile: ${fetchError.message}`);
  }
  if (existing) {
    return existing as DbRow;
  }

  const meta = user.user_metadata ?? {};
  const email = (user.email ?? '').trim();
  const displayName = (
    (typeof meta.full_name === 'string' && meta.full_name.trim()) ||
    (typeof meta.name === 'string' && meta.name.trim()) ||
    (typeof meta.display_name === 'string' && meta.display_name.trim()) ||
    email.split('@')[0] ||
    'Listener'
  ).slice(0, 80);
  const avatarUrl =
    (typeof meta.avatar_url === 'string' && meta.avatar_url.trim()) ||
    (typeof meta.picture === 'string' && meta.picture.trim()) ||
    null;

  const { data: created, error: insertError } = await supabase
    .from('profiles')
    .upsert(
      {
        id: user.id,
        email,
        phone_number: user.phone?.trim() || null,
        display_name: displayName,
        avatar_url: avatarUrl,
        avatar_initials: deriveInitials(displayName),
        role: 'listener',
        banned: false,
        is_disabled: false,
      },
      { onConflict: 'id' }
    )
    .select(AUTH_PROFILE_COLUMNS)
    .single();

  if (insertError || !created) {
    throw new Error(`Failed to provision user profile: ${insertError?.message ?? 'unknown error'}`);
  }

  await supabase
    .from('wallets')
    .upsert(
      { user_id: user.id, stars: 0, lifetime_purchased: 0, lifetime_spent: 0 },
      { onConflict: 'user_id', ignoreDuplicates: true }
    );

  return created as DbRow;
}

/**
 * Verifies Supabase Bearer JWT, loads profile, rejects banned/disabled accounts,
 * and enforces single-device login via X-Session-Id against public.sessions.
 */
export async function requireAuth(
  req: Pick<IncomingMessage, 'headers'>,
  options: AuthCheckOptions = {}
): Promise<AuthenticatedContext> {
  const token = extractBearerToken(req.headers.authorization);
  if (!token) {
    throw new AuthError('Authentication required. Please sign in again.', 'missing_auth', 401);
  }

  const supabase = getSupabaseAdmin();
  const { data: userData, error: userErr } = await supabase.auth.getUser(token);
  if (userErr || !userData?.user) {
    throw new AuthError(
      'Invalid or expired session token. Please sign in again.',
      'invalid_auth_token',
      401
    );
  }

  const user = userData.user;
  const [profileRow, sessionRes] = await Promise.all([
    loadOrCreateProfile(supabase, user),
    supabase.from('sessions').select(AUTH_SESSION_COLUMNS).eq('user_id', user.id).maybeSingle(),
  ]);

  const sessionRow = (sessionRes.data as DbRow | null) ?? null;
  const profile = mapProfileRow(profileRow, sessionRow);

  if (profile.banned || profile.isDisabled) {
    throw new AccountBannedError(
      profile.banReason ||
        'Your account has been suspended. Please contact support.',
      profile.banReason ?? null
    );
  }

  const headerSessionId = extractSessionIdHeader(req.headers);
  if (!options.skipSessionCheck) {
    const check = evaluateSessionMatch(
      typeof sessionRow?.session_id === 'string' ? sessionRow.session_id : null,
      headerSessionId
    );
    if (!check.valid) {
      throw new SessionReplacedError(check.reason);
    }
  }

  const role = normalizeRole(profile.role);
  return {
    uid: user.id,
    email: profile.email || user.email || '',
    role,
    isAdmin: role === 'admin',
    isCreator: role === 'creator' || role === 'admin',
    profile,
    sessionId: headerSessionId,
    supabase,
  };
}

/**
 * Optional authentication: returns null if no Authorization header is sent.
 * If an Authorization header IS sent, verifies it strictly (including ban and session checks).
 */
export async function getOptionalAuth(
  req: Pick<IncomingMessage, 'headers'>,
  options: AuthCheckOptions = {}
): Promise<AuthenticatedContext | null> {
  const token = extractBearerToken(req.headers.authorization);
  if (!token) return null;
  return requireAuth(req, options);
}

export async function requireCreator(
  req: Pick<IncomingMessage, 'headers'>,
  options: AuthCheckOptions = {}
): Promise<AuthenticatedContext> {
  const auth = await requireAuth(req, options);
  if (!auth.isCreator) {
    throw new ForbiddenError('Creator or Admin privileges are required for this action.');
  }
  return auth;
}

export async function requireAdmin(
  req: Pick<IncomingMessage, 'headers'>,
  options: AuthCheckOptions = {}
): Promise<AuthenticatedContext> {
  const auth = await requireAuth(req, options);
  if (!auth.isAdmin) {
    throw new ForbiddenError('Admin privileges are required for this action.');
  }
  return auth;
}

export async function writeAuditLog(
  supabase: SupabaseClient,
  entry: {
    adminId: string;
    adminEmail: string;
    action: AuditActionType | string;
    target: string;
    targetId: string;
    summary: string;
    details?: Record<string, unknown>;
  }
): Promise<void> {
  const { error } = await supabase.from('audit_logs').insert({
    admin_id: entry.adminId,
    admin_email: entry.adminEmail,
    action: entry.action,
    target: entry.target,
    target_id: entry.targetId,
    summary: entry.summary.slice(0, 500),
    details: entry.details ?? {},
  });
  if (error) {
    console.warn('[audit_logs] Failed to record audit log:', error.message);
  }
}

export function sendAuthErrorResponse(res: ServerResponse, err: unknown): boolean {
  if (err instanceof AccountBannedError) {
    res.statusCode = err.status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(
      JSON.stringify({
        code: err.code,
        error: err.message,
        banReason: err.banReason,
      })
    );
    return true;
  }
  if (err instanceof AuthError) {
    res.statusCode = err.status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(
      JSON.stringify({
        code: err.code,
        error: err.message,
      })
    );
    return true;
  }
  if (err instanceof ServerConfigError) {
    res.statusCode = err.status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(
      JSON.stringify({
        code: err.code,
        error: err.message,
      })
    );
    return true;
  }
  return false;
}
