import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseGoogleTranslatePayload,
  parseMyMemoryPayload,
  splitIntoTranslationChunks,
  translateEnHiText,
  validateTranslateInput,
} from './translateCore.js';
import {
  buildCoverObjectPath,
  decodeBase64ImagePayload,
  detectRasterImageMime,
  uploadCoverToSupabaseStorage,
} from './coverUploadCore.js';

test('validateTranslateInput accepts valid en<->hi payloads and rejects unsupported or identical pairs', () => {
  const validEnHi = validateTranslateInput({ text: 'Mahabharat', from: 'en', to: 'hi' });
  assert.equal(validEnHi.ok, true);
  if (validEnHi.ok) {
    assert.deepEqual(validEnHi.value, { text: 'Mahabharat', from: 'en', to: 'hi' });
  }

  const validHiEn = validateTranslateInput({ text: 'महाभारत', from: 'hi', to: 'en' });
  assert.equal(validHiEn.ok, true);

  assert.equal(validateTranslateInput({ text: 'Hello', from: 'en', to: 'en' }).ok, false);
  assert.equal(validateTranslateInput({ text: 'Hello', from: 'fr', to: 'hi' }).ok, false);
  assert.equal(validateTranslateInput({ text: '   ', from: 'en', to: 'hi' }).ok, false);
  assert.equal(validateTranslateInput({ text: 'a'.repeat(2001), from: 'en', to: 'hi' }).ok, false);
});

test('parseGoogleTranslatePayload joins multi-sentence segments cleanly', () => {
  const sample = [
    [
      ['महाभारत ', 'Mahabharat ', null, null, 10],
      ['एक महान गाथा है।', 'is a great epic.', null, null, 10],
    ],
    null,
    'en',
  ];
  assert.equal(parseGoogleTranslatePayload(sample), 'महाभारत एक महान गाथा है।');
  assert.equal(parseGoogleTranslatePayload({ invalid: true }), null);
});

test('translateEnHiText uses Google primary and falls back to MyMemory when Google fails', async () => {
  const googleResult = await translateEnHiText(
    { text: 'Mahabharat', from: 'en', to: 'hi' },
    (async () =>
      new Response(JSON.stringify([[['महाभारत', 'Mahabharat']]]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch
  );
  assert.deepEqual(googleResult, { translatedText: 'महाभारत', provider: 'google' });

  let calls = 0;
  const fallbackResult = await translateEnHiText(
    { text: 'महाभारत', from: 'hi', to: 'en' },
    (async (url: string | URL | Request) => {
      calls += 1;
      const href = String(url);
      if (href.includes('translate.googleapis.com')) {
        return new Response('rate limited', { status: 429 });
      }
      return new Response(
        JSON.stringify({ responseStatus: 200, responseData: { translatedText: 'Mahabharata' } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch
  );
  assert.equal(calls, 2);
  assert.deepEqual(fallbackResult, { translatedText: 'Mahabharata', provider: 'mymemory' });
  assert.equal(
    parseMyMemoryPayload({ responseStatus: 200, responseData: { translatedText: 'MYMEMORY WARNING: QUOTA' } }),
    null
  );
  // Regression: MyMemory crowdsourced "english" must be ignored in favor of the clean MT! Hindi translation
  assert.equal(
    parseMyMemoryPayload(
      {
        responseStatus: 200,
        responseData: { translatedText: 'english\n' },
        matches: [
          { translation: 'english\n', 'created-by': 'MateCat' },
          { translation: 'महाभारत', 'created-by': 'MT!' },
        ],
      },
      'hi'
    ),
    'महाभारत'
  );
});

test('splitIntoTranslationChunks splits long synopses along sentence boundaries under 360 chars and never calls phonetic transliteration', async () => {
  const longSynopsis =
    'On the sacred plains of Kurukshetra, armies gather for a war that will decide the fate of an entire era. ' +
    'Torn apart by greed, betrayal, and a rigged game of dice, brothers stand across the battlefield as mortal enemies. ' +
    'Yet amidst the chaos of chariots and clashing steel, the true turning point lies not in weapons, but in divine wisdom—as Krishna guides Arjuna through doubt, duty, and destiny toward the ultimate triumph of Dharma.';

  const chunks = splitIntoTranslationChunks(longSynopsis, 360);
  assert.ok(chunks.length >= 2);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 360);
  }

  const requestedUrls: string[] = [];
  await assert.rejects(
    () =>
      translateEnHiText(
        { text: longSynopsis, from: 'en', to: 'hi' },
        (async (url: string | URL | Request) => {
          requestedUrls.push(String(url));
          return new Response('rate limited', { status: 429 });
        }) as typeof fetch
      ),
    /temporarily unavailable/i
  );

  // Verify Google Input Tools phonetic transliteration is NEVER called
  assert.equal(
    requestedUrls.some((u) => u.includes('inputtools.google.com')),
    false
  );
});

test('decodeBase64ImagePayload verifies PNG/JPEG/WebP magic bytes and blocks SVG/HTML payloads', () => {
  // Minimal valid PNG header + padding
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  assert.equal(detectRasterImageMime(pngBytes), 'image/png');
  const pngBase64 = Buffer.from(pngBytes).toString('base64');
  const pngDecoded = decodeBase64ImagePayload(`data:image/png;base64,${pngBase64}`);
  assert.equal(pngDecoded.ok, true);
  if (pngDecoded.ok) {
    assert.equal(pngDecoded.mimeType, 'image/png');
    assert.equal(pngDecoded.ext, 'png');
  }

  // Minimal JPEG header
  const jpgBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1]);
  assert.equal(detectRasterImageMime(jpgBytes), 'image/jpeg');

  // SVG payload masquerading with image/png data URI must be rejected!
  const svgBase64 = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>').toString(
    'base64'
  );
  const svgDecoded = decodeBase64ImagePayload(`data:image/png;base64,${svgBase64}`);
  assert.equal(svgDecoded.ok, false);
});

test('buildCoverObjectPath strips unsafe characters and uploadCoverToSupabaseStorage auto-creates bucket on 404', async () => {
  const path = buildCoverObjectPath('../admin/../../uid_123', 'webp');
  assert.match(path, /^covers\/adminuid_123\/\d+-[0-9a-f]{12}\.webp$/);

  let uploadAttempts = 0;
  let bucketCreated = false;
  const jpgBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1]);

  const result = await uploadCoverToSupabaseStorage({
    supabaseUrl: 'https://demo.supabase.co',
    serviceRoleKey: 'service-key',
    uid: 'user-123',
    bytes: jpgBytes,
    mimeType: 'image/jpeg',
    ext: 'jpg',
    fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
      const href = String(url);
      if (href.endsWith('/storage/v1/bucket')) {
        bucketCreated = true;
        return new Response(JSON.stringify({ name: 'story-covers' }), { status: 200 });
      }
      uploadAttempts += 1;
      if (uploadAttempts === 1) {
        return new Response(JSON.stringify({ message: 'Bucket not found' }), { status: 404 });
      }
      assert.equal(init?.method, 'POST');
      return new Response(JSON.stringify({ Key: 'story-covers/ok' }), { status: 200 });
    }) as typeof fetch,
  });

  assert.equal(bucketCreated, true);
  assert.equal(uploadAttempts, 2);
  assert.ok(result.publicUrl.startsWith('https://demo.supabase.co/storage/v1/object/public/story-covers/covers/user-123/'));
});
