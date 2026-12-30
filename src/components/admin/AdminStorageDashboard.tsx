import React, { useCallback, useEffect, useState } from 'react';
import {
  Database,
  HardDrive,
  History,
  Loader2,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldCheck,
  ShieldAlert,
  Trash2,
  Users,
  AlertTriangle,
  ArrowRightLeft,
  CheckCircle2,
  BookOpen,
} from 'lucide-react';
import {
  getAdminStorageUsage,
  runAdminStorageMigration,
  updateAdminStorageLimits,
  type AdminStorageLimits,
  type AdminStorageUsageResponse,
  type MigrationDestinationInput,
  type StorageUsageMetric,
} from '../../services/media/storageUploadClient';
import {
  fetchAdminMediaAnalytics,
  fetchArchivedPreviewUrl,
  formatStorageBytes,
  manuallyReconcileMediaObject,
  reconcileMediaAssociations,
  retryMediaDeletionOperation,
  type AdminMediaAnalyticsResponse,
  type StorageInconsistencyItem,
} from '../../services/media/mediaManagerClient';
import { fetchEpisodesPage } from '../../services/supabase/catalogService';
import type { Episode } from '../../types';
import { CreatorMediaManager } from '../studio/CreatorMediaManager';
import { MediaMetadataHealthPanel } from './MediaMetadataHealthPanel';
import { useLanguage } from '../../hooks/useLanguage';

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let val = bytes;
  let i = 0;
  while (val >= 1024 && i < units.length - 1) {
    val /= 1024;
    i += 1;
  }
  return `${val >= 100 || i === 0 ? val.toFixed(0) : val.toFixed(2)} ${units[i]}`;
}

function formatMetricValue(metric: StorageUsageMetric, val: number): string {
  if (metric.source === 'unavailable') return '—';
  if (metric.unit === 'bytes') return formatBytes(val);
  return Math.round(val).toLocaleString();
}

function sourceBadge(source: StorageUsageMetric['source'], lang: string) {
  if (source === 'measured') {
    return (
      <span className="text-[10px] font-medium px-2 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-400/35 text-emerald-300">
        {lang === 'hi' ? 'मापा गया' : 'Measured'}
      </span>
    );
  }
  if (source === 'estimated') {
    return (
      <span className="text-[10px] font-medium px-2 py-0.5 rounded-full bg-amber-500/15 border border-amber-400/35 text-amber-300">
        {lang === 'hi' ? 'अनुमानित' : 'Estimated'}
      </span>
    );
  }
  return (
    <span className="text-[10px] font-medium px-2 py-0.5 rounded-full bg-white/[0.06] border border-white/15 text-[#A39E93]">
      {lang === 'hi' ? 'अनुपलब्ध' : 'Unavailable'}
    </span>
  );
}

function barColor(level: StorageUsageMetric['level']): string {
  if (level === 'critical_95') return 'bg-rose-500';
  if (level === 'warning_85') return 'bg-orange-400';
  if (level === 'warning_70') return 'bg-amber-400';
  return 'bg-[#E5A93C]';
}

export const AdminStorageDashboard: React.FC = () => {
  const { lang } = useLanguage();
  const [data, setData] = useState<AdminStorageUsageResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // Editable free-plan hard limits
  const [limitDraft, setLimitDraft] = useState<AdminStorageLimits | null>(null);
  const [savingLimits, setSavingLimits] = useState(false);

  // Non-destructive cross-provider migration state (credentials kept in memory only, never persisted)
  const [dest, setDest] = useState<MigrationDestinationInput>({
    provider: 'r2',
    endpoint: '',
    region: 'auto',
    bucket: '',
    accessKey: '',
    secretKey: '',
    forcePathStyle: true,
  });
  const [migratePrefix, setMigratePrefix] = useState('');
  const [resumeKeys, setResumeKeys] = useState<string[]>([]);
  const [migrating, setMigrating] = useState(false);
  const [migrationResult, setMigrationResult] = useState<Record<string, unknown> | null>(null);

  // Phase 3.3 Admin Media Analytics & Recovery
  const [mediaAnalytics, setMediaAnalytics] = useState<AdminMediaAnalyticsResponse | null>(null);
  const [analyticsError, setAnalyticsError] = useState<string | null>(null);
  const [retryingOpId, setRetryingOpId] = useState<string | null>(null);
  const [adminOwnerFilter, setAdminOwnerFilter] = useState<string>('');
  const [managerRefreshKey, setManagerRefreshKey] = useState(0);

  const [reconciling, setReconciling] = useState(false);

  // Phase 3.5 Manual Reconciliation Modal state (Admin-only, never auto-activates archived media)
  const [manualRecTarget, setManualRecTarget] = useState<StorageInconsistencyItem | null>(null);
  const [manualRecEpisodes, setManualRecEpisodes] = useState<Episode[]>([]);
  const [manualRecLoadingEps, setManualRecLoadingEps] = useState(false);
  const [manualRecEpisodeId, setManualRecEpisodeId] = useState('');
  const [manualRecSlot, setManualRecSlot] = useState<'audio' | 'video'>('audio');
  const [manualRecPreviewUrl, setManualRecPreviewUrl] = useState<string | null>(null);
  const [manualRecPreviewErr, setManualRecPreviewErr] = useState<string | null>(null);
  const [manualRecSubmitting, setManualRecSubmitting] = useState(false);
  const [manualRecError, setManualRecError] = useState<string | null>(null);

  const openManualReconcile = async (item: StorageInconsistencyItem) => {
    if (!item.storageObjectId) return;
    setManualRecTarget(item);
    setManualRecEpisodes([]);
    setManualRecEpisodeId('');
    setManualRecSlot(item.objectPath?.toLowerCase().includes('/video/') ? 'video' : 'audio');
    setManualRecPreviewUrl(null);
    setManualRecPreviewErr(null);
    setManualRecError(null);
    setManualRecLoadingEps(true);
    try {
      const [epPage, previewRes] = await Promise.all([
        fetchEpisodesPage({
          storyId: item.storyId,
          page: 1,
          pageSize: 100,
          includeDeleted: false,
          forceRefresh: true,
        }),
        fetchArchivedPreviewUrl(item.storageObjectId).catch((err) => ({
          ok: false as const,
          error: err instanceof Error ? err.message : 'Preview unavailable.',
        })),
      ]);
      setManualRecEpisodes(epPage.episodes);
      if (epPage.episodes.length > 0) {
        setManualRecEpisodeId(epPage.episodes[0].id);
      }
      if ('url' in previewRes && previewRes.url) {
        setManualRecPreviewUrl(previewRes.url);
      } else if ('error' in previewRes) {
        setManualRecPreviewErr(previewRes.error);
      }
    } catch (err) {
      setManualRecError(err instanceof Error ? err.message : 'Unable to load story episodes.');
    } finally {
      setManualRecLoadingEps(false);
    }
  };

  const handleConfirmManualReconcile = async () => {
    if (!manualRecTarget?.storageObjectId || !manualRecEpisodeId) return;
    setManualRecSubmitting(true);
    setManualRecError(null);
    setNotice(null);
    try {
      await manuallyReconcileMediaObject({
        storageObjectId: manualRecTarget.storageObjectId,
        episodeId: manualRecEpisodeId,
        slot: manualRecSlot,
      });
      setNotice({
        type: 'success',
        text: 'Media record manually linked to the selected episode. Archived media was NOT auto-activated — review and click Restore if you want to make it active.',
      });
      setManualRecTarget(null);
      setManagerRefreshKey((k) => k + 1);
      await loadAnalytics();
    } catch (err) {
      setManualRecError(
        err instanceof Error ? err.message : 'Manual reconciliation failed.'
      );
    } finally {
      setManualRecSubmitting(false);
    }
  };

  const handleReconcileMedia = async () => {
    setReconciling(true);
    setNotice(null);
    try {
      const res = await reconcileMediaAssociations();
      const linked = Number(res.result.linkedByExactMatch ?? 0) || 0;
      const flagged = Number(res.result.flaggedAmbiguousOrMissing ?? 0) || 0;
      const owners = Number(res.result.ownersAligned ?? 0) || 0;
      setNotice({
        type: 'success',
        text: `Media reconciliation complete: ${owners} owner(s) aligned, ${linked} file(s) linked by exact path, ${flagged} flagged for manual review.`,
      });
      setManagerRefreshKey((k) => k + 1);
      await loadAnalytics();
    } catch (err) {
      setNotice({
        type: 'error',
        text: err instanceof Error ? err.message : 'Unable to reconcile media associations.',
      });
    } finally {
      setReconciling(false);
    }
  };

  const handleManageSupersededInManager = () => {
    const el = document.querySelector('[data-testid="admin-media-manager"]');
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    setNotice({
      type: 'success',
      text: 'Managed media files must be reviewed and deleted through the Platform Media & Version Manager below so safety checks and audit logs run.',
    });
  };

  const loadAnalytics = useCallback(async () => {
    setAnalyticsError(null);
    try {
      const res = await fetchAdminMediaAnalytics();
      setMediaAnalytics(res);
    } catch (err) {
      setAnalyticsError(
        err instanceof Error ? err.message : 'Unable to load detailed media analytics.'
      );
    }
  }, []);

  const loadUsage = useCallback(async () => {
    setLoading(true);
    setError(null);
    // Load provider telemetry and media analytics independently so a failure in one
    // never blocks or hides the Media Manager, analytics, or metadata health tools.
    const usagePromise = getAdminStorageUsage()
      .then((res) => {
        setData(res);
        setLimitDraft(res.limits);
      })
      .catch((err) => {
        setError(err instanceof Error ? err.message : 'Unable to load storage & bandwidth metrics.');
      })
      .finally(() => {
        setLoading(false);
      });

    await Promise.allSettled([usagePromise, loadAnalytics()]);
  }, [loadAnalytics]);

  const handleRetryDeletion = async (operationId: string) => {
    setRetryingOpId(operationId);
    setNotice(null);
    try {
      const res = await retryMediaDeletionOperation(operationId);
      setNotice({
        type: 'success',
        text: res.recovered
          ? `Deletion recovered and finalized (${res.status}).`
          : `Deletion operation retried (${res.status}).`,
      });
      await loadUsage();
      setManagerRefreshKey((k) => k + 1);
    } catch (err) {
      setNotice({
        type: 'error',
        text: err instanceof Error ? err.message : 'Unable to retry deletion operation.',
      });
    } finally {
      setRetryingOpId(null);
    }
  };

  useEffect(() => {
    void loadUsage();
  }, [loadUsage]);

  const handleSaveLimits = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!limitDraft) return;
    setSavingLimits(true);
    setNotice(null);
    try {
      const updated = await updateAdminStorageLimits(limitDraft);
      setLimitDraft(updated);
      setData((prev) => (prev ? { ...prev, limits: updated } : prev));
      setNotice({
        type: 'success',
        text:
          lang === 'hi'
            ? 'स्टोरेज व बैंडविड्थ सीमाएँ सफलतापूर्वक सेव की गईं।'
            : 'Free-plan storage & bandwidth limits saved.',
      });
    } catch (err) {
      setNotice({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to save limits.',
      });
    } finally {
      setSavingLimits(false);
    }
  };

  const handleRunMigration = async (dryRun: boolean) => {
    if (!dest.endpoint.trim() || !dest.bucket.trim() || !dest.accessKey.trim() || !dest.secretKey.trim()) {
      setNotice({
        type: 'error',
        text:
          lang === 'hi'
            ? 'माइग्रेशन के लिए गंतव्य एंडपॉइंट, बकेट, एक्सेस की और सीक्रेट की भरें।'
            : 'Enter destination endpoint, bucket, access key, and secret key to run migration.',
      });
      return;
    }
    setMigrating(true);
    setNotice(null);
    try {
      const result = await runAdminStorageMigration({
        dryRun,
        prefix: migratePrefix.trim() || undefined,
        alreadyMigratedKeys: resumeKeys.length > 0 ? resumeKeys : undefined,
        maxObjects: 50,
        destination: dest,
      });
      setMigrationResult(result);
      const keys = Array.isArray(result.migratedKeys)
        ? result.migratedKeys.filter((k): k is string => typeof k === 'string')
        : [];
      if (!dryRun && keys.length > 0) {
        setResumeKeys((prev) => Array.from(new Set([...prev, ...keys])));
      }
      setNotice({
        type: 'success',
        text: dryRun
          ? 'Dry-run completed. No files were copied or deleted.'
          : 'Migration batch completed with integrity checks. Source files remain untouched.',
      });
      void loadUsage();
    } catch (err) {
      setNotice({
        type: 'error',
        text: err instanceof Error ? err.message : 'Migration failed.',
      });
    } finally {
      setMigrating(false);
    }
  };

  if (loading && !data) {
    return (
      <div className="rounded-2xl bg-[#141418] border border-white/[0.08] p-10 flex items-center justify-center gap-3 text-sm text-[#A39E93]">
        <Loader2 className="w-5 h-5 animate-spin text-[#E5A93C]" aria-hidden="true" />
        <span>{lang === 'hi' ? 'मीडिया स्टोरेज डेटा लोड हो रहा है…' : 'Loading media storage usage…'}</span>
      </div>
    );
  }

  return (
    <section data-testid="admin-storage-dashboard" className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h2 className="font-display text-2xl font-semibold text-[#F5F3EE] inline-flex items-center gap-2.5">
            <HardDrive className="w-6 h-6 text-[#E5A93C]" aria-hidden="true" />
            {lang === 'hi' ? 'मीडिया स्टोरेज' : 'Media Storage'}
          </h2>
          <p className="text-xs text-[#A39E93]">
            {lang === 'hi'
              ? 'केवल वास्तविक मापा गया उपयोग और स्पष्ट अनुमान।'
              : 'Real measured storage usage and bandwidth overview.'}
          </p>
        </div>
        <button
          type="button"
          onClick={() => void loadUsage()}
          disabled={loading}
          className="min-h-[40px] px-4 rounded-xl bg-[#141418] border border-white/15 text-xs font-medium text-[#F5F3EE] hover:border-[#E5A93C]/50 inline-flex items-center gap-2"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
          {lang === 'hi' ? 'रीफ़्रेश' : 'Refresh'}
        </button>
      </div>

      {error && (
        <div
          role="alert"
          data-testid="storage-metrics-error-banner"
          className="rounded-xl bg-rose-500/10 border border-rose-500/35 px-4 py-3 text-xs text-rose-200 flex flex-wrap items-center justify-between gap-2"
        >
          <span className="inline-flex items-start gap-2 flex-1 min-w-[200px]">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
            <span>
              {data
                ? `Showing last loaded provider metrics (stale): ${error}`
                : `Provider storage metrics unavailable: ${error}. Media Manager and metadata tools remain available below.`}
            </span>
          </span>
          <button
            type="button"
            disabled={loading}
            onClick={() => void loadUsage()}
            className="min-h-[30px] px-3 rounded-lg border border-rose-400/40 text-rose-100 hover:bg-rose-500/20 disabled:opacity-50 text-[11px] font-semibold shrink-0"
          >
            Retry
          </button>
        </div>
      )}

      {data?.telemetryStatus && !data.telemetryStatus.usageOk && (
        <div
          role="status"
          className="rounded-xl bg-amber-500/10 border border-amber-500/35 px-4 py-2.5 text-xs text-amber-100 flex items-start gap-2"
        >
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
          <span>
            Live database usage telemetry is currently unavailable; numeric storage/bandwidth totals below should not be treated as authoritative zeros.
          </span>
        </div>
      )}

      {notice && (
        <div
          className={`rounded-xl border px-4 py-3 text-xs flex items-start gap-2 ${
            notice.type === 'success'
              ? 'bg-emerald-500/10 border-emerald-500/35 text-emerald-200'
              : 'bg-rose-500/10 border-rose-500/35 text-rose-200'
          }`}
        >
          {notice.type === 'success' ? (
            <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
          ) : (
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
          )}
          <span>{notice.text}</span>
        </div>
      )}

      {data && (
        <>
          {/* Hard-limit or threshold warnings (70% / 85% / 95%) */}
          {(data.usage.hardLimitBlocked.uploadsBlocked ||
            data.usage.hardLimitBlocked.originEgressBlocked ||
            data.usage.warnings.length > 0) && (
            <div className="space-y-2.5">
              {(data.usage.hardLimitBlocked.uploadsBlocked ||
                data.usage.hardLimitBlocked.originEgressBlocked) && (
                <div className="rounded-xl bg-rose-500/15 border border-rose-500/45 p-4 flex items-start gap-3">
                  <ShieldAlert className="w-5 h-5 text-rose-300 shrink-0 mt-0.5" aria-hidden="true" />
                  <div className="space-y-1 text-xs text-rose-100">
                    <p className="font-semibold">
                      {lang === 'hi' ? 'फ़्री-प्लान सुरक्षा रोक सक्रिय' : 'Free-plan hard limit active'}
                    </p>
                    <p className="text-rose-200/90">
                      {data.usage.hardLimitBlocked.reasons.join(' · ')}
                    </p>
                  </div>
                </div>
              )}

              {data.usage.warnings.map((w) => (
                <div
                  key={w.key}
                  className={`rounded-xl border px-4 py-3 text-xs flex items-start gap-2.5 ${
                    w.level === 'critical_95'
                      ? 'bg-rose-500/10 border-rose-500/40 text-rose-200'
                      : w.level === 'warning_85'
                        ? 'bg-orange-500/10 border-orange-500/40 text-orange-200'
                        : 'bg-amber-500/10 border-amber-500/40 text-amber-200'
                  }`}
                >
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
                  <span>
                    <strong>{w.label}</strong> ({w.percentUsed.toFixed(1)}%): {w.message}
                  </span>
                </div>
              ))}
            </div>
          )}

          {/* Provider & CDN Configuration Diagnostics */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="rounded-2xl bg-[#141418] border border-white/[0.08] p-5 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs text-[#A39E93]">Origin Storage</span>
                <span
                  className={`text-[10px] font-semibold px-2 py-0.5 rounded-full border ${
                    data.config.storageConfigured
                      ? 'bg-emerald-500/15 border-emerald-400/35 text-emerald-300'
                      : 'bg-amber-500/15 border-amber-400/35 text-amber-300'
                  }`}
                >
                  {data.config.storageConfigured ? 'Configured' : 'Needs Env Vars'}
                </span>
              </div>
              <p className="font-display text-lg font-semibold text-[#F5F3EE]">
                {data.config.storageConfigured ? 'Primary Cloud Storage' : 'Not Connected'}
              </p>
              <p className="text-[11px] text-[#9B968B] break-all">
                Bucket: {data.config.storageBucket || '—'} · Region: {data.config.storageRegion || '—'}
              </p>
            </div>

            <div className="rounded-2xl bg-[#141418] border border-white/[0.08] p-5 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs text-[#A39E93]">Streaming Delivery</span>
                <span
                  className={`text-[10px] font-semibold px-2 py-0.5 rounded-full border ${
                    data.config.deliveryMode === 'cdn_signed_url'
                      ? 'bg-emerald-500/15 border-emerald-400/35 text-emerald-300'
                      : data.config.deliveryMode === 'authenticated_proxy_stream'
                        ? 'bg-sky-500/15 border-sky-400/35 text-sky-300'
                        : 'bg-amber-500/15 border-amber-400/35 text-amber-300'
                  }`}
                >
                  {data.config.deliveryMode === 'cdn_signed_url'
                    ? 'Fast Edge Delivery'
                    : data.config.deliveryMode === 'authenticated_proxy_stream'
                      ? 'Secure Stream'
                      : 'Unconfigured'}
                </span>
              </div>
              <p className="font-display text-lg font-semibold text-[#F5F3EE]">
                {data.config.deliveryMode === 'cdn_signed_url'
                  ? 'Accelerated Delivery'
                  : 'Direct Secure Stream'}
              </p>
              <p className="text-[11px] text-[#7E7970]">
                Protected streaming links are active for paid episodes.
              </p>
            </div>

            <div className="rounded-2xl bg-[#141418] border border-white/[0.08] p-5 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs text-[#A39E93]">Efficiency Snapshot</span>
                <ShieldCheck className="w-4 h-4 text-[#E5A93C]" aria-hidden="true" />
              </div>
              <p className="font-display text-lg font-semibold text-[#F5F3EE] tabular-nums">
                {data.usage.cacheHitRatioPercent !== null
                  ? `${data.usage.cacheHitRatioPercent.toFixed(1)}% Cache Hit`
                  : 'Cache ratio pending'}
              </p>
              <p className="text-[11px] text-[#9B968B] tabular-nums">
                Origin: {formatBytes(data.usage.originTrafficBytes)} · Fast Edge: {formatBytes(data.usage.cdnTrafficBytes)}
              </p>
              <p className="text-[11px] text-[#7E7970] tabular-nums">
                {data.usage.estimatedRemainingDaysAtCurrentRate !== null
                  ? `Est. ${data.usage.estimatedRemainingDaysAtCurrentRate} days remaining at current rate`
                  : 'Estimated remaining capacity pending traffic data'}
              </p>
            </div>
          </div>

          {!data.hasDatabaseTelemetry && (
            <div className="rounded-xl bg-[#141418] border border-[#E5A93C]/35 px-4 py-3 text-xs text-[#E8D5A8] flex items-start gap-2.5">
              <Database className="w-4 h-4 text-[#E5A93C] shrink-0 mt-0.5" aria-hidden="true" />
              <span>
                Detailed storage tracking and daily bandwidth counters are not enabled yet. Once enabled, replaced files and quota alerts will appear here automatically.
              </span>
            </div>
          )}

          {/* Free-Plan Quota Metrics Grid */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 tabular-nums">
            {data.usage.metrics.map((m) => (
              <div
                key={m.key}
                className="rounded-2xl bg-[#141418] border border-white/[0.08] p-5 space-y-3"
              >
                <div className="flex items-start justify-between gap-2">
                  <p className="text-xs font-medium text-[#D6D2C9]">{m.label}</p>
                  {sourceBadge(m.source, lang)}
                </div>
                <div className="flex items-baseline justify-between gap-2">
                  <span className="font-display text-2xl font-semibold text-[#F5F3EE]">
                    {formatMetricValue(m, m.used)}
                  </span>
                  <span className="text-[11px] text-[#9B968B]">
                    / {m.unit === 'bytes' ? formatBytes(m.limit) : m.limit.toLocaleString()}
                  </span>
                </div>
                <div className="w-full h-1.5 rounded-full bg-white/[0.08] overflow-hidden">
                  <div
                    className={`h-full transition-[width] duration-300 ${barColor(m.level)}`}
                    style={{ width: `${Math.min(100, Math.max(0, m.percentUsed))}%` }}
                  />
                </div>
                <div className="flex items-center justify-between text-[11px] text-[#8A857B]">
                  <span>{m.percentUsed.toFixed(1)}% used</span>
                  <span>
                    {m.source === 'unavailable'
                      ? 'Awaiting telemetry'
                      : `${formatMetricValue(m, m.remaining)} remaining`}
                  </span>
                </div>
              </div>
            ))}
          </div>

          {/* Configurable Free-Plan Hard Limits */}
          {limitDraft && (
            <form
              onSubmit={handleSaveLimits}
              className="rounded-2xl bg-[#141418] border border-white/[0.08] p-5 sm:p-6 space-y-4"
            >
              <div className="flex flex-wrap items-start justify-between gap-3 border-b border-white/[0.07] pb-3">
                <div>
                  <h3 className="text-sm font-semibold text-[#F5F3EE]">
                    {lang === 'hi' ? 'फ़्री-प्लान हार्ड लिमिट्स' : 'Configurable Free-Plan Hard Limits'}
                  </h3>
                  <p className="text-[11px] text-[#9B968B]">
                    Blocks new uploads or proxy egress before exceeding your chosen threshold to avoid surprise bills.
                  </p>
                </div>
                <label className="inline-flex items-center gap-2 text-xs text-[#F5F3EE] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={limitDraft.enforceHardLimits}
                    onChange={(e) =>
                      setLimitDraft({ ...limitDraft, enforceHardLimits: e.target.checked })
                    }
                    className="w-4 h-4 accent-[#E5A93C]"
                  />
                  Enforce Hard Limits
                </label>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
                <label className="space-y-1">
                  <span className="text-[#A39E93]">Storage Limit (GB)</span>
                  <input
                    type="number"
                    min={1}
                    max={1000}
                    step={0.5}
                    value={+(limitDraft.storageLimitBytes / 1024 ** 3).toFixed(2)}
                    onChange={(e) =>
                      setLimitDraft({
                        ...limitDraft,
                        storageLimitBytes: Math.round(Math.max(1, Number(e.target.value) || 10) * 1024 ** 3),
                      })
                    }
                    className="w-full h-10 px-3 rounded-lg bg-[#0B0B0E] border border-white/15 text-[#F5F3EE]"
                  />
                </label>

                <label className="space-y-1">
                  <span className="text-[#A39E93]">Daily Origin Egress (GB)</span>
                  <input
                    type="number"
                    min={0.1}
                    max={500}
                    step={0.1}
                    value={+(limitDraft.dailyOriginBandwidthLimitBytes / 1024 ** 3).toFixed(2)}
                    onChange={(e) =>
                      setLimitDraft({
                        ...limitDraft,
                        dailyOriginBandwidthLimitBytes: Math.round(
                          Math.max(0.1, Number(e.target.value) || 1) * 1024 ** 3
                        ),
                      })
                    }
                    className="w-full h-10 px-3 rounded-lg bg-[#0B0B0E] border border-white/15 text-[#F5F3EE]"
                  />
                </label>

                <label className="space-y-1">
                  <span className="text-[#A39E93]">Daily Class B Limit</span>
                  <input
                    type="number"
                    min={100}
                    max={1000000}
                    value={limitDraft.dailyClassBLimit}
                    onChange={(e) =>
                      setLimitDraft({
                        ...limitDraft,
                        dailyClassBLimit: Math.max(100, Math.floor(Number(e.target.value) || 2500)),
                      })
                    }
                    className="w-full h-10 px-3 rounded-lg bg-[#0B0B0E] border border-white/15 text-[#F5F3EE]"
                  />
                </label>

                <label className="space-y-1">
                  <span className="text-[#A39E93]">Hard Stop Threshold (%)</span>
                  <input
                    type="number"
                    min={50}
                    max={100}
                    value={limitDraft.hardStopPercent}
                    onChange={(e) =>
                      setLimitDraft({
                        ...limitDraft,
                        hardStopPercent: Math.min(100, Math.max(50, Math.floor(Number(e.target.value) || 95))),
                      })
                    }
                    className="w-full h-10 px-3 rounded-lg bg-[#0B0B0E] border border-white/15 text-[#F5F3EE]"
                  />
                </label>
              </div>

              <button
                type="submit"
                disabled={savingLimits}
                className="min-h-[40px] px-4 rounded-xl bg-[#E5A93C] text-[#0B0B0E] hover:bg-[#F3C669] disabled:opacity-50 text-xs font-semibold inline-flex items-center gap-2"
              >
                {savingLimits ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <Save className="w-3.5 h-3.5" aria-hidden="true" />
                )}
                Save Limits
              </button>
            </form>
          )}

          {/* Non-Destructive Provider Migration Tool */}
          <div className="rounded-2xl bg-[#141418] border border-white/[0.08] p-5 sm:p-6 space-y-4">
            <div className="space-y-1 border-b border-white/[0.07] pb-3">
              <h3 className="text-sm font-semibold text-[#F5F3EE] inline-flex items-center gap-2">
                <ArrowRightLeft className="w-4 h-4 text-[#E5A93C]" aria-hidden="true" />
                Provider-Independent Migration (Dry-Run & Non-Destructive)
              </h3>
              <p className="text-[11px] text-[#9B968B]">
                Copies objects preserving exact relative paths, verifies integrity, skips previously copied keys when resuming, and NEVER deletes source files. Destination credentials stay in memory only.
              </p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 text-xs">
              <label className="space-y-1">
                <span className="text-[#A39E93]">Destination Provider</span>
                <select
                  value={dest.provider}
                  onChange={(e) =>
                    setDest({
                      ...dest,
                      provider: e.target.value as MigrationDestinationInput['provider'],
                    })
                  }
                  className="w-full h-10 px-3 rounded-lg bg-[#0B0B0E] border border-white/15 text-[#F5F3EE]"
                >
                  <option value="r2">Provider A (Edge Storage)</option>
                  <option value="s3">Provider B (Standard Cloud)</option>
                  <option value="backblaze">Provider C (Archive Cloud)</option>
                  <option value="minio">Custom Compatible Host</option>
                </select>
              </label>

              <label className="space-y-1">
                <span className="text-[#A39E93]">Destination Endpoint</span>
                <input
                  type="url"
                  value={dest.endpoint}
                  onChange={(e) => setDest({ ...dest, endpoint: e.target.value })}
                  placeholder="https://<account>.r2.cloudflarestorage.com"
                  className="w-full h-10 px-3 rounded-lg bg-[#0B0B0E] border border-white/15 text-[#F5F3EE]"
                />
              </label>

              <label className="space-y-1">
                <span className="text-[#A39E93]">Destination Region</span>
                <input
                  type="text"
                  value={dest.region}
                  onChange={(e) => setDest({ ...dest, region: e.target.value })}
                  placeholder="auto or us-east-1"
                  className="w-full h-10 px-3 rounded-lg bg-[#0B0B0E] border border-white/15 text-[#F5F3EE]"
                />
              </label>

              <label className="space-y-1">
                <span className="text-[#A39E93]">Destination Bucket</span>
                <input
                  type="text"
                  value={dest.bucket}
                  onChange={(e) => setDest({ ...dest, bucket: e.target.value })}
                  placeholder="dhruv-tales-media"
                  className="w-full h-10 px-3 rounded-lg bg-[#0B0B0E] border border-white/15 text-[#F5F3EE]"
                />
              </label>

              <label className="space-y-1">
                <span className="text-[#A39E93]">Access Key ID</span>
                <input
                  type="text"
                  autoComplete="off"
                  value={dest.accessKey}
                  onChange={(e) => setDest({ ...dest, accessKey: e.target.value })}
                  className="w-full h-10 px-3 rounded-lg bg-[#0B0B0E] border border-white/15 text-[#F5F3EE]"
                />
              </label>

              <label className="space-y-1">
                <span className="text-[#A39E93]">Secret Access Key</span>
                <input
                  type="password"
                  autoComplete="off"
                  value={dest.secretKey}
                  onChange={(e) => setDest({ ...dest, secretKey: e.target.value })}
                  className="w-full h-10 px-3 rounded-lg bg-[#0B0B0E] border border-white/15 text-[#F5F3EE]"
                />
              </label>
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <input
                type="text"
                value={migratePrefix}
                onChange={(e) => setMigratePrefix(e.target.value)}
                placeholder="Optional prefix (e.g. audio/)"
                className="h-10 px-3 rounded-lg bg-[#0B0B0E] border border-white/15 text-xs text-[#F5F3EE] w-56"
              />
              <button
                type="button"
                disabled={migrating}
                onClick={() => void handleRunMigration(true)}
                className="min-h-[40px] px-4 rounded-xl bg-[#1C1C24] border border-[#E5A93C]/45 text-[#F3C669] hover:bg-[#E5A93C]/15 disabled:opacity-50 text-xs font-semibold inline-flex items-center gap-2"
              >
                {migrating ? <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" /> : null}
                Run Dry Run
              </button>
              <button
                type="button"
                disabled={migrating}
                onClick={() => void handleRunMigration(false)}
                className="min-h-[40px] px-4 rounded-xl bg-[#E5A93C] text-[#0B0B0E] hover:bg-[#F3C669] disabled:opacity-50 text-xs font-semibold inline-flex items-center gap-2"
              >
                {migrating ? <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" /> : null}
                Copy & Verify Batch (Keep Source)
              </button>
              {resumeKeys.length > 0 && (
                <button
                  type="button"
                  onClick={() => setResumeKeys([])}
                  className="text-[11px] text-[#A39E93] hover:text-[#F5F3EE] underline"
                >
                  Clear resume checkpoint ({resumeKeys.length} keys)
                </button>
              )}
            </div>

            {migrationResult && (
              <div className="rounded-xl bg-[#0B0B0E] border border-white/[0.08] p-4 text-[11px] text-[#D6D2C9] space-y-1 tabular-nums">
                <p>
                  Scanned: <strong>{String(migrationResult.totalScanned ?? 0)}</strong> · Copied:{' '}
                  <strong>{String(migrationResult.copiedCount ?? 0)}</strong> · Verified:{' '}
                  <strong>{String(migrationResult.verifiedCount ?? 0)}</strong> · Skipped:{' '}
                  <strong>{String(migrationResult.skippedCount ?? 0)}</strong> · Failed:{' '}
                  <strong>{String(migrationResult.failedCount ?? 0)}</strong>
                </p>
                <p className="text-[#9B968B]">
                  Ready to switch env vars:{' '}
                  <strong className={migrationResult.readyToSwitchConfig ? 'text-emerald-300' : 'text-amber-300'}>
                    {migrationResult.readyToSwitchConfig ? 'Yes (verified)' : 'No (dry-run or pending/failed objects)'}
                  </strong>{' '}
                  · Rollback: revert <code>STORAGE_*</code> env vars anytime since source objects are never deleted.
                </p>
              </div>
            )}
          </div>

          {/* Superseded / Old Versions (Legacy Path Fallback — prefer Media Manager below) */}
          {(data.supersededObjects?.length ?? 0) > 0 && !mediaAnalytics && (
            <div className="rounded-2xl bg-[#141418] border border-amber-400/25 p-5 space-y-3">
              <div className="flex flex-wrap items-start justify-between gap-2 border-b border-white/[0.07] pb-3">
                <div className="space-y-0.5">
                  <h3 className="text-sm font-semibold text-amber-200 inline-flex items-center gap-2">
                    <AlertTriangle className="w-4 h-4 text-amber-400" aria-hidden="true" />
                    {lang === 'hi'
                      ? 'पुराने संस्करण (मैन्युअल क्लीनअप)'
                      : 'Old Replaced Versions (Manual Cleanup)'}
                  </h3>
                  <p className="text-[11px] text-[#A39E93]">
                    {lang === 'hi'
                      ? 'जब क्रिएटर कोई एपिसोड बदलता है तो पुराना v1/v2 सुरक्षित रहता है। 10 GB फ़्री लिमिट बचाने के लिए केवल ज़रूरत होने पर मैन्युअल हटाएँ।'
                      : 'Replaced v1/v2 files stay safely stored (never auto-deleted). Delete manually only when freeing space within your 10 GB tier.'}
                  </p>
                </div>
                <span className="text-[11px] font-mono-tabular text-amber-300">
                  {data.supersededObjects?.length ?? 0} file(s)
                </span>
              </div>

              <div className="space-y-2 max-h-64 overflow-y-auto pr-1">
                {(data.supersededObjects ?? []).map((obj) => (
                  <div
                    key={obj.objectPath}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[#0B0B0E] border border-white/[0.06] px-3.5 py-2.5 text-xs"
                  >
                    <div className="min-w-0 space-y-0.5">
                      <p className="font-mono text-[11px] text-[#E8E4DB] break-all">
                        {obj.objectPath}
                      </p>
                      <p className="text-[10px] text-[#8A857B] tabular-nums">
                        v{obj.version} · {formatBytes(obj.sizeBytes)} · {obj.category}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={handleManageSupersededInManager}
                      className="min-h-[32px] px-2.5 rounded-lg border border-amber-400/35 text-amber-200 hover:bg-amber-500/15 text-[11px] font-medium inline-flex items-center gap-1 shrink-0"
                    >
                      Manage in Media Manager
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Close provider-metrics block so analytics, metadata health & Media Manager always render */}
        </>
      )}

      {/* Phase 3.7 Explicit Manual Media Metadata Health Tool */}
      <MediaMetadataHealthPanel
        onRepaired={() => {
          setManagerRefreshKey((k) => k + 1);
          void loadAnalytics();
        }}
      />

      {/* Phase 3.3 Platform Media Usage Breakdown, Creator/Story Tables, Recovery & Audit */}
      {analyticsError && (
        <div className="rounded-xl bg-amber-500/10 border border-amber-500/35 px-4 py-3 text-xs text-amber-200 flex flex-wrap items-center justify-between gap-2">
          <span className="inline-flex items-start gap-2 flex-1 min-w-[200px]">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
            <span>
              {mediaAnalytics
                ? `Showing last loaded media analytics (stale): ${analyticsError}`
                : `Detailed media analytics unavailable: ${analyticsError}`}
            </span>
          </span>
          <button
            type="button"
            onClick={() => void loadAnalytics()}
            className="min-h-[30px] px-3 rounded-lg border border-amber-400/40 text-amber-100 hover:bg-amber-500/20 text-[11px] font-semibold shrink-0"
          >
            Retry
          </button>
        </div>
      )}

      {!mediaAnalytics && (
        <div data-testid="admin-media-manager" className="space-y-3">
          <h3 className="text-sm font-semibold text-[#F5F3EE]">
            Platform Media Manager (All Creators)
          </h3>
          <CreatorMediaManager
            key={`admin-mgr-fallback-${managerRefreshKey}-${adminOwnerFilter}`}
            adminMode
            ownerUidFilter={adminOwnerFilter || undefined}
            onStorageChanged={() => void loadUsage()}
            onVersionRestored={() => void loadUsage()}
          />
        </div>
      )}

      {mediaAnalytics && (
            <div data-testid="admin-media-analytics" className="space-y-6">
              {/* Platform Breakdown KPIs */}
              <div className="rounded-2xl bg-[#141418] border border-white/[0.08] p-5 space-y-4">
                <div className="flex flex-wrap items-start justify-between gap-2 border-b border-white/[0.07] pb-3">
                  <div>
                    <h3 className="text-sm font-semibold text-[#F5F3EE]">
                      {lang === 'hi'
                        ? 'प्लेटफ़ॉर्म मीडिया उपयोग विश्लेषण'
                        : 'Platform Media Usage Breakdown'}
                    </h3>
                    <p className="text-[11px] text-[#9B968B]">
                      Deduplicated by unique object path. Permanent retention is active — archived media is never auto-deleted.
                    </p>
                  </div>
                  {!mediaAnalytics.phase33ColumnsAvailable && (
                    <span className="text-[11px] text-amber-300">
                      Phase 3.3 SQL migration pending
                    </span>
                  )}
                </div>

                <div className="grid grid-cols-2 lg:grid-cols-6 gap-3 tabular-nums">
                  <div className="rounded-xl bg-[#0B0B0E] border border-white/[0.06] p-3.5 space-y-1">
                    <p className="text-[11px] text-[#A39E93]">Total Measured</p>
                    <p className="font-display text-lg font-semibold text-[#F5F3EE]">
                      {formatStorageBytes(mediaAnalytics.usage.totalUsedBytes)}
                    </p>
                    <p className="text-[10px] text-[#8A857B]">
                      {mediaAnalytics.usage.distinctObjectCount} distinct file(s)
                    </p>
                  </div>
                  <div className="rounded-xl bg-[#0B0B0E] border border-white/[0.06] p-3.5 space-y-1">
                    <p className="text-[11px] text-[#A39E93]">Active Audio</p>
                    <p className="font-display text-lg font-semibold text-emerald-300">
                      {formatStorageBytes(mediaAnalytics.usage.activeAudioBytes)}
                    </p>
                  </div>
                  <div className="rounded-xl bg-[#0B0B0E] border border-white/[0.06] p-3.5 space-y-1">
                    <p className="text-[11px] text-[#A39E93]">Active Video</p>
                    <p className="font-display text-lg font-semibold text-emerald-300">
                      {formatStorageBytes(mediaAnalytics.usage.activeVideoBytes)}
                    </p>
                  </div>
                  <div className="rounded-xl bg-[#0B0B0E] border border-white/[0.06] p-3.5 space-y-1">
                    <p className="text-[11px] text-[#A39E93]">Archived Audio</p>
                    <p className="font-display text-lg font-semibold text-amber-300">
                      {formatStorageBytes(mediaAnalytics.usage.archivedAudioBytes)}
                    </p>
                  </div>
                  <div className="rounded-xl bg-[#0B0B0E] border border-white/[0.06] p-3.5 space-y-1">
                    <p className="text-[11px] text-[#A39E93]">Archived Video</p>
                    <p className="font-display text-lg font-semibold text-amber-300">
                      {formatStorageBytes(mediaAnalytics.usage.archivedVideoBytes)}
                    </p>
                  </div>
                  <div className="rounded-xl bg-[#0B0B0E] border border-white/[0.06] p-3.5 space-y-1">
                    <p className="text-[11px] text-[#A39E93]">Pending / Failed</p>
                    <p className="font-display text-lg font-semibold text-rose-300">
                      {formatStorageBytes(mediaAnalytics.usage.pendingDeletionBytes)}
                    </p>
                    <p className="text-[10px] text-[#8A857B]">
                      {mediaAnalytics.usage.pendingDeletionCount} file(s)
                    </p>
                  </div>
                </div>

                {(mediaAnalytics.usage.missingSizeCount > 0 ||
                  mediaAnalytics.usage.deletedExcludedCount > 0) && (
                  <p className="text-[11px] text-[#9B968B] tabular-nums">
                    Reclaimable archived: {formatStorageBytes(mediaAnalytics.usage.reclaimableArchivedBytes)}
                    {mediaAnalytics.usage.missingSizeCount > 0
                      ? ` · ${mediaAnalytics.usage.missingSizeCount} object(s) missing measured size`
                      : ''}
                    {mediaAnalytics.usage.deletedExcludedCount > 0
                      ? ` · ${mediaAnalytics.usage.deletedExcludedCount} deleted record(s) excluded`
                      : ''}
                  </p>
                )}
              </div>

              {/* Creator-Wise & Story-Wise Usage Tables */}
              <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
                <div className="rounded-2xl bg-[#141418] border border-white/[0.08] p-5 space-y-3">
                  <div className="flex items-center justify-between gap-2 border-b border-white/[0.07] pb-2.5">
                    <h3 className="text-sm font-semibold text-[#F5F3EE] inline-flex items-center gap-2">
                      <Users className="w-4 h-4 text-[#E5A93C]" aria-hidden="true" />
                      Creator Storage Usage
                    </h3>
                    {adminOwnerFilter && (
                      <button
                        type="button"
                        onClick={() => setAdminOwnerFilter('')}
                        className="text-[11px] text-[#E5A93C] hover:underline"
                      >
                        Clear filter
                      </button>
                    )}
                  </div>
                  {mediaAnalytics.usage.byCreator.length === 0 ? (
                    <p className="text-xs text-[#8A857B]">No creator media records found.</p>
                  ) : (
                    <div className="overflow-x-auto max-h-72 overflow-y-auto">
                      <table className="w-full text-left text-xs tabular-nums">
                        <thead className="text-[10px] uppercase tracking-wider text-[#8A857B] border-b border-white/[0.06]">
                          <tr>
                            <th className="py-2 pr-3 font-medium">Creator</th>
                            <th className="py-2 px-2 font-medium text-right">Files</th>
                            <th className="py-2 px-2 font-medium text-right">Active</th>
                            <th className="py-2 px-2 font-medium text-right">Archived</th>
                            <th className="py-2 pl-2 font-medium text-right">Total</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-white/[0.05]">
                          {mediaAnalytics.usage.byCreator.map((row) => {
                            const selected = adminOwnerFilter === row.ownerUid;
                            return (
                              <tr
                                key={row.ownerUid}
                                onClick={() =>
                                  setAdminOwnerFilter(selected ? '' : row.ownerUid)
                                }
                                className={`cursor-pointer transition-colors ${
                                  selected ? 'bg-[#E5A93C]/10' : 'hover:bg-white/[0.03]'
                                }`}
                              >
                                <td className="py-2 pr-3 text-[#F5F3EE]">
                                  <div className="font-medium truncate max-w-[160px]">
                                    {row.ownerLabel}
                                  </div>
                                  <div className="text-[10px] text-[#8A857B]">
                                    {row.storyCount} stories · A: {formatStorageBytes(row.audioBytes)} · V: {formatStorageBytes(row.videoBytes)}
                                  </div>
                                </td>
                                <td className="py-2 px-2 text-right text-[#D6D2C9]">{row.fileCount}</td>
                                <td className="py-2 px-2 text-right text-emerald-300">
                                  {formatStorageBytes(row.activeBytes)}
                                </td>
                                <td className="py-2 px-2 text-right text-amber-300">
                                  {formatStorageBytes(row.archivedBytes)}
                                </td>
                                <td className="py-2 pl-2 text-right font-medium text-[#F5F3EE]">
                                  {formatStorageBytes(row.totalBytes)}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>

                <div className="rounded-2xl bg-[#141418] border border-white/[0.08] p-5 space-y-3">
                  <div className="flex items-center justify-between gap-2 border-b border-white/[0.07] pb-2.5">
                    <h3 className="text-sm font-semibold text-[#F5F3EE] inline-flex items-center gap-2">
                      <BookOpen className="w-4 h-4 text-[#E5A93C]" aria-hidden="true" />
                      Story Storage Usage
                    </h3>
                    <span className="text-[11px] text-[#8A857B] tabular-nums">
                      {mediaAnalytics.usage.byStory.length} stories
                    </span>
                  </div>
                  {mediaAnalytics.usage.byStory.length === 0 ? (
                    <p className="text-xs text-[#8A857B]">No story media records found.</p>
                  ) : (
                    <div className="overflow-x-auto max-h-72 overflow-y-auto">
                      <table className="w-full text-left text-xs tabular-nums">
                        <thead className="text-[10px] uppercase tracking-wider text-[#8A857B] border-b border-white/[0.06]">
                          <tr>
                            <th className="py-2 pr-3 font-medium">Story</th>
                            <th className="py-2 px-2 font-medium text-right">Files</th>
                            <th className="py-2 px-2 font-medium text-right">Active</th>
                            <th className="py-2 px-2 font-medium text-right">Archived</th>
                            <th className="py-2 pl-2 font-medium text-right">Total</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-white/[0.05]">
                          {mediaAnalytics.usage.byStory.map((row) => (
                            <tr key={row.storyId} className="hover:bg-white/[0.03]">
                              <td className="py-2 pr-3 text-[#F5F3EE]">
                                <div className="font-medium truncate max-w-[180px]">
                                  {row.storyTitle}
                                </div>
                                {row.missingSizeCount > 0 && (
                                  <div className="text-[10px] text-amber-300">
                                    {row.missingSizeCount} missing size
                                  </div>
                                )}
                              </td>
                              <td className="py-2 px-2 text-right text-[#D6D2C9]">{row.fileCount}</td>
                              <td className="py-2 px-2 text-right text-emerald-300">
                                {formatStorageBytes(row.activeBytes)}
                              </td>
                              <td className="py-2 px-2 text-right text-amber-300">
                                {formatStorageBytes(row.archivedBytes)}
                              </td>
                              <td className="py-2 pl-2 text-right font-medium text-[#F5F3EE]">
                                {formatStorageBytes(row.totalBytes)}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              </div>

              {/* Reconciliation & Inconsistency Indicators */}
              {mediaAnalytics.inconsistencies.length > 0 && (
                <div className="rounded-2xl bg-[#141418] border border-amber-400/30 p-5 space-y-3">
                  <div className="flex items-center justify-between gap-2 border-b border-white/[0.07] pb-2.5">
                    <h3 className="text-sm font-semibold text-amber-200 inline-flex items-center gap-2">
                      <AlertTriangle className="w-4 h-4 text-amber-400" aria-hidden="true" />
                      Storage Reconciliation Indicators
                    </h3>
                    <div className="flex items-center gap-2">
                      <span className="text-[11px] text-amber-300 tabular-nums">
                        {mediaAnalytics.inconsistencies.length} item(s)
                      </span>
                      <button
                        type="button"
                        disabled={reconciling}
                        onClick={() => void handleReconcileMedia()}
                        className="min-h-[32px] px-2.5 rounded-lg border border-amber-400/40 text-amber-200 hover:bg-amber-500/15 disabled:opacity-50 text-[11px] font-medium inline-flex items-center gap-1"
                      >
                        {reconciling ? (
                          <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                        ) : (
                          <RefreshCw className="w-3 h-3" aria-hidden="true" />
                        )}
                        Reconcile Links
                      </button>
                    </div>
                  </div>
                  <div className="space-y-2 max-h-56 overflow-y-auto pr-1">
                    {mediaAnalytics.inconsistencies.map((item, idx) => (
                      <div
                        key={`${item.code}-${item.objectPath || idx}`}
                        className={`rounded-xl border px-3.5 py-2.5 text-xs flex flex-wrap items-start justify-between gap-2 ${
                          item.severity === 'error'
                            ? 'bg-rose-500/10 border-rose-500/35 text-rose-200'
                            : 'bg-amber-500/10 border-amber-500/30 text-amber-100'
                        }`}
                      >
                        <div className="space-y-0.5 min-w-0">
                          <p className="font-medium">{item.message}</p>
                          <p className="text-[10px] opacity-80">
                            {item.code}
                            {item.storyId ? ` · Story ${item.storyId}` : ''}
                            {item.episodeId ? ` · Episode ${item.episodeId}` : ''}
                          </p>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          {item.storageObjectId && (
                            <button
                              type="button"
                              onClick={() => void openManualReconcile(item)}
                              className="min-h-[30px] px-2.5 rounded-lg border border-[#E5A93C]/45 text-[#F3C669] hover:bg-[#E5A93C]/15 text-[11px] font-medium whitespace-nowrap"
                            >
                              Manual Reconcile
                            </button>
                          )}
                          <span className="text-[10px] uppercase tracking-wider font-semibold">
                            {item.severity}
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Deletion Operations & Recovery */}
              <div className="rounded-2xl bg-[#141418] border border-white/[0.08] p-5 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.07] pb-2.5">
                  <div>
                    <h3 className="text-sm font-semibold text-[#F5F3EE] inline-flex items-center gap-2">
                      <RotateCcw className="w-4 h-4 text-[#E5A93C]" aria-hidden="true" />
                      Deletion Operations & Recovery
                    </h3>
                    <p className="text-[11px] text-[#9B968B]">
                      Tracks versioned Backblaze B2 removals, post-delete verification, and targeted CDN purge status.
                    </p>
                  </div>
                  <span className="text-[11px] text-[#8A857B] tabular-nums">
                    {mediaAnalytics.deletionOperations.length} recent op(s)
                  </span>
                </div>

                {mediaAnalytics.deletionOpsTableMissing ? (
                  <p className="text-xs text-amber-300">
                    The deletion operations table is not installed yet. Run the Phase 3.3 SQL migration in Supabase to enable durable deletion tracking and retry recovery.
                  </p>
                ) : mediaAnalytics.deletionOperations.length === 0 ? (
                  <p className="text-xs text-[#8A857B]">No manual deletion operations recorded yet.</p>
                ) : (
                  <div className="overflow-x-auto max-h-72 overflow-y-auto">
                    <table className="w-full text-left text-xs tabular-nums">
                      <thead className="text-[10px] uppercase tracking-wider text-[#8A857B] border-b border-white/[0.06]">
                        <tr>
                          <th className="py-2 pr-3 font-medium">Media</th>
                          <th className="py-2 px-2 font-medium">Status</th>
                          <th className="py-2 px-2 font-medium">Versions</th>
                          <th className="py-2 px-2 font-medium">CDN Purge</th>
                          <th className="py-2 px-2 font-medium text-right">Attempts</th>
                          <th className="py-2 pl-2 font-medium text-right">Action</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-white/[0.05]">
                        {mediaAnalytics.deletionOperations.map((op) => {
                          const canRetry =
                            op.status !== 'completed' && op.status !== 'deleted';
                          return (
                            <tr key={op.id} className="hover:bg-white/[0.03]">
                              <td className="py-2 pr-3 text-[#F5F3EE]">
                                <div className="font-medium capitalize">
                                  {op.category} v{op.version} · {formatStorageBytes(op.sizeBytes)}
                                </div>
                                {op.errorMessage && (
                                  <div className="text-[10px] text-rose-300 max-w-[260px] break-words">
                                    {op.errorMessage}
                                  </div>
                                )}
                              </td>
                              <td className="py-2 px-2">
                                <span
                                  className={`text-[11px] font-medium ${
                                    op.status === 'completed'
                                      ? 'text-emerald-300'
                                      : op.status === 'failed'
                                        ? 'text-rose-300'
                                        : 'text-amber-300'
                                  }`}
                                >
                                  {op.status}
                                </span>
                                {op.b2VerifiedRemoved && (
                                  <div className="text-[10px] text-emerald-300/80">
                                    B2 verified gone
                                  </div>
                                )}
                              </td>
                              <td className="py-2 px-2 text-[#D6D2C9]">
                                {op.versionsDeleted}/{op.versionsFound}
                                {op.deleteMarkersRemoved > 0
                                  ? ` (+${op.deleteMarkersRemoved} dm)`
                                  : ''}
                              </td>
                              <td className="py-2 px-2 text-[#A39E93]">{op.cdnPurgeStatus}</td>
                              <td className="py-2 px-2 text-right text-[#D6D2C9]">
                                {op.attempts}
                              </td>
                              <td className="py-2 pl-2 text-right">
                                {canRetry ? (
                                  <button
                                    type="button"
                                    disabled={retryingOpId === op.id}
                                    onClick={() => void handleRetryDeletion(op.id)}
                                    className="min-h-[30px] px-2.5 rounded-lg border border-[#E5A93C]/40 text-[#E5A93C] hover:bg-[#E5A93C]/10 disabled:opacity-50 text-[11px] font-medium inline-flex items-center gap-1"
                                  >
                                    {retryingOpId === op.id ? (
                                      <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                                    ) : (
                                      <RefreshCw className="w-3 h-3" aria-hidden="true" />
                                    )}
                                    Retry
                                  </button>
                                ) : (
                                  <span className="text-[10px] text-[#8A857B]">Done</span>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              {/* Embedded Safe Admin Media Manager (Preview / Restore / Manual Delete by ID) */}
              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold text-[#F5F3EE]">
                    Platform Media Manager (All Creators)
                  </h3>
                  {mediaAnalytics.usage.byCreator.length > 0 && (
                    <select
                      aria-label="Filter media manager by creator"
                      value={adminOwnerFilter}
                      onChange={(e) => setAdminOwnerFilter(e.target.value)}
                      className="h-9 px-3 rounded-lg bg-[#0B0B0E] border border-white/15 text-xs text-[#F5F3EE]"
                    >
                      <option value="">All Creators</option>
                      {mediaAnalytics.usage.byCreator.map((c) => (
                        <option key={c.ownerUid} value={c.ownerUid}>
                          {c.ownerLabel}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
                <CreatorMediaManager
                  key={`admin-mgr-${managerRefreshKey}-${adminOwnerFilter}`}
                  adminMode
                  ownerUidFilter={adminOwnerFilter || undefined}
                  onStorageChanged={() => void loadUsage()}
                  onVersionRestored={() => void loadUsage()}
                />
              </div>

              {/* Restore & Deletion Audit History */}
              <div className="rounded-2xl bg-[#141418] border border-white/[0.08] p-5 space-y-3">
                <div className="flex items-center justify-between gap-2 border-b border-white/[0.07] pb-2.5">
                  <h3 className="text-sm font-semibold text-[#F5F3EE] inline-flex items-center gap-2">
                    <History className="w-4 h-4 text-[#E5A93C]" aria-hidden="true" />
                    Media Restore & Deletion Audit History
                  </h3>
                  <span className="text-[11px] text-[#8A857B] tabular-nums">
                    {mediaAnalytics.auditHistory.length} event(s)
                  </span>
                </div>
                {mediaAnalytics.auditHistory.length === 0 ? (
                  <p className="text-xs text-[#8A857B]">No media restore or deletion events recorded yet.</p>
                ) : (
                  <div className="space-y-2 max-h-64 overflow-y-auto pr-1">
                    {mediaAnalytics.auditHistory.map((entry) => (
                      <div
                        key={entry.id}
                        className="rounded-xl bg-[#0B0B0E] border border-white/[0.06] px-3.5 py-2.5 flex flex-wrap items-start justify-between gap-2 text-xs"
                      >
                        <div className="space-y-0.5 min-w-0">
                          <p className="text-[#F5F3EE] font-medium">
                            {entry.summary || entry.action}
                          </p>
                          <p className="text-[10px] text-[#8A857B]">
                            {entry.action} · {entry.adminEmail || 'system'}
                          </p>
                        </div>
                        <span className="text-[10px] text-[#8A857B] tabular-nums shrink-0">
                          {new Date(entry.createdAt).toLocaleString()}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

      {/* Free-Plan Operational Notes */}
      {data && (
        <div className="rounded-2xl bg-[#141418] border border-white/[0.08] p-5 space-y-2">
          <p className="text-xs font-semibold text-[#F5F3EE]">Free-Plan Notes & Limitations</p>
          <ul className="list-disc list-inside space-y-1 text-[11px] text-[#A39E93]">
            {data.freePlanNotes.map((note, idx) => (
              <li key={idx}>{note}</li>
            ))}
          </ul>
        </div>
      )}

      {/* Admin Manual Reconciliation Modal (Phase 3.5) */}
      {manualRecTarget && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Manual media reconciliation"
          className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4"
        >
          <div className="w-full max-w-lg rounded-2xl bg-[#141418] border border-[#E5A93C]/40 p-6 space-y-4">
            <div className="space-y-1">
              <h3 className="font-display text-lg font-semibold text-[#F5F3EE]">
                Manual Media Reconciliation
              </h3>
              <p className="text-xs text-[#A39E93]">{manualRecTarget.message}</p>
            </div>

            <div className="rounded-xl bg-amber-500/10 border border-amber-400/30 px-3.5 py-2.5 text-[11px] text-amber-100 leading-relaxed">
              Linking this record associates it with the selected episode and clears the reconciliation flag. It does <strong>not</strong> auto-activate archived media or change live listener playback.
            </div>

            {manualRecPreviewUrl ? (
              manualRecSlot === 'video' ? (
                <video
                  src={manualRecPreviewUrl}
                  controls
                  controlsList="nodownload"
                  className="w-full max-h-48 rounded-xl bg-black"
                />
              ) : (
                <audio src={manualRecPreviewUrl} controls controlsList="nodownload" className="w-full" />
              )
            ) : manualRecPreviewErr ? (
              <p className="text-[11px] text-[#A39E93]">Preview unavailable: {manualRecPreviewErr}</p>
            ) : null}

            {manualRecLoadingEps ? (
              <div className="py-4 flex items-center justify-center gap-2 text-xs text-[#A39E93]">
                <Loader2 className="w-4 h-4 animate-spin text-[#E5A93C]" aria-hidden="true" />
                Loading story episodes…
              </div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
                <label className="sm:col-span-2 space-y-1">
                  <span className="text-[#A39E93]">Target Episode (same story)</span>
                  <select
                    value={manualRecEpisodeId}
                    onChange={(e) => setManualRecEpisodeId(e.target.value)}
                    className="w-full h-10 px-3 rounded-lg bg-[#0B0B0E] border border-white/15 text-[#F5F3EE]"
                  >
                    {manualRecEpisodes.length === 0 ? (
                      <option value="">No active episodes found</option>
                    ) : (
                      manualRecEpisodes.map((ep) => (
                        <option key={ep.id} value={ep.id}>
                          Ep {ep.episodeNumber}: {ep.title}
                        </option>
                      ))
                    )}
                  </select>
                </label>

                <label className="space-y-1">
                  <span className="text-[#A39E93]">Slot</span>
                  <select
                    value={manualRecSlot}
                    onChange={(e) => setManualRecSlot(e.target.value as 'audio' | 'video')}
                    className="w-full h-10 px-3 rounded-lg bg-[#0B0B0E] border border-white/15 text-[#F5F3EE]"
                  >
                    <option value="audio">Audio</option>
                    <option value="video">Video</option>
                  </select>
                </label>
              </div>
            )}

            {manualRecError && (
              <p className="text-xs text-rose-200 rounded-lg bg-rose-500/10 border border-rose-500/35 px-3 py-2">
                {manualRecError}
              </p>
            )}

            <div className="flex items-center justify-end gap-2.5 pt-1">
              <button
                type="button"
                disabled={manualRecSubmitting}
                onClick={() => setManualRecTarget(null)}
                className="min-h-[38px] px-4 rounded-xl border border-white/15 text-xs text-[#D6D2C9] hover:text-white"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={manualRecSubmitting || !manualRecEpisodeId}
                onClick={() => void handleConfirmManualReconcile()}
                className="min-h-[38px] px-4 rounded-xl bg-[#E5A93C] text-[#0B0B0E] hover:bg-[#F3C669] disabled:opacity-50 text-xs font-semibold inline-flex items-center gap-1.5"
              >
                {manualRecSubmitting && <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />}
                Confirm Link
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
};
