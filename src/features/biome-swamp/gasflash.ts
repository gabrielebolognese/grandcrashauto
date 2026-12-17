import * as THREE from 'three';
import { CONFIG } from '../../config';
import { reportError } from '../../core/debugOverlay';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { hash2 } from '../../terrain/gen/noise';
import '../damage/types';
import '../wildfire/types';
import { CFG } from './config';
import { gasPocketsInRect, swampDepth, type GasPocket } from './sites';

/**
 * B10 · Swamp gas. Methane pockets lie under the swamp water on a 60 m lattice (sites.ts `gasPocketsInRect`): the
 * nearest ones bubble (fx.bubbles, round-robin, within 220 m of the camera). ANY explosion, beam or lightning over the
 * swamp within reach of a pocket ignites the field: a FIRE SHEET rolls out across the water surface 150–250 m in ~3 s
 * — a curtain of flame, methane-blue at its foot, orange tongues on top, a dim glowing carpet behind it — clipped to the
 * water along 56 rays (a ray stops at the shore), then burns on along its edge and dies away. Behind the front: D05 fire
 * seeds every ~15 m where it reaches a bank (reeds and stilt houses catch), D01 'fire' damage along the edge (the
 * village's houses burn), burning trees, floating fuel fires, a flash and a shock of slow-mo when you are close.
 * One draw per live sheet (≤ 2), ≤ 200 fx particles for 4 s. Floating origin: sheets keep ABSOLUTE centres.
 */

const RAYS = 56;
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const ZERO = new THREE.Vector3();

const VERT = /* glsl */ `
attribute vec3 aInfo; // x: 0 curtain foot · 1 curtain top · 2 carpet centre · 3 carpet rim; y: u around (0..1); z: seed
uniform float uTime;
uniform float uHeight;
uniform float uFade;
varying vec3 vInfo;
varying float vH;
float h1(float x) { return fract(sin(x * 127.1) * 43758.5453); }
float n1(float x) { float i = floor(x); float f = fract(x); f = f * f * (3.0 - 2.0 * f); return mix(h1(i), h1(i + 1.0), f); }
void main() {
  vec3 p = position;
  vInfo = aInfo;
  vH = 0.0;
  if (aInfo.x > 0.5 && aInfo.x < 1.5) {
    // flame tongues: jagged, flickering tops
    float u = aInfo.y * ${RAYS.toFixed(1)} * 1.5;
    float t = n1(u + uTime * 3.1) * 0.65 + n1(u * 2.7 - uTime * 5.3) * 0.35;
    vH = 0.35 + 0.65 * t;
    p.y += uHeight * vH * (0.6 + 0.4 * uFade);
  }
  gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
}`;

const FRAG = /* glsl */ `
uniform float uTime;
uniform float uFade;
uniform float uCarpet;
varying vec3 vInfo;
varying float vH;
void main() {
  vec3 col;
  float a;
  if (vInfo.x < 1.5) {
    // curtain: v = 0 at the foot … 1 at the tip (interpolated kind)
    float v = clamp(vInfo.x, 0.0, 1.0);
    vec3 blue = vec3(0.25, 0.5, 1.6);
    vec3 orange = vec3(1.9, 0.75, 0.18);
    vec3 yellow = vec3(1.8, 1.5, 0.6);
    col = mix(blue, orange, smoothstep(0.08, 0.45, v));
    col = mix(col, yellow, smoothstep(0.55, 0.95, v) * 0.6);
    float flick = 0.75 + 0.25 * sin(uTime * 23.0 + vInfo.y * 91.0 + vInfo.z * 7.0);
    a = (1.0 - smoothstep(0.6, 1.0, v)) * flick * uFade;
  } else {
    // the burning carpet behind the front: dim red-orange, brighter toward the rim
    float r = clamp(vInfo.x - 2.0, 0.0, 1.0);
    float flick = 0.6 + 0.4 * sin(uTime * 9.0 + vInfo.y * 40.0);
    col = mix(vec3(0.9, 0.25, 0.05), vec3(1.4, 0.55, 0.12), r);
    a = (0.12 + 0.3 * r) * flick * uCarpet;
  }
  gl_FragColor = vec4(col * a, a);
}`;

/** One fire sheet (ABSOLUTE centre; LOCAL mesh rebuilt in place every frame). */
class Sheet {
  readonly mesh: THREE.Mesh;
  readonly geo: THREE.BufferGeometry;
  readonly mat: THREE.ShaderMaterial;
  /** Reach along each ray (m) and the current front radius. */
  readonly reach = new Float32Array(RAYS);
  /** 1 = the ray's front ends on a bank (fire seeds there). */
  readonly bank = new Uint8Array(RAYS);
  readonly seeded = new Uint8Array(RAYS);
  ax = 0;
  az = 0;
  R = 200;
  t = 0;
  live = false;
  /** Front radius last frame (for the per-ray seeding / damage). */
  lastR = 0;
  dmgT = 0;
  fuelN = 0;

  constructor() {
    // vertices: curtain (RAYS+1) × 2 (foot, top) + carpet centre + (RAYS+1) rim
    const nv = (RAYS + 1) * 2 + 1 + (RAYS + 1);
    const pos = new Float32Array(nv * 3);
    const info = new Float32Array(nv * 3);
    for (let k = 0; k <= RAYS; k++) {
      const u = k / RAYS;
      info.set([0, u, hash2(7, k, 1, 5)], (k * 2) * 3);
      info.set([1, u, hash2(7, k, 2, 5)], (k * 2 + 1) * 3);
    }
    const c0 = (RAYS + 1) * 2;
    info.set([2, 0, 0], c0 * 3);
    for (let k = 0; k <= RAYS; k++) info.set([3, k / RAYS, 0], (c0 + 1 + k) * 3);
    const idx: number[] = [];
    for (let k = 0; k < RAYS; k++) {
      const a = k * 2;
      const b = a + 2;
      idx.push(a, b, a + 1, b, b + 1, a + 1);
    }
    for (let k = 0; k < RAYS; k++) idx.push(c0, c0 + 1 + k, c0 + 2 + k);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('aInfo', new THREE.BufferAttribute(info, 3));
    g.setIndex(idx);
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 400);
    this.geo = g;
    this.mat = sheetMaterial();
    const m = new THREE.Mesh(g, this.mat);
    m.frustumCulled = false;
    m.renderOrder = 6;
    m.visible = false;
    m.userData.owner = 'swamp.gas';
    m.userData.noOriginShift = true; // rebuilt from ABSOLUTE data every frame
    this.mesh = m;
  }
}

let MAT: THREE.ShaderMaterial | null = null;
function sheetMaterial(): THREE.ShaderMaterial {
  // one shared program; per-sheet uniforms → a clone sharing the program (same shader source)
  if (!MAT) {
    MAT = new THREE.ShaderMaterial({
      vertexShader: VERT,
      fragmentShader: FRAG,
      uniforms: { uTime: { value: 0 }, uHeight: { value: 6 }, uFade: { value: 1 }, uCarpet: { value: 1 } },
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      fog: false,
    });
    return MAT;
  }
  return MAT.clone();
}

export class SwampGas {
  /** Pockets near the camera (ABSOLUTE), refreshed when the camera moves. */
  readonly pockets: GasPocket[] = [];
  readonly sheets: Sheet[] = [];
  /** Flashes this session. */
  flashes = 0;
  lastFlash: { ax: number; az: number; R: number; t: number } | null = null;
  private scanX = 1e18;
  private scanZ = 1e18;
  private scanT = 0;
  private bubbleT = 0;
  private rr = 0;
  private readonly tmp: GasPocket[] = [];
  /** ABSOLUTE spots that flashed recently (no re-ignition for `cool` s). */
  private recent: { ax: number; az: number; t: number }[] = [];
  private time = 0;
  private readonly unsub: (() => void)[] = [];

  constructor(
    private ctx: GameContext,
    private isNear: () => boolean,
    /** A house / structure hook: the sheet's edge reached this ABSOLUTE point (the village burns). */
    private onEdge?: (ax: number, az: number, r: number) => void,
  ) {
    for (let i = 0; i < 2; i++) {
      const s = new Sheet();
      this.sheets.push(s);
      ctx.engine.scene.add(s.mesh);
    }
    try {
      warmMaterials(ctx, [{ material: this.sheets[0].mat, geometry: this.sheets[0].geo }]);
    } catch {
      /* warm-up is best effort */
    }
    // explosions / beams / lightning over the swamp ignite the gas (D01 bridges the legacy event: one path)
    if (ctx.damage) {
      this.unsub.push(
        ctx.events.on('damage.hit', (e) => {
          const k = e.input.kind;
          if (k !== 'explosion' && k !== 'beam' && k !== 'electric') return;
          if (e.input.source === 'swamp.gas') return;
          this.trigger(e.input.position, Math.max(4, e.input.radius));
        }),
      );
    } else {
      this.unsub.push(ctx.events.on('explosion', (e) => this.trigger(e.position, Math.max(4, e.radius ?? 8))));
    }
    this.unsub.push(ctx.events.on('physicsBudget.cleanup', () => this.clear()));
  }

  /** An explosion at a LOCAL point: the nearest pocket within reach (≤ r + 45 m, low enough) ignites. */
  trigger(pos: THREE.Vector3, r: number): boolean {
    if (!this.isNear()) return false;
    const o = this.ctx.origin.offset;
    const wl = CONFIG.world.waterLevel;
    if (pos.y > wl + Math.max(25, r * 1.6)) return false;
    const ax = pos.x + o.x;
    const az = pos.z + o.z;
    const reach = r + CFG.gas.reach;
    const list = gasPocketsInRect(ax - reach, az - reach, ax + reach, az + reach, this.tmp, 40);
    let best: GasPocket | null = null;
    let bd = reach * reach;
    for (const p of list) {
      const d = (p.ax - ax) ** 2 + (p.az - az) ** 2;
      if (d < bd) {
        bd = d;
        best = p;
      }
    }
    if (!best) return false;
    return this.ignite(best.ax, best.az, false);
  }

  /** Ignite at an ABSOLUTE point now (`force` = even without a pocket / in cooldown, as long as it's water). */
  ignite(ax: number, az: number, force: boolean): boolean {
    const now = this.time;
    if (!force) {
      for (const q of this.recent) if (now - q.t < CFG.gas.cool && (q.ax - ax) ** 2 + (q.az - az) ** 2 < CFG.gas.coolRadius ** 2) return false;
    }
    if (swampDepth(ax, az) < 0.05) return false;
    let s = this.sheets.find((x) => !x.live);
    if (!s) s = this.sheets.reduce((a, b) => (a.t > b.t ? a : b));
    this.start(s, ax, az);
    this.recent.push({ ax, az, t: now });
    if (this.recent.length > 12) this.recent.shift();
    return true;
  }

  private start(s: Sheet, ax: number, az: number): void {
    const ctx = this.ctx;
    const G = CFG.gas;
    s.ax = ax;
    s.az = az;
    s.R = G.minRadius + (G.maxRadius - G.minRadius) * hash2(CONFIG.game.seed, Math.floor(ax), Math.floor(az), 5501);
    s.t = 0;
    s.lastR = 0;
    s.dmgT = 0;
    s.fuelN = 0;
    s.live = true;
    s.seeded.fill(0);
    // clip each ray to the water: march 8 m steps, allow one dry step (a hummock), stop at the shore
    const step = 8;
    for (let k = 0; k < RAYS; k++) {
      const a = (k / RAYS) * Math.PI * 2;
      const c = Math.cos(a);
      const sn = Math.sin(a);
      let last = 0;
      let dry = 0;
      let bank = 1;
      for (let d = step; d <= s.R; d += step) {
        if (swampDepth(ax + c * d, az + sn * d) > 0.04) {
          last = d;
          dry = 0;
        } else if (++dry > 1) break;
        if (d + step > s.R) bank = 0;
      }
      s.reach[k] = Math.max(6, last);
      s.bank[k] = bank;
    }
    s.mesh.visible = true;
    this.step(s, 0); // vertices for this very frame
    this.flashes++;
    this.lastFlash = { ax, az, R: s.R, t: this.time };
    // the ignition: a methane WHUMP (flash, blast without fragments, a pillar of spray), slow-mo when close
    const o = ctx.origin.offset;
    const wl = CONFIG.world.waterLevel;
    _p.set(ax - o.x, wl + 1.5, az - o.z);
    try {
      ctx.fx.flash?.(_p.x, _p.y + 6, _p.z, 9, 1.4, 260);
      if (ctx.quality.current.particleScale > 0.4) {
        ctx.fx.explosionEx?.({ position: _p, radius: 14, kind: 'secondary', nearSurface: 'water', light: false });
        ctx.fx.splash?.({ position: _p, velocity: ZERO, size: 7 });
      } else ctx.fx.explosion(_p, 1.2);
      const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
      const dist = Math.sqrt((f.x - _p.x) ** 2 + (f.z - _p.z) ** 2);
      if (dist < 260) {
        ctx.cameraRig.shake(Math.min(1, 1.1 - dist / 300), 1.2);
        if (dist < 160) ctx.game.slowMo(0.35, 1.4);
      }
      ctx.events.emit('swamp.gasflash', { x: _p.x, z: _p.z, radius: s.R });
      // a little blast at the heart (birds off the trees, reeds flattened); never re-triggers the gas
      ctx.damage?.apply({ position: _p, radius: 16, impulse: 1800, kind: 'explosion', source: 'swamp.gas' });
    } catch (err) {
      reportError('[swamp] gas ignition', err);
    }
  }

  update(dt: number): void {
    this.time += dt;
    const ctx = this.ctx;
    const near = this.isNear();
    // pockets near the camera (rescan every 1 s when moved 30 m)
    this.scanT -= dt;
    const cam = ctx.engine.camera.position;
    const o = ctx.origin.offset;
    const cx = cam.x + o.x;
    const cz = cam.z + o.z;
    if (!near) {
      if (this.pockets.length) this.pockets.length = 0;
    } else if (this.scanT <= 0 && ((cx - this.scanX) ** 2 + (cz - this.scanZ) ** 2 > 900 || !this.pockets.length)) {
      this.scanT = 1;
      this.scanX = cx;
      this.scanZ = cz;
      const R = CFG.gas.bubbleRadius;
      gasPocketsInRect(cx - R, cz - R, cx + R, cz + R, this.pockets, 64);
    }
    // bubbles: round-robin over the pockets within reach (the camera low enough to see them)
    const P = this.pockets;
    if (P.length && cam.y < 220) {
      this.bubbleT -= dt;
      while (this.bubbleT <= 0) {
        this.bubbleT += CFG.gas.bubbleEvery;
        const p = P[this.rr++ % P.length];
        const d2 = (p.ax - cx) ** 2 + (p.az - cz) ** 2;
        if (d2 > CFG.gas.bubbleRadius ** 2) continue;
        _p.set(p.ax - o.x + (Math.random() - 0.5) * 2, CONFIG.world.waterLevel, p.az - o.z + (Math.random() - 0.5) * 2);
        ctx.fx.bubbles?.(_p, p.size);
      }
    }
    for (const s of this.sheets) if (s.live) this.step(s, dt);
  }

  /** Grow / burn / fade one sheet and rebuild its vertices (LOCAL). */
  private step(s: Sheet, dt: number): void {
    const ctx = this.ctx;
    const G = CFG.gas;
    s.t += dt;
    const T = G.spreadS;
    const x = Math.min(1, s.t / T);
    const ease = 1 - Math.pow(1 - x, 2.2);
    const frontR = s.R * ease;
    const total = T + G.burnS + G.fadeS;
    if (s.t >= total) {
      s.live = false;
      s.mesh.visible = false;
      return;
    }
    const fade = s.t < T + G.burnS ? 1 : 1 - (s.t - T - G.burnS) / G.fadeS;
    const u = s.mat.uniforms;
    u.uTime.value = this.time;
    u.uFade.value = fade;
    u.uHeight.value = G.height * (x < 1 ? 1 : 0.7);
    u.uCarpet.value = Math.max(0, 1 - s.t / (T + G.burnS + G.fadeS * 0.5)) * 1.2;
    const o = ctx.origin.offset;
    const wl = CONFIG.world.waterLevel + 0.06;
    const pos = s.geo.getAttribute('position') as THREE.BufferAttribute;
    const arr = pos.array as Float32Array;
    const lx = s.ax - o.x;
    const lz = s.az - o.z;
    const c0 = (RAYS + 1) * 2;
    arr[c0 * 3] = lx;
    arr[c0 * 3 + 1] = wl;
    arr[c0 * 3 + 2] = lz;
    for (let k = 0; k <= RAYS; k++) {
      const kk = k % RAYS;
      const a = (kk / RAYS) * Math.PI * 2;
      const r = Math.min(frontR, s.reach[kk]);
      const px = lx + Math.cos(a) * r;
      const pz = lz + Math.sin(a) * r;
      const i0 = k * 2 * 3;
      arr[i0] = px;
      arr[i0 + 1] = wl;
      arr[i0 + 2] = pz;
      arr[i0 + 3] = px;
      arr[i0 + 4] = wl;
      arr[i0 + 5] = pz;
      const ir = (c0 + 1 + k) * 3;
      arr[ir] = px;
      arr[ir + 1] = wl;
      arr[ir + 2] = pz;
    }
    pos.needsUpdate = true;
    // along the edge: fire seeds on the banks it reaches, D01 'fire' ticks, a few floating fuel fires, burnt trees
    if (x < 1 || s.t < T + 0.5) {
      for (let k = 0; k < RAYS; k++) {
        if (s.seeded[k] || !s.bank[k] || frontR < s.reach[k]) continue;
        s.seeded[k] = 1;
        if (k % 2) continue; // ~every 15 m of a 200 m front
        const a = (k / RAYS) * Math.PI * 2;
        const r = s.reach[k] + 4;
        _p.set(lx + Math.cos(a) * r, wl, lz + Math.sin(a) * r);
        try {
          _p.y = ctx.world.groundHeightAt(_p.x, _p.z);
          ctx.fire?.ignite(_p, 9, 0.85);
          this.onEdge?.(_p.x + o.x, _p.z + o.z, 10);
        } catch (err) {
          reportError('[swamp] gas seed', err);
        }
      }
    }
    s.dmgT -= dt;
    if (s.dmgT <= 0 && fade > 0.3) {
      s.dmgT = 0.35;
      const rr = Math.min(frontR, s.R);
      // the burning ring: D01 fire on everything the sheet passes (an annulus around the front)
      _p.set(lx, wl + 1, lz);
      try {
        ctx.damage?.apply({ position: _p, radius: rr + 6, innerRadius: Math.max(0, rr - 18), impulse: 0, damage: 22, kind: 'fire', source: 'swamp.gas', push: false, noDedupe: true });
        if (x < 1) ctx.terrain?.breakAt?.(_p, rr + 4, 'fire', 30);
        this.onEdge?.(s.ax, s.az, rr + 6);
      } catch (err) {
        reportError('[swamp] gas damage', err);
      }
      // a few floating fuel fires left burning on the water along the front (≤ 6 per sheet)
      if (s.fuelN < 6 && ctx.quality.current.particleScale > 0.4) {
        const k = Math.floor(Math.random() * RAYS);
        const a = (k / RAYS) * Math.PI * 2;
        const r = Math.min(frontR, s.reach[k]) * 0.92;
        if (r > 15) {
          s.fuelN++;
          _p.set(lx + Math.cos(a) * r, wl, lz + Math.sin(a) * r);
          _v.set(0, 0, 0);
          ctx.fx.fuelFire?.({ position: _p, velocity: _v, size: 4 + Math.random() * 4, duration: 5 + Math.random() * 4, onWater: true });
        }
      }
    }
  }

  /** Clear every sheet (cleanup / dispose). */
  clear(): void {
    for (const s of this.sheets) {
      s.live = false;
      s.mesh.visible = false;
    }
  }

  get burning(): number {
    let n = 0;
    for (const s of this.sheets) if (s.live) n++;
    return n;
  }

  dispose(): void {
    for (const u of this.unsub) u();
    this.unsub.length = 0;
    for (const s of this.sheets) {
      s.mesh.removeFromParent();
      s.geo.dispose();
      if (s.mat !== MAT) s.mat.dispose();
    }
    this.sheets.length = 0;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** B10: a swamp gas field ignited (LOCAL centre, the sheet's reach in m). */
    'swamp.gasflash': { x: number; z: number; radius: number };
  }
}
