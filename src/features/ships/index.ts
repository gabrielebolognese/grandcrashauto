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
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, registerSpawnable, type PlaceDef, type SpawnHandle } from '../../game/registry';
import { playerPose } from '../../game/coreCommands';
import { registerMapMarkers, type MapMarker } from '../../ui/map/live';
import { registerMapAction } from '../../ui/map/actions';
import { KN, SHIP_SPECS, SHIPS_CFG } from './config';
import { ShipsSystem, headingToYaw, yawToHeading, type ShipRec } from './Ships';
import { SHIP_TYPES, type ShipTypeId } from './types';
import { len2 } from '../../core/math';

const NAME = 'ships';
let sys: ShipsSystem | null = null;

registerFeature({
  name: NAME,
  ids: ['SH01'],
  slot: 'postVehicle',
  create: (ctx) => {
    sys = new ShipsSystem(ctx);
    ctx.ships = sys;
    return sys;
  },
});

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
  const st = r.rail ? 'near' : r.spawned ? 'spawned' : r.kind === 'anchored' ? 'anchored' : 'far';
  return `#${r.id} ${r.type} "${spec.name}" ${km(d)} ${compass(r.ax - p.x, r.az - p.z)}, hdg ${Math.round(yawToHeading(r.yaw))}, ${Math.round(r.v / KN)} kn${r.kind === 'anchored' || r.aground ? ' (anchored)' : ''} · ${st}`;
}

function sortedRecs(ctx: GameContext): ShipRec[] {
  const s = sys;
  if (!s) return [];
  const p = playerAbs(ctx);
  return s.recs
    .filter((r) => !r.dead && (r.spawned || SHIPS_CFG.traffic > 0))
    .sort((a, b) => len2(a.ax - p.x, a.az - p.z) - len2(b.ax - p.x, b.az - p.z));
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
      m.sub = `${spec.kind} · ${Math.round(r.v / KN)} kn${r.spawned ? ' · spawned' : r.kind === 'anchored' ? ' · at anchor' : ''}`;
      m.hit = false;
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
    return `ships: ${st.recs} (near ${st.near}, far drawn ${st.far}, spawned ${st.spawned}) · lanes ${st.lanes} · wakes ${st.wakes} · far draws ${st.draws} / ${st.farTris} tris · templates ${st.ready ? 'ready' : 'building'}\nLOD tris: ${tris}`;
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
  if (sub === 'spawn' || typeOf(sub)) {
    const w = sub === 'spawn' ? args.slice(1) : args;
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
  return 'ship spawn <type> [here|ahead <m>|at <x> <z>] [heading <deg|n|e|s|w>] [speed <kn>|anchored] · ship lineup · ship look <id|nearest|type> · ship clear · ship horn [id] · ship info [id]';
}

registerAgentCommand('ships', shipsCmd, 'ships [n] · list the ships around you (#id type "name" distance, heading, knots) · ships traffic off|on|dense · ships stats', { feature: NAME });
registerAgentCommand('ship', shipCmd, 'ship spawn <speedboat|jetski|trawler|yacht|ferry|container|tanker|liner|carrier> [here|ahead <m>|at <x> <z>] [heading <deg|n|e|s|w>] [speed <kn>|anchored] · ship lineup [dist] [gap] · ship look <id|nearest|type> · ship clear · ship despawn <id> · ship horn [id] [long|2] · ship info [id] · ship lights on|off|auto · ship visor|ramp open|close', { feature: NAME, aliases: ['boat'] });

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

registerAgentState(NAME, (ctx) => {
  const s = sys;
  if (!s || !ctx.origin) return null;
  const st = s.stats();
  const near = sortedRecs(ctx).slice(0, 5).map((r) => line(ctx, r));
  return { traffic: ['off', 'on', 'dense'][s.traffic], ships: st.recs, near: st.near, far: st.far, spawned: st.spawned, lanes: st.lanes, nearest: near };
});

registerCodex({
  id: 'SH01',
  title: 'Ships',
  pitch: 'Eight real-scale ships sail the seas: find them, follow them, wreck them. A 300 m container ship with 1,900 boxes, a 330 m tanker, a liner lit like a city, a carrier with a floating runway, a ferry, a superyacht with a pool party, a trawler with gulls, a speedboat and a jet ski.',
  category: 'Vehicles',
  feature: NAME,
  controls: {
    pc: 'Tab → Spawn → Ships (U repeats the last one at the crosshair) · Tab → Teleport → Superyacht anchorage, Container lane, Tanker lane, Ferry crossing · N map: hull glyphs, Watch it',
    pad: 'GOD → Spawn → Ships · GOD → Teleport → lanes · MAP shows the traffic',
    phone: '☰ GOD → Spawn → Ships (tap a card: it appears on the sea in front of you) · ☰ GOD → Teleport · MAP',
  },
  tryIt: 'sunset; weather clear; fly jumbo over sea agl 80; ship lineup 1000; wait 2; ship look nearest',
});
