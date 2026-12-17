import * as THREE from 'three';
import { arrivalHold } from '../structures/lazyPlaces';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { CONFIG } from '../../config';
import { G, RAPIER, groups } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { biomeIndexOf } from '../../terrain/biomes/registry';
import { BONE } from '../../terrain/bones/kit';
import { newBiomeMix, sampleBiome, weightOf } from '../../terrain/gen/field';
import { hash2 } from '../../terrain/gen/noise';
import { GeoBuf, blob, lin, skull as skullGeo, tube, vertebra as vertebraGeo } from '../../terrain/models/boneGeo';
import { corridorsInRect, type CorridorQuery } from '../../highway/net/corridors';
import { routeMissesJob, warmRegionJob } from '../structures/warmRegion';
import type { WonderDust } from '../wonders/Dust';
import type { CorridorSegment } from '../../core/genTypes';

/**
 * B17-b · The bone-road toll gate: where a road crosses the bone wastes (one per 3.5 km lattice cell whose middle is
 * deep in the wastes, on the nearest straight 'road' corridor segment, pure from the seed: ABSOLUTE), two pairs of
 * tusks cross over the lanes, a lintel of vertebrae on top, a skull booth on the right shoulder on a vertebra plinth,
 * skulls on posts along the approach, and a femur barrier boom across the lanes.
 * - Roll up slowly (< 6 m/s): the boom lifts ("toll paid: one tooth"), the skull posts chime, it drops behind you.
 * - Hit it fast: the boom SHATTERS (D01 bone debris flying on with your speed, a crack, the posts ring a chord, a
 *   slow-mo breath, "TOLL UNPAID"); it grows back 25 s later once you are gone.
 * - Blow it up (any F01 blast within 40 m): the whole gate comes down in a burst of bone + ash, until a world restore.
 * ONE BatchedMesh per built gate (the shared bone material: the warm batching program), ≤ 2 built within 1.5 km, static
 * colliders for the booth and the tusk feet. Root = a top-level scene child (core shifts it).
 */

const CELL = 3500;
const SALT = 6801;
/** Half size of a cell's corridor search square (m). */
const TOLL_R = 1100;
/** ASK-T1-mxrd92xi: the shared cachedOnly corridor query of the sliced cell job (outputs read right after the call). */
const TQ: CorridorQuery = { cachedOnly: true, misses: 0, missKeys: [] };

export interface GateSite {
  key: string;
  ax: number;
  ay: number;
  az: number;
  /** Road direction yaw (forward = (sin, cos)), the corridor half width (m). */
  yaw: number;
  hw: number;
}

interface BuiltGate {
  site: GateSite;
  mesh: THREE.BatchedMesh;
  boomId: number;
  gateId: number;
  cols: RAPIER_T.Collider[];
  /** Boom: 0 closed … 1 up; target; broken (hidden) + regrow timer. */
  lift: number;
  liftTo: number;
  broken: boolean;
  regrow: number;
  /** Seconds since the focus left the gate zone (lowers the boom). */
  away: number;
  /** Boom pivot (gate frame) and the boom's reach. */
  px: number;
  py: number;
  W: number;
  /** Skull posts (gate frame x, z) for the chimes. */
  posts: number[];
}

const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _col = new THREE.Color();
const UP = new THREE.Vector3(0, 1, 0);
const v3 = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);

/** Append `src` transformed by `m` into `dst`. */
function append(dst: GeoBuf, src: GeoBuf, m: THREE.Matrix4): void {
  const base = dst.count;
  const nm = new THREE.Matrix3().getNormalMatrix(m);
  for (let i = 0; i < src.pos.length; i += 3) {
    _v.set(src.pos[i], src.pos[i + 1], src.pos[i + 2]).applyMatrix4(m);
    dst.pos.push(_v.x, _v.y, _v.z);
    _v.set(src.nrm[i], src.nrm[i + 1], src.nrm[i + 2]).applyMatrix3(nm).normalize();
    dst.nrm.push(_v.x, _v.y, _v.z);
    dst.col.push(src.col[i], src.col[i + 1], src.col[i + 2]);
  }
  for (const k of src.idx) dst.idx.push(k + base);
}

let VERT_BUF: GeoBuf | null = null;
let SKULL_BUF: GeoBuf | null = null;
function vertBuf(): GeoBuf {
  if (!VERT_BUF) {
    VERT_BUF = new GeoBuf();
    vertebraGeo(VERT_BUF, 1, BONE.bone, BONE.shade);
  }
  return VERT_BUF;
}
function skullBuf(): GeoBuf {
  if (!SKULL_BUF) {
    SKULL_BUF = new GeoBuf();
    skullGeo(SKULL_BUF, 1, BONE.bone, BONE.socket, false);
  }
  return SKULL_BUF;
}

/** The gate's static geometry (gate frame: x across the road, z along it, y up, origin on the road centre). */
function gateGeometry(W: number, seed: number): { gate: THREE.BufferGeometry; boom: THREE.BufferGeometry; px: number; py: number; posts: number[] } {
  const g = new GeoBuf();
  const cOld = lin(BONE.old, new THREE.Color());
  const cBone = lin(BONE.bone, new THREE.Color());
  const cShade = lin(BONE.shade, new THREE.Color());
  const H = 15 + W * 0.35;
  // two pairs of tusks crossing over the lanes
  for (const z of [-7, 7]) {
    for (const side of [-1, 1]) {
      const x0 = side * (W + 1.5);
      tube(g, [v3(x0, -1.5, z), v3(x0 + side * 2.5, H * 0.55, z + side * 0.6), v3(-side * W * 0.25, H * 1.12, z), v3(-side * W * 0.62, H * 0.86, z - side * 0.5)], 1.7, 0.22, 9, cOld, 0.4, true, side + 3 + z);
    }
  }
  // the lintel: a row of vertebrae along the top, a beam of bone under it
  const n = Math.max(5, Math.round((W * 2) / 3.2));
  for (let k = 0; k < n; k++) {
    const x = -W + ((k + 0.5) / n) * W * 2;
    const yy = H * 1.02 - Math.abs(x / W) * 1.2;
    _q.setFromAxisAngle(UP, Math.PI / 2);
    _m.compose(_w.set(x, yy, 0), _q, _s.set(1.25, 1.25, 1.25));
    append(g, vertBuf(), _m);
  }
  tube(g, [v3(-W - 1, H * 0.95 - 1.6, 0), v3(0, H * 0.98 - 1.5, 0), v3(W + 1, H * 0.95 - 1.6, 0)], 0.9, 0.9, 8, cShade, 0.5, true, 9);
  for (const z of [-7, 7]) tube(g, [v3(-W * 0.6, H * 0.9, z), v3(0, H * 0.96, z * 0.5), v3(W * 0.6, H * 0.9, 0)], 0.5, 0.5, 6, cBone, 0.3, true, 11);
  // the booth: a skull on a plinth of three vertebrae, on the right shoulder (+X), snout toward the road (−X)
  const bx = W + 4.5;
  for (let k = 0; k < 3; k++) {
    _q.setFromAxisAngle(new THREE.Vector3(0, 0, 1), Math.PI / 2);
    _m.compose(_w.set(bx, 1.1 + k * 2.3, 0), _q, _s.set(1.9, 1.9, 1.9));
    append(g, vertBuf(), _m);
  }
  _q.setFromAxisAngle(UP, Math.PI);
  _m.compose(_w.set(bx, 8.6, 0), _q, _s.set(7, 5.6, 5.4));
  append(g, skullBuf(), _m);
  // a lantern of amber glass in its jaw (vertex colour only)
  blob(g, v3(bx - 3, 7.2, 0), 0.6, 0.6, 0.6, 6, new THREE.Color(1.6, 0.85, 0.3), 0.05, seed);
  // skull posts along the approach, both sides, both ways
  const posts: number[] = [];
  for (const z of [-26, -48, 26, 48]) {
    for (const side of [-1, 1]) {
      const x = side * (W + 2.2);
      tube(g, [v3(x, -0.5, z), v3(x, 2.2, z), v3(x, 4.2, z)], 0.28, 0.2, 6, cOld, 0.3, true, z + side);
      _q.setFromAxisAngle(UP, side > 0 ? Math.PI : 0);
      _m.compose(_w.set(x, 4.9, z), _q, _s.set(1.5, 1.2, 1.2));
      append(g, skullBuf(), _m);
      posts.push(x, z);
    }
  }
  // the boom: a femur from the booth across the lanes (its own geometry, rotated about the pivot)
  const b = new GeoBuf();
  const px = W - 0.2;
  const py = 1.25;
  tube(b, [v3(px, py, 0), v3(px - W * 0.66, py, 0), v3(px - W * 1.33, py + 0.05, 0), v3(-W + 0.6, py, 0)], 0.42, 0.36, 8, cBone, 0.7, true, 21);
  // pivot post
  tube(g, [v3(px, -0.5, 0), v3(px, 0.6, 0), v3(px, py - 0.2, 0)], 0.55, 0.45, 6, cShade, 0.3, true, 23);
  return { gate: g.toGeometry(), boom: b.toGeometry(), px, py, posts };
}

export class TollGates {
  private readonly cells = new Map<string, GateSite | null>();
  private queue: [number, number][] = [];
  private queued = new Set<string>();
  private working = false;
  /** ASK-T1-mxrd92xi: the cell being searched (sliced) and its key. */
  private job: Generator<void, void, void> | null = null;
  private jobKey = '';
  readonly built = new Map<string, BuiltGate>();
  /** Gates blown down (until a world restore). */
  readonly wrecked = new Set<string>();
  private scanT = 0;
  private mix = newBiomeMix();
  private prev = new THREE.Vector3();
  private havePrev = false;
  private slowT = 0;
  readonly stats = { gates: 0, built: 0, paid: 0, smashed: 0, wrecked: 0 };

  constructor(
    private ctx: GameContext,
    private material: THREE.Material,
    private dust: WonderDust,
  ) {}

  // ─────────────────────────────── placement (pure) ───────────────────────────────

  /** The gate of lattice cell (i, j), or null (computed once, may route nearby corridors: call sliced). */
  cell(i: number, j: number): GateSite | null {
    const key = `${i}_${j}`;
    const hit = this.cells.get(key);
    if (hit !== undefined) return hit;
    let out: GateSite | null = null;
    try {
      out = this.compute(i, j);
    } catch (err) {
      console.warn('[bones] toll gate placement failed', err);
      out = null;
    }
    this.store(key, out);
    return out;
  }

  /** The lattice point of cell (i, j) when it lies deep enough in the wastes (cheap: one biome sample), else null. */
  private centre(i: number, j: number): { x: number; z: number } | null {
    const seed = CONFIG.game.seed;
    const bi = biomeIndexOf('bones');
    if (bi < 0) return null;
    const cx = (i + 0.25 + 0.5 * hash2(seed, i, j, SALT)) * CELL;
    const cz = (j + 0.25 + 0.5 * hash2(seed, i, j, SALT + 1)) * CELL;
    if (weightOf(sampleBiome(cx, cz, seed, this.mix), bi) < 0.6) return null;
    return { x: cx, z: cz };
  }

  /**
   * ASK-T1-mxrd92xi: cell (i, j) as a sliced job. The corridor query of a cold 2.2 km square routed every nearby edge
   * in ONE call (0.5–0.8 s frames after a teleport into the wastes): its region is warmed piece by piece first
   * (`warmRegionJob`: routes through the sliced generator, airport cells, pads), then the query runs cachedOnly; a
   * route the LRU dropped meanwhile is routed sliced again (3 tries, then the plain query).
   */
  private *cellJob(i: number, j: number): Generator<void, void, void> {
    const key = `${i}_${j}`;
    if (this.cells.has(key)) return;
    const c = this.centre(i, j);
    if (c) {
      yield* warmRegionJob(c.x - TOLL_R, c.z - TOLL_R, c.x + TOLL_R, c.z + TOLL_R);
      for (let t = 0; t < 3 && !this.cells.has(key); t++) {
        yield;
        let segs: CorridorSegment[] | null = null;
        try {
          segs = corridorsInRect(c.x - TOLL_R, c.z - TOLL_R, c.x + TOLL_R, c.z + TOLL_R, TQ);
        } catch {
          segs = null;
        }
        if (segs && !TQ.misses) {
          this.store(key, this.pick(i, j, c.x, c.z, segs));
          return;
        }
        const keys = TQ.missKeys!.slice();
        if (!keys.length) break; // airport-cell misses: the plain query below
        yield* routeMissesJob(keys);
      }
    }
    this.cell(i, j);
  }

  private store(key: string, out: GateSite | null): void {
    if (this.cells.has(key)) return;
    this.cells.set(key, out);
    if (out) this.stats.gates++;
  }

  private compute(i: number, j: number): GateSite | null {
    const c = this.centre(i, j);
    if (!c) return null;
    return this.pick(i, j, c.x, c.z, corridorsInRect(c.x - TOLL_R, c.z - TOLL_R, c.x + TOLL_R, c.z + TOLL_R));
  }

  /** The gate on the nearest flat straight road segment to the cell's lattice point. */
  private pick(i: number, j: number, cx: number, cz: number, segs: readonly CorridorSegment[]): GateSite | null {
    const seed = CONFIG.game.seed;
    const bi = biomeIndexOf('bones');
    let best: GateSite | null = null;
    let bd = Infinity;
    for (const s of segs) {
      if (s.kind !== 'road') continue;
      const dx = s.bx - s.ax;
      const dz = s.bz - s.az;
      const len = Math.sqrt(dx * dx + dz * dz);
      if (len < 6 || Math.abs(s.yb - s.ya) / len > 0.05 || s.halfWidth > 22) continue;
      const mx = (s.ax + s.bx) / 2;
      const mz = (s.az + s.bz) / 2;
      const d = (mx - cx) ** 2 + (mz - cz) ** 2;
      if (d >= bd) continue;
      if (weightOf(sampleBiome(mx, mz, seed, this.mix), bi) < 0.8) continue;
      bd = d;
      best = { key: `t${i}_${j}`, ax: mx, ay: (s.ya + s.yb) / 2, az: mz, yaw: Math.atan2(dx, dz), hw: s.halfWidth };
    }
    return best;
  }

  /** Known gates (computed cells) within r of an ABSOLUTE point, nearest first. */
  known(ax: number, az: number, r: number): GateSite[] {
    const out: GateSite[] = [];
    for (const g of this.cells.values()) if (g && (g.ax - ax) ** 2 + (g.az - az) ** 2 < r * r) out.push(g);
    return out.sort((a, b) => (a.ax - ax) ** 2 + (a.az - az) ** 2 - ((b.ax - ax) ** 2 + (b.az - az) ** 2));
  }

  /** Synchronous search (commands): the nearest gate within `rings` cells of an ABSOLUTE point. */
  findNear(ax: number, az: number, rings = 3): GateSite | null {
    const ci = Math.floor(ax / CELL);
    const cj = Math.floor(az / CELL);
    let best: GateSite | null = null;
    let bd = Infinity;
    for (let r = 0; r <= rings; r++) {
      for (let dj = -r; dj <= r; dj++) {
        for (let di = -r; di <= r; di++) {
          if (Math.max(Math.abs(di), Math.abs(dj)) !== r) continue;
          const g = this.cell(ci + di, cj + dj);
          if (!g) continue;
          const d = (g.ax - ax) ** 2 + (g.az - az) ** 2;
          if (d < bd) {
            bd = d;
            best = g;
          }
        }
      }
      if (best) return best;
    }
    return best;
  }

  private enqueueCells(ax: number, az: number): void {
    const ci = Math.floor(ax / CELL);
    const cj = Math.floor(az / CELL);
    for (let dj = -1; dj <= 1; dj++) {
      for (let di = -1; di <= 1; di++) {
        const key = `${ci + di}_${cj + dj}`;
        if (this.cells.has(key) || this.queued.has(key)) continue;
        this.queued.add(key);
        this.queue.push([ci + di, cj + dj]);
      }
    }
    if (this.queue.length && !this.working) {
      this.working = true;
      this.ctx.tasks.enqueue('bones.toll', () => {
        // a cold cell = the road corridors of its 2 km square: never during an arrival (ASK-T1-mxr31e5j), and warmed
        // in ≤ 2 ms slices (ASK-T1-mxrd92xi: one cell was 0.5–0.8 s in a single call)
        if (arrivalHold(this.ctx)) return false;
        const t0 = performance.now();
        try {
          do {
            if (!this.job) {
              const c = this.queue.shift();
              if (!c) {
                this.working = false;
                return true;
              }
              this.job = this.cellJob(c[0], c[1]);
              this.jobKey = `${c[0]}_${c[1]}`;
            }
            if (this.job.next().done) {
              this.queued.delete(this.jobKey);
              this.job = null;
            }
          } while (performance.now() - t0 < 1.5);
        } catch (err) {
          console.warn('[bones] toll gate scan failed', err);
          this.queued.delete(this.jobKey);
          this.job = null;
        }
        return false;
      });
    }
  }

  // ─────────────────────────────── build ───────────────────────────────

  private build(site: GateSite): void {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const W = Math.max(5, site.hw - 1);
    const { gate, boom, px, py, posts } = gateGeometry(W, site.ax | 0);
    const nv = gate.getAttribute('position').count + boom.getAttribute('position').count;
    const ni = gate.getIndex()!.count + boom.getIndex()!.count;
    const mesh = new THREE.BatchedMesh(2, nv, ni, this.material);
    mesh.name = `bones.toll.${site.key}`;
    mesh.userData.owner = 'bones';
    mesh.castShadow = ctx.quality.level !== 'low';
    mesh.receiveShadow = true;
    mesh.frustumCulled = false;
    const gId = mesh.addInstance(mesh.addGeometry(gate));
    const bId = mesh.addInstance(mesh.addGeometry(boom));
    mesh.setColorAt(gId, _col.setRGB(1, 1, 1));
    mesh.setColorAt(bId, _col.setRGB(1, 1, 1));
    gate.dispose();
    boom.dispose();
    const lx = site.ax - o.x;
    const lz = site.az - o.z;
    let y = site.ay;
    try {
      y = ctx.highways?.roadHeightAt(lx, lz, site.ay) ?? site.ay;
    } catch {
      /* keep */
    }
    mesh.position.set(lx, y, lz);
    mesh.rotation.y = site.yaw;
    mesh.updateMatrixWorld(true);
    ctx.engine.scene.add(mesh);
    const g: BuiltGate = { site, mesh, boomId: bId, gateId: gId, cols: [], lift: 0, liftTo: 0, broken: false, regrow: 0, away: 99, px, py, W, posts };
    this.colliders(g);
    this.built.set(site.key, g);
    this.stats.built++;
  }

  private colliders(g: BuiltGate): void {
    const w = this.ctx.physics?.world;
    if (!w) return;
    const box = (x: number, y: number, z: number, hx: number, hy: number, hz: number): void => {
      this.toLocal(g, x, y, z, _v);
      _q.setFromAxisAngle(UP, g.site.yaw);
      try {
        const c = w.createCollider(RAPIER.ColliderDesc.cuboid(hx, hy, hz).setTranslation(_v.x, _v.y, _v.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setFriction(0.6).setCollisionGroups(groups(G.WORLD, G.ALL)));
        this.ctx.physics.tag(c, { kind: 'staticProp', material: 'rock' });
        g.cols.push(c);
      } catch {
        /* world gone */
      }
    };
    box(g.W + 4.5, 5, 0, 3.4, 5, 3);
    for (const z of [-7, 7]) for (const side of [-1, 1]) box(side * (g.W + 2.4), 3, z, 1.4, 3, 1.4);
  }

  private dropBuilt(key: string, g: BuiltGate): void {
    const ph = this.ctx.physics;
    for (const c of g.cols) {
      try {
        ph.removeCollider(c);
      } catch {
        /* gone */
      }
    }
    g.cols.length = 0;
    g.mesh.removeFromParent();
    g.mesh.dispose();
    this.built.delete(key);
  }

  /** Gate frame → LOCAL. */
  private toLocal(g: BuiltGate, x: number, y: number, z: number, out: THREE.Vector3): THREE.Vector3 {
    const p = g.mesh.position;
    const c = Math.cos(g.site.yaw);
    const s = Math.sin(g.site.yaw);
    return out.set(p.x + x * c + z * s, p.y + y, p.z - x * s + z * c);
  }

  /** LOCAL → gate frame. */
  private toGate(g: BuiltGate, x: number, y: number, z: number, out: THREE.Vector3): THREE.Vector3 {
    const p = g.mesh.position;
    const c = Math.cos(g.site.yaw);
    const s = Math.sin(g.site.yaw);
    const dx = x - p.x;
    const dz = z - p.z;
    return out.set(dx * c - dz * s, y - p.y, dx * s + dz * c);
  }

  // ─────────────────────────────── events ───────────────────────────────

  /** A blast (LOCAL): a gate within 40 m comes down. */
  onBlast(pos: THREE.Vector3, tier: string): void {
    if (tier === 'small') return;
    for (const [key, g] of this.built) {
      if (g.mesh.position.distanceTo(pos) > 40 + (tier === 'nuke' ? 400 : tier === 'huge' ? 30 : 0)) continue;
      this.wreck(key, g);
    }
  }

  private wreck(key: string, g: BuiltGate): void {
    const dmg = this.ctx.damage;
    this.toLocal(g, 0, 8, 0, _v);
    try {
      dmg?.debris.burst(_v.clone(), { count: 16, size: 1.6, look: 'bone', color: BONE.bone, speed: 16 });
      this.toLocal(g, g.W + 4.5, 8, 0, _w);
      dmg?.debris.burst(_w.clone(), { count: 6, size: 2.2, look: 'bone', color: BONE.old, speed: 10 });
    } catch {
      /* optional */
    }
    this.dust.impact(_v.x, g.mesh.position.y, _v.z, 40, 0.7, 8);
    this.ctx.events.emit('bones.sfx', { kind: 'crack', position: _v.clone(), freq: 0, gain: 1 });
    this.wrecked.add(g.site.key);
    this.stats.wrecked++;
    this.dropBuilt(key, g);
  }

  /** World restore: the wrecked gates stand again (next pass rebuilds them). */
  restore(): void {
    this.wrecked.clear();
    for (const g of this.built.values()) {
      g.broken = false;
      g.mesh.setVisibleAt(g.boomId, true);
    }
  }

  // ─────────────────────────────── per frame ───────────────────────────────

  update(dt: number, realDt: number, active: boolean): void {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const cam = ctx.engine.camera.position;
    if (this.slowT > 0) {
      this.slowT -= realDt;
      if (this.slowT <= 0) ctx.game.holdTimeScale('bones.toll', null);
    }
    if ((this.scanT -= realDt) <= 0) {
      this.scanT = 1.5;
      if (active) this.enqueueCells(cam.x + o.x, cam.z + o.z);
      // build / drop
      for (const [key, g] of this.built) {
        const d = Math.sqrt((g.site.ax - o.x - cam.x) ** 2 + (g.site.az - o.z - cam.z) ** 2);
        if (d > 2200 || !active) this.dropBuilt(key, g);
      }
      if (active && this.built.size < 2) {
        for (const s of this.known(cam.x + o.x, cam.z + o.z, 1500)) {
          if (this.built.has(s.key) || this.wrecked.has(s.key)) continue;
          if (this.built.size >= 2) break;
          this.build(s);
        }
      }
    }
    if (!this.built.size) {
      this.havePrev = false;
      return;
    }
    // the focus' velocity (any mode: car, truck, ragdoll, plane low over the road)
    const f = ctx.control?.active?.focus ?? cam;
    if (!this.havePrev || dt <= 0) {
      this.prev.copy(f);
      this.havePrev = true;
      return;
    }
    const vx = (f.x - this.prev.x) / Math.max(1e-3, dt);
    const vy = (f.y - this.prev.y) / Math.max(1e-3, dt);
    const vz = (f.z - this.prev.z) / Math.max(1e-3, dt);
    const px = this.prev.x;
    const pz = this.prev.z;
    this.prev.copy(f);
    const speed = Math.sqrt(vx * vx + vz * vz);
    if (speed > 400) return; // a teleport
    for (const g of this.built.values()) this.stepGate(g, f, px, pz, vx, vy, vz, speed, dt, realDt);
  }

  private stepGate(g: BuiltGate, f: THREE.Vector3, px: number, pz: number, vx: number, vy: number, vz: number, speed: number, dt: number, realDt: number): void {
    const a = this.toGate(g, f.x, f.y, f.z, _v);
    const prevZ = this.toGate(g, px, f.y, pz, _w).z;
    const inLanes = Math.abs(a.x) < g.W + 1 && a.y > -3 && a.y < 7;
    if (g.broken) {
      g.regrow -= realDt;
      if (g.regrow <= 0 && (Math.abs(a.z) > 60 || !inLanes)) {
        g.broken = false;
        g.lift = 0;
        g.liftTo = 0;
        g.mesh.setVisibleAt(g.boomId, true);
        this.toLocal(g, 0, g.py, 0, _v);
        this.dust.puff(_v.x, _v.y, _v.z, 0, 1, 0, g.W * 0.8, 0.3, 4, 0.35, 0, 0.5);
      }
    } else if (inLanes && Math.abs(a.z) < 18) {
      // crossing the boom line this frame (or right on it) while it is down → smashed
      const crossed = (prevZ < 0) !== (a.z < 0) || Math.abs(a.z) < 1.2;
      if (crossed && g.lift < 0.6 && speed > 9) this.smash(g, vx, vy, vz, speed);
      else if (speed < 6 && Math.abs(a.z) < 14 && g.liftTo < 1) {
        g.liftTo = 1;
        this.stats.paid++;
        this.chime(g, false);
        this.ctx.events.emit('toast', { text: '🦷 Toll paid: one tooth. The bone gate lifts.', ms: 2200 });
      }
      g.away = 0;
    } else {
      g.away += realDt;
      if (g.away > 3 && g.liftTo > 0) g.liftTo = 0;
    }
    if (g.lift !== g.liftTo) {
      g.lift += Math.sign(g.liftTo - g.lift) * Math.min(Math.abs(g.liftTo - g.lift), dt / 1.3);
      // boom matrix: T(pivot) · Rz(−lift · 80°) · T(−pivot)
      const ang = -g.lift * 1.4;
      _m.makeTranslation(g.px, g.py, 0);
      _m2.makeRotationZ(ang);
      _m.multiply(_m2);
      _m2.makeTranslation(-g.px, -g.py, 0);
      _m.multiply(_m2);
      g.mesh.setMatrixAt(g.boomId, _m);
    }
  }

  private smash(g: BuiltGate, vx: number, vy: number, vz: number, speed: number): void {
    const ctx = this.ctx;
    g.broken = true;
    g.regrow = 25;
    g.mesh.setVisibleAt(g.boomId, false);
    this.stats.smashed++;
    // the femur in four pieces flying on with you
    const dmg = ctx.damage;
    for (let k = 0; k < 4; k++) {
      const x = g.px - (k + 0.5) * ((g.W * 2 - 0.8) / 4);
      this.toLocal(g, x, g.py, 0, _v);
      _q.setFromAxisAngle(UP, g.site.yaw + Math.PI / 2 + (Math.random() - 0.5) * 0.4);
      try {
        dmg?.debris.spawn({
          position: _v.clone(),
          quaternion: _q.clone(),
          half: new THREE.Vector3(0.38, 0.38, (g.W * 2) / 9),
          shape: 'cylinder',
          look: 'bone',
          color: BONE.bone,
          velocity: new THREE.Vector3(vx * 0.75 + (Math.random() - 0.5) * 4, Math.max(0, vy) + 5 + Math.random() * 5, vz * 0.75 + (Math.random() - 0.5) * 4),
          angular: new THREE.Vector3((Math.random() - 0.5) * 9, (Math.random() - 0.5) * 9, (Math.random() - 0.5) * 9),
          mass: 60,
          life: 40,
          collide: 'world',
        });
      } catch {
        /* pool full */
      }
    }
    this.toLocal(g, 0, g.py, 0, _v);
    this.dust.puff(_v.x, _v.y, _v.z, vx * 0.2, 2, vz * 0.2, g.W * 0.7, 0.4, 5, 0.5, 0.1, 0.5);
    ctx.events.emit('bones.sfx', { kind: 'crack', position: _v.clone(), freq: 0, gain: 0.8 });
    this.chime(g, true);
    ctx.cameraRig.blastShake?.(0.35, 0.5, 0.05);
    ctx.events.emit('toast', { text: `💀 TOLL UNPAID at ${Math.round(speed * 3.6)} km/h — the Bone Road remembers`, ms: 2600 });
    // a slow-mo breath when you see it close
    if (ctx.engine.camera.position.distanceTo(_v) < 60 && this.slowT <= 0) {
      ctx.game.holdTimeScale('bones.toll', 0.35);
      this.slowT = 0.7;
    }
  }

  /** The skull posts ring: a rising arpeggio (paid) or a dissonant chord all at once (smashed). */
  private chime(g: BuiltGate, angry: boolean): void {
    const notes = angry ? [110, 116.5, 155.6, 164.8] : [220, 261.6, 329.6, 440];
    for (let k = 0; k < g.posts.length / 2 && k < 4; k++) {
      this.toLocal(g, g.posts[k * 2], 5, g.posts[k * 2 + 1], _v);
      const ev = { kind: 'bell' as const, position: _v.clone(), freq: notes[k % notes.length], gain: angry ? 0.8 : 0.45 };
      if (angry || k === 0) this.ctx.events.emit('bones.sfx', ev);
      else setTimeout(() => this.ctx.events.emit('bones.sfx', ev), k * 180);
    }
  }

  dispose(): void {
    this.ctx.tasks.cancel('bones.toll');
    this.job = null;
    this.working = false;
    for (const [key, g] of [...this.built]) this.dropBuilt(key, g);
    if (this.slowT > 0) this.ctx.game.holdTimeScale('bones.toll', null);
  }
}
