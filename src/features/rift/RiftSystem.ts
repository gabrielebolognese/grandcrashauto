import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { warmMaterials } from '../../core/warm';
import { CONFIG } from '../../config';
import { Rng, hash32 } from '../../core/rng';
import type { CameraOverride, CameraOverridePose, GameContext } from '../../game/contracts';
import type { WaterInfo } from '../../terrain/gen/water';
import { CELL, RAMP } from '../../fx/textures';
import { playerPose } from '../../game/coreCommands';
import { clamp, fxKit, groundAt, rr, waterAt } from '../meteors/util';
import { flatZone } from '../quake/Fault';
import { RC, type RiftSize } from './config';
import { RIFT_MAX, RIFT_UNIFORMS, RIFT_WATER, riftCentre, riftEdges, riftJag, riftOpen, riftTaper, type RiftShapeLike } from './hooks';
import { buildChasmGeometry, chasmMaterial, warmGeometry, type ChasmData } from './Chasm';
import { RiftSound } from './sound';

/**
 * T4-N04 · the rift system: a seeded line (ABSOLUTE frame + 3 sines) unzips from its origin at 180 m/s and widens
 * to W over T; the ground over the gap is discarded by the patched ground materials (hooks.ts), the chasm mesh draws
 * the walls / magma / seam / falls (Chasm.ts). Here: sampling (sliced through ctx.tasks), the uniforms, bodies over
 * the gap (WORLD filter bit off → they fall, bounce off the walls, splash in the magma), the tilting edge band, lots /
 * trees / props / road slabs / decks along the line near the player, the sea inflow (falls, fill, steam, boats),
 * Rift Run (JUMP IT ring + slow-mo under-cam) and Close (the walls slam back, a rubble ridge, a quake).
 * Everything kept across frames is ABSOLUTE (or y only): no originShift handler needed.
 */

export type RiftPhase = 'build' | 'open' | 'still' | 'closing';

export interface RiftOpts {
  /** Unit XZ axis (the line runs along it). */
  dirX: number;
  dirZ: number;
  /** Snap through the city centre. */
  city?: boolean;
  /** Extend to the nearest coast: the sea pours in. */
  sea?: boolean;
  source?: string;
}

interface Crossing {
  s: number;
  y: number;
  done: boolean;
}

export class Rift implements RiftShapeLike {
  id = 0;
  slot = 0;
  size: RiftSize = 'rift';
  phase: RiftPhase = 'build';
  frozen = false;
  source = '';
  // shape (hooks.RiftShapeLike)
  ax = 0;
  az = 0;
  dx = 1;
  dz = 0;
  s0 = 0;
  s1 = 0;
  taperL = 1;
  clock = 0;
  T = 50;
  Wnow = 0;
  seam = 180;
  cell = 4;
  seedOff = 0;
  reach = 0;
  wav = new Float64Array(9);
  W = 60;
  depth = 400;
  closeT = 0;
  // sampling
  data: ChasmData | null = null;
  bi = 0;
  ci = 0;
  crackPts: { s: number[]; n: number[]; hw: number; tA: number }[] = [];
  mesh: THREE.Mesh | null = null;
  mat: THREE.ShaderMaterial | null = null;
  // sea
  wantSea = false;
  coastS = NaN;
  seaSign = 0;
  waterY = 0;
  floorY = -400;
  fillY = -1e4;
  fillT = 0;
  falls = false;
  steamT = 0;
  // along the line
  segs = new Uint8Array(0);
  roadSeg = new Uint8Array(0);
  decks: Crossing[] = [];
  trenchS = NaN;
  trenchT = 0;
  overlayOff: (() => void) | null = null;
  swallowed = 0;
  quakeDone = false;
  task: { cancel(): void } | null = null;

  /** Point on the line (ABSOLUTE) for (s, n). */
  absX(s: number, n: number): number {
    return this.ax + this.dx * s - this.dz * n;
  }
  absZ(s: number, n: number): number {
    return this.az + this.dz * s + this.dx * n;
  }
  get L(): number {
    return this.s1 - this.s0;
  }
}

// ── body tracking (SoA; handles as f64) ──
const MAXB = 96;
const MAXC = 256;
const CAND = 96;
const qH = new Float64Array(CAND);
let qN = 0;
const qK = new Float64Array(16);
let qKN = 0;
const qF = new Float64Array(32);
let qFN = 0;
function qVisit(col: RAPIER_T.Collider): boolean {
  const b = col.parent();
  if (b && b.isDynamic()) {
    const h = b.handle;
    for (let i = 0; i < qN; i++) if (qH[i] === h) return true;
    if (qN < CAND) qH[qN++] = h;
  } else if (b && b.isKinematic()) {
    if (qKN < qK.length) qK[qKN++] = col.handle;
  } else if (qFN < qF.length) qF[qFN++] = col.handle;
  return true;
}

const _e = new Float64Array(2);
const _e2 = new Float64Array(2);
const _p = new THREE.Vector3();
const _q = new THREE.Vector3();
const _v = new THREE.Vector3();
const _bt = new THREE.Vector3();
const _bv = new THREE.Vector3();
const _rot = { x: 0, y: 0, z: 0, w: 1 };
const _t = { x: 0, y: 0, z: 0 };
const _imp = { x: 0, y: 0, z: 0 };
const _m = new THREE.Matrix4();
const _up = new THREE.Vector3(0, 1, 0);
const _qq = new THREE.Quaternion();
const _sc = new THREE.Vector3();
const _hidden = new THREE.Matrix4().makeScale(0, 0, 0);
const _sn = { s: 0, n: 0 };
const _eul = new THREE.Euler();

export interface RunState {
  /** A clearable (or not) crossing ahead: ring shown. */
  active: boolean;
  clear: boolean;
  gap: number;
  dist: number;
  need: number;
}

export class RiftSystem {
  readonly name = 'rift';
  readonly rifts: Rift[] = [];
  private nextId = 1;
  private sound: RiftSound;
  private warmGeo: THREE.BufferGeometry | null = null;
  // swallowed bodies
  private bH = new Float64Array(MAXB);
  private bRift = new Float64Array(MAXB);
  private bState = new Uint8Array(MAXB);
  private bC0 = new Uint16Array(MAXB);
  private bCN = new Uint8Array(MAXB);
  private bPl = new Uint8Array(MAXB);
  private bT = new Float32Array(MAXB);
  private bLip = new Float32Array(MAXB);
  private bN = 0;
  private cH = new Float64Array(MAXC);
  private cG = new Float64Array(MAXC);
  private cN = 0;
  private box: RAPIER_T.Cuboid | null = null;
  private scanT = 0;
  private fxT = 0;
  private shakeT = 0;
  private lotQ: { set: string; lot: number; x: number; z: number }[] = [];
  private lotT = 0;
  private lotSeen = new Set<string>();
  // player fall (lip cam)
  private lipOn = false;
  private lipT = 0;
  private lipAX = 0;
  private lipAZ = 0;
  private lipY = 0;
  private resetAsked = false;
  // rift run
  readonly run: RunState = { active: false, clear: false, gap: 0, dist: 0, need: 0 };
  private runT = 0;
  private ring: THREE.Mesh | null = null;
  private ringMat: THREE.MeshBasicMaterial | null = null;
  private wasAir = false;
  private toAX = 0;
  private toAZ = 0;
  private jump: Rift | null = null;
  private jumpSide = 0;
  private jumpCine = false;
  private lastSide = 0;
  private lastRift: Rift | null = null;
  private camT = 0;
  runs = 0;
  bestRun = 0;
  /** ?rifttest: a half-open rift 120 m ahead right after autostart (a smoke run draws every shader once). */
  private test = typeof location !== 'undefined' && new URLSearchParams(location.search).has('rifttest');
  private testT = 0;
  /** Set by index.ts (the JUMP IT chip label). */
  uiUpdate?: (realDt: number) => void;
  // rubble ridge
  private rubble: THREE.InstancedMesh | null = null;
  private rubbleN = 0;
  private rubbleW = 0;
  private offs: (() => void)[] = [];
  private lip: CameraOverride;
  private under: CameraOverride;

  constructor(readonly ctx: GameContext) {
    this.sound = new RiftSound(ctx);
    const self = this;
    this.lip = {
      owner: 'rift',
      blendIn: 0.5,
      blendOut: 0.4,
      shake: true,
      cancellable: false,
      pose(_dt: number, out: CameraOverridePose): boolean {
        if (!self.lipOn) return false;
        const o = self.ctx.origin.offset;
        out.pos.set(self.lipAX - o.x, self.lipY, self.lipAZ - o.z);
        const car = self.ctx.vehicle.state.position;
        _m.lookAt(out.pos, car, _up);
        out.quat.setFromRotationMatrix(_m);
        out.fov = 50;
        return true;
      },
    };
    this.under = {
      owner: 'rift',
      blendIn: 0.35,
      blendOut: 0.6,
      shake: false,
      cancellable: true,
      pose(dt: number, out: CameraOverridePose): boolean {
        self.camT += dt;
        if (self.camT > RC.run.camS || self.ctx.game.mode !== 'car') return false;
        const st = self.ctx.vehicle.state;
        const P = st.position;
        const f = st.forward;
        const fl = Math.sqrt(f.x * f.x + f.z * f.z) || 1;
        const fx = f.x / fl, fz = f.z / fl;
        // under and a little behind the car, looking down past it into the magma
        out.pos.set(P.x - fx * 4.5 + fz * 1.5, P.y - 2.2, P.z - fz * 4.5 - fx * 1.5);
        _q.set(P.x + fx * 9, P.y - 38, P.z + fz * 9);
        _m.lookAt(out.pos, _q, _up);
        out.quat.setFromRotationMatrix(_m);
        out.fov = 72;
        return true;
      },
      pivot(): THREE.Vector3 | null {
        return self.ctx.vehicle.state.position;
      },
    };
  }

  init(): void {
    const ctx = this.ctx;
    this.warmGeo = warmGeometry();
    const wm = chasmMaterial(0);
    warmMaterials(ctx, [{ material: wm, geometry: this.warmGeo }]);
    // ring (JUMP IT)
    const rg = new THREE.RingGeometry(3.2, 4, 40);
    this.ringMat = new THREE.MeshBasicMaterial({ color: 0xffa040, transparent: true, opacity: 0.85, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide, fog: false });
    this.ringMat.name = 'rift.ring';
    const ring = new THREE.Mesh(rg, this.ringMat);
    ring.name = 'rift.ring';
    ring.userData.owner = 'rift';
    ring.visible = false;
    ring.renderOrder = 5;
    ctx.engine.scene.add(ring);
    this.ring = ring;
    warmMaterials(ctx, [{ material: this.ringMat }]);
    // rubble ridge
    const bg = new THREE.DodecahedronGeometry(1, 0);
    const bm = new THREE.MeshStandardMaterial({ color: 0x6b5a4a, roughness: 1, flatShading: true });
    bm.name = 'rift.rubble';
    const rb = new THREE.InstancedMesh(bg, bm, RC.rubble);
    rb.name = 'rift.rubble';
    rb.userData.owner = 'rift';
    rb.frustumCulled = false;
    rb.castShadow = true;
    rb.receiveShadow = true;
    for (let i = 0; i < RC.rubble; i++) rb.setMatrixAt(i, _hidden);
    rb.count = 0;
    ctx.engine.scene.add(rb);
    this.rubble = rb;
    warmMaterials(ctx, [{ material: bm, instanced: true, shadow: true }]);
    const ev = ctx.events;
    this.offs.push(
      ev.on('carReset', () => this.onReset()),
      ev.on('physicsBudget.cleanup', () => this.clearAll()),
      ev.on('damage.restored', (e) => {
        if (!e.near) this.clearAll();
      }),
    );
    RIFT_WATER.fn = null;
  }

  // ─────────────────────────────── API ───────────────────────────────

  /** Open a rift through a LOCAL point. Returns a report ('ok: …' / 'error: …'). */
  open(x: number, z: number, size: RiftSize, o: RiftOpts): string {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    while (this.rifts.length >= Math.min(RIFT_MAX, RC.max)) this.remove(this.rifts[0], true);
    const r = new Rift();
    r.id = this.nextId++;
    r.size = size;
    r.source = o.source ?? 'command';
    r.slot = this.freeSlot();
    let ax = x + off.x, az = z + off.z;
    if (o.city) {
      const b = CONFIG.world.cityBounds;
      ax = (b.minX + b.maxX) / 2;
      az = (b.minZ + b.maxZ) / 2;
    }
    let dx = o.dirX, dz = o.dirZ;
    const dl = Math.sqrt(dx * dx + dz * dz);
    if (dl < 1e-3) {
      dx = 1;
      dz = 0;
    } else {
      dx /= dl;
      dz /= dl;
    }
    const L = RC.length[size] ?? 8000;
    r.W = RC.width[size] ?? 60;
    r.T = RC.openS[size] ?? 50;
    r.depth = RC.depth;
    r.seam = RC.seamSpeed;
    let s0 = -L / 2, s1 = L / 2;
    let seaNote = '';
    if (o.sea) {
      const c = this.coastDir(ax, az, L / 2 + RC.seaReach);
      if (c) {
        dx = c.x;
        dz = c.z;
        s1 = Math.min(L / 2 + RC.seaReach, Math.max(L / 2, c.d + Math.max(300, L * RC.taper * 1.2)));
        s0 = Math.min(-L * 0.25, s1 - L);
        r.wantSea = true;
        seaNote = `, reaching the coast ${(c.d / 1000).toFixed(1)} km away`;
      } else seaNote = ' (no coast within reach: dry rift)';
    }
    r.dx = dx;
    r.dz = dz;
    r.s0 = s0;
    r.s1 = s1;
    r.taperL = Math.max(30, RC.taper * (s1 - s0));
    // seeded wiggle: 3 sines, slopes ≤ ~0.25 rad together
    const rng = Rng.from(CONFIG.game.seed, Math.round(ax), Math.round(az), hash32(r.id, 7177));
    const Ls = s1 - s0;
    const ks = [(Math.PI * 2) / (Ls * rng.range(1.2, 1.8)), (Math.PI * 2) / (Ls * rng.range(0.28, 0.45)), (Math.PI * 2) / (Ls * rng.range(0.07, 0.12))];
    const slopes = [0.1, 0.075, 0.045];
    let c0 = 0, amp = 0;
    for (let k = 0; k < 3; k++) {
      const a = (slopes[k] / ks[k]) * (rng.chance(0.5) ? 1 : -1);
      const ph = rng.range(0, Math.PI * 2);
      r.wav[k * 3] = a;
      r.wav[k * 3 + 1] = ks[k];
      r.wav[k * 3 + 2] = ph;
      c0 += a * Math.sin(ph);
      amp += Math.abs(a);
    }
    // shift the anchor so the line passes exactly through the chosen point at s = 0
    r.ax = ax + dz * c0;
    r.az = az - dx * c0;
    r.seedOff = Math.floor(rng.range(0, 997));
    r.cell = Math.max(RC.cellMin, Ls / RC.cells);
    r.reach = amp + r.W * 0.7 + 4;
    r.Wnow = r.W;
    const nb = Math.floor(Ls / r.cell) + 1;
    r.data = {
      n: nb,
      s0,
      cell: r.cell,
      hC: new Float32Array(nb),
      hL: new Float32Array(nb),
      hR: new Float32Array(nb),
      sea: new Uint8Array(nb),
      fill: new Uint8Array(nb),
      cracks: [],
    };
    r.segs = new Uint8Array(Math.ceil(Ls / 64) + 1);
    r.roadSeg = new Uint8Array(r.segs.length);
    // side cracks (seeded): branch at the final lip, 30–60° off the axis
    const nc = size === 'crack' ? 3 : size === 'rift' ? rng.int(4, 5) : 6;
    for (let k = 0; k < nc; k++) {
      const sb = rng.range(s0 + 0.2 * Ls, s1 - 0.2 * Ls);
      const side = rng.chance(0.5) ? 1 : -1;
      const fs = rng.chance(0.5) ? 1 : -1;
      let th = (rng.range(30, 60) * Math.PI) / 180;
      const len = rng.range(40, size === 'crack' ? 140 : 300);
      const pts = { s: [] as number[], n: [] as number[], hw: rng.range(1, 3), tA: Math.abs(sb) / r.seam + 0.55 * r.T };
      let s = sb;
      let n = riftCentre(r, sb) + side * 0.5 * r.W * riftTaper(r, sb) * riftJag(r, sb, side) * 0.98;
      const st = 8;
      for (let d = 0; d <= len; d += st) {
        pts.s.push(s);
        pts.n.push(n);
        th = clamp(th + rng.range(-0.18, 0.18), 0.35, 1.2);
        s += Math.cos(th) * fs * st;
        n += Math.sin(th) * side * st;
      }
      r.crackPts.push(pts);
    }
    this.rifts.push(r);
    // the first rumble now (the sampling takes a second or two)
    ctx.cameraRig.shake(0.12, 1.5);
    this.sound.tear(this.nearPoint(r, _p), 0.8);
    r.task = ctx.tasks.enqueue('rift', () => this.sample(r), 2);
    ctx.events.emit('rift.open', { id: r.id, size, x: ax, z: az, sea: r.wantSea });
    return `ok: rift #${r.id} (${size}: ${(Ls / 1000).toFixed(1)} km, ${r.W} m wide in ${r.T} s, 400 m deep)${seaNote}: the seam runs out at ${r.seam} m/s`;
  }

  /** Freeze (stop widening now) / unfreeze. */
  freeze(on?: boolean): string {
    const r = this.newest();
    if (!r) return 'error: no rift';
    r.frozen = on === undefined ? !r.frozen : on;
    return `ok: rift #${r.id} ${r.frozen ? 'frozen (stops widening)' : 'widening again'}`;
  }

  /** Close the newest rift (or all): the walls slam back in closeS, a rubble ridge, a quake. */
  close(all = false): string {
    let n = 0;
    for (const r of this.rifts) {
      if (r.phase === 'closing' || (!all && r !== this.newest())) continue;
      if (r.phase === 'build') {
        this.remove(r, true);
        n++;
        continue;
      }
      r.phase = 'closing';
      r.closeT = 0;
      n++;
      this.sound.crunch(this.nearPoint(r, _p), 1.2);
      this.ctx.cameraRig.shake(0.35, 2);
    }
    return n ? `ok: ${n} rift(s) closing (${RC.closeS} s): a pressure ridge of rubble along the line` : 'error: no rift to close';
  }

  clearAll(): number {
    const n = this.rifts.length;
    while (this.rifts.length) this.remove(this.rifts[0], true);
    this.clearRubble();
    this.lotQ.length = 0;
    this.lotSeen.clear();
    return n;
  }

  newest(): Rift | null {
    for (let i = this.rifts.length - 1; i >= 0; i--) if (this.rifts[i].phase !== 'closing') return this.rifts[i];
    return null;
  }

  /** The newest live rift's narrowest crossing (width ≥ 8 m) within ±2 km of its origin: ABSOLUTE point + axis normal. */
  narrowest(): { x: number; z: number; nx: number; nz: number; w: number } | null {
    const r = this.newest();
    if (!r || r.phase === 'build') return null;
    let best = Infinity, bs = 0;
    const a = Math.max(r.s0 + r.taperL, -2000), b = Math.min(r.s1 - r.taperL, 2000);
    for (let s = a; s <= b; s += 20) {
      const w = riftEdges(r, s, _e);
      if (w >= 8 && w < best) {
        best = w;
        bs = s;
      }
    }
    if (!Number.isFinite(best)) {
      // nothing open yet: the origin (it opens first)
      bs = 0;
      best = riftEdges(r, 0, _e);
    }
    const c = riftCentre(r, bs);
    return { x: r.absX(bs, c), z: r.absZ(bs, c), nx: -r.dz, nz: r.dx, w: best };
  }

  status(): Record<string, unknown> {
    return {
      rifts: this.rifts.map((r) => ({
        id: r.id,
        size: r.size,
        phase: r.phase,
        km: +(r.L / 1000).toFixed(1),
        widthAtOrigin: +riftEdges(r, 0, _e).toFixed(1),
        W: r.W,
        clock: +r.clock.toFixed(1),
        frozen: r.frozen,
        sea: r.falls,
        fillY: r.falls ? Math.round(r.fillY) : null,
        swallowed: r.swallowed,
        x: Math.round(r.ax),
        z: Math.round(r.az),
      })),
      falling: this.bN,
      run: this.run.active ? { gap: Math.round(this.run.gap), dist: Math.round(this.run.dist), need: Math.round(this.run.need * 3.6), clear: this.run.clear } : null,
      runs: this.runs,
      bestRun: Math.round(this.bestRun),
    };
  }

  // ─────────────────────────────── build ───────────────────────────────

  private freeSlot(): number {
    for (let s = 0; s < RIFT_MAX; s++) if (!this.rifts.some((r) => r.slot === s)) return s;
    return 0;
  }

  /** Nearest coast (unit dir + distance) within reach of an ABSOLUTE point, or null. */
  private coastDir(ax: number, az: number, reach: number): { x: number; z: number; d: number } | null {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    let best: { x: number; z: number; d: number } | null = null;
    for (let k = 0; k < 24; k++) {
      const a = (k / 24) * Math.PI * 2;
      const x = Math.sin(a), z = Math.cos(a);
      for (let d = 150; d <= reach; d += 150) {
        if (best && d >= best.d) break;
        const lx = ax + x * d - off.x, lz = az + z * d - off.z;
        let wet = false;
        try {
          wet = (ctx.world.oceanDistance?.(lx, lz) ?? 0) > 20 || ctx.world.isDeepWater(lx, lz);
        } catch {
          wet = false;
        }
        if (wet) {
          best = { x, z, d };
          break;
        }
      }
    }
    return best;
  }

  /** Sliced sampling (ground heights, water, roads, decks, crack points), then the mesh. false = call again. */
  private sample(r: Rift): boolean {
    const ctx = this.ctx;
    const d = r.data;
    if (!d || !this.rifts.includes(r)) return true;
    const off = ctx.origin.offset;
    const me = playerPose(ctx).position;
    const t0 = performance.now();
    let coarse = false;
    const T = ctx.terrain;
    try {
      while (r.bi < d.n && performance.now() - t0 < 1.6) {
        const i = r.bi++;
        const s = d.s0 + i * d.cell;
        const c = riftCentre(r, s);
        const tp = riftTaper(r, s);
        const x = r.absX(s, c) - off.x, z = r.absZ(s, c) - off.z;
        const far = (x - me.x) * (x - me.x) + (z - me.z) * (z - me.z) > 2500 * 2500;
        if (far !== coarse) {
          T?.setCoarse?.(far);
          coarse = far;
        }
        const hc = groundAt(ctx, x, z);
        d.hC[i] = hc;
        const nl = c - 0.5 * r.W * tp * riftJag(r, s, -1) - 0.4, nr = c + 0.5 * r.W * tp * riftJag(r, s, 1) + 0.4;
        d.hL[i] = tp > 0.01 ? groundAt(ctx, r.absX(s, nl) - off.x, r.absZ(s, nl) - off.z) : hc;
        d.hR[i] = tp > 0.01 ? groundAt(ctx, r.absX(s, nr) - off.x, r.absZ(s, nr) - off.z) : hc;
        const w = waterAt(ctx, x, z);
        if (w !== null && w > hc + 0.8) {
          d.sea[i] = 1;
          r.waterY = Math.max(r.waterY, w);
        }
        if (i % 4 === 0) {
          try {
            if (ctx.world.surfaceAt(x, z) === 'asphalt') r.roadSeg[Math.floor((s - r.s0) / 64)] = 1;
          } catch {
            /* off the map */
          }
          const dk = ctx.highways?.roadHeightAt(x, z, hc + 40);
          if (dk !== null && dk !== undefined && dk > hc + 4) {
            const last = r.decks[r.decks.length - 1];
            if (!last || s - last.s > 40) r.decks.push({ s, y: dk, done: false });
          }
        }
      }
      while (r.bi >= d.n && r.ci < r.crackPts.length && performance.now() - t0 < 1.6) {
        const cp = r.crackPts[r.ci++];
        const m = cp.s.length;
        const ss = new Float32Array(m), nn = new Float32Array(m), yy = new Float32Array(m);
        for (let k = 0; k < m; k++) {
          ss[k] = cp.s[k];
          nn[k] = cp.n[k];
          yy[k] = groundAt(ctx, r.absX(cp.s[k], cp.n[k]) - off.x, r.absZ(cp.s[k], cp.n[k]) - off.z);
        }
        d.cracks.push({ s: ss, n: nn, y: yy, hw: cp.hw, tA: cp.tA });
      }
    } finally {
      if (coarse) T?.setCoarse?.(false);
    }
    if (r.bi < d.n || r.ci < r.crackPts.length) return false;
    this.finishBuild(r);
    return true;
  }

  private finishBuild(r: Rift): void {
    const ctx = this.ctx;
    const d = r.data!;
    r.task = null;
    // one inflow: the nearest coast going out from the origin
    const i0 = clamp(Math.round(-d.s0 / d.cell), 0, d.n - 1);
    let up = -1, dn = -1;
    for (let i = i0; i < d.n; i++) if (d.sea[i]) {
      up = i;
      break;
    }
    for (let i = i0; i >= 0; i--) if (d.sea[i]) {
      dn = i;
      break;
    }
    let ci = -1, sign = 0;
    if (up >= 0 && (dn < 0 || up - i0 <= i0 - dn)) {
      ci = up;
      sign = 1;
    } else if (dn >= 0) {
      ci = dn;
      sign = -1;
    }
    d.sea.fill(0);
    if (ci >= 0) {
      r.seaSign = sign;
      r.coastS = d.s0 + ci * d.cell;
      const inl = Math.round(RC.fillInland / d.cell);
      for (let i = 0; i < d.n; i++) {
        const k = (i - ci) * sign;
        if (k >= 0) d.sea[i] = 1;
        if (k >= -inl) d.fill[i] = 1;
      }
      r.floorY = d.hC[ci] - r.depth;
      r.fillY = r.floorY - 5;
      if (r.waterY === 0) r.waterY = CONFIG.world.waterLevel ?? 0;
    }
    let rn = 0x2468ace;
    const noise = (): number => {
      rn = (Math.imul(rn, 1664525) + 1013904223) | 0;
      return ((rn >>> 8) / 16777216 - 0.5) * 1.0;
    };
    const geo = buildChasmGeometry(d, noise);
    const mat = chasmMaterial(r.slot);
    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = 'rift.chasm';
    mesh.userData.owner = 'rift';
    mesh.userData.noOriginShift = true;
    mesh.frustumCulled = false;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    ctx.engine.scene.add(mesh);
    r.mesh = mesh;
    r.mat = mat;
    r.phase = 'open';
    r.clock = r.clock < 0 ? r.T * 0.6 : 0; // ?rifttest: half open at once
    this.writeUniforms(r);
    RIFT_WATER.fn = this.waterFn;
    // the map: the scar as a stroke
    const nav = ctx.nav as { addOverlay?: (owner: string, o: import('../../game/contracts').MapOverlay) => () => void };
    if (nav.addOverlay) {
      const N = Math.min(240, Math.max(20, Math.round(r.L / 60)));
      const pts = new Float64Array(N * 2);
      for (let k = 0; k < N; k++) {
        const s = r.s0 + (r.L * k) / (N - 1);
        const c = riftCentre(r, s);
        pts[k * 2] = r.absX(s, c);
        pts[k * 2 + 1] = r.absZ(s, c);
      }
      try {
        r.overlayOff = nav.addOverlay('rift', { kind: 'stroke', points: pts, color: '#ff6a2b', width: 3, widthM: r.W, glow: '#ffb347', layer: 'chaos', hot: performance.now() / 1000 });
      } catch {
        r.overlayOff = null;
      }
    }
    // the quake (F13) at the point nearest to the player
    const np = this.nearPoint(r, _p);
    const Q = ctx.features.quake;
    const mag = RC.magnitude[r.size] ?? 7;
    if (Q) {
      try {
        Q.start({ magnitude: mag, position: np.clone(), seconds: r.T * 0.6 + 8, source: 'rift' });
      } catch {
        /* no quake */
      }
    }
    ctx.cameraRig.shake(0.4, 2.5);
    ctx.events.emit('vibrate', { pattern: [80, 40, 160, 40, 260] });
    ctx.events.emit('bigMoment', { position: np.clone(), score: r.size === 'continental' ? 3 : 2, kind: 'rift', radius: r.W });
    this.sound.tear(np, 1.4);
    ctx.features.traffic?.panic(np, 900);
    ctx.events.emit('toast', { text: `⚡ RIFT: the ground unzips${r.falls || r.seaSign ? ' toward the sea' : ''}`, ms: 2600 });
  }

  /** The point of the line nearest the player (LOCAL). */
  private nearPoint(r: Rift, out: THREE.Vector3): THREE.Vector3 {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    const me = playerPose(ctx).position;
    this.toSN(r, me.x, me.z);
    const s = clamp(_sn.s, r.s0, r.s1);
    const c = riftCentre(r, s);
    out.set(r.absX(s, c) - off.x, 0, r.absZ(s, c) - off.z);
    out.y = groundAt(ctx, out.x, out.z);
    return out;
  }

  /** LOCAL x/z → (s, n) of rift r in `_sn`. */
  private toSN(r: Rift, x: number, z: number): void {
    const off = this.ctx.origin.offset;
    const X = x + off.x - r.ax, Z = z + off.z - r.az;
    _sn.s = X * r.dx + Z * r.dz;
    _sn.n = -X * r.dz + Z * r.dx;
  }

  private writeUniforms(r: Rift): void {
    const off = this.ctx.origin.offset;
    const U = RIFT_UNIFORMS;
    const j = r.slot;
    const on = r.phase !== 'build' && !!r.mesh;
    U.uRiftA.value[j].set(r.ax - off.x, r.az - off.z, r.dx, r.dz);
    U.uRiftB.value[j].set(r.s0, r.s1, r.taperL, on ? 1 : 0);
    U.uRiftC.value[j].set(r.clock, r.T, r.Wnow, r.seam);
    U.uRiftD.value[j].set(r.cell, r.seedOff, r.reach, r.depth);
    for (let k = 0; k < 3; k++) U.uRiftW.value[j * 3 + k].set(r.wav[k * 3], r.wav[k * 3 + 1], r.wav[k * 3 + 2], 0);
    if (r.mat) (r.mat.uniforms.uW.value as THREE.Vector4).set(r.W, r.fillY, r.waterY, r.falls ? 1 : 0);
  }

  /** terrain.waterInfo hook: over a gap only the fill holds water. */
  private waterFn = (x: number, z: number, out: WaterInfo): void => {
    for (const r of this.rifts) {
      if (r.phase === 'build') continue;
      this.toSN(r, x, z);
      const s = _sn.s, n = _sn.n;
      if (s <= r.s0 || s >= r.s1 || Math.abs(n) > r.reach) continue;
      riftEdges(r, s, _e2);
      if (n <= _e2[0] || n >= _e2[1]) continue;
      const inFill = r.falls && r.seaSign !== 0 && (s - r.coastS) * r.seaSign > -RC.fillInland;
      if (inFill) {
        out.kind = 'sea';
        out.bodyId = 'sea';
        out.level = r.fillY;
        out.ground = r.floorY;
        out.depth = Math.max(0, r.fillY - r.floorY);
        out.flowX = out.flowZ = 0;
      } else {
        out.kind = 'none';
        out.bodyId = '';
        out.level = NaN;
        out.depth = 0;
        out.flowX = out.flowZ = 0;
      }
      return;
    }
  };

  // ─────────────────────────────── update ───────────────────────────────

  update(dt: number): void {
    if (this.test && this.ctx.game.state === 'driving') {
      this.testT += dt;
      if (this.testT > 1) {
        this.test = false;
        const me = playerPose(this.ctx);
        const r = this.open(me.position.x + me.forward.x * 120, me.position.z + me.forward.z * 120, 'crack', { dirX: -me.forward.z, dirZ: me.forward.x, sea: true, source: 'test' });
        const rf = this.rifts[this.rifts.length - 1];
        if (rf) rf.clock = -1e-3; // finishBuild jumps it to half open
        this.ctx.events.emit('toast', { text: `rifttest: ${r}`, ms: 4000 });
      }
    }
    if (!this.rifts.length && !this.bN && !this.lipOn) {
      this.sound.update(0, 0, dt);
      if (this.ring) this.ring.visible = false;
      this.run.active = false;
      return;
    }
    const ctx = this.ctx;
    const me = playerPose(ctx).position;
    let grind = 0, roar = 0;
    for (let i = this.rifts.length - 1; i >= 0; i--) {
      const r = this.rifts[i];
      if (r.phase === 'build' || !r.mesh) continue;
      if (r.phase === 'open' && !r.frozen) {
        r.clock += dt;
        if (r.clock > r.T + Math.max(-r.s0, r.s1) / r.seam) {
          r.phase = 'still';
          r.trenchS = r.s0;
        }
      }
      if (r.phase === 'closing') {
        r.closeT += dt;
        const u = clamp(r.closeT / RC.closeS, 0, 1);
        r.Wnow = r.W * (1 - u * u * (3 - 2 * u));
        if (u >= 1) {
          this.finishClose(r);
          continue;
        }
      }
      // the sea: falls once the opening reaches the coast, the fill rises
      if (r.seaSign !== 0 && r.phase !== 'closing') {
        const reach = r.clock - Math.abs(r.coastS) / r.seam;
        if (!r.falls && reach > 3) {
          r.falls = true;
          this.sound.tear(this.pointAt(r, r.coastS, _p), 1.2);
          ctx.events.emit('rift.sea', { id: r.id, x: r.absX(r.coastS, riftCentre(r, r.coastS)), z: r.absZ(r.coastS, riftCentre(r, r.coastS)) });
        }
        if (r.falls) {
          r.fillT += dt;
          const u = clamp(r.fillT / RC.fillS, 0, 1);
          r.fillY = r.floorY + (RC.fillTop - r.floorY) * (1 - (1 - u) * (1 - u));
          this.steam(r, dt, me);
        }
      }
      this.writeUniforms(r);
      // proximity for sound
      this.toSN(r, me.x, me.z);
      const sC = clamp(_sn.s, r.s0, r.s1);
      const dN = Math.abs(_sn.n - riftCentre(r, sC)) + Math.abs(_sn.s - sC);
      const widening = (r.phase === 'open' && !r.frozen) || r.phase === 'closing';
      grind = Math.max(grind, clamp(1 - dN / RC.fxRange, 0, 1) * (widening ? 1 : 0.15) * clamp(riftEdges(r, sC, _e) / 6, 0, 1));
      if (r.falls) {
        const dc = Math.abs(_sn.s - r.coastS) + Math.abs(_sn.n);
        roar = Math.max(roar, clamp(1 - dc / 2500, 0, 1));
      }
      // trenches once still (outside flat zones)
      if (r.phase === 'still' && r.trenchS < r.s1) {
        r.trenchT -= dt;
        if (r.trenchT <= 0) {
          r.trenchT = 0.4;
          this.trench(r);
        }
      }
    }
    this.sound.update(grind, roar, dt);
    this.scanT -= dt;
    if (this.scanT <= 0) {
      this.scanT = RC.scanS;
      for (const r of this.rifts) if (r.phase !== 'build' && r.mesh) this.scan(r, me);
    }
    this.fxT -= dt;
    if (this.fxT <= 0) {
      this.fxT = 0.25;
      for (const r of this.rifts) if (r.phase === 'open' || r.phase === 'still') this.along(r, me);
    }
    this.shakeT -= dt;
    if (this.shakeT <= 0 && grind > 0.05) {
      this.shakeT = 0.5;
      ctx.cameraRig.shake(0.05 + 0.25 * grind, 0.7);
      ctx.cameraRig.vibrate?.(0.3 * grind, 0.6);
    }
    this.lots(dt);
    this.tickBodies(dt);
    this.tickLip(dt);
    this.riftRun(dt);
  }

  private pointAt(r: Rift, s: number, out: THREE.Vector3): THREE.Vector3 {
    const off = this.ctx.origin.offset;
    const c = riftCentre(r, s);
    out.set(r.absX(s, c) - off.x, 0, r.absZ(s, c) - off.z);
    out.y = groundAt(this.ctx, out.x, out.z);
    return out;
  }

  // ─────────────────────────────── bodies ───────────────────────────────

  /** 10 Hz: bodies round the player near this rift → swallow (in the gap) / tilt push (edge band) / props topple. */
  private scan(r: Rift, me: THREE.Vector3): void {
    const ctx = this.ctx;
    const world = ctx.physics.world;
    const off = ctx.origin.offset;
    this.toSN(r, me.x, me.z);
    const ps = _sn.s;
    const sA = Math.max(r.s0, ps - RC.scanHalf), sB = Math.min(r.s1, ps + RC.scanHalf);
    if (sB - sA < 2) return;
    let cMin = Infinity, cMax = -Infinity;
    for (let k = 0; k <= 8; k++) {
      const c = riftCentre(r, sA + ((sB - sA) * k) / 8);
      if (c < cMin) cMin = c;
      if (c > cMax) cMax = c;
    }
    const pad = r.W * 0.6 + RC.band + 12;
    if (_sn.n < cMin - pad - RC.scanHalf || _sn.n > cMax + pad + RC.scanHalf) return;
    const hx = (cMax - cMin) / 2 + pad, hz = (sB - sA) / 2;
    if (!this.box) this.box = new RAPIER.Cuboid(hx, 150, hz);
    else {
      this.box.halfExtents.x = hx;
      this.box.halfExtents.y = 150;
      this.box.halfExtents.z = hz;
    }
    const sm = (sA + sB) / 2, nm = (cMin + cMax) / 2;
    _t.x = r.absX(sm, nm) - off.x;
    _t.y = me.y;
    _t.z = r.absZ(sm, nm) - off.z;
    const yaw = Math.atan2(r.dx, r.dz);
    _rot.x = 0;
    _rot.y = Math.sin(yaw / 2);
    _rot.z = 0;
    _rot.w = Math.cos(yaw / 2);
    qN = qKN = qFN = 0;
    try {
      world.intersectionsWithShape(_t, _rot, this.box, qVisit, undefined, groups(G.ALL, G.PROP | G.PARKED | G.PLAYER | G.NPC | G.DEBRIS | G.PLANE));
    } catch {
      return;
    }
    const widening = r.phase === 'open' && !r.frozen;
    const chassis = ctx.game.mode === 'car' && ctx.vehicle.active ? ctx.vehicle.chassis : null;
    const ch = chassis ? chassis.handle : NaN;
    const g = 9.81;
    let boats = 0;
    for (let i = 0; i < qN; i++) {
      const b = world.getRigidBody(qH[i]);
      if (!b || !b.isDynamic() || !b.isEnabled()) continue;
      if (this.indexOf(b.handle) >= 0) continue;
      const t = b.translation(_bt);
      this.toSN(r, t.x, t.z);
      const s = _sn.s, n = _sn.n;
      if (s <= r.s0 || s >= r.s1) continue;
      const w = riftEdges(r, s, _e);
      const e0 = _e[0], e1 = _e[1];
      const c = (e0 + e1) / 2;
      const gy = this.surface(t.x, t.y, t.z);
      const player = b.handle === ch;
      const air = t.y - gy > 2.5;
      if (n > e0 && n < e1 && w >= RC.swallowMin) {
        if (air) continue;
        // about to leave the gap fast (a jump landing on the far lip): let it
        const v = b.linvel(_bv);
        const vn = -v.x * r.dz + v.z * r.dx;
        const toE = n - e0 < e1 - n ? -(n - e0) : e1 - n;
        if (Math.abs(toE) < 1.5 && vn * Math.sign(toE) > 4) continue;
        this.swallow(r, b, player, gy, n < c ? -1 : 1);
        continue;
      }
      if (air) continue;
      const m = b.mass();
      // the edge band tilts toward the gap while it widens
      const dEdge = n < e0 ? e0 - n : n > e1 ? n - e1 : 0;
      if (widening && dEdge > 0 && dEdge < RC.band && w > 1) {
        const k = RC.tilt * g * (1 - dEdge / RC.band) * RC.scanS * m;
        const sg = n < e0 ? 1 : -1;
        _imp.x = -r.dz * sg * k;
        _imp.y = 0;
        _imp.z = r.dx * sg * k;
        b.applyImpulse(_imp, true);
      }
      // boats at the mouth are pulled toward the falls
      if (r.falls && boats < 8 && (s - r.coastS) * r.seaSign > -50 && dEdge > 0 && dEdge < 220) {
        const wy = waterAt(ctx, t.x, t.z);
        if (wy !== null && t.y > wy - 4) {
          boats++;
          const k = Math.min(m, 6e5) * 3.5 * RC.scanS * (1 - dEdge / 260);
          const sg = n < e0 ? 1 : -1;
          _imp.x = -r.dz * sg * k;
          _imp.y = 0;
          _imp.z = r.dx * sg * k;
          b.applyImpulse(_imp, true);
        }
      }
    }
    // kinematic traffic in the gap / band: dropped to physics (next scan swallows it)
    const traffic = ctx.features.traffic;
    let drops = 0;
    for (let i = 0; i < qKN && drops < 4; i++) {
      const col = world.getCollider(qK[i]);
      if (!col) continue;
      const t = col.translation();
      this.toSN(r, t.x, t.z);
      const w = riftEdges(r, _sn.s, _e);
      if (w < RC.swallowMin) continue;
      if (_sn.n > _e[0] - 4 && _sn.n < _e[1] + 4) {
        _p.set(t.x, t.y, t.z);
        traffic?.dropCars?.(_p, 3, 0.3);
        drops++;
      }
    }
    // fixed props at the lips topple in
    if (ctx.props.topple) {
      let n = 0;
      for (let i = 0; i < qFN && n < 4; i++) {
        const tag = ctx.physics.tagOf(qF[i]);
        if (!tag || tag.kind !== 'prop' || tag.id === undefined) continue;
        const col = world.getCollider(qF[i]);
        if (!col) continue;
        const t = col.translation();
        this.toSN(r, t.x, t.z);
        const w = riftEdges(r, _sn.s, _e);
        if (w < 2) continue;
        if (_sn.n < _e[0] - 3 || _sn.n > _e[1] + 3) continue;
        const sg = _sn.n < (_e[0] + _e[1]) / 2 ? 1 : -1;
        _v.set(-r.dz * sg, -0.3, r.dx * sg);
        if (ctx.props.topple(tag.id, _v, 3)) n++;
      }
    }
  }

  /** The drivable surface under a body (a deck when it is on one, else the street / terrain). */
  private surface(x: number, y: number, z: number): number {
    const w = this.ctx.world;
    if (w.groundHeightNear) {
      try {
        const g = w.groundHeightNear(x, y, z);
        if (Number.isFinite(g)) return g;
      } catch {
        /* off the map */
      }
    }
    return groundAt(this.ctx, x, z);
  }

  private indexOf(h: number): number {
    for (let i = 0; i < this.bN; i++) if (this.bH[i] === h) return i;
    return -1;
  }

  private swallow(r: Rift, b: RAPIER_T.RigidBody, player: boolean, lipY: number, side: number): void {
    if (this.bN >= MAXB) return;
    const nc = b.numColliders();
    if (!player && this.cN + nc > MAXC) return;
    const i = this.bN++;
    this.bH[i] = b.handle;
    this.bRift[i] = r.id;
    this.bState[i] = 1;
    this.bC0[i] = this.cN;
    this.bCN[i] = 0;
    this.bPl[i] = player ? 1 : 0;
    this.bT[i] = 0;
    this.bLip[i] = lipY;
    r.swallowed++;
    const ctx = this.ctx;
    if (player) {
      ctx.vehicle.groundless?.(true);
      this.startLip(r, b, side, lipY);
    } else {
      for (let k = 0; k < nc && this.cN < MAXC; k++) {
        const col = b.collider(k);
        if (!col) continue;
        const g = col.collisionGroups();
        this.cH[this.cN] = col.handle;
        this.cG[this.cN] = g;
        this.cN++;
        this.bCN[i]++;
        col.setCollisionGroups(g & ~G.WORLD);
      }
    }
    // over the edge: nose down, a tumble
    const m = b.mass();
    _imp.x = 0;
    _imp.y = -1.5 * m;
    _imp.z = 0;
    b.applyImpulse(_imp, true);
    _imp.x = (Math.random() - 0.5) * m * 1.2;
    _imp.y = 0;
    _imp.z = (Math.random() - 0.5) * m * 1.2;
    b.applyTorqueImpulse(_imp, true);
    ctx.events.emit('rift.fall', { id: r.id, player });
  }

  /** Every frame: falling bodies bounce off the walls, splash in the magma, or climb back out. */
  private tickBodies(dt: number): void {
    if (!this.bN) return;
    const ctx = this.ctx;
    const world = ctx.physics.world;
    for (let i = this.bN - 1; i >= 0; i--) {
      if (this.bState[i] !== 1) continue;
      const r = this.riftById(this.bRift[i]);
      const b = world.getRigidBody(this.bH[i]);
      if (!b || !r) {
        this.release(i, true);
        continue;
      }
      this.bT[i] += dt;
      const t = b.translation(_bt);
      const depth = this.bLip[i] - t.y;
      const player = this.bPl[i] === 1;
      this.toSN(r, t.x, t.z);
      const w = riftEdges(r, _sn.s, _e);
      const n = _sn.n;
      if (depth < 1.2 && (n < _e[0] - 1.5 || n > _e[1] + 1.5 || w < RC.swallowMin * 0.6)) {
        // back out over the street (slid out / the gap closed under it)
        this.release(i, true);
        continue;
      }
      if (depth > 2 && w > 1) {
        // the walls: keep it inside, bounce
        const lo = _e[0] + 0.8, hi = _e[1] - 0.8;
        if (n < lo || n > hi) {
          const nn = clamp(n, Math.min(lo, hi), Math.max(lo, hi));
          const dn = nn - n;
          _t.x = t.x - r.dz * dn;
          _t.y = t.y;
          _t.z = t.z + r.dx * dn;
          b.setTranslation(_t, true);
          const v = b.linvel(_bv);
          const vn = -v.x * r.dz + v.z * r.dx;
          if ((dn > 0 && vn < 0) || (dn < 0 && vn > 0)) {
            const k = -1.35 * vn;
            _t.x = v.x - r.dz * k;
            _t.y = v.y * 0.9;
            _t.z = v.z + r.dx * k;
            b.setLinvel(_t, true);
          }
        }
      }
      if (depth > RC.splashDepth || this.bT[i] > RC.fallS) {
        this.splash(r, t, b.mass(), player);
        if (player) {
          // the lip cam asks for the reset; the slot stays until then
          this.bState[i] = 3;
          continue;
        }
        this.bState[i] = 2;
        try {
          _t.x = t.x;
          _t.y = this.bLip[i] - 2000;
          _t.z = t.z;
          b.setTranslation(_t, false);
          b.setLinvel({ x: 0, y: 0, z: 0 }, false);
          b.setEnabled(false);
        } catch {
          /* gone */
        }
        this.compact();
      }
    }
  }

  private splash(r: Rift, t: { x: number; y: number; z: number }, mass: number, player: boolean): void {
    const ctx = this.ctx;
    const me = playerPose(ctx).position;
    const d = Math.sqrt((t.x - me.x) ** 2 + (t.z - me.z) ** 2);
    if (d > 2500 && !player) return;
    const k = fxKit(ctx);
    const floor = Math.min(t.y, this.bLipOf(r, t) - r.depth + 2);
    if (k) {
      const n = Math.round(clamp(mass / 400, 6, 26) * k.q);
      for (let j = 0; j < n; j++) {
        const s = k.s.reset();
        s.x = t.x + rr(-3, 3);
        s.y = floor;
        s.z = t.z + rr(-3, 3);
        s.vx = rr(-6, 6);
        s.vy = rr(10, 32);
        s.vz = rr(-6, 6);
        s.air(0.3, k.wind, -9);
        s.life = rr(1.2, 2.6);
        s.size0 = rr(1.5, 3);
        s.size1 = s.size0 * 0.3;
        s.cell = CELL.FLAME_A;
        s.ramp = RAMP.FLAME;
        s.tint(1, 0.55, 0.2, 1);
        k.glow.emit(s, k.time);
      }
    }
    if (ctx.fx.blast && d < 1500) {
      _q.set(t.x, floor, t.z);
      ctx.fx.blast({ position: _q.clone(), tier: mass > 3000 ? 'medium' : 'small', damage: false, legacy: false, camera: false, sound: false, chunks: false, fires: false, shock: false, source: 'rift.magma' });
    }
    this.sound.boom(d / 343 + 0.2, clamp(1 - d / 2000, 0, 1) * 0.8);
  }

  private bLipOf(r: Rift, t: { x: number; z: number }): number {
    this.toSN(r, t.x, t.z);
    const i = clamp(Math.round((_sn.s - r.s0) / r.cell), 0, (r.data?.n ?? 1) - 1);
    return r.data ? Math.min(r.data.hL[i], r.data.hR[i]) : 0;
  }

  private riftById(id: number): Rift | null {
    for (const r of this.rifts) if (r.id === id) return r;
    return null;
  }

  private release(i: number, restore: boolean): void {
    const world = this.ctx.physics.world;
    if (this.bPl[i]) {
      this.ctx.vehicle.groundless?.(false);
      this.stopLip();
    }
    if (restore) {
      for (let k = 0; k < this.bCN[i]; k++) {
        const c = world.getCollider(this.cH[this.bC0[i] + k]);
        if (c) c.setCollisionGroups(this.cG[this.bC0[i] + k]);
      }
    }
    this.bState[i] = 0;
    this.compact();
  }

  private compact(): void {
    let w = 0, cw = 0;
    for (let i = 0; i < this.bN; i++) {
      if (this.bState[i] === 0 || this.bState[i] === 2) continue;
      const c0 = this.bC0[i], cn = this.bCN[i];
      for (let k = 0; k < cn; k++) {
        this.cH[cw + k] = this.cH[c0 + k];
        this.cG[cw + k] = this.cG[c0 + k];
      }
      this.bH[w] = this.bH[i];
      this.bRift[w] = this.bRift[i];
      this.bState[w] = this.bState[i];
      this.bPl[w] = this.bPl[i];
      this.bT[w] = this.bT[i];
      this.bLip[w] = this.bLip[i];
      this.bC0[w] = cw;
      this.bCN[w] = cn;
      cw += cn;
      w++;
    }
    this.bN = w;
    this.cN = cw;
  }

  // ── the player's fall: the lip cam, then the reset ──
  private startLip(r: Rift, b: RAPIER_T.RigidBody, side: number, lipY: number): void {
    const t = b.translation(_bt);
    this.toSN(r, t.x, t.z);
    riftEdges(r, _sn.s, _e);
    const edge = side < 0 ? _e[0] - 4 : _e[1] + 4;
    this.lipAX = r.absX(_sn.s - 6, edge);
    this.lipAZ = r.absZ(_sn.s - 6, edge);
    this.lipY = lipY + 5;
    this.lipOn = true;
    this.lipT = 0;
    this.resetAsked = false;
    this.ctx.cameraRig.setOverride?.(this.lip);
    this.ctx.events.emit('vibrate', { pattern: [120, 60, 240] });
    this.jump = null;
  }

  private tickLip(dt: number): void {
    if (!this.lipOn) return;
    this.lipT += dt;
    if (this.lipT > RC.lipCamS && !this.resetAsked) {
      this.resetAsked = true;
      this.ctx.game.requestReset({ keepScene: true }); // T4 hook (FR-0019)
    }
    if (this.lipT > RC.lipCamS + 4) this.stopLip();
  }

  private stopLip(): void {
    if (!this.lipOn) return;
    this.lipOn = false;
    if (this.ctx.cameraRig.override === this.lip) this.ctx.cameraRig.setOverride?.(null, 0.3);
  }

  private onReset(): void {
    const ctx = this.ctx;
    for (let i = this.bN - 1; i >= 0; i--) if (this.bPl[i]) {
      this.bPl[i] = 0;
      this.bState[i] = 0;
      this.compact();
    }
    this.stopLip();
    this.jump = null;
    if (ctx.game.mode !== 'car' || !ctx.vehicle.active || !this.rifts.length) return;
    // never respawn over a gap: out to the nearer lip
    const p = ctx.vehicle.state.position;
    for (const r of this.rifts) {
      if (r.phase === 'build') continue;
      this.toSN(r, p.x, p.z);
      if (_sn.s <= r.s0 || _sn.s >= r.s1) continue;
      const w = riftEdges(r, _sn.s, _e);
      if (w < 1 || _sn.n < _e[0] - 2 || _sn.n > _e[1] + 2) continue;
      const c = (_e[0] + _e[1]) / 2;
      const nn = _sn.n < c ? _e[0] - 12 : _e[1] + 12;
      const off = ctx.origin.offset;
      const x = r.absX(_sn.s, nn) - off.x, z = r.absZ(_sn.s, nn) - off.z;
      const f = ctx.vehicle.state.forward;
      ctx.vehicle.reset({ position: new THREE.Vector3(x, groundAt(ctx, x, z) + 0.6, z), yaw: Math.atan2(f.x, f.z) });
      return;
    }
  }

  // ─────────────────────────────── along the line ───────────────────────────────

  /** 4 Hz: per 64 m segment near the player, once per width threshold: dust, road slabs, trees, lots; decks. */
  private along(r: Rift, me: THREE.Vector3): void {
    const ctx = this.ctx;
    this.toSN(r, me.x, me.z);
    const ps = _sn.s;
    const near = Math.abs(_sn.n - riftCentre(r, clamp(ps, r.s0, r.s1)));
    if (near > RC.fxRange) return;
    const j0 = Math.max(0, Math.floor((ps - RC.fxRange - r.s0) / 64));
    const j1 = Math.min(r.segs.length - 1, Math.floor((ps + RC.fxRange - r.s0) / 64));
    let budget = 5;
    for (let j = j0; j <= j1 && budget > 0; j++) {
      const s = r.s0 + (j + 0.5) * 64;
      if (s >= r.s1) break;
      const f = r.segs[j];
      if (f === 15) continue;
      const w = riftEdges(r, s, _e);
      if (w < 2) continue;
      if ((f & 1) && ((f & 2) || w <= 5) && ((f & 4) || w <= 8) && ((f & 8) || w <= 10)) continue;
      const P = this.pointAt(r, s, _p);
      const d = Math.sqrt((P.x - me.x) ** 2 + (P.z - me.z) ** 2);
      if (!(f & 1)) {
        r.segs[j] |= 1;
        budget--;
        this.lipDust(r, s, 1);
        if (d < 500) this.sound.tear(P, clamp(1 - d / 500, 0.3, 1));
      }
      if (!(f & 2) && w > 5) {
        r.segs[j] |= 2;
        budget--;
        if (r.roadSeg[j]) this.slabs(r, s, d);
      }
      if (!(f & 4) && w > 8) {
        r.segs[j] |= 4;
        budget--;
        ctx.terrain?.blastTrees?.(P, w * 0.5 + 6);
      }
      if (!(f & 8) && w > 10) {
        r.segs[j] |= 8;
        budget--;
        this.findLots(r, s, P);
      }
    }
    for (const k of r.decks) {
      if (k.done || Math.abs(k.s - ps) > RC.fxRange) continue;
      const w = riftEdges(r, k.s, _e);
      if (w < 4) continue;
      k.done = true;
      this.breakDeck(r, k);
    }
  }

  private lipDust(r: Rift, s: number, k: number): void {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    riftEdges(r, s, _e);
    for (let side = 0; side < 2; side++) {
      for (let q = 0; q < 2; q++) {
        const ss = s + rr(-28, 28);
        const n = side ? _e[1] + 1 : _e[0] - 1;
        _q.set(r.absX(ss, n) - off.x, 0, r.absZ(ss, n) - off.z);
        _q.y = groundAt(ctx, _q.x, _q.z) + 0.6;
        ctx.fx.dust(_q, 2.2 * k, 0x8a7d6c);
      }
    }
  }

  /** Asphalt tearing in slabs where the line crosses a road. */
  private slabs(r: Rift, s: number, d: number): void {
    const ctx = this.ctx;
    const D = ctx.damage;
    const off = ctx.origin.offset;
    riftEdges(r, s, _e);
    for (let side = 0; side < 2; side++) {
      const n = side ? _e[1] - 1 : _e[0] + 1;
      const sg = side ? -1 : 1;
      const x = r.absX(s, n) - off.x, z = r.absZ(s, n) - off.z;
      _q.set(x, groundAt(ctx, x, z), z);
      ctx.craters?.mark(_q, 2.5, 'crater', 600);
      if (!D || d > 700) continue;
      const cnt = d < 300 ? 3 : 1;
      for (let i = 0; i < cnt; i++) {
        const sz = rr(1.4, 2.6);
        D.debris.spawn({
          position: new THREE.Vector3(x + rr(-6, 6) * r.dx, _q.y + 0.5, z + rr(-6, 6) * r.dz),
          half: new THREE.Vector3(sz, 0.22, sz * rr(0.6, 1)),
          shape: 'slab',
          look: 'concrete',
          color: 0x4a4d57,
          velocity: new THREE.Vector3(-r.dz * sg * rr(1, 3), rr(0.5, 2.5), r.dx * sg * rr(1, 3)),
          angular: new THREE.Vector3(rr(-2, 2), rr(-1, 1), rr(-2, 2)),
          mass: 350 * sz,
          life: 30,
          collide: 'full',
          settle: 'rubble',
        });
      }
    }
  }

  private findLots(r: Rift, s: number, P: THREE.Vector3): void {
    const cd = this.ctx.cityDamage;
    if (!cd) return;
    const reach = r.W * 0.5 + RC.band;
    cd.forEachSection(P, 64 + reach, (set, lot, sec) => {
      const key = set + ':' + lot;
      if (this.lotSeen.has(key)) return;
      this.toSN(r, sec.cx, sec.cz);
      riftEdges(r, _sn.s, _e2);
      const half = 0.5 * Math.max(sec.w, sec.d);
      const c = (_e2[0] + _e2[1]) / 2;
      const hw = (_e2[1] - _e2[0]) / 2 + half + 4;
      if (Math.abs(_sn.n - c) > hw) return;
      this.lotSeen.add(key);
      const o = this.ctx.origin.offset;
      if (this.lotQ.length < 48) this.lotQ.push({ set, lot, x: sec.cx + o.x, z: sec.cz + o.z });
    });
  }

  /** One edge building every 0.5 s: its slabs fail, it comes down into the gap; dust at the lip, windows burst. */
  private lots(dt: number): void {
    if (!this.lotQ.length) return;
    this.lotT -= dt;
    if (this.lotT > 0) return;
    this.lotT = 0.5;
    const L = this.lotQ.shift()!;
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    try {
      ctx.cityDamage?.collapse(L.set, L.lot, 0);
    } catch {
      /* gone */
    }
    _q.set(L.x - o.x, 0, L.z - o.z);
    _q.y = groundAt(ctx, _q.x, _q.z) + 1;
    ctx.fx.dust(_q, 4, 0x9a8b78);
    ctx.glass?.shatterSphere(_q, 30);
    this.sound.crunch(_q, 1);
  }

  /** A deck crossing the line: hit to break, slabs drop into the gap. */
  private breakDeck(r: Rift, k: Crossing): void {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    const c = riftCentre(r, k.s);
    _q.set(r.absX(k.s, c) - off.x, k.y, r.absZ(k.s, c) - off.z);
    ctx.damage?.apply({ position: _q.clone(), radius: 16, impulse: 4, damage: 6000, kind: 'crush', source: 'rift.deck', push: false, falloff: 'none' });
    ctx.fx.dust(_q, 5, 0x8a8a8a);
    this.sound.crunch(_q, 1.3);
    const D = ctx.damage;
    if (D) {
      for (let i = 0; i < 4; i++) {
        const sz = rr(2, 3.5);
        D.debris.spawn({
          position: new THREE.Vector3(_q.x + rr(-5, 5), k.y - 0.5, _q.z + rr(-5, 5)),
          half: new THREE.Vector3(sz, 0.35, sz),
          shape: 'slab',
          look: 'concrete',
          color: 0x8d8a86,
          velocity: new THREE.Vector3(rr(-1, 1), -rr(0, 2), rr(-1, 1)),
          angular: new THREE.Vector3(rr(-1.5, 1.5), 0, rr(-1.5, 1.5)),
          mass: 900 * sz,
          life: 25,
          collide: 'full',
          settle: 'rubble',
        });
      }
    }
    ctx.events.emit('rift.deck', { id: r.id });
  }

  private trench(r: Rift): void {
    const T = this.ctx.terrain;
    const P = clamp(r.L / RC.trenches, 300, 1500);
    const a = r.trenchS, b = Math.min(r.s1, a + P);
    r.trenchS = b;
    if (!T?.addModifier || b - a < 50) return;
    const sm = (a + b) / 2;
    const rad = 0.4 * r.W * riftTaper(r, sm);
    if (rad < 3) return;
    const xa = r.absX(a, riftCentre(r, a)), za = r.absZ(a, riftCentre(r, a));
    const xb = r.absX(b, riftCentre(r, b)), zb = r.absZ(b, riftCentre(r, b));
    if (flatZone(xa, za) || flatZone(xb, zb)) return;
    const dx = xb - xa, dz = zb - za;
    const len = Math.sqrt(dx * dx + dz * dz);
    if (len < 1) return;
    T.addModifier({ kind: 'trench', ax: xa, az: za, dirX: dx / len, dirZ: dz / len, len, r: rad, depth: RC.trenchDepth, rim: 0, source: 'rift' });
  }

  /** Steam where the sea falls onto the magma (fx main pool, ≤ 6 columns 300 m apart). */
  private steam(r: Rift, dt: number, me: THREE.Vector3): void {
    r.steamT -= dt;
    if (r.steamT > 0) return;
    r.steamT = 0.18;
    const k = fxKit(this.ctx);
    if (!k) return;
    const off = this.ctx.origin.offset;
    const u = clamp(r.fillT / RC.fillS, 0, 1);
    for (let c = 0; c < 6; c++) {
      const s = r.coastS + r.seaSign * (40 + c * 300);
      if (s <= r.s0 || s >= r.s1) break;
      const cc = riftCentre(r, s);
      const x = r.absX(s, cc) - off.x, z = r.absZ(s, cc) - off.z;
      const d = Math.sqrt((x - me.x) ** 2 + (z - me.z) ** 2);
      if (d > 5000) continue;
      const w = riftEdges(r, s, _e);
      const p = k.s.reset();
      p.x = x + rr(-0.4, 0.4) * w;
      p.y = r.fillY + 4;
      p.z = z + rr(-0.4, 0.4) * w;
      p.vx = rr(-2, 2);
      p.vy = rr(28, 46) * (1 - 0.4 * u);
      p.vz = rr(-2, 2);
      p.air(0.25, k.wind, 0);
      p.life = rr(9, 15);
      p.size0 = rr(10, 18);
      p.size1 = p.size0 * rr(4, 6);
      p.rot = rr(0, 6.28);
      p.spin = rr(-0.2, 0.2);
      p.cell = CELL.BILLOW;
      p.ramp = RAMP.DUST;
      p.tint(0.95, 0.96, 0.98, 0.75);
      k.main.emit(p, k.time);
    }
  }

  // ─────────────────────────────── Rift Run ───────────────────────────────

  private riftRun(dt: number): void {
    const ctx = this.ctx;
    const ring = this.ring;
    const car = ctx.game.mode === 'car' && ctx.vehicle.active && !this.lipOn;
    if (!car || !ring) {
      if (ring) ring.visible = false;
      this.run.active = false;
      this.wasAir = false;
      return;
    }
    const st = ctx.vehicle.state;
    const P = st.position;
    const off = ctx.origin.offset;
    // takeoff point (ABSOLUTE)
    const air = !!st.airborne;
    if (air && !this.wasAir) {
      this.toAX = P.x + off.x;
      this.toAZ = P.z + off.z;
    }
    // over a gap in the air: will it make it?
    let overGap: Rift | null = null;
    for (const r of this.rifts) {
      if (r.phase === 'build') continue;
      this.toSN(r, P.x, P.z);
      if (_sn.s <= r.s0 || _sn.s >= r.s1) continue;
      const w = riftEdges(r, _sn.s, _e);
      const c = (_e[0] + _e[1]) / 2;
      if (w >= RC.swallowMin && _sn.n > _e[0] && _sn.n < _e[1]) {
        overGap = r;
        if (air && this.jump !== r) {
          this.jump = r;
          this.jumpSide = this.lastRift === r && this.lastSide !== 0 ? this.lastSide : _sn.n < c ? -1 : 1;
          this.jumpCine = false;
        }
        if (this.jump === r && !this.jumpCine) {
          const far = this.jumpSide < 0 ? _e[1] : _e[0];
          const v = st.velocity;
          const vn = (-v.x * r.dz + v.z * r.dx) * -this.jumpSide;
          const rem = Math.abs(far - _sn.n);
          if (vn > 2) {
            const tt = rem / vn;
            const y = P.y + v.y * tt - 4.9 * tt * tt;
            if (y > groundAt(ctx, P.x, P.z) - 1) {
              this.jumpCine = true;
              ctx.game.slowMo(RC.run.slowMo, RC.run.slowS);
              this.camT = 0;
              ctx.cameraRig.setOverride?.(this.under);
              this.sound.boom(0, 0.35);
              ctx.events.emit('vibrate', { pattern: [30, 30, 60] });
            }
          }
        }
      } else if (w < 0.5 || _sn.n < _e[0] - 30 || _sn.n > _e[1] + 30) {
        // far from this gap
      } else {
        this.lastRift = r;
        this.lastSide = _sn.n < c ? -1 : 1;
      }
    }
    // landed on the far side?
    if (this.jump && !air) {
      const r = this.jump;
      this.toSN(r, P.x, P.z);
      riftEdges(r, _sn.s, _e);
      const landed = this.jumpSide < 0 ? _sn.n > _e[1] : _sn.n < _e[0];
      if (landed && !overGap) {
        const dist = Math.sqrt((P.x + off.x - this.toAX) ** 2 + (P.z + off.z - this.toAZ) ** 2);
        this.runs++;
        this.bestRun = Math.max(this.bestRun, dist);
        ctx.events.emit('toast', { text: `🔥 RIFT RUN · ${Math.round(dist)} m`, ms: 2600 });
        ctx.events.emit('rift.run', { id: r.id, distance: dist });
        ctx.events.emit('bigMoment', { position: P.clone(), score: 2.2, kind: 'riftrun', radius: dist });
      }
      this.jump = null;
    }
    this.wasAir = air;
    // the JUMP IT ring (15 Hz search ahead)
    this.runT -= dt;
    if (this.runT > 0) return;
    this.runT = 1 / 15;
    this.run.active = false;
    const f = st.forward;
    const fl = Math.sqrt(f.x * f.x + f.z * f.z);
    if (fl < 0.1 || air) {
      ring.visible = false;
      return;
    }
    const fx = f.x / fl, fz = f.z / fl;
    const v = Math.abs(st.speed);
    let best = Infinity;
    for (const r of this.rifts) {
      if (r.phase === 'build' || r.phase === 'closing') continue;
      let prev = NaN;
      for (let d = 0; d <= RC.run.range; d += 10) {
        const x = P.x + fx * d, z = P.z + fz * d;
        this.toSN(r, x, z);
        if (_sn.s <= r.s0 || _sn.s >= r.s1) {
          prev = NaN;
          continue;
        }
        const g = _sn.n - riftCentre(r, _sn.s);
        if (prev === prev && (g > 0) !== (prev > 0)) {
          const dd = d - 10 + (10 * Math.abs(prev)) / (Math.abs(prev) + Math.abs(g));
          if (dd >= best) break;
          const xs = P.x + fx * dd, zs = P.z + fz * dd;
          this.toSN(r, xs, zs);
          const w = riftEdges(r, _sn.s, _e);
          if (w < RC.run.min || w > RC.run.max) break;
          const cosA = Math.max(0.25, Math.abs(-fx * r.dz + fz * r.dx));
          const weff = w / cosA;
          const lip = dd - (w * 0.5) / cosA;
          if (lip < 8) break;
          best = dd;
          const need = Math.sqrt(weff * 25);
          this.run.active = true;
          this.run.gap = weff;
          this.run.dist = lip;
          this.run.need = need;
          this.run.clear = v * v / 25 > weff;
          _p.set(P.x + fx * lip, 0, P.z + fz * lip);
          _p.y = groundAt(ctx, _p.x, _p.z) + 3.6;
          break;
        }
        prev = g;
      }
    }
    if (!this.run.active) {
      ring.visible = false;
      return;
    }
    ring.visible = true;
    ring.position.copy(_p);
    _qq.setFromAxisAngle(_up, Math.atan2(fx, fz));
    ring.quaternion.copy(_qq);
    const pulse = 1 + 0.12 * Math.sin(performance.now() * 0.008);
    const sc = clamp(this.run.dist / 60, 1, 4) * pulse;
    _sc.set(sc, sc, sc);
    ring.scale.copy(_sc);
    this.ringMat!.color.setHex(this.run.clear ? 0x5cff8a : 0xffa040);
  }

  // ─────────────────────────────── close / remove ───────────────────────────────

  private finishClose(r: Rift): void {
    const ctx = this.ctx;
    const me = playerPose(ctx).position;
    const off = ctx.origin.offset;
    const np = this.nearPoint(r, _p);
    // what was still in the gap above −40 m is crushed and thrown up
    const world = ctx.physics.world;
    for (let i = this.bN - 1; i >= 0; i--) {
      if (this.bRift[i] !== r.id || this.bState[i] !== 1) continue;
      const b = world.getRigidBody(this.bH[i]);
      if (b && !this.bPl[i]) {
        const t = b.translation(_bt);
        if (this.bLip[i] - t.y < 40) {
          try {
            _t.x = t.x;
            _t.y = this.bLip[i] + 1.5;
            _t.z = t.z;
            b.setTranslation(_t, true);
            _t.x = rr(-4, 4);
            _t.y = rr(16, 28);
            _t.z = rr(-4, 4);
            b.setLinvel(_t, true);
          } catch {
            /* gone */
          }
          this.release(i, true);
          continue;
        }
        try {
          b.setEnabled(false);
        } catch {
          /* gone */
        }
        this.bState[i] = 2;
        this.compact();
      } else if (!b) this.release(i, false);
    }
    // the pressure ridge: rubble along the line round the player, a crush sweep, a quake
    this.toSN(r, me.x, me.z);
    const ps = clamp(_sn.s, r.s0, r.s1);
    const lowQ = ctx.quality.isMobile || ctx.quality.level === 'low';
    const nR = Math.round(RC.rubble * (lowQ ? 0.5 : 1));
    const span = 800;
    const rb = this.rubble;
    if (rb) {
      for (let k = 0; k < nR; k++) {
        const s = clamp(ps + rr(-span, span), r.s0 + 5, r.s1 - 5);
        const tp = riftTaper(r, s);
        if (tp < 0.05) continue;
        const n = riftCentre(r, s) + rr(-0.12, 0.12) * r.W * tp;
        const x = r.absX(s, n) - off.x, z = r.absZ(s, n) - off.z;
        const sz = rr(0.8, 3.2) * (0.6 + 0.4 * tp) * (r.size === 'crack' ? 0.6 : 1);
        _q.set(x, groundAt(ctx, x, z) + sz * rr(0.1, 0.6), z);
        _qq.setFromEuler(_eul.set(rr(0, 3), rr(0, 6), rr(0, 3)));
        _sc.set(sz * rr(0.7, 1.3), sz * rr(0.5, 1), sz * rr(0.7, 1.3));
        _m.compose(_q, _qq, _sc);
        const slot = this.rubbleW;
        this.rubbleW = (this.rubbleW + 1) % RC.rubble;
        rb.setMatrixAt(slot, _m);
        this.rubbleN = Math.min(RC.rubble, this.rubbleN + 1);
      }
      rb.count = this.rubbleN;
      rb.instanceMatrix.needsUpdate = true;
      rb.computeBoundingSphere();
    }
    const D = ctx.damage;
    if (D) {
      for (let s = ps - 400; s <= ps + 400; s += 40) {
        if (s <= r.s0 || s >= r.s1) continue;
        this.pointAt(r, s, _q);
        D.apply({ position: _q.clone(), radius: Math.max(8, r.W * 0.35), impulse: 6, damage: 1500, kind: 'impact', source: 'rift.close', push: true, falloff: 'linear' });
      }
    }
    const Q = ctx.features.quake;
    if (Q) {
      try {
        Q.start({ magnitude: 6.8, position: np.clone(), seconds: 8, source: 'rift.close' });
      } catch {
        /* no quake */
      }
    }
    ctx.cameraRig.shake(0.6, 2);
    this.sound.crunch(np, 1.5);
    this.sound.boom(0, 0.9);
    this.lipDust(r, ps, 2);
    ctx.events.emit('bigMoment', { position: np.clone(), score: 2, kind: 'riftclose', radius: r.W });
    ctx.events.emit('rift.close', { id: r.id });
    this.remove(r, false);
  }

  /** Drop a rift: its uniforms off, mesh gone, bodies restored (in place: `instant` lifts them out). */
  private remove(r: Rift, instant: boolean): void {
    const ctx = this.ctx;
    const i = this.rifts.indexOf(r);
    if (i < 0) return;
    r.task?.cancel();
    r.task = null;
    const world = ctx.physics.world;
    for (let k = this.bN - 1; k >= 0; k--) {
      if (this.bRift[k] !== r.id) continue;
      const b = world.getRigidBody(this.bH[k]);
      if (b && !this.bPl[k] && instant && this.bState[k] === 1) {
        try {
          const t = b.translation(_bt);
          const g = groundAt(ctx, t.x, t.z);
          if (t.y < g) {
            _t.x = t.x;
            _t.y = g + 1.5;
            _t.z = t.z;
            b.setTranslation(_t, true);
            b.setLinvel({ x: 0, y: 0, z: 0 }, true);
          }
        } catch {
          /* gone */
        }
      }
      this.release(k, true);
    }
    RIFT_UNIFORMS.uRiftB.value[r.slot].w = 0;
    if (r.mesh) {
      r.mesh.removeFromParent();
      r.mesh.geometry.dispose();
    }
    r.mat?.dispose();
    r.mesh = null;
    r.mat = null;
    r.data = null;
    r.overlayOff?.();
    r.overlayOff = null;
    this.rifts.splice(i, 1);
    if (!this.rifts.length) {
      RIFT_WATER.fn = null;
      this.sound.silence();
    }
  }

  private clearRubble(): void {
    const rb = this.rubble;
    if (!rb) return;
    for (let i = 0; i < RC.rubble; i++) rb.setMatrixAt(i, _hidden);
    rb.count = 0;
    rb.instanceMatrix.needsUpdate = true;
    this.rubbleN = 0;
    this.rubbleW = 0;
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.clearAll();
    this.ctx.tasks.cancel('rift');
    this.sound.dispose();
    RIFT_WATER.fn = null;
    if (this.ring) {
      this.ring.removeFromParent();
      this.ring.geometry.dispose();
    }
    this.ringMat?.dispose();
    if (this.rubble) {
      this.rubble.removeFromParent();
      this.rubble.geometry.dispose();
      (this.rubble.material as THREE.Material).dispose();
      this.rubble.dispose();
    }
    this.warmGeo?.dispose();
    this.ring = null;
    this.rubble = null;
  }
}
