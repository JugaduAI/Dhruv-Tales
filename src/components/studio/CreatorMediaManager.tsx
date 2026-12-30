import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  CheckCircle2,
  ChevronRight,
  Film,
  FolderOpen,
  HardDrive,
  Headphones,
  Image as ImageIcon,
  Loader2,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import {
  deleteArchivedMediaVersions,
  fetchArchivedPreviewUrl,
  fetchCreatorStorageUsage,
  fetchMediaManager,
  formatMediaDurationShort,
  formatStorageBytes,
  recordStorageObjectDuration,
  restoreMediaVersion,
  retryMediaDeletionOperation,
  type CreatorStorageUsageResponse,
  type ManagedEpisodeFolder,
  type ManagedMediaItem,
  type ManagedStoryFolder,
  type RestoreVersionResult,
} from '../../services/media/mediaManagerClient';
import {
  isValidMediaDurationSec,
  probeMediaUrlDurationSec,
} from '../../services/media/durationProbe';
import {
  commitEpisodeMediaSelection,
  isStaleMediaConflictError,
} from '../../services/media/storageUploadClient';
import { fetchEpisodeById, fetchEpisodesPage } from '../../services/supabase/catalogService';
import type { Episode } from '../../types';
import { useLanguage } from '../../hooks/useLanguage';

interface CreatorMediaManagerProps {
  /** When true, Admin can inspect & manage media across all creators. */
  adminMode?: boolean;
  /** Optional ownerUid to scope Admin view to a single creator. */
  ownerUidFilter?: string;
  /** Fires after a successful restore so Studio/Player can sync episode media & duration immediately. */
  onVersionRestored?: (result: RestoreVersionResult) => void;
  /** Fires after deletion or restore so parent analytics/counters refresh. */
  onStorageChanged?: () => void;
}

function statusClass(status: string): string {
  switch (status) {
    case 'active':
      return 'text-emerald-300';
    case 'staged':
      return 'text-sky-300';
    case 'superseded':
      return 'text-amber-300';
    case 'pending_delete':
      return 'text-sky-300';
    case 'delete_failed':
      return 'text-rose-300';
    default:
      return 'text-[#A39E93]';
  }
}

function CategoryIcon({ category }: { category: string }) {
  if (category === 'video') return <Film className="w-4 h-4 text-[#E5A93C] shrink-0" aria-hidden="true" />;
  if (category === 'thumbnail') return <ImageIcon className="w-4 h-4 text-[#A39E93] shrink-0" aria-hidden="true" />;
  return <Headphones className="w-4 h-4 text-[#E5A93C] shrink-0" aria-hidden="true" />;
}

export const CreatorMediaManager: React.FC<CreatorMediaManagerProps> = ({
  adminMode = false,
  ownerUidFilter,
  onVersionRestored,
  onStorageChanged,
}) => {
  const { lang } = useLanguage();
  const hi = lang === 'hi';

  const [stories, setStories] = useState<ManagedStoryFolder[]>([]);
  const [items, setItems] = useState<ManagedMediaItem[]>([]);
  const [usageRes, setUsageRes] = useState<CreatorStorageUsageResponse | null>(null);
  const [phase33Ready, setPhase33Ready] = useState(true);
  const [retentionNotice, setRetentionNotice] = useState('');

  // Virtual folder navigation
  const [selectedStoryId, setSelectedStoryId] = useState<string>('');
  const [selectedEpisodeId, setSelectedEpisodeId] = useState<string>('');
  const [selectedCategory, setSelectedCategory] = useState<'all' | 'audio' | 'video' | 'thumbnail'>('all');
  const [statusFilter, setStatusFilter] = useState<
    'all' | 'active' | 'staged' | 'unassigned' | 'archived' | 'delete_failed'
  >('all');
  const [search, setSearch] = useState('');
  const [sortBy, setSortBy] = useState<'newest' | 'oldest' | 'version' | 'size'>('newest');
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [totalItems, setTotalItems] = useState(0);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [usageError, setUsageError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // Selection for bulk permanent delete of eligible archived items ONLY
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());

  // Preview modal state
  const [previewTarget, setPreviewTarget] = useState<ManagedMediaItem | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);

  // Restore confirmation modal state
  interface SlotRevisionSnapshot {
    episodeId: string;
    episodeNumber: number;
    title: string;
    revision: number | null;
    activePath: string | null;
  }
  const [restoreTarget, setRestoreTarget] = useState<ManagedMediaItem | null>(null);
  const [restoreSnapshot, setRestoreSnapshot] = useState<SlotRevisionSnapshot | null>(null);
  const [restoreLoadingRev, setRestoreLoadingRev] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [restoreConflict, setRestoreConflict] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [restoreMeasuringDur, setRestoreMeasuringDur] = useState(false);
  const [restoreDurNote, setRestoreDurNote] = useState<string | null>(null);
  const restoreFetchSeqRef = useRef(0);

  // Delete confirmation modal state
  const [deleteTargets, setDeleteTargets] = useState<ManagedMediaItem[]>([]);
  const [deleting, setDeleting] = useState(false);
  const [retryingOpId, setRetryingOpId] = useState<string | null>(null);

  // Apply unassigned staged file to episode modal state
  const [applyTarget, setApplyTarget] = useState<ManagedMediaItem | null>(null);
  const [applyEpisodes, setApplyEpisodes] = useState<Episode[]>([]);
  const [applyLoadingEps, setApplyLoadingEps] = useState(false);
  const [applyEpisodeId, setApplyEpisodeId] = useState('');
  const [applySnapshot, setApplySnapshot] = useState<SlotRevisionSnapshot | null>(null);
  const [applyLoadingRev, setApplyLoadingRev] = useState(false);
  const [applyConflict, setApplyConflict] = useState(false);
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState<string | null>(null);
  const applyFetchSeqRef = useRef(0);

  const selectedStory = useMemo(
    () => stories.find((s) => s.id === selectedStoryId) ?? null,
    [stories, selectedStoryId]
  );
  const selectedEpisode: ManagedEpisodeFolder | null = useMemo(
    () => selectedStory?.episodes.find((e) => e.id === selectedEpisodeId) ?? null,
    [selectedStory, selectedEpisodeId]
  );

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    setUsageError(null);
    try {
      const [mgr, usageResult] = await Promise.all([
        fetchMediaManager({
          ownerUid: ownerUidFilter,
          storyId: selectedStoryId || undefined,
          episodeId: selectedEpisodeId || undefined,
          category: selectedCategory,
          status: statusFilter,
          search,
          sort: sortBy,
          page,
          pageSize: 25,
        }),
        adminMode && !ownerUidFilter
          ? Promise.resolve({ ok: true as const, data: null })
          : fetchCreatorStorageUsage(ownerUidFilter)
              .then((data) => ({ ok: true as const, data }))
              .catch((err) => ({
                ok: false as const,
                error: err instanceof Error ? err.message : 'Unable to load measured storage usage.',
              })),
      ]);
      setStories(mgr.stories);
      setItems(mgr.items);
      setPage(mgr.pagination.page);
      setTotalPages(mgr.pagination.totalPages);
      setTotalItems(mgr.pagination.totalItems);
      setPhase33Ready(mgr.phase33ColumnsAvailable);
      setRetentionNotice(mgr.permanentRetentionNotice);
      if (usageResult.ok) {
        if (usageResult.data) setUsageRes(usageResult.data);
      } else {
        setUsageRes(null);
        setUsageError(usageResult.error);
      }
      setSelectedIds((prev) => {
        const next = new Set<string>();
        const eligibleIds = new Set(mgr.items.filter((i) => i.canDelete).map((i) => i.id));
        for (const id of prev) {
          if (eligibleIds.has(id)) next.add(id);
        }
        return next;
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load media manager.');
    } finally {
      setLoading(false);
    }
  }, [ownerUidFilter, selectedStoryId, selectedEpisodeId, selectedCategory, statusFilter, search, sortBy, page, adminMode]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const openPreview = async (item: ManagedMediaItem) => {
    setPreviewTarget(item);
    setPreviewLoading(true);
    setPreviewUrl(null);
    setPreviewError(null);
    try {
      const res = await fetchArchivedPreviewUrl(item.id);
      setPreviewUrl(res.url);
    } catch (err) {
      setPreviewError(err instanceof Error ? err.message : 'Unable to load private preview.');
    } finally {
      setPreviewLoading(false);
    }
  };

  const closePreview = () => {
    setPreviewTarget(null);
    setPreviewUrl(null);
    setPreviewError(null);
  };

  const extractSlotSnapshot = (ep: Episode, category: string): SlotRevisionSnapshot => {
    if (category === 'video') {
      const rev =
        typeof ep.videoMediaRevision === 'number' &&
        Number.isInteger(ep.videoMediaRevision) &&
        ep.videoMediaRevision >= 0
          ? ep.videoMediaRevision
          : null;
      return {
        episodeId: ep.id,
        episodeNumber: ep.episodeNumber,
        title: ep.title,
        revision: rev,
        activePath: ep.videoMediaRef?.provider === 's3' ? ep.videoMediaRef.id : null,
      };
    }
    const rev =
      typeof ep.audioMediaRevision === 'number' &&
      Number.isInteger(ep.audioMediaRevision) &&
      ep.audioMediaRevision >= 0
        ? ep.audioMediaRevision
        : null;
    const activeAudio =
      ep.audioRef?.provider === 's3'
        ? ep.audioRef.id
        : ep.mediaRef?.provider === 's3' && ep.mediaRef.type === 'audio'
          ? ep.mediaRef.id
          : null;
    return {
      episodeId: ep.id,
      episodeNumber: ep.episodeNumber,
      title: ep.title,
      revision: rev,
      activePath: activeAudio,
    };
  };

  const fetchRestoreRevisionSnapshot = async (item: ManagedMediaItem) => {
    if (!item.episodeId) {
      setRestoreSnapshot(null);
      setRestoreLoadingRev(false);
      setRestoreError('This media item is not linked to an active episode.');
      return;
    }
    const seq = ++restoreFetchSeqRef.current;
    setRestoreSnapshot(null);
    setRestoreLoadingRev(true);
    setRestoreError(null);
    setRestoreConflict(false);
    try {
      const ep = await fetchEpisodeById(item.episodeId, { forceRefresh: true });
      if (seq !== restoreFetchSeqRef.current) return;
      if (!ep) {
        setRestoreError('Linked episode was not found or may have been deleted.');
        return;
      }
      const snap = extractSlotSnapshot(ep, item.category);
      if (snap.revision === null) {
        setRestoreError('Authoritative media revision could not be loaded. Click Refresh Latest to try again.');
        return;
      }
      setRestoreSnapshot(snap);
    } catch (err) {
      if (seq !== restoreFetchSeqRef.current) return;
      setRestoreError(err instanceof Error ? err.message : 'Unable to load current episode revision.');
    } finally {
      if (seq === restoreFetchSeqRef.current) {
        setRestoreLoadingRev(false);
      }
    }
  };

  const openRestoreModal = (item: ManagedMediaItem) => {
    setRestoreTarget(item);
    setRestoreDurNote(null);
    void fetchRestoreRevisionSnapshot(item);
  };

  const closeRestoreModal = () => {
    restoreFetchSeqRef.current += 1;
    setRestoreTarget(null);
    setRestoreSnapshot(null);
    setRestoreLoadingRev(false);
    setRestoreMeasuringDur(false);
    setRestoreDurNote(null);
    setRestoreError(null);
    setRestoreConflict(false);
  };

  const isBlockingDurationSaveError = (err: unknown): boolean => {
    if (!err || typeof err !== 'object') return false;
    const status = (err as { status?: unknown }).status;
    return status === 400 || status === 401 || status === 403 || status === 404 || status === 409;
  };

  const measureRestoreTargetDuration = async (
    item: ManagedMediaItem
  ): Promise<{
    measuredSec: number | null;
    conflictError?: unknown;
    blockingError?: unknown;
    warning?: string;
  }> => {
    if (
      (item.category !== 'audio' && item.category !== 'video') ||
      isValidMediaDurationSec(item.durationSec)
    ) {
      return { measuredSec: isValidMediaDurationSec(item.durationSec) ? item.durationSec : null };
    }
    try {
      const preview = await fetchArchivedPreviewUrl(item.id);
      const probed = await probeMediaUrlDurationSec(preview.url, item.category, {
        timeoutMs: 8_000,
      });
      if (!probed.ok) {
        return {
          measuredSec: null,
          warning: `Duration could not be verified before restore (${probed.message}).`,
        };
      }
      await recordStorageObjectDuration({
        storageObjectId: item.id,
        durationSec: probed.durationSec,
        force: false,
        expectedEpisodeId: item.episodeId ?? null,
        expectedEpisodeIdSet: true,
        expectedStatus: item.status,
        expectedCategory: item.category,
        expectedStoryId: item.storyId,
      });
      return { measuredSec: probed.durationSec };
    } catch (err) {
      if (isStaleMediaConflictError(err)) {
        return { measuredSec: null, conflictError: err };
      }
      if (isBlockingDurationSaveError(err)) {
        return { measuredSec: null, blockingError: err };
      }
      return {
        measuredSec: null,
        warning:
          err instanceof Error
            ? `Duration could not be measured before restore: ${err.message}`
            : 'Duration could not be measured before restore.',
      };
    }
  };

  const handleMeasureDurationInModal = async () => {
    if (!restoreTarget) return;
    setRestoreMeasuringDur(true);
    setRestoreDurNote(null);
    setRestoreError(null);
    try {
      const res = await measureRestoreTargetDuration(restoreTarget);
      if (res.conflictError) {
        setRestoreConflict(true);
        setRestoreError(
          "This episode's media has changed since you opened this confirmation. Review the latest version before applying your selection."
        );
        return;
      }
      if (res.blockingError) {
        setRestoreError(
          res.blockingError instanceof Error
            ? res.blockingError.message
            : 'Unable to save verified duration for this archived file.'
        );
        return;
      }
      if (res.measuredSec !== null) {
        setRestoreTarget((prev) =>
          prev && prev.id === restoreTarget.id ? { ...prev, durationSec: res.measuredSec } : prev
        );
        setRestoreDurNote(`Verified duration: ${formatMediaDurationShort(res.measuredSec)}.`);
      } else if (res.warning) {
        setRestoreDurNote(res.warning);
      }
    } finally {
      setRestoreMeasuringDur(false);
    }
  };

  const handleConfirmRestore = async () => {
    if (!restoreTarget || !restoreSnapshot || restoreSnapshot.revision === null) return;
    // Capture the original OCC snapshot explicitly — never silently refresh it.
    const lockedRevision = restoreSnapshot.revision;
    const lockedActivePath = restoreSnapshot.activePath;
    setRestoring(true);
    setRestoreError(null);
    setRestoreConflict(false);
    setNotice(null);
    try {
      let durWarning: string | undefined;
      if (
        (restoreTarget.category === 'audio' || restoreTarget.category === 'video') &&
        !isValidMediaDurationSec(restoreTarget.durationSec)
      ) {
        const pre = await measureRestoreTargetDuration(restoreTarget);
        if (pre.conflictError) {
          throw pre.conflictError;
        }
        if (pre.blockingError) {
          throw pre.blockingError;
        }
        durWarning = pre.warning;
      }

      const res = await restoreMediaVersion(restoreTarget.id, {
        expectedRevision: lockedRevision,
        expectedActivePath: lockedActivePath,
      });
      setNotice({
        type: 'success',
        text: durWarning
          ? `Restored ${restoreTarget.friendlyName}. The previous version is safely archived. Note: duration is currently unknown until playback loads metadata (${durWarning}).`
          : hi
            ? `संस्करण v${res.version} सफलतापूर्वक सक्रिय किया गया। पुराना संस्करण सुरक्षित रूप से संग्रहीत है।`
            : `Restored ${restoreTarget.friendlyName}. The previous version is safely archived and untouched.`,
      });
      closeRestoreModal();
      onVersionRestored?.(res);
      onStorageChanged?.();
      await loadAll();
    } catch (err) {
      if (isStaleMediaConflictError(err)) {
        setRestoreConflict(true);
        setRestoreError(
          "This episode's media has changed since you opened this confirmation. Review the latest version before applying your selection."
        );
      } else {
        setRestoreError(err instanceof Error ? err.message : 'Unable to restore this version.');
      }
    } finally {
      setRestoring(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (deleteTargets.length === 0) return;
    setDeleting(true);
    setNotice(null);
    try {
      const ids = deleteTargets.map((d) => d.id);
      const res = await deleteArchivedMediaVersions(ids);
      setDeleteTargets([]);
      setSelectedIds(new Set());

      if (res.failedCount === 0 && res.skippedCount === 0) {
        setNotice({
          type: 'success',
          text:
            res.succeededCount === 1
              ? `Permanently deleted 1 archived file (${formatStorageBytes(res.freedBytes)} freed).`
              : `Permanently deleted ${res.succeededCount} archived files (${formatStorageBytes(res.freedBytes)} freed).`,
        });
      } else {
        const firstErr =
          res.results.find((r) => !r.ok)?.error || 'Some files could not be deleted or were skipped.';
        setNotice({
          type: 'error',
          text: `Deleted ${res.succeededCount}, failed ${res.failedCount}, skipped ${res.skippedCount}. ${firstErr}`,
        });
      }
      onStorageChanged?.();
      await loadAll();
    } catch (err) {
      setNotice({
        type: 'error',
        text: err instanceof Error ? err.message : 'Permanent deletion failed.',
      });
    } finally {
      setDeleting(false);
    }
  };

  const handleRetryOp = async (operationId: string) => {
    setRetryingOpId(operationId);
    setNotice(null);
    try {
      await retryMediaDeletionOperation(operationId);
      setNotice({
        type: 'success',
        text: 'Deletion operation recovered and finalized successfully.',
      });
      onStorageChanged?.();
      await loadAll();
    } catch (err) {
      setNotice({
        type: 'error',
        text: err instanceof Error ? err.message : 'Retry failed.',
      });
    } finally {
      setRetryingOpId(null);
    }
  };

  const fetchApplyRevisionSnapshot = async (episodeId: string, category: string) => {
    const seq = ++applyFetchSeqRef.current;
    setApplySnapshot(null);
    setApplyLoadingRev(true);
    setApplyError(null);
    setApplyConflict(false);
    try {
      const ep = await fetchEpisodeById(episodeId, { forceRefresh: true });
      if (seq !== applyFetchSeqRef.current) return;
      if (!ep) {
        setApplyError('Selected episode was not found or may have been deleted.');
        return;
      }
      const snap = extractSlotSnapshot(ep, category);
      if (snap.revision === null) {
        setApplyError('Authoritative media revision could not be loaded. Click Refresh Latest to try again.');
        return;
      }
      setApplySnapshot(snap);
    } catch (err) {
      if (seq !== applyFetchSeqRef.current) return;
      setApplyError(err instanceof Error ? err.message : 'Unable to load current episode revision.');
    } finally {
      if (seq === applyFetchSeqRef.current) {
        setApplyLoadingRev(false);
      }
    }
  };

  const closeApplyModal = () => {
    applyFetchSeqRef.current += 1;
    setApplyTarget(null);
    setApplyEpisodeId('');
    setApplySnapshot(null);
    setApplyLoadingRev(false);
    setApplyError(null);
    setApplyConflict(false);
    setApplyEpisodes([]);
  };

  const openApplyToEpisode = async (item: ManagedMediaItem) => {
    const seq = ++applyFetchSeqRef.current;
    setApplyTarget(item);
    setApplyEpisodeId('');
    setApplySnapshot(null);
    setApplyLoadingRev(false);
    setApplyConflict(false);
    setApplyError(null);
    setApplyEpisodes([]);
    setApplyLoadingEps(true);
    try {
      const res = await fetchEpisodesPage({
        storyId: item.storyId,
        page: 1,
        pageSize: 100,
        includeDeleted: false,
        forceRefresh: true,
      });
      if (seq !== applyFetchSeqRef.current) return;
      setApplyEpisodes(res.episodes);
      if (res.episodes.length > 0) {
        const firstId = res.episodes[0].id;
        setApplyEpisodeId(firstId);
        void fetchApplyRevisionSnapshot(firstId, item.category);
      }
    } catch (err) {
      if (seq !== applyFetchSeqRef.current) return;
      setApplyError(err instanceof Error ? err.message : 'Unable to load episodes for this story.');
    } finally {
      if (seq === applyFetchSeqRef.current) {
        setApplyLoadingEps(false);
      }
    }
  };

  const handleApplyEpisodeChange = (nextEpisodeId: string) => {
    setApplyEpisodeId(nextEpisodeId);
    setApplySnapshot(null);
    setApplyConflict(false);
    setApplyError(null);
    if (!nextEpisodeId || !applyTarget) return;
    void fetchApplyRevisionSnapshot(nextEpisodeId, applyTarget.category);
  };

  const handleConfirmApplyToEpisode = async () => {
    if (!applyTarget || !applyEpisodeId || !applySnapshot || applySnapshot.revision === null) return;
    if (applySnapshot.episodeId !== applyEpisodeId) return;
    setApplying(true);
    setApplyError(null);
    setApplyConflict(false);
    setNotice(null);
    try {
      await commitEpisodeMediaSelection({
        storyId: applyTarget.storyId,
        episodeId: applySnapshot.episodeId,
        audioStorageObjectId: applyTarget.category === 'audio' ? applyTarget.id : null,
        videoStorageObjectId: applyTarget.category === 'video' ? applyTarget.id : null,
        audioDurationSec: applyTarget.category === 'audio' ? applyTarget.durationSec : null,
        videoDurationSec: applyTarget.category === 'video' ? applyTarget.durationSec : null,
        expectedAudioRevision:
          applyTarget.category === 'audio' ? applySnapshot.revision : null,
        expectedVideoRevision:
          applyTarget.category === 'video' ? applySnapshot.revision : null,
        expectedAudioPath:
          applyTarget.category === 'audio' ? applySnapshot.activePath : undefined,
        expectedVideoPath:
          applyTarget.category === 'video' ? applySnapshot.activePath : undefined,
      });
      setNotice({
        type: 'success',
        text: `Applied ${applyTarget.friendlyName} to Episode ${applySnapshot.episodeNumber}. Any previous active version is safely archived.`,
      });
      closeApplyModal();
      onStorageChanged?.();
      await loadAll();
    } catch (err) {
      if (isStaleMediaConflictError(err)) {
        setApplyConflict(true);
        setApplyError(
          "This episode's media has changed since you opened this confirmation. Review the latest version before applying your selection."
        );
      } else {
        setApplyError(err instanceof Error ? err.message : 'Unable to apply staged file to episode.');
      }
    } finally {
      setApplying(false);
    }
  };

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const eligibleOnPage = useMemo(() => items.filter((i) => i.canDelete), [items]);
  const allEligibleSelected =
    eligibleOnPage.length > 0 && eligibleOnPage.every((i) => selectedIds.has(i.id));

  const toggleSelectAllEligible = () => {
    if (allEligibleSelected) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(eligibleOnPage.map((i) => i.id)));
    }
  };

  const selectedItems = useMemo(
    () => items.filter((i) => selectedIds.has(i.id) && i.canDelete),
    [items, selectedIds]
  );

  const estimatedDeleteBytes = useMemo(
    () => deleteTargets.reduce((sum, i) => sum + (i.sizeBytes && i.sizeBytes > 0 ? i.sizeBytes : 0), 0),
    [deleteTargets]
  );

  const navigateRoot = () => {
    setSelectedStoryId('');
    setSelectedEpisodeId('');
    setSelectedCategory('all');
    setPage(1);
  };

  const navigateStory = (storyId: string) => {
    setSelectedStoryId(storyId);
    setSelectedEpisodeId('');
    setPage(1);
  };

  const navigateEpisode = (episodeId: string) => {
    setSelectedEpisodeId(episodeId);
    setPage(1);
  };

  return (
    <section data-testid={adminMode ? 'admin-media-manager' : 'creator-media-manager'} className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h2 className="font-display text-2xl font-semibold text-[#F5F3EE] inline-flex items-center gap-2.5">
            <HardDrive className="w-6 h-6 text-[#E5A93C]" aria-hidden="true" />
            {hi ? 'मीडिया मैनेजर और संस्करण इतिहास' : adminMode ? 'Platform Media & Version Manager' : 'Media Manager & Version History'}
          </h2>
          <p className="text-xs text-[#A39E93] max-w-2xl">
            {retentionNotice ||
              'Active and archived media versions stay safely stored and are never auto-deleted. Preview, restore, or manually remove archived files anytime.'}
          </p>
        </div>
        <button
          type="button"
          onClick={() => void loadAll()}
          disabled={loading}
          className="min-h-[40px] px-4 rounded-xl bg-[#141418] border border-white/15 text-xs font-medium text-[#F5F3EE] hover:border-[#E5A93C]/50 inline-flex items-center gap-2 whitespace-nowrap shrink-0"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
          {hi ? 'रीफ़्रेश' : 'Refresh'}
        </button>
      </div>

      {/* Creator Actual Storage Usage Overview — STRICTLY ZERO QUOTAS / LIMITS / BARS */}
      {!adminMode && usageRes && (
        <div
          data-testid="creator-storage-usage-panel"
          className="rounded-2xl bg-[#141418] border border-white/[0.08] p-5 space-y-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.07] pb-3">
            <div className="space-y-0.5">
              <h3 className="text-sm font-semibold text-[#F5F3EE] inline-flex items-center gap-2">
                <ShieldCheck className="w-4 h-4 text-[#E5A93C]" aria-hidden="true" />
                {hi ? 'वास्तविक स्टोरेज उपयोग' : 'Measured Storage Usage'}
              </h3>
              <p className="text-[11px] text-[#9B968B]">
                {hi
                  ? 'केवल वास्तविक सहेजे गए मीडिया का कुल आकार दिखाया गया है।'
                  : 'Actual measured space used by your stored audio, video, and cover files.'}
              </p>
            </div>
            {usageRes.usage.archivedFileCount > 0 && (
              <button
                type="button"
                onClick={() => {
                  setStatusFilter('archived');
                  setPage(1);
                }}
                className="min-h-[36px] px-3 rounded-lg bg-[#E5A93C]/12 border border-[#E5A93C]/35 text-[#F3C669] hover:bg-[#E5A93C]/20 text-xs font-medium whitespace-nowrap shrink-0"
              >
                {hi ? 'संग्रहीत फ़ाइलें देखें' : `Manage Archived (${usageRes.usage.archivedFileCount})`}
              </button>
            )}
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-4 tabular-nums">
            <div className="space-y-0.5">
              <p className="text-[11px] text-[#A39E93]">{hi ? 'कुल उपयोग' : 'Total Used'}</p>
              <p className="font-display text-lg font-semibold text-[#F5F3EE]">
                {formatStorageBytes(usageRes.usage.totalUsedBytes)}
              </p>
            </div>
            <div className="space-y-0.5">
              <p className="text-[11px] text-[#A39E93]">{hi ? 'सक्रिय ऑडियो' : 'Active Audio'}</p>
              <p className="font-display text-lg font-semibold text-emerald-300">
                {formatStorageBytes(usageRes.usage.activeAudioBytes)}
              </p>
            </div>
            <div className="space-y-0.5">
              <p className="text-[11px] text-[#A39E93]">{hi ? 'सक्रिय वीडियो' : 'Active Video'}</p>
              <p className="font-display text-lg font-semibold text-emerald-300">
                {formatStorageBytes(usageRes.usage.activeVideoBytes)}
              </p>
            </div>
            <div className="space-y-0.5">
              <p className="text-[11px] text-[#A39E93]">{hi ? 'संग्रहीत ऑडियो' : 'Archived Audio'}</p>
              <p className="font-display text-lg font-semibold text-amber-300">
                {formatStorageBytes(usageRes.usage.archivedAudioBytes)}
              </p>
            </div>
            <div className="space-y-0.5">
              <p className="text-[11px] text-[#A39E93]">{hi ? 'संग्रहीत वीडियो' : 'Archived Video'}</p>
              <p className="font-display text-lg font-semibold text-amber-300">
                {formatStorageBytes(usageRes.usage.archivedVideoBytes)}
              </p>
            </div>
            <div className="space-y-0.5">
              <p className="text-[11px] text-[#A39E93]">{hi ? 'खाली करने योग्य' : 'Reclaimable Archived'}</p>
              <p className="font-display text-lg font-semibold text-[#F3C669]">
                {formatStorageBytes(usageRes.usage.reclaimableArchivedBytes)}
              </p>
            </div>
          </div>

          {usageRes.usage.missingSizeCount > 0 && (
            <p className="text-[11px] text-amber-300/90 flex items-center gap-1.5">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              {usageRes.usage.missingSizeCount} file(s) have incomplete size metadata and are shown honestly without estimated values.
            </p>
          )}

          {(usageRes.usage.stagedFileCount ?? 0) > 0 && (
            <p className="text-[11px] text-sky-300 flex items-center gap-1.5 tabular-nums">
              <Archive className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              {usageRes.usage.stagedFileCount} staged file(s) ({formatStorageBytes(usageRes.usage.stagedBytes ?? 0)}) are waiting for Episode Save and remain safely preserved.
            </p>
          )}

          {(usageRes.usage.needsReconciliationCount ?? 0) > 0 && (
            <p className="text-[11px] text-amber-300 flex items-center gap-1.5 tabular-nums">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              {usageRes.usage.needsReconciliationCount} file(s) need link reconciliation before restoring. Ask an Admin to review Media Reconciliation.
            </p>
          )}

          {usageRes.usage.pendingDeletionCount > 0 && (
            <p className="text-[11px] text-sky-300 flex items-center gap-1.5 tabular-nums">
              <Loader2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              {usageRes.usage.pendingDeletionCount} file(s) ({formatStorageBytes(usageRes.usage.pendingDeletionBytes)}) remain counted until permanent removal is verified.
            </p>
          )}

          {usageRes.pendingOrFailedOperations.length > 0 && (
            <div className="border-t border-white/[0.07] pt-3 space-y-2">
              <p className="text-xs font-medium text-rose-200">
                Pending or Failed Manual Deletions
              </p>
              {usageRes.pendingOrFailedOperations.slice(0, 5).map((op) => (
                <div
                  key={op.id}
                  className="flex flex-wrap items-center justify-between gap-2 text-xs py-1.5 border-b border-white/[0.04] last:border-b-0"
                >
                  <span className="text-[#D6D2C9] tabular-nums">
                    {op.category === 'video' ? 'Video' : 'Audio'} v{op.version} · {formatStorageBytes(op.sizeBytes)} ·{' '}
                    <span className="text-rose-300">{op.errorMessage || op.status}</span>
                  </span>
                  <button
                    type="button"
                    disabled={retryingOpId === op.id}
                    onClick={() => void handleRetryOp(op.id)}
                    className="min-h-[32px] px-3 rounded-lg border border-amber-400/40 text-amber-200 hover:bg-amber-500/15 disabled:opacity-50 text-[11px] font-medium inline-flex items-center gap-1 whitespace-nowrap shrink-0"
                  >
                    {retryingOpId === op.id ? <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" /> : <RefreshCw className="w-3 h-3" aria-hidden="true" />}
                    Retry
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {!adminMode && usageError && (
        <div
          role="alert"
          data-testid="creator-storage-usage-error"
          className="rounded-xl bg-amber-500/10 border border-amber-400/35 px-4 py-3 text-xs text-amber-200 flex flex-wrap items-center justify-between gap-3"
        >
          <div className="flex items-start gap-2 min-w-0">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
            <span>Measured storage usage is temporarily unavailable: {usageError}</span>
          </div>
          <button
            type="button"
            onClick={() => void loadAll()}
            className="min-h-[32px] px-3 rounded-lg border border-amber-400/40 text-amber-100 hover:bg-amber-500/15 text-xs font-medium whitespace-nowrap shrink-0"
          >
            Retry
          </button>
        </div>
      )}

      {!phase33Ready && (
        <div className="rounded-xl bg-amber-500/10 border border-amber-400/35 px-4 py-3 text-xs text-amber-200 flex items-start gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
          <span>
            Enhanced version history and safe restore/delete features will unlock fully once the Phase 3.3 database migration is applied.
          </span>
        </div>
      )}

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

      {/* Breadcrumbs & Virtual Folder Browser */}
      <div className="rounded-2xl bg-[#141418] border border-white/[0.08] p-5 space-y-4">
        <nav aria-label="Media folder path" className="flex flex-wrap items-center gap-1.5 text-xs">
          <button
            type="button"
            onClick={navigateRoot}
            className={`hover:text-[#F3C669] inline-flex items-center gap-1 ${
              !selectedStoryId ? 'text-[#F5F3EE] font-semibold' : 'text-[#A39E93]'
            }`}
          >
            <FolderOpen className="w-3.5 h-3.5" aria-hidden="true" />
            {adminMode ? 'All Stories' : 'My Stories'}
          </button>
          {selectedStory && (
            <>
              <ChevronRight className="w-3.5 h-3.5 text-[#66625B]" aria-hidden="true" />
              <button
                type="button"
                onClick={() => navigateStory(selectedStory.id)}
                className={`hover:text-[#F3C669] ${
                  !selectedEpisodeId ? 'text-[#F5F3EE] font-semibold' : 'text-[#A39E93]'
                }`}
              >
                {selectedStory.title}
              </button>
            </>
          )}
          {selectedEpisode && (
            <>
              <ChevronRight className="w-3.5 h-3.5 text-[#66625B]" aria-hidden="true" />
              <span className="text-[#F5F3EE] font-semibold">
                Ep {selectedEpisode.episodeNumber}: {selectedEpisode.title}
              </span>
            </>
          )}
          {selectedCategory !== 'all' && (
            <>
              <ChevronRight className="w-3.5 h-3.5 text-[#66625B]" aria-hidden="true" />
              <span className="text-[#E5A93C] font-medium capitalize">{selectedCategory}</span>
            </>
          )}
        </nav>

        {/* Story Folder Chips when at root */}
        {!selectedStoryId && stories.length > 0 && (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5 pt-1">
            {stories.map((st) => (
              <button
                key={st.id}
                type="button"
                onClick={() => navigateStory(st.id)}
                className="text-left rounded-xl bg-[#0B0B0E] border border-white/[0.07] hover:border-[#E5A93C]/45 px-3.5 py-3 transition-colors space-y-1"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-[#F5F3EE] truncate">{st.title}</span>
                  <FolderOpen className="w-3.5 h-3.5 text-[#E5A93C] shrink-0" aria-hidden="true" />
                </div>
                <p className="text-[11px] text-[#9B968B] tabular-nums">
                  {st.episodeCount} ep · {st.fileCount} files · {formatStorageBytes(st.totalBytes)}
                  {st.archivedCount > 0 ? ` · ${st.archivedCount} archived` : ''}
                  {adminMode ? ` · ${st.ownerLabel}` : ''}
                </p>
              </button>
            ))}
          </div>
        )}

        {/* Episode Folder Chips when inside a story */}
        {selectedStory && !selectedEpisodeId && selectedStory.episodes.length > 0 && (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5 pt-1">
            {selectedStory.episodes.map((ep) => (
              <button
                key={ep.id}
                type="button"
                onClick={() => navigateEpisode(ep.id)}
                className="text-left rounded-xl bg-[#0B0B0E] border border-white/[0.07] hover:border-[#E5A93C]/45 px-3.5 py-3 transition-colors space-y-1"
              >
                <span className="text-xs font-semibold text-[#F5F3EE] block truncate">
                  Ep {ep.episodeNumber}: {ep.title}
                </span>
                <p className="text-[11px] text-[#9B968B] tabular-nums">
                  {ep.audioCount} audio · {ep.videoCount} video · {formatStorageBytes(ep.totalBytes)}
                  {ep.archivedCount > 0 ? ` · ${ep.archivedCount} archived` : ''}
                </p>
              </button>
            ))}
          </div>
        )}

        {/* Search, Filter & Sort Toolbar */}
        <div className="flex flex-wrap items-center gap-2.5 pt-2 border-t border-white/[0.07]">
          <div className="relative flex-1 min-w-[180px]">
            <Search className="w-3.5 h-3.5 text-[#7E7970] absolute left-3 top-1/2 -translate-y-1/2" aria-hidden="true" />
            <input
              type="search"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(1);
              }}
              placeholder={hi ? 'फ़ाइल, कहानी या एपिसोड खोजें…' : 'Search files, stories, episodes…'}
              className="w-full h-10 pl-9 pr-3 rounded-lg bg-[#0B0B0E] border border-white/12 text-xs text-[#F5F3EE] placeholder:text-[#66625B] focus:outline-none focus:border-[#E5A93C]"
            />
          </div>

          <select
            aria-label="Filter media type"
            value={selectedCategory}
            onChange={(e) => {
              setSelectedCategory(e.target.value as 'all' | 'audio' | 'video' | 'thumbnail');
              setPage(1);
            }}
            className="h-10 px-3 rounded-lg bg-[#0B0B0E] border border-white/12 text-xs text-[#F5F3EE]"
          >
            <option value="all">All Types</option>
            <option value="audio">Audio</option>
            <option value="video">Video</option>
            <option value="thumbnail">Covers</option>
          </select>

          <select
            aria-label="Filter status"
            value={statusFilter}
            onChange={(e) => {
              setStatusFilter(
                e.target.value as
                  | 'all'
                  | 'active'
                  | 'staged'
                  | 'unassigned'
                  | 'archived'
                  | 'delete_failed'
              );
              setPage(1);
            }}
            className="h-10 px-3 rounded-lg bg-[#0B0B0E] border border-white/12 text-xs text-[#F5F3EE]"
          >
            <option value="all">All Statuses</option>
            <option value="active">Active</option>
            <option value="staged">Pending Save</option>
            <option value="unassigned">Pending Uploads / Unassigned</option>
            <option value="archived">Archived</option>
            <option value="delete_failed">Delete Failed</option>
          </select>

          <select
            aria-label="Sort versions"
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value as 'newest' | 'oldest' | 'version' | 'size')}
            className="h-10 px-3 rounded-lg bg-[#0B0B0E] border border-white/12 text-xs text-[#F5F3EE]"
          >
            <option value="newest">Newest First</option>
            <option value="oldest">Oldest First</option>
            <option value="version">Highest Version</option>
            <option value="size">Largest Size</option>
          </select>
        </div>

        {/* Bulk Delete Action Bar */}
        {selectedItems.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-rose-500/10 border border-rose-500/35 px-4 py-2.5 text-xs">
            <span className="text-rose-100 tabular-nums">
              {selectedItems.length} archived file(s) selected · Est.{' '}
              {formatStorageBytes(
                selectedItems.reduce((s, i) => s + (i.sizeBytes && i.sizeBytes > 0 ? i.sizeBytes : 0), 0)
              )}{' '}
              to free
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setSelectedIds(new Set())}
                className="min-h-[34px] px-3 rounded-lg border border-white/15 text-[#D6D2C9] hover:text-white whitespace-nowrap shrink-0"
              >
                Clear
              </button>
              <button
                type="button"
                onClick={() => setDeleteTargets(selectedItems)}
                className="min-h-[34px] px-3 rounded-lg bg-rose-500 text-white hover:bg-rose-400 font-semibold inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
              >
                <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                Delete Selected
              </button>
            </div>
          </div>
        )}

        {/* Version History Data Grid */}
        {loading ? (
          <div className="py-12 flex items-center justify-center gap-2 text-xs text-[#A39E93]">
            <Loader2 className="w-4 h-4 animate-spin text-[#E5A93C]" aria-hidden="true" />
            Loading media versions…
          </div>
        ) : items.length === 0 ? (
          <div className="py-12 text-center space-y-1.5">
            <Archive className="w-7 h-7 text-[#66625B] mx-auto" aria-hidden="true" />
            <p className="text-sm font-medium text-[#F5F3EE]">No media versions found</p>
            <p className="text-xs text-[#9B968B]">
              Uploaded audio, video, and cover versions will appear here as soon as you save episodes.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-white/[0.08] text-[11px] text-[#9B968B]">
                  <th className="py-2.5 pr-2 w-8">
                    <input
                      type="checkbox"
                      aria-label="Select all deletable archived files"
                      checked={allEligibleSelected}
                      disabled={eligibleOnPage.length === 0}
                      onChange={toggleSelectAllEligible}
                      className="w-3.5 h-3.5 accent-[#E5A93C]"
                    />
                  </th>
                  <th className="py-2.5 px-2 font-medium">File</th>
                  {adminMode && <th className="py-2.5 px-2 font-medium">Creator</th>}
                  <th className="py-2.5 px-2 font-medium">Story / Episode</th>
                  <th className="py-2.5 px-2 font-medium text-right">Version</th>
                  <th className="py-2.5 px-2 font-medium text-right">Size</th>
                  <th className="py-2.5 px-2 font-medium text-right">Duration</th>
                  <th className="py-2.5 px-2 font-medium">Uploaded</th>
                  <th className="py-2.5 px-2 font-medium">Status</th>
                  <th className="py-2.5 pl-2 font-medium text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/[0.05] tabular-nums">
                {items.map((item) => (
                  <tr key={item.id} className="hover:bg-white/[0.025] transition-colors">
                    <td className="py-3 pr-2">
                      <input
                        type="checkbox"
                        aria-label={`Select ${item.friendlyName}`}
                        disabled={!item.canDelete}
                        checked={selectedIds.has(item.id)}
                        onChange={() => toggleSelect(item.id)}
                        className="w-3.5 h-3.5 accent-[#E5A93C] disabled:opacity-30"
                      />
                    </td>
                    <td className="py-3 px-2 max-w-[240px]">
                      <div className="flex items-center gap-2 min-w-0">
                        <CategoryIcon category={item.category} />
                        <span className="font-medium text-[#F5F3EE] truncate" title={item.friendlyName}>
                          {item.friendlyName}
                        </span>
                      </div>
                    </td>
                    {adminMode && (
                      <td className="py-3 px-2 text-[#C8C3B8] whitespace-nowrap">{item.ownerLabel}</td>
                    )}
                    <td className="py-3 px-2 text-[#A39E93] max-w-[220px] truncate">
                      {item.storyTitle}
                      {item.episodeNumber ? ` · Ep ${item.episodeNumber}` : ''}
                    </td>
                    <td className="py-3 px-2 text-right font-mono text-[#D6D2C9]">v{item.version}</td>
                    <td className="py-3 px-2 text-right text-[#D6D2C9] whitespace-nowrap">
                      {formatStorageBytes(item.sizeBytes)}
                    </td>
                    <td className="py-3 px-2 text-right font-mono text-[#A39E93] whitespace-nowrap">
                      {formatMediaDurationShort(item.durationSec)}
                    </td>
                    <td className="py-3 px-2 text-[#9B968B] whitespace-nowrap">
                      {item.createdAt ? new Date(item.createdAt).toLocaleDateString() : '—'}
                    </td>
                    <td className="py-3 px-2 whitespace-nowrap">
                      <div className="space-y-0.5">
                        <span className={`font-medium ${statusClass(item.status)}`}>
                          {item.statusLabel}
                        </span>
                        {item.needsReconciliation && (
                          <span
                            className="block text-[10px] text-amber-300"
                            title={item.reconciliationNote || 'Needs episode link reconciliation before restoring'}
                          >
                            Needs Reconciliation
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="py-3 pl-2">
                      <div className="flex items-center justify-end gap-1.5">
                        {item.canPreview && (
                          <button
                            type="button"
                            onClick={() => void openPreview(item)}
                            className="min-h-[32px] px-2.5 rounded-lg border border-white/15 text-[#F5F3EE] hover:border-[#E5A93C]/50 inline-flex items-center gap-1 whitespace-nowrap shrink-0"
                          >
                            <Play className="w-3 h-3" aria-hidden="true" />
                            Preview
                          </button>
                        )}
                        {item.canRestore && (
                          <button
                            type="button"
                            onClick={() => openRestoreModal(item)}
                            className="min-h-[32px] px-2.5 rounded-lg border border-[#E5A93C]/45 text-[#F3C669] hover:bg-[#E5A93C]/15 inline-flex items-center gap-1 whitespace-nowrap shrink-0"
                          >
                            <RotateCcw className="w-3 h-3" aria-hidden="true" />
                            Restore
                          </button>
                        )}
                        {item.status === 'staged' &&
                          !item.episodeId &&
                          (item.category === 'audio' || item.category === 'video') && (
                            <button
                              type="button"
                              onClick={() => void openApplyToEpisode(item)}
                              className="min-h-[32px] px-2.5 rounded-lg border border-sky-400/45 text-sky-200 hover:bg-sky-500/15 inline-flex items-center gap-1 whitespace-nowrap shrink-0"
                            >
                              Apply to Episode
                            </button>
                          )}
                        {item.canDelete && (
                          <button
                            type="button"
                            onClick={() => setDeleteTargets([item])}
                            className="min-h-[32px] px-2.5 rounded-lg border border-rose-500/35 text-rose-300 hover:bg-rose-500/15 inline-flex items-center gap-1 whitespace-nowrap shrink-0"
                          >
                            <Trash2 className="w-3 h-3" aria-hidden="true" />
                            Delete
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {/* Pagination */}
        {totalPages > 1 && (
          <div className="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-white/[0.07] text-xs text-[#A39E93] tabular-nums">
            <span>
              Page {page} of {totalPages} · {totalItems} version(s)
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={page <= 1 || loading}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                className="min-h-[34px] px-3 rounded-lg border border-white/15 text-[#F5F3EE] disabled:opacity-40 whitespace-nowrap shrink-0"
              >
                Previous
              </button>
              <button
                type="button"
                disabled={page >= totalPages || loading}
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                className="min-h-[34px] px-3 rounded-lg border border-white/15 text-[#F5F3EE] disabled:opacity-40 whitespace-nowrap shrink-0"
              >
                Next
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Private Archived Media Preview Modal */}
      {previewTarget && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Private media preview"
          className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4"
        >
          <div className="w-full max-w-xl rounded-2xl bg-[#141418] border border-white/15 p-5 space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div className="space-y-0.5 min-w-0">
                <h3 className="font-display text-lg font-semibold text-[#F5F3EE] truncate">
                  {previewTarget.friendlyName}
                </h3>
                <p className="text-[11px] text-[#A39E93] tabular-nums">
                  {previewTarget.storyTitle}
                  {previewTarget.episodeNumber ? ` · Ep ${previewTarget.episodeNumber}` : ''} · Version {previewTarget.version} · {previewTarget.statusLabel}
                </p>
              </div>
              <button
                type="button"
                onClick={closePreview}
                className="p-2 text-[#A39E93] hover:text-white"
                aria-label="Close preview"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <p className="text-[11px] text-[#9B968B]">
              Private authorized preview only. Playing this does not change the active episode, listener progress, plays, or creator earnings.
            </p>

            {previewLoading ? (
              <div className="py-10 flex items-center justify-center gap-2 text-xs text-[#A39E93]">
                <Loader2 className="w-4 h-4 animate-spin text-[#E5A93C]" aria-hidden="true" />
                Authorizing private preview link…
              </div>
            ) : previewError ? (
              <div className="rounded-xl bg-rose-500/10 border border-rose-500/35 px-4 py-3 text-xs text-rose-200">
                {previewError}
              </div>
            ) : previewUrl ? (
              previewTarget.category === 'video' ? (
                <video
                  src={previewUrl}
                  controls
                  controlsList="nodownload"
                  className="w-full max-h-[360px] rounded-xl bg-black"
                />
              ) : previewTarget.category === 'thumbnail' ? (
                <img
                  src={previewUrl}
                  alt={previewTarget.friendlyName}
                  className="w-full max-h-[360px] object-contain rounded-xl bg-black"
                />
              ) : (
                <audio src={previewUrl} controls controlsList="nodownload" className="w-full" />
              )
            ) : null}

            <div className="flex justify-end">
              <button
                type="button"
                onClick={closePreview}
                className="min-h-[38px] px-4 rounded-xl border border-white/15 text-xs font-medium text-[#F5F3EE] hover:border-white/35"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Restore Version Confirmation Modal */}
      {restoreTarget && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Confirm media restore"
          className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4"
        >
          <div className="w-full max-w-md rounded-2xl bg-[#141418] border border-[#E5A93C]/35 p-6 space-y-4">
            <h3 className="font-display text-lg font-semibold text-[#F5F3EE]">
              Restore Previous Version?
            </h3>
            <div className="space-y-2 text-xs text-[#C8C3B8] leading-relaxed">
              <p>
                You are restoring <strong>{restoreTarget.friendlyName}</strong> (Version {restoreTarget.version}) for{' '}
                <strong>
                  {restoreTarget.storyTitle}
                  {restoreTarget.episodeNumber ? ` — Ep ${restoreTarget.episodeNumber}` : ''}
                </strong>
                .
              </p>
              <p className="text-[#A39E93]">
                The current active version will move safely to Archived (never deleted). Only the{' '}
                {restoreTarget.category} slot changes; your other format stays untouched, and future uploads continue incrementing version numbers.
              </p>
              {restoreLoadingRev ? (
                <p className="inline-flex items-center gap-1.5 text-[11px] text-[#A39E93]">
                  <Loader2 className="w-3 h-3 animate-spin text-[#E5A93C]" aria-hidden="true" />
                  Checking latest episode revision…
                </p>
              ) : restoreSnapshot ? (
                <div className="rounded-lg bg-[#0B0B0E] border border-white/[0.08] px-3 py-2 text-[11px] text-[#A39E93] tabular-nums space-y-0.5">
                  <p>
                    Current revision: <span className="text-[#F5F3EE] font-medium">{restoreSnapshot.revision}</span>
                  </p>
                  <p className="truncate">
                    Active file: <span className="text-[#F5F3EE]">{restoreSnapshot.activePath || 'None'}</span>
                  </p>
                  <p>
                    Selected version duration:{' '}
                    <span className="text-[#F5F3EE] font-medium">
                      {isValidMediaDurationSec(restoreTarget.durationSec)
                        ? formatMediaDurationShort(restoreTarget.durationSec)
                        : 'Unknown'}
                    </span>
                  </p>
                </div>
              ) : null}
              {(restoreTarget.category === 'audio' || restoreTarget.category === 'video') &&
                !isValidMediaDurationSec(restoreTarget.durationSec) && (
                  <div className="rounded-lg bg-amber-500/10 border border-amber-400/30 px-3 py-2 text-[11px] text-amber-100 space-y-2">
                    <p>
                      This archived file has no verified duration saved yet. Restore will try to measure it first; if unavailable, the episode will show an unknown duration until playback loads metadata.
                    </p>
                    <button
                      type="button"
                      disabled={restoreMeasuringDur || restoring || restoreConflict}
                      onClick={() => void handleMeasureDurationInModal()}
                      className="min-h-[28px] px-2.5 rounded-lg border border-amber-400/45 text-amber-100 hover:bg-amber-500/20 disabled:opacity-50 text-[11px] font-medium inline-flex items-center gap-1"
                    >
                      {restoreMeasuringDur && <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />}
                      Measure & Repair Duration
                    </button>
                  </div>
                )}
              {restoreDurNote && (
                <p className="text-[11px] text-emerald-200">{restoreDurNote}</p>
              )}
            </div>
            {restoreError && (
              <div
                role="alert"
                data-testid="restore-conflict-banner"
                className="rounded-xl bg-amber-500/12 border border-amber-400/40 px-3.5 py-2.5 text-xs text-amber-100 flex flex-wrap items-center justify-between gap-2"
              >
                <span className="flex-1 min-w-[180px]">{restoreError}</span>
                <button
                  type="button"
                  disabled={restoreLoadingRev || restoring}
                  onClick={() => void fetchRestoreRevisionSnapshot(restoreTarget)}
                  className="min-h-[30px] px-2.5 rounded-lg bg-[#E5A93C] text-[#0B0B0E] text-[11px] font-semibold hover:bg-[#F3C669] disabled:opacity-50 whitespace-nowrap shrink-0"
                >
                  Refresh Latest
                </button>
              </div>
            )}
            <div className="flex items-center justify-end gap-2.5 pt-2">
              <button
                type="button"
                disabled={restoring}
                onClick={closeRestoreModal}
                className="min-h-[40px] px-4 rounded-xl border border-white/15 text-xs font-medium text-[#D6D2C9] hover:text-white"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={
                  restoring ||
                  restoreLoadingRev ||
                  restoreConflict ||
                  !restoreSnapshot ||
                  restoreSnapshot.revision === null
                }
                onClick={() => void handleConfirmRestore()}
                className="min-h-[40px] px-4 rounded-xl bg-[#E5A93C] text-[#0B0B0E] hover:bg-[#F3C669] disabled:opacity-50 text-xs font-semibold inline-flex items-center gap-1.5"
              >
                {restoring ? <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" /> : <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />}
                Restore Version
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Permanent Manual Deletion Confirmation Modal */}
      {deleteTargets.length > 0 && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Confirm permanent deletion"
          className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4"
        >
          <div className="w-full max-w-lg rounded-2xl bg-[#141418] border border-rose-500/40 p-6 space-y-4">
            <div className="flex items-start gap-2.5">
              <AlertTriangle className="w-5 h-5 text-rose-400 shrink-0 mt-0.5" aria-hidden="true" />
              <div className="space-y-1">
                <h3 className="font-display text-lg font-semibold text-[#F5F3EE]">
                  Permanently Delete Archived {deleteTargets.length === 1 ? 'File' : 'Files'}?
                </h3>
                <p className="text-xs text-rose-200/90">
                  This action cannot be undone. Deleted files and all underlying stored versions are permanently removed and cannot be restored later.
                </p>
              </div>
            </div>

            <div className="rounded-xl bg-[#0B0B0E] border border-white/[0.08] p-3.5 space-y-2 max-h-48 overflow-y-auto text-xs tabular-nums">
              {deleteTargets.map((item) => (
                <div key={item.id} className="flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <p className="text-[#F5F3EE] font-medium truncate">{item.friendlyName}</p>
                    <p className="text-[11px] text-[#9B968B] truncate">
                      {item.storyTitle}
                      {item.episodeNumber ? ` · Ep ${item.episodeNumber}${item.episodeTitle ? ` (${item.episodeTitle})` : ''}` : ''}
                    </p>
                  </div>
                  <span className="text-[#D6D2C9] whitespace-nowrap shrink-0">
                    v{item.version} · {formatStorageBytes(item.sizeBytes)}
                  </span>
                </div>
              ))}
            </div>

            <div className="flex items-center justify-between text-xs text-[#A39E93] tabular-nums">
              <span>Files selected: {deleteTargets.length}</span>
              <span>Estimated space freed: {formatStorageBytes(estimatedDeleteBytes)}</span>
            </div>

            <div className="flex items-center justify-end gap-2.5 pt-2">
              <button
                type="button"
                disabled={deleting}
                onClick={() => setDeleteTargets([])}
                className="min-h-[40px] px-4 rounded-xl border border-white/15 text-xs font-medium text-[#D6D2C9] hover:text-white"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={deleting}
                onClick={() => void handleConfirmDelete()}
                className="min-h-[40px] px-4 rounded-xl bg-rose-600 text-white hover:bg-rose-500 disabled:opacity-50 text-xs font-semibold inline-flex items-center gap-1.5"
              >
                {deleting ? <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" /> : <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />}
                Delete Permanently
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Apply Unassigned Staged Upload to Episode Modal */}
      {applyTarget && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Apply staged upload to episode"
          className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4"
        >
          <div className="w-full max-w-md rounded-2xl bg-[#141418] border border-sky-400/35 p-6 space-y-4">
            <div className="flex items-start justify-between gap-2">
              <div>
                <h3 className="font-display text-lg font-semibold text-[#F5F3EE]">
                  Apply Pending Upload to Episode
                </h3>
                <p className="text-[11px] text-[#A39E93] mt-0.5">
                  {applyTarget.friendlyName} · {applyTarget.storyTitle}
                </p>
              </div>
              <button
                type="button"
                onClick={closeApplyModal}
                className="p-1.5 text-[#A39E93] hover:text-white"
                aria-label="Close"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <p className="text-xs text-[#C8C3B8] leading-relaxed">
              Attaches this pending {applyTarget.category} upload directly to an episode inside the same story. Any currently active file will move safely to Archived (never deleted).
            </p>

            {applyLoadingEps ? (
              <div className="py-6 flex items-center justify-center gap-2 text-xs text-[#A39E93]">
                <Loader2 className="w-4 h-4 animate-spin text-[#E5A93C]" aria-hidden="true" />
                Loading story episodes…
              </div>
            ) : applyEpisodes.length === 0 ? (
              <p className="text-xs text-amber-200">
                No active episodes exist in this story yet. Create an episode in Creator Studio first.
              </p>
            ) : (
              <div className="space-y-2.5">
                <label className="block space-y-1 text-xs">
                  <span className="text-[#A39E93]">Target Episode</span>
                  <select
                    value={applyEpisodeId}
                    onChange={(e) => handleApplyEpisodeChange(e.target.value)}
                    className="w-full h-10 px-3 rounded-lg bg-[#0B0B0E] border border-white/15 text-[#F5F3EE]"
                  >
                    {applyEpisodes.map((ep) => (
                      <option key={ep.id} value={ep.id}>
                        Ep {ep.episodeNumber}: {ep.title}
                      </option>
                    ))}
                  </select>
                </label>

                {applyLoadingRev ? (
                  <p className="inline-flex items-center gap-1.5 text-[11px] text-[#A39E93]">
                    <Loader2 className="w-3 h-3 animate-spin text-[#E5A93C]" aria-hidden="true" />
                    Loading authoritative episode revision…
                  </p>
                ) : applySnapshot && applySnapshot.episodeId === applyEpisodeId ? (
                  <div className="rounded-lg bg-[#0B0B0E] border border-white/[0.08] px-3 py-2 text-[11px] text-[#A39E93] tabular-nums space-y-0.5">
                    <p>
                      Captured revision: <span className="text-[#F5F3EE] font-medium">{applySnapshot.revision}</span>
                    </p>
                    <p className="truncate">
                      Current {applyTarget.category} file: <span className="text-[#F5F3EE]">{applySnapshot.activePath || 'None'}</span>
                    </p>
                  </div>
                ) : null}
              </div>
            )}

            {applyError && (
              <div
                role="alert"
                data-testid="apply-conflict-banner"
                className="text-xs rounded-lg bg-rose-500/10 border border-rose-500/35 px-3 py-2 text-rose-200 flex flex-wrap items-center justify-between gap-2"
              >
                <span className="flex-1 min-w-[180px]">{applyError}</span>
                {applyEpisodeId && (
                  <button
                    type="button"
                    disabled={applyLoadingRev || applying}
                    onClick={() => void fetchApplyRevisionSnapshot(applyEpisodeId, applyTarget.category)}
                    className="min-h-[30px] px-2.5 rounded-lg bg-[#E5A93C] text-[#0B0B0E] text-[11px] font-semibold hover:bg-[#F3C669] disabled:opacity-50 whitespace-nowrap shrink-0"
                  >
                    Refresh Latest
                  </button>
                )}
              </div>
            )}

            <div className="flex items-center justify-end gap-2.5 pt-1">
              <button
                type="button"
                disabled={applying}
                onClick={closeApplyModal}
                className="min-h-[38px] px-4 rounded-xl border border-white/15 text-xs text-[#D6D2C9] hover:text-white"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={
                  applying ||
                  applyLoadingEps ||
                  applyLoadingRev ||
                  applyConflict ||
                  !applyEpisodeId ||
                  applyEpisodes.length === 0 ||
                  !applySnapshot ||
                  applySnapshot.episodeId !== applyEpisodeId ||
                  applySnapshot.revision === null
                }
                onClick={() => void handleConfirmApplyToEpisode()}
                className="min-h-[38px] px-4 rounded-xl bg-[#E5A93C] text-[#0B0B0E] hover:bg-[#F3C669] disabled:opacity-50 text-xs font-semibold inline-flex items-center gap-1.5"
              >
                {applying && <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />}
                Apply to Episode
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
};
