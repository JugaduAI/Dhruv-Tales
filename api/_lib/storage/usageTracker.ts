/**
 * Pure usage calculation, 70% / 85% / 95% warning threshold evaluation,
 * and configurable hard-limit enforcement for Backblaze B2 & Gcore CDN free tiers.
 *
 * Strictly distinguishes MEASURED data from ESTIMATED values and never fabricates numbers.
 */

import type { FreePlanLimits } from './storageConfig.js';

export type UsageAlertLevel = 'ok' | 'warning_70' | 'warning_85' | 'critical_95';

export interface UsageMetricSnapshot {
  key:
    | 'storage'
    | 'daily_origin_bandwidth'
    | 'monthly_cdn_bandwidth'
    | 'daily_class_b'
    | 'daily_class_c'
    | 'monthly_cdn_requests';
  label: string;
  used: number;
  limit: number;
  remaining: number;
  percentUsed: number;
  level: UsageAlertLevel;
  source: 'measured' | 'estimated' | 'unavailable';
  unit: 'bytes' | 'count';
}

export interface StorageUsageSummary {
  metrics: UsageMetricSnapshot[];
  warnings: Array<{
    key: UsageMetricSnapshot['key'];
    label: string;
    level: Exclude<UsageAlertLevel, 'ok'>;
    percentUsed: number;
    message: string;
  }>;
  cacheHitRatioPercent: number | null;
  originTrafficBytes: number;
  cdnTrafficBytes: number;
  estimatedRemainingDaysAtCurrentRate: number | null;
  hardLimitBlocked: {
    uploadsBlocked: boolean;
    originEgressBlocked: boolean;
    reasons: string[];
  };
}

export interface MeasuredUsageTotals {
  storageUsedBytes: number;
  dailyOriginBandwidthBytes: number;
  dailyClassBOps: number;
  dailyClassCOps: number;
  monthlyCdnBandwidthBytes: number;
  monthlyCdnRequests: number;
  monthlyCacheHits: number;
  monthlyCacheMisses: number;
  /** False when Supabase usage tables are not yet migrated (reports unavailable cleanly). */
  hasDatabaseTelemetry: boolean;
  /** Optional true count/bytes fetched directly from object storage listing. */
  storageMeasuredFromBucket?: boolean;
}

export function evaluateAlertLevel(percentUsed: number): UsageAlertLevel {
  if (!Number.isFinite(percentUsed) || percentUsed < 70) return 'ok';
  if (percentUsed >= 95) return 'critical_95';
  if (percentUsed >= 85) return 'warning_85';
  return 'warning_70';
}

function buildMetric(input: {
  key: UsageMetricSnapshot['key'];
  label: string;
  used: number;
  limit: number;
  source: UsageMetricSnapshot['source'];
  unit: 'bytes' | 'count';
}): UsageMetricSnapshot {
  const safeLimit = Math.max(1, input.limit);
  const safeUsed = Math.max(0, input.used);
  const remaining = Math.max(0, safeLimit - safeUsed);
  const percentUsed = Math.min(100, Math.round((safeUsed / safeLimit) * 1000) / 10);
  return {
    key: input.key,
    label: input.label,
    used: safeUsed,
    limit: safeLimit,
    remaining,
    percentUsed,
    level: evaluateAlertLevel(percentUsed),
    source: input.source,
    unit: input.unit,
  };
}

export function evaluateStorageUsage(
  totals: MeasuredUsageTotals,
  limits: FreePlanLimits
): StorageUsageSummary {
  const baseSource: UsageMetricSnapshot['source'] = totals.hasDatabaseTelemetry
    ? 'measured'
    : 'unavailable';
  const storageSource: UsageMetricSnapshot['source'] = totals.storageMeasuredFromBucket
    ? 'measured'
    : baseSource;

  const metrics: UsageMetricSnapshot[] = [
    buildMetric({
      key: 'storage',
      label: 'Total Storage Used',
      used: totals.storageUsedBytes,
      limit: limits.storageLimitBytes,
      source: storageSource,
      unit: 'bytes',
    }),
    buildMetric({
      key: 'daily_origin_bandwidth',
      label: 'Daily Origin Bandwidth (B2)',
      used: totals.dailyOriginBandwidthBytes,
      limit: limits.dailyOriginBandwidthLimitBytes,
      source: baseSource,
      unit: 'bytes',
    }),
    buildMetric({
      key: 'monthly_cdn_bandwidth',
      label: 'Monthly CDN Bandwidth (Gcore)',
      used: totals.monthlyCdnBandwidthBytes,
      limit: limits.monthlyCdnBandwidthLimitBytes,
      source: totals.hasDatabaseTelemetry ? 'estimated' : 'unavailable',
      unit: 'bytes',
    }),
    buildMetric({
      key: 'daily_class_b',
      label: 'Daily Class B Transactions',
      used: totals.dailyClassBOps,
      limit: limits.dailyClassBLimit,
      source: baseSource,
      unit: 'count',
    }),
    buildMetric({
      key: 'daily_class_c',
      label: 'Daily Class C Transactions',
      used: totals.dailyClassCOps,
      limit: limits.dailyClassCLimit,
      source: baseSource,
      unit: 'count',
    }),
    buildMetric({
      key: 'monthly_cdn_requests',
      label: 'Monthly CDN Requests (Gcore)',
      used: totals.monthlyCdnRequests,
      limit: limits.monthlyCdnRequestsLimit,
      source: totals.hasDatabaseTelemetry ? 'estimated' : 'unavailable',
      unit: 'count',
    }),
  ];

  const warnings: StorageUsageSummary['warnings'] = [];
  for (const m of metrics) {
    if (m.level === 'ok' || m.source === 'unavailable') continue;
    const labelPct = m.level === 'critical_95' ? '95%' : m.level === 'warning_85' ? '85%' : '70%';
    warnings.push({
      key: m.key,
      label: m.label,
      level: m.level,
      percentUsed: m.percentUsed,
      message: `${m.label} has reached ${m.percentUsed}% (crossed ${labelPct} threshold).`,
    });
  }

  const totalCacheChecks = totals.monthlyCacheHits + totals.monthlyCacheMisses;
  const cacheHitRatioPercent =
    totalCacheChecks > 0
      ? Math.round((totals.monthlyCacheHits / totalCacheChecks) * 1000) / 10
      : null;

  // Estimate remaining capacity in days strictly from measured daily origin bandwidth if > 0
  const estimatedRemainingDaysAtCurrentRate =
    totals.dailyOriginBandwidthBytes > 0 && limits.monthlyCdnBandwidthLimitBytes > totals.monthlyCdnBandwidthBytes
      ? Math.floor(
          (limits.monthlyCdnBandwidthLimitBytes - totals.monthlyCdnBandwidthBytes) /
            Math.max(1, totals.dailyOriginBandwidthBytes)
        )
      : null;

  const blockReasons: string[] = [];
  let uploadsBlocked = false;
  let originEgressBlocked = false;

  if (limits.enforceHardLimits && totals.hasDatabaseTelemetry) {
    const storageMetric = metrics.find((m) => m.key === 'storage')!;
    const classCMetric = metrics.find((m) => m.key === 'daily_class_c')!;
    const originBwMetric = metrics.find((m) => m.key === 'daily_origin_bandwidth')!;
    const classBMetric = metrics.find((m) => m.key === 'daily_class_b')!;

    if (storageMetric.percentUsed >= limits.hardStopPercent) {
      uploadsBlocked = true;
      blockReasons.push(
        `Storage limit protection active (${storageMetric.percentUsed}% >= ${limits.hardStopPercent}%).`
      );
    }
    if (classCMetric.percentUsed >= limits.hardStopPercent) {
      uploadsBlocked = true;
      blockReasons.push(
        `Daily Class C API protection active (${classCMetric.percentUsed}% >= ${limits.hardStopPercent}%).`
      );
    }
    if (originBwMetric.percentUsed >= limits.hardStopPercent) {
      originEgressBlocked = true;
      blockReasons.push(
        `Daily origin bandwidth protection active (${originBwMetric.percentUsed}% >= ${limits.hardStopPercent}%).`
      );
    }
    if (classBMetric.percentUsed >= limits.hardStopPercent) {
      originEgressBlocked = true;
      blockReasons.push(
        `Daily Class B API protection active (${classBMetric.percentUsed}% >= ${limits.hardStopPercent}%).`
      );
    }
  }

  return {
    metrics,
    warnings,
    cacheHitRatioPercent,
    originTrafficBytes: totals.dailyOriginBandwidthBytes,
    cdnTrafficBytes: totals.monthlyCdnBandwidthBytes,
    estimatedRemainingDaysAtCurrentRate,
    hardLimitBlocked: {
      uploadsBlocked,
      originEgressBlocked,
      reasons: blockReasons,
    },
  };
}
