import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { G, groups, RAPIER as R } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { Geo, KIND_BARK, KIND_PLAIN } from '../../terrain/titans/mesh';
import { ROAD, type RoadPath } from '../../terrain/titans/road';
import { len2 } from '../../core/math';

// B16-b: the pure path lives in src/terrain/titans/road.ts (worker-safe: the R01 spur source reads its foot)
export { ROAD, roadDistance, roadPath, trunkEnvelope, type RoadPath } from '../../terrain/titans/road';

/**
 * B16 · The spiral road (city titans): a 12 m helix ramp around the trunk from the forest floor to the lowest ring
 * deck at a 12 % grade, banked 4° toward the trunk, bark guardrails, lamps every 48 m, brackets into the bark. It
 * starts with a ramp up the gap between two root ridges, circles the trunk just outside its buttress flare (passing
 * through the roots like tunnels), flares out in the last 1.4 turns to clear the deck's rim and rolls onto the deck.
 * Path in the titan frame (relative to the base, world axes); 300 m chunks within ~450 m of the focus get a mesh
 * (ONE merged mesh, 1 draw call) and a trimesh collider. B16-b: the R01 road network's spur ends at the ramp's foot
 * (src/terrain/titans/spurs.ts). TODO(R02): the `spiral` road style.
 */

const ASPHALT = 0x3e3e40;
const SHOULDER = 0x6a4a32;
const LINE = 0xe8e0c8;
const UNDER = 0x4a3a2a;
const LAMP = 0xffd08a;

/** The live road of one near titan: chunk meshes (merged) + trimesh colliders near the focus. */
export class SpiralRoad {
  private mesh: THREE.Mesh | null = null;
  private body: RAPIER.RigidBody | null = null;
  private chunks = new Map<number, { geo: Geo; col: RAPIER.Collider | null }>();
  private want = new Set<number>();
  private t = 0;
  /** Off while the titan falls (no colliders; the mesh follows the pose). */
  private frozen = false;
  /** D03 cut: no road above this height (titan frame): it fell with the top, the stump's road ends in the air. */
  private maxY = Infinity;

  constructor(private ctx: GameContext, private material: THREE.Material, readonly path: RoadPath) {}

  get chunkCount(): number {
    return Math.ceil(this.path.n / ROAD.chunk);
  }

  /** The foot of the road (titan frame) + its heading (deg, 0 = north): `spiral go`. */
  foot(out: THREE.Vector3): number {
    const P = this.path;
    out.set(P.px[0], P.py[0], P.pz[0]);
    const dx = P.px[1] - P.px[0], dz = P.pz[1] - P.pz[0];
    return (((Math.atan2(dx, -dz) * 180) / Math.PI) + 360) % 360;
  }

  /** Per frame (cheap): every 0.3 s pick the chunks near the focus (titan frame), build ≤ 2 new ones. */
  update(dt: number, fx: number, fy: number, fz: number, base: THREE.Vector3, pose: THREE.Matrix4 | null): void {
    if (!this.mesh) this.init(base);
    const mesh = this.mesh!;
    if (pose) {
      mesh.matrixAutoUpdate = false;
      mesh.matrix.makeTranslation(base.x, base.y, base.z).multiply(pose);
      mesh.matrixWorldNeedsUpdate = true;
    } else {
      mesh.matrixAutoUpdate = true;
      mesh.position.copy(base);
    }
    this.t -= dt;
    if (this.t > 0) return;
    this.t = 0.3;
    const P = this.path;
    const C = ROAD.chunk;
    const want = this.want;
    want.clear();
    const R2 = 380 * 380;
    for (let c = 0; c * C < P.n; c++) {
      const i0 = c * C, i1 = Math.min(P.n - 1, i0 + C);
      if (P.py[i1] > this.maxY) break; // the path only climbs
      const im = (i0 + i1) >> 1;
      const dx = P.px[im] - fx, dy = P.py[im] - fy, dz = P.pz[im] - fz;
      if (dx * dx + dy * dy + dz * dz < R2) want.add(c);
    }
    let changed = false;
    for (const [c, ch] of this.chunks) {
      if (want.has(c)) continue;
      if (ch.col?.isValid()) this.ctx.physics.world.removeCollider(ch.col, false);
      this.chunks.delete(c);
      changed = true;
    }
    let made = 0;
    for (const c of want) {
      if (this.chunks.has(c) || made >= 2) continue;
      this.chunks.set(c, { geo: chunkGeo(P, c), col: this.frozen ? null : this.chunkCollider(c) });
      made++;
      changed = true;
    }
    if (changed) this.rebuildMesh();
  }

  private init(base: THREE.Vector3): void {
    const m = new THREE.Mesh(new THREE.BufferGeometry(), this.material);
    m.name = 'titans.spiralRoad';
    m.userData.owner = 'titans';
    m.frustumCulled = false;
    m.receiveShadow = true;
    m.position.copy(base);
    this.ctx.engine.scene.add(m);
    this.mesh = m;
    this.body = this.ctx.physics.world.createRigidBody(R.RigidBodyDesc.fixed().setTranslation(base.x, base.y, base.z));
  }

  private rebuildMesh(): void {
    const mesh = this.mesh;
    if (!mesh) return;
    const all = new Geo();
    for (const c of [...this.chunks.keys()].sort((a, b) => a - b)) all.merge(this.chunks.get(c)!.geo);
    mesh.geometry.dispose();
    mesh.geometry = all.count ? all.toGeometry() : new THREE.BufferGeometry();
    mesh.visible = all.count > 0;
  }

  private chunkCollider(c: number): RAPIER.Collider | null {
    const body = this.body;
    if (!body) return null;
    const P = this.path;
    const C = ROAD.chunk;
    const i0 = c * C, i1 = Math.min(P.n - 1, i0 + C);
    const W2 = ROAD.width / 2;
    const bank = Math.sin(ROAD.bankRad) * W2;
    const v: number[] = [];
    const idx: number[] = [];
    for (let i = i0; i <= i1; i++) {
      const x = P.px[i], y = P.py[i], z = P.pz[i], lx = P.lx[i], lz = P.lz[i];
      // inner rail top, inner edge, outer edge, outer rail top
      v.push(x - lx * W2, y - bank + ROAD.rail, z - lz * W2);
      v.push(x - lx * W2, y - bank, z - lz * W2);
      v.push(x + lx * W2, y + bank, z + lz * W2);
      v.push(x + lx * W2, y + bank + ROAD.rail, z + lz * W2);
    }
    for (let i = 0; i < i1 - i0; i++) {
      const a = i * 4, b = a + 4;
      for (let k = 0; k < 3; k++) idx.push(a + k, b + k, b + k + 1, a + k, b + k + 1, a + k + 1);
    }
    const desc = R.ColliderDesc.trimesh(new Float32Array(v), new Uint32Array(idx), R.TriMeshFlags.FIX_INTERNAL_EDGES);
    desc.setCollisionGroups(groups(G.WORLD, G.ALL)).setFriction(1.0);
    const col = this.ctx.physics.world.createCollider(desc, body);
    this.ctx.physics.tag(col, { kind: 'road', material: 'asphalt' });
    return col;
  }

  /** The titan starts falling: colliders off, the mesh follows the trunk's pose from now on. */
  freeze(): void {
    this.frozen = true;
    for (const ch of this.chunks.values()) {
      if (ch.col?.isValid()) this.ctx.physics.world.removeCollider(ch.col, false);
      ch.col = null;
    }
  }

  /** The trunk was cut at `y` (titan frame; Infinity = whole again): the chunks above go at the next refresh. */
  cutAbove(y: number): void {
    if (y === this.maxY) return;
    this.maxY = y;
    this.t = 0;
  }

  /** Standing again (restore). */
  thaw(): void {
    this.frozen = false;
    for (const [c, ch] of this.chunks) if (!ch.col) ch.col = this.chunkCollider(c);
  }

  dispose(): void {
    const w = this.ctx.physics.world;
    if (this.body?.isValid()) w.removeRigidBody(this.body);
    this.body = null;
    this.chunks.clear();
    if (this.mesh) {
      this.mesh.removeFromParent();
      this.mesh.geometry.dispose();
      this.mesh = null;
    }
  }
}

/** One 300 m chunk of road: shoulders, lane, edge lines, rails, underside, lamps, brackets (titan frame). */
function chunkGeo(P: RoadPath, c: number): Geo {
  const g = new Geo();
  const C = ROAD.chunk;
  const i0 = c * C, i1 = Math.min(P.n - 1, i0 + C);
  const W2 = ROAD.width / 2;
  const bank = Math.sin(ROAD.bankRad);
  // cross-section offsets (lateral m) and colours: shoulder | line | lane | line | shoulder, rails, underside
  const X = [-W2, -W2 + 1.4, -W2 + 1.7, W2 - 1.7, W2 - 1.4, W2];
  const COL = [SHOULDER, LINE, ASPHALT, LINE, SHOULDER];
  const col = new THREE.Color();
  const row = (i: number, off: number, up: number, out: number[]) => {
    out.push(P.px[i] + P.lx[i] * off, P.py[i] + bank * off + up, P.pz[i] + P.lz[i] * off);
  };
  const tmp: number[] = [];
  for (let s = 0; s < X.length - 1; s++) {
    const base = g.count;
    col.setHex(COL[s]);
    for (let i = i0; i <= i1; i++) {
      tmp.length = 0;
      row(i, X[s], 0.02, tmp);
      row(i, X[s + 1], 0.02, tmp);
      g.vert(tmp[0], tmp[1], tmp[2], 0, 1, 0, col, 0, KIND_PLAIN);
      g.vert(tmp[3], tmp[4], tmp[5], 0, 1, 0, col, 0, KIND_PLAIN);
    }
    for (let i = 0; i < i1 - i0; i++) {
      const a = base + i * 2;
      g.quad(a, a + 1, a + 3, a + 2);
    }
  }
  // rails (bark walls) on both edges and the underside
  const wall = (off: number, sign: number, h0: number, h1: number, color: number, kind: number) => {
    const base = g.count;
    col.setHex(color);
    for (let i = i0; i <= i1; i++) {
      tmp.length = 0;
      row(i, off, h0, tmp);
      row(i, off, h1, tmp);
      const nx = P.lx[i] * sign, nz = P.lz[i] * sign;
      g.vert(tmp[0], tmp[1], tmp[2], nx, 0, nz, col, 0, kind, i * 0.3, h0);
      g.vert(tmp[3], tmp[4], tmp[5], nx, 0, nz, col, 0, kind, i * 0.3, h1);
    }
    for (let i = 0; i < i1 - i0; i++) {
      const a = base + i * 2;
      if (sign > 0) g.quad(a, a + 2, a + 3, a + 1);
      else g.quad(a, a + 1, a + 3, a + 2);
    }
  };
  wall(W2, 1, -1.6, ROAD.rail, 0x5a3e2a, KIND_BARK);
  wall(-W2, -1, -1.6, ROAD.rail, 0x5a3e2a, KIND_BARK);
  wall(W2 - 0.5, -1, 0, ROAD.rail, 0x6a4a32, KIND_BARK);
  wall(-W2 + 0.5, 1, 0, ROAD.rail, 0x6a4a32, KIND_BARK);
  {
    const base = g.count;
    col.setHex(UNDER);
    for (let i = i0; i <= i1; i++) {
      tmp.length = 0;
      row(i, -W2, -1.6, tmp);
      row(i, W2, -1.6, tmp);
      g.vert(tmp[0], tmp[1], tmp[2], 0, -1, 0, col, 0, KIND_PLAIN);
      g.vert(tmp[3], tmp[4], tmp[5], 0, -1, 0, col, 0, KIND_PLAIN);
    }
    for (let i = 0; i < i1 - i0; i++) {
      const a = base + i * 2;
      g.quad(a, a + 2, a + 3, a + 1);
    }
  }
  // lamps on the outer rail every 48 m, brackets into the bark every 60 m (helix only)
  for (let i = i0; i <= i1; i++) {
    if (i % 8 === 0) {
      tmp.length = 0;
      row(i, W2 - 0.3, ROAD.rail + 1.6, tmp);
      g.box(tmp[0], tmp[1], tmp[2], 0.45, 0.45, 0.45, 0, LAMP, KIND_PLAIN, 1);
      tmp.length = 0;
      row(i, W2 - 0.3, ROAD.rail, tmp);
      g.box(tmp[0], tmp[1] + 0.6, tmp[2], 0.12, 0.6, 0.12, 0, 0xf4eee2, KIND_PLAIN);
    }
    if (i % 10 === 5 && P.tr[i] > 0) {
      const r = P.tr[i] * 0.97;
      const rr = len2(P.px[i], P.pz[i]) || 1;
      const ux = P.px[i] / rr, uz = P.pz[i] / rr;
      g.tube([[P.px[i], P.py[i] - 1.6, P.pz[i]], [ux * r, P.py[i] - 22, uz * r]], 5, () => 1.6, (_a, _b, out) => out.setHex(0x5a3e2a), KIND_BARK, 3);
    }
  }
  return g;
}
