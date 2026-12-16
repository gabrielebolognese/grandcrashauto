import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { BC } from './config';
import { ST } from './skeleton';
import type { Skeletons } from './skeletons';
import type { WeepingFalls } from './weeping';

/**
 * B17-b · The bone wastes' sound (the def's `ambience.bed: ['moaningWind', 'ashHiss']` + rib whistles), a small
 * procedural synth on the game's AudioContext (the private `ctx.audio.ac` arenas / animals read; one looping noise
 * buffer feeds every voice):
 * - moaningWind: two resonant bands of noise gliding slowly between 150 and 420 Hz, swelling with the gusts;
 * - ashHiss: high hiss of ash over the dunes, louder in wind;
 * - rib whistles: within 260 m of a standing rib the wind sings through it, one high narrow band whose pitch follows
 *   the nearest rib's length (A minor pentatonic, like the bells), louder the closer and faster you pass;
 * - the Weeping Skull's roar (low rumble + spray hiss) by distance, swelling when it sobs.
 * Levels follow the bone wastes' presence at the camera (fade 3 s), Settings ambience volume, mute, and fade out in
 * pause / garage. TODO(F11): the audio lane may take these voices over (same inputs).
 */

interface Voices {
  src: AudioBufferSourceNode;
  moanA: BiquadFilterNode;
  moanB: BiquadFilterNode;
  moanG: GainNode;
  hissF: BiquadFilterNode;
  hissG: GainNode;
  whistleF: BiquadFilterNode;
  whistleF2: BiquadFilterNode;
  whistleG: GainNode;
  roarLP: BiquadFilterNode;
  roarBP: BiquadFilterNode;
  roarG: GainNode;
  sprayG: GainNode;
}

const _rel = new THREE.Vector3();

function pentatonic(f: number): number {
  const deg = [0, 3, 5, 7, 10, 12];
  const n = 12 * Math.log2(f / 55);
  const oct = Math.floor(n / 12);
  const r = n - oct * 12;
  let best = 0;
  for (const d of deg) if (Math.abs(d - r) < Math.abs(best - r)) best = d;
  return 55 * Math.pow(2, (oct * 12 + best) / 12);
}

export class BoneSound {
  private ac: AudioContext | null = null;
  private out: GainNode | null = null;
  private v: Voices | null = null;
  private presence = 0;
  private presT = 0;
  private want = 0;
  private ribT = 0;
  private ribD = Infinity;
  private ribLen = 200;
  private moanT = 0;
  private prev = new THREE.Vector3();
  private havePrev = false;
  private speed = 0;
  readonly stats = { on: false, ribD: -1, whistleHz: 0, presence: 0 };

  constructor(
    private ctx: GameContext,
    private skel: Skeletons,
    private falls: WeepingFalls,
  ) {}

  private ready(): boolean {
    const a = (this.ctx.audio as unknown as { ac?: AudioContext | null }).ac ?? null;
    if (!a || a.state !== 'running') return false;
    if (a !== this.ac) {
      this.ac = a;
      this.v = null;
      this.out = a.createGain();
      this.out.gain.value = 0;
      this.out.connect(a.destination);
    }
    return true;
  }

  private build(): Voices {
    const ac = this.ac!;
    const len = Math.floor(ac.sampleRate * 2);
    const buf = ac.createBuffer(1, len, ac.sampleRate);
    const d = buf.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
    const src = ac.createBufferSource();
    src.buffer = buf;
    src.loop = true;
    const bq = (type: BiquadFilterType, f: number, q: number): BiquadFilterNode => {
      const n = ac.createBiquadFilter();
      n.type = type;
      n.frequency.value = f;
      n.Q.value = q;
      return n;
    };
    const gain = (): GainNode => {
      const g = ac.createGain();
      g.gain.value = 0;
      g.connect(this.out!);
      return g;
    };
    const moanA = bq('bandpass', 220, 14);
    const moanB = bq('bandpass', 330, 16);
    const moanG = gain();
    src.connect(moanA).connect(moanG);
    src.connect(moanB).connect(moanG);
    const hissF = bq('highpass', 2600, 0.7);
    const hissP = bq('peaking', 6500, 1);
    hissP.gain.value = 5;
    const hissG = gain();
    src.connect(hissF).connect(hissP).connect(hissG);
    const whistleF = bq('bandpass', 880, 45);
    const whistleF2 = bq('bandpass', 880, 45);
    const whistleG = gain();
    src.connect(whistleF).connect(whistleF2).connect(whistleG);
    const roarLP = bq('lowpass', 650, 0.8);
    const roarG = gain();
    src.connect(roarLP).connect(roarG);
    const roarBP = bq('bandpass', 2200, 0.6);
    const sprayG = gain();
    src.connect(roarBP).connect(sprayG);
    src.start();
    return { src, moanA, moanB, moanG, hissF, hissG, whistleF, whistleF2, whistleG, roarLP, roarBP, roarG, sprayG };
  }

  /** Every frame in every state (uiUpdate). `sim` = the world simulates (not paused / garage). */
  tick(realDt: number, sim: boolean, near: boolean): void {
    const ctx = this.ctx;
    const cam = ctx.engine.camera.position;
    // presence: is the camera in the bone wastes (1 s cadence, faded over 3 s)
    if ((this.presT -= realDt) <= 0) {
      this.presT = 1;
      let w = 0;
      if (near) {
        try {
          w = ctx.terrain?.biomeDefAt?.(cam.x, cam.z)?.key === 'bones' ? 1 : 0;
        } catch {
          w = 0;
        }
      }
      this.want = w;
    }
    const target = sim ? this.want : 0;
    this.presence += (target - this.presence) * Math.min(1, realDt / 3);
    this.stats.presence = Math.round(this.presence * 100) / 100;
    // the focus speed (whistles sing louder as you rush past)
    const f = ctx.control?.active?.focus ?? cam;
    if (this.havePrev && realDt > 0) {
      const s = Math.sqrt((f.x - this.prev.x) ** 2 + (f.y - this.prev.y) ** 2 + (f.z - this.prev.z) ** 2) / realDt;
      if (s < 600) this.speed += (s - this.speed) * Math.min(1, realDt * 4);
    }
    this.prev.copy(f);
    this.havePrev = true;
    // the nearest rib (4 Hz)
    if ((this.ribT -= realDt) <= 0) {
      this.ribT = 0.25;
      this.nearestRib(cam);
    }
    const roarD = this.falls.falls.length ? this.falls.nearestDist(cam.x, cam.y, cam.z) : Infinity;
    const audible = this.presence > 0.003 || (sim && roarD < 1500);
    if (!audible) {
      if (this.out && this.out.gain.value > 0 && this.ac) this.out.gain.setTargetAtTime(0, this.ac.currentTime, 0.3);
      this.stats.on = false;
      return;
    }
    if (!this.ready()) return;
    const ac = this.ac!;
    if (!this.v) this.v = this.build();
    const v = this.v;
    const s = ctx.settings.values;
    const vol = s.muted ? 0 : s.masterVolume * s.ambienceVolume * BC.soundVolume;
    const t = ac.currentTime;
    this.out!.gain.setTargetAtTime(sim ? vol : 0, t, 0.25);
    this.stats.on = true;
    const wind = Math.max(0, ctx.env.weather?.windSpeed ?? 5);
    const gust = 0.7 + 0.3 * Math.sin(t * 0.31) * Math.sin(t * 0.137 + 1.3);
    const P = this.presence;
    // moaning wind: new glide targets every 3–6 s
    if ((this.moanT -= realDt) <= 0) {
      this.moanT = 3 + Math.random() * 3;
      const base = 150 + Math.random() * 200;
      v.moanA.frequency.setTargetAtTime(base, t, 1.6);
      v.moanB.frequency.setTargetAtTime(base * (1.45 + Math.random() * 0.12), t, 2.1);
    }
    v.moanG.gain.setTargetAtTime(P * (0.5 + 0.06 * wind) * gust * 0.9, t, 0.6);
    v.hissG.gain.setTargetAtTime(P * (0.03 + 0.012 * wind) * (0.6 + 0.4 * gust), t, 0.4);
    // rib whistle
    const prox = this.ribD < 260 ? 1 - this.ribD / 260 : 0;
    const wg = P * prox * prox * (0.25 + wind / 14 + this.speed / 70) * gust * 0.5;
    const hz = Math.max(300, Math.min(2400, pentatonic(Math.max(26, Math.min(340, BC.bellK / Math.max(20, this.ribLen)))) * 8));
    this.stats.whistleHz = Math.round(hz);
    v.whistleF.frequency.setTargetAtTime(hz, t, 0.4);
    v.whistleF2.frequency.setTargetAtTime(hz * 1.003, t, 0.4);
    v.whistleG.gain.setTargetAtTime(Math.min(1.6, wg * 6), t, 0.2);
    // the Weeping Skull
    const surge = this.falls.surgeLevel();
    const rk = Number.isFinite(roarD) ? 1 / (1 + (roarD / 110) ** 2) : 0;
    v.roarG.gain.setTargetAtTime(Math.min(1.4, rk * (1.1 + 1.2 * surge)), t, 0.3);
    v.sprayG.gain.setTargetAtTime(Math.min(0.6, rk * rk * (0.35 + 0.5 * surge)), t, 0.3);
  }

  private nearestRib(cam: THREE.Vector3): void {
    let best = Infinity;
    let len = this.ribLen;
    for (const sk of this.skel.near.values()) {
      if (!sk.ready || sk.bridge) continue;
      sk.toRelLocal(cam.x, cam.y, cam.z, _rel);
      if (_rel.x < sk.min.x - 300 || _rel.x > sk.max.x + 300 || _rel.z < sk.min.z - 300 || _rel.z > sk.max.z + 300) continue;
      for (const b of sk.bones) {
        if (b.def.role !== 'rib' || b.state !== ST.standing) continue;
        const d = sk.distTo(b, _rel.x, _rel.y, _rel.z);
        if (d < best) {
          best = d;
          len = b.len;
        }
      }
    }
    this.ribD = best;
    this.ribLen = len;
    this.stats.ribD = Number.isFinite(best) ? Math.round(best) : -1;
  }

  dispose(): void {
    const v = this.v;
    if (v) {
      try {
        v.src.stop();
        v.src.disconnect();
      } catch {
        /* gone */
      }
    }
    this.v = null;
    try {
      this.out?.disconnect();
    } catch {
      /* gone */
    }
    this.out = null;
  }
}
