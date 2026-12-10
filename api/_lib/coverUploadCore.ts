/**
 * Edge-safe story cover image upload validation & Supabase Storage persistence (zero Node built-ins).
 * Strictly validates raster image magic bytes (JPEG, PNG, WebP, GIF — never SVG/HTML)
 * and uploads to the public `story-covers` bucket in Supabase Storage.
 */

export const COVER_STORAGE_BUCKET = 'story-covers';
export const MAX_COVER_UPLOAD_BYTES = 2 * 1024 * 1024; // 2 MB decoded raster image cap

export type AllowedCoverMime = 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif';

const MIME_TO_EXT: Record<AllowedCoverMime, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

/**
 * Inspects leading binary magic bytes to determine the true raster image format.
 * Returns null for SVG, HTML, scripts, or unrecognized binary formats.
 */
export function detectRasterImageMime(bytes: Uint8Array): AllowedCoverMime | null {
  if (bytes.length < 12) return null;

  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }

  // WebP: "RIFF" .... "WEBP"
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }

  // GIF: "GIF87a" or "GIF89a"
  if (
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return 'image/gif';
  }

  return null;
}

export function decodeBase64ImagePayload(raw: string):
  | { ok: true; bytes: Uint8Array; mimeType: AllowedCoverMime; ext: string }
  | { ok: false; error: string } {
  if (!raw || typeof raw !== 'string') {
    return { ok: false, error: 'Image file data is required.' };
  }

  const trimmed = raw.trim();
  // Strip optional data URI prefix (`data:image/jpeg;base64,...`) safely before decoding
  const commaIdx = trimmed.indexOf(',');
  const base64Part = trimmed.startsWith('data:') && commaIdx > 0 ? trimmed.slice(commaIdx + 1) : trimmed;
  const cleaned = base64Part.replace(/\s+/g, '');

  if (!cleaned || !/^[A-Za-z0-9+/=]+$/.test(cleaned)) {
    return { ok: false, error: 'Invalid image encoding.' };
  }

  // Fast pre-check before decoding (~3/4 decoded byte ratio)
  const approxBytes = Math.floor((cleaned.length * 3) / 4);
  if (approxBytes > MAX_COVER_UPLOAD_BYTES + 64) {
    return {
      ok: false,
      error: 'Cover image is too large. Please upload an image under 2 MB.',
    };
  }

  let bytes: Uint8Array;
  try {
    const binary = atob(cleaned);
    bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
  } catch {
    return { ok: false, error: 'Could not decode image file.' };
  }

  if (bytes.length === 0 || bytes.length > MAX_COVER_UPLOAD_BYTES) {
    return {
      ok: false,
      error: 'Cover image must be between 1 byte and 2 MB.',
    };
  }

  const detectedMime = detectRasterImageMime(bytes);
  if (!detectedMime) {
    return {
      ok: false,
      error: 'Only JPG, PNG, WebP, or GIF image files are allowed.',
    };
  }

  return {
    ok: true,
    bytes,
    mimeType: detectedMime,
    ext: MIME_TO_EXT[detectedMime],
  };
}

export function buildCoverObjectPath(uid: string, ext: string): string {
  const safeUid = uid.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) || 'creator';
  const randBytes = new Uint8Array(6);
  crypto.getRandomValues(randBytes);
  let randHex = '';
  for (let i = 0; i < randBytes.length; i += 1) {
    randHex += randBytes[i].toString(16).padStart(2, '0');
  }
  return `covers/${safeUid}/${Date.now()}-${randHex}.${ext}`;
}

export async function uploadCoverToSupabaseStorage(options: {
  supabaseUrl: string;
  serviceRoleKey: string;
  uid: string;
  bytes: Uint8Array;
  mimeType: AllowedCoverMime;
  ext: string;
  fetchImpl?: typeof fetch;
}): Promise<{ publicUrl: string; objectPath: string }> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const baseUrl = options.supabaseUrl.replace(/\/+$/, '');
  const objectPath = buildCoverObjectPath(options.uid, options.ext);

  const authHeaders = {
    apikey: options.serviceRoleKey,
    Authorization: `Bearer ${options.serviceRoleKey}`,
  };

  const uploadOnce = async (): Promise<Response> =>
    fetchImpl(`${baseUrl}/storage/v1/object/${COVER_STORAGE_BUCKET}/${objectPath}`, {
      method: 'POST',
      headers: {
        ...authHeaders,
        'Content-Type': options.mimeType,
        'x-upsert': 'true',
        'cache-control': '31536000',
      },
      body: options.bytes as unknown as BodyInit,
    });

  let uploadRes = await uploadOnce();

  // If the public bucket does not exist yet on this Supabase project, create it automatically and retry once
  if (!uploadRes.ok && (uploadRes.status === 400 || uploadRes.status === 404)) {
    const errText = await uploadRes.text().catch(() => '');
    if (errText.toLowerCase().includes('bucket') || uploadRes.status === 404) {
      await fetchImpl(`${baseUrl}/storage/v1/bucket`, {
        method: 'POST',
        headers: {
          ...authHeaders,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          id: COVER_STORAGE_BUCKET,
          name: COVER_STORAGE_BUCKET,
          public: true,
          file_size_limit: MAX_COVER_UPLOAD_BYTES,
          allowed_mime_types: ['image/jpeg', 'image/png', 'image/webp', 'image/gif'],
        }),
      }).catch(() => undefined);

      uploadRes = await uploadOnce();
    } else {
      throw new Error(errText || `Storage upload failed (${uploadRes.status}).`);
    }
  }

  if (!uploadRes.ok) {
    const errText = await uploadRes.text().catch(() => '');
    throw new Error(errText || `Cover image upload failed (${uploadRes.status}).`);
  }

  const publicUrl = `${baseUrl}/storage/v1/object/public/${COVER_STORAGE_BUCKET}/${objectPath}`;
  return { publicUrl, objectPath };
}
