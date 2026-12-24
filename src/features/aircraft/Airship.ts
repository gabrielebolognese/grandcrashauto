import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { BodyInterpolator, G, RAPIER, groups } from '../../core/Physics';
import type { GameContext, HudButtonHandle, TrailHandle } from '../../game/contracts';
import type { Handoff, Playable } from '../../game/registry';
import { blankHandoff } from '../../game/control/carPlayable';
import { libMaterial, sharedMaterial } from '../../core/materials';
import { warmMaterials } from '../../core/warm';
import { len2 } from '../../core/math';
import { hash32 } from '../../core/rng';
import { CONFIG } from '../../config';
import type { DamageHit, DestructibleHandle } from '../damage/types';
import '../damage/types';
import './types';
import { ACFG } from './config';
import { ChaseCam } from './Chase';
import { SHIP, cabinGeometry, cellGeometry, cellZ, discGeometry, envR, frameGeometry, gondolaGeometry, intactGeometry } from './AirshipModel';
import type { WeaponHost } from '../weapons/types';

/**
 * P07 · MARIGOLD AIRSHIP (mode 'airship', Become → Other). 120 m, sunflower yellow, neutral buoyancy: lift = the gas
 * cells still holding gas / 8 × weight, applied at each cell (lose the tail cells and the tail sags). Ballast (Space /
 * pad UP / phone ▲) +6 % lift, vent (Ctrl / pad DOWN / phone ▼) −6 %, released = altitude hold; four 6 kN engines
 * (Shift = full, Q / E = throttle −/+, phone ⏩ cycles stop / cruise / full); W/S elevator (max 15° pitch), A/D rudder.
 * One dynamic body + 8 ball colliders (one per cell) + the gondola box; a D01 'vehicle' with 8 parts, so every damage
 * source reaches a cell: holes (bullets) deflate it at 100 % damage, a HOT hit (explosion, fire, electric / lightning,
 * beams, cannon tracers, incendiaries) IGNITES it: the fire races to the next cell every 0.75 s both ways, each cell's
 * skin flares orange and peels away to the glowing skeleton, lift bleeds away over ~6 s and the Marigold sags tail- or
 * nose-first into whatever is below, crushing it (D01 impact along the falling frame). Explode (X) = set it alight.
 */

export interface AirshipCfg {
  mass: number;
  thrustN: number;
  topKmh: number;
  ballastFrac: number;
  maxPitchDeg: number;
  yawRateDeg: number;
  spreadS: number;
  peelS: number;
  burnGasS: number;
  leakS: number;
  cellHp: number;
  crushDp: number;
  ambient: boolean;
}

const CELLS = SHIP.cells;
const COM_Y = -4.5;
const _t: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };
const _r: RAPIER_T.Rotation = { x: 0, y: 0, z: 0, w: 1 };
const _lv: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };
const _av: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };
const _F = { x: 0, y: 0, z: 0 };
const _T = { x: 0, y: 0, z: 0 };
const _q = new THREE.Quaternion();
const _qi = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _p = new THREE.Vector3();
const _c = new THREE.Vector3();
const _fw = new THREE.Vector3();
const _rt = new THREE.Vector3();
const _up = new THREE.Vector3();
const UPV = new THREE.Vector3(0, 1, 0);
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _cq = new THREE.Quaternion();

/** Shared GPU resources (one set for every airship). */
interface Kit {
  cells: THREE.BufferGeometry[];
  intact: THREE.BufferGeometry;
  gondola: THREE.BufferGeometry;
  /** P07-b: the gondola's inside (cockpit view). */
  cabin: THREE.BufferGeometry;
  frame: THREE.BufferGeometry;
  frameRanges: [number, number][];
  discs: THREE.BufferGeometry;
  skin: THREE.Material;
  burn: THREE.MeshStandardMaterial;
  frameMat: THREE.MeshBasicMaterial;
  discMat: THREE.MeshBasicMaterial;
}
let KIT: Kit | null = null;

function kit(ctx: GameContext): Kit {
  if (KIT) return KIT;
  const g = gondolaGeometry();
  const f = frameGeometry();
  KIT = {
    cells: Array.from({ length: CELLS }, (_, i) => cellGeometry(i, 28, 5)),
    intact: intactGeometry(28, 5, g),
    gondola: g,
    cabin: cabinGeometry(),
    frame: f.geo,
    frameRanges: f.ranges,
    discs: discGeometry(),
    skin: libMaterial('vc.smooth', ctx),
    burn: sharedMaterial('aircraft.airshipBurn', () => new THREE.MeshStandardMaterial({ color: 0x5a2208, emissive: 0xff6a14, emissiveIntensity: 2.4, roughness: 0.9, metalness: 0 })),
    frameMat: sharedMaterial('aircraft.airshipFrame', () => new THREE.MeshBasicMaterial({ vertexColors: true, toneMapped: false })),
    discMat: sharedMaterial('aircraft.airshipDisc', () => new THREE.MeshBasicMaterial({ color: 0x1c1d20, transparent: true, opacity: 0.22, depthWrite: false, side: THREE.DoubleSide })),
  };
  return KIT;
}

export class Ship {
  readonly root = new THREE.Group();
  body: RAPIER_T.RigidBody | null = null;
  readonly colliders: number[] = [];
  readonly interp = new BodyInterpolator();
  readonly gas = new Float32Array(CELLS).fill(1);
  readonly hp = new Float32Array(CELLS);
  /** Seconds since the cell ignited (−1 = not burning), skin visible 1 → 0, frame glow, crushed flag. */
  readonly burnT = new Float32Array(CELLS).fill(-1);
  readonly skin = new Float32Array(CELLS).fill(1);
  readonly glow = new Float32Array(CELLS);
  readonly crushed = new Uint8Array(CELLS);
  readonly leaking = new Uint8Array(CELLS);
  readonly trails: (TrailHandle | null)[] = new Array(CELLS).fill(null);
  readonly cellMesh: THREE.Mesh[] = [];
  intactMesh: THREE.Mesh;
  gondolaMesh: THREE.Mesh;
  /** P07-b: the cabin interior, shown only while you look out of the gondola. */
  cabinMesh: THREE.Mesh;
  frameMesh: THREE.Mesh;
  discMesh: THREE.Mesh;
  frameColor: THREE.BufferAttribute | null = null;
  split = false;
  pilot: 'player' | 'none' = 'none';
  throttle = 0;
  /** Ambient traffic: the throttle it keeps while nobody flies it (0 = drifts to a stop). */
  cruise = 0;
  ballast = 0;
  heading = 0;
  agl = 100;
  ground = 0;
  speed = 0;
  crashed = false;
  dead = false;
  burning = false;
  burnStart = -1;
  input = { pitch: 0, yaw: 0, up: 0, down: 0, boost: false };
  dmg: DestructibleHandle | null = null;
  readonly vel = new THREE.Vector3();
  groundT = 0;
  frameDirty = false;
  frameT = 0;
  lastHit = '';
  readonly id: number;
  static nextId = 1;

  constructor(private sys: AirshipSystem, pos: THREE.Vector3, yaw: number, vel: THREE.Vector3) {
    const { ctx } = sys;
    const K = kit(ctx);
    this.id = Ship.nextId++;
    this.hp.fill(sys.cfg.cellHp);
    this.root.name = 'marigold-airship';
    this.root.userData.owner = 'aircraft';
    this.intactMesh = new THREE.Mesh(K.intact, K.skin);
    this.intactMesh.castShadow = true;
    this.root.add(this.intactMesh);
    for (let i = 0; i < CELLS; i++) {
      const m = new THREE.Mesh(K.cells[i], K.skin);
      m.visible = false;
      m.castShadow = true;
      this.cellMesh.push(m);
      this.root.add(m);
    }
    this.gondolaMesh = new THREE.Mesh(K.gondola, K.skin);
    this.gondolaMesh.visible = false;
    this.gondolaMesh.castShadow = true;
    this.root.add(this.gondolaMesh);
    this.cabinMesh = new THREE.Mesh(K.cabin, K.skin);
    this.cabinMesh.visible = false;
    this.root.add(this.cabinMesh);
    // the frame gets its own colour attribute (per airship glow)
    const fg = K.frame.clone();
    this.frameColor = fg.getAttribute('color') as THREE.BufferAttribute;
    this.frameMesh = new THREE.Mesh(fg, K.frameMat);
    this.frameMesh.visible = false;
    this.root.add(this.frameMesh);
    this.discMesh = new THREE.Mesh(K.discs, K.discMat);
    this.discMesh.renderOrder = 4;
    this.root.add(this.discMesh);
    ctx.engine.scene.add(this.root);
    this.heading = yaw;
    this.makeBody(pos, yaw, vel);
    this.registerDamage();
  }

  private makeBody(pos: THREE.Vector3, yaw: number, vel: THREE.Vector3): void {
    const { ctx } = this.sys;
    const C = this.sys.cfg;
    _q.setFromAxisAngle(UPV, yaw);
    const m = C.mass;
    // ellipsoid inertia (semi-axes 13 / 13 / 60 m)
    const a2 = 60 * 60, b2 = 13 * 13;
    const gScale = 9.81 / Math.abs(ctx.physics.world.gravity.y || 14);
    const body = ctx.physics.world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(pos.x, pos.y, pos.z)
        .setRotation(_q)
        .setLinvel(vel.x, vel.y, vel.z)
        .setCanSleep(false)
        .setGravityScale(gScale)
        .setLinearDamping(0)
        .setAngularDamping(0.05)
        .setAdditionalMassProperties(m, { x: 0, y: COM_Y, z: 0 }, { x: (m * (b2 + a2)) / 5, y: (m * (b2 + a2)) / 5, z: (m * (2 * b2)) / 5 }, { x: 0, y: 0, z: 0, w: 1 }),
    );
    const grp = groups(G.PLAYER, G.WORLD | G.PROP | G.PARKED | G.NPC | G.DEBRIS | G.PLANE);
    for (let i = 0; i < CELLS; i++) {
      const [z0, z1] = cellZ(i);
      const zc = (z0 + z1) / 2;
      const r = Math.max(2, envR(zc) * 0.92);
      const col = ctx.physics.world.createCollider(RAPIER.ColliderDesc.ball(r).setTranslation(0, 0, zc).setDensity(0).setFriction(0.6).setRestitution(0.05).setCollisionGroups(grp), body);
      ctx.physics.tag(col, { kind: 'misc', material: 'metal', id: this.id, data: { airship: this.id, cell: i } });
      this.colliders.push(col.handle);
    }
    const Gd = SHIP.gondola;
    const gcol = ctx.physics.world.createCollider(
      RAPIER.ColliderDesc.cuboid(Gd.hw, Gd.hh, (Gd.z1 - Gd.z0) / 2).setTranslation(0, Gd.y, (Gd.z0 + Gd.z1) / 2).setDensity(0).setFriction(0.8).setCollisionGroups(grp),
      body,
    );
    ctx.physics.tag(gcol, { kind: 'misc', material: 'metal', id: this.id, data: { airship: this.id, cell: -1 } });
    this.colliders.push(gcol.handle);
    this.body = body;
    this.interp.reset(body);
    this.root.position.copy(pos);
    this.root.quaternion.copy(_q);
  }

  private registerDamage(): void {
    const d = this.sys.ctx.damage;
    if (!d) return;
    const parts = [];
    for (let i = 0; i < CELLS; i++) {
      const [z0, z1] = cellZ(i);
      const r = Math.max(2, envR((z0 + z1) / 2));
      parts.push({ offset: new THREE.Vector3(0, 0, (z0 + z1) / 2), half: new THREE.Vector3(r, r, (z1 - z0) / 2), hp: Infinity, material: 'metal' as const });
    }
    this.dmg = d.register({
      kind: 'vehicle', material: 'metal', center: this.root.position, half: new THREE.Vector3(SHIP.radius, SHIP.radius + 4, SHIP.length / 2), yaw: this.heading,
      hp: Infinity, parts, colliders: this.colliders.slice(), owner: this, height: 32, resist: { bullet: 1, explosion: 1 },
      pushBody: this.body ?? undefined,
      onHit: (_h, hit) => this.onHit(hit),
    });
  }

  private onHit(hit: DamageHit): void {
    if (this.dead) return;
    const src = hit.input.source ?? '';
    if (hit.input.sourceRef === this || src === 'aircraft.airship') return;
    let i = hit.part >= 0 && hit.part < CELLS ? hit.part : this.cellNear(hit.point);
    if (i < 0) i = 3;
    const k = hit.input.kind;
    const amt = hit.amount;
    const hot = k === 'explosion' || k === 'fire' || k === 'electric' || k === 'beam' || /cannon|tracer|incend|laser|lightning|napalm|flare|nova|ki/.test(src);
    this.lastHit = `cell${i} −${Math.round(amt)} ${k}${src ? ` (${src})` : ''}`;
    this.hurt(i, amt, hot && amt > 1.5);
    if (k === 'explosion' && hit.falloff > 0.35) {
      // a blast tears the neighbours too
      if (i > 0) this.hurt(i - 1, amt * 0.4, false);
      if (i < CELLS - 1) this.hurt(i + 1, amt * 0.4, false);
    }
  }

  /** Damage a cell: at 0 HP it leaks out (deflates over leakS); hot = it ignites. */
  hurt(i: number, amount: number, hot: boolean): void {
    if (i < 0 || i >= CELLS || this.dead) return;
    this.hp[i] = Math.max(0, this.hp[i] - amount);
    if (this.hp[i] <= 0 && !this.leaking[i] && this.gas[i] > 0) {
      this.leaking[i] = 1;
      if (this.pilot === 'player') this.sys.ctx.events.emit('toast', { text: `⚠️ Gas cell ${i + 1} holed · deflating`, ms: 1600 });
    }
    if (hot) this.ignite(i);
  }

  /** Set gas cell i alight (no-op if it burns already or is gone). */
  ignite(i: number): void {
    if (i < 0 || i >= CELLS || this.burnT[i] >= 0 || this.skin[i] <= 0) return;
    const { ctx } = this.sys;
    this.burnT[i] = 0;
    this.burning = true;
    if (this.burnStart < 0) {
      this.burnStart = this.sys.clock;
      this.sys.stats.burns++;
      this.sys.onFirstFire(this);
    }
    this.splitVisual();
    this.cellMesh[i].material = kit(ctx).burn;
    // the whoomph: a fireball at the cell's top + a pooled fire trail riding it
    this.cellWorld(i, 0.55, _p);
    ctx.fx.explosionEx?.({ position: _p, velocity: this.vel, radius: 15, kind: 'secondary', nearSurface: null });
    if (!this.trails[i] && ctx.fx.attachTrail) {
      const [z0, z1] = cellZ(i);
      this.trails[i] = ctx.fx.attachTrail(this.root, new THREE.Vector3(0, envR((z0 + z1) / 2) * 0.6, (z0 + z1) / 2), { fire: 1, smoke: 1, size: 9, cap: 6 });
    }
    this.sys.cam.shake(0.25);
  }

  /** First burn / hole: the merged intact hull gives way to the 8 cell meshes + the gondola set. */
  private splitVisual(): void {
    if (this.split) return;
    this.split = true;
    this.intactMesh.visible = false;
    for (let i = 0; i < CELLS; i++) this.cellMesh[i].visible = this.skin[i] > 0;
    this.gondolaMesh.visible = true;
  }

  private cellNear(p: THREE.Vector3): number {
    _qi.copy(this.root.quaternion).invert();
    _v.copy(p).sub(this.root.position).applyQuaternion(_qi);
    return Math.max(0, Math.min(CELLS - 1, Math.floor((_v.z - SHIP.zTail) / SHIP.cellLen)));
  }

  /** World point of cell i at `up` × its radius above the axis. */
  cellWorld(i: number, up: number, out: THREE.Vector3): THREE.Vector3 {
    const [z0, z1] = cellZ(i);
    const zc = (z0 + z1) / 2;
    return out.set(0, envR(zc) * up, zc).applyQuaternion(this.root.quaternion).add(this.root.position);
  }

  get gasFrac(): number {
    let s = 0;
    for (let i = 0; i < CELLS; i++) s += this.gas[i];
    return s / CELLS;
  }

  fixedUpdate(dt: number): void {
    const body = this.body;
    if (!body || this.dead) return;
    const { ctx } = this.sys;
    const C = this.sys.cfg;
    if (!ctx.physics.world.bodies.contains(body.handle)) {
      this.body = null;
      return;
    }
    const t = body.translation(_t);
    const r = body.rotation(_r);
    const v = body.linvel(_lv);
    const w = body.angvel(_av);
    _q.set(r.x, r.y, r.z, r.w);
    _qi.copy(_q).invert();
    this.vel.set(v.x, v.y, v.z);
    this.speed = len2(v.x, v.z);
    _fw.set(0, 0, 1).applyQuaternion(_q);
    _rt.set(-1, 0, 0).applyQuaternion(_q);
    _up.set(0, 1, 0).applyQuaternion(_q);
    this.heading = Math.atan2(_fw.x, _fw.z);
    // gas: burning cells lose theirs fast, holed ones leak
    let alive = 0;
    for (let i = 0; i < CELLS; i++) {
      if (this.burnT[i] >= 0) this.gas[i] = Math.max(0, this.gas[i] - dt / C.burnGasS);
      else if (this.leaking[i]) this.gas[i] = Math.max(0, this.gas[i] - dt / C.leakS);
      alive += this.gas[i];
    }
    const frac = alive / CELLS;
    // controls (pilot) or a quiet hover
    const I = this.input;
    const piloted = this.pilot === 'player' && !this.crashed;
    if (piloted) {
      const want = I.up > 0 ? 1 : I.down > 0 ? -1 : 0;
      this.ballast += (want - this.ballast) * Math.min(1, dt * (want ? 1.2 : 0.6));
      if (I.boost) this.throttle = Math.min(1, this.throttle + dt * 0.8);
    } else {
      this.ballast *= Math.exp(-dt);
      this.throttle = this.cruise > 0 && !this.burning ? this.cruise : Math.max(0, this.throttle - dt * 0.2);
    }
    // altitude hold while nothing is asked (and nothing burns)
    const hold = !this.burning && Math.abs(this.ballast) < 0.15 ? Math.max(-0.03, Math.min(0.03, -v.y * 0.02)) : 0;
    const liftK = 1 + C.ballastFrac * this.ballast + hold;
    const g = 9.81;
    const W = C.mass * g;
    // buoyancy per cell, at the cell's centre on the axis (COM is COM_Y below: a pendulum that rights itself)
    _F.x = 0;
    _F.y = 0;
    _F.z = 0;
    _T.x = 0;
    _T.y = 0;
    _T.z = 0;
    _c.set(0, COM_Y, 0).applyQuaternion(_q); // COM offset (world)
    for (let i = 0; i < CELLS; i++) {
      const L = (this.gas[i] * W * liftK) / CELLS;
      if (L <= 0) continue;
      const [z0, z1] = cellZ(i);
      _p.set(0, 0, (z0 + z1) / 2).applyQuaternion(_q).sub(_c); // lever arm from the COM
      _F.y += L;
      _T.x += -_p.z * L;
      _T.z += _p.x * L;
    }
    // engines (at the gondola, along the axis)
    const thrust = this.throttle * C.thrustN * (this.crashed ? 0 : 1);
    _F.x += _fw.x * thrust;
    _F.y += _fw.y * thrust;
    _F.z += _fw.z * thrust;
    // drag in the body frame: slim along the axis, a wall broadside and vertically
    _v.set(v.x, v.y, v.z).applyQuaternion(_qi);
    const vTop = C.topKmh / 3.6;
    const kf = C.thrustN / (vTop * vTop);
    const dx = -900 * _v.x * Math.abs(_v.x) - 3000 * _v.x;
    const dy = -400 * _v.y * Math.abs(_v.y) - 2500 * _v.y;
    const dz = -kf * _v.z * Math.abs(_v.z) - 800 * _v.z;
    _v.set(dx, dy, dz).applyQuaternion(_q);
    _F.x += _v.x;
    _F.y += _v.y;
    _F.z += _v.z;
    // attitude: pitch to the elevator command (≤ 15°), yaw rate to the rudder, roll damped; authority fades as the
    // lift goes (a burning wreck sags as it will)
    _w.set(w.x, w.y, w.z).applyQuaternion(_qi);
    const m = C.mass;
    const Ixy = (m * (60 * 60 + 13 * 13)) / 5;
    const Iz = (m * 2 * 13 * 13) / 5;
    const auth = (piloted ? 1 : 0.6) * Math.min(1, frac * 1.25);
    const pitch = Math.asin(Math.max(-1, Math.min(1, _fw.y)));
    const maxP = (C.maxPitchDeg * Math.PI) / 180;
    const pCmd = piloted ? -I.pitch * maxP : 0;
    const qCmd = Math.max(-0.14, Math.min(0.14, 1.1 * (pCmd - pitch)));
    const tx = -Ixy * 1.6 * (qCmd + _w.x) * auth; // nose-up rate = −ω.x (local)
    const yCmd = piloted ? -I.yaw * ((C.yawRateDeg * Math.PI) / 180) * Math.min(1, 0.3 + this.speed / 14) : 0;
    const ty = Ixy * 1.0 * (yCmd - _w.y) * Math.max(0.3, auth);
    const tz = -Iz * 1.5 * _w.z;
    _v.set(tx, ty, tz).applyQuaternion(_q);
    _T.x += _v.x;
    _T.y += _v.y;
    _T.z += _v.z;
    body.resetForces(true);
    body.resetTorques(true);
    body.addForce(_F, true);
    body.addTorque(_T, true);
    // ground: crashed once it rests low with little gas; crush what is under the falling frame
    this.groundT -= dt;
    if (this.groundT <= 0) {
      this.groundT = 0.1;
      try {
        const gy = ctx.world.groundHeightAt(t.x, t.z);
        const wy = ctx.terrain?.waterAt?.(t.x, t.z) ?? null;
        this.ground = wy !== null && wy !== undefined && wy > gy ? wy : gy;
      } catch {
        /* keep the last */
      }
      this.agl = t.y - (SHIP.gondola.y * -1 + 2) - this.ground;
      if (this.burning) this.crush();
    }
    if (!this.crashed && frac < 0.25 && this.agl < 25 && Math.abs(v.y) < 3) {
      this.crashed = true;
      this.sys.onCrash(this);
    }
  }

  /** Falling frame: each cell low over the ground (or a roof) and coming down hits what is there, once. */
  private crush(): void {
    const { ctx } = this.sys;
    if (this.vel.y > -3) return;
    for (let i = 0; i < CELLS; i++) {
      if (this.crushed[i]) continue;
      this.cellWorld(i, -1, _p);
      let gy = this.ground;
      try {
        gy = Math.max(gy, ctx.world.groundHeightAt(_p.x, _p.z));
      } catch {
        /* ground */
      }
      if (_p.y - gy > 4) continue;
      this.crushed[i] = 1;
      const [z0, z1] = cellZ(i);
      const R = envR((z0 + z1) / 2) * 1.1 + 4;
      const vy = -this.vel.y;
      try {
        ctx.damage?.apply({ position: _p.clone(), radius: R, impulse: 6, damage: this.sys.cfg.crushDp * Math.min(2, vy / 10), kind: 'impact', source: 'aircraft.airship', sourceRef: this, falloff: 'linear' });
      } catch {
        /* D01 off */
      }
      ctx.fx.dust(_p, Math.min(3, 1.2 + vy / 12));
      ctx.fx.sparks(_p, UPV, 1.5);
      this.sys.cam.shake(0.3);
    }
  }

  postStep(): void {
    if (this.body && !this.dead) this.interp.capture(this.body);
  }

  update(dt: number, alpha: number): void {
    if (this.body && !this.dead) {
      this.interp.apply(this.root, alpha);
      this.dmg?.setPose(this.root.position, this.heading);
    }
    // burn spread, skin peel, frame glow
    const C = this.sys.cfg;
    if (this.burning) {
      for (let i = 0; i < CELLS; i++) {
        const b = this.burnT[i];
        if (b < 0) continue;
        const nb = b + dt;
        this.burnT[i] = nb;
        if (b < C.spreadS && nb >= C.spreadS) {
          this.ignite(i - 1);
          this.ignite(i + 1);
        }
        if (this.skin[i] > 0 && nb >= C.peelS) {
          // the skin is gone: the glowing skeleton shows
          this.skin[i] = 0;
          this.cellMesh[i].visible = false;
          this.glow[i] = 1;
          this.frameMesh.visible = true;
          this.frameDirty = true;
          const { ctx } = this.sys;
          this.cellWorld(i, 0, _p);
          ctx.fx.explosionEx?.({ position: _p, velocity: this.vel, radius: 10, kind: 'secondary', nearSurface: null });
          ctx.fx.debrisBurst?.({ position: _p, velocity: this.vel, count: 12, size: 1.2, kind: 'cushion' });
        }
        if (this.skin[i] <= 0) {
          const g0 = this.glow[i];
          this.glow[i] = Math.max(0.2, g0 - dt / 9);
          if (Math.abs(this.glow[i] - g0) > 0) this.frameDirty = true;
        }
        // the fire trail dies down once the gas is gone
        const tr = this.trails[i];
        if (tr) {
          const k = Math.max(0, Math.min(1, 1 - (nb - C.burnGasS) / 10));
          tr.setIntensity(k, 0.4 + 0.6 * k);
          if (k <= 0) {
            tr.stop();
            this.trails[i] = null;
          }
        }
      }
    }
    this.frameT -= dt;
    if (this.frameDirty && this.frameT <= 0) {
      this.frameT = 0.08;
      this.frameDirty = false;
      this.paintFrame();
    }
    // the props' blur discs fade with the throttle
    this.discMesh.visible = this.throttle > 0.05 && !this.crashed;
  }

  /** Frame colours: cold steel → white-hot orange → dull red embers, per cell. */
  private paintFrame(): void {
    const col = this.frameColor;
    if (!col) return;
    const R = kit(this.sys.ctx).frameRanges;
    const a = col.array as Float32Array;
    for (let i = 0; i < CELLS; i++) {
      const g = this.skin[i] > 0 ? 0 : this.glow[i];
      const r = 0.18 + 0.82 * Math.min(1, g * 1.3), gg = 0.17 + 0.5 * Math.max(0, g - 0.3), bb = 0.18 + 0.12 * Math.max(0, g - 0.8);
      const [s, n] = R[i];
      for (let k = s; k < s + n; k++) {
        a[k * 3] = r;
        a[k * 3 + 1] = gg;
        a[k * 3 + 2] = bb;
      }
    }
    col.needsUpdate = true;
  }

  dispose(): void {
    const { ctx } = this.sys;
    this.dead = true;
    for (let i = 0; i < CELLS; i++) {
      this.trails[i]?.stop();
      this.trails[i] = null;
    }
    this.dmg?.unregister();
    this.dmg = null;
    if (this.body) ctx.physics.removeBody(this.body);
    this.body = null;
    this.root.removeFromParent();
    this.frameMesh.geometry.dispose(); // the per-ship clone (everything else is the shared kit)
  }
}

export class AirshipSystem {
  readonly ships: Ship[] = [];
  player: Ship | null = null;
  readonly cam: ChaseCam;
  clock = 0;
  readonly stats = { spawned: 0, burns: 0, crashes: 0, burnAllS: -1, groundS: -1, bolts: 0 };
  private boltT = 6;
  private ambientT = 20;
  private btns: HudButtonHandle[] = [];
  private playableObj: Playable | null = null;
  private focusV = new THREE.Vector3();
  private slowT = 0;
  private warmed = false;
  /** P07-b gondola cockpit view (camera rig 'hood' = C once from the chase view): on, free-look offsets, idle. */
  private gView = false;
  private gYaw = 0;
  private gPitch = -0.08;
  private gIdle = 0;
  private gT = 0;
  private host: WeaponHost | null = null;

  constructor(readonly ctx: GameContext, readonly cfg: AirshipCfg) {
    this.cam = new ChaseCam(ctx);
    const inp = ctx.input;
    const M = ['airship'] as const;
    inp.registerAction('airship.thrUp', { label: 'Airship throttle +', keys: ['KeyE'], modes: M, kind: 'hold' });
    inp.registerAction('airship.thrDown', { label: 'Airship throttle −', keys: ['KeyQ'], modes: M, kind: 'hold' });
    const ui = ctx.ui;
    this.btns.push(
      ui.addButton({ id: 'airship.up', slot: 'r1', label: 'UP', icon: '▲', modes: M, touchOnly: true, onHold: (on) => (ctx.input.touch.up = on ? 1 : 0) }),
      ui.addButton({ id: 'airship.down', slot: 'r2', label: 'DOWN', icon: '▼', modes: M, touchOnly: true, onHold: (on) => (ctx.input.touch.down = on ? 1 : 0) }),
      ui.addButton({ id: 'airship.throttle', slot: 'r3', label: 'SPEED', icon: '⏩', modes: M, touchOnly: true, onPress: () => this.cycleThrottle() }),
    );
  }

  init(): void {
    this.registerHost();
    if (this.warmed) return;
    this.warmed = true;
    const K = kit(this.ctx);
    warmMaterials(this.ctx, [{ material: K.burn }, { material: K.frameMat, geometry: K.frame }, { material: K.discMat }]);
  }

  cycleThrottle(): void {
    const s = this.player;
    if (!s) return;
    s.throttle = s.throttle < 0.2 ? 0.65 : s.throttle < 0.9 ? 1 : 0;
    this.ctx.events.emit('toast', { text: `⏩ ${s.throttle === 0 ? 'engines idle' : s.throttle < 0.9 ? 'cruise' : 'full speed'}`, ms: 900 });
  }

  /** A new airship (LOCAL pose); ≤ 2 kept (the oldest one that is not yours goes). */
  spawn(pos: THREE.Vector3, yaw: number, vel = new THREE.Vector3()): Ship {
    while (this.ships.length >= 2) {
      const old = this.ships.find((s) => s !== this.player) ?? this.ships[0];
      this.remove(old);
    }
    const s = new Ship(this, pos, yaw, vel);
    this.ships.push(s);
    this.stats.spawned++;
    return s;
  }

  remove(s: Ship): void {
    const i = this.ships.indexOf(s);
    if (i >= 0) this.ships.splice(i, 1);
    if (this.player === s) this.player = null;
    s.dispose();
  }

  clear(): void {
    for (const s of this.ships.slice()) if (s !== this.player) this.remove(s);
  }

  /**
   * FR-0014: the sky-traffic Marigold on / off (CONFIG.features.aircraft.airship.ambient, so a `film.mjs --batch` reset puts
   * it back). Off removes the ones that drifted in; yours and the ones a scene spawned (cruise 0) stay. Returns how many went.
   */
  setAmbient(on: boolean): number {
    this.cfg.ambient = on;
    if (on) {
      this.ambientT = Math.min(this.ambientT, 1);
      return 0;
    }
    let n = 0;
    for (const s of this.ships.slice()) {
      if (s === this.player || s.cruise <= 0) continue;
      this.remove(s);
      n++;
    }
    return n;
  }

  onFirstFire(s: Ship): void {
    if (s === this.player || this.camNear(s, 900)) {
      this.ctx.game.holdTimeScale('aircraft.airship', 0.4);
      this.slowT = 1.6;
      this.ctx.events.emit('toast', { text: '🔥 The Marigold is burning!', ms: 2200 });
    }
  }

  onCrash(s: Ship): void {
    this.stats.crashes++;
    if (this.stats.groundS < 0 && s.burnStart >= 0) this.stats.groundS = Math.round((this.clock - s.burnStart) * 10) / 10;
    this.cam.shake(0.8);
    this.ctx.events.emit('vibrate', { pattern: [80, 50, 120] });
  }

  private camNear(s: Ship, r: number): boolean {
    return this.ctx.engine.camera.position.distanceTo(s.root.position) < r;
  }

  fixedUpdate(dt: number): void {
    this.clock += dt;
    const P = this.player;
    if (P && this.ctx.game.mode === 'airship') {
      const st = this.ctx.input.state;
      P.input.pitch = st.moveY || 0;
      P.input.yaw = st.moveX || 0;
      P.input.up = st.up || 0;
      P.input.down = st.down || 0;
      P.input.boost = !!st.boost;
      if (this.ctx.input.held('airship.thrUp')) P.throttle = Math.min(1, P.throttle + dt * 0.5);
      if (this.ctx.input.held('airship.thrDown')) P.throttle = Math.max(0, P.throttle - dt * 0.5);
    }
    for (const s of this.ships) s.fixedUpdate(dt);
  }

  postStep(): void {
    for (const s of this.ships) s.postStep();
  }

  /**
   * Lightning magnet: in a storm a 120 m gasbag under the clouds draws bolts (E03 `stormstrike`, ≈ 4× the odds of
   * anything else around): every 5–14 s while storm > 0.4, a bolt into its top and the cell under it ignites.
   */
  private magnet(dt: number): void {
    const storm = this.ctx.env.weather?.storm ?? 0;
    if (storm < 0.4 || !this.ships.length) return;
    this.boltT -= dt * storm;
    if (this.boltT > 0) return;
    this.boltT = 5 + Math.random() * 9;
    const s = this.ships[Math.floor(Math.random() * this.ships.length)];
    if (s.dead || s.crashed || s.agl < 30) return;
    const i = Math.floor(Math.random() * 8);
    if (s.skin[i] <= 0) return;
    s.cellWorld(i, 1.02, _c);
    const S = (this.ctx.features as unknown as { stormstrike?: { strike(o: { to: THREE.Vector3; source?: string; target?: string }): boolean } }).stormstrike;
    const ok = S ? S.strike({ to: _c.clone(), source: 'aircraft.airship' }) : false;
    if (ok || !S) s.ignite(i); // a strike is a hot hit (E03 may reach the cell through D01 as well)
    this.stats.bolts++;
  }

  /** P04 mix: one slow Marigold per 20 km cell (ABSOLUTE, seeded), spawned 2–3.5 km out so it drifts into view. */
  private ambient(dt: number): void {
    this.ambientT -= dt;
    if (this.ambientT > 0) return;
    this.ambientT = 6;
    const cam = this.ctx.engine.camera.position;
    for (const s of this.ships.slice()) if (s !== this.player && s.cruise > 0 && !s.burning && s.root.position.distanceTo(cam) > 12000) this.remove(s);
    if (!this.cfg.ambient || this.ctx.game.state !== 'driving' || this.ships.some((s) => s !== this.player && !s.dead)) return;
    const o = this.ctx.origin.offset;
    const ax = cam.x + o.x, az = cam.z + o.z;
    const C = 20000;
    const cx = Math.floor(ax / C), cz = Math.floor(az / C);
    for (let i = -1; i <= 1; i++) {
      for (let j = -1; j <= 1; j++) {
        const h = hash32(CONFIG.game.seed, cx + i, cz + j, 0xa125);
        if ((h & 255) > 200) continue; // ~ 4 cells in 5 have one
        const px = (cx + i) * C + ((h >>> 8) & 1023) / 1023 * C;
        const pz = (cz + j) * C + ((h >>> 18) & 1023) / 1023 * C;
        // it cruises a seeded line through its point: put it where that line is 2–3.5 km from you
        const yaw = ((h >>> 4) & 255) / 255 * Math.PI * 2;
        const dx = Math.sin(yaw), dz = Math.cos(yaw);
        const t = (ax - px) * dx + (az - pz) * dz; // along-track of you
        const qx = px + dx * (t - 2600), qz = pz + dz * (t - 2600);
        const d = len2(qx - ax, qz - az);
        if (d < 2000 || d > 3600) continue;
        _p.set(qx - o.x, 0, qz - o.z);
        _p.y = this.groundUnder(_p) + 350 + ((h >>> 12) & 255);
        const s = this.spawn(_p, yaw, _v.set(dx * 6, 0, dz * 6));
        s.cruise = 0.3;
        return;
      }
    }
  }

  update(dt: number, alpha: number): void {
    this.ambient(dt);
    this.magnet(dt);
    for (const s of this.ships) {
      s.update(dt, alpha);
      // acceptance log: every cell alight
      if (s.burnStart >= 0 && this.stats.burnAllS < 0) {
        let n = 0;
        for (let i = 0; i < CELLS; i++) if (s.burnT[i] >= 0) n++;
        if (n === CELLS) this.stats.burnAllS = Math.round((this.clock - s.burnStart) * 10) / 10;
      }
    }
    if (this.slowT > 0) {
      this.slowT -= this.ctx.engine.realDt;
      if (this.slowT <= 0) this.ctx.game.holdTimeScale('aircraft.airship', null);
    }
  }

  /** The camera (aircraftcam feature, postCamera). */
  camera(realDt: number): void {
    const s = this.player;
    const ctx = this.ctx;
    const on = !!s && ctx.game.mode === 'airship';
    const view = on && ctx.cameraRig.mode === 'hood';
    if (view !== this.gView) {
      this.gView = view;
      for (const o of this.ships) o.cabinMesh.visible = view && o === s;
      if (on) {
        ctx.events.emit('toast', { text: view ? '🎥 Gondola · drag / right stick to look round · FIRE = door gun (open doors both sides)' : '🎥 Chase', ms: view ? 2600 : 900 });
        if (!view) this.cam.snap();
        else {
          this.gYaw = 0;
          this.gPitch = -0.08;
        }
      }
    }
    if (!on || !s) return;
    if (!view) {
      this.cam.update(realDt, s.root, 150, 42, -2, 60, Math.max(0, s.agl));
      return;
    }
    // inside the gondola, behind the helm: the ship carries you (its pitch / roll), you look round freely
    if (!s.cabinMesh.visible) s.cabinMesh.visible = true; // (a reset = a new ship)
    const dt = Math.min(0.1, Math.max(0, realDt));
    this.gT += dt;
    const st = ctx.input.state;
    const lx = st.lookX || 0, ly = st.lookY || 0;
    if (Math.abs(lx) + Math.abs(ly) > 0.01) {
      this.gYaw -= lx * 0.004;
      this.gPitch = Math.max(-1.25, Math.min(0.7, this.gPitch + ly * 0.003));
      this.gIdle = 0;
    } else if ((this.gIdle += dt) > 4 && !ctx.input.held('weapon.fire')) {
      // eases back to the bow after 4 s (unless the gun is busy)
      const k = 1 - Math.exp(-dt * 0.8);
      this.gYaw -= Math.atan2(Math.sin(this.gYaw), Math.cos(this.gYaw)) * k;
      this.gPitch += (-0.08 - this.gPitch) * k;
    }
    const cam = ctx.engine.camera;
    const G = SHIP.gondola;
    s.root.updateMatrixWorld();
    // a gentle sway: the car hangs under the envelope
    cam.position.set(0.25 * Math.sin(this.gT * 0.37), G.y + 0.55 + 0.04 * Math.sin(this.gT * 0.9), G.z1 - 3.3).applyMatrix4(s.root.matrixWorld);
    _e.set(this.gPitch, Math.PI + this.gYaw, 0.012 * Math.sin(this.gT * 0.53));
    cam.quaternion.copy(s.root.quaternion).multiply(_cq.setFromEuler(_e));
    this.cam.lens(cam, 68, Math.max(0, s.agl), 0);
  }

  /** P07-b X01 host: the door gun (camera aim from the gondola, rounds out of the open doors), launchers + bombs under
   * the gondola. The 'heli' loadout (minigun, rockets, seekers, bombs…). */
  private registerHost(): void {
    const w = this.ctx.weapons;
    if (!w || this.host) return;
    const G = SHIP.gondola;
    const dz = 15.4;
    const m = (name: string, x: number, y: number, z: number) => ({ name, local: new THREE.Vector3(x, y, z), dir: new THREE.Vector3(0, 0, 1) });
    const host: WeaponHost = {
      id: 'player.airship', kind: 'heli', team: 'player', object: new THREE.Object3D(), aim: 'camera',
      mounts: [m('gunL', G.hw + 0.9, G.y + 0.1, dz), m('gunR', -G.hw - 0.9, G.y + 0.1, dz), m('podL', 3.2, G.y - 1.2, 20), m('podR', -3.2, G.y - 1.2, 20), m('belly', 0, G.y - G.hh - 0.8, 14)],
      velocity: (out) => out.copy(this.player?.vel ?? out.set(0, 0, 0)),
      excludeBody: null,
    };
    this.host = host;
    w.registerHostProvider('airship', () => {
      const s = this.player;
      if (!s || s.crashed || s.dead || this.ctx.game.mode !== 'airship') return null;
      host.object = s.root;
      host.excludeBody = s.body;
      return host;
    });
  }

  // ─────────────────────────────── playable ───────────────────────────────
  playable(): Playable {
    if (this.playableObj) return this.playableObj;
    const self = this;
    const pl: Playable = {
      id: 'aircraft.airship',
      mode: 'airship',
      enter: (h) => self.enter(h),
      exit: () => self.exit(),
      place: (h) => {
        const s = self.player;
        if (!s?.body) return;
        _p.copy(h.position);
        _p.y = Math.max(_p.y, self.groundUnder(_p) + 120);
        s.body.setTranslation(_p, true);
        s.body.setLinvel({ x: 0, y: 0, z: 0 }, true);
        s.interp.reset(s.body);
        self.cam.snap();
      },
      handoff: (out) => self.handoff(out),
      get focus() {
        const s = self.player;
        return s ? self.focusV.copy(s.root.position) : null;
      },
      explode: () => {
        const s = self.player;
        if (!s) return;
        // X: set it alight in the middle (again: the next cell that still has skin)
        const i = s.burning ? s.skin.findIndex((k, j) => k > 0 && s.burnT[j] < 0) : 3 + Math.floor(Math.random() * 2);
        if (i >= 0) s.ignite(i);
      },
      reset: () => {
        const s = self.player;
        if (!s) return;
        _p.copy(s.root.position);
        _p.y = Math.max(_p.y, self.groundUnder(_p) + 250);
        const yaw = s.heading;
        self.remove(s);
        self.player = self.spawn(_p, yaw);
        self.player.pilot = 'player';
        self.player.throttle = 0.4;
        self.cam.snap();
      },
      get crashed() {
        return !!self.player?.crashed;
      },
    };
    this.playableObj = pl;
    return pl;
  }

  groundUnder(p: THREE.Vector3): number {
    try {
      const g = this.ctx.world.groundHeightAt(p.x, p.z);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  }

  private enter(h: Handoff): void {
    _p.copy(h.position);
    const g = this.groundUnder(_p);
    _p.y = Math.max(_p.y, g + 120);
    const hs = len2(h.velocity.x, h.velocity.z);
    const yaw = hs > 2 ? Math.atan2(h.velocity.x, h.velocity.z) : h.yaw;
    // the nearest airship within 300 m that is not burning is boarded, else a new one
    let s: Ship | null = null;
    for (const o of this.ships) if (!o.burning && !o.crashed && o.root.position.distanceTo(_p) < 300) s = o;
    if (!s) s = this.spawn(_p, yaw, _v.set(Math.sin(yaw) * Math.min(20, hs), 0, Math.cos(yaw) * Math.min(20, hs)));
    s.pilot = 'player';
    s.cruise = 0;
    s.throttle = Math.max(s.throttle, hs > 5 ? 0.6 : 0.3);
    this.player = s;
    this.cam.snap();
    this.ctx.events.emit('toast', { text: '🎈 Marigold · W/S elevator · A/D rudder · Space ballast (up) · Ctrl vent (down) · Shift full speed, Q/E throttle · C = gondola view · FIRE = door gun · X = set it alight', ms: 4200 });
  }

  private exit(): Handoff {
    const out = this.handoff(blankHandoff());
    const s = this.player;
    if (s) {
      s.pilot = 'none';
      s.input.pitch = s.input.yaw = s.input.up = s.input.down = 0;
      s.input.boost = false;
    }
    this.player = null;
    const t = this.ctx.input.touch;
    t.up = t.down = 0;
    return out;
  }

  handoff(out: Handoff): Handoff {
    const s = this.player;
    if (!s) {
      out.position.copy(this.ctx.engine.camera.position);
      out.velocity.set(0, 0, 0);
      out.yaw = out.pitch = out.agl = 0;
      out.grounded = true;
      return out;
    }
    // under the gondola (what comes next is not inside the envelope)
    out.position.set(0, SHIP.gondola.y - 6, 20).applyQuaternion(s.root.quaternion).add(s.root.position);
    out.velocity.copy(s.vel);
    out.yaw = s.heading;
    out.pitch = 0;
    out.agl = Math.max(0, s.agl - 6);
    out.grounded = s.agl < 2;
    return out;
  }

  /** Report text for gca: where, gas, burning cells. */
  info(): string {
    const s = this.player ?? this.ships[this.ships.length - 1];
    if (!s) return 'no airship (airship [agl N] [over city|sea|…])';
    const burn = [...s.burnT].map((b, i) => (b >= 0 ? i : -1)).filter((i) => i >= 0);
    return `Marigold #${s.id}: ${Math.round(s.agl)} m up, ${Math.round(s.speed * 3.6)} km/h, throttle ${Math.round(s.throttle * 100)} %, gas ${Math.round(s.gasFrac * 100)} % (cells ${[...s.gas].map((g) => Math.round(g * 9)).join('')}), ${burn.length ? `BURNING cells ${burn.map((i) => `cell${i}`).join(' ')}` : 'not burning'}${s.crashed ? ', DOWN' : ''}${s.lastHit ? ` · last hit ${s.lastHit}` : ''}`;
  }

  dispose(): void {
    for (const s of this.ships.slice()) this.remove(s);
    for (const b of this.btns) b.remove();
    this.btns.length = 0;
    if (this.slowT > 0) this.ctx.game.holdTimeScale('aircraft.airship', null);
  }
}

