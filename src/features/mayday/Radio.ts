import type { GameContext } from '../../game/contracts';

interface Line {
  who: string;
  text: string;
  s: number;
}

/**
 * T7-N05 · the radio: ATC / cockpit lines as DOM captions (bottom centre, `md-radio fade-cine`... kept on in cinematic
 * moments: they ARE the moment) and a synthesised radio on ctx.audio.ac: a squelch crackle + double beep per line, the
 * master-caution chime, the "whoop whoop" ground-proximity tone, and the RAT windmill whine while the engines are dead.
 */
export class Radio {
  private el: HTMLDivElement;
  private who: HTMLElement;
  private txt: HTMLElement;
  private q: Line[] = [];
  private cur: Line | null = null;
  private t = 0;
  private ac: AudioContext | null = null;
  private out: GainNode | null = null;
  private noise: AudioBuffer | null = null;
  private rat: { o: OscillatorNode; lfo: OscillatorNode; g: GainNode } | null = null;
  private ratLevel = 0;

  constructor(private ctx: GameContext) {
    const el = document.createElement('div');
    el.className = 'md-radio keep off';
    el.innerHTML = '<b></b><span></span>';
    document.body.appendChild(el);
    this.el = el;
    this.who = el.querySelector('b') as HTMLElement;
    this.txt = el.querySelector('span') as HTMLElement;
  }

  /** Queue a line ("TOWER", "Mayday mayday…"); urgent = jumps the queue. */
  say(who: string, text: string, s = 3.2, urgent = false): void {
    const l = { who, text, s };
    if (urgent) {
      this.q.unshift(l);
      this.cur = null;
      this.t = 0;
    } else if (this.q.length < 6) this.q.push(l);
  }

  clear(): void {
    this.q.length = 0;
    this.cur = null;
    this.el.classList.add('off');
  }

  /** realDt: captions run in real time (slow-mo must not freeze the radio). ratOn = engines dead, still flying. */
  update(realDt: number, ratOn: boolean): void {
    this.t -= realDt;
    if ((!this.cur || this.t <= 0) && this.q.length) {
      this.cur = this.q.shift()!;
      this.t = this.cur.s;
      this.who.textContent = this.cur.who;
      this.txt.textContent = this.cur.text;
      this.el.classList.remove('off');
      this.crackle(this.cur.who === 'TOWER' || this.cur.who === 'ATC' ? 2 : 1);
    } else if (this.cur && this.t <= 0) {
      this.cur = null;
      this.el.classList.add('off');
    }
    this.ratLevel += ((ratOn ? 1 : 0) - this.ratLevel) * Math.min(1, realDt * 0.8);
    this.updateRat();
  }

  private ready(): boolean {
    const a = (this.ctx.audio as unknown as { ac?: AudioContext | null }).ac ?? null;
    if (!a || a.state !== 'running') return false;
    if (a !== this.ac) {
      this.ac = a;
      this.out = a.createGain();
      this.out.connect(a.destination);
      const len = Math.floor(a.sampleRate * 0.5);
      this.noise = a.createBuffer(1, len, a.sampleRate);
      const d = this.noise.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
      this.rat = null;
    }
    const s = this.ctx.settings.values;
    this.out!.gain.value = s.muted ? 0 : s.masterVolume * s.sfxVolume * 0.55;
    return true;
  }

  /** Squelch: a band-passed noise burst + beeps. */
  crackle(beeps = 1): void {
    if (!this.ready()) return;
    const a = this.ac!;
    const t0 = a.currentTime;
    const src = a.createBufferSource();
    src.buffer = this.noise;
    const bp = a.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 1900;
    bp.Q.value = 0.8;
    const g = a.createGain();
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(0.35, t0 + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.28);
    src.connect(bp);
    bp.connect(g);
    g.connect(this.out!);
    src.start(t0);
    src.stop(t0 + 0.3);
    for (let i = 0; i < beeps; i++) this.tone(1050, t0 + 0.3 + i * 0.16, 0.1, 0.12, 'sine');
  }

  /** Master caution: two falling chimes. */
  chime(): void {
    if (!this.ready()) return;
    const t0 = this.ac!.currentTime;
    this.tone(880, t0, 0.35, 0.18, 'triangle');
    this.tone(660, t0 + 0.38, 0.45, 0.18, 'triangle');
  }

  /** "Whoop whoop": the ground-proximity siren sweep. */
  whoop(): void {
    if (!this.ready()) return;
    const a = this.ac!;
    const t0 = a.currentTime;
    for (let k = 0; k < 2; k++) {
      const o = a.createOscillator();
      o.type = 'square';
      const g = a.createGain();
      const s = t0 + k * 0.5;
      o.frequency.setValueAtTime(380, s);
      o.frequency.exponentialRampToValueAtTime(1150, s + 0.38);
      g.gain.setValueAtTime(0.0001, s);
      g.gain.exponentialRampToValueAtTime(0.08, s + 0.04);
      g.gain.exponentialRampToValueAtTime(0.0001, s + 0.42);
      o.connect(g);
      g.connect(this.out!);
      o.start(s);
      o.stop(s + 0.45);
    }
  }

  private tone(f: number, t0: number, dur: number, vol: number, type: OscillatorType): void {
    const a = this.ac!;
    const o = a.createOscillator();
    o.type = type;
    o.frequency.value = f;
    const g = a.createGain();
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(vol, t0 + 0.015);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    o.connect(g);
    g.connect(this.out!);
    o.start(t0);
    o.stop(t0 + dur + 0.02);
  }

  /** The ram-air turbine: a thin whine wobbling at the blade rate, faded in / out with ratLevel. */
  private updateRat(): void {
    if (this.ratLevel < 0.01 && !this.rat) return;
    if (!this.ready()) return;
    const a = this.ac!;
    if (!this.rat) {
      const o = a.createOscillator();
      o.type = 'sawtooth';
      o.frequency.value = 1180;
      const lfo = a.createOscillator();
      lfo.frequency.value = 17;
      const lg = a.createGain();
      lg.gain.value = 40;
      lfo.connect(lg);
      lg.connect(o.frequency);
      const f = a.createBiquadFilter();
      f.type = 'bandpass';
      f.frequency.value = 1300;
      f.Q.value = 3;
      const g = a.createGain();
      g.gain.value = 0;
      o.connect(f);
      f.connect(g);
      g.connect(this.out!);
      o.start();
      lfo.start();
      this.rat = { o, lfo, g };
    }
    this.rat.g.gain.value = 0.035 * this.ratLevel;
    if (this.ratLevel < 0.01) {
      try {
        this.rat.o.stop();
        this.rat.lfo.stop();
      } catch {
        /* stopped */
      }
      this.rat.g.disconnect();
      this.rat = null;
    }
  }

  dispose(): void {
    this.el.remove();
    if (this.rat) {
      try {
        this.rat.o.stop();
        this.rat.lfo.stop();
      } catch {
        /* stopped */
      }
      this.rat = null;
    }
    this.out?.disconnect();
  }
}
