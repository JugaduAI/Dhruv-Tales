import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isMissingAnalyticsRpcError,
  mapRpcAnalyticsSummaryToReport,
} from '../../../api/_lib/analyticsEngine.ts';
import {
  computePaginationRange,
  sanitizePostgrestSearchTerm,
} from './catalogService.ts';

test('computePaginationRange deterministically pages beyond 1,000 records', () => {
  const page1 = computePaginationRange(1, 25, 100);
  assert.deepEqual(page1, { page: 1, pageSize: 25, from: 0, to: 24 });

  // Distant page (e.g., episode 85 at pageSize 25 -> page 4 covers 76..100)
  const page4 = computePaginationRange(4, 25, 100);
  assert.deepEqual(page4, { page: 4, pageSize: 25, from: 75, to: 99 });

  // Record #1,250 at pageSize 25 -> page 50
  const page50 = computePaginationRange(50, 25, 100);
  assert.deepEqual(page50, { page: 50, pageSize: 25, from: 1225, to: 1249 });

  // Clamps invalid inputs cleanly
  const clamped = computePaginationRange(-5, 999, 50);
  assert.deepEqual(clamped, { page: 1, pageSize: 50, from: 0, to: 49 });
});

test('sanitizePostgrestSearchTerm strips filter-breaking operators', () => {
  assert.equal(sanitizePostgrestSearchTerm('mahabharat,title.eq.x()%_'), 'mahabharat title.eq.x');
  assert.equal(sanitizePostgrestSearchTerm('   krishna   '), 'krishna');
  assert.equal(sanitizePostgrestSearchTerm(undefined), '');
});

test('mapRpcAnalyticsSummaryToReport preserves exact KPIs above 10,000 records and separates coin types', () => {
  const report = mapRpcAnalyticsSummaryToReport({
    payload: {
      counts: {
        transactionsScanned: 18500,
        historyScanned: 42300,
        truncated: false,
      },
      kpis: {
        totalPurchasedCoins: 150000,
        totalSpentCoins: 92400,
        totalBonusCoins: 12500,
        totalRefundCoins: 800,
        totalAdminAdjustCoins: 300,
        balanceOutstandingCoins: 71200,
        totalUnlocks: 4620,
        totalTrackedPlays: 42300,
        overallConversionPct: 10.9,
        activeSpenders: 1340,
        totalUsers: 8400,
        bannedUsers: 19,
      },
      timeSeries: [
        {
          bucketKey: '2026-12-01',
          label: '12/01',
          purchasedCoins: 5000,
          spentCoins: 3000,
          bonusCoins: 400,
          refundCoins: 0,
          adminAdjustCoins: 0,
          unlockCount: 150,
          playCount: 1400,
        },
      ],
      spendByStory: [
        {
          id: 'st-1',
          label: 'Rahasya',
          secondaryLabel: 'Studio A',
          coinsSpent: 50000,
          unlockCount: 2500,
          uniqueSpenders: 800,
          sharePct: 54.1,
        },
      ],
      spendByEpisode: [],
      spendByGenre: [],
      spendByCreator: [],
      spendByLanguage: [],
      topSpenders: [],
      conversionByStory: [],
    },
    preset: 'all',
    granularity: 'daily',
    startMs: null,
    endMs: null,
    nowMs: 1_700_000_000_000,
  });

  assert.equal(report.source, 'server');
  assert.equal(report.pagination.transactionsScanned, 18500);
  assert.equal(report.pagination.historyScanned, 42300);
  assert.equal(report.pagination.truncated, false);
  assert.equal(report.kpis.totalPurchasedCoins, 150000);
  assert.equal(report.kpis.totalBonusCoins, 12500);
  assert.equal(report.kpis.totalSpentCoins, 92400);
  assert.equal(report.kpis.totalRefundCoins, 800);
  assert.equal(report.topStoriesByCoins.length, 1);
});

test('isMissingAnalyticsRpcError detects PostgREST missing-function errors accurately', () => {
  assert.equal(isMissingAnalyticsRpcError({ code: 'PGRST202' }), true);
  assert.equal(isMissingAnalyticsRpcError({ code: '42883' }), true);
  assert.equal(
    isMissingAnalyticsRpcError({ message: 'Could not find the function public.get_admin_analytics_summary' }),
    true
  );
  assert.equal(isMissingAnalyticsRpcError({ code: '42501', message: 'forbidden' }), false);
});
