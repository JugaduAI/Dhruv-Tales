import {
  buildEpisodeEngagementKey,
  type EpisodeReactionKind,
  isValidReactionKind,
  validateEpisodeComment,
} from '../../utils/retentionLogic';

export interface EpisodeCommentRecord {
  id: string;
  episodeId: string;
  userId: string;
  authorName: string;
  authorInitials: string;
  text: string;
  createdAt: number;
}

export interface EpisodeEngagementSnapshot {
  counts: Record<EpisodeReactionKind, number>;
  myReaction: EpisodeReactionKind | null;
  comments: EpisodeCommentRecord[];
}

interface StoredEpisodeEngagement {
  reactionsByUser: Record<string, EpisodeReactionKind>;
  comments: EpisodeCommentRecord[];
}

const STORAGE_KEY = 'dhruv_tales_episode_engagement_v1';
export const ENGAGEMENT_UPDATED_EVENT = 'dhruv-tales:episode-engagement-updated';

function emptyCounts(): Record<EpisodeReactionKind, number> {
  return { love: 0, fire: 0, goosebumps: 0, mindblown: 0 };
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

function writeStore(store: Record<string, StoredEpisodeEngagement>, episodeId: string): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
    window.dispatchEvent(new CustomEvent(ENGAGEMENT_UPDATED_EVENT, { detail: { episodeId } }));
  } catch {
    // Ignore storage quota issues
  }
}

export function getEpisodeEngagement(
  episodeId: string,
  currentUserId?: string | null
): EpisodeEngagementSnapshot {
  const store = readStore();
  const key = buildEpisodeEngagementKey(episodeId);
  const bucket = store[key];
  const counts = emptyCounts();

  if (!bucket) {
    return { counts, myReaction: null, comments: [] };
  }

  const reactionsByUser = bucket.reactionsByUser ?? {};
  for (const kind of Object.values(reactionsByUser)) {
    if (isValidReactionKind(kind)) {
      counts[kind] += 1;
    }
  }

  const myReactionRaw = currentUserId ? reactionsByUser[currentUserId] : null;
  const myReaction = isValidReactionKind(myReactionRaw) ? myReactionRaw : null;
  const comments = Array.isArray(bucket.comments)
    ? [...bucket.comments].sort((a, b) => b.createdAt - a.createdAt)
    : [];

  return { counts, myReaction, comments };
}

export function toggleEpisodeReaction(
  episodeId: string,
  userId: string | null | undefined,
  kind: EpisodeReactionKind
): { ok: boolean; requiresSignIn?: boolean; snapshot?: EpisodeEngagementSnapshot } {
  if (!userId) {
    return { ok: false, requiresSignIn: true };
  }
  const store = readStore();
  const key = buildEpisodeEngagementKey(episodeId);
  const bucket: StoredEpisodeEngagement = store[key] ?? { reactionsByUser: {}, comments: [] };
  const nextReactions = { ...(bucket.reactionsByUser ?? {}) };

  if (nextReactions[userId] === kind) {
    delete nextReactions[userId];
  } else {
    nextReactions[userId] = kind;
  }

  store[key] = { ...bucket, reactionsByUser: nextReactions };
  writeStore(store, episodeId);
  return { ok: true, snapshot: getEpisodeEngagement(episodeId, userId) };
}

export function addEpisodeComment(input: {
  episodeId: string;
  userId: string | null | undefined;
  authorName: string;
  authorInitials: string;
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

  const newComment: EpisodeCommentRecord = {
    id: `cmt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    episodeId: input.episodeId,
    userId: input.userId,
    authorName: input.authorName.trim() || 'Listener',
    authorInitials: input.authorInitials.trim().slice(0, 2).toUpperCase() || 'DT',
    text: check.cleaned,
    createdAt: Date.now(),
  };

  store[key] = {
    ...bucket,
    comments: [newComment, ...(bucket.comments ?? [])].slice(0, 200),
  };
  writeStore(store, input.episodeId);
  return { ok: true, snapshot: getEpisodeEngagement(input.episodeId, input.userId) };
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
  return getEpisodeEngagement(episodeId, userId);
}
