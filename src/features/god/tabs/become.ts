import { registry, type GodItem, type PlayableDef, type PlayableGroup } from '../../../game/registry';
import type { GameContext } from '../../../game/contracts';
import { minAglOf } from '../../become/rules';
import { accentOf, hayOf, type BuildEnv, type Card } from '../model';
import { readBool, runItem } from './items';

/**
 * G01 · Become tab: every registered playable (Z00 `registerPlayable`), grouped Cars · Trucks · Machines · Planes ·
 * Jets · Helicopters · Ships · Characters · Other. Cards show the icon, name, top speed and a ✈ "flies" badge. One tap
 * = `become <id> [agl N]` (G03 src/features/become: the rules lift you into the sky at cruise for anything that flies,
 * a car from the air falls with your momentum; the Height chip = an altitude, "drop from there" for cars).
 * Last group "Leave-behind" (G03): the switch + WATCH IT your last plane. ★ a card = it leads the Y quick list.
 */

const GROUP_RANK: Record<PlayableGroup, number> = { Cars: 0, Trucks: 1, Machines: 2, Planes: 3, Jets: 4, Helicopters: 5, Ships: 6, Characters: 7, Other: 8 };

export function becomeAgl(v: string): number | null {
  const n = parseFloat(v);
  return v !== 'here' && Number.isFinite(n) ? n : null;
}

/** Top speed (km/h) when we know it: generated vehicles (V01 defs), else 1.6 × cruise for things that fly. */
function topKmh(ctx: GameContext, d: PlayableDef): number {
  const fl = ctx.fleet;
  if (fl && d.id.startsWith('fleet.')) {
    const def = fl.def(d.id.slice(6));
    if (def) return def.engine.topKmh;
  }
  return d.cruise ? Math.round(d.cruise * 3.6 * 1.6) : 0;
}

export function becomeCards(env: BuildEnv): Card[] {
  const { ctx } = env;
  const out: Card[] = [];
  const now = ctx.features.become?.current ?? ctx.control?.active?.id;
  const kmh = env.units === 'mph' ? 1 / 1.609 : 1;
  const unit = env.units === 'mph' ? 'mph' : 'km/h';
  for (const d of registry.playables()) {
    const id = d.id;
    const top = topKmh(ctx, d);
    const speed = top ? ` · ${Math.round(top * kmh)} ${unit}` : '';
    const hint = (d.air ? 'flies' : d.mode === 'car' ? 'drives' : d.group === 'Characters' ? 'walks, runs' : d.group === 'Ships' ? 'sails' : 'yours to drive') + speed;
    const rule = d.air
      ? (d.mode as string) === 'hero' || d.group === 'Characters'
        ? 'Hovers where you are, with a third of your speed.'
        : `From the ground you are lifted to ${Math.round(minAglOf(d))} m at cruise${d.cruise ? ` (${Math.round(d.cruise * 3.6 * kmh)} ${unit})` : ''}, level, same heading; in the air you keep your height and speed.`
      : d.group === 'Characters'
        ? 'From the air: a skydive from where you are.'
        : 'Same place and speed; from the air it falls with your momentum. A height chip drops it from there.';
    const card: Card = {
      key: `become:${id}`,
      tab: 'become',
      id,
      group: d.group,
      groupRank: GROUP_RANK[d.group] ?? 9,
      icon: d.icon || '🎭',
      name: d.name,
      hint: id === now ? 'you are this now' : hint,
      detail: `${d.name} · ${d.group} · ${rule} · by ${d.feature}`,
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
  // T8 hook (C02): "My characters": the character editor, a new random character and every saved one
  const cz = ctx.features.customizer;
  if (cz) out.push(...cz.becomeCards(env));
  else if (ctx.lazy?.pending('customizer')) {
    // T1 hook (Z12): the customizer's code comes on first use: its door is there from the start (`look` waits for it)
    const group = 'My characters';
    out.push({
      key: 'become:look.edit', tab: 'become', id: 'look.edit', group, groupRank: 1, icon: '🧑', name: 'Character editor', hint: 'build someone, become them',
      detail: 'Body, face, hair, outfit, cape, aura: build someone, share the code, become them on foot or as the hero.', kind: 'go', feature: 'customizer',
      hay: hayOf('Character editor', 'look.edit', group, 'customizer my character face hair outfit look'), accent: accentOf(group), command: () => 'look edit', run: () => ctx.commands.run('look edit'), rank: 10,
    });
  }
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
