import React, { useRef, useState } from 'react';
import { Image as ImageIcon, Loader2, Trash2, Upload } from 'lucide-react';
import { uploadCoverImageFile } from '../services/media/coverUploadService';
import { sanitizeSafeUrl } from '../utils/validation';

interface CoverImageUploaderProps {
  value: string;
  onChange: (nextUrl: string) => void;
  label?: string;
  disabled?: boolean;
  compact?: boolean;
}

export const CoverImageUploader: React.FC<CoverImageUploaderProps> = ({
  value,
  onChange,
  label = 'Cover Image (optional)',
  disabled = false,
  compact = false,
}) => {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [previewFailed, setPreviewFailed] = useState(false);

  const safePreviewUrl = sanitizeSafeUrl(value);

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
        err instanceof Error ? err.message : 'Unable to upload cover image from your device.'
      );
    } finally {
      setUploading(false);
    }
  };

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs text-[#A39E93]">{label}</span>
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

      <div className="flex items-start gap-3">
        {/* Live Thumbnail Preview */}
        <div
          className={`shrink-0 rounded-xl overflow-hidden bg-[#0B0B0E] border border-white/10 flex items-center justify-center ${
            compact ? 'w-12 h-16' : 'w-14 h-[74px]'
          }`}
        >
          {safePreviewUrl && !previewFailed ? (
            <img
              src={safePreviewUrl}
              alt="Story cover preview"
              referrerPolicy="no-referrer"
              onError={() => setPreviewFailed(true)}
              className="w-full h-full object-cover"
            />
          ) : (
            <ImageIcon className="w-5 h-5 text-[#5E5A52]" aria-hidden="true" />
          )}
        </div>

        {/* Upload Button + Optional URL Input */}
        <div className="flex-1 min-w-0 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={fileInputRef}
              type="file"
              accept="image/jpeg,image/png,image/webp,image/gif"
              disabled={disabled || uploading}
              onChange={(e) => void handleFileChange(e)}
              className="hidden"
              aria-label="Upload cover image from device"
            />
            <button
              type="button"
              data-testid="cover-upload-device-btn"
              disabled={disabled || uploading}
              onClick={() => fileInputRef.current?.click()}
              className="min-h-[38px] px-3.5 rounded-xl bg-[#1C1C22] border border-[#E5A93C]/40 text-xs font-medium text-[#F3C669] hover:bg-[#E5A93C]/15 inline-flex items-center gap-2 transition-colors disabled:opacity-60"
            >
              {uploading ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                  Uploading…
                </>
              ) : (
                <>
                  <Upload className="w-3.5 h-3.5" aria-hidden="true" />
                  Upload from Device
                </>
              )}
            </button>
            <span className="text-[11px] text-[#8A857B]">JPG, PNG, WebP or GIF</span>
          </div>

          <input
            type="url"
            maxLength={500}
            disabled={disabled || uploading}
            placeholder="Or paste cover image URL (https://...)"
            value={value}
            onChange={(e) => {
              setPreviewFailed(false);
              setUploadError(null);
              onChange(e.target.value);
            }}
            className="w-full h-10 px-3 rounded-xl bg-[#0B0B0E] border border-white/10 text-xs sm:text-sm text-[#F5F3EE] placeholder:text-[#6E6A61] disabled:opacity-60"
          />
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
