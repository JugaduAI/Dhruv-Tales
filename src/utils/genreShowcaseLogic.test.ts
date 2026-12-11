import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeConcaveRollTransform,
  computeCylinderMetrics,
  computeCylinderRotationDeg,
  computeShortestStepDelta,
  easeOutQuart,
  getCylinderSlotOffset,
  getGenreThemeVisual,
  resolveCylinderSlotStoryIndex,
  resolveHorizontalSwipeAction,
  stepCircularIndex,
} from './genreShowcaseLogic';

test('stepCircularIndex wraps right-swipe at index 0 to the last story', () => {
  assert.equal(stepCircularIndex(0, -1, 3), 2);
  assert.equal(stepCircularIndex(2, 1, 3), 0);
  assert.equal(stepCircularIndex(0, -1, 1), 0);
  assert.equal(stepCircularIndex(0, 1, 1), 0);
  assert.equal(stepCircularIndex(0, -1, 0), 0);
});

test('resolveHorizontalSwipeAction detects right and left swipes beyond threshold', () => {
  assert.equal(resolveHorizontalSwipeAction(72, 44), 'prev');
  assert.equal(resolveHorizontalSwipeAction(-65, 44), 'next');
  assert.equal(resolveHorizontalSwipeAction(20, 44), null);
  assert.equal(resolveHorizontalSwipeAction(-25, 44), null);
});

test('computeCylinderMetrics creates a smooth 6+ face 3D cylinder with proper apothem radius', () => {
  const twoStories = computeCylinderMetrics(2, 340);
  assert.equal(twoStories.slotCount, 6);
  assert.equal(twoStories.stepAngleDeg, 60);
  assert.ok(twoStories.radiusPx > 300 && twoStories.radiusPx < 360);

  const eightStories = computeCylinderMetrics(8, 340);
  assert.equal(eightStories.slotCount, 8);
  assert.equal(eightStories.stepAngleDeg, 45);
  assert.ok(eightStories.radiusPx > twoStories.radiusPx);

  const empty = computeCylinderMetrics(0, 340);
  assert.equal(empty.slotCount, 0);
});

test('unbounded cylinder rotation rolls smoothly right from step 0 without snapping', () => {
  const stepAngle = 60;
  // Starting at step 0 -> 0deg
  assert.equal(computeCylinderRotationDeg(0, stepAngle), 0);
  // Swiping right decrements virtualStep to -1 -> drum rotates +60deg smoothly
  assert.equal(computeCylinderRotationDeg(-1, stepAngle), 60);
  assert.equal(resolveCylinderSlotStoryIndex(-1, 2), 1);
  // Dragging right by half a card adds +30deg live rotation
  assert.equal(computeCylinderRotationDeg(0, stepAngle, 170, 340), 30);
});

test('computeShortestStepDelta picks the shortest roll direction around the cylinder', () => {
  assert.equal(computeShortestStepDelta(0, 1, 4), 1);
  assert.equal(computeShortestStepDelta(0, 3, 4), -1);
  assert.equal(computeShortestStepDelta(3, 0, 4), 1);
  assert.equal(computeShortestStepDelta(-1, 0, 2), 1);
});

test('getCylinderSlotOffset identifies front, left flank, right flank, and rear faces', () => {
  assert.equal(getCylinderSlotOffset(0, 0, 6), 0);
  assert.equal(getCylinderSlotOffset(1, 0, 6), 1);
  assert.equal(getCylinderSlotOffset(5, 0, 6), -1);
  assert.equal(getCylinderSlotOffset(3, 0, 6), 3);
  // After swiping right to virtualStep = -1 (slot 5 is now front!)
  assert.equal(getCylinderSlotOffset(5, -1, 6), 0);
  assert.equal(getCylinderSlotOffset(0, -1, 6), 1);
  assert.equal(getCylinderSlotOffset(4, -1, 6), -1);
});

test('getGenreThemeVisual assigns dedicated background images and animation motifs per genre', () => {
  const horror = getGenreThemeVisual('horror', 'Horror');
  assert.equal(horror.key, 'horror');
  assert.ok(horror.imageUrl.startsWith('https://'));

  const mythology = getGenreThemeVisual('mythology', 'Mythology');
  assert.equal(mythology.key, 'mythology');
  assert.notEqual(mythology.imageUrl, horror.imageUrl);

  const scifi = getGenreThemeVisual('sci-fi', 'Sci-Fi');
  assert.equal(scifi.key, 'scifi');

  const custom = getGenreThemeVisual('custom-desert-tales', 'Desert Tales');
  assert.ok(custom.imageUrl.startsWith('https://'));
  assert.ok(custom.fallbackGradient.includes('linear-gradient'));
});

test('computeConcaveRollTransform produces flat centered card at rest and inward concave roll during motion', () => {
  const rest = computeConcaveRollTransform(0, 380);
  assert.equal(rest.translateX, 0);
  assert.equal(rest.translateZ, 0);
  assert.equal(rest.rotateYDeg, 0);
  assert.equal(rest.scale, 1);
  assert.equal(rest.opacity, 1);

  // Rolling right (u = +0.5): card shifts right, curves inward (negative rotateY), recedes slightly in Z
  const rightMid = computeConcaveRollTransform(0.5, 380);
  assert.ok(rightMid.translateX > 0);
  assert.ok(rightMid.rotateYDeg < 0);
  assert.ok(rightMid.translateZ < 0);
  assert.ok(rightMid.opacity > 0 && rightMid.opacity < 1);

  // Rolling left (u = -0.5): symmetric concave inward curve (positive rotateY)
  const leftMid = computeConcaveRollTransform(-0.5, 380);
  assert.equal(leftMid.translateX, -rightMid.translateX);
  assert.equal(leftMid.rotateYDeg, -rightMid.rotateYDeg);
  assert.equal(leftMid.translateZ, rightMid.translateZ);

  // Easing curve bounds
  assert.equal(easeOutQuart(0), 0);
  assert.equal(easeOutQuart(1), 1);
  assert.ok(easeOutQuart(0.5) > 0.85);
});
