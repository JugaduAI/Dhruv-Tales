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
import { sanitizeMediaAuditDetails } from './mediaManagerPure.js';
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
      restFetch(
        target,
        'storage_objects?status=in.(active,superseded,pending_delete,delete_failed)&select=object_path,size_bytes,status'
      ),
      restFetch(
        target,
        `storage_usage_daily?usage_date=gte.${monthStart}&select=usage_date,origin_bytes,class_b_ops,class_c_ops,cdn_bytes,cdn_requests,cache_hits,cache_misses`
      ),
    ]);

    if (!objectsRes.ok || !dailyRes.ok) {
      return empty;
    }

    const objects = (await objectsRes.json()) as Array<{
      object_path?: string;
      size_bytes?: number;
      status?: string;
    }>;
    const dailyRows = (await dailyRes.json()) as Array<Record<string, unknown>>;

    // Deduplicate by object_path so shared paths are never double-counted
    const seenPaths = new Set<string>();
    let storageUsedBytes = 0;
    for (const o of objects) {
      const p = typeof o.object_path === 'string' ? o.object_path : '';
      if (p) {
        if (seenPaths.has(p)) continue;
        seenPaths.add(p);
      }
      const s = Number(o.size_bytes ?? 0);
      if (Number.isFinite(s) && s > 0) storageUsedBytes += s;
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
  durationSec?: number | null;
  originalFileName?: string | null;
  stageOnly?: boolean;
  uploadedByUid?: string | null;
}

export type AtomicConfirmResult =
  | {
      ok: true;
      outcome: 'confirmed' | 'already_active' | 'stale_superseded' | 'staged';
      idempotent: boolean;
      objectPath: string;
      activeObjectPath: string | null;
      version: number;
      status: 'active' | 'superseded' | 'staged';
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
        ...(typeof input.durationSec === 'number' && Number.isFinite(input.durationSec) && input.durationSec > 0
          ? { p_duration_sec: Math.max(1, Math.min(86400, Math.round(input.durationSec))) }
          : {}),
        ...(typeof input.originalFileName === 'string' && input.originalFileName.trim()
          ? { p_original_file_name: input.originalFileName.trim().slice(0, 200) }
          : {}),
        ...(input.stageOnly === true ? { p_stage_only: true } : {}),
        ...(typeof input.uploadedByUid === 'string' && input.uploadedByUid.trim()
          ? { p_uploaded_by_uid: input.uploadedByUid.trim() }
          : {}),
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
      (outcome !== 'confirmed' &&
        outcome !== 'already_active' &&
        outcome !== 'stale_superseded' &&
        outcome !== 'staged') ||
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
      status:
        outcome === 'stale_superseded'
          ? 'superseded'
          : outcome === 'staged'
            ? 'staged'
            : 'active',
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

// =============================================================================
// Phase 3.3 — Media Manager, Version History, Restore, Safe Versioned Deletion
// =============================================================================

export interface ManagedStorageObjectRow {
  id: string;
  objectPath: string;
  storyId: string;
  episodeId: string | null;
  ownerUid: string | null;
  provider: string;
  category: string;
  mimeType: string;
  sizeBytes: number | null;
  etag: string | null;
  version: number;
  status: string;
  durationSec: number | null;
  originalFileName: string | null;
  activatedAt: string | null;
  lastRestoredAt: string | null;
  deletedAt: string | null;
  deletionError: string | null;
  deletionAttempts: number;
  uploadedByUid?: string | null;
  needsReconciliation?: boolean;
  reconciliationNote?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MediaDeletionOperationRow {
  id: string;
  storageObjectId: string | null;
  objectPath: string;
  storyId: string;
  episodeId: string | null;
  ownerUid: string | null;
  requestedByUid: string | null;
  category: string;
  version: number;
  sizeBytes: number;
  status: string;
  versionsFound: number;
  versionsDeleted: number;
  deleteMarkersRemoved: number;
  b2VerifiedRemoved: boolean;
  cdnPurgeStatus: string;
  errorMessage: string | null;
  attempts: number;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface MediaAuditLogRow {
  id: string;
  adminId: string | null;
  adminEmail: string;
  action: string;
  target: string;
  targetId: string;
  details: Record<string, unknown>;
  summary: string;
  createdAt: string;
}

function mapManagedStorageRow(r: Record<string, unknown>): ManagedStorageObjectRow {
  const rawSize = r.size_bytes;
  const sizeBytes =
    typeof rawSize === 'number' && Number.isFinite(rawSize) && rawSize >= 0
      ? rawSize
      : rawSize === null || rawSize === undefined
        ? null
        : Number(rawSize);
  return {
    id: String(r.id ?? ''),
    objectPath: String(r.object_path ?? ''),
    storyId: String(r.story_id ?? ''),
    episodeId: typeof r.episode_id === 'string' && r.episode_id ? r.episode_id : null,
    ownerUid: typeof r.owner_uid === 'string' && r.owner_uid ? r.owner_uid : null,
    provider: String(r.provider ?? 'backblaze'),
    category: String(r.category ?? 'audio'),
    mimeType: String(r.mime_type ?? 'application/octet-stream'),
    sizeBytes: sizeBytes !== null && Number.isFinite(sizeBytes) && sizeBytes >= 0 ? sizeBytes : null,
    etag: typeof r.etag === 'string' ? r.etag : null,
    version: Math.max(1, Number(r.version ?? 1) || 1),
    status: String(r.status ?? 'active'),
    durationSec:
      typeof r.duration_sec === 'number' && Number.isFinite(r.duration_sec) && r.duration_sec > 0
        ? Math.round(r.duration_sec)
        : null,
    originalFileName: typeof r.original_file_name === 'string' ? r.original_file_name : null,
    activatedAt: typeof r.activated_at === 'string' ? r.activated_at : null,
    lastRestoredAt: typeof r.last_restored_at === 'string' ? r.last_restored_at : null,
    deletedAt: typeof r.deleted_at === 'string' ? r.deleted_at : null,
    deletionError: typeof r.deletion_error === 'string' ? r.deletion_error : null,
    deletionAttempts: Math.max(0, Number(r.deletion_attempts ?? 0) || 0),
    uploadedByUid: typeof r.uploaded_by_uid === 'string' && r.uploaded_by_uid ? r.uploaded_by_uid : null,
    needsReconciliation: r.needs_reconciliation === true,
    reconciliationNote: typeof r.reconciliation_note === 'string' ? r.reconciliation_note : null,
    createdAt: String(r.created_at ?? ''),
    updatedAt: String(r.updated_at ?? ''),
  };
}

const PHASE33_STORAGE_SELECT =
  'id,object_path,story_id,episode_id,owner_uid,uploaded_by_uid,provider,category,mime_type,size_bytes,etag,version,status,duration_sec,original_file_name,activated_at,last_restored_at,deleted_at,deletion_error,deletion_attempts,needs_reconciliation,reconciliation_note,created_at,updated_at';

const PHASE33_LEGACY_SELECT =
  'id,object_path,story_id,episode_id,owner_uid,provider,category,mime_type,size_bytes,etag,version,status,duration_sec,original_file_name,activated_at,last_restored_at,deleted_at,deletion_error,deletion_attempts,created_at,updated_at';

const LEGACY_STORAGE_SELECT =
  'id,object_path,story_id,episode_id,owner_uid,provider,category,mime_type,size_bytes,etag,version,status,created_at,updated_at';

export async function listManagedStorageObjects(
  target: SupabaseRestTarget | null,
  options?: {
    ownerUid?: string;
    storyId?: string;
    episodeId?: string;
    includeDeleted?: boolean;
    limit?: number;
  }
): Promise<{ ok: true; rows: ManagedStorageObjectRow[]; phase33ColumnsAvailable: boolean } | { ok: false; status?: number; error: string }> {
  if (!target?.url || !target?.serviceRoleKey) {
    return { ok: false, error: 'Storage database service is not configured.' };
  }

  const filters: string[] = [];
  if (options?.ownerUid) {
    filters.push(`owner_uid=eq.${encodeURIComponent(options.ownerUid)}`);
  }
  if (options?.storyId) {
    filters.push(`story_id=eq.${encodeURIComponent(options.storyId)}`);
  }
  if (options?.episodeId) {
    filters.push(`episode_id=eq.${encodeURIComponent(options.episodeId)}`);
  }
  if (!options?.includeDeleted) {
    filters.push('status=neq.deleted');
  }
  const limit = Math.min(2000, Math.max(1, options?.limit ?? 1000));
  filters.push('order=updated_at.desc');
  filters.push(`limit=${limit}`);

  try {
    let res = await restFetch(
      target,
      `storage_objects?${filters.join('&')}&select=${PHASE33_STORAGE_SELECT}`
    );
    let phase33ColumnsAvailable = true;

    if (!res.ok && res.status === 400) {
      res = await restFetch(
        target,
        `storage_objects?${filters.join('&')}&select=${PHASE33_LEGACY_SELECT}`
      );
    }
    if (!res.ok && res.status === 400) {
      // Fallback gracefully if Phase 3.3 SQL migration hasn't been executed yet
      phase33ColumnsAvailable = false;
      res = await restFetch(
        target,
        `storage_objects?${filters.join('&')}&select=${LEGACY_STORAGE_SELECT}`
      );
    }

    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        error: `Unable to load storage objects (HTTP ${res.status}).`,
      };
    }

    const raw = (await res.json()) as Array<Record<string, unknown>>;
    return {
      ok: true,
      rows: Array.isArray(raw) ? raw.map(mapManagedStorageRow) : [],
      phase33ColumnsAvailable,
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Network error loading storage objects.',
    };
  }
}

export async function getStorageObjectById(
  target: SupabaseRestTarget | null,
  storageObjectId: string
): Promise<{ ok: true; row: ManagedStorageObjectRow | null } | { ok: false; status?: number; error: string }> {
  if (!target?.url || !target?.serviceRoleKey || !storageObjectId) {
    return { ok: false, error: 'Invalid storage object lookup.' };
  }
  try {
    let res = await restFetch(
      target,
      `storage_objects?id=eq.${encodeURIComponent(storageObjectId)}&select=${PHASE33_STORAGE_SELECT}&limit=1`
    );
    if (!res.ok && res.status === 400) {
      res = await restFetch(
        target,
        `storage_objects?id=eq.${encodeURIComponent(storageObjectId)}&select=${PHASE33_LEGACY_SELECT}&limit=1`
      );
    }
    if (!res.ok && res.status === 400) {
      res = await restFetch(
        target,
        `storage_objects?id=eq.${encodeURIComponent(storageObjectId)}&select=${LEGACY_STORAGE_SELECT}&limit=1`
      );
    }
    if (!res.ok) {
      return { ok: false, status: res.status, error: `Failed to look up media record (HTTP ${res.status}).` };
    }
    const rows = (await res.json()) as Array<Record<string, unknown>>;
    return { ok: true, row: rows?.[0] ? mapManagedStorageRow(rows[0]) : null };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Network error looking up media record.' };
  }
}

/**
 * Checks the current status of a storage path before issuing a new playback URL
 * so permanently deleted or pending_delete objects can never be newly authorized.
 */
export async function getStorageObjectStatusByPath(
  target: SupabaseRestTarget | null,
  objectPath: string
): Promise<string | null> {
  if (!target?.url || !target?.serviceRoleKey || !objectPath) return null;
  try {
    const res = await restFetch(
      target,
      `storage_objects?object_path=eq.${encodeURIComponent(objectPath)}&select=status&limit=1`
    );
    if (!res.ok) return null;
    const rows = (await res.json()) as Array<{ status?: string }>;
    return typeof rows?.[0]?.status === 'string' ? rows[0].status : null;
  } catch {
    return null;
  }
}

export async function listMediaDeletionOperations(
  target: SupabaseRestTarget | null,
  options?: { ownerUid?: string; status?: string; limit?: number }
): Promise<{ ok: true; operations: MediaDeletionOperationRow[] } | { ok: false; missingTable?: boolean; error: string }> {
  if (!target?.url || !target?.serviceRoleKey) {
    return { ok: false, error: 'Database not configured.' };
  }
  const filters: string[] = [];
  if (options?.ownerUid) {
    filters.push(`owner_uid=eq.${encodeURIComponent(options.ownerUid)}`);
  }
  if (options?.status) {
    filters.push(`status=eq.${encodeURIComponent(options.status)}`);
  }
  filters.push('order=updated_at.desc');
  filters.push(`limit=${Math.min(200, Math.max(1, options?.limit ?? 100))}`);
  try {
    const res = await restFetch(
      target,
      `media_deletion_operations?${filters.join('&')}&select=id,storage_object_id,object_path,story_id,episode_id,owner_uid,requested_by_uid,category,version,size_bytes,status,versions_found,versions_deleted,delete_markers_removed,b2_verified_removed,cdn_purge_status,error_message,attempts,created_at,updated_at,completed_at`
    );
    if (!res.ok) {
      if (res.status === 404) {
        return { ok: false, missingTable: true, error: 'Phase 3.3 deletion operations table not installed yet.' };
      }
      return { ok: false, error: `Unable to load deletion operations (HTTP ${res.status}).` };
    }
    const raw = (await res.json()) as Array<Record<string, unknown>>;
    return {
      ok: true,
      operations: (Array.isArray(raw) ? raw : []).map((r) => ({
        id: String(r.id ?? ''),
        storageObjectId: typeof r.storage_object_id === 'string' ? r.storage_object_id : null,
        objectPath: String(r.object_path ?? ''),
        storyId: String(r.story_id ?? ''),
        episodeId: typeof r.episode_id === 'string' ? r.episode_id : null,
        ownerUid: typeof r.owner_uid === 'string' ? r.owner_uid : null,
        requestedByUid: typeof r.requested_by_uid === 'string' ? r.requested_by_uid : null,
        category: String(r.category ?? 'audio'),
        version: Math.max(1, Number(r.version ?? 1) || 1),
        sizeBytes: Math.max(0, Number(r.size_bytes ?? 0) || 0),
        status: String(r.status ?? 'pending'),
        versionsFound: Math.max(0, Number(r.versions_found ?? 0) || 0),
        versionsDeleted: Math.max(0, Number(r.versions_deleted ?? 0) || 0),
        deleteMarkersRemoved: Math.max(0, Number(r.delete_markers_removed ?? 0) || 0),
        b2VerifiedRemoved: Boolean(r.b2_verified_removed),
        cdnPurgeStatus: String(r.cdn_purge_status ?? 'not_attempted'),
        errorMessage: typeof r.error_message === 'string' ? r.error_message : null,
        attempts: Math.max(0, Number(r.attempts ?? 0) || 0),
        createdAt: String(r.created_at ?? ''),
        updatedAt: String(r.updated_at ?? ''),
        completedAt: typeof r.completed_at === 'string' ? r.completed_at : null,
      })),
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Network error loading deletion operations.' };
  }
}

export async function getMediaDeletionOperationById(
  target: SupabaseRestTarget | null,
  operationId: string
): Promise<{ ok: true; operation: MediaDeletionOperationRow | null } | { ok: false; error: string }> {
  if (!target?.url || !target?.serviceRoleKey || !operationId) {
    return { ok: false, error: 'Invalid deletion operation lookup.' };
  }
  try {
    const res = await restFetch(
      target,
      `media_deletion_operations?id=eq.${encodeURIComponent(operationId)}&select=id,storage_object_id,object_path,story_id,episode_id,owner_uid,requested_by_uid,category,version,size_bytes,status,versions_found,versions_deleted,delete_markers_removed,b2_verified_removed,cdn_purge_status,error_message,attempts,created_at,updated_at,completed_at&limit=1`
    );
    if (!res.ok) return { ok: false, error: `Unable to look up deletion operation (HTTP ${res.status}).` };
    const rows = (await res.json()) as Array<Record<string, unknown>>;
    const r = rows?.[0];
    if (!r) return { ok: true, operation: null };
    return {
      ok: true,
      operation: {
        id: String(r.id ?? ''),
        storageObjectId: typeof r.storage_object_id === 'string' ? r.storage_object_id : null,
        objectPath: String(r.object_path ?? ''),
        storyId: String(r.story_id ?? ''),
        episodeId: typeof r.episode_id === 'string' ? r.episode_id : null,
        ownerUid: typeof r.owner_uid === 'string' ? r.owner_uid : null,
        requestedByUid: typeof r.requested_by_uid === 'string' ? r.requested_by_uid : null,
        category: String(r.category ?? 'audio'),
        version: Math.max(1, Number(r.version ?? 1) || 1),
        sizeBytes: Math.max(0, Number(r.size_bytes ?? 0) || 0),
        status: String(r.status ?? 'pending'),
        versionsFound: Math.max(0, Number(r.versions_found ?? 0) || 0),
        versionsDeleted: Math.max(0, Number(r.versions_deleted ?? 0) || 0),
        deleteMarkersRemoved: Math.max(0, Number(r.delete_markers_removed ?? 0) || 0),
        b2VerifiedRemoved: Boolean(r.b2_verified_removed),
        cdnPurgeStatus: String(r.cdn_purge_status ?? 'not_attempted'),
        errorMessage: typeof r.error_message === 'string' ? r.error_message : null,
        attempts: Math.max(0, Number(r.attempts ?? 0) || 0),
        createdAt: String(r.created_at ?? ''),
        updatedAt: String(r.updated_at ?? ''),
        completedAt: typeof r.completed_at === 'string' ? r.completed_at : null,
      },
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Network error looking up deletion operation.' };
  }
}

export async function listMediaAuditLogs(
  target: SupabaseRestTarget | null,
  limit = 80
): Promise<MediaAuditLogRow[]> {
  if (!target?.url || !target?.serviceRoleKey) return [];
  try {
    const actions =
      'media_version_restore,media_version_delete,media_version_delete_failed,media_deletion_recovered';
    const res = await restFetch(
      target,
      `audit_logs?action=in.(${actions})&order=created_at.desc&limit=${Math.min(200, Math.max(1, limit))}&select=id,admin_id,admin_email,action,target,target_id,details,summary,created_at`
    );
    if (!res.ok) return [];
    const rows = (await res.json()) as Array<Record<string, unknown>>;
    return (Array.isArray(rows) ? rows : []).map((r) => ({
      id: String(r.id ?? ''),
      adminId: typeof r.admin_id === 'string' ? r.admin_id : null,
      adminEmail: String(r.admin_email ?? ''),
      action: String(r.action ?? ''),
      target: String(r.target ?? ''),
      targetId: String(r.target_id ?? ''),
      details:
        r.details && typeof r.details === 'object' && !Array.isArray(r.details)
          ? (r.details as Record<string, unknown>)
          : {},
      summary: String(r.summary ?? ''),
      createdAt: String(r.created_at ?? ''),
    }));
  } catch {
    return [];
  }
}

export async function writeMediaAuditLog(
  target: SupabaseRestTarget | null,
  entry: {
    actorUid: string;
    actorEmail: string;
    action: string;
    targetId: string;
    details: Record<string, unknown>;
    summary: string;
  }
): Promise<void> {
  if (!target?.url || !target?.serviceRoleKey) return;
  try {
    await restFetch(target, 'audit_logs', {
      method: 'POST',
      body: JSON.stringify({
        admin_id: entry.actorUid,
        admin_email: entry.actorEmail,
        action: entry.action,
        target: 'storage_objects',
        target_id: entry.targetId,
        details: sanitizeMediaAuditDetails(entry.details),
        summary: entry.summary.slice(0, 300),
      }),
    });
  } catch {
    // Non-fatal fallback
  }
}

function parsePgRpcError(
  rawText: string,
  status: number
): { code: string; status: number; message: string } {
  let pgCode = '';
  let message = '';
  try {
    const parsed = JSON.parse(rawText) as { code?: unknown; message?: unknown; error?: unknown };
    if (typeof parsed.code === 'string') pgCode = parsed.code;
    if (typeof parsed.message === 'string') message = parsed.message;
    else if (typeof parsed.error === 'string') message = parsed.error;
  } catch {
    // ignore
  }
  if (status === 404 || pgCode === 'PGRST202' || pgCode === '42883') {
    return {
      code: 'migration_missing',
      status: 503,
      message: 'Phase 3.3 media management database functions are not installed yet.',
    };
  }
  if (message.startsWith('DT_FORBIDDEN:')) {
    const parts = message.split(':');
    return {
      code: parts[1] || 'forbidden',
      status: 403,
      message: parts.slice(2).join(':').trim() || 'Not authorized.',
    };
  }
  if (message.startsWith('DT_NOT_FOUND:')) {
    const parts = message.split(':');
    return {
      code: parts[1] || 'not_found',
      status: 404,
      message: parts.slice(2).join(':').trim() || 'Record not found.',
    };
  }
  if (message.startsWith('DT_CONFLICT:')) {
    const parts = message.split(':');
    return {
      code: parts[1] || 'conflict',
      status: 409,
      message: parts.slice(2).join(':').trim() || 'Conflict modifying media version.',
    };
  }
  if (message.startsWith('DT_INVALID:')) {
    const parts = message.split(':');
    return {
      code: parts[1] || 'invalid_request',
      status: 400,
      message: parts.slice(2).join(':').trim() || 'Invalid request.',
    };
  }
  return {
    code: 'rpc_failed',
    status: status >= 400 && status < 600 ? status : 503,
    message: `Database operation failed (HTTP ${status}).`,
  };
}

export async function restoreStorageObjectVersionRpc(
  target: SupabaseRestTarget | null,
  input: {
    storageObjectId: string;
    actorUid: string;
    actorEmail: string;
    actorIsAdmin: boolean;
    expectedRevision?: number | null;
    expectedActivePath?: string | null;
  }
): Promise<
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; code: string; status: number; error: string }
> {
  if (!target?.url || !target?.serviceRoleKey) {
    return { ok: false, code: 'missing_config', status: 503, error: 'Database not configured.' };
  }
  try {
    const res = await restFetch(target, 'rpc/restore_storage_object_version', {
      method: 'POST',
      body: JSON.stringify({
        p_storage_object_id: input.storageObjectId,
        p_actor_uid: input.actorUid,
        p_actor_email: input.actorEmail,
        p_actor_is_admin: input.actorIsAdmin,
        p_expected_revision:
          typeof input.expectedRevision === 'number' && Number.isInteger(input.expectedRevision)
            ? input.expectedRevision
            : null,
        p_expected_active_path:
          typeof input.expectedActivePath === 'string' ? input.expectedActivePath.trim() : null,
      }),
    });
    const rawText = await res.text();
    if (!res.ok) {
      const parsed = parsePgRpcError(rawText, res.status);
      return { ok: false, code: parsed.code, status: parsed.status, error: parsed.message };
    }
    const data = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : {};
    return { ok: true, data };
  } catch (err) {
    return {
      ok: false,
      code: 'network_error',
      status: 503,
      error: err instanceof Error ? err.message : 'Network error restoring media version.',
    };
  }
}

export async function beginMediaDeletionRpc(
  target: SupabaseRestTarget | null,
  input: {
    storageObjectId: string;
    actorUid: string;
    actorIsAdmin: boolean;
    retryOperationId?: string | null;
  }
): Promise<
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; code: string; status: number; error: string }
> {
  if (!target?.url || !target?.serviceRoleKey) {
    return { ok: false, code: 'missing_config', status: 503, error: 'Database not configured.' };
  }
  try {
    const res = await restFetch(target, 'rpc/begin_media_deletion_operation', {
      method: 'POST',
      body: JSON.stringify({
        p_storage_object_id: input.storageObjectId,
        p_actor_uid: input.actorUid,
        p_actor_is_admin: input.actorIsAdmin,
        p_retry_operation_id: input.retryOperationId ?? null,
      }),
    });
    const rawText = await res.text();
    if (!res.ok) {
      const parsed = parsePgRpcError(rawText, res.status);
      return { ok: false, code: parsed.code, status: parsed.status, error: parsed.message };
    }
    const data = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : {};
    return { ok: true, data };
  } catch (err) {
    return {
      ok: false,
      code: 'network_error',
      status: 503,
      error: err instanceof Error ? err.message : 'Network error starting deletion.',
    };
  }
}

export async function finalizeMediaDeletionRpc(
  target: SupabaseRestTarget | null,
  input: {
    operationId: string;
    outcome: 'storage_deleted' | 'completed' | 'failed' | 'cancelled';
    actorUid: string;
    actorEmail: string;
    versionsFound?: number;
    versionsDeleted?: number;
    deleteMarkersRemoved?: number;
    b2VerifiedRemoved?: boolean;
    cdnPurgeStatus?: string;
    errorMessage?: string | null;
    isRecovery?: boolean;
  }
): Promise<
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; code: string; status: number; error: string }
> {
  if (!target?.url || !target?.serviceRoleKey) {
    return { ok: false, code: 'missing_config', status: 503, error: 'Database not configured.' };
  }
  try {
    const res = await restFetch(target, 'rpc/finalize_media_deletion_operation', {
      method: 'POST',
      body: JSON.stringify({
        p_operation_id: input.operationId,
        p_outcome: input.outcome,
        p_actor_uid: input.actorUid,
        p_actor_email: input.actorEmail,
        p_versions_found: input.versionsFound ?? 0,
        p_versions_deleted: input.versionsDeleted ?? 0,
        p_delete_markers_removed: input.deleteMarkersRemoved ?? 0,
        p_b2_verified_removed: Boolean(input.b2VerifiedRemoved),
        p_cdn_purge_status: input.cdnPurgeStatus ?? 'not_attempted',
        p_error_message: input.errorMessage ?? null,
        p_is_recovery: Boolean(input.isRecovery),
      }),
    });
    const rawText = await res.text();
    if (!res.ok) {
      const parsed = parsePgRpcError(rawText, res.status);
      return { ok: false, code: parsed.code, status: parsed.status, error: parsed.message };
    }
    const data = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : {};
    return { ok: true, data };
  } catch (err) {
    return {
      ok: false,
      code: 'network_error',
      status: 503,
      error: err instanceof Error ? err.message : 'Network error finalizing deletion.',
    };
  }
}

export interface MediaLookupContext {
  stories: Array<{
    id: string;
    title: string;
    titleHi: string;
    ownerUid: string | null;
    coverUrl: string | null;
    isDeleted: boolean;
  }>;
  episodes: Array<{
    id: string;
    storyId: string;
    episodeNumber: number;
    title: string;
    titleHi: string;
    durationSec: number;
    audioDurationSec: number | null;
    videoDurationSec: number | null;
    audioRefId: string | null;
    videoRefId: string | null;
    mediaRefId: string | null;
    isDeleted: boolean;
  }>;
  ownerLabels: Record<string, string>;
}

export async function loadMediaLookupContext(
  target: SupabaseRestTarget | null,
  ownerUid?: string
): Promise<MediaLookupContext> {
  const empty: MediaLookupContext = { stories: [], episodes: [], ownerLabels: {} };
  if (!target?.url || !target?.serviceRoleKey) return empty;

  const ownerFilter = ownerUid ? `&creator_owner_uid=eq.${encodeURIComponent(ownerUid)}` : '';

  try {
    let [storiesRes, episodesRes, profilesRes] = await Promise.all([
      restFetch(
        target,
        `stories?select=id,title,title_hi,creator_owner_uid,cover_url,backdrop_url,is_deleted${ownerFilter}&limit=500`
      ),
      restFetch(
        target,
        `episodes?select=id,story_id,episode_number,title,title_hi,duration_sec,audio_duration_sec,video_duration_sec,media_ref,audio_ref,video_media_ref,is_deleted${ownerFilter}&limit=2000`
      ),
      ownerUid
        ? restFetch(
            target,
            `profiles?id=eq.${encodeURIComponent(ownerUid)}&select=id,display_name,email,user_code&limit=1`
          )
        : restFetch(target, `profiles?role=in.(creator,admin)&select=id,display_name,email,user_code&limit=500`),
    ]);

    if (!storiesRes.ok && storiesRes.status === 400) {
      storiesRes = await restFetch(
        target,
        `stories?select=id,title,title_hi,creator_owner_uid,cover_url,is_deleted${ownerFilter}&limit=500`
      );
    }
    if (!episodesRes.ok && episodesRes.status === 400) {
      episodesRes = await restFetch(
        target,
        `episodes?select=id,story_id,episode_number,title,title_hi,duration_sec,media_ref,audio_ref,video_media_ref,is_deleted${ownerFilter}&limit=2000`
      );
    }

    const storiesRaw = storiesRes.ok ? ((await storiesRes.json()) as Array<Record<string, unknown>>) : [];
    const episodesRaw = episodesRes.ok ? ((await episodesRes.json()) as Array<Record<string, unknown>>) : [];
    const profilesRaw = profilesRes.ok ? ((await profilesRes.json()) as Array<Record<string, unknown>>) : [];

    const ownerLabels: Record<string, string> = {};
    for (const p of Array.isArray(profilesRaw) ? profilesRaw : []) {
      const id = typeof p.id === 'string' ? p.id : '';
      if (!id) continue;
      const name = typeof p.display_name === 'string' && p.display_name.trim() ? p.display_name.trim() : '';
      const email = typeof p.email === 'string' ? p.email : '';
      const code = typeof p.user_code === 'string' ? p.user_code : '';
      ownerLabels[id] = name || code || email.split('@')[0] || id.slice(0, 8);
    }

    const extractRefId = (ref: unknown): string | null => {
      if (!ref || typeof ref !== 'object' || Array.isArray(ref)) return null;
      const id = (ref as { id?: unknown }).id;
      return typeof id === 'string' && id.trim() ? id.trim() : null;
    };

    return {
      stories: (Array.isArray(storiesRaw) ? storiesRaw : []).map((s) => ({
        id: String(s.id ?? ''),
        title: String(s.title ?? 'Untitled Story'),
        titleHi: String(s.title_hi ?? s.title ?? ''),
        ownerUid: typeof s.creator_owner_uid === 'string' ? s.creator_owner_uid : null,
        coverUrl: typeof s.cover_url === 'string' ? s.cover_url : null,
        isDeleted: s.is_deleted === true,
      })),
      episodes: (Array.isArray(episodesRaw) ? episodesRaw : []).map((e) => ({
        id: String(e.id ?? ''),
        storyId: String(e.story_id ?? ''),
        episodeNumber: Math.max(1, Number(e.episode_number ?? 1) || 1),
        title: String(e.title ?? 'Untitled Episode'),
        titleHi: String(e.title_hi ?? e.title ?? ''),
        durationSec: Math.max(0, Number(e.duration_sec ?? 0) || 0),
        audioDurationSec:
          typeof e.audio_duration_sec === 'number' && Number.isFinite(e.audio_duration_sec)
            ? e.audio_duration_sec
            : null,
        videoDurationSec:
          typeof e.video_duration_sec === 'number' && Number.isFinite(e.video_duration_sec)
            ? e.video_duration_sec
            : null,
        audioRefId: extractRefId(e.audio_ref),
        videoRefId: extractRefId(e.video_media_ref),
        mediaRefId: extractRefId(e.media_ref),
        isDeleted: e.is_deleted === true,
      })),
      ownerLabels,
    };
  } catch {
    return empty;
  }
}

export async function commitEpisodeMediaSelectionRpc(
  target: SupabaseRestTarget | null,
  input: {
    storyId: string;
    episodeId: string;
    actorUid: string;
    actorEmail: string;
    actorIsAdmin: boolean;
    audioObjectPath?: string | null;
    videoObjectPath?: string | null;
    audioDurationSec?: number | null;
    videoDurationSec?: number | null;
    episodeDurationSec?: number | null;
    expectedAudioRevision?: number | null;
    expectedVideoRevision?: number | null;
    expectedAudioPath?: string | null;
    expectedVideoPath?: string | null;
  }
): Promise<
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; code: string; status: number; error: string }
> {
  if (!target?.url || !target?.serviceRoleKey) {
    return { ok: false, code: 'missing_config', status: 503, error: 'Database not configured.' };
  }
  try {
    const res = await restFetch(target, 'rpc/commit_episode_media_selection', {
      method: 'POST',
      body: JSON.stringify({
        p_story_id: input.storyId,
        p_episode_id: input.episodeId,
        p_actor_uid: input.actorUid,
        p_actor_email: input.actorEmail,
        p_actor_is_admin: input.actorIsAdmin,
        p_audio_object_path: input.audioObjectPath ?? null,
        p_video_object_path: input.videoObjectPath ?? null,
        p_audio_duration_sec:
          typeof input.audioDurationSec === 'number' && Number.isFinite(input.audioDurationSec) && input.audioDurationSec > 0
            ? Math.max(1, Math.min(86400, Math.round(input.audioDurationSec)))
            : null,
        p_video_duration_sec:
          typeof input.videoDurationSec === 'number' && Number.isFinite(input.videoDurationSec) && input.videoDurationSec > 0
            ? Math.max(1, Math.min(86400, Math.round(input.videoDurationSec)))
            : null,
        p_episode_duration_sec:
          typeof input.episodeDurationSec === 'number' && Number.isFinite(input.episodeDurationSec) && input.episodeDurationSec > 0
            ? Math.max(1, Math.min(86400, Math.round(input.episodeDurationSec)))
            : null,
        p_expected_audio_revision:
          typeof input.expectedAudioRevision === 'number' && Number.isInteger(input.expectedAudioRevision)
            ? input.expectedAudioRevision
            : null,
        p_expected_video_revision:
          typeof input.expectedVideoRevision === 'number' && Number.isInteger(input.expectedVideoRevision)
            ? input.expectedVideoRevision
            : null,
        p_expected_audio_path:
          typeof input.expectedAudioPath === 'string' ? input.expectedAudioPath.trim() : null,
        p_expected_video_path:
          typeof input.expectedVideoPath === 'string' ? input.expectedVideoPath.trim() : null,
      }),
    });
    const rawText = await res.text();
    if (!res.ok) {
      const parsed = parsePgRpcError(rawText, res.status);
      return { ok: false, code: parsed.code, status: parsed.status, error: parsed.message };
    }
    const data = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : {};
    return { ok: true, data };
  } catch (err) {
    return {
      ok: false,
      code: 'network_error',
      status: 503,
      error: err instanceof Error ? err.message : 'Network error committing episode media.',
    };
  }
}

export interface SaveEpisodeAtomicRpcInput {
  mode: 'create' | 'update';
  storyId: string;
  episodeId: string;
  actorUid: string;
  actorEmail: string;
  actorIsAdmin: boolean;
  episodeNumber: number;
  title: string;
  titleHi: string;
  description?: string;
  descriptionHi?: string;
  durationSec: number;
  priceStars: number;
  isEnding?: boolean;
  choicePoint?: Record<string, unknown> | null;
  audioRef?: Record<string, unknown> | null;
  videoRef?: Record<string, unknown> | null;
  audioDurationSec?: number | null;
  videoDurationSec?: number | null;
  expectedAudioRevision?: number | null;
  expectedVideoRevision?: number | null;
  expectedAudioPath?: string | null;
  expectedVideoPath?: string | null;
  updateAudioSlot?: boolean;
  updateVideoSlot?: boolean;
  updateChoicePoint?: boolean;
  updateIsEnding?: boolean;
  updateTitleHi?: boolean;
  updateDescription?: boolean;
  updateDescriptionHi?: boolean;
  updateDurationSec?: boolean;
  updatePriceStars?: boolean;
  updateEpisodeNumber?: boolean;
}

export async function saveEpisodeWithMediaAtomicRpc(
  target: SupabaseRestTarget | null,
  input: SaveEpisodeAtomicRpcInput
): Promise<
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; code: string; status: number; error: string }
> {
  if (!target?.url || !target?.serviceRoleKey) {
    return { ok: false, code: 'missing_config', status: 503, error: 'Database not configured.' };
  }
  try {
    const res = await restFetch(target, 'rpc/save_episode_with_media_atomic', {
      method: 'POST',
      body: JSON.stringify({
        p_mode: input.mode,
        p_story_id: input.storyId,
        p_episode_id: input.episodeId,
        p_actor_uid: input.actorUid,
        p_actor_email: input.actorEmail,
        p_actor_is_admin: input.actorIsAdmin,
        p_episode_number: Math.max(1, Math.min(500, Math.floor(input.episodeNumber || 1))),
        p_title: input.title,
        p_title_hi: input.titleHi || input.title,
        p_description: input.description ?? '',
        p_description_hi: input.descriptionHi ?? input.description ?? '',
        p_duration_sec: Math.max(1, Math.min(86400, Math.round(input.durationSec || 180))),
        p_price_stars: Math.max(0, Math.min(100_000, Math.floor(input.priceStars || 0))),
        p_is_ending: Boolean(input.isEnding),
        p_choice_point: input.choicePoint ?? null,
        p_audio_ref: input.audioRef ?? null,
        p_video_ref: input.videoRef ?? null,
        p_audio_duration_sec:
          typeof input.audioDurationSec === 'number' && Number.isFinite(input.audioDurationSec) && input.audioDurationSec > 0
            ? Math.max(1, Math.min(86400, Math.round(input.audioDurationSec)))
            : null,
        p_video_duration_sec:
          typeof input.videoDurationSec === 'number' && Number.isFinite(input.videoDurationSec) && input.videoDurationSec > 0
            ? Math.max(1, Math.min(86400, Math.round(input.videoDurationSec)))
            : null,
        p_expected_audio_revision:
          typeof input.expectedAudioRevision === 'number' && Number.isInteger(input.expectedAudioRevision)
            ? input.expectedAudioRevision
            : null,
        p_expected_video_revision:
          typeof input.expectedVideoRevision === 'number' && Number.isInteger(input.expectedVideoRevision)
            ? input.expectedVideoRevision
            : null,
        p_expected_audio_path:
          typeof input.expectedAudioPath === 'string' ? input.expectedAudioPath.trim() : null,
        p_expected_video_path:
          typeof input.expectedVideoPath === 'string' ? input.expectedVideoPath.trim() : null,
        p_update_audio_slot: input.mode === 'create' ? input.updateAudioSlot !== false : input.updateAudioSlot === true,
        p_update_video_slot: input.mode === 'create' ? input.updateVideoSlot !== false : input.updateVideoSlot === true,
        p_update_choice_point: input.updateChoicePoint === true,
        p_update_is_ending: input.updateIsEnding === true,
        p_update_title_hi: input.updateTitleHi !== false,
        p_update_description: input.updateDescription !== false,
        p_update_description_hi: input.updateDescriptionHi !== false,
        p_update_duration_sec: input.updateDurationSec !== false,
        p_update_price_stars: input.updatePriceStars !== false,
        p_update_episode_number: input.updateEpisodeNumber !== false,
      }),
    });
    const rawText = await res.text();
    if (!res.ok) {
      const parsed = parsePgRpcError(rawText, res.status);
      return { ok: false, code: parsed.code, status: parsed.status, error: parsed.message };
    }
    const data = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : {};
    return { ok: true, data };
  } catch (err) {
    return {
      ok: false,
      code: 'network_error',
      status: 503,
      error: err instanceof Error ? err.message : 'Network error saving episode atomically.',
    };
  }
}

export async function manuallyReconcileStorageObjectRpc(
  target: SupabaseRestTarget | null,
  input: {
    storageObjectId: string;
    episodeId: string;
    slot: 'audio' | 'video';
    actorUid: string;
    actorEmail: string;
    actorIsAdmin: boolean;
  }
): Promise<
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; code: string; status: number; error: string }
> {
  if (!target?.url || !target?.serviceRoleKey) {
    return { ok: false, code: 'missing_config', status: 503, error: 'Database not configured.' };
  }
  try {
    const res = await restFetch(target, 'rpc/manually_reconcile_storage_object', {
      method: 'POST',
      body: JSON.stringify({
        p_storage_object_id: input.storageObjectId,
        p_episode_id: input.episodeId,
        p_slot: input.slot,
        p_actor_uid: input.actorUid,
        p_actor_email: input.actorEmail,
        p_actor_is_admin: input.actorIsAdmin,
      }),
    });
    const rawText = await res.text();
    if (!res.ok) {
      const parsed = parsePgRpcError(rawText, res.status);
      return { ok: false, code: parsed.code, status: parsed.status, error: parsed.message };
    }
    const data = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : {};
    return { ok: true, data };
  } catch (err) {
    return {
      ok: false,
      code: 'network_error',
      status: 503,
      error: err instanceof Error ? err.message : 'Network error reconciling media record.',
    };
  }
}

export async function updateStorageObjectDurationRpc(
  target: SupabaseRestTarget | null,
  input: {
    storageObjectId: string;
    durationSec: number;
    actorUid: string;
    actorEmail?: string;
    actorIsAdmin: boolean;
    force?: boolean;
    expectedEpisodeId?: string | null;
    expectedEpisodeIdSet?: boolean;
    expectedObjectPath?: string | null;
    expectedStatus?: string | null;
    expectedCategory?: string | null;
    expectedStoryId?: string | null;
    expectedSlotRevision?: number | null;
  }
): Promise<
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; code: string; status: number; error: string }
> {
  if (!target?.url || !target?.serviceRoleKey) {
    return { ok: false, code: 'missing_config', status: 503, error: 'Database not configured.' };
  }
  if (typeof input.durationSec !== 'number' || !Number.isFinite(input.durationSec) || input.durationSec <= 0) {
    return {
      ok: false,
      code: 'invalid_request',
      status: 400,
      error: 'Valid numeric durationSec (1..86400 seconds) is required.',
    };
  }
  const roundedDuration = Math.round(input.durationSec);
  if (roundedDuration < 1 || roundedDuration > 86400) {
    return {
      ok: false,
      code: 'invalid_request',
      status: 400,
      error: 'Valid durationSec (1..86400 seconds) is required.',
    };
  }
  try {
    const res = await restFetch(target, 'rpc/repair_storage_object_duration', {
      method: 'POST',
      body: JSON.stringify({
        p_storage_object_id: input.storageObjectId,
        p_duration_sec: roundedDuration,
        p_actor_uid: input.actorUid,
        p_actor_email: input.actorEmail ?? '',
        p_actor_is_admin: input.actorIsAdmin,
        p_force: input.force === true,
        p_expected_episode_id: input.expectedEpisodeId ?? null,
        p_expected_object_path: input.expectedObjectPath ?? null,
        p_expected_episode_id_set: Boolean(input.expectedEpisodeIdSet),
        p_expected_status: input.expectedStatus ?? null,
        p_expected_category: input.expectedCategory ?? null,
        p_expected_story_id: input.expectedStoryId ?? null,
        p_expected_slot_revision:
          typeof input.expectedSlotRevision === 'number' && Number.isInteger(input.expectedSlotRevision)
            ? input.expectedSlotRevision
            : null,
      }),
    });
    const rawText = await res.text();
    if (!res.ok) {
      const parsed = parsePgRpcError(rawText, res.status);
      // Pre-migration fallback ONLY when Phase 3.7 RPC is not installed yet.
      if (parsed.code === 'migration_missing') {
        const legacyRes = await restFetch(target, 'rpc/update_storage_object_duration', {
          method: 'POST',
          body: JSON.stringify({
            p_storage_object_id: input.storageObjectId,
            p_duration_sec: roundedDuration,
            p_actor_uid: input.actorUid,
            p_actor_is_admin: input.actorIsAdmin,
            p_force: input.force === true,
          }),
        });
        const legacyText = await legacyRes.text();
        if (!legacyRes.ok) {
          const legacyParsed = parsePgRpcError(legacyText, legacyRes.status);
          return {
            ok: false,
            code: legacyParsed.code,
            status: legacyParsed.status,
            error: legacyParsed.message,
          };
        }
        const legacyData = legacyText ? (JSON.parse(legacyText) as Record<string, unknown>) : {};
        return { ok: true, data: legacyData };
      }
      return { ok: false, code: parsed.code, status: parsed.status, error: parsed.message };
    }
    const data = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : {};
    return { ok: true, data };
  } catch (err) {
    return {
      ok: false,
      code: 'network_error',
      status: 503,
      error: err instanceof Error ? err.message : 'Network error recording media duration.',
    };
  }
}

export async function getMediaMetadataHealthSummaryRpc(
  target: SupabaseRestTarget | null
): Promise<
  | { ok: true; summary: Record<string, unknown> }
  | { ok: false; code: string; status: number; error: string }
> {
  if (!target?.url || !target?.serviceRoleKey) {
    return { ok: false, code: 'missing_config', status: 503, error: 'Database not configured.' };
  }
  try {
    const res = await restFetch(target, 'rpc/get_media_metadata_health_summary', {
      method: 'POST',
      body: JSON.stringify({}),
    });
    const rawText = await res.text();
    if (!res.ok) {
      const parsed = parsePgRpcError(rawText, res.status);
      return { ok: false, code: parsed.code, status: parsed.status, error: parsed.message };
    }
    const summary = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : {};
    return { ok: true, summary };
  } catch (err) {
    return {
      ok: false,
      code: 'network_error',
      status: 503,
      error: err instanceof Error ? err.message : 'Network error loading media metadata health summary.',
    };
  }
}

export async function listMediaMissingDurationPageRpc(
  target: SupabaseRestTarget | null,
  input: {
    status?: string;
    category?: string;
    page?: number;
    pageSize?: number;
  }
): Promise<
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; code: string; status: number; error: string }
> {
  if (!target?.url || !target?.serviceRoleKey) {
    return { ok: false, code: 'missing_config', status: 503, error: 'Database not configured.' };
  }
  try {
    const res = await restFetch(target, 'rpc/list_media_missing_duration_page', {
      method: 'POST',
      body: JSON.stringify({
        p_status: input.status ?? 'all',
        p_category: input.category ?? 'all',
        p_page: Math.max(1, Math.floor(input.page ?? 1)),
        p_page_size: Math.min(100, Math.max(1, Math.floor(input.pageSize ?? 25))),
      }),
    });
    const rawText = await res.text();
    if (!res.ok) {
      const parsed = parsePgRpcError(rawText, res.status);
      return { ok: false, code: parsed.code, status: parsed.status, error: parsed.message };
    }
    const data = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : {};
    return { ok: true, data };
  } catch (err) {
    return {
      ok: false,
      code: 'network_error',
      status: 503,
      error: err instanceof Error ? err.message : 'Network error listing missing media durations.',
    };
  }
}

export async function reconcileStorageAssociationsRpc(
  target: SupabaseRestTarget | null
): Promise<
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; code: string; status: number; error: string }
> {
  if (!target?.url || !target?.serviceRoleKey) {
    return { ok: false, code: 'missing_config', status: 503, error: 'Database not configured.' };
  }
  try {
    const res = await restFetch(target, 'rpc/reconcile_storage_object_associations', {
      method: 'POST',
      body: JSON.stringify({}),
    });
    const rawText = await res.text();
    if (!res.ok) {
      const parsed = parsePgRpcError(rawText, res.status);
      return { ok: false, code: parsed.code, status: parsed.status, error: parsed.message };
    }
    return { ok: true, data: rawText ? (JSON.parse(rawText) as Record<string, unknown>) : {} };
  } catch (err) {
    return {
      ok: false,
      code: 'network_error',
      status: 503,
      error: err instanceof Error ? err.message : 'Network error reconciling media associations.',
    };
  }
}

export async function getStorageUsageSummaryRpc(
  target: SupabaseRestTarget | null,
  ownerUid?: string | null
): Promise<
  | { ok: true; summary: Record<string, unknown> }
  | { ok: false; code: string; status: number; error: string }
> {
  if (!target?.url || !target?.serviceRoleKey) {
    return { ok: false, code: 'missing_config', status: 503, error: 'Database not configured.' };
  }
  try {
    const res = await restFetch(target, 'rpc/get_storage_usage_summary', {
      method: 'POST',
      body: JSON.stringify({
        p_owner_uid: ownerUid ?? null,
      }),
    });
    const rawText = await res.text();
    if (!res.ok) {
      const parsed = parsePgRpcError(rawText, res.status);
      return { ok: false, code: parsed.code, status: parsed.status, error: parsed.message };
    }
    const parsed = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : {};
    return { ok: true, summary: parsed };
  } catch (err) {
    return {
      ok: false,
      code: 'network_error',
      status: 503,
      error: err instanceof Error ? err.message : 'Network error aggregating storage usage.',
    };
  }
}

export async function listManagedStorageObjectsPageRpc(
  target: SupabaseRestTarget | null,
  params: {
    ownerUid?: string | null;
    storyId?: string | null;
    episodeId?: string | null;
    category?: string | null;
    status?: string | null;
    search?: string | null;
    sort?: string | null;
    page?: number;
    pageSize?: number;
  }
): Promise<
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; code: string; status: number; error: string }
> {
  if (!target?.url || !target?.serviceRoleKey) {
    return { ok: false, code: 'missing_config', status: 503, error: 'Database not configured.' };
  }
  try {
    const res = await restFetch(target, 'rpc/list_managed_storage_objects_page', {
      method: 'POST',
      body: JSON.stringify({
        p_owner_uid: params.ownerUid ?? null,
        p_story_id: params.storyId ?? null,
        p_episode_id: params.episodeId ?? null,
        p_category: params.category ?? null,
        p_status: params.status ?? null,
        p_search: params.search ?? null,
        p_sort: params.sort ?? 'newest',
        p_page: params.page ?? 1,
        p_page_size: params.pageSize ?? 25,
      }),
    });
    const rawText = await res.text();
    if (!res.ok) {
      const parsed = parsePgRpcError(rawText, res.status);
      return { ok: false, code: parsed.code, status: parsed.status, error: parsed.message };
    }
    const parsed = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : {};
    return { ok: true, data: parsed };
  } catch (err) {
    return {
      ok: false,
      code: 'network_error',
      status: 503,
      error: err instanceof Error ? err.message : 'Network error loading paginated media.',
    };
  }
}

export async function getStorageReconciliationIssuesRpc(
  target: SupabaseRestTarget | null
): Promise<
  | { ok: true; issues: Array<Record<string, unknown>> }
  | { ok: false; code: string; status: number; error: string }
> {
  if (!target?.url || !target?.serviceRoleKey) {
    return { ok: false, code: 'missing_config', status: 503, error: 'Database not configured.' };
  }
  try {
    const res = await restFetch(target, 'rpc/get_storage_reconciliation_issues', {
      method: 'POST',
      body: JSON.stringify({}),
    });
    const rawText = await res.text();
    if (!res.ok) {
      const parsed = parsePgRpcError(rawText, res.status);
      return { ok: false, code: parsed.code, status: parsed.status, error: parsed.message };
    }
    const parsed = rawText ? (JSON.parse(rawText) as unknown) : [];
    return { ok: true, issues: Array.isArray(parsed) ? (parsed as Array<Record<string, unknown>>) : [] };
  } catch (err) {
    return {
      ok: false,
      code: 'network_error',
      status: 503,
      error: err instanceof Error ? err.message : 'Network error detecting storage issues.',
    };
  }
}




