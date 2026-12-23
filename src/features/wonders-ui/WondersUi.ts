import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { FeatureSave } from '../../core/Save';
import { registry } from '../../game/registry';
import { len2 } from '../../core/math';
import type { Nav } from '../../nav/Nav';
import { WUI } from './config';
import { bearingOf, Catalog, compassOf, kmText, type WonderEntry } from './Catalog';
import { Labels } from './Labels';
import { Postcard } from './Postcard';
import { Thumbs } from './Thumbs';
import './wonders-ui.css';

export const JETS = ['viper', 'hammerhead', 'wraith'] as const;
export type JetType = (typeof JETS)[number];

interface WuiSave {
  seen: string[];
  wrecks: Record<string, number>;
  jet: string;
  /** null = the default (on, off on phones). */
  postcards: boolean | null;
}

/** ctx.features.wondersUi (G12). */
export interface WondersUiApi {
  readonly catalog: Catalog;
  readonly thumbs: Thumbs;
  isSeen(id: string): boolean;
  wrecks(id: string): number;
  /** Take me there in a jet (default: the last jet used). Returns the report. */
  jetTo(q: string | WonderEntry, type?: string): string;
  /** Crash a jumbo into it (homing dive, impact in ~jumboEta s). */
  jumboInto(q: string | WonderEntry): string;
  /** Teleport to the place (ground). */
  groundTo(q: string | WonderEntry): string;
  /** Open the small card of an entry (label tap). */
  openCard(e: WonderEntry): void;
  postcardsOn(): boolean;
  setPostcards(on: boolean): void;
  /** Bumped when seen / wrecks / thumbnails change (god menu cache key). */
  readonly version: number;
}

const coarse = (): boolean => {
  try {
    return matchMedia('(pointer: coarse)').matches;
  } catch {
    return false;
  }
};

/**
 * G12 · Wonders & discovery: the system. Catalog (every 2 s) → horizon labels (0.25 s scan) → seen ✓ (+ the first-seen
 * postcard, + a real thumbnail) → the label card (Take me there in a jet · Crash a jumbo into it · Teleport · Map).
 * Wrecks are counted from S01's `wonders.collapse` and W04's `giantFall`. Everything runs in uiUpdate (real time).
 */
export class WondersUi implements FeatureSystem, WondersUiApi {
  readonly name = 'wondersUi';
  readonly catalog: Catalog;
  readonly labels: Labels;
  readonly thumbs: Thumbs;
  readonly postcard: Postcard;
  private save!: FeatureSave<WuiSave>;
  private seen = new Set<string>();
  private refreshT = 0;
  private pcGap = 0;
  private offs: (() => void)[] = [];
  private card: HTMLDivElement | null = null;
  private cardEntry: WonderEntry | null = null;
  private cardT = 0;
  private mapWasOpen = false;
  version = 0;
  /** Last "take me there" (agent state). */
  lastJet: { id: string; name: string; type: string } | null = null;
  lastJumbo: { id: string; name: string } | null = null;
  private pcQueue: WonderEntry | null = null;
  private pPlaces = 0;
  private pLabels = 0;

  constructor(readonly ctx: GameContext) {
    this.catalog = new Catalog(ctx);
    this.labels = new Labels(ctx, this.catalog);
    this.thumbs = new Thumbs(ctx);
    this.postcard = new Postcard(ctx, this.thumbs);
  }

  init(): void {
    const ctx = this.ctx;
    this.save = ctx.save.feature<WuiSave>('wondersUi', { seen: [], wrecks: {}, jet: 'viper', postcards: null });
    for (const id of this.save.data.seen ?? []) this.seen.add(id);
    this.pPlaces = ctx.perf.id('wondersUi.places');
    this.pLabels = ctx.perf.id('wondersUi.labels');
    this.labels.init();
    this.postcard.init();
    this.labels.onPick = (e) => this.openCard(e);
    this.labels.isSeen = (id) => this.seen.has(id);
    this.labels.onSeen = (e, nx, ny) => this.markSeen(e, nx, ny);
    this.offs.push(
      ctx.events.on('wonders.collapse', (p) => this.wreck(`wonder-${p.key}`)),
      ctx.events.on('giantFall', (p) => this.wreck(`giant.${p.id}`)),
      ctx.events.on('stateChanged', () => this.closeCard()),
    );
  }

  // ─────────────────────────────── seen / wrecks ───────────────────────────────
  isSeen(id: string): boolean {
    return this.seen.has(id);
  }

  wrecks(id: string): number {
    return this.save?.data.wrecks?.[id] ?? 0;
  }

  private wreck(id: string): void {
    this.save.update((d) => {
      d.wrecks = d.wrecks ?? {};
      d.wrecks[id] = (d.wrecks[id] ?? 0) + 1;
      const keys = Object.keys(d.wrecks);
      if (keys.length > 400) delete d.wrecks[keys[0]];
    });
    this.version++;
  }

  private markSeen(e: WonderEntry, nx: number, ny: number): void {
    if (this.seen.has(e.id)) return;
    this.seen.add(e.id);
    this.save.update((d) => {
      d.seen = d.seen ?? [];
      d.seen.push(e.id);
      if (d.seen.length > 1000) d.seen.splice(0, d.seen.length - 1000);
    });
    this.version++;
    if (!e.wonder) return; // towns / airports / sites: a quiet ✓
    this.ctx.events.emit('toast', { text: `${e.icon} Discovered: ${e.name} ✓`, ms: 2200 });
    // the frame it was first seen in = its thumbnail (cropped around it), unless a postcard replaces it
    if (!this.thumbs.isReal(e.id) && this.ctx.quality.level !== 'low') {
      const id = e.id;
      const span = 0.6;
      queueMicrotask(() => {
        this.thumbs.capture(id, nx, Math.max(0.3, ny + 0.15), span);
      });
    }
    if (e.wonder && this.postcardsOn() && this.pcGap <= 0) this.pcQueue = e;
  }

  postcardsOn(): boolean {
    const s = this.save?.data.postcards;
    if (s === true || s === false) return s && WUI.postcards;
    return WUI.postcards && !coarse();
  }

  setPostcards(on: boolean): void {
    this.save.update((d) => {
      d.postcards = on;
    });
  }

  // ─────────────────────────────── frame ───────────────────────────────
  uiUpdate(realDt: number): void {
    const ctx = this.ctx;
    const dt = Math.min(0.1, Math.max(0, realDt));
    const perf = ctx.perf;
    this.refreshT -= dt;
    if (ctx.game.state === 'driving') {
      perf.begin(this.pPlaces);
      try {
        this.catalog.pumpPlaces();
      } catch {
        /* providers */
      }
      perf.end(this.pPlaces);
      // ASK-T1-mxrd93ev: no rebuild while the warp is up / the arrival streams (the labels keep the last list), and
      // the rebuild itself is sliced through ctx.tasks (one source per slice: 390 + 196 ms frames after an anchor)
      if (ctx.streaming?.quiet || ctx.features.teleport?.busy || ctx.tasks.covered()) {
        if (this.refreshT < 0.6) this.refreshT = 0.6;
      } else if (this.refreshT <= 0) {
        this.refreshT = Math.max(0.5, WUI.refreshS);
        this.catalog.refreshSliced(Math.max(40, WUI.labelMax / 1000 + 5));
      }
    }
    perf.begin(this.pLabels);
    this.labels.update(dt);
    perf.end(this.pLabels);
    this.thumbs.pump();
    this.pcGap -= dt;
    if (this.pcQueue && !this.postcard.active) {
      const e = this.pcQueue;
      if (this.postcard.canStart()) {
        this.pcQueue = null;
        if (this.postcard.begin(e)) this.pcGap = WUI.postcardGap;
      } else if (ctx.game.state !== 'driving') this.pcQueue = null;
    }
    this.postcard.update();
    // pad MAP (or N) while a label is up / was just looked at: the map opens on that wonder's card
    const open = !!ctx.nav.mapOpen;
    if (open && !this.mapWasOpen) {
      const L = this.labels;
      const e = this.cardEntry ?? L.recent(2);
      if (e) this.showOnMap(e);
    }
    this.mapWasOpen = open;
    if (this.card && this.cardEntry) {
      this.cardT += dt;
      if (this.cardT > 12 || ctx.features.god?.isOpen || open) this.closeCard();
    }
  }

  private showOnMap(e: WonderEntry): void {
    try {
      const nav = this.ctx.nav as unknown as Nav;
      const ms = nav.mapScreen;
      if (!ms) return;
      if (!ms.selectEntry(e.id)) ms.dropPin(e.ax, e.az);
      ms.setView(e.ax, e.az, undefined, true);
    } catch {
      /* map */
    }
  }

  // ─────────────────────────────── actions ───────────────────────────────
  private entry(q: string | WonderEntry): WonderEntry | null {
    if (typeof q !== 'string') return q;
    if (!this.catalog.list.length) {
      this.catalog.sweepAll();
      this.catalog.refresh();
    }
    return this.catalog.find(q);
  }

  jetTo(q: string | WonderEntry, type?: string): string {
    const ctx = this.ctx;
    const e = this.entry(q);
    if (!e) return `error: no wonder or landmark "${typeof q === 'string' ? q : ''}" (landmarks lists them)`;
    const tp = ctx.features.teleport;
    const want = (type && (JETS as readonly string[]).includes(type) ? type : this.save.data.jet) || 'viper';
    const id = [`plane.${want}`, `jet.${want}`, 'plane.viper', 'plane.bizjet'].find((p) => registry.playable(p));
    if (!id) return 'error: no jets in this build';
    const jet = id.slice(id.indexOf('.') + 1);
    if (jet !== this.save.data.jet && (JETS as readonly string[]).includes(jet)) this.save.update((d) => void (d.jet = jet));
    // 6 km out on the line from you to it, nose on it
    const f = this.catalog.focusAbs({ x: 0, z: 0 });
    let dx = e.ax - f.x, dz = e.az - f.z;
    let l = len2(dx, dz);
    if (l < 1) {
      dx = 0;
      dz = -1;
      l = 1;
    }
    const out = Math.max(1500, WUI.jetOut);
    const sx = e.ax - (dx / l) * out, sz = e.az - (dz / l) * out;
    const heading = bearingOf(dx, dz);
    const agl = Math.round(Math.max(WUI.jetAglMin, Math.min(WUI.jetAglMax, WUI.jetAglK * e.height)));
    this.lastJet = { id: e.id, name: e.name, type: jet };
    this.closeCard();
    if (!tp) {
      return ctx.commands.run(`fly ${jet} agl ${agl} heading ${heading} speed ${WUI.jetSpeed} at ${Math.round(sx)} ${Math.round(sz)}`);
    }
    const rep = tp.go(
      { id: `${e.id}.jet`, name: e.name, icon: e.icon, ax: sx, az: sz },
      { as: id, alt: agl, heading, speed: WUI.jetSpeed, exact: true, coverTitle: e.name, coverIcon: '✈', coverText: `${jet} · ${kmText(out)} out · nose on it` },
    );
    if (rep.startsWith('error')) return rep;
    return `${jet} ${kmText(out)} from ${e.name}, ${agl} m up, heading ${heading}° at ${Math.round(WUI.jetSpeed * 3.6)} km/h`;
  }

  jumboInto(q: string | WonderEntry): string {
    const ctx = this.ctx;
    const e = this.entry(q);
    if (!e) return `error: no wonder or landmark "${typeof q === 'string' ? q : ''}" (landmarks lists them)`;
    const f = this.catalog.focusAbs({ x: 0, z: 0 });
    // come in from your side, so the jumbo flies past the way you look
    const from = len2(f.x - e.ax, f.z - e.az) > 50 ? bearingOf(f.x - e.ax, f.z - e.az) : 90;
    this.lastJumbo = { id: e.id, name: e.name };
    this.closeCard();
    try {
      if (ctx.features.god?.isOpen) ctx.features.god.close();
      if (ctx.nav.mapOpen) ctx.nav.closeMap();
    } catch {
      /* menus */
    }
    const eta = Math.max(6, Math.min(40, WUI.jumboEta));
    const cmd = `fly jumbo target ${e.target} in ${eta} from ${from}`;
    const tp = ctx.features.teleport;
    const d = len2(f.x - e.ax, f.z - e.az);
    if (!tp || d < 7000) return ctx.commands.exec(cmd);
    // far: warp next to it first (terrain + the wonder stream in behind the cover), the dive starts at the reveal
    const fr = (from * Math.PI) / 180;
    const ux = Math.sin(fr), uz = -Math.cos(fr);
    const go = tp.go(
      { id: `${e.id}.jumbo`, name: e.name, icon: e.icon, ax: e.ax + ux * 2500, az: e.az + uz * 2500 },
      {
        alt: 600, heading: (from + 180) % 360, exact: true, quiet: true, coverTitle: e.name, coverIcon: '🛫', coverText: `jumbo · impact in ${eta} s`,
        beforeReveal: () => {
          ctx.commands.exec(cmd);
        },
      },
    );
    if (go.startsWith('error')) return ctx.commands.exec(cmd);
    return `jumbo homing on ${e.name} after the warp (${kmText(d)} away): impact ≈ ${eta} s after the arrival`;
  }

  groundTo(q: string | WonderEntry): string {
    const e = this.entry(q);
    if (!e) return 'error: no such place';
    this.closeCard();
    return this.ctx.commands.run(`teleport ${/^[a-z0-9._-]+$/.test(e.id) ? e.id : `at ${Math.round(e.ax)} ${Math.round(e.az)}`} alt ground`);
  }

  // ─────────────────────────────── the label card ───────────────────────────────
  openCard(e: WonderEntry): void {
    const host = document.getElementById('ui-root') ?? document.body;
    if (!this.card) {
      const c = document.createElement('div');
      c.className = 'wui-card';
      c.setAttribute('data-feature', 'wondersUi');
      c.addEventListener('pointerdown', (ev) => ev.stopPropagation());
      host.append(c);
      this.card = c;
    }
    this.cardEntry = e;
    this.cardT = 0;
    const c = this.card;
    const seen = this.seen.has(e.id);
    const w = this.wrecks(e.id);
    const btn = (icon: string, label: string, cls: string, run: () => string) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `wui-cb ${cls}`;
      b.innerHTML = `<span class="wui-cb-i"></span><span class="wui-cb-l"></span>`;
      (b.firstChild as HTMLElement).textContent = icon;
      (b.lastChild as HTMLElement).textContent = label;
      b.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const r = run();
        if (r.startsWith('error')) this.ctx.events.emit('toast', { text: r.replace(/^error: /, '⚠ '), ms: 2600 });
      });
      return b;
    };
    c.replaceChildren();
    const th = document.createElement('div');
    th.className = 'wui-card-th';
    th.textContent = e.icon;
    this.thumbs.apply(e, th);
    const tx = document.createElement('div');
    tx.className = 'wui-card-tx';
    const nm = document.createElement('div');
    nm.className = 'wui-card-nm';
    nm.textContent = `${e.name}${seen ? ' ✓' : ''}`;
    const sub = document.createElement('div');
    sub.className = 'wui-card-sub';
    sub.textContent = `${e.kindLabel} · ${kmText(e.d)} ${compassOf(e.bearing)}${w ? ` · destroyed ${w}×` : ''}${e.state && e.state !== 'intact' && e.state !== 'standing' ? ` · ${e.state}` : ''}`;
    tx.append(nm, sub);
    const x = document.createElement('button');
    x.type = 'button';
    x.className = 'wui-card-x';
    x.textContent = '✕';
    x.addEventListener('click', (ev) => {
      ev.stopPropagation();
      this.closeCard();
    });
    const top = document.createElement('div');
    top.className = 'wui-card-top';
    top.append(th, tx, x);
    const row = document.createElement('div');
    row.className = 'wui-card-row';
    row.append(
      btn('✈', 'Take me there in a jet', 'primary', () => this.jetTo(e)),
      btn('🛫', 'Crash a jumbo into it', 'danger', () => this.jumboInto(e)),
      btn('📍', 'Teleport (ground)', '', () => this.groundTo(e)),
      btn('🗺', 'Map', '', () => {
        this.closeCard();
        this.ctx.nav.openMap();
        if (this.ctx.lazy?.pending('map')) void this.ctx.lazy.load('map', () => this.showOnMap(e)); // T1 hook (Z12)
        else this.showOnMap(e);
        return 'map';
      }),
    );
    c.append(top, row);
    c.classList.add('on');
  }

  closeCard(): void {
    this.cardEntry = null;
    this.card?.classList.remove('on');
  }

  // ─────────────────────────────── agent ───────────────────────────────
  json(): unknown {
    const L = this.labels;
    return {
      labels: L.shownNames.slice(),
      labelCount: L.count,
      labelPeak: L.peak,
      labelsForced: L.forced,
      catalog: this.catalog.list.length,
      slowPlaces: this.catalog.slowName ? `${this.catalog.slowName} ${this.catalog.slowMs.toFixed(1)} ms` : null,
      seen: this.seen.size,
      postcards: this.postcardsOn(),
      postcard: this.postcard.active?.name ?? null,
      postcardsShown: this.postcard.shown,
      thumbs: this.thumbs.captures,
      lastJet: this.lastJet,
      lastJumbo: this.lastJumbo,
      jet: this.save?.data.jet ?? 'viper',
      wrecks: Object.keys(this.save?.data.wrecks ?? {}).length,
    };
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs.length = 0;
    this.catalog.cancelRefresh();
    this.postcard.dispose();
    this.labels.dispose();
    this.thumbs.clearQueue();
    this.card?.remove();
    this.card = null;
  }
}
