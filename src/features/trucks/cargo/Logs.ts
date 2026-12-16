import * as THREE from 'three';
import { RAPIER, G, groups, BodyInterpolator } from '../../../core/Physics';
import { warmMaterials } from '../../../core/warm';
import type { GameContext } from '../../../game/contracts';
import type { FleetSystem } from '../../fleet/FleetSystem';
import { buildLogUnit, LOGS } from '../geo';
import type { TrailerRig } from '../TrailerRig';
import { TrailerSense, trailerMatrix, type Cargo } from './Cargo';

/**
 * V03 · Logs: 12 logs (Ø 0.7 m × 12 m) in a honeycomb stack between the stakes. While loaded they are instances
 * locked to the trailer (+ one cargo box collider); they spill when the trailer tips past 20°, takes 40 dp at the
 * stakes, crashes at speed, or on V (the stakes release): each log becomes a real ROLLING body (Rapier cylinder,
 * 900 kg) that keeps the trailer's momentum, bowls over cars and props, and fades after 30 s.
 * One InstancedMesh for every log of every trailer (LogField, noOriginShift: matrices are written LOCAL each frame).
 */

const MAX_LOGS = 72;
const MAX_LOOSE = 36;
const LIFE = 30;

/** Honeycomb stack: rows of 3 / 2 / 3 / 2 / 2 logs (x, y of each log centre, model m). */
const STACK: [number, number][] = (() => {
  const r = LOGS.logR;
  const out: [number, number][] = [];
  const rows = [3, 2, 3, 2, 2];
  let y = LOGS.bedY + r;
  for (const n of rows) {
    for (let i = 0; i < n; i++) out.push([(i - (n - 1) / 2) * r * 2.02, y]);
    y += r * 1.74;
  }
  return out;
})();

export interface Log {
  /** The cargo carrying it, null once loose. */
  owner: LogsCargo | null;
  local: THREE.Matrix4;
  body: RAPIER.RigidBody | null;
  interp: BodyInterpolator;
  life: number;
  scale: number;
}

const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _o = new THREE.Object3D();
const _s = new THREE.Vector3();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _qb = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _a = new THREE.Vector3();
const _carry = new THREE.Vector3();
const _ax = new THREE.Vector3();
const _rt = { x: 0, y: 0, z: 0 };
const _rq = { x: 0, y: 0, z: 0, w: 1 };

/** Every log of the game (loaded + loose): one instanced draw. */
export class LogField {
  readonly mesh: THREE.InstancedMesh;
  readonly logs: Log[] = [];
  private geo: THREE.BufferGeometry;
  private mat: THREE.MeshStandardMaterial;

  constructor(private ctx: GameContext) {
    this.geo = buildLogUnit();
    this.mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.92, metalness: 0 });
    this.mesh = new THREE.InstancedMesh(this.geo, this.mat, MAX_LOGS);
    this.mesh.name = 'trucks.logs';
    this.mesh.count = 0;
    this.mesh.frustumCulled = false;
    this.mesh.castShadow = true;
    this.mesh.receiveShadow = true;
    this.mesh.userData.noOriginShift = true; // matrices are LOCAL, rewritten every frame
    this.mesh.userData.perfOwner = 'trucks';
    ctx.engine.scene.add(this.mesh);
    // Z02: the first spilled load must not compile a program mid-game
    warmMaterials(ctx, [{ material: this.mat, instanced: true, shadow: true }]);
  }

  get loose(): number {
    let n = 0;
    for (const l of this.logs) if (l.body) n++;
    return n;
  }

  add(owner: LogsCargo, local: THREE.Matrix4): Log | null {
    if (this.logs.length >= MAX_LOGS) this.removeOldestLoose();
    if (this.logs.length >= MAX_LOGS) return null;
    const log: Log = { owner, local, body: null, interp: new BodyInterpolator(), life: LIFE, scale: 1 };
    this.logs.push(log);
    return log;
  }

  remove(log: Log): void {
    const i = this.logs.indexOf(log);
    if (i >= 0) this.logs.splice(i, 1);
    if (log.body) this.ctx.physics.removeBody(log.body);
    log.body = null;
    log.owner = null;
  }

  private removeOldestLoose(): void {
    for (const l of this.logs) {
      if (l.body) {
        this.remove(l);
        return;
      }
    }
  }

  /** Loose log body at a world pose (the log's local +Y = its long axis). */
  release(log: Log, p: THREE.Vector3, q: THREE.Quaternion, vel: THREE.Vector3, spin: THREE.Vector3, s: number): void {
    let loose = this.loose;
    while (loose >= MAX_LOOSE) {
      this.removeOldestLoose();
      loose--;
    }
    const w = this.ctx.physics.world;
    const body = w.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(p.x, p.y, p.z)
        .setRotation({ x: q.x, y: q.y, z: q.z, w: q.w })
        .setLinvel(vel.x, vel.y, vel.z)
        .setAngvel({ x: spin.x, y: spin.y, z: spin.z })
        .setCcdEnabled(true)
        .setLinearDamping(0.04)
        .setAngularDamping(0.12),
    );
    const col = w.createCollider(
      RAPIER.ColliderDesc.cylinder((LOGS.logLen / 2) * s, LOGS.logR * s)
        .setMass(900 * s * s * s)
        .setFriction(0.7)
        .setRestitution(0.08)
        .setCollisionGroups(groups(G.DEBRIS, G.WORLD | G.PROP | G.PARKED | G.DEBRIS | G.PLAYER)),
      body,
    );
    this.ctx.physics.tag(col, { kind: 'debris', material: 'wood' });
    log.body = body;
    log.owner = null;
    log.life = LIFE;
    log.scale = s;
    log.interp.reset(body);
  }

  postStep(): void {
    for (const l of this.logs) if (l.body && !l.body.isSleeping()) l.interp.capture(l.body);
  }

  update(dt: number, alpha: number): void {
    const mesh = this.mesh;
    let n = 0;
    for (let i = this.logs.length - 1; i >= 0; i--) {
      const l = this.logs[i];
      if (l.body) {
        l.life -= dt;
        if (l.life <= 0) {
          this.remove(l);
          continue;
        }
      }
    }
    for (const l of this.logs) {
      if (l.owner) {
        l.owner.matrixOf(l, _m2);
      } else if (l.body) {
        l.interp.apply(_o, alpha);
        const fade = Math.min(1, l.life); // the last second: shrink away
        const k = l.scale * fade;
        _m2.compose(_o.position, _o.quaternion, _s.set(LOGS.logR * 2 * k, LOGS.logLen * l.scale, LOGS.logR * 2 * k));
      } else continue;
      mesh.setMatrixAt(n++, _m2);
    }
    mesh.count = n;
    if (n) mesh.instanceMatrix.needsUpdate = true;
  }

  dispose(): void {
    for (const l of this.logs) if (l.body) this.ctx.physics.removeBody(l.body);
    this.logs.length = 0;
    this.mesh.removeFromParent();
    this.mesh.dispose();
    this.geo.dispose();
    this.mat.dispose();
  }
}

export class LogsCargo implements Cargo {
  private logs: Log[] = [];
  private col: RAPIER.Collider | null = null;
  private sense: TrailerSense;
  private dp0 = 0;
  private trailerM = new THREE.Matrix4();

  constructor(
    private ctx: GameContext,
    private rig: TrailerRig,
    private field: LogField,
  ) {
    this.sense = new TrailerSense(rig);
    this.load();
  }

  get loaded(): number {
    return this.logs.length;
  }

  private get fleet(): FleetSystem | null {
    return (this.ctx.fleet as unknown as FleetSystem | undefined) ?? null;
  }

  private load(): void {
    this.unload();
    for (const [x, y] of STACK) {
      // a little irregular: not every log is perfectly aligned
      const local = new THREE.Matrix4().compose(
        new THREE.Vector3(x, y, (Math.random() - 0.5) * 0.3),
        new THREE.Quaternion().setFromEuler(new THREE.Euler(Math.PI / 2, (Math.random() - 0.5) * 0.03, Math.random() * 6.28)),
        new THREE.Vector3(LOGS.logR * 2 * (0.92 + Math.random() * 0.12), LOGS.logLen * (0.96 + Math.random() * 0.04), LOGS.logR * 2 * (0.92 + Math.random() * 0.12)),
      );
      const log = this.field.add(this, local);
      if (log) this.logs.push(log);
    }
    const body = this.rig.fv.body;
    const fleet = this.fleet;
    if (body && fleet) {
      const s = this.rig.fv.scale;
      const top = STACK[STACK.length - 1][1] + LOGS.logR;
      const desc = RAPIER.ColliderDesc.cuboid(1.08 * s, ((top - LOGS.bedY) / 2) * s, (LOGS.logLen / 2) * s)
        .setTranslation(0, ((top + LOGS.bedY) / 2) * s, 0)
        .setDensity(0)
        .setFriction(0.6)
        .setCollisionGroups(groups(G.PARKED, G.ALL))
        .setActiveEvents(RAPIER.ActiveEvents.CONTACT_FORCE_EVENTS)
        .setContactForceEventThreshold(this.rig.fv.mass * 160);
      this.col = this.ctx.physics.world.createCollider(desc, body);
      this.ctx.physics.tag(this.col, { kind: 'parkedCar', material: 'wood', data: { fleet: this.rig.fv.id } });
      fleet.colliders.set(this.col.handle, this.rig.fv);
    }
    this.dp0 = this.rig.fv.dp;
    this.sense.reset();
    trailerMatrix(this.rig, this.trailerM);
  }

  private dropCollider(): void {
    const c = this.col;
    this.col = null;
    if (!c) return;
    this.fleet?.colliders.delete(c.handle);
    if (c.isValid()) this.ctx.physics.removeCollider(c);
  }

  private unload(): void {
    for (const l of this.logs) if (l.owner === this) this.field.remove(l);
    this.logs.length = 0;
    this.dropCollider();
  }

  /** Model matrix of a loaded log (the trailer's interpolated pose, refreshed in update(), × its stack slot). */
  matrixOf(log: Log, out: THREE.Matrix4): THREE.Matrix4 {
    return out.multiplyMatrices(this.trailerM, log.local);
  }

  /**
   * Every log comes off: `side` = sideways push (+ = the trailer's left), `carry` = momentum kept from a crash, `up` =
   * an upward fling (m/s; V05-c: a buckling trailer throws them out of the fold, scattered to both sides).
   */
  private spill(side: number, carry: THREE.Vector3 | null, cause: string, up = 0): number {
    const body = this.rig.fv.body;
    if (!body || !this.logs.length) return 0;
    this.dropCollider();
    const s = this.rig.fv.scale;
    const t = body.translation(_rt);
    const r = body.rotation(_rq);
    _qb.set(r.x, r.y, r.z, r.w);
    _m.compose(_p.set(t.x, t.y, t.z), _qb, _s.set(s, s, s));
    const n = this.logs.length;
    for (const l of this.logs) {
      _m2.multiplyMatrices(_m, l.local).decompose(_p, _q, _s);
      const vp = body.velocityAtPoint(_p);
      _v.set(vp.x, vp.y, vp.z);
      if (carry) _v.add(carry);
      // sideways: roll off over the stakes (the higher logs faster)
      _ax.set(1, 0, 0).applyQuaternion(_qb);
      _v.addScaledVector(_ax, side * (1.5 + Math.random() * 2.5 + Math.max(0, _p.y - t.y) * 0.6) + (up > 0 ? (Math.random() - 0.5) * up : 0));
      _v.y += 0.5 + Math.random() * 1.5 + up * (0.4 + Math.random() * 0.8);
      // spin about the log's own axis (they roll)
      _a.set(0, 1, 0).applyQuaternion(_q).multiplyScalar((Math.random() - 0.5) * 2 + side * 2);
      this.field.release(l, _p, _q, _v, _a, s);
    }
    this.logs.length = 0;
    this.ctx.events.emit('trucks.spill', { kind: 'logs', count: n });
    if (cause !== 'stakes') this.ctx.cameraRig.shake(0.25, 0.5);
    return n;
  }

  fn(): string {
    const n = this.spill(-1, null, 'stakes');
    return n ? `Stakes released: ${n} logs roll off` : 'No logs left (R reloads)';
  }

  fixedUpdate(): void {
    if (!this.rig.alive || !this.logs.length) return;
    this.sense.step();
    const sn = this.sense;
    const body = this.rig.fv.body;
    if (sn.tilt > 20 && body) {
      // tip toward the side the trailer leans
      const r = body.rotation(_rq);
      const leanLeft = 2 * (r.x * r.y + r.w * r.z) < 0; // the local +X (left) axis points down → they roll that way
      this.spill(leanLeft ? 1 : -1, null, 'tip');
    } else if (sn.jolt > 7 && sn.preSpeed > 12) this.spill(Math.random() < 0.5 ? -0.3 : 0.3, _carry.copy(sn.lost).multiplyScalar(0.92), 'crash');
    else if (this.rig.fv.dp - this.dp0 >= 40) this.spill(Math.random() < 0.5 ? -1 : 1, null, 'hit');
  }

  update(): void {
    // the LogField draws the logs right after: refresh the trailer pose they ride on
    trailerMatrix(this.rig, this.trailerM);
  }

  reload(): void {
    if (!this.rig.buckle?.buckled) this.load(); // V05-c: logs don't span a broken back (R brings a fresh trailer)
  }

  onDeath(): void {
    this.spill(Math.random() < 0.5 ? -1 : 1, null, 'blast');
  }

  /** V05-c: the trailer buckled under the stack: the stakes give and every log leaps out of the fold (keeping a crash's momentum). */
  splitAt(_zCut: number, carry?: THREE.Vector3 | null): boolean {
    return this.spill(0, carry ? _carry.copy(carry).multiplyScalar(0.92) : null, 'buckle', 4) > 0;
  }

  dispose(): void {
    this.unload();
  }
}
