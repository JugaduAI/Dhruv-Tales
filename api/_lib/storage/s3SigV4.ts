/**
 * Pure Web Crypto API AWS Signature Version 4 (SigV4) signer & presigner.
 * Zero Node.js built-in imports — works identically in:
 * - Node.js 20+ (Express / server.ts)
 * - Vercel Serverless Functions
 * - Netlify Functions v2
 * - Cloudflare Workers (Error 10021 safe)
 *
 * Compatible with Backblaze B2 S3 API, Cloudflare R2, AWS S3, Wasabi, and MinIO.
 */

const TEXT_ENCODER = new TextEncoder();

export const EMPTY_PAYLOAD_SHA256 =
  'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
export const UNSIGNED_PAYLOAD = 'UNSIGNED-PAYLOAD';

export interface S3Credentials {
  endpoint: string;
  region: string;
  bucket: string;
  accessKey: string;
  secretKey: string;
  forcePathStyle?: boolean;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

export async function sha256Hex(data: string | Uint8Array): Promise<string> {
  const bytes = typeof data === 'string' ? TEXT_ENCODER.encode(data) : data;
  const digest = await crypto.subtle.digest('SHA-256', toArrayBuffer(bytes));
  return bytesToHex(new Uint8Array(digest));
}

async function hmacSha256(key: Uint8Array, message: string): Promise<Uint8Array> {
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(key),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', cryptoKey, toArrayBuffer(TEXT_ENCODER.encode(message)));
  return new Uint8Array(sig);
}

/** RFC 3986 URI encoding required by AWS SigV4 (encodes ! ' ( ) * as well). */
export function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) =>
    `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

/** Encodes each path segment preserving `/` separators. */
export function encodeS3ObjectPath(objectPath: string): string {
  const cleaned = objectPath.replace(/^\/+/, '');
  return cleaned
    .split('/')
    .map((segment) => encodeRfc3986(segment))
    .join('/');
}

export function formatAmzDate(now: Date): { amzDate: string; dateStamp: string } {
  const iso = now.toISOString(); // YYYY-MM-DDTHH:mm:ss.sssZ
  const dateStamp = iso.slice(0, 10).replace(/-/g, '');
  const timeStamp = iso.slice(11, 19).replace(/:/g, '');
  return {
    amzDate: `${dateStamp}T${timeStamp}Z`,
    dateStamp,
  };
}

async function deriveSigningKey(
  secretKey: string,
  dateStamp: string,
  region: string,
  service = 's3'
): Promise<Uint8Array> {
  const kDate = await hmacSha256(TEXT_ENCODER.encode(`AWS4${secretKey}`), dateStamp);
  const kRegion = await hmacSha256(kDate, region);
  const kService = await hmacSha256(kRegion, service);
  return hmacSha256(kService, 'aws4_request');
}

export function buildS3ObjectUrl(
  creds: S3Credentials,
  objectKey?: string
): { url: URL; host: string; canonicalUri: string } {
  const base = new URL(creds.endpoint);
  const forcePathStyle = creds.forcePathStyle !== false;
  const trimmedKey = (objectKey ?? '').replace(/^\/+/, '');

  let host: string;
  let canonicalUri: string;

  if (forcePathStyle) {
    host = base.host;
    canonicalUri = trimmedKey
      ? `/${encodeRfc3986(creds.bucket)}/${encodeS3ObjectPath(trimmedKey)}`
      : `/${encodeRfc3986(creds.bucket)}`;
  } else {
    host = `${creds.bucket}.${base.host}`;
    canonicalUri = trimmedKey ? `/${encodeS3ObjectPath(trimmedKey)}` : '/';
  }

  const url = new URL(`${base.protocol}//${host}${canonicalUri}`);
  return { url, host, canonicalUri };
}

function buildCanonicalQueryString(params: Array<[string, string]>): string {
  return params
    .map(([k, v]) => [encodeRfc3986(k), encodeRfc3986(v)] as [string, string])
    .sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
}

export interface SignRequestInput {
  creds: S3Credentials;
  method: 'GET' | 'HEAD' | 'PUT' | 'DELETE' | 'POST';
  objectKey?: string;
  queryParams?: Record<string, string | undefined>;
  headers?: Record<string, string | undefined>;
  payloadHash?: string;
  now?: Date;
}

/**
 * Produces signed fetch URL + headers for server-to-S3/B2 API requests.
 */
export async function signS3Request(input: SignRequestInput): Promise<{
  url: string;
  headers: Record<string, string>;
}> {
  const now = input.now ?? new Date();
  const { amzDate, dateStamp } = formatAmzDate(now);
  const payloadHash = input.payloadHash ?? UNSIGNED_PAYLOAD;
  const { url, host, canonicalUri } = buildS3ObjectUrl(input.creds, input.objectKey);

  const queryEntries: Array<[string, string]> = [];
  if (input.queryParams) {
    for (const [k, v] of Object.entries(input.queryParams)) {
      if (v !== undefined) {
        queryEntries.push([k, v]);
        url.searchParams.set(k, v);
      }
    }
  }
  const canonicalQueryString = buildCanonicalQueryString(queryEntries);

  // Merge required SigV4 headers
  const headerMap = new Map<string, string>();
  headerMap.set('host', host);
  headerMap.set('x-amz-content-sha256', payloadHash);
  headerMap.set('x-amz-date', amzDate);

  if (input.headers) {
    for (const [k, v] of Object.entries(input.headers)) {
      if (v !== undefined && v.trim() !== '') {
        headerMap.set(k.toLowerCase().trim(), v.trim().replace(/\s+/g, ' '));
      }
    }
  }

  const sortedHeaders = Array.from(headerMap.entries()).sort((a, b) =>
    a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0
  );
  const canonicalHeaders = sortedHeaders.map(([k, v]) => `${k}:${v}\n`).join('');
  const signedHeaders = sortedHeaders.map(([k]) => k).join(';');

  const canonicalRequest = [
    input.method,
    canonicalUri,
    canonicalQueryString,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${input.creds.region}/s3/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    await sha256Hex(canonicalRequest),
  ].join('\n');

  const signingKey = await deriveSigningKey(input.creds.secretKey, dateStamp, input.creds.region, 's3');
  const signature = bytesToHex(await hmacSha256(signingKey, stringToSign));

  const outHeaders: Record<string, string> = {};
  for (const [k, v] of sortedHeaders) {
    if (k === 'host') continue; // fetch manages Host header automatically
    outHeaders[k] = v;
  }
  outHeaders.authorization =
    `AWS4-HMAC-SHA256 Credential=${input.creds.accessKey}/${credentialScope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  // Rebuild query string cleanly in RFC 3986 order
  url.search = canonicalQueryString ? `?${canonicalQueryString}` : '';

  return {
    url: url.toString(),
    headers: outHeaders,
  };
}

export interface PresignS3UrlInput {
  creds: S3Credentials;
  method: 'GET' | 'HEAD' | 'PUT' | 'DELETE';
  objectKey: string;
  expiresInSec: number;
  /** Optional content-type signed into PUT uploads to prevent MIME spoofing. */
  contentType?: string;
  /** Optional extra query params (e.g. response-cache-control or response-content-type). */
  queryParams?: Record<string, string | undefined>;
  now?: Date;
}

/**
 * Generates a temporary SigV4 presigned URL (zero secret leakage to client).
 * Supports direct browser PUT uploads to private Backblaze B2/R2/S3 buckets
 * and short-lived private GET downloads/streaming.
 */
export async function presignS3Url(input: PresignS3UrlInput): Promise<{
  url: string;
  expiresAt: number;
  headers: Record<string, string>;
}> {
  const now = input.now ?? new Date();
  const expiresInSec = Math.min(3600, Math.max(30, Math.floor(input.expiresInSec)));
  const { amzDate, dateStamp } = formatAmzDate(now);
  const { url, host, canonicalUri } = buildS3ObjectUrl(input.creds, input.objectKey);

  const credentialScope = `${dateStamp}/${input.creds.region}/s3/aws4_request`;

  const signedHeaderPairs: Array<[string, string]> = [['host', host]];
  const clientHeaders: Record<string, string> = {};
  if (input.contentType && input.contentType.trim()) {
    const cleanCt = input.contentType.trim().toLowerCase();
    signedHeaderPairs.push(['content-type', cleanCt]);
    clientHeaders['Content-Type'] = cleanCt;
  }
  signedHeaderPairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  const canonicalHeaders = signedHeaderPairs.map(([k, v]) => `${k}:${v}\n`).join('');
  const signedHeaders = signedHeaderPairs.map(([k]) => k).join(';');

  const queryEntries: Array<[string, string]> = [
    ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
    ['X-Amz-Credential', `${input.creds.accessKey}/${credentialScope}`],
    ['X-Amz-Date', amzDate],
    ['X-Amz-Expires', String(expiresInSec)],
    ['X-Amz-SignedHeaders', signedHeaders],
  ];

  if (input.queryParams) {
    for (const [k, v] of Object.entries(input.queryParams)) {
      if (v !== undefined) {
        queryEntries.push([k, v]);
      }
    }
  }

  const canonicalQueryString = buildCanonicalQueryString(queryEntries);
  const canonicalRequest = [
    input.method,
    canonicalUri,
    canonicalQueryString,
    canonicalHeaders,
    signedHeaders,
    UNSIGNED_PAYLOAD,
  ].join('\n');

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    await sha256Hex(canonicalRequest),
  ].join('\n');

  const signingKey = await deriveSigningKey(input.creds.secretKey, dateStamp, input.creds.region, 's3');
  const signature = bytesToHex(await hmacSha256(signingKey, stringToSign));

  url.search = `?${canonicalQueryString}&X-Amz-Signature=${signature}`;

  return {
    url: url.toString(),
    expiresAt: now.getTime() + expiresInSec * 1000,
    headers: clientHeaders,
  };
}
