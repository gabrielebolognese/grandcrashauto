import * as THREE from 'three';
import { setUpdateRange } from '../../core/nogc';
import type { GameContext } from '../../game/contracts';
import { box, GeoBuilder, M } from '../../world/props/GeoBuilder';
import { railDrawDist, railLowTier, RAILS } from './config';
import { EARTH_HALF, EARTH_TOP, type Earthworks } from './demoLine';
import { railMesh } from './material';
import type { Track } from './Track';

/**
 * R03 · Drawing of the lines R03 owns. ONE `TrackDrawer` for every line (4 draw calls in all, whatever the number of
 * lines): 10 m track pieces as instances in three LODs — sleepers + rails + ballast within nearDist of the camera, a
 * cheap ballast + rail-top strip out to midDist, and 30 m ballast-only spans beyond — plus ONE merged earthworks mesh
 * for all lines, split in 320 m chunks whose triangles are listed in a dynamic index only when within the draw
 * distance. Phones / low tier draw only within `railDrawDist` (≈ the terrain fog). Viaduct girders + piers are
 * Viaducts.ts (D03).
 * Matrices + earth vertices are built once relative to ONE ANCHOR (the first line's first point, ABSOLUTE); the group
 * sits at anchor − origin every frame (noOriginShift), so origin shifts cost nothing. LOD lists refresh at ~4 Hz.
 * Broken rail segments (50 m) are drawn kinked: the pieces of a broken segment get a twisted matrix.
 * `TrackMesh` = one line's data (piece matrices, span matrices, earth chunks), drawn by the drawer.
 */

const PIECE = 10;
const GAUGE = 1.435;
const SLEEPERS = 16;
/** Pieces per far span / per earth chunk. */
const SPAN = 3;
const CHUNK = 32;
/** Instance caps (all lines together). */
const NEAR_CAP = 1200;
const MID_CAP = 6000;
const FAR_CAP = 2600;

function nearGeo(): THREE.BufferGeometry {
  const b = new GeoBuilder('prop', 0, 0);
  const L = PIECE + 0.06;
  // ballast (trapezoid prism, no ends)
  b.add(trapezoid(3.5, 5.2, -0.3, -0.9, L), 0x9a958c, { surf: 0, jitter: 0.08 }, M(0, 0, L / 2 - 0.03));
  for (let i = 0; i < SLEEPERS; i++) {
    const z = (i + 0.5) * (PIECE / SLEEPERS);
    b.add(box(2.5, 0.15, 0.24), 0xa8a196, { surf: 0, jitter: 0.06 }, M(0, -0.25, z));
  }
  for (const e of [-1, 1]) {
    const x = (e * GAUGE) / 2;
    b.add(box(0.075, 0.055, L), 0xc5c9cf, { surf: 2 }, M(x, -0.028, L / 2 - 0.03));
    b.add(box(0.022, 0.1, L), 0x6b625a, { surf: 2 }, M(x, -0.1, L / 2 - 0.03));
    b.add(box(0.14, 0.028, L), 0x5e564f, { surf: 2 }, M(x, -0.163, L / 2 - 0.03));
  }
  return b.build();
}

/** Mid LOD: ballast + the two rail TOPS (flat quads, 10 tris a piece). */
function midGeo(): THREE.BufferGeometry {
  const b = new GeoBuilder('prop', 0, 0);
  const L = PIECE + 0.06;
  b.add(trapezoid(3.5, 5.2, -0.22, -0.9, L), 0x8d877d, { surf: 0 }, M(0, 0, L / 2 - 0.03));
  for (const e of [-1, 1]) b.add(trapezoid(0.16, 0.16, -0.17, -0.17, L, true), 0xb7bbc1, { surf: 2 }, M((e * GAUGE) / 2, 0, L / 2 - 0.03));
  return b.build();
}

/** Far LOD: a ballast-only span (one piece scaled over SPAN pieces, 6 tris). */
function farGeo(): THREE.BufferGeometry {
  const b = new GeoBuilder('prop', 0, 0);
  const L = PIECE + 0.06;
  b.add(trapezoid(3.5, 5.2, -0.22, -0.9, L), 0x8f8a80, { surf: 0 }, M(0, 0, L / 2 - 0.03));
  return b.build();
}

/** Trapezoid prism along z (centred), top width wt at y0, bottom wb at y1; sides + top only (top only: `flat`). */
function trapezoid(wt: number, wb: number, y0: number, y1: number, len: number, flat = false): THREE.BufferGeometry {
  const t = wt / 2, w = wb / 2, h = len / 2;
  const pos: number[] = [];
  const quad = (a: number[], b2: number[], c: number[], d: number[]) => pos.push(...a, ...b2, ...c, ...a, ...c, ...d);
  // top (normal up): CCW seen from above with z forward
  quad([-t, y0, -h], [-t, y0, h], [t, y0, h], [t, y0, -h]);
  if (!flat) {
    // +x side
    quad([t, y0, -h], [t, y0, h], [w, y1, h], [w, y1, -h]);
    // −x side
    quad([-t, y0, h], [-t, y0, -h], [-w, y1, -h], [-w, y1, h]);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.computeVertexNormals();
  return g;
}

/** 16 floats src[a..] → dst[b..] (no subarray view garbage). */
function copy16(src: Float32Array, a: number, dst: Float32Array, b: number): void {
  for (let k = 0; k < 16; k++) dst[b + k] = src[a + k];
}

const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _x = new THREE.Vector3();
const _y = new THREE.Vector3();
const _z = new THREE.Vector3();
const _s = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();

/** One line's earthworks: non-indexed triangles (anchor-relative) + 320 m chunks. */
interface EarthPart {
  pos: Float32Array;
  nrm: Float32Array;
  col: Float32Array;
  /** Per chunk: first vertex (within this part), vertex count, ABSOLUTE centre x / z, radius. */
  cStart: Int32Array;
  cCount: Int32Array;
  cx: Float64Array;
  cz: Float64Array;
  cr: Float64Array;
}

export class TrackMesh {
  /** R03-b: pieces not drawn (on a fallen viaduct span). */
  readonly hidden: Uint8Array;
  /** Piece matrices relative to the drawer's anchor (16 floats each) + piece centres (ABSOLUTE x, z). */
  readonly mats: Float32Array;
  /** Far spans (piece i·SPAN … i·SPAN + SPAN), unkinked. */
  readonly spans: Float32Array;
  readonly nSpans: number;
  readonly cx: Float64Array;
  readonly cz: Float64Array;
  readonly count: number;
  earth: EarthPart;
  private brokenSeen = 0;
  private readonly ax: number;
  private readonly ay: number;
  private readonly az: number;

  constructor(private ctx: GameContext, readonly track: Track, private earthData: Earthworks | null, private drawer: TrackDrawer) {
    const T = track;
    const n = T.closed ? T.n : T.n - 1;
    this.count = n;
    drawer.anchorAt(T.px[0], T.py[0], T.pz[0]);
    this.ax = drawer.ax;
    this.ay = drawer.ay;
    this.az = drawer.az;
    this.mats = new Float32Array(n * 16);
    this.cx = new Float64Array(n);
    this.cz = new Float64Array(n);
    this.hidden = new Uint8Array(n);
    this.nSpans = Math.ceil(n / SPAN);
    this.spans = new Float32Array(this.nSpans * 16);
    for (let i = 0; i < n; i++) {
      this.cx[i] = (T.px[i] + T.px[T.idx(i + 1)]) / 2;
      this.cz[i] = (T.pz[i] + T.pz[T.idx(i + 1)]) / 2;
    }
    this.rebuildBroken();
    this.earth = this.earthGeo(earthData);
    drawer.add(this);
  }

  /**
   * The embankment: per piece a crown (EARTH_HALF each side, EARTH_TOP under the rails) and two slopes down to the
   * surveyed ground at their feet (+0.6 m buried). Anchor-relative, non-indexed, flat normals, grass on the crown →
   * earthy feet; split in CHUNK-piece chunks.
   */
  private earthGeo(e: Earthworks | null): EarthPart {
    const T = this.track;
    const n = this.count;
    const pos: number[] = [];
    const col: number[] = [];
    const cStart: number[] = [], cCount: number[] = [], ccx: number[] = [], ccz: number[] = [], ccr: number[] = [];
    const crown = new THREE.Color(0x9aa46c), slope = new THREE.Color(0x86a05e), foot = new THREE.Color(0x8a7a5c);
    const P = (i: number, side: number, out: THREE.Vector3, low: boolean) => {
      const a = T.idx(i - 1), b = T.idx(i + 1);
      let tx = T.px[b] - T.px[a], tz = T.pz[b] - T.pz[a];
      const l = Math.sqrt(tx * tx + tz * tz) || 1;
      tx /= l;
      tz /= l;
      const r = low ? (e ? e.reach[i] : EARTH_HALF + 2) : EARTH_HALF;
      const y = low ? (e ? (side > 0 ? e.sideL[i] : e.sideR[i]) : T.py[i] - 3) - 0.6 : T.py[i] - EARTH_TOP;
      return out.set(T.px[i] + side * tz * r - this.ax, y - this.ay, T.pz[i] - side * tx * r - this.az);
    };
    const a0 = new THREE.Vector3(), a1 = new THREE.Vector3(), b0 = new THREE.Vector3(), b1 = new THREE.Vector3();
    const push = (v: THREE.Vector3, c: THREE.Color, k: number) => {
      pos.push(v.x, v.y, v.z);
      col.push(c.r * k, c.g * k, c.b * k);
    };
    for (let c0 = 0; c0 < n; c0 += CHUNK) {
      const v0 = pos.length / 3;
      let sx = 0, sz = 0, cnt = 0;
      const c1 = Math.min(n, c0 + CHUNK);
      for (let i = c0; i < c1; i++) {
        sx += this.cx[i];
        sz += this.cz[i];
        cnt++;
        if (this.onBridge(T.cum[i])) continue;
        const j = T.idx(i + 1);
        const k = 0.93 + 0.07 * Math.sin(i * 7.31);
        // crown (normal up): left edge i, left j, right j, right i
        P(i, 1, a0, false);
        P(j, 1, a1, false);
        P(j, -1, b1, false);
        P(i, -1, b0, false);
        push(a0, crown, k); push(b1, crown, k); push(a1, crown, k);
        push(a0, crown, k); push(b0, crown, k); push(b1, crown, k);
        // the two slopes: crown edge → foot
        for (const side of [1, -1]) {
          P(i, side, a0, false);
          P(j, side, a1, false);
          P(j, side, b1, true);
          P(i, side, b0, true);
          // CCW seen from outside (left slope faces +X-left and up, right slope the other way)
          if (side > 0) {
            push(a0, slope, k); push(b1, foot, k); push(b0, foot, k);
            push(a0, slope, k); push(a1, slope, k); push(b1, foot, k);
          } else {
            push(a0, slope, k); push(b1, foot, k); push(a1, slope, k);
            push(a0, slope, k); push(b0, foot, k); push(b1, foot, k);
          }
        }
      }
      const vn = pos.length / 3 - v0;
      if (vn === 0) continue;
      const mx = sx / cnt, mz = sz / cnt;
      let r = 0;
      for (let i = c0; i < c1; i++) r = Math.max(r, Math.sqrt((this.cx[i] - mx) ** 2 + (this.cz[i] - mz) ** 2));
      cStart.push(v0);
      cCount.push(vn);
      ccx.push(mx);
      ccz.push(mz);
      ccr.push(r + PIECE + 40);
    }
    // flat normals (one per triangle)
    const P32 = new Float32Array(pos);
    const N32 = new Float32Array(P32.length);
    for (let t = 0; t < P32.length; t += 9) {
      const ux = P32[t + 3] - P32[t], uy = P32[t + 4] - P32[t + 1], uz = P32[t + 5] - P32[t + 2];
      const vx = P32[t + 6] - P32[t], vy = P32[t + 7] - P32[t + 1], vz = P32[t + 8] - P32[t + 2];
      let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      const l = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
      nx /= l;
      ny /= l;
      nz /= l;
      for (let k = 0; k < 9; k += 3) {
        N32[t + k] = nx;
        N32[t + k + 1] = ny;
        N32[t + k + 2] = nz;
      }
    }
    return {
      pos: P32, nrm: N32, col: new Float32Array(col),
      cStart: Int32Array.from(cStart), cCount: Int32Array.from(cCount),
      cx: Float64Array.from(ccx), cz: Float64Array.from(ccz), cr: Float64Array.from(ccr),
    };
  }

  private onBridge(s: number): boolean {
    for (const [a, b] of this.track.line.bridges) if (s >= a - 5 && s <= b + 5) return true;
    return false;
  }

  /** Piece i: from point i to point i + len (pitched), z scaled to the segment length; broken segments get a kink. */
  private pieceMatrix(i: number, out: THREE.Matrix4, span = 1, kink = true): THREE.Matrix4 {
    const T = this.track;
    const j = T.closed ? T.idx(i + span) : Math.min(T.n - 1, i + span);
    _z.set(T.px[j] - T.px[i], T.py[j] - T.py[i], T.pz[j] - T.pz[i]);
    const len = _z.length() || 1;
    _z.multiplyScalar(1 / len);
    _x.set(0, 1, 0).cross(_z).normalize();
    _y.copy(_z).cross(_x);
    out.makeBasis(_x, _y, _z);
    const broken = kink && T.broken[Math.floor(T.cum[i] / 50)] === 1;
    if (broken) {
      // twisted, heaved rails: a seeded kink per piece
      const h = Math.sin(i * 12.9898) * 43758.5453;
      const r = h - Math.floor(h);
      _q.setFromEuler(_e.set((r - 0.3) * 0.5, (r - 0.5) * 0.8, (r - 0.5) * 0.6));
      out.multiply(_m2.makeRotationFromQuaternion(_q));
    }
    out.scale(_s.set(1, 1, len / PIECE));
    out.setPosition(T.px[i] - this.ax, T.py[i] - this.ay + (broken ? 0.25 : 0), T.pz[i] - this.az);
    return out;
  }

  /** R03-b · Pieces [iA, iB) on a fallen viaduct span stop drawing (or come back). */
  hidePieces(iA: number, iB: number, on: boolean): void {
    for (let i = Math.max(0, iA); i < Math.min(this.count, iB); i++) this.hidden[i] = on ? 1 : 0;
    this.drawer.dirty = true;
  }

  /**
   * The line's heights changed (a level crossing dipped it to a road): every piece matrix + the earthworks again
   * (one-time, ~5 ms).
   */
  reprofile(): void {
    this.rebuildBroken();
    this.earth = this.earthGeo(this.earthData);
    this.drawer.earthDirty = true;
  }

  /** A rail segment broke or was repaired (or the heights changed): every piece + span matrix again. */
  rebuildBroken(): void {
    for (let i = 0; i < this.count; i++) {
      this.pieceMatrix(i, _m);
      _m.toArray(this.mats, i * 16);
    }
    for (let k = 0; k < this.nSpans; k++) {
      this.pieceMatrix(k * SPAN, _m, Math.min(SPAN, this.count - k * SPAN), false);
      _m.toArray(this.spans, k * 16);
    }
    this.drawer.dirty = true;
  }

  /** Per frame (cheap): a broken / repaired rail rebuilds the matrices. */
  checkBroken(): void {
    const B = this.track.broken;
    let b = 0;
    for (let i = 0; i < B.length; i++) b += B[i];
    if (b !== this.brokenSeen) {
      this.brokenSeen = b;
      this.rebuildBroken();
    }
  }

  dispose(): void {
    this.drawer.remove(this);
  }
}

/** Every R03 line's track + earthworks: 4 instanced draw calls with the shared rails material. */
export class TrackDrawer {
  readonly group = new THREE.Group();
  private near: THREE.InstancedMesh;
  private mid: THREE.InstancedMesh;
  private far: THREE.InstancedMesh;
  private earth: THREE.InstancedMesh;
  private lines: TrackMesh[] = [];
  ax = 0;
  ay = 0;
  az = 0;
  private anchored = false;
  dirty = true;
  earthDirty = false;
  private refreshT = 0;
  private lastCamX = 1e18;
  private lastCamZ = 1e18;
  private lastLim = -1;
  /** Earth index (visible chunks' vertices) + each line's first vertex in the merged buffer. */
  private earthIndex = new Uint32Array(0);
  private earthBase = new Map<TrackMesh, number>();
  private earthShown = -1;

  constructor(private ctx: GameContext) {
    this.group.name = 'rails.track';
    this.group.userData.noOriginShift = true;
    this.group.userData.owner = 'rails';
    this.near = railMesh(nearGeo(), NEAR_CAP, 'rails.track.near');
    this.mid = railMesh(midGeo(), MID_CAP, 'rails.track.mid');
    this.far = railMesh(farGeo(), FAR_CAP, 'rails.track.far');
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(new Float32Array(9), 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(new Float32Array(9), 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(new Float32Array(9), 3));
    g.setAttribute('aMat', new THREE.Float32BufferAttribute(new Float32Array(12), 4));
    this.earth = railMesh(g, 1, 'rails.track.earth');
    this.earth.setMatrixAt(0, _m.identity());
    this.earth.count = 1;
    this.earth.instanceMatrix.needsUpdate = true;
    for (const m of [this.near, this.mid, this.far, this.earth]) m.visible = false;
    this.group.add(this.far, this.mid, this.near, this.earth);
    this.setShadows(!!ctx.quality.current.shadows);
  }

  /** The shared anchor: the first line's first point (ABSOLUTE). */
  anchorAt(x: number, y: number, z: number): void {
    if (this.anchored) return;
    this.anchored = true;
    this.ax = x;
    this.ay = y;
    this.az = z;
  }

  add(t: TrackMesh): void {
    this.lines.push(t);
    this.earthDirty = true;
    this.dirty = true;
  }

  remove(t: TrackMesh): void {
    const i = this.lines.indexOf(t);
    if (i < 0) return;
    this.lines.splice(i, 1);
    this.earthDirty = true;
    this.dirty = true;
  }

  setShadows(on: boolean): void {
    for (const m of [this.near, this.mid, this.far, this.earth]) m.receiveShadow = on;
  }

  /** All lines' earth parts → one buffer (one-time per added line / reprofile). */
  private mergeEarth(): void {
    this.earthDirty = false;
    let nv = 0;
    for (const l of this.lines) nv += l.earth.pos.length / 3;
    const pos = new Float32Array(Math.max(3, nv) * 3);
    const nrm = new Float32Array(pos.length);
    const col = new Float32Array(pos.length);
    this.earthBase.clear();
    let v = 0;
    for (const l of this.lines) {
      this.earthBase.set(l, v);
      pos.set(l.earth.pos, v * 3);
      nrm.set(l.earth.nrm, v * 3);
      col.set(l.earth.col, v * 3);
      v += l.earth.pos.length / 3;
    }
    const old = this.earth.geometry;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    g.setAttribute('aMat', new THREE.BufferAttribute(new Float32Array(Math.max(3, nv) * 4), 4));
    g.setAttribute('aLive', old.getAttribute('aLive'));
    this.earthIndex = new Uint32Array(Math.max(3, nv));
    const idx = new THREE.BufferAttribute(this.earthIndex, 1);
    idx.setUsage(THREE.DynamicDrawUsage);
    g.setIndex(idx);
    g.setDrawRange(0, 0);
    this.earth.geometry = g;
    old.deleteAttribute('aLive');
    old.dispose();
    this.earthShown = -1;
    this.dirty = true;
  }

  update(dt: number): void {
    const off = this.ctx.origin.offset;
    this.group.position.set(this.ax - off.x, this.ay, this.az - off.z);
    for (const l of this.lines) l.checkBroken();
    if (this.earthDirty) this.mergeEarth();
    this.refreshT -= dt;
    const cam = this.ctx.engine.camera.position;
    const camX = cam.x + off.x, camZ = cam.z + off.z;
    const lim = railDrawDist(this.ctx);
    if (lim !== this.lastLim) this.dirty = true;
    const moved = (camX - this.lastCamX) ** 2 + (camZ - this.lastCamZ) ** 2;
    if (!this.dirty) {
      if (this.refreshT > 0 && moved < 400) return;
      if (moved < 4 && this.refreshT > -1) return;
    }
    this.dirty = false;
    this.refreshT = 0.25;
    this.lastCamX = camX;
    this.lastCamZ = camZ;
    this.lastLim = lim;
    const low = railLowTier(this.ctx);
    const nd = RAILS.nearDist * (low ? RAILS.lowNearK : 1);
    const md = Math.min(lim, RAILS.midDist * (low ? RAILS.lowNearK : 1));
    const nd2 = nd * nd, md2 = md * md, ld2 = lim * lim;
    const nm = this.near.instanceMatrix.array as Float32Array;
    const mm = this.mid.instanceMatrix.array as Float32Array;
    const fm = this.far.instanceMatrix.array as Float32Array;
    let nn = 0, nM = 0, nf = 0, ni = 0, sig = 7;
    const EI = this.earthIndex;
    for (const L of this.lines) {
      const T = L.track;
      if (camX < T.minX - lim || camX > T.maxX + lim || camZ < T.minZ - lim || camZ > T.maxZ + lim) continue;
      const src = L.mats, sp = L.spans, H = L.hidden;
      for (let i = 0; i < L.count; i++) {
        if (H[i]) continue;
        const dx = L.cx[i] - camX, dz = L.cz[i] - camZ;
        const d2 = dx * dx + dz * dz;
        if (d2 > ld2) continue;
        if (d2 < nd2 && nn < NEAR_CAP) {
          copy16(src, i * 16, nm, nn * 16);
          nn++;
        } else if (d2 < md2 && nM < MID_CAP) {
          copy16(src, i * 16, mm, nM * 16);
          nM++;
        } else if (i % SPAN === 0 && nf < FAR_CAP) {
          // a 30 m span (skipped when any of its pieces is hidden, or nearer pieces of it are drawn finer)
          let ok = true;
          for (let k = 1; k < SPAN && i + k < L.count; k++) if (H[i + k]) ok = false;
          if (!ok) continue;
          const s = (i / SPAN) | 0;
          copy16(sp, s * 16, fm, nf * 16);
          nf++;
        } else if (i % SPAN !== 0 && nM < MID_CAP) {
          // its span's first piece was nearer (drawn finer): this one takes the mid LOD so no gap opens
          const i0 = i - (i % SPAN);
          const ex = L.cx[i0] - camX, ez = L.cz[i0] - camZ;
          if (ex * ex + ez * ez < md2 || H[i0]) {
            copy16(src, i * 16, mm, nM * 16);
            nM++;
          }
        }
      }
      // earth chunks within the draw distance
      const E = L.earth;
      const base = this.earthBase.get(L) ?? -1;
      if (base < 0) continue;
      for (let c = 0; c < E.cStart.length; c++) {
        const dx = E.cx[c] - camX, dz = E.cz[c] - camZ;
        const r = lim + E.cr[c];
        if (dx * dx + dz * dz > r * r) continue;
        const v0 = base + E.cStart[c], vn = E.cCount[c];
        if (ni + vn > EI.length) continue;
        for (let k = 0; k < vn; k++) EI[ni + k] = v0 + k;
        ni += vn;
        sig = (Math.imul(sig, 31) + v0 + 1) | 0;
      }
    }
    this.near.count = nn;
    this.mid.count = nM;
    this.far.count = nf;
    this.near.visible = nn > 0;
    this.mid.visible = nM > 0;
    this.far.visible = nf > 0;
    if (nn) setUpdateRange(this.near.instanceMatrix, nn * 16);
    if (nM) setUpdateRange(this.mid.instanceMatrix, nM * 16);
    if (nf) setUpdateRange(this.far.instanceMatrix, nf * 16);
    const g = this.earth.geometry;
    g.setDrawRange(0, ni);
    this.earth.visible = ni > 0;
    // re-upload the index only when the set of chunks changed
    if (ni && sig !== this.earthShown) {
      const ia = g.getIndex();
      if (ia) setUpdateRange(ia, ni);
    }
    this.earthShown = sig;
  }

  dispose(): void {
    this.group.removeFromParent();
    for (const m of [this.near, this.mid, this.far, this.earth]) {
      m.geometry.dispose();
      m.dispose();
    }
    this.lines.length = 0;
  }
}
