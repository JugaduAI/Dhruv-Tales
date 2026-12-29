import assert from 'node:assert/strict';
import test from 'node:test';
import { buildEmptyCatalogBundle, normalizeCatalogQueryResult } from './catalogService.js';
import { mapEpisodeRow } from './mappers.js';

test('normalizeCatalogQueryResult returns empty stories without fake demo fallback when DB is empty', () => {
  const bundle = normalizeCatalogQueryResult({
    categories: { data: [], error: null },
    creators: { data: [], error: null },
    stories: { data: [], error: null },
    episodes: { data: [], error: null },
  });

  assert.equal(bundle.source, 'supabase');
  assert.equal(bundle.isDemoFallback, false);
  assert.deepEqual(bundle.stories, []);
  assert.deepEqual(bundle.episodes, []);
  assert.deepEqual(bundle.creators, []);
  assert.ok(bundle.categories.length > 0);
  assert.equal(bundle.error, undefined);
});

test('normalizeCatalogQueryResult surfaces sanitized error message on DB failure without demo stories', () => {
  const bundle = normalizeCatalogQueryResult({
    categories: { data: null, error: null },
    creators: { data: null, error: null },
    stories: { data: null, error: { message: 'relation "public.stories" does not exist' } },
    episodes: { data: null, error: null },
  });

  assert.equal(bundle.isDemoFallback, false);
  assert.deepEqual(bundle.stories, []);
  assert.ok(bundle.error);
  assert.equal(bundle.error?.toLowerCase().includes('relation'), false);
  assert.equal(bundle.error?.toLowerCase().includes('public.stories'), false);
});

test('normalizeCatalogQueryResult uses friendly connection message on network fetch failure', () => {
  const bundle = normalizeCatalogQueryResult({
    categories: { data: null, error: null },
    creators: { data: null, error: null },
    stories: { data: null, error: { message: 'TypeError: Failed to fetch' } },
    episodes: { data: null, error: null },
  });

  assert.equal(bundle.isDemoFallback, false);
  assert.deepEqual(bundle.stories, []);
  assert.ok(bundle.error?.includes('connection'));
});

test('buildEmptyCatalogBundle returns non-demo empty state with optional error', () => {
  const bundle = buildEmptyCatalogBundle('Catalog service unavailable.');
  assert.equal(bundle.isDemoFallback, false);
  assert.deepEqual(bundle.stories, []);
  assert.equal(bundle.error, 'Catalog service unavailable.');
});

test('mapEpisodeRow maps retired gcs and youtube providers to unavailable instead of demo', () => {
  const gcsEp = mapEpisodeRow({
    id: 'ep-gcs',
    story_id: 's1',
    media_ref: { provider: 'gcs', id: 'gs://bucket/file.mp3', type: 'audio' },
  });
  assert.equal(gcsEp.mediaRef.provider, 'unavailable');

  const ytEp = mapEpisodeRow({
    id: 'ep-yt',
    story_id: 's1',
    media_ref: { provider: 'youtube', id: 'dQw4w9WgXcQ', type: 'video' },
  });
  assert.equal(ytEp.mediaRef.provider, 'unavailable');

  const s3Ep = mapEpisodeRow({
    id: 'ep-s3',
    story_id: 's1',
    media_ref: { provider: 's3', id: 'episodes/s1/ep1.mp3', type: 'audio' },
  });
  assert.equal(s3Ep.mediaRef.provider, 's3');
});
