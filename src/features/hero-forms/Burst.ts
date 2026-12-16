import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { reportError } from '../../core/debugOverlay';
import { G, RAPIER, groups } from '../../core/Physics';
import { waterWall } from '../../fx/WorldFx';
import type { FxKit } from '../../fx/kit';
import { CELL, RAMP } from '../../fx/textures';
import type { GameContext } from '../../game/contracts';
import type { StrikeTarget } from '../stormstrike/Targeting';
import type { HeroSystem } from '../hero/HeroSystem';
import { HF } from './config';
import type { FormId } from './types';

const TAU = Math.PI * 2;
const rr = (a: number, b: number) => a + Math.random() * (b - a);
const _v = new THREE.Vector3();
const _a = new THREE.Vector3();
const _p = new THREE.Vector3();
const _ax = new THREE.Vector3(1, 0, 0);
const _col = new THREE.Color();
const _rot = { x: 0, y: 0, z: 0, w: 1 };
const _cp = { x: 0, y: 0, z: 0 };
const _tv = { x: 0, y: 0, z: 0 };
const MAXB = 8;

export function fxKit(ctx: GameContext): FxKit | null {
  const k = (ctx.fx as unknown as { particleKit?: FxKit | null }).particleKit;
  return k && k.s && k.main && k.glow ? k : null;
}

export interface BurstInfo {
  form: FormId;
  i: number;
  /** LOCAL centre of the ring (ground point on a ground burst, his centre in the air). */
  at: THREE.Vector3;
  ground: boolean;
  water: boolean;
  reach: number;
  bolts: number;
}

/**
 * H04 · the aura burst and Violet's lightning. The ring: F02 shockwave (reach 22/30/45/70 m, D01 annuli = windows and
 * facades), a D01 explosion at the core, the legacy `explosion` (NPCs ragdolled, props, towers, traffic, animals; no
 * car fireball: Fx.quietBlast), C03 impulses, cars / props pushed back, a ki flash in the aura colour; on the water a
 * splash, a ring wall of spray and a spray disc racing out; Violet adds 6 bolts on the nearest cars / props within
 * 40 m (E03 strike; fallback: flash + env lightning + an electric D01 hit) and flattens the trees in a ring.
 */
export class BurstFx {
  readonly last: BurstInfo = { form: 'base', i: 0, at: new THREE.Vector3(), ground: true, water: false, reach: 0, bolts: 0 };
  // bolt queue (real-time due), LOCAL targets
  private readonly bx = new Float64Array(MAXB);
  private readonly by = new Float64Array(MAXB);
  private readonly bz = new Float64Array(MAXB);
  private readonly bDue = new Float64Array(MAXB).fill(-1);
  private readonly bCar = new Uint8Array(MAXB);
  private readonly bSuper = new Uint8Array(MAXB);
  private readonly targets: StrikeTarget[] = [];
  private clock = 0;
  /** Bolts fired this session. */
  bolts = 0;
  /** Called on every bolt (the vortex pulses, the hero flares). */
  onBolt: ((p: THREE.Vector3) => void) | null = null;
  // candidate scan (cars first, then props), sorted by distance
  private readonly cd = new Float64Array(16);
  private readonly cx = new Float64Array(16);
  private readonly cy = new Float64Array(16);
  private readonly cz = new Float64Array(16);
  private readonly cc = new Uint8Array(16);
  private cn = 0;
  private qx = 0;
  private qz = 0;
  private ball: InstanceType<typeof RAPIER.Ball> | null = null;
  private readonly scanFn = (col: RAPIER_T.Collider): boolean => {
    const tag = this.ctx.physics.tagOf(col.handle);
    const car = tag?.kind === 'parkedCar';
    if (!car && tag?.kind !== 'prop' && tag?.kind !== 'staticProp') return true;
    const t = col.translation(_tv as RAPIER_T.Vector);
    const dx = t.x - this.qx, dz = t.z - this.qz;
    const d = Math.sqrt(dx * dx + dz * dz) + (car ? 0 : 25);
    if (d < 4) return true;
    // insertion into the 16 nearest (cars rank first: props get +25 m)
    let j = this.cn < 16 ? this.cn++ : 15;
    if (j === 15 && this.cn === 16 && d >= this.cd[15]) return true;
    while (j > 0 && this.cd[j - 1] > d) {
      this.cd[j] = this.cd[j - 1];
      this.cx[j] = this.cx[j - 1];
      this.cy[j] = this.cy[j - 1];
      this.cz[j] = this.cz[j - 1];
      this.cc[j] = this.cc[j - 1];
      j--;
    }
    this.cd[j] = d;
    this.cx[j] = t.x;
    this.cy[j] = t.y;
    this.cz[j] = t.z;
    this.cc[j] = car ? 1 : 0;
    return true;
  };

  constructor(private ctx: GameContext) {
    for (let i = 0; i < MAXB; i++) this.targets.push({ kind: 'ground', sub: 'ground', position: new THREE.Vector3(), height: 0, score: 0, ref: null });
  }

  /**
   * The burst of form index i at the hero (centre c LOCAL; floor = the ground under him, water = the surface or NaN).
   * cinematic = the end of a transformation (bigger flash), else an X burst.
   */
  fire(sys: HeroSystem, form: FormId, i: number, c: THREE.Vector3, floor: number, water: number, cinematic: boolean): BurstInfo {
    const ctx = this.ctx;
    const eff = HF.effect[i] ?? 1;
    const dmg = HF.damage[i] ?? 1;
    const reach = HF.waveR[i] ?? 30;
    const dmgR = HF.dmgR[i] ?? 10;
    const pushR = HF.pushR[i] ?? 15;
    const feet = c.y - 1.05;
    const agl = Math.max(0, feet - floor);
    const ground = agl < HF.groundAgl;
    const wet = water === water && c.y - water < HF.waterAgl && water >= floor - 0.5;
    const L = this.last;
    L.form = form;
    L.i = i;
    L.ground = ground && !(wet && water > floor);
    L.water = wet;
    L.reach = reach;
    L.bolts = 0;
    const at = L.at;
    if (wet && water >= floor) at.set(c.x, water, c.z);
    else if (ground) at.set(c.x, floor, c.z);
    else at.copy(c);
    _col.setHex(HF.color[i] ?? 0xffffff);
    const kiCol = sys.kiColor;
    // ── the light: a ki flash in the aura colour + the hero's own flare ──
    const k = fxKit(ctx);
    try {
      k?.flash(c.x, c.y + 0.5, c.z, (cinematic ? 2600 : 1400) * eff, 4.5, 40 + 25 * eff, 0, _col.r, _col.g, _col.b);
      sys.fxs.flare(c, 1, kiCol);
      if (L.ground) sys.fxs.takeoff(_p.set(c.x, floor, c.z), 1.2 + 0.5 * eff);
      this.flatRing(k, at, reach * 0.55, i, L.water);
    } catch (err) {
      reportError('[heroForms] burst light failed', err);
    }
    // ── the damage + reactions (D01 first: its legacy bridge sees the recent apply) ──
    try {
      ctx.fx.quietBlast?.(at.x, at.z, dmgR);
      ctx.damage?.apply({
        position: at, radius: dmgR, impulse: HF.dmgImpulse * Math.sqrt(dmg), kind: 'explosion', source: 'hero.form', sourceRef: sys, falloff: 'smooth',
      });
    } catch (err) {
      reportError('[heroForms] burst damage failed', err);
    }
    try {
      ctx.features.shockwave?.spawn({
        position: at, tier: 'medium', reach, strength: Math.min(2, 0.55 + 0.25 * i * Math.sqrt(dmg) * 0.6), inner: dmgR * 0.6,
        source: 'hero.form', airOnly: !L.ground && !L.water, damage: true,
      });
    } catch (err) {
      reportError('[heroForms] burst wave failed', err);
    }
    try {
      ctx.events.emit('explosion', { position: at, radius: dmgR, force: HF.force[i] ?? 0.5 });
      // the legacy event soots everyone within 1.5 r: not the hero who made it
      sys.character?.setSoot(0);
    } catch (err) {
      reportError('[heroForms] burst event failed', err);
    }
    try {
      const sp = HF.pushSpeed * Math.sqrt(Math.max(1, dmg)) * 0.75;
      ctx.ragdolls?.impulseAt(at, pushR, sp, 0.6);
      ctx.npcs.ragdollBlast?.(at, pushR, sp);
      sys.fxs.ringPush(at, pushR, 8 + 3 * i, 0.45, 1.2);
    } catch (err) {
      reportError('[heroForms] burst push failed', err);
    }
    // ── water: splash, a ring wall of spray, a spray disc racing out on the surface ──
    if (L.water && k) {
      try {
        const wy = water;
        _p.set(c.x, wy, c.z);
        const near = 1 - Math.min(1, Math.max(0, c.y - wy - 1) / HF.waterAgl);
        ctx.fx.splash?.({ position: _p, velocity: _v.set(0, -18 - 20 * near, 0), size: (3 + 3 * eff) * (0.4 + 0.6 * near) });
        waterWall(k, _p, _ax, 0, (5 + 4 * eff) * (0.5 + 0.5 * near), _v.set(0, 0, 0), (5 + 6 * eff) * (0.3 + 0.7 * near), wy);
        this.sprayDisc(k, _p, reach * 0.45, near, eff);
      } catch (err) {
        reportError('[heroForms] burst water failed', err);
      }
    } else if (L.ground && k) {
      this.dustSkirt(k, at, 3 + 2 * eff, eff);
    }
    // ── Violet: six bolts on what stands around him, the trees flattened in a ring ──
    if (form === 'violet') {
      L.bolts = this.scheduleBolts(at, HF.boltR, Math.max(0, Math.round(HF.bolts)));
      if (L.ground && ctx.quality.level !== 'low') {
        try {
          ctx.terrain?.blastTrees?.(at, HF.trees);
        } catch (err) {
          reportError('[heroForms] tree blast failed', err);
        }
      }
    }
    return L;
  }

  /** The ground-hugging ring of ki light racing out under him (glow pool, ground-aligned). */
  private flatRing(k: FxKit | null, at: THREE.Vector3, r: number, i: number, water: boolean): void {
    if (!k) return;
    const s = k.s;
    for (let n = 0; n < 2; n++) {
      s.reset();
      s.x = at.x;
      s.y = at.y + 0.12;
      s.z = at.z;
      s.floor = at.y + 0.1;
      s.stretch = -1;
      s.life = 0.55 + 0.25 * n;
      s.delay = n * 0.06;
      s.size0 = 1;
      s.size1 = r * (1 + 0.35 * n);
      s.rot = rr(0, TAU);
      s.cell = CELL.RING;
      s.ramp = RAMP.SHOCK;
      s.heat = 0.9;
      s.tint(_col.r, _col.g, _col.b, water ? 0.7 : 0.95 - 0.2 * n);
      k.glow.emit(s, k.time);
    }
    // a column of ki motes thrown up from his feet
    const m = Math.round((20 + 14 * i) * k.q);
    for (let n = 0; n < m; n++) {
      const a = rr(0, TAU);
      const sp = rr(6, 18);
      s.reset();
      s.x = at.x + Math.cos(a) * 0.6;
      s.y = at.y + 0.4;
      s.z = at.z + Math.sin(a) * 0.6;
      s.vx = Math.cos(a) * sp;
      s.vy = rr(2, 14);
      s.vz = Math.sin(a) * sp;
      s.drag = 2.2;
      s.life = rr(0.5, 1.1);
      s.size0 = rr(0.25, 0.5);
      s.size1 = 0.04;
      s.cell = CELL.GLOW;
      s.ramp = RAMP.SPARK;
      s.heat = 1.4;
      s.tint(_col.r, _col.g, _col.b, 1);
      k.glow.emit(s, k.time);
    }
  }

  /** Ground burst: a low skirt of dust thrown out of the cracks (F02 adds the big dust wall further out). */
  private dustSkirt(k: FxKit, at: THREE.Vector3, r: number, eff: number): void {
    const s = k.s;
    const n = Math.round(18 * k.q * Math.sqrt(eff));
    for (let j = 0; j < n; j++) {
      const a = (j / n) * TAU + rr(-0.15, 0.15);
      const sp = rr(10, 22) * Math.sqrt(eff);
      s.reset();
      s.x = at.x + Math.cos(a) * r * 0.4;
      s.y = at.y + 0.3;
      s.z = at.z + Math.sin(a) * r * 0.4;
      s.vx = Math.cos(a) * sp;
      s.vy = rr(0.5, 3);
      s.vz = Math.sin(a) * sp;
      s.air(2.4, k.wind, -0.3);
      s.floor = at.y;
      s.life = rr(1.4, 2.6);
      s.size0 = rr(0.8, 1.4);
      s.size1 = rr(3, 5.5) * Math.sqrt(eff);
      s.rot = rr(0, TAU);
      s.spin = rr(-0.5, 0.5);
      s.turb = 0.25;
      s.cell = j & 1 ? CELL.DUST : CELL.SMOKE_B;
      s.ramp = RAMP.DUST;
      s.tint(0.6, 0.56, 0.5, 0.8);
      k.main.emit(s, k.time);
    }
  }

  /** On the water: a disc of spray racing out along the surface from below him (droplets + mist + foam rings). */
  private sprayDisc(k: FxKit, at: THREE.Vector3, r: number, near: number, eff: number): void {
    const s = k.s;
    const n = Math.round((40 + 30 * eff) * k.q * (0.5 + 0.5 * near));
    for (let j = 0; j < n; j++) {
      const a = (j / n) * TAU + rr(-0.05, 0.05);
      const sp = rr(18, 34) * (0.6 + 0.4 * eff);
      s.reset();
      s.x = at.x + Math.cos(a) * 1.5;
      s.y = at.y + 0.3;
      s.z = at.z + Math.sin(a) * 1.5;
      s.vx = Math.cos(a) * sp;
      s.vy = rr(1.5, 6) * (0.5 + 0.5 * near);
      s.vz = Math.sin(a) * sp;
      s.air(1.6, k.wind, -6);
      s.floor = at.y;
      s.life = rr(0.9, 1.7);
      s.size0 = rr(0.4, 0.8);
      s.size1 = rr(1.6, 3.2);
      s.rot = rr(0, TAU);
      s.stretch = j & 1 ? 0.03 : 0;
      s.cell = j & 1 ? CELL.DROP : CELL.WISP;
      s.ramp = j & 1 ? RAMP.WATER : RAMP.MIST;
      s.tint(0.92, 0.97, 1, 0.85);
      k.main.emit(s, k.time);
    }
    for (let j = 0; j < 3; j++) {
      s.reset();
      s.x = at.x;
      s.y = at.y + 0.06;
      s.z = at.z;
      s.floor = at.y + 0.06;
      s.stretch = -1;
      s.cell = CELL.RING;
      s.ramp = RAMP.FOAM;
      s.size0 = 2;
      s.size1 = r * (0.7 + 0.3 * j);
      s.life = rr(1.8, 2.6);
      s.delay = j * 0.18;
      s.rot = rr(0, TAU);
      k.main.emit(s, k.time);
    }
  }

  /** Up to n bolts on the nearest cars (then props, then open ground) within r of at; returns how many. */
  private scheduleBolts(at: THREE.Vector3, r: number, n: number): number {
    const ctx = this.ctx;
    this.cn = 0;
    this.qx = at.x;
    this.qz = at.z;
    const world = ctx.physics.world;
    if (world) {
      if (!this.ball) this.ball = new RAPIER.Ball(r);
      else this.ball.radius = r;
      _cp.x = at.x;
      _cp.y = at.y + 2;
      _cp.z = at.z;
      try {
        world.intersectionsWithShape(_cp, _rot, this.ball, this.scanFn, undefined, groups(G.ALL, G.PARKED | G.PROP));
      } catch (err) {
        reportError('[heroForms] bolt scan failed', err);
      }
    }
    const m = Math.min(n, MAXB);
    for (let j = 0; j < m; j++) {
      const slot = j;
      if (j < this.cn) {
        this.bx[slot] = this.cx[j];
        this.by[slot] = this.cy[j] + (this.cc[j] ? 0.75 : 0.5);
        this.bz[slot] = this.cz[j];
        this.bCar[slot] = this.cc[j];
      } else {
        // open ground around him
        const a = rr(0, TAU);
        const d = rr(12, r);
        const x = at.x + Math.cos(a) * d;
        const z = at.z + Math.sin(a) * d;
        let gy = at.y;
        try {
          const g = ctx.world.groundHeightAt(x, z);
          if (Number.isFinite(g)) gy = g;
        } catch {
          /* world */
        }
        this.bx[slot] = x;
        this.by[slot] = gy;
        this.bz[slot] = z;
        this.bCar[slot] = 0;
      }
      this.bSuper[slot] = j === 0 ? 1 : 0;
      this.bDue[slot] = this.clock + 0.06 + j * HF.boltGap + rr(0, 0.04);
    }
    for (let j = m; j < MAXB; j++) this.bDue[j] = -1;
    return m;
  }

  /** Real time: fire due bolts. */
  update(realDt: number): void {
    this.clock += realDt;
    for (let j = 0; j < MAXB; j++) {
      const due = this.bDue[j];
      if (due < 0 || this.clock < due) continue;
      this.bDue[j] = -1;
      _a.set(this.bx[j], this.by[j], this.bz[j]);
      this.bolt(j, _a, this.bCar[j] === 1, this.bSuper[j] === 1);
    }
  }

  private bolt(j: number, to: THREE.Vector3, car: boolean, sup: boolean): void {
    const ctx = this.ctx;
    this.bolts++;
    const S = ctx.features.stormstrike;
    let ok = false;
    if (S) {
      const t = this.targets[j];
      t.kind = car ? 'car' : 'ground';
      t.sub = car ? 'car' : 'ground';
      t.position.copy(to);
      t.height = car ? 1.5 : 0;
      t.score = 0;
      t.ref = null;
      try {
        ok = S.strike({ to: t.position, exact: t, superbolt: sup, source: 'hero.violet' });
      } catch (err) {
        reportError('[heroForms] bolt failed', err);
      }
    }
    if (!ok) {
      // no E03: a flash, the env lightning, an electric D01 hit that sets cars burning
      try {
        const k = fxKit(ctx);
        k?.flash(to.x, to.y + 3, to.z, 4000, 9, 60, 0, 0.75, 0.6, 1);
        ctx.events.emit('lightning', { position: to, intensity: sup ? 1 : 0.7 });
        ctx.fx.sparks(to, _v.set(0, 1, 0), 1.4);
        ctx.damage?.apply({ position: to, radius: car ? 3.5 : 4, impulse: 8, kind: 'electric', source: 'hero.violet', falloff: 'smooth' });
      } catch (err) {
        reportError('[heroForms] fallback bolt failed', err);
      }
    }
    this.onBolt?.(to);
  }

  shift(dx: number, dz: number): void {
    for (let j = 0; j < MAXB; j++) {
      this.bx[j] -= dx;
      this.bz[j] -= dz;
    }
    this.last.at.x -= dx;
    this.last.at.z -= dz;
  }

  clear(): void {
    this.bDue.fill(-1);
  }
}
