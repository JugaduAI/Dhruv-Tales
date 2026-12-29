/**
 * Edge-safe Supabase REST helpers for storage object registry, daily/monthly usage
 * telemetry, configurable free-plan limits, and migration checkpoints.
 * Gracefully returns fallback/unavailable status when the optional SQL migration
 * has not been applied yet (never crashes playback or uploads).
 */

import {
  DEFAULT_FREE_PLAN_LIMITS,
  resolveFreePlanLimits,
  type FreePlanLimits,
  type StorageEnv,
} from './storageConfig.js';
import type { MeasuredUsageTotals } from './usageTracker.js';
import { parseStructuredStoragePath } from '../../../src/utils/identityRules.js';

export interface SupabaseRestTarget {
  url: string;
  serviceRoleKey: string;
}

function getTodayUtcDate(): string {
  return new Date().toISOString().slice(0, 10);
}

function getMonthStartUtcDate(): string {
  return `${new Date().toISOString().slice(0, 7)}-01`;
}

async function restFetch(
  target: SupabaseRestTarget,
  path: string,
  init: RequestInit = {}
): Promise<Response> {
  const base = target.url.replace(/\/+$/, '');
  const headers = new Headers(init.headers);
  headers.set('apikey', target.serviceRoleKey);
  headers.set('Authorization', `Bearer ${target.serviceRoleKey}`);
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  return fetch(`${base}/rest/v1/${path}`, { ...init, headers });
}

export async function loadStorageLimitsFromDb(
  target: SupabaseRestTarget | null,
  env: StorageEnv = process.env
): Promise<FreePlanLimits> {
  const envLimits = resolveFreePlanLimits(env);
  if (!target?.url || !target?.serviceRoleKey) return envLimits;

  try {
    const res = await restFetch(
      target,
      'storage_settings?id=eq.main&select=id,storage_limit_bytes,daily_origin_bandwidth_limit_bytes,monthly_cdn_bandwidth_limit_bytes,daily_class_b_limit,daily_class_c_limit,monthly_cdn_requests_limit,enforce_hard_limits,hard_stop_percent'
    );
    if (!res.ok) return envLimits;
    const rows = (await res.json()) as Array<Record<string, unknown>>;
    const row = rows[0];
    if (!row) return envLimits;
    return {
      storageLimitBytes:
        typeof row.storage_limit_bytes === 'number' && row.storage_limit_bytes > 0
          ? row.storage_limit_bytes
          : envLimits.storageLimitBytes,
      dailyOriginBandwidthLimitBytes:
        typeof row.daily_origin_bandwidth_limit_bytes === 'number' && row.daily_origin_bandwidth_limit_bytes > 0
          ? row.daily_origin_bandwidth_limit_bytes
          : envLimits.dailyOriginBandwidthLimitBytes,
      monthlyCdnBandwidthLimitBytes:
        typeof row.monthly_cdn_bandwidth_limit_bytes === 'number' && row.monthly_cdn_bandwidth_limit_bytes > 0
          ? row.monthly_cdn_bandwidth_limit_bytes
          : envLimits.monthlyCdnBandwidthLimitBytes,
      dailyClassBLimit:
        typeof row.daily_class_b_limit === 'number' && row.daily_class_b_limit > 0
          ? row.daily_class_b_limit
          : envLimits.dailyClassBLimit,
      dailyClassCLimit:
        typeof row.daily_class_c_limit === 'number' && row.daily_class_c_limit > 0
          ? row.daily_class_c_limit
          : envLimits.dailyClassCLimit,
      monthlyCdnRequestsLimit:
        typeof row.monthly_cdn_requests_limit === 'number' && row.monthly_cdn_requests_limit > 0
          ? row.monthly_cdn_requests_limit
          : envLimits.monthlyCdnRequestsLimit,
      enforceHardLimits:
        typeof row.enforce_hard_limits === 'boolean'
          ? row.enforce_hard_limits
          : envLimits.enforceHardLimits,
      hardStopPercent:
        typeof row.hard_stop_percent === 'number' && row.hard_stop_percent >= 50 && row.hard_stop_percent <= 100
          ? row.hard_stop_percent
          : envLimits.hardStopPercent,
    };
  } catch {
    return envLimits;
  }
}

export async function saveStorageLimitsToDb(
  target: SupabaseRestTarget,
  limits: Partial<FreePlanLimits>,
  updatedByUid: string
): Promise<{ ok: boolean; limits: FreePlanLimits; error?: string }> {
  const safeLimits: FreePlanLimits = {
    storageLimitBytes: Math.max(1, Math.floor(limits.storageLimitBytes ?? DEFAULT_FREE_PLAN_LIMITS.storageLimitBytes)),
    dailyOriginBandwidthLimitBytes: Math.max(
      1,
      Math.floor(limits.dailyOriginBandwidthLimitBytes ?? DEFAULT_FREE_PLAN_LIMITS.dailyOriginBandwidthLimitBytes)
    ),
    monthlyCdnBandwidthLimitBytes: Math.max(
      1,
      Math.floor(limits.monthlyCdnBandwidthLimitBytes ?? DEFAULT_FREE_PLAN_LIMITS.monthlyCdnBandwidthLimitBytes)
    ),
    dailyClassBLimit: Math.max(1, Math.floor(limits.dailyClassBLimit ?? DEFAULT_FREE_PLAN_LIMITS.dailyClassBLimit)),
    dailyClassCLimit: Math.max(1, Math.floor(limits.dailyClassCLimit ?? DEFAULT_FREE_PLAN_LIMITS.dailyClassCLimit)),
    monthlyCdnRequestsLimit: Math.max(
      1,
      Math.floor(limits.monthlyCdnRequestsLimit ?? DEFAULT_FREE_PLAN_LIMITS.monthlyCdnRequestsLimit)
    ),
    enforceHardLimits: Boolean(limits.enforceHardLimits ?? DEFAULT_FREE_PLAN_LIMITS.enforceHardLimits),
    hardStopPercent: Math.min(100, Math.max(50, Math.floor(limits.hardStopPercent ?? DEFAULT_FREE_PLAN_LIMITS.hardStopPercent))),
  };

  try {
    const res = await restFetch(target, 'storage_settings?on_conflict=id', {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
      body: JSON.stringify({
        id: 'main',
        storage_limit_bytes: safeLimits.storageLimitBytes,
        daily_origin_bandwidth_limit_bytes: safeLimits.dailyOriginBandwidthLimitBytes,
        monthly_cdn_bandwidth_limit_bytes: safeLimits.monthlyCdnBandwidthLimitBytes,
        daily_class_b_limit: safeLimits.dailyClassBLimit,
        daily_class_c_limit: safeLimits.dailyClassCLimit,
        monthly_cdn_requests_limit: safeLimits.monthlyCdnRequestsLimit,
        enforce_hard_limits: safeLimits.enforceHardLimits,
        hard_stop_percent: safeLimits.hardStopPercent,
        updated_by_uid: updatedByUid,
        updated_at: new Date().toISOString(),
      }),
    });
    if (!res.ok) {
      return {
        ok: false,
        limits: safeLimits,
        error: `Run the storage SQL migration first (HTTP ${res.status}).`,
      };
    }
    return { ok: true, limits: safeLimits };
  } catch (err) {
    return {
      ok: false,
      limits: safeLimits,
      error: err instanceof Error ? err.message : 'Unable to save storage limits.',
    };
  }
}

export interface StorageWriteResult {
  ok: boolean;
  status?: number;
  error?: string;
}

export async function recordStorageObjectInDb(
  target: SupabaseRestTarget | null,
  record: {
    objectPath: string;
    storyId: string;
    episodeId?: string | null;
    ownerUid: string;
    provider: string;
    category: string;
    mimeType: string;
    sizeBytes: number;
    etag?: string | null;
    sha256?: string | null;
    version?: number;
    status?: 'active' | 'superseded' | 'deleted' | 'migrated';
    createdAtIso?: string;
  }
): Promise<StorageWriteResult> {
  if (!target?.url || !target?.serviceRoleKey) {
    return { ok: false, error: 'Storage metadata service is not configured.' };
  }
  try {
    const nowIso = new Date().toISOString();
    const res = await restFetch(target, 'storage_objects?on_conflict=object_path', {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates' },
      body: JSON.stringify({
        object_path: record.objectPath,
        story_id: record.storyId,
        episode_id: record.episodeId ?? null,
        owner_uid: record.ownerUid,
        provider: record.provider,
        category: record.category,
        mime_type: record.mimeType,
        size_bytes: Math.max(0, Math.floor(record.sizeBytes)),
        etag: record.etag ?? null,
        sha256: record.sha256 ?? null,
        version: Math.max(1, Math.floor(record.version ?? 1)),
        status: record.status ?? 'active',
        ...(record.createdAtIso ? { created_at: record.createdAtIso } : {}),
        updated_at: nowIso,
      }),
    });
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        error: `Failed to record storage object metadata (HTTP ${res.status}).`,
      };
    }
    return { ok: true, status: res.status };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Network error recording storage object metadata.',
    };
  }
}

export async function incrementDailyStorageUsage(
  target: SupabaseRestTarget | null,
  delta: {
    originBytes?: number;
    cdnBytes?: number;
    classBOps?: number;
    classCOps?: number;
    cdnRequests?: number;
    cacheHits?: number;
    cacheMisses?: number;
  }
): Promise<void> {
  if (!target?.url || !target?.serviceRoleKey) return;
  const usageDate = getTodayUtcDate();
  try {
    const rpcRes = await restFetch(target, 'rpc/increment_storage_usage_daily', {
      method: 'POST',
      body: JSON.stringify({
        p_usage_date: usageDate,
        p_origin_bytes: Math.max(0, Math.floor(delta.originBytes ?? 0)),
        p_cdn_bytes: Math.max(0, Math.floor(delta.cdnBytes ?? 0)),
        p_class_b_ops: Math.max(0, Math.floor(delta.classBOps ?? 0)),
        p_class_c_ops: Math.max(0, Math.floor(delta.classCOps ?? 0)),
        p_cdn_requests: Math.max(0, Math.floor(delta.cdnRequests ?? 0)),
        p_cache_hits: Math.max(0, Math.floor(delta.cacheHits ?? 0)),
        p_cache_misses: Math.max(0, Math.floor(delta.cacheMisses ?? 0)),
      }),
    });
    if (rpcRes.ok) return;
  } catch {
    // Silent fallback when SQL migration hasn't been applied yet
  }
}

export async function loadMeasuredStorageUsage(
  target: SupabaseRestTarget | null
): Promise<MeasuredUsageTotals> {
  const empty: MeasuredUsageTotals = {
    storageUsedBytes: 0,
    dailyOriginBandwidthBytes: 0,
    dailyClassBOps: 0,
    dailyClassCOps: 0,
    monthlyCdnBandwidthBytes: 0,
    monthlyCdnRequests: 0,
    monthlyCacheHits: 0,
    monthlyCacheMisses: 0,
    hasDatabaseTelemetry: false,
  };
  if (!target?.url || !target?.serviceRoleKey) return empty;

  const today = getTodayUtcDate();
  const monthStart = getMonthStartUtcDate();

  try {
    const [objectsRes, dailyRes] = await Promise.all([
      restFetch(target, 'storage_objects?status=in.(active,superseded)&select=size_bytes'),
      restFetch(
        target,
        `storage_usage_daily?usage_date=gte.${monthStart}&select=usage_date,origin_bytes,class_b_ops,class_c_ops,cdn_bytes,cdn_requests,cache_hits,cache_misses`
      ),
    ]);

    if (!objectsRes.ok || !dailyRes.ok) {
      return empty;
    }

    const objects = (await objectsRes.json()) as Array<{ size_bytes?: number }>;
    const dailyRows = (await dailyRes.json()) as Array<Record<string, unknown>>;

    let storageUsedBytes = 0;
    for (const o of objects) {
      storageUsedBytes += Number(o.size_bytes ?? 0) || 0;
    }

    let dailyOriginBandwidthBytes = 0;
    let dailyClassBOps = 0;
    let dailyClassCOps = 0;
    let monthlyCdnBandwidthBytes = 0;
    let monthlyCdnRequests = 0;
    let monthlyCacheHits = 0;
    let monthlyCacheMisses = 0;

    for (const row of dailyRows) {
      const dateStr = typeof row.usage_date === 'string' ? row.usage_date : '';
      if (dateStr === today) {
        dailyOriginBandwidthBytes += Number(row.origin_bytes ?? 0) || 0;
        dailyClassBOps += Number(row.class_b_ops ?? 0) || 0;
        dailyClassCOps += Number(row.class_c_ops ?? 0) || 0;
      }
      monthlyCdnBandwidthBytes += Number(row.cdn_bytes ?? 0) || 0;
      monthlyCdnRequests += Number(row.cdn_requests ?? 0) || 0;
      monthlyCacheHits += Number(row.cache_hits ?? 0) || 0;
      monthlyCacheMisses += Number(row.cache_misses ?? 0) || 0;
    }

    return {
      storageUsedBytes,
      dailyOriginBandwidthBytes,
      dailyClassBOps,
      dailyClassCOps,
      monthlyCdnBandwidthBytes,
      monthlyCdnRequests,
      monthlyCacheHits,
      monthlyCacheMisses,
      hasDatabaseTelemetry: true,
    };
  } catch {
    return empty;
  }
}

export async function recordMigrationRunInDb(
  target: SupabaseRestTarget | null,
  run: {
    id?: string;
    startedByUid: string;
    sourceProvider: string;
    sourceBucket: string;
    destinationProvider: string;
    destinationBucket: string;
    dryRun: boolean;
    status: string;
    totalScanned: number;
    copiedCount: number;
    skippedCount: number;
    failedCount: number;
    bytesTransferred: number;
    migratedKeys: string[];
    summary: Record<string, unknown>;
  }
): Promise<void> {
  if (!target?.url || !target?.serviceRoleKey) return;
  try {
    await restFetch(target, 'storage_migrations', {
      method: 'POST',
      body: JSON.stringify({
        started_by_uid: run.startedByUid,
        source_provider: run.sourceProvider,
        source_bucket: run.sourceBucket,
        destination_provider: run.destinationProvider,
        destination_bucket: run.destinationBucket,
        dry_run: run.dryRun,
        status: run.status,
        total_scanned: run.totalScanned,
        copied_count: run.copiedCount,
        skipped_count: run.skippedCount,
        failed_count: run.failedCount,
        bytes_transferred: run.bytesTransferred,
        migrated_keys: run.migratedKeys.slice(0, 500),
        summary: run.summary,
        updated_at: new Date().toISOString(),
      }),
    });
  } catch {
    // Non-fatal when migration table isn't created yet
  }
}

export async function listRecentMigrationRuns(
  target: SupabaseRestTarget | null
): Promise<Array<Record<string, unknown>>> {
  if (!target?.url || !target?.serviceRoleKey) return [];
  try {
    const res = await restFetch(
      target,
      'storage_migrations?order=created_at.desc&limit=10&select=id,started_by_uid,source_provider,source_bucket,destination_provider,destination_bucket,dry_run,status,total_scanned,copied_count,skipped_count,failed_count,bytes_transferred,migrated_keys,summary,created_at,updated_at'
    );
    if (!res.ok) return [];
    const rows = (await res.json()) as Array<Record<string, unknown>>;
    return Array.isArray(rows) ? rows : [];
  } catch {
    return [];
  }
}

export interface StorageObjectSummary {
  objectPath: string;
  storyId: string;
  episodeId: string | null;
  category: string;
  mimeType: string;
  sizeBytes: number;
  version: number;
  status: string;
  createdAt: string;
  updatedAt: string;
}

export type SlotVersionLookupErrorCode =
  | 'missing_config'
  | 'http_error'
  | 'malformed_response'
  | 'network_or_timeout';

export type SlotVersionLookupResult =
  | { ok: true; versions: number[] }
  | { ok: false; code: SlotVersionLookupErrorCode; status?: number; error: string };

export interface ActiveSlotObject {
  objectPath: string;
  version: number;
  createdAtMs: number;
}

export type ActiveSlotLookupResult =
  | { ok: true; objects: ActiveSlotObject[] }
  | { ok: false; code: SlotVersionLookupErrorCode; status?: number; error: string };

const VERSION_LOOKUP_TIMEOUT_MS = 8_000;

/**
 * Fetches existing object versions matching a slot folder prefix (e.g.
 * `Dhruv-Tales/creator_12345678901/story_abcd1234/ep-1/audio/`).
 *
 * CRITICAL: Distinguishes a successful empty lookup (`{ ok: true, versions: [] }`)
 * from ANY failure (`{ ok: false, code, error }`) so callers never silently
 * reuse version 1 after a Supabase HTTP 503, timeout, or malformed response.
 */
export async function listExistingVersionsForSlotPrefix(
  target: SupabaseRestTarget | null,
  slotPrefix: string,
  options?: { timeoutMs?: number }
): Promise<SlotVersionLookupResult> {
  if (!target?.url || !target?.serviceRoleKey || !slotPrefix) {
    return {
      ok: false,
      code: 'missing_config',
      error: 'Storage version metadata service is not configured.',
    };
  }

  const controller = new AbortController();
  const timeoutMs = Math.max(50, options?.timeoutMs ?? VERSION_LOOKUP_TIMEOUT_MS);
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const encoded = encodeURIComponent(`${slotPrefix}%`);
    const res = await restFetch(
      target,
      `storage_objects?object_path=like.${encoded}&select=object_path,version`,
      { signal: controller.signal }
    );
    if (!res.ok) {
      return {
        ok: false,
        code: 'http_error',
        status: res.status,
        error: `Unable to read existing media versions (HTTP ${res.status}).`,
      };
    }

    let rawBody: unknown;
    try {
      rawBody = await res.json();
    } catch {
      return {
        ok: false,
        code: 'malformed_response',
        error: 'Received malformed JSON while reading existing media versions.',
      };
    }

    if (!Array.isArray(rawBody)) {
      return {
        ok: false,
        code: 'malformed_response',
        error: 'Received unexpected format while reading existing media versions.',
      };
    }

    const versions: number[] = [];
    for (const entry of rawBody) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        return {
          ok: false,
          code: 'malformed_response',
          error: 'Received invalid row while reading existing media versions.',
        };
      }
      const r = entry as { object_path?: unknown; version?: unknown };
      if (typeof r.version === 'number' && Number.isFinite(r.version) && r.version >= 1) {
        versions.push(Math.floor(r.version));
      }
      if (typeof r.object_path === 'string' && r.object_path.trim()) {
        const parsed = parseStructuredStoragePath(r.object_path);
        if (parsed && parsed.version >= 1) {
          versions.push(parsed.version);
        } else {
          const m = /-v([1-9][0-9]*)(?:-[a-z0-9]{8,32})?\.[a-z0-9]+$/i.exec(r.object_path);
          if (m) versions.push(Number(m[1]));
        }
      }
    }
    return { ok: true, versions };
  } catch (err) {
    const isAbort = err instanceof Error && err.name === 'AbortError';
    return {
      ok: false,
      code: 'network_or_timeout',
      error: isAbort
        ? 'Timed out while checking existing media versions.'
        : 'Network error while checking existing media versions.',
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Returns currently active storage objects for a slot folder prefix so
 * `confirm-upload` can detect and reject stale completions without overwriting
 * a newer committed asset.
 */
export async function getActiveObjectsForSlotPrefix(
  target: SupabaseRestTarget | null,
  slotPrefix: string,
  options?: { timeoutMs?: number }
): Promise<ActiveSlotLookupResult> {
  if (!target?.url || !target?.serviceRoleKey || !slotPrefix) {
    return {
      ok: false,
      code: 'missing_config',
      error: 'Storage metadata service is not configured.',
    };
  }

  const controller = new AbortController();
  const timeoutMs = Math.max(50, options?.timeoutMs ?? VERSION_LOOKUP_TIMEOUT_MS);
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const encodedPrefix = encodeURIComponent(`${slotPrefix}%`);
    const res = await restFetch(
      target,
      `storage_objects?object_path=like.${encodedPrefix}&status=eq.active&select=object_path,version,created_at,updated_at`,
      { signal: controller.signal }
    );
    if (!res.ok) {
      return {
        ok: false,
        code: 'http_error',
        status: res.status,
        error: `Unable to read active media metadata (HTTP ${res.status}).`,
      };
    }
    let rawBody: unknown;
    try {
      rawBody = await res.json();
    } catch {
      return {
        ok: false,
        code: 'malformed_response',
        error: 'Malformed active media metadata response.',
      };
    }
    if (!Array.isArray(rawBody)) {
      return {
        ok: false,
        code: 'malformed_response',
        error: 'Unexpected active media metadata response.',
      };
    }
    const objects: ActiveSlotObject[] = [];
    for (const entry of rawBody) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        return {
          ok: false,
          code: 'malformed_response',
          error: 'Received invalid row while reading active media metadata.',
        };
      }
      const r = entry as {
        object_path?: unknown;
        version?: unknown;
        created_at?: unknown;
        updated_at?: unknown;
      };
      if (typeof r.object_path !== 'string' || !r.object_path.trim()) {
        return {
          ok: false,
          code: 'malformed_response',
          error: 'Received row missing object_path while reading active media metadata.',
        };
      }
      const objPath = r.object_path.trim();
      // Ignore unrelated rows returned by wildcard matching (e.g. '_' in LIKE)
      if (!objPath.startsWith(slotPrefix) || objPath.slice(slotPrefix.length).includes('/')) {
        continue;
      }
      const parsed = parseStructuredStoragePath(objPath);
      const version =
        typeof r.version === 'number' && Number.isFinite(r.version) && r.version >= 1
          ? Math.floor(r.version)
          : parsed?.version ?? 1;
      const createdRaw =
        typeof r.created_at === 'string' && r.created_at
          ? Date.parse(r.created_at)
          : typeof r.updated_at === 'string' && r.updated_at
            ? Date.parse(r.updated_at)
            : 0;
      objects.push({
        objectPath: objPath,
        version,
        createdAtMs: Number.isFinite(createdRaw) ? createdRaw : 0,
      });
    }
    return { ok: true, objects };
  } catch (err) {
    const isAbort = err instanceof Error && err.name === 'AbortError';
    return {
      ok: false,
      code: 'network_or_timeout',
      error: isAbort
        ? 'Timed out while checking active media metadata.'
        : 'Network error while checking active media metadata.',
    };
  } finally {
    clearTimeout(timer);
  }
}

export type ConfirmRpcErrorCode =
  | 'missing_config'
  | 'migration_missing'
  | 'http_error'
  | 'malformed_response'
  | 'network_or_timeout'
  | 'invalid_request'
  | 'not_found'
  | 'conflict';

export interface AtomicConfirmInput {
  objectPath: string;
  storyId: string;
  episodeId?: string | null;
  ownerUid: string;
  provider: string;
  category: 'audio' | 'video' | 'thumbnail';
  mimeType: string;
  sizeBytes: number;
  etag?: string | null;
  sha256?: string | null;
  version: number;
  slotPrefix: string;
  issuedAtIso: string;
  syncMediaRef?: boolean;
}

export type AtomicConfirmResult =
  | {
      ok: true;
      outcome: 'confirmed' | 'already_active' | 'stale_superseded';
      idempotent: boolean;
      objectPath: string;
      activeObjectPath: string | null;
      version: number;
      status: 'active' | 'superseded';
      supersededCount: number;
      mediaRefSynced: boolean;
    }
  | {
      ok: false;
      code: ConfirmRpcErrorCode;
      status?: number;
      error: string;
    };

const CONFIRM_RPC_TIMEOUT_MS = 10_000;

/**
 * Executes `public.confirm_storage_object_upload(...)` as a single atomic
 * PostgreSQL transaction serialized on the target media slot advisory lock.
 *
 * CRITICAL: Never swallows errors or falls back to non-atomic partial writes.
 * If the database call fails, times out, returns malformed JSON, or the RPC
 * is missing, returns `{ ok: false, code, error }` so callers fail safely
 * with retryable HTTP 503 while preserving all existing media and B2 objects.
 */
export async function confirmStorageObjectAtomic(
  target: SupabaseRestTarget | null,
  input: AtomicConfirmInput,
  options?: { timeoutMs?: number }
): Promise<AtomicConfirmResult> {
  if (!target?.url || !target?.serviceRoleKey || !input.objectPath || !input.storyId) {
    return {
      ok: false,
      code: 'missing_config',
      error: 'Storage confirmation database service is not configured.',
    };
  }

  const controller = new AbortController();
  const timeoutMs = Math.max(50, options?.timeoutMs ?? CONFIRM_RPC_TIMEOUT_MS);
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await restFetch(target, 'rpc/confirm_storage_object_upload', {
      method: 'POST',
      signal: controller.signal,
      body: JSON.stringify({
        p_object_path: input.objectPath,
        p_story_id: input.storyId,
        p_episode_id: input.episodeId ?? null,
        p_owner_uid: input.ownerUid,
        p_provider: input.provider,
        p_category: input.category,
        p_mime_type: input.mimeType,
        p_size_bytes: Math.max(0, Math.floor(input.sizeBytes)),
        p_etag: input.etag ?? null,
        p_sha256: input.sha256 ?? null,
        p_version: Math.max(1, Math.floor(input.version)),
        p_slot_prefix: input.slotPrefix,
        p_issued_at: input.issuedAtIso,
        p_sync_media_ref: Boolean(input.syncMediaRef),
      }),
    });

    let rawText = '';
    try {
      rawText = await res.text();
    } catch {
      return {
        ok: false,
        code: 'network_or_timeout',
        status: res.status,
        error: 'Failed to read database confirmation response.',
      };
    }

    if (!res.ok) {
      let pgCode = '';
      let message = '';
      try {
        const parsedErr = JSON.parse(rawText) as { code?: unknown; message?: unknown; error?: unknown };
        if (typeof parsedErr.code === 'string') pgCode = parsedErr.code;
        if (typeof parsedErr.message === 'string') message = parsedErr.message;
        else if (typeof parsedErr.error === 'string') message = parsedErr.error;
      } catch {
        // Non-JSON error body; keep generic safe message below
      }

      if (res.status === 404 || pgCode === 'PGRST202' || pgCode === '42883') {
        return {
          ok: false,
          code: 'migration_missing',
          status: res.status,
          error: 'Atomic media confirmation database function is not installed yet.',
        };
      }
      if (message.startsWith('DT_CONFLICT:')) {
        return {
          ok: false,
          code: 'conflict',
          status: 409,
          error: 'Media object conflicts with an existing database record.',
        };
      }
      if (message.startsWith('DT_INVALID:')) {
        return {
          ok: false,
          code: 'invalid_request',
          status: 400,
          error: 'Invalid media confirmation parameters.',
        };
      }
      if (message.startsWith('DT_NOT_FOUND:')) {
        return {
          ok: false,
          code: 'not_found',
          status: 404,
          error: 'Target story or episode was not found.',
        };
      }
      return {
        ok: false,
        code: 'http_error',
        status: res.status,
        error: `Database confirmation transaction failed (HTTP ${res.status}).`,
      };
    }

    let rawBody: unknown;
    try {
      rawBody = rawText ? JSON.parse(rawText) : null;
    } catch {
      return {
        ok: false,
        code: 'malformed_response',
        error: 'Received malformed JSON from media confirmation transaction.',
      };
    }

    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      return {
        ok: false,
        code: 'malformed_response',
        error: 'Received unexpected format from media confirmation transaction.',
      };
    }

    const r = rawBody as Record<string, unknown>;
    const outcome = r.outcome;
    if (
      r.ok !== true ||
      (outcome !== 'confirmed' && outcome !== 'already_active' && outcome !== 'stale_superseded') ||
      typeof r.objectPath !== 'string' ||
      r.objectPath !== input.objectPath
    ) {
      return {
        ok: false,
        code: 'malformed_response',
        error: 'Received incomplete result from media confirmation transaction.',
      };
    }

    const activeObjectPath =
      typeof r.activeObjectPath === 'string' && r.activeObjectPath.trim()
        ? r.activeObjectPath.trim()
        : null;

    if (outcome === 'stale_superseded' && !activeObjectPath) {
      return {
        ok: false,
        code: 'malformed_response',
        error: 'Stale confirmation result did not identify the active media object.',
      };
    }

    return {
      ok: true,
      outcome,
      idempotent: Boolean(r.idempotent),
      objectPath: r.objectPath,
      activeObjectPath,
      version:
        typeof r.version === 'number' && Number.isFinite(r.version) && r.version >= 1
          ? Math.floor(r.version)
          : input.version,
      status: outcome === 'stale_superseded' ? 'superseded' : 'active',
      supersededCount:
        typeof r.supersededCount === 'number' && Number.isFinite(r.supersededCount) && r.supersededCount >= 0
          ? Math.floor(r.supersededCount)
          : 0,
      mediaRefSynced: Boolean(r.mediaRefSynced),
    };
  } catch (err) {
    const isAbort = err instanceof Error && err.name === 'AbortError';
    return {
      ok: false,
      code: 'network_or_timeout',
      error: isAbort
        ? 'Timed out while committing media confirmation.'
        : 'Network error while committing media confirmation.',
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Marks older active versions in the same slot folder as 'superseded'.
 * Never deletes from Backblaze B2. Returns explicit success/failure status.
 */
export async function markPreviousSlotVersionsSuperseded(
  target: SupabaseRestTarget | null,
  slotPrefix: string,
  activeObjectPath: string
): Promise<StorageWriteResult> {
  if (!target?.url || !target?.serviceRoleKey || !slotPrefix) {
    return { ok: false, error: 'Storage metadata service is not configured.' };
  }
  try {
    const encodedPrefix = encodeURIComponent(`${slotPrefix}%`);
    const encodedActive = encodeURIComponent(activeObjectPath);
    const res = await restFetch(
      target,
      `storage_objects?object_path=like.${encodedPrefix}&object_path=neq.${encodedActive}&status=eq.active`,
      {
        method: 'PATCH',
        body: JSON.stringify({
          status: 'superseded',
          updated_at: new Date().toISOString(),
        }),
      }
    );
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        error: `Failed to mark previous slot versions superseded (HTTP ${res.status}).`,
      };
    }
    return { ok: true, status: res.status };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Network error marking previous versions superseded.',
    };
  }
}

/**
 * Lists old superseded versions so Admin can inspect & manually delete them
 * to stay within Backblaze B2's 10 GB free tier.
 */
export async function listSupersededStorageObjects(
  target: SupabaseRestTarget | null,
  limit = 100
): Promise<StorageObjectSummary[]> {
  if (!target?.url || !target?.serviceRoleKey) return [];
  try {
    const res = await restFetch(
      target,
      `storage_objects?status=eq.superseded&order=updated_at.desc&limit=${Math.min(200, Math.max(1, limit))}&select=object_path,story_id,episode_id,category,mime_type,size_bytes,version,status,created_at,updated_at`
    );
    if (!res.ok) return [];
    const rows = (await res.json()) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      objectPath: String(r.object_path ?? ''),
      storyId: String(r.story_id ?? ''),
      episodeId: typeof r.episode_id === 'string' ? r.episode_id : null,
      category: String(r.category ?? 'audio'),
      mimeType: String(r.mime_type ?? 'application/octet-stream'),
      sizeBytes: Number(r.size_bytes ?? 0) || 0,
      version: Number(r.version ?? 1) || 1,
      status: String(r.status ?? 'superseded'),
      createdAt: String(r.created_at ?? ''),
      updatedAt: String(r.updated_at ?? ''),
    }));
  } catch {
    return [];
  }
}

