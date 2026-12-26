/**
 * Centralized, provider-independent storage and CDN configuration.
 * Reads ONLY server-side environment variables (never exposed to browser bundles).
 * Changing providers (e.g. Backblaze B2 -> Cloudflare R2 -> AWS S3) requires only
 * updating these environment variables and running the migration utility.
 */

export type StorageProviderId = 'backblaze' | 'r2' | 's3' | 'minio' | 'custom';
export type CdnProviderId = 'gcore' | 'cloudflare' | 'none';

export interface StorageConfig {
  provider: StorageProviderId;
  endpoint: string;
  region: string;
  bucket: string;
  accessKey: string;
  secretKey: string;
  /** Backblaze B2 & MinIO default to path-style; AWS S3/R2 also work reliably with path-style. */
  forcePathStyle: boolean;
  configured: boolean;
}

export interface CdnConfig {
  provider: CdnProviderId;
  baseUrl: string;
  signingSecret: string;
  originShieldEnabled: boolean;
  originShieldLocation: string;
  /** Default TTL for expiring playback URLs (seconds). */
  signedUrlTtlSec: number;
  /** True when Gcore/CDN signed URL delivery is fully configured. */
  signingConfigured: boolean;
}

export interface FreePlanLimits {
  /** Storage capacity cap in bytes (default: 10 GB Backblaze B2 free tier). */
  storageLimitBytes: number;
  /** Daily origin download egress cap in bytes (default: 1 GB Backblaze B2 free tier). */
  dailyOriginBandwidthLimitBytes: number;
  /** Monthly CDN egress cap in bytes (default: 1 TB Gcore free tier). */
  monthlyCdnBandwidthLimitBytes: number;
  /** Daily Class B transactions cap (default: 2,500 Backblaze B2 free tier). */
  dailyClassBLimit: number;
  /** Daily Class C transactions cap (default: 2,500 Backblaze B2 free tier). */
  dailyClassCLimit: number;
  /** Monthly CDN requests cap (default: 1 billion Gcore free tier). */
  monthlyCdnRequestsLimit: number;
  /** Enforce hard limits to block new uploads / uncached origin bursts at threshold. */
  enforceHardLimits: boolean;
  /** Percentage of limit (e.g. 98) at which hard-limit protection stops new usage. */
  hardStopPercent: number;
}

export interface StorageEnv {
  STORAGE_PROVIDER?: unknown;
  STORAGE_ENDPOINT?: unknown;
  STORAGE_REGION?: unknown;
  STORAGE_BUCKET?: unknown;
  STORAGE_ACCESS_KEY?: unknown;
  STORAGE_SECRET_KEY?: unknown;
  STORAGE_FORCE_PATH_STYLE?: unknown;
  CDN_PROVIDER?: unknown;
  CDN_BASE_URL?: unknown;
  CDN_SIGNING_SECRET?: unknown;
  CDN_ORIGIN_SHIELD_ENABLED?: unknown;
  CDN_ORIGIN_SHIELD_LOCATION?: unknown;
  CDN_SIGNED_URL_TTL_SEC?: unknown;
  MEDIA_SIGNING_SECRET?: unknown;
  STORAGE_LIMIT_BYTES?: unknown;
  DAILY_ORIGIN_BANDWIDTH_LIMIT_BYTES?: unknown;
  MONTHLY_CDN_BANDWIDTH_LIMIT_BYTES?: unknown;
  DAILY_CLASS_B_LIMIT?: unknown;
  DAILY_CLASS_C_LIMIT?: unknown;
  MONTHLY_CDN_REQUESTS_LIMIT?: unknown;
  STORAGE_ENFORCE_HARD_LIMITS?: unknown;
  STORAGE_HARD_STOP_PERCENT?: unknown;
  [key: string]: unknown;
}

export const DEFAULT_FREE_PLAN_LIMITS: FreePlanLimits = {
  storageLimitBytes: 10 * 1024 * 1024 * 1024, // 10 GB
  dailyOriginBandwidthLimitBytes: 1 * 1024 * 1024 * 1024, // 1 GB
  monthlyCdnBandwidthLimitBytes: 1024 * 1024 * 1024 * 1024, // 1 TB
  dailyClassBLimit: 2500,
  dailyClassCLimit: 2500,
  monthlyCdnRequestsLimit: 1_000_000_000,
  enforceHardLimits: true,
  hardStopPercent: 95,
};

function readStr(val: unknown): string {
  if (typeof val !== 'string') return '';
  return val.trim();
}

function readPositiveInt(val: unknown, fallback: number, min = 1): number {
  if (typeof val === 'number' && Number.isFinite(val) && val >= min) {
    return Math.floor(val);
  }
  if (typeof val === 'string' && val.trim()) {
    const parsed = Number(val.trim());
    if (Number.isFinite(parsed) && parsed >= min) {
      return Math.floor(parsed);
    }
  }
  return fallback;
}

function readBool(val: unknown, fallback: boolean): boolean {
  if (typeof val === 'boolean') return val;
  if (typeof val === 'string') {
    const lower = val.trim().toLowerCase();
    if (lower === 'true' || lower === '1' || lower === 'yes') return true;
    if (lower === 'false' || lower === '0' || lower === 'no') return false;
  }
  return fallback;
}

function normalizeHttpsUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  return `https://${trimmed}`;
}

function normalizeStorageProvider(raw: string): StorageProviderId {
  const lower = raw.toLowerCase();
  if (lower === 'b2' || lower === 'backblaze' || lower === 'backblaze-b2') return 'backblaze';
  if (lower === 'r2' || lower === 'cloudflare' || lower === 'cloudflare-r2') return 'r2';
  if (lower === 's3' || lower === 'aws' || lower === 'aws-s3') return 's3';
  if (lower === 'minio') return 'minio';
  return lower ? 'custom' : 'backblaze';
}

function normalizeCdnProvider(raw: string): CdnProviderId {
  const lower = raw.toLowerCase();
  if (lower === 'gcore' || lower === 'g-core') return 'gcore';
  if (lower === 'cloudflare' || lower === 'cf') return 'cloudflare';
  if (lower === 'none' || lower === 'off' || lower === 'disabled') return 'none';
  return 'gcore';
}

export function resolveStorageConfig(env: StorageEnv = process.env): StorageConfig {
  const provider = normalizeStorageProvider(readStr(env.STORAGE_PROVIDER));
  const endpoint = normalizeHttpsUrl(readStr(env.STORAGE_ENDPOINT));
  const region = readStr(env.STORAGE_REGION) || (provider === 'r2' ? 'auto' : 'us-west-004');
  const bucket = readStr(env.STORAGE_BUCKET);
  const accessKey = readStr(env.STORAGE_ACCESS_KEY);
  const secretKey = readStr(env.STORAGE_SECRET_KEY);
  const forcePathStyle = readBool(
    env.STORAGE_FORCE_PATH_STYLE,
    provider === 'backblaze' || provider === 'minio' || provider === 'r2' || provider === 'custom'
  );

  const configured = Boolean(
    endpoint &&
      endpoint.startsWith('https://') &&
      bucket &&
      accessKey &&
      secretKey
  );

  return {
    provider,
    endpoint,
    region,
    bucket,
    accessKey,
    secretKey,
    forcePathStyle,
    configured,
  };
}

export function resolveCdnConfig(env: StorageEnv = process.env): CdnConfig {
  const provider = normalizeCdnProvider(readStr(env.CDN_PROVIDER));
  const baseUrl = normalizeHttpsUrl(readStr(env.CDN_BASE_URL));
  const signingSecret = readStr(env.CDN_SIGNING_SECRET);
  const originShieldEnabled = readBool(env.CDN_ORIGIN_SHIELD_ENABLED, true);
  const originShieldLocation = readStr(env.CDN_ORIGIN_SHIELD_LOCATION) || 'closest-to-origin';
  const signedUrlTtlSec = Math.min(
    3600,
    Math.max(60, readPositiveInt(env.CDN_SIGNED_URL_TTL_SEC, 900, 60))
  );

  const signingConfigured = Boolean(
    provider !== 'none' &&
      baseUrl &&
      baseUrl.startsWith('https://') &&
      signingSecret.length >= 16
  );

  return {
    provider,
    baseUrl,
    signingSecret,
    originShieldEnabled,
    originShieldLocation,
    signedUrlTtlSec,
    signingConfigured,
  };
}

export function resolveFreePlanLimits(env: StorageEnv = process.env): FreePlanLimits {
  const hardStop = readPositiveInt(env.STORAGE_HARD_STOP_PERCENT, DEFAULT_FREE_PLAN_LIMITS.hardStopPercent, 50);
  return {
    storageLimitBytes: readPositiveInt(
      env.STORAGE_LIMIT_BYTES,
      DEFAULT_FREE_PLAN_LIMITS.storageLimitBytes
    ),
    dailyOriginBandwidthLimitBytes: readPositiveInt(
      env.DAILY_ORIGIN_BANDWIDTH_LIMIT_BYTES,
      DEFAULT_FREE_PLAN_LIMITS.dailyOriginBandwidthLimitBytes
    ),
    monthlyCdnBandwidthLimitBytes: readPositiveInt(
      env.MONTHLY_CDN_BANDWIDTH_LIMIT_BYTES,
      DEFAULT_FREE_PLAN_LIMITS.monthlyCdnBandwidthLimitBytes
    ),
    dailyClassBLimit: readPositiveInt(
      env.DAILY_CLASS_B_LIMIT,
      DEFAULT_FREE_PLAN_LIMITS.dailyClassBLimit
    ),
    dailyClassCLimit: readPositiveInt(
      env.DAILY_CLASS_C_LIMIT,
      DEFAULT_FREE_PLAN_LIMITS.dailyClassCLimit
    ),
    monthlyCdnRequestsLimit: readPositiveInt(
      env.MONTHLY_CDN_REQUESTS_LIMIT,
      DEFAULT_FREE_PLAN_LIMITS.monthlyCdnRequestsLimit
    ),
    enforceHardLimits: readBool(
      env.STORAGE_ENFORCE_HARD_LIMITS,
      DEFAULT_FREE_PLAN_LIMITS.enforceHardLimits
    ),
    hardStopPercent: Math.min(100, Math.max(50, hardStop)),
  };
}

/**
 * Returns non-secret status diagnostics safe to display in the Admin dashboard.
 */
export function getStorageConfigSummary(env: StorageEnv = process.env) {
  const storage = resolveStorageConfig(env);
  const cdn = resolveCdnConfig(env);
  let endpointHost = '';
  if (storage.endpoint) {
    try {
      endpointHost = new URL(storage.endpoint).host;
    } catch {
      endpointHost = 'invalid-url';
    }
  }
  let cdnHost = '';
  if (cdn.baseUrl) {
    try {
      cdnHost = new URL(cdn.baseUrl).host;
    } catch {
      cdnHost = 'invalid-url';
    }
  }

  return {
    storageProvider: storage.provider,
    storageConfigured: storage.configured,
    storageEndpointHost: endpointHost,
    storageRegion: storage.region,
    storageBucket: storage.bucket || null,
    forcePathStyle: storage.forcePathStyle,
    cdnProvider: cdn.provider,
    cdnConfigured: Boolean(cdn.baseUrl && cdn.provider !== 'none'),
    cdnSigningConfigured: cdn.signingConfigured,
    cdnHost,
    originShieldEnabled: cdn.originShieldEnabled,
    originShieldLocation: cdn.originShieldLocation,
    signedUrlTtlSec: cdn.signedUrlTtlSec,
    deliveryMode: cdn.signingConfigured
      ? 'cdn_signed_url'
      : storage.configured
        ? 'authenticated_proxy_stream'
        : 'unconfigured',
  };
}
