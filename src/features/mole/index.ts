/**
 * T6-N08 · Mole: drive a 14 m tunnel-boring machine under the world. The surface feels it (cracks, hopping cars, gas
 * geysers, water mains, leaning and toppling buildings), BREAKOUT bursts out of a plaza, FIRE opens a sinkhole, X-RAY
 * shows the lined tunnel glowing under the streets. Feature 'mole', mode 'mole', `ctx.mole` / `ctx.features.mole`.
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlayable, registerSpawnable } from '../../game/registry';
import './config';
import './types';
import { MOLE_DOC, MoleSystem } from './MoleSystem';
import { MOLE_CAMS, type MoleCam } from './types';

let sys: MoleSystem | null = null;
let live: GameContext | null = null;

const SUBS = new Set(['here', 'gas', 'thrust', 'steer', 'pitch', 'overdrive', 'od', 'breakout', 'blast', 'explode', 'reset', 'exit', 'xray', 'cam', 'camera', 'run', 'fill', 'status', 'depth']);

function onOff(w: string | undefined, def: boolean): boolean {
  if (w === undefined) return def;
  return !(w === 'off' || w === '0' || w === 'false' || w === 'no');
}

function command(args: string[]): string {
  const s = sys, ctx = live;
  if (!s || !ctx) return 'error: mole not created';
  const a = (args[0] ?? 'here').toLowerCase();
  const di = args.indexOf('depth');
  const depth = di >= 0 ? Number(args[di + 1]) : NaN;
  const dep = Number.isFinite(depth) ? depth : null;
  if (!SUBS.has(a)) {
    // a place: start under it
    const words = di >= 0 ? args.slice(0, di) : args;
    const t = ctx.commands.findTarget(words);
    if (!t) return `error: unknown place "${words.join(' ')}" (mole here | mole <place> [depth m])`;
    s.becomeAt(dep, { ax: t.x, az: t.z });
    return `the Mole starts under ${t.name}${dep !== null ? ` at ${dep} m` : ''}`;
  }
  const n = Number(args[1]);
  const mustExist = () => (s.exists ? null : 'error: no Mole yet (mole here)');
  switch (a) {
    case 'here':
    case 'depth':
      s.becomeAt(dep, null);
      return `Mole here, ${dep ?? 20} m of cover (W thrust, A/D steer, Space/Ctrl climb/dive, hold E breakout)`;
    case 'gas':
    case 'thrust': {
      if (!Number.isFinite(n)) return 'error: mole gas <-1..1>';
      const e = mustExist();
      if (e) return e;
      s.thrust(n);
      return `thrust ${n}`;
    }
    case 'steer': {
      if (!Number.isFinite(n)) return 'error: mole steer <-1..1> [for <s>]';
      const fi = args.indexOf('for');
      const t = fi > 0 ? Number(args[fi + 1]) : 0;
      s.steer(n, Number.isFinite(t) ? t : 0);
      return `steer ${n}${t > 0 ? ` for ${t} s` : ''}`;
    }
    case 'pitch':
      if (!Number.isFinite(n)) return 'error: mole pitch <deg> (−30 … 30)';
      s.pitchTo(n);
      return `pitch → ${n}°`;
    case 'overdrive':
    case 'od': {
      const on = onOff(args[1], true);
      s.setOverdrive(on ? true : null);
      return `overdrive ${on ? 'ON (×4, the surface damage radius doubles)' : 'off'}`;
    }
    case 'breakout': {
      const e = mustExist();
      if (e) return e;
      if (s.surfaced) return 'error: already on the surface (Ctrl / mole pitch -30 dives)';
      s.breakout();
      if (s.stats.speedKmh < 1) s.thrust(1);
      return 'BREAKOUT: nose up 30°, full power';
    }
    case 'blast':
      return s.blast();
    case 'explode':
      if (!s.exists) return 'error: no Mole';
      s.explode();
      return 'the Mole blew up underground';
    case 'reset':
      if (!s.exists) return 'error: no Mole';
      s.playable().reset?.();
      return 'back to the start of the line';
    case 'exit':
      if (!s.active) return 'error: you are not driving the Mole';
      void ctx.control.become('foot');
      return 'climbing out';
    case 'xray': {
      const w = args[1];
      if (w === 'auto') s.setXrayForced(null);
      else s.xray(onOff(w, true));
      return `x-ray ${w === 'auto' ? 'auto (the X-ray camera)' : onOff(w, true) ? 'ON' : 'off'}`;
    }
    case 'cam':
    case 'camera': {
      const v = (args[1] ?? '') as MoleCam;
      if (!MOLE_CAMS.includes(v)) return `error: mole cam ${MOLE_CAMS.join('|')}`;
      s.setCam(v);
      return `camera ${v}`;
    }
    case 'run': {
      const words = args.slice(1).filter((w) => w !== 'depth' && !Number.isFinite(Number(w)));
      const t = ctx.commands.findTarget(words.length ? words : ['downtown']);
      if (!t) return 'error: mole run downtown | <place>';
      s.run(t.x, t.z, dep ?? 14);
      return `autopilot: under ${t.name} from the west at ${dep ?? 14} m (mole breakout to come up)`;
    }
    case 'fill':
      s.fill();
      return 'every tunnel filled';
    case 'status':
      return JSON.stringify(s.stats);
  }
  return 'error: ' + MOLE_DOC;
}

registerFeature({
  name: 'mole',
  ids: ['T6-N08'],
  slot: 'postCamera',
  order: 7,
  create: (ctx) => {
    live = ctx;
    sys = new MoleSystem(ctx);
    sys.cmd = command;
    return sys;
  },
});

registerPlayable({
  id: 'mole', name: 'Mole (tunnel-boring machine)', icon: '🕳️', group: 'Machines', mode: 'mole', feature: 'mole',
  get: () => {
    if (!sys) throw new Error('mole not created');
    return sys.playable();
  },
});

registerSpawnable({
  id: 'mole.portal', name: 'Mole portal (launch pit)', icon: '🕳️', group: 'Machines', feature: 'mole', footprint: 30, cost: { bodies: 1, draws: 6 },
  spawn: (at) => {
    const s = sys, ctx = live;
    if (!s || !ctx) return null;
    const o = ctx.origin.offset;
    s.place(at.position.x + o.x, at.position.z + o.z, at.yaw, 20, true);
    return {
      get alive() {
        return s.exists && !s.dead;
      },
      get position() {
        return s.exists && live ? s.playable().focus ?? null : null;
      },
      despawn: () => undefined, // one machine: it stays (Become ▸ Machines ▸ Mole drives it)
    };
  },
});

registerCodex({
  id: 'T6-N08', title: 'Mole', category: 'Machines', feature: 'mole',
  pitch: 'Drive a tunnel-boring machine under the city. Shallow tears the streets open; then burst out of a plaza. A 14 m cutter head grinds through the rock, the lining rings bolt in behind it, a 120 m train of gantries follows. Up top the world feels you coming: a crack line races down the avenue, cars hop and slide into the trough, gas mains blow manholes into fire, water mains burst into fountains, towers lean toward the line and fall. Bore deep and it barely ripples; bore at 8 m and you unzip the city. Pitch up and hold BREAKOUT: the pavement domes, cars fly, and the head comes out of a crater still spinning. X-RAY shows your tunnel glowing under the streets, with the gas lines in amber, so you can plan the route that pops the most manholes.',
  controls: {
    pc: 'Tab ▸ Become ▸ Machines ▸ Mole · W / S thrust · A / D steer · Space / Ctrl climb / dive · Shift OVERDRIVE · hold E BREAKOUT · FIRE (left mouse / J) blast ring · C camera (bore · X-ray · surface · cutter head) · F climb out · X blow it up · R back to the start',
    pad: 'left stick drive / steer · UP / DOWN climb / dive · BOOST overdrive · SPECIAL1 (hold) breakout · FIRE blast ring · CAM camera · INTERACT climb out',
    phone: 'move stick (drive / steer) · ▲ CLIMB · ▼ DIVE · ⛰️ BREAKOUT (hold) · ⚡ OVERDRIVE · FIRE = blast ring · 🩻 chip = X-ray / bore cam',
  },
  actions: ['mole.breakout'],
  tryIt: 'teleport downtown; mole here depth 10; mole gas 1; mole cam surface',
});

registerAgentCommand('mole', (args) => command(args), MOLE_DOC, { feature: 'mole' });

registerAgentState('mole', () => {
  const s = sys;
  if (!s || !s.exists) return null;
  const st = s.stats;
  return { depth: st.depth, speedKmh: st.speedKmh, boredM: st.boredM, cracks: st.cracks, manholes: st.manholes, toppled: st.toppled, portals: st.portals, xray: st.xray, surfaced: st.surfaced, geysers: st.geysers, rings: st.rings };
});

const god = (cmd: string) => () => {
  if (!live) return;
  live.events.emit('toast', { text: live.commands.run(cmd).replace(/^error: /, '⚠️ ').slice(0, 150), ms: 2600 });
};
registerGodItem({ id: 'mole.run', tab: 'world', section: 'Mole', label: 'Tunnel under the city from the west', icon: '🕳️', feature: 'mole', kind: 'button', onPress: god('mole run downtown; mole cam surface'), command: 'mole run downtown; mole cam surface' });
registerGodItem({ id: 'mole.here', tab: 'world', section: 'Mole', label: 'Mole under me (12 m)', icon: '⛏️', feature: 'mole', kind: 'button', onPress: god('mole here depth 12'), command: 'mole here depth 12' });
registerGodItem({
  id: 'mole.xray', tab: 'world', section: 'Mole', label: 'X-ray the tunnels', icon: '🩻', feature: 'mole', kind: 'toggle',
  get: () => !!sys?.stats.xray,
  set: (v) => sys?.xray(!!v),
  command: 'mole xray on',
});
registerGodItem({ id: 'mole.fill', tab: 'world', section: 'Mole', label: 'Fill all tunnels', icon: '🧱', feature: 'mole', kind: 'button', onPress: god('mole fill'), command: 'mole fill' });
