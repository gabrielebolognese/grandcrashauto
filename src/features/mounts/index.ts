/**
 * V08 · Vehicle weapon mounts (T6): missile pods, a rotating roof turret, twin hood guns, a rear mine dropper, a ram
 * plough or spike bar, hub spikes and armour plates on anything that drives. Slot postCamera order 8: after X01 (0,
 * this frame's host + aim), X02 (6, its rack), X04 (7, mines). See docs/part4/V08.md and Mounts.ts.
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerBookmarkPart, registerCodex, registerGodItem } from '../../game/registry';
import { mountBookmark, mountCommand } from './agent';
import { Mounts, PRESET_INFO } from './Mounts';
import { MOUNT_PRESETS, type MountPreset, type MountSlot } from './types';
import './types';

export type { IMounts, MountLoadout, MountFrame, MountPreset } from './types';

const NAME = 'mounts';
let sys: Mounts | null = null;
let gctx: GameContext | null = null;

registerFeature({
  name: NAME,
  ids: ['V08'],
  slot: 'postCamera',
  order: 8,
  create: (ctx: GameContext) => {
    sys = new Mounts(ctx);
    gctx = ctx;
    ctx.features.mounts = sys;
    return sys;
  },
});

registerAgentCommand(
  'mount',
  (args, _raw, ctx) => (sys ? mountCommand(ctx, sys, args) : 'error: mounts not ready'),
  'mount [list | preset interceptor|wasteland|artillery|sentinel | set roof pod|turret|none | set hood guns|none | set rear mines|none | set front plough|spikes|none | set deck turret|none | set hubs|armour|auto on|off | ai <preset|mixed|clear> [n] [chase] | chase [preset|mixed] [n] [def] | clear | stats] — bolt hardware on the vehicle you drive (each vehicle keeps its own loadout). `mount chase mixed 4` spawns 4 armed pursuers behind you (turrets, hood guns, missile pods, mine droppers, ploughs) that hunt you down and shoot from their visible hardware; `mount ai sentinel 3` arms the 3 nearest fleet vehicles (add chase to make them hunt). The mounted weapons become the car\'s weapon list: turret = minigun from the roof (auto = it tracks the nearest target, hold FIRE), hood guns = machine gun, pod = homing / salvo / bunker buster from the roof rack, rear mines = the Mine dropper (hold FIRE: a mine every 0.4 s; ALT sets them off). Plough: cars you hit ride up the wedge and somersault over you; spikes / hub spikes burst the tyres they touch; armour: +300 kg, hp × 2, glass shrugs off small hits. Example: mount preset wasteland',
  { feature: NAME, aliases: ['mounts', 'v08'] },
);

registerAgentState(NAME, () => sys?.info() ?? null);
registerBookmarkPart(NAME, () => (sys ? mountBookmark(sys) : ''));

registerCodex({
  id: 'V08',
  title: 'Vehicle weapon mounts',
  pitch: 'Missile pods, a turret, guns, a mine dropper and a ram plough on anything that drives.',
  category: 'Weapons',
  feature: NAME,
  controls: {
    pc: 'Tab ▸ Weapons ▸ Vehicle mounts (or the garage\'s Weapons tab): pick a preset (Interceptor, Wasteland, Artillery, Sentinel) or hardware per slot; "Armed chasers" sends 4 armed pursuers after you. Then J / left mouse fires, I / right mouse = alt (lock, detonate the mines), mouse wheel or [ ] cycles the mounted weapons, hold Z for the wheel. Picking the Mine dropper folds a hatch out of any car\'s bumper. The plough, spikes and armour work by themselves: ram things.',
    pad: 'GOD ▸ Weapons ▸ Vehicle mounts · FIRE / ALT / WHEEL',
    phone: '☰ ▸ Weapons ▸ Vehicle mounts · FIRE (hold = auto, the dropper lays a trail) · ALT · the WEAPON chip cycles (it counts your mines out)',
  },
  actions: ['weapon.fire', 'weapon.alt', 'weapon.next'],
  tryIt: 'car; teleport highway; mount preset wasteland; fleet spawn sedan x6 ahead 60; gas 6',
});

// ── god menu: Weapons ▸ Vehicle mounts ──
const SECTION = 'Vehicle mounts';
const toast = (text: string) => gctx?.events.emit('toast', { text, ms: 2200 });
registerGodItem({
  id: 'mounts.preset', tab: 'weapons', section: SECTION, label: 'Preset', icon: '🛠️', feature: NAME, kind: 'choice',
  options: [{ value: 'none', label: 'None' }, ...MOUNT_PRESETS.map((p) => ({ value: p, label: `${p[0].toUpperCase()}${p.slice(1)} · ${PRESET_INFO[p]}` }))],
  get: () => sys?.presetName() ?? 'none',
  set: (v) => {
    if (!sys) return;
    if (v === 'none') sys.clear();
    else if ((MOUNT_PRESETS as readonly string[]).includes(String(v))) {
      sys.preset(v as MountPreset);
      toast(`🛠️ ${String(v).toUpperCase()} bolted on`);
    }
  },
  command: 'mount preset wasteland',
});
const slotChoice = (slot: MountSlot, label: string, icon: string, opts: [string, string][], command: string) =>
  registerGodItem({
    id: `mounts.${slot}`, tab: 'weapons', section: SECTION, label, icon, feature: NAME, kind: 'choice',
    options: opts.map(([value, l]) => ({ value, label: l })),
    get: () => (sys ? String(sys.loadout[slot as 'roof']) : 'none'),
    set: (v) => sys?.set(slot, String(v)),
    command,
  });
slotChoice('roof', 'Roof', '🎯', [['none', 'Nothing'], ['pod', 'Missile pod'], ['turret', 'Rotating turret']], 'mount set roof turret');
slotChoice('hood', 'Hood', '🔫', [['none', 'Nothing'], ['guns', 'Twin guns']], 'mount set hood guns');
slotChoice('rear', 'Rear', '⭕', [['none', 'Nothing'], ['mines', 'Mine dropper']], 'mount set rear mines');
slotChoice('front', 'Front', '🛡️', [['none', 'Nothing'], ['plough', 'Ram plough'], ['spikes', 'Spike bar + hub spikes']], 'mount set front plough');
slotChoice('deck', 'Trailer deck (semis)', '🚛', [['none', 'Nothing'], ['turret', 'Deck turret']], 'mount set deck turret');
const slotToggle = (slot: 'hubs' | 'armour' | 'auto', label: string, icon: string, command: string) =>
  registerGodItem({
    id: `mounts.${slot}`, tab: 'weapons', section: SECTION, label, icon, feature: NAME, kind: 'toggle',
    get: () => !!sys?.loadout[slot],
    set: (v) => sys?.set(slot, !!v),
    command,
  });
slotToggle('hubs', 'Hub spikes (burst the tyres you touch)', '✴️', 'mount set hubs on');
slotToggle('armour', 'Armour plates (+300 kg, hp × 2)', '🛡️', 'mount set armour on');
slotToggle('auto', 'Turret auto-tracks the nearest target', '🤖', 'mount set auto on');
registerGodItem({
  id: 'mounts.chase', tab: 'weapons', section: SECTION, label: 'Armed chasers (4 behind you)', icon: '🚨', feature: NAME, kind: 'button',
  onPress: () => {
    const n = sys?.carriers.spawnChase('mixed', 4) ?? 0;
    toast(n ? `🚨 ${n} ARMED CHASERS behind you` : 'No chasers (fleet not ready)');
  },
  command: 'mount chase mixed 4',
});
registerGodItem({
  id: 'mounts.armai', tab: 'weapons', section: SECTION, label: 'Arm the traffic around me', icon: '🔫', feature: NAME, kind: 'button',
  onPress: () => {
    const n = sys?.carriers.armNearby('mixed', 5, true) ?? 0;
    toast(n ? `🔫 ${n} nearby cars armed and hunting you` : 'No vehicles nearby to arm');
  },
  command: 'mount ai mixed 5 chase',
});
registerGodItem({
  id: 'mounts.disarm', tab: 'weapons', section: SECTION, label: 'Disarm every AI vehicle', icon: '🕊️', feature: NAME, kind: 'button',
  onPress: () => sys?.carriers.clear(),
  command: 'mount ai clear',
});
registerGodItem({
  id: 'mounts.clear', tab: 'weapons', section: SECTION, label: 'Take everything off', icon: '🧹', feature: NAME, kind: 'button',
  onPress: () => sys?.clear(),
  command: 'mount clear',
});
