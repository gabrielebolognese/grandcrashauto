/**
 * R06 · Police & emergency. Cause chaos and the city answers: sirens, light bars, cruisers that PIT you, roadblocks
 * made to be smashed, a helicopter spotlight at night; after a big crash fire trucks and ambulances race in, park
 * around the wreck and hose it down. Nobody arrests you. Feature `police` (ctx.features.police: PoliceApi).
 */
import { registerFeature } from '../../game/features';
import * as THREE from 'three';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerSpawnable, type SpawnHandle } from '../../game/registry';
import { POLICE, type PoliceMode } from './config';
import { PoliceSystem } from './PoliceSystem';
import './types';

const NAME = 'police';
let sys: PoliceSystem | null = null;

registerFeature({
  name: NAME,
  ids: ['R06'],
  slot: 'preVehicle',
  order: 5,
  create: (ctx) => {
    sys = new PoliceSystem(ctx);
    ctx.features.police = sys;
    return sys;
  },
});

const MODES: { value: PoliceMode; label: string }[] = [
  { value: 'off', label: 'Off' },
  { value: 'on', label: 'On (chaos raises the heat)' },
  { value: 'max', label: 'Always max' },
];

registerGodItem({
  id: 'police.mode', tab: 'world', section: 'Police', label: 'Police', icon: '🚓', feature: NAME, kind: 'choice',
  options: MODES, get: () => sys?.mode ?? (POLICE.mode as string), set: (v) => sys?.setMode(String(v) as PoliceMode), command: 'police on',
});
registerGodItem({
  id: 'police.wanted', tab: 'world', section: 'Police', label: 'Wanted level', icon: '🚨', feature: NAME, kind: 'slider',
  min: 0, max: 5, step: 1, get: () => sys?.heat ?? 0, set: (v) => sys?.setHeat(Number(v) || 0), command: 'wanted 3',
});

function policeCmd(args: string[]): string {
  const s = sys;
  if (!s) return 'error: police not running';
  const a = args[0] ?? 'status';
  if (a === 'on' || a === 'off' || a === 'max') {
    s.setMode(a);
    return `police ${a} · heat ${s.heat}`;
  }
  if (a === 'clear') {
    s.heli?.off();
    s.news?.off();
    s.newsT = 0;
    s.blocks.clear();
    s.squad.clear();
    s.setHeat(0);
    return 'police: every unit sent home, heat 0';
  }
  if (a === 'status' || a === 'state') return JSON.stringify(s.json());
  return 'error: police on|off|max|clear|status';
}

registerAgentCommand('police', (args) => policeCmd(args),
  'police on|off|max|clear|status — R06 police: on = chaos raises the wanted level (crashes into traffic, knocked people, blasts, Y13 damage), max = always heat 5, clear = units home + heat 0',
  { feature: NAME });
registerAgentCommand('wanted', (args) => {
  if (!sys) return 'error: police not running';
  const n = Math.max(0, Math.min(5, Math.round(Number(args[0] ?? 3))));
  if (!Number.isFinite(n)) return 'error: wanted 0..5';
  sys.setHeat(n);
  return `wanted level ${n} (held ${POLICE.heat.holdS} s, then decays without new chaos)`;
}, 'wanted 0..5 — set the R06 heat (1 cruiser following · 2 three cruisers + PIT · 3 + roadblocks · 4 + tactical vans + helicopter · 5 + armoured ram truck)', { feature: NAME, aliases: ['heat'] });

registerAgentCommand('roadblock', (args) => {
  if (!sys) return 'error: police not running';
  const i = args.indexOf('ahead');
  const n = i >= 0 ? Number(args[i + 1]) : Number(args[0]);
  return sys.roadblock(Number.isFinite(n) && n > 0 ? Math.max(60, Math.min(1500, n)) : undefined);
}, 'roadblock [ahead N] — R06: police cars across the road at 35°, striped barriers and a cone taper N m ahead on your route (default 300–600 by speed). Smash through it', { feature: NAME });

const _at = new THREE.Vector3();
registerAgentCommand('emergency', (args, _raw, ctx) => {
  if (!sys) return 'error: police not running';
  let what: 'all' | 'fire' | 'ambulance' = 'all';
  const w = args.filter((x) => {
    if (x === 'fire' || x === 'firetruck') what = 'fire';
    else if (x === 'ambulance') what = 'ambulance';
    else return true;
    return false;
  });
  const P = sys.P;
  if (w[0] === 'at' && w.length > 1) {
    const t = ctx.commands.findTarget(w.slice(1));
    if (!t) return `error: unknown place "${w.slice(1).join(' ')}"`;
    const o = ctx.origin.offset;
    _at.set(t.x - o.x, 0, t.z - o.z);
    _at.y = ctx.world.groundHeightAt(_at.x, _at.z);
  } else if (w[0] === 'ahead') {
    const d = Number(w[1]) || 60;
    _at.copy(P.pos).addScaledVector(P.fwd, d);
    _at.y = ctx.world.groundHeightAt(_at.x, _at.z);
  } else _at.copy(P.pos);
  return sys.dispatch(_at, what);
}, 'emergency [here | ahead N | at <place>] [fire|ambulance] — R06: fire truck + ambulance + cruiser race in with sirens, park in a 25–40 m ring, crews step out, firefighters hose the fires out (8 s per spot). Auto after huge blasts, plane crashes and pileups of 6+', { feature: NAME });

registerAgentCommand('newschopper', (args) => {
  if (!sys) return 'error: police not running';
  if (args[0] === 'off') {
    sys.newsT = 0;
    sys.news?.dismiss();
    return 'news chopper: leaving';
  }
  sys.newsAt(args[0] === 'here' || !args.length ? null : sys.P.pos, 120);
  return 'news chopper: on its way, circling you 300 m out for 2 min (its camera: gca.json().features.police.newsCam)';
}, 'newschopper [here|off] — R06: a news helicopter circles you 300 m out at 140 m for 2 min (auto at heat ≥ 3 and after big crashes). Shoot it down if you like', { feature: NAME });

registerAgentState(NAME, () => sys?.json() ?? null);

function respondHandle(u: { v: { alive: boolean; dead: boolean; position: THREE.Vector3; despawn(): void } } | null): SpawnHandle | null {
  if (!u) return null;
  return {
    get alive() {
      return u.v.alive && !u.v.dead;
    },
    get position() {
      return u.v.alive ? u.v.position : null;
    },
    despawn: () => u.v.despawn(),
  };
}
const _sp = new THREE.Vector3();
registerSpawnable({
  id: 'police.roadblock', name: 'Roadblock', icon: '🚧', group: 'Traffic', feature: NAME, cost: { bodies: 17, draws: 0 }, footprint: 14,
  spawn: (at) => {
    if (!sys) return null;
    const r = sys.blocks.at(at.position);
    if (r.startsWith('error')) return null;
    _sp.copy(at.position);
    return { alive: true, position: _sp, despawn: () => sys?.blocks.clear() };
  },
});
registerSpawnable({
  id: 'police.firetruck', name: 'Fire truck (responding)', icon: '🚒', group: 'Traffic', feature: NAME, cost: { bodies: 1, draws: 0 }, footprint: 40,
  spawn: (at) => {
    if (!sys || sys.dispatch(at.position, 'fire').startsWith('error')) return null;
    return respondHandle(sys.rescue.scenes[sys.rescue.scenes.length - 1]?.units[0] ?? null);
  },
});
registerSpawnable({
  id: 'police.ambulance', name: 'Ambulance (responding)', icon: '🚑', group: 'Traffic', feature: NAME, cost: { bodies: 1, draws: 0 }, footprint: 40,
  spawn: (at) => {
    if (!sys || sys.dispatch(at.position, 'ambulance').startsWith('error')) return null;
    return respondHandle(sys.rescue.scenes[sys.rescue.scenes.length - 1]?.units[0] ?? null);
  },
});
registerGodItem({
  id: 'police.roadblock', tab: 'world', section: 'Police', label: 'Roadblock ahead', icon: '🚧', feature: NAME, kind: 'button',
  onPress: () => void sys?.roadblock(), command: 'roadblock',
});
registerGodItem({
  id: 'police.emergency', tab: 'world', section: 'Police', label: 'Call fire & rescue here', icon: '🚒', feature: NAME, kind: 'button',
  onPress: () => void (sys && sys.dispatch(sys.P.pos, 'all')), command: 'emergency here',
});

registerCodex({
  id: 'R06', title: 'Police & emergency', category: 'World', feature: NAME,
  pitch: 'Make a mess and the sirens come, just to crash with you. Cruisers PIT your rear wheel, roadblocks wait across the road, a helicopter spotlight finds you at night; fire trucks and ambulances race to big crashes and hose them down. Nobody arrests you.',
  controls: {
    pc: 'Automatic while Police is on (Tab → World → Police: off / on / always max, Wanted level slider). Lose them: break line of sight for 20 s or let the heat decay. Tab → Spawn → Traffic → Roadblock / Fire truck / Ambulance',
    pad: 'GOD → World → Police · GOD → Spawn → Traffic',
    phone: '☰ → World → Police · ☰ → Spawn → Traffic · the 5 siren dots under the top bar = your wanted level',
  },
  tryIt: 'night; teleport downtown; become fleet.muscle2; wanted 3',
});
