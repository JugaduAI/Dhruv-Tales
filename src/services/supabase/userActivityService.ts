import { isSupabaseConfigured, supabase } from '../../lib/supabase';
import type {
  BookmarkEntry,
  BookmarkTargetType,
  DailyUnlockEntry,
  ListeningHistoryEntry,
  PlaybackFormat,
  UserChoiceEntry,
} from '../../types';
import {
  buildListeningHistoryPayload,
  combineSettledActivity,
} from './activityPersistence';
import {
  mapBookmarkRow,
  mapDailyUnlockRow,
  mapListeningHistoryRow,
  mapUserChoiceRow,
  type DbRow,
} from './mappers';

export interface UserActivityState {
  history: ListeningHistoryEntry[];
  bookmarks: BookmarkEntry[];
  dailyUnlocks: DailyUnlockEntry[];
  userChoices: UserChoiceEntry[];
  preferredFormat?: PlaybackFormat;
}

export interface FetchedUserActivityState extends UserActivityState {
  failedCollections: string[];
}

const EMPTY_ACTIVITY: UserActivityState = {
  history: [],
  bookmarks: [],
  dailyUnlocks: [],
  userChoices: [],
};

const GUEST_ACTIVITY_STORAGE_KEY = 'dhruv_tales_guest_activity_v1';
const USER_ACTIVITY_STORAGE_PREFIX = 'dhruv_tales_user_activity_v1_';

function parseStoredActivity(raw: string | null): UserActivityState {
  if (!raw) return { ...EMPTY_ACTIVITY };
  try {
    const parsed = JSON.parse(raw) as Partial<UserActivityState>;
    return {
      history: Array.isArray(parsed.history) ? parsed.history : [],
      bookmarks: Array.isArray(parsed.bookmarks) ? parsed.bookmarks : [],
      dailyUnlocks: Array.isArray(parsed.dailyUnlocks) ? parsed.dailyUnlocks : [],
      userChoices: Array.isArray(parsed.userChoices) ? parsed.userChoices : [],
      preferredFormat: parsed.preferredFormat === 'video' ? 'video' : 'audio',
    };
  } catch {
    return { ...EMPTY_ACTIVITY };
  }
}

export function loadGuestActivity(): UserActivityState {
  if (typeof window === 'undefined') return { ...EMPTY_ACTIVITY };
  try {
    return parseStoredActivity(window.localStorage.getItem(GUEST_ACTIVITY_STORAGE_KEY));
  } catch {
    return { ...EMPTY_ACTIVITY };
  }
}

export function saveGuestActivity(state: UserActivityState): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(GUEST_ACTIVITY_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage quota errors
  }
}

export function loadLocalActivityForUser(uid: string): UserActivityState {
  if (typeof window === 'undefined' || !uid) return { ...EMPTY_ACTIVITY };
  try {
    return parseStoredActivity(
      window.localStorage.getItem(`${USER_ACTIVITY_STORAGE_PREFIX}${uid}`)
    );
  } catch {
    return { ...EMPTY_ACTIVITY };
  }
}

export function saveLocalActivityForUser(uid: string, state: UserActivityState): void {
  if (typeof window === 'undefined' || !uid) return;
  try {
    window.localStorage.setItem(`${USER_ACTIVITY_STORAGE_PREFIX}${uid}`, JSON.stringify(state));
  } catch {
    // Ignore storage quota errors
  }
}

const LISTENING_HISTORY_COLUMNS =
  'id,user_id,story_id,story_owner_uid,episode_id,episode_number,position_sec,duration_sec,completed,updated_at';
const BOOKMARK_COLUMNS = 'id,user_id,target_type,target_id,created_at';
const DAILY_UNLOCK_COLUMNS = 'id,user_id,story_id,episode_id,unlock_date,created_at';
const STORY_CHOICE_COLUMNS =
  'id,user_id,story_id,episode_id,choice_point_id,option_id,option_label_en,option_label_hi,next_episode_id,chosen_at';

export async function fetchUserActivity(uid: string): Promise<FetchedUserActivityState> {
  if (!uid || !isSupabaseConfigured) {
    return {
      ...loadLocalActivityForUser(uid),
      failedCollections: [],
    };
  }

  const [historyRes, bookmarksRes, dailyRes, choicesRes] = await Promise.allSettled([
    supabase
      .from('listening_history')
      .select(LISTENING_HISTORY_COLUMNS)
      .eq('user_id', uid)
      .order('updated_at', { ascending: false })
      .limit(100)
      .then(({ data, error }) => {
        if (error) throw new Error(error.message);
        return (data ?? []).map((row) => mapListeningHistoryRow(row as DbRow));
      }),
    supabase
      .from('bookmarks')
      .select(BOOKMARK_COLUMNS)
      .eq('user_id', uid)
      .order('created_at', { ascending: false })
      .limit(150)
      .then(({ data, error }) => {
        if (error) throw new Error(error.message);
        return (data ?? []).map((row) => mapBookmarkRow(row as DbRow));
      }),
    supabase
      .from('daily_unlocks')
      .select(DAILY_UNLOCK_COLUMNS)
      .eq('user_id', uid)
      .order('created_at', { ascending: false })
      .limit(100)
      .then(({ data, error }) => {
        if (error) throw new Error(error.message);
        return (data ?? []).map((row) => mapDailyUnlockRow(row as DbRow));
      }),
    supabase
      .from('story_choices')
      .select(STORY_CHOICE_COLUMNS)
      .eq('user_id', uid)
      .order('chosen_at', { ascending: true })
      .limit(200)
      .then(({ data, error }) => {
        if (error) throw new Error(error.message);
        return (data ?? []).map((row) => mapUserChoiceRow(row as DbRow));
      }),
  ]);

  return combineSettledActivity({
    history: historyRes,
    bookmarks: bookmarksRes,
    dailyUnlocks: dailyRes,
    userChoices: choicesRes,
  });
}

export async function fetchListeningHistoryPage(
  uid: string,
  page = 1,
  pageSize = 25
): Promise<{ items: ListeningHistoryEntry[]; totalCount: number; hasMore: boolean }> {
  if (!uid || !isSupabaseConfigured) {
    return { items: [], totalCount: 0, hasMore: false };
  }
  const safePage = Math.max(1, Math.floor(page));
  const safeSize = Math.max(1, Math.min(100, Math.floor(pageSize)));
  const from = (safePage - 1) * safeSize;
  const to = from + safeSize - 1;

  const { data, error, count } = await supabase
    .from('listening_history')
    .select(LISTENING_HISTORY_COLUMNS, { count: 'exact' })
    .eq('user_id', uid)
    .order('updated_at', { ascending: false })
    .order('id', { ascending: true })
    .range(from, to);

  if (error) throw new Error(error.message);
  const items = ((data ?? []) as DbRow[]).map(mapListeningHistoryRow);
  const totalCount = typeof count === 'number' ? count : items.length;
  return { items, totalCount, hasMore: from + items.length < totalCount };
}

export async function fetchBookmarksPage(
  uid: string,
  page = 1,
  pageSize = 25,
  targetType?: BookmarkTargetType
): Promise<{ items: BookmarkEntry[]; totalCount: number; hasMore: boolean }> {
  if (!uid || !isSupabaseConfigured) {
    return { items: [], totalCount: 0, hasMore: false };
  }
  const safePage = Math.max(1, Math.floor(page));
  const safeSize = Math.max(1, Math.min(100, Math.floor(pageSize)));
  const from = (safePage - 1) * safeSize;
  const to = from + safeSize - 1;

  let query = supabase
    .from('bookmarks')
    .select(BOOKMARK_COLUMNS, { count: 'exact' })
    .eq('user_id', uid);
  if (targetType) {
    query = query.eq('target_type', targetType);
  }
  const { data, error, count } = await query
    .order('created_at', { ascending: false })
    .order('id', { ascending: true })
    .range(from, to);

  if (error) throw new Error(error.message);
  const items = ((data ?? []) as DbRow[]).map(mapBookmarkRow);
  const totalCount = typeof count === 'number' ? count : items.length;
  return { items, totalCount, hasMore: from + items.length < totalCount };
}

/** Read only pending episodes, independently of the paginated history UI. */
export async function readPendingHistory(uid: string, episodeIds: string[]) {
  if (!uid || !isSupabaseConfigured) throw new Error('History unavailable');
  const { data, error, count } = await supabase
    .from('listening_history')
    .select(LISTENING_HISTORY_COLUMNS, { count: 'exact' })
    .eq('user_id', uid)
    .in('episode_id', episodeIds);
  // Only a complete successful lookup can establish that a row is absent.
  if (error || !data || count !== data.length) throw new Error('Incomplete history lookup');
  return (data as DbRow[]).map(row => {
    if (row.user_id !== uid || !episodeIds.includes(String(row.episode_id)) ||
        !Number.isFinite(Date.parse(String(row.updated_at))) ||
        typeof row.completed !== 'boolean') throw new Error('Invalid history row');
    return mapListeningHistoryRow(row);
  });
}

export async function saveListeningProgress(
  uid: string,
  entry: {
    storyId: string;
    storyOwnerUid?: string;
    episodeId: string;
    episodeNumber: number;
    positionSec: number;
    durationSec: number;
    completed?: boolean;
  }
): Promise<void> {
  if (!uid || !isSupabaseConfigured) return;
  const payload = buildListeningHistoryPayload(uid, entry);
  const { error } = await supabase
    .from('listening_history')
    .upsert(payload, { onConflict: 'user_id,episode_id' });
  if (error) {
    throw new Error(error.message);
  }
}

export async function toggleBookmark(
  uid: string,
  targetType: BookmarkTargetType,
  targetId: string,
  currentlyActive: boolean
): Promise<void> {
  if (!uid || !isSupabaseConfigured) return;
  if (currentlyActive) {
    const { error } = await supabase
      .from('bookmarks')
      .delete()
      .eq('user_id', uid)
      .eq('target_type', targetType)
      .eq('target_id', targetId);
    if (error) throw new Error(error.message);
    return;
  }

  const id = `${uid}_${targetType}_${targetId}`.slice(0, 128);
  const { error } = await supabase.from('bookmarks').upsert(
    {
      id,
      user_id: uid,
      target_type: targetType,
      target_id: targetId,
      created_at: new Date().toISOString(),
    },
    { onConflict: 'user_id,target_type,target_id' }
  );
  if (error) throw new Error(error.message);
}

export async function recordDailyUnlock(
  uid: string,
  storyId: string,
  episodeId: string,
  unlockDate: string
): Promise<void> {
  if (!uid || !isSupabaseConfigured) return;
  const id = `${uid}_${episodeId}`.slice(0, 128);
  const { error } = await supabase.from('daily_unlocks').upsert(
    {
      id,
      user_id: uid,
      story_id: storyId,
      episode_id: episodeId,
      unlock_date: unlockDate,
      created_at: new Date().toISOString(),
    },
    { onConflict: 'user_id,episode_id' }
  );
  if (error) throw new Error(error.message);
}

export async function saveUserChoice(
  uid: string,
  entry: Omit<UserChoiceEntry, 'id' | 'userId' | 'chosenAt'>
): Promise<void> {
  if (!uid || !isSupabaseConfigured) return;
  const id = `${uid}_${entry.storyId}_${entry.episodeId}`.slice(0, 128);
  const { error } = await supabase.from('story_choices').upsert(
    {
      id,
      user_id: uid,
      story_id: entry.storyId,
      episode_id: entry.episodeId,
      choice_point_id: entry.choicePointId,
      option_id: entry.optionId,
      option_label_en: entry.optionLabelEn,
      option_label_hi: entry.optionLabelHi,
      next_episode_id: entry.nextEpisodeId,
      chosen_at: new Date().toISOString(),
    },
    { onConflict: 'user_id,story_id,episode_id' }
  );
  if (error) throw new Error(error.message);
}

export async function deleteUserChoices(choiceIds: string[]): Promise<void> {
  if (!isSupabaseConfigured || choiceIds.length === 0) return;
  const { error } = await supabase.from('story_choices').delete().in('id', choiceIds);
  if (error) throw new Error(error.message);
}
