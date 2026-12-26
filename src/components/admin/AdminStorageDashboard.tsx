import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowRightLeft,
  CheckCircle2,
  Database,
  HardDrive,
  Loader2,
  RefreshCw,
  Save,
  ShieldCheck,
  ShieldAlert,
  Trash2,
} from 'lucide-react';
import {
  deleteStorageObjectByPath,
  getAdminStorageUsage,
  runAdminStorageMigration,
  updateAdminStorageLimits,
  type AdminStorageLimits,
  type AdminStorageUsageResponse,
  type MigrationDestinationInput,
  type StorageUsageMetric,
} from '../../services/media/storageUploadClient';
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
  const [deletingPath, setDeletingPath] = useState<string | null>(null);

  const handleDeleteSuperseded = async (objectPath: string) => {
    setDeletingPath(objectPath);
    setNotice(null);
    try {
      await deleteStorageObjectByPath(objectPath);
      setData((prev) =>
        prev
          ? {
              ...prev,
              supersededObjects: (prev.supersededObjects ?? []).filter(
                (item) => item.objectPath !== objectPath
              ),
            }
          : prev
      );
      setNotice({
        type: 'success',
        text: `Manually deleted old version: ${objectPath}`,
      });
      void loadUsage();
    } catch (err) {
      setNotice({
        type: 'error',
        text: err instanceof Error ? err.message : 'Unable to delete old version.',
      });
    } finally {
      setDeletingPath(null);
    }
  };

  const loadUsage = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await getAdminStorageUsage();
      setData(res);
      setLimitDraft(res.limits);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load storage metrics.');
    } finally {
      setLoading(false);
    }
  }, []);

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
        <span>{lang === 'hi' ? 'स्टोरेज व CDN डेटा लोड हो रहा है…' : 'Loading storage & CDN telemetry…'}</span>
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
            {lang === 'hi' ? 'स्टोरेज व CDN प्रबंधन' : 'Storage & CDN'}
          </h2>
          <p className="text-xs text-[#A39E93]">
            {lang === 'hi'
              ? 'केवल वास्तविक मापा गया डेटा या स्पष्ट अनुमान। कोई भी आँकड़ा काल्पनिक नहीं है।'
              : 'Measured telemetry from your storage registry and proxy logs. Never fabricated.'}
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
        <div className="rounded-xl bg-rose-500/10 border border-rose-500/35 px-4 py-3 text-xs text-rose-200 flex items-start gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
          <span>{error}</span>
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
              <p className="font-display text-lg font-semibold text-[#F5F3EE] uppercase">
                {data.config.storageProvider || 'backblaze'}
              </p>
              <p className="text-[11px] text-[#9B968B] break-all">
                Bucket: {data.config.storageBucket || '—'} · Region: {data.config.storageRegion || '—'}
              </p>
              <p className="text-[11px] text-[#7E7970] break-all">
                Host: {data.config.storageEndpointHost || '—'}
              </p>
            </div>

            <div className="rounded-2xl bg-[#141418] border border-white/[0.08] p-5 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs text-[#A39E93]">CDN Delivery</span>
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
                    ? 'CDN Signed URL'
                    : data.config.deliveryMode === 'authenticated_proxy_stream'
                      ? 'Secure Proxy Fallback'
                      : 'Unconfigured'}
                </span>
              </div>
              <p className="font-display text-lg font-semibold text-[#F5F3EE] uppercase">
                {data.config.cdnProvider || 'gcore'}
              </p>
              <p className="text-[11px] text-[#9B968B] break-all">
                Host: {data.config.cdnHost || 'Not set (using proxy fallback)'}
              </p>
              <p className="text-[11px] text-[#7E7970]">
                Origin Shield: {data.config.originShieldEnabled ? `Enabled (${data.config.originShieldLocation || 'auto'})` : 'Off'}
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
                Origin: {formatBytes(data.usage.originTrafficBytes)} · CDN: {formatBytes(data.usage.cdnTrafficBytes)}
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
                Run the additive SQL migration{' '}
                <code className="text-[#F3C669]">supabase/migrations/20261225_storage_b2_gcore.sql</code>{' '}
                in your Supabase SQL editor to enable persistent storage object tracking, daily bandwidth counters, hard limits, and migration history.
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
                  <option value="r2">Cloudflare R2</option>
                  <option value="s3">AWS S3</option>
                  <option value="backblaze">Backblaze B2</option>
                  <option value="minio">MinIO / Custom S3</option>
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

          {/* Superseded / Old Versions (Manual Admin Cleanup Only — Never Auto-Deleted) */}
          {(data.supersededObjects?.length ?? 0) > 0 && (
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
                      : 'Replaced v1/v2 files stay safely in Backblaze B2 (never auto-deleted). Delete manually only when freeing space within your 10 GB tier.'}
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
                      disabled={deletingPath === obj.objectPath}
                      onClick={() => void handleDeleteSuperseded(obj.objectPath)}
                      className="min-h-[32px] px-2.5 rounded-lg border border-rose-500/35 text-rose-300 hover:bg-rose-500/15 disabled:opacity-50 text-[11px] font-medium inline-flex items-center gap-1 shrink-0"
                    >
                      {deletingPath === obj.objectPath ? (
                        <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                      ) : (
                        <Trash2 className="w-3 h-3" aria-hidden="true" />
                      )}
                      Delete
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Free-Plan Operational Notes */}
          <div className="rounded-2xl bg-[#141418] border border-white/[0.08] p-5 space-y-2">
            <p className="text-xs font-semibold text-[#F5F3EE]">Free-Plan Notes & Limitations</p>
            <ul className="list-disc list-inside space-y-1 text-[11px] text-[#A39E93]">
              {data.freePlanNotes.map((note, idx) => (
                <li key={idx}>{note}</li>
              ))}
            </ul>
          </div>
        </>
      )}
    </section>
  );
};
