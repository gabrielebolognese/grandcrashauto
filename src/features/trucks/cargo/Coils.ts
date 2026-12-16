import * as THREE from 'three';
import { RAPIER, G, groups, BodyInterpolator } from '../../../core/Physics';
import type { GameContext } from '../../../game/contracts';
import type { FleetSystem } from '../../fleet/FleetSystem';
import { F_FORCE, F_NOWHEELS, F_PART, type DefBatch } from '../../fleet/render/FleetRenderer';
import { PART } from '../../fleet/types';
import { COIL_ID } from '../defs';
import { BUCKLE, FLATBED } from '../geo';
import type { TrailerRig } from '../TrailerRig';
import { TrailerSense, type Cargo } from './Cargo';

/**
 * V05-c · Steel coils: four 3.5 t coils chained across the flatbed (part of the trailer mesh: PART.box in front of the
 * fold, BUCKLE.boxBit behind it, plus one cargo collider). They break loose when the trailer tips past 25°, crashes at
 * speed (they keep the momentum the trailer lost: they ROLL ON, over the cab), takes 50 dp of hits, buckles (flung up
 * by the folding deck), dies, or on V (the chains): each becomes a real rolling body (Rapier cylinder, 3.5 t) spinning
 * at the speed it rolls, drawn as an instance of the `steelcoil` part def (0 new materials, 1 draw while any rolls),
 * fading after 40 s. R reloads.
 */

const MAX_LOOSE = 12;
const LIFE = 40;
const Z = new THREE.Vector3(0, 0, 1);
/** A Rapier cylinder stands on its local Y; a coil on the deck lies along the trailer's X. */
const LAY = new THREE.Quaternion().setFromAxisAngle(Z, -Math.PI / 2);

interface LooseCoil {
  body: RAPIER.RigidBody;
  interp: BodyInterpolator;
  slot: number;
  life: number;
  scale: number;
}

const _p = new THREE.Vector3();
const _d = new THREE.Vector3();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _ax = new THREE.Vector3();
const _fw = new THREE.Vector3();
const _carry = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _qb = new THREE.Quaternion();
const _o = new THREE.Object3D();
const _m = new THREE.Matrix4();
const _c = new THREE.Color(0xffffff);
const _rt = { x: 0, y: 0, z: 0 };
const _rq = { x: 0, y: 0, z: 0, w: 1 };

/** Every loose coil of the game (≤ 12, the oldest goes first): bodies + instances of the `steelcoil` batch. */
export class CoilField {
  readonly coils: LooseCoil[] = [];
  private batch: DefBatch | null = null;

  constructor(private ctx: GameContext) {}

  private batchOf(): DefBatch | null {
    if (this.batch) return this.batch;
    const fleet = this.ctx.fleet as unknown as FleetSystem | undefined;
    this.batch = fleet ? (fleet.batch(COIL_ID) as DefBatch) : null;
    return this.batch;
  }

  /** A rolling coil at a world (LOCAL) pose whose local +Y is the coil's axis. */
  release(p: THREE.Vector3, q: THREE.Quaternion, vel: THREE.Vector3, spin: THREE.Vector3, s: number): void {
    const batch = this.batchOf();
    if (!batch) return;
    while (this.coils.length >= MAX_LOOSE) this.remove(0);
    const T = FLATBED;
    const w = this.ctx.physics.world;
    const body = w.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(p.x, p.y, p.z)
        .setRotation({ x: q.x, y: q.y, z: q.z, w: q.w })
        .setLinvel(vel.x, vel.y, vel.z)
        .setAngvel({ x: spin.x, y: spin.y, z: spin.z })
        .setCcdEnabled(true)
        .setLinearDamping(0.03)
        .setAngularDamping(0.08),
    );
    const col = w.createCollider(
      RAPIER.ColliderDesc.cylinder((T.coilW / 2) * s, T.coilR * s)
        .setMass(T.coilMass * s * s * s)
        .setFriction(0.9)
        .setRestitution(0.05)
        .setCollisionGroups(groups(G.DEBRIS, G.WORLD | G.PROP | G.PARKED | G.DEBRIS | G.PLAYER)),
      body,
    );
    this.ctx.physics.tag(col, { kind: 'debris', material: 'metal' });
    const slot = batch.add(_m.identity(), _c, 0);
    batch.flags[slot] |= F_PART | F_NOWHEELS | F_FORCE;
    batch.setPose(slot, p.x, p.y, p.z, q.x, q.y, q.z, q.w, s);
    const interp = new BodyInterpolator();
    interp.reset(body);
    this.coils.push({ body, interp, slot, life: LIFE, scale: s });
  }

  private remove(i: number): void {
    const c = this.coils[i];
    this.coils.splice(i, 1);
    if (c.body.isValid()) this.ctx.physics.removeBody(c.body);
    this.batch?.remove(c.slot);
  }

  postStep(): void {
    for (const c of this.coils) if (c.body.isValid() && !c.body.isSleeping()) c.interp.capture(c.body);
  }

  /** The instances follow their bodies; the last second shrinks them away. */
  update(dt: number, alpha: number): void {
    const b = this.batch;
    if (!b) return;
    for (let i = this.coils.length - 1; i >= 0; i--) {
      const c = this.coils[i];
      c.life -= dt;
      if (c.life <= 0 || !c.body.isValid()) {
        this.remove(i);
        continue;
      }
      if (c.body.isSleeping() && c.life > 1) continue;
      c.interp.apply(_o, alpha);
      const p = _o.position, q = _o.quaternion;
      b.setPose(c.slot, p.x, p.y, p.z, q.x, q.y, q.z, q.w, c.scale * Math.min(1, c.life));
    }
  }

  dispose(): void {
    while (this.coils.length) this.remove(this.coils.length - 1);
  }
}

export class CoilsCargo implements Cargo {
  private on = false;
  private col: RAPIER.Collider | null = null;
  private sense: TrailerSense;
  private dp0 = 0;

  constructor(
    private ctx: GameContext,
    private rig: TrailerRig,
    private field: CoilField,
  ) {
    this.sense = new TrailerSense(rig);
    this.load();
  }

  get loaded(): number {
    return this.on ? FLATBED.coilsZ.length : 0;
  }

  private get fleet(): FleetSystem | null {
    return (this.ctx.fleet as unknown as FleetSystem | undefined) ?? null;
  }

  private load(): void {
    const fv = this.rig.fv;
    this.dropCollider();
    fv.showPart(PART.box);
    fv.showPart(BUCKLE.boxBit);
    this.on = true;
    const body = fv.body;
    const fleet = this.fleet;
    if (body && fleet) {
      const T = FLATBED;
      const s = fv.scale;
      const z1 = T.coilsZ[0] + T.coilR, z0 = T.coilsZ[T.coilsZ.length - 1] - T.coilR;
      const desc = RAPIER.ColliderDesc.cuboid((T.coilW / 2 + 0.01) * s, T.coilR * s, ((z1 - z0) / 2) * s)
        .setTranslation(0, (T.deckY + T.coilR) * s, ((z0 + z1) / 2) * s)
        .setDensity(0)
        .setFriction(0.5)
        .setCollisionGroups(groups(G.PARKED, G.ALL))
        .setActiveEvents(RAPIER.ActiveEvents.CONTACT_FORCE_EVENTS)
        .setContactForceEventThreshold(fv.mass * 160);
      this.col = this.ctx.physics.world.createCollider(desc, body);
      this.ctx.physics.tag(this.col, { kind: 'parkedCar', material: 'metal', data: { fleet: fv.id } });
      fleet.colliders.set(this.col.handle, fv);
    }
    this.dp0 = fv.dp;
    this.sense.reset();
  }

  private dropCollider(): void {
    const c = this.col;
    this.col = null;
    if (!c) return;
    this.fleet?.colliders.delete(c.handle);
    if (c.isValid()) this.ctx.physics.removeCollider(c);
  }

  /**
   * Every coil breaks loose: `side` = sideways push (+ = the trailer's left), `carry` = momentum kept from a crash,
   * `up` = an upward fling (m/s, a buckling deck). They spin at the speed they roll along the trailer.
   */
  private spill(side: number, carry: THREE.Vector3 | null, up: number, cause: string): number {
    const fv = this.rig.fv;
    const body = fv.body;
    if (!this.on || !body) return 0;
    this.on = false;
    this.dropCollider();
    fv.hidePart(PART.box);
    fv.hidePart(BUCKLE.boxBit);
    const T = FLATBED;
    const s = fv.scale;
    const t = body.translation(_rt);
    const r = body.rotation(_rq);
    _qb.set(r.x, r.y, r.z, r.w);
    _ax.set(1, 0, 0).applyQuaternion(_qb);
    _fw.set(0, 0, 1).applyQuaternion(_qb);
    _q.copy(_qb).multiply(LAY);
    for (const z of T.coilsZ) {
      _p.set(0, (T.deckY + T.coilR) * s, z * s).applyQuaternion(_qb).add(_d.set(t.x, t.y, t.z));
      const vp = body.velocityAtPoint(_p);
      _v.set(vp.x, vp.y, vp.z);
      if (carry) _v.add(carry);
      _v.addScaledVector(_ax, side * (1 + Math.random() * 1.5));
      _v.y += up * (0.6 + Math.random() * 0.8);
      // rolling along the trailer: ω = axis × v/R (no skid), plus a wobble
      _w.copy(_ax).multiplyScalar(_v.dot(_fw) / (T.coilR * s));
      _w.x += (Math.random() - 0.5) * 0.8;
      _w.z += (Math.random() - 0.5) * 0.8;
      this.field.release(_p, _q, _v, _w, s);
    }
    const n = T.coilsZ.length;
    this.ctx.events.emit('trucks.spill', { kind: 'coils', count: n });
    if (cause !== 'chains') this.ctx.cameraRig.shake(0.3, 0.5);
    try {
      _p.set(0, T.deckY * s, 0).applyQuaternion(_qb).add(_d.set(t.x, t.y, t.z));
      this.ctx.fx.sparks(_p, _d.set(0, 1, 0), 1.1);
    } catch {
      /* fx not ready */
    }
    return n;
  }

  fn(): string {
    const n = this.spill(-1, null, 0.3, 'chains');
    return n ? `Chains off: ${n} steel coils roll off` : 'No coils left (R reloads)';
  }

  fixedUpdate(): void {
    if (!this.rig.alive || !this.on) return;
    this.sense.step();
    const sn = this.sense;
    const body = this.rig.fv.body;
    if (sn.tilt > 25 && body) {
      // roll off toward the side the trailer leans (its local +X pointing down = they go left)
      const r = body.rotation(_rq);
      this.spill(2 * (r.x * r.y + r.w * r.z) < 0 ? 1 : -1, null, 0, 'tip');
    } else if (sn.jolt > 6 && sn.preSpeed > 12) this.spill(0, _carry.copy(sn.lost).multiplyScalar(0.95), 0.5, 'crash');
    else if (this.rig.fv.dp - this.dp0 >= 50) this.spill(Math.random() < 0.5 ? -1 : 1, null, 1.5, 'hit');
  }

  update(): void {
    /* part of the trailer mesh */
  }

  reload(): void {
    if (!this.rig.buckle?.buckled) this.load(); // a buckled flatbed keeps its halves bare (R brings a fresh trailer)
  }

  /** V05-c: the deck folds under them: the chains snap and the coils are flung (a crash's momentum kept: they roll on). */
  splitAt(_zCut: number, carry?: THREE.Vector3 | null): boolean {
    return this.spill((Math.random() - 0.5) * 0.6, carry ? _carry.copy(carry).multiplyScalar(0.95) : null, 3, 'buckle') > 0;
  }

  onDeath(): void {
    this.spill(Math.random() < 0.5 ? -1 : 1, null, 2.5, 'blast');
  }

  dispose(): void {
    this.dropCollider();
  }
}
