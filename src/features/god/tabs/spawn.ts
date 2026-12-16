import { registry } from '../../../game/registry';
import { accentOf, hayOf, type BuildEnv, type Card } from '../model';

/**
 * G01 · Spawn tab: every registered spawnable (Z00 `registerSpawnable`) by group. One tap =
 * `spawn <id> [xN] [ahead 150 | sky]` (core spawn: sunflower spread by footprint, sky = rain it over you).
 * TODO(G04): formations, crosshair / map placement, ONCOMING, budget trimming, ↻ AGAIN chip.
 */

/** Test / demo spawnables sink to the bottom. */
const LATE = /^(demo|test|debug)$/i;

export function spawnSuffix(count: string, where: string): string {
  const n = Math.max(1, Math.min(200, parseInt(count, 10) || 1));
  const w = where === 'sky' ? ' sky' : where === 'far' ? ' ahead 150' : '';
  return `${n > 1 ? ` x${n}` : ''}${w}`;
}

export function spawnCards(env: BuildEnv): Card[] {
  const { ctx } = env;
  const out: Card[] = [];
  for (const d of registry.spawnables()) {
    const id = d.id;
    if (/\s/.test(id)) continue;
    const group = d.group || 'Other';
    const cost = d.cost ? [d.cost.bodies ? `${d.cost.bodies} bodies` : '', d.cost.draws ? `${d.cost.draws} draws` : ''].filter(Boolean).join(', ') : '';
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
      command: () => `spawn ${id}${spawnSuffix(env.opt('spCount'), env.opt('spWhere'))}`,
      run: () => ctx.commands.run(card.command()),
    };
    out.push(card);
  }
  return out;
}
