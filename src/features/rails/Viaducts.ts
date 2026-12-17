import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { G, groups, RAPIER } from '../../core/Physics';
import { setUpdateRange } from '../../core/nogc';
import type { GameContext } from '../../game/contracts';
import { box, cyl, GeoBuilder, M } from '../../world/props/GeoBuilder';
import type { StructureHandle } from '../collapse/types';
import { railDrawDist, RAILS } from './config';
import type { Earthworks } from './demoLine';
import { railMesh } from './material';
import type { Track } from './Track';
import type { TrackMesh } from './TrackMesh';

/**
 * R03-b · Rail viaducts that can come down (D03). Every `line.bridges` run of a line R03 draws is cut into 30 m bays
 * (girder + a pier under each bay boundary) and chunks of ≤ 24 bays. Drawing: two InstancedMeshes (girders, piers)
 * for every viaduct of every line, matrices kept ABSOLUTE (the group sits at −origin), compacted to what is within
 * RAILS.farDist of the camera. Near the focus each chunk is registered as a D03 `collapse.chain` (one deck piece per
 * bay, one pier per interior boundary, invisible abutments at the chunk ends): D03 moves the pieces through `write`,
 * the deck / pier colliders are ours (bound to their segments: off while they fall). A span that starts falling hides
 * the track pieces on it, breaks the rails there (the next train derails, the AI stops short of the gap) and derails
 * every train with cars over it: they ride the span down. D03 / D01 restore puts it all back.
 */

const BAY = 3; // track points (10 m) per bay
const MAX_BAYS = 24;
const DECK_W = 4.8;
const DECK_TH = 2.0;
/** Deck centre below the rail tops (ballast top 0.3 below them). */
const DECK_DROP = 1.3;
const PIER_BURY = 2;
const REG_IN = 1300;
const REG_OUT = 1900;
const MAX_REG = 10;

/** Girder along z, unit length (scaled per bay), centred on the deck centre: box girder, parapets, rails on ballast. */
function girderGeo(): THREE.BufferGeometry {
  const b = new GeoBuilder('prop', 0, 0);
  b.add(box(4.6, 1.5, 1), 0xd9d2c5, { surf: 0, jitter: 0.04 }, M(0, -0.25, 0));
  b.add(box(3.4, 0.4, 1), 0xcfc7b8, { surf: 0 }, M(0, -1.15, 0));
  b.add(box(3.4, 0.45, 1), 0x8d877d, { surf: 0, jitter: 0.06 }, M(0, 0.72, 0));
  for (const e of [-1, 1]) {
    b.add(box(0.25, 0.9, 1), 0xe8e1d4, { surf: 0 }, M(e * 2.3, 0.9, 0));
    b.add(box(0.08, 0.08, 1), 0x7d838a, { surf: 2 }, M(e * 2.3, 1.4, 0));
    b.add(box(0.07, 0.14, 1), 0xb7bbc1, { surf: 2 }, M(e * 0.7175, 1.08, 0));
  }
  return b.build();
}

/** Pier: tapered octagonal column, unit height (scaled per pier), centred. */
function pierGeo(): THREE.BufferGeometry {
  const b = new GeoBuilder('prop', 0, 0);
  b.add(cyl(1.35, 1.9, 1, 8).rotateY(Math.PI / 8), 0xd4ccbd, { surf: 0, jitter: 0.05 }, M(0, 0, 0));
  return b.build();
}

interface Run {
  T: Track;
  mesh: TrackMesh;
  /** Track point index of each bay boundary (nb + 1 entries). */
  pts: number[];
  nb: number;
  /** First girder slot (nb), first pier slot (nb + 1: both ends static, interior ones D03's). */
  g0: number;
  p0: number;
  /** ABSOLUTE middle + half length (m). */
  cx: number;
  cz: number;
  half: number;
  h: StructureHandle | null;
  cols: number[];
  /** Chain pier j (segment nb + j) → pier slot offset (1..nb−1) or −1 (a support on the ground: not ours). */
  pierOf: Int32Array;
  /** Bay lengths (girder z scale) / pier heights from D03's rest boxes. */
  len: Float32Array;
  pierH: Float32Array;
  fallen: Uint8Array;
  broken: boolean;
}

const _m = new THREE.Matrix4();
const _s = new THREE.Matrix4();
const _x = new THREE.Vector3();
const _y = new THREE.Vector3();
const _z = new THREE.Vector3();
const _seg = { center: new THREE.Vector3(), half: new THREE.Vector3(), quat: new THREE.Quaternion() };

export interface ViaductHost {
  /** A span over [sA, sB] of T starts falling: derail what is on it. */
  spanFalls(T: Track, sA: number, sB: number): void;
  /** Bed colliders of T between points iA..iB must go (the viaduct's own colliders take over). */
  dropBedRange(T: Track, iA: number, iB: number): void;
}

export class Viaducts {
  readonly group = new THREE.Group();
  private girders: THREE.InstancedMesh | null = null;
  private piers: THREE.InstancedMesh | null = null;
  private runs: Run[] = [];
  /** Slot matrices (ABSOLUTE, 16 floats) + centres; gone = hidden (fallen out of view / broken). */
  private gm = new Float32Array(0);
  private pm = new Float32Array(0);
  private gx = new Float64Array(0);
  private gz = new Float64Array(0);
  private px = new Float64Array(0);
  private pz = new Float64Array(0);
  private gGone = new Uint8Array(0);
  private pGone = new Uint8Array(0);
  private nG = 0;
  private nP = 0;
  private dirty = true;
  private refreshT = 0;
  private lastX = 1e18;
  private lastZ = 1e18;
  private lastLim = -1;
  private regT = 0;
  private pending: { r: Run; seg: number; t: number }[] = [];
  private pendingTracks: { T: Track; mesh: TrackMesh; e: Earthworks }[] = [];

  constructor(private ctx: GameContext, private host: ViaductHost) {
    this.group.name = 'rails.viaducts';
    this.group.userData.noOriginShift = true;
    this.group.userData.owner = 'rails';
  }

  get count(): number {
    return this.runs.length;
  }

  get registered(): number {
    let n = 0;
    for (const r of this.runs) if (r.h) n++;
    return n;
  }

  /** Lines arrive one after another; meshes are (re)built once per added line (cheap: static matrices). */
  addTrack(T: Track, mesh: TrackMesh, e: Earthworks): void {
    this.pendingTracks.push({ T, mesh, e });
    const before = this.runs.length;
    const bridges = T.line.bridges;
    const last = T.closed ? T.n - 1 : T.n - 1;
    for (const [s0, s1] of bridges) {
      const iA = Math.max(0, Math.floor((s0 - 5) / 10));
      const iB = Math.min(last, Math.ceil((s1 + 5) / 10));
      if (iB - iA < 3) continue;
      const pts: number[] = [];
      for (let i = iA; i < iB; i += BAY) pts.push(i);
      if (iB - pts[pts.length - 1] < 2 && pts.length > 1) pts.pop();
      pts.push(iB);
      // chunks of ≤ MAX_BAYS bays sharing their boundary points
      for (let k = 0; k < pts.length - 1; k += MAX_BAYS) {
        const cp = pts.slice(k, Math.min(pts.length, k + MAX_BAYS + 1));
        if (cp.length < 2) continue;
        this.runs.push(this.makeRun(T, mesh, cp));
      }
    }
    if (this.runs.length !== before) this.rebuildMeshes();
  }

  private makeRun(T: Track, mesh: TrackMesh, pts: number[]): Run {
    const a = pts[0], b = pts[pts.length - 1];
    const nb = pts.length - 1;
    return {
      T, mesh, pts, nb, g0: 0, p0: 0,
      cx: (T.px[a] + T.px[b]) / 2, cz: (T.pz[a] + T.pz[b]) / 2, half: (T.cum[b] - T.cum[a]) / 2,
      h: null, cols: [], pierOf: new Int32Array(Math.max(0, nb - 1)).fill(-1),
      len: new Float32Array(nb), pierH: new Float32Array(nb + 1), fallen: new Uint8Array(nb), broken: false,
    };
  }

  /** (Re)allocate the slot arrays + meshes for every run and write their rest frames. */
  private rebuildMeshes(): void {
    let nG = 0, nP = 0;
    for (const r of this.runs) {
      r.g0 = nG;
      r.p0 = nP;
      nG += r.nb;
      nP += r.nb + 1;
    }
    this.nG = nG;
    this.nP = nP;
    this.gm = new Float32Array(nG * 16);
    this.pm = new Float32Array(nP * 16);
    this.gx = new Float64Array(nG);
    this.gz = new Float64Array(nG);
    this.px = new Float64Array(nP);
    this.pz = new Float64Array(nP);
    this.gGone = new Uint8Array(nG);
    this.pGone = new Uint8Array(nP);
    for (const m of [this.girders, this.piers]) {
      if (!m) continue;
      m.removeFromParent();
      m.geometry.dispose();
      m.dispose();
    }
    this.girders = railMesh(girderGeo(), Math.max(1, nG), 'rails.viaduct.girders');
    this.piers = railMesh(pierGeo(), Math.max(1, nP), 'rails.viaduct.piers');
    const shadows = !!this.ctx.quality.current.shadows;
    for (const m of [this.girders, this.piers]) {
      m.castShadow = m.receiveShadow = shadows;
      this.group.add(m);
    }
    for (const r of this.runs) this.restFrames(r);
    this.dirty = true;
  }

  /** Our own rest frames (also what is drawn while a chunk is not registered with D03). */
  private restFrames(r: Run): void {
    const T = r.T;
    const ground = this.groundOf(T);
    for (let k = 0; k < r.nb; k++) {
      const i = r.pts[k], j = r.pts[k + 1];
      _z.set(T.px[j] - T.px[i], T.py[j] - T.py[i], T.pz[j] - T.pz[i]);
      const len = _z.length() || 10;
      _z.multiplyScalar(1 / len);
      _x.set(0, 1, 0).cross(_z).normalize();
      _y.copy(_z).cross(_x);
      _m.makeBasis(_x, _y, _z).setPosition((T.px[i] + T.px[j]) / 2, (T.py[i] + T.py[j]) / 2 - DECK_DROP, (T.pz[i] + T.pz[j]) / 2);
      _m.multiply(_s.makeScale(1, 1, len + 0.08));
      r.len[k] = len + 0.08;
      const g = r.g0 + k;
      _m.toArray(this.gm, g * 16);
      this.gx[g] = (T.px[i] + T.px[j]) / 2;
      this.gz[g] = (T.pz[i] + T.pz[j]) / 2;
      this.gGone[g] = 0;
    }
    for (let k = 0; k <= r.nb; k++) {
      const i = r.pts[k];
      const top = T.py[i] - DECK_DROP - DECK_TH / 2;
      const bot = (ground ? ground[i] : top - 20) - PIER_BURY;
      const h = Math.max(1, top - bot);
      r.pierH[k] = h;
      this.pierMatrix(r.p0 + k, T.px[i], bot + h / 2, T.pz[i], h);
    }
  }

  private groundOf(T: Track): Float64Array | null {
    for (const p of this.pendingTracks) if (p.T === T) return p.e.ground;
    return null;
  }

  private pierMatrix(slot: number, x: number, y: number, z: number, h: number): void {
    _m.makeScale(1, h, 1).setPosition(x, y, z);
    _m.toArray(this.pm, slot * 16);
    this.px[slot] = x;
    this.pz[slot] = z;
    this.pGone[slot] = 0;
    this.dirty = true;
  }

  /** Is track point i of T under a REGISTERED chunk (its bed is the viaduct's own colliders)? */
  covers(T: Track, i: number): boolean {
    for (const r of this.runs) if (r.h && r.T === T && i >= r.pts[0] && i < r.pts[r.nb]) return true;
    return false;
  }

  // ─────────────────────────────── D03 registration ───────────────────────────────
  register(r: Run): boolean {
    const col = this.ctx.collapse;
    if (r.h || !col) return !!r.h;
    const T = r.T;
    const off = this.ctx.origin.offset;
    const points = r.pts.map((i) => new THREE.Vector3(T.px[i] - off.x, T.py[i] - DECK_DROP, T.pz[i] - off.z));
    const piers: number[] = [];
    for (let k = 1; k < r.nb; k++) piers.push(k);
    let h: StructureHandle;
    try {
      h = col.chain({
        points, width: DECK_W, thickness: DECK_TH, piers, material: 'concrete', massPerM: 22000, maxSeg: 46,
        name: `${T.line.name ?? T.line.id} viaduct`, riders: true, group: `rails.${T.line.id}`,
        write: (i, m) => this.write(r, i, m),
        onFall: (segs) => this.onFall(r, segs),
        onRestore: () => this.onRestore(r),
      });
    } catch (err) {
      reportError('[rails] viaduct chain', err);
      return false;
    }
    const n = h.count ?? 0;
    if (n !== r.nb + (r.nb - 1) + 2 || !h.segment || !h.bindColliders) {
      // not one deck piece per bay (should not happen): keep it static
      h.unregister();
      return false;
    }
    r.h = h;
    this.host.dropBedRange(T, r.pts[0], r.pts[r.nb]);
    const ph = this.ctx.physics;
    for (let i = 0; i < r.nb + r.nb - 1; i++) {
      if (!h.segment(i, _seg)) continue;
      const deck = i < r.nb;
      const hx = _seg.half.x, hy = _seg.half.y, hz = _seg.half.z;
      if (!deck) {
        const j = i - r.nb;
        if (hx > DECK_W * 0.45) continue; // a support resting on the ground (no pier there)
        r.pierOf[j] = j + 1;
        r.pierH[j + 1] = hy * 2;
        this.pierMatrix(r.p0 + j + 1, _seg.center.x + off.x, _seg.center.y, _seg.center.z + off.z, hy * 2);
      } else r.len[i] = hz * 2 + 0.08;
      try {
        const c = ph.world.createCollider(
          RAPIER.ColliderDesc.cuboid(hx, hy, hz + (deck ? 0.04 : 0))
            .setTranslation(_seg.center.x, _seg.center.y, _seg.center.z)
            .setRotation(_seg.quat)
            .setFriction(RAILS.groundFriction)
            .setCollisionGroups(groups(G.WORLD, G.ALL)),
        );
        ph.tag(c, deck ? { kind: 'ground', material: 'gravel' } : { kind: 'building', material: 'concrete' });
        r.cols.push(c.handle);
        h.bindColliders(i, [c.handle]);
      } catch (err) {
        reportError('[rails] viaduct collider', err);
      }
    }
    return true;
  }

  private unregister(r: Run): void {
    if (!r.h) return;
    try {
      r.h.unregister();
    } catch {
      /* D03 gone */
    }
    r.h = null;
    const ph = this.ctx.physics;
    for (const c of r.cols) {
      const col = ph.world.getCollider(c);
      if (col) ph.removeCollider(col);
    }
    r.cols.length = 0;
    r.pierOf.fill(-1);
    this.unbreak(r);
    this.restFrames(r);
  }

  /** D03 → a segment frame (LOCAL, no scale) or null (gone). */
  private write(r: Run, i: number, m: THREE.Matrix4 | null): void {
    const off = this.ctx.origin.offset;
    let slot = -1, arr: Float32Array, gone: Uint8Array;
    if (i < r.nb) {
      slot = r.g0 + i;
      arr = this.gm;
      gone = this.gGone;
      if (m) _m.multiplyMatrices(m, _s.makeScale(1, 1, r.len[i]));
    } else {
      const j = i - r.nb;
      if (j >= r.pierOf.length || r.pierOf[j] < 0) return;
      const k = r.pierOf[j];
      slot = r.p0 + k;
      arr = this.pm;
      gone = this.pGone;
      if (m) _m.multiplyMatrices(m, _s.makeScale(1, r.pierH[k], 1));
    }
    if (!m) gone[slot] = 1;
    else {
      gone[slot] = 0;
      _m.elements[12] += off.x;
      _m.elements[14] += off.z;
      _m.toArray(arr, slot * 16);
      if (i < r.nb) {
        this.gx[slot] = _m.elements[12];
        this.gz[slot] = _m.elements[14];
      } else {
        this.px[slot] = _m.elements[12];
        this.pz[slot] = _m.elements[14];
      }
    }
    this.dirty = true;
  }

  private onFall(r: Run, segs: number[]): void {
    for (const k of segs) {
      if (k >= r.nb || r.fallen[k]) continue;
      r.fallen[k] = 1;
      r.broken = true;
      const T = r.T;
      const iA = r.pts[k], iB = r.pts[k + 1];
      r.mesh.hidePieces(iA, iB, true);
      const sA = T.cum[iA], sB = T.cum[iB];
      for (let j = Math.floor(sA / 50); j <= Math.floor((sB - 0.01) / 50); j++) if (j < T.broken.length) T.broken[j] = 1;
      this.host.spanFalls(T, sA, sB);
    }
  }

  private onRestore(r: Run): void {
    this.unbreak(r);
    this.dirty = true;
  }

  private unbreak(r: Run): void {
    if (!r.broken) return;
    const T = r.T;
    for (let k = 0; k < r.nb; k++) {
      if (!r.fallen[k]) continue;
      const iA = r.pts[k], iB = r.pts[k + 1];
      r.mesh.hidePieces(iA, iB, false);
      for (let j = Math.floor(T.cum[iA] / 50); j <= Math.floor((T.cum[iB] - 0.01) / 50); j++) if (j < T.broken.length) T.broken[j] = 0;
    }
    r.fallen.fill(0);
    r.broken = false;
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  /** quiet (Z09-e): an arrival streams / was just revealed: no new D03 registration this tick. */
  update(dt: number, focus: THREE.Vector3, quiet = false): void {
    const off = this.ctx.origin.offset;
    this.group.position.set(-off.x, 0, -off.z);
    // pending pier breaks (`train viaduct`)
    for (let k = this.pending.length - 1; k >= 0; k--) {
      const p = this.pending[k];
      p.t -= dt;
      if (p.t > 0) continue;
      this.pending.splice(k, 1);
      if (p.r.h && p.r.h.alive(p.seg)) p.r.h.breakSegment(p.seg);
    }
    // 1 Hz: register the chunks near the focus with D03, let far intact ones go
    this.regT -= dt;
    if (this.regT <= 0 && this.ctx.collapse && !quiet) {
      this.regT = 1;
      let reg = this.registered;
      let added = false;
      for (const r of this.runs) {
        const d = Math.max(0, Math.sqrt((r.cx - focus.x) ** 2 + (r.cz - focus.z) ** 2) - r.half);
        if (!r.h && d < REG_IN && reg < MAX_REG && !added) {
          if (this.register(r)) {
            reg++;
            added = true; // one per tick (a chain + its colliders)
          }
        } else if (r.h && d > REG_OUT && !r.broken) this.unregister(r);
      }
    }
    this.refresh();
  }

  /** Compact the slots within farDist of the camera into the instance buffers (when dirty or the camera moved). */
  private refresh(): void {
    const G0 = this.girders, P0 = this.piers;
    if (!G0 || !P0) return;
    const off = this.ctx.origin.offset;
    const cam = this.ctx.engine.camera.position;
    const cx = cam.x + off.x, cz = cam.z + off.z;
    const moved = (cx - this.lastX) ** 2 + (cz - this.lastZ) ** 2;
    this.refreshT -= this.ctx.engine.realDt;
    const lim = railDrawDist(this.ctx);
    if (lim !== this.lastLim) this.dirty = true;
    if (!this.dirty && (moved < 400 || this.refreshT > 0)) return;
    this.lastLim = lim;
    this.dirty = false;
    this.refreshT = 0.25;
    this.lastX = cx;
    this.lastZ = cz;
    const fd2 = lim * lim;
    const ga = G0.instanceMatrix.array as Float32Array;
    let n = 0;
    for (let s = 0; s < this.nG; s++) {
      if (this.gGone[s]) continue;
      if ((this.gx[s] - cx) ** 2 + (this.gz[s] - cz) ** 2 > fd2) continue;
      for (let k = 0; k < 16; k++) ga[n * 16 + k] = this.gm[s * 16 + k];
      n++;
    }
    G0.count = n;
    G0.visible = n > 0;
    if (n) setUpdateRange(G0.instanceMatrix, n * 16);
    const pa = P0.instanceMatrix.array as Float32Array;
    n = 0;
    for (let s = 0; s < this.nP; s++) {
      if (this.pGone[s]) continue;
      if ((this.px[s] - cx) ** 2 + (this.pz[s] - cz) ** 2 > fd2) continue;
      for (let k = 0; k < 16; k++) pa[n * 16 + k] = this.pm[s * 16 + k];
      n++;
    }
    P0.count = n;
    P0.visible = n > 0;
    if (n) setUpdateRange(P0.instanceMatrix, n * 16);
  }

  setShadows(on: boolean): void {
    for (const m of [this.girders, this.piers]) if (m) m.castShadow = m.receiveShadow = on;
  }

  // ─────────────────────────────── command ───────────────────────────────
  /** Nearest chunk to ABSOLUTE (ax, az) (optionally of track T). */
  nearest(ax: number, az: number, T?: Track): Run | null {
    let best: Run | null = null, bd = Infinity;
    for (const r of this.runs) {
      if (T && r.T !== T) continue;
      const d = (r.cx - ax) ** 2 + (r.cz - az) ** 2;
      if (d < bd) {
        bd = d;
        best = r;
      }
    }
    return best;
  }

  /** Register `r` now and drop its middle pier in `delay` s (+ the next one 0.7 s later: a span drops flat). */
  collapse(r: Run, delay: number): string {
    if (!this.ctx.collapse) return 'error: D03 collapse not running';
    if (!r.h && !this.register(r)) return 'error: viaduct could not be registered';
    let j = -1;
    const mid = Math.floor((r.nb - 1) / 2);
    for (let d = 0; d < r.nb && j < 0; d++) {
      for (const k of [mid + d, mid - d]) if (k >= 0 && k < r.pierOf.length && r.pierOf[k] >= 0) {
        j = k;
        break;
      }
    }
    if (j < 0) return 'error: this viaduct has no pier tall enough to fall';
    this.pending.push({ r, seg: r.nb + j, t: delay });
    if (j + 1 < r.pierOf.length && r.pierOf[j + 1] >= 0) this.pending.push({ r, seg: r.nb + j + 1, t: delay + 0.7 });
    return `the ${r.T.line.name ?? r.T.line.id} viaduct (${Math.round(r.half * 2)} m, ${r.nb} spans, ${Math.round(r.pierH[j + 1])} m piers) loses pier ${j + 1} in ${delay.toFixed(1)} s`;
  }

  /** Middle of the pier that `collapse` will drop (ABSOLUTE s on the track), for the train placement. */
  midS(r: Run): number {
    const k = Math.max(1, Math.floor((r.nb - 1) / 2) + 1);
    return r.T.cum[r.pts[Math.min(r.nb, k)]];
  }

  dispose(): void {
    for (const r of this.runs) {
      if (!r.h) continue;
      try {
        r.h.unregister();
      } catch {
        /* gone */
      }
      const ph = this.ctx.physics;
      for (const c of r.cols) {
        const col = ph.world.getCollider(c);
        if (col) ph.removeCollider(col);
      }
    }
    this.runs.length = 0;
    this.pending.length = 0;
    this.group.removeFromParent();
    for (const m of [this.girders, this.piers]) {
      if (!m) continue;
      m.geometry.dispose();
      m.dispose();
    }
    this.girders = this.piers = null;
  }
}

export type ViaductRun = Run;
export const VIADUCT = { DECK_DROP, BAY };
