import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { InstancedPool } from '../../core/InstancedPool';
import { libMaterial } from '../../core/materials';
import { G, RAPIER, groups } from '../../core/Physics';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';

const CAP = 12;
const LIFE = 50;
/** Car paints a crushed ball shows (a bit of each: the paint survives, the shape doesn't). */
const PAINTS = [0xd8463c, 0x2f6fd0, 0xf2f0ea, 0x1d1f24, 0xe8b730, 0x4f9a5a, 0x9aa3ad, 0xff7a6b, 0x5cc8d6, 0xb8a6e8];

interface Ball {
  body: RAPIER_T.RigidBody | null;
  slot: number;
  r: number;
  t: number;
}

const _m = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _c = new THREE.Color();
const _bt = { x: 0, y: 0, z: 0 };
const _bq = { x: 0, y: 0, z: 0, w: 1 };
const _rv = { x: 0, y: 0, z: 0 };

/** A crumpled ball: an icosphere with its vertices pushed in and out by a position hash (welded: same spot, same push). */
function crumpled(): THREE.BufferGeometry {
  const g = new THREE.IcosahedronGeometry(1, 2);
  const pos = g.getAttribute('position') as THREE.BufferAttribute;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    const h = Math.sin(x * 12.9898 + y * 78.233 + z * 37.719) * 43758.5453;
    const f = h - Math.floor(h);
    const k = 0.72 + f * 0.36 + Math.sin(x * 5 + z * 3) * 0.05;
    pos.setXYZ(i, x * k, y * k * 0.92, z * k);
  }
  g.computeVertexNormals();
  return g;
}

/**
 * T2-N04-b · what the clap catches comes out as a ball: every fleet vehicle between the palms is despawned and a
 * crumpled metal ball of its paint (size from its mass) drops out of the hands: held 0.2 s between the palms, then it
 * falls, bounces and rolls (a real body). ONE InstancedPool (1 draw call while any ball lives), 12 at most (the oldest
 * goes), 50 s each, then it shrinks away. Origin-shift free (pool + bodies are shifted by core).
 */
export class CrushBalls {
  private pool: InstancedPool | null = null;
  private geo: THREE.BufferGeometry | null = null;
  private readonly balls: Ball[] = [];

  constructor(private readonly ctx: GameContext) {}

  init(): void {
    const { ctx } = this;
    this.geo = crumpled();
    const mat = libMaterial('ic.glossy', ctx);
    this.pool = new InstancedPool({ owner: 'godhand', geometry: this.geo, material: mat, capacity: CAP, colors: true, castShadow: true, ctx, name: 'godhand.balls' });
    ctx.engine.scene.add(this.pool.object);
    warmMaterials(ctx, [{ material: mat, instanced: 'color', shadow: true, geometry: this.geo }]);
  }

  get count(): number {
    return this.balls.length;
  }

  /** A ball of `mass` kg at LOCAL p (the clap centre pulls it in), with a little pop along `side`. */
  spawn(p: THREE.Vector3, mass: number, side: THREE.Vector3): void {
    const { ctx } = this;
    const pool = this.pool;
    if (!pool) return;
    if (this.balls.length >= CAP) this.drop(0);
    const r = THREE.MathUtils.clamp(Math.cbrt(Math.max(200, mass) / 1500) * 1.15, 0.6, 4.5);
    const world = ctx.physics.world;
    const body = world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(p.x, p.y, p.z)
        .setGravityScale(0)
        .setCcdEnabled(true)
        .setAngularDamping(0.3)
        .setLinearDamping(0.02),
    );
    const vol = (4 / 3) * Math.PI * r * r * r;
    const col = world.createCollider(
      RAPIER.ColliderDesc.ball(r * 0.85)
        .setDensity(Math.min(8000, Math.max(50, mass / vol)))
        .setFriction(0.6)
        .setRestitution(0.35)
        .setCollisionGroups(groups(G.DEBRIS, G.ALL)),
      body,
    );
    ctx.physics.tag(col, { kind: 'debris', material: 'metal' });
    ctx.physicsBudget.track(body, { owner: 'godhand', priority: 3 });
    _rv.x = side.x * 3 + (Math.random() - 0.5) * 2;
    _rv.y = 0;
    _rv.z = side.z * 3 + (Math.random() - 0.5) * 2;
    body.setLinvel(_rv, true);
    _rv.x = (Math.random() - 0.5) * 6;
    _rv.y = (Math.random() - 0.5) * 6;
    _rv.z = (Math.random() - 0.5) * 6;
    body.setAngvel(_rv, true);
    _c.setHex(PAINTS[(Math.random() * PAINTS.length) | 0]).multiplyScalar(0.85);
    _m.compose(p, _q.identity(), _s.setScalar(r * 1.8));
    const slot = pool.add(_m, _c);
    this.balls.push({ body, slot, r, t: 0 });
    ctx.fx.sparks(p, _s.set(0, 1, 0), 1);
  }

  /** Per frame (game dt): matrices from the bodies; the squeeze-in, the hold between the palms, the shrink-out. */
  update(dt: number): void {
    const pool = this.pool;
    if (!pool || !this.balls.length) return;
    for (let i = this.balls.length - 1; i >= 0; i--) {
      const b = this.balls[i];
      b.t += dt;
      const body = b.body;
      if (!body || !this.ctx.physics.world.getRigidBody(body.handle)) {
        this.drop(i);
        continue;
      }
      if (b.t >= 0.2 && body.gravityScale() === 0) body.setGravityScale(1, true);
      if (b.t > LIFE + 1) {
        this.drop(i);
        continue;
      }
      const p = body.translation(_bt);
      const q = body.rotation(_bq);
      // crushed in from 1.8× over 0.15 s (the palms closing on it), out over the last second
      let s = b.r;
      if (b.t < 0.15) s *= 1 + 0.8 * (1 - b.t / 0.15);
      else if (b.t > LIFE) s *= Math.max(0.01, LIFE + 1 - b.t);
      _p.set(p.x, p.y, p.z);
      _q.set(q.x, q.y, q.z, q.w);
      _m.compose(_p, _q, _s.setScalar(s));
      pool.set(b.slot, _m);
    }
  }

  private drop(i: number): void {
    const b = this.balls[i];
    this.balls.splice(i, 1);
    this.pool?.remove(b.slot);
    const body = b.body;
    b.body = null;
    if (!body) return;
    try {
      this.ctx.physicsBudget.untrack(body);
      const w = this.ctx.physics.world;
      if (w.getRigidBody(body.handle)) w.removeRigidBody(body);
    } catch {
      /* gone */
    }
  }

  clear(): void {
    for (let i = this.balls.length - 1; i >= 0; i--) this.drop(i);
  }

  dispose(): void {
    this.clear();
    if (this.pool) {
      this.pool.object.removeFromParent();
      this.pool.dispose();
    }
    this.pool = null;
    this.geo?.dispose();
    this.geo = null;
  }
}
