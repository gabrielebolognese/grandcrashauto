/**
 * T3 · W04 · Giant-scale horizon: god-menu / video-maker side. The horizon itself lives in src/terrain (horizon.ts:
 * far squash + horizon haze; HorizonRing.ts: the band to the horizon with seas; giants/: the giants with their three
 * bands, colliders, falls and dominoes). This feature plugs it into the command language (`horizon`, `giants`,
 * `giant fell | go | info`), Teleport (the nearest giants as places `giant.<id>`), homing targets
 * (`fly jumbo target giant <id>` aims at 60 % of its height), the Codex and gca.json().features.giants.
 */
import { CONFIG } from '../../config';
import type { ICommands } from '../../game/commands';
import type { GameContext } from '../../game/contracts';
import { playerPose } from '../../game/coreCommands';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerPlace, type PlaceDef } from '../../game/registry';
import { GIANT_NAMES, type GiantInfo } from '../../terrain/giants/Giants';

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

/** Where to arrive to look at a giant: in front of it (toward the player), facing it, ~1/3 of its height up. */
function viewpoint(g: GiantInfo, fromX: number, fromZ: number): { x: number; z: number; agl: number; heading: number } {
  let dx = fromX - g.ax;
  let dz = fromZ - g.az;
  const l = Math.hypot(dx, dz) || 1;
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
  constructor(readonly ctx: GameContext) {}
  init(): void {
    this.wrap();
  }
  update(dt: number): void {
    if (!this.wrapped) this.wrap();
    // W04-b: D03 (feature collapse, order −5) wrote this frame's segment poses before us: draw them now (no lag)
    this.ctx.terrain?.giants?.syncSegments(dt);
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
          const p = playerAbs(ctx);
          const g = ctx.terrain?.giants?.get(id, p.x, p.z);
          if (g) return { x: g.ax, z: g.az, name: `the ${nameOf(g).toLowerCase()} ${g.id}` };
        }
        return orig(words);
      };
      cmds.__w04 = true;
    }
    const tw = ctx.towers as (NonNullable<GameContext['towers']> & { __w04?: boolean }) | undefined;
    if (tw && !tw.__w04 && typeof tw.aimAt === 'function') {
      const oa = tw.aimAt.bind(tw);
      tw.aimAt = (ax: number, az: number) => oa(ax, az) ?? ctx.terrain?.giants?.aimAt(ax, az) ?? null;
      tw.__w04 = true;
    }
    this.wrapped = !!(cmds?.__w04 && (tw?.__w04 || !ctx.towers));
  }
}

registerFeature({ name: NAME, ids: ['W04'], slot: 'postVehicle', create: (ctx) => new GiantsFeature(ctx) });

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

function giantsCmd(args: string[], _raw: string, ctx: GameContext): string {
  const G = ctx.terrain?.giants;
  if (!G) return 'error: giants not available (terrain not ready)';
  const n = Math.max(1, Math.min(40, parseInt(args[0] ?? '5', 10) || 5));
  const p = playerAbs(ctx);
  const list = G.list(n, p.x, p.z);
  const S = G.stats;
  const head = `giants: ${S.sites} known within the horizon (${km(ctx.terrain?.horizon ?? 0)}) · drawn near ${S.near} / mid ${S.mid} / far ${S.far} · glow ${S.glow} · colliders ${S.colliders} · falling ${S.falling} · down ${S.fallen}`;
  if (!list.length) return `${head}\nnone within the horizon here: they live in the far rings (mushrooms / crystals 120 km+, neon titans / bone giants / monoliths 300 km+, granite sentinels in the alps 40 km+ north; titan trees are the titans biome's own). Try "biome go mushrooms", "biome go alpine", "horizon 90".`;
  return [head, ...list.map(line)].join('\n');
}

function giantCmd(args: string[], _raw: string, ctx: GameContext): string {
  const G = ctx.terrain?.giants;
  if (!G) return 'error: giants not available (terrain not ready)';
  const sub = (args[0] ?? '').toLowerCase();
  const p = playerAbs(ctx);
  if (sub === 'fell' || sub === 'topple' || sub === 'down') {
    const id = args[1] ?? 'nearest';
    let dx = 0;
    let dz = 0;
    const d = DIRS[(args[2] ?? '').toLowerCase()];
    if (d) [dx, dz] = d;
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
    const g = G.get(args[1] ?? 'nearest', p.x, p.z);
    if (!g) return 'error: no giant like that within the horizon (giants lists them)';
    const v = viewpoint(g, p.x, p.z);
    const ai = args.indexOf('agl');
    const agl = ai >= 0 && Number.isFinite(parseFloat(args[ai + 1] ?? '')) ? Math.max(0, parseFloat(args[ai + 1])) : v.agl;
    const r = ctx.commands.exec(`teleport at ${Math.round(v.x)} ${Math.round(v.z)} agl ${Math.round(agl)} heading ${v.heading}`);
    if (r.startsWith('error')) return r;
    return `${ICONS[g.kind] ?? '🗿'} facing ${nameOf(g).toLowerCase()} ${g.id} (${km(g.height)} tall) from ${km(Math.hypot(v.x - g.ax, v.z - g.az))}, ${Math.round(agl)} m up`;
  }
  if (sub === 'info' || sub === '') {
    const g = G.get(args[1] ?? 'nearest', p.x, p.z);
    if (!g) return 'error: no giant like that within the horizon';
    return line(g);
  }
  // `giant <id>` = info
  const g = G.get(sub, p.x, p.z);
  if (g) return line(g);
  return 'error: giant fell <id | nearest | kind> [n|e|s|w|ne…] · giant go <id | nearest | kind> [agl N] · giant info <id>';
}

registerAgentCommand('giants', giantsCmd, 'giants [n] · the n nearest giants (titan trees, mushrooms, crystal colossi, bone giants, granite sentinels, bergs, monoliths): id, kind, biome, distance, bearing, height, state (standing / falling / fallen / shattered)', { feature: NAME });
// Alias 'titan' is deliberate (T1 ASK-T1-mxq1f8bt, settled in v243): B16's titan trees own `titans …` (T4,
// src/features/biome-titans) and B16.md documents `titan` alone = this alias. Don't drop it, don't add a 'titan' command.
registerAgentCommand('giant', giantCmd, 'giant fell <id | nearest | kind> [n|e|s|w] · fell a giant (default: away from you): the notch blows out, the trunk drops onto its stump and hinges over (D03: 10–20 s, the tip of a tall one goes supersonic), lands in pieces in the trench it digs, crushes what it lands on and knocks over every giant in its path (dominoes) · giant go <id | nearest | kind> [agl N] · fly in front of it · giant info <id> · alias: titan', { feature: NAME, aliases: ['titan'] });

// ─────────────────────────────── Teleport → the nearest giants ───────────────────────────────

registerPlace(Object.assign((ctx: GameContext): PlaceDef[] => {
  const G = ctx.terrain?.giants;
  if (!G || !ctx.game || !ctx.origin) return [];
  const p = playerAbs(ctx);
  const out: PlaceDef[] = [];
  for (const g of G.list(8, p.x, p.z)) {
    if (g.distance > 120000) continue;
    const v = viewpoint(g, p.x, p.z);
    out.push({
      id: `giant.${g.id}`,
      name: `${nameOf(g)} ${g.id}`,
      icon: ICONS[g.kind] ?? '🗿',
      category: 'site',
      feature: NAME,
      ax: v.x,
      az: v.z,
      yaw: (v.heading * Math.PI) / 180,
      blurb: `${km(g.height)} tall · ${g.state} · ${km(g.distance)} ${compass(g.bearing)}`,
      arrive: { agl: v.agl, heading: v.heading },
    });
  }
  return out;
}, { feature: NAME }));

// ─────────────────────────────── Codex + gca.json ───────────────────────────────

registerCodex({
  id: 'W04',
  title: 'Giants on the horizon',
  pitch: 'If you can see it, you can fly to it and bring it down. The world now reaches 30–90 km: a horizon ring carries the land and its seas to the edge of the sky, the air thickens in the colour of the biome you are in, and everything big out there is real: 3 km titan trees with a city glittering in the canopy, giant mushrooms, crystal colossi, bone giants, granite needles in the alps, icebergs, monoliths. Hit one hard enough (bombs, missiles, a jumbo) and it comes down through the structural collapse: blow out the base and the trunk drops onto its stump and hinges over, the tip of a tall one breaking the sound barrier; hit it higher and it breaks there. The pieces stay where they land, crushing what they hit, and the falling trunk knocks over the next giant in its path: giant dominoes.',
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
  };
});
