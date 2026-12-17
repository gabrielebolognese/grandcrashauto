import * as THREE from 'three';
import type { GameContext, TrailHandle } from '../../game/contracts';
import { libMaterial } from '../../core/materials';
import { CRASHLAB } from './config';
import { Geo } from './Geo';
import type { LabSite } from './Site';

/** Half length of the carriage (12 m long, 3 m wide). */
export const SLED_HALF = 6;

/**
 * T6-N02 · the rocket sled: a visual carriage (deck, skids, 4 nozzles; flames = a second emissive mesh scaled by the
 * burn) moved along the rail by a speed profile in RAIL metres (never a world position: floating-origin free).
 * Profile: 0 → Vc in T s with an ease-in (v = Vc·(t/T)²), cruise at Vc, the water brakes take it down to the test
 * speed V (Vc = the transit speed when the test is slower: a 120 km/h test doesn't crawl 1.4 km for 40 s), a final
 * run at V (rockets cut for the last `coast` m), stopped dead at `sStop`. `dir` −1 = the head-on sled on the far rail.
 */
export class Sled {
  readonly root = new THREE.Group();
  private flames: THREE.Mesh;
  private trail: TrailHandle | null = null;
  // profile (rail metres, game s)
  s = 0;
  sPrev = 0;
  v = 0;
  V = 0;
  /** Transit (cruise) speed m/s ≥ V, braking deceleration m/s², the final run at V (m). */
  Vc = 0;
  decel = 100;
  final = 40;
  braking = false;
  T = 1;
  t = 0;
  s0 = 0;
  sStop = 0;
  running = false;
  stopped = false;
  burn = 0;
  private sprayT = 0;

  constructor(private ctx: GameContext, private geo: { body: THREE.BufferGeometry; flame: THREE.BufferGeometry }, readonly dir: 1 | -1) {
    const body = new THREE.Mesh(geo.body, libMaterial('vc.glossy', ctx));
    body.castShadow = true;
    body.name = 'crashlab.sled';
    this.flames = new THREE.Mesh(geo.flame, libMaterial('emissive.neon'));
    this.flames.name = 'crashlab.flames';
    this.flames.visible = false;
    this.root.add(body, this.flames);
    this.root.userData.owner = 'crashlab';
    this.root.visible = false;
  }

  static buildGeo(): { body: THREE.BufferGeometry; flame: THREE.BufferGeometry } {
    const g = new Geo();
    const H = SLED_HALF;
    const deck = CRASHLAB.sled.deck;
    // skids over the rails, frame, deck plate, nose wedge, 4 rocket pods at the back
    for (const x of [0.75, -0.75]) g.box(x, 0.12, 0, 0.16, 0.12, H, 0x3a3f4a);
    g.box(0, 0.45, 0, 1.2, 0.2, H - 0.2, 0x4a4d57);
    g.box(0, deck - 0.09, 0, 1.5, 0.09, H, 0xf2c230);
    for (let z = -H + 1; z < H; z += 2) g.box(0, deck - 0.1, z, 1.52, 0.02, 0.15, 0x1d1e22);
    g.box(0, 0.6, H + 0.4, 1.3, 0.35, 0.4, 0xff7a6b, 0.5);
    for (const [x, y] of [[0.75, 0.55], [-0.75, 0.55], [0.75, -0.0], [-0.75, -0.0]]) {
      g.box(x, 0.45 + y * 0.6, -H - 0.6, 0.32, 0.32, 0.9, 0xd9d2c5);
      g.box(x, 0.45 + y * 0.6, -H - 1.6, 0.26, 0.26, 0.15, 0x1d1e22);
    }
    // a crash-test target sticker on both sides
    for (const x of [1.53, -1.53]) {
      g.box(x, deck - 0.45, 0, 0.02, 0.32, 0.32, 0x1d1e22).box(x * 1.002, deck - 0.45, 0, 0.02, 0.16, 0.16, 0xf2c230);
    }
    const f = new Geo();
    for (const [x, y] of [[0.75, 0.55], [-0.75, 0.55], [0.75, -0.0], [-0.75, -0.0]]) {
      f.box(x, 0.45 + y * 0.6, -H - 2.6, 0.2, 0.2, 1.0, 0xffd27a).box(x, 0.45 + y * 0.6, -H - 4.2, 0.12, 0.12, 0.8, 0xff7a3a);
    }
    return { body: g.build(), flame: f.build() };
  }

  /** Park at rail metre s (centre), stopped. */
  park(s: number): void {
    this.s = this.sPrev = this.s0 = s;
    this.v = 0;
    this.t = 0;
    this.running = false;
    this.stopped = false;
    this.burn = 0;
    this.endTrail();
  }

  /** Launch toward V (m/s): the transit profile fitted into the room before sStop (rail metre, centre). */
  launch(V: number, sStop: number): void {
    const S = CRASHLAB.sled;
    const room = Math.max(20, Math.abs(sStop - this.s));
    const final = Math.max(30, V * S.finalS);
    const decel = S.decel;
    const rampT = (vc: number) => Math.min(S.rampMax, Math.max(S.rampMin, (vc * 3.6) / S.rampK));
    let Vc = Math.max(V, S.transitKmh / 3.6);
    // shrink the transit speed until ramp + brakes + final run fit (the short head-on rail, a portable rail)
    for (let k = 0; k < 40 && Vc > V; k++) {
      const need = (Vc * rampT(Vc)) / 3 + (Vc * Vc - V * V) / (2 * decel) + final;
      if (need <= room) break;
      Vc = Math.max(V, Vc * 0.9);
    }
    let T = rampT(Vc);
    // a test faster than the room allows: squeeze the ramp (the old rule)
    T = Math.min(T, (3 * Math.max(20, room - final)) / Math.max(1, Vc));
    this.V = V;
    this.Vc = Vc;
    this.decel = decel;
    this.final = Vc > V ? final : 0;
    this.braking = false;
    this.T = Math.max(0.3, T);
    this.t = 0;
    this.v = 0;
    this.s0 = this.s;
    this.sStop = sStop;
    this.running = true;
    this.stopped = false;
  }

  /** One fixed step. Returns true on the step the water brakes stop it. */
  step(dt: number): boolean {
    this.sPrev = this.s;
    if (!this.running) return false;
    this.t += dt;
    const { V, Vc, T } = this;
    let left = (this.sStop - this.s) * this.dir;
    let v: number;
    if (this.t < T) {
      const k = this.t / T;
      v = Vc * k * k;
      this.burn = 1;
    } else if (this.braking || this.v > V + 1e-3) {
      const need = (this.v * this.v - V * V) / (2 * this.decel);
      if (this.braking || left - this.final <= need) {
        this.braking = true;
        v = Math.max(V, this.v - this.decel * dt);
        if (v <= V) this.braking = false;
        this.burn = 0;
      } else {
        v = Vc;
        this.burn = 0.55;
      }
    } else {
      v = V;
      this.burn = left > CRASHLAB.sled.coast ? 0.55 : 0;
    }
    this.v = v;
    const s = this.s + this.dir * v * dt;
    left = (this.sStop - s) * this.dir;
    if (left <= 0) {
      this.v = 0;
      this.running = false;
      this.stopped = true;
      this.braking = false;
      this.burn = 0;
      this.s = this.sStop;
      return true;
    }
    this.s = s;
    return false;
  }

  /** Game seconds from now to the stop at the current plan (a dry run of `step`; once per launch). */
  timeToStop(dt = 1 / 60): number {
    const keep = { s: this.s, sPrev: this.sPrev, v: this.v, t: this.t, running: this.running, stopped: this.stopped, burn: this.burn, braking: this.braking };
    let time = 0;
    if (!this.running) {
      this.running = true;
      this.stopped = false;
    }
    for (let i = 0; i < 60 * 180; i++) {
      time += dt;
      if (this.step(dt)) break;
    }
    Object.assign(this, keep);
    return time;
  }

  /** Draw at the interpolated rail position. */
  frame(site: LabSite, alpha: number, realDt: number): void {
    const s = this.sPrev + (this.s - this.sPrev) * alpha;
    const r = this.root;
    r.visible = true;
    site.toLocal(0, site.railY(s), s, r.position);
    site.quat(r.quaternion);
    if (this.dir < 0) r.quaternion.multiply(FLIP);
    const on = this.burn > 0.01;
    this.flames.visible = on;
    if (on) {
      const k = this.burn * (0.85 + Math.random() * 0.3);
      this.flames.scale.set(1, 1, k);
      if (!this.trail && this.ctx.fx.attachTrail) this.trail = this.ctx.fx.attachTrail(r, _off.set(0, 0.5, -SLED_HALF - 2), { fire: 1, smoke: 1, size: 1.6 });
      this.trail?.setIntensity(this.burn, 0.6 + this.burn * 0.4, 1.6);
    } else if (this.trail) this.endTrail();
    if (this.sprayT > 0) this.sprayT -= realDt;
  }

  /** Water brakes: a spray sheet out of both sides + steam. */
  spray(site: LabSite, v: number): void {
    const fx = this.ctx.fx;
    const p = site.toLocal(0, site.railY(this.s) + 0.4, this.s + this.dir * SLED_HALF, _p);
    const fw = site.forward;
    _vel.set(fw.x * v * 0.25 * this.dir, 6 + v * 0.04, fw.z * v * 0.25 * this.dir);
    fx.spraySheet?.(p, _vel, Math.min(2, 0.6 + v / 80));
    fx.splash?.({ position: p, velocity: _vel, size: Math.min(4, 1 + v / 60) });
    fx.steam?.(p, 2 + v / 60);
    this.sprayT = 1;
  }

  private endTrail(): void {
    this.trail?.stop();
    this.trail = null;
  }

  hide(): void {
    this.root.visible = false;
    this.flames.visible = false;
    this.endTrail();
  }

  dispose(): void {
    this.endTrail();
    this.root.removeFromParent();
  }
}

const FLIP = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI);
const _off = new THREE.Vector3();
const _p = new THREE.Vector3();
const _vel = new THREE.Vector3();
