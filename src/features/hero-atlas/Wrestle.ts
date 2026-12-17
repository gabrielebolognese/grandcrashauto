import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { G } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { len2 } from '../../core/math';
import type { Kaiju } from '../kaiju/Kaiju';
import type { AtlasSystem } from './AtlasSystem';
import { ATLAS } from './config';

type Phase = 'none' | 'closing' | 'lock' | 'suplex' | 'recover';

const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _qi = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _ax = new THREE.Vector3();
const ONE = new THREE.Vector3(1, 1, 1);
const SUPLEX_DEG = 125;
/** Root-to-root distance of the lock: its body (~30 m) + his (16 m) + the gap. */
const LOCK_DIST = 46;

const smooth = (x: number) => {
  const t = x < 0 ? 0 : x > 1 ? 1 : x;
  return t * t * (3 - 2 * t);
};

/**
 * T8-N01 · Kaiju wrestling. E facing Brinehorn (Y05, live within 200 m) = GRAPPLE: he closes in, both lock (its
 * `grappled` seam: it stops, faces him, hands on his shoulders; his arms on its chest), a tug meter 0–100 on the mode
 * card: mash FIRE / E or rock A–D to push, the Kaiju pushes back at a random-walk rate; the pair slides along the line
 * with the balance. 100 = SUPLEX: a scripted 2.4 s arc (its `carry` seam: one rigid LOCAL transform of the whole body,
 * lifted and rotated 125° about a pivot over his head), slammed behind him: Y05 `stagger(6)`, F02 huge, D01 1500 HP
 * r 60, F09 cataclysm on water; then it rolls back onto its feet where it landed. 0 = it throws HIM 300 m (no damage).
 */
export class AtlasWrestle {
  phase: Phase = 'none';
  tug = 50;
  private back = 10;
  private t = 0;
  private k: Kaiju | null = null;
  /** Unit horizontal direction kaiju → hero (LOCAL). */
  private readonly dir = new THREE.Vector3(0, 0, 1);
  private readonly pivot = new THREE.Vector3();
  private readonly land = new THREE.Vector3();
  private readonly delta = new THREE.Vector3();
  private readonly slamQ = new THREE.Quaternion();
  private readonly slamT = new THREE.Vector3();
  private readonly mat = new THREE.Matrix4();
  private lastX = 0;
  private slamDone = false;
  private slowT = 0;
  private shoveV = 0;
  private shoveT = 0;
  private readonly shoveD = new THREE.Vector3();
  private readonly camAt = new THREE.Vector3();
  private readonly camLook = new THREE.Vector3();

  constructor(private ctx: GameContext, private sys: AtlasSystem) {}

  get locked(): boolean {
    return this.phase === 'closing' || this.phase === 'lock';
  }
  get suplexing(): boolean {
    return this.phase === 'suplex' || this.phase === 'recover';
  }

  kaiju(): Kaiju | null {
    try {
      return this.ctx.features.kaiju?.creature?.() ?? null;
    } catch {
      return null;
    }
  }

  /** A standing Kaiju within wrestle range of him, else null. */
  kaijuNear(): Kaiju | null {
    const k = this.kaiju();
    if (!k || !k.alive) return null;
    return len2(k.px - this.sys.pos.x, k.pz - this.sys.pos.z) < ATLAS.wrestleRange ? k : null;
  }

  state(): Record<string, unknown> | null {
    if (this.phase === 'none') return null;
    return { phase: this.phase, tug: Math.round(this.tug) };
  }

  // ───────────────────────────── grapple ─────────────────────────────
  start(): string {
    const sys = this.sys;
    if (!sys.giant) return 'error: not in Atlas form';
    if (this.phase !== 'none') return `atlas wrestle: ${this.phase}`;
    const k = this.kaijuNear();
    if (!k) return this.kaiju()?.alive ? 'error: the Kaiju is more than 200 m away (walk closer, or blink)' : 'error: no Kaiju standing (kaiju here)';
    sys.grab.drop();
    sys.gale.stop();
    this.k = k;
    this.dir.set(sys.pos.x - k.px, 0, sys.pos.z - k.pz);
    if (this.dir.lengthSq() < 1) this.dir.set(Math.sin(k.yaw), 0, Math.cos(k.yaw));
    this.dir.normalize();
    this.phase = 'closing';
    this.t = 0;
    this.tug = 50;
    this.back = 10;
    k.grappled(true, sys.pos);
    sys.emit('grapple', sys.pos, 1);
    sys.last = 'grappling the Kaiju';
    sys.toast('🤼 GRAPPLE! Mash FIRE / E (or rock A–D) to push');
    return 'atlas: GRAPPLE — mash FIRE / E to win the shove (tug on the mode card)';
  }

  /** One push (FIRE / E / an A-D swing). */
  tap(): void {
    if (this.phase !== 'lock') return;
    this.tug = Math.min(100, this.tug + ATLAS.tugPerTap);
    this.sys.shake(0.08);
  }

  /** Straight to the suplex (a stunned Kaiju, or the command). */
  suplexNow(): string {
    const sys = this.sys;
    if (!sys.giant) return 'error: not in Atlas form';
    const k = this.kaijuNear();
    if (!k) return 'error: no Kaiju within 200 m';
    if (this.phase === 'none') {
      this.k = k;
      this.dir.set(sys.pos.x - k.px, 0, sys.pos.z - k.pz);
      if (this.dir.lengthSq() < 1) this.dir.set(Math.sin(k.yaw), 0, Math.cos(k.yaw));
      this.dir.normalize();
      k.grappled(true, sys.pos);
    }
    this.place(1);
    this.beginSuplex();
    return 'atlas: SUPLEX — lifted over his head and slammed behind him';
  }

  /** A punch shoves it (Δ m over `sec` s, LOCAL direction). */
  shove(dx: number, dz: number, sec: number): void {
    const L = Math.sqrt(dx * dx + dz * dz);
    if (L < 0.1) return;
    this.shoveD.set(dx / L, 0, dz / L);
    this.shoveV = L / Math.max(0.05, sec);
    this.shoveT = sec;
  }

  /** Hero ↔ kaiju at the lock distance along dir (u 0..1 = how much of the way to snap). */
  private place(u: number): void {
    const k = this.k;
    if (!k) return;
    const sys = this.sys;
    const tx = k.px + this.dir.x * LOCK_DIST, tz = k.pz + this.dir.z * LOCK_DIST;
    sys.pos.x += (tx - sys.pos.x) * u;
    sys.pos.z += (tz - sys.pos.z) * u;
  }

  fixedStep(dt: number): void {
    const sys = this.sys;
    const k = this.kaiju();
    // punches' shove
    if (this.shoveT > 0) {
      this.shoveT -= dt;
      if (k && k.alive && !this.suplexing) k.relocate(this.shoveD.x * this.shoveV * dt, this.shoveD.z * this.shoveV * dt);
    }
    if (this.phase === 'none') return;
    if (!k || k !== this.k || (!k.alive && this.phase !== 'recover')) {
      this.end(false);
      return;
    }
    this.t += dt;
    switch (this.phase) {
      case 'closing': {
        // he strides in (0.6 s), they lock
        this.place(Math.min(1, dt * 5));
        if (this.t > 0.6) {
          this.phase = 'lock';
          this.t = 0;
          sys.emit('lock', sys.pos, 1);
          sys.shake(0.6);
        }
        break;
      }
      case 'lock': {
        // the Kaiju pushes back at a random-walk rate
        this.back += (Math.random() - 0.5) * 30 * dt;
        this.back = Math.max(ATLAS.tugBack[0], Math.min(ATLAS.tugBack[1], this.back));
        this.tug = Math.max(0, this.tug - this.back * dt);
        // the pair slides along the line with the balance (he wins: it goes back)
        const v = ((this.tug - 50) / 50) * 7 * dt;
        k.relocate(-this.dir.x * v, -this.dir.z * v);
        this.place(1);
        k.grappled(true, sys.pos);
        if (this.tug >= 100) this.beginSuplex();
        else if (this.tug <= 0) this.thrownBack();
        break;
      }
      case 'suplex':
        this.stepSuplex();
        break;
      case 'recover':
        this.stepRecover();
        break;
    }
  }

  /** Per frame (real time): A–D rocking counts as pushes; the slam's slow-mo; the arms. */
  frame(realDt: number): void {
    const ctx = this.ctx;
    if (this.slowT > 0) {
      this.slowT -= realDt;
      if (this.slowT <= 0) ctx.game.holdTimeScale('heroAtlas.slam', null);
    }
    if (this.phase === 'lock') {
      const x = ctx.input.state.moveX;
      if ((x > 0.6 && this.lastX < -0.2) || (x < -0.6 && this.lastX > 0.2)) this.tap();
      if (Math.abs(x) > 0.6) this.lastX = x;
      // E (grab) during the lock comes through onAction → tap
    }
    const h = this.sys.hero();
    const k = this.k;
    if (h && k && (this.phase === 'lock' || this.phase === 'closing' || this.phase === 'suplex')) h.aimArms(k.center);
  }

  // ───────────────────────────── outcomes ─────────────────────────────
  private thrownBack(): void {
    const sys = this.sys;
    const k = this.k;
    this.end(false);
    // it hurls him 300 m over the street (a knock, no damage)
    const T = 9;
    const vy = 0.5 * ATLAS.gravity * T;
    const vh = ATLAS.thrownBy / T;
    sys.launch(this.dir.x * vh, vy, this.dir.z * vh);
    k?.reel(-this.dir.x, -this.dir.z);
    sys.emit('thrown', sys.pos, 1);
    sys.shake(0.9);
    sys.last = 'the Kaiju threw him 300 m';
    sys.toast('🦖 Brinehorn wins the shove: THROWN 300 m!');
  }

  private beginSuplex(): void {
    const sys = this.sys;
    const k = this.k;
    if (!k) return;
    this.phase = 'suplex';
    this.t = 0;
    this.slamDone = false;
    // pivot between them, over his head; the arc's axis = up × dir (up swings toward / past him)
    const g = sys.floorAt(sys.pos.x, sys.pos.z);
    this.pivot.set((k.px + sys.pos.x) / 2, g + 40, (k.pz + sys.pos.z) / 2);
    _ax.set(this.dir.z, 0, -this.dir.x).normalize();
    // the slam point: 110 m past the pivot along dir (where its shoulders hit)
    this.land.set(this.pivot.x + this.dir.x * 110, 0, this.pivot.z + this.dir.z * 110);
    this.land.y = sys.floorAt(this.land.x, this.land.z) + 25;
    sys.stats.suplexes++;
    sys.emit('suplex', this.pivot, 1);
    sys.shake(0.5);
    this.ctx.ui.setCinematic?.('heroAtlas.suplex', true);
    sys.toast('🤼 SUPLEX!');
    sys.last = 'SUPLEX';
  }

  /** The carry matrix at u (0..1 of the arc): a lift, then the rotation about the pivot. */
  private arc(u: number, out: THREE.Matrix4): THREE.Matrix4 {
    const lift = 22 * smooth(u / 0.3) * (1 - smooth((u - 0.7) / 0.3));
    const th = (SUPLEX_DEG * Math.PI / 180) * (u < 0.25 ? 0.12 * smooth(u / 0.25) : 0.12 + 0.88 * Math.pow((u - 0.25) / 0.75, 2));
    _ax.set(this.dir.z, 0, -this.dir.x).normalize();
    out.makeTranslation(this.pivot.x, this.pivot.y + lift, this.pivot.z)
      .multiply(_m2.makeRotationAxis(_ax, th))
      .multiply(_m.makeTranslation(-this.pivot.x, -this.pivot.y, -this.pivot.z));
    return out;
  }

  private stepSuplex(): void {
    const k = this.k!;
    const u = Math.min(1, this.t / ATLAS.suplexS);
    k.carry(this.arc(u, this.mat));
    if (u >= 1 && !this.slamDone) this.slam();
  }

  private slam(): void {
    const ctx = this.ctx;
    const sys = this.sys;
    const k = this.k!;
    this.slamDone = true;
    const p = _p.set(this.land.x, sys.floorAt(this.land.x, this.land.z), this.land.z);
    const water = sys.waterAt(p.x, p.z);
    const wet = water === water && water > p.y + 2;
    const h = sys.hero();
    try {
      ctx.damage?.apply({ position: p, radius: ATLAS.suplexR, impulse: 140, damage: ATLAS.suplexHp, kind: 'crush', source: 'hero.atlas.suplex', sourceRef: h, falloff: 'smooth', velocity: _w.set(this.dir.x * 20, -40, this.dir.z * 20) });
    } catch (err) {
      reportError('[heroAtlas] suplex damage failed', err);
    }
    k.hurt(ATLAS.suplexHp, false, 'hero.atlas.suplex');
    k.stagger(ATLAS.suplexStagger);
    try {
      ctx.features.shockwave?.spawn({ position: p, tier: 'huge', reach: 900, source: 'hero.atlas.suplex', strength: 1 });
    } catch {
      /* shockwave */
    }
    if (wet) {
      // a 200 m wall of spray, the whole bay sloshes
      _v.set(p.x, water, p.z);
      ctx.fx.waterImpact?.({ position: _v, velocity: _w.set(this.dir.x * 30, -80, this.dir.z * 30), size: 200, cls: 'cataclysm', source: 'hero.atlas.suplex', moment: true });
      for (let i = 0; i < 4; i++) ctx.fx.waterRing?.({ x: p.x, z: p.z, waterY: water, amp: 7 - i * 1.3, width: 22, speed: 16 + i * 5, life: 18, r0: 40, delay: i * 1.1 });
    } else {
      ctx.features.craters?.add({ position: p, radius: 55, kind: 'crater', depth: 8, rim: 6, source: 'hero.atlas.suplex', cut: false });
      ctx.fx.plume?.({ position: p, kind: 'dust', height: 300, width: 450, life: 90, source: 'heroAtlas' });
      for (let i = 0; i < 10; i++) {
        const a = (i / 10) * Math.PI * 2;
        ctx.fx.dust(_v.set(p.x + Math.cos(a) * 40, p.y + 4, p.z + Math.sin(a) * 40), 14, 0xc4b493);
      }
    }
    ctx.features.glass?.shatterSphere(p, 450);
    ctx.features.traffic?.blast(p, 220, 1);
    ctx.physics.applyRadialImpulse(p, 200, 12, G.PROP | G.PARKED | G.DEBRIS | G.NPC, 1.6);
    ctx.npcs.ragdollBlast?.(p, 120, 18);
    ctx.npcs.film?.(p, true, 300, 1500, 0.6);
    ctx.game.holdTimeScale('heroAtlas.slam', 0.3);
    this.slowT = 1.3;
    sys.shake(1);
    ctx.events.emit('giantImpact', { position: p.clone(), length: 150, energy: 2e11 });
    ctx.events.emit('bigMoment', { position: p.clone(), score: 3, kind: 'atlas.suplex', radius: 200 });
    sys.emit('slam', p, wet ? 2 : 1.5);
    // the roll-up: from the slam pose to standing at the landing spot
    this.mat.decompose(this.slamT, this.slamQ, _s);
    const reach = 2 * len2(this.pivot.x - k.px, this.pivot.z - k.pz) + 70;
    this.delta.set(this.dir.x * reach, 0, this.dir.z * reach);
    this.phase = 'recover';
    this.t = 0;
  }

  private stepRecover(): void {
    const k = this.k!;
    // lie there a beat (0.8 s), then roll back up over 2.2 s
    const u = smooth((this.t - 0.8) / 2.2);
    _q.copy(this.slamQ).slerp(_qi.identity(), u);
    _v.lerpVectors(this.slamT, this.delta, u);
    this.mat.compose(_v, _q, ONE);
    k.carry(this.mat);
    if (this.t >= 3) {
      k.relocate(this.delta.x, this.delta.z);
      k.carry(null);
      k.grappled(false);
      this.finish();
    }
  }

  /** The cinematic side shot while it flies (AtlasSystem's camera asks): false = no shot. */
  shot(outPos: THREE.Vector3, outLook: THREE.Vector3): boolean {
    if (this.phase !== 'suplex' && !(this.phase === 'recover' && this.t < 1.6)) return false;
    _ax.set(this.dir.z, 0, -this.dir.x);
    this.camAt.copy(this.pivot).addScaledVector(_ax, 420).addScaledVector(this.dir, 60);
    this.camAt.y = this.pivot.y + 90;
    const g = this.sys.floorAt(this.camAt.x, this.camAt.z);
    if (this.camAt.y < g + 20) this.camAt.y = g + 20;
    this.camLook.copy(this.pivot).addScaledVector(this.dir, 40);
    this.camLook.y += 40;
    outPos.copy(this.camAt);
    outLook.copy(this.camLook);
    return true;
  }

  private finish(): void {
    this.phase = 'none';
    this.ctx.ui.setCinematic?.('heroAtlas.suplex', false);
    this.sys.hero()?.aimArms(null);
    this.k = null;
  }

  /** End the grapple (shrink, R, it died). keepCarry false = put the body down where it is. */
  end(_keep: boolean): void {
    const k = this.k;
    if (k && !k.disposed) {
      if (this.phase === 'suplex' || this.phase === 'recover') {
        // cut short: stand it up where it would have landed
        k.carry(null);
        if (this.phase === 'recover' || this.slamDone) k.relocate(this.delta.x, this.delta.z);
      }
      k.grappled(false);
    }
    if (this.slowT > 0) {
      this.ctx.game.holdTimeScale('heroAtlas.slam', null);
      this.slowT = 0;
    }
    if (this.phase !== 'none') this.finish();
    this.phase = 'none';
  }

  shift(dx: number, dz: number): void {
    this.pivot.x -= dx;
    this.pivot.z -= dz;
    this.land.x -= dx;
    this.land.z -= dz;
    // slamT is a translation in LOCAL space of a rigid transform: x' = R x + t; shifting the world by −d means
    // x' − d = R (x − d) + t' → t' = t − d + R d
    _v.set(dx, 0, dz);
    _w.copy(_v).applyQuaternion(this.slamQ);
    this.slamT.sub(_v).add(_w);
    this.camAt.x -= dx;
    this.camAt.z -= dz;
    this.camLook.x -= dx;
    this.camLook.z -= dz;
  }

  dispose(): void {
    this.end(false);
  }
}
