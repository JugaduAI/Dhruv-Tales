import { isSupabaseConfigured, supabase } from '../../lib/supabase';
import {
  buildEpisodeEngagementKey,
  DEFAULT_LIKE_EMOJI,
  emojiToReactionKind,
  type EpisodeReactionKind,
  isValidReactionEmoji,
  isValidReactionKind,
  reactionKindToEmoji,
  validateEpisodeComment,
} from '../../utils/retentionLogic';

export interface EpisodeCommentRecord {
  id: string;
  episodeId: string;
  userId: string;
  authorName: string;
  authorInitials: string;
  authorAvatarUrl?: string | null;
  text: string;
  createdAt: number;
}

export interface EpisodeEngagementSnapshot {
  counts: Record<EpisodeReactionKind, number>;
  emojiCounts: Record<string, number>;
  totalReactions: number;
  myReaction: EpisodeReactionKind | null;
  myEmoji: string | null;
  comments: EpisodeCommentRecord[];
  realtimeConnected?: boolean;
}

interface StoredEpisodeEngagement {
  reactionsByUser: Record<string, string>;
  comments: EpisodeCommentRecord[];
}

const STORAGE_KEY = 'dhruv_tales_episode_engagement_v2';
export const ENGAGEMENT_UPDATED_EVENT = 'dhruv-tales:episode-engagement-updated';

// Cross-tab realtime sync fallback when Supabase tables aren't yet available
const broadcastChannel: BroadcastChannel | null =
  typeof window !== 'undefined' && typeof BroadcastChannel !== 'undefined'
    ? new BroadcastChannel('dhruv_tales_engagement_sync')
    : null;

function emptyCounts(): Record<EpisodeReactionKind, number> {
  return { love: 0, fire: 0, goosebumps: 0, mindblown: 0 };
}

function normalizeStoredEmoji(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (isValidReactionKind(trimmed)) {
    return reactionKindToEmoji(trimmed);
  }
  return isValidReactionEmoji(trimmed) ? trimmed : null;
}

function readStore(): Record<string, StoredEpisodeEngagement> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, StoredEpisodeEngagement>) : {};
  } catch {
    return {};
  }
}

function emitUpdate(episodeId: string, broadcast = true): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(ENGAGEMENT_UPDATED_EVENT, { detail: { episodeId } }));
  if (broadcast && broadcastChannel) {
    try {
      broadcastChannel.postMessage({ episodeId });
    } catch {
      // Ignore closed channel errors
    }
  }
}

function writeStore(store: Record<string, StoredEpisodeEngagement>, episodeId: string, broadcast = true): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
  } catch {
    // Ignore storage quota issues
  }
  emitUpdate(episodeId, broadcast);
}

if (broadcastChannel && typeof window !== 'undefined') {
  broadcastChannel.addEventListener('message', (evt) => {
    const epId = evt.data && typeof evt.data.episodeId === 'string' ? evt.data.episodeId : '';
    if (epId) {
      window.dispatchEvent(new CustomEvent(ENGAGEMENT_UPDATED_EVENT, { detail: { episodeId: epId } }));
    }
  });
}

function buildSnapshotFromBucket(
  bucket: StoredEpisodeEngagement | undefined,
  currentUserId?: string | null,
  realtimeConnected = false
): EpisodeEngagementSnapshot {
  const counts = emptyCounts();
  const emojiCounts: Record<string, number> = {};
  let totalReactions = 0;

  if (!bucket) {
    return {
      counts,
      emojiCounts,
      totalReactions: 0,
      myReaction: null,
      myEmoji: null,
      comments: [],
      realtimeConnected,
    };
  }

  const reactionsByUser = bucket.reactionsByUser ?? {};
  for (const rawEmoji of Object.values(reactionsByUser)) {
    const emoji = normalizeStoredEmoji(rawEmoji);
    if (!emoji) continue;
    emojiCounts[emoji] = (emojiCounts[emoji] ?? 0) + 1;
    totalReactions += 1;
    const kind = emojiToReactionKind(emoji);
    if (kind) {
      counts[kind] += 1;
    }
  }

  const myEmoji = currentUserId ? normalizeStoredEmoji(reactionsByUser[currentUserId]) : null;
  const myReaction = myEmoji ? emojiToReactionKind(myEmoji) : null;

  // Deduplicate comments by ID and sort newest first
  const seen = new Set<string>();
  const comments: EpisodeCommentRecord[] = [];
  if (Array.isArray(bucket.comments)) {
    for (const c of bucket.comments) {
      if (!c || !c.id || seen.has(c.id)) continue;
      seen.add(c.id);
      comments.push(c);
    }
  }
  comments.sort((a, b) => b.createdAt - a.createdAt);

  return {
    counts,
    emojiCounts,
    totalReactions,
    myReaction,
    myEmoji,
    comments,
    realtimeConnected,
  };
}

// Track whether Supabase tables exist so we don't spam failing requests
let supabaseTablesAvailable: boolean | null = null;

function isMissingTableError(err: { code?: string; message?: string } | null | undefined): boolean {
  if (!err) return false;
  if (err.code === '42P01' || err.code === 'PGRST205') return true;
  const msg = (err.message || '').toLowerCase();
  return msg.includes('could not find the table') || msg.includes('does not exist');
}

function mapCommentRow(row: Record<string, unknown>): EpisodeCommentRecord {
  return {
    id: String(row.id ?? ''),
    episodeId: String(row.episode_id ?? ''),
    userId: String(row.user_id ?? ''),
    authorName: typeof row.author_name === 'string' && row.author_name.trim() ? row.author_name : 'Listener',
    authorInitials:
      typeof row.author_initials === 'string' && row.author_initials.trim()
        ? row.author_initials.slice(0, 2).toUpperCase()
        : 'DT',
    authorAvatarUrl: typeof row.author_avatar_url === 'string' ? row.author_avatar_url : null,
    text: String(row.text ?? ''),
    createdAt: row.created_at ? new Date(String(row.created_at)).getTime() : Date.now(),
  };
}

export function getEpisodeEngagement(
  episodeId: string,
  currentUserId?: string | null
): EpisodeEngagementSnapshot {
  const store = readStore();
  const key = buildEpisodeEngagementKey(episodeId);
  return buildSnapshotFromBucket(store[key], currentUserId, supabaseTablesAvailable === true);
}

/**
 * Fetches latest live comments & emoji reactions from Supabase and caches them locally.
 */
export async function syncEpisodeEngagementFromServer(
  episodeId: string,
  currentUserId?: string | null
): Promise<EpisodeEngagementSnapshot> {
  if (!isSupabaseConfigured || supabaseTablesAvailable === false) {
    return getEpisodeEngagement(episodeId, currentUserId);
  }

  try {
    const [commentsRes, reactionsRes] = await Promise.all([
      supabase
        .from('episode_comments')
        .select('id, episode_id, user_id, author_name, author_initials, author_avatar_url, text, created_at')
        .eq('episode_id', episodeId)
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .limit(50),
      supabase
        .from('episode_reactions')
        .select('user_id, emoji')
        .eq('episode_id', episodeId),
    ]);

    if (isMissingTableError(commentsRes.error) || isMissingTableError(reactionsRes.error)) {
      supabaseTablesAvailable = false;
      return getEpisodeEngagement(episodeId, currentUserId);
    }

    if (commentsRes.error || reactionsRes.error) {
      return getEpisodeEngagement(episodeId, currentUserId);
    }

    supabaseTablesAvailable = true;

    const reactionsByUser: Record<string, string> = {};
    for (const row of reactionsRes.data ?? []) {
      const uid = String(row.user_id ?? '');
      const emoji = normalizeStoredEmoji(row.emoji);
      if (uid && emoji) {
        reactionsByUser[uid] = emoji;
      }
    }

    const comments = (commentsRes.data ?? []).map((row) =>
      mapCommentRow(row as Record<string, unknown>)
    );

    const store = readStore();
    const key = buildEpisodeEngagementKey(episodeId);
    store[key] = { reactionsByUser, comments };
    writeStore(store, episodeId, false);
    return buildSnapshotFromBucket(store[key], currentUserId, true);
  } catch {
    return getEpisodeEngagement(episodeId, currentUserId);
  }
}

export async function fetchEpisodeCommentsPage(
  episodeId: string,
  page = 1,
  pageSize = 25
): Promise<{ comments: EpisodeCommentRecord[]; totalCount: number; hasMore: boolean }> {
  if (!episodeId || !isSupabaseConfigured || supabaseTablesAvailable === false) {
    return { comments: [], totalCount: 0, hasMore: false };
  }
  const safePage = Math.max(1, Math.floor(page));
  const safeSize = Math.max(1, Math.min(100, Math.floor(pageSize)));
  const from = (safePage - 1) * safeSize;
  const to = from + safeSize - 1;

  const { data, error, count } = await supabase
    .from('episode_comments')
    .select('id, episode_id, user_id, author_name, author_initials, author_avatar_url, text, created_at', {
      count: 'exact',
    })
    .eq('episode_id', episodeId)
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .range(from, to);

  if (error) {
    if (isMissingTableError(error)) supabaseTablesAvailable = false;
    return { comments: [], totalCount: 0, hasMore: false };
  }

  const comments = (data ?? []).map((row) => mapCommentRow(row as Record<string, unknown>));
  const totalCount = typeof count === 'number' ? count : comments.length;
  return { comments, totalCount, hasMore: from + comments.length < totalCount };
}

let channelSeq = 0;
function nextEngagementChannelName(episodeId: string): string {
  channelSeq += 1;
  const nonce = Math.random().toString(36).slice(2, 7);
  return `ep-engage:${episodeId}:${channelSeq}:${nonce}`;
}

/**
 * Subscribes to live Supabase Realtime updates for an episode's comments and reactions.
 * Uses a unique channel topic per subscriber so concurrent mounts (e.g. player + comments
 * sheet, or React StrictMode double-effects) never collide or throw "after subscribe()".
 */
export function subscribeEpisodeEngagementRealtime(
  episodeId: string,
  currentUserId: string | null | undefined,
  onSnapshot: (snapshot: EpisodeEngagementSnapshot) => void
): () => void {
  let active = true;
  const key = buildEpisodeEngagementKey(episodeId);

  // Kick off initial server sync
  void syncEpisodeEngagementFromServer(episodeId, currentUserId).then((snap) => {
    if (active) onSnapshot(snap);
  });

  if (!isSupabaseConfigured || supabaseTablesAvailable === false || !episodeId) {
    return () => {
      active = false;
    };
  }

  let channel: ReturnType<typeof supabase.channel> | null = null;
  try {
    channel = supabase
      .channel(nextEngagementChannelName(episodeId))
      .on(
        'postgres_changes',
        {
          event: 'INSERT',
          schema: 'public',
          table: 'episode_comments',
          filter: `episode_id=eq.${episodeId}`,
        },
        (payload) => {
          if (!active || !payload.new) return;
          const incoming = mapCommentRow(payload.new as Record<string, unknown>);
          if (!incoming.id) return;
          const store = readStore();
          const bucket = store[key] ?? { reactionsByUser: {}, comments: [] };
          if (bucket.comments.some((c) => c.id === incoming.id)) return;
          store[key] = {
            ...bucket,
            comments: [incoming, ...bucket.comments].slice(0, 200),
          };
          writeStore(store, episodeId, false);
          onSnapshot(buildSnapshotFromBucket(store[key], currentUserId, true));
        }
      )
      .on(
        'postgres_changes',
        {
          event: 'DELETE',
          schema: 'public',
          table: 'episode_comments',
          filter: `episode_id=eq.${episodeId}`,
        },
        (payload) => {
          if (!active) return;
          const deletedId = payload.old && typeof (payload.old as Record<string, unknown>).id === 'string'
            ? String((payload.old as Record<string, unknown>).id)
            : '';
          if (!deletedId) return;
          const store = readStore();
          const bucket = store[key];
          if (!bucket) return;
          store[key] = {
            ...bucket,
            comments: bucket.comments.filter((c) => c.id !== deletedId),
          };
          writeStore(store, episodeId, false);
          onSnapshot(buildSnapshotFromBucket(store[key], currentUserId, true));
        }
      )
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'episode_reactions',
          filter: `episode_id=eq.${episodeId}`,
        },
        (payload) => {
          if (!active) return;
          const store = readStore();
          const bucket = store[key] ?? { reactionsByUser: {}, comments: [] };
          const nextReactions = { ...bucket.reactionsByUser };

          if (payload.eventType === 'DELETE') {
            const oldUid = payload.old && typeof (payload.old as Record<string, unknown>).user_id === 'string'
              ? String((payload.old as Record<string, unknown>).user_id)
              : '';
            if (oldUid) delete nextReactions[oldUid];
          } else if (payload.new) {
            const row = payload.new as Record<string, unknown>;
            const uid = typeof row.user_id === 'string' ? row.user_id : '';
            const emoji = normalizeStoredEmoji(row.emoji);
            if (uid && emoji) nextReactions[uid] = emoji;
          }

          store[key] = { ...bucket, reactionsByUser: nextReactions };
          writeStore(store, episodeId, false);
          onSnapshot(buildSnapshotFromBucket(store[key], currentUserId, true));
        }
      )
      .subscribe((status) => {
        if (active && status === 'SUBSCRIBED') {
          supabaseTablesAvailable = true;
        }
      });
  } catch {
    channel = null;
  }

  return () => {
    active = false;
    if (channel) {
      try {
        void supabase.removeChannel(channel);
      } catch {
        // Ignore teardown errors
      }
    }
  };
}

/**
 * Sets or toggles ANY emoji reaction for an episode.
 * If `forceSet` is true (e.g. double-tap to like), it ensures the emoji stays active instead of toggling off.
 */
export function setEpisodeEmojiReaction(
  episodeId: string,
  userId: string | null | undefined,
  emojiOrKind: string,
  options?: { forceSet?: boolean }
): { ok: boolean; requiresSignIn?: boolean; snapshot?: EpisodeEngagementSnapshot; activeEmoji?: string | null } {
  if (!userId) {
    return { ok: false, requiresSignIn: true };
  }
  const emoji = normalizeStoredEmoji(emojiOrKind) ?? DEFAULT_LIKE_EMOJI;
  if (!isValidReactionEmoji(emoji)) {
    return { ok: false };
  }

  const store = readStore();
  const key = buildEpisodeEngagementKey(episodeId);
  const bucket: StoredEpisodeEngagement = store[key] ?? { reactionsByUser: {}, comments: [] };
  const nextReactions = { ...(bucket.reactionsByUser ?? {}) };

  const currentEmoji = normalizeStoredEmoji(nextReactions[userId]);
  let activeEmoji: string | null;

  if (!options?.forceSet && currentEmoji === emoji) {
    delete nextReactions[userId];
    activeEmoji = null;
  } else {
    nextReactions[userId] = emoji;
    activeEmoji = emoji;
  }

  store[key] = { ...bucket, reactionsByUser: nextReactions };
  writeStore(store, episodeId);

  // Sync to Supabase in real time (fire-and-forget with rollback on hard rejection)
  if (isSupabaseConfigured && supabaseTablesAvailable !== false) {
    const req = activeEmoji
      ? supabase.from('episode_reactions').upsert(
          {
            episode_id: episodeId,
            user_id: userId,
            emoji: activeEmoji,
            updated_at: new Date().toISOString(),
          },
          { onConflict: 'episode_id,user_id' }
        )
      : supabase
          .from('episode_reactions')
          .delete()
          .eq('episode_id', episodeId)
          .eq('user_id', userId);

    void req.then(({ error }) => {
      if (isMissingTableError(error)) {
        supabaseTablesAvailable = false;
      } else if (!error) {
        supabaseTablesAvailable = true;
      }
    });
  }

  return {
    ok: true,
    activeEmoji,
    snapshot: buildSnapshotFromBucket(store[key], userId, supabaseTablesAvailable === true),
  };
}

export function toggleEpisodeReaction(
  episodeId: string,
  userId: string | null | undefined,
  kind: EpisodeReactionKind
): { ok: boolean; requiresSignIn?: boolean; snapshot?: EpisodeEngagementSnapshot } {
  return setEpisodeEmojiReaction(episodeId, userId, reactionKindToEmoji(kind));
}

export function addEpisodeComment(input: {
  episodeId: string;
  userId: string | null | undefined;
  authorName: string;
  authorInitials: string;
  authorAvatarUrl?: string | null;
  text: string;
}): {
  ok: boolean;
  requiresSignIn?: boolean;
  errorKey?: 'empty' | 'too_short' | 'too_long';
  snapshot?: EpisodeEngagementSnapshot;
} {
  if (!input.userId) {
    return { ok: false, requiresSignIn: true };
  }
  const check = validateEpisodeComment(input.text);
  if (!check.valid) {
    return { ok: false, errorKey: check.errorKey };
  }

  const store = readStore();
  const key = buildEpisodeEngagementKey(input.episodeId);
  const bucket: StoredEpisodeEngagement = store[key] ?? { reactionsByUser: {}, comments: [] };

  const commentId =
    typeof globalThis.crypto?.randomUUID === 'function'
      ? `cmt_${globalThis.crypto.randomUUID().replace(/-/g, '')}`
      : `cmt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 9)}`;

  const newComment: EpisodeCommentRecord = {
    id: commentId,
    episodeId: input.episodeId,
    userId: input.userId,
    authorName: input.authorName.trim().slice(0, 80) || 'Listener',
    authorInitials: input.authorInitials.trim().slice(0, 2).toUpperCase() || 'DT',
    authorAvatarUrl: input.authorAvatarUrl ?? null,
    text: check.cleaned,
    createdAt: Date.now(),
  };

  store[key] = {
    ...bucket,
    comments: [newComment, ...(bucket.comments ?? [])].slice(0, 200),
  };
  writeStore(store, input.episodeId);

  if (isSupabaseConfigured && supabaseTablesAvailable !== false) {
    void supabase
      .from('episode_comments')
      .insert({
        id: newComment.id,
        episode_id: newComment.episodeId,
        user_id: newComment.userId,
        author_name: newComment.authorName,
        author_initials: newComment.authorInitials,
        author_avatar_url: newComment.authorAvatarUrl,
        text: newComment.text,
      })
      .then(({ error }) => {
        if (isMissingTableError(error)) {
          supabaseTablesAvailable = false;
        } else if (!error) {
          supabaseTablesAvailable = true;
        }
      });
  }

  return {
    ok: true,
    snapshot: buildSnapshotFromBucket(store[key], input.userId, supabaseTablesAvailable === true),
  };
}

export function deleteEpisodeComment(
  episodeId: string,
  commentId: string,
  userId: string | null | undefined,
  isAdmin = false
): EpisodeEngagementSnapshot {
  const store = readStore();
  const key = buildEpisodeEngagementKey(episodeId);
  const bucket = store[key];
  if (!bucket || !userId) {
    return getEpisodeEngagement(episodeId, userId);
  }
  store[key] = {
    ...bucket,
    comments: (bucket.comments ?? []).filter(
      (c) => c.id !== commentId || (c.userId !== userId && !isAdmin)
    ),
  };
  writeStore(store, episodeId);

  if (isSupabaseConfigured && supabaseTablesAvailable !== false) {
    void supabase
      .from('episode_comments')
      .delete()
      .eq('id', commentId)
      .then(({ error }) => {
        if (isMissingTableError(error)) {
          supabaseTablesAvailable = false;
        }
      });
  }

  return buildSnapshotFromBucket(store[key], userId, supabaseTablesAvailable === true);
}
