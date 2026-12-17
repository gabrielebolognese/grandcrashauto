import * as THREE from 'three';
import { CONFIG } from '../../config';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import '../damage/types';
import { CFG } from './config';
import { nearestRiverboat, type RiverboatSite } from './sites';

/**
 * B10 · The wisps. After dark (or on `wisps`), 8 pale blue lights drift between the cypresses ~70 m ahead of you,
 * bobbing over the water. They are guides: while you follow (within ~50 m) they drift on toward the nearest sunken
 * riverboat (sites.ts), wait for you when you fall behind, and come back for you if you lose them. At the wreck they
 * swirl up around its funnels and go out one by one. Shoot one (bullet / blast / beam within a few metres) and it
 * pops into a blue flash that ignites the swamp gas under it. One Points draw (each wisp + 2 trail ghosts), ABSOLUTE
 * anchor (floating-origin free), nothing on low quality.
 */

const N = 8;
const GHOSTS = 3;
const _p = new THREE.Vector3();

const VERT = /* glsl */ `
attribute float aSize;
attribute float aAlpha;
varying float vAlpha;
uniform float uScale;
void main() {
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vAlpha = aAlpha;
  gl_PointSize = aSize * uScale / max(1.0, -mv.z);
  gl_Position = projectionMatrix * mv;
}`;
const FRAG = /* glsl */ `
varying float vAlpha;
void main() {
  vec2 d = gl_PointCoord - 0.5;
  float r = length(d) * 2.0;
  float core = exp(-r * r * 18.0);
  float halo = exp(-r * r * 3.2) * 0.55;
  float a = (core + halo) * vAlpha * (1.0 - smoothstep(0.85, 1.0, r));
  vec3 col = mix(vec3(0.45, 0.75, 1.0), vec3(0.92, 0.98, 1.0), core);
  gl_FragColor = vec4(col * a * 1.6, a);
}`;

type Phase = 'off' | 'guide' | 'swirl';

export class SwampWisps {
  readonly points: THREE.Points;
  private readonly geo: THREE.BufferGeometry;
  private readonly mat: THREE.ShaderMaterial;
  phase: Phase = 'off';
  /** The riverboat they lead to (null = none in reach: they just wander). */
  boat: RiverboatSite | null = null;
  /** ABSOLUTE group anchor (x, z) and its height above the water. */
  ax = 0;
  az = 0;
  private t = 0;
  private swirlT = 0;
  private cool = 0;
  private checkT = 0;
  /** Each wisp: alive (1) / popped (0), per-wisp ABSOLUTE positions (for hits), ghost history. */
  readonly alive = new Uint8Array(N);
  readonly wx = new Float64Array(N);
  readonly wy = new Float64Array(N);
  readonly wz = new Float64Array(N);
  private readonly hist = new Float64Array(N * GHOSTS * 3);
  private histT = 0;
  private fadeIn = 0;
  popped = 0;
  arrivals = 0;
  forced = false;
  private readonly unsub: (() => void)[] = [];

  constructor(
    private ctx: GameContext,
    private isNear: () => boolean,
    /** A wisp popped over the water at an ABSOLUTE point: ignite the gas there. */
    private onPop: (ax: number, az: number) => void,
  ) {
    const n = N * GHOSTS;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(n * 3), 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('aSize', new THREE.BufferAttribute(new Float32Array(n), 1).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('aAlpha', new THREE.BufferAttribute(new Float32Array(n), 1).setUsage(THREE.DynamicDrawUsage));
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6);
    this.geo = g;
    this.mat = new THREE.ShaderMaterial({
      vertexShader: VERT,
      fragmentShader: FRAG,
      uniforms: { uScale: { value: 900 } },
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      fog: false,
    });
    const p = new THREE.Points(g, this.mat);
    p.frustumCulled = false;
    p.visible = false;
    p.renderOrder = 7;
    p.userData.owner = 'swamp.wisps';
    p.userData.noOriginShift = true; // rebuilt from ABSOLUTE data every frame
    this.points = p;
    ctx.engine.scene.add(p);
    try {
      warmMaterials(ctx, [{ material: this.mat, points: true, geometry: g }]);
    } catch {
      /* best effort */
    }
    if (ctx.damage) {
      this.unsub.push(
        ctx.events.on('damage.hit', (e) => {
          if (this.phase === 'off') return;
          const k = e.input.kind;
          if (k !== 'bullet' && k !== 'explosion' && k !== 'beam' && k !== 'impact') return;
          this.hit(e.input.position, Math.max(3, Math.min(12, e.input.radius)));
        }),
      );
    }
  }

  private focusAbs(out: THREE.Vector3): THREE.Vector3 {
    const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    const o = this.ctx.origin.offset;
    return out.set(f.x + o.x, f.y, f.z + o.z);
  }

  /** Light them now ~70 m ahead of the focus (night or not). Returns a line for the command. */
  spawn(forced: boolean): string {
    const ctx = this.ctx;
    const f = this.focusAbs(_p);
    let yaw = 0;
    try {
      yaw = ctx.control.handoff().yaw;
    } catch {
      /* none */
    }
    this.boat = nearestRiverboat(f.x, f.z, CFG.wisps.boatReach);
    // ahead of you, bent toward the boat
    let dx = Math.sin(yaw);
    let dz = Math.cos(yaw);
    if (this.boat) {
      const bx = this.boat.x - f.x;
      const bz = this.boat.z - f.z;
      const bl = Math.sqrt(bx * bx + bz * bz) || 1;
      dx = dx * 0.4 + (bx / bl) * 0.6;
      dz = dz * 0.4 + (bz / bl) * 0.6;
      const l = Math.sqrt(dx * dx + dz * dz) || 1;
      dx /= l;
      dz /= l;
    }
    this.ax = f.x + dx * CFG.wisps.ahead;
    this.az = f.z + dz * CFG.wisps.ahead;
    this.phase = 'guide';
    this.forced = forced;
    this.fadeIn = 0;
    this.t = Math.random() * 100;
    this.alive.fill(1);
    this.seedPositions();
    this.points.visible = true;
    const b = this.boat;
    if (!b) return '✨ the wisps are out ~70 m ahead — no sunken riverboat within reach, they just drift';
    const d = Math.sqrt((b.x - f.x) ** 2 + (b.z - f.z) ** 2);
    return `✨ eight pale lights drift ~70 m ahead of you · follow them: they lead to ${b.name}, a sunken riverboat ${d >= 1000 ? `${(d / 1000).toFixed(1)} km` : `${Math.round(d)} m`} away`;
  }

  /** Put them out (command / leaving the swamp). */
  stop(): void {
    this.phase = 'off';
    this.points.visible = false;
    this.forced = false;
  }

  private seedPositions(): void {
    this.layout(0);
    for (let i = 0; i < N; i++) {
      for (let g = 0; g < GHOSTS; g++) {
        const h = (i * GHOSTS + g) * 3;
        this.hist[h] = this.wx[i];
        this.hist[h + 1] = this.wy[i];
        this.hist[h + 2] = this.wz[i];
      }
    }
  }

  /** Where each wisp is around the anchor this frame (ABSOLUTE). */
  private layout(swirl: number): void {
    const wl = CONFIG.world.waterLevel;
    const t = this.t;
    const b = this.boat;
    for (let i = 0; i < N; i++) {
      const ph = i * 2.399;
      if (swirl > 0 && b) {
        // spiral up around the wreck's funnels, tightening
        const k = Math.min(1, swirl / CFG.wisps.swirlS);
        const r = 22 * (1 - k) + 3;
        const a = ph + t * (1.4 + 2.2 * k);
        this.wx[i] = b.x + Math.cos(a) * r;
        this.wz[i] = b.z + Math.sin(a) * r;
        this.wy[i] = wl + 4 + 18 * k + Math.sin(t * 3 + ph) * 1.2;
      } else {
        const r = 5 + 9 * (0.5 + 0.5 * Math.sin(t * 0.37 + ph * 1.7));
        const a = ph + t * (0.25 + 0.05 * (i % 3));
        this.wx[i] = this.ax + Math.cos(a) * r;
        this.wz[i] = this.az + Math.sin(a) * r;
        this.wy[i] = wl + 1.6 + 1.4 * (0.5 + 0.5 * Math.sin(t * 1.3 + ph * 2.1));
      }
    }
  }

  private hit(pos: THREE.Vector3, r: number): void {
    const o = this.ctx.origin.offset;
    const ax = pos.x + o.x;
    const az = pos.z + o.z;
    for (let i = 0; i < N; i++) {
      if (!this.alive[i]) continue;
      const d2 = (this.wx[i] - ax) ** 2 + (this.wy[i] - pos.y) ** 2 + (this.wz[i] - az) ** 2;
      if (d2 > r * r) continue;
      this.alive[i] = 0;
      this.popped++;
      const ctx = this.ctx;
      _p.set(this.wx[i] - o.x, this.wy[i], this.wz[i] - o.z);
      ctx.fx.flash?.(_p.x, _p.y, _p.z, 6, 0.6, 90);
      ctx.fx.sparks(_p, _p.set(0, 1, 0), 1.2);
      this.onPop(this.wx[i], this.wz[i]);
      break;
    }
  }

  update(dt: number): void {
    const ctx = this.ctx;
    const near = this.isNear();
    const W = CFG.wisps;
    const low = (ctx.quality.current.particleScale ?? 1) < 0.4 || !W.enabled;
    if (this.cool > 0) this.cool -= dt;
    // automatic: after dark, low over the swamp, a boat in reach
    if (this.phase === 'off') {
      this.checkT -= dt;
      if (this.checkT <= 0 && !low && near && this.cool <= 0) {
        this.checkT = 3;
        const night = ctx.env.nightFactor ?? 0;
        const cam = ctx.engine.camera.position;
        if (night > W.night && cam.y < 160) this.spawn(false);
      }
      return;
    }
    if (low || (!near && !this.forced)) {
      this.stop();
      return;
    }
    this.t += dt;
    this.fadeIn = Math.min(1, this.fadeIn + dt / 2.5);
    const f = this.focusAbs(_p);
    const b = this.boat;
    if (this.phase === 'guide') {
      const dx = this.ax - f.x;
      const dz = this.az - f.z;
      const dp = Math.sqrt(dx * dx + dz * dz);
      if (dp > W.lose) {
        // lost them: they come back ahead of you
        this.spawn(this.forced);
        return;
      }
      if (b) {
        const bx = b.x - this.ax;
        const bz = b.z - this.az;
        const bd = Math.sqrt(bx * bx + bz * bz);
        if (bd < 25) {
          this.phase = 'swirl';
          this.swirlT = 0;
          this.arrivals++;
          ctx.events.emit('swamp.wisps', { arrived: true, name: b.name });
        } else if (dp < W.lead) {
          // you follow: drift on (faster when you are fast), meandering between the trees
          let sp = W.speed;
          const lv = ctx.control?.active?.focus ? Math.abs(ctx.vehicle?.state?.speed ?? 0) : 0;
          if (ctx.game.mode === 'car') sp = Math.max(sp, lv * 1.05);
          const k = (sp * dt) / bd;
          const side = Math.sin(this.t * 0.31) * 0.45;
          this.ax += (bx + -bz * side) * k;
          this.az += (bz + bx * side) * k;
        }
      }
      this.layout(0);
    } else {
      this.swirlT += dt;
      this.layout(this.swirlT);
      if (this.swirlT >= W.swirlS + 1.5) {
        this.stop();
        this.cool = W.cool;
        return;
      }
    }
    this.write(dt);
  }

  private write(dt: number): void {
    const o = this.ctx.origin.offset;
    const pos = this.geo.getAttribute('position') as THREE.BufferAttribute;
    const size = this.geo.getAttribute('aSize') as THREE.BufferAttribute;
    const alpha = this.geo.getAttribute('aAlpha') as THREE.BufferAttribute;
    const P = pos.array as Float32Array;
    const S = size.array as Float32Array;
    const A = alpha.array as Float32Array;
    this.histT -= dt;
    const shiftHist = this.histT <= 0;
    if (shiftHist) this.histT = 0.07;
    const swirlFade = this.phase === 'swirl' ? Math.max(0, 1 - Math.max(0, this.swirlT - CFG.wisps.swirlS * 0.6) / (CFG.wisps.swirlS * 0.4 + 1.5)) : 1;
    for (let i = 0; i < N; i++) {
      const h0 = i * GHOSTS * 3;
      if (shiftHist) {
        for (let g = GHOSTS - 1; g > 0; g--) {
          const a = h0 + g * 3;
          const b = h0 + (g - 1) * 3;
          this.hist[a] = this.hist[b];
          this.hist[a + 1] = this.hist[b + 1];
          this.hist[a + 2] = this.hist[b + 2];
        }
      }
      this.hist[h0] = this.wx[i];
      this.hist[h0 + 1] = this.wy[i];
      this.hist[h0 + 2] = this.wz[i];
      // each wisp goes out at its own moment of the swirl
      const own = this.phase === 'swirl' ? Math.max(0, Math.min(1, swirlFade * 1.6 - (i / N) * 0.6)) : 1;
      const flick = 0.8 + 0.2 * Math.sin(this.t * 7.3 + i * 4.1);
      for (let g = 0; g < GHOSTS; g++) {
        const v = i * GHOSTS + g;
        const h = h0 + g * 3;
        P[v * 3] = this.hist[h] - o.x;
        P[v * 3 + 1] = this.hist[h + 1];
        P[v * 3 + 2] = this.hist[h + 2] - o.z;
        S[v] = (g === 0 ? 2.6 : 1.7 - g * 0.35) * CFG.wisps.size;
        A[v] = this.alive[i] ? this.fadeIn * own * flick * (g === 0 ? 1 : 0.35 / g) : 0;
      }
    }
    pos.needsUpdate = true;
    size.needsUpdate = true;
    alpha.needsUpdate = true;
  }

  dispose(): void {
    for (const u of this.unsub) u();
    this.unsub.length = 0;
    this.points.removeFromParent();
    this.geo.dispose();
    this.mat.dispose();
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** B10: the wisps reached their riverboat (they swirl and go out). */
    'swamp.wisps': { arrived: boolean; name: string };
  }
}
