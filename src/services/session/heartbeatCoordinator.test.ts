import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ACTIVE_SESSION_STALE_MS,
  isDeviceWarningImmuneRole,
  PROFILE_LAST_SEEN_MIN_WRITE_MS,
  SESSION_HEARTBEAT_INTERVAL_MS,
  shouldWriteProfileLastSeen,
} from '../../../api/_lib/sessionPresenceCore.ts';
import {
  evaluateHeartbeatLeadership,
  HEARTBEAT_LEASE_TTL_MS,
} from './heartbeatCoordinator.ts';

test('Multi-tab heartbeat leadership allows only one active leader per lease window', () => {
  const t0 = 1_000_000;
  const first = evaluateHeartbeatLeadership({
    existingLease: null,
    tabId: 'tab-a',
    nowMs: t0,
  });
  assert.equal(first.isLeader, true);

  // Second tab while lease is active defers
  const second = evaluateHeartbeatLeadership({
    existingLease: first.nextLease,
    tabId: 'tab-b',
    nowMs: t0 + 10_000,
  });
  assert.equal(second.isLeader, false);

  // Original leader renews its own lease
  const renew = evaluateHeartbeatLeadership({
    existingLease: first.nextLease,
    tabId: 'tab-a',
    nowMs: t0 + 45_000,
  });
  assert.equal(renew.isLeader, true);

  // After lease expires, second tab takes over cleanly
  const takeover = evaluateHeartbeatLeadership({
    existingLease: renew.nextLease,
    tabId: 'tab-b',
    nowMs: renew.nextLease.expiresAt + 1,
  });
  assert.equal(takeover.isLeader, true);
  assert.equal(takeover.nextLease.tabId, 'tab-b');
  assert.equal(takeover.nextLease.expiresAt, renew.nextLease.expiresAt + 1 + HEARTBEAT_LEASE_TTL_MS);
});

test('Session intervals stay coordinated and Chief/Co-Chief immunity stays preserved', () => {
  assert.equal(SESSION_HEARTBEAT_INTERVAL_MS, 45_000);
  assert.equal(ACTIVE_SESSION_STALE_MS, 135_000);
  assert.ok(ACTIVE_SESSION_STALE_MS >= SESSION_HEARTBEAT_INTERVAL_MS * 3);

  assert.equal(isDeviceWarningImmuneRole('chief'), true);
  assert.equal(isDeviceWarningImmuneRole('co_chief'), true);
  assert.equal(isDeviceWarningImmuneRole('incharge'), false);
  assert.equal(isDeviceWarningImmuneRole('kalakaar'), false);
  assert.equal(isDeviceWarningImmuneRole('chaska'), false);
});

test('shouldWriteProfileLastSeen throttles routine writes within 60s unless presence changed', () => {
  const t0 = 5_000_000;
  assert.equal(shouldWriteProfileLastSeen({ previousLastSeenMs: null, nowMs: t0 }), true);
  assert.equal(
    shouldWriteProfileLastSeen({ previousLastSeenMs: t0, nowMs: t0 + 30_000, presenceChanged: false }),
    false
  );
  assert.equal(
    shouldWriteProfileLastSeen({ previousLastSeenMs: t0, nowMs: t0 + 10_000, presenceChanged: true }),
    true
  );
  assert.equal(
    shouldWriteProfileLastSeen({
      previousLastSeenMs: t0,
      nowMs: t0 + PROFILE_LAST_SEEN_MIN_WRITE_MS,
      presenceChanged: false,
    }),
    true
  );
});
