/**
 * Pure validation, geometry, and circular transparent WebP export helpers
 * for custom profile picture uploads matching the 40 default 288x288 avatars.
 */

export const AVATAR_ACCEPTED_MIME_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
] as const;

export const AVATAR_ACCEPTED_EXTENSIONS = ['jpg', 'jpeg', 'png', 'webp'] as const;

export const AVATAR_MAX_BYTES = 5 * 1024 * 1024; // 5 MB
export const AVATAR_MIN_PX = 288;
export const AVATAR_OUTPUT_PX = 288;
export const AVATAR_MAX_ZOOM_MULTIPLIER = 4;
export const AVATAR_MAX_DATA_URL_CHARS = 280_000;

export interface AvatarFileCheckInput {
  name: string;
  type: string;
  size: number;
}

export interface AvatarValidationResult {
  valid: boolean;
  error?: string;
}

/**
 * Validates file type (JPG, JPEG, PNG, WebP) and file size (<= 5 MB).
 */
export function validateAvatarFile(file: AvatarFileCheckInput): AvatarValidationResult {
  const mime = (file.type || '').trim().toLowerCase();
  const extMatch = /\.([a-z0-9]+)$/i.exec((file.name || '').trim());
  const ext = extMatch ? extMatch[1].toLowerCase() : '';

  const mimeOk =
    mime === 'image/jpeg' || mime === 'image/jpg' || mime === 'image/png' || mime === 'image/webp';
  const extOk = (AVATAR_ACCEPTED_EXTENSIONS as readonly string[]).includes(ext);

  if (!mimeOk && !extOk) {
    return {
      valid: false,
      error: 'Please choose a JPG, JPEG, PNG, or WebP image.',
    };
  }
  if (!Number.isFinite(file.size) || file.size <= 0) {
    return {
      valid: false,
      error: 'Selected image appears to be empty.',
    };
  }
  if (file.size > AVATAR_MAX_BYTES) {
    return {
      valid: false,
      error: 'Image must be 5 MB or smaller.',
    };
  }
  return { valid: true };
}

/**
 * Validates minimum resolution (288 x 288 px).
 */
export function validateAvatarDimensions(width: number, height: number): AvatarValidationResult {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return {
      valid: false,
      error: 'Could not read image dimensions.',
    };
  }
  if (width < AVATAR_MIN_PX || height < AVATAR_MIN_PX) {
    return {
      valid: false,
      error: `Image must be at least ${AVATAR_MIN_PX} × ${AVATAR_MIN_PX} px (selected: ${Math.round(width)} × ${Math.round(height)} px).`,
    };
  }
  return { valid: true };
}

/**
 * Computes the minimum uniform scale factor required so that a rotated image
 * ALWAYS covers the entire square/circular viewport with ZERO empty space,
 * zero stretching, and zero distortion.
 */
export function computeMinCoverScale(
  naturalWidth: number,
  naturalHeight: number,
  viewportSize: number,
  rotationDeg = 0
): number {
  const safeW = Math.max(1, naturalWidth);
  const safeH = Math.max(1, naturalHeight);
  const safeVP = Math.max(1, viewportSize);

  const rad = (rotationDeg * Math.PI) / 180;
  const c = Math.abs(Math.cos(rad));
  const s = Math.abs(Math.sin(rad));

  // For a square/circle of side `safeVP` centered inside a rotated rectangle (safeW x safeH),
  // rotating the viewport square corners (±r, ±r) into image local space requires:
  // |±r cos θ ± r sin θ| <= scale * safeW / 2  AND  |±r sin θ ± r cos θ| <= scale * safeH / 2
  // Max extent in each axis is r * (|cos θ| + |sin θ|).
  const factor = c + s;
  const requiredScaleX = (safeVP * factor) / safeW;
  const requiredScaleY = (safeVP * factor) / safeH;

  return Math.max(requiredScaleX, requiredScaleY);
}

/**
 * Computes maximum valid pan offsets (in viewport CSS px) so the circular crop
 * never exposes any empty space outside the rotated image bounds.
 */
export function clampAvatarOffset(
  offsetX: number,
  offsetY: number,
  naturalWidth: number,
  naturalHeight: number,
  viewportSize: number,
  scale: number,
  rotationDeg = 0
): { x: number; y: number } {
  const safeW = Math.max(1, naturalWidth);
  const safeH = Math.max(1, naturalHeight);
  const safeVP = Math.max(1, viewportSize);
  const minScale = computeMinCoverScale(safeW, safeH, safeVP, rotationDeg);
  const effectiveScale = Math.max(minScale, scale);

  const halfW = (safeW * effectiveScale) / 2;
  const halfH = (safeH * effectiveScale) / 2;
  const halfVP = safeVP / 2;

  const rad = (rotationDeg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);

  // Transform offset into image-local coordinates where the rotated viewport
  // fits inside [-halfW, +halfW] x [-halfH, +halfH].
  const vpHalfExtent = halfVP * (Math.abs(c) + Math.abs(s));
  const maxLocalX = Math.max(0, halfW - vpHalfExtent);
  const maxLocalY = Math.max(0, halfH - vpHalfExtent);

  const localX = offsetX * c + offsetY * s;
  const localY = -offsetX * s + offsetY * c;

  const clampedLocalX = Math.max(-maxLocalX, Math.min(maxLocalX, localX));
  const clampedLocalY = Math.max(-maxLocalY, Math.min(maxLocalY, localY));

  return {
    x: clampedLocalX * c - clampedLocalY * s,
    y: clampedLocalX * s + clampedLocalY * c,
  };
}

export interface AvatarCropTransform {
  offsetX: number;
  offsetY: number;
  scale: number;
  rotationDeg: number;
  viewportSize: number;
}

/**
 * Draws the user's image into a circular clipped 288x288 canvas with transparent
 * pixels outside the circle (matching the 40 default avatars) and preserves
 * the original image colors/appearance without filters or stretching.
 */
export function drawCircularAvatarToCanvas(
  canvas: HTMLCanvasElement,
  image: CanvasImageSource,
  naturalWidth: number,
  naturalHeight: number,
  transform: AvatarCropTransform,
  outputSize = AVATAR_OUTPUT_PX
): void {
  canvas.width = outputSize;
  canvas.height = outputSize;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const ratio = outputSize / Math.max(1, transform.viewportSize);
  const minScale = computeMinCoverScale(
    naturalWidth,
    naturalHeight,
    transform.viewportSize,
    transform.rotationDeg
  );
  const safeScale = Math.max(minScale, transform.scale);
  const clamped = clampAvatarOffset(
    transform.offsetX,
    transform.offsetY,
    naturalWidth,
    naturalHeight,
    transform.viewportSize,
    safeScale,
    transform.rotationDeg
  );

  // Transparent background outside the circle
  ctx.clearRect(0, 0, outputSize, outputSize);
  ctx.save();
  ctx.beginPath();
  ctx.arc(outputSize / 2, outputSize / 2, outputSize / 2, 0, Math.PI * 2);
  ctx.closePath();
  ctx.clip();

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  ctx.translate(outputSize / 2 + clamped.x * ratio, outputSize / 2 + clamped.y * ratio);
  ctx.rotate((transform.rotationDeg * Math.PI) / 180);

  const drawW = naturalWidth * safeScale * ratio;
  const drawH = naturalHeight * safeScale * ratio;
  ctx.drawImage(image, -drawW / 2, -drawH / 2, drawW, drawH);
  ctx.restore();
}

/**
 * Exports a crisp 288x288 circular transparent WebP data URL, stepping down
 * compression quality only if needed to keep the stored payload lightweight.
 */
export function exportCircularAvatarWebpDataUrl(
  image: CanvasImageSource,
  naturalWidth: number,
  naturalHeight: number,
  transform: AvatarCropTransform
): string {
  const canvas = document.createElement('canvas');
  drawCircularAvatarToCanvas(canvas, image, naturalWidth, naturalHeight, transform, AVATAR_OUTPUT_PX);

  const qualities = [0.88, 0.82, 0.74, 0.64, 0.54];
  let best = '';
  for (const q of qualities) {
    const candidate = canvas.toDataURL('image/webp', q);
    best = candidate;
    if (candidate.startsWith('data:image/webp') && candidate.length <= AVATAR_MAX_DATA_URL_CHARS) {
      return candidate;
    }
  }
  return best;
}

/**
 * Safely checks whether an avatar URL can be rendered inside <img>.
 * Allows relative app asset paths (/assets/...), HTTPS URLs, and strictly
 * compressed circular WebP data URLs (never SVG or arbitrary HTML/JS schemes).
 */
export function isSafeAvatarUrl(rawUrl: string | null | undefined): rawUrl is string {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('/assets/') && !trimmed.includes('..')) return true;
  if (/^data:image\/webp;base64,[A-Za-z0-9+/=]+$/.test(trimmed)) {
    return trimmed.length <= 300_000;
  }
  if (/^https:\/\//i.test(trimmed)) {
    return !/drive\.google\.com|googleusercontent\.com/i.test(trimmed);
  }
  return false;
}
