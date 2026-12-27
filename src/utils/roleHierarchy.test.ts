import assert from 'node:assert/strict';
import test from 'node:test';
import {
  getServerRoleRank,
  isDeviceWarningImmuneRole,
  resolveServerRoleTier,
} from '../../api/_lib/sessionPresenceCore';
import {
  canAccessAdminPanel,
  canAccessCreatorStudio,
  canActorChangeUserRole,
  canActorModerateUser,
  getAllowedAdminTabsForTier,
  getAssignableRoleTiersForActor,
  isDeviceWarningImmuneTier,
  mapTierToDbRole,
  normalizePlatformRoleTier,
  resolveUserRoleTier,
  ROLE_HIERARCHY,
} from './roleHierarchy';

test('5-tier role hierarchy ranks Chief > Co-Chief > Incharge > Kalakaar > Chaska', () => {
  assert.ok(ROLE_HIERARCHY.chief.rank > ROLE_HIERARCHY.co_chief.rank);
  assert.ok(ROLE_HIERARCHY.co_chief.rank > ROLE_HIERARCHY.incharge.rank);
  assert.ok(ROLE_HIERARCHY.incharge.rank > ROLE_HIERARCHY.kalakaar.rank);
  assert.ok(ROLE_HIERARCHY.kalakaar.rank > ROLE_HIERARCHY.chaska.rank);
});

test('mapTierToDbRole always maps to canonical Postgres roles', () => {
  assert.equal(mapTierToDbRole('chaska'), 'listener');
  assert.equal(mapTierToDbRole('kalakaar'), 'creator');
  assert.equal(mapTierToDbRole('incharge'), 'admin');
  assert.equal(mapTierToDbRole('co_chief'), 'admin');
  assert.equal(mapTierToDbRole('chief'), 'admin');
});

test('normalizePlatformRoleTier handles new names and legacy aliases', () => {
  assert.equal(normalizePlatformRoleTier('chief'), 'chief');
  assert.equal(normalizePlatformRoleTier('sovereign'), 'chief');
  assert.equal(normalizePlatformRoleTier('co_chief'), 'co_chief');
  assert.equal(normalizePlatformRoleTier('co-chief'), 'co_chief');
  assert.equal(normalizePlatformRoleTier('incharge'), 'incharge');
  assert.equal(normalizePlatformRoleTier('sutradhar'), 'incharge');
  assert.equal(normalizePlatformRoleTier('sentinel'), 'incharge');
  assert.equal(normalizePlatformRoleTier('kalakaar'), 'kalakaar');
  assert.equal(normalizePlatformRoleTier('creator'), 'kalakaar');
  assert.equal(normalizePlatformRoleTier('chaska'), 'chaska');
  assert.equal(normalizePlatformRoleTier('voyager'), 'chaska');
  assert.equal(normalizePlatformRoleTier('listener'), 'chaska');
});

test('resolveUserRoleTier defaults existing admins to Chief and honors directory overrides', () => {
  const dir = {
    'u-cochief': 'co_chief',
    'u-incharge': 'incharge',
    'u-legacy-admin': 'sentinel',
    'u-demoted': 'chief',
  };
  assert.equal(resolveUserRoleTier({ uid: 'u-owner', role: 'admin' }, dir), 'chief');
  assert.equal(resolveUserRoleTier({ uid: 'u-cochief', role: 'admin' }, dir), 'co_chief');
  assert.equal(resolveUserRoleTier({ uid: 'u-incharge', role: 'admin' }, dir), 'incharge');
  assert.equal(resolveUserRoleTier({ uid: 'u-legacy-admin', role: 'admin' }, dir), 'incharge');
  assert.equal(resolveUserRoleTier({ uid: 'u-creator', role: 'creator' }, dir), 'kalakaar');
  assert.equal(resolveUserRoleTier({ uid: 'u-demoted', role: 'listener' }, dir), 'chaska');
});

test('admin panel tabs match exact permissions for Chief, Co-Chief, and Incharge', () => {
  const chiefTabs = getAllowedAdminTabsForTier('chief');
  const coChiefTabs = getAllowedAdminTabsForTier('co_chief');
  const inchargeTabs = getAllowedAdminTabsForTier('incharge');
  const kalakaarTabs = getAllowedAdminTabsForTier('kalakaar');
  const chaskaTabs = getAllowedAdminTabsForTier('chaska');

  assert.equal(chiefTabs.length, 10);
  assert.equal(coChiefTabs.length, 10);
  assert.deepEqual(inchargeTabs, [
    'analytics',
    'stories',
    'site',
    'users',
    'requests',
    'creators',
    'categories',
  ]);
  assert.equal(inchargeTabs.includes('economy'), false);
  assert.equal(inchargeTabs.includes('storage'), false);
  assert.equal(inchargeTabs.includes('audit'), false);
  assert.deepEqual(kalakaarTabs, []);
  assert.deepEqual(chaskaTabs, []);
});

test('device warning immunity applies STRICTLY to Chief and Co-Chief only', () => {
  assert.equal(isDeviceWarningImmuneTier('chief'), true);
  assert.equal(isDeviceWarningImmuneTier('co_chief'), true);
  assert.equal(isDeviceWarningImmuneTier('incharge'), false);
  assert.equal(isDeviceWarningImmuneTier('kalakaar'), false);
  assert.equal(isDeviceWarningImmuneTier('chaska'), false);

  assert.equal(isDeviceWarningImmuneRole('chief'), true);
  assert.equal(isDeviceWarningImmuneRole('co_chief'), true);
  assert.equal(isDeviceWarningImmuneRole('incharge'), false);
  assert.equal(isDeviceWarningImmuneRole('kalakaar'), false);
  assert.equal(isDeviceWarningImmuneRole('chaska'), false);

  const dir = { 'u-co': 'co_chief', 'u-inc': 'incharge' };
  assert.equal(resolveServerRoleTier({ uid: 'u-own', dbRole: 'admin', roleDirectory: dir }), 'chief');
  assert.equal(resolveServerRoleTier({ uid: 'u-co', dbRole: 'admin', roleDirectory: dir }), 'co_chief');
  assert.equal(resolveServerRoleTier({ uid: 'u-inc', dbRole: 'admin', roleDirectory: dir }), 'incharge');
  assert.equal(resolveServerRoleTier({ uid: 'u-cr', dbRole: 'creator', roleDirectory: dir }), 'kalakaar');
  assert.equal(resolveServerRoleTier({ uid: 'u-ls', dbRole: 'listener', roleDirectory: dir }), 'chaska');
  assert.ok(getServerRoleRank('chief') > getServerRoleRank('co_chief'));
});

test('Co-Chief restrictions protect Chief and disable launch cleanup / permanent wipe', () => {
  assert.equal(ROLE_HIERARCHY.chief.canLaunchCleanup, true);
  assert.equal(ROLE_HIERARCHY.chief.canDeletePermanently, true);
  assert.equal(ROLE_HIERARCHY.co_chief.canLaunchCleanup, false);
  assert.equal(ROLE_HIERARCHY.co_chief.canDeletePermanently, false);

  assert.deepEqual(getAssignableRoleTiersForActor('chief'), [
    'chief',
    'co_chief',
    'incharge',
    'kalakaar',
    'chaska',
  ]);
  assert.deepEqual(getAssignableRoleTiersForActor('co_chief'), [
    'co_chief',
    'incharge',
    'kalakaar',
    'chaska',
  ]);
  assert.deepEqual(getAssignableRoleTiersForActor('incharge'), []);

  // Chief can change anyone else's role
  assert.equal(canActorChangeUserRole('chief', 'a', 'b', 'co_chief', 'incharge'), true);
  assert.equal(canActorChangeUserRole('chief', 'a', 'a', 'chief', 'chaska'), false);

  // Co-Chief can change lower roles but NEVER modify or assign Chief
  assert.equal(canActorChangeUserRole('co_chief', 'a', 'b', 'incharge', 'kalakaar'), true);
  assert.equal(canActorChangeUserRole('co_chief', 'a', 'b', 'chief', 'incharge'), false);
  assert.equal(canActorChangeUserRole('co_chief', 'a', 'b', 'incharge', 'chief'), false);

  // Incharge cannot change roles
  assert.equal(canActorChangeUserRole('incharge', 'a', 'b', 'kalakaar', 'chaska'), false);

  // Moderation strictly requires higher rank
  assert.equal(canActorModerateUser('incharge', 'kalakaar', 'inc-1', 'cr-1'), true);
  assert.equal(canActorModerateUser('incharge', 'chaska', 'inc-1', 'ls-1'), true);
  assert.equal(canActorModerateUser('incharge', 'incharge', 'inc-1', 'inc-2'), false);
  assert.equal(canActorModerateUser('incharge', 'co_chief', 'inc-1', 'co-1'), false);
  assert.equal(canActorModerateUser('co_chief', 'chief', 'co-1', 'own-1'), false);
  assert.equal(canActorModerateUser('co_chief', 'incharge', 'co-1', 'inc-1'), true);
  assert.equal(canActorModerateUser('chief', 'co_chief', 'own-1', 'co-1'), true);
});

test('Studio and Admin access guards match exact 5-role rules', () => {
  const dir = { 'u-co': 'co_chief', 'u-inc': 'incharge' };
  assert.equal(canAccessAdminPanel({ uid: 'u-own', role: 'admin' }, dir), true);
  assert.equal(canAccessAdminPanel({ uid: 'u-co', role: 'admin' }, dir), true);
  assert.equal(canAccessAdminPanel({ uid: 'u-inc', role: 'admin' }, dir), true);
  assert.equal(canAccessAdminPanel({ uid: 'u-cr', role: 'creator' }, dir), false);
  assert.equal(canAccessAdminPanel({ uid: 'u-ls', role: 'listener' }, dir), false);

  assert.equal(canAccessCreatorStudio({ uid: 'u-own', role: 'admin' }, dir), true);
  assert.equal(canAccessCreatorStudio({ uid: 'u-co', role: 'admin' }, dir), true);
  assert.equal(canAccessCreatorStudio({ uid: 'u-inc', role: 'admin' }, dir), false);
  assert.equal(canAccessCreatorStudio({ uid: 'u-cr', role: 'creator' }, dir), true);
  assert.equal(canAccessCreatorStudio({ uid: 'u-ls', role: 'listener' }, dir), false);

  assert.equal(ROLE_HIERARCHY.chief.isOwnerStudioView, true);
  assert.equal(ROLE_HIERARCHY.co_chief.isOwnerStudioView, true);
  assert.equal(ROLE_HIERARCHY.kalakaar.isOwnerStudioView, false);
});
