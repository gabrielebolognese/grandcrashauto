import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import { len3 } from '../../core/math';

const NS = 'http://www.w3.org/2000/svg';

/**
 * U03 · The HUD takes the hit: a blast bigger than CONFIG.ui.hud.shockRadius within shockRange of the player jolts
 * every HUD layer 6 px outward and flashes a hairline glass crack across the screen for shockMs, centred where the
 * blast is on screen (clamped inside the frame; behind the camera = near the centre), then everything snaps back.
 * One inline SVG built once (seeded, so every crack is the same glass, rotated per hit); CSS animations only
 * (`#ui-root.hud-shock`, hud.css U03 section). Owner: T1.
 */
export class HudShock {
  readonly el: HTMLDivElement;
  private last = 0;
  private timer = 0;
  private readonly v = new THREE.Vector3();
  private n = 0;

  constructor(
    private readonly ctx: GameContext,
    private readonly root: HTMLElement,
  ) {
    this.el = document.createElement('div');
    this.el.className = 'hud-crack';
    this.el.setAttribute('aria-hidden', 'true');
    this.el.append(buildCrack());
    ctx.events.on('explosion', ({ position, radius }) => this.blast(position, radius));
    ctx.events.on('planeExplosion', ({ position, radius, kind, replay }) => {
      if (!replay) this.blast(position, kind === 'nuke' ? Math.max(300, radius) : radius);
    });
    ctx.events.on('damage.hit', ({ input }) => {
      if (input.kind === 'explosion' && !input.legacyEvent) this.blast(input.position, input.radius);
    });
  }

  /** A blast at a LOCAL position: shake when big and near enough (the same blast reported twice = one shake). */
  blast(p: THREE.Vector3, radius: number): void {
    const H = CONFIG.ui.hud;
    if (!(radius > H.shockRadius) || this.ctx.game.state !== 'driving') return;
    const focus = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    const d = len3(p.x - focus.x, p.y - focus.y, p.z - focus.z);
    if (d > H.shockRange + (radius > 150 ? radius * 0.5 : 0)) return;
    const now = performance.now();
    if (now - this.last < 350) return;
    this.last = now;
    this.place(p);
    const r = this.root;
    r.classList.remove('hud-shock');
    void r.offsetWidth; // restart the animations (one layout read per big blast)
    r.classList.add('hud-shock');
    window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => r.classList.remove('hud-shock'), H.shockMs);
  }

  /** Crack centre = the blast on screen (px), rotated a little differently every hit. */
  private place(p: THREE.Vector3): void {
    const cam = this.ctx.engine.camera;
    const v = this.v.copy(p).project(cam);
    const w = window.innerWidth;
    const hgt = window.innerHeight;
    let x = 0.5;
    let y = 0.45;
    if (v.z < 1 && Number.isFinite(v.x) && Number.isFinite(v.y)) {
      x = Math.min(0.85, Math.max(0.15, v.x * 0.5 + 0.5));
      y = Math.min(0.8, Math.max(0.2, 0.5 - v.y * 0.5));
    }
    this.n = (this.n + 1) % 8;
    const s = this.el.style;
    s.setProperty('--cx', `${Math.round(x * w)}px`);
    s.setProperty('--cy', `${Math.round(y * hgt)}px`);
    s.setProperty('--cr', `${this.n * 47}deg`);
  }
}

/** Radial hairline cracks + two broken rings around the impact (deterministic: a small LCG). */
function buildCrack(): SVGSVGElement {
  let seed = 0x9e3779b9;
  const rnd = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '-500 -500 1000 1000');
  svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
  let d = '';
  const arms = 13;
  const tips: [number, number][] = [];
  for (let i = 0; i < arms; i++) {
    const a0 = (i / arms) * Math.PI * 2 + (rnd() - 0.5) * 0.35;
    let a = a0;
    let x = 0;
    let y = 0;
    d += 'M0 0';
    const len = 220 + rnd() * 280;
    const steps = 5 + Math.floor(rnd() * 4);
    for (let k = 1; k <= steps; k++) {
      const r = (len * k) / steps;
      a += (rnd() - 0.5) * 0.28;
      x = Math.cos(a) * r;
      y = Math.sin(a) * r;
      d += `L${x.toFixed(1)} ${y.toFixed(1)}`;
      // a short side splinter now and then
      if (rnd() < 0.3) {
        const b = a + (rnd() < 0.5 ? 1 : -1) * (0.5 + rnd() * 0.6);
        const sl = 18 + rnd() * 50;
        d += `M${x.toFixed(1)} ${y.toFixed(1)}l${(Math.cos(b) * sl).toFixed(1)} ${(Math.sin(b) * sl).toFixed(1)}M${x.toFixed(1)} ${y.toFixed(1)}`;
      }
    }
    tips.push([a0, len]);
  }
  // concentric broken rings between neighbouring arms
  for (const ring of [42, 105]) {
    for (let i = 0; i < arms; i++) {
      if (rnd() < 0.25) continue;
      const a = tips[i][0];
      const b = tips[(i + 1) % arms][0] + (i + 1 === arms ? Math.PI * 2 : 0);
      const r1 = ring * (0.85 + rnd() * 0.3);
      const r2 = ring * (0.85 + rnd() * 0.3);
      d += `M${(Math.cos(a) * r1).toFixed(1)} ${(Math.sin(a) * r1).toFixed(1)}L${(Math.cos(b) * r2).toFixed(1)} ${(Math.sin(b) * r2).toFixed(1)}`;
    }
  }
  const under = document.createElementNS(NS, 'path');
  under.setAttribute('d', d);
  under.setAttribute('class', 'hc-under');
  const line = document.createElementNS(NS, 'path');
  line.setAttribute('d', d);
  line.setAttribute('class', 'hc-line');
  const glint = document.createElementNS(NS, 'circle');
  glint.setAttribute('r', '16');
  glint.setAttribute('class', 'hc-glint');
  svg.append(under, line, glint);
  return svg;
}
