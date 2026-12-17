import * as THREE from 'three';
import type { FeatureSave } from '../../core/Save';
import type { GameContext, HudButtonHandle } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { InterceptExternal, InterceptTarget } from '../../missiles/Intercept';
import type { MissileSystem } from '../../missiles/MissileSystem';
import { CONFIG } from '../../config';
import { isJet } from '../../plane/types';
import { SD } from './config';
import './shootdown.css';

const _fwd = new THREE.Vector3();
const _d = new THREE.Vector3();
const _p = new THREE.Vector3();

/** Short type names for the HUD ("Airliner", "Jumbo 747", "Private jet"…). */
const short = (p: InterceptTarget) => p.name.split(' · ')[0];
/** External candidates (the Halcyon's pods, N02-b), reused. */
const _ext: InterceptExternal[] = [];
const km = (m: number) => (m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m)} m`);

/**
 * P02 · SHOOT DOWN, the cockpit side: the candidate diamond over the sky plane nearest to the view centre (15° cone,
 * < 25 km), L / pad D-pad ← / phone r1 to start or cancel, V (or holding D-pad ←, or a long press on the phone
 * button) to cycle the candidates, the CINE letterbox + caption, radio-style callouts per phase and the kill tally.
 * The intercept itself (autopilot, CINE camera, handover) is src/missiles/Intercept.ts.
 */
export class ShootdownSystem implements FeatureSystem {
  readonly name = 'shootdown';
  /** The candidate sky plane id (diamond), or null. */
  cand: number | null = null;
  /** V / long-press pick (holds while valid). */
  private manual: number | null = null;
  /** Intercepting: another plane within 5° of the view centre (L retargets onto it), else null. */
  private alt: number | null = null;
  private manualT = 0;
  private pickT = 0;
  private padCycleAt = -1;
  private padStarted = false;
  private btn: HudButtonHandle | null = null;
  private btnKey = '';
  private btnT = 0;
  private el: HTMLDivElement | null = null;
  private lbl: HTMLSpanElement | null = null;
  private lblText = '';
  private shown = '';
  private x = -1;
  private y = -1;
  private bars: HTMLDivElement | null = null;
  private cap: HTMLDivElement | null = null;
  private cineOn = false;
  private radio: HTMLDivElement | null = null;
  private radioT = 0;
  /** "TOO LOW — RAM IT?": the plane a RAM is offered on (context button), seconds left. */
  private ramOffer: number | null = null;
  private ramOfferT = 0;
  private lblT = 0;
  /** Callouts already made for this target (bits: pursue 1, close 2, slot 4): the slot window may flicker. */
  private saidId = -1;
  private said = 0;
  private readonly save: FeatureSave<{ kills: number }>;

  constructor(private ctx: GameContext) {
    this.save = ctx.save.feature('shootdown', { kills: 0 });
    const inp = ctx.input;
    const P = ctx.planes;
    const seated = () => ctx.game.mode === 'plane' && P.active && !P.crashed && !ctx.walker?.active;
    // L in any plane (a civil one becomes a Viper first); the pad's D-pad ← only in a jet (civil planes keep it for
    // EXPLODE MIDDLE, U01's table)
    inp.registerAction('jet.shootDown', { label: 'SHOOT DOWN the marked plane / cancel', keys: ['KeyL'], touch: 'r1', modes: ['plane'], when: seated });
    inp.registerAction('jet.shootDownPad', {
      label: 'SHOOT DOWN / cancel (hold = next candidate)', pad: ['SPECIAL1'], modes: ['plane'], kind: 'hold',
      when: () => seated() && isJet(P.currentType ?? null),
    });
    this.btn = ctx.ui.addButton({
      id: 'jet.shootDown', slot: 'r1', label: 'SHOOT DOWN', icon: '🎯', modes: ['plane'], action: 'jet.shootDown', longPressMs: 450,
      visible: () => seated() && (this.cand !== null || this.ms()?.interceptor.active === true),
      active: () => this.ms()?.interceptor.active === true,
      onPress: () => this.toggle(),
      onLongPress: () => this.cycle(),
    });
    // too low to slot behind: offer a RAM instead (bottom-centre context button, 6 s)
    ctx.ui.addButton({
      id: 'jet.ramOffer', slot: 'context', label: 'RAM IT', icon: '💥', modes: ['plane'], priority: 20,
      visible: () => this.ramOffer !== null && this.ramOfferT > 0 && seated(),
      onPress: () => {
        const id = this.ramOffer;
        this.ramOffer = null;
        const ms = this.ms();
        if (id !== null && ms) ctx.events.emit('toast', { text: ms.ram(id), ms: 2200 });
      },
    });
    // V on an intact plane cycles the candidates (after a split V keeps switching wreck pieces)
    P.onCycleIntact = () => (seated() ? this.cycle() : false);
    ctx.events.on('shootdown.phase', (e) => this.onPhase(e.phase, e.targetId, e.name, e.reason));
    ctx.events.on('shootdown.kill', (e) => {
      this.save.update((d) => {
        d.kills++;
      });
      this.say(`SPLASH · ${e.name.toUpperCase()} · KILL ${this.save.data.kills}`, 3.2, 'kill');
    });
  }

  init(): void {}

  private ms(): MissileSystem | null {
    return (this.ctx.missiles as MissileSystem | undefined) ?? null;
  }

  private flying(): boolean {
    const { ctx } = this;
    const P = ctx.planes;
    return ctx.game.state === 'driving' && ctx.game.mode === 'plane' && P.active && !P.crashed && !ctx.walker?.active && !ctx.replay.active;
  }

  /** L / the phone button: start on the candidate, or cancel the running intercept. */
  toggle(): string {
    const ms = this.ms();
    if (!ms) return 'error: no sky traffic';
    const I = ms.interceptor;
    if (I.active) {
      // another plane right under the view centre: retarget onto it; else L = cancel
      if (this.alt !== null && this.alt !== I.id) return ms.shootDown(this.alt);
      I.stop('INTERCEPT OFF — the stick is yours');
      return 'intercept off';
    }
    const id = this.cand ?? I.designated;
    if (id === null) {
      this.ctx.events.emit('toast', { text: '🎯 No plane marked — look at one (the diamond), or V to cycle', ms: 1800 });
      return 'error: no plane marked';
    }
    const r = ms.shootDown(id);
    if (r.startsWith('error')) this.ctx.events.emit('toast', { text: r.slice(7), ms: 2000 });
    else this.manual = null;
    return r;
  }

  /** V / hold D-pad ← / long press: the next candidate (by angle from the view centre); intercepting = retarget. */
  cycle(): boolean {
    const ms = this.ms();
    if (!ms || !this.flying()) return false;
    const cam = this.ctx.engine.camera;
    cam.getWorldDirection(_fwd);
    const list: { id: number; a: number }[] = [];
    const I0 = ms.interceptor;
    const all: InterceptTarget[] = [...ms.traffic.planes, ...I0.externals(_ext)];
    for (const p of all) {
      if (p.hit) continue;
      _d.subVectors(I0.lookOf(p), cam.position);
      const dist = _d.length();
      if (dist < 30 || dist > SD.range) continue;
      list.push({ id: p.id, a: Math.acos(Math.max(-1, Math.min(1, _d.dot(_fwd) / dist))) });
    }
    if (!list.length) {
      this.ctx.events.emit('toast', { text: '🎯 No planes within 25 km', ms: 1400 });
      return true;
    }
    list.sort((a, b) => a.a - b.a);
    const I = ms.interceptor;
    const cur = I.active ? I.id : this.cand;
    const i = list.findIndex((x) => x.id === cur);
    const next = list[(i + 1) % list.length].id;
    this.manual = next;
    this.manualT = 0;
    this.cand = next;
    if (I.active && next !== I.id) ms.shootDown(next);
    else {
      const p = I.target(next);
      if (p) this.ctx.events.emit('toast', { text: `🎯 ${short(p)} · ${km(this.ctx.engine.camera.position.distanceTo(I.lookOf(p)))} — L = SHOOT DOWN`, ms: 1200 });
    }
    return true;
  }

  update(dt: number): void {
    const { ctx } = this;
    const inp = ctx.input;
    const ms = this.ms();
    if (inp.pressed('jet.shootDown')) this.toggle();
    // pad: tap = SHOOT DOWN / cancel; held = the next candidate every 0.7 s (only after a press that started one)
    if (inp.pressed('jet.shootDownPad')) {
      const was = ms?.interceptor.active === true;
      this.toggle();
      this.padStarted = !was && this.ms()?.interceptor.active === true; // re-read: toggle() just changed it
      this.padCycleAt = 0.55;
    }
    const held = inp.heldFor('jet.shootDownPad');
    if (inp.held('jet.shootDownPad') && this.padStarted && held >= this.padCycleAt) {
      this.padCycleAt = held + 0.7;
      this.cycle();
    }
    if (!inp.held('jet.shootDownPad')) this.padStarted = false;
    // candidates at 10 Hz
    this.pickT -= dt;
    if (this.pickT <= 0) {
      this.pickT = 0.1;
      this.pick();
    }
    this.manualT += dt;
  }

  /** The candidate: the running intercept's target, a V pick, a recent designation, else the plane nearest the view centre. */
  private pick(): void {
    const ms = this.ms();
    if (!ms || !this.flying()) {
      this.cand = null;
      this.manual = null;
      this.alt = null;
      return;
    }
    const I = ms.interceptor;
    const cam = this.ctx.engine.camera;
    cam.getWorldDirection(_fwd);
    const cosCone = Math.cos((SD.coneDeg * Math.PI) / 180);
    const cosTight = Math.cos((5 * Math.PI) / 180);
    let best: InterceptTarget | null = null;
    let bc = cosCone;
    const L = ms.traffic.planes;
    const E = I.externals(_ext);
    for (let i = 0, n = L.length + E.length; i < n; i++) {
      const p: InterceptTarget = i < L.length ? L[i] : E[i - L.length];
      if (p.hit || (I.active && p.id === I.id)) continue;
      _d.subVectors(I.lookOf(p), cam.position);
      const dist = _d.length();
      if (dist < 30 || dist > SD.range) continue;
      const c = _d.dot(_fwd) / dist;
      if (c > bc) {
        bc = c;
        best = p;
      }
    }
    if (I.active) {
      // intercepting: the diamond stays on its target; a plane within 5° of the view centre = L retargets onto it
      this.cand = I.id;
      this.alt = best && bc > cosTight ? best.id : null;
      return;
    }
    this.alt = null;
    if (this.manual !== null) {
      const m = I.target(this.manual);
      if (m && !m.hit && I.lookOf(m).distanceTo(cam.position) < SD.range && this.manualT < 30 && !(best && best.id !== m.id && bc > cosTight)) {
        this.cand = m.id;
        return;
      }
      this.manual = null;
    }
    if (I.designated !== null && !(best && best.id !== I.designated && bc > cosTight)) {
      const d = I.target(I.designated);
      if (d && !d.hit) {
        this.cand = d.id;
        return;
      }
    }
    this.cand = best?.id ?? null;
  }

  // ─────────────────────────────── HUD ───────────────────────────────
  uiUpdate(realDt: number): void {
    this.drawMark();
    this.drawCine();
    this.drawButton(realDt);
    if (this.ramOfferT > 0) this.ramOfferT -= realDt;
    this.lblT -= realDt;
    if (this.radio && this.radioT > 0) {
      this.radioT -= realDt;
      if (this.radioT <= 0) this.radio.classList.remove('on');
    }
  }

  private build(): void {
    const root = document.getElementById('ui-root') ?? document.body;
    const el = document.createElement('div');
    el.className = 'sd-mark';
    el.innerHTML = '<i class="sd-dia"></i><i class="sd-arrow">➤</i><span class="sd-lbl"></span>';
    root.append(el);
    this.el = el;
    this.lbl = el.querySelector('.sd-lbl');
    const r = document.createElement('div');
    r.className = 'sd-radio';
    root.append(r);
    this.radio = r;
  }

  /** The diamond: on the candidate / the intercepted plane; at the screen edge (an arrow) when it is off screen. */
  private drawMark(): void {
    const { ctx } = this;
    const ms = this.ms();
    const I = ms?.interceptor;
    const id = this.cand;
    const p = id !== null && ms ? I!.target(id) : null;
    const show = !!p && this.flying() && !ms!.viewing && !ms!.controlling;
    if (!show) {
      if (this.shown) {
        this.shown = '';
        this.el?.classList.remove('on');
      }
      return;
    }
    if (!this.el) this.build();
    const el = this.el!;
    const cam = ctx.engine.camera;
    const W = window.innerWidth, H = window.innerHeight;
    const look = I!.lookOf(p!);
    const dist = cam.position.distanceTo(look);
    _p.copy(look).project(cam);
    const on = _p.z < 1 && Math.abs(_p.x) < 0.96 && Math.abs(_p.y) < 0.94;
    let x: number, y: number, rot = 0;
    if (on) {
      x = ((_p.x + 1) / 2) * W;
      y = ((1 - _p.y) / 2) * H;
    } else {
      let ex = _p.x, ey = _p.y;
      if (_p.z > 1) {
        ex = -ex;
        ey = -ey;
      }
      const a = Math.atan2(-ey, ex);
      x = W / 2 + Math.cos(a) * W * 0.42;
      y = Math.max(90, Math.min(H - 120, H / 2 + Math.sin(a) * H * 0.4));
      rot = a;
    }
    const active = I!.active;
    const ph = active ? I!.phase : 'cand';
    const key = `${on ? 'on' : 'edge'}|${ph}`;
    if (key !== this.shown) {
      this.shown = key;
      el.className = `sd-mark on ${on ? '' : 'edge'} ${active ? `lock ph-${ph}` : ''}`;
    }
    if (Math.abs(x - this.x) > 0.5 || Math.abs(y - this.y) > 0.5 || !on) {
      this.x = x;
      this.y = y;
      el.style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px)`;
      if (!on) el.style.setProperty('--rot', `${rot.toFixed(3)}rad`);
    }
    if (this.lblT > 0 && this.lblText) return;
    this.lblT = 0.1;
    let text: string;
    if (!active) text = `${short(p!)} · ${km(dist)} · L`;
    else if (ph === 'pursue') text = `INTERCEPT · ${short(p!)} · ${km(I!.range)}`;
    else if (ph === 'close') text = `CLOSING · ${km(I!.range)} · ${I!.dv >= 0 ? '+' : ''}${Math.round(I!.dv * 3.6)} km/h`;
    else if (ph === 'slot') text = `SLOT · ${Math.round(I!.range)} m`;
    else text = `LOCKED · ${short(p!)} · ${Math.round(dist)} m`;
    if (active && this.alt !== null && ph !== 'yours') {
      // another plane under the view centre: L switches the intercept onto it
      const q = I!.target(this.alt);
      if (q) text += ` · L → ${short(q)}`;
    }
    if (text !== this.lblText && this.lbl) {
      this.lblText = text;
      this.lbl.textContent = text;
    }
  }

  /** CINE: letterbox (U03's ui.setCinematic when it exists, else our bars) + the caption. */
  private drawCine(): void {
    const { ctx } = this;
    const I = this.ms()?.interceptor;
    const on = !!I && I.cine;
    if (on === this.cineOn) {
      if (on && this.cap) {
        const left = Math.max(0, CONFIG.missiles.intercept.cineS - I!.cineT);
        if (left < 0.6) this.cap.classList.add('yours');
      }
      return;
    }
    this.cineOn = on;
    const u3 = (ctx.ui as unknown as { setCinematic?: (owner: string, on: boolean) => void }).setCinematic;
    if (typeof u3 === 'function') u3.call(ctx.ui, 'P02', on);
    else {
      // TODO(U03): local letterbox until ui.setCinematic lands
      if (!this.bars) {
        const b = document.createElement('div');
        b.className = 'sd-bars';
        b.innerHTML = '<i class="sd-bar top"></i><i class="sd-bar bot"></i>';
        (document.getElementById('ui-root') ?? document.body).append(b);
        this.bars = b;
      }
      this.bars.classList.toggle('on', on);
    }
    document.getElementById('ui-root')?.classList.toggle('cine-bars', on);
    if (!this.cap) {
      const c = document.createElement('div');
      c.className = 'sd-cap';
      (document.getElementById('ui-root') ?? document.body).append(c);
      this.cap = c;
    }
    if (on && I) {
      const p = I.target(I.id);
      this.cap.innerHTML = `<b>TARGET</b> · ${p ? short(p) : I.name} · ${Math.round(I.range)} m<span class="sd-yours">YOUR CONTROLS</span>`;
      this.cap.classList.remove('yours');
    }
    this.cap.classList.toggle('on', on);
  }

  /** The phone button: the marked plane and its distance; CANCEL while it flies you there. */
  private drawButton(realDt: number): void {
    const b = this.btn;
    if (!b) return;
    this.btnT -= realDt;
    if (this.btnT > 0) return;
    this.btnT = 0.2;
    const ms = this.ms();
    const I = ms?.interceptor;
    let label = 'SHOOT DOWN', icon = '🎯';
    if (I?.active) {
      label = 'CANCEL';
      icon = '✖';
    } else if (this.cand !== null && ms) {
      const p = I!.target(this.cand);
      if (p) label = `${short(p)} ${km(this.ctx.engine.camera.position.distanceTo(I!.lookOf(p)))}`;
    }
    const key = `${label}|${icon}`;
    if (key === this.btnKey) return;
    this.btnKey = key;
    b.setLabel(label);
    b.setIcon(icon);
  }

  /** Radio-style callouts (the touch nobody asked for): what the autopilot is doing, in pilot shorthand. */
  private onPhase(phase: string, id: number, name: string, reason: string): void {
    const T = name.toUpperCase();
    const ms = this.ms();
    const p = ms?.interceptor.target(id) ?? null;
    if (id !== this.saidId) {
      this.saidId = id;
      this.said = 0;
    }
    switch (phase) {
      case 'pursue': {
        if (this.said & 1) break;
        this.said |= 1;
        const me = this.ctx.planes.state.position;
        let what = 'CONVERTING TO ITS SIX';
        let dist = '';
        if (p) {
          const r = me.distanceTo(p.pos);
          dist = ` · ${km(r).toUpperCase()}`;
          _d.subVectors(me, p.pos);
          const sp = p.vel.length();
          const along = sp > 5 ? _d.dot(p.vel) / sp : 0;
          what = r > 8000 ? 'BURNER' : along < -0.3 * r ? 'IN PURSUIT' : 'CONVERTING TO ITS SIX';
        }
        this.say(`TALLY ONE · ${T}${dist} · ${what}`, 2.6);
        break;
      }
      case 'close':
        if (this.said & 2) break;
        this.said |= 2;
        this.say('ON ITS SIX · SPEED BRAKES · CLOSING', 2.2);
        break;
      case 'slot':
        if (this.said & 4) break;
        this.said |= 4;
        this.say('IN THE SLOT · MATCHING SPEED', 1.6);
        break;
      case 'yours':
        this.say(`YOUR CONTROLS · ${(this.ctx.weapons?.current?.name ?? 'GUNS').toUpperCase()} · LOCKED`, 2.4, 'yours');
        break;
      case 'off':
        if (reason) this.say(reason.toUpperCase(), 2);
        this.saidId = -1;
        if (reason.startsWith('TOO LOW')) {
          this.ramOffer = id;
          this.ramOfferT = 6;
        }
        break;
    }
  }

  private say(text: string, s: number, kind = ''): void {
    if (!this.radio) this.build();
    const r = this.radio!;
    r.textContent = `📻 ${text}`;
    r.className = `sd-radio on ${kind}`;
    this.radioT = s;
  }

  dispose(): void {
    const { ctx } = this;
    if (ctx.planes.onCycleIntact) ctx.planes.onCycleIntact = null;
    this.el?.remove();
    this.radio?.remove();
    this.bars?.remove();
    this.cap?.remove();
    this.btn?.remove();
    document.getElementById('ui-root')?.classList.remove('cine-bars');
  }

  /** Kills made with SHOOT DOWN (saved). */
  get kills(): number {
    return this.save.data.kills;
  }
}
