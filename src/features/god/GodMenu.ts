import './god.css';
import * as THREE from 'three';
import { formatDistance } from '../../nav/format';
import { isMobileDevice } from '../../core/Quality';
import type { FeatureSave } from '../../core/Save';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { registry, type CodexEntry } from '../../game/registry';
import { uiSound } from '../../ui/widgets';
import { GOD } from './config';
import { GodView, type GodHost } from './GodView';
import { hayOf, isTab, OPTIONS, SAVE_DEFAULTS, sortCards, TABS, tabDef, type BuildEnv, type Card, type CardExtra, type GodSave, type TabId, type TabLive } from './model';
import { pickSurprise, type Surprise } from './surprise';
import { becomeCards } from './tabs/become';
import { chaosBadge, chaosLive } from './tabs/chaos';
import { physicsBadge, physicsLive } from './tabs/physics';
import { codexCards } from './tabs/codex';
import { itemCards } from './tabs/items';
import { spawnBadge, spawnCards, spawnLive } from './tabs/spawn';
import { coordCard, teleportCards } from './tabs/teleport';
import { tryThisCards } from './tabs/trythis';
import { len2 } from '../../core/math';
import { rumble } from '../slowmo/pad';

type HoldSrc = 'pointer' | 'key' | 'pad';

const OWNER = 'god';
const fmtS = (s: number) => (Number.isInteger(s) ? String(s) : s.toFixed(1));
export const ACTION = 'god.menu';
/** GodItems of the menu itself: they never close it. */
const STAY_IDS = new Set(['god.stayOpen', 'god.freeze']);

/** Public API (ctx.features.god): other features open the menu on a tab, ask if it is up, roll a surprise. */
export interface GodApi {
  readonly isOpen: boolean;
  readonly tab: TabId;
  open(tab?: TabId): string;
  close(): void;
  surprise(seed?: number): string;
  /** G11: open on the Codex tab (F1), optionally on one entry's page. */
  openCodex(id?: string): string;
  /**
   * T2-N06 storyboard: pick mode. Opens the menu; the next card tapped is NOT run: cb gets its gca command (and name /
   * icon / tab), then the menu closes. Closing without a pick calls cb(null).
   */
  pick?(cb: (c: { command: string; name: string; icon: string; tab: string } | null) => void, tab?: TabId): string;
  /**
   * T2-N09 · the pad POWER chord (View + RB, action `god.power`, registered here once) belongs to the god power used
   * last: every power feature calls `usePower('<feature>')` when it is used (key, menu card, command) and reads the
   * chord only while `power === '<feature>'` (null = nobody yet: the first registered power may take it).
   */
  readonly power: string | null;
  usePower(id: string): void;
}

/** T2-N09 · the shared pad chord of the T2 god powers (strings, portals, stasis…). */
export const POWER_ACTION = 'god.power';

/**
 * G01 · God menu controller: Tab / pad View tap / ☰ toggles it in the driving state. Opening holds the world at
 * CONFIG.features.god.menuTimeScale (ramped in real time over openMs), blocks gameplay input ('god' owner) and shows
 * the view; closing ramps time back to 1 within closeRampS and unblocks. Keys go through a window capture listener
 * while open (type to search, WASD / arrows, Enter, Q/E / 1–8, F star, R reset, N map), the pad is polled here (the
 * Game hook drops core triggers while a menu blocks input). Every card is a gca command; the view shows it.
 */
export class GodMenu implements FeatureSystem, GodHost, GodApi {
  readonly name = 'god';
  private view: GodView | null = null;
  private openFlag = false;
  tab: TabId = 'teleport';
  query = '';
  private store: FeatureSave<GodSave>;
  private cache = new Map<TabId, { v: number; open: number; x: number; cards: Card[] }>();
  private opens = 0;
  // time-scale ramp (real time)
  private tCur = 1;
  private tFrom = 1;
  private tTo = 1;
  private tT = 0;
  private tDur = 0;
  private holding = false;
  // pad
  private padPrev: boolean[] = [];
  private padDir: 'up' | 'down' | 'left' | 'right' | null = null;
  private padRepeat = 0;
  private surpriseNext: Surprise | null = null;
  private offs: (() => void)[] = [];
  private keyBound = false;
  /** Hold-to-confirm in progress (Card.hold, real seconds). */
  private hold: { card: Card; t: number; dur: number; src: HoldSrc; step: number } | null = null;
  /** performance.now() when the last hold ended (the click that follows a release is not a tap). */
  private holdEndedAt = -1e9;
  private tmpDir = new THREE.Vector3();

  constructor(private ctx: GameContext) {
    this.store = ctx.save.feature<GodSave>('god', SAVE_DEFAULTS);
    const last = this.store.data.lastTab;
    this.tab = isTab(last) ? last : 'teleport';
    ctx.input.registerAction(ACTION, { label: 'God menu', keys: ['Tab'], pad: ['GOD'], touch: 'god', modes: 'all', ui: true });
    ctx.input.registerAction(POWER_ACTION, { label: 'God power (the one used last): tap / hold', pad: ['POWER'], modes: 'all', kind: 'hold' });
    // tap = the menu (on release), long-press 450 ms = G03's Become quick list (a fan of 8 big tiles on the right)
    ctx.ui.addButton({ id: ACTION, slot: 'god', icon: '☰', label: 'GOD', modes: 'all', action: ACTION, onLongPress: () => void ctx.features.become?.quick(true, true), longPressMs: 450 });
  }

  init(): void {
    const { ctx } = this;
    if (!this.keyBound) {
      this.keyBound = true;
      window.addEventListener('keydown', this.onKey, true);
      window.addEventListener('keyup', this.onKeyUp, true);
      window.addEventListener('blur', this.onBlur);
    }
    this.offs.push(
      ctx.events.on('stateChanged', ({ to }) => {
        if (to !== 'driving' && this.openFlag) this.close(true);
      }),
    );
  }

  // ─────────────────────────────── GodApi ───────────────────────────────
  power: string | null = null;

  usePower(id: string): void {
    this.power = id;
  }

  get isOpen(): boolean {
    return this.openFlag;
  }

  get lastDevice(): 'keyboard' | 'touch' | 'gamepad' {
    return this.ctx.input.lastDevice;
  }

  /** Open (starting play / resuming first), optionally on a tab. Returns a report for the agent. */
  open(tab?: TabId): string {
    const { ctx } = this;
    const st = ctx.game.state;
    if (st === 'paused') {
      if (ctx.nav?.mapOpen) {
        const n = ctx.nav as { dismissMap?: () => void };
        if (n.dismissMap) n.dismissMap();
        else ctx.nav.closeMap();
      }
      if (ctx.game.state === 'paused') ctx.game.resume();
    } else if (st === 'title' || st === 'menu') ctx.game.play();
    if (ctx.game.state !== 'driving') return 'error: the god menu opens while playing';
    if (tab) this.tab = tab;
    if (this.openFlag) {
      this.syncVisit();
      this.view?.render();
      return this.report();
    }
    if (ctx.replay?.active) ctx.replay.stop();
    if (ctx.nav?.mapOpen) ctx.nav.closeMap();
    this.openFlag = true;
    this.opens++;
    ctx.game.blockInput(OWNER, true);
    ctx.input.clearActions();
    this.ramp(this.targetScale(), GOD.openMs / 1000);
    this.surpriseNext = null;
    if (!this.view) {
      this.view = new GodView(this);
      (document.getElementById('ui-root') ?? document.body).append(this.view.el);
    }
    const dev = ctx.input.lastDevice;
    this.syncVisit();
    this.view.setSearchText(this.query);
    this.view.show(this.phoneLayout());
    this.view.autofocus(dev);
    this.padPrev = [];
    this.padDir = null;
    uiSound('confirm');
    ctx.events.emit('vibrate', { pattern: 12 });
    ctx.events.emit('god.opened', { tab: this.tab });
    return this.report();
  }

  /** T2-N06: pick mode (see GodApi.pick). */
  private picker: ((c: { command: string; name: string; icon: string; tab: string } | null) => void) | null = null;
  pick(cb: (c: { command: string; name: string; icon: string; tab: string } | null) => void, tab?: TabId): string {
    const prev = this.picker;
    this.picker = null;
    prev?.(null);
    const r = this.open(tab);
    if (r.startsWith('error')) {
      cb(null);
      return r;
    }
    this.picker = cb;
    this.ctx.events.emit('toast', { text: '🎬 Storyboard: tap a card to make it a beat', ms: 2200 });
    return 'pick a card';
  }

  close(instant = false): void {
    if (!this.openFlag) return;
    const { ctx } = this;
    if (this.picker) {
      const cb = this.picker;
      this.picker = null;
      setTimeout(() => cb(null), 0);
    }
    this.cancelHold();
    this.openFlag = false;
    this.syncVisit();
    ctx.game.blockInput(OWNER, false);
    if (instant) this.releaseTime();
    else this.ramp(1, Math.max(0.01, GOD.closeRampS));
    this.view?.hide();
    ctx.input.clearActions();
    this.store.update((d) => (d.lastTab = this.tab));
    ctx.events.emit('god.closed', {});
  }

  toggle(): void {
    if (this.openFlag) {
      uiSound('back');
      this.close();
    } else this.open();
  }

  surprise(seed?: number): string {
    const s = Number.isFinite(seed) ? pickSurprise(this.ctx, Math.floor(Math.abs(seed!))) : this.rollSurprise();
    return this.playSurprise(s);
  }

  /** G11 · F1 / `codex open <id>`: the menu on the Codex tab (search cleared), optionally on an entry's page. */
  openCodex(id?: string): string {
    if (this.query) {
      this.query = '';
      this.view?.setSearchText('');
    }
    const r = this.open('codex');
    if (r.startsWith('error')) return r;
    if (!id) return `Codex open · ${this.cards('codex').length} pages`;
    const card = this.cards('codex').find((c) => c.codexId === id);
    if (!card || !this.view) return `error: no Codex page "${id}"`;
    this.view.showPage(card);
    return `Codex page ${id} (${card.name}) open`;
  }

  /** G11 · The Codex is "visited" while the menu shows its tab: NEW badges clear when the visit ends. */
  private syncVisit(): void {
    this.ctx.features.codex?.visit(this.openFlag && this.tab === 'codex');
  }

  /** G11 · What the view needs for a Codex page (live bindings, NEW, the caption TRY IT will show). */
  codexEnv(): { input: GameContext['input']; isNew(id: string): boolean; caption(e: CodexEntry): string } {
    const cx = this.ctx.features.codex;
    return { input: this.ctx.input, isNew: (id) => !!cx?.isNew(id), caption: (e) => cx?.mainControl(e) ?? '' };
  }

  /** G11 · T / pad X / the page's button: the TRY IT of a Codex card (the menu closes first). */
  tryCodex(card: Card | null): boolean {
    if (!card || card.kind !== 'codex' || !card.codexId) return false;
    const e = registry.codex().find((x) => x.id === card.codexId);
    if (!e?.tryIt) {
      this.ctx.events.emit('toast', { text: `${card.name}: no TRY IT scene yet`, ms: 1600 });
      return true;
    }
    this.runCodex(card);
    return true;
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  update(): void {
    /* everything runs in uiUpdate (real time, every state) */
  }

  uiUpdate(realDt: number): void {
    const { ctx } = this;
    if (ctx.input.pressed(ACTION)) {
      if (this.openFlag) {
        uiSound('back');
        this.close();
      } else if (ctx.game.state === 'driving' || ctx.game.state === 'paused') this.open();
    }
    if (this.holding) this.stepTime(realDt);
    if (!this.openFlag || !this.view) return;
    this.pollPad(realDt);
    if (this.hold) this.stepHold(realDt);
    this.view.refreshLive(false, realDt);
  }

  private targetScale(): number {
    return this.store.data.freeze ? 0 : Math.max(0, Math.min(1, Number(GOD.menuTimeScale) || 0));
  }

  private ramp(to: number, dur: number): void {
    this.tFrom = this.tCur;
    this.tTo = to;
    this.tT = 0;
    this.tDur = Math.max(0.001, dur);
    this.holding = true;
    this.stepTime(0);
  }

  private stepTime(dt: number): void {
    this.tT += dt;
    const k = Math.min(1, this.tT / this.tDur);
    const e = 1 - (1 - k) * (1 - k);
    this.tCur = this.tFrom + (this.tTo - this.tFrom) * e;
    if (k >= 1 && !this.openFlag && this.tTo >= 1) {
      this.releaseTime();
      return;
    }
    this.ctx.game.holdTimeScale(OWNER, this.tCur);
  }

  private releaseTime(): void {
    this.holding = false;
    this.tCur = 1;
    this.ctx.game.holdTimeScale(OWNER, null);
  }

  /** The freeze option changed while open: glide to the new target. */
  refreshTime(): void {
    if (this.openFlag) this.ramp(this.targetScale(), 0.15);
  }

  private phoneLayout(): boolean {
    const small = window.innerWidth < 760 || window.innerHeight < 470;
    return small || this.ctx.input.lastDevice === 'touch' || (isMobileDevice() && this.ctx.input.lastDevice !== 'gamepad');
  }

  // ─────────────────────────────── cards ───────────────────────────────
  private env(): BuildEnv {
    const { ctx } = this;
    let x = 0;
    let z = 0;
    try {
      const h = ctx.control.handoff();
      x = h.position.x + ctx.origin.offset.x;
      z = h.position.z + ctx.origin.offset.z;
    } catch {
      /* not playing */
    }
    return { ctx, opt: (k) => this.opt(k), here: { x, z }, units: ctx.settings.values.units };
  }

  /** Live content a tab shows besides the registries (G14: the saved bookmarks on the Teleport tab). */
  private extraVersion(tab: TabId): number {
    // G04: the Again / Clear cards follow the log · G05: the crowd housekeeping cards follow the painted strokes
    if (tab === 'spawn') return (this.ctx.features.spawn?.version ?? 0) + (this.ctx.features.crowdbrush?.version ?? 0) * 100003 + (this.ctx.features.clones?.version ?? 0) * 7919;
    if (tab === 'codex') return this.ctx.features.codex?.visits ?? 0; // G11: NEW badges per visit
    if (tab === 'chaos') return this.ctx.features.trythis?.version ?? 0; // G13: Again / Remix follow the last run
    return tab === 'teleport' ? this.ctx.features.bookmarks?.version ?? 0 : 0;
  }

  cards(tab: TabId): Card[] {
    const c = this.cache.get(tab);
    const x = this.extraVersion(tab);
    if (c && c.v === registry.version && c.open === this.opens && c.x === x) return c.cards;
    const env = this.env();
    let cards: Card[] = [];
    try {
      if (tab === 'teleport') cards = teleportCards(env);
      else if (tab === 'become') cards = becomeCards(env);
      else if (tab === 'spawn') cards = spawnCards(env);
      else if (tab === 'codex') cards = codexCards(env);
      else if (tab === 'chaos') cards = [...tryThisCards(env, () => this.surprise()), ...itemCards(env, tab)];
      else cards = itemCards(env, tab);
    } catch (err) {
      console.error(`[god] ${tab} cards failed`, err);
    }
    sortCards(cards);
    this.cache.set(tab, { v: registry.version, open: this.opens, x, cards });
    return cards;
  }

  private find(key: string): Card | null {
    const tab = key.slice(0, key.indexOf(':'));
    if (!isTab(tab)) return null;
    return this.cards(tab).find((c) => c.key === key) ?? null;
  }

  searchAll(q: string): { tab: TabId; cards: Card[]; total: number }[] {
    const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
    if (!terms.length) return [];
    const out: { tab: TabId; cards: Card[]; total: number }[] = [];
    const per = Math.max(4, Math.round(Number(GOD.searchPerTab) || 24));
    for (const t of TABS) {
      const hits: { c: Card; s: number }[] = [];
      for (const c of this.cards(t.id)) {
        let ok = true;
        for (const w of terms) if (!c.hay.includes(w)) {
          ok = false;
          break;
        }
        if (!ok) continue;
        const n = c.name.toLowerCase();
        const s = n.startsWith(terms[0]) ? 0 : n.includes(terms[0]) ? 1 : c.id.includes(terms[0]) ? 2 : 3;
        hits.push({ c, s });
      }
      // G02: "12000 -40000" = a Go to X Z card on top of the Teleport results (Enter in the search box goes)
      const at = t.id === 'teleport' ? coordCard(this.env(), q) : null;
      if (at) hits.unshift({ c: at, s: -1 });
      if (!hits.length) continue;
      hits.sort((a, b) => a.s - b.s);
      out.push({ tab: t.id, cards: hits.slice(0, per).map((x) => x.c), total: hits.length });
    }
    // the coordinates card leads the whole result list
    const i = out.findIndex((r) => r.tab === 'teleport' && r.cards[0]?.id === 'at');
    if (i > 0) out.unshift(out.splice(i, 1)[0]);
    // G11: searching from the Codex (F1, /) = its pages first
    const ci = this.tab === 'codex' && i <= 0 ? out.findIndex((r) => r.tab === 'codex') : -1;
    if (ci > 0) out.unshift(out.splice(ci, 1)[0]);
    return out;
  }

  recents(tab: TabId): Card[] {
    const out: Card[] = [];
    const max = Math.max(1, Math.round(Number(GOD.recentMax) || 8));
    for (const k of this.store.data.recent) {
      if (!k.startsWith(`${tab}:`)) continue;
      const c = this.find(k);
      if (c) out.push(c);
      if (out.length >= max) break;
    }
    return out;
  }

  favs(tab: TabId): Card[] {
    const out: Card[] = [];
    for (const k of this.store.data.fav) {
      if (!k.startsWith(`${tab}:`)) continue;
      const c = this.find(k);
      if (c) out.push(c);
    }
    return out;
  }

  isFav(key: string): boolean {
    return this.store.data.fav.includes(key);
  }

  toggleFav(card: Card): void {
    if (card.kind === 'surprise') return;
    const on = !this.isFav(card.key);
    this.store.update((d) => {
      d.fav = d.fav.filter((k) => k !== card.key);
      if (on) d.fav.unshift(card.key);
    });
    uiSound('toggle');
    this.ctx.events.emit('toast', { text: on ? `★ ${card.name} (favourite)` : `☆ ${card.name}`, ms: 900 });
    if (this.view) {
      this.view.markFav(card);
      if (!this.query) this.rerenderKeepFocus();
    }
  }

  opt(key: string): string {
    const v = this.store.data.opts[key];
    if (v !== undefined) return v;
    for (const sets of Object.values(OPTIONS)) for (const s of sets ?? []) if (s.key === key) return s.def;
    return '';
  }

  setOpt(key: string, v: string): void {
    this.store.update((d) => (d.opts[key] = v));
    uiSound('click');
  }

  /** Step an option set's chip (pad LT / RT): the chips and the detail strip follow, a toast says which. */
  cycleOpt(key: string, d: number): void {
    let set: { label: string; chips: { value: string; label: string }[] } | undefined;
    for (const sets of Object.values(OPTIONS)) for (const o of sets ?? []) if (o.key === key) set = o;
    if (!set || !set.chips.length) return;
    const n = set.chips.length;
    const i = set.chips.findIndex((c) => c.value === this.opt(key));
    const next = set.chips[(((i < 0 ? 0 : i) + d) % n + n) % n];
    this.setOpt(key, next.value);
    const v = this.view;
    if (v) {
      v.syncChips();
      if (v.selected) v.refreshCmd(v.selected);
    }
    this.ctx.events.emit('toast', { text: `${set.label}: ${next.label}`, ms: 800 });
  }

  /** SURPRISE ME (first card of every tab): the seed of the next roll is shown in its command. */
  surpriseCard(): Card {
    if (this.tab === 'codex') return this.tourCard();
    const card: Card = {
      key: 'surprise:me',
      tab: this.tab,
      id: 'surprise',
      group: 'Surprise',
      groupRank: -1,
      icon: '🎲',
      name: 'SURPRISE ME',
      hint: 'a place, a machine and a burst of chaos',
      detail: 'One tap: a random place, a random machine and a burst of things to crash into, all at once. Every surprise is a seed: the command below brings this exact one back.',
      kind: 'surprise',
      feature: 'god',
      hay: hayOf('surprise random dice'),
      accent: '#ff7a6b',
      command: () => `surprise ${this.peekSurprise().seed}`,
      run: () => this.playSurprise(this.peekSurprise()),
    };
    return card;
  }

  /** G11 · ✨ WHAT'S NEW beside the tour: the pages added since your last visit, played as a reel. */
  leadCards(tab: TabId): Card[] {
    if (tab !== 'codex') return [];
    const cx = this.ctx.features.codex;
    const n = cx ? cx.newScenes().length : 0;
    if (!n) return [];
    return [
      {
        key: 'surprise:new',
        tab: 'codex',
        id: 'new',
        group: 'Surprise',
        groupRank: -1,
        icon: '✨',
        name: "WHAT'S NEW",
        hint: `${n} new scene${n > 1 ? 's' : ''} since your last visit`,
        detail: `Everything that landed since you last opened the Codex, played back to back as a reel: ${cx!.newScenes().map((e) => e.title).join(' · ')}. Any key, tap or button gives you the controls back.`,
        kind: 'surprise',
        feature: 'codex',
        hay: hayOf('new whats new reel tour codex'),
        accent: '#ffe39a',
        goLabel: 'Play the reel',
        command: () => 'codex tour new',
        run: () => cx!.tourNew(),
      },
    ];
  }

  /** G11 · The Codex tab's first card: SURPRISE TOUR (5 random TRY IT scenes back to back, a trailer of the game). */
  private tourCard(): Card {
    const n = 5;
    return {
      key: 'surprise:tour',
      tab: 'codex',
      id: 'tour',
      group: 'Surprise',
      groupRank: -1,
      icon: '🎬',
      name: 'SURPRISE TOUR',
      hint: `${n} random TRY IT scenes, hands off`,
      detail: `A self-running trailer of the whole game: ${n} random TRY IT scenes back to back, 20 s each, a title card with the feature's name between them and slow motion on the big hit of each. Any key, tap or button gives you the controls back.`,
      kind: 'surprise',
      feature: 'codex',
      hay: hayOf('surprise tour trailer random codex'),
      accent: '#b8a6e8',
      goLabel: 'Start the tour',
      command: () => `codex tour ${n}`,
      run: () => {
        const cx = this.ctx.features.codex;
        return cx ? cx.tour(n) : this.ctx.commands.run(`codex tour ${n}`);
      },
    };
  }

  private peekSurprise(): Surprise {
    if (!this.surpriseNext) this.surpriseNext = this.rollSurprise();
    return this.surpriseNext;
  }

  private rollSurprise(): Surprise {
    const n = this.store.data.rolls + 1;
    this.store.update((d) => (d.rolls = n));
    // a fresh, short, readable seed each time (1–99999)
    const seed = 1 + (Math.floor(Math.random() * 99991) + n * 7919) % 99999;
    return pickSurprise(this.ctx, seed);
  }

  private playSurprise(s: Surprise): string {
    const { ctx } = this;
    this.surpriseNext = null;
    if (this.openFlag) this.close();
    if (ctx.game.state === 'paused') ctx.game.resume();
    else if (ctx.game.state !== 'driving') ctx.game.play();
    ctx.events.emit('toast', { text: `🎲 ${s.title}`, ms: 2600 });
    console.info(`[god] surprise ${s.seed}: ${s.script}`);
    const rep = ctx.commands.run(s.script);
    return `surprise ${s.seed}: ${s.title}\nscript: ${s.script}\n${rep}`;
  }

  // ─────────────────────────────── hold-to-confirm ───────────────────────────────
  /** A press began on a hold card: the ring fills in real time while it stays down (stepHold). */
  holdStart(card: Card, src: HoldSrc): boolean {
    const dur = card.kind === 'go' ? Number(card.hold) : 0;
    if (!(dur > 0) || !this.openFlag) return false;
    if (this.hold) return this.hold.card.key === card.key;
    this.hold = { card, t: 0, dur, src, step: 0 };
    this.view?.setHold(card, 0);
    uiSound('click');
    this.ctx.events.emit('vibrate', { pattern: 8 });
    return true;
  }

  /** The press of `src` ended: before the ring is full that is a "no". */
  holdEnd(src: HoldSrc): void {
    const h = this.hold;
    if (!h || h.src !== src) return;
    const tap = h.t < 0.3;
    this.cancelHold();
    if (tap) this.ctx.events.emit('toast', { text: `${h.card.icon} Hold ${fmtS(h.dur)} s to confirm ${h.card.name}`, ms: 1600 });
    else uiSound('back');
  }

  private cancelHold(): void {
    if (!this.hold) return;
    this.hold = null;
    this.holdEndedAt = performance.now();
    this.view?.setHold(null, -1);
  }

  private stepHold(dt: number): void {
    const h = this.hold;
    if (!h) return;
    if (h.src === 'pad') {
      const gp = navigator.getGamepads?.() ?? [];
      let down = false;
      for (const g of gp) if (g && g.connected) {
        down = !!g.buttons[0]?.pressed;
        break;
      }
      if (!down) {
        this.holdEnd('pad');
        return;
      }
    }
    h.t += Math.min(0.1, Math.max(0, dt));
    const p = Math.min(1, h.t / h.dur);
    this.view?.setHold(h.card, p);
    // rising heartbeat: 4 ticks, each harder (phone buzz + pad rumble)
    const step = Math.floor(p * 4);
    if (step > h.step && p < 1) {
      h.step = step;
      uiSound('click');
      this.ctx.events.emit('vibrate', { pattern: 10 + step * 8 });
      if (h.src === 'pad') rumble(70 + step * 20, 0.15 + step * 0.18, 0.3 + step * 0.15);
    }
    if (p < 1) return;
    const card = h.card;
    this.hold = null;
    this.holdEndedAt = performance.now();
    this.ctx.events.emit('vibrate', { pattern: [30, 40, 90] });
    if (h.src === 'pad') rumble(260, 1, 1);
    this.activate(card, true);
    this.view?.setHold(null, -1);
  }

  // ─────────────────────────────── actions ───────────────────────────────
  activate(card: Card, confirmed = false): void {
    const { ctx } = this;
    if (card.kind === 'go' && card.hold && !confirmed) {
      // a hold card: clicks, Enter and A only start / end holds; the click after a release is ignored
      if (!this.hold && performance.now() - this.holdEndedAt > 450) ctx.events.emit('toast', { text: `${card.icon} Hold ${fmtS(card.hold)} s to confirm ${card.name}`, ms: 1600 });
      return;
    }
    if (card.kind === 'codex') {
      this.view?.showPage(card);
      uiSound('click');
      return;
    }
    if (card.kind === 'slider' || card.kind === 'choice') return;
    if (this.picker) {
      // T2-N06 pick mode: hand the card's command to the storyboard instead of running it
      const cmd = card.command();
      if (!cmd) {
        ctx.events.emit('toast', { text: `⚠ ${card.name} has no command to put in a beat`, ms: 1600 });
        return;
      }
      const cb = this.picker;
      this.picker = null;
      uiSound('confirm');
      this.close();
      setTimeout(() => cb({ command: cmd, name: card.name, icon: card.icon, tab: card.tab }), 0);
      return;
    }
    if (card.kind === 'surprise') {
      uiSound('confirm');
      this.view?.launch(card);
      card.run();
      return;
    }
    const closing = this.shouldClose(card);
    this.pushRecent(card);
    if (closing) {
      this.view?.launch(card);
      this.close();
    }
    let rep = '';
    try {
      rep = card.run();
    } catch (err) {
      rep = `error: ${(err as Error)?.message ?? err}`;
      console.error(`[god] ${card.key} failed`, err);
    }
    uiSound(card.kind === 'toggle' ? 'toggle' : 'confirm');
    const first = String(rep ?? '').split('\n')[0];
    const err = /(^|→ )error:/.exec(first);
    if (err) ctx.events.emit('toast', { text: `⚠ ${first.slice(first.indexOf('error:') + 6).trim()}`, ms: 2200 });
    // (G02's warp cover names the destination itself)
    else if (card.tab === 'spawn' || (card.tab === 'teleport' && !ctx.features.teleport)) ctx.events.emit('toast', { text: `${card.icon} ${card.tab === 'teleport' ? card.name : first.replace(/^.*→ /, '')}`, ms: 1600 });
    if (!closing && this.view) {
      this.view.flash(card);
      this.view.refreshLive(true);
      if (!this.query) this.rerenderKeepFocus();
    }
  }

  /** G14: a card's extra button (bookmarks: Copy link · Share · Delete). The menu stays open; the tab rebuilds. */
  runExtra(card: Card, a: CardExtra): void {
    const { ctx } = this;
    uiSound('click');
    const report = (rep: string) => {
      const first = String(rep ?? '').split('\n')[0];
      if (first) ctx.events.emit('toast', { text: first.startsWith('error:') ? `⚠ ${first.slice(6).trim()}` : first, ms: 2000 });
      if (!this.openFlag || !this.view) return;
      const gone = !this.cards(card.tab).some((c) => c.key === card.key);
      if (this.query) this.view.render();
      else this.rerenderKeepFocus();
      if (gone) this.view.showDetail(null);
      else if (this.view.selected?.key === card.key) this.view.showDetail(this.cards(card.tab).find((c) => c.key === card.key) ?? null);
    };
    let r: string | Promise<string>;
    try {
      r = a.run();
    } catch (err) {
      r = `error: ${(err as Error)?.message ?? err}`;
    }
    if (typeof r === 'string') report(r);
    else r.then(report, (err) => report(`error: ${(err as Error)?.message ?? err}`));
  }

  /** TRY IT (G11): always closes the menu (the scene needs the screen), then the Codex sets it up. */
  runCodex(card: Card): void {
    this.pushRecent(card);
    this.view?.launch(card);
    this.close();
    uiSound('confirm');
    const rep = card.run();
    const first = rep.split('\n')[0] ?? '';
    if (/error:/.test(first)) this.ctx.events.emit('toast', { text: `⚠ ${first.slice(first.indexOf('error:') + 6).trim()}`, ms: 2000 });
  }

  itemChanged(card: Card, closing: boolean): void {
    this.pushRecent(card);
    uiSound('click');
    if (closing && this.shouldClose(card)) this.close();
  }

  private shouldClose(card: Card): boolean {
    if (card.kind === 'slider' || card.keepOpen || STAY_IDS.has(card.id)) return false;
    return !!GOD.closeAfterAction && !this.store.data.stayOpen;
  }

  private pushRecent(card: Card): void {
    if (card.kind === 'surprise') return;
    this.store.update((d) => {
      d.recent = [card.key, ...d.recent.filter((k) => k !== card.key)].slice(0, 64);
    });
  }

  setTab(t: TabId): void {
    if (!isTab(t)) return;
    const changed = t !== this.tab || !!this.query;
    this.tab = t;
    this.syncVisit();
    if (this.query) {
      this.query = '';
      this.view?.setSearchText('');
    }
    if (changed) {
      uiSound('click');
      this.view?.render();
      if (this.view && document.activeElement !== this.view.search) this.view.focusFirstResult();
    }
  }

  stepTab(d: number): void {
    const i = TABS.findIndex((t) => t.id === this.tab);
    this.setTab(TABS[(i + d + TABS.length) % TABS.length].id);
  }

  setQuery(q: string): void {
    if (q === this.query) return;
    this.query = q;
    this.view?.render();
  }

  /** Esc: a Codex page closes first, then the menu. Backspace / pad B: page → search text → menu. */
  back(esc: boolean): void {
    const v = this.view;
    if (v?.closePage()) return;
    if (!esc && this.query) {
      this.query = '';
      v?.setSearchText('');
      v?.render();
      return;
    }
    uiSound('back');
    this.close();
  }

  private rerenderKeepFocus(): void {
    const v = this.view;
    if (!v) return;
    const a = document.activeElement as HTMLElement | null;
    const key = a?.closest<HTMLElement>('[data-key]')?.dataset.key;
    const scroll = (v.el.querySelector('.gm-main') as HTMLElement | null)?.scrollTop ?? 0;
    v.render();
    const main = v.el.querySelector('.gm-main') as HTMLElement | null;
    if (main) main.scrollTop = scroll;
    if (key) (v.el.querySelector(`[data-key="${CSS.escape(key)}"]`) as HTMLElement | null)?.focus({ preventScroll: true });
  }

  // ─────────────────────────────── keyboard ───────────────────────────────
  private onKey = (e: KeyboardEvent): void => {
    if (!this.openFlag || !this.view) return;
    const v = this.view;
    const code = e.code;
    const mods = e.ctrlKey || e.metaKey || e.altKey;
    const stop = () => {
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    if (code === 'Tab' && !mods) {
      stop();
      if (!e.repeat) {
        uiSound('back');
        this.close();
      }
      return;
    }
    if (code === 'Escape') {
      stop();
      if (!e.repeat) this.back(true);
      return;
    }
    // G11: F1 = the Codex (again on the Codex tab = close) · / outside the search box = search the Codex
    if (code === 'F1' && !mods) {
      stop();
      if (e.repeat) return;
      if (this.tab === 'codex' && !this.query) {
        uiSound('back');
        this.close();
      } else this.openCodex();
      return;
    }
    if (code === 'Slash' && !mods && e.target !== v.search) {
      stop();
      if (e.repeat) return;
      if (this.tab !== 'codex') this.openCodex();
      v.search.focus({ preventScroll: true });
      v.search.select();
      return;
    }
    if (mods) return; // browser shortcuts, copy / paste in the search box
    v.setPadMode(false);
    const t = e.target as HTMLElement | null;
    if (t === v.search) {
      switch (code) {
        case 'ArrowDown':
          stop();
          v.focusFirstResult();
          return;
        case 'ArrowUp':
          stop();
          return;
        case 'Enter':
        case 'NumpadEnter': {
          stop();
          if (e.repeat) return;
          const hc = v.holdTarget();
          if (!(hc && this.holdStart(hc, 'key'))) v.activateFirst();
          return;
        }
        case 'Backspace':
          if (!v.search.value) {
            stop();
            if (!e.repeat) this.back(false);
          } else e.stopPropagation();
          return;
        default:
          e.stopPropagation(); // typing stays in the box
          return;
      }
    }
    const onRange = t?.tagName === 'INPUT' && (t as HTMLInputElement).type === 'range';
    const dir = code === 'ArrowUp' || code === 'KeyW' ? 'up' : code === 'ArrowDown' || code === 'KeyS' ? 'down' : code === 'ArrowLeft' || code === 'KeyA' ? 'left' : code === 'ArrowRight' || code === 'KeyD' ? 'right' : null;
    if (dir) {
      stop();
      if (onRange && (dir === 'left' || dir === 'right')) v.nudge(t as HTMLInputElement, dir === 'left' ? -1 : 1);
      else v.move(dir);
      return;
    }
    switch (code) {
      case 'Enter':
      case 'NumpadEnter':
      case 'Space': {
        stop();
        if (e.repeat) return;
        const hc = v.holdTarget();
        if (!(hc && this.holdStart(hc, 'key'))) v.activateFocused();
        return;
      }
      case 'KeyQ':
        stop();
        if (!e.repeat) this.stepTab(-1);
        return;
      case 'KeyE':
        stop();
        if (!e.repeat) this.stepTab(1);
        return;
      case 'KeyF': {
        stop();
        const c = v.focusedCard();
        if (!e.repeat && c) this.toggleFav(c);
        return;
      }
      case 'KeyT': {
        // G11: T = TRY IT on a Codex row / page (elsewhere it types into the search like any letter)
        const c = v.page ?? v.focusedCard();
        if (c?.kind === 'codex') {
          stop();
          if (!e.repeat) this.tryCodex(c);
          return;
        }
        break;
      }
      case 'Backspace':
        stop();
        if (!e.repeat) this.back(false);
        return;
      case 'KeyR':
        // reset while open: the menu closes first
        stop();
        if (!e.repeat) {
          this.close();
          this.ctx.game.requestReset();
        }
        return;
      case 'KeyN':
        // the map and the menu are mutually exclusive
        stop();
        if (!e.repeat) {
          this.close(true);
          this.ctx.nav?.openMap();
        }
        return;
    }
    if (/^Digit[1-8]$/.test(code)) {
      stop();
      if (!e.repeat) this.setTab(TABS[Number(code.slice(5)) - 1].id);
      return;
    }
    if (e.key.length === 1 && e.key !== ' ') {
      stop();
      v.typeChar(e.key);
    }
  };

  private onKeyUp = (e: KeyboardEvent): void => {
    if (!this.hold || this.hold.src !== 'key') return;
    if (e.code === 'Enter' || e.code === 'NumpadEnter' || e.code === 'Space') {
      e.preventDefault();
      e.stopImmediatePropagation();
      this.holdEnd('key');
    }
  };

  private onBlur = (): void => this.cancelHold();

  // ─────────────────────────────── gamepad ───────────────────────────────
  private pollPad(dt: number): void {
    const v = this.view;
    if (!v) return;
    const pads = navigator.getGamepads?.() ?? [];
    let gp: Gamepad | null = null;
    for (const g of pads) if (g && g.connected) {
      gp = g;
      break;
    }
    if (!gp) {
      this.padPrev = [];
      this.padDir = null;
      return;
    }
    const btn = (i: number) => gp!.buttons[i]?.pressed ?? false;
    const edge = (i: number) => {
      const now = btn(i);
      const was = this.padPrev[i] ?? true; // held when the menu opened = not a press
      this.padPrev[i] = now;
      return now && !was;
    };
    const view = btn(8); // View held = a chord (map / slow-mo / director / Codex), not menu navigation
    const ax = gp.axes[0] ?? 0;
    const ay = gp.axes[1] ?? 0;
    const dir = view ? null : btn(12) || ay < -0.55 ? 'up' : btn(13) || ay > 0.55 ? 'down' : btn(14) || ax < -0.55 ? 'left' : btn(15) || ax > 0.55 ? 'right' : null;
    let any = false;
    if (dir !== this.padDir) {
      this.padDir = dir;
      this.padRepeat = 0.38;
      if (dir) {
        this.padMove(dir);
        any = true;
      }
    } else if (dir) {
      this.padRepeat -= dt;
      if (this.padRepeat <= 0) {
        this.padRepeat = 0.12;
        this.padMove(dir);
      }
    }
    if (edge(0)) {
      any = true;
      const hc = v.holdTarget();
      if (!(hc && this.holdStart(hc, 'pad'))) v.activateFocused();
    }
    if (edge(1)) {
      any = true;
      this.back(false);
    }
    if (edge(3)) {
      any = true;
      const c = v.focusedCard();
      if (c) this.toggleFav(c);
    }
    if (edge(2)) {
      // G14: X = the card's first extra button (bookmarks: copy the link) · G11: X = TRY IT on a Codex row / page
      const c = v.page ?? v.focusedCard() ?? v.selected;
      if (c?.kind === 'codex') {
        any = true;
        this.tryCodex(c);
        if (!this.openFlag) return;
      } else if (c?.extra?.length) {
        any = true;
        this.runExtra(c, c.extra[0]);
      }
    }
    if (edge(4)) {
      any = true;
      this.stepTab(-1);
    }
    if (edge(5)) {
      any = true;
      this.stepTab(1);
    }
    // G02: LT / RT step the arrival chip (Ground · 500 m · 3 km · 10 km · ☄) on the Teleport tab
    const lt = edge(6);
    const rt = edge(7);
    if ((lt || rt) && (this.tab === 'teleport' || v.focusedCard()?.tab === 'teleport')) {
      any = true;
      this.cycleOpt('tpAlt', rt ? 1 : -1);
    } else if ((lt || rt) && (this.tab === 'spawn' || v.focusedCard()?.tab === 'spawn')) {
      // G04: LT / RT step the count (×1 · ×5 · ×10 · ×25)
      any = true;
      this.cycleOpt('spCount', rt ? 1 : -1);
    }
    if (edge(9)) {
      this.close();
      return;
    }
    const ry = gp.axes[3] ?? 0;
    if (Math.abs(ry) > 0.2) v.scrollBy(ry * 1100 * dt);
    if (any) v.setPadMode(true);
  }

  private padMove(dir: 'up' | 'down' | 'left' | 'right'): void {
    const v = this.view;
    if (!v) return;
    const a = document.activeElement as HTMLElement | null;
    if (a && a.tagName === 'INPUT' && (a as HTMLInputElement).type === 'range' && (dir === 'left' || dir === 'right')) {
      v.nudge(a as HTMLInputElement, dir === 'left' ? -1 : 1);
      return;
    }
    v.move(dir);
  }

  // ─────────────────────────────── compass / time ───────────────────────────────
  bearingTo(ax: number, az: number): { rel: number; dist: string; words: string } | null {
    const { ctx } = this;
    const cam = ctx.engine.camera;
    const o = ctx.origin.offset;
    const dx = ax - o.x - cam.position.x;
    const dz = az - o.z - cam.position.z;
    const d = len2(dx, dz);
    if (!Number.isFinite(d)) return null;
    cam.getWorldDirection(this.tmpDir);
    const camYaw = Math.atan2(this.tmpDir.x, this.tmpDir.z);
    let rel = Math.atan2(dx, dz) - camYaw;
    rel = Math.atan2(Math.sin(rel), Math.cos(rel)); // −π..π, + = to the left (yaw convention: right = −X at yaw 0)
    const a = Math.abs(rel) * (180 / Math.PI);
    const side = rel > 0 ? 'left' : 'right';
    const words = d < 60 ? 'you are here' : a < 15 ? 'dead ahead' : a < 60 ? `ahead, to the ${side}` : a < 120 ? `to your ${side}` : a < 165 ? `behind you, ${side}` : 'right behind you';
    return { rel, dist: formatDistance(d, ctx.settings.values.units), words };
  }

  timeScale(): number {
    return this.ctx.engine.timeScale;
  }

  tabLive(tab: TabId): TabLive | null {
    try {
      return tab === 'chaos' ? chaosLive(this.ctx) : tab === 'spawn' ? spawnLive(this.ctx) : tab === 'world' ? physicsLive(this.ctx) : null;
    } catch {
      return null;
    }
  }

  /** G02: a place card hovered / focused for 300 ms lets streaming start there (Z09 prefetch; ABSOLUTE ax/az). */
  prefetch(ax: number, az: number): void {
    try {
      this.ctx.streaming?.prepare(ax, az, { prefetch: true }).catch(() => undefined);
    } catch {
      /* streaming */
    }
  }

  tabBadge(tab: TabId): string {
    try {
      if (tab === 'codex') {
        const n = this.ctx.features.codex?.newCount() ?? 0;
        return n ? `${n} new` : '';
      }
      return tab === 'chaos' ? chaosBadge(this.ctx) : tab === 'spawn' ? spawnBadge(this.ctx) : tab === 'world' ? physicsBadge(this.ctx) : '';
    } catch {
      return '';
    }
  }

  // ─────────────────────────────── agent ───────────────────────────────
  report(): string {
    const counts = TABS.map((t) => `${t.id} ${this.cards(t.id).length}`).join(' · ');
    return `god menu ${this.openFlag ? 'open' : 'closed'} on ${tabDef(this.tab).label}${this.query ? ` (search "${this.query}")` : ''} · time ×${this.ctx.engine.timeScale.toFixed(2)} · ${counts}`;
  }

  json(): Record<string, unknown> {
    return {
      open: this.openFlag,
      tab: this.tab,
      search: this.query,
      timeScale: Math.round(this.ctx.engine.timeScale * 1000) / 1000,
      stayOpen: this.store.data.stayOpen,
      freeze: this.store.data.freeze,
      favourites: this.store.data.fav.length,
    };
  }

  /** `god search <text>`: open on the results and list them. */
  searchCmd(q: string): string {
    const r = this.open();
    if (r.startsWith('error')) return r;
    this.query = q;
    this.view?.setSearchText(q);
    this.view?.render();
    const res = this.searchAll(q);
    if (!res.length) return `nothing matches "${q}"`;
    return res.map((x) => `${tabDef(x.tab).label} → ${x.cards.slice(0, 8).map((c) => c.name).join(', ')}${x.total > 8 ? ` (+${x.total - 8})` : ''}`).join('\n');
  }

  get settings(): GodSave {
    return this.store.data;
  }

  setSetting(k: 'stayOpen' | 'freeze', on: boolean): void {
    this.store.update((d) => (d[k] = on));
    if (k === 'freeze') this.refreshTime();
  }

  dispose(): void {
    if (this.openFlag) this.close(true);
    if (this.holding) this.releaseTime();
    window.removeEventListener('keydown', this.onKey, true);
    window.removeEventListener('keyup', this.onKeyUp, true);
    window.removeEventListener('blur', this.onBlur);
    this.keyBound = false;
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.view?.dispose();
    this.view = null;
  }
}

