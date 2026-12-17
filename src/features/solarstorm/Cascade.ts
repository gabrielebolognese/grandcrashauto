import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { CONFIG } from '../../config';
import { reportError } from '../../core/debugOverlay';
import { CELL, RAMP } from '../../fx/textures';
import { fxKit, groundAt } from '../meteors/util';
import { linesNear } from '../power/lines';
import { playerAt } from '../airstrikes/util';
import { SS } from './config';
import { blankHandoff } from '../../game/control/carPlayable';
import { transformerBang } from './sound';

/**
 * T4-N05 · Grid cascades: a "line" is an ordered chain of nodes (city street lamps / traffic lights, S05 town lamps,
 * S11 pylons, else poles along your road) and a front runs along it at 40–90 m/s: every node = a blue-white flash
 * (pooled fx light), a spark fountain, a bang, a D01 knock (lamp heads fall), lamp glass, every 4th an E03 arc to the
 * ground; then it stays dark (`lampDim`, read by the props night pass through a T4 hook) until the storm ends.
 * Two cascades in one district black it out: S05 towns through `towns.cutPower`, the city / open country as a sweep of
 * 400 m cells (3 s per cell, an `emp` event each for other lanes' lights). The end restores in the same sweep order.
 * Nodes are ABSOLUTE (floating-origin free); the dark grid is keyed by ABSOLUTE cells.
 */

const enum Kind {
  Lamp = 0,
  Town = 1,
  Pylon = 2,
  Pole = 3,
}

interface Front {
  /** ax, ay, az, kind, colour per node. */
  pts: Float64Array;
  times: Float64Array;
  n: number;
  next: number;
  t: number;
  district: string;
  label: string;
  pylon: boolean;
  done: boolean;
}

interface Dark {
  at: number;
  until: number;
}

const STRIDE = 5;
const _p = new THREE.Vector3();
const _g = new THREE.Vector3();
const _v = new THREE.Vector3();
const _me = new THREE.Vector3();

const rr = (a: number, b: number): number => a + Math.random() * (b - a);

/** Small-integer key (Smi: no boxing in Map lookups; wraps every 32768 cells = 524 km of 16 m cells). */
function cellKey(ix: number, iz: number): number {
  return (ix & 0x7fff) | ((iz & 0x7fff) << 15);
}

interface TownLike {
  key: string;
  dist: number;
  cut?: boolean;
  L: { cx: number; cz: number; radius: number; lamps: { x: number; y: number; z: number; gy: number; c: number }[]; style?: { lamp?: string } };
  site?: { name?: string };
}
interface TownsLike {
  nearest(): TownLike[];
  cutPower?(key: string, on: boolean, ax?: number, az?: number): boolean;
  cutKeys?(): string[];
}

export class Cascade {
  readonly fronts: Front[] = [];
  private readonly cells = new Map<number, Dark>();
  private readonly districts = new Map<number, Dark>();
  private readonly counts = new Map<string, number>();
  private readonly blacked = new Set<string>();
  private readonly townCuts: { key: string; x: number; z: number }[] = [];
  private readonly restores: { key: string; t: number }[] = [];
  /** Storm clock (game s). */
  clock = 0;
  private stallT = 0;
  private pylonBroken = false;
  private firstX = 0;
  private firstZ = 0;
  private hasFirst = false;
  readonly stats = { cascades: 0, nodes: 0, arcs: 0, blackouts: 0, towns: 0 };
  lastLine = '';

  constructor(private readonly ctx: GameContext) {}

  /** Lamps darkened anywhere (props night pass checks it first). */
  get live(): boolean {
    return this.cells.size > 0 || this.districts.size > 0;
  }

  /** Props night pass: 0 = this lamp is dead, 1 = lit (LOCAL x, z). */
  lampDim(x: number, z: number): number {
    const off = this.ctx.origin.offset;
    const ax = x + off.x, az = z + off.z;
    const now = this.clock;
    if (this.cells.size) {
      const e = this.cells.get(cellKey(Math.floor(ax / SS.cell), Math.floor(az / SS.cell)));
      if (e && now >= e.at && now < e.until) return e.until - now < 1.5 ? flick(ax, az, now) : 0;
    }
    if (this.districts.size) {
      const e = this.districts.get(cellKey(Math.floor(ax / SS.district), Math.floor(az / SS.district)));
      if (e && now >= e.at && now < e.until) {
        if (now - e.at < 1.2) return flick(ax, az, now * 1.7); // the violent flicker before it dies
        return e.until - now < 1.5 ? flick(ax, az, now) : 0;
      }
    }
    return 1;
  }

  // ─────────────────────────────── start ───────────────────────────────

  /** A cascade starting near a LOCAL point (default: around the player). Report text. */
  start(near?: THREE.Vector3, forceHere = false): string {
    if (this.fronts.filter((f) => !f.done).length >= SS.maxFronts) return 'error: three cascades already running';
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    if (!playerAt(ctx, _me)) _me.copy(ctx.engine.camera.position);
    const c = near ?? _me;
    const cx = c.x + off.x, cz = c.z + off.z;
    const yaw = this.yaw();
    const fwdX = Math.sin(yaw), fwdZ = Math.cos(yaw);
    // candidates (ABSOLUTE)
    const cand: number[] = [];
    const R = 750;
    try {
      const props = ctx.world.data?.props;
      if (props)
        for (let i = 0; i < props.length; i++) {
          const pr = props[i];
          if (pr.kind !== 'streetlight' && pr.kind !== 'trafficLight') continue;
          const ax = pr.p.x + off.x, az = pr.p.z + off.z;
          if ((ax - cx) ** 2 + (az - cz) ** 2 > R * R) continue;
          cand.push(ax, pr.p.y + (pr.kind === 'streetlight' ? 7.5 : 5), az, Kind.Lamp, -1);
        }
    } catch (err) {
      reportError('[solarstorm] city lamps', err);
    }
    const towns = ctx.features.towns as unknown as TownsLike | undefined;
    let townName = '';
    try {
      if (towns?.nearest)
        for (const t of towns.nearest()) {
          if ((t.L.cx - cx) ** 2 + (t.L.cz - cz) ** 2 > (R + t.L.radius) ** 2) continue;
          for (const l of t.L.lamps) {
            if ((l.x - cx) ** 2 + (l.z - cz) ** 2 > R * R) continue;
            cand.push(l.x, l.y, l.z, Kind.Town, t.L.style?.lamp === 'neon' ? (l.c ?? -1) : -1);
          }
          if (!townName) townName = t.site?.name ?? t.key;
        }
    } catch (err) {
      reportError('[solarstorm] town lamps', err);
    }
    let pts: number[] = [];
    let pylon = false;
    if (cand.length / STRIDE >= 6) pts = this.chain(cand, cx, cz, fwdX, fwdZ, forceHere);
    if (pts.length / STRIDE < 5) {
      pts = this.pylonChain(cx, cz);
      pylon = pts.length > 0;
    }
    if (pts.length / STRIDE < 4) {
      pts = this.poleChain(cx, cz, fwdX, fwdZ, forceHere);
      pylon = false;
    }
    const n = Math.min(SS.maxNodes, Math.floor(pts.length / STRIDE));
    if (n < 2) return 'error: no line to blow here';
    const f: Front = { pts: new Float64Array(pts.slice(0, n * STRIDE)), times: new Float64Array(n), n, next: 0, t: 0, district: '', label: '', pylon, done: false };
    const speed = rr(SS.speed[0], SS.speed[1]) * (pylon ? 2.5 : 1);
    let acc = 0;
    for (let i = 1; i < n; i++) {
      const dx = f.pts[i * STRIDE] - f.pts[(i - 1) * STRIDE], dz = f.pts[i * STRIDE + 2] - f.pts[(i - 1) * STRIDE + 2];
      acc += Math.sqrt(dx * dx + dz * dz) / speed;
      f.times[i] = acc;
    }
    const ex = f.pts[(n - 1) * STRIDE], ez = f.pts[(n - 1) * STRIDE + 2];
    const d = this.districtOf(ex, ez, towns);
    f.district = d.key;
    f.label = d.label || townName;
    // recycle finished fronts
    for (let i = this.fronts.length - 1; i >= 0; i--) if (this.fronts[i].done) this.fronts.splice(i, 1);
    this.fronts.push(f);
    this.stats.cascades++;
    if (!this.hasFirst) {
      this.hasFirst = true;
      this.firstX = f.pts[0];
      this.firstZ = f.pts[2];
    }
    const kind = pylon ? 'pylon line' : f.pts[3] === Kind.Town ? 'town street' : f.pts[3] === Kind.Lamp ? 'street' : 'pole line';
    this.lastLine = `${kind}, ${n} nodes, ${Math.round(speed)} m/s`;
    return `ok: a transformer cascade runs down the ${kind} (${n} nodes at ${Math.round(speed)} m/s${f.label ? `, ${f.label}` : ''})`;
  }

  private yaw(): number {
    try {
      const h = this.ctx.control.handoff(_hand);
      return h.yaw;
    } catch {
      return 0;
    }
  }

  /** Greedy chain through lamp candidates: starts ahead of the player and runs toward (then past) them. */
  private chain(c: number[], cx: number, cz: number, fx: number, fz: number, here: boolean): number[] {
    const N = c.length / STRIDE;
    const used = new Uint8Array(N);
    // start: 120–600 m away, favouring ahead along the road (or the nearest node when forced "here")
    let best = -1, bs = -1e9;
    for (let i = 0; i < N; i++) {
      const dx = c[i * STRIDE] - cx, dz = c[i * STRIDE + 2] - cz;
      const d = Math.sqrt(dx * dx + dz * dz);
      let s: number;
      if (here) s = d < 400 ? 300 - Math.abs(d - 160) + ((dx * fx + dz * fz) / Math.max(1, d)) * 120 : -1e6;
      else {
        if (d < SS.startR[0] || d > SS.startR[1]) continue;
        s = Math.abs((dx * fx + dz * fz) / Math.max(1, d)) * 200 - d * 0.1 + Math.random() * 120;
      }
      if (s > bs) {
        bs = s;
        best = i;
      }
    }
    if (best < 0) return [];
    const out: number[] = [];
    let cur = best;
    // initial direction: toward the player
    let dirX = cx - c[cur * STRIDE], dirZ = cz - c[cur * STRIDE + 2];
    let dl = Math.sqrt(dirX * dirX + dirZ * dirZ) || 1;
    dirX /= dl;
    dirZ /= dl;
    for (let step = 0; step < SS.maxNodes; step++) {
      used[cur] = 1;
      for (let k = 0; k < STRIDE; k++) out.push(c[cur * STRIDE + k]);
      const px = c[cur * STRIDE], pz = c[cur * STRIDE + 2];
      let nb = -1, ns = -1e9;
      for (let i = 0; i < N; i++) {
        if (used[i]) continue;
        const dx = c[i * STRIDE] - px, dz = c[i * STRIDE + 2] - pz;
        const d = Math.sqrt(dx * dx + dz * dz);
        if (d < SS.lampStep[0] || d > SS.lampStep[1]) continue;
        const dot = (dx * dirX + dz * dirZ) / d;
        if (dot < (step === 0 ? -0.3 : 0.35)) continue;
        const s = dot * 1.2 - d / SS.lampStep[1];
        if (s > ns) {
          ns = s;
          nb = i;
        }
      }
      if (nb < 0) break;
      const dx = c[nb * STRIDE] - px, dz = c[nb * STRIDE + 2] - pz;
      dl = Math.sqrt(dx * dx + dz * dz) || 1;
      dirX = dirX * 0.5 + (dx / dl) * 0.5;
      dirZ = dirZ * 0.5 + (dz / dl) * 0.5;
      dl = Math.sqrt(dirX * dirX + dirZ * dirZ) || 1;
      dirX /= dl;
      dirZ /= dl;
      cur = nb;
    }
    return out;
  }

  /** S11 pylon line within ~1.5 km: the pylons in order from the one nearest the point. */
  private pylonChain(cx: number, cz: number): number[] {
    let lines;
    try {
      lines = linesNear(cx, cz, 1);
    } catch {
      return [];
    }
    const L = lines[0];
    if (!L || L.d > 1500) return [];
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    const out: number[] = [];
    const k0 = L.k;
    const dir = Math.random() < 0.5 ? 1 : -1;
    for (let s = 0; s < SS.maxNodes; s++) {
      const k = k0 + dir * s;
      if (k < 0 || k > L.spans) break;
      const ax = L.ax + ((L.bx - L.ax) * k) / L.spans, az = L.az + ((L.bz - L.az) * k) / L.spans;
      const gy = groundAt(ctx, ax - off.x, az - off.z);
      out.push(ax, gy + 30, az, Kind.Pylon, -1);
    }
    return out;
  }

  /** No lamps, no pylons: a line of poles along the road you are on (both sides of you). */
  private poleChain(cx: number, cz: number, fx: number, fz: number, here: boolean): number[] {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    const out: number[] = [];
    const side = Math.random() < 0.5 ? 1 : -1;
    const sx = -fz * side * 9, sz = fx * side * 9;
    const start = here ? 160 : rr(250, 420);
    for (let i = 0; i < SS.maxNodes; i++) {
      const t = start - i * 34;
      const ax = cx + fx * t + sx, az = cz + fz * t + sz;
      const gy = groundAt(ctx, ax - off.x, az - off.z);
      out.push(ax, gy + 8, az, Kind.Pole, -1);
    }
    return out;
  }

  private districtOf(ax: number, az: number, towns: TownsLike | undefined): { key: string; label: string } {
    try {
      if (towns?.nearest)
        for (const t of towns.nearest()) if ((t.L.cx - ax) ** 2 + (t.L.cz - az) ** 2 < (t.L.radius * 1.3) ** 2) return { key: `town:${t.key}`, label: t.site?.name ?? t.key };
    } catch {
      /* no towns */
    }
    const B = CONFIG.world.cityBounds;
    if (ax > B.minX - 150 && ax < B.maxX + 150 && az > B.minZ - 150 && az < B.maxZ + 150) return { key: 'city', label: 'the city' };
    return { key: `cell:${Math.floor(ax / 1500)},${Math.floor(az / 1500)}`, label: '' };
  }

  // ─────────────────────────────── run ───────────────────────────────

  update(dt: number): void {
    this.clock += dt;
    this.stallT -= dt;
    let events = 0;
    for (let i = 0; i < this.fronts.length; i++) {
      const f = this.fronts[i];
      if (f.done) continue;
      f.t += dt;
      while (f.next < f.n && f.times[f.next] <= f.t && events < SS.maxEventsPerFrame) {
        this.fire(f, f.next);
        f.next++;
        events++;
      }
      if (f.next >= f.n) {
        f.done = true;
        this.finish(f);
      }
    }
    // scheduled restores (towns)
    for (let i = this.restores.length - 1; i >= 0; i--) {
      const r = this.restores[i];
      if (this.clock < r.t) continue;
      this.restores.splice(i, 1);
      try {
        (this.ctx.features.towns as unknown as TownsLike | undefined)?.cutPower?.(r.key, false);
      } catch {
        /* town gone */
      }
    }
    // expired dark entries
    if (this.restoring && this.clock > this.restoreEnd) {
      this.cells.clear();
      this.districts.clear();
      this.restoring = false;
    }
  }

  private fire(f: Front, i: number): void {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    const P = f.pts;
    const ax = P[i * STRIDE], ay = P[i * STRIDE + 1], az = P[i * STRIDE + 2];
    const kind = P[i * STRIDE + 3] as Kind;
    const col = P[i * STRIDE + 4];
    const x = ax - off.x, z = az - off.z;
    _p.set(x, ay, z);
    // colour: blue-white, or the neon tube's own colour bursting
    let r = 0.55, g = 0.78, b = 1;
    if (col >= 0) {
      r = ((col >> 16) & 255) / 255;
      g = ((col >> 8) & 255) / 255;
      b = (col & 255) / 255;
    }
    const big = kind === Kind.Pylon;
    const kit = fxKit(ctx);
    if (kit) {
      try {
        kit.flash(x, ay, z, big ? 14 : 7, big ? 0.5 : 0.3, big ? 160 : 70, 0, r, g, b);
      } catch {
        /* no light pool */
      }
      const s = kit.s;
      // the blue fireball
      s.reset();
      s.x = x;
      s.y = ay;
      s.z = z;
      s.life = big ? 0.55 : 0.35;
      s.size0 = big ? 9 : 4;
      s.size1 = big ? 16 : 7;
      s.cell = CELL.GLOW;
      s.ramp = RAMP.FLASH;
      s.tint(r, g, b, 1);
      kit.glow.emit(s, kit.time);
      // spark fountain
      const n = big ? 26 : 14;
      for (let k = 0; k < n; k++) {
        s.reset();
        s.x = x;
        s.y = ay;
        s.z = z;
        const a = Math.random() * Math.PI * 2, sp = rr(4, big ? 22 : 13);
        s.vx = Math.cos(a) * sp;
        s.vz = Math.sin(a) * sp;
        s.vy = rr(-2, big ? 16 : 9);
        s.ay = -9.8;
        s.drag = 0.6;
        s.life = rr(0.5, 1.4);
        s.size0 = rr(0.15, 0.3);
        s.size1 = 0.05;
        s.cell = CELL.SPARK;
        s.ramp = RAMP.SPARK;
        s.tint(0.7 + r * 0.3, 0.8 + g * 0.2, 1, 1);
        kit.glow.emit(s, kit.time);
      }
      // a puff of smoke from the burnt transformer
      s.reset();
      s.x = x;
      s.y = ay;
      s.z = z;
      s.vy = 2;
      s.life = 2.5;
      s.size0 = 1.5;
      s.size1 = big ? 10 : 5;
      s.cell = CELL.SMOKE_A;
      s.ramp = RAMP.SMOKE_DARK;
      s.tint(0.5, 0.5, 0.55, 0.7);
      kit.main.emit(s, kit.time);
    } else ctx.fx.sparks(_p, _g.set(0, 1, 0), 1);
    transformerBang(ctx, _p, big);
    // the lamp head falls / the pole leans
    try {
      ctx.damage?.apply({ position: _p, radius: big ? 6 : 2.5, impulse: big ? 10 : 6, damage: big ? 900 : 320, kind: 'impact', source: 'solarstorm.grid', sourceRef: this });
    } catch {
      /* no D01 */
    }
    // lamp glass / neon tubes burst
    if (kind !== Kind.Pylon && (col >= 0 || i % 3 === 0)) {
      const tint = col >= 0 ? col : 0xcfe4ff;
      _v.set(rr(-3, 3), rr(1, 5), rr(-3, 3));
      try {
        ctx.glass?.shardBurst(_p, col >= 0 ? 2.2 : 1.2, tint, _v.clone());
      } catch {
        /* no D06 */
      }
    }
    // every 4th: an arc down from the wire to the ground (E03)
    if (i % 4 === 3) {
      const ss = ctx.features.stormstrike;
      if (ss) {
        try {
          const gx = x + rr(-5, 5), gz = z + rr(-5, 5);
          _g.set(gx, groundAt(ctx, gx, gz), gz);
          if (ss.strike({ from: _p.clone(), to: _g.clone(), source: 'solarstorm', warn: false })) this.stats.arcs++;
        } catch (err) {
          reportError('[solarstorm] arc', err);
        }
      }
    }
    // it stays dark
    this.markDark(ax, az, SS.darkR);
    this.stats.nodes++;
    // the player's car nearby stalls (a 1.5 s field: it coasts and restarts)
    if (this.stallT <= 0 && ctx.game.mode === 'car' && playerAt(ctx, _me)) {
      const dx = _me.x - x, dz = _me.z - z;
      if (dx * dx + dz * dz < SS.stallR * SS.stallR) {
        this.stallT = 4;
        try {
          ctx.vehicle.stall?.(SS.stallS);
        } catch {
          /* no stall */
        }
        ctx.events.emit('vibrate', { pattern: [20, 30, 20] });
      }
    }
    if (i === 0) ctx.cameraRig.shake(0.06, 0.4);
  }

  private markDark(ax: number, az: number, r: number): void {
    const C = SS.cell;
    const i0 = Math.floor((ax - r) / C), i1 = Math.floor((ax + r) / C);
    const j0 = Math.floor((az - r) / C), j1 = Math.floor((az + r) / C);
    for (let i = i0; i <= i1; i++)
      for (let j = j0; j <= j1; j++) {
        const k = cellKey(i, j);
        const e = this.cells.get(k);
        if (e) {
          e.at = Math.min(e.at, this.clock);
          e.until = Infinity;
        } else this.cells.set(k, { at: this.clock, until: Infinity });
      }
  }

  /** A front reached its end: the pylon line drags a real one down; the district's count may black it out. */
  private finish(f: Front): void {
    const ctx = this.ctx;
    const ex = f.pts[(f.n - 1) * STRIDE], ez = f.pts[(f.n - 1) * STRIDE + 2];
    if (f.pylon && !this.pylonBroken) {
      this.pylonBroken = true;
      const pw = ctx.features.power as unknown as { breakNearest?(w: 'pylon'): string; breakPylonCmd?(): string } | undefined;
      try {
        if (pw?.breakPylonCmd) pw.breakPylonCmd();
        else pw?.breakNearest?.('pylon');
      } catch (err) {
        reportError('[solarstorm] pylon', err);
      }
    }
    const c = (this.counts.get(f.district) ?? 0) + 1;
    this.counts.set(f.district, c);
    if (c >= SS.blackoutAfter && !this.blacked.has(f.district)) this.blackout(f.district, ex, ez, f.label);
  }

  /** The district goes dark in a sweep from (ax, az) ABSOLUTE. */
  blackout(key: string, ax: number, az: number, label: string): void {
    const ctx = this.ctx;
    this.blacked.add(key);
    this.stats.blackouts++;
    if (key.startsWith('town:')) {
      const tk = key.slice(5);
      const towns = ctx.features.towns as unknown as TownsLike | undefined;
      const already = towns?.cutKeys?.().includes(tk) ?? false;
      if (!already && towns?.cutPower?.(tk, true, ax, az)) {
        this.townCuts.push({ key: tk, x: ax, z: az });
        this.stats.towns++;
      }
      ctx.events.emit('toast', { text: `⚡ The grid fails · ${label || 'the town'} goes dark street by street`, ms: 2800 });
      return;
    }
    let minX: number, maxX: number, minZ: number, maxZ: number;
    if (key === 'city') {
      const B = CONFIG.world.cityBounds;
      minX = B.minX - 100;
      maxX = B.maxX + 100;
      minZ = B.minZ - 100;
      maxZ = B.maxZ + 100;
    } else {
      minX = ax - 700;
      maxX = ax + 700;
      minZ = az - 700;
      maxZ = az + 700;
    }
    const D = SS.district;
    const off = ctx.origin.offset;
    const i0 = Math.floor(minX / D), i1 = Math.floor(maxX / D), j0 = Math.floor(minZ / D), j1 = Math.floor(maxZ / D);
    const ci = Math.floor(ax / D), cj = Math.floor(az / D);
    for (let i = i0; i <= i1; i++)
      for (let j = j0; j <= j1; j++) {
        const rank = Math.max(Math.abs(i - ci), Math.abs(j - cj));
        const at = this.clock + rank * SS.sweepS;
        const k = cellKey(i, j);
        if (!this.districts.has(k)) this.districts.set(k, { at, until: Infinity });
        _p.set((i + 0.5) * D - off.x, 0, (j + 0.5) * D - off.z);
        ctx.events.emit('emp', { position: _p.clone(), radius: D * 0.71, seconds: Math.max(30, this.remaining) });
      }
    ctx.events.emit('toast', { text: `⚡ The grid fails · ${label || 'the district'} goes dark block by block`, ms: 2800 });
  }

  /** Seconds the storm has left (SolarStorm writes it: emp events carry it). */
  remaining = 120;
  private restoring = false;
  private restoreEnd = 0;

  /** The storm ends: lights come back in the order they died (town by town), over ≤ `span` s. */
  restore(span = 24): void {
    const now = this.clock;
    let first = Infinity, last = 0;
    for (const e of this.cells.values()) {
      first = Math.min(first, e.at);
      last = Math.max(last, e.at);
    }
    for (const e of this.districts.values()) {
      first = Math.min(first, e.at);
      last = Math.max(last, e.at);
    }
    const k = last > first ? (span - 4) / (last - first) : 0;
    for (const e of this.cells.values()) e.until = now + 3 + (e.at - first) * k;
    for (const e of this.districts.values()) e.until = now + 3 + (e.at - first) * k;
    this.restoring = true;
    this.restoreEnd = now + span + 2;
    for (let i = 0; i < this.townCuts.length; i++) {
      const t = this.townCuts[i];
      const dx = t.x - this.firstX, dz = t.z - this.firstZ;
      this.restores.push({ key: t.key, t: now + 3 + Math.min(span - 3, Math.sqrt(dx * dx + dz * dz) / 400) + i * 2 });
    }
    this.townCuts.length = 0;
    for (const f of this.fronts) f.done = true;
  }

  /** Everything back on now. */
  clear(): void {
    for (const t of this.townCuts) {
      try {
        (this.ctx.features.towns as unknown as TownsLike | undefined)?.cutPower?.(t.key, false);
      } catch {
        /* gone */
      }
    }
    for (const r of this.restores) {
      try {
        (this.ctx.features.towns as unknown as TownsLike | undefined)?.cutPower?.(r.key, false);
      } catch {
        /* gone */
      }
    }
    this.townCuts.length = 0;
    this.restores.length = 0;
    this.cells.clear();
    this.districts.clear();
    this.counts.clear();
    this.blacked.clear();
    this.fronts.length = 0;
    this.restoring = false;
    this.pylonBroken = false;
    this.hasFirst = false;
  }

  /** Live fronts (≤ 3). */
  get running(): number {
    let n = 0;
    for (const f of this.fronts) if (!f.done) n++;
    return n;
  }

  get darkCells(): number {
    return this.cells.size + this.districts.size;
  }
}

const _hand = blankHandoff();

/** Stutter on / off (lamps dying or coming back): deterministic per lamp, fast. */
function flick(ax: number, az: number, t: number): number {
  return Math.sin(ax * 0.31 + az * 0.17 + t * 23) > 0.1 ? 0.9 : 0.05;
}
