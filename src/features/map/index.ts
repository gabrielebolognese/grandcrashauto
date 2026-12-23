/**
 * T2 · U02 · Map 2.0 (slice A: the biome map + teleport anywhere; slice B: map actions; slice C: live layers, chaos
 * rings, pick modes, search, 10 % time while open). The map itself lives in src/ui/map + src/nav; this feature adds
 * its public API (`ctx.features.map`: pickPoint / pickLine / pickTarget / mark), the chaos log subscriptions, the ring
 * → director cut, its Codex entry, the video-maker command `map` and gca.json().features.map.
 *  - Tiles paint the W02 biome field (farColor, blended where biomes meet) + biome signatures (neon grid, voxel,
 *    candy, salt, crystals, lava) and dashed ring borders; zoom out to ~5,000 km (CONFIG.nav.mapMinPpm 0.0002).
 *  - Every registry place (biomes, airports, seas…) is a pin; the list groups them (biomes by ring); nothing is gated.
 *  - Right-click / long-press / pad A on empty ground drops a pin (biome + ring + distance); the card teleports at
 *    Ground · 500 m · 3 km · 10 km (in the car an altitude means "fly in" by jet).
 *  - Slice B: `registerMapAction` (src/ui/map/actions.ts): the cards show registered actions (builtins.ts: take off
 *    here, meteor / nuke here, the sky plane's shoot / shoot down / ram / watch / meteor / nuke); `map act` runs them.
 *  - Slice C: every plane of P04 (clustered), ships (registerMapMarkers, SH01), every explosion as a ring (tap = a
 *    director cut), right-drag / long-press-drag lines (line actions), search, layer chips, the world at 10 %.
 */
import * as THREE from 'three';
import { CONFIG } from '../../config'; // T3 hook (IN rings ×10): world view centre from the ring radii
import type { GameContext, SkyPlaneInfo } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import type { Nav } from '../../nav/Nav';
import type { NavPoi } from '../../nav/pois';
import { BIOMES } from '../../terrain/biomes/registry';
import { mapActionLabel, mapActions, runMapAction, type MapActionDef, type MapTarget, type MapTargetKind } from '../../ui/map/actions';
import { EVENT_STYLE, gatherMarkers, mapEvents, mapHooks, mapMarkers, type MapEvent, type MapEventInput, type MapEventKind, type MapMarker } from '../../ui/map/live';
import { LAYER_IDS, type MapLayers } from '../../ui/map/layers';
import { mapOverlays } from '../../ui/map/overlays';
import type { MapPickKind, MapPickOptions, MapPoint, PickLineCb, PickPointCb, PickTargetCb } from '../../ui/map/pick';
import './builtins';
import { len2 } from '../../core/math';
import { forEachSeenIsland, islandPoi, islandPoiById, isleSize } from '../../ui/map/islands';
import { ISLAND_TYPES, islandsNear, type Island } from '../../terrain/gen/islands';

const NAME = 'map';

/** ctx.features.map: the map's public API for other features (pick modes, the chaos layer). */
export interface MapApi {
  readonly isOpen: boolean;
  /** The pick running now, else null. */
  readonly picking: MapPickKind | null;
  /** Open the map (starting play from the title / menu). False when it cannot open now. */
  open(): boolean;
  close(): void;
  /** Opens the map with a banner; the callback gets the ABSOLUTE point tapped (null = cancelled). False = can't. */
  pickPoint(cb: PickPointCb, opts?: MapPickOptions): boolean;
  /** A drawn line, ≤ 64 ABSOLUTE points (`maxPoints: 2` = start + end, P06's bomber run). */
  pickLine(cb: PickLineCb, opts?: MapPickOptions): boolean;
  /** A tapped target of these kinds ('plane', 'ship', 'place', 'ground'…). */
  pickTarget(kinds: readonly MapTargetKind[], cb: PickTargetCb, opts?: MapPickOptions): boolean;
  cancelPick(): void;
  /** The chaos layer: an expanding ring now, or (with `key`) a persistent mark kept up to date (countdowns, fires). */
  mark(e: MapEventInput): number;
  /** Remove a persistent mark. */
  unmark(key: string): void;
}

declare module '../../game/features' {
  interface FeatureMap {
    map: MapApi;
  }
}

const nav = (ctx: GameContext) => ctx.nav as unknown as Nav;
const num = (s: string | undefined) => (s === undefined ? NaN : parseFloat(s));
const _v = new THREE.Vector3();

/** Open the map (starting play first when on the title / menu). */
function openMap(ctx: GameContext): string | null {
  const n = nav(ctx);
  if (n.mapOpen) return null;
  if (ctx.game.state !== 'driving' && ctx.game.state !== 'paused') ctx.game.play();
  const loading = ctx.lazy?.pending('map'); // Z12: the screen is its own chunk: Nav opens it the moment it is there
  n.openMap();
  return n.mapOpen || loading ? null : 'error: the map cannot open now';
}

/** Duck-typed LOCAL position of an event payload ({ position } or { pos }). */
function posOf(e: unknown): { x: number; y: number; z: number } | null {
  const o = e as { position?: { x: number; y: number; z: number }; pos?: { x: number; y: number; z: number } } | null;
  const p = o?.position ?? o?.pos;
  return p && Number.isFinite(p.x) && Number.isFinite(p.z) ? p : null;
}

const pretty = (id: string) => id.replace(/^chaos\.|^event\./, '').replace(/[-_.]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());

class MapFeature implements FeatureSystem, MapApi {
  readonly name = NAME;
  private unsubs: (() => void)[] = [];
  /** A ring was tapped: the cut runs once the map is closed and input is live again (real seconds to wait). */
  private pendingCut: { ax: number; az: number; r: number; wait: number; label: string } | null = null;
  private lastBolt = -1e9;
  private lastCollapse = -1e9;
  private incomingT = 0;
  private incoming = new Set<number>();

  constructor(readonly ctx: GameContext) {
    mapHooks.cut = (e) => this.cutTo(e);
    feature = this;
  }

  get isOpen(): boolean {
    return nav(this.ctx).mapOpen;
  }

  get picking(): MapPickKind | null {
    return nav(this.ctx).mapScreen?.picking ?? null;
  }

  open(): boolean {
    return openMap(this.ctx) === null;
  }

  close(): void {
    nav(this.ctx).dismissMap();
  }

  /** Open (remembering whether we did) and start a pick. */
  private startPick(kind: MapPickKind, kinds: readonly MapTargetKind[], cb: (r: unknown) => void, opts: MapPickOptions = {}): boolean {
    const n = nav(this.ctx);
    const lazy = this.ctx.lazy;
    if (lazy?.pending('map')) {
      void lazy.load('map', () => this.startPick(kind, kinds, cb, opts)); // Z12
      return true;
    }
    const was = n.mapOpen;
    if (!was && openMap(this.ctx)) return false;
    const m = n.mapScreen;
    if (!m || !n.mapOpen) return false;
    return m.startPick(kind, kinds, cb, opts, !was);
  }

  pickPoint(cb: PickPointCb, opts?: MapPickOptions): boolean {
    return this.startPick('point', ['ground'], cb as (r: unknown) => void, opts);
  }

  pickLine(cb: PickLineCb, opts?: MapPickOptions): boolean {
    return this.startPick('line', ['line'], cb as (r: unknown) => void, opts);
  }

  pickTarget(kinds: readonly MapTargetKind[], cb: PickTargetCb, opts?: MapPickOptions): boolean {
    return this.startPick('target', kinds.length ? kinds : ['ground'], cb as (r: unknown) => void, opts);
  }

  cancelPick(): void {
    nav(this.ctx).mapScreen?.cancelPick();
  }

  mark(e: MapEventInput): number {
    return mapEvents.push(e, CONFIG.nav.mapEventLife ?? 7);
  }

  unmark(key: string): void {
    mapEvents.clear(key);
  }

  // ─────────────────────────────── the chaos log ───────────────────────────────
  init(): void {
    const { ctx } = this;
    // F12: replays re-fire their moments (`replay: true`): the log keeps only the real ones
    const on = (name: string, fn: (e: unknown) => void) => this.unsubs.push(ctx.events.on(name, (e: unknown) => {
      if (!(e as { replay?: unknown } | null)?.replay) fn(e);
    }));
    const life = () => CONFIG.nav.mapEventLife ?? 7;
    const add = (kind: MapEventKind, p: { x: number; z: number }, r: number, label?: string) => {
      const o = ctx.origin.offset;
      mapEvents.push({ kind, ax: p.x + o.x, az: p.z + o.z, radius: r, label }, life());
    };
    on('explosion', (e) => {
      const p = posOf(e);
      const r = Number((e as { radius?: unknown }).radius);
      if (p) add(r >= 250 ? 'nuke' : 'blast', p, Number.isFinite(r) ? r : 10);
    });
    on('planeExplosion', (e) => {
      const p = posOf(e);
      const k = String((e as { kind?: unknown }).kind ?? '');
      const r = Number((e as { radius?: unknown }).radius);
      if (p) add(k === 'nuke' ? 'nuke' : k === 'missile' ? 'blast' : 'crash', p, Number.isFinite(r) ? r : 30);
    });
    on('engineExplode', (e) => {
      const p = posOf(e);
      if (p) add('blast', p, 12);
    });
    // other lanes' events, duck-typed (their owners declare them): F01 blasts, F04 meteors, F06 chaos, P04 crashes, D01
    on('blast', (e) => {
      const p = posOf(e);
      const tier = String((e as { tier?: unknown }).tier ?? '');
      const r = Number((e as { radius?: unknown }).radius);
      if (p) add(tier === 'nuke' ? 'nuke' : 'blast', p, Number.isFinite(r) && r > 0 ? r : 15);
    });
    on('meteorIncoming', (e) => {
      const p = posOf(e);
      const id = Number((e as { id?: unknown }).id);
      const eta = Number((e as { eta?: unknown }).eta);
      if (!p || !Number.isFinite(id)) return;
      const o = ctx.origin.offset;
      this.incoming.add(id);
      mapEvents.push({ kind: 'incoming', ax: p.x + o.x, az: p.z + o.z, radius: 40, key: `meteor:${id}`, label: `☄️ ${Math.max(0, Math.ceil(Number.isFinite(eta) ? eta : 5))} s`, seconds: (Number.isFinite(eta) ? eta : 8) / Math.max(0.05, ctx.engine.timeScale) + 3 });
    });
    on('meteorImpact', (e) => {
      const p = posOf(e);
      const id = Number((e as { id?: unknown }).id);
      if (Number.isFinite(id)) {
        mapEvents.clear(`meteor:${id}`);
        this.incoming.delete(id);
      }
      const r = Number((e as { radius?: unknown }).radius);
      if (p) add('meteor', p, Number.isFinite(r) && r > 0 ? Math.max(20, r * 2) : 40);
    });
    on('lightning', (e) => {
      const p = posOf(e);
      const t = performance.now();
      if (!p || t - this.lastBolt < 1200) return;
      this.lastBolt = t;
      add('lightning', p, 25);
    });
    on('chaosEvent', (e) => {
      const p = posOf(e);
      const id = String((e as { id?: unknown }).id ?? '');
      if (p) add('chaos', p, 60, id ? pretty(id) : undefined);
    });
    on('chaos.combo', (e) => {
      const p = posOf(e);
      if (p) add('chain', p, 50, 'combo');
    });
    on('skytraffic.down', (e) => {
      const m = e as { ax?: unknown; az?: unknown; flightNo?: unknown; pax?: unknown };
      const ax = Number(m.ax);
      const az = Number(m.az);
      if (!Number.isFinite(ax) || !Number.isFinite(az)) return;
      const pax = Number(m.pax);
      mapEvents.push({ kind: 'crash', ax, az, radius: 70, label: `${String(m.flightNo ?? '') || 'Flight'} ↓${pax > 0 ? ` 👥${pax}` : ''}` }, life() * 1.5);
    });
    on('damage.destroyed', (e) => {
      const p = posOf(e);
      const size = Number((e as { size?: unknown }).size);
      const t = performance.now();
      // a nuke flattens a whole district at once: ≤ 3 collapse rings a second
      if (!p || size < 14 || t - this.lastCollapse < 320) return;
      this.lastCollapse = t;
      add('collapse', p, size);
    });
    on('carReset', () => {
      /* rings stay: the map is about the world, not your car */
    });
  }

  /** Incoming meteors count down on the map (4 Hz, only while some are flying). */
  update(): void {
    const { ctx } = this;
    const rdt = Math.min(0.1, ctx.engine.realDt);
    if (this.incoming.size) {
      this.incomingT -= rdt;
      if (this.incomingT <= 0) {
        this.incomingT = 0.25;
        const M = ctx.features.meteors;
        if (!M) this.incoming.clear();
        else {
          const st = M.status();
          for (const id of this.incoming) {
            const f = st.flying.find((q) => q.id === id);
            if (!f) {
              this.incoming.delete(id);
              continue;
            }
            mapEvents.push({ kind: 'incoming', ax: f.tx, az: f.tz, radius: 40, key: `meteor:${id}`, label: `☄️ ${Math.max(0, Math.ceil(f.eta))} s`, seconds: f.eta / Math.max(0.05, ctx.engine.timeScale) + 3 });
          }
        }
      }
    }
    const c = this.pendingCut;
    if (c && !nav(ctx).mapOpen) {
      c.wait -= rdt;
      if (c.wait <= 0 && ctx.input.enabled) {
        this.pendingCut = null;
        const d = ctx.director;
        if (!d?.cut) {
          ctx.events.emit('toast', { text: '🎬 The director camera is off (?no=director)', ms: 1600 });
          return;
        }
        const o = ctx.origin.offset;
        const x = c.ax - o.x;
        const z = c.az - o.z;
        let y = 0;
        try {
          y = ctx.world.groundHeightAt(x, z);
        } catch {
          y = 0;
        }
        const r = d.cut(_v.set(x, Number.isFinite(y) ? y : 0, z), { radius: c.r, seconds: 5 });
        if (r.startsWith('error')) ctx.events.emit('toast', { text: r.replace(/^error:?\s*/, ''), ms: 1800 });
      }
    }
  }

  /**
   * A tapped ring: close the map and cut the director camera to it. Far away (beyond `mapCutRange`): fly in first, 400 m
   * up and short of it, facing it, then the cut.
   */
  cutTo(e: MapEvent): string {
    const { ctx } = this;
    const n = nav(ctx);
    const f = n.focusAbs();
    const dx = e.ax - f.x;
    const dz = e.az - f.z;
    const d = len2(dx, dz);
    const st = EVENT_STYLE[e.kind] ?? EVENT_STYLE.blast;
    const label = e.label || st.word;
    n.dismissMap();
    if (d <= (CONFIG.nav.mapCutRange ?? 5000)) {
      this.pendingCut = { ax: e.ax, az: e.az, r: e.r, wait: 0.05, label };
      return `🎬 cut to the ${label.toLowerCase()} (${Math.round(d)} m away)`;
    }
    const back = Math.min(1500, Math.max(400, e.r * 2.5));
    const ux = dx / d;
    const uz = dz / d;
    const heading = Math.round(((Math.atan2(ux, -uz) * 180) / Math.PI + 360) % 360);
    const r = n.teleportAbs({ ax: e.ax - ux * back, az: e.az - uz * back, agl: 400, heading, jet: true, name: `${st.icon} ${label}` });
    if (r.startsWith('error')) return r;
    this.pendingCut = { ax: e.ax, az: e.az, r: e.r, wait: 1.8, label };
    return `🎬 flying in to the ${label.toLowerCase()} (${(d / 1000).toFixed(1)} km), then the cut`;
  }

  dispose(): void {
    for (const u of this.unsubs) u();
    this.unsubs = [];
    if (mapHooks.cut) mapHooks.cut = null;
    mapEvents.reset();
  }
}

registerFeature({ name: NAME, ids: ['U02'], slot: 'postCamera', create: (ctx) => new MapFeature(ctx) });

registerCodex({
  id: 'U02',
  title: 'Map 2.0',
  pitch: 'See the whole world live, tap anything, make it happen.',
  category: 'Travel',
  feature: NAME,
  controls: {
    pc: 'N map (the world runs at 10 % behind it, K freezes) · wheel out (or Home / 🌍) to the whole world: 27 biomes, ring borders · every plane in the sky live (crowds cluster: click to zoom), ships, every explosion as a ring (click one = director cut) · click a pin / plane / ship / island (every island is named, with its type icon) → card · right-click a spot: its actions (teleport at a height, meteor, nuke, 🎭 be your last Become pick there, ↻ your last spawn there, 🔖 bookmark) · right-drag: a line (meteor rain, strafe run) · / search · 1–6 layers · V arrival height · T teleport · G directions · F the card’s highlighted action',
    pad: 'MAP (View + ↑) · left stick pan · triggers zoom · A select (plane, cluster, ship, place, ring) or drop a pin at the centre · B back · D-pad ←/→ arrival height · D-pad ↑/↓ choose an action · RB run it · Y directions · X recentre · LB freezes the world',
    phone: 'MAP top-right · pinch out to the whole world · tap a pin, a plane, a ship or a blast ring · long-press drops a pin, keep dragging = a line · the ⏱ chip freezes the world · layer chips on the left · 🔍 search · action buttons on the card (Shoot down, Meteor here, Meteor rain…)',
  },
  tryIt: 'map plane nearest',
  caption: { pc: 'N opens the map · click a plane for its actions', pad: 'View + D-pad ↑ opens the map', phone: 'MAP top-right · tap a plane' },
  icon: '🗺',
});

// ─────────────────────────────── video maker ───────────────────────────────

/** "1200 -800" or a map entry / registry place / biome key → ABSOLUTE point (+ the entry id when it is one). */
function resolve(ctx: GameContext, args: string[]): { ax: number; az: number; id?: string; name: string; rest: string[] } | null {
  const x = num(args[0]);
  const z = num(args[1]);
  if (Number.isFinite(x) && Number.isFinite(z)) return { ax: x, az: z, name: `${Math.round(x)} ${Math.round(z)}`, rest: args.slice(2) };
  const q = (args[0] ?? '').toLowerCase();
  if (!q) return null;
  const n = nav(ctx);
  n.refreshPlaces();
  if (q.startsWith('island.') && !n.entry(q)) {
    const isle = islandPoiById(q); // U02 × O02: a far island the map paged in (not one of O02's 12 nearest places)
    if (isle) n.adoptPlace(isle);
  }
  const all = n.entries();
  const p =
    all.find((e) => e.id === q) ??
    all.find((e) => e.id === `biome.${q}`) ??
    all.find((e) => e.id.endsWith('.' + q) || e.id.endsWith('-' + q)) ??
    all.find((e) => e.name.toLowerCase().includes(q));
  if (p) return { ax: p.ax, az: p.az, id: p.id, name: p.name, rest: args.slice(1) };
  // a biome by key / name that is not listed yet
  const d = BIOMES.find((b) => b.key === q || b.id.toLowerCase() === q || b.name.toLowerCase().includes(q));
  if (d) {
    const f = n.focusAbs();
    const s = ctx.terrain?.findBiome?.(d.key, f.x, f.z, d.ring >= 4 ? 220 : 150);
    if (s) return { ax: s.ax, az: s.az, name: d.name, rest: args.slice(1) };
  }
  return null;
}

/** "ground" | "500" | "3000" | "10000" | "3k" | "agl N" → metres (undefined = the place's own). */
function parseAlt(rest: string[]): number | undefined {
  for (let i = 0; i < rest.length; i++) {
    const w = rest[i];
    if (w === 'ground') return 0;
    if (w === 'agl' || w === 'alt') {
      const v = num(rest[i + 1]);
      if (Number.isFinite(v)) return Math.max(0, v);
    }
    const k = /^(\d+(?:\.\d+)?)k$/.exec(w);
    if (k) return parseFloat(k[1]) * 1000;
    const v = num(w);
    if (Number.isFinite(v)) return Math.max(0, v);
  }
  return undefined;
}

function report(ctx: GameContext): string {
  const n = nav(ctx);
  const m = n.mapScreen;
  const v = m?.viewState();
  if (!v) return 'map: not built yet (map open)';
  const here = n.describePoint(v.cx, v.cz);
  const live = n.mapOpen ? ` · ✈ ${v.planes} planes on screen${v.clusters ? ` (${v.clusters} clusters)` : ''} · 🚢 ${v.ships} · 💥 ${v.rings} rings · world at ${Math.round(v.time * 100)} %` : '';
  return `map ${n.mapOpen ? 'open' : 'closed'} · centre ${v.cx} ${v.cz} (${here.name}, ${here.blurb}) · zoom ${v.ppm} px/m (${Math.round(1 / v.ppm)} m per px, tile level ${v.level}) · ${n.entries().length} places${v.selected ? ` · selected ${v.selected}` : ''}${v.live ? ` · card ${v.live}` : ''}${v.picking ? ` · picking a ${v.picking}` : ''}${live}`;
}

// ─────────────────────────────── slice B: map actions ───────────────────────────────

/** The actions an `act` word may mean: id, alias, or one segment of an id ('nuke' → nuke.here + sky.nuke). */
function actionsFor(word: string): MapActionDef[] {
  const w = word.toLowerCase();
  const out: MapActionDef[] = [];
  const exact = mapActions.get(w);
  if (exact) out.push(exact);
  for (const d of mapActions.all()) if (!out.includes(d) && d.id.toLowerCase().split('.').includes(w)) out.push(d);
  return out;
}

/** A live sky plane by word: 'nearest' / 'plane' / 'sky' (nearest to you), an id, 'selected', a type or name. */
function findSky(ctx: GameContext, w: string): SkyPlaneInfo | null {
  const sky = ctx.missiles?.sky;
  if (!sky?.length) return null;
  const n = nav(ctx);
  if (w === 'selected' || w === '') {
    const id = n.mapScreen?.viewState().sky;
    return sky.find((q) => q.id === id && !q.hit) ?? null;
  }
  if (/^\d+$/.test(w)) return sky.find((q) => q.id === +w && !q.hit) ?? null;
  const any = w === 'nearest' || w === 'plane' || w === 'sky';
  const f = n.focusAbs();
  const fx = f.x;
  const fz = f.z;
  let best: SkyPlaneInfo | null = null;
  let bd = Infinity;
  for (const q of sky) {
    if (q.hit || !(any || q.type === w || q.name.toLowerCase().includes(w) || (q.flightNo ?? '').toLowerCase().replace(/\s+/g, '') === w)) continue;
    const d = len2(q.ax - fx, q.az - fz);
    if (d < bd) {
      bd = d;
      best = q;
    }
  }
  return best;
}

const skyTarget = (p: SkyPlaneInfo): MapTarget => ({ kind: 'plane', id: String(p.id), ax: p.ax, az: p.az, name: p.name, cat: p.type, ref: p });

/** A ship / vehicle marker by word: 'nearest', an id, a name. */
function findMarker(ctx: GameContext, kind: 'ship' | 'vehicle', w: string): MapMarker | null {
  const list = gatherMarkers(ctx, [], kind);
  if (!list.length) return null;
  const sel = nav(ctx).mapScreen?.viewState().marker;
  if (w === 'selected' && sel) return list.find((m) => `${m.kind}:${m.id}` === sel) ?? null;
  const exact = list.find((m) => m.id.toLowerCase() === w);
  if (exact) return exact;
  const f = nav(ctx).focusAbs();
  let best: MapMarker | null = null;
  let bd = Infinity;
  for (const m of list) {
    if (m.hit || !(w === '' || w === 'nearest' || w === kind || m.name.toLowerCase().includes(w))) continue;
    const d = len2(m.ax - f.x, m.az - f.z);
    if (d < bd) {
      bd = d;
      best = m;
    }
  }
  return best;
}

const markerTarget = (m: MapMarker): MapTarget => ({ kind: m.kind, id: m.id, ax: m.ax, az: m.az, name: m.name, cat: m.kind, ref: m });

/** "x1 z1 x2 z2 …" (≥ 2 points) or "drawn" (the line on the map) → ABSOLUTE points. */
function parseLine(ctx: GameContext, words: string[]): MapPoint[] | string {
  if (!words.length || words[0] === 'drawn' || words[0] === 'selected') {
    const m = nav(ctx).mapScreen;
    const v = m?.viewState();
    if (!v?.line) return 'error: no line on the map (map line x1 z1 x2 z2 … draws one)';
    // the drawn line is the map renderer's; the line card's target carries it
    return 'drawn';
  }
  const pts: MapPoint[] = [];
  for (let i = 0; i + 1 < words.length; i += 2) {
    const x = num(words[i]);
    const z = num(words[i + 1]);
    if (!Number.isFinite(x) || !Number.isFinite(z)) break;
    pts.push({ ax: x, az: z });
  }
  if (pts.length < 2) {
    // "<place> to <place>"
    const k = words.indexOf('to');
    if (k > 0) {
      const a = resolve(ctx, words.slice(0, k));
      const b = resolve(ctx, words.slice(k + 1));
      if (a && b) return [{ ax: a.ax, az: a.az }, { ax: b.ax, az: b.az }];
    }
    return 'error: a line needs at least 2 points: x1 z1 x2 z2 [x3 z3 …] (ABSOLUTE) or <place> to <place>';
  }
  return pts.slice(0, 64);
}

/** A ground / place target: '' or 'selected' (the card, else the map centre / you), 'me', 'center', x z, a place. */
function placeTarget(ctx: GameContext, words: string[]): MapTarget | string {
  const n = nav(ctx);
  const w = (words[0] ?? '').toLowerCase();
  const fromEntry = (p: NavPoi, rest: string[]): MapTarget => ({
    kind: p.source === 'pin' ? 'ground' : 'place', id: p.id, ax: p.ax, az: p.az, name: p.name, cat: p.cat, ref: p, agl: parseAlt(rest) ?? n.defaultAgl(p),
  });
  if (!w || w === 'selected' || w === 'card') {
    const id = n.mapScreen?.viewState().selected;
    const p = id ? n.entry(id) : undefined;
    if (p) return fromEntry(p, words.slice(1));
    if (w) return 'error: nothing selected on the map (map center <place> selects one)';
  }
  if (!w || w === 'me' || w === 'here' || w === 'center' || w === 'centre') {
    const v = n.mapOpen && w !== 'me' && w !== 'here' ? n.mapScreen?.viewState() : null;
    const f = n.focusAbs();
    return { kind: 'ground', ax: v ? v.cx : f.x, az: v ? v.cz : f.z, name: v ? 'the map centre' : 'you', agl: parseAlt(words.slice(1)) };
  }
  const r = resolve(ctx, words);
  if (!r) return `error: no place "${words.join(' ')}" (x z, a place id / name, a biome key, me, selected)`;
  const p = r.id ? n.entry(r.id) : undefined;
  if (p) return fromEntry(p, r.rest);
  return { kind: 'ground', ax: r.ax, az: r.az, name: r.name, agl: parseAlt(r.rest) };
}

/** `map act <action> <target>`: the same path as the card buttons (map dismissed first unless keepOpen). */
function mapAct(ctx: GameContext, args: string[]): string {
  const word = (args[0] ?? '').toLowerCase();
  const cands = word ? actionsFor(word) : [];
  if (!cands.length) return `error: map act <action> <target> · actions: ${mapActions.all().map((d) => d.id).join(' ')}`;
  let words = args.slice(1);
  let w = (words[0] ?? '').toLowerCase();
  let t: MapTarget | string | null = null;
  // explicit kinds: `… line x1 z1 x2 z2`, `… ship nearest`, `… plane 12`
  const onlyLine = cands.every((d) => d.targets.length === 1 && d.targets[0] === 'line');
  if (w === 'line' || onlyLine) {
    if (w === 'line') words = words.slice(1);
    const pts = parseLine(ctx, words);
    if (typeof pts === 'string' && pts !== 'drawn') return pts;
    if (pts === 'drawn') {
      // run on the map's own line card (its target holds the points)
      const v = nav(ctx).mapScreen?.viewState();
      if (v?.live !== 'line') return 'error: the drawn line has no card open (map line … draws one with its card)';
      return 'error: tap the action on the line card, or pass the points: map act <action> line x1 z1 x2 z2';
    }
    t = { kind: 'line', id: 'line', ax: pts[0].ax, az: pts[0].az, name: `the line (${pts.length} points)`, cat: 'line', points: pts };
  } else if (w === 'ship' || w === 'vehicle') {
    const m = findMarker(ctx, w, (words[1] ?? 'nearest').toLowerCase());
    if (!m) return `error: no ${w} on the map right now`;
    t = markerTarget(m);
  } else {
    if (w === 'plane') {
      words = words.slice(1);
      w = (words[0] ?? 'nearest').toLowerCase();
    }
    const plane = cands.some((d) => d.targets.includes('plane'));
    const place = cands.some((d) => d.targets.includes('place') || d.targets.includes('ground'));
    if (plane) {
      const sel = nav(ctx).mapScreen?.viewState().sky ?? null;
      const planeWord = !place || w === 'nearest' || w === 'plane' || w === 'sky' || ((w === '' || w === 'selected') && sel !== null) || (/^\d+$/.test(w) && words.length === 1) || (!!w && !/^-?\d/.test(w) && !!findSky(ctx, w));
      if (planeWord) {
        const p = findSky(ctx, w || 'nearest');
        t = p ? skyTarget(p) : `error: no sky plane "${w || 'nearest'}" (map act ${word} nearest | <id> | <type>)`;
      }
    }
    t ??= placeTarget(ctx, words);
  }
  if (typeof t === 'string') return t;
  const tt = t;
  let def = cands.find((d) => d.targets.includes(tt.kind));
  if (!def && tt.kind === 'place') {
    def = cands.find((d) => d.targets.includes('ground'));
    if (def) tt.kind = 'ground';
  }
  if (!def) return `error: ${word} does not apply to ${tt.name} (${tt.kind})`;
  if (!mapActionLabel(def, tt, ctx)) return `error: ${def.id} is not available for ${tt.name} right now`;
  if (ctx.game.state !== 'driving' && ctx.game.state !== 'paused') ctx.game.play();
  return runMapAction(def, tt, ctx);
}

/** `map actions [target]`: every registered action, or the ones a target offers (with their labels). */
function mapActionsList(ctx: GameContext, words: string[]): string {
  if (!words.length) {
    return ['map actions (map act <id | alias> <target>):', ...mapActions.all().map((d) => `  ${d.id} [${d.targets.join('/')}]${d.aliases?.length ? ` (${d.aliases.join(', ')})` : ''}${d.inCard === false ? ' · command only' : ''} · ${d.doc ?? (typeof d.label === 'string' ? d.label : '')}`)].join('\n');
  }
  const w = words[0].toLowerCase();
  let t: MapTarget | string;
  if (w === 'line') {
    const pts = parseLine(ctx, words.slice(1));
    if (typeof pts === 'string') return pts === 'drawn' ? 'error: pass the points: map actions line x1 z1 x2 z2' : pts;
    t = { kind: 'line', id: 'line', ax: pts[0].ax, az: pts[0].az, name: 'the line', cat: 'line', points: pts };
  } else if (w === 'ship' || w === 'vehicle') {
    const m = findMarker(ctx, w, (words[1] ?? 'nearest').toLowerCase());
    if (!m) return `error: no ${w} on the map right now`;
    t = markerTarget(m);
  } else {
    const p = w === 'nearest' || w === 'plane' || w === 'sky' || (/^\d+$/.test(w) && words.length === 1) ? findSky(ctx, w === 'plane' ? (words[1] ?? 'nearest') : w) : null;
    t = p ? skyTarget(p) : placeTarget(ctx, words);
  }
  if (typeof t === 'string') return t;
  const all = mapActions.forTarget(t, ctx, [], false);
  if (!all.length) return `no map actions for ${t.name} (${t.kind})`;
  return [`${t.name} (${t.kind}${t.id ? ` ${t.id}` : ''}):`, ...all.map((v) => `  ${v.def.id} · ${v.label}${v.def.inCard === false ? ' (command)' : ''}`)].join('\n');
}

// ─────────────────────────────── slice C: layers, time, search, lines, events ───────────────────────────────

function layersCmd(ctx: GameContext, args: string[]): string {
  const m = nav(ctx).mapScreen;
  if (!m) return 'error: no map';
  const word = (args[0] ?? '').toLowerCase();
  if (word && (LAYER_IDS as readonly string[]).includes(word)) {
    const id = word as keyof MapLayers;
    const w = (args[1] ?? '').toLowerCase();
    m.setLayer(id, w === 'on' ? true : w === 'off' ? false : !m.layerState()[id]);
  } else if (word === 'all' || word === 'none') for (const k of LAYER_IDS) m.setLayer(k, word === 'all');
  else if (word) return `error: map layer <${LAYER_IDS.join(' | ')} | all | none> [on|off]`;
  const s = m.layerState();
  return `map layers: ${LAYER_IDS.map((k, i) => `${i + 1} ${k} ${s[k] ? 'on' : 'off'}`).join(' · ')}`;
}

function timeCmd(ctx: GameContext, args: string[]): string {
  const m = nav(ctx).mapScreen;
  if (!m) return 'error: no map';
  const w = (args[0] ?? '').toLowerCase();
  if (w === 'freeze' || w === 'pause' || w === '0') {
    m.setTimeOverride(null);
    m.setFreeze(true);
  } else if (w === 'slow' || w === 'reset' || w === 'default') {
    m.setFreeze(false);
    m.setTimeOverride(null);
  } else if (w === 'live' || w === 'full' || w === '1') {
    m.setFreeze(false);
    m.setTimeOverride(1);
  } else if (w) {
    const v = num(w);
    if (!Number.isFinite(v)) return 'error: map time <0..1 | freeze | slow | live> (the world speed while the map is open; default 0.1)';
    m.setFreeze(false);
    m.setTimeOverride(v);
  }
  const s = m.timeScale();
  return `map time: the world runs at ${Math.round(s * 100)} % while the map is open${s === 0 ? ' (frozen)' : ''} · wait N inside the map counts game time (at 10 %: wait 1 = 10 real s)`;
}

function searchCmd(ctx: GameContext, args: string[], pick: boolean): string {
  const text = args.join(' ').trim();
  if (!text) return `error: map ${pick ? 'find' : 'search'} <text> (places, biomes, flights, ships)`;
  const err = openMap(ctx);
  if (err) return err;
  const m = nav(ctx).mapScreen;
  if (!m) return 'error: no map';
  const hits = m.search(text);
  if (!hits.length) return `nothing called "${text}"`;
  if (pick) return `${m.pickHit(hits[0])} · ${report(ctx)}`;
  m.toggleSearch(true, text);
  return [`map search "${text}": ${hits.length} result${hits.length > 1 ? 's' : ''}`, ...hits.map((h, i) => `  ${i + 1}. ${h.icon} ${h.name} · ${h.sub} (${h.kind}${h.kind === 'plane' ? ` ${h.id}` : ''})`), '(map find <text> selects the first)'].join('\n');
}

function lineCmd(ctx: GameContext, args: string[]): string {
  const pts = parseLine(ctx, args);
  if (typeof pts === 'string') return pts === 'drawn' ? 'error: map line x1 z1 x2 z2 [x3 z3 …] | <place> to <place>' : pts;
  const err = openMap(ctx);
  if (err) return err;
  const m = nav(ctx).mapScreen;
  if (!m) return 'error: no map';
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const p of pts) {
    minX = Math.min(minX, p.ax);
    maxX = Math.max(maxX, p.ax);
    minZ = Math.min(minZ, p.az);
    maxZ = Math.max(maxZ, p.az);
  }
  const span = Math.max(300, maxX - minX, maxZ - minZ);
  m.setView((minX + maxX) / 2, (minZ + maxZ) / 2 + span * 0.12, Math.min(2, (Math.min(window.innerWidth, window.innerHeight) * 0.6) / span), false);
  m.showLine(pts);
  return `📏 line of ${pts.length} points on the map · its card: ${m.viewState().actions.join(', ') || '(no line actions)'} · map act <action> line ${pts.map((p) => `${Math.round(p.ax)} ${Math.round(p.az)}`).join(' ')}`;
}

function eventsCmd(ctx: GameContext): string {
  const list = mapEvents.list([]);
  if (!list.length) return 'map events: nothing has blown up yet (explosions, meteors, crashes and chaos events show here as rings)';
  const f = nav(ctx).focusAbs();
  const now = mapEvents.now();
  return ['map events (newest first; map cut <#> films one):', ...list.slice(0, 20).map((e) => `  #${e.seq} ${EVENT_STYLE[e.kind]?.icon ?? '💥'} ${e.label || EVENT_STYLE[e.kind]?.word || e.kind} · ${Math.round(e.ax)} ${Math.round(e.az)} · r ${Math.round(e.r)} m · ${(len2(e.ax - f.x, e.az - f.z) / 1000).toFixed(1)} km · ${Math.round(now - e.t0)} s ago${e.glow ? ' · live' : ''}`)].join('\n');
}

function pickCmd(ctx: GameContext, sys: MapFeature, args: string[]): string {
  const k = (args[0] ?? 'point').toLowerCase();
  const say = (text: string) => ctx.events.emit('toast', { text, ms: 3000 });
  const fmt = (p: MapPoint) => `${Math.round(p.ax)} ${Math.round(p.az)}`;
  if (k === 'cancel') {
    sys.cancelPick();
    return 'pick cancelled';
  }
  let ok = false;
  if (k === 'point') ok = sys.pickPoint((p) => say(p ? `📍 picked ${fmt(p)}` : 'pick cancelled'), { title: 'Pick a spot (test)' });
  else if (k === 'line') ok = sys.pickLine((pts) => say(pts ? `📏 ${pts.length} points: ${pts.map(fmt).join(' → ')}` : 'pick cancelled'), { title: 'Draw a line (test)', maxPoints: num(args[1]) || undefined });
  else if (k === 'target') {
    const kinds = (args.slice(1).length ? args.slice(1) : ['plane', 'ship', 'place', 'ground']).filter((w): w is MapTargetKind => ['plane', 'ship', 'place', 'ground', 'vehicle'].includes(w));
    ok = sys.pickTarget(kinds, (t) => say(t ? `🎯 ${t.kind} ${t.name} at ${Math.round(t.ax)} ${Math.round(t.az)}` : 'pick cancelled'), { title: 'Pick a target (test)' });
  } else return 'error: map pick point | line [maxPoints] | target [plane ship place ground] | cancel';
  return ok ? `picking a ${k} on the map (the result is toasted; Esc cancels)` : 'error: the map cannot open now';
}

/** The feature instance (pick / cut commands), found through ctx.features.map. */
let feature: MapFeature | null = null;

function mapCmd(args: string[], _raw: string, ctx: GameContext): string {
  const n = nav(ctx);
  const sub = args[0] ?? '';
  if (!sub || sub === 'state' || sub === 'here') return report(ctx);
  if (sub === 'act' || sub === 'do') return mapAct(ctx, args.slice(1));
  if (sub === 'actions') return mapActionsList(ctx, args.slice(1));
  if (sub === 'layers' || sub === 'layer') return layersCmd(ctx, args.slice(1));
  if (sub === 'time' || sub === 'freeze') return timeCmd(ctx, sub === 'freeze' ? [args[1] === 'off' ? 'slow' : 'freeze'] : args.slice(1));
  if (sub === 'search') return searchCmd(ctx, args.slice(1), false);
  if (sub === 'find') return searchCmd(ctx, args.slice(1), true);
  if (sub === 'line') return lineCmd(ctx, args.slice(1));
  if (sub === 'events' || sub === 'chaos') return eventsCmd(ctx);
  if (sub === 'cut') {
    const w = args[1] ?? 'last';
    const e = w === 'last' || w === 'latest' ? mapEvents.latest() : mapEvents.bySeq(Number(w.replace('#', '')));
    if (!e) return 'error: no such ring (map events lists them)';
    return feature ? feature.cutTo(e) : 'error: map feature off';
  }
  if (sub === 'pick') return feature ? pickCmd(ctx, feature, args.slice(1)) : 'error: map feature off';
  if (sub === 'ship' || sub === 'ships') {
    const m = findMarker(ctx, 'ship', (args[1] ?? 'nearest').toLowerCase());
    if (!m) return `error: no ships on the map yet (${mapMarkers.providers().length ? 'none in reach' : 'SH01 registers them with registerMapMarkers'})`;
    const err = openMap(ctx);
    if (err) return err;
    const s = n.mapScreen;
    if (!s) return 'error: no map';
    s.setView(m.ax, m.az, Math.max(s.viewState().ppm, 0.05), false);
    s.selectMarker(m);
    return `${report(ctx)} · 🚢 ${m.name}: ${s.viewState().actions.join(', ')}`;
  }
  if (sub === 'plane' || sub === 'sky') {
    // open the map on a sky plane with its card (Shoot down, Ram, Meteor it, Nuke…)
    const p = findSky(ctx, (args[1] ?? 'nearest').toLowerCase());
    if (!p) return 'error: no sky plane right now (they fly over the whole world: wait a few seconds)';
    const err = openMap(ctx);
    if (err) return err;
    const m = n.mapScreen;
    if (!m?.selectSkyPlane(p.id)) return 'error: that plane is gone';
    return `${report(ctx)} · ✈ ${p.name} #${p.id}, ${Math.round(p.alt)} m up: ${m.viewState().actions.join(', ')}`;
  }
  if (sub === 'close') {
    n.dismissMap();
    return 'map closed';
  }
  if (sub === 'open' || sub === 'world' || sub === 'center' || sub === 'centre' || sub === 'zoom' || sub === 'pin' || sub === 'show') {
    const err = openMap(ctx);
    if (err) return err;
    const m = n.mapScreen;
    if (!m) return 'error: no map';
    if (sub === 'open') {
      const ppm = num(args[1]);
      if (Number.isFinite(ppm)) {
        const f = n.focusAbs();
        m.setView(f.x, f.z, ppm, false);
      }
      return report(ctx);
    }
    if (sub === 'world') {
      // every ring at once: the 700 km border (ring 4, absurd) fits the shorter side of the screen
      const ppm = num(args[1]);
      if (Number.isFinite(ppm)) m.setView(0, -CONFIG.terrain.rings.radii[3] * 0.057, ppm, false); // T3 hook (IN rings ×10)
      else m.showWorld(false);
      return report(ctx);
    }
    if (sub === 'zoom') {
      const ppm = num(args[1]);
      if (!Number.isFinite(ppm)) return 'error: map zoom <px per metre> (0.0002 = whole world … 5 = street)'; // T3 hook (IN rings ×10)
      const v = m.viewState();
      m.setView(v.cx, v.cz, ppm, false);
      return report(ctx);
    }
    const r = args[1] === 'me' ? (() => {
      const f = n.focusAbs();
      return { ax: f.x, az: f.z, name: 'you', rest: args.slice(2) } as { ax: number; az: number; id?: string; name: string; rest: string[] };
    })() : resolve(ctx, args.slice(1));
    if (!r) return `error: map ${sub} <x> <z> | <place id | name | biome key> [ppm]`;
    if (sub === 'pin') {
      m.setView(r.ax, r.az, undefined, false);
      const p = m.dropPin(r.ax, r.az);
      return `📍 pin at ${Math.round(r.ax)} ${Math.round(r.az)}: ${p.name} · ${p.blurb ?? ''}`;
    }
    const ppm = num(r.rest[0]);
    if (r.id) m.selectEntry(r.id);
    m.setView(r.ax, r.az, Number.isFinite(ppm) ? ppm : undefined, false);
    return report(ctx);
  }
  if (sub === 'go' || sub === 'tp' || sub === 'teleport') {
    const r = resolve(ctx, args.slice(1));
    if (!r) return 'error: map go <x> <z> | <place id | name | biome key> [ground | 500 | 3000 | 10000 | agl N]';
    const alt = parseAlt(r.rest);
    if (r.id) return n.teleport(r.id, alt);
    return n.teleportAbs({ ax: r.ax, az: r.az, agl: alt ?? 0, name: r.name });
  }
  if (sub === 'surprise' || sub === 'random') {
    const ri = args.indexOf('ring');
    const ring = ri >= 0 ? num(args[ri + 1]) : NaN;
    return n.surprise(Number.isFinite(ring) ? Math.max(0, Math.min(4, Math.round(ring))) : undefined);
  }
  if (sub === 'island' || sub === 'islands' || sub === 'isle') return islandCmd(ctx, args.slice(1));
  if (sub === 'biome') {
    const x = num(args[1]);
    const z = num(args[2]);
    const v = n.mapScreen?.viewState();
    const ax = Number.isFinite(x) ? x : v?.cx ?? 0;
    const az = Number.isFinite(z) ? z : v?.cz ?? 0;
    const d = n.describePoint(ax, az);
    return `${d.icon} ${d.name} · ${d.blurb}`;
  }
  return `error: ${MAP_USAGE}`;
}

/**
 * U02 × O02 · `map island [nearest | <type> | <name | key>] [ppm]`: the map opens on that island (its badge selected:
 * name, type, size, the card's teleport / actions). Searched within 60 km of the focus, then the islands paged in.
 */
function islandCmd(ctx: GameContext, args: string[]): string {
  const n = nav(ctx);
  const ppmArg = num(args[args.length - 1]);
  const words = (Number.isFinite(ppmArg) ? args.slice(0, -1) : args).join(' ').toLowerCase().trim();
  const f = n.focusAbs();
  const near = islandsNear(f.x, f.z, 60000, 400).map((e) => e.island);
  const isType = (ISLAND_TYPES as readonly string[]).includes(words);
  let I: Island | undefined;
  if (!words || words === 'nearest') I = near[0];
  else if (isType) I = near.find((x) => x.type === words);
  else {
    const hit = (x: Island) => x.key === words || x.name.toLowerCase() === words;
    I = near.find(hit) ?? near.find((x) => x.name.toLowerCase().includes(words));
    if (!I) forEachSeenIsland((x) => {
      if (!I && (hit(x) || x.name.toLowerCase().includes(words))) I = x;
    });
  }
  if (!I) return `error: no island ${words ? `"${words}" ` : ''}within 60 km (map island [nearest | ${ISLAND_TYPES.join(' | ')} | <name>] [ppm])`;
  const err = openMap(ctx);
  if (err) return err;
  const m = n.mapScreen;
  if (!m) return 'error: no map';
  const o = ctx.origin.offset;
  const p = n.entry(`island.${I.key}`) ?? n.adoptPlace(islandPoi(I, o.x, o.z));
  m.selectEntry(p.id);
  m.setView(I.ax, I.az, Number.isFinite(ppmArg) ? ppmArg : 0.08, false);
  const d = len2(I.ax - f.x, I.az - f.z);
  return `${p.icon} ${I.name} · ${I.type} island · ${isleSize(I)} · ${(d / 1000).toFixed(1)} km away · entry ${p.id} (map go ${p.id} | island ${I.key} go)`;
}

const MAP_USAGE =
  'map [island [nearest|type|name] | open [ppm] | close | world | center <x z | place> [ppm] | zoom <ppm> | pin <x z | place> | go <x z | place> [ground|500|3000|10000] | surprise [ring N] | biome [x z] | plane [nearest|id|type|flight] | ship [nearest|id|name] | act <action> <target> | actions [target] | line x1 z1 x2 z2 … | search <text> | find <text> | layers [<layer> on|off] | time [0.1|freeze|live] | events | cut [#|last] | pick point|line|target]';

registerAgentCommand(
  'map',
  (args, raw, ctx) => {
    feature ??= (ctx.features.map as unknown as MapFeature | undefined) ?? null;
    return mapCmd(args, raw, ctx);
  },
  `${MAP_USAGE} · the live god map (zoom out to 5,000 km, 27 biomes in colour, ring borders); every plane in the sky (clustered), ships, every explosion as a ring (map cut films one); the world runs at 10 % while it is open; map actions on places, pins, planes, ships and lines: \`map act meteor 1200 -800\`, \`map act shootdown nearest\`, \`map act teleport3k violet\`, \`map act meteorrain line 0 -300 600 -300\` (ABSOLUTE coordinates)`,
  { feature: NAME },
);

// ─────────────────────────────── god menu (G01): Time → Map, Chaos → Map ───────────────────────────────

const screen = () => (feature ? nav(feature.ctx).mapScreen : null);

registerGodItem({
  id: 'map.time', tab: 'time', section: 'Map', label: 'World speed while the map is open', icon: '🗺️', feature: NAME, kind: 'choice',
  options: [{ value: 'freeze', label: 'Frozen' }, { value: 'slow', label: '10 %' }, { value: 'live', label: 'Full speed' }],
  get: () => {
    const s = screen()?.timeScale() ?? CONFIG.nav.mapTimeScale ?? 0.1;
    return s <= 0 ? 'freeze' : s >= 0.999 ? 'live' : 'slow';
  },
  set: (v) => {
    if (feature) timeCmd(feature.ctx, [String(v)]);
  },
  command: 'map time slow',
});
registerGodItem({
  id: 'map.rings', tab: 'chaos', section: 'Map', label: 'Explosion rings on the map', icon: '💥', feature: NAME, kind: 'toggle',
  get: () => screen()?.layerState().chaos ?? true,
  set: (v) => screen()?.setLayer('chaos', !!v),
  command: 'map layer chaos on',
});
registerGodItem({
  id: 'map.cutlast', tab: 'chaos', section: 'Map', label: 'Film the last explosion', icon: '🎬', feature: NAME, kind: 'button',
  onPress: () => {
    const e = mapEvents.latest();
    if (!feature) return;
    if (!e) {
      feature.ctx.events.emit('toast', { text: '💥 Nothing has blown up yet', ms: 1600 });
      return;
    }
    const r = feature.cutTo(e);
    if (r.startsWith('error')) feature.ctx.events.emit('toast', { text: r.replace(/^error:?\s*/, ''), ms: 1800 });
  },
  command: 'map cut last',
});

registerAgentState('map', (ctx) => {
  const n = ctx.nav as unknown as Nav;
  const v = n.mapScreen?.viewState();
  return v
    ? { open: n.mapOpen, cx: v.cx, cz: v.cz, ppm: v.ppm, level: v.level, selected: v.selected, sky: v.sky, live: v.live, marker: v.marker, line: v.line, actions: v.actions, tiles: v.tiles, picking: v.picking, time: v.time, layers: v.layers, planes: v.planes, clusters: v.clusters, ships: v.ships, rings: v.rings, islands: v.islands, events: mapEvents.list([]).length, overlays: mapOverlays.summary() }
    : { open: false, events: mapEvents.list([]).length, overlays: mapOverlays.summary() };
});

export type { MapEventInput, MapPickOptions, MapPoint };
