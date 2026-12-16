import type { GameContext } from '../../game/contracts';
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

  /**
   * Per frame: call at most ONE place source (the fixed list or one provider), a full sweep every 6 s. All providers
   * in one frame (`registry.places`) was a ~0.9 s phone hitch; only the big categories are kept.
   */
  pumpPlaces(): void {
    const now = performance.now();
    if (this.sweepI < 0) {
      if (now - this.placesT < 6000) return;
      this.sweepI = 0;
      this.sweepOut = [];
      this.sweepSeen.clear();
    }
    const n = registry.placeSourceCount();
    if (this.sweepI >= n) {
      this.placeCache = this.sweepOut;
      this.placesT = now;
      this.sweepI = -1;
      return;
    }
    const i = this.sweepI++;
    const t0 = performance.now();
    const list = registry.placeSource(i, this.ctx);
    const ms = performance.now() - t0;
    if (ms > this.slowMs) {
      this.slowMs = ms;
      this.slowName = registry.placeSourceName(i);
    }
    for (const p of list) {
      if (!p || this.sweepSeen.has(p.id)) continue;
      this.sweepSeen.add(p.id);
      if (!CATS.has(p.category) || p.feature === 'wonders' || p.feature === 'giants' || p.feature === 'flatworld' || p.feature === 'landmarks') continue; // T3 hook (W05): landmarks above
      if (p.id.endsWith('-rwy') || !Number.isFinite(p.ax) || !Number.isFinite(p.az)) continue;
      this.sweepOut.push(p);
    }
  }

  /** Command time (empty catalog): the whole place sweep now. */
  sweepAll(): void {
    if (this.sweepI < 0) this.placesT = -1e9;
    for (let k = 0; k < 500; k++) {
      this.pumpPlaces();
      if (this.sweepI < 0) break;
    }
  }

  /** Rebuild from the sources (cheap, cached ones only: never a cold lattice scan). maxKm = the catalog radius. */
  refresh(maxKm = 60): void {
    const ctx = this.ctx;
    const f = this.focusAbs(this.f);
    const st = ++this.stamp;
    const R = maxKm * 1000;
    // ── S01 wonders (exact centres) ──
    const W = ctx.features.wonders;
    if (W) {
      try {
        for (const e of W.nearest(maxKm, undefined, true)) {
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
    // ── W04 giants ──
    // after a jump (teleport / warp) wait ~4 s: `giants.list` generates a 9 km block on the main thread until W04's
    // worker block arrives, and that is not G12's frame to spend
    const jump = len2(f.x - this.lastFx, f.z - this.lastFz);
    this.lastFx = f.x;
    this.lastFz = f.z;
    if (jump > 1500) this.giantHold = 2;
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
    // T3 hook (W05): the 40 nearest landmarks at their exact base + height (their Teleport places sit 1.6 km out)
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
    // ── registry places of the big categories (swept one provider per frame by pumpPlaces(), every 6 s) ──
    let fresh = 0;
    for (const p of this.placeCache) {
      if (len2(p.ax - f.x, p.az - f.z) > R) continue;
      let ent = this.byId.get(p.id);
      if (!ent) {
        // ≤ 24 new places per refresh (the rest join 2 s later); natural height, never the corridor-carving heightAt
        if (fresh++ >= 24) continue;
        let ay = p.ay ?? NaN;
        if (!Number.isFinite(ay)) {
          try {
            ay = sampleTerrain(p.ax, p.az, this.tinfo);
          } catch {
            ay = 0;
          }
        }
        if (!Number.isFinite(ay)) ay = 0;
        const t = p.ax.toFixed(0) + ' ' + p.az.toFixed(0);
        ent = this.get(p.id, p.name, p.icon || '📍', p.category, CAT_LABEL[p.category] ?? 'Place', p.ax, Math.max(0, ay), p.az, CAT_HEIGHT[p.category] ?? 60, t, false, st);
      } else ent.stamp = st;
    }
    // ── distances, prune, sort ──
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
