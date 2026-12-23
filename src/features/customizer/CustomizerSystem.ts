import { Rng } from '../../core/rng';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { registry } from '../../game/registry';
import { cloneLook, codeToLook, lookToCode, randomLook, type Appearance } from '../../npc/appearance';
import type { BuildEnv, Card } from '../god/model';
import { CZ } from './config';

/** One saved character (the look is kept as its share code: compact, versioned). */
export interface SavedChar {
  name: string;
  code: string;
  createdAt: number;
}

export interface CzSave {
  slots: SavedChar[];
  /** The editor's working look (code), null = none yet. */
  current: string | null;
  /** The looks in use (codes): the on-foot player and the hero; null = their own. */
  player: string | null;
  hero: string | null;
}

export type LookTarget = 'both' | 'player' | 'hero';

/** C02 public API: ctx.features.customizer. */
export interface CustomizerApi {
  readonly isOpen: boolean;
  /** Open the editor on the current look, a given one, or a random one. */
  openEditor(look?: Appearance | 'random' | 'new'): string;
  close(): void;
  /** The working look (a copy; random the first time). */
  current(): Appearance;
  /** Wear a look: the on-foot player, the hero, or both. */
  use(look: Appearance, who?: LookTarget): void;
  /** Back to the stock walker / Kestrel. */
  reset(who?: LookTarget): void;
  slots(): readonly SavedChar[];
  /** Save (or overwrite the slot of the same name); returns the report. */
  saveLook(look: Appearance): string;
  removeSlot(i: number): void;
  /** Look by slot name / index (1-based) / share code. */
  find(word: string): Appearance | null;
  /** G01 Become tab: the "My characters" cards. */
  becomeCards(env: BuildEnv): Card[];
  /** The CRASH TEST (editor or not). */
  crashTest(): string;
}

/** The Rng for Randomize / `look random` (seeded, like everything in the game). */
let rollSeq = 0;
export function rollRng(seed?: number): Rng {
  return Rng.from(seed ?? (Date.now() & 0x7fffffff), 0x43303221, ++rollSeq);
}

/**
 * C02 · the character customizer: saves, share codes, the looks worn by the walker and the hero, the editor (Editor.ts)
 * over a live preview (Preview.ts) and the CRASH TEST (CrashTest.ts).
 */
export class CustomizerSystem implements FeatureSystem, CustomizerApi {
  readonly name = 'customizer';
  private store: { data: CzSave; update(fn: (d: CzSave) => void): void };
  private working: Appearance | null = null;
  /** Set by index.ts (the editor is created lazily, slice B). */
  editorHost: EditorHost | null = null;

  constructor(private ctx: GameContext) {
    this.store = ctx.save.feature<CzSave>('customizer', { slots: [], current: null, player: null, hero: null });
  }

  init(): void {
    const d = this.store.data;
    // ?char=<code> (a video description, a friend's link): wear it from the first frame, on foot and as the hero
    let fromUrl: Appearance | null = null;
    try {
      const q = new URLSearchParams(location.search).get('char');
      if (q) fromUrl = codeToLook(q.startsWith('GCAC') || q.startsWith('gcac') ? q : 'GCAC1-' + q);
      if (q && !fromUrl) this.ctx.events.emit('toast', { text: '🧑 That character code could not be read', ms: 2400 });
    } catch {
      fromUrl = null;
    }
    if (fromUrl) {
      this.working = fromUrl;
      this.use(fromUrl, 'both');
      return;
    }
    const pl = d.player ? codeToLook(d.player) : null;
    const he = d.hero ? codeToLook(d.hero) : null;
    if (pl) this.ctx.characters?.setDefaultLook?.('player', pl);
    if (he) this.ctx.characters?.setDefaultLook?.('hero', he);
    this.renamePlayables();
  }

  // ───────────────────────────── looks ─────────────────────────────
  current(): Appearance {
    if (!this.working) {
      const c = this.store.data.current;
      this.working = (c && codeToLook(c)) || randomLook(rollRng());
    }
    return cloneLook(this.working);
  }

  /** The editor's working look changed (no save write per slider tick: written on use / save / close). */
  setWorking(look: Appearance): void {
    this.working = cloneLook(look);
  }

  commitWorking(): void {
    if (!this.working) return;
    const code = lookToCode(this.working);
    this.store.update((d) => (d.current = code));
    this.renamePlayables();
  }

  use(look: Appearance, who: LookTarget = 'both'): void {
    const code = lookToCode(look);
    this.working = cloneLook(look);
    const chars = this.ctx.characters;
    if (who !== 'hero') chars?.setDefaultLook?.('player', look);
    if (who !== 'player') chars?.setDefaultLook?.('hero', look);
    this.store.update((d) => {
      d.current = code;
      if (who !== 'hero') d.player = code;
      if (who !== 'player') d.hero = code;
    });
    this.renamePlayables();
  }

  reset(who: LookTarget = 'both'): void {
    const chars = this.ctx.characters;
    if (who !== 'hero') chars?.setDefaultLook?.('player', null);
    if (who !== 'player') chars?.setDefaultLook?.('hero', null);
    this.store.update((d) => {
      if (who !== 'hero') d.player = null;
      if (who !== 'player') d.hero = null;
    });
  }

  slots(): readonly SavedChar[] {
    return this.store.data.slots;
  }

  saveLook(look: Appearance): string {
    const name = (look.name || 'Me').slice(0, 24);
    const code = lookToCode(look);
    const slots = this.store.data.slots;
    const i = slots.findIndex((s) => s.name.toLowerCase() === name.toLowerCase());
    if (i < 0 && slots.length >= CZ.slots) return `error: all ${CZ.slots} slots are full (delete one in Become → My characters)`;
    this.store.update((d) => {
      if (i >= 0) d.slots[i] = { name, code, createdAt: d.slots[i].createdAt };
      else d.slots.push({ name, code, createdAt: Date.now() });
      d.current = code;
    });
    this.renamePlayables();
    return `saved "${name}" (${i >= 0 ? 'updated' : `slot ${slots.length}/${CZ.slots}`}) · ${code}`;
  }

  removeSlot(i: number): void {
    if (i < 0 || i >= this.store.data.slots.length) return;
    this.store.update((d) => d.slots.splice(i, 1));
  }

  find(word: string): Appearance | null {
    const w = word.trim();
    if (!w) return null;
    const byCode = codeToLook(w);
    if (byCode) return byCode;
    const slots = this.store.data.slots;
    const n = parseInt(w, 10);
    if (String(n) === w && n >= 1 && n <= slots.length) return codeToLook(slots[n - 1].code);
    const lw = w.toLowerCase();
    const s = slots.find((x) => x.name.toLowerCase() === lw) ?? slots.find((x) => x.name.toLowerCase().startsWith(lw));
    return s ? codeToLook(s.code) : null;
  }

  /** "Me: <name>" / "Hero: <name>" in the Become menu follow the working look. */
  renamePlayables(): void {
    const name = this.working?.name || (this.store.data.current ? codeToLook(this.store.data.current)?.name : '') || 'my character';
    const me = registry.playable('me');
    const he = registry.playable('me.hero');
    if (me && me.feature === 'customizer') me.name = `Me: ${name}`;
    if (he && he.feature === 'customizer') he.name = `Hero: ${name}`;
  }

  // ───────────────────────────── editor ─────────────────────────────
  get isOpen(): boolean {
    return !!this.editorHost?.isOpen;
  }

  openEditor(look?: Appearance | 'random' | 'new'): string {
    const base = look === 'random' || look === 'new' ? randomLook(rollRng()) : look ? cloneLook(look) : this.current();
    if (!this.editorHost) return 'error: the editor is not available';
    return this.editorHost.open(base, look === 'random');
  }

  close(): void {
    this.editorHost?.close();
  }

  crashTest(): string {
    if (!this.editorHost) return 'error: the editor is not available';
    if (!this.editorHost.isOpen) this.editorHost.open(this.current(), false);
    return this.editorHost.crashTest();
  }

  // ───────────────────────────── god menu (G01 Become tab) ─────────────────────────────
  becomeCards(env: BuildEnv): Card[] {
    const { ctx } = env;
    const out: Card[] = [];
    const group = 'My characters';
    const accent = '#ff7a6b';
    const card = (id: string, icon: string, name: string, hint: string, detail: string, rank: number, cmd: string, extra?: Card['extra']): Card => {
      const c: Card = {
        key: `become:cz.${id}`, tab: 'become', id: `cz.${id}`, group, groupRank: 6.5, icon, name, hint, detail, kind: 'go',
        feature: 'customizer', hay: `${name} ${hint} character customizer my characters look edit make person cape hero`.toLowerCase(),
        accent, rank, extra, goLabel: id === 'edit' || id === 'new' ? 'Open' : 'Become',
        command: () => cmd,
        run: () => ctx.commands.run(cmd),
      };
      return c;
    };
    const cur = this.current();
    out.push(card('edit', '✎', 'Character editor', `edit ${cur.name || 'your character'}`, 'Make your own person: body, face, hair, outfit, extras, colours, aura, a cape that flutters. Save up to 12, share a code, become them on foot or as the hero, CRASH TEST them.', 0, 'look edit'));
    out.push(card('new', '🎲', 'New character', 'start from a random look', 'Opens the editor on a fresh random person (Randomize rolls again).', 1, 'look edit new'));
    const slots = this.store.data.slots;
    slots.forEach((s, i) => {
      const words = `"${s.name}"`;
      out.push(card(`slot${i}`, '🧑', s.name, 'on foot · ⚡ hero in the strip', `Saved ${new Date(s.createdAt).toLocaleDateString()} · code ${s.code}`, 10 + i, `look use ${s.code}; become foot`, [
        { id: 'hero', icon: '⚡', label: 'As hero', run: () => ctx.commands.run(`look use ${s.code}; become hero`) },
        { id: 'edit', icon: '✎', label: 'Edit', run: () => ctx.commands.run(`look edit ${s.code}`) },
        { id: 'copy', icon: '🔗', label: 'Copy code', run: () => copyText(s.code).then((ok) => (ok ? `copied ${words}: ${s.code}` : s.code)) },
        { id: 'del', icon: '🗑', label: 'Delete', danger: true, run: () => (this.removeSlot(i), `deleted ${words}`) },
      ]));
    });
    return out;
  }

  update(dt: number): void {
    this.editorHost?.update(dt);
  }

  uiUpdate(realDt: number): void {
    this.editorHost?.uiUpdate(realDt);
  }

  dispose(): void {
    this.editorHost?.dispose();
    this.editorHost = null;
  }
}

/** What the system needs from the editor (Editor.ts implements it). */
export interface EditorHost {
  readonly isOpen: boolean;
  open(look: Appearance, roll: boolean): string;
  close(): void;
  crashTest(): string;
  update(dt: number): void;
  uiUpdate(realDt: number): void;
  dispose(): void;
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
