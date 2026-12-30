/**
 * Lightweight bounded in-memory TTL cache with request deduplication,
 * prefix invalidation, and strict user-scoped private cache isolation.
 *
 * SECURITY RULE:
 * Never cache secrets, wallet balances, payment status, role assignments,
 * ban states, episode entitlements, or signed media URLs in public cache.
 */

export const CACHE_TTLS = {
  CATEGORIES_MS: 30 * 60 * 1000, // 30 minutes
  STORY_META_MS: 7 * 60 * 1000, // 7 minutes
  HOMEPAGE_MS: 5 * 60 * 1000, // 5 minutes
  CREATOR_META_MS: 10 * 60 * 1000, // 10 minutes
  EPISODE_META_MS: 5 * 60 * 1000, // 5 minutes
  ECONOMY_CONFIG_MS: 10 * 60 * 1000, // 10 minutes
  SEARCH_MS: 90 * 1000, // 90 seconds
} as const;

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
  createdAt: number;
}

export interface CacheStats {
  size: number;
  maxEntries: number;
  inFlight: number;
  hits: number;
  misses: number;
  coalesced: number;
}

export class AppCache {
  private readonly entries = new Map<string, CacheEntry<unknown>>();
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private readonly maxEntries: number;
  private hits = 0;
  private misses = 0;
  private coalesced = 0;

  constructor(maxEntries = 200) {
    this.maxEntries = Math.max(10, Math.floor(maxEntries));
  }

  get<T>(key: string, nowMs = Date.now()): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) {
      this.misses += 1;
      return undefined;
    }
    if (entry.expiresAt <= nowMs) {
      this.entries.delete(key);
      this.misses += 1;
      return undefined;
    }
    // Refresh insertion order for lightweight LRU behavior
    this.entries.delete(key);
    this.entries.set(key, entry);
    this.hits += 1;
    return entry.value as T;
  }

  set<T>(key: string, value: T, ttlMs: number, nowMs = Date.now()): void {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      this.entries.delete(key);
      return;
    }
    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= this.maxEntries) {
      this.pruneExpired(nowMs);
      while (this.entries.size >= this.maxEntries) {
        const oldestKey = this.entries.keys().next().value;
        if (oldestKey === undefined) break;
        this.entries.delete(oldestKey);
      }
    }
    this.entries.set(key, {
      value,
      createdAt: nowMs,
      expiresAt: nowMs + ttlMs,
    });
  }

  /**
   * Fetches from cache or deduplicates concurrent callers via a single in-flight promise.
   * Guards cache writes so an invalidated or superseded (forceRefresh) request never
   * writes stale data back into the cache.
   */
  async getOrLoad<T>(
    key: string,
    ttlMs: number,
    loader: () => Promise<T>,
    options?: {
      forceRefresh?: boolean;
      shouldCache?: (value: T) => boolean;
      onCommit?: (value: T) => void;
    }
  ): Promise<T> {
    if (!options?.forceRefresh) {
      const cached = this.get<T>(key);
      if (cached !== undefined) {
        return cached;
      }
    }

    const existingPromise = this.inFlight.get(key);
    if (existingPromise && !options?.forceRefresh) {
      this.coalesced += 1;
      return existingPromise as Promise<T>;
    }

    let rawPromise: Promise<T>;
    try {
      rawPromise = loader();
    } catch (err) {
      return Promise.reject(err);
    }

    const promise = rawPromise
      .then((result) => {
        const allowCache = options?.shouldCache ? options.shouldCache(result) : true;
        if (allowCache && this.inFlight.get(key) === promise) {
          this.set(key, result, ttlMs);
          options?.onCommit?.(result);
        }
        return result;
      })
      .finally(() => {
        if (this.inFlight.get(key) === promise) {
          this.inFlight.delete(key);
        }
      });

    this.inFlight.set(key, promise);
    return promise;
  }

  /**
   * Registers an external in-flight promise under a key (e.g. a per-episode promise
   * derived from a batch fetch) and cleans it up on resolve or reject without
   * creating unhandled rejections or clobbering a newer replacement promise.
   */
  registerInFlight<T>(key: string, promise: Promise<T>): Promise<T> {
    this.inFlight.set(key, promise);
    const cleanup = () => {
      if (this.inFlight.get(key) === promise) {
        this.inFlight.delete(key);
      }
    };
    promise.then(cleanup, cleanup);
    return promise;
  }

  /**
   * Returns an active in-flight promise for the given key without starting a new load.
   */
  getInFlight<T>(key: string): Promise<T> | undefined {
    return this.inFlight.get(key) as Promise<T> | undefined;
  }

  /**
   * Removes cached entries matching a predicate (leaves unrelated keys untouched).
   */
  deleteWhere(predicate: (key: string, value: unknown) => boolean): number {
    let removed = 0;
    for (const [key, entry] of Array.from(this.entries.entries())) {
      if (predicate(key, entry.value)) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  invalidate(key: string): void {
    this.entries.delete(key);
    this.inFlight.delete(key);
  }

  invalidatePrefix(prefix: string): number {
    let removed = 0;
    for (const key of Array.from(this.entries.keys())) {
      if (key.startsWith(prefix)) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    for (const key of Array.from(this.inFlight.keys())) {
      if (key.startsWith(prefix)) {
        this.inFlight.delete(key);
      }
    }
    return removed;
  }

  pruneExpired(nowMs = Date.now()): number {
    let removed = 0;
    for (const [key, entry] of Array.from(this.entries.entries())) {
      if (entry.expiresAt <= nowMs) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  clear(): void {
    this.entries.clear();
    this.inFlight.clear();
  }

  getStats(): CacheStats {
    return {
      size: this.entries.size,
      maxEntries: this.maxEntries,
      inFlight: this.inFlight.size,
      hits: this.hits,
      misses: this.misses,
      coalesced: this.coalesced,
    };
  }
}

export const publicAppCache = new AppCache(240);

let activePrivateUid: string | null = null;
const privateUserCaches = new Map<string, AppCache>();

function getOrCreatePrivateCache(uid: string): AppCache {
  const existing = privateUserCaches.get(uid);
  if (existing) return existing;
  const created = new AppCache(120);
  privateUserCaches.set(uid, created);
  return created;
}

export function setActivePrivateCacheUser(uid: string | null | undefined): void {
  const normalized = uid?.trim() || null;
  if (activePrivateUid && activePrivateUid !== normalized) {
    clearPrivateCacheForUser(activePrivateUid);
  }
  activePrivateUid = normalized;
}

export function getPrivateCache(uid: string): AppCache {
  return getOrCreatePrivateCache(uid);
}

export function clearPrivateCacheForUser(uid: string): void {
  const cache = privateUserCaches.get(uid);
  if (cache) {
    cache.clear();
    privateUserCaches.delete(uid);
  }
  if (activePrivateUid === uid) {
    activePrivateUid = null;
  }
}

export function clearAllPrivateCaches(): void {
  for (const cache of privateUserCaches.values()) {
    cache.clear();
  }
  privateUserCaches.clear();
  activePrivateUid = null;
}

export function invalidateCatalogCaches(storyId?: string): void {
  publicAppCache.invalidatePrefix('catalog:homepage');
  publicAppCache.invalidatePrefix('catalog:genre_counts');
  publicAppCache.invalidatePrefix('catalog:search:');
  publicAppCache.invalidatePrefix('catalog:stories:');
  if (storyId) {
    publicAppCache.invalidate(`catalog:story:${storyId}`);
    publicAppCache.invalidatePrefix(`catalog:episodes:${storyId}:`);
    publicAppCache.invalidatePrefix(`catalog:episode:${storyId}:num:`);
    publicAppCache.invalidatePrefix(`catalog:episode:${storyId}:next:`);
    publicAppCache.invalidatePrefix(`catalog:episode:${storyId}:previous:`);
    publicAppCache.deleteWhere((key, value) => {
      if (!key.startsWith('catalog:episode:') || key.includes(':num:') || key.includes(':next:') || key.includes(':previous:')) {
        return false;
      }
      return Boolean(
        value &&
          typeof value === 'object' &&
          'storyId' in value &&
          (value as { storyId?: unknown }).storyId === storyId
      );
    });
  } else {
    publicAppCache.invalidatePrefix('catalog:story:');
    publicAppCache.invalidatePrefix('catalog:episodes:');
    publicAppCache.invalidatePrefix('catalog:episode:');
    publicAppCache.invalidatePrefix('catalog:categories');
    publicAppCache.invalidatePrefix('catalog:creators');
  }
}
