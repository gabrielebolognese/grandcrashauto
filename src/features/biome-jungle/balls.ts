import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { libMaterial } from '../../core/materials';
import { G, groups, RAPIER as R } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { CFG } from './config';

/**
 * B06 · the TEMPLE STONE BALLS: hitting a temple's golden shrine releases 4 carved stone balls (6 m, 60 t) at the top
 * of its stairs; they thunder down the steps and roll on through the jungle below, flattening everything in their
 * path (trees topple / pop through terrain.breakAt, cars and people crushed through D01 'crush'), kept rolling by a
 * gentle push while they are young. Pooled: ≤ 8 bodies (the oldest is recycled), ONE instanced draw; every ball
 * freezes (Fixed) by 22 s and stays where it stopped until the world is restored / cleaned up.
 * The mesh sits at the LOCAL origin with `noOriginShift`: instance matrices are written from the bodies every frame.
 */

interface Ball {
  body: RAPIER.RigidBody | null;
  age: number;
  frozen: boolean;
  /** Distance rolled (m, horizontal). */
  dist: number;
  lx: number;
  lz: number;
  hitT: number;
  /** Released by (temple key) and the push direction (world, horizontal). */
  src: string;
  dx: number;
  dz: number;
  delay: number;
  sx: number;
  sy: number;
  sz: number;
  /** The temple's footprint (ABSOLUTE centre, radius): no crushing inside it (the balls would wreck their own stairs). */
  tx: number;
  tz: number;
  tr: number;
}

const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _s = new THREE.Vector3();
const _t = { x: 0, y: 0, z: 0 };
const _r = { x: 0, y: 0, z: 0, w: 1 };
const _l = { x: 0, y: 0, z: 0 };
const ZERO = new THREE.Matrix4().makeScale(0, 0, 0);

export class StoneBalls {
  private balls: Ball[] = [];
  private mesh: THREE.InstancedMesh | null = null;
  private geo: THREE.BufferGeometry | null = null;
  readonly stats = { released: 0, live: 0, best: 0 };

  constructor(private ctx: GameContext) {}

  private ensureMesh(): THREE.InstancedMesh {
    if (this.mesh) return this.mesh;
    const r = CFG.balls.radius;
    // a carved stone ball: a faceted sphere with a raised band around its equator
    const g = new THREE.IcosahedronGeometry(r, 2);
    const band = new THREE.TorusGeometry(r * 0.985, r * 0.07, 4, 24);
    const merged = mergeNonIndexed([g, band]);
    g.dispose();
    band.dispose();
    this.geo = merged;
    const mesh = new THREE.InstancedMesh(merged, libMaterial('ic.flat', this.ctx), CFG.balls.max);
    mesh.userData.owner = 'jungle.balls';
    mesh.userData.noOriginShift = true;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.frustumCulled = false;
    const c = new THREE.Color();
    for (let i = 0; i < CFG.balls.max; i++) {
      mesh.setMatrixAt(i, ZERO);
      mesh.setColorAt(i, c.setHex([0xa8a088, 0x9a9278, 0xb2aa90, 0x8f8a72][i % 4]));
    }
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    this.ctx.engine.scene.add(mesh);
    this.mesh = mesh;
    return mesh;
  }

  /** Release `count` balls in a row across `dir` at a LOCAL point, staggered (game seconds). */
  release(src: string, at: THREE.Vector3, dir: THREE.Vector3, count = 4, foot?: { x: number; z: number; r: number }): number {
    const ctx = this.ctx;
    this.ensureMesh();
    const r = CFG.balls.radius;
    let n = 0;
    for (let k = 0; k < count; k++) {
      // the slot: a free one, else the oldest (recycled)
      let b: Ball | null = null;
      if (this.balls.length < CFG.balls.max) {
        b = { body: null, age: 0, frozen: false, dist: 0, lx: 0, lz: 0, hitT: 0, src, dx: 0, dz: 0, delay: 0, sx: 0, sy: 0, sz: 0, tx: 0, tz: 0, tr: 0 };
        this.balls.push(b);
      } else {
        let oldest = -1;
        for (let i = 0; i < this.balls.length; i++) if (oldest < 0 || this.balls[i].age > this.balls[oldest].age) oldest = i;
        b = this.balls[oldest];
        this.drop(b);
      }
      const side = (k - (count - 1) / 2) * (r * 2.15);
      b.src = src;
      b.age = 0;
      b.frozen = false;
      b.dist = 0;
      b.hitT = 0;
      b.dx = dir.x;
      b.dz = dir.z;
      b.delay = k * CFG.balls.stagger;
      // right of the stairs: (dz, −dx)
      b.sx = at.x + dir.z * side;
      b.sy = at.y + r * 0.1;
      b.sz = at.z - dir.x * side;
      b.lx = b.sx;
      b.lz = b.sz;
      b.tx = foot ? foot.x : 0;
      b.tz = foot ? foot.z : 0;
      b.tr = foot ? foot.r : 0;
      n++;
    }
    this.stats.released += n;
    ctx.events.emit('jungle.idol', { position: at.clone(), count: n });
    return n;
  }

  private spawn(b: Ball): void {
    const ctx = this.ctx;
    const r = CFG.balls.radius;
    const w = ctx.physics.world;
    const body = w.createRigidBody(
      R.RigidBodyDesc.dynamic()
        .setTranslation(b.sx, b.sy, b.sz)
        .setLinvel(b.dx * CFG.balls.speed, -1, b.dz * CFG.balls.speed)
        .setAngvel({ x: b.dz * 2, y: 0, z: -b.dx * 2 })
        .setLinearDamping(0.02)
        .setAngularDamping(0.05)
        .setCcdEnabled(true),
    );
    const vol = (4 / 3) * Math.PI * r * r * r;
    const col = w.createCollider(
      R.ColliderDesc.ball(r)
        .setDensity(CFG.balls.mass / vol)
        .setFriction(0.9)
        .setRestitution(0.12)
        .setCollisionGroups(groups(G.DEBRIS, G.ALL)),
      body,
    );
    ctx.physics.tag(col, { kind: 'debris', material: 'rock' });
    b.body = body;
  }

  private drop(b: Ball): void {
    if (b.body) {
      try {
        this.ctx.physics.world.removeRigidBody(b.body);
      } catch {
        /* gone */
      }
    }
    b.body = null;
  }

  /** Per frame (game dt): stagger, push, flatten, crush, freeze, draw. */
  update(dt: number): void {
    if (!this.balls.length) return;
    const ctx = this.ctx;
    const mesh = this.mesh!;
    const r = CFG.balls.radius;
    let live = 0;
    for (let i = 0; i < this.balls.length; i++) {
      const b = this.balls[i];
      b.age += dt;
      if (!b.body) {
        if (b.age < b.delay || b.frozen) {
          mesh.setMatrixAt(i, ZERO);
          continue;
        }
        this.spawn(b);
      }
      const body = b.body!;
      const t = body.translation(_t);
      const q = body.rotation(_r);
      _p.set(t.x, t.y, t.z);
      _q.set(q.x, q.y, q.z, q.w);
      _m.compose(_p, _q, _s.set(1, 1, 1));
      mesh.setMatrixAt(i, _m);
      if (b.frozen) continue;
      live++;
      const ddx = t.x - b.lx;
      const ddz = t.z - b.lz;
      const step = Math.sqrt(ddx * ddx + ddz * ddz);
      if (step < 50) b.dist += step;
      b.lx = t.x;
      b.lz = t.z;
      if (b.dist > this.stats.best) this.stats.best = b.dist;
      const v = body.linvel(_l);
      const sp = Math.sqrt(v.x * v.x + v.z * v.z);
      // keep it rolling while young: push along its own heading (or the stairs' direction when slow)
      if (b.age < CFG.balls.pushS && sp < CFG.balls.minSpeed && dt > 0) {
        let hx = sp > 1 ? v.x / sp : b.dx;
        let hz = sp > 1 ? v.z / sp : b.dz;
        const hl = Math.sqrt(hx * hx + hz * hz) || 1;
        hx /= hl;
        hz /= hl;
        const need = (CFG.balls.minSpeed - sp) * CFG.balls.mass * Math.min(1, dt * 1.5);
        body.applyImpulse({ x: hx * need, y: 0, z: hz * need }, true);
      }
      // flatten + crush along the way (≤ 6 Hz per ball)
      b.hitT -= dt;
      const speed = Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z);
      if (b.hitT <= 0 && speed > 2.5) {
        b.hitT = 0.16;
        _v.set(t.x, t.y - r * 0.4, t.z);
        ctx.terrain?.breakAt?.(_v, r * 1.6, 'impact', Math.max(14, speed * 2.5));
        _v.y = t.y;
        const o = ctx.origin.offset;
        const fx = t.x + o.x - b.tx;
        const fz = t.z + o.z - b.tz;
        if (fx * fx + fz * fz > b.tr * b.tr) ctx.damage?.apply({ position: _v, radius: r + 1.5, impulse: CFG.balls.push * Math.min(1, speed / 12), damage: CFG.balls.crush, kind: 'crush', source: 'jungle.stoneball', push: true });
      }
      if (b.age > CFG.balls.freezeS) {
        b.frozen = true;
        try {
          body.setLinvel({ x: 0, y: 0, z: 0 }, false);
          body.setAngvel({ x: 0, y: 0, z: 0 }, false);
          body.setBodyType(R.RigidBodyType.Fixed, false);
        } catch {
          /* removed */
        }
      }
    }
    mesh.instanceMatrix.needsUpdate = true;
    this.stats.live = live;
  }

  /** Floating origin: the cached LOCAL last positions + spawn points move with the world (bodies are core's). */
  shift(dx: number, dz: number): void {
    for (const b of this.balls) {
      b.lx -= dx;
      b.lz -= dz;
      b.sx -= dx;
      b.sz -= dz;
    }
  }

  /** Every ball gone (restore / cleanup). */
  clear(): void {
    for (const b of this.balls) this.drop(b);
    this.balls.length = 0;
    if (this.mesh) {
      for (let i = 0; i < CFG.balls.max; i++) this.mesh.setMatrixAt(i, ZERO);
      this.mesh.instanceMatrix.needsUpdate = true;
    }
    this.stats.live = 0;
  }

  /** The most advanced live ball (LOCAL), for commands / the camera. */
  lead(out: THREE.Vector3): boolean {
    let best: Ball | null = null;
    for (const b of this.balls) if (b.body && !b.frozen && (!best || b.dist > best.dist)) best = b;
    if (!best?.body) return false;
    const t = best.body.translation(_t);
    out.set(t.x, t.y, t.z);
    return true;
  }

  get count(): number {
    return this.balls.length;
  }

  dispose(): void {
    this.clear();
    if (this.mesh) {
      this.mesh.removeFromParent();
      this.mesh.dispose();
    }
    this.geo?.dispose();
    this.mesh = null;
    this.geo = null;
  }
}

/** Merge geometries (indexed or not) into one non-indexed geometry with normals (flat). */
function mergeNonIndexed(list: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const pos: number[] = [];
  for (const g0 of list) {
    const g = g0.index ? g0.toNonIndexed() : g0;
    const p = g.getAttribute('position');
    for (let i = 0; i < p.count; i++) pos.push(p.getX(i), p.getY(i), p.getZ(i));
    if (g !== g0) g.dispose();
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  out.computeVertexNormals();
  out.computeBoundingSphere();
  return out;
}
