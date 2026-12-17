import { registry, type GodItem } from '../../../game/registry';
import { accentOf, hayOf, SECTION_RANK, type BuildEnv, type Card, type TabId } from '../model';
import { decorateChaosCard } from './chaos';
import { decoratePhysicsCard } from './physics';
import { godWidget } from '../widgets';

/**
 * G01 · Weapons / World / Time & Weather / Chaos: the GodItems other lanes register (`registerGodItem`): buttons,
 * toggles, sliders and choices, grouped by their `section`. A card's command is the item's `command` (for filming).
 */

const KIND: Record<GodItem['kind'], Card['kind']> = { button: 'go', toggle: 'toggle', slider: 'slider', choice: 'choice' };

export function itemCards(env: BuildEnv, tab: TabId): Card[] {
  const out: Card[] = [];
  for (const it of registry.godItems()) {
    if (it.tab !== tab) continue;
    const group = it.section || 'General';
    const card: Card = {
      key: `${tab}:${it.id}`,
      tab,
      id: it.id,
      group,
      groupRank: SECTION_RANK[tab]?.[group] ?? (group === 'General' ? 0 : 10),
      icon: it.icon || '✨',
      name: it.label,
      hint: hintOf(it),
      detail: `${it.label} · ${group} · by ${it.feature}`,
      kind: KIND[it.kind] ?? 'go',
      feature: it.feature,
      hay: hayOf(it.label, it.id, group, it.command, tab),
      item: it,
      hold: holdOf(it),
      accent: accentOf(group),
      command: () => it.command ?? '',
      run: () => runItem(it),
    };
    if (godWidget(it.id)) card.rank = 0; // G10: a widget card (the sun / moon dial) leads its section
    if (tab === 'chaos') decorateChaosCard(card, env.ctx);
    else if (tab === 'world') decoratePhysicsCard(card);
    out.push(card);
  }
  return out;
}

/** Hold-to-confirm seconds of a button item (undefined = one tap). */
export function holdOf(it: GodItem): number | undefined {
  const s = Number(it.hold);
  return it.kind === 'button' && Number.isFinite(s) && s > 0 ? Math.min(10, s) : undefined;
}

function hintOf(it: GodItem): string {
  const hold = holdOf(it);
  if (hold) return `hold ${fmt(hold)} s to confirm`;
  if (it.kind === 'toggle') return 'on / off';
  if (it.kind === 'slider') return `${fmt(it.min ?? 0)} – ${fmt(it.max ?? 1)}`;
  if (it.kind === 'choice') return (it.options ?? []).map((o) => o.label).slice(0, 4).join(' · ');
  return it.command ? `gca: ${it.command}` : 'tap';
}

const fmt = (v: number) => (Math.abs(v) >= 100 || Number.isInteger(v) ? String(Math.round(v)) : v.toFixed(2).replace(/0+$/, '').replace(/\.$/, ''));

/** Button press / toggle flip (sliders and choices are set from their own controls). */
export function runItem(it: GodItem): string {
  if (it.kind === 'toggle') {
    const v = !readBool(it);
    it.set?.(v);
    return `${it.label}: ${v ? 'on' : 'off'}`;
  }
  if (it.kind === 'button') {
    it.onPress?.();
    return it.label;
  }
  return '';
}

export function readBool(it: GodItem): boolean {
  try {
    return !!it.get?.();
  } catch {
    return false;
  }
}

export function readNum(it: GodItem): number {
  try {
    const v = Number(it.get?.());
    return Number.isFinite(v) ? v : it.min ?? 0;
  } catch {
    return it.min ?? 0;
  }
}

export function readStr(it: GodItem): string {
  try {
    return String(it.get?.() ?? '');
  } catch {
    return '';
  }
}

export { fmt as fmtNum };
