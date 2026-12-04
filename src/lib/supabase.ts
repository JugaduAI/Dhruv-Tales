import { createClient, type SupabaseClient } from '@supabase/supabase-js';

const viteEnv = (import.meta as ImportMeta & { env?: Record<string, string | undefined> }).env;

const rawUrl = (viteEnv?.VITE_SUPABASE_URL ?? '').trim();
const rawAnonKey = (viteEnv?.VITE_SUPABASE_ANON_KEY ?? '').trim();

function isValidHttpUrl(value: string): boolean {
  if (!value) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

/**
 * True only when real VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY are configured.
 * Client services short-circuit on `!isSupabaseConfigured` so preview environments
 * load cleanly with an empty state and zero failed network requests.
 */
export const isSupabaseConfigured: boolean =
  isValidHttpUrl(rawUrl) && rawAnonKey.length > 0 && !rawUrl.includes('placeholder.supabase.co');

const SAFE_URL = isSupabaseConfigured ? rawUrl : 'https://placeholder.supabase.co';
const SAFE_ANON_KEY = isSupabaseConfigured ? rawAnonKey : 'placeholder-anon-key';

export const supabase: SupabaseClient = createClient(SAFE_URL, SAFE_ANON_KEY, {
  auth: {
    persistSession: true,
    autoRefreshToken: isSupabaseConfigured,
    detectSessionInUrl: isSupabaseConfigured,
  },
});

export async function getSupabaseAccessToken(): Promise<string | null> {
  if (!isSupabaseConfigured) return null;
  try {
    const { data, error } = await supabase.auth.getSession();
    if (error || !data.session?.access_token) return null;
    return data.session.access_token;
  } catch {
    return null;
  }
}

export function getSupabaseConfigStatus(): {
  configured: boolean;
  url: string;
} {
  return {
    configured: isSupabaseConfigured,
    url: isSupabaseConfigured ? rawUrl : '',
  };
}
