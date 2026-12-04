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

export async function signInWithGoogleAccount(): Promise<void> {
  requireSupabaseConfigured();
  const redirectTo =
    typeof window !== 'undefined' ? `${window.location.origin}/profile` : undefined;
  const { error } = await supabase.auth.signInWithOAuth({
    provider: 'google',
    options: {
      ...(redirectTo ? { redirectTo } : {}),
    },
  });
  if (error) {
    throw new Error(error.message);
  }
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
    typeof window !== 'undefined' ? `${window.location.origin}/profile` : undefined;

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

export async function syncUserProfile(
  user: User,
  preferredLanguage: LanguageCode = 'en'
): Promise<UserProfile> {
  if (!isSupabaseConfigured) {
    return buildFallbackUserProfile(user, preferredLanguage);
  }

  const [profileRes, sessionRes] = await Promise.all([
    supabase.from('profiles').select('*').eq('id', user.id).maybeSingle(),
    supabase.from('sessions').select('*').eq('user_id', user.id).maybeSingle(),
  ]);

  if (profileRes.data) {
    return mapProfileRow(
      profileRes.data as DbRow,
      (sessionRes.data as DbRow | null) ?? null
    );
  }

  // Fallback when handle_new_user trigger hasn't populated yet
  return buildFallbackUserProfile(user, preferredLanguage);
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
