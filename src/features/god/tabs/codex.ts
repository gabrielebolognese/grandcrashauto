import type { Input } from '../../../core/Input';
import { registry, type CodexEntry } from '../../../game/registry';
import { h } from '../../../ui/dom';
import { liveRows } from '../../codex/keys';
import { missingIds } from '../../codex/missing';
import { accentOf, hayOf, type BuildEnv, type Card } from '../model';

/**
 * G01 × G11 · The Codex tab: every Codex entry (Z00 `registerCodex`) as a list row by category (G11's fixed order),
 * NEW since the last visit, and the page builder the detail strip shows (pitch, the controls table with the column
 * of your device highlighted (first on phones), the live keys of `entry.actions`, the Film it line, TRY IT).
 * In ?debug a "Missing" group lists feature ids without a page (Z11 fails a merge for the same reason).
 */

/** G11's fixed category order (Basics first: a new player's first pages); unknown categories after, Debug last. */
const ORDER = ['Basics', 'God mode', 'Travel', 'World', 'Biomes', 'Places', 'Roads', 'Vehicles', 'Air', 'Weapons', 'Destruction', 'Disasters', 'Hero', 'People', 'Spectacle', 'Camera & time', 'Controls'];
const MISSING = 'Missing (debug)';

const isDebug = (): boolean => {
  try {
    return new URLSearchParams(location.search).has('debug');
  } catch {
    return false;
  }
};

export function codexCards(env: BuildEnv): Card[] {
  const out: Card[] = [];
  const cx = env.ctx.features.codex;
  for (const e of registry.codex()) {
    const group = e.category || 'Other';
    if (group === 'Debug' && !isDebug()) continue;
    const i = ORDER.indexOf(group);
    const card: Card = {
      key: `codex:${e.id}`,
      tab: 'codex',
      id: e.id,
      group,
      groupRank: group === 'Debug' ? 99 : i >= 0 ? i : 50,
      icon: iconOf(e),
      name: e.title,
      hint: e.pitch,
      detail: e.pitch,
      kind: 'codex',
      feature: e.feature,
      hay: hayOf(e.title, e.id, group, e.pitch, e.controls?.pc, e.controls?.pad, e.controls?.phone, e.feature, 'codex how to play'),
      codexId: e.id,
      badge: e.id.startsWith('core.') ? undefined : e.id,
      fresh: !!cx?.isNew(e.id),
      accent: accentOf(group),
      command: () => (e.tryIt ? `try ${e.id.toLowerCase()}` : ''),
      run: () => (e.tryIt ? (cx ? cx.tryIt(e.id, { fresh: true }) : env.ctx.commands.run(`try ${e.id.toLowerCase()}`)) : `error: ${e.title} has no TRY IT`),
    };
    out.push(card);
  }
  if (isDebug()) {
    for (const m of missingIds()) {
      out.push({
        key: `codex:missing.${m.id}`,
        tab: 'codex',
        id: `missing.${m.id}`,
        group: MISSING,
        groupRank: 100,
        icon: '⚠',
        name: `${m.id} has no page`,
        hint: `feature "${m.feature}" lists ${m.id} in its ids but registers no Codex entry`,
        detail: `Feature "${m.feature}" declares ${m.id} (FeatureDef.ids) without registerCodex({ id: '${m.id}', … }). Z11's health check fails the merge for it.`,
        kind: 'go',
        feature: m.feature,
        hay: hayOf(m.id, m.feature, 'missing codex debug'),
        accent: '#ff7a6b',
        dim: true,
        goLabel: 'Copy the id',
        command: () => `codex missing`,
        run: () => {
          try {
            void navigator.clipboard?.writeText(m.id);
          } catch {
            /* no clipboard */
          }
          return `${m.id} (${m.feature}): no Codex page`;
        },
      });
    }
  }
  return out;
}

/** A Codex row icon: the entry's own, else the first emoji of the title / phone controls, else by category. */
export function iconOf(e: CodexEntry): string {
  if (e.icon) return e.icon;
  const m = /\p{Extended_Pictographic}/u.exec(`${e.title} ${e.controls?.phone ?? ''}`);
  if (m) return m[0];
  const c = (e.category || '').toLowerCase();
  if (c.includes('basic')) return '🎮';
  if (c.includes('travel') || c.includes('place')) return '🗺';
  if (c.includes('weapon')) return '🚀';
  if (c.includes('camera') || c.includes('time') || c.includes('spectacle')) return '🎬';
  if (c.includes('destruct') || c.includes('disaster')) return '💥';
  if (c.includes('air')) return '✈';
  if (c.includes('vehicle') || c.includes('road')) return '🚗';
  if (c.includes('world') || c.includes('biome')) return '🌍';
  if (c.includes('hero')) return '⚡';
  if (c.includes('people')) return '🧍';
  if (c.includes('god')) return '✷';
  return '📖';
}

type Dev = 'keyboard' | 'touch' | 'gamepad';
type Col = { key: 'pc' | 'pad' | 'phone'; icon: string; name: string };
const COLS: Col[] = [
  { key: 'pc', icon: '🖥', name: 'PC' },
  { key: 'pad', icon: '🎮', name: 'Pad' },
  { key: 'phone', icon: '📱', name: 'Phone' },
];

export interface PageOpts {
  input: Input;
  device: Dev;
  phone: boolean;
  isNew: boolean;
  /** The caption TRY IT will show (the main control on this device). */
  caption: string;
  onTry: (() => void) | null;
  onBack: (() => void) | null;
  onCopy: (text: string) => void;
}

/**
 * The page of one entry (nodes for the detail strip): header, pitch, the three-column controls table (your device
 * highlighted; on phones its column comes first), the live bindings of `entry.actions` (keys / pad / phone slot, read
 * from `input.bindings()` now: a rebinding shows up the next time the page renders), the Film it line, TRY IT.
 */
export function codexPage(e: CodexEntry, icon: string, o: PageOpts): Node[] {
  const mine: Col['key'] = o.device === 'gamepad' ? 'pad' : o.device === 'touch' || o.phone ? 'phone' : 'pc';
  const cols = o.phone ? [...COLS].sort((a, b) => (a.key === mine ? -1 : b.key === mine ? 1 : 0)) : COLS;
  const out: Node[] = [];
  out.push(
    h(
      'div',
      { class: 'gd-top' },
      h('span', { class: 'gd-ic', text: icon }),
      h('div', { class: 'gd-tt' }, h('div', { class: 'gd-nm', text: e.title }), h('div', { class: 'gd-sub', text: `Codex · ${e.category} · ${e.id}` })),
      o.isNew ? h('span', { class: 'gx-new', text: 'NEW' }) : null,
      o.onBack ? h('button', { class: 'gd-back', type: 'button', text: '✕', title: 'Back (Esc · Backspace · B)', onClick: o.onBack }) : null,
    ),
  );
  out.push(h('p', { class: 'gd-pitch', text: e.pitch }));
  out.push(
    h(
      'div',
      { class: 'gx-ctl', role: 'table', 'aria-label': 'Controls' },
      ...cols.map((c) =>
        h(
          'div',
          { class: `gx-col${c.key === mine ? ' mine' : ''}`, role: 'row' },
          h('b', { class: 'gx-ch', role: 'columnheader' }, h('span', { text: c.icon }), h('span', { text: c.name }), c.key === mine ? h('i', { text: 'you' }) : null),
          h('div', { class: 'gx-cv', role: 'cell' }, ...splitControls(e.controls?.[c.key])),
        ),
      ),
    ),
  );
  const rows = liveRows(e, o.input);
  if (rows.length) {
    const grid = h('div', { class: 'gx-live' });
    for (const r of rows) {
      const keys = mine === 'pad' ? r.pad : mine === 'phone' ? (r.phone ? [r.phone] : []) : r.pc;
      grid.append(
        h(
          'div',
          { class: `gx-lr${r.missing ? ' off' : ''}`, title: r.id },
          h('span', { class: 'gx-ll', text: r.missing ? `${r.id} (not loaded)` : r.label }),
          h('span', { class: 'gx-lk' }, ...(keys.length ? keys.map((k) => h('kbd', { text: k })) : [h('i', { text: '–' })]), r.hold ? h('small', { text: 'hold' }) : null),
        ),
      );
    }
    out.push(h('div', { class: 'gx-sec' }, h('b', { class: 'gx-st', text: `Live keys · ${mine === 'pad' ? 'gamepad' : mine === 'phone' ? 'phone' : 'keyboard & mouse'}` }), grid));
  }
  if (e.tryIt) {
    out.push(
      h(
        'div',
        { class: 'gx-film', title: 'The gca script of this TRY IT (video maker: try <id> runs it)' },
        h('b', { class: 'gx-st', text: '🎥 Film it' }),
        h('div', { class: 'gd-cmd' }, h('code', { text: e.tryIt }), h('button', { class: 'gd-copy', type: 'button', title: 'Copy', text: '⧉', onClick: () => o.onCopy(e.tryIt ?? '') })),
      ),
    );
    if (o.onTry) {
      out.push(
        h(
          'button',
          { class: 'gd-go coral gx-try', type: 'button', onClick: o.onTry },
          h('span', { class: 'gx-tl' }, h('span', { text: 'TRY IT' }), o.caption ? h('small', { text: o.caption }) : null),
          h('b', { text: '▸' }),
        ),
      );
    }
  } else out.push(h('p', { class: 'gd-txt', text: 'No TRY IT scene for this one yet: the controls above are all there is to it.' }));
  return out;
}

/** "A · B · C" → one line each (long control texts read as a list). */
function splitControls(t: string | undefined): Node[] {
  const s = String(t ?? '').trim();
  if (!s || s === '-' || s === '–') return [h('i', { class: 'gx-none', text: '–' })];
  return s.split(' · ').map((x) => h('span', { class: 'gx-ci', text: x }));
}
