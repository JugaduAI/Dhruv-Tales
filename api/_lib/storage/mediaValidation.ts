/**
 * Strict validation for relative storage object paths, allowed media types,
 * upload size limits, versioned object key generation, and binary magic-byte checks.
 */

export type MediaCategory = 'audio' | 'video' | 'thumbnail';

export interface AllowedMediaFormat {
  ext: string;
  mimeType: string;
  category: MediaCategory;
  maxBytes: number;
}

const MB = 1024 * 1024;

export const ALLOWED_MEDIA_FORMATS: readonly AllowedMediaFormat[] = [
  { ext: 'mp3', mimeType: 'audio/mpeg', category: 'audio', maxBytes: 250 * MB },
  { ext: 'aac', mimeType: 'audio/aac', category: 'audio', maxBytes: 250 * MB },
  { ext: 'm4a', mimeType: 'audio/mp4', category: 'audio', maxBytes: 250 * MB },
  { ext: 'mp4', mimeType: 'video/mp4', category: 'video', maxBytes: 1024 * MB },
  { ext: 'webm', mimeType: 'video/webm', category: 'video', maxBytes: 1024 * MB },
  { ext: 'webp', mimeType: 'image/webp', category: 'thumbnail', maxBytes: 10 * MB },
  { ext: 'jpg', mimeType: 'image/jpeg', category: 'thumbnail', maxBytes: 10 * MB },
  { ext: 'png', mimeType: 'image/png', category: 'thumbnail', maxBytes: 10 * MB },
];

const MIME_ALIASES: Record<string, string> = {
  'audio/mp3': 'audio/mpeg',
  'audio/mpeg3': 'audio/mpeg',
  'audio/x-mpeg-3': 'audio/mpeg',
  'audio/x-m4a': 'audio/mp4',
  'audio/m4a': 'audio/mp4',
  'audio/x-aac': 'audio/aac',
  'video/x-m4v': 'video/mp4',
  'image/jpeg': 'image/jpeg',
  'image/jpg': 'image/jpeg',
};

export function normalizeMediaMimeType(raw: string): string {
  const base = raw.trim().toLowerCase().split(';')[0]?.trim() ?? '';
  return MIME_ALIASES[base] ?? base;
}

export function extractFileExtension(fileName: string): string {
  const clean = fileName.trim().toLowerCase();
  const lastDot = clean.lastIndexOf('.');
  if (lastDot < 0) return '';
  return clean.slice(lastDot + 1).replace(/[^a-z0-9]/g, '');
}

export function resolveAllowedMediaFormat(input: {
  fileName?: string;
  mimeType?: string;
  expectedCategory?: MediaCategory;
}): AllowedMediaFormat | null {
  const normalizedMime = input.mimeType ? normalizeMediaMimeType(input.mimeType) : '';
  const ext = input.fileName ? extractFileExtension(input.fileName) : '';
  const normalizedExt = ext === 'jpeg' ? 'jpg' : ext;

  let matched = ALLOWED_MEDIA_FORMATS.find(
    (f) => f.mimeType === normalizedMime && (!normalizedExt || f.ext === normalizedExt)
  );
  if (!matched && normalizedMime) {
    matched = ALLOWED_MEDIA_FORMATS.find((f) => f.mimeType === normalizedMime);
  }
  if (!matched && normalizedExt) {
    matched = ALLOWED_MEDIA_FORMATS.find((f) => f.ext === normalizedExt);
  }
  if (!matched) return null;
  if (input.expectedCategory && matched.category !== input.expectedCategory) {
    // Allow video/mp4 or video/webm only for video; reject cross-category mismatches
    return null;
  }
  return matched;
}

/**
 * Validates that a database object key is strictly a safe relative path
 * (never a full URL, never absolute, never containing `..`, backslashes, or query strings).
 */
export function isValidRelativeObjectPath(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) return false;
  if (trimmed.startsWith('/') || trimmed.endsWith('/')) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return false; // reject http:, https:, javascript:, data:, etc.
  if (trimmed.includes('\\') || trimmed.includes('?') || trimmed.includes('#') || trimmed.includes('\0')) {
    return false;
  }
  const segments = trimmed.split('/');
  if (segments.length < 2) return false;
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') return false;
    if (!/^[a-zA-Z0-9._-]+$/.test(seg)) return false;
  }
  const root = segments[0];
  return (
    root === 'audio' ||
    root === 'video' ||
    root === 'thumbnails' ||
    root === 'trailers' ||
    root === 'demos'
  );
}

function sanitizeSlugSegment(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return cleaned || fallback;
}

function randomShortToken(): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Generates a unique, immutable, versioned relative object path.
 * Never embeds provider names or domains so the object path migrates cleanly between
 * Backblaze B2, Cloudflare R2, AWS S3, or any other S3-compatible provider.
 */
export function generateVersionedObjectPath(input: {
  category: MediaCategory;
  storyId: string;
  episodeId?: string;
  ext: string;
  purpose?: 'episode' | 'trailer' | 'demo' | 'cover';
  nowMs?: number;
  suffix?: string;
}): string {
  const storySeg = sanitizeSlugSegment(input.storyId, 'story');
  const ext = input.ext.trim().toLowerCase().replace(/[^a-z0-9]/g, '') || 'bin';
  const versionStamp = Math.floor((input.nowMs ?? Date.now()) / 1000).toString(36);
  const rand = input.suffix ? sanitizeSlugSegment(input.suffix, randomShortToken()) : randomShortToken();

  if (input.category === 'thumbnail' || input.purpose === 'cover') {
    return `thumbnails/${storySeg}/cover-v${versionStamp}-${rand}.${ext}`;
  }

  const root =
    input.purpose === 'trailer'
      ? 'trailers'
      : input.purpose === 'demo'
        ? 'demos'
        : input.category;

  const epSeg = input.episodeId
    ? sanitizeSlugSegment(input.episodeId, 'ep')
    : input.purpose === 'trailer'
      ? 'intro'
      : 'asset';

  return `${root}/${storySeg}/${epSeg}-v${versionStamp}-${rand}.${ext}`;
}

export function inferMimeFromObjectPath(objectPath: string): string {
  const ext = extractFileExtension(objectPath);
  const matched = ALLOWED_MEDIA_FORMATS.find((f) => f.ext === (ext === 'jpeg' ? 'jpg' : ext));
  return matched?.mimeType ?? 'application/octet-stream';
}

export function inferCategoryFromObjectPath(objectPath: string): MediaCategory {
  if (objectPath.startsWith('video/')) return 'video';
  if (objectPath.startsWith('thumbnails/')) return 'thumbnail';
  const ext = extractFileExtension(objectPath);
  if (ext === 'mp4' || ext === 'webm') return 'video';
  if (ext === 'webp' || ext === 'jpg' || ext === 'jpeg' || ext === 'png') return 'thumbnail';
  return 'audio';
}

function readAscii(bytes: Uint8Array, start: number, end: number): string {
  let out = '';
  for (let i = start; i < Math.min(end, bytes.length); i++) {
    out += String.fromCharCode(bytes[i]);
  }
  return out;
}

/**
 * Inspects actual leading magic bytes of an uploaded object to verify its binary content
 * matches the claimed media format (prevents uploading HTML/EXE/scripts disguised as MP3/MP4).
 */
export function verifyMediaMagicBytes(
  headerBytes: Uint8Array,
  expectedExt: string
): { valid: boolean; detected: string } {
  if (headerBytes.length < 4) {
    return { valid: false, detected: 'too_short' };
  }
  const ext = expectedExt.toLowerCase();

  // MP3: ID3 tag or MPEG audio frame sync (0xFF 0xE0..0xFF)
  if (ext === 'mp3') {
    const isId3 = headerBytes[0] === 0x49 && headerBytes[1] === 0x44 && headerBytes[2] === 0x33;
    const isMpegSync = headerBytes[0] === 0xff && (headerBytes[1] & 0xe0) === 0xe0;
    return { valid: isId3 || isMpegSync, detected: isId3 ? 'mp3-id3' : isMpegSync ? 'mp3-frame' : 'unknown' };
  }

  // AAC: ADTS frame sync (0xFF 0xF0..0xFF) or ADIF or MP4 ftyp box
  if (ext === 'aac') {
    const isAdts = headerBytes[0] === 0xff && (headerBytes[1] & 0xf0) === 0xf0;
    const isAdif = readAscii(headerBytes, 0, 4) === 'ADIF';
    const isFtyp = headerBytes.length >= 8 && readAscii(headerBytes, 4, 8) === 'ftyp';
    return {
      valid: isAdts || isAdif || isFtyp,
      detected: isAdts ? 'aac-adts' : isAdif ? 'aac-adif' : isFtyp ? 'aac-ftyp' : 'unknown',
    };
  }

  // M4A / MP4: ISO BMFF `ftyp` box at offset 4
  if (ext === 'm4a' || ext === 'mp4') {
    const isFtyp = headerBytes.length >= 8 && readAscii(headerBytes, 4, 8) === 'ftyp';
    return { valid: isFtyp, detected: isFtyp ? 'iso-bmff-ftyp' : 'unknown' };
  }

  // WebM: EBML header 0x1A 0x45 0xDF 0xA3
  if (ext === 'webm') {
    const isEbml =
      headerBytes[0] === 0x1a &&
      headerBytes[1] === 0x45 &&
      headerBytes[2] === 0xdf &&
      headerBytes[3] === 0xa3;
    return { valid: isEbml, detected: isEbml ? 'webm-ebml' : 'unknown' };
  }

  // WebP: RIFF....WEBP
  if (ext === 'webp') {
    const isWebp =
      headerBytes.length >= 12 &&
      readAscii(headerBytes, 0, 4) === 'RIFF' &&
      readAscii(headerBytes, 8, 12) === 'WEBP';
    return { valid: isWebp, detected: isWebp ? 'webp' : 'unknown' };
  }

  // PNG: 89 50 4E 47
  if (ext === 'png') {
    const isPng =
      headerBytes[0] === 0x89 &&
      headerBytes[1] === 0x50 &&
      headerBytes[2] === 0x4e &&
      headerBytes[3] === 0x47;
    return { valid: isPng, detected: isPng ? 'png' : 'unknown' };
  }

  // JPEG: FF D8 FF
  if (ext === 'jpg' || ext === 'jpeg') {
    const isJpg = headerBytes[0] === 0xff && headerBytes[1] === 0xd8 && headerBytes[2] === 0xff;
    return { valid: isJpg, detected: isJpg ? 'jpeg' : 'unknown' };
  }

  return { valid: false, detected: 'unsupported_ext' };
}
