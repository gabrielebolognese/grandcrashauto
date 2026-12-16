import type { GameContext } from '../../game/contracts';
import { AURA_COLOURS, CLOTH_COLOURS, HAIR_COLOURS, SKIN_TONES, cloneLook, codeToLook, copyLook, lookToCode, randomLook, type Appearance } from '../../npc/appearance';
import type { Rng } from '../../core/rng';
import { h, isTouchPrimary } from '../../ui/dom';
import { CZ } from './config';
import { CrashTest } from './CrashTest';
import { copyText, rollRng, type CustomizerSystem, type EditorHost } from './CustomizerSystem';
import * as L from './lookEdit';
import { Preview } from './Preview';
import './customizer.css';

type TabId = 'body' | 'face' | 'hair' | 'outfit' | 'extras' | 'colours' | 'aura';
const TABS: { id: TabId; label: string; icon: string }[] = [
  { id: 'body', label: 'Body', icon: '🧍' },
  { id: 'face', label: 'Face', icon: '🙂' },
  { id: 'hair', label: 'Hair', icon: '💇' },
  { id: 'outfit', label: 'Outfit', icon: '👕' },
  { id: 'extras', label: 'Extras', icon: '🧣' },
  { id: 'colours', label: 'Colours', icon: '🎨' },
  { id: 'aura', label: 'Aura', icon: '✴' },
];
const HAIR_SWATCHES = [...HAIR_COLOURS, 0x1d5a61, 0x2f6fd6, 0xd94f8a, 0x8a4fd9, 0xf2f2f2];
const OWNER = 'customizer';

// ── sRGB hex ↔ HSL (pure sRGB maths, no colour management: what you pick is what is packed) ──
function hexToHsl(hex: number): [number, number, number] {
  const r = ((hex >> 16) & 255) / 255, g = ((hex >> 8) & 255) / 255, b = (hex & 255) / 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
  const l = (mx + mn) / 2;
  if (mx === mn) return [0, 0, l];
  const d = mx - mn;
  const s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
  let hh = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  hh /= 6;
  return [hh, s, l];
}
function hslToHex(hh: number, s: number, l: number): number {
  const f = (n: number) => {
    const k = (n + hh * 12) % 12;
    const a = s * Math.min(l, 1 - l);
    return Math.round((l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))) * 255);
  };
  return (f(0) << 16) | (f(8) << 8) | f(4);
}
const css = (hex: number) => '#' + (hex & 0xffffff).toString(16).padStart(6, '0');

/**
 * C02 · the editor: a DOM panel (side panel on desktop, bottom sheet on phones) over the live preview. Tabs Body · Face
 * · Hair · Outfit · Extras · Colours · Aura; pinned Save · Become · Become hero · Share · Paste · Randomize · CRASH TEST.
 * Keyboard (Esc closes, Q / E tabs, arrows move, R randomize, X crash test), gamepad (D-pad moves, A changes, LB / RB
 * tabs, right stick turns, LT / RT zoom, Y randomize, X crash test, B closes), touch (drag turns, pinch zooms). While
 * open: gameplay input blocked, the world slowed (holdTimeScale), the camera is the preview's (F03 override).
 */
export class Editor implements EditorHost {
  isOpen = false;
  private look: Appearance = {} as Appearance;
  private root: HTMLElement | null = null;
  private body: HTMLElement | null = null;
  private nameIn: HTMLInputElement | null = null;
  private heightEl: HTMLElement | null = null;
  private codeRow: HTMLElement | null = null;
  private codeIn: HTMLInputElement | null = null;
  private codeBtn: HTMLButtonElement | null = null;
  private codeMode: 'share' | 'paste' = 'share';
  private hintEl: HTMLElement | null = null;
  private crashBtn: HTMLButtonElement | null = null;
  private tabBtns = new Map<TabId, HTMLButtonElement>();
  private refreshers: (() => void)[] = [];
  private tab: TabId = 'body';
  private colourKey: L.ColourKey = 'top';
  private readonly preview: Preview;
  private readonly crash: CrashTest;
  private roll: { t: number; n: number; rng: Rng } | null = null;
  private ptrs = new Map<number, { x: number; y: number }>();
  private pinch = 0;
  private padPrev: boolean[] = [];
  private padDir: string | null = null;
  private padRepeat = 0;
  private device: 'keyboard' | 'touch' | 'gamepad' = 'keyboard';
  private sliding: HTMLInputElement | null = null;

  constructor(private ctx: GameContext, private sys: CustomizerSystem) {
    this.preview = new Preview(ctx);
    this.crash = new CrashTest(ctx);
    ctx.events.on('originShift', ({ delta }) => {
      this.preview.shift(delta.x, delta.z);
      this.crash.shift(delta.x, delta.z);
    });
    ctx.events.on('god.opened', () => this.isOpen && this.close());
    ctx.events.on('stateChanged', ({ to }) => this.isOpen && to !== 'driving' && to !== 'paused' && this.close());
  }

  // ───────────────────────────── open / close ─────────────────────────────
  open(look: Appearance, roll: boolean): string {
    const ctx = this.ctx;
    if (this.isOpen) {
      this.setLook(look);
      if (roll) this.startRoll();
      return `editor: ${look.name || 'unnamed'}`;
    }
    if (ctx.game.state !== 'driving') ctx.game.play();
    if (ctx.game.state !== 'driving') return 'error: the editor opens while you play';
    this.look = cloneLook(look);
    this.isOpen = true;
    this.build();
    const ok = this.preview.start(this.look);
    if (!ok) ctx.events.emit('toast', { text: '🧑 The live preview is not available (characters off)', ms: 2200 });
    ctx.game.blockInput(OWNER, true);
    let speed = 0;
    try {
      speed = ctx.control.handoff().velocity.length();
    } catch {
      speed = 0;
    }
    ctx.game.holdTimeScale(OWNER, speed > 25 ? 0.03 : CZ.editTimeScale);
    try {
      document.exitPointerLock?.();
    } catch {
      /* not locked */
    }
    window.addEventListener('keydown', this.onKey, true);
    window.addEventListener('resize', this.onResize);
    this.onResize();
    this.padPrev = [];
    this.device = ctx.input.lastDevice === 'gamepad' ? 'gamepad' : isTouchPrimary() ? 'touch' : 'keyboard';
    this.updateHint();
    if (roll) {
      this.startRoll();
      this.crashBtn?.classList.add('cz-glow');
    }
    if (this.device === 'gamepad') requestAnimationFrame(() => this.focusFirst());
    this.ctx.audio.ui('confirm');
    return `editor open: ${this.look.name || 'unnamed'} (${L.heightOf(this.look).toFixed(2)} m)`;
  }

  close(): void {
    if (!this.isOpen) return;
    this.isOpen = false;
    const ctx = this.ctx;
    this.crash.end(this.preview);
    this.preview.dispose();
    this.roll = null;
    window.removeEventListener('keydown', this.onKey, true);
    window.removeEventListener('resize', this.onResize);
    this.root?.remove();
    this.root = this.body = this.nameIn = this.heightEl = this.codeRow = this.codeIn = this.codeBtn = this.hintEl = this.crashBtn = null;
    this.tabBtns.clear();
    this.refreshers.length = 0;
    this.ptrs.clear();
    ctx.game.blockInput(OWNER, false);
    ctx.game.holdTimeScale(OWNER, null);
    this.sys.setWorking(this.look);
    this.sys.commitWorking();
    this.ctx.audio.ui('back');
  }

  private setLook(look: Appearance): void {
    copyLook(this.look, look);
    this.apply(true);
  }

  // ───────────────────────────── DOM ─────────────────────────────
  private build(): void {
    const tabs = h('div', { class: 'cz-tabs', role: 'tablist' });
    for (const t of TABS) {
      const b = h('button', { class: 'cz-tab', type: 'button', 'data-tab': t.id, onClick: () => this.setTab(t.id) }, h('span', { class: 'cz-ti' }, t.icon), h('span', { class: 'cz-tl' }, t.label));
      this.tabBtns.set(t.id, b);
      tabs.append(b);
    }
    this.nameIn = h('input', { class: 'cz-name', type: 'text', maxlength: 12, placeholder: 'Name', spellcheck: 'false', 'aria-label': 'Character name' });
    this.nameIn.value = this.look.name ?? '';
    this.nameIn.addEventListener('input', () => {
      const v = this.nameIn!.value.trim();
      this.look.name = v || undefined;
    });
    this.heightEl = h('span', { class: 'cz-h' });
    const head = h('div', { class: 'cz-head' },
      h('span', { class: 'cz-title' }, '🧑'),
      this.nameIn,
      this.heightEl,
      h('button', { class: 'cz-x', type: 'button', 'aria-label': 'Close', onClick: () => this.close() }, '✕'),
    );
    this.body = h('div', { class: 'cz-body' });
    this.codeIn = h('input', { class: 'cz-code-in', type: 'text', spellcheck: 'false', 'aria-label': 'Character code' });
    this.codeIn.addEventListener('paste', () => setTimeout(() => this.codeMode === 'paste' && this.loadCode(this.codeIn?.value ?? ''), 0));
    this.codeIn.addEventListener('keydown', (e) => {
      if (e.code === 'Enter' && this.codeMode === 'paste') this.loadCode(this.codeIn?.value ?? '');
    });
    this.codeBtn = h('button', { class: 'cz-btn cz-small', type: 'button', onClick: () => this.codeAction() }, 'Copy');
    this.codeRow = h('div', { class: 'cz-code' }, this.codeIn, this.codeBtn);
    const btn = (icon: string, label: string, fn: () => void, cls = '') => h('button', { class: `cz-btn ${cls}`, type: 'button', onClick: fn }, h('span', { class: 'cz-bi' }, icon), h('span', { class: 'cz-bl' }, label));
    this.crashBtn = btn('💥', 'Crash test', () => this.crashTest(), 'cz-crash');
    const bar = h('div', { class: 'cz-bar' },
      btn('💾', 'Save', () => this.save(), 'cz-pin'),
      btn('🚶', 'Become', () => this.become('player'), 'cz-pin btn-primary'),
      btn('⚡', 'Become hero', () => this.become('hero'), 'cz-pin'),
      btn('🔗', 'Share', () => this.share(), 'cz-pin'),
      btn('📋', 'Paste', () => this.paste()),
      btn('🎲', 'Randomize', () => this.startRoll()),
      this.crashBtn,
    );
    const panel = h('div', { class: 'cz-panel' }, head, tabs, this.body, this.codeRow, bar);
    const catcher = h('div', { class: 'cz-catch' });
    catcher.addEventListener('pointerdown', this.onPtrDown);
    catcher.addEventListener('pointermove', this.onPtrMove);
    catcher.addEventListener('pointerup', this.onPtrUp);
    catcher.addEventListener('pointercancel', this.onPtrUp);
    catcher.addEventListener('wheel', (e) => {
      e.preventDefault();
      this.preview.zoomBy(e.deltaY > 0 ? 1.1 : 1 / 1.1);
    }, { passive: false });
    this.hintEl = h('div', { class: 'cz-hint' });
    this.root = h('div', { class: 'cz-root' }, catcher, panel, this.hintEl);
    this.root.addEventListener('pointerdown', (e) => {
      this.device = e.pointerType === 'touch' ? 'touch' : 'keyboard';
      this.updateHint();
    }, true);
    (document.getElementById('ui-root') ?? document.body).append(this.root);
    this.setTab(this.tab);
  }

  private onResize = (): void => {
    const sheet = window.innerWidth < 760 || window.innerHeight < 560 || (isTouchPrimary() && window.innerWidth < 1100);
    this.root?.classList.toggle('cz-sheet', sheet);
    this.preview.layout = sheet ? 'sheet' : 'side';
  };

  private updateHint(): void {
    if (!this.hintEl) return;
    const t = this.device === 'gamepad'
      ? 'D-pad move · A change · LB / RB tabs · right stick turns · LT / RT zoom · Y randomize · X crash test · B close'
      : this.device === 'touch'
        ? 'Drag to turn · pinch to zoom'
        : 'Drag to turn · wheel zooms · Q / E tabs · R randomize · X crash test · Esc closes';
    this.hintEl.textContent = t;
  }

  private setTab(id: TabId): void {
    this.tab = id;
    for (const [k, b] of this.tabBtns) {
      b.classList.toggle('on', k === id);
      b.setAttribute('aria-selected', k === id ? 'true' : 'false');
    }
    const body = this.body;
    if (!body) return;
    body.textContent = '';
    this.refreshers.length = 0;
    body.append(...this.tabContent(id));
    body.scrollTop = 0;
    this.apply(false);
  }

  private stepTab(d: number): void {
    const i = TABS.findIndex((t) => t.id === this.tab);
    this.setTab(TABS[(i + d + TABS.length) % TABS.length].id);
    this.ctx.audio.ui('toggle');
  }

  /** Re-apply the look to the preview and refresh every control's state (no DOM rebuild). */
  private apply(names: boolean): void {
    this.preview.setLook(this.look);
    this.preview.setAura(this.tab === 'aura', this.look.aura ?? AURA_COLOURS[0]);
    if (this.heightEl) this.heightEl.textContent = `${L.heightOf(this.look).toFixed(2)} m`;
    if (names && this.nameIn) this.nameIn.value = this.look.name ?? '';
    for (const r of this.refreshers) r();
  }

  private changed(): void {
    this.apply(false);
  }

  // ── control builders ──
  private section(label: string, ...kids: HTMLElement[]): HTMLElement {
    return h('div', { class: 'cz-sec' }, h('div', { class: 'cz-sl' }, label), ...kids);
  }

  private choices<T extends string>(opts: { id: T; label: string; icon: string }[], get: () => T | null, set: (v: T) => void, onPick?: (v: T) => void): HTMLElement {
    const row = h('div', { class: 'cz-opts' });
    const btns = opts.map((o) => {
      const b = h('button', { class: 'cz-opt', type: 'button', onClick: () => {
        set(o.id);
        onPick?.(o.id);
        this.ctx.audio.ui('click');
        this.changed();
      } }, h('span', { class: 'cz-oi' }, o.icon), h('span', { class: 'cz-ol' }, o.label));
      row.append(b);
      return b;
    });
    this.refreshers.push(() => {
      const v = get();
      opts.forEach((o, i) => btns[i].classList.toggle('on', o.id === v));
    });
    return row;
  }

  private toggles(opts: { label: string; icon: string; get: () => boolean; set: (on: boolean) => void; after?: (on: boolean) => void }[]): HTMLElement {
    const row = h('div', { class: 'cz-opts' });
    const btns = opts.map((o) => {
      const b = h('button', { class: 'cz-opt cz-tog', type: 'button', onClick: () => {
        const on = !o.get();
        o.set(on);
        o.after?.(on);
        this.ctx.audio.ui('toggle');
        this.changed();
      } }, h('span', { class: 'cz-oi' }, o.icon), h('span', { class: 'cz-ol' }, o.label));
      row.append(b);
      return b;
    });
    this.refreshers.push(() => opts.forEach((o, i) => btns[i].classList.toggle('on', o.get())));
    return row;
  }

  private slider(label: string, min: number, max: number, step: number, get: () => number, set: (v: number) => void, fmt: (v: number) => string): HTMLElement {
    const input = h('input', { class: 'cz-range', type: 'range', min, max, step, 'aria-label': label });
    const out = h('output', { class: 'cz-out' });
    input.addEventListener('input', () => {
      set(parseFloat(input.value));
      this.changed();
    });
    input.addEventListener('pointerdown', () => (this.sliding = input));
    input.addEventListener('pointerup', () => (this.sliding = null));
    this.refreshers.push(() => {
      const v = get();
      if (this.sliding !== input) input.value = String(v);
      out.textContent = fmt(v);
    });
    return h('label', { class: 'cz-slide' }, h('span', { class: 'cz-sn' }, label), input, out);
  }

  private swatches(cols: readonly number[], get: () => number, set: (c: number) => void, big = false): HTMLElement {
    const row = h('div', { class: `cz-sw${big ? ' cz-big' : ''}` });
    const btns = cols.map((c) => {
      const b = h('button', { class: 'cz-swb', type: 'button', style: `--c:${css(c)}`, 'aria-label': css(c), onClick: () => {
        set(c);
        this.ctx.audio.ui('click');
        this.changed();
      } });
      row.append(b);
      return b;
    });
    this.refreshers.push(() => {
      const v = get();
      cols.forEach((c, i) => btns[i].classList.toggle('on', c === v));
    });
    return row;
  }

  /** Hue / saturation / lightness sliders for any colour (the "picker"). */
  private hsl(get: () => number, set: (c: number) => void): HTMLElement {
    let hsl = hexToHsl(get());
    let mine = -1; // the colour these sliders wrote last (don't re-derive hue from a grey we made)
    const sync = () => {
      const c = get();
      if (c !== mine) hsl = hexToHsl(c);
    };
    const write = () => {
      mine = hslToHex(hsl[0], hsl[1], hsl[2]);
      set(mine);
    };
    const hue = this.slider('Hue', 0, 360, 1, () => (sync(), Math.round(hsl[0] * 360)), (v) => ((hsl[0] = v / 360), write()), (v) => `${v}°`);
    const sat = this.slider('Saturation', 0, 100, 1, () => (sync(), Math.round(hsl[1] * 100)), (v) => ((hsl[1] = v / 100), write()), (v) => `${v}%`);
    const lig = this.slider('Lightness', 4, 96, 1, () => (sync(), Math.round(hsl[2] * 100)), (v) => ((hsl[2] = v / 100), write()), (v) => `${v}%`);
    hue.classList.add('cz-hue');
    return h('div', { class: 'cz-hsl' }, hue, sat, lig);
  }

  private tabContent(id: TabId): HTMLElement[] {
    const a = this.look;
    switch (id) {
      case 'body':
        return [
          this.section('Build', this.choices(L.BODIES, () => null, (v) => L.setBody(a, v))),
          this.section('Size',
            this.slider('Height', L.HEIGHT_MIN, L.HEIGHT_MAX, 0.01, () => L.heightOf(a), (v) => L.setHeight(a, v), (v) => `${v.toFixed(2)} m`),
            this.slider('Shoulders', 0.8, 1.3, 0.01, () => L.shapeOf(a, 0), (v) => L.setShape(a, 0, v), (v) => v.toFixed(2)),
            this.slider('Hips', 0.8, 1.3, 0.01, () => L.shapeOf(a, 1), (v) => L.setShape(a, 1, v), (v) => v.toFixed(2)),
            this.slider('Girth', 0.8, 1.3, 0.01, () => L.shapeOf(a, 2), (v) => L.setShape(a, 2, v), (v) => v.toFixed(2)),
          ),
          this.section('Skin tone', this.swatches(SKIN_TONES, () => a.skin, (c) => (a.skin = c), true)),
        ];
      case 'face':
        return [
          this.section('Face', this.choices(L.FACES, () => L.faceOf(a), (v) => L.setFace(a, v))),
          this.section('Mix and match', this.toggles([
            { label: 'Beard', icon: '🧔', get: () => L.hasBeard(a), set: (on) => L.setBeard(a, on) },
            { label: 'Bold brows', icon: '〰', get: () => L.hasBrows(a), set: (on) => L.setBrows(a, on) },
            { label: 'Freckles', icon: '·', get: () => L.hasFreckles(a), set: (on) => L.setFreckles(a, on) },
            { label: 'Sunglasses', icon: '🕶', get: () => L.hasGlasses(a), set: (on) => L.setGlasses(a, on) },
          ])),
          this.section('Skin tone', this.swatches(SKIN_TONES, () => a.skin, (c) => (a.skin = c), true)),
        ];
      case 'hair':
        return [
          this.section('Style', this.choices(L.HAIR_STYLES, () => L.hairOf(a), (v) => L.setHair(a, v))),
          this.section('Colour', this.swatches(HAIR_SWATCHES, () => a.hair, (c) => (a.hair = c), true), this.hsl(() => a.hair, (c) => (a.hair = c))),
        ];
      case 'outfit':
        return [
          this.section('Top', this.choices(L.TOPS, () => L.topOf(a), (v) => L.setTop(a, v))),
          this.section('Top colour', this.swatches(CLOTH_COLOURS, () => a.top, (c) => (a.top = c))),
          this.section('Bottom', this.choices(L.BOTTOMS, () => L.bottomOf(a), (v) => L.setBottom(a, v))),
          this.section('Bottom colour', this.swatches(CLOTH_COLOURS, () => a.bottom, (c) => (a.bottom = c))),
          this.section('Martial', this.toggles([{ label: 'Wrap top: sash + forearm & shin wraps', icon: '🥋', get: () => L.hasWraps(a), set: (on) => L.setWraps(a, on) }])),
          this.section('Shoes', this.swatches(CLOTH_COLOURS, () => a.shoes, (c) => (a.shoes = c))),
        ];
      case 'extras':
        return [
          this.section('Hat', this.choices(L.HATS, () => L.hatOf(a), (v) => L.setHat(a, v))),
          this.section('Carry', this.choices(L.CARRY, () => L.carryOf(a), (v) => L.setCarry(a, v))),
          this.section('Cape & glasses', this.toggles([
            { label: 'Cape', icon: '🦸', get: () => L.hasCape(a), set: (on) => L.setCape(a, on), after: (on) => on && this.preview.gustNow(1) },
            { label: 'Sunglasses', icon: '🕶', get: () => L.hasGlasses(a), set: (on) => L.setGlasses(a, on) },
          ])),
          this.section('Accent (hats, bag, cape, sash)', this.swatches(CLOTH_COLOURS, () => a.acc, (c) => (a.acc = c))),
          this.section('Cape lining · inner shirt · wraps', this.swatches(CLOTH_COLOURS, () => a.inner, (c) => (a.inner = c))),
        ];
      case 'colours': {
        const keyRow = this.choices(L.COLOUR_KEYS.map((k) => ({ id: k.id, label: k.label, icon: '' })), () => this.colourKey, (v) => (this.colourKey = v), () => this.setTab('colours'));
        const k = this.colourKey;
        const get = () => a[k];
        const set = (c: number) => (a[k] = c);
        const pal = k === 'skin' ? SKIN_TONES : k === 'hair' ? HAIR_SWATCHES : CLOTH_COLOURS;
        const hint = L.COLOUR_KEYS.find((x) => x.id === k)?.hint ?? '';
        return [this.section('Colour of', keyRow), this.section(hint, this.swatches(pal, get, set, true), this.hsl(get, set))];
      }
      case 'aura': {
        const get = () => a.aura ?? AURA_COLOURS[0];
        const set = (c: number) => (a.aura = c);
        const note = h('p', { class: 'cz-note' }, 'The hero\'s base aura: ki trails, flares and punches when you become the hero with this look. Gold, Blue and Violet forms keep their own colours.');
        const tryBtn = h('button', { class: 'cz-btn cz-small', type: 'button', onClick: () => this.become('hero') }, '⚡ Try it as the hero');
        return [this.section('Aura colour', this.swatches(AURA_COLOURS, get, set, true), this.hsl(get, set)), note, tryBtn];
      }
    }
  }

  // ───────────────────────────── actions ─────────────────────────────
  private toast(text: string, ms = 2200): void {
    this.ctx.events.emit('toast', { text, ms });
  }

  private save(): void {
    const r = this.sys.saveLook(this.look);
    this.toast(r.startsWith('error') ? `⚠ ${r.slice(7)}` : `💾 Saved ${this.look.name || 'Me'} (Become → My characters)`);
    if (!r.startsWith('error')) this.preview.react('wave', 1.8);
    this.ctx.audio.ui(r.startsWith('error') ? 'back' : 'confirm');
  }

  private become(who: 'player' | 'hero'): void {
    const look = cloneLook(this.look);
    this.sys.use(look, who);
    this.close();
    this.ctx.commands.run(who === 'hero' ? 'become hero' : 'become foot');
    this.toast(who === 'hero' ? `⚡ ${look.name || 'You'}: the hero` : `🚶 ${look.name || 'You'} on foot`, 1600);
  }

  private share(): void {
    const code = lookToCode(this.look);
    this.showCode('share', code);
    void copyText(code).then((ok) => this.toast(ok ? '🔗 Code copied: paste it anywhere (or ?char= in a link)' : '🔗 Your code is in the box: select and copy it', 2600));
  }

  private paste(): void {
    const cb = navigator.clipboard;
    if (cb?.readText) {
      void cb.readText().then((t) => {
        if (!this.loadCode(t, true)) this.showCode('paste', '');
      }, () => this.showCode('paste', ''));
    } else this.showCode('paste', '');
  }

  private showCode(mode: 'share' | 'paste', text: string): void {
    if (!this.codeRow || !this.codeIn || !this.codeBtn) return;
    this.codeMode = mode;
    this.codeRow.classList.add('open');
    this.codeIn.readOnly = mode === 'share';
    this.codeIn.value = text;
    this.codeIn.placeholder = mode === 'paste' ? 'Paste a GCAC1-… code here' : '';
    this.codeBtn.textContent = mode === 'paste' ? 'Load' : 'Copy';
    this.codeIn.focus();
    if (mode === 'share') this.codeIn.select();
  }

  private codeAction(): void {
    if (!this.codeIn) return;
    if (this.codeMode === 'paste') this.loadCode(this.codeIn.value);
    else void copyText(this.codeIn.value).then((ok) => ok && this.toast('🔗 Copied', 1200));
  }

  private loadCode(text: string, quiet = false): boolean {
    const l = codeToLook(text);
    if (!l) {
      if (!quiet) this.toast('⚠ That is not a character code (GCAC1-…)');
      return false;
    }
    this.setLook(l);
    this.preview.gustNow(0.8);
    this.codeRow?.classList.remove('open');
    this.toast(`📋 Loaded ${l.name || 'a character'}`);
    this.ctx.audio.ui('confirm');
    return true;
  }

  private startRoll(): void {
    this.roll = { t: 0, n: 0, rng: rollRng() };
    this.ctx.audio.ui('toggle');
  }

  crashTest(): string {
    if (!this.isOpen) return 'error: open the editor first';
    if (this.crash.active) return 'crash test already running';
    if (!this.crash.start(this.preview)) return 'error: no preview to crash';
    this.crashBtn?.classList.remove('cz-glow');
    this.root?.classList.add('cz-crashing');
    this.ctx.audio.ui('confirm');
    return `💥 crash test: ${this.look.name || 'your character'} vs a hatchback at ${Math.round(CZ.crashSpeed * 3.6)} km/h`;
  }

  // ───────────────────────────── per frame ─────────────────────────────
  update(dt: number): void {
    if (!this.isOpen || !this.crash.active) return;
    if (!this.crash.update(dt, this.ctx.engine.realDt, this.preview, this.look)) {
      this.crash.end(this.preview);
      this.root?.classList.remove('cz-crashing');
      this.ctx.game.holdTimeScale(OWNER, CZ.editTimeScale);
    }
  }

  uiUpdate(realDt: number): void {
    if (!this.isOpen) return;
    if (this.roll) {
      const r = this.roll;
      r.t += realDt;
      const want = Math.min(CZ.rollLooks, Math.floor((r.t / Math.max(0.05, CZ.rollS)) * CZ.rollLooks) + 1);
      while (r.n < want) {
        r.n++;
        copyLook(this.look, randomLook(r.rng));
        this.preview.setLook(this.look);
      }
      if (r.n >= CZ.rollLooks) {
        this.roll = null;
        this.preview.gustNow(1);
        this.preview.react('cheer', 1.6);
        this.apply(true);
        this.ctx.audio.ui('confirm');
      }
    }
    this.pollPad(realDt);
    this.preview.update(realDt, true);
    this.ctx.cameraRig.lateUpdate?.();
  }

  // ───────────────────────────── input ─────────────────────────────
  private onPtrDown = (e: PointerEvent): void => {
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    this.ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (this.ptrs.size === 2) this.pinch = this.pinchDist();
  };
  private onPtrMove = (e: PointerEvent): void => {
    const p = this.ptrs.get(e.pointerId);
    if (!p) return;
    if (this.ptrs.size >= 2) {
      p.x = e.clientX;
      p.y = e.clientY;
      const d = this.pinchDist();
      if (this.pinch > 0 && d > 0) this.preview.zoomBy(this.pinch / d);
      this.pinch = d;
      return;
    }
    this.preview.drag(e.clientX - p.x, e.clientY - p.y);
    p.x = e.clientX;
    p.y = e.clientY;
  };
  private onPtrUp = (e: PointerEvent): void => {
    this.ptrs.delete(e.pointerId);
    if (this.ptrs.size < 2) this.pinch = 0;
  };
  private pinchDist(): number {
    let ax = 0, ay = 0, bx = 0, by = 0, i = 0;
    for (const p of this.ptrs.values()) {
      if (i === 0) {
        ax = p.x;
        ay = p.y;
      } else if (i === 1) {
        bx = p.x;
        by = p.y;
      }
      i++;
    }
    return Math.sqrt((ax - bx) ** 2 + (ay - by) ** 2);
  }

  private onKey = (e: KeyboardEvent): void => {
    if (!this.isOpen) return;
    const code = e.code;
    if (code === 'Tab') return; // the god menu takes over (it closes us)
    const t = e.target as HTMLElement | null;
    const typing = !!t && (t.tagName === 'INPUT' && (t as HTMLInputElement).type === 'text');
    const stop = () => e.stopImmediatePropagation();
    this.device = 'keyboard';
    if (code === 'Escape') {
      stop();
      e.preventDefault();
      if (e.repeat) return;
      if (this.crash.active) return;
      if (this.codeRow?.classList.contains('open')) this.codeRow.classList.remove('open');
      else this.close();
      return;
    }
    stop(); // nothing reaches the game while the editor is open
    if (typing) return;
    const range = !!t && t.tagName === 'INPUT' && (t as HTMLInputElement).type === 'range';
    if (code === 'KeyQ' || code === 'KeyE') {
      e.preventDefault();
      if (!e.repeat) this.stepTab(code === 'KeyQ' ? -1 : 1);
    } else if (code === 'KeyR' && !e.repeat) this.startRoll();
    else if (code === 'KeyX' && !e.repeat) this.crashTest();
    else if (code === 'ArrowUp' || code === 'ArrowDown' || ((code === 'ArrowLeft' || code === 'ArrowRight') && !range)) {
      e.preventDefault();
      this.move(code === 'ArrowUp' ? 'up' : code === 'ArrowDown' ? 'down' : code === 'ArrowLeft' ? 'left' : 'right');
    }
  };

  private focusables(): HTMLElement[] {
    const root = this.root;
    if (!root) return [];
    return Array.from(root.querySelectorAll<HTMLElement>('.cz-panel button, .cz-panel input')).filter((el) => el.offsetParent !== null);
  }

  private focusFirst(): void {
    const f = this.focusables();
    (f.find((x) => x.classList.contains('cz-opt') || x.classList.contains('cz-range')) ?? f[0])?.focus({ preventScroll: false });
  }

  /** Geometric focus move (nearest control in that direction). */
  private move(dir: 'up' | 'down' | 'left' | 'right'): void {
    const list = this.focusables();
    const cur = document.activeElement as HTMLElement | null;
    if (!cur || !list.includes(cur)) {
      this.focusFirst();
      return;
    }
    const a = cur.getBoundingClientRect();
    const ax = a.left + a.width / 2, ay = a.top + a.height / 2;
    let best: HTMLElement | null = null;
    let bestS = Infinity;
    for (const el of list) {
      if (el === cur) continue;
      const r = el.getBoundingClientRect();
      const dx = r.left + r.width / 2 - ax, dy = r.top + r.height / 2 - ay;
      const along = dir === 'up' ? -dy : dir === 'down' ? dy : dir === 'left' ? -dx : dx;
      const side = dir === 'up' || dir === 'down' ? Math.abs(dx) : Math.abs(dy);
      if (along <= 2) continue;
      const s = along + side * 2.2;
      if (s < bestS) {
        bestS = s;
        best = el;
      }
    }
    if (best) {
      best.focus({ preventScroll: true });
      best.scrollIntoView({ block: 'nearest' });
    }
  }

  private pollPad(dt: number): void {
    const pads = navigator.getGamepads?.() ?? [];
    let gp: Gamepad | null = null;
    for (const g of pads) if (g && g.connected) {
      gp = g;
      break;
    }
    if (!gp) return;
    const btn = (i: number) => gp!.buttons[i]?.pressed ?? false;
    const edge = (i: number) => {
      const now = btn(i);
      const was = this.padPrev[i] ?? true; // held when the editor opened = not a press
      this.padPrev[i] = now;
      return now && !was;
    };
    // right stick turns the preview, triggers zoom
    const rx = gp.axes[2] ?? 0, ry = gp.axes[3] ?? 0;
    if (Math.abs(rx) > 0.18 || Math.abs(ry) > 0.25) {
      this.preview.drag(rx * 420 * dt, Math.abs(ry) > 0.25 ? ry * 160 * dt : 0);
      this.device = 'gamepad';
    }
    const lt = gp.buttons[6]?.value ?? 0, rt = gp.buttons[7]?.value ?? 0;
    if (lt > 0.2) this.preview.zoomBy(1 + lt * 1.2 * dt);
    if (rt > 0.2) this.preview.zoomBy(1 / (1 + rt * 1.2 * dt));
    const ax = gp.axes[0] ?? 0, ay = gp.axes[1] ?? 0;
    const dir = btn(12) || ay < -0.55 ? 'up' : btn(13) || ay > 0.55 ? 'down' : btn(14) || ax < -0.55 ? 'left' : btn(15) || ax > 0.55 ? 'right' : null;
    const step = (d: string) => {
      const el = document.activeElement as HTMLInputElement | null;
      if (el && el.type === 'range' && (d === 'left' || d === 'right')) {
        if (d === 'left') el.stepDown();
        else el.stepUp();
        el.dispatchEvent(new Event('input'));
      } else this.move(d as 'up' | 'down' | 'left' | 'right');
    };
    if (dir !== this.padDir) {
      this.padDir = dir;
      this.padRepeat = 0.36;
      if (dir) {
        this.setDevicePad();
        step(dir);
      }
    } else if (dir) {
      this.padRepeat -= dt;
      if (this.padRepeat <= 0) {
        this.padRepeat = 0.09;
        step(dir);
      }
    }
    if (edge(0)) {
      this.setDevicePad();
      const el = document.activeElement as HTMLElement | null;
      if (el && this.root?.contains(el) && el.tagName === 'BUTTON') el.click();
      else this.focusFirst();
    }
    if (edge(1)) {
      if (this.codeRow?.classList.contains('open')) this.codeRow.classList.remove('open');
      else if (!this.crash.active) this.close();
      return;
    }
    if (edge(2)) this.crashTest();
    if (edge(3)) this.startRoll();
    if (edge(4)) this.stepTab(-1);
    if (edge(5)) this.stepTab(1);
  }

  private setDevicePad(): void {
    if (this.device === 'gamepad') return;
    this.device = 'gamepad';
    this.updateHint();
  }

  dispose(): void {
    this.close();
    this.crash.dispose();
    this.preview.destroy();
  }
}
