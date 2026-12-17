import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { reportError } from '../../core/debugOverlay';
import { G, RAPIER, groups } from '../../core/Physics';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { skyGround, skySurface } from '../../missiles/ground';
import { breakAt, nearestPart, planeOfCollider, skyPlaneOnSegment } from '../hero/planeHit';
import { rotateToward } from '../hero/Controller';
import { segSphere } from '../hero/foes';
import * as K from '../hero-beams/kifx';
import { BeamMesh, FL, FlareMesh } from '../hero-beams/visuals';
import { shipOnSegment, shipsOf } from '../hero-planes/shipLink';
import { RIVAL } from './config';

const MARCH = [0, 8, 20, 40, 70, 110, 160, 230, 320, 440, 600, 800, 1050, 1350, 1700, 2100, 2600];
const DEG = Math.PI / 180;
const _p = new THREE.Vector3();
const _q = new THREE.Vector3();
const _e = new THREE.Vector3();
const _v = new THREE.Vector3();
const _qq = new THREE.Quaternion();
const _half = new THREE.Vector3();
const Z = new THREE.Vector3(0, 0, 1);
const _ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });

/** What the beam needs from the rival: the palms, the aim, the hero, the callbacks. */
export interface BeamHost {
  /** LOCAL palms (beam origin) → out. */
  palms(out: THREE.Vector3): THREE.Vector3;
  /** LOCAL point the beam wants to sweep toward → out; false = keep the direction. */
  aim(out: THREE.Vector3): boolean;
  /** The hero's LOCAL centre → out; false = no hero to hit. */
  heroCenter(out: THREE.Vector3): boolean;
  /** The beam hit the hero for `sec` seconds this tick. */
  hitHero(sec: number, at: THREE.Vector3, dir: THREE.Vector3): void;
  /** A tick bit the world (collateral counters). */
  landed(kind: 'building' | 'plane' | 'ship' | 'ground', at: THREE.Vector3): void;
  /** Linear rgb ki colour now. */
  color(): readonly number[];
}

/**
 * H09 · Vantor's crimson Nova Beam: charge (1.5–2.5 s, a gathering ball + motes) → fire (2.4 s, sweeps ≤ 30°/s toward
 * the hero with his aim error) → fade. Same meshes as H02 (own instances: +2 draw calls while it shows), same damage
 * recipe: a D01 beam capsule every 0.1 s, people / ragdolls thrown along it, sky planes it crosses break (a full
 * charge through a fuselage cuts it in half), ship holes, trees, a bite blast every 0.25 s where it ends.
 */
export class RivalBeam {
  private mesh: BeamMesh | null = null;
  private flares: FlareMesh | null = null;
  /** 0 idle · 1 charging · 2 firing · 3 fading. */
  phase = 0;
  t = 0;
  chargeDur = 2;
  charge = 0;
  dur = 0;
  radius = 2;
  readonly origin = new THREE.Vector3();
  readonly dir = new THREE.Vector3(0, 0, 1);
  readonly end = new THREE.Vector3();
  private readonly endN = new THREE.Vector3(0, 1, 0);
  private dist = 100;
  private endKind = '';
  private endCol = -1;
  private biting = false;
  private tickT = 0;
  private biteT = 0;
  private sparkT = 0;
  private gatherT = 0;
  private fade = 0;
  private clock = 0;
  private readonly planeCd = new Map<number, number>();
  /** A clash point overrides the end (Rival sets it while the beams meet). */
  clash = false;
  readonly clashAt = new THREE.Vector3();
  private readonly beamGroups = groups(G.PLAYER, G.WORLD | G.PARKED | G.PLANE);
  private readonly solidOnly = (col: RAPIER_T.Collider): boolean => {
    const k = this.ctx.physics.tagOf(col.handle)?.kind;
    return k !== 'debris' && k !== 'npc' && k !== 'prop' && k !== 'staticProp';
  };

  constructor(private ctx: GameContext, private host: BeamHost) {}

  init(): void {
    if (this.mesh) return;
    const scene = this.ctx.engine.scene;
    this.mesh = new BeamMesh();
    this.flares = new FlareMesh();
    this.mesh.mesh.userData.owner = 'rival';
    this.mesh.mesh.userData.perfOwner = 'rival';
    this.flares.mesh.userData.owner = 'rival';
    this.flares.mesh.name = 'rival-flares';
    this.mesh.mesh.name = 'rival-beam';
    scene.add(this.mesh.mesh, this.flares.mesh);
    try {
      warmMaterials(this.ctx, [
        { material: this.mesh.material, geometry: this.mesh.geometry },
        { material: this.flares.material, geometry: this.flares.geometry },
      ]);
    } catch (err) {
      reportError('[rival] beam warm-up failed', err);
    }
  }

  get busy(): boolean {
    return this.phase === 1 || this.phase === 2;
  }

  get firing(): boolean {
    return this.phase === 2;
  }

  /** Start charging (seconds). */
  start(chargeSec: number): void {
    this.phase = 1;
    this.t = 0;
    this.chargeDur = chargeSec;
    this.charge = 0;
    this.clash = false;
  }

  /** Stop now (knocked, defeated, reset): a short fade. */
  stop(): void {
    if (this.phase === 1) this.phase = 0;
    else if (this.phase === 2) {
      this.phase = 3;
      this.fade = 1;
    }
    this.clash = false;
  }

  /** Current reach (m): where the beam ends this step. */
  get reach(): number {
    return this.dist;
  }

  /** H10: a struggle let go of the beam: it fires on for at most `linger` s. */
  release(linger: number): void {
    this.clash = false;
    if (this.phase === 2) this.dur = Math.min(this.dur, this.t + Math.max(0.05, linger));
  }

  /** Make the firing beam last at least this long from now (clash). */
  extend(sec: number): void {
    if (this.phase === 2) this.dur = Math.max(this.dur, this.t + sec);
  }

  shift(dx: number, dz: number): void {
    for (const v of [this.origin, this.end, this.clashAt]) {
      v.x -= dx;
      v.z -= dz;
    }
  }

  /** Fixed step: charge, fire, sweep, ray + damage ticks. */
  step(dt: number): void {
    this.clock += dt;
    if (this.phase === 0) return;
    this.t += dt;
    const B = RIVAL.beam;
    this.host.palms(this.origin);
    if (this.phase === 1) {
      this.charge = Math.min(1, this.t / Math.max(0.3, this.chargeDur));
      if (this.host.aim(_p)) {
        _v.subVectors(_p, this.origin);
        if (_v.lengthSq() > 1) this.dir.copy(_v.normalize());
      }
      if (this.t >= this.chargeDur) {
        this.phase = 2;
        this.t = 0;
        this.dur = B.dur * (0.75 + 0.25 * this.charge);
        this.radius = B.r0 + (B.r1 - B.r0) * this.charge;
        this.tickT = 0;
        this.biteT = 0;
        this.fade = 1;
        this.planeCd.clear();
      }
      return;
    }
    if (this.phase === 3) return;
    // firing: sweep toward the aim (a clash holds it on the clash point)
    if (this.clash) {
      _v.subVectors(this.clashAt, this.origin);
      if (_v.lengthSq() > 1) this.dir.copy(_v.normalize());
    } else if (this.host.aim(_p)) {
      _v.subVectors(_p, this.origin);
      if (_v.lengthSq() > 1) rotateToward(this.dir, _v.normalize(), B.sweep * DEG * dt);
    }
    this.cast();
    this.tickT -= dt;
    if (this.tickT <= 0) {
      this.tickT += 0.1;
      this.damageTick();
    }
    this.biteT -= dt;
    if (this.biting && this.biteT <= 0) {
      this.biteT = 0.25;
      this.bite();
    }
    if (this.t >= this.dur) {
      this.phase = 3;
      this.fade = 1;
      this.clash = false;
    }
  }

  private cast(): void {
    const ctx = this.ctx;
    const L = RIVAL.beam.length;
    const o = this.origin;
    let dist = L;
    this.endCol = -1;
    this.endKind = '';
    this.endN.set(0, 1, 0);
    const world = ctx.physics.world;
    if (world) {
      _ray.origin.x = o.x;
      _ray.origin.y = o.y;
      _ray.origin.z = o.z;
      _ray.dir.x = this.dir.x;
      _ray.dir.y = this.dir.y;
      _ray.dir.z = this.dir.z;
      try {
        const hit = world.castRayAndGetNormal(_ray, L, true, undefined, this.beamGroups, undefined, undefined, this.solidOnly);
        if (hit) {
          dist = hit.timeOfImpact;
          this.endCol = hit.collider.handle;
          this.endKind = ctx.physics.tagOf(this.endCol)?.kind ?? 'ground';
          this.endN.set(hit.normal.x, hit.normal.y, hit.normal.z);
        }
      } catch {
        /* world rebuilt */
      }
    }
    const g = this.march(dist);
    if (g < dist - 0.5) {
      dist = g;
      this.endCol = -1;
      this.endKind = 'ground';
      const x = o.x + this.dir.x * dist, z = o.z + this.dir.z * dist;
      const h0 = skyGround(ctx, x, z), hx = skyGround(ctx, x + 2, z), hz = skyGround(ctx, x, z + 2);
      this.endN.set(-(hx - h0) / 2, 1, -(hz - h0) / 2).normalize();
    }
    if (this.clash) {
      const t = (this.clashAt.x - o.x) * this.dir.x + (this.clashAt.y - o.y) * this.dir.y + (this.clashAt.z - o.z) * this.dir.z;
      if (t > 1) {
        dist = t;
        this.endKind = 'clash';
      }
    }
    this.dist = Math.max(1, dist);
    this.biting = dist < L - 1 && this.endKind !== 'clash';
    this.end.copy(o).addScaledVector(this.dir, this.dist);
  }

  private march(max: number): number {
    const ctx = this.ctx;
    const o = this.origin, d = this.dir;
    let prevT = 0;
    for (let i = 1; i < MARCH.length; i++) {
      const t = Math.min(MARCH[i], max);
      if (o.y + d.y * t <= skySurface(ctx, o.x + d.x * t, o.z + d.z * t)) {
        let lo = prevT, hi = t;
        for (let k = 0; k < 5; k++) {
          const m = (lo + hi) * 0.5;
          if (o.y + d.y * m <= skySurface(ctx, o.x + d.x * m, o.z + d.z * m)) hi = m;
          else lo = m;
        }
        return hi;
      }
      prevT = t;
      if (t >= max) break;
    }
    return max;
  }

  private damageTick(): void {
    const ctx = this.ctx;
    const B = RIVAL.beam;
    const o = this.origin;
    const R = this.radius;
    const len = this.dist;
    const c = this.charge;
    try {
      // the hero in it
      if (this.host.heroCenter(_q)) {
        const t = segSphere(o, this.dir, len + 1, _q, R + 1);
        if (t >= 0) this.host.hitHero(0.1, _e.copy(o).addScaledVector(this.dir, t), this.dir);
      }
      if (this.endKind === 'clash') return;
      ctx.damage?.apply({ position: o, dir: this.dir, length: len, radius: R * 1.5, impulse: 16, kind: 'beam', damage: B.dp * (0.6 + 0.4 * c), source: 'rival.beam' });
      _e.copy(o).addScaledVector(this.dir, len);
      ctx.npcs.ragdollBeam?.(o.x, o.y, o.z, _e.x, _e.y, _e.z, R * 1.3, B.personSpeed);
      ctx.ragdolls?.alongSegment?.(o, this.dir, len, R * 1.3, B.personSpeed);
      // sky planes it crosses: a charged beam through a fuselage cuts the airliner in half
      const p = skyPlaneOnSegment(ctx, o, this.dir, len, R, _q);
      if (p) {
        const last = this.planeCd.get(p.id) ?? -9;
        if (this.clock - last > 0.35) {
          this.planeCd.set(p.id, this.clock);
          const part = nearestPart(p.visual, _q);
          breakAt(ctx, { tracked: p.tracked, sky: p }, _q, part, R * 1.6 + 2, 900 + 2600 * c, { middle: c >= 0.6 && part.startsWith('fuselage') });
          ctx.fx.explosionEx?.({ position: _q, velocity: p.vel, radius: 6 + 10 * c, kind: 'impact', light: true });
          this.host.landed('plane', _q);
        }
      }
      if (this.endCol >= 0 && this.endKind === 'plane') {
        const pl = planeOfCollider(ctx, this.endCol);
        if (pl) {
          const key = pl.ref.sky?.id ?? -2;
          const last = this.planeCd.get(key) ?? -9;
          if (this.clock - last > 0.35) {
            this.planeCd.set(key, this.clock);
            breakAt(ctx, pl.ref, this.end, pl.part, R * 1.6 + 2, 900 + 2600 * c, { middle: c >= 0.6 && pl.part.startsWith('fuselage') });
            this.host.landed('plane', this.end);
          }
        }
      }
      const sh = shipOnSegment(ctx, o, this.dir, len, R, _p);
      if (sh) {
        shipsOf(ctx)?.damage?.(sh.id, { point: _p, area: 0.5 + 5 * c, energy: 2e7 + 3e8 * c });
        this.host.landed('ship', _p);
      }
      if (this.biting && this.endKind !== 'water') {
        const tr = ctx.terrain;
        if (tr?.hitTrees) {
          const seg = Math.min(len, 120);
          _p.copy(this.end).addScaledVector(this.dir, -seg / 2);
          _qq.setFromUnitVectors(Z, this.dir);
          _half.set(R * 1.4, R * 1.4, seg / 2);
          tr.hitTrees(_p, _qq, _half, _v.copy(this.dir).multiplyScalar(30));
        }
      }
    } catch (err) {
      reportError('[rival] beam tick failed', err);
    }
  }

  private bite(): void {
    const ctx = this.ctx;
    const c = this.charge;
    const e = this.end;
    try {
      const kind = this.endKind === 'building' || this.endKind === 'wall' ? 'building' : this.endKind === 'plane' ? 'plane' : 'ground';
      ctx.fx.explosionEx?.({ position: e, radius: 5 + 7 * c, kind: 'impact', light: true });
      ctx.damage?.apply({ position: e, radius: 8 + 10 * c, impulse: 18, kind: 'explosion', source: 'rival.beam', collider: this.endCol >= 0 ? this.endCol : undefined, dir: this.dir, normal: this.endN, legacyEvent: true });
      const k = K.kitOf(ctx);
      if (k) K.bite(k, ctx, e, this.endN, this.dir, this.radius, 10, this.host.color());
      this.host.landed(kind, e);
    } catch (err) {
      reportError('[rival] beam bite failed', err);
    }
  }

  /** Per frame (real dt for the pulse; positions from the last step). */
  frame(realDt: number, quality: string): void {
    const bm = this.mesh, fl = this.flares;
    if (!bm || !fl) return;
    const col = this.host.color();
    const t = this.clock;
    if (this.phase === 1) {
      // the charge ball between his palms + motes pouring in
      this.host.palms(_p);
      const s = 0.6 + 2.6 * this.charge;
      fl.set(FL.BALL, _p, s * (1 + 0.1 * Math.sin(t * 40)), col, 1.4 + this.charge, 0.9, t * 2, true);
      this.gatherT -= realDt;
      if (this.gatherT <= 0) {
        this.gatherT = quality === 'low' ? 0.12 : 0.05;
        const k = K.kitOf(this.ctx);
        if (k) K.gather(k, _p, quality === 'low' ? 2 : 5, 3, 14, col, this.charge);
      }
      bm.hide();
      fl.off(FL.IMPACT);
      fl.off(FL.MUZZLE);
    } else if (this.phase === 2 || (this.phase === 3 && this.fade > 0)) {
      fl.off(FL.BALL);
      let a: number;
      let R = this.radius;
      if (this.phase === 2) {
        a = Math.min(1, this.t / 0.06);
        const left = this.dur - this.t;
        if (left < 0.3) a *= Math.max(0, left / 0.3);
        R *= 1 + 0.35 * Math.exp(-this.t * 8);
      } else {
        this.fade = Math.max(0, this.fade - realDt / 0.3);
        a = this.fade * 0.6;
        R *= 0.5 + 0.5 * this.fade;
        if (this.fade <= 0) this.phase = 0;
      }
      R *= 1 + 0.045 * Math.sin(t * 47);
      bm.set(this.origin, this.dir, this.dist, R, a, col, !this.biting && this.endKind !== 'clash', quality !== 'low', 1.1);
      fl.set(FL.MUZZLE, this.origin, Math.min(4, 1 + R * 0.55), col, 1.1 * a, 1, t * 0.9, false);
      if ((this.biting || this.endKind === 'clash') && a > 0.01) fl.set(FL.IMPACT, this.end, Math.min(40, Math.max(5, R * 4.5)) * (1 + 0.1 * Math.sin(t * 37)), col, 2 * a, 0.8, t * 0.7, false);
      else fl.off(FL.IMPACT);
      this.sparkT -= realDt;
      if (this.phase === 2 && this.sparkT <= 0) {
        this.sparkT = quality === 'low' ? 0.1 : 0.04;
        const k = K.kitOf(this.ctx);
        if (k) K.beamSparks(k, this.origin, this.dir, this.dist, R, quality === 'low' ? 2 : 4, col);
      }
    } else {
      bm.hide();
      fl.off(FL.BALL);
      fl.off(FL.MUZZLE);
      fl.off(FL.IMPACT);
    }
    fl.commit();
  }

  /** Hide everything at once (rival removed). */
  clear(): void {
    this.phase = 0;
    this.clash = false;
    this.mesh?.hide();
    if (this.flares) {
      this.flares.off(FL.BALL);
      this.flares.off(FL.MUZZLE);
      this.flares.off(FL.IMPACT);
      this.flares.off(FL.IMPACT2);
      this.flares.commit();
    }
  }

  dispose(): void {
    this.mesh?.dispose();
    this.flares?.dispose();
    this.mesh = null;
    this.flares = null;
  }
}
