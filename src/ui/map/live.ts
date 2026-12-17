import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';

/**
 * U02 slice C · the map's live layers that other features feed:
 *  - marker providers (`registerMapMarkers`): ships (SH01), later anything else that moves on the map as a 'ship' /
 *    'vehicle' target (hull glyphs along their heading, clustered when crowded, tap = card with the target's actions);
 *  - the chaos log (`mapEvents`): every explosion / impact / crash of the world as an expanding ring in real time,
 *    plus persistent marks with a label (burning sites, rocket countdowns, incoming meteors) owners keep up to date.
 * Coordinates are ABSOLUTE (the map is absolute throughout). Owner: T2 (U02). Names below are frozen.
 */

export type MapMarkerKind = 'ship' | 'vehicle';

export interface MapMarker {
  /** Unique id inside its kind ('12', 'tanker-3'): `map act … ship <id>` and the card use it. */
  id: string;
  kind: MapMarkerKind;
  /** ABSOLUTE position. */
  ax: number;
  az: number;
  /** Compass heading (deg, 0 = north, 90 = east). */
  heading: number;
  name: string;
  /** Hull length (m): the glyph grows with it when zoomed in. */
  length?: number;
  /** m/s (card meta). */
  speed?: number;
  /** Card icon ('🚢'). */
  icon?: string;
  /** Glyph colour (CSS). */
  color?: string;
  /** One more line on the card ("Tanker lane · 312,000 t"). */
  sub?: string;
  /** Sinking / wrecked: greyed out, not selectable. */
  hit?: boolean;
  /** The object behind it (read duck-typed by the owner's actions). */
  ref?: unknown;
}

export interface MapMarkerProvider {
  /** `<feature>.<what>` ('ships.traffic'). */
  id: string;
  feature: string;
  kind: MapMarkerKind;
  /** The markers to show now (the provider may reuse its array / objects): called ≤ 10 Hz while the map is open. */
  list(ctx: GameContext): readonly MapMarker[];
}

const providers: MapMarkerProvider[] = [];
let markerVersion = 0;

/** Register a live marker source (SH01 ships: `registerMapMarkers({ id: 'ships.traffic', kind: 'ship', … })`). */
export function registerMapMarkers(p: MapMarkerProvider): void {
  if (!p || !p.id || typeof p.list !== 'function') {
    reportError('[map] registerMapMarkers needs an id and list()', p);
    return;
  }
  const prev = providers.find((x) => x.id === p.id);
  if (prev) {
    reportError(`[map] duplicate map marker provider "${p.id}" from "${prev.feature}" and "${p.feature}": the second one is ignored`);
    return;
  }
  providers.push(p);
  markerVersion++;
}

/** Every marker of the registered providers, gathered into `out` (reused); providers that throw are skipped. */
export function gatherMarkers(ctx: GameContext, out: MapMarker[], kind?: MapMarkerKind): MapMarker[] {
  out.length = 0;
  for (const p of providers) {
    if (kind && p.kind !== kind) continue;
    try {
      const l = p.list(ctx);
      for (let i = 0; i < l.length; i++) out.push(l[i]);
    } catch (err) {
      reportError(`[map] marker provider "${p.id}" (${p.feature}) failed`, err);
    }
  }
  return out;
}

/** T2-N07: a link drawn on the map between two ABSOLUTE points (portal pairs): a dashed arc + an end glyph each side. */
export interface MapLink {
  ax: number;
  az: number;
  bx: number;
  bz: number;
  /** CSS colours of the two ends (the arc fades from one to the other). */
  colorA: string;
  colorB: string;
  /** End glyph text ('A' / 'B'), optional. */
  labelA?: string;
  labelB?: string;
  /** Greyed (a shut ring). */
  dimA?: boolean;
  dimB?: boolean;
}

export interface MapLinkProvider {
  id: string;
  feature: string;
  /** Called ≤ 10 Hz while the map is open; may reuse its array / objects. */
  list(ctx: GameContext): readonly MapLink[];
}

const linkProviders: MapLinkProvider[] = [];

/** Register a link source (T2-N07 portal pairs). */
export function registerMapLinks(p: MapLinkProvider): void {
  if (!p || !p.id || typeof p.list !== 'function' || linkProviders.some((x) => x.id === p.id)) {
    reportError(`[map] bad or duplicate map link provider "${p?.id}"`);
    return;
  }
  linkProviders.push(p);
}

export function gatherLinks(ctx: GameContext, out: MapLink[]): MapLink[] {
  out.length = 0;
  for (const p of linkProviders) {
    try {
      const l = p.list(ctx);
      for (let i = 0; i < l.length; i++) out.push(l[i]);
    } catch (err) {
      reportError(`[map] link provider "${p.id}" (${p.feature}) failed`, err);
    }
  }
  return out;
}

export function hasLinkProviders(): boolean {
  return linkProviders.length > 0;
}

export const mapMarkers = {
  get version(): number {
    return markerVersion;
  },
  providers(): readonly MapMarkerProvider[] {
    return providers;
  },
  /** One marker by kind + id (null when gone). */
  find(ctx: GameContext, kind: MapMarkerKind, id: string): MapMarker | null {
    for (const p of providers) {
      if (p.kind !== kind) continue;
      try {
        for (const m of p.list(ctx)) if (m.id === id) return m;
      } catch {
        /* provider failed */
      }
    }
    return null;
  },
};

// ─────────────────────────────── chaos log ───────────────────────────────

/** Ring colours by kind (fire orange, nuke white, chain-reaction red pulses…). */
export type MapEventKind = 'blast' | 'nuke' | 'chain' | 'meteor' | 'incoming' | 'lightning' | 'crash' | 'chaos' | 'collapse' | 'fire' | 'rocket' | 'storm';

export const EVENT_STYLE: Record<MapEventKind, { color: string; icon: string; word: string }> = {
  blast: { color: '#ff8a3d', icon: '💥', word: 'Explosion' },
  nuke: { color: '#ffffff', icon: '☢️', word: 'Nuke' },
  chain: { color: '#ff3b30', icon: '🔥', word: 'Chain reaction' },
  meteor: { color: '#c77dff', icon: '☄️', word: 'Meteor impact' },
  incoming: { color: '#c77dff', icon: '☄️', word: 'Meteor incoming' },
  lightning: { color: '#ffe14d', icon: '⚡', word: 'Lightning' },
  crash: { color: '#ff5a5a', icon: '✈️', word: 'Plane down' },
  chaos: { color: '#ff4d6d', icon: '🌀', word: 'Chaos' },
  collapse: { color: '#d8b48a', icon: '🏚️', word: 'Collapse' },
  fire: { color: '#ff7a1a', icon: '🔥', word: 'Burning' },
  rocket: { color: '#7ee7ff', icon: '🚀', word: 'Rocket' },
  storm: { color: '#9fb4ff', icon: '⛈️', word: 'Storm' },
};

export interface MapEvent {
  /** Running number (`map cut <seq>`). */
  seq: number;
  /** Owner key for persistent marks (replaced in place), '' for one-off rings. */
  key: string;
  kind: MapEventKind;
  ax: number;
  az: number;
  /** Size of the moment in metres (blast radius, crater…). */
  r: number;
  /** performance.now() / 1000 when it happened (real time: rings expand while the world runs at 10 %). */
  t0: number;
  /** Seconds it stays (real). */
  life: number;
  /** Label next to the ring ('SW 214 ↓', 'T-10', '☄️ 12 s'). */
  label: string;
  /** Persistent marks: a glow, not an expanding ring. */
  glow: boolean;
  live: boolean;
}

export interface MapEventInput {
  kind: MapEventKind;
  /** ABSOLUTE. */
  ax: number;
  az: number;
  radius?: number;
  label?: string;
  /** Persistent mark: same key = updated in place (countdowns, burning sites); seconds it lives without an update. */
  key?: string;
  seconds?: number;
}

const RING_N = 64;

/** The chaos log: a fixed ring of 64 pooled entries; merging duplicates of one blast (D01 bridge + F01 + legacy). */
class MapEventLog {
  readonly ring: MapEvent[] = [];
  private i = 0;
  private seq = 0;
  /** Bumps on every change (the map redraws). */
  version = 0;

  constructor() {
    for (let k = 0; k < RING_N; k++) this.ring.push({ seq: 0, key: '', kind: 'blast', ax: 0, az: 0, r: 0, t0: -1e9, life: 0, label: '', glow: false, live: false });
  }

  now(): number {
    return performance.now() / 1000;
  }

  /** Add a ring / update a persistent mark. Returns its seq. */
  push(e: MapEventInput, life = 7): number {
    if (!Number.isFinite(e.ax) || !Number.isFinite(e.az)) return 0;
    const t = this.now();
    const r = Math.max(1, Number.isFinite(e.radius) ? Number(e.radius) : 10);
    if (e.key) {
      for (const x of this.ring) {
        if (!x.live || x.key !== e.key) continue;
        x.kind = e.kind;
        x.ax = e.ax;
        x.az = e.az;
        x.r = r;
        x.label = e.label ?? x.label;
        x.life = t - x.t0 + Math.max(0.5, e.seconds ?? 3);
        this.version++;
        return x.seq;
      }
    } else {
      // the same blast reported twice within 0.35 s and 12 m (D01 bridge + F01 + the legacy event): keep one, bigger
      for (const x of this.ring) {
        if (!x.live || x.glow || t - x.t0 > 0.35) continue;
        if (Math.abs(x.ax - e.ax) < 12 + r * 0.1 && Math.abs(x.az - e.az) < 12 + r * 0.1) {
          if (r > x.r) x.r = r;
          if (rank(e.kind) > rank(x.kind)) x.kind = e.kind;
          if (e.label) x.label = e.label;
          this.version++;
          return x.seq;
        }
      }
    }
    const x = this.slot();
    x.seq = ++this.seq;
    x.key = e.key ?? '';
    x.kind = e.kind;
    x.ax = e.ax;
    x.az = e.az;
    x.r = r;
    x.t0 = t;
    x.life = e.key ? Math.max(0.5, e.seconds ?? 3) : life;
    x.label = e.label ?? '';
    x.glow = !!e.key;
    x.live = true;
    this.version++;
    return x.seq;
  }

  /**
   * The entry a new ring takes: a free one, else the oldest of the least important (a city of collapses after a nuke
   * must not push the nuke's own ring out); persistent marks go last.
   */
  private slot(): MapEvent {
    let best: MapEvent | null = null;
    let bs = Infinity;
    for (let k = 0; k < RING_N; k++) {
      const x = this.ring[(this.i + k) % RING_N];
      if (!x.live) {
        this.i = (this.i + k + 1) % RING_N;
        return x;
      }
      const sc = (x.glow ? 1e9 : 0) + rank(x.kind) * 1e6 + x.seq;
      if (sc < bs) {
        bs = sc;
        best = x;
      }
    }
    return best ?? this.ring[0];
  }

  /** Remove a persistent mark (the rocket launched, the fire is out). */
  clear(key: string): void {
    for (const x of this.ring) if (x.live && x.key === key) {
      x.live = false;
      this.version++;
    }
  }

  /** Expire old entries; true when something is still animating (a ring younger than its life). */
  tick(keep: number): { any: boolean; young: boolean } {
    const t = this.now();
    let any = false;
    let young = false;
    for (const x of this.ring) {
      if (!x.live) continue;
      const age = t - x.t0;
      if (age > Math.max(x.life, x.glow ? 0 : keep)) {
        x.live = false;
        continue;
      }
      any = true;
      if (x.glow || age < x.life) young = true;
    }
    return { any, young };
  }

  /** Live entries, newest first (fills `out`). */
  list(out: MapEvent[]): MapEvent[] {
    out.length = 0;
    for (const x of this.ring) if (x.live) out.push(x);
    out.sort((a, b) => b.seq - a.seq);
    return out;
  }

  bySeq(seq: number): MapEvent | null {
    for (const x of this.ring) if (x.live && x.seq === seq) return x;
    return null;
  }

  latest(): MapEvent | null {
    let best: MapEvent | null = null;
    for (const x of this.ring) if (x.live && !x.glow && (!best || x.seq > best.seq)) best = x;
    return best;
  }

  reset(): void {
    for (const x of this.ring) x.live = false;
    this.version++;
  }
}

function rank(k: MapEventKind): number {
  return k === 'nuke' ? 5 : k === 'chain' ? 4 : k === 'meteor' || k === 'chaos' ? 3 : k === 'crash' ? 2 : k === 'blast' ? 1 : 0;
}

/** The world's chaos as the map sees it (fed by the map feature from the game's events; owners may push their own). */
export const mapEvents = new MapEventLog();

/** Set by the map feature (src/features/map): what a tap on a ring does (a director cut there). Returns a report. */
export const mapHooks: {
  cut: ((e: MapEvent) => string) | null;
  /** T2-N14: a feature that draws the WHOLE map itself (pocket planets' disc view); true = drawn, the tiles are skipped. */
  view: ((g: CanvasRenderingContext2D, W: number, H: number, t: number) => boolean) | null;
} = { cut: null, view: null };
