import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { reportError } from '../../core/debugOverlay';
import type { PaintLayer } from '../../fx/paint/PaintLayer';
import { PALETTE_IDS, paletteStyle, pickColor, type PaletteId } from '../../fx/paint/palettes';
import type { BlastTier } from '../../fx/blast/types';
import { TECH } from './config';
import { paintColorNear } from '../../fx/paint/hook';
import { TrafficPaint } from './TrafficPaint';

/**
 * T8-N05 · Paint mode: every blast / explosion in the game also splatters paint. Candidates from three events land
 * in a small list during the frame (`blast` > legacy `explosion` > D01 `damage.hit` explosion), the strongest of
 * each cluster paints once in update(). Hero ki blasts paint in the hero's aura colour.
 */

interface Cand {
  x: number; y: number; z: number; r: number; prio: number; tier: BlastTier | null; color: number; t: number; used: boolean;
}

export class PaintMode {
  on = false;
  palette: PaletteId = 'pastel';
  /** Painted blasts (stats). */
  painted = 0;
  private cands: Cand[] = [];
  private pool: Cand[] = [];
  /** Recent paints: x, z, r, t. */
  private recent = new Float32Array(16 * 4).fill(-1e9);
  private rHead = 0;
  private time = 0;
  private offs: (() => void)[] = [];
  /** Rainbow nuke hand-off (set by the feature). */
  onNuke: ((x: number, y: number, z: number) => void) | null = null;
  /** T8-N05-b: splats riding the R04 traffic cars. */
  readonly traffic: TrafficPaint;

  constructor(private ctx: GameContext) {
    this.traffic = new TrafficPaint(ctx);
  }

  get layer(): PaintLayer | null {
    return this.ctx.fx.paint ?? null;
  }

  get style(): number {
    return paletteStyle(this.palette);
  }

  /** A colour of the active palette. */
  pick(): number {
    return pickColor(this.palette, Math.random());
  }

  readonly picker = (): number => this.pick();

  init(): void {
    const ev = this.ctx.events;
    this.offs.push(
      ev.on('blast', (e) => {
        if (!this.on || e.source === 'replay') return;
        this.push(e.position, e.tier === 'nuke' ? 0 : TECH.tierR[e.tier] * Math.max(0.7, Math.min(1.6, e.radius / (e.tier === 'small' ? 6 : e.tier === 'medium' ? 14 : 45))), 3, e.tier, -1);
      }),
      ev.on('explosion', (e) => {
        if (!this.on || !(e.radius >= TECH.minRadius)) return;
        this.push(e.position, THREE.MathUtils.clamp(e.radius * TECH.legacyK, TECH.legacyMin, TECH.legacyMax), 2, null, -1);
      }),
      ev.on('damage.hit', (e) => {
        const i = e.input;
        if (!this.on || i.kind !== 'explosion' || !(i.radius >= TECH.minRadius) || e.surface === 'air') return;
        const src = i.source ?? '';
        const hero = src.startsWith('hero.');
        this.push(i.position, THREE.MathUtils.clamp(i.radius, TECH.legacyMin, TECH.legacyMax), hero ? 2.5 : 1, null, hero ? this.heroColor() : -1);
      }),
      ev.on('craters.added', (e) => {
        if (!this.on || e.kind !== 'crater') return;
        // the crater bowl gets a matching bloom (sampled after the bowl exists)
        this.layer?.blast({ x: e.position.x, y: e.position.y + 2, z: e.position.z, radius: e.radius * 1.3, color: this.lastColor, style: this.style, pick: null, people: false, walls: false, satellites: 0, delay: 0.05 });
      }),
      ev.on('damage.restored', (e) => {
        if (e.near) return;
        this.layer?.clear();
      }),
      ev.on('originShift', (e) => {
        for (const c of this.cands) {
          c.x -= e.delta.x;
          c.z -= e.delta.z;
        }
        const R = this.recent;
        for (let i = 0; i < 16; i++) {
          R[i * 4] -= e.delta.x;
          R[i * 4 + 1] -= e.delta.z;
        }
      }),
    );
  }

  private lastColor = 0xff7a6b;

  private heroColor(): number {
    const k = (this.ctx.hero as { kiColor?: readonly number[] } | undefined)?.kiColor;
    if (!k || k.length < 3) return this.pick();
    const f = (v: number) => Math.round(THREE.MathUtils.clamp(v > 1.001 ? v / 255 : v, 0, 1) * 255);
    return (f(k[0]) << 16) | (f(k[1]) << 8) | f(k[2]);
  }

  private push(p: THREE.Vector3, r: number, prio: number, tier: BlastTier | null, color: number): void {
    if (this.cands.length >= 32) return;
    const c = this.pool.pop() ?? ({} as Cand);
    c.x = p.x; c.y = p.y; c.z = p.z; c.r = r; c.prio = prio; c.tier = tier; c.color = color; c.t = this.time; c.used = false;
    this.cands.push(c);
  }

  update(dt: number): void {
    this.time += dt;
    if (!this.cands.length) return;
    try {
      // strongest first; others within dedupe of a chosen one are dropped
      this.cands.sort((a, b) => b.prio - a.prio || b.r - a.r);
      for (const c of this.cands) {
        if (this.isRecent(c)) continue;
        this.paint(c);
      }
    } catch (err) {
      reportError('[technicolor] paint mode failed', err);
    }
    for (const c of this.cands) this.pool.push(c);
    this.cands.length = 0;
  }

  private isRecent(c: Cand): boolean {
    const R = this.recent;
    for (let i = 0; i < 16; i++) {
      const j = i * 4;
      if (this.time - R[j + 3] > TECH.dedupeS) continue;
      const dx = c.x - R[j], dz = c.z - R[j + 1];
      const lim = Math.max(2, Math.max(c.r, R[j + 2]) * TECH.dedupeK);
      if (dx * dx + dz * dz < lim * lim) return true;
    }
    return false;
  }

  private remember(c: Cand): void {
    const j = this.rHead * 4;
    this.rHead = (this.rHead + 1) % 16;
    this.recent[j] = c.x;
    this.recent[j + 1] = c.z;
    this.recent[j + 2] = Math.max(c.r, c.tier === 'nuke' ? 3000 : 0);
    this.recent[j + 3] = this.time;
  }

  private paint(c: Cand): void {
    this.remember(c);
    this.painted++;
    if (c.tier === 'nuke') {
      this.onNuke?.(c.x, c.y, c.z);
      return;
    }
    const hinted = c.color >= 0 ? -1 : paintColorNear(c.x, c.z);
    const color = c.color >= 0 ? c.color : hinted >= 0 ? hinted : this.pick();
    this.lastColor = color;
    this.splatAt(c.x, c.y, c.z, c.r, color);
  }

  /** Paint a blast at (x, y, z) LOCAL with radius r (also used by paint weapons / commands, mode on or off). */
  splatAt(x: number, y: number, z: number, r: number, color: number, o?: { people?: boolean; sats?: number; delay?: number }): void {
    const L = this.layer;
    if (!L) return;
    const sats = o?.sats ?? TECH.satMin + Math.floor(Math.random() * (TECH.satMax - TECH.satMin + 1));
    L.blast({
      x, y, z, radius: r, color, style: this.style, pick: this.palette === 'ink' ? null : this.picker,
      people: o?.people !== false, satellites: sats, delay: o?.delay,
    });
    if (L.carNear(x, y, z, r * TECH.carK)) L.car(x, y, z, color, r > 10 ? 3 : 1, this.style);
    this.traffic.paint(x, y, z, Math.min(80, r * TECH.carK), color, this.style);
  }

  setPalette(p: string): boolean {
    if (!(PALETTE_IDS as readonly string[]).includes(p)) return false;
    this.palette = p as PaletteId;
    return true;
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.traffic.dispose();
  }
}
