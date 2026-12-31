import type { CoinTransaction, CoinWallet, EpisodeUnlockRecord } from '../../types/index.js';
import { matchingPurchase } from '../payments/confirmation.js';

export const WALLET_BROADCAST_CHANNEL = 'dhruv_tales_wallet_sync_v1';
export const WALLET_INVALIDATION_STORAGE_KEY = 'dhruv_tales_wallet_invalidation_v1';
export const PENDING_PAYMENT_REFS_STORAGE_KEY = 'dhruv_tales_pending_payment_refs_v1';

export const WALLET_LIFECYCLE_STALE_MS = 15_000;
export const WALLET_PAGE_OPEN_STALE_MS = 5_000;
export const PENDING_PAYMENT_REF_TTL_MS = 30 * 60 * 1000;
export const PAYMENT_RECONCILE_DELAYS_MS = [0, 3_000, 7_000, 15_000] as const;

export type WalletRefreshReason =
  | 'init'
  | 'manual'
  | 'wallet_open'
  | 'focus'
  | 'visibility'
  | 'pageshow'
  | 'online'
  | 'cross_tab'
  | 'post_checkout'
  | 'post_unlock'
  | 'post_adjust'
  | 'reconcile_payment';

export interface WalletInvalidationMessage {
  type: 'wallet_changed';
  uid: string;
  reason: WalletRefreshReason;
  at: number;
  tabId?: string;
}

/**
 * Minimal non-sensitive pending payment reference stored to survive tab reloads
 * so the frontend can reconcile webhook-only credits without keeping signatures,
 * API secrets, card data, or raw provider payloads in browser storage.
 */
export interface PendingPaymentRef {
  uid: string;
  packageId: string;
  orderId?: string;
  paymentId?: string;
  expectedStars: number;
  createdAt: number;
  expiresAt: number;
}

export interface WalletSnapshotPayload {
  wallet: CoinWallet;
  transactions?: CoinTransaction[];
  unlocks?: EpisodeUnlockRecord[];
  walletOk?: boolean;
  transactionsOk?: boolean;
  unlocksOk?: boolean;
}

export interface WalletFetchToken {
  uid: string;
  epoch: number;
  revision: number;
  reason: WalletRefreshReason;
}

export interface WalletSyncMetrics {
  fetchStarts: number;
  fetchAccepted: number;
  fetchRejectedStale: number;
  fetchDeduplicated: number;
  fetchThrottled: number;
  fetchErrors: number;
  mutationsApplied: number;
}

interface ScopeState {
  epoch: number;
  revision: number;
  lastSuccessAt: number;
  inFlight: Promise<unknown> | null;
  confirmedWallet: CoinWallet | null;
}

/**
 * Coordinates authoritative wallet reads and mutations within a single browser runtime.
 *
 * Ordering uses a monotonic per-account revision counter (NOT "keep highest balance") so:
 * - A stale 150-Star read resolving after a newer 200-Star credit is rejected.
 * - A legitimate 200 -> 185 purchase deduction is ALWAYS accepted.
 * - A stale 200-Star read resolving after a legitimate 185-Star purchase is rejected.
 * - Logout/account switching bumps `epoch` so prior-account responses never bleed over.
 * - Transient failures preserve the last confirmed balance instead of zeroing to 0.
 */
export class WalletSyncCoordinator {
  private readonly scopes = new Map<string, ScopeState>();
  private readonly now: () => number;
  private metrics: WalletSyncMetrics = {
    fetchStarts: 0,
    fetchAccepted: 0,
    fetchRejectedStale: 0,
    fetchDeduplicated: 0,
    fetchThrottled: 0,
    fetchErrors: 0,
    mutationsApplied: 0,
  };

  constructor(options?: { now?: () => number }) {
    this.now = options?.now ?? (() => Date.now());
  }

  private getOrCreateScope(uid: string): ScopeState {
    let state = this.scopes.get(uid);
    if (!state) {
      state = {
        epoch: 0,
        revision: 0,
        lastSuccessAt: 0,
        inFlight: null,
        confirmedWallet: null,
      };
      this.scopes.set(uid, state);
    }
    return state;
  }

  getConfirmedWallet(uid: string): CoinWallet | null {
    return this.scopes.get(uid)?.confirmedWallet ?? null;
  }

  getLastSuccessAt(uid: string): number {
    return this.scopes.get(uid)?.lastSuccessAt ?? 0;
  }

  getMetrics(): WalletSyncMetrics {
    return { ...this.metrics };
  }

  /**
   * Invalidates in-flight fetches for one user (or all users on sign-out) so late
   * responses from a previous session cannot mutate the new active account's state.
   */
  invalidateScope(uid?: string): void {
    if (uid) {
      const state = this.getOrCreateScope(uid);
      state.epoch += 1;
      state.revision += 1;
      state.inFlight = null;
      state.lastSuccessAt = 0;
      state.confirmedWallet = null;
      return;
    }
    for (const state of this.scopes.values()) {
      state.epoch += 1;
      state.revision += 1;
      state.inFlight = null;
      state.lastSuccessAt = 0;
      state.confirmedWallet = null;
    }
  }

  /**
   * Records a server-confirmed wallet state (e.g., checkout credit, unlock spend,
   * rewarded ad bonus, or admin wallet adjustment). Bumps `revision` immediately so
   * any older in-flight wallet read cannot overwrite this state.
   */
  applyConfirmedMutation(uid: string, nextWallet: CoinWallet): boolean {
    if (!uid || nextWallet.uid !== uid) return false;
    if (!Number.isFinite(nextWallet.balance) || nextWallet.balance < 0) return false;
    const state = this.getOrCreateScope(uid);
    state.revision += 1;
    state.confirmedWallet = nextWallet;
    state.lastSuccessAt = this.now();
    this.metrics.mutationsApplied += 1;
    return true;
  }

  isFresh(uid: string, staleAfterMs: number): boolean {
    if (staleAfterMs <= 0) return false;
    const state = this.scopes.get(uid);
    if (!state || state.lastSuccessAt <= 0) return false;
    return this.now() - state.lastSuccessAt < staleAfterMs;
  }

  /**
   * Runs a single-flight, freshness-aware wallet fetch.
   * - If `force` is false and the last confirmed read is younger than `staleAfterMs`, skips network I/O.
   * - If an identical fetch for `uid` is already in flight, reuses its Promise (single-flight).
   * - Rejects applying stale responses if a newer mutation or account switch occurred mid-flight.
   * - On transient error (`walletOk === false` or thrown exception), preserves the previous confirmed balance.
   */
  runFetch<T extends WalletSnapshotPayload>(
    uid: string,
    reason: WalletRefreshReason,
    fetcher: () => Promise<T>,
    options?: {
      staleAfterMs?: number;
      force?: boolean;
      onAccept?: (payload: T, token: WalletFetchToken) => void;
      onError?: (err: unknown, uid: string) => void;
    }
  ): Promise<{ accepted: boolean; skipped?: boolean; deduped?: boolean; failed?: boolean; data?: T }> {
    if (!uid || uid === 'guest') {
      return Promise.resolve({ accepted: false, skipped: true });
    }

    const state = this.getOrCreateScope(uid);
    const force = Boolean(options?.force);
    const staleAfterMs = options?.staleAfterMs ?? 0;

    if (state.inFlight) {
      this.metrics.fetchDeduplicated += 1;
      return (state.inFlight as Promise<{
        accepted: boolean;
        skipped?: boolean;
        deduped?: boolean;
        failed?: boolean;
        data?: T;
      }>).then((res) => ({ ...res, deduped: true }));
    }

    if (!force && this.isFresh(uid, staleAfterMs)) {
      this.metrics.fetchThrottled += 1;
      return Promise.resolve({ accepted: false, skipped: true });
    }

    const token: WalletFetchToken = {
      uid,
      epoch: state.epoch,
      revision: state.revision,
      reason,
    };
    this.metrics.fetchStarts += 1;

    let promise!: Promise<{
      accepted: boolean;
      skipped?: boolean;
      deduped?: boolean;
      failed?: boolean;
      data?: T;
    }>;
    promise = (async () => {
      try {
        const data = await fetcher();
        const latest = this.scopes.get(uid);
        if (!latest || latest.epoch !== token.epoch || latest.revision !== token.revision) {
          this.metrics.fetchRejectedStale += 1;
          return { accepted: false, data };
        }
        if (data.walletOk === false) {
          this.metrics.fetchErrors += 1;
          options?.onError?.(new Error('Wallet read temporarily unavailable'), uid);
          return { accepted: false, failed: true, data };
        }
        if (data.wallet?.uid !== uid) {
          this.metrics.fetchRejectedStale += 1;
          return { accepted: false, data };
        }
        latest.revision += 1;
        latest.confirmedWallet = data.wallet;
        latest.lastSuccessAt = this.now();
        this.metrics.fetchAccepted += 1;
        options?.onAccept?.(data, token);
        return { accepted: true, data };
      } catch (err) {
        const latest = this.scopes.get(uid);
        if (latest && latest.epoch === token.epoch) {
          this.metrics.fetchErrors += 1;
          options?.onError?.(err, uid);
        }
        return { accepted: false, failed: true };
      } finally {
        const latest = this.scopes.get(uid);
        if (latest && latest.inFlight === promise) {
          latest.inFlight = null;
        }
      }
    })();

    state.inFlight = promise;
    return promise;
  }
}

export interface KeyValueStorageLike {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem: (key: string) => void;
}

function getDefaultStorage(): KeyValueStorageLike | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
    if (typeof localStorage !== 'undefined') {
      return localStorage;
    }
  } catch {
    // Restricted iframe / SSR
  }
  return null;
}

function isValidSafeRefId(val: unknown): val is string {
  return typeof val === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(val);
}

/**
 * Loads non-expired, non-sensitive pending payment references for `uid`.
 * Automatically strips malformed or expired entries and ignores other accounts.
 */
export function loadPendingPaymentRefs(
  uid: string,
  options?: { storage?: KeyValueStorageLike | null; now?: number }
): PendingPaymentRef[] {
  if (!uid || uid === 'guest') return [];
  const storage = options?.storage === undefined ? getDefaultStorage() : options.storage;
  if (!storage) return [];
  const now = options?.now ?? Date.now();
  try {
    const raw = storage.getItem(PENDING_PAYMENT_REFS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is PendingPaymentRef => {
        if (!item || typeof item !== 'object') return false;
        const r = item as Record<string, unknown>;
        return (
          r.uid === uid &&
          typeof r.packageId === 'string' &&
          r.packageId.trim().length > 0 &&
          typeof r.expectedStars === 'number' &&
          Number.isSafeInteger(r.expectedStars) &&
          r.expectedStars > 0 &&
          typeof r.createdAt === 'number' &&
          typeof r.expiresAt === 'number' &&
          r.expiresAt > now
        );
      })
      .map((item) => ({
        uid: item.uid,
        packageId: item.packageId.trim(),
        ...(isValidSafeRefId(item.orderId) ? { orderId: item.orderId } : {}),
        ...(isValidSafeRefId(item.paymentId) ? { paymentId: item.paymentId } : {}),
        expectedStars: item.expectedStars,
        createdAt: item.createdAt,
        expiresAt: item.expiresAt,
      }));
  } catch {
    return [];
  }
}

function readAllValidPaymentRefs(storage: KeyValueStorageLike, now: number): PendingPaymentRef[] {
  try {
    const raw = storage.getItem(PENDING_PAYMENT_REFS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is PendingPaymentRef => {
      if (!item || typeof item !== 'object') return false;
      const r = item as Record<string, unknown>;
      return (
        typeof r.uid === 'string' &&
        r.uid.length > 0 &&
        typeof r.packageId === 'string' &&
        r.packageId.trim().length > 0 &&
        typeof r.expectedStars === 'number' &&
        Number.isSafeInteger(r.expectedStars) &&
        r.expectedStars > 0 &&
        typeof r.createdAt === 'number' &&
        typeof r.expiresAt === 'number' &&
        r.expiresAt > now
      );
    });
  } catch {
    return [];
  }
}

/**
 * Persists a strictly sanitized pending payment reference (no signature, no secret,
 * no tokens, no card details). Scoped to `uid` and bounded to 10 entries / 30 min TTL.
 */
export function savePendingPaymentRef(
  ref: Omit<PendingPaymentRef, 'createdAt' | 'expiresAt'> & {
    createdAt?: number;
    expiresAt?: number;
  },
  options?: { storage?: KeyValueStorageLike | null; now?: number }
): void {
  if (!ref.uid || ref.uid === 'guest' || !ref.packageId.trim()) return;
  if (!Number.isSafeInteger(ref.expectedStars) || ref.expectedStars <= 0) return;
  const storage = options?.storage === undefined ? getDefaultStorage() : options.storage;
  if (!storage) return;
  const now = options?.now ?? Date.now();
  const sanitized: PendingPaymentRef = {
    uid: ref.uid,
    packageId: ref.packageId.trim(),
    ...(isValidSafeRefId(ref.orderId) ? { orderId: ref.orderId } : {}),
    ...(isValidSafeRefId(ref.paymentId) ? { paymentId: ref.paymentId } : {}),
    expectedStars: ref.expectedStars,
    createdAt: typeof ref.createdAt === 'number' ? ref.createdAt : now,
    expiresAt: typeof ref.expiresAt === 'number' ? ref.expiresAt : now + PENDING_PAYMENT_REF_TTL_MS,
  };
  try {
    const existing = readAllValidPaymentRefs(storage, now).filter(
      (item) =>
        !(
          item.uid === sanitized.uid &&
          item.packageId === sanitized.packageId &&
          ((sanitized.paymentId && item.paymentId === sanitized.paymentId) ||
            (sanitized.orderId && item.orderId === sanitized.orderId) ||
            (!sanitized.paymentId && !sanitized.orderId && !item.paymentId && !item.orderId))
        )
    );
    const next = [sanitized, ...existing].slice(0, 10);
    storage.setItem(PENDING_PAYMENT_REFS_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage errors
  }
}

export function removePendingPaymentRef(
  uid: string,
  match: { paymentId?: string; orderId?: string; packageId?: string },
  options?: { storage?: KeyValueStorageLike | null; now?: number }
): void {
  const storage = options?.storage === undefined ? getDefaultStorage() : options.storage;
  if (!storage) return;
  const now = options?.now ?? Date.now();
  try {
    const existing = readAllValidPaymentRefs(storage, now);
    const next = existing.filter((item) => {
      if (item.uid !== uid) return true;
      if (match.paymentId && item.paymentId === match.paymentId) return false;
      if (match.orderId && item.orderId === match.orderId) return false;
      if (!match.paymentId && !match.orderId && match.packageId && item.packageId === match.packageId) {
        return false;
      }
      return true;
    });
    if (next.length === 0) {
      storage.removeItem(PENDING_PAYMENT_REFS_STORAGE_KEY);
    } else {
      storage.setItem(PENDING_PAYMENT_REFS_STORAGE_KEY, JSON.stringify(next));
    }
  } catch {
    // Ignore storage errors
  }
}

export interface ReconcilePaymentResult {
  status: 'confirmed' | 'exhausted' | 'cancelled' | 'error';
  attempts: number;
  transaction?: CoinTransaction;
  wallet?: CoinWallet;
}

/**
 * Bounded reconciliation loop for a pending payment whose checkout callback was lost
 * or delayed while the webhook may credit Supabase asynchronously.
 *
 * Order-only recovery requires the buyer, amount and order on a purchase row. Payment callbacks require an EXACT ledger match (`rzp_<paymentId>`, buyer `uid`, `type === 'purchase'`,
 * `amount === expectedStars`). An unrelated wallet balance increase NEVER confirms a payment.
 * Stops immediately on confirmation, abort/logout/account-switch, or after max delays.
 */
export async function reconcilePendingPayment(params: {
  ref: PendingPaymentRef;
  fetchWallet: () => Promise<WalletSnapshotPayload & { ok?: boolean }>;
  isActive: () => boolean;
  delaysMs?: readonly number[];
  wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
  signal?: AbortSignal;
}): Promise<ReconcilePaymentResult> {
  const { ref, fetchWallet, isActive, signal } = params;
  if (ref.paymentId ? !isValidSafeRefId(ref.paymentId) :
      !isValidSafeRefId(ref.orderId) || !ref.orderId.startsWith('order_')) {
    return { status: 'exhausted', attempts: 0 };
  }
  const delays = params.delaysMs ?? PAYMENT_RECONCILE_DELAYS_MS;
  const waitFn = params.wait ?? waitForRead;
  let attempts = 0;
  let lastError = false;

  for (const delay of delays) {
    if (signal?.aborted || !isActive()) {
      return { status: 'cancelled', attempts };
    }
    if (delay > 0) {
      await waitFn(delay, signal);
      if (signal?.aborted || !isActive()) {
        return { status: 'cancelled', attempts };
      }
    }
    attempts += 1;
    try {
      const bundle = await fetchWallet();
      if (signal?.aborted || !isActive()) {
        return { status: 'cancelled', attempts };
      }
      if (bundle.walletOk !== false && bundle.wallet?.uid === ref.uid) {
        lastError = false;
        const txs = Array.isArray(bundle.transactions) ? bundle.transactions : [];
        const matched = txs.find(tx => matchesPending(tx,ref));
        if (matched) {
          return {
            status: 'confirmed',
            attempts,
            transaction: matched,
            wallet: bundle.wallet,
          };
        }
      } else {
        lastError = true;
      }
    } catch {
      lastError = true;
    }
  }

  return { status: lastError ? 'error' : 'exhausted', attempts };
}

/**
 * Publishes a safe cross-tab invalidation hint (never balances, transactions, or entitlements).
 */
export function broadcastWalletInvalidation(
  uid: string,
  reason: WalletRefreshReason,
  tabId?: string
): void {
  if (!uid || uid === 'guest') return;
  const message: WalletInvalidationMessage = {
    type: 'wallet_changed',
    uid,
    reason,
    at: Date.now(),
    ...(tabId ? { tabId } : {}),
  };
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      const ch = new BroadcastChannel(WALLET_BROADCAST_CHANNEL);
      ch.postMessage(message);
      ch.close();
    }
  } catch {
    // Ignore restricted BroadcastChannel environments
  }
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(WALLET_INVALIDATION_STORAGE_KEY, JSON.stringify(message));
    }
  } catch {
    // Ignore storage quota / iframe restrictions
  }
}

export function isValidWalletInvalidationMessage(
  raw: unknown,
  activeUid: string,
  ownTabId?: string
): raw is WalletInvalidationMessage {
  if (!raw || typeof raw !== 'object') return false;
  const msg = raw as Record<string, unknown>;
  if (msg.type !== 'wallet_changed') return false;
  if (typeof msg.uid !== 'string' || msg.uid !== activeUid) return false;
  if (ownTabId && typeof msg.tabId === 'string' && msg.tabId === ownTabId) return false;
  return true;
}

export function isUncertainUnlockOutcome(result: {
  unreachable?: boolean;
  status?: number;
  code?: string;
}): boolean {
  if (result.unreachable) return true;
  const status = result.status ?? 0;
  return status === 0 || status === 408 || status === 500 || status === 502 || status === 503 || status === 504;
}

/**
 * Prevents duplicate concurrent episode unlock submissions for the same `(uid, episodeId)`
 * inside the active browser runtime. Always releases cleanly after settle/error/invalidation.
 */
export class UnlockFlightGuard {
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private epoch = 0;

  private buildKey(uid: string, episodeId: string): string {
    return `${uid}|${episodeId.trim()}`;
  }

  getEpoch(): number {
    return this.epoch;
  }

  invalidate(): void {
    this.epoch += 1;
    this.inFlight.clear();
  }

  run<T>(uid: string, episodeId: string, fn: () => Promise<T>): Promise<T> {
    const key = this.buildKey(uid, episodeId);
    const existing = this.inFlight.get(key);
    if (existing) {
      return existing as Promise<T>;
    }
    const startEpoch = this.epoch;
    const promise = fn().finally(() => {
      if (this.epoch === startEpoch && this.inFlight.get(key) === promise) {
        this.inFlight.delete(key);
      }
    });
    this.inFlight.set(key, promise);
    return promise;
  }
}

const waitForRead = (ms: number, abortSignal?: AbortSignal) =>
      new Promise<void>((resolve) => {
        if (ms <= 0 || abortSignal?.aborted) {
          resolve();
          return;
        }
        const timer = setTimeout(() => {
          abortSignal?.removeEventListener('abort', onAbort);
          resolve();
        }, ms);
        const onAbort = () => {
          clearTimeout(timer);
          resolve();
        };
        abortSignal?.addEventListener('abort', onAbort, { once: true });
      });

function matchesPending(tx: CoinTransaction, ref: PendingPaymentRef) {
  if (ref.paymentId) return matchingPurchase(tx, ref.uid, ref.paymentId, ref.expectedStars);
  return isValidSafeRefId(ref.orderId) && ref.orderId.startsWith('order_') &&
    tx.orderId === ref.orderId && tx.uid === ref.uid && tx.type === 'purchase' &&
    tx.amount === ref.expectedStars && /^rzp_pay_[A-Za-z0-9]+$/.test(tx.id);
}

// One read per attempt for every unresolved order together. No payment writes.
export async function reconcileWalletOrders(options: {
  uid: string;
  signal: AbortSignal;
  pending: () => PendingPaymentRef[];
  read: () => Promise<WalletSnapshotPayload | undefined>;
  confirmed: (ref: PendingPaymentRef) => void;
  delays?: readonly number[];
}) {
  const {signal,uid} = options;
  for (const delay of options.delays ?? [0,3000,7000,15000,30000,60000]) {
    if (signal.aborted || !options.pending().length) return;
    if (delay) await waitForRead(delay,signal);
    if (signal.aborted || !options.pending().length) return;
    const snapshot = await options.read().catch(() => undefined);
    if (signal.aborted) return;
    if (!snapshot || snapshot.walletOk === false || snapshot.transactionsOk === false ||
        snapshot.wallet?.uid !== uid) continue;
    for (const ref of options.pending()) {
      if (ref.uid === uid && snapshot.transactions?.some(tx => matchesPending(tx,ref))) {
        options.confirmed(ref);
      }
    }
  }
}
