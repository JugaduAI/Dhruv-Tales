/**
 * Cross-tab heartbeat leader coordination using localStorage lease + BroadcastChannel.
 *
 * Ensures that if a user has multiple Dhruv Tales tabs open simultaneously,
 * only ONE tab sends periodic `/api/session/heartbeat` requests while sharing
 * session-validity / replacement events immediately across tabs.
 */

export const HEARTBEAT_LEASE_KEY_PREFIX = 'dhruv_tales_hb_leader_v1_';
export const HEARTBEAT_LEASE_TTL_MS = 65_000;
export const HEARTBEAT_BROADCAST_CHANNEL = 'dhruv_tales_heartbeat_sync_v1';

export interface HeartbeatLeaseRecord {
  tabId: string;
  expiresAt: number;
  updatedAt: number;
}

/**
 * Pure lease-election helper so multi-tab leadership logic is deterministic and unit-testable.
 */
export function evaluateHeartbeatLeadership(params: {
  existingLease: HeartbeatLeaseRecord | null;
  tabId: string;
  nowMs: number;
  leaseTtlMs?: number;
  forceClaim?: boolean;
}): { isLeader: boolean; nextLease: HeartbeatLeaseRecord } {
  const leaseTtlMs = params.leaseTtlMs ?? HEARTBEAT_LEASE_TTL_MS;
  const { existingLease, tabId, nowMs, forceClaim = false } = params;

  const isExpired = !existingLease || existingLease.expiresAt <= nowMs;
  const isSelf = existingLease?.tabId === tabId;

  if (forceClaim || isExpired || isSelf) {
    return {
      isLeader: true,
      nextLease: {
        tabId,
        updatedAt: nowMs,
        expiresAt: nowMs + leaseTtlMs,
      },
    };
  }

  return {
    isLeader: false,
    nextLease: existingLease,
  };
}

function getLeaseKey(uid: string): string {
  return `${HEARTBEAT_LEASE_KEY_PREFIX}${uid}`;
}

export function createTabId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `tab_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 9)}`;
}

export function tryAcquireHeartbeatLease(
  uid: string,
  tabId: string,
  options?: { forceClaim?: boolean; nowMs?: number }
): boolean {
  if (typeof window === 'undefined' || !uid || !tabId) return true;
  const nowMs = options?.nowMs ?? Date.now();
  const key = getLeaseKey(uid);
  let existingLease: HeartbeatLeaseRecord | null = null;
  try {
    const raw = window.localStorage.getItem(key);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<HeartbeatLeaseRecord>;
      if (
        typeof parsed.tabId === 'string' &&
        typeof parsed.expiresAt === 'number' &&
        typeof parsed.updatedAt === 'number'
      ) {
        existingLease = parsed as HeartbeatLeaseRecord;
      }
    }
  } catch {
    existingLease = null;
  }

  const decision = evaluateHeartbeatLeadership({
    existingLease,
    tabId,
    nowMs,
    forceClaim: options?.forceClaim,
  });

  if (decision.isLeader) {
    try {
      window.localStorage.setItem(key, JSON.stringify(decision.nextLease));
    } catch {
      // Ignore storage quota errors
    }
  }

  return decision.isLeader;
}

export function releaseHeartbeatLease(uid: string, tabId: string): void {
  if (typeof window === 'undefined' || !uid || !tabId) return;
  const key = getLeaseKey(uid);
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Partial<HeartbeatLeaseRecord>;
    if (parsed.tabId === tabId) {
      window.localStorage.removeItem(key);
    }
  } catch {
    // Ignore storage errors
  }
}

export function broadcastHeartbeatEvent(payload: {
  type: 'session_replaced' | 'presence_updated';
  uid: string;
  presence?: 'active' | 'inactive';
  at?: number;
}): void {
  if (typeof window === 'undefined' || typeof BroadcastChannel === 'undefined') return;
  try {
    const bc = new BroadcastChannel(HEARTBEAT_BROADCAST_CHANNEL);
    bc.postMessage({ ...payload, at: payload.at ?? Date.now() });
    bc.close();
  } catch {
    // Ignore closed or restricted channel errors
  }
}
