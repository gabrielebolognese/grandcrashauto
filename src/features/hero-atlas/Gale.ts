import * as THREE from 'three';
import RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import type { FarPlumes } from '../../fx/FarPlumes';
import type { AtlasSystem } from './AtlasSystem';
import { ATLAS } from './config';

const DEG = Math.PI / 180;
const _o = new THREE.Vector3();
const _d = new THREE.Vector3();
const _s = new THREE.Vector3();
const _e = new THREE.Vector3();
const _v = new THREE.Vector3();
const _b = new THREE.Vector3();
const _rot = { x: 0, y: 0, z: 0, w: 1 };
const _cp = { x: 0, y: 0, z: 0 };
const _imp = { x: 0, y: 0, z: 0 };
const _bt = { x: 0, y: 0, z: 0 };
const MAX_BODIES = 40;
/** Three bands of the cone (start m, end m, half-width m), one per 0.1 s tick in turn. */
const BANDS: [number, number, number][] = [[20, 180, 42], [180, 390, 88], [390, 600, 133]];

/**
 * T8-N01 · GALE BREATH (the surprise): from 80 m up Kestrel blows, a held hurricane gust down a 25° cone 600 m long.
 * Standing people tumble down the street like leaves (C03 via `npcs.ragdollBeam`, flying bodies via
 * `ragdolls.alongSegment`), crowds scatter (C04), cars slide and roll (≤ 40 bodies impulsed per tick within 150 m,
 * R04 traffic woken first), F10 far plumes lean hard away and nearby smoke columns thin out (`farPlumes.push`), glass
 * within 120 m bursts (D06), fires in the gust are blown out (R06 `fx.extinguish`). One spatial query per 0.1 s tick.
 * ≤ 6 s per breath, 8 % ki / s. Sound: a deep roaring wind (Audio's gale voice reads `on` / `k`).
 */
export class AtlasGale {
  on = false;
  /** Held by a key / button (stops on release); false = a timed command breath. */
  manual = false;
  /** The breath ran out while still held: wait for a release. */
  spent = false;
  /** 0..1 strength (rises over 0.6 s). */
  k = 0;
  private t = 0;
  private dur = 0;
  private tickT = 0;
  private band = 0;
  private glassT = 0;
  private visT = 0;
  private ball: RAPIER_T.Ball | null = null;
  private readonly seen = new Float64Array(MAX_BODIES); // T1 rule: Rapier handles are bit-cast f64s
  private nSeen = 0;
  private wakes = 0;
  private cosHalf = 1;
  private dv = 0;
  /** Session counts (status). */
  stats = { people: 0, bodies: 0, plumes: 0 };
  private readonly carFn = (col: RAPIER_T.Collider): boolean => this.onCollider(col);

  constructor(private ctx: GameContext, private sys: AtlasSystem) {}

  start(sec: number): string {
    const sys = this.sys;
    if (!sys.giant) return 'error: not in Atlas form';
    if (sys.wrestle.locked || sys.wrestle.suplexing) return 'error: busy wrestling';
    this.on = true;
    this.manual = !(sec > 0);
    this.dur = Math.min(ATLAS.galeMax, sec > 0 ? sec : ATLAS.galeMax);
    this.t = 0;
    this.k = 0;
    this.tickT = 0;
    this.band = 0;
    this.glassT = 0;
    sys.stats.gales++;
    sys.emit('gale', sys.pos, 1);
    sys.last = 'GALE BREATH';
    return `atlas: GALE BREATH for ${this.dur.toFixed(1)} s — people tumble like leaves, cars slide, smoke tears sideways`;
  }

  stop(): void {
    if (!this.on) return;
    this.on = false;
    this.k = 0;
    this.sys.emit('galeEnd', this.sys.pos, 1);
  }

  /** Mouth (LOCAL) and the gust direction (unit): along the look, tipped down onto the street. */
  private aim(): boolean {
    const sys = this.sys;
    const h = sys.hero();
    if (!h) return false;
    const s = h.state;
    const kk = sys.k;
    _o.set(sys.pos.x + Math.sin(s.yaw) * 0.08 * kk, sys.pos.y + 0.62 * kk, sys.pos.z + Math.cos(s.yaw) * 0.08 * kk);
    const pitch = Math.max(-0.6, Math.min(0.15, s.pitch - 0.12));
    const cp = Math.cos(pitch);
    _d.set(Math.sin(s.yaw) * cp, Math.sin(pitch), Math.cos(s.yaw) * cp);
    return true;
  }

  fixedStep(dt: number): void {
    if (!this.on) return;
    const sys = this.sys;
    if (!sys.giant) {
      this.stop();
      return;
    }
    this.t += dt;
    this.k = Math.min(1, this.t / 0.6);
    if (this.t >= this.dur) {
      this.stop();
      if (this.manual) this.spent = true;
      return;
    }
    this.tickT -= dt;
    if (this.tickT > 0) return;
    this.tickT = 0.1;
    if (!this.aim()) return;
    this.tick();
  }

  /** One 0.1 s tick of the gust: one band of the cone for people, the car ball, plumes, glass, fires. */
  private tick(): void {
    const ctx = this.ctx;
    const sys = this.sys;
    const A = ATLAS;
    const k = this.k;
    // the gust's ground track: under the mouth along the horizontal look
    const hx = _d.x, hz = _d.z;
    const hl = Math.sqrt(hx * hx + hz * hz) || 1;
    const fx = hx / hl, fz = hz / hl;
    const gx = sys.pos.x, gz = sys.pos.z;
    const gy = sys.floorAt(gx, gz);
    // people: this tick's band (standing → ragdolls, flying ones pushed on)
    const [b0, b1, w] = BANDS[this.band];
    this.band = (this.band + 1) % BANDS.length;
    _s.set(gx + fx * b0, gy + 1, gz + fz * b0);
    _e.set(gx + fx * b1, gy + 1, gz + fz * b1);
    const sp = (A.galePeople[0] + Math.random() * (A.galePeople[1] - A.galePeople[0])) * k;
    this.stats.people += ctx.npcs.ragdollBeam?.(_s.x, _s.y, _s.z, _e.x, _e.y, _e.z, w, sp, 14) ?? 0;
    _v.set(fx, 0.18, fz).normalize();
    ctx.ragdolls?.alongSegment?.(_s, _v, b1 - b0, w + 10, sp * 0.6);
    // static crowds in the band run (C04 converts the ones the gust reaches)
    _b.lerpVectors(_s, _e, 0.5);
    ctx.npcs.scare?.(_b, w + 40);
    // cars / props / debris: one ball query in front of him, ≤ 40 bodies
    this.carQuery(gx + fx * (A.galeCarR * 0.8), gy + 2, gz + fz * (A.galeCarR * 0.8), fx, fz, k);
    ctx.features.traffic?.panic(_b, 200);
    // plumes in the cone lean away, the near smoke columns clear
    const fp = (ctx.fx as unknown as { farPlumes?: FarPlumes | null }).farPlumes;
    if (fp) this.stats.plumes += fp.push(gx, gz, fx, fz, A.galeReach * 1.6, Math.cos(A.galeHalfDeg * 2 * DEG), 0.35 * k, 320);
    // glass in reach bursts, fires in the gust are blown out (twice a second)
    this.glassT -= 0.1;
    if (this.glassT <= 0) {
      this.glassT = 0.5;
      _b.set(gx + fx * (A.galeGlassR * 0.55), gy + 12, gz + fz * (A.galeGlassR * 0.55));
      ctx.features.glass?.shatterSphere(_b, A.galeGlassR * 0.5);
      _b.set(gx + fx * 220, gy, gz + fz * 220);
      ctx.fx.extinguish?.(_b, 180);
    }
  }

  private carQuery(cx: number, cy: number, cz: number, fx: number, fz: number, k: number): void {
    const ctx = this.ctx;
    const world = ctx.physics.world;
    if (!world) return;
    const r = ATLAS.galeCarR;
    if (!this.ball) this.ball = new RAPIER.Ball(r);
    else if (this.ball.radius !== r) this.ball.radius = r;
    this.nSeen = 0;
    this.wakes = 0;
    this.cosHalf = Math.cos(ATLAS.galeHalfDeg * 2.2 * DEG);
    // Δv per tick: spec 1 200 N·s/s per car ≈ a hurricane shove; read as m/s per tick × the car's mass
    this.dv = (ATLAS.galeCarImpulse / 1000) * k;
    _cp.x = cx;
    _cp.y = cy;
    _cp.z = cz;
    this.ox = this.sys.pos.x;
    this.oz = this.sys.pos.z;
    this.fx = fx;
    this.fz = fz;
    try {
      world.intersectionsWithShape(_cp, _rot, this.ball, this.carFn, undefined, groups(G.ALL, G.PARKED | G.PROP | G.DEBRIS));
    } catch {
      /* world rebuilt */
    }
    this.stats.bodies += this.nSeen;
  }
  private ox = 0;
  private oz = 0;
  private fx = 0;
  private fz = 1;

  private onCollider(col: RAPIER_T.Collider): boolean {
    if (this.nSeen >= MAX_BODIES) return false;
    const ctx = this.ctx;
    let body = col.parent();
    if (!body) return true;
    const t = body.translation(_bt);
    const dx = t.x - this.ox, dz = t.z - this.oz;
    const d = Math.sqrt(dx * dx + dz * dz);
    if (d < 1 || (dx * this.fx + dz * this.fz) / d < this.cosHalf) return true;
    if (!body.isDynamic()) {
      // R04 traffic: wake it into a physical car (≤ 6 per tick)
      if (this.wakes >= 6) return true;
      const tag = ctx.physics.tagOf(col.handle);
      if (tag?.kind !== 'parkedCar' || !ctx.features.traffic?.wake(col.handle)) return true;
      this.wakes++;
      body = col.parent();
      if (!body || !body.isDynamic()) return true;
    }
    const h = body.handle;
    for (let i = 0; i < this.nSeen; i++) if (this.seen[i] === h) return true;
    this.seen[this.nSeen++] = h;
    const m = body.mass();
    // weaker far away, a little lift so they slide and roll rather than grind
    const fall = 1 - Math.min(0.7, d / (ATLAS.galeCarR * 2));
    const dv = this.dv * fall;
    _imp.x = this.fx * dv * m;
    _imp.y = 0.18 * dv * m;
    _imp.z = this.fz * dv * m;
    body.applyImpulse(_imp, true);
    return true;
  }

  /** Per frame (real time): the visible breath (mist streaks from his mouth, dust racing along the street). */
  frame(realDt: number): void {
    if (!this.on) return;
    const ctx = this.ctx;
    this.visT -= realDt;
    if (this.visT > 0) return;
    this.visT = 0.05;
    if (!this.aim()) return;
    const sys = this.sys;
    const k = this.k;
    _v.copy(_d).multiplyScalar(90 * k);
    _v.x += (Math.random() - 0.5) * 20;
    _v.y += (Math.random() - 0.5) * 12;
    _v.z += (Math.random() - 0.5) * 20;
    ctx.fx.mist?.(_o, _v, 7 * k);
    const dist = 40 + Math.random() * 400;
    const hl = Math.max(0.3, Math.sqrt(_d.x * _d.x + _d.z * _d.z));
    const gx = sys.pos.x + (_d.x * dist) / hl;
    const gz = sys.pos.z + (_d.z * dist) / hl;
    _b.set(gx + (Math.random() - 0.5) * dist * 0.3, sys.floorAt(gx, gz) + 1.5, gz + (Math.random() - 0.5) * dist * 0.3);
    ctx.fx.dust(_b, 3 + 3 * k, 0xd8ccb4);
    sys.shake(0.03 * k);
  }

  dispose(): void {
    this.stop();
    this.ball = null;
  }
}
