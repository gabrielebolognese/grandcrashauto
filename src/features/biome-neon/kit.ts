import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { G, groups, RAPIER as R } from '../../core/Physics';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import type { DestructibleHandle } from '../damage/types';
import { NEON_DISTRICT_COLORS, NEON } from '../../terrain/neon/kit';
import { NEON_CFG } from './config';
import {
  KIND_ARCH, KIND_GATE, KIND_GRAND, KIND_PYRAMID, KIND_RING, KIND_WELL, neonGrandsInRect, neonItemsInRect,
  type NeonGrand, type NeonItem,
} from './gen';
import { createBodyMaterial, createPyramidGeometry, createRingMaterial, createTubeGeometry, createTubeMaterial, KIT_UNIFORMS } from './materials';
import { StickPool, type StickSpawn } from './sticks';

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
  private readonly live = new Map<string, Live>();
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
  }

  init(): void {
    const scene = this.ctx.engine.scene;
    scene.add(this.bodies, this.tubes, this.halos, this.rings, this.ringHalos, this.sticks.mesh);
    const ev = this.ctx.events;
    this.offs.push(
      ev.on('blast', (e) => this.onBlast(e.position, e.radius)),
      ev.on('explosion', (e) => this.onBlast(e.position, e.radius)),
      ev.on('planeImpact', (e) => {
        // a crash, not a touch: landing on a pyramid's face is allowed
        if ((e.normalSpeed ?? 0) >= 14) this.onBlast(e.position, Math.max(30, Math.min(120, (e.normalSpeed ?? 40) * 0.6)));
      }),
      ev.on('damage.restored', () => {
        if (this.broken.size) {
          this.broken.clear();
          this.sig = -1;
          this.scanT = 0;
        }
      }),
      ev.on('qualityChanged', () => {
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
    this.sticks.update(dt);
    this.scanT -= this.ctx.engine.realDt ?? dt;
    if (this.scanT <= 0 || this.pending) {
      this.scanT = 0.5;
      if (active || this.nTubes + this.nBodies + this.nRings > 0) this.scan(active);
    }
    if (this.nRings) this.ringPass(dt);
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
      // at most 60 fresh cells per scan (≈ 3 ms): a teleport fills in over a few frames
      this.pending = !neonItemsInRect(fx - V, fz - V, fx + V, fz + V, this.dense, 60);
      neonGrandsInRect(fx - V, fz - V, fx + V, fz + V, this.grandTmp);
    }
    // visible set signature
    let sig = this.broken.size * 7919 + this.qIndex() * 31;
    for (const it of this.dense) if (Math.hypot(it.ax - fx, it.az - fz) < V + it.size) sig = (sig * 31 + it.seed) | 0;
    for (const g of this.grandTmp) sig = (sig * 31 + g.grand.seed) | 0;
    if (sig !== this.sig) {
      this.sig = sig;
      this.rebuild(fx, fz, V);
    }
    this.syncColliders(fx, fz);
  }

  private rebuild(fx: number, fz: number, V: number): void {
    const o = this.ctx.origin.offset;
    for (const m of [this.tubes, this.halos, this.bodies, this.rings, this.ringHalos]) m.position.set(0, 0, 0);
    this.items.length = 0;
    this.grands.length = 0;
    this.ringItems.length = 0;
    this.ringFlash.length = 0;
    this.nTubes = 0;
    this.nBodies = 0;
    this.nRings = 0;
    for (const it of this.dense) {
      if (this.broken.has(it.key)) continue;
      if (Math.hypot(it.ax - fx, it.az - fz) > V + it.size) continue;
      this.items.push(it);
      const x = it.ax - o.x;
      const z = it.az - o.z;
      if (it.kind === KIND_PYRAMID) this.addPyramid(it, x, z);
      else if (it.kind === KIND_ARCH) this.addArch(x, it.ay, z, it.yaw, it.size, it.size2, NEON_DISTRICT_COLORS[it.district], NEON.whiteHot, Math.max(1.6, it.size * 0.008));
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
        this.addArch(gx, g.gate.ay, gz, 0, g.gate.size, g.gate.size2, NEON.pink, 0xff8a1a, 5);
        this.addArch(gx, g.gate.ay, gz, 0, g.gate.size * 0.86, g.gate.size2 * 0.88, 0xffb03a, 0xffe84a, 3.5);
      }
      if (g.well && !this.broken.has(g.well.key)) {
        this.items.push(g.well);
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
    this.tubes.instanceMatrix.needsUpdate = true;
    if (this.tubes.instanceColor) this.tubes.instanceColor.needsUpdate = true;
    this.bodies.instanceMatrix.needsUpdate = true;
    if (this.bodies.instanceColor) this.bodies.instanceColor.needsUpdate = true;
    this.rings.instanceMatrix.needsUpdate = true;
    if (this.rings.instanceColor) this.rings.instanceColor.needsUpdate = true;
    this.spin.needsUpdate = true;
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

  private onRingPass(i: number): void {
    this.ringFlash[i] = 0.8;
    this.ringPasses++;
    const it = this.ringItems[i];
    this.ctx.events.emit('neon.ring', { key: it.key, count: this.ringPasses });
    this.ctx.events.emit('toast', { text: `💫 RING ×${this.ringPasses}` });
    try {
      this.ctx.audio.ui('confirm');
    } catch {
      /* audio locked */
    }
  }

  // ─────────────────────────────── solid pyramids ───────────────────────────────

  private syncColliders(fx: number, fz: number): void {
    // drop far / broken ones
    for (const [key, l] of this.live) {
      if (this.broken.has(key) || Math.hypot(l.item.ax - fx, l.item.az - fz) > COLLIDER_DIST + 600) this.dropLive(key, l);
    }
    for (const it of this.items) {
      if (it.kind !== KIND_PYRAMID && it.kind !== KIND_GRAND) continue;
      if (this.live.has(it.key) || this.broken.has(it.key)) continue;
      if (Math.hypot(it.ax - fx, it.az - fz) > COLLIDER_DIST + it.size2) continue;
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
            const p = hit?.point;
            this.shatter(it, p ? _a.copy(p) : null);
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
    const edgesLen = 4 * 2 * hw + 4 * Math.hypot(h, hw * Math.SQRT2);
    const bandsLen = 4 * 2 * hw * 0.5 * 9;
    const total = edgesLen + bandsLen * 0.35;
    const piece = Math.max(4, total / budget);
    const gk = 9.8 * THREE.MathUtils.clamp(h / 160, 1, 3.2);
    const speed = THREE.MathUtils.clamp(h * 0.12, 14, 70);
    const life = NEON_CFG.stickLife;
    const r = Math.max(1.1, h * 0.0055);
    let n = 0;
    const emit = (ax: number, ay: number, az: number, bx: number, by: number, bz: number, hex: number, kWhite: number) => {
      const L = Math.hypot(bx - ax, by - ay, bz - az);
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
        const ol = Math.hypot(ox, oz) || 1;
        ox /= ol;
        oz /= ol;
        let ix = sx - hx;
        let iy = sy - hy;
        let iz = sz - hz;
        const il = Math.hypot(ix, iy, iz) || 1;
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
    const d = Math.hypot(cam.x - x, cam.z - z);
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
    };
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs = [];
    for (const [k, l] of Array.from(this.live)) this.dropLive(k, l);
    for (const m of [this.tubes, this.halos, this.bodies, this.rings, this.ringHalos]) m.removeFromParent();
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

