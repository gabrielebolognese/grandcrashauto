import './hero.css';
import type { GameContext, ModeCardData } from '../../game/contracts';
import type { HeroState } from './types';

/** U03 card: the ki gauge's floor per form (the aura's strength), and its label. */
const FORM_KI: Record<string, number> = { base: 0.35, gold: 0.62, blue: 0.82, violet: 1 };
const FORM_LABEL: Record<string, string> = { base: '', gold: 'GOLD · ', blue: 'AZURE · ', violet: 'VIOLET · ' };

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

const HINT = 'hold Space: take off · Shift ×2: dash · click: punch / mouse look · Q slam · V blink · 1 2 3 forms · X burst · C camera';

/**
 * H01 · the hero readout (DOM, 0 draw calls). U03: speed + ki live in core's top-right mode card
 * (`ui.setModeCard('hero')`: big km/h, line "KI 80 %" / "CHARGING 64 %" / form, meter = ki 0..1: the form's aura,
 * raised by a Nova Beam / Sky Orb charge and a lightning soak). Under the top bar: a MACH badge past the sound barrier,
 * height over the ground, and a key hint for the first seconds on desktop. 6 Hz text writes, only on change.
 */
export class HeroHud {
  private readonly root: HTMLDivElement;
  private readonly speed: HTMLSpanElement;
  private readonly unit: HTMLElement;
  private readonly mach: HTMLSpanElement;
  private readonly alt: HTMLSpanElement;
  private readonly hint: HTMLDivElement;
  private t = 0;
  private hintT = 0;
  private shown = false;
  private last = { kmh: -1, mach: -1, alt: -1, on: false, rec: false, hint: true };
  /** Mode card: one reused object, strings rebuilt only when the rounded values change. */
  private readonly card: ModeCardData = { big: '0', unit: 'KM/H', line: 'KI 35 %', meter: 0.35 };
  private cKmh = -1;
  private cKi = -1;
  private cTag = '';
  /** Ki flare on top of the form floor (lightning soaked, bursts), decays in the card poll. */
  private flare = 0;
  private flareT = 0;

  constructor(private ctx: GameContext) {
    this.root = el('div', 'hero-hud');
    const sp = el('div', 'hh-speed');
    this.speed = el('span', '', '0');
    this.unit = el('b', '', 'km/h');
    sp.append(this.speed, this.unit);
    const sub = el('div', 'hh-sub');
    this.mach = el('span', 'hh-mach off', 'MACH 1.0');
    this.alt = el('span', '', '0 m');
    sub.append(this.mach, this.alt);
    this.hint = el('div', 'hh-hint', HINT);
    this.root.append(sp, sub, this.hint);
    // U03: the card shows the speed: the centre readout keeps MACH / altitude / the hint. fade-cine = gone in cinematics.
    this.root.classList.add('fade-cine', 'with-card');
    (document.getElementById('ui-root') ?? document.body).append(this.root);
    ctx.ui.setModeCard('hero', this.cardFn);
  }

  /** A ki surge (0..1) shows on the gauge for a moment (lightning soak, aura flare). */
  surge(k: number): void {
    this.flare = Math.max(this.flare, Math.min(1, k));
    this.flareT = performance.now();
  }

  /** T8-N01 Atlas: while set and returning data, this card replaces the hero's (ATLAS height + its ki). */
  cardOverride: (() => ModeCardData | null) | null = null;

  private readonly cardFn = (): ModeCardData | null => {
    const hero = this.ctx.hero;
    if (!hero?.active) return null;
    const ov = this.cardOverride?.();
    if (ov) return ov;
    const s = hero.state;
    const c = this.card;
    const kmh = Math.round(s.speed * 3.6);
    if (kmh !== this.cKmh) {
      this.cKmh = kmh;
      c.big = kmh.toLocaleString('en-US');
    }
    // ki: the form's aura floor, raised by what gathers now (beam / orb charge, a beam still firing, a surge)
    const floor = FORM_KI[s.form] ?? 0.35;
    const beams = this.ctx.features.heroBeams;
    const orb = this.ctx.features.heroOrb;
    let tag = '';
    let gather = 0;
    if (beams?.charging) {
      gather = beams.charge;
      tag = 'BEAM ';
    } else if (orb?.phase === 'gather') {
      gather = orb.charge;
      tag = 'ORB ';
    } else if (beams?.beamOn) {
      gather = beams.beamDur > 0 ? Math.max(0, 1 - beams.beamT / beams.beamDur) : 0;
      tag = 'FIRING ';
    }
    if (this.flare > 0) {
      const age = (performance.now() - this.flareT) / 1000;
      this.flare = age > 1.5 ? Math.max(0, this.flare - (age - 1.5) * 0.5) : this.flare;
    }
    const ki01 = Math.min(1, Math.max(floor, floor + (1 - floor) * gather, this.flare));
    const pct = Math.round(ki01 * 100);
    if (!tag) tag = FORM_LABEL[s.form] ?? '';
    if (pct !== this.cKi || tag !== this.cTag) {
      this.cKi = pct;
      this.cTag = tag;
      c.line = tag === 'BEAM ' || tag === 'ORB ' ? `${tag}CHARGING ${pct} %` : `${tag}KI ${pct} %`;
    }
    c.meter = ki01;
    return c;
  };

  /** First time the hero shows: the hint stays 9 s. */
  entered(): void {
    if (!this.shown) this.hintT = 9;
    this.shown = true;
  }

  update(realDt: number, on: boolean, s: Readonly<HeroState>): void {
    const L = this.last;
    if (on !== L.on) {
      L.on = on;
      this.root.classList.toggle('on', on);
    }
    if (!on) return;
    const rec = !!this.ctx.ui.recMode;
    if (rec !== L.rec) {
      L.rec = rec;
      this.root.classList.toggle('rec', rec);
    }
    if (this.hintT > 0) this.hintT -= realDt;
    const hint = this.hintT > 0;
    if (hint !== L.hint) {
      L.hint = hint;
      this.hint.classList.toggle('off', !hint);
    }
    this.t -= realDt;
    if (this.t > 0) return;
    this.t = 1 / 6;
    const kmh = Math.round(s.speed * 3.6);
    if (kmh !== L.kmh) {
      L.kmh = kmh;
      this.speed.textContent = kmh.toLocaleString('en-US');
    }
    const m = s.speed > 300 ? Math.round((s.speed / 343) * 100) / 100 : -1;
    if (m !== L.mach) {
      if ((m < 0) !== (L.mach < 0)) this.mach.classList.toggle('off', m < 0);
      L.mach = m;
      if (m > 0) this.mach.textContent = `MACH ${m.toFixed(2)}`;
    }
    const alt = s.mode === 'ground' ? 0 : Math.round(s.agl);
    if (alt !== L.alt) {
      L.alt = alt;
      this.alt.textContent = alt <= 0 ? (s.mode === 'ground' ? 'on foot' : '0 m') : alt >= 10000 ? `${(alt / 1000).toFixed(1)} km up` : `${alt.toLocaleString('en-US')} m up`;
    }
  }

  dispose(): void {
    this.ctx.ui.setModeCard('hero', null);
    this.root.remove();
  }
}
