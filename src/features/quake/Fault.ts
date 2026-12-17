import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import { sharedMaterial } from '../../core/materials';
import { CELL, RAMP } from '../../fx/textures';
import { clamp, fxKit, groundAt, rr } from '../meteors/util';
import { boom } from '../chaos/effects';
import { QC } from './config';
import type { QuakeSound } from './sound';

/**
 * F13 · the fault crack (M ≥ 7): a jagged line through the epicentre, 0.6–2.5 km long, tearing open both ways at
 * 300 m/s. One ribbon mesh per fault (dark core, broken-asphalt lips) revealed by draw range as the front runs; along
 * the front: dust, D01 crush (buildings on the line split), potholes on roads (D04 marks), gas mains (D08, else F01
 * blasts), water-main geysers, a W06 trench step on open terrain. Polyline ABSOLUTE; the mesh is scene-top-level
 * (core shifts it with the floating origin).
 */

const _p = new THREE.Vector3();
const _q = new THREE.Vector3();
const UP_V = new THREE.Vector3(0, 6, 0);

/** Indices per segment: 3 quads (lip, core, lip) × 2 triangles. */
const IPS = 18;

export function crackMaterial(): THREE.MeshStandardMaterial {
  return sharedMaterial('quake.crack', () => {
    const m = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 1, metalness: 0, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -6 });
    m.name = 'quake.crack';
    return m;
  });
}

interface Geyser {
  ax: number;
  az: number;
  y: number;
  t: number;
  life: number;
  acc: number;
}

export class Fault {
  readonly n: number;
  readonly ci: number;
  readonly step: number;
  /** ABSOLUTE points. */
  readonly px: Float64Array;
  readonly pz: Float64Array;
  readonly mesh: THREE.Mesh;
  /** Front distance from the epicentre (m). */
  front = 0;
  done = false;
  private reached = 0;
  private trenches = 0;
  private lastTear = -1;

  constructor(private ctx: GameContext, ax: number, az: number, readonly length: number, readonly mag: number) {
    const lvl = ctx.quality.isMobile || ctx.quality.level === 'low' ? 'low' : ctx.quality.level === 'medium' ? 'medium' : 'high';
    this.step = QC.fault.step[lvl];
    const half = Math.max(2, Math.round(length / 2 / this.step));
    this.n = half * 2 + 1;
    this.ci = half;
    this.px = new Float64Array(this.n);
    this.pz = new Float64Array(this.n);
    const a0 = Math.random() * Math.PI;
    for (const side of [1, -1]) {
      let a = side > 0 ? a0 : a0 + Math.PI;
      let x = ax, z = az;
      let drift = 0;
      for (let k = 1; k <= half; k++) {
        drift = clamp(drift + rr(-0.09, 0.09), -0.35, 0.35);
        a += drift * 0.12 + rr(-0.1, 0.1);
        x += Math.sin(a) * this.step;
        z += Math.cos(a) * this.step;
        const i = this.ci + side * k;
        this.px[i] = x;
        this.pz[i] = z;
      }
    }
    this.px[this.ci] = ax;
    this.pz[this.ci] = az;
    this.mesh = this.build();
  }

  private build(): THREE.Mesh {
    const ctx = this.ctx;
    const n = this.n;
    const o = ctx.origin.offset;
    const pos = new Float32Array(n * 4 * 3);
    const col = new Float32Array(n * 4 * 3);
    const nrm = new Float32Array(n * 4 * 3);
    const uv = new Float32Array(n * 4 * 2);
    const [w0, w1] = QC.fault.width;
    const wBase = w0 + (w1 - w0) * clamp((this.mag - 7) / 2, 0, 1);
    let ph = Math.random() * 10;
    for (let i = 0; i < n; i++) {
      const i0 = Math.max(0, i - 1), i1 = Math.min(n - 1, i + 1);
      let dx = this.px[i1] - this.px[i0], dz = this.pz[i1] - this.pz[i0];
      const l = Math.sqrt(dx * dx + dz * dz) || 1;
      dx /= l;
      dz /= l;
      // perpendicular (right)
      const rx = -dz, rz = dx;
      // the crack narrows to a hairline at both tips, swells near the epicentre
      const u = Math.abs(i - this.ci) / Math.max(1, this.ci);
      ph += rr(0.2, 0.9);
      const w = wBase * (1.15 - 0.85 * u * u) * (0.65 + 0.55 * Math.abs(Math.sin(ph)));
      const core = w * rr(0.32, 0.5);
      const shift = rr(-0.25, 0.25) * w;
      const lx = this.px[i] - o.x, lz = this.pz[i] - o.z;
      const offs = [-w * rr(0.5, 0.75) + shift, -core * 0.5 + shift, core * 0.5 + shift, w * rr(0.5, 0.75) + shift];
      for (let k = 0; k < 4; k++) {
        const x = lx + rx * offs[k], z = lz + rz * offs[k];
        const v = (i * 4 + k) * 3;
        pos[v] = x;
        pos[v + 1] = groundAt(ctx, x, z) + 0.09;
        pos[v + 2] = z;
        nrm[v + 1] = 1;
        const lip = k === 0 || k === 3;
        const c = lip ? rr(0.1, 0.16) : rr(0.006, 0.014);
        col[v] = c * 1.05;
        col[v + 1] = c * 0.95;
        col[v + 2] = c * 0.85;
        uv[(i * 4 + k) * 2] = k / 3;
        uv[(i * 4 + k) * 2 + 1] = i / n;
      }
    }
    // segments ordered by distance from the epicentre (left / right alternate): the draw range reveals the front
    const segs = n - 1;
    const idx = new Uint32Array(segs * IPS);
    let w = 0;
    const put = (s: number): void => {
      const a = s * 4, b = (s + 1) * 4;
      for (let k = 0; k < 3; k++) {
        idx[w++] = a + k;
        idx[w++] = b + k;
        idx[w++] = a + k + 1;
        idx[w++] = a + k + 1;
        idx[w++] = b + k;
        idx[w++] = b + k + 1;
      }
    };
    for (let r = 1; r <= this.ci; r++) {
      put(this.ci - r);
      put(this.ci + r - 1);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    g.setIndex(new THREE.BufferAttribute(idx, 1));
    g.computeBoundingSphere();
    g.setDrawRange(0, 0);
    const m = new THREE.Mesh(g, crackMaterial());
    m.receiveShadow = true;
    m.frustumCulled = true;
    m.name = 'quake.fault';
    m.userData.owner = 'quake';
    return m;
  }

  /** Advance the front; effects for every point it passed. */
  update(dt: number, sound: QuakeSound, geysers: Geyser[]): void {
    if (this.done) return;
    this.front += QC.fault.speed * dt;
    const r = Math.min(this.ci, Math.floor(this.front / this.step));
    for (let k = this.reached + 1; k <= r; k++) {
      this.at(this.ci + k, k, sound, geysers, 1);
      this.at(this.ci - k, k, sound, geysers, -1);
    }
    this.reached = r;
    this.mesh.geometry.setDrawRange(0, r * 2 * IPS);
    if (r >= this.ci) this.done = true;
  }

  /** The front reaches point i (k steps from the epicentre). */
  private at(i: number, k: number, sound: QuakeSound, geysers: Geyser[], side: number): void {
    const ctx = this.ctx;
    const F = QC.fault;
    const o = ctx.origin.offset;
    const lx = this.px[i] - o.x, lz = this.pz[i] - o.z;
    const d = k * this.step;
    const st = this.step;
    const every = (m: number): boolean => Math.floor(d / m) !== Math.floor((d - st) / m);
    const cam = ctx.engine.camera.position;
    const dc = Math.sqrt((cam.x - lx) * (cam.x - lx) + (cam.z - lz) * (cam.z - lz));
    const near = dc < 2200;
    _p.set(lx, groundAt(ctx, lx, lz), lz);
    if (near && every(F.dustStep)) {
      _q.copy(_p);
      _q.y += 0.4;
      ctx.fx.dust(_q, 2.2 + Math.random() * 1.5, 0x8f8270);
      this.spurt(_p, 1 + this.mag * 0.1);
    }
    if (every(F.crushStep)) {
      ctx.damage?.apply({ position: _p.clone(), radius: 12, impulse: 6, damage: 1400, kind: 'crush', source: 'quake.fault', push: false, noDedupe: true });
    }
    let surf: string = 'grass';
    try {
      surf = ctx.world.surfaceAt(lx, lz);
    } catch {
      /* off the map */
    }
    const paved = surf === 'asphalt' || surf === 'concrete';
    if (paved && near && every(F.potholeStep)) ctx.craters?.mark(_p, rr(1.6, 3.2), 'crater', 900);
    if (every(F.gasStep) && Math.random() < F.gasChance && near) {
      const gm = ctx.features.gasmains;
      if (gm) {
        if (gm.ignite(_p, 60) < 0 && paved) boom(ctx, _p, 'medium', 'quake.gas');
      } else if (paved) boom(ctx, _p, 'medium', 'quake.gas', { velocity: UP_V });
    }
    if (paved && near && every(F.geyserStep) && geysers.length < F.geyserMax && !(ctx.quality.level === 'low' || ctx.quality.isMobile && geysers.length >= 3)) {
      geysers.push({ ax: this.px[i], az: this.pz[i], y: _p.y, t: 0, life: F.geyserS * rr(0.8, 1.2), acc: 0 });
      // the manhole cover goes first
      ctx.damage?.debris.spawn({
        position: _q.set(lx, _p.y + 0.6, lz).clone(),
        half: new THREE.Vector3(0.38, 0.05, 0.38),
        shape: 'cylinder',
        look: 'metal',
        color: 0x3a3a3e,
        velocity: new THREE.Vector3(rr(-2, 2), rr(14, 20), rr(-2, 2)),
        angular: new THREE.Vector3(rr(-9, 9), rr(-3, 3), rr(-9, 9)),
        mass: 60,
        life: 25,
        collide: 'full',
        settle: 'fade',
      });
    }
    // the step: a trench cut into open terrain (W06), every trenchStep m
    const T = ctx.terrain;
    if (T?.addModifier && this.trenches < F.trenchMax && every(F.trenchStep) && !flatZone(this.px[i], this.pz[i])) {
      const j = Math.max(0, Math.min(this.n - 1, i - side * Math.round(F.trenchStep / this.step)));
      const dx = this.px[i] - this.px[j], dz = this.pz[i] - this.pz[j];
      const len = Math.sqrt(dx * dx + dz * dz);
      if (len > 1) {
        this.trenches++;
        T.addModifier({ kind: 'trench', ax: this.px[j], az: this.pz[j], dirX: dx / len, dirZ: dz / len, len, r: 2.2, depth: F.depth, rim: 0.5, source: 'quake fault' });
      }
    }
    if (near && this.front - this.lastTear > 120) {
      this.lastTear = this.front;
      sound.tear(_p, clamp(0.5 + (this.mag - 7) * 0.4, 0.3, 1.4));
    }
  }

  /** Grit and chips kicked out of the opening crack (fx pools). */
  private spurt(p: THREE.Vector3, k: number): void {
    const kit = fxKit(this.ctx);
    if (!kit) return;
    const n = Math.max(2, Math.round(6 * kit.q));
    for (let i = 0; i < n; i++) {
      const s = kit.s.reset();
      s.x = p.x + rr(-1, 1);
      s.y = p.y + 0.2;
      s.z = p.z + rr(-1, 1);
      s.vx = rr(-2.5, 2.5);
      s.vy = rr(4, 9) * k;
      s.vz = rr(-2.5, 2.5);
      s.air(0.15, kit.wind, kit.gravity);
      s.floor = p.y;
      s.life = rr(0.8, 1.4);
      s.size0 = rr(0.15, 0.3);
      s.size1 = s.size0;
      s.rot = rr(0, 6.28);
      s.spin = rr(-8, 8);
      s.cell = CELL.CHIP;
      s.ramp = RAMP.SOLID;
      s.tint(0.32, 0.29, 0.26, 1);
      kit.main.emit(s, kit.time);
    }
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
  }
}

/** Water-main geysers: 20 m spray columns (fx main pool, 0 draw calls). */
export function updateGeysers(ctx: GameContext, list: Geyser[], dt: number): void {
  const kit = fxKit(ctx);
  const o = ctx.origin.offset;
  const H = QC.fault.geyserH;
  for (let g = list.length - 1; g >= 0; g--) {
    const G = list[g];
    G.t += dt;
    if (G.t > G.life) {
      list.splice(g, 1);
      continue;
    }
    if (!kit) continue;
    const env = G.t < 0.6 ? G.t / 0.6 : Math.max(0.15, 1 - Math.pow((G.t - 0.6) / (G.life - 0.6), 2));
    const v0 = Math.sqrt(2 * 9.81 * H * env) + 1;
    G.acc += 60 * kit.q * dt;
    const n = Math.min(8, Math.floor(G.acc));
    G.acc -= n;
    const x = G.ax - o.x, z = G.az - o.z;
    for (let i = 0; i < n; i++) {
      const s = kit.s.reset();
      s.x = x + rr(-0.3, 0.3);
      s.y = G.y + 0.4;
      s.z = z + rr(-0.3, 0.3);
      s.delay = -Math.random() * dt;
      s.vx = rr(-1.4, 1.4);
      s.vy = v0 * rr(0.85, 1.05);
      s.vz = rr(-1.4, 1.4);
      s.air(0.25, kit.wind, kit.gravity);
      s.floor = G.y;
      s.life = rr(1.6, 2.4);
      s.size0 = rr(0.3, 0.6);
      s.size1 = rr(1.6, 2.8);
      s.rot = rr(0, 6.28);
      s.cell = Math.random() < 0.5 ? CELL.DROP : CELL.WISP;
      s.ramp = RAMP.WATER;
      kit.main.emit(s, kit.time);
    }
  }
}

export type { Geyser };

/** City / airport flat zones (no terrain modifiers there). ABSOLUTE. */
export function flatZone(ax: number, az: number): boolean {
  return inBounds(ax, az, 'cityBounds') || inBounds(ax, az, 'airportBounds');
}

function inBounds(ax: number, az: number, k: 'cityBounds' | 'airportBounds'): boolean {
  const b = CONFIG.world[k];
  return ax >= b.minX && ax <= b.maxX && az >= b.minZ && az <= b.maxZ;
}
