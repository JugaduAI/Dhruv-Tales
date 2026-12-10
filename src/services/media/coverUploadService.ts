import { buildApiUnavailableMessage, fetchApiJson } from '../api/apiClient';

const ALLOWED_LOCAL_IMAGE_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
]);

const MAX_RAW_FILE_BYTES = 12 * 1024 * 1024; // 12 MB pre-compression limit
const TARGET_UPLOAD_BYTES = 1.4 * 1024 * 1024; // Keep encoded binary well below server's 2 MB cap
const MAX_DIMENSION_PX = 1600;

function readFileAsDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error('Unable to read image file.'));
      }
    };
    reader.onerror = () => reject(new Error('Unable to read image file from your device.'));
    reader.readAsDataURL(file);
  });
}

function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Could not decode the selected image.'));
    img.src = src;
  });
}

/**
 * Validates and compresses large local images (e.g. high-res phone photos) to crisp
 * web-ready JPEG/WebP data URLs while preserving small PNG/GIF/WebP files as-is.
 */
async function prepareCoverImageDataUrl(file: File): Promise<string> {
  if (!ALLOWED_LOCAL_IMAGE_TYPES.has(file.type)) {
    throw new Error('Please choose a JPG, PNG, WebP, or GIF image file.');
  }
  if (file.size <= 0) {
    throw new Error('The selected image file is empty.');
  }
  if (file.size > MAX_RAW_FILE_BYTES) {
    throw new Error('Image is too large (max 12 MB). Please choose a smaller image.');
  }

  // Keep small GIFs (possibly animated) and already-compact images intact
  if (file.size <= TARGET_UPLOAD_BYTES && file.type === 'image/gif') {
    return readFileAsDataUrl(file);
  }

  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await loadImageElement(objectUrl);
    const origWidth = img.naturalWidth || img.width;
    const origHeight = img.naturalHeight || img.height;

    // If image is already compact and within 1280px, preserve original file bytes directly
    if (
      file.size <= TARGET_UPLOAD_BYTES &&
      origWidth <= MAX_DIMENSION_PX &&
      origHeight <= MAX_DIMENSION_PX
    ) {
      return await readFileAsDataUrl(file);
    }

    const scale = Math.min(1, MAX_DIMENSION_PX / Math.max(origWidth, origHeight, 1));
    const width = Math.max(1, Math.round(origWidth * scale));
    const height = Math.max(1, Math.round(origHeight * scale));

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return await readFileAsDataUrl(file);
    }

    ctx.drawImage(img, 0, 0, width, height);

    const preferMime = file.type === 'image/png' ? 'image/webp' : 'image/jpeg';
    let dataUrl = canvas.toDataURL(preferMime, 0.86);
    if (dataUrl.length > 2_000_000) {
      dataUrl = canvas.toDataURL('image/jpeg', 0.74);
    }
    if (dataUrl.length > 2_400_000) {
      dataUrl = canvas.toDataURL('image/jpeg', 0.62);
    }
    return dataUrl;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

/**
 * Compresses (if needed) and uploads a local cover image to Supabase Storage via `/api/media/upload-cover`.
 */
export async function uploadCoverImageFile(file: File): Promise<{ url: string }> {
  const dataBase64 = await prepareCoverImageDataUrl(file);

  const res = await fetchApiJson<{
    ok?: boolean;
    url?: string;
    error?: string;
  }>('/api/media/upload-cover', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ dataBase64 }),
  });

  if (res.unreachable) {
    throw new Error(buildApiUnavailableMessage('/api/media/upload-cover', res));
  }

  if (!res.ok || !res.data?.url) {
    throw new Error(res.error || 'Could not upload cover image. Please try again.');
  }

  return { url: res.data.url };
}
