import React from 'react';

interface IdleAmbientParticlesProps {
  active: boolean;
}

interface ParticleSpec {
  id: string;
  left: string;
  top: string;
  sizePx: number;
  variant: 'a' | 'b' | 'c';
  delaySec: number;
  durationSec: number;
  tone: 'gold' | 'ivory' | 'amber';
  softBlur?: boolean;
}

/**
 * Curated peripheral distribution of subtle cinematic dust motes and soft bokeh glints.
 * Positioned intentionally along the outer margins and corners so the central video subject
 * stays crystal clear while idle playback gains warm atmospheric depth.
 */
const AMBIENT_PARTICLES: ParticleSpec[] = [
  { id: 'p1', left: '8%', top: '16%', sizePx: 4, variant: 'a', delaySec: 0, durationSec: 9.5, tone: 'gold' },
  { id: 'p2', left: '84%', top: '14%', sizePx: 5, variant: 'b', delaySec: 1.4, durationSec: 11, tone: 'ivory', softBlur: true },
  { id: 'p3', left: '14%', top: '34%', sizePx: 3, variant: 'c', delaySec: 2.6, durationSec: 8.8, tone: 'ivory' },
  { id: 'p4', left: '88%', top: '31%', sizePx: 4, variant: 'a', delaySec: 0.8, durationSec: 10.4, tone: 'amber' },
  { id: 'p5', left: '6%', top: '58%', sizePx: 6, variant: 'b', delaySec: 3.1, durationSec: 12.2, tone: 'gold', softBlur: true },
  { id: 'p6', left: '91%', top: '52%', sizePx: 3, variant: 'c', delaySec: 1.9, durationSec: 9.2, tone: 'ivory' },
  { id: 'p7', left: '12%', top: '76%', sizePx: 4, variant: 'a', delaySec: 4.0, durationSec: 10.6, tone: 'amber' },
  { id: 'p8', left: '83%', top: '74%', sizePx: 5, variant: 'b', delaySec: 0.4, durationSec: 11.4, tone: 'gold', softBlur: true },
  { id: 'p9', left: '24%', top: '10%', sizePx: 3, variant: 'c', delaySec: 2.2, durationSec: 9.8, tone: 'gold' },
  { id: 'p10', left: '72%', top: '12%', sizePx: 3, variant: 'a', delaySec: 3.6, durationSec: 10.2, tone: 'ivory' },
  { id: 'p11', left: '22%', top: '88%', sizePx: 5, variant: 'b', delaySec: 1.1, durationSec: 11.8, tone: 'amber', softBlur: true },
  { id: 'p12', left: '76%', top: '86%', sizePx: 4, variant: 'c', delaySec: 2.8, durationSec: 9.4, tone: 'gold' },
  { id: 'p13', left: '46%', top: '8%', sizePx: 3, variant: 'a', delaySec: 4.5, durationSec: 10.8, tone: 'ivory' },
  { id: 'p14', left: '54%', top: '91%', sizePx: 4, variant: 'b', delaySec: 0.7, durationSec: 11.2, tone: 'gold' },
];

const TONE_STYLES: Record<ParticleSpec['tone'], string> = {
  gold: 'bg-[#F3C669]/80 shadow-[0_0_10px_rgba(243,198,105,0.65)]',
  ivory: 'bg-[#F5F3EE]/70 shadow-[0_0_8px_rgba(245,243,238,0.45)]',
  amber: 'bg-[#E5A93C]/75 shadow-[0_0_12px_rgba(229,169,60,0.55)]',
};

export const IdleAmbientParticles: React.FC<IdleAmbientParticlesProps> = ({ active }) => {
  return (
    <div
      aria-hidden="true"
      data-testid="idle-ambient-particles"
      data-active={active ? 'true' : 'false'}
      className={`pointer-events-none absolute inset-0 z-[15] overflow-hidden transition-opacity duration-700 ease-out ${
        active ? 'opacity-100' : 'opacity-0'
      }`}
    >
      {/* Ultra-subtle warm peripheral cinema vignette glow */}
      <div className="absolute inset-0 bg-[radial-gradient(ellipse_at_50%_50%,transparent_54%,rgba(229,169,60,0.06)_85%,rgba(0,0,0,0.22)_100%)]" />

      {/* Drifting ambient cinema dust & soft bokeh particles */}
      {AMBIENT_PARTICLES.map((p) => (
        <span
          key={p.id}
          style={{
            left: p.left,
            top: p.top,
            width: `${p.sizePx}px`,
            height: `${p.sizePx}px`,
            animationDelay: `${p.delaySec}s`,
            animationDuration: `${p.durationSec}s`,
          }}
          className={`absolute rounded-full dt-idle-particle-${p.variant} ${TONE_STYLES[p.tone]} ${
            p.softBlur ? 'blur-[1px]' : ''
          }`}
        />
      ))}
    </div>
  );
};
