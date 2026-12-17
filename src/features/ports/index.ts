/**
 * T5-N03 · Megaports (feature `ports`, slot postVehicle, `ctx.features.ports`): every O01 mainland harbour is a
 * container terminal: a level quay pad (terrain corridor strips) with an R01 spur road to its gate, 4–10 ship-to-shore
 * gantry cranes (82 m) on the quay rails that topple ALONG the quay into each other (dominoes; booms slump into the
 * water or across the moored SH01 container ship), container blocks of 2 000–9 000 boxes (one instanced pool) whose
 * columns promote to real bodies when rammed / blasted / hit by falling boxes (avalanches), burst containers SPILL their
 * cargo (rubber ducks that float forever, beach balls, sneakers, planks, sparking TVs, cooking-off fireworks), a hazmat
 * row (S07 chain), straddle carriers and yard gantries, and a PLAYABLE gantry crane (mode 'gantry').
 * Files: gen.ts (pure) · models.ts · kit.ts · Port.ts · Crane.ts · Boxes.ts · Cargo.ts · PortSystem.ts · sound.ts.
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, registerPlayable, registerSpawnable, registerTargetProvider, type PlaceDef, type SpawnHandle } from '../../game/registry';
import { headingOfYaw } from '../../world/gen/airportSite';
import { KINDS, type SpillKind } from './Cargo';
import { PORTS } from './config';
import { BOX, DECK_Y, LIVERIES, portAisles, portById, portX, portZ, type PortSite } from './gen';
import { PortSystem } from './PortSystem';
import { len2 } from '../../core/math';

const NAME = 'ports';

declare module '../../core/events' {
  interface GameEvents {
    /** A container terminal was built around the player (≤ 2.5 km). */
    'ports.loaded': { id: string; name: string };
    /** A gantry crane started to topple. */
    'ports.craneFall': { port: string; crane: number };
  }
}

/** Public API (ctx.features.ports). */
export interface PortsApi {
  readonly loaded: number;
  /** Topple the end crane of the nearest port toward the others (the domino). */
  dominoes(): string;
  /** Spill a cargo kind at a LOCAL point. */
  spill(kind: SpillKind | 'fireworks', at: THREE.Vector3): void;
}

declare module '../../game/features' {
  interface FeatureMap {
    ports: PortsApi;
  }
}

let sys: PortSystem | null = null;
let gctx: GameContext | null = null;

registerFeature({
  name: NAME,
  ids: ['T5-N03'],
  slot: 'postVehicle',
  create(ctx) {
    gctx = ctx;
    const s = new PortSystem(ctx);
    sys = s;
    s.dominoes = () => dominoes(ctx);
    return s;
  },
});

// the gantry cab drives the camera: after the camera rig (postCamera)
registerFeature({
  name: 'portcab',
  slot: 'postCamera',
  order: 6,
  create(ctx) {
    return {
      name: 'portcab',
      init() {},
      update(dt: number) {
        sys?.cab.update(dt, ctx.engine.realDt);
      },
    };
  },
});

registerPlayable({
  id: 'ports.crane', name: 'Gantry crane', icon: '🏗️', group: 'Machines', mode: 'gantry', feature: NAME,
  get: () => {
    if (!sys) throw new Error('ports not created');
    return sys.cab.playable();
  },
});

// ─────────────────────────────── helpers ───────────────────────────────
const compass = (dx: number, dz: number) => ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(((Math.atan2(dx, -dz) * 180) / Math.PI + 360) / 45) % 8];
const km = (m: number) => (m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m)} m`);

function pick(arg: string | undefined): { P: PortSite; dist: number } | null {
  if (!sys) return null;
  const list = sys.list(true);
  if (!list.length) return null;
  if (!arg || arg === 'nearest' || arg === 'port' || arg === 'near') return list[0];
  const n = parseInt(arg, 10);
  if (Number.isFinite(n) && String(n) === arg) return list[Math.max(0, Math.min(list.length - 1, n - 1))] ?? null;
  const id = arg.replace(/^port-/, '');
  const hit = list.find((e) => e.P.id === id || e.P.name.toLowerCase().includes(arg) || e.P.short.toLowerCase().includes(arg));
  if (hit) return hit;
  const P = portById(id);
  return P ? { P, dist: len2(P.ax - sys.focusAbs.x, P.az - sys.focusAbs.z) } : null;
}

/** The canyon start: the aisle nearest the gate, at the quay end, facing inland. */
function arrival(P: PortSite): { x: number; z: number; heading: number } {
  const yaw = Math.atan2(-P.nx, -P.nz);
  const A = portAisles(P);
  let u = A[0] ?? 0;
  for (const x of A) if (Math.abs(x - P.gateU * 0.3) < Math.abs(u - P.gateU * 0.3)) u = x;
  const v = 66;
  return { x: portX(P, u, v), z: portZ(P, u, v), heading: headingOfYaw(yaw) };
}

/** Make sure the nearest port within 3 km is built (commands: flush the sliced build now). */
function ensureNear(ctx: GameContext): ReturnType<PortSystem['nearestPort']> {
  if (!sys) return null;
  let port = sys.nearestPort();
  if (port && port.dist < 3000) return port;
  const e = sys.list(false)[0] ?? sys.list(true)[0];
  if (!e || e.dist > 3200) return null;
  port = sys.load(e.P);
  ctx.tasks.flush('ports');
  return port && port.built ? port : null;
}

function dominoes(ctx: GameContext): string {
  const port = ensureNear(ctx);
  if (!port) return 'error: no container terminal within 3 km (port go nearest first)';
  const first = port.cranes.find((c) => c.up);
  if (!first) return `error: every crane of ${port.P.name} is already down (port reset)`;
  // cut the legs of the end crane: it goes over toward the rest of the row
  const toward = first.next ? 1 : -1;
  first.base(_p);
  _p.y += 4;
  ctx.fx.blast?.({ position: _p, radius: 10, fireball: 4, tier: 'medium', impulse: 8, damage: false, source: 'ports.cut' });
  first.topple(toward, PORTS.crane.omega0 + 0.1);
  const n = port.cranes.filter((c) => c.up).length + 1;
  return `🏗️ ${port.P.name}: crane 1's legs are cut, it goes over onto crane 2… ${n} cranes in a row (watch the quay for ~${Math.round(n * 1.6 + 4)} s)`;
}

const _p = new THREE.Vector3();
const _f = new THREE.Vector3();

/** Become the gantry crane of the nearest port (teleport to the nearest port first when none is within 3 km). */
function craneCmd(ctx: GameContext): string {
  if (!sys) return 'error: the ports feature is not running';
  const port = ensureNear(ctx);
  if (port) {
    sys.pendingCrane = 4;
    return `🏗️ climbing into a gantry crane of ${port.P.name} · W/S rails · A/D trolley · Space/Ctrl hoist · E grab · Q swing · C view · F out`;
  }
  const r = ctx.commands.exec('port go nearest');
  if (r.startsWith('error')) return r;
  sys.pendingCrane = 12;
  return `${r}\n🏗️ …and up the ladder into the nearest crane as soon as the terminal is built`;
}

// ─────────────────────────────── commands ───────────────────────────────
const DOC =
  'port [list | go nearest|<n>|<name>|cab | dominoes | hazmat | convoy [in|out] | tip [rtg|carrier] | spill ducks|balls|sneakers|planks|tvs|fireworks [sea] | crane | avalanche | reset] · megaports: a container terminal on every long harbour quay (cranes, container canyons, hazmat row, a moored container ship) · ' +
  'port go = teleport to the canyon start inside the gate (facing inland down an aisle 6 boxes high), go cab = into the nearest gantry crane · port dominoes = cut crane 1\'s legs: it topples along the quay into the next one, and the next… (booms slam into the ship / the water) · ' +
  'port spill <kind> = a container bursts 30 m ahead (sea = over the harbour: ducks float and drift forever) · port avalanche = the nearest block\'s top tiers come down · port convoy = 3–6 container trucks up / down the access road (R04 traffic: they U-turn at the gate) · port tip = the nearest yard gantry topples onto the stacks (ram a leg > 10 m/s or blast it too) · port crane = become the gantry crane · port reset = cranes up, stacks refilled';

registerAgentCommand(
  NAME,
  (args, _raw, ctx) => {
    if (!sys) return 'error: the ports feature is not running';
    const s = sys;
    const sub = args[0] ?? 'list';
    if (sub === 'reset' || sub === 'rebuild') {
      const n = s.reset();
      return n ? `♻️ ${n} terminal${n > 1 ? 's' : ''} rebuilt: cranes standing, stacks refilled, spills swept` : 'no terminal loaded (port go first)';
    }
    if (sub === 'crane' || (sub === 'go' && (args[1] === 'cab' || args[1] === 'crane'))) return craneCmd(ctx);
    if (sub === 'go' || sub === 'tp' || sub === 'view') {
      const e = pick(args[1]);
      if (!e) return 'error: no container terminal within 40 km (the coast is far: teleport to the sea first)';
      const a = arrival(e.P);
      const air = args.includes('air');
      const r = ctx.commands.exec(`teleport at ${Math.round(a.x)} ${Math.round(a.z)}${air ? ' agl 160' : ''} heading ${Math.round(a.heading)}`);
      if (r.startsWith('error')) return r;
      return `🏗️ ${e.P.name} (port-${e.P.id}): at the quay end of a container canyon, facing inland · ${e.P.craneU.length} gantry cranes behind you on the quay`;
    }
    if (sub === 'dominoes' || sub === 'domino') return dominoes(ctx);
    if (sub === 'convoy' || sub === 'trucks') {
      if (!ensureNear(ctx)) return 'error: no container terminal within 3 km (port go first)';
      return s.convoy(args[1] === 'out' ? false : args[1] === 'in' ? true : undefined);
    }
    if (sub === 'tip' || sub === 'topple') {
      const port = ensureNear(ctx);
      const f = ctx.control.active.focus;
      if (!port || !f || !port.life) return 'error: no container terminal within 3 km';
      const kind: 0 | 1 = args[1] === 'carrier' || args[1] === 'straddle' ? 0 : 1;
      if (!port.collidersOn) return 'error: get within 600 m of the yard first (the machines only tip near you)';
      return port.life.tipNearest(f, kind) ? (kind ? '🏗️ the nearest yard gantry goes over sideways onto the stacks' : '🏗️ the nearest straddle carrier tips over') : `error: every ${kind ? 'yard gantry' : 'straddle carrier'} is already down (port reset)`;
    }
    if (sub === 'hazmat') {
      const port = ensureNear(ctx);
      if (!port) return 'error: no container terminal within 3 km';
      return port.igniteHazmat();
    }
    if (sub === 'spill') {
      const kind = (args[1] ?? 'ducks') as SpillKind | 'fireworks';
      if (!(KINDS as readonly string[]).includes(kind) && kind !== 'fireworks') return `error: spill ${KINDS.join('|')}|fireworks`;
      const f = ctx.control.active.focus;
      if (!f) return 'error: nothing in control';
      const port = s.nearestPort();
      if (args.includes('sea') && port) {
        port.quayPoint(_p);
      } else {
        const yaw = ctx.cameraRig ? Math.atan2(-ctx.engine.camera.matrixWorld.elements[8], -ctx.engine.camera.matrixWorld.elements[10]) : 0;
        _p.set(f.x + Math.sin(yaw) * 30, 0, f.z + Math.cos(yaw) * 30);
        _p.y = ctx.world.groundHeightAt(_p.x, _p.z);
        if (_p.y < 0) _p.y = 0;
      }
      _p.y += 8;
      const n = kind === 'ducks' ? 3 : 1;
      for (let k = 0; k < n; k++) s.spillAt(kind, _f.set(_p.x + (k - 1) * 4, _p.y + k * 1.5, _p.z));
      return `📦 a container bursts: ${kind === 'ducks' ? 'a flood of rubber ducks' : kind}${args.includes('sea') ? ' over the harbour' : ' 30 m ahead'}`;
    }
    if (sub === 'avalanche') {
      const port = ensureNear(ctx);
      const f = ctx.control.active.focus;
      if (!port || !f) return 'error: no container terminal within 3 km';
      const n = port.avalanche(f);
      return n ? `📦 the nearest container block lets go: ${n} columns come down` : 'error: no standing stack near you';
    }
    if (sub === 'info') {
      const port = s.nearestPort();
      if (!port) return 'no terminal loaded';
      return JSON.stringify({ id: port.P.id, name: port.P.name, L: port.P.L, D: port.P.D, cranes: port.P.craneU.length, ...port.stats, live: s.boxes?.list.length ?? 0, ship: s.ships.get(port.P.id) ?? null });
    }
    const list = s.list(true);
    if (!list.length) return 'error: no container terminal within 40 km (they stand on long sea quays: fly to a coast)';
    const f = s.focusAbs;
    const lines = list.slice(0, 8).map((e, i) => {
      const p = e.port;
      const what = p && p.built ? `${p.stats.boxes} boxes · cranes ${p.cranes.length - p.stats.cranesDown}/${p.cranes.length} up · ${p.stats.promoted} toppled` : `${e.P.craneU.length} cranes · ${Math.round(e.P.L)} m quay`;
      return `  ${i + 1}. ${e.P.name} (port-${e.P.id}) · ${km(e.dist)} ${compass(e.P.ax - f.x, e.P.az - f.z)} · ${what}`;
    });
    return [`🏗️ ${list.length} container terminal${list.length > 1 ? 's' : ''} known (nearest first), ${s.ports.size} loaded`, ...lines, '(port go [n] · port dominoes · port spill ducks sea · port crane)'].join('\n');
  },
  DOC,
  { feature: NAME, aliases: ['megaport', 'megaports', 'terminal'] },
);

// ─────────────────────────────── targets ───────────────────────────────
registerTargetProvider((words) => {
  if (!sys) return null;
  const q = words.join(' ').trim().replace(/^the /, '').replace(/^nearest /, '');
  if (!['port', 'megaport', 'container terminal', 'terminal', 'gantry crane', 'crane', 'cranes', 'containers', 'container'].includes(q)) return null;
  const port = sys.nearestPort();
  if (port && (q.includes('crane'))) {
    const c = port.cranes.find((x) => x.up) ?? port.cranes[0];
    if (c) {
      c.base(_p);
      const o = sys.ctx.origin.offset;
      return { x: _p.x + o.x, z: _p.z + o.z, name: `gantry crane ${c.index + 1} of ${port.P.name}` };
    }
  }
  const e = sys.list(false)[0];
  if (!e) return null;
  return { x: portX(e.P, 0, 140), z: portZ(e.P, 0, 140), name: e.P.name };
}, NAME);

// ─────────────────────────────── places ───────────────────────────────
registerPlace(
  Object.assign(
    (): PlaceDef[] => {
      if (!sys) return [];
      const list = sys.list(false).slice(0, 10);
      const out: PlaceDef[] = [];
      list.forEach((e, i) => {
        const a = arrival(e.P);
        const blurb = `Container terminal: ${e.P.craneU.length} gantry cranes on the quay, container canyons, a hazmat row, a ship at berth`;
        if (i === 0) out.push({ id: 'port-nearest', name: 'Nearest megaport', icon: '🏗️', category: 'site', feature: NAME, ax: a.x, az: a.z, ay: DECK_Y, blurb, arrive: { heading: a.heading } });
        out.push({ id: `port-${e.P.id}`, name: e.P.name, icon: '🏗️', category: 'site', feature: NAME, ax: a.x, az: a.z, ay: DECK_Y, blurb, arrive: { heading: a.heading } });
        if (i === 0) {
          const cu = e.P.craneU[0];
          out.push({ id: `port-${e.P.id}-cab`, name: `Crane cab · ${e.P.short}`, icon: '🏗️', category: 'site', feature: NAME, ax: portX(e.P, cu, -30), az: portZ(e.P, cu, -30), ay: DECK_Y + 40, blurb: 'Above the quay by the first gantry crane (port go cab = drive it)', arrive: { agl: 40, heading: a.heading } });
        }
      });
      return out;
    },
    { feature: NAME },
  ),
);

// ─────────────────────────────── god menu, spawnables, codex, state ───────────────────────────────
const run = (cmd: string) => gctx?.commands.exec(cmd);
registerGodItem({ id: 'ports.go', tab: 'world', section: 'Megaports', label: 'Go to the nearest megaport', icon: '🏗️', feature: NAME, kind: 'button', onPress: () => run('port go'), command: 'port go' });
registerGodItem({ id: 'ports.crane', tab: 'world', section: 'Megaports', label: 'Drive a gantry crane', icon: '🏗️', feature: NAME, kind: 'button', onPress: () => run('port crane'), command: 'port crane' });
registerGodItem({ id: 'ports.reset', tab: 'world', section: 'Megaports', label: 'Rebuild the terminal', icon: '♻️', feature: NAME, kind: 'button', onPress: () => run('port reset'), command: 'port reset' });
registerGodItem({ id: 'ports.dominoes', tab: 'world', section: 'Destruction', label: 'Crane dominoes', icon: '🏗️', feature: NAME, kind: 'button', hold: 0.5, onPress: () => run('port dominoes'), command: 'port dominoes' });
registerGodItem({ id: 'ports.hazmat', tab: 'world', section: 'Destruction', label: 'Hazmat row', icon: '☣️', feature: NAME, kind: 'button', hold: 0.5, onPress: () => run('port hazmat'), command: 'port hazmat' });
registerGodItem({ id: 'ports.tip', tab: 'world', section: 'Destruction', label: 'Topple a yard gantry', icon: '🏗️', feature: NAME, kind: 'button', hold: 0.5, onPress: () => run('port tip'), command: 'port tip' });
registerGodItem({ id: 'ports.convoy', tab: 'world', section: 'Megaports', label: 'Port-truck convoy', icon: '🚛', feature: NAME, kind: 'button', onPress: () => run('port convoy'), command: 'port convoy' });
registerGodItem({ id: 'ports.ducks', tab: 'chaos', section: 'Megaports', label: 'Duck flood', icon: '🦆', feature: NAME, kind: 'button', onPress: () => run('port spill ducks sea'), command: 'port spill ducks sea' });
registerGodItem({ id: 'ports.avalanche', tab: 'chaos', section: 'Megaports', label: 'Container avalanche', icon: '📦', feature: NAME, kind: 'button', onPress: () => run('port avalanche'), command: 'port avalanche' });

function stackHandle(list: ReturnType<PortSystem['spawnStack']> | null): SpawnHandle | null {
  if (!list || !list.length) return null;
  return {
    get alive() {
      return list.some((lb) => !!lb.body);
    },
    get position() {
      const lb = list.find((x) => x.body);
      if (!lb || !lb.body) return null;
      const t = lb.body.translation();
      return _f.set(t.x, t.y, t.z);
    },
    despawn: () => {
      for (const lb of list) sys?.boxes?.drop(lb);
    },
  };
}

registerSpawnable({
  id: 'ports.stack', name: 'Container stack', icon: '📦', group: 'Props', feature: NAME, footprint: 8, cost: { bodies: 5, draws: 0 },
  spawn: (at) => stackHandle(sys?.spawnStack(at.position, at.yaw, 5, -1) ?? null),
});
registerSpawnable({
  id: 'ports.ducks', name: 'Duck container', icon: '🦆', group: 'Props', feature: NAME, footprint: 8, cost: { bodies: 1, draws: 1 },
  spawn: (at) => stackHandle(sys?.spawnStack(at.position, at.yaw, 1, 1, 16) ?? null),
});

registerCodex({
  id: 'T5-N03', title: 'Megaports', category: 'Places', feature: NAME,
  pitch: 'Container terminals on every sea: canyons of boxes, 90 m cranes that fall like dominoes, and containers full of rubber ducks.',
  controls: {
    pc: 'Drive / fly / shoot into it (no new controls) · F at a crane foot (or port crane) to drive it: W/S rails, A/D trolley, Space / Ctrl hoist, E grab / release, Q swing release, C camera, F out',
    pad: 'INTERACT at a crane foot · left stick rails / trolley · UP / DOWN hoist · SPECIAL1 grab · SPECIAL2 swing release · CAM',
    phone: 'CRANE context button at a crane foot · move stick · ▲ ▼ hoist · GRAB · SWING',
  },
  actions: ['interact'],
  tryIt: 'port go nearest; port dominoes',
});

registerAgentState(NAME, () => {
  const s = sys;
  if (!s) return null;
  const p = s.nearestPort();
  return {
    near: p ? { id: p.P.id, name: p.P.name, dist: Math.round(p.dist), cranesUp: p.cranes.filter((c) => c.up).length, cranes: p.cranes.length, ship: s.ships.get(p.P.id) ?? null } : null,
    loaded: s.ports.size,
    containers: p ? p.stats.boxes : 0,
    physical: s.boxes?.list.length ?? 0,
    cranesDown: s.stats.cranesDown,
    spills: s.stats.spills,
    ducks: s.cargo?.stats.ducks ?? 0,
    floating: s.cargo?.stats.floating ?? 0,
    cookoffs: s.stats.cookoffs,
    tipped: s.stats.tipped,
    convoys: s.stats.convoys,
    staticShip: !!p?.ship,
  };
});

void BOX;
void LIVERIES;
