import * as THREE from 'three';
import { Director, type DirectorApi, type DirectorFollow, type DirectorFreq, type DirectorMode, type DirectorOffer, type DirectorRequest } from '../../camera/director/Director';
import { groundAt, SHOT_KINDS, type ShotKind } from '../../camera/director/Shots';
import { PAD } from '../../core/padMap';
import type { FeatureSave } from '../../core/Save';
import type { GameContext, HudButtonHandle } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { registry } from '../../game/registry';
import { DirectorChip, type DirectorControls } from './Chip';
import { DIRECTOR } from './config';
import { DirectorOverlay } from './Overlay';
import { DirectorSound } from './Sound';

const ACTION = 'director.toggle';

interface DirectorSave extends Record<string, unknown> {
  mode: DirectorMode;
  lastOn: 'on' | 'auto';
  freq: DirectorFreq;
  slowmo: boolean;
}

const MODES: readonly DirectorMode[] = ['off', 'on', 'auto'];
const FREQS: readonly DirectorFreq[] = ['low', 'normal', 'high'];
const ALIAS: Record<string, ShotKind> = {
  anticipation: 'anticipation', anticipate: 'anticipation', ant: 'anticipation', wait: 'anticipation',
  track: 'track', low: 'track', side: 'track', tracking: 'track',
  orbit: 'orbit', spin: 'orbit',
  flyby: 'flyby', fly: 'flyby', pass: 'flyby',
  wide: 'wide', establishing: 'wide',
  top: 'top', down: 'top', overhead: 'top', drone: 'top',
  witness: 'witness', phone: 'witness', bystander: 'witness',
};

/**
 * F03 · Director camera feature (T2): O / pad DIRECTOR / the 🎬 chip, persisted settings, the overlays and the gca
 * commands around the camera-side Director (src/camera/director). Slot postCamera, last in it (order 100): the
 * director composes its shot over whatever drove the camera this frame (rig, walker, missiles, heroes…).
 */
export class DirectorFeature implements FeatureSystem, DirectorApi, DirectorControls {
  readonly name = 'director';
  readonly core: Director;
  private readonly overlay: DirectorOverlay;
  private readonly sound: DirectorSound;
  private readonly chip: DirectorChip;
  private readonly settings: FeatureSave<DirectorSave>;
  private domCleanup: (() => void)[] = [];

  constructor(private readonly ctx: GameContext) {
    ctx.input.registerAction(ACTION, { label: 'Director camera (off / on / auto replay)', keys: ['KeyO'], pad: ['DIRECTOR'], touch: 'chip', modes: 'all' });
    this.settings = ctx.save.feature<DirectorSave>('director', { mode: 'on', lastOn: 'on', freq: 'normal', slowmo: true });
    const s = this.settings.data;
    this.core = new Director(ctx, DIRECTOR);
    this.core.mode = MODES.includes(s.mode) ? s.mode : 'on';
    this.core.freq = FREQS.includes(s.freq) ? s.freq : 'normal';
    this.core.slowmo = s.slowmo !== false;
    this.overlay = new DirectorOverlay(ctx, DIRECTOR);
    this.sound = new DirectorSound(ctx);
    const ov = this.overlay;
    const snd = this.sound;
    let lastShot: ShotKind | null = null;
    this.core.view = {
      cinematic: (on, instant) => ov.cinematic(on, instant),
      shot: (k) => {
        if (k && lastShot) snd.cut();
        lastShot = k;
        ov.shot(k);
      },
      lensHit: () => ov.lensHit(),
      take: (n, kind, note) => {
        ov.take(n, note ? `${takeTitle(kind)} · ${note}` : takeTitle(kind));
        snd.slate();
      },
      impact: () => snd.impact(),
      // W04 giants: WATCH IT FALL / LAND on the same context button as G03's ghost planes
      offer: (o, id) => this.offer(o, id),
    };
    this.chip = new DirectorChip(ctx, this, DIRECTOR.longPressMs);
    // G03: a take on offer (WATCH IT your abandoned plane): bottom-centre context button; O / pad DIRECTOR run it
    this.offerBtn = ctx.ui.addButton({
      id: 'director.offer', slot: 'context', label: 'WATCH IT', icon: '👁', modes: 'all', priority: 30, action: ACTION,
      visible: () => this.offerLive() !== null && (!this.core.shot || this.offered?.overShot === true),
    });
    ctx.director = this;
  }

  // ─────────────────────────────── G03 offers (WATCH IT) ───────────────────────────────
  private offered: DirectorOffer | null = null;
  private offerUntil = 0;
  private offerLabel = '';
  private offerBtn: HudButtonHandle | null = null;

  /** The live offer (null when none / expired / a shot is running). */
  private offerLive(): DirectorOffer | null {
    const o = this.offered;
    if (!o) return null;
    if (performance.now() > this.offerUntil) {
      this.offered = null;
      return null;
    }
    return o;
  }

  offer(o: DirectorOffer | null, id?: string): void {
    if (!o) {
      if (!id || this.offered?.id === id) this.offered = null;
      return;
    }
    const was = this.offerLive() !== null;
    this.offered = o;
    this.offerUntil = performance.now() + Math.max(0.5, o.seconds) * 1000;
    if (this.offerLabel !== o.label + o.icon) {
      this.offerLabel = o.label + o.icon;
      this.offerBtn?.setLabel(o.label);
      this.offerBtn?.setIcon(o.icon);
    }
    if (!was) this.offerBtn?.flash();
  }

  /** Run the live offer (O / pad DIRECTOR / the button). True when there was one. */
  private runOffer(): boolean {
    const o = this.offerLive();
    if (!o || (this.core.shot && !o.overShot)) return false;
    this.offered = null;
    let r: string;
    try {
      r = o.run();
    } catch (err) {
      r = `error: ${(err as Error)?.message ?? err}`;
    }
    if (r.startsWith('error')) this.ctx.events.emit('toast', { text: `🎬 ${r.slice(7)}`, ms: 1600 });
    return true;
  }

  /** T2-N12: the lens crack + dirt overlay (shrapnel cam impacts). */
  lensCrack(): void {
    this.overlay.lensHit();
  }

  follow(f: DirectorFollow): string {
    this.offered = null;
    return this.core.follow(f);
  }

  // ─────────────────────────────── lifecycle ───────────────────────────────
  init(): void {
    this.overlay.init();
    this.chip.init();
    this.core.init();
    // On foot, C toggles the walker's view instead of reaching the rig: it still hands the camera back.
    const key = (e: KeyboardEvent) => {
      if (e.code !== 'KeyC' || e.repeat || !this.core.shot || !this.ctx.walker.active) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      this.core.cancel('user');
    };
    window.addEventListener('keydown', key);
    this.domCleanup.push(() => window.removeEventListener('keydown', key));
  }

  update(_dt: number): void {
    if (this.ctx.input.pressed(ACTION) && !this.runOffer()) this.cycle();
    if (this.core.shot && this.ctx.walker.active) {
      if (this.footLook()) this.core.cancel('user');
    } else this.padLive = false;
    this.core.update();
  }

  /** On foot the rig never sees the look input: the right stick or the pad's camera button take the camera back. */
  private padPrev = 0;
  private padLive = false;
  private footLook(): boolean {
    const st = this.ctx.input.state;
    if (Math.abs(st.lookX ?? 0) > 0.55 || Math.abs(st.lookY ?? 0) > 0.55) return true;
    let gp: Gamepad | null = null;
    try {
      for (const g of navigator.getGamepads?.() ?? []) if (g?.connected) {
        gp = g;
        break;
      }
    } catch {
      return false;
    }
    if (!gp) return false;
    // CAM (R3) and the walk camera edge (Y) — U01 finalizes the pad map
    const now = (gp.buttons[PAD.CAM]?.pressed ? 1 : 0) | (gp.buttons[3]?.pressed ? 2 : 0);
    if (!this.padLive) {
      // first look of this shot: a button already held is not a press
      this.padLive = true;
      this.padPrev = now;
      return false;
    }
    const edge = now & ~this.padPrev;
    this.padPrev = now;
    return edge !== 0;
  }

  uiUpdate(realDt: number): void {
    // pause / menus / a replay (the sim stops, so update() would not notice): cut back at once
    if (this.core.shot && (this.ctx.game.state !== 'driving' || this.ctx.replay.active)) this.core.cancel('state');
    if (this.ctx.game.state !== 'driving') this.chip.closeSheet();
    this.overlay.update(realDt);
    this.chip.update(realDt);
  }

  dispose(): void {
    for (const d of this.domCleanup) d();
    this.domCleanup = [];
    this.core.dispose();
    this.overlay.dispose();
    this.chip.dispose();
    if (this.ctx.director === this) this.ctx.director = undefined;
  }

  // ─────────────────────────────── DirectorApi / chip ───────────────────────────────
  get on(): boolean {
    return this.core.on;
  }
  get mode(): DirectorMode {
    return this.core.mode;
  }
  get freq(): DirectorFreq {
    return this.core.freq;
  }
  get slowmo(): boolean {
    return this.core.slowmo;
  }
  get shot(): ShotKind | null {
    return this.core.shot;
  }

  request(o: DirectorRequest): boolean {
    return this.core.request(o);
  }

  cancel(): void {
    this.core.cancel('user');
  }

  /** U02 slice C: a tapped map ring = a cut there (wide for big blasts, orbit otherwise), director on or off. */
  cut(at: THREE.Vector3, o: { radius?: number; seconds?: number; kind?: ShotKind } = {}): string {
    const r = o.radius ?? 20;
    return this.core.force(o.kind ?? (r > 90 ? 'wide' : 'orbit'), at, o.seconds ?? 5, r);
  }

  /** T2-N06: storyboard playback holds the automatic take-overs off (saved mode untouched). */
  suspend(owner: string, on: boolean): void {
    this.core.suspend(owner, on);
  }

  /** T2-N06: a forced shot (storyboard beats). */
  take(kind: ShotKind | null, at: THREE.Vector3 | null, seconds: number, radius?: number): string {
    // a lens waiting at a point (a meteor's impact spot): the watch take, impact slow-mo + cut when it hits
    if (kind === 'anticipation' && at) return this.core.watch(at, seconds, radius);
    return this.core.force(kind, at, seconds, radius);
  }

  /** O / pad DIRECTOR: off → on → on + quick replay → off. */
  cycle(): void {
    const next = this.core.mode === 'off' ? 'on' : this.core.mode === 'on' ? 'auto' : 'off';
    this.setMode(next, true);
  }

  /** The 🎬 chip: off ⇄ the last on-mode. */
  toggle(): void {
    this.setMode(this.core.mode === 'off' ? this.settings.data.lastOn : 'off', true);
  }

  setMode(m: DirectorMode, toast = false): void {
    this.core.setMode(m);
    this.settings.update((d) => {
      d.mode = m;
      if (m !== 'off') d.lastOn = m;
    });
    this.chip.flash();
    if (toast) {
      const text = m === 'off' ? '🎬 Director off · your camera stays yours' : m === 'auto' ? '🎬 Director on · + a second angle after each shot' : '🎬 Director on · it films the big moments';
      this.ctx.events.emit('toast', { text, ms: 1500 });
    }
  }

  setFreq(f: DirectorFreq): void {
    this.core.freq = f;
    this.settings.update((d) => (d.freq = f));
  }

  setSlowmo(on: boolean): void {
    this.core.slowmo = on;
    this.settings.update((d) => (d.slowmo = on));
  }

  // ─────────────────────────────── gca ───────────────────────────────
  json(): Record<string, unknown> {
    const c = this.core;
    return {
      on: c.on,
      mode: c.mode,
      freq: c.freq,
      shot: c.shot,
      phase: c.phaseName,
      t: +c.shotTime.toFixed(2),
      subject: c.shot ? c.subjectName : null,
      moment: c.sequenceKind || null,
      slowmo: c.slowmo,
      slowActive: c.slowActive,
      takeovers: c.takeovers,
      score: +c.lastScore.toFixed(2),
      giant: c.giantJson(),
    };
  }

  bookmark(): string {
    const c = this.core;
    if (c.mode === 'on' && c.freq === 'normal') return '';
    return `director ${c.mode}${c.freq !== 'normal' ? `; director freq ${c.freq}` : ''}`;
  }

  status(): string {
    const c = this.core;
    const shot = c.shot ? ` · filming: ${c.shot} (${c.sequenceKind}, ${c.shotTime.toFixed(1)} s)` : '';
    return `director ${c.mode} · frequency ${c.freq} (takes over at score ≥ ${c.threshold().toFixed(1)}) · impact slow-mo ${c.slowmo ? 'on' : 'off'} · ${c.takeovers} take-overs${shot}`;
  }

  cmd(args: string[]): string {
    const a0 = args[0] ?? '';
    if (!a0 || a0 === 'status' || a0 === 'state') return this.status();
    if (a0 === 'on' || a0 === 'off' || a0 === 'auto') {
      this.setMode(a0);
      return a0 === 'off'
        ? 'director off: your camera is never taken over (forced shots still work)'
        : `director ${a0}: big moments near you get filmed${a0 === 'auto' ? ' + a second angle after each shot' : ''}`;
    }
    if (a0 === 'freq' || a0 === 'frequency' || FREQS.includes(a0 as DirectorFreq)) {
      const f = (a0 === 'freq' || a0 === 'frequency' ? args[1] : a0) as DirectorFreq;
      if (!FREQS.includes(f)) return 'error: director freq low|normal|high';
      this.setFreq(f);
      return `director frequency ${f} (takes over at score ≥ ${this.core.threshold().toFixed(1)})`;
    }
    if (a0 === 'slowmo' || a0 === 'slow') {
      const on = args[1] === 'on' ? true : args[1] === 'off' ? false : !this.core.slowmo;
      this.setSlowmo(on);
      return `director impact slow-mo ${on ? 'on' : 'off'}`;
    }
    if (a0 === 'cancel' || a0 === 'stop' || a0 === 'cut' || a0 === 'home') {
      const had = !!this.core.shot;
      this.core.cancel('user');
      return had ? 'director: camera handed back' : 'director: no shot running';
    }
    if (a0 === 'shot' || a0 === 'film') return this.cmdShot(args.slice(1));
    if (a0 === 'watch') {
      // `director watch giant …`: a falling one gets the giant sequence, a standing one is framed like any place
      if ((args[1] === 'giant' || args[1] === 'titan') && this.core.giantJson()) return this.giant(args[2] ?? null);
      return this.cmdWatch(args.slice(1));
    }
    if (a0 === 'giant' || a0 === 'titan' || a0 === 'timber') return this.giant(args[1] ?? null);
    if (ALIAS[a0]) return this.cmdShot(args);
    return 'error: director on|off|auto · director freq low|normal|high · director slowmo on|off · director shot <kind> [at <where>] [for S] · director watch <where> [for S] · director giant [id] · director cancel';
  }

  /** director giant [id | nearest]: film a falling giant now (W04: `giant fell …` drops one). */
  giant(id: string | null): string {
    this.offered = null;
    return this.core.watchGiant(id && id !== 'nearest' ? id : null);
  }

  /** God menu "Film this now": the best shot on what's happening (errors become a toast). */
  filmNow(): void {
    const r = this.cmdShot([]);
    if (r.startsWith('error')) this.ctx.events.emit('toast', { text: `🎬 ${r.slice(7)}`, ms: 1600 });
  }

  /** director shot [kind] [at <where>] [for S]  (also `cam director …`). */
  cmdShot(args: string[]): string {
    // "the best shot on what's happening": a giant coming down beats everything
    if (!args.length && this.core.giantJson()?.landed === false) return this.giant(null);
    const { forS, rest } = splitFor(args);
    let kind: ShotKind | null = null;
    let i = 0;
    if (rest[0] && ALIAS[rest[0]]) kind = ALIAS[rest[i++]];
    else if (rest[0] && rest[0] !== 'at') return `error: unknown shot "${rest[0]}" (${SHOT_KINDS.join(' | ')})`;
    let at: THREE.Vector3 | null = null;
    if (rest[i] === 'at') {
      const w = this.where(rest.slice(i + 1));
      if (typeof w === 'string') return w;
      at = w;
    }
    return this.core.force(kind, at, forS);
  }

  /** director watch <where> [for S] */
  cmdWatch(args: string[]): string {
    const { forS, rest } = splitFor(args);
    const words = rest[0] === 'at' ? rest.slice(1) : rest;
    const w = this.where(words.length ? words : ['ahead', '80']);
    if (typeof w === 'string') return w;
    return this.core.watch(w, forS > 0 ? forS : 8);
  }

  /** `cam` (override, old syntax kept): cam [next|chase|hood|orbit|cockpit|wing] · cam director [kind] [at …] [for S]. */
  cmdCam(args: string[]): string {
    const { ctx } = this;
    const name = args[0];
    if (name === 'director' || name === 'dir') return this.cmdShot(args.slice(1));
    if (this.core.shot) this.core.cancel('user'); // any other camera command takes the camera back first
    // FR-0016: `camera frame jets …`; any other camera command ends that shot
    if (name === 'frame') return ctx.features.skyframe?.command(args.slice(1)) ?? 'error: the framing camera is off';
    ctx.features.skyframe?.stop();
    // T7 hook (SH02): at a ship's helm the ship's own views answer (chase / bridge / bow / orbit / top)
    const sv = ctx.ships?.camView?.(name ?? 'next');
    if (sv) return sv;
    const rig = ctx.cameraRig;
    if (!name || name === 'next') {
      if (ctx.replay.active) ctx.replay.nextCam();
      else rig.cycleMode();
      return `camera → ${rig.view ?? rig.mode}`;
    }
    for (let k = 0; k < 6; k++) {
      if ((rig.view ?? rig.mode) === name) return `camera ${name}`;
      rig.cycleMode();
    }
    return (rig.view ?? rig.mode) === name ? `camera ${name}` : `error: no "${name}" camera here (now ${rig.view ?? rig.mode})`;
  }

  /**
   * A point to film (LOCAL): "X Z" absolute · "ahead N" · "me" · "last" (the last big moment) · "target" (your homing
   * target) · any `target` word of the agent (wizard, concert, city…) · a place / tower / map POI id or name.
   */
  private where(words: string[]): THREE.Vector3 | string {
    const { ctx } = this;
    const o = ctx.origin.offset;
    const out = new THREE.Vector3();
    const q = words.join(' ').trim();
    if (!q) return 'error: at <X Z | ahead N | me | last | place>';
    const n0 = parseFloat(words[0] ?? '');
    const n1 = parseFloat(words[1] ?? '');
    const topAt = (ax: number, az: number) => {
      const lx = ax - o.x;
      const lz = az - o.z;
      const top = ctx.commands.aimAt(ax, az); // T1 hook (ASK-T4-mxpvz9dg): towers, then registered aim providers
      return out.set(lx, top !== null && Number.isFinite(top) ? top : groundAt(ctx, lx, lz), lz);
    };
    if (Number.isFinite(n0) && Number.isFinite(n1)) return topAt(n0, n1);
    if (words[0] === 'ahead' || words[0] === 'front') {
      const d = Number.isFinite(n1) ? n1 : 80;
      const f = this.core.playerFocus;
      const fw = new THREE.Vector3();
      if (ctx.game.mode === 'car' && ctx.vehicle.active) fw.copy(ctx.vehicle.state.forward);
      else ctx.engine.camera.getWorldDirection(fw);
      fw.y = 0;
      if (fw.lengthSq() < 1e-6) fw.set(0, 0, 1);
      fw.normalize();
      out.copy(f).addScaledVector(fw, d);
      out.y = groundAt(ctx, out.x, out.z);
      return out;
    }
    if (q === 'me' || q === 'here' || q === 'you' || q === 'player') return out.copy(this.core.playerFocus);
    // the agent's own target vocabulary (wizard, concert, stage, crowd, city, beach, airport, places…)
    // T1 hook (ASK-T2-mxpsobl1): ICommands.findTarget is public and typed (also resolves registered places and towers)
    try {
      const t = ctx.commands.findTarget(words);
      if (t && Number.isFinite(t.x) && Number.isFinite(t.z)) return topAt(t.x, t.z);
    } catch {
      /* fall through */
    }
    const places = registry.placesCached(ctx); // ASK-T1-mxr3fr7a: findTarget already tried; no second cold full sweep
    const pl = places.find((p) => p.id === q) ?? places.find((p) => p.id.endsWith('.' + q)) ?? places.find((p) => p.name.toLowerCase().includes(q));
    if (pl) return topAt(pl.ax, pl.az);
    const tw = ctx.towers?.pois.find((p) => p.id === q || p.name.toLowerCase().includes(q));
    if (tw) return topAt(tw.pose.position.x + o.x, tw.pose.position.z + o.z);
    const poi = ctx.nav.pois.find((p) => p.id === q) ?? ctx.nav.pois.find((p) => p.name.toLowerCase().includes(q));
    if (poi) return out.copy(poi.pose.position);
    return `error: no place "${q}" (X Z · ahead N · me · a place: "places" lists them)`;
  }
}

const TITLES: Record<string, string> = {
  jump: 'MEGA JUMP', homing: 'INCOMING', explosion: 'EXPLOSION', blast: 'BLAST', planeImpact: 'PLANE CRASH',
  planeExplosion: 'PLANE DOWN', meteor: 'METEOR', impact: 'IMPACT', crashLanding: 'BAD LANDING', watch: 'STANDING BY',
  chaos: 'CHAOS', request: 'ACTION', giant: 'TIMBER!', 'giant.land': 'GIANT DOWN', 'giant.hit': 'SHATTERED',
};

/** The slate's name for a moment kind. */
function takeTitle(kind: string): string {
  if (TITLES[kind]) return TITLES[kind];
  if (kind.startsWith('shot.')) return "DIRECTOR'S CHOICE";
  if (kind.startsWith('moment.')) return kind.slice(7).toUpperCase() || 'BIG MOMENT';
  return kind.toUpperCase();
}

/** Split "… for S" off a command's words. */
function splitFor(args: string[]): { forS: number; rest: string[] } {
  const i = args.indexOf('for');
  if (i < 0) return { forS: -1, rest: args };
  const s = parseFloat(args[i + 1] ?? '');
  return { forS: Number.isFinite(s) && s > 0 ? s : -1, rest: [...args.slice(0, i), ...args.slice(i + 2)] };
}
