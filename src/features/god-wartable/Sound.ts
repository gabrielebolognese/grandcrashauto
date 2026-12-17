import type { GameContext } from '../../game/contracts';

interface AudioInternals {
  ac?: AudioContext | null;
  mixer?: { buses?: { sfx?: { input?: AudioNode } } } | null;
}

type Out = { ac: AudioContext; dest: AudioNode };

/**
 * T2-N18 · war table sounds through the game's AudioContext + sfx bus: a low two-tone drone while the table is up
 * (fades in / out), selection ticks, order "acknowledged" chirps pitched by unit kind (planes high, trucks low),
 * countdown pips for the last 5 s of a synchronised arrival and a deep hit on first contact.
 */
export class TableSound {
  private drone: { o1: OscillatorNode; o2: OscillatorNode; g: GainNode } | null = null;

  constructor(private readonly ctx: GameContext) {}

  private out(): Out | null {
    const a = this.ctx.audio as unknown as AudioInternals;
    const ac = a?.ac;
    const dest = a?.mixer?.buses?.sfx?.input;
    if (!ac || !dest || ac.state !== 'running') return null;
    return { ac, dest };
  }

  private tone(o: Out, type: OscillatorType, f0: number, f1: number, t0: number, dur: number, vol: number): void {
    const { ac, dest } = o;
    const osc = ac.createOscillator();
    osc.type = type;
    osc.frequency.setValueAtTime(f0, t0);
    if (f1 !== f0) osc.frequency.exponentialRampToValueAtTime(Math.max(1, f1), t0 + dur);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(vol, t0 + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    osc.connect(g).connect(dest);
    osc.start(t0);
    osc.stop(t0 + dur + 0.05);
  }

  setDrone(on: boolean): void {
    const o = this.out();
    if (!o) return;
    const { ac, dest } = o;
    const t = ac.currentTime;
    if (on && !this.drone) {
      const g = ac.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.05, t + 1.2);
      const f = ac.createBiquadFilter();
      f.type = 'lowpass';
      f.frequency.value = 420;
      const o1 = ac.createOscillator();
      o1.type = 'sawtooth';
      o1.frequency.value = 55;
      const o2 = ac.createOscillator();
      o2.type = 'sine';
      o2.frequency.value = 82.6;
      o1.connect(f);
      o2.connect(f);
      f.connect(g).connect(dest);
      o1.start(t);
      o2.start(t);
      this.drone = { o1, o2, g };
    } else if (!on && this.drone) {
      const d = this.drone;
      this.drone = null;
      d.g.gain.cancelScheduledValues(t);
      d.g.gain.setValueAtTime(Math.max(0.0001, d.g.gain.value), t);
      d.g.gain.exponentialRampToValueAtTime(0.0001, t + 0.8);
      d.o1.stop(t + 0.9);
      d.o2.stop(t + 0.9);
    }
  }

  tick(n = 1): void {
    const o = this.out();
    if (!o) return;
    const t = o.ac.currentTime;
    this.tone(o, 'square', n > 1 ? 1500 : 1900, n > 1 ? 2200 : 1900, t, 0.05, 0.035);
  }

  /** Order acknowledged: one chirp per kind of unit in it. */
  ack(planes: boolean, heavy: boolean, cars: boolean, kamikaze: boolean): void {
    const o = this.out();
    if (!o) return;
    let t = o.ac.currentTime;
    if (cars) (this.tone(o, 'triangle', 700, 980, t, 0.12, 0.08), (t += 0.09));
    if (heavy) (this.tone(o, 'sawtooth', 260, 330, t, 0.16, 0.05), (t += 0.11));
    if (planes) (this.tone(o, 'sine', 1300, 1750, t, 0.14, 0.07), (t += 0.09));
    if (kamikaze) this.tone(o, 'sawtooth', 900, 140, t, 0.45, 0.05);
  }

  pip(last: boolean): void {
    const o = this.out();
    if (!o) return;
    this.tone(o, 'sine', last ? 1760 : 880, last ? 1760 : 880, o.ac.currentTime, last ? 0.35 : 0.1, 0.09);
  }

  contact(): void {
    const o = this.out();
    if (!o) return;
    const t = o.ac.currentTime;
    this.tone(o, 'sine', 120, 38, t, 1.4, 0.3);
    this.tone(o, 'triangle', 240, 60, t, 0.6, 0.12);
  }

  dispose(): void {
    const d = this.drone;
    this.drone = null;
    try {
      d?.o1.stop();
      d?.o2.stop();
    } catch {
      /* stopped */
    }
  }
}
