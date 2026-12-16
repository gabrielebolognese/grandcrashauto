import { registry, type GodItem, type PlayableGroup } from '../../../game/registry';
import { accentOf, hayOf, type BuildEnv, type Card } from '../model';
import { readBool, runItem } from './items';

/**
 * G01 · Become tab: every registered playable (Z00 `registerPlayable`), grouped Cars · Trucks · Machines · Planes ·
 * Jets · Helicopters · Ships · Characters · Other. One tap = `become <id> [agl N]` (Z00 ControlManager keeps your
 * position, speed and heading; air playables are lifted to their minimum height at cruise).
 * Last group "Leave-behind" (G03 slice 1, src/features/become): the switch + WATCH IT your last plane.
 * TODO(G03): leave-behind for cars (V01 car.<model> spawnables), swap flash, quick list.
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
  leaveBehindCards(env, out);
  return out;
}

/** G03 leave-behind: the switch and "watch your last plane go down" (only when the become feature runs). */
function leaveBehindCards(env: BuildEnv, out: Card[]): void {
  const { ctx } = env;
  const be = ctx.features.become;
  if (!be) return;
  const group = 'Leave-behind';
  const sw: GodItem = {
    id: 'become.leaveBehind', tab: 'world', section: group, label: 'Planes you leave fly on, empty', icon: '👻', feature: 'become', kind: 'toggle',
    get: () => be.leaveBehind,
    set: (v) => (be.leaveBehind = !!v),
    command: 'ghost on',
  };
  const card = (id: string, icon: string, name: string, hint: string, detail: string, kind: Card['kind'], command: () => string, run: () => string, item?: GodItem): Card => ({
    key: `become:${id}`, tab: 'become', id, group, groupRank: 20, icon, name, hint, detail, kind, feature: 'become',
    hay: hayOf(name, id, group, 'ghost empty pilotless leave behind crash watch'), accent: accentOf(group), command, run, item, rank: kind === 'toggle' ? 10 : 20,
  });
  out.push(card(
    'become.leaveBehind', '👻', sw.label, readBool(sw) ? 'on' : 'off',
    'Leave a plane in the air (become anything else, or board another plane) and it flies on with nobody at the controls: the nose drops, a wing goes down, it spirals into whatever is below.',
    'toggle', () => (readBool(sw) ? 'ghost off' : 'ghost on'), () => runItem(sw), sw,
  ));
  out.push(card(
    'become.watchGhost', '👁', 'Watch your last plane go down', be.ghosts > 0 ? `${be.ghosts} in the sky` : 'none in the sky yet',
    'The director follows the plane you left down to its crash: flyby passes, a lens waiting where it hits, the impact in slow motion.',
    'go', () => 'ghost watch', () => be.watchSoon(),
  ));
  if (!be.ghosts) out[out.length - 1].dim = true;
}
