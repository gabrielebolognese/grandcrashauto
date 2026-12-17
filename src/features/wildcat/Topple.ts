import * as THREE from 'three';
import { G, RAPIER, groups } from '../../core/Physics';
import type { CameraOverride, CameraOverridePose, GameContext } from '../../game/contracts';
import { WC } from './config';
import { LEG_XZ, type Rig } from './Rig';
import type { Site, WildcatSystem } from './System';

/**
 * T7-N08 · the topple. Two legs gone → the platform (everything above the buckle line `hinge`) turns about the line
 * through the surviving legs as ONE kinematic group: θ'' = (g/h)·sin θ (h = 70 m, ≈ 9 s to the sea); the deck colliders
 * ride a kinematic body so crates (D01 debris) and anything parked slide off. The derrick tears loose at 12° and falls
 * first. At 55° the decks hit the sea: slow-mo, an 80 m wall of spray, a shock ring, a wave through the field
 * (`ships.applyWave`), and the three modules become separate burning wrecks that sink in 60–120 s.
 * A diagonal pair = a slower corner collapse. `a < 0` = derrick only (its own destructible died).
 */

const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const UP = new THREE.Vector3(0, 1, 0);

interface Piece {
  g: THREE.Group;
  vx: number;
  vz: number;
  vy: number;
  w: number;
  axis: THREE.Vector3;
  t: number;
  life: number;
  trail: { stop(): void } | null;
}

export class Topple {
  done = false;
  falling = false;
  theta = 0;
  omega = 0;
  private slow = 1;
  private readonly axis = new THREE.Vector3();
  private readonly dir = new THREE.Vector3();
  private readonly hinge = new THREE.Vector3();
  private body: InstanceType<typeof RAPIER.RigidBody> | null = null;
  private derrickG: THREE.Group | null = null;
  private dPhi = 0;
  private dW = 0;
  private dVy = 0;
  private dSplash = false;
  private dT = 0;
  private impacted = false;
  private pieces: Piece[] = [];
  private cam: ToppleCam | null = null;
  private groaned = 0;

  constructor(private ctx: GameContext, private sys: WildcatSystem, private s: Site, private a: number, private b: number) {}

  private get rig(): Rig {
    return this.s.rig;
  }

  start(): void {
    const rig = this.rig;
    const D = rig.dims;
    const f = this.s.f;
    const a = this.a, b = this.b;
    const adjacent = Math.abs(a - b) === 1 || Math.abs(a - b) === 3;
    let hx = 0, hz = 0, n = 0;
    for (let k = 0; k < 4; k++) {
      if (!(f.legs & (1 << k))) continue;
      hx += (LEG_XZ[k][0] * D.span) / 2;
      hz += (LEG_XZ[k][1] * D.span) / 2;
      n++;
    }
    if (adjacent && n > 0) {
      hx /= n;
      hz /= n;
      const mx = ((LEG_XZ[a][0] + LEG_XZ[b][0]) * D.span) / 4;
      const mz = ((LEG_XZ[a][1] + LEG_XZ[b][1]) * D.span) / 4;
      this.dir.set(mx - hx, 0, mz - hz).normalize();
      this.slow = 1;
    } else {
      hx = hz = 0;
      this.dir.set(LEG_XZ[a][0], 0, LEG_XZ[a][1]).normalize();
      this.slow = 0.6;
    }
    this.hinge.set(hx, -D.hinge, hz);
    this.axis.crossVectors(UP, this.dir).normalize();
    rig.pivot.position.copy(this.hinge);
    rig.body.position.copy(this.hinge).negate();
    rig.root.updateMatrixWorld(true);
    this.theta = 0.03;
    this.omega = 0.025;
    this.falling = true;
    // the deck rides a kinematic body: what stands on it slides off
    rig.removeMainColliders();
    this.makeBody();
    this.spawnCrates();
    const ctx = this.ctx;
    const p = rig.toLocal(0, D.deckY, 0, new THREE.Vector3());
    ctx.events.emit('wildcat.topple', { field: f.id, position: p, phase: 'start' });
    this.sys.sound.shot('groan', p.distanceTo(ctx.engine.camera.position), 1.6);
    this.sys.toast(`⚠ ${f.name}: the platform is going over`, 3000);
    const rigCam = ctx.cameraRig;
    if (rigCam.setOverride && (!rigCam.override || rigCam.override.owner === 'wildcat.topple')) {
      this.cam = new ToppleCam(this);
      rigCam.setOverride(this.cam);
    }
  }

  private makeBody(): void {
    const ctx = this.ctx;
    const rig = this.rig;
    rig.pivot.getWorldPosition(_v);
    rig.pivot.getWorldQuaternion(_q);
    const bd = RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(_v.x, _v.y, _v.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w });
    const body = ctx.physics.world.createRigidBody(bd);
    const grp = groups(G.WORLD);
    for (const B of rig.mainBoxes) {
      const d = RAPIER.ColliderDesc.cuboid(B.hx, B.hy, B.hz).setTranslation(B.cx - this.hinge.x, B.cy - this.hinge.y, B.cz - this.hinge.z).setCollisionGroups(grp).setFriction(0.5);
      const c = ctx.physics.world.createCollider(d, body);
      ctx.physics.tag(c, { kind: 'building', material: 'metal', data: { wildcat: this.s.f.id } });
    }
    this.body = body;
  }

  private spawnCrates(): void {
    const D = this.ctx.damage;
    if (!D) return;
    const rig = this.rig;
    const L = rig.dims.deckY + 18;
    const cols = [0xe9b42a, 0x3d5a9e, 0xc8322b, 0x4f6b52, 0xf08a24];
    for (let k = 0; k < 7; k++) {
      const x = -30 + k * 10 + (k % 2) * 3;
      const z = (k % 3) * 8 - 8;
      rig.bodyToLocal(x, L + 1.6, z, _v);
      D.debris.spawn({ position: _v.clone(), half: new THREE.Vector3(1.3, 1.3, 3), shape: 'box', look: 'metal', color: cols[k % cols.length], mass: 2500, life: 90, collide: 'full', settle: 'fade' });
    }
  }

  /** derrick tears loose (12°, or its own destructible died) */
  dropDerrick(): void {
    const rig = this.rig;
    const d = rig.derrick;
    if (!d || this.derrickG) return;
    const g = new THREE.Group();
    g.name = 'wildcat:derrickFall';
    rig.root.add(g);
    d.getWorldPosition(_v);
    rig.root.worldToLocal(_v);
    g.position.copy(_v);
    g.updateMatrixWorld(true);
    g.attach(d);
    this.derrickG = g;
    this.dPhi = 0;
    this.dW = this.falling ? this.omega * 1.4 : 0.05;
    if (!this.falling) {
      // on its own: it falls outward, away from the platform centre
      this.dir.set(-1, 0, 0.3).normalize();
      this.axis.crossVectors(UP, this.dir).normalize();
    }
    const ctx = this.ctx;
    ctx.fx.explosionEx?.({ position: _w.copy(_v).applyMatrix4(rig.root.matrixWorld).clone(), radius: 10, kind: 'secondary' });
    this.sys.sound.shot('groan', _w.distanceTo(ctx.engine.camera.position), 1.2);
  }

  update(dt: number): void {
    const rig = this.rig;
    if (this.falling && !this.impacted) {
      const g = 9.81;
      const alpha = (g / WC.toppleH) * Math.sin(this.theta) * this.slow;
      this.omega += alpha * dt;
      this.theta += this.omega * dt;
      rig.pivot.quaternion.setFromAxisAngle(this.axis, this.theta);
      rig.root.updateMatrixWorld(true);
      if (this.body) {
        rig.pivot.getWorldPosition(_v);
        rig.pivot.getWorldQuaternion(_q);
        this.body.setNextKinematicTranslation(_v);
        this.body.setNextKinematicRotation(_q);
      }
      if (this.groaned < 2 && this.theta > 0.12 + this.groaned * 0.3) {
        this.groaned++;
        this.sys.sound.shot('groan', rig.root.position.distanceTo(this.ctx.engine.camera.position), 1.3);
      }
      if (!this.derrickG && this.theta > (WC.derrickDetachDeg * Math.PI) / 180) this.dropDerrick();
      if (this.theta > (WC.splitDeg * Math.PI) / 180) this.impact();
    }
    this.stepDerrick(dt);
    this.stepPieces(dt);
    if (!this.falling && this.derrickG && this.dT > 70) this.done = true;
  }

  private stepDerrick(dt: number): void {
    const g = this.derrickG;
    if (!g) return;
    this.dT += dt;
    // a 60 m tower about its foot: φ'' = (3g / 2h) sin φ
    if (this.dPhi < 1.45) {
      this.dW += ((3 * 9.81) / (2 * WC.derrickH)) * Math.sin(Math.max(0.05, this.dPhi + this.theta)) * dt;
      this.dPhi += this.dW * dt;
      _q.setFromAxisAngle(this.axis, this.dPhi);
      g.quaternion.copy(_q);
    } else {
      this.dVy -= 9.81 * dt;
      g.position.y += this.dVy * dt;
    }
    if (!this.dSplash) {
      g.updateMatrixWorld(true);
      _v.set(0, WC.derrickH, 0);
      if (this.rig.derrick) _v.applyMatrix4(this.rig.derrick.matrixWorld);
      if (_v.y < 6) {
        this.dSplash = true;
        this.ctx.fx.splash?.({ position: _v.clone().setY(0), velocity: _w.set(0, -25, 0).clone(), size: 30 });
        this.sys.sound.shot('splash', _v.distanceTo(this.ctx.engine.camera.position), 1);
        this.dVy = -1;
      }
    }
    if (this.dSplash) g.position.y -= dt * 1.2;
    if (g.position.y < -this.rig.dims.depth) g.visible = false;
  }

  private impact(): void {
    this.impacted = true;
    this.falling = false;
    const ctx = this.ctx;
    const rig = this.rig;
    const f = this.s.f;
    // where the decks hit: the far edge of the falling side
    rig.bodyToLocal(this.dir.x * 30, rig.dims.deckY + 8, this.dir.z * 30, _v);
    const at = _v.clone().setY(0);
    ctx.events.emit('wildcat.topple', { field: f.id, position: at, phase: 'impact' });
    if (this.body) {
      ctx.physics.world.removeRigidBody(this.body);
      this.body = null;
    }
    const camD = at.distanceTo(ctx.engine.camera.position);
    if (camD < 3000) ctx.game.slowMo(WC.toppleSlowMo, WC.toppleSlowS);
    ctx.cameraRig.shake(0.8, 2);
    for (let k = 0; k < 6; k++) {
      const u = (k / 5 - 0.5) * 80;
      rig.bodyToLocal(this.dir.x * 20 + this.axis.x * u, rig.dims.deckY, this.dir.z * 20 + this.axis.z * u, _w);
      ctx.fx.splash?.({ position: _w.clone().setY(0), velocity: new THREE.Vector3(0, -38, 0), size: 70 });
    }
    ctx.fx.steam?.(at, 40);
    (ctx.features as unknown as { shockwave?: { spawn(o: { position: THREE.Vector3; tier?: 'small' | 'medium' | 'huge' | 'nuke'; reach?: number; source?: string; damage?: boolean }): number } }).shockwave?.spawn({ position: at, tier: 'huge', reach: 260, source: 'wildcat.topple', damage: false });
    this.sys.sound.shot('splash', camD, 1.8);
    // the wave through the field (boats roll, small ones capsize)
    const S = ctx.ships;
    if (S?.applyWave) {
      const wx = this.dir.x * Math.cos(f.yaw) + this.dir.z * Math.sin(f.yaw);
      const wz = -this.dir.x * Math.sin(f.yaw) + this.dir.z * Math.cos(f.yaw);
      S.applyWave({ x: wx, z: wz }, WC.waveH, 16, { x: at.x, z: at.z });
      S.applyWave({ x: -wz, z: wx }, WC.waveH * 0.6, 16, { x: at.x, z: at.z });
      S.applyWave({ x: wz, z: -wx }, WC.waveH * 0.6, 16, { x: at.x, z: at.z });
    }
    ctx.damage?.apply({ position: at, radius: 150, impulse: 8, kind: 'flood', source: 'wildcat.topple', sourceRef: f });
    // three burning wrecks
    const fx = ctx.fx;
    for (let i = 0; i < 3; i++) {
      const m = rig.modules[i];
      if (!m) continue;
      const g = new THREE.Group();
      g.name = `wildcat:wreck${i}`;
      rig.root.add(g);
      m.getWorldPosition(_w);
      // the module's centre (its mesh origin is the rig frame origin: use the box centre instead)
      rig.bodyToLocal([-29, 0, 29][i], rig.dims.deckY + 9, 0, _w);
      rig.root.worldToLocal(_w);
      g.position.copy(_w);
      g.updateMatrixWorld(true);
      g.attach(m);
      if (i === 1) {
        if (rig.upperMain) g.attach(rig.upperMain);
        if (rig.crane) g.attach(rig.crane);
      }
      const ax = new THREE.Vector3().copy(this.axis).applyAxisAngle(UP, (i - 1) * 0.4);
      const sp = (i - 1) * 3;
      const piece: Piece = {
        g, vx: this.dir.x * 3 + this.axis.x * sp, vz: this.dir.z * 3 + this.axis.z * sp, vy: 0, w: this.omega * (0.4 + 0.2 * i), axis: ax, t: 0, life: 60 + Math.random() * 60,
        trail: fx.attachTrail ? fx.attachTrail(g, new THREE.Vector3(0, 6, 0), { fire: 1, smoke: 1, size: 12 }) : null,
      };
      this.pieces.push(piece);
    }
    if (rig.lights) rig.lights.visible = false;
    rig.flareAlive = false;
    if (!this.derrickG) this.dropDerrick();
    // the burning sea gets fuel from the wreck
    if (f.seaR < 120) {
      f.seaR = 120;
      f.seaAx = f.ax;
      f.seaAz = f.az;
      f.seaBurn = 1;
    }
  }

  private stepPieces(dt: number): void {
    let left = 0;
    for (const p of this.pieces) {
      if (!p.g.visible) continue;
      p.t += dt;
      left++;
      p.w *= Math.max(0, 1 - dt * 0.5);
      _q2.setFromAxisAngle(p.axis, p.w * dt);
      p.g.quaternion.premultiply(_q2);
      const drag = Math.max(0, 1 - dt * 0.25);
      p.vx *= drag;
      p.vz *= drag;
      // buoyant for a while, then flooding: sinking faster
      const sink = p.t < 12 ? 0.05 : 0.25 + (p.t / p.life) * 1.4;
      p.vy += (-sink - p.vy) * Math.min(1, dt);
      p.g.position.x += p.vx * dt;
      p.g.position.z += p.vz * dt;
      p.g.position.y += p.vy * dt;
      if (p.t > p.life || p.g.position.y < -60) {
        p.trail?.stop();
        p.trail = null;
        p.g.visible = false;
        this.ctx.fx.bubbles?.(p.g.getWorldPosition(_v).setY(0), 20);
      }
    }
    if (this.impacted && left === 0 && this.pieces.length) {
      this.done = true;
      this.pieces.length = 0;
    }
  }

  /** for the camera: the platform centre (LOCAL) */
  centre(out: THREE.Vector3): THREE.Vector3 {
    return this.rig.bodyToLocal(0, this.rig.dims.deckY, 0, out);
  }

  /** the fall direction / hinge axis in LOCAL world */
  worldDir(out: THREE.Vector3, axis: boolean): THREE.Vector3 {
    const y = this.s.f.yaw;
    const v = axis ? this.axis : this.dir;
    return out.set(v.x * Math.cos(y) + v.z * Math.sin(y), 0, -v.x * Math.sin(y) + v.z * Math.cos(y));
  }

  get impactedAt(): boolean {
    return this.impacted;
  }

  dispose(): void {
    if (this.body) this.ctx.physics.world.removeRigidBody(this.body);
    this.body = null;
    for (const p of this.pieces) p.trail?.stop();
    this.pieces.length = 0;
    if (this.cam && this.ctx.cameraRig.override === this.cam) this.ctx.cameraRig.setOverride?.(null);
    this.cam = null;
  }
}

/** Side-on topple camera (F03 override): low over the water, the platform filling the frame, a slow push. */
class ToppleCam implements CameraOverride {
  readonly owner = 'wildcat.topple';
  blendIn = 0.8;
  blendOut = 1.4;
  cancellable = true;
  shake = true;
  private t = 0;
  private after = 0;
  private readonly c = new THREE.Vector3();
  private readonly side = new THREE.Vector3();
  private readonly fd = new THREE.Vector3();

  constructor(private T: Topple) {}

  pose(dt: number, out: CameraOverridePose): boolean {
    this.t += dt;
    if (this.T.impactedAt) this.after += dt;
    if (this.after > 5 || this.t > 22) return false;
    this.T.centre(this.c);
    this.T.worldDir(this.side, true);
    this.T.worldDir(this.fd, false);
    const push = 1 - Math.min(1, this.t / 20) * 0.25;
    out.pos.copy(this.c).addScaledVector(this.side, 330 * push).addScaledVector(this.fd, 50);
    out.pos.y = 28;
    _v.copy(this.c).addScaledVector(this.fd, 30);
    _v.y = Math.max(10, this.c.y * 0.6);
    _m.lookAt(out.pos, _v, UP);
    out.quat.setFromRotationMatrix(_m);
    out.fov = 52;
    return true;
  }
}
