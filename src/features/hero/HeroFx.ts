import * as THREE from 'three';
import RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import { warmMaterials } from '../../core/warm';
import type { FxKit } from '../../fx/kit';
import { CELL, RAMP } from '../../fx/textures';
import type { GameContext } from '../../game/contracts';
import { len2, len3 } from '../../npc/nogc';
import type { DebrisLook } from '../damage/types';
import { HERO } from './config';

const rr = (a: number, b: number) => a + Math.random() * (b - a);
const TAU = Math.PI * 2;
const UP = new THREE.Vector3(0, 1, 0);
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();
const _qq = new THREE.Quaternion();
const _half = new THREE.Vector3();
const _rot = { x: 0, y: 0, z: 0, w: 1 };
const _cp = { x: 0, y: 0, z: 0 };
const _bt = { x: 0, y: 0, z: 0 };
const _bw = { x: 0, y: 0, z: 0 };
const DUST = new Float32Array(3);
/** D04 makes a bowl + rim from this crater radius (m); below it only a scorch (types.ts header): we draw our own. */
const D04_MIN_RC = 2.5;
/** An impact point further than this (m) from D04's ground (a roof, a ship deck, a rubble heap) gets no D04 crater. */
const D04_GROUND_TOL = 2;
export type HeroCraterKind = 'crater' | 'dirt' | 'molten';
export interface HeroCraterOpts {
  kind?: HeroCraterKind;
  /** Molten heat 0..1 (glowing cracks cooling over a minute). */
  heat?: number;
  fire?: boolean;
  /** Rim height (m); default clamp(0.12 rc, 0.2, 12) like D04. */
  rim?: number;
  depth?: number;
  source: string;
}
/** Ki colours (linear-ish rgb) per form: base teal-white, gold, blue, violet. */
export const KI = {
  base: [0.55, 1.0, 0.95],
  gold: [1.0, 0.82, 0.32],
  blue: [0.45, 0.75, 1.0],
  violet: [0.78, 0.5, 1.0],
} as const;

/**
 * True when D04 would put a crater AT this impact point: its ground (`groundHeightNear`: street, terrain, viaduct
 * deck) is within 2 m of it. A roof, a ship deck, a rubble heap or a car roof is not: D04 would dig the street below.
 */
export function onCraterGround(ctx: GameContext, at: THREE.Vector3): boolean {
  try {
    const w = ctx.world;
    const g = w.groundHeightNear ? w.groundHeightNear(at.x, at.y, at.z) : w.groundHeightAt(at.x, at.z);
    return Number.isFinite(g) && Math.abs(at.y - g) <= D04_GROUND_TOL;
  } catch {
    return false;
  }
}

function kit(ctx: GameContext): FxKit | null {
  const k = (ctx.fx as unknown as { particleKit?: FxKit | null }).particleKit;
  return k && k.s && k.main && k.glow ? k : null;
}

function dustColor(ctx: GameContext, x: number, z: number): Float32Array {
  const f = (ctx.fx as unknown as { dustColorAt?: (x: number, z: number, out: Float32Array) => void }).dustColorAt;
  if (f) {
    try {
      f.call(ctx.fx, x, z, DUST);
      return DUST;
    } catch {
      /* world not ready */
    }
  }
  DUST[0] = 0.62;
  DUST[1] = 0.56;
  DUST[2] = 0.48;
  return DUST;
}

// ───────────────────────────── vapour cone (fallback until F15) ─────────────────────────────
const CONE_VERT = /* glsl */ `
varying vec2 vUv;
varying vec3 vN;
varying vec3 vView;
void main() {
  vUv = uv;
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vN = normalize(mat3(modelMatrix) * normal);
  vView = cameraPosition - wp.xyz;
  gl_Position = projectionMatrix * viewMatrix * wp;
}`;
const CONE_FRAG = /* glsl */ `
uniform float uA;
uniform float uT;
varying vec2 vUv;
varying vec3 vN;
varying vec3 vView;
void main() {
  float rim = 1.0 - abs(dot(normalize(vN), normalize(vView)));
  float streak = 0.62 + 0.38 * sin(vUv.x * 6.2831 * 11.0 + uT * 7.0) * sin(vUv.x * 6.2831 * 4.0 - uT * 3.0);
  float along = smoothstep(0.0, 0.35, vUv.y) * (1.0 - smoothstep(0.82, 1.0, vUv.y));
  float a = uA * pow(rim, 1.4) * along * streak;
  gl_FragColor = vec4(vec3(0.92, 0.97, 1.0) * 1.6, a);
}`;

/** One pooled additive cone: the shock cone at the sound barrier (0.45 s), apex at the hero, opening behind. */
class VapourCone {
  readonly mesh: THREE.Mesh;
  private readonly mat: THREE.ShaderMaterial;
  private t = -1;
  private readonly dir = new THREE.Vector3(0, 0, 1);
  constructor() {
    const g = new THREE.ConeGeometry(1, 1, 28, 1, true);
    g.translate(0, -0.5, 0); // apex at the origin, base toward −Y
    this.mat = new THREE.ShaderMaterial({
      vertexShader: CONE_VERT,
      fragmentShader: CONE_FRAG,
      uniforms: { uA: { value: 0 }, uT: { value: 0 } },
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });
    this.mesh = new THREE.Mesh(g, this.mat);
    this.mesh.frustumCulled = false;
    this.mesh.visible = false;
    this.mesh.renderOrder = 5;
    this.mesh.userData.perfOwner = 'hero';
  }
  start(vel: THREE.Vector3): void {
    this.t = 0;
    const l = vel.length();
    if (l > 1e-3) this.dir.copy(vel).multiplyScalar(1 / l);
    this.mesh.visible = true;
  }
  update(dt: number, at: THREE.Vector3, vel: THREE.Vector3): void {
    if (this.t < 0) return;
    this.t += dt;
    const life = 0.5;
    if (this.t >= life) {
      this.t = -1;
      this.mesh.visible = false;
      return;
    }
    const k = this.t / life;
    const l = vel.length();
    if (l > 50) this.dir.lerp(_a.copy(vel).multiplyScalar(1 / l), 0.5).normalize();
    this.mesh.position.copy(at).addScaledVector(this.dir, 0.6);
    this.mesh.quaternion.setFromUnitVectors(UP, this.dir);
    const R = 2.2 + 3.5 * Math.sqrt(k);
    this.mesh.scale.set(R, 3.2 + 6 * k, R);
    this.mat.uniforms.uA.value = 0.85 * (1 - k) * (1 - k) * Math.min(1, this.t * 30);
    this.mat.uniforms.uT.value = this.t;
  }
  get material(): THREE.Material {
    return this.mat;
  }
  get geometry(): THREE.BufferGeometry {
    return this.mesh.geometry;
  }
  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    this.mat.dispose();
  }
}

/**
 * H01 · the hero's effects, all through the fx GPU particle pools (0 extra draw calls) + ONE pooled vapour-cone mesh:
 * take-off dust ring + crack, superhero-landing crater (D04 bowl + rim / molten floor, else scorch + rubble rim; chips,
 * ground chunks, dust wall, ring push, F02 wave),
 * smash-through bursts, punch impacts, ki flares, and the surprise: speed draws the world (dust + leaves torn up,
 * parked cars rocked, trees knocked over, people bowled over) under a hero above 200 m/s.
 */
export class HeroFx {
  private cone: VapourCone | null = null;
  private ball: RAPIER_T.Ball | null = null;
  private wakeT = 0;
  private trailT = 0;
  private wakeSlow = 0;
  private pushC = new THREE.Vector3();
  private pushR = 0;
  private pushDv = 0;
  private pushUp = 0;
  /** Horizontal radius around the centre the push skips (H03: the hammered body lies there). */
  private pushInner = 0;
  private pushed = 0;
  /** The last landing's D04 crater: radius / rim (m), kind; rc 0 = none (particle decals). `hero status` + the landing shot. */
  readonly lastCrater = { rc: 0, rim: 0, kind: '' as '' | HeroCraterKind | 'mark' };
  private readonly pushFn = (col: RAPIER_T.Collider): boolean => {
    const ctx = this.ctx;
    if (this.pushed >= 24) return false;
    const tag = ctx.physics.tagOf(col.handle);
    let body = col.parent();
    if (!body) return true;
    if (!body.isDynamic()) {
      // kinematic traffic close to the hero becomes physical first
      if (tag?.kind !== 'parkedCar' || !ctx.features.traffic?.wake(col.handle)) return true;
      body = col.parent();
      if (!body || !body.isDynamic()) return true;
    }
    const p = body.translation(_bt);
    const dx = p.x - this.pushC.x, dy = p.y - this.pushC.y, dz = p.z - this.pushC.z;
    if (this.pushInner > 0 && dx * dx + dz * dz < this.pushInner * this.pushInner) return true;
    const d = len3(dx, dy, dz) || 0.001;
    const fall = Math.max(0, 1 - d / this.pushR);
    if (fall <= 0) return true;
    const m = body.mass();
    const dv = this.pushDv * fall;
    const hx = dx / d, hz = dz / d;
    body.applyImpulse({ x: hx * dv * m, y: (this.pushUp + Math.max(0, dy / d)) * dv * m, z: hz * dv * m }, true);
    // flip: roll about the horizontal axis perpendicular to the push
    const w = body.angvel(_bw);
    const spin = dv * 0.45 * (tag?.kind === 'parkedCar' ? 1 : 0.5);
    body.setAngvel({ x: w.x + hz * spin, y: w.y + rr(-0.6, 0.6), z: w.z - hx * spin }, true);
    this.pushed++;
    return true;
  };

  constructor(private ctx: GameContext) {}

  init(): void {
    this.cone = new VapourCone();
    this.ctx.engine.scene.add(this.cone.mesh);
    try {
      warmMaterials(this.ctx, [{ material: this.cone.material, geometry: this.cone.geometry }]);
    } catch (err) {
      reportError('[hero] vapour cone warm-up failed', err);
    }
  }

  dispose(): void {
    this.cone?.dispose();
    this.cone = null;
  }

  /** Per frame: the cone follows the hero. */
  update(dt: number, at: THREE.Vector3, vel: THREE.Vector3): void {
    this.cone?.update(dt, at, vel);
  }

  // ───────────────────────────── one-shots ─────────────────────────────
  /** The sound barrier: vapour cone + a flat white ring + glass shards on the ground within range below. */
  boom(at: THREE.Vector3, vel: THREE.Vector3, agl: number): void {
    this.cone?.start(vel);
    const k = kit(this.ctx);
    if (k) {
      const s = k.s;
      s.reset().pos(at);
      s.vx = vel.x * 0.3;
      s.vy = vel.y * 0.3;
      s.vz = vel.z * 0.3;
      s.drag = 3;
      s.life = 0.55;
      s.size0 = 2;
      s.size1 = 26;
      s.cell = CELL.RING;
      s.ramp = RAMP.SHOCK;
      s.heat = 0.4;
      s.tint(0.95, 0.98, 1, 0.75);
      k.glow.emit(s, k.time);
      // condensation puff hugging the cone
      for (let i = 0; i < 10; i++) {
        s.reset().pos(at);
        const a = rr(0, TAU);
        s.x += Math.cos(a) * 2.2;
        s.z += Math.sin(a) * 2.2;
        s.vx = vel.x * 0.15 + Math.cos(a) * 6;
        s.vy = vel.y * 0.15 + rr(-2, 2);
        s.vz = vel.z * 0.15 + Math.sin(a) * 6;
        s.drag = 2.5;
        s.life = rr(0.5, 0.9);
        s.size0 = 1.6;
        s.size1 = rr(4, 7);
        s.rot = rr(0, TAU);
        s.cell = CELL.WISP;
        s.ramp = RAMP.VAPOR;
        s.tint(1, 1, 1, 0.5);
        k.main.emit(s, k.time);
      }
    }
    // windows below shatter (F15 adds the full boom carpet)
    if (agl < HERO.boomGlassRange) {
      const fx = this.ctx.fx;
      const n = Math.round(6 * (1 - agl / HERO.boomGlassRange)) + 1;
      for (let i = 0; i < n; i++) {
        const a = rr(0, TAU), d = rr(0, 60 + agl * 0.4);
        _a.set(at.x + Math.cos(a) * d, 0, at.z + Math.sin(a) * d);
        _a.y = this.ground(_a.x, _a.z) + rr(1, 9);
        fx.glassShards(_a, 14);
      }
    }
  }

  /** Take-off: a crack of dust ring on the ground + a flat shock ring + a few chips. */
  takeoff(feet: THREE.Vector3, power: number): void {
    const k = kit(this.ctx);
    if (!k) return;
    const s = k.s;
    const col = dustColor(this.ctx, feet.x, feet.z);
    const n = Math.max(8, Math.round(22 * k.q * (0.6 + 0.4 * power)));
    for (let i = 0; i < n; i++) {
      const a = (i / n) * TAU + rr(-0.12, 0.12);
      const sp = rr(9, 16) * (0.7 + 0.5 * power);
      s.reset();
      s.x = feet.x + Math.cos(a) * 0.6;
      s.y = feet.y + 0.25;
      s.z = feet.z + Math.sin(a) * 0.6;
      s.vx = Math.cos(a) * sp;
      s.vy = rr(0.5, 2.5);
      s.vz = Math.sin(a) * sp;
      s.air(2.6, k.wind, -0.4);
      s.floor = feet.y;
      s.life = rr(1.2, 2.2);
      s.size0 = rr(0.5, 0.9);
      s.size1 = rr(2.2, 3.6) * (0.8 + 0.4 * power);
      s.rot = rr(0, TAU);
      s.spin = rr(-0.6, 0.6);
      s.turb = 0.2;
      s.cell = i & 1 ? CELL.DUST : CELL.SMOKE_B;
      s.ramp = RAMP.DUST;
      s.tint(col[0], col[1], col[2], 0.85);
      k.main.emit(s, k.time);
    }
    // flat ring on the ground
    s.reset();
    s.x = feet.x;
    s.y = feet.y + 0.08;
    s.z = feet.z;
    s.stretch = -1;
    s.life = 0.45;
    s.size0 = 0.8;
    s.size1 = 9 + 5 * power;
    s.rot = rr(0, TAU);
    s.cell = CELL.RING;
    s.ramp = RAMP.SHOCK;
    s.heat = 0.3;
    s.tint(1, 1, 1, 0.8);
    k.glow.emit(s, k.time);
    this.chips(feet, 6, 7, col);
  }

  /**
   * A D04 crater under a hero impact (`ctx.craters.add`, LOCAL `at` on the surface hit), only where D04's ground IS that
   * point (`onCraterGround`) and rc ≥ 2.5 m. Returns the rim height (m): > 0 = a bowl with a drivable rim (a real
   * terrain bowl when D04 cuts it), 0 = drawn without a rim (a dusty dent, a scorch on a bridge deck), −1 = nothing
   * (no D04, water, too small, a roof: draw your own).
   */
  crater(at: THREE.Vector3, rc: number, o: HeroCraterOpts): number {
    const cr = this.ctx.craters;
    if (!cr || !(rc >= D04_MIN_RC) || !onCraterGround(this.ctx, at)) return -1;
    const kind = o.kind ?? 'crater';
    const rim = kind === 'dirt' ? 0 : o.rim ?? Math.min(12, Math.max(0.2, 0.12 * rc));
    let id = -1;
    try {
      id = cr.add({ position: at, radius: rc, kind, rim: kind === 'dirt' ? undefined : rim, depth: o.depth, fire: o.fire, heat: o.heat, source: o.source });
    } catch (err) {
      reportError('[hero] craters.add failed', err);
    }
    if (id < 0) return -1;
    // the lowest ground well below the impact = a bridge / viaduct deck: D04 only scorched it
    const deck = this.ground(at.x, at.z) < at.y - D04_GROUND_TOL;
    const lc = this.lastCrater;
    lc.rc = rc;
    lc.kind = deck ? 'mark' : kind;
    lc.rim = deck ? 0 : rim;
    return lc.rim;
  }

  /**
   * Superhero landing: a D04 crater (a dusty dent below 2 × landSpeed; above it a blasted bowl with a drivable rim, a
   * real terrain bowl on open ground from rc 20; molten past ~Mach 1.3 or with `o.heat`), D01, the dust wall, chips,
   * chunks of ground thrown out of the bowl, a ring push of radius 10 + v / 8, people knocked, an F02 wave. Without
   * D04 (or on a roof / ship deck): scorch decals, and a rubble rim when fast.
   * o.damage false = no D01 (H03 applies its own) · o.spare = horizontal radius (m) the pushes / knocks skip (the
   * hammered car or person lies there) · o.decal false = no scorch decals (the caller's D04 crater) · o.crater false =
   * no D04 crater here (the caller made one) · o.effect = H04 effect size (crater × effect^0.3) · o.heat = molten 0..1.
   * Returns the D04 rim height (m) like `crater()` (−1 = no D04 crater).
   */
  landing(at: THREE.Vector3, n: THREE.Vector3, speed: number, sourceRef: unknown, o?: { damage?: boolean; source?: string; spare?: number; decal?: boolean; crater?: boolean; effect?: number; heat?: number }): number {
    const ctx = this.ctx;
    const v = Math.max(0, speed);
    const R = 10 + v / 8;
    const crater = Math.min(26, 1.6 + v / 28);
    const k = kit(ctx);
    const col = dustColor(ctx, at.x, at.z);
    // D01 first (dents, cracks, broken things), then the ring push and the wave (H03's hammer-fist applies its own)
    if (o?.damage !== false) {
      try {
        ctx.damage?.apply({ position: at, radius: Math.min(40, 3 + v / 25), impulse: Math.min(60, 6 + v / 12), kind: 'impact', source: o?.source ?? 'hero.land', sourceRef, normal: n });
      } catch (err) {
        reportError('[hero] landing damage failed', err);
      }
    }
    // D04 (D01 'impact' never auto-craters): hops leave a dusty dent (no rim to litter the streets with kickers),
    // real landings a bowl with a drivable rim, dives past ~Mach 1.3 (or Violet ki) a molten floor that glows and cools
    let rim = -1;
    if (o?.crater !== false) {
      const rc = crater * Math.pow(Math.max(1, o?.effect ?? 1), 0.3);
      const fast = v >= 2 * HERO.landSpeed;
      const heat = Math.min(1, Math.max(0, (v - 450) / 450) + (fast ? Math.max(0, o?.heat ?? 0) : 0));
      const kind: HeroCraterKind = heat > 0.05 ? 'molten' : fast ? 'crater' : 'dirt';
      rim = this.crater(at, rc, { kind, heat: kind === 'molten' ? heat : undefined, fire: heat > 0.5 && rc >= 12, source: o?.source ?? 'hero.land' });
      if (rim < 0) this.lastCrater.rc = 0;
    }
    const spare = Math.max(0, o?.spare ?? 0);
    this.ringPush(at, R, Math.min(26, 5 + v / 18), 0.55, spare);
    // after the push (its 24-body budget is for the cars and props already there)
    if (o?.crater !== false) this.ejecta(at, this.lastCrater.rc > 0 && rim >= 0 ? this.lastCrater.rc : crater, v);
    try {
      ctx.npcs.ragdollBlast?.(at, R, Math.min(28, 8 + v / 16));
      const rag = ctx.ragdolls;
      if (spare > 0 && rag?.ringImpulse) rag.ringImpulse(at, spare, R, Math.min(20, 5 + v / 22), 0.5);
      else rag?.impulseAt(at, R, Math.min(28, 8 + v / 16), 0.5);
    } catch (err) {
      reportError('[hero] landing knock failed', err);
    }
    const sw = ctx.features.shockwave;
    if (sw && v > 70) {
      try {
        sw.spawn({ position: at, tier: v > 220 ? 'medium' : 'small', strength: Math.min(1.4, 0.5 + v / 500), inner: R, source: o?.source ?? 'hero.land', pure: true, damage: false });
      } catch (err) {
        reportError('[hero] landing wave failed', err);
      }
    }
    if (v > 260 && rim < 0 && Math.abs(at.y - this.ground(at.x, at.z)) < D04_GROUND_TOL) {
      // no D04 rim: heaps of rubble round the bigger craters (D01 rubble, drivable); never under a roof / deck
      const piles = v > 600 ? 6 : 4;
      try {
        for (let i = 0; i < piles; i++) {
          const a = (i / piles) * TAU + rr(-0.3, 0.3);
          _c.set(at.x + Math.cos(a) * crater * 1.15, 0, at.z + Math.sin(a) * crater * 1.15);
          _c.y = this.ground(_c.x, _c.z);
          ctx.damage?.rubble.addPile({ center: _c, halfX: Math.min(14, crater * 0.35), halfZ: Math.min(7, crater * 0.18), height: Math.min(5, crater * 0.18), yaw: -a + Math.PI / 2, look: 'dirt', smoke: i === 0 ? 10 : 0 });
        }
      } catch (err) {
        reportError('[hero] rubble rim failed', err);
      }
    }
    if (!k) return rim;
    const s = k.s;
    // scorch / crack decal (D04 drew the crater: none)
    for (let i = 0; i < 2 && o?.decal !== false && rim < 0; i++) {
      s.reset();
      s.x = at.x;
      s.y = at.y + 0.05 + i * 0.02;
      s.z = at.z;
      s.vx = n.x;
      s.vy = n.y;
      s.vz = n.z;
      s.stretch = -2;
      s.rot = rr(0, TAU);
      s.size0 = s.size1 = crater * (i === 0 ? 2.2 : 1.2);
      s.life = 90 + v * 0.1;
      s.cell = CELL.SCORCH;
      s.ramp = RAMP.SCORCH;
      if (i === 0) s.tint(0.16, 0.14, 0.13, 0.85);
      else s.tint(0.05, 0.045, 0.045, 0.95);
      k.decals.emit(s, k.time);
    }
    // dust wall racing outward
    const nn = Math.max(14, Math.round((28 + v / 8) * k.q));
    for (let i = 0; i < nn; i++) {
      const a = (i / nn) * TAU + rr(-0.1, 0.1);
      const sp = rr(14, 26) * (0.6 + Math.min(2, v / 200));
      s.reset();
      s.x = at.x + Math.cos(a) * crater * 0.4;
      s.y = at.y + 0.4;
      s.z = at.z + Math.sin(a) * crater * 0.4;
      s.vx = Math.cos(a) * sp;
      s.vy = rr(1, 5) * (0.5 + Math.min(1.5, v / 300));
      s.vz = Math.sin(a) * sp;
      s.air(1.8, k.wind, -0.5);
      s.floor = at.y;
      s.life = rr(2, 3.6);
      s.size0 = rr(1, 2);
      s.size1 = rr(4.5, 8) * (0.7 + Math.min(1.5, v / 300));
      s.rot = rr(0, TAU);
      s.spin = rr(-0.5, 0.5);
      s.turb = 0.3;
      s.cell = i & 1 ? CELL.BILLOW : CELL.DUST;
      s.ramp = RAMP.DUST;
      s.tint(col[0], col[1], col[2], 0.9);
      k.main.emit(s, k.time);
    }
    // a column of dust thrown up at the centre
    for (let i = 0; i < 8; i++) {
      s.reset();
      s.x = at.x + rr(-1, 1);
      s.y = at.y + 0.5;
      s.z = at.z + rr(-1, 1);
      s.vx = rr(-3, 3);
      s.vy = rr(6, 14) * (0.5 + Math.min(1.5, v / 300));
      s.vz = rr(-3, 3);
      s.air(1.2, k.wind, -1.2);
      s.life = rr(2, 3.2);
      s.size0 = 1.5;
      s.size1 = rr(5, 9);
      s.rot = rr(0, TAU);
      s.cell = CELL.SMOKE_A;
      s.ramp = RAMP.DUST;
      s.tint(col[0] * 0.9, col[1] * 0.9, col[2] * 0.9, 0.8);
      k.main.emit(s, k.time);
    }
    // the flat shock ring + flash
    s.reset();
    s.x = at.x;
    s.y = at.y + 0.1;
    s.z = at.z;
    s.stretch = -1;
    s.life = 0.6;
    s.size0 = 1;
    s.size1 = R * 2.2;
    s.rot = rr(0, TAU);
    s.cell = CELL.RING;
    s.ramp = RAMP.SHOCK;
    s.heat = 0.4;
    s.tint(1, 0.98, 0.95, 0.9);
    k.glow.emit(s, k.time);
    k.flash(at.x, at.y + 1.5, at.z, 800 + v * 6, 5, 20 + R, 0, 0.75, 0.95, 1);
    this.chips(at, Math.min(40, 10 + Math.round(v / 12)), 8 + Math.min(30, v / 14), col);
    return rim;
  }

  /**
   * Chunks of the ground torn out of the bowl (D01 debris: real bodies that bounce off cars and settle; over the
   * pool's cap they become fx fragments): 3 bursts at 0.45 rc thrown outward over the rim. Off on low quality.
   */
  private ejecta(at: THREE.Vector3, rc: number, v: number): void {
    const dmg = this.ctx.damage;
    const q = this.ctx.quality.level;
    if (!dmg || q === 'low' || v < 120) return;
    let look: DebrisLook = 'concrete';
    try {
      const m = this.ctx.world.surfaceAt(at.x, at.z);
      look = m === 'grass' || m === 'dirt' || m === 'sand' || m === 'foliage' || m === 'gravel' ? 'dirt' : m === 'rock' || m === 'snow' ? 'stone' : 'concrete';
    } catch {
      /* keep concrete */
    }
    const per = Math.min(q === 'high' ? 5 : 3, 1 + Math.round(v / 150));
    const size = Math.min(1.1, 0.35 + rc * 0.035);
    const out = 5 + Math.min(14, v / 40);
    const up = 5 + Math.min(12, v / 50);
    const a0 = rr(0, TAU);
    try {
      for (let i = 0; i < 3; i++) {
        const a = a0 + (i / 3) * TAU;
        const ca = Math.cos(a), sa = Math.sin(a);
        _c.set(at.x + ca * rc * 0.45, at.y + 0.4 + size, at.z + sa * rc * 0.45);
        _b.set(ca * out, up, sa * out);
        dmg.debris.burst(_c, { count: per, size, look, speed: 4 + Math.min(10, v / 60), velocity: _b });
      }
    } catch (err) {
      reportError('[hero] landing ejecta failed', err);
    }
  }

  /** Smash through a wall / car / plane: chips + dust + a flash at the hole. */
  smash(at: THREE.Vector3, n: THREE.Vector3, speed: number): void {
    const k = kit(this.ctx);
    if (!k) return;
    const s = k.s;
    const nn = Math.max(6, Math.round((10 + speed / 25) * k.q));
    for (let i = 0; i < nn; i++) {
      s.reset().pos(at);
      _a.set(rr(-1, 1), rr(-1, 1), rr(-1, 1)).addScaledVector(n, 1.4).normalize();
      const sp = rr(6, 18);
      s.vx = _a.x * sp;
      s.vy = _a.y * sp;
      s.vz = _a.z * sp;
      s.air(1.6, k.wind, -0.6);
      s.life = rr(1.4, 2.6);
      s.size0 = rr(0.6, 1.2);
      s.size1 = rr(3, 5.5);
      s.rot = rr(0, TAU);
      s.turb = 0.25;
      s.cell = i & 1 ? CELL.DUST : CELL.BILLOW;
      s.ramp = RAMP.DUST;
      s.tint(0.72, 0.68, 0.62, 0.85);
      k.main.emit(s, k.time);
    }
    this.chips(at, 14, 14, null, n);
    k.flash(at.x, at.y, at.z, 700, 9, 18, 0, 0.8, 0.95, 1);
  }

  /** A punch landing: impact ring + sparks of ki + a small dust puff. */
  punch(at: THREE.Vector3, dir: THREE.Vector3, power: number, kiCol: readonly number[]): void {
    const k = kit(this.ctx);
    if (!k) return;
    const s = k.s;
    s.reset().pos(at);
    s.life = 0.22;
    s.size0 = 0.3;
    s.size1 = 2.6 + 2 * power;
    s.rot = rr(0, TAU);
    s.cell = CELL.RING;
    s.ramp = RAMP.SHOCK;
    s.heat = 0.6;
    s.tint(kiCol[0], kiCol[1], kiCol[2], 0.95);
    k.glow.emit(s, k.time);
    const n = 8 + Math.round(8 * power);
    for (let i = 0; i < n; i++) {
      s.reset().pos(at);
      _a.set(rr(-1, 1), rr(-0.6, 1), rr(-1, 1)).addScaledVector(dir, 1.2).normalize();
      const sp = rr(8, 22);
      s.vx = _a.x * sp;
      s.vy = _a.y * sp;
      s.vz = _a.z * sp;
      s.drag = 3;
      s.life = rr(0.15, 0.35);
      s.size0 = 0.12;
      s.size1 = 0.04;
      s.stretch = 0.035;
      s.cell = CELL.SPARK;
      s.ramp = RAMP.SPARK;
      s.heat = 1.2;
      s.tint(kiCol[0], kiCol[1], kiCol[2], 1);
      k.glow.emit(s, k.time);
    }
    k.flash(at.x, at.y, at.z, 150 + 250 * power, 14, 9, 0, kiCol[0], kiCol[1], kiCol[2]);
  }

  /** A ki flare around the body (forms, a bolt soaked up, a burst): glow motes + a ring. */
  flare(at: THREE.Vector3, power: number, kiCol: readonly number[]): void {
    const k = kit(this.ctx);
    if (!k) return;
    const s = k.s;
    const n = Math.round(18 + 30 * power);
    for (let i = 0; i < n; i++) {
      const a = rr(0, TAU);
      const r = rr(0.3, 0.8);
      s.reset();
      s.x = at.x + Math.cos(a) * r;
      s.y = at.y + rr(-0.9, 0.9);
      s.z = at.z + Math.sin(a) * r;
      s.vx = Math.cos(a) * rr(0.5, 3) * (1 + power);
      s.vy = rr(2, 7) * (0.6 + power);
      s.vz = Math.sin(a) * rr(0.5, 3) * (1 + power);
      s.drag = 1.5;
      s.life = rr(0.4, 0.9);
      s.size0 = rr(0.25, 0.5);
      s.size1 = 0.05;
      s.cell = CELL.GLOW;
      s.ramp = RAMP.SPARK;
      s.heat = 1.4;
      s.tint(kiCol[0], kiCol[1], kiCol[2], 1);
      k.glow.emit(s, k.time);
    }
    s.reset().pos(at);
    s.life = 0.4;
    s.size0 = 0.6;
    s.size1 = 6 + 8 * power;
    s.rot = rr(0, TAU);
    s.cell = CELL.RING;
    s.ramp = RAMP.SHOCK;
    s.heat = 0.8;
    s.tint(kiCol[0], kiCol[1], kiCol[2], 0.9);
    k.glow.emit(s, k.time);
    k.flash(at.x, at.y, at.z, 200 + 500 * power, 7, 14, 0, kiCol[0], kiCol[1], kiCol[2]);
  }

  /** Blink: a vanishing / appearing streak of ki motes along the path. */
  streak(from: THREE.Vector3, to: THREE.Vector3, kiCol: readonly number[]): void {
    const k = kit(this.ctx);
    if (!k) return;
    const s = k.s;
    _b.subVectors(to, from);
    const len = _b.length();
    const n = Math.min(40, Math.max(6, Math.round(len / 6)));
    for (let i = 0; i < n; i++) {
      const t = i / n;
      s.reset();
      s.x = from.x + _b.x * t + rr(-0.3, 0.3);
      s.y = from.y + _b.y * t + rr(-0.3, 0.3);
      s.z = from.z + _b.z * t + rr(-0.3, 0.3);
      s.vx = _b.x / Math.max(1, len) * 6;
      s.vy = _b.y / Math.max(1, len) * 6;
      s.vz = _b.z / Math.max(1, len) * 6;
      s.drag = 4;
      s.life = rr(0.25, 0.5);
      s.size0 = 0.5;
      s.size1 = 0.05;
      s.stretch = 0.05;
      s.cell = CELL.SPARK;
      s.ramp = RAMP.SPARK;
      s.heat = 1.3;
      s.tint(kiCol[0], kiCol[1], kiCol[2], 1);
      k.glow.emit(s, k.time);
    }
  }

  /**
   * Per frame (30 Hz inside): a ki speed trail behind the body above 90 m/s, and in a form a rising aura of motes with
   * a soft halo. Nothing on low quality.
   */
  trail(dt: number, at: THREE.Vector3, vel: THREE.Vector3, speed: number, kiCol: readonly number[], aura: number): void {
    if (this.ctx.quality.level === 'low') return;
    this.trailT -= dt;
    if (this.trailT > 0) return;
    this.trailT = 1 / 30;
    const k = kit(this.ctx);
    if (!k) return;
    const s = k.s;
    if (speed > 90) {
      const inv = 1 / Math.max(1, speed);
      const n = speed > 343 ? 3 : 2;
      for (let i = 0; i < n; i++) {
        s.reset();
        s.x = at.x - vel.x * inv * rr(0.4, 1.6) + rr(-0.25, 0.25);
        s.y = at.y - vel.y * inv * rr(0.4, 1.6) + rr(-0.35, 0.35);
        s.z = at.z - vel.z * inv * rr(0.4, 1.6) + rr(-0.25, 0.25);
        s.vx = vel.x * 0.15;
        s.vy = vel.y * 0.15;
        s.vz = vel.z * 0.15;
        s.drag = 4;
        s.life = rr(0.25, 0.45);
        s.size0 = rr(0.3, 0.55);
        s.size1 = 0.04;
        s.stretch = speed > 200 ? 0.01 : 0;
        s.cell = CELL.GLOW;
        s.ramp = RAMP.SPARK;
        s.heat = 1.3;
        s.tint(kiCol[0], kiCol[1], kiCol[2], 0.9);
        k.glow.emit(s, k.time);
      }
    }
    if (aura > 0) {
      for (let i = 0; i < 3; i++) {
        const a = rr(0, TAU);
        const r = rr(0.25, 0.55);
        s.reset();
        s.x = at.x + Math.cos(a) * r;
        s.y = at.y + rr(-0.9, 0.5);
        s.z = at.z + Math.sin(a) * r;
        s.vx = vel.x * 0.9 + Math.cos(a) * 0.4;
        s.vy = vel.y * 0.9 + rr(1.5, 3.5) * aura;
        s.vz = vel.z * 0.9 + Math.sin(a) * 0.4;
        s.drag = 2;
        s.life = rr(0.35, 0.6);
        s.size0 = rr(0.25, 0.45) * aura;
        s.size1 = 0.03;
        s.cell = CELL.FLAME_A;
        s.ramp = RAMP.SPARK;
        s.heat = 1.5;
        s.tint(kiCol[0], kiCol[1], kiCol[2], 0.85);
        k.glow.emit(s, k.time);
      }
      s.reset().pos(at);
      s.vx = vel.x;
      s.vy = vel.y;
      s.vz = vel.z;
      s.life = 0.12;
      s.size0 = s.size1 = 1.6 + 0.6 * aura;
      s.cell = CELL.GLOW;
      s.ramp = RAMP.SPARK;
      s.heat = 0.6;
      s.tint(kiCol[0], kiCol[1], kiCol[2], 0.22 * aura);
      k.glow.emit(s, k.time);
    }
  }

  // ───────────────────────────── surprise: speed draws the world ─────────────────────────────
  /**
   * Above HERO.wakeSpeed within HERO.wakeAgl of the ground: dust and leaves are torn up under the hero, parked cars
   * rock, people are bowled over, trees fall (high quality). 25 Hz particles, 5 Hz physics.
   */
  wake(dt: number, at: THREE.Vector3, vel: THREE.Vector3, speed: number, agl: number): void {
    if (speed < HERO.wakeSpeed || agl > HERO.wakeAgl) {
      this.wakeT = 0;
      return;
    }
    const ctx = this.ctx;
    this.wakeT -= dt;
    this.wakeSlow -= dt;
    const close = 1 - agl / HERO.wakeAgl;
    const g = this.ground(at.x, at.z);
    _c.set(at.x, g, at.z);
    if (this.wakeT <= 0) {
      this.wakeT = 0.04;
      const k = kit(ctx);
      if (k) {
        const s = k.s;
        const col = dustColor(ctx, at.x, at.z);
        const hs = Math.max(1, len2(vel.x, vel.z));
        const fx = vel.x / hs, fz = vel.z / hs;
        let mat = 'asphalt';
        try {
          mat = ctx.world.surfaceAt(at.x, at.z);
        } catch {
          /* world */
        }
        const leafy = mat === 'grass' || mat === 'foliage' || mat === 'dirt';
        const n = Math.max(2, Math.round(5 * close * k.q));
        for (let i = 0; i < n; i++) {
          const side = i & 1 ? 1 : -1;
          s.reset();
          s.x = at.x + rr(-2, 2) - fx * rr(2, 12);
          s.y = g + 0.3;
          s.z = at.z + rr(-2, 2) - fz * rr(2, 12);
          // thrown sideways and up, dragged along the hero's path
          s.vx = -fz * side * rr(8, 20) + fx * rr(10, 40);
          s.vy = rr(4, 12) * (0.5 + close);
          s.vz = fx * side * rr(8, 20) + fz * rr(10, 40);
          s.air(2.2, k.wind, -0.6);
          s.floor = g;
          s.life = rr(1.4, 2.8);
          s.size0 = rr(0.8, 1.6);
          s.size1 = rr(3.5, 6.5);
          s.rot = rr(0, TAU);
          s.turb = 0.35;
          s.cell = i & 2 ? CELL.DUST : CELL.BILLOW;
          s.ramp = RAMP.DUST;
          s.tint(col[0], col[1], col[2], 0.8);
          k.main.emit(s, k.time);
        }
        if (leafy) {
          for (let i = 0; i < 4; i++) {
            s.reset();
            s.x = at.x + rr(-6, 6);
            s.y = g + 0.4;
            s.z = at.z + rr(-6, 6);
            s.vx = fx * rr(15, 40) + rr(-6, 6);
            s.vy = rr(5, 14);
            s.vz = fz * rr(15, 40) + rr(-6, 6);
            s.air(1.4, k.wind, -2.2);
            s.floor = g;
            s.life = rr(2, 4);
            s.size0 = s.size1 = rr(0.12, 0.25);
            s.rot = rr(0, TAU);
            s.spin = rr(-8, 8);
            s.turb = 0.8;
            s.cell = CELL.LEAF;
            s.ramp = RAMP.SOLID;
            s.tint(rr(0.3, 0.55), rr(0.45, 0.7), rr(0.15, 0.25), 1);
            k.main.emit(s, k.time);
          }
        }
      }
    }
    if (this.wakeSlow <= 0) {
      this.wakeSlow = 0.2;
      // parked cars rock in the wake, people are bowled over
      this.ringPush(_c, 10 + 6 * close, 2.2 + 4 * close, 0.8);
      try {
        ctx.npcs.ragdollHit?.(at.x, g + 1, at.z, 7 + 5 * close, vel.x * 0.06, 5 + 4 * close, vel.z * 0.06);
      } catch {
        /* npcs */
      }
      if (ctx.quality.level === 'high' && ctx.terrain?.hitTrees) {
        try {
          _half.set(7, 6, 7);
          _qq.identity();
          _a.set(at.x, g + 5, at.z);
          _b.copy(vel).multiplyScalar(0.06);
          ctx.terrain.hitTrees(_a, _qq, _half, _b);
        } catch {
          /* terrain */
        }
      }
    }
  }

  // ───────────────────────────── helpers ─────────────────────────────
  /** Every dynamic body (parked cars, props, debris) within r (outside `inner`, horizontal): pushed outward + up, cars rolled. */
  ringPush(center: THREE.Vector3, r: number, dv: number, up: number, inner = 0): number {
    const world = this.ctx.physics.world;
    if (!world || r <= 0) return 0;
    if (!this.ball) this.ball = new RAPIER.Ball(r);
    else this.ball.radius = r;
    this.pushC.copy(center);
    this.pushR = r;
    this.pushDv = dv;
    this.pushUp = up;
    this.pushInner = inner;
    this.pushed = 0;
    _cp.x = center.x;
    _cp.y = center.y;
    _cp.z = center.z;
    try {
      world.intersectionsWithShape(_cp, _rot, this.ball, this.pushFn, undefined, groups(G.ALL, G.PARKED | G.PROP | G.DEBRIS));
    } catch (err) {
      reportError('[hero] ring push failed', err);
    }
    return this.pushed;
  }

  private chips(at: THREE.Vector3, n: number, speed: number, col: Float32Array | null, dir?: THREE.Vector3): void {
    const k = kit(this.ctx);
    if (!k) return;
    const s = k.s;
    const m = Math.max(2, Math.round(n * k.q));
    for (let i = 0; i < m; i++) {
      s.reset().pos(at);
      _a.set(rr(-1, 1), rr(0.3, 1.2), rr(-1, 1));
      if (dir) _a.addScaledVector(dir, 1.2);
      _a.normalize();
      const sp = rr(0.4, 1) * speed;
      s.vx = _a.x * sp;
      s.vy = _a.y * sp;
      s.vz = _a.z * sp;
      s.air(0.3, k.wind, k.gravity);
      s.floor = at.y - 0.5;
      s.life = rr(1, 2.2);
      s.size0 = s.size1 = rr(0.08, 0.25);
      s.rot = rr(0, TAU);
      s.spin = rr(-10, 10);
      s.cell = CELL.CHIP;
      s.ramp = RAMP.SOLID;
      if (col) s.tint(col[0] * 0.8, col[1] * 0.8, col[2] * 0.8, 1);
      else s.tint(0.55, 0.53, 0.5, 1);
      k.main.emit(s, k.time);
    }
  }

  ground(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  }
}
