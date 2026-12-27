import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { DEFAULT_AVATARS, isDefaultAvatarSrc } from '../data/defaultAvatars.js';
import {
  AVATAR_MAX_BYTES,
  AVATAR_MIN_PX,
  clampAvatarOffset,
  computeMinCoverScale,
  isSafeAvatarUrl,
  validateAvatarDimensions,
  validateAvatarFile,
} from './avatarCrop.js';

describe('default 40 avatars catalog', () => {
  it('contains exactly 40 unique attached avatar assets that exist on disk', () => {
    assert.equal(DEFAULT_AVATARS.length, 40);
    const ids = new Set(DEFAULT_AVATARS.map((a) => a.id));
    const srcs = new Set(DEFAULT_AVATARS.map((a) => a.src));
    assert.equal(ids.size, 40);
    assert.equal(srcs.size, 40);

    for (const avatar of DEFAULT_AVATARS) {
      assert.ok(avatar.src.startsWith('/assets/aistudio/'), `Expected /assets/aistudio/ prefix: ${avatar.src}`);
      assert.equal(isDefaultAvatarSrc(avatar.src), true);
      const diskPath = path.join(process.cwd(), 'public', avatar.src);
      assert.equal(fs.existsSync(diskPath), true, `Missing avatar file on disk: ${diskPath}`);
    }
    assert.equal(isDefaultAvatarSrc('/assets/aistudio/nonexistent.png'), false);
  });
});

describe('custom avatar validation & circular crop geometry', () => {
  it('accepts JPG, JPEG, PNG, WebP up to 5 MB and rejects invalid types or oversize files', () => {
    assert.equal(validateAvatarFile({ name: 'pic.jpg', type: 'image/jpeg', size: 120_000 }).valid, true);
    assert.equal(validateAvatarFile({ name: 'pic.jpeg', type: 'image/jpeg', size: AVATAR_MAX_BYTES }).valid, true);
    assert.equal(validateAvatarFile({ name: 'pic.png', type: 'image/png', size: 500_000 }).valid, true);
    assert.equal(validateAvatarFile({ name: 'pic.webp', type: 'image/webp', size: 50_000 }).valid, true);

    assert.equal(validateAvatarFile({ name: 'pic.gif', type: 'image/gif', size: 50_000 }).valid, false);
    assert.equal(validateAvatarFile({ name: 'pic.svg', type: 'image/svg+xml', size: 5_000 }).valid, false);
    assert.equal(validateAvatarFile({ name: 'huge.png', type: 'image/png', size: AVATAR_MAX_BYTES + 1 }).valid, false);
    assert.equal(validateAvatarFile({ name: 'empty.jpg', type: 'image/jpeg', size: 0 }).valid, false);
  });

  it('enforces minimum 288x288 pixel dimensions', () => {
    assert.equal(validateAvatarDimensions(AVATAR_MIN_PX, AVATAR_MIN_PX).valid, true);
    assert.equal(validateAvatarDimensions(1024, 768).valid, true);
    assert.equal(validateAvatarDimensions(287, 500).valid, false);
    assert.equal(validateAvatarDimensions(500, 200).valid, false);
  });

  it('computes cover scale with zero empty space across aspect ratios and rotations', () => {
    // 1000x500 landscape in 240px viewport at 0 deg needs 240/500 = 0.48
    const land0 = computeMinCoverScale(1000, 500, 240, 0);
    assert.ok(Math.abs(land0 - 0.48) < 1e-6);

    // 500x1000 portrait in 240px viewport at 90 deg rotates cleanly
    const port90 = computeMinCoverScale(500, 1000, 240, 90);
    assert.ok(Math.abs(port90 - 0.48) < 1e-6);

    // 45 deg rotation requires sqrt(2) factor to prevent any empty corners
    const sq45 = computeMinCoverScale(500, 500, 240, 45);
    assert.ok(sq45 > (240 / 500) * 1.41);
  });

  it('clamps pan offsets strictly so dragging never exposes empty space', () => {
    // Square image at min cover scale (zoom = 1) has zero pan slack
    const minScale = computeMinCoverScale(600, 600, 240, 0);
    const clamped0 = clampAvatarOffset(100, -80, 600, 600, 240, minScale, 0);
    assert.ok(Math.abs(clamped0.x) < 1e-6);
    assert.ok(Math.abs(clamped0.y) < 1e-6);

    // Landscape 1200x600 at min cover scale allows horizontal pan up to 120px, zero vertical pan
    const landMin = computeMinCoverScale(1200, 600, 240, 0);
    const clampedLand = clampAvatarOffset(500, 90, 1200, 600, 240, landMin, 0);
    assert.ok(Math.abs(clampedLand.x - 120) < 1e-4);
    assert.ok(Math.abs(clampedLand.y) < 1e-4);
  });

  it('validates safe avatar URLs allowing /assets/ and compact WebP data URLs only', () => {
    assert.equal(isSafeAvatarUrl('/assets/aistudio/Male-1-Child-Tone01_380e99b7.png'), true);
    assert.equal(isSafeAvatarUrl('data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA='), true);
    assert.equal(isSafeAvatarUrl('https://cdn.example.com/avatar.webp'), true);
    assert.equal(isSafeAvatarUrl('javascript:alert(1)'), false);
    assert.equal(isSafeAvatarUrl('data:image/svg+xml;base64,PHN2Zz4='), false);
    assert.equal(isSafeAvatarUrl('/assets/../etc/passwd'), false);
    assert.equal(isSafeAvatarUrl('https://lh3.googleusercontent.com/abc'), false);
  });
});
