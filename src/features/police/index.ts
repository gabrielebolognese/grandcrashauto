/**
 * R06 · Police & emergency. Cause chaos and the city answers: sirens, light bars, cruisers that PIT you, roadblocks
 * made to be smashed, a helicopter spotlight at night; after a big crash fire trucks and ambulances race in, park
 * around the wreck and hose it down. Nobody arrests you. Feature `police` (ctx.features.police: PoliceApi).
 */
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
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

registerAgentState(NAME, () => sys?.json() ?? null);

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
