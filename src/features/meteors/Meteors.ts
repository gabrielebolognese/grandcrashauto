import * as THREE from 'three';
import { CONFIG } from '../../config';
import { reportError } from '../../core/debugOverlay';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { G, RAPIER, groups } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { CELL, RAMP } from '../../fx/textures';
import type { SkyPlane } from '../../missiles/AirTraffic';
import type { PlaneVisual } from '../../plane/types';
import { MC, METEOR_SIZES, type MeteorSize, type MeteorSizeCfg } from './config';
import type { DropOptions, FlyingInfo, MeteorsApi, MeteorsStatus, ShowerOptions } from './events';
import { MeteorMesh } from './MeteorMesh';
import { aimMeteorSky, canSetSkyWeight, ImpactWinter, setSkyWeight } from './skies';
import type { SkyOverrideHandle } from '../../world/env/skyOverride';
import { Trail } from './Trail';
import { clamp, fxKit, groundAt, headingDir, qLevel, rr, waterAt } from './util';
import { len2, len3 } from '../../core/math';

/**
 * F04 · Meteorites (T4). Call a rock from space onto anything, or let them rain. A meteor is a kinematic visual on an
 * analytic arc (exact ETA, slight drama curve) until its first hit: each fixed step tests the segment it flew against
 * the ground / water heights, ONE physics ray (buildings, bridges, towers…), the sky planes + your plane and the
 * player on foot. Impact = F01 blast (+ F02 ring through it) + D04 crater (or a scorch/molten/rubble fallback) +
 * F10 plume + burning ejecta on ballistic arcs (each a small blast + mini crater) + a launched car on a near miss.
 * Big+ rocks may airburst at 2 km into burning fragments. An extinction rock becomes the sun for its last seconds (W07
 * `meteorSky`: the key light, the sky glow and the orange horizon swing toward it), then an impact winter (W07
 * `impactWinter`: ash lid, dim orange sun, ash fall; giants a lighter one) settles over everything. Draw calls: rocks,
 * sheaths, ribbons, 0 when idle. Particles go into the fx pools.
 */

/** Optional APIs of other lanes, duck-typed until they land. */
/** TODO(D04): ctx.craters. */
interface CratersLike {
  add?(o: { position: THREE.Vector3; radius: number; kind?: string; rim?: number; fire?: boolean; depth?: number; source?: string }): number;
}
/** TODO(F10): far plumes. */
interface PlumeFxLike {
  plume?(o: { position: THREE.Vector3; kind: string; height?: number; width?: number; life?: number }): number;
}

interface Meteor {
  active: boolean;
  id: number;
  size: MeteorSize;
  frag: boolean;
  source: string;
  /** On the analytic arc (else free ballistic flight: fragments, overshoot). */
  arc: boolean;
  S: THREE.Vector3;
  O: THREE.Vector3;
  N: THREE.Vector3;
  C: THREE.Vector3;
  T: THREE.Vector3;
  rho: number;
  alpha: number;
  dur: number;
  t: number;
  pos: THREE.Vector3;
  prev: THREE.Vector3;
  vel: THREE.Vector3;
  /** Rendered position last frame (heat trail particles are laid along last→now). */
  rend: THREE.Vector3;
  r: number;
  spinAxis: THREE.Vector3;
  spin: number;
  spinRate: number;
  seed: number;
  rib: number;
  breakAgl: number;
  skyId: number;
  playerPlane: boolean;
  /** Hunting the player on the ground (re-aims until `MC.homingCommit` s before impact). */
  homing: boolean;
  /** Pulsing impact marker on the ground (called rocks near the camera, hunters). */
  marker: boolean;
  markT: number;
  lastPlane: number;
  boomed: boolean;
  roared: boolean;
  minCam: number;
  trailAcc: number;
  lightT: number;
  agl: number;
  /** Fixed steps left before the ground under it is sampled again (high up: the drop since then is subtracted). */
  skip: number;
  groundT: number;
  /** Invisible scene object at the rock (the F03 director's subject: its anticipation lens looks back at it). */
  proxy: THREE.Object3D;
  /** T8 hook (T8-N10): held in a ki dome's shell (no stepping until redirect / release). */
  held: boolean;
}

const EJ = 64;
const MAXM = 16;
const UP = new THREE.Vector3(0, 1, 0);
const G_ACC = 9.81;
const DEG = Math.PI / 180;

const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();
const _d = new THREE.Vector3();
const _r = new THREE.Vector3();
const _w = new THREE.Vector3();
const _m4 = new THREE.Matrix4();
const _hitP = new THREE.Vector3();
const _hitV = new THREE.Vector3();
const _skyDir = new THREE.Vector3();
const _q = new THREE.Quaternion();

function newMeteor(): Meteor {
  const v = () => new THREE.Vector3();
  return {
    active: false, id: 0, size: 'small', frag: false, source: '', arc: true,
    S: v(), O: v(), N: v(), C: v(), T: v(), rho: 1, alpha: 0.05, dur: 1, t: 0,
    pos: v(), prev: v(), vel: v(), rend: v(), r: 1,
    spinAxis: v(), spin: 0, spinRate: 0, seed: 0, rib: -1, breakAgl: NaN, skyId: -1, playerPlane: false, homing: false, marker: false, markT: 0, lastPlane: -9,
    boomed: false, roared: false, minCam: Infinity, trailAcc: 0, lightT: 0, agl: 1e4, skip: 0, groundT: 0, proxy: new THREE.Object3D(), held: false,
  };
}

interface ShowerState {
  on: boolean;
  loop: boolean;
  follow: boolean;
  center: THREE.Vector3;
  radius: number;
  total: number;
  left: number;
  seconds: number;
  bigShare: number;
  giantShare: number;
  nextT: number;
  lastImpactAt: number;
}

export class Meteors implements FeatureSystem, MeteorsApi {
  readonly name = 'meteors';
  readonly mesh = new MeteorMesh();
  readonly trail = new Trail();
  /** Parent of the meteors' director proxies (a rock's proxy is attached while it flies). */
  private proxies = new THREE.Group();
  private ms: Meteor[] = [];
  private nextId = 1;
  private time = 0;
  private offs: (() => void)[] = [];
  private ray: RAPIER.Ray | null = null; // created on first use (after the physics WASM is up)
  private hitWater = false;
  private hitWhat = '';
  private impacts = 0;
  private airbursts = 0;
  private planesHit = 0;
  private last: MeteorsStatus['last'] = null;
  private roarUntil = 0;
  private rumbleT = 0;
  private ejectaBlastT = 0;
  private ejectaBlasts = 0;
  // extinction sky (W07 meteorSky) + the impact winter after big impacts (W07 impactWinter)
  private skyK = 0;
  private skyTarget = 0;
  private skyHandle: SkyOverrideHandle | null = null;
  /** The weight last given to skyHandle (re-weighed only when skyK moved: W07's lookup is a find()). */
  private skyW = 0;
  private readonly winterSky: ImpactWinter;
  // ── ejecta (SoA) ──
  private eA = new Uint8Array(EJ); // 0 free, 1 waiting to launch, 2 flying
  private eX = new Float32Array(EJ);
  private eY = new Float32Array(EJ);
  private eZ = new Float32Array(EJ);
  private ePX = new Float32Array(EJ);
  private ePY = new Float32Array(EJ);
  private ePZ = new Float32Array(EJ);
  private eVX = new Float32Array(EJ);
  private eVY = new Float32Array(EJ);
  private eVZ = new Float32Array(EJ);
  private eR = new Float32Array(EJ);
  private eDelay = new Float32Array(EJ);
  private eT = new Float32Array(EJ);
  private eSpin = new Float32Array(EJ);
  private eAcc = new Float32Array(EJ);
  private eSeed = new Float32Array(EJ);
  private eRend = new Float32Array(EJ * 3);
  /** Last sampled ground under each chunk (sampled only when it gets near). */
  private eG = new Float32Array(EJ);
  private sh: ShowerState = {
    on: false, loop: false, follow: true, center: new THREE.Vector3(), radius: 1200, total: 0, left: 0, seconds: 30,
    bigShare: 0.15, giantShare: 0, nextT: 0, lastImpactAt: -1e9,
  };

  constructor(readonly ctx: GameContext) {
    for (let i = 0; i < MAXM; i++) this.ms.push(newMeteor());
    this.winterSky = new ImpactWinter(ctx);
  }

  // ───────────────────────────── lifecycle ─────────────────────────────
  init(): void {
    const { ctx } = this;
    this.mesh.addTo(ctx.engine.scene);
    ctx.engine.scene.add(this.trail.mesh);
    this.proxies.name = 'meteors.proxies';
    this.proxies.userData.noOriginShift = true; // proxies are re-placed from the (shifted) rocks every frame
    ctx.engine.scene.add(this.proxies);
    this.applyQuality();
    const ev = ctx.events;
    this.offs.push(
      ev.on('qualityChanged', () => this.applyQuality()),
      ev.on('originShift', ({ delta }) => this.onShift(delta.x, delta.z)),
      ev.on('carReset', (e) => void (e.keepScene || this.cancelAll())),
    );
  }

  private applyQuality(): void {
    this.trail.enabled = qLevel(this.ctx) !== 'low';
  }

  private get cap(): number {
    return Math.min(MAXM, MC.pool[qLevel(this.ctx)] ?? 10);
  }

  private get ejectaCap(): number {
    return Math.min(EJ, MC.ejecta.max[qLevel(this.ctx)] ?? 40);
  }

  private onShift(dx: number, dz: number): void {
    for (const m of this.ms) {
      if (!m.active) continue;
      for (const v of [m.S, m.O, m.T, m.pos, m.prev, m.rend]) {
        v.x -= dx;
        v.z -= dz;
      }
    }
    for (let i = 0; i < EJ; i++) {
      if (!this.eA[i]) continue;
      this.eX[i] -= dx;
      this.eZ[i] -= dz;
      this.ePX[i] -= dx;
      this.ePZ[i] -= dz;
      this.eRend[i * 3] -= dx;
      this.eRend[i * 3 + 2] -= dz;
    }
    if (!this.sh.follow) {
      this.sh.center.x -= dx;
      this.sh.center.z -= dz;
    }
    this.trail.shift(dx, dz);
  }

  dispose(): void {
    for (const o of this.offs) o();
    this.offs.length = 0;
    this.releaseSky();
    this.winterSky.dispose();
    this.mesh.dispose();
    this.trail.dispose();
    this.proxies.removeFromParent();
  }

  // ───────────────────────────── helpers ─────────────────────────────
  private cfg(size: MeteorSize): MeteorSizeCfg {
    return MC.sizes[size] ?? MC.sizes.small;
  }

  /** Where the player is (plane, on foot / hero / any playable, car, else the camera), LOCAL. */
  playerPos(out: THREE.Vector3): THREE.Vector3 {
    const { ctx } = this;
    if (ctx.game.mode === 'plane' && ctx.planes.active) return out.copy(ctx.planes.state.position);
    if (ctx.walker?.focus) return out.copy(ctx.walker.focus);
    if (ctx.game.mode === 'car' && ctx.vehicle.active) return out.copy(ctx.vehicle.state.position);
    const f = ctx.control?.active?.focus;
    if (f) return out.copy(f);
    if (ctx.vehicle.active) return out.copy(ctx.vehicle.state.position);
    return out.copy(ctx.engine.camera.position);
  }

  /** Top surface at x,z: water if above the ground there. Sets this.hitWater. */
  private surface(x: number, z: number): number {
    const g = groundAt(this.ctx, x, z);
    const w = waterAt(this.ctx, x, z);
    this.hitWater = w !== null && w > g;
    return this.hitWater ? (w as number) : g;
  }

  private find(id: number): Meteor | null {
    for (const m of this.ms) if (m.active && m.id === id) return m;
    return null;
  }

  get flyingCount(): number {
    let n = 0;
    for (const m of this.ms) if (m.active) n++;
    return n;
  }

  get showering(): boolean {
    return this.sh.on;
  }

  positionOf(id: number): THREE.Vector3 | null {
    return this.find(id)?.pos ?? null;
  }

  /** Seconds until a meteor lands (exact on the arc, estimated in free flight). */
  private etaOf(m: Meteor): number {
    if (m.arc) return Math.max(0, m.dur - m.t);
    const vy = -m.vel.y;
    return vy > 1 ? Math.max(0, m.agl / vy) : 99;
  }

  // ───────────────────────────── the API ─────────────────────────────
  drop(o: DropOptions): number {
    try {
      return this.dropInner(o);
    } catch (err) {
      reportError('[meteors] drop failed', err);
      return 0;
    }
  }

  private slot(): Meteor | null {
    let n = 0;
    let free: Meteor | null = null;
    for (const m of this.ms) {
      if (m.active) n++;
      else if (!free) free = m;
    }
    return n < this.cap ? free : null;
  }

  private dropInner(o: DropOptions): number {
    const { ctx } = this;
    const size: MeteorSize = o.size && METEOR_SIZES.includes(o.size) ? o.size : 'big';
    const sc = this.cfg(size);
    const m = this.slot();
    if (!m || !o.target || !Number.isFinite(o.target.x) || !Number.isFinite(o.target.z)) return 0;
    const eta = clamp(o.eta !== undefined && Number.isFinite(o.eta) ? o.eta : sc.flight, 1.2, 120);
    const theta = clamp(o.angle !== undefined && Number.isFinite(o.angle) ? o.angle : rr(MC.entryMin, MC.entryMax), 8, 88) * DEG;
    // target: the surface there (ground or water) unless it is a point in the air (planes)
    const T = m.T.copy(o.target);
    if (!o.air) T.y = this.surface(T.x, T.z);
    m.groundT = o.air ? this.surface(T.x, T.z) : T.y;
    // where it comes from: given, or in front of the camera (beyond the target as seen from the camera)
    let from = o.from;
    if (from === undefined || !Number.isFinite(from)) {
      const cam = ctx.engine.camera.position;
      _a.set(T.x - cam.x, 0, T.z - cam.z);
      if (_a.lengthSq() < 60 * 60) {
        ctx.engine.camera.getWorldDirection(_a);
        _a.y = 0;
        if (_a.lengthSq() < 1e-6) _a.set(0, 0, -1);
      }
      _a.normalize();
      from = Math.atan2(_a.x, -_a.z) / DEG + rr(-MC.frontCone, MC.frontCone);
    }
    const h = headingDir(from);
    const cosT = Math.cos(theta), sinT = Math.sin(theta);
    // chord direction (down toward the target) and length: speed × eta, never starting lower than 60 % of its altitude
    const C = m.C.set(-h.x * cosT, -sinT, -h.z * cosT).normalize();
    let L = sc.speed * eta;
    const minH = 0.6 * sc.alt;
    if (L * sinT < minH) L = minH / sinT;
    m.S.copy(T).addScaledVector(C, -L);
    // the arc bulges up: it starts a little shallower than the chord and ends a little steeper
    const N = m.N.copy(UP).addScaledVector(C, -C.y).normalize();
    m.alpha = Math.max(0.002, MC.curve * DEG);
    m.rho = L / (2 * Math.sin(m.alpha));
    m.O.copy(m.S).add(T).multiplyScalar(0.5).addScaledVector(N, -m.rho * Math.cos(m.alpha));
    m.dur = eta;
    m.t = 0;
    m.arc = true;
    this.arcAt(m, 0, m.pos, m.vel);
    m.prev.copy(m.pos);
    m.rend.copy(m.pos);
    m.active = true;
    m.id = this.nextId++;
    m.size = size;
    m.frag = false;
    m.source = o.source ?? 'api';
    m.r = sc.rock * 0.5;
    this.spinUp(m);
    m.skyId = o.skyPlaneId ?? -1;
    // P04: an aimed-at flight stays (or becomes) a real plane until the rock gets there
    if (m.skyId >= 0) this.ctx.skyTraffic?.pin(m.skyId, 90);
    m.playerPlane = !!o.playerPlane;
    m.homing = !!o.homing && !o.air;
    m.marker = m.homing || m.source !== 'shower';
    m.markT = 0;
    m.lastPlane = -9;
    m.boomed = false;
    m.roared = false;
    m.minCam = Infinity;
    m.trailAcc = 0;
    m.lightT = 0;
    m.agl = m.pos.y - m.groundT;
    m.skip = 0;
    // airburst: big+ only, 30 % of the random ones (scripted drops say so explicitly)
    m.breakAgl = NaN;
    const chance = o.breakup === true ? 1 : o.breakup === false ? 0 : MC.breakupChance;
    if ((size === 'big' || size === 'giant') && Math.random() < chance) {
      const alt = MC.breakupAlt * rr(0.85, 1.15);
      if (m.agl > alt + 150) m.breakAgl = alt;
    }
    m.rib = this.trail.alloc(this.time, {
      w0: sc.rock * sc.ribbonW, grow: sc.ribbonGrow, life: sc.ribbonLife, hot: clamp(0.3 + sc.rock * 0.012, 0.3, 1.3),
      dark: size === 'extinction' ? 0.55 : size === 'giant' ? 0.3 : 0.08, seg: Math.max(6, L / 220),
    });
    this.trail.record(m.rib, m.pos.x, m.pos.y, m.pos.z, this.time);
    // the world hears about it: F03 director (anticipation shot), F14 music, F11, E-series
    ctx.events.emit('meteorIncoming', { id: m.id, position: T, from: m.S, eta, size, source: m.source });
    m.proxy.position.copy(m.pos);
    this.proxies.add(m.proxy);
    // F03: a called rock asks the director for the anticipation shot; shower rocks (big+) feed its interest queue
    const radius = sc.crater;
    const yours = m.homing || m.playerPlane; // you need your own camera to dodge it: no cutaway
    if (yours) {
      /* the impact ring and the roar are the warning */
    } else if (m.source !== 'shower' && ctx.director) {
      try {
        ctx.director.request({ position: T.clone(), kind: 'meteor', prefer: 'side', subject: m.proxy, predictedAt: eta, duration: 6, radius });
      } catch (err) {
        reportError('[meteors] director.request failed', err);
      }
    } else if (m.source !== 'shower' || size !== 'small') {
      ctx.events.emit('bigMoment', { position: T.clone(), score: size === 'small' ? 0.9 : 1.2, kind: 'meteor', subject: m.proxy, predictedAt: eta, radius });
    }
    return m.id;
  }

  private spinUp(m: Meteor): void {
    m.spinAxis.set(rr(-1, 1), rr(-1, 1), rr(-1, 1));
    if (m.spinAxis.lengthSq() < 1e-4) m.spinAxis.set(0, 1, 0);
    m.spinAxis.normalize();
    m.spin = rr(0, Math.PI * 2);
    m.spinRate = rr(0.4, 1.4) * (m.r < 2 ? 2.2 : 1);
    m.seed = rr(0, 100);
  }

  /** Position + velocity on the arc at fraction u. */
  private arcAt(m: Meteor, u: number, outP: THREE.Vector3, outV: THREE.Vector3): void {
    const phi = -m.alpha + 2 * m.alpha * u;
    const c = Math.cos(phi), s = Math.sin(phi);
    outP.copy(m.O).addScaledVector(m.N, m.rho * c).addScaledVector(m.C, m.rho * s);
    const k = (m.rho * 2 * m.alpha) / m.dur;
    outV.copy(m.N).multiplyScalar(-s * k).addScaledVector(m.C, c * k);
  }

  shower(o: ShowerOptions = {}): void {
    const sh = this.sh;
    const S = MC.shower;
    sh.on = true;
    sh.follow = !o.center;
    if (o.center) sh.center.copy(o.center);
    sh.radius = clamp(o.radius ?? S.radius, 80, 40000);
    sh.total = Math.round(clamp(o.count ?? S.count, 1, 500));
    sh.left = sh.total;
    sh.seconds = clamp(o.seconds ?? S.seconds, 1, 600);
    sh.bigShare = clamp(o.bigShare ?? S.bigShare, 0, 1);
    sh.giantShare = clamp(o.giantShare ?? 0, 0, 1);
    sh.loop = false;
    sh.nextT = this.time;
    this.ctx.events.emit('toast', { text: `☄️ Meteor shower: ${sh.total} in ${Math.round(sh.seconds)} s`, ms: 1600 });
  }

  /** The god-menu toggle: an endless shower around you until switched off. */
  showerLoop(on: boolean): void {
    if (!on) {
      this.stopShower();
      return;
    }
    this.shower({});
    this.sh.loop = true;
  }

  get showerLooping(): boolean {
    return this.sh.on && this.sh.loop;
  }

  setShowerParams(o: { count?: number; radius?: number }): void {
    if (o.count !== undefined) MC.shower.count = Math.round(clamp(o.count, 4, 120));
    if (o.radius !== undefined) MC.shower.radius = clamp(o.radius, 200, 8000);
    if (this.sh.on && this.sh.follow) {
      this.sh.radius = MC.shower.radius;
      this.sh.total = MC.shower.count;
    }
  }

  stopShower(): void {
    this.sh.on = false;
    this.sh.loop = false;
    this.sh.left = 0;
  }

  // T2 hook (T2-N07-b): a wormhole carried the rock: it flies on from pos (LOCAL) at vel (m/s) in free flight (gravity),
  // same id, a fresh trail from the exit ring (no streak across the world). False = no such rock.
  redirect(id: number, pos: THREE.Vector3, vel: THREE.Vector3): boolean {
    const m = this.find(id);
    if (!m || !Number.isFinite(pos.x + pos.y + pos.z + vel.x + vel.y + vel.z)) return false;
    m.held = false; // T8 hook (T8-N10): a dome release throws held rocks back out through here
    m.pos.copy(pos);
    m.prev.copy(pos);
    m.rend.copy(pos);
    m.vel.copy(vel);
    m.arc = false;
    m.t = 0;
    m.homing = false;
    m.marker = false;
    m.playerPlane = false;
    m.skyId = -1;
    m.skip = 0;
    m.groundT = this.surface(pos.x, pos.z);
    m.agl = pos.y - m.groundT;
    m.T.set(pos.x + vel.x * 3, m.groundT, pos.z + vel.z * 3);
    m.proxy.position.copy(pos);
    const sc = this.cfg(m.size);
    this.trail.end(m.rib, this.time);
    m.rib = this.trail.alloc(this.time, { w0: (m.frag ? m.r * 2.4 : sc.rock * sc.ribbonW), grow: sc.ribbonGrow, life: sc.ribbonLife, hot: clamp(0.3 + sc.rock * 0.012, 0.3, 1.3), dark: m.size === 'extinction' ? 0.55 : m.size === 'giant' ? 0.3 : 0.08, seg: 12 });
    this.trail.record(m.rib, pos.x, pos.y, pos.z, this.time);
    return true;
  }

  cancel(id: number): void {
    const m = this.find(id);
    if (m) this.release(m);
  }

  cancelAll(): void {
    for (const m of this.ms) if (m.active) this.release(m);
    this.eA.fill(0);
    this.skyTarget = 0;
  }

  // T8 hook (T8-N10): the ki dome (Bulwark) lists the flying rocks and holds them in its shell (pos LOCAL; null = let
  // go where it is, on its way). redirect() throws a held rock back out.
  forEachLive(fn: (id: number, pos: THREE.Vector3, vel: THREE.Vector3, r: number, size: string) => void): void {
    for (const m of this.ms) if (m.active && !m.held) fn(m.id, m.pos, m.vel, m.r, m.size);
  }
  hold(id: number, pos: THREE.Vector3 | null): boolean {
    const m = this.find(id);
    if (!m) return false;
    m.held = !!pos;
    if (pos) {
      m.pos.copy(pos);
      m.prev.copy(pos);
    }
    return true;
  }

  private release(m: Meteor): void {
    m.active = false;
    m.held = false;
    m.proxy.removeFromParent();
    this.trail.end(m.rib, this.time);
    m.rib = -1;
  }

  status(): MeteorsStatus {
    const o = this.ctx.origin.offset;
    const flying: FlyingInfo[] = [];
    for (const m of this.ms) {
      if (!m.active) continue;
      flying.push({
        id: m.id, size: m.size, eta: +this.etaOf(m).toFixed(2), x: Math.round(m.pos.x + o.x), z: Math.round(m.pos.z + o.z),
        agl: Math.round(m.agl), tx: Math.round(m.T.x + o.x), tz: Math.round(m.T.z + o.z), fragment: m.frag, homing: m.homing,
      });
    }
    let ej = 0;
    for (let i = 0; i < EJ; i++) if (this.eA[i]) ej++;
    const sh = this.sh;
    return {
      flying, impacts: this.impacts, ejecta: ej,
      shower: sh.on ? { on: true, left: sh.loop ? -1 : sh.left, total: sh.total, radius: Math.round(sh.radius), follow: sh.follow } : null,
      last: this.last, airbursts: this.airbursts, planesHit: this.planesHit,
      winter: this.winterSky.left > 0 ? { left: Math.round(this.winterSky.left), weight: +this.winterSky.weight.toFixed(2) } : null,
    };
  }

  // ───────────────────────────── simulation (fixed 60 Hz) ─────────────────────────────
  /** ?meteortest: a few rocks right after autostart (smoke runs draw every meteor shader once). */
  private testDrop = typeof location !== 'undefined' && new URLSearchParams(location.search).has('meteortest');

  private runTest(): void {
    this.testDrop = false;
    const me = this.playerPos(_a);
    const cam = this.ctx.engine.camera;
    cam.getWorldDirection(_d);
    _d.y = 0;
    if (_d.lengthSq() < 1e-6) _d.set(0, 0, 1);
    _d.normalize();
    const at = (d: number, side: number) => _b.set(me.x + _d.x * d - _d.z * side, 0, me.z + _d.z * d + _d.x * side);
    this.drop({ target: at(140, -30), size: 'small', eta: 1.6, source: 'test' });
    this.drop({ target: at(320, 40), size: 'big', eta: 2.4, source: 'test' });
    this.drop({ target: at(900, -200), size: 'giant', eta: 3.2, source: 'test', breakup: true });
    this.shower({ count: 4, seconds: 2, radius: 400 });
  }

  fixedUpdate(dt: number): void {
    this.time += dt;
    if (this.testDrop && this.time > 1 && this.ctx.game.state === 'driving') this.runTest();
    this.stepShower();
    for (const m of this.ms) if (m.active) this.stepMeteor(m, dt);
    this.stepEjecta(dt);
    if (this.ejectaBlastT < this.time) {
      this.ejectaBlastT = this.time + 1;
      this.ejectaBlasts = 0;
    }
  }

  private stepShower(): void {
    const sh = this.sh;
    if (!sh.on || this.time < sh.nextT) return;
    if (!sh.loop && sh.left <= 0) {
      sh.on = false;
      return;
    }
    if (this.flyingCount >= this.cap - 1) {
      sh.nextT = this.time + 0.3; // pool busy: try again soon (the count still lands)
      return;
    }
    const S = MC.shower;
    if (sh.loop) {
      sh.radius = S.radius;
      sh.total = S.count;
      sh.seconds = S.seconds;
    }
    const me = this.playerPos(_a);
    const cx = sh.follow ? me.x : sh.center.x;
    const cz = sh.follow ? me.z : sh.center.z;
    let x = cx, z = cz;
    for (let k = 0; k < 8; k++) {
      const rad = sh.radius * Math.sqrt(Math.random());
      const ang = Math.random() * Math.PI * 2;
      x = cx + Math.cos(ang) * rad;
      z = cz + Math.sin(ang) * rad;
      if (len2(x - me.x, z - me.z) >= S.minDist) break;
      if (k === 7) {
        // push it out to the safe ring
        const d = Math.max(1, len2(x - me.x, z - me.z));
        x = me.x + ((x - me.x) / d) * S.minDist * 1.2;
        z = me.z + ((z - me.z) / d) * S.minDist * 1.2;
      }
    }
    const roll = Math.random();
    const size: MeteorSize = roll < sh.giantShare ? 'giant' : roll < sh.giantShare + sh.bigShare ? 'big' : 'small';
    const sc = this.cfg(size);
    // at most maxPerSecond shower impacts per second
    const impactAt = Math.max(this.time + sc.flight * rr(0.9, 1.1), sh.lastImpactAt + 1 / Math.max(0.2, S.maxPerSecond));
    const id = this.drop({ target: _b.set(x, 0, z), size, eta: impactAt - this.time, source: 'shower', breakup: 'auto' });
    if (id) {
      sh.lastImpactAt = impactAt;
      if (!sh.loop) sh.left--;
    }
    sh.nextT = this.time + (sh.seconds / Math.max(1, sh.total)) * rr(0.45, 1.55);
  }

  private stepMeteor(m: Meteor, dt: number): void {
    if (m.held) return; // T8 hook (T8-N10): stuck in a ki dome's shell
    m.prev.copy(m.pos);
    m.t += dt;
    if (m.arc) {
      if (m.skyId >= 0 || m.playerPlane || m.homing) this.reaim(m, dt);
      const u = m.t / m.dur;
      if (u < 1) this.arcAt(m, u, m.pos, m.vel);
      else {
        // it went past its target point (a point in the air, or the ground fell away): straight on, under gravity
        this.arcAt(m, 1, m.pos, m.vel);
        m.pos.addScaledVector(m.vel, m.t - m.dur);
        m.arc = false;
      }
    } else {
      m.vel.y -= G_ACC * dt;
      m.pos.addScaledVector(m.vel, dt);
    }
    m.spin += m.spinRate * dt;
    this.trail.record(m.rib, m.pos.x, m.pos.y, m.pos.z, this.time);
    if (this.collide(m)) {
      this.impact(m, _hitP, this.hitWater, this.hitWhat);
      return;
    }
    if (m.agl < -50 || m.t > m.dur + 60 || (!m.arc && m.t > 60)) {
      this.release(m); // lost (under the world): never hang around
      return;
    }
    if (!Number.isNaN(m.breakAgl) && m.agl <= m.breakAgl) this.airburst(m);
  }

  /** Plane-aimed rocks: slide the arc toward where the plane will be (exponential, invisible at these speeds). */
  private reaim(m: Meteor, dt: number): void {
    const left = m.dur - m.t;
    if (left < 0.15) return;
    let px = 0, py = 0, pz = 0, ok = false;
    if (m.homing) {
      // it hunts you: aim where you will be (your speed × the time left), until it commits 2 s out
      if (left < MC.homingCommit) return;
      const me = this.playerPos(_c);
      const v = this.ctx.game.mode === 'car' && this.ctx.vehicle.active ? this.ctx.vehicle.state.velocity : null;
      px = me.x + (v ? v.x * left : 0);
      pz = me.z + (v ? v.z * left : 0);
      py = this.surface(px, pz);
      const k = Math.min(1, dt * 0.9);
      _d.set((px - m.T.x) * k, (py - m.T.y) * k, (pz - m.T.z) * k);
      m.T.add(_d);
      m.S.add(_d);
      m.O.add(_d);
      return;
    } else if (m.playerPlane) {
      const P = this.ctx.planes;
      if (this.ctx.game.mode === 'plane' && P.active) {
        const s = P.state;
        px = s.position.x + s.velocity.x * left;
        py = s.position.y + s.velocity.y * left;
        pz = s.position.z + s.velocity.z * left;
        ok = true;
      }
    } else {
      const p = this.skyPlane(m.skyId);
      if (p && !p.hit) {
        px = p.pos.x + p.vel.x * left;
        py = p.pos.y + p.vel.y * left;
        pz = p.pos.z + p.vel.z * left;
        ok = true;
      }
    }
    if (!ok) return;
    const k = Math.min(1, dt * 1.6);
    _d.set((px - m.T.x) * k, (py - m.T.y) * k, (pz - m.T.z) * k);
    m.T.add(_d);
    m.S.add(_d);
    m.O.add(_d);
  }

  /** P04: the real sky plane with this id (aimed rocks pinned it at drop time), else null. */
  private skyPlane(id: number): SkyPlane | null {
    const p = this.ctx.skyTraffic?.byId(id) ?? null;
    return p && !p.gone ? p : null;
  }

  /**
   * Segment prev → pos against the world. On a hit: _hitP = the point, this.hitWater / this.hitWhat set, returns true.
   * Plane hits do not stop the rock (they are applied here and it flies on).
   */
  private collide(m: Meteor): boolean {
    const { ctx } = this;
    const p = m.pos, q = m.prev;
    // 1 · ground / water under the new point (bisection for the crossing). High up (> 900 m) the ground is sampled
    // every 6th step only and the drop since then is subtracted (CPU budget: 16 rocks ≤ 0.1 ms).
    let hitF = -1;
    let water = false;
    let below = false;
    if (m.agl > 900 && m.skip > 0) {
      m.skip--;
      m.agl -= q.y - p.y;
    } else {
      m.skip = 6;
      const surf = this.surface(p.x, p.z);
      m.agl = p.y - surf;
      below = p.y <= surf;
    }
    if (below) {
      let lo = 0, hi = 1;
      for (let i = 0; i < 5; i++) {
        const f = (lo + hi) * 0.5;
        _a.lerpVectors(q, p, f);
        if (_a.y <= this.surface(_a.x, _a.z)) hi = f;
        else lo = f;
      }
      hitF = hi;
      _hitP.lerpVectors(q, p, hi);
      _hitP.y = this.surface(_hitP.x, _hitP.z);
      water = this.hitWater;
    }
    // 2 · one ray for structures (buildings, decks, towers, the terrain colliders) up to the ground hit
    _d.subVectors(p, q);
    const len = _d.length();
    if (len > 1e-3 && ctx.physics.world) {
      _d.multiplyScalar(1 / len);
      const ray = (this.ray ??= new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: 1, z: 0 }));
      ray.origin.x = q.x;
      ray.origin.y = q.y;
      ray.origin.z = q.z;
      ray.dir.x = _d.x;
      ray.dir.y = _d.y;
      ray.dir.z = _d.z;
      const maxD = (hitF >= 0 ? hitF * len : len) + m.r * 0.5;
      try {
        const hit = ctx.physics.world.castRay(ray, maxD, true, undefined, groups(G.ALL, G.WORLD));
        if (hit && hit.timeOfImpact < maxD) {
          const kind = ctx.physics.tagOf(hit.collider.handle)?.kind ?? 'structure';
          _hitP.copy(q).addScaledVector(_d, hit.timeOfImpact);
          this.hitWater = kind === 'water';
          this.hitWhat = kind === 'ground' || kind === 'road' ? 'ground' : kind;
          return true;
        }
      } catch {
        /* physics busy */
      }
    }
    if (hitF >= 0) {
      this.hitWater = water;
      this.hitWhat = water ? 'water' : 'ground';
      return true;
    }
    // 3 · planes in the sky (they break; the rock flies on)
    if (m.agl > 25) this.planeTests(m);
    // 4 · the player on foot / as the hero / any playable that is not a car or a plane
    const mode = ctx.game.mode;
    if (mode !== 'car' && mode !== 'plane') {
      const f = ctx.control?.active?.focus ?? ctx.walker?.focus ?? null;
      if (f && this.segDist(q, p, f, _w) < m.r + 2.5) {
        _hitP.copy(_w);
        this.hitWater = false;
        this.hitWhat = 'player';
        return true;
      }
    }
    return false;
  }

  /** Distance from point c to segment a→b; the closest point goes to `out`. */
  private segDist(a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3, out: THREE.Vector3): number {
    _r.subVectors(b, a);
    const l2 = _r.lengthSq();
    const t = l2 > 1e-9 ? clamp(_c.subVectors(c, a).dot(_r) / l2, 0, 1) : 0;
    out.copy(a).addScaledVector(_r, t);
    return out.distanceTo(c);
  }

  private planeTests(m: Meteor): void {
    const { ctx } = this;
    const planes = ctx.skyTraffic?.all();
    if (planes) {
      for (const p of planes) {
        if (p.hit || p.id === m.lastPlane) continue;
        const R = p.visual.dims.span * 0.5 + m.r + (p.id === m.skyId ? 30 : 4);
        if (Math.abs(p.pos.y - m.pos.y) > R + 40 && Math.abs(p.pos.y - m.prev.y) > R + 40) continue;
        if (this.segDist(m.prev, m.pos, p.pos, _w) < R) this.hitSky(m, p, _w);
      }
    }
    const P = ctx.planes;
    if (ctx.game.mode === 'plane' && P.active && m.lastPlane !== -2) {
      const vis = P.visual;
      if (vis && P.currentTracked) {
        const R = vis.dims.span * 0.5 + m.r + (m.playerPlane ? 30 : 3);
        if (this.segDist(m.prev, m.pos, P.state.position, _w) < R) this.hitPlayerPlane(m, _w);
      }
    }
  }

  private nearestPart(v: PlaneVisual, at: THREE.Vector3): string {
    let best = 'fuselageCenter';
    let bd = Infinity;
    for (const part of v.parts) {
      if (part.object.parent !== v.root) continue;
      part.object.getWorldPosition(_c);
      const d = _c.distanceToSquared(at);
      if (d < bd) {
        bd = d;
        best = part.name;
      }
    }
    return best;
  }

  private hitSky(m: Meteor, p: SkyPlane, at: THREE.Vector3): void {
    const { ctx } = this;
    const S = ctx.skyTraffic;
    m.lastPlane = p.id;
    const big = !m.frag && m.size !== 'small';
    const part = this.nearestPart(p.visual, at);
    try {
      // P04 per-part damage (a small rock = 12 failures on the part it hits: it breaks there); big ones: total
      S?.damage(p.id, part, big ? 8000 : 900);
      if (big) {
        S?.markHit(p);
        ctx.breakup.explodeTotal(p.tracked);
      }
    } catch (err) {
      reportError('[meteors] sky plane hit failed', err);
    }
    this.planeFx(at, p.vel, p.visual.dims.span, big);
    this.planesHit++;
  }

  private hitPlayerPlane(m: Meteor, at: THREE.Vector3): void {
    const { ctx } = this;
    const P = ctx.planes;
    const tr = P.currentTracked;
    const vis = P.visual;
    m.lastPlane = -2;
    if (!tr || !vis) return;
    const big = !m.frag && m.size !== 'small';
    try {
      if (big || !tr.body) ctx.breakup.explodeTotal(tr);
      else {
        vis.root.updateWorldMatrix(true, false);
        _a.copy(at).applyMatrix4(_m4.copy(vis.root.matrixWorld).invert());
        const part = this.nearestPart(vis, at);
        const ids = vis.joints.filter((j) => !tr.brokenJoints.has(j.id) && (j.a === part || j.b === part || j.position.distanceTo(_a) < 9)).map((j) => j.id);
        if (ids.length) ctx.breakup.breakJoints(tr, ids, { center: at.clone(), energy: 3, kind: 'impact' });
        else ctx.breakup.explodeTotal(tr);
      }
    } catch (err) {
      reportError('[meteors] plane hit failed', err);
    }
    this.planeFx(at, P.state.velocity, vis.dims.span, big);
    ctx.game.slowMo(0.3, 1.4);
    ctx.events.emit('masterCaution', { text: 'METEOR STRIKE', level: 'warning' });
    ctx.events.emit('vibrate', { pattern: [90, 30, 160] });
    this.planesHit++;
  }

  private planeFx(at: THREE.Vector3, vel: THREE.Vector3, span: number, big: boolean): void {
    const fx = this.ctx.fx;
    fx.explosionEx?.({ position: at, velocity: vel, radius: clamp(span * (big ? 0.9 : 0.4), 6, 70), kind: big ? 'plane' : 'engine', light: true });
    fx.debrisBurst?.({ position: at, velocity: vel, count: big ? 24 : 10, size: clamp(span * 0.015, 0.3, 1.6), kind: 'metal' });
  }

  // ───────────────────────────── impact ─────────────────────────────
  private impact(m: Meteor, at: THREE.Vector3, onWater: boolean, what: string): void {
    const { ctx } = this;
    const sc = this.cfg(m.size);
    const P = _a.copy(at);
    const k = m.frag ? clamp(m.r / (sc.rock * 0.5), 0.35, 1) : 1;
    const speed = m.vel.length();
    _hitV.copy(m.vel);
    const mass = sc.density * (4 / 3) * Math.PI * m.r * m.r * m.r;
    const energy = 0.5 * mass * speed * speed;
    this.release(m);
    // 1 · the blast (F01: flash, fireball, F02 shock ring, D01 damage, boom + delayed shake, chunks, crater fires)
    const tier = m.frag && sc.tier === 'nuke' ? 'huge' : sc.tier;
    this.blast(P, tier, sc.blast * k, onWater);
    // 2 · crater (D04) or the fallback scorch, molten ring and rubble rim
    if (!onWater && what !== 'player') this.crater(P, sc.crater * k, sc.depth * k, m.size, m.frag);
    // 3 · far plume (F10), water (F09 fallback), ejecta, a ground dust ring
    if (sc.plume > 0 && !m.frag) {
      try {
        (ctx.fx as unknown as PlumeFxLike).plume?.({ position: P, kind: onWater ? 'steam' : 'dust', height: sc.plume, width: sc.crater * 1.6, life: 240 });
      } catch (err) {
        reportError('[meteors] plume failed', err);
      }
    }
    if (onWater) this.waterFallback(P, sc, k);
    else {
      this.spawnEjecta(P, m.size, sc, k);
      this.dustRing(P, sc.blast > 0 ? sc.blast * k : 700, m.size);
    }
    // 4 · a near miss launches your car
    const sizeK = m.frag ? 1 : 1 + METEOR_SIZES.indexOf(m.size) * 0.9;
    this.launchCar(P, MC.nearMiss * sizeK, 8 + 6 * sizeK);
    // 5 · tell everyone (F08 slow-mo, F09 water, E04 tsunami, F11, F12 replay)
    this.impacts++;
    const o = ctx.origin.offset;
    this.last = { size: m.size, x: Math.round(P.x + o.x), z: Math.round(P.z + o.z), onWater, what, t: +this.time.toFixed(2) };
    ctx.events.emit('meteorImpact', { id: m.id, position: P, size: m.size, energy, onWater, source: m.source, fragment: m.frag, radius: sc.crater * k });
    if (m.size === 'extinction' && !m.frag) {
      this.skyTarget = 0;
      ctx.game.slowMo(0.25, 2.2);
    }
    // the aftermath: dust and ash close the sky (the rock's orange glow fades into it)
    const wi = m.frag ? null : m.size === 'extinction' ? MC.winter.extinction : m.size === 'giant' ? MC.winter.giant : null;
    if (wi && wi[0] > 0 && wi[1] > 0) this.winterSky.start(wi[0], wi[1], m.size === 'extinction' ? 4 : 8);
  }

  /** F01 blast when the kit exists, else the fx fireball + legacy event + D01. */
  private blast(p: THREE.Vector3, tier: 'small' | 'medium' | 'huge' | 'nuke', radius: number, onWater: boolean): void {
    const { ctx } = this;
    const lift = tier === 'small' ? 0.8 : tier === 'medium' ? 1.2 : tier === 'huge' ? 4 : 12;
    _b.copy(p);
    _b.y += lift;
    if (ctx.fx.blast) {
      try {
        ctx.fx.blast({ position: _b, tier, radius: radius > 0 ? radius : undefined, normal: UP, source: 'chaos.meteor', fires: !onWater || tier !== 'small' });
        return;
      } catch (err) {
        reportError('[meteors] fx.blast failed', err);
      }
    }
    const r = radius > 0 ? radius : 240;
    ctx.fx.explosionEx?.({ position: _b, radius: r * 0.45, kind: 'impact', nearSurface: onWater ? 'water' : 'ground', light: true });
    try {
      ctx.damage?.apply({ position: _b, radius: r, impulse: tier === 'nuke' ? 80 : tier === 'huge' ? 30 : 13, kind: 'explosion', source: 'chaos.meteor', legacyEvent: true });
    } catch (err) {
      reportError('[meteors] damage.apply failed', err);
    }
    if (!ctx.damage) ctx.events.emit('explosion', { position: _b.clone(), radius: r, force: tier === 'nuke' ? 3 : tier === 'huge' ? 2 : 1.2 });
  }

  private crater(p: THREE.Vector3, radius: number, depth: number, size: MeteorSize, frag: boolean): void {
    const { ctx } = this;
    const cr = (ctx as unknown as { craters?: CratersLike }).craters;
    if (cr?.add) {
      try {
        cr.add({ position: p, radius, depth, kind: 'crater', rim: radius * 0.18, fire: true, source: 'chaos.meteor' });
        return;
      } catch (err) {
        reportError('[meteors] craters.add failed', err);
      }
    }
    // fallback until D04: a real bowl in the heightfield (W06, big ones; first: the decals sit on its floor), a
    // scorched floor, a glowing molten floor, a ring of drivable rubble heaps on its rim
    this.cutBowl(p, radius, depth, size, frag);
    const k = fxKit(ctx);
    if (k) {
      const gy = groundAt(ctx, p.x, p.z);
      const s = k.s;
      for (let i = 0; i < 2; i++) {
        s.reset();
        s.x = p.x;
        s.y = gy + 0.06 + i * 0.02;
        s.z = p.z;
        s.vx = 0;
        s.vy = 1;
        s.vz = 0;
        s.stretch = -2;
        s.rot = rr(0, Math.PI * 2);
        s.size0 = s.size1 = radius * (i === 0 ? 2.6 : 1.5);
        s.life = 120 + radius;
        s.cell = CELL.SCORCH;
        s.ramp = RAMP.SCORCH;
        if (i === 0) s.tint(0.06, 0.05, 0.05, 0.9);
        else s.tint(0.02, 0.015, 0.015, 0.95);
        k.decals.emit(s, k.time);
      }
      // molten floor: a few overlapping glowing patches that cool over a minute
      const n = size === 'small' || frag ? 2 : 5;
      for (let i = 0; i < n; i++) {
        s.reset();
        const a = rr(0, Math.PI * 2), d = i === 0 ? 0 : rr(0.15, 0.55) * radius;
        s.x = p.x + Math.cos(a) * d;
        s.z = p.z + Math.sin(a) * d;
        s.y = groundAt(ctx, s.x, s.z) + 0.12;
        s.stretch = -1;
        s.rot = rr(0, Math.PI * 2);
        s.size0 = radius * rr(0.7, 1.1);
        s.size1 = s.size0 * 0.85;
        s.life = rr(25, 60) * (frag ? 0.5 : 1);
        s.cell = CELL.GLOW;
        s.ramp = RAMP.EMBER;
        s.heat = 2.4;
        s.tint(1, 0.42, 0.1, 1);
        k.glow.emit(s, k.time);
      }
    }
    if (frag || size === 'small' || !ctx.damage) return;
    const piles = size === 'big' ? 4 : size === 'giant' ? 6 : 8;
    try {
      for (let i = 0; i < piles; i++) {
        const a = (i / piles) * Math.PI * 2 + rr(-0.25, 0.25);
        _c.set(p.x + Math.cos(a) * radius * 1.05, 0, p.z + Math.sin(a) * radius * 1.05);
        _c.y = groundAt(ctx, _c.x, _c.z);
        ctx.damage.rubble.addPile({
          center: _c, halfX: Math.min(60, radius * 0.38), halfZ: Math.min(30, radius * 0.17), height: Math.min(24, radius * 0.2),
          yaw: -a + Math.PI / 2, look: 'dirt', smoke: i === 0 ? 25 : 0,
        });
      }
    } catch (err) {
      reportError('[meteors] rubble rim failed', err);
    }
  }

  /** W06 bowl tokens: 'big' rocks spend one (refill 1 per 5 s, ≤ 6) so a shower can't push older scars (titan
   * furrows, giant trenches) out of the terrain's 96 modifiers; giant / extinction always cut. */
  private bowlTokens = 6;
  private bowlT = 0;

  /** A crater in the heightfield (LOCAL p): drivable, collidable, trees in it knocked down (terrain.addModifier). */
  private cutBowl(p: THREE.Vector3, radius: number, depth: number, size: MeteorSize, frag: boolean): void {
    const terr = this.ctx.terrain;
    if (frag || size === 'small' || !terr.addModifier || !(radius > 0) || !(depth > 0)) return;
    // it hit something standing (a roof, a titan's trunk, a wonder) well above the ground: no bowl under it
    if (p.y - groundAt(this.ctx, p.x, p.z) > Math.max(6, radius * 0.4)) return;
    const t = performance.now() / 1000;
    this.bowlTokens = Math.min(6, this.bowlTokens + (t - this.bowlT) / 5);
    this.bowlT = t;
    if (size === 'big') {
      if (this.bowlTokens < 1) return;
      this.bowlTokens -= 1;
    }
    const o = this.ctx.origin.offset;
    try {
      terr.addModifier({ kind: 'crater', ax: p.x + o.x, az: p.z + o.z, r: radius, depth, rim: Math.min(depth * 0.6, radius * 0.15), source: `meteor ${size}` });
    } catch (err) {
      reportError('[meteors] terrain crater failed', err);
    }
  }

  /** F09 handles meteor water impacts when it exists (it listens to meteorImpact); until then: spray + steam. */
  private waterFallback(p: THREE.Vector3, sc: MeteorSizeCfg, k: number): void {
    if (CONFIG.features.waterfx) return;
    const fx = this.ctx.fx;
    const s = sc.rock * k;
    _c.set(_hitV.x * 0.04, -clamp(18 + s * 2.5, 20, 60), _hitV.z * 0.04);
    fx.splash?.({ position: p, velocity: _c, size: clamp(s * 2.2, 3, 120) });
    fx.steam?.(p, clamp(s * 3, 4, 200));
  }

  /** A fast ring of dust racing out over the ground (main pool: 0 draw calls). */
  private dustRing(p: THREE.Vector3, reach: number, size: MeteorSize): void {
    const k = fxKit(this.ctx);
    if (!k || size === 'small') return;
    const s = k.s.reset().pos(p);
    s.y = groundAt(this.ctx, p.x, p.z) + 1.5;
    s.stretch = -1;
    s.cell = CELL.RING;
    s.ramp = RAMP.RING_DUST;
    s.size0 = reach * 0.3;
    s.size1 = reach * (size === 'extinction' ? 3 : 4);
    s.life = size === 'extinction' ? 6 : 2.6;
    s.tint(0.72, 0.64, 0.55, 0.85);
    k.main.emit(s, k.time);
  }

  private launchCar(p: THREE.Vector3, reach: number, power: number): void {
    const { ctx } = this;
    if (ctx.game.mode !== 'car' || !ctx.vehicle.active) return;
    const b = ctx.vehicle.chassis;
    if (!b) return;
    const c = ctx.vehicle.state.position;
    const dx = c.x - p.x, dz = c.z - p.z;
    const d = len2(dx, dz);
    if (d > reach || Math.abs(c.y - p.y) > reach) return;
    const k = 1 - d / reach;
    const mass = b.mass();
    const dv = power * (0.35 + 0.65 * k);
    const ix = d > 0.5 ? dx / d : rr(-1, 1), iz = d > 0.5 ? dz / d : rr(-1, 1);
    try {
      b.applyImpulse({ x: ix * dv * 0.55 * mass, y: dv * mass, z: iz * dv * 0.55 * mass }, true);
      b.applyTorqueImpulse({ x: rr(-1, 1) * mass * dv * 0.35, y: rr(-1, 1) * mass * dv * 0.2, z: rr(-1, 1) * mass * dv * 0.35 }, true);
    } catch {
      /* body gone */
    }
    ctx.game.slowMo(0.35, 0.9);
    ctx.events.emit('vibrate', { pattern: [70, 30, 120] });
  }

  // ───────────────────────────── airburst ─────────────────────────────
  private airburst(m: Meteor): void {
    const { ctx } = this;
    const sc = this.cfg(m.size);
    const P = _b.copy(m.pos);
    const V = _c.copy(m.vel);
    this.airbursts++;
    const n = Math.max(MC.fragments[0], Math.floor(rr(MC.fragments[0], MC.fragments[1] + 0.99)) - (m.size === 'big' ? 1 : 0));
    const fragR = m.r;
    this.release(m);
    // the flash: the whole sky lights up, a ring of shock, a bang that arrives late
    const k = fxKit(ctx);
    ctx.fx.flash?.(P.x, P.y, P.z, 4000 + fragR * 900, 2.5, 2500 + fragR * 120);
    ctx.env.addFlash?.(m.size === 'big' ? 0.35 : 0.7, 0.9, 0xffb060);
    if (k) {
      const s = k.s.reset().pos(P);
      s.cell = CELL.GLOW;
      s.ramp = RAMP.FLASH;
      s.size0 = fragR * 6;
      s.size1 = fragR * 40;
      s.life = 0.9;
      s.heat = 3;
      s.tint(1, 0.8, 0.55, 1);
      k.glow.emit(s, k.time);
      s.reset().pos(P);
      s.cell = CELL.RING;
      s.ramp = RAMP.SHOCK;
      s.size0 = fragR * 4;
      s.size1 = fragR * 120;
      s.life = 1.4;
      s.heat = 1.6;
      s.tint(1, 0.9, 0.8, 0.7);
      k.glow.emit(s, k.time);
    }
    ctx.events.emit('meteors.sfx', { kind: 'airburst', position: P, seconds: 0, gain: 1, big: 1, radius: 40 + fragR * 6 });
    ctx.events.emit('sonicBoom', { position: P.clone(), velocity: V.clone() });
    // the fragments fan out and each makes its own small impact
    for (let i = 0; i < n; i++) {
      const f = this.slot();
      if (!f) break;
      f.active = true;
      f.id = this.nextId++;
      f.size = 'small';
      f.frag = true;
      f.source = 'airburst';
      f.arc = false;
      f.t = 0;
      f.dur = 1;
      f.r = fragR * rr(0.16, 0.32);
      f.pos.copy(P).add(_a.set(rr(-1, 1), rr(-1, 1), rr(-1, 1)).multiplyScalar(fragR));
      f.prev.copy(f.pos);
      f.rend.copy(f.pos);
      // velocity: the parent's, turned up to ~10° and slowed a bit, plus a sideways kick
      _a.set(rr(-1, 1), rr(-0.4, 0.4), rr(-1, 1)).multiplyScalar(V.length() * 0.16);
      f.vel.copy(V).multiplyScalar(rr(0.8, 0.97)).add(_a);
      f.T.copy(f.pos).addScaledVector(f.vel, 1); // not used in free flight (status shows it)
      f.groundT = 0;
      this.spinUp(f);
      f.skyId = -1;
      f.playerPlane = false;
      f.lastPlane = -9;
      f.boomed = true;
      f.roared = true;
      f.minCam = Infinity;
      f.trailAcc = 0;
      f.lightT = 0;
      f.agl = 1e4;
      f.skip = 0;
      f.breakAgl = NaN;
      f.rib = this.trail.alloc(this.time, { w0: f.r * 2.4, grow: 2.6, life: 16, hot: 0.4, dark: 0.15, seg: 12 });
      this.trail.record(f.rib, f.pos.x, f.pos.y, f.pos.z, this.time);
    }
  }

  // ───────────────────────────── ejecta ─────────────────────────────
  private spawnEjecta(p: THREE.Vector3, size: MeteorSize, sc: MeteorSizeCfg, k: number): void {
    const q = qLevel(this.ctx);
    let want = Math.round(sc.ejecta * k * (q === 'low' ? 0.5 : q === 'medium' ? 0.8 : 1));
    let live = 0;
    for (let i = 0; i < EJ; i++) if (this.eA[i]) live++;
    want = Math.min(want, this.ejectaCap - live);
    if (want <= 0) return;
    const ext = size === 'extinction';
    const life = ext ? MC.ejecta.extinctionLife : MC.ejecta.life;
    const gy = groundAt(this.ctx, p.x, p.z);
    const cr = sc.crater * k;
    for (let i = 0; i < EJ && want > 0; i++) {
      if (this.eA[i]) continue;
      want--;
      const az = rr(0, Math.PI * 2);
      const el = rr(38, 72) * DEG;
      const range = sc.ejectaRange * k * (0.12 + 0.88 * Math.pow(Math.random(), 1.4));
      let v = Math.sqrt((range * G_ACC) / Math.max(0.2, Math.sin(2 * el)));
      v = Math.min(v, ext ? 320 : 230);
      const ce = Math.cos(el);
      this.eA[i] = 1;
      this.eX[i] = p.x + Math.cos(az) * cr * 0.35;
      this.eZ[i] = p.z + Math.sin(az) * cr * 0.35;
      this.eY[i] = gy + 1.5 + Math.random() * 3;
      this.eG[i] = gy;
      this.ePX[i] = this.eX[i];
      this.ePY[i] = this.eY[i];
      this.ePZ[i] = this.eZ[i];
      this.eVX[i] = Math.cos(az) * ce * v;
      this.eVY[i] = Math.sin(el) * v;
      this.eVZ[i] = Math.sin(az) * ce * v;
      this.eR[i] = rr(sc.chunk[0], sc.chunk[1]) * 0.5 * Math.max(0.5, k);
      // most fly at once; the rest keep raining down (extinction: for 40 s)
      this.eDelay[i] = Math.random() < 0.6 ? rr(0, 0.25) : rr(0, life * (ext ? 0.4 : 0.15));
      this.eT[i] = 0;
      this.eSpin[i] = rr(0, Math.PI * 2);
      this.eAcc[i] = 0;
      this.eSeed[i] = rr(0, 100);
      this.eRend[i * 3] = this.eX[i];
      this.eRend[i * 3 + 1] = this.eY[i];
      this.eRend[i * 3 + 2] = this.eZ[i];
    }
  }

  private stepN = 0;

  private stepEjecta(dt: number): void {
    this.stepN++;
    for (let i = 0; i < EJ; i++) {
      const st = this.eA[i];
      if (!st) continue;
      if (st === 1) {
        this.eDelay[i] -= dt;
        if (this.eDelay[i] <= 0) this.eA[i] = 2;
        continue;
      }
      this.ePX[i] = this.eX[i];
      this.ePY[i] = this.eY[i];
      this.ePZ[i] = this.eZ[i];
      this.eVY[i] -= G_ACC * dt;
      this.eX[i] += this.eVX[i] * dt;
      this.eY[i] += this.eVY[i] * dt;
      this.eZ[i] += this.eVZ[i] * dt;
      this.eT[i] += dt;
      this.eSpin[i] += dt * 3;
      if (this.eVY[i] < 0 && (this.eY[i] - this.eG[i] < 160 + -this.eVY[i] * 0.5 || ((this.stepN + i) & 7) === 0)) {
        const surf = this.surface(this.eX[i], this.eZ[i]);
        this.eG[i] = surf;
        if (this.eY[i] <= surf) {
          this.eY[i] = surf;
          this.landEjecta(i, this.hitWater);
          continue;
        }
      }
      if (this.eT[i] > 70) this.eA[i] = 0;
    }
  }

  private landEjecta(i: number, onWater: boolean): void {
    const { ctx } = this;
    this.eA[i] = 0;
    const r = this.eR[i];
    _a.set(this.eX[i], this.eY[i], this.eZ[i]);
    if (onWater) {
      _c.set(this.eVX[i] * 0.1, Math.min(-8, this.eVY[i] * 0.3), this.eVZ[i] * 0.1);
      ctx.fx.splash?.({ position: _a, velocity: _c, size: clamp(r * 2.5, 1, 8) });
      ctx.fx.steam?.(_a, clamp(r * 3, 1.5, 10));
      return;
    }
    if (this.ejectaBlasts < 6) {
      this.ejectaBlasts++;
      this.blast(_a, 'small', clamp(r * 5, 3, 12), false);
    } else {
      ctx.fx.dust(_a, clamp(r, 0.6, 2.5));
      ctx.fx.sparks(_a, UP, 1);
    }
    const cr = (ctx as unknown as { craters?: CratersLike }).craters;
    if (cr?.add) {
      try {
        cr.add({ position: _a, radius: r * MC.ejecta.craterK * 2, depth: r * 0.8, kind: 'crater', fire: true, source: 'chaos.meteor' });
      } catch (err) {
        reportError('[meteors] craters.add (ejecta) failed', err);
      }
    } else {
      const k = fxKit(ctx);
      if (k) {
        const s = k.s.reset();
        s.x = _a.x;
        s.y = _a.y + 0.05;
        s.z = _a.z;
        s.vy = 1;
        s.stretch = -2;
        s.rot = rr(0, Math.PI * 2);
        s.size0 = s.size1 = r * MC.ejecta.craterK * 4;
        s.life = 60;
        s.cell = CELL.SCORCH;
        s.ramp = RAMP.SCORCH;
        s.tint(0.05, 0.04, 0.04, 0.85);
        k.decals.emit(s, k.time);
      }
    }
    this.launchCar(_a, MC.nearMiss * 0.35, 6);
  }

  // ───────────────────────────── render (every frame) ─────────────────────────────
  update(dt: number, alpha: number): void {
    const { ctx } = this;
    const cam = ctx.engine.camera;
    this.mesh.begin(cam, ctx.engine.renderer.domElement.height);
    const k = fxKit(ctx);
    const pScale = ctx.quality.current.particleScale ?? 1;
    let nearest: Meteor | null = null;
    let nearestD = Infinity;
    let lights = 0;
    let extinction: Meteor | null = null;
    const cp = cam.position;
    for (const m of this.ms) {
      if (!m.active) continue;
      const rp = _a.lerpVectors(m.prev, m.pos, alpha);
      const sp = m.vel.length();
      const inv = sp > 1e-3 ? 1 / sp : 0;
      const dx = m.vel.x * inv, dy = m.vel.y * inv, dz = m.vel.z * inv;
      const eta = this.etaOf(m);
      const heat = m.frag ? 1 : 1.15;
      this.mesh.rock(rp, MeteorMesh.spin(m.spinAxis.x, m.spinAxis.y, m.spinAxis.z, m.spin), m.r, dx, dy, dz, heat);
      const len = m.r * 2 * (2.5 + sp / 140);
      this.mesh.streak(rp, m.r, -dx, -dy, -dz, len, m.r * 1.7, m.r * 3.4, heat, m.seed);
      this.trail.head(m.rib, rp.x, rp.y, rp.z);
      m.proxy.position.copy(rp);
      const d = rp.distanceTo(cp);
      if (k && dt > 0) this.heatTrail(k, m, rp, dt, pScale, d);
      if (k && m.agl < MC.glowFrom && m.agl > 0) this.groundGlow(k, m, rp);
      if (k && m.marker && eta < MC.markerLead && this.time >= m.markT) this.markImpact(k, m, eta);
      m.rend.copy(rp);
      // sonic boom: its path passed within 800 m of the camera (fires as it goes away again)
      if (!m.boomed) {
        if (d < m.minCam) m.minCam = d;
        else if (m.minCam < MC.sonicBoomDist && d > m.minCam + 4 && eta > 0.4) this.sonicBoom(m, rp, m.minCam);
      }
      if (!m.roared && eta <= MC.roarLead && this.time >= this.roarUntil) this.roar(m, eta, d);
      if (!m.frag && m.size !== 'small' && d < nearestD) {
        nearestD = d;
        nearest = m;
      }
      // final approach: the rock lights up the ground and the buildings around it
      if (lights < 2 && eta < 1.3 && d < 2500 && this.time >= m.lightT) {
        lights++;
        m.lightT = this.time + 0.1;
        ctx.fx.flash?.(rp.x, rp.y, rp.z, 350 + 160 * m.r * (m.frag ? 0.4 : 1), 12, 80 + 22 * m.r);
      }
      if (m.size === 'extinction' && !m.frag && eta < MC.skyOrangeS) extinction = m;
    }
    this.renderEjecta(k, alpha, dt, pScale);
    this.mesh.commit();
    this.trail.update(this.time, cam, GLOBAL_UNIFORMS.uNight.value, this.mesh.pix);
    // the rumble of a big rock tearing past (1/d), a few times a second
    if (nearest && this.time >= this.rumbleT) {
      const sc = this.cfg(nearest.size);
      const f = 1 - nearestD / sc.rumbleRange;
      if (f > 0) {
        this.rumbleT = this.time + 0.18;
        try {
          ctx.cameraRig.shake(sc.rumble * f * f * 0.16, 0.35);
        } catch {
          /* camera */
        }
      }
    }
    this.updateSky(extinction, dt);
  }

  private heatTrail(k: NonNullable<ReturnType<typeof fxKit>>, m: Meteor, rp: THREE.Vector3, dt: number, pScale: number, camD: number): void {
    m.trailAcc += MC.trailRate * pScale * dt * (camD > 6000 ? 0.4 : 1);
    let n = Math.floor(m.trailAcc);
    m.trailAcc -= n;
    n = Math.min(n, 8);
    const s = k.s;
    const r = m.r;
    for (let i = 0; i < n; i++) {
      const f = (i + 1) / n;
      s.reset();
      s.x = m.rend.x + (rp.x - m.rend.x) * f + rr(-0.5, 0.5) * r;
      s.y = m.rend.y + (rp.y - m.rend.y) * f + rr(-0.5, 0.5) * r;
      s.z = m.rend.z + (rp.z - m.rend.z) * f + rr(-0.5, 0.5) * r;
      s.delay = -(1 - f) * dt;
      s.vx = m.vel.x * 0.04 + rr(-1, 1) * r * 1.5;
      s.vy = m.vel.y * 0.04 + rr(-1, 1) * r * 1.5;
      s.vz = m.vel.z * 0.04 + rr(-1, 1) * r * 1.5;
      s.drag = 1.6;
      s.life = rr(0.35, 0.8) * (0.8 + Math.min(1.5, r * 0.08));
      s.size0 = r * 1.7;
      s.size1 = r * rr(3.4, 4.8);
      s.rot = rr(0, Math.PI * 2);
      s.spin = rr(-2, 2);
      s.cell = (i & 1) === 0 ? CELL.FLAME_A : CELL.BILLOW;
      s.ramp = RAMP.FIREBALL;
      s.heat = 1.7;
      k.glow.emit(s, k.time);
      if ((i & 3) === 3) {
        // burning crumbs shed off the rock, falling and fading
        s.reset();
        s.x = rp.x;
        s.y = rp.y;
        s.z = rp.z;
        s.vx = m.vel.x * 0.25 + rr(-1, 1) * 40;
        s.vy = m.vel.y * 0.25 + rr(-1, 1) * 40;
        s.vz = m.vel.z * 0.25 + rr(-1, 1) * 40;
        s.air(0.9, k.wind, k.gravity * 0.8);
        s.life = rr(1, 2.4);
        s.size0 = s.size1 = Math.max(0.15, r * 0.12);
        s.stretch = 0.04;
        s.cell = CELL.SPARK;
        s.ramp = RAMP.EMBER;
        s.heat = 3;
        k.glow.emit(s, k.time);
      }
    }
  }

  /** The ground under the rock flickers orange as it comes down (from 1.5 km). */
  private groundGlow(k: NonNullable<ReturnType<typeof fxKit>>, m: Meteor, rp: THREE.Vector3): void {
    const f = 1 - m.agl / MC.glowFrom;
    const I = f * f * rr(0.75, 1);
    const s = k.s.reset();
    s.x = rp.x;
    s.z = rp.z;
    s.y = groundAt(this.ctx, rp.x, rp.z) + 0.4;
    s.stretch = -1;
    s.cell = CELL.GLOW;
    s.ramp = RAMP.SHOCK;
    s.size0 = s.size1 = m.r * 14 + m.agl * 0.45;
    s.life = 0.09;
    s.heat = 1.2 + 2 * I;
    s.tint(1, 0.5, 0.18, Math.min(1, I * 1.2));
    k.glow.emit(s, k.time);
  }

  /** A pulsing ring where it will hit (faster as it gets close): you can see where to run, or where to be. */
  private markImpact(k: NonNullable<ReturnType<typeof fxKit>>, m: Meteor, eta: number): void {
    const cam = this.ctx.engine.camera.position;
    if (m.T.distanceTo(cam) > 2500) return;
    m.markT = this.time + clamp(eta * 0.16, 0.18, 0.6);
    const R = this.cfg(m.size).crater * (m.frag ? 0.5 : 1);
    const s = k.s.reset().pos(m.T);
    s.y = m.T.y + 0.35;
    s.stretch = -1;
    s.cell = CELL.RING;
    s.ramp = RAMP.SHOCK;
    s.size0 = R * 2.2;
    s.size1 = R * 0.3;
    s.life = 0.55;
    s.heat = 1.6;
    if (m.homing) s.tint(1, 0.16, 0.08, 0.9);
    else s.tint(1, 0.45, 0.12, 0.6);
    k.glow.emit(s, k.time);
  }

  private sonicBoom(m: Meteor, at: THREE.Vector3, minD: number): void {
    const { ctx } = this;
    m.boomed = true;
    ctx.events.emit('sonicBoom', { position: at.clone(), velocity: m.vel.clone() });
    const gain = clamp(1.15 - minD / MC.sonicBoomDist, 0.3, 1.1) * (m.size === 'small' ? 0.7 : 1);
    // F11 plays the sonicBoom event itself once it has a sonicBoom block (slice 1 is traffic only): until then, ours
    const f11 = (CONFIG.features.cinesound as { sonicBoom?: unknown } | undefined)?.sonicBoom;
    if (!f11) ctx.events.emit('meteors.sfx', { kind: 'boom', position: at, seconds: 0, gain, big: METEOR_SIZES.indexOf(m.size) / 3, radius: m.r });
    const k = fxKit(ctx);
    if (k) {
      // the shock cone flashing past: a quick ring around the rock
      const s = k.s.reset().pos(at);
      s.cell = CELL.RING;
      s.ramp = RAMP.SHOCK;
      s.size0 = m.r * 5;
      s.size1 = m.r * 30 + 60;
      s.life = 0.45;
      s.heat = 1.2;
      s.tint(1, 0.92, 0.85, 0.55);
      k.glow.emit(s, k.time);
    }
    try {
      ctx.cameraRig.shake(0.3 * gain, 0.5);
    } catch {
      /* camera */
    }
    ctx.events.emit('vibrate', { pattern: [30, 40, 50] });
  }

  private roar(m: Meteor, eta: number, camD: number): void {
    const sc = this.cfg(m.size);
    const reach = sc.rumbleRange * 2 + 600;
    const dImpact = m.T.distanceTo(this.ctx.engine.camera.position);
    const d = Math.min(camD, dImpact);
    if (d > reach) return;
    m.roared = true;
    this.roarUntil = this.time + eta;
    const gain = clamp(1 - d / reach, 0.12, 1) * (m.frag ? 0.5 : m.size === 'small' ? 0.65 : 1);
    this.ctx.events.emit('meteors.sfx', { kind: 'roar', position: m.T, seconds: Math.max(0.6, eta), gain, big: METEOR_SIZES.indexOf(m.size) / 3, radius: m.r });
  }

  private renderEjecta(k: ReturnType<typeof fxKit>, alpha: number, dt: number, pScale: number): void {
    for (let i = 0; i < EJ; i++) {
      if (this.eA[i] !== 2) continue;
      const x = this.ePX[i] + (this.eX[i] - this.ePX[i]) * alpha;
      const y = this.ePY[i] + (this.eY[i] - this.ePY[i]) * alpha;
      const z = this.ePZ[i] + (this.eZ[i] - this.ePZ[i]) * alpha;
      const vx = this.eVX[i], vy = this.eVY[i], vz = this.eVZ[i];
      const sp = len3(vx, vy, vz);
      const inv = sp > 1e-3 ? 1 / sp : 0;
      const r = this.eR[i];
      const heat = clamp(1 - this.eT[i] / 45, 0.45, 1);
      _w.set(x, y, z);
      _q.copy(MeteorMesh.spin(this.eSeed[i] % 1, 0.7, 1 - (this.eSeed[i] % 1), this.eSpin[i]));
      this.mesh.rock(_w, _q, r, vx * inv, vy * inv, vz * inv, heat * 0.8);
      this.mesh.streak(_w, r, -vx * inv, -vy * inv, -vz * inv, r * 2 + sp * 0.09, r * 1.3, r * 2.6, heat * 0.75, this.eSeed[i]);
      if (k && dt > 0) {
        this.eAcc[i] += 14 * pScale * dt;
        let n = Math.floor(this.eAcc[i]);
        this.eAcc[i] -= n;
        n = Math.min(n, 3);
        const o = i * 3;
        const s = k.s;
        for (let j = 0; j < n; j++) {
          const f = (j + 1) / n;
          s.reset();
          s.x = this.eRend[o] + (x - this.eRend[o]) * f;
          s.y = this.eRend[o + 1] + (y - this.eRend[o + 1]) * f;
          s.z = this.eRend[o + 2] + (z - this.eRend[o + 2]) * f;
          s.delay = -(1 - f) * dt;
          s.air(0.8, k.wind, 1.2);
          s.life = rr(0.6, 1.4);
          s.size0 = r * 1.4;
          s.size1 = r * rr(3, 5);
          s.rot = rr(0, Math.PI * 2);
          s.cell = (j & 1) === 0 ? CELL.FLAME_B : CELL.SMOKE_A;
          s.ramp = RAMP.FIREBALL;
          s.heat = 1.4;
          k.glow.emit(s, k.time);
        }
      }
      this.eRend[i * 3] = x;
      this.eRend[i * 3 + 1] = y;
      this.eRend[i * 3 + 2] = z;
    }
  }

  /**
   * Extinction: for its last `skyOrangeS` seconds the rock becomes the sun (W07 `meteorSky`, weight = skyK: the one key
   * light, the sky glow and the orange horizon follow it; shadows sweep away from it). After the impact the orange
   * fades slowly (the fireball) into the impact winter.
   */
  private updateSky(ext: Meteor | null, dt: number): void {
    const { ctx } = this;
    if (ext) {
      this.skyTarget = clamp(1 - this.etaOf(ext) / MC.skyOrangeS, 0, 1) * 0.9 + 0.1;
      aimMeteorSky(_skyDir.subVectors(ext.pos, ctx.engine.camera.position).normalize());
    }
    const tgt = ext ? this.skyTarget : 0;
    this.skyK += (tgt - this.skyK) * Math.min(1, dt * (tgt > this.skyK ? 1.5 : 0.25));
    if (this.skyK > 0.02) {
      if (!this.skyHandle) {
        // the weight follows skyK when W07's runtime can re-weigh a handle; else a full push over the last seconds
        const live = canSetSkyWeight(ctx);
        this.skyHandle = ctx.env.pushSkyOverride?.('meteorSky', live ? this.skyK : 1, live ? 0.6 : MC.skyOrangeS * 0.6) ?? null;
        this.skyW = this.skyK;
      } else if (Math.abs(this.skyK - this.skyW) > 0.01 && setSkyWeight(ctx, this.skyHandle, this.skyK)) this.skyW = this.skyK;
    } else this.releaseSky();
    this.winterSky.update(this.time);
  }

  private releaseSky(): void {
    if (!this.skyHandle) return;
    this.ctx.env.releaseSkyOverride?.(this.skyHandle, 2.5);
    this.skyHandle = null;
  }

  /** Impact winter (W07 `impactWinter`) for `seconds` at `weight` 0..1; seconds ≤ 0 clears it (E08 aftermath, E09). */
  winter(seconds: number, weight = 1): void {
    if (!(seconds > 0)) this.winterSky.stop(6);
    else this.winterSky.start(weight, seconds);
  }

  get winterLeft(): number {
    return this.winterSky.left;
  }
}
