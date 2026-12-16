import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerAgentCommand } from '../../game/registry';
import { PHYS } from './config';
import { fmtScale } from './items';
import { EARTH, findPreset, PRESETS } from './presets';
import type { PhysicsSliders } from './PhysicsSliders';
import type { SliderKey, SliderValues } from './types';

/**
 * G09 · video-maker commands: `physics …` (values, presets) and `gravityzone …` (bubbles). Words are lowercased by the
 * command language. Commands ease like the menu presets unless `now` is given; `quiet` = no toast.
 */

const NAME = 'physicsSliders';

const KEY_WORDS: Record<string, SliderKey> = {
  gravity: 'gravity', g: 'gravity', grav: 'gravity',
  time: 'time', t: 'time', speed: 'time', timescale: 'time',
  explosion: 'explosion', explosions: 'explosion', power: 'explosion', boom: 'explosion', blast: 'explosion',
  floppy: 'floppy', floppiness: 'floppy', ragdoll: 'floppy', ragdolls: 'floppy', flop: 'floppy',
  debris: 'debris', life: 'debris', lifetime: 'debris',
  chaos: 'chaos', rate: 'chaos',
  bounce: 'bounce', bouncy: 'bounce', restitution: 'bounce',
};

const _p = new THREE.Vector3();

function num(w: string | undefined): number {
  if (w === undefined) return NaN;
  return Number(w.replace(/^[x×]/, '').replace(',', '.').replace('−', '-'));
}

function physicsCmd(args: string[], ctx: GameContext, sys: PhysicsSliders | null): string {
  if (args[0] === 'stats') return ctx.physicsBudget.report(); // T1 hook (Z05): "physics stats" = the physics budget's counters
  if (!sys) return 'error: physics sliders are off (?no=physicsSliders)';
  const quiet = args.includes('quiet');
  const now = args.includes('now');
  const a = args.filter((w) => w !== 'quiet' && w !== 'now');
  const sub = a[0] ?? '';
  const toast = (text: string): void => {
    if (!quiet) ctx.events.emit('toast', { text, ms: 3000 });
  };
  if (!sub || sub === 'status' || sub === 'state' || sub === 'show') return sys.summary();
  if (sub === 'json') return JSON.stringify(sys.json());
  if (sub === 'presets' || sub === 'list') return PRESETS.map((p) => `${p.icon} ${p.id} (${p.name}): ${p.blurb}`).join('\n');
  if (sub === 'reset' || sub === 'earth' || sub === 'default') {
    sys.resetEarth(quiet);
    toast('🌍 Earth: every physics value back to stock');
    return 'physics: Earth (every boot value, zones off)';
  }
  if (sub === 'preset' || (!KEY_WORDS[sub] && sub !== 'set' && findPreset(sub))) {
    const q = sub === 'preset' ? a.slice(1).join(' ') : a.join(' ');
    const P = findPreset(q);
    if (!P) return `error: physics preset ${PRESETS.map((p) => p.id).join('|')}`;
    if (P.id === 'earth') sys.resetEarth(quiet);
    else sys.preset(P.id, quiet);
    toast(`${P.icon} ${P.name}: ${P.blurb}`);
    return `physics preset ${P.id}: ${P.blurb}`;
  }
  // physics set gravity 0.5 time 0.8 … / physics gravity 0.17 [explosion 2 …]
  const words = sub === 'set' ? a.slice(1) : a;
  const patch: Partial<SliderValues> = {};
  const done: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const k = KEY_WORDS[words[i]];
    if (!k) return `error: unknown physics value "${words[i]}" (gravity time explosion floppy debris chaos bounce, or a preset: ${PRESETS.map((p) => p.id).join(' ')})`;
    const w = words[i + 1];
    let v: number;
    if (w === undefined) return `physics ${k} ${r2(sys.goal[k])}`;
    if (w === 'off' || w === 'earth' || w === 'default' || w === 'reset' || w === 'stock') v = EARTH[k];
    else if (k === 'bounce' && w === 'on') v = 0.85;
    else v = num(w);
    if (!Number.isFinite(v)) return `error: physics ${k} <number> (${rangeText(k)})`;
    patch[k] = v;
    i++;
  }
  sys.set(patch, !now);
  for (const k of Object.keys(patch) as SliderKey[]) done.push(`${k} ${r2(sys.goal[k])}`);
  if (done.length) toast(`⚙️ Physics: ${done.join(' · ')}`);
  return `physics ${done.join(' · ')}${clampNote(patch, sys)}`;
}

function rangeText(k: SliderKey): string {
  const r = PHYS.ranges[k];
  return r ? `${r.min}–${r.max}` : '';
}

function clampNote(patch: Partial<SliderValues>, sys: PhysicsSliders): string {
  const notes: string[] = [];
  for (const k of Object.keys(patch) as SliderKey[]) {
    const want = Number(patch[k]);
    if (Math.abs(want - sys.goal[k]) > 1e-6) notes.push(`${k} clamped to ${rangeText(k)}`);
  }
  if (patch.gravity !== undefined && Number(patch.gravity) < PHYS.ranges.gravity.min) notes.push('use a gravity zone for less than 0.17 g');
  return notes.length ? ` (${notes.join('; ')})` : '';
}

/** `gravityzone <here|crosshair|ahead N|at X Z|place…> [scale S] [radius R] [for T] [dome on|off]` · `gravityzone off [id]` · `list`. */
function zoneCmd(args: string[], ctx: GameContext, sys: PhysicsSliders | null): string {
  if (!sys) return 'error: physics sliders are off (?no=physicsSliders)';
  const quiet = args.includes('quiet');
  const a = args.filter((w) => w !== 'quiet');
  const sub = a[0] ?? '';
  if (sub === 'off' || sub === 'clear' || sub === 'stop' || sub === 'none') {
    const id = Number(a[1]);
    if (Number.isFinite(id) && a[1] !== undefined) {
      sys.removeZone(id);
      return `gravity zone ${id} off`;
    }
    const n = sys.zoneCount;
    sys.clearZones();
    return `${n} gravity zone${n === 1 ? '' : 's'} off (every gravity scale restored)`;
  }
  if (sub === 'list' || sub === 'status') {
    const l = sys.zones;
    if (!l.length) return 'no gravity zones';
    return l.map((z) => `#${z.id} ×${fmtScale(z.scale)} r ${z.radius} m at ${z.ax} ${z.az} (y ${z.ay}) · ${z.bodies} bodies · ${z.left === Infinity ? 'until off' : `${z.left} s left`} · ${z.source}`).join('\n');
  }
  let scale = 0.17;
  let radius = PHYS.zone.radius;
  let seconds = PHYS.zone.seconds > 0 ? PHYS.zone.seconds : 0;
  let dome: boolean | undefined;
  const where: string[] = [];
  for (let i = 0; i < a.length; i++) {
    const w = a[i];
    if (w === 'scale' || w === 'x' || w === 'g' || w === 'gravity') {
      scale = num(a[++i]);
      continue;
    }
    if (/^[x×]-?[\d.]+$/.test(w)) {
      scale = num(w);
      continue;
    }
    if (w === 'radius' || w === 'r' || w === 'size') {
      radius = num(a[++i]);
      continue;
    }
    if (w === 'for' || w === 'seconds' || w === 'time') {
      seconds = num((a[++i] ?? '').replace(/s$/, ''));
      continue;
    }
    if (w === 'dome') {
      dome = a[i + 1] !== 'off';
      if (a[i + 1] === 'on' || a[i + 1] === 'off') i++;
      continue;
    }
    where.push(w);
  }
  if (!Number.isFinite(scale)) return 'error: gravityzone … scale <number> (0.17 Moon, 0 zero-g, -0.1 reversed, 3 crushing)';
  if (!Number.isFinite(radius) || radius <= 0) return 'error: gravityzone … radius <m>';
  if (!Number.isFinite(seconds) || seconds < 0) seconds = 0;
  const at = resolveWhere(where, ctx, sys, _p);
  if (typeof at === 'string') return at;
  const id = sys.gravityZone(_p, radius, scale, seconds > 0 ? seconds : undefined, { source: 'command', dome });
  const text = `🫧 Gravity ×${fmtScale(scale)} · ${Math.round(radius)} m bubble ${at}${seconds > 0 ? ` for ${seconds} s` : ''}`;
  if (!quiet) ctx.events.emit('toast', { text, ms: 2600 });
  const off = ctx.origin.offset;
  return `gravity zone #${id}: ×${scale}, r ${Math.round(radius)} m at ${Math.round(_p.x + off.x)} ${Math.round(_p.z + off.z)} (ABSOLUTE) ${at}${seconds > 0 ? `, ${seconds} s` : ', until gravityzone off'}`;
}

/** LOCAL point → out; returns the words for the report, or 'error: …'. */
function resolveWhere(words: string[], ctx: GameContext, sys: PhysicsSliders, out: THREE.Vector3): string {
  const w0 = words[0] ?? 'crosshair';
  const ground = (x: number, z: number): number => {
    try {
      const g = ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  };
  if (w0 === 'crosshair' || w0 === 'aim' || w0 === 'there') {
    return sys.crosshair(out) ? 'at the crosshair' : 'ahead (nothing under the crosshair)';
  }
  if (w0 === 'here' || w0 === 'me' || w0 === 'player') {
    const h = ctx.control.handoff();
    out.copy(h.position);
    if (h.grounded || h.agl < 3) out.y = ground(out.x, out.z);
    return 'here';
  }
  if (w0 === 'ahead' || w0 === 'front') {
    const d = Number.isFinite(num(words[1])) ? num(words[1]) : 60;
    const h = ctx.control.handoff();
    out.set(h.position.x + Math.sin(h.yaw) * d, 0, h.position.z + Math.cos(h.yaw) * d);
    out.y = ground(out.x, out.z);
    return `${Math.round(d)} m ahead`;
  }
  const off = ctx.origin.offset;
  const nums = (w0 === 'at' ? words.slice(1) : words).map(num);
  if (nums.length >= 2 && Number.isFinite(nums[0]) && Number.isFinite(nums[1])) {
    out.set(nums[0] - off.x, 0, nums[1] - off.z);
    out.y = ground(out.x, out.z);
    return `at ${Math.round(nums[0])} ${Math.round(nums[1])}`;
  }
  let t: { x: number; z: number; name: string } | null = null;
  try {
    t = ctx.commands.findTarget(w0 === 'at' ? words.slice(1) : words);
  } catch {
    t = null;
  }
  if (!t) return `error: gravityzone here|crosshair|ahead N|at X Z|<place> [scale S] [radius R] [for T] ("${words.join(' ')}" is no place I know)`;
  out.set(t.x - off.x, 0, t.z - off.z);
  out.y = ground(out.x, out.z);
  return `at ${t.name}`;
}

const r2 = (v: number): number => Math.round(v * 100) / 100;

export function registerPhysicsCommands(get: () => PhysicsSliders | null, ctxOf: () => GameContext | null): void {
  registerAgentCommand(
    'physics',
    (args, _raw, ctx) => physicsCmd(args, ctxOf() ?? ctx, get()),
    `physics [status|json|presets] · physics gravity 0.17 · physics time 0.6 · physics explosion 2.5 · physics floppy 1 · physics debris 30 · physics chaos 2 · physics bounce 0.85|off · physics set gravity 0.5 explosion 2 … · physics preset ${PRESETS.map((p) => p.id).join('|')} (or physics moon) · physics earth · add "now" to skip the 0.6 s ease, "quiet" for no toast. Values persist (end scenes with physics preset earth)`,
    { feature: NAME, aliases: ['phys'] },
  );
  registerAgentCommand(
    'gravityzone',
    (args, _raw, ctx) => zoneCmd(args, ctxOf() ?? ctx, get()),
    'gravityzone [here|crosshair|ahead N|at X Z|<place>] [scale 0.17|0|-0.1|3] [radius 150] [for 20] [dome on|off] · gravityzone off [id] · gravityzone list · a bubble of scaled gravity: bodies, people and debris inside float (0.17), drift (0), rise (-0.1) or slam down (3); off = everything comes back down at once. Max 4 zones, they end on reset',
    { feature: NAME, aliases: ['gzone', 'gravzone'] },
  );
}
