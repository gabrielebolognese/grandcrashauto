import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { FxKit } from '../../fx/kit';
import { ParticlePool, Spawn } from '../../fx/ParticlePool';
import { CELL, RAMP } from '../../fx/textures';
import { CHAIN } from './config';
import type { ChainNode } from './Chain';

/**
 * S07 · Fireworks ("night sky show"). Burning crates / sheds / the magazine of a fireworks factory send their stored
 * shells up: CPU shell records (≤ 512: launch time, ABSOLUTE launch point, velocity, burst time) + ONE dedicated GPU
 * particle pool (fx's ParticlePool sharing the fx glow material and root: no new shader, one draw call). A launch
 * writes the rising head + its glitter trail as particles born in the future along the exact ballistic path (zero CPU
 * per particle afterwards); the burst writes the stars (peony, willow, crackle, ring, chrysanthemum, two-colour),
 * a coloured flash through fx's POOLED lights (no light is ever added) and a `chain.sfx` boom. Low shells skitter over
 * the yard and set more crates off (a small D01 blast). The magazine's finale launches everything left at once and the
 * factory goes up in a final white flash.
 */

const G = 9.8;
const CAP = 512;
const PEONY = 0, WILLOW = 1, CRACKLE = 2, RING = 3, CHRYS = 4, DOUBLE = 5;
// vivid star colours (linear-ish), pre-divided by the SHOCK ramp's colour² so the tint reads true
const COLORS: number[][] = [
  [1, 0.12, 0.1], [0.22, 1, 0.3], [0.25, 0.45, 1], [0.78, 0.3, 1], [1, 0.72, 0.22], [1, 1, 1], [0.2, 0.95, 1], [1, 0.32, 0.72],
].map(([r, g, b]) => [r, g / 0.9025, b / 0.7396]);

interface Shell {
  active: boolean;
  /** time since launch (s, game time); negative = waiting on the rack */
  t: number;
  launched: boolean;
  tb: number;
  ax: number;
  ay: number;
  az: number;
  vx: number;
  vy: number;
  vz: number;
  kind: number;
  c1: number;
  c2: number;
  low: boolean;
  big: number;
}

const _p = new THREE.Vector3();
const _u = new THREE.Vector3();
const _w = new THREE.Vector3();
const _d = new THREE.Vector3();

export class Shells {
  private pool: ParticlePool | null = null;
  private kit: FxKit | null = null;
  private shells: Shell[] = [];
  private readonly s = new Spawn();
  private cap = 0;
  private live = 0;
  private sfxT = 0;
  private readonly sfxPos = new THREE.Vector3();
  private readonly hitPos = new THREE.Vector3();
  private offs: (() => void)[] = [];
  /** Shells launched / burst since boot (state). */
  launched = 0;
  bursts = 0;

  constructor(private ctx: GameContext) {
    for (let i = 0; i < CAP; i++) {
      this.shells.push({ active: false, t: 0, launched: false, tb: 1, ax: 0, ay: 0, az: 0, vx: 0, vy: 0, vz: 0, kind: 0, c1: 0, c2: 0, low: false, big: 1 });
    }
  }

  /** Lazily: fx's particle kit exists after fx.init (core) and before features update. */
  private ensure(): boolean {
    if (this.pool) return true;
    const kit = (this.ctx.fx as unknown as { particleKit?: FxKit | null }).particleKit ?? null;
    if (!kit?.glow?.mesh?.parent) return false;
    this.kit = kit;
    const lvl = this.ctx.quality.level ?? 'medium';
    this.cap = CHAIN.starPool[lvl] ?? 4096;
    const root = kit.glow.mesh.parent;
    this.pool = new ParticlePool('chain-fireworks', this.cap, kit.glow.mesh.material as THREE.Material, 11, root);
    this.pool.mesh.userData.owner = 'chain';
    root.add(this.pool.mesh);
    this.offs.push(
      this.ctx.events.on('qualityChanged', () => {
        const c = CHAIN.starPool[this.ctx.quality.level ?? 'medium'] ?? 4096;
        if (c !== this.cap && this.pool) {
          this.cap = c;
          this.pool.resize(c);
        }
      }),
    );
    return true;
  }

  /** Queue `count` shells from a node (crate / shed: spread over a few seconds; the finale: all within 1.8 s). */
  launch(n: ChainNode, count: number, finale: boolean): void {
    if (!this.ensure()) return;
    const s = n.site;
    for (let k = 0; k < count; k++) {
      const sh = this.free();
      if (!sh) return;
      sh.active = true;
      sh.launched = false;
      sh.t = -(finale ? Math.random() * 1.8 : 0.08 + Math.random() * Math.random() * 3.6);
      // the launch point: on the node, scattered over its top
      sh.ax = n.ax + (Math.random() - 0.5) * n.spec.hx * 1.6;
      sh.az = n.az + (Math.random() - 0.5) * n.spec.hz * 1.6;
      sh.ay = n.ay + n.spec.hy + 0.5;
      sh.low = !finale && Math.random() < 0.12;
      sh.big = finale ? 1.35 : 1;
      const az = Math.random() * Math.PI * 2;
      let elev: number, speed: number;
      if (sh.low) {
        elev = (10 + Math.random() * 25) * (Math.PI / 180);
        speed = 24 + Math.random() * 16;
        sh.tb = 0.7 + Math.random() * 0.9;
        sh.vy = Math.sin(elev) * speed;
      } else {
        const h = CHAIN.burstMin + (CHAIN.burstMax - CHAIN.burstMin) * Math.random() * (finale ? 0.7 + 0.3 * Math.random() : 1);
        elev = (68 + Math.random() * 20) * (Math.PI / 180);
        sh.vy = Math.sqrt(2 * G * h);
        speed = sh.vy / Math.sin(elev);
        sh.tb = (sh.vy / G) * (0.9 + Math.random() * 0.08);
      }
      const hs = Math.cos(elev) * speed;
      sh.vx = Math.cos(az) * hs;
      sh.vz = Math.sin(az) * hs;
      const r = Math.random();
      sh.kind = finale ? (r < 0.4 ? PEONY : r < 0.6 ? CHRYS : r < 0.8 ? WILLOW : DOUBLE) : r < 0.3 ? PEONY : r < 0.45 ? WILLOW : r < 0.62 ? CRACKLE : r < 0.75 ? RING : r < 0.88 ? CHRYS : DOUBLE;
      sh.c1 = Math.floor(Math.random() * COLORS.length);
      sh.c2 = (sh.c1 + 1 + Math.floor(Math.random() * (COLORS.length - 1))) % COLORS.length;
      this.live++;
    }
    void s;
  }

  private free(): Shell | null {
    for (let i = 0; i < CAP; i++) if (!this.shells[i].active) return this.shells[i];
    return null;
  }

  /** Every frame (slot fx): launches, bursts, pool upload. */
  update(dt: number): void {
    if (!this.pool && !this.ensure()) return;
    if (!this.pool || !this.kit) return;
    if (this.live > 0) {
      this.sfxT -= dt;
      for (let i = 0; i < CAP; i++) {
        const sh = this.shells[i];
        if (!sh.active) continue;
        sh.t += dt;
        if (!sh.launched) {
          if (sh.t < 0) continue;
          sh.launched = true;
          this.ascent(sh);
        }
        if (sh.t >= sh.tb) {
          sh.active = false;
          this.live--;
          this.burst(sh);
        }
      }
    }
    this.pool.update(this.kit.time);
  }

  /** Burst point of a shell (LOCAL) at its burst time. */
  private at(sh: Shell, t: number, out: THREE.Vector3): THREE.Vector3 {
    const o = this.ctx.origin.offset;
    return out.set(sh.ax - o.x + sh.vx * t, sh.ay + sh.vy * t - 0.5 * G * t * t, sh.az - o.z + sh.vz * t);
  }

  private ascent(sh: Shell): void {
    const kit = this.kit!, pool = this.pool!, s = this.s;
    const now = kit.time;
    this.launched++;
    const start = this.at(sh, 0, _p);
    // the rising head: a hot spark on the exact ballistic path, until the burst
    s.reset();
    s.pos(start);
    s.vx = sh.vx;
    s.vy = sh.vy;
    s.vz = sh.vz;
    s.ay = -G;
    s.life = sh.tb;
    s.size0 = 1.1;
    s.size1 = 0.7;
    s.cell = CELL.SPARK;
    s.ramp = RAMP.SPARK;
    s.heat = 5;
    s.stretch = 0.045;
    s.tint(1, 0.92, 0.75, 1);
    pool.emit(s, now);
    // a launch puff + flash at the rack
    s.reset();
    s.pos(start);
    s.life = 0.18;
    s.size0 = 2.2;
    s.size1 = 3.4;
    s.cell = CELL.GLOW;
    s.ramp = RAMP.FLASH;
    s.heat = 3;
    pool.emit(s, now);
    // glitter trail: particles born along the path as the head passes (future birth times)
    const n = sh.low ? 4 : 8;
    for (let k = 0; k < n; k++) {
      const d = ((k + 0.5) / n) * sh.tb;
      this.at(sh, d, _w);
      s.reset();
      s.pos(_w);
      s.delay = d;
      s.vx = (Math.random() - 0.5) * 1.5;
      s.vy = -1 - Math.random() * 2;
      s.vz = (Math.random() - 0.5) * 1.5;
      s.ay = -3;
      s.drag = 0.6;
      s.life = 0.6 + Math.random() * 0.5;
      s.size0 = 0.55;
      s.size1 = 0.15;
      s.cell = CELL.SPARK;
      s.ramp = RAMP.EMBER;
      s.heat = 3;
      pool.emit(s, now);
    }
  }

  private star(p: THREE.Vector3, dir: THREE.Vector3, speed: number, c: number[], life: number, size: number, drag: number, ay: number, ramp: number, stretch: number, heat: number, delay = 0, cell: number = CELL.STAR): void {
    const s = this.s;
    s.reset();
    s.pos(p);
    s.vx = dir.x * speed;
    s.vy = dir.y * speed;
    s.vz = dir.z * speed;
    s.drag = drag;
    s.ay = ay;
    s.delay = delay;
    s.life = life;
    s.size0 = size;
    s.size1 = size * 0.35;
    s.cell = cell;
    s.ramp = ramp;
    s.heat = heat;
    s.stretch = stretch;
    s.tint(c[0], c[1], c[2], 1);
    this.pool!.emit(s, this.kit!.time);
  }

  private burst(sh: Shell): void {
    const kit = this.kit!;
    this.bursts++;
    const P = this.at(sh, sh.tb, _p);
    const q = Math.max(0.35, this.ctx.quality.current?.particleScale ?? 1);
    const c1 = COLORS[sh.c1], c2 = COLORS[sh.c2];
    const big = sh.big;
    // core flash sprite + a pooled coloured light (the valley lights up in colour)
    const s = this.s;
    s.reset();
    s.pos(P);
    s.life = 0.28;
    s.size0 = 9 * big;
    s.size1 = 20 * big;
    s.cell = CELL.GLOW;
    s.ramp = RAMP.SHOCK;
    s.heat = 6;
    s.tint(c1[0], c1[1], c1[2], 1);
    this.pool!.emit(s, kit.time);
    if (!sh.low) {
      const k = CHAIN.flashPeak * big * (0.7 + Math.random() * 0.6);
      kit.flash(P.x, P.y, P.z, k, CHAIN.flashDecay, CHAIN.flashDist, 0, Math.min(1, c1[0]), Math.min(1, c1[1] * 0.9025), Math.min(1, c1[2] * 0.7396));
    }
    const n = Math.round((sh.low ? 18 : 46) * q * big);
    switch (sh.kind) {
      case WILLOW:
        for (let i = 0; i < n * 0.8; i++) this.star(P, randDir(_d), 14 + Math.random() * 5, COLORS[4], 3.6 + Math.random() * 1.2, 1.2 * big, 2.2, -4.2, RAMP.SPARK, 0.3, 3, 0, CELL.SPARK);
        break;
      case RING: {
        // a tilted ring + a few stars in the middle
        _u.set(Math.random() - 0.5, (Math.random() - 0.5) * 0.6, Math.random() - 0.5).normalize();
        _w.set(0, 1, 0).cross(_u).normalize();
        if (_w.lengthSq() < 0.5) _w.set(1, 0, 0);
        const m = Math.round(n * 0.9);
        for (let i = 0; i < m; i++) {
          const a = (i / m) * Math.PI * 2;
          _d.copy(_u).multiplyScalar(Math.cos(a)).addScaledVector(_w, Math.sin(a));
          this.star(P, _d, 24, c1, 1.9 + Math.random() * 0.4, 1.5 * big, 1.3, -5, RAMP.SHOCK, 0.05, 5);
        }
        for (let i = 0; i < 6; i++) this.star(P, randDir(_d), 5, c2, 1.4, 1.2, 1.5, -4, RAMP.SHOCK, 0, 5);
        break;
      }
      case CRACKLE: {
        for (let i = 0; i < n * 0.7; i++) this.star(P, randDir(_d), 17 + Math.random() * 4, c1, 1.3 + Math.random() * 0.3, 1.3 * big, 1.4, -5, RAMP.SHOCK, 0.04, 5);
        // the crackle: twinkling pops scattered where the stars went, a beat later
        for (let i = 0; i < n * 0.8; i++) {
          randDir(_d);
          const r = 6 + Math.random() * 14;
          _w.copy(P).addScaledVector(_d, r);
          this.star(_w, _d, 1.5, COLORS[5], 0.35 + Math.random() * 0.35, 1.1, 1, -2, RAMP.GLINT, 0, 7, 0.55 + Math.random() * 0.7, CELL.STAR);
        }
        this.sfx('crackle', P, 1, 0.8);
        break;
      }
      case CHRYS:
        for (let i = 0; i < n * 0.6; i++) {
          randDir(_d);
          const sp = 22 + Math.random() * 6;
          this.star(P, _d, sp, c1, 2 + Math.random() * 0.4, 1.4 * big, 1.25, -5.5, RAMP.SHOCK, 0.05, 5);
          // tails: the same path, born later (they trail behind the star)
          this.star(P, _d, sp, COLORS[4], 1.5, 0.7, 1.25, -5.5, RAMP.SPARK, 0.12, 3, 0.09, CELL.SPARK);
          this.star(P, _d, sp, COLORS[4], 1.2, 0.5, 1.25, -5.5, RAMP.SPARK, 0.12, 2.5, 0.18, CELL.SPARK);
        }
        break;
      case DOUBLE:
        for (let i = 0; i < n * 0.55; i++) this.star(P, randDir(_d), 25 + Math.random() * 4, c1, 2 + Math.random() * 0.4, 1.5 * big, 1.3, -5, RAMP.SHOCK, 0.05, 5);
        for (let i = 0; i < n * 0.4; i++) this.star(P, randDir(_d), 12 + Math.random() * 3, c2, 1.8 + Math.random() * 0.3, 1.3 * big, 1.3, -5, RAMP.SHOCK, 0.03, 5);
        break;
      default:
        for (let i = 0; i < n; i++) this.star(P, randDir(_d), 22 + Math.random() * 6, c1, 1.9 + Math.random() * 0.5, 1.5 * big, 1.3, -5, RAMP.SHOCK, 0.05, 5);
    }
    this.sfx('burst', P, sh.low ? 1.2 : 2.4 * big, sh.low ? 1 : 0.7);
    // a low shell bursts over the yard: a small blast (it can light more crates, it rattles cars)
    if (sh.low) {
      try {
        this.ctx.damage?.apply({ position: this.hitPos.copy(P), radius: 6, impulse: 4, kind: 'explosion', source: 'chain.firework' });
      } catch {
        /* D01 gone */
      }
    }
  }

  /** Boom / crackle through Audio (T5 hook there: 'chain.sfx'), at most ~12 per second. */
  private sfx(kind: 'burst' | 'crackle', p: THREE.Vector3, size: number, chance: number): void {
    if (this.sfxT > 0 && Math.random() > chance * 0.3) return;
    this.sfxT = 0.08;
    this.ctx.events.emit('chain.sfx', { kind, position: this.sfxPos.copy(p), size });
  }

  clear(): void {
    for (const sh of this.shells) sh.active = false;
    this.live = 0;
    this.pool?.clear();
  }

  get active(): number {
    return this.live;
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.clear();
    if (this.pool) {
      this.pool.mesh.removeFromParent();
      this.pool.dispose();
      this.pool = null;
    }
  }
}

function randDir(out: THREE.Vector3): THREE.Vector3 {
  const z = Math.random() * 2 - 1;
  const t = Math.random() * Math.PI * 2;
  const r = Math.sqrt(1 - z * z);
  return out.set(r * Math.cos(t), z, r * Math.sin(t));
}

declare module '../../core/events' {
  interface GameEvents {
    /**
     * S07 fireworks: a burst boom / a crackle; S07-b 'far': a chain site blowing up out of reach (a low boom that
     * arrives long after the flash). Position LOCAL, size ≈ loudness in metres of blast.
     */
    'chain.sfx': { kind: 'burst' | 'crackle' | 'far'; position: THREE.Vector3; size: number };
  }
}
