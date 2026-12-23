import { reportError } from '../core/debugOverlay';
import './theme.css';
import './ui.css';
import './hud.css';
import { CONFIG } from '../config';
import type { GameState } from '../core/events';
import type { InputDevice } from '../core/Input';
import { isMobileDevice } from '../core/Quality';
import { toggleFullscreen } from '../game/Game';
import * as THREE from 'three';
import type { GameContext, HudButtonHandle, HudButtonSpec, HudSlot, IUI, ModeCardData, ModeCardProvider, PlayerMode, ReticleState } from '../game/contracts';
import type { Handoff } from '../game/registry';
import type { DebugPanel } from './debug/DebugPanel';
import { h, isTouchPrimary } from './dom';
import { installGestureGuards } from './gestures';
import type { ConfirmOpts, Screen, UIHost } from './host';
import { Hud, Toasts } from './hud/Hud';
import { fullscreenSupported, isFullscreen, TopBar } from './hud/TopBar';
import { MenuNav } from './MenuNav';
import { Fader, RotateOverlay, showFatal } from './overlays';
import { BootScreen } from './screens/BootScreen';
import { ConfirmDialog } from './screens/ConfirmDialog';
import { CreditsScreen } from './screens/CreditsScreen';
import { MainMenu } from './screens/MainMenu';
import { PauseMenu } from './screens/PauseMenu';
import { SettingsScreen } from './screens/SettingsScreen';
import { TitleScreen } from './screens/TitleScreen';
import { Tilt } from './touch/Tilt';
import { TouchControls } from './touch/TouchControls';
import { FlightControls } from './touch/FlightControls';
import { WalkControls } from './touch/WalkControls';
import { FlightHud } from './hud/FlightHud';
import { Stunts } from './hud/Stunts';
import { setWidgetSound } from './widgets';
import { RecMode } from './RecMode';
import { HudSlots } from './hud/Slots';
import { installCoreButtons } from './hud/CoreButtons';
import { Haptics } from './haptics';
import { installContextLoss } from './contextLost';
import { Cinematic } from './hud/Cinematic';
import { Reticle } from './hud/Reticle';
import { ModeCard } from './hud/ModeCard';
import { HudShock } from './hud/Shock';

type SubScreen = { kind: 'settings' | 'credits'; parent: GameState };

/**
 * UI module (spec §9, §10, §13): loading/title, main & pause menus, settings, credits, HUD + minimap, touch
 * controls, top bar (💥/↺), rotate overlay, reset fade, debug panel. Plain DOM + CSS inside #ui-root.
 */
export class UI implements IUI, UIHost {
  readonly name = 'ui';
  readonly tilt = new Tilt();
  readonly isMobile = isMobileDevice();

  private root!: HTMLElement;
  private boot: BootScreen | null = null;
  private title!: TitleScreen;
  private menu!: MainMenu;
  private pause!: PauseMenu;
  private settings!: SettingsScreen;
  private credits!: CreditsScreen;
  private dialog!: ConfirmDialog;
  private hud!: Hud;
  private toasts!: Toasts;
  private topbar!: TopBar;
  private touch!: TouchControls;
  private flightCtl!: FlightControls;
  private flightHud!: FlightHud;
  private walkCtl!: WalkControls;
  private stunts!: Stunts;
  private fader!: Fader;
  private rotate!: RotateOverlay;
  private debugPanel: DebugPanel | null = null;
  private nav!: MenuNav;
  private rec!: RecMode;
  /** Part 4 (Z00): feature buttons in fixed slots (exists before init: features add buttons in create()). */
  private slots: HudSlots;

  private inited = false;
  private state: GameState = 'boot';
  private sub: SubScreen | null = null;
  private device: InputDevice;
  private seenInputDevice: InputDevice;
  private touchOn = false;
  private forceTouch = new URLSearchParams(location.search).has('touch');
  private dragId: number | null = null;
  private dragX = 0;
  private dragY = 0;
  private lastImpactVib = 0;
  /** Z07: blast → vibration pattern (radius, distance, shock-front delay). */
  readonly haptics: Haptics;
  private rotateT = 0;
  private padHeld = true;
  private moving = false;
  private pedaling = false;
  private planeMode: boolean | null = null;
  private noStick = new Set<string>();
  // ── U03: minimal cinematic HUD ──
  private readonly cine: Cinematic;
  private readonly reticle = new Reticle();
  private readonly card: ModeCard;
  private shock: HudShock | null = null;
  /** Seconds since the last input that asks for the HUD (not steering / pedals / sticks). */
  private idleT = 0;
  /** Seconds left of an explicit reveal (tap / key / pad button): everything shows, even under the letterbox. */
  private revealT = 0;
  private idle = false;
  private revealed = false;
  private viewPeek = false;
  private padPressSeen = 0;
  private fastT = 0;
  private fast = false;
  private tapId = -1;
  private tapX = 0;
  private tapY = 0;
  private tapAt = 0;
  private readonly ho: Handoff = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true };

  constructor(readonly ctx: GameContext) {
    this.haptics = new Haptics(ctx, (p) => this.vibrate(p));
    this.device = isTouchPrimary() || this.isMobile ? 'touch' : 'keyboard';
    this.seenInputDevice = 'keyboard';
    this.slots = new HudSlots(ctx);
    this.cine = new Cinematic(ctx);
    this.card = new ModeCard(() => (this.inited ? this.root : null));
  }

  // ─────────────────────────────── U03 ───────────────────────────────
  /** U03: a cinematic moment on / off (reference-counted by owner): letterbox + clean frame. */
  setCinematic(owner: string, on: boolean): void {
    this.cine.set(owner, on);
  }

  get cinematic(): boolean {
    return this.cine.active;
  }

  /** U03: owners holding the letterbox now (`cinematic` report, agent state 'hud'). */
  cinematicOwners(): string[] {
    return this.cine.ownerList();
  }

  /** U03: the weapon reticle (dot / cross / lockbox), DOM writes only on change. */
  setReticle(r: ReticleState): void {
    this.reticle.set(r);
  }

  /** U03: the top-right mode card of a mode (null removes it). */
  setModeCard(mode: PlayerMode, p: ModeCardProvider | null): void {
    this.card.set(mode, p);
  }

  /** U03: the HUD takes a hit (`hud shock`): as if a big blast went off just ahead. */
  hudShock(): void {
    const cam = this.ctx.engine.camera;
    const p = new THREE.Vector3(0, 0, -30).applyQuaternion(cam.quaternion).add(cam.position);
    this.shock?.blast(p, Math.max(CONFIG.ui.hud.shockRadius + 1, 60));
  }

  /** U03: input that asks for the HUD: everything back at once; `reveal` also lifts it out of the letterbox for 3 s. */
  private wake(reveal: boolean): void {
    this.idleT = 0;
    if (reveal) this.revealT = CONFIG.ui.hud.revealS;
  }

  /** Part 4 (Z00): a feature button in a fixed HUD slot (see src/ui/hud/Slots.ts). */
  addButton(spec: HudButtonSpec): HudButtonHandle {
    return this.slots.add(spec);
  }

  /** Every feature button (registry dump / debug panel). */
  hudButtons(): readonly { id: string; slot: string; modes: readonly string[] | 'all'; shown: boolean }[] {
    return this.slots.list();
  }

  /** U01: modes that bring their own touch controls (no core move stick / look surface). */
  setMoveStick(mode: PlayerMode, on: boolean): void {
    if (on) this.noStick.delete(mode);
    else this.noStick.add(mode);
  }

  slotRect(slot: HudSlot): DOMRect | null {
    return this.slots.rect(slot);
  }

  slotHold(slot: HudSlot, down: boolean): boolean {
    return this.slots.hold(slot, down);
  }

  // ─────────────────────────────── IUI ───────────────────────────────
  init(): void {
    if (this.inited) return;
    this.inited = true;
    const { ctx } = this;
    installGestureGuards();
    setWidgetSound((k) => ctx.audio?.ui?.(k));
    this.boot ??= new BootScreen();

    let root = document.getElementById('ui-root');
    if (!root) {
      root = h('div', { id: 'ui-root' });
      document.body.append(root);
    }
    this.root = root;
    root.classList.toggle('is-mobile', this.isMobile);

    this.nav = new MenuNav();
    this.hud = new Hud(this);
    this.toasts = new Toasts();
    this.topbar = new TopBar(this);
    this.touch = new TouchControls(this);
    this.flightCtl = new FlightControls(this);
    this.flightHud = new FlightHud(this);
    this.walkCtl = new WalkControls(this);
    this.stunts = new Stunts(this);
    this.title = new TitleScreen(this, () => this.startFromTitle());
    this.menu = new MainMenu(this);
    this.pause = new PauseMenu(this);
    this.settings = new SettingsScreen(this);
    this.credits = new CreditsScreen(this);
    this.dialog = new ConfirmDialog();
    this.fader = new Fader();
    this.rotate = new RotateOverlay(() => this.onRotateTap());
    root.append(
      this.flightHud.overlay,
      this.stunts.lines,
      this.hud.el,
      this.walkCtl.el,
      this.flightHud.el,
      this.stunts.el,
      this.flightCtl.el,
      this.touch.el,
      this.slots.el,
      this.topbar.el,
      this.reticle.el,
      this.hud.fps,
      this.cine.el,
      this.toasts.el,
      this.title.el,
      this.menu.el,
      this.pause.el,
      this.settings.el,
      this.credits.el,
      this.dialog.el,
      this.fader.el,
      this.rotate.el,
    );
    // U03: mode card (inside the HUD layer, left of MAP), glass-crack shock overlay (above the bars, under toasts)
    this.hud.el.append(this.card.el);
    this.shock = new HudShock(ctx, root);
    root.insertBefore(this.shock.el, this.toasts.el);
    this.bindHudWake(root);
    this.installCoreModeCards();
    if (ctx.debug) {
      // Z12: only ?debug downloads it
      void import('./debug/DebugPanel')
        .then(({ DebugPanel }) => {
          this.debugPanel = new DebugPanel(this);
          root.append(this.debugPanel.el);
        })
        .catch((err) => reportError('[ui] debug panel failed to load', err));
    }
    // U01: feature chips (⏱ slow-mo, 🎬 director…) live inside the top-centre cluster; the core playables' slot buttons
    const chips = this.slots.slotEl('chip');
    if (chips) this.topbar.cluster.insertBefore(chips, this.topbar.chipAnchor);
    installCoreButtons(this, {
      add: (spec) => this.addButton(spec),
      flight: this.flightHud,
      walk: this.walkCtl,
      rollOffered: () => this.stunts.rollOffered,
    });

    // ── events ──
    ctx.events.on('stateChanged', ({ to }) => this.applyState(to));
    ctx.events.on('settingsChanged', () => this.applySettings());
    ctx.events.on('toast', ({ text, ms }) => this.toast(text, ms));
    ctx.events.on('vibrate', ({ pattern }) => this.vibrate(pattern));
    ctx.events.on('impact', ({ strength }) => {
      if (this.state !== 'driving' || strength < CONFIG.ui.vibrateImpactMin) return;
      const now = performance.now();
      if (now - this.lastImpactVib < 140) return;
      this.lastImpactVib = now;
      this.vibrate(Math.round(12 + Math.min(1, strength) * 60));
    });
    // Z07 haptic destruction: pattern by blast radius, scaled by distance, delayed until the shock front arrives
    ctx.events.on('explosion', ({ position, radius }) => this.haptics.blast(position, radius));
    ctx.events.on('planeExplosion', ({ position, radius, kind, replay }) => {
      if (!replay) this.haptics.blast(position, kind === 'nuke' ? Math.max(300, radius) : radius);
    });
    ctx.events.on('damage.hit', ({ input }) => {
      if (input.kind === 'explosion' && !input.legacyEvent) this.haptics.blast(input.position, input.radius);
    });
    ctx.events.on('carReset', () => this.haptics.clear());
    installContextLoss(ctx); // Z07: "Tap to restore" after a WebGL context loss
    ctx.events.on('turbo', ({ on }) => on && this.vibrate(22));
    ctx.events.on('modeChanged', () => this.refreshMode());

    // 'Opacity while moving' replaced the old idle opacity (old default 0.55 → new default 0.3).
    if (Math.abs(ctx.settings.values.controlsOpacity - 0.55) < 1e-6) ctx.settings.set({ controlsOpacity: 0.3 });

    // ── title: any key / gamepad button also starts ──
    window.addEventListener(
      'keydown',
      (e) => {
        if (this.bootHeld || this.state === 'boot') {
          if (!e.repeat && !e.metaKey && !e.altKey && e.key !== 'Tab') this.earlyStart(); // Z12
          if (this.armed) return;
        }
        if (this.state === 'title' && !e.repeat && !e.metaKey && !e.altKey && e.key !== 'Tab') this.startFromTitle();
      },
      true,
    );
    // ── orbit drag on empty canvas while driving ──
    this.bindOrbitDrag(ctx.engine.canvas);
    // ── orientation / visibility ──
    const onResize = () => this.checkRotate();
    window.addEventListener('resize', onResize);
    window.addEventListener('orientationchange', () => window.setTimeout(onResize, 120));
    document.addEventListener('visibilitychange', () => {
      if (document.hidden && this.state === 'driving' && !ctx.agent) ctx.game.pause(); // agent mode keeps running
    });

    // ── recording mode: ?rec, F8 (U01: U is G04's spawn-again), the god menu's ● item, agent "rec on" ──
    this.rec = new RecMode(root);
    if (new URLSearchParams(location.search).has('rec')) this.setRecMode(true);
    window.addEventListener('keydown', (e) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      if (e.code === 'F8' && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        this.setRecMode(!this.rec.on);
      }
    });

    this.applySettings();
    this.refreshTouchMode(true);
    this.applyState(ctx.game.state);
  }

  get recMode(): boolean {
    return !!this.rec?.on;
  }

  setRecMode(on: boolean): void {
    if (!this.rec || on === this.rec.on) return;
    this.rec.set(on);
    this.ctx.quality.setRecording(on); // T1 hook (Z10): no quality steps while someone records the screen
    this.toast(on ? '● Recording mode — F8 to exit' : 'Recording mode off', 1200);
  }

  /** HEALTH-909-b: the loading screen stays up while the game settles its first frames behind it. */
  private bootHeld = false;
  holdBoot(on: boolean): void {
    this.bootHeld = on;
    if (!on && this.state !== 'boot') this.boot?.hide();
    if (!on && this.early && this.state === 'title') this.startFromTitle();
  }

  /** Z12: tapped on the loading screen (armStart): the title is skipped the moment the game is ready. */
  private early = false;
  private armed = false;
  armStart(): void {
    if (this.armed || !this.boot) return;
    this.armed = true;
    this.boot.arm(this.touchMode() || this.isMobile ? 'Tap to start' : 'Click or press any key', () => this.earlyStart());
  }

  private earlyStart(): void {
    if (this.early || !this.armed || (this.state !== 'boot' && !this.bootHeld)) return;
    this.early = true;
    this.boot?.armed('Starting…');
    // what only a real gesture may do happens now, not when the game is ready
    this.startGesture();
    try {
      this.ctx.audio?.unlock();
    } catch {
      /* the first touch in the game unlocks it */
    }
  }

  private startGesture(): void {
    if (this.touchMode() || this.isMobile) {
      if (fullscreenSupported() && !isFullscreen()) toggleFullscreen();
      else lockLandscape();
    }
    if (this.ctx.settings.values.steeringMode === 'tilt' && this.tilt.permission === 'unknown') void this.tilt.request();
  }

  setLoading(progress: number, label: string): void {
    this.boot ??= new BootScreen();
    this.boot.setLoading(progress, label);
  }

  /** Z02: true while the reset / teleport fade (or a registered cover) covers the screen (ctx.tasks: bigger budget). */
  get fadeCovered(): boolean {
    return !!this.fader?.covered || this.covers.size > 0;
  }

  /** Z02-b: the screen is completely covered right now (perf: a stall now is invisible). */
  get fadeFull(): boolean {
    return !!this.fader?.full || this.covers.size > 0;
  }

  /** Z02-b: owners whose own full-screen cover is opaque right now (G02's warp): see holdCover. */
  private readonly covers = new Set<string>();

  /** Z02-b: a feature's own full-screen cover is opaque (on) or gone (off): heavier ctx.tasks budget + perf flags. */
  holdCover(owner: string, on: boolean): void {
    if (on) this.covers.add(owner);
    else this.covers.delete(owner);
  }

  fade(cb: () => void): void {
    if (!this.fader) {
      cb();
      return;
    }
    this.fader.fade(cb);
  }

  showFatal(message: string): void {
    showFatal(message);
  }

  // ─────────────────────────────── UIHost ───────────────────────────────
  touchMode(): boolean {
    return this.forceTouch || this.device === 'touch';
  }

  openSettings(tab?: string): void {
    if (this.state !== 'menu' && this.state !== 'paused') return;
    if (tab) this.settings.showTab(tab);
    this.sub = { kind: 'settings', parent: this.state };
    this.menu.setVisible(false);
    this.pause.setVisible(false);
    this.credits.setVisible(false);
    this.settings.open(() => this.closeSub());
    this.updateScope();
  }

  openCredits(): void {
    if (this.state !== 'menu' && this.state !== 'paused') return;
    this.sub = { kind: 'credits', parent: this.state };
    this.menu.setVisible(false);
    this.pause.setVisible(false);
    this.settings.setVisible(false);
    this.credits.open(() => this.closeSub());
    this.updateScope();
  }

  closeSub(): void {
    this.sub = null;
    this.settings.setVisible(false);
    this.credits.setVisible(false);
    this.menu.setVisible(this.state === 'menu');
    this.pause.setVisible(this.state === 'paused');
    this.updateScope();
  }

  confirm(opts: ConfirmOpts): Promise<boolean> {
    const p = this.dialog.ask(opts);
    this.updateScope();
    return p.finally(() => this.updateScope());
  }

  toast(text: string, ms?: number): void {
    this.toasts?.show(text, ms ?? CONFIG.ui.toastMs);
  }

  vibrate(pattern: number | number[]): void {
    if (!this.ctx.settings.values.vibration) return;
    try {
      navigator.vibrate?.(pattern);
    } catch {
      /* unsupported */
    }
  }

  // ─────────────────────────────── state & settings ───────────────────────────────
  private applyState(to: GameState): void {
    this.state = to;
    this.root.dataset.state = to;
    if (to !== 'boot' && !this.bootHeld) this.boot?.hide();
    if (this.sub && this.sub.parent !== to) {
      this.sub = null;
      this.settings.setVisible(false);
      this.credits.setVisible(false);
    }
    if (this.dialog.open && to !== 'menu' && to !== 'paused') this.dialog.back();
    this.title.setVisible(to === 'title');
    this.menu.setVisible(to === 'menu' && !this.sub);
    this.pause.setVisible(to === 'paused' && !this.sub);
    this.hud.setVisible(to === 'driving');
    this.topbar.setVisible(to === 'driving');
    this.refreshLayers();
    this.dragId = null;
    this.refreshTouchMode(true);
    this.checkRotate();
    this.updateScope();
  }

  private updateScope(): void {
    let s: Screen | null = null;
    if (this.dialog.open) s = this.dialog;
    else if (this.sub) s = this.sub.kind === 'settings' ? this.settings : this.credits;
    else if (this.state === 'menu') s = this.menu;
    else if (this.state === 'paused') s = this.pause;
    this.nav.setScope(s);
  }

  private applySettings(): void {
    const s = this.ctx.settings.values;
    this.root.style.setProperty('--cs', String(s.controlsScale));
    this.root.style.setProperty('--co', String(s.controlsOpacity));
    this.root.classList.toggle('lefty', s.leftHanded);
    // U03: HUD density (rec mode keeps priority: rec.css / the U03 rules skip #ui-root.rec)
    for (const d of ['full', 'minimal', 'clean'] as const) this.root.classList.toggle(`hud-${d}`, s.hudDensity === d);
    this.touch.applyMode();
    this.flightCtl.el.classList.toggle('lefty', s.leftHanded);
  }

  /** Track the active input device; show touch controls only for touch play. */
  private refreshTouchMode(force = false): void {
    const ld = this.ctx.input.lastDevice;
    if (ld !== this.seenInputDevice) {
      this.seenInputDevice = ld;
      this.device = ld;
    }
    const on = this.touchMode();
    if (on !== this.touchOn || force) {
      this.touchOn = on;
      this.root.classList.toggle('is-touch', on);
    }
    this.refreshLayers();
  }

  private checkRotate(): void {
    const portrait = window.innerHeight > window.innerWidth * 1.08;
    const show = portrait && (this.isMobile || this.device === 'touch') && this.state !== 'boot';
    this.rotate.set(show);
    if (show && this.state === 'driving') this.ctx.game.pause();
    this.refreshLayers();
  }

  private onRotateTap(): void {
    if (fullscreenSupported() && !isFullscreen()) toggleFullscreen();
    else lockLandscape();
  }

  private startFromTitle(): void {
    if (this.state !== 'title') return;
    const { ctx } = this;
    if (!this.early) this.startGesture();
    this.early = false;
    try {
      ctx.audio?.ui?.('confirm');
    } catch {
      /* audio not ready */
    }
    ctx.game.titleDone();
  }

  private bindOrbitDrag(cv: HTMLCanvasElement): void {
    cv.addEventListener('pointerdown', (e) => {
      this.tapStart(e); // U03: a tap on the empty screen shows the HUD (a drag stays the camera)
      if (this.state !== 'driving' || this.dragId !== null) return;
      // U01: left / right drag orbit unless a live action of this mode owns that button (armed: LMB fires, RMB aims);
      // the middle button always orbits
      if (e.pointerType === 'mouse' && e.button > 2) return;
      if (e.pointerType === 'mouse' && e.button !== 1 && this.ctx.input.mouseClaimed(e.button)) return;
      if (e.pointerType === 'mouse' && e.button === 1) e.preventDefault(); // no autoscroll
      this.dragId = e.pointerId;
      this.dragX = e.clientX;
      this.dragY = e.clientY;
      try {
        cv.setPointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
    });
    cv.addEventListener('pointermove', (e) => {
      if (e.pointerId !== this.dragId) return;
      const dx = e.clientX - this.dragX;
      const dy = e.clientY - this.dragY;
      this.dragX = e.clientX;
      this.dragY = e.clientY;
      if ((dx || dy) && this.state === 'driving') {
        const k = CONFIG.ui.orbitDragScale;
        this.ctx.cameraRig.orbitDrag?.(dx * k, dy * k);
      }
    });
    const end = (e: PointerEvent) => {
      if (e.pointerId === this.dragId) this.dragId = null;
    };
    cv.addEventListener('pointerup', end);
    cv.addEventListener('pointercancel', end);
    cv.addEventListener('lostpointercapture', end);
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  update(dt: number): void {
    if (!this.inited) return;
    this.haptics.update();
    const st = this.state;
    this.refreshTouchMode();
    this.refreshMode();
    this.refreshMoving();
    this.rotateT -= dt;
    if (this.rotateT <= 0) {
      this.rotateT = 0.5;
      this.checkRotate();
    }
    this.nav.update(dt);
    if (st === 'title') this.pollTitlePad();
    if (st === 'driving') {
      this.refreshLayers();
      this.hud.update(dt);
      this.topbar.update(dt);
      this.touch.update(dt);
      this.flightHud.update(dt);
      this.flightCtl.update(dt);
      this.walkCtl.update();
      this.stunts.update();
    } else if (st === 'paused') {
      // The nav Map screen can open from the pause menu: get out of its way while it is up.
      const mapOpen = !!this.ctx.nav?.mapOpen;
      this.pause.el.classList.toggle('under-map', mapOpen);
    }
    this.slots.update(dt, st === 'driving' && !this.rotate?.shown, this.ctx.game.mode, this.touchOn);
    this.cine.update(dt, st === 'driving');
    this.card.update(dt, this.ctx.game.mode, st === 'driving');
    this.updateHudIdle(dt);
    this.hud.updateFps(dt);
    this.rec.update(dt);
    this.debugPanel?.update(dt);
  }

  // ─────────────────────────────── U03: auto-fade ───────────────────────────────
  /** Inputs that ask for the HUD. Driving itself (steering, pedals, sticks, movement keys) does not. */
  private bindHudWake(root: HTMLElement): void {
    window.addEventListener(
      'keydown',
      (e) => {
        if (e.repeat || DRIVE_KEYS.has(e.code)) return;
        this.wake(true);
      },
      true,
    );
    root.addEventListener(
      'pointerdown',
      (e) => {
        const t = e.target as Element | null;
        if (!t || typeof t.closest !== 'function') return;
        if (t.closest(DRIVE_SURFACES)) return;
        if (t.closest('button, [role="button"], .hs-btn, .tb-btn')) this.wake(true);
        else this.tapStart(e); // the walk / look surfaces = empty screen
      },
      true,
    );
    window.addEventListener(
      'pointerup',
      (e) => {
        if (e.pointerId !== this.tapId) return;
        this.tapId = -1;
        const dx = e.clientX - this.tapX;
        const dy = e.clientY - this.tapY;
        if (dx * dx + dy * dy < 144 && performance.now() - this.tapAt < 450) this.wake(true);
      },
      true,
    );
  }

  private tapStart(e: PointerEvent): void {
    this.tapId = e.pointerId;
    this.tapX = e.clientX;
    this.tapY = e.clientY;
    this.tapAt = performance.now();
  }

  /** Per frame: `#ui-root.hud-idle` (minimal / clean: extras melt, essentials at --co), `.hud-reveal` (3 s after a
   * tap / key / pad button: everything back, even under the letterbox), `.hud-peek` (pad View held: the full HUD). */
  private updateHudIdle(realDt: number): void {
    const { ctx } = this;
    const H = CONFIG.ui.hud;
    const input = ctx.input;
    if (input.padPresses !== this.padPressSeen) {
      this.padPressSeen = input.padPresses;
      this.wake(true);
    }
    const view = input.padViewHeld;
    if (view !== this.viewPeek) {
      this.viewPeek = view;
      this.root.classList.toggle('hud-peek', view);
    }
    if (view) this.idleT = 0;
    else this.idleT += realDt;
    if (this.revealT > 0) this.revealT -= realDt;
    const revealed = this.revealT > 0 && this.state === 'driving';
    if (revealed !== this.revealed) {
      this.revealed = revealed;
      this.root.classList.toggle('hud-reveal', revealed);
    }
    this.fastT -= realDt;
    if (this.fastT <= 0) {
      this.fastT = 0.25;
      this.fast = this.state === 'driving' && this.isFast(H.fadeKmh);
    }
    const idle = ctx.settings.values.hudDensity !== 'full' && this.fast && !revealed && this.idleT >= H.idleAfterS;
    if (idle !== this.idle) {
      this.idle = idle;
      this.root.classList.toggle('hud-idle', idle);
    }
  }

  /** Fast, airborne or flying (4 Hz): the moments the HUD should melt away. */
  private isFast(kmh: number): boolean {
    const { ctx } = this;
    const mode = ctx.game.mode;
    if (mode === 'plane') {
      if (ctx.walker?.active) return false;
      const ps = ctx.planes?.state;
      return !!ps && (!ps.onGround || ps.airspeedKmh > kmh);
    }
    if (mode === 'car') {
      const s = ctx.vehicle.state;
      return !s.exploded && (Math.abs(s.speedKmh || 0) > kmh || !!s.airborne);
    }
    const a = ctx.control?.active;
    if (!a) return false;
    try {
      a.handoff(this.ho);
    } catch {
      return false;
    }
    const v = this.ho.velocity;
    return !this.ho.grounded || (v.x * v.x + v.y * v.y + v.z * v.z) * 12.96 > kmh * kmh;
  }

  /** U03: core mode cards (the car keeps its speedo; the plane gets airspeed + height above ground + throttle). */
  private installCoreModeCards(): void {
    const { ctx } = this;
    const d: ModeCardData = { big: '0', unit: 'KM/H', line: '', meter: 0 };
    let lastAgl = NaN;
    this.card.set('plane', () => {
      const p = ctx.planes;
      const ps = p?.state;
      if (!ps || p.crashed || ctx.walker?.active || p.inCockpitSequence) return null;
      const mph = ctx.settings.values.units === 'mph';
      d.big = String(Math.round(ps.airspeedKmh * (mph ? 0.621371 : 1)));
      d.unit = mph ? 'MPH' : 'KM/H';
      const agl = Math.max(0, ps.altitudeAgl);
      const q = agl < 1000 ? Math.round(agl / 5) * 5 : Math.round(agl / 100) * 100;
      if (q !== lastAgl) {
        lastAgl = q;
        d.line = q < 1000 ? `▲ ${q} M` : `▲ ${(q / 1000).toFixed(1)} KM`;
      }
      d.meter = ps.throttle;
      return d;
    });
  }

  /** Which control/HUD layers are up: car vs plane, touch vs desktop, crash/cockpit sequence, portrait. */
  private refreshLayers(): void {
    const driving = this.state === 'driving';
    const plane = driving && this.ctx.game.mode === 'plane';
    const car = driving && this.ctx.game.mode === 'car'; // part 4 modes bring their own controls
    const touch = this.touchOn && !this.rotate?.shown;
    const planes = this.ctx.planes;
    this.touch.setVisible(car && touch);
    // the replay bar lives in the flight HUD: up during any replay (one started from the control room in the car too)
    this.flightHud.setVisible(plane || (driving && !!this.ctx.replay?.active));
    const mode = this.ctx.game.mode;
    const walking = (plane || (driving && mode === 'foot')) && !!this.ctx.walker?.active; // part 4: become foot
    // U01: hero / truck / ship… without their own controls get the walk layer's move stick + look surface
    const generic = driving && mode !== 'car' && mode !== 'plane' && mode !== 'foot' && !this.noStick.has(mode);
    const replay = !!this.ctx.replay?.active;
    this.flightCtl.setVisible(plane && touch && !planes?.crashed && !planes?.inCockpitSequence && !walking && !replay);
    this.walkCtl.setVisible((walking || generic) && !replay);
    this.root.classList.toggle('replaying', replay);
    this.stunts.setVisible(car);
  }

  private refreshMode(): void {
    const mode = this.ctx.game.mode;
    if (this.root.dataset.mode !== mode) {
      this.root.dataset.mode = mode; // #ui-root[data-mode] lets CSS show per-mode layers
      this.touch.releaseAll();
    }
    const plane = mode === 'plane';
    if (plane === this.planeMode) return;
    this.planeMode = plane;
    this.root.classList.toggle('mode-plane', plane);
    this.touch.releaseAll();
    this.flightCtl.releaseAll();
  }

  /** Controls are fully opaque when (nearly) stopped and fade to settings.controlsOpacity while moving. */
  private refreshMoving(): void {
    const { ctx } = this;
    let kmh = 0;
    if (this.state === 'driving') {
      if (ctx.game.mode === 'plane') kmh = ctx.planes?.state?.groundSpeedKmh ?? ctx.planes?.state?.airspeedKmh ?? 0;
      else kmh = ctx.vehicle.state.speedKmh || 0;
    }
    const on = CONFIG.ui.fadeMovingKmh;
    const moving = this.moving ? kmh > on * 0.6 : kmh > on;
    if (moving !== this.moving) {
      this.moving = moving;
      this.root.classList.toggle('moving', moving);
    }
    // Gas/brake (car) or stick (plane) held → the explode button may fade; released → solid at once.
    const st = ctx.input.state;
    const t = ctx.input.touch;
    const pedaling =
      this.state === 'driving' &&
      (ctx.game.mode === 'plane'
        ? Math.abs(st.pitch) > 0.05 || Math.abs(st.roll) > 0.05 || Math.abs(t.pitch) > 0.05 || Math.abs(t.roll) > 0.05
        : st.throttle > 0.05 || st.brake > 0.05 || t.throttle > 0.05 || t.brake > 0.05 || t.turbo);
    if (pedaling !== this.pedaling) {
      this.pedaling = pedaling;
      this.root.classList.toggle('pedaling', pedaling);
    }
  }

  private pollTitlePad(): void {
    const pads = navigator.getGamepads?.() ?? [];
    let any = false;
    for (const g of pads) if (g && g.connected && g.buttons.some((b) => b.pressed)) any = true;
    if (any && !this.padHeld) this.startFromTitle();
    this.padHeld = any;
  }
}

/** U03: driving keys don't wake the HUD (holding the gas at 200 km/h is not asking for buttons). */
const DRIVE_KEYS: ReadonlySet<string> = new Set([
  'KeyW', 'KeyA', 'KeyS', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'ShiftLeft', 'ShiftRight', 'Space', 'ControlLeft',
]);
/** U03: touch surfaces that drive (steering, pedals, sticks, throttle): touching them does not wake the HUD. */
const DRIVE_SURFACES = '.steer-zone, .pedals, .fs-zone, .fc-right, .wk-zone';

function lockLandscape(): void {
  try {
    const o = screen.orientation as ScreenOrientation & { lock?: (o: string) => Promise<void> };
    o?.lock?.('landscape').catch(() => {});
  } catch {
    /* unsupported */
  }
}
