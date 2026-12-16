import * as THREE from 'three';
import { cityCrownGeo } from '../../terrain/titans/city';
import { trunkRadius, TRUNK_TOP, type TitanLayout, type TitanSite } from '../../terrain/titans/gen';
import { blobGeo, Geo, segmentGeo, trunkGeo } from '../../terrain/titans/mesh';

/**
 * B16 · The instanced far and mid bands: every titan beyond the near model, in at most 4 draw calls per band
 * (trunks, limb / root segments, leaf clusters, city crowns), all with the true per-titan layout (the far band keeps
 * the 4 longest limbs and the 6 biggest clusters), so a titan never changes shape between bands, only tessellation.
 * Instance matrices are LOCAL (rebuilt on every band change; between rebuilds core's origin shift moves the meshes).
 * Fallen titans are drawn lying (`fall` matrix pre-multiplied).
 */

export interface BandTitan {
  site: TitanSite;
  layout: TitanLayout;
  /** Ground height at the trunk (m). */
  baseY: number;
  /** Rest → current pose about the base (null = standing). */
  fall: THREE.Matrix4 | null;
  /** Per-titan bark / leaf tints. */
  tint: THREE.Color;
  leafTint: THREE.Color;
  /** Snapped limb indices (not drawn on the tree). */
  snapped: ReadonlySet<number>;
  /** D03 cut: the stump's height (m; Infinity / absent = whole) and the cut-off top's pose about the base (null = not drawn). */
  cutY?: number;
  top?: THREE.Matrix4 | null;
}

const X = new THREE.Vector3(1, 0, 0);
const _m = new THREE.Matrix4();
const _b = new THREE.Matrix4();
const _bt = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _v = new THREE.Vector3();
const WHITE = new THREE.Color(1, 1, 1);
const CITY = new THREE.Color(1, 0.97, 0.92);

/**
 * One band = ONE BatchedMesh (1 draw call): the four unit geometries (trunk, limb / root segment, leaf cluster, city
 * crown) and a fixed pool of instances re-pointed with setGeometryIdAt on every rewrite. No per-object culling or
 * sorting: a static band costs nothing per frame.
 */
class Band {
  readonly mesh: THREE.BatchedMesh;
  private readonly geo: number[] = [];
  private n = 0;
  private prevN = 0;
  /** Instances per part this rewrite (state / debug). */
  readonly counts = [0, 0, 0, 0];

  constructor(scene: THREE.Scene, material: THREE.Material, readonly lod: 1 | 2, readonly cap: number, name: string) {
    const geos = [unitTrunk(lod), unitSeg(lod), unitBlob(lod), cityCrownGeo(lod === 1 ? 0 : 1)];
    let nv = 0;
    let ni = 0;
    for (const g of geos) {
      nv += g.getAttribute('position').count;
      ni += g.getIndex()!.count;
    }
    const mesh = new THREE.BatchedMesh(cap, nv, ni, material);
    for (const g of geos) {
      this.geo.push(mesh.addGeometry(g));
      g.dispose();
    }
    for (let i = 0; i < cap; i++) {
      const id = mesh.addInstance(this.geo[0]);
      mesh.setColorAt(id, WHITE);
      mesh.setVisibleAt(id, false);
    }
    mesh.perObjectFrustumCulled = false;
    mesh.sortObjects = false;
    mesh.frustumCulled = false;
    mesh.castShadow = false;
    mesh.receiveShadow = lod === 1;
    mesh.visible = false;
    mesh.name = `titans.${name}`;
    mesh.userData.owner = 'titans';
    scene.add(mesh);
    this.mesh = mesh;
  }

  begin(): void {
    this.n = 0;
    this.counts.fill(0);
    this.mesh.position.set(0, 0, 0);
    this.mesh.updateMatrix();
  }

  push(k: number, m: THREE.Matrix4, c: THREE.Color): void {
    if (this.n >= this.cap) return;
    const id = this.n++;
    const mesh = this.mesh;
    mesh.setGeometryIdAt(id, this.geo[k]);
    mesh.setMatrixAt(id, m);
    mesh.setColorAt(id, c);
    if (id >= this.prevN) mesh.setVisibleAt(id, true);
    this.counts[k]++;
  }

  end(): void {
    for (let id = this.n; id < this.prevN; id++) this.mesh.setVisibleAt(id, false);
    this.prevN = this.n;
    this.mesh.visible = this.n > 0;
  }

  get shown(): number {
    return this.n;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.dispose();
  }
}

function unitTrunk(lod: 1 | 2): THREE.BufferGeometry {
  const g = new Geo();
  // unit titan (H = 1): R0 = 0.045, no roots (the bands draw them as segments)
  trunkGeo(g, 1, 0.045, [], lod === 1 ? 16 : 7, lod === 1 ? 14 : 6, 7);
  return g.toGeometry();
}

function unitSeg(lod: 1 | 2): THREE.BufferGeometry {
  const g = new Geo();
  segmentGeo(g, lod === 1 ? 7 : 4);
  return g.toGeometry();
}

function unitBlob(lod: 1 | 2): THREE.BufferGeometry {
  const g = new Geo();
  blobGeo(g, { x: 0, y: 0, z: 0, r: 1, limb: 0, sy: 1 }, 1, lod === 1 ? 1 : 0, 3);
  return g.toGeometry();
}

/** Segment from a to b (base-relative), radius r → matrix (into _m), then the titan's base / fall transform. */
function segMatrix(ax: number, ay: number, az: number, bx: number, by: number, bz: number, r: number, base: THREE.Matrix4): THREE.Matrix4 {
  _v.set(bx - ax, by - ay, bz - az);
  const L = _v.length();
  if (L < 1e-3) _v.set(1, 0, 0);
  _q.setFromUnitVectors(X, _v.normalize());
  _p.set(ax, ay, az);
  _s.set(Math.max(L, 1e-3), r, r);
  _m.compose(_p, _q, _s);
  return _m.premultiply(base);
}

export class TitanBands {
  readonly mid: Band;
  readonly far: Band;
  private readonly order: number[] = [];

  constructor(scene: THREE.Scene, material: THREE.Material) {
    // instance pools: mid ≤ 48 titans (trunk + 2 segments per limb and root + every cluster + city decks), far ≤ 320
    this.mid = new Band(scene, material, 1, 48 * 82, 'mid');
    this.far = new Band(scene, material, 2, 320 * 14, 'far');
  }

  /** Rewrite both bands (LOCAL instance matrices: abs − offset). */
  write(mid: readonly BandTitan[], far: readonly BandTitan[], ox: number, oz: number): void {
    this.mid.begin();
    for (const t of mid) this.add(this.mid, t, ox, oz, true);
    this.mid.end();
    this.far.begin();
    for (const t of far) this.add(this.far, t, ox, oz, false);
    this.far.end();
  }

  private add(b: Band, t: BandTitan, ox: number, oz: number, full: boolean): void {
    const s = t.site;
    const L = t.layout;
    const H = s.H;
    // base transform: LOCAL base position (× the fallen pose about the base)
    _b.makeTranslation(s.ax - ox, t.baseY, s.az - oz);
    if (t.fall) _b.multiply(t.fall);
    // D03 cut: the stump stands to cutY, what was above lies where it fell (`top` about the base; null = not drawn)
    const cutY = t.cutY ?? Infinity;
    const cut = cutY < TRUNK_TOP * H;
    if (cut && t.top) _bt.copy(_b).multiply(t.top);
    const at = (y: number): THREE.Matrix4 | null => (cut && y >= cutY ? (t.top ? _bt : null) : _b);
    if (!cut) {
      // trunk: unit titan scaled by H, rotated by the site yaw
      _q.setFromAxisAngle(_v.set(0, 1, 0), s.yaw);
      _m.compose(_p.set(0, 0, 0), _q, _s.set(H, H, H)).premultiply(_b);
      b.push(0, _m, t.tint);
    } else {
      // the stump and the lying top as two tapered segments (the flare reads through the roots)
      b.push(1, segMatrix(0, -0.03 * H, 0, 0, cutY, 0, s.R0 * 0.85, _b), t.tint);
      if (t.top) b.push(1, segMatrix(0, cutY, 0, 0, TRUNK_TOP * H, 0, trunkRadius(s.R0, H, cutY), _bt), t.tint);
    }
    // limbs
    const limbs = L.limbs;
    if (full) {
      for (let i = 0; i < limbs.length; i++) {
        if (t.snapped.has(i)) continue;
        const l = limbs[i];
        const lb = at(l.y);
        if (!lb) continue;
        b.push(1, segMatrix(l.p0[0], l.p0[1], l.p0[2], l.p1[0], l.p1[1], l.p1[2], l.r0, lb), t.tint);
        b.push(1, segMatrix(l.p1[0], l.p1[1], l.p1[2], l.p2[0], l.p2[1], l.p2[2], l.r1, lb), t.tint);
      }
      // roots: out from the trunk at the attach height, then down into the ground
      for (const r of L.roots) {
        const dx = Math.sin(r.az), dz = Math.cos(r.az);
        const tr = trunkRadius(s.R0, H, r.ya);
        const mx = tr + 0.45 * (r.reach - tr);
        b.push(1, segMatrix(dx * tr * 0.6, r.ya, dz * tr * 0.6, dx * mx, r.ya * 0.9, dz * mx, r.r * 1.4, _b), t.tint);
        b.push(1, segMatrix(dx * mx, r.ya * 0.9, dz * mx, dx * r.reach, -0.02 * H, dz * r.reach, r.r * 1.15, _b), t.tint);
      }
    } else {
      // the 4 longest limbs, one segment each
      const ord = this.order;
      ord.length = 0;
      for (let i = 0; i < limbs.length; i++) if (!t.snapped.has(i)) ord.push(i);
      ord.sort((a, c) => limbs[c].len - limbs[a].len);
      for (let k = 0; k < Math.min(4, ord.length); k++) {
        const l = limbs[ord[k]];
        const lb = at(l.y);
        if (lb) b.push(1, segMatrix(l.p0[0], l.p0[1], l.p0[2], l.p2[0], l.p2[1], l.p2[2], l.r0 * 0.85, lb), t.tint);
      }
    }
    // leaf clusters (far: the 6 biggest)
    const blobs = L.blobs;
    let shown = 0;
    const sixthR = full ? 0 : sixth(blobs);
    for (let i = 0; i < blobs.length; i++) {
      const c = blobs[i];
      if (c.limb >= 0 && t.snapped.has(c.limb)) continue;
      if (!full && (c.r < sixthR || shown >= 6)) continue;
      const cb = at(c.limb >= 0 ? limbs[c.limb].y : c.y);
      if (!cb) continue;
      shown++;
      _m.compose(_p.set(c.x, c.y, c.z), _q.identity(), _s.set(c.r, c.r * c.sy, c.r)).premultiply(cb);
      b.push(2, _m, t.leafTint);
    }
    // city crowns on the ring decks
    for (const d of L.decks) {
      if (d.kind !== 'ring' || (cut && d.y >= cutY)) continue; // a cut top's city fell off on the way down
      _q.setFromAxisAngle(_v.set(0, 1, 0), s.yaw);
      _m.compose(_p.set(0, d.y, 0), _q, _s.set(d.r, d.r, d.r)).premultiply(_b);
      b.push(3, _m, CITY);
    }
  }

  dispose(): void {
    this.mid.dispose();
    this.far.dispose();
  }
}

/** The 6th biggest cluster radius (the far band's cut). */
function sixth(blobs: readonly { r: number }[]): number {
  if (blobs.length <= 6) return 0;
  const rs = SORT;
  rs.length = 0;
  for (const b of blobs) rs.push(b.r);
  rs.sort((a, b) => b - a);
  return rs[5];
}
const SORT: number[] = [];
