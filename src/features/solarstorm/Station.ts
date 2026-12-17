import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { GameContext } from '../../game/contracts';
import { G, RAPIER, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import { sharedStandard } from '../../core/materials';
import { warmMaterials } from '../../core/warm';
import { CELL, RAMP } from '../../fx/textures';
import { fxKit, groundAt } from '../meteors/util';
import { SS } from './config';
import { impactSound, reentryRoar, sonicBoom } from './sound';
import type { Streaks } from './Streaks';

/**
 * T4-N05 · The orbital station comes down: a 110 m truss, 4 modules (the core) and 8 golden solar wings (30 × 70 m),
 * ONE BatchedMesh (1 draw, 10 instances). It comes in from the west on an analytic re-entry path (integrated once,
 * backward from the touchdown: 300 m/s at 8°, 25° and ~11 km/s high up), a bright point that grows inside a plasma
 * sheath (Streaks). At 70 km it breaks into 4 pieces (flashes again at 40 / 15 km): the truss cartwheels and lands
 * first; the two wing clusters dive steeper and burst at 6 km into 6 wings that flutter down for ~40 s with a glint and
 * land as flat slabs (drivable ramps: streamed static colliders, D01 crush); the core touches down at the target and
 * SKIPS 3 times (400 / 250 / 120 m), each touchdown a medium blast + shock ring + 20 m crater + collapses + felled trees,
 * then slides 200 m ploughing a furrow and stays as a burning hulk. Everything ABSOLUTE; matrices LOCAL every frame.
 */

const enum Ph {
  Idle = 0,
  Incoming = 1,
  Skipping = 2,
  Done = 3,
}

const enum W {
  Attached = 0,
  Flutter = 1,
  Landed = 2,
  Gone = 3,
}

interface Wing {
  inst: number;
  cluster: 1 | 2;
  /** Offset from the cluster centre (station frame). */
  ox: number;
  oy: number;
  oz: number;
  st: W;
  x: number;
  y: number;
  z: number;
  vx: number;
  vz: number;
  t: number;
  ph: number;
  yaw: number;
  roll: number;
  tilt: number;
  col: number;
  glintT: number;
}

const PATH_DT = 0.25;
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _e = new THREE.Euler();
const _p = new THREE.Vector3();
const _o = new THREE.Vector3();
const _s = new THREE.Vector3(1, 1, 1);
const _v = new THREE.Vector3();
const AX = new THREE.Vector3(1, 0, 0);
const AZ = new THREE.Vector3(0, 0, 1);
const UP = new THREE.Vector3(0, 1, 0);

const rr = (a: number, b: number): number => a + Math.random() * (b - a);
const smooth = (a: number, b: number, x: number): number => {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

function part(geo: THREE.BufferGeometry, color: number): THREE.BufferGeometry {
  const g = geo.index ? geo.toNonIndexed() : geo;
  const c = new THREE.Color(color);
  const n = g.attributes.position.count;
  const a = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    a[i * 3] = c.r;
    a[i * 3 + 1] = c.g;
    a[i * 3 + 2] = c.b;
  }
  g.setAttribute('color', new THREE.BufferAttribute(a, 3));
  if (g.attributes.uv) g.deleteAttribute('uv');
  return g;
}

export class Station {
  private mesh: THREE.BatchedMesh | null = null;
  private iTruss = -1;
  private iCore = -1;
  private readonly wings: Wing[] = [];
  /** Re-entry path: horizontal distance back from the touchdown and altitude, per PATH_DT of path time. */
  private readonly ph: number[] = [];
  private readonly pa: number[] = [];
  private pathT = 0;
  ph_ = Ph.Idle;
  /** Touchdown ABSOLUTE, ground there, heading (unit), perpendicular. */
  tx = 0;
  tz = 0;
  ty = 0;
  dx = 1;
  dz = 0;
  /** Real seconds to the core touchdown, path-time rate. */
  eta = 0;
  private rate = 1;
  private waitS = 0;
  private broken = false;
  private flash40 = false;
  private flash15 = false;
  private heatSpike = 0;
  private trussLanded = false;
  private trussX = 0;
  private trussY = 0;
  private trussZ = 0;
  private trussSpin = 0;
  private boomed = [false, false, false, false];
  private roared = false;
  private clusterBurst = [false, false, false];
  // core skip state
  private hop = 0;
  private hopT = 0;
  private hopD = 1;
  private hx = 0;
  private hz = 0;
  private coreX = 0;
  private coreY = 0;
  private coreZ = 0;
  private coreSpin = 0;
  private sliding = false;
  private slideL = 0;
  private markAcc = 0;
  private firstTouch = true;
  private hulkCol = 0;
  private readonly wingCols: number[] = [];
  /** Director subject (an empty Object3D at the core, LOCAL). */
  readonly proxy = new THREE.Object3D();
  readonly stats = { stations: 0, touchdowns: 0, wingsLanded: 0, collapsed: 0 };

  constructor(private readonly ctx: GameContext) {
    this.proxy.name = 'solarstorm.station';
    this.proxy.userData.noOriginShift = true;
    this.proxy.userData.owner = 'solarstorm';
  }

  init(): void {
    const ctx = this.ctx;
    // truss: a long box with cross members
    const truss = mergeGeometries([
      part(new THREE.BoxGeometry(110, 3, 3), 0xb8bcc6),
      part(new THREE.BoxGeometry(2, 6, 6).translate(-30, 0, 0), 0x9a9ea8),
      part(new THREE.BoxGeometry(2, 6, 6).translate(30, 0, 0), 0x9a9ea8),
      part(new THREE.BoxGeometry(14, 0.4, 8).translate(0, 3, 0), 0xe8e8f0),
    ]);
    const mod = (len: number, r: number, x: number, y: number, z: number, axis: 'x' | 'z', c: number): THREE.BufferGeometry => {
      const g = new THREE.CylinderGeometry(r, r, len, 10, 1);
      if (axis === 'z') g.rotateX(Math.PI / 2);
      else g.rotateZ(Math.PI / 2);
      g.translate(x, y, z);
      return part(g, c);
    };
    const core = mergeGeometries([
      mod(14, 2.2, 0, -5, 0, 'z', 0xf2f2f4),
      mod(12, 2.2, 0, -5, 13, 'z', 0xe6e6ea),
      mod(11, 2.1, 0, -5, -12.5, 'z', 0xdcdce2),
      mod(10, 2.2, 6.5, -5, 0, 'x', 0xeeeeee),
      part(new THREE.BoxGeometry(10, 0.3, 4).translate(-8, -5, 13), 0xd0d0d8),
    ]);
    const wing = mergeGeometries([
      part(new THREE.BoxGeometry(70, 0.4, 30), 0xc8962e),
      part(new THREE.BoxGeometry(70.5, 0.6, 0.8).translate(0, 0, 15), 0x6a5a40),
      part(new THREE.BoxGeometry(70.5, 0.6, 0.8).translate(0, 0, -15), 0x6a5a40),
      part(new THREE.BoxGeometry(0.8, 0.6, 30).translate(0, 0, 0), 0x6a5a40),
    ]);
    if (!truss || !core || !wing) return;
    const nv = truss.attributes.position.count + core.attributes.position.count + wing.attributes.position.count;
    const mat = sharedStandard({ vertexColors: true, roughness: 0.45, metalness: 0.55, flatShading: true });
    const bm = new THREE.BatchedMesh(10, nv + 16, 0, mat);
    const gT = bm.addGeometry(truss);
    const gC = bm.addGeometry(core);
    const gW = bm.addGeometry(wing);
    this.iTruss = bm.addInstance(gT);
    this.iCore = bm.addInstance(gC);
    let k = 0;
    for (const side of [-1, 1])
      for (const oy of [-8, 8])
        for (const oz of [-17, 17]) {
          const inst = bm.addInstance(gW);
          this.wings.push({ inst, cluster: side < 0 ? 1 : 2, ox: side * 90, oy, oz, st: W.Attached, x: 0, y: 0, z: 0, vx: 0, vz: 0, t: 0, ph: k++ * 1.7, yaw: 0, roll: 0, tilt: 0, col: 0, glintT: 0 });
        }
    for (let i = 0; i < 10; i++) bm.setVisibleAt(i, false);
    bm.frustumCulled = false;
    bm.perObjectFrustumCulled = false;
    bm.castShadow = true;
    bm.receiveShadow = true;
    bm.visible = false;
    bm.userData.owner = 'solarstorm';
    bm.userData.noOriginShift = true;
    bm.userData.warmup = true; // drawn hidden in the boot warm frames: the batching program compiles behind the bar
    bm.name = 'solarstorm.station';
    ctx.engine.scene.add(bm, this.proxy);
    this.mesh = bm;
    for (const g of [truss, core, wing]) g.dispose();
    try {
      warmMaterials(ctx, [{ material: mat }]);
    } catch {
      /* best effort */
    }
  }

  get active(): boolean {
    return this.ph_ === Ph.Incoming || this.ph_ === Ph.Skipping;
  }

  get incoming(): boolean {
    return this.ph_ === Ph.Incoming;
  }

  /** Aim the core at an ABSOLUTE ground point; it touches down in `seconds`. Report text. */
  launch(ax: number, az: number, seconds = SS.stationCountdown): string {
    if (!this.mesh) this.init();
    if (!this.mesh) return 'error: the station could not be built';
    if (this.active) return 'error: the station is already coming down';
    this.clearPieces();
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    const head = (rr(-20, 20) * Math.PI) / 180; // west → east
    this.dx = Math.cos(head);
    this.dz = Math.sin(head);
    this.tx = ax;
    this.tz = az;
    this.ty = groundAt(ctx, ax - off.x, az - off.z);
    this.buildPath();
    const s = Math.max(8, seconds);
    this.eta = s;
    this.rate = Math.max(1, this.pathT / s);
    this.waitS = s > this.pathT ? s - this.pathT : 0;
    this.broken = false;
    this.flash40 = this.flash15 = false;
    this.trussLanded = false;
    this.trussSpin = 0;
    this.boomed = [false, false, false, false];
    this.roared = false;
    this.clusterBurst = [false, false, false];
    this.hop = 0;
    this.sliding = false;
    this.firstTouch = true;
    for (const w of this.wings) {
      w.st = W.Attached;
      w.t = 0;
    }
    this.ph_ = Ph.Incoming;
    this.mesh.visible = true;
    this.stats.stations++;
    return `ok: the orbital station deorbits: its core touches down in ${Math.round(s)} s, coming in from the west`;
  }

  /** Integrate the re-entry backward from the touchdown (300 m/s at 8°) up to 92 km. */
  private buildPath(): void {
    this.ph.length = 0;
    this.pa.length = 0;
    let h = 0, a = 0;
    this.ph.push(0);
    this.pa.push(0);
    for (let i = 0; i < 4000 && a < 92000; i++) {
      const v = SS.coreSpeed + 0.12 * a;
      const g = ((8 + 17 * Math.sqrt(smooth(0, 20000, a))) * Math.PI) / 180;
      h += v * Math.cos(g) * PATH_DT;
      a += v * Math.sin(g) * PATH_DT;
      this.ph.push(h);
      this.pa.push(a);
    }
    this.pathT = (this.ph.length - 1) * PATH_DT;
  }

  /** Path (horizontal back distance, altitude) at path time τ before touchdown. */
  private at(tau: number, out: THREE.Vector2): THREE.Vector2 {
    const f = Math.max(0, tau) / PATH_DT;
    const i = Math.min(this.ph.length - 2, Math.floor(f));
    const k = Math.min(1, f - i);
    return out.set(this.ph[i] + (this.ph[i + 1] - this.ph[i]) * k, this.pa[i] + (this.pa[i + 1] - this.pa[i]) * k);
  }

  /** Per frame (game dt). me = player LOCAL or null. */
  update(dt: number, streaks: Streaks, me: THREE.Vector3 | null): void {
    if (!this.mesh || this.ph_ === Ph.Idle) return;
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    if (this.ph_ === Ph.Incoming) {
      if (this.waitS > 0) {
        this.waitS -= dt;
        this.eta -= dt;
        this.mesh.visible = false;
        return;
      }
      this.mesh.visible = true;
      this.eta -= dt;
      this.heatSpike = Math.max(0, this.heatSpike - dt * 2);
      const tau = Math.max(0, this.eta * this.rate);
      this.incomingStep(tau, dt, streaks, me);
      if (this.eta <= 0) this.touchdown();
    }
    if (this.ph_ === Ph.Skipping) this.skipStep(dt);
    this.flutterStep(dt, streaks);
    this.writeMatrices(off.x, off.z);
  }

  private readonly _a = new THREE.Vector2();

  private incomingStep(tau: number, dt: number, streaks: Streaks, _me: THREE.Vector3 | null): void {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    const P = this.at(tau, this._a);
    const alt = P.y;
    const px = -this.dz, pz = this.dx;
    // core
    this.coreX = this.tx - this.dx * P.x;
    this.coreZ = this.tz - this.dz * P.x;
    this.coreY = this.ty + 3 + alt;
    this.coreSpin += dt * 0.25;
    if (!this.broken && alt < 70000) {
      this.broken = true;
      this.heatSpike = 1.5;
      this.flashAt(this.coreX - off.x, this.coreY, this.coreZ - off.z, 1);
    }
    if (!this.flash40 && alt < 40000) {
      this.flash40 = true;
      this.heatSpike = 1.2;
    }
    if (!this.flash15 && alt < 15000) {
      this.flash15 = true;
      this.heatSpike = 1.2;
      this.flashAt(this.coreX - off.x, this.coreY, this.coreZ - off.z, 0.7);
    }
    const f = this.broken ? Math.max(0, Math.min(1, 1 - alt / 70000)) : 0;
    // truss: ahead (lands first), 400 m to the side, steeper
    if (!this.trussLanded) {
      const lead = 6 * this.rate;
      const T = this.at(Math.max(0, tau - lead), this._b);
      const b = smooth(0, 0.2, f);
      const h = P.x + (T.x * 0.75 - P.x) * b;
      this.trussX = this.tx - this.dx * h + px * -420 * f;
      this.trussZ = this.tz - this.dz * h + pz * -420 * f;
      this.trussY = this.ty + 3 + alt + (T.y - alt) * b;
      this.trussSpin += dt * (this.broken ? 0.9 : 0.25);
      const gy = groundAt(ctx, this.trussX - off.x, this.trussZ - off.z);
      if (this.broken && (tau - lead <= 0 || this.trussY < gy + 2)) this.landTruss(gy);
    }
    // wing clusters: steeper (high drag), burst at 6 km
    for (const c of [1, 2] as const) {
      if (this.clusterBurst[c]) continue;
      const sgn = c === 1 ? -1 : 1;
      const h = P.x * (1 - 0.95 * f);
      const cx = this.tx - this.dx * h + px * sgn * 300 * f;
      const cz = this.tz - this.dz * h + pz * sgn * 300 * f;
      const cy = this.ty + 3 + alt * (this.broken ? 1 + 0.1 * f : 1);
      const roll = this.coreSpin * (this.broken ? 2.2 * sgn : 1);
      for (const w of this.wings) {
        if (w.cluster !== c) continue;
        // the wing's place: rotate its offset with the tumbling cluster
        _q.setFromAxisAngle(UP, Math.atan2(this.dx, this.dz));
        _q2.setFromAxisAngle(AZ, roll);
        _q.multiply(_q2);
        _o.set(this.broken ? w.ox - sgn * 90 : w.ox, w.oy, w.oz).applyQuaternion(_q);
        w.x = (this.broken ? cx : this.coreX) + _o.x;
        w.y = (this.broken ? cy : this.coreY) + _o.y;
        w.z = (this.broken ? cz : this.coreZ) + _o.z;
        w.yaw = Math.atan2(this.dx, this.dz);
        w.roll = roll;
      }
      if (this.broken && cy - this.ty < 6000) this.burst(c, cx, cy, cz);
      // plasma around the cluster
      if (this.broken) this.sheath(streaks, cx - off.x, cy, cz - off.z, 70, alt);
    }
    // plasma: one big sheath before the break, then core + truss
    if (!this.broken) this.sheath(streaks, this.coreX - off.x, this.coreY, this.coreZ - off.z, 130, alt);
    else {
      this.sheath(streaks, this.coreX - off.x, this.coreY, this.coreZ - off.z, 45, alt);
      if (!this.trussLanded) this.sheath(streaks, this.trussX - off.x, this.trussY, this.trussZ - off.z, 60, this.trussY - this.ty);
    }
    // booms and the roar
    const cam = ctx.engine.camera.position;
    const lx = this.coreX - off.x, lz = this.coreZ - off.z;
    const camD = Math.sqrt((cam.x - lx) ** 2 + (cam.y - this.coreY) ** 2 + (cam.z - lz) ** 2);
    if (!this.boomed[0] && alt < 25000) {
      this.boomed[0] = true;
      _p.set(lx, this.coreY, lz);
      sonicBoom(ctx, _p, 3);
    }
    if (!this.boomed[1] && alt < 12000) {
      this.boomed[1] = true;
      _p.set(lx, this.coreY, lz);
      sonicBoom(ctx, _p, 3);
    }
    if (!this.roared && alt < 9000 && camD < 14000) {
      this.roared = true;
      _p.set(lx, this.coreY, lz);
      reentryRoar(ctx, _p, 3);
    }
    this.proxy.position.set(lx, this.coreY, lz);
  }

  private readonly _b = new THREE.Vector2();

  private sheath(streaks: Streaks, x: number, y: number, z: number, size: number, alt: number): void {
    if (alt < 1500) return;
    const cam = this.ctx.engine.camera.position;
    const d = Math.sqrt((cam.x - x) ** 2 + (cam.y - y) ** 2 + (cam.z - z) ** 2);
    const v = SS.coreSpeed + 0.12 * alt;
    const heat = Math.min(2.2, 0.4 + v / 3500 + this.heatSpike) * smooth(1500, 5000, alt);
    const w = Math.max(size * 0.5, d * 0.006) * (1 + this.heatSpike * 0.5);
    const len = Math.min(16000, size * 4 + v * 0.8);
    const g = ((8 + 17 * Math.sqrt(smooth(0, 20000, alt))) * Math.PI) / 180;
    const cg = Math.cos(g), sg = Math.sin(g);
    // head a little ahead of the piece (the shock in front), tail back along the path
    streaks.add(x + this.dx * cg * size * 0.4, y - sg * size * 0.4, z + this.dz * cg * size * 0.4, x - this.dx * cg * len, y + sg * len, z - this.dz * cg * len, w, heat);
  }

  private flashAt(x: number, y: number, z: number, k: number): void {
    const kit = fxKit(this.ctx);
    if (!kit) return;
    const s = kit.s;
    s.reset();
    s.x = x;
    s.y = y;
    s.z = z;
    s.life = 0.9;
    s.size0 = 400 * k;
    s.size1 = 900 * k;
    s.cell = CELL.GLOW;
    s.ramp = RAMP.FLASH;
    s.tint(1, 0.85, 0.6, 1);
    kit.glow.emit(s, kit.time);
    try {
      (this.ctx.env as { addFlash?(p: number, d?: number, c?: THREE.ColorRepresentation): void }).addFlash?.(0.35 * k, 1.2, 0xffd0a0);
    } catch {
      /* no env flash */
    }
  }

  /** A wing cluster bursts at 6 km: 3 wings flutter, the 4th burns up. */
  private burst(c: 1 | 2, cx: number, cy: number, cz: number): void {
    this.clusterBurst[c] = true;
    const off = this.ctx.origin.offset;
    this.flashAt(cx - off.x, cy, cz - off.z, 0.4);
    let n = 0;
    for (const w of this.wings) {
      if (w.cluster !== c) continue;
      if (n++ === 3) {
        w.st = W.Gone;
        continue;
      }
      w.st = W.Flutter;
      w.t = 0;
      w.vx = this.dx * rr(160, 260) + rr(-30, 30);
      w.vz = this.dz * rr(160, 260) + rr(-30, 30);
      w.glintT = rr(0, 1);
    }
  }

  private flutterStep(dt: number, streaks: Streaks): void {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    const wind = ctx.env.wind;
    for (const w of this.wings) {
      if (w.st !== W.Flutter) continue;
      w.t += dt;
      const t = w.t;
      // forward speed bleeds off; the fall settles into a slow tumble (~40 s from 6 km)
      const k = Math.exp(-dt / 4);
      w.vx = w.vx * k + (wind ? wind.x : 3) * (1 - k);
      w.vz = w.vz * k + (wind ? wind.z : 0) * (1 - k);
      const sway = Math.sin(t * 0.55 + w.ph) * 30;
      const vy = -(150 + 120 * Math.exp(-t / 6)) * (40 / Math.max(10, SS.wingFallS)) * (0.7 + 0.3 * Math.abs(Math.cos(t * 0.8 + w.ph)));
      w.x += (w.vx - this.dz * sway * 0.6) * dt;
      w.z += (w.vz + this.dx * sway * 0.6) * dt;
      w.y += vy * dt;
      const gy = groundAt(ctx, w.x - off.x, w.z - off.z);
      const agl = w.y - gy;
      // tumbling about its long axis, flattening out near the ground (sky side up)
      const flat = smooth(400, 80, agl);
      w.roll = (t * 1.3 + w.ph) * (1 - flat) + (Math.round((t * 1.3 + w.ph) / Math.PI) * Math.PI) * flat;
      w.yaw += dt * 0.15 * Math.sin(w.ph);
      // a glint now and then (the sun on the cells)
      w.glintT -= dt;
      if (w.glintT <= 0) {
        w.glintT = rr(0.6, 2.2);
        const kit = fxKit(ctx);
        if (kit) {
          const s = kit.s;
          s.reset();
          s.x = w.x - off.x;
          s.y = w.y;
          s.z = w.z - off.z;
          s.life = 0.35;
          s.size0 = 30;
          s.size1 = 8;
          s.cell = CELL.STAR;
          s.ramp = RAMP.GLINT;
          s.tint(1, 0.9, 0.6, 1);
          kit.glow.emit(s, kit.time);
        }
      }
      // a faint burning edge high up
      if (w.y - this.ty > 2500) this.sheath(streaks, w.x - off.x, w.y, w.z - off.z, 20, w.y - this.ty);
      if (agl <= 1.2) this.landWing(w, gy);
    }
  }

  /** A wing lands flat: a ramp (one end resting 4 m up), streamed collider, crush under it. */
  private landWing(w: Wing, gy: number): void {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    w.st = W.Landed;
    w.roll = Math.round(w.roll / Math.PI) * Math.PI;
    w.tilt = Math.atan2(rr(2.5, 5), 70) * (Math.random() < 0.5 ? 1 : -1);
    w.y = gy + 2.2;
    this.stats.wingsLanded++;
    const lx = w.x - off.x, lz = w.z - off.z;
    _p.set(lx, gy + 1, lz);
    try {
      ctx.damage?.apply({ position: _p, radius: 36, impulse: 22, damage: 2600, kind: 'crush', source: 'solarstorm.wing', sourceRef: this, falloff: 'none' });
    } catch {
      /* no D01 */
    }
    ctx.fx.dust(_p, 7, 0xc8b89a);
    try {
      ctx.features.shockwave?.spawn({ position: _p.clone(), tier: 'small', reach: 120, source: 'solarstorm', damage: false, strength: 0.5 });
    } catch {
      /* no F02 */
    }
    impactSound(ctx, _p, 1.2);
    // the slab: a streamed static cuboid along the wing (70 × 30), tilted into a ramp
    const ax = w.x, ay = w.y, az = w.z, yaw = w.yaw, tilt = w.tilt;
    _e.set(0, yaw, tilt, 'YXZ');
    _q.setFromEuler(_e);
    const qx = _q.x, qy = _q.y, qz = _q.z, qw = _q.w;
    try {
      const id = ctx.colliders.addStatic('solarstorm', { minX: ax - 40, minY: ay - 8, minZ: az - 40, maxX: ax + 40, maxY: ay + 8, maxZ: az + 40 }, () => {
        const o = ctx.origin.offset;
        const col = ctx.physics.world.createCollider(
          RAPIER.ColliderDesc.cuboid(35, 0.35, 15)
            .setTranslation(ax - o.x, ay, az - o.z)
            .setRotation({ x: qx, y: qy, z: qz, w: qw })
            .setCollisionGroups(groups(G.WORLD, G.ALL))
            .setFriction(0.9),
        );
        ctx.physics.tag(col, { kind: 'misc', material: 'metal' });
        return [col];
      });
      this.wingCols.push(id);
    } catch (err) {
      reportError('[solarstorm] wing collider', err);
    }
    try {
      ctx.events.emit('bigMoment', { position: _p.clone(), score: 0.55, kind: 'solarstorm.wing', radius: 60 });
    } catch {
      /* no director */
    }
  }

  private landTruss(gy: number): void {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    this.trussLanded = true;
    this.trussY = gy + 2;
    const lx = this.trussX - off.x, lz = this.trussZ - off.z;
    _p.set(lx, gy + 2, lz);
    try {
      ctx.fx.blast?.({ position: _p, tier: 'medium', radius: 40, normal: UP, source: 'solarstorm.station' });
    } catch (err) {
      reportError('[solarstorm] truss blast', err);
    }
    try {
      ctx.features.craters?.add({ position: _p, radius: 12, kind: 'crater', fire: true, source: 'solarstorm.station' });
    } catch {
      /* no D04 */
    }
    try {
      ctx.damage?.chain({ points: [new THREE.Vector3(lx - this.dz * 55, gy + 2, lz + this.dx * 55), new THREE.Vector3(lx + this.dz * 55, gy + 2, lz - this.dx * 55)], speed: 400, spacing: 12, input: { radius: 10, impulse: 25, damage: 1800, kind: 'crush', source: 'solarstorm.truss', sourceRef: this } });
    } catch {
      /* no D01 */
    }
    ctx.fx.fuelFire?.({ position: _p.clone(), size: 6, duration: 120, onWater: false });
    impactSound(ctx, _p, 2.5);
    try {
      ctx.events.emit('bigMoment', { position: _p.clone(), score: 0.7, kind: 'solarstorm.truss', radius: 120 });
    } catch {
      /* no director */
    }
  }

  // ─────────────────────────────── the core skips ───────────────────────────────

  private touchdown(): void {
    this.ph_ = Ph.Skipping;
    this.coreX = this.tx;
    this.coreZ = this.tz;
    this.coreY = this.ty + 3;
    this.hop = 0;
    this.startHop();
  }

  /** A touchdown at the core's place, then the next hop (or the slide). */
  private startHop(): void {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    const lx = this.coreX - off.x, lz = this.coreZ - off.z;
    const gy = groundAt(ctx, lx, lz);
    _p.set(lx, gy + 2, lz);
    this.stats.touchdowns++;
    const big = this.hop === 0;
    try {
      ctx.fx.blast?.({ position: _p, tier: big ? 'huge' : 'medium', radius: big ? 70 : 45, normal: UP, source: 'solarstorm.station' });
    } catch (err) {
      reportError('[solarstorm] core blast', err);
    }
    try {
      ctx.features.shockwave?.spawn({ position: _p.clone(), tier: big ? 'medium' : 'small', reach: big ? 600 : 300, source: 'solarstorm', damage: true, strength: big ? 1 : 0.7 });
    } catch {
      /* no F02 */
    }
    try {
      ctx.terrain?.addModifier?.({ kind: 'crater', ax: this.coreX, az: this.coreZ, r: big ? SS.craterR : SS.craterR * 0.7, depth: big ? 7 : 4.5, rim: big ? 3 : 2, source: 'T4-N05' });
    } catch {
      /* no W06 */
    }
    try {
      ctx.features.craters?.add({ position: _p, radius: big ? SS.craterR : SS.craterR * 0.7, kind: 'crater', fire: true, source: 'solarstorm.station', cut: false });
    } catch {
      /* no D04 */
    }
    try {
      ctx.terrain?.blastTrees?.(_p, 30);
    } catch {
      /* no trees */
    }
    this.collapseAround(lx, gy, lz, SS.pathW + 8);
    impactSound(ctx, _p, big ? 4 : 2.5);
    ctx.cameraRig.shake(big ? 0.6 : 0.35, big ? 2.2 : 1.4);
    ctx.events.emit('vibrate', { pattern: big ? [120, 60, 240] : [60, 30, 120] });
    try {
      ctx.events.emit('bigMoment', { position: _p.clone(), score: big ? 1 : 0.8, kind: 'solarstorm.core', radius: big ? 200 : 120 });
    } catch {
      /* no director */
    }
    if (this.firstTouch) {
      this.firstTouch = false;
      const cam = ctx.engine.camera.position;
      if ((cam.x - lx) ** 2 + (cam.z - lz) ** 2 < SS.slowMoReach * SS.slowMoReach) ctx.game.slowMo(0.4, 1.5);
      ctx.events.emit('toast', { text: '☄ The station core hits and SKIPS', ms: 2400 });
    }
    const sk = SS.skips[this.hop];
    if (sk) {
      this.hx = this.coreX;
      this.hz = this.coreZ;
      this.hopT = 0;
      this.hopD = Math.sqrt((8 * sk[1]) / 9.8);
      // the ground along the hop: a D01 crush sweep along the skidding contact
      try {
        ctx.damage?.chain({ points: [new THREE.Vector3(lx, gy + 2, lz), new THREE.Vector3(lx + this.dx * 40, gy + 2, lz + this.dz * 40)], speed: 300, spacing: 10, input: { radius: SS.pathW / 2, impulse: 30, damage: 2400, kind: 'crush', source: 'solarstorm.core', sourceRef: this } });
      } catch {
        /* no D01 */
      }
    } else {
      // the slide: a furrow (W06 trench), a crush chain along it
      this.sliding = true;
      this.hx = this.coreX;
      this.hz = this.coreZ;
      this.hopT = 0;
      this.hopD = (2 * SS.slide) / 55;
      this.slideL = SS.slide;
      this.markAcc = 0;
      try {
        ctx.terrain?.addModifier?.({ kind: 'trench', ax: this.coreX, az: this.coreZ, r: 8, depth: 3, rim: 1.5, dirX: this.dx, dirZ: this.dz, len: SS.slide, source: 'T4-N05' });
      } catch {
        /* no W06 */
      }
      try {
        ctx.damage?.chain({ points: [new THREE.Vector3(lx, gy + 2, lz), new THREE.Vector3(lx + this.dx * SS.slide, gy + 2, lz + this.dz * SS.slide)], speed: 55, spacing: 12, input: { radius: SS.pathW / 2, impulse: 30, damage: 2400, kind: 'crush', source: 'solarstorm.core', sourceRef: this } });
      } catch {
        /* no D01 */
      }
    }
  }

  /** D02 lots within r of the touchdown come down (one collapse per lot). */
  private collapseAround(lx: number, gy: number, lz: number, r: number): void {
    const cd = this.ctx.cityDamage;
    if (!cd) return;
    const seen: string[] = [];
    _p.set(lx, gy, lz);
    try {
      cd.forEachSection(_p, r, (set, lot) => {
        const k = `${set}#${lot}`;
        if (seen.includes(k) || seen.length > 12) return;
        seen.push(k);
      });
      for (const k of seen) {
        const i = k.lastIndexOf('#');
        cd.collapse(k.slice(0, i), +k.slice(i + 1), 1);
        this.stats.collapsed++;
      }
    } catch (err) {
      reportError('[solarstorm] collapse', err);
    }
  }

  private skipStep(dt: number): void {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    this.hopT += dt;
    if (!this.sliding) {
      const sk = SS.skips[this.hop];
      const u = Math.min(1, this.hopT / this.hopD);
      this.coreX = this.hx + this.dx * sk[0] * u;
      this.coreZ = this.hz + this.dz * sk[0] * u;
      const gy = groundAt(ctx, this.coreX - off.x, this.coreZ - off.z);
      this.coreY = gy + 3 + 4 * sk[1] * u * (1 - u);
      this.coreSpin += dt * (sk[0] / this.hopD) * 0.05;
      this.trailFx(this.coreX - off.x, this.coreY, this.coreZ - off.z, 1);
      if (u >= 1) {
        this.hop++;
        this.startHop();
      }
    } else {
      const u = Math.min(1, this.hopT / this.hopD);
      const s = this.slideL * (1 - (1 - u) * (1 - u));
      const px = this.coreX, pz = this.coreZ;
      this.coreX = this.hx + this.dx * s;
      this.coreZ = this.hz + this.dz * s;
      const gy = groundAt(ctx, this.coreX - off.x, this.coreZ - off.z);
      this.coreY = gy + 2.2;
      this.coreSpin += dt * 0.6 * (1 - u);
      const step = Math.sqrt((this.coreX - px) ** 2 + (this.coreZ - pz) ** 2);
      this.markAcc += step;
      if (this.markAcc > 12) {
        this.markAcc = 0;
        _p.set(this.coreX - off.x, gy + 0.1, this.coreZ - off.z);
        try {
          ctx.features.craters?.mark(_p, 6, 'dirt');
        } catch {
          /* no D04 */
        }
        ctx.fx.dust(_p, 3, 0xb09a7a);
        _o.set(px - off.x, gy + 0.1, pz - off.z);
        ctx.fx.gouge?.(_o, _p, 8);
      }
      this.trailFx(this.coreX - off.x, this.coreY, this.coreZ - off.z, 1 - u);
      if (u >= 1) this.hulk(gy);
    }
    this.proxy.position.set(this.coreX - off.x, this.coreY, this.coreZ - off.z);
  }

  private trailFx(x: number, y: number, z: number, k: number): void {
    const kit = fxKit(this.ctx);
    if (!kit || Math.random() > 0.6) return;
    const s = kit.s;
    s.reset();
    s.x = x + rr(-3, 3);
    s.y = y + 2;
    s.z = z + rr(-3, 3);
    s.vy = rr(2, 6);
    s.life = rr(3, 6);
    s.size0 = 3 * k + 1;
    s.size1 = 14 * k + 4;
    s.cell = CELL.SMOKE_A;
    s.ramp = RAMP.FIRE_SMOKE;
    s.tint(0.5, 0.45, 0.42, 0.8);
    kit.main.emit(s, kit.time);
    s.reset();
    s.x = x;
    s.y = y + 1;
    s.z = z;
    s.vx = rr(-6, 6);
    s.vy = rr(4, 12);
    s.vz = rr(-6, 6);
    s.ay = -9.8;
    s.life = rr(0.6, 1.4);
    s.size0 = 0.5;
    s.size1 = 0.15;
    s.cell = CELL.SPARK;
    s.ramp = RAMP.EMBER;
    kit.glow.emit(s, kit.time);
  }

  /** The core stops: a burning hulk (streamed static collider + a long fire). */
  private hulk(gy: number): void {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    this.ph_ = Ph.Done;
    this.sliding = false;
    const ax = this.coreX, az = this.coreZ, ay = gy + 2.2;
    _p.set(ax - off.x, ay, az - off.z);
    ctx.fx.fuelFire?.({ position: _p.clone(), size: 9, duration: 300, onWater: false });
    try {
      this.hulkCol = ctx.colliders.addStatic('solarstorm', { minX: ax - 30, minY: ay - 8, minZ: az - 30, maxX: ax + 30, maxY: ay + 12, maxZ: az + 30 }, () => {
        const o = ctx.origin.offset;
        const yaw = Math.atan2(this.dx, this.dz);
        _q.setFromAxisAngle(UP, yaw);
        const col = ctx.physics.world.createCollider(
          RAPIER.ColliderDesc.cuboid(3, 3, 22)
            .setTranslation(ax - o.x, ay - 2, az - o.z)
            .setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w })
            .setCollisionGroups(groups(G.WORLD, G.ALL))
            .setFriction(0.8),
        );
        ctx.physics.tag(col, { kind: 'misc', material: 'metal' });
        return [col];
      });
    } catch (err) {
      reportError('[solarstorm] hulk', err);
    }
    ctx.events.emit('toast', { text: '☄ The station core came to rest, burning', ms: 2400 });
  }

  // ─────────────────────────────── matrices ───────────────────────────────

  private writeMatrices(ox: number, oz: number): void {
    const bm = this.mesh;
    if (!bm) return;
    const yaw = Math.atan2(this.dx, this.dz);
    // core: aligned with the path, tumbling slowly (rolling end over end while it skips)
    _q.setFromAxisAngle(UP, yaw);
    _q2.setFromAxisAngle(AX, this.ph_ === Ph.Done ? 0.12 : this.coreSpin);
    _q.multiply(_q2);
    _m.compose(_p.set(this.coreX - ox, this.coreY + (this.ph_ === Ph.Done ? 3 : 0), this.coreZ - oz), _q, _s.set(1, 1, 1));
    bm.setMatrixAt(this.iCore, _m);
    bm.setVisibleAt(this.iCore, true);
    // truss: before the break it sits on the core; after it, its own path, cartwheeling
    if (!this.broken) {
      _q.setFromAxisAngle(UP, yaw);
      _q2.setFromAxisAngle(AZ, this.coreSpin);
      _q.multiply(_q2);
      _m.compose(_p.set(this.coreX - ox, this.coreY + 6, this.coreZ - oz), _q, _s);
    } else {
      _q.setFromAxisAngle(UP, yaw);
      _q2.setFromAxisAngle(AZ, this.trussLanded ? 0.08 : this.trussSpin);
      _q.multiply(_q2);
      _m.compose(_p.set(this.trussX - ox, this.trussY, this.trussZ - oz), _q, _s);
    }
    bm.setMatrixAt(this.iTruss, _m);
    bm.setVisibleAt(this.iTruss, true);
    for (const w of this.wings) {
      if (w.st === W.Gone) {
        bm.setVisibleAt(w.inst, false);
        continue;
      }
      _e.set(0, w.yaw, w.st === W.Landed ? w.tilt : 0, 'YXZ');
      _q.setFromEuler(_e);
      if (w.st === W.Attached) _q2.setFromAxisAngle(AZ, w.roll);
      else _q2.setFromAxisAngle(AX, w.roll);
      _q.multiply(_q2);
      _m.compose(_p.set(w.x - ox, w.y, w.z - oz), _q, _s);
      bm.setMatrixAt(w.inst, _m);
      bm.setVisibleAt(w.inst, true);
    }
  }

  /** The director's follow: predicted touchdown (LOCAL) + seconds to it. */
  follow(): { predict(out: THREE.Vector3): number; alive(): boolean } {
    return {
      predict: (out: THREE.Vector3) => {
        const off = this.ctx.origin.offset;
        out.set(this.tx - off.x, this.ty, this.tz - off.z);
        return this.ph_ === Ph.Incoming ? Math.max(0, this.eta) : -1;
      },
      alive: () => this.ph_ === Ph.Incoming || this.ph_ === Ph.Skipping,
    };
  }

  /** The hulk / slabs / pieces go (cleanup), the station can come again. */
  clearPieces(): void {
    const ctx = this.ctx;
    for (const id of this.wingCols) {
      try {
        ctx.colliders.remove(id);
      } catch {
        /* gone */
      }
    }
    this.wingCols.length = 0;
    if (this.hulkCol > 0) {
      try {
        ctx.colliders.remove(this.hulkCol);
      } catch {
        /* gone */
      }
    }
    this.hulkCol = 0;
    this.ph_ = Ph.Idle;
    if (this.mesh) {
      this.mesh.visible = false;
      for (let i = 0; i < 10; i++) this.mesh.setVisibleAt(i, false);
    }
  }

  /** Abort a station in the sky (end storm now): pieces vanish (landed ones stay). */
  abort(): void {
    if (this.ph_ === Ph.Incoming) this.clearPieces();
  }

  status(): Record<string, unknown> {
    const names = ['idle', 'incoming', 'skipping', 'down'];
    return {
      phase: names[this.ph_],
      eta: this.ph_ === Ph.Incoming ? Math.round(this.eta) : null,
      broken: this.broken,
      wings: this.wings.map((w) => ['attached', 'flutter', 'landed', 'gone'][w.st]).join(','),
      touchdowns: this.stats.touchdowns,
      target: this.ph_ !== Ph.Idle ? { x: Math.round(this.tx), z: Math.round(this.tz) } : null,
    };
  }

  dispose(): void {
    this.clearPieces();
    if (this.mesh) {
      this.mesh.removeFromParent();
      this.mesh.dispose();
    }
    this.proxy.removeFromParent();
    this.mesh = null;
  }
}
