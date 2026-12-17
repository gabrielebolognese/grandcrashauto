/**
 * T8-N06 · Exodus: sirens, the city evacuates along a flow field, a 5 km instanced traffic jam to plough through,
 * auto-evacuation on threats, and the last stand. Feature 'exodus' (slot preVehicle) = ctx.features.exodus.
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import { EX } from './config';
import { ExodusSystem, type ExodusThreatInput, type ExodusPhase } from './Exodus';

const NAME = 'exodus';

/** Public API (ctx.features.exodus). Positions LOCAL. */
export interface ExodusApi {
  readonly phase: ExodusPhase;
  /** Evacuate the city / the town you're in / a circle round you (radius m). Report text. */
  evacuate(zone?: 'city' | 'town' | 'here', radius?: number): string;
  /** A traffic jam on the road nearest a LOCAL point (m, both directions or one). */
  jam(at: { x: number; z: number }, lengthM?: number, dirs?: 'one' | 'both'): string;
  /** A threat (anything big coming): auto-evacuates away from it, the last stand when eta ≤ 10 s. */
  threat(t: ExodusThreatInput): string;
  allClear(): string;
}

declare module '../../game/features' {
  interface FeatureMap {
    exodus: ExodusApi;
  }
}

let sys: ExodusSystem | null = null;

registerFeature({
  name: NAME,
  ids: [],
  slot: 'preVehicle',
  create: (ctx: GameContext) => {
    const s = (sys = new ExodusSystem(ctx));
    ctx.features.exodus = {
      get phase() {
        return s.phase;
      },
      evacuate: (zone, radius) => s.evacuate(zone, radius),
      jam: (at, lengthM = 3000, dirs = 'both') => s.jamAt(at.x, at.z, lengthM, dirs),
      threat: (t) => s.onThreat(t, false),
      allClear: () => s.allClear(),
    };
    return s;
  },
});

/** A place phrase → LOCAL x/z (null = not found). */
function placeOf(ctx: GameContext, words: string[]): { x: number; z: number; name: string } | null {
  if (!words.length || words[0] === 'here') {
    const h = ctx.control.handoff();
    return { x: h.position.x, z: h.position.z, name: 'here' };
  }
  const t = ctx.commands.findTarget(words);
  if (!t) return null;
  return { x: t.x - ctx.origin.offset.x, z: t.z - ctx.origin.offset.z, name: t.name };
}

/** The crosshair / view point ~250 m ahead (god items). */
function ahead(ctx: GameContext, d = 250): { x: number; z: number } {
  const h = ctx.control.handoff();
  const cam = ctx.engine.camera;
  const f = new THREE.Vector3();
  cam.getWorldDirection(f);
  f.y = 0;
  if (f.lengthSq() < 1e-4) f.set(Math.sin(h.yaw), 0, Math.cos(h.yaw));
  f.normalize();
  return { x: h.position.x + f.x * d, z: h.position.z + f.z * d };
}

registerGodItem({
  id: 'exodus.evacuate', tab: 'world', section: 'Exodus', label: 'Evacuate', icon: '🚨', feature: NAME, kind: 'button',
  command: 'exodus', onPress: () => void sys?.evacuate(),
});
registerGodItem({
  id: 'exodus.here', tab: 'world', section: 'Exodus', label: 'Evacuate here', icon: '📣', feature: NAME, kind: 'button',
  command: 'exodus here', onPress: () => void sys?.evacuate('here'),
});
registerGodItem({
  id: 'exodus.jam', tab: 'world', section: 'Exodus', label: 'Traffic jam here', icon: '🚗', feature: NAME, kind: 'button',
  command: 'exodus jam here 3', onPress: () => {
    if (!sys) return;
    const c = (sys as unknown as { ctx: GameContext }).ctx;
    const a = ahead(c, 120);
    const r = sys.jamAt(a.x, a.z, 3000, 'both');
    c.events.emit('toast', { text: r.startsWith('error') ? r.slice(7) : `🚗 ${r.replace('exodus jam: ', '')}`, ms: 2600 });
  },
});
registerGodItem({
  id: 'exodus.auto', tab: 'world', section: 'Exodus', label: 'Auto-evacuate', icon: '🛰️', feature: NAME, kind: 'toggle',
  command: 'exodus auto on', get: () => EX.autoEvacuate, set: (v) => void (EX.autoEvacuate = !!v),
});
registerGodItem({
  id: 'exodus.clear', tab: 'world', section: 'Exodus', label: 'All clear', icon: '✅', feature: NAME, kind: 'button',
  command: 'exodus clear', onPress: () => void sys?.allClear(),
});

registerCodex({
  id: 'exodus', title: 'Exodus', category: 'World', feature: NAME,
  pitch: 'Sound the sirens: the city runs, and the highway out becomes a 5 km wall of cars.',
  controls: {
    pc: 'Tab ▸ World ▸ Exodus: Evacuate / Evacuate here / Traffic jam here / Auto-evacuate / All clear',
    pad: 'GOD ▸ World ▸ Exodus',
    phone: '☰ GOD ▸ World ▸ Exodus · the 🚨 EXODUS chip = director cam on the crowd',
  },
  tryIt: 'exodus city; wait 30; teleport highway exit',
});

const DOC =
  'exodus [city|town|here [radius]] · exodus jam [here|<place>] [km] [one|both] · exodus threat <place> [eta] · exodus laststand · exodus clear · exodus auto on|off · ' +
  'T8-N06 Exodus: air-raid sirens, people pour out of the buildings and run to the exits along a flow field, buses leave, rooftop groups wave at helicopters, ' +
  'and the roads out fill with a 1–5 km instanced traffic jam (breathing stop-and-go, horns, hazards). Touching it promotes real cars: pile-ups, alarm waves, glass, fires. ' +
  'Threats (meteors, eruptions, nukes, tornadoes, kaiju, UFO…) evacuate the zone away from them when Auto-evacuate is on; 10 s before a known impact the nearest people turn and film it (the last stand). ' +
  'No argument = the state.';

registerAgentCommand(
  'exodus',
  (args, _raw, ctx) => {
    const s = sys;
    if (!s) return 'error: the exodus feature is off';
    const a = args.map((x) => x.toLowerCase());
    const w = a[0] ?? '';
    if (w === '' || w === 'status' || w === 'state') return `exodus: ${JSON.stringify(s.state())}`;
    if (w === 'city' || w === 'town') return s.evacuate(w);
    if (w === 'here') {
      const r = Number(a[1]);
      return s.evacuate('here', Number.isFinite(r) && r > 0 ? r : undefined);
    }
    if (w === 'clear' || w === 'allclear' || w === 'off') return s.allClear();
    if (w === 'laststand' || w === 'last') return s.forceLastStand();
    if (w === 'auto') {
      const v = a[1];
      EX.autoEvacuate = v === 'off' || v === 'false' || v === '0' ? false : v === 'on' || v === 'true' || v === '1' ? true : !EX.autoEvacuate;
      return `exodus: auto-evacuate ${EX.autoEvacuate ? 'on (threats evacuate the zone)' : 'off'}`;
    }
    if (w === 'jam') {
      let rest = args.slice(1);
      let km = 3;
      let dirs: 'one' | 'both' = 'both';
      const tail = rest.map((x) => x.toLowerCase());
      while (tail.length) {
        const last = tail[tail.length - 1];
        if (last === 'one' || last === 'both') dirs = last;
        else if (Number.isFinite(Number(last.replace(/km$/, '')))) km = Number(last.replace(/km$/, ''));
        else break;
        tail.pop();
        rest = rest.slice(0, tail.length);
      }
      const p = placeOf(ctx, rest);
      if (!p) return `error: no place "${rest.join(' ')}"`;
      return s.jamAt(p.x, p.z, Math.max(0.2, Math.min(5, km)) * 1000, dirs);
    }
    if (w === 'threat') {
      let rest = args.slice(1);
      let eta: number | undefined;
      const last = rest[rest.length - 1];
      if (last !== undefined && Number.isFinite(Number(last))) {
        eta = Number(last);
        rest = rest.slice(0, -1);
      }
      if (rest[rest.length - 1]?.toLowerCase() === 'in') rest = rest.slice(0, -1);
      const p = placeOf(ctx, rest);
      if (!p) return `error: no place "${rest.join(' ')}"`;
      return s.onThreat({ x: p.x, z: p.z, radius: 1500, eta, kind: 'threat' }, false);
    }
    return `error: ${DOC}`;
  },
  DOC,
  { feature: NAME, aliases: ['evacuate'] },
);

registerAgentState(NAME, () => (sys ? sys.state() : { off: true }));
