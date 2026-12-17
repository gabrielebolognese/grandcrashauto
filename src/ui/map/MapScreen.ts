import './map.css';
import * as THREE from 'three';
import type { RenderView } from '../../core/Engine';
import type { FeatureSave } from '../../core/Save';
import { reportError } from '../../core/debugOverlay';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import { compassOf, formatDistance, niceScale } from '../../nav/format';
import { navIcon, type NavIconName } from '../../nav/icons';
import type { Nav } from '../../nav/Nav';
import type { NavPoi } from '../../nav/pois';
import { RING_COLORS, RING_WORDS } from '../../terrain/biomes/types';
import { ActionRow } from './ActionRow';
import { runMapAction, type MapActionDef, type MapTarget, type MapTargetKind } from './actions';
import { mapOverlays } from './overlays';
import { hasLinkProviders, mapEvents, mapHooks, mapMarkers, type MapMarker, type MapMarkerKind } from './live';
import { LAYER_IDS, MAP_MAX_LEVEL, MapRenderer, mapLevel, type MapLayers } from './MapRenderer';
import { lineLength, simplifyLine, type MapPickKind, type MapPickOptions, type MapPoint, type PickState } from './pick';
import { searchMap, type SearchHit } from './search';
import { islandPoiById } from './islands';
import { TileCache } from './TileCache';
import { len2 } from '../../core/math';

/** "Ground", "500 m", "3 km", "10 km". */
const altLabel = (m: number): string => (m < 0.5 ? 'Ground' : m < 1000 ? `${Math.round(m)} m` : `${+(m / 1000).toFixed(1)} km`);

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

/** Same breakpoint as map.css's phone layout. */
const PHONE = typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia('(max-height: 500px), (max-width: 760px)') : null;

const LAYER_UI: Record<keyof MapLayers, { icon: string; label: string; title: string }> = {
  places: { icon: '📍', label: 'Places', title: 'Places: cities, airports, sites (1)' },
  wonders: { icon: '🏛️', label: 'Wonders', title: 'Wonders, seas & megastructures (2)' },
  roads: { icon: '🛣️', label: 'Roads', title: 'Roads: streets and highways (3)' },
  air: { icon: '✈️', label: 'Air', title: 'Air: every plane in the sky, live (4)' },
  sea: { icon: '🚢', label: 'Sea', title: 'Sea: ships, live (5)' },
  chaos: { icon: '💥', label: 'Chaos', title: 'Chaos: every explosion as a ring, tap one = director cut (6)' },
};

interface MapSave {
  layers: Partial<MapLayers>;
  freeze: boolean;
}

/** The live card's subject: a sky plane, a ship / vehicle marker or a drawn line. */
type LiveKind = 'plane' | 'marker' | 'line';

/** P04 flight phases on the sky card (cruise shows nothing). */
const PHASE_WORD: Record<string, string> = { takeoff: '🛫 taking off · ', approach: '🛬 on final · ', landing: '🛬 landing · ', parked: '🅿️ parked · ' };

/**
 * The Map screen (SPEC-PART2 §3, SPEC-PART3 §2, SPEC-PART4 U02): full-screen, zoomable/pannable top-down map
 * generated from the seed, with places, the player, the active route, Directions and Teleport.
 * U02 slice C: the world keeps running at 10 % while it is open (`holdTimeScale('map')`, ⏸ chip / K freezes), live
 * layers (every plane clustered, ships, explosion rings) redraw at 10 Hz, layer chips 1–6, search (/ · 🔍), a line
 * gesture (right-drag / long-press + drag → line actions) and pick modes for other features (banner + reticle).
 * Input: drag / pinch / wheel / double-tap, keyboard (arrows/WASD pan, +/- zoom, Enter directions, T teleport,
 * C recentre, L places, Esc/N close) and gamepad (left stick pan, triggers zoom, A select/directions, Y teleport, B back).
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
  // the live card (sky plane / ship / drawn line): its buttons are registered map actions of that target kind
  private sky!: HTMLDivElement;
  private skyIc!: HTMLDivElement;
  private skyName!: HTMLDivElement;
  private skyMeta!: HTMLDivElement;
  private skyBody!: HTMLDivElement;
  private skyActs!: ActionRow;
  private skyMode: 'actions' | 'pick' = 'actions';
  private liveKind: LiveKind | null = null;
  private listOpen = false;
  private dirty = true;
  private overlayStamp = -1;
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
  /** G02 / Z09: a place card shown for 300 ms warms its destination up (ctx.streaming prefetch). */
  private prefetchTimer = 0;
  // ── U02 slice C ──
  private saved: FeatureSave<MapSave>;
  /** `map time X` (session): the world speed while open, null = CONFIG.nav.mapTimeScale. */
  private timeOverride: number | null = null;
  private timeChip!: HTMLButtonElement;
  private layerBtns = new Map<keyof MapLayers, HTMLButtonElement>();
  private liveT = 0;
  private ringT = 0;
  private ringsYoung = false;
  private eventsVer = -1;
  // search
  private searchBox!: HTMLDivElement;
  private searchInput!: HTMLInputElement;
  private searchList!: HTMLDivElement;
  private searchOpen = false;
  private hits: SearchHit[] = [];
  private hitFocus = 0;
  // pick modes + line gesture
  private pick: PickState | null = null;
  private banner!: HTMLDivElement;
  private bannerIc!: HTMLSpanElement;
  private bannerTitle!: HTMLSpanElement;
  private bannerHint!: HTMLSpanElement;
  private bannerOk!: HTMLButtonElement;
  /** A stroke being drawn: pointer id + screen points (flat x, y). */
  private stroke: { id: number; xy: number[]; mouse: boolean } | null = null;
  /** Right button held: a click drops a pin, a drag draws a line. */
  private rdrag: { id: number; x0: number; y0: number } | null = null;
  /** Touch long-press fired: moving on draws a line from the press point. */
  private drawArm: { id: number; x: number; y: number } | null = null;

  constructor(
    private nav: Nav,
    private ctx: GameContext,
  ) {
    this.saved = ctx.save.feature<MapSave>('map', { layers: {}, freeze: false });
  }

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
    const back = this.roundBtn('back', 'Close map (Esc)', () => this.back(true));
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

    // right: search / zoom / locate / places
    const ctrls = el('div', 'nm-ctrls');
    const zin = this.roundBtn('plus', 'Zoom in (+)', () => this.zoomBy(1.6));
    const zout = this.roundBtn('minus', 'Zoom out (−)', () => this.zoomBy(1 / 1.6));
    zin.classList.add('nm-zoomb');
    zout.classList.add('nm-zoomb');
    ctrls.append(
      this.roundBtn('search', 'Search places, biomes, flights, ships (/)', () => this.toggleSearch()),
      zin,
      zout,
      this.roundBtn('world', 'The whole world: every ring and biome (Home)', () => this.showWorld()),
      this.roundBtn('dice', 'Surprise me: a random biome, 500 m up', () => this.surprise()),
      this.roundBtn('locate', 'Centre on you (C)', () => this.recenter()),
      (this.listBtn = this.roundBtn('list', 'Places (L)', () => this.toggleList())),
    );
    const compass = el('div', 'nm-compass', 'N');

    // left strip: world speed chip + layer chips (1–6)
    const strip = el('div', 'nm-layers');
    this.timeChip = el('button', 'nm-chip nm-time');
    this.timeChip.type = 'button';
    this.timeChip.addEventListener('click', (e) => {
      e.stopPropagation();
      this.click();
      this.setFreeze(!this.saved.data.freeze);
    });
    strip.append(this.timeChip);
    LAYER_IDS.forEach((id, i) => {
      const u = LAYER_UI[id];
      const b = el('button', 'nm-chip nm-layer');
      b.type = 'button';
      b.title = u.title;
      b.setAttribute('aria-label', u.title);
      b.append(el('span', 'nm-chip-ic', u.icon), el('span', 'nm-chip-l', u.label), el('kbd', 'nm-chip-k', String(i + 1)));
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        this.click();
        this.setLayer(id, !this.renderer.layers[id]);
      });
      this.layerBtns.set(id, b);
      strip.append(b);
    });

    // search (top centre)
    this.searchBox = el('div', 'nm-search panel');
    this.searchInput = el('input', 'nm-search-in');
    this.searchInput.type = 'search';
    this.searchInput.placeholder = 'Search places, biomes, flights, ships…';
    this.searchInput.setAttribute('aria-label', 'Search the map');
    this.searchInput.autocomplete = 'off';
    this.searchInput.spellcheck = false;
    this.searchList = el('div', 'nm-sres');
    this.searchBox.append(this.searchInput, this.searchList);
    this.searchInput.addEventListener('input', () => this.runSearch());
    this.searchInput.addEventListener('keydown', (e) => this.onSearchKey(e));
    this.searchBox.addEventListener('pointerdown', (e) => e.stopPropagation());

    // pick banner (top centre)
    this.banner = el('div', 'nm-banner');
    this.bannerIc = el('span', 'nm-banner-ic', '📍');
    const bt = el('div', 'nm-banner-t');
    this.bannerTitle = el('span', 'nm-banner-n', '');
    this.bannerHint = el('span', 'nm-banner-h', '');
    bt.append(this.bannerTitle, this.bannerHint);
    this.bannerOk = el('button', 'btn btn-primary nm-banner-ok', 'Confirm');
    this.bannerOk.type = 'button';
    this.bannerOk.addEventListener('click', (e) => {
      e.stopPropagation();
      this.confirmLine();
    });
    const bc = el('button', 'btn btn-ghost nm-banner-x', 'Cancel');
    bc.type = 'button';
    bc.addEventListener('click', (e) => {
      e.stopPropagation();
      this.click();
      this.cancelPick();
    });
    this.banner.append(this.bannerIc, bt, this.bannerOk, bc);
    this.banner.addEventListener('pointerdown', (e) => e.stopPropagation());

    // scale bar + hint + loading
    this.scaleBar = el('i');
    this.scaleLabel = el('span', '', '');
    const scale = el('div', 'nm-scale');
    scale.append(this.scaleLabel, this.scaleBar);
    const hint = el('div', 'nm-hint', 'Drag to pan · scroll out to the whole world · tap a place, a plane, a ship or a blast ring · right-click a spot: its actions · right-drag: a line (meteor rain, strafe run) · / search · 1–6 layers · K freeze');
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

    // the live card: a sky plane, a ship, a drawn line
    this.sky = el('div', 'nm-card nm-sky panel');
    this.skyIc = el('div', 'nm-card-ic', '✈️');
    const st = el('div', 'nm-card-t');
    this.skyName = el('div', 'nm-card-n');
    this.skyMeta = el('div', 'nm-card-m');
    st.append(this.skyName, this.skyMeta);
    const sx = this.roundBtn('close', 'Close the card (B)', () => this.clearLive());
    sx.classList.add('nm-card-x');
    this.skyBody = el('div', 'nm-sky-b');
    this.skyActs = new ActionRow(this.skyBody, 'plane', this.ctx, 6, (d) => this.runAct(d, this.skyActs.target));
    this.sky.append(this.skyIc, st, sx, this.skyBody);
    this.sky.addEventListener('pointerdown', (e) => e.stopPropagation());
    root.append(top, this.routeChip, ctrls, compass, strip, this.searchBox, this.banner, scale, hint, this.loading, places, this.card, this.sky);
    (document.getElementById('ui-root') ?? document.body).append(root);

    this.tiles = new TileCache();
    this.tiles.onTile = () => this.markDirty();
    this.renderer = new MapRenderer(this.canvas, this.nav, this.ctx, this.tiles);
    const L = this.saved.data.layers ?? {};
    for (const id of LAYER_IDS) this.renderer.layers[id] = L[id] !== false;
    this.refreshChips();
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
    this.toggleList(wide && !this.pick);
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
    this.renderer.phone = !!PHONE?.matches || this.ctx.quality?.level === 'low';
    this.markDirty();
    this.lastT = performance.now();
    cancelAnimationFrame(this.raf);
    this.raf = requestAnimationFrame(this.loop);
    clearTimeout(this.blankTimer);
    this.blankTimer = window.setTimeout(() => this.blank3D(true), 320); // after the fade-in
    // U02 slice C: the world runs at 10 % (live layers move), input to the game is blocked while the map has it
    this.applyTime();
    this.ctx.input.clearActions();
    try {
      this.ctx.audio?.ui?.('confirm');
    } catch {
      /* audio not ready */
    }
  }

  close(): void {
    if (!this.built) return;
    const wasOpen = this.isOpen;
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
    clearTimeout(this.prefetchTimer);
    this.prefetchTimer = 0;
    this.pressFired = false;
    this.pointers.clear();
    this.pinch = null;
    this.stroke = null;
    this.rdrag = null;
    this.drawArm = null;
    this.keysHeld.clear();
    this.savedPpm = this.renderer.view.ppm;
    this.tiles?.cancelQueued();
    this.toggleSearch(false);
    if (document.activeElement instanceof HTMLElement && this.root.contains(document.activeElement)) document.activeElement.blur();
    this.ctx.game.holdTimeScale('map', null);
    this.ctx.game.blockInput('map', false);
    // a pick still running when the map goes away (Esc, a menu, a teleport) is cancelled
    if (wasOpen && this.pick) this.finishPick(null, false);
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
          tiles.need(lv, tx, tz, (lv === L ? 1e5 : 0) + len2((tx + 0.5) * tw - f.x, (tz + 0.5) * tw - f.z));
    }
    tiles.flush();
  }

  // ─────────────────────────────── U02 slice C · time while open ───────────────────────────────
  /** The world speed while the map is open: 0 frozen, else `map time` / CONFIG.nav.mapTimeScale (0.1). */
  timeScale(): number {
    if (this.saved.data.freeze) return 0;
    return this.timeOverride ?? CONFIG.nav.mapTimeScale ?? 0.1;
  }

  private applyTime(): void {
    if (!this.isOpen) return;
    this.ctx.game.holdTimeScale('map', this.timeScale());
    this.ctx.game.blockInput('map', true);
    this.refreshTimeChip();
  }

  /** ⏸ chip / K / pad LB: freeze the world fully while the map is open (saved). */
  setFreeze(on: boolean): void {
    this.saved.update((d) => (d.freeze = on));
    this.applyTime();
    this.refreshTimeChip();
    if (this.isOpen) this.ctx.events.emit('toast', { text: on ? '⏸ World frozen while the map is open' : `⏱ The world runs at ${Math.round(this.timeScale() * 100)} % while the map is open`, ms: 1400 });
  }

  /** `map time X`: the world speed while open this session (null = back to the config value). */
  setTimeOverride(v: number | null): void {
    this.timeOverride = v === null || !Number.isFinite(v) ? null : Math.max(0, Math.min(1, v));
    if (this.timeOverride !== null && this.saved.data.freeze) this.saved.update((d) => (d.freeze = false));
    this.applyTime();
    this.refreshTimeChip();
  }

  private refreshTimeChip(): void {
    if (!this.built) return;
    const s = this.timeScale();
    const t = s <= 0 ? '⏸ Frozen' : s >= 0.999 ? '▶ Live' : `⏱ ${Math.round(s * 100)} %`;
    if (this.timeChip.textContent !== t) this.timeChip.textContent = t;
    this.timeChip.classList.toggle('on', s <= 0);
    this.timeChip.title = s <= 0 ? 'The world is frozen while the map is open: tap (K) to let it run at 10 %' : 'The world runs slowly while the map is open: tap (K) to freeze it';
  }

  // ─────────────────────────────── U02 slice C · layers ───────────────────────────────
  setLayer(id: keyof MapLayers, on: boolean): void {
    this.build();
    this.renderer.layers[id] = on;
    this.saved.update((d) => {
      d.layers ??= {};
      d.layers[id] = on;
    });
    if (!on && id === 'air' && this.liveKind === 'plane') this.clearLive();
    if (!on && id === 'sea' && this.liveKind === 'marker') this.clearLive();
    this.refreshChips();
    this.markDirty();
  }

  layerState(): MapLayers {
    this.build();
    return { ...this.renderer.layers };
  }

  private refreshChips(): void {
    for (const [id, b] of this.layerBtns) b.classList.toggle('off', !this.renderer.layers[id]);
    this.refreshTimeChip();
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
    if (!this.isOpen) return; // the pad closed it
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
    // U02 slice C: live layers (planes, ships, rings) at 10 Hz (phones 5), expanding rings at 30 Hz (phones 15)
    const C = CONFIG.nav;
    const rate = this.renderer.phone ? 0.5 : 1;
    this.liveT -= dt;
    if (this.liveT <= 0) {
      this.liveT = 1 / Math.max(1, (C.mapLayerHz ?? 10) * rate);
      const ev = mapEvents.tick(C.mapEventKeep ?? 45);
      this.ringsYoung = ev.young;
      if ((this.ctx.missiles?.sky.length ?? 0) > 0 || ev.any || mapMarkers.providers().length || hasLinkProviders() || this.renderer.line || this.pick) this.dirty = true;
      if (mapEvents.version !== this.eventsVer) {
        this.eventsVer = mapEvents.version;
        this.dirty = true;
      }
      // ASK-T6-mxrdkz22: feature overlays (scorch strokes) grew / a burn front's ember pulses
      const os = mapOverlays.stamp();
      if (os !== this.overlayStamp || mapOverlays.anyHot(performance.now() / 1000)) {
        this.overlayStamp = os;
        this.dirty = true;
      }
      if (this.liveKind === 'plane') this.fillSky();
      else if (this.liveKind === 'marker') this.fillMarker();
    }
    if (this.ringsYoung) {
      this.ringT -= dt;
      if (this.ringT <= 0) {
        this.ringT = 1 / Math.max(1, (C.mapRingHz ?? 30) * rate);
        this.dirty = true;
      }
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
    if (R.islesPending) this.dirty = true; // U02 × O02: island blocks still paging in (≤ 2 per frame)
    const on = R.playerX > -30 && R.playerY > -30 && R.playerX < R.W + 30 && R.playerY < R.H + 30;
    this.pulse.style.transform = on ? `translate(${R.playerX.toFixed(1)}px, ${R.playerY.toFixed(1)}px)` : 'translate(-9999px, 0)';
    this.updateChrome();
  }

  private updateChrome(): void {
    const units = this.ctx.settings.values.units;
    const list = this.nav.entries();
    const st = this.renderer.stats;
    const s = `📍 ${list.length} places${st.planes ? ` · ✈ ${st.planes}` : ''}${st.ships ? ` · 🚢 ${st.ships}` : ''}${st.rings ? ` · 💥 ${st.rings}` : ''}`;
    if (this.sub.textContent !== s) this.sub.textContent = s;
    // scale bar
    const sc = niceScale(1 / this.renderer.view.ppm, 90, units);
    this.scaleBar.style.width = `${Math.round(sc.px)}px`;
    if (this.scaleLabel.textContent !== sc.label) this.scaleLabel.textContent = sc.label;
    // route chip
    const d = this.nav.destination;
    const r = this.nav.active;
    this.routeChip.classList.toggle('show', !!d && !!r && !this.pick && !this.searchOpen);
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
      items.sort((a, b) => len2(a.ax - fx, a.az - fz) - len2(b.ax - fx, b.az - fz));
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
    const d = len2(p.ax - fx, p.az - fz);
    const where = `${formatDistance(d, units)} ${d > 30 ? compassOf(p.ax - fx, p.az - fz) : ''}`.trim();
    const extra = p.source === 'place' || p.source === 'pin' ? '' : p.discovered ? ' · ✓ been there' : '';
    t.append(el('span', 'nm-item-n', p.name), el('span', 'nm-item-m', `${where}${extra}`));
    b.append(ic, t);
    if (this.nav.destination?.id === p.id) b.append(el('span', 'nm-item-dest', '🧭'));
    b.addEventListener('click', () => {
      this.click();
      if (this.pick) {
        this.pickPlace(p);
        return;
      }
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
      if (this.pick) {
        this.pickPlace(p);
        return;
      }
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

  // ─────────────────────────────── selection / cards ───────────────────────────────
  /** The turret under a tap (its map marker), while picking one to shoot from. */
  private pickTurret(x: number, y: number): string | null {
    const R = this.renderer;
    let best: string | null = null;
    let bd = 34;
    for (const s of this.ctx.missiles?.sites ?? []) {
      const d = len2(R.sx(s.ax) - x, R.sy(s.az) - y);
      if (d < bd) {
        bd = d;
        best = s.id;
      }
    }
    return best;
  }

  /** Show / hide the live card for a kind (one card at a time: the place card goes). */
  private setLive(kind: LiveKind | null): void {
    if (kind !== this.liveKind) this.skyActs.reset();
    this.liveKind = kind;
    if (kind !== 'plane') {
      this.renderer.skySelected = null;
      this.renderer.shootMode = false;
      this.skyMode = 'actions';
    }
    if (kind !== 'marker') this.renderer.markSelected = null;
    if (kind !== 'line' && !this.pick) this.renderer.line = null;
    this.sky.classList.toggle('visible', kind !== null);
    this.root.classList.toggle('has-sky', kind !== null);
    if (kind && this.renderer.selected) this.select(null);
    this.markDirty();
  }

  /** Close whatever live card is up (✕ / pad B). */
  clearLive(): void {
    if (!this.built) return;
    this.setLive(null);
  }

  private selectSky(id: number | null): void {
    if (id === null) {
      if (this.liveKind === 'plane') this.setLive(null);
      return;
    }
    if (id !== this.renderer.skySelected) this.skyActs.reset();
    this.setLive('plane');
    this.renderer.skySelected = id;
    this.skyMode = 'actions';
    this.renderer.shootMode = false;
    this.skyIc.textContent = '✈️';
    this.skyActs.target.kind = 'plane';
    this.fillSky(true);
    this.markDirty();
  }

  /**
   * The sky plane card: what it is (flight number, destination, people on board) + its registered 'plane' map actions
   * (src/features/map/builtins.ts: Shoot → the air-defence sites, Shoot down, Ram it, Watch it, Meteor it, Nuke; P04
   * Board; owners add theirs), or the turret pick.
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
    const name = p.flightNo && !p.name.includes(p.flightNo) ? `${p.name} · ${p.flightNo}` : p.name;
    if (this.skyName.textContent !== name) this.skyName.textContent = name;
    // P04 (T7): the card reads like a news ticker (people on board, where it is going)
    const ph = p.phase && p.phase !== 'cruise' ? PHASE_WORD[p.phase] ?? '' : '';
    const meta = `${ph}${p.pax ? `👥 ${p.pax} on board · ` : ''}${p.dest ? `to ${p.dest} · ` : ''}${Math.round(p.alt)} m up · ${Math.round(p.speed * 3.6)} km/h · ${formatDistance(len2(p.ax - f.x, p.az - f.z), units)} away`;
    if (this.skyMeta.textContent !== meta) this.skyMeta.textContent = meta;
    const t = this.skyActs.target;
    t.kind = 'plane';
    t.id = String(p.id);
    t.ax = p.ax;
    t.az = p.az;
    t.name = p.name;
    t.cat = p.type;
    t.ref = p;
    if (this.skyMode === 'actions') {
      // the set changes with your mode (Ram / Watch only while flying): re-checked at the live rate (10 Hz)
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

  /** A ship (SH01) / vehicle marker card: its registered 'ship' / 'vehicle' actions. */
  selectMarker(m: MapMarker): void {
    this.build();
    const same = this.renderer.markSelected?.kind === m.kind && this.renderer.markSelected.id === m.id;
    this.setLive('marker');
    if (!same) this.skyActs.reset();
    this.renderer.markSelected = { kind: m.kind, id: m.id };
    this.skyIc.textContent = m.icon ?? (m.kind === 'ship' ? '🚢' : '🚚');
    this.skyActs.target.kind = m.kind;
    this.fillMarker(true);
  }

  private fillMarker(rebuild = false): void {
    const s = this.renderer.markSelected;
    const m = s ? mapMarkers.find(this.ctx, s.kind as MapMarkerKind, s.id) : null;
    if (!m || m.hit) {
      this.setLive(null);
      return;
    }
    const f = this.nav.focusAbs();
    const units = this.ctx.settings.values.units;
    if (this.skyName.textContent !== m.name) this.skyName.textContent = m.name;
    const meta = `${m.sub ? `${m.sub} · ` : ''}${m.speed !== undefined ? `${Math.round(m.speed * 1.944)} kn · ` : ''}${formatDistance(len2(m.ax - f.x, m.az - f.z), units)} away`;
    if (this.skyMeta.textContent !== meta) this.skyMeta.textContent = meta;
    const t = this.skyActs.target;
    t.kind = m.kind;
    t.id = m.id;
    t.ax = m.ax;
    t.az = m.az;
    t.name = m.name;
    t.cat = m.kind;
    t.ref = m;
    this.skyActs.refresh(rebuild);
  }

  /** Show a drawn line (ABSOLUTE points) with its card: the registered 'line' actions (meteor rain, strafe run…). */
  showLine(pts: MapPoint[]): void {
    this.build();
    if (pts.length < 2) return;
    this.setLive('line');
    this.renderer.line = { pts: pts.map((p) => ({ ax: p.ax, az: p.az })) };
    this.skyIc.textContent = '📏';
    const units = this.ctx.settings.values.units;
    const len = lineLength(pts);
    const a = this.nav.describePoint(pts[0].ax, pts[0].az);
    const b = this.nav.describePoint(pts[pts.length - 1].ax, pts[pts.length - 1].az);
    this.skyName.textContent = `Line · ${formatDistance(len, units)}`;
    this.skyMeta.textContent = a.name === b.name ? `${pts.length} points across ${a.name}` : `${pts.length} points · ${a.name} → ${b.name}`;
    const t = this.skyActs.target;
    t.kind = 'line';
    t.id = 'line';
    t.ax = pts[0].ax;
    t.az = pts[0].az;
    t.name = `the line (${formatDistance(len, units)})`;
    t.cat = 'line';
    t.points = this.renderer.line.pts;
    t.ref = undefined;
    this.skyActs.reset();
    this.skyActs.refresh(true);
    this.markDirty();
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
    if (this.renderer.skySelected !== planeId || this.liveKind !== 'plane') {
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
    runMapAction(d, { ...t, points: t.points ? t.points.map((p) => ({ ax: p.ax, az: p.az })) : undefined }, this.ctx);
  }

  /** F / pad RB: the focused action of the card on screen (the live card first). */
  private runFocusedAct(): boolean {
    if (this.liveKind) return this.skyMode === 'actions' && this.skyActs.runFocused();
    return !!this.renderer.selected && this.acts.runFocused();
  }

  /** Pad D-pad ↑/↓: move the focus along the card's actions. */
  private stepAct(d: number): void {
    if (this.liveKind) {
      if (this.skyMode === 'actions') this.skyActs.step(d);
    } else if (this.renderer.selected) this.acts.step(d);
  }

  /** Show RB (pad) or F (keyboard) on the focused action. */
  private setPadHint(on: boolean): void {
    if (!this.built || this.acts.padHint === on) return;
    this.acts.padHint = on;
    this.skyActs.padHint = on;
    if (this.renderer.selected) this.acts.refresh();
    if (this.liveKind && this.skyMode === 'actions') this.skyActs.refresh();
  }

  private select(p: NavPoi | null): void {
    const prev = this.renderer.selected;
    this.renderer.selected = p;
    this.root.classList.toggle('has-sel', !!p);
    if (p && this.liveKind) this.setLive(null); // one card at a time
    if (p !== prev) this.acts.reset(); // a new target: focus on its primary action again
    if (p && p !== prev) this.setAlt(this.defaultAltIndex(p), false);
    if (p) this.fillCard(p, true);
    if (p !== prev) this.schedulePrefetch(p);
    this.markDirty();
  }

  /** Z09 prefetch: the card stays up 300 ms → streaming starts warming that place (ABSOLUTE; no shift, no boost). */
  private schedulePrefetch(p: NavPoi | null): void {
    clearTimeout(this.prefetchTimer);
    this.prefetchTimer = 0;
    if (!p || !this.ctx.streaming) return;
    this.prefetchTimer = window.setTimeout(() => {
      this.prefetchTimer = 0;
      if (!this.isOpen || this.renderer?.selected !== p) return;
      try {
        this.ctx.streaming?.prepare(p.ax, p.az, { prefetch: true }).catch(() => undefined);
      } catch {
        /* streaming */
      }
    }, 300);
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
    if (this.ctx.features.teleport) return false; // G02: a car dropped from altitude falls (crash-first)
    return this.ctx.game.mode === 'car';
  }

  private fillCard(p: NavPoi, forceActs = false): void {
    const units = this.ctx.settings.values.units;
    const f = this.nav.focusAbs();
    if (this.cardIc.textContent !== p.icon) this.cardIc.textContent = p.icon;
    // G12: a wonder's picture (captured on first sight / its postcard, else painted) in the icon box
    const wui = this.ctx.features.wondersUi;
    const we = wui && p.id ? wui.catalog.byId.get(p.id) : undefined;
    const thumbKey = we?.wonder ? `${we.id}|${wui!.thumbs.isReal(we.id) ? 1 : 0}` : '';
    if (this.cardIc.dataset.thumb !== thumbKey) {
      this.cardIc.dataset.thumb = thumbKey;
      this.cardIc.style.backgroundImage = '';
      this.cardIc.classList.remove('wui-th', 'wui-has', 'nm-thumb');
      if (we && wui && thumbKey) {
        this.cardIc.classList.add('nm-thumb');
        wui.thumbs.apply(we, this.cardIc);
      }
    }
    const ringCol = p.ring !== undefined && (p.cat === 'biome' || p.source === 'pin') ? RING_COLORS[Math.max(0, Math.min(4, p.ring))] : '';
    this.cardIc.style.boxShadow = ringCol ? `inset 0 0 0 3px ${ringCol}, var(--shadow-sm)` : '';
    if (this.cardName.textContent !== p.name) this.cardName.textContent = p.name;
    this.card.classList.remove('locked');
    const d = len2(p.ax - f.x, p.az - f.z);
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
    const drop = agl > 0.5 && !fly && this.ctx.game.mode === 'car';
    const why = isDest ? 'Route active — follow the glowing chevrons' : p.blurb ? p.blurb : fly ? 'Your car can’t hover: you fly in by jet' : drop ? 'Your car drops from up there: brace' : 'Jump straight there, or follow directions';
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
    this.setLive(null);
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
    this.build();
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
  viewState(): {
    cx: number; cz: number; ppm: number; level: number; selected: string | null; sky: number | null; actions: string[]; tiles: number;
    live: string | null; marker: string | null; line: number; picking: MapPickKind | null; time: number; layers: string[]; planes: number; clusters: number; ships: number; rings: number; search: string | null; islands: number;
  } {
    const v = this.built ? this.renderer.view : { cx: 0, cz: 0, ppm: this.savedPpm };
    const R = this.built ? this.renderer : null;
    const sky = R && this.liveKind === 'plane' ? R.skySelected : null;
    const actions = !R ? [] : this.liveKind ? (this.skyMode === 'actions' ? this.skyActs.ids() : ['(pick a turret)']) : R.selected ? this.acts.ids() : [];
    return {
      cx: Math.round(v.cx), cz: Math.round(v.cz), ppm: +v.ppm.toFixed(4), level: mapLevel(v.ppm), selected: R?.selected?.id ?? null, sky, actions, tiles: this.tiles?.size ?? 0,
      live: this.liveKind, marker: R?.markSelected ? `${R.markSelected.kind}:${R.markSelected.id}` : null, line: R?.line?.pts.length ?? 0, picking: this.pick?.kind ?? null,
      time: this.timeScale(), layers: R ? LAYER_IDS.filter((id) => R.layers[id]) : [], planes: R?.stats.planes ?? 0, clusters: R?.stats.clusters ?? 0, ships: R?.stats.ships ?? 0, rings: R?.stats.rings ?? 0,
      search: this.searchOpen ? this.searchInput.value : null,
      islands: R?.islesShown ?? 0,
    };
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

  // ─────────────────────────────── U02 slice C · search ───────────────────────────────
  /** / or 🔍: the search field over places, biomes, flights and ships. */
  toggleSearch(on = !this.searchOpen, text?: string): void {
    if (!this.built) return;
    this.searchOpen = on && this.isOpen;
    this.root.classList.toggle('searching', this.searchOpen);
    if (!this.searchOpen) {
      this.searchInput.blur();
      this.searchList.textContent = '';
      this.hits = [];
      return;
    }
    if (text !== undefined) this.searchInput.value = text;
    this.runSearch();
    // keyboard: type at once; touch: the soft keyboard comes up because the user asked for it (🔍)
    window.setTimeout(() => this.searchOpen && this.searchInput.focus(), 0);
  }

  /** Search results for a text (commands: `map search <text>`). */
  search(text: string): SearchHit[] {
    this.build();
    return searchMap(this.ctx, this.nav, text, 12);
  }

  private runSearch(): void {
    this.hits = searchMap(this.ctx, this.nav, this.searchInput.value, PHONE?.matches ? 6 : 10);
    this.hitFocus = 0;
    this.renderHits();
  }

  private renderHits(): void {
    const L = this.searchList;
    L.textContent = '';
    if (!this.hits.length) {
      if (this.searchInput.value.trim()) L.append(el('div', 'nm-sres-none', 'Nothing by that name'));
      return;
    }
    this.hits.forEach((h, i) => {
      const b = el('button', `nm-sres-i${i === this.hitFocus ? ' focus' : ''}`);
      b.type = 'button';
      const t = el('span', 'nm-item-t');
      t.append(el('span', 'nm-item-n', h.name), el('span', 'nm-item-m', h.sub));
      b.append(el('span', 'nm-sres-ic', h.icon), t);
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        this.click();
        this.pickHit(h);
      });
      L.append(b);
    });
  }

  private onSearchKey(e: KeyboardEvent): void {
    e.stopPropagation();
    if (e.code === 'Escape') {
      e.preventDefault();
      this.toggleSearch(false);
    } else if (e.code === 'Enter' || e.code === 'NumpadEnter') {
      e.preventDefault();
      const h = this.hits[this.hitFocus];
      if (h) this.pickHit(h);
    } else if (e.code === 'ArrowDown' || e.code === 'ArrowUp') {
      e.preventDefault();
      if (!this.hits.length) return;
      this.hitFocus = (this.hitFocus + (e.code === 'ArrowDown' ? 1 : -1) + this.hits.length) % this.hits.length;
      this.renderHits();
    }
  }

  /** A search result: select it on the map (a biome: its nearest site, with a pin). Returns a report. */
  pickHit(h: SearchHit): string {
    this.toggleSearch(false);
    if (h.kind === 'place') {
      const isle = this.nav.entry(h.id) ? null : islandPoiById(h.id);
      if (isle) this.nav.adoptPlace(isle); // U02 × O02: a far island found by search
      const p = this.selectEntry(h.id);
      if (!p) return `error: ${h.name} is gone`;
      if (this.pick) this.pickPlace(p);
      return `${p.icon} ${p.name}`;
    }
    if (h.kind === 'plane') {
      const id = Number(h.id);
      const p = this.ctx.missiles?.sky.find((q) => q.id === id && !q.hit);
      if (!p) return 'error: that plane is gone';
      if (this.pick) {
        this.pickAt(this.renderer.sx(p.ax), this.renderer.sy(p.az), p.id);
        return `✈ ${p.name}`;
      }
      this.selectSkyPlane(id);
      return `✈ ${p.name}`;
    }
    if (h.kind === 'ship') {
      const [kind, id] = h.id.split(':');
      const m = mapMarkers.find(this.ctx, kind as MapMarkerKind, id);
      if (!m) return 'error: that ship is gone';
      this.flyTo(m.ax, m.az, Math.max(this.renderer.view.ppm, 0.05));
      if (!this.pick) this.selectMarker(m);
      return `🚢 ${m.name}`;
    }
    // a biome: its nearest site from you
    const f = this.nav.focusAbs();
    const s = this.ctx.terrain?.findBiome?.(h.id, f.x, f.z);
    if (!s) return `error: no ${h.name} within reach`;
    this.flyTo(s.ax, s.az, CONFIG.nav.mapPlacePpm?.biome ?? 0.0015);
    if (!this.pick) this.dropPin(s.ax, s.az);
    return `${h.icon} ${h.name}`;
  }

  // ─────────────────────────────── U02 slice C · pick modes ───────────────────────────────
  /** Start a pick (the map must be open: the feature API opens it). False when another pick is running. */
  startPick(kind: MapPickKind, kinds: readonly MapTargetKind[], cb: (r: unknown) => void, opts: MapPickOptions, opened: boolean): boolean {
    this.build();
    if (this.pick) this.finishPick(null, false);
    this.pick = { kind, kinds, opts, cb, pts: [], opened };
    this.setLive(null);
    this.select(null);
    this.toggleSearch(false);
    if (this.listOpen && window.innerWidth < 1000) this.toggleList(false);
    if (opts.at && Number.isFinite(opts.at.ax) && Number.isFinite(opts.at.az)) this.setView(opts.at.ax, opts.at.az, opts.at.ppm, false);
    this.renderer.pickReticle = kind;
    this.renderer.line = kind === 'line' ? { pts: this.pick.pts } : null;
    const touch = this.ctx.input.lastDevice === 'touch';
    const pad = this.ctx.input.lastDevice === 'gamepad';
    const two = (opts.maxPoints ?? 64) <= 2;
    const def =
      kind === 'point'
        ? pad ? 'Move the map under the crosshair · A here · B cancel' : touch ? 'Tap the spot' : 'Click the spot (Enter = the crosshair) · Esc cancels'
        : kind === 'line'
          ? pad ? (two ? 'A sets the start, A again the end · B cancel' : 'A adds a point at the crosshair · Y / RB confirm · B cancel') : touch ? (two ? 'Drag from the start to the end, or tap start then end' : 'Draw the line with one finger · two fingers pan') : (two ? 'Drag from the start to the end, or click start then end' : 'Drag to draw (right-drag pans) · Enter confirms · Esc cancels')
          : `${pad ? 'A on' : touch ? 'Tap' : 'Click'} ${kinds.filter((k) => k !== 'line').map((k) => (k === 'ground' ? 'a spot' : k === 'place' ? 'a place' : `a ${k}`)).join(' or ')}`;
    this.bannerIc.textContent = opts.icon ?? (kind === 'line' ? '📏' : kind === 'target' ? '🎯' : '📍');
    this.bannerTitle.textContent = opts.title ?? (kind === 'line' ? 'Draw a line' : kind === 'target' ? 'Pick a target' : 'Pick a spot');
    this.bannerHint.textContent = opts.hint ?? def;
    this.bannerOk.style.display = kind === 'line' && !two ? '' : 'none';
    this.bannerOk.disabled = true;
    this.root.classList.add('picking');
    this.markDirty();
    try {
      this.ctx.events.emit('vibrate', { pattern: [8] });
    } catch {
      /* no haptics */
    }
    return true;
  }

  get picking(): MapPickKind | null {
    return this.pick?.kind ?? null;
  }

  /** Esc / B / Cancel: the callback gets null; a map opened for the pick closes again. */
  cancelPick(): void {
    const p = this.pick;
    if (!p) return;
    this.finishPick(null, p.opened);
  }

  /**
   * End the pick: the map closes first (unless keepOpen / not asked), then the callback runs with the world at full
   * speed. Errors in the callback are reported, never thrown into the map.
   */
  private finishPick(result: unknown, closeMap: boolean): void {
    const p = this.pick;
    if (!p) return;
    this.pick = null;
    this.renderer.pickReticle = null;
    if (this.liveKind !== 'line') this.renderer.line = null;
    this.root.classList.remove('picking');
    if (closeMap && this.isOpen && !p.opts.keepOpen) this.nav.dismissMap();
    this.markDirty();
    try {
      p.cb(result);
    } catch (err) {
      reportError('[map] pick callback failed', err);
    }
  }

  /** A tap / click / A at a screen point while picking. `planeId` = a plane chosen from the search. */
  private pickAt(x: number, y: number, planeId?: number): void {
    const p = this.pick;
    if (!p) return;
    const R = this.renderer;
    const ax = R.wx(x);
    const az = R.wz(y);
    if (p.kind === 'point') {
      this.click();
      this.finishPick({ ax, az } satisfies MapPoint, true);
      return;
    }
    if (p.kind === 'line') {
      this.click();
      p.pts.push({ ax, az });
      const max = Math.max(2, Math.min(64, p.opts.maxPoints ?? CONFIG.nav.mapLineMaxPoints ?? 64));
      if (p.pts.length > max) p.pts.splice(1, p.pts.length - max);
      R.line = { pts: p.pts };
      this.bannerOk.disabled = p.pts.length < 2;
      if (max <= 2 && p.pts.length >= 2) this.confirmLine();
      this.markDirty();
      return;
    }
    // target: what is under the tap, limited to the kinds asked for
    const kinds = p.kinds;
    const want = (k: MapTargetKind) => kinds.includes(k);
    if (want('plane')) {
      const id = planeId ?? R.hitSky(x, y);
      const sp = id !== null && id !== undefined ? this.ctx.missiles?.sky.find((q) => q.id === id && !q.hit) : null;
      if (sp) {
        this.click();
        this.finishPick({ kind: 'plane', id: String(sp.id), ax: sp.ax, az: sp.az, name: sp.name, cat: sp.type, ref: sp } satisfies MapTarget, true);
        return;
      }
      const cl = R.hitCluster(x, y);
      if (cl) {
        this.flyTo(cl.ax, cl.az, cl.ppm);
        return;
      }
    }
    if (want('ship') || want('vehicle')) {
      const m = R.hitMarker(x, y);
      if (m && want(m.kind)) {
        this.click();
        this.finishPick({ kind: m.kind, id: m.id, ax: m.ax, az: m.az, name: m.name, cat: m.kind, ref: m } satisfies MapTarget, true);
        return;
      }
    }
    if (want('place')) {
      const poi = R.hitPoi(x, y);
      if (poi && poi.source !== 'pin') {
        this.pickPlace(poi);
        return;
      }
    }
    if (want('ground')) {
      this.click();
      const d = this.nav.describePoint(ax, az);
      this.finishPick({ kind: 'ground', ax, az, name: d.name, cat: 'ground' } satisfies MapTarget, true);
      return;
    }
    this.ctx.events.emit('toast', { text: this.bannerHint.textContent || 'Pick a target', ms: 1400 });
  }

  /** A place chosen while picking (list row, search, its pin). */
  private pickPlace(poi: NavPoi): void {
    const p = this.pick;
    if (!p) return;
    this.click();
    if (p.kind === 'point') {
      this.finishPick({ ax: poi.ax, az: poi.az } satisfies MapPoint, true);
      return;
    }
    if (p.kind === 'line') {
      this.pickAt(this.renderer.sx(poi.ax), this.renderer.sy(poi.az));
      return;
    }
    if (p.kinds.includes('place') || p.kinds.includes('ground')) {
      this.finishPick({ kind: p.kinds.includes('place') ? 'place' : 'ground', id: poi.id, ax: poi.ax, az: poi.az, name: poi.name, cat: poi.cat, ref: poi, agl: this.nav.defaultAgl(poi) } satisfies MapTarget, true);
    }
  }

  /** Confirm (banner / Enter / pad Y): the line goes to the pick callback. */
  private confirmLine(): void {
    const p = this.pick;
    if (!p || p.kind !== 'line') return;
    if (p.pts.length < 2) {
      this.ctx.events.emit('toast', { text: 'Draw the line first', ms: 1200 });
      return;
    }
    this.click();
    this.finishPick(p.pts.map((q) => ({ ax: q.ax, az: q.az })), true);
  }

  /** A finished stroke (screen points) → ABSOLUTE points, simplified to the cap. */
  private strokeToLine(xy: number[], max: number): MapPoint[] {
    const R = this.renderer;
    const keep = simplifyLine(xy, Math.max(2, Math.min(64, max)), 3);
    return keep.map((i) => ({ ax: R.wx(xy[i * 2]), az: R.wz(xy[i * 2 + 1]) }));
  }

  private strokeLength(xy: number[]): number {
    let s = 0;
    for (let i = 2; i < xy.length; i += 2) s += len2(xy[i] - xy[i - 2], xy[i + 1] - xy[i - 1]);
    return s;
  }

  /** A stroke ended: in a line pick it becomes the pick's line, else the line card (line actions). */
  private endStroke(xy: number[]): void {
    const max = this.pick?.opts.maxPoints ?? CONFIG.nav.mapLineMaxPoints ?? 64;
    const pts = this.strokeToLine(xy, max);
    if (pts.length < 2) return;
    const p = this.pick;
    if (p && p.kind === 'line') {
      p.pts.length = 0;
      for (const q of max <= 2 ? [pts[0], pts[pts.length - 1]] : pts) p.pts.push(q);
      this.renderer.line = { pts: p.pts };
      this.bannerOk.disabled = false;
      this.markDirty();
      if (max <= 2) this.confirmLine();
      return;
    }
    this.showLine(pts);
    try {
      this.ctx.events.emit('vibrate', { pattern: [10, 30, 10] });
    } catch {
      /* no haptics */
    }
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

  /**
   * Back, step by step (Esc / B / ←): a pick is cancelled, the search closes, a card closes (pad), else the map closes.
   * `all` (the ← button, Esc): skip the card step.
   */
  private back(all = false): void {
    if (this.pick) {
      this.cancelPick();
      return;
    }
    if (this.searchOpen) {
      this.toggleSearch(false);
      return;
    }
    if (!all && this.liveKind) {
      this.setLive(null);
      return;
    }
    if (!all && this.renderer.selected) {
      this.select(null);
      return;
    }
    this.nav.dismissMap();
  }

  // ─────────────────────────────── taps ───────────────────────────────
  /** A tap / click on the map canvas (screen point). */
  private onTap(x: number, y: number, dbl: boolean): void {
    if (this.pick) {
      this.pickAt(x, y);
      return;
    }
    const M = this.ctx.missiles;
    const R = this.renderer;
    const picking = this.skyMode === 'pick' && R.skySelected !== null && M;
    const tHit = picking ? this.pickTurret(x, y) : null;
    if (picking && tHit) {
      this.click();
      const plane = R.skySelected!;
      this.setLive(null);
      this.nav.dismissMap(); // back to playing first
      const err = M.enterControl(tHit, plane);
      if (err) this.ctx.events.emit('toast', { text: err, ms: 2200 });
      return;
    }
    const skyHit = R.hitSky(x, y);
    if (picking && !tHit && skyHit === null) {
      this.ctx.events.emit('toast', { text: 'Tap one of the glowing turrets 🚀', ms: 1400 });
      return;
    }
    if (skyHit !== null) {
      this.click();
      this.select(null);
      this.selectSky(skyHit);
      return;
    }
    const cl = R.hitCluster(x, y);
    if (cl) {
      // a crowd of planes: zoom in on it until they separate
      this.click();
      this.flyTo(cl.ax, cl.az, cl.ppm);
      return;
    }
    const m = R.hitMarker(x, y);
    if (m) {
      this.click();
      this.selectMarker(m);
      return;
    }
    const hit = R.hitPoi(x, y);
    if (hit) {
      this.click();
      this.setLive(null);
      this.select(hit);
      return;
    }
    const seq = R.hitEvent(x, y);
    if (seq) {
      const e = mapEvents.bySeq(seq);
      if (e && mapHooks.cut) {
        this.click();
        const r = mapHooks.cut(e);
        if (r.startsWith('error')) this.ctx.events.emit('toast', { text: r.replace(/^error:?\s*/, ''), ms: 2000 });
        return;
      }
    }
    if (dbl) {
      this.flyTo(R.wx(x), R.wz(y), R.view.ppm * 2);
      return;
    }
    this.select(null);
    this.setLive(null);
  }

  // ─────────────────────────────── pointer ───────────────────────────────
  private bindPointer(): void {
    const cv = this.canvas;
    const local = (e: PointerEvent | WheelEvent) => {
      const r = cv.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };
    const capture = (id: number) => {
      try {
        cv.setPointerCapture(id);
      } catch {
        /* ignore */
      }
    };
    const minPx = () => CONFIG.nav.mapLineMinPx ?? 36;
    cv.addEventListener('pointerdown', (e) => {
      const p = local(e);
      if (e.button === 2) {
        // right button: a click drops a pin (ground card), a drag draws a line (line card); in a line pick it pans
        e.preventDefault();
        if (this.pick?.kind === 'line') {
          this.pointers.set(e.pointerId, { x: p.x, y: p.y, sx: p.x, sy: p.y, t: performance.now() });
          capture(e.pointerId);
          return;
        }
        this.rdrag = { id: e.pointerId, x0: p.x, y0: p.y };
        this.stroke = this.pick ? null : { id: e.pointerId, xy: [p.x, p.y], mouse: true }; // a point / target pick: a click
        capture(e.pointerId);
        return;
      }
      this.pointers.set(e.pointerId, { x: p.x, y: p.y, sx: p.x, sy: p.y, t: performance.now() });
      // line pick: one finger / the left button draws (a second finger cancels the stroke and pans / zooms)
      if (this.pick?.kind === 'line') {
        if (this.pointers.size === 1) this.stroke = { id: e.pointerId, xy: [p.x, p.y], mouse: e.pointerType === 'mouse' };
        else this.stroke = null;
      }
      // long-press (one finger held still; the mouse has right-click): drop a pin, then drag on = a line
      clearTimeout(this.pressTimer);
      this.pressFired = false;
      this.drawArm = null;
      if (this.pointers.size === 1 && e.pointerType !== 'mouse' && !this.pick) {
        this.pressId = e.pointerId;
        this.pressTimer = window.setTimeout(() => {
          const ptr = this.pointers.get(this.pressId);
          if (!ptr || this.pointers.size !== 1 || len2(ptr.x - ptr.sx, ptr.y - ptr.sy) > 8) return;
          this.pressFired = true;
          this.vel.x = this.vel.y = 0;
          this.dropPin(this.renderer.wx(ptr.x), this.renderer.wz(ptr.y));
          this.drawArm = { id: this.pressId, x: ptr.x, y: ptr.y };
        }, CONFIG.nav.pinLongPressMs);
      } else clearTimeout(this.pressTimer);
      capture(e.pointerId);
      this.anim = null;
      this.vel.x = this.vel.y = 0;
      cv.classList.add('dragging');
      if (this.pointers.size === 2) this.startPinch();
      e.preventDefault();
    });
    cv.addEventListener('pointermove', (e) => {
      const p = local(e);
      // a stroke being drawn (right-drag, long-press drag, line pick)
      const dr = this.stroke;
      if (dr && dr.id === e.pointerId) {
        const n = dr.xy.length;
        if (len2(p.x - dr.xy[n - 2], p.y - dr.xy[n - 1]) > 4 && n < 2000) {
          dr.xy.push(p.x, p.y);
          if (this.pick?.kind === 'line' || this.strokeLength(dr.xy) > minPx()) this.previewStroke(dr.xy);
        }
        const ptr = this.pointers.get(e.pointerId);
        if (ptr) {
          ptr.x = p.x;
          ptr.y = p.y;
        }
        return;
      }
      const ptr = this.pointers.get(e.pointerId);
      if (!ptr) return;
      // the long-press dropped a pin: moving on draws a line from there
      const arm = this.drawArm;
      if (arm && arm.id === e.pointerId && len2(p.x - arm.x, p.y - arm.y) > 14) {
        this.drawArm = null;
        this.stroke = { id: e.pointerId, xy: [arm.x, arm.y, p.x, p.y], mouse: false };
        ptr.x = p.x;
        ptr.y = p.y;
        return;
      }
      if (this.pressFired && e.pointerId === this.pressId) {
        ptr.x = p.x;
        ptr.y = p.y;
        return; // held after the long-press: no panning
      }
      const dx = p.x - ptr.x;
      const dy = p.y - ptr.y;
      ptr.x = p.x;
      ptr.y = p.y;
      if (this.pressTimer && len2(ptr.x - ptr.sx, ptr.y - ptr.sy) > 8) {
        clearTimeout(this.pressTimer);
        this.pressTimer = 0;
      }
      const v = this.renderer.view;
      if (this.pointers.size >= 2 && this.pinch) {
        const [a, b] = Array.from(this.pointers.values());
        const d = Math.max(10, len2(a.x - b.x, a.y - b.y));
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
      // the right button: a pin (click) or a line (drag)
      if (this.rdrag && this.rdrag.id === e.pointerId) {
        const rd = this.rdrag;
        const dr = this.stroke;
        this.rdrag = null;
        this.stroke = null;
        if (e.type !== 'pointerup') {
          this.previewStroke(null);
          return;
        }
        if (dr && this.strokeLength(dr.xy) > minPx()) this.endStroke(dr.xy);
        else {
          this.previewStroke(null);
          if (this.pick) this.pickAt(rd.x0, rd.y0);
          else this.dropPin(this.renderer.wx(rd.x0), this.renderer.wz(rd.y0));
        }
        return;
      }
      const ptr = this.pointers.get(e.pointerId);
      const dr = this.stroke;
      if (dr && dr.id === e.pointerId) {
        this.stroke = null;
        this.drawArm = null;
        this.pointers.delete(e.pointerId);
        if (!this.pointers.size) cv.classList.remove('dragging');
        this.pressFired = false;
        clearTimeout(this.pressTimer);
        this.pressTimer = 0;
        const long = this.strokeLength(dr.xy) > minPx();
        if (e.type === 'pointerup' && long) {
          this.endStroke(dr.xy);
          return;
        }
        this.previewStroke(null);
        // a short stroke in a line pick is a tap (adds a point)
        if (e.type === 'pointerup' && !long && this.pick?.kind === 'line' && ptr) this.pickAt(ptr.sx, ptr.sy);
        return;
      }
      if (!ptr) return;
      this.pointers.delete(e.pointerId);
      clearTimeout(this.pressTimer);
      this.pressTimer = 0;
      this.drawArm = null;
      if (this.pressFired && e.pointerId === this.pressId) {
        // the long-press dropped a pin: not a tap
        this.pressFired = false;
        if (!this.pointers.size) cv.classList.remove('dragging');
        return;
      }
      const now = performance.now();
      const moved = len2(ptr.x - ptr.sx, ptr.y - ptr.sy);
      if (this.pointers.size < 2) this.pinch = null;
      if (this.pointers.size === 1) {
        // continue panning with the remaining finger without a jump
        this.vel.x = this.vel.y = 0;
      }
      if (!this.pointers.size) cv.classList.remove('dragging');
      if (now - this.lastMove > 90) this.vel.x = this.vel.y = 0; // finger rested before release: no fling
      if (e.type === 'pointerup' && moved < 8 && now - ptr.t < 450 && !this.pointers.size) {
        this.vel.x = this.vel.y = 0;
        const dbl = now - this.lastTap.t < 320 && len2(ptr.x - this.lastTap.x, ptr.y - this.lastTap.y) < 30;
        this.lastTap = { t: now, x: ptr.x, y: ptr.y };
        this.onTap(ptr.x, ptr.y, dbl);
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

  /** While drawing: the stroke so far shows as the map line (null = remove the preview). */
  private previewStroke(xy: number[] | null): void {
    const R = this.renderer;
    if (!xy) {
      if (this.pick?.kind === 'line') R.line = { pts: this.pick.pts };
      else if (this.liveKind !== 'line') R.line = null;
      this.markDirty();
      return;
    }
    const pts: MapPoint[] = [];
    for (let i = 0; i < xy.length; i += 2) pts.push({ ax: R.wx(xy[i]), az: R.wz(xy[i + 1]) });
    R.line = { pts };
    this.markDirty();
  }

  private startPinch(): void {
    const [a, b] = Array.from(this.pointers.values());
    const mx = (a.x + b.x) / 2;
    const my = (a.y + b.y) / 2;
    this.pinch = { d: Math.max(10, len2(a.x - b.x, a.y - b.y)), ppm: this.renderer.view.ppm, mx, my, ax: this.renderer.wx(mx), az: this.renderer.wz(my) };
    this.vel.x = this.vel.y = 0;
    if (this.stroke) {
      this.stroke = null; // a second finger: pan / zoom, not a stroke
      this.previewStroke(null);
    }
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
    const picking = this.pick;
    switch (code) {
      case 'Escape':
      case 'Backspace':
        stop();
        if (!e.repeat) this.back(true);
        return;
      case 'KeyN':
      case 'KeyM':
      case 'Tab':
        stop();
        if (!e.repeat) {
          if (this.pick) this.cancelPick();
          if (this.isOpen) this.nav.dismissMap();
        }
        return;
      case 'Slash':
      case 'NumpadDivide':
        stop();
        if (!e.repeat) this.toggleSearch(true);
        return;
      case 'Enter':
      case 'NumpadEnter':
        stop();
        if (e.repeat) return;
        if (picking) {
          if (picking.kind === 'line' && picking.pts.length >= 2) this.confirmLine();
          else this.pickAt(this.renderer.W / 2, this.renderer.H / 2);
        } else if (this.renderer.selected) this.primaryAction();
        return;
      case 'Space':
        stop();
        if (e.repeat) return;
        if (picking) this.pickAt(this.renderer.W / 2, this.renderer.H / 2);
        else if (this.renderer.selected) this.primaryAction();
        return;
      case 'KeyG':
        stop();
        if (!e.repeat && this.renderer.selected) this.onDirections();
        return;
      case 'KeyT':
        stop();
        if (!e.repeat && !picking) this.onTeleport();
        return;
      case 'KeyV':
        stop();
        if (!e.repeat && this.renderer.selected) this.setAlt(this.alt + (e.shiftKey ? -1 : 1));
        return;
      case 'KeyK':
        // U02 slice C: freeze / let the world run while the map is open
        stop();
        if (!e.repeat) this.setFreeze(!this.saved.data.freeze);
        return;
      case 'KeyP':
        // drop a pin at the centre of the view
        stop();
        if (!e.repeat && !picking) this.dropPin(this.renderer.view.cx, this.renderer.view.cz);
        return;
      case 'KeyF': // U02 slice B: the card's focused map action (Take off here on airports, Shoot down on planes…)
        stop();
        if (e.repeat) return;
        if (picking?.kind === 'line') this.confirmLine();
        else if (!picking) this.runFocusedAct();
        return;
      case 'Delete':
        stop();
        if (this.liveKind === 'line') this.setLive(null);
        else if (picking?.kind === 'line') {
          picking.pts.length = 0;
          this.bannerOk.disabled = true;
          this.markDirty();
        }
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
      case 'Digit1':
      case 'Digit2':
      case 'Digit3':
      case 'Digit4':
      case 'Digit5':
      case 'Digit6': {
        stop();
        if (e.repeat) return;
        const id = LAYER_IDS[Number(code.slice(5)) - 1];
        if (id) {
          this.setLayer(id, !this.renderer.layers[id]);
          this.ctx.events.emit('toast', { text: `${LAYER_UI[id].icon} ${LAYER_UI[id].label} ${this.renderer.layers[id] ? 'on' : 'off'}`, ms: 900 });
        }
        return;
      }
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
        // swallow other keys so they don't reach the game / menus (except browser keys)
        if (!code.startsWith('F') || code === 'KeyF') stop();
    }
  }
  private keyUpBound = false;

  private readonly padRes = { x: 0, y: 0, zoom: 0 };
  private pollPad(): { x: number; y: number; zoom: number } {
    const res = this.padRes;
    res.x = 0;
    res.y = 0;
    res.zoom = 0;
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
    // View held = a chord (U01): View + ↑ = MAP (close it); LB freezes / releases the world while the map is open
    const chord = gp.buttons[8]?.pressed ?? false;
    const up = edge(12);
    const down = edge(13);
    const left = edge(14);
    const right = edge(15);
    const a = edge(0);
    const b = edge(1);
    const x = edge(2);
    const y = edge(3);
    const rb = edge(5);
    const lb = edge(4);
    if (chord && up) {
      if (this.pick) this.cancelPick();
      if (this.isOpen) this.nav.dismissMap();
      return res;
    }
    if (lb) this.setFreeze(!this.saved.data.freeze);
    if (b) {
      // B: back step by step (pick → search → card → close)
      this.back(false);
      if (!this.isOpen) return res;
    }
    const pick = this.pick;
    if (pick) {
      if (a) this.pickAt(this.renderer.W / 2, this.renderer.H / 2);
      if ((y || rb) && pick.kind === 'line') this.confirmLine();
      return res;
    }
    if (a) {
      // A: select the plane / cluster / ship / place nearest the centre, else teleport to the selected place, else a pin
      const R = this.renderer;
      const cx = R.W / 2;
      const cy = R.H / 2;
      const sky = R.hitSky(cx, cy);
      const cl = sky === null ? R.hitCluster(cx, cy) : null;
      const mk = sky === null && !cl ? R.hitMarker(cx, cy) : null;
      const hit = sky === null && !cl && !mk ? R.hitPoi(cx, cy) : null;
      if (sky !== null && (this.liveKind !== 'plane' || sky !== R.skySelected)) {
        this.select(null);
        this.selectSky(sky);
      } else if (sky !== null) this.runFocusedAct(); // A again on the selected plane = its highlighted action
      else if (cl) this.flyTo(cl.ax, cl.az, cl.ppm);
      else if (mk) {
        if (this.liveKind === 'marker' && R.markSelected?.id === mk.id) this.runFocusedAct();
        else this.selectMarker(mk);
      } else if (hit && hit !== R.selected) this.select(hit);
      else if (R.selected) this.primaryAction();
      else {
        const seq = R.hitEvent(cx, cy);
        const ev = seq ? mapEvents.bySeq(seq) : null;
        if (ev && mapHooks.cut) mapHooks.cut(ev);
        else this.dropPin(R.view.cx, R.view.cz);
      }
    }
    if (!this.isOpen) return res;
    if (y) this.onDirections();
    if (x) this.recenter();
    // d-pad ←/→: arrival height (Ground · 500 m · 3 km · 10 km) of the selected place
    if (!chord && left && this.renderer.selected) this.setAlt(this.alt - 1);
    if (!chord && right && this.renderer.selected) this.setAlt(this.alt + 1);
    // U02 slice B: d-pad ↑/↓ move along the card's actions, RB runs the focused one (View held = a chord, not ours)
    if (up && !chord) this.stepAct(-1);
    if (down && !chord) this.stepAct(1);
    if (rb) this.runFocusedAct();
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
