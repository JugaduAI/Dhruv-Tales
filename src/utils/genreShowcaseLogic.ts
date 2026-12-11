export type GenreAnimationKind =
  | 'mythology'
  | 'horror'
  | 'thriller'
  | 'romance'
  | 'mystery'
  | 'drama'
  | 'folklore'
  | 'scifi'
  | 'crime'
  | 'motivation'
  | 'kids'
  | 'comedy';

export interface GenreThemeVisual {
  key: GenreAnimationKind;
  imageUrl: string;
  fallbackGradient: string;
  accentColor: string;
  scrimTint: string;
}

export const GENRE_THEME_VISUALS: Record<GenreAnimationKind, GenreThemeVisual> = {
  mythology: {
    key: 'mythology',
    imageUrl:
      'https://images.unsplash.com/photo-1582510003544-4d00b7f74220?auto=format&fit=crop&w=640&q=80',
    fallbackGradient: 'linear-gradient(135deg, #3A1D06 0%, #8C4A0E 48%, #160C05 100%)',
    accentColor: '#F3C669',
    scrimTint: 'rgba(34, 18, 5, 0.52)',
  },
  thriller: {
    key: 'thriller',
    imageUrl:
      'https://images.unsplash.com/photo-1519501025264-65ba15a82390?auto=format&fit=crop&w=640&q=80',
    fallbackGradient: 'linear-gradient(135deg, #09131F 0%, #1C2F4A 52%, #070B12 100%)',
    accentColor: '#60A5FA',
    scrimTint: 'rgba(8, 16, 28, 0.56)',
  },
  romance: {
    key: 'romance',
    imageUrl:
      'https://images.unsplash.com/photo-1518199266791-5375a83190b7?auto=format&fit=crop&w=640&q=80',
    fallbackGradient: 'linear-gradient(135deg, #3B0B1E 0%, #881C44 50%, #16070F 100%)',
    accentColor: '#FB7185',
    scrimTint: 'rgba(42, 8, 22, 0.54)',
  },
  horror: {
    key: 'horror',
    imageUrl:
      'https://images.unsplash.com/photo-1509248961158-e54f6934749c?auto=format&fit=crop&w=640&q=80',
    fallbackGradient: 'linear-gradient(135deg, #0D0F12 0%, #231626 52%, #060608 100%)',
    accentColor: '#C4B5FD',
    scrimTint: 'rgba(10, 9, 16, 0.62)',
  },
  mystery: {
    key: 'mystery',
    imageUrl:
      'https://images.unsplash.com/photo-1518709268805-4e9042af9f23?auto=format&fit=crop&w=640&q=80',
    fallbackGradient: 'linear-gradient(135deg, #101A24 0%, #233B4D 50%, #090E14 100%)',
    accentColor: '#38BDF8',
    scrimTint: 'rgba(10, 20, 30, 0.56)',
  },
  drama: {
    key: 'drama',
    imageUrl:
      'https://images.unsplash.com/photo-1507676184212-d03ab07a01bf?auto=format&fit=crop&w=640&q=80',
    fallbackGradient: 'linear-gradient(135deg, #2D0C0C 0%, #6E1C1C 50%, #120708 100%)',
    accentColor: '#F59E0B',
    scrimTint: 'rgba(34, 10, 10, 0.54)',
  },
  folklore: {
    key: 'folklore',
    imageUrl:
      'https://images.unsplash.com/photo-1448375240586-882707db888b?auto=format&fit=crop&w=640&q=80',
    fallbackGradient: 'linear-gradient(135deg, #0B261B 0%, #1B523A 50%, #07140E 100%)',
    accentColor: '#6EE7B7',
    scrimTint: 'rgba(8, 28, 19, 0.54)',
  },
  scifi: {
    key: 'scifi',
    imageUrl:
      'https://images.unsplash.com/photo-1462331940025-496dfbfc7564?auto=format&fit=crop&w=640&q=80',
    fallbackGradient: 'linear-gradient(135deg, #0C102E 0%, #312E81 52%, #070818 100%)',
    accentColor: '#818CF8',
    scrimTint: 'rgba(10, 12, 36, 0.56)',
  },
  crime: {
    key: 'crime',
    imageUrl:
      'https://images.unsplash.com/photo-1478760329108-5c3ed9d495a0?auto=format&fit=crop&w=640&q=80',
    fallbackGradient: 'linear-gradient(135deg, #17171B 0%, #372226 52%, #0A0A0D 100%)',
    accentColor: '#F87171',
    scrimTint: 'rgba(18, 12, 16, 0.6)',
  },
  motivation: {
    key: 'motivation',
    imageUrl:
      'https://images.unsplash.com/photo-1464822759023-fed622ff2c3b?auto=format&fit=crop&w=640&q=80',
    fallbackGradient: 'linear-gradient(135deg, #2B1A06 0%, #92400E 52%, #120B04 100%)',
    accentColor: '#FBBF24',
    scrimTint: 'rgba(30, 18, 6, 0.52)',
  },
  kids: {
    key: 'kids',
    imageUrl:
      'https://images.unsplash.com/photo-1519681393784-d120267933ba?auto=format&fit=crop&w=640&q=80',
    fallbackGradient: 'linear-gradient(135deg, #171338 0%, #4338CA 52%, #0C0A1F 100%)',
    accentColor: '#FDE047',
    scrimTint: 'rgba(18, 14, 46, 0.52)',
  },
  comedy: {
    key: 'comedy',
    imageUrl:
      'https://images.unsplash.com/photo-1514525253161-7a46d19cd819?auto=format&fit=crop&w=640&q=80',
    fallbackGradient: 'linear-gradient(135deg, #2E1038 0%, #9D174D 52%, #14081A 100%)',
    accentColor: '#F472B6',
    scrimTint: 'rgba(34, 12, 40, 0.54)',
  },
};

export function getGenreThemeVisual(genreIdOrSlug: string, nameEn?: string): GenreThemeVisual {
  const token = `${genreIdOrSlug} ${nameEn ?? ''}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

  if (token.includes('myth') || token.includes('epic') || token.includes('devotion')) {
    return GENRE_THEME_VISUALS.mythology;
  }
  if (token.includes('horror') || token.includes('ghost') || token.includes('supernatural')) {
    return GENRE_THEME_VISUALS.horror;
  }
  if (token.includes('thrill') || token.includes('suspense') || token.includes('action')) {
    return GENRE_THEME_VISUALS.thriller;
  }
  if (token.includes('roman') || token.includes('love')) {
    return GENRE_THEME_VISUALS.romance;
  }
  if (token.includes('myster') || token.includes('detective')) {
    return GENRE_THEME_VISUALS.mystery;
  }
  if (token.includes('drama') || token.includes('family') || token.includes('social')) {
    return GENRE_THEME_VISUALS.drama;
  }
  if (token.includes('folk') || token.includes('fable') || token.includes('village')) {
    return GENRE_THEME_VISUALS.folklore;
  }
  if (token.includes('sci') || token.includes('space') || token.includes('fantasy')) {
    return GENRE_THEME_VISUALS.scifi;
  }
  if (token.includes('crime') || token.includes('noir')) {
    return GENRE_THEME_VISUALS.crime;
  }
  if (token.includes('motiv') || token.includes('inspir') || token.includes('self')) {
    return GENRE_THEME_VISUALS.motivation;
  }
  if (token.includes('kid') || token.includes('child') || token.includes('bedtime')) {
    return GENRE_THEME_VISUALS.kids;
  }
  if (token.includes('comed') || token.includes('humor') || token.includes('funny')) {
    return GENRE_THEME_VISUALS.comedy;
  }

  const keys = Object.keys(GENRE_THEME_VISUALS) as GenreAnimationKind[];
  let hash = 0;
  for (let i = 0; i < token.length; i += 1) {
    hash = (hash * 31 + token.charCodeAt(i)) >>> 0;
  }
  return GENRE_THEME_VISUALS[keys[hash % keys.length]];
}

/**
 * Circular wrap-around index stepping so swiping RIGHT from index 0
 * seamlessly wraps to the last item (total - 1), and swiping LEFT from the
 * last item wraps back to 0.
 */
export function stepCircularIndex(
  currentIndex: number,
  delta: number,
  total: number
): number {
  if (total <= 0) return 0;
  const safeCurrent = ((Math.trunc(currentIndex) % total) + total) % total;
  return (((safeCurrent + Math.trunc(delta)) % total) + total) % total;
}

export type HorizontalSwipeAction = 'prev' | 'next' | null;

/**
 * Resolves a horizontal drag/swipe deltaX (endX - startX):
 * - Swiping RIGHT (deltaX >= threshold) => 'prev' (rolls cylinder clockwise, wrapping at 0)
 * - Swiping LEFT (deltaX <= -threshold) => 'next' (rolls cylinder counter-clockwise)
 */
export function resolveHorizontalSwipeAction(
  deltaX: number,
  thresholdPx = 44
): HorizontalSwipeAction {
  const safeThreshold = Math.max(16, Math.abs(thresholdPx));
  if (deltaX >= safeThreshold) return 'prev';
  if (deltaX <= -safeThreshold) return 'next';
  return null;
}

export interface CylinderMetrics {
  slotCount: number;
  stepAngleDeg: number;
  radiusPx: number;
}

/**
 * Computes true 3D cylindrical drum geometry:
 * - Always uses at least 6 evenly-spaced faces (60 deg apart) so even 1-3 stories
 *   form a smooth, continuous 360-degree 3D cylinder with visible curved flanks.
 * - Radius derived from regular-polygon apothem: (cardWidth / 2) / tan(pi / slotCount) + gap.
 */
export function computeCylinderMetrics(
  storyCount: number,
  cardWidthPx: number
): CylinderMetrics {
  if (storyCount <= 0) {
    return { slotCount: 0, stepAngleDeg: 0, radiusPx: 0 };
  }
  const slotCount = Math.max(6, Math.min(12, storyCount));
  const stepAngleDeg = 360 / slotCount;
  const safeWidth = Math.max(220, cardWidthPx);
  const apothem = (safeWidth / 2) / Math.tan(Math.PI / slotCount);
  const radiusPx = Math.round(apothem + 34);
  return { slotCount, stepAngleDeg, radiusPx };
}

/**
 * Maps any cylinder drum face index (0 .. slotCount-1) to a story index (0 .. storyCount-1).
 */
export function resolveCylinderSlotStoryIndex(
  slotIndex: number,
  storyCount: number
): number {
  if (storyCount <= 0) return 0;
  return ((Math.trunc(slotIndex) % storyCount) + storyCount) % storyCount;
}

/**
 * Computes the live Y-axis rotation (degrees) of the entire 3D cylinder drum.
 * Unbounded `virtualStep` guarantees infinite smooth rolling in both directions
 * without ever snapping back across 0/360 degrees.
 */
export function computeCylinderRotationDeg(
  virtualStep: number,
  stepAngleDeg: number,
  dragDeltaX = 0,
  cardWidthPx = 340
): number {
  const baseDeg = -(virtualStep * stepAngleDeg) || 0;
  if (!Number.isFinite(dragDeltaX) || dragDeltaX === 0) {
    return baseDeg;
  }
  const dragDeg = (dragDeltaX / Math.max(160, cardWidthPx)) * stepAngleDeg;
  return baseDeg + dragDeg || 0;
}

/**
 * Computes shortest signed virtual-step delta to roll smoothly to a target story index.
 */
export function computeShortestStepDelta(
  currentVirtualStep: number,
  targetStoryIndex: number,
  storyCount: number
): number {
  if (storyCount <= 1) return 0;
  const currentIdx = resolveCylinderSlotStoryIndex(currentVirtualStep, storyCount);
  const safeTarget = resolveCylinderSlotStoryIndex(targetStoryIndex, storyCount);
  let delta = safeTarget - currentIdx;
  if (delta > storyCount / 2) {
    delta -= storyCount;
  } else if (delta <= -storyCount / 2) {
    delta += storyCount;
  }
  return delta || 0;
}

/**
 * Returns the shortest signed slot offset (-slotCount/2 .. +slotCount/2)
 * between a cylinder face `slotIndex` and the currently front-facing `virtualStep`.
 */
export function getCylinderSlotOffset(
  slotIndex: number,
  virtualStep: number,
  slotCount: number
): number {
  if (slotCount <= 0) return 0;
  const activeSlot = ((Math.trunc(virtualStep) % slotCount) + slotCount) % slotCount;
  let diff = slotIndex - activeSlot;
  if (diff > slotCount / 2) diff -= slotCount;
  if (diff < -slotCount / 2) diff += slotCount;
  return diff;
}

export interface ConcaveRollTransform {
  translateX: number;
  translateZ: number;
  rotateYDeg: number;
  scale: number;
  opacity: number;
  brightness: number;
}

export function easeOutQuart(t: number): number {
  const clamped = Math.max(0, Math.min(1, t));
  return 1 - Math.pow(1 - clamped, 4);
}

/**
 * Computes unbroken 3D concave inner-cylinder ("Android Roll") transform
 * for a single whole story card at normalized arc position `u` in [-1.2, +1.2]:
 * - u = 0: dead center front, completely flat and full brightness
 * - u > 0 (right side): rotates inward (negative rotateY) so the outer edge curves toward viewer
 * - u < 0 (left side): rotates inward (positive rotateY) so the outer edge curves toward viewer
 * Keeps each popup card 100% whole and unbroken (no mid-card split).
 */
export function computeConcaveRollTransform(
  u: number,
  cardWidthPx = 380
): ConcaveRollTransform {
  const clampedU = Math.max(-1.25, Math.min(1.25, Number.isFinite(u) ? u : 0));
  const absU = Math.abs(clampedU);
  const safeWidth = Math.max(240, cardWidthPx);

  const rotateYDeg = -(clampedU * 56) || 0;
  const translateX = clampedU * safeWidth * 0.92 || 0;
  const arcRad = Math.min(Math.PI * 0.48, absU * Math.PI * 0.45);
  const translateZ = -((1 - Math.cos(arcRad)) * 135) || 0;
  const scale = Math.max(0.78, 1 - absU * 0.14);
  const opacity = Math.max(0, Math.min(1, 1 - absU * 0.92));
  const brightness = Math.max(0.55, 1 - absU * 0.34);

  return {
    translateX,
    translateZ,
    rotateYDeg,
    scale,
    opacity,
    brightness,
  };
}
