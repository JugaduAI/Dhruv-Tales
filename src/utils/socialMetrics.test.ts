import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  applyOptimisticStarRating,
  computeAverageStarRating,
  formatFollowerCount,
  isValidStarRating,
} from './socialMetrics.js';

describe('socialMetrics (1–5 star ratings & live follows)', () => {
  it('validates integer 1 to 5 star values strictly', () => {
    for (const s of [1, 2, 3, 4, 5]) {
      assert.equal(isValidStarRating(s), true);
    }
    assert.equal(isValidStarRating(0), false);
    assert.equal(isValidStarRating(6), false);
    assert.equal(isValidStarRating(3.5), false);
    assert.equal(isValidStarRating('5'), false);
    assert.equal(isValidStarRating(null), false);
  });

  it('computes exact arithmetic mean rounded to 1 decimal', () => {
    assert.deepEqual(computeAverageStarRating([]), { average: 0, count: 0 });
    assert.deepEqual(computeAverageStarRating([5]), { average: 5, count: 1 });
    assert.deepEqual(computeAverageStarRating([5, 4, 4]), { average: 4.3, count: 3 });
    assert.deepEqual(computeAverageStarRating([1, 5, 3]), { average: 3, count: 3 });
  });

  it('optimistically inserts, updates, and removes a user rating accurately', () => {
    const first = applyOptimisticStarRating({ average: 0, count: 0, userStars: null }, 5);
    assert.deepEqual(first, { average: 5, count: 1, userStars: 5 });

    const second = applyOptimisticStarRating({ average: 5, count: 1, userStars: null }, 3);
    assert.deepEqual(second, { average: 4, count: 2, userStars: 3 });

    const edited = applyOptimisticStarRating(second, 4);
    assert.deepEqual(edited, { average: 4.5, count: 2, userStars: 4 });

    const removed = applyOptimisticStarRating(edited, null);
    assert.deepEqual(removed, { average: 5, count: 1, userStars: null });
  });

  it('formats follower counts cleanly for English and Hindi', () => {
    assert.equal(formatFollowerCount(0, 'en'), '0 followers');
    assert.equal(formatFollowerCount(1, 'en'), '1 follower');
    assert.equal(formatFollowerCount(42, 'en'), '42 followers');
    assert.equal(formatFollowerCount(1250, 'en'), '1.3K followers');
    assert.equal(formatFollowerCount(2000000, 'en'), '2M followers');
    assert.equal(formatFollowerCount(15, 'hi'), '15 फ़ॉलोअर्स');
  });
});
