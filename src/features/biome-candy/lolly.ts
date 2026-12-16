import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { libMaterial } from '../../core/materials';
import type { GameContext } from '../../game/contracts';
import { LOLLY, lollipopDiscGeometry } from '../../terrain/models/candyGeo';
import type { ScatterBreak } from '../../terrain/Scatter';
import { CC } from './config';
import type { CandySound } from './sound';

/**
 * B18 · lollipop pops. The live module takes over every break of `candy.lollipop` (`terrain.scatterIntercept`): the
 * tree vanishes, a shower of candy chips and sprinkle dust bursts off the stick, and its swirled disc comes off as a
 * real wheel: a dynamic Rapier cylinder rolling away along the hit's direction (spun so it rolls, not slides) that
 * bowls over whatever it meets. ≤ `CC.discs` (16) at once (the oldest gives way), ONE InstancedMesh (instance colour
 * = the tree's tint), `noOriginShift` mesh written from the bodies' LOCAL poses (core shifts the bodies). Discs shrink
 * away after `discLife` s or when the budget removes their body.
 */

const MAXD = 16;
const _m = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _v = new THREE.Vector3();
const _c = new THREE.Color();
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const _rt = { x: 0, y: 0, z: 0 };
const COL_Q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), Math.PI / 2);

interface Disc {
  body: RAPIER_T.RigidBody | null;
  age: number;
  scale: number;
  r: number;
  g: number;
  b: number;
}

interface Pending {
  x: number;
  y: number;
  z: number;
  yaw: number;
  scale: number;
  sy: number;
  energy: number;
  px: number;
  pz: number;
  r: number;
  g: number;
  b: number;
}

export class LollyDiscs {
  readonly mesh: THREE.InstancedMesh;
  private discs: Disc[] = [];
  private pending: Pending[] = [];
  private hooked = false;
  stats = { popped: 0, rolling: 0 };

  constructor(
    private ctx: GameContext,
    private sound: CandySound,
  ) {
    for (let i = 0; i < MAXD; i++) this.discs.push({ body: null, age: 0, scale: 1, r: 1, g: 1, b: 1 });
    this.mesh = new THREE.InstancedMesh(lollipopDiscGeometry(0xff6fae, 0xfffafa), libMaterial('vc.glossy', ctx), MAXD);
    this.mesh.name = 'candy.discs';
    this.mesh.userData.owner = 'candy';
    this.mesh.userData.noOriginShift = true;
    this.mesh.frustumCulled = false;
    this.mesh.castShadow = true;
    this.mesh.count = 0;
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.setColorAt(0, _c.setRGB(1, 1, 1));
  }

  /** Take over the lollipop breaks (once the terrain exists). */
  hook(): void {
    if (this.hooked) return;
    const T = this.ctx.terrain;
    if (!T?.scatterIntercept) return;
    this.hooked = !!T.scatterIntercept('candy.lollipop', (b) => this.onBreak(b));
  }

  private onBreak(b: ScatterBreak): boolean {
    if (this.pending.length >= 12) return false; // a storm of pops: the default burst takes the rest
    this.pending.push({ x: b.x, y: b.y, z: b.z, yaw: b.yaw, scale: b.scale, sy: b.sy, energy: b.energy, px: b.pushX, pz: b.pushZ, r: b.r, g: b.g, b: b.b });
    return true;
  }

  update(dt: number): void {
    while (this.pending.length) this.spawn(this.pending.shift()!);
    const world = this.ctx.physics.world;
    let n = 0;
    let rolling = 0;
    for (const d of this.discs) {
      if (!d.body) continue;
      if (!world || !d.body.isValid()) {
        d.body = null;
        continue;
      }
      d.age += dt;
      const life = CC.discLife;
      if (d.age > life + 0.6) {
        this.remove(d);
        continue;
      }
      const k = d.age > life ? Math.max(0.01, 1 - (d.age - life) / 0.6) : Math.min(1, 0.4 + d.age * 4);
      const t = d.body.translation(_rt);
      const q = d.body.rotation(_rq);
      _p.set(t.x, t.y, t.z);
      _q.set(q.x, q.y, q.z, q.w);
      _s.setScalar(d.scale * k);
      _m.compose(_p, _q, _s);
      this.mesh.setMatrixAt(n, _m);
      this.mesh.setColorAt(n, _c.setRGB(d.r, d.g, d.b));
      n++;
      rolling++;
    }
    this.mesh.count = n;
    this.stats.rolling = rolling;
    if (n) {
      this.mesh.instanceMatrix.needsUpdate = true;
      if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
    }
  }

  private spawn(p: Pending): void {
    const ctx = this.ctx;
    const world = ctx.physics.world;
    const sc = Math.max(0.3, p.scale);
    const cy = p.y + LOLLY.discY * Math.abs(p.sy || 1);
    _p.set(p.x, cy, p.z);
    // the chips and sprinkles off the stick
    const col = ((Math.min(255, p.r * 255) << 16) | (Math.min(255, p.g * 160) << 8) | Math.min(255, p.b * 200)) >>> 0;
    _v.set(p.px * 4, 5, p.pz * 4);
    ctx.damage?.debris.burst(_p, { count: 10, size: 0.35 * sc, look: 'candy', color: col, velocity: _v, speed: 9 });
    ctx.fx.dust(_p, 0.6 + 0.3 * sc, 0xffc8e8);
    const cam = ctx.engine.camera.position;
    this.sound.pop(_p.distanceTo(cam));
    this.stats.popped++;
    if (!world) return;
    // a slot: free, else the oldest
    let d = this.discs.find((x) => !x.body) ?? null;
    if (!d) {
      d = this.discs.reduce((a, b) => (b.age > a.age ? b : a));
      this.remove(d);
    }
    const yaw = p.yaw;
    // roll along the disc's plane (model ±X), the side nearer the push
    let rx = Math.cos(yaw);
    let rz = -Math.sin(yaw);
    let s = rx * p.px + rz * p.pz;
    if (Math.abs(s) < 1e-3) s = Math.random() - 0.5;
    if (s < 0) {
      rx = -rx;
      rz = -rz;
    }
    const sp = CC.discSpeedMin + Math.random() * (CC.discSpeedMax - CC.discSpeedMin) + Math.min(8, p.energy * 0.08);
    const vx = rx * sp;
    const vz = rz * sp;
    const R = LOLLY.discR * sc;
    _q.setFromAxisAngle(_s.set(0, 1, 0), yaw);
    try {
      const body = world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic()
          .setTranslation(p.x, cy + 0.2, p.z)
          .setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w })
          .setLinvel(vx, 3, vz)
          // ω = (v × up) / r: it rolls
          .setAngvel({ x: -vz / R, y: 0, z: vx / R })
          .setLinearDamping(0.05)
          .setAngularDamping(0.05)
          .setCcdEnabled(true),
      );
      const c = world.createCollider(
        RAPIER.ColliderDesc.cylinder((LOLLY.discT * sc) / 2, R)
          .setRotation({ x: COL_Q.x, y: COL_Q.y, z: COL_Q.z, w: COL_Q.w })
          .setDensity(320)
          .setFriction(0.9)
          .setRestitution(0.35)
          .setCollisionGroups(groups(G.DEBRIS, G.WORLD | G.PROP | G.PARKED | G.PLAYER | G.NPC | G.DEBRIS)),
        body,
      );
      ctx.physics.tag(c, { kind: 'debris', material: 'plastic' });
      d.body = body;
      d.age = 0;
      d.scale = sc;
      d.r = p.r;
      d.g = p.g;
      d.b = p.b;
    } catch {
      d.body = null;
    }
  }

  private remove(d: Disc): void {
    const world = this.ctx.physics.world;
    if (d.body && world && d.body.isValid()) {
      try {
        world.removeRigidBody(d.body);
      } catch {
        /* gone */
      }
    }
    d.body = null;
    d.age = 0;
  }

  clear(): void {
    for (const d of this.discs) this.remove(d);
    this.pending.length = 0;
    this.mesh.count = 0;
  }

  dispose(): void {
    this.clear();
    if (this.hooked) this.ctx.terrain?.scatterIntercept?.('candy.lollipop', null);
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    this.mesh.dispose();
  }
}
