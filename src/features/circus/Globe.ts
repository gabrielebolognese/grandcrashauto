import * as THREE from 'three';
import { G, RAPIER, groups } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import type { CharacterHandle } from '../characters/types';
import { emitDustRing } from '../heavy/fxkit';
import { CIRCUS } from './config';
import { RollSweep } from './sweep';

const NB = 4; // 3 stunt riders + the player's bike
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _n = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _t = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _rider = new THREE.Matrix4().makeTranslation(0, 0.42, -0.18);
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3(1, 1, 1);
const _ref1 = new THREE.Vector3(0.31, 0.12, 0.94).normalize();
const _ref2 = new THREE.Vector3(0.9, 0.3, -0.3).normalize();
const _rt = { x: 0, y: 0, z: 0 };
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const _rv = { x: 0, y: 0, z: 0 };
const _ti = { x: 0, y: 0, z: 0 };
const _up = new THREE.Vector3(0, 1, 0);

export type GlobeState = 'stand' | 'loose' | 'stopped' | 'sunk' | 'gone';

/**
 * T8-N03 · THE GLOBE OF SPEED: a 9 m steel lattice ball (1 draw), 3 stunt bikes looping on its inner wall on
 * closed-form great circles that precess (an equator, a vertical loop, a tilted orbit; 1 instanced draw) with C01
 * riders. Its stand dies (D01 600 HP) → a 3 t dynamic ball that the bikes keep driving at ~70 km/h (torque toward a
 * heading that leans home to the city), the bikes still looping in the ball's frame, sparks off the tyres, crushing
 * cars and bowling people over (RollSweep). It stops (< 1 m/s for 3 s): the riders tumble out, bikes become debris.
 */
export class Globe {
  readonly group = new THREE.Group();
  readonly lattice: THREE.Mesh;
  readonly bikes: THREE.InstancedMesh;
  readonly R: number;
  state: GlobeState = 'stand';
  /** Bikes looping (the act, or loose). */
  looping = false;
  body: RAPIER.RigidBody | null = null;
  private sweep: RollSweep;
  private clock = 0;
  private slowT = 0;
  private sinkT = 0;
  private sparkAcc = 0;
  speed = 0;
  /** Loose heading (unit, LOCAL xz) and the city's LOCAL point it leans toward (null = none). */
  hx = 0;
  hz = 1;
  home: THREE.Vector3 | null = null;
  /** Player steering on the 4th bike (-1..1) and whether the player rides. */
  steer = 0;
  playerRides = false;
  riders: (CharacterHandle | null)[] = [null, null, null, null];
  private riderLaunched = false;
  readonly bikeLocal: THREE.Matrix4[] = [];
  onStop: ((g: Globe) => void) | null = null;
  distance = 0;

  constructor(
    private ctx: GameContext,
    latticeGeo: THREE.BufferGeometry,
    latticeMat: THREE.Material,
    bikeGeo: THREE.BufferGeometry,
    bikeMat: THREE.Material,
  ) {
    this.R = CIRCUS.globe.radius;
    this.lattice = new THREE.Mesh(latticeGeo, latticeMat);
    this.lattice.castShadow = true;
    this.lattice.name = 'circus.globe';
    this.bikes = new THREE.InstancedMesh(bikeGeo, bikeMat, NB);
    this.bikes.name = 'circus.bikes';
    this.bikes.castShadow = false; // ASK-T1: small, inside the lattice
    this.bikes.boundingSphere = new THREE.Sphere(new THREE.Vector3(), this.R + 2); // T1 hook (HEALTH-923-b): fixed sphere (bikes ride inside the globe), culled
    this.group.add(this.lattice, this.bikes);
    this.group.name = 'circus.globeRoot';
    this.group.userData.owner = 'circus';
    this.sweep = new RollSweep(this.R);
    for (let i = 0; i < NB; i++) this.bikeLocal.push(new THREE.Matrix4());
    this.writeBikes(0);
  }

  /** On its stand at a LOCAL centre (world), facing yaw. */
  placeOnStand(x: number, y: number, z: number, yaw: number): void {
    this.group.position.set(x, y, z);
    this.group.quaternion.setFromAxisAngle(_up, yaw);
  }

  // ─────────────────────────────── bike paths ───────────────────────────────
  private bikeMatrix(i: number, t: number, out: THREE.Matrix4): void {
    const R = this.R - 0.07;
    const w = CIRCUS.globe.bikeSpeed / R;
    if (!this.looping && i < 3) {
      // parked at the bottom, side by side
      _v.set((i - 1) * 1.1, -R + 0.25, -1.2 + Math.abs(i - 1) * 0.3);
      _v.normalize().multiplyScalar(R);
      this.frameAt(_v, _w.set(0, 0, 1), out);
      return;
    }
    let ph = w * t + i * 2.1;
    if (i === 0) _n.set(0, 1, 0); // the equator wall-of-death ride
    else if (i === 1) _n.set(Math.cos(t * 0.35), 0, Math.sin(t * 0.35)); // vertical loops, plane turning
    else if (i === 2) _n.set(Math.sin(t * 0.5) * 0.7, 1, Math.cos(t * 0.5) * 0.7).normalize(); // tilted orbit
    else {
      // the player: a tilted loop they lean (steer) around
      _n.set(Math.sin(this.steer * 0.9 + t * 0.2) * 0.8, 1, Math.cos(t * 0.2) * 0.4).normalize();
      ph = w * t * 1.08 + 4;
    }
    _a.crossVectors(_n, Math.abs(_n.dot(_ref1)) > 0.9 ? _ref2 : _ref1).normalize();
    _b.crossVectors(_n, _a);
    const c = Math.cos(ph), s = Math.sin(ph);
    _v.copy(_a).multiplyScalar(c).addScaledVector(_b, s).multiplyScalar(R); // contact point
    _w.copy(_a).multiplyScalar(-s).addScaledVector(_b, c); // forward
    this.frameAt(_v, _w, out);
  }

  /** Bike frame at contact p (globe-local), forward f: up = toward the centre. */
  private frameAt(p: THREE.Vector3, f: THREE.Vector3, out: THREE.Matrix4): void {
    const up = _t.copy(p).normalize().negate();
    _a.crossVectors(up, f).normalize(); // x
    _b.crossVectors(_a, up).normalize(); // z (forward, re-orthogonalised)
    out.makeBasis(_a, up, _b);
    out.setPosition(p);
  }

  private writeBikes(t: number): void {
    for (let i = 0; i < NB; i++) {
      const m = this.bikeLocal[i];
      if (i === 3 && !this.playerRides) m.makeScale(0, 0, 0);
      else if (this.riderLaunched && i < 3) m.makeScale(0, 0, 0);
      else this.bikeMatrix(i, t, m);
      this.bikes.setMatrixAt(i, m);
    }
    this.bikes.instanceMatrix.needsUpdate = true;
  }

  /** World (LOCAL) contact point of bike i → out. */
  bikeWorld(i: number, out: THREE.Vector3): THREE.Vector3 {
    return out.setFromMatrixPosition(this.bikeLocal[i]).applyMatrix4(this.group.matrixWorld);
  }

  // ─────────────────────────────── loose ───────────────────────────────
  /** Tear it off the stand: push (LOCAL velocity), heading leaning toward `home` (LOCAL, null = keep straight). */
  loose(vx: number, vz: number, home: THREE.Vector3 | null): boolean {
    if (this.state !== 'stand') return false;
    const ctx = this.ctx;
    const C = CIRCUS.globe;
    const p = this.group.position;
    const q = this.group.quaternion;
    try {
      const body = ctx.physics.world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic().setTranslation(p.x, p.y + 0.3, p.z).setRotation({ x: q.x, y: q.y, z: q.z, w: q.w }).setCcdEnabled(true).setLinearDamping(0.02).setAngularDamping(0.05),
      );
      const vol = (4 / 3) * Math.PI * this.R ** 3;
      const col = ctx.physics.world.createCollider(
        RAPIER.ColliderDesc.ball(this.R).setDensity(C.mass / vol).setFriction(C.friction).setRestitution(C.restitution).setCollisionGroups(groups(G.DEBRIS, G.ALL)),
        body,
      );
      ctx.physics.tag(col, { kind: 'misc', material: 'metal', data: { circus: 'globe' } });
      body.setLinvel({ x: vx, y: 2, z: vz }, true);
      ctx.physicsBudget.track(body, {
        owner: 'circus', priority: Infinity,
        onRemove: () => {
          this.body = null;
          if (this.state === 'loose') this.state = 'gone';
        },
      });
      this.body = body;
    } catch {
      return false;
    }
    const l = Math.sqrt(vx * vx + vz * vz);
    if (l > 0.1) {
      this.hx = vx / l;
      this.hz = vz / l;
    } else {
      _v.set(0, 0, 1).applyQuaternion(q);
      this.hx = _v.x;
      this.hz = _v.z;
    }
    this.home = home;
    this.state = 'loose';
    this.looping = true;
    this.slowT = 0;
    this.distance = 0;
    return true;
  }

  fixedUpdate(dt: number): void {
    const b = this.body;
    if (!b || this.state !== 'loose') return;
    const C = CIRCUS.globe;
    const lv = b.linvel(_rv);
    this.speed = Math.sqrt(lv.x * lv.x + lv.y * lv.y + lv.z * lv.z);
    const t = b.translation(_rt);
    this.distance += Math.sqrt(lv.x * lv.x + lv.z * lv.z) * dt;
    // steer the heading: the player leans, else it bends home toward the city
    let turn = this.steer * 0.9;
    if (!this.playerRides && this.home) {
      const dx = this.home.x - t.x, dz = this.home.z - t.z;
      const want = Math.atan2(dx, dz), have = Math.atan2(this.hx, this.hz);
      let d = want - have;
      while (d > Math.PI) d -= Math.PI * 2;
      while (d < -Math.PI) d += Math.PI * 2;
      turn = Math.max(-C.homeTurn, Math.min(C.homeTurn, d));
    }
    if (turn) {
      const a = Math.atan2(this.hx, this.hz) + turn * dt;
      this.hx = Math.sin(a);
      this.hz = Math.cos(a);
    }
    // the looping bikes drive it (a hamster wheel): spin toward rolling along the heading at driveSpeed
    if (this.riders.length && !this.riderLaunched) {
      const av = b.angvel(_rv);
      const wt = C.driveSpeed / this.R;
      const I = 0.4 * C.mass * this.R * this.R;
      const k = C.driveK * dt;
      _ti.x = (-this.hz * wt - av.x) * I * k;
      _ti.y = -av.y * I * k * 0.5;
      _ti.z = (this.hx * wt - av.z) * I * k;
      b.applyTorqueImpulse(_ti, true);
    }
    const v2 = b.linvel(_rv);
    _v.set(t.x, t.y, t.z);
    this.sweep.step(this.ctx, dt, b, _v, v2.x, v2.y, v2.z, C.hitRadius, C.hitEvery, C.hitHp, 'circus.globe', this);
    // water: it sinks
    try {
      if (this.ctx.world.isDeepWater(t.x, t.z)) {
        let gy = 0;
        gy = this.ctx.world.groundHeightAt(t.x, t.z);
        void gy;
        this.state = 'sunk';
        this.sinkT = 0;
        this.ctx.fx.splash?.({ position: _v, velocity: _w.set(v2.x, v2.y, v2.z), size: 8 });
        return;
      }
    } catch {
      /* world */
    }
    if (this.speed < C.stopSpeed && this.distance > 6) {
      if ((this.slowT += dt) > C.stopS) this.stop();
    } else this.slowT = 0;
  }

  /** It stops: riders tumble out, bikes clatter out as debris. */
  private stop(): void {
    this.state = 'stopped';
    this.looping = false;
    this.ejectRiders(3);
    this.onStop?.(this);
  }

  ejectRiders(speed: number): void {
    if (this.riderLaunched) return;
    this.riderLaunched = true;
    const ctx = this.ctx;
    this.group.updateMatrixWorld();
    for (let i = 0; i < 3; i++) {
      this.bikeWorld(i, _v);
      const h = this.riders[i];
      const R = ctx.ragdolls;
      if (h && R) {
        _m.multiplyMatrices(this.group.matrixWorld, this.bikeLocal[i]).multiply(_rider);
        const id = R.launch({
          look: h.appearance, from: { matrix: _m, clip: 'sitPilot' },
          velocity: { x: (Math.random() - 0.5) * speed * 2, y: speed, z: (Math.random() - 0.5) * speed * 2 },
          spin: { x: Math.random() * 3, y: 0, z: Math.random() * 3 }, owner: { kind: 'none' }, source: 'other',
        });
        if (id >= 0) h.visible = false;
      }
      try {
        ctx.damage?.debris.spawn({
          position: _w.copy(_v).addScaledVector(_t.copy(_v).sub(this.group.position).normalize(), -0.6),
          half: _b.set(0.18, 0.45, 0.65), look: 'paint', color: 0xd9433b,
          velocity: _a.set((Math.random() - 0.5) * 4, 3 + Math.random() * 3, (Math.random() - 0.5) * 4), mass: 140, life: 40,
        });
      } catch {
        /* debris */
      }
    }
    emitDustRing(ctx, _v.copy(this.group.position).setY(this.group.position.y - this.R + 0.5), this.R, 10, 4, 0.75, 2.6);
  }

  /** Per frame (dt game). Returns true while the bikes loop (sound). */
  update(dt: number, near: boolean): void {
    this.clock += dt;
    const b = this.body;
    if (b && (this.state === 'loose' || this.state === 'stopped' || this.state === 'sunk')) {
      const t = b.translation(_rt);
      const r = b.rotation(_rq);
      this.group.position.set(t.x, t.y, t.z);
      this.group.quaternion.set(r.x, r.y, r.z, r.w);
    }
    if (this.state === 'sunk') {
      this.sinkT += dt;
      if (b) b.setLinvel({ x: 0, y: -1.2, z: 0 }, true);
      if (Math.random() < dt * 6) this.ctx.fx.bubbles?.(this.group.position, 3);
      if (this.sinkT > 8) this.remove();
    }
    if (!near && this.state === 'stand') return;
    this.writeBikes(this.clock);
    this.group.updateMatrixWorld();
    // riders follow their bikes
    for (let i = 0; i < 3; i++) {
      const h = this.riders[i];
      if (!h || this.riderLaunched) continue;
      _m.multiplyMatrices(this.group.matrixWorld, this.bikeLocal[i]).multiply(_rider);
      // the pool wants no scale: strip it (the group has none)
      _m.decompose(_v, _q, _s);
      _m2.compose(_v, _q, _s.set(1, 1, 1));
      h.setMatrix(_m2);
      if (h.clip !== 'sitPilot') h.play('sitPilot', 0.2);
    }
    // sparks off the tyres
    if (this.looping && near && !this.riderLaunched) {
      this.sparkAcc += dt * CIRCUS.globe.sparksPerS * (this.ctx.quality.isMobile ? 0.5 : 1);
      while (this.sparkAcc >= 1) {
        this.sparkAcc -= 1;
        const i = Math.floor(Math.random() * 3);
        this.bikeWorld(i, _v);
        _n.copy(this.group.position).sub(_v).normalize();
        try {
          this.ctx.fx.sparks(_v, _n, 0.35 + (this.state === 'loose' ? Math.min(1, this.speed / 15) : 0));
        } catch {
          /* fx */
        }
      }
    }
  }

  /** Contact point under a rolling globe (LOCAL) for sparks / dust. */
  remove(): void {
    const b = this.body;
    this.body = null;
    if (b) {
      try {
        this.ctx.physicsBudget.untrack(b);
      } catch {
        /* budget */
      }
      if (this.ctx.physics.world.getRigidBody(b.handle)) this.ctx.physics.removeBody(b);
    }
    this.state = 'gone';
    this.group.removeFromParent();
  }

  dispose(): void {
    this.remove();
    this.bikes.dispose();
  }
}
