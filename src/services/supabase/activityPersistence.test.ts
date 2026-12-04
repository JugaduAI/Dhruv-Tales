import test from 'node:test';
import assert from 'node:assert/strict';
import type { User } from '@supabase/supabase-js';
import {
  buildFallbackUserProfile,
  buildListeningHistoryPayload,
  combineSettledActivity,
  computeBookmarkToggle,
  computeInitials,
  isPermissionDeniedError,
  resolveDisplayIdentity,
} from './activityPersistence';

const mockUser = {
  id: '11111111-1111-1111-1111-111111111111',
  email: 'meera.sharma@example.com',
  user_metadata: { full_name: 'Meera Sharma' },
} as unknown as User;

test('computeInitials derives two-letter initials cleanly', () => {
  assert.equal(computeInitials('Meera Sharma'), 'MS');
  assert.equal(computeInitials('Dhruv'), 'DH');
  assert.equal(computeInitials('   '), 'DT');
});

test('resolveDisplayIdentity prefers profile displayName and falls back to Supabase user metadata', () => {
  const fromAuthOnly = resolveDisplayIdentity(null, mockUser);
  assert.equal(fromAuthOnly.displayName, 'Meera Sharma');
  assert.equal(fromAuthOnly.email, 'meera.sharma@example.com');
  assert.equal(fromAuthOnly.avatarInitials, 'MS');

  const fallbackProfile = buildFallbackUserProfile(mockUser, 'hi');
  assert.equal(fallbackProfile.role, 'listener');
  assert.equal(fallbackProfile.preferredLanguage, 'hi');
  assert.equal(fallbackProfile.uid, mockUser.id);
});

test('computeBookmarkToggle adds and removes bookmark entries deterministically', () => {
  const first = computeBookmarkToggle([], 'u1', 'story_bookmark', 'story-1', 1000);
  assert.equal(first.currentlyActive, false);
  assert.equal(first.nextActive, true);
  assert.equal(first.nextBookmarks.length, 1);

  const second = computeBookmarkToggle(
    first.nextBookmarks,
    'u1',
    'story_bookmark',
    'story-1',
    2000
  );
  assert.equal(second.currentlyActive, true);
  assert.equal(second.nextActive, false);
  assert.equal(second.nextBookmarks.length, 0);
});

test('buildListeningHistoryPayload clamps bounds and detects completion', () => {
  const payload = buildListeningHistoryPayload(mockUser.id, {
    storyId: 'story-1',
    storyOwnerUid: 'not-a-uuid',
    episodeId: 'ep-1',
    episodeNumber: 2,
    positionSec: 95,
    durationSec: 100,
  });
  assert.equal(payload.completed, true);
  assert.equal(payload.story_owner_uid, null);
  assert.equal(payload.position_sec, 95);
});

test('combineSettledActivity tolerates partial rejections without dropping healthy streams', () => {
  const combined = combineSettledActivity({
    history: { status: 'rejected', reason: new Error('network') },
    bookmarks: {
      status: 'fulfilled',
      value: [
        {
          id: 'b1',
          userId: 'u1',
          targetType: 'story_bookmark',
          targetId: 'story-1',
          createdAt: 100,
        },
      ],
    },
    dailyUnlocks: { status: 'fulfilled', value: [] },
    userChoices: { status: 'fulfilled', value: [] },
  });
  assert.equal(combined.history.length, 0);
  assert.equal(combined.bookmarks.length, 1);
});

test('isPermissionDeniedError recognizes Postgres RLS and 403 codes', () => {
  assert.equal(isPermissionDeniedError({ code: '42501', message: 'permission denied' }), true);
  assert.equal(isPermissionDeniedError({ message: 'new row violates row-level security policy' }), true);
  assert.equal(isPermissionDeniedError({ message: 'network timeout' }), false);
});
