import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildEpisodeEngagementKey,
  canWatchRewardedAd,
  DEFAULT_REWARDED_AD_CONFIG,
  evaluateTeaserProgress,
  formatBytesCompact,
  isValidReactionKind,
  sanitizeRewardedAdConfig,
  shouldShowAutoPlayCountdown,
  TEASER_DURATION_SEC,
  validateEpisodeComment,
} from './retentionLogic';

describe('retentionLogic', () => {
  it('evaluates 15-second free teaser countdown accurately', () => {
    assert.equal(TEASER_DURATION_SEC, 15);
    const start = evaluateTeaserProgress(0);
    assert.equal(start.remainingSec, 15);
    assert.equal(start.expired, false);
    assert.equal(start.progressPct, 0);

    const mid = evaluateTeaserProgress(7.2);
    assert.equal(mid.remainingSec, 8);
    assert.equal(mid.expired, false);
    assert.ok(mid.progressPct > 45 && mid.progressPct < 50);

    const end = evaluateTeaserProgress(15);
    assert.equal(end.remainingSec, 0);
    assert.equal(end.expired, true);
    assert.equal(end.progressPct, 100);
  });

  it('sanitizes rewarded ad config with safe bounds', () => {
    const clean = sanitizeRewardedAdConfig({
      enabled: true,
      rewardStars: 999,
      dailyLimit: -4,
      adDurationSec: 1,
      provider: 'preview_timer',
    });
    assert.equal(clean.rewardStars, 100);
    assert.equal(clean.dailyLimit, 0);
    assert.equal(clean.adDurationSec, 3);
    assert.equal(clean.provider, 'preview_timer');

    const defaults = sanitizeRewardedAdConfig(null);
    assert.deepEqual(defaults, DEFAULT_REWARDED_AD_CONFIG);
  });

  it('enforces rewarded ad enable toggle and daily limit', () => {
    const ok = canWatchRewardedAd({ enabled: true, dailyLimit: 5, rewardStars: 5, adDurationSec: 10 }, 2);
    assert.equal(ok.allowed, true);
    assert.equal(ok.remainingToday, 3);

    const maxed = canWatchRewardedAd({ enabled: true, dailyLimit: 3, rewardStars: 5, adDurationSec: 10 }, 3);
    assert.equal(maxed.allowed, false);
    assert.equal(maxed.remainingToday, 0);
    assert.equal(maxed.reason, 'daily_limit_reached');

    const disabled = canWatchRewardedAd({ enabled: false, dailyLimit: 5, rewardStars: 5, adDurationSec: 10 }, 0);
    assert.equal(disabled.allowed, false);
    assert.equal(disabled.reason, 'disabled');
  });

  it('determines when to show auto-play next episode countdown', () => {
    assert.equal(
      shouldShowAutoPlayCountdown({
        autoPlayEnabled: true,
        hasNextEpisode: true,
        isEnding: false,
        hasChoicePoint: false,
        episodeEnded: true,
        cancelledForEpisode: false,
      }),
      true
    );

    assert.equal(
      shouldShowAutoPlayCountdown({
        autoPlayEnabled: false,
        hasNextEpisode: true,
        isEnding: false,
        hasChoicePoint: false,
        episodeEnded: true,
        cancelledForEpisode: false,
      }),
      false
    );

    assert.equal(
      shouldShowAutoPlayCountdown({
        autoPlayEnabled: true,
        hasNextEpisode: true,
        isEnding: false,
        hasChoicePoint: true,
        episodeEnded: true,
        cancelledForEpisode: false,
      }),
      false
    );

    assert.equal(
      shouldShowAutoPlayCountdown({
        autoPlayEnabled: true,
        hasNextEpisode: true,
        isEnding: false,
        hasChoicePoint: false,
        episodeEnded: true,
        cancelledForEpisode: true,
      }),
      false
    );
  });

  it('validates per-episode comments and reaction kinds', () => {
    assert.equal(validateEpisodeComment('   ').valid, false);
    assert.equal(validateEpisodeComment('a').errorKey, 'too_short');
    assert.equal(validateEpisodeComment('Great cliffhanger!').valid, true);
    assert.equal(validateEpisodeComment('x'.repeat(501)).errorKey, 'too_long');

    assert.equal(isValidReactionKind('love'), true);
    assert.equal(isValidReactionKind('goosebumps'), true);
    assert.equal(isValidReactionKind('invalid'), false);
    assert.equal(buildEpisodeEngagementKey('ep-1'), 'ep:ep-1');
  });

  it('formats offline cache byte sizes compactly', () => {
    assert.equal(formatBytesCompact(null), 'Cached');
    assert.equal(formatBytesCompact(512), '512 B');
    assert.equal(formatBytesCompact(4096), '4.0 KB');
    assert.equal(formatBytesCompact(2.5 * 1024 * 1024), '2.5 MB');
  });
});
