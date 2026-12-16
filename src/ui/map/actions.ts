import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';

/**
 * U02 slice B · the map action registry. A feature says what a map target can do; the map card shows the actions
 * that apply as buttons (the place / pin card's action row, the sky plane card), the video maker runs them with
 * `map act <action> <target>`. Plain array, zero per-frame cost; a duplicate id is a boot error (both owners).
 *
 *   registerMapAction({ id: 'meteor.here', label: 'Meteor here', icon: '☄️', targets: ['ground', 'place'],
 *     feature: 'meteors', run: (t, ctx) => drop(t.ax - ctx.origin.offset.x, t.az - ctx.origin.offset.z) });
 *
 * Targets: 'ground' = the dropped pin (right-click / long-press / P / pad A on empty ground), 'place' = a registry
 * place or a map POI (`id` = its place id, `cat` = its category), 'plane' = a sky-traffic plane (`id` = its number as
 * a string, `ref` = SkyPlaneInfo), 'ship' / 'vehicle' / 'line' = reserved for the live layers (slice B/C).
 * Coordinates are ABSOLUTE (the map is absolute throughout): LOCAL = absolute − ctx.origin.offset when executing.
 * By default the map is dismissed BEFORE `run` (the game resumes first), so a run may fade / teleport / launch.
 * Owner: T2 (U02). Names below are frozen.
 */
export type MapTargetKind = 'ground' | 'line' | 'plane' | 'ship' | 'place' | 'vehicle';

export interface MapTarget {
  kind: MapTargetKind;
  /** Place / POI id ('pin' for the dropped pin), sky plane id (as a string), ship id… */
  id?: string;
  /** ABSOLUTE point. */
  ax: number;
  az: number;
  name: string;
  /** The arrival height picked on the card (m above the ground): teleport-like actions use it. */
  agl?: number;
  /** Place category ('airport', 'biome', 'site', 'pin'…). */
  cat?: string;
  /** 'line' targets: ABSOLUTE points (≤ 64). */
  points?: { ax: number; az: number }[];
  /** The object behind it (NavPoi, SkyPlaneInfo…): read it duck-typed. */
  ref?: unknown;
}

export interface MapActionDef {
  /** `<feature>.<verb>` (meteor.here, sky.nuke, airport.takeoff). `map act <id | alias>` runs it. */
  id: string;
  /** Button text: a string, or computed per target (null / '' = hidden for this target). */
  label: string | ((t: MapTarget, ctx: GameContext) => string | null);
  icon: string;
  targets: readonly MapTargetKind[];
  feature: string;
  /** Shown only when true (cheap: the card re-checks it a few times a second). */
  when?(t: MapTarget, ctx: GameContext): boolean;
  /** Do it. Return a report ('error: …' is toasted, see `toast`). */
  run(t: MapTarget, ctx: GameContext): string | void;
  /** The card's highlighted action (F / pad RB) when visible; the first by order wins. */
  primary?: boolean;
  /** Card order (lower first, default 50). */
  order?: number;
  /** Run with the map still open (a pick sub-mode on the map). Default false: the map closes first. */
  keepOpen?: boolean;
  /** Which reports become a toast: 'errors' (default), 'all', 'none' (the action toasts itself). */
  toast?: 'errors' | 'all' | 'none';
  /** Button colour (default 'ghost'). */
  tone?: 'primary' | 'mint' | 'ghost' | 'danger';
  /** false = not a card button (commands only: the card has its own Teleport / Directions buttons). */
  inCard?: boolean;
  /** More words `map act` accepts (lower case, one word each). */
  aliases?: readonly string[];
  /** One line for `map actions` (what it does). */
  doc?: string;
}

/** A visible action for one target: its definition + the label resolved for that target. */
export interface MapActionView {
  def: MapActionDef;
  label: string;
}

const list: MapActionDef[] = [];
let version = 0;

export function registerMapAction(d: MapActionDef): void {
  if (!d || typeof d.id !== 'string' || !d.id || typeof d.run !== 'function' || !d.targets?.length) {
    reportError('[map] registerMapAction needs an id, targets and run()', d);
    return;
  }
  const words = [d.id.toLowerCase(), ...(d.aliases ?? []).map((a) => a.toLowerCase())];
  const prev = list.find((x) => words.includes(x.id.toLowerCase()) || (x.aliases ?? []).some((a) => words.includes(a.toLowerCase())));
  if (prev) {
    reportError(`[map] duplicate map action "${d.id}" from "${prev.feature}" and "${d.feature}": the second one is ignored`);
    return;
  }
  list.push(d);
  list.sort((a, b) => (a.order ?? 50) - (b.order ?? 50));
  version++;
}

/** The label of an action for a target, or null when it does not apply (when() false / label null / it threw). */
export function mapActionLabel(d: MapActionDef, t: MapTarget, ctx: GameContext): string | null {
  if (!d.targets.includes(t.kind)) return null;
  try {
    if (d.when && !d.when(t, ctx)) return null;
    const l = typeof d.label === 'function' ? d.label(t, ctx) : d.label;
    return l || null;
  } catch (err) {
    reportError(`[map] action "${d.id}" (${d.feature}) threw while checking a target`, err);
    return null;
  }
}

/**
 * Run an action on a target the way the card does: dismiss the map first (unless keepOpen), run, toast by its policy.
 * Returns the report (errors start with "error").
 */
export function runMapAction(d: MapActionDef, t: MapTarget, ctx: GameContext): string {
  const nav = ctx.nav as unknown as { mapOpen?: boolean; dismissMap?(): void; closeMap?(): void };
  if (!d.keepOpen && nav.mapOpen) {
    if (nav.dismissMap) nav.dismissMap();
    else nav.closeMap?.();
  }
  let r = '';
  try {
    r = d.run(t, ctx) ?? '';
  } catch (err) {
    reportError(`[map] action "${d.id}" (${d.feature}) failed`, err);
    r = `error: ${d.id} failed`;
  }
  const err = r.startsWith('error');
  const policy = d.toast ?? 'errors';
  if (r && (policy === 'all' || (policy === 'errors' && err))) ctx.events.emit('toast', { text: err ? r.replace(/^error:?\s*/, '') : r, ms: err ? 2200 : 2600 });
  return r || `${d.icon} ${d.id} · ${t.name}`;
}

/** Read access for the map card, `map act` / `map actions` and the health checks. */
export const mapActions = {
  /** Bumps on every registration (cards rebuild when it changes). */
  get version(): number {
    return version;
  },
  all(): readonly MapActionDef[] {
    return list;
  },
  /** By id or alias (case-insensitive). */
  get(word: string): MapActionDef | undefined {
    const w = word.toLowerCase();
    return list.find((d) => d.id.toLowerCase() === w) ?? list.find((d) => (d.aliases ?? []).some((a) => a.toLowerCase() === w));
  },
  /** The actions that apply to a target, in card order (fills `out`, reused by the card). cardOnly skips inCard:false. */
  forTarget(t: MapTarget, ctx: GameContext, out: MapActionView[], cardOnly = true): MapActionView[] {
    let n = 0;
    for (const d of list) {
      if (cardOnly && d.inCard === false) continue;
      const label = mapActionLabel(d, t, ctx);
      if (!label) continue;
      const v = out[n];
      if (v) {
        v.def = d;
        v.label = label;
      } else out[n] = { def: d, label };
      n++;
    }
    out.length = n;
    return out;
  },
};
