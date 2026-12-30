import React, { useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Loader2,
  RefreshCw,
  RotateCcw,
  Square,
  Wrench,
} from 'lucide-react';
import {
  fetchArchivedPreviewUrl,
  fetchMediaMetadataHealth,
  formatMediaDurationShort,
  formatStorageBytes,
  recordStorageObjectDuration,
  type MediaMetadataHealthItem,
  type MediaMetadataHealthSummary,
} from '../../services/media/mediaManagerClient';
import {
  isValidMediaDurationSec,
  probeMediaUrlDurationSec,
  runWithConcurrency,
} from '../../services/media/durationProbe';

interface MediaMetadataHealthPanelProps {
  onRepaired?: () => void;
}

interface RepairSessionStats {
  total: number;
  processed: number;
  repaired: number;
  skipped: number;
  conflicting: number;
  failed: number;
  cancelled: boolean;
  running: boolean;
}

const REPAIR_CONCURRENCY = 2;

export const MediaMetadataHealthPanel: React.FC<MediaMetadataHealthPanelProps> = ({
  onRepaired,
}) => {
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'superseded' | 'staged'>('all');
  const [categoryFilter, setCategoryFilter] = useState<'all' | 'audio' | 'video'>('all');
  const [page, setPage] = useState(1);
  const [pageSize] = useState(25);

  const [hasScanned, setHasScanned] = useState(false);
  const [migrationAvailable, setMigrationAvailable] = useState(true);
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [summary, setSummary] = useState<MediaMetadataHealthSummary | null>(null);
  const [items, setItems] = useState<MediaMetadataHealthItem[]>([]);
  const [totalItems, setTotalItems] = useState(0);
  const [totalPages, setTotalPages] = useState(1);

  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [failedById, setFailedById] = useState<Map<string, { item: MediaMetadataHealthItem; error: string }>>(new Map());
  const [repairedIds, setRepairedIds] = useState<Set<string>>(new Set());
  const [bulkConfirmItems, setBulkConfirmItems] = useState<MediaMetadataHealthItem[] | null>(null);
  const [singleBusyId, setSingleBusyId] = useState<string | null>(null);
  const [sessionStats, setSessionStats] = useState<RepairSessionStats | null>(null);
  const [panelNotice, setPanelNotice] = useState<{ type: 'success' | 'error' | 'info'; text: string } | null>(null);

  const cancelRef = useRef(false);
  const abortControllerRef = useRef<AbortController | null>(null);
  const scanSeqRef = useRef(0);

  const isConflictError = (err: unknown): boolean => {
    if (!err || typeof err !== 'object') return false;
    const status = (err as { status?: unknown }).status;
    const code = (err as { code?: unknown }).code;
    return (
      status === 409 ||
      code === 'stale_media_metadata' ||
      code === 'stale_media_revision' ||
      code === 'object_changed'
    );
  };

  const runScan = async (opts?: {
    status?: 'all' | 'active' | 'superseded' | 'staged';
    category?: 'all' | 'audio' | 'video';
    page?: number;
    allowStepBack?: boolean;
  }) => {
    const seq = ++scanSeqRef.current;
    const nextStatus = opts?.status ?? statusFilter;
    const nextCategory = opts?.category ?? categoryFilter;
    const requestedPage = Math.max(1, opts?.page ?? page);
    setScanning(true);
    setScanError(null);
    if (!opts?.allowStepBack) {
      setPanelNotice(null);
    }
    try {
      let res = await fetchMediaMetadataHealth({
        status: nextStatus,
        category: nextCategory,
        page: requestedPage,
        pageSize,
      });
      if (seq !== scanSeqRef.current) return;

      // Step back to previous page if repairs emptied the current page while earlier pages still exist.
      if (res.items.length === 0 && requestedPage > 1 && res.pagination.totalItems > 0) {
        const fallbackPage = Math.max(1, Math.min(requestedPage - 1, res.pagination.totalPages));
        res = await fetchMediaMetadataHealth({
          status: nextStatus,
          category: nextCategory,
          page: fallbackPage,
          pageSize,
        });
        if (seq !== scanSeqRef.current) return;
      }

      setHasScanned(true);
      setMigrationAvailable(res.migrationAvailable);
      setSummary(res.summary);
      setItems(res.items);
      setTotalItems(res.pagination.totalItems);
      setTotalPages(res.pagination.totalPages);
      setPage(res.pagination.page);
      setSelectedIds(new Set());
      if (res.items.length > 0 || res.pagination.totalItems === 0) {
        const stillVisibleIds = new Set(res.items.map((row) => row.id));
        if (res.pagination.totalItems === 0) {
          setFailedById(new Map());
        } else {
          setFailedById((prev) => {
            if (prev.size === 0) return prev;
            let changed = false;
            const next = new Map(prev);
            for (const [id] of prev) {
              if (!stillVisibleIds.has(id) && repairedIds.has(id)) {
                next.delete(id);
                changed = true;
              }
            }
            return changed ? next : prev;
          });
        }
      }
      if (!res.migrationAvailable && res.message) {
        setPanelNotice({ type: 'info', text: res.message });
      }
    } catch (err) {
      if (seq !== scanSeqRef.current) return;
      setScanError(err instanceof Error ? err.message : 'Unable to scan media metadata health.');
    } finally {
      if (seq === scanSeqRef.current) {
        setScanning(false);
      }
    }
  };

  const repairSingleItem = async (
    item: MediaMetadataHealthItem,
    signal?: AbortSignal
  ): Promise<'repaired' | 'skipped'> => {
    if (isValidMediaDurationSec(item.durationSec)) {
      return 'skipped';
    }
    const preview = await fetchArchivedPreviewUrl(item.id);
    if (signal?.aborted) {
      throw new Error('Cancelled');
    }
    const probed = await probeMediaUrlDurationSec(preview.url, item.category, {
      timeoutMs: 10_000,
      signal,
    });
    if (!probed.ok) {
      throw new Error(probed.message);
    }
    const slotRevision =
      item.status === 'active'
        ? item.category === 'video'
          ? item.videoMediaRevision
          : item.audioMediaRevision
        : null;
    const saved = await recordStorageObjectDuration({
      storageObjectId: item.id,
      durationSec: probed.durationSec,
      force: false,
      expectedEpisodeId: item.episodeId ?? null,
      expectedEpisodeIdSet: true,
      expectedObjectPath: item.objectPath,
      expectedStatus: item.status,
      expectedCategory: item.category,
      expectedStoryId: item.storyId,
      ...(typeof slotRevision === 'number' && Number.isFinite(slotRevision) && slotRevision >= 0
        ? { expectedSlotRevision: slotRevision }
        : {}),
    });
    if (saved.updated === false) {
      return 'skipped';
    }
    return 'repaired';
  };

  const handleRepairOne = async (item: MediaMetadataHealthItem) => {
    setSingleBusyId(item.id);
    setPanelNotice(null);
    try {
      const outcome = await repairSingleItem(item);
      if (outcome === 'repaired') {
        setRepairedIds((prev) => new Set(prev).add(item.id));
        setFailedById((prev) => {
          const next = new Map(prev);
          next.delete(item.id);
          return next;
        });
        setPanelNotice({
          type: 'success',
          text: `Repaired duration for ${item.storyTitle}${item.episodeNumber ? ` Ep ${item.episodeNumber}` : ''} (${item.category} v${item.version}).`,
        });
        onRepaired?.();
        await runScan({ page, allowStepBack: true });
      } else {
        setFailedById((prev) => {
          if (!prev.has(item.id)) return prev;
          const next = new Map(prev);
          next.delete(item.id);
          return next;
        });
        setPanelNotice({
          type: 'info',
          text: `Skipped ${item.category} v${item.version}: valid duration is already recorded.`,
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to probe/save media duration.';
      setFailedById((prev) => new Map(prev).set(item.id, { item, error: msg }));
      setPanelNotice({ type: 'error', text: msg });
    } finally {
      setSingleBusyId(null);
    }
  };

  const executeBatchRepair = async (targets: MediaMetadataHealthItem[]) => {
    if (targets.length === 0) return;
    setBulkConfirmItems(null);
    setPanelNotice(null);
    cancelRef.current = false;
    const controller = new AbortController();
    abortControllerRef.current = controller;

    let processed = 0;
    let repaired = 0;
    let skipped = 0;
    let conflicting = 0;
    let failed = 0;

    setSessionStats({
      total: targets.length,
      processed: 0,
      repaired: 0,
      skipped: 0,
      conflicting: 0,
      failed: 0,
      cancelled: false,
      running: true,
    });

    const nextFailures = new Map(failedById);
    const nextRepaired = new Set(repairedIds);

    await runWithConcurrency(
      targets,
      REPAIR_CONCURRENCY,
      async (item) => {
        if (cancelRef.current) return 'cancelled' as const;
        try {
          const outcome = await repairSingleItem(item, controller.signal);
          if (outcome === 'repaired') {
            repaired += 1;
            nextRepaired.add(item.id);
            nextFailures.delete(item.id);
          } else {
            skipped += 1;
            nextFailures.delete(item.id);
          }
          processed += 1;
          setSessionStats({
            total: targets.length,
            processed,
            repaired,
            skipped,
            conflicting,
            failed,
            cancelled: cancelRef.current,
            running: true,
          });
          return outcome;
        } catch (err) {
          if (cancelRef.current || controller.signal.aborted) {
            return 'cancelled' as const;
          }
          processed += 1;
          if (isConflictError(err)) {
            conflicting += 1;
            const msg =
              err instanceof Error
                ? `Changed concurrently — rescan before retrying (${err.message})`
                : 'Changed concurrently — rescan before retrying.';
            nextFailures.set(item.id, { item, error: msg });
          } else {
            failed += 1;
            const msg = err instanceof Error ? err.message : 'Failed to measure duration.';
            nextFailures.set(item.id, { item, error: msg });
          }
          setSessionStats({
            total: targets.length,
            processed,
            repaired,
            skipped,
            conflicting,
            failed,
            cancelled: cancelRef.current,
            running: true,
          });
          throw err;
        }
      },
      () => cancelRef.current
    );

    abortControllerRef.current = null;
    setFailedById(nextFailures);
    setRepairedIds(nextRepaired);
    setSessionStats({
      total: targets.length,
      processed,
      repaired,
      skipped,
      conflicting,
      failed,
      cancelled: cancelRef.current,
      running: false,
    });
    const summaryBits = [
      `${repaired} repaired`,
      `${skipped} skipped`,
      ...(conflicting > 0 ? [`${conflicting} conflicting`] : []),
      `${failed} failed`,
    ].join(', ');
    setPanelNotice({
      type: failed > 0 || conflicting > 0 ? 'info' : 'success',
      text: cancelRef.current
        ? `Repair cancelled after ${processed}/${targets.length} item(s): ${summaryBits}.`
        : `Batch repair complete: ${summaryBits}.`,
    });
    if (repaired > 0) {
      onRepaired?.();
    }
    await runScan({ page, allowStepBack: true });
  };

  const handleCancelBatch = () => {
    cancelRef.current = true;
    abortControllerRef.current?.abort();
  };

  const toggleItem = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleAllVisible = () => {
    if (selectedIds.size === items.length && items.length > 0) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(items.map((i) => i.id)));
    }
  };

  const selectedItems = items.filter((i) => selectedIds.has(i.id));
  const failedItemsList = Array.from(failedById.values()).map((entry) => entry.item);
  const isBusy = Boolean(sessionStats?.running) || singleBusyId !== null;

  return (
    <div
      data-testid="media-metadata-health-panel"
      className="rounded-2xl bg-[#141418] border border-white/[0.08] p-5 space-y-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-white/[0.07] pb-3">
        <div className="space-y-1">
          <h3 className="text-sm font-semibold text-[#F5F3EE] inline-flex items-center gap-2">
            <Activity className="w-4 h-4 text-[#E5A93C]" aria-hidden="true" />
            Media Metadata Health
          </h3>
          <p className="text-[11px] text-[#9B968B]">
            Manually scan and repair missing audio/video durations via browser metadata probing. Never runs automatically, never deletes media, and never activates archived files.
          </p>
        </div>
        <button
          type="button"
          disabled={scanning || isBusy}
          onClick={() => void runScan({ page: 1 })}
          className="min-h-[38px] px-3.5 rounded-xl bg-[#E5A93C] text-[#0B0B0E] hover:bg-[#F3C669] disabled:opacity-50 text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap"
        >
          {scanning ? <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" /> : <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />}
          Scan Missing Durations
        </button>
      </div>

      {/* Summary Cards */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5 text-xs">
        <div className="rounded-xl bg-[#0B0B0E] border border-white/[0.06] p-3">
          <p className="text-[10px] text-[#8A857B]">Total Eligible</p>
          <p className="text-base font-semibold text-[#F5F3EE] tabular-nums mt-0.5">
            {summary ? summary.totalEligible : '—'}
          </p>
        </div>
        <div className="rounded-xl bg-[#0B0B0E] border border-white/[0.06] p-3">
          <p className="text-[10px] text-[#8A857B]">Verified Duration</p>
          <p className="text-base font-semibold text-emerald-300 tabular-nums mt-0.5">
            {summary ? summary.verifiedCount : '—'}
          </p>
        </div>
        <div className="rounded-xl bg-[#0B0B0E] border border-white/[0.06] p-3">
          <p className="text-[10px] text-[#8A857B]">Missing / Invalid</p>
          <p className="text-base font-semibold text-amber-300 tabular-nums mt-0.5">
            {summary ? summary.missingOrInvalidCount : '—'}
          </p>
        </div>
        <div className="rounded-xl bg-[#0B0B0E] border border-white/[0.06] p-3">
          <p className="text-[10px] text-[#8A857B]">Active Needs Repair</p>
          <p className="text-base font-semibold text-[#F5F3EE] tabular-nums mt-0.5">
            {summary ? summary.activeNeedsRepair : '—'}
          </p>
        </div>
        <div className="rounded-xl bg-[#0B0B0E] border border-white/[0.06] p-3">
          <p className="text-[10px] text-[#8A857B]">Archived Needs Repair</p>
          <p className="text-base font-semibold text-[#F5F3EE] tabular-nums mt-0.5">
            {summary ? summary.archivedNeedsRepair : '—'}
          </p>
        </div>
        <div className="rounded-xl bg-[#0B0B0E] border border-white/[0.06] p-3">
          <p className="text-[10px] text-[#8A857B]">Failed (Session)</p>
          <p className="text-base font-semibold text-rose-300 tabular-nums mt-0.5">
            {failedById.size}
          </p>
        </div>
      </div>

      {scanError && (
        <div className="rounded-xl bg-rose-500/10 border border-rose-500/35 px-3.5 py-2.5 text-xs text-rose-200 flex items-start gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
          <span>{scanError}</span>
        </div>
      )}

      {panelNotice && (
        <div
          className={`rounded-xl border px-3.5 py-2.5 text-xs flex items-start gap-2 ${
            panelNotice.type === 'success'
              ? 'bg-emerald-500/10 border-emerald-500/35 text-emerald-200'
              : panelNotice.type === 'error'
                ? 'bg-rose-500/10 border-rose-500/35 text-rose-200'
                : 'bg-amber-500/10 border-amber-500/35 text-amber-100'
          }`}
        >
          {panelNotice.type === 'success' ? (
            <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
          ) : (
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
          )}
          <span>{panelNotice.text}</span>
        </div>
      )}

      {sessionStats && (
        <div className="rounded-xl bg-[#0B0B0E] border border-white/[0.08] px-3.5 py-2.5 space-y-2 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[#F5F3EE] font-medium tabular-nums">
              {sessionStats.running ? 'Repairing metadata… ' : 'Last repair batch: '}
              {sessionStats.processed} / {sessionStats.total} processed ·{' '}
              <span className="text-emerald-300">{sessionStats.repaired} repaired</span> ·{' '}
              <span className="text-[#A39E93]">{sessionStats.skipped} skipped</span> ·{' '}
              {sessionStats.conflicting > 0 && (
                <>
                  <span className="text-amber-300">{sessionStats.conflicting} conflicting</span> ·{' '}
                </>
              )}
              <span className="text-rose-300">{sessionStats.failed} failed</span>
            </span>
            {sessionStats.running && (
              <button
                type="button"
                onClick={handleCancelBatch}
                className="min-h-[30px] px-2.5 rounded-lg border border-rose-400/40 text-rose-200 hover:bg-rose-500/15 inline-flex items-center gap-1 text-[11px]"
              >
                <Square className="w-3 h-3" aria-hidden="true" />
                Cancel Remaining
              </button>
            )}
          </div>
          <div className="h-1.5 w-full rounded-full bg-white/[0.08] overflow-hidden">
            <div
              className="h-full bg-[#E5A93C] transition-all"
              style={{
                width: `${sessionStats.total > 0 ? Math.round((sessionStats.processed / sessionStats.total) * 100) : 0}%`,
              }}
            />
          </div>
        </div>
      )}

      {!hasScanned && !scanning && (
        <p className="text-xs text-[#8A857B]">
          Click <strong>Scan Missing Durations</strong> to check which historical audio and video files need duration recovery. No files are scanned automatically.
        </p>
      )}

      {hasScanned && migrationAvailable && (
        <div className="space-y-3">
          {/* Filter + Bulk Action Controls */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <select
                aria-label="Filter missing durations by status"
                value={statusFilter}
                disabled={scanning || isBusy}
                onChange={(e) => {
                  const next = e.target.value as 'all' | 'active' | 'superseded' | 'staged';
                  setStatusFilter(next);
                  void runScan({ status: next, page: 1 });
                }}
                className="h-9 px-2.5 rounded-lg bg-[#0B0B0E] border border-white/15 text-[#F5F3EE]"
              >
                <option value="all">All Statuses</option>
                <option value="active">Active</option>
                <option value="superseded">Archived</option>
                <option value="staged">Staged</option>
              </select>
              <select
                aria-label="Filter missing durations by category"
                value={categoryFilter}
                disabled={scanning || isBusy}
                onChange={(e) => {
                  const next = e.target.value as 'all' | 'audio' | 'video';
                  setCategoryFilter(next);
                  void runScan({ category: next, page: 1 });
                }}
                className="h-9 px-2.5 rounded-lg bg-[#0B0B0E] border border-white/15 text-[#F5F3EE]"
              >
                <option value="all">Audio & Video</option>
                <option value="audio">Audio only</option>
                <option value="video">Video only</option>
              </select>
            </div>

            <div className="flex flex-wrap items-center gap-2 text-xs">
              {selectedItems.length > 0 && (
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => setBulkConfirmItems(selectedItems)}
                  className="min-h-[34px] px-3 rounded-lg bg-[#E5A93C] text-[#0B0B0E] hover:bg-[#F3C669] disabled:opacity-50 font-semibold inline-flex items-center gap-1.5"
                >
                  <Wrench className="w-3.5 h-3.5" aria-hidden="true" />
                  Repair Selected ({selectedItems.length})
                </button>
              )}
              {items.length > 0 && (
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => setBulkConfirmItems(items)}
                  className="min-h-[34px] px-3 rounded-lg border border-[#E5A93C]/45 text-[#E5A93C] hover:bg-[#E5A93C]/10 disabled:opacity-50 font-medium inline-flex items-center gap-1.5"
                >
                  <Wrench className="w-3.5 h-3.5" aria-hidden="true" />
                  Repair This Page ({items.length})
                </button>
              )}
              {failedItemsList.length > 0 && (
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => void executeBatchRepair(failedItemsList)}
                  className="min-h-[34px] px-3 rounded-lg border border-rose-400/40 text-rose-200 hover:bg-rose-500/15 disabled:opacity-50 font-medium inline-flex items-center gap-1.5"
                >
                  <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
                  Retry Failed ({failedItemsList.length})
                </button>
              )}
            </div>
          </div>

          {items.length === 0 ? (
            <div className="rounded-xl bg-emerald-500/8 border border-emerald-500/25 px-4 py-3 text-xs text-emerald-200 inline-flex items-center gap-2 w-full">
              <CheckCircle2 className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span>All eligible audio and video files in this filter have verified durations.</span>
            </div>
          ) : (
            <div className="overflow-x-auto rounded-xl border border-white/[0.06]">
              <table className="w-full text-left text-xs">
                <thead className="bg-[#0B0B0E] text-[10px] uppercase tracking-wider text-[#8A857B]">
                  <tr>
                    <th className="px-3 py-2.5 w-8">
                      <input
                        type="checkbox"
                        aria-label="Select all visible missing-duration files"
                        checked={items.length > 0 && selectedIds.size === items.length}
                        onChange={toggleAllVisible}
                        className="accent-[#E5A93C]"
                      />
                    </th>
                    <th className="px-3 py-2.5">Story / Episode</th>
                    <th className="px-3 py-2.5">Type</th>
                    <th className="px-3 py-2.5">Status</th>
                    <th className="px-3 py-2.5">Size</th>
                    <th className="px-3 py-2.5">Current</th>
                    <th className="px-3 py-2.5 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/[0.05]">
                  {items.map((item) => {
                    const failInfo = failedById.get(item.id);
                    const rowBusy = singleBusyId === item.id;
                    return (
                      <tr key={item.id} className="hover:bg-white/[0.02]">
                        <td className="px-3 py-2.5">
                          <input
                            type="checkbox"
                            aria-label={`Select ${item.storyTitle} ${item.category} v${item.version}`}
                            checked={selectedIds.has(item.id)}
                            onChange={() => toggleItem(item.id)}
                            className="accent-[#E5A93C]"
                          />
                        </td>
                        <td className="px-3 py-2.5 min-w-[200px]">
                          <p className="text-[#F5F3EE] font-medium truncate">
                            {item.storyTitle}
                            {item.episodeNumber ? ` — Ep ${item.episodeNumber}` : ''}
                          </p>
                          <p className="text-[10px] text-[#8A857B] truncate">
                            {item.originalFileName || item.episodeTitle || item.objectPath}
                          </p>
                          {failInfo && (
                            <p className="text-[10px] text-rose-300 mt-0.5">{failInfo.error}</p>
                          )}
                        </td>
                        <td className="px-3 py-2.5 uppercase text-[10px] text-[#C8C3B8] whitespace-nowrap">
                          {item.category} v{item.version}
                        </td>
                        <td className="px-3 py-2.5 whitespace-nowrap">
                          <span className="text-[10px] px-2 py-0.5 rounded bg-white/[0.06] text-[#D6D2C9]">
                            {item.status === 'superseded' ? 'Archived' : item.status}
                          </span>
                        </td>
                        <td className="px-3 py-2.5 tabular-nums text-[#A39E93] whitespace-nowrap">
                          {formatStorageBytes(item.sizeBytes)}
                        </td>
                        <td className="px-3 py-2.5 tabular-nums text-amber-300 whitespace-nowrap">
                          {item.durationSec !== null && item.durationSec !== undefined
                            ? formatMediaDurationShort(item.durationSec)
                            : 'Unknown'}
                        </td>
                        <td className="px-3 py-2.5 text-right whitespace-nowrap">
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleRepairOne(item)}
                            className="min-h-[30px] px-2.5 rounded-lg border border-[#E5A93C]/40 text-[#E5A93C] hover:bg-[#E5A93C]/15 disabled:opacity-50 text-[11px] font-medium inline-flex items-center gap-1"
                          >
                            {rowBusy ? (
                              <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                            ) : (
                              <Wrench className="w-3 h-3" aria-hidden="true" />
                            )}
                            Repair Duration
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {totalPages > 1 && (
            <div className="flex items-center justify-between text-xs text-[#A39E93]">
              <span className="tabular-nums">
                Page {page} of {totalPages} ({totalItems} eligible missing)
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={page <= 1 || scanning || isBusy}
                  onClick={() => void runScan({ page: page - 1 })}
                  className="min-h-[32px] px-3 rounded-lg border border-white/15 disabled:opacity-40 hover:text-white"
                >
                  Previous
                </button>
                <button
                  type="button"
                  disabled={page >= totalPages || scanning || isBusy}
                  onClick={() => void runScan({ page: page + 1 })}
                  className="min-h-[32px] px-3 rounded-lg border border-white/15 disabled:opacity-40 hover:text-white"
                >
                  Next
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Bulk Repair Confirmation Modal */}
      {bulkConfirmItems && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Confirm duration repair"
          className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4"
        >
          <div className="w-full max-w-md rounded-2xl bg-[#141418] border border-[#E5A93C]/40 p-6 space-y-4">
            <h4 className="font-display text-lg font-semibold text-[#F5F3EE]">
              Repair This Page&apos;s Missing Durations?
            </h4>
            <p className="text-xs text-[#C8C3B8] leading-relaxed">
              This will probe metadata headers (<code>preload=&quot;metadata&quot;</code>, max {REPAIR_CONCURRENCY} at a time) and save verified durations for{' '}
              <strong>{bulkConfirmItems.length}</strong> eligible audio/video file(s) from page{' '}
              <strong>{page}</strong> of <strong>{totalPages}</strong> ({totalItems} total matching missing).
            </p>
            <p className="text-[11px] text-[#9B968B]">
              Metadata-only: no files are deleted, replaced, or moved, archived versions remain archived, and existing valid durations are preserved.
            </p>
            <div className="flex items-center justify-end gap-2.5 pt-1">
              <button
                type="button"
                onClick={() => setBulkConfirmItems(null)}
                className="min-h-[38px] px-4 rounded-xl border border-white/15 text-xs text-[#D6D2C9] hover:text-white"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void executeBatchRepair(bulkConfirmItems)}
                className="min-h-[38px] px-4 rounded-xl bg-[#E5A93C] text-[#0B0B0E] hover:bg-[#F3C669] text-xs font-semibold"
              >
                Start Repair ({bulkConfirmItems.length})
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
