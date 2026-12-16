import * as THREE from 'three';
import { setUpdateRange } from '../../core/nogc';
import type { GameContext } from '../../game/contracts';
import { box, cyl, GeoBuilder, M } from '../../world/props/GeoBuilder';
import { RAILS } from './config';
import { EARTH_HALF, EARTH_TOP, type Earthworks } from './demoLine';
import { liveAttr, railMesh } from './material';
import type { Track } from './Track';

/**
 * R03 · Drawing of a line R03 owns (the fallback Lakeside Loop): 10 m track pieces as instances — sleepers + rails +
 * ballast within RAILS.nearDist of the camera, a flat LOD (ballast + two rail strips) out to farDist — plus earth
 * embankments (scaled per piece to the fill under it) and bridge bays (girder + a pier sunk deep into the ground).
 * Matrices are built once relative to an ANCHOR (the line's first point, ABSOLUTE); the group sits at anchor − origin
 * every frame (noOriginShift), so origin shifts cost nothing. LOD lists refresh at ~4 Hz. ≤ 4 draw calls.
 * Broken rail segments (50 m) are drawn kinked: the pieces of a broken segment get a twisted matrix.
 */

const PIECE = 10;
const GAUGE = 1.435;
const SLEEPERS = 16;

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

function farGeo(): THREE.BufferGeometry {
  const b = new GeoBuilder('prop', 0, 0);
  const L = PIECE + 0.06;
  b.add(trapezoid(3.5, 5.2, -0.22, -0.9, L), 0x8d877d, { surf: 0 }, M(0, 0, L / 2 - 0.03));
  for (const e of [-1, 1]) b.add(box(0.12, 0.05, L), 0xb7bbc1, { surf: 2 }, M((e * GAUGE) / 2, -0.1, L / 2 - 0.03));
  return b.build();
}


/** Bridge bay (30 m): box girder under the ballast, parapets, and a pier at z = 0 sunk 70 m down. */
function bayGeo(): THREE.BufferGeometry {
  const b = new GeoBuilder('prop', 0, 0);
  const L = 30.1;
  b.add(box(4.6, 1.5, L), 0xd9d2c5, { surf: 0, jitter: 0.04 }, M(0, -1.55, L / 2 - 0.05));
  b.add(box(3.4, 0.4, L), 0xcfc7b8, { surf: 0 }, M(0, -2.45, L / 2 - 0.05));
  for (const e of [-1, 1]) {
    b.add(box(0.25, 0.9, L), 0xe8e1d4, { surf: 0 }, M(e * 2.3, -0.4, L / 2 - 0.05));
    b.add(box(0.08, 0.08, L), 0x7d838a, { surf: 2 }, M(e * 2.3, 0.1, L / 2 - 0.05));
  }
  // pier: cap + tapered column
  b.add(box(5.4, 0.9, 2.8), 0xcfc7b8, { surf: 0 }, M(0, -3.1, 0));
  b.add(cyl(1.25, 1.9, 70, 8).rotateY(Math.PI / 8), 0xd4ccbd, { surf: 0, jitter: 0.05 }, M(0, -3.5 - 35, 0, 0, 0, 0, 1.4, 1, 1));
  return b.build();
}

/** Trapezoid prism along z (centred), top width wt at y0, bottom wb at y1; sides + top only. */
function trapezoid(wt: number, wb: number, y0: number, y1: number, len: number): THREE.BufferGeometry {
  const t = wt / 2, w = wb / 2, h = len / 2;
  const pos: number[] = [];
  const quad = (a: number[], b2: number[], c: number[], d: number[]) => pos.push(...a, ...b2, ...c, ...a, ...c, ...d);
  // top (normal up): CCW seen from above with z forward
  quad([-t, y0, -h], [-t, y0, h], [t, y0, h], [t, y0, -h]);
  // +x side
  quad([t, y0, -h], [t, y0, h], [w, y1, h], [w, y1, -h]);
  // −x side
  quad([-t, y0, h], [-t, y0, -h], [-w, y1, -h], [-w, y1, h]);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.computeVertexNormals();
  return g;
}

const _m = new THREE.Matrix4();
const _x = new THREE.Vector3();
const _y = new THREE.Vector3();
const _z = new THREE.Vector3();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();

export class TrackMesh {
  readonly group = new THREE.Group();
  private near: THREE.InstancedMesh;
  private far: THREE.InstancedMesh;
  private earth: THREE.InstancedMesh;
  private bays: THREE.InstancedMesh | null = null;
  /** Piece matrices relative to the anchor (16 floats each) + piece centres (ABSOLUTE x, z). */
  private mats: Float32Array;
  private cx: Float64Array;
  private cz: Float64Array;
  private readonly ax: number;
  private readonly ay: number;
  private readonly az: number;
  private refreshT = 0;
  private lastCamX = 1e18;
  private lastCamZ = 1e18;
  private brokenSeen = 0;
  private readonly count: number;
  private earthData: Earthworks | null;

  constructor(private ctx: GameContext, private track: Track, earth: Earthworks | null) {
    const T = track;
    this.earthData = earth;
    const n = T.closed ? T.n : T.n - 1;
    this.count = n;
    this.ax = T.px[0];
    this.ay = T.py[0];
    this.az = T.pz[0];
    this.group.name = 'rails.track';
    this.group.userData.noOriginShift = true;
    this.group.userData.owner = 'rails';
    this.mats = new Float32Array(n * 16);
    this.cx = new Float64Array(n);
    this.cz = new Float64Array(n);
    this.near = railMesh(nearGeo(), Math.min(n, 700), 'rails.track.near');
    this.far = railMesh(farGeo(), n, 'rails.track.far');
    // earthworks: one merged mesh (one instance, so it shares the instanced program) following the surveyed ground
    this.earth = railMesh(this.earthGeo(earth), 1, 'rails.track.earth');
    this.earth.setMatrixAt(0, _m.identity());
    this.earth.count = 1;
    this.earth.instanceMatrix.needsUpdate = true;
    let bays = 0;
    for (let i = 0; i < n; i += 3) if (this.onBridge(T.cum[i])) bays++;
    if (bays) this.bays = railMesh(bayGeo(), bays, 'rails.track.bays');
    let bi = 0;
    for (let i = 0; i < n; i++) {
      this.pieceMatrix(i, _m);
      _m.toArray(this.mats, i * 16);
      this.cx[i] = (T.px[i] + T.px[T.idx(i + 1)]) / 2;
      this.cz[i] = (T.pz[i] + T.pz[T.idx(i + 1)]) / 2;
      if (this.bays && i % 3 === 0 && this.onBridge(T.cum[i])) {
        // pitched along the bay (its girder follows the grade), from point i toward point i + 3
        const j = T.idx(i + 3);
        _z.set(T.px[j] - T.px[i], T.py[j] - T.py[i], T.pz[j] - T.pz[i]).normalize();
        _x.set(0, 1, 0).cross(_z).normalize();
        _y.copy(_z).cross(_x);
        _m.makeBasis(_x, _y, _z).setPosition(T.px[i] - this.ax, T.py[i] - this.ay, T.pz[i] - this.az);
        this.bays.setMatrixAt(bi++, _m);
      }
    }
    if (this.bays) {
      this.bays.count = bi;
      this.bays.instanceMatrix.needsUpdate = true;
    }
    this.group.add(this.far, this.near, this.earth);
    if (this.bays) this.group.add(this.bays);
    const shadows = !!ctx.quality.current.shadows;
    this.near.receiveShadow = this.far.receiveShadow = this.earth.receiveShadow = shadows;
    if (this.bays) this.bays.castShadow = this.bays.receiveShadow = shadows;
  }

  /**
   * The embankment: per piece a crown (EARTH_HALF each side, EARTH_TOP under the rails) and two slopes down to the
   * surveyed ground at their feet (+0.6 m buried). Anchor-relative, non-indexed, grass on the crown → earthy feet.
   */
  private earthGeo(e: Earthworks | null): THREE.BufferGeometry {
    const T = this.track;
    const n = this.count;
    const pos: number[] = [];
    const col: number[] = [];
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
    for (let i = 0; i < n; i++) {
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
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    g.setAttribute('aMat', new THREE.Float32BufferAttribute(new Float32Array((pos.length / 3) * 4), 4));
    g.computeVertexNormals();
    g.computeBoundingSphere();
    return g;
  }

  private onBridge(s: number): boolean {
    for (const [a, b] of this.track.line.bridges) if (s >= a - 5 && s <= b + 5) return true;
    return false;
  }

  /** Piece i: from point i to i+1 (pitched), z scaled to the segment length; broken segments get a kink. */
  private pieceMatrix(i: number, out: THREE.Matrix4): THREE.Matrix4 {
    const T = this.track;
    const j = T.idx(i + 1);
    _z.set(T.px[j] - T.px[i], T.py[j] - T.py[i], T.pz[j] - T.pz[i]);
    const len = _z.length() || 1;
    _z.multiplyScalar(1 / len);
    _x.set(0, 1, 0).cross(_z).normalize();
    _y.copy(_z).cross(_x);
    out.makeBasis(_x, _y, _z);
    if (T.broken[Math.floor(T.cum[i] / 50)] === 1) {
      // twisted, heaved rails: a seeded kink per piece
      const h = Math.sin(i * 12.9898) * 43758.5453;
      const r = h - Math.floor(h);
      _q.setFromEuler(_e.set((r - 0.3) * 0.5, (r - 0.5) * 0.8, (r - 0.5) * 0.6));
      out.multiply(_m2.makeRotationFromQuaternion(_q));
    }
    out.scale(_s.set(1, 1, len / PIECE));
    out.setPosition(T.px[i] - this.ax, T.py[i] - this.ay + (T.broken[Math.floor(T.cum[i] / 50)] === 1 ? 0.25 : 0), T.pz[i] - this.az);
    return out;
  }

  /** A rail segment broke or was repaired: rebuild the matrices of its pieces (and refresh the lists now). */
  /**
   * The line's heights changed (a level crossing dipped it to a road): every piece matrix + the earthworks again
   * (one-time, ~5 ms).
   */
  reprofile(): void {
    this.rebuildBroken();
    const old = this.earth.geometry;
    const g = this.earthGeo(this.earthData);
    g.setAttribute('aLive', liveAttr(1));
    this.earth.geometry = g;
    old.dispose();
  }

  rebuildBroken(): void {
    for (let i = 0; i < this.count; i++) {
      this.pieceMatrix(i, _m);
      _m.toArray(this.mats, i * 16);
    }
    this.lastCamX = 1e18;
  }

  update(dt: number): void {
    const off = this.ctx.origin.offset;
    this.group.position.set(this.ax - off.x, this.ay, this.az - off.z);
    const T = this.track;
    let b = 0;
    for (let i = 0; i < T.broken.length; i++) b += T.broken[i];
    if (b !== this.brokenSeen) {
      this.brokenSeen = b;
      this.rebuildBroken();
    }
    this.refreshT -= dt;
    const cam = this.ctx.engine.camera.position;
    const camX = cam.x + off.x, camZ = cam.z + off.z;
    const moved = (camX - this.lastCamX) ** 2 + (camZ - this.lastCamZ) ** 2;
    if (this.refreshT > 0 && moved < 400) return;
    if (moved < 4 && this.refreshT > -1) return;
    this.refreshT = 0.25;
    this.lastCamX = camX;
    this.lastCamZ = camZ;
    const nd2 = RAILS.nearDist * RAILS.nearDist;
    const fd2 = RAILS.farDist * RAILS.farDist;
    const nm = this.near.instanceMatrix.array as Float32Array;
    const fm = this.far.instanceMatrix.array as Float32Array;
    const ncap = this.near.instanceMatrix.count;
    const src = this.mats;
    let nn = 0, nf = 0;
    for (let i = 0; i < this.count; i++) {
      const dx = this.cx[i] - camX, dz = this.cz[i] - camZ;
      const d2 = dx * dx + dz * dz;
      if (d2 > fd2) continue;
      if (d2 < nd2 && nn < ncap) {
        const o = nn * 16, s = i * 16;
        for (let k = 0; k < 16; k++) nm[o + k] = src[s + k];
        nn++;
      } else {
        const o = nf * 16, s = i * 16;
        for (let k = 0; k < 16; k++) fm[o + k] = src[s + k];
        nf++;
      }
    }
    this.near.count = nn;
    this.far.count = nf;
    if (nn) setUpdateRange(this.near.instanceMatrix, nn * 16);
    if (nf) setUpdateRange(this.far.instanceMatrix, nf * 16);
  }

  dispose(): void {
    this.group.removeFromParent();
    for (const m of [this.near, this.far, this.earth, this.bays]) {
      if (!m) continue;
      m.geometry.dispose();
      m.dispose();
    }
  }
}

const _m2 = new THREE.Matrix4();
