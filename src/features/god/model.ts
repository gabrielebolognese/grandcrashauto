import type { GameContext } from '../../game/contracts';
import type { GodItem } from '../../game/registry';

/** G01 · The eight tabs, their cards and the per-tab option chips (pure data; GodView renders, GodMenu runs). */

export type TabId = 'teleport' | 'become' | 'spawn' | 'weapons' | 'world' | 'time' | 'chaos' | 'codex';

export interface TabDef {
  id: TabId;
  label: string;
  icon: string;
  /** Feature IDs expected to fill this tab (shown while it is empty: "Coming soon"). */
  coming: string[];
  /** One line under the tab title. */
  blurb: string;
}

export const TABS: readonly TabDef[] = [
  { id: 'teleport', label: 'Teleport', icon: '🌍', coming: ['G02', 'W05', 'S01', 'O02'], blurb: 'Any place in the endless world, on the ground or kilometres up.' },
  { id: 'become', label: 'Become', icon: '🎭', coming: ['G03', 'H01', 'V01', 'SH01'], blurb: 'Swap into anything right here, at your speed and height.' },
  { id: 'spawn', label: 'Spawn', icon: '📦', coming: ['G04', 'V01', 'C05', 'X04'], blurb: 'Drop it in front of you, or rain it from the sky.' },
  { id: 'weapons', label: 'Weapons', icon: '🚀', coming: ['X01', 'X02', 'X03', 'X05'], blurb: 'Loadouts and doomsday toys for whatever you are.' },
  { id: 'world', label: 'World', icon: '🌐', coming: ['G09', 'U03', 'Z05'], blurb: 'Physics, camera, screen and the world itself.' },
  { id: 'time', label: 'Time & Weather', icon: '⛅', coming: ['G10', 'F08'], blurb: 'Bend the clock, the sky and the speed of time.' },
  { id: 'chaos', label: 'Chaos', icon: '🌋', coming: ['F06', 'E08', 'E01'], blurb: 'Meteors, lightning, disasters: let the world fight back.' },
  { id: 'codex', label: 'Codex', icon: '📖', coming: ['G11'], blurb: 'How to play everything on your device, with a TRY IT for each (F1 · /).' },
];

export const tabDef = (id: TabId): TabDef => TABS.find((t) => t.id === id) ?? TABS[0];
/** G02 / G04: tabs whose option chips also sit on top of the tab (pick the arrival / the count first, then tap a card). */
export const TOOLBAR_TABS: ReadonlySet<TabId> = new Set<TabId>(['teleport', 'spawn']);
export const isTab = (s: string): s is TabId => TABS.some((t) => t.id === s);

/** go = one tap does it · toggle / slider / choice = GodItems · codex = opens the page · surprise = SURPRISE ME. */
export type CardKind = 'go' | 'toggle' | 'slider' | 'choice' | 'codex' | 'surprise';

/** A second button of a card in the detail strip (G14 bookmarks: Copy link · Share · Delete). The first = pad X. */
export interface CardExtra {
  id: string;
  icon: string;
  label: string;
  /** The report line (a toast); async ones resolve to it. 'error: …' toasts as a warning. */
  run(): string | Promise<string>;
  danger?: boolean;
}

export interface Card {
  /** `${tab}:${id}` (recents, favourites, DOM). */
  key: string;
  tab: TabId;
  id: string;
  group: string;
  /** Group sort rank (lower first; equal ranks sort by group name). */
  groupRank: number;
  icon: string;
  name: string;
  hint: string;
  /** Longer text for the detail strip (blurb, pitch). */
  detail?: string;
  kind: CardKind;
  feature: string;
  /** Lower-case haystack for search. */
  hay: string;
  item?: GodItem;
  /** Codex entry id (kind 'codex'). */
  codexId?: string;
  /** Small badge (ring number, "flies", count…). */
  badge?: string;
  /** Order inside its group before the name (lower first; default 50). The Chaos tab climbs Lively → Apocalypse. */
  rank?: number;
  /** Shown faded: it cannot work here right now (it still runs and says why). */
  dim?: boolean;
  /** G11: a NEW badge (a Codex page added since your last visit). */
  fresh?: boolean;
  /** ABSOLUTE position of a place (Teleport): the detail strip's compass needle points at it. */
  at?: { ax: number; az: number };
  /** Accent colour of the card. */
  accent: string;
  /** Extra buttons in the detail strip (the menu stays open; the tab rebuilds after them). */
  extra?: CardExtra[];
  /** The detail strip's main button label ('Go there', 'Become'… by tab otherwise). */
  goLabel?: string;
  /** Hold-to-confirm (real s, GodItem.hold): press and hold the card / its button / Enter / pad A that long. */
  hold?: number;
  /** The menu stays open after it ran (G14 Save: the new bookmark appears with its Copy link). */
  keepOpen?: boolean;
  /** G13: a big gradient card (Try this! presets): CSS colours top-left → bottom-right. */
  art?: { from: string; to: string };
  /** G12: fill the icon box with a picture (wonder thumbnails: now or a frame later); the box gets class gc-thumb. */
  thumb?(el: HTMLElement): void;
  /** The gca equivalent with the current option chips ('' when there is none). */
  command(): string;
  /** Do it now (the menu decides whether it closes). Returns the report line. */
  run(): string;
}

/** Option chips shown in the detail strip of a tab (sticky, saved). */
export interface OptionSet {
  key: string;
  label: string;
  chips: { value: string; label: string }[];
  def: string;
}

export const OPTIONS: Partial<Record<TabId, OptionSet[]>> = {
  teleport: [
    {
      key: 'tpAlt', label: 'Arrive', def: 'auto',
      chips: [
        { value: 'auto', label: 'Auto' }, { value: 'ground', label: 'Ground' }, { value: '500', label: '500 m' }, { value: '3000', label: '3 km' },
        { value: '10000', label: '10 km' }, { value: 'meteor', label: '☄ Meteor' },
        { value: 'space', label: '🚀 Space' }, // T5 hook (Y07): 30 km straight up (the `space` command)
      ],
    },
    // G02: arrive as what you are now, or step out on foot there
    { key: 'tpAs', label: 'As', def: 'current', chips: [{ value: 'current', label: 'Me' }, { value: 'foot', label: '🚶 On foot' }] },
  ],
  become: [
    {
      key: 'beAlt', label: 'Height', def: 'here',
      chips: [{ value: 'here', label: 'Here' }, { value: '500', label: '500 m' }, { value: '3000', label: '3 km' }, { value: '10000', label: '10 km' }],
    },
  ],
  // G04: count · formation · placement · motion (the card's command shows the result: spawn car x10 ring moving toward)
  spawn: [
    { key: 'spCount', label: 'Count', def: '1', chips: [{ value: '1', label: '×1' }, { value: '5', label: '×5' }, { value: '10', label: '×10' }, { value: '25', label: '×25' }] },
    {
      key: 'spForm', label: 'Shape', def: 'auto',
      chips: [{ value: 'auto', label: 'Auto' }, { value: 'line', label: '┃ Line' }, { value: 'grid', label: '▦ Grid' }, { value: 'ring', label: '◯ Ring' }, { value: 'scatter', label: '⁘ Scatter' }],
    },
    {
      key: 'spWhere', label: 'Where', def: 'front',
      chips: [{ value: 'front', label: 'In front' }, { value: 'crosshair', label: '⌖ Crosshair' }, { value: 'map', label: '🗺 Map' }, { value: 'sky', label: '☁ Sky' }],
    },
    { key: 'spMove', label: 'Motion', def: 'still', chips: [{ value: 'still', label: 'Still' }, { value: 'moving', label: 'Moving' }, { value: 'toward', label: '▶ At me' }] },
  ],
};

/** Saved per player: ctx.save.feature('god', …). */
export interface GodSave {
  recent: string[];
  fav: string[];
  opts: Record<string, string>;
  stayOpen: boolean;
  freeze: boolean;
  lastTab: TabId;
  /** Surprises rolled so far (the next seed of SURPRISE ME is derived from it). */
  rolls: number;
}

export const SAVE_DEFAULTS: GodSave = { recent: [], fav: [], opts: {}, stayOpen: false, freeze: false, lastTab: 'teleport', rolls: 0 };

/** What tab builders get: the context, the chosen option of a set, the player's absolute position. */
export interface BuildEnv {
  ctx: GameContext;
  opt(key: string): string;
  /** ABSOLUTE player position (x, z). */
  here: { x: number; z: number };
  units: 'kmh' | 'mph';
}

const PALETTE = ['#ff7a6b', '#ffb38a', '#5cc8d6', '#9ee0c8', '#b8a6e8', '#ffe39a', '#8fd0ec', '#f39ac2'];

/** Stable accent per group name. */
export function accentOf(group: string): string {
  let h = 0;
  for (let i = 0; i < group.length; i++) h = (h * 31 + group.charCodeAt(i)) | 0;
  return PALETTE[Math.abs(h) % PALETTE.length];
}

/**
 * Section order of the GodItem tabs (lower first). Unlisted sections rank 10 ('General' 0) and sort by name, so the
 * main control of a tab leads and the menu's own settings sit at the bottom, whoever registers what.
 */
export const SECTION_RANK: Partial<Record<TabId, Record<string, number>>> = {
  chaos: { 'Chaos director': 1, 'Trigger now': 2 },
  world: { Editor: 0, Physics: 1, 'God menu': 90 },
  time: { 'Time & Weather': 1 },
};

/** Sort cards: group rank, group name, card rank, then name (stable muscle memory, whoever registers what). */
export function sortCards(cards: Card[]): Card[] {
  return cards.sort((a, b) => a.groupRank - b.groupRank || cmp(a.group, b.group) || (a.rank ?? 50) - (b.rank ?? 50) || cmp(a.name, b.name) || cmp(a.id, b.id));
}

/** A live line on top of a tab (the Chaos tab: what the director is doing). Refreshed at 4 Hz while open. */
export interface TabLive {
  icon: string;
  title: string;
  text: string;
  accent: string;
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Lower-case search text for a card. */
export function hayOf(...parts: (string | undefined)[]): string {
  return parts.filter(Boolean).join(' ').toLowerCase();
}
