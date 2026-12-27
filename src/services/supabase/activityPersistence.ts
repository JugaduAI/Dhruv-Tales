import type { User } from '@supabase/supabase-js';
import type {
  BookmarkEntry,
  BookmarkTargetType,
  DailyUnlockEntry,
  LanguageCode,
  ListeningHistoryEntry,
  UserChoiceEntry,
  UserProfile,
} from '../../types';

export interface DisplayIdentity {
  displayName: string;
  email: string;
  avatarInitials: string;
  avatarUrl: string | null;
  isSignedIn: boolean;
}

export function computeInitials(name: string): string {
  const cleaned = (name || '').trim();
  if (!cleaned) return 'DT';
  const parts = cleaned.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  }
  return cleaned.slice(0, 2).toUpperCase();
}

export function getAuthUserDisplayName(user: User | null | undefined): string {
  if (!user) return '';
  const meta = (user.user_metadata ?? {}) as Record<string, unknown>;
  const candidates = [meta.full_name, meta.name, meta.display_name];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) {
      return c.trim().slice(0, 80);
    }
  }
  if (typeof user.email === 'string' && user.email.includes('@')) {
    return user.email.split('@')[0].slice(0, 80);
  }
  return '';
}

export function resolveDisplayIdentity(
  profile: UserProfile | null | undefined,
  authUser: User | null | undefined
): DisplayIdentity {
  const email = profile?.email?.trim() || authUser?.email?.trim() || '';
  const fromProfile = profile?.displayName?.trim() || '';
  const fromAuth = getAuthUserDisplayName(authUser);
  const displayName = fromProfile || fromAuth || 'Listener';
  const avatarInitials =
    profile?.avatarInitials?.trim() || computeInitials(displayName);
  return {
    displayName,
    email,
    avatarInitials,
    avatarUrl: profile?.avatarUrl ?? null,
    isSignedIn: Boolean(profile || authUser),
  };
}

export function buildFallbackUserProfile(
  user: User,
  preferredLanguage: LanguageCode = 'en'
): UserProfile {
  const displayName = getAuthUserDisplayName(user) || 'Listener';
  const meta = (user.user_metadata ?? {}) as Record<string, unknown>;
  const avatarUrl =
    typeof meta.avatar_url === 'string'
      ? meta.avatar_url
      : typeof meta.picture === 'string'
        ? meta.picture
        : null;

  return {
    uid: user.id,
    email: user.email ?? '',
    phoneNumber: user.phone ?? undefined,
    displayName,
    bio: '',
    preferredLanguage,
    preferredFormat: 'audio',
    role: 'listener',
    admin: false,
    isDisabled: false,
    banned: false,
    warningCount: 0,
    avatarInitials: computeInitials(displayName),
    avatarUrl,
  };
}

export function computeBookmarkToggle(
  existing: BookmarkEntry[],
  userId: string,
  targetType: BookmarkTargetType,
  targetId: string,
  nowMs = Date.now()
): {
  currentlyActive: boolean;
  nextActive: boolean;
  nextBookmarks: BookmarkEntry[];
} {
  const currentlyActive = existing.some(
    (b) => b.targetType === targetType && b.targetId === targetId
  );

  if (currentlyActive) {
    return {
      currentlyActive: true,
      nextActive: false,
      nextBookmarks: existing.filter(
        (b) => !(b.targetType === targetType && b.targetId === targetId)
      ),
    };
  }

  const nextEntry: BookmarkEntry = {
    id: `${userId}_${targetType}_${targetId}`.slice(0, 128),
    userId,
    targetType,
    targetId,
    createdAt: nowMs,
  };

  return {
    currentlyActive: false,
    nextActive: true,
    nextBookmarks: [nextEntry, ...existing],
  };
}

export function buildListeningHistoryPayload(
  userId: string,
  entry: {
    storyId: string;
    storyOwnerUid?: string;
    episodeId: string;
    episodeNumber: number;
    positionSec: number;
    durationSec: number;
    completed?: boolean;
  }
): {
  id: string;
  user_id: string;
  story_id: string;
  story_owner_uid: string | null;
  episode_id: string;
  episode_number: number;
  position_sec: number;
  duration_sec: number;
  completed: boolean;
  updated_at: string;
} {
  const safeDuration = Math.max(1, Math.round(entry.durationSec || 1));
  const safePosition = Math.max(0, Math.min(safeDuration, Math.round(entry.positionSec || 0)));
  const completed =
    typeof entry.completed === 'boolean'
      ? entry.completed
      : safeDuration > 0 && safePosition >= Math.floor(safeDuration * 0.92);

  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const storyOwnerUid =
    entry.storyOwnerUid && uuidRegex.test(entry.storyOwnerUid) ? entry.storyOwnerUid : null;

  return {
    id: `${userId}_${entry.episodeId}`.slice(0, 128),
    user_id: userId,
    story_id: entry.storyId,
    story_owner_uid: storyOwnerUid,
    episode_id: entry.episodeId,
    episode_number: Math.max(1, Math.floor(entry.episodeNumber || 1)),
    position_sec: safePosition,
    duration_sec: safeDuration,
    completed,
    updated_at: new Date().toISOString(),
  };
}

export function combineSettledActivity(results: {
  history: PromiseSettledResult<ListeningHistoryEntry[]>;
  bookmarks: PromiseSettledResult<BookmarkEntry[]>;
  dailyUnlocks: PromiseSettledResult<DailyUnlockEntry[]>;
  userChoices: PromiseSettledResult<UserChoiceEntry[]>;
}): {
  history: ListeningHistoryEntry[];
  bookmarks: BookmarkEntry[];
  dailyUnlocks: DailyUnlockEntry[];
  userChoices: UserChoiceEntry[];
  failedCollections: string[];
} {
  const failedCollections: string[] = [];
  if (results.history.status === 'rejected') failedCollections.push('listeningHistory');
  if (results.bookmarks.status === 'rejected') failedCollections.push('bookmarks');
  if (results.dailyUnlocks.status === 'rejected') failedCollections.push('dailyUnlocks');
  if (results.userChoices.status === 'rejected') failedCollections.push('userChoices');

  return {
    history: results.history.status === 'fulfilled' ? results.history.value : [],
    bookmarks: results.bookmarks.status === 'fulfilled' ? results.bookmarks.value : [],
    dailyUnlocks: results.dailyUnlocks.status === 'fulfilled' ? results.dailyUnlocks.value : [],
    userChoices: results.userChoices.status === 'fulfilled' ? results.userChoices.value : [],
    failedCollections,
  };
}

export function isPermissionDeniedError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const obj = err as { code?: unknown; message?: unknown; status?: unknown };
  const code = String(obj.code ?? '').toLowerCase();
  const msg = String(obj.message ?? '').toLowerCase();
  return (
    code === '42501' ||
    code === 'pgrst301' ||
    obj.status === 403 ||
    msg.includes('permission denied') ||
    msg.includes('row-level security')
  );
}
