import * as THREE from 'three';
import { Brackets } from '../../camera/shrapnel/Brackets';
import { Candidates, SRC_BODY, SRC_RAGDOLL } from '../../camera/shrapnel/Candidates';
import { PostcardView } from '../../camera/shrapnel/Postcard';
import { type Postcard, Ride, type RideEnd, type RideMode } from '../../camera/shrapnel/Ride';
import { ShrapnelSound } from '../../camera/shrapnel/Sound';
import { reportError } from '../../core/debugOverlay';
import type { FeatureSave } from '../../core/Save';
import type { GameContext, HudButtonHandle } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { firstPad } from '../slowmo/pad';
import { SHRAPNEL } from './config';

const MAXB = 6;

/** ctx.features.shrapnelcam */
export interface ShrapnelApi {
  readonly riding: boolean;
  readonly boltedOn: boolean;
  readonly last: Postcard | null;
  /** Ride: best | fastest | biggest | person | wheel | <kind word>. Report text ("error: …"). */
  ride(target?: string): string;
  /** Hop: aim (nearest the screen centre) | nearest | fastest. */
  hop(rule?: string): string;
  end(): string;
  setBolted(on: boolean): void;
}

interface ShrapnelSave extends Record<string, unknown> {
  bolted: boolean;
  auto: boolean;
  level: number;
}

declare module '../../core/events' {
  interface GameEvents {
    /** T2-N12: a shrapnel ride started (on) / ended (on false, with the postcard). */
    'shrapnelcam.ride': { on: boolean; kind: string; postcard: Postcard | null };
  }
}

const DRIVE_KEYS = new Set(['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space']);
const _f = new THREE.Vector3();
const _p = new THREE.Vector3();
const _scr = { x: 0, y: 0 };
const _bt = { x: 0, y: 0, z: 0 };

/**
 * T2-N12 · Shrapnel cam (T2): ride the debris. The blast intake feeds the candidate ring; `0` / 🎥 RIDE (the
 * director's offer button: O / pad DIRECTOR / a tap) rides the best flying piece of the latest big blast in slow
 * motion to its impact; brackets on the other pieces (click / J / 0 / pad RB-RT / a tap = hop), chains hop into the
 * next blast on their own, a postcard at the end. Camera side: src/camera/shrapnel (Ride, Candidates, Brackets…).
 * Slot postCamera order 90: before the director's lateUpdate (order 100) composes the override.
 */
export class ShrapnelCam implements FeatureSystem, ShrapnelApi {
  readonly name = 'shrapnelcam';
  readonly cands: Candidates;
  readonly rideCam: Ride;
  private readonly brackets: Brackets;
  private readonly card: PostcardView;
  private readonly sound: ShrapnelSound;
  private readonly settings: FeatureSave<ShrapnelSave>;
  private unsubs: (() => void)[] = [];
  private dom: (() => void)[] = [];
  private btns: HudButtonHandle[] = [];

  private clock = 0;
  private game = 0;
  private alpha = 1;
  private lastPrompt = -1e9;
  private lastBlast = -1;
  private _last: Postcard | null = null;
  /** A ride asked for before its blast settled (or behind a closing menu). */
  private pending: { rule: string; blast: number; until: number } | null = null;
  private chainBlast = -1;
  /** Bracketed candidate slots (indices into cands after the last bracket gather). */
  private readonly bslot = new Int16Array(MAXB).fill(-1);
  private bn = 0;
  private bT = 0;
  private aimI = -1;
  private tagT = 0;
  private passT = 0;
  private passWas = false;
  /** A plain 0 press (raw key listener), handled in update(). */
  private key0 = false;
  // touch look / tap
  private touchId = -1;
  private touchX = 0;
  private touchY = 0;
  private touchT = 0;
  private touchMoved = 0;
  // pad edges
  private padPrev = 0;
  private padPrimed = false;
  private ghosts = false;

  constructor(private readonly ctx: GameContext) {
    // Digit0 / Numpad0 are read raw (bindDom): hivemind's recall owns them while the Hive is armed (a registered
    // second binding would be a boot error and kill theirs)
    this.settings = ctx.save.feature<ShrapnelSave>('shrapnelcam', { bolted: false, auto: false, level: SHRAPNEL.rideScale });
    this.cands = new Candidates(ctx);
    this.rideCam = new Ride(ctx, SHRAPNEL, this.cands, {
      onImpact: (speed, freeze) => this.onImpact(speed, freeze),
      onHop: (chain) => this.onHop(chain),
      onEnd: () => undefined,
    });
    this.rideCam.bolted = this.settings.data.bolted === true;
    this.rideCam.level = clampLevel(this.settings.data.level);
    this.brackets = new Brackets(ctx);
    this.card = new PostcardView(ctx);
    this.sound = new ShrapnelSound(ctx);
    // phone: ✕ ends the ride, 🔩 bolts the lens on (the RIDE prompt itself is the director's offer button)
    this.btns.push(
      ctx.ui.addButton({ id: 'shrapnel.end', slot: 'chip', label: 'End ride', icon: '✕', modes: 'all', priority: 40, touchOnly: true, visible: () => this.riding, onPress: () => this.finish('input') }),
      ctx.ui.addButton({ id: 'shrapnel.bolt', slot: 'chip', label: 'Bolted on', icon: '🔩', modes: 'all', priority: 39, touchOnly: true, visible: () => this.riding, active: () => this.rideCam.bolted, onPress: () => this.setBolted(!this.rideCam.bolted) }),
    );
  }

  // ─────────────────────────────── API ───────────────────────────────
  get riding(): boolean {
    return this.rideCam.active;
  }
  get boltedOn(): boolean {
    return this.rideCam.bolted;
  }
  get last(): Postcard | null {
    return this._last;
  }
  get auto(): boolean {
    return this.settings.data.auto === true;
  }
  get level(): number {
    return this.rideCam.level;
  }

  toast(text: string): void {
    this.ctx.events.emit('toast', { text: `🎥 ${text}`, ms: 1500 });
  }

  setAuto(on: boolean): void {
    this.settings.update((d) => (d.auto = on));
  }

  setLevel(v: number): void {
    const l = clampLevel(v);
    this.rideCam.level = l;
    this.settings.update((d) => (d.level = l));
  }

  setBolted(on: boolean): void {
    this.rideCam.setBolted(on);
    this.settings.update((d) => (d.bolted = on));
    if (!this.riding) this.ctx.events.emit('toast', { text: on ? '🔩 Shrapnel cam: bolted on (GoPro)' : '🎥 Shrapnel cam: chase', ms: 1300 });
  }

  // ─────────────────────────────── lifecycle ───────────────────────────────
  init(): void {
    const { ctx } = this;
    this.brackets.init();
    this.card.init();
    this.rideCam.attach();
    const ev = ctx.events;
    const on = <T>(name: string, fn: (e: T) => void) => this.unsubs.push(ev.on(name as never, fn as never));
    on<{ position?: THREE.Vector3; radius?: number }>('explosion', (e) => this.blast(e?.position, num(e?.radius, 8) / 8));
    on<{ position?: THREE.Vector3; tier?: string; radius?: number }>('blast', (e) => {
      const t = e?.tier;
      const m = t === 'nuke' ? 8 : t === 'huge' ? 3 : t === 'medium' ? 1.2 : t === 'small' ? 0.6 : 1;
      this.blast(e?.position, Math.max(m, num(e?.radius, 0) / 10));
    });
    on<{ position?: THREE.Vector3; radius?: number }>('planeExplosion', (e) => this.blast(e?.position, Math.max(1.5, num(e?.radius, 20) / 10)));
    on<{ position?: THREE.Vector3; intensity?: number }>('planeBreak', (e) => this.blast(e?.position, 1.5 + num(e?.intensity, 1)));
    on<{ position?: THREE.Vector3; size?: number }>('damage.destroyed', (e) => {
      const s = num(e?.size, 0);
      if (s >= 6) this.blast(e?.position, s / 6);
    });
    on<{ position?: THREE.Vector3; height?: number }>('collapse.fall', (e) => this.blast(e?.position, 1 + num(e?.height, 15) / 15));
    on<{ delta: THREE.Vector3 }>('originShift', (e) => this.cands.shift(e.delta.x, e.delta.z));
    on('carReset', () => this.finish('reset'));
    on('controlChanged', () => this.finish('reset'));
    on('teleport.arrived', () => this.finish('reset'));
    on<{ to?: string }>('stateChanged', (e) => {
      if (e?.to !== 'driving') this.finish('menu');
    });
    this.bindDom();
  }

  dispose(): void {
    if (this.riding) this.finish('command');
    for (const u of this.unsubs) u();
    this.unsubs = [];
    for (const d of this.dom) d();
    this.dom = [];
    for (const b of this.btns) b.remove();
    this.btns = [];
    this.rideCam.dispose();
    this.brackets.dispose();
    this.card.dispose();
    this.sound.stop(0.05);
    this.ctx.game.holdTimeScale('shrapnel', null);
    this.ctx.game.blockInput('shrapnel', false);
    this.setGhosts(false);
    this.ctx.director?.suspend?.('shrapnel', false);
    this.ctx.director?.offer?.(null, 'shrapnel');
  }

  // ─────────────────────────────── intake / prompt ───────────────────────────────
  private blast(p: THREE.Vector3 | undefined, mag: number): void {
    if (!p || !Number.isFinite(p.x + p.y + p.z) || !(mag > 0)) return;
    const { ctx } = this;
    const i = this.cands.intake(p.x, p.y, p.z, mag, this.clock, this.game);
    this.lastBlast = i;
    const m = this.cands.bmag[i];
    if (this.riding) {
      // a chain: something blew up next to the ridden piece (in flight or right after its impact)
      const r = this.rideCam;
      const at = r.impactAt >= 0 ? r.impactPos : r.pos;
      const d = at.distanceTo(p);
      if (d <= SHRAPNEL.chainRadius + r.size && r.stats.chain < SHRAPNEL.chainMax && r.clock > 0.2) this.chainBlast = i;
      return;
    }
    if (m < SHRAPNEL.promptMin) return;
    const cam = ctx.engine.camera.position;
    if (cam.distanceTo(p) > SHRAPNEL.promptRange || this.why() !== null) return;
    // auto-ride (option), or the director's AUTO mode ~1 in 5 big moments
    if (this.auto || (ctx.director?.mode === 'auto' && m >= 1.5 && Math.random() < 0.2)) {
      this.pending = { rule: 'best', blast: i, until: this.clock + 2 };
      return;
    }
    if (this.clock - this.lastPrompt < SHRAPNEL.promptGap) return;
    this.lastPrompt = this.clock;
    if (ctx.director?.offer) {
      ctx.director.offer({ id: 'shrapnel', label: 'RIDE', icon: '🎥', seconds: SHRAPNEL.promptSeconds, overShot: true, run: () => this.ride('best') });
    }
  }

  /** Why a ride can't start now (null = it can). */
  private why(): string | null {
    const { ctx } = this;
    if (ctx.game.state !== 'driving') return 'not now';
    if (ctx.replay.active) return 'a replay is playing';
    if (ctx.missiles?.controlling || ctx.missiles?.viewing) return 'a missile camera is live';
    if (ctx.game.mode === 'editor') return 'the world editor is open';
    const o = ctx.cameraRig.override;
    if (o && o.owner !== 'director' && o.owner !== 'shrapnel') return `the ${o.owner} camera is live`;
    return null;
  }

  // ─────────────────────────────── ride / hop / end ───────────────────────────────
  ride(target = 'best'): string {
    const rule = (target || 'best').toLowerCase();
    if (this.riding) return this.hop(rule === 'best' ? 'aim' : rule);
    const why = this.why();
    if (why) return `error: ${why}`;
    const b = this.cands.latest(this.clock, SHRAPNEL.recentBlast);
    // a blast that just went off: its pieces need their kick first; a menu closing: wait for it
    if ((b >= 0 && this.game - this.cands.bgame[b] < SHRAPNEL.settleDelay) || !this.ctx.input.enabled) {
      this.pending = { rule, blast: b, until: this.clock + 3 };
      return `shrapnel: locking on (${rule})…`;
    }
    return this.start(rule, b);
  }

  private start(rule: string, b: number): string {
    const { ctx } = this;
    const c = this.cands;
    const steps = this.steps();
    let i = -1;
    if (b >= 0) {
      const r = Math.min(SHRAPNEL.queryMax, SHRAPNEL.queryBase + SHRAPNEL.queryPerMag * c.bmag[b]);
      c.gather(c.bx[b], c.by[b], c.bz[b], r);
      _p.set(c.bx[b], c.by[b] + 1, c.bz[b]);
      c.scoreAll(_p, steps);
      i = c.pick(rule);
    }
    if (i < 0) {
      // the fastest thing flying in view
      const cam = ctx.engine.camera;
      cam.getWorldDirection(_f);
      _p.copy(cam.position).addScaledVector(_f, 70);
      c.gather(_p.x, _p.y, _p.z, SHRAPNEL.queryMax);
      c.scoreAll(cam.position, steps);
      cam.updateMatrixWorld();
      for (let k = 0; k < c.n; k++) {
        _p.set(c.px[k], c.py[k], c.pz[k]);
        if (!this.brackets.project(_p, _scr)) c.score[k] = -1;
      }
      i = c.pick(rule === 'best' ? 'best' : rule);
      if (i >= 0 && c.score[i] < 0) i = -1;
    }
    if (i < 0) return rule === 'best' || rule === 'fastest' ? 'error: nothing is flying here (blow something up first: explode)' : `error: no flying ${rule} here`;
    if (!this.rideCam.take(i, false)) return 'error: that piece is gone';
    this.rideCam.begin();
    this.pending = null;
    this.chainBlast = -1;
    this.bn = 0;
    this.bT = 0.15;
    this.tagT = 0;
    this.padPrimed = false;
    ctx.game.blockInput('shrapnel', true);
    ctx.director?.suspend?.('shrapnel', true);
    ctx.director?.offer?.(null, 'shrapnel');
    this.card.hide();
    this.sound.start();
    this.sound.whoosh(0.8);
    this.brackets.whip();
    ctx.events.emit('shrapnelcam.ride', { on: true, kind: this.rideCam.kind, postcard: null });
    const r = this.rideCam;
    const eta = r.eta;
    return `riding a ${r.kind} · ${Math.round(r.speed * 3.6)} km/h${eta >= 0 ? ` · impact in ${eta.toFixed(1)} s (${r.pred.hit || 'ground'})` : ''}${r.bolted ? ' · bolted on' : ''}`;
  }

  hop(rule = 'aim'): string {
    if (!this.riding) return 'error: not riding (shrapnel ride first)';
    const r = this.rideCam;
    if (r.stats.hops >= SHRAPNEL.hopMax) return `error: ${SHRAPNEL.hopMax} hops is the limit of one ride`;
    const c = this.cands;
    let i = -1;
    if (rule === 'aim' || rule === 'centre' || rule === 'center') i = this.aimI >= 0 ? this.bslot[this.aimI] : -1;
    if (i < 0 && this.bn > 0) {
      let bv = -Infinity;
      for (let k = 0; k < this.bn; k++) {
        const s = this.bslot[k];
        if (s < 0 || s >= c.n) continue;
        const v = rule === 'nearest' ? -r.pos.distanceToSquared(_p.set(c.px[s], c.py[s], c.pz[s])) : rule === 'fastest' ? c.speed[s] : c.score[s];
        if (v > bv) {
          bv = v;
          i = s;
        }
      }
    }
    if (i < 0) {
      // nothing bracketed yet: look around the piece now
      this.gatherAround();
      i = c.pick(rule === 'nearest' || rule === 'aim' ? 'best' : rule);
    }
    if (i < 0 || !r.take(i, true)) return 'error: nothing else is flying near this piece';
    this.bT = 0.05;
    this.bn = 0;
    return `hop → ${r.kind} · ${Math.round(r.speed * 3.6)} km/h (hop ${r.stats.hops})`;
  }

  end(): string {
    if (!this.riding) return this._last ? `not riding · last: ${this._last.text.replace('\n', ' · ')}` : 'not riding';
    const p = this.finish('command');
    return p ? `ride over: ${p.text.replace('\n', ' · ')}` : 'ride over';
  }

  /** End the ride (postcard, release everything). */
  finish(reason: RideEnd): Postcard | null {
    const { ctx } = this;
    this.pending = null;
    if (!this.riding) return null;
    let p: Postcard | null = null;
    try {
      p = this.rideCam.finish(reason);
    } catch (err) {
      reportError('[shrapnelcam] finish failed', err);
      this.rideCam.active = false;
      ctx.game.holdTimeScale('shrapnel', null);
    }
    this.chainBlast = -1;
    this.bn = 0;
    this.aimI = -1;
    this.touchId = -1;
    this.setGhosts(false);
    this.brackets.hideAll();
    this.brackets.tag('');
    this.sound.stop(0.6);
    ctx.game.blockInput('shrapnel', false);
    ctx.director?.suspend?.('shrapnel', false);
    if (p) {
      this._last = p;
      if (reason !== 'reset' && reason !== 'menu') this.card.show(p, SHRAPNEL.postcardSeconds);
    }
    ctx.events.emit('shrapnelcam.ride', { on: false, kind: p?.kind ?? '', postcard: p });
    return p;
  }

  // ─────────────────────────────── ride hooks ───────────────────────────────
  private onImpact(speed: number, freeze: boolean): void {
    const { ctx } = this;
    this.sound.thud(speed);
    ctx.cameraRig.shake(Math.min(0.8, 0.2 + speed / 80), 0.45);
    if (!freeze) return;
    ctx.features.slowmo?.hitStop(SHRAPNEL.impactFreeze);
    ctx.director?.lensCrack?.();
    this.brackets.flash();
    ctx.events.emit('vibrate', { pattern: [30, 40, 80] });
  }

  private onHop(chain: boolean): void {
    this.sound.whoosh(1);
    this.brackets.whip();
    if (chain) this.brackets.chain(this.rideCam.stats.chain + 1);
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  update(dt: number, alpha?: number): void {
    const { ctx } = this;
    const rdt = Math.min(0.1, Math.max(0, ctx.engine.realDt));
    this.game += dt;
    this.alpha = Number.isFinite(alpha) ? (alpha as number) : 1;
    if (this.key0) {
      this.key0 = false;
      if (this.riding) this.hop('aim');
      else {
        const r = this.ride('best');
        if (r.startsWith('error')) ctx.events.emit('toast', { text: `🎥 ${r.slice(7)}`, ms: 1500 });
      }
    }
    // a pending ride: its blast settled / the menu closed
    const pd = this.pending;
    if (pd && !this.riding) {
      const settled = pd.blast < 0 || this.game - this.cands.bgame[pd.blast] >= SHRAPNEL.settleDelay;
      if (this.clock > pd.until) this.pending = null;
      else if (settled && ctx.input.enabled && this.why() === null) {
        this.pending = null;
        const r = this.start(pd.rule, pd.blast);
        if (r.startsWith('error')) ctx.events.emit('toast', { text: `🎥 ${r.slice(7)}`, ms: 1500 });
      }
    }
    if (!this.riding) return;
    const r = this.rideCam;
    try {
      const why = this.why();
      if (why && ctx.cameraRig.override !== r) {
        this.finish('replaced');
        return;
      }
      if (ctx.replay.active || ctx.features.god?.isOpen) {
        this.finish('menu');
        return;
      }
      r.tick(dt, rdt, this.alpha, this.focus());
      // chain: the set-off blast's best piece (once its pieces got their kick)
      if (this.chainBlast >= 0 && this.game - this.cands.bgame[this.chainBlast] >= SHRAPNEL.settleDelay) {
        const b = this.chainBlast;
        this.chainBlast = -1;
        this.chain(b);
      }
      // the ride's impact linger: a chain blast already queued gets its hop first
      if (this.chainBlast >= 0) r.keepAlive();
      const end = r.ended;
      if (end) {
        this.finish(end);
        return;
      }
      // brackets: candidates around the piece at 4 Hz
      this.bT -= rdt;
      if (this.bT <= 0) {
        this.bT = 0.25;
        this.refreshBrackets();
      }
      this.sound.update(r.speed, SHRAPNEL.windLevel);
      // F08 ghost streaks on everything else during a whip and the whole bolted-on ride
      this.setGhosts(r.whipping || r.mode === 'bolted');
      // a wall passing within 15 m: whoosh
      this.passT -= rdt;
      if (this.passT <= 0) {
        this.passT = 0.2;
        const near = r.speed > 12 && r.passBy(15);
        if (near && !this.passWas) this.sound.whoosh(0.35);
        this.passWas = near;
      }
      this.tagT -= rdt;
      if (this.tagT <= 0) {
        this.tagT = 0.25;
        this.brackets.tag(this.tagText());
      }
      // the director (order 100) composes the rig's override every frame; without it (?no=director) we do
      if (!ctx.director) ctx.cameraRig.lateUpdate?.();
    } catch (err) {
      reportError('[shrapnelcam] ride failed', err);
      this.finish('gone');
    }
  }

  uiUpdate(realDt: number): void {
    this.clock += realDt;
    this.card.update(realDt);
    if (!this.riding) return;
    const { ctx } = this;
    if (ctx.game.state !== 'driving') {
      this.finish('menu');
      return;
    }
    this.pollPad(realDt);
    this.placeBrackets();
  }

  private setGhosts(on: boolean): void {
    if (on === this.ghosts) return;
    this.ghosts = on;
    this.ctx.features.slowmo?.forceGhosts?.('shrapnel', on);
  }

  private steps(): number {
    const phone = this.ctx.quality.level === 'low' || matchMedia?.('(pointer: coarse)').matches;
    return phone ? SHRAPNEL.stepsPhone : SHRAPNEL.steps;
  }

  /** Where the player is (the "left the streamed world" range). */
  private focus(): THREE.Vector3 | null {
    const { ctx } = this;
    if (ctx.walker.active && ctx.walker.focus) return ctx.walker.focus;
    if (ctx.game.mode === 'car' && ctx.vehicle.active) return ctx.vehicle.state.position;
    if (ctx.game.mode === 'plane') return ctx.planes.state.position;
    return ctx.control.active?.focus ?? null;
  }

  private tagText(): string {
    const r = this.rideCam;
    const eta = r.eta;
    const name = r.kind.toUpperCase();
    const mode: RideMode = r.mode;
    const line = `🎥 ${name} · ${Math.round(r.speed * 3.6)} km/h${r.impactAt >= 0 ? ` · 💥 ${r.stats.hit.toUpperCase()}` : eta >= 0 && eta < 30 ? ` · ${eta.toFixed(1)} s → ${r.pred.hit || 'ground'}` : ''}${mode === 'bolted' ? ' · 🔩' : ''}${r.stats.chain ? ` · CHAIN ×${r.stats.chain + 1}` : ''}`;
    const pad = this.ctx.input.lastDevice === 'gamepad';
    const touch = this.ctx.input.lastDevice === 'touch';
    const hint = touch ? 'tap a bracket = hop · drag = look · ✕ end' : pad ? 'RB / RT hop · right stick look · Y bolted · B end' : 'click / J / 0 hop · wheel distance · Shift+0 bolted · Esc end';
    return `${line}\n${hint}`;
  }

  /** Candidates around the ridden piece (the ridden one left out). */
  private gatherAround(): void {
    const r = this.rideCam;
    const rad = Math.min(SHRAPNEL.queryMax, 60 + 10 * r.size);
    this.cands.gather(r.pos.x, r.pos.y, r.pos.z, rad, r.handle, r.src);
    this.cands.scoreAll(null, 12);
  }

  /** 4 Hz: the top pieces in view get brackets (≤ 6, phones ≤ 4). */
  private refreshBrackets(): void {
    const c = this.cands;
    const r = this.rideCam;
    const max = Math.min(MAXB, matchMedia?.('(pointer: coarse)').matches ? SHRAPNEL.bracketsPhone : SHRAPNEL.brackets);
    const rad = Math.min(SHRAPNEL.queryMax, 60 + 10 * r.size);
    c.gather(r.pos.x, r.pos.y, r.pos.z, rad, r.handle, r.src);
    // cheap score (no predictor: the ride predicts its piece on the hop)
    for (let i = 0; i < c.n; i++) {
      const k = c.kind[i];
      c.score[i] = Math.pow(c.speed[i], 1.2) * Math.sqrt(c.size[i]) * (k === 'person' || k === 'tyre' ? 1.6 : 1);
      c.eta[i] = -1;
      c.hit[i] = '';
    }
    this.ctx.engine.camera.updateMatrixWorld();
    this.bn = 0;
    for (let pass = 0; pass < max; pass++) {
      let best = -1;
      let bv = 0;
      for (let i = 0; i < c.n; i++) {
        if (c.score[i] <= bv) continue;
        let used = false;
        for (let k = 0; k < this.bn; k++) if (this.bslot[k] === i) used = true;
        if (used) continue;
        _p.set(c.px[i], c.py[i], c.pz[i]);
        if (!this.brackets.project(_p, _scr)) continue;
        bv = c.score[i];
        best = i;
      }
      if (best < 0) break;
      this.bslot[this.bn++] = best;
    }
    for (let k = this.bn; k < MAXB; k++) this.bslot[k] = -1;
  }

  /** Per frame: brackets follow their pieces; the one nearest the screen centre is the aim. */
  private placeBrackets(): void {
    const { ctx } = this;
    const c = this.cands;
    const world = ctx.physics.world;
    const w = window.innerWidth;
    const h = window.innerHeight;
    ctx.engine.camera.updateMatrixWorld();
    let best = -1;
    let bd = Infinity;
    for (let k = 0; k < MAXB; k++) {
      const s = k < this.bn ? this.bslot[k] : -1;
      if (s < 0 || s >= c.n) {
        this.brackets.hide(k);
        continue;
      }
      let ok = false;
      if (c.src[s] === SRC_BODY) {
        const b = world.getRigidBody(c.handle[s]);
        if (b) {
          const t = b.translation(_bt);
          _p.set(t.x, t.y, t.z);
          ok = true;
        }
      } else if (c.src[s] === SRC_RAGDOLL) ok = !!ctx.ragdolls?.pelvisOf(c.handle[s], _p);
      if (!ok || !this.brackets.project(_p, _scr)) {
        this.brackets.hide(k);
        continue;
      }
      c.px[s] = _p.x;
      c.py[s] = _p.y;
      c.pz[s] = _p.z;
      const dx = _scr.x - w * 0.5, dy = _scr.y - h * 0.5;
      const d = dx * dx + dy * dy;
      if (d < bd) {
        bd = d;
        best = k;
      }
      this.brackets.set(k, _scr.x, _scr.y, c.kind[s], false);
    }
    this.aimI = best;
    if (best >= 0) this.brackets.set(best, this.brackets.sx[best], this.brackets.sy[best], c.kind[this.bslot[best]], true);
  }

  private chain(b: number): void {
    const c = this.cands;
    const r = this.rideCam;
    const rad = Math.min(SHRAPNEL.queryMax, SHRAPNEL.queryBase + SHRAPNEL.queryPerMag * c.bmag[b]);
    c.gather(c.bx[b], c.by[b], c.bz[b], rad, r.handle, r.src);
    _p.set(c.bx[b], c.by[b] + 1, c.bz[b]);
    c.scoreAll(_p, this.steps());
    const i = c.pick('best');
    if (i < 0) return;
    r.stats.chain++;
    if (!r.take(i, true, true)) r.stats.chain--;
    this.bT = 0.1;
    this.bn = 0;
  }

  // ─────────────────────────────── controls ───────────────────────────────
  /** Raw pad while riding: RB / RT hop, B end, Y bolted, right stick look; A / LT / left stick (after 0.5 s) end. */
  private pollPad(rdt: number): void {
    let gp: Gamepad | null = null;
    try {
      gp = firstPad();
    } catch {
      gp = null;
    }
    if (!gp) return;
    const now = (btn(gp, 5, 0.5) || btn(gp, 7, 0.6) ? 1 : 0) | (btn(gp, 1, 0.5) ? 2 : 0) | (btn(gp, 3, 0.5) ? 4 : 0) | (btn(gp, 0, 0.5) || btn(gp, 6, 0.6) ? 8 : 0);
    const ax = gp.axes;
    const lx = ax[0] ?? 0, ly = ax[1] ?? 0, rx = ax[2] ?? 0, ry = ax[3] ?? 0;
    if (!this.padPrimed) {
      this.padPrimed = true;
      this.padPrev = now;
      return;
    }
    const edge = now & ~this.padPrev;
    this.padPrev = now;
    const r = this.rideCam;
    const late = r.clock > 0.5;
    if (edge & 2 || (late && (edge & 8 || Math.abs(lx) > 0.6 || Math.abs(ly) > 0.6))) {
      this.finish('input');
      return;
    }
    if (edge & 1) this.hop('aim');
    if (edge & 4) this.setBolted(!r.bolted);
    const dz = 0.15;
    const sx = Math.abs(rx) > dz ? rx : 0, sy = Math.abs(ry) > dz ? ry : 0;
    if (sx || sy) r.look(sx * 2.4 * rdt, sy * 1.6 * rdt);
  }

  private typing(t: EventTarget | null): boolean {
    const e = t as HTMLElement | null;
    return !!e && (e.tagName === 'INPUT' || e.tagName === 'TEXTAREA' || e.isContentEditable);
  }

  private bindDom(): void {
    const canvas = this.ctx.engine.renderer.domElement;
    const swallow = (e: Event) => {
      e.stopImmediatePropagation();
      e.preventDefault();
    };
    const key = (e: KeyboardEvent) => {
      if (e.repeat || this.typing(e.target)) return;
      const zero = e.code === 'Digit0' || e.code === 'Numpad0';
      // the Hive's recall owns 0 while it is the weapon in hand
      if (zero && !this.riding && this.ctx.features.hivemind?.armed) return;
      if (zero && e.shiftKey) {
        swallow(e);
        this.setBolted(!this.rideCam.bolted);
        return;
      }
      if (zero && !this.riding) {
        // ride (not while input is blocked by a menu: the god menu / Codex search boxes get it)
        if (this.ctx.input.enabled && !this.ctx.features.god?.isOpen) this.key0 = true;
        return;
      }
      if (!this.riding) return;
      const c = e.code;
      if (c === 'Escape' || c === 'KeyR' || c === 'Backspace') {
        swallow(e);
        this.finish('input');
      } else if (c === 'KeyJ' || c === 'Digit0' || c === 'Numpad0') {
        swallow(e);
        this.hop('aim');
      } else if (DRIVE_KEYS.has(c) && this.rideCam.clock > 0.5) this.finish('input');
    };
    // the canvas, or a touch look surface lying over it (walker / generic modes)
    const surface = (t: EventTarget | null) => t === canvas || (t instanceof HTMLElement && t.classList.contains('wk-look'));
    const down = (e: PointerEvent) => {
      if (!this.riding || !surface(e.target)) return;
      swallow(e);
      if (e.pointerType === 'mouse') {
        if (e.button === 0) this.hop('aim');
        return;
      }
      this.touchId = e.pointerId;
      this.touchX = e.clientX;
      this.touchY = e.clientY;
      this.touchT = performance.now();
      this.touchMoved = 0;
    };
    const move = (e: PointerEvent) => {
      if (!this.riding) return;
      if (e.pointerType === 'mouse') {
        const s = SHRAPNEL.lookSens;
        if (e.movementX || e.movementY) this.rideCam.look(e.movementX * s, e.movementY * s);
        return;
      }
      if (e.pointerId !== this.touchId) return;
      const dx = e.clientX - this.touchX, dy = e.clientY - this.touchY;
      this.touchX = e.clientX;
      this.touchY = e.clientY;
      this.touchMoved += Math.abs(dx) + Math.abs(dy);
      if (this.touchMoved > 10) this.rideCam.look(dx * SHRAPNEL.lookSens * 1.4, dy * SHRAPNEL.lookSens * 1.4);
    };
    const up = (e: PointerEvent) => {
      if (e.pointerId !== this.touchId) return;
      this.touchId = -1;
      if (!this.riding || this.touchMoved > 12 || performance.now() - this.touchT > 400) return;
      // a tap: the bracket nearest the finger (within 90 px)
      let best = -1;
      let bd = 90 * 90;
      for (let k = 0; k < this.bn; k++) {
        if (!this.brackets.shown(k)) continue;
        const dx = this.brackets.sx[k] - e.clientX, dy = this.brackets.sy[k] - e.clientY;
        const d = dx * dx + dy * dy;
        if (d < bd) {
          bd = d;
          best = k;
        }
      }
      if (best >= 0) {
        this.aimI = best;
        this.hop('aim');
      }
    };
    const wheel = (e: WheelEvent) => {
      if (!this.riding || !surface(e.target)) return;
      swallow(e);
      const r = this.rideCam;
      r.distMul = Math.min(3, Math.max(0.4, r.distMul * Math.exp(Math.sign(e.deltaY) * 0.12)));
    };
    window.addEventListener('keydown', key, true);
    window.addEventListener('pointerdown', down, true);
    window.addEventListener('pointermove', move, true);
    window.addEventListener('pointerup', up, true);
    window.addEventListener('pointercancel', up, true);
    window.addEventListener('wheel', wheel, { capture: true, passive: false });
    this.dom.push(() => {
      window.removeEventListener('keydown', key, true);
      window.removeEventListener('pointerdown', down, true);
      window.removeEventListener('pointermove', move, true);
      window.removeEventListener('pointerup', up, true);
      window.removeEventListener('pointercancel', up, true);
      window.removeEventListener('wheel', wheel, true);
    });
  }

  // ─────────────────────────────── gca ───────────────────────────────
  json(): Record<string, unknown> {
    const r = this.rideCam;
    const eta = r.eta;
    return {
      riding: this.riding,
      mode: this.riding ? r.mode : r.bolted ? 'bolted' : 'chase',
      piece: this.riding ? { kind: r.kind, speed: Math.round(r.speed * 10) / 10, eta: eta >= 0 ? Math.round(eta * 100) / 100 : null, hits: r.stats.hit || r.pred.hit || null } : null,
      hops: this.riding ? r.stats.hops : 0,
      chain: this.riding ? r.stats.chain : 0,
      auto: this.auto,
      level: this.level,
      brackets: this.riding ? this.bn : 0,
      last: this._last,
    };
  }

  cmd(args: string[]): string {
    const a0 = args[0] ?? '';
    const onOff = (w: string | undefined, cur: boolean) => (w === 'on' ? true : w === 'off' ? false : !cur);
    switch (a0) {
      case '':
      case 'status':
        return this.riding
          ? `riding a ${this.rideCam.kind} (${this.rideCam.mode}) · ${Math.round(this.rideCam.speed * 3.6)} km/h · hops ${this.rideCam.stats.hops} · chain ${this.rideCam.stats.chain}`
          : `not riding · bolted ${this.boltedOn ? 'on' : 'off'} · auto-ride ${this.auto ? 'on' : 'off'} · slow-mo ${this.level}`;
      case 'ride':
      case 'go':
        return this.ride(args[1] ?? 'best');
      case 'hop':
        return this.hop(args[1] ?? 'aim');
      case 'end':
      case 'stop':
      case 'off':
        return this.end();
      case 'bolted':
      case 'bolt':
      case 'gopro': {
        const on = onOff(args[1], this.boltedOn);
        this.setBolted(on);
        return `shrapnel cam: ${on ? 'bolted on (GoPro)' : 'chase'}`;
      }
      case 'auto': {
        const on = onOff(args[1], this.auto);
        this.setAuto(on);
        return `shrapnel auto-ride ${on ? 'on: every big blast near you is ridden' : 'off'}`;
      }
      case 'slowmo':
      case 'speed': {
        const v = parseFloat(args[1] ?? '');
        if (!Number.isFinite(v)) return 'error: shrapnel slowmo <0.05..1>';
        this.setLevel(v);
        return `shrapnel slow-mo ${this.level}`;
      }
      case 'last':
        return this._last ? JSON.stringify(this._last) : 'error: no ride yet';
      default:
        return this.ride(a0);
    }
  }
}

/** A standard-mapping pad button past threshold t. */
const btn = (gp: Gamepad, i: number, t: number): boolean => {
  const b = gp.buttons[i];
  return !!b && (b.pressed || b.value > t);
};
const num = (v: unknown, d: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const clampLevel = (v: unknown): number => {
  const n = typeof v === 'number' && Number.isFinite(v) ? v : 0.3;
  return n < 0.05 ? 0.05 : n > 1 ? 1 : n;
};
