/**
 * T3 · W04 · Giant-scale horizon: god-menu / video-maker side. The horizon itself lives in src/terrain (horizon.ts:
 * far squash + horizon haze; HorizonRing.ts: the band to the horizon with seas; giants/: the giants with their three
 * bands, colliders, falls and dominoes). This feature plugs it into the command language (`horizon`, `giants`,
 * `giant fell | go | info`), Teleport (the nearest giants as places `giant.<id>`), homing targets
 * (`fly jumbo target giant <id>` aims at 60 % of its height), the Codex and gca.json().features.giants.
 * W04 × B16 (titans.ts): B16's titan trees (T4's live module, `ctx.features.titans`) answer the same commands
 * ('titan-<i>_<j>' keys) and share the domino line with the giants.
 */
import { CONFIG } from '../../config';
import type { ICommands } from '../../game/commands';
import type { GameContext } from '../../game/contracts';
import { playerPose } from '../../game/coreCommands';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerPlace, type PlaceDef } from '../../game/registry';
import { GIANT_NAMES, type GiantInfo } from '../../terrain/giants/Giants';
import { findTitan, titanAimAt, titanAimFor, TitanDominoes, titanOnlyWord, titansAround, titansOf, type TitanEntry } from './titans';
import { len2 } from '../../core/math';

const NAME = 'giants';

const ICONS: Record<string, string> = { titanTree: '🌳', neonTitan: '🌠', parasol: '🍄', colossus: '💎', ribGiant: '💀', sentinel: '🗿', berg: '🧊', monolith: '⬛' };
const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
const DIRS: Record<string, [number, number]> = { n: [0, -1], s: [0, 1], e: [1, 0], w: [-1, 0], ne: [0.7071, -0.7071], nw: [-0.7071, -0.7071], se: [0.7071, 0.7071], sw: [-0.7071, 0.7071], north: [0, -1], south: [0, 1], east: [1, 0], west: [-1, 0] };
const km = (m: number) => (m < 950 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`);
const compass = (deg: number) => COMPASS[Math.round(deg / 45) % 8];

/** Player position, ABSOLUTE (commands answer from where you are, also right after a teleport). */
function playerAbs(ctx: GameContext): { x: number; z: number; y: number } {
  const p = playerPose(ctx).position;
  const o = ctx.origin.offset;
  return { x: p.x + o.x, z: p.z + o.z, y: p.y };
}

const nameOf = (g: GiantInfo) => GIANT_NAMES[g.kind] ?? g.kind;

/** A W04 giant or a B16 titan tree (exactly one set). */
type Pick = { g: GiantInfo; t?: undefined } | { t: TitanEntry; g?: undefined };

/**
 * The giant or titan tree a command word names, from an ABSOLUTE point: titan keys ('titan-12_-80') and titan-only
 * words ('tree', 'eldest', 'canopy') ask the titans only; 'nearest', 'titan' (titan trees + neon titans) and the rest
 * ask both and the nearer one wins.
 */
function pick(ctx: GameContext, word: string | undefined, p: { x: number; z: number }): Pick | null {
  const q = (word || 'nearest').toLowerCase().replace(/^giant\./, '');
  const t = findTitan(ctx, q, p.x, p.z);
  if (titanOnlyWord(q)) return t ? { t } : null;
  const g = ctx.terrain?.giants?.get(q, p.x, p.z) ?? null;
  if (!t) return g ? { g } : null;
  if (!g) return { t };
  return t.distance < g.distance ? { t } : { g };
}

/** Where to arrive to look at a giant: in front of it (toward the player), facing it, ~1/3 of its height up. */
function viewpoint(g: { ax: number; az: number; height: number }, fromX: number, fromZ: number): { x: number; z: number; agl: number; heading: number } {
  let dx = fromX - g.ax;
  let dz = fromZ - g.az;
  const l = len2(dx, dz) || 1;
  dx /= l;
  dz /= l;
  const back = Math.max(700, Math.min(3500, g.height * 0.95));
  const x = g.ax + dx * back;
  const z = g.az + dz * back;
  const heading = ((Math.atan2(g.ax - x, -(g.az - z)) * 180) / Math.PI + 360) % 360;
  return { x, z, agl: Math.round(Math.max(150, g.height * 0.35)), heading: Math.round(heading) };
}

class GiantsFeature implements FeatureSystem {
  readonly name = NAME;
  private wrapped = false;
  /** W04 × B16: giants and titan trees fell each other. */
  readonly doms: TitanDominoes;
  constructor(readonly ctx: GameContext) {
    this.doms = new TitanDominoes(ctx);
  }
  init(): void {
    this.wrap();
    this.doms.init();
  }
  update(dt: number): void {
    if (!this.wrapped) this.wrap();
    const G = this.ctx.terrain?.giants;
    if (G && G.sweep !== this.doms.sweep) G.sweep = this.doms.sweep;
    // W04-b: D03 (feature collapse, order −5) wrote this frame's segment poses before us: draw them now (no lag)
    G?.syncSegments(dt);
    this.doms.update(dt);
  }
  dispose(): void {
    const G = this.ctx.terrain?.giants;
    if (G && G.sweep === this.doms.sweep) G.sweep = null;
    this.doms.dispose();
  }

  /**
   * TODO(Z00): a target / aim provider registry. Until then wrap `commands.findTarget` (the `giant <id|nearest|kind>`
   * phrase) and `towers.aimAt` (giants answer where no tower does), like the wonders and the neon realm do.
   */
  private wrap(): void {
    const { ctx } = this;
    const cmds = ctx.commands as (ICommands & { __w04?: boolean }) | undefined;
    if (cmds && !cmds.__w04 && typeof cmds.findTarget === 'function') {
      const orig = cmds.findTarget.bind(cmds);
      cmds.findTarget = (words: readonly string[]) => {
        const w0 = (words[0] ?? '').toLowerCase();
        if (w0 === 'giant' || w0 === 'giants' || w0.startsWith('giant.')) {
          const id = w0.startsWith('giant.') ? w0.slice(6) : (words[1] ?? 'nearest').toLowerCase();
          const pk = pick(ctx, id, playerAbs(ctx));
          if (pk?.t) {
            // a titan tree (B16): aim at 60 % of its trunk like the giants
            titanAimFor(ctx, pk.t.site);
            return { x: pk.t.site.ax, z: pk.t.site.az, name: `the titan tree ${pk.t.site.name}` };
          }
          if (pk?.g) return { x: pk.g.ax, z: pk.g.az, name: `the ${nameOf(pk.g).toLowerCase()} ${pk.g.id}` };
        }
        return orig(words);
      };
      cmds.__w04 = true;
    }
    const tw = ctx.towers as (NonNullable<GameContext['towers']> & { __w04?: boolean }) | undefined;
    if (tw && !tw.__w04 && typeof tw.aimAt === 'function') {
      const oa = tw.aimAt.bind(tw);
      tw.aimAt = (ax: number, az: number) => oa(ax, az) ?? ctx.terrain?.giants?.aimAt(ax, az) ?? titanAimAt(ax, az) ?? null;
      tw.__w04 = true;
    }
    this.wrapped = !!(cmds?.__w04 && (tw?.__w04 || !ctx.towers));
  }
}

let feature: GiantsFeature | null = null;
registerFeature({ name: NAME, ids: ['W04'], slot: 'postVehicle', create: (ctx) => (feature = new GiantsFeature(ctx)) });

// ─────────────────────────────── horizon ───────────────────────────────

function horizonCmd(args: string[], _raw: string, ctx: GameContext): string {
  const H = CONFIG.terrain.horizon;
  const a = (args[0] ?? '').toLowerCase();
  if (a === 'auto' || a === 'reset') H.overrideKm = 0;
  else if (a === 'off') H.on = false;
  else if (a === 'on') H.on = true;
  else if (a) {
    const v = parseFloat(a);
    if (!Number.isFinite(v) || v <= 0) return 'error: horizon [km | auto | on | off]  (e.g. "horizon 60")';
    H.overrideKm = Math.min(250, Math.max(2, v));
    H.on = true;
  }
  const info = ctx.terrain?.horizonInfo?.();
  const now = info ? km(info.horizon) : '?';
  const ring = info?.ring;
  const band = ring && ring.rOut ? ` · ring ${km(ring.rIn)} → ${km(ring.rOut)} (${Math.round(ring.tris)} tris)` : '';
  if (!H.on) return `horizon off (part-3 look: the land fades out at the view distance)${band}`;
  return `horizon ${now}${H.overrideKm > 0 ? ` (override ${H.overrideKm} km; "horizon auto" = by quality × altitude)` : ' (auto: quality × (1 + agl / 3 km), cap 90 km)'}${band}`;
}

registerAgentCommand('horizon', horizonCmd, 'horizon [km | auto | on | off] · how far the world reaches (giants\' far band + the horizon ring with its seas): auto = 18 / 30 / 60 km by quality × (1 + agl / 3 km), cap 90; a number overrides it (filming far vistas on medium)', { feature: NAME });

// ─────────────────────────────── giants ───────────────────────────────

function line(g: GiantInfo): string {
  return `${g.id}  ${ICONS[g.kind] ?? '🗿'} ${nameOf(g)} · ${g.biome} · ${km(g.distance)} ${compass(g.bearing)} (${Math.round(g.bearing)}°) · ${km(g.height)} tall · ${g.state}`;
}

/** B16 titan tree, same columns (the key is its id: `giant fell titan-12_-80`). */
function titanLine(e: TitanEntry): string {
  const s = e.site;
  return `${s.key}  🌳 Titan tree ${s.name} · titans · ${km(e.distance)} ${compass(e.bearing)} (${Math.round(e.bearing)}°) · ${km(s.H)} tall${s.city ? ' · canopy city' : ''}${s.eldest ? ' · the Eldest' : ''} · ${e.state}`;
}

function giantsCmd(args: string[], _raw: string, ctx: GameContext): string {
  const G = ctx.terrain?.giants;
  if (!G) return 'error: giants not available (terrain not ready)';
  const n = Math.max(1, Math.min(40, parseInt(args[0] ?? '5', 10) || 5));
  const p = playerAbs(ctx);
  // W04's giants and B16's titan trees, nearest first
  const rows: { d: number; text: string }[] = G.list(n, p.x, p.z).map((g) => ({ d: g.distance, text: line(g) }));
  for (const e of titansAround(ctx, p.x, p.z, n)) rows.push({ d: e.distance, text: titanLine(e) });
  rows.sort((a, b) => a.d - b.d);
  if (rows.length > n) rows.length = n;
  const S = G.stats;
  const T = titansOf(ctx);
  const head = `giants: ${S.sites} known within the horizon (${km(ctx.terrain?.horizon ?? 0)}) · drawn near ${S.near} / mid ${S.mid} / far ${S.far} · glow ${S.glow} · colliders ${S.colliders} · falling ${S.falling} · down ${S.fallen}${T && T.count ? ` · titan trees ${T.count} within ${km(T.reach)}` : ''}`;
  if (!rows.length) return `${head}\nnone within the horizon here: they live in the far rings (mushrooms / crystals 120 km+, neon titans / bone giants / monoliths / titan trees 300 km+, granite sentinels in the alps 40 km+ north). Try "biome go mushrooms", "biome go alpine", "biome go titans", "horizon 90".`;
  return [head, ...rows.map((r) => r.text)].join('\n');
}

/** `giant fell` on a B16 titan tree: T4's fell (its full model is built first), away from you by default. */
function fellTitan(ctx: GameContext, e: TitanEntry, d: [number, number] | undefined, p: { x: number; z: number }): string {
  const sys = titansOf(ctx);
  if (!sys) return 'error: titan trees are off';
  const s = e.site;
  if (e.state !== 'standing') return `error: titan tree ${s.key} (${s.name}) is already ${e.state}`;
  let dx = s.ax - p.x;
  let dz = s.az - p.z;
  const l = len2(dx, dz);
  if (d) [dx, dz] = d;
  else if (l > 1) {
    dx /= l;
    dz /= l;
  } else [dx, dz] = [1, 0];
  const rep = sys.fell(s, dx, dz);
  if (rep.startsWith('error')) return rep;
  return `🪓 Titan tree ${s.key} (${km(e.distance)} ${compass(e.bearing)}) · ${rep}. Anything in its path goes too, titans and giants alike (dominoes).`;
}

function giantCmd(args: string[], _raw: string, ctx: GameContext): string {
  // T8 hook (C06): creature verbs (spawn / walk / breach / beam / list / clear, topple of a creature) go to C06's creatures
  const cr = ctx.features.creatures;
  if (cr?.claims(args)) return cr.command(args);
  const G = ctx.terrain?.giants;
  if (!G) return 'error: giants not available (terrain not ready)';
  const sub = (args[0] ?? '').toLowerCase();
  const p = playerAbs(ctx);
  if (sub === 'fell' || sub === 'topple' || sub === 'down') {
    let id = args[1] ?? 'nearest';
    let dx = 0;
    let dz = 0;
    const d = DIRS[(args[2] ?? '').toLowerCase()];
    if (d) [dx, dz] = d;
    // W04 × B16: titan trees too (their keys, 'tree', or the nearer one for 'nearest' / 'titan')
    const pk = pick(ctx, id, p);
    if (pk?.t) return fellTitan(ctx, pk.t, d, p);
    if (titanOnlyWord(id.toLowerCase())) return `error: no titan tree "${id}" within reach (they grow 300 km+ due north: "biome go titans" first)`;
    if (pk?.g) id = pk.g.id;
    const g = G.fell(id, dx, dz, p.x, p.z);
    if (!g) {
      const any = G.get(id, p.x, p.z);
      if (any && any.state !== 'standing') return `error: ${nameOf(any).toLowerCase()} ${any.id} is already ${any.state}`;
      return `error: no standing giant "${id}" within the horizon (giants lists them)`;
    }
    const dir = d ? (args[2] ?? '').toUpperCase() : 'away from you';
    // W04-b: D03's hinged topple (the notch blows out, the trunk drops onto the stump, then goes over)
    const secs = `~${Math.max(5, Math.round(0.36 * Math.sqrt(g.height)))} s`;
    return `🪓 ${nameOf(g)} ${g.id} (${km(g.height)}, ${km(g.distance)} ${compass(g.bearing)}) is going down ${dir}: the notch blows out, the trunk drops onto its stump and goes over, ${secs} of fall (tall ones break the sound barrier at the tip), then impact. Anything in its path goes too (dominoes).`;
  }
  if (sub === 'go' || sub === 'goto' || sub === 'tp' || sub === 'teleport' || sub === 'view') {
    const pk = pick(ctx, args[1], p);
    if (!pk) return 'error: no giant or titan tree like that within the horizon (giants lists them)';
    const tgt = pk.t ? { ax: pk.t.site.ax, az: pk.t.site.az, height: pk.t.site.H } : pk.g;
    const v = viewpoint(tgt, p.x, p.z);
    const ai = args.indexOf('agl');
    const agl = ai >= 0 && Number.isFinite(parseFloat(args[ai + 1] ?? '')) ? Math.max(0, parseFloat(args[ai + 1])) : v.agl;
    const r = ctx.commands.exec(`teleport at ${Math.round(v.x)} ${Math.round(v.z)} agl ${Math.round(agl)} heading ${v.heading}`);
    if (r.startsWith('error')) return r;
    const what = pk.t ? `🌳 facing the titan tree ${pk.t.site.name} (${pk.t.site.key}` : `${ICONS[pk.g.kind] ?? '🗿'} facing ${nameOf(pk.g).toLowerCase()} ${pk.g.id} (`;
    return `${what}, ${km(tgt.height)} tall) from ${km(len2(v.x - tgt.ax, v.z - tgt.az))}, ${Math.round(agl)} m up`;
  }
  if (sub === 'info' || sub === '') {
    const pk = pick(ctx, args[1], p);
    if (!pk) return 'error: no giant or titan tree like that within the horizon';
    return pk.t ? titanLine(pk.t) : line(pk.g);
  }
  // `giant <id>` = info
  const pk = pick(ctx, sub, p);
  if (pk) return pk.t ? titanLine(pk.t) : line(pk.g);
  return 'error: giant fell <id | titan-key | nearest | kind> [n|e|s|w|ne…] · giant go <id | titan-key | nearest | kind> [agl N] · giant info <id>';
}

registerAgentCommand('giants', giantsCmd, 'giants [n] · the n nearest giants, B16\'s titan trees included (mushrooms, crystal colossi, bone giants, granite sentinels, bergs, monoliths, neon titans, titan trees): id (titan trees: their key titan-<i>_<j>), kind, biome, distance, bearing, height, state (standing / falling / fallen / shattered)', { feature: NAME });
// Alias 'titan' is deliberate (T1 ASK-T1-mxq1f8bt, settled in v243): B16's titan trees own `titans …` (T4,
// src/features/biome-titans) and B16.md documents `titan` alone = this alias. Don't drop it, don't add a 'titan' command.
registerAgentCommand('giant', giantCmd, 'giant fell <id | titan-key | nearest | kind> [n|e|s|w] · fell a giant or a titan tree (default: away from you): the notch blows out, the trunk drops onto its stump and hinges over (D03: 10–20 s, the tip of a tall one goes supersonic; titan trees: B16\'s 30 s fall), lands in pieces in the trench it digs, crushes what it lands on and knocks over every giant AND titan tree in its path (dominoes across kinds) · kinds: titan (titan trees + neon titans, the nearer), tree / eldest / canopy (titan trees only), neon, mushroom, crystal, bone, sentinel, berg, monolith · giant go <id | titan-key | nearest | kind> [agl N] · fly in front of it · giant info <id> · alias: titan', { feature: NAME, aliases: ['titan'] });

// ─────────────────────────────── Teleport → the nearest giants ───────────────────────────────

registerPlace(Object.assign((ctx: GameContext): PlaceDef[] => {
  const G = ctx.terrain?.giants;
  if (!G || !ctx.game || !ctx.origin) return [];
  const p = playerAbs(ctx);
  const out: (PlaceDef & { d: number })[] = [];
  const add = (id: string, name: string, icon: string, g: { ax: number; az: number; height: number }, d: number, bearing: number, state: string) => {
    if (d > 120000) return;
    const v = viewpoint(g, p.x, p.z);
    out.push({
      id: `giant.${id}`,
      name,
      icon,
      category: 'site',
      feature: NAME,
      ax: v.x,
      az: v.z,
      yaw: (v.heading * Math.PI) / 180,
      blurb: `${km(g.height)} tall · ${state} · ${km(d)} ${compass(bearing)}`,
      arrive: { agl: v.agl, heading: v.heading },
      d,
    });
  };
  for (const g of G.list(8, p.x, p.z)) add(g.id, `${nameOf(g)} ${g.id}`, ICONS[g.kind] ?? '🗿', g, g.distance, g.bearing, g.state);
  // W04 × B16: the nearest titan trees too (B16 lists its canopy city / airstrip / Eldest places itself)
  for (const e of titansAround(ctx, p.x, p.z, 8)) add(e.site.key, `Titan tree ${e.site.name}`, '🌳', { ax: e.site.ax, az: e.site.az, height: e.site.H }, e.distance, e.bearing, e.state);
  out.sort((a, b) => a.d - b.d);
  return out.slice(0, 8).map(({ d: _d, ...pl }) => pl);
}, { feature: NAME }));

// ─────────────────────────────── Codex + gca.json ───────────────────────────────

registerCodex({
  id: 'W04',
  title: 'Giants on the horizon',
  pitch: 'If you can see it, you can fly to it and bring it down. The world now reaches 30–90 km: a horizon ring carries the land and its seas to the edge of the sky, the air thickens in the colour of the biome you are in, and everything big out there is real: 3 km titan trees with a city glittering in the canopy, giant mushrooms, crystal colossi, bone giants, granite needles in the alps, icebergs, monoliths. Hit one hard enough (bombs, missiles, a jumbo) and it comes down through the structural collapse: blow out the base and the trunk drops onto its stump and hinges over, the tip of a tall one breaking the sound barrier; hit it higher and it breaks there. The pieces stay where they land, crushing what they hit, and the falling trunk knocks over the next giant in its path: giant dominoes. The titan trees of the far north play too: a falling giant fells the titan it hits, a falling titan takes every giant in its path with it.',
  category: 'World',
  feature: NAME,
  controls: {
    pc: 'No new keys · fly toward anything on the horizon · bombs / missiles / rams fell them · Tab → Teleport → Places → a giant',
    pad: 'No new buttons · GOD → Teleport → Places → a giant',
    phone: 'No new buttons · ☰ GOD → Teleport → Places → a giant',
  },
  tryIt: 'day; weather clear; biome go mushrooms agl 300; wait 3; giant fell nearest e',
});

registerAgentState(NAME, (ctx) => {
  const info = ctx.terrain?.horizonInfo?.();
  const G = ctx.terrain?.giants;
  return {
    horizon: info ? Math.round(info.horizon) : null,
    on: info?.on ?? null,
    overrideKm: info?.override ?? 0,
    ring: info?.ring ?? null,
    giants: G ? { ...G.stats } : null,
    // W04 × B16: titan trees B16 knows around (its far band reach) + cross-kind domino strikes since boot
    titans: (() => {
      const T = titansOf(ctx);
      return T ? { known: T.count, reach: Math.round(T.reach), crossDominoes: feature?.doms.hits ?? 0 } : null;
    })(),
  };
});
