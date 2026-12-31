import { getSupabaseAccessToken } from '../../lib/supabase';
import { recordApiRequestMetric } from '../diagnostics/perfDiagnostics';

/**
 * Portable API URL resolver & authenticated fetch client for Dhruv Tales:
 * - Same-origin (Vercel, Render, Railway, Cloud Run, VPS, Docker, local dev): leave VITE_API_BASE_URL empty.
 * - Split hosting (Cloudflare Pages, Netlify, Capacitor mobile): set VITE_API_BASE_URL=https://api.yourdomain.com
 * - Automatically attaches `Authorization: Bearer <supabase_access_token>` and `X-Session-Id` on every API call.
 * - Intercepts `401 SESSION_REPLACED` and `403 account_banned` globally so single-device sessions are enforced immediately.
 */

const SESSION_ID_STORAGE_KEY = 'dhruv_tales_active_session_id_v1';

let sessionReplacedHandler: ((message?: string) => void) | null = null;
let accountBannedHandler: ((reason?: string | null) => void) | null = null;

export function registerSessionReplacedHandler(
  handler: ((message?: string) => void) | null
): () => void {
  sessionReplacedHandler = handler;
  return () => {
    if (sessionReplacedHandler === handler) {
      sessionReplacedHandler = null;
    }
  };
}

export function registerAccountBannedHandler(
  handler: ((reason?: string | null) => void) | null
): () => void {
  accountBannedHandler = handler;
  return () => {
    if (accountBannedHandler === handler) {
      accountBannedHandler = null;
    }
  };
}

export function notifySessionReplaced(message?: string): void {
  sessionReplacedHandler?.(message);
}

export function notifyAccountBanned(reason?: string | null): void {
  accountBannedHandler?.(reason);
}

export function createFreshSessionId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `sess_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

export function getActiveSessionId(): string | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(SESSION_ID_STORAGE_KEY)?.trim();
    return raw && raw.length >= 8 && raw.length <= 160 ? raw : null;
  } catch {
    return null;
  }
}

export function setActiveSessionId(sessionId: string): void {
  try {
    if (typeof localStorage === 'undefined') return;
    const cleaned = sessionId.trim();
    if (cleaned) {
      localStorage.setItem(SESSION_ID_STORAGE_KEY, cleaned);
    }
  } catch {
    // Ignore storage errors in restricted frames
  }
}

export function clearActiveSessionId(): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.removeItem(SESSION_ID_STORAGE_KEY);
  } catch {
    // Ignore storage errors in restricted frames
  }
}

export function normalizeApiBaseUrl(raw: string | undefined | null): string {
  if (!raw || typeof raw !== 'string') return '';
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return '';
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin}${cleanPath}`;
  } catch {
    return '';
  }
}

export function getConfiguredApiBaseUrl(): string {
  const viteEnv = (import.meta as ImportMeta & { env?: Record<string, string | undefined> }).env;
  return normalizeApiBaseUrl(viteEnv?.VITE_API_BASE_URL);
}

/**
 * Resolves a relative `/api/...` route against the configured API base URL (if any).
 */
export function resolveApiUrl(
  path: string,
  baseUrlOverride?: string | null
): string {
  const cleanPath = path.trim();
  if (/^https?:\/\//i.test(cleanPath)) {
    return cleanPath;
  }
  const normalizedPath = cleanPath.startsWith('/') ? cleanPath : `/${cleanPath}`;
  const base =
    baseUrlOverride !== undefined
      ? normalizeApiBaseUrl(baseUrlOverride)
      : getConfiguredApiBaseUrl();

  if (!base) {
    return normalizedPath;
  }
  if (base.endsWith('/api') && normalizedPath.startsWith('/api/')) {
    return `${base}${normalizedPath.slice(4)}`;
  }
  return `${base}${normalizedPath}`;
}

export interface ApiJsonResult<T = Record<string, unknown>> {
  ok: boolean;
  status: number;
  unreachable: boolean;
  serverNotConfigured: boolean;
  data: T | null;
  error?: string;
  code?: string;
}

export function isApiRouteUnavailableResponse(
  status: number,
  data: Record<string, unknown>
): boolean {
  const code = typeof data.code === 'string' ? data.code : '';
  if (status === 404 && code === 'not_found') {
    return true;
  }
  if (status === 501 && (code === 'not_implemented' || code === 'route_not_supported')) {
    return true;
  }
  return false;
}

export async function getSupabaseAuthHeaders(
  existingHeaders?: HeadersInit
): Promise<Headers> {
  const headers = new Headers(existingHeaders ?? {});

  if (!headers.has('Authorization')) {
    const token = await getSupabaseAccessToken();
    if (token) {
      headers.set('Authorization', `Bearer ${token}`);
    }
  }

  if (!headers.has('X-Session-Id')) {
    const sessionId = getActiveSessionId();
    if (sessionId) {
      headers.set('X-Session-Id', sessionId);
    }
  }

  return headers;
}

export const DEFAULT_API_READ_TIMEOUT_MS = 15_000;

export interface FetchApiJsonInit extends RequestInit {
  /** Optional abort timeout in ms. Defaults to 15s for GET/HEAD reads; disabled by default for mutations. */
  timeoutMs?: number;
}

function nowPerfMs(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

/**
 * Shared JSON fetch wrapper that automatically injects Supabase Bearer JWT and X-Session-Id,
 * applies bounded timeouts on read requests, records sanitized session-local latency metrics,
 * triggers global single-device/ban interceptors, and distinguishes unreachable hosts from live API errors.
 */
export async function fetchApiJson<T = Record<string, unknown>>(
  path: string,
  init: FetchApiJsonInit = {}
): Promise<ApiJsonResult<T>> {
  const targetUrl = resolveApiUrl(path);
  const method = (init.method || 'GET').toUpperCase();
  const isRead = method === 'GET' || method === 'HEAD';
  const effectiveTimeoutMs =
    typeof init.timeoutMs === 'number'
      ? init.timeoutMs
      : isRead
        ? DEFAULT_API_READ_TIMEOUT_MS
        : 0;

  const { timeoutMs: _ignoredTimeout, signal: callerSignal, ...fetchRest } = init;
  let controller: AbortController | null = null;
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  let timedOut = false;

  const startMs = nowPerfMs();

  if (effectiveTimeoutMs > 0 && typeof AbortController !== 'undefined') {
    controller = new AbortController();
    if (callerSignal) {
      if (callerSignal.aborted) {
        controller.abort();
      } else {
        callerSignal.addEventListener('abort', () => controller?.abort(), { once: true });
      }
    }
    timeoutId = setTimeout(() => {
      timedOut = true;
      controller?.abort();
    }, effectiveTimeoutMs);
  }

  let receivedStatus = 0;
  try {
    const headers = await getSupabaseAuthHeaders(fetchRest.headers);
    const response = await fetch(targetUrl, {
      ...fetchRest,
      headers,
      signal: controller ? controller.signal : callerSignal,
    });
    const elapsedMs = nowPerfMs() - startMs;
    receivedStatus = response.status;
    const contentType = response.headers.get('content-type') ?? '';
    if (!contentType.includes('application/json')) {
      recordApiRequestMetric({
        path,
        method,
        status: response.status,
        ok: false,
        durationMs: elapsedMs,
        unreachable: true,
      });
      return {
        ok: false,
        status: response.status,
        unreachable: true,
        serverNotConfigured: false,
        data: null,
      };
    }

    const parsed = (await response.json()) as Record<string, unknown>;
    const code = typeof parsed.code === 'string' ? parsed.code : undefined;
    const error =
      typeof parsed.error === 'string' && parsed.error.trim()
        ? parsed.error.trim()
        : undefined;

    if (response.status === 503 && code === 'server_not_configured') {
      recordApiRequestMetric({
        path,
        method,
        status: response.status,
        ok: false,
        durationMs: elapsedMs,
        unreachable: true,
      });
      return {
        ok: false,
        status: response.status,
        unreachable: true,
        serverNotConfigured: true,
        data: parsed as T,
        code,
        error:
          error ??
          'Backend API reached, but server environment variables (SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY) are not configured yet.',
      };
    }

    if (isApiRouteUnavailableResponse(response.status, parsed)) {
      recordApiRequestMetric({
        path,
        method,
        status: response.status,
        ok: false,
        durationMs: elapsedMs,
        unreachable: true,
      });
      return {
        ok: false,
        status: response.status,
        unreachable: true,
        serverNotConfigured: false,
        data: parsed as T,
        code,
        error,
      };
    }

    recordApiRequestMetric({
      path,
      method,
      status: response.status,
      ok: response.ok,
      durationMs: elapsedMs,
    });

    // Global single-device & ban interceptors
    if (response.status === 401 && code === 'SESSION_REPLACED') {
      notifySessionReplaced(error);
    } else if (response.status === 403 && code === 'account_banned') {
      const reason =
        typeof parsed.banReason === 'string' && parsed.banReason.trim()
          ? parsed.banReason.trim()
          : typeof parsed.reason === 'string' && parsed.reason.trim()
            ? parsed.reason.trim()
            : error ?? null;
      notifyAccountBanned(reason);
    }

    return {
      ok: response.ok,
      status: response.status,
      unreachable: false,
      serverNotConfigured: false,
      data: parsed as T,
      code,
      error,
    };
  } catch {
    const elapsedMs = nowPerfMs() - startMs;
    recordApiRequestMetric({
      path,
      method,
      status: receivedStatus,
      cancelled: !!callerSignal?.aborted,
      invalidResponse: !!receivedStatus,
      ok: false,
      durationMs: elapsedMs,
      timedOut,
      unreachable: true,
    });
    return {
      ok: false,
      status: 0,
      unreachable: true,
      serverNotConfigured: false,
      data: null,
      ...(timedOut ? { code: 'request_timeout', error: 'Request timed out. Please retry.' } : {}),
    };
  } finally {
    if (timeoutId !== null) {
      clearTimeout(timeoutId);
    }
  }
}

export function buildApiUnavailableMessage(
  endpoint: string,
  res: Pick<ApiJsonResult, 'serverNotConfigured' | 'error'>
): string {
  if (res.serverNotConfigured && res.error) {
    return res.error;
  }
  const base = getConfiguredApiBaseUrl();
  if (base) {
    return `Could not reach ${endpoint} at ${base}. Verify your API server is running, CORS ALLOWED_ORIGINS includes this site, and Supabase server env vars are set.`;
  }
  return `Server API ${endpoint} is not reachable on this host. If your frontend is on static hosting, deploy the API server and set VITE_API_BASE_URL, or configure SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY on your server.`;
}
