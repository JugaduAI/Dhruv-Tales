/**
 * Pure 1–5 star rating aggregation and follower count helpers.
 * Uses the standard unweighted arithmetic mean across unique user ratings.
 */

export interface StoryRatingSummary {
  average: number;
  count: number;
  userStars: number | null;
}

export function isValidStarRating(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= 5
  );
}

/**
 * Computes exact average rating (rounded to 1 decimal place) from a list of 1–5 ratings.
 */
export function computeAverageStarRating(starsList: number[]): {
  average: number;
  count: number;
} {
  const valid = starsList.filter((s) => isValidStarRating(s));
  if (valid.length === 0) {
    return { average: 0, count: 0 };
  }
  const sum = valid.reduce((acc, s) => acc + s, 0);
  return {
    average: Math.round((sum / valid.length) * 10) / 10,
    count: valid.length,
  };
}

/**
 * Optimistically applies a user's 1–5 star rating update (insert, edit, or clear)
 * to an existing rating summary using the exact original average formula.
 */
export function applyOptimisticStarRating(
  current: StoryRatingSummary,
  nextStars: number | null
): StoryRatingSummary {
  const safeCount = Math.max(0, Math.floor(Number.isFinite(current.count) ? current.count : 0));
  const safeAvg = Number.isFinite(current.average) ? Math.max(0, Math.min(5, current.average)) : 0;
  const prevStars = current.userStars !== null && isValidStarRating(current.userStars) ? current.userStars : null;

  let totalSum = safeAvg * safeCount;
  let totalCount = safeCount;

  if (prevStars !== null && totalCount > 0) {
    totalSum = Math.max(0, totalSum - prevStars);
    totalCount -= 1;
  }

  if (nextStars !== null && isValidStarRating(nextStars)) {
    totalSum += nextStars;
    totalCount += 1;
    return {
      average: Math.round((totalSum / totalCount) * 10) / 10,
      count: totalCount,
      userStars: nextStars,
    };
  }

  return {
    average: totalCount > 0 ? Math.round((totalSum / totalCount) * 10) / 10 : 0,
    count: totalCount,
    userStars: null,
  };
}

/**
 * Formats follower counts cleanly (e.g. 0 followers, 1 follower, 1.2K followers).
 */
export function formatFollowerCount(count: number, lang: 'en' | 'hi' = 'en'): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(count) ? count : 0));
  const compact =
    safe >= 1_000_000
      ? `${(safe / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
      : safe >= 1_000
        ? `${(safe / 1_000).toFixed(1).replace(/\.0$/, '')}K`
        : String(safe);
  if (lang === 'hi') {
    return `${compact} फ़ॉलोअर्स`;
  }
  return safe === 1 ? '1 follower' : `${compact} followers`;
}
