import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { PassFace } from '../../highway/net/pass';
import { PASSCFG } from './config';

/**
 * T5-N09 · the valley echoes. While you are within `echoR` of a pass, every horn, hard crash and explosion within
 * `srcR` comes back 1–3 times from the pass's cliff faces: each echo is delayed by the real path source → face →
 * listener at 343 m/s, quieter (−8 / −14 / −20 dB) and darker (low-pass 1.8 / 1.2 / 0.8 kHz). Event-driven, ≤ 6
 * voices at once, everything on the game's AudioContext (no ConvolverNode): a horn is re-voiced by a small two-tone
 * synth that holds as long as the horn was held, a crash / blast by a filtered noise thump with a long tail.
 */

const DB = [-8, -14, -20];
const LP = [1800, 1200, 800];
const MAX_VOICES = 6;
const _a = new THREE.Vector3();

export type EchoKind = 'horn' | 'crash' | 'boom' | 'honk';

interface HornVoice {
  oscs: OscillatorNode[];
  g: GainNode;
  at: number;
}

export class PassEcho {
  private ac: AudioContext | null = null;
  private out: GainNode | null = null;
  private noise: AudioBuffer | null = null;
  private voices = 0;
  private horns: { voices: HornVoice[]; pressAt: number } | null = null;
  /** debug / state */
  readonly stats = { echoes: 0, last: 0, lastDelay: 0 };

  constructor(private ctx: GameContext) {}

  private ready(): boolean {
    const a = (this.ctx.audio as unknown as { ac?: AudioContext | null }).ac ?? null;
    if (!a || a.state !== 'running') return false;
    if (a !== this.ac) {
      this.ac = a;
      this.out = a.createGain();
      this.out.connect(a.destination);
      const len = Math.floor(a.sampleRate * 2);
      this.noise = a.createBuffer(1, len, a.sampleRate);
      const d = this.noise.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
    }
    const s = this.ctx.settings.values;
    const lvl = s.muted ? 0 : s.masterVolume * s.sfxVolume * PASSCFG.echoVolume;
    this.out!.gain.value = lvl;
    return lvl > 0.001;
  }

  /**
   * Paths source (LOCAL) → each face → listener (camera), shortest first, into `outD` (seconds) / `outG` (distance
   * gain): returns how many echoes (≤ 3). Faces are ABSOLUTE; `ox/oz` = origin offset.
   */
  private paths(src: THREE.Vector3, faces: readonly PassFace[], outD: number[], outG: number[]): number {
    const o = this.ctx.origin.offset;
    const cam = this.ctx.engine.camera.position;
    const sx = src.x + o.x, sz = src.z + o.z, sy = src.y;
    const lx = cam.x + o.x, lz = cam.z + o.z, ly = cam.y;
    const cand: [number, number][] = [];
    for (const f of faces) {
      // the face must look toward both the source and the listener (a wall behind you does not answer)
      if ((sx - f.x) * f.nx + (sz - f.z) * f.nz < -200 || (lx - f.x) * f.nx + (lz - f.z) * f.nz < -200) continue;
      const a = Math.sqrt((sx - f.x) ** 2 + (sz - f.z) ** 2 + (sy - f.y) ** 2);
      const b = Math.sqrt((lx - f.x) ** 2 + (lz - f.z) ** 2 + (ly - f.y) ** 2);
      cand.push([a + b, a]);
    }
    cand.sort((p, q) => p[0] - q[0]);
    const direct = Math.sqrt((sx - lx) ** 2 + (sz - lz) ** 2 + (sy - ly) ** 2);
    let n = 0;
    for (const [path] of cand) {
      if (n >= 3) break;
      // the echo arrives (path − direct) after the sound itself (the game plays the direct sound at once)
      const d = Math.max(0.35, Math.min(6.5, (path - direct) / 343 + 0.15));
      outD[n] = d;
      outG[n] = Math.min(1, 900 / (path + 300));
      n++;
    }
    return n;
  }

  private dd: number[] = [0, 0, 0];
  private gg: number[] = [0, 0, 0];

  /** A sound happened at `pos` (LOCAL). `power` 0..1+. */
  sound(kind: EchoKind, pos: THREE.Vector3, power: number, faces: readonly PassFace[]): void {
    if (!faces.length || !this.ready()) return;
    const n = this.paths(pos, faces, this.dd, this.gg);
    if (!n) return;
    const ac = this.ac!;
    const now = ac.currentTime;
    for (let k = 0; k < n; k++) {
      if (this.voices >= MAX_VOICES) break;
      const amp = Math.pow(10, DB[k] / 20) * this.gg[k] * Math.min(1.6, 0.35 + power);
      if (amp < 0.004) continue;
      const t0 = now + this.dd[k];
      if (kind === 'horn' || kind === 'honk') this.hornEcho(t0, amp, LP[k], kind === 'honk' ? 0.5 : 0.9, k);
      else this.thump(t0, amp, LP[k] * (kind === 'boom' ? 0.6 : 1), kind === 'boom' ? 2.6 : 0.8);
      this.stats.echoes++;
      this.stats.lastDelay = this.dd[0];
    }
    this.stats.last = performance.now();
  }

  private voice(dur: number): GainNode {
    const ac = this.ac!;
    this.voices++;
    const g = ac.createGain();
    g.gain.value = 0;
    g.connect(this.out!);
    window.setTimeout(() => {
      this.voices--;
      try {
        g.disconnect();
      } catch {
        /* gone */
      }
    }, (dur + 0.6) * 1000);
    return g;
  }

  private thump(t0: number, amp: number, lp: number, tail: number): void {
    const ac = this.ac!;
    const total = t0 - ac.currentTime + tail;
    const g = this.voice(total);
    const f = ac.createBiquadFilter();
    f.type = 'lowpass';
    f.frequency.value = lp;
    f.Q.value = 0.5;
    f.connect(g);
    const src = ac.createBufferSource();
    src.buffer = this.noise;
    src.playbackRate.value = 0.6;
    src.connect(f);
    g.gain.setValueAtTime(0, t0);
    g.gain.linearRampToValueAtTime(amp, t0 + 0.04);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0005, amp * 0.002), t0 + tail);
    src.start(t0);
    src.stop(t0 + tail + 0.05);
    // a low body under the noise
    const o = ac.createOscillator();
    o.type = 'sine';
    o.frequency.setValueAtTime(70, t0);
    o.frequency.exponentialRampToValueAtTime(32, t0 + tail * 0.6);
    const og = ac.createGain();
    og.gain.value = 0.9;
    o.connect(og).connect(g);
    o.start(t0);
    o.stop(t0 + tail);
  }

  private hornEcho(t0: number, amp: number, lp: number, hold: number, k: number): void {
    const ac = this.ac!;
    const total = t0 - ac.currentTime + hold + 4;
    const g = this.voice(total);
    const f = ac.createBiquadFilter();
    f.type = 'lowpass';
    f.frequency.value = lp;
    f.connect(g);
    const oscs: OscillatorNode[] = [];
    for (const fr of [349, 440]) {
      const o = ac.createOscillator();
      o.type = 'sawtooth';
      o.frequency.value = fr * (1 - 0.004 * k);
      o.connect(f);
      o.start(t0);
      oscs.push(o);
    }
    g.gain.setValueAtTime(0, t0);
    g.gain.linearRampToValueAtTime(amp * 0.5, t0 + 0.05);
    if (this.horns && k < 3) {
      // held horn: keep sounding until hornOff (≤ 4 s)
      this.horns.voices.push({ oscs, g, at: t0 });
      for (const o of oscs) o.stop(t0 + 4);
      g.gain.setValueAtTime(amp * 0.5, t0 + 3.8);
      g.gain.linearRampToValueAtTime(0, t0 + 4);
      return;
    }
    g.gain.setValueAtTime(amp * 0.5, t0 + hold);
    g.gain.linearRampToValueAtTime(0, t0 + hold + 0.12);
    for (const o of oscs) o.stop(t0 + hold + 0.15);
  }

  /** The player's horn: echoes start now (delayed) and hold until `hornOff`. */
  hornOn(pos: THREE.Vector3, faces: readonly PassFace[]): void {
    this.horns = { voices: [], pressAt: this.ac?.currentTime ?? 0 };
    this.sound('horn', _a.copy(pos), 1, faces);
  }

  hornOff(): void {
    const h = this.horns;
    this.horns = null;
    if (!h || !this.ac) return;
    const now = this.ac.currentTime;
    for (const v of h.voices) {
      // the echo of the release arrives as late as the echo of the press did
      const tEnd = Math.min(v.at + 4, Math.max(v.at + 0.25, now + (v.at - h.pressAt)));
      try {
        v.g.gain.cancelScheduledValues(tEnd);
        v.g.gain.setValueAtTime(v.g.gain.value, tEnd);
        v.g.gain.linearRampToValueAtTime(0, tEnd + 0.12);
        for (const o of v.oscs) o.stop(tEnd + 0.15);
      } catch {
        /* already stopped */
      }
    }
  }
}
