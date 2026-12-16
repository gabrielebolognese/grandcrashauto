import * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import { G, groups, RAPIER as R } from '../../../core/Physics';
import { warmMaterials } from '../../../core/warm';
import type { GameContext } from '../../../game/contracts';
import type { SpawnAt, SpawnHandle } from '../../../game/registry';
import type { DestructibleHandle } from '../../damage/types';
import { SPAWN } from '../config';

/**
 * G04 · `god.ramp` (a 14 m kicker: 11° run-in, 20° lip) and `god.ramp.mega` (×2.6: a 36 m launch ramp). A fixed body
 * with two convex hulls (the run-in and the steeper kick), tagged road / concrete in G.WORLD so wheels ride it, and one
 * merged vertex-coloured mesh (cream / coral stripes, aqua side panels) per ramp. The low lip faces you; it sits on the
 * ground under the lip. D01 structure (wood): blow it up and it goes in planks.
 */

interface Ramp {
  mesh: THREE.Mesh;
  body: RAPIER.RigidBody;
  dmg: DestructibleHandle | null;
  alive: boolean;
  scale: number;
}

const _c = new THREE.Color();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _ax = new THREE.Vector3(0, 1, 0);
const _rv = { x: 0, y: 0, z: 0 } as RAPIER.Vector;

export class Ramps {
  private ramps: Ramp[] = [];
  private geos = new Map<number, THREE.BufferGeometry>();
  private mat: THREE.MeshStandardMaterial | null = null;

  constructor(private readonly ctx: GameContext) {}

  get count(): number {
    return this.ramps.length;
  }

  init(): void {
    this.mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.62, metalness: 0.05 });
    warmMaterials(this.ctx, [{ material: this.mat, shadow: true, geometry: this.geometry(1) }]);
  }

  /** Profile (z, y) of the kicker at scale s: low lip at -L/2, kink at 60 %, top lip at +L/2. */
  private profile(s: number): { L: number; W: number; H: number; zk: number; hk: number } {
    const L = SPAWN.rampLength * s;
    const W = SPAWN.rampWidth * s;
    const H = SPAWN.rampHeight * s;
    return { L, W, H, zk: -L / 2 + L * 0.6, hk: H * 0.45 };
  }

  private geometry(s: number): THREE.BufferGeometry {
    const hit = this.geos.get(s);
    if (hit) return hit;
    const { L, W, H, zk, hk } = this.profile(s);
    const pos: number[] = [];
    const col: number[] = [];
    const w = W / 2;
    const quad = (a: number[], b: number[], c: number[], d: number[], hex: number) => {
      _c.setHex(hex); // sRGB hex → linear working space (three's colour management)
      for (const v of [a, b, c, a, c, d]) {
        pos.push(v[0], v[1], v[2]);
        col.push(_c.r, _c.g, _c.b);
      }
    };
    const tri = (a: number[], b: number[], c: number[], hex: number) => {
      _c.setHex(hex); // sRGB hex → linear working space (three's colour management)
      for (const v of [a, b, c]) {
        pos.push(v[0], v[1], v[2]);
        col.push(_c.r, _c.g, _c.b);
      }
    };
    const y0 = -0.4 * s;
    // top surface in stripes (~1.2 m), cream / coral, with dark edge rails
    const ys = (z: number) => (z <= zk ? ((z + L / 2) / (zk + L / 2)) * hk : hk + ((z - zk) / (L / 2 - zk)) * (H - hk));
    const strips = Math.max(6, Math.round(L / (1.2 * Math.max(1, s * 0.7))));
    const rail = Math.min(0.45 * s, w * 0.12);
    for (let i = 0; i < strips; i++) {
      const za = -L / 2 + (L * i) / strips;
      const zb = -L / 2 + (L * (i + 1)) / strips;
      const ya = ys(za);
      const yb = ys(zb);
      const hex = i === strips - 1 ? 0xffd23a : i % 2 ? 0xff7a6b : 0xfff4e0;
      quad([-w + rail, ya, za], [-w + rail, yb, zb], [w - rail, yb, zb], [w - rail, ya, za], hex);
      quad([-w, ya, za], [-w, yb, zb], [-w + rail, yb, zb], [-w + rail, ya, za], 0x3a3f4e);
      quad([w - rail, ya, za], [w - rail, yb, zb], [w, yb, zb], [w, ya, za], 0x3a3f4e);
    }
    // sides (left x = -w, right x = +w): run-in triangle + kick quad
    for (const sx of [-1, 1]) {
      const x = sx * w;
      const side = 0x5cc8d6;
      const a = [x, y0, -L / 2];
      const b = [x, 0, -L / 2];
      const c = [x, hk, zk];
      const d = [x, y0, zk];
      const e = [x, H, L / 2];
      const f = [x, y0, L / 2];
      // outward faces: -X on the left, +X on the right (counter-clockwise seen from outside)
      if (sx > 0) {
        quad(a, b, c, d, side);
        quad(d, c, e, f, side);
      } else {
        quad(d, c, b, a, side);
        quad(f, e, c, d, side);
      }
    }
    // back face (the drop) and the low lip's front edge
    quad([w, y0, L / 2], [w, H, L / 2], [-w, H, L / 2], [-w, y0, L / 2], 0xe8574a);
    tri([-w, y0, -L / 2], [-w, 0, -L / 2], [w, 0, -L / 2], 0x3a3f4e);
    tri([-w, y0, -L / 2], [w, 0, -L / 2], [w, y0, -L / 2], 0x3a3f4e);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    g.computeVertexNormals();
    g.computeBoundingSphere();
    this.geos.set(s, g);
    return g;
  }

  spawn(mega: boolean, at: SpawnAt): SpawnHandle | null {
    const { ctx } = this;
    if (!this.mat) return null;
    // G06: the editor's scale (rounded to 5 % steps: one cached geometry per size)
    const sc = at.scale === undefined ? 1 : typeof at.scale === 'number' ? at.scale : (at.scale.x + at.scale.y + at.scale.z) / 3;
    const ks = Math.round(Math.max(0.2, Math.min(10, Number.isFinite(sc) ? sc : 1)) * 20) / 20;
    const s = (mega ? SPAWN.megaScale : 1) * ks;
    const { L, W, H, zk, hk } = this.profile(s);
    const yaw = at.yaw;
    const fx = Math.sin(yaw);
    const fz = Math.cos(yaw);
    // stand on the ground under the low lip (the run-in must meet the road), never below the centre's ground
    let gy = at.position.y;
    if (at.how === 'sky') gy = ground(ctx, at.position.x, at.position.z);
    const lip = ground(ctx, at.position.x - fx * L * 0.5, at.position.z - fz * L * 0.5);
    const y = at.how === 'command' && at.owner === 'editor' ? gy - 0.04 : Math.min(gy, lip) - 0.04;
    if (at.rotation) _q.copy(at.rotation); // G06: banked / tilted ramps
    else _q.setFromAxisAngle(_ax, yaw);
    const body = ctx.physics.world.createRigidBody(
      R.RigidBodyDesc.fixed().setTranslation(at.position.x, y, at.position.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }),
    );
    const w = W / 2;
    const y0 = -0.4 * s;
    const hullA = new Float32Array([-w, y0, -L / 2, w, y0, -L / 2, -w, 0, -L / 2, w, 0, -L / 2, -w, hk, zk, w, hk, zk, -w, y0, zk, w, y0, zk]);
    const hullB = new Float32Array([-w, y0, zk, w, y0, zk, -w, hk, zk, w, hk, zk, -w, H, L / 2, w, H, L / 2, -w, y0, L / 2, w, y0, L / 2]);
    const handles: number[] = [];
    for (const pts of [hullA, hullB]) {
      const d = R.ColliderDesc.convexHull(pts);
      if (!d) continue;
      d.setFriction(1.0).setRestitution(0).setCollisionGroups(groups(G.WORLD, G.ALL));
      const c = ctx.physics.world.createCollider(d, body);
      ctx.physics.tag(c, { kind: 'road', material: 'concrete', data: 'god.ramp' });
      handles.push(c.handle);
    }
    if (!handles.length) {
      ctx.physics.removeBody(body);
      return null;
    }
    const mesh = new THREE.Mesh(this.geometry(s), this.mat);
    mesh.position.set(at.position.x, y, at.position.z);
    mesh.quaternion.copy(_q);
    mesh.castShadow = !!ctx.quality.current.shadows;
    mesh.receiveShadow = true;
    mesh.name = mega ? 'god.ramp.mega' : 'god.ramp';
    mesh.userData.owner = 'spawn';
    ctx.engine.scene.add(mesh);
    const ramp: Ramp = { mesh, body, dmg: null, alive: true, scale: s };
    const dmg = ctx.damage;
    if (dmg) {
      try {
        ramp.dmg = dmg.register({
          kind: 'structure', material: 'wood', center: _p.set(at.position.x, y + H * 0.4, at.position.z), half: new THREE.Vector3(w, H * 0.45, L / 2), yaw,
          hp: mega ? 2600 : 900, owner: ramp, colliders: handles,
          onHit: () => undefined,
          onDestroyed: () => this.blowUp(ramp),
        });
      } catch (err) {
        console.warn('[spawn] ramp damage registration failed', err);
      }
    }
    this.ramps.push(ramp);
    const pos = new THREE.Vector3();
    return {
      get alive() {
        return ramp.alive;
      },
      get position() {
        return ramp.alive ? pos.copy(ramp.mesh.position) : null;
      },
      get object() {
        return ramp.mesh;
      },
      scaled: true,
      rotated: true,
      despawn: () => this.remove(ramp),
      // G06: drags move it live (the fixed body + its hulls go along); a new size still respawns (cached geometry)
      setPose: (p: THREE.Vector3, q: THREE.Quaternion) => this.pose(ramp, p, q),
    };
  }

  /** Editor placement: the run-in sits 4 cm into the ground at p, rotated by q (LOCAL). */
  private pose(r: Ramp, p: THREE.Vector3, q: THREE.Quaternion): void {
    if (!r.alive) return;
    const y = p.y - 0.04;
    r.mesh.position.set(p.x, y, p.z);
    r.mesh.quaternion.copy(q);
    r.mesh.updateMatrixWorld();
    if (r.body.isValid()) {
      _rv.x = p.x;
      _rv.y = y;
      _rv.z = p.z;
      r.body.setTranslation(_rv, false);
      r.body.setRotation(q, false);
    }
    const yaw = Math.atan2(2 * (q.w * q.y + q.x * q.z), 1 - 2 * (q.y * q.y + q.x * q.x));
    r.dmg?.setPose(_p.set(p.x, y + SPAWN.rampHeight * r.scale * 0.4, p.z), yaw);
  }

  /** Destroyed: planks + dust where it stood, then it is gone (deferred: D01 is mid-apply). */
  private blowUp(r: Ramp): void {
    const { ctx } = this;
    const p = r.mesh.position.clone();
    p.y += SPAWN.rampHeight * r.scale * 0.4;
    queueMicrotask(() => {
      if (!r.alive) return;
      this.remove(r);
      ctx.damage?.debris.burst(p, { count: Math.round(10 * r.scale), size: 0.5 * r.scale, look: 'wood', speed: 7 });
      ctx.fx.dust(p, 1.2 * r.scale, '#c9a77a');
    });
  }

  private remove(r: Ramp): void {
    if (!r.alive) return;
    r.alive = false;
    const { ctx } = this;
    try {
      r.dmg?.unregister();
    } catch {
      /* gone */
    }
    r.dmg = null;
    ctx.physics.removeBody(r.body);
    r.mesh.removeFromParent();
    const i = this.ramps.indexOf(r);
    if (i >= 0) this.ramps.splice(i, 1);
  }

  clear(): void {
    for (let i = this.ramps.length - 1; i >= 0; i--) this.remove(this.ramps[i]);
  }

  dispose(): void {
    this.clear();
    for (const g of this.geos.values()) g.dispose();
    this.geos.clear();
    // the material stays: warmMaterials compiled its program
  }
}

function ground(ctx: GameContext, x: number, z: number): number {
  try {
    const g = ctx.world.groundHeightAt(x, z);
    return Number.isFinite(g) ? g : 0;
  } catch {
    return 0;
  }
}
