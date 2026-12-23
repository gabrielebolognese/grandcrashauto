/**
 * T7 · SH01 · Ship fleet & sea lanes (src/features/ships). Eight original ships + a jet ski at real scale, built in code
 * (models/: hull loft, tiers with procedural windows, 3 LODs, nav lights), sailing O01's lanes (ShipTraffic.ts: data
 * far away, instanced impostors in view, kinematic rail ships near: ShipRail.ts), spawnable anywhere on water.
 * Public: `ctx.ships` / `ctx.features.ships` (IShips in types.ts). Commands `ships`, `ship …`; Spawn → Ships; Teleport
 * (superyacht anchorage, container / tanker lanes, ferry crossing…); map hull glyphs; Codex SH01.
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, registerPlayable, registerSpawnable, type PlaceDef, type SpawnHandle } from '../../game/registry';
import { playerPose } from '../../game/coreCommands';
import { registerMapMarkers, type MapMarker } from '../../ui/map/live';
import { registerMapAction } from '../../ui/map/actions';
import { KN, SHIP_SPECS, SHIPS_CFG } from './config';
import { ShipsSystem, headingToYaw, yawToHeading, type ShipRec } from './Ships';
import { SHIP_TYPES, type ShipTypeId } from './types';
import { len2 } from '../../core/math';
import { shipDriveCmd, registerShipDrive } from './drive';
import { registerMega } from './mega/register';
import { registerVs } from './vs/register';

const NAME = 'ships';
let sys: ShipsSystem | null = null;
let gctx: GameContext | null = null;

registerFeature({
  name: NAME,
  ids: ['SH01', 'SH02', 'SH03', 'SH04', 'SH05'],
  slot: 'postVehicle',
  create: (ctx) => {
    gctx = ctx;
    sys = new ShipsSystem(ctx);
    ctx.ships = sys;
    return sys;
  },
});

// SH02: the ship camera runs after the rig (postCamera, before the director composes overrides), Become → Ships,
// the helm commands (telegraph, overdrive, rudder, course, anchor, horn, beach), Codex: ./drive.ts
registerShipDrive(() => sys);
registerMega(() => sys, () => gctx); // SH04: places, megahorn, Codex
registerVs(() => sys, () => gctx); // SH05: ram / shoot / land commands, map RAM + LAND, Codex
for (const type of SHIP_TYPES) {
  const spec = SHIP_SPECS[type];
  registerPlayable({
    id: `ship.${type}`, name: `${spec.name} · ${spec.kind}`, icon: spec.icon, group: 'Ships', mode: 'ship', feature: NAME,
    get: () => {
      if (!sys) throw new Error('the ships feature is off');
      return sys.player.playable(type);
    },
  });
}

// ─────────────────────────────── helpers ───────────────────────────────

const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
const compass = (dx: number, dz: number) => COMPASS[Math.round(((((Math.atan2(dx, -dz) * 180) / Math.PI) + 360) % 360) / 45) % 8];
const km = (m: number) => (m < 950 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`);

const ALIAS: Record<string, ShipTypeId> = {
  speedboat: 'speedboat', speed: 'speedboat', boat: 'speedboat', riptide: 'speedboat', powerboat: 'speedboat',
  jetski: 'jetski', ski: 'jetski', skeeter: 'jetski', jet: 'jetski',
  trawler: 'trawler', fishing: 'trawler', marnie: 'trawler',
  yacht: 'yacht', superyacht: 'yacht', halcyon: 'yacht',
  ferry: 'ferry', coastline: 'ferry',
  container: 'container', containership: 'container', cargo: 'container', meridian: 'container', boxship: 'container',
  tanker: 'tanker', vlcc: 'tanker', oil: 'tanker', pelican: 'tanker', supertanker: 'tanker',
  liner: 'liner', cruise: 'liner', cruiseship: 'liner', solstice: 'liner',
  carrier: 'carrier', aircraftcarrier: 'carrier', bastion: 'carrier', navy: 'carrier',
  megaliner: 'megaliner', mega: 'megaliner', colossus: 'megaliner', aurelia: 'megaliner', megaship: 'megaliner',
  supercarrier: 'supercarrier', dominion: 'supercarrier', supcarrier: 'supercarrier',
  driftcity: 'driftcity', floatingcity: 'driftcity', drift: 'driftcity',
  dreadnought: 'dreadnought', battleship: 'dreadnought', tempest: 'dreadnought', warship: 'dreadnought',
  fpso: 'fpso', oilship: 'fpso', production: 'fpso',
  cruiser: 'cruiser', corsair: 'cruiser', heavycruiser: 'cruiser',
};
const typeOf = (w: string | undefined): ShipTypeId | null => (w ? ALIAS[w.toLowerCase().replace(/[^a-z]/g, '')] ?? null : null);

const HEAD: Record<string, number> = { n: 0, north: 0, ne: 45, e: 90, east: 90, se: 135, s: 180, south: 180, sw: 225, w: 270, west: 270, nw: 315 };

function playerAbs(ctx: GameContext): { x: number; z: number } {
  const p = playerPose(ctx).position;
  return { x: p.x + ctx.origin.offset.x, z: p.z + ctx.origin.offset.z };
}

function line(ctx: GameContext, r: ShipRec): string {
  const p = playerAbs(ctx);
  const spec = SHIP_SPECS[r.type];
  const d = len2(r.ax - p.x, r.az - p.z);
  const st = sys ? sys.stateOf(r) : r.rail ? 'near' : 'far';
  const f = r.rail?.float;
  const extra = r.rail?.piece ? ' · piece' : '';
  const fl = f && r.rail?.mode === 'free' ? ` · flooded ${Math.round(f.floodFrac * 100)} %, list ${Math.round((f.roll * 180) / Math.PI)}°, trim ${Math.round((f.pitch * 180) / Math.PI)}°` : '';
  return `#${r.id} ${r.type} "${spec.name}" ${km(d)} ${compass(r.ax - p.x, r.az - p.z)}, hdg ${Math.round(yawToHeading(r.yaw))}, ${Math.round(r.v / KN)} kn${r.kind === 'anchored' || r.aground ? ' (anchored)' : ''} · ${st}${extra}${fl}`;
}

function sortedRecs(ctx: GameContext): ShipRec[] {
  const s = sys;
  if (!s) return [];
  const p = playerAbs(ctx);
  return s.recs
    .filter((r) => !r.dead && (r.spawned || SHIPS_CFG.traffic > 0))
    .sort((a, b) => len2(a.ax - p.x, a.az - p.z) - len2(b.ax - p.x, b.az - p.z));
}

/**
 * `ship <verb> [ship] [rest…]`: the first word is the ship when it is '#id', a type, 'nearest', or a bare number that
 * is an existing ship id; else the nearest ship and every word is `rest`.
 */
function shipArgs(ctx: GameContext, words: string[]): { r: ShipRec | null; rest: string[] } {
  const w = words[0];
  const s = sys;
  if (w && s && (w.startsWith('#') || !!typeOf(w) || w === 'nearest' || (/^\d+$/.test(w) && !!s.rec(w)))) return { r: findRec(ctx, w), rest: words.slice(1) };
  return { r: findRec(ctx, undefined), rest: words };
}

function findRec(ctx: GameContext, w: string | undefined): ShipRec | null {
  const s = sys;
  if (!s) return null;
  if (!w || w === 'nearest') return sortedRecs(ctx)[0] ?? null;
  const id = w.replace(/^#/, '');
  const r = s.rec(id);
  if (r) return r;
  const t = typeOf(w);
  return t ? sortedRecs(ctx).find((x) => x.type === t) ?? null : null;
}

// ─────────────────────────────── spawn menu: Ships ───────────────────────────────

for (const type of SHIP_TYPES) {
  const spec = SHIP_SPECS[type];
  registerSpawnable({
    id: `ship.${type}`,
    name: `${spec.name} · ${spec.kind} (${spec.L} m)`,
    icon: spec.icon,
    group: 'Ships',
    feature: NAME,
    cost: { bodies: 1, draws: type === 'container' ? 8 : type === 'ferry' ? 5 : 3 },
    footprint: Math.max(3, spec.L * 0.55),
    spawn(at, ctx): SpawnHandle | null {
      const s = sys;
      if (!s) return null;
      const p = at.position.clone();
      let yaw = at.yaw;
      if (at.how !== 'map') {
        // it appears on the sea in front of you, broadside (you see its silhouette), sailing across your view
        if (at.how !== 'crosshair') {
          const ahead = spec.L * 0.5 + spec.deckB + 20;
          p.x += Math.sin(yaw) * ahead;
          p.z += Math.cos(yaw) * ahead;
        }
        yaw += Math.PI / 2;
      }
      const info = s.spawn(type, { position: p, yaw });
      if (!info) {
        ctx.events.emit('toast', { text: `🌊 ${s.lastError || 'No water here: teleport to a sea'}` });
        return null;
      }
      const id = info.id;
      const pos = new THREE.Vector3();
      return {
        get alive() {
          return !!s.rec(id);
        },
        get position() {
          const r = s.rec(id);
          return r ? s.localPos(r, pos) : null;
        },
        despawn() {
          s.despawn(id);
        },
      };
    },
  });
}

// ─────────────────────────────── Teleport: lanes, anchorage, crossing ───────────────────────────────

const PLACES: [ShipTypeId, string, string, string][] = [
  ['container', 'ships.container', 'Container lane', 'the Meridian Atlas and 1,900 boxes crawling along the lane'],
  ['tanker', 'ships.tanker', 'Tanker lane', 'a 330 m black wall: the Pelican Crown, laden'],
  ['ferry', 'ships.ferry', 'Ferry crossing', 'the Coastline Spirit mid-crossing, cars on deck'],
  ['liner', 'ships.liner', 'Liner route', 'the Solstice Grandeur: 66 m of balconies'],
  ['carrier', 'ships.carrier', 'Carrier at anchor', 'the Bastion: a floating runway'],
];

registerPlace(Object.assign((ctx: GameContext): PlaceDef[] => {
  const s = sys;
  if (!s || !ctx.origin) return [];
  const out: PlaceDef[] = [];
  const y = s.superyacht;
  if (y) {
    // 180 m off its port beam, 30 m up, facing it
    const nx = Math.cos(y.yaw);
    const nz = -Math.sin(y.yaw);
    out.push({
      id: 'ships.superyacht', name: 'Superyacht anchorage', icon: '🛥️', category: 'site', feature: NAME,
      ax: y.ax + nx * 180, az: y.az + nz * 180, blurb: 'the Halcyon Azure at anchor off the marina, pool party on deck',
      arrive: { agl: 30, heading: Math.round(yawToHeading(Math.atan2(-nx, -nz))) },
    });
  }
  if (SHIPS_CFG.traffic > 0) {
    const p = playerAbs(ctx);
    for (const [type, id, name, blurb] of PLACES) {
      let best: ShipRec | null = null;
      let bd = Infinity;
      for (const r of s.recs) {
        if (r.dead || r.spawned || r.type !== type) continue;
        const d = len2(r.ax - p.x, r.az - p.z);
        if (d < bd) {
          bd = d;
          best = r;
        }
      }
      if (!best) continue;
      const spec = SHIP_SPECS[type];
      const off = spec.L * 1.4 + 250;
      const nx = Math.cos(best.yaw);
      const nz = -Math.sin(best.yaw);
      out.push({
        id, name, icon: spec.icon, category: 'site', feature: NAME, ax: best.ax + nx * off, az: best.az + nz * off,
        blurb: `${blurb} · ${km(bd)} away`, arrive: { agl: Math.round(40 + spec.airDraft), heading: Math.round(yawToHeading(Math.atan2(-nx, -nz))) },
      });
    }
  }
  return out;
}, { feature: NAME }));

// ─────────────────────────────── map: hull glyphs + Watch it ───────────────────────────────

const markerPool: MapMarker[] = [];
const markers: MapMarker[] = [];
registerMapMarkers({
  id: 'ships.traffic',
  feature: NAME,
  kind: 'ship',
  list: () => {
    markers.length = 0;
    const s = sys;
    if (!s) return markers;
    let i = 0;
    for (const r of s.recs) {
      if (r.dead || (!r.spawned && SHIPS_CFG.traffic === 0)) continue;
      const spec = SHIP_SPECS[r.type];
      const m = (markerPool[i] ??= { id: '', kind: 'ship', ax: 0, az: 0, heading: 0, name: '' });
      i++;
      m.id = r.id;
      m.ax = r.ax;
      m.az = r.az;
      m.heading = yawToHeading(r.yaw);
      m.name = spec.name;
      m.length = spec.L;
      m.speed = r.v;
      m.icon = spec.icon;
      m.color = spec.color;
      const st = s.stateOf(r);
      const tag = st === 'held' || st === 'adrift' || st === 'beached' || st === 'sinking' || st === 'ramming' ? ` · ${st}` : r.spawned ? ' · spawned' : r.kind === 'anchored' ? ' · at anchor' : '';
      m.sub = `${spec.kind} · ${Math.round(r.v / KN)} kn${tag}`;
      m.hit = st === 'sinking';
      m.ref = r;
      markers.push(m);
    }
    return markers;
  },
});

registerMapAction({
  id: 'ships.look',
  label: 'Watch it',
  icon: '🔭',
  targets: ['ship'],
  feature: NAME,
  order: 30,
  when: (t) => !!t.id && !!sys?.rec(t.id),
  run: (t) => (sys && t.id && sys.lookAt(t.id) ? `watching ${t.name}` : 'error: that ship is gone'),
  doc: 'orbit camera on the ship (C ends it)',
});

registerMapAction({
  id: 'ships.beach',
  label: 'Beach it',
  icon: '🏖️',
  targets: ['ship'],
  feature: NAME,
  order: 31,
  when: (t) => !!t.id && !!sys?.rec(t.id) && sys.rec(t.id)!.kind !== 'wreck',
  run: (t) => (t.id ? beachCmd(t.id) : 'error: no ship'),
  doc: 'OVERDRIVE onto the nearest coast: it ploughs up the beach',
});
registerMapAction({
  id: 'ships.snap',
  label: 'Snap it',
  icon: '💥',
  targets: ['ship'],
  feature: NAME,
  order: 32,
  when: (t) => !!t.id && !!sys?.rec(t.id),
  run: (t) => (t.id ? splitCmd(t.id, 0.5) : 'error: no ship'),
  doc: 'break the hull in two: both halves flood and sink',
});
registerMapAction({
  id: 'ships.drop',
  label: 'Drop it',
  icon: '⬇️',
  targets: ['ship'],
  feature: NAME,
  order: 33,
  when: (t) => !!t.id && !!sys?.rec(t.id),
  run: (t) => (t.id ? dropCmd(t.id, 150) : 'error: no ship'),
  doc: 'lift it 150 m and let go',
});

function beachCmd(id: string): string {
  const s = sys;
  const r = s?.rec(id);
  if (!s || !r) return 'error: no such ship';
  const c = s.coastFrom(r.ax, r.az, Math.max(120, SHIP_SPECS[r.type].L * 0.6));
  if (!c) return `error: no coast within 8 km of #${id}`;
  return s.ram(id, c.ax, c.az) ? `🏖️ #${id} ${SHIP_SPECS[r.type].name}: OVERDRIVE for the coast ${km(len2(c.ax - r.ax, c.az - r.az))} ${compass(c.ax - r.ax, c.az - r.az)}` : `error: #${id} won't answer the helm (held, wrecked or aground)`;
}

function splitCmd(id: string, at: number): string {
  const s = sys;
  const r = s?.rec(id);
  if (!s || !r) return 'error: no such ship';
  const p = s.split(id, at);
  return p ? `💥 #${id} ${SHIP_SPECS[r.type].name} snapped in two: pieces #${p.join(' #')} (both flood through the break)` : `error: #${id} is too small (or already in 4 pieces)`;
}

/** SH03: one line of flooding / beam / pieces for a ship. */
function sinkLine(r: ShipRec): string {
  const s = sys;
  if (!s) return 'error: ships not running';
  const i = s.sink.info(r);
  const sp = SHIP_SPECS[r.type];
  if (!i) return `#${r.id} ${sp.name}: on the rails, dry (ship scuttle ${r.id} · ship hole ${r.id} mid port 20 · ship explode ${r.id})`;
  const ls = s.sink.lastSplit;
  return `#${r.id} ${sp.name}: ${i.flooded} % flooded · trim ${i.trim}° · list ${i.list}° ${i.listSide} · GM ${i.gm} m · hull girder ${i.beam} % · pieces ${i.pieces} · ${i.sinking ? 'SINKING' : 'afloat'} · fires ${i.burning} · whirlpool ${i.whirlpool}${i.splitTrim !== null ? ` · broke at ${i.splitTrim}° trim` : ''}${ls ? ` · last split momentum error ${ls.momentumErr.toFixed(3)} %` : ''}`;
}

function dropCmd(id: string, h: number): string {
  const s = sys;
  const r = s?.rec(id);
  if (!s || !r) return 'error: no such ship';
  return s.dropShip(id, h) ? `⬇️ #${id} ${SHIP_SPECS[r.type].name} dropped from ${Math.round(h)} m` : 'error: that ship cannot be lifted right now';
}

/** Root-space hole point: section (bow … stern), side (port + / starboard −), below the waterline. */
function holeCmd(id: string, where: string, side: string, area: number): string {
  const s = sys;
  const r = s?.rec(id);
  if (!s || !r) return 'error: no such ship';
  if (!s.materialise(id)) return 'error: that ship is not ready';
  const rail = s.rec(id)?.rail;
  if (!rail) return 'error: that ship is not ready';
  const tpl = rail.tpl;
  const U: Record<string, number> = { stern: 0.08, aft: 0.25, mid: 0.5, midships: 0.5, fwd: 0.72, bow: 0.9 };
  const u = U[where] ?? 0.82;
  const z = tpl.sternZ + (tpl.bowZ - tpl.sternZ) * u;
  const sx = side === 'port' ? 1 : side === 'starboard' || side === 'stbd' ? -1 : 0;
  const p = new THREE.Vector3(sx * SHIP_SPECS[r.type].B * 0.5, tpl.waterlineY - SHIP_SPECS[r.type].T * 0.5, z);
  rail.toWorld(p, p);
  s.damage(id, { point: p, area, energy: area * 4e6 });
  return `🕳️ #${id} ${SHIP_SPECS[r.type].name}: ${area} m² hole ${where || 'forward'}${sx ? ` (${side})` : ''} · it floods (sinkspeed ${SHIPS_CFG.sinkSpeed})`;
}

// ─────────────────────────────── commands ───────────────────────────────

function shipsCmd(args: string[], _raw: string, ctx: GameContext): string {
  const s = sys;
  if (!s) return 'error: ships not running';
  if (args[0] === 'traffic') {
    const w = args[1] ?? '';
    const v = w === 'off' || w === '0' ? 0 : w === 'dense' || w === '2' ? 2 : w === 'on' || w === '1' || w === 'normal' ? 1 : -1;
    if (v < 0) return `traffic is ${['off', 'on', 'dense'][s.traffic]} · ships traffic off|on|dense`;
    s.traffic = v;
    return `ship traffic ${['off', 'on', 'dense'][v]}`;
  }
  if (args[0] === 'stats') {
    const st = s.stats();
    const tris = s.factory?.stats().map((x) => `${x.type} ${x.tris.join('/')}${x.boxes ? ` +${x.boxes} boxes` : ''}`).join(' · ') ?? '';
    return `ships: ${st.recs} (near ${st.near}, far drawn ${st.far} (${st.cards} as cards), spawned ${st.spawned}) · lanes ${st.lanes} · wakes ${st.wakes} · far draws ${st.draws} / ${st.farTris} tris · templates ${st.ready ? 'ready' : 'building'}\nLOD tris: ${tris}`;
  }
  const list = sortedRecs(ctx);
  if (!list.length) return `no ships near you (traffic ${['off', 'on', 'dense'][s.traffic]}) · ship spawn <type> or ship lineup`;
  const n = Math.min(list.length, Number(args[0]) || 12);
  return [`${list.length} ships (traffic ${['off', 'on', 'dense'][s.traffic]}):`, ...list.slice(0, n).map((r) => line(ctx, r))].join('\n');
}

function shipCmd(args: string[], _raw: string, ctx: GameContext): string {
  const s = sys;
  if (!s) return 'error: ships not running';
  const sub = args[0] ?? '';
  const drv = shipDriveCmd(s, args, ctx, typeOf);
  if (drv !== null) return drv;
  if (sub === 'spawn') {
    const w = args.slice(1);
    const type = typeOf(w[0]);
    if (!type) return `error: ship spawn <${SHIP_TYPES.join('|')}> [here|ahead <m>|at <x> <z>] [heading <deg|n|e|s|w>] [speed <kn>|anchored]`;
    const spec = SHIP_SPECS[type];
    if (ctx.game.state !== 'driving' && ctx.game.state !== 'paused') ctx.game.play?.();
    const me = playerPose(ctx);
    const off = ctx.origin.offset;
    const p = me.position.clone();
    let yaw = me.yaw + Math.PI / 2;
    let where = 'ahead';
    const ai = w.indexOf('ahead');
    const at = w.indexOf('at');
    if (at >= 0 && Number.isFinite(Number(w[at + 1])) && Number.isFinite(Number(w[at + 2]))) {
      p.set(Number(w[at + 1]) - off.x, 0, Number(w[at + 2]) - off.z);
      where = `at ${w[at + 1]} ${w[at + 2]}`;
    } else if (w.includes('here')) {
      where = 'here';
    } else {
      const d = ai >= 0 && Number.isFinite(Number(w[ai + 1])) ? Number(w[ai + 1]) : spec.L * 0.5 + spec.deckB + 60;
      p.x += me.forward.x * d;
      p.z += me.forward.z * d;
      where = `${Math.round(d)} m ahead`;
    }
    const hi = w.indexOf('heading');
    if (hi >= 0 && w[hi + 1] !== undefined) {
      const hv = HEAD[w[hi + 1]] ?? Number(w[hi + 1]);
      if (Number.isFinite(hv)) yaw = headingToYaw(hv);
    }
    let kn: number | undefined;
    const si = w.indexOf('speed');
    if (w.includes('anchored') || w.includes('anchor') || w.includes('stop')) kn = 0;
    else if (si >= 0 && Number.isFinite(Number(w[si + 1]))) kn = Number(w[si + 1]);
    const info = s.spawn(type, { position: p, yaw, speedKn: kn });
    if (!info) return `error: ${s.lastError}`;
    const r = s.rec(info.id)!;
    return `spawned #${info.id} ${spec.name} (${spec.kind}, ${spec.L} m) ${where} · ${line(ctx, r)}`;
  }
  if (sub === 'lineup') {
    if (ctx.game.state !== 'driving' && ctx.game.state !== 'paused') ctx.game.play?.();
    const d = Number(args[1]) || 750;
    const got = s.lineup(d, Number(args[2]) || 150);
    if (!got.length) return `error: ${s.lastError || 'no water for the lineup'}`;
    return `lineup: ${got.map((i) => `#${i.id} ${i.type}`).join(', ')} · abeam 150 m apart, anchored, bows toward the camera`;
  }
  if (sub === 'look' || sub === 'watch') {
    const r = findRec(ctx, args[1]);
    if (!r) return 'error: no such ship · ships lists them';
    return s.lookAt(r.id) ? `watching ${line(ctx, r)} (C ends it)` : 'error: camera override unavailable';
  }
  if (sub === 'clear') return `cleared ${s.clearSpawned()} spawned ships`;
  if (sub === 'despawn' || sub === 'remove') {
    const r = findRec(ctx, args[1]);
    return r && s.despawn(r.id) ? `removed #${r.id}` : 'error: no such ship';
  }
  if (sub === 'horn') {
    const r = findRec(ctx, args[1]);
    if (!r) return 'error: no such ship';
    s.blow(r, args.includes('long') || args.includes('2'), args.includes('2') ? 2 : 1);
    return `📯 #${r.id} ${SHIP_SPECS[r.type].name}`;
  }
  if (sub === 'info') {
    const r = findRec(ctx, args[1]);
    if (!r) return 'error: no such ship';
    const sp = SHIP_SPECS[r.type];
    const v = r.rail?.visual;
    return `${line(ctx, r)}\n${sp.kind} · ${sp.L} × ${sp.deckB} × ${sp.T} m · air draft ${sp.airDraft} m · ${sp.displacement.toLocaleString('en-US')} t · top ${sp.topSpeed} km/h${v ? ` · LOD ${v.lod} · parts ${v.parts.map((p) => p.name).join(', ')}` : ''}`;
  }
  if (sub === 'lights') {
    const r = findRec(ctx, args[2]);
    const mode = (args[1] === 'on' || args[1] === 'off' ? args[1] : 'auto') as 'auto' | 'on' | 'off';
    for (const x of r ? [r] : s.recs) x.rail?.visual.setLights(mode);
    return `ship lights ${mode}`;
  }
  if (sub === 'visor' || sub === 'ramp') {
    const r = findRec(ctx, args[2] ?? 'ferry');
    if (!r?.rail) return 'error: no near ferry';
    r.rail.visual.setSurface(sub, args[1] === 'close' ? 0 : 1);
    return `${sub} ${args[1] === 'close' ? 'closed' : 'open'} on #${r.id}`;
  }
  if (sub === 'drop') {
    const { r, rest } = shipArgs(ctx, args.slice(1));
    if (!r) return 'error: no such ship';
    const h = Number(rest.find((a) => Number.isFinite(Number(a)))) || 150;
    return dropCmd(r.id, Math.max(5, Math.min(3000, h)));
  }
  if (sub === 'split' || sub === 'snap') {
    const { r, rest } = shipArgs(ctx, args.slice(1));
    if (!r) return 'error: no such ship';
    const n = Number(rest.find((a) => Number.isFinite(Number(a))));
    // SH03: `ship split [now]` = at the most loaded joint (between the funnels on a liner)
    if (!Number.isFinite(n)) return s.sink.splitNow(r);
    return splitCmd(r.id, Math.max(0, Math.min(1, n)));
  }
  if (sub === 'cut' || sub === 'sever') {
    // T6-N07 ask: a Sever plane across the hull at u (0 stern … 1 bow), tilted `tilt` deg (the bow side falls)
    const { r, rest } = shipArgs(ctx, args.slice(1));
    if (!r) return 'error: no such ship';
    const rail = s.realRail(r);
    if (!rail) return 'error: that ship is not ready';
    const nums = rest.map(Number).filter((x) => Number.isFinite(x));
    const u = Math.max(0.05, Math.min(0.95, nums[0] ?? 0.45));
    const tilt = (Math.max(-50, Math.min(50, nums[1] ?? 12)) * Math.PI) / 180;
    const tpl = rail.tpl;
    const z = tpl.sternZ + (tpl.bowZ - tpl.sternZ) * u;
    const P = rail.toWorld(new THREE.Vector3(0, 0, z), new THREE.Vector3());
    const N = new THREE.Vector3(0, Math.sin(tilt), Math.cos(tilt)).applyQuaternion(rail.curQ).normalize();
    const S = new THREE.Vector3(1, 0, 0).applyQuaternion(rail.curQ);
    const hb = SHIP_SPECS[r.type].B * 0.5 + 4;
    const plane = { px: P.x, py: P.y, pz: P.z, nx: N.x, ny: N.y, nz: N.z };
    const region = { ax: P.x - S.x * hb, ay: P.y, az: P.z - S.z * hb, bx: P.x + S.x * hb, by: P.y, bz: P.z + S.z * hb, reach: 6 };
    const n = ctx.sever ? ctx.sever.cut(plane, { region, only: ['ships'], source: 'command' }) : s.cutAt(plane, region);
    return n > 0 ? `✂️ ${SHIP_SPECS[r.type].name} severed at ${Math.round(u * 100)} % of her length: two pieces drift apart and flood` : `error: ${SHIP_SPECS[r.type].name} could not be cut there (too short, already in ${SHIPS_CFG.maxPieces} pieces, or the plane missed the piece)`;
  }
  if (sub === 'hole') {
    const { r, rest } = shipArgs(ctx, args.slice(1));
    if (!r) return 'error: no such ship';
    const where = rest.find((w) => ['bow', 'fwd', 'mid', 'midships', 'aft', 'stern'].includes(w)) ?? 'fwd';
    const side = rest.find((w) => ['port', 'starboard', 'stbd'].includes(w)) ?? '';
    const num = rest.map(Number).find((x) => Number.isFinite(x) && x > 0);
    const area = Math.max(0.1, Math.min(60, num ?? 12));
    return holeCmd(r.id, where, side, area);
  }
  if (sub === 'scuttle') {
    const { r, rest } = shipArgs(ctx, args.slice(1));
    if (!r) return 'error: no such ship';
    return s.sink.scuttle(r, rest.includes('fast'));
  }
  if (sub === 'explode' || sub === 'blow') {
    const { r, rest } = shipArgs(ctx, args.slice(1));
    if (!r) return 'error: no such ship';
    return s.sink.explode(r, rest.includes('tanks') || rest.includes('tank') || rest.includes('cargo') ? 'tanks' : 'engine');
  }
  if (sub === 'fire' || sub === 'burn') {
    const { r, rest } = shipArgs(ctx, args.slice(1));
    if (!r) return 'error: no such ship';
    return s.sink.fire(r, rest[0] ?? '');
  }
  if (sub === 'abandon') {
    const { r } = shipArgs(ctx, args.slice(1));
    if (!r) return 'error: no such ship';
    return s.sink.abandon(r);
  }
  if (sub === 'spill' || sub === 'boxes') {
    // SH03-b / SH05: n boxes off the top of the stacks over the low side (default 12); a ship on the rails is crippled
    const { r, rest } = shipArgs(ctx, args.slice(1));
    if (!r) return 'error: no such ship';
    if (!s.materialise(r.id)) return 'error: that ship is not ready';
    if (!r.rail?.visual.holds.length) return `error: #${r.id} ${SHIP_SPECS[r.type].name} carries no containers (ship spill container)`;
    const n = Math.max(1, Math.min(40, Number(rest.find((a) => Number.isFinite(Number(a)))) || 12));
    const got = s.sink.spill.spillN(r, n);
    const i = s.sink.spill.info();
    return got ? `📦 #${r.id} ${SHIP_SPECS[r.type].name}: ${got} containers over the side · ${i.floating} floating (${i.bodies} physical)` : `error: no boxes left aboard #${r.id}`;
  }
  if (sub === 'ducks' || sub === 'duck') {
    // SH05 Ducks: the nearest box ship (within 2.5 km) drops a duck container, else one bursts on the sea ahead of you
    return ducksCmd(ctx, args[1]);
  }
  if (sub === 'sink' || sub === 'damage' || sub === 'flood') {
    const r = findRec(ctx, args[1]);
    if (!r) return 'error: no such ship';
    return sinkLine(r);
  }
  if (sub === 'ram' || sub === 'beach') {
    const { r, rest: words } = shipArgs(ctx, args.slice(1));
    if (!r) return 'error: no such ship';
    if (sub === 'beach' || words.includes('coast')) return beachCmd(r.id);
    if (words.includes('off') || words.includes('lane')) return s.ram(r.id, NaN, NaN) ? `#${r.id} back to its lane` : 'error: no such ship';
    let ax = NaN;
    let az = NaN;
    const ai = words.indexOf('at');
    if (ai >= 0 && Number.isFinite(Number(words[ai + 1])) && Number.isFinite(Number(words[ai + 2]))) {
      ax = Number(words[ai + 1]);
      az = Number(words[ai + 2]);
    } else {
      const p = playerAbs(ctx);
      ax = p.x;
      az = p.z;
    }
    return s.ram(r.id, ax, az) ? `🚢 #${r.id} ${SHIP_SPECS[r.type].name} rams ${Math.round(ax)} ${Math.round(az)} at OVERDRIVE` : `error: #${r.id} won't answer the helm (held, wrecked or aground)`;
  }
  if (sub === 'grab') {
    const r = findRec(ctx, args[1]);
    if (!r) return 'error: no such ship';
    return s.grab(r.id) ? `✊ #${r.id} held (frozen until someone moves it): ship release ${r.id}` : 'error: cannot hold that ship';
  }
  if (sub === 'release' || sub === 'letgo') {
    const r = findRec(ctx, args[1]);
    if (!r?.hold) return 'error: that ship is not held';
    r.hold.release({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 });
    return `#${r.id} released`;
  }
  if (sub === 'sinkspeed') return sinkSpeedCmd(args.slice(1));
  return 'ship spawn <type> [here|ahead <m>|at <x> <z>] [heading <deg|n|e|s|w>] [speed <kn>|anchored] · ship lineup · ship look <id|nearest|type> · ship clear · ship horn [id] · ship info [id] · ship drop [id] [m] · ship split [id] [0..1] · ship hole [id] [bow|mid|stern] [port|starboard] [m²] · ship scuttle [id] [fast] · ship spill [id] [n] · ship ducks [id|ahead] · ship ram [id] [at x z|here] · ship ram [id] off · ship beach [id] · ship grab|release [id] · ship sinkspeed N';
}

/** `ship ducks [id|ahead]`: a duck container off the nearest box ship (≤ 2.5 km), else a burst on the sea ahead. */
function ducksCmd(ctx: GameContext, w: string | undefined): string {
  const s = sys;
  if (!s) return 'error: ships not running';
  let r = w && w !== 'ahead' ? findRec(ctx, w) : w === 'ahead' ? null : findRec(ctx, 'container');
  if (r && !s.materialise(r.id)) r = null;
  if (r && r.rail && r.rail.visual.root.position.distanceTo(ctx.engine.camera.position) > 2500) r = null;
  return s.sink.spill.forceDuck(r);
}

function sinkSpeedCmd(args: string[]): string {
  const v = Number(args[0]);
  if (Number.isFinite(v) && v > 0) SHIPS_CFG.sinkSpeed = Math.min(60, v);
  return `sinkspeed ${SHIPS_CFG.sinkSpeed} (flooding time × · a scuttled liner takes ~${Math.round((SHIPS_CFG.scuttleS * 6) / SHIPS_CFG.sinkSpeed / 6) / 10} min)`;
}

/** `abandon ship [id]`: the ship you drive, else the nearest. */
function abandonCmd(args: string[], ctx: GameContext): string {
  const s = sys;
  if (!s) return 'error: ships not running';
  const w = args.filter((a) => a !== 'ship');
  const r = w[0] ? findRec(ctx, w[0]) : s.player.rec ?? findRec(ctx, undefined);
  if (!r) return 'error: no ship near you';
  return s.sink.abandon(r);
}

registerAgentCommand('sinkspeed', (a) => sinkSpeedCmd(a), 'sinkspeed 1|6|20 · flooding time scale (6 = a scuttled liner in ~3 min)', { feature: NAME });
registerAgentCommand('abandon', (a, _raw, ctx) => abandonCmd(a, ctx), 'abandon ship [id] · the general alarm, lifeboats swing out, people jump (the ship you drive, else the nearest)', { feature: NAME });

registerAgentCommand('ships', shipsCmd, 'ships [n] · list the ships around you (#id type "name" distance, heading, knots) · ships traffic off|on|dense · ships stats', { feature: NAME });
registerAgentCommand('ship', shipCmd, 'ship spawn <speedboat|jetski|trawler|yacht|ferry|container|tanker|liner|carrier> [here|ahead <m>|at <x> <z>] [heading <deg|n|e|s|w>] [speed <kn>|anchored] · ship lineup [dist] [gap] · ship look <id|nearest|type> · ship clear · ship despawn <id> · ship horn [id] [long|2] · ship info [id] · ship lights on|off|auto · ship visor|ramp open|close · ship drop [id] [m] (lift + let go) · ship split [id] [0..1] (snap in two) · ship cut [id] [0..1] [tilt°] (a Sever plane across the hull: snaps her there) · ship hole [id] <bow|fwd|mid|aft|stern> [port|starboard] [m²] · ship scuttle [id] [fast] (bow seacocks: ~3 min at sinkspeed 6) · ship split [id] [now|0..1] · ship explode [id] [engine|tanks] · ship fire [id] <section> · ship abandon [id] · ship sink [id] (flooded %, trim, list, girder, pieces) · ship ram [id] [at <x> <z>|here] / ship ram [id] off · ship beach [id] (OVERDRIVE onto the nearest coast) · ship grab|release [id] · ship sinkspeed <n>', { feature: NAME, aliases: ['boat'] });

// ─────────────────────────────── god menu, state, Codex ───────────────────────────────

registerGodItem({
  id: 'ships.traffic', tab: 'world', section: 'Ships', label: 'Sea traffic', icon: '🚢', feature: NAME, kind: 'choice',
  options: [{ value: '0', label: 'Off' }, { value: '1', label: 'On' }, { value: '2', label: 'Dense' }],
  get: () => String(SHIPS_CFG.traffic),
  set: (v) => {
    if (sys) sys.traffic = Number(v);
  },
  command: 'ships traffic on',
});
registerGodItem({ id: 'ships.lineup', tab: 'world', section: 'Ships', label: 'Fleet lineup (all 9)', icon: '⚓', feature: NAME, kind: 'button', onPress: () => void sys?.lineup(), command: 'ship lineup' });
registerGodItem({ id: 'ships.clear', tab: 'world', section: 'Ships', label: 'Clear spawned ships', icon: '🧹', feature: NAME, kind: 'button', onPress: () => void sys?.clearSpawned(), command: 'ship clear' });
/** God buttons: act on the ship nearest to you, report as a toast. */
function godShip(fn: (id: string) => string): void {
  const ctx = gctx;
  if (!ctx) return;
  const id = findRec(ctx, undefined)?.id ?? null;
  const text = id ? fn(id) : 'error: no ship near you (Spawn → Ships, or Teleport → Container lane)';
  ctx.events.emit('toast', { text: text.replace(/^error: /, '⚠️ ') });
}
registerGodItem({
  id: 'ships.drop', tab: 'world', section: 'Ships', label: 'Drop the nearest ship from 150 m', icon: '⬇️', feature: NAME, kind: 'button',
  onPress: () => godShip((id) => dropCmd(id, 150)),
  command: 'ship drop nearest 150',
});
registerGodItem({
  id: 'ships.snap', tab: 'world', section: 'Ships', label: 'Snap the nearest ship in two', icon: '💥', feature: NAME, kind: 'button',
  onPress: () => godShip((id) => splitCmd(id, 0.5)),
  command: 'ship split nearest',
});
registerGodItem({
  id: 'ships.sever', tab: 'world', section: 'Ships', label: 'Sever the nearest ship (a planar cut across her hull)', icon: '✂️', feature: NAME, kind: 'button',
  onPress: () => godShip((id) => (gctx ? shipCmd(['cut', id], '', gctx) : 'error: no ship')),
  command: 'ship cut nearest',
});
registerGodItem({
  id: 'ships.beach', tab: 'world', section: 'Ships', label: 'Beach the nearest ship (OVERDRIVE)', icon: '🏖️', feature: NAME, kind: 'button',
  onPress: () => godShip((id) => beachCmd(id)),
  command: 'ship beach nearest',
});
registerGodItem({
  id: 'ships.scuttle', tab: 'world', section: 'Ships', label: 'Scuttle the nearest ship (bow seacocks)', icon: '🕳️', feature: NAME, kind: 'button',
  onPress: () => godShip((id) => (sys && sys.rec(id) ? sys.sink.scuttle(sys.rec(id)!, false) : 'error: no ship')),
  command: 'ship scuttle nearest',
});
registerGodItem({
  id: 'ships.explode', tab: 'world', section: 'Ships', label: 'Engine room explosion (nearest)', icon: '💥', feature: NAME, kind: 'button',
  onPress: () => godShip((id) => (sys && sys.rec(id) ? sys.sink.explode(sys.rec(id)!, 'engine') : 'error: no ship')),
  command: 'ship explode nearest engine',
});
registerGodItem({
  id: 'ships.tanks', tab: 'world', section: 'Ships', label: 'Blow the nearest tanker\'s cargo tanks', icon: '🛢️', feature: NAME, kind: 'button',
  onPress: () => godShip((id) => (sys && sys.rec(id) ? sys.sink.explode(sys.rec(id)!, 'tanks') : 'error: no ship')),
  command: 'ship explode tanker tanks',
});
registerGodItem({
  id: 'ships.spill', tab: 'world', section: 'Ships', label: 'Spill 20 containers (nearest box ship)', icon: '📦', feature: NAME, kind: 'button',
  onPress: () => {
    const ctx = gctx;
    if (!ctx) return;
    ctx.events.emit('toast', { text: shipCmd(['spill', 'container', '20'], '', ctx).replace(/^error: /, '⚠️ ') });
  },
  command: 'ship spill container 20',
});
registerGodItem({
  id: 'ships.ducks', tab: 'world', section: 'Ships', label: 'Rubber ducks! (a duck container bursts)', icon: '🦆', feature: NAME, kind: 'button',
  onPress: () => {
    const ctx = gctx;
    if (!ctx) return;
    ctx.events.emit('toast', { text: ducksCmd(ctx, undefined).replace(/^error: /, '⚠️ ') });
  },
  command: 'ship ducks',
});
registerGodItem({
  id: 'ships.abandon', tab: 'world', section: 'Ships', label: 'ABANDON SHIP (yours, else the nearest)', icon: '🛟', feature: NAME, kind: 'button',
  onPress: () => {
    const ctx = gctx;
    if (!ctx) return;
    ctx.events.emit('toast', { text: abandonCmd([], ctx).replace(/^error: /, '⚠️ ') });
  },
  command: 'abandon ship',
});
registerGodItem({
  id: 'ships.sinkspeed', tab: 'world', section: 'Ships', label: 'Sinking speed', icon: '⏳', feature: NAME, kind: 'choice',
  options: [{ value: '1', label: 'Real (×1)' }, { value: '6', label: 'Film (×6)' }, { value: '20', label: 'Fast (×20)' }],
  get: () => String(SHIPS_CFG.sinkSpeed),
  set: (v) => {
    SHIPS_CFG.sinkSpeed = Math.max(0.1, Number(v) || 6);
  },
  command: 'sinkspeed 6',
});

registerAgentState(NAME, (ctx) => {
  const s = sys;
  if (!s || !ctx.origin) return null;
  const st = s.stats();
  const near = sortedRecs(ctx).slice(0, 5).map((r) => line(ctx, r));
  return {
    traffic: ['off', 'on', 'dense'][s.traffic], ships: st.recs, near: st.near, far: st.far, spawned: st.spawned, lanes: st.lanes,
    held: st.held, adrift: st.free, pieces: st.pieces, ramming: st.ramming, sinkSpeed: SHIPS_CFG.sinkSpeed, counts: { ...s.counts }, nearest: near,
    sink: {
      ...s.sink.counts,
      whirlpools: s.sink.whirl.active,
      pulled: s.sink.whirl.pulled,
      slicksAlive: s.sink.oil.alive(),
      lastSplit: s.sink.lastSplit ? { ...s.sink.lastSplit, momentumErr: Math.round(s.sink.lastSplit.momentumErr * 1000) / 1000 } : null,
      spill: s.sink.spill.info(),
      sinking: sortedRecs(ctx).filter((r) => r.sink && (r.rail?.float?.floodFrac ?? 0) > 0.02).slice(0, 4).map((r) => ({ id: r.id, type: r.type, ...s.sink.info(r) })),
    },
  };
});

registerCodex({
  id: 'SH03',
  title: 'Sink it',
  pitch: 'Hole it, burn it, snap it in two: every ship floods compartment by compartment and sinks for real. The bow settles, she lists toward the damage, water spills over the bulkheads one by one, the stern climbs out of the sea until the propellers hang in the air, then the hull snaps with a groan of steel, the stern falls back, stands up and slides under. A whirlpool spins where she went down, and a few seconds later the boilers dome the sea white. Tankers burn instead: the sea catches fire, and their broken halves keep bending until one snaps again: three pieces. Box ships avalanche their containers into the sea: the torn bays empty into the gap, heeling decks shed their stacks, and hundreds of boxes bob and drift around the wreck (one in forty is full of rubber ducks). With the director on (O) it films every break, the stern standing up and the plunge.',
  category: 'Destruction',
  feature: NAME,
  controls: {
    pc: 'at a helm: X engine room explodes · 2 SCUTTLE (bow seacocks) · 3 SPLIT now · 4 ABANDON SHIP · any weapon holes hulls (below the waterline = flooding) · Tab → World → Ships: scuttle / engine room / tanker tanks / abandon / sinking speed',
    pad: 'at a helm: D-pad ↑ SCUTTLE (hold 1 s = SPLIT) · X/explode as in every mode · GOD → World → Ships: ABANDON SHIP, tanker tanks, sinking speed',
    phone: 'at a helm: SINK (tap = scuttle, long-press = split) · ☰ GOD → World → Ships: abandon ship, engine room, tanker tanks, sinking speed',
  },
  actions: ['ship.scuttle', 'ship.split', 'ship.abandon'],
  tryIt: 'night; weather clear; ship spawn liner ahead 700 heading e anchored; wait 2; ship scuttle liner; ship look liner',
});

registerCodex({
  id: 'SH01',
  title: 'Ships',
  pitch: 'Eight real-scale ships sail the seas: find them, follow them, wreck them. A 300 m container ship with 1,900 boxes, a 330 m tanker, a liner lit like a city, a carrier with a floating runway, a ferry, a superyacht with a pool party, a trawler with gulls, a speedboat and a jet ski. Drop one from the sky, snap it in two, send it up a beach at OVERDRIVE: every ship floats, floods and sinks for real.',
  category: 'Vehicles',
  feature: NAME,
  controls: {
    pc: 'Tab → Spawn → Ships (U repeats the last one at the crosshair) · Tab → Teleport → Superyacht anchorage, Container lane, Tanker lane, Ferry crossing · N map: hull glyphs → Watch it / Beach it / Snap it / Drop it · Tab → World → Ships: drop, snap, beach or hole the nearest ship',
    pad: 'GOD → Spawn → Ships · GOD → Teleport → lanes · GOD → World → Ships (drop / snap / beach / hole the nearest) · MAP: tap a ship → Beach it / Snap it / Drop it',
    phone: '☰ GOD → Spawn → Ships (tap a card: it appears on the sea in front of you) · ☰ GOD → World → Ships: drop / snap / beach / hole the nearest · MAP: tap a ship → Beach it, Snap it, Drop it',
  },
  tryIt: 'day; weather clear; ship spawn liner ahead 900 heading e anchored; wait 3; ship look nearest; wait 2; ship drop liner 220',
});
