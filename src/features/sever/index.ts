/**
 * T6-N07 · Sever: slice any tower, bridge, tree, train or car along a plane. The top holds a beat, then slides off
 * the cut. The Sever wire (weapon), the Wire Saw (machine), the horizon cut (god tool). Feature 'sever',
 * `ctx.sever` / `ctx.features.sever`.
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import { len2 } from '../../core/math';
import './config';
import './types';
import { makePlane } from './clip';
import { SEVER } from './config';
import { SEVER_DOC, SeverSystem } from './Sever';
import { SkylineSweep } from './Sweep';
import { SeverWeapon } from './Weapon';
import { registerSaw, type WireSaw } from './Saw';
import type { LotRec } from './../citydamage/lots';

let sys: SeverSystem | null = null;
let weapon: SeverWeapon | null = null;
let sweep: SkylineSweep | null = null;
let saw: WireSaw | null = null;
let live: GameContext | null = null;

const _v = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _plane = makePlane();

function num(args: string[], key: string): number | null {
  const i = args.indexOf(key);
  if (i < 0) return null;
  const v = Number(args[i + 1]);
  return Number.isFinite(v) ? v : null;
}

/** What you control (LOCAL), else the camera. */
function focus(ctx: GameContext, out: THREE.Vector3): THREE.Vector3 {
  const f = ctx.control?.active?.focus;
  return f ? out.copy(f) : out.copy(ctx.engine.camera.position);
}

/** The camera's flat forward. */
function forward(ctx: GameContext, out: THREE.Vector3): THREE.Vector3 {
  ctx.engine.camera.getWorldDirection(out);
  out.y = 0;
  if (out.lengthSq() < 1e-6) out.set(0, 0, -1);
  return out.normalize();
}

/** The best lot to cut near a LOCAL point: tall ones first (≥ 30 m), nearest. */
function lotNear(s: SeverSystem, ctx: GameContext, at: THREE.Vector3, radius: number): LotRec | null {
  const cd = s.cityDamage;
  if (!cd) return null;
  const o = ctx.origin.offset;
  let best: LotRec | null = null, bestS = Infinity;
  cd.forEachSection(at, radius, (set, id) => {
    const lot = cd.lotOf(set, id);
    if (!lot || lot.ruined || lot === best) return;
    const d = len2(lot.ax - o.x - at.x, lot.az - o.z - at.z);
    const sc = d + (lot.top < 30 ? 400 : 0) - lot.top * 0.4;
    if (sc < bestS) {
      bestS = sc;
      best = lot;
    }
  });
  return best;
}

function command(args: string[]): string {
  const s = sys, ctx = live;
  if (!s || !ctx) return 'error: sever not created';
  const a = (args[0] ?? 'status').toLowerCase();
  switch (a) {
    case 'status':
      return JSON.stringify(s.json());
    case 'heal':
      s.heal();
      return 'every cut healed: the buildings are whole again';
    case 'weapon':
      return weapon?.selectWeapon() ? 'Sever wire selected (FIRE quick cut, hold ALT to draw, wheel tilts)' : 'error: no weapon host here (drive, walk or fly)';
    case 'skyline':
    case 'horizon': {
      const h = Number(args[1]);
      const height = Number.isFinite(h) && h > 0 ? h : 80;
      const f = focus(ctx, _v);
      const fw = forward(ctx, _b);
      const D = 1500;
      _a.set(f.x - fw.x * 200, 0, f.z - fw.z * 200);
      const end = _b.set(f.x + fw.x * D, 0, f.z + fw.z * D);
      s.sweep(_a, end, height, SEVER.sweepSeconds);
      return `horizon cut at ${height} m: a 4 km wire crosses everything ahead in ${SEVER.sweepSeconds} s`;
    }
    case 'me': {
      _plane.px = _plane.py = _plane.pz = 0;
      _plane.nx = 0;
      _plane.ny = 1;
      _plane.nz = 0;
      const n = s.cut(_plane, { me: true, only: ['player'], source: 'command' });
      return n > 0 ? 'cut in half: you drive the front, the rear tumbles behind' : 'error: only a car can be cut (become car), and only once until a reset';
    }
    case 'saw':
      return saw ? saw.command(args.slice(1)) : 'error: no Wire Saw';
    case 'wire': {
      const m = Number(args[1]);
      if (!saw || !Number.isFinite(m)) return 'error: sever wire <m> (in the Wire Saw)';
      return saw.setWire(m);
    }
    case 'at':
    default: {
      // sever at <place|here|ahead|nearest tower> [height m] [tilt deg] [yaw deg]
      const words = (a === 'at' ? args.slice(1) : args).filter((w, i, arr) => !['height', 'tilt', 'yaw'].includes(w) && !['height', 'tilt', 'yaw'].includes(arr[i - 1] ?? ''));
      const height = num(args, 'height');
      const tilt = num(args, 'tilt') ?? 20;
      const yawDeg = num(args, 'yaw');
      const f = focus(ctx, _v);
      let at: THREE.Vector3;
      const w0 = words[0] ?? 'ahead';
      if (w0 === 'here') at = f;
      else if (w0 === 'ahead' || w0 === 'nearest' || w0 === 'tower' || w0 === 'building') {
        const fw = forward(ctx, _b);
        at = _a.set(f.x + fw.x * (w0 === 'ahead' ? 80 : 0), f.y, f.z + fw.z * (w0 === 'ahead' ? 80 : 0));
      } else {
        const t = ctx.commands.findTarget(words);
        if (!t) return `error: unknown place "${words.join(' ')}" · ${SEVER_DOC}`;
        const o = ctx.origin.offset;
        at = _a.set(t.x - o.x, f.y, t.z - o.z);
      }
      const lot = lotNear(s, ctx, at, w0 === 'here' ? 120 : 400);
      const o = ctx.origin.offset;
      let cx = at.x, cz = at.z, base = s.groundAt(at.x, at.z), top = 40, R = 20;
      if (lot) {
        cx = lot.ax - o.x;
        cz = lot.az - o.z;
        base = lot.y;
        top = lot.top;
        R = 0.5 * len2(lot.w, lot.d);
      }
      const hRel = height ?? Math.max(8, Math.min(top - 6, top * 0.5));
      // fall direction: the given yaw, else away from the camera
      let dx: number, dz: number;
      if (yawDeg !== null) {
        const y = (yawDeg * Math.PI) / 180;
        dx = Math.sin(y);
        dz = Math.cos(y);
      } else {
        const cam = ctx.engine.camera.position;
        dx = cx - cam.x;
        dz = cz - cam.z;
        const l = len2(dx, dz) || 1;
        dx /= l;
        dz /= l;
      }
      const t = (Math.max(0, Math.min(80, tilt)) * Math.PI) / 180;
      _plane.px = cx;
      _plane.py = base + hRel;
      _plane.pz = cz;
      _plane.nx = Math.sin(t) * dx;
      _plane.ny = Math.cos(t);
      _plane.nz = Math.sin(t) * dz;
      // a found building: only that one (a point region at its centre); else a line across the view
      const region = lot
        ? { ax: cx, ay: base + hRel, az: cz, bx: cx, by: base + hRel, bz: cz, reach: 0.5 }
        : { ax: cx - dz * R, ay: base + hRel, az: cz + dx * R, bx: cx + dz * R, by: base + hRel, bz: cz - dx * R, reach: 4 };
      const n = s.cut(_plane, { region, source: 'command' });
      return n > 0 ? `cut${lot ? ` a ${Math.round(top)} m building` : ''} at ${Math.round(hRel)} m, tilt ${Math.round(tilt)}°: ${n} piece(s), the top holds a beat then slides` : `nothing to cut there (${lot ? 'the cut missed' : 'no building within 400 m'})`;
    }
  }
}

registerFeature({
  name: 'sever',
  ids: ['T6-N07'],
  slot: 'postVehicle',
  order: 9,
  create: (ctx) => {
    live = ctx;
    const s = new SeverSystem(ctx);
    sys = s;
    weapon = new SeverWeapon(ctx, s);
    sweep = new SkylineSweep(ctx, s);
    saw = registerSaw(ctx, s);
    s.cmd = command;
    s.sweeper = (a, b, h, secs) => sweep?.start(a, b, h, secs);
    const baseInit = s.init.bind(s);
    s.init = () => {
      baseInit();
      weapon?.init();
      sweep?.init();
      saw?.init();
      ctx.events.on('originShift', ({ delta }) => {
        sweep?.shift(delta.x, delta.z);
        weapon?.a0.set(weapon.a0.x - delta.x, weapon.a0.y, weapon.a0.z - delta.z);
      });
    };
    s.frameHooks.push((dt, realDt) => {
      weapon?.update();
      sweep?.update(realDt);
      saw?.frame(dt, realDt);
    });
    s.uiHooks.push((realDt) => saw?.camera(realDt));
    const baseDispose = s.dispose.bind(s);
    s.dispose = () => {
      weapon?.dispose();
      sweep?.dispose();
      saw?.dispose();
      baseDispose();
    };
    return s;
  },
});

registerCodex({
  id: 'T6-N07', title: 'Sever', category: 'Weapons', feature: 'sever',
  pitch: 'Cut anything in half along a plane. The top slides off. A white-hot line runs across the glass, every window on it pops, sparks rain down the facade, and then nothing: the tower stands. A heartbeat later the top starts to slide down the slanted cut, slowly, then faster, tips off the edge and falls into the street in one piece, taking the building across the road with it. Flat cuts leave the top sitting there (a rocket nudges it off), 15° slides, 45° drops like a guillotine. Cut faces glow like polished hot metal and cool to grey; a second later thin slices peel off the cut. Cars, columns, bridges, trees and trains cut too. The Wire Saw drives two 40 m masts with a diamond wire between them through a whole block; the horizon cut runs a 4 km wire across the skyline.',
  controls: {
    pc: 'Weapon wheel ▸ Sever wire · FIRE (left mouse / J) quick slanted cut · hold ALT (right mouse / I) to draw the cut, release to commit · mouse wheel while drawing tilts ±60° · Become ▸ Machines ▸ Wire Saw: W / S drive, A / D steer, Space / Ctrl wire up / down, Shift overdrive, C camera, F exit · God menu ▸ World ▸ Sever ▸ cut the skyline',
    pad: 'FIRE quick cut · hold ALT to draw · Wire Saw: left stick drive, UP / DOWN wire, BOOST overdrive, CAM camera',
    phone: 'FIRE quick cut · hold ALT and drag to draw · Wire Saw: move stick + ▲ WIRE / ▼ WIRE / ⚡ OVERDRIVE',
  },
  tryIt: 'teleport downtown; sever skyline 80',
});

registerAgentCommand('sever', (args) => command(args), SEVER_DOC, { feature: 'sever' });
registerAgentState('sever', () => (sys ? sys.json() : null));

const god = (cmd: string) => () => {
  if (!live) return;
  live.events.emit('toast', { text: live.commands.run(cmd).replace(/^error: /, '⚠️ ').slice(0, 150), ms: 2600 });
};
for (const h of [40, 80, 120]) {
  registerGodItem({ id: `sever.skyline${h}`, tab: 'world', section: 'Sever', label: `Cut the skyline at ${h} m`, icon: '〰️', feature: 'sever', kind: 'button', onPress: god(`sever skyline ${h}`), command: `sever skyline ${h}` });
}
registerGodItem({ id: 'sever.here', tab: 'world', section: 'Sever', label: 'Cut the nearest tower (20° slide)', icon: '✂️', feature: 'sever', kind: 'button', onPress: god('sever at nearest tilt 20'), command: 'sever at nearest tilt 20' });
registerGodItem({ id: 'sever.guillotine', tab: 'world', section: 'Sever', label: 'Guillotine the nearest tower (45°)', icon: '🔪', feature: 'sever', kind: 'button', onPress: god('sever at nearest tilt 45'), command: 'sever at nearest tilt 45' });
registerGodItem({ id: 'sever.heal', tab: 'world', section: 'Sever', label: 'Heal every cut', icon: '🩹', feature: 'sever', kind: 'button', onPress: god('sever heal'), command: 'sever heal' });
registerGodItem({ id: 'sever.weapon', tab: 'weapons', section: 'Sever', label: 'Sever wire', icon: '〰️', feature: 'sever', kind: 'button', onPress: god('sever weapon'), command: 'sever weapon' });
