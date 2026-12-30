import type { User } from '@supabase/supabase-js';
import { isSupabaseConfigured, supabase } from '../../lib/supabase';
import type { LanguageCode, PlaybackFormat, UserProfile } from '../../types';
import { buildFallbackUserProfile, computeInitials } from './activityPersistence';
import { mapProfileRow, type DbRow } from './mappers';

function requireSupabaseConfigured(): void {
  if (!isSupabaseConfigured) {
    throw new Error(
      'Supabase is not configured yet. Set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY in your environment.'
    );
  }
}

interface OAuthCallbackPayload {
  type?: string;
  hash?: string;
  search?: string;
}

function isEmbeddedInIframe(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
}

function parseOAuthCallbackParams(search: string, hash: string): {
  accessToken: string | null;
  refreshToken: string | null;
  code: string | null;
  error: string | null;
} {
  const queryParams = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  const hashParams = new URLSearchParams(hash.startsWith('#') ? hash.slice(1) : hash);

  const errorDescription =
    hashParams.get('error_description') ||
    queryParams.get('error_description') ||
    hashParams.get('error') ||
    queryParams.get('error');

  return {
    accessToken: hashParams.get('access_token') || queryParams.get('access_token'),
    refreshToken: hashParams.get('refresh_token') || queryParams.get('refresh_token'),
    code: queryParams.get('code') || hashParams.get('code'),
    error: errorDescription ? errorDescription.replace(/\+/g, ' ').trim() : null,
  };
}

export function extractOAuthErrorFromLocation(): string | null {
  if (typeof window === 'undefined') return null;
  const parsed = parseOAuthCallbackParams(window.location.search, window.location.hash);
  if (!parsed.error) return null;
  try {
    window.history.replaceState({}, document.title, '/');
  } catch {
    // Ignore history state restrictions
  }
  return parsed.error;
}

export function hasOAuthCallbackParamsInLocation(): boolean {
  if (typeof window === 'undefined') return false;
  const parsed = parseOAuthCallbackParams(window.location.search, window.location.hash);
  return Boolean(parsed.code || (parsed.accessToken && parsed.refreshToken));
}

async function completeSupabaseOAuthCallback(search: string, hash: string): Promise<void> {
  const { accessToken, refreshToken, code, error } = parseOAuthCallbackParams(search, hash);
  if (error) {
    throw new Error(error);
  }

  if (code) {
    const { error: exchangeErr } = await supabase.auth.exchangeCodeForSession(code);
    if (exchangeErr) {
      throw new Error(exchangeErr.message);
    }
    return;
  }

  if (accessToken && refreshToken) {
    const { error: sessionErr } = await supabase.auth.setSession({
      access_token: accessToken,
      refresh_token: refreshToken,
    });
    if (sessionErr) {
      throw new Error(sessionErr.message);
    }
    return;
  }

  throw new Error(
    'Google sign-in returned without session tokens. Verify that your app callback URL is added to Supabase → Authentication → URL Configuration → Redirect URLs.'
  );
}

/**
 * Checks if the current window URL contains Supabase OAuth return params
 * (`?code=...` for PKCE or `#access_token=...&refresh_token=...` for implicit)
 * and ensures a session is established and the URL bar is cleaned up.
 */
export async function tryCompleteOAuthFromCurrentUrl(): Promise<{
  user: User | null;
  accessToken: string | null;
  error?: string;
}> {
  if (typeof window === 'undefined' || !isSupabaseConfigured) {
    return { user: null, accessToken: null };
  }

  const { accessToken, refreshToken, code, error } = parseOAuthCallbackParams(
    window.location.search,
    window.location.hash
  );

  if (error) {
    return { user: null, accessToken: null, error };
  }

  if (!code && !(accessToken && refreshToken)) {
    return { user: null, accessToken: null };
  }

  const cleanUrlBar = () => {
    try {
      window.history.replaceState({}, document.title, '/');
    } catch {
      // Ignore history state restrictions
    }
  };

  // First check whether Supabase's built-in detectSessionInUrl already finished establishing the session
  const existing = await supabase.auth.getSession().catch(() => ({ data: { session: null } }));
  if (existing.data.session?.user) {
    cleanUrlBar();
    return {
      user: existing.data.session.user,
      accessToken: existing.data.session.access_token ?? null,
    };
  }

  if (code) {
    const { data, error: exchangeErr } = await supabase.auth.exchangeCodeForSession(code);
    if (!exchangeErr && data.session?.user) {
      cleanUrlBar();
      return {
        user: data.session.user,
        accessToken: data.session.access_token ?? null,
      };
    }
    // Check getSession once more in case detectSessionInUrl raced and consumed the same code
    const afterRace = await supabase.auth.getSession().catch(() => ({ data: { session: null } }));
    if (afterRace.data.session?.user) {
      cleanUrlBar();
      return {
        user: afterRace.data.session.user,
        accessToken: afterRace.data.session.access_token ?? null,
      };
    }
    return { user: null, accessToken: null, error: exchangeErr?.message };
  }

  if (accessToken && refreshToken) {
    const { data, error: sessionErr } = await supabase.auth.setSession({
      access_token: accessToken,
      refresh_token: refreshToken,
    });
    if (!sessionErr && data.session?.user) {
      cleanUrlBar();
      return {
        user: data.session.user,
        accessToken: data.session.access_token ?? null,
      };
    }
    return { user: null, accessToken: null, error: sessionErr?.message };
  }

  return { user: null, accessToken: null };
}

export async function signInWithGoogleAccount(): Promise<void> {
  requireSupabaseConfigured();
  if (typeof window === 'undefined') return;

  // In a top-level browser tab / installed PWA, use standard full-page OAuth redirect.
  if (!isEmbeddedInIframe()) {
    const redirectTo = `${window.location.origin}/`;
    const { error } = await supabase.auth.signInWithOAuth({
      provider: 'google',
      options: { redirectTo },
    });
    if (error) {
      throw new Error(error.message);
    }
    return;
  }

  // Inside an iframe (e.g. AI Studio preview), accounts.google.com blocks iframe rendering
  // (X-Frame-Options: DENY), so open the Supabase/Google authorize URL directly in a popup.
  const callbackUrl = `${window.location.origin}/auth/callback`;
  const { data, error } = await supabase.auth.signInWithOAuth({
    provider: 'google',
    options: {
      redirectTo: callbackUrl,
      skipBrowserRedirect: true,
    },
  });

  if (error || !data?.url) {
    throw new Error(error?.message || 'Unable to start Google sign-in.');
  }

  const width = 520;
  const height = 680;
  const left = Math.max(0, Math.round(window.screenX + (window.outerWidth - width) / 2));
  const top = Math.max(0, Math.round(window.screenY + (window.outerHeight - height) / 2));
  const popup = window.open(
    data.url,
    'dhruv_google_oauth',
    `popup=yes,width=${width},height=${height},left=${left},top=${top}`
  );

  if (!popup) {
    throw new Error(
      'Popup was blocked by your browser. Please allow popups for this site and click "Continue with Google" again.'
    );
  }

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let closeGraceTimer: number | null = null;
    let pollTimer: number | null = null;
    let channel: BroadcastChannel | null = null;

    const cleanup = () => {
      window.removeEventListener('message', onMessage);
      if (channel) {
        try {
          channel.close();
        } catch {
          // Ignore channel close errors
        }
        channel = null;
      }
      if (pollTimer !== null) {
        window.clearInterval(pollTimer);
        pollTimer = null;
      }
      if (closeGraceTimer !== null) {
        window.clearTimeout(closeGraceTimer);
        closeGraceTimer = null;
      }
    };

    const handlePayload = (payload: OAuthCallbackPayload) => {
      if (settled || payload?.type !== 'DHRUV_SUPABASE_OAUTH_CALLBACK') return;
      settled = true;
      cleanup();
      void completeSupabaseOAuthCallback(payload.search ?? '', payload.hash ?? '')
        .then(() => resolve())
        .catch((err) => reject(err instanceof Error ? err : new Error('Google sign-in failed.')));
    };

    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      handlePayload((event.data ?? {}) as OAuthCallbackPayload);
    };

    window.addEventListener('message', onMessage);

    try {
      if (typeof BroadcastChannel !== 'undefined') {
        channel = new BroadcastChannel('dhruv_supabase_oauth');
        channel.onmessage = (event: MessageEvent) => {
          handlePayload((event.data ?? {}) as OAuthCallbackPayload);
        };
      }
    } catch {
      // Ignore storage partitioning errors; postMessage handles cross-partition iframes
    }

    pollTimer = window.setInterval(() => {
      if (settled) return;
      if (popup.closed && closeGraceTimer === null) {
        closeGraceTimer = window.setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new Error('Google sign-in window was closed before finishing.'));
        }, 1200);
      }
    }, 400);
  });
}

export async function signInWithEmail(email: string, password: string): Promise<User> {
  requireSupabaseConfigured();
  const { data, error } = await supabase.auth.signInWithPassword({
    email: email.trim(),
    password,
  });
  if (error || !data.user) {
    throw new Error(error?.message || 'Invalid login credentials');
  }
  return data.user;
}

export async function signUpWithEmail(
  email: string,
  password: string,
  displayName: string,
  preferredLanguage: LanguageCode = 'en'
): Promise<{ user: User | null; needsEmailConfirmation: boolean }> {
  requireSupabaseConfigured();
  const cleanName = displayName.trim().slice(0, 80) || email.split('@')[0] || 'Listener';
  const redirectTo =
    typeof window !== 'undefined' ? `${window.location.origin}/` : undefined;

  const { data, error } = await supabase.auth.signUp({
    email: email.trim(),
    password,
    options: {
      ...(redirectTo ? { emailRedirectTo: redirectTo } : {}),
      data: {
        full_name: cleanName,
        display_name: cleanName,
        preferred_language: preferredLanguage,
      },
    },
  });
  if (error) {
    throw new Error(error.message);
  }

  const needsEmailConfirmation = Boolean(data.user && !data.session);
  return {
    user: data.user ?? null,
    needsEmailConfirmation,
  };
}

export async function signOutAccount(): Promise<void> {
  if (!isSupabaseConfigured) return;
  const { error } = await supabase.auth.signOut();
  if (error) {
    throw new Error(error.message);
  }
}

export async function resendVerificationEmail(email: string): Promise<void> {
  requireSupabaseConfigured();
  const cleanEmail = email.trim();
  if (!cleanEmail) {
    throw new Error('No email address is linked to this account.');
  }
  const { error } = await supabase.auth.resend({
    type: 'signup',
    email: cleanEmail,
  });
  if (error) {
    throw new Error(error.message);
  }
}

export interface ProfileSyncResult {
  profile: UserProfile;
  fromFallback: boolean;
  error?: string;
}

const PROFILE_SYNC_COLUMNS =
  'id,email,phone_number,display_name,avatar_url,avatar_initials,bio,preferred_language,preferred_format,user_code,role,banned,is_disabled,warning_count,banned_at,ban_reason,last_seen,created_at,updated_at';
const SESSION_SYNC_COLUMNS = 'user_id,session_id,device_info,updated_at';

export async function syncUserProfileDetailed(
  user: User,
  preferredLanguage: LanguageCode = 'en'
): Promise<ProfileSyncResult> {
  if (!isSupabaseConfigured) {
    return {
      profile: buildFallbackUserProfile(user, preferredLanguage),
      fromFallback: true,
      error: 'Supabase is not configured.',
    };
  }

  const [profileRes, sessionRes] = await Promise.all([
    supabase.from('profiles').select(PROFILE_SYNC_COLUMNS).eq('id', user.id).maybeSingle(),
    supabase.from('sessions').select(SESSION_SYNC_COLUMNS).eq('user_id', user.id).maybeSingle(),
  ]);

  if (profileRes.data) {
    return {
      profile: mapProfileRow(
        profileRes.data as DbRow,
        (sessionRes.data as DbRow | null) ?? null
      ),
      fromFallback: false,
    };
  }

  if (profileRes.error) {
    return {
      profile: buildFallbackUserProfile(user, preferredLanguage),
      fromFallback: true,
      error: profileRes.error.message || 'Could not read profile from Supabase.',
    };
  }

  // Fallback when handle_new_user trigger hasn't populated yet
  return {
    profile: buildFallbackUserProfile(user, preferredLanguage),
    fromFallback: true,
    error: 'No matching row found in public.profiles for this account yet.',
  };
}

export async function syncUserProfile(
  user: User,
  preferredLanguage: LanguageCode = 'en'
): Promise<UserProfile> {
  const result = await syncUserProfileDetailed(user, preferredLanguage);
  return result.profile;
}

export async function updateUserProfileRecord(
  uid: string,
  updates: {
    displayName: string;
    bio?: string;
    preferredLanguage?: LanguageCode;
    preferredFormat?: PlaybackFormat;
    avatarUrl?: string | null;
  }
): Promise<void> {
  requireSupabaseConfigured();
  const cleanName = updates.displayName.trim().slice(0, 80);
  if (!cleanName) {
    throw new Error('Display name cannot be empty.');
  }

  const patch: Record<string, unknown> = {
    display_name: cleanName,
    avatar_initials: computeInitials(cleanName),
    updated_at: new Date().toISOString(),
  };

  if (typeof updates.bio === 'string') {
    patch.bio = updates.bio.trim().slice(0, 300);
  }
  if (typeof updates.preferredLanguage === 'string' && updates.preferredLanguage.trim()) {
    patch.preferred_language = updates.preferredLanguage.trim().slice(0, 16);
  }
  if (updates.preferredFormat === 'audio' || updates.preferredFormat === 'video') {
    patch.preferred_format = updates.preferredFormat;
  }
  if (updates.avatarUrl !== undefined) {
    patch.avatar_url = updates.avatarUrl;
  }

  const { error } = await supabase.from('profiles').update(patch).eq('id', uid);
  if (error) {
    throw new Error(error.message);
  }
}

export async function updateUserPreferredFormat(
  uid: string,
  preferredFormat: PlaybackFormat
): Promise<void> {
  if (!isSupabaseConfigured) return;
  const { error } = await supabase
    .from('profiles')
    .update({
      preferred_format: preferredFormat,
      updated_at: new Date().toISOString(),
    })
    .eq('id', uid);
  if (error) {
    throw new Error(error.message);
  }
}

export async function deleteAccountAndData(user: User): Promise<void> {
  requireSupabaseConfigured();
  const uid = user.id;

  // Clean up user-owned activity tables allowed under RLS
  await Promise.allSettled([
    supabase.from('listening_history').delete().eq('user_id', uid),
    supabase.from('bookmarks').delete().eq('user_id', uid),
    supabase.from('story_choices').delete().eq('user_id', uid),
    supabase.from('daily_unlocks').delete().eq('user_id', uid),
    supabase.from('creator_requests').delete().eq('user_id', uid),
  ]);

  // Sign out cleanly after wiping user-accessible data
  await supabase.auth.signOut();
}
