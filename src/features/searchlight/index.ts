/**
 * T7-N09 · SEARCHLIGHT: an air raid on any city, any time. Sirens wind up, searchlights sweep the clouds and cone
 * planes, flak batteries fill the sky at bomber height, a curtain of barrage balloons rises on steel cables that cut
 * wings, and waves of Stormcrow bombers carpet the streets. God ▸ Chaos ▸ Air raid, map ▸ any point ▸ Air raid here,
 * command `raid`. See docs/part4/T7-N09.md.
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlayable } from '../../game/registry';
import type { RaidView } from './Cams';
import { registerMapAction } from '../../ui/map/actions';
import { SCFG } from './config';
import { SearchlightSystem } from './System';
import type { RaidStartOpts } from './types';
import './types';

const NAME = 'searchlight';
let sys: SearchlightSystem | null = null;

registerFeature({ name: NAME, ids: ['T7-N09'], slot: 'postVehicle', order: 16, create: (ctx) => (sys = new SearchlightSystem(ctx)) });
// the flak gun's camera: postCamera before X01 (order 0) so the weapons aim along it
registerFeature({
  name: 'searchlightcam', slot: 'postCamera', order: -2,
  create: () => ({
    name: 'searchlightcam',
    init() {},
    update(_dt: number) {
      if (sys) sys.cameraUpdate(sys.ctx.engine.realDt);
    },
    dispose() {},
  }),
});

registerPlayable({
  id: 'searchlight.flak', name: 'Flak gun (quad 40 mm · 88 mm)', icon: '💥', group: 'Other', mode: 'flak', feature: NAME,
  get: () => {
    if (!sys) throw new Error('the air raid feature is off');
    return sys.gun.playable();
  },
});
registerPlayable({
  id: 'searchlight.raider', name: 'Lead the raid (Stormcrow bomber)', icon: '✈', group: 'Planes', mode: 'plane', feature: NAME, air: true, minAgl: 2000, cruise: 115,
  get: () => {
    if (!sys) throw new Error('the air raid feature is off');
    return sys.raider.playable();
  },
});

let godNight = true;

registerGodItem({
  id: 'searchlight.raid', tab: 'chaos', section: 'Air raid', label: 'Air raid on this city', icon: '🚨', feature: NAME, kind: 'button',
  onPress: () => {
    if (!sys) return;
    sys.ctx.events.emit('perf.prewarm', { key: 'searchlight' });
    sys.toast(sys.start(undefined, undefined, { night: godNight }), 3200);
  },
  command: 'raid here night',
});
registerGodItem({
  id: 'searchlight.night', tab: 'chaos', section: 'Air raid', label: 'Make it night for the raid', icon: '🌙', feature: NAME, kind: 'toggle',
  get: () => godNight,
  set: (v) => (godNight = !!v),
});
registerGodItem({
  id: 'searchlight.dawn', tab: 'chaos', section: 'Air raid', label: 'Grey dawn when the raid ends', icon: '🌅', feature: NAME, kind: 'toggle',
  get: () => !!SCFG.dawn,
  set: (v) => (SCFG.dawn = !!v),
});
registerGodItem({
  id: 'searchlight.gun', tab: 'chaos', section: 'Air raid', label: 'Man a flak gun (become it)', icon: '💥', feature: NAME, kind: 'button',
  onPress: () => void sys?.gun.become(),
  command: 'flak',
});
registerGodItem({
  id: 'searchlight.lead', tab: 'chaos', section: 'Air raid', label: 'Lead the raid (fly the lead bomber)', icon: '✈', feature: NAME, kind: 'button',
  onPress: () => void sys?.raider.lead(),
  command: 'raid lead',
});
registerGodItem({
  id: 'searchlight.end', tab: 'chaos', section: 'Air raid', label: 'End the raid (all clear)', icon: '🕊', feature: NAME, kind: 'button',
  onPress: () => sys && sys.toast(sys.stop()),
  command: 'raid off',
});
registerGodItem({
  id: 'searchlight.fighters', tab: 'chaos', section: 'Air raid', label: 'Night fighters (pairs vs the bombers and you)', icon: '🌙', feature: NAME, kind: 'toggle',
  get: () => !!SCFG.fighters,
  set: (v) => {
    if (!sys) return;
    sys.ctx.events.emit('perf.prewarm', { key: 'searchlight' });
    sys.toast(sys.fighters(!!v));
  },
  command: 'raid fighters on',
});
registerGodItem({
  id: 'searchlight.hunt', tab: 'chaos', section: 'Air raid', label: 'Night fighters hunt you too', icon: '🎯', feature: NAME, kind: 'toggle',
  get: () => !!SCFG.fighterHunt,
  set: (v) => (SCFG.fighterHunt = !!v),
});
for (const [part, label, icon] of [['lights', 'Searchlights', '🔦'], ['flak', 'Flak batteries', '💥'], ['balloons', 'Barrage balloons', '🎈'], ['stream', 'Bomber stream', '✈']] as const) {
  registerGodItem({
    id: `searchlight.${part}`, tab: 'chaos', section: 'Air raid', label: `${label} (raid on / off)`, icon, feature: NAME, kind: 'toggle',
    get: () => {
      const r = sys?.raid;
      if (!r?.active) return false;
      if (part === 'lights') return r.lights.anyOn;
      if (part === 'flak') return r.flak.on;
      if (part === 'balloons') return !!r.parts.balloons?.on;
      return r.stream.on;
    },
    set: (v) => {
      if (!sys) return;
      if (!sys.active) sys.start(undefined, undefined, { night: godNight, quick: true, lights: part === 'lights', flak: part === 'flak', balloons: part === 'balloons', stream: part === 'stream' });
      const r = part === 'lights' ? sys.lights(!!v) : part === 'flak' ? sys.flak(!!v) : part === 'balloons' ? sys.balloons(!!v) : sys.stream(!!v);
      sys.toast(r);
    },
    command: `raid ${part} on`,
  });
}

registerMapAction({
  id: 'searchlight.raid',
  label: 'Air raid here',
  icon: '🚨',
  targets: ['ground', 'place'],
  feature: NAME,
  order: 32,
  tone: 'danger',
  aliases: ['raid', 'airraid'],
  doc: 'an air raid on this point: sirens, searchlights, flak, balloon curtain, bomber waves (T7-N09)',
  when: () => !!sys,
  run: (t) => {
    if (!sys) return 'error: the air raid is off';
    sys.ctx.events.emit('perf.prewarm', { key: 'searchlight' });
    return sys.start(t.ax, t.az, { night: godNight, name: t.name || 'the map point' });
  },
  toast: 'all',
});

registerCodex({
  id: 'T7-N09', title: 'Air raid', pitch: 'Sirens, searchlights, flak and a curtain of steel cables. Fly through it if you dare.', category: 'Air', feature: NAME,
  controls: {
    pc: 'God menu (Tab) → Chaos → Air raid on this city, Places → any city → 🚨 Air raid here, or map (N) → any point → Air raid here. Night fighters (Chaos → Air raid → Night fighters) hunt the coned bombers from below and come for you too. Fly any plane through it: the searchlights cone you (white glare), the flak walks in, the balloon cables cut wings (flares on H in a jet). Flak gun (Become → Other → Flak gun, or the 🚨 chip → Man a flak gun): mouse aim (click to capture), LMB / J fire, RMB / I zoom, wheel 40 mm ↔ 88 mm, T lamp, G fuse, C camera, F leave. Lead the raid: Become → Planes → Lead the raid (ALT bay doors, FIRE drops: your box drops with you).',
    pad: 'Flak gun: right stick aim (left stick fine), FIRE, ALT zoom, WHEEL gun, SPECIAL1 lamp, SPECIAL2 fuse, CAM view, INTERACT leave. Planes keep their controls.',
    phone: 'Tap ☰ GOD → Chaos → Air raid (Night fighters toggle there), Places → a city → 🚨 Air raid here, or MAP → any point → Air raid here. Flak gun: drag the right half to aim, FIRE / ALT (zoom) / the weapon chip (40 / 88 mm), r1 LAMP, r2 FUSE. The 🚨 AIR RAID chip: man a gun, watch the stream, lead the raid, end it.',
  },
  actions: ['searchlight.lamp', 'searchlight.fuse', 'weapon.fire', 'weapon.alt'],
  tryIt: 'raid downtown night quick fighters; wait 2; flak; wait 1; flak aim bomber',
});

// ───────────────────────────── video maker ─────────────────────────────
function parseStart(ctx: GameContext, args: string[]): { ax?: number; az?: number; o: RaidStartOpts } | string {
  const o: RaidStartOpts = {};
  const words: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === 'night') o.night = true;
    else if (a === 'quick' || a === 'now') o.quick = true;
    else if (a === 'fighters') o.fighters = true;
    else if (a === 'nofighters') o.fighters = false;
    else if ((a === 'bombers' || a === 'size') && Number.isFinite(+args[i + 1])) o.bombers = Math.max(1, Math.min(40, +args[++i]));
    else words.push(a);
  }
  if (words.length === 2 && Number.isFinite(+words[0]) && Number.isFinite(+words[1])) return { ax: +words[0], az: +words[1], o };
  if (!words.length || words[0] === 'here' || words[0] === 'me') return { o };
  const f = ctx.commands.findTarget(words);
  if (!f) return `error: no place "${words.join(' ')}" (places lists them)`;
  o.name = f.name;
  return { ax: f.x, az: f.z, o };
}

registerAgentCommand(
  'raid',
  (args, _raw, ctx) => {
    if (!sys) return 'error: the air raid feature is off';
    const S = sys;
    const a0 = args[0] ?? 'here';
    const on = (w: string | undefined) => w !== 'off' && w !== 'stop';
    switch (a0) {
      case 'off':
      case 'stop':
      case 'end':
        return S.stop();
      case 'lights':
        return S.lights(on(args[1]));
      case 'flak':
        return S.flak(on(args[1]));
      case 'balloons':
        return S.balloons(on(args[1]));
      case 'stream':
      case 'wave':
        return S.stream(on(args[1]), Number.isFinite(+args[2]) ? +args[2] : Number.isFinite(+args[1]) ? +args[1] : undefined);
      case 'cone':
        return S.cone(args[1] ?? 'nearest');
      case 'cut':
        return S.cutNearest();
      case 'fighters':
      case 'fighter':
      case 'nightfighters': {
        if (args[1] === 'hunt' || args[1] === 'you') {
          SCFG.fighterHunt = on(args[2]);
          return SCFG.fighterHunt ? '🎯 night fighters hunt you too' : '🕊 night fighters leave you alone (bombers only)';
        }
        const nArg = Number.isFinite(+args[args.length - 1]) ? +args[args.length - 1] : undefined;
        return S.fighters(on(args[1]), nArg);
      }
      case 'balloon':
        return S.shootBalloons(Number.isFinite(+args[args.length - 1]) ? +args[args.length - 1] : 1);
      case 'lead':
      case 'raider':
        void S.raider.lead().then((r) => S.toast(r));
        return '✈ becoming the lead bomber…';
      case 'view':
      case 'cam': {
        const v = (args[1] ?? 'roof') as RaidView | 'off';
        if (v === 'off') {
          S.cams.stop();
          return '🎥 raid view off';
        }
        if (!['roof', 'cone', 'curtain', 'street'].includes(v)) return 'error: raid view roof|cone|curtain|street|off';
        return S.cams.start(v);
      }
      case 'info':
        return JSON.stringify(S.info());
      default: {
        const p = parseStart(ctx, args);
        if (typeof p === 'string') return p;
        ctx.events.emit('perf.prewarm', { key: 'searchlight' });
        return S.start(p.ax, p.az, p.o);
      }
    }
  },
  'raid [here|<place words>|x z] [bombers n] [night] [quick] [fighters|nofighters] · an air raid (sirens 20 s, defences to 90 s, then bomber waves; quick = defences up + a wave now) · raid off · raid lights|flak|balloons|stream on|off (stream N = a wave of N now) · raid cone player|nearest · raid fighters on [pairs]|off · raid fighters hunt on|off (night fighters: P08 pairs vs the stream and you) · raid cut nearest (the nearest real plane flies into the nearest cable) · raid balloon shoot [n] (falling cables) · raid lead (fly the lead bomber, the box drops with you) · raid view roof|cone|curtain|street|off (director cameras) · raid info (T7-N09)',
  { feature: NAME, aliases: ['airraid'] },
);

registerAgentCommand(
  'flak',
  (args, _raw, ctx) => {
    if (!sys) return 'error: the air raid feature is off';
    const G = sys.gun;
    const a0 = args[0] ?? 'here';
    switch (a0) {
      case 'aim':
        return G.aimCommand(args.slice(1));
      case 'gun': {
        const id = args[1] === '88' || args[1] === 'heavy' ? 'searchlight.flak88' : 'searchlight.quad40';
        if (!G.active) return 'error: not at a flak gun (flak here)';
        ctx.weapons?.select(id);
        return `💥 ${id === 'searchlight.flak88' ? '88 mm heavy' : 'quad 40 mm'}`;
      }
      case 'fuse': {
        const i = ['short', 'medium', 'long'].indexOf(args[1] ?? 'medium');
        if (i < 0) return 'error: flak fuse short|medium|long';
        G.setFuse(i);
        return `⏱ fuse ${args[1] ?? 'medium'}`;
      }
      case 'lamp':
        G.lampOn = args[1] !== 'off';
        return G.lampOn ? '🔦 lamp on' : '🔦 lamp off';
      case 'view': {
        const v = args[1] ?? 'gunner';
        if (v !== 'gunner' && v !== 'shoulder' && v !== 'watch') return 'error: flak view gunner|shoulder|watch';
        G.setView(v);
        return `🎥 ${v}`;
      }
      case 'info':
        return JSON.stringify(G.info());
      default: {
        let ax: number | undefined, az: number | undefined;
        if (a0 !== 'here' && a0 !== 'me') {
          const f = ctx.commands.findTarget(args);
          if (!f) return `error: no place "${args.join(' ')}"`;
          ax = f.x;
          az = f.z;
        }
        void G.become(ax, az).then((r) => r.startsWith('error') && sys?.toast(r));
        return `💥 manning a flak gun${ax !== undefined ? ' there' : ''} (in a raid: the nearest battery) · trigger = fire · flak aim bomber`;
      }
    }
  },
  'flak [here|<place words>] · become a flak gun (in a raid: the nearest battery, else a gun on the nearest roof) · flak aim bomber|coned|nearest|off (track it with the lead applied; then trigger / trigger off) · flak gun 40|88 · flak fuse short|medium|long · flak lamp on|off · flak view gunner|shoulder|watch · flak info (T7-N09)',
  { feature: NAME },
);

registerAgentState(NAME, () => (sys ? { ...sys.info(), gun: sys.gun.info(), raider: sys.raider.active, view: sys.cams.active ? sys.cams.view : null } : null));
