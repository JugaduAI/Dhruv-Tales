import test from 'node:test';
import assert from 'node:assert/strict';
import {
  hasNewerBuildVersion,
  parseVersionManifest,
  shouldCheckForUpdateNow,
} from './appUpdatePure';

test('parseVersionManifest validates /version.json payloads safely', () => {
  assert.deepEqual(parseVersionManifest({ buildId: 'build-abc123', builtAt: 1700000000 }), {
    buildId: 'build-abc123',
    builtAt: 1700000000,
  });
  assert.equal(parseVersionManifest({ buildId: '   ' }), null);
  assert.equal(parseVersionManifest(null), null);
  assert.equal(parseVersionManifest('invalid'), null);
});

test('hasNewerBuildVersion detects redeployed builds and ignores dev sentinel', () => {
  assert.equal(hasNewerBuildVersion('build-v1', 'build-v2'), true);
  assert.equal(hasNewerBuildVersion('build-v1', 'build-v1'), false);
  assert.equal(hasNewerBuildVersion('dev', 'build-v2'), false);
  assert.equal(hasNewerBuildVersion('build-v1', 'dev'), false);
  assert.equal(hasNewerBuildVersion('build-v1', ''), false);
});

test('shouldCheckForUpdateNow enforces minimum polling cooldown', () => {
  assert.equal(shouldCheckForUpdateNow(0, 1000), true);
  assert.equal(shouldCheckForUpdateNow(10_000, 20_000, 15_000), false);
  assert.equal(shouldCheckForUpdateNow(10_000, 25_000, 15_000), true);
});
