/**
 * FR-0020 (T4) · what the hits did to one standing dam. Every D01 hit that reaches the wall (rocket, bomb, plane, car,
 * beam, quake…) is projected onto the arch (metres along it × metres under the crest) and painted into the field
 * texture woundMaterial.ts draws. The same dose counts per block as in D01, so the four stages climb toward the
 * collapse: 1 scorched · 2 cracked · 3 chunks falling · 4 leaking. Site-relative: origin shifts need nothing.
 */
import * as THREE from 'three';
import { len2, len3 } from '../../core/math';
import { hash32 } from '../../core/rng';
import type { GameContext } from '../../game/contracts';
import type { DamageInput } from '../damage/types';
import { DAMAGE } from '../damage/config';
import { DAMS } from './config';
import { DAM_GEN, type DamSite } from './gen';
import { damMaterial, type WoundUniforms } from './woundMaterial';

export const STAGES = ['whole', 'scorched', 'cracks in the wall', 'chunks falling off', 'water leaking through'] as const;
/** Dose of the worst block (1 = it breaks) from which each stage starts. */
const STAGE_AT = [0, 0, 0.15, 0.35, 0.75];
const SPOTS = 16;
const LEAKS = 4;
const CONCRETE = 0xc9c2b2;

const _a = new THREE.Vector3();
const _n = new THREE.Vector3();
const _vel = new THREE.Vector3();

interface Spot {
  x: number;
  y: number;
  /** size of the hole (m) */
  r: number;
}
interface Leak extends Spot {
  /** streak front (m under the crest) and where it ends */
  front: number;
  end: number;
  t: number;
}

export class Wounds {
  readonly mat: THREE.MeshStandardMaterial;
  private u: WoundUniforms;
  private data: Uint8Array | null = null;
  private tex: THREE.DataTexture | null = null;
  private W = 0;
  private H = 0;
  private dirty = false;
  private upT = 0;
  readonly arc: number;
  readonly colW: number;
  private maxH = 1;
  /** dose per block (0..n−1 lower, n..2n−1 upper), 1 = D01 breaks it */
  private dose: Float32Array;
  hits = 0;
  stage = 0;
  /** last hit (metres along the arch, under the crest) */
  lastX = 0;
  lastY = 0;
  private spots: Spot[] = [];
  private spotI = 0;
  private leaks: Leak[] = [];
  /** chunks still to come loose, seconds to the next */
  private loose = 0;
  private looseT = 0;
  private burstT = 0;
  private shells = 0;

  constructor(private ctx: GameContext, private site: DamSite) {
    const m = damMaterial();
    this.mat = m.mat;
    this.u = m.uniforms;
    this.arc = site.rArc * 2 * site.half;
    this.colW = this.arc / site.cols;
    for (let k = 0; k < site.cols; k++) this.maxH = Math.max(this.maxH, site.crest - site.base[k]);
    this.dose = new Float32Array(site.cols * 2);
  }

  /** Dose of the worst block (0..1). */
  get worst(): number {
    let w = 0;
    for (let i = 0; i < this.dose.length; i++) if (this.dose[i] > w) w = this.dose[i];
    return Math.min(1, w);
  }

  private heightAt(x: number): number {
    const s = this.site;
    const k = Math.max(0, Math.min(s.cols - 1, Math.floor(x / this.colW)));
    return s.crest - s.base[k];
  }

  /** The air-side face at x m along the arch, y m under the crest → LOCAL point, outward (downstream) horizontal unit. */
  face(x: number, y: number, out: THREE.Vector3, normal: THREE.Vector3): THREE.Vector3 {
    const s = this.site;
    const o = this.ctx.origin.offset;
    const k = Math.max(0, Math.min(s.cols - 1, Math.floor(x / this.colW)));
    const th = x / s.rArc - s.half;
    const cs = Math.cos(th), sn = Math.sin(th);
    const ux = -s.dx * cs + s.dz * sn, uz = -s.dz * cs - s.dx * sn; // centre → upstream face
    const f = Math.max(0, Math.min(1, y / (s.crest - s.base[k])));
    const R = s.rArc - s.thick[k] * (DAM_GEN.TOP + (1 - DAM_GEN.TOP) * f);
    normal.set(-ux, 0, -uz);
    return out.set(s.ox + ux * R - o.x, s.crest - y, s.oz + uz * R - o.z);
  }

  /** LOCAL point → nearest wall point (this.px, this.py) and its distance (0 inside the wall). */
  private px = 0;
  private py = 0;
  private project(x: number, y: number, z: number): number {
    const s = this.site;
    const o = this.ctx.origin.offset;
    const vx = x + o.x - s.ox, vz = z + o.z - s.oz;
    const th = Math.max(-s.half, Math.min(s.half, Math.atan2(vx * s.dz - vz * s.dx, -(vx * s.dx + vz * s.dz))));
    this.px = Math.min(this.arc - 0.01, (th + s.half) * s.rArc);
    const H = this.heightAt(this.px);
    this.py = Math.max(0, Math.min(H, s.crest - y));
    this.face(this.px, this.py, _a, _n);
    // along the outward normal: > 0 in front of the face, −T..0 inside, below −T in the lake
    const dn = (x - _a.x) * _n.x + (z - _a.z) * _n.z;
    const k = Math.max(0, Math.min(s.cols - 1, Math.floor(this.px / this.colW)));
    const T = s.thick[k] * (DAM_GEN.TOP + (1 - DAM_GEN.TOP) * (this.py / H));
    const out = dn > 0 ? dn : dn < -T ? -T - dn : 0;
    const side = Math.sqrt(Math.max(0, (x - _a.x) ** 2 + (z - _a.z) ** 2 - dn * dn));
    return len3(out, side, y - (s.crest - this.py));
  }

  /** One D01 apply that reached something: paint and count it if it reached this wall. Returns the stage it went up to, or 0. */
  hit(inp: Readonly<DamageInput>): number {
    const kind = inp.kind;
    if (kind === 'flood') return 0; // our own water
    const s = this.site;
    const o = this.ctx.origin.offset;
    const r = Math.max(0.5, inp.radius);
    const len = inp.length ?? 0;
    const p = inp.position;
    if (len2(p.x + o.x - s.ax, p.z + o.z - s.az) > r + len + this.arc) return 0;
    let d = Infinity, x = 0, y = 0;
    if (len > 0 && inp.dir) {
      // a beam: the point of it closest to the wall
      const l = len3(inp.dir.x, inp.dir.y, inp.dir.z) || 1;
      for (let i = 0; i <= 32; i++) {
        const t = (len * i) / 32 / l;
        const di = this.project(p.x + inp.dir.x * t, p.y + inp.dir.y * t, p.z + inp.dir.z * t);
        if (di < d) {
          d = di;
          x = this.px;
          y = this.py;
        }
      }
      d = Math.max(0, d - len / 64);
    } else {
      d = this.project(p.x, p.y, p.z);
      x = this.px;
      y = this.py;
    }
    if (d >= r || (inp.target && d > 4)) return 0;
    const cfg = DAMAGE;
    const resist = cfg.resist.concrete?.[kind] ?? 1;
    const base = (inp.damage ?? Math.max(0, inp.impulse) * (cfg.kindScale[kind] ?? 1)) * cfg.powerScale * resist;
    const f = inp.falloff === 'none' ? 1 : 1 - d / r;
    const dp = base * f;
    if (!(dp > 0.5)) return 0;
    const reach = Math.sqrt(Math.max(0.25, r * r - d * d));
    // the dose of every block in reach, measured like D01 does
    const hp = DAMS.blockHp * DAMS.strength;
    const n = s.cols;
    const k0 = Math.max(0, Math.floor((x - reach) / this.colW)), k1 = Math.min(n - 1, Math.floor((x + reach) / this.colW));
    for (let k = k0; k <= k1; k++) {
      const gx = Math.max(0, Math.abs(x - (k + 0.5) * this.colW) - this.colW / 2);
      const split = (s.crest - s.base[k]) * (1 - DAM_GEN.SPLIT);
      for (let tier = 0; tier < 2; tier++) {
        const gy = tier === 0 ? Math.max(0, split - y) : Math.max(0, y - split);
        const g = len3(d, gx, gy) / r;
        if (g < 1) this.dose[tier * n + k] += (base * (inp.falloff === 'none' ? 1 : 1 - g)) / hp;
      }
    }
    this.hits++;
    this.lastX = x;
    this.lastY = y;
    this.wound(kind, x, y, reach, dp / 3000, dp / hp);
    return this.climb();
  }

  /** Paint one hit: A = its force (1 = 3,000 dp), rel = the same against this dam's strength. */
  private wound(kind: DamageInput['kind'], x: number, y: number, reach: number, A: number, rel: number, quiet = false): void {
    const blast = kind === 'explosion';
    const burn = blast || kind === 'fire' || kind === 'lava' || kind === 'beam' || kind === 'electric';
    const punch = blast || kind === 'impact' || kind === 'crush' || kind === 'bullet';
    if (burn) this.blob(0, x, y, Math.min(reach, this.arc), blast ? Math.min(0.95, 0.5 + 1.6 * A) : Math.min(0.8, 0.1 + 3 * A));
    else if (punch && kind !== 'bullet') this.blob(0, x, y, Math.max(1.2, reach * 0.8), 0.3); // rubber and paint
    if (kind !== 'bullet') this.blob(1, x, y, kind === 'shake' ? reach : Math.max(4, reach * 1.9), Math.min(0.9, (kind === 'beam' ? 0.02 : 0.16) + 2.2 * rel));
    if (punch) {
      const rad = kind === 'bullet' ? 0.8 : Math.max(1.2, Math.min(13, reach * 0.42 * Math.sqrt(Math.min(1.4, 0.12 + A * 3))));
      this.blob(2, x, y, rad, kind === 'bullet' ? 0.5 : Math.min(1, 0.6 + 1.3 * A));
      if (kind !== 'bullet') this.spot(x, y, rad);
      if (!quiet && kind !== 'bullet') {
        this.chunks(x, y, Math.min(22, 4 + Math.round(A * 60)), Math.min(2.2, 0.55 + A * 3), 6 + 14 * Math.min(1, A * 2));
        this.loose = Math.min(40, this.loose + 2 + rel * 26);
      }
    }
  }

  private climb(floor = 0): number {
    const w = this.worst;
    let st = this.hits > 0 ? 1 : 0;
    for (let i = 2; i <= 4; i++) if (w >= STAGE_AT[i]) st = i;
    st = Math.max(st, floor);
    if (st <= this.stage) return 0;
    this.stage = st;
    if (st === 4) this.openLeaks();
    return st;
  }

  private spot(x: number, y: number, r: number): void {
    const sp = this.spots[this.spotI % SPOTS];
    if (sp) {
      sp.x = x;
      sp.y = y;
      sp.r = r;
    } else this.spots.push({ x, y, r });
    this.spotI++;
  }

  // ─────────────────────────────── painting ───────────────────────────────
  private open(): Uint8Array {
    if (!this.data) {
      const low = this.ctx.quality.level === 'low';
      this.W = low ? 512 : 1024;
      this.H = low ? 64 : 128;
      this.data = new Uint8Array(this.W * this.H * 4);
      const t = (this.tex = new THREE.DataTexture(this.data, this.W, this.H, THREE.RGBAFormat, THREE.UnsignedByteType));
      t.magFilter = THREE.LinearFilter;
      t.minFilter = THREE.LinearMipmapLinearFilter;
      t.generateMipmaps = true;
      t.anisotropy = 4;
      this.u.uDamMap.value = t;
      this.u.uDamDim.value.set(this.arc, this.maxH, this.colW, 1);
    }
    this.dirty = true;
    return this.data;
  }

  /** Channel c gains `a` (0..1) in the middle, nothing at r m; it saturates instead of clipping. */
  private blob(c: number, x: number, y: number, r: number, a: number, ry = r): void {
    const D = this.open();
    const { W, H } = this;
    const mx = this.arc / W, my = this.maxH / H;
    // never smaller than what a texel can show
    const rx = Math.max(r, mx * 1.6);
    ry = Math.max(ry, my * 1.6);
    const i0 = Math.max(0, Math.floor((x - rx) / mx)), i1 = Math.min(W - 1, Math.ceil((x + rx) / mx));
    const j0 = Math.max(0, Math.floor((y - ry) / my)), j1 = Math.min(H - 1, Math.ceil((y + ry) / my));
    for (let j = j0; j <= j1; j++) {
      const v = ((j + 0.5) * my - y) / ry;
      for (let i = i0; i <= i1; i++) {
        const u = ((i + 0.5) * mx - x) / rx;
        const q = 1 - u * u - v * v;
        if (q <= 0) continue;
        const at = (j * W + i) * 4 + c;
        D[at] += (255 - D[at]) * a * Math.min(1, q * 1.5);
      }
    }
  }

  // ─────────────────────────────── chunks and water ───────────────────────────────
  private chunks(x: number, y: number, count: number, size: number, speed: number): void {
    if (this.burstT > 0) return; // a barrage: the blasts themselves throw enough
    this.burstT = 0.06;
    this.face(x, y, _a, _n);
    _a.addScaledVector(_n, 1.5);
    if (this.ctx.engine.camera.position.distanceTo(_a) > 3500) return;
    this.ctx.damage?.debris.burst(_a, { count, size, look: 'concrete', color: CONCRETE, velocity: _vel.copy(_n).multiplyScalar(speed * 0.7), speed });
    this.ctx.fx.dust(_a, Math.min(2, 0.5 + size * 0.6), CONCRETE);
  }

  private openLeaks(): void {
    const L = this.spots.slice().sort((a, b) => b.r - a.r);
    for (const sp of L) {
      if (this.leaks.length >= LEAKS) break;
      if (this.leaks.some((l) => Math.abs(l.x - sp.x) < 14)) continue;
      const y = Math.max(7, sp.y); // under the water line
      this.leaks.push({ x: sp.x, y, r: sp.r, front: y, end: this.heightAt(sp.x), t: this.leaks.length * 0.05 });
    }
    if (!this.leaks.length) {
      const x = this.lastX || this.arc / 2;
      this.leaks.push({ x, y: 9, r: 2, front: 9, end: this.heightAt(x), t: 0 });
    }
  }

  /** Game-time step. `standing` = no block has gone yet (after that the breach's own jets take over). */
  step(dt: number, standing: boolean): void {
    if (!this.data) return;
    this.burstT -= dt;
    this.upT -= dt;
    if (standing && this.stage >= 2) {
      this.looseT -= dt;
      if (this.looseT <= 0 && this.spots.length && (this.loose >= 1 || this.stage >= 3)) {
        const calm = this.loose < 1; // nothing new hit it: a piece now and then
        this.looseT = calm ? 2.5 + Math.random() * 3 : 0.18 + Math.random() * 0.6;
        this.loose = Math.max(0, this.loose - 1);
        const sp = this.spots[Math.floor(Math.random() * this.spots.length)];
        const x = Math.max(1, Math.min(this.arc - 1, sp.x + (Math.random() * 2 - 1) * sp.r * 1.4));
        const y = Math.max(0.5, sp.y + (Math.random() * 1.6 - 1) * sp.r * 1.4);
        // the hole grows where the piece came from
        this.blob(2, x, y, 1.3 + Math.random() * 1.6, calm ? 0.3 : 0.55);
        this.chunks(x, y, 1 + Math.floor(Math.random() * (this.stage + 1)), 0.7 + Math.random() * 0.35 * this.stage, 2);
      }
      const fx = this.ctx.fx;
      const cam = this.ctx.engine.camera.position;
      for (const l of this.leaks) {
        if (l.front < l.end) {
          const to = Math.min(l.end, l.front + 13 * dt);
          this.blob(3, l.x, to, 1.6 + l.r * 0.5 + (to - l.y) * 0.05, Math.min(1, 9 * dt), 3.5);
          l.front = to;
        }
        l.t -= dt;
        if (l.t > 0 || !fx.mist) continue;
        l.t = this.ctx.quality.level === 'low' ? 0.22 : 0.09;
        this.face(l.x, l.y, _a, _n);
        if (cam.distanceTo(_a) > 2500) continue;
        fx.mist(_a.addScaledVector(_n, 1), _vel.copy(_n).multiplyScalar(15).setY(-2), 2.2);
      }
    }
    if (this.dirty && this.upT <= 0 && this.tex) {
      this.tex.needsUpdate = true;
      this.dirty = false;
      this.upT = 0.05;
    }
  }

  /** `dam stage N`: the wall looks like stage N from now on (0 = clean). Seeded: the same picture in every take. */
  setStage(n: number): void {
    this.clear();
    if (n <= 0) return;
    const s = this.site;
    const mid = (this.kMid() + 0.5) * this.colW;
    const count = [0, 3, 7, 14, 24][n];
    const A = [0, 0.09, 0.15, 0.2, 0.26][n];
    const crack = [0, 0.03, 0.17, 0.26, 0.36][n];
    for (let i = 0; i < count; i++) {
      const a = hash32(s.lakeKey, i, 0xf20) / 4294967296, b = hash32(s.lakeKey, i, 0xf21) / 4294967296;
      const x = this.clampX(mid + (a * 2 - 1) * (22 + 9 * Math.sqrt(count) * (1 + a * 0.4)));
      const y = this.heightAt(x) * (0.08 + 0.6 * b);
      this.wound('explosion', x, y, 11 + 5 * b, A, crack, true);
      this.lastX = x;
      this.lastY = y;
    }
    this.hits = count;
    this.climb(n);
  }

  private kMid(): number {
    const s = this.site;
    let k = s.cols >> 1;
    for (let i = 0; i < s.cols; i++) if (s.base[i] < s.base[k]) k = i;
    return k;
  }

  private clampX(x: number): number {
    return Math.max(2, Math.min(this.arc - 2, x));
  }

  /** Where shell number `i` of `dam hit N` lands: spread over the tallest part of the wall, seeded, never the same twice. */
  aimShell(N: number, out: THREE.Vector3, normal: THREE.Vector3): THREE.Vector3 {
    const i = this.shells++;
    const a = hash32(this.site.lakeKey, i, 0xf30) / 4294967296, b = hash32(this.site.lakeKey, i, 0xf31) / 4294967296;
    const x = this.clampX((this.kMid() + 0.5) * this.colW + (a * 2 - 1) * (N <= 1 ? 6 : 12 + 7 * Math.sqrt(N)));
    const y = this.heightAt(x) * (N <= 1 ? 0.3 : 0.1 + 0.5 * b);
    this.face(x, y, out, normal);
    return out.addScaledVector(normal, 0.6);
  }

  /** Rebuilt: a clean wall. */
  clear(): void {
    this.dose.fill(0);
    this.hits = this.stage = 0;
    this.spots.length = this.leaks.length = 0;
    this.spotI = this.loose = this.shells = 0;
    if (this.data && this.tex) {
      this.data.fill(0);
      this.tex.needsUpdate = true;
      this.dirty = false;
    }
  }

  dispose(): void {
    this.tex?.dispose();
    this.tex = this.data = null;
    this.mat.dispose();
  }
}
