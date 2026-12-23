import './nav.css';
import * as THREE from 'three';
import { CONFIG } from '../config';
import type { GameContext, INav, MapOverlay } from '../game/contracts';
import { registry, type Handoff, type PlaceDef } from '../game/registry';
import { BIOMES } from '../terrain/biomes/registry';
import { RING_WORDS } from '../terrain/biomes/types';
import { biomeSearchKm, findBiome as findBiomeSite, sampleBiome } from '../terrain/gen/field';
import type { Pose } from '../world/types';
import type { MapScreen } from '../ui/map/MapScreen';
import { mapOverlays } from '../ui/map/overlays';
import { compassOf, formatDistance } from './format';
import { type GraphSource, NavGraph, type RawPath } from './NavGraph';
import { decodeDiscovered, encodeDiscovered, iconFor, makePoi, type NavPoi, type PoiSource, type SavedPoi } from './pois';
import { Ribbon } from './Ribbon';
import { Route, type TurnDir } from './Route';
import { TurnCard } from './TurnCard';
import { len2 } from '../core/math';
import { navGraphSources, navGraphsVersion } from '../terrain/navGraphs'; // T3 hook (B05-c): salt highways in A*

type NextTurn = { direction: TurnDir; distance: number };

/** U02 teleport request: an ABSOLUTE point + how to arrive. */
export interface TeleportTarget {
  /** U02 slice C: arrive in a jet whatever you are (strafe runs from the map: on foot / the hero too). */
  jet?: boolean;
  /** U02: arrive as this registered playable (any Become id; G02's `as`, behind the warp cover). */
  as?: string;
  ax: number;
  az: number;
  /** Real surface height to land on (road / deck pose), else the ground there. */
  ay?: number;
  /** m above the ground (0 = on the ground). */
  agl?: number;
  /** Heading on arrival (deg, 0 = north); default: the travel direction. */
  heading?: number;
  /** LOCAL yaw on arrival (used when no heading). */
  yaw?: number;
  speed?: number;
  name: string;
}

/** The jets the map's "fly in" becomes (T7 P01 Viper first, the private jet before jets existed). */
const FLY_IN = ['plane.viper', 'jet.viper', 'plane.bizjet'];

/**
 * Navigation (SPEC-PART2 §3, SPEC-PART3 §2): points of interest (city + terrain + highways, discovery + save),
 * A* directions over the combined city + highway graph, the chevron road ribbon, the top-centre turn card,
 * the Map screen (src/ui/map) and teleport. Runtime state is LOCAL (contract); the graph, POIs and routes are
 * kept in ABSOLUTE coordinates internally, so a floating-origin shift only moves the exposed `route` polyline.
 */
export class Nav implements INav {
  readonly name = 'nav';
  pois: NavPoi[] = [];
  route: THREE.Vector3[] | null = null;
  destination: NavPoi | null = null;
  nextTurn: NextTurn | null = null;
  mapOpen = false;

  /** Combined graph (absolute coordinates) — null until first needed. */
  graph: NavGraph | null = null;
  /** Active route (absolute coordinates). */
  active: Route | null = null;
  /** Last A* timing (ms) and expansions, for the debug panel / smoke tests. */
  stats = { routeMs: 0, buildMs: 0, expansions: 0, nodes: 0, edges: 0, routes: 0, rebuilds: 0 };

  private graphSig = '';
  private graphBuiltAt = -1e9;
  private ribbon: Ribbon | null = null;
  private card: TurnCard | null = null;
  private map: MapScreen | null = null;
  private poiMap = new Map<string, NavPoi>();
  /** U02: registry places (biomes, airports, seas…) as map entries, refreshed when the map opens. */
  private placeMap = new Map<string, NavPoi>();
  private places: NavPoi[] = [];
  /** U02: the point dropped on the map (long-press / right-click / pad A on empty ground). */
  private pin: NavPoi | null = null;
  private merged: NavPoi[] = [];
  private mergedDirty = true;
  private tpHandoff: Handoff = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true };
  private saved = new Map<string, SavedPoi>();
  private discovered = new Set<string>();
  private pausedByMap = false;
  private poiT = 0;
  private offT = 0;
  private wrongT = 0;
  private lastRecalc = -1e9;
  private lastExtend = 0;
  private extendSig = '';
  private forceRecalc = false;
  private trimmed = 0;
  private rerouteFlash = 0;
  private prefetchT = 0;
  private inited = false;
  private tmpV = new THREE.Vector3();

  constructor(private ctx: GameContext) {
    // Registered before the UI's menu navigator (built in ui.init) so map keys never reach the pause menu below.
    window.addEventListener('keydown', (e) => this.map?.onKey(e), true);
  }

  async init(): Promise<void> {
    if (this.inited) return;
    this.inited = true;
    const { ctx } = this;
    for (const s of ctx.save.data.discovered ?? []) {
      const d = decodeDiscovered(s);
      if (!d) continue;
      this.discovered.add(d.id);
      if (d.pose) this.saved.set(d.id, d);
    }
    this.ribbon = new Ribbon();
    ctx.engine.scene.add(this.ribbon.mesh);
    this.card = new TurnCard();
    const root = document.getElementById('ui-root') ?? document.body;
    root.append(this.card.el);
    // T1 hook (Z12): the map screen is its own chunk (idle time after the title, the first open, or boot for recordings)
    const fetchMap = async () => {
      const { MapScreen } = await import('../ui/map/MapScreen');
      this.map ??= new MapScreen(this, ctx);
    };
    ctx.lazy?.addChunk('map', 'map', fetchMap);

    ctx.events.on('originShift', ({ delta }) => {
      if (this.route) for (const p of this.route) {
        p.x -= delta.x;
        p.z -= delta.z;
      }
      for (const p of this.poiMap.values()) {
        p.pose.position.x = p.ax - ctx.origin.offset.x;
        p.pose.position.z = p.az - ctx.origin.offset.z;
      }
      for (const p of this.placeMap.values()) {
        p.pose.position.x = p.ax - ctx.origin.offset.x;
        p.pose.position.z = p.az - ctx.origin.offset.z;
      }
      if (this.pin) {
        this.pin.pose.position.x = this.pin.ax - ctx.origin.offset.x;
        this.pin.pose.position.z = this.pin.az - ctx.origin.offset.z;
      }
    });
    ctx.events.on('carReset', () => {
      this.forceRecalc = true;
    });
    ctx.events.on('stateChanged', () => this.updateCard());
    ctx.events.on('modeChanged', () => this.updateCard());
    this.refreshPois();
    if (!ctx.lazy) await fetchMap();
    else if (ctx.lazy.eager) await ctx.lazy.load('map');
  }

  // ─────────────────────────────── geometry helpers ───────────────────────────────
  get offset(): THREE.Vector3 {
    return this.ctx.origin.offset;
  }

  /** Player focus (car, the plane in plane mode, else whatever you are: on foot, the hero…), absolute. */
  focusAbs(out = this.tmpV): THREE.Vector3 {
    const { ctx } = this;
    const o = ctx.origin.offset;
    const m = ctx.game.mode;
    if (m === 'plane' && ctx.planes?.state?.position) out.copy(ctx.planes.state.position);
    else if (m !== 'car' && this.otherFocus()) out.copy(this.fHandoff.position);
    else out.copy(ctx.vehicle.state.position);
    out.x += o.x;
    out.z += o.z;
    return out;
  }

  /** Heading of the player in radians (yaw convention: 0 faces +Z). */
  focusYaw(): number {
    const { ctx } = this;
    const m = ctx.game.mode;
    if (m !== 'car' && m !== 'plane' && this.otherFocus()) return this.fHandoff.yaw;
    const f = m === 'plane' && ctx.planes?.state?.forward ? ctx.planes.state.forward : ctx.vehicle.state.forward;
    return Math.atan2(f.x, f.z);
  }

  /** U02: the pose of a registered playable (on foot, hero…) into fHandoff; false when unavailable. */
  private fHandoff: Handoff = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true };
  private otherFocus(): boolean {
    try {
      this.ctx.control.handoff(this.fHandoff);
      return Number.isFinite(this.fHandoff.position.x) && Number.isFinite(this.fHandoff.position.z);
    } catch {
      return false;
    }
  }

  /** The Map screen (U02 commands / features), null before init. */
  get mapScreen(): MapScreen | null {
    return this.map;
  }

  /** Everything the map shows: POIs (city / terrain / highways / saved) + registry places + the dropped pin. */
  entries(): NavPoi[] {
    if (this.mergedDirty) {
      this.mergedDirty = false;
      const out = this.pois.slice();
      const ids = new Set(out.map((p) => p.id));
      for (const p of this.places) if (!ids.has(p.id)) out.push(p);
      if (this.pin) out.push(this.pin);
      this.merged = out;
    }
    return this.merged;
  }

  /** A map entry (POI, registry place or the pin) by id. */
  entry(id: string): NavPoi | undefined {
    return this.poiMap.get(id) ?? this.placeMap.get(id) ?? (this.pin?.id === id ? this.pin : undefined);
  }

  isDiscovered(id: string): boolean {
    return this.poiMap.get(id)?.discovered ?? this.discovered.has(id);
  }

  // ─────────────────────────────── POIs ───────────────────────────────
  refreshPois(): void {
    const { ctx } = this;
    const o = ctx.origin.offset;
    const seen = new Set<string>();
    let changed = false;
    const add = (id: string, name: string, icon: string | undefined, pose: Pose | undefined | null, source: PoiSource) => {
      if (!id || seen.has(id) || !pose?.position || !Number.isFinite(pose.position.x) || !Number.isFinite(pose.position.z)) return;
      seen.add(id);
      const ic = iconFor(id, name, icon);
      let p = this.poiMap.get(id);
      if (!p) {
        p = makePoi(id, name || id, ic, pose, o.x, o.z, source);
        this.poiMap.set(id, p);
        changed = true;
      } else {
        p.pose.position.x = pose.position.x;
        p.pose.position.y = pose.position.y;
        p.pose.position.z = pose.position.z;
        p.pose.yaw = pose.yaw;
        p.ax = pose.position.x + o.x;
        p.ay = pose.position.y;
        p.az = pose.position.z + o.z;
        p.name = name || id;
        p.icon = ic;
        if (p.source !== source) changed = true;
        p.source = source;
        p.live = true;
      }
      p.discovered = source === 'city' || this.discovered.has(id);
    };
    const data = ctx.world?.data;
    if (data) {
      for (const p of data.pois ?? []) add(p.id, p.name, undefined, p.pose, 'city');
      if (data.airport?.carPark) add('airport', 'Airport', '✈️', data.airport.carPark, 'city');
      if (data.spawn) add('garage', 'Garage', '🔧', data.spawn, 'city');
    }
    // air-defence sites (missiles): always known, always teleportable
    try {
      for (const p of ctx.missiles?.pois ?? []) add(p.id, p.name, p.icon, p.pose, 'city');
      for (const p of ctx.towers?.pois ?? []) add(p.id, p.name, p.icon, p.pose, 'city');
    } catch {
      /* missiles not ready */
    }
    try {
      for (const p of ctx.terrain?.pois ?? []) add(p.id, p.name, p.icon, p.pose, 'terrain');
    } catch {
      /* terrain not ready */
    }
    try {
      for (const p of ctx.highways?.pois ?? []) add(p.id, p.name, p.icon, p.pose, 'highway');
    } catch {
      /* highways not ready */
    }
    // discovered POIs only known from the save (network not regenerated there yet)
    for (const s of this.saved.values()) {
      if (seen.has(s.id) || !s.pose) continue;
      seen.add(s.id);
      let p = this.poiMap.get(s.id);
      if (!p) {
        p = makePoi(s.id, s.pose.name, s.pose.icon, { position: { x: s.pose.ax - o.x, y: s.pose.ay, z: s.pose.az - o.z }, yaw: s.pose.yaw }, o.x, o.z, 'saved');
        this.poiMap.set(s.id, p);
        changed = true;
      }
      p.live = false;
      p.discovered = true;
      p.pose.position.x = p.ax - o.x;
      p.pose.position.z = p.az - o.z;
    }
    // a city POI sharing its name with a generated one (the city 'Big Jump' vs the highway one) gets a suffix
    const names = new Set<string>();
    for (const p of this.poiMap.values()) if (p.source !== 'city' && seen.has(p.id)) names.add(p.name);
    for (const p of this.poiMap.values()) if (p.source === 'city' && names.has(p.name)) p.name = `${p.name} (City)`;
    for (const [id, p] of this.poiMap) {
      if (!seen.has(id) && p !== this.destination) {
        this.poiMap.delete(id);
        changed = true;
      }
    }
    if (changed || this.pois.length !== this.poiMap.size) {
      const order: Record<PoiSource, number> = { city: 0, highway: 1, terrain: 1, saved: 2, place: 3, pin: 4 };
      this.pois = Array.from(this.poiMap.values()).sort((a, b) => order[a.source] - order[b.source]);
      this.mergedDirty = true;
      this.map?.markDirty();
    }
  }

  // ─────────────────────────────── U02 · registry places + pin ───────────────────────────────
  /**
   * Z00 registry places (Teleport menu sources: W02 biomes, S02 airports, W01 seas…) as map entries, ABSOLUTE.
   * Providers can be slow on their first call (27 biome searches), so this runs when the map opens, not per frame.
   * Runway variants ("…-rwy") are folded into their airport (one pin per place).
   */
  refreshPlaces(): void {
    const { ctx } = this;
    const o = ctx.origin.offset;
    let list: readonly PlaceDef[] = [];
    try {
      list = registry.places(ctx);
    } catch (err) {
      console.warn('[nav] places failed', err);
    }
    const seen = new Set<string>();
    const out: NavPoi[] = [];
    for (const d of list) {
      // G02 mirrors the nav POIs into the registry (feature 'nav'): the map lists them itself
      // G07: the flat worlds are not on Earth's map (their places only carry the far floor's centre)
      if (!d || !d.id || d.feature === 'nav' || d.feature === 'flatworld' || seen.has(d.id) || this.poiMap.has(d.id) || d.id.endsWith('-rwy')) continue;
      if (!Number.isFinite(d.ax) || !Number.isFinite(d.az)) continue;
      seen.add(d.id);
      const hasY = typeof d.ay === 'number' && Number.isFinite(d.ay);
      const yaw = d.yaw ?? (d.arrive?.heading !== undefined ? Math.PI - (d.arrive.heading * Math.PI) / 180 : 0);
      let p = this.placeMap.get(d.id);
      if (!p) {
        p = makePoi(d.id, d.name || d.id, iconFor(d.id, d.name, d.icon), { position: { x: d.ax - o.x, y: hasY ? d.ay! : 0, z: d.az - o.z }, yaw }, o.x, o.z, 'place');
        this.placeMap.set(d.id, p);
      } else {
        p.ax = d.ax;
        p.az = d.az;
        p.ay = hasY ? d.ay! : 0;
        p.pose.position.x = d.ax - o.x;
        p.pose.position.y = p.ay;
        p.pose.position.z = d.az - o.z;
        p.pose.yaw = yaw;
        p.name = d.name || d.id;
        p.icon = iconFor(d.id, d.name, d.icon);
      }
      p.discovered = true;
      p.hasY = hasY;
      p.cat = d.category;
      p.ring = d.ring;
      p.blurb = d.blurb;
      p.arrive = d.arrive;
      out.push(p);
    }
    for (const id of Array.from(this.placeMap.keys())) if (!seen.has(id) && this.destination?.id !== id) this.placeMap.delete(id);
    this.places = out;
    this.mergedDirty = true;
    this.map?.markDirty();
  }

  /**
   * U02 × O02: make a map-made entry (a far island the place providers don't list) a real place so the card, teleport,
   * directions and the map actions find it by id. Kept until the next `refreshPlaces` (map open) unless it is the
   * destination. The LOCAL pose is rebuilt from ax/az now (the entry may have been cached across origin shifts).
   */
  adoptPlace(p: NavPoi): NavPoi {
    const have = this.entry(p.id);
    if (have) return have;
    const o = this.ctx.origin.offset;
    p.pose.position.x = p.ax - o.x;
    p.pose.position.z = p.az - o.z;
    this.placeMap.set(p.id, p);
    this.places.push(p);
    this.mergedDirty = true;
    this.map?.markDirty();
    return p;
  }

  /** The biome + ring under an ABSOLUTE point, for pins and the map's readouts. */
  describePoint(ax: number, az: number): { name: string; icon: string; ring: number; key: string; blurb: string } {
    let name = 'Somewhere';
    let icon = '📍';
    let ring = 0;
    let key = '';
    try {
      const m = sampleBiome(ax, az);
      const d = BIOMES[m.a];
      if (d) {
        name = d.name;
        icon = d.icon;
        key = d.key;
      }
      ring = m.ring;
    } catch {
      /* no biome field */
    }
    const f = this.focusAbs();
    const dist = len2(ax - f.x, az - f.z);
    const units = this.ctx.settings.values.units;
    const blurb = `ring ${ring} · ${RING_WORDS[Math.max(0, Math.min(4, ring))]} · ${formatDistance(dist, units)} ${compassOf(ax - f.x, az - f.z)} of you · ${Math.round(ax)} ${Math.round(az)}`;
    return { name, icon, ring, key, blurb };
  }

  /**
   * 🎲 Surprise me: a random biome (ring ≥ 2 three times as likely as the realistic ones, never the one you are in),
   * its nearest site, 500 m up, facing outward (deeper into the weirdness). `ring` limits the draw to one ring.
   */
  surprise(ring?: number): string {
    const { ctx } = this;
    const f = this.focusAbs();
    const fx = f.x;
    const fz = f.z;
    let here = -1;
    try {
      here = sampleBiome(fx, fz).a;
    } catch {
      here = -1;
    }
    const pool: { i: number; w: number }[] = [];
    let sum = 0;
    BIOMES.forEach((d, i) => {
      if (d.centre || i === here || (ring !== undefined && d.ring !== ring)) return;
      const w = d.ring >= 2 ? 3 : d.ring === 1 ? 2 : 1;
      pool.push({ i, w });
      sum += w;
    });
    for (let tries = 0; tries < 4 && pool.length; tries++) {
      let u = Math.random() * sum;
      let pick = pool[pool.length - 1];
      for (const p of pool) if ((u -= p.w) < 0) {
        pick = p;
        break;
      }
      const d = BIOMES[pick.i];
      const maxKm = biomeSearchKm(); // T3 hook (IN rings ×10): every ring is in reach (ring 4 starts ~700 km out)
      const s = ctx.terrain?.findBiome ? ctx.terrain.findBiome(d.key, fx, fz, maxKm) : findBiomeSite(d.key, fx, fz, CONFIG.game.seed, maxKm * 1000);
      if (!s) continue;
      const out = ((Math.atan2(s.ax, -s.az) * 180) / Math.PI + 360) % 360;
      return this.teleportAbs({ ax: s.ax, az: s.az, agl: 500, heading: Math.round(out), name: `${d.icon} ${d.name}` });
    }
    return ring !== undefined ? `error: no ring ${ring} biome within reach` : 'error: no biome within reach';
  }

  /** Drop the map pin at an ABSOLUTE point (replaces the previous one). */
  setPin(ax: number, az: number): NavPoi {
    const o = this.ctx.origin.offset;
    const d = this.describePoint(ax, az);
    const keep = this.pin && this.destination?.id === 'pin' ? this.pin : null;
    const p = makePoi('pin', d.name, '📍', { position: { x: ax - o.x, y: 0, z: az - o.z }, yaw: 0 }, o.x, o.z, 'pin');
    p.cat = 'pin';
    p.ring = d.ring;
    p.blurb = `${d.icon} ${d.blurb}`;
    if (keep) this.clearRoute();
    this.pin = p;
    this.mergedDirty = true;
    this.map?.markDirty();
    return p;
  }

  private checkDiscovery(): void {
    const { ctx } = this;
    if (ctx.game.state !== 'driving') return;
    if (!ctx.vehicle.active && ctx.game.mode !== 'plane') return;
    const f = this.focusAbs();
    const r = CONFIG.nav.discoverRadius;
    for (const p of this.poiMap.values()) {
      if (p.discovered) continue;
      const dx = p.ax - f.x;
      const dz = p.az - f.z;
      if (dx * dx + dz * dz < r * r && Math.abs(p.ay - f.y) < 300) this.discover(p);
    }
  }

  private discover(p: NavPoi): void {
    const { ctx } = this;
    p.discovered = true;
    this.discovered.add(p.id);
    const entry = encodeDiscovered(p);
    const d = decodeDiscovered(entry);
    if (d?.pose) this.saved.set(p.id, d);
    ctx.save.update((s) => {
      s.discovered = s.discovered.filter((x) => x.split('|')[0] !== p.id);
      s.discovered.push(entry);
      if (s.discovered.length > 500) s.discovered.splice(0, s.discovered.length - 500);
    });
    ctx.events.emit('poiDiscovered', { id: p.id, name: p.name });
    ctx.events.emit('toast', { text: `${p.icon} Discovered: ${p.name}`, ms: 3200 });
    ctx.events.emit('vibrate', { pattern: [20, 40, 30] });
    this.map?.markDirty();
  }

  // ─────────────────────────────── graph ───────────────────────────────
  private graphSignature(): string {
    const { ctx } = this;
    const r = ctx.world?.data?.roads;
    let hw = '';
    try {
      const g = ctx.highways?.graph;
      hw = `${ctx.highways?.graphVersion ?? 0}|${g?.nodes?.length ?? 0}|${g?.edges?.length ?? 0}`;
    } catch {
      hw = 'x';
    }
    // T3 hook (B05-c): extra graphs (salt highways between their spur gates) rebuild the graph when they change
    return `${r?.nodes?.length ?? 0}|${r?.edges?.length ?? 0}|${hw}|${navGraphsVersion()}`;
  }

  /** (Re)build the combined graph if the sources changed (at most once per `minInterval` s while a graph exists). */
  ensureGraph(minInterval = 0): NavGraph | null {
    const sig = this.graphSignature();
    const now = performance.now();
    if (this.graph && (sig === this.graphSig || now - this.graphBuiltAt < minInterval * 1000)) return this.graph;
    const { ctx } = this;
    const o = ctx.origin.offset;
    const sources: GraphSource[] = [];
    const city = ctx.world?.data?.roads;
    if (city) sources.push({ graph: city, ox: o.x, oz: o.z, hw: false });
    try {
      const hg = ctx.highways?.graph;
      if (hg && hg.nodes?.length) sources.push({ graph: hg, ox: o.x, oz: o.z, hw: true });
    } catch {
      /* highways not ready */
    }
    // T3 hook (B05-c): extra network graphs in ABSOLUTE coords (salt highways: their ends merge with the spur gates)
    for (const s of navGraphSources()) {
      try {
        const g = s.graph();
        if (g && g.nodes.length) sources.push({ graph: g, ox: 0, oz: 0, hw: true });
      } catch (err) {
        console.error(`[nav] graph source ${s.id} failed`, err);
      }
    }
    const t0 = performance.now();
    try {
      this.graph = NavGraph.build(sources, CONFIG.nav.mergeDistance, CONFIG.nav.joinDistance);
    } catch (err) {
      console.error('[nav] graph build failed', err);
      this.graph = null;
    }
    this.stats.buildMs = +(performance.now() - t0).toFixed(2);
    this.stats.rebuilds++;
    this.stats.nodes = this.graph?.nodeCount ?? 0;
    this.stats.edges = this.graph?.base.length ?? 0;
    this.graphSig = sig;
    this.graphBuiltAt = now;
    this.map?.markDirty();
    return this.graph;
  }

  // ─────────────────────────────── routing ───────────────────────────────
  setDestination(poiId: string | null): void {
    if (poiId === null) {
      this.clearRoute();
      return;
    }
    let p = this.entry(poiId);
    if (!p) {
      this.refreshPois();
      p = this.entry(poiId);
    }
    if (!p) {
      this.ctx.events.emit('toast', { text: 'Unknown destination' });
      return;
    }
    this.destination = p;
    const ok = this.computeRoute();
    if (ok && this.active) {
      const units = this.ctx.settings.values.units;
      this.ctx.events.emit('toast', { text: `🧭 Directions to ${p.name} · ${formatDistance(this.active.length, units)}` });
    }
    this.updateCard();
    this.map?.markDirty();
  }

  private clearRoute(): void {
    this.destination = null;
    this.active = null;
    this.route = null;
    this.nextTurn = null;
    this.offT = 0;
    this.wrongT = 0;
    this.ribbon?.setActive(false);
    this.updateCard();
    this.map?.markDirty();
  }

  private carState(): { x: number; y: number; z: number; fx: number; fz: number } {
    const { ctx } = this;
    const o = ctx.origin.offset;
    const v = ctx.vehicle.state;
    const fx = v.forward?.x ?? 0;
    const fz = v.forward?.z ?? 1;
    if (ctx.game.mode === 'plane' && ctx.planes?.state?.position) {
      const p = ctx.planes.state.position;
      const f = ctx.planes.state.forward;
      return { x: p.x + o.x, y: p.y, z: p.z + o.z, fx: f?.x ?? 0, fz: f?.z ?? 1 };
    }
    return { x: v.position.x + o.x, y: v.position.y, z: v.position.z + o.z, fx, fz };
  }

  /** Compute (or recompute) the route from the player to the destination. Returns false when there is none. */
  computeRoute(): boolean {
    const dest = this.destination;
    if (!dest) return false;
    const C = CONFIG.nav;
    const t0 = performance.now();
    const car = this.carState();
    const g = this.ensureGraph();
    let raw: RawPath | null = null;
    if (g && g.nodeCount > 0) {
      const start = g.snapStart(car.x, car.z, car.y, car.fx, car.fz, C.snapStart, C.snapFar);
      if (start) {
        const goal = g.nearest(dest.ax, dest.az, C.goalSnap, undefined, dest.ay);
        raw = g.route(start, goal, dest.ax, dest.az, car.fx, car.fz, C.uturnPenalty, C.maxExpansions);
        if (!raw && goal) raw = g.route(start, null, dest.ax, dest.az, car.fx, car.fz, C.uturnPenalty, C.maxExpansions);
        if (raw) {
          this.stats.expansions = raw.expansions;
          // off-road connector from the car onto the network
          if (start.dist > 8) {
            raw.pts.unshift(car.x, start.y, car.z);
            raw.node.unshift(-1);
            raw.offroad.unshift(1);
            raw.lat.unshift(0);
          }
          const n = raw.pts.length / 3;
          const ex = raw.pts[n * 3 - 3];
          const ez = raw.pts[n * 3 - 1];
          const endD = len2(ex - dest.ax, ez - dest.az);
          if (raw.partial && len2(car.x - dest.ax, car.z - dest.az) <= endD + 20) {
            raw = null; // already closer than anything the network reaches: head straight for it
          } else if (endD > C.arriveRadius * 0.6) {
            // last bit off the network (POI away from the road, or network not generated toward it yet)
            raw.offroad[raw.offroad.length - 1] = 1;
            raw.lat[raw.lat.length - 1] = 0;
            raw.pts.push(dest.ax, dest.ay, dest.az);
            raw.node.push(-1);
            raw.offroad.push(0);
            raw.lat.push(0);
          }
        }
      }
    }
    if (!raw) {
      raw = { pts: [car.x, car.y, car.z, dest.ax, dest.ay, dest.az], node: [-1, -1], offroad: [1, 0], lat: [0, 0], partial: true, uturnStart: false, cost: 0, expansions: 0 };
    }
    const route = new Route(raw, dest.ax, dest.az, g, C.turnAngleDeg);
    this.active = route;
    this.trimmed = 0;
    route.track(car.x, car.z);
    const o = this.ctx.origin.offset;
    const arr: THREE.Vector3[] = [];
    for (let i = 0; i < route.n; i++) arr.push(new THREE.Vector3(route.x[i] - o.x, route.y[i], route.z[i] - o.z));
    this.route = arr;
    this.offT = 0;
    this.wrongT = 0;
    this.lastRecalc = performance.now();
    this.lastExtend = this.lastRecalc;
    this.extendSig = this.graphSig;
    this.stats.routeMs = +(performance.now() - t0).toFixed(2);
    this.stats.routes++;
    this.ribbon?.setActive(true);
    this.updateNextTurn();
    this.map?.markDirty();
    return true;
  }

  private arrive(): void {
    const name = this.destination?.name ?? '';
    this.ctx.events.emit('toast', { text: `🏁 Arrived${name ? ` at ${name}` : ''}`, ms: 2600 });
    this.ctx.events.emit('vibrate', { pattern: [30, 60, 30] });
    this.clearRoute();
  }

  private updateNextTurn(): void {
    const r = this.active;
    if (!r) {
      this.nextTurn = null;
      return;
    }
    const m = r.nextManeuver();
    if (m) {
      const d = Math.max(0, m.s - r.s);
      this.nextTurn = { direction: m.dir !== 'arrive' && d > 1500 ? 'straight' : m.dir, distance: d };
    } else this.nextTurn = { direction: 'straight', distance: r.remaining };
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  update(dt: number): void {
    const { ctx } = this;
    const C = CONFIG.nav;
    this.poiT -= dt;
    if (this.poiT <= 0) {
      this.poiT = 0.5;
      this.refreshPois();
      this.checkDiscovery();
    }
    const driving = ctx.game.state === 'driving';
    if (driving && this.prefetchT >= 0) {
      this.prefetchT += ctx.engine.realDt;
      if (this.prefetchT > 8) {
        this.prefetchT = -1;
        try {
          this.map?.prefetch();
        } catch (err) {
          console.warn('[nav] map prefetch failed', err);
        }
      }
    }
    const carMode = ctx.game.mode === 'car';
    const r = this.active;
    if (r && this.destination && driving && carMode && ctx.vehicle.active) {
      const car = this.carState();
      const dest = this.destination;
      if (len2(car.x - dest.ax, car.z - dest.az) < C.arriveRadius) {
        this.arrive();
      } else if (this.forceRecalc) {
        this.forceRecalc = false;
        this.computeRoute();
      } else {
        const off = r.track(car.x, car.z);
        const onTail = r.offroad[Math.min(r.n - 1, r.seg)] === 1 && r.seg > 0;
        this.offT = off > (onTail ? 150 : C.offRouteDistance) ? this.offT + dt : 0;
        const v = ctx.vehicle.state.velocity;
        const sp = len2(v.x, v.z);
        const dir = r.dirAt(r.s);
        this.wrongT = sp > 6 && (v.x * dir.x + v.z * dir.z) / sp < -0.5 && !onTail ? this.wrongT + dt : 0;
        const now = performance.now();
        const canRecalc = now - this.lastRecalc > C.recalcMinInterval * 1000;
        if (canRecalc && (this.offT > C.offRouteTime || this.wrongT > 3)) {
          this.computeRoute();
          this.rerouteFlash = 1.4;
        } else if (r.partial && now - this.lastExtend > C.partialRefresh * 1000) {
          this.lastExtend = now;
          const sig = this.graphSignature();
          if (sig !== this.extendSig) this.computeRoute(); // the network grew toward the target
        } else {
          // trim the passed part of the exposed polyline (minimap draws what's left)
          const rt = this.route;
          while (rt && rt.length > 2 && this.trimmed < r.seg) {
            rt.shift();
            this.trimmed++;
          }
          this.updateNextTurn();
        }
      }
    }
    this.rerouteFlash = Math.max(0, this.rerouteFlash - dt);
    this.ribbon?.setActive(!!this.active && carMode);
    const o = ctx.origin.offset;
    const world = ctx.world;
    this.ribbon?.update(dt, this.active, o.x, o.z, world?.groundHeightAt ? (x, z) => world.groundHeightAt(x, z) : null);
    this.updateCard();
  }

  private updateCard(): void {
    const card = this.card;
    if (!card) return;
    const { ctx } = this;
    const r = this.active;
    const show = !!r && !!this.destination && !!this.nextTurn && ctx.game.state === 'driving' && ctx.game.mode === 'car' && !this.mapOpen;
    card.setVisible(show);
    if (!show || !r || !this.nextTurn || !this.destination) return;
    const units = ctx.settings.values.units;
    const t = this.nextTurn;
    const onTail = r.partial && r.offroad[Math.min(r.n - 1, r.seg)] === 1;
    const sub = this.rerouteFlash > 0 ? 'Rerouting…' : `${this.destination.name} · ${formatDistance(r.remaining, units)}${onTail ? ' · off-road' : ''}`;
    card.set(t.direction, t.distance < 8 && t.direction !== 'straight' ? 'Now' : formatDistance(t.distance, units), sub, t.distance < 60 && t.direction !== 'straight' && t.direction !== 'arrive', r.partial && t.direction !== 'arrive');
  }

  // ─────────────────────────────── teleport ───────────────────────────────
  /**
   * U02 / SPEC-PART4: nothing is gated. Every place teleports, discovered or not, in whatever you are (car, plane,
   * on foot, hero…); a wrecked car is rebuilt at the destination. Only a state that cannot play refuses.
   */
  canTeleport(p: NavPoi | undefined | null): { ok: boolean; reason: string } {
    if (!p) return { ok: false, reason: 'Unknown place' };
    const st = this.ctx.game.state;
    if (st === 'title' || st === 'garage' || st === 'boot') return { ok: false, reason: 'Start driving first' };
    return { ok: true, reason: '' };
  }

  /** Default arrival height of a map entry (m above the ground): registry places say, POIs are on the ground. */
  defaultAgl(p: NavPoi): number {
    return Math.max(0, p.arrive?.agl ?? 0);
  }

  /** Teleport to a map entry (POI / registry place / pin), at `agl` m above the ground (default: the entry's own). */
  teleport(poiId: string, agl?: number): string {
    const { ctx } = this;
    const p = this.entry(poiId);
    const chk = this.canTeleport(p);
    if (!p || !chk.ok) {
      ctx.events.emit('toast', { text: chk.reason });
      return `error: ${chk.reason}`;
    }
    if (this.destination?.id === poiId) this.clearRoute();
    const a = agl ?? this.defaultAgl(p);
    const pinned = p.source === 'pin';
    // G02: the teleporter (warp, streaming wait, arrive moving on a road, 2 km back facing the place when high up)
    const tp = ctx.features.teleport;
    if (tp) {
      this.closeMap();
      this.forceRecalc = true;
      const ring = p.ring;
      return tp.go(
        {
          id: p.id, name: p.name, icon: p.icon, ax: p.ax, az: p.az, ay: p.hasY && !pinned ? p.ay : undefined,
          yaw: p.source === 'place' || pinned ? undefined : p.pose.yaw, heading: p.arrive?.heading, agl: p.arrive?.agl, speed: p.arrive?.speed,
          ring, cat: p.cat, road: p.source === 'city' || p.source === 'highway', blurb: p.blurb,
        },
        { alt: agl === undefined ? 'auto' : a < 0.5 ? 'ground' : a },
      );
    }
    return this.teleportAbs({
      ax: p.ax,
      az: p.az,
      ay: p.hasY && !pinned ? p.ay : undefined,
      agl: a,
      heading: p.arrive?.heading,
      yaw: p.source === 'place' || pinned ? undefined : p.pose.yaw,
      speed: p.arrive?.speed,
      name: p.name,
    });
  }

  /**
   * Teleport anything the player controls to an ABSOLUTE point (any mode, any height). Ground vehicles asked to
   * arrive in the air come in a jet (crash-first: from there you dive into it); planes never arrive below
   * `teleportPlaneAgl`; characters drop / hover. Behind the UI fade; control lands in < 0.5 s (the vehicle's own
   * terrain-ready freeze holds a car until the ground under it has loaded).
   * G02 (src/features/teleport) takes over when present: this path is the ?no=teleport fallback.
   */
  teleportAbs(t: TeleportTarget): string {
    const { ctx } = this;
    if (!Number.isFinite(t.ax) || !Number.isFinite(t.az)) return 'error: bad coordinates';
    this.closeMap();
    // G02: one teleport flow for everything (an explicit heading / yaw = come in right there, no 2 km run-up)
    const tp = ctx.features.teleport;
    if (tp) {
      this.forceRecalc = true;
      const agl = Math.max(0, t.agl ?? 0);
      let ring = 0;
      try {
        ring = sampleBiome(t.ax, t.az).ring;
      } catch {
        ring = 0;
      }
      return tp.go(
        { name: t.name, icon: '📍', ax: t.ax, az: t.az, ay: t.ay, ring },
        { alt: agl < 0.5 ? 'ground' : agl, heading: t.heading, yaw: t.heading === undefined ? t.yaw : undefined, speed: t.speed, jet: t.jet, as: t.as },
      );
    }
    if (ctx.game.state === 'paused') ctx.game.resume();
    if (ctx.game.state !== 'driving') ctx.game.play();
    if (ctx.game.state !== 'driving') return 'error: cannot teleport now';
    const agl = Math.max(0, t.agl ?? 0);
    const active = ctx.control.active;
    const def = registry.playable(active.id);
    const flies = ctx.game.mode === 'plane' || !!def?.air;
    // cars, trucks, machines and ships can't hover: they come in a jet; characters (on foot, the hero) drop / hover
    const groundVehicle = ctx.game.mode === 'car' || (!!def && !flies && (def.group === 'Cars' || def.group === 'Trucks' || def.group === 'Machines' || def.group === 'Ships'));
    const flyIn = agl > 0.5 && (groundVehicle || (t.jet && !flies)) ? FLY_IN.find((id) => registry.playable(id)) : undefined;
    const air = flies || !!flyIn;
    const C = CONFIG.nav;
    const finalAgl = air ? Math.max(agl, C.teleportPlaneAgl) : agl;
    // heading: the place's, else keep travelling the way you went (from here toward the target)
    const f = this.focusAbs();
    let yaw: number;
    if (t.heading !== undefined && Number.isFinite(t.heading)) yaw = Math.PI - (t.heading * Math.PI) / 180;
    else if (t.yaw !== undefined && Number.isFinite(t.yaw)) yaw = t.yaw;
    else {
      const dx = t.ax - f.x;
      const dz = t.az - f.z;
      yaw = dx * dx + dz * dz > 1 ? Math.atan2(dx, dz) : this.focusYaw();
    }
    let done = false;
    const go = () => {
      if (done) return;
      done = true;
      try {
        const run = () => this.placeAt(t, finalAgl, yaw, air, flyIn);
        if (flyIn) void ctx.control.become(flyIn, { agl: finalAgl }).then(run, run);
        else run();
      } catch (err) {
        console.error('[nav] teleport failed', err);
      }
    };
    ctx.ui.fade(go);
    window.setTimeout(go, 1500);
    this.forceRecalc = true;
    const units = ctx.settings.values.units;
    const dist = formatDistance(len2(t.ax - f.x, t.az - f.z), units);
    return `teleporting to ${t.name} (${dist} ${compassOf(t.ax - f.x, t.az - f.z)})${finalAgl > 0.5 ? `, ${Math.round(finalAgl)} m up` : ''}${flyIn ? ` in the ${registry.playable(flyIn)?.name ?? 'jet'}` : ''} · control in ~1 s`;
  }

  private placeAt(t: TeleportTarget, agl: number, yaw: number, air: boolean, flyIn: string | undefined): void {
    const { ctx } = this;
    const o = ctx.origin.offset;
    const x = t.ax - o.x;
    const z = t.az - o.z;
    let g = 0;
    try {
      g = ctx.world.groundHeightAt(x, z);
    } catch {
      g = 0;
    }
    if (!Number.isFinite(g)) g = 0;
    const h = this.tpHandoff;
    // on a known surface (road deck, bridge) when it has one and we arrive on the ground; else the ground + agl
    const onDeck = agl < 0.5 && t.ay !== undefined && Number.isFinite(t.ay);
    const y = onDeck ? t.ay! + 0.4 : g + agl;
    h.position.set(x, y, z);
    h.agl = Math.max(0, y - g);
    h.grounded = !onDeck && agl < 0.5;
    h.yaw = yaw;
    h.pitch = 0;
    const def = registry.playable(flyIn ?? ctx.control.active.id);
    const sp = t.speed ?? (air ? def?.cruise ?? 0 : 0);
    h.velocity.set(Math.sin(yaw) * sp, 0, Math.cos(yaw) * sp);
    ctx.control.place(h);
    try {
      ctx.fx.clearAll();
      ctx.cameraRig.snap();
    } catch {
      /* fx / camera not ready */
    }
    try {
      ctx.terrain?.isReady?.(x, z, 160); // asks the colliders around the arrival point at once
    } catch {
      /* terrain not ready */
    }
    this.forceRecalc = true;
  }

  // ─────────────────────────────── map screen ───────────────────────────────
  openMap(): void {
    const { ctx } = this;
    if (this.mapOpen) return;
    const st = ctx.game.state;
    if (st !== 'driving' && st !== 'paused') return;
    if (!this.map) {
      if (ctx.lazy?.pending('map')) void ctx.lazy.load('map', () => ctx.game.state === st && this.map && this.openMap());
      return;
    }
    // U02 slice C: no pause any more: the world runs at 10 % behind the map (MapScreen holds time + blocks input),
    // so planes, ships and explosion rings move live. Opened from the pause menu it stays paused.
    this.pausedByMap = false;
    this.mapOpen = true;
    this.refreshPois();
    this.refreshPlaces();
    this.ensureGraph();
    this.updateCard();
    this.map.open();
  }

  /** ASK-T6-mxrdkz22: a feature's stroke on the map (ABSOLUTE, read live). Returns the remove fn. */
  addOverlay(owner: string, overlay: MapOverlay): () => void {
    return mapOverlays.add(owner, overlay);
  }

  /** Contract close (Game calls it on resume / menus): hide only, no state change. */
  closeMap(): void {
    if (!this.mapOpen) return;
    this.mapOpen = false;
    this.pausedByMap = false;
    this.map?.close();
    this.updateCard();
  }

  /** User closed the map (back button / Esc / N): return to where it was opened from. */
  dismissMap(): void {
    if (!this.mapOpen) return;
    const resume = this.pausedByMap;
    this.closeMap();
    if (resume && this.ctx.game.state === 'paused') this.ctx.game.resume();
  }

  /** Directions chosen on the map: set the route and get back to driving. */
  directionsFromMap(poiId: string): void {
    this.setDestination(poiId);
    this.closeMap();
    if (this.ctx.game.state === 'paused') this.ctx.game.resume();
  }

  dispose(): void {
    this.ribbon?.dispose();
    this.card?.el.remove();
    this.map?.dispose();
  }
}
