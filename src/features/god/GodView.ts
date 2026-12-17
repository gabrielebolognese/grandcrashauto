import { h } from '../../ui/dom';
import type { Input } from '../../core/Input';
import type { CodexEntry } from '../../game/registry';
import { registry } from '../../game/registry';
import { GOD } from './config';
import { codexPage, iconOf } from './tabs/codex';
import { fmtNum, readBool, readNum, readStr } from './tabs/items';
import { OPTIONS, TABS, TOOLBAR_TABS, tabDef, type Card, type CardExtra, type TabId, type TabLive } from './model';
import { godWidget, type GodWidget } from './widgets';

/** What the view needs from the menu controller (GodMenu). */
export interface GodHost {
  readonly tab: TabId;
  readonly query: string;
  readonly lastDevice: 'keyboard' | 'touch' | 'gamepad';
  cards(tab: TabId): Card[];
  searchAll(q: string): { tab: TabId; cards: Card[]; total: number }[];
  recents(tab: TabId): Card[];
  favs(tab: TabId): Card[];
  isFav(key: string): boolean;
  toggleFav(card: Card): void;
  opt(key: string): string;
  setOpt(key: string, v: string): void;
  surpriseCard(): Card;
  activate(card: Card): void;
  /** Hold-to-confirm (Card.hold): a press started / ended on a hold card (src = what holds it). */
  holdStart?(card: Card, src: 'pointer' | 'key' | 'pad'): boolean;
  holdEnd?(src: 'pointer' | 'key' | 'pad'): void;
  setTab(t: TabId): void;
  setQuery(q: string): void;
  close(): void;
  /** A GodItem value changed from its own control (slider / choice): recents + maybe close. */
  itemChanged(card: Card, closing: boolean): void;
  runCodex(card: Card): void;
  /** Where an ABSOLUTE point is from the camera: relative angle (rad, + = left), distance text, words. */
  bearingTo(ax: number, az: number): { rel: number; dist: string; words: string } | null;
  /** The world's time scale right now (header chip). */
  timeScale(): number;
  /** A live banner on top of a tab (null = none). Polled at 4 Hz while open. */
  tabLive(tab: TabId): TabLive | null;
  /** A live pill on a tab button ('' = none; search counts replace it while searching). */
  tabBadge(tab: TabId): string;
  /** G02: a place card stayed under the pointer / focus for 300 ms: streaming may start there (Z09 prefetch). */
  prefetch?(ax: number, az: number): void;
  /** G14: a card's extra button (Copy link · Share · Delete): run it, toast, rebuild the tab. */
  runExtra?(card: Card, a: CardExtra): void;
  /** G11: cards beside SURPRISE ME / TOUR in a tab's first row (the Codex: ✨ WHAT'S NEW). */
  leadCards?(tab: TabId): Card[];
  /** G11: TRY IT of a Codex card (closes the menu). False when the card is no Codex page. */
  tryCodex?(card: Card | null): boolean;
  /** G11: what a Codex page needs (live bindings, NEW, the TRY IT caption); null without the Codex feature. */
  codexEnv?(): { input: Input; isNew(id: string): boolean; caption(e: CodexEntry): string } | null;
}

const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), [tabindex="0"]';
type Dir = 'up' | 'down' | 'left' | 'right';

/**
 * G01 · The god menu's DOM (under #ui-root, `data-feature="god"`, CSS scoped to `.feat-god`). Built once on the first
 * open; only the active tab (or the search results) is in the DOM; rows below the fold skip layout/paint via
 * `content-visibility`. Desktop: a big centred panel with the detail strip on the right. Phone (touch / small
 * screens): a full sheet, tabs as a scroll row, groups as two-row tiles that swipe sideways, the detail strip as a
 * bottom bar.
 */
export class GodView {
  readonly el: HTMLDivElement;
  readonly search: HTMLInputElement;
  private sheet: HTMLDivElement;
  private tabsEl: HTMLDivElement;
  private tabBtns = new Map<TabId, { b: HTMLButtonElement; n: HTMLElement }>();
  private main: HTMLDivElement;
  private detail: HTMLElement;
  private hints: HTMLDivElement;
  private titleSub: HTMLDivElement;
  private timeChip: HTMLSpanElement;
  private cardEls = new Map<string, HTMLElement>();
  private cardOf = new WeakMap<HTMLElement, Card>();
  /** G10: custom slider widgets (the sun / moon dial) by card element. */
  private widgetOf = new WeakMap<HTMLElement, GodWidget>();
  /** Cards with a widget (refreshed every frame: a ×120 timelapse sweeps the dial smoothly). */
  private widgetCards: { el: HTMLElement; w: GodWidget; it: NonNullable<Card['item']> }[] = [];
  /** The card shown in the detail strip. */
  selected: Card | null = null;
  /** A Codex page is open in the detail strip. */
  page: Card | null = null;
  private phone = false;
  private padFocus = false;
  private lpTimer = 0;
  private lpFired = false;
  /** Hold-to-confirm: the card being held and its elements with the ring (card + detail button). */
  private holdKey = '';
  private holdEls: HTMLElement[] = [];
  private holdPct = -1;
  private renderT = 0;
  private liveT = 0;
  private prefetchT = 0;
  /** The active tab's live banner (null: none / searching). */
  private liveEl: { el: HTMLElement; ic: HTMLElement; tt: HTMLElement; tx: HTMLElement; tab: TabId } | null = null;

  constructor(private host: GodHost) {
    this.search = h('input', {
      class: 'gm-q', type: 'search', placeholder: 'Search everything… (jumbo, meteor, night)', autocomplete: 'off', spellcheck: 'false',
      'aria-label': 'Search the god menu', enterkeyhint: 'go',
    });
    this.search.addEventListener('input', () => {
      window.clearTimeout(this.renderT);
      this.renderT = window.setTimeout(() => this.host.setQuery(this.search.value), 40);
    });
    const close = h('button', { class: 'gm-x', type: 'button', 'aria-label': 'Close', text: '✕', onClick: () => this.host.close() });
    this.titleSub = h('div', { class: 'gm-sub' });
    this.timeChip = h('span', { class: 'gm-time', title: 'The world runs this fast behind the menu' });
    const head = h(
      'div',
      { class: 'gm-head' },
      h('div', { class: 'gm-brand' }, h('div', { class: 'gm-title' }, h('span', { text: 'GOD MODE' }), this.timeChip), this.titleSub),
      h('label', { class: 'gm-search' }, h('span', { class: 'gm-lens', text: '⌕' }), this.search),
      close,
    );
    this.tabsEl = h('div', { class: 'gm-tabs', role: 'tablist' });
    TABS.forEach((t, i) => {
      const n = h('small', { class: 'gm-tn' });
      const b = h(
        'button',
        { class: 'gm-tab', type: 'button', role: 'tab', 'data-tab': t.id, title: `${t.label} (${i + 1})`, onClick: () => this.host.setTab(t.id) },
        h('span', { class: 'gm-ti', text: t.icon }),
        h('span', { class: 'gm-tl', text: t.label }),
        n,
      );
      this.tabBtns.set(t.id, { b, n });
      this.tabsEl.append(b);
    });
    this.main = h('div', { class: 'gm-main' });
    this.detail = h('aside', { class: 'gm-detail' });
    this.hints = h('div', { class: 'gm-hints' });
    this.sheet = h('div', { class: 'gm-sheet', role: 'dialog', 'aria-label': 'God menu' }, head, this.tabsEl, h('div', { class: 'gm-body' }, this.main, this.detail), this.hints);
    const dim = h('div', { class: 'gm-dim', onPointerDown: (e: PointerEvent) => {
      e.preventDefault();
      this.host.close();
    } });
    this.el = h('div', { class: 'feat-god', 'data-feature': 'god', 'aria-hidden': 'true' }, dim, this.sheet);
    // cards: click = do it · hover / focus = show in the detail strip · phone long-press = select only
    this.main.addEventListener('click', (e) => this.onMainClick(e));
    this.main.addEventListener('pointerover', (e) => {
      if (e.pointerType !== 'mouse') return;
      const c = this.cardAt(e.target);
      if (c && c !== this.selected && !this.page) this.showDetail(c);
    });
    this.main.addEventListener('focusin', (e) => {
      const c = this.cardAt(e.target);
      if (c && !this.page) this.showDetail(c);
    });
    this.main.addEventListener('pointerdown', (e) => this.onPress(e));
    const cancelLp = () => window.clearTimeout(this.lpTimer);
    this.main.addEventListener('pointerup', cancelLp);
    this.main.addEventListener('pointercancel', cancelLp);
    this.main.addEventListener('pointermove', (e) => {
      if (e.pointerType !== 'mouse' && (Math.abs(e.movementX) > 4 || Math.abs(e.movementY) > 4)) cancelLp();
    });
    this.main.addEventListener('contextmenu', (e) => e.preventDefault());
    // hold-to-confirm: let go / slide off / the browser takes the touch = no
    const endHold = () => this.host.holdEnd?.('pointer');
    this.sheet.addEventListener('pointerup', endHold);
    this.sheet.addEventListener('pointercancel', endHold);
    this.sheet.addEventListener('pointerout', (e) => {
      if (!this.holdEls.length) return;
      const to = e.relatedTarget as Node | null;
      if (!to || !this.holdEls.some((el) => el.contains(to))) endHold();
    });
    this.main.addEventListener('input', (e) => this.onRange(e));
  }

  // ─────────────────────────────── visibility ───────────────────────────────
  show(phone: boolean): void {
    this.phone = phone;
    this.el.classList.toggle('gm-phone', phone);
    this.el.style.setProperty('--rows', String(Math.max(1, Math.min(4, Math.round(Number(GOD.cardsPerRowPhone) || 2)))));
    this.el.setAttribute('aria-hidden', 'false');
    this.el.classList.add('open');
    this.page = null;
    this.render();
    this.refreshHints();
  }

  hide(): void {
    this.el.classList.remove('open');
    this.el.setAttribute('aria-hidden', 'true');
    window.clearTimeout(this.lpTimer);
    window.clearTimeout(this.renderT);
    window.clearTimeout(this.prefetchT);
    const a = document.activeElement as HTMLElement | null;
    if (a && this.el.contains(a)) a.blur();
  }

  /** Focus for the device that opened it: keyboard → the search box, pad → the first card, touch → nothing. */
  autofocus(device: 'keyboard' | 'touch' | 'gamepad'): void {
    this.padFocus = device === 'gamepad';
    this.el.classList.toggle('gm-pad', this.padFocus);
    if (device === 'keyboard' && !this.phone) this.search.focus({ preventScroll: true });
    else if (device === 'gamepad') this.focusFirstResult();
  }

  setPadMode(on: boolean): void {
    if (on === this.padFocus) return;
    this.padFocus = on;
    this.el.classList.toggle('gm-pad', on);
    this.refreshHints();
  }

  // ─────────────────────────────── rendering ───────────────────────────────
  /** Re-render the main area (the tab, or the search results across tabs) and the tab row. */
  render(): void {
    const { host } = this;
    const q = host.query.trim();
    this.cardEls.clear();
    this.widgetCards.length = 0;
    this.liveEl = null;
    const frag = document.createDocumentFragment();
    const td = tabDef(host.tab);
    this.titleSub.textContent = q ? `Searching “${q}” everywhere` : td.blurb;
    // G11: the Codex reads as a book: a list of pages on the left, the page on the right (wider)
    this.el.classList.toggle('gm-codex', host.tab === 'codex' && !q);
    for (const [id, t] of this.tabBtns) {
      t.b.classList.toggle('on', id === host.tab && !q);
      t.b.setAttribute('aria-selected', id === host.tab && !q ? 'true' : 'false');
    }
    if (q) {
      const res = host.searchAll(q);
      const counts = new Map(res.map((r) => [r.tab, r.total]));
      for (const [id, t] of this.tabBtns) {
        const n = counts.get(id) ?? 0;
        t.n.textContent = n ? String(n) : '';
        t.b.classList.toggle('dim', !n);
      }
      if (!res.length) frag.append(h('div', { class: 'gm-empty' }, h('b', { text: `Nothing called “${q}”` }), h('span', { text: 'Try a machine (jet, truck), a place (violet, airport), a power (meteor, lightning) or a word (night, slow).' })));
      for (const r of res) {
        const more = r.total > r.cards.length ? ` · +${r.total - r.cards.length} more in ${tabDef(r.tab).label}` : '';
        frag.append(this.row(`${tabDef(r.tab).icon} ${tabDef(r.tab).label}${more}`, r.cards, 'gm-res'));
      }
    } else {
      for (const [id, t] of this.tabBtns) {
        t.n.textContent = host.tabBadge(id);
        t.b.classList.remove('dim');
      }
      const live = host.tabLive(host.tab);
      if (live) frag.append(this.liveBanner(live, host.tab));
      // G02: the arrival / as chips on top of the Teleport tab (pick them first, then tap a place)
      if (TOOLBAR_TABS.has(host.tab)) frag.append(h('div', { class: `gm-tools gm-tools-${host.tab}` }, ...(OPTIONS[host.tab] ?? []).map((o) => this.optRow(o.key, o.label, o.chips))));
      const cards = host.cards(host.tab);
      const rec = host.recents(host.tab);
      const first = [host.surpriseCard(), ...(host.leadCards?.(host.tab) ?? []), ...rec];
      frag.append(this.row(rec.length ? 'Recent' : '', first, 'gm-first'));
      const favs = host.favs(host.tab);
      if (favs.length) frag.append(this.row('★ Favourites', favs, 'gm-favs'));
      if (!cards.length) {
        frag.append(
          h('div', { class: 'gm-soon' },
            h('div', { class: 'gm-soon-ic', text: td.icon }),
            h('b', { text: 'Coming soon' }),
            h('span', { text: `${td.label} fills up as ${td.coming.join(' · ')} land${td.coming.length > 1 ? '' : 's'}. Everything will be here, unlocked, from the first second.` }),
          ),
        );
      }
      let i = 0;
      while (i < cards.length) {
        const g = cards[i].group;
        let j = i;
        while (j < cards.length && cards[j].group === g) j++;
        const slice = cards.slice(i, j);
        // G09: a section that is mostly sliders (World → Physics) = a controls list (phones: full-width sliders)
        let sliders = 0;
        for (const c of slice) if (c.kind === 'slider') sliders++;
        frag.append(this.row(g, slice, slice[0].art ? 'gm-art' : sliders * 2 >= slice.length && sliders >= 3 ? 'gm-ctl' : ''));
        i = j;
      }
    }
    this.main.replaceChildren(frag);
    this.main.scrollTop = 0;
    if (this.page) this.showPage(this.page);
    else this.showDetail(this.selected && this.cardEls.has(this.selected.key) ? this.selected : this.firstCard());
    this.refreshLive(true);
    this.refreshHints();
  }

  /** The live line on top of a tab (not focusable: the pad / arrow nav skips it). */
  private liveBanner(l: TabLive, tab: TabId): HTMLElement {
    const ic = h('span', { class: 'gl-ic', text: l.icon });
    const tt = h('b', { class: 'gl-tt', text: l.title });
    const tx = h('span', { class: 'gl-tx', text: l.text });
    const el = h('div', { class: 'gm-live' }, h('span', { class: 'gl-dot' }), ic, tt, tx);
    el.style.setProperty('--a', l.accent);
    this.liveEl = { el, ic, tt, tx, tab };
    return el;
  }

  private row(title: string, cards: Card[], cls: string): HTMLElement {
    const grid = h('div', { class: 'gm-cards' });
    for (const c of cards) grid.append(this.cardEl(c));
    return h('section', { class: `gm-row ${cls}` }, title ? h('h3', { class: 'gm-rh', text: title }) : null, grid);
  }

  private cardEl(c: Card): HTMLElement {
    const fav = this.host.isFav(c.key);
    const parts = [
      h('span', { class: 'gc-ic', text: c.icon }),
      h('span', { class: 'gc-tx' }, h('span', { class: 'gc-nm', text: c.name }), h('span', { class: 'gc-ht', text: c.hint })),
      c.badge ? h('span', { class: 'gc-bd', text: c.badge }) : null,
      c.fresh ? h('span', { class: 'gc-new', text: 'NEW' }) : null,
      fav ? h('span', { class: 'gc-star', text: '★' }) : null,
      c.hold && c.kind === 'go' ? h('span', { class: 'gc-hb', text: `HOLD ${fmtNum(c.hold)}s` }) : null,
    ];
    let el: HTMLElement;
    const it = c.item;
    if (c.kind === 'slider' && it) {
      const r = h('input', { class: 'gc-range', type: 'range', min: String(it.min ?? 0), max: String(it.max ?? 1), step: String(it.step ?? 0.01), 'aria-label': c.name });
      r.value = String(readNum(it));
      // G10: a custom widget (the sun / moon dial) on top of the range, the card spans a whole row
      const mount = godWidget(it.id);
      let w: GodWidget | null = null;
      if (mount) {
        try {
          w = mount(r, it);
        } catch (err) {
          console.error('[god] widget failed', err);
        }
      }
      const v0 = readNum(it);
      el = h('div', { class: `gc gc-slider${w ? ' gc-wide' : ''}`, 'data-key': c.key }, ...parts, w ? w.el : null, h('span', { class: 'gc-row' }, r, h('output', { class: 'gc-val', text: w?.format ? w.format(v0) : fmtNum(v0) })));
      if (w) {
        this.widgetOf.set(el, w);
        this.widgetCards.push({ el, w, it });
      }
    } else if (c.kind === 'choice' && it) {
      const cur = readStr(it);
      const chips = (it.options ?? []).map((o) => h('button', { class: `gc-opt${o.value === cur ? ' on' : ''}`, type: 'button', 'data-v': o.value, text: o.label }));
      el = h('div', { class: 'gc gc-choice', 'data-key': c.key }, ...parts, h('span', { class: 'gc-row gc-opts' }, ...chips));
    } else {
      el = h('button', { class: `gc gc-${c.kind}`, type: 'button', 'data-key': c.key }, ...parts);
      if (c.kind === 'toggle' && it) el.append(h('span', { class: `gc-sw${readBool(it) ? ' on' : ''}` }, h('i')));
    }
    el.style.setProperty('--a', c.accent);
    if (c.thumb) withThumb(c, parts[0] as HTMLElement);
    // G13: Try this! presets are big gradient cards
    if (c.art) {
      el.classList.add('gc-art');
      el.style.setProperty('--g1', c.art.from);
      el.style.setProperty('--g2', c.art.to);
    }
    if (c.dim) el.classList.add('dim');
    if (c.hold && c.kind === 'go') {
      el.classList.add('gc-holdable');
      (parts[0] as HTMLElement).append(h('i', { class: 'gc-ring' }));
    }
    this.cardEls.set(c.key, el);
    this.cardOf.set(el, c);
    return el;
  }

  private cardAt(t: EventTarget | null): Card | null {
    let n = t as HTMLElement | null;
    while (n && n !== this.main) {
      const c = this.cardOf.get(n);
      if (c) return c;
      n = n.parentElement;
    }
    return null;
  }

  private firstCard(): Card | null {
    for (const [, el] of this.cardEls) {
      const c = this.cardOf.get(el);
      if (c && c.kind !== 'surprise') return c;
    }
    const f = this.cardEls.values().next().value;
    return f ? this.cardOf.get(f) ?? null : null;
  }

  // ─────────────────────────────── detail strip ───────────────────────────────
  showDetail(c: Card | null): void {
    window.clearTimeout(this.prefetchT);
    if (c?.at && c.tab === 'teleport' && this.host.prefetch) {
      const at = c.at;
      this.prefetchT = window.setTimeout(() => this.host.prefetch?.(at.ax, at.az), 300);
    }
    this.selected = c;
    for (const el of this.main.querySelectorAll('.gc.sel')) el.classList.remove('sel');
    if (c) this.cardEls.get(c.key)?.classList.add('sel');
    this.page = null;
    const d = this.detail;
    d.classList.remove('page', 'gx-page');
    if (!c) {
      d.replaceChildren(h('div', { class: 'gd-none', text: 'Pick anything. Everything is unlocked.' }));
      return;
    }
    // G11: a Codex row shows its whole page beside the list (desktop); phones open it as a sheet on tap
    if (c.kind === 'codex' && !this.phone && this.renderCodex(c, false)) return;
    const opts = OPTIONS[c.tab] ?? [];
    const favBtn = c.kind === 'surprise' ? null : h('button', { class: `gd-fav${this.host.isFav(c.key) ? ' on' : ''}`, type: 'button', title: 'Favourite (F · pad Y)', text: this.host.isFav(c.key) ? '★' : '☆', onClick: () => this.host.toggleFav(c) });
    const cmd = c.command();
    const go = c.kind === 'go' || c.kind === 'surprise' || c.kind === 'toggle' || c.kind === 'codex';
    const label = c.goLabel ?? (c.kind === 'codex' ? 'Open page' : c.kind === 'toggle' ? 'Switch' : c.kind === 'surprise' ? 'Surprise me' : c.tab === 'teleport' ? 'Go there' : c.tab === 'become' ? 'Become' : c.tab === 'spawn' ? 'Spawn' : 'Do it');
    const extras = c.extra?.length && this.host.runExtra
      ? h('div', { class: 'gd-extra' }, ...c.extra.map((a, i) => h('button', { class: `gd-xb${a.danger ? ' danger' : ''}`, type: 'button', title: i === 0 ? `${a.label} (pad X)` : a.label, onClick: () => this.host.runExtra?.(c, a) }, h('span', { class: 'gd-xi', text: a.icon }), h('span', { text: a.label }))))
      : null;
    d.replaceChildren(
      ...kids(
      h('div', { class: 'gd-top' }, withThumb(c, h('span', { class: 'gd-ic', text: c.icon })), h('div', { class: 'gd-tt' }, h('div', { class: 'gd-nm', text: c.name }), h('div', { class: 'gd-sub', text: `${tabDef(c.tab).label} · ${c.group}` })), favBtn),
      c.detail || c.hint ? h('p', { class: 'gd-txt', text: c.detail || c.hint }) : null,
      c.at ? this.compass(c.at.ax, c.at.az) : null,
      // (phones: a tab with a chip toolbar keeps its chips there only: the bottom bar stays one line)
      ...(c.kind === 'go' && opts.length && !(this.phone && TOOLBAR_TABS.has(c.tab)) ? opts.map((o) => this.optRow(o.key, o.label, o.chips)) : []),
      cmd ? h('div', { class: 'gd-cmd', title: 'The gca command (video maker)' }, h('code', { text: cmd }), h('button', { class: 'gd-copy', type: 'button', title: 'Copy', text: '⧉', onClick: () => copy(cmd) })) : null,
      extras,
      go ? this.goButton(c, label) : null,
      ),
    );
  }

  /** The detail strip's main button (a hold card: press and hold it, the bar fills). */
  private goButton(c: Card, label: string): HTMLElement {
    const hold = c.kind === 'go' && c.hold ? c.hold : 0;
    const b = h(
      'button',
      {
        class: `gd-go${c.kind === 'surprise' ? ' coral' : ''}${hold ? ' gd-hold' : ''}`, type: 'button',
        title: hold ? `Hold ${fmtNum(hold)} s (Enter · pad A)` : undefined,
        onClick: () => this.host.activate(c),
      },
      h('span', { text: hold ? `Hold to ${label.toLowerCase()}` : label }),
      h('b', { text: hold ? '⏻' : '▸' }),
    );
    if (hold) {
      b.addEventListener('pointerdown', (e) => {
        if (e.button === 0) this.host.holdStart?.(c, 'pointer');
      });
      if (this.holdKey === c.key) this.paintHold(c.key, this.holdPct, b);
    }
    return b;
  }

  /** Hold-to-confirm ring: p 0..1 fills it, p < 0 clears it. Cheap when nothing changed. */
  setHold(c: Card | null, p: number): void {
    const key = c && p >= 0 ? c.key : '';
    if (key !== this.holdKey) {
      for (const el of this.holdEls) {
        el.classList.remove('holding');
        el.style.removeProperty('--hold');
      }
      this.holdEls.length = 0;
      this.holdKey = key;
      this.holdPct = -1;
    }
    if (!key) return;
    // a re-render swapped the card / detail button: repaint the new ones
    for (let i = 0; i < this.holdEls.length; i++) if (!this.holdEls[i].isConnected) {
      this.holdEls.length = 0;
      this.holdPct = -1;
      break;
    }
    const q = Math.round(Math.min(1, p) * 200) / 200;
    if (q === this.holdPct && this.holdEls.length) return;
    this.holdPct = q;
    this.paintHold(key, q, this.selected?.key === key ? this.detail.querySelector<HTMLElement>('.gd-go.gd-hold') : null);
  }

  private paintHold(key: string, p: number, go: HTMLElement | null): void {
    const els = this.holdEls;
    const card = this.cardEls.get(key);
    if (card && !els.includes(card)) els.push(card);
    if (go && !els.includes(go)) els.push(go);
    const v = p < 0 ? '0' : String(p);
    for (const el of els) {
      el.classList.add('holding');
      el.style.setProperty('--hold', v);
    }
  }

  /** The hold card that Enter / pad A would act on (focused card, or the detail button's card). */
  holdTarget(): Card | null {
    const a = document.activeElement as HTMLElement | null;
    const c = a && a.classList.contains('gd-go') ? this.selected : this.cardAt(a) ?? (a === this.search || !a || !this.sheet.contains(a) ? this.firstResult() : null);
    return c?.hold && c.kind === 'go' ? c : null;
  }

  /** The card the search box's Enter would run. */
  private firstResult(): Card | null {
    const q = this.host.query.trim();
    const sel = q ? null : this.selected;
    const el = sel ? this.cardEls.get(sel.key) : this.main.querySelector<HTMLElement>(q ? '.gm-row .gc' : '.gm-row:not(.gm-first) .gc');
    return el ? this.cardOf.get(el) ?? null : null;
  }

  /** A needle pointing at the place from where the camera looks, with the distance in words. */
  private compass(ax: number, az: number): HTMLElement | null {
    const b = this.host.bearingTo(ax, az);
    if (!b) return null;
    const needle = h('span', { class: 'gd-needle' });
    needle.style.transform = `rotate(${(-b.rel).toFixed(3)}rad)`;
    return h('div', { class: 'gd-dir' }, h('span', { class: 'gd-dial' }, needle), h('span', { class: 'gd-dtx' }, h('b', { text: b.dist }), h('span', { text: b.words })));
  }

  private optRow(key: string, label: string, chips: { value: string; label: string }[]): HTMLElement {
    const cur = this.host.opt(key);
    return h(
      'div',
      { class: 'gd-opt' },
      h('span', { class: 'gd-ol', text: label }),
      ...chips.map((ch) =>
        h('button', {
          class: `gd-chip${ch.value === cur ? ' on' : ''}`, type: 'button', text: ch.label, 'data-k': key, 'data-v': ch.value,
          onClick: () => {
            this.host.setOpt(key, ch.value);
            this.syncChips();
            if (this.selected && !this.detail.contains(document.activeElement)) this.showDetail(this.selected);
            else if (this.selected) this.refreshCmd(this.selected);
          },
        }),
      ),
    );
  }

  /** Option chips everywhere (tab toolbar + detail strip) follow the saved values (G02: pad LT/RT, clicks). */
  syncChips(): void {
    for (const el of this.sheet.querySelectorAll<HTMLElement>('.gd-chip[data-k]')) {
      const on = this.host.opt(el.dataset.k ?? '') === el.dataset.v;
      if (el.classList.contains('on') !== on) el.classList.toggle('on', on);
    }
  }

  /** The detail strip's command line after an option changed (keeps the focus on the chip you pressed). */
  refreshCmd(c: Card): void {
    const code = this.detail.querySelector('.gd-cmd code');
    if (code) code.textContent = c.command();
  }

  /** A Codex page in the detail strip (phone: a bottom sheet): "opened" = Esc / B come back to the list first. */
  showPage(c: Card): void {
    if (!this.renderCodex(c, true)) return;
    // keyboard / pad: the focus goes to TRY IT (Enter again = try it); touch never moves focus (no scroll jumps)
    const a = document.activeElement;
    if (this.padFocus || a === this.search || (this.host.lastDevice !== 'touch' && a instanceof HTMLElement && this.sheet.contains(a))) {
      (this.detail.querySelector('.gx-try') as HTMLElement | null)?.focus({ preventScroll: true });
    }
  }

  /** G11 · Fill the detail strip with a Codex page (page mode = opened, else the preview of the focused row). */
  private renderCodex(c: Card, open: boolean): boolean {
    const e = registry.codex().find((x) => x.id === c.codexId);
    if (!e) return false;
    const env = this.host.codexEnv?.() ?? null;
    if (!env) return false;
    this.selected = c;
    this.page = open ? c : null;
    for (const el of this.main.querySelectorAll('.gc.sel')) el.classList.remove('sel');
    this.cardEls.get(c.key)?.classList.add('sel');
    const d = this.detail;
    d.classList.toggle('page', open);
    d.classList.add('gx-page');
    d.replaceChildren(
      ...codexPage(e, c.icon || iconOf(e), {
        input: env.input,
        device: this.host.lastDevice,
        phone: this.phone,
        isNew: env.isNew(e.id),
        caption: env.caption(e),
        onTry: () => this.host.tryCodex?.(c) ?? this.host.runCodex(c),
        onBack: open ? () => this.closePage() : null,
        onCopy: (t) => copy(t),
      }),
    );
    d.scrollTop = 0;
    return true;
  }

  closePage(): boolean {
    if (!this.page) return false;
    const c = this.page;
    this.page = null;
    this.showDetail(c);
    this.cardEls.get(c.key)?.focus({ preventScroll: true });
    return true;
  }

  // ─────────────────────────────── input ───────────────────────────────
  private onMainClick(e: MouseEvent): void {
    const t = e.target as HTMLElement;
    const c = this.cardAt(t);
    if (!c) return;
    if (this.lpFired) {
      this.lpFired = false;
      return;
    }
    if (c.kind === 'choice' && c.item) {
      const chip = t.closest('.gc-opt') as HTMLElement | null;
      if (!chip) return;
      const v = chip.dataset.v ?? '';
      try {
        c.item.set?.(v);
      } catch (err) {
        console.error('[god] choice set failed', err);
      }
      for (const o of chip.parentElement?.children ?? []) o.classList.toggle('on', o === chip);
      this.host.itemChanged(c, true);
      return;
    }
    if (c.kind === 'slider') return;
    this.host.activate(c);
  }

  /** Phone long-press = select (detail strip / bottom bar) without doing it. */
  private onPress(e: PointerEvent): void {
    this.lpFired = false;
    const c = this.cardAt(e.target);
    if (c?.hold && e.button === 0 && this.host.holdStart?.(c, 'pointer')) {
      window.clearTimeout(this.lpTimer);
      if (!this.phone || this.selected?.key !== c.key) this.showDetail(c);
      return;
    }
    if (e.pointerType === 'mouse') return;
    if (!c || c.kind === 'slider' || c.kind === 'choice') return;
    window.clearTimeout(this.lpTimer);
    this.lpTimer = window.setTimeout(() => {
      this.lpFired = true;
      this.showDetail(c);
      try {
        navigator.vibrate?.(14);
      } catch {
        /* unsupported */
      }
    }, Number(GOD.longPressMs) || 420);
  }

  private onRange(e: Event): void {
    const r = e.target as HTMLInputElement;
    if (!r.classList?.contains('gc-range')) return;
    const c = this.cardAt(r);
    if (!c?.item) return;
    const v = Number(r.value);
    try {
      c.item.set?.(v);
    } catch (err) {
      console.error('[god] slider set failed', err);
    }
    const out = r.parentElement?.querySelector('.gc-val');
    const card = this.cardEls.get(c.key);
    const w = card ? this.widgetOf.get(card) : undefined;
    if (out) out.textContent = w?.format ? w.format(v) : fmtNum(v);
    w?.refresh?.(v);
    this.host.itemChanged(c, false);
  }

  /** Keyboard / pad: nudge a focused range by its step. */
  nudge(r: HTMLInputElement, d: number): void {
    const step = Number(r.step) || 0.01;
    const per = Number(r.dataset.nudge) || step * (step < 0.05 ? 5 : 1); // G10: a widget's own step (the dial: 15 min)
    const v = Math.max(Number(r.min), Math.min(Number(r.max), Number(r.value) + d * per));
    r.value = String(v);
    r.dispatchEvent(new Event('input', { bubbles: true }));
  }

  /** Keep switches / sliders / choices in step with the game (4 Hz while open; DOM writes only on change). */
  refreshLive(force = false, dt = 0): void {
    for (const wc of this.widgetCards) if (wc.el.isConnected) wc.w.refresh?.(readNum(wc.it));
    this.liveT -= dt;
    if (!force && this.liveT > 0) return;
    this.liveT = 0.25;
    const ts = this.host.timeScale();
    const tt = ts < 0.005 ? '🧊 frozen' : ts < 0.995 ? `⏱ ${Math.round(ts * 100)} %` : '';
    if (this.timeChip.textContent !== tt) this.timeChip.textContent = tt;
    this.refreshTabLive();
    for (const [, el] of this.cardEls) {
      const c = this.cardOf.get(el);
      const it = c?.item;
      if (!it) continue;
      if (c.kind === 'toggle') {
        const sw = el.querySelector('.gc-sw');
        const on = readBool(it);
        if (sw && sw.classList.contains('on') !== on) sw.classList.toggle('on', on);
      } else if (c.kind === 'slider') {
        const r = el.querySelector('.gc-range') as HTMLInputElement | null;
        const w = this.widgetOf.get(el); // (its widget refreshed above, every frame)
        if (!r || document.activeElement === r) continue;
        const v = readNum(it);
        if (Math.abs(Number(r.value) - v) > 1e-6) {
          r.value = String(v);
          const out = el.querySelector('.gc-val');
          if (out) out.textContent = w?.format ? w.format(v) : fmtNum(v);
        }
      } else if (c.kind === 'choice') {
        const cur = readStr(it);
        for (const o of el.querySelectorAll<HTMLElement>('.gc-opt')) {
          const on = o.dataset.v === cur;
          if (o.classList.contains('on') !== on) o.classList.toggle('on', on);
        }
      }
    }
  }

  /** The live banner and the tab pills (not while searching: the pills show the match counts then). */
  private refreshTabLive(): void {
    const { host } = this;
    if (host.query.trim()) return;
    for (const [id, t] of this.tabBtns) {
      const b = host.tabBadge(id);
      if (t.n.textContent !== b) t.n.textContent = b;
    }
    const L = this.liveEl;
    if (!L || L.tab !== host.tab) return;
    const l = host.tabLive(L.tab);
    if (!l) return;
    if (L.ic.textContent !== l.icon) L.ic.textContent = l.icon;
    if (L.tt.textContent !== l.title) L.tt.textContent = l.title;
    if (L.tx.textContent !== l.text) L.tx.textContent = l.text;
    if (L.el.style.getPropertyValue('--a') !== l.accent) L.el.style.setProperty('--a', l.accent);
  }

  /** Re-mark the stars after a favourite changed (no full render). */
  markFav(c: Card): void {
    const el = this.cardEls.get(c.key);
    const on = this.host.isFav(c.key);
    if (el) {
      const s = el.querySelector('.gc-star');
      if (on && !s) el.append(h('span', { class: 'gc-star', text: '★' }));
      else if (!on) s?.remove();
    }
    if (this.selected === c && !this.page) this.showDetail(c);
  }

  /** The card you picked flies at the screen as the menu drops away ("you dive into it"). */
  launch(c: Card): void {
    const el = this.cardEls.get(c.key);
    const root = this.el.parentElement;
    if (!el || !el.isConnected || !root) return;
    const r = el.getBoundingClientRect();
    if (r.width < 4) return;
    const fly = h('div', { class: 'feat-god-fly', 'data-feature': 'god', 'aria-hidden': 'true' }, h('span', { class: 'gf-ic', text: c.icon }), h('span', { class: 'gf-nm', text: c.name }));
    fly.style.cssText = `left:${r.left}px;top:${r.top}px;width:${r.width}px;height:${r.height}px;--a:${c.accent}`;
    root.append(fly);
    const dx = window.innerWidth / 2 - (r.left + r.width / 2);
    const dy = window.innerHeight * 0.46 - (r.top + r.height / 2);
    void fly.offsetWidth; // commit the start pose, then fly
    fly.style.transform = `translate(${dx.toFixed(1)}px, ${dy.toFixed(1)}px) scale(2.3)`;
    fly.style.opacity = '0';
    window.setTimeout(() => fly.remove(), 560);
  }

  /** Flash a card (it just ran). */
  flash(c: Card): void {
    const el = this.cardEls.get(c.key);
    if (!el) return;
    el.classList.remove('ran');
    void el.offsetWidth;
    el.classList.add('ran');
  }

  // ─────────────────────────────── keyboard / pad navigation ───────────────────────────────
  private focusables(): HTMLElement[] {
    return Array.from(this.sheet.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((el) => el.getClientRects().length > 0 && !el.closest('[hidden]'));
  }

  /** Geometric focus move (like the UI's MenuNav), inside the sheet. */
  move(dir: Dir): void {
    const cur = document.activeElement as HTMLElement | null;
    if (!cur || !this.sheet.contains(cur) || cur === this.search) {
      if (dir === 'down' || !cur || cur !== this.search) this.focusFirstResult();
      return;
    }
    const r = cur.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    let best: HTMLElement | null = null;
    let bestScore = Infinity;
    for (const el of this.focusables()) {
      if (el === cur) continue;
      const q = el.getBoundingClientRect();
      const x = q.left + q.width / 2 - cx;
      const y = q.top + q.height / 2 - cy;
      const main = dir === 'up' ? -y : dir === 'down' ? y : dir === 'left' ? -x : x;
      const cross = dir === 'up' || dir === 'down' ? Math.abs(x) : Math.abs(y);
      if (main <= 4) continue;
      const score = main + cross * 2.2;
      if (score < bestScore) {
        bestScore = score;
        best = el;
      }
    }
    if (best) {
      best.focus({ preventScroll: true });
      best.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    } else if (dir === 'up') this.search.focus({ preventScroll: true });
  }

  focusFirstResult(): void {
    const el = this.main.querySelector<HTMLElement>('.gm-row:not(.gm-first) .gc') ?? this.main.querySelector<HTMLElement>('.gm-row .gc');
    const target = el?.matches('.gc-slider') ? el.querySelector<HTMLElement>('.gc-range') : el?.matches('.gc-choice') ? el.querySelector<HTMLElement>('.gc-opt') : el;
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  /** Enter / A on whatever has focus (the search box: the first result). */
  activateFocused(): void {
    const a = document.activeElement as HTMLElement | null;
    if (!a || !this.sheet.contains(a) || a === this.search) {
      this.activateFirst();
      return;
    }
    if (a.classList.contains('gc-range')) return;
    a.click();
  }

  activateFirst(): void {
    const q = this.host.query.trim();
    const sel = q ? null : this.selected;
    const el = sel ? this.cardEls.get(sel.key) : this.main.querySelector<HTMLElement>(q ? '.gm-row .gc' : '.gm-row:not(.gm-first) .gc');
    const c = el ? this.cardOf.get(el) : null;
    if (c && c.kind !== 'slider' && c.kind !== 'choice') this.host.activate(c);
    else el?.focus({ preventScroll: true });
  }

  /** The card under keyboard / pad focus (or the selected one). */
  focusedCard(): Card | null {
    return this.cardAt(document.activeElement) ?? this.selected;
  }

  /** Type-to-search from the grid: the character goes to the search box. */
  typeChar(ch: string): void {
    this.search.focus({ preventScroll: true });
    this.search.value += ch;
    this.host.setQuery(this.search.value);
  }

  setSearchText(q: string): void {
    if (this.search.value !== q) this.search.value = q;
  }

  scrollBy(px: number): void {
    if (px) this.main.scrollTop += px;
  }

  refreshHints(): void {
    const dev = this.host.lastDevice;
    let t = '';
    const codex = this.host.tab === 'codex' && !this.host.query.trim();
    if (codex) {
      if (this.phone) t = 'Tap a page · TRY IT at the bottom of the page · ✕ or tap outside to close';
      else if (dev === 'gamepad' || this.padFocus) t = 'D-pad browse · A open · X TRY IT · B back · LB / RB tabs · View + D-pad ↓ closes';
      else t = 'Type to search · ↑↓ pages · Enter open · T TRY IT · Esc back · F1 closes';
      if (this.hints.textContent !== t) this.hints.textContent = t;
      return;
    }
    if (this.phone) t = 'Tap = do it · long-press = options · ✕ or tap outside to close';
    else if (dev === 'gamepad' || this.padFocus) t = `D-pad / stick move · A go · B back · LB / RB tabs · Y ★ favourite${this.host.tab === 'teleport' ? ' · LT / RT arrival height' : this.host.tab === 'spawn' ? ' · LT / RT count' : ''} · right stick scrolls · View closes`;
    else t = 'Type to search · ↑↓←→ / WASD move · Enter go · Q / E or 1–8 tabs · F ★ · Backspace back · Tab / Esc close';
    if (this.hints.textContent !== t) this.hints.textContent = t;
  }

  dispose(): void {
    this.hide();
    this.el.remove();
  }
}

/** Children without the nulls (replaceChildren takes nodes only). */
function kids(...xs: (Node | null | undefined | false)[]): Node[] {
  const out: Node[] = [];
  for (const x of xs) if (x) out.push(x);
  return out;
}

function copy(text: string): void {
  try {
    void navigator.clipboard?.writeText(text);
  } catch {
    /* no clipboard */
  }
}

/** G12: a card's picture in its icon box (wonder thumbnails). */
function withThumb(c: Card, el: HTMLElement): HTMLElement {
  if (!c.thumb) return el;
  el.classList.add('gc-thumb');
  try {
    c.thumb(el);
  } catch {
    /* the icon stays */
  }
  return el;
}
