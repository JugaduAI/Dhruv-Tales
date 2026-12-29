/**
 * Shared identity, uniqueness, emoji restriction, and structured Backblaze B2
 * folder/filename rules used by both browser client and serverless/Worker APIs.
 */

export const DUPLICATE_CREATOR_ERROR = 'This username or name already exists.';
export const USER_CODE_LENGTH = 11;
export const SOFT_DELETE_TAG = '_dot';
export const STORAGE_ROOT_PREFIX = 'Dhruv-Tales';

const EMOJI_REGEX =
  /(\p{Extended_Pictographic}|\p{Emoji_Presentation}|\p{Regional_Indicator}|\uFE0F|\u200D)/u;

const USER_CODE_REGEX = /^[1-9][0-9]{10}$/;
const ALL_SAME_DIGIT_REGEX = /^([0-9])\1{10}$/;

/**
 * Returns true if the value is a valid 11-digit User ID:
 * - exactly 11 numeric digits
 * - first digit is NOT 0 (1-9)
 * - NOT all 11 digits identical (e.g. 11111111111 is rejected)
 */
export function isValidUserCode(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!USER_CODE_REGEX.test(trimmed)) return false;
  if (ALL_SAME_DIGIT_REGEX.test(trimmed)) return false;
  return true;
}

/**
 * Cryptographically generates a random valid 11-digit User ID.
 * Falls back to rejection sampling to avoid modulo bias.
 */
export function generateUserCode(): string {
  const randomDigit = (min: number, max: number): number => {
    const span = max - min + 1;
    const limit = 256 - (256 % span);
    const buf = new Uint8Array(1);
    while (true) {
      globalThis.crypto.getRandomValues(buf);
      if (buf[0] < limit) {
        return min + (buf[0] % span);
      }
    }
  };

  for (let attempt = 0; attempt < 20; attempt++) {
    let digits = String(randomDigit(1, 9));
    for (let i = 1; i < USER_CODE_LENGTH; i++) {
      digits += String(randomDigit(0, 9));
    }
    if (isValidUserCode(digits)) {
      return digits;
    }
  }
  return '10293847561';
}

/**
 * Detects emojis / pictographs / variation selectors / regional flags in user-entered names.
 */
export function containsEmoji(text: string): boolean {
  if (!text) return false;
  return EMOJI_REGEX.test(text);
}

export function validateNoEmoji(
  text: string,
  fieldLabel: string
): { valid: boolean; error?: string } {
  if (containsEmoji(text)) {
    return {
      valid: false,
      error: `Emojis are not allowed in ${fieldLabel}. Please use plain text without emojis.`,
    };
  }
  return { valid: true };
}

/**
 * Normalizes a creator/studio name or handle for case-insensitive uniqueness checks.
 */
export function normalizeCreatorIdentity(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ').toLowerCase();
}

export function normalizeHandleForCompare(raw: string): string {
  const cleaned = raw.trim().replace(/^@+/, '').replace(/\s+/g, '');
  return cleaned ? `@${cleaned.toLowerCase()}` : '';
}

export function formatCreatorHandle(raw: string, fallbackName = 'creator'): string {
  const source = raw.trim() || fallbackName;
  const cleaned = source
    .replace(/^@+/, '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '')
    .slice(0, 48);
  return `@${cleaned || 'creator'}`;
}

/**
 * Produces a strictly safe lowercase ASCII slug (letters, digits, single hyphens).
 * Strips emojis, Hindi/Devanagari marks, and unsafe characters.
 */
export function toSafeAsciiSlug(raw: string, fallback: string, maxLen = 48): string {
  const stripped = raw
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen)
    .replace(/-+$/g, '');
  return stripped || fallback;
}

/**
 * Generates a short immutable unique alphanumeric story folder ID (8 chars, e.g. k7m4p9q2).
 */
export function generateStoryFolderId(): string {
  const letters = 'abcdefghijklmnopqrstuvwxyz';
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const buf = new Uint8Array(8);
  globalThis.crypto.getRandomValues(buf);
  let out = letters[buf[0] % letters.length];
  for (let i = 1; i < 8; i++) {
    out += alphabet[buf[i] % alphabet.length];
  }
  return out;
}

export function isValidStoryFolderId(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  return /^[a-z0-9]{4,32}$/.test(value.trim());
}

export function buildCreatorFolderName(creatorNameOrSlug: string, userCode: string): string {
  const slug = toSafeAsciiSlug(creatorNameOrSlug, 'creator', 48);
  const safeCode = isValidUserCode(userCode) ? userCode.trim() : '00000000000';
  return `${slug}_${safeCode}`;
}

export function buildAdminFolderName(userCode: string): string {
  const safeCode = isValidUserCode(userCode) ? userCode.trim() : '00000000000';
  return `admin_${safeCode}`;
}

export function buildStoryFolderName(storyTitleOrSlug: string, storyFolderId: string): string {
  const slug = toSafeAsciiSlug(storyTitleOrSlug, 'story', 48);
  const safeId = toSafeAsciiSlug(storyFolderId, 's1', 32).replace(/-/g, '') || 's1';
  return `${slug}_${safeId}`;
}

export type StructuredMediaPurpose = 'audio' | 'video' | 'demo' | 'trailer' | 'cover';

const MEDIA_ASSET_ID_REGEX = /^[a-z0-9]{8,32}$/;

/**
 * Generates a collision-resistant lowercase hex media asset identifier (16 chars = 64 bits
 * of CSPRNG entropy via Web Crypto — zero Node.js built-ins, Cloudflare Worker safe).
 * Combined with the version prefix (e.g. `ep-1-v2-a1b2c3d4e5f60718.mp3`), guarantees
 * globally unique immutable object paths even under concurrent uploads.
 */
export function generateMediaAssetId(): string {
  const buf = new Uint8Array(8);
  globalThis.crypto.getRandomValues(buf);
  let out = '';
  for (let i = 0; i < buf.length; i++) {
    out += buf[i].toString(16).padStart(2, '0');
  }
  return out;
}

export function isValidMediaAssetId(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  return MEDIA_ASSET_ID_REGEX.test(value.trim());
}

export interface StructuredObjectPathInput {
  creatorFolder: string;
  storyTitleOrSlug: string;
  storyFolderId: string;
  purpose: StructuredMediaPurpose;
  episodeNumber?: number;
  version: number;
  /** Optional collision-resistant immutable identifier appended after `-v<N>`. */
  assetId?: string;
  ext: string;
}

/**
 * Builds the exact Backblaze B2 relative object path:
 *   Dhruv-Tales/<creatorSlug>_<11digitUserId>/<storySlug>_<storyFolderId>/
 *     cover/cover-v<N>.<ext>
 *     <storyFolderId>_trailer/trailer-v<N>.<ext>
 *     ep-<epNum>/audio/ep-<epNum>-v<N>.<ext>
 *     ep-<epNum>/video/ep-<epNum>-v<N>.<ext>
 *     ep-<epNum>/demo/ep-<epNum>-demo-v<N>.<ext>
 */
export function buildStructuredStoragePath(input: StructuredObjectPathInput): string {
  const rawCreatorFolder = input.creatorFolder.trim();
  if (!/^[a-z0-9-]+_[0-9]{11}$/.test(rawCreatorFolder)) {
    throw new Error('Invalid creator folder format.');
  }
  const cleanStoryFolderId = input.storyFolderId.trim().toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!cleanStoryFolderId || cleanStoryFolderId.length < 2) {
    throw new Error('Invalid story folder ID.');
  }
  const storyFolder = buildStoryFolderName(input.storyTitleOrSlug, cleanStoryFolderId);
  const version = Math.max(1, Math.floor(input.version));
  const ext = input.ext.trim().toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!ext) {
    throw new Error('Invalid file extension.');
  }

  const base = `${STORAGE_ROOT_PREFIX}/${rawCreatorFolder}/${storyFolder}`;
  const rawAssetId = typeof input.assetId === 'string' ? input.assetId.trim().toLowerCase() : '';
  if (rawAssetId && !MEDIA_ASSET_ID_REGEX.test(rawAssetId)) {
    throw new Error('Invalid media asset ID format.');
  }
  const versionSuffix = rawAssetId ? `-v${version}-${rawAssetId}` : `-v${version}`;

  if (input.purpose === 'cover') {
    return `${base}/cover/cover${versionSuffix}.${ext}`;
  }

  if (input.purpose === 'trailer') {
    return `${base}/${cleanStoryFolderId}_trailer/trailer${versionSuffix}.${ext}`;
  }

  const epNum = Math.max(1, Math.min(10000, Math.floor(input.episodeNumber ?? 1)));
  if (input.purpose === 'demo') {
    return `${base}/ep-${epNum}/demo/ep-${epNum}-demo${versionSuffix}.${ext}`;
  }
  if (input.purpose === 'video') {
    return `${base}/ep-${epNum}/video/ep-${epNum}${versionSuffix}.${ext}`;
  }
  return `${base}/ep-${epNum}/audio/ep-${epNum}${versionSuffix}.${ext}`;
}

export interface ParsedStructuredStoragePath {
  creatorFolder: string;
  storyFolder: string;
  storyFolderId: string;
  purpose: StructuredMediaPurpose;
  episodeNumber?: number;
  version: number;
  assetId?: string;
  ext: string;
}

const STRUCTURED_COVER_RE =
  /^Dhruv-Tales\/([a-z0-9-]+_[0-9]{11})\/([a-z0-9-]+_([a-z0-9]+))\/cover\/cover-v([1-9][0-9]*)(?:-([a-z0-9]{8,32}))?\.([a-z0-9]+)$/;
const STRUCTURED_TRAILER_RE =
  /^Dhruv-Tales\/([a-z0-9-]+_[0-9]{11})\/([a-z0-9-]+_([a-z0-9]+))\/([a-z0-9]+)_trailer\/trailer-v([1-9][0-9]*)(?:-([a-z0-9]{8,32}))?\.([a-z0-9]+)$/;
const STRUCTURED_EP_MEDIA_RE =
  /^Dhruv-Tales\/([a-z0-9-]+_[0-9]{11})\/([a-z0-9-]+_([a-z0-9]+))\/ep-([1-9][0-9]*)\/(audio|video)\/ep-([1-9][0-9]*)-v([1-9][0-9]*)(?:-([a-z0-9]{8,32}))?\.([a-z0-9]+)$/;
const STRUCTURED_EP_DEMO_RE =
  /^Dhruv-Tales\/([a-z0-9-]+_[0-9]{11})\/([a-z0-9-]+_([a-z0-9]+))\/ep-([1-9][0-9]*)\/demo\/ep-([1-9][0-9]*)-demo-v([1-9][0-9]*)(?:-([a-z0-9]{8,32}))?\.([a-z0-9]+)$/;

/**
 * Parses and strictly validates a structured `Dhruv-Tales/...` Backblaze B2 relative object path.
 * Accepts both legacy (`...-v1.mp3`) and collision-resistant (`...-v2-<assetId>.mp3`) paths.
 * Returns null if the path does not match the exact approved folder hierarchy.
 */
export function parseStructuredStoragePath(objectPath: string): ParsedStructuredStoragePath | null {
  if (typeof objectPath !== 'string') return null;
  const trimmed = objectPath.trim();
  if (!trimmed || trimmed.length > 512) return null;
  if (trimmed.includes('..') || trimmed.includes('\\') || trimmed.includes('?') || trimmed.includes('#')) {
    return null;
  }

  let m = STRUCTURED_COVER_RE.exec(trimmed);
  if (m) {
    return {
      creatorFolder: m[1],
      storyFolder: m[2],
      storyFolderId: m[3],
      purpose: 'cover',
      version: Number(m[4]),
      ...(m[5] ? { assetId: m[5] } : {}),
      ext: m[6],
    };
  }

  m = STRUCTURED_TRAILER_RE.exec(trimmed);
  if (m) {
    if (m[3] !== m[4]) return null;
    return {
      creatorFolder: m[1],
      storyFolder: m[2],
      storyFolderId: m[3],
      purpose: 'trailer',
      version: Number(m[5]),
      ...(m[6] ? { assetId: m[6] } : {}),
      ext: m[7],
    };
  }

  m = STRUCTURED_EP_MEDIA_RE.exec(trimmed);
  if (m) {
    if (m[4] !== m[6]) return null;
    return {
      creatorFolder: m[1],
      storyFolder: m[2],
      storyFolderId: m[3],
      purpose: m[5] as 'audio' | 'video',
      episodeNumber: Number(m[4]),
      version: Number(m[7]),
      ...(m[8] ? { assetId: m[8] } : {}),
      ext: m[9],
    };
  }

  m = STRUCTURED_EP_DEMO_RE.exec(trimmed);
  if (m) {
    if (m[4] !== m[5]) return null;
    return {
      creatorFolder: m[1],
      storyFolder: m[2],
      storyFolderId: m[3],
      purpose: 'demo',
      episodeNumber: Number(m[4]),
      version: Number(m[6]),
      ...(m[7] ? { assetId: m[7] } : {}),
      ext: m[8],
    };
  }

  return null;
}

/**
 * Returns true if the path represents a free-to-play asset (story cover, story trailer, or episode demo reel).
 */
export function isFreePreviewStoragePath(objectPath: string): boolean {
  const parsed = parseStructuredStoragePath(objectPath);
  if (!parsed) return false;
  return parsed.purpose === 'cover' || parsed.purpose === 'trailer' || parsed.purpose === 'demo';
}

/**
 * Extracts the next version number (1, 2, 3...) given existing object paths or version numbers.
 */
export function computeNextAssetVersion(existingVersions: Iterable<number>): number {
  let maxV = 0;
  for (const v of existingVersions) {
    if (Number.isFinite(v) && v > maxV) {
      maxV = Math.floor(v);
    }
  }
  return maxV + 1;
}

/**
 * Returns a deterministic 11-digit user code fallback for display safety if a DB row
 * has not yet been backfilled (never matches an invalid format).
 */
export function extractFileVersionFromPath(objectPath: string): number {
  const parsed = parseStructuredStoragePath(objectPath);
  return parsed?.version ?? 1;
}
