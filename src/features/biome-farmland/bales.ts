import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import type { FireHandle, GameContext } from '../../game/contracts';
import type { ScatterBreak } from '../../terrain/Scatter';
import { hayGeometry } from '../../terrain/scatterModels';
import { CFG } from './config';

/**
 * B02 · rolling hay bales: a blast (or a fast car) doesn't just pop a round bale any more, it frees it as a real
 * rolling wheel — a pooled Rapier body (≤ 12, a cylinder lying on its side) aimed down the slope and kicked by the
 * blow. Blasted bales burn (attached fire, charring to black over ~26 s) and set what they roll through alight (trees
 * char, the barn catches: `terrain.breakAt(…, 'fire')`, the crop catches: D05 `ctx.fire.ignite`); fast ones knock the
 * next bales loose (chains). Any hay bale in
 * the world qualifies (the interceptor is global), the farmland just has the most. LOCAL coordinates; core shifts the
 * bodies, we shift our interpolation samples.
 */

const R = 0.75; // hay model: a cylinder along X, radius 0.75, length 1.4, base at y = 0
const HALF = 0.7;
const CHAR = new THREE.Color(0.2, 0.17, 0.14);

interface Bale {
  body: RAPIER_T.RigidBody | null;
  active: boolean;
  t: number;
  burning: boolean;
  fire: FireHandle | null;
  anchor: THREE.Object3D;
  prev: THREE.Vector3;
  curr: THREE.Vector3;
  prevQ: THREE.Quaternion;
  currQ: THREE.Quaternion;
  chainT: number;
  litT: number;
  speed: number;
}

interface Req {
  x: number;
  y: number;
  z: number;
  px: number;
  pz: number;
  hot: boolean;
  v: number;
}

const _t = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _s = new THREE.Vector3(1, 1, 1);
const _p = new THREE.Vector3();
const _c = new THREE.Color();
const _v = { x: 0, y: 0, z: 0 };
const _w = { x: 0, y: 0, z: 0 };
const _rot = { x: 0, y: 0, z: 0, w: 1 };
const FIRE_OFF = new THREE.Vector3(0, 0.4, 0);

export class RollingBales {
  private mesh: THREE.InstancedMesh | null = null;
  private geo: THREE.BufferGeometry | null = null;
  private bales: Bale[] = [];
  private reqs: Req[] = [];
  private nReq = 0;
  readonly stats = { released: 0, burning: 0, live: 0 };

  constructor(private ctx: GameContext, private mat: THREE.Material) {}

  /** Pool size (CONFIG, read once at build). */
  private get max(): number {
    return Math.max(1, Math.min(24, CFG.bales.max | 0));
  }

  build(): void {
    const ctx = this.ctx;
    const max = this.max;
    const g = hayGeometry();
    g.translate(0, -R, 0); // centre on the axis (the body's origin)
    this.geo = g;
    const mesh = new THREE.InstancedMesh(g, this.mat, max);
    mesh.name = 'farmland.bales';
    mesh.count = 0;
    mesh.frustumCulled = false;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.userData.noOriginShift = true; // instance matrices come from the bodies (LOCAL) every frame
    mesh.userData.perfOwner = 'farmland';
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(max * 3).fill(1), 3);
    mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
    ctx.engine.scene.add(mesh);
    this.mesh = mesh;
    const w = ctx.physics.world;
    // the cylinder's axis is Y in Rapier: turn it onto X (the bale lies on its side, rolls about X)
    const s = Math.SQRT1_2;
    for (let i = 0; i < max; i++) {
      const body = w.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setTranslation(0, -5000 - i * 10, 0).setLinearDamping(0.04).setAngularDamping(0.08).setCanSleep(true).setEnabled(false));
      const col = w.createCollider(
        RAPIER.ColliderDesc.cylinder(HALF, R)
          .setRotation({ x: 0, y: 0, z: s, w: s })
          .setMass(CFG.bales.mass)
          .setFriction(CFG.bales.friction)
          .setRestitution(0.18)
          .setCollisionGroups(groups(G.DEBRIS, G.WORLD | G.PROP | G.PARKED | G.PLAYER | G.NPC | G.DEBRIS | G.PLANE)),
        body,
      );
      ctx.physics.tag(col, { kind: 'debris', material: 'foliage' });
      const anchor = new THREE.Object3D();
      anchor.name = 'farmland.bale.anchor';
      anchor.userData.noOriginShift = true;
      ctx.engine.scene.add(anchor);
      this.bales.push({ body, active: false, t: 0, burning: false, fire: null, anchor, prev: new THREE.Vector3(), curr: new THREE.Vector3(), prevQ: new THREE.Quaternion(), currQ: new THREE.Quaternion(), chainT: 0, litT: -1e9, speed: 0 });
    }
    for (let i = 0; i < 16; i++) this.reqs.push({ x: 0, y: 0, z: 0, px: 0, pz: 0, hot: false, v: 0 });
  }

  /** Free slots not yet promised to a queued request. */
  private room(): number {
    let n = 0;
    for (const b of this.bales) if (!b.active) n++;
    return n - this.nReq;
  }

  /** Interceptor for the 'hay' scatter model: true = we roll it (it vanishes from the scatter). */
  take(b: ScatterBreak): boolean {
    if (!this.mesh || this.room() <= 0 || this.nReq >= this.reqs.length) return false;
    const hot = b.kind === 'explosion' || b.kind === 'beam' || b.kind === 'lava' || b.kind === 'electric';
    let v: number;
    if (b.kind === 'impact') v = Math.min(16, Math.max(3, b.energy * 0.55));
    else v = CFG.bales.push * (1 - 0.6 * Math.min(1, b.d / Math.max(1, b.R)));
    this.queue(b.x, b.y, b.z, b.pushX, b.pushZ, hot, v);
    return true;
  }

  /** Queue a bale (base point LOCAL), pushed along (px, pz) at v m/s; hot = burning. false = the pool is full. */
  queue(x: number, y: number, z: number, px: number, pz: number, hot: boolean, v: number): boolean {
    if (!this.mesh || this.room() <= 0 || this.nReq >= this.reqs.length) return false;
    const r = this.reqs[this.nReq++];
    r.x = x;
    r.y = y;
    r.z = z;
    r.px = px;
    r.pz = pz;
    r.hot = hot;
    r.v = v;
    return true;
  }

  private ground(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : NaN;
    } catch {
      return NaN;
    }
  }

  private spawn(r: Req): void {
    const b = this.bales.find((s) => !s.active);
    if (!b || !b.body) return;
    // downhill: the slope around the bale (4 probes); roll mostly down it, nudged by the blow
    const e = 2.5;
    const hx0 = this.ground(r.x - e, r.z), hx1 = this.ground(r.x + e, r.z);
    const hz0 = this.ground(r.x, r.z - e), hz1 = this.ground(r.x, r.z + e);
    let dx = 0;
    let dz = 0;
    if (hx0 === hx0 && hx1 === hx1 && hz0 === hz0 && hz1 === hz1) {
      dx = -(hx1 - hx0) / (2 * e);
      dz = -(hz1 - hz0) / (2 * e);
    }
    const slope = Math.sqrt(dx * dx + dz * dz);
    let rx = r.px;
    let rz = r.pz;
    if (slope > 0.035) {
      rx = dx / slope + r.px * 0.6;
      rz = dz / slope + r.pz * 0.6;
    }
    let l = Math.sqrt(rx * rx + rz * rz);
    if (l < 1e-4) {
      const a = Math.random() * Math.PI * 2;
      rx = Math.cos(a);
      rz = Math.sin(a);
      l = 1;
    }
    rx /= l;
    rz /= l;
    // bale yaw: its local +Z rolls along (rx, rz), its axis (local X) lies across the slope
    const yaw = Math.atan2(rx, rz);
    _q.setFromAxisAngle(_t.set(0, 1, 0), yaw);
    const body = b.body;
    const y = r.y + R + 0.12;
    body.setEnabled(true);
    body.setTranslation({ x: r.x, y, z: r.z }, true);
    _rot.x = _q.x;
    _rot.y = _q.y;
    _rot.z = _q.z;
    _rot.w = _q.w;
    body.setRotation(_rot, true);
    _v.x = rx * r.v;
    _v.y = r.hot ? 3.5 : 1;
    _v.z = rz * r.v;
    body.setLinvel(_v, true);
    // rolling without slipping: ω = v / r about the bale's axis (world: (rz, 0, −rx))
    const w = r.v / R;
    _w.x = rz * w;
    _w.y = 0;
    _w.z = -rx * w;
    body.setAngvel(_w, true);
    body.wakeUp();
    b.active = true;
    b.t = 0;
    b.chainT = CFG.bales.chainEvery;
    b.litT = -1e9;
    b.speed = r.v;
    b.curr.set(r.x, y, r.z);
    b.prev.copy(b.curr);
    b.currQ.copy(_q);
    b.prevQ.copy(_q);
    b.anchor.position.copy(b.curr);
    b.burning = r.hot;
    b.fire?.stop();
    b.fire = r.hot ? this.ctx.fx.attachFire(b.anchor, FIRE_OFF, 0.9) : null;
    this.stats.released++;
  }

  private kill(b: Bale): void {
    b.active = false;
    b.fire?.stop();
    b.fire = null;
    b.burning = false;
    if (b.body) {
      b.body.setLinvel({ x: 0, y: 0, z: 0 }, false);
      b.body.setAngvel({ x: 0, y: 0, z: 0 }, false);
      b.body.setTranslation({ x: 0, y: -5000, z: 0 }, false);
      b.body.setEnabled(false);
    }
  }

  /** After the physics step: interpolation samples (no allocations: Rapier getters with targets). */
  postStep(): void {
    for (const b of this.bales) {
      if (!b.active || !b.body) continue;
      b.prev.copy(b.curr);
      b.prevQ.copy(b.currQ);
      b.body.translation(_t);
      b.body.rotation(_q);
      b.curr.copy(_t);
      b.currQ.copy(_q);
      b.body.linvel(_t);
      b.speed = _t.length();
    }
  }

  originShift(dx: number, dz: number): void {
    for (const b of this.bales) {
      if (!b.active) continue;
      b.prev.x -= dx;
      b.prev.z -= dz;
      b.curr.x -= dx;
      b.curr.z -= dz;
    }
    for (let i = 0; i < this.nReq; i++) {
      this.reqs[i].x -= dx;
      this.reqs[i].z -= dz;
    }
  }

  update(dt: number, alpha: number): void {
    const mesh = this.mesh;
    if (!mesh) return;
    for (let i = 0; i < this.nReq; i++) this.spawn(this.reqs[i]);
    this.nReq = 0;
    const C = CFG.bales;
    const cam = this.ctx.engine.camera.position;
    const col = mesh.instanceColor!.array as Float32Array;
    let n = 0;
    let burning = 0;
    for (const b of this.bales) {
      if (!b.active) continue;
      b.t += dt;
      const dxc = b.curr.x - cam.x;
      const dzc = b.curr.z - cam.z;
      if (b.t > C.lifeS || b.curr.y < -200 || dxc * dxc + dzc * dzc > C.farM * C.farM) {
        this.kill(b);
        continue;
      }
      _p.lerpVectors(b.prev, b.curr, alpha);
      _q.slerpQuaternions(b.prevQ, b.currQ, alpha);
      b.anchor.position.copy(_p);
      _m.compose(_p, _q, _s);
      mesh.setMatrixAt(n, _m);
      // charring: straw → black over the burn
      const k = b.burning || b.t > C.burnS ? Math.min(1, b.t / Math.max(1, C.burnS)) : 0;
      _c.setRGB(1, 1, 1).lerp(CHAR, k * 0.92);
      col[n * 3] = _c.r;
      col[n * 3 + 1] = _c.g;
      col[n * 3 + 2] = _c.b;
      n++;
      if (b.burning) {
        burning++;
        if (b.t > C.burnS) {
          b.fire?.stop();
          b.fire = null;
          b.burning = false;
          this.ctx.fx.smoke(_p, 0.8);
        } else {
          // what it rolls through catches (trees char, the barn burns); fast ones knock the next bales loose
          b.chainT -= dt;
          if (b.chainT <= 0 && b.speed > 1.2) {
            b.chainT = C.chainEvery;
            const terr = this.ctx.terrain;
            terr?.charTrees?.(_p, 3);
            // D05: the burning straw it sheds lights the wheat / grass it rolls through (a trail of fire across the field)
            this.ctx.fire?.ignite(_p, 2.5, 0.8);
            const lit = terr?.breakAt?.(_p, 2.6, 'fire', 0) ?? 0;
            if (lit > 0 && b.t - b.litT > 3) {
              // a structure caught (barn, house): flames stay on it after the bale has rolled on
              b.litT = b.t;
              this.ctx.fx.fuelFire?.({ position: _p.clone(), size: 3.5, duration: 30, onWater: false });
            }
            if (b.speed > 4) terr?.breakAt?.(_p, 1.9, 'impact', b.speed);
          }
        }
      }
    }
    this.stats.live = n;
    this.stats.burning = burning;
    if (n === 0 && mesh.count === 0) return;
    mesh.count = n;
    mesh.instanceMatrix.needsUpdate = true;
    mesh.instanceColor!.needsUpdate = true;
  }

  /** Everything back in the pool (world restore). */
  clear(): void {
    for (const b of this.bales) if (b.active) this.kill(b);
    this.nReq = 0;
    if (this.mesh) this.mesh.count = 0;
  }

  dispose(): void {
    this.clear();
    for (const b of this.bales) {
      if (b.body) this.ctx.physics.removeBody(b.body);
      b.body = null;
      b.anchor.removeFromParent();
    }
    this.bales.length = 0;
    this.mesh?.removeFromParent();
    this.mesh?.dispose();
    this.geo?.dispose();
    this.mesh = null;
  }
}
