import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { fix, len2, len3 } from '../../core/math';
import type { FeatureSystem } from '../../game/features';
import type { GameContext } from '../../game/contracts';
import type { NpcThreat } from '../reactions/types';
import { GV } from './config';
import { StompSound } from './Sound';

/**
 * ASK-T2 · GULLIVER: walking people under the T2-N10 size ray (god-size registry 'walkers'; T2's 'people' = other ragdolls).
 *
 * People have no Rapier bodies (walkers are posed analytically, C03 ragdolls are particles), so the ray finds them
 * through `npcs.personRay` (the registry's `pick`) and each sized person gets a PROXY: a kinematic capsule that follows
 * them every fixed step (feet + half height upright, the pelvis when down). The size ray holds the proxy like any body
 * (spring, glow shell, shove of the neighbours, landing impacts); `setScale` writes the person's scale in NpcSystem
 * (rendering, ragdolls, hit tests, long strides) and resizes the capsule. Big enough (solidAt) the capsule is SOLID
 * (cars crash into the shins, props get kicked); still bigger every footstep is a STOMP (dust, thud, shake, people
 * popped up) and from crushAt a D01 crush under the sole. Walking giants are C08 threats: people dive out of the way.
 * You on foot: the walker's own `setScale` (footPlayable hook); your steps stomp too.
 */

export interface Person {
  /** NPC person ref (> 0) or −id of a bare C03 body. */
  ref: number;
  /** Bare C03 body id (−1 for NPCs). */
  rag: number;
  /** Bare body: its absolute scale (NPCs read theirs live). */
  s: number;
  /** Scale at first touch (GC once back there and left alone). */
  base: number;
  body: RAPIER_T.RigidBody | null;
  col: RAPIER_T.Collider | null;
  /** Scale the capsule is built for. */
  cs: number;
  solid: boolean;
  touch: number;
  /** personFeet state: 1 upright, 2 down / flying. */
  st: number;
  x: number;
  y: number;
  z: number;
  vx: number;
  vz: number;
  acc: number;
  foot: number;
  fresh: boolean;
}

const PROXY_GROUPS_SOLID = groups(G.PROP, G.ALL & ~G.WORLD);
const PROXY_GROUPS_GHOST = groups(G.PROP, 0);
const _p = new THREE.Vector3();
const _dp = new THREE.Vector3();
const _t = { x: 0, y: 0, z: 0 };
const _pick = { body: null as unknown as RAPIER_T.RigidBody, point: new THREE.Vector3() };
const _threat: NpcThreat = { x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, hx: 1, hy: 1, hz: 1, fx: 0, fz: 1, yawRate: 0, big: true };

export class GulliverSystem implements FeatureSystem {
  readonly name = 'gulliver';
  readonly people: Person[] = [];
  private readonly sound: StompSound;
  private clock = 0;
  private offs: (() => void)[] = [];
  // you on foot
  private meX = 0;
  private meZ = 0;
  private meAcc = 0;
  private meFoot = 1;
  private meFresh = true;
  stomps = 0;
  crushes = 0;

  constructor(readonly ctx: GameContext) {
    this.sound = new StompSound(ctx);
  }

  init(): void {
    const ctx = this.ctx;
    this.offs.push(
      ctx.events.on('originShift', (e) => {
        for (const p of this.people) {
          p.x -= e.delta.x;
          p.z -= e.delta.z;
        }
        this.meX -= e.delta.x;
        this.meZ -= e.delta.z;
      }),
      ctx.events.on('physicsBudget.cleanup', () => this.clear()),
    );
    const off = ctx.npcs.addThreat?.((emit) => this.threats(emit));
    if (off) this.offs.push(off);
  }

  // ─────────────────────────────── the registry's side ───────────────────────────────
  /** The crosshair ray meets a person before maxDist: their proxy body (created on demand). */
  pick(o: THREE.Vector3, d: THREE.Vector3, maxDist: number): { body: RAPIER_T.RigidBody; point: THREE.Vector3 } | null {
    const ph = this.ctx.npcs.personRay?.(o, d, maxDist, 0.15) ?? null;
    // walking NPCs (and the ones we already hold, flying or not); other ragdolls are T2's 'people' (ragdolls.rescale)
    if (!ph || ph.ref <= 0 || (ph.ragdoll >= 0 && !this.people.some((q) => q.ref === ph.ref))) return null;
    const p = this.person(ph.ref, -1);
    if (!p || !p.body) return null;
    _pick.body = p.body;
    _pick.point.copy(ph.point);
    return _pick;
  }

  /** The person behind a proxy body. */
  byBody(handle: number): Person | null {
    for (const p of this.people) if (p.body && p.body.handle === handle) return p;
    return null;
  }

  /** Get or make the record (and proxy) of a person ref; null = gone / over the cap. */
  person(ref: number, rag: number): Person | null {
    for (const p of this.people) if (p.ref === ref) {
      p.touch = this.clock;
      return p;
    }
    const st = this.locate(ref, rag, _p);
    if (!st) return null;
    if (this.people.length >= GV.maxPeople) {
      // the oldest untouched one at its own size goes first
      const i = this.people.findIndex((q) => Math.abs(this.scaleOf(q) / q.base - 1) < 0.02);
      if (i < 0) return null;
      this.forget(this.people[i]);
    }
    const s = ref > 0 ? (this.ctx.npcs.personScale?.(ref) ?? 1) : 1;
    const p: Person = {
      ref, rag, s, base: s, body: null, col: null, cs: 0, solid: false, touch: this.clock, st,
      x: _p.x, y: _p.y, z: _p.z, vx: 0, vz: 0, acc: 0, foot: 1, fresh: true,
    };
    this.makeBody(p, s);
    this.people.push(p);
    return p;
  }

  scaleOf(p: Person): number {
    if (p.ref > 0) return this.ctx.npcs.personScale?.(p.ref) || p.s;
    return p.s;
  }

  setScale(p: Person, s: number): boolean {
    p.touch = this.clock;
    if (p.ref > 0) {
      if (!this.ctx.npcs.setPersonScale?.(p.ref, s)) return false;
    } else {
      const rd = this.ctx.ragdolls;
      if (!rd?.rescale || !rd.rescale(p.rag, s)) return false;
      p.s = s;
    }
    this.fitCollider(p, s);
    return true;
  }

  alive(p: Person): boolean {
    return !!p.body && this.people.includes(p) && this.locate(p.ref, p.rag, _p) !== 0;
  }

  despawn(p: Person): void {
    if (p.ref > 0) this.ctx.npcs.personRemove?.(p.ref);
    else this.ctx.ragdolls?.release?.(p.rag);
    this.forget(p);
  }

  // ─────────────────────────────── proxies ───────────────────────────────
  /** Feet (1) / pelvis (2) of a person → out; 0 = gone. */
  private locate(ref: number, rag: number, out: THREE.Vector3): number {
    if (ref > 0) return this.ctx.npcs.personFeet?.(ref, out) ?? 0;
    const rd = this.ctx.ragdolls;
    return rd && rd.alive(rag) && rd.pelvisOf(rag, out) ? 2 : 0;
  }

  private makeBody(p: Person, s: number): void {
    const w = this.ctx.physics.world;
    const cy = p.st === 1 ? p.y + 0.875 * s : p.y;
    const body = w.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(p.x, cy, p.z));
    const r = 0.28 * s;
    const col = w.createCollider(RAPIER.ColliderDesc.capsule(Math.max(0.01, 0.875 * s - r), r).setCollisionGroups(PROXY_GROUPS_GHOST).setMass(70 * s * s * s), body);
    this.ctx.physics.tag(col, { kind: 'npc', material: 'flesh', id: -1 });
    p.body = body;
    p.col = col;
    p.cs = s;
    p.solid = false;
  }

  private fitCollider(p: Person, s: number): void {
    const c = p.col;
    if (!c || !this.ctx.physics.world.colliders.contains(c.handle)) return;
    if (Math.abs(s / p.cs - 1) > 0.01) {
      const r = 0.28 * s;
      c.setRadius(r);
      c.setHalfHeight(Math.max(0.01, 0.875 * s - r));
      p.cs = s;
    }
    const solid = p.st === 1 && s >= GV.solidAt;
    if (solid !== p.solid) {
      c.setCollisionGroups(solid ? PROXY_GROUPS_SOLID : PROXY_GROUPS_GHOST);
      p.solid = solid;
    }
  }

  private forget(p: Person): void {
    const i = this.people.indexOf(p);
    if (i >= 0) this.people.splice(i, 1);
    this.ctx.physics.removeBody(p.body);
    p.body = null;
    p.col = null;
  }

  clear(): void {
    for (let i = this.people.length - 1; i >= 0; i--) this.forget(this.people[i]);
  }

  // ─────────────────────────────── per step ───────────────────────────────
  fixedUpdate(dt: number): void {
    this.clock += dt;
    for (let i = this.people.length - 1; i >= 0; i--) {
      const p = this.people[i];
      const st = this.locate(p.ref, p.rag, _p);
      if (!st || !p.body || !this.ctx.physics.world.bodies.contains(p.body.handle)) {
        this.forget(p);
        continue;
      }
      const s = this.scaleOf(p);
      // back at their own size and left alone: the proxy goes
      if (Math.abs(s / p.base - 1) < 0.02 && this.clock - p.touch > 4) {
        this.forget(p);
        continue;
      }
      const wasUp = p.st === 1;
      p.st = st;
      this.fitCollider(p, s);
      const dx = _p.x - p.x, dz = _p.z - p.z;
      const step = len2(dx, dz);
      p.x = _p.x;
      p.y = _p.y;
      p.z = _p.z;
      if (dt > 0) {
        p.vx += (dx / dt - p.vx) * 0.2;
        p.vz += (dz / dt - p.vz) * 0.2;
      }
      _t.x = _p.x;
      _t.y = st === 1 ? _p.y + 0.875 * s : _p.y;
      _t.z = _p.z;
      p.body.setNextKinematicTranslation(_t);
      // footsteps (upright, walking; a jump of > 3 strides = teleport / respawn, no stomp)
      if (st !== 1 || !wasUp || p.fresh || step > 3 * GV.stride * s) {
        p.fresh = false;
        p.acc = 0;
        continue;
      }
      if (s < GV.stompAt) continue;
      p.acc += step;
      const L = GV.stride * s;
      if (p.acc >= L) {
        p.acc -= L;
        p.foot = -p.foot;
        // the foot that lands: a little to the side of the line of travel
        const sp = Math.max(1e-3, len2(p.vx, p.vz));
        const side = 0.12 * s * p.foot;
        this.stomp(_p.x + (p.vz / sp) * side, _p.y, _p.z - (p.vx / sp) * side, s, 0, p.ref);
      }
    }
  }

  update(): void {
    this.meSteps();
  }

  /** You on foot: your own footsteps (and landings) once you are big. */
  private meSteps(): void {
    const ctx = this.ctx;
    const w = ctx.walker;
    const s = w.sizeScale ?? 1;
    if ((ctx.game.mode as string) !== 'foot' || w.mode !== 'ground' || !w.worldPosition || w.ragdolled) {
      this.meFresh = true;
      if (w.giantLanded) w.giantLanded = 0;
      return;
    }
    const wp = w.worldPosition;
    const land = w.giantLanded ?? 0;
    if (land > 0) {
      w.giantLanded = 0;
      if (s >= GV.stompAt) this.stomp(wp.x, wp.y, wp.z, s, land, 0);
    }
    const dx = wp.x - this.meX, dz = wp.z - this.meZ;
    const step = len2(dx, dz);
    this.meX = wp.x;
    this.meZ = wp.z;
    const gy = w.surfaceY?.(wp.x, wp.z) ?? wp.y;
    if (this.meFresh || step > 3 * GV.stride * s || s < GV.stompAt || wp.y > gy + 0.3 * s) {
      this.meFresh = false;
      this.meAcc = 0;
      return;
    }
    this.meAcc += step;
    const L = GV.stride * s;
    if (this.meAcc >= L) {
      this.meAcc -= L;
      this.meFoot = -this.meFoot;
      const yaw = w.worldYaw ?? 0;
      const side = 0.12 * s * this.meFoot;
      this.stomp(wp.x - Math.cos(yaw) * side, wp.y, wp.z + Math.sin(yaw) * side, s, 0, 0);
    }
  }

  /** One giant footstep (LOCAL point on the ground, absolute scale s). land = a landing speed (bigger stomp). */
  private stomp(x: number, y: number, z: number, s: number, land: number, ref: number): void {
    const ctx = this.ctx;
    const cam = ctx.engine.camera.position;
    const dist = len3(x - cam.x, y - cam.y, z - cam.z);
    const reach = GV.hearR * s;
    if (dist > reach) return;
    this.stomps++;
    const near = 1 - dist / reach;
    const hard = land > 0 ? Math.min(2.5, 1 + land / 12) : 1;
    _dp.set(x, y + 0.05, z);
    try {
      ctx.fx.dust(_dp, Math.min(3, 0.14 * s * hard), 0xcbb89a);
      if (land > 0 && s >= 6) ctx.features.shockwave?.spawn({ position: _dp, tier: 'small', reach: 3 * s, strength: Math.min(1, hard * 0.5), source: 'gulliver.land', damage: false });
    } catch {
      /* fx */
    }
    const k = Math.min(1.2, (s / 14) * hard) * near;
    if (k > 0.03) {
      if ((ctx.game.mode as string) === 'foot') ctx.walker.shake?.(k, 0.3 + 0.1 * hard);
      else ctx.cameraRig.blastShake?.(k * 0.6, 0.35, 0);
    }
    this.sound.stomp(s, dist, near, land > 0);
    if (ref === 0 && k > 0.2) ctx.events.emit('vibrate', { pattern: [40 + Math.round(40 * k)] });
    // people around the sole pop off their feet (giants ≥ 2.5 × their look are skipped by NpcSystem)
    ctx.npcs.ragdollHit?.(x, y + 0.2, z, 0.8 * s * hard, 0, GV.popUp + 0.25 * s * hard, 0);
    // the sole crushes what is under it
    if (s >= GV.crushAt && ctx.damage) {
      this.crushes++;
      try {
        ctx.damage.apply({
          position: _dp,
          radius: 0.45 * s * hard,
          impulse: GV.pushK * s * s * hard,
          damage: GV.dmgK * s * s * hard,
          kind: 'crush',
          source: 'gulliver.stomp',
          falloff: 'smooth',
        });
      } catch {
        /* D01 */
      }
    }
  }

  /** C08: walking giants (and you, big) are movers people dive away from. */
  private threats(emit: (t: NpcThreat) => void): void {
    for (const p of this.people) {
      if (p.st !== 1 || p.ref <= 0) continue;
      const s = this.scaleOf(p);
      if (s < GV.stompAt) continue;
      this.emitGiant(emit, p.x, p.y, p.z, p.vx, p.vz, s);
    }
    const w = this.ctx.walker;
    const s = w.sizeScale ?? 1;
    if (s >= GV.stompAt && (this.ctx.game.mode as string) === 'foot' && w.worldPosition && w.worldVelocity) {
      const wp = w.worldPosition, v = w.worldVelocity;
      this.emitGiant(emit, wp.x, wp.y, wp.z, v.x, v.z, s);
    }
  }

  private emitGiant(emit: (t: NpcThreat) => void, x: number, y: number, z: number, vx: number, vz: number, s: number): void {
    const sp = len2(vx, vz);
    if (sp < 0.3) return;
    // reported a touch faster than it walks: people notice a giant early (C08 ignores slow movers)
    const k = Math.max(1, 6 / sp);
    const T = _threat;
    T.x = x;
    T.y = y + 0.9 * s;
    T.z = z;
    T.vx = vx * k;
    T.vy = 0;
    T.vz = vz * k;
    T.hx = 0.5 * s;
    T.hy = 0.9 * s;
    T.hz = 0.45 * s;
    T.fx = vx / sp;
    T.fz = vz / sp;
    T.yawRate = 0;
    T.big = true;
    emit(T);
  }

  json(): Record<string, unknown> {
    const w = this.ctx.walker;
    return {
      people: this.people.length,
      giants: this.people.filter((p) => this.scaleOf(p) >= GV.stompAt).length,
      solid: this.people.filter((p) => p.solid).length,
      me: fix(w.sizeScale ?? 1, 2),
      stomps: this.stomps,
      crushes: this.crushes,
    };
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.clear();
  }
}
