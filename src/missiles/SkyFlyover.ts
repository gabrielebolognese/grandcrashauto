import * as THREE from 'three';
import { G } from '../core/Physics';
import type { GameContext } from '../game/contracts';
import type { PlaneTypeId } from '../plane/types';
import type { SkyPlane } from './AirTraffic';

const _r = new THREE.Vector3();
const _c = new THREE.Vector3();
const _g = new THREE.Vector3();
const _h = new THREE.Vector3();
const _right = new THREE.Vector3();

/** Size class per type: roar reach / loudness, wake strength. */
const SIZE: Record<PlaneTypeId, number> = { prop: 0.45, bizjet: 0.7, airliner: 1, jumbo: 1.45, viper: 0.9, hammerhead: 1, wraith: 0.85, bomber: 1.3, cargo: 1.0, seaplane: 0.5, flyingboat: 1.6, glider: 0.3, gyre: 1.15 };

/**
 * P04-b · LOW PASSES. Every real sky plane in an airport phase (take-off, approach, go-around, joining) that passes
 * within ~300 m of the camera roars: a tiny synth on the game's AudioContext (rising filtered rumble, a doppler-ish
 * drop, a stereo sweep across you, a turbine whine on jets). A go-around YOU caused (you sat on its runway) is a set
 * piece: slow-mo as it thunders over, the camera shakes, the phone buzzes, its wake kicks up a dust storm and rocks
 * your car. TODO(F11): the audio lane can take the roar over (event `skytraffic.goAround` + a flyby hook).
 */
export class SkyFlyover {
  private ac: AudioContext | null = null;
  private out: GainNode | null = null;
  private noise: AudioBuffer | null = null;
  private voices = 0;
  /** Real seconds of the set-piece slow-mo left. */
  private slowT = 0;
  private wake: SkyPlane | null = null;
  private wakeAt = 0;
  private wakeK = 0;

  constructor(private ctx: GameContext) {}

  /** Per frame while driving; `now` = the sky clock. */
  update(planes: readonly SkyPlane[], now: number): void {
    const { ctx } = this;
    if (this.slowT > 0) {
      this.slowT -= ctx.engine.realDt || 0.016;
      if (this.slowT <= 0) ctx.game.holdTimeScale('skytraffic.flyover', null);
    }
    if (this.wake && now >= this.wakeAt) {
      const p = this.wake;
      this.wake = null;
      this.blowWake(p, this.wakeK);
    }
    const cam = ctx.engine.camera;
    for (let i = 0; i < planes.length; i++) {
      const p = planes[i];
      const f = p.flight;
      if (!f || f.mode === 0 || p.hit || p.gone) continue;
      _r.subVectors(p.pos, cam.position);
      const vv = p.vel.lengthSq();
      if (vv < 100 || _r.lengthSq() > 9e6) continue;
      const tca = -_r.dot(p.vel) / vv;
      if (tca < 0 || tca > 3.2) continue;
      _c.copy(_r).addScaledVector(p.vel, tca); // where it is relative to you at the closest approach
      const miss = _c.length();
      const size = SIZE[p.type] ?? 1;
      const reach = 330 * size;
      if (miss < reach && now - f.roarT > 10) {
        f.roarT = now;
        this.roar(tca, size, 1 - miss / reach, p.type, cam);
      }
      if (f.mode === 3 && f.ga > 0 && f.why === 'blocked' && !f.fxDone && tca < 1.2 && miss < 230 && now - f.t3 < 60) {
        f.fxDone = true;
        this.setPiece(p, tca, miss, size, now);
      }
    }
  }

  /** The go-around you caused thunders over: slow-mo, shake, buzz; its wake lands a moment later. */
  private setPiece(p: SkyPlane, tca: number, miss: number, size: number, now: number): void {
    const { ctx } = this;
    const k = Math.max(0.3, 1 - miss / 230) * size;
    try {
      ctx.cameraRig.shake(Math.min(0.9, 0.35 + 0.35 * k), 1.6);
    } catch {
      /* no rig */
    }
    ctx.game.holdTimeScale('skytraffic.flyover', 0.4);
    this.slowT = 1.7;
    ctx.events.emit('vibrate', { pattern: [40, 30, 90, 30, 160] });
    this.wake = p;
    this.wakeAt = now + tca * 0.5 + 0.2;
    this.wakeK = k;
  }

  /** Its wake hits the ground under it: dust storm along the track, loose things (your car) shoved and rocked. */
  private blowWake(p: SkyPlane, k: number): void {
    const { ctx } = this;
    if (p.gone) return;
    let gy = 0;
    try {
      const g = ctx.world.groundHeightAt(p.pos.x, p.pos.z);
      gy = Number.isFinite(g) ? g : 0;
    } catch {
      gy = 0;
    }
    const agl = p.pos.y - gy;
    if (agl > 200) return;
    const fall = 1 - agl / 200;
    _g.set(p.pos.x, gy + 1, p.pos.z);
    try {
      ctx.physics.applyRadialImpulse(_g, 45 + 55 * k, (3 + 4 * k) * fall, G.PLAYER | G.PROP | G.DEBRIS | G.PARKED | G.NPC, 0.75);
    } catch {
      /* physics not ready */
    }
    _h.set(p.vel.x, 0, p.vel.z);
    if (_h.lengthSq() < 1) _h.set(0, 0, 1);
    _h.normalize();
    for (let j = -1; j <= 1; j++) {
      _c.copy(_h).multiplyScalar(j * 40).add(_g);
      ctx.fx.dust(_c, Math.min(2, 1 + k * fall));
    }
  }

  /** The game's AudioContext once unlocked (shared), at the sfx volume. */
  private ready(): boolean {
    const a = (this.ctx.audio as unknown as { ac?: AudioContext | null }).ac ?? null;
    if (!a || a.state !== 'running') return false;
    if (a !== this.ac) {
      this.ac = a;
      this.out = a.createGain();
      this.out.connect(a.destination);
      const len = Math.floor(a.sampleRate * 1.5);
      this.noise = a.createBuffer(1, len, a.sampleRate);
      const d = this.noise.getChannelData(0);
      // brown-ish noise: the deep rumble of big engines
      let last = 0;
      for (let i = 0; i < len; i++) {
        last = (last + 0.04 * (Math.random() * 2 - 1)) / 1.04;
        d[i] = last * 3.4;
      }
      this.voices = 0;
    }
    const s = this.ctx.settings.values;
    const lvl = s.muted ? 0 : s.masterVolume * s.sfxVolume;
    this.out!.gain.value = lvl * 0.85;
    return lvl > 0.001;
  }

  /** A low pass: peak loudness in `tca` s, a long rumbling tail, panned across you. */
  private roar(tca: number, size: number, near: number, type: PlaneTypeId, cam: THREE.Camera): void {
    if (this.voices >= 3 || !this.ready()) return;
    const a = this.ac!, out = this.out!;
    const t0 = a.currentTime;
    const peak = t0 + Math.max(0.15, tca);
    const end = peak + 3.2 + size;
    _right.set(1, 0, 0).applyQuaternion(cam.quaternion);
    const pan0 = THREE.MathUtils.clamp(_r.dot(_right) / Math.max(1, _r.length()), -1, 1) * 0.8;
    const vol = 0.22 + 0.78 * near * Math.min(1.4, size);
    const src = a.createBufferSource();
    src.buffer = this.noise;
    src.loop = true;
    src.playbackRate.setValueAtTime(1.05, t0);
    src.playbackRate.linearRampToValueAtTime(0.8, end); // doppler-ish drop after the pass
    const lp = a.createBiquadFilter();
    lp.type = 'lowpass';
    lp.Q.value = 0.9;
    lp.frequency.setValueAtTime(240, t0);
    lp.frequency.exponentialRampToValueAtTime(700 + 1500 * near, peak);
    lp.frequency.exponentialRampToValueAtTime(280, end);
    const g = a.createGain();
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(vol, peak);
    g.gain.exponentialRampToValueAtTime(vol * 0.35, peak + 1.3);
    g.gain.exponentialRampToValueAtTime(0.0001, end);
    const pn = a.createStereoPanner();
    pn.pan.setValueAtTime(pan0, t0);
    pn.pan.linearRampToValueAtTime(-pan0 * 0.7, peak + 1.1);
    src.connect(lp);
    lp.connect(g);
    g.connect(pn);
    pn.connect(out);
    // turbine whine (jets) / prop buzz on top, falling through the pass
    const osc = a.createOscillator();
    const prop = type === 'prop';
    osc.type = prop ? 'square' : 'sawtooth';
    const f0 = prop ? 118 : 1900 - 500 * Math.min(1, size);
    osc.frequency.setValueAtTime(f0 * 1.06, t0);
    osc.frequency.exponentialRampToValueAtTime(f0, peak);
    osc.frequency.exponentialRampToValueAtTime(f0 * 0.78, end);
    const bp = a.createBiquadFilter();
    bp.type = 'bandpass';
    bp.Q.value = prop ? 2 : 7;
    bp.frequency.value = f0;
    const og = a.createGain();
    const ov = vol * (prop ? 0.1 : 0.05);
    og.gain.setValueAtTime(0.0001, t0);
    og.gain.exponentialRampToValueAtTime(ov, peak);
    og.gain.exponentialRampToValueAtTime(0.0001, peak + 2.2);
    osc.connect(bp);
    bp.connect(og);
    og.connect(pn);
    src.start(t0);
    src.stop(end + 0.05);
    osc.start(t0);
    osc.stop(peak + 2.3);
    this.voices++;
    src.onended = () => {
      this.voices = Math.max(0, this.voices - 1);
      try {
        src.disconnect();
        lp.disconnect();
        g.disconnect();
        pn.disconnect();
        osc.disconnect();
        bp.disconnect();
        og.disconnect();
      } catch {
        /* already gone */
      }
    };
  }

  dispose(): void {
    if (this.slowT > 0) this.ctx.game.holdTimeScale('skytraffic.flyover', null);
    this.slowT = 0;
    this.wake = null;
    try {
      this.out?.disconnect();
    } catch {
      /* closed */
    }
    this.out = null;
    this.ac = null;
  }
}
