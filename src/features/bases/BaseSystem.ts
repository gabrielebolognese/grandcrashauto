import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { leakWatch } from '../../core/leakWatch';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { CELL, airportCellKnown, airportSiteAtCell, airportSiteById, airportsNear } from '../airports/gen';
import { headingOfYaw } from '../../world/gen/airportSite';
import { Base } from './Base';
import { BASES } from './config';
import { CookOff } from './cookoff';
import { baseLayout, type BaseLayout } from './gen';
import { Kit } from './kit';
import { SamBattery } from './sam';
import { BaseFar } from './far';
import type { WeaponTarget } from '../weapons/types';
import { len2 } from '../../core/math';

/**
 * S09 · the bases system: every S02 `military` airport is a base. A base loads when its airport renders
 * (`airports.loaded`, ≤ 12 km) and unloads with it; the layout is pure (gen.ts). Known bases (for the Teleport menu /
 * map pins / `bases`) come from the airport lattice cells already placed around the focus (memo hits only).
 * F / INTERACT / the TAKE THE TANK button next to a parked base tank climbs into it (V04 `heavy.tank`).
 */
export class BaseSystem implements FeatureSystem {
  readonly name = 'bases';
  kit: Kit | null = null;
  readonly cook: CookOff;
  readonly sam: SamBattery;
  readonly far: BaseFar;
  private readonly hiddenFar = (id: string): boolean => !!this.bases.get(id)?.isBuilt;
  private warnT = -99;
  readonly bases = new Map<string, Base>();
  readonly known = new Map<string, BaseLayout>();
  private offs: (() => void)[] = [];
  private scanT = 0;
  private candT = 0;
  private realT = 0;
  private slowUntil = -1;
  /** The parked base tank next to you (F / the button climbs in). */
  candidate: unknown = null;
  /** `tank at`: board the tank you were put next to, then aim at the ammo dump. */
  private pending: { until: number; id: string; aim: { x: number; z: number } | null } | null = null;
  readonly focusAbs = { x: 0, z: 0 };

  constructor(private ctx: GameContext) {
    this.cook = new CookOff(ctx);
    this.sam = new SamBattery(ctx);
    this.far = new BaseFar(ctx);
    ctx.ui.addButton({
      id: 'bases.board', slot: 'context', label: 'TAKE THE TANK', icon: '🛡️', modes: ['car', 'foot'], priority: 6,
      visible: () => !!this.candidate,
      onPress: () => void this.boardFrom('button'),
    });
  }

  init(): void {
    const ctx = this.ctx;
    this.cook.init();
    this.far.init();
    this.offs.push(
      ctx.events.on('airports.loaded', (e) => {
        if (e.kind === 'military') this.load(e.id);
      }),
      ctx.events.on('airports.unloaded', (e) => this.unload(e.id)),
      // S09-b: blasts blow fence panels away; a D01 restore around a base puts its fence back up
      ctx.events.on('damage.hit', (e) => {
        const k = e.input.kind;
        if ((k !== 'explosion' && k !== 'shake' && k !== 'crush') || e.input.radius < 2 || !this.bases.size) return;
        for (const b of this.bases.values()) if (b.dist < 4000) b.fence?.blast(e.input.position, e.input.radius * 1.1);
      }),
      ctx.events.on('damage.restored', (e) => {
        if (!this.bases.size) return;
        const o = ctx.origin.offset;
        for (const b of this.bases.values()) {
          if (!b.fence) continue;
          if (e.near && e.radius !== undefined && len2(e.near.x + o.x - b.L.ax, e.near.z + o.z - b.L.az) > e.radius + 2000) continue;
          b.fence.restore();
        }
      }),
    );
    // F in a car next to a parked base tank (chained in front of the S04 showroom door hook)
    const prev = ctx.carInteract;
    ctx.carInteract = () => this.boardFrom('car') || (prev ? prev() : false);
  }

  private quality(): { tanks: number; radars: number } {
    const lv = this.ctx.quality.level;
    const low = lv === 'low' || this.ctx.quality.isMobile;
    return { tanks: low ? BASES.tanks.low : lv === 'high' ? BASES.tanks.high : BASES.tanks.medium, radars: low ? BASES.radars.low : lv === 'high' ? BASES.radars.high : BASES.radars.medium };
  }

  layoutOf(id: string): BaseLayout | null {
    const k = this.known.get(id);
    if (k) return k;
    const s = airportSiteById(id);
    if (!s || s.kind !== 'military') return null;
    const L = baseLayout(s);
    this.known.set(id, L);
    return L;
  }

  private load(id: string): void {
    if (this.bases.has(id)) return;
    const L = this.layoutOf(id);
    if (!L) return;
    this.kit ??= new Kit(this.ctx);
    const b = new Base(
      this.ctx, this.kit, this.cook, L, () => this.quality(),
      (base, p) => this.onFinal(base, p),
      (base) => this.ctx.events.emit('toast', { text: `🚨 ${base.L.name} is on alert: the air-defence turrets swing onto you`, ms: 2600 }),
      this.sam,
      (base, t) => this.onLaunch(base, t),
    );
    leakWatch.track(b, 'bases.base');
    this.bases.set(id, b);
    const g = b.build();
    this.ctx.tasks.enqueue('bases', () => {
      try {
        return !!g.next().done;
      } catch (err) {
        reportError('[bases] build failed', err);
        return true;
      }
    });
    this.ctx.events.emit('bases.loaded', { id, name: L.name });
  }

  private unload(id: string): void {
    const b = this.bases.get(id);
    if (!b) return;
    b.dispose();
    leakWatch.released(b);
    this.bases.delete(id);
  }

  private onFinal(b: Base, p: THREE.Vector3): void {
    const f = this.ctx.control.active.focus;
    const S = BASES.slow;
    if (f && f.distanceTo(p) < S.slowRange) {
      this.ctx.game.holdTimeScale('bases', S.scale);
      this.slowUntil = this.realT + S.seconds;
    }
    this.ctx.events.emit('toast', { text: `☢️ ${b.L.name}: the ammo dump went up, the shock ring flattens the watchtowers`, ms: 3000 });
    this.ctx.events.emit('bases.cookoff', { base: b.L.id, phase: 'final' });
  }

  /** S09-b: a turret launched (toast when it is at you, throttled; event for audio / director / map). */
  private onLaunch(b: Base, t: WeaponTarget): void {
    const you = t.key === 'player';
    this.ctx.events.emit('bases.sam', { base: b.L.id, target: you ? 'player' : t.label });
    if (!you || this.realT - this.warnT < BASES.turret.warnEvery) return;
    this.warnT = this.realT;
    const jet = (this.ctx.game.mode as string) === 'plane';
    this.ctx.events.emit('toast', { text: `🚀 SAM LAUNCH · ${b.L.name}${jet ? ': pop flares (H) and break hard!' : ': incoming, get under cover!'}`, ms: 2400 });
  }

  /** Climb into the parked base tank next to you. */
  boardFrom(_from: 'car' | 'foot' | 'button'): boolean {
    if (!this.candidate) return false;
    this.candidate = null;
    // (the switch itself is synchronous: control.become resolves an already-made report)
    void this.ctx.control.become('heavy.tank').then((r) => {
      if (r.startsWith('error')) this.ctx.events.emit('toast', { text: r.replace(/^error:\s*/, '⚠️ '), ms: 2200 });
    });
    return true;
  }

  private findCandidate(p: THREE.Vector3, r: number): unknown {
    for (const b of this.bases.values()) {
      if (b.dist > 2500) continue;
      const h = b.parkedTankNear(p, r);
      if (h) return h;
    }
    return null;
  }

  nearestBase(): Base | null {
    let best: Base | null = null;
    for (const b of this.bases.values()) if (!best || b.dist < best.dist) best = b;
    return best;
  }

  /** Known bases nearest first; `search` places the airport cells within 40 km on demand (commands only). */
  list(search: boolean): { L: BaseLayout; dist: number; base: Base | null }[] {
    const f = this.focusAbs;
    if (search) {
      try {
        for (const a of airportsNear(f.x, f.z, 32000)) if (a.type === 'military') this.layoutOf(a.id);
      } catch (err) {
        reportError('[bases] search', err);
      }
    }
    const out: { L: BaseLayout; dist: number; base: Base | null }[] = [];
    for (const L of this.known.values()) {
      const dx = L.ax - f.x, dz = L.az - f.z;
      out.push({ L, dist: Math.sqrt(dx * dx + dz * dz), base: this.bases.get(L.id) ?? null });
    }
    out.sort((a, b) => a.dist - b.dist);
    return out;
  }

  /** `tank at`: teleport next to the tank parked nearest the gate, climb in when it is there, aim at the ammo dump. */
  tankAt(L: BaseLayout): string {
    const t = L.tanks[0];
    if (!t) return 'error: that base has no tank park';
    // 9 m to the tank's right, same heading
    const rx = -Math.cos(t.yaw), rz = Math.sin(t.yaw);
    const x = t.ax + rx * 9, z = t.az + rz * 9;
    const r = this.ctx.commands.exec(`teleport at ${Math.round(x)} ${Math.round(z)} heading ${Math.round(headingOfYaw(t.yaw))}`);
    if (r.startsWith('error')) return r;
    const d = L.dumps[0];
    this.pending = { until: this.realT + 15, id: L.id, aim: d ? { x: d.ax, z: d.az } : null };
    return `🛡️ ${L.name}: at the tank park by the gate, climbing into a parked battle tank (its turret swings onto the ammo dump ${d ? `${Math.round(len2(d.ax - t.ax, d.az - t.az))} m away` : ''})`;
  }

  update(dt: number): void {
    const ctx = this.ctx;
    const f = ctx.control.active.focus;
    const o = ctx.origin.offset;
    if (f) {
      this.focusAbs.x = f.x + o.x;
      this.focusAbs.z = f.z + o.z;
    }
    const fx = this.focusAbs.x, fz = this.focusAbs.z;
    for (const b of this.bases.values()) {
      const dx = b.L.ax - fx, dz = b.L.az - fz;
      b.dist = Math.sqrt(dx * dx + dz * dz);
      b.update(dt, fx, fz);
    }
    this.cook.update(dt);
    // the parked tank next to you (4 Hz)
    this.candT -= dt;
    if (this.candT <= 0) {
      this.candT = 0.25;
      const mode = ctx.game.mode as string;
      const ok = f && (mode === 'car' || mode === 'foot') && this.bases.size > 0;
      this.candidate = ok ? this.findCandidate(f!, 12) : null;
    }
    if (this.pending) this.stepPending(f);
    this.far.update(dt, this.known, this.hiddenFar, fx, fz);
    // known bases (Teleport menu, map pins): the airport cells placed around you (memo hits only)
    this.scanT -= dt;
    if (this.scanT <= 0) {
      this.scanT = 3;
      this.scanKnown(fx, fz);
    }
  }

  uiUpdate(realDt: number): void {
    this.realT += realDt;
    if (this.slowUntil >= 0 && this.realT >= this.slowUntil) {
      this.slowUntil = -1;
      this.ctx.game.holdTimeScale('bases', null);
    }
  }

  private stepPending(f: THREE.Vector3 | null): void {
    const p = this.pending!;
    if (this.realT > p.until) {
      this.pending = null;
      return;
    }
    const b = this.bases.get(p.id);
    if (!b || !f) return;
    b.spawnTanksNow();
    if (!b.parkedTankNear(f, 16)) return;
    this.pending = null;
    this.candidate = b.parkedTankNear(f, 16);
    if (!this.boardFrom('button')) return;
    if (p.aim) {
      try {
        this.ctx.commands.exec(`machine aim ${Math.round(p.aim.x)} ${Math.round(p.aim.z)}`);
      } catch {
        /* heavy */
      }
    }
  }

  private scanKnown(fx: number, fz: number): void {
    const R = 30000;
    const i0 = Math.floor((fx - R) / CELL), i1 = Math.floor((fx + R) / CELL);
    const j0 = Math.floor((fz - R) / CELL), j1 = Math.floor((fz + R) / CELL);
    for (let j = j0; j <= j1; j++)
      for (let i = i0; i <= i1; i++) {
        if (!airportCellKnown(i, j)) continue;
        const s = airportSiteAtCell(i, j);
        if (s && s.kind === 'military' && !this.known.has(s.id)) this.known.set(s.id, baseLayout(s));
      }
    if (this.known.size > 64) {
      // keep the nearest 48
      const all = [...this.known.values()].sort((a, b) => (a.ax - fx) ** 2 + (a.az - fz) ** 2 - ((b.ax - fx) ** 2 + (b.az - fz) ** 2));
      for (const L of all.slice(48)) if (!this.bases.has(L.id)) this.known.delete(L.id);
    }
  }

  reset(b?: Base): number {
    const list = b ? [b] : [...this.bases.values()];
    for (const x of list) x.reset();
    return list.length;
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    for (const b of this.bases.values()) b.dispose();
    this.bases.clear();
    this.cook.dispose();
    this.far.dispose();
    this.kit?.dispose();
    this.kit = null;
    if (this.slowUntil >= 0) this.ctx.game.holdTimeScale('bases', null);
  }
}
