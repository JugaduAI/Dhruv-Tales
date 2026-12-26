import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildAdminFolderName,
  buildCreatorFolderName,
  buildStructuredStoragePath,
  computeNextAssetVersion,
  containsEmoji,
  DUPLICATE_CREATOR_ERROR,
  formatCreatorHandle,
  generateStoryFolderId,
  generateUserCode,
  isFreePreviewStoragePath,
  isValidStoryFolderId,
  isValidUserCode,
  normalizeCreatorIdentity,
  normalizeHandleForCompare,
  parseStructuredStoragePath,
  SOFT_DELETE_TAG,
  toSafeAsciiSlug,
  validateNoEmoji,
} from './identityRules.js';

describe('11-digit User ID rules', () => {
  it('validates 11-digit codes that do not start with 0 and are not all identical', () => {
    assert.equal(isValidUserCode('48291037564'), true);
    assert.equal(isValidUserCode('10000000000'), true);
    assert.equal(isValidUserCode('99999999998'), true);

    assert.equal(isValidUserCode('08291037564'), false); // starts with 0
    assert.equal(isValidUserCode('11111111111'), false); // all identical
    assert.equal(isValidUserCode('99999999999'), false); // all identical
    assert.equal(isValidUserCode('1234567890'), false); // 10 digits
    assert.equal(isValidUserCode('123456789012'), false); // 12 digits
    assert.equal(isValidUserCode('4829103756a'), false); // non-digit
  });

  it('generates 100 random user codes all satisfying format rules', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 100; i++) {
      const code = generateUserCode();
      assert.equal(isValidUserCode(code), true, `Invalid generated userCode: ${code}`);
      seen.add(code);
    }
    assert.ok(seen.size >= 95, 'Generated IDs must be strongly randomized');
  });
});

describe('Emoji blocking & uniqueness normalization', () => {
  it('blocks emojis in studio names, handles, and story titles', () => {
    assert.equal(containsEmoji('Dhruv Studio'), false);
    assert.equal(containsEmoji('महाभारत कथा'), false);
    assert.equal(containsEmoji('Dhruv Studio 🔥'), true);
    assert.equal(containsEmoji('Story 🎧 Tales'), true);
    assert.equal(containsEmoji('India 🇮🇳'), true);
    assert.equal(validateNoEmoji('Dhruv ✨', 'Studio Name').valid, false);
    assert.equal(validateNoEmoji('Dhruv Studio', 'Studio Name').valid, true);
  });

  it('normalizes creator names and handles case-insensitively with exact duplicate message', () => {
    assert.equal(normalizeCreatorIdentity('  Dhruv   Studio '), 'dhruv studio');
    assert.equal(normalizeCreatorIdentity('dhruv studio'), 'dhruv studio');
    assert.equal(normalizeHandleForCompare('@DhruvTales'), '@dhruvtales');
    assert.equal(normalizeHandleForCompare('dhruvtales'), '@dhruvtales');
    assert.equal(formatCreatorHandle('Dhruv Tales!'), '@dhruvtales');
    assert.equal(DUPLICATE_CREATOR_ERROR, 'This username or name already exists.');
    assert.equal(SOFT_DELETE_TAG, '_dot');
  });

  it('produces clean ASCII slugs even for Hindi or punctuated titles', () => {
    assert.equal(toSafeAsciiSlug('The Great Mahabharat!!', 'story'), 'the-great-mahabharat');
    assert.equal(toSafeAsciiSlug('महाभारत कथा', 'story'), 'story');
  });
});

describe('Dhruv-Tales structured Backblaze B2 folder paths', () => {
  it('builds exact creator/admin folder names and immutable story folder IDs', () => {
    assert.equal(buildCreatorFolderName('Dhruv Studio', '48291037564'), 'dhruv-studio_48291037564');
    assert.equal(buildAdminFolderName('48291037564'), 'admin_48291037564');
    const fid = generateStoryFolderId();
    assert.equal(isValidStoryFolderId(fid), true);
  });

  it('builds and parses cover, story-level trailer, audio, video, and demo paths cleanly', () => {
    const cover = buildStructuredStoragePath({
      creatorFolder: 'dhruv-studio_48291037564',
      storyTitleOrSlug: 'Mahabharat',
      storyFolderId: 'k7m4p9q2',
      purpose: 'cover',
      version: 1,
      ext: 'webp',
    });
    assert.equal(cover, 'Dhruv-Tales/dhruv-studio_48291037564/mahabharat_k7m4p9q2/cover/cover-v1.webp');
    assert.equal(isFreePreviewStoragePath(cover), true);

    const trailer = buildStructuredStoragePath({
      creatorFolder: 'dhruv-studio_48291037564',
      storyTitleOrSlug: 'Mahabharat',
      storyFolderId: 'k7m4p9q2',
      purpose: 'trailer',
      version: 1,
      ext: 'mp4',
    });
    assert.equal(
      trailer,
      'Dhruv-Tales/dhruv-studio_48291037564/mahabharat_k7m4p9q2/k7m4p9q2_trailer/trailer-v1.mp4'
    );
    assert.equal(isFreePreviewStoragePath(trailer), true);

    const audioV1 = buildStructuredStoragePath({
      creatorFolder: 'dhruv-studio_48291037564',
      storyTitleOrSlug: 'Mahabharat',
      storyFolderId: 'k7m4p9q2',
      purpose: 'audio',
      episodeNumber: 3,
      version: 1,
      ext: 'mp3',
    });
    assert.equal(
      audioV1,
      'Dhruv-Tales/dhruv-studio_48291037564/mahabharat_k7m4p9q2/ep-3/audio/ep-3-v1.mp3'
    );
    assert.equal(isFreePreviewStoragePath(audioV1), false);
    assert.deepEqual(parseStructuredStoragePath(audioV1), {
      creatorFolder: 'dhruv-studio_48291037564',
      storyFolder: 'mahabharat_k7m4p9q2',
      storyFolderId: 'k7m4p9q2',
      purpose: 'audio',
      episodeNumber: 3,
      version: 1,
      ext: 'mp3',
    });

    const demoV2 = buildStructuredStoragePath({
      creatorFolder: 'admin_48291037564',
      storyTitleOrSlug: 'Secret Tale',
      storyFolderId: 'ab12cd34',
      purpose: 'demo',
      episodeNumber: 1,
      version: 2,
      ext: 'mp4',
    });
    assert.equal(
      demoV2,
      'Dhruv-Tales/admin_48291037564/secret-tale_ab12cd34/ep-1/demo/ep-1-demo-v2.mp4'
    );
    assert.equal(isFreePreviewStoragePath(demoV2), true);
  });

  it('increments asset versions safely without reusing old numbers', () => {
    assert.equal(computeNextAssetVersion([]), 1);
    assert.equal(computeNextAssetVersion([1]), 2);
    assert.equal(computeNextAssetVersion([1, 2, 4]), 5);
  });
});
