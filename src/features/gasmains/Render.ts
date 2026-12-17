import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { InstancedPool } from '../../core/InstancedPool';
import { setUpdateRange } from '../../core/nogc';
import { sharedStandard } from '../../core/materials';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { GAS } from './config';
import {
  COARSE_CELL, K_JUNC, K_MAN, K_METER, K_PIPE, K_STATION, K_VALVE, NET_PIPE, S_BURNT, S_DAMAGED, S_HIDDEN, type GasNet,
} from './Network';

/**
 * D08 drawing: instanced covers, valve boxes, meters, pipe spans, H-frames and storage spheres (6 pools = 6 draw
 * calls + LOD bands), streamed around the focus (only nodes near you hold an instance; the network itself can be
 * thousands of km). X-ray: ONE LineSegments, depthTest off, built only while shown.
 */

const OWNER = 'gasmains';

function colorize(g: THREE.BufferGeometry, hex: number, fn?: (x: number, y: number, z: number) => number | null): THREE.BufferGeometry {
  const pos = g.getAttribute('position');
  const c = new THREE.Color();
  const arr = new Float32Array(pos.count * 3);
  for (let i = 0; i < pos.count; i++) {
    const h = fn?.(pos.getX(i), pos.getY(i), pos.getZ(i)) ?? hex;
    c.setHex(h);
    arr[i * 3] = c.r;
    arr[i * 3 + 1] = c.g;
    arr[i * 3 + 2] = c.b;
  }
  g.setAttribute('color', new THREE.BufferAttribute(arr, 3));
  return g;
}

const clean = (g: THREE.BufferGeometry) => {
  const n = g.index ? g.toNonIndexed() : g;
  for (const k of Object.keys(n.attributes)) if (k !== 'position' && k !== 'normal' && k !== 'color') n.deleteAttribute(k);
  return n;
};

function merge(parts: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const g = mergeGeometries(parts.map(clean), false)!;
  for (const p of parts) p.dispose();
  g.computeBoundingSphere();
  return g;
}

export function coverGeometry(): THREE.BufferGeometry {
  const disc = new THREE.CylinderGeometry(0.42, 0.42, 0.05, 16, 1).translate(0, 0.025, 0);
  const inner = new THREE.CylinderGeometry(0.31, 0.31, 0.012, 16, 1).translate(0, 0.055, 0);
  const bar1 = new THREE.BoxGeometry(0.5, 0.014, 0.05).translate(0, 0.058, -0.1);
  const bar2 = new THREE.BoxGeometry(0.5, 0.014, 0.05).translate(0, 0.058, 0.1);
  return merge([colorize(disc, 0x3a3c42), colorize(inner, 0x5a5c62), colorize(bar1, 0x6c6e74), colorize(bar2, 0x6c6e74)]);
}

function valveGeometry(): THREE.BufferGeometry {
  const box = new THREE.BoxGeometry(0.6, 0.06, 0.6).translate(0, 0.03, 0);
  const lid = new THREE.BoxGeometry(0.34, 0.02, 0.34).translate(0, 0.07, 0);
  const tag = new THREE.BoxGeometry(0.08, 0.025, 0.2).translate(0.2, 0.072, 0);
  return merge([colorize(box, 0xe0b631), colorize(lid, 0x6b5a22), colorize(tag, 0xd84a2a)]);
}

function meterGeometry(): THREE.BufferGeometry {
  const body = new THREE.BoxGeometry(0.36, 0.46, 0.22).translate(0, 0, 0.11);
  const dial = new THREE.CylinderGeometry(0.07, 0.07, 0.02, 10).rotateX(Math.PI / 2).translate(0, 0.08, 0.23);
  const pipe = new THREE.CylinderGeometry(0.035, 0.035, 1.0, 6).translate(-0.1, -0.68, 0.1);
  const elbow = new THREE.BoxGeometry(0.08, 0.08, 0.12).translate(-0.1, -1.15, 0.12);
  return merge([colorize(body, 0xd8c25a), colorize(dial, 0xf4f0e0), colorize(pipe, 0x8a8f96), colorize(elbow, 0x8a8f96)]);
}

function pipeGeometry(seg: number): THREE.BufferGeometry {
  const c = new THREE.CylinderGeometry(1, 1, 1, seg, 1, true).rotateX(Math.PI / 2);
  return merge([colorize(c, 0xc4c8cc, (_x, y) => (y > 0.6 ? 0xdfe2e5 : y < -0.6 ? 0x9a9ea4 : null))]);
}

function frameGeometry(): THREE.BufferGeometry {
  const postL = new THREE.BoxGeometry(0.22, 1, 0.22).translate(-0.85, 0.5, 0);
  const postR = new THREE.BoxGeometry(0.22, 1, 0.22).translate(0.85, 0.5, 0);
  const beam = new THREE.BoxGeometry(2.1, 0.08, 0.26).translate(0, 0.98, 0);
  const footL = new THREE.BoxGeometry(0.5, 0.06, 0.5).translate(-0.85, 0.03, 0);
  const footR = new THREE.BoxGeometry(0.5, 0.06, 0.5).translate(0.85, 0.03, 0);
  return merge([colorize(postL, 0x58606a), colorize(postR, 0x58606a), colorize(beam, 0x6a727c), colorize(footL, 0x9a968c), colorize(footR, 0x9a968c)]);
}

function sphereGeometry(): THREE.BufferGeometry {
  const sph = new THREE.SphereGeometry(1, 28, 18).translate(0, 1.4, 0);
  const parts: THREE.BufferGeometry[] = [colorize(sph, 0xf1ede4, (_x, y) => (Math.abs(y - 1.4) < 0.07 ? 0x6fb2d8 : y > 2.25 ? 0xfaf7f0 : null))];
  for (let k = 0; k < 8; k++) {
    const a = (k / 8) * Math.PI * 2;
    parts.push(colorize(new THREE.CylinderGeometry(0.045, 0.06, 1.45, 6).translate(Math.cos(a) * 0.8, 0.72, Math.sin(a) * 0.8), 0x8f969e));
  }
  parts.push(colorize(new THREE.TorusGeometry(0.8, 0.025, 4, 24).rotateX(Math.PI / 2).translate(0, 0.55, 0), 0x8f969e));
  // a stair tower up one side (the touch that sells the scale)
  parts.push(colorize(new THREE.BoxGeometry(0.16, 2.5, 0.16).translate(1.18, 1.25, 0), 0xd0533a));
  return merge(parts);
}

const _m = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _d = new THREE.Vector3();
const ZAX = new THREE.Vector3(0, 0, 1);
const WHITE = new THREE.Color(1, 1, 1);
const OPEN = new THREE.Color(0.03, 0.025, 0.025);
const CHAR = new THREE.Color(0.18, 0.15, 0.13);

export interface DrawHooks {
  show(i: number): void;
  hide(i: number): void;
}

export class GasDraw {
  readonly covers: InstancedPool;
  readonly valves: InstancedPool;
  readonly meters: InstancedPool;
  readonly pipes: InstancedPool;
  readonly frames: InstancedPool;
  readonly spheres: InstancedPool;
  /** Flying covers (Covers.ts writes them). */
  readonly flyers: InstancedPool;
  private geos: THREE.BufferGeometry[] = [];
  private slotA = new Int32Array(0);
  private slotB = new Int32Array(0);
  private vis: number[] = [];
  private visMark = new Uint8Array(0);
  private lastX = NaN;
  private lastZ = NaN;
  private lastVersion = -1;
  private timer = 0;

  constructor(private ctx: GameContext, private net: GasNet, private hooks: DrawHooks) {
    const mat = sharedStandard({ vertexColors: true, roughness: 0.55, metalness: 0.35 });
    const cover = coverGeometry(), valve = valveGeometry(), meter = meterGeometry();
    const pipe = pipeGeometry(14), pipeLo = pipeGeometry(6), frame = frameGeometry(), sphere = sphereGeometry();
    this.geos.push(cover, valve, meter, pipe, pipeLo, frame, sphere);
    const scene = ctx.engine.scene;
    const mk = (name: string, geometry: THREE.BufferGeometry, capacity: number, maxDistance: number, extra?: Partial<ConstructorParameters<typeof InstancedPool>[0]>) => {
      const p = new InstancedPool({ owner: OWNER, name: `gas:${name}`, geometry, material: mat, capacity, maxDistance, colors: true, receiveShadow: true, ctx, ...extra });
      scene.add(p.object);
      return p;
    };
    this.covers = mk('covers', cover, 2048, 260);
    this.valves = mk('valves', valve, 512, 300);
    this.meters = mk('meters', meter, 1024, 180);
    this.pipes = mk('pipes', pipe, 900, GAS.pipeDrawRadius, { lods: [{ geometry: pipeLo, distance: 260 }], castShadow: true });
    this.frames = mk('frames', frame, 900, 1000, { castShadow: true });
    this.spheres = mk('spheres', sphere, 64, 6000, { castShadow: true });
    const flyer = new InstancedPool({ owner: OWNER, name: 'gas:flyers', geometry: cover, material: mat, capacity: 96, colors: false, castShadow: true, ctx });
    scene.add(flyer.object);
    this.flyers = flyer;
  }

  private ensure(): void {
    const cap = this.net.cap;
    if (this.slotA.length >= cap) return;
    const a = new Int32Array(cap).fill(-1);
    a.set(this.slotA);
    const b = new Int32Array(cap).fill(-1);
    b.set(this.slotB);
    const v = new Uint8Array(cap);
    v.set(this.visMark);
    this.slotA = a;
    this.slotB = b;
    this.visMark = v;
  }

  private radiusOf(k: number): number {
    switch (k) {
      case K_MAN:
      case K_VALVE:
        return 300;
      case K_METER:
        return 200;
      case K_PIPE:
        return GAS.pipeDrawRadius;
      case K_STATION:
        return 6000;
      default:
        return 0;
    }
  }

  /** Streaming: ABSOLUTE focus. Cheap when nothing moved. */
  update(dt: number, fx: number, fz: number): void {
    this.ensure();
    this.timer -= dt;
    const moved = !(Math.abs(fx - this.lastX) < 40 && Math.abs(fz - this.lastZ) < 40);
    if (!moved && this.net.version === this.lastVersion) return;
    if (this.timer > 0 && !(moved && Math.abs(fx - this.lastX) + Math.abs(fz - this.lastZ) > 600)) return;
    this.timer = 0.25;
    this.lastX = fx;
    this.lastZ = fz;
    this.lastVersion = this.net.version;
    const net = this.net;
    // drop what left its radius (+10 % hysteresis)
    for (let k = this.vis.length - 1; k >= 0; k--) {
      const i = this.vis[k];
      const r = this.radiusOf(net.kind[i]) * 1.1;
      const dx = net.ax[i] - fx, dz = net.az[i] - fz;
      if (dx * dx + dz * dz <= r * r) continue;
      this.unshow(i);
      this.vis[k] = this.vis[this.vis.length - 1];
      this.vis.pop();
    }
    // add what came in (coarse cells within the pipeline radius; stations from their own list)
    const R = Math.max(300, GAS.pipeDrawRadius);
    const C = COARSE_CELL;
    const x0 = Math.floor((fx - R) / C), x1 = Math.floor((fx + R) / C);
    const z0 = Math.floor((fz - R) / C), z1 = Math.floor((fz + R) / C);
    for (let ix = x0; ix <= x1; ix++) {
      for (let iz = z0; iz <= z1; iz++) {
        const cell = net.coarse.get(net.coarseKey(ix, iz));
        if (!cell) continue;
        for (let k = 0; k < cell.length; k++) this.consider(cell[k], fx, fz);
      }
    }
    for (const i of net.stations) this.consider(i, fx, fz);
  }

  private consider(i: number, fx: number, fz: number): void {
    if (this.visMark[i]) return;
    const net = this.net;
    const k = net.kind[i];
    if (k === K_JUNC || net.state[i] & S_HIDDEN) return;
    const r = this.radiusOf(k);
    const dx = net.ax[i] - fx, dz = net.az[i] - fz;
    if (dx * dx + dz * dz > r * r) return;
    this.visMark[i] = 1;
    this.vis.push(i);
    this.show(i);
  }

  private compose(i: number): THREE.Matrix4 {
    const net = this.net;
    const k = net.kind[i];
    const o = this.ctx.origin.offset;
    const lx = net.ax[i] - o.x, lz = net.az[i] - o.z;
    _q.setFromAxisAngle(_d.set(0, 1, 0), net.yaw[i]);
    if (k === K_PIPE) {
      const gy = net.aux[i];
      _p.set(lx, gy, lz);
      _s.set(1, Math.max(0.4, net.y[i] - GAS.pipeDiameter / 2 - gy), 1);
    } else if (k === K_STATION) {
      const R = net.aux[i];
      _p.set(lx, net.y[i] - R * 1.4, lz);
      _s.set(R, R, R);
    } else {
      _p.set(lx, net.y[i] + (k === K_METER ? 0 : 0.005), lz);
      _s.set(1, 1, 1);
    }
    return _m.compose(_p, _q, _s);
  }

  private show(i: number): void {
    const k = this.net.kind[i];
    const pool = this.poolOf(k);
    if (pool && !(k === K_STATION && this.net.state[i] & S_BURNT)) this.slotA[i] = pool.add(this.compose(i), this.colorOf(i));
    if (k === K_PIPE) this.showSpan(i);
    this.hooks.show(i);
  }

  private showSpan(i: number): void {
    const net = this.net;
    const j = net.next[i];
    if (j < 0 || net.state[i] & S_BURNT || net.state[j] & (S_BURNT | S_HIDDEN)) return;
    const o = this.ctx.origin.offset;
    const ax = net.ax[i] - o.x, az = net.az[i] - o.z;
    const bx = net.ax[j] - o.x, bz = net.az[j] - o.z;
    _d.set(bx - ax, net.y[j] - net.y[i], bz - az);
    const len = _d.length();
    if (len < 0.1) return;
    _d.multiplyScalar(1 / len);
    _q.setFromUnitVectors(ZAX, _d);
    _p.set((ax + bx) / 2, (net.y[i] + net.y[j]) / 2, (az + bz) / 2);
    const R = GAS.pipeDiameter / 2;
    _s.set(R, R, len + 0.25);
    _m.compose(_p, _q, _s);
    this.slotB[i] = this.pipes.add(_m, WHITE);
  }

  private unshow(i: number): void {
    const a = this.slotA[i];
    if (a >= 0) this.poolOf(this.net.kind[i])?.remove(a);
    const b = this.slotB[i];
    if (b >= 0) this.pipes.remove(b);
    this.slotA[i] = -1;
    this.slotB[i] = -1;
    this.visMark[i] = 0;
    this.hooks.hide(i);
  }

  /** Z08-e: node i is being freed: its instances / D01 handle go now (it may be reused by the next add). */
  forget(i: number): void {
    if (i >= this.visMark.length || !this.visMark[i]) return;
    this.unshow(i);
    const q = this.vis.indexOf(i);
    if (q >= 0) {
      this.vis[q] = this.vis[this.vis.length - 1];
      this.vis.pop();
    }
  }

  isShown(i: number): boolean {
    return i < this.visMark.length && this.visMark[i] === 1;
  }

  private poolOf(k: number): InstancedPool | null {
    switch (k) {
      case K_MAN:
        return this.covers;
      case K_VALVE:
        return this.valves;
      case K_METER:
        return this.meters;
      case K_PIPE:
        return this.frames;
      case K_STATION:
        return this.spheres;
      default:
        return null;
    }
  }

  private colorOf(i: number): THREE.Color {
    const st = this.net.state[i];
    const k = this.net.kind[i];
    if (k === K_MAN) return st & S_BURNT ? OPEN : WHITE;
    if (k === K_VALVE) return st & (S_BURNT | S_DAMAGED) ? CHAR : WHITE;
    if (k === K_METER || k === K_PIPE) return st & S_BURNT ? CHAR : WHITE;
    return WHITE;
  }

  /** A node's state changed (popped, repaired): recolour / drop its span / sphere. */
  refresh(i: number): void {
    if (!this.isShown(i)) return;
    const net = this.net;
    const k = net.kind[i];
    const a = this.slotA[i];
    if (k === K_STATION) {
      if (net.state[i] & S_BURNT) {
        if (a >= 0) this.spheres.remove(a);
        this.slotA[i] = -1;
      } else if (a < 0) this.slotA[i] = this.spheres.add(this.compose(i), WHITE);
      return;
    }
    if (a >= 0) this.poolOf(k)?.setColor(a, this.colorOf(i));
    if (k === K_PIPE) {
      const b = this.slotB[i];
      const broken = !!(net.state[i] & S_BURNT) || (net.next[i] >= 0 && !!(net.state[net.next[i]] & S_BURNT));
      if (broken && b >= 0) {
        this.pipes.remove(b);
        this.slotB[i] = -1;
      } else if (!broken && b < 0) this.showSpan(i);
    }
  }

  /** Restore: every instance rebuilt from scratch. */
  rebuildAll(): void {
    for (const i of this.vis) this.unshow(i);
    this.vis.length = 0;
    this.lastX = NaN;
    this.timer = 0;
  }

  /** Span i → next (LOCAL endpoints) for debris; false when there is none. */
  span(i: number, a: THREE.Vector3, b: THREE.Vector3): boolean {
    const net = this.net;
    const j = net.next[i];
    if (j < 0) return false;
    const o = this.ctx.origin.offset;
    a.set(net.ax[i] - o.x, net.y[i], net.az[i] - o.z);
    b.set(net.ax[j] - o.x, net.y[j], net.az[j] - o.z);
    return true;
  }

  dispose(): void {
    for (const p of [this.covers, this.valves, this.meters, this.pipes, this.frames, this.spheres, this.flyers]) {
      p.object.removeFromParent();
      p.dispose();
    }
    for (const g of this.geos) g.dispose();
    this.geos.length = 0;
  }
}

// ─────────────────────────────── x-ray ───────────────────────────────

const MAX_SEG = 40000;

/** The gas lines drawn through everything (dim cyan mains, amber pipelines, red where the front ran). */
export class GasXRay {
  readonly object: THREE.LineSegments;
  private pos = new Float32Array(MAX_SEG * 6);
  private col = new Float32Array(MAX_SEG * 6);
  private geo = new THREE.BufferGeometry();
  private mat: THREE.LineBasicMaterial;
  private stamp = new Uint32Array(0);
  private gen = 0;
  private ax = 0;
  private az = 0;
  private builtVersion = -1;
  private builtBurn = -1;
  private t = 0;
  on = false;
  /** Bump when a node burns / is repaired. */
  burnGen = 0;

  constructor(private ctx: GameContext, private net: GasNet) {
    this.geo.setAttribute('position', new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage));
    this.geo.setAttribute('color', new THREE.BufferAttribute(this.col, 3).setUsage(THREE.DynamicDrawUsage));
    this.geo.setDrawRange(0, 0);
    this.geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e7);
    this.mat = new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.8, depthTest: false, depthWrite: false, toneMapped: false });
    this.object = new THREE.LineSegments(this.geo, this.mat);
    this.object.name = 'gas:xray';
    this.object.renderOrder = 60;
    this.object.frustumCulled = false;
    this.object.userData.noOriginShift = true;
    this.object.userData.owner = OWNER;
    this.object.visible = false;
    ctx.engine.scene.add(this.object);
    warmMaterials(ctx, [{ material: this.mat, line: true, geometry: this.geo }]);
  }

  update(dt: number, fx: number, fz: number, time: number): void {
    const o = this.ctx.origin.offset;
    this.object.position.set(this.ax - o.x, 0, this.az - o.z);
    if (!this.on) return;
    this.mat.opacity = 0.62 + 0.22 * Math.sin(time * 3.1);
    this.t -= dt;
    const far = Math.abs(fx - this.ax) + Math.abs(fz - this.az) > 900;
    const dirty = this.net.version !== this.builtVersion || this.burnGen !== this.builtBurn;
    if (!far && (!dirty || this.t > 0)) return;
    this.t = 0.3;
    this.build(fx, fz);
    this.object.position.set(this.ax - o.x, 0, this.az - o.z);
  }

  set(on: boolean): void {
    this.on = on;
    this.object.visible = on;
    if (on) {
      this.builtVersion = -1;
      this.t = 0;
    }
  }

  private build(fx: number, fz: number): void {
    const net = this.net;
    if (this.stamp.length < net.cap) this.stamp = new Uint32Array(net.cap);
    const gen = ++this.gen;
    this.ax = Math.round(fx);
    this.az = Math.round(fz);
    this.builtVersion = net.version;
    this.builtBurn = this.burnGen;
    const R = 2600;
    const C = COARSE_CELL;
    const x0 = Math.floor((fx - R) / C), x1 = Math.floor((fx + R) / C);
    const z0 = Math.floor((fz - R) / C), z1 = Math.floor((fz + R) / C);
    for (let ix = x0; ix <= x1; ix++) {
      for (let iz = z0; iz <= z1; iz++) {
        const cell = net.coarse.get(net.coarseKey(ix, iz));
        if (cell) for (let k = 0; k < cell.length; k++) this.stamp[cell[k]] = gen;
      }
    }
    let n = 0;
    const P = this.pos, Cc = this.col;
    const put = (x: number, y: number, z: number, r: number, g: number, b: number) => {
      const q = n * 3;
      P[q] = x - this.ax;
      P[q + 1] = y;
      P[q + 2] = z - this.az;
      Cc[q] = r;
      Cc[q + 1] = g;
      Cc[q + 2] = b;
      n++;
    };
    for (let ix = x0; ix <= x1 && n < MAX_SEG * 2 - 8; ix++) {
      for (let iz = z0; iz <= z1 && n < MAX_SEG * 2 - 8; iz++) {
        const cell = net.coarse.get(net.coarseKey(ix, iz));
        if (!cell) continue;
        for (let k = 0; k < cell.length && n < MAX_SEG * 2 - 8; k++) {
          const i: number = cell[k];
          const ki = net.kind[i];
          const yi = net.y[i] + (net.net[i] === NET_PIPE ? 0 : 0.25);
          if (ki === K_VALVE) {
            const s = 1.4;
            const burnt = net.state[i] & (S_BURNT | S_DAMAGED);
            put(net.ax[i] - s, yi, net.az[i] - s, 1, 0.3, burnt ? 0.1 : 0.9);
            put(net.ax[i] + s, yi, net.az[i] + s, 1, 0.3, burnt ? 0.1 : 0.9);
            put(net.ax[i] - s, yi, net.az[i] + s, 1, 0.3, burnt ? 0.1 : 0.9);
            put(net.ax[i] + s, yi, net.az[i] - s, 1, 0.3, burnt ? 0.1 : 0.9);
          }
          const A: number[] = net.adj[i];
          for (let t = 0; t < A.length; t++) {
            const j = A[t];
            if (j < i && this.stamp[j] === gen) continue; // drawn from j
            const pipe = net.net[i] === NET_PIPE;
            const meter = ki === K_METER || net.kind[j] === K_METER;
            const burnt = net.state[i] & S_BURNT && net.state[j] & S_BURNT;
            const r = burnt ? 1 : pipe ? 1 : meter ? 0.15 : 0.27;
            const g = burnt ? 0.32 : pipe ? 0.78 : meter ? 0.45 : 0.88;
            const b = burnt ? 0.08 : pipe ? 0.25 : meter ? 0.55 : 1;
            const yj = net.y[j] + (net.net[j] === NET_PIPE ? 0 : 0.25);
            put(net.ax[i], yi, net.az[i], r, g, b);
            put(net.ax[j], yj, net.az[j], r, g, b);
          }
        }
      }
    }
    this.geo.setDrawRange(0, n);
    const pa = this.geo.getAttribute('position') as THREE.BufferAttribute;
    const ca = this.geo.getAttribute('color') as THREE.BufferAttribute;
    setUpdateRange(pa, Math.max(3, n * 3), 0);
    setUpdateRange(ca, Math.max(3, n * 3), 0);
    pa.needsUpdate = true;
    ca.needsUpdate = true;
  }

  dispose(): void {
    this.object.removeFromParent();
    this.geo.dispose();
    this.mat.dispose();
  }
}

