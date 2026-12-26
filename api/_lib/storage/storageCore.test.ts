import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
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
import {
  formatStorageHttpError,
  getMediaMetadata,
  migrateMedia,
  parseContentRangeTotalSize,
  parseS3ErrorXml,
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
  it('accepts valid relative paths and rejects URLs, traversal, and unknown roots', () => {
    assert.equal(isValidRelativeObjectPath('audio/story-1/ep-1-v123.mp3'), true);
    assert.equal(isValidRelativeObjectPath('video/story-1/ep-2.mp4'), true);
    assert.equal(isValidRelativeObjectPath('thumbnails/story-1/cover.webp'), true);
    assert.equal(isValidRelativeObjectPath('trailers/story-1/intro.mp4'), true);
    assert.equal(isValidRelativeObjectPath('demos/story-1/ep1.mp3'), true);

    assert.equal(isValidRelativeObjectPath('https://cdn.example.com/audio/a.mp3'), false);
    assert.equal(isValidRelativeObjectPath('/audio/story-1/ep-1.mp3'), false);
    assert.equal(isValidRelativeObjectPath('audio/../secret/key.mp3'), false);
    assert.equal(isValidRelativeObjectPath('audio/story-1/ep-1.mp3?token=1'), false);
    assert.equal(isValidRelativeObjectPath('private/story-1/ep-1.mp3'), false);
  });

  it('supports MP3, AAC, M4A, MP4, WebM and blocks disallowed extensions', () => {
    assert.equal(resolveAllowedMediaFormat({ fileName: 'ep.mp3', mimeType: 'audio/mpeg' })?.ext, 'mp3');
    assert.equal(resolveAllowedMediaFormat({ fileName: 'ep.aac', mimeType: 'audio/aac' })?.ext, 'aac');
    assert.equal(resolveAllowedMediaFormat({ fileName: 'ep.m4a', mimeType: 'audio/x-m4a' })?.ext, 'm4a');
    assert.equal(resolveAllowedMediaFormat({ fileName: 'ep.mp4', mimeType: 'video/mp4' })?.ext, 'mp4');
    assert.equal(resolveAllowedMediaFormat({ fileName: 'ep.webm', mimeType: 'video/webm' })?.ext, 'webm');
    assert.equal(resolveAllowedMediaFormat({ fileName: 'bad.exe', mimeType: 'application/octet-stream' }), null);
  });

  it('generates unique versioned relative paths without provider domains', () => {
    const p1 = generateVersionedObjectPath({ category: 'audio', storyId: 'Story One!', episodeId: 'ep-1', ext: 'mp3', nowMs: 1_700_000_000_000, suffix: 'aaa111' });
    const p2 = generateVersionedObjectPath({ category: 'audio', storyId: 'Story One!', episodeId: 'ep-1', ext: 'mp3', nowMs: 1_700_000_000_000, suffix: 'bbb222' });
    assert.match(p1, /^audio\/story-one\/ep-1-v[a-z0-9]+-aaa111\.mp3$/);
    assert.notEqual(p1, p2);
    assert.equal(isValidRelativeObjectPath(p1), true);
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
    const srcStore = new Map<string, Uint8Array>([
      ['audio/s1/ep-1.mp3', new Uint8Array([0x49, 0x44, 0x33, 0x04, 0x11, 0x22])],
      ['video/s1/ep-2.mp4', new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70])],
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
      alreadyMigratedKeys: ['audio/s1/ep-1.mp3'],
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
          objectPath: 'audio/story-1/ep-1.mp3',
          config,
          fetchFn: mockFetch,
        }),
      /AccessDenied.*readFiles/i
    );
    assert.deepEqual(calls, ['HEAD', 'GET']);
  });
});

