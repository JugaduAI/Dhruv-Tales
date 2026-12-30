import React, { useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, Loader2, RefreshCw, UploadCloud } from 'lucide-react';
import {
  uploadMediaDirectToStorage,
  validateClientMediaFile,
  type DirectStorageUploadResult,
  type StorageUploadCategory,
  type StorageUploadPurpose,
  type UploadProgressEvent,
} from '../../services/media/storageUploadClient';
import { invalidateCatalogCaches } from '../../services/cache/appCache';
import { invalidatePlaybackUrlCache } from '../../services/media';

interface StorageUploadButtonProps {
  storyId: string;
  episodeId?: string;
  episodeNumber?: number;
  category: StorageUploadCategory;
  purpose?: StorageUploadPurpose;
  stageOnly?: boolean;
  label?: string;
  compact?: boolean;
  disabled?: boolean;
  onUploaded: (result: DirectStorageUploadResult) => void;
  onError?: (message: string) => void;
  testId?: string;
}

const ACCEPT_BY_CATEGORY: Record<StorageUploadCategory, string> = {
  audio: '.mp3,.aac,.m4a,audio/mpeg,audio/aac,audio/mp4',
  video: '.mp4,.webm,video/mp4,video/webm',
  thumbnail: '.webp,.jpg,.jpeg,.png,image/webp,image/jpeg,image/png',
};

const STAGE_LABEL: Record<UploadProgressEvent['stage'], string> = {
  requesting_url: 'Preparing upload…',
  uploading: 'Uploading to storage…',
  verifying: 'Verifying file signature…',
  done: 'Uploaded & verified',
};

function formatMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export const StorageUploadButton: React.FC<StorageUploadButtonProps> = ({
  storyId,
  episodeId,
  episodeNumber,
  category,
  purpose = 'episode',
  stageOnly = false,
  label,
  compact = false,
  disabled = false,
  onUploaded,
  onError,
  testId,
}) => {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const lastFileRef = useRef<File | null>(null);

  const [uploading, setUploading] = useState(false);
  const [progress, setProgress] = useState<UploadProgressEvent | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  const runUpload = async (file: File) => {
    setErrorMsg(null);
    setSuccessMsg(null);

    if (!storyId.trim()) {
      const msg = 'Save or select a story before uploading media.';
      setErrorMsg(msg);
      onError?.(msg);
      return;
    }

    const validation = validateClientMediaFile(file, category);
    if (!validation.ok) {
      setErrorMsg(validation.error);
      onError?.(validation.error);
      return;
    }

    lastFileRef.current = file;
    setUploading(true);
    setProgress({ loadedBytes: 0, totalBytes: file.size, percent: 1, stage: 'requesting_url' });

    try {
      const result = await uploadMediaDirectToStorage({
        file,
        storyId,
        episodeId,
        episodeNumber,
        category,
        purpose,
        stageOnly,
        maxRetries: 3,
        onProgress: (ev) => setProgress(ev),
      });
      if (!result.staged && episodeId && (category === 'audio' || category === 'video')) {
        invalidatePlaybackUrlCache(episodeId, category);
      }
      if (!result.staged) {
        invalidateCatalogCaches(storyId);
      }
      setSuccessMsg(
        result.staged
          ? `Staged ${result.objectPath} (${formatMb(result.sizeBytes)}) — click Save Episode to activate.`
          : `Saved ${result.objectPath} (${formatMb(result.sizeBytes)})`
      );
      onUploaded(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Upload failed. Please try again.';
      setErrorMsg(msg);
      onError?.(msg);
    } finally {
      setUploading(false);
    }
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file) {
      void runUpload(file);
    }
  };

  const buttonText =
    label ||
    (category === 'audio'
      ? 'Upload Audio'
      : category === 'video'
        ? 'Upload Video'
        : 'Upload Cover');

  return (
    <div className="space-y-2">
      <input
        ref={inputRef}
        type="file"
        accept={ACCEPT_BY_CATEGORY[category]}
        className="hidden"
        disabled={disabled || uploading}
        onChange={handleFileChange}
      />

      <button
        type="button"
        data-testid={testId}
        disabled={disabled || uploading || !storyId.trim()}
        onClick={() => inputRef.current?.click()}
        className={`${
          compact ? 'min-h-[34px] px-2.5 text-[11px]' : 'min-h-[40px] px-3.5 text-xs'
        } rounded-lg bg-[#E5A93C]/15 border border-[#E5A93C]/45 text-[#F3C669] hover:bg-[#E5A93C]/25 disabled:opacity-45 font-medium inline-flex items-center gap-1.5 transition-colors whitespace-nowrap`}
      >
        {uploading ? (
          <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" aria-hidden="true" />
        ) : (
          <UploadCloud className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
        )}
        <span>{uploading ? `${progress?.percent ?? 0}%` : buttonText}</span>
      </button>

      {uploading && progress && (
        <div className="space-y-1">
          <div className="w-full h-1.5 rounded-full bg-white/[0.08] overflow-hidden">
            <div
              className="h-full bg-[#E5A93C] transition-[width] duration-150"
              style={{ width: `${Math.max(4, Math.min(100, progress.percent))}%` }}
            />
          </div>
          <p className="text-[11px] text-[#A39E93] tabular-nums">
            {STAGE_LABEL[progress.stage]} · {progress.percent}% ({formatMb(progress.loadedBytes)} /{' '}
            {formatMb(progress.totalBytes)})
          </p>
        </div>
      )}

      {!uploading && successMsg && (
        <p className="text-[11px] text-emerald-300 inline-flex items-start gap-1.5 break-all">
          <CheckCircle2 className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />
          <span>{successMsg}</span>
        </p>
      )}

      {!uploading && errorMsg && (
        <div className="flex flex-wrap items-start gap-2 text-[11px] text-rose-300">
          <span className="inline-flex items-start gap-1.5">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />
            <span>{errorMsg}</span>
          </span>
          {lastFileRef.current && (
            <button
              type="button"
              onClick={() => {
                if (lastFileRef.current) void runUpload(lastFileRef.current);
              }}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-rose-500/15 border border-rose-400/35 text-rose-200 hover:bg-rose-500/25 font-medium"
            >
              <RefreshCw className="w-3 h-3" aria-hidden="true" />
              Retry
            </button>
          )}
        </div>
      )}
    </div>
  );
};
