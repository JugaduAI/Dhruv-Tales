import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canAccessAdminPanel,
  canAccessCreatorStudio,
  canActorChangeUserRole,
  canActorModerateUser,
  getAllowedAdminTabsForTier,
  mapTierToDbRole,
  resolveUserRoleTier,
  ROLE_HIERARCHY,
} from './roleHierarchy';

test('4 unique roles have strictly decreasing privilege ranks from Sovereign down to Voyager', () => {
  assert.ok(ROLE_HIERARCHY.sovereign.rank > ROLE_HIERARCHY.sutradhar.rank);
  assert.ok(ROLE_HIERARCHY.sutradhar.rank > ROLE_HIERARCHY.sentinel.rank);
  assert.ok(ROLE_HIERARCHY.sentinel.rank > ROLE_HIERARCHY.voyager.rank);
});

test('mapTierToDbRole always outputs Postgres profiles_role_check-safe values (listener/admin)', () => {
  assert.equal(mapTierToDbRole('voyager'), 'listener');
  assert.equal(mapTierToDbRole('sentinel'), 'admin');
  assert.equal(mapTierToDbRole('sutradhar'), 'admin');
  assert.equal(mapTierToDbRole('sovereign'), 'admin');
});

test('resolveUserRoleTier respects Postgres listener demotion and elevated roleDirectory tiers', () => {
  const dir = {
    'u-sutradhar': 'sutradhar' as const,
    'u-sentinel': 'sentinel' as const,
    'u-demoted': 'sovereign' as const,
  };

  // Existing admin with no override defaults to Sovereign (Owner)
  assert.equal(resolveUserRoleTier({ uid: 'u-owner', role: 'admin' }, dir), 'sovereign');
  // Elevated tiers stored in roleDirectory resolve cleanly
  assert.equal(resolveUserRoleTier({ uid: 'u-sutradhar', role: 'admin' }, dir), 'sutradhar');
  assert.equal(resolveUserRoleTier({ uid: 'u-sentinel', role: 'admin' }, dir), 'sentinel');
  // Demoted user with Postgres role='listener' always resolves to Voyager even if stale directory exists
  assert.equal(resolveUserRoleTier({ uid: 'u-demoted', role: 'listener' }, dir), 'voyager');
});

test('allowed admin tabs decrease cleanly down the hierarchy', () => {
  const sovTabs = getAllowedAdminTabsForTier('sovereign');
  const sutTabs = getAllowedAdminTabsForTier('sutradhar');
  const senTabs = getAllowedAdminTabsForTier('sentinel');
  const voyTabs = getAllowedAdminTabsForTier('voyager');

  assert.equal(sovTabs.length, 10);
  assert.equal(sovTabs.includes('storage'), true);
  assert.equal(sutTabs.includes('storage'), false);
  assert.equal(sutTabs.includes('site'), false);
  assert.equal(sutTabs.includes('economy'), false);
  assert.equal(sutTabs.includes('audit'), false);
  assert.equal(sutTabs.includes('stories'), true);
  assert.equal(senTabs.includes('stories'), true);
  assert.equal(senTabs.includes('users'), true);
  assert.equal(senTabs.includes('analytics'), false);
  assert.equal(senTabs.includes('creators'), false);
  assert.equal(voyTabs.length, 0);
});

test('role governance and moderation enforce strict hierarchy boundaries', () => {
  // Only Sovereign can change roles (and not self)
  assert.equal(canActorChangeUserRole('sovereign', 'a', 'b'), true);
  assert.equal(canActorChangeUserRole('sovereign', 'a', 'a'), false);
  assert.equal(canActorChangeUserRole('sutradhar', 'a', 'b'), false);
  assert.equal(canActorChangeUserRole('sentinel', 'a', 'b'), false);

  // Sentinel can moderate Voyagers, but NEVER Sutradhar or Sovereign
  assert.equal(canActorModerateUser('sentinel', 'voyager', 'mod-1', 'user-1'), true);
  assert.equal(canActorModerateUser('sentinel', 'sentinel', 'mod-1', 'mod-2'), false);
  assert.equal(canActorModerateUser('sentinel', 'sutradhar', 'mod-1', 'mgr-1'), false);
  assert.equal(canActorModerateUser('sentinel', 'sovereign', 'mod-1', 'own-1'), false);

  // Sovereign can moderate anyone else
  assert.equal(canActorModerateUser('sovereign', 'sutradhar', 'own-1', 'mgr-1'), true);
  assert.equal(canActorModerateUser('sovereign', 'sentinel', 'own-1', 'mod-1'), true);
  assert.equal(canActorModerateUser('sovereign', 'voyager', 'own-1', 'user-1'), true);
});

test('panel and studio access helpers honor roles and creator status', () => {
  assert.equal(canAccessAdminPanel({ uid: '1', role: 'admin' }), true);
  assert.equal(canAccessAdminPanel({ uid: '2', role: 'listener' }), false);
  assert.equal(canAccessCreatorStudio({ uid: '3', role: 'creator' }), true);
  assert.equal(
    canAccessCreatorStudio({ uid: '4', role: 'admin' }, { '4': 'sentinel' }),
    false
  );
  assert.equal(
    canAccessCreatorStudio({ uid: '5', role: 'admin' }, { '5': 'sutradhar' }),
    true
  );
});
