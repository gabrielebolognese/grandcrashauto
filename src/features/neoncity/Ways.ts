import * as THREE from 'three';
import { CONFIG } from '../../config';
import { G, groups, RAPIER } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { setUpdateRange } from '../../core/nogc';
import { hash2 } from '../../terrain/gen/noise';
import { neonDistrictAt, newNeonDistrict } from '../../terrain/neon/districts';
import { NEON_DISTRICT_RGB } from '../../terrain/neon/kit';
import { DECK_T, DECK_W, LANES, type Metro, type Way } from './gen';
import { unitBox } from './geometry';
import { createDeckMaterial, createStreakMaterial, MAX_WAYS } from './materials';
import type { StructureHandle } from '../collapse/types';
import { reportError } from '../../core/debugOverlay';
import { lin } from './Towers';

const _sph = new THREE.Sphere();
const DQ = newNeonDistrict();
/** Streak quad segments along the trail. */
const SEGS = 4;

/** One deck piece / pier / cap of the current metropolis (ABSOLUTE, static). */
interface Piece {
  kind: number;
  way: number;
  /** Index of the piece along its way (deck: segment q→q+1; pier: point q). */
  q: number;
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  sx: number;
  sy: number;
  sz: number;
  r: number;
  g: number;
  b: number;
  seed: number;
  /** Collider handles while built (else null), hidden (fallen). */
  col: number | null;
  hidden: boolean;
  /** D03: the live frame (LOCAL, no scale) once it moved; offset along the frame's Y for pier parts. */
  frame: Float32Array | null;
  dy: number;
  fallen: boolean;
  /** Its collider belongs to a registered D03 section: keep it. */
  pinned: boolean;
}

/** A D03 chain over SEC_N spans of one way (fixed boundaries: stable registration). */
interface Section {
  way: number;
  q0: number;
  n: number;
  cx: number;
  cz: number;
  handle: StructureHandle | null;
  deck: number[];
  piers: number[][];
  nDeck: number;
  quiet: boolean;
}
const SEC_N = 16;

/**
 * B27 · Elevated expressways: deck pieces (one per resampled 50 m segment), pier columns + caps every 100 m, all in
 * ONE InstancedMesh (unit box, the deck shader tells them apart), rebuilt with the towers (distance + frustum), plus
 * the light-trail traffic: ≤ 2048 streaks in ONE additive InstancedMesh, animated entirely in the vertex shader along
 * the lane polylines stored in a float DataTexture (one row per way, points relative to the metropolis centre).
 * Deck / pier colliders within `colR` of the focus.
 */
export class Ways {
  readonly root = new THREE.Group();
  metro: Metro | null = null;
  pieces: Piece[] = [];
  private mesh: THREE.InstancedMesh | null = null;
  private deckAttr: THREE.InstancedBufferAttribute | null = null;
  private mat: THREE.ShaderMaterial | null = null;
  private geo: THREE.BufferGeometry | null = null;
  private cap = 0;
  // streaks
  streaks: THREE.InstancedMesh | null = null;
  private sMat: THREE.ShaderMaterial | null = null;
  private sGeo: THREE.InstancedBufferGeometry | null = null;
  private tex: THREE.DataTexture | null = null;
  private wayInfo: THREE.Vector4[] = [];
  readonly metroLocal = new THREE.Vector3();
  /** Real cars' window on the streaks: (way row, s0, s1, on) — those streaks are hidden. */
  readonly hide = { value: new THREE.Vector4(0, 0, 0, 0) };
  streakCount = 0;
  /** aS (row, s0, speed, offset) per streak: CPU copy (real cars read it). */
  sData: Float32Array = new Float32Array(0);
  drawn = 0;
  private frustum = new THREE.Frustum();

  constructor(private readonly ctx: GameContext) {
    this.root.name = 'neoncity.ways';
    this.root.userData.perfOwner = 'neoncity';
  }

  init(): void {
    this.geo = unitBox();
    this.mat = createDeckMaterial();
    this.ctx.engine.scene.add(this.root);
  }

  materials(): THREE.Material[] {
    const out: THREE.Material[] = [];
    if (this.mat) out.push(this.mat);
    if (this.sMat) out.push(this.sMat);
    return out;
  }

  deckGeometry(): THREE.BufferGeometry | null {
    return this.geo;
  }

  /** Build the pieces + streak data of a metropolis (null = none). */
  setMetro(m: Metro | null, streakCap: number): void {
    if (m === this.metro) return;
    this.clearSections();
    this.clearColliders();
    this.metro = m;
    this.pieces = [];
    this.disposeStreaks();
    if (this.mesh) {
      this.root.remove(this.mesh);
      this.mesh.geometry.dispose();
      this.mesh.dispose();
      this.mesh = null;
    }
    if (!m || !this.geo || !this.mat) return;
    for (const w of m.ways) this.addPieces(m, w);
    this.buildSections(m);
    this.cap = this.pieces.length;
    const geo = this.geo.clone();
    const deck = new Float32Array(this.cap * 4);
    this.deckAttr = new THREE.InstancedBufferAttribute(deck, 4);
    this.deckAttr.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('aDeck', this.deckAttr);
    const mesh = new THREE.InstancedMesh(geo, this.mat, Math.max(1, this.cap));
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(Math.max(1, this.cap) * 3), 3);
    mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
    mesh.count = 0;
    mesh.frustumCulled = false;
    mesh.name = 'neoncity.decks';
    mesh.userData.perfOwner = 'neoncity';
    this.mesh = mesh;
    this.root.add(mesh);
    this.buildStreaks(m, streakCap);
  }

  private addPieces(m: Metro, w: Way): void {
    const p = w.pts;
    const segs = w.closed ? w.n : w.n - 1;
    const ground = m.y;
    for (let q = 0; q < segs; q++) {
      const a = q;
      const b = (q + 1) % w.n;
      const ax = p[a * 3];
      const ay = p[a * 3 + 1];
      const az = p[a * 3 + 2];
      const bx = p[b * 3];
      const by = p[b * 3 + 1];
      const bz = p[b * 3 + 2];
      const dx = bx - ax;
      const dz = bz - az;
      const len = Math.sqrt(dx * dx + dz * dz);
      const mx = (ax + bx) * 0.5;
      const mz = (az + bz) * 0.5;
      const dq = neonDistrictAt(mx, mz, DQ, CONFIG.game.seed);
      const ci = dq.index * 3;
      this.pieces.push({
        kind: 0, way: w.idx, q, x: mx, y: (ay + by) * 0.5 - DECK_T * 0.5, z: mz, yaw: Math.atan2(dx, dz), pitch: Math.atan2(by - ay, len),
        sx: DECK_W, sy: DECK_T, sz: len + 1.2, r: lin(NEON_DISTRICT_RGB[ci]), g: lin(NEON_DISTRICT_RGB[ci + 1]), b: lin(NEON_DISTRICT_RGB[ci + 2]),
        seed: hash2(m.seed, w.idx, q, 27300), col: null, hidden: false, frame: null, dy: 0, fallen: false, pinned: false,
      });
    }
    // piers every other point where the deck is ≥ 8 m up
    for (let q = 0; q < w.n; q += 2) {
      const x = p[q * 3];
      const y = p[q * 3 + 1];
      const z = p[q * 3 + 2];
      const top = y - DECK_T;
      if (top - ground < 8) continue;
      // direction at the point (for the cap's yaw)
      const a = Math.max(0, q - 1);
      const b = Math.min(w.n - 1, q + 1);
      const yaw = Math.atan2(p[b * 3] - p[a * 3], p[b * 3 + 2] - p[a * 3 + 2]);
      const dq = neonDistrictAt(x, z, DQ, CONFIG.game.seed);
      const ci = dq.index * 3;
      const r = lin(NEON_DISTRICT_RGB[ci]);
      const g = lin(NEON_DISTRICT_RGB[ci + 1]);
      const bb = lin(NEON_DISTRICT_RGB[ci + 2]);
      const colH = top - 2.4 - (ground - 1);
      this.pieces.push({ kind: 1, way: w.idx, q, x, y: ground - 1 + colH * 0.5, z, yaw, pitch: 0, sx: 4.2, sy: colH, sz: 4.2, r, g, b: bb, seed: hash2(m.seed, w.idx, q, 27301), col: null, hidden: false, frame: null, dy: 0, fallen: false, pinned: false });
      this.pieces.push({ kind: 2, way: w.idx, q, x, y: top - 1.2, z, yaw, pitch: 0, sx: DECK_W - 3, sy: 2.4, sz: 5, r, g, b: bb, seed: hash2(m.seed, w.idx, q, 27302), col: null, hidden: false, frame: null, dy: 0, fallen: false, pinned: false });
    }
  }

  /** Rebuild the visible deck instances (root re-based at rootAbs like the towers). */
  rebuild(frustum: THREE.Frustum, camAx: number, camAz: number, offX: number, offZ: number, rootAbsX: number, rootAbsZ: number, drawR: number): void {
    const mesh = this.mesh;
    if (!mesh || !this.deckAttr) return;
    this.frustum.copy(frustum);
    this.root.position.set(rootAbsX - offX, 0, rootAbsZ - offZ);
    const M = mesh.instanceMatrix.array as Float32Array;
    const C = mesh.instanceColor!.array as Float32Array;
    const D = this.deckAttr.array as Float32Array;
    const r2 = drawR * drawR;
    let n = 0;
    for (const pc of this.pieces) {
      if (pc.hidden) continue;
      const d2 = (pc.x - camAx) ** 2 + (pc.z - camAz) ** 2;
      if (d2 > r2) continue;
      if (pc.frame) _sph.center.set(pc.frame[12], pc.frame[13], pc.frame[14]);
      else _sph.center.set(pc.x - offX, pc.y, pc.z - offZ);
      _sph.radius = Math.max(pc.sx, pc.sy, pc.sz) * 0.75;
      if (!this.frustum.intersectsSphere(_sph)) continue;
      if (pc.frame) writeFrame(M, n * 16, pc.frame, pc.dy, rootAbsX - offX, rootAbsZ - offZ, pc.sx, pc.sy, pc.sz);
      else writeBox(M, n * 16, pc.x - rootAbsX, pc.y, pc.z - rootAbsZ, pc.yaw, pc.pitch, pc.sx, pc.sy, pc.sz);
      C[n * 3] = pc.r;
      C[n * 3 + 1] = pc.g;
      C[n * 3 + 2] = pc.b;
      D[n * 4] = pc.kind;
      D[n * 4 + 1] = pc.seed;
      D[n * 4 + 2] = pc.way;
      D[n * 4 + 3] = 0;
      n++;
    }
    mesh.count = n;
    mesh.visible = n > 0;
    this.drawn = n;
    if (n > 0) {
      setUpdateRange(mesh.instanceMatrix, n * 16);
      mesh.instanceMatrix.needsUpdate = true;
      setUpdateRange(mesh.instanceColor!, n * 3);
      mesh.instanceColor!.needsUpdate = true;
      setUpdateRange(this.deckAttr, n * 4);
      this.deckAttr.needsUpdate = true;
    }
  }

  // ─────────────────────────────── streaks ───────────────────────────────

  private buildStreaks(m: Metro, cap: number): void {
    const ways = m.ways.slice(0, MAX_WAYS);
    let maxN = 2;
    for (const w of ways) maxN = Math.max(maxN, w.n);
    const W = Math.min(4096, maxN);
    const H = MAX_WAYS;
    const data = new Float32Array(W * H * 4);
    this.wayInfo = [];
    let total = 0;
    for (let r = 0; r < H; r++) {
      const w = ways[r];
      if (!w) {
        this.wayInfo.push(new THREE.Vector4(2, 1, 0, 1));
        continue;
      }
      const n = Math.min(W, w.n);
      for (let q = 0; q < n; q++) {
        const o = (r * W + q) * 4;
        data[o] = w.pts[q * 3] - m.ax;
        data[o + 1] = w.pts[q * 3 + 1];
        data[o + 2] = w.pts[q * 3 + 2] - m.az;
        data[o + 3] = 0;
      }
      this.wayInfo.push(new THREE.Vector4(n, w.step, w.closed ? 1 : 0, w.len));
      total += w.len;
    }
    const tex = new THREE.DataTexture(data, W, H, THREE.RGBAFormat, THREE.FloatType);
    tex.minFilter = THREE.NearestFilter;
    tex.magFilter = THREE.NearestFilter;
    tex.generateMipmaps = false;
    tex.needsUpdate = true;
    this.tex = tex;
    // the streak quad: x along the trail (0 = head … 1 = tail), y across (−1 … 1)
    const base = new THREE.BufferGeometry();
    const pos: number[] = [];
    const idx: number[] = [];
    for (let i = 0; i <= SEGS; i++) {
      const x = i / SEGS;
      pos.push(x, -1, 0, x, 1, 0);
      if (i < SEGS) {
        const a = i * 2;
        idx.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);
      }
    }
    base.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    base.setIndex(idx);
    const geo = new THREE.InstancedBufferGeometry();
    geo.index = base.index;
    geo.setAttribute('position', base.getAttribute('position'));
    const N = Math.max(1, cap);
    const aS = new Float32Array(N * 4);
    const aC = new Float32Array(N * 4);
    // streaks per way ∝ length; per streak: lane, start, speed, colour (heads white, tails red, a few neon cars)
    let q = 0;
    for (let r = 0; r < ways.length && q < N; r++) {
      const w = ways[r];
      const share = r === ways.length - 1 ? N - q : Math.round((N * w.len) / Math.max(1, total));
      for (let k = 0; k < share && q < N; k++, q++) {
        const h1 = hash2(m.seed, r, k, 27400);
        const h2 = hash2(m.seed, r, k, 27401);
        const h3 = hash2(m.seed, r, k, 27402);
        const lane = Math.floor(h1 * LANES.length) % LANES.length;
        const off = LANES[lane];
        const fwd = off > 0;
        const speed = (24 + 22 * h2) * (fwd ? 1 : -1) * (Math.abs(off) > 4 ? 0.85 : 1.1);
        aS[q * 4] = r;
        aS[q * 4 + 1] = h3 * w.len;
        aS[q * 4 + 2] = speed;
        aS[q * 4 + 3] = off;
        // colours (linear HDR): forward lanes = white headlights, backward = red tails, 12 % neon
        const h4 = hash2(m.seed, r, k, 27403);
        let cr: number;
        let cg: number;
        let cb: number;
        if (h4 < 0.12) {
          const di = Math.floor(h4 * 41.7) % 5;
          cr = lin(NEON_DISTRICT_RGB[di * 3]) * 3;
          cg = lin(NEON_DISTRICT_RGB[di * 3 + 1]) * 3;
          cb = lin(NEON_DISTRICT_RGB[di * 3 + 2]) * 3;
        } else if (fwd) {
          cr = 2.6;
          cg = 2.5;
          cb = 2.3 + 0.6 * h2;
        } else {
          cr = 3.2;
          cg = 0.18 + 0.2 * h2;
          cb = 0.12;
        }
        aC[q * 4] = cr;
        aC[q * 4 + 1] = cg;
        aC[q * 4 + 2] = cb;
        aC[q * 4 + 3] = 12 + 22 * hash2(m.seed, r, k, 27404);
      }
    }
    this.streakCount = q;
    this.sData = aS;
    geo.setAttribute('aS', new THREE.InstancedBufferAttribute(aS, 4));
    geo.setAttribute('aC', new THREE.InstancedBufferAttribute(aC, 4));
    geo.instanceCount = q;
    this.metroLocal.set(m.ax - this.ctx.origin.offset.x, 0, m.az - this.ctx.origin.offset.z);
    const mat = createStreakMaterial(tex, this.wayInfo, this.metroLocal, this.hide);
    const mesh = new THREE.InstancedMesh(geo, mat, Math.max(1, q));
    // the shader positions everything (identity instance matrices are never read)
    mesh.count = q;
    mesh.frustumCulled = false;
    mesh.renderOrder = 2;
    mesh.name = 'neoncity.streaks';
    mesh.userData.noOriginShift = true;
    mesh.userData.perfOwner = 'neoncity';
    this.ctx.engine.scene.add(mesh);
    this.streaks = mesh;
    this.sMat = mat;
    this.sGeo = geo;
    base.dispose();
  }

  /** Visible streak count (quality). */
  setStreakCount(n: number): void {
    if (!this.streaks || !this.sGeo) return;
    const c = Math.max(0, Math.min(this.streakCount, n));
    this.streaks.count = c;
    this.sGeo.instanceCount = c;
  }

  /** Per frame: the metropolis centre in LOCAL coordinates (uniform; no instance rewrite on origin shifts). */
  frame(offX: number, offZ: number): void {
    const m = this.metro;
    if (!m) return;
    this.metroLocal.set(m.ax - offX, 0, m.az - offZ);
  }

  private disposeStreaks(): void {
    if (this.streaks) {
      this.streaks.removeFromParent();
      this.streaks.dispose();
      this.streaks = null;
    }
    this.sGeo?.dispose();
    this.sGeo = null;
    this.sMat?.dispose();
    this.sMat = null;
    this.tex?.dispose();
    this.tex = null;
    this.streakCount = 0;
  }

  // ─────────────────────────────── colliders ───────────────────────────────

  /** Create / remove deck + pier colliders around a focus (ABSOLUTE); ≤ budget per call. Returns work done. */
  colliders(fx: number, fz: number, radius: number, budget: number): number {
    const phys = this.ctx.physics;
    if (!phys?.world) return 0;
    const off = this.ctx.origin.offset;
    const r2 = radius * radius;
    const out2 = (radius + 200) ** 2;
    let done = 0;
    for (const pc of this.pieces) {
      if (done >= budget) break;
      const d2 = (pc.x - fx) ** 2 + (pc.z - fz) ** 2;
      if (pc.col === null && !pc.hidden && !pc.fallen && d2 < r2) {
        const q = _q.setFromEuler(_e.set(-pc.pitch, pc.yaw, 0, 'YXZ'));
        const desc = RAPIER.ColliderDesc.cuboid(pc.sx * 0.5, pc.sy * 0.5, pc.sz * 0.5)
          .setTranslation(pc.x - off.x, pc.y, pc.z - off.z)
          .setRotation({ x: q.x, y: q.y, z: q.z, w: q.w })
          .setCollisionGroups(groups(G.WORLD))
          .setFriction(pc.kind === 0 ? 1 : 0.5);
        const col = phys.world.createCollider(desc);
        phys.tag(col, pc.kind === 0 ? { kind: 'road', material: 'asphalt', data: { neoncity: 'deck' } } : { kind: 'building', material: 'concrete', data: { neoncity: 'pier' } });
        pc.col = col.handle;
        done++;
      } else if (pc.col !== null && !pc.pinned && (d2 > out2 || pc.hidden)) {
        this.removeCol(pc);
        done++;
      }
    }
    return done;
  }

  private makeCol(pc: Piece): void {
    if (pc.col !== null) return;
    const phys = this.ctx.physics;
    const off = this.ctx.origin.offset;
    const q = _q.setFromEuler(_e.set(-pc.pitch, pc.yaw, 0, 'YXZ'));
    const desc = RAPIER.ColliderDesc.cuboid(pc.sx * 0.5, pc.sy * 0.5, pc.sz * 0.5)
      .setTranslation(pc.x - off.x, pc.y, pc.z - off.z)
      .setRotation({ x: q.x, y: q.y, z: q.z, w: q.w })
      .setCollisionGroups(groups(G.WORLD))
      .setFriction(pc.kind === 0 ? 1 : 0.5);
    const col = phys.world.createCollider(desc);
    phys.tag(col, pc.kind === 0 ? { kind: 'road', material: 'asphalt', data: { neoncity: 'deck' } } : { kind: 'building', material: 'concrete', data: { neoncity: 'pier' } });
    pc.col = col.handle;
  }

  removeCol(pc: Piece): void {
    if (pc.col === null) return;
    const w = this.ctx.physics.world;
    const c = w.getCollider(pc.col);
    if (c) w.removeCollider(c, false);
    pc.col = null;
    pc.pinned = false;
  }

  clearColliders(): void {
    for (const pc of this.pieces) this.removeCol(pc);
  }

  // ─────────────────────────────── D03 sections ───────────────────────────────

  private sections: Section[] = [];
  private secT = 0;
  /** Spans that fell (status). */
  spansDown = 0;

  private buildSections(m: Metro): void {
    this.sections = [];
    const deckOf = new Map<number, number>();
    const pierOf = new Map<number, number[]>();
    this.pieces.forEach((pc, i) => {
      const key = pc.way * 100000 + pc.q;
      if (pc.kind === 0) deckOf.set(key, i);
      else {
        const l = pierOf.get(key) ?? [];
        l.push(i);
        pierOf.set(key, l);
      }
    });
    for (const w of m.ways) {
      const segs = w.closed ? w.n : w.n - 1;
      for (let q0 = 0; q0 < segs; q0 += SEC_N) {
        const n = Math.min(SEC_N, segs - q0);
        if (n < 3) continue;
        const deck: number[] = [];
        const piers: number[][] = [];
        for (let k = 0; k < n; k++) {
          const d = deckOf.get(w.idx * 100000 + ((q0 + k) % w.n));
          if (d !== undefined) deck.push(d);
        }
        for (let k = 1; k < n; k++) piers.push(pierOf.get(w.idx * 100000 + ((q0 + k) % w.n)) ?? []);
        const mid = (q0 + Math.floor(n / 2)) % w.n;
        this.sections.push({ way: w.idx, q0, n, cx: w.pts[mid * 3], cz: w.pts[mid * 3 + 2], handle: null, deck, piers, nDeck: 0, quiet: false });
      }
    }
  }

  /** Register / drop D03 chains around the focus (ABSOLUTE), ≤ 1 registration per call. */
  sectionsUpdate(fx: number, fz: number, dt: number): void {
    const col = this.ctx.collapse;
    const m = this.metro;
    if (!col || !m) return;
    this.secT -= dt;
    if (this.secT > 0) return;
    this.secT = 0.4;
    let regs = 1;
    for (const sec of this.sections) {
      const d = Math.sqrt((sec.cx - fx) ** 2 + (sec.cz - fz) ** 2);
      if (!sec.handle && d < 1000 && regs > 0) {
        // a section with a fallen span stays a static wreck
        if (sec.deck.some((i) => this.pieces[i].fallen)) continue;
        this.register(sec, m);
        regs--;
      } else if (sec.handle && d > 1900) this.unregister(sec);
    }
  }

  private register(sec: Section, m: Metro): void {
    const col = this.ctx.collapse;
    const w = m.ways[sec.way];
    if (!col || !w) return;
    const off = this.ctx.origin.offset;
    const pts: THREE.Vector3[] = [];
    for (let k = 0; k <= sec.n; k++) {
      const q = (sec.q0 + k) % w.n;
      pts.push(new THREE.Vector3(w.pts[q * 3] - off.x, w.pts[q * 3 + 1] - DECK_T * 0.5, w.pts[q * 3 + 2] - off.z));
    }
    const pierIdx: number[] = [];
    const pierParts: number[][] = [];
    for (let k = 1; k < sec.n; k++) {
      const parts = sec.piers[k - 1];
      if (!parts.length) continue;
      pierIdx.push(k);
      pierParts.push(parts);
    }
    // every piece of the section gets its collider now and keeps it while the chain lives
    for (const i of sec.deck) {
      const pc = this.pieces[i];
      if (!pc.hidden) {
        this.makeCol(pc);
        pc.pinned = true;
      }
    }
    for (const parts of pierParts) {
      for (const i of parts) {
        const pc = this.pieces[i];
        if (!pc.hidden && pc.kind === 1) {
          this.makeCol(pc);
          pc.pinned = true;
        }
      }
    }
    try {
      sec.quiet = false;
      const h = col.chain({
        points: pts,
        width: DECK_W,
        thickness: DECK_T,
        piers: pierIdx,
        material: 'concrete',
        massPerM: 26000,
        maxSeg: 80,
        riders: true,
        group: `nc-way-${sec.way}`,
        name: 'neoncity.expressway',
        write: (i, mm) => this.chainWrite(sec, pierParts, pts, i, mm),
        onLand: () => this.spansDown++,
      });
      sec.handle = h;
      sec.nDeck = sec.deck.length;
      for (let i = 0; i < sec.deck.length; i++) {
        const c = this.pieces[sec.deck[i]].col;
        if (c !== null) h.bindColliders?.(i, [c]);
      }
      for (let j = 0; j < pierParts.length; j++) {
        const c = pierParts[j].map((i) => this.pieces[i].col).filter((x): x is number => x !== null);
        if (c.length) h.bindColliders?.(sec.nDeck + j, c);
      }
    } catch (err) {
      reportError('[neoncity] expressway chain failed', err);
      sec.handle = null;
    }
  }

  private chainWrite(sec: Section, pierParts: number[][], pts: THREE.Vector3[], i: number, mm: THREE.Matrix4 | null): void {
    if (sec.quiet) return;
    if (i < sec.nDeck) {
      const pc = this.pieces[sec.deck[i]];
      if (!pc) return;
      if (!mm) pc.hidden = true;
      else {
        pc.frame = pc.frame ?? new Float32Array(16);
        mm.toArray(pc.frame);
        pc.dy = 0;
        pc.fallen = true;
      }
      this.moved = true;
      return;
    }
    const j = i - sec.nDeck;
    const parts = pierParts[j];
    if (!parts) return;
    // D03's pier box: from the ground to the deck bottom; our column + cap ride it with their offsets
    void pts;
    for (const pi of parts) {
      const pc = this.pieces[pi];
      if (!mm) {
        pc.hidden = true;
        continue;
      }
      const g = this.metro?.y ?? 0;
      // the D03 pier centre = (ground + deck bottom) / 2 at rest; our parts' rest centres are pc.y
      const deckBottom = pc.kind === 2 ? pc.y + 1.2 : pc.y + pc.sy * 0.5 + 2.4;
      const d03c = (g + deckBottom) * 0.5;
      pc.dy = pc.y - d03c;
      pc.frame = pc.frame ?? new Float32Array(16);
      mm.toArray(pc.frame);
      pc.fallen = true;
    }
    this.moved = true;
  }

  /** Set when D03 moved a piece (the system rebuilds the instances). */
  moved = false;

  /** Floating origin: the stored D03 frames are LOCAL. */
  shift(dx: number, dz: number): void {
    for (const pc of this.pieces) {
      if (!pc.frame) continue;
      pc.frame[12] -= dx;
      pc.frame[14] -= dz;
    }
  }

  private unregister(sec: Section): void {
    const h = sec.handle;
    sec.handle = null;
    sec.quiet = true;
    try {
      h?.unregister();
    } catch {
      /* gone */
    }
    for (const i of sec.deck) this.pieces[i].pinned = false;
    for (const parts of sec.piers) for (const i of parts) this.pieces[i].pinned = false;
  }

  private clearSections(): void {
    for (const sec of this.sections) if (sec.handle) this.unregister(sec);
    this.sections = [];
  }

  /** World restore: every span back in place (sections re-register around you). */
  restoreAll(): void {
    for (const sec of this.sections) if (sec.handle) this.unregister(sec);
    for (const pc of this.pieces) {
      pc.hidden = false;
      pc.fallen = false;
      pc.frame = null;
      pc.dy = 0;
      if (pc.col !== null) this.removeCol(pc);
    }
    this.spansDown = 0;
    this.secT = 0;
    this.moved = true;
  }

  dispose(): void {
    this.clearSections();
    this.clearColliders();
    this.disposeStreaks();
    if (this.mesh) {
      this.mesh.geometry.dispose();
      this.mesh.dispose();
    }
    this.mesh = null;
    this.geo?.dispose();
    this.mat?.dispose();
    this.root.removeFromParent();
  }
}

const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _mm = new THREE.Matrix4();
const _pp = new THREE.Vector3();
const _ss = new THREE.Vector3();

/** A D03 frame (LOCAL) · T(0, dy, 0) · S, relative to the root (root LOCAL position = (rx, 0, rz)). */
function writeFrame(M: Float32Array, o: number, f: Float32Array, dy: number, rx: number, rz: number, sx: number, sy: number, sz: number): void {
  _mm.fromArray(f);
  const e = _mm.elements;
  // T(0, dy, 0) in the frame: translate along its Y axis
  e[12] += e[4] * dy - rx;
  e[13] += e[5] * dy;
  e[14] += e[6] * dy - rz;
  for (let c = 0; c < 3; c++) {
    e[c] *= sx;
    e[4 + c] *= sy;
    e[8 + c] *= sz;
  }
  for (let i = 0; i < 16; i++) M[o + i] = e[i];
}

/** Column-major T·R(yaw, pitch)·S into M at o. */
function writeBox(M: Float32Array, o: number, x: number, y: number, z: number, yaw: number, pitch: number, sx: number, sy: number, sz: number): void {
  _q.setFromEuler(_e.set(-pitch, yaw, 0, 'YXZ'));
  _mm.compose(_pp.set(x, y, z), _q, _ss.set(sx, sy, sz));
  const e = _mm.elements;
  for (let i = 0; i < 16; i++) M[o + i] = e[i];
}
