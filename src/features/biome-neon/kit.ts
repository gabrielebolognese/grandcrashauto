import type RAPIER from '@dimforge/rapier3d-compat';
import { installAirportPrefetch } from '../structures/warmAirports';
import * as THREE from 'three';
import { G, groups, RAPIER as R } from '../../core/Physics';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import type { DestructibleHandle } from '../damage/types';
import { NEON_DISTRICT_COLORS, NEON } from '../../terrain/neon/kit';
import { NEON_CFG } from './config';
import {
  KIND_ARCH, KIND_GATE, KIND_GRAND, KIND_PYRAMID, KIND_RING, KIND_RINGROAD, KIND_WELL, neonGrandsInRect, neonScanWarm, neonItemsInRect,
  type NeonGrand, type NeonItem,
} from './gen';
import { createBodyMaterial, createDeckMaterial, createPyramidGeometry, createRingMaterial, createTubeGeometry, createTubeMaterial, KIT_UNIFORMS } from './materials';
import { StickPool, type StickSpawn } from './sticks';
import { setUpdateRange } from '../../core/nogc';
import { len2, len3 } from '../../core/math';

/**
 * B23 · The neon kit in the world: pyramids (dark mirror glass, blazing district-coloured edges), arches, floating
 * rings, the Grand Pyramid (five colour tiers), the Sun Gate and the Lightwell. Draw calls: bodies 1, tubes 1, halos 1,
 * rings 1 + halos 1, sticks 1 (only while shards fly) = ≤ 6. Instances are rebuilt from the pure lattice (gen.ts)
 * every 0.5 s when the visible set changes (LOCAL coordinates, meshes at the origin: core's floating-origin shift
 * moves them in between). Pyramids within 2.5 km get a convex-hull collider + a D01 destructible ('structure',
 * 'neon'); a death, a big blast inside it or a plane hitting it SHATTERS it: thousands of glowing sticks along its
 * edges and scan bands, a huge neon blast (→ the bass drop), a burnt crater, a short slow-mo when you are close.
 * Flying through a floating ring (or an arch) makes it flare white with a chime.
 */

const MAX_TUBES = 6000;
const MAX_BODIES = 600;
const MAX_RINGS = 160;
/** Ring Road: segments around the ring, deck width (m), max deck instances. */
const ROAD_SEG = 120;
const ROAD_W = 26;
const MAX_DECKS = 260;
const RING_TUBE = 0.03;
const COLLIDER_DIST = 2500;

interface Live {
  item: NeonItem;
  col: RAPIER.Collider | null;
  dmg: DestructibleHandle | null;
}

const _c = new THREE.Color();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _d = new THREE.Vector3();
const _s1 = new THREE.Vector3();
const _s2 = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _sc = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);
const _x = new THREE.Vector3(1, 0, 0);
const _white = new THREE.Color(1, 1, 1);
const _c1 = new THREE.Color();
const _c2 = new THREE.Color();
const SPAWN: StickSpawn = { x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, dx: 0, dy: 1, dz: 0, len: 4, thick: 0.4, ground: 0, gravity: 9.8, r: 1, g: 1, b: 1, life: 6 };

declare module '../../core/events' {
  interface GameEvents {
    /** B23: you flew through a floating ring (count = rings so far this session). */
    'neon.ring': { key: string; count: number };
    /** B23: a neon pyramid shattered into sticks (LOCAL position, size = its height in m). */
    'neon.shatter': { key: string; kind: string; position: THREE.Vector3; size: number };
    /** B23: you went through the Lightwell's beam (the realm whites out). */
    'neon.well': { key: string };
  }
}

function linColor(hex: number, k: number, out: THREE.Color): THREE.Color {
  return out.set(hex).multiplyScalar(k);
}

export class NeonKit {
  readonly tubes: THREE.InstancedMesh;
  readonly halos: THREE.InstancedMesh;
  readonly bodies: THREE.InstancedMesh;
  readonly rings: THREE.InstancedMesh;
  readonly ringHalos: THREE.InstancedMesh;
  readonly sticks: StickPool;
  /** Visible items (dense + landmarks) after the last rebuild. */
  readonly items: NeonItem[] = [];
  readonly grands: NeonGrand[] = [];
  readonly broken = new Set<string>();
  /** Rings drawn (instance index → item) for fly-through tests and flashes. */
  private readonly ringItems: NeonItem[] = [];
  private readonly ringSide = new Map<string, number>();
  private readonly ringFlash: number[] = [];
  /** Arches drawn (tube instance ranges) for fly-through flares; the Lightwell axes (ABSOLUTE). */
  private readonly arches: { item: NeonItem; yaw: number; span: number; h: number; start: number; count: number; flash: number; side: number }[] = [];
  private readonly wells: NeonItem[] = [];
  private wellCool = 0;
  archPasses = 0;
  private readonly live = new Map<string, Live>();
  readonly decks: THREE.InstancedMesh;
  private readonly deckGeo: THREE.BoxGeometry;
  private readonly deckAlong: THREE.InstancedBufferAttribute;
  private nDecks = 0;
  /** Ring Roads drawn now + their colliders (3 per segment: deck + two edge walls). */
  private readonly roads: NeonItem[] = [];
  private readonly roadCols = new Map<string, (RAPIER.Collider | null)[]>();
  deckBreaks = 0;
  private lastFx = 0;
  private lastFz = 0;
  /** Frames left to rescan every frame after a teleport. */
  private rescan = 0;
  private readonly dense: NeonItem[] = [];
  private readonly grandTmp: NeonGrand[] = [];
  private readonly spin: THREE.InstancedBufferAttribute;
  private readonly tubeGeo: THREE.BufferGeometry;
  private readonly bodyGeo: THREE.BufferGeometry;
  private readonly ringGeo: THREE.TorusGeometry;
  private readonly mats: THREE.Material[] = [];
  private nTubes = 0;
  private nBodies = 0;
  private nRings = 0;
  private scanT = 0;
  private sig = -1;
  private pending = false;
  /** ASK-T1-mxr5wql0: scans while cells are still missing (an arrival) rebuild only every 3rd time. */
  private pendSkip = 0;
  private sp = { scan: -1, rebuild: -1, colliders: -1, rings: -1, arches: -1, sticks: -1 };
  ringPasses = 0;
  shattered = 0;
  private offs: (() => void)[] = [];

  constructor(private readonly ctx: GameContext) {
    this.tubeGeo = createTubeGeometry(6);
    const tubeMat = createTubeMaterial(false);
    const haloMat = createTubeMaterial(true);
    this.tubes = new THREE.InstancedMesh(this.tubeGeo, tubeMat, MAX_TUBES);
    this.halos = new THREE.InstancedMesh(this.tubeGeo, haloMat, MAX_TUBES);
    this.tubes.setColorAt(0, _c.setRGB(1, 1, 1));
    // the halo shares the core's instance data (uploaded once)
    this.halos.instanceMatrix = this.tubes.instanceMatrix;
    this.halos.instanceColor = this.tubes.instanceColor;
    this.bodyGeo = createPyramidGeometry();
    const bodyMat = createBodyMaterial();
    this.bodies = new THREE.InstancedMesh(this.bodyGeo, bodyMat, MAX_BODIES);
    this.bodies.setColorAt(0, _c.setRGB(1, 1, 1));
    this.ringGeo = new THREE.TorusGeometry(1, RING_TUBE, 6, 56);
    this.spin = new THREE.InstancedBufferAttribute(new Float32Array(MAX_RINGS * 2), 2);
    this.spin.setUsage(THREE.DynamicDrawUsage);
    this.ringGeo.setAttribute('aSpin', this.spin);
    this.ringGeo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e9);
    const ringMat = createRingMaterial(false, RING_TUBE);
    const ringHaloMat = createRingMaterial(true, RING_TUBE);
    this.rings = new THREE.InstancedMesh(this.ringGeo, ringMat, MAX_RINGS);
    this.ringHalos = new THREE.InstancedMesh(this.ringGeo, ringHaloMat, MAX_RINGS);
    this.rings.setColorAt(0, _c.setRGB(1, 1, 1));
    this.ringHalos.instanceMatrix = this.rings.instanceMatrix;
    this.ringHalos.instanceColor = this.rings.instanceColor;
    this.mats.push(tubeMat, haloMat, bodyMat, ringMat, ringHaloMat);
    for (const m of [this.tubes, this.halos, this.bodies, this.rings, this.ringHalos]) {
      m.frustumCulled = false;
      m.count = 0;
      m.visible = false;
      m.userData.perfOwner = 'neon';
      m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    }
    this.tubes.name = 'neon.tubes';
    this.halos.name = 'neon.halos';
    this.bodies.name = 'neon.bodies';
    this.rings.name = 'neon.rings';
    this.ringHalos.name = 'neon.ringHalos';
    // additive halos after the opaque core
    this.halos.renderOrder = 2;
    this.ringHalos.renderOrder = 2;
    this.sticks = new StickPool(ctx, 1500);
    // the Ring Road deck (dark glass slabs, edges / lanes / pulses in the shader)
    this.deckGeo = new THREE.BoxGeometry(1, 1, 1);
    this.deckAlong = new THREE.InstancedBufferAttribute(new Float32Array(MAX_DECKS), 1);
    this.deckAlong.setUsage(THREE.DynamicDrawUsage);
    this.deckGeo.setAttribute('aAlong', this.deckAlong);
    this.deckGeo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e9);
    const deckMat = createDeckMaterial(2 * 1500 * Math.sin(Math.PI / ROAD_SEG));
    this.mats.push(deckMat);
    this.decks = new THREE.InstancedMesh(this.deckGeo, deckMat, MAX_DECKS);
    this.decks.setColorAt(0, _c.setRGB(1, 1, 1));
    this.decks.frustumCulled = false;
    this.decks.count = 0;
    this.decks.visible = false;
    this.decks.name = 'neon.ringRoad';
    this.decks.userData.perfOwner = 'neon';
    this.decks.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.decks.receiveShadow = true;
  }

  init(): void {
    installAirportPrefetch(this.ctx); // ASK-T1-mxrih38l: the scan's cold airport cells go to the placement worker
    const P = this.ctx.perf;
    for (const k of Object.keys(this.sp) as (keyof NeonKit['sp'])[]) this.sp[k] = P.id(`neon.${k}`);
    const scene = this.ctx.engine.scene;
    scene.add(this.bodies, this.tubes, this.halos, this.rings, this.ringHalos, this.sticks.mesh, this.decks);
    // Z02: every neon program compiles behind the loading bar (the realm is 700 km away: no hitch on arrival)
    warmMaterials(this.ctx, [
      ...this.mats.map((material) => ({ material, instanced: 'color' as const })),
      { material: this.sticks.mesh.material as THREE.Material },
    ]);
    const ev = this.ctx.events;
    this.offs.push(
      ev.on('blast', (e) => this.onBlast(e.position, e.radius)),
      ev.on('explosion', (e) => this.onBlast(e.position, e.radius)),
      ev.on('planeImpact', (e) => {
        // a crash, not a touch: landing on a pyramid's face is allowed
        if ((e.normalSpeed ?? 0) >= 14) this.onBlast(e.position, Math.max(30, Math.min(120, (e.normalSpeed ?? 40) * 0.6)));
      }),
      ev.on('damage.restored', (e) => {
        if (e.near) return; // T1 hook (HEALTH-245): a partial restore (one chain site) must not mend the whole realm
        if (this.broken.size) {
          this.broken.clear();
          this.sig = -1;
          this.scanT = 0;
        }
      }),
      ev.on('qualityChanged', ({ governed }) => {
        if (governed) return; // T1 hook (Z10): keyed on the level, which governed steps keep
        this.sig = -1;
        this.scanT = 0;
      }),
    );
  }

  private qIndex(): number {
    const l = this.ctx.quality.level;
    return l === 'low' ? 0 : l === 'medium' ? 1 : 2;
  }

  viewDistance(): number {
    const v = NEON_CFG.viewDist;
    return v[this.qIndex()] ?? 9000;
  }

  /** Per frame. `active` = the realm is near (the neon sky weight or a neon biome within a few km). */
  update(dt: number, active: boolean, surge: number): void {
    const cam = this.ctx.engine.camera;
    const el = this.ctx.engine.renderer.domElement;
    KIT_UNIFORMS.uPxAngle.value = (2 * Math.tan(THREE.MathUtils.degToRad(cam.fov) * 0.5)) / Math.max(200, el.height || 720);
    KIT_UNIFORMS.uSurge.value = surge;
    KIT_UNIFORMS.uHaloDist.value = this.qIndex() === 0 ? NEON_CFG.lowHaloDist : 0;
    this.sticks.setCap(NEON_CFG.sticks[this.qIndex()] ?? 1000);
    const P = this.ctx.perf;
    const S = this.sp;
    P.begin(S.sticks);
    this.sticks.update(dt);
    P.end(S.sticks);
    this.scanT -= this.ctx.engine.realDt ?? dt;
    // a teleport / big jump: rescan now (the Ring Road's deck must be solid before a dropped car lands on it)
    const f = this.ctx.control?.active?.focus ?? cam.position;
    const ox = this.ctx.origin.offset;
    const jx = f.x + ox.x - this.lastFx;
    const jz = f.z + ox.z - this.lastFz;
    if (jx * jx + jz * jz > 400 * 400) this.rescan = 4;
    this.lastFx = f.x + ox.x;
    this.lastFz = f.z + ox.z;
    if (this.scanT <= 0 || this.pending || this.rescan > 0) {
      this.scanT = 0.5;
      if (this.rescan > 0) this.rescan--;
      if (active || this.nTubes + this.nBodies + this.nRings > 0) {
        P.begin(S.scan);
        this.scan(active);
        P.end(S.scan);
      }
    }
    P.begin(S.rings);
    if (this.nRings) this.ringPass(dt);
    P.end(S.rings);
    P.begin(S.arches);
    if (this.arches.length || this.wells.length) this.archPass(dt);
    P.end(S.arches);
  }

  // ─────────────────────────────── scan + rebuild ───────────────────────────────

  private scan(active: boolean): void {
    const o = this.ctx.origin.offset;
    const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    const fx = f.x + o.x;
    const fz = f.z + o.z;
    const V = active ? this.viewDistance() : 0;
    if (V <= 0) {
      this.dense.length = 0;
      this.grandTmp.length = 0;
      this.pending = false;
    } else {
      // ASK-T1-mxrd92xi: a time budget per scan (≤ 2 ms, 6 behind the fade, one piece at least), not a cell count (60
      // far-ring cells + the landmarks were 0.7 s in ONE frame after a teleport into the realm): the airport cells and
      // landmark cells first (the Ring Road decks), meanwhile the lists stand as they are; then the dense cells
      const dl = performance.now() + (this.ctx.tasks.covered() ? 6 : 2);
      if (neonScanWarm(fx - V, fz - V, fx + V, fz + V, dl)) {
        neonGrandsInRect(fx - V, fz - V, fx + V, fz + V, this.grandTmp);
        this.pending = !neonItemsInRect(fx - V, fz - V, fx + V, fz + V, this.dense, 1e9, undefined, dl);
      } else this.pending = true;
    }
    // visible set signature
    let sig = this.broken.size * 7919 + this.qIndex() * 31;
    for (const it of this.dense) if (len2(it.ax - fx, it.az - fz) < V + it.size) sig = (sig * 31 + it.seed) | 0;
    for (const g of this.grandTmp) sig = (sig * 31 + g.grand.seed) | 0;
    // an arrival fills 60 cells a scan: a full rebuild every 3rd of those scans (the grands, Ring Road decks included,
    // are complete from the first scan), then one when complete
    if (!this.pending) this.pendSkip = 0;
    if (sig !== this.sig && (!this.pending || this.pendSkip++ % 3 === 0)) {
      this.sig = sig;
      const P = this.ctx.perf;
      P.begin(this.sp.rebuild);
      this.rebuild(fx, fz, V);
      P.end(this.sp.rebuild);
    }
    this.ctx.perf.begin(this.sp.colliders);
    this.syncColliders(fx, fz);
    this.ctx.perf.end(this.sp.colliders);
  }

  private rebuild(fx: number, fz: number, V: number): void {
    const o = this.ctx.origin.offset;
    for (const m of [this.tubes, this.halos, this.bodies, this.rings, this.ringHalos, this.decks]) m.position.set(0, 0, 0);
    this.nDecks = 0;
    this.roads.length = 0;
    this.items.length = 0;
    this.grands.length = 0;
    this.ringItems.length = 0;
    this.ringFlash.length = 0;
    this.arches.length = 0;
    this.wells.length = 0;
    this.nTubes = 0;
    this.nBodies = 0;
    this.nRings = 0;
    for (const it of this.dense) {
      if (this.broken.has(it.key)) continue;
      if (len2(it.ax - fx, it.az - fz) > V + it.size) continue;
      this.items.push(it);
      const x = it.ax - o.x;
      const z = it.az - o.z;
      if (it.kind === KIND_PYRAMID) this.addPyramid(it, x, z);
      else if (it.kind === KIND_ARCH) {
        const start = this.nTubes;
        this.addArch(x, it.ay, z, it.yaw, it.size, it.size2, NEON_DISTRICT_COLORS[it.district], NEON.whiteHot, Math.max(1.6, it.size * 0.008));
        this.arches.push({ item: it, yaw: it.yaw, span: it.size, h: it.size2, start, count: this.nTubes - start, flash: 0, side: 0 });
      }
      else if (it.kind === KIND_RING) this.addRing(it, x, z);
    }
    for (const g of this.grandTmp) {
      this.grands.push(g);
      if (!this.broken.has(g.grand.key)) {
        this.items.push(g.grand);
        this.addGrand(g.grand, g.grand.ax - o.x, g.grand.az - o.z);
      }
      if (g.gate && !this.broken.has(g.gate.key)) {
        this.items.push(g.gate);
        const gx = g.gate.ax - o.x;
        const gz = g.gate.az - o.z;
        // the Sun Gate: three nested arcs, pink → orange → gold, its opening facing north–south (yaw 0: span along x)
        const start = this.nTubes;
        this.addArch(gx, g.gate.ay, gz, 0, g.gate.size, g.gate.size2, NEON.pink, 0xff8a1a, 5);
        this.addArch(gx, g.gate.ay, gz, 0, g.gate.size * 0.86, g.gate.size2 * 0.88, 0xffb03a, 0xffe84a, 3.5);
        this.arches.push({ item: g.gate, yaw: 0, span: g.gate.size, h: g.gate.size2, start, count: this.nTubes - start, flash: 0, side: 0 });
      }
      if (g.well && !this.broken.has(g.well.key)) {
        this.items.push(g.well);
        this.wells.push(g.well);
        const wx = g.well.ax - o.x;
        const wz = g.well.az - o.z;
        this.tube(wx, g.well.ay, wz, wx, g.well.ay + g.well.size, wz, 14, linColor(0xdff8ff, 6, _c));
        this.tube(wx, g.well.ay, wz, wx, g.well.ay + g.well.size * 0.6, wz, 36, linColor(NEON.cyan, 0.9, _c));
        for (let k = 0; k < 8; k++) {
          const a0 = (k / 8) * Math.PI * 2;
          const a1 = ((k + 1) / 8) * Math.PI * 2;
          this.tube(wx + Math.cos(a0) * 90, g.well.ay + 1, wz + Math.sin(a0) * 90, wx + Math.cos(a1) * 90, g.well.ay + 1, wz + Math.sin(a1) * 90, 3, linColor(NEON.cyan, 3, _c));
        }
      }
      if (g.road) {
        this.items.push(g.road);
        this.roads.push(g.road);
        this.addRingRoad(g.road, g.road.ax - o.x, g.road.az - o.z);
      }
    }
    this.decks.count = this.nDecks;
    this.decks.visible = this.nDecks > 0;
    for (const a of [this.decks.instanceMatrix, this.decks.instanceColor, this.deckAlong]) {
      if (!a) continue;
      setUpdateRange(a, Math.max(1, this.nDecks) * a.itemSize);
      a.needsUpdate = true;
    }
    const n = this.nTubes;
    this.tubes.count = n;
    this.halos.count = n;
    this.bodies.count = this.nBodies;
    this.rings.count = this.nRings;
    this.ringHalos.count = this.nRings;
    this.tubes.visible = this.halos.visible = n > 0;
    this.bodies.visible = this.nBodies > 0;
    this.rings.visible = this.ringHalos.visible = this.nRings > 0;
    // upload only what is used (the buffers are sized for the worst case)
    const up = (a: THREE.BufferAttribute | null | undefined, count: number) => {
      if (!a) return;
      setUpdateRange(a, Math.max(1, count) * a.itemSize);
      a.needsUpdate = true;
    };
    up(this.tubes.instanceMatrix, n);
    up(this.tubes.instanceColor, n);
    up(this.bodies.instanceMatrix, this.nBodies);
    up(this.bodies.instanceColor, this.nBodies);
    up(this.rings.instanceMatrix, this.nRings);
    up(this.rings.instanceColor, this.nRings);
    up(this.spin, this.nRings);
  }

  /** One tube instance from A to B (LOCAL), radius r, linear HDR colour. */
  private tube(ax: number, ay: number, az: number, bx: number, by: number, bz: number, r: number, col: THREE.Color): void {
    if (this.nTubes >= MAX_TUBES) return;
    _a.set(ax, ay, az);
    _d.set(bx - ax, by - ay, bz - az);
    const L = _d.length();
    if (L < 1e-3) return;
    _b.copy(_d).multiplyScalar(1 / L);
    _s1.crossVectors(_b, Math.abs(_b.y) < 0.9 ? _up : _x).normalize();
    _s2.crossVectors(_s1, _b);
    _s1.multiplyScalar(r);
    _s2.multiplyScalar(r);
    const e = this.tubes.instanceMatrix.array as Float32Array;
    const i = this.nTubes * 16;
    e[i] = _s1.x;
    e[i + 1] = _s1.y;
    e[i + 2] = _s1.z;
    e[i + 3] = 0;
    e[i + 4] = _d.x;
    e[i + 5] = _d.y;
    e[i + 6] = _d.z;
    e[i + 7] = 0;
    e[i + 8] = _s2.x;
    e[i + 9] = _s2.y;
    e[i + 10] = _s2.z;
    e[i + 11] = 0;
    e[i + 12] = ax;
    e[i + 13] = ay;
    e[i + 14] = az;
    e[i + 15] = 1;
    this.tubes.setColorAt(this.nTubes, col);
    this.nTubes++;
  }

  /** Corner k (0..3) of a square of half-width hw around (x, z), turned by yaw (LOCAL). */
  private corner(x: number, z: number, hw: number, yaw: number, k: number, out: THREE.Vector3, y: number): THREE.Vector3 {
    const sx = k === 0 || k === 3 ? -1 : 1;
    const sz = k < 2 ? -1 : 1;
    const c = Math.cos(yaw);
    const s = Math.sin(yaw);
    const lx = sx * hw;
    const lz = sz * hw;
    return out.set(x + c * lx + s * lz, y, z - s * lx + c * lz);
  }

  private addPyramid(it: NeonItem, x: number, z: number): void {
    const h = it.size;
    const hw = it.size2;
    const y0 = it.ay;
    if (this.nBodies < MAX_BODIES) {
      _q.setFromAxisAngle(_up, it.yaw);
      _m.compose(_p.set(x, y0 - 0.6, z), _q, _sc.set(hw, h, hw));
      this.bodies.setMatrixAt(this.nBodies, _m);
      this.bodies.setColorAt(this.nBodies, linColor(NEON_DISTRICT_COLORS[it.district], 1.7, _c));
      this.nBodies++;
    }
    const r = Math.max(1.1, h * 0.0055);
    const col = linColor(NEON_DISTRICT_COLORS[it.district], 2.6, _c);
    const ay = y0 + 0.4;
    for (let k = 0; k < 4; k++) {
      this.corner(x, z, hw, it.yaw, k, _p, ay);
      const px = _p.x;
      const pz = _p.z;
      this.corner(x, z, hw, it.yaw, (k + 1) % 4, _p, ay);
      this.tube(px, ay, pz, _p.x, ay, _p.z, r, col);
      this.tube(px, ay, pz, x, y0 + h, z, r, col);
    }
    if (h >= 240) {
      // a white-hot waist band at 45 %
      const wy = y0 + h * 0.45;
      const whw = hw * 0.55;
      linColor(NEON.whiteHot, 2.2, _c);
      for (let k = 0; k < 4; k++) {
        this.corner(x, z, whw, it.yaw, k, _p, wy);
        const px = _p.x;
        const pz = _p.z;
        this.corner(x, z, whw, it.yaw, (k + 1) % 4, _p, wy);
        this.tube(px, wy, pz, _p.x, wy, _p.z, r * 0.6, _c);
      }
    }
  }

  /** The Grand Pyramid: one glass body, five colour tiers stacked (pink at the foot → ultraviolet at the top). */
  private addGrand(it: NeonItem, x: number, z: number): void {
    const h = it.size;
    const hw = it.size2;
    const y0 = it.ay;
    if (this.nBodies < MAX_BODIES) {
      _q.setFromAxisAngle(_up, it.yaw);
      _m.compose(_p.set(x, y0 - 1, z), _q, _sc.set(hw, h, hw));
      this.bodies.setMatrixAt(this.nBodies, _m);
      this.bodies.setColorAt(this.nBodies, linColor(NEON.pink, 1.6, _c));
      this.nBodies++;
    }
    const r = 7;
    for (let t = 0; t < 5; t++) {
      const f0 = t / 5;
      const f1 = (t + 1) / 5;
      const ya = y0 + h * f0;
      const yb = y0 + h * f1;
      const ha = hw * (1 - f0);
      const hb = hw * (1 - f1);
      const col = linColor(NEON_DISTRICT_COLORS[t], 2.8, _c);
      for (let k = 0; k < 4; k++) {
        this.corner(x, z, ha, it.yaw, k, _a, ya);
        const ax0 = _a.x;
        const az0 = _a.z;
        this.corner(x, z, hb, it.yaw, k, _b, yb);
        this.tube(ax0, ya, az0, _b.x, yb, _b.z, r, col);
        this.corner(x, z, ha, it.yaw, (k + 1) % 4, _b, ya);
        this.tube(ax0, ya + (t === 0 ? 0.6 : 0), az0, _b.x, ya + (t === 0 ? 0.6 : 0), _b.z, r * (t === 0 ? 1 : 0.8), col);
      }
    }
    // white-hot capstone spike
    this.tube(x, y0 + h * 0.98, z, x, y0 + h + 60, z, 5, linColor(NEON.whiteHot, 5, _c));
  }

  /**
   * A neon arch: outer arc in `col`, inner arc in `col2`, cross struts; a half-ellipse of span `span` and height `H`
   * in the vertical plane through (x, z) along the direction `yaw` (LOCAL).
   */
  private addArch(x: number, y0: number, z: number, yaw: number, span: number, H: number, col: number, col2: number, r: number): void {
    const ux = Math.cos(yaw);
    const uz = -Math.sin(yaw);
    const seg = 14;
    const c1 = linColor(col, 2.6, _c1);
    const c2 = linColor(col2, 2.2, _c2);
    const inset = Math.max(6, span * 0.05);
    let px = 0;
    let py = 0;
    let pz = 0;
    let qx = 0;
    let qy = 0;
    let qz = 0;
    for (let k = 0; k <= seg; k++) {
      const th = (k / seg) * Math.PI;
      const ox = Math.cos(th) * span * 0.5;
      const oy = Math.sin(th) * H;
      const ix = Math.cos(th) * (span * 0.5 - inset);
      const iy = Math.sin(th) * (H - inset);
      const ax = x + ux * ox;
      const az = z + uz * ox;
      const bx = x + ux * ix;
      const bz = z + uz * ix;
      const ay = y0 + oy;
      const by = y0 + iy;
      if (k > 0) {
        this.tube(px, py, pz, ax, ay, az, r, c1);
        this.tube(qx, qy, qz, bx, by, bz, r * 0.75, c2);
        if (k % 2 === 0) this.tube(ax, ay, az, bx, by, bz, r * 0.5, c2);
      }
      px = ax;
      py = ay;
      pz = az;
      qx = bx;
      qy = by;
      qz = bz;
    }
  }

  private addRing(it: NeonItem, x: number, z: number): void {
    if (this.nRings >= MAX_RINGS) return;
    const i = this.nRings;
    _m.compose(_p.set(x, it.ay + it.size2, z), _q.identity(), _sc.setScalar(it.size));
    this.rings.setMatrixAt(i, _m);
    this.rings.setColorAt(i, linColor(NEON_DISTRICT_COLORS[it.district], 2.6, _c));
    const sp = this.spin.array as Float32Array;
    sp[i * 2] = it.yaw;
    sp[i * 2 + 1] = (0.07 + 0.1 * ((it.seed % 1000) / 1000)) * (it.seed % 2 ? 1 : -1);
    this.ringItems.push(it);
    this.ringFlash.push(0);
    this.nRings++;
  }

  // ─────────────────────────────── fly-through ───────────────────────────────

  private ringPass(dt: number): void {
    const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    const o = this.ctx.origin.offset;
    const uTime = GLOBAL_UNIFORMS.uTime.value as number;
    let flashDirty = false;
    for (let i = 0; i < this.nRings; i++) {
      const it = this.ringItems[i];
      const cx = it.ax - o.x;
      const cy = it.ay + it.size2;
      const cz = it.az - o.z;
      const dx = f.x - cx;
      const dy = f.y - cy;
      const dz = f.z - cz;
      const R = it.size;
      if (this.ringFlash[i] > 0) {
        this.ringFlash[i] = Math.max(0, this.ringFlash[i] - dt);
        const k = this.ringFlash[i];
        this.rings.setColorAt(i, linColor(NEON_DISTRICT_COLORS[it.district], 2.6, _c).lerp(_white, Math.min(1, k)).multiplyScalar(1 + 3 * k));
        flashDirty = true;
      }
      if (dx * dx + dy * dy + dz * dz > (R * 2.5) * (R * 2.5)) {
        this.ringSide.delete(it.key);
        continue;
      }
      const sp = this.spin.array as Float32Array;
      const a = sp[i * 2] + uTime * sp[i * 2 + 1];
      const nx = Math.sin(a);
      const nz = Math.cos(a);
      const s = dx * nx + dz * nz;
      const side = s >= 0 ? 1 : -1;
      const prev = this.ringSide.get(it.key);
      this.ringSide.set(it.key, side);
      if (prev !== undefined && prev !== side) {
        // crossed the ring's plane: inside the hoop?
        const ix = dx - nx * s;
        const iz = dz - nz * s;
        if (Math.sqrt(ix * ix + dy * dy + iz * iz) < R * 0.92) this.onRingPass(i);
      }
    }
    if (flashDirty && this.rings.instanceColor) this.rings.instanceColor.needsUpdate = true;
  }

  /** Arches (and the Sun Gate): fly / drive through the opening → it flares white, a chime. The Lightwell: a white-out. */
  private archPass(dt: number): void {
    const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    const o = this.ctx.origin.offset;
    let dirty = false;
    for (const a of this.arches) {
      if (a.flash > 0) {
        a.flash = Math.max(0, a.flash - dt);
        const k = a.flash;
        const e = this.tubes.instanceColor?.array as Float32Array | undefined;
        if (e) {
          // brighten toward white while flashing, back to the stored colours afterwards (rebuild restores exactly)
          for (let i = a.start; i < a.start + a.count; i++) {
            e[i * 3] = Math.max(e[i * 3], 6 * k);
            e[i * 3 + 1] = Math.max(e[i * 3 + 1], 6 * k);
            e[i * 3 + 2] = Math.max(e[i * 3 + 2], 6 * k);
          }
          dirty = true;
          if (k <= 0) this.sig = -1; // restore the colours
        }
      }
      const cx = a.item.ax - o.x;
      const cz = a.item.az - o.z;
      const dx = f.x - cx;
      const dz = f.z - cz;
      if (dx * dx + dz * dz > a.span * a.span) {
        a.side = 0;
        continue;
      }
      // the arch plane holds the span direction u = (cos yaw, −sin yaw) and up; its normal n = (sin yaw, cos yaw)
      const ux = Math.cos(a.yaw);
      const uz = -Math.sin(a.yaw);
      const s = dx * Math.sin(a.yaw) + dz * Math.cos(a.yaw);
      const side = s >= 0 ? 1 : -1;
      if (a.side !== 0 && side !== a.side) {
        const along = dx * ux + dz * uz;
        const y = f.y - a.item.ay;
        const half = a.span * 0.5;
        const q = Math.abs(along) / half;
        if (q < 1 && y > 0 && y < a.h * Math.sqrt(Math.max(0, 1 - q * q))) {
          a.flash = 0.9;
          this.archPasses++;
          this.ctx.events.emit('neon.sfx', { kind: 'chime', gain: 0.9 });
          this.ctx.events.emit('toast', { text: a.item.kind === KIND_GATE ? '🌅 THROUGH THE SUN GATE' : `✨ ARCH ×${this.archPasses}` });
        }
      }
      a.side = side;
    }
    if (dirty && this.tubes.instanceColor) this.tubes.instanceColor.needsUpdate = true;
    // the Lightwell: through the beam = a white-out + glitch (3 s cooldown)
    this.wellCool = Math.max(0, this.wellCool - dt);
    if (this.wellCool <= 0) {
      for (const w of this.wells) {
        const dx = f.x - (w.ax - o.x);
        const dz = f.z - (w.az - o.z);
        if (dx * dx + dz * dz < 40 * 40 && f.y > w.ay && f.y < w.ay + w.size) {
          this.wellCool = 3;
          this.ctx.events.emit('neon.well', { key: w.key });
          this.ctx.events.emit('neon.sfx', { kind: 'drop', gain: 0.5 });
          this.ctx.events.emit('toast', { text: '🔦 THROUGH THE LIGHTWELL' });
        }
      }
    }
  }

  private onRingPass(i: number): void {
    this.ringFlash[i] = 0.8;
    this.ringPasses++;
    const it = this.ringItems[i];
    this.ctx.events.emit('neon.ring', { key: it.key, count: this.ringPasses });
    this.ctx.events.emit('toast', { text: `💫 RING ×${this.ringPasses}` });
    this.ctx.events.emit('neon.sfx', { kind: 'chime', gain: 1 });
  }

  // ─────────────────────────────── solid pyramids ───────────────────────────────

  private syncColliders(fx: number, fz: number): void {
    this.syncRoads(fx, fz);
    // drop far / broken ones
    for (const [key, l] of this.live) {
      if (this.broken.has(key) || len2(l.item.ax - fx, l.item.az - fz) > COLLIDER_DIST + 600) this.dropLive(key, l);
    }
    for (const it of this.items) {
      if (it.kind !== KIND_PYRAMID && it.kind !== KIND_GRAND) continue;
      if (this.live.has(it.key) || this.broken.has(it.key)) continue;
      if (len2(it.ax - fx, it.az - fz) > COLLIDER_DIST + it.size2) continue;
      this.makeLive(it);
    }
  }

  private makeLive(it: NeonItem): void {
    const o = this.ctx.origin.offset;
    const x = it.ax - o.x;
    const z = it.az - o.z;
    const pts = new Float32Array(15);
    for (let k = 0; k < 4; k++) {
      this.corner(0, 0, it.size2, it.yaw, k, _p, 0);
      pts[k * 3] = _p.x;
      pts[k * 3 + 1] = -2;
      pts[k * 3 + 2] = _p.z;
    }
    pts[12] = 0;
    pts[13] = it.size;
    pts[14] = 0;
    let col: RAPIER.Collider | null = null;
    try {
      const desc = R.ColliderDesc.convexHull(pts);
      if (desc) {
        desc.setTranslation(x, it.ay - 0.6, z).setCollisionGroups(groups(G.WORLD)).setFriction(0.6).setRestitution(0.1);
        col = this.ctx.physics.world.createCollider(desc);
        this.ctx.physics.tag(col, { kind: 'building', material: 'glass' });
      }
    } catch {
      col = null;
    }
    let dmg: DestructibleHandle | null = null;
    const D = this.ctx.damage;
    if (D) {
      try {
        dmg = D.register({
          kind: 'structure',
          material: 'neon',
          center: new THREE.Vector3(x, it.ay + it.size * 0.4, z),
          half: new THREE.Vector3(it.size2 * 0.75, it.size * 0.4, it.size2 * 0.75),
          yaw: it.yaw,
          hp: it.kind === KIND_GRAND ? 4000 : 140 + it.size * 1.8,
          height: it.size,
          colliders: col ? [col.handle] : undefined,
          owner: this,
          onHit: () => {
            /* the drop + burns come from the blast events */
          },
          onDestroyed: (_h, hit) => {
            // not inside D01's own loop (the shatter unregisters this destructible): right after it
            const p = hit?.point ? hit.point.clone() : null;
            queueMicrotask(() => this.shatter(it, p));
          },
        });
      } catch {
        dmg = null;
      }
    }
    this.live.set(it.key, { item: it, col, dmg });
  }

  private dropLive(key: string, l: Live): void {
    if (l.col) {
      try {
        this.ctx.physics.removeCollider(l.col);
      } catch {
        /* gone */
      }
      l.col = null;
    }
    if (l.dmg) {
      try {
        l.dmg.unregister();
      } catch {
        /* gone */
      }
      l.dmg = null;
    }
    this.live.delete(key);
  }

  /** Is a LOCAL point inside (or within `pad` of) a pyramid? */
  private insidePyramid(it: NeonItem, p: THREE.Vector3, pad: number): boolean {
    const o = this.ctx.origin.offset;
    const lx = p.x + o.x - it.ax;
    const lz = p.z + o.z - it.az;
    const y = p.y - it.ay;
    if (y < -pad || y > it.size + pad) return false;
    const c = Math.cos(it.yaw);
    const s = Math.sin(it.yaw);
    const rx = c * lx - s * lz;
    const rz = s * lx + c * lz;
    const half = it.size2 * (1 - Math.max(0, y) / it.size) + pad;
    return Math.abs(rx) <= half && Math.abs(rz) <= half;
  }

  /** Big blasts / plane impacts inside a pyramid shatter it (with or without D01). */
  private onBlast(pos: THREE.Vector3, radius: number): void {
    if (pos && radius >= 8 && this.roads.length) this.blastRoads(pos, radius);
    if (!pos || !(radius >= 18) || !this.items.length) return;
    for (let k = this.items.length - 1; k >= 0; k--) {
      const it = this.items[k];
      if (it.kind !== KIND_PYRAMID && it.kind !== KIND_GRAND) continue;
      if (this.broken.has(it.key)) continue;
      // big pyramids need a big hit: the Grand only goes to ≥ 60 m blasts
      if (it.kind === KIND_GRAND ? radius < 60 : radius < Math.min(30, 12 + it.size * 0.06)) continue;
      if (this.insidePyramid(it, pos, Math.max(8, radius * 0.4))) this.shatter(it, _d.copy(pos));
    }
  }

  /**
   * Shatter a pyramid: its edges and scan bands become tumbling glowing sticks, a huge neon blast (→ the bass drop,
   * the shock ring, a burnt crater), slow-mo when you are close. `hit` = LOCAL impact point (else 1/3 up the centre).
   */
  shatter(it: NeonItem, hit: THREE.Vector3 | null): boolean {
    if (this.broken.has(it.key)) return false;
    this.broken.add(it.key);
    this.shattered++;
    const l = this.live.get(it.key);
    if (l) this.dropLive(it.key, l);
    const o = this.ctx.origin.offset;
    const x = it.ax - o.x;
    const z = it.az - o.z;
    const h = it.size;
    const hw = it.size2;
    const y0 = it.ay;
    const hp = hit ?? _d.set(x, y0 + h * 0.33, z);
    const hx = hp.x;
    const hy = hp.y;
    const hz = hp.z;
    const pool = this.sticks;
    pool.begin(it.ax, it.az);
    const budget = Math.floor(pool.cap * (it.kind === KIND_GRAND ? 1 : 0.85));
    const edgesLen = 4 * 2 * hw + 4 * len2(h, hw * Math.SQRT2);
    const bandsLen = 4 * 2 * hw * 0.5 * 9;
    const total = edgesLen + bandsLen * 0.35;
    const piece = Math.max(4, total / budget);
    const gk = 9.8 * THREE.MathUtils.clamp(h / 160, 1, 3.2);
    const speed = THREE.MathUtils.clamp(h * 0.12, 14, 70);
    const life = NEON_CFG.stickLife;
    const r = Math.max(1.1, h * 0.0055);
    let n = 0;
    const emit = (ax: number, ay: number, az: number, bx: number, by: number, bz: number, hex: number, kWhite: number) => {
      const L = len3(bx - ax, by - ay, bz - az);
      const cnt = Math.max(1, Math.round(L / piece));
      const dx = (bx - ax) / L;
      const dy = (by - ay) / L;
      const dz = (bz - az) / L;
      _c.set(hex).multiplyScalar(2.4);
      for (let k = 0; k < cnt && n < budget; k++) {
        const u = (k + 0.5) / cnt;
        const sx = ax + (bx - ax) * u;
        const sy = ay + (by - ay) * u;
        const sz = az + (bz - az) * u;
        // outward from the pyramid's axis, away from the hit, up
        let ox = sx - x;
        let oz = sz - z;
        const ol = len2(ox, oz) || 1;
        ox /= ol;
        oz /= ol;
        let ix = sx - hx;
        let iy = sy - hy;
        let iz = sz - hz;
        const il = len3(ix, iy, iz) || 1;
        const near = Math.max(0, 1 - il / (h * 1.2));
        ix /= il;
        iy /= il;
        iz /= il;
        const sp = speed * (0.35 + Math.random() * 0.8);
        SPAWN.x = sx;
        SPAWN.y = sy;
        SPAWN.z = sz;
        SPAWN.vx = ox * sp * 0.7 + ix * speed * 1.4 * near + (Math.random() - 0.5) * speed * 0.4;
        SPAWN.vy = (0.25 + Math.random() * 0.6) * speed + iy * speed * near;
        SPAWN.vz = oz * sp * 0.7 + iz * speed * 1.4 * near + (Math.random() - 0.5) * speed * 0.4;
        SPAWN.dx = dx;
        SPAWN.dy = dy;
        SPAWN.dz = dz;
        SPAWN.len = (L / cnt) * (0.75 + Math.random() * 0.2);
        SPAWN.thick = r * (0.7 + Math.random() * 0.5);
        SPAWN.ground = y0 + 0.3;
        SPAWN.gravity = gk;
        SPAWN.r = _c.r * (kWhite > 0 ? 1.1 : 1);
        SPAWN.g = _c.g;
        SPAWN.b = _c.b;
        SPAWN.life = life * (0.75 + Math.random() * 0.4);
        pool.spawn(SPAWN);
        n++;
      }
    };
    if (it.kind === KIND_GRAND) {
      for (let t = 0; t < 5; t++) {
        const f0 = t / 5;
        const f1 = (t + 1) / 5;
        const ya = y0 + h * f0;
        const yb = y0 + h * f1;
        for (let k = 0; k < 4; k++) {
          this.corner(x, z, hw * (1 - f0), it.yaw, k, _a, ya);
          const ax0 = _a.x;
          const az0 = _a.z;
          this.corner(x, z, hw * (1 - f1), it.yaw, k, _b, yb);
          emit(ax0, ya, az0, _b.x, yb, _b.z, NEON_DISTRICT_COLORS[t], 0);
          this.corner(x, z, hw * (1 - f0), it.yaw, (k + 1) % 4, _b, ya);
          emit(ax0, ya, az0, _b.x, ya, _b.z, NEON_DISTRICT_COLORS[t], 0);
        }
      }
    } else {
      const hex = NEON_DISTRICT_COLORS[it.district];
      for (let k = 0; k < 4; k++) {
        this.corner(x, z, hw, it.yaw, k, _a, y0);
        const ax0 = _a.x;
        const az0 = _a.z;
        this.corner(x, z, hw, it.yaw, (k + 1) % 4, _b, y0);
        emit(ax0, y0 + 0.4, az0, _b.x, y0 + 0.4, _b.z, hex, 0);
        emit(ax0, y0 + 0.4, az0, x, y0 + h, z, hex, 0);
      }
      // the faces' scan bands burst into sticks too
      for (let b = 1; b < 9 && n < budget; b++) {
        const f = b / 9;
        const yb = y0 + h * f;
        const bh = hw * (1 - f);
        for (let k = 0; k < 4 && n < budget; k++) {
          if (Math.random() < 0.45) continue;
          this.corner(x, z, bh, it.yaw, k, _a, yb);
          const ax0 = _a.x;
          const az0 = _a.z;
          this.corner(x, z, bh, it.yaw, (k + 1) % 4, _b, yb);
          emit(ax0, yb, az0, _b.x, yb, _b.z, hex, 0);
        }
      }
    }
    // the rebuild drops its instances next frame
    this.sig = -1;
    this.scanT = 0;
    // a magenta fireball with a grid-lined shock ring (F01 neon + F02), the drop and the burn come with it
    const tier = it.kind === KIND_GRAND || h >= 450 ? 'nuke' : h >= 160 ? 'huge' : 'medium';
    try {
      this.ctx.fx.blast?.({ position: new THREE.Vector3(hx, Math.max(hy, y0 + 2), hz), tier, style: 'neon', radius: Math.min(220, 30 + h * 0.3), source: 'neon.shatter', damage: false, sourceRef: this });
    } catch {
      /* F01 absent */
    }
    // slow-mo when it happens near you
    const cam = this.ctx.engine.camera.position;
    const d = len2(cam.x - x, cam.z - z);
    if (d < 1200 + h * 3) {
      try {
        this.ctx.game.holdTimeScale('neon.shatter', 0.35);
        setTimeout(() => this.ctx.game.holdTimeScale('neon.shatter', null), 1300);
      } catch {
        /* no time holds */
      }
    }
    this.ctx.events.emit('neon.shatter', { key: it.key, kind: it.kind === KIND_GRAND ? 'grand' : 'pyramid', position: new THREE.Vector3(x, y0 + h * 0.33, z), size: h });
    return true;
  }

  // ─────────────────────────────── the Ring Road ───────────────────────────────

  /** Segment k of a ring road: LOCAL centre of its deck top → out, returns its yaw (local +Z = the tangent). */
  private segPose(road: NeonItem, k: number, out: THREE.Vector3): number {
    const o = this.ctx.origin.offset;
    const th = ((k + 0.5) / ROAD_SEG) * Math.PI * 2;
    out.set(road.ax - o.x + road.size * Math.sin(th), road.ay, road.az - o.z + road.size * Math.cos(th));
    return Math.atan2(Math.cos(th), -Math.sin(th));
  }

  private addRingRoad(road: NeonItem, cx: number, cz: number): void {
    const R = road.size;
    const N = ROAD_SEG;
    const L = 2 * R * Math.sin(Math.PI / N);
    const y = road.ay;
    const along = this.deckAlong.array as Float32Array;
    for (let k = 0; k < N; k++) {
      if (this.broken.has(`${road.key}:${k}`)) continue;
      const district = Math.floor((k / N) * 5) % 5;
      const yaw = this.segPose(road, k, _p);
      if (this.nDecks < MAX_DECKS) {
        _q.setFromAxisAngle(_up, yaw);
        _m.compose(_a.set(_p.x, y - 0.6, _p.z), _q, _sc.set(ROAD_W, 1.2, L + 1.2));
        this.decks.setMatrixAt(this.nDecks, _m);
        this.decks.setColorAt(this.nDecks, linColor(NEON_DISTRICT_COLORS[district], 1.8, _c));
        along[this.nDecks] = k * L;
        this.nDecks++;
      }
      const th0 = (k / N) * Math.PI * 2;
      const th1 = ((k + 1) / N) * Math.PI * 2;
      linColor(NEON_DISTRICT_COLORS[district], 2.6, _c);
      for (const side of [-ROAD_W * 0.5, ROAD_W * 0.5]) {
        const rr = R + side;
        this.tube(cx + rr * Math.sin(th0), y + 0.95, cz + rr * Math.cos(th0), cx + rr * Math.sin(th1), y + 0.95, cz + rr * Math.cos(th1), 0.32, _c);
      }
      if (k % 6 === 0) {
        // a pylon down into the glass + a beam under the deck
        const th = th0;
        const px = cx + R * Math.sin(th);
        const pz = cz + R * Math.cos(th);
        this.tube(px, y - 130, pz, px, y - 1.25, pz, 3.4, linColor(0x2a1850, 1, _c));
        this.tube(px, y - 22, pz, px, y - 18, pz, 4.4, linColor(NEON_DISTRICT_COLORS[district], 2.4, _c));
        this.tube(cx + (R - 14) * Math.sin(th), y - 1.6, cz + (R - 14) * Math.cos(th), cx + (R + 14) * Math.sin(th), y - 1.6, cz + (R + 14) * Math.cos(th), 0.9, linColor(NEON_DISTRICT_COLORS[district], 1.6, _c));
      }
    }
  }

  /** Solid decks + edge walls for the ring roads within 3 km (all at once: the teleport drops cars on them). */
  private syncRoads(fx: number, fz: number): void {
    for (const key of Array.from(this.roadCols.keys())) {
      const r = this.roads.find((x) => x.key === key);
      if (!r || len2(r.ax - fx, r.az - fz) > r.size + 4200) this.dropRoad(key);
    }
    for (const r of this.roads) {
      if (this.roadCols.has(r.key) || len2(r.ax - fx, r.az - fz) > r.size + 3000) continue;
      const cols: (RAPIER.Collider | null)[] = [];
      for (let k = 0; k < ROAD_SEG; k++) {
        if (this.broken.has(`${r.key}:${k}`)) {
          cols.push(null, null, null);
          continue;
        }
        this.makeSegCols(r, k, cols);
      }
      this.roadCols.set(r.key, cols);
    }
  }

  private makeSegCols(r: NeonItem, k: number, cols: (RAPIER.Collider | null)[]): void {
    const L = 2 * r.size * Math.sin(Math.PI / ROAD_SEG);
    const yaw = this.segPose(r, k, _p);
    const qy = Math.sin(yaw / 2);
    const qw = Math.cos(yaw / 2);
    const rx = Math.cos(yaw);
    const rz = -Math.sin(yaw);
    const make = (x: number, y: number, z: number, hx: number, hy: number, hz: number, road: boolean): RAPIER.Collider | null => {
      try {
        const d = R.ColliderDesc.cuboid(hx, hy, hz).setTranslation(x, y, z).setRotation({ x: 0, y: qy, z: 0, w: qw }).setCollisionGroups(groups(G.WORLD)).setFriction(road ? 1 : 0.4);
        const c = this.ctx.physics.world.createCollider(d);
        this.ctx.physics.tag(c, road ? { kind: 'road', material: 'asphalt' } : { kind: 'building', material: 'glass' });
        return c;
      } catch {
        return null;
      }
    };
    cols.push(make(_p.x, r.ay - 0.6, _p.z, ROAD_W * 0.5, 0.6, L * 0.5 + 0.6, true));
    const w = ROAD_W * 0.5 - 0.25;
    cols.push(make(_p.x + rx * w, r.ay + 0.55, _p.z + rz * w, 0.25, 0.55, L * 0.5 + 0.6, false));
    cols.push(make(_p.x - rx * w, r.ay + 0.55, _p.z - rz * w, 0.25, 0.55, L * 0.5 + 0.6, false));
  }

  private dropRoad(key: string): void {
    const cols = this.roadCols.get(key);
    if (!cols) return;
    for (const c of cols) {
      if (!c) continue;
      try {
        this.ctx.physics.removeCollider(c);
      } catch {
        /* gone */
      }
    }
    this.roadCols.delete(key);
  }

  /** Blasts on / under the deck break its segments: they fall as glass slabs, their edges burst into sticks. */
  private blastRoads(p: THREE.Vector3, radius: number): void {
    const o = this.ctx.origin.offset;
    for (const r of this.roads) {
      const cx = r.ax - o.x;
      const cz = r.az - o.z;
      const d2 = len2(p.x - cx, p.z - cz);
      if (Math.abs(d2 - r.size) > radius + ROAD_W || Math.abs(p.y - r.ay) > radius + 12) continue;
      const reach = Math.max(ROAD_W * 0.7, radius * 0.85);
      for (let k = 0; k < ROAD_SEG; k++) {
        const key = `${r.key}:${k}`;
        if (this.broken.has(key)) continue;
        this.segPose(r, k, _p);
        if (len3(_p.x - p.x, _p.y - p.y, _p.z - p.z) > reach) continue;
        this.breakSeg(r, k, key, p);
      }
    }
  }

  private breakSeg(r: NeonItem, k: number, key: string, blast: THREE.Vector3): void {
    this.broken.add(key);
    this.deckBreaks++;
    const cols = this.roadCols.get(r.key);
    if (cols) {
      for (let c = 0; c < 3; c++) {
        const col = cols[k * 3 + c];
        if (col) {
          try {
            this.ctx.physics.removeCollider(col);
          } catch {
            /* gone */
          }
        }
        cols[k * 3 + c] = null;
      }
    }
    const L = 2 * r.size * Math.sin(Math.PI / ROAD_SEG);
    const yaw = this.segPose(r, k, _p);
    const district = Math.floor((k / ROAD_SEG) * 5) % 5;
    // three glass slabs fall (D01 debris: physical, they crash on the ground 55 m below)
    const D = this.ctx.damage;
    if (D) {
      const fx = Math.sin(yaw);
      const fz = Math.cos(yaw);
      for (let s = -1; s <= 1; s++) {
        const x = _p.x + fx * s * (L / 3);
        const z = _p.z + fz * s * (L / 3);
        const away = new THREE.Vector3(x - blast.x, 0, z - blast.z);
        const al = away.length() || 1;
        away.multiplyScalar(6 / al).setY(-2 + Math.random() * 3);
        try {
          D.debris.spawn({
            position: new THREE.Vector3(x, r.ay - 0.6, z),
            quaternion: new THREE.Quaternion().setFromAxisAngle(_up, yaw),
            half: new THREE.Vector3(ROAD_W * 0.5, 0.6, L / 6),
            shape: 'slab', look: 'neon', color: NEON_DISTRICT_COLORS[district],
            velocity: away, angular: new THREE.Vector3((Math.random() - 0.5) * 1.2, (Math.random() - 0.5) * 0.4, (Math.random() - 0.5) * 1.2),
            mass: 20000, life: 25, collide: 'full', settle: 'fade', hot: 0.4,
          });
        } catch {
          /* pool full */
        }
      }
    }
    // the edge lines burst into sticks
    const pool = this.sticks;
    const o = this.ctx.origin.offset;
    pool.begin(_p.x + o.x, _p.z + o.z);
    _c.set(NEON_DISTRICT_COLORS[district]).multiplyScalar(2.6);
    const th0 = (k / ROAD_SEG) * Math.PI * 2;
    const th1 = ((k + 1) / ROAD_SEG) * Math.PI * 2;
    const cx = r.ax - o.x;
    const cz = r.az - o.z;
    for (const side of [-ROAD_W * 0.5, ROAD_W * 0.5]) {
      const rr = r.size + side;
      const ax = cx + rr * Math.sin(th0);
      const az = cz + rr * Math.cos(th0);
      const bx = cx + rr * Math.sin(th1);
      const bz = cz + rr * Math.cos(th1);
      const n = 10;
      for (let i = 0; i < n; i++) {
        const u = (i + 0.5) / n;
        SPAWN.x = ax + (bx - ax) * u;
        SPAWN.y = r.ay + 0.95;
        SPAWN.z = az + (bz - az) * u;
        SPAWN.vx = (SPAWN.x - blast.x) * 0.15 + (Math.random() - 0.5) * 8;
        SPAWN.vy = 4 + Math.random() * 10;
        SPAWN.vz = (SPAWN.z - blast.z) * 0.15 + (Math.random() - 0.5) * 8;
        const dl = len2(bx - ax, bz - az) || 1;
        SPAWN.dx = (bx - ax) / dl;
        SPAWN.dy = 0;
        SPAWN.dz = (bz - az) / dl;
        SPAWN.len = (dl / n) * 0.85;
        SPAWN.thick = 0.35;
        SPAWN.ground = r.ay - 56;
        SPAWN.gravity = 9.8;
        SPAWN.r = _c.r;
        SPAWN.g = _c.g;
        SPAWN.b = _c.b;
        SPAWN.life = 4 + Math.random() * 2;
        pool.spawn(SPAWN);
      }
    }
    this.sig = -1;
    this.scanT = 0;
  }

  /** Find a drawn item by key. */
  itemByKey(key: string): NeonItem | null {
    for (const it of this.items) if (it.key === key) return it;
    return null;
  }

  stats(): Record<string, number> {
    return {
      items: this.items.length,
      tubes: this.nTubes,
      bodies: this.nBodies,
      rings: this.nRings,
      solid: this.live.size,
      broken: this.broken.size,
      shattered: this.shattered,
      sticks: this.sticks.alive ? this.sticks.cap : 0,
      ringPasses: this.ringPasses,
      ringRoads: this.roads.length,
      archPasses: this.archPasses,
      deckBreaks: this.deckBreaks,
    };
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs = [];
    for (const [k, l] of Array.from(this.live)) this.dropLive(k, l);
    for (const k of Array.from(this.roadCols.keys())) this.dropRoad(k);
    for (const m of [this.tubes, this.halos, this.bodies, this.rings, this.ringHalos, this.decks]) m.removeFromParent();
    this.deckGeo.dispose();
    this.sticks.dispose();
    this.tubeGeo.dispose();
    this.bodyGeo.dispose();
    this.ringGeo.dispose();
    for (const m of this.mats) m.dispose();
    try {
      this.ctx.game.holdTimeScale('neon.shatter', null);
    } catch {
      /* gone */
    }
  }
}

