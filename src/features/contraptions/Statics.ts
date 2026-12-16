import * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import { len2 } from '../../core/math';
import { G, groups, RAPIER as R } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import type { DestructibleHandle } from '../damage/types';
import type { ParamValues } from '../spawn/params';
import { KIT } from './config';

/**
 * G08 · Static builds: ramps (kicker / mega / curved), loops, half-pipes. One fixed body each (convex hulls for ramps,
 * a trimesh for loops and half-pipes) in G.WORLD tagged road / concrete so wheels ride them, and one vertex-coloured
 * mesh with the shared static material (its own geometry: params change the shape). Meshes and bodies are top-level,
 * so the floating origin moves them. Ramps register with D01 as wooden structures (blow one up: planks).
 */

export interface StaticBuild {
  mesh: THREE.Mesh;
  body: RAPIER.RigidBody;
  dmg: DestructibleHandle | null;
  alive: boolean;
  /** Collider handles (plain numbers). */
  cols: number[];
  /** Local half extents + centre offset (in the frame) for D01 / bounds. */
  half: THREE.Vector3;
  centre: THREE.Vector3;
}

const _c = new THREE.Color();
const _p = new THREE.Vector3();
const _rv = { x: 0, y: 0, z: 0 } as RAPIER.Vector;

/** A growing triangle soup with per-vertex colours (sRGB hex → linear). */
class Soup {
  pos: number[] = [];
  col: number[] = [];
  tri(a: ArrayLike<number>, b: ArrayLike<number>, c: ArrayLike<number>, hex: number): void {
    _c.setHex(hex);
    for (const v of [a, b, c]) {
      this.pos.push(v[0], v[1], v[2]);
      this.col.push(_c.r, _c.g, _c.b);
    }
  }
  quad(a: ArrayLike<number>, b: ArrayLike<number>, c: ArrayLike<number>, d: ArrayLike<number>, hex: number): void {
    this.tri(a, b, c, hex);
    this.tri(a, c, d, hex);
  }
  geometry(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    g.computeVertexNormals();
    g.computeBoundingSphere();
    g.computeBoundingBox();
    return g;
  }
}

// ─────────────────────────────── ramp profiles ───────────────────────────────
export interface RampShape {
  /** (z, y) along the run, low lip first at z = 0. */
  pts: [number, number][];
  width: number;
  height: number;
  length: number;
  stripes: [number, number, number];
}

const DEG = Math.PI / 180;

export function rampShape(v: ParamValues, scale: number): RampShape {
  const kind = (v.kind as string) || 'kicker';
  const H = Math.max(0.5, (typeof v.height === 'number' ? v.height : 3) * scale);
  const th = Math.max(8, Math.min(40, typeof v.lip === 'number' ? v.lip : 20)) * DEG;
  const pts: [number, number][] = [[0, 0]];
  let width = KIT.ramp.width * scale;
  let stripes: [number, number, number] = [0xfff4e0, 0xff7a6b, 0xffd23a];
  if (kind === 'curved') {
    // a circular transition: flat at the foot, θ at the lip (a launcher that throws you up)
    const Rr = H / (1 - Math.cos(th));
    const N = 12;
    for (let k = 1; k <= N; k++) {
      const a = (th * k) / N;
      pts.push([Rr * Math.sin(a), Rr * (1 - Math.cos(a))]);
    }
    stripes = [0xeafff6, 0x5cc8d6, 0x9ee0c8];
  } else if (kind === 'mega') {
    // long run-in at 0.3 θ up to 30 % of the height, then a smooth arc to θ
    width *= 1.5;
    const a0 = th * 0.3;
    const y1 = 0.3 * H;
    const z1 = y1 / Math.tan(a0);
    pts.push([z1, y1]);
    const Rr = (0.7 * H) / Math.max(0.01, Math.cos(a0) - Math.cos(th));
    const N = 10;
    for (let k = 1; k <= N; k++) {
      const a = a0 + ((th - a0) * k) / N;
      pts.push([z1 + Rr * (Math.sin(a) - Math.sin(a0)), y1 + Rr * (Math.cos(a0) - Math.cos(a))]);
    }
    stripes = [0xfff4e0, 0xffb38a, 0xff5a8a];
  } else {
    // kicker: a gentle run-in to 35 % of the height, then the lip at θ
    const zk = (0.35 * H) / Math.tan(th * 0.45);
    pts.push([zk, 0.35 * H]);
    pts.push([zk + (0.65 * H) / Math.tan(th), H]);
  }
  const last = pts[pts.length - 1];
  return { pts, width, height: last[1], length: last[0], stripes };
}

function rampGeometry(s: RampShape, base: number): THREE.BufferGeometry {
  const soup = new Soup();
  const w = s.width / 2;
  const rail = Math.min(0.45, w * 0.1);
  const pts = s.pts;
  // top surface: stripes every ~1.4 m (subdivide long segments), the last strip butter yellow
  const samples: [number, number][] = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    const [za, ya] = pts[i - 1];
    const [zb, yb] = pts[i];
    const len = len2(zb - za, yb - ya);
    const n = Math.max(1, Math.round(len / 1.4));
    for (let k = 1; k <= n; k++) samples.push([za + ((zb - za) * k) / n, ya + ((yb - ya) * k) / n]);
  }
  for (let i = 0; i < samples.length - 1; i++) {
    const [za, ya] = samples[i];
    const [zb, yb] = samples[i + 1];
    const hex = i === samples.length - 2 ? s.stripes[2] : i % 2 ? s.stripes[1] : s.stripes[0];
    soup.quad([-w + rail, ya, za], [-w + rail, yb, zb], [w - rail, yb, zb], [w - rail, ya, za], hex);
    soup.quad([-w, ya + 0.08, za], [-w, yb + 0.08, zb], [-w + rail, yb, zb], [-w + rail, ya, za], 0x3a3f4e);
    soup.quad([w - rail, ya, za], [w - rail, yb, zb], [w, yb + 0.08, zb], [w, ya + 0.08, za], 0x3a3f4e);
  }
  // sides: a strip per profile segment down to the base (left −X faces −X, right +X faces +X)
  for (let i = 0; i < samples.length - 1; i++) {
    const [za, ya] = samples[i];
    const [zb, yb] = samples[i + 1];
    for (const sx of [-1, 1]) {
      const x = sx * w;
      const a = [x, base, za];
      const b = [x, ya + 0.08, za];
      const c = [x, yb + 0.08, zb];
      const d = [x, base, zb];
      if (sx > 0) soup.quad(a, b, c, d, 0x5cc8d6);
      else soup.quad(d, c, b, a, 0x5cc8d6);
    }
  }
  const [zl, yl] = samples[samples.length - 1];
  soup.quad([w, base, zl], [w, yl + 0.08, zl], [-w, yl + 0.08, zl], [-w, base, zl], 0xe8574a);
  soup.quad([-w, base, 0], [-w, 0.02, 0], [w, 0.02, 0], [w, base, 0], 0x3a3f4e);
  return soup.geometry();
}

// ─────────────────────────────── loop ───────────────────────────────
export interface LoopShape {
  radius: number;
  width: number;
  /** Lateral shift over the full turn (entry and exit lanes side by side). */
  shift: number;
  /** Run-in / run-out ramp length. */
  apron: number;
}

export function loopShape(v: ParamValues, scale: number): LoopShape {
  const r = Math.max(4, (typeof v.radius === 'number' ? v.radius : 12) * scale);
  const width = KIT.loop.width * scale;
  return { radius: r, width, shift: width + 1.5 * scale, apron: Math.max(6, r * 0.5) };
}

/**
 * The loop as a helix: angle a from 0 to 2π, centre (x drifts by `shift`), y = r(1 − cos a), z = r sin a, plus a
 * thin wedge apron at the foot of the entry. Track = a band `width` wide with a 0.4 m skin (both faces) and low curbs.
 */
function loopGeometry(s: LoopShape, segs: number): { geo: THREE.BufferGeometry; verts: Float32Array; idx: Uint32Array } {
  const soup = new Soup();
  const r = s.radius;
  const w = s.width / 2;
  const verts: number[] = [];
  const idx: number[] = [];
  const P = (a: number, side: number, inset: number): [number, number, number] => {
    const x = (a / (2 * Math.PI)) * s.shift + side * w;
    const rr = r - inset; // inset > 0 = toward the centre (the driving surface is the inside)
    return [x, r - rr * Math.cos(a), rr * Math.sin(a)];
  };
  // driving surface (inside of the circle) + outer skin
  for (let i = 0; i < segs; i++) {
    const a0 = (i / segs) * Math.PI * 2;
    const a1 = ((i + 1) / segs) * Math.PI * 2;
    const l0 = P(a0, -1, 0);
    const r0 = P(a0, 1, 0);
    const l1 = P(a1, -1, 0);
    const r1 = P(a1, 1, 0);
    const hex = Math.floor((i * 16) / segs) % 2 ? 0xff7a6b : 0xfff4e0;
    // inside faces toward the centre
    soup.quad(l0, l1, r1, r0, i % Math.max(1, Math.round(segs / 24)) === 0 ? 0xffd23a : hex);
    const L0 = P(a0, -1, -0.5);
    const R0 = P(a0, 1, -0.5);
    const L1 = P(a1, -1, -0.5);
    const R1 = P(a1, 1, -0.5);
    soup.quad(r0, r1, R1, R0, 0x5cc8d6);
    soup.quad(L0, L1, l1, l0, 0x5cc8d6);
    soup.quad(R0, R1, L1, L0, 0x3a3f4e);
    // curbs
    const cl0 = P(a0, -1, 0.35);
    const cl1 = P(a1, -1, 0.35);
    const cr0 = P(a0, 1, 0.35);
    const cr1 = P(a1, 1, 0.35);
    soup.quad(l0, cl0, cl1, l1, 0x3a3f4e);
    soup.quad(r1, cr1, cr0, r0, 0x3a3f4e);
    // collider: the driving band (two-sided in Rapier)
    const b = verts.length / 3;
    verts.push(...l0, ...r0, ...l1, ...r1);
    idx.push(b, b + 2, b + 3, b, b + 3, b + 1);
  }
  // supports: struts under the front and back of the ring (outside it: never in a lane)
  for (const a of [Math.PI / 2, (3 * Math.PI) / 2]) {
    const o = P(a, 0, -0.5);
    const x = o[0];
    const z = o[2] + Math.sign(o[2]) * 0.45;
    const lg = 0.4;
    const y = o[1];
    soup.quad([x - lg, 0, z - lg], [x - lg, y, z - lg], [x + lg, y, z - lg], [x + lg, 0, z - lg], 0xb8a6e8);
    soup.quad([x + lg, 0, z + lg], [x + lg, y, z + lg], [x - lg, y, z + lg], [x - lg, 0, z + lg], 0xb8a6e8);
    soup.quad([x - lg, 0, z + lg], [x - lg, y, z + lg], [x - lg, y, z - lg], [x - lg, 0, z - lg], 0x9d8fd0);
    soup.quad([x + lg, 0, z - lg], [x + lg, y, z - lg], [x + lg, y, z + lg], [x + lg, 0, z + lg], 0x9d8fd0);
  }
  return { geo: soup.geometry(), verts: new Float32Array(verts), idx: new Uint32Array(idx) };
}

// ─────────────────────────────── half-pipe ───────────────────────────────
export interface PipeShape {
  length: number;
  height: number;
  flat: number;
  /** Quarter radius (= height). */
  r: number;
}

export function pipeShape(v: ParamValues, scale: number): PipeShape {
  const L = Math.max(10, (typeof v.length === 'number' ? v.length : 60) * scale);
  const H = Math.max(2, (typeof v.height === 'number' ? v.height : 8) * scale);
  return { length: L, height: H, flat: KIT.halfpipe.flat * scale, r: H };
}

/** Cross-section x(t) for the U: quarter circles of radius r on both sides of a flat bottom; runs along +Z. */
function pipeGeometry(s: PipeShape): { geo: THREE.BufferGeometry; verts: Float32Array; idx: Uint32Array } {
  const soup = new Soup();
  const N = 10;
  const prof: [number, number][] = [];
  const f = s.flat / 2;
  // left wall top → bottom, flat, right wall bottom → top (x = +left)
  for (let k = 0; k <= N; k++) {
    const a = (Math.PI / 2) * (1 - k / N);
    prof.push([f + s.r * Math.sin(a), s.r * (1 - Math.cos(a))]);
  }
  for (let k = 0; k <= N; k++) {
    const a = (Math.PI / 2) * (k / N);
    prof.push([-f - s.r * Math.sin(a), s.r * (1 - Math.cos(a))]);
  }
  const L = s.length;
  const segZ = Math.max(2, Math.round(L / 6));
  const verts: number[] = [];
  const idx: number[] = [];
  for (let j = 0; j < segZ; j++) {
    const z0 = (L * j) / segZ;
    const z1 = (L * (j + 1)) / segZ;
    for (let i = 0; i < prof.length - 1; i++) {
      const [xa, ya] = prof[i];
      const [xb, yb] = prof[i + 1];
      const hex = (i + j) % 2 ? 0xfff4e0 : 0xb8a6e8;
      // inner surface faces up / inward: winding seen from inside
      soup.quad([xa, ya, z0], [xb, yb, z0], [xb, yb, z1], [xa, ya, z1], i === 0 || i === prof.length - 2 ? 0xffd23a : hex);
      const b = verts.length / 3;
      verts.push(xa, ya, z0, xb, yb, z0, xb, yb, z1, xa, ya, z1);
      idx.push(b, b + 1, b + 2, b, b + 2, b + 3);
    }
  }
  // outer shell: sides, back of the walls, end caps
  const xo = f + s.r + 0.6;
  for (const sx of [1, -1]) {
    const x = sx * xo;
    const xi = sx * (f + s.r);
    const a = [x, 0, 0];
    const b = [x, s.height, 0];
    const c = [x, s.height, L];
    const d = [x, 0, L];
    if (sx > 0) soup.quad(d, c, b, a, 0x5cc8d6);
    else soup.quad(a, b, c, d, 0x5cc8d6);
    // deck on top of the wall
    if (sx > 0) soup.quad([xi, s.height, 0], [xi, s.height, L], [x, s.height, L], [x, s.height, 0], 0x3a3f4e);
    else soup.quad([x, s.height, 0], [x, s.height, L], [xi, s.height, L], [xi, s.height, 0], 0x3a3f4e);
  }
  // end caps (walls' cross-section filled to the outer shell)
  for (const z of [0, L]) {
    for (let i = 0; i < prof.length - 1; i++) {
      const [xa, ya] = prof[i];
      const [xb, yb] = prof[i + 1];
      const ox = xa > 0 ? xo : -xo;
      if (Math.abs(xa) < f + 0.01 && Math.abs(xb) < f + 0.01) continue;
      const a = [xa, ya, z];
      const b = [xb, yb, z];
      const c = [ox, yb, z];
      const d = [ox, ya, z];
      if (z === 0) soup.quad(a, d, c, b, 0x5cc8d6);
      else soup.quad(a, b, c, d, 0x5cc8d6);
    }
  }
  return { geo: soup.geometry(), verts: new Float32Array(verts), idx: new Uint32Array(idx) };
}

// ─────────────────────────────── the builder ───────────────────────────────
export class Statics {
  readonly list: StaticBuild[] = [];

  constructor(
    private readonly ctx: GameContext,
    private readonly mat: THREE.Material,
  ) {}

  private make(geo: THREE.BufferGeometry, at: THREE.Vector3, q: THREE.Quaternion, name: string, colliders: RAPIER.ColliderDesc[], half: THREE.Vector3, centre: THREE.Vector3): StaticBuild | null {
    const { ctx } = this;
    const body = ctx.physics.world.createRigidBody(R.RigidBodyDesc.fixed().setTranslation(at.x, at.y, at.z).setRotation({ x: q.x, y: q.y, z: q.z, w: q.w }));
    const cols: number[] = [];
    for (const d of colliders) {
      d.setFriction(1.0).setRestitution(0).setCollisionGroups(groups(G.WORLD, G.ALL));
      const c = ctx.physics.world.createCollider(d, body);
      ctx.physics.tag(c, { kind: 'road', material: 'concrete', data: name });
      cols.push(c.handle);
    }
    if (!cols.length) {
      ctx.physics.removeBody(body);
      geo.dispose();
      return null;
    }
    const mesh = new THREE.Mesh(geo, this.mat);
    mesh.position.copy(at);
    mesh.quaternion.copy(q);
    mesh.castShadow = !!ctx.quality.current.shadows;
    mesh.receiveShadow = true;
    mesh.name = name;
    mesh.userData.owner = 'contraptions';
    ctx.engine.scene.add(mesh);
    const sb: StaticBuild = { mesh, body, dmg: null, alive: true, cols, half: half.clone(), centre: centre.clone() };
    this.list.push(sb);
    return sb;
  }

  /** A ramp with its low lip at `at` (LOCAL ground point), rising along the frame's +Z. */
  ramp(v: ParamValues, scale: number, at: THREE.Vector3, q: THREE.Quaternion, onDestroyed: (s: StaticBuild) => void): StaticBuild | null {
    const s = rampShape(v, scale);
    const base = -0.4 * Math.max(1, scale);
    const geo = rampGeometry(s, base);
    const w = s.width / 2;
    const cols: RAPIER.ColliderDesc[] = [];
    const pts = s.pts;
    for (let i = 0; i < pts.length - 1; i++) {
      const [za, ya] = pts[i];
      const [zb, yb] = pts[i + 1];
      const hull = new Float32Array([-w, base, za, w, base, za, -w, ya, za, w, ya, za, -w, yb, zb, w, yb, zb, -w, base, zb, w, base, zb]);
      const d = R.ColliderDesc.convexHull(hull);
      if (d) cols.push(d);
    }
    const half = new THREE.Vector3(w, s.height / 2 + 0.2, s.length / 2);
    const centre = new THREE.Vector3(0, s.height / 2, s.length / 2);
    const sb = this.make(geo, at, q, `kit.ramp.${(v.kind as string) || 'kicker'}`, cols, half, centre);
    if (!sb) return null;
    this.registerStructure(sb, Math.max(400, s.width * s.length * s.height * 3), onDestroyed);
    return sb;
  }

  loop(v: ParamValues, scale: number, at: THREE.Vector3, q: THREE.Quaternion): { sb: StaticBuild; shape: LoopShape } | null {
    const shape = loopShape(v, scale);
    const segs = Math.max(32, Math.min(96, Math.round(shape.radius * 3)));
    const { geo, verts, idx } = loopGeometry(shape, segs);
    const d = R.ColliderDesc.trimesh(verts, idx);
    const half = new THREE.Vector3(shape.width / 2 + shape.shift / 2 + 1, shape.radius + 0.5, shape.radius + 0.5);
    const centre = new THREE.Vector3(shape.shift / 2, shape.radius, 0);
    const sb = this.make(geo, at, q, 'kit.loop', d ? [d] : [], half, centre);
    return sb ? { sb, shape } : null;
  }

  halfpipe(v: ParamValues, scale: number, at: THREE.Vector3, q: THREE.Quaternion): { sb: StaticBuild; shape: PipeShape } | null {
    const shape = pipeShape(v, scale);
    const { geo, verts, idx } = pipeGeometry(shape);
    const d = R.ColliderDesc.trimesh(verts, idx);
    const halfW = shape.flat / 2 + shape.r + 0.6;
    const half = new THREE.Vector3(halfW, shape.height / 2, shape.length / 2);
    const centre = new THREE.Vector3(0, shape.height / 2, shape.length / 2);
    const sb = this.make(geo, at, q, 'kit.halfpipe', d ? [d] : [], half, centre);
    return sb ? { sb, shape } : null;
  }

  private registerStructure(sb: StaticBuild, hp: number, onDestroyed: (s: StaticBuild) => void): void {
    const dmg = this.ctx.damage;
    if (!dmg) return;
    try {
      _p.copy(sb.centre).applyQuaternion(sb.mesh.quaternion).add(sb.mesh.position);
      const yaw = yawOf(sb.mesh.quaternion);
      sb.dmg = dmg.register({
        kind: 'structure', material: 'wood', center: _p, half: sb.half, yaw, hp, owner: sb, colliders: sb.cols,
        onHit: () => undefined,
        onDestroyed: () => onDestroyed(sb),
      });
    } catch (err) {
      console.warn('[kit] ramp damage registration failed', err);
    }
  }

  /** Move a build (editor drags): fixed body + mesh + D01 pose. */
  pose(sb: StaticBuild, at: THREE.Vector3, q: THREE.Quaternion): void {
    if (!sb.alive) return;
    sb.mesh.position.copy(at);
    sb.mesh.quaternion.copy(q);
    sb.mesh.updateMatrixWorld();
    if (sb.body.isValid()) {
      _rv.x = at.x;
      _rv.y = at.y;
      _rv.z = at.z;
      sb.body.setTranslation(_rv, false);
      sb.body.setRotation(q, false);
    }
    _p.copy(sb.centre).applyQuaternion(q).add(at);
    sb.dmg?.setPose(_p, yawOf(q));
  }

  remove(sb: StaticBuild): void {
    if (!sb.alive) return;
    sb.alive = false;
    try {
      sb.dmg?.unregister();
    } catch {
      /* gone */
    }
    sb.dmg = null;
    this.ctx.physics.removeBody(sb.body);
    sb.mesh.removeFromParent();
    sb.mesh.geometry.dispose();
    const i = this.list.indexOf(sb);
    if (i >= 0) this.list.splice(i, 1);
  }

  clear(): void {
    for (let i = this.list.length - 1; i >= 0; i--) this.remove(this.list[i]);
  }
}

export function yawOf(q: THREE.Quaternion): number {
  return Math.atan2(2 * (q.w * q.y + q.x * q.z), 1 - 2 * (q.y * q.y + q.x * q.x));
}
