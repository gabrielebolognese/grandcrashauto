/**
 * B21 · Giant's table (T4) — the live module of the def src/terrain/biomes/defs/b21-table.ts (Codex 'B21').
 * North-north-east beyond 700 km the world is a room without walls scaled 1,300×: this module draws the room sets of
 * the pure lattice src/terrain/gen/roomsets.ts (furniture.ts: one BatchedMesh, colliders, D01), registers every table's
 * placemat as an S02 airstrip (land a jet on a 1 km table), and runs the destruction (falls, dominoes, the cup spill,
 * the house of cards). Feature `table` = `ctx.features.table`.
 */
import { len2 } from '../../core/math';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, registerTargetProvider, type PlaceDef } from '../../game/registry';
import { ROOM, RK, type RoomSet } from '../../terrain/gen/roomsets';
import { RUNWAYS, SITE_SIZE, headingOfYaw } from '../../world/gen/airportSite';
import { externalSitesInRect, registerAirportSource, type AirportSite } from '../airports/gen';
import { GS, type SetRec } from './furniture';
import { TableSystem } from './system';

const NAME = 'table';

declare module '../../game/features' {
  interface FeatureMap {
    table: TableSystem;
  }
}

let sys: TableSystem | null = null;
registerFeature({ name: NAME, ids: ['B21'], slot: 'postVehicle', order: 9, create: (ctx) => (sys = new TableSystem(ctx)) });

// ─────────────────────────────── helpers ───────────────────────────────

const deg = (dx: number, dz: number) => (((Math.atan2(dx, -dz) * 180) / Math.PI) % 360 + 360) % 360;
const km = (m: number) => (m < 950 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`);

function say(ctx: GameContext, text: string): void {
  ctx.events.emit('toast', { text: text.startsWith('error: ') ? text.slice(7) : text });
}

function numAfter(w: string[], key: string): number {
  const i = w.indexOf(key);
  const v = i >= 0 ? parseFloat(w[i + 1] ?? '') : NaN;
  return Number.isFinite(v) ? v : NaN;
}

const PLANE_WORDS: Record<string, string> = { jet: 'viper', viper: 'viper', fighter: 'viper', jumbo: 'jumbo', airliner: 'airliner', prop: 'prop', bizjet: 'bizjet', hammerhead: 'hammerhead', wraith: 'wraith' };

function planeOf(w: string[], def: string): string {
  for (const x of w) if (PLANE_WORDS[x]) return PLANE_WORDS[x];
  return def;
}

/** Runway start (the end of the placemat you take off from) and its heading. */
function runwayStart(s: RoomSet, back = 820): { x: number; z: number; heading: number } {
  const rw = s.runway;
  const fx = Math.sin(rw.yaw);
  const fz = Math.cos(rw.yaw);
  return { x: rw.ax - fx * back, z: rw.az - fz * back, heading: deg(fx, fz) };
}

// ─────────────────────────────── S02: the placemat airstrips ───────────────────────────────

const SITE_CACHE = new Map<string, AirportSite>();
registerAirportSource((minX, minZ, maxX, maxZ, out) => {
  const S = sys;
  if (!S || !S.furniture.isActive) return;
  for (const r of S.furniture.recs.values()) {
    if (r.ok !== 1 || !r.groups.length) continue;
    if (r.groups[0].state !== GS.standing) continue;
    const rw = r.set.runway;
    if (rw.ax < minX || rw.ax > maxX || rw.az < minZ || rw.az > maxZ) continue;
    let site = SITE_CACHE.get(r.set.key);
    if (!site) {
      const size = SITE_SIZE.branch;
      const th = rw.yaw - Math.PI / 2;
      const c = Math.cos(th);
      const sn = Math.sin(th);
      site = {
        id: `tt.${r.set.key}`,
        kind: 'branch',
        name: `${r.set.name} Airstrip`,
        ax: rw.ax,
        az: rw.az,
        yaw: rw.yaw,
        elevation: rw.y + 0.6,
        hl: size.hl,
        hw: size.hw,
        ring: 4,
        seed: (r.set.i * 73856093) ^ (r.set.j * 19349663),
        runways: RUNWAYS.branch.map((q) => ({ ax: rw.ax + (q.x ?? 0) * c + q.z * sn, az: rw.az - (q.x ?? 0) * sn + q.z * c, headingDeg: headingOfYaw(rw.yaw), length: q.len, width: q.w })),
        reach: len2(size.hl, size.hw) + 10,
        blend: 0,
      };
      if (SITE_CACHE.size > 400) SITE_CACHE.clear();
      SITE_CACHE.set(r.set.key, site);
    }
    out.push(site);
  }
});

// ─────────────────────────────── commands ───────────────────────────────

const DOC_TABLE =
  'table [status | go [air|top|floor] [car|viper|jumbo…] | collapse [toward] | clock|teapot|tower [car] | restore] — B21 Giant\'s table (ring 4, north-north-east beyond 700 km): status; go = the nearest 1 km dining table: air = in a jet 3.5 km out at 1,100 m facing it (default), top = standing on the table top at the placemat\'s end (the 1 km drop at its edge), floor = at the foot of a table leg looking up; collapse = two legs of the nearest table snap (far side; toward = yours): the top tilts on the other two, slams its edge into the rug and slides off flat (~10 s, slow-mo, shockwave); clock / teapot / tower = fly (or drive: car) to the nearest landmark; restore = every fallen thing stands again';

function tableCommand(args: string[], ctx: GameContext): string {
  const S = sys;
  if (!S) return 'error: the giant\'s table is not running';
  const sub = args[0] ?? 'status';
  const w = args.slice(1);
  if (sub === 'status' || sub === 'info') return JSON.stringify(S.status());
  if (sub === 'restore') {
    S.restore();
    return '🍽️ every chair, book, domino and card is back where it was';
  }
  if (sub === 'collapse' || sub === 'down' || sub === 'fall') {
    const cam = ctx.engine.camera.position;
    const o = ctx.origin.offset;
    const cx = cam.x + o.x;
    const cz = cam.z + o.z;
    const r = S.furniture.nearest(cx, cz, 30000, (x) => x.groups[0]?.state === GS.standing) ?? S.findSet();
    if (!r || r.groups[0].state !== GS.standing) return 'error: no standing table within 30 km';
    const s = r.set;
    // the far side's legs give: the top tilts away from you (toward = at you)
    const toward = w.includes('toward') || w.includes('towards') || w.includes('me');
    const fx = toward ? cx : 2 * s.ax - cx;
    const fz = toward ? cz : 2 * s.az - cz;
    S.furniture.prepare(r);
    if (!S.collapseTable(r, fx, fz)) return 'error: that table is already down (table restore)';
    return `🍽️ two legs of the ${s.name} snap: 2,500 m of table top tilts ${toward ? 'toward' : 'away from'} you, slams its edge into the rug and slides off (~10 s), ${km(len2(s.ax - cx, s.az - cz))} away`;
  }
  if (sub === 'clock' || sub === 'teapot' || sub === 'tower') {
    const r = S.findSet((x) => x.landmark === sub);
    if (!r) return `error: no ${sub === 'clock' ? 'grandfather clock' : sub === 'teapot' ? 'teapot' : 'book tower'} within reach`;
    const s = r.set;
    const G = s.groups[s.lm];
    const back = sub === 'clock' ? 3200 : 1800;
    const x = G.x + Math.sin(G.yaw) * back;
    const z = G.z + Math.cos(G.yaw) * back;
    const air = !w.includes('car') && !w.includes('floor');
    const rep = air ? ctx.commands.exec(`teleport at ${Math.round(x)} ${Math.round(z)} agl ${Math.round(Math.max(300, G.h * 0.55))} heading ${Math.round(deg(G.x - x, G.z - z))} speed 120 as plane.viper`) : ctx.commands.exec(`teleport at ${Math.round(x)} ${Math.round(z)} exact heading ${Math.round(deg(G.x - x, G.z - z))} as car`);
    const what = sub === 'clock' ? 'a 2.5 km grandfather clock: the pendulum swings a minute each way, it strikes the hours' : sub === 'teapot' ? 'a teapot the size of a hill, steaming' : `the Book Tower, ${Math.round(G.h)} m of books`;
    return rep.startsWith('error') ? rep : `🕰️ ${what} · 'tabletopple ${sub}' · ${rep}`;
  }
  if (sub === 'go' || sub === 'goto' || sub === 'tp') {
    const r = S.findSet();
    if (!r) return "error: no giant's table within reach (biome go table)";
    const s = r.set;
    const as = w.includes('car') ? ' as car' : w.some((x) => PLANE_WORDS[x]) ? ` as plane.${planeOf(w, 'viper')}` : '';
    if (w.includes('top') || w.includes('deck')) {
      S.furniture.prepare(r);
      const st = runwayStart(s, 1000);
      const rep = ctx.commands.exec(`teleport at ${Math.round(st.x)} ${Math.round(st.z)} exact y ${(s.runway.y + 0.5).toFixed(1)} heading ${Math.round(st.heading)}${as || ' as car'}`);
      return rep.startsWith('error') ? rep : `🍽️ on the ${s.name}: 1,000 m above the rug, the placemat runway ahead, the cup and the edge beyond · ${rep}`;
    }
    if (w.includes('floor') || w.includes('leg') || w.includes('ground')) {
      const leg = s.items[1];
      const dx = leg.x - s.ax;
      const dz = leg.z - s.az;
      const l = Math.max(1, len2(dx, dz));
      const x = leg.x + (dx / l) * 260;
      const z = leg.z + (dz / l) * 260;
      const rep = ctx.commands.exec(`teleport at ${Math.round(x)} ${Math.round(z)} exact heading ${Math.round(deg(s.ax - x, s.az - z))}${as || ' as car'}`);
      return rep.startsWith('error') ? rep : `🍽️ under the ${s.name}: an 80 m table leg, the top a kilometre above you · ${rep}`;
    }
    // air: 3.5 km out, facing the table
    const p = S.furniture.focusAbs();
    let dx = p.x - s.ax;
    let dz = p.z - s.az;
    let l = len2(dx, dz);
    if (l < 1 || l > 30000) {
      dx = -Math.sin(s.yaw);
      dz = -Math.cos(s.yaw);
      l = 1;
    }
    dx /= l;
    dz /= l;
    const agl = numAfter(w, 'agl');
    const x = s.ax + dx * 3500;
    const z = s.az + dz * 3500;
    const rep = ctx.commands.exec(`teleport at ${Math.round(x)} ${Math.round(z)} agl ${Math.round(Number.isFinite(agl) ? agl : 1100)} heading ${Math.round(deg(-dx, -dz))} speed 160${as || ' as plane.viper'}`);
    return rep.startsWith('error') ? rep : `🍽️ the ${s.name}: a 2.5 km table top 1 km up, chairs taller than towers · 'tabletop go jet' to take off from its placemat · ${rep}`;
  }
  return `error: table ${sub}? (${DOC_TABLE})`;
}

const DOC_TABLETOP = 'tabletop go [jet|viper|jumbo|prop…] — start on the placemat runway of the nearest giant\'s table (an S02 airstrip 1 km up on a 2.5 km table top, 2 planes parked beside it); default a Viper jet: take off, then dive off the table edge into the 1 km drop';

function tabletopCommand(args: string[], ctx: GameContext): string {
  const S = sys;
  if (!S) return 'error: the giant\'s table is not running';
  const w = args[0] === 'go' || args[0] === 'goto' ? args.slice(1) : args;
  const r = S.findSet();
  if (!r) return "error: no giant's table within reach (biome go table)";
  if (r.groups[0].state !== GS.standing) return 'error: that table has come down (table restore)';
  const s = r.set;
  S.furniture.prepare(r);
  const type = planeOf(w, 'viper');
  const air = ctx.airports;
  const rw = s.runway;
  if (air) {
    externalSitesInRect(rw.ax - 50, rw.az - 50, rw.ax + 50, rw.az + 50, []);
    const rep = air.flyAt(type, `tt.${s.key}`);
    if (!rep.startsWith('error')) return `🍽️✈️ the ${s.name}'s placemat runway, 1,000 m above the rug · ${rep}`;
  }
  // fallback: on the placemat at its end, facing along it
  const st = runwayStart(s);
  const rep = ctx.commands.exec(`teleport at ${Math.round(st.x)} ${Math.round(st.z)} exact y ${(rw.y + 0.5).toFixed(1)} heading ${Math.round(st.heading)} as plane.${type}`);
  return rep.startsWith('error') ? rep : `🍽️✈️ the ${s.name}'s placemat runway · ${rep}`;
}

registerAgentCommand('table', (a, _r, ctx) => tableCommand(a, ctx), DOC_TABLE, { feature: NAME, aliases: ['gianttable', 'room'] });
registerAgentCommand('tabletop', (a, _r, ctx) => tabletopCommand(a, ctx), DOC_TABLETOP, { feature: NAME });

// ─────────────────────────────── dominoes / cards / topple ───────────────────────────────

const DOC_DOMINOES = 'dominoes [tip [n] | go [air|car] | status] — the nearest domino line of the giant\'s table (25 tiles 120 m tall, 40 m apart; 1 room set in 3): no word / tip = push the first standing tile (or tile n): the wave walks down the line at ~2 s a tile (≈ 50 s), each strike a deep clack and a puff of dust, the last tile crushes a toy car · go = 700 m behind the first tile, low (air) or on the floor (car) · status = fallen count';

function dominoesCommand(args: string[], ctx: GameContext): string {
  const S = sys;
  if (!S) return "error: the giant's table is not running";
  const sub = args[0] ?? 'tip';
  const r = S.findSet((x) => x.dom0 >= 0);
  if (!r) return "error: no domino line within reach (teleport table.dominoes)";
  const s = r.set;
  const d0 = s.items[s.groups[s.dom0].i0];
  if (sub === 'status') return `${S.dominoes.fallenCount(r)} / ${s.domN} dominoes down${S.dominoes.lineOf(r) ? ' (falling)' : ''}`;
  if (sub === 'go' || sub === 'goto') {
    const w = args.slice(1);
    const fx = Math.sin(d0.yaw);
    const fz = Math.cos(d0.yaw);
    const car = w.includes('car') || w.includes('floor') || w.includes('ground');
    const back = car ? 300 : 700;
    const x = d0.x - fx * back - fz * (car ? 120 : 250);
    const z = d0.z - fz * back + fx * (car ? 120 : 250);
    const rep = car ? ctx.commands.exec(`teleport at ${Math.round(x)} ${Math.round(z)} exact heading ${Math.round(deg(d0.x - x, d0.z - z))} as car`) : ctx.commands.exec(`teleport at ${Math.round(x)} ${Math.round(z)} agl 170 heading ${Math.round(deg(fx, fz))} speed 90 as plane.viper`);
    return rep.startsWith('error') ? rep : `🁫 the domino line: ${s.domN} tiles 120 m tall · 'dominoes' (or ram the first) · ${rep}`;
  }
  const n = numAfter(args, 'tip');
  const d = sub === 'tip' && Number.isFinite(n) ? Math.max(0, Math.min(s.domN - 1, Math.round(n))) : -1;
  if (!S.dominoes.start(r, d)) return 'error: those dominoes are already down (table restore)';
  ctx.events.emit('table.dominoes', { phase: 'start', fallen: 0, ax: d0.x, az: d0.z });
  const f = S.focusAbs();
  return `🁫 pushed: ${s.domN} dominoes, ~${Math.round(s.domN * 2)} s of falling, ${km(len2(d0.x - f.x, d0.z - f.z))} away — the last one lands on a toy car`;
}

const DOC_CARDS = 'cards [go [air|car] | collapse] — the nearest house of cards of the giant\'s table (40 cards, 5 stories, ~690 m; 1 room set in 4): go = 1.6 km out at 380 m in a jet (air, default) or on the floor 500 m away (car) · collapse = it comes down in ~20 s, cards sliding and fluttering down like paper (a jumbo into it does the same)';

function cardsCommand(args: string[], ctx: GameContext): string {
  const S = sys;
  if (!S) return "error: the giant's table is not running";
  const r = S.findSet((x) => x.cards >= 0);
  if (!r) return 'error: no house of cards within reach (teleport table.cards)';
  const s = r.set;
  const G = s.groups[s.cards];
  const sub = args[0] ?? 'go';
  if (sub === 'collapse' || sub === 'fall' || sub === 'down' || sub === 'blow') {
    const f = S.focusAbs();
    if (!S.collapseCards(r, f.x, f.z)) return 'error: that house of cards is already down (table restore)';
    return `🃏 40 cards coming down (~20 s), ${km(len2(G.x - f.x, G.z - f.z))} away`;
  }
  const w = args.slice(1);
  if (w.includes('car') || w.includes('floor') || w.includes('ground')) {
    const rep = ctx.commands.exec(`teleport at ${Math.round(G.x + 500)} ${Math.round(G.z)} exact heading 270 as car`);
    return rep.startsWith('error') ? rep : `🃏 a ${Math.round(G.h)} m house of cards · drive into it, or 'cards collapse' · ${rep}`;
  }
  const rep = ctx.commands.exec(`teleport at ${Math.round(G.x + 1600)} ${Math.round(G.z)} agl 380 heading 270 speed 120${w.includes('jumbo') ? ' as plane.jumbo' : ' as plane.viper'}`);
  return rep.startsWith('error') ? rep : `🃏 the house of cards dead ahead, ${Math.round(G.h)} m tall · fly into it, or 'cards collapse' · ${rep}`;
}

const TOPPLE_KINDS: Record<string, string> = { chair: 'chair', chairs: 'chair', stack: 'stack', books: 'stack', book: 'stack', lamp: 'lamp', clock: 'clock', tower: 'tower', toy: 'toy', car: 'toy', ball: 'ball', teapot: 'teapot' };
const DOC_TOPPLE = 'tabletopple [chair|books|lamp|clock|tower|toy|ball|teapot] [toward] — knock over the nearest such thing of the giant\'s table (≤ 30 km from the camera): away from you (toward = at you). Chairs and lamps take 10–13 s to go over (rod physics at 1,300× scale), the tips go supersonic, landings shake the floor and knock over whatever they land on (a chair onto a book stack onto the domino line…); the ball rolls, the teapot shatters (`topple chair|books|lamp|clock|toy|ball|teapot` forwards here)';

function toppleCommand(args: string[], ctx: GameContext): string {
  const S = sys;
  if (!S) return "error: the giant's table is not running";
  const kind = TOPPLE_KINDS[args.find((a) => TOPPLE_KINDS[a]) ?? 'chair'] ?? 'chair';
  const cam = ctx.engine.camera.position;
  const o = ctx.origin.offset;
  const cx = cam.x + o.x;
  const cz = cam.z + o.z;
  let best: { r: SetRec; gi: number; d: number } | null = null;
  const consider = (r: SetRec) => {
    for (let gi = 0; gi < r.set.groups.length; gi++) {
      const G = r.set.groups[gi];
      if (G.kind !== kind || r.groups[gi]?.state !== GS.standing) continue;
      const d = len2(G.x - cx, G.z - cz);
      if (d < 30000 && (!best || d < best.d)) best = { r, gi, d };
    }
  };
  for (const r of S.furniture.recs.values()) if (r.ok === 1 && r.groups.length) consider(r);
  if (!best) {
    const r = S.findSet((x) => x.groups.some((g) => g.kind === kind));
    if (r) consider(r);
  }
  const b = best as { r: SetRec; gi: number; d: number } | null;
  if (!b) return `error: no standing ${kind} within 30 km`;
  const G = b.r.set.groups[b.gi];
  let ux = G.x - cx;
  let uz = G.z - cz;
  if (args.includes('toward') || args.includes('towards') || args.includes('me')) {
    ux = -ux;
    uz = -uz;
  }
  if (kind === 'ball') S.falls.roll(b.r, b.gi, ux, uz, 45);
  else if (kind === 'teapot') S.shatterTeapot(b.r, b.gi);
  else if (kind === 'toy') S.crushToy(b.r, b.gi);
  else if (!S.falls.fell(b.r, b.gi, ux, uz, 0.12)) return `error: that ${kind} can't fall now`;
  return `🪑 the nearest ${kind} (${Math.round(G.h || 0)} m, ${km(b.d)} away) ${kind === 'ball' ? 'is rolling' : kind === 'teapot' ? 'shatters' : kind === 'toy' ? 'is crushed' : 'is going over'}`;
}

const DOC_CUP = 'cup [spill [toward] | go [air|car]] — the coffee cup on the nearest giant\'s table: spill (default) = it tips (away from you; toward = at you): the 100 m lake drains in 4 s, a brown wave 140° wide races across the table top pushing everything at 15 m/s (toy cars and crumbs ride it off the edge, a kilometre down), then pours off the edge as a 1 km brown waterfall for ~20 s and spreads a puddle on the rug · go = on the table top 500 m from the cup (car) or 1.8 km out level with it (air)';

function cupCommand(args: string[], ctx: GameContext): string {
  const S = sys;
  if (!S) return "error: the giant's table is not running";
  const r = S.findSet((x) => x.cup >= 0);
  if (!r) return "error: no giant's table within reach (biome go table)";
  const s = r.set;
  const cup = s.items[s.cup];
  const sub = args[0] ?? 'spill';
  const w = args.slice(1);
  if (sub === 'go' || sub === 'goto') {
    const dx = cup.x - s.ax;
    const dz = cup.z - s.az;
    const l = Math.max(1, len2(dx, dz));
    if (w.includes('air') || w.some((x) => PLANE_WORDS[x])) {
      const x = cup.x + (dx / l) * 1800;
      const z = cup.z + (dz / l) * 1800;
      const rep = ctx.commands.exec(`teleport at ${Math.round(x)} ${Math.round(z)} agl ${ROOM.top + 120} heading ${Math.round(deg(cup.x - x, cup.z - z))} speed 110 as plane.${planeOf(w, 'viper')}`);
      return rep.startsWith('error') ? rep : `☕ the coffee cup dead ahead on the ${s.name} · fly into it, or 'cup spill' · ${rep}`;
    }
    S.furniture.prepare(r);
    // on the table top, 500 m from the cup toward the table's middle, facing it
    const x = cup.x - (dx / l) * 500;
    const z = cup.z - (dz / l) * 500;
    const rep = ctx.commands.exec(`teleport at ${Math.round(x)} ${Math.round(z)} exact y ${(s.topY + 0.5).toFixed(1)} heading ${Math.round(deg(cup.x - x, cup.z - z))} as car`);
    return rep.startsWith('error') ? rep : `☕ on the table top, 500 m from a 100 m coffee cup · ram it, or 'cup spill' · ${rep}`;
  }
  if (S.spill.spilled(r) || S.spill.isSpilling(r)) return 'error: that cup is already spilled (table restore)';
  const cam = ctx.engine.camera.position;
  const o = ctx.origin.offset;
  let ux = cup.x - (cam.x + o.x);
  let uz = cup.z - (cam.z + o.z);
  if (len2(ux, uz) > 20000) {
    ux = 0;
    uz = 0;
  }
  if (w.includes('toward') || args.includes('toward') || args.includes('me')) {
    ux = -ux;
    uz = -uz;
  }
  S.furniture.prepare(r);
  if (!S.spillCup(r, ux, uz)) return "error: the cup can't spill now (its table is down?)";
  return `☕ the cup tips on the ${s.name}: a brown wave crosses the table, a 1 km coffee waterfall in ~${Math.round(8 + 0)} s`;
}

registerAgentCommand('cup', (a, _r, ctx) => cupCommand(a, ctx), DOC_CUP, { feature: NAME, aliases: ['coffee'] });

registerAgentCommand('dominoes', (a, _r, ctx) => dominoesCommand(a, ctx), DOC_DOMINOES, { feature: NAME, aliases: ['dominos'] });
registerAgentCommand('cards', (a, _r, ctx) => cardsCommand(a, ctx), DOC_CARDS, { feature: NAME, aliases: ['houseofcards', 'cardhouse'] });
// T1 hook (HEALTH-712): 'topple' is D03 collapse's alias since part 4 began (a boot error on every load); it forwards the table words here
registerAgentCommand('tabletopple', (a, _r, ctx) => toppleCommand(a, ctx), DOC_TOPPLE, { feature: NAME });

registerAgentState('table', () =>
  sys
    ? {
        near: sys.near,
        sets: sys.furniture.stats.accepted,
        shown: sys.furniture.stats.shown,
        instances: sys.furniture.stats.instances,
        colliders: sys.furniture.stats.colliders,
        handles: sys.furniture.stats.handles,
      }
    : null,
);

// ─────────────────────────────── places, targets ───────────────────────────────

let placeCache: { x: number; z: number; list: PlaceDef[] } | null = null;

function itemOf(s: RoomSet, k: number): { x: number; z: number; y: number } | null {
  const it = s.items.find((i) => i.k === k);
  return it ? { x: it.x, z: it.z, y: it.y } : null;
}

registerPlace(
  Object.assign((ctx: GameContext): PlaceDef[] => {
    const S = sys;
    if (!S || !ctx.game || !ctx.origin || !ctx.terrain?.findBiome) return [];
    const p = S.furniture.focusAbs();
    if (placeCache && len2(placeCache.x - p.x, placeCache.z - p.z) < 10000) return placeCache.list;
    const list: PlaceDef[] = [];
    try {
      const r = S.findSet();
      if (r) {
        const s = r.set;
        const st = runwayStart(s, 4200);
        list.push({ id: 'table.top', name: "Giant's table · Table Top (runway)", icon: '🍽️', category: 'biome', feature: NAME, ax: st.x, az: st.z, ring: 4, blurb: `A ${s.name} 1 km high: a 1.8 km placemat runway on its 2.5 km top. Line up and land, then dive off the edge.`, arrive: { agl: ROOM.top + 160, heading: Math.round(st.heading), speed: 90 } });
        const cup = itemOf(s, RK.cup);
        if (cup) {
          const dx = cup.x - s.ax;
          const dz = cup.z - s.az;
          const l = Math.max(1, len2(dx, dz));
          const x = cup.x + (dx / l) * 1800;
          const z = cup.z + (dz / l) * 1800;
          list.push({ id: 'table.cup', name: "Giant's table · Coffee Cup", icon: '☕', category: 'biome', feature: NAME, ax: x, az: z, ring: 4, blurb: 'A 100 m cup holding a lake of coffee on the table top. Hit it: it tips, a brown wave crosses the table and pours off the edge.', arrive: { agl: ROOM.top + 220, heading: Math.round(deg(cup.x - x, cup.z - z)) } });
        }
      }
      const rd = S.findSet((x) => x.dom0 >= 0);
      if (rd) {
        const s = rd.set;
        const d0 = s.items[s.groups[s.dom0].i0];
        const x = d0.x - Math.sin(d0.yaw) * 700;
        const z = d0.z - Math.cos(d0.yaw) * 700;
        list.push({ id: 'table.dominoes', name: "Giant's table · Domino Line", icon: '🁫', category: 'biome', feature: NAME, ax: x, az: z, ring: 4, blurb: '25 dominoes 120 m tall. Ram the first one: 50 s of falling, the last crushes a toy car.', arrive: { agl: 160, heading: Math.round(deg(Math.sin(d0.yaw), Math.cos(d0.yaw))) } });
      }
      const rc = S.findSet((x) => x.cards >= 0);
      if (rc) {
        const G = rc.set.groups[rc.set.cards];
        list.push({ id: 'table.cards', name: "Giant's table · House of Cards", icon: '🃏', category: 'biome', feature: NAME, ax: G.x + 1600, az: G.z, ring: 4, blurb: 'Forty playing cards, 690 m of house. Fly a jumbo into it.', arrive: { agl: 380, heading: 270 } });
      }
      const rl = S.findSet((x) => x.landmark !== '');
      if (rl) {
        const s = rl.set;
        const G = s.groups[s.lm];
        const label = s.landmark === 'clock' ? 'Grandfather Clock' : s.landmark === 'teapot' ? 'Teapot' : 'Book Tower';
        const icon = s.landmark === 'clock' ? '🕰️' : s.landmark === 'teapot' ? '🫖' : '📚';
        list.push({ id: `table.${s.landmark}`, name: `Giant's table · ${label}`, icon, category: 'biome', feature: NAME, ax: G.x + Math.sin(G.yaw) * 2200, az: G.z + Math.cos(G.yaw) * 2200, ring: 4, blurb: s.landmark === 'clock' ? 'A 2.5 km grandfather clock, its pendulum swinging a minute each way.' : s.landmark === 'teapot' ? 'A teapot the size of a hill, steaming.' : 'Eighteen books stacked 900 m high.', arrive: { agl: Math.round(G.h * 0.6), heading: Math.round(deg(-Math.sin(G.yaw), -Math.cos(G.yaw))) } });
      }
    } catch {
      /* no terrain yet */
    }
    placeCache = { x: p.x, z: p.z, list };
    return list;
  }, { feature: NAME }),
);

registerTargetProvider((words) => {
  const S = sys;
  if (!S || !words.length) return null;
  const w0 = words[0];
  if (w0 === 'table' || w0 === 'tabletop') {
    const r = S.findSet();
    return r ? { x: r.set.ax, z: r.set.az, name: `the ${r.set.name}` } : null;
  }
  if (w0 === 'cup' || w0 === 'coffee') {
    const r = S.findSet();
    const c = r ? itemOf(r.set, RK.cup) : null;
    return c ? { x: c.x, z: c.z, name: 'the coffee cup' } : null;
  }
  if (w0 === 'domino' || w0 === 'dominoes') {
    const r = S.findSet((x) => x.dom0 >= 0);
    if (!r) return null;
    const G = r.set.groups[r.set.dom0];
    return { x: G.x, z: G.z, name: 'the domino line' };
  }
  if (w0 === 'cards' || w0 === 'card' || (w0 === 'house' && words[1] === 'of')) {
    const r = S.findSet((x) => x.cards >= 0);
    if (!r) return null;
    const G = r.set.groups[r.set.cards];
    return { x: G.x, z: G.z, name: 'the house of cards' };
  }
  if (w0 === 'lamp') {
    const r = S.findSet();
    const c = r ? itemOf(r.set, RK.lamp) : null;
    return c ? { x: c.x, z: c.z, name: 'the floor lamp' } : null;
  }
  return null;
}, NAME);

// ─────────────────────────────── god menu, Codex ───────────────────────────────

const GOD: { id: string; label: string; icon: string; command: string }[] = [
  { id: 'table.fly', label: "Fly over the giant's table", icon: '🍽️', command: 'table go air' },
  { id: 'table.takeoff', label: 'Take off from the table top (Viper)', icon: '🛫', command: 'tabletop go jet' },
  { id: 'table.top', label: 'Drive on the table top', icon: '🚗', command: 'table go top car' },
  { id: 'table.floor', label: 'Under the table', icon: '🪑', command: 'table go floor car' },
  { id: 'table.dominoes', label: 'Push the first domino', icon: '🁫', command: 'dominoes' },
  { id: 'table.cards', label: 'Bring down the house of cards', icon: '🃏', command: 'cards collapse' },
  { id: 'table.chair', label: 'Knock over the nearest chair', icon: '🪑', command: 'tabletopple chair' },
  { id: 'table.lamp', label: 'Topple the floor lamp', icon: '💡', command: 'tabletopple lamp' },
  { id: 'table.ball', label: 'Kick the ball', icon: '⚽', command: 'tabletopple ball' },
  { id: 'table.spill', label: 'Spill the coffee', icon: '☕', command: 'cup spill' },
  { id: 'table.collapse', label: 'Bring the table down', icon: '🪵', command: 'table collapse' },
  { id: 'table.clock', label: 'Fly to the grandfather clock', icon: '🕰️', command: 'table clock' },
  { id: 'table.restore', label: 'Put the room back in order', icon: '♻️', command: 'table restore' },
];
for (const g of GOD) {
  registerGodItem({
    id: g.id,
    tab: 'chaos',
    section: "Giant's table",
    label: g.label,
    icon: g.icon,
    feature: NAME,
    kind: 'button',
    command: g.command,
    onPress: () => {
      const ctx = sys?.ctx;
      if (ctx) say(ctx, ctx.commands.exec(g.command));
    },
  });
}

registerCodex({
  id: 'B21',
  title: "Giant's table",
  pitch:
    "You're tiny: land a jet on a 1 km table, tip a coffee lake, topple 120 m dominoes. North-north-east in the absurd ring the world becomes a room without walls scaled 1,300 times: endless polished oak floorboards 200 m wide, rugs the size of districts, and dining tables whose tops float 1,000 m above the rug on 80 m legs. Chairs with seats at 600 m, stacks of books like skyscrapers, a coffee cup holding a 100 m lake of coffee, a pencil 230 m long, red toy cars bigger than any building, dominoes 120 m tall in a line across the floor, houses of cards 690 m high, floor lamps 2 km tall whose shades glow like moons at night, grandfather clocks swinging a pendulum longer than a bridge. Take off from a placemat runway, fly between the chair legs, dive off the table edge into the kilometre drop. Then break it: ram the first domino and a 50 s wave of clacks walks down the line until the last tile crushes a toy car; hit the coffee cup and it tips, a brown wave races across the table sweeping the toy cars off the edge and pours down as a kilometre-high coffee waterfall; fly a jumbo into the house of cards and forty cards flutter down like paper; knock over a chair or a 2 km lamp and its tip breaks the sound barrier before it slams into the floor and topples whatever it lands on; snap two table legs and the whole top tilts, slams its edge into the rug and slides off. On the hour the grandfather clocks strike.",
  category: 'World',
  feature: NAME,
  controls: {
    pc: "No new keys. Tab → Teleport → Biomes → Giant's table, or Places → Table Top (runway) / Coffee Cup / Domino Line / House of Cards. Tab → Chaos → Giant's table → Take off from the table top / Push the first domino / Spill the coffee / Bring the table down. Driving or flying into a domino, the cup, the card house or the ball sets it off; weapons work on everything.",
    pad: "GOD → Teleport → Places → Table Top · GOD → Chaos → Giant's table.",
    phone: "☰ GOD → Teleport → Places → Table Top · ☰ → Chaos → Giant's table.",
  },
  tryIt: 'time 17:00; tabletop go jet',
});

