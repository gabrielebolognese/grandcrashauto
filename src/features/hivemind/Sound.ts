import type { GameContext } from '../../game/contracts';

/**
 * T7-N03 · the Hive's synth on the game's AudioContext (no assets): a swarm BUZZ (3 detuned saws through a band-pass,
 * pitch from the flock's mean speed, level from how many drones fly and how close their centroid is) and the
 * tick-tick-tick of impacts (tiny filtered noise cracks, ≤ 40 / s, spread over the frame so 600 hits rattle like hail).
 */
export class HiveSound {
  private ac: AudioContext | null = null;
  private out: GainNode | null = null;
  private noise: AudioBuffer | null = null;
  private oscs: OscillatorNode[] = [];
  private bp: BiquadFilterNode | null = null;
  private bed: GainNode | null = null;
  private tickBudget = 0;
  private lastLvl = 0;

  constructor(private ctx: GameContext) {}

  private ready(): boolean {
    const a = (this.ctx.audio as unknown as { ac?: AudioContext | null }).ac ?? null;
    if (!a || a.state !== 'running') return false;
    if (a !== this.ac) {
      this.ac = a;
      this.out = a.createGain();
      this.out.connect(a.destination);
      const len = Math.floor(a.sampleRate * 0.25);
      this.noise = a.createBuffer(1, len, a.sampleRate);
      const d = this.noise.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
      // the buzz bed
      this.bp = a.createBiquadFilter();
      this.bp.type = 'bandpass';
      this.bp.frequency.value = 900;
      this.bp.Q.value = 0.9;
      this.bed = a.createGain();
      this.bed.gain.value = 0;
      this.bp.connect(this.bed);
      this.bed.connect(this.out);
      this.oscs = [];
      const det = [0, 7, -11];
      for (const c of det) {
        const o = a.createOscillator();
        o.type = 'sawtooth';
        o.frequency.value = 190;
        o.detune.value = c * 3;
        o.connect(this.bp);
        o.start();
        this.oscs.push(o);
      }
    }
    const s = this.ctx.settings.values;
    const lvl = s.muted ? 0 : s.masterVolume * s.sfxVolume * 0.7;
    if (Math.abs(lvl - this.lastLvl) > 1e-3) {
      this.out!.gain.value = lvl;
      this.lastLvl = lvl;
    }
    return lvl > 0.001;
  }

  /** Every frame: flying = drones in the air (all hives), dist = camera → nearest flock centroid, speed = mean m/s. */
  update(realDt: number, flying: number, dist: number, speed: number, simulating: boolean): void {
    this.tickBudget = Math.min(6, this.tickBudget + realDt * 40);
    if (!this.ready()) return;
    const ac = this.ac!;
    const lvl = simulating && flying > 0 ? Math.min(0.5, Math.sqrt(flying) / 40) / (1 + dist / 60) : 0;
    const t = ac.currentTime;
    this.bed!.gain.setTargetAtTime(lvl, t, 0.12);
    const f = 150 + Math.min(220, speed * 2.6);
    for (let k = 0; k < this.oscs.length; k++) this.oscs[k].frequency.setTargetAtTime(f * (1 + k * 0.013), t, 0.2);
    this.bp!.frequency.setTargetAtTime(700 + speed * 14, t, 0.2);
  }

  /** An impact tick (rate-limited), d = distance from the camera (m). */
  tick(d: number, big = false): void {
    if (this.tickBudget < 1) return;
    this.tickBudget -= 1;
    if (!this.ready()) return;
    const ac = this.ac!;
    const g0 = (big ? 0.5 : 0.22) / (1 + d / 50);
    if (g0 < 0.004) return;
    const t = ac.currentTime + Math.random() * 0.03 + Math.min(1.5, d / 343);
    const src = ac.createBufferSource();
    src.buffer = this.noise;
    const f = ac.createBiquadFilter();
    f.type = 'bandpass';
    f.frequency.value = big ? 700 : 2200 + Math.random() * 1800;
    f.Q.value = 1.4;
    const g = ac.createGain();
    const dur = big ? 0.22 : 0.06;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(g0, t + 0.004);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(f);
    f.connect(g);
    g.connect(this.out!);
    src.start(t);
    src.stop(t + dur + 0.02);
  }

  /** The release whoosh (case opening) / recall chime. */
  chirp(up: boolean): void {
    if (!this.ready()) return;
    const ac = this.ac!;
    const t = ac.currentTime;
    const o = ac.createOscillator();
    o.type = 'triangle';
    o.frequency.setValueAtTime(up ? 420 : 1100, t);
    o.frequency.exponentialRampToValueAtTime(up ? 1300 : 380, t + 0.35);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.18, t + 0.03);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.4);
    o.connect(g);
    g.connect(this.out!);
    o.start(t);
    o.stop(t + 0.45);
  }

  dispose(): void {
    for (const o of this.oscs) {
      try {
        o.stop();
        o.disconnect();
      } catch {
        /* already stopped */
      }
    }
    this.oscs = [];
    this.out?.disconnect();
    this.ac = null;
  }
}
