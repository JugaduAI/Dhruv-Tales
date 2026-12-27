import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ImagePlus,
  Loader2,
  Minus,
  Plus,
  RotateCcw,
  RotateCw,
  Upload,
  X,
} from 'lucide-react';
import {
  DEFAULT_AVATAR_GROUPS,
  DEFAULT_AVATARS,
  type AvatarGroupId,
} from '../../data/defaultAvatars';
import { useLanguage } from '../../hooks/useLanguage';
import {
  AVATAR_MAX_BYTES,
  AVATAR_MAX_ZOOM_MULTIPLIER,
  AVATAR_MIN_PX,
  AVATAR_OUTPUT_PX,
  clampAvatarOffset,
  computeMinCoverScale,
  drawCircularAvatarToCanvas,
  exportCircularAvatarWebpDataUrl,
  validateAvatarDimensions,
  validateAvatarFile,
} from '../../utils/avatarCrop';
import { UserAvatar } from '../UserAvatar';

interface AvatarPickerModalProps {
  currentAvatarUrl?: string | null;
  initials: string;
  onClose: () => void;
  onSave: (avatarUrl: string) => Promise<void>;
}

const CROP_VIEWPORT_PX = 240;

interface PointerPoint {
  x: number;
  y: number;
}

export const AvatarPickerModal: React.FC<AvatarPickerModalProps> = ({
  currentAvatarUrl,
  initials,
  onClose,
  onSave,
}) => {
  const { lang } = useLanguage();
  const [tab, setTab] = useState<'defaults' | 'upload'>('defaults');
  const [selectedGroup, setSelectedGroup] = useState<'all' | AvatarGroupId>('all');
  const [selectedDefaultSrc, setSelectedDefaultSrc] = useState<string>(
    currentAvatarUrl && DEFAULT_AVATARS.some((a) => a.src === currentAvatarUrl)
      ? currentAvatarUrl
      : DEFAULT_AVATARS[0].src
  );

  // Custom upload & crop state
  const [uploadedObjectUrl, setUploadedObjectUrl] = useState<string | null>(null);
  const [uploadedImage, setUploadedImage] = useState<HTMLImageElement | null>(null);
  const [naturalSize, setNaturalSize] = useState<{ w: number; h: number } | null>(null);
  const [zoomMultiplier, setZoomMultiplier] = useState(1); // 1 = exact cover minimum (no empty gaps)
  const [baseRotationDeg, setBaseRotationDeg] = useState(0); // 90° increments
  const [fineRotationDeg, setFineRotationDeg] = useState(0); // -45°..+45° straighten
  const [offset, setOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const previewCanvasRef = useRef<HTMLCanvasElement>(null);
  const cropperCanvasRef = useRef<HTMLCanvasElement>(null);
  const activePointersRef = useRef<Map<number, PointerPoint>>(new Map());
  const dragStartRef = useRef<{
    pointerX: number;
    pointerY: number;
    offsetX: number;
    offsetY: number;
  } | null>(null);
  const pinchStartRef = useRef<{
    distance: number;
    zoom: number;
  } | null>(null);

  const totalRotationDeg = baseRotationDeg + fineRotationDeg;

  const minCoverScale = useMemo(() => {
    if (!naturalSize) return 1;
    return computeMinCoverScale(naturalSize.w, naturalSize.h, CROP_VIEWPORT_PX, totalRotationDeg);
  }, [naturalSize, totalRotationDeg]);

  const effectiveScale = minCoverScale * zoomMultiplier;

  // Cleanup object URL on unmount or replacement
  useEffect(() => {
    return () => {
      if (uploadedObjectUrl) {
        URL.revokeObjectURL(uploadedObjectUrl);
      }
    };
  }, [uploadedObjectUrl]);

  // Escape key closes modal
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !saving) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, saving]);

  // Keep offset strictly clamped whenever zoom or rotation changes
  useEffect(() => {
    if (!naturalSize) return;
    setOffset((prev) => {
      const clamped = clampAvatarOffset(
        prev.x,
        prev.y,
        naturalSize.w,
        naturalSize.h,
        CROP_VIEWPORT_PX,
        effectiveScale,
        totalRotationDeg
      );
      if (Math.abs(clamped.x - prev.x) < 0.25 && Math.abs(clamped.y - prev.y) < 0.25) {
        return prev;
      }
      return clamped;
    });
  }, [naturalSize, effectiveScale, totalRotationDeg]);

  // Draw live circular cropper + live 288x288 transparent preview canvas
  useEffect(() => {
    if (!uploadedImage || !naturalSize) return;
    const transform = {
      offsetX: offset.x,
      offsetY: offset.y,
      scale: effectiveScale,
      rotationDeg: totalRotationDeg,
      viewportSize: CROP_VIEWPORT_PX,
    };

    if (cropperCanvasRef.current) {
      drawCircularAvatarToCanvas(
        cropperCanvasRef.current,
        uploadedImage,
        naturalSize.w,
        naturalSize.h,
        transform,
        CROP_VIEWPORT_PX * 2
      );
    }
    if (previewCanvasRef.current) {
      drawCircularAvatarToCanvas(
        previewCanvasRef.current,
        uploadedImage,
        naturalSize.w,
        naturalSize.h,
        transform,
        AVATAR_OUTPUT_PX
      );
    }
  }, [uploadedImage, naturalSize, offset, effectiveScale, totalRotationDeg]);

  const handleFileSelected = useCallback((file: File | null | undefined) => {
    if (!file) return;
    setUploadError(null);
    const check = validateAvatarFile({
      name: file.name,
      type: file.type,
      size: file.size,
    });
    if (!check.valid) {
      setUploadError(check.error || 'Invalid image file.');
      return;
    }

    const nextUrl = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const dimCheck = validateAvatarDimensions(img.naturalWidth, img.naturalHeight);
      if (!dimCheck.valid) {
        URL.revokeObjectURL(nextUrl);
        setUploadError(dimCheck.error || `Image must be at least ${AVATAR_MIN_PX} × ${AVATAR_MIN_PX} px.`);
        return;
      }
      setUploadedObjectUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return nextUrl;
      });
      setUploadedImage(img);
      setNaturalSize({ w: img.naturalWidth, h: img.naturalHeight });
      setZoomMultiplier(1);
      setBaseRotationDeg(0);
      setFineRotationDeg(0);
      setOffset({ x: 0, y: 0 });
      setTab('upload');
    };
    img.onerror = () => {
      URL.revokeObjectURL(nextUrl);
      setUploadError(
        lang === 'hi'
          ? 'यह इमेज लोड नहीं हो सकी। कृपया दूसरी फ़ाइल चुनें।'
          : 'Could not read this image. Please choose another JPG, PNG, or WebP file.'
      );
    };
    img.src = nextUrl;
  }, [lang]);

  // Pointer events: single-pointer drag + two-finger pinch-to-zoom on mobile
  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!naturalSize) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    activePointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (activePointersRef.current.size === 1) {
      dragStartRef.current = {
        pointerX: e.clientX,
        pointerY: e.clientY,
        offsetX: offset.x,
        offsetY: offset.y,
      };
      pinchStartRef.current = null;
    } else if (activePointersRef.current.size === 2) {
      const pts = Array.from(activePointersRef.current.values()) as PointerPoint[];
      const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      pinchStartRef.current = {
        distance: Math.max(10, dist),
        zoom: zoomMultiplier,
      };
      dragStartRef.current = null;
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!naturalSize || !activePointersRef.current.has(e.pointerId)) return;
    activePointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (activePointersRef.current.size === 2 && pinchStartRef.current) {
      const pts = Array.from(activePointersRef.current.values()) as PointerPoint[];
      const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      const nextZoom = Math.max(
        1,
        Math.min(AVATAR_MAX_ZOOM_MULTIPLIER, (pinchStartRef.current.zoom * dist) / pinchStartRef.current.distance)
      );
      setZoomMultiplier(nextZoom);
      return;
    }

    if (activePointersRef.current.size === 1 && dragStartRef.current) {
      const dx = e.clientX - dragStartRef.current.pointerX;
      const dy = e.clientY - dragStartRef.current.pointerY;
      const next = clampAvatarOffset(
        dragStartRef.current.offsetX + dx,
        dragStartRef.current.offsetY + dy,
        naturalSize.w,
        naturalSize.h,
        CROP_VIEWPORT_PX,
        effectiveScale,
        totalRotationDeg
      );
      setOffset(next);
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    activePointersRef.current.delete(e.pointerId);
    if (activePointersRef.current.size < 2) {
      pinchStartRef.current = null;
    }
    if (activePointersRef.current.size === 1) {
      const remaining = Array.from(activePointersRef.current.values())[0] as PointerPoint;
      dragStartRef.current = {
        pointerX: remaining.x,
        pointerY: remaining.y,
        offsetX: offset.x,
        offsetY: offset.y,
      };
    } else if (activePointersRef.current.size === 0) {
      dragStartRef.current = null;
    }
  };

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (!naturalSize) return;
    e.preventDefault();
    const delta = -e.deltaY * 0.002;
    setZoomMultiplier((prev) =>
      Math.max(1, Math.min(AVATAR_MAX_ZOOM_MULTIPLIER, Number((prev + delta).toFixed(3))))
    );
  };

  const handleSave = async () => {
    if (saving) return;
    setUploadError(null);
    setSaving(true);
    try {
      if (tab === 'defaults') {
        await onSave(selectedDefaultSrc);
        onClose();
        return;
      }

      if (!uploadedImage || !naturalSize) {
        setUploadError(lang === 'hi' ? 'कृपया पहले एक फ़ोटो चुनें।' : 'Please choose a photo first.');
        setSaving(false);
        return;
      }

      const dataUrl = exportCircularAvatarWebpDataUrl(
        uploadedImage,
        naturalSize.w,
        naturalSize.h,
        {
          offsetX: offset.x,
          offsetY: offset.y,
          scale: effectiveScale,
          rotationDeg: totalRotationDeg,
          viewportSize: CROP_VIEWPORT_PX,
        }
      );

      if (!dataUrl || !dataUrl.startsWith('data:image/webp')) {
        throw new Error(
          lang === 'hi'
            ? 'आपका ब्राउज़र WebP एक्सपोर्ट सपोर्ट नहीं करता।'
            : 'Your browser could not export a transparent WebP image.'
        );
      }

      await onSave(dataUrl);
      onClose();
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : 'Could not save profile picture.');
    } finally {
      setSaving(false);
    }
  };

  const filteredAvatars = useMemo(() => {
    if (selectedGroup === 'all') return DEFAULT_AVATARS;
    return DEFAULT_AVATARS.filter((a) => a.group === selectedGroup);
  }, [selectedGroup]);

  return (
    <div
      data-testid="avatar-picker-backdrop"
      className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-3 sm:p-5"
      onClick={() => !saving && onClose()}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={lang === 'hi' ? 'प्रोफ़ाइल फ़ोटो बदलें' : 'Change Profile Picture'}
        data-testid="avatar-picker-modal"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-2xl max-h-[92dvh] rounded-3xl bg-[#13131A] border border-white/12 shadow-2xl flex flex-col overflow-hidden"
      >
        {/* Header */}
        <div className="px-5 py-4 border-b border-white/[0.08] flex items-center justify-between gap-3 shrink-0">
          <div>
            <h2 className="font-display text-lg font-semibold text-[#F5F3EE]">
              {lang === 'hi' ? 'प्रोफ़ाइल फ़ोटो बदलें' : 'Change Profile Picture'}
            </h2>
            <p className="text-xs text-[#A39E93]">
              {lang === 'hi'
                ? '40 डिफ़ॉल्ट अवतार चुनें या अपनी फ़ोटो (288×288 गोलाकार WebP) अपलोड करें।'
                : 'Pick from 40 default avatars or upload your own circular 288×288 WebP photo.'}
            </p>
          </div>
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            aria-label={lang === 'hi' ? 'बंद करें' : 'Close'}
            className="min-w-[40px] min-h-[40px] rounded-full bg-white/[0.06] hover:bg-white/[0.12] text-[#F5F3EE] flex items-center justify-center transition-colors"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        {/* Tabs */}
        <div className="px-5 pt-3.5 pb-2 flex items-center gap-2 border-b border-white/[0.06] shrink-0">
          <button
            type="button"
            data-testid="avatar-tab-defaults"
            onClick={() => setTab('defaults')}
            className={`min-h-[38px] px-4 rounded-lg text-xs font-semibold transition-colors ${
              tab === 'defaults'
                ? 'bg-[#E5A93C] text-[#0B0B0E]'
                : 'bg-white/[0.05] text-[#D6D2C9] hover:bg-white/[0.1]'
            }`}
          >
            {lang === 'hi' ? 'डिफ़ॉल्ट अवतार (40)' : 'Default Avatars (40)'}
          </button>
          <button
            type="button"
            data-testid="avatar-tab-upload"
            onClick={() => setTab('upload')}
            className={`min-h-[38px] px-4 rounded-lg text-xs font-semibold inline-flex items-center gap-1.5 transition-colors ${
              tab === 'upload'
                ? 'bg-[#E5A93C] text-[#0B0B0E]'
                : 'bg-white/[0.05] text-[#D6D2C9] hover:bg-white/[0.1]'
            }`}
          >
            <Upload className="w-3.5 h-3.5" aria-hidden="true" />
            {lang === 'hi' ? 'अपनी फ़ोटो अपलोड करें' : 'Upload Photo'}
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
          {uploadError && (
            <div
              role="alert"
              data-testid="avatar-upload-error"
              className="rounded-xl bg-rose-500/12 border border-rose-400/35 px-3.5 py-2.5 text-xs text-rose-200"
            >
              {uploadError}
            </div>
          )}

          {tab === 'defaults' ? (
            <div className="space-y-4">
              {/* Preview + Group filter */}
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="flex items-center gap-3">
                  <UserAvatar
                    src={selectedDefaultSrc}
                    initials={initials}
                    alt="Selected default avatar preview"
                    sizeClassName="w-16 h-16"
                    textClassName="text-lg"
                    ringClassName="ring-2 ring-[#E5A93C]"
                  />
                  <div className="text-xs">
                    <p className="font-semibold text-[#F5F3EE]">
                      {lang === 'hi' ? 'लाइव प्रीव्यू' : 'Live Preview'}
                    </p>
                    <p className="text-[#9B968B]">
                      {DEFAULT_AVATARS.find((a) => a.src === selectedDefaultSrc)?.label ?? ''}
                    </p>
                  </div>
                </div>

                <select
                  aria-label="Filter avatar group"
                  value={selectedGroup}
                  onChange={(e) => setSelectedGroup(e.target.value as 'all' | AvatarGroupId)}
                  className="h-10 px-3 rounded-lg bg-[#0B0B0E] border border-white/12 text-xs text-[#F5F3EE] focus:outline-none focus:border-[#E5A93C]"
                >
                  <option value="all">{lang === 'hi' ? 'सभी अवतार (40)' : 'All Avatars (40)'}</option>
                  {DEFAULT_AVATAR_GROUPS.map((g) => (
                    <option key={g.id} value={g.id}>
                      {lang === 'hi' ? g.labelHi : g.labelEn}
                    </option>
                  ))}
                </select>
              </div>

              {/* 40 Circular Default Avatars Grid */}
              <div
                data-testid="default-avatars-grid"
                className="grid grid-cols-5 sm:grid-cols-8 gap-2.5"
              >
                {filteredAvatars.map((item) => {
                  const selected = selectedDefaultSrc === item.src;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      data-testid={`default-avatar-${item.id}`}
                      aria-label={item.label}
                      aria-pressed={selected}
                      onClick={() => setSelectedDefaultSrc(item.src)}
                      className={`relative rounded-full p-0.5 aspect-square flex items-center justify-center transition-transform ${
                        selected
                          ? 'ring-2 ring-[#E5A93C] scale-105 bg-[#E5A93C]/20'
                          : 'ring-1 ring-white/10 hover:ring-white/35 hover:scale-105'
                      }`}
                    >
                      <img
                        src={item.src}
                        alt={item.label}
                        loading="lazy"
                        className="w-full h-full rounded-full object-cover object-center block"
                      />
                      {selected && (
                        <span className="absolute -bottom-0.5 -right-0.5 w-5 h-5 rounded-full bg-[#E5A93C] text-[#0B0B0E] flex items-center justify-center shadow-md">
                          <Check className="w-3 h-3 stroke-[3]" aria-hidden="true" />
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          ) : (
            <div className="space-y-4">
              <input
                ref={fileInputRef}
                type="file"
                data-testid="avatar-file-input"
                accept=".jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp"
                className="hidden"
                onChange={(e) => {
                  handleFileSelected(e.target.files?.[0]);
                  e.target.value = '';
                }}
              />

              {!uploadedImage ? (
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="w-full rounded-2xl border-2 border-dashed border-white/18 hover:border-[#E5A93C]/65 bg-[#0B0B0E]/70 px-6 py-10 text-center space-y-3 transition-colors"
                >
                  <span className="w-12 h-12 rounded-full bg-[#E5A93C]/15 text-[#E5A93C] mx-auto flex items-center justify-center">
                    <ImagePlus className="w-6 h-6" aria-hidden="true" />
                  </span>
                  <div className="space-y-1">
                    <p className="text-sm font-semibold text-[#F5F3EE]">
                      {lang === 'hi' ? 'गैलरी से फ़ोटो चुनें' : 'Choose a Photo from Gallery'}
                    </p>
                    <p className="text-xs text-[#A39E93]">
                      JPG, JPEG, PNG, WebP · Max {Math.round(AVATAR_MAX_BYTES / (1024 * 1024))} MB · Min{' '}
                      {AVATAR_MIN_PX} × {AVATAR_MIN_PX} px
                    </p>
                    <p className="text-[11px] text-[#7E796F]">
                      {lang === 'hi'
                        ? 'गोलाकार क्रॉप · 288×288 पारदर्शी WebP के रूप में सेव होगा'
                        : 'Circular 1:1 crop · Saved as crisp 288×288 transparent WebP'}
                    </p>
                  </div>
                </button>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-[1fr_180px] gap-5 items-start">
                  {/* Interactive Circular Cropper Stage */}
                  <div className="space-y-3 flex flex-col items-center">
                    <div
                      data-testid="avatar-crop-stage"
                      onPointerDown={handlePointerDown}
                      onPointerMove={handlePointerMove}
                      onPointerUp={handlePointerUp}
                      onPointerCancel={handlePointerUp}
                      onWheel={handleWheel}
                      style={{
                        width: CROP_VIEWPORT_PX,
                        height: CROP_VIEWPORT_PX,
                        touchAction: 'none',
                        backgroundImage:
                          'linear-gradient(45deg, #22232c 25%, transparent 25%), linear-gradient(-45deg, #22232c 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #22232c 75%), linear-gradient(-45deg, transparent 75%, #22232c 75%)',
                        backgroundSize: '16px 16px',
                        backgroundPosition: '0 0, 0 8px, 8px -8px, -8px 0px',
                      }}
                      className="relative rounded-full overflow-hidden ring-2 ring-[#E5A93C] shadow-xl cursor-grab active:cursor-grabbing select-none bg-[#171820]"
                    >
                      <canvas
                        ref={cropperCanvasRef}
                        className="w-full h-full rounded-full object-cover block pointer-events-none"
                      />
                    </div>

                    <p className="text-[11px] text-[#9B968B] text-center">
                      {lang === 'hi'
                        ? 'हिलाने के लिए खींचें · ज़ूम के लिए पिंच या स्क्रॉल करें'
                        : 'Drag to reposition · Pinch or scroll to zoom'}
                    </p>

                    {/* Controls: Zoom + Rotate */}
                    <div className="w-full max-w-[300px] space-y-2.5 bg-[#0B0B0E] border border-white/10 rounded-xl p-3">
                      {/* Zoom Row */}
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          aria-label="Zoom out"
                          onClick={() => setZoomMultiplier((z) => Math.max(1, Number((z - 0.15).toFixed(2))))}
                          className="w-8 h-8 rounded-lg bg-white/[0.06] hover:bg-white/[0.12] text-[#F5F3EE] flex items-center justify-center shrink-0"
                        >
                          <Minus className="w-3.5 h-3.5" aria-hidden="true" />
                        </button>
                        <input
                          type="range"
                          aria-label="Zoom"
                          data-testid="avatar-zoom-slider"
                          min={1}
                          max={AVATAR_MAX_ZOOM_MULTIPLIER}
                          step={0.02}
                          value={zoomMultiplier}
                          onChange={(e) => setZoomMultiplier(Number(e.target.value))}
                          className="flex-1 accent-[#E5A93C]"
                        />
                        <button
                          type="button"
                          aria-label="Zoom in"
                          onClick={() =>
                            setZoomMultiplier((z) =>
                              Math.min(AVATAR_MAX_ZOOM_MULTIPLIER, Number((z + 0.15).toFixed(2)))
                            )
                          }
                          className="w-8 h-8 rounded-lg bg-white/[0.06] hover:bg-white/[0.12] text-[#F5F3EE] flex items-center justify-center shrink-0"
                        >
                          <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                        </button>
                      </div>

                      {/* Rotation Row */}
                      <div className="flex items-center justify-between gap-2 pt-1 border-t border-white/[0.06]">
                        <button
                          type="button"
                          data-testid="avatar-rotate-ccw-btn"
                          onClick={() => setBaseRotationDeg((r) => (r - 90) % 360)}
                          className="min-h-[34px] px-2.5 rounded-lg bg-white/[0.06] hover:bg-white/[0.12] text-[11px] font-medium text-[#F5F3EE] inline-flex items-center gap-1"
                        >
                          <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
                          -90°
                        </button>
                        <input
                          type="range"
                          aria-label="Straighten rotation"
                          min={-45}
                          max={45}
                          step={1}
                          value={fineRotationDeg}
                          onChange={(e) => setFineRotationDeg(Number(e.target.value))}
                          className="flex-1 accent-[#E5A93C]"
                        />
                        <button
                          type="button"
                          data-testid="avatar-rotate-cw-btn"
                          onClick={() => setBaseRotationDeg((r) => (r + 90) % 360)}
                          className="min-h-[34px] px-2.5 rounded-lg bg-white/[0.06] hover:bg-white/[0.12] text-[11px] font-medium text-[#F5F3EE] inline-flex items-center gap-1"
                        >
                          <RotateCw className="w-3.5 h-3.5" aria-hidden="true" />
                          +90°
                        </button>
                      </div>

                      <div className="flex items-center justify-between text-[10px] text-[#8A857B] pt-0.5">
                        <span>Zoom: {Math.round(zoomMultiplier * 100)}%</span>
                        <span>Rotate: {totalRotationDeg}°</span>
                        <button
                          type="button"
                          onClick={() => fileInputRef.current?.click()}
                          className="text-[#E5A93C] hover:underline font-medium"
                        >
                          {lang === 'hi' ? 'फ़ोटो बदलें' : 'Change photo'}
                        </button>
                      </div>
                    </div>
                  </div>

                  {/* Live Circular Output Preview */}
                  <div className="rounded-2xl bg-[#0B0B0E] border border-white/10 p-4 flex flex-col items-center gap-3 text-center">
                    <p className="text-[11px] uppercase tracking-wider font-semibold text-[#E5A93C]">
                      {lang === 'hi' ? 'लाइव प्रीव्यू' : 'Live Preview'}
                    </p>
                    <canvas
                      ref={previewCanvasRef}
                      data-testid="avatar-live-preview-canvas"
                      className="w-24 h-24 rounded-full object-cover ring-2 ring-[#E5A93C]/65 bg-transparent block"
                    />
                    <div className="text-[11px] text-[#A39E93] space-y-0.5">
                      <p className="font-mono-tabular text-[#D6D2C9]">
                        {AVATAR_OUTPUT_PX} × {AVATAR_OUTPUT_PX} px
                      </p>
                      <p>WebP · Transparent</p>
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3.5 border-t border-white/[0.08] bg-[#0E0E13] flex items-center justify-end gap-2.5 shrink-0">
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            className="min-h-[40px] px-4 rounded-xl bg-white/[0.06] hover:bg-white/[0.12] text-xs font-medium text-[#D6D2C9] transition-colors"
          >
            {lang === 'hi' ? 'रद्द करें' : 'Cancel'}
          </button>
          <button
            type="button"
            data-testid="avatar-save-btn"
            disabled={saving || (tab === 'upload' && !uploadedImage)}
            onClick={() => void handleSave()}
            className="min-h-[40px] px-5 rounded-xl bg-[#E5A93C] hover:bg-[#F3C669] disabled:opacity-50 text-[#0B0B0E] text-xs font-semibold inline-flex items-center gap-2 transition-colors"
          >
            {saving && <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />}
            {lang === 'hi' ? 'प्रोफ़ाइल फ़ोटो सेव करें' : 'Save Profile Picture'}
          </button>
        </div>
      </div>
    </div>
  );
};
