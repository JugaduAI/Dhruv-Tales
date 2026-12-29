import assert from 'node:assert/strict';
import test from 'node:test';
import {
  canActorRunCmsAction,
  isValidCmsRecordId,
  sanitizeCreatorPayload,
  sanitizeEpisodePayload,
  sanitizePublicErrorMessage,
  sanitizeStoryPayload,
  sanitizeUserProfileAdminUpdatePayload,
} from './adminCmsCore.js';

const NOW = '2026-12-28T00:00:00.000Z';
const ACTOR_UID = '11111111-1111-4111-8111-111111111111';

test('canActorRunCmsAction restricts destructive deletes and resets strictly to chief', () => {
  for (const action of [
    'story_hard_delete',
    'episode_hard_delete',
    'audit_logs_clear',
    'fresh_launch_reset',
  ]) {
    assert.equal(canActorRunCmsAction(action, 'chief'), true);
    assert.equal(canActorRunCmsAction(action, 'co_chief'), false);
    assert.equal(canActorRunCmsAction(action, 'incharge'), false);
    assert.equal(canActorRunCmsAction(action, 'kalakaar'), false);
    assert.equal(canActorRunCmsAction(action, 'chaska'), false);
  }

  for (const action of ['story_create', 'story_soft_delete', 'episode_create', 'user_update']) {
    assert.equal(canActorRunCmsAction(action, 'chief'), true);
    assert.equal(canActorRunCmsAction(action, 'co_chief'), true);
    assert.equal(canActorRunCmsAction(action, 'incharge'), true);
    assert.equal(canActorRunCmsAction(action, 'kalakaar'), false);
    assert.equal(canActorRunCmsAction(action, 'chaska'), false);
  }
});

test('sanitizeStoryPayload creates new stories with rating 0 and blocks unsafe cover URLs', () => {
  const res = sanitizeStoryPayload(
    {
      title: 'Midnight Tales',
      synopsis: 'Stories after dusk.',
      coverUrl: 'javascript:alert(1)',
      backdropUrl: 'https://cdn.example.com/backdrop.webp',
      priceOverrideCoins: 12.9,
    },
    { isEdit: false, actorUid: ACTOR_UID, nowIso: NOW }
  );
  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.equal(res.row.rating, 0);
  assert.equal(res.row.cover_url, null);
  assert.equal(res.row.backdrop_url, 'https://cdn.example.com/backdrop.webp');
  assert.equal(res.row.price_override_coins, 12);
});

test('sanitizeEpisodePayload and sanitizeCreatorPayload enforce required fields and bounds', () => {
  const badEp = sanitizeEpisodePayload(
    { storyId: '../escape', title: 'Bad' },
    { isEdit: false, actorUid: ACTOR_UID, nowIso: NOW }
  );
  assert.equal(badEp.ok, false);

  const okEp = sanitizeEpisodePayload(
    { storyId: 'story-1', title: 'Pilot', episodeNumber: 1, priceCoins: 5, provider: 's3', mediaId: 'ep/1.mp3' },
    { isEdit: false, actorUid: ACTOR_UID, storyOwnerUid: ACTOR_UID, nowIso: NOW }
  );
  assert.equal(okEp.ok, true);
  if (okEp.ok) {
    assert.equal(okEp.row.price_stars, 5);
    assert.deepEqual(okEp.row.media_ref, { provider: 's3', id: 'ep/1.mp3', type: 'audio' });
  }

  const creator = sanitizeCreatorPayload(
    { name: 'Katha House', handle: 'kathahouse' },
    { isEdit: false, actorUid: ACTOR_UID }
  );
  assert.equal(creator.ok, true);
  if (creator.ok) {
    assert.equal(creator.handle, '@kathahouse');
  }

  const badUser = sanitizeUserProfileAdminUpdatePayload(
    { uid: 'not-a-uuid', displayName: 'Test' },
    { nowIso: NOW }
  );
  assert.equal(badUser.ok, false);
  assert.equal(isValidCmsRecordId('valid-id_1'), true);
  assert.equal(isValidCmsRecordId('a/../b'), false);
});

test('sanitizePublicErrorMessage strips SQL, PostgREST, and secret error leakage', () => {
  assert.equal(
    sanitizePublicErrorMessage(new Error('PGRST202: Could not find function public.credit_stars'), 'Fallback'),
    'Fallback'
  );
  assert.equal(
    sanitizePublicErrorMessage(new Error('Invalid SUPABASE_SERVICE_ROLE_KEY secret'), 'Fallback'),
    'Fallback'
  );
  assert.equal(
    sanitizePublicErrorMessage(new Error('Image exceeds 2 MB limit.'), 'Fallback'),
    'Image exceeds 2 MB limit.'
  );
});
