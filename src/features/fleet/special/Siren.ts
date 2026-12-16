import type { GameContext } from '../../../game/contracts';
import type { FleetVehicle } from '../FleetVehicle';
import { GenVisual } from '../GenVisual';
import { LIGHT, type SpecialHook, type VehicleDef } from '../types';
import { audioOut, glide } from './audio';

/**
 * V02 · Sirens: the light bar / beacons flash red-blue through V01's LIGHT.beacon bit (instanced, no real lights),
 * V (`fleet.special`) toggles the driven police car / ambulance / fire truck, `fleet siren on` lights every service
 * vehicle in traffic. Event `'fleet.siren' {on, position}` for F11; fallback voice: a 2-oscillator WebAudio siren
 * (police wail, ambulance hi-lo, fire-truck growl) for the driven vehicle, else the nearest wailing one (muffled by
 * distance).
 */

export type SirenPattern = 'wail' | 'hilo' | 'fire';

export function hasSiren(def: VehicleDef): boolean {
  return def.special === 'siren' || def.special === 'firetruck';
}

export function sirenPattern(def: VehicleDef): SirenPattern {
  return def.id === 'ambulance' ? 'hilo' : def.id === 'firetruck' ? 'fire' : 'wail';
}

const PATTERNS: Record<SirenPattern, { center: number; depth: number; rate: number; lfo: OscillatorType; tone: OscillatorType }> = {
  wail: { center: 980, depth: 390, rate: 0.23, lfo: 'triangle', tone: 'sawtooth' },
  hilo: { center: 865, depth: 96, rate: 0.82, lfo: 'square', tone: 'square' },
  fire: { center: 620, depth: 300, rate: 0.13, lfo: 'triangle', tone: 'sawtooth' },
};

interface VoiceNodes {
  lfo: OscillatorNode; lfoG: GainNode; a: OscillatorNode; b: OscillatorNode; lp: BiquadFilterNode; out: GainNode;
}

class SirenVoice {
  private ac: AudioContext | null = null;
  private n: VoiceNodes | null = null;
  private pattern: SirenPattern | null = null;
  private quietT = 0;

  constructor(private readonly ctx: GameContext) {}

  /** Every frame: pattern + gain (0 = fade out, then tear down) + muffle 0..1. */
  set(pattern: SirenPattern | null, gain: number, muffle: number, dt: number): void {
    const o = audioOut(this.ctx);
    if (!o) {
      this.teardown();
      return;
    }
    if (!pattern || gain <= 0.001) {
      if (this.n) {
        glide(this.n.out.gain, 0, o.ac, 0.08);
        this.quietT += dt;
        if (this.quietT > 1.5) this.teardown();
      }
      return;
    }
    this.quietT = 0;
    if (!this.n || this.ac !== o.ac) this.build(o.ac, o.dest);
    const n = this.n!;
    if (pattern !== this.pattern) {
      const P = PATTERNS[pattern];
      this.pattern = pattern;
      n.lfo.type = P.lfo;
      n.lfo.frequency.value = P.rate;
      n.lfoG.gain.value = P.depth;
      n.a.type = P.tone;
      n.a.frequency.value = P.center;
      n.b.frequency.value = P.center * 1.006;
    }
    glide(n.out.gain, gain, o.ac, 0.06);
    glide(n.lp.frequency, 4200 - 3500 * Math.min(1, Math.max(0, muffle)), o.ac, 0.1);
  }

  private build(ac: AudioContext, dest: AudioNode): void {
    this.teardown();
    this.ac = ac;
    const lfo = ac.createOscillator();
    const lfoG = ac.createGain();
    const a = ac.createOscillator();
    const b = ac.createOscillator();
    b.type = 'triangle';
    const ga = ac.createGain();
    ga.gain.value = 0.5;
    const gb = ac.createGain();
    gb.gain.value = 0.45;
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 4200;
    lp.Q.value = 0.8;
    const out = ac.createGain();
    out.gain.value = 0;
    lfo.connect(lfoG);
    lfoG.connect(a.frequency);
    lfoG.connect(b.frequency);
    a.connect(ga).connect(lp);
    b.connect(gb).connect(lp);
    lp.connect(out).connect(dest);
    const t = ac.currentTime;
    lfo.start(t);
    a.start(t);
    b.start(t);
    this.n = { lfo, lfoG, a, b, lp, out };
    this.pattern = null;
  }

  teardown(): void {
    const n = this.n;
    if (!n) return;
    this.n = null;
    this.pattern = null;
    this.quietT = 0;
    try {
      n.lfo.stop();
      n.a.stop();
      n.b.stop();
    } catch {
      /* already stopped */
    }
    n.out.disconnect();
  }
}

export class Sirens {
  /** The driven vehicle's siren. */
  drivenOn = false;
  /** `fleet siren on`: every service vehicle (and new ones) wail. */
  allOn = false;
  readonly ai: FleetVehicle[] = [];
  private voice: SirenVoice;
  private drivenDef: VehicleDef | null = null;
  private frame = 0;

  constructor(private readonly ctx: GameContext) {
    this.voice = new SirenVoice(ctx);
  }

  /** SpecialHook part for a driven siren vehicle (V toggles). */
  hook(def: VehicleDef): SpecialHook {
    this.drivenDef = def;
    this.setDriven(this.allOn);
    return {
      label: ['Siren', 'Special 2'],
      icon: ['🚨', '✧'],
      onSpecial: () => this.setDriven(!this.drivenOn),
      update: () => {
        // the light bar dies with the car (exploded), comes back on reset if it was on
        const v = this.ctx.vehicle;
        const vis = v.visual;
        if (vis instanceof GenVisual) vis.setExtraLights(this.drivenOn && !v.state.exploded ? LIGHT.beacon : 0);
      },
      dispose: () => {
        const vis = this.ctx.vehicle.visual;
        if (vis instanceof GenVisual) vis.setExtraLights(0);
        if (this.drivenOn) this.ctx.events.emit('fleet.siren', { on: false, position: this.ctx.vehicle.state.position });
        this.drivenOn = false;
        this.drivenDef = null;
      },
    };
  }

  setDriven(on: boolean): void {
    if (on === this.drivenOn) return;
    this.drivenOn = on;
    this.ctx.events.emit('fleet.siren', { on, position: this.ctx.vehicle.state.position });
    if (on) this.ctx.events.emit('vibrate', { pattern: 30 });
  }

  /** `fleet siren on|off`: the driven one + every service vehicle out there. */
  setAll(on: boolean, vehicles: readonly FleetVehicle[]): number {
    this.allOn = on;
    for (const v of this.ai) if (v.alive && !v.dead) v.setLights(v.lights & ~LIGHT.beacon);
    this.ai.length = 0;
    if (on) for (const v of vehicles) this.add(v);
    if (this.drivenDef) this.setDriven(on);
    return this.ai.length + (this.drivenDef ? 1 : 0);
  }

  /** A new / existing vehicle joins the wailing traffic (only while allOn). */
  add(v: FleetVehicle): void {
    if (!this.allOn || !v.alive || v.dead || !hasSiren(v.def) || this.ai.includes(v)) return;
    v.setLights(v.lights | LIGHT.beacon);
    this.ai.push(v);
  }

  update(dt: number): void {
    const ctx = this.ctx;
    if (++this.frame % 20 === 0) {
      for (let i = this.ai.length - 1; i >= 0; i--) if (!this.ai[i].alive || this.ai[i].dead) this.ai.splice(i, 1);
    }
    let pattern: SirenPattern | null = null;
    let gain = 0;
    let muffle = 0;
    const v = ctx.vehicle;
    if (this.drivenOn && this.drivenDef && ctx.game.mode === 'car' && v.active && !v.state.exploded) {
      pattern = sirenPattern(this.drivenDef);
      gain = 0.1;
    } else if (this.ai.length) {
      const cam = ctx.engine.camera.position;
      let best: FleetVehicle | null = null;
      let bd = 160 * 160;
      for (const a of this.ai) {
        const d = a.position.distanceToSquared(cam);
        if (d < bd) {
          bd = d;
          best = a;
        }
      }
      if (best) {
        const d = Math.sqrt(bd);
        const k = 1 - d / 160;
        pattern = sirenPattern(best.def);
        gain = 0.1 * k * k;
        muffle = d / 160;
      }
    }
    this.voice.set(pattern, gain, muffle, dt);
  }

  /** Paused / garage: silence (update does not run then). */
  silence(dt: number): void {
    this.voice.set(null, 0, 0, dt);
  }

  get count(): number {
    return this.ai.length + (this.drivenOn ? 1 : 0);
  }

  dispose(): void {
    this.voice.teardown();
    this.ai.length = 0;
  }
}
