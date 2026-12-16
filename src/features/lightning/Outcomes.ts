import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { G } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { CELL, RAMP } from '../../fx/textures';
import { TOOK } from '../stormstrike/Outcomes';
import type { StormStrikeApi } from '../stormstrike/StormStrike';
import type { StrikeTarget } from '../stormstrike/Targeting';
import { LC } from './config';
import type { XRay } from './XRay';
import { UP, fxKit, heroApi, heroMode, lastCarHandle, lowQ, nearestCar, rr, tier } from './util';
import { len2 } from '../../core/math';

/** Optional APIs of other lanes, duck-typed until they land. */
interface NpcsExt {
  /** C01: bodies dark with an emissive rim for `seconds`. */
  xray?(center: THREE.Vector3, radius: number, seconds: number): void;
  /** C03: ragdoll up to `max` people, pelvis x,y,z,yaw,scale into out; returns the count. */
  zap?(center: THREE.Vector3, radius: number, max: number, out: Float32Array): number;
}
interface FireLike {
  ignite?(pos: THREE.Vector3, radius: number, intensity?: number): void;
}
interface DamageLike {
  apply?(i: { position: THREE.Vector3; radius: number; impulse: number; kind: string; source?: string; damage?: number }): unknown;
}
interface BlastFx {
  blast?(o: { position: THREE.Vector3; tier?: string; radius?: number; style?: string; source?: string }): unknown;
}
type FlashFn = (x: number, y: number, z: number, peak: number, decay: number, distance: number, delay?: number, r?: number, g?: number, b?: number) => void;
/** TODO(V0x): T6's `vehicle.zap?(s)` (lights + turbo out). Until then: the PlayerVehicle internals, if present. */
interface VehicleZapLike {
  zap?(seconds: number): void;
  /** T6's engine stall (E03 calls it): its electrics already flicker the lamps, so F05 leaves the headlights alone. */
  stall?(seconds: number): void;
  turbo?: { charge: number };
  headlights?: { override: 'off' | 'low' | 'high' | null } | null;
}

// timed jobs (fixed pool: no allocation per strike)
const J_KNOCK = 0;
const J_SMOKE = 1;
const J_SPARKS = 2;
const J_AURA = 3;
const J_CHAIN = 4;

interface Job {
  active: boolean;
  kind: number;
  t: number;
  x: number;
  y: number;
  z: number;
  a: number;
  b: number;
  n: number;
  ref: unknown;
}

const MAX_JOBS = 48;
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _g = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();

/**
 * F05's ground-level outcomes, installed as E03's strike layer (runs before E03's own outcomes): people x-rayed then
 * launched, car electrics (sparks, alarm, lights + turbo out, fuel fire, blasts), trees split and burning, the hero
 * charging up, and a glowing Lichtenberg burn figure crawling over the ground. Timed follow-ups run from a pool.
 */
export class LightningOutcomes {
  private jobs: Job[] = [];
  private buf = new Float32Array(16 * 5);
  private zapEv = { position: new THREE.Vector3(), radius: 0, force: 0, knock: false, max: 0, out: null as Float32Array | null, count: 0 };
  private tmpT: StrikeTarget = { kind: 'ground', sub: 'ground', position: new THREE.Vector3(), height: 0, score: 0, ref: null };
  private lightsT = 0;
  private lightsSaved: 'off' | 'low' | 'high' | null | undefined = undefined;
  time = 0;
  people = 0;
  cars = 0;
  trees = 0;
  heroCharges = 0;
  lastText = '';
  /** Chain hops still to go for the strike in flight (source 'chain'). */
  chainLeft = 0;

  constructor(
    private ctx: GameContext,
    private S: StormStrikeApi,
    private xray: XRay,
  ) {
    for (let i = 0; i < MAX_JOBS; i++) this.jobs.push({ active: false, kind: 0, t: 0, x: 0, y: 0, z: 0, a: 0, b: 0, n: 0, ref: null });
  }

  // ───────────────────────────── the layer ─────────────────────────────
  /** E03 calls this on every ground-level impact; returns what F05 took over (TOOK mask). */
  apply(t: StrikeTarget, sup: boolean, source: string): number {
    const { ctx } = this;
    const p = t.position;
    // a tree takes the bolt in its crown and the current comes down the trunk: people sheltering under it get the
    // side flash, the burn figure spreads from its foot
    const tree = t.sub === 'tree';
    const gy = tree ? p.y - t.height : this.S.targeting.ground(p.x, p.z);
    const low = t.kind !== 'plane' && t.kind !== 'water' && (tree || p.y - gy < 7);
    if (this.heroAbsorbs(p)) return TOOK.HERO;
    let took = 0;
    _g.set(p.x, gy, p.z);
    if (low && this.zapPeople(_g, LC.sideRadius * (sup ? 1.4 : 1), LC.launchForce * (sup ? 1.3 : 1), this.maxPeople(), LC.knockDelay) > 0) took |= TOOK.PEOPLE;
    if (t.sub === 'car' || t.sub === 'playercar') {
      this.carHit(p, t.sub === 'playercar', sup);
      took |= TOOK.CAR;
    }
    if (t.sub === 'ground' || tree) {
      took |= TOOK.TREES;
      this.treeHit(_g, sup, tree ? t.height : 0);
    }
    if (low) {
      const wet = ctx.env.weather?.wetness ?? 0;
      this.burn(_g, LC.burnSize * (sup ? 1.6 : 1) * (t.sub === 'crowd' ? 0.8 : 1), wet > 0.35);
    }
    if (source === 'chain' && this.chainLeft > 0) this.lastText = `chain hop (${this.chainLeft} left)`;
    return took;
  }

  private maxPeople(): number {
    const m = LC.maxPeople;
    if (this.ctx.quality.isMobile) return m[0] ?? 4;
    return Math.min(16, m[tier(this.ctx)] ?? 12);
  }

  // ───────────────────────────── people ─────────────────────────────
  /**
   * X-ray the people within `radius` of `center` (glowing skeletons + C01 dark bodies), then launch them after
   * `delay` s (NpcSystem knock like a blast; C03 ragdolls when it lands), smoking. Returns how many were found.
   */
  zapPeople(center: THREE.Vector3, radius: number, force: number, max: number, delay: number): number {
    const { ctx } = this;
    const ev = this.zapEv;
    ev.position.copy(center);
    ev.radius = radius;
    ev.force = force;
    ev.knock = false;
    ev.max = Math.min(max, 16);
    ev.out = this.buf;
    ev.count = 0;
    ctx.events.emit('lightning.zap', ev);
    const n = ev.count;
    if (n <= 0) return 0;
    const lo = lowQ(ctx);
    if (!lo) {
      (ctx.npcs as unknown as NpcsExt).xray?.(center, radius, LC.xrayS);
      const b = this.buf;
      for (let i = 0; i < n; i++) this.xray.add(b[i * 5], b[i * 5 + 1], b[i * 5 + 2], b[i * 5 + 3], b[i * 5 + 4], LC.xrayS);
    }
    this.job(J_KNOCK, lo ? 0.02 : delay, center.x, center.y, center.z, radius, force, Math.min(max, 16));
    ctx.events.emit('lightning.sfx', { kind: 'zap', position: _w.set(center.x, center.y + 1, center.z), radius: Math.min(1, 0.5 + n * 0.08) });
    // smoking bodies (where they stood; the bodies carry their own soot once C03 lands)
    const b = this.buf;
    for (let i = 0; i < Math.min(n, 4); i++) this.job(J_SMOKE, delay + 0.3 + i * 0.12, b[i * 5], b[i * 5 + 1], b[i * 5 + 2], LC.smokeS, 0.32);
    this.people += n;
    this.lastText = `${n} ${n === 1 ? 'person' : 'people'} x-rayed and thrown`;
    return n;
  }

  private knock(j: Job): void {
    const { ctx } = this;
    _v.set(j.x, j.y, j.z);
    const zap = (ctx.npcs as unknown as NpcsExt).zap;
    if (zap) {
      try {
        zap.call(ctx.npcs, _v, LC.mainRadius, j.n, this.buf);
      } catch (err) {
        reportError('[lightning] npcs.zap failed', err);
      }
    }
    const ev = this.zapEv;
    ev.position.copy(_v);
    ev.radius = j.a;
    ev.force = j.b;
    ev.knock = true;
    ev.max = j.n;
    ev.out = null;
    ev.count = 0;
    ctx.events.emit('lightning.zap', ev);
    ctx.fx.dust(_v, 0.9);
  }

  // ───────────────────────────── cars ─────────────────────────────
  /** A car takes a bolt: spark shower, alarm, lights out (+ turbo for yours), maybe a fuel fire or a blast. */
  carHit(p: THREE.Vector3, player: boolean, sup: boolean): void {
    const { ctx } = this;
    for (let k = 0; k < 3; k++) this.job(J_SPARKS, k * 0.14, p.x, p.y + 0.2, p.z, 1.4 - k * 0.3, 0);
    ctx.events.emit('lightning.sfx', { kind: 'alarm', position: _v.copy(p), radius: 0 });
    this.cars++;
    if (player) {
      this.playerCarZap();
      this.lastText = 'your car: lights blown, turbo drained';
      return;
    }
    const gy = this.S.targeting.ground(p.x, p.z);
    // a traffic car loses its driver's control: it becomes physical and rolls to a stop (T5 traffic)
    const traffic = ctx.features.traffic;
    if (traffic && nearestCar(ctx, p, 3.5, _a) >= 0) {
      try {
        traffic.wake(lastCarHandle());
      } catch (err) {
        reportError('[lightning] traffic.wake failed', err);
      }
    }
    if (Math.random() < LC.carFireChance * (sup ? 2 : 1)) ctx.fx.fuelFire?.({ position: _v.set(p.x, gy + 0.25, p.z), size: 2.2 * (sup ? 1.5 : 1), duration: 18, onWater: false });
    if (Math.random() < LC.carBlastChance * (sup ? 3 : 1)) this.blast(p, 'medium', null);
    this.job(J_SMOKE, 0.45, p.x, p.y, p.z, 4, 0.45);
    this.lastText = 'car fried: alarm wailing';
  }

  /** Your car: the headlights flicker and die for 5 s, the turbo charge is gone. */
  private playerCarZap(): void {
    const v = this.ctx.vehicle as unknown as VehicleZapLike;
    if (typeof v.zap === 'function') {
      v.zap(LC.carLightsOffS);
      return;
    }
    if (v.turbo && typeof v.turbo.charge === 'number') v.turbo.charge = 0;
    if (typeof v.stall === 'function') return;
    const hl = v.headlights;
    if (hl && 'override' in hl) {
      if (this.lightsT <= 0) this.lightsSaved = hl.override;
      this.lightsT = LC.carLightsOffS;
    }
  }

  private tickLights(dt: number): void {
    if (this.lightsT <= 0) return;
    this.lightsT -= dt;
    const hl = (this.ctx.vehicle as unknown as VehicleZapLike).headlights;
    if (!hl) {
      this.lightsT = 0;
      return;
    }
    if (this.lightsT <= 0) {
      hl.override = this.lightsSaved ?? null;
      this.lightsSaved = undefined;
      return;
    }
    const age = LC.carLightsOffS - this.lightsT;
    // blown: a few wild high-beam pops, then dark
    hl.override = age < 0.7 && Math.sin(age * 57 + Math.sin(age * 23) * 2) > 0.35 ? 'high' : 'off';
  }

  /** Restore your headlights now (reset / dispose). */
  resetCar(): void {
    if (this.lightsT > 0) {
      const hl = (this.ctx.vehicle as unknown as VehicleZapLike).headlights;
      if (hl) hl.override = this.lightsSaved ?? null;
    }
    this.lightsT = 0;
    this.lightsSaved = undefined;
  }

  // ───────────────────────────── trees ─────────────────────────────
  /**
   * Trees: `h` > 0 = a bolt into the crown of a tree of that height standing at `g` (its foot): the current spirals
   * down the trunk, the sap flashes to steam and bursts the bark off, and the tree splits and topples ACROSS the view,
   * charred, its foot on fire. `h` = 0 = an open-ground strike in a forest: every tree around it goes down.
   */
  private treeHit(g: THREE.Vector3, sup: boolean, h: number): void {
    const { ctx } = this;
    let n = 0;
    try {
      if (h > 0) {
        // terrain.blastTrees topples trees AWAY from its centre: put the centre just beside the trunk, so the struck
        // tree falls sideways across the line of sight (the full arc reads on screen) instead of at / away from you
        const cam = ctx.engine.camera.position;
        const dx = g.x - cam.x, dz = g.z - cam.z;
        const d = len2(dx, dz) || 1;
        const side = Math.random() < 0.5 ? 0.6 : -0.6;
        _a.set(g.x + (dz / d) * side, g.y, g.z - (dx / d) * side);
        n = ctx.terrain?.blastTrees?.(_a, sup ? LC.treeSuperRadius : LC.treeHitRadius) ?? 0;
        this.trunkScar(g, h, sup);
      } else n = ctx.terrain?.blastTrees?.(g, sup ? LC.treeSuperRadius : LC.treeRadius) ?? 0;
    } catch {
      n = 0;
    }
    if (n <= 0) return;
    this.trees += n;
    const k = sup ? 1.6 : 1;
    const fire = (ctx as unknown as { fire?: FireLike }).fire;
    if (fire?.ignite) fire.ignite(g, LC.treeFireRadius * k, 1);
    else ctx.fx.fuelFire?.({ position: g, size: 2.6 * k, duration: 26, onWater: false });
    // the split trunk: scorched ground, bark chips flying off the trunk, embers + smoke from the crown
    const top = Math.max(5, h * 0.9);
    ctx.fx.scorch?.(g, UP, 3.5 * k);
    this.barkChips(g, Math.round((sup ? 40 : 24) * (lowQ(ctx) ? 0.5 : 1)), Math.max(6, h * 0.85));
    ctx.fx.sparks(_v.copy(g).setY(g.y + top), UP, 1.3);
    ctx.fx.smoke(_v.copy(g).setY(g.y + Math.max(3, h * 0.6)), 1.2);
    if (h > 0) {
      this.blueSparks(_v.copy(g).setY(g.y + top), lowQ(ctx) ? 8 : 18, 11);
      this.lastText = n === 1 ? 'tree split by the bolt: down, charred and burning' : `tree split by the bolt: ${n} trees down, charred and burning`;
    } else this.lastText = `${n} tree${n === 1 ? '' : 's'} split and burning`;
  }

  /**
   * The extra touch: the current races down the struck trunk as a glowing blue-white spiral (the scar a real bolt
   * rips into the bark), the sap boils and the trunk bursts in a puff of steam with a crack. Glow pool: 0 draw calls.
   */
  private trunkScar(g: THREE.Vector3, h: number, sup: boolean): void {
    const { ctx } = this;
    const mid = _w.set(g.x, g.y + h * 0.45, g.z);
    ctx.fx.steam?.(mid, (sup ? 3.2 : 2.2) * Math.min(1.4, h / 9));
    ctx.events.emit('lightning.sfx', { kind: 'pop', position: mid, radius: sup ? 3.5 : 2.2 });
    const k = fxKit(ctx);
    if (!k) return;
    const s = k.s;
    const n = lowQ(ctx) ? 14 : 30;
    const turns = rr(1.2, 2.2) * (Math.random() < 0.5 ? 1 : -1);
    const a0 = Math.random() * Math.PI * 2;
    const rad = 0.16 + h * 0.022; // a little outside the bark
    for (let i = 0; i < n; i++) {
      const u = i / (n - 1); // 0 = crown, 1 = roots
      const a = a0 + u * turns * Math.PI * 2;
      s.reset();
      s.x = g.x + Math.sin(a) * rad;
      s.y = g.y + h * (0.92 - 0.9 * u);
      s.z = g.z + Math.cos(a) * rad;
      s.vx = Math.sin(a) * 0.6;
      s.vz = Math.cos(a) * 0.6;
      s.delay = u * 0.09;
      s.life = rr(0.22, 0.4);
      s.size0 = rr(0.55, 0.85) * (sup ? 1.4 : 1);
      s.size1 = s.size0 * 0.4;
      s.heat = 3.4;
      s.cell = CELL.GLOW;
      s.ramp = RAMP.SHOCK;
      s.tint(0.62, 0.8, 1, 1);
      k.glow.emit(s, k.time);
    }
  }

  private barkChips(p: THREE.Vector3, n: number, top = 6): void {
    const k = fxKit(this.ctx);
    if (!k) {
      this.ctx.fx.debrisBurst?.({ position: _v.copy(p).setY(p.y + top * 0.5), velocity: _w.set(0, 5, 0), count: 14, size: 0.5, kind: 'panel' });
      return;
    }
    const s = k.s;
    for (let i = 0; i < n; i++) {
      const ang = Math.random() * Math.PI * 2;
      const sp = rr(4, 11);
      s.reset();
      s.x = p.x + Math.sin(ang) * 0.4;
      s.y = p.y + rr(1.5, top);
      s.z = p.z + Math.cos(ang) * 0.4;
      s.vx = Math.sin(ang) * sp;
      s.vy = rr(3, 9);
      s.vz = Math.cos(ang) * sp;
      s.air(0.35, k.wind, k.gravity);
      s.floor = p.y + 0.05;
      s.life = rr(2.5, 4.5);
      s.size0 = s.size1 = rr(0.12, 0.32);
      s.rot = Math.random() * 6.28;
      s.spin = rr(-14, 14);
      s.cell = CELL.CHIP;
      s.ramp = RAMP.SOLID;
      const c = rr(0.75, 1.15);
      s.tint(0.36 * c, 0.22 * c, 0.12 * c, 1);
      k.main.emit(s, k.time);
    }
  }

  // ───────────────────────────── the hero ─────────────────────────────
  /** The ki hero soaks a bolt up: full charge + a 3 s electric aura (H01 `hero.charge?`). */
  private heroAbsorbs(p: THREE.Vector3): boolean {
    const { ctx } = this;
    if (!heroMode(ctx)) return false;
    const f = ctx.control?.active?.focus;
    if (!f || f.distanceTo(p) > LC.heroRadius + 2) return false;
    this.heroCharge(f);
    return true;
  }

  heroCharge(f: THREE.Vector3): void {
    const { ctx } = this;
    try {
      heroApi(ctx)?.charge?.(1);
    } catch (err) {
      reportError('[lightning] hero.charge failed', err);
    }
    this.job(J_AURA, 0, f.x, f.y, f.z, LC.heroAuraS, 0);
    ctx.fx.sparks(f, UP, 1.6);
    ctx.events.emit('toast', { text: '⚡ Lightning absorbed: ki fully charged', ms: 1600 });
    this.heroCharges++;
    this.lastText = 'hero absorbed the bolt';
  }

  private aura(j: Job, dt: number): void {
    const { ctx } = this;
    const f = ctx.control?.active?.focus;
    if (!f || !heroMode(ctx)) {
      j.active = false;
      return;
    }
    j.a -= dt;
    if (j.a <= 0) {
      j.active = false;
      return;
    }
    const k = fxKit(ctx);
    if (k) {
      const s = k.s;
      for (let i = 0; i < 2; i++) {
        s.reset();
        s.x = f.x + rr(-0.5, 0.5);
        s.y = f.y + rr(-0.8, 0.9);
        s.z = f.z + rr(-0.5, 0.5);
        s.vx = rr(-7, 7);
        s.vy = rr(-3, 8);
        s.vz = rr(-7, 7);
        s.drag = 3;
        s.life = rr(0.08, 0.18);
        s.size0 = s.size1 = rr(0.08, 0.16);
        s.stretch = 0.05;
        s.heat = 3.5;
        s.cell = CELL.SPARK;
        s.ramp = RAMP.SHOCK;
        s.tint(0.6, 0.8, 1, 1);
        k.glow.emit(s, k.time);
      }
      s.reset().pos(f);
      s.life = 0.12;
      s.size0 = rr(2.2, 3);
      s.size1 = s.size0 * 1.2;
      s.heat = 1.4;
      s.cell = CELL.GLOW;
      s.ramp = RAMP.SHOCK;
      s.tint(0.35, 0.6, 1, 0.55);
      k.glow.emit(s, k.time);
    }
    j.b -= dt;
    if (j.b <= 0 && tier(ctx) >= 1) {
      j.b = rr(0.22, 0.4);
      ctx.events.emit('lightning.sfx', { kind: 'zap', position: _w.copy(f), radius: 0.35 });
      _a.set(f.x + rr(-1, 1), f.y + rr(-0.6, 1.1), f.z + rr(-1, 1));
      _b.set(f.x + rr(-1.2, 1.2), f.y + rr(-1, 0.8), f.z + rr(-1.2, 1.2));
      this.S.arc(_a, _b, 0.06, 0.14);
    }
  }

  // ───────────────────────────── blasts ─────────────────────────────
  /** F01 blast when it exists, else the fx fireball + the generic `explosion` (props, people, towers react). */
  blast(p: THREE.Vector3, tierName: 'small' | 'medium', style: string | null): void {
    const { ctx } = this;
    const fx = ctx.fx as unknown as BlastFx;
    if (typeof fx.blast === 'function') {
      try {
        fx.blast({ position: p, tier: tierName, style: style ?? undefined, source: 'lightning' });
        return;
      } catch (err) {
        reportError('[lightning] fx.blast failed', err);
      }
    }
    const r = tierName === 'small' ? 3.5 : 5.5;
    ctx.fx.explosionEx?.({ position: p, radius: r, kind: tierName === 'small' ? 'secondary' : 'car', light: true });
    if (legacyBlastOk(ctx, p)) ctx.events.emit('explosion', { position: p.clone(), radius: r, force: tierName === 'small' ? 0.8 : 1.1 });
    else {
      try {
        ctx.physics.applyRadialImpulse(p, r * 2, 6, G.PROP | G.DEBRIS | G.NPC, 0.6);
      } catch {
        /* physics busy */
      }
      ctx.events.emit('lightning.sfx', { kind: 'pop', position: _v.copy(p), radius: r });
    }
    const D = (ctx as unknown as { damage?: DamageLike }).damage;
    try {
      D?.apply?.({ position: p, radius: r * 1.5, impulse: 20, kind: 'electric', source: 'lightning', damage: tierName === 'small' ? 150 : 400 });
    } catch (err) {
      reportError('[lightning] damage.apply failed', err);
    }
  }

  /** Expanding ground ring in the fx glow pool (no extra draw call). */
  ring(pos: THREE.Vector3, radius: number, r: number, g: number, b: number, life: number): void {
    const k = fxKit(this.ctx);
    if (!k) return;
    const s = k.s.reset().pos(pos);
    s.y += 0.25;
    s.stretch = -1;
    s.cell = CELL.RING;
    s.ramp = RAMP.SHOCK;
    s.size0 = Math.max(1, radius * 0.06);
    s.size1 = radius * 2;
    s.life = life;
    s.heat = 2.2;
    s.tint(r, g, b, 1);
    k.glow.emit(s, k.time);
  }

  /** Blue-white electric sparks (the fx sparks are fire-orange). */
  blueSparks(p: THREE.Vector3, n: number, speed: number): void {
    const k = fxKit(this.ctx);
    if (!k) {
      this.ctx.fx.sparks(p, UP, 1);
      return;
    }
    const s = k.s;
    const gy = this.S.targeting.ground(p.x, p.z);
    for (let i = 0; i < n; i++) {
      _w.set(rr(-1, 1), rr(-0.3, 1), rr(-1, 1)).normalize().multiplyScalar(rr(0.4, 1) * speed);
      s.reset().pos(p);
      s.vx = _w.x;
      s.vy = _w.y;
      s.vz = _w.z;
      s.air(0.9, k.wind, k.gravity * 0.6);
      s.floor = gy + 0.03;
      s.life = rr(0.25, 0.6);
      s.size0 = s.size1 = rr(0.05, 0.11);
      s.stretch = 0.045;
      s.heat = rr(3, 4.5);
      s.cell = CELL.SPARK;
      s.ramp = RAMP.SHOCK;
      s.tint(0.62, 0.82, 1, 1);
      k.glow.emit(s, k.time);
    }
  }

  // ───────────────────────────── Lichtenberg burn figure ─────────────────────────────
  /**
   * The surprise: a branching fern of glowing burn lines races out over the ground from the strike (the real
   * Lichtenberg figure lightning leaves on grass). Dry: orange embers cooling to a dark scar. Wet: blue-white current
   * skittering over the puddles for a split second. Pure particles (glow + decal pools): 0 draw calls.
   */
  burn(c: THREE.Vector3, size: number, wet: boolean): void {
    const k = fxKit(this.ctx);
    if (!k) return;
    const budget = LC.burnSegments[tier(this.ctx)] ?? 60;
    const roots = 5 + Math.floor(Math.random() * 4);
    this.burnLeft = this.ctx.quality.isMobile ? Math.min(budget, 40) : budget;
    for (let r = 0; r < roots && this.burnLeft > 0; r++) {
      const ang = (r / roots) * Math.PI * 2 + rr(-0.35, 0.35);
      this.branch(k, c, c.x, c.z, ang, size * rr(0.65, 1.05), 1, 0, wet);
    }
  }

  private burnLeft = 0;

  private branch(k: NonNullable<ReturnType<typeof fxKit>>, c: THREE.Vector3, x: number, z: number, ang: number, len: number, w: number, dist: number, wet: boolean): void {
    const tg = this.S.targeting;
    const s = k.s;
    let left = len;
    while (left > 0 && this.burnLeft > 0) {
      const step = rr(0.45, 0.8) * (0.6 + 0.4 * w);
      ang += rr(-0.5, 0.5);
      const dx = Math.sin(ang), dz = Math.cos(ang);
      const nx = x + dx * step, nz = z + dz * step;
      const mx = (x + nx) * 0.5, mz = (z + nz) * 0.5;
      const y = tg.ground(mx, mz) + 0.07;
      dist += step;
      this.burnLeft--;
      // glowing filament (flat on the ground, along the step)
      s.reset();
      s.x = mx;
      s.y = y;
      s.z = mz;
      s.stretch = -1;
      s.rot = Math.atan2(-dx, dz);
      s.size0 = s.size1 = step * 1.7 * (0.7 + 0.3 * w);
      s.delay = dist / (wet ? 140 : 70);
      s.cell = CELL.SPARK;
      if (wet) {
        s.ramp = RAMP.SHOCK;
        s.life = rr(0.25, 0.5);
        s.heat = 3.2;
        s.tint(0.6, 0.8, 1, 1);
      } else {
        s.ramp = RAMP.EMBER;
        s.life = rr(1.6, 3.2) * (1 - 0.4 * Math.min(1, dist / len));
        s.heat = 2.6 * w + 0.6;
        s.tint(1, 0.85, 0.7, 1);
      }
      k.glow.emit(s, k.time);
      // the scar left behind (dry ground only, every other step)
      if (!wet && (this.burnLeft & 1) === 0) {
        s.reset();
        s.x = mx;
        s.y = y - 0.02;
        s.z = mz;
        s.vx = 0;
        s.vy = 1;
        s.vz = 0;
        s.stretch = -2;
        s.rot = Math.atan2(-dx, -dz);
        s.size0 = s.size1 = step * 2 * (0.7 + 0.3 * w);
        s.life = 50;
        s.cell = CELL.SPARK;
        s.ramp = RAMP.SCORCH;
        s.tint(0.06, 0.05, 0.05, 0.85);
        k.decals.emit(s, k.time);
      }
      // fork
      if (w > 0.35 && Math.random() < 0.3) this.branch(k, c, nx, nz, ang + (Math.random() < 0.5 ? -1 : 1) * rr(0.5, 1.0), left * rr(0.35, 0.6), w * 0.65, dist, wet);
      x = nx;
      z = nz;
      left -= step;
    }
  }

  // ───────────────────────────── chains ─────────────────────────────
  /** Jump from a struck tall thing to the next one within range (up to `hops`, `delay` s apart). */
  chain(from: StrikeTarget, hops: number): void {
    if (hops <= 0) return;
    this.job(J_CHAIN, LC.chainDelay, from.position.x, from.position.y, from.position.z, 0, 0, hops, from.ref);
  }

  private chainHop(j: Job): void {
    const t = this.S.targeting.pick(j.x, j.z, this.tmpT, { planes: false, radius: LC.chainRange, exclude: j.ref });
    if (t.height < 6 || len2(t.position.x - j.x, t.position.z - j.z) < 4) return;
    this.chainLeft = j.n - 1;
    _a.set(j.x, j.y, j.z);
    this.S.strike({ from: _a, to: t.position, exact: t, source: 'chain' });
  }

  // ───────────────────────────── jobs ─────────────────────────────
  private job(kind: number, t: number, x: number, y: number, z: number, a: number, b: number, n = 0, ref: unknown = null): void {
    let j = this.jobs.find((q) => !q.active);
    if (!j) {
      // full: overwrite the one due soonest (never drop a knock for a smoke puff)
      j = this.jobs[0];
      for (const q of this.jobs) if (q.kind !== J_KNOCK && q.t < j.t) j = q;
    }
    j.active = true;
    j.kind = kind;
    j.t = t;
    j.x = x;
    j.y = y;
    j.z = z;
    j.a = a;
    j.b = b;
    j.n = n;
    j.ref = ref;
  }

  tick(dt: number): void {
    this.time += dt;
    this.tickLights(dt);
    const { ctx } = this;
    for (const j of this.jobs) {
      if (!j.active) continue;
      if (j.kind === J_AURA) {
        this.aura(j, dt);
        continue;
      }
      j.t -= dt;
      if (j.t > 0) continue;
      try {
        switch (j.kind) {
          case J_KNOCK:
            j.active = false;
            this.knock(j);
            break;
          case J_SMOKE:
            ctx.fx.smoke(_v.set(j.x + rr(-0.4, 0.4), j.y + 0.3, j.z + rr(-0.4, 0.4)), j.b);
            j.a -= 0.4;
            if (j.a > 0) j.t = 0.4;
            else j.active = false;
            break;
          case J_SPARKS:
            j.active = false;
            _v.set(j.x, j.y, j.z);
            ctx.fx.sparks(_v, UP, j.a);
            this.blueSparks(_v, 14, 9);
            break;
          case J_CHAIN:
            j.active = false;
            this.chainHop(j);
            break;
          default:
            j.active = false;
        }
      } catch (err) {
        j.active = false;
        reportError('[lightning] job failed', err);
      }
    }
  }

  shift(dx: number, dz: number): void {
    for (const j of this.jobs) {
      if (!j.active) continue;
      j.x -= dx;
      j.z -= dz;
    }
  }

  clear(): void {
    for (const j of this.jobs) j.active = false;
    this.chainLeft = 0;
    this.resetCar();
  }
}

/**
 * The legacy `explosion` event (props, people, towers, stage, traffic react; the car audio dips): not right at your
 * live car (it would read as your car blowing up). Only the fallback path uses it: F01's fx.blast emits it itself.
 */
export function legacyBlastOk(ctx: GameContext, p: THREE.Vector3): boolean {
  const v = ctx.vehicle;
  return !(ctx.game.mode === 'car' && v.active && !v.state.exploded && v.state.position.distanceTo(p) < 15);
}

/** A flash from the fx light pool (blue-white). */
export function blueFlash(ctx: GameContext, p: THREE.Vector3, peak: number, decay: number, distance: number): void {
  const f = ctx.fx.flash as FlashFn | undefined;
  f?.call(ctx.fx, p.x, p.y, p.z, peak, decay, distance, 0, 0.6, 0.76, 1);
}
