import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { FxKit } from '../../fx/kit';
import { neonDistrictAt, newNeonDistrict } from '../../terrain/neon/districts';
import { NEON_DISTRICT_COLORS, NEON_DISTRICT_NAMES } from '../../terrain/neon/kit';
import { len2, len3 } from '../../core/math';
import { NF } from './config';
import type { NeonForest } from './NeonForest';

const D = newNeonDistrict();
const _c = new THREE.Color();
const WARM = new THREE.Color(1, 1, 0.85);
const _fw = new THREE.Vector3();

function fxKit(ctx: GameContext): FxKit | null {
  const k = ctx.fx as unknown as Partial<FxKit>;
  return k && k.s && k.glow && k.main && typeof k.time === 'number' ? (k as FxKit) : null;
}

/**
 * B26 surprise · Pollen storms: every few minutes a grove exhales a cloud of glowing pollen (GPU particles of the fx
 * glow pool: zero extra draws) that drifts across the road ahead of you. Any explosion inside the cloud ignites it:
 * a sparkling flash wave runs through the whole cloud from the blast at 180 m/s (delayed sparkle bursts + pooled
 * light flashes riding the front). One cloud at a time, ABSOLUTE centre.
 */
export class Pollen {
  private nextT = 60;
  private active = false;
  private ax = 0;
  private az = 0;
  private y = 0;
  private age = 0;
  private life = 0;
  private size = 0;
  private col = new THREE.Color();
  private ignited = 0;
  private lastIgnite = -10;
  private off: (() => void) | null = null;
  private dirX = 1;
  private dirZ = 0;

  constructor(private ctx: GameContext, private nf: NeonForest) {}

  init(): void {
    const [a, b] = NF.pollen.every;
    this.nextT = a * 0.5 + Math.random() * (b - a) * 0.5;
    const offA = this.ctx.events.on('blast', (e) => this.onBlast(e.position, e.radius));
    // lightning sets it off too
    const offB = this.ctx.events.on('strike', (e) => this.onBlast(e.position, 40));
    this.off = () => {
      offA();
      offB();
    };
  }

  dispose(): void {
    this.off?.();
    this.off = null;
  }

  status(): Record<string, unknown> {
    return { active: this.active, x: Math.round(this.ax), z: Math.round(this.az), age: Math.round(this.age), ignited: this.ignited, nextIn: Math.round(this.nextT) };
  }

  update(dt: number): void {
    if (this.active) {
      this.age += dt;
      // the cloud drifts with the wind (its centre: ignition tests)
      const w = GLOBAL_UNIFORMS.uWind.value;
      this.ax += (w.x * 0.6 + this.dirX * 3) * dt;
      this.az += (w.z * 0.6 + this.dirZ * 3) * dt;
      if (this.age > this.life) this.active = false;
      return;
    }
    if (!this.nf.active || this.nf.forestWeight < 0.5 || this.ctx.game.state !== 'driving') return;
    this.nextT -= dt;
    if (this.nextT > 0) return;
    const [a, b] = NF.pollen.every;
    this.nextT = a + Math.random() * (b - a);
    this.start(false);
  }

  /** Start a storm now (here = right around you). */
  trigger(here: boolean): string {
    if (!this.nf.active) return 'error: no neon titan forest around (neonforest goto pink)';
    this.start(here);
    return `🌼 a ${NEON_DISTRICT_NAMES[D.index] ?? ''} grove exhales a cloud of glowing pollen ${here ? 'around you' : 'across the road ahead'} · set it off with any explosion`;
  }

  private start(here: boolean): void {
    const ctx = this.ctx;
    const k = fxKit(ctx);
    if (!k) return;
    const o = ctx.origin.offset;
    const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
    ctx.engine.camera.getWorldDirection(_fw);
    _fw.y = 0;
    if (_fw.lengthSq() < 1e-6) _fw.set(0, 0, -1);
    _fw.normalize();
    const ahead = here ? 120 : 450 + Math.random() * 350;
    const lx = f.x + _fw.x * ahead;
    const lz = f.z + _fw.z * ahead;
    let g = f.y;
    try {
      const gg = ctx.world.groundHeightAt(lx, lz);
      if (Number.isFinite(gg)) g = gg;
    } catch {
      /* streaming */
    }
    this.ax = lx + o.x;
    this.az = lz + o.z;
    this.y = Math.max(g, f.y - 200) + 70;
    this.size = NF.pollen.size;
    this.life = NF.pollen.life;
    this.age = 0;
    this.active = true;
    this.ignited = 0;
    // it drifts ACROSS your way
    this.dirX = -_fw.z;
    this.dirZ = _fw.x;
    neonDistrictAt(this.ax, this.az, D);
    this.col.setHex(NEON_DISTRICT_COLORS[D.index]);
    const s = k.s;
    const n = Math.round(NF.pollen.count * Math.max(0.35, k.q));
    const half = this.size / 2;
    for (let i = 0; i < n; i++) {
      s.reset();
      const u = (Math.random() - 0.5) * 2;
      const v = (Math.random() - 0.5) * 2;
      // a long drifting sheet, thicker in the middle
      s.x = lx + this.dirX * u * half * 0.45 + _fw.x * v * half;
      s.z = lz + this.dirZ * u * half * 0.45 + _fw.z * v * half;
      s.y = this.y + (Math.random() - 0.35) * 110 * (1 - 0.5 * Math.abs(v));
      s.vx = this.dirX * (3 + Math.random() * 4);
      s.vz = this.dirZ * (3 + Math.random() * 4);
      s.vy = 0.6 + Math.random() * 1.4;
      s.drag = 0.05;
      s.ay = 0.15;
      s.life = this.life * (0.6 + 0.4 * Math.random());
      s.delay = Math.random() * 4;
      s.size0 = 2.5 + Math.random() * 4;
      s.size1 = s.size0 * (0.6 + Math.random() * 0.8);
      _c.copy(this.col).lerp(WARM, Math.random() * 0.35);
      s.tint(_c.r * 1.8, _c.g * 1.8, _c.b * 1.8, 0.85);
      s.heat = 1;
      s.turb = 1.5;
      k.glow.emit(s, k.time);
    }
  }

  /** A blast inside the cloud: a sparkling flash wave runs through it from the blast. */
  private onBlast(p: THREE.Vector3, radius: number): void {
    if (!this.active) return;
    const o = this.ctx.origin.offset;
    const ax = p.x + o.x;
    const az = p.z + o.z;
    const half = this.size / 2;
    if (len2(ax - this.ax, az - this.az) > half + radius || Math.abs(p.y - this.y) > 160 + radius) return;
    const k = fxKit(this.ctx);
    if (!k) return;
    if (k.time - this.lastIgnite < 2.5) return;
    this.lastIgnite = k.time;
    this.ignited++;
    const s = k.s;
    const n = Math.round(260 * Math.max(0.4, k.q));
    const v = NF.pollen.igniteSpeed;
    const lx = this.ax - o.x;
    const lz = this.az - o.z;
    for (let i = 0; i < n; i++) {
      const u = (Math.random() - 0.5) * 2;
      const w = (Math.random() - 0.5) * 2;
      const x = lx + this.dirX * u * half * 0.45 + (Math.random() - 0.5) * half * 1.2;
      const z = lz + this.dirZ * u * half * 0.45 + (Math.random() - 0.5) * half * 1.2;
      const y = this.y + (Math.random() - 0.35) * 110 * (1 - 0.5 * Math.abs(w));
      const d = len3(x - p.x, y - p.y, z - p.z);
      s.reset();
      s.x = x;
      s.y = y;
      s.z = z;
      s.vx = (Math.random() - 0.5) * 6;
      s.vy = 2 + Math.random() * 6;
      s.vz = (Math.random() - 0.5) * 6;
      s.drag = 1;
      s.life = 0.35 + Math.random() * 0.5;
      s.delay = d / v;
      s.size0 = 7 + Math.random() * 9;
      s.size1 = 1;
      s.tint(1.6 + this.col.r * 2, 1.4 + this.col.g * 2, 1.2 + this.col.b * 2, 1);
      s.heat = 1;
      k.glow.emit(s, k.time);
    }
    // light rides the front (pooled lights)
    for (let q = 0; q < 4; q++) {
      const a = Math.random() * Math.PI * 2;
      const r = half * (0.25 + 0.2 * q);
      k.flash(p.x + Math.cos(a) * r, this.y, p.z + Math.sin(a) * r, 4, 2.5, 600, r / v, this.col.r, this.col.g, this.col.b);
    }
    this.ctx.events.emit('toast', { text: '✨ The pollen cloud ignites' });
  }
}
