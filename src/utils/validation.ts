import { containsDiagnostic } from '../../api/_lib/publicDiagnostics';
/**
 * Input validation, safe URL scheme sanitization, and user-facing error redaction.
 * Ensures untrusted URLs (coverUrl, sampleLink, external media) cannot inject
 * javascript:, vbscript:, or data: schemes, and prevents internal database/API JSON
 * diagnostic payloads (UIDs, emails, paths) from leaking into end-user alerts.
 */

const SAFE_URL_PROTOCOLS = new Set(['https:', 'http:']);

/**
 * Returns a sanitized URL safe for <img src>, <video poster>, <a href>, or media playback.
 * Allows:
 * - Relative root paths starting with "/" (excluding protocol-relative "//")
 * - Valid http:// or https:// URLs
 * Blocks javascript:, data:, vbscript:, file:, and malformed URLs.
 */
export function sanitizeSafeUrl(raw: string | null | undefined): string | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return undefined;

  // Reject control characters or whitespace-smuggled protocols
  if (/[\u0000-\u001F\u007F]/.test(trimmed)) return undefined;

  // Allow safe root-relative app paths (e.g. /demo-media/clip.mp4, /assets/cover.png)
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    return trimmed;
  }

  try {
    const parsed = new URL(trimmed);
    if (!SAFE_URL_PROTOCOLS.has(parsed.protocol)) {
      return undefined;
    }
    return parsed.toString();
  } catch {
    return undefined;
  }
}

/**
 * Validates an optional user-entered URL (such as cover image or portfolio sample link).
 * Empty string is valid (optional); non-empty strings must be valid http/https or root-relative URLs.
 */
export function validateOptionalUrl(
  raw: string | null | undefined,
  allowRelative = false
): { valid: boolean; sanitized?: string; error?: string } {
  if (!raw || !raw.trim()) {
    return { valid: true, sanitized: undefined };
  }
  const trimmed = raw.trim();
  if (trimmed.length > 300) {
    return { valid: false, error: 'URL must be 300 characters or fewer.' };
  }
  if (allowRelative && trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    return { valid: true, sanitized: trimmed };
  }
  try {
    const parsed = new URL(trimmed);
    if (!SAFE_URL_PROTOCOLS.has(parsed.protocol)) {
      return { valid: false, error: 'Only https:// or http:// links are allowed.' };
    }
    return { valid: true, sanitized: parsed.toString() };
  } catch {
    return { valid: false, error: 'Please enter a valid https:// URL.' };
  }
}

/**
 * Converts raw Supabase Auth, Postgres/PostgREST, or JSON diagnostic errors into clean,
 * safe user-facing messages that never expose internal UIDs, emails, or stack traces.
 */
export function getSafeErrorMessage(
  error: unknown,
  fallback = 'Something went wrong. Please try again.'
): string {
  if (!error) return fallback;

  const rawMessage =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : typeof error === 'object' && error !== null && 'message' in error
          ? String((error as { message?: unknown }).message ?? fallback)
          : fallback;

  const trimmed = rawMessage.trim();
  if (!trimmed) return fallback;

  // Detect internal structured JSON diagnostic dumps
  if (trimmed.startsWith('{') && (trimmed.includes('"operationType"') || trimmed.includes('"code"'))) {
    try {
      const parsed = JSON.parse(trimmed) as { error?: string; message?: string };
      const inner = `${parsed.error ?? ''} ${parsed.message ?? ''}`.toLowerCase();
      if (
        inner.includes('permission') ||
        inner.includes('row-level security') ||
        inner.includes('42501')
      ) {
        return 'You do not have permission to perform this action. Please sign in with an authorized, verified account.';
      }
      if (inner.includes('unavailable') || inner.includes('offline') || inner.includes('network')) {
        return 'Unable to reach Supabase right now. Please check your connection and try again.';
      }
      if (inner.includes('not-found') || inner.includes('pgrst116')) {
        return 'The requested record could not be found. Please refresh and try again.';
      }
      return fallback;
    } catch {
      return fallback;
    }
  }

  const lower = trimmed.toLowerCase();

  // Supabase Auth & PostgREST error mappings
  if (lower.includes('email logins are disabled') || lower.includes('provider is not enabled')) {
    return 'This sign-in method is not enabled in Supabase Auth settings yet.';
  }
  if (lower.includes('invalid login credentials') || lower.includes('invalid_credentials')) {
    return 'Invalid email or password. Please check your credentials and try again.';
  }
  if (lower.includes('email not confirmed')) {
    return 'Please confirm your email address using the link sent to your inbox before signing in.';
  }
  if (lower.includes('user already registered') || lower.includes('already been registered')) {
    return 'An account with this email already exists. Try signing in instead.';
  }
  if (lower.includes('password should be at least') || lower.includes('weak_password')) {
    return 'Please choose a stronger password (at least 6 characters).';
  }
  if (lower.includes('rate limit') || lower.includes('too many requests') || lower.includes('over_email_send_rate_limit')) {
    return 'Too many attempts. Please wait a moment before trying again.';
  }
  if (lower.includes('failed to fetch') || lower.includes('network error') || lower.includes('networkerror')) {
    return 'Network connection error. Please check your internet connection and retry.';
  }
  if (
    lower.includes('row-level security') ||
    lower.includes('permission denied') ||
    lower.includes('42501') ||
    lower.includes('insufficient permissions')
  ) {
    return 'You do not have permission to perform this action.';
  }
  if (lower.includes('jwt expired') || lower.includes('invalid jwt')) {
    return 'Your session has expired. Please sign in again.';
  }

  if (containsDiagnostic(trimmed)) return fallback;
  // Preserve concise, intentional application validation messages
  return trimmed.slice(0, 260);
}
