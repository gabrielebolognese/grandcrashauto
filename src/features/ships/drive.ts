import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import { playerPose } from '../../game/coreCommands';
import { KN, SHIP_SPECS, SHIPS_CFG } from './config';
import { TEL_ASTERN, TEL_FLANK, TEL_FULL, TEL_STOP, TELEGRAPH_NAMES } from './ShipController';
import { DMAX, overdriveK, solveAstern, stopDistance } from './ShipDynamics';
import { coastPoint } from './ShipAutopilot';
import type { ShipRec, ShipsSystem } from './Ships';
import { SHIP_TYPES, type ShipTypeId } from './types';

/**
 * SH02 · driving ships: the ship camera feature (postCamera), the helm commands for the video maker, agent state
 * `ship`, Codex SH02. `ship <type> …` (become / drive one) is answered here before SH01's `ship` verbs.
 */

const DEG = Math.PI / 180;
const HEAD: Record<string, number> = { n: 0, north: 0, ne: 45, e: 90, east: 90, se: 135, s: 180, south: 180, sw: 225, w: 270, west: 270, nw: 315 };
const headingToYaw = (deg: number) => Math.PI - deg * DEG;
const yawToHeading = (yaw: number) => (((180 - yaw / DEG) % 360) + 360) % 360;
const km = (m: number) => (m < 950 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`);

let getSys: () => ShipsSystem | null = () => null;

const TEL_WORDS: Record<string, number> = {
  flank: TEL_FLANK, full: TEL_FULL, ahead: TEL_FULL, half: 5, slow: 4, dead: 4, stop: TEL_STOP, finished: TEL_STOP,
  astern: TEL_ASTERN, back: TEL_ASTERN, reverse: TEL_ASTERN,
};

function driving(): ShipRec | null {
  const s = getSys();
  const r = s?.player.rec;
  return r && !r.dead ? r : null;
}

function need(): ShipRec | string {
  return driving() ?? 'error: you are not at a helm · ship <type> (e.g. ship speedboat, ship tanker heading 90)';
}

/** `telegraph full|half|slow|stop|astern|crash|flank` (+ "half astern", "slow astern"). */
function telegraphCmd(args: string[]): string {
  const r = need();
  if (typeof r === 'string') return r;
  const w = r.wheel;
  if (!w) return 'error: this hull has no engines';
  const a = args.join(' ');
  if (!a) return `telegraph ${TELEGRAPH_NAMES[w.tel]} · telegraph full|half|slow|stop|astern|half astern|slow astern|crash|flank`;
  if (a.includes('crash') || a.includes('emergency')) {
    w.crash();
    return `🔔 CRASH STOP: FULL ASTERN from ${Math.round(Math.abs(r.dyn?.vl ?? 0) / KN)} kn`;
  }
  let t = -1;
  if (a.includes('astern')) t = a.includes('half') ? 1 : a.includes('slow') ? 2 : TEL_ASTERN;
  else for (const k of args) if (TEL_WORDS[k] !== undefined) t = TEL_WORDS[k];
  if (t < 0) return 'error: telegraph full|half|slow|stop|astern|half astern|slow astern|crash|flank';
  w.speedHold = null;
  w.crashing = false;
  if (w.small) {
    // throttle boats: hold the matching throttle through a speed hold
    const v = [-0.6, -0.4, -0.2, 0, 1 / 3, 2 / 3, 1, 1.03][t] * (r.dyn?.vTop ?? 10);
    w.speedHold = v;
  }
  w.ring(t);
  return `🔔 ${TELEGRAPH_NAMES[t]}`;
}

function overdriveCmd(args: string[]): string {
  const r = need();
  if (typeof r === 'string') return r;
  const w = r.wheel;
  if (!w) return 'error: this hull has no engines';
  w.overdriveHold = args[0] !== 'off' && args[0] !== '0';
  return w.overdriveHold ? '🔥 OVERDRIVE: god thrust ×4, black smoke' : 'overdrive off';
}

function courseCmd(args: string[]): string {
  const r = need();
  if (typeof r === 'string') return r;
  const w = r.wheel;
  if (!w) return 'error: no helm';
  if (args[0] === 'off') {
    w.courseYaw = null;
    getSys()?.player.auto.cancel();
    return 'course hold off';
  }
  const h = HEAD[args[0] ?? ''] ?? Number(args[0]);
  if (!Number.isFinite(h)) return 'error: course <0..359|n|e|s|w> | course off';
  getSys()?.player.auto.cancel();
  w.rudderHold = null;
  w.courseYaw = headingToYaw(h);
  return `course ${Math.round(((h % 360) + 360) % 360)}°`;
}

function rudderCmd(args: string[], ctx: GameContext): string {
  const r = driving();
  if (!r || ctx.game.mode !== 'ship') {
    // the built-in (planes): rudder left|right [s] = hold yaw
    const dir = args[0];
    if (dir !== 'left' && dir !== 'right') return 'error: rudder left|right [seconds] (planes) · rudder <deg, + starboard> (ships)';
    const secs = Number(args[1]);
    const rep = ctx.commands.exec(`hold yaw ${dir === 'right' ? 1 : -1} ${Number.isFinite(secs) ? secs : 1}`);
    return rep.startsWith('error') ? rep : `rudder ${dir}`;
  }
  const w = r.wheel;
  if (!w) return 'error: no helm';
  let deg = Number(args[0]);
  if (args[0] === 'port' || args[0] === 'left') deg = -(Number(args[1]) || 35);
  if (args[0] === 'starboard' || args[0] === 'stbd' || args[0] === 'right') deg = Number(args[1]) || 35;
  if (args[0] === 'mid' || args[0] === 'midships' || args[0] === 'off' || args[0] === 'center') deg = 0;
  if (!Number.isFinite(deg)) return 'error: rudder <deg -35..35, + starboard> | rudder port|starboard [deg] | rudder midships';
  const max = DMAX / DEG;
  deg = Math.max(-max, Math.min(max, deg));
  getSys()?.player.auto.cancel();
  w.courseYaw = null;
  w.rudderHold = deg;
  return `rudder ${Math.abs(deg).toFixed(0)}° ${deg > 0 ? 'starboard' : deg < 0 ? 'port' : 'midships'}`;
}

function anchorCmd(args: string[]): string {
  const s = getSys();
  const r = need();
  if (typeof r === 'string' || !s) return typeof r === 'string' ? r : 'error';
  const dyn = r.dyn;
  if (!dyn) return 'error: no helm';
  const want = args[0] === 'up' || args[0] === 'raise' || args[0] === 'weigh' ? 'up' : args[0] === 'drop' || args[0] === 'down' || args[0] === 'let' ? 'drop' : 'toggle';
  if ((want === 'up' && dyn.anchor === 'up') || (want === 'drop' && dyn.anchor !== 'up')) return `anchor already ${dyn.anchor}`;
  return s.player.toggleAnchor();
}

function hornCmd(args: string[]): string {
  const s = getSys();
  const r = need();
  if (typeof r === 'string' || !s) return typeof r === 'string' ? r : 'error';
  const n = Math.max(1, Math.min(6, Math.round(Number(args[0]) || 1)));
  const long = args.includes('long');
  s.player.horn(long, n);
  return `📯 ${n} ${long ? 'long' : 'short'} blast${n > 1 ? 's' : ''}`;
}

/** `beach [nearest]`: your ship at OVERDRIVE onto the nearest coast (else the nearest ship's SH01 beach run). */
function beachCmd(args: string[], ctx: GameContext): string {
  const s = getSys();
  if (!s) return 'error: ships not running';
  const r = driving();
  if (!r) return ctx.commands.exec(`ship beach ${args.join(' ')}`.trim());
  const c = coastPoint(r.ax, r.az, Math.max(120, SHIP_SPECS[r.type].L * 0.7));
  if (!c) return 'error: no coast within 8 km';
  s.player.auto.set('beach', c.ax, c.az);
  return `🏖️ ${SHIP_SPECS[r.type].name}: OVERDRIVE for the coast ${km(len(c.ax - r.ax, c.az - r.az))} away (any rudder input takes the helm back)`;
}

/** `ship ram <id|nearest|x z|me>` while driving: your ship at OVERDRIVE into it. */
function ramOwn(s: ShipsSystem, r: ShipRec, words: string[], ctx: GameContext): string {
  let target: ShipRec | null = null;
  let ax = NaN;
  let az = NaN;
  const nums = words.map(Number).filter((x) => Number.isFinite(x));
  const at = words.indexOf('at');
  if (nums.length >= 2 && (at >= 0 || words.length === 2)) {
    ax = nums[0];
    az = nums[1];
  } else if (words[0] && words[0] !== 'nearest') {
    target = s.rec(words[0].replace(/^#/, ''));
    if (!target) {
      // a type: the nearest of it
      let bd = Infinity;
      for (const x of s.recs) {
        if (x === r || x.dead || !x.type.startsWith(words[0])) continue;
        const d = len(x.ax - r.ax, x.az - r.az);
        if (d < bd) {
          bd = d;
          target = x;
        }
      }
    }
  } else {
    let bd = Infinity;
    for (const x of s.recs) {
      if (x === r || x.dead || (!x.spawned && SHIPS_CFG.traffic === 0)) continue;
      const d = len(x.ax - r.ax, x.az - r.az);
      if (d < bd) {
        bd = d;
        target = x;
      }
    }
  }
  if (!target && !Number.isFinite(ax)) return 'error: nothing to ram · ship ram <id|nearest|type|x z>';
  if (target) {
    // make her real (and keep her real) so the hulls meet as bodies
    s.materialise(target.id);
    s.player.auto.set('ram', target.ax, target.az, target);
    return `🚢💥 ramming #${target.id} ${SHIP_SPECS[target.type].name} ${km(len(target.ax - r.ax, target.az - r.az))} away at OVERDRIVE`;
  }
  s.player.auto.set('ram', ax, az);
  void ctx;
  return `🚢 ramming ${Math.round(ax)} ${Math.round(az)} at OVERDRIVE`;
}

const len = (x: number, z: number) => Math.sqrt(x * x + z * z);

/** `ship test stop [run]`: the crash-stop table (model vs SH02 table) + the last measured stop in game. */
function testStop(args: string[]): string {
  const s = getSys();
  const lines: string[] = ['crash stop from full ahead (table · model · astern braking):'];
  const odK = overdriveK();
  for (const t of SHIP_TYPES) {
    const d = SHIPS_CFG.types[t]?.drive;
    if (!d) continue;
    const vTop = SHIP_SPECS[t].topSpeed / 3.6;
    const a0 = (Math.atanh(0.9) * vTop) / Math.max(0.5, d.a);
    const aRev = a0 * (d.small ? SHIPS_CFG.asternShareSmall : SHIPS_CFG.asternShare);
    const aA = solveAstern(vTop, a0, d.spool, d.stop, aRev, odK);
    const sim = stopDistance(vTop, a0, d.spool, aA, aRev, odK);
    lines.push(`  ${t}: ${d.stop} m · ${Math.round(sim)} m (${sim >= d.stop ? '+' : ''}${Math.round(((sim - d.stop) / d.stop) * 100)} %) · ${aA.toFixed(aA < 1 ? 3 : 1)} m/s² · 0→90 % in ${d.a} s`);
  }
  const ls = s?.player.lastStop;
  lines.push(ls ? `last stop in game: ${ls.type} ${Math.round(ls.dist)} m in ${Math.round(ls.secs)} s from ${Math.round(ls.v / KN)} kn (table ${SHIPS_CFG.types[ls.type]?.drive.stop} m)` : 'no stop measured in game yet: ship test stop run (at a helm: full speed, then crash stop)');
  if (args.includes('run')) {
    const r = driving();
    if (!r || !s) lines.push('error: not at a helm');
    else lines.push(s.player.testStopRun());
  }
  return lines.join('\n');
}

/**
 * `ship …` verbs owned by SH02 (null = not ours: SH01's handler continues). `ship <type> [at x z|here|ahead m|sea]
 * [heading h] [speed kn]` = take the helm of a new one.
 */
export function shipDriveCmd(s: ShipsSystem, args: string[], ctx: GameContext, typeOf: (w: string | undefined) => ShipTypeId | null): string | null {
  const sub = args[0] ?? '';
  const type = typeOf(sub);
  if (type && sub !== 'spawn') {
    const w = args.slice(1);
    const spec = SHIP_SPECS[type];
    if (ctx.game.state !== 'driving' && ctx.game.state !== 'paused') ctx.game.play?.();
    const me = playerPose(ctx);
    const off = ctx.origin.offset;
    const p = me.position.clone();
    let yaw = me.yaw;
    let reach = SHIPS_CFG.searchReach;
    const at = w.indexOf('at');
    if (at >= 0 && Number.isFinite(Number(w[at + 1])) && Number.isFinite(Number(w[at + 2]))) p.set(Number(w[at + 1]) - off.x, 0, Number(w[at + 2]) - off.z);
    else if (w.includes('sea') || w.includes('water')) reach = 9000;
    else {
      const ai = w.indexOf('ahead');
      if (ai >= 0) {
        const d = Number.isFinite(Number(w[ai + 1])) ? Number(w[ai + 1]) : spec.L + 60;
        p.x += me.forward.x * d;
        p.z += me.forward.z * d;
      }
    }
    const hi = w.indexOf('heading');
    if (hi >= 0 && w[hi + 1] !== undefined) {
      const hv = HEAD[w[hi + 1]] ?? Number(w[hi + 1]);
      if (Number.isFinite(hv)) yaw = headingToYaw(hv);
    }
    const si = w.indexOf('speed');
    const kn = si >= 0 && Number.isFinite(Number(w[si + 1])) ? Number(w[si + 1]) : 0;
    const rep = s.player.driveNew(type, p, yaw, kn, reach);
    if (rep.startsWith('error')) return rep;
    const r = s.player.rec;
    return `⚓ at the helm of ${spec.name} (${spec.kind}, ${spec.L} m)${r ? ` · ${Math.round(yawToHeading(r.yaw))}° · ${Math.round(r.v / KN)} kn` : ''} · ${s.player.rec?.wheel?.small ? 'gas 1 / W' : 'telegraph full'}`;
  }
  const r = driving();
  switch (sub) {
    case 'speed': {
      if (!r?.wheel) return 'error: not at a helm';
      if (args[1] === 'off') {
        r.wheel.speedHold = null;
        return 'speed hold off';
      }
      const kn = Number(args[1]);
      if (!Number.isFinite(kn)) return 'error: ship speed <knots> | ship speed off';
      r.wheel.crashing = false;
      r.wheel.speedHold = Math.max(-0.6, Math.min(1.25, (kn * KN) / Math.max(0.1, r.dyn?.vTop ?? 1))) * (r.dyn?.vTop ?? 1);
      return `speed hold ${kn} kn`;
    }
    case 'drive':
    case 'helm':
    case 'board':
      return s.player.driveNearest(args[1]);
    case 'exit':
    case 'leave':
      return r && s.player.exitToShore() ? 'leaving the helm: your car on the nearest shore road' : 'error: not at a helm';
    case 'cam':
    case 'view':
      return s.player.camView(args[1] ?? 'next') ?? 'error: not at a helm';
    case 'test':
      if (args[1] === 'stop') return testStop(args.slice(2));
      return 'ship test stop [run]';
    case 'telegraph':
      return telegraphCmd(args.slice(1));
    case 'rudder':
      return rudderCmd(args.slice(1), ctx);
    case 'course':
      return courseCmd(args.slice(1));
    case 'anchor':
      return anchorCmd(args.slice(1));
    case 'overdrive':
      return overdriveCmd(args.slice(1));
    case 'state':
    case 'status':
      return r ? stateLine(r) : 'not at a helm';
    case 'ram':
      return r ? ramOwn(s, r, args.slice(1), ctx) : null;
    case 'beach':
      if (r) return beachCmd(args.slice(1), ctx);
      return null;
    default:
      return null;
  }
}

function stateLine(r: ShipRec): string {
  const st = shipState(r);
  return `${st.name}: ${st.kn} kn · ${st.telegraph}${st.overdrive ? ' + OVERDRIVE' : ''} · rudder ${st.rudder}° · hdg ${st.heading}° · trim ${st.trim}° · list ${st.list}° · draft ${st.draft} m${st.beached ? ' · BEACHED' : ''} · anchor ${st.anchor}${st.autopilot ? ` · autopilot ${st.autopilot}` : ''}`;
}

function shipState(r: ShipRec) {
  const spec = SHIP_SPECS[r.type];
  const f = r.rail?.float;
  const dyn = r.dyn;
  const rail = r.rail;
  let draft = spec.T;
  if (rail && f) {
    // keel depth under the still level at midships
    const keel = rail.curP.y + (f.keelMin ?? -spec.T);
    draft = r.level - keel;
  }
  return {
    type: r.type,
    name: spec.name,
    id: r.id,
    kn: Math.round((Math.abs(dyn?.vl ?? r.v) / KN) * 10) / 10,
    kmh: Math.round(Math.abs(dyn?.vl ?? r.v) * 3.6),
    telegraph: r.wheel ? (r.wheel.small ? `throttle ${Math.round((dyn?.nCmd ?? 0) * 100)} %` : TELEGRAPH_NAMES[r.wheel.tel]) : 'none',
    shaft: Math.round((dyn?.n ?? 0) * 100) / 100,
    overdrive: !!dyn?.overdrive,
    rudder: Math.round(((dyn?.delta ?? 0) / DEG) * 10) / 10,
    heading: Math.round(yawToHeading(r.yaw)),
    trim: Math.round(((f?.pitch ?? 0) / DEG) * 10) / 10,
    list: Math.round(((f?.roll ?? 0) / DEG) * 10) / 10,
    draft: Math.round(draft * 100) / 100,
    designDraft: spec.T,
    beached: !!f && f.grounded > 0.1,
    airborne: !!f && f.submerged < 0.05,
    flooded: Math.round((f?.floodFrac ?? 0) * 100),
    // SH03: list side, girder load, pieces, sinking, the nearest whirlpool
    ...sinkBlock(r),
    anchor: dyn?.anchor ?? 'up',
    autopilot: getSys()?.player.auto.target?.kind ?? '',
    cam: getSys()?.player.cam.mode ?? 'chase',
  };
}

function sinkBlock(r: ShipRec): { listSide: string; gm: number; girder: number; pieces: number; sinking: boolean; burning: number; whirlpool: string } {
  const i = getSys()?.sink.info(r);
  return i
    ? { listSide: i.listSide, gm: i.gm, girder: i.beam, pieces: i.pieces, sinking: i.sinking, burning: i.burning, whirlpool: i.whirlpool }
    : { listSide: 'upright', gm: 0, girder: 0, pieces: 1, sinking: false, burning: 0, whirlpool: 'none' };
}

export function registerShipDrive(get: () => ShipsSystem | null): void {
  getSys = get;
  const helm = () => {
    const r = driving();
    return r ? stateLine(r) : '';
  };
  registerFeature({
    // the ship camera only (a second slot of the `ships` feature): no `ids`, SH02 is claimed by `ships` (index.ts) and
    // two features claiming one id is a boot error ("[registry] feature ID SH02 claimed by both …")
    name: 'shipdrive',
    slot: 'postCamera',
    // before the director (it composes F03 overrides on top of whatever drove the camera this frame)
    order: -2,
    create: (ctx) => ({
      name: 'shipdrive',
      init() {
        const s = getSys();
        if (s) s.helmText = helm;
      },
      update() {
        getSys()?.player.camera(ctx.engine.realDt);
      },
    }),
  });
  registerAgentCommand('telegraph', (a) => telegraphCmd(a), 'telegraph full|half|slow|stop|astern|half astern|slow astern|crash|flank · ring the engine-order telegraph of the ship you drive (crash = crash stop: FULL ASTERN, STOP once she stops)', { feature: 'ships' });
  registerAgentCommand('overdrive', (a) => overdriveCmd(a), 'overdrive on|off · god thrust ×4 (×1.25 top speed), black funnel smoke (= hold Shift)', { feature: 'ships' });
  registerAgentCommand('course', (a) => courseCmd(a), 'course <deg|n|e|s|w> · course off · heading hold for the ship you drive (the autopilot works the rudder)', { feature: 'ships' });
  registerAgentCommand('anchor', (a) => anchorCmd(a), 'anchor drop|up · drop at speed: the chain runs 2 s, then she swings round it (parts above 12 m/s)', { feature: 'ships' });
  registerAgentCommand('horn', (a) => hornCmd(a), 'horn [n] [long] · the ship you drive blows n blasts', { feature: 'ships' });
  registerAgentCommand('beach', (a, _raw, ctx) => beachCmd(a, ctx), 'beach [nearest] · at a helm: OVERDRIVE onto the nearest coast (sand spray, trees flattened, she heels in the sand) · else the nearest ship does', { feature: 'ships' });
  registerAgentCommand('rudder', (a, _raw, ctx) => rudderCmd(a, ctx), 'rudder <deg -35..35, + starboard> | rudder port|starboard [deg] | rudder midships (ships) · rudder left|right [seconds] (planes: hold yaw)', { feature: 'ships', override: true });
  registerAgentState('ship', () => {
    const r = driving();
    return r ? shipState(r) : null;
  });
  registerGodItem({
    id: 'ships.driveNearest', tab: 'world', section: 'Ships', label: 'Take the helm of the nearest ship', icon: '⚓', feature: 'ships', kind: 'button',
    onPress: () => {
      const s = getSys();
      if (!s) return;
      const rep = s.player.driveNearest();
      if (rep) s.player.toast(rep);
    },
    command: 'ship drive nearest',
  });
  registerCodex({
    id: 'SH02',
    title: 'Drive any ship',
    pitch: 'From jet ski to supertanker: board with F and steer it like the planes. The speedboat climbs onto the plane and skips over the swells; the tanker gathers way for minutes and takes a kilometre to stop. Ram ferries, beach a liner at OVERDRIVE, drop the anchor at full speed and swing round it.',
    category: 'Vehicles',
    feature: 'ships',
    controls: {
      pc: 'F board (12 m from a boat, 30 m from a big ship) or Tab → Become → Ships · small boats: W gas, S brake / reverse, A/D steer, Shift turbo · big ships: W/S telegraph (hold = repeat), A/D rudder, Space crash stop, hold Shift OVERDRIVE · H horn (hold = long) · 1 anchor · C camera (chase → bridge → bow → orbit → top-down) · X engine room explodes · R refloat · F exit',
      pad: 'X board / exit · left stick X rudder · RT / LT throttle or telegraph · A BOOST (turbo / OVERDRIVE) · D-pad ← anchor · D-pad → horn · R3 camera',
      phone: 'drive stick (up/down = gas or telegraph, sideways = rudder) · telegraph gauge beside it · HORN · ANCHOR · BOOST (hold) · EXIT',
    },
    actions: ['ship.horn', 'ship.anchor'],
    tryIt: 'day; weather clear; ship speedboat at sea heading e; wait 1; ship spawn liner ahead 600 anchored; telegraph full',
  });
}
