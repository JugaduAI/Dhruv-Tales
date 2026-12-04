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

    // Per-user deep-dive query mode
    if (userIdParam) {
      if (!isValidUuid(userIdParam)) {
        res.status(400).json({ code: 'invalid_user', error: 'Provide a valid userId.' });
        return;
      }

      const [profileRes, sessionRes, walletRes, storiesRes, episodesRes, txRes, histRes, sessLogsRes] =
        await Promise.all([
          supabase.from('profiles').select('*').eq('id', userIdParam).maybeSingle(),
          supabase.from('sessions').select('*').eq('user_id', userIdParam).maybeSingle(),
          supabase.from('wallets').select('*').eq('user_id', userIdParam).maybeSingle(),
          supabase.from('stories').select('*'),
          supabase.from('episodes').select('*'),
          supabase
            .from('transactions')
            .select('*')
            .eq('user_id', userIdParam)
            .order('created_at', { ascending: false })
            .limit(3000),
          supabase
            .from('listening_history')
            .select('*')
            .eq('user_id', userIdParam)
            .order('updated_at', { ascending: false })
            .limit(3000),
          supabase
            .from('session_logs')
            .select('*')
            .eq('user_id', userIdParam)
            .order('created_at', { ascending: false })
            .limit(500),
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
      const stories = ((storiesRes.data as DbRow[] | null) ?? []).map(mapStoryRow);
      const episodes = ((episodesRes.data as DbRow[] | null) ?? []).map(mapEpisodeRow);
      const transactions = ((txRes.data as DbRow[] | null) ?? []).map(mapTransactionRow);
      const history = ((histRes.data as DbRow[] | null) ?? []).map(mapListeningHistoryRow);
      const sessions: SessionLogEntry[] = ((sessLogsRes.data as DbRow[] | null) ?? []).map(
        mapSessionLogRow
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

    // Platform-wide aggregated analytics
    let txQuery = supabase
      .from('transactions')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(MAX_SCAN_ROWS);
    let histQuery = supabase
      .from('listening_history')
      .select('*')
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
      supabase.from('wallets').select('*'),
      supabase.from('profiles').select('*'),
      supabase.from('sessions').select('*'),
      supabase.from('stories').select('*'),
      supabase.from('episodes').select('*'),
      supabase.from('creators').select('*'),
      supabase.from('categories').select('*'),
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

    res.status(200).json({ ok: true, report });
  } catch (err) {
    if (sendAuthErrorResponse(res, err)) return;
    console.error('[api/admin/analytics] Unexpected error:', err);
    res.status(500).json({
      code: 'internal_error',
      error: 'Unable to compute analytics right now.',
    });
  }
}
