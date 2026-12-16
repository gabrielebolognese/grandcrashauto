import type { GameContext } from '../../game/contracts';
import { FRONT_HW, HOOD_HW, Mounts, PRESET_INFO, REAR_HW, ROOF_HW } from './Mounts';
import { MOUNT_PRESETS, type MountPreset, type MountSlot } from './types';

const SLOTS: MountSlot[] = ['roof', 'hood', 'rear', 'front', 'deck', 'hubs', 'armour', 'auto'];

function describe(m: Mounts): string {
  const L = m.loadout;
  const parts = [
    `roof ${L.roof}${L.roof === 'turret' && L.auto ? ' (auto)' : ''}`,
    `hood ${L.hood}`,
    `rear ${L.rear}`,
    `front ${L.front}`,
    ...(L.deck !== 'none' ? [`deck ${L.deck}`] : []),
    `hubs ${L.hubs ? 'spikes' : 'none'}`,
    `armour ${L.armour ? 'on' : 'off'}`,
  ];
  return `${m.currentKey}: ${parts.join(' · ')}`;
}

/** `mount …` (the video maker's verbs). */
export function mountCommand(ctx: GameContext, m: Mounts, args: string[]): string {
  const a = (args[0] ?? 'list').toLowerCase();
  if (a === 'list' || a === 'info' || a === 'help') {
    const presets = MOUNT_PRESETS.map((p) => `${p} (${PRESET_INFO[p]})`).join(' · ');
    return `${describe(m)}\nslots: roof ${ROOF_HW.join('|')} · hood ${HOOD_HW.join('|')} · rear ${REAR_HW.join('|')} · front ${FRONT_HW.join('|')} · deck turret|none (a semi's trailer roof) · hubs on|off · armour on|off · auto on|off\npresets: ${presets}`;
  }
  if (a === 'stats' || a === 'state') return JSON.stringify(m.info());
  // slice C: armed AI vehicles
  if (a === 'ai' || a === 'chase' || a === 'chasers') {
    const words = args.slice(1).map((x) => x.toLowerCase());
    if (a === 'ai' && (words[0] === 'clear' || words[0] === 'none' || words[0] === 'off')) return `${m.carriers.clear()} AI vehicles disarmed`;
    const preset = (words.find((x) => (MOUNT_PRESETS as readonly string[]).includes(x) || x === 'mixed') ?? 'mixed') as MountPreset | 'mixed';
    const nw = words.find((x) => /^x?\d+$/.test(x));
    const n = Math.max(1, Math.min(10, nw ? parseInt(nw.replace('x', ''), 10) : 3));
    if (a === 'ai') {
      const chase = words.includes('chase');
      const k = m.carriers.armNearby(preset, n, chase);
      return k ? `${k} nearby vehicles armed (${preset})${chase ? ', hunting you' : ''}` : 'error: no fleet vehicle within 160 m (fleet spawn sedan x3 ahead 40 first)';
    }
    const def = words.find((x) => x !== preset && !/^x?\d+$/.test(x) && x !== 'mixed');
    const k = m.carriers.spawnChase(preset, n, def);
    return k ? `${k} armed chasers (${preset}) spawned behind you: drive!` : 'error: no chasers spawned (fleet not ready?)';
  }
  if (a === 'clear' || a === 'off' || a === 'none') {
    m.clear();
    return `mounts cleared · ${describe(m)}`;
  }
  if (a === 'preset') {
    const p = (args[1] ?? '').toLowerCase() as MountPreset;
    if (!MOUNT_PRESETS.includes(p)) return `error: mount preset ${MOUNT_PRESETS.join('|')}`;
    m.preset(p);
    return `${p} bolted on (${PRESET_INFO[p]}) · ${describe(m)} · weapons: ${(m.info().weapons as string[]).join(', ') || 'passive'}`;
  }
  if ((MOUNT_PRESETS as readonly string[]).includes(a)) return mountCommand(ctx, m, ['preset', a]);
  // mount set <slot> <value> · mount <slot> <value>
  const slot = (a === 'set' ? args[1] : a)?.toLowerCase() as MountSlot | undefined;
  const value = (a === 'set' ? args[2] : args[1]) ?? 'on';
  if (!slot || !SLOTS.includes(slot)) return `error: mount list | preset <${MOUNT_PRESETS.join('|')}> | set <${SLOTS.join('|')}> <hardware> | ai <preset|mixed|clear> [n] [chase] | chase [preset|mixed] [n] [def] | clear | stats`;
  if (!m.set(slot, value)) return `error: mount set ${slot} ${slot === 'roof' ? ROOF_HW.join('|') : slot === 'hood' ? HOOD_HW.join('|') : slot === 'rear' ? REAR_HW.join('|') : slot === 'front' ? FRONT_HW.join('|') : slot === 'deck' ? 'turret|none' : 'on|off'}`;
  return `${describe(m)} · weapons: ${(m.info().weapons as string[]).join(', ') || 'passive'}`;
}

/** G14 bookmark: the commands that rebuild the driven vehicle's loadout ('' = nothing on it). */
export function mountBookmark(m: Mounts): string {
  const L = m.loadout;
  const out: string[] = [];
  if (L.roof !== 'none') out.push(`mount set roof ${L.roof}`);
  if (L.hood !== 'none') out.push(`mount set hood ${L.hood}`);
  if (L.rear !== 'none') out.push(`mount set rear ${L.rear}`);
  if (L.front !== 'none') out.push(`mount set front ${L.front}`);
  if (L.deck !== 'none') out.push(`mount set deck ${L.deck}`);
  if (L.hubs && L.front !== 'spikes') out.push('mount set hubs on');
  if (L.armour) out.push('mount set armour on');
  if (L.auto && L.roof === 'turret') out.push('mount set auto on');
  return out.length ? `mount clear; ${out.join('; ')}` : '';
}
