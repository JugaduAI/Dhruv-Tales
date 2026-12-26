/**
 * Gcore CDN secure URL signing & immutable cache-control helpers.
 *
 * Implements Gcore's standard MD5 Secure Token format (compatible with Nginx
 * secure_link / Gcore CDN Secure Token option):
 *   md5 = URL-safe Base64 (no padding) of MD5("<expires><path> <secret>")
 *   https://<cdn-host>/<objectPath>?md5=<token>&expires=<unix_seconds>
 *
 * Pure JS MD5 implementation (zero Node built-ins) so it runs identically on
 * Cloudflare Workers, Vercel, Netlify, and Node.js.
 *
 * Cache Strategy:
 * - Gcore strips `?md5` & `?expires` from the cache key after verifying the token
 *   (configured in Gcore CDN -> Cache -> Query String / Secure Token), so every
 *   authorized listener hits the exact same cached edge object without cache
 *   fragmentation while unauthorized or expired requests are rejected with 403/410.
 * - For versioned immutable media files, origin returns:
 *   `public, max-age=31536000, immutable` (fetched via Gcore Origin Shielding).
 * - For fallback tokenized proxy streaming (when Gcore Secure Token is not enabled),
 *   responses use `private, no-store` so shared caches never leak premium media.
 */

import type { CdnConfig } from './storageConfig.js';

export const IMMUTABLE_MEDIA_CACHE_CONTROL = 'public, max-age=31536000, immutable';
export const PRIVATE_PROXY_CACHE_CONTROL = 'private, no-store';

/** Pure RFC 1321 MD5 returning 16 raw bytes (required specifically for Gcore/Nginx secure_link). */
function md5Bytes(input: string): Uint8Array {
  const utf8 = new TextEncoder().encode(input);
  const len = utf8.length;
  const paddedLen = ((len + 8) >>> 6 << 6) + 64;
  const msg = new Uint8Array(paddedLen);
  msg.set(utf8);
  msg[len] = 0x80;
  const bitLen = len * 8;
  const dv = new DataView(msg.buffer);
  dv.setUint32(paddedLen - 8, bitLen >>> 0, true);
  dv.setUint32(paddedLen - 4, Math.floor(bitLen / 0x100000000), true);

  const S = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
  ];
  const K = new Uint32Array(64);
  for (let i = 0; i < 64; i++) {
    K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0;
  }

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;

  for (let offset = 0; offset < paddedLen; offset += 64) {
    const M = new Uint32Array(16);
    for (let j = 0; j < 16; j++) {
      M[j] = dv.getUint32(offset + j * 4, true);
    }

    let A = a0;
    let B = b0;
    let C = c0;
    let D = d0;

    for (let i = 0; i < 64; i++) {
      let F = 0;
      let g = 0;
      if (i < 16) {
        F = (B & C) | (~B & D);
        g = i;
      } else if (i < 32) {
        F = (D & B) | (~D & C);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        F = B ^ C ^ D;
        g = (3 * i + 5) % 16;
      } else {
        F = C ^ (B | ~D);
        g = (7 * i) % 16;
      }
      F = (F + A + K[i] + M[g]) >>> 0;
      A = D;
      D = C;
      C = B;
      B = (B + ((F << S[i]) | (F >>> (32 - S[i])))) >>> 0;
    }

    a0 = (a0 + A) >>> 0;
    b0 = (b0 + B) >>> 0;
    c0 = (c0 + C) >>> 0;
    d0 = (d0 + D) >>> 0;
  }

  const out = new Uint8Array(16);
  const outDv = new DataView(out.buffer);
  outDv.setUint32(0, a0, true);
  outDv.setUint32(4, b0, true);
  outDv.setUint32(8, c0, true);
  outDv.setUint32(12, d0, true);
  return out;
}

function toBase64UrlNoPad(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

/**
 * Generates an expiring Gcore CDN Secure Token URL for a private media object.
 * Does NOT expose the origin bucket URL or storage credentials.
 */
export function signGcoreCdnUrl(input: {
  cdn: CdnConfig;
  objectPath: string;
  ttlSec?: number;
  nowMs?: number;
}): { url: string; expiresAt: number; cacheKeyPath: string } {
  if (!input.cdn.baseUrl || !input.cdn.signingSecret || input.cdn.signingSecret.length < 16) {
    throw new Error('CDN_BASE_URL and CDN_SIGNING_SECRET (16+ chars) must be configured for CDN signed URLs.');
  }

  const nowMs = input.nowMs ?? Date.now();
  const ttlSec = Math.min(3600, Math.max(60, Math.floor(input.ttlSec ?? input.cdn.signedUrlTtlSec)));
  const expiresSec = Math.floor(nowMs / 1000) + ttlSec;

  const cleanPath = `/${input.objectPath.replace(/^\/+/, '')}`;
  const encodedPath = cleanPath
    .split('/')
    .map((seg, i) => (i === 0 ? '' : encodeURIComponent(seg)))
    .join('/');

  // Official Gcore Secure Token formula (Plain Token / no IP binding):
  // MD5("<expires><path> <secret>") — space before secret is mandatory!
  const token = toBase64UrlNoPad(md5Bytes(`${expiresSec}${encodedPath} ${input.cdn.signingSecret}`));
  const base = input.cdn.baseUrl.replace(/\/+$/, '');
  const signedUrl = `${base}${encodedPath}?md5=${encodeURIComponent(token)}&expires=${expiresSec}`;

  return {
    url: signedUrl,
    expiresAt: expiresSec * 1000,
    cacheKeyPath: encodedPath,
  };
}

/**
 * Verifies a Gcore Secure Token query pair (useful in tests & edge validation).
 */
export function verifyGcoreSecureToken(input: {
  encodedPath: string;
  md5: string;
  expiresSec: number;
  secret: string;
  nowMs?: number;
}): { valid: boolean; reason?: 'expired' | 'invalid_signature' } {
  const nowSec = Math.floor((input.nowMs ?? Date.now()) / 1000);
  if (!Number.isFinite(input.expiresSec) || input.expiresSec < nowSec) {
    return { valid: false, reason: 'expired' };
  }
  const expected = toBase64UrlNoPad(md5Bytes(`${input.expiresSec}${input.encodedPath} ${input.secret}`));
  if (expected.length !== input.md5.length) {
    return { valid: false, reason: 'invalid_signature' };
  }
  // Constant-time comparison
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= expected.charCodeAt(i) ^ input.md5.charCodeAt(i);
  }
  return diff === 0 ? { valid: true } : { valid: false, reason: 'invalid_signature' };
}
