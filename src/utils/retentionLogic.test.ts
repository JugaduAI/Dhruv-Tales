import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildEpisodeEngagementKey,
  canWatchRewardedAd,
  DEFAULT_LIKE_EMOJI,
  DEFAULT_REWARDED_AD_CONFIG,
  emojiToReactionKind,
  EPISODE_REACTIONS,
  EXTENDED_REACTION_EMOJIS,
  extractFirstReactionEmoji,
  isValidReactionEmoji,
  isValidReactionKind,
  reactionKindToEmoji,
  sanitizeRewardedAdConfig,
  shouldShowAutoPlayCountdown,
  validateEpisodeComment,
} from './retentionLogic';

describe('retentionLogic', () => {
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

  it('supports default and extended emoji reactions with strict validation', () => {
    assert.equal(DEFAULT_LIKE_EMOJI, '❤️');
    assert.equal(EPISODE_REACTIONS.length, 4);
    assert.equal(EXTENDED_REACTION_EMOJIS.length, 30);
    assert.equal(new Set(EXTENDED_REACTION_EMOJIS).size, 30);

    assert.equal(reactionKindToEmoji('love'), '❤️');
    assert.equal(reactionKindToEmoji('fire'), '🔥');
    assert.equal(reactionKindToEmoji('goosebumps'), '✨');
    assert.equal(reactionKindToEmoji('mindblown'), '🤯');

    assert.equal(emojiToReactionKind('❤️'), 'love');
    assert.equal(emojiToReactionKind('🔥'), 'fire');
    assert.equal(emojiToReactionKind('✨'), 'goosebumps');
    assert.equal(emojiToReactionKind('🤯'), 'mindblown');
    assert.equal(emojiToReactionKind('😍'), null);

    for (const r of EPISODE_REACTIONS) {
      assert.equal(isValidReactionEmoji(r.emoji), true, `Default emoji should be valid: ${r.emoji}`);
    }
    for (const emoji of EXTENDED_REACTION_EMOJIS) {
      assert.equal(isValidReactionEmoji(emoji), true, `Extended emoji should be valid: ${emoji}`);
    }
    assert.equal(isValidReactionEmoji('🎉'), true);
    assert.equal(isValidReactionEmoji('🫶'), true);

    assert.equal(isValidReactionEmoji(''), false);
    assert.equal(isValidReactionEmoji('   '), false);
    assert.equal(isValidReactionEmoji('hello'), false);
    assert.equal(isValidReactionEmoji('<script>'), false);
    assert.equal(isValidReactionEmoji('❤️a'), false);
    assert.equal(isValidReactionEmoji('123'), false);
    assert.equal(isValidReactionEmoji('🎉'.repeat(10)), false);
    assert.equal(isValidReactionEmoji(null), false);
    assert.equal(isValidReactionEmoji(42), false);

    assert.equal(extractFirstReactionEmoji('🎉'), '🎉');
    assert.equal(extractFirstReactionEmoji('  wow 😍 nice'), '😍');
    assert.equal(extractFirstReactionEmoji('🔥🚀'), '🔥');
    assert.equal(extractFirstReactionEmoji('❤️'), '❤️');
    assert.equal(extractFirstReactionEmoji('plain text'), null);
    assert.equal(extractFirstReactionEmoji(''), null);
    assert.equal(extractFirstReactionEmoji('<script>'), null);
  });
});
