/**
 * T7-N09 · SEARCHLIGHT: an air raid on any city, any time. Sirens wind up, searchlights sweep the clouds and cone
 * planes, flak batteries fill the sky at bomber height, a curtain of barrage balloons rises on steel cables that cut
 * wings, and waves of Stormcrow bombers carpet the streets. God ▸ Chaos ▸ Air raid, map ▸ any point ▸ Air raid here,
 * command `raid`. See docs/part4/T7-N09.md.
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import { registerMapAction } from '../../ui/map/actions';
import { SCFG } from './config';
import { SearchlightSystem } from './System';
import type { RaidStartOpts } from './types';
import './types';

const NAME = 'searchlight';
let sys: SearchlightSystem | null = null;

registerFeature({ name: NAME, ids: ['T7-N09'], slot: 'postVehicle', order: 16, create: (ctx) => (sys = new SearchlightSystem(ctx)) });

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
  id: 'searchlight.end', tab: 'chaos', section: 'Air raid', label: 'End the raid (all clear)', icon: '🕊', feature: NAME, kind: 'button',
  onPress: () => sys && sys.toast(sys.stop()),
  command: 'raid off',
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
    pc: 'God menu (Tab) → Chaos → Air raid on this city, or map (N) → any point → Air raid here. Fly any plane through it: the searchlights cone you (white glare), the flak walks in, the balloon cables cut wings (flares on H in a jet). The 🚨 AIR RAID chip: end the raid.',
    pad: 'God (GOD button) → Chaos → Air raid. Fly through it with your usual controls.',
    phone: 'Tap ☰ GOD → Chaos → Air raid, or MAP → any point → Air raid here. The 🚨 AIR RAID chip in the top bar: end the raid.',
  },
  tryIt: 'raid downtown night quick',
});

// ───────────────────────────── video maker ─────────────────────────────
function parseStart(ctx: GameContext, args: string[]): { ax?: number; az?: number; o: RaidStartOpts } | string {
  const o: RaidStartOpts = {};
  const words: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === 'night') o.night = true;
    else if (a === 'quick' || a === 'now') o.quick = true;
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
      case 'balloon':
        return S.shootBalloons(Number.isFinite(+args[args.length - 1]) ? +args[args.length - 1] : 1);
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
  'raid [here|<place words>|x z] [bombers n] [night] [quick] · an air raid (sirens 20 s, defences to 90 s, then bomber waves; quick = defences up + a wave now) · raid off · raid lights|flak|balloons|stream on|off (stream N = a wave of N now) · raid cone player|nearest · raid cut nearest (the nearest real plane flies into the nearest cable) · raid balloon shoot [n] (falling cables) · raid info (T7-N09)',
  { feature: NAME, aliases: ['airraid'] },
);

registerAgentState(NAME, () => sys?.info() ?? null);
