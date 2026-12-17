import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerAgentCommand, registerAgentState } from '../../game/registry';
import { HELI_CFG, HELI_SPECS } from './config';
import type { HeliSystem } from './HeliSystem';
import { HELI_TYPES, PART, PART_NAMES, type HeliPart, type HeliTypeId } from './types';

/**
 * P05 · video-maker commands: `heli <type> [agl N] [at x z | over <place>] [heading H]`, `collective v [s]`,
 * `cyclic forward|back|left|right v [s]`, `yaw left|right [s]` (planes: the old rudder hold), `hover`, `dash`,
 * `tailrotor off`, `rotor strike`, `ramp open|close`, `heli …` verbs (list, clear, spawn, assist, damage, log, cam).
 */

const DEG = Math.PI / 180;
const HEAD: Record<string, number> = { n: 0, north: 0, ne: 45, e: 90, east: 90, se: 135, s: 180, south: 180, sw: 225, w: 270, west: 270, nw: 315 };
const ALIAS: Record<string, HeliTypeId> = {
  mantis: 'mantis', attack: 'mantis', ah6: 'mantis', gunship: 'mantis', apache: 'mantis',
  atlas: 'atlas', ch9: 'atlas', transport: 'atlas', chinook: 'atlas', heavy: 'atlas', twin: 'atlas',
  skyline: 'skyline', news: 'skyline', newschopper: 'skyline', small: 'skyline', skyline4: 'skyline',
};
export const heliType = (w: string | undefined): HeliTypeId | null => (w ? ALIAS[w.toLowerCase().replace(/[^a-z0-9]/g, '')] ?? null : null);
const num = (w: string | undefined, d: number) => {
  const n = parseFloat(w ?? '');
  return Number.isFinite(n) ? n : d;
};

export function registerHeliAgent(getSys: () => HeliSystem | null): void {
  const need = (): HeliSystem | string => {
    const s = getSys();
    if (!s) return 'error: the heli feature is off';
    if (!s.playerHeli) return 'error: fly a helicopter first (heli mantis | atlas | skyline)';
    return s;
  };

  registerAgentCommand('heli', (args, _raw, ctx) => heliCmd(getSys(), args, ctx),
    'heli mantis|atlas|skyline [agl N] [at x z | over <place>] [heading H|n|e…] · become a helicopter in the air (default agl 60) · heli (status) · heli list · heli spawn <type> [air] (parked / hovering pilotless) · heli clear · heli assist on|off · heli damage <part> <hp> (mainRotor tailRotor tailBoom cabin engine stubL stubR) · heli engine off · heli cam chase|cockpit|orbit|gunner · heli log',
    { feature: 'heli', aliases: ['helicopter', 'chopper'] });

  registerAgentCommand('collective', (a) => {
    const s = need();
    if (typeof s === 'string') return s;
    const v = Math.max(0, Math.min(1, num(a[0], NaN)));
    if (!Number.isFinite(v)) return 'error: collective <0..1> [seconds] (0.5 ≈ hover)';
    const t = num(a[1], 2);
    s.agent.coll = v;
    s.agent.collT = t;
    return `collective ${v.toFixed(2)} for ${t} s (then the hover hold takes the new height)`;
  }, 'collective <0..1> [seconds] · raw collective lever for the heli you fly (0.5 ≈ hover, 1 = full climb)', { feature: 'heli' });

  registerAgentCommand('cyclic', (a) => {
    const s = need();
    if (typeof s === 'string') return s;
    const dir = a[0];
    const v = Math.max(0, Math.min(1, num(a[1], 1)));
    const t = num(a[2], 2);
    let cx = 0;
    let cy = 0;
    if (dir === 'forward' || dir === 'fwd' || dir === 'ahead') cy = v;
    else if (dir === 'back' || dir === 'backward' || dir === 'aft') cy = -v;
    else if (dir === 'left') cx = -v;
    else if (dir === 'right') cx = v;
    else if (dir !== 'center' && dir !== 'centre' && dir !== 'off') return 'error: cyclic forward|back|left|right <0..1> [seconds]';
    s.agent.cx = cx;
    s.agent.cy = cy;
    s.agent.cycT = cx || cy ? t : 0;
    return cx || cy ? `cyclic ${dir} ${v} for ${t} s` : 'cyclic centred';
  }, 'cyclic forward|back|left|right <0..1> [seconds] · tilt the rotor disc (forward 1 = full speed run, left / right = strafe)', { feature: 'heli' });

  registerAgentCommand('yaw', (a, _raw, ctx) => {
    const s = getSys();
    const dir = a[0];
    if (!s?.playerHeli || ctx.game.mode !== 'heli') {
      // the built-in (planes): yaw left|right [s] = hold the rudder
      if (dir !== 'left' && dir !== 'right') return 'error: yaw left|right [seconds]';
      const rep = ctx.commands.exec(`hold yaw ${dir === 'right' ? 1 : -1} ${num(a[1], 1)}`);
      return rep.startsWith('error') ? rep : `rudder ${dir}`;
    }
    if (dir !== 'left' && dir !== 'right') return 'error: yaw left|right [seconds]';
    const t = num(a[1], 1);
    s.agent.yaw = dir === 'right' ? 1 : -1;
    s.agent.yawT = t;
    return `pedal ${dir} for ${t} s`;
  }, 'yaw left|right [seconds] · helicopter pedals (planes: hold the rudder)', { feature: 'heli', override: true });

  registerAgentCommand('hover', () => {
    const s = need();
    if (typeof s === 'string') return s;
    const h = s.playerHeli!;
    s.clearAgent();
    h.holdAlt = h.pos.y;
    h.holdT = 10;
    return `hover hold at ${Math.round(h.agl)} m AGL`;
  }, 'hover · let go of everything: the assist holds this height and cancels the drift', { feature: 'heli' });

  registerAgentCommand('dash', () => {
    const s = need();
    if (typeof s === 'string') return s;
    const h = s.playerHeli!;
    if (h.dashCool > 0) return `dash cooling down (${h.dashCool.toFixed(1)} s)`;
    h.input.dash = true;
    return `DASH: 3 s nose-down sprint toward ${h.spec.dashKmh} km/h`;
  }, 'dash · 3 s nose-down sprint (= Shift), 4 s cooldown', { feature: 'heli' });

  registerAgentCommand('tailrotor', (a) => {
    const s = need();
    if (typeof s === 'string') return s;
    const h = s.playerHeli!;
    if (h.type === 'atlas') {
      h.damage(PART.tailRotor, 1e6, 'agent');
      return '🌀 aft rotor sync lost: SPIN-OUT';
    }
    if (a[0] === 'boom') h.damage(PART.tailBoom, 1e6, 'agent');
    else h.damage(PART.tailRotor, 1e6, 'agent');
    return '🌀 tail rotor gone: SPIN-OUT (yaw toward 4 rad/s in 1.5 s, smoke, controls at 30 %)';
  }, 'tailrotor off [boom] · shoot the tail rotor (boom = the whole boom flies off): the spin-out', { feature: 'heli' });

  registerAgentCommand('rotor', (a) => {
    const s = need();
    if (typeof s === 'string') return s;
    const h = s.playerHeli!;
    if (a[0] && a[0] !== 'strike' && a[0] !== 'shed') return 'error: rotor strike';
    if (h.lostBlades) return 'the blades are already gone';
    h.shed(null);
    return `🌀 ROTOR STRIKE: ${h.model.rotors.reduce((n, r) => n + r.blades, 0)} blades fly (they slice for ${HELI_CFG.bladeSliceS} s)`;
  }, 'rotor strike · shear the main rotor: the blades fly off spinning and slice what they hit', { feature: 'heli' });

  // T5 hook (R05): `ramp` belongs to the stunt ramps; `ramp open|close|up|down` is routed here by stunts/index.ts
  registerAgentCommand('heliramp', (a, raw, ctx) => {
    // P07: flying the Packhorse, the ramp is its rear cargo ramp
    const ac = ctx.features.aircraft;
    if (ac?.cargoFlying) return ac.cargoCommand(['ramp', ...a], raw);
    const s = need();
    if (typeof s === 'string') return s;
    const h = s.playerHeli!;
    if (h.type !== 'atlas') return 'error: only the Atlas has a ramp (heli atlas)';
    h.rampTarget = a[0] === 'close' || a[0] === 'up' ? 0 : 1;
    return h.rampTarget ? 'ramp down · ALT drops cargo' : 'ramp up';
  }, 'ramp open|close · the Atlas rear ramp (ALT drops crates / cars while it is down) · flying the Packhorse (P07): its rear cargo ramp', { feature: 'heli' });

  registerAgentCommand('newscam', (a, _raw, ctx) => {
    const s = getSys();
    if (!s) return 'error: the heli feature is off';
    const w = a[0] ?? 'on';
    if (w === 'off' || w === 'stop') {
      s.newsCam.stop();
      return 'NEWS CAM off';
    }
    // not in the Skyline: become it here (in the air)
    if (!s.playerHeli || s.playerHeli.type !== 'skyline' || ctx.game.mode !== 'heli') {
      const rep = ctx.commands.exec('heli skyline agl 120');
      if (rep.startsWith('error')) return rep;
    }
    const rest = w === 'on' ? a.slice(1) : a.slice();
    if (rest[0] === 'over' || rest[0] === 'at' || rest[0] === 'on') rest.shift();
    let at: THREE.Vector3 | undefined;
    let name: string | undefined;
    if (rest[0] === 'last' || rest[0] === 'latest') {
      if (!s.newsCam.on && !s.newsCam.start()) return 'error: fly the Skyline first';
      if (!s.newsCam.lockLatest()) return 'NEWS CAM on (no breaking news yet: locked ahead)';
      return `📺 NEWS CAM on the latest: ${s.newsCam.headlines(1)[0] ?? ''}`;
    }
    if (rest.length) {
      const tg = ctx.commands.findTarget(rest);
      if (!tg) return `error: no place called "${rest.join(' ')}"`;
      const o = ctx.origin.offset;
      at = new THREE.Vector3(tg.x - o.x, 0, tg.z - o.z);
      at.y = s.groundAt(at.x, 1e4, at.z) + 5;
      name = tg.name;
    }
    if (s.newsCam.on) s.newsCam.stop();
    if (!s.newsCam.start(at, name)) return 'error: fly the Skyline first (heli skyline)';
    return `📺 NEWS CAM · LIVE${name ? ` over ${name}` : ''} · locked ${s.newsCam.locked} · headlines: ${s.newsCam.headlines(3).join(' / ') || 'none yet'}`;
  }, 'newscam on|off [last | <place>] · the Skyline\'s news camera: locks on what you point at (or the place / the latest disaster), slow zoom, LIVE · BREAKING lower third + a ticker of the latest destruction (becomes the Skyline here if needed)', { feature: 'heli', aliases: ['news'] });

  registerAgentCommand('cargo', (a, raw, ctx) => {
    // P07: flying the Packhorse (or asking for a cargo kind), the freighter's bay takes it
    const ac = ctx.features.aircraft;
    if (ac && (ac.cargoFlying || ['cars', 'crates', 'cows', 'barrels', 'car', 'crate', 'cow', 'barrel', 'drop', 'ramp', 'info'].includes(a[0] ?? ''))) return ac.cargoCommand(a, raw);
    const s = need();
    if (typeof s === 'string') return s;
    const h = s.playerHeli!;
    if (h.type !== 'atlas') return 'error: cargo drops are the Atlas\'s (heli atlas; ramp open)';
    h.rampTarget = 1;
    const n = Math.max(1, Math.min(12, Math.round(num(a[0], 1))));
    s.dropsQueued += n;
    return `ramp down · dropping ${n} (cars, crates, TNT crates) out the back`;
  }, 'cargo [n] · Atlas: open the ramp and drop n cargo items (a car, crates, TNT crates) out the back · Packhorse (P07): cargo cars|crates|cows|barrels · cargo drop [n|all] · cargo ramp open|close · cargo info', { feature: 'heli', aliases: ['airdrop'] });

  registerAgentCommand('searchlight', (a) => {
    const s = getSys();
    if (!s) return 'error: the heli feature is off';
    s.light.forced = a[0] !== 'off';
    return s.light.forced ? 'searchlight forced on (the Skyline\'s beam, strongest at night)' : 'searchlight: night only';
  }, 'searchlight on|off · force the Skyline searchlight on (it lights by itself at night)', { feature: 'heli' });

  registerAgentState('heli', (ctx) => {
    const s = getSys();
    if (!s) return null;
    const h = s.playerHeli;
    const L = s.log;
    return {
      flying: h ? { id: h.id, type: h.type, kmh: Math.round(h.speed * 3.6), agl: Math.round(h.agl * 10) / 10, rpm: Math.round(h.rpm * 100) / 100, collective: Math.round(h.c * 100) / 100, heading: Math.round((((180 - h.heading / DEG) % 360) + 360) % 360), spin: h.spinT >= 0, engine: h.engineOn, blades: !h.lostBlades, crashed: h.crashed, hp: hpOf(h.hp) } : null,
      others: s.helis.length - (h ? 1 : 0),
      news: { on: s.newsCam.on, headlines: s.newsCam.headlines(4) },
      blades: { live: s.blades.live, flown: s.blades.flown, slices: s.blades.slices, people: s.blades.people },
      log: { hoverBand: Number.isFinite(L.altMin) ? Math.round((L.altMax - L.altMin) * 100) / 100 : null, hoverS: Math.round(L.altT * 10) / 10, maxKmh: Math.round(L.maxKmh), maxYawRate: Math.round(L.maxYawRate * 100) / 100, spinFastAfterS: L.spinFastAt >= 0 ? Math.round(L.spinFastAt * 100) / 100 : null, strikes: L.strikes, crashes: L.crashes },
      mode: ctx.game.mode,
    };
  });
}

function hpOf(hp: Float32Array): Record<string, number> {
  const o: Record<string, number> = {};
  for (const p of ['mainRotor', 'tailRotor', 'tailBoom', 'cabin', 'engine'] as const) o[p] = Math.round(hp[PART[p]]);
  return o;
}

function heliCmd(s: HeliSystem | null, args: string[], ctx: GameContext): string {
  if (!s) return 'error: the heli feature is off';
  const w0 = args[0];
  const t = heliType(w0);
  if (t) return becomeCmd(s, t, args.slice(1), ctx);
  const h = s.playerHeli;
  switch (w0) {
    case undefined:
    case 'status':
    case 'info': {
      if (!h) return `not flying a helicopter · heli mantis|atlas|skyline · ${s.helis.length} in the world`;
      return `${h.spec.name}: ${Math.round(h.speed * 3.6)} km/h, ${Math.round(h.agl)} m AGL, rotor ${Math.round(h.rpm * 100)} %, collective ${Math.round(h.c * 100)} %${h.spinT >= 0 ? ', SPIN-OUT' : ''}${!h.engineOn ? ', ENGINE OUT' : ''}${h.lostBlades ? ', NO BLADES' : ''}${h.crashed ? ', CRASHED' : ''}`;
    }
    case 'list':
      return s.helis.length ? s.list().map((i) => `#${i.id} ${i.type} ${i.state}${i.player ? ' (you)' : ''} ${i.speedKmh} km/h ${Math.round(i.agl)} m`).join(' · ') : 'no helicopters';
    case 'clear':
      return `removed ${s.clearOthers()} helicopters (yours stays)`;
    case 'assist': {
      s.assist = args[1] !== 'off';
      if (h) h.assist = s.assist;
      return `assist ${s.assist ? 'ON (hover hold, drift cancel, landing flare)' : 'OFF (raw collective: Space / Ctrl move the lever)'}`;
    }
    case 'spawn': {
      const ty = heliType(args[1]) ?? 'mantis';
      const air = args.includes('air') || args.includes('hover');
      const cam = ctx.engine.camera;
      const p = new THREE.Vector3(0, 0, -40).applyQuaternion(cam.quaternion).add(cam.position);
      if (air) p.y = Math.max(p.y, s.groundAt(p.x, p.y, p.z) + 40);
      const yaw = Math.atan2(cam.position.x - p.x, cam.position.z - p.z);
      const o = s.spawnOther(ty, p, yaw, air);
      return `#${o.id} ${HELI_SPECS[ty].name} ${air ? 'hovering' : 'parked'} 40 m ahead`;
    }
    case 'damage':
    case 'hit': {
      if (!h) return 'error: fly a helicopter first';
      const part = (PART_NAMES as readonly string[]).find((p) => p.toLowerCase() === (args[1] ?? '').toLowerCase()) as HeliPart | undefined;
      if (!part) return `error: heli damage <${PART_NAMES.slice(0, 7).join('|')}> <hp>`;
      const n = num(args[2], 50);
      h.damage(PART[part], n, 'agent');
      return `${part} −${n} → ${Math.round(h.hp[PART[part]])} HP left`;
    }
    case 'engine': {
      if (!h) return 'error: fly a helicopter first';
      if (args[1] === 'on') {
        h.engineOn = true;
        h.hp[PART.engine] = h.hpMax[PART.engine];
        return 'engine restarted';
      }
      h.killEngine();
      return '⚠️ ENGINE OUT: autorotation (the rotor windmills on the descent; a flare near the ground cushions the landing)';
    }
    case 'repair': {
      if (!h) return 'error: fly a helicopter first';
      if (h.crashed) return 'error: the wreck is beyond repair (X = a fresh one)';
      h.repairAll();
      return 'repaired';
    }
    case 'cam':
    case 'camera': {
      const m = args[1];
      if (m !== 'chase' && m !== 'cockpit' && m !== 'orbit' && m !== 'gunner') return 'error: heli cam chase|cockpit|orbit|gunner';
      s.setCam(m);
      return `camera ${m}`;
    }
    case 'log': {
      const L = s.log;
      return `hover band ${Number.isFinite(L.altMin) ? (L.altMax - L.altMin).toFixed(2) : '–'} m over ${L.altT.toFixed(1)} s · top ${Math.round(L.maxKmh)} km/h · spin ${L.maxYawRate.toFixed(2)} rad/s (> 3 after ${L.spinFastAt >= 0 ? L.spinFastAt.toFixed(2) : '–'} s) · blades flown ${s.blades.flown}, slices ${s.blades.slices}, people ${s.blades.people} · strikes ${L.strikes}, crashes ${L.crashes}`;
    }
    case 'resetlog': {
      Object.assign(s.log, { altMin: Infinity, altMax: -Infinity, altT: 0, maxKmh: 0, maxYawRate: 0, spinStart: -1, spinFastAt: -1 });
      return 'log reset';
    }
    default:
      return 'error: heli mantis|atlas|skyline [agl N] [at x z | over <place>] [heading H] · heli list|clear|spawn|assist|damage|engine|repair|cam|log';
  }
}

function becomeCmd(s: HeliSystem, t: HeliTypeId, a: string[], ctx: GameContext): string {
  const i = (k: string) => a.indexOf(k);
  const agl = i('agl') >= 0 ? Math.max(0, num(a[i('agl') + 1], 60)) : 60;
  let ax: number | null = null;
  let az: number | null = null;
  let where = '';
  if (i('at') >= 0) {
    ax = num(a[i('at') + 1], NaN);
    az = num(a[i('at') + 2], NaN);
    if (!Number.isFinite(ax) || !Number.isFinite(az)) return 'error: heli <type> at <x> <z> (ABSOLUTE metres)';
    where = ` at ${Math.round(ax)} ${Math.round(az)}`;
  } else if (i('over') >= 0) {
    const stop = new Set(['heading', 'agl', 'hdg']);
    const words: string[] = [];
    for (let k = i('over') + 1; k < a.length && !stop.has(a[k]); k++) words.push(a[k]);
    const tg = ctx.commands.findTarget(words);
    if (!tg) return `error: no place called "${words.join(' ')}" (try: over city, over airport, over <place name>)`;
    ax = tg.x;
    az = tg.z;
    where = ` over ${tg.name}`;
  }
  let yaw: number | null = null;
  const hi = i('heading') >= 0 ? i('heading') : i('hdg');
  if (hi >= 0) {
    const w = a[hi + 1];
    const deg = w !== undefined && HEAD[w] !== undefined ? HEAD[w] : num(w, NaN);
    if (Number.isFinite(deg)) yaw = Math.PI - deg * DEG;
  }
  const control = ctx.control as unknown as { becomeNow?: (id: string, o?: { agl?: number; speed?: number }) => string };
  const opts = { agl, speed: 0 };
  const rep = control.becomeNow ? control.becomeNow(`heli.${t}`, opts) : (void ctx.control.become(`heli.${t}`, opts), 'ok');
  if (rep.startsWith('error')) return rep;
  const h = s.playerHeli;
  if (!h) return 'error: the helicopter did not start';
  if (ax !== null && az !== null) {
    const o = ctx.origin.offset;
    const p = new THREE.Vector3(ax - o.x, 0, az - o.z);
    p.y = s.groundAt(p.x, 1e4, p.z) + Math.max(agl, -h.model.bottomY + 0.05);
    h.place(p, yaw ?? h.heading, new THREE.Vector3());
  } else if (i('agl') >= 0 || yaw !== null) {
    // an explicit height (below Become's 30 m minimum too: `agl 3` skims the street, `agl 0` sits on it)
    const p = h.pos.clone();
    p.y = s.groundAt(p.x, p.y, p.z) + Math.max(agl, -h.model.bottomY + 0.05);
    h.place(p, yaw ?? h.heading, new THREE.Vector3());
  }
  h.holdAlt = h.pos.y;
  h.holdT = 10;
  s.cam.snap();
  return `${HELI_SPECS[t].icon} ${HELI_SPECS[t].name} at ${Math.round(agl)} m${where}, hovering`;
}
