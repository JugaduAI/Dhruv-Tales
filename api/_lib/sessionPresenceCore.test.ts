import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ACTIVE_SESSION_STALE_MS,
  checkSingleDeviceConflict,
  computeUserPresence,
  formatRelativeLastSeen,
  isSessionCurrentlyActive,
} from './sessionPresenceCore.js';

test('blocks second device login while first device is actively interacting', () => {
  const now = 1_750_000_000_000;
  const existingSession = {
    session_id: 'sess-device-1',
    device_info: {
      label: 'Chrome on Windows',
      deviceId: 'dev_alpha_111',
      presence: 'active',
      lastInteractionAt: now - 15_000,
    },
    updated_at: new Date(now - 15_000).toISOString(),
  };

  const result = checkSingleDeviceConflict({
    existingSession,
    incomingDeviceId: 'dev_beta_222',
    incomingSessionId: 'sess-device-2',
    nowMs: now,
  });

  assert.equal(result.blocked, true);
  assert.equal(result.activeDeviceLabel, 'Chrome on Windows');
});

test('never self-blocks reloads or re-login on the same deviceId', () => {
  const now = 1_750_000_000_000;
  const existingSession = {
    session_id: 'sess-old',
    device_info: {
      label: 'Chrome on Windows',
      deviceId: 'dev_alpha_111',
      presence: 'active',
      lastInteractionAt: now - 5_000,
    },
    updated_at: new Date(now - 5_000).toISOString(),
  };

  const result = checkSingleDeviceConflict({
    existingSession,
    incomingDeviceId: 'dev_alpha_111',
    incomingSessionId: 'sess-new',
    nowMs: now,
  });

  assert.equal(result.blocked, false);
});

test('allows second device login once first device is explicitly marked inactive', () => {
  const now = 1_750_000_000_000;
  const existingSession = {
    session_id: 'sess-device-1',
    device_info: {
      label: 'Safari on iOS',
      deviceId: 'dev_alpha_111',
      presence: 'inactive',
      lastInteractionAt: now - 10_000,
    },
    updated_at: new Date(now - 10_000).toISOString(),
  };

  assert.equal(isSessionCurrentlyActive(existingSession, now), false);

  const result = checkSingleDeviceConflict({
    existingSession,
    incomingDeviceId: 'dev_beta_222',
    incomingSessionId: 'sess-device-2',
    nowMs: now,
  });

  assert.equal(result.blocked, false);
});

test('allows second device login once first device heartbeat expires past staleness threshold', () => {
  const now = 1_750_000_000_000;
  const staleTime = now - ACTIVE_SESSION_STALE_MS - 5_000;
  const existingSession = {
    session_id: 'sess-device-1',
    device_info: {
      label: 'Firefox on Linux',
      deviceId: 'dev_alpha_111',
      presence: 'active',
      lastInteractionAt: staleTime,
    },
    updated_at: new Date(staleTime).toISOString(),
  };

  assert.equal(isSessionCurrentlyActive(existingSession, now), false);
  const result = checkSingleDeviceConflict({
    existingSession,
    incomingDeviceId: 'dev_beta_222',
    incomingSessionId: 'sess-device-2',
    nowMs: now,
  });
  assert.equal(result.blocked, false);
});

test('allows login when existing session was revoked by logout or admin force logout', () => {
  const now = 1_750_000_000_000;
  const existingSession = {
    session_id: 'revoked_123456',
    device_info: {
      label: 'Chrome on macOS',
      deviceId: 'dev_alpha_111',
      presence: 'active',
      lastInteractionAt: now - 1_000,
    },
    updated_at: new Date(now - 1_000).toISOString(),
  };

  const result = checkSingleDeviceConflict({
    existingSession,
    incomingDeviceId: 'dev_beta_222',
    incomingSessionId: 'sess-device-2',
    nowMs: now,
  });
  assert.equal(result.blocked, false);
});

test('computeUserPresence reports active for recent interacting session and inactive when idle/stale', () => {
  const now = 1_750_000_000_000;

  const activeUser = computeUserPresence(
    {
      activeDevice: {
        sessionId: 's1',
        deviceId: 'd1',
        presence: 'active',
        lastInteractionAt: now - 20_000,
        lastSeen: now - 20_000,
        deviceInfo: { label: 'Chrome on Android', presence: 'active' },
      },
      lastSeen: now - 20_000,
    },
    now
  );
  assert.equal(activeUser.status, 'active');
  assert.equal(activeUser.deviceLabel, 'Chrome on Android');

  const idleUser = computeUserPresence(
    {
      activeDevice: {
        sessionId: 's1',
        deviceId: 'd1',
        presence: 'inactive',
        lastInteractionAt: now - 70_000,
        lastSeen: now - 10_000,
        deviceInfo: { label: 'Chrome on Android', presence: 'inactive' },
      },
      lastSeen: now - 70_000,
    },
    now
  );
  assert.equal(idleUser.status, 'inactive');

  const staleUser = computeUserPresence(
    {
      activeDevice: {
        sessionId: 's1',
        deviceId: 'd1',
        presence: 'active',
        lastInteractionAt: now - ACTIVE_SESSION_STALE_MS - 10_000,
        lastSeen: now - ACTIVE_SESSION_STALE_MS - 10_000,
        deviceInfo: { label: 'Safari on macOS', presence: 'active' },
      },
    },
    now
  );
  assert.equal(staleUser.status, 'inactive');
});

test('formatRelativeLastSeen formats English and Hindi relative durations', () => {
  const now = 1_750_000_000_000;
  assert.equal(formatRelativeLastSeen(now - 10_000, now, 'en'), 'Just now');
  assert.equal(formatRelativeLastSeen(now - 180_000, now, 'en'), '3m ago');
  assert.equal(formatRelativeLastSeen(now - 7_200_000, now, 'en'), '2h ago');
  assert.equal(formatRelativeLastSeen(null, now, 'en'), 'Never');
  assert.equal(formatRelativeLastSeen(now - 10_000, now, 'hi'), 'अभी');
});
