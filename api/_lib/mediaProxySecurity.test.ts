import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isDirectBrowserDownloadRequest,
  isSafePublicMediaUrl,
  sanitizeMediaContentType,
  validateRangeHeader,
} from './mediaProxySecurity.js';
import { createProxyStreamToken, verifyProxyStreamToken } from './proxyToken.js';

test('isSafePublicMediaUrl blocks SSRF targets (localhost, metadata, RFC-1918, non-HTTPS) and allows public HTTPS', () => {
  assert.equal(isSafePublicMediaUrl('https://cdn.example.com/stories/ep1.wav').ok, true);
  assert.equal(isSafePublicMediaUrl('http://cdn.example.com/stories/ep1.mp3').ok, false);
  assert.equal(isSafePublicMediaUrl('https://127.0.0.1/secret').ok, false);
  assert.equal(isSafePublicMediaUrl('https://localhost:3000/api/health').ok, false);
  assert.equal(isSafePublicMediaUrl('https://169.254.169.254/latest/meta-data/').ok, false);
  assert.equal(isSafePublicMediaUrl('https://metadata.google.internal/computeMetadata/v1/').ok, false);
  assert.equal(isSafePublicMediaUrl('https://10.0.0.5/audio.mp3').ok, false);
  assert.equal(isSafePublicMediaUrl('https://192.168.1.10/video.mp4').ok, false);
  assert.equal(isSafePublicMediaUrl('https://[::1]/audio.mp3').ok, false);
  assert.equal(isSafePublicMediaUrl('https://user:pass@cdn.example.com/ep1.mp3').ok, false);
});

test('isDirectBrowserDownloadRequest blocks document navigation and external hotlinks while allowing in-app audio/video', () => {
  assert.equal(
    isDirectBrowserDownloadRequest({
      secFetchDest: 'document',
      secFetchMode: 'navigate',
      host: 'tales.dhruvtales.workers.dev',
    }),
    true
  );
  assert.equal(
    isDirectBrowserDownloadRequest({
      secFetchDest: 'audio',
      secFetchMode: 'no-cors',
      referer: 'https://tales.dhruvtales.workers.dev/story/story-trinetra',
      host: 'tales.dhruvtales.workers.dev',
    }),
    false
  );
  assert.equal(
    isDirectBrowserDownloadRequest({
      secFetchDest: 'audio',
      secFetchMode: 'no-cors',
      referer: 'https://evil-scraper.example.com/steal',
      host: 'tales.dhruvtales.workers.dev',
    }),
    true
  );
});


test('validateRangeHeader and sanitizeMediaContentType handle all audio/video formats cleanly', () => {
  assert.equal(validateRangeHeader('bytes=0-1023'), 'bytes=0-1023');
  assert.equal(validateRangeHeader('bytes=1024-'), 'bytes=1024-');
  assert.equal(validateRangeHeader('bytes=0-10, 20-30'), null);
  assert.equal(validateRangeHeader('invalid'), null);

  assert.equal(sanitizeMediaContentType('audio/wav; charset=binary', 'audio'), 'audio/wav');
  assert.equal(sanitizeMediaContentType('application/octet-stream', 'audio', 'ep1.flac'), 'audio/flac');
  assert.equal(sanitizeMediaContentType('application/octet-stream', 'video', 'ep1.webm'), 'video/webm');
  assert.equal(sanitizeMediaContentType('text/html', 'audio'), 'audio/mpeg');
});

test('createProxyStreamToken encrypts target URL with AES-256-GCM and rejects tampering', () => {
  const targetUrl = 'https://cdn.example.com/audio/story-1/ep-1.mp3';
  const { token } = createProxyStreamToken({ kind: 'url', target: targetUrl, format: 'audio' });
  assert.ok(token.startsWith('v1.'));
  assert.equal(token.includes('cdn.example.com'), false);

  const rawDecoded = Buffer.from(token.slice(3), 'base64url').toString('utf8');
  assert.equal(rawDecoded.includes('cdn.example.com'), false);
  assert.equal(rawDecoded.includes('"url"'), false);

  const verified = verifyProxyStreamToken(token);
  assert.equal(verified.valid, true);
  if (verified.valid) {
    assert.equal(verified.payload.kind, 'url');
    assert.equal(verified.payload.target, targetUrl);
    assert.equal(verified.payload.format, 'audio');
  }

  // Ensure the negative fixture has different decoded bytes on every run.
  const edited = Buffer.from(token.slice(3), 'base64url');
  edited[edited.length - 1] ^= 1;
  const tampered = 'v1.' + edited.toString('base64url');
  assert.notEqual(tampered, token);
  assert.equal(verifyProxyStreamToken(tampered).valid, false);
});
