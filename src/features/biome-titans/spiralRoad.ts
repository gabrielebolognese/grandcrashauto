import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { CONFIG } from '../../config';
import { G, groups, RAPIER as R } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { baseHeight } from '../../terrain/gen/height';
import { rootAzimuth, trunkRadius, type TitanLayout, type TitanSite } from '../../terrain/titans/gen';
import { Geo, KIND_BARK, KIND_PLAIN } from '../../terrain/titans/mesh';

/**
 * B16 · The spiral road (city titans): a 12 m helix ramp around the trunk from the forest floor to the lowest ring
 * deck at a 12 % grade, banked 4° toward the trunk, bark guardrails, lamps every 48 m, brackets into the bark. It
 * starts with a ramp up the gap between two root ridges, circles the trunk just outside its buttress flare (passing
 * through the roots like tunnels), flares out in the last 1.4 turns to clear the deck's rim and rolls onto the deck.
 * Path in the titan frame (relative to the base, world axes); 300 m chunks within ~450 m of the focus get a mesh
 * (ONE merged mesh, 1 draw call) and a trimesh collider. TODO(R01/R02): a road-network spur to the foot + the
 * `spiral` road style.
 */

export const ROAD = { width: 12, grade: 0.12, bankRad: (4 * Math.PI) / 180, step: 6, chunk: 50, rail: 1.1 };

const ASPHALT = 0x3e3e40;
const SHOULDER = 0x6a4a32;
const LINE = 0xe8e0c8;
const UNDER = 0x4a3a2a;
const LAMP = 0xffd08a;

export interface RoadPath {
  n: number;
  /** Centre (titan frame). */
  px: Float32Array;
  py: Float32Array;
  pz: Float32Array;
  /** Horizontal lateral unit (outward / right of travel). */
  lx: Float32Array;
  lz: Float32Array;
  /** Trunk envelope radius at each point (brackets), 0 on the ramp. */
  tr: Float32Array;
  /** Index where the helix starts (after the ramp) and where the deck bridge starts. */
  helix0: number;
  bridge0: number;
  /** Deck reached (index into layout.decks). */
  deck: number;
}

/** The trunk + buttress flare envelope (m) at height y. */
export function trunkEnvelope(site: TitanSite, y: number): number {
  return trunkRadius(site.R0, site.H, y) * (1 + 0.42 * Math.exp(-Math.max(0, y) / (0.035 * site.H))) * 1.08 + 2;
}

/** Build the road path of a city titan (null when it has no ring deck). Probes the terrain ~120 times. */
export function roadPath(site: TitanSite, L: TitanLayout, baseY: number): RoadPath | null {
  let di = -1;
  for (let k = 0; k < L.decks.length; k++) if (L.decks[k].kind === 'ring' && (di < 0 || L.decks[k].y < L.decks[di].y)) di = k;
  if (di < 0) return null;
  const deck = L.decks[di];
  const seed = CONFIG.game.seed;
  const W2 = ROAD.width / 2;
  const ground = (x: number, z: number) => {
    try {
      return baseHeight(site.ax + x, site.az + z, seed) - baseY;
    } catch {
      return 0;
    }
  };
  // the helix starts above whatever ground rings the trunk (root ridges, the mound)
  const rho0 = trunkEnvelope(site, 0) + W2 + 2;
  let y0 = 0;
  for (let k = 0; k < 48; k++) {
    const a = (k / 48) * Math.PI * 2;
    y0 = Math.max(y0, ground(Math.sin(a) * rho0, Math.cos(a) * rho0));
  }
  y0 += 6;
  const rhoAt = (y: number) => trunkEnvelope(site, y) + W2 + 2;
  // foot azimuth: the middle of the gap between roots 0 and 1
  const n = L.roots.length || 6;
  const phi0 = (rootAzimuth(site, 0, n) + rootAzimuth(site, 1, n)) / 2;
  const pts: number[] = []; // x, y, z, trunk envelope
  // 1. the ramp up the root gap: radial, from where its 12 % line meets the ground, ending in a turn onto the helix
  const sx = Math.sin(phi0), sz = Math.cos(phi0);
  const turnR = 40;
  const ramp: number[] = [];
  for (let d = rhoAt(y0) + turnR; d < rhoAt(y0) + turnR + 2500; d += ROAD.step) {
    const yl = y0 - ROAD.grade * (d - rhoAt(y0) - turnR) - turnR * 0.6 * ROAD.grade;
    const g = ground(sx * d, sz * d) + 0.6;
    ramp.push(sx * d, Math.max(yl, g), sz * d);
    if (yl <= g) break;
  }
  for (let k = ramp.length - 3; k >= 0; k -= 3) pts.push(ramp[k], ramp[k + 1], ramp[k + 2], 0);
  // the turn: a quadratic curve from the radial line into the helix tangent
  const r0 = rhoAt(y0);
  const phiB = phi0 + turnR / r0;
  const A = [sx * (r0 + turnR), sz * (r0 + turnR)];
  const C = [sx * r0, sz * r0];
  const B = [Math.sin(phiB) * r0, Math.cos(phiB) * r0];
  const yA = y0 - turnR * 0.6 * ROAD.grade;
  for (let k = 1; k <= 8; k++) {
    const t = k / 8;
    const a = (1 - t) * (1 - t), b = 2 * t * (1 - t), c = t * t;
    pts.push(a * A[0] + b * C[0] + c * B[0], yA + (y0 - yA) * t, a * A[1] + b * C[1] + c * B[1], 0);
  }
  const helix0 = pts.length / 4;
  // 2. the helix, flaring out over its last 1.4 turns to clear the deck's rim, ending level with the deck top
  const yD = deck.y + 0.05;
  const rOut = deck.r + W2 + 4;
  const flare = 1.4 * Math.PI * 2 * rOut * ROAD.grade;
  let phi = phiB;
  let y = y0;
  for (let guard = 0; guard < 8000 && y < yD; guard++) {
    const rIn = rhoAt(y);
    const k = Math.min(1, Math.max(0, (y - (yD - flare)) / flare));
    const rho = rIn + (Math.max(rOut, rIn) - rIn) * k * k * (3 - 2 * k);
    pts.push(Math.sin(phi) * rho, y, Math.cos(phi) * rho, trunkEnvelope(site, y) / 1.08);
    phi += ROAD.step / rho;
    y = Math.min(yD, y + ROAD.grade * ROAD.step);
  }
  // 3. onto the deck: level, radially inward across the rim
  const bridge0 = pts.length / 4;
  for (let d = rOut; d >= deck.r - 14; d -= ROAD.step) pts.push(Math.sin(phi) * d, yD, Math.cos(phi) * d, 0);
  const N = pts.length / 4;
  const P: RoadPath = {
    n: N, px: new Float32Array(N), py: new Float32Array(N), pz: new Float32Array(N), lx: new Float32Array(N), lz: new Float32Array(N),
    tr: new Float32Array(N), helix0, bridge0, deck: di,
  };
  for (let i = 0; i < N; i++) {
    P.px[i] = pts[i * 4];
    P.py[i] = pts[i * 4 + 1];
    P.pz[i] = pts[i * 4 + 2];
    P.tr[i] = pts[i * 4 + 3];
  }
  // lateral = right of travel (outward on the helix: the helix runs with the trunk on its left)
  for (let i = 0; i < N; i++) {
    const a = Math.max(0, i - 1), b = Math.min(N - 1, i + 1);
    let tx = P.px[b] - P.px[a], tz = P.pz[b] - P.pz[a];
    const l = Math.hypot(tx, tz) || 1;
    tx /= l;
    tz /= l;
    // right of the direction (tx, tz) in this game's yaw convention: right = (−cos yaw, sin yaw) = (−tz, tx)
    P.lx[i] = -tz;
    P.lz[i] = tx;
  }
  // (φ grows along the helix: travel (cos φ, −sin φ), so "right" = (sin φ, cos φ) = outward, the trunk on the left;
  // every winding below assumes it)
  return P;
}

/** Distance (m) from a titan-frame point to the road centreline (coarse: every 2nd point), Infinity if far. */
export function roadDistance(P: RoadPath, x: number, y: number, z: number, within: number): number {
  let best = Infinity;
  const w2 = within * within;
  for (let i = 0; i < P.n; i += 2) {
    const dy = P.py[i] - y;
    if (dy > within || dy < -within) continue;
    const dx = P.px[i] - x, dz = P.pz[i] - z;
    const d2 = dx * dx + dy * dy + dz * dz;
    if (d2 < w2 && d2 < best) best = d2;
  }
  return Math.sqrt(best);
}

/** The live road of one near titan: chunk meshes (merged) + trimesh colliders near the focus. */
export class SpiralRoad {
  private mesh: THREE.Mesh | null = null;
  private body: RAPIER.RigidBody | null = null;
  private chunks = new Map<number, { geo: Geo; col: RAPIER.Collider | null }>();
  private want = new Set<number>();
  private t = 0;
  /** Off while the titan falls (no colliders; the mesh follows the pose). */
  private frozen = false;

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
      const rr = Math.hypot(P.px[i], P.pz[i]) || 1;
      const ux = P.px[i] / rr, uz = P.pz[i] / rr;
      g.tube([[P.px[i], P.py[i] - 1.6, P.pz[i]], [ux * r, P.py[i] - 22, uz * r]], 5, () => 1.6, (_a, _b, out) => out.setHex(0x5a3e2a), KIND_BARK, 3);
    }
  }
  return g;
}
