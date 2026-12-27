import React, { useEffect } from 'react';

/**
 * Exact layered PNG assets for the 12-frame 3D glossy glass-heart burst animation.
 * Order follows the storyboard: bubble ring -> ruby 3D heart -> crystal specular shell
 * -> radiant backlit aura -> golden-crimson starburst sparks.
 */
export const LIKE_3D_LAYERS = {
  bubble: '/assets/aistudio/bubble_layer_1_f03b1366.png',
  heart: '/assets/aistudio/heart_layer_9ee7eea6.png',
  glassShell: '/assets/aistudio/transparent_heart_layer_c7cf25e8.png',
  glow: '/assets/aistudio/glowing_heart_layer_65142538.png',
  sparks: '/assets/aistudio/effect_layer_0896bc29.png',
} as const;

export const LIKE_3D_DURATION_MS = 1500;

let layersPreloaded = false;

/** Preloads the 5 PNG layers once so the very first double-tap plays with zero pop-in. */
export function preloadLike3DLayers(): void {
  if (layersPreloaded || typeof window === 'undefined') return;
  layersPreloaded = true;
  Object.values(LIKE_3D_LAYERS).forEach((src) => {
    const img = new Image();
    img.decoding = 'async';
    img.src = src;
  });
}

export interface LikeHeart3DBurstProps {
  /** Unique key per trigger so React restarts the CSS keyframes cleanly. */
  burstKey: string | number;
  /** Size in CSS pixels of the 3D stage (bubble + starburst included). */
  size?: number;
  /** Optional center coordinates relative to the nearest positioned ancestor. */
  x?: number;
  y?: number;
  /** If true, centers itself over the anchor element (e.g. a button) instead of using x/y. */
  centered?: boolean;
  className?: string;
}

const EMBER_PARTICLES = [
  { angle: -72, dist: 0.42, delay: '720ms', size: 4 },
  { angle: -38, dist: 0.48, delay: '760ms', size: 3 },
  { angle: -112, dist: 0.45, delay: '740ms', size: 3.5 },
  { angle: 22, dist: 0.44, delay: '790ms', size: 3 },
  { angle: 158, dist: 0.46, delay: '770ms', size: 3.5 },
  { angle: 64, dist: 0.38, delay: '810ms', size: 2.5 },
  { angle: 118, dist: 0.36, delay: '830ms', size: 2.5 },
  { angle: -8, dist: 0.4, delay: '750ms', size: 3 },
] as const;

/**
 * 12-frame 3D layered glass-heart Like burst matching the storyboard:
 *  - Frames 01–02: Iridescent glass bubble ring + emerging 3D ruby heart
 *  - Frames 03–05: Bubble fades, 3D heart turns & swells with specular shell glint
 *  - Frame 06:     Radiant backlit glow + golden-crimson starburst explosion
 *  - Frames 07–12: Heart floats upward, rotates gently, embers drift & dissolve
 */
export const LikeHeart3DBurst: React.FC<LikeHeart3DBurstProps> = ({
  burstKey,
  size = 240,
  x,
  y,
  centered = false,
  className = '',
}) => {
  useEffect(() => {
    preloadLike3DLayers();
  }, []);

  const positionStyle: React.CSSProperties = centered
    ? {
        width: size,
        height: size,
        left: '50%',
        top: '50%',
      }
    : {
        width: size,
        height: size,
        left: x ?? '50%',
        top: y ?? '50%',
      };

  return (
    <div
      key={burstKey}
      aria-hidden="true"
      data-testid="like-3d-burst"
      style={positionStyle}
      className={`dt-like3d-stage pointer-events-none select-none ${className}`}
    >
      {/* Layer 1: Iridescent bubble ring (Frames 01–03) */}
      <img
        src={LIKE_3D_LAYERS.bubble}
        alt=""
        draggable={false}
        className="dt-like3d-layer dt-like3d-bubble"
      />

      {/* Layer 2: Backlit radiant crimson glow & star rays (Frames 03–08, peaks at Frame 06) */}
      <img
        src={LIKE_3D_LAYERS.glow}
        alt=""
        draggable={false}
        className="dt-like3d-layer dt-like3d-glow"
      />

      {/* Layer 3: Firework / starburst sparks (Frames 05–10, peaks at Frame 06) */}
      <img
        src={LIKE_3D_LAYERS.sparks}
        alt=""
        draggable={false}
        className="dt-like3d-layer dt-like3d-sparks"
      />

      {/* Layer 4: Core 3D glossy ruby glass heart (Frames 01–11) */}
      <div className="dt-like3d-layer dt-like3d-heart-wrap">
        <img
          src={LIKE_3D_LAYERS.heart}
          alt=""
          draggable={false}
          className="dt-like3d-layer dt-like3d-heart"
        />

        {/* Layer 5: Specular crystal glass shell overlay for 3D depth & sheen */}
        <img
          src={LIKE_3D_LAYERS.glassShell}
          alt=""
          draggable={false}
          className="dt-like3d-layer dt-like3d-shell"
        />
      </div>

      {/* Subtle golden rising ember motes matching Frames 07–11 */}
      {EMBER_PARTICLES.map((p, idx) => {
        const rad = (p.angle * Math.PI) / 180;
        const tx = Math.round(Math.cos(rad) * size * p.dist);
        const ty = Math.round(Math.sin(rad) * size * p.dist - size * 0.08);
        return (
          <span
            key={idx}
            className="dt-like3d-ember"
            style={
              {
                width: p.size,
                height: p.size,
                animationDelay: p.delay,
                '--tx': `${tx}px`,
                '--ty': `${ty}px`,
              } as React.CSSProperties
            }
          />
        );
      })}
    </div>
  );
};
