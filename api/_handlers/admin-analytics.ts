import type { VercelRequest, VercelResponse } from '@vercel/node';
import type {
  AnalyticsDateRangePreset,
  AnalyticsTimeGranularity,
  Category,
  CoinTransaction,
  CoinWallet,
  Creator,
  Episode,
  ListeningHistoryEntry,
  SessionLogEntry,
  Story,
  UserProfile,
} from '../../src/types/index.js';
import {
  computeAdminAnalyticsReport,
  computePerUserAnalytics,
  isMissingAnalyticsRpcError,
  mapRpcAnalyticsSummaryToReport,
  resolveDateRangeBounds,
} from '../_lib/analyticsEngine.js';
import { requireAdmin, sendAuthErrorResponse } from '../_lib/auth.js';
import { applyCorsHeaders } from '../_lib/cors.js';
import {
  isValidUuid,
  mapCategoryRow,
  mapCreatorRow,
  mapEpisodeRow,
  mapListeningHistoryRow,
  mapProfileRow,
  mapSessionLogRow,
  mapStoryRow,
  mapTransactionRow,
  mapWalletRow,
  type DbRow,
} from '../_lib/dbMappers.js';

const MAX_SCAN_ROWS = 10000;
const TX_COLS = 'id,user_id,type,stars,balance_after,amount_inr,episode_id,story_id,creator_id,note,created_at';
const HIST_COLS = 'id,user_id,story_id,story_owner_uid,episode_id,episode_number,position_sec,duration_sec,completed,updated_at';
const WALLET_COLS = 'user_id,stars,lifetime_purchased,lifetime_spent,updated_at';
const PROFILE_COLS = 'id,email,phone_number,display_name,avatar_initials,role,banned,is_disabled,warning_count,ban_reason,last_seen,created_at';
const SESSION_COLS = 'user_id,session_id,device_info,updated_at';
const STORY_COLS = 'id,title,title_hi,genre_id,language,creator_id,creator_name,total_plays,episode_count,visibility,is_deleted,price_override_coins';
const EPISODE_COLS = 'id,story_id,episode_number,title,title_hi,duration_sec,price_stars,is_deleted';
const CREATOR_COLS = 'id,owner_uid,name,handle,language,followers_count,stories_count,verified';
const CATEGORY_COLS = 'id,slug,name_en,name_hi,accent_hex,sort_order,is_active';

function getQueryString(req: VercelRequest, key: string): string {
  const raw = req.query?.[key];
  if (Array.isArray(raw)) return String(raw[0] ?? '').trim();
  return typeof raw === 'string' ? raw.trim() : '';
}

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  if (applyCorsHeaders(req, res)) return;
  res.setHeader('Cache-Control', 'private, no-store');

  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    res.status(405).json({ code: 'method_not_allowed', error: 'Use GET /api/admin/analytics.' });
    return;
  }

  try {
    const auth = await requireAdmin(req);
    const { supabase } = auth;

    const rawRange = getQueryString(req, 'range');
    const preset: AnalyticsDateRangePreset =
      rawRange === '7d' ||
      rawRange === '30d' ||
      rawRange === '90d' ||
      rawRange === 'all' ||
      rawRange === 'custom'
        ? rawRange
        : '30d';

    const rawGranularity = getQueryString(req, 'granularity');
    const granularity: AnalyticsTimeGranularity =
      rawGranularity === 'daily' || rawGranularity === 'weekly' || rawGranularity === 'monthly'
        ? rawGranularity
        : preset === '90d' || preset === 'all'
          ? 'weekly'
          : 'daily';

    const fromParam = getQueryString(req, 'from');
    const toParam = getQueryString(req, 'to');
    const customStartMs = fromParam ? Date.parse(fromParam) : null;
    const customEndMs = toParam ? Date.parse(`${toParam}T23:59:59.999Z`) : null;
    const nowMs = Date.now();
    const { startMs, endMs } = resolveDateRangeBounds(preset, nowMs, customStartMs, customEndMs);

    const userIdParam = getQueryString(req, 'userId');

    // Per-user deep-dive query mode (explicit column projections, only referenced stories/episodes)
    if (userIdParam) {
      if (!isValidUuid(userIdParam)) {
        res.status(400).json({ code: 'invalid_user', error: 'Provide a valid userId.' });
        return;
      }

      const [profileRes, sessionRes, walletRes, txRes, histRes, sessLogsRes] = await Promise.all([
        supabase.from('profiles').select(PROFILE_COLS).eq('id', userIdParam).maybeSingle(),
        supabase.from('sessions').select(SESSION_COLS).eq('user_id', userIdParam).maybeSingle(),
        supabase.from('wallets').select(WALLET_COLS).eq('user_id', userIdParam).maybeSingle(),
        supabase
          .from('transactions')
          .select(TX_COLS)
          .eq('user_id', userIdParam)
          .order('created_at', { ascending: false })
          .limit(1000),
        supabase
          .from('listening_history')
          .select(HIST_COLS)
          .eq('user_id', userIdParam)
          .order('updated_at', { ascending: false })
          .limit(1000),
        supabase
          .from('session_logs')
          .select('id,user_id,device_id,device_info,event_type,warning_count_after,banned_after,note,created_at')
          .eq('user_id', userIdParam)
          .order('created_at', { ascending: false })
          .limit(200),
      ]);

      if (!profileRes.data) {
        res.status(404).json({ code: 'user_not_found', error: 'User profile not found.' });
        return;
      }

      const user = mapProfileRow(
        profileRes.data as DbRow,
        (sessionRes.data as DbRow | null) ?? null
      );
      const wallet = mapWalletRow(userIdParam, (walletRes.data as DbRow | null) ?? null);
      const transactions = ((txRes.data as DbRow[] | null) ?? []).map(mapTransactionRow);
      const history = ((histRes.data as DbRow[] | null) ?? []).map(mapListeningHistoryRow);
      const sessions: SessionLogEntry[] = ((sessLogsRes.data as DbRow[] | null) ?? []).map(
        mapSessionLogRow
      );

      const storyIdSet = new Set<string>();
      const episodeIdSet = new Set<string>();
      for (const tx of transactions) {
        if (tx.storyId) storyIdSet.add(tx.storyId);
        if (tx.episodeId) episodeIdSet.add(tx.episodeId);
      }
      for (const entry of history) {
        if (entry.storyId) storyIdSet.add(entry.storyId);
        if (entry.episodeId) episodeIdSet.add(entry.episodeId);
      }

      const chunkIds = (ids: string[], size = 100): string[][] => {
        const chunks: string[][] = [];
        for (let i = 0; i < ids.length; i += size) chunks.push(ids.slice(i, i + size));
        return chunks;
      };

      const [storyChunks, episodeChunks] = await Promise.all([
        Promise.all(
          chunkIds(Array.from(storyIdSet)).map((ids) =>
            supabase.from('stories').select(STORY_COLS).in('id', ids)
          )
        ),
        Promise.all(
          chunkIds(Array.from(episodeIdSet)).map((ids) =>
            supabase.from('episodes').select(EPISODE_COLS).in('id', ids)
          )
        ),
      ]);

      const stories = storyChunks.flatMap((chunk) =>
        ((chunk.data as DbRow[] | null) ?? []).map(mapStoryRow)
      );
      const episodes = episodeChunks.flatMap((chunk) =>
        ((chunk.data as DbRow[] | null) ?? []).map(mapEpisodeRow)
      );

      const detail = computePerUserAnalytics({
        user,
        wallet,
        transactions,
        history,
        sessions,
        stories,
        episodes,
        startMs,
        endMs,
      });

      res.status(200).json({ ok: true, userDetail: detail });
      return;
    }

    // 1. Primary path: PostgreSQL aggregation RPC (zero 10k-row scan cap!)
    const rpcRes = await supabase.rpc('get_admin_analytics_summary', {
      p_start_at: startMs !== null ? new Date(startMs).toISOString() : null,
      p_end_at: endMs !== null ? new Date(endMs).toISOString() : null,
      p_granularity: granularity,
    });

    if (!rpcRes.error && rpcRes.data && typeof rpcRes.data === 'object') {
      const report = mapRpcAnalyticsSummaryToReport({
        payload: rpcRes.data as Record<string, unknown>,
        preset,
        granularity,
        startMs,
        endMs,
        nowMs,
      });
      res.status(200).json({ ok: true, report, engine: 'postgres_rpc' });
      return;
    }

    if (rpcRes.error && !isMissingAnalyticsRpcError(rpcRes.error)) {
      console.warn('[api/admin/analytics] RPC error, falling back:', rpcRes.error.message);
    }

    // 2. Fallback path (when Phase 2 SQL migration has not yet been applied): explicit-column bounded scan
    let txQuery = supabase
      .from('transactions')
      .select(TX_COLS)
      .order('created_at', { ascending: false })
      .limit(MAX_SCAN_ROWS);
    let histQuery = supabase
      .from('listening_history')
      .select(HIST_COLS)
      .order('updated_at', { ascending: false })
      .limit(MAX_SCAN_ROWS);

    if (startMs !== null) {
      const startIso = new Date(startMs).toISOString();
      txQuery = txQuery.gte('created_at', startIso);
      histQuery = histQuery.gte('updated_at', startIso);
    }
    if (endMs !== null) {
      const endIso = new Date(endMs).toISOString();
      txQuery = txQuery.lte('created_at', endIso);
      histQuery = histQuery.lte('updated_at', endIso);
    }

    const [
      txRes,
      histRes,
      walletsRes,
      profilesRes,
      sessionsRes,
      storiesRes,
      episodesRes,
      creatorsRes,
      categoriesRes,
    ] = await Promise.all([
      txQuery,
      histQuery,
      supabase.from('wallets').select(WALLET_COLS),
      supabase.from('profiles').select(PROFILE_COLS),
      supabase.from('sessions').select(SESSION_COLS),
      supabase.from('stories').select(STORY_COLS),
      supabase.from('episodes').select(EPISODE_COLS),
      supabase.from('creators').select(CREATOR_COLS),
      supabase.from('categories').select(CATEGORY_COLS),
    ]);

    const sessionsByUser = new Map<string, DbRow>();
    for (const s of (sessionsRes.data as DbRow[] | null) ?? []) {
      if (typeof s.user_id === 'string') sessionsByUser.set(s.user_id, s);
    }

    const transactions: CoinTransaction[] = ((txRes.data as DbRow[] | null) ?? []).map(
      mapTransactionRow
    );
    const history: ListeningHistoryEntry[] = ((histRes.data as DbRow[] | null) ?? []).map(
      mapListeningHistoryRow
    );
    const wallets: CoinWallet[] = ((walletsRes.data as DbRow[] | null) ?? []).map((row) =>
      mapWalletRow(String(row.user_id ?? ''), row)
    );
    const users: UserProfile[] = ((profilesRes.data as DbRow[] | null) ?? []).map((row) =>
      mapProfileRow(row, sessionsByUser.get(String(row.id ?? '')) ?? null)
    );
    const stories: Story[] = ((storiesRes.data as DbRow[] | null) ?? []).map(mapStoryRow);
    const episodes: Episode[] = ((episodesRes.data as DbRow[] | null) ?? []).map(mapEpisodeRow);
    const creators: Creator[] = ((creatorsRes.data as DbRow[] | null) ?? []).map(mapCreatorRow);
    const categories: Category[] = ((categoriesRes.data as DbRow[] | null) ?? []).map(
      mapCategoryRow
    );

    const report = computeAdminAnalyticsReport({
      source: 'server',
      transactions,
      history,
      wallets,
      users,
      stories,
      episodes,
      creators,
      categories,
      preset,
      granularity,
      customStartMs: startMs,
      customEndMs: endMs,
      nowMs,
      pagination: {
        transactionsScanned: transactions.length,
        historyScanned: history.length,
        truncated: transactions.length >= MAX_SCAN_ROWS || history.length >= MAX_SCAN_ROWS,
      },
    });

    res.status(200).json({ ok: true, report, engine: 'fallback_scan' });
  } catch (err) {
    if (sendAuthErrorResponse(res, err)) return;
    console.error('[api/admin/analytics] Unexpected error:', err);
    res.status(500).json({
      code: 'internal_error',
      error: 'Unable to compute analytics right now.',
    });
  }
}
