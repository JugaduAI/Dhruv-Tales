import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ACTIVE_SESSION_STALE_MS,
  MAX_MULTI_DEVICE_WARNINGS,
  SESSION_LOCK_TTL_MS,
  checkSingleDeviceConflict,
  computeUserPresence,
  doesLogoutOwnSession,
  evaluateMultiDeviceStrike,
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

test('still blocks second device login even when first device tab is hidden or idle (presence=inactive)', () => {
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

  // Live admin presence accurately shows inactive...
  assert.equal(isSessionCurrentlyActive(existingSession, now), false);

  // ...while the unrevoked single-device lock STILL blocks a second device!
  const result = checkSingleDeviceConflict({
    existingSession,
    incomingDeviceId: 'dev_beta_222',
    incomingSessionId: 'sess-device-2',
    nowMs: now,
  });

  assert.equal(result.blocked, true);
  assert.equal(result.activeDeviceLabel, 'Safari on iOS');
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

test('allows second device login once abandoned session exceeds 24h lock TTL', () => {
  const now = 1_750_000_000_000;
  const expiredTime = now - SESSION_LOCK_TTL_MS - 60_000;
  const existingSession = {
    session_id: 'sess-device-1',
    device_info: {
      label: 'Firefox on Linux',
      deviceId: 'dev_alpha_111',
      presence: 'inactive',
      lastInteractionAt: expiredTime,
    },
    updated_at: new Date(expiredTime).toISOString(),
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

test('evaluateMultiDeviceStrike warns on strikes 1 & 2 and auto-bans on strike 3', () => {
  const s1 = evaluateMultiDeviceStrike({
    currentWarningCount: 0,
    activeDeviceLabel: 'Chrome on Windows',
    incomingDeviceLabel: 'Safari on iOS',
  });
  assert.equal(s1.action, 'warn');
  assert.equal(s1.warningCount, 1);
  assert.equal(s1.maxWarnings, MAX_MULTI_DEVICE_WARNINGS);
  assert.equal(s1.eventType, 'violation_warning');
  assert.equal(s1.banReason, null);
  assert.match(s1.message, /Warning 1 of 3/);

  const s2 = evaluateMultiDeviceStrike({
    currentWarningCount: 1,
    activeDeviceLabel: 'Chrome on Windows',
    incomingDeviceLabel: 'Safari on iOS',
  });
  assert.equal(s2.action, 'warn');
  assert.equal(s2.warningCount, 2);
  assert.equal(s2.eventType, 'violation_warning');
  assert.match(s2.message, /Warning 2 of 3/);

  const s3 = evaluateMultiDeviceStrike({
    currentWarningCount: 2,
    activeDeviceLabel: 'Chrome on Windows',
    incomingDeviceLabel: 'Safari on iOS',
  });
  assert.equal(s3.action, 'ban');
  assert.equal(s3.warningCount, 3);
  assert.equal(s3.eventType, 'violation_ban');
  assert.ok(s3.banReason && s3.banReason.includes('3 of 3'));
});

test('doesLogoutOwnSession only allows the owning device/session to release the lock', () => {
  const existingSession = {
    session_id: 'sess-device-1',
    device_info: { deviceId: 'dev_alpha_111', label: 'Chrome on Windows' },
  };

  assert.equal(
    doesLogoutOwnSession({
      existingSession,
      requestedSessionId: 'sess-device-1',
      requestedDeviceId: 'dev_other',
    }),
    true
  );
  assert.equal(
    doesLogoutOwnSession({
      existingSession,
      requestedSessionId: 'sess-other',
      requestedDeviceId: 'dev_alpha_111',
    }),
    true
  );
  assert.equal(
    doesLogoutOwnSession({
      existingSession,
      requestedSessionId: 'sess-device-2',
      requestedDeviceId: 'dev_beta_222',
    }),
    false
  );
  assert.equal(
    doesLogoutOwnSession({
      existingSession,
      requestedSessionId: '',
      requestedDeviceId: '',
    }),
    false
  );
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
