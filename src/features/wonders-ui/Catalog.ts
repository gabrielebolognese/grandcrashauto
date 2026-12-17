import type { GameContext } from '../../game/contracts';
import type { TaskHandle } from '../../core/Tasks';
import { registry, type PlaceDef } from '../../game/registry';
import { len2 } from '../../core/math';
import { newInfo, sampleTerrain } from '../../terrain/gen/height';
import { GIANT_NAMES } from '../../terrain/giants/Giants';
import { ARCH, KIND_ICON, KIND_LABEL, MONOLITHS, PYRAMID, RINGWALL, SENTINEL, kindOf } from '../wonders/gen';

/**
 * G12 · The wonder catalog: every landmark worth a horizon label, merged from S01's wonder sites (exact centres and
 * heights, nearest 40 km of the settled lattice), W04's giants (`terrain.giants.list`) and the registry places of the
 * big categories (islands, airports, towns, sites, towers). ABSOLUTE coordinates (no floating-origin work). Rebuilt
 * every `refreshS` (allocations only there); entries are reused across refreshes so seen / label state stays.
 */

export interface WonderEntry {
  /** Place id (teleport / map / god menu): 'wonder-arch-3_4', 'giant.k2', 'airport-…'. */
  id: string;
  name: string;
  icon: string;
  /** 'arch' | 'pyramid' | 'sentinel' | 'tether' | 'ringwall' | 'monoliths' | 'giant' | a place category. */
  kind: string;
  /** Human kind ("Stone arch", "Giant mushroom", "Airport"). */
  kindLabel: string;
  /** ABSOLUTE base centre (ay = scene Y, which never shifts). */
  ax: number;
  ay: number;
  az: number;
  /** Height above the base (m): label anchor, jet altitude, postcard framing. */
  height: number;
  /** Words for `fly jumbo target …` / `target …`. */
  target: string;
  /** Distance (m) and bearing (deg, 0 = north) from the focus at the last refresh. */
  d: number;
  bearing: number;
  /** 'intact' / 'falling' / 'fallen' / '3 of 36 sections down'… ('' when unknown). */
  state: string;
  /** True for S01 wonders + giants (the god menu's Wonders group). */
  wonder: boolean;
  // ── runtime (Labels) ──
  /** Last refresh stamp that listed it. */
  stamp: number;
  /** Real seconds of "within seen range and on screen". */
  seenAcc: number;
  /** Real time it was last picked by the label scan (-1e9 = never). */
  lookT: number;
  /** Label anchor height above the base (m). */
  labelH: number;
  /** Labels: last terrain-occlusion result and its real time (-1e9 = never). */
  occ: boolean;
  occT: number;
}

const S01_HEIGHT: Record<string, number> = {
  arch: ARCH.apex, pyramid: PYRAMID.height, sentinel: SENTINEL.height, tether: 12000, ringwall: RINGWALL.height, monoliths: MONOLITHS.maxH,
};
const CAT_HEIGHT: Record<string, number> = { island: 160, airport: 40, city: 90, site: 80, tower: 160 };
const CAT_LABEL: Record<string, string> = { island: 'Island', airport: 'Airport', city: 'Town', site: 'Site', tower: 'Tower' };
const CATS = new Set(Object.keys(CAT_HEIGHT));
/** Sources whose places G12 drops anyway (it reads wonders / giants / landmarks directly): never asked. T3 hook (W05): landmarks. */
const SKIP_SOURCES = new Set(['wonders', 'giants', 'flatworld', 'landmarks']);
/** A place-source call slower than this (ms) backs off and leaves a breather before the next one. */
const SLOW_SOURCE_MS = 60;
/** No place sweep for this long after a warp / an arrival's streaming ends, or a jump (ms). */
const JUMP_HOLD_MS = 3000;
/** ASK-T1-mxr31erj: until this long after an arrival (ms) the sweep makes at most one real call per SLOW_STEP_MS. */
const SLOW_WINDOW_MS = 10000;
const SLOW_STEP_MS = 500;
/** ASK-T1-mxrd93ev: terrain samples (new places without a height) per rebuild slice. */
const PLACES_PER_STEP = 4;
const GIANT_ICON: Record<string, string> = { titanTree: '🌳', neonTitan: '🌠', parasol: '🍄', colossus: '💎', ribGiant: '💀', sentinel: '🗿', berg: '🧊', monolith: '⬛' };

export const bearingOf = (dx: number, dz: number) => Math.round(((Math.atan2(dx, -dz) * 180) / Math.PI + 360) % 360);
const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
export const compassOf = (deg: number) => COMPASS[Math.round(((deg % 360) + 360) % 360 / 45) % 8];
export const kmText = (m: number) => (m >= 10000 ? `${Math.round(m / 1000)} km` : m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m)} m`);

export class Catalog {
  /** Every known entry by id. */
  readonly byId = new Map<string, WonderEntry>();
  /** Nearest first (rebuilt by refresh()). */
  list: WonderEntry[] = [];
  private stamp = 0;
  private placesT = -1e9;
  private placeCache: readonly PlaceDef[] = [];
  /** Bumped when the list changes (the god menu card cache keys on it). */
  version = 0;

  constructor(private readonly ctx: GameContext) {}

  focusAbs(out: { x: number; z: number }): { x: number; z: number } {
    const ctx = this.ctx;
    const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
    out.x = f.x + ctx.origin.offset.x;
    out.z = f.z + ctx.origin.offset.z;
    return out;
  }

  private readonly f = { x: 0, z: 0 };
  private readonly tinfo = newInfo();
  private sweepI = -1;
  private lastFx = NaN;
  private lastFz = NaN;
  private giantHold = 0;
  private sweepOut: PlaceDef[] = [];
  private readonly sweepSeen = new Set<string>();
  /** Slowest place provider seen by the sweep (agent state: a slow provider is its owner's hitch, not G12's). */
  slowName = '';
  slowMs = 0;

  // ── ASK-T1-mxr2b6jk: per place source (index = registry.placeSource i) ──
  /** Its last list (reused while it backs off / is skipped). */
  private srcList: (readonly PlaceDef[] | undefined)[] = [];
  /** performance.now() before which it is not asked again (a slow call backs off: ms × 30, 6..60 s). */
  private srcNext: number[] = [];
  /** Real sweeps in a row it listed none of the big categories (≥ 2 → asked every 8th sweep / after a jump). */
  private srcEmpty: number[] = [];
  private sweepN = 0;
  /** This sweep asks every source (the first sweep after a jump). */
  private sweepFull = true;
  /** No sweep step before this (after a jump: 6 s; after a slow call: a breather so cold calls never chain). */
  private waitUntil = 0;
  private readonly pf = { x: 0, z: 0 };
  private pfX = NaN;
  private pfZ = NaN;
  private jumped = false;
  /** ASK-T1-mxr31erj: performance.now() of the last frame a warp / an arrival was on (or of the last jump). */
  private calmAt = -1e9;
  /** No real call before this inside the slow window after an arrival. */
  private nextCallAt = 0;

  /**
   * Per frame: at most ONE real place-source call (the fixed list or one provider), a sweep every 6 s. All providers in
   * one frame (`registry.places`) was a ~0.9 s phone hitch. Z09-e (T1's GPU teleport run): right after a jump every
   * provider redoes its cold regional search (1–3.7 s frames), so: no sweep while the arrival streams
   * (`ctx.streaming.quiet`) nor for 6 s after a jump; a slow source backs off (its last list stands in) and leaves a
   * breather before the next call; sources whose places G12 drops are never asked; sources that list none of the big
   * categories are asked every 8th sweep (and in the first sweep after a jump). `force` (sweepAll) skips the holds.
   * ASK-T1-mxr31erj: also paused while the teleport is busy; 3 s hold after it, then one real call per 0.5 s until
   * 10 s after the arrival.
   */
  pumpPlaces(force = false): void {
    const now = performance.now();
    const ctx = this.ctx;
    // jump detection: the focus moved > 500 m in one frame (teleport, warp, become far away)
    const f = this.focusAbs(this.pf);
    if (Number.isFinite(this.pfX) && len2(f.x - this.pfX, f.z - this.pfZ) > 500) this.jumped = true;
    this.pfX = f.x;
    this.pfZ = f.z;
    if (!force) {
      // ASK-T1-mxr31erj: nothing while the warp is up (cover, stream, reveal) nor while the arrival streams: the holds
      // count from the end of it (a cold provider call under the warp was a 1–4 s frame)
      if (ctx.streaming?.quiet || ctx.features.teleport?.busy) {
        this.calmAt = now;
        return;
      }
      if (this.jumped) {
        this.jumped = false;
        this.calmAt = Math.max(this.calmAt, now); // a jump without a warp (become far away, map cut…)
        this.sweepFull = true;
        this.sweepI = -1; // a running sweep restarts from the new place, after the hold
        this.placesT = -1e9;
      }
      if (now < this.calmAt + JUMP_HOLD_MS || now < this.waitUntil) return;
      if (now < this.calmAt + SLOW_WINDOW_MS && now < this.nextCallAt) return;
    }
    if (this.sweepI < 0) {
      if (now - this.placesT < 6000 && !force) return;
      this.sweepI = 0;
      this.sweepN++;
      this.sweepOut = [];
      this.sweepSeen.clear();
    }
    const n = registry.placeSourceCount();
    // reused / skipped sources cost nothing: walk on until one real call (or the end of the sweep)
    while (this.sweepI < n) {
      const i = this.sweepI++;
      const name = registry.placeSourceName(i);
      if (i > 0 && SKIP_SOURCES.has(name)) continue;
      const skipEmpty = !this.sweepFull && (this.srcEmpty[i] ?? 0) >= 2 && this.sweepN % 8 !== 0;
      const back = now < (this.srcNext[i] ?? 0);
      if (i > 0 && !force && (skipEmpty || back)) {
        const old = this.srcList[i];
        if (old && back) this.take(old);
        continue;
      }
      const t0 = performance.now();
      let list: readonly PlaceDef[] = [];
      try {
        list = registry.placeSource(i, ctx);
      } catch {
        list = [];
      }
      const ms = performance.now() - t0;
      if (ms > this.slowMs) {
        this.slowMs = ms;
        this.slowName = registry.placeSourceName(i);
      }
      this.srcList[i] = list;
      this.nextCallAt = performance.now() + SLOW_STEP_MS;
      this.srcNext[i] = ms > SLOW_SOURCE_MS ? now + Math.min(60000, Math.max(6000, ms * 30)) : 0;
      if (ms > SLOW_SOURCE_MS) this.waitUntil = performance.now() + Math.min(2000, ms * 2);
      this.srcEmpty[i] = this.take(list) > 0 ? 0 : (this.srcEmpty[i] ?? 0) + 1;
      return;
    }
    this.placeCache = this.sweepOut;
    this.placesT = now;
    this.sweepI = -1;
    this.sweepFull = false;
  }

  /** Adds a source's big-category places to the running sweep; returns how many of its places G12 keeps. */
  private take(list: readonly PlaceDef[]): number {
    let kept = 0;
    for (const p of list) {
      if (!p || !CATS.has(p.category) || SKIP_SOURCES.has(p.feature)) continue;
      if (p.id.endsWith('-rwy') || !Number.isFinite(p.ax) || !Number.isFinite(p.az)) continue;
      kept++;
      if (this.sweepSeen.has(p.id)) continue;
      this.sweepSeen.add(p.id);
      this.sweepOut.push(p);
    }
    return kept;
  }

  /** Command time (empty catalog): the whole place sweep now. */
  sweepAll(): void {
    if (this.sweepI < 0) this.placesT = -1e9;
    for (let k = 0; k < 500; k++) {
      this.pumpPlaces(true);
      if (this.sweepI < 0) break;
    }
  }

  // ── ASK-T1-mxrd93ev: the rebuild is a staged job (one stage per ctx.tasks slice, ≤ PLACES_PER_STEP new places) ──
  /** -1 = idle; 0 wonders · 1 giants · 2 landmarks · 3 places · 4 distances / prune / sort. */
  private stage = -1;
  private rKm = 60;
  private rSt = 0;
  private rI = 0;
  private rFresh = 0;
  private job: TaskHandle | null = null;
  private pStep = -1;
  /** A sliced rebuild is queued / running. */
  get refreshing(): boolean {
    return this.stage >= 0;
  }

  /** Rebuild from the sources NOW (command time). maxKm = the catalog radius. */
  refresh(maxKm = 60): void {
    this.beginRefresh(maxKm);
    for (let k = 0; k < 10000 && !this.refreshStep(); k++);
  }

  /**
   * The per-2 s rebuild, sliced through ctx.tasks (a whole rebuild right after a teleport was 390 + 196 ms frames in a
   * fresh ring: cold lattice cells, terrain samples for the new places). No-op while one is still running.
   */
  refreshSliced(maxKm = 60): void {
    if (this.stage >= 0 && this.job && !this.job.done && !this.job.cancelled) return;
    this.beginRefresh(maxKm);
    const perf = this.ctx.perf;
    if (this.pStep < 0) this.pStep = perf.id('wondersUi.catalog');
    this.job = this.ctx.tasks.enqueue('wondersUi', () => {
      if (this.stage < 0) return true;
      perf.begin(this.pStep);
      let done = true;
      try {
        done = this.refreshStep();
      } catch {
        this.stage = -1; // sources not ready: the next tick starts over
      }
      perf.end(this.pStep);
      return done;
    }, -1);
  }

  /** Drop a pending sliced rebuild (dispose). */
  cancelRefresh(): void {
    this.job?.cancel();
    this.job = null;
    this.stage = -1;
  }

  private beginRefresh(maxKm: number): void {
    this.focusAbs(this.f);
    this.rSt = ++this.stamp;
    this.rKm = maxKm;
    this.rI = 0;
    this.rFresh = 0;
    this.stage = 0;
    // giants: after a jump (teleport / warp) wait ~4 s: `giants.list` generates a 9 km block on the main thread until
    // W04's worker block arrives, and that is not G12's frame to spend
    const jump = len2(this.f.x - this.lastFx, this.f.z - this.lastFz);
    this.lastFx = this.f.x;
    this.lastFz = this.f.z;
    if (jump > 1500) this.giantHold = 2;
  }

  /** One stage of the rebuild; true = finished. Cached sources only (never a cold lattice scan). */
  private refreshStep(): boolean {
    const ctx = this.ctx;
    const f = this.f;
    const st = this.rSt;
    const maxKm = this.rKm;
    const R = maxKm * 1000;
    switch (this.stage) {
      case 0: {
        // ── S01 wonders (exact centres): within what the structure streamer settled (a fresh ring right after a
        // teleport has only a few km settled: a 40 km cached-only rect walk there was the hitch) ──
        this.stage = 1;
        const W = ctx.features.wonders;
        if (W) {
          try {
            const settled = (ctx.features.structures?.settledRadius() ?? R) / 1000;
            const km = Math.max(2, Math.min(maxKm, settled));
            for (const e of W.nearest(km, undefined, true)) {
              const s = e.site;
              const kind = kindOf(s.type);
              const id = `wonder-${s.key}`;
              const live = W.live.get(s.key);
              const ent = this.get(id, s.name, KIND_ICON[kind] ?? '🏛️', kind, KIND_LABEL[kind] ?? 'Wonder', s.ax, s.ay, s.az, S01_HEIGHT[kind] ?? 1000, id, true, st);
              ent.state = live ? live.stateText() : 'intact';
            }
          } catch {
            /* S01 off / lattice not ready */
          }
        }
        return false;
      }
      case 1: {
        // ── W04 giants ──
        this.stage = 2;
        const G = this.giantHold-- > 0 ? null : ctx.terrain?.giants;
        if (G) {
          try {
            for (const g of G.list(12, f.x, f.z)) {
              if (g.distance > R) continue;
              const name = `${GIANT_NAMES[g.kind] ?? 'Giant'} ${g.id}`;
              const ent = this.get(`giant.${g.id}`, name, GIANT_ICON[g.kind] ?? '🗿', 'giant', GIANT_NAMES[g.kind] ?? 'Giant', g.ax, g.ay, g.az, g.height, `giant ${g.id}`, true, st);
              ent.state = g.state;
            }
          } catch {
            /* W04 off */
          }
        }
        return false;
      }
      case 2: {
        // T3 hook (W05): the 40 nearest landmarks at their exact base + height (their Teleport places sit 1.6 km out)
        this.stage = 3;
        const LM = ctx.features.landmarks;
        if (LM) {
          for (let k = 0; k < LM.live.length && k < 40; k++) {
            const l = LM.live[k];
            if (l.d > R) break;
            const t = l.meta.type;
            const ent = this.get(`lm.${l.meta.key.slice(3)}`, l.meta.name, t.icon, 'landmark', t.label, l.view.ax, l.view.ay, l.view.az, l.view.height, `landmark ${l.meta.key}`, false, st);
            ent.state = l.view.state === 'standing' ? 'intact' : 'ruin';
          }
        }
        return false;
      }
      case 3: {
        // ── registry places of the big categories (swept one provider per frame by pumpPlaces(), every 6 s) ──
        // ≤ 24 new places per rebuild (the rest join 2 s later), ≤ PLACES_PER_STEP terrain samples per slice;
        // natural height, never the corridor-carving heightAt
        const pc = this.placeCache;
        let samples = 0;
        while (this.rI < pc.length) {
          const p = pc[this.rI++];
          if (len2(p.ax - f.x, p.az - f.z) > R) continue;
          const ent = this.byId.get(p.id);
          if (ent) {
            ent.stamp = st;
            continue;
          }
          if (this.rFresh++ >= 24) continue;
          let ay = p.ay ?? NaN;
          if (!Number.isFinite(ay)) {
            try {
              ay = sampleTerrain(p.ax, p.az, this.tinfo);
            } catch {
              ay = 0;
            }
            if (++samples >= PLACES_PER_STEP && this.rI < pc.length) {
              this.addPlace(p, ay, st);
              return false;
            }
          }
          this.addPlace(p, ay, st);
        }
        this.stage = 4;
        return false;
      }
      default: {
        // ── distances, prune, sort ──
        this.stage = -1;
        const out = this.list;
        out.length = 0;
        for (const [id, e] of this.byId) {
          if (e.stamp !== st && st - e.stamp > 3) {
            if ((e.seenAcc <= 0 && e.lookT < 0) || this.byId.size > 600) this.byId.delete(id);
            continue;
          }
          if (e.stamp !== st) continue;
          const dx = e.ax - f.x, dz = e.az - f.z;
          e.d = len2(dx, dz);
          e.bearing = bearingOf(dx, dz);
          out.push(e);
        }
        out.sort((a, b) => a.d - b.d);
        if (out.length > 200) out.length = 200;
        this.version++;
        return true;
      }
    }
  }

  private addPlace(p: PlaceDef, ay: number, st: number): void {
    if (!Number.isFinite(ay)) ay = 0;
    const t = p.ax.toFixed(0) + ' ' + p.az.toFixed(0);
    this.get(p.id, p.name, p.icon || '📍', p.category, CAT_LABEL[p.category] ?? 'Place', p.ax, Math.max(0, ay), p.az, CAT_HEIGHT[p.category] ?? 60, t, false, st);
  }

  private get(id: string, name: string, icon: string, kind: string, kindLabel: string, ax: number, ay: number, az: number, height: number, target: string, wonder: boolean, st: number): WonderEntry {
    let e = this.byId.get(id);
    if (!e) {
      e = { id, name, icon, kind, kindLabel, ax, ay, az, height, target, d: 0, bearing: 0, state: '', wonder, stamp: st, seenAcc: 0, lookT: -1e9, labelH: 0, occ: false, occT: -1e9 };
      this.byId.set(id, e);
    }
    e.name = name;
    e.ax = ax;
    e.ay = ay;
    e.az = az;
    e.height = height;
    e.stamp = st;
    // the label sits near the top (a 12 km tether: by its 2 km station band, where you can read it)
    e.labelH = Math.min(height, 2200) * 0.92;
    return e;
  }

  /** An entry by id, name or kind word ('arch', 'nearest arch', 'giant', 'Arch of Dusk'), nearest first. */
  find(q: string): WonderEntry | null {
    let s = q.trim().toLowerCase();
    if (!s) return null;
    if (s.startsWith('the ')) s = s.slice(4);
    if (s.startsWith('nearest ')) s = s.slice(8);
    if (s === 'nearest' || s === 'wonder' || s === 'any') return this.list.find((e) => e.wonder) ?? this.list[0] ?? null;
    const exact = this.byId.get(s) ?? this.byId.get(`wonder-${s}`) ?? this.byId.get(`giant.${s}`);
    if (exact) return exact;
    const word = s.replace(/s$/, '');
    for (const e of this.list) if (e.kind === s || e.kind === word || e.kind === `${word}s`) return e;
    for (const e of this.list) if (e.kindLabel.toLowerCase().includes(s)) return e;
    for (const e of this.list) if (e.name.toLowerCase().includes(s)) return e;
    for (const e of this.list) if (e.id.endsWith(s)) return e;
    return null;
  }
}
