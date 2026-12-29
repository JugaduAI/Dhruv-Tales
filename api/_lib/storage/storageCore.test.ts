import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { signGcoreCdnUrl, verifyGcoreSecureToken } from './cdnSigner.js';
import {
  generateVersionedObjectPath,
  isValidRelativeObjectPath,
  resolveAllowedMediaFormat,
  verifyMediaMagicBytes,
} from './mediaValidation.js';
import { presignS3Url, signS3Request } from './s3SigV4.js';
import {
  DEFAULT_FREE_PLAN_LIMITS,
  resolveCdnConfig,
  resolveStorageConfig,
} from './storageConfig.js';
import { handleStorageApiRequest } from './storageHandlers.js';
import {
  fetchMediaRange,
  formatStorageHttpError,
  generateUploadUrl,
  getMediaMetadata,
  migrateMedia,
  parseContentRangeTotalSize,
  parseS3ErrorXml,
  readBoundedPrefixBytes,
} from './storageService.js';
import { evaluateAlertLevel, evaluateStorageUsage } from './usageTracker.js';

describe('storageConfig', () => {
  it('defaults to backblaze + gcore and marks unconfigured when secrets are missing', () => {
    const storage = resolveStorageConfig({});
    const cdn = resolveCdnConfig({});
    assert.equal(storage.provider, 'backblaze');
    assert.equal(storage.configured, false);
    assert.equal(cdn.provider, 'gcore');
    assert.equal(cdn.signingConfigured, false);
  });

  it('switches cleanly to Cloudflare R2 purely via env vars', () => {
    const storage = resolveStorageConfig({
      STORAGE_PROVIDER: 'r2',
      STORAGE_ENDPOINT: 'https://abc.r2.cloudflarestorage.com',
      STORAGE_REGION: 'auto',
      STORAGE_BUCKET: 'dhruv-media',
      STORAGE_ACCESS_KEY: 'key123456',
      STORAGE_SECRET_KEY: 'secret123456',
    });
    assert.equal(storage.provider, 'r2');
    assert.equal(storage.region, 'auto');
    assert.equal(storage.configured, true);
  });
});

describe('mediaValidation', () => {
  it('accepts exact Dhruv-Tales structured paths and rejects legacy/traversal/URLs', () => {
    assert.equal(
      isValidRelativeObjectPath('Dhruv-Tales/dhruv-studio_48291037564/mahabharat_k7m4p9q2/ep-1/audio/ep-1-v1.mp3'),
      true
    );
    assert.equal(
      isValidRelativeObjectPath('Dhruv-Tales/admin_48291037564/mahabharat_k7m4p9q2/ep-2/video/ep-2-v2.mp4'),
      true
    );
    assert.equal(
      isValidRelativeObjectPath('Dhruv-Tales/dhruv-studio_48291037564/mahabharat_k7m4p9q2/cover/cover-v1.webp'),
      true
    );
    assert.equal(
      isValidRelativeObjectPath('Dhruv-Tales/dhruv-studio_48291037564/mahabharat_k7m4p9q2/k7m4p9q2_trailer/trailer-v1.mp4'),
      true
    );
    assert.equal(
      isValidRelativeObjectPath('Dhruv-Tales/dhruv-studio_48291037564/mahabharat_k7m4p9q2/ep-1/demo/ep-1-demo-v1.mp3'),
      true
    );

    // Reject legacy, traversal, mismatched IDs, URLs, query strings, unknown roots
    assert.equal(isValidRelativeObjectPath('audio/story-1/ep-1-v123.mp3'), false);
    assert.equal(isValidRelativeObjectPath('https://cdn.example.com/audio/a.mp3'), false);
    assert.equal(isValidRelativeObjectPath('/Dhruv-Tales/a_12345678901/s_ab12/ep-1/audio/ep-1-v1.mp3'), false);
    assert.equal(isValidRelativeObjectPath('Dhruv-Tales/a_12345678901/../secret/ep-1/audio/ep-1-v1.mp3'), false);
    assert.equal(
      isValidRelativeObjectPath('Dhruv-Tales/dhruv-studio_48291037564/mahabharat_k7m4p9q2/wrong_trailer/trailer-v1.mp4'),
      false
    );
    assert.equal(
      isValidRelativeObjectPath('Dhruv-Tales/dhruv-studio_48291037564/mahabharat_k7m4p9q2/ep-1/audio/ep-2-v1.mp3'),
      false
    );
  });

  it('supports MP3, AAC, M4A, MP4, WebM and blocks disallowed extensions', () => {
    assert.equal(resolveAllowedMediaFormat({ fileName: 'ep.mp3', mimeType: 'audio/mpeg' })?.ext, 'mp3');
    assert.equal(resolveAllowedMediaFormat({ fileName: 'ep.aac', mimeType: 'audio/aac' })?.ext, 'aac');
    assert.equal(resolveAllowedMediaFormat({ fileName: 'ep.m4a', mimeType: 'audio/x-m4a' })?.ext, 'm4a');
    assert.equal(resolveAllowedMediaFormat({ fileName: 'ep.mp4', mimeType: 'video/mp4' })?.ext, 'mp4');
    assert.equal(resolveAllowedMediaFormat({ fileName: 'ep.webm', mimeType: 'video/webm' })?.ext, 'webm');
    assert.equal(resolveAllowedMediaFormat({ fileName: 'bad.exe', mimeType: 'application/octet-stream' }), null);
  });

  it('generates exact versioned Dhruv-Tales paths without provider domains', () => {
    const p1 = generateVersionedObjectPath({
      creatorFolder: 'dhruv-studio_48291037564',
      storyTitleOrSlug: 'Story One!',
      storyFolderId: 'k7m4p9q2',
      category: 'audio',
      purpose: 'episode',
      episodeNumber: 1,
      version: 1,
      ext: 'mp3',
    });
    const p2 = generateVersionedObjectPath({
      creatorFolder: 'dhruv-studio_48291037564',
      storyTitleOrSlug: 'Story One!',
      storyFolderId: 'k7m4p9q2',
      category: 'audio',
      purpose: 'episode',
      episodeNumber: 1,
      version: 2,
      ext: 'mp3',
    });
    assert.equal(p1, 'Dhruv-Tales/dhruv-studio_48291037564/story-one_k7m4p9q2/ep-1/audio/ep-1-v1.mp3');
    assert.equal(p2, 'Dhruv-Tales/dhruv-studio_48291037564/story-one_k7m4p9q2/ep-1/audio/ep-1-v2.mp3');
    assert.notEqual(p1, p2);
    assert.equal(isValidRelativeObjectPath(p1), true);
    assert.equal(isValidRelativeObjectPath(p2), true);
  });

  it('verifies real media magic bytes and rejects disguised text/HTML files', () => {
    assert.equal(verifyMediaMagicBytes(new Uint8Array([0x49, 0x44, 0x33, 0x04, 0x00]), 'mp3').valid, true);
    assert.equal(verifyMediaMagicBytes(new Uint8Array([0xff, 0xfb, 0x90, 0x64]), 'mp3').valid, true);
    assert.equal(verifyMediaMagicBytes(new Uint8Array([0xff, 0xf1, 0x50, 0x80]), 'aac').valid, true);
    assert.equal(verifyMediaMagicBytes(new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]), 'mp4').valid, true);
    assert.equal(verifyMediaMagicBytes(new Uint8Array([0x00, 0x00, 0x00, 0x1c, 0x66, 0x74, 0x79, 0x70]), 'm4a').valid, true);
    assert.equal(verifyMediaMagicBytes(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x01]), 'webm').valid, true);
    // HTML disguised as .mp3 must fail!
    const htmlBytes = new TextEncoder().encode('<script>alert(1)</script>');
    assert.equal(verifyMediaMagicBytes(htmlBytes, 'mp3').valid, false);
    assert.equal(verifyMediaMagicBytes(htmlBytes, 'mp4').valid, false);
  });
});

describe('s3SigV4', () => {
  const creds = {
    endpoint: 'https://s3.us-west-004.backblazeb2.com',
    region: 'us-west-004',
    bucket: 'dhruv-tales-private',
    accessKey: '004testaccesskey',
    secretKey: 'testsecretkeyvalue1234567890',
    forcePathStyle: true,
  };

  it('produces valid SigV4 presigned PUT URL with zero secret leakage', async () => {
    const res = await presignS3Url({
      creds,
      method: 'PUT',
      objectKey: 'audio/s1/ep-1.mp3',
      expiresInSec: 900,
      contentType: 'audio/mpeg',
      now: new Date('2026-01-01T00:00:00.000Z'),
    });
    assert.equal(res.url.includes(creds.secretKey), false);
    assert.match(res.url, /^https:\/\/s3\.us-west-004\.backblazeb2\.com\/dhruv-tales-private\/audio\/s1\/ep-1\.mp3\?/);
    assert.match(res.url, /X-Amz-Algorithm=AWS4-HMAC-SHA256/);
    assert.match(res.url, /X-Amz-Signature=[0-9a-f]{64}/);
    assert.equal(res.headers['Content-Type'], 'audio/mpeg');
  });

  it('signs server requests with Authorization header', async () => {
    const signed = await signS3Request({
      creds,
      method: 'HEAD',
      objectKey: 'video/s1/ep-1.mp4',
      now: new Date('2026-01-01T00:00:00.000Z'),
    });
    assert.match(signed.headers.authorization, /^AWS4-HMAC-SHA256 Credential=004testaccesskey\/20260101\/us-west-004\/s3\/aws4_request/);
  });
});

describe('cdnSigner', () => {
  it('signs and verifies Gcore Secure Token URLs without fragmenting cache key path', () => {
    const cdn = {
      provider: 'gcore' as const,
      baseUrl: 'https://cdn.dhruvtales.example',
      signingSecret: 'super-secret-gcore-token-key',
      originShieldEnabled: true,
      originShieldLocation: 'us-west',
      signedUrlTtlSec: 900,
      signingConfigured: true,
    };
    const nowMs = 1_750_000_000_000;
    const signed = signGcoreCdnUrl({
      cdn,
      objectPath: 'audio/s1/ep-1.mp3',
      ttlSec: 300,
      nowMs,
    });
    const parsed = new URL(signed.url);
    assert.equal(parsed.pathname, '/audio/s1/ep-1.mp3');
    const md5 = parsed.searchParams.get('md5')!;
    const exp = Number(parsed.searchParams.get('expires'));

    // Independent reference check against Gcore's official Plain Token formula:
    // base64url_nopad(MD5("<expires><path> <secret>")) — space before secret is mandatory.
    const expectedMd5 = createHash('md5')
      .update(`${exp}${parsed.pathname} ${cdn.signingSecret}`)
      .digest('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/g, '');
    assert.equal(md5, expectedMd5);

    // Token computed without the mandatory space must not match or verify
    const wrongNoSpaceMd5 = createHash('md5')
      .update(`${exp}${parsed.pathname}${cdn.signingSecret}`)
      .digest('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/g, '');
    assert.notEqual(md5, wrongNoSpaceMd5);
    assert.equal(
      verifyGcoreSecureToken({ encodedPath: parsed.pathname, md5: wrongNoSpaceMd5, expiresSec: exp, secret: cdn.signingSecret, nowMs }).valid,
      false
    );

    assert.equal(
      verifyGcoreSecureToken({ encodedPath: parsed.pathname, md5, expiresSec: exp, secret: cdn.signingSecret, nowMs }).valid,
      true
    );
    // Expired token rejected
    assert.equal(
      verifyGcoreSecureToken({ encodedPath: parsed.pathname, md5, expiresSec: exp, secret: cdn.signingSecret, nowMs: nowMs + 400_000 }).valid,
      false
    );
    // Tampered path rejected
    assert.equal(
      verifyGcoreSecureToken({ encodedPath: '/audio/s1/ep-2.mp3', md5, expiresSec: exp, secret: cdn.signingSecret, nowMs }).valid,
      false
    );
  });
});

describe('usageTracker', () => {
  it('emits 70%, 85%, and 95% warnings and activates hard limits cleanly', () => {
    assert.equal(evaluateAlertLevel(69.9), 'ok');
    assert.equal(evaluateAlertLevel(70), 'warning_70');
    assert.equal(evaluateAlertLevel(85), 'warning_85');
    assert.equal(evaluateAlertLevel(95), 'critical_95');

    const summary = evaluateStorageUsage(
      {
        storageUsedBytes: 9.6 * 1024 * 1024 * 1024,
        dailyOriginBandwidthBytes: 860 * 1024 * 1024,
        dailyClassBOps: 1800,
        dailyClassCOps: 200,
        monthlyCdnBandwidthBytes: 100 * 1024 * 1024 * 1024,
        monthlyCdnRequests: 5000,
        monthlyCacheHits: 450,
        monthlyCacheMisses: 50,
        hasDatabaseTelemetry: true,
      },
      DEFAULT_FREE_PLAN_LIMITS
    );

    assert.equal(summary.cacheHitRatioPercent, 90);
    assert.equal(summary.hardLimitBlocked.uploadsBlocked, true);
    assert.equal(summary.hardLimitBlocked.originEgressBlocked, false);
    assert.equal(summary.warnings.length, 3); // storage 95%, origin 85%, class B 70%
  });
});

describe('migrateMedia', () => {
  it('supports dry-run, copy + integrity verify, resume skipping, and never deletes source files', async () => {
    const ep1Key = 'Dhruv-Tales/dhruv-studio_48291037564/story-one_k7m4p9q2/ep-1/audio/ep-1-v1.mp3';
    const ep2Key = 'Dhruv-Tales/dhruv-studio_48291037564/story-one_k7m4p9q2/ep-2/video/ep-2-v1.mp4';
    const srcStore = new Map<string, Uint8Array>([
      [ep1Key, new Uint8Array([0x49, 0x44, 0x33, 0x04, 0x11, 0x22])],
      [ep2Key, new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70])],
    ]);
    const dstStore = new Map<string, Uint8Array>();
    let deleteCalled = false;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'DELETE') {
        deleteCalled = true;
        return new Response(null, { status: 204 });
      }
      const isSrc = url.host.includes('backblazeb2');
      const store = isSrc ? srcStore : dstStore;

      if (url.searchParams.get('list-type') === '2') {
        const items = Array.from(store.entries())
          .map(
            ([k, v]) =>
              `<Contents><Key>${k}</Key><Size>${v.byteLength}</Size><ETag>"etag-${k}"</ETag></Contents>`
          )
          .join('');
        return new Response(
          `<ListBucketResult><IsTruncated>false</IsTruncated>${items}</ListBucketResult>`,
          { status: 200, headers: { 'content-type': 'application/xml' } }
        );
      }

      const key = url.pathname.split('/').slice(2).join('/');
      if (method === 'HEAD') {
        const bytes = store.get(key);
        if (!bytes) return new Response(null, { status: 404 });
        return new Response(null, {
          status: 200,
          headers: { 'content-length': String(bytes.byteLength), etag: `"etag-${key}"` },
        });
      }
      if (method === 'GET') {
        const bytes = store.get(key);
        if (!bytes) return new Response(null, { status: 404 });
        return new Response(bytes.slice().buffer, {
          status: 200,
          headers: { 'content-type': key.endsWith('.mp4') ? 'video/mp4' : 'audio/mpeg' },
        });
      }
      if (method === 'PUT') {
        const body = init?.body as ArrayBuffer;
        store.set(key, new Uint8Array(body.slice(0)));
        return new Response(null, { status: 200, headers: { etag: `"etag-${key}"` } });
      }
      return new Response(null, { status: 405 });
    };

    const sourceConfig = resolveStorageConfig({
      STORAGE_PROVIDER: 'backblaze',
      STORAGE_ENDPOINT: 'https://s3.us-west-004.backblazeb2.com',
      STORAGE_REGION: 'us-west-004',
      STORAGE_BUCKET: 'old-b2',
      STORAGE_ACCESS_KEY: 'src-key-12345',
      STORAGE_SECRET_KEY: 'src-secret-12345',
    });
    const destinationConfig = resolveStorageConfig({
      STORAGE_PROVIDER: 'r2',
      STORAGE_ENDPOINT: 'https://acct.r2.cloudflarestorage.com',
      STORAGE_REGION: 'auto',
      STORAGE_BUCKET: 'new-r2',
      STORAGE_ACCESS_KEY: 'dst-key-12345',
      STORAGE_SECRET_KEY: 'dst-secret-12345',
    });

    // 1. Dry run must not write anything
    const dry = await migrateMedia({ sourceConfig, destinationConfig, dryRun: true, fetchFn: mockFetch });
    assert.equal(dry.wouldCopyCount, 2);
    assert.equal(dstStore.size, 0);
    assert.equal(dry.deletedSourceObjects, false);

    // 2. Live migration copies and verifies both objects
    const live = await migrateMedia({ sourceConfig, destinationConfig, dryRun: false, fetchFn: mockFetch });
    assert.equal(live.copiedCount, 2);
    assert.equal(live.verifiedCount, 2);
    assert.equal(live.failedCount, 0);
    assert.equal(live.readyToSwitchConfig, true);
    assert.equal(dstStore.size, 2);
    assert.equal(srcStore.size, 2);
    assert.equal(deleteCalled, false);

    // 3. Re-running with checkpoint skips already migrated keys
    const resumed = await migrateMedia({
      sourceConfig,
      destinationConfig,
      dryRun: false,
      alreadyMigratedKeys: [ep1Key],
      fetchFn: mockFetch,
    });
    assert.equal(resumed.copiedCount, 0);
    assert.equal(resumed.skippedCount, 2);
  });
});

describe('storage 403 diagnostics & Content-Range parsing', () => {
  it('parses total byte size accurately from HTTP Content-Range headers', () => {
    assert.equal(parseContentRangeTotalSize('bytes 0-63/1048576'), 1048576);
    assert.equal(parseContentRangeTotalSize('bytes 0-12/13'), 13);
    assert.equal(parseContentRangeTotalSize('bytes */0'), 0);
    assert.equal(parseContentRangeTotalSize('invalid'), null);
    assert.equal(parseContentRangeTotalSize(null), null);
  });

  it('masks key-like quoted tokens in S3 XML errors and surfaces actionable hints', () => {
    const xml =
      '<Error><Code>InvalidAccessKeyId</Code><Message>The key &apos;0050000000000000000000000&apos; is not valid</Message></Error>';
    const parsed = parseS3ErrorXml(xml);
    assert.equal(parsed.code, 'InvalidAccessKeyId');
    assert.equal(parsed.message.includes('0050000000000000000000000'), false);
    assert.match(parsed.message, /'\*\*\*'/);

    const keyMsg = formatStorageHttpError('Upload verification request', 'backblaze', 403, xml);
    assert.match(keyMsg, /Master Application Key/i);

    const accessXml = '<Error><Code>AccessDenied</Code><Message>Unauthorized</Message></Error>';
    const accessMsg = formatStorageHttpError('HEAD metadata request', 'backblaze', 403, accessXml);
    assert.match(accessMsg, /readFiles/);
  });

  it('probes GET bytes=0-0 when HEAD returns 403 so Backblaze XML details are not lost', async () => {
    const calls: string[] = [];
    const mockFetch: typeof fetch = async (_url, init) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      calls.push(method);
      if (method === 'HEAD') {
        return new Response(null, { status: 403 });
      }
      return new Response(
        '<Error><Code>AccessDenied</Code><Message>Missing readFiles capability</Message></Error>',
        { status: 403, headers: { 'Content-Type': 'application/xml' } }
      );
    };

    const config = resolveStorageConfig({
      STORAGE_PROVIDER: 'backblaze',
      STORAGE_ENDPOINT: 'https://s3.us-east-005.backblazeb2.com',
      STORAGE_REGION: 'us-east-005',
      STORAGE_BUCKET: 'dhruv-tales-media-2026',
      STORAGE_ACCESS_KEY: '005testkey12345',
      STORAGE_SECRET_KEY: 'testsecret123456',
    });

    await assert.rejects(
      () =>
        getMediaMetadata({
          objectPath: 'Dhruv-Tales/dhruv-studio_48291037564/story-one_k7m4p9q2/ep-1/audio/ep-1-v1.mp3',
          config,
          fetchFn: mockFetch,
        }),
      /AccessDenied.*readFiles/i
    );
    assert.deepEqual(calls, ['HEAD', 'GET']);
  });
});

describe('presigned GET/HEAD Range fix & bounded HTTP 200 verification', () => {
  const b2Config = resolveStorageConfig({
    STORAGE_PROVIDER: 'backblaze',
    STORAGE_ENDPOINT: 'https://s3.us-east-005.backblazeb2.com',
    STORAGE_REGION: 'us-east-005',
    STORAGE_BUCKET: 'dhruv-tales-media-2026',
    STORAGE_ACCESS_KEY: '005testkey12345',
    STORAGE_SECRET_KEY: 'testsecret123456',
    STORAGE_FORCE_PATH_STYLE: 'true',
  });

  it('excludes Range from X-Amz-SignedHeaders on presigned GET and sends Range separately with cache no-store', async () => {
    let capturedUrl = '';
    let capturedRange: string | null = null;
    let capturedCache: RequestCache | undefined;

    const mockFetch: typeof fetch = async (input, init) => {
      capturedUrl = String(input);
      const headers = new Headers(init?.headers);
      capturedRange = headers.get('range');
      capturedCache = init?.cache;
      return new Response(new Uint8Array([0x49, 0x44, 0x33, 0x04]), {
        status: 206,
        headers: { 'content-range': 'bytes 0-3/1024', 'content-type': 'audio/mpeg' },
      });
    };

    const res = await fetchMediaRange({
      objectPath: 'Dhruv-Tales/dhruv-studio_48291037564/story-one_k7m4p9q2/ep-1/audio/ep-1-v1.mp3',
      rangeHeader: 'bytes=0-63',
      method: 'GET',
      cache: 'no-store',
      config: b2Config,
      fetchFn: mockFetch,
    });

    assert.equal(res.status, 206);
    const parsed = new URL(capturedUrl);
    assert.equal(parsed.searchParams.get('X-Amz-SignedHeaders'), 'host');
    assert.equal(parsed.searchParams.get('X-Amz-SignedHeaders')?.includes('range'), false);
    assert.equal(parsed.searchParams.get('X-Amz-Algorithm'), 'AWS4-HMAC-SHA256');
    assert.equal(capturedRange, 'bytes=0-63');
    assert.equal(capturedCache, 'no-store');
  });

  it('uses host-only presigned HEAD for getMediaMetadata and host-only presigned GET for 403 diagnostic probe', async () => {
    const captured: Array<{ method: string; signedHeaders: string | null; range: string | null; cache?: RequestCache }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const method = (init?.method ?? 'GET').toUpperCase();
      const headers = new Headers(init?.headers);
      captured.push({
        method,
        signedHeaders: url.searchParams.get('X-Amz-SignedHeaders'),
        range: headers.get('range'),
        cache: init?.cache,
      });
      if (method === 'HEAD') return new Response(null, { status: 403 });
      return new Response('<Error><Code>AccessDenied</Code><Message>No read</Message></Error>', { status: 403 });
    };

    await assert.rejects(() =>
      getMediaMetadata({
        objectPath: 'Dhruv-Tales/dhruv-studio_48291037564/story-one_k7m4p9q2/ep-1/video/ep-1-v1.mp4',
        config: b2Config,
        fetchFn: mockFetch,
      })
    );

    assert.equal(captured.length, 2);
    assert.deepEqual(captured[0], { method: 'HEAD', signedHeaders: 'host', range: null, cache: 'no-store' });
    assert.deepEqual(captured[1], { method: 'GET', signedHeaders: 'host', range: 'bytes=0-0', cache: 'no-store' });
  });

  it('limits HTTP 200 stream reading to 64 bytes and cancels remaining stream immediately', async () => {
    let chunksPulled = 0;
    let cancelled = false;
    const hugeStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled++;
        const chunk = new Uint8Array(64).fill(0x41);
        if (chunksPulled === 1) {
          chunk[0] = 0x49;
          chunk[1] = 0x44;
          chunk[2] = 0x33;
          chunk[3] = 0x04;
        }
        controller.enqueue(chunk);
        if (chunksPulled >= 1000) controller.close();
      },
      cancel() {
        cancelled = true;
      },
    });

    const response = new Response(hugeStream, {
      status: 200,
      headers: { 'content-length': '64000', 'content-type': 'audio/mpeg' },
    });

    const prefix = await readBoundedPrefixBytes(response, 64);
    assert.equal(prefix.byteLength, 64);
    assert.equal(prefix[0], 0x49);
    assert.equal(prefix[1], 0x44);
    assert.equal(prefix[2], 0x33);
    assert.equal(cancelled, true);
    assert.equal(chunksPulled <= 2, true);
  });

  it('preserves existing presigned PUT uploads with content-type signed', async () => {
    const grant = await generateUploadUrl({
      objectPath: 'Dhruv-Tales/dhruv-studio_48291037564/story-one_k7m4p9q2/ep-1/video/ep-1-v1.mp4',
      contentType: 'video/mp4',
      config: b2Config,
    });
    const parsed = new URL(grant.uploadUrl);
    assert.equal(parsed.searchParams.get('X-Amz-SignedHeaders'), 'content-type;host');
    assert.equal(grant.headers['Content-Type'], 'video/mp4');
    assert.equal(grant.method, 'PUT');
  });

  it('handles confirm-upload (HTTP 206 & HTTP 200 bounded) and stream seeking via handleStorageApiRequest', async () => {
    const originalFetch = globalThis.fetch;
    const creatorUid = '11111111-1111-4111-8111-111111111111';
    const mp3Header = new Uint8Array(64);
    mp3Header[0] = 0x49;
    mp3Header[1] = 0x44;
    mp3Header[2] = 0x33;
    mp3Header[3] = 0x04;

    let originMode: '206' | '200' = '206';
    let lastOriginSignedHeaders: string | null = null;
    let lastOriginRange: string | null = null;
    let origin200Cancelled = false;

    globalThis.fetch = (async (input, init) => {
      const url = new URL(String(input));
      if (url.hostname === 'mock.supabase.co') {
        if (url.pathname === '/auth/v1/user') {
          return new Response(JSON.stringify({ id: creatorUid, email: 'creator@example.com' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (url.pathname === '/rest/v1/profiles') {
          return new Response(
            JSON.stringify([{ id: creatorUid, email: 'creator@example.com', role: 'admin', banned: false, is_disabled: false }]),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        if (url.pathname === '/rest/v1/sessions') {
          return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (url.pathname === '/rest/v1/stories') {
          return new Response(
            JSON.stringify([{ id: 'story-1', creator_owner_uid: creatorUid }]),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        if (url.pathname === '/rest/v1/storage_objects') {
          return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (url.pathname === '/rest/v1/rpc/confirm_storage_object_upload') {
          const body = JSON.parse(String(init?.body ?? '{}')) as { p_object_path: string; p_version: number };
          return new Response(
            JSON.stringify({
              ok: true,
              outcome: 'confirmed',
              idempotent: false,
              objectPath: body.p_object_path,
              activeObjectPath: body.p_object_path,
              version: body.p_version,
              status: 'active',
              supersededCount: 0,
              mediaRefSynced: false,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } });
      }

      if (url.hostname === 's3.us-east-005.backblazeb2.com') {
        lastOriginSignedHeaders = url.searchParams.get('X-Amz-SignedHeaders');
        lastOriginRange = new Headers(init?.headers).get('range');
        if (originMode === '200') {
          let pulls = 0;
          const stream = new ReadableStream<Uint8Array>({
            pull(controller) {
              pulls++;
              controller.enqueue(pulls === 1 ? mp3Header : new Uint8Array(64).fill(0x22));
              if (pulls >= 50) controller.close();
            },
            cancel() {
              origin200Cancelled = true;
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { 'content-length': '5242880', 'content-type': 'audio/mpeg', etag: '"etag-200"' },
          });
        }

        if (lastOriginRange === 'bytes=100-199') {
          return new Response(new Uint8Array(100).fill(0x55), {
            status: 206,
            headers: {
              'content-range': 'bytes 100-199/2048',
              'content-length': '100',
              'content-type': 'audio/mpeg',
              etag: '"etag-seek"',
            },
          });
        }

        return new Response(mp3Header, {
          status: 206,
          headers: {
            'content-range': 'bytes 0-63/2048',
            'content-length': '64',
            'content-type': 'audio/mpeg',
            etag: '"etag-206"',
          },
        });
      }

      throw new Error(`Unexpected fetch URL: ${url.toString()}`);
    }) as typeof fetch;

    try {
      const testEnv = {
        SUPABASE_URL: 'https://mock.supabase.co',
        SUPABASE_SERVICE_ROLE_KEY: 'service-role-key-1234567890',
        MEDIA_SIGNING_SECRET: 'media-signing-secret-1234567890',
        STORAGE_PROVIDER: 'backblaze',
        STORAGE_ENDPOINT: 'https://s3.us-east-005.backblazeb2.com',
        STORAGE_REGION: 'us-east-005',
        STORAGE_BUCKET: 'dhruv-tales-media-2026',
        STORAGE_ACCESS_KEY: '005testkey12345',
        STORAGE_SECRET_KEY: 'testsecret123456',
        STORAGE_FORCE_PATH_STYLE: 'true',
      };

      // A) confirm-upload HTTP 206 verification
      const confirm206 = await handleStorageApiRequest(
        'confirm-upload',
        new Request('https://tales.example.com/api/storage/confirm-upload', {
          method: 'POST',
          headers: {
            Authorization: 'Bearer mock-jwt',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            storyId: 'story-1',
            episodeId: 'ep-1',
            objectPath: 'Dhruv-Tales/dhruv-studio_48291037564/story-one_k7m4p9q2/ep-1/audio/ep-1-v1.mp3',
          }),
        }),
        new URL('https://tales.example.com/api/storage/confirm-upload'),
        testEnv,
        {}
      );
      assert.equal(confirm206.status, 200);
      const confirm206Body = (await confirm206.json()) as { ok: boolean; sizeBytes: number; detectedFormat: string };
      assert.equal(confirm206Body.ok, true);
      assert.equal(confirm206Body.sizeBytes, 2048);
      assert.equal(confirm206Body.detectedFormat, 'mp3-id3');
      assert.equal(lastOriginSignedHeaders, 'host');
      assert.equal(lastOriginRange, 'bytes=0-63');

      // B) confirm-upload HTTP 200 fallback cancels remaining stream safely
      originMode = '200';
      const confirm200 = await handleStorageApiRequest(
        'confirm-upload',
        new Request('https://tales.example.com/api/storage/confirm-upload', {
          method: 'POST',
          headers: {
            Authorization: 'Bearer mock-jwt',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            storyId: 'story-1',
            episodeId: 'ep-1',
            objectPath: 'Dhruv-Tales/dhruv-studio_48291037564/story-one_k7m4p9q2/ep-1/audio/ep-1-v2.mp3',
          }),
        }),
        new URL('https://tales.example.com/api/storage/confirm-upload'),
        testEnv,
        {}
      );
      assert.equal(confirm200.status, 200);
      const confirm200Body = (await confirm200.json()) as { ok: boolean; sizeBytes: number };
      assert.equal(confirm200Body.ok, true);
      assert.equal(confirm200Body.sizeBytes, 5242880);
      assert.equal(origin200Cancelled, true);
      assert.equal(lastOriginSignedHeaders, 'host');

      // C) Audio/video seeking via /api/storage/stream with Range: bytes=100-199
      originMode = '206';
      const previewUrlRes = await handleStorageApiRequest(
        'playback-url',
        new Request('https://tales.example.com/api/storage/playback-url', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ objectPath: 'Dhruv-Tales/dhruv-studio_48291037564/story-one_k7m4p9q2/ep-1/demo/ep-1-demo-v1.mp3' }),
        }),
        new URL('https://tales.example.com/api/storage/playback-url'),
        testEnv,
        {}
      );
      assert.equal(previewUrlRes.status, 200);
      const previewBody = (await previewUrlRes.json()) as { url: string };
      const streamUrl = new URL(previewBody.url, 'https://tales.example.com');

      const seekRes = await handleStorageApiRequest(
        'stream',
        new Request(streamUrl.toString(), {
          method: 'GET',
          headers: { Range: 'bytes=100-199' },
        }),
        streamUrl,
        testEnv,
        {}
      );
      assert.equal(seekRes.status, 206);
      assert.equal(seekRes.headers.get('content-range'), 'bytes 100-199/2048');
      assert.equal(seekRes.headers.get('accept-ranges'), 'bytes');
      assert.equal(lastOriginSignedHeaders, 'host');
      assert.equal(lastOriginRange, 'bytes=100-199');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});


