import './map.css';
import * as THREE from 'three';
import type { RenderView } from '../../core/Engine';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import { compassOf, formatDistance, niceScale } from '../../nav/format';
import { navIcon, type NavIconName } from '../../nav/icons';
import type { Nav } from '../../nav/Nav';
import type { NavPoi } from '../../nav/pois';
import { RING_COLORS, RING_WORDS } from '../../terrain/biomes/types';
import { ActionRow } from './ActionRow';
import { runMapAction, type MapActionDef, type MapTarget } from './actions';
import { MAP_MAX_LEVEL, MapRenderer, mapLevel } from './MapRenderer';
import { TileCache } from './TileCache';

/** "Ground", "500 m", "3 km", "10 km". */
const altLabel = (m: number): string => (m < 0.5 ? 'Ground' : m < 1000 ? `${Math.round(m)} m` : `${+(m / 1000).toFixed(1)} km`);

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

/**
 * The Map screen (SPEC-PART2 §3, SPEC-PART3 §2): full-screen, zoomable/pannable top-down map generated from the
 * seed, with places (discovered vs not), the car, the active route, Directions and Teleport. Mobile-first landscape
 * layout. The game is paused while it's open, so it runs its own rAF loop and renders only when something changed.
 * Input: drag / pinch / wheel / double-tap, keyboard (arrows/WASD pan, +/- zoom, Enter directions, T teleport,
 * C recentre, L places, Esc/N close) and gamepad (left stick pan, triggers zoom, A select/directions, Y teleport).
 */
export class MapScreen {
  isOpen = false;
  private built = false;
  private root!: HTMLDivElement;
  private canvas!: HTMLCanvasElement;
  private pulse!: HTMLDivElement;
  private renderer!: MapRenderer;
  private tiles: TileCache | null = null;
  private sub!: HTMLDivElement;
  private routeChip!: HTMLDivElement;
  private routeText!: HTMLSpanElement;
  private scaleBar!: HTMLElement;
  private scaleLabel!: HTMLSpanElement;
  private loading!: HTMLDivElement;
  private list!: HTMLDivElement;
  private listBtn!: HTMLButtonElement;
  private card!: HTMLDivElement;
  private cardIc!: HTMLDivElement;
  private cardName!: HTMLDivElement;
  private cardMeta!: HTMLDivElement;
  private cardWhy!: HTMLDivElement;
  private cardAlt!: HTMLDivElement;
  private altBtns: HTMLButtonElement[] = [];
  /** U02: the chosen arrival height (index into CONFIG.nav.teleportAlts). */
  private alt = 0;
  private dirBtn!: HTMLButtonElement;
  private tpBtn!: HTMLButtonElement;
  /** Touch long-press (drop a pin) timer + the pointer it belongs to. */
  private pressTimer = 0;
  private pressId = -1;
  private pressFired = false;
  /** U02 slice B: registered map actions of the place / pin card (Take off here, Meteor here, Nuke here…). */
  private acts!: ActionRow;
  private actsT = 0;
  // sky plane card (missiles): its buttons are registered 'plane' map actions (Shoot → pick a site, Shoot down, Ram…)
  private sky!: HTMLDivElement;
  private skyName!: HTMLDivElement;
  private skyMeta!: HTMLDivElement;
  private skyBody!: HTMLDivElement;
  private skyActs!: ActionRow;
  private skyMode: 'actions' | 'pick' = 'actions';
  private skyT = 0;
  private listOpen = false;
  private dirty = true;
  private raf = 0;
  private lastT = 0;
  private lastDraw = 0;
  private listSig = '';
  // interaction
  private pointers = new Map<number, { x: number; y: number; sx: number; sy: number; t: number }>();
  private pinch: { d: number; ppm: number; mx: number; my: number; ax: number; az: number } | null = null;
  private vel = { x: 0, y: 0 };
  private lastMove = 0;
  private lastTap = { t: 0, x: 0, y: 0 };
  private anim: { cx: number; cz: number; ppm: number; t: number } | null = null;
  private keysHeld = new Set<string>();
  private padPrev: boolean[] = [];
  private savedPpm = CONFIG.nav.mapStartPpm;
  /** The 3D view while the (opaque) map covers it: an empty scene saves the GPU/battery and keeps panning smooth. */
  private savedView: RenderView | null = null;
  private blankScene: THREE.Scene | null = null;
  private blankTimer = 0;

  constructor(
    private nav: Nav,
    private ctx: GameContext,
  ) {}

  // ─────────────────────────────── DOM ───────────────────────────────
  private build(): void {
    if (this.built) return;
    this.built = true;
    const root = el('div', 'nav-map');
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-label', 'Map');
    root.setAttribute('aria-hidden', 'true');
    this.root = root;
    this.canvas = el('canvas', 'nm-canvas');
    this.pulse = el('div', 'nm-pulse');
    this.pulse.append(el('i'));
    root.append(this.canvas, this.pulse, el('div', 'nm-vignette'));

    // top-left: back + title
    const top = el('div', 'nm-top');
    const back = this.roundBtn('back', 'Close map (Esc)', () => this.nav.dismissMap());
    const title = el('div', 'nm-title');
    const deco = el('div', 'deco-title');
    deco.append(el('i'), el('span', '', 'Map'), el('i'));
    this.sub = el('div', 'nm-sub', '');
    title.append(deco, this.sub);
    top.append(back, title);

    // active route chip (top centre)
    this.routeChip = el('div', 'nm-route');
    this.routeText = el('span');
    const stop = el('button', '', 'Stop');
    stop.type = 'button';
    stop.addEventListener('click', () => {
      this.click();
      this.nav.setDestination(null);
      this.markDirty();
    });
    this.routeChip.append(this.routeText, stop);

    // right: zoom / locate / places
    const ctrls = el('div', 'nm-ctrls');
    const zin = this.roundBtn('plus', 'Zoom in (+)', () => this.zoomBy(1.6));
    const zout = this.roundBtn('minus', 'Zoom out (−)', () => this.zoomBy(1 / 1.6));
    zin.classList.add('nm-zoomb');
    zout.classList.add('nm-zoomb');
    ctrls.append(
      zin,
      zout,
      this.roundBtn('world', 'The whole world: every ring and biome (Home)', () => this.showWorld()),
      this.roundBtn('dice', 'Surprise me: a random biome, 500 m up', () => this.surprise()),
      this.roundBtn('locate', 'Centre on you (C)', () => this.recenter()),
      (this.listBtn = this.roundBtn('list', 'Places (L)', () => this.toggleList())),
    );
    const compass = el('div', 'nm-compass', 'N');

    // scale bar + hint + loading
    this.scaleBar = el('i');
    this.scaleLabel = el('span', '', '');
    const scale = el('div', 'nm-scale');
    scale.append(this.scaleLabel, this.scaleBar);
    const hint = el('div', 'nm-hint', 'Drag to pan · scroll to zoom out to the whole world · tap a place or a plane · right-click / long-press anywhere: a pin + its actions (F)');
    this.loading = el('div', 'nm-loading', 'Charting the land…');

    // places panel
    const places = el('aside', 'nm-places panel');
    const ph = el('div', 'nm-places-h');
    const pdeco = el('div', 'deco-title');
    pdeco.append(el('i'), el('span', '', 'Places'), el('i'));
    ph.append(pdeco, this.roundBtn('close', 'Close list', () => this.toggleList(false)));
    (ph.lastChild as HTMLElement).style.cssText = 'width:36px;height:36px';
    this.list = el('div', 'nm-list');
    places.append(ph, this.list);

    // selected place card
    this.card = el('div', 'nm-card panel');
    this.cardIc = el('div', 'nm-card-ic');
    const ct = el('div', 'nm-card-t');
    this.cardName = el('div', 'nm-card-n');
    this.cardMeta = el('div', 'nm-card-m');
    this.cardWhy = el('div', 'nm-card-why');
    // U02: arrival height chips (Ground · 500 m · 3 km · 10 km): V / pad d-pad ←→ cycle, tap one to pick
    this.cardAlt = el('div', 'nm-alt');
    this.altBtns = CONFIG.nav.teleportAlts.map((a, i) => {
      const b = el('button', 'nm-alt-b', altLabel(a));
      b.type = 'button';
      b.title = a > 0 ? `Arrive ${altLabel(a)} above the ground (V)` : 'Arrive on the ground (V)';
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        this.click();
        this.setAlt(i);
      });
      this.cardAlt.append(b);
      return b;
    });
    ct.append(this.cardName, this.cardMeta, this.cardWhy, this.cardAlt);
    const cb = el('div', 'nm-card-b');
    this.dirBtn = this.bigBtn('route', 'Directions', 'btn btn-mint', () => this.onDirections());
    this.tpBtn = this.bigBtn('teleport', 'Teleport', 'btn btn-primary', () => this.onTeleport());
    cb.append(this.dirBtn, this.tpBtn);
    // U02 slice B: a row of registered actions under the card (≤ 4 on phones + Teleport / Directions = 6)
    this.acts = new ActionRow(el('div', 'nm-acts'), 'place', this.ctx, 4, (d) => this.runAct(d, this.acts.target));
    this.card.append(this.cardIc, ct, cb, this.acts.host);

    // selected sky plane card
    this.sky = el('div', 'nm-card nm-sky panel');
    const sic = el('div', 'nm-card-ic', '✈️');
    const st = el('div', 'nm-card-t');
    this.skyName = el('div', 'nm-card-n');
    this.skyMeta = el('div', 'nm-card-m');
    st.append(this.skyName, this.skyMeta);
    this.skyBody = el('div', 'nm-sky-b');
    this.skyActs = new ActionRow(this.skyBody, 'plane', this.ctx, 6, (d) => this.runAct(d, this.skyActs.target));
    this.sky.append(sic, st, this.skyBody);
    this.sky.addEventListener('pointerdown', (e) => e.stopPropagation());
    root.append(top, this.routeChip, ctrls, compass, scale, hint, this.loading, places, this.card, this.sky);
    (document.getElementById('ui-root') ?? document.body).append(root);

    this.tiles = new TileCache();
    this.tiles.onTile = () => this.markDirty();
    this.renderer = new MapRenderer(this.canvas, this.nav, this.ctx, this.tiles);
    this.bindPointer();
    window.addEventListener('resize', () => this.isOpen && this.markDirty());
  }

  private roundBtn(icon: NavIconName, label: string, fn: () => void): HTMLButtonElement {
    const b = el('button', 'nm-round');
    b.type = 'button';
    b.title = label;
    b.setAttribute('aria-label', label);
    b.append(navIcon(icon));
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      this.click();
      fn();
    });
    return b;
  }

  private bigBtn(icon: NavIconName, label: string, cls: string, fn: () => void): HTMLButtonElement {
    const b = el('button', cls);
    b.type = 'button';
    b.append(navIcon(icon), el('span', 'nm-lbl', label));
    b.addEventListener('click', () => fn());
    return b;
  }

  private click(): void {
    try {
      this.ctx.audio?.ui?.('click');
    } catch {
      /* audio not ready */
    }
  }

  // ─────────────────────────────── open / close ───────────────────────────────
  open(): void {
    this.build();
    this.isOpen = true;
    this.root.classList.add('visible');
    this.root.setAttribute('aria-hidden', 'false');
    document.getElementById('ui-root')?.classList.add('nav-map-open');
    const wide = window.innerWidth >= 1000 && window.innerHeight >= 560;
    this.toggleList(wide);
    // centre on the player (keep the zoom from last time)
    const f = this.nav.focusAbs();
    const v = this.renderer.view;
    v.cx = f.x;
    v.cz = f.z;
    v.ppm = this.savedPpm;
    // with a route, frame the destination too
    const d = this.nav.destination;
    if (d) this.frame([f.x, d.ax], [f.z, d.az], false);
    this.anim = null;
    this.vel.x = this.vel.y = 0;
    this.select(this.renderer.selected && this.nav.entries().includes(this.renderer.selected) ? this.renderer.selected : null);
    this.listSig = '';
    this.padPrev = [];
    this.markDirty();
    this.lastT = performance.now();
    cancelAnimationFrame(this.raf);
    this.raf = requestAnimationFrame(this.loop);
    clearTimeout(this.blankTimer);
    this.blankTimer = window.setTimeout(() => this.blank3D(true), 320); // after the fade-in
    try {
      this.ctx.audio?.ui?.('confirm');
    } catch {
      /* audio not ready */
    }
  }

  close(): void {
    if (!this.built) return;
    this.isOpen = false;
    clearTimeout(this.blankTimer);
    this.blank3D(false);
    this.root.classList.remove('visible');
    this.root.setAttribute('aria-hidden', 'true');
    document.getElementById('ui-root')?.classList.remove('nav-map-open');
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    clearTimeout(this.pressTimer);
    this.pressTimer = 0;
    this.pressFired = false;
    this.pointers.clear();
    this.pinch = null;
    this.keysHeld.clear();
    this.savedPpm = this.renderer.view.ppm;
    this.tiles?.cancelQueued();
    if (document.activeElement instanceof HTMLElement && this.root.contains(document.activeElement)) document.activeElement.blur();
  }

  markDirty(): void {
    this.dirty = true;
  }

  private blank3D(on: boolean): void {
    const engine = this.ctx.engine;
    try {
      if (on && this.isOpen && !this.savedView) {
        this.blankScene ??= new THREE.Scene();
        this.savedView = engine.view;
        engine.setView({ scene: this.blankScene, camera: engine.view.camera });
      } else if (!on && this.savedView) {
        if (engine.view.scene === this.blankScene) engine.setView(this.savedView);
        this.savedView = null;
      }
    } catch (err) {
      console.warn('[map] view swap failed', err);
      this.savedView = null;
    }
  }

  /**
   * Warm the tile cache in the background (workers) around the player at the default zoom, so the first open is
   * instant. Called by Nav a few seconds into driving.
   */
  prefetch(): void {
    this.build();
    const tiles = this.tiles;
    if (!tiles) return;
    const f = this.nav.focusAbs();
    const ppm = this.savedPpm;
    const size = CONFIG.nav.mapTilePx;
    const L = mapLevel(ppm);
    const halfW = window.innerWidth / 2 / ppm;
    const halfH = window.innerHeight / 2 / ppm;
    tiles.beginFrame();
    for (const lv of [Math.min(MAP_MAX_LEVEL, L + 2), L]) {
      const tw = size * Math.pow(2, lv);
      for (let tz = Math.floor((f.z - halfH) / tw); tz <= Math.floor((f.z + halfH) / tw); tz++)
        for (let tx = Math.floor((f.x - halfW) / tw); tx <= Math.floor((f.x + halfW) / tw); tx++)
          tiles.need(lv, tx, tz, (lv === L ? 1e5 : 0) + Math.hypot((tx + 0.5) * tw - f.x, (tz + 0.5) * tw - f.z));
    }
    tiles.flush();
  }

  // ─────────────────────────────── loop ───────────────────────────────
  private loop = (now: number): void => {
    if (!this.isOpen) return;
    this.raf = requestAnimationFrame(this.loop);
    const dt = Math.min(0.05, (now - this.lastT) / 1000);
    this.lastT = now;
    const v = this.renderer.view;
    // fly-to animation
    if (this.anim) {
      const k = 1 - Math.exp(-dt * 9);
      v.cx += (this.anim.cx - v.cx) * k;
      v.cz += (this.anim.cz - v.cz) * k;
      v.ppm *= Math.pow(this.anim.ppm / v.ppm, k);
      if (Math.abs(this.anim.cx - v.cx) * v.ppm < 0.5 && Math.abs(this.anim.cz - v.cz) * v.ppm < 0.5 && Math.abs(Math.log(this.anim.ppm / v.ppm)) < 0.004) this.anim = null;
      this.dirty = true;
    }
    // pan inertia
    if (!this.pointers.size && (Math.abs(this.vel.x) > 2 || Math.abs(this.vel.y) > 2)) {
      v.cx -= (this.vel.x * dt) / v.ppm;
      v.cz -= (this.vel.y * dt) / v.ppm;
      const damp = Math.exp(-dt * 5);
      this.vel.x *= damp;
      this.vel.y *= damp;
      this.dirty = true;
    }
    // held keys + gamepad
    let px = 0;
    let py = 0;
    let zoom = 0;
    const kh = this.keysHeld;
    if (kh.has('ArrowLeft') || kh.has('KeyA')) px -= 1;
    if (kh.has('ArrowRight') || kh.has('KeyD')) px += 1;
    if (kh.has('ArrowUp') || kh.has('KeyW')) py -= 1;
    if (kh.has('ArrowDown') || kh.has('KeyS')) py += 1;
    if (kh.has('Equal') || kh.has('NumpadAdd') || kh.has('PageUp') || kh.has('KeyE')) zoom += 1;
    if (kh.has('Minus') || kh.has('NumpadSubtract') || kh.has('PageDown') || kh.has('KeyQ')) zoom -= 1;
    const pad = this.pollPad();
    px += pad.x;
    py += pad.y;
    zoom += pad.zoom;
    if (px || py) {
      const speed = 620;
      v.cx += (px * speed * dt) / v.ppm;
      v.cz += (py * speed * dt) / v.ppm;
      this.anim = null;
      this.dirty = true;
    }
    if (zoom) {
      this.zoomAt(Math.pow(2, zoom * dt * 2.2), this.renderer.W / 2, this.renderer.H / 2);
      this.anim = null;
    }
    // render only on change (the player pulse is a CSS animation on a DOM element)
    if (this.renderer.resize()) this.dirty = true;
    // the sky traffic moves: redraw a few times a second while there is some
    this.skyT -= dt;
    if (this.skyT <= 0 && this.ctx.missiles?.sky.length) {
      this.skyT = 0.2;
      this.dirty = true;
      if (this.renderer.skySelected !== null) this.fillSky();
    }
    if (this.dirty) this.draw(now);
  };

  private draw(now: number): void {
    this.dirty = false;
    this.lastDraw = now;
    const v = this.renderer.view;
    v.ppm = Math.min(CONFIG.nav.mapMaxPpm, Math.max(CONFIG.nav.mapMinPpm, v.ppm));
    this.renderer.render(now);
    const R = this.renderer;
    const on = R.playerX > -30 && R.playerY > -30 && R.playerX < R.W + 30 && R.playerY < R.H + 30;
    this.pulse.style.transform = on ? `translate(${R.playerX.toFixed(1)}px, ${R.playerY.toFixed(1)}px)` : 'translate(-9999px, 0)';
    this.updateChrome();
  }

  private updateChrome(): void {
    const units = this.ctx.settings.values.units;
    const list = this.nav.entries();
    const s = `📍 ${list.length} places · teleport anywhere`;
    if (this.sub.textContent !== s) this.sub.textContent = s;
    // scale bar
    const sc = niceScale(1 / this.renderer.view.ppm, 90, units);
    this.scaleBar.style.width = `${Math.round(sc.px)}px`;
    if (this.scaleLabel.textContent !== sc.label) this.scaleLabel.textContent = sc.label;
    // route chip
    const d = this.nav.destination;
    const r = this.nav.active;
    this.routeChip.classList.toggle('show', !!d && !!r);
    if (d && r) {
      const t = `🧭 ${d.name} · ${formatDistance(r.remaining, units)}`;
      if (this.routeText.textContent !== t) this.routeText.textContent = t;
    }
    this.loading.classList.toggle('show', !!this.tiles?.busy && (this.tiles?.size ?? 0) < 6);
    // places list (rebuild when membership / discovery / destination change; distances refresh on open)
    const sig = list.map((p) => `${p.id}:${p.discovered ? 1 : 0}`).join(',') + `|${d?.id ?? ''}|${this.renderer.selected?.id ?? ''}|${units}|${this.nav.entry('pin')?.ax ?? ''}`;
    if (sig !== this.listSig) {
      this.listSig = sig;
      this.buildList(list);
    }
    if (this.renderer.selected) this.fillCard(this.renderer.selected);
  }

  /**
   * The places panel = the Teleport menu until G01/G02: your pin, places nearby (city / terrain / highways), airports,
   * seas & sites, the 27 biomes by ring (nearest site of each), then anything else registered. Every row teleports.
   */
  private buildList(list: NavPoi[]): void {
    const f = this.nav.focusAbs();
    const fx = f.x;
    const fz = f.z;
    const units = this.ctx.settings.values.units;
    const groups = new Map<string, NavPoi[]>();
    const keyOf = (p: NavPoi): string => {
      if (p.source === 'pin') return 'pin';
      if (p.source !== 'place') return 'near';
      if (p.cat === 'biome') return `ring${Math.max(0, Math.min(4, p.ring ?? 0))}`;
      if (p.cat === 'airport') return 'airport';
      if (p.cat === 'site' || p.cat === 'island' || p.cat === 'wonder' || p.cat === 'tower') return 'site';
      return 'other';
    };
    for (const p of list) {
      const k = keyOf(p);
      let g = groups.get(k);
      if (!g) groups.set(k, (g = []));
      g.push(p);
    }
    const order: [string, string, string | null][] = [
      ['pin', 'Your pin', '#e2584c'],
      ['near', 'Nearby', null],
      ['airport', 'Airports', '#5cc8d6'],
      ['site', 'Seas, sites & wonders', '#2aa3c4'],
      ...[0, 1, 2, 3, 4].map((k): [string, string, string] => [`ring${k}`, `Biomes · ring ${k} ${RING_WORDS[k]}`, RING_COLORS[k]]),
      ['other', 'More places', null],
    ];
    this.list.textContent = '';
    for (const [key, title, color] of order) {
      const items = groups.get(key);
      if (!items?.length) continue;
      items.sort((a, b) => Math.hypot(a.ax - fx, a.az - fz) - Math.hypot(b.ax - fx, b.az - fz));
      const h = el('div', 'nm-sec');
      if (color) {
        const dot = el('i');
        dot.style.background = color;
        h.append(dot);
      }
      h.append(el('span', '', title));
      this.list.append(h);
      for (const p of items) this.list.append(this.listRow(p, fx, fz, units));
    }
  }

  private listRow(p: NavPoi, fx: number, fz: number, units: 'kmh' | 'mph'): HTMLDivElement {
    const row = el('div', 'nm-row');
    const b = el('button', `nm-item${p === this.renderer.selected ? ' sel' : ''}`);
    b.type = 'button';
    const ic = el('span', 'nm-item-ic', p.icon);
    if (p.cat === 'biome' && p.ring !== undefined) ic.style.boxShadow = `inset 0 0 0 2.5px ${RING_COLORS[Math.max(0, Math.min(4, p.ring))]}`;
    const t = el('span', 'nm-item-t');
    const d = Math.hypot(p.ax - fx, p.az - fz);
    const where = `${formatDistance(d, units)} ${d > 30 ? compassOf(p.ax - fx, p.az - fz) : ''}`.trim();
    const extra = p.source === 'place' || p.source === 'pin' ? '' : p.discovered ? ' · ✓ been there' : '';
    t.append(el('span', 'nm-item-n', p.name), el('span', 'nm-item-m', `${where}${extra}`));
    b.append(ic, t);
    if (this.nav.destination?.id === p.id) b.append(el('span', 'nm-item-dest', '🧭'));
    b.addEventListener('click', () => {
      this.click();
      this.select(p);
      this.flyTo(p.ax, p.az, this.placePpm(p));
      if (window.innerWidth < 1000) this.toggleList(false);
    });
    row.append(b);
    // one-tap teleport (at the place's own arrival height): the fastest way to the fun
    const tp = el('button', 'nm-tp');
    tp.type = 'button';
    tp.title = `Teleport to ${p.name}`;
    tp.setAttribute('aria-label', `Teleport to ${p.name}`);
    tp.append(navIcon('teleport'));
    tp.addEventListener('click', (e) => {
      e.stopPropagation();
      this.select(p);
      this.onTeleport();
    });
    row.append(tp);
    return row;
  }

  /** The zoom a picked place is shown at: whole biome regions, an airport with its runways, a street. */
  private placePpm(p: NavPoi): number {
    const P = CONFIG.nav.mapPlacePpm ?? {};
    const want = p.source === 'pin' ? this.renderer.view.ppm : P[p.cat ?? ''] ?? (p.source === 'place' ? P.site : undefined) ?? Math.max(this.renderer.view.ppm, P.default ?? 0.3);
    return want ?? 0.3;
  }

  private toggleList(on = !this.listOpen): void {
    this.listOpen = on;
    this.root.classList.toggle('list-open', on);
    this.listBtn.classList.toggle('on', on);
  }

  // ─────────────────────────────── selection / card ───────────────────────────────
  /** The turret under a tap (its map marker), while picking one to shoot from. */
  private pickTurret(x: number, y: number): string | null {
    const R = this.renderer;
    let best: string | null = null;
    let bd = 34;
    for (const s of this.ctx.missiles?.sites ?? []) {
      const d = Math.hypot(R.sx(s.ax) - x, R.sy(s.az) - y);
      if (d < bd) {
        bd = d;
        best = s.id;
      }
    }
    return best;
  }

  private selectSky(id: number | null): void {
    if (id !== this.renderer.skySelected) this.skyActs.reset();
    this.renderer.skySelected = id;
    this.skyMode = 'actions';
    this.renderer.shootMode = false;
    this.sky.classList.toggle('visible', id !== null);
    this.root.classList.toggle('has-sky', id !== null);
    if (id !== null) this.fillSky(true);
    this.markDirty();
  }

  /**
   * The sky plane card: what it is + its registered 'plane' map actions (src/features/map/builtins.ts: Shoot →
   * the air-defence sites, Shoot down, Ram it, Watch it, Meteor it, Nuke; owners add theirs), or the turret pick.
   */
  private fillSky(rebuild = false): void {
    const M = this.ctx.missiles;
    const id = this.renderer.skySelected;
    const p = M?.sky.find((q) => q.id === id);
    if (!M || !p || p.hit) {
      this.selectSky(null);
      return;
    }
    const f = this.nav.focusAbs();
    const units = this.ctx.settings.values.units;
    this.skyName.textContent = p.name;
    this.skyMeta.textContent = `${Math.round(p.alt)} m up · ${Math.round(p.speed * 3.6)} km/h · ${formatDistance(Math.hypot(p.ax - f.x, p.az - f.z), units)} away`;
    if (p.pax) this.skyMeta.textContent = `👥 ${p.pax} on board · ${this.skyMeta.textContent}`; // T7 hook (P04): the card reads like a news ticker
    const t = this.skyActs.target;
    t.id = String(p.id);
    t.ax = p.ax;
    t.az = p.az;
    t.name = p.name;
    t.cat = p.type;
    t.ref = p;
    if (this.skyMode === 'actions') {
      // the set changes with your mode (Ram / Watch only while flying): re-checked at the sky redraw rate (5 Hz)
      this.skyActs.refresh(rebuild);
      return;
    }
    if (!rebuild) return;
    this.skyActs.clear();
    const b = this.skyBody;
    b.append(el('div', 'nm-pick', 'Tap a glowing turret 🚀 on the map to fire from it'));
    const c = el('button', 'btn btn-ghost', 'Cancel');
    c.type = 'button';
    c.addEventListener('click', (ev) => {
      ev.stopPropagation();
      this.click();
      this.renderer.shootMode = false;
      this.skyMode = 'actions';
      this.fillSky(true);
    });
    b.append(c);
  }

  /**
   * 🎯 Shoot (the 'sky.shoot' map action, map open): frame the plane and every air-defence turret, then a tap on a
   * glowing turret puts you in its control room aiming at that plane.
   */
  startShootPick(planeId: number): string {
    const M = this.ctx.missiles;
    const p = M?.sky.find((q) => q.id === planeId && !q.hit);
    if (!M || !p) return 'error: that plane is gone';
    if (!this.isOpen) return 'error: the map is closed';
    const sites = M.sites;
    if (!sites.length) return 'error: no air-defence turret';
    if (this.renderer.skySelected !== planeId) {
      this.select(null);
      this.selectSky(planeId);
    }
    this.skyMode = 'pick';
    this.renderer.shootMode = true;
    // show the plane and every turret at once
    let minX = p.ax;
    let maxX = p.ax;
    let minZ = p.az;
    let maxZ = p.az;
    for (const s of sites) {
      minX = Math.min(minX, s.ax);
      maxX = Math.max(maxX, s.ax);
      minZ = Math.min(minZ, s.az);
      maxZ = Math.max(maxZ, s.az);
    }
    const R = this.renderer;
    const ppm = Math.min((R.W * 0.8) / Math.max(200, maxX - minX), (R.H * 0.62) / Math.max(200, maxZ - minZ));
    this.flyTo((minX + maxX) / 2, (minZ + maxZ) / 2 + (maxZ - minZ) * 0.12, ppm);
    this.fillSky(true);
    this.markDirty();
    return `🎯 tap a glowing turret to shoot the ${p.name} from it`;
  }

  /** A card button / F / pad RB: run a registered map action on a copy of the card's target. */
  private runAct(d: MapActionDef, t: MapTarget): void {
    this.click();
    try {
      this.ctx.events.emit('vibrate', { pattern: [10] });
    } catch {
      /* no haptics */
    }
    runMapAction(d, { ...t }, this.ctx);
  }

  /** F / pad RB: the focused action of the card on screen (the sky plane card first). */
  private runFocusedAct(): boolean {
    if (this.renderer.skySelected !== null) return this.skyMode === 'actions' && this.skyActs.runFocused();
    return !!this.renderer.selected && this.acts.runFocused();
  }

  /** Pad D-pad ↑/↓: move the focus along the card's actions. */
  private stepAct(d: number): void {
    if (this.renderer.skySelected !== null) {
      if (this.skyMode === 'actions') this.skyActs.step(d);
    } else if (this.renderer.selected) this.acts.step(d);
  }

  /** Show RB (pad) or F (keyboard) on the focused action. */
  private setPadHint(on: boolean): void {
    if (!this.built || this.acts.padHint === on) return;
    this.acts.padHint = on;
    this.skyActs.padHint = on;
    if (this.renderer.selected) this.acts.refresh();
    if (this.renderer.skySelected !== null && this.skyMode === 'actions') this.skyActs.refresh();
  }

  private select(p: NavPoi | null): void {
    const prev = this.renderer.selected;
    this.renderer.selected = p;
    this.root.classList.toggle('has-sel', !!p);
    if (p && this.renderer.skySelected !== null) this.selectSky(null); // one card at a time
    if (p !== prev) this.acts.reset(); // a new target: focus on its primary action again
    if (p && p !== prev) this.setAlt(this.defaultAltIndex(p), false);
    if (p) this.fillCard(p, true);
    this.markDirty();
  }

  /** The chip nearest the place's own arrival height (biomes 400 m → 500 m, POIs → ground). */
  private defaultAltIndex(p: NavPoi): number {
    const want = this.nav.defaultAgl(p);
    const alts = CONFIG.nav.teleportAlts;
    let best = 0;
    for (let i = 1; i < alts.length; i++) if (Math.abs(alts[i] - want) < Math.abs(alts[best] - want)) best = i;
    return best;
  }

  private setAlt(i: number, sound = true): void {
    const n = CONFIG.nav.teleportAlts.length;
    if (!n) return;
    this.alt = ((i % n) + n) % n;
    this.altBtns.forEach((b, k) => b.classList.toggle('on', k === this.alt));
    if (sound) this.markDirty();
    if (this.renderer?.selected) this.fillCard(this.renderer.selected);
  }

  /** Is the arrival a "fly in" (your car / truck / ship can't hover: it becomes a jet)? */
  private flyInLabel(agl: number): boolean {
    if (agl < 0.5) return false;
    return this.ctx.game.mode === 'car';
  }

  private fillCard(p: NavPoi, forceActs = false): void {
    const units = this.ctx.settings.values.units;
    const f = this.nav.focusAbs();
    if (this.cardIc.textContent !== p.icon) this.cardIc.textContent = p.icon;
    const ringCol = p.ring !== undefined && (p.cat === 'biome' || p.source === 'pin') ? RING_COLORS[Math.max(0, Math.min(4, p.ring))] : '';
    this.cardIc.style.boxShadow = ringCol ? `inset 0 0 0 3px ${ringCol}, var(--shadow-sm)` : '';
    if (this.cardName.textContent !== p.name) this.cardName.textContent = p.name;
    this.card.classList.remove('locked');
    const d = Math.hypot(p.ax - f.x, p.az - f.z);
    const dist = `${formatDistance(d, units)}${d > 30 ? ` ${compassOf(p.ax - f.x, p.az - f.z)}` : ''}`;
    const metaSig = `${dist}|${p.discovered}|${p.ring ?? ''}|${p.source}`;
    if (this.cardMeta.dataset.sig !== metaSig) {
      this.cardMeta.dataset.sig = metaSig;
      this.cardMeta.textContent = '';
      this.cardMeta.append(el('span', 'chip', `${dist} away`));
      if (p.ring !== undefined && (p.cat === 'biome' || p.source === 'pin')) {
        const rc = el('span', 'chip nm-ring', `ring ${p.ring} · ${RING_WORDS[Math.max(0, Math.min(4, p.ring))]}`);
        rc.style.background = ringCol;
        if (p.ring >= 3) rc.style.color = '#fff';
        this.cardMeta.append(rc);
      } else if (p.source !== 'place' && p.source !== 'pin' && p.discovered) this.cardMeta.append(el('span', 'chip ok', '✓ Been there'));
    }
    const isDest = this.nav.destination?.id === p.id;
    const agl = CONFIG.nav.teleportAlts[this.alt] ?? 0;
    const fly = this.flyInLabel(agl);
    const why = isDest ? 'Route active — follow the glowing chevrons' : p.blurb ? p.blurb : fly ? 'Your car can’t hover: you fly in by jet' : 'Jump straight there, or follow directions';
    if (this.cardWhy.textContent !== why) this.cardWhy.textContent = why;
    this.tpBtn.disabled = !this.nav.canTeleport(p).ok;
    const tl = this.tpBtn.querySelector('.nm-lbl');
    const tlabel = fly ? '✈ Fly in' : agl > 0.5 ? `Teleport ${altLabel(agl)}` : 'Teleport';
    if (tl && tl.textContent !== tlabel) tl.textContent = tlabel;
    const dl = this.dirBtn.querySelector('.nm-lbl');
    const label = isDest ? 'Stop route' : 'Directions';
    if (dl && dl.textContent !== label) dl.textContent = label;
    // Teleport is always the primary action (nothing is gated)
    this.dirBtn.classList.toggle('btn-primary', false);
    this.dirBtn.classList.toggle('btn-mint', !isDest);
    this.dirBtn.classList.toggle('btn-ghost', isDest);
    // U02 slice B: the registered actions for this place / the pin (Take off here, Meteor here…), ≤ 4 Hz while panning
    const t = this.acts.target;
    t.kind = p.source === 'pin' ? 'ground' : 'place';
    t.id = p.id;
    t.ax = p.ax;
    t.az = p.az;
    t.name = p.name;
    t.agl = agl;
    t.cat = p.cat;
    t.ref = p;
    const now = performance.now();
    if (forceActs || now - this.actsT > 250) {
      this.actsT = now;
      this.acts.refresh(forceActs);
    }
  }

  private onDirections(): void {
    const p = this.renderer.selected;
    if (!p) return;
    try {
      this.ctx.audio?.ui?.('confirm');
    } catch {
      /* ignore */
    }
    if (this.nav.destination?.id === p.id) {
      this.nav.setDestination(null);
      this.markDirty();
      return;
    }
    this.nav.directionsFromMap(p.id);
  }

  /** Enter / gamepad A: teleport when allowed, else directions. */
  private primaryAction(): void {
    const p = this.renderer.selected;
    if (!p) return;
    if (this.nav.canTeleport(p).ok) this.onTeleport();
    else this.onDirections();
  }

  /** Teleport to the selected entry at the chosen arrival height (any mode; nothing gated). */
  private onTeleport(): void {
    const p = this.renderer.selected;
    if (!p) return;
    if (!this.nav.canTeleport(p).ok) return;
    try {
      this.ctx.audio?.ui?.('confirm');
    } catch {
      /* ignore */
    }
    const r = this.nav.teleport(p.id, CONFIG.nav.teleportAlts[this.alt] ?? 0);
    if (r.startsWith('error')) this.ctx.events.emit('toast', { text: r.slice(6).trim(), ms: 2000 });
  }

  // ─────────────────────────────── U02 · pins + view API (commands) ───────────────────────────────
  /** Drop the pin at an ABSOLUTE point and open its card (biome, ring, distance; Teleport / Directions). */
  dropPin(ax: number, az: number): NavPoi {
    const p = this.nav.setPin(ax, az);
    this.selectSky(null);
    this.select(p);
    try {
      this.ctx.events.emit('vibrate', { pattern: [12] });
      this.ctx.audio?.ui?.('click');
    } catch {
      /* audio not ready */
    }
    return p;
  }

  /** Select a map entry by id (card + fly to it). */
  selectEntry(id: string): NavPoi | null {
    const p = this.nav.entry(id);
    if (!p) return null;
    this.select(p);
    this.flyTo(p.ax, p.az, this.placePpm(p));
    return p;
  }

  /** Centre the view on an ABSOLUTE point (optionally at a zoom, px per metre). */
  setView(cx: number, cz: number, ppm?: number, animate = true): void {
    const v = this.renderer.view;
    const z = Math.min(CONFIG.nav.mapMaxPpm, Math.max(CONFIG.nav.mapMinPpm, ppm ?? v.ppm));
    if (animate && this.isOpen) this.flyTo(cx, cz, z);
    else {
      this.anim = null;
      v.cx = cx;
      v.cz = cz;
      v.ppm = z;
      this.savedPpm = z;
    }
    this.markDirty();
  }

  /** The current view (ABSOLUTE centre, px per metre) + tile level + the card on screen and its action buttons. */
  viewState(): { cx: number; cz: number; ppm: number; level: number; selected: string | null; sky: number | null; actions: string[]; tiles: number } {
    const v = this.built ? this.renderer.view : { cx: 0, cz: 0, ppm: this.savedPpm };
    const sky = this.built ? this.renderer.skySelected : null;
    const actions = !this.built ? [] : sky !== null ? (this.skyMode === 'actions' ? this.skyActs.ids() : ['(pick a turret)']) : this.renderer.selected ? this.acts.ids() : [];
    return { cx: Math.round(v.cx), cz: Math.round(v.cz), ppm: +v.ppm.toFixed(4), level: mapLevel(v.ppm), selected: this.built ? this.renderer.selected?.id ?? null : null, sky, actions, tiles: this.tiles?.size ?? 0 };
  }

  /** Select a sky plane by id (its card + its actions), flying the view to it. False when it is gone. */
  selectSkyPlane(id: number): boolean {
    const p = this.ctx.missiles?.sky.find((q) => q.id === id && !q.hit);
    if (!p || !this.built) return false;
    this.select(null);
    this.selectSky(id);
    this.flyTo(p.ax, p.az, Math.max(this.renderer.view.ppm, 0.02));
    return true;
  }

  // ─────────────────────────────── view helpers ───────────────────────────────
  private flyTo(cx: number, cz: number, ppm = this.renderer.view.ppm): void {
    this.anim = { cx, cz, ppm: Math.min(CONFIG.nav.mapMaxPpm, Math.max(CONFIG.nav.mapMinPpm, ppm)), t: 0 };
    this.vel.x = this.vel.y = 0;
  }

  private frame(xs: number[], zs: number[], animate: boolean): void {
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    const minZ = Math.min(...zs);
    const maxZ = Math.max(...zs);
    const r = this.root.getBoundingClientRect();
    const w = Math.max(200, r.width - (this.listOpen ? 340 : 140));
    const h = Math.max(150, r.height - 190);
    const ppm = Math.min(this.renderer.view.ppm, w / Math.max(50, maxX - minX), h / Math.max(50, maxZ - minZ));
    const cx = (minX + maxX) / 2;
    const cz = (minZ + maxZ) / 2;
    if (animate) this.flyTo(cx, cz, ppm);
    else {
      const v = this.renderer.view;
      v.cx = cx;
      v.cz = cz;
      v.ppm = Math.min(CONFIG.nav.mapMaxPpm, Math.max(CONFIG.nav.mapMinPpm, ppm));
    }
  }

  /** Zoom out until every ring border (700 km) fits the shorter side: the whole weird world at a glance. */
  showWorld(animate = true): void {
    const R = this.renderer;
    // T3 hook (IN rings ×10): span and centre follow CONFIG.terrain.rings (was a fixed 170 km around (0, −4 km))
    const r3 = CONFIG.terrain.rings.radii[3];
    const fit = (Math.min(R.W > 1 ? R.W : window.innerWidth, R.H > 1 ? R.H : window.innerHeight) * 0.92) / (r3 * 2.43);
    if (animate) this.flyTo(0, -r3 * 0.057, fit);
    else this.setView(0, -r3 * 0.057, fit, false);
  }

  /** 🎲 a random biome (the weird ones more often), dropped in 500 m above it. */
  private surprise(): void {
    const r = this.nav.surprise();
    if (r.startsWith('error')) this.ctx.events.emit('toast', { text: r.slice(6).trim(), ms: 2000 });
    else this.ctx.events.emit('toast', { text: `🎲 ${r.split(' (')[0].replace('teleporting to ', '')}`, ms: 2400 });
  }

  private recenter(): void {
    const f = this.nav.focusAbs();
    this.flyTo(f.x, f.z, Math.max(this.renderer.view.ppm, 0.25));
  }

  private zoomBy(f: number): void {
    const v = this.renderer.view;
    const a = this.anim;
    this.flyTo(a ? a.cx : v.cx, a ? a.cz : v.cz, (a ? a.ppm : v.ppm) * f);
  }

  /** Zoom by factor f keeping the world point under screen (x, y) fixed. */
  private zoomAt(f: number, x: number, y: number): void {
    const R = this.renderer;
    const v = R.view;
    const ax = R.wx(x);
    const az = R.wz(y);
    v.ppm = Math.min(CONFIG.nav.mapMaxPpm, Math.max(CONFIG.nav.mapMinPpm, v.ppm * f));
    v.cx = ax - (x - R.W / 2) / v.ppm;
    v.cz = az - (y - R.H / 2) / v.ppm;
    this.dirty = true;
  }

  // ─────────────────────────────── pointer ───────────────────────────────
  private bindPointer(): void {
    const cv = this.canvas;
    const local = (e: PointerEvent | WheelEvent) => {
      const r = cv.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };
    cv.addEventListener('pointerdown', (e) => {
      const p = local(e);
      if (e.button === 2) {
        // right-click: drop a pin here (U02 ground card: biome, ring, Teleport at any height, Directions)
        e.preventDefault();
        this.dropPin(this.renderer.wx(p.x), this.renderer.wz(p.y));
        return;
      }
      this.pointers.set(e.pointerId, { x: p.x, y: p.y, sx: p.x, sy: p.y, t: performance.now() });
      // long-press (one finger held still; the mouse has right-click): drop a pin
      clearTimeout(this.pressTimer);
      this.pressFired = false;
      if (this.pointers.size === 1 && e.pointerType !== 'mouse') {
        this.pressId = e.pointerId;
        this.pressTimer = window.setTimeout(() => {
          const ptr = this.pointers.get(this.pressId);
          if (!ptr || this.pointers.size !== 1 || Math.hypot(ptr.x - ptr.sx, ptr.y - ptr.sy) > 8) return;
          this.pressFired = true;
          this.vel.x = this.vel.y = 0;
          this.dropPin(this.renderer.wx(ptr.x), this.renderer.wz(ptr.y));
        }, CONFIG.nav.pinLongPressMs);
      } else clearTimeout(this.pressTimer);
      try {
        cv.setPointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
      this.anim = null;
      this.vel.x = this.vel.y = 0;
      cv.classList.add('dragging');
      if (this.pointers.size === 2) this.startPinch();
      e.preventDefault();
    });
    cv.addEventListener('pointermove', (e) => {
      const ptr = this.pointers.get(e.pointerId);
      if (!ptr) return;
      const p = local(e);
      const dx = p.x - ptr.x;
      const dy = p.y - ptr.y;
      ptr.x = p.x;
      ptr.y = p.y;
      if (this.pressTimer && Math.hypot(ptr.x - ptr.sx, ptr.y - ptr.sy) > 8) {
        clearTimeout(this.pressTimer);
        this.pressTimer = 0;
      }
      const v = this.renderer.view;
      if (this.pointers.size >= 2 && this.pinch) {
        const [a, b] = Array.from(this.pointers.values());
        const d = Math.max(10, Math.hypot(a.x - b.x, a.y - b.y));
        const mx = (a.x + b.x) / 2;
        const my = (a.y + b.y) / 2;
        v.ppm = Math.min(CONFIG.nav.mapMaxPpm, Math.max(CONFIG.nav.mapMinPpm, (this.pinch.ppm * d) / this.pinch.d));
        // keep the world point that was under the pinch midpoint under the current midpoint
        v.cx = this.pinch.ax - (mx - this.renderer.W / 2) / v.ppm;
        v.cz = this.pinch.az - (my - this.renderer.H / 2) / v.ppm;
        this.dirty = true;
      } else if (this.pointers.size === 1) {
        v.cx -= dx / v.ppm;
        v.cz -= dy / v.ppm;
        const now = performance.now();
        const dtm = Math.max(1, now - this.lastMove) / 1000;
        this.lastMove = now;
        // smoothed release velocity (px/s)
        this.vel.x = this.vel.x * 0.6 + (dx / dtm) * 0.4;
        this.vel.y = this.vel.y * 0.6 + (dy / dtm) * 0.4;
        this.dirty = true;
      }
    });
    const end = (e: PointerEvent) => {
      const ptr = this.pointers.get(e.pointerId);
      if (!ptr) return;
      this.pointers.delete(e.pointerId);
      clearTimeout(this.pressTimer);
      this.pressTimer = 0;
      if (this.pressFired && e.pointerId === this.pressId) {
        // the long-press dropped a pin: not a tap
        this.pressFired = false;
        if (!this.pointers.size) cv.classList.remove('dragging');
        return;
      }
      const now = performance.now();
      const moved = Math.hypot(ptr.x - ptr.sx, ptr.y - ptr.sy);
      if (this.pointers.size < 2) this.pinch = null;
      if (this.pointers.size === 1) {
        // continue panning with the remaining finger without a jump
        this.vel.x = this.vel.y = 0;
      }
      if (!this.pointers.size) cv.classList.remove('dragging');
      if (now - this.lastMove > 90) this.vel.x = this.vel.y = 0; // finger rested before release: no fling
      if (e.type === 'pointerup' && moved < 8 && now - ptr.t < 450 && !this.pointers.size) {
        this.vel.x = this.vel.y = 0;
        const dbl = now - this.lastTap.t < 320 && Math.hypot(ptr.x - this.lastTap.x, ptr.y - this.lastTap.y) < 30;
        this.lastTap = { t: now, x: ptr.x, y: ptr.y };
        const M = this.ctx.missiles;
        const picking = this.skyMode === 'pick' && this.renderer.skySelected !== null && M;
        const tHit = picking ? this.pickTurret(ptr.x, ptr.y) : null;
        if (picking && tHit) {
          this.click();
          const plane = this.renderer.skySelected!;
          this.selectSky(null);
          this.nav.dismissMap(); // the map paused the game: back to playing first
          const err = M.enterControl(tHit, plane);
          if (err) this.ctx.events.emit('toast', { text: err, ms: 2200 });
          return;
        }
        const skyHit = this.renderer.hitSky(ptr.x, ptr.y);
        const hit = skyHit === null ? this.renderer.hitPoi(ptr.x, ptr.y) : null;
        if (picking && !tHit && skyHit === null) {
          this.ctx.events.emit('toast', { text: 'Tap one of the glowing turrets 🚀', ms: 1400 });
          return;
        }
        if (skyHit !== null) {
          this.click();
          this.select(null);
          this.selectSky(skyHit);
        } else if (hit) {
          this.selectSky(null);
          this.click();
          this.select(hit);
        } else if (dbl) {
          const R = this.renderer;
          this.flyTo(R.wx(ptr.x), R.wz(ptr.y), R.view.ppm * 2);
        } else {
          this.select(null);
          this.selectSky(null);
        }
      }
    };
    cv.addEventListener('pointerup', end);
    cv.addEventListener('pointercancel', end);
    cv.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const p = local(e);
        const delta = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
        this.anim = null;
        this.zoomAt(Math.pow(1.0018, -delta), p.x, p.y);
      },
      { passive: false },
    );
    cv.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  private startPinch(): void {
    const [a, b] = Array.from(this.pointers.values());
    const mx = (a.x + b.x) / 2;
    const my = (a.y + b.y) / 2;
    this.pinch = { d: Math.max(10, Math.hypot(a.x - b.x, a.y - b.y)), ppm: this.renderer.view.ppm, mx, my, ax: this.renderer.wx(mx), az: this.renderer.wz(my) };
    this.vel.x = this.vel.y = 0;
  }

  // ─────────────────────────────── keyboard / gamepad ───────────────────────────────
  /** Window capture-phase keydown (registered before the UI menu navigator). */
  onKey(e: KeyboardEvent): void {
    if (!this.isOpen) return;
    const t = e.target as HTMLElement | null;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA')) return;
    this.setPadHint(false);
    const stop = () => {
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    const code = e.code;
    switch (code) {
      case 'Escape':
      case 'Backspace':
      case 'KeyN':
      case 'KeyM':
      case 'Tab':
        stop();
        if (!e.repeat) this.nav.dismissMap();
        return;
      case 'Enter':
      case 'NumpadEnter':
      case 'Space':
        stop();
        if (!e.repeat && this.renderer.selected) this.primaryAction();
        return;
      case 'KeyG':
        stop();
        if (!e.repeat && this.renderer.selected) this.onDirections();
        return;
      case 'KeyT':
        stop();
        if (!e.repeat) this.onTeleport();
        return;
      case 'KeyV':
        stop();
        if (!e.repeat && this.renderer.selected) this.setAlt(this.alt + (e.shiftKey ? -1 : 1));
        return;
      case 'KeyP':
        // drop a pin at the centre of the view
        stop();
        if (!e.repeat) this.dropPin(this.renderer.view.cx, this.renderer.view.cz);
        return;
      case 'KeyF': // U02 slice B: the card's focused map action (Take off here on airports, Shoot down on planes…)
        stop();
        if (!e.repeat) this.runFocusedAct();
        return;
      case 'KeyC':
        stop();
        this.recenter();
        return;
      case 'Home':
        stop();
        if (!e.repeat) this.showWorld();
        return;
      case 'KeyL':
        stop();
        if (!e.repeat) this.toggleList();
        return;
      case 'ArrowLeft':
      case 'ArrowRight':
      case 'ArrowUp':
      case 'ArrowDown':
      case 'KeyW':
      case 'KeyA':
      case 'KeyS':
      case 'KeyD':
      case 'KeyQ':
      case 'KeyE':
      case 'Equal':
      case 'Minus':
      case 'NumpadAdd':
      case 'NumpadSubtract':
      case 'PageUp':
      case 'PageDown':
        stop();
        this.keysHeld.add(code);
        if (!this.keyUpBound) {
          this.keyUpBound = true;
          window.addEventListener('keyup', (ev) => this.keysHeld.delete(ev.code));
          window.addEventListener('blur', () => this.keysHeld.clear());
        }
        return;
      default:
        // swallow other keys so they don't reach the paused game / menus (except browser keys)
        if (!code.startsWith('F') || code === 'KeyF') stop();
    }
  }
  private keyUpBound = false;

  private pollPad(): { x: number; y: number; zoom: number } {
    const res = { x: 0, y: 0, zoom: 0 };
    const pads = navigator.getGamepads?.() ?? [];
    let gp: Gamepad | null = null;
    for (const g of pads) if (g && g.connected) {
      gp = g;
      break;
    }
    if (!gp) return res;
    const dz = (v: number) => (Math.abs(v) < 0.18 ? 0 : (v - Math.sign(v) * 0.18) / 0.82);
    res.x = dz(gp.axes[0] ?? 0);
    res.y = dz(gp.axes[1] ?? 0);
    const rt = gp.buttons[7]?.value ?? 0;
    const lt = gp.buttons[6]?.value ?? 0;
    res.zoom = rt - lt + -dz(gp.axes[3] ?? 0);
    const edge = (i: number) => {
      const now = gp!.buttons[i]?.pressed ?? false;
      const was = this.padPrev[i] ?? true;
      this.padPrev[i] = now;
      return now && !was;
    };
    if (edge(0)) {
      // A: select the plane / place nearest the centre, else teleport to the selected place, else drop a pin there
      const R = this.renderer;
      const sky = R.hitSky(R.W / 2, R.H / 2);
      const hit = sky === null ? R.hitPoi(R.W / 2, R.H / 2) : null;
      if (sky !== null && sky !== R.skySelected) {
        this.select(null);
        this.selectSky(sky);
      } else if (sky !== null) this.runFocusedAct(); // A again on the selected plane = its highlighted action
      else if (hit && hit !== R.selected) this.select(hit);
      else if (R.selected) this.primaryAction();
      else this.dropPin(R.view.cx, R.view.cz);
    }
    if (edge(3)) this.onDirections();
    if (edge(2)) this.recenter();
    // d-pad ←/→: arrival height (Ground · 500 m · 3 km · 10 km) of the selected place
    if (edge(14) && this.renderer.selected) this.setAlt(this.alt - 1);
    if (edge(15) && this.renderer.selected) this.setAlt(this.alt + 1);
    // U02 slice B: d-pad ↑/↓ move along the card's actions, RB runs the focused one (View held = a chord, not ours)
    const chord = gp.buttons[8]?.pressed ?? false;
    if (edge(12) && !chord) this.stepAct(-1);
    if (edge(13) && !chord) this.stepAct(1);
    if (edge(5)) this.runFocusedAct();
    for (let i = 0; i < gp.buttons.length; i++)
      if (gp.buttons[i]?.pressed) {
        this.setPadHint(true);
        break;
      }
    return res;
  }

  dispose(): void {
    this.close();
    this.tiles?.dispose();
    this.root?.remove();
  }
}
