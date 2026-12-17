import * as THREE from 'three';
import type { CameraOverride, CameraOverridePose, GameContext, HudButtonHandle } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { registry } from '../../game/registry';
import { isMobileDevice } from '../../core/Quality';
import { len2 } from '../../core/math';
import { reportError } from '../../core/debugOverlay';
import { CamPose } from '../../camera/camMath';
import { makeSubject, Operator, blocked, type FeedSubject, type Framing } from '../../camera/pip/Operator';
import { PipRenderer, type PipView } from '../../camera/pip/PipRenderer';
import { FEEDS } from './config';
import { FeedView } from './View';
import { subscribeTriggers } from './Triggers';

/**
 * T2-N02 · Live feeds. The world keeps exploding when you are not looking: a big moment OFF your screen pops up as a
 * live TV inset (a real second camera, PipRenderer), framed by an Operator; take = the main camera cuts there for 6 s,
 * hold = swap (the feed is your main view, the inset shows you); the very biggest moments get a full-screen BREAKING
 * takeover; the Multicam wall splits the screen 2×2 (you + three live subjects).
 */

export type Corner = 'tl' | 'tr' | 'bl' | 'br';

export interface LiveFeedsApi {
  readonly on: boolean;
  readonly wall: boolean;
  readonly swapped: boolean;
  /** The inset's subject (null when none is up). */
  readonly current: FeedSubject | null;
  setOn(v: boolean): void;
  /** Force an inset on a subject (LOCAL position). */
  show(s: { kind?: string; title?: string; pos: THREE.Vector3; size?: number; sky?: boolean; obj?: THREE.Object3D | null; skyId?: number; life?: number }): string;
  take(): string;
  swap(): string;
  dismiss(): string;
  setWall(on: boolean): string;
  /** Pad DIRECTOR belongs to the feed right now (an inset / take / swap is up). */
  padClaim(): boolean;
}

interface FeedSave {
  on: boolean;
  interrupt: boolean;
  size: number;
  corner: Corner;
  rec: boolean;
}

/** A recent moment (wall ranking, `feeds show last`). LOCAL position, shifted. */
interface Moment {
  kind: string;
  title: string;
  pos: THREE.Vector3;
  /** Magnitude (the trigger's size) and radius (m). */
  size: number;
  radius: number;
  sky: boolean;
  obj: THREE.Object3D | null;
  skyId: number;
  t: number;
  used: boolean;
}

/** Subject size (m) the operator frames for a moment of this magnitude / radius. */
const metres = (mag: number, radius: number) => Math.max(radius * 1.5, mag * 15);

/** An event waiting for its on-screen check (the director may take it first). */
interface Pending {
  live: boolean;
  due: number;
  kind: string;
  title: string;
  pos: THREE.Vector3;
  size: number;
  radius: number;
  sky: boolean;
  obj: THREE.Object3D | null;
  skyId: number;
}

const ACTION_TAKE = 'livefeeds.take';
const ACTION_WALL = 'livefeeds.wall';
const DIRECTOR_ACTION = 'director.toggle';
const OWNER = 'livefeeds';
const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
const WHITE = new THREE.Color(1, 1, 1);
const RED = new THREE.Color(0.95, 0.12, 0.1);

const _m = new THREE.Matrix4();
const _frustum = new THREE.Frustum();
const _sphere = new THREE.Sphere();
const _v = new THREE.Vector3();
const _size = new THREE.Vector2();

const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);
const ease = (t: number) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t));

/** Tap / hold tracker for one action (Quote, pad DIRECTOR). */
class TapHold {
  down = false;
  fired = false;
  constructor(readonly id: string) {}
}

export class LiveFeeds implements FeatureSystem, LiveFeedsApi {
  readonly name = OWNER;
  settings!: { data: FeedSave; update(fn: (d: FeedSave) => void): void };
  readonly pip: PipRenderer;
  readonly view: FeedView;
  private unsubs: (() => void)[] = [];
  private clock = 0;
  private frame = 0;
  /** Clock of the last inset start / end (cooldown). */
  private lastStart = -1e9;
  // ── the inset ──
  private cur: FeedSubject | null = null;
  private readonly subj = makeSubject();
  private readonly op: Operator;
  private readonly cam = new THREE.PerspectiveCamera(30, 16 / 9, 0.5, 4000);
  /** 0..1 slide-in amount, and the direction (+1 in, -1 out). */
  private slide = 0;
  private slideDir = 0;
  /** BREAKING takeover clock (< 0 = none). */
  private breakT = -1;
  // ── take / swap ──
  private mode: 'none' | 'take' | 'swap' = 'none';
  private modeT = 0;
  private flash = 0;
  private readonly home = new CamPose();
  private homeValid = false;
  private readonly homeCam = new THREE.PerspectiveCamera(60, 16 / 9, 0.5, 4000);
  private readonly ovr: CameraOverride;
  private goBtn: HudButtonHandle | null = null;
  // ── input ──
  private readonly keyTH = new TapHold(ACTION_TAKE);
  private readonly padTH = new TapHold(DIRECTOR_ACTION);
  // ── the wall ──
  private wallOn = false;
  private readonly wallSubj: FeedSubject[] = [makeSubject(), makeSubject(), makeSubject()];
  private readonly wallOps: Operator[];
  private readonly wallCams = [new THREE.PerspectiveCamera(), new THREE.PerspectiveCamera(), new THREE.PerspectiveCamera()];
  private wallPickT = 0;
  private wallRR = 0;
  private lowFpsT = 0;
  private fpsAvg = 60;
  // ── triggers ──
  private readonly moments: Moment[] = [];
  private readonly pending: Pending[] = [];
  private readonly focus = new THREE.Vector3();
  private readonly views: PipView[];
  private labelT = 0;
  /** Last pass rendered for the inset (frame number) */
  private lastPass = -1e9;

  constructor(readonly ctx: GameContext) {
    this.pip = new PipRenderer(ctx);
    this.view = new FeedView(ctx, this);
    this.op = new Operator(ctx);
    this.wallOps = [new Operator(ctx), new Operator(ctx), new Operator(ctx)];
    for (let i = 0; i < 8; i++) this.moments.push({ kind: '', title: '', pos: new THREE.Vector3(), size: 0, radius: 0, sky: false, obj: null, skyId: -1, t: -1e9, used: true });
    for (let i = 0; i < 8; i++) this.pending.push({ live: false, due: 0, kind: '', title: '', pos: new THREE.Vector3(), size: 0, radius: 0, sky: false, obj: null, skyId: -1 });
    const mk = (slot: number | 'main', cam: THREE.PerspectiveCamera): PipView => ({
      slot, cam, rect: { x: 0, y: 0, w: 1, h: 1 }, refresh: false, weak: 0, alpha: 1, look: 1, radius: 14, border: 2, color: new THREE.Color(1, 1, 1), flash: 0, far: 2000, scale: 0.75, ready: false,
    });
    this.views = [mk(0, this.cam), mk('main', this.cam), mk(1, this.wallCams[0]), mk(2, this.wallCams[1]), mk(3, this.wallCams[2])];
    const self = this;
    this.ovr = {
      owner: OWNER,
      blendIn: 0,
      blendOut: 0,
      shake: false,
      cancellable: true,
      rawFov: true,
      pose(dt: number, out: CameraOverridePose): boolean {
        return self.overridePose(dt, out);
      },
      onEnd(reason) {
        self.overrideEnded(reason);
      },
    };
    ctx.input.registerAction(ACTION_TAKE, { label: 'Live feed: take it (hold = swap views)', keys: ['Quote'], modes: 'all', kind: 'press' });
    ctx.input.registerAction(ACTION_WALL, { label: 'Multicam wall (2×2 live views)', keys: ['Backslash'], modes: 'all' });
  }

  // ─────────────────────────────── API ───────────────────────────────
  get on(): boolean {
    return this.settings?.data.on !== false;
  }
  get wall(): boolean {
    return this.wallOn;
  }
  get swapped(): boolean {
    return this.mode === 'swap';
  }
  get current(): FeedSubject | null {
    return this.cur;
  }
  get taking(): boolean {
    return this.mode === 'take';
  }
  get breaking(): boolean {
    return this.breakT >= 0;
  }

  setOn(v: boolean): void {
    this.settings.update((d) => (d.on = v));
    if (!v) {
      this.endInset(true);
      if (this.wallOn) this.setWall(false);
    }
  }

  setting<K extends keyof FeedSave>(k: K, v: FeedSave[K]): void {
    this.settings.update((d) => (d[k] = v));
  }

  padClaim(): boolean {
    return (this.cur !== null && this.slideDir >= 0) || this.mode !== 'none';
  }

  // ─────────────────────────────── lifecycle ───────────────────────────────
  init(): void {
    const ctx = this.ctx;
    this.settings = ctx.save.feature<FeedSave>('livefeeds', { on: true, interrupt: true, size: FEEDS.size, corner: 'tl', rec: false });
    this.pip.install();
    this.pip.warm();
    this.view.init();
    this.unsubs.push(subscribeTriggers(ctx, this));
    this.unsubs.push(
      ctx.events.on('originShift', ({ delta }) => this.shift(delta.x, delta.z)),
      ctx.events.on('carReset', () => this.endMode(0)),
      ctx.events.on('stateChanged', (e) => {
        if (e.to !== 'driving' && e.to !== 'paused') {
          this.endMode(0);
          this.endInset(true);
        }
      }),
    );
    this.goBtn = ctx.ui.addButton({
      id: 'livefeeds.go', slot: 'context', label: 'GO THERE', icon: '📡', modes: 'all', priority: 26,
      visible: () => this.mode !== 'none' && this.cur !== null && len2(this.cur.pos.x - this.focus.x, this.cur.pos.z - this.focus.z) > FEEDS.goThere,
      onPress: () => this.goThere(),
    });
  }

  update(_dt: number): void {
    const ctx = this.ctx;
    const rdt = clamp(ctx.engine.realDt, 0, 0.1);
    this.clock += rdt;
    this.updateFocus();
    this.readInput();
    this.checkPending();
    this.stepInset(rdt);
    if (this.wallOn) this.stepWall(rdt);
  }

  /** Every frame, every state: layout + DOM; the views the patched render draws. */
  uiUpdate(realDt: number): void {
    const ctx = this.ctx;
    const st = ctx.game.state;
    const sim = st === 'driving' || st === 'paused';
    // safety net: the director composes the camera override; without it (?no=director) we do
    if (this.mode !== 'none' && st === 'driving') ctx.cameraRig.lateUpdate?.();
    this.flash = Math.max(0, this.flash - realDt * 3.2);
    this.frame++;
    const n = sim ? this.layout(st === 'driving') : 0;
    this.pip.count = n;
    if (n > 0) for (let i = 0; i < n; i++) this.pip.views[i] = this.activeViews[i];
    this.view.update(realDt);
  }

  private readonly activeViews: PipView[] = [];

  dispose(): void {
    for (const u of this.unsubs) u();
    this.unsubs = [];
    if (this.ctx.cameraRig.override === this.ovr) this.ctx.cameraRig.setOverride?.(null, 0);
    this.goBtn?.remove();
    this.goBtn = null;
    this.pip.dispose();
    this.view.dispose();
  }

  // ─────────────────────────────── focus / helpers ───────────────────────────────
  private updateFocus(): void {
    const { ctx } = this;
    const f = this.focus;
    if (ctx.walker.active && ctx.walker.focus) f.copy(ctx.walker.focus);
    else if (ctx.game.mode === 'car') {
      if (ctx.vehicle.active) f.copy(ctx.vehicle.state.position);
      else f.copy(ctx.engine.camera.position);
    } else if (ctx.game.mode === 'plane') {
      const tg = ctx.planes.cameraTarget?.object;
      if (tg) tg.getWorldPosition(f);
      else f.copy(ctx.planes.state.position);
    } else {
      const pf = ctx.control.active?.focus;
      if (pf) f.copy(pf);
      else f.copy(ctx.engine.camera.position);
    }
    if (!Number.isFinite(f.x + f.y + f.z)) f.copy(ctx.engine.camera.position);
  }

  /** Feeds may pop up now (state, tier, recording mode). */
  private allowed(forced: boolean): boolean {
    const ctx = this.ctx;
    if (ctx.game.state !== 'driving') return false;
    if (ctx.replay.active) return false;
    if (ctx.ui.recMode && !this.settings.data.rec) return false;
    if (forced) return true;
    if (!this.on) return false;
    return this.every() > 0;
  }

  /** Render the feed every N frames (0 = off) for the tier / device. */
  private every(): number {
    const lv = this.ctx.quality.level;
    if (lv === 'low') return FEEDS.everyLow;
    if (isMobileDevice()) return FEEDS.everyPhone;
    return lv === 'high' ? FEEDS.everyHigh : FEEDS.everyMedium;
  }

  private shift(dx: number, dz: number): void {
    this.op.shift(dx, dz);
    for (const o of this.wallOps) o.shift(dx, dz);
    const sh = (v: THREE.Vector3) => {
      v.x -= dx;
      v.z -= dz;
    };
    sh(this.subj.pos);
    for (const s of this.wallSubj) sh(s.pos);
    for (const m of this.moments) sh(m.pos);
    for (const p of this.pending) sh(p.pos);
    sh(this.home.pos);
    sh(this.focus);
  }

  /** "2.4 km N · Halcyon Airport" for a LOCAL point. */
  labelFor(pos: THREE.Vector3): string {
    const dx = pos.x - this.focus.x;
    const dz = pos.z - this.focus.z;
    const d = len2(dx, dz);
    const dist = d < 950 ? `${Math.round(d / 10) * 10} m` : `${(d / 1000).toFixed(1)} km`;
    // heading 0 = north (-Z), clockwise toward +X (east)
    let a = Math.atan2(dx, -dz);
    if (a < 0) a += Math.PI * 2;
    const dir = COMPASS[Math.round(a / (Math.PI / 4)) % 8];
    let name = '';
    try {
      const off = this.ctx.origin.offset;
      const ax = pos.x + off.x;
      const az = pos.z + off.z;
      let best = 4000 * 4000;
      for (const p of registry.placesCached(this.ctx)) { // T1 hook (Z09-g): no cold provider sweep
        const ddx = p.ax - ax;
        const ddz = p.az - az;
        const d2 = ddx * ddx + ddz * ddz;
        if (d2 < best) {
          best = d2;
          name = p.name;
        }
      }
    } catch {
      name = '';
    }
    return d < 25 ? (name ? `here · ${name}` : 'here') : `${dist} ${dir}${name ? ` · ${name}` : ''}`;
  }

  // ─────────────────────────────── triggers ───────────────────────────────
  /** An event worth a feed (Triggers.ts): remembered, then checked on screen after `settle`. */
  consider(kind: string, title: string, pos: THREE.Vector3, size: number, radius: number, sky = false, obj: THREE.Object3D | null = null, skyId = -1): void {
    if (!(size > 0) || !Number.isFinite(pos.x + pos.y + pos.z)) return;
    // remember it (wall, `feeds show last`)
    if (size >= 0.8) {
      let slot = this.moments[0];
      for (const m of this.moments) if (m.t < slot.t) slot = m;
      slot.kind = kind;
      slot.title = title;
      slot.pos.copy(pos);
      slot.size = size;
      slot.radius = radius;
      slot.sky = sky;
      slot.obj = obj;
      slot.skyId = skyId;
      slot.t = this.clock;
      slot.used = false;
      if (this.wallOn) this.wallPickT = 0; // re-rank now
    }
    if (size < FEEDS.threshold * 0.5) return;
    let p: Pending | null = null;
    for (const q of this.pending) if (!q.live) {
      p = q;
      break;
    }
    if (!p) {
      // full: replace the smallest
      p = this.pending[0];
      for (const q of this.pending) if (q.size < p.size) p = q;
      if (p.size >= size) return;
    }
    p.live = true;
    p.due = this.clock + FEEDS.settle;
    p.kind = kind;
    p.title = title;
    p.pos.copy(pos);
    p.size = size;
    p.radius = radius;
    p.sky = sky;
    p.obj = obj;
    p.skyId = skyId;
  }

  private checkPending(): void {
    let best: Pending | null = null;
    let bestScore = 0;
    for (const p of this.pending) {
      if (!p.live || p.due > this.clock) continue;
      p.live = false;
      if (!this.allowed(false)) continue;
      const d = len2(p.pos.x - this.focus.x, p.pos.z - this.focus.z);
      if (d > FEEDS.maxDist) continue;
      const off = this.offscreen(p.pos, p.radius) ? 1 : 0;
      const score = p.size * (1 / (1 + d / Math.max(1, FEEDS.falloff))) * off;
      if (score > bestScore) {
        bestScore = score;
        best = p;
      }
    }
    if (!best || bestScore < FEEDS.threshold) return;
    // one inset at a time: a bigger moment replaces a live one; otherwise the cooldown
    if (this.cur) {
      if (this.mode !== 'none' || bestScore <= this.cur.score * 1.15) return;
    } else if (this.clock - this.lastStart < FEEDS.cooldown) return;
    if (this.wallOn) return; // the wall re-ranked already
    const s = this.start(best.kind, best.title, best.pos, metres(best.size, best.radius), best.sky, best.obj, best.skyId, false);
    s.score = bestScore;
    if (bestScore >= FEEDS.breaking && this.settings.data.interrupt) this.beginBreaking();
  }

  /** Outside the main camera's frustum, or ≥ 2 of 3 sight lines blocked. */
  private offscreen(p: THREE.Vector3, r: number): boolean {
    const ctx = this.ctx;
    // the director is about to film it (or filming something): that IS on screen
    if (ctx.director?.shot) return false;
    const cam = ctx.engine.camera;
    cam.updateMatrixWorld();
    _m.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
    _frustum.setFromProjectionMatrix(_m);
    _sphere.center.copy(p);
    _sphere.radius = Math.max(2, r * 0.5);
    if (!_frustum.intersectsSphere(_sphere)) return true;
    let miss = 0;
    const from = cam.position;
    if (blocked(ctx, from, _v.copy(p).setY(p.y + 1))) miss++;
    if (blocked(ctx, from, _v.copy(p).setY(p.y + Math.max(4, r)))) miss++;
    if (miss === 1 && blocked(ctx, from, _v.copy(p).set(p.x + Math.max(3, r * 0.5), p.y + 2, p.z))) miss++;
    return miss >= 2;
  }

  // ─────────────────────────────── the inset ───────────────────────────────
  /** Start an inset on a subject. `size` in metres. */
  start(kind: string, title: string, pos: THREE.Vector3, size: number, sky: boolean, obj: THREE.Object3D | null, skyId: number, forced: boolean, life = -1): FeedSubject {
    if (this.mode === 'take') this.endMode(0);
    const s = this.subj;
    s.kind = kind;
    s.title = title;
    s.pos.copy(pos);
    s.size = clamp(size, 8, 600);
    s.sky = sky;
    s.obj = obj;
    s.skyId = skyId;
    s.born = this.clock;
    s.deadAt = -1;
    s.forced = forced;
    s.score = 0;
    s.life = life > 0 ? life : FEEDS.lifeMin + Math.random() * (FEEDS.lifeMax - FEEDS.lifeMin);
    this.trackSubject(s);
    s.label = this.labelFor(s.pos);
    this.op.begin(s, this.focus);
    this.cur = s;
    this.slideDir = 1;
    this.lastStart = this.clock;
    this.views[0].ready = false;
    this.lastPass = -1e9;
    this.labelT = 0;
    this.view.showSubject(s);
    this.ctx.events.emit('livefeeds.start', { kind, label: s.label, position: s.pos });
    return s;
  }

  /** Follow a moving subject (object / sky plane); mark it dead when gone. */
  private trackSubject(s: FeedSubject): void {
    if (s.deadAt >= 0) return;
    if (s.skyId >= 0) {
      if (!Operator.skyPos(this.ctx, s.skyId, s.pos)) s.deadAt = this.clock;
      else {
        const p = this.ctx.skyTraffic?.byId(s.skyId);
        if (p?.down) s.deadAt = this.clock;
      }
    } else if (s.obj) {
      if (!s.obj.parent) s.deadAt = this.clock;
      else s.obj.getWorldPosition(s.pos);
    }
  }

  private stepInset(dt: number): void {
    const s = this.cur;
    if (!s) return;
    this.trackSubject(s);
    // its life: the set time, or holdAfter past the subject's end
    const age = this.clock - s.born;
    const over = s.deadAt >= 0 ? this.clock - s.deadAt > FEEDS.holdAfter && age > 2.5 : age > s.life;
    if (over && this.mode !== 'swap' && this.slideDir > 0 && this.breakT < 0) {
      if (this.mode === 'take') this.endMode(0);
      this.slideDir = -1;
    }
    if (over && this.mode === 'swap' && s.deadAt >= 0) this.endMode(0.4);
    this.slide = clamp(this.slide + (this.slideDir * dt) / Math.max(0.05, FEEDS.slide), 0, 1);
    if (this.slideDir < 0 && this.slide <= 0) {
      this.endInset(false);
      return;
    }
    if (this.breakT >= 0) {
      this.breakT += dt;
      if (this.breakT > FEEDS.breakIn + FEEDS.breakHold + FEEDS.breakOut) {
        this.breakT = -1;
        this.view.breaking(false);
      }
    }
    this.op.step(s, this.focus, dt);
    if (this.mode !== 'none') this.modeT += dt;
    this.labelT -= dt;
    if (this.labelT <= 0) {
      this.labelT = 1;
      s.label = this.labelFor(s.pos);
    }
  }

  /** Inset gone (slid out, dismissed, replaced by the wall). */
  private endInset(instant: boolean): void {
    if (!this.cur) return;
    if (this.mode !== 'none') this.endMode(0.3);
    if (!instant && this.slide > 0) {
      this.slideDir = -1;
      return;
    }
    this.cur = null;
    this.slide = 0;
    this.slideDir = 0;
    this.breakT = -1;
    this.view.breaking(false);
    this.view.showSubject(null);
    this.lastStart = this.clock;
  }

  private beginBreaking(): void {
    if (this.mode !== 'none' || isMobileDevice() && this.ctx.quality.level === 'low') return;
    this.breakT = 0;
    const s = this.cur;
    if (!s) return;
    let ticker = '';
    try {
      ticker = (document.querySelector('.f06-text')?.textContent ?? '').trim();
    } catch {
      ticker = '';
    }
    this.view.breaking(true, s, ticker);
    this.ctx.events.emit('livefeeds.breaking', { kind: s.kind, label: s.label, position: s.pos });
  }

  /** `feeds breaking`: the takeover on the live feed (or the last moment). */
  forceBreaking(): string {
    if (!this.cur) {
      const r = this.showLast();
      if (r.startsWith('error')) return r;
    }
    if (this.mode !== 'none') this.endMode(0);
    this.slide = 1;
    this.slideDir = 1;
    this.beginBreaking();
    return this.breakT >= 0 ? `BREAKING: ${this.cur?.title ?? ''}` : 'error: no takeover on this device';
  }

  // ─────────────────────────────── take / swap / dismiss ───────────────────────────────
  take(): string {
    const s = this.cur;
    if (!s) return 'error: no live feed up (feeds show last)';
    if (this.mode === 'take') {
      this.endMode(0);
      return 'back to you';
    }
    if (this.mode === 'swap') {
      this.endMode(0.3);
      return 'swapped back';
    }
    if (!this.ctx.cameraRig.setOverride) return 'error: no camera override';
    this.mode = 'take';
    this.modeT = 0;
    this.breakT = -1;
    this.view.breaking(false);
    this.flash = 1;
    this.view.flash();
    this.ctx.cameraRig.setOverride(this.ovr);
    // the feed keeps going while you watch it
    s.life = Math.max(s.life, this.clock - s.born + FEEDS.takeSeconds + 1);
    return `taking the feed: ${s.title} · ${s.label} (${FEEDS.takeSeconds} s)`;
  }

  swap(): string {
    const s = this.cur;
    if (this.mode === 'swap') {
      this.endMode(0.3);
      return 'swapped back';
    }
    if (!s) return 'error: no live feed up (feeds show last)';
    if (!this.ctx.cameraRig.setOverride) return 'error: no camera override';
    this.mode = 'swap';
    this.modeT = 0;
    this.homeValid = false;
    this.breakT = -1;
    this.view.breaking(false);
    this.flash = 0.8;
    this.view.flash();
    this.ctx.cameraRig.setOverride(this.ovr);
    s.life = Math.max(s.life, this.clock - s.born + 60);
    return `swapped: the feed is your view, the inset shows you (${s.title})`;
  }

  dismiss(): string {
    if (!this.cur) return 'no live feed up';
    this.endMode(0.25);
    this.slideDir = -1;
    this.lastStart = this.clock;
    return 'feed dismissed';
  }

  private endMode(blend: number): void {
    if (this.mode === 'none') return;
    const wasTake = this.mode === 'take';
    this.mode = 'none';
    this.homeValid = false;
    if (this.ctx.cameraRig.override === this.ovr) this.ctx.cameraRig.setOverride?.(null, blend);
    if (wasTake) {
      this.flash = 0.7;
      this.view.flash();
    }
  }

  private overridePose(_dt: number, out: CameraOverridePose): boolean {
    if (this.mode === 'none' || !this.cur) return false;
    if (this.mode === 'take' && this.modeT >= FEEDS.takeSeconds) {
      this.mode = 'none';
      this.flash = 0.7;
      this.view.flash();
      return false;
    }
    if (this.mode === 'swap') {
      // the camera as the rig / walker / hero wrote it this frame = YOU (the inset shows it)
      const c = this.ctx.engine.camera;
      this.home.pos.copy(c.position);
      this.home.quat.copy(c.quaternion);
      this.home.fov = c.fov;
      this.homeValid = true;
    }
    const p = this.op.pose;
    out.pos.copy(p.pos);
    out.quat.copy(p.quat);
    out.fov = p.fov;
    return true;
  }

  private overrideEnded(reason: 'done' | 'cancel' | 'replaced'): void {
    if (reason !== 'done' || this.mode !== 'none') {
      this.mode = 'none';
      this.homeValid = false;
    }
  }

  private goThere(): void {
    const s = this.cur;
    const tp = this.ctx.features.teleport;
    if (!s || !tp) return;
    const off = this.ctx.origin.offset;
    const ax = s.pos.x + off.x;
    const az = s.pos.z + off.z;
    this.endMode(0);
    this.endInset(true);
    void tp.teleportTo({ ax, az, name: s.title }).catch((err) => reportError('[livefeeds] go there failed', err));
  }

  // ─────────────────────────────── input ───────────────────────────────
  private readInput(): void {
    const input = this.ctx.input;
    this.tapHold(this.keyTH);
    if (this.padClaim() && input.lastDevice === 'gamepad') this.tapHold(this.padTH);
    else this.padTH.down = false;
    if (input.pressed(ACTION_WALL)) this.toast(this.setWall(!this.wallOn));
  }

  private tapHold(th: TapHold): void {
    const input = this.ctx.input;
    if (input.pressed(th.id)) {
      th.down = true;
      th.fired = false;
      // nothing up: the key shows the last big moment
      if (!this.cur && th.id === ACTION_TAKE) {
        th.down = false;
        this.toast(this.showLast());
        return;
      }
    }
    if (!th.down) return;
    if (!th.fired && input.held(th.id) && input.heldFor(th.id) >= FEEDS.holdSwap) {
      th.fired = true;
      this.toast(this.swap());
    }
    if (input.released(th.id) || !input.held(th.id)) {
      th.down = false;
      if (!th.fired) this.toast(this.take());
    }
  }

  toast(text: string): void {
    if (!text) return;
    this.ctx.events.emit('toast', { text: text.replace(/^error: /, ''), ms: 2000 });
  }

  // ─────────────────────────────── forced subjects (commands) ───────────────────────────────
  show(o: { kind?: string; title?: string; pos: THREE.Vector3; size?: number; sky?: boolean; obj?: THREE.Object3D | null; skyId?: number; life?: number }): string {
    if (!this.allowed(true)) return 'error: feeds need the game running (and `feeds rec on` in recording mode)';
    if (this.wallOn) this.setWall(false);
    const s = this.start(o.kind ?? 'place', o.title ?? 'LIVE', o.pos, o.size ?? 40, !!o.sky, o.obj ?? null, o.skyId ?? -1, true, o.life ?? 10);
    s.score = 2;
    return `live feed: ${s.title} · ${s.label}`;
  }

  /** The most recent remembered moment (or the biggest of the last minute). */
  lastMoment(): Moment | null {
    let best: Moment | null = null;
    for (const m of this.moments) if (m.t > -1e8 && (!best || m.t > best.t)) best = m;
    return best && this.clock - best.t < 600 ? best : null;
  }

  showLast(): string {
    const m = this.lastMoment();
    if (!m) return 'error: nothing big happened yet';
    return this.show({ kind: m.kind, title: m.title, pos: m.pos, size: metres(m.size, m.radius), sky: m.sky, obj: m.obj?.parent ? m.obj : null, skyId: m.skyId });
  }

  /** `feeds show plane`: a falling sky plane first, else the nearest real one. */
  showPlane(): string {
    const sky = this.ctx.skyTraffic;
    if (!sky) return 'error: no sky traffic';
    let best = -1;
    let bestD = Infinity;
    for (const p of sky.all()) {
      if (p.down) continue;
      const d = len2(p.pos.x - this.focus.x, p.pos.z - this.focus.z) - (p.hit ? 1e6 : 0);
      if (d < bestD) {
        bestD = d;
        best = p.id;
      }
    }
    const p = best >= 0 ? sky.byId(best) : null;
    if (!p) return 'error: no plane in the sky';
    Operator.skyPos(this.ctx, p.id, _v);
    return this.show({ kind: 'plane', title: p.hit ? 'PLANE GOING DOWN' : (p.name || 'IN THE SKY').toUpperCase(), pos: _v, size: 70, sky: true, skyId: p.id, life: 20 });
  }

  // ─────────────────────────────── the wall ───────────────────────────────
  setWall(on: boolean): string {
    if (on === this.wallOn) return on ? 'wall already on' : 'wall already off';
    if (on) {
      if (!this.allowed(true)) return 'error: the wall needs the game running';
      this.endInset(true);
      this.wallOn = true;
      this.wallPickT = 0;
      this.lowFpsT = 0;
      this.fpsAvg = 60;
      const n = this.wallSlots();
      for (let i = 0; i < n; i++) this.pip.prepare(i + 1, FEEDS.dprScale);
      for (let i = 0; i < 3; i++) this.views[2 + i].ready = false;
      this.view.wall(true);
      this.ctx.events.emit('livefeeds.wall', { on: true });
      return 'multicam wall on';
    }
    this.wallOn = false;
    for (let i = 1; i <= 3; i++) this.pip.release(i);
    this.view.wall(false);
    this.ctx.events.emit('livefeeds.wall', { on: false });
    return 'multicam wall off';
  }

  /** Subject quadrants: 3 on desktop, 1 on phones (2 viewports max). */
  wallSlots(): number {
    return isMobileDevice() ? 1 : 3;
  }

  private stepWall(dt: number): void {
    // framerate guard (real fps, smoothed)
    const fps = 1 / Math.max(1e-3, this.ctx.engine.realDt);
    this.fpsAvg += (fps - this.fpsAvg) * Math.min(1, dt * 2);
    this.lowFpsT = this.fpsAvg < FEEDS.wallMinFps ? this.lowFpsT + dt : 0;
    if (this.lowFpsT > FEEDS.wallFpsSeconds) {
      this.setWall(false);
      this.toast('Wall off: framerate');
      return;
    }
    const n = this.wallSlots();
    this.wallPickT -= dt;
    if (this.wallPickT <= 0) {
      this.wallPickT = 10;
      this.pickWall(n);
    }
    for (let i = 0; i < n; i++) {
      const s = this.wallSubj[i];
      if (s.kind === 'you' || s.kind === 'sky') s.pos.copy(this.focus);
      else this.trackSubject(s);
      this.wallOps[i].step(s, this.focus, dt);
      if (s.deadAt >= 0 && this.clock - s.deadAt > 6) this.wallPickT = Math.min(this.wallPickT, 0.5);
    }
    this.labelT -= dt;
    if (this.labelT <= 0) {
      this.labelT = 1;
      for (let i = 0; i < n; i++) {
        const s = this.wallSubj[i];
        if (s.kind !== 'you' && s.kind !== 'sky') s.label = this.labelFor(s.pos);
      }
      this.view.wallLabels(this.wallSubj, n);
    }
  }

  /** Rank the remembered moments (score × freshness), fill the rest with the drone on you, the sky cam, the last spot. */
  private pickWall(n: number): void {
    const used: Moment[] = [];
    for (let i = 0; i < n; i++) {
      let best: Moment | null = null;
      let bestS = 0;
      for (const m of this.moments) {
        if (m.t < -1e8 || used.includes(m)) continue;
        const age = this.clock - m.t;
        if (age > 45) continue;
        const d = len2(m.pos.x - this.focus.x, m.pos.z - this.focus.z);
        if (d > FEEDS.maxDist * 2) continue;
        const sc = m.size * (1 / (1 + d / FEEDS.falloff)) * (1 / (1 + age / 20));
        if (sc > bestS) {
          bestS = sc;
          best = m;
        }
      }
      const s = this.wallSubj[i];
      const prevKind = s.kind;
      const prevBorn = s.born;
      if (best) {
        used.push(best);
        const same = s.kind === best.kind && s.pos.distanceToSquared(best.pos) < 400;
        s.kind = best.kind;
        s.title = best.title;
        s.pos.copy(best.pos);
        s.size = clamp(metres(best.size, best.radius), 8, 600);
        s.sky = best.sky;
        s.obj = best.obj?.parent ? best.obj : null;
        s.skyId = best.skyId;
        s.deadAt = -1;
        s.label = this.labelFor(s.pos);
        if (!same) {
          s.born = this.clock;
          this.wallOps[i].begin(s, this.focus);
          this.views[2 + i].ready = false;
        } else s.born = prevBorn;
        continue;
      }
      // fillers: drone on you · sky cam · the last moment's spot
      const kind = i === 0 ? 'you' : i === 1 ? 'sky' : 'place';
      s.title = kind === 'you' ? 'DRONE · YOU' : kind === 'sky' ? 'SKY CAM' : 'LAST SCENE';
      s.size = kind === 'you' ? 12 : kind === 'sky' ? 220 : 60;
      s.sky = false;
      s.obj = null;
      s.skyId = -1;
      s.deadAt = -1;
      s.kind = kind;
      if (kind === 'place') {
        const m = this.lastMoment();
        if (m) s.pos.copy(m.pos);
        else s.pos.set(this.focus.x + 300, this.focus.y, this.focus.z - 300);
        s.label = this.labelFor(s.pos);
      } else {
        s.pos.copy(this.focus);
        s.label = kind === 'you' ? 'live on you' : 'high above you';
      }
      if (prevKind !== kind) {
        s.born = this.clock;
        const f: Framing = kind === 'you' ? 'orbit' : kind === 'sky' ? 'sky' : 'tele';
        this.wallOps[i].begin(s, this.focus, f);
        this.views[2 + i].ready = false;
      }
    }
    this.labelT = 0;
  }

  // ─────────────────────────────── layout (every frame) ───────────────────────────────
  /** Fill activeViews for this frame; returns how many. `live` = the world runs (refresh allowed). */
  private layout(live: boolean): number {
    const r = this.ctx.engine.renderer;
    r.getSize(_size);
    const sw = _size.x;
    const sh = _size.y;
    const av = this.activeViews;
    av.length = 0;
    const every = Math.max(1, this.every() || 4);
    const viewDist = this.ctx.engine.camera.far;
    if (this.wallOn) {
      const n = this.wallSlots();
      const phone = n === 1;
      const hw = phone ? sw / 2 : sw / 2;
      const hh = phone ? sh : sh / 2;
      // main frame copy: top-left (phones: left half)
      const m = this.views[1];
      m.rect.x = 0;
      m.rect.y = 0;
      m.rect.w = hw;
      m.rect.h = hh;
      m.radius = 0;
      m.border = 1.5;
      m.color.copy(WHITE);
      m.alpha = 1;
      m.look = 0;
      m.weak = 0;
      m.flash = 0;
      av.push(m);
      // one subject pass per frame, round-robin (every quadrant refreshes every n-th frame)
      if (live) this.wallRR = (this.wallRR + 1) % n;
      for (let i = 0; i < n; i++) {
        const v = this.views[2 + i];
        const s = this.wallSubj[i];
        const q = phone ? 1 : i + 1;
        v.rect.x = phone ? hw : (q % 2) * hw;
        v.rect.y = phone ? 0 : Math.floor(q / 2) * hh;
        v.rect.w = hw;
        v.rect.h = hh;
        v.radius = 0;
        v.border = 1.5;
        v.color.copy(WHITE);
        v.alpha = 1;
        v.look = 1;
        v.flash = 0;
        v.far = viewDist * FEEDS.wallFar;
        v.scale = FEEDS.dprScale;
        v.refresh = live && (i === this.wallRR || !v.ready);
        v.weak = s.kind !== 'you' && s.kind !== 'sky' && len2(s.pos.x - this.focus.x, s.pos.z - this.focus.z) > FEEDS.weakDist ? 0.35 : 0;
        applyPose(v.cam, this.wallOps[i].pose);
        av.push(v);
      }
      this.view.layoutWall(sw, sh, n);
      return av.length;
    }
    const s = this.cur;
    if (!s || this.slide <= 0) {
      this.view.layoutInset(null, 0, 0, false);
      return 0;
    }
    const v = this.views[0];
    const phone = isMobileDevice();
    // rect: corner + size (phones: top-left under ☰ GOD, never below phoneMaxBottom)
    const topPad = phone ? 62 : 64;
    let w = sw * clamp(phone ? FEEDS.sizePhone : this.settings.data.size, FEEDS.sizeMin, FEEDS.sizeMax);
    let h = w * 9 / 16;
    const corner: Corner = phone ? 'tl' : this.settings.data.corner;
    if (phone) {
      const maxH = sh * FEEDS.phoneMaxBottom - topPad;
      if (h > maxH) {
        h = Math.max(60, maxH);
        w = h * 16 / 9;
      }
    }
    const margin = 12;
    const left = corner === 'tl' || corner === 'bl';
    const top = corner === 'tl' || corner === 'tr';
    let x = left ? margin : sw - w - margin;
    let y = top ? topPad : sh - h - (phone ? 90 : 120);
    // slide in from the side
    const k = ease(this.slide);
    x += (left ? -1 : 1) * (1 - k) * (w + margin + 20);
    // BREAKING: grow to full screen, hold, shrink back
    let bk = 0;
    if (this.breakT >= 0) {
      const t = this.breakT;
      bk = t < FEEDS.breakIn ? ease(t / FEEDS.breakIn) : t < FEEDS.breakIn + FEEDS.breakHold ? 1 : 1 - ease((t - FEEDS.breakIn - FEEDS.breakHold) / FEEDS.breakOut);
      x += (0 - x) * bk;
      y += (0 - y) * bk;
      w += (sw - w) * bk;
      h += (sh - h) * bk;
    }
    const taking = this.mode === 'take';
    const swapped = this.mode === 'swap';
    v.rect.x = x;
    v.rect.y = y;
    v.rect.w = w;
    v.rect.h = h;
    v.radius = 14 * (1 - bk);
    v.border = 2 * (1 - bk);
    v.color.copy(swapped ? WHITE : RED).lerp(WHITE, 0.25);
    v.alpha = taking ? 0 : 1;
    v.look = 1 - bk * 0.6;
    v.flash = this.flash * 0.6;
    v.far = viewDist;
    v.scale = FEEDS.dprScale * (bk > 0 ? 0.85 : 1);
    const d = len2(s.pos.x - this.focus.x, s.pos.z - this.focus.z);
    v.weak = swapped ? 0 : d > FEEDS.weakDist ? clamp((d - FEEDS.weakDist) / 1500, 0.15, 0.6) : 0;
    if (swapped && this.homeValid) applyPose(v.cam, this.home);
    else applyPose(v.cam, this.op.pose);
    // cadence: every N frames (BREAKING and swapped = every frame), never while taken
    const due = this.frame - this.lastPass >= (bk > 0 || swapped ? 1 : every);
    v.refresh = live && !taking && (due || !v.ready);
    if (v.refresh) this.lastPass = this.frame;
    av.push(v);
    this.view.layoutInset(v.rect, bk, this.slide, v.weak > 0);
    return av.length;
  }

  json(): unknown {
    const s = this.cur;
    return {
      on: this.on,
      wall: this.wallOn,
      swapped: this.mode === 'swap',
      take: this.mode === 'take',
      breaking: this.breakT >= 0,
      subject: s ? { kind: s.kind, title: s.title, label: s.label, dist: Math.round(len2(s.pos.x - this.focus.x, s.pos.z - this.focus.z)) } : null,
      wallSubjects: this.wallOn ? this.wallSubj.slice(0, this.wallSlots()).map((w) => `${w.title} · ${w.label}`) : undefined,
      interrupt: this.settings?.data.interrupt,
      size: this.settings?.data.size,
      corner: this.settings?.data.corner,
      rec: this.settings?.data.rec,
    };
  }
}

function applyPose(cam: THREE.PerspectiveCamera, p: CamPose): void {
  cam.position.copy(p.pos);
  cam.quaternion.copy(p.quat);
  cam.fov = p.fov;
}

declare module '../../core/events' {
  interface GameEvents {
    /** T2-N02: a live feed popped up (F11 could duck to a radio filter, F14 a news sting). */
    'livefeeds.start': { kind: string; label: string; position: THREE.Vector3 };
    /** T2-N02: a BREAKING full-screen takeover starts. */
    'livefeeds.breaking': { kind: string; label: string; position: THREE.Vector3 };
    /** T2-N02: the Multicam wall turned on / off. */
    'livefeeds.wall': { on: boolean };
  }
}
