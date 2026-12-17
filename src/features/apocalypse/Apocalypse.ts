import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { SkyOverrideHandle } from '../../world/env/skyOverride';
import { len2 } from '../../core/math';
import { groundAt } from '../meteors/util';
import { AC, FINALES, type Finale } from './config';
import { Omen, bearingOf } from './Omen';
import { Titles } from './Titles';

/**
 * E08 · the Apocalypse runner: a scripted 130 s timeline (omen → tremors → the sky falls → fire → finale →
 * aftermath) on GAME time (slow-mo stretches it, the god menu / pause hold it, R does not stop it). Every entry calls
 * a landed feature's API (F04 meteors, F07 tornadoes, E01 eruptions, X06 nukes, E03 lightning, P04 sky traffic,
 * F06 chaos events as the generic fallback for quakes / gas mains / collapses / falling airliners); a missing
 * feature or a refusal lands in `skipped` and the show goes on. A spectacle budget (live cost of what is running, per
 * tier) makes an entry wait ≤ 4 s, then halves or drops it, so phones get a lighter apocalypse, never a slideshow.
 * The centre is ABSOLUTE (origin-shift safe); every position is made LOCAL when its entry fires.
 */

type CostKind = keyof typeof AC.cost;
export type Phase = 'idle' | 'act' | 'finale' | 'aftermath' | 'end';

interface Entry {
  t: number;
  label: string;
  /** Spectacle cost class ('' = free). */
  kind: CostKind | '';
  /** May run at half size when the budget is short (showers). */
  halve?: boolean;
  /** State entries (sky, omens) also run when `skip` jumps past them. */
  keep?: boolean;
  run(half: boolean): string;
  done: boolean;
  waited: number;
}

export interface StartOpts {
  level?: number;
  finale?: Finale;
  /** ABSOLUTE centre (default: you). */
  ax?: number;
  az?: number;
  titles?: boolean;
}

declare module '../../core/events' {
  interface GameEvents {
    /** E08: the apocalypse timeline (F14 music, F11 sound, UI). act 0..4 while acting; 5 = aftermath. */
    apocalypse: { phase: 'start' | 'act' | 'finale' | 'aftermath' | 'end'; act?: number };
  }
}

const ACT_NAMES = ['OMEN', 'TREMORS', 'THE SKY FALLS', 'FIRE', 'FINALE', 'AFTERMATH'];
const ROMAN = ['I', 'II', 'III', 'IV', 'V'];
const FINALE_TITLE: Record<Finale, string> = { moonfall: 'MOONFALL', skycrack: 'THE SKY CRACKS', quiet: 'SILENCE' };

const _p = new THREE.Vector3();
const _q = new THREE.Vector3();
const _d = new THREE.Vector3();
const _fwd = new THREE.Vector3();

const rand = (a: number, b: number) => a + Math.random() * (b - a);
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

export class ApocalypseSystem implements FeatureSystem {
  readonly name = 'apocalypse';
  readonly omen: Omen;
  readonly titles = new Titles();

  running = false;
  phase: Phase = 'idle';
  act = -1;
  t = 0;
  level = 2;
  mul = 1;
  finale: Finale = 'moonfall';
  titlesOn = false;
  /** ABSOLUTE centre; `here` = it was the player's position at the start. */
  ax = 0;
  az = 0;
  here = true;
  private entries: Entry[] = [];
  private ledger: { c: number; until: number }[] = [];
  peak = 0;
  private budgetDrop = 0;
  private slowS = 0;
  readonly skipped: string[] = [];
  readonly fired: string[] = [];
  private sky: SkyOverrideHandle | null = null;
  private rateBefore: number | null = null;
  /** `apocalypse arm` confirm countdown (real s left) and what it starts. */
  private countLeft = 0;
  private countOpts: StartOpts | null = null;
  /** Sea search for the tsunami: ring index × azimuth, a few probes per frame. */
  private seaI = -1;
  private seaFound: { ax: number; az: number } | null = null;
  /** The moonfall plan: ABSOLUTE target, bearing it comes from, entry angle. */
  private moon = { ax: 0, az: 0, from: 0, angle: 40 };
  private offs: (() => void)[] = [];

  constructor(readonly ctx: GameContext) {
    this.omen = new Omen(ctx);
    this.titles.onCancel = () => this.cancelCountdown();
  }

  init(): void {
    this.omen.init();
  }

  // ─────────────────────────────── public ───────────────────────────────

  /** `apocalypse arm`: an on-screen confirm countdown (CANCEL button), then start (the god menu uses G01's 2 s hold). */
  arm(o: StartOpts): string {
    this.countOpts = o;
    this.countLeft = Math.max(0.5, AC.countdown);
    this.titles.countdown(this.countLeft);
    this.ctx.events.emit('vibrate', { pattern: [40, 60, 40] });
    return `☢ apocalypse in ${Math.ceil(this.countLeft)} s (CANCEL to abort)`;
  }

  cancelCountdown(): boolean {
    if (this.countLeft <= 0) return false;
    this.countLeft = 0;
    this.countOpts = null;
    this.titles.countdown(0);
    this.ctx.events.emit('toast', { text: 'Apocalypse cancelled. The world breathes again.', ms: 1800 });
    return true;
  }

  start(o: StartOpts = {}): string {
    const { ctx } = this;
    if (this.running) this.stop(true);
    this.cancelCountdownQuiet();
    this.level = Math.max(1, Math.min(3, Math.round(o.level ?? 2)));
    this.mul = AC.levelMul[this.level - 1] ?? 1;
    this.finale = o.finale && FINALES.includes(o.finale) ? o.finale : 'moonfall';
    this.here = o.ax === undefined || o.az === undefined;
    if (this.here) {
      const c = this.focus(_p);
      this.ax = c.x + ctx.origin.offset.x;
      this.az = c.z + ctx.origin.offset.z;
    } else {
      this.ax = o.ax as number;
      this.az = o.az as number;
    }
    this.titlesOn = o.titles ?? AC.titles === 'on';
    this.t = 0;
    this.act = -1;
    this.peak = 0;
    this.budgetDrop = 0;
    this.slowS = 0;
    this.ledger.length = 0;
    this.skipped.length = 0;
    this.fired.length = 0;
    this.seaI = 0;
    this.seaFound = null;
    this.entries = this.build();
    this.running = true;
    this.phase = 'act';
    this.titles.setLetterbox(this.titlesOn);
    ctx.events.emit('apocalypse', { phase: 'start' });
    return `☢ apocalypse level ${this.level}, finale ${this.finale}, centre ${Math.round(this.ax)} ${Math.round(this.az)}${this.titlesOn ? ', titles on' : ''}: ${Math.round(AC.acts[6])} s (budget ${this.cap()})`;
  }

  /** Cancel what is pending, fade the sky back (6 s); what already started finishes on its own. */
  stop(quiet = false): string {
    const { ctx } = this;
    const was = this.running;
    this.cancelCountdownQuiet();
    if (!was) return 'no apocalypse running';
    const pending = this.entries.filter((e) => !e.done).length;
    this.running = false;
    this.phase = 'end';
    this.entries = [];
    this.releaseSky(AC.sky.fadeOut);
    this.omen.tau = 2;
    this.omen.clear();
    this.restoreRate();
    try {
      ctx.features.meteors?.stopShower();
    } catch {
      /* gone */
    }
    ctx.features.supercell?.end(); // T4-N01: it rains out
    if (ctx.features.solarstorm?.running) ctx.features.solarstorm.end(); // T4-N05: the curtains rise, the grid comes back
    if (!quiet) {
      this.sound('raid auto');
      this.titles.hideAll();
      ctx.events.emit('apocalypse', { phase: 'end' });
      ctx.events.emit('toast', { text: '☢ Apocalypse ended. The sky clears.', ms: 2000 });
    }
    return `apocalypse stopped at ${this.t.toFixed(1)} s (act ${Math.max(0, this.act)}): ${pending} pending events cancelled, the sky fades back over ${AC.sky.fadeOut} s`;
  }

  /** Jump to act n (1..5): earlier events are dropped, state (sky, omens) is applied. */
  skip(n: number): string {
    if (!this.running) return 'error: no apocalypse running (apocalypse start)';
    const a = Math.max(1, Math.min(5, Math.round(n)));
    const to = AC.acts[a];
    if (to <= this.t) return `error: already past act ${a}`;
    for (const e of this.entries) {
      if (e.done || e.t >= to) continue;
      e.done = true;
      if (e.keep) this.fire(e, false);
    }
    this.t = to;
    return `skipped to act ${a} (${ACT_NAMES[a]}) at ${to} s`;
  }

  status() {
    const used = this.used();
    return {
      phase: this.phase,
      act: this.act < 0 ? null : this.act,
      actName: this.act < 0 ? null : ACT_NAMES[Math.min(this.act, 5)] ?? 'END',
      t: Math.round(this.t * 10) / 10,
      level: this.level,
      finale: this.finale,
      centre: { x: Math.round(this.ax), z: Math.round(this.az) },
      budget: this.cap(),
      budgetUsed: Math.round(used * 10) / 10,
      peak: Math.round(this.peak * 10) / 10,
      pending: this.entries.filter((e) => !e.done).length,
      fired: this.fired.slice(-40),
      skipped: this.skipped.slice(),
      countdown: this.countLeft > 0 ? Math.ceil(this.countLeft) : 0,
    };
  }

  // ─────────────────────────────── frame ───────────────────────────────

  update(dt: number): void {
    if (!this.running) return;
    const { ctx } = this;
    this.t += Math.min(Math.max(dt, 0), 0.25);
    const t = this.t;
    const A = AC.acts;
    let act = 0;
    for (let i = 1; i < A.length; i++) if (t >= A[i]) act = i;
    if (act !== this.act) this.enterAct(act);
    if (!this.running) return;
    const cap = this.cap();
    const E = this.entries;
    for (let i = 0; i < E.length; i++) {
      const e = E[i];
      if (e.done || e.t > t) continue;
      let half = false;
      if (e.kind) {
        const c = AC.cost[e.kind] ?? 1;
        const used = this.used();
        if (used + c > cap + 1e-6) {
          e.waited += dt;
          if (e.waited < AC.maxWait) continue;
          if (e.halve && used + c * 0.5 <= cap + 1e-6) half = true;
          else {
            e.done = true;
            this.skipped.push(`${e.label}: over the spectacle budget (${cap})`);
            continue;
          }
        }
      }
      e.done = true;
      this.fire(e, half);
    }
    this.seaStep(ctx);
  }

  uiUpdate(realDt: number): void {
    this.omen.update(realDt);
    this.titles.update(realDt);
    if (this.countLeft > 0) {
      const st = this.ctx.game.state;
      // only the driving clock counts down (the god menu closing resumes it)
      if (st === 'driving') this.countLeft -= realDt;
      if (this.countLeft <= 0) {
        const o = this.countOpts ?? {};
        this.countLeft = 0;
        this.countOpts = null;
        this.titles.countdown(0);
        this.start(o);
      } else this.titles.countdown(this.countLeft);
    }
    if (this.running) {
      // frame-time guard: 1 s of > 50 ms frames drops the budget by 2
      if (this.ctx.engine.realDt > AC.guardDt) {
        this.slowS += realDt;
        if (this.slowS >= AC.guardS) {
          this.slowS = 0;
          this.budgetDrop += 2;
        }
      } else this.slowS = Math.max(0, this.slowS - realDt * 0.5);
    }
  }

  dispose(): void {
    for (const o of this.offs) o();
    this.offs.length = 0;
    if (this.running) this.stop(true);
    this.releaseSky(1);
    this.omen.dispose();
    this.titles.dispose();
  }

  // ─────────────────────────────── budget ───────────────────────────────

  cap(): number {
    const q = this.ctx.quality;
    const B = AC.budget;
    const base = q.isMobile || q.level === 'low' ? B.phone : q.level === 'medium' ? B.medium : B.high;
    return Math.max(3, base - this.budgetDrop);
  }

  used(): number {
    let u = 0;
    const L = this.ledger;
    for (let i = L.length - 1; i >= 0; i--) {
      if (L[i].until <= this.t) {
        L[i] = L[L.length - 1];
        L.pop();
      } else u += L[i].c;
    }
    return u;
  }

  private fire(e: Entry, half: boolean): void {
    let rep = '';
    try {
      rep = e.run(half) ?? '';
    } catch (err) {
      rep = `error: ${msg(err)}`;
      console.warn(`[apocalypse] ${e.label} threw`, err);
    }
    if (rep.startsWith('error')) {
      this.skipped.push(`${e.label}: ${rep.replace(/^error:?\s*/, '')}`);
      return;
    }
    if (e.kind) {
      const c = (AC.cost[e.kind] ?? 1) * (half ? 0.5 : 1);
      this.ledger.push({ c, until: this.t + (AC.life[e.kind] ?? 10) });
      this.peak = Math.max(this.peak, this.used());
    }
    if (rep !== 'quiet') this.fired.push(`${this.t.toFixed(1)} ${e.label}${half ? ' (halved)' : ''}`);
  }

  // ─────────────────────────────── acts ───────────────────────────────

  private enterAct(act: number): void {
    const { ctx } = this;
    this.act = act;
    if (act >= 6) {
      this.finish();
      return;
    }
    if (act === 5) {
      this.phase = 'aftermath';
      ctx.events.emit('apocalypse', { phase: 'aftermath', act: 5 });
    } else {
      this.phase = act === 4 ? 'finale' : 'act';
      ctx.events.emit('apocalypse', { phase: act === 4 ? 'finale' : 'act', act });
    }
    if (this.titlesOn) {
      if (act === 5) this.titles.show('', 'AFTERMATH', 3.6);
      else if (act === 4) this.titles.show('FINALE', FINALE_TITLE[this.finale]);
      else this.titles.show(`ACT ${ROMAN[act]}`, ACT_NAMES[act]);
    }
  }

  private finish(): void {
    this.running = false;
    this.phase = 'end';
    this.entries = [];
    this.titles.setLetterbox(false);
    this.restoreRate();
    this.sound('raid auto');
    this.ctx.events.emit('apocalypse', { phase: 'end' });
  }

  private cancelCountdownQuiet(): void {
    if (this.countLeft <= 0) return;
    this.countLeft = 0;
    this.countOpts = null;
    this.titles.countdown(0);
  }

  // ─────────────────────────────── helpers ───────────────────────────────

  /** What the player controls (LOCAL). */
  private focus(out: THREE.Vector3): THREE.Vector3 {
    const { ctx } = this;
    try {
      const f = ctx.control.active?.focus;
      if (f) return out.copy(f);
    } catch {
      /* no playable */
    }
    return out.copy(ctx.engine.camera.position);
  }

  /** The LOCAL centre on the ground. */
  private centre(out: THREE.Vector3): THREE.Vector3 {
    const o = this.ctx.origin.offset;
    out.set(this.ax - o.x, 0, this.az - o.z);
    out.y = groundAt(this.ctx, out.x, out.z);
    return out;
  }

  /** A LOCAL ground point r ∈ [r0, r1] from the centre, at a bearing (deg) or random. */
  private ring(r0: number, r1: number, out: THREE.Vector3, bearing?: number): THREE.Vector3 {
    this.centre(out);
    const b = ((bearing ?? Math.random() * 360) * Math.PI) / 180;
    const r = rand(r0, r1);
    out.x += Math.sin(b) * r;
    out.z -= Math.cos(b) * r;
    out.y = groundAt(this.ctx, out.x, out.z);
    return out;
  }

  /** Compass bearing of the camera's view. */
  private camBearing(): number {
    const cam = this.ctx.engine.camera;
    cam.getWorldDirection(_fwd);
    if (_fwd.x * _fwd.x + _fwd.z * _fwd.z < 1e-6) return 0;
    return bearingOf(_fwd.x, _fwd.z);
  }

  private shot(position: THREE.Vector3, kind: string, radius: number, prefer: 'wide' | 'orbit' | 'witness' = 'wide', predictedAt = 0, score = 2): void {
    try {
      this.ctx.director?.request({ position: position.clone(), kind: `apocalypse.${kind}`, prefer, radius, predictedAt, score, duration: 5 });
    } catch {
      /* director busy */
    }
  }

  private sound(words: string): void {
    const c = this.ctx.commands;
    if (!c.has('sound')) return;
    try {
      c.exec(`sound ${words}`);
    } catch {
      /* F11 refused */
    }
  }

  private chaos(id: string, at: THREE.Vector3 | null, variant?: string): string {
    const ch = this.ctx.features.chaos;
    if (!ch) return 'error: F06 chaos director not loaded';
    return ch.trigger(id, { at: at ? at.clone() : null, variant });
  }

  private releaseSky(fadeS: number): void {
    if (!this.sky) return;
    this.ctx.env.releaseSkyOverride?.(this.sky, fadeS);
    this.sky = null;
  }

  private restoreRate(): void {
    const ss = this.ctx.features.stormstrike;
    if (ss && this.rateBefore !== null) ss.rate = this.rateBefore;
    this.rateBefore = null;
  }

  /** Tsunami sea search: rings 4..20 km × 16 azimuths, 6 probes a frame, from the start. */
  private seaStep(ctx: GameContext): void {
    if (this.seaI < 0 || this.seaFound) return;
    const R = [4000, 7000, 10000, 13000, 16500, 20000];
    const N = 16;
    const S = AC.sea;
    for (let k = 0; k < 6; k++) {
      const i = this.seaI++;
      if (i >= R.length * N) {
        this.seaI = -1;
        return;
      }
      const r = Math.min(R[Math.floor(i / N)], S.reach);
      const b = ((i % N) / N) * Math.PI * 2 + Math.floor(i / N) * 0.37;
      const o = ctx.origin.offset;
      const x = this.ax - o.x + Math.sin(b) * r;
      const z = this.az - o.z - Math.cos(b) * r;
      let w: number | null = null;
      try {
        w = ctx.terrain?.waterAt(x, z) ?? null;
      } catch {
        w = null;
      }
      if (w === null) continue;
      const g = groundAt(ctx, x, z);
      if (w - g >= S.depth) {
        this.seaFound = { ax: x + o.x, az: z + o.z };
        this.seaI = -1;
        return;
      }
    }
  }

  // ─────────────────────────────── the timeline ───────────────────────────────

  private build(): Entry[] {
    const { ctx } = this;
    const L: Entry[] = [];
    const m = this.mul;
    const lvl = this.level;
    const add = (t: number, label: string, kind: CostKind | '', run: (half: boolean) => string, o: { halve?: boolean; keep?: boolean } = {}) =>
      L.push({ t, label, kind, run, done: false, waited: 0, halve: o.halve, keep: o.keep });
    const A = AC.acts;

    // ── Act 0 · Omen ──
    add(A[0], 'omen: the sky bleeds red', '', () => {
      if (!this.sky) this.sky = ctx.env.pushSkyOverride?.(AC.sky.preset, AC.sky.weight, AC.sky.fadeIn) ?? null;
      this.sound('raid on');
      this.focus(_p);
      ctx.events.emit('npcStartled', { position: _p.clone(), count: 40, scream: true });
      if (!this.titlesOn) ctx.events.emit('toast', { text: '☢ Something is wrong with the sky…', ms: 2600 });
      return this.sky ? '' : 'error: W07 sky override missing (the red sky)';
    }, { keep: true });
    add(A[0] + 2.5, 'omen: the sun goes black', '', () => {
      this.omen.tau = 2.5;
      this.omen.sunR = AC.sunR;
      this.omen.sunTarget = 1;
      return '';
    }, { keep: true });
    add(A[0] + 5, 'omen: a rumble', '', () => {
      ctx.cameraRig.shake(0.2, 2.5);
      return 'quiet';
    });
    // T4-N05: the sun flares and a geomagnetic storm opens act 1 (curtains, the grid failing; level 3 = Carrington: the station falls)
    if (ctx.features.solarstorm) add(A[0] + 6, 'omen: the sun flares (solar storm)', '', () => {
      const S = ctx.features.solarstorm;
      if (!S) return 'error: T4-N05 solar storm not loaded';
      if (S.running) return 'quiet';
      const r = S.start(lvl >= 3 ? 'carrington' : 'storm');
      return r.startsWith('error') ? r : '';
    });

    // ── Act 1 · Tremors ──
    add(A[1], 'tremors: earthquake', 'quake', () => {
      const c = this.centre(_p);
      const k = Math.min(1, 0.6 * m);
      if (ctx.commands.has('quake')) {
        const r = ctx.commands.exec(`quake ${k.toFixed(2)} 12`);
        if (!r.startsWith('error')) return '';
      }
      ctx.cameraRig.shake(0.5 * k, 4);
      return this.chaos('quake', c);
    });
    add(A[1], 'tremors: lightning ×3', '', () => {
      const ss = ctx.features.stormstrike;
      if (!ss) return 'error: E03 lightning not loaded';
      if (this.rateBefore === null) this.rateBefore = ss.rate;
      ss.rate = Math.min(5, this.rateBefore * AC.lightning.rate);
      return '';
    }, { keep: true });
    // T4-N01: a supercell forms upwind and drifts over the city (hail, downbursts, its own tornado)
    add(A[1] + 1, 'tremors: a supercell forms upwind', '', () => {
      const S = ctx.features.supercell;
      if (!S) return 'error: T4-N01 supercell not loaded';
      const c = this.centre(_q);
      const p = this.ring(5000, 8000, _p);
      const yaw = Math.atan2(c.x - p.x, c.z - p.z);
      S.spawn({ intensity: lvl >= 3 ? 'monster' : 'severe', at: c.clone(), yaw, back: Math.sqrt((c.x - p.x) ** 2 + (c.z - p.z) ** 2), mode: 'target', source: 'apocalypse' });
      return '';
    });
    // lightning walks across the city: a line through the centre, strike by strike
    const nL = Math.max(6, Math.round(AC.lightning.strikes * m));
    const walkB = Math.random() * 360;
    for (let i = 0; i < nL; i++) {
      const f = i / (nL - 1);
      add(A[1] + 0.5 + f * (A[2] - A[1] + 2) + rand(-0.3, 0.3), 'lightning', '', () => {
        const ss = ctx.features.stormstrike;
        if (!ss) return 'error: E03 lightning not loaded';
        const R = AC.lightning.radius;
        this.centre(_p);
        const b = (walkB * Math.PI) / 180;
        const s = (f * 2 - 1) * R;
        _p.x += Math.sin(b) * s + rand(-350, 350);
        _p.z -= Math.cos(b) * s + rand(-350, 350);
        _p.y = groundAt(ctx, _p.x, _p.z);
        ss.strike({ to: _p.clone(), superbolt: Math.random() < 0.18, warn: false, crawler: Math.random() < 0.3, source: 'apocalypse' });
        return 'quiet';
      });
    }
    const nSmall = Math.max(1, Math.round(3 * m));
    for (let i = 0; i < nSmall; i++) {
      add(A[1] + 4 + (i * 10) / nSmall + rand(0, 1.5), 'tremors: a meteor scratches the sky', 'meteor', () => {
        const mt = ctx.features.meteors;
        if (!mt) return 'error: F04 meteors not loaded';
        const id = mt.drop({ target: this.ring(300, 1800, _p).clone(), size: i === nSmall - 1 && lvl >= 2 ? 'big' : 'small', source: 'apocalypse' });
        return id ? '' : 'error: the meteor pool is full';
      });
    }

    // ── Act 2 · The sky falls ──
    add(A[2], 'the sky falls: sirens + stinger', '', () => {
      this.sound('apocalypse');
      ctx.cameraRig.shake(0.35, 2);
      return 'quiet';
    });
    add(A[2] + 0.5, 'meteor shower', 'shower', (half) => {
      const mt = ctx.features.meteors;
      if (!mt) return 'error: F04 meteors not loaded';
      const count = Math.max(3, Math.round(12 * m * (half ? 0.5 : 1)));
      mt.shower({ center: this.here ? null : this.centre(new THREE.Vector3()), radius: 4000, count, seconds: 20, bigShare: 0.35, giantShare: lvl >= 3 ? 0.08 : 0.03 });
      return '';
    }, { halve: true });
    const nTor = lvl >= 2 ? 2 : 1;
    for (let i = 0; i < nTor; i++) {
      add(A[2] + 2 + i * 7, `tornado ${i + 1}`, 'tornado', () => {
        const tn = ctx.features.tornado;
        if (!tn) return 'error: F07 tornadoes not loaded';
        const p = this.ring(1500, 3000, _p);
        const c = this.centre(_q);
        // heading across the city: toward the centre, ± 25°
        const yaw = Math.atan2(c.x - p.x, c.z - p.z) + rand(-0.45, 0.45);
        const id = tn.spawn({ at: p.clone(), size: i === 1 && lvl >= 3 ? 'monster' : 'big', yaw, source: 'apocalypse' });
        if (!id) return 'error: the tornado was refused';
        this.shot(p, 'tornado', 400, 'wide');
        return '';
      });
    }
    add(A[2] + 4, 'every plane in the sky', '', () => {
      const st = ctx.skyTraffic;
      if (!st) return 'error: P04 sky traffic not loaded';
      const c = this.centre(_q);
      const max = AC.planesMax[lvl - 1] ?? 4;
      const all = st.all();
      const pick: number[] = [];
      for (let i = 0; i < all.length && pick.length < max; i++) {
        const p = all[i];
        if (p.hit || p.down) continue;
        if (len2(p.pos.x - c.x, p.pos.z - c.z) > AC.planeReach) continue;
        pick.push(p.id);
      }
      for (let k = 0; k < pick.length; k++) {
        const id = pick[k];
        add(this.t + 0.4 + k * rand(0.8, 1.6), `sky plane ${id} falls`, 'plane', () => {
          const pl = st.pin(id, 90);
          if (!pl || pl.hit) return 'error: it got away';
          const ss = ctx.features.stormstrike;
          const mt = ctx.features.meteors;
          let lag = 0.7;
          if (ss && (k % 2 === 0 || !mt)) ss.strike({ to: pl.pos.clone(), skyPlaneId: id, warn: false, superbolt: true, source: 'apocalypse' });
          else if (mt) {
            mt.drop({ target: pl.pos.clone(), skyPlaneId: id, air: true, size: 'small', eta: 3, source: 'apocalypse' });
            lag = 3.3;
          } else lag = 0;
          // whatever the hit did, it falls
          add(this.t + lag, `sky plane ${id}: going down`, '', () => {
            const q = st.byId(id);
            if (q && !q.hit && !q.down) st.markHit(q);
            return 'quiet';
          });
          return '';
        });
      }
      return pick.length ? '' : 'error: no sky plane within 8 km';
    });
    add(A[2] + 6, 'an airliner falls on the city', 'skyfall', () => this.chaos('skyfall', null));
    // T4-N04: the ground tears open through the city centre and the sea pours in
    if (ctx.commands.has('rift')) add(A[2] + 9, 'a rift splits the city', 'quake', () => {
      const r = ctx.commands.exec('rift rift city sea');
      return r.startsWith('error') ? r : '';
    });
    add(A[2] + 11, 'volcanoes erupt', '', () => {
      const er = ctx.features.eruption;
      if (!er) return 'error: E01 eruptions not loaded';
      const list = er.volcanoes(this.ax, this.az, AC.volcanoReach).slice();
      list.sort((a, b) => len2(a.ax - this.ax, a.az - this.az) - len2(b.ax - this.ax, b.az - this.az));
      const n = Math.min(list.length, lvl >= 2 ? 2 : 1);
      for (let i = 0; i < n; i++) {
        const v = list[i];
        add(this.t + i * 3.5, `eruption: ${v.name}`, 'eruption', () => {
          const r = er.erupt(v.id, lvl >= 3 && i === 0 ? 'paroxysm' : 'eruption');
          if (r.startsWith('error')) return r;
          const o = ctx.origin.offset;
          _d.set(v.ax - o.x, v.peakY, v.az - o.z);
          this.shot(_d, 'eruption', v.coneR, 'wide', 2, 2.5);
          return '';
        });
      }
      return n ? '' : 'error: no volcano within 30 km';
    });
    const nGas = lvl >= 2 ? 2 : 1;
    for (let i = 0; i < nGas; i++) {
      add(A[2] + 16 + i * 3, 'gas mains rip through the streets', 'gas', () => {
        const r = this.chaos('gasmain', this.ring(150, 700, _p));
        if (!r.startsWith('error')) this.shot(_p, 'gas', 120, 'witness');
        return r;
      });
    }
    add(A[2] + 18, 'everything at once (chaos)', 'everything', () => {
      const ch = ctx.features.chaos;
      if (!ch) return 'error: F06 chaos director not loaded';
      if (lvl < 3 || this.cap() < AC.budget.high) return 'error: level 3 on High only';
      return ch.fireAll() > 0 ? '' : 'error: nothing ready';
    });

    // ── Act 3 · Fire ──
    if (this.finale === 'moonfall') {
      add(A[3], 'the moon rises', '', () => {
        this.planMoon();
        this.omen.moonR = AC.moonR;
        this.omen.tau = 3;
        this.omen.moonTarget = 1;
        return 'quiet';
      }, { keep: true });
      add(A[4] - 7, 'the moon cracks', '', () => {
        this.omen.tau = 2.2;
        this.omen.crackTarget = 1;
        ctx.cameraRig.shake(0.15, 3);
        return '';
      }, { keep: true });
    } else if (this.finale === 'skycrack') {
      add(A[4] - 6, 'a hairline in the sky', '', () => {
        const b = this.camBearing();
        this.omen.setSeam(b - 80, b + 80, 4);
        this.omen.tau = 3;
        this.omen.seamTarget = 0.18;
        return '';
      }, { keep: true });
    }
    const nukeT = [A[3] + 1, 0, 0];
    nukeT[1] = nukeT[0] + rand(4, 6);
    nukeT[2] = nukeT[1] + rand(4, 6);
    const arcs = [-1, 0, 1].sort(() => Math.random() - 0.5);
    for (let i = 0; i < 3; i++) {
      add(nukeT[i], `nuke ${i + 1} on the horizon`, 'nuke', () => {
        const b = this.camBearing() + arcs[i] * (AC.nukeArc / 2 - 10) + rand(-10, 10);
        // from the player (what the camera sees), not the map centre
        this.focus(_p);
        const r = rand(AC.nukeKm[0], AC.nukeKm[1]) * 1000;
        const rb = (b * Math.PI) / 180;
        const p = new THREE.Vector3(_p.x + Math.sin(rb) * r, 0, _p.z - Math.cos(rb) * r);
        p.y = groundAt(ctx, p.x, p.z);
        const dd = ctx.features.doomsday;
        let rep = '';
        if (dd) dd.nuke(p, { size: 'nuke', source: 'apocalypse' });
        else if (ctx.missiles) {
          const o = ctx.origin.offset;
          rep = ctx.missiles.nuke(null, { x: p.x + o.x, z: p.z + o.z });
          if (/no nuke|reloading|gone/.test(rep)) rep = this.chaos('nuke', p);
          else rep = '';
        } else rep = this.chaos('nuke', p);
        if (rep.startsWith('error')) return rep;
        ctx.game.slowMo(AC.slowmo[0], AC.slowmo[1]);
        if (ctx.director) this.shot(p, 'nuke', 2500, 'wide', 0, 3);
        else if (i === 0) ctx.cameraRig.startCinematic(p, 3);
        return '';
      });
    }
    add(A[3] + 3, 'a wall of water', 'tsunami', () => {
      const s = this.seaFound;
      const er = ctx.features.eruption;
      if (!er) return 'error: E01/E04 waves not loaded';
      if (!s) return this.seaI >= 0 ? 'error: still looking for a sea' : `error: no sea ≥ ${AC.sea.depth} m deep within ${AC.sea.reach / 1000} km`;
      const r = er.tsunami(s.ax, s.az, AC.sea.A0 * m);
      if (r.startsWith('error')) return r;
      const o = ctx.origin.offset;
      _d.set(s.ax - o.x, 0, s.az - o.z);
      this.shot(_d, 'tsunami', 800, 'wide', 2);
      return '';
    });
    const nCol = Math.max(3, Math.min(6, Math.round(4 * m)));
    for (let i = 0; i < nCol; i++) {
      add(A[3] + 5 + i * rand(1.8, 2.8), `tower collapse ${i + 1}`, 'collapse', () => this.chaos('collapse', this.ring(120, 1500, _p)));
    }

    // T4-N09: "the cold": a polar blast freezes the aftermath (and the wave, if it is still running) before the finale
    if (lvl >= 2 && ctx.commands.has('deepfreeze')) add(A[4] - 8, 'THE COLD: the aftermath freezes', '', () => {
      const r = ctx.commands.exec('deepfreeze freeze here');
      return r.startsWith('error') ? r : '';
    });

    // ── Act 4 · Finale ──
    if (this.finale === 'moonfall') {
      add(A[4], 'MOONFALL', 'moonfall', () => {
        const mo = this.moon;
        if (ctx.commands.has('moonfall')) {
          const r = ctx.commands.exec(`moonfall ${Math.round(mo.ax)} ${Math.round(mo.az)} 3 ${AC.moonfallEta}`);
          if (!r.startsWith('error')) {
            this.omen.chunkTarget = 1;
            return '';
          }
        }
        const mt = ctx.features.meteors;
        if (!mt) return 'error: F04 meteors / E09 moonfall not loaded';
        const o = ctx.origin.offset;
        const T = new THREE.Vector3(mo.ax - o.x, 0, mo.az - o.z);
        T.y = groundAt(ctx, T.x, T.z);
        const id = mt.drop({ target: T, size: 'extinction', from: mo.from, angle: mo.angle, eta: AC.moonfallEta, breakup: false, source: 'apocalypse' });
        if (!id) return 'error: the meteor pool is full';
        this.omen.tau = 0.9;
        this.omen.chunkTarget = 1;
        ctx.cameraRig.shake(0.3, 3);
        this.sound('stinger');
        return '';
      });
      add(A[4] + AC.moonfallEta - 0.3, 'moonfall: impact slow-mo', '', () => {
        ctx.game.slowMo(AC.slowmo[0], AC.slowmo[1] + 1);
        return 'quiet';
      });
      // T4-N06: after the moonfall the sky itself gives way (Shatter the sky over the player)
      if (ctx.commands.has('skybreak') && lvl >= 2) add(A[4] + AC.moonfallEta + 9, 'SKYBREAK: the sky cracks', 'skyfall', () => {
        const r = ctx.commands.exec(lvl >= 3 ? 'skybreak shatter here' : 'skybreak crack here');
        return r.startsWith('error') ? r : '';
      });
    } else if (this.finale === 'skycrack') {
      add(A[4], 'THE SKY CRACKS', '', () => {
        this.omen.tau = 1.6;
        this.omen.seamTarget = 1;
        ctx.cameraRig.shake(0.35, 3);
        this.sound('stinger');
        return '';
      }, { keep: true });
      // T4-N06: the sky shatters for real (panes of sky fall on the city) when Skybreak is loaded
      const sky = ctx.commands.has('skybreak');
      if (sky) add(A[4] + 0.8, 'SKYBREAK: the sky shatters', 'skyfall', () => {
        const r = ctx.commands.exec(lvl >= 2 ? 'skybreak shatter here' : 'skybreak crack here');
        return r.startsWith('error') ? r : '';
      });
      const nS = sky ? 0 : Math.max(6, Math.round(12 * m));
      for (let i = 0; i < nS; i++) {
        add(A[4] + 1.5 + (i / nS) * 20 + rand(0, 0.8), 'sky shard', 'meteor', () => {
          const mt = ctx.features.meteors;
          if (!mt) return 'error: F04 meteors not loaded';
          this.omen.seamDir(rand(0.12, 0.88), _d);
          const b = bearingOf(_d.x, _d.z);
          const el = (Math.asin(Math.max(-1, Math.min(1, _d.y))) * 180) / Math.PI;
          this.focus(_p);
          const r = rand(1200, 5000);
          const rb = (b * Math.PI) / 180;
          _q.set(_p.x + Math.sin(rb) * r, 0, _p.z - Math.cos(rb) * r);
          _q.y = groundAt(ctx, _q.x, _q.z);
          const id = mt.drop({ target: _q.clone(), size: Math.random() < 0.25 ? 'big' : 'small', from: b, angle: Math.max(25, Math.min(60, el)), source: 'apocalypse' });
          return id ? 'quiet' : 'error: the meteor pool is full';
        });
      }
      add(A[4] + 22, 'the crack scars over', '', () => {
        this.omen.tau = 4;
        this.omen.seamTarget = 0.3;
        return 'quiet';
      });
    } else {
      add(A[4], 'silence', '', () => {
        this.sound('raid off');
        return '';
      });
    }

    // ── Aftermath ──
    add(A[5], 'aftermath: ash and silence', '', () => {
      this.releaseSky(10);
      ctx.features.meteors?.winter(AC.winter[0], AC.winter[1]);
      this.omen.tau = 6;
      this.omen.sunTarget = 0;
      this.omen.seamTarget = 0;
      this.omen.moonTarget = 0;
      this.restoreRate();
      if (this.finale !== 'quiet') this.sound('raid off');
      return ctx.features.meteors ? '' : 'error: F04 impact winter missing (the sky just clears)';
    }, { keep: true });
    add(A[5] + 10, 'aftermath: the end', '', () => {
      ctx.events.emit('toast', { text: 'The end. (God → World → Restore)', ms: 4200 });
      return 'quiet';
    });
    return L;
  }

  /** The moonfall plan: a target 15–25 km out toward the camera's view, the moon where the rock will come from. */
  private planMoon(): void {
    const { ctx } = this;
    const b = this.camBearing() + rand(-25, 25);
    const c = this.focus(_p);
    const d = rand(AC.moonfallKm[0], AC.moonfallKm[1]) * 1000;
    const rb = (b * Math.PI) / 180;
    const o = ctx.origin.offset;
    const angle = rand(35, 48);
    this.moon.ax = c.x + Math.sin(rb) * d + o.x;
    this.moon.az = c.z - Math.cos(rb) * d + o.z;
    this.moon.from = ((b % 360) + 360) % 360;
    this.moon.angle = angle;
    // the rock starts ~10 km up beyond the target: put the moon there, as seen from here
    const alt = 10000;
    const far = d + alt / Math.tan((angle * Math.PI) / 180);
    const el = (Math.atan2(alt, far) * 180) / Math.PI;
    this.omen.setMoon(this.moon.from, el);
  }
}

