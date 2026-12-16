import type { GameContext } from '../../../game/contracts';
import { registry } from '../../../game/registry';
import { crowdCards } from '../../god-crowdbrush/godCards';
import { cloneCards } from '../../god-clones/godCards';
import { accentOf, hayOf, type BuildEnv, type Card, type TabLive } from '../model';

/**
 * G01 × G04 · Spawn tab: every registered spawnable (Z00 `registerSpawnable`) by group. The chips on top of the tab
 * (count · shape · where · motion) shape the command each card runs: `spawn <id> [xN] [line|grid|ring|scatter]
 * [crosshair|map|sky] [moving [toward]]` (G04's spawn: src/features/spawn). A "Spawned" group on top: ↻ the last
 * spawn again (U) and Clear spawned. The live banner counts what is alive against the cap.
 */

/** Test / demo spawnables sink to the bottom. */
const LATE = /^(demo|test|debug)$/i;

/** The command words of the Spawn tab's chips (count, shape, where, motion). */
export function spawnSuffix(count: string, where: string, form = 'auto', move = 'still'): string {
  const n = Math.max(1, Math.min(200, parseInt(count, 10) || 1));
  const w = where === 'sky' ? ' sky' : where === 'far' ? ' ahead 150' : where === 'crosshair' ? ' crosshair' : where === 'map' ? ' map' : '';
  const f = n > 1 && form !== 'auto' && /^(line|grid|ring|scatter)$/.test(form) ? ` ${form}` : '';
  const m = move === 'toward' ? ' moving toward' : move === 'moving' ? ' moving' : '';
  return `${n > 1 ? ` x${n}` : ''}${f}${w}${m}`;
}

export function spawnCards(env: BuildEnv): Card[] {
  const { ctx } = env;
  const out: Card[] = [];
  const suffix = () => spawnSuffix(env.opt('spCount'), env.opt('spWhere'), env.opt('spForm'), env.opt('spMove'));
  for (const d of registry.spawnables()) {
    const id = d.id;
    if (/\s/.test(id)) continue;
    const group = d.group || 'Other';
    const cost = d.cost ? [d.cost.bodies ? `${d.cost.bodies} bod${d.cost.bodies === 1 ? 'y' : 'ies'}` : '', d.cost.draws ? `${d.cost.draws} draws` : ''].filter(Boolean).join(', ') : '';
    const card: Card = {
      key: `spawn:${id}`,
      tab: 'spawn',
      id,
      group,
      groupRank: LATE.test(group) ? 99 : 10,
      icon: d.icon || '📦',
      name: d.name,
      hint: group,
      detail: `${d.name} · ${group}${d.footprint ? ` · ${Math.round(d.footprint * 2)} m wide` : ''}${cost ? ` · ${cost} each` : ''} · by ${d.feature}`,
      kind: 'go',
      feature: d.feature,
      hay: hayOf(d.name, id, group, 'spawn drop'),
      accent: accentOf(group),
      command: () => `spawn ${id}${suffix()}`,
      run: () => ctx.commands.run(card.command()),
    };
    out.push(card);
  }
  const sp = ctx.features.spawn;
  if (sp) {
    const last = sp.last;
    const again: Card = {
      key: 'spawn:again',
      tab: 'spawn',
      id: 'again',
      group: 'Spawned',
      groupRank: 1,
      rank: 1,
      icon: '↻',
      name: last ? `Again: ${registry.spawnable(last.query)?.name ?? last.query}` : 'Spawn again',
      hint: 'U · pad View + X · at the crosshair',
      detail: 'Repeats your last spawn (same thing, count, shape and motion) where the screen centre points. Outside the menu: U, pad View + X, or the ↻ AGAIN chip on phones.',
      kind: 'go',
      feature: 'spawn',
      hay: hayOf('again repeat last spawn u'),
      accent: '#5cc8d6',
      goLabel: 'Again',
      command: () => 'spawn again',
      run: () => sp.again(undefined, true),
    };
    const n = sp.alive;
    const clear: Card = {
      key: 'spawn:clear',
      tab: 'spawn',
      id: 'clear',
      group: 'Spawned',
      groupRank: 1,
      rank: 2,
      icon: '🧹',
      name: 'Clear spawned',
      hint: n ? `${n} alive · cap ${sp.cap}` : `nothing alive · cap ${sp.cap}`,
      detail: 'Removes everything you spawned (Reset never does). The oldest spawned thing also goes by itself when a new spawn would pass the cap.',
      kind: 'go',
      feature: 'spawn',
      hay: hayOf('clear despawn remove all spawned'),
      accent: '#ff7a6b',
      goLabel: 'Clear all',
      command: () => 'despawn all',
      run: () => ctx.commands.run('despawn all'),
    };
    out.push(again, clear);
  }
  // G05: the crowd brush + its one-tap scenes (its own group, near the top)
  for (const c of crowdCards(env)) out.push(c);
  // Y12: the clone army's options + finale / dismiss (same group as its two spawnables)
  for (const c of cloneCards(env)) out.push(c);
  return out;
}

/** The live line on top of the Spawn tab: what is alive against the cap, and what U repeats. */
export function spawnLive(ctx: GameContext): TabLive | null {
  const sp = ctx.features.spawn;
  if (!sp) return null;
  const n = sp.alive;
  const cap = sp.cap;
  const last = sp.last;
  const name = last ? registry.spawnable(last.query)?.name ?? last.query : '';
  return {
    icon: '📦',
    title: n ? `${n} / ${cap} spawned` : `Cap ${cap}`,
    text: last ? `U repeats ${last.count && last.count > 1 ? `${last.count}× ` : ''}${name} at the crosshair` : 'Pick the chips, then tap anything. U repeats the last one.',
    accent: n >= cap ? '#ff7a6b' : '#5cc8d6',
  };
}

/** Tab pill: how many spawned things are alive ('' when none). */
export function spawnBadge(ctx: GameContext): string {
  const n = ctx.features.spawn?.alive ?? 0;
  return n ? String(n) : '';
}
