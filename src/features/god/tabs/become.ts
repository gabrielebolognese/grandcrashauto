import { registry, type PlayableGroup } from '../../../game/registry';
import { accentOf, hayOf, type BuildEnv, type Card } from '../model';

/**
 * G01 · Become tab: every registered playable (Z00 `registerPlayable`), grouped Cars · Trucks · Machines · Planes ·
 * Jets · Helicopters · Ships · Characters · Other. One tap = `become <id> [agl N]` (Z00 ControlManager keeps your
 * position, speed and heading; air playables are lifted to their minimum height at cruise).
 * TODO(G03): leave-behind (the old vehicle keeps going), swap flash, quick list.
 */

const GROUP_RANK: Record<PlayableGroup, number> = { Cars: 0, Trucks: 1, Machines: 2, Planes: 3, Jets: 4, Helicopters: 5, Ships: 6, Characters: 7, Other: 8 };

export function becomeAgl(v: string): number | null {
  const n = parseFloat(v);
  return v !== 'here' && Number.isFinite(n) ? n : null;
}

export function becomeCards(env: BuildEnv): Card[] {
  const { ctx } = env;
  const out: Card[] = [];
  const now = ctx.control?.active?.id;
  for (const d of registry.playables()) {
    const id = d.id;
    const speed = d.cruise ? ` · cruise ${Math.round(d.cruise * 3.6)} km/h` : '';
    const hint = d.air ? `flies${speed}` : d.mode === 'car' ? 'drives' : d.group === 'Characters' ? 'walks, runs' : d.group === 'Ships' ? 'sails' : 'yours to drive';
    const card: Card = {
      key: `become:${id}`,
      tab: 'become',
      id,
      group: d.group,
      groupRank: GROUP_RANK[d.group] ?? 9,
      icon: d.icon || '🎭',
      name: d.name,
      hint: id === now ? 'you are this now' : hint,
      detail: `${d.name} · ${d.group}${d.air ? ` · flies (min ${Math.round(d.minAgl ?? 0)} m)` : ''} · by ${d.feature}`,
      kind: 'go',
      feature: d.feature,
      hay: hayOf(d.name, id, d.group, d.mode, d.air ? 'fly flies air' : 'ground', 'become'),
      badge: d.air ? '✈' : undefined,
      accent: accentOf(d.group),
      command: () => {
        const agl = becomeAgl(env.opt('beAlt'));
        return `become ${id}${agl !== null ? ` agl ${agl}` : ''}`;
      },
      run: () => ctx.commands.run(card.command()),
    };
    out.push(card);
  }
  return out;
}
