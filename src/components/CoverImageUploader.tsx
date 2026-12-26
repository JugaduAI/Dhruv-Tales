import React, { useRef, useState } from 'react';
import { Image as ImageIcon, Loader2, Trash2, Upload } from 'lucide-react';
import { uploadCoverImageFile } from '../services/media/coverUploadService';
import { isLegacyDriveUrl } from '../utils/mediaAvailability';
import { sanitizeSafeUrl } from '../utils/validation';

interface CoverImageUploaderProps {
  value: string;
  onChange: (nextUrl: string) => void;
  label?: string;
  hint?: string;
  orientation?: 'portrait' | 'landscape';
  disabled?: boolean;
  compact?: boolean;
  testId?: string;
}

export const CoverImageUploader: React.FC<CoverImageUploaderProps> = ({
  value,
  onChange,
  label,
  hint,
  orientation = 'portrait',
  disabled = false,
  compact = false,
  testId,
}) => {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [previewFailed, setPreviewFailed] = useState(false);

  const isLegacyUnavailable = isLegacyDriveUrl(value);
  const safePreviewUrl = isLegacyUnavailable ? '' : sanitizeSafeUrl(value);
  const isLandscape = orientation === 'landscape';

  const resolvedLabel =
    label ??
    (isLandscape ? 'Landscape Poster (Hero Banner)' : 'Portrait Cover (Story Card)');

  const resolvedHint =
    hint ??
    (isLandscape
      ? '16:9 widescreen · Shown in Home Hero banner'
      : '3:4 vertical · Shown in story cards & listings');

  const previewSizeClass = isLandscape
    ? compact
      ? 'w-28 aspect-video'
      : 'w-32 aspect-video'
    : compact
      ? 'w-14 aspect-[3/4]'
      : 'w-16 aspect-[3/4]';

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    // Reset input so selecting the same file again triggers onChange
    e.target.value = '';
    if (!file) return;

    setUploading(true);
    setUploadError(null);
    setPreviewFailed(false);
    try {
      const { url } = await uploadCoverImageFile(file);
      onChange(url);
    } catch (err) {
      setUploadError(
        err instanceof Error ? err.message : 'Unable to upload photo from your device.'
      );
    } finally {
      setUploading(false);
    }
  };

  return (
    <div className="rounded-xl bg-[#0B0B0E] border border-white/10 p-3.5 space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-[#D6D2C9]">{resolvedLabel}</span>
        {value.trim() && (
          <button
            type="button"
            disabled={disabled || uploading}
            onClick={() => {
              onChange('');
              setUploadError(null);
              setPreviewFailed(false);
            }}
            className="text-[11px] text-[#A39E93] hover:text-rose-300 inline-flex items-center gap-1 transition-colors disabled:opacity-50"
          >
            <Trash2 className="w-3 h-3" aria-hidden="true" />
            Remove
          </button>
        )}
      </div>

      <div className="flex items-center gap-3.5">
        {/* Live Thumbnail Preview (Portrait 3:4 or Landscape 16:9) */}
        <button
          type="button"
          disabled={disabled || uploading}
          onClick={() => fileInputRef.current?.click()}
          aria-label={`Choose ${isLandscape ? 'landscape' : 'portrait'} photo from device`}
          className={`shrink-0 rounded-xl overflow-hidden bg-[#141418] border border-white/10 hover:border-[#E5A93C]/50 flex items-center justify-center transition-colors disabled:opacity-60 ${previewSizeClass}`}
        >
          {safePreviewUrl && !previewFailed ? (
            <img
              src={safePreviewUrl}
              alt={`${isLandscape ? 'Landscape hero poster' : 'Portrait story cover'} preview`}
              referrerPolicy="no-referrer"
              onError={() => setPreviewFailed(true)}
              className="w-full h-full object-cover"
            />
          ) : (
            <ImageIcon className="w-5 h-5 text-[#5E5A52]" aria-hidden="true" />
          )}
        </button>

        {/* Device Photo Upload Only (No URL Paste Input) */}
        <div className="flex-1 min-w-0 space-y-1.5">
          <input
            ref={fileInputRef}
            type="file"
            accept="image/jpeg,image/png,image/webp,image/gif"
            disabled={disabled || uploading}
            onChange={(e) => void handleFileChange(e)}
            className="hidden"
            aria-label={`Upload ${isLandscape ? 'landscape' : 'portrait'} image from device`}
          />
          <button
            type="button"
            data-testid={testId ?? `cover-upload-${orientation}-btn`}
            disabled={disabled || uploading}
            onClick={() => fileInputRef.current?.click()}
            className="min-h-[40px] px-3.5 rounded-xl bg-[#1C1C22] border border-[#E5A93C]/45 text-xs font-medium text-[#F3C669] hover:bg-[#E5A93C]/15 inline-flex items-center gap-2 transition-colors disabled:opacity-60"
          >
            {uploading ? (
              <>
                <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                Uploading…
              </>
            ) : (
              <>
                <Upload className="w-3.5 h-3.5" aria-hidden="true" />
                {safePreviewUrl || isLegacyUnavailable ? 'Replace Photo' : 'Upload Photo'}
              </>
            )}
          </button>
          {isLegacyUnavailable ? (
            <p className="text-[11px] text-amber-300 leading-snug">
              Media unavailable — upload a new thumbnail to replace. Existing value is kept until upload succeeds.
            </p>
          ) : (
            <p className="text-[11px] text-[#8A857B] leading-snug">{resolvedHint}</p>
          )}
        </div>
      </div>

      {uploadError && (
        <p role="alert" className="text-[11px] text-rose-300">
          {uploadError}
        </p>
      )}
    </div>
  );
};
