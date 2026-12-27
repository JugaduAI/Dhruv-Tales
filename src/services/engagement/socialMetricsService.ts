import { isSupabaseConfigured, supabase } from '../../lib/supabase';
import {
  computeAverageStarRating,
  isValidStarRating,
  type StoryRatingSummary,
} from '../../utils/socialMetrics';

export interface StorySocialSnapshot {
  rating: StoryRatingSummary;
  followersCount: number;
}

const LOCAL_RATINGS_PREFIX = 'dhruv_tales_ratings_v1_';
const LOCAL_FOLLOW_DELTA_PREFIX = 'dhruv_tales_follow_delta_v1_';
const SOCIAL_BC_NAME = 'dhruv_tales_social_sync_v1';

let ratingsTableAvailable: boolean | null = null;
let socialRpcAvailable: boolean | null = null;

function broadcastSocialUpdate(payload: { type: 'rating' | 'follow'; storyId?: string; creatorId?: string }): void {
  if (typeof window === 'undefined' || typeof BroadcastChannel === 'undefined') return;
  try {
    const ch = new BroadcastChannel(SOCIAL_BC_NAME);
    ch.postMessage(payload);
    ch.close();
  } catch {
    // Ignore channel errors
  }
}

function readLocalRatingsMap(storyId: string): Record<string, number> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(`${LOCAL_RATINGS_PREFIX}${storyId}`);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const clean: Record<string, number> = {};
    for (const [uid, val] of Object.entries(parsed)) {
      if (isValidStarRating(val)) clean[uid] = val;
    }
    return clean;
  } catch {
    return {};
  }
}

function writeLocalRatingsMap(storyId: string, map: Record<string, number>): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(`${LOCAL_RATINGS_PREFIX}${storyId}`, JSON.stringify(map));
  } catch {
    // Ignore storage quota errors
  }
}

function readLocalFollowCount(creatorId: string, fallback: number): number {
  if (typeof window === 'undefined' || !creatorId) return fallback;
  try {
    const raw = window.localStorage.getItem(`${LOCAL_FOLLOW_DELTA_PREFIX}${creatorId}`);
    if (raw === null) return fallback;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
  } catch {
    return fallback;
  }
}

function writeLocalFollowCount(creatorId: string, count: number): void {
  if (typeof window === 'undefined' || !creatorId) return;
  try {
    window.localStorage.setItem(
      `${LOCAL_FOLLOW_DELTA_PREFIX}${creatorId}`,
      String(Math.max(0, Math.floor(count)))
    );
  } catch {
    // Ignore quota errors
  }
}

function isMissingRelationError(err: { code?: string; message?: string } | null | undefined): boolean {
  if (!err) return false;
  const code = err.code ?? '';
  const msg = (err.message ?? '').toLowerCase();
  return (
    code === '42P01' ||
    code === 'PGRST205' ||
    code === 'PGRST202' ||
    code === '42883' ||
    msg.includes('does not exist') ||
    msg.includes('could not find the table') ||
    msg.includes('could not find the function')
  );
}

/**
 * Loads the live 1–5 star rating summary + live creator follower count.
 */
export async function fetchStorySocialSnapshot(
  storyId: string,
  creatorId: string,
  currentUserId: string | null,
  fallbackFollowersCount = 0
): Promise<StorySocialSnapshot> {
  const localMap = readLocalRatingsMap(storyId);
  const localAgg = computeAverageStarRating(Object.values(localMap));
  const localResult: StorySocialSnapshot = {
    rating: {
      average: localAgg.average,
      count: localAgg.count,
      userStars: currentUserId ? localMap[currentUserId] ?? null : null,
    },
    followersCount: readLocalFollowCount(creatorId, fallbackFollowersCount),
  };

  if (!isSupabaseConfigured || !storyId) {
    return localResult;
  }

  let ratingAvg = localAgg.average;
  let ratingCount = localAgg.count;
  let userStars: number | null = currentUserId ? localMap[currentUserId] ?? null : null;
  let followersCount = fallbackFollowersCount;

  // Try fast RPC summary first when available (returns real totals even for guests)
  if (socialRpcAvailable !== false && creatorId) {
    const { data, error } = await supabase.rpc('get_story_social_summary', {
      p_story_id: storyId,
      p_creator_id: creatorId,
    });
    if (error) {
      if (isMissingRelationError(error)) {
        socialRpcAvailable = false;
      }
    } else {
      socialRpcAvailable = true;
      const row = Array.isArray(data) ? data[0] : data;
      if (row) {
        ratingAvg = Math.round(Number(row.rating_avg ?? 0) * 10) / 10;
        ratingCount = Math.max(0, Math.floor(Number(row.rating_count ?? 0)));
        followersCount = Math.max(0, Math.floor(Number(row.followers_count ?? 0)));
      }
    }
  }

  // Fallback query directly on story_ratings if RPC isn't installed yet
  if (ratingsTableAvailable !== false) {
    if (socialRpcAvailable !== true) {
      const { data, error } = await supabase
        .from('story_ratings')
        .select('user_id, stars')
        .eq('story_id', storyId);

      if (error) {
        if (isMissingRelationError(error)) {
          ratingsTableAvailable = false;
        }
      } else {
        ratingsTableAvailable = true;
        const rows = (data ?? []) as Array<{ user_id: string; stars: number }>;
        const agg = computeAverageStarRating(rows.map((r) => Number(r.stars)));
        ratingAvg = agg.average;
        ratingCount = agg.count;
        if (currentUserId) {
          const mine = rows.find((r) => r.user_id === currentUserId);
          userStars = mine && isValidStarRating(Number(mine.stars)) ? Number(mine.stars) : null;
        } else {
          userStars = null;
        }
      }
    } else if (currentUserId) {
      const { data, error } = await supabase
        .from('story_ratings')
        .select('stars')
        .eq('story_id', storyId)
        .eq('user_id', currentUserId)
        .maybeSingle();
      if (!error) {
        ratingsTableAvailable = true;
        userStars = data && isValidStarRating(Number(data.stars)) ? Number(data.stars) : null;
      } else if (isMissingRelationError(error)) {
        ratingsTableAvailable = false;
      }
    }
  }

  // Also check live creator followers_count when RPC isn't installed
  if (socialRpcAvailable !== true && creatorId) {
    const { data, error } = await supabase
      .from('creators')
      .select('followers_count')
      .eq('id', creatorId)
      .maybeSingle();
    if (!error && data && typeof data.followers_count === 'number') {
      followersCount = Math.max(0, Math.floor(data.followers_count));
    }
  }

  if (ratingsTableAvailable === false) {
    return {
      rating: localResult.rating,
      followersCount,
    };
  }

  return {
    rating: {
      average: ratingAvg,
      count: ratingCount,
      userStars,
    },
    followersCount,
  };
}

/**
 * Persists a user's 1–5 star rating (or removes it when `stars === null`).
 * Always keeps the standard unweighted average synced in Supabase + Realtime.
 */
export async function submitStoryStarRating(
  storyId: string,
  userId: string,
  stars: number | null
): Promise<{ savedRemotely: boolean; error?: string }> {
  if (!storyId || !userId) {
    return { savedRemotely: false, error: 'Please sign in to rate this story.' };
  }
  if (stars !== null && !isValidStarRating(stars)) {
    return { savedRemotely: false, error: 'Rating must be between 1 and 5 stars.' };
  }

  // Update local cache immediately for instant feedback & offline continuity
  const map = readLocalRatingsMap(storyId);
  if (stars === null) {
    delete map[userId];
  } else {
    map[userId] = stars;
  }
  writeLocalRatingsMap(storyId, map);
  broadcastSocialUpdate({ type: 'rating', storyId });

  if (!isSupabaseConfigured || ratingsTableAvailable === false) {
    return { savedRemotely: false };
  }

  if (stars === null) {
    const { error } = await supabase
      .from('story_ratings')
      .delete()
      .eq('story_id', storyId)
      .eq('user_id', userId);
    if (error) {
      if (isMissingRelationError(error)) {
        ratingsTableAvailable = false;
        return { savedRemotely: false };
      }
      return { savedRemotely: false, error: error.message };
    }
    return { savedRemotely: true };
  }

  const { error } = await supabase.from('story_ratings').upsert(
    {
      story_id: storyId,
      user_id: userId,
      stars,
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'story_id,user_id' }
  );

  if (error) {
    if (isMissingRelationError(error)) {
      ratingsTableAvailable = false;
      return { savedRemotely: false };
    }
    return { savedRemotely: false, error: error.message };
  }

  ratingsTableAvailable = true;
  return { savedRemotely: true };
}

/**
 * Records a local follow count cache hint for instant cross-tab feedback
 * while the real count lives in the database trigger on bookmarks.
 */
export function cacheCreatorFollowerCount(creatorId: string, nextCount: number): void {
  writeLocalFollowCount(creatorId, nextCount);
  broadcastSocialUpdate({ type: 'follow', creatorId });
}

let socialChannelSeq = 0;
function nextSocialChannelName(storyId: string, creatorId: string): string {
  socialChannelSeq += 1;
  const nonce = Math.random().toString(36).slice(2, 7);
  return `story-social:${storyId}:${creatorId || 'none'}:${socialChannelSeq}:${nonce}`;
}

/**
 * Subscribes to live rating & creator follower count changes for a story page
 * across all connected users and browser tabs.
 */
export function subscribeStorySocialRealtime(
  storyId: string,
  creatorId: string,
  onChange: () => void
): () => void {
  let active = true;
  let bc: BroadcastChannel | null = null;
  if (typeof window !== 'undefined' && typeof BroadcastChannel !== 'undefined') {
    try {
      bc = new BroadcastChannel(SOCIAL_BC_NAME);
      bc.onmessage = (ev) => {
        if (!active) return;
        const msg = ev.data as { storyId?: string; creatorId?: string } | null;
        if (!msg) return;
        if (msg.storyId === storyId || (creatorId && msg.creatorId === creatorId)) {
          onChange();
        }
      };
    } catch {
      bc = null;
    }
  }

  let channel: ReturnType<typeof supabase.channel> | null = null;
  if (isSupabaseConfigured && storyId) {
    try {
      channel = supabase
        .channel(nextSocialChannelName(storyId, creatorId))
        .on(
          'postgres_changes',
          {
            event: '*',
            schema: 'public',
            table: 'story_ratings',
            filter: `story_id=eq.${storyId}`,
          },
          () => {
            if (active) onChange();
          }
        )
        .on(
          'postgres_changes',
          {
            event: '*',
            schema: 'public',
            table: 'stories',
            filter: `id=eq.${storyId}`,
          },
          () => {
            if (active) onChange();
          }
        )
        .on(
          'postgres_changes',
          {
            event: 'UPDATE',
            schema: 'public',
            table: 'creators',
            ...(creatorId ? { filter: `id=eq.${creatorId}` } : {}),
          },
          () => {
            if (active) onChange();
          }
        )
        .subscribe();
    } catch {
      channel = null;
    }
  }

  return () => {
    active = false;
    if (bc) {
      try {
        bc.close();
      } catch {
        // Ignore close errors
      }
    }
    if (channel) {
      try {
        void supabase.removeChannel(channel);
      } catch {
        // Ignore teardown errors
      }
    }
  };
}
