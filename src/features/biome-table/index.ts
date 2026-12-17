/**
 * B21 · Giant's table (T4) — the live module of the def src/terrain/biomes/defs/b21-table.ts (Codex 'B21').
 * North-north-east beyond 700 km the world is a room without walls scaled 1,300×: this module draws the room sets of
 * the pure lattice src/terrain/gen/roomsets.ts (furniture.ts: one BatchedMesh, colliders, D01), registers every table's
 * placemat as an S02 airstrip (land a jet on a 1 km table), and runs the destruction (falls, dominoes, the cup spill,
 * the house of cards). Feature `table` = `ctx.features.table`.
 */
import * as THREE from 'three';
import { CONFIG } from '../../config';
import { len2 } from '../../core/math';
import { compileBeforeShow } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, registerTargetProvider, type PlaceDef } from '../../game/registry';
import { ROOM, RK, type RoomSet } from '../../terrain/gen/roomsets';
import { RUNWAYS, SITE_SIZE, headingOfYaw } from '../../world/gen/airportSite';
import { externalSitesInRect, registerAirportSource, type AirportSite } from '../airports/gen';
import { TC } from './config';
import { Furniture, GS, type SetRec } from './furniture';
import { TABLE_UNIFORMS } from './material';

const NAME = 'table';

declare module '../../game/features' {
  interface FeatureMap {
    table: TableSystem;
  }
}

export class TableSystem implements FeatureSystem {
  readonly name = NAME;
  readonly furniture: Furniture;
  /** B21 within 40 km of the camera (checked every second). */
  near = false;
  private nearT = 0;
  private offs: (() => void)[] = [];
  private clock = 0;
  private compiled = false;

  constructor(readonly ctx: GameContext) {
    this.furniture = new Furniture(ctx);
  }

  init(): void {
    const ctx = this.ctx;
    ctx.engine.scene.add(this.furniture.mesh);
    this.furniture.mesh.visible = false;
    this.offs.push(
      ctx.events.on('damage.restored', (e) => {
        if (e.near) return;
        this.restore();
      }),
    );
  }

  update(dt: number): void {
    const ctx = this.ctx;
    const realDt = ctx.engine.realDt ?? dt;
    this.clock += realDt;
    TABLE_UNIFORMS.uTTime.value = this.clock % 1000;
    if ((this.nearT -= realDt) <= 0) {
      this.nearT = 1;
      let w = 0;
      try {
        w = ctx.terrain?.biomeWeightNear?.(NAME, 40000) ?? 0;
      } catch {
        w = 0;
      }
      const suspended = !!(ctx.terrain as unknown as { suspended?: boolean } | undefined)?.suspended;
      this.near = w > 0 && !suspended;
      this.furniture.setActive(this.near);
      if (this.near && !this.compiled) {
        this.compiled = true;
        compileBeforeShow(ctx, [this.furniture.mesh]);
      }
    }
    this.furniture.update(dt, realDt);
    // the table under the focus gets its colliders at once (teleports, landings)
    if (this.near) {
      const f = this.furniture.focusAbs();
      const r = this.furniture.nearest(f.x, f.z, TC.physDist);
      if (r) {
        const g = r.groups[0];
        if (g && g.colsState !== g.state && g.state !== GS.falling) this.furniture.prepare(r);
      }
    }
  }

  restore(): void {
    this.furniture.restoreAll();
  }

  /** Where to search: the focus when in / near the room, else the nearest B21 site. */
  searchFrom(): { x: number; z: number; far: boolean } | null {
    const p = this.furniture.focusAbs();
    if (this.near || this.furniture.isTable(p.x, p.z)) return { x: p.x, z: p.z, far: false };
    const s = this.ctx.terrain?.findBiome?.(NAME, p.x, p.z);
    return s ? { x: s.ax, z: s.az, far: true } : null;
  }

  /** The nearest accepted room set (optionally one with dominoes / cards / a landmark). */
  findSet(pred?: (s: RoomSet) => boolean): SetRec | null {
    const from = this.searchFrom();
    if (!from) return null;
    return this.furniture.findSync(from.x, from.z, from.far ? 24000 : 30000, pred, 80);
  }

  status(): Record<string, unknown> {
    return { near: this.near, active: this.furniture.isActive, ...this.furniture.stats };
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs.length = 0;
    this.furniture.dispose();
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
  'table [status | go [air|top|floor] [car|viper|jumbo…] | restore] — B21 Giant\'s table (ring 4, north-north-east beyond 700 km): status; go = the nearest 1 km dining table: air = in a jet 3.5 km out at 1,100 m facing it (default), top = standing on the table top at the placemat\'s end (the 1 km drop at its edge), floor = at the foot of a table leg looking up; restore = every fallen thing stands again';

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
    "You're tiny: land a jet on a 1 km table, tip a coffee lake, topple 120 m dominoes. North-north-east in the absurd ring the world becomes a room without walls scaled 1,300 times: endless polished oak floorboards 200 m wide, rugs the size of districts, and dining tables whose tops float 1,000 m above the rug on 80 m legs. Chairs with seats at 600 m, stacks of books like skyscrapers, a coffee cup holding a 100 m lake of coffee, a pencil 230 m long, red toy cars bigger than any building, dominoes 120 m tall in a line across the floor, houses of cards 690 m high, floor lamps 2 km tall whose shades glow like moons at night, grandfather clocks swinging a pendulum longer than a bridge. Take off from a placemat runway, fly between the chair legs, dive off the table edge into the kilometre drop.",
  category: 'World',
  feature: NAME,
  controls: {
    pc: "No new keys. Tab → Teleport → Biomes → Giant's table, or Places → Table Top (runway) / Coffee Cup / Domino Line / House of Cards. Tab → Chaos → Giant's table → Take off from the table top.",
    pad: "GOD → Teleport → Places → Table Top · GOD → Chaos → Giant's table.",
    phone: "☰ GOD → Teleport → Places → Table Top · ☰ → Chaos → Giant's table.",
  },
  tryIt: 'time 17:00; tabletop go jet',
});

void CONFIG;
void THREE;
