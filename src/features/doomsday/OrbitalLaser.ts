import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { Weapons } from '../weapons/Weapons';
import type { Tracers } from '../weapons/Tracers';
import { designate, type Designation } from '../airstrikes/Designator';
import { surfaceAt } from '../airstrikes/util';
import { warmMaterials } from '../../core/warm';
import { DCFG } from './config';
import { len2 } from '../../core/math';

/**
 * X06 · the ORBITAL LASER: a 20 m column of white-violet light from space. 0.6 s of a thin targeting line, then the
 * beam: its ground spot follows the crosshair (weapon, FIRE held, ≤ 60 m/s), a heading (`doomsday laser`) or a drawn
 * polyline (map / `laser path`). Every 0.1 s one D01 beam capsule from the last spot to this one (D02 / D03 cut
 * structures along the line) and every 0.2 s a vertical capsule down the column (towers); dust, sparks and fires
 * along the cut, steam over water; a molten trench = ONE instanced quad batch (≤ 400, glowing orange → black over
 * 60 s, scene child: the floating origin shifts it) + small D04 molten craters every 40 m. The column and the ground
 * glow draw into X01's tracer batch (0 draws).
 */

const TRENCH_VS = /* glsl */ `
attribute vec2 aLife; // born (game s), seed
uniform float uNow;
uniform float uLife;
varying vec2 vUv;
varying float vAge;
varying float vSeed;
void main() {
  vUv = uv;
  vAge = (uNow - aLife.x) / uLife;
  vSeed = aLife.y;
  vec4 mv = viewMatrix * modelMatrix * instanceMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mv;
}`;

const TRENCH_FS = /* glsl */ `
varying vec2 vUv;
varying float vAge;
varying float vSeed;
void main() {
  if (vAge > 1.0 || vAge < 0.0) discard;
  vec2 c = vUv * 2.0 - 1.0;
  float across = abs(c.x);
  float edge = 1.0 - smoothstep(0.55, 1.0, max(across, abs(c.y) * 0.85));
  if (edge < 0.02) discard;
  float n = fract(sin(dot(floor(vUv * vec2(6.0, 9.0)) + vSeed * 13.0, vec2(12.9898, 78.233))) * 43758.5453);
  // molten core (white-orange) cooling to a red seam, then black glassy char
  float heat = clamp(1.0 - vAge * 2.2, 0.0, 1.0) * (1.0 - smoothstep(0.0, 0.7, across));
  float seam = clamp(1.0 - vAge * 1.25, 0.0, 1.0) * (1.0 - smoothstep(0.0, 0.35, across)) * (0.6 + 0.4 * n);
  vec3 col = vec3(0.05, 0.04, 0.045) * (0.7 + 0.6 * n);
  col += vec3(2.8, 0.9, 0.18) * seam;
  col += vec3(4.0, 2.6, 1.3) * heat * heat;
  float a = edge * (0.9 - 0.4 * smoothstep(0.75, 1.0, vAge));
  gl_FragColor = vec4(col, a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

type Mode = 'weapon' | 'path';

const _o = new THREE.Vector3();
const _d = new THREE.Vector3();
const _p = new THREE.Vector3();
const _n = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _s = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);
const _des: Designation = { p: new THREE.Vector3(), n: new THREE.Vector3(0, 1, 0), roof: false };

interface LaserLog {
  name: string;
  mode: Mode;
  seconds: number;
  beamCalls: number;
  columnCalls: number;
  reached: number;
  decals: number;
  craters: number;
  steam: number;
  length: number;
}

export class OrbitalLaser {
  readonly ready = true;
  private on = false;
  private mode: Mode = 'weapon';
  private phase: 'charge' | 'fire' = 'charge';
  private t = 0;
  private dur = 6;
  /** LOCAL ground spot now, at the last damage tick, at the last decal / crater. */
  private spot = new THREE.Vector3();
  private tickFrom = new THREE.Vector3();
  private decalFrom = new THREE.Vector3();
  private craterFrom = new THREE.Vector3();
  private aim = new THREE.Vector3();
  private aimT = 0;
  private tick = 0;
  private colTick = 0;
  private fxT = 0;
  private firstDecal = true;
  /** Path mode: LOCAL polyline (x, z pairs), its cumulative lengths, speed (m/s). */
  private pts: number[] = [];
  private cum: number[] = [];
  private pathLen = 0;
  private speed = 60;
  private name = '';
  private clock = 0;
  private realT = 0;
  private dmg = { position: new THREE.Vector3(), dir: new THREE.Vector3() };
  private logEntry: LaserLog | null = null;
  // trench decals
  private mesh: THREE.InstancedMesh | null = null;
  private mat: THREE.ShaderMaterial | null = null;
  private life: THREE.InstancedBufferAttribute | null = null;
  private next = 0;
  private used = 0;

  constructor(private ctx: GameContext) {}

  init(): void {
    const cap = Math.max(16, DCFG.laser.decalCap | 0);
    const geo = new THREE.PlaneGeometry(1, 1);
    geo.rotateX(-Math.PI / 2);
    this.life = new THREE.InstancedBufferAttribute(new Float32Array(cap * 2).fill(-1e6), 2);
    geo.setAttribute('aLife', this.life);
    this.mat = new THREE.ShaderMaterial({
      vertexShader: TRENCH_VS, fragmentShader: TRENCH_FS, transparent: true, depthWrite: false,
      polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4,
      uniforms: { uNow: { value: 0 }, uLife: { value: DCFG.laser.decalLife } },
    });
    this.mesh = new THREE.InstancedMesh(geo, this.mat, cap);
    this.mesh.count = 0;
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 2;
    this.mesh.userData.owner = 'doomsday';
    this.ctx.engine.scene.add(this.mesh);
  }

  warmup(): void {
    if (this.mat) warmMaterials(this.ctx, [{ material: this.mat, instanced: true, geometry: this.mesh?.geometry }]);
  }

  // ── starting it ──

  /** From the weapon: the spot starts at the crosshair's ground point and follows it while FIRE is held (≤ 6 s). */
  fromWeapon(at: THREE.Vector3): string {
    this.begin('weapon', at, 'the crosshair');
    this.aim.copy(at);
    this.dur = DCFG.laser.seconds;
    this.speed = DCFG.laser.speed;
    return '🛰 orbital laser: hold FIRE and sweep';
  }

  /** At a point, sweeping along a compass heading (deg) for 6 s at 60 m/s. */
  sweep(at: THREE.Vector3, heading: number, name: string): string {
    const off = this.ctx.origin.offset;
    const L = DCFG.laser.speed * DCFG.laser.seconds;
    const h = (heading * Math.PI) / 180;
    return this.path(
      [
        { ax: at.x + off.x, az: at.z + off.z },
        { ax: at.x + off.x + Math.sin(h) * L, az: at.z + off.z - Math.cos(h) * L },
      ],
      name,
    );
  }

  /** Along an ABSOLUTE polyline: at least `pathMinS`, at most `pathMaxS`, ≤ 60 m/s unless the path is longer. */
  path(points: readonly { ax: number; az: number }[], name: string): string {
    if (!points || points.length < 2) return 'error: the laser needs a path of at least 2 points';
    const off = this.ctx.origin.offset;
    this.pts.length = 0;
    this.cum.length = 0;
    let L = 0;
    for (let i = 0; i < points.length; i++) {
      const x = points[i].ax - off.x, z = points[i].az - off.z;
      if (!Number.isFinite(x) || !Number.isFinite(z)) continue;
      if (this.pts.length) L += len2(x - this.pts[this.pts.length - 2], z - this.pts[this.pts.length - 1]);
      this.pts.push(x, z);
      this.cum.push(L);
    }
    if (this.pts.length < 4 || L < 5) return 'error: the laser path is too short';
    const C = DCFG.laser;
    this.pathLen = L;
    this.dur = THREE.MathUtils.clamp(L / C.speed, C.pathMinS, C.pathMaxS);
    this.speed = L / this.dur;
    _p.set(this.pts[0], 0, this.pts[1]);
    _p.y = surfaceAt(this.ctx, _p.x, _p.z);
    this.begin('path', _p, name);
    return `🛰 orbital laser on ${name}: ${Math.round(L)} m in ${this.dur.toFixed(1)} s (beam 20 m, a molten trench behind it)`;
  }

  private begin(mode: Mode, at: THREE.Vector3, name: string): void {
    this.on = true;
    this.mode = mode;
    this.phase = 'charge';
    this.t = 0;
    this.realT = 0;
    this.spot.copy(at);
    this.tickFrom.copy(at);
    this.decalFrom.copy(at);
    this.craterFrom.copy(at);
    this.tick = this.colTick = this.fxT = 0;
    this.firstDecal = true;
    this.name = name;
    this.logEntry = { name, mode, seconds: 0, beamCalls: 0, columnCalls: 0, reached: 0, decals: 0, craters: 0, steam: 0, length: 0 };
    this.ctx.events.emit('doomsday.started', { kind: 'laser', position: at.clone(), radius: DCFG.laser.width / 2 });
    this.ctx.events.emit('vibrate', { pattern: [30, 30, 30, 30, 200] });
  }

  stop(): void {
    this.on = false;
  }

  /** Every trench cools at once (`doomsday clear`). */
  clearTrench(): void {
    if (!this.life) return;
    (this.life.array as Float32Array).fill(-1e6);
    this.life.needsUpdate = true;
    this.used = 0;
    if (this.mesh) this.mesh.count = 0;
  }

  // ── per frame ──

  update(dt: number, realDt: number): void {
    this.clock += dt;
    if (this.mat) this.mat.uniforms.uNow.value = this.clock;
    if (this.mesh && this.used > 0) this.mesh.count = this.used;
    if (!this.on) return;
    const C = DCFG.laser;
    const { ctx } = this;
    this.t += dt;
    this.realT += realDt;
    if (this.phase === 'charge') {
      if (this.t < 0.6) return;
      this.phase = 'fire';
      this.t = 0;
      ctx.fx.flash?.(this.spot.x, this.spot.y + 5, this.spot.z, 400, 4, 300);
    }
    // where the spot goes
    if (this.mode === 'weapon') {
      const w = ctx.weapons as Weapons | undefined;
      const held = !!w && w.armed && w.current?.id === 'orbitalLaser' && w.fireHeld();
      if ((!held && this.t > 1.5) || this.t > this.dur) return this.finish();
      this.aimT -= realDt;
      if (held && w && this.aimT <= 0) {
        this.aimT = 0.1;
        _o.copy(w.aimOrigin);
        _d.copy(w.aimDir);
        if (designate(ctx, _o, _d, 6000, _des)) this.aim.copy(_des.p);
      }
      _d.set(this.aim.x - this.spot.x, 0, this.aim.z - this.spot.z);
      const D = _d.length();
      const step = Math.min(D, C.speed * dt);
      if (D > 1e-3) this.spot.addScaledVector(_d, step / D);
    } else {
      if (this.t > this.dur) return this.finish();
      this.along(Math.min(this.pathLen, this.t * this.speed), this.spot);
    }
    this.spot.y = surfaceAt(ctx, this.spot.x, this.spot.z);
    if (this.logEntry) this.logEntry.seconds = Math.round(this.t * 10) / 10;
    this.damageTicks(dt);
    this.trench();
    this.fx(dt);
  }

  /** Point at distance s along the path (LOCAL x / z into out). */
  private along(s: number, out: THREE.Vector3): void {
    const P = this.pts, cum = this.cum;
    for (let i = 1; i < cum.length; i++) {
      if (s <= cum[i] || i === cum.length - 1) {
        const seg = Math.max(1e-6, cum[i] - cum[i - 1]);
        const k = THREE.MathUtils.clamp((s - cum[i - 1]) / seg, 0, 1);
        out.x = P[(i - 1) * 2] + (P[i * 2] - P[(i - 1) * 2]) * k;
        out.z = P[(i - 1) * 2 + 1] + (P[i * 2 + 1] - P[(i - 1) * 2 + 1]) * k;
        return;
      }
    }
  }

  private damageTicks(dt: number): void {
    const C = DCFG.laser;
    const { ctx } = this;
    const D = ctx.damage;
    const L = this.logEntry;
    this.tick += dt;
    if (this.tick >= C.tick) {
      this.tick = 0;
      const dm = this.dmg;
      dm.dir.subVectors(this.spot, this.tickFrom);
      let len = dm.dir.length();
      if (len < 0.5) {
        dm.dir.set(0, -1, 0);
        dm.position.copy(this.spot).y += C.radius;
        len = C.radius * 2;
      } else {
        dm.dir.multiplyScalar(1 / len);
        dm.position.copy(this.tickFrom).y += 2;
      }
      if (L) L.length += this.tickFrom.distanceTo(this.spot);
      if (D) {
        const r = D.apply({ kind: 'beam', position: dm.position, dir: dm.dir, length: len, radius: C.radius, impulse: C.impulse, damage: C.dp, source: 'doomsday.laser', noDedupe: true, falloff: 'smooth' });
        if (L) {
          L.beamCalls++;
          L.reached += r;
        }
      }
      // people in the cut fly (C03)
      ctx.ragdolls?.impulseAt(this.spot, C.radius * 1.3, 14, 0.9);
      this.tickFrom.copy(this.spot);
    }
    this.colTick += dt;
    if (this.colTick >= C.colTick && D) {
      this.colTick = 0;
      const dm = this.dmg;
      dm.position.copy(this.spot).y += C.colLen;
      dm.dir.set(0, -1, 0);
      D.apply({ kind: 'beam', position: dm.position, dir: dm.dir, length: C.colLen, radius: C.radius * 0.8, impulse: C.impulse * 0.4, damage: C.dp * 1.4, source: 'doomsday.laser.column', noDedupe: true });
      if (L) L.columnCalls++;
    }
  }

  /** A trench quad every decalStep m (not on water), a small molten crater every 40 m. */
  private trench(): void {
    const C = DCFG.laser;
    const { ctx } = this;
    const water = this.water(this.spot);
    if (this.firstDecal || this.decalFrom.distanceTo(this.spot) >= C.decalStep) {
      if (!water) this.decal(this.decalFrom, this.spot);
      this.decalFrom.copy(this.spot);
      this.firstDecal = false;
    }
    if (this.craterFrom.distanceTo(this.spot) >= 40 && !water && ctx.craters) {
      this.craterFrom.copy(this.spot);
      const id = ctx.craters.add({ position: this.spot.clone(), radius: 8, kind: 'molten', depth: 2.5, source: 'doomsday.laser', heat: 1 });
      if (id >= 0 && this.logEntry) this.logEntry.craters++;
    }
  }

  private decal(a: THREE.Vector3, b: THREE.Vector3): void {
    const mesh = this.mesh, life = this.life;
    if (!mesh || !life) return;
    const C = DCFG.laser;
    const cap = life.count;
    const i = this.next;
    this.next = (this.next + 1) % cap;
    this.used = Math.min(cap, this.used + 1);
    // mid point, along the cut, tilted to the slope
    _p.addVectors(a, b).multiplyScalar(0.5);
    _d.subVectors(b, a);
    _d.y = 0;
    let len = _d.length();
    if (len < 0.5) {
      _d.set(1, 0, 0);
      len = 0;
    } else _d.multiplyScalar(1 / len);
    const e = 1.5;
    const hx = surfaceAt(this.ctx, _p.x + e, _p.z) - surfaceAt(this.ctx, _p.x - e, _p.z);
    const hz = surfaceAt(this.ctx, _p.x, _p.z + e) - surfaceAt(this.ctx, _p.x, _p.z - e);
    _n.set(-hx / (2 * e), 1, -hz / (2 * e)).normalize();
    _p.y = surfaceAt(this.ctx, _p.x, _p.z) + 0.12;
    // basis: x = across, y = normal, z = along
    _s.crossVectors(_n, _d).normalize();
    const along = _o.crossVectors(_s, _n).normalize();
    _m.makeBasis(_s, _n, along);
    _q.setFromRotationMatrix(_m);
    _s.set(C.width * (0.75 + Math.random() * 0.15), 1, Math.max(C.decalLen, len + 3));
    _m.compose(_p, _q, _s);
    mesh.setMatrixAt(i, _m);
    mesh.instanceMatrix.needsUpdate = true;
    const arr = life.array as Float32Array;
    arr[i * 2] = this.clock;
    arr[i * 2 + 1] = Math.random();
    life.needsUpdate = true;
    mesh.count = this.used;
    if (this.logEntry) this.logEntry.decals++;
  }

  private water(p: THREE.Vector3): boolean {
    try {
      const w = this.ctx.terrain?.waterAt?.(p.x, p.z);
      return w != null && w >= p.y - 0.3;
    } catch {
      return false;
    }
  }

  private fx(dt: number): void {
    const { ctx } = this;
    this.fxT += dt;
    if (this.fxT < 0.1) return;
    this.fxT = 0;
    const p = this.spot;
    if (this.water(p)) {
      ctx.fx.steam?.(_p.set(p.x, p.y + 2, p.z), 14);
      if (this.logEntry) this.logEntry.steam++;
      return;
    }
    _p.set(p.x + (Math.random() - 0.5) * 12, p.y + 1, p.z + (Math.random() - 0.5) * 12);
    ctx.fx.sparks(_p, _up, 1.6);
    ctx.fx.dust(_p, 1.4, 0x6b5a50);
    if (Math.random() < 0.5) ctx.fx.smoke(_p, 1.6);
    if (Math.random() < 0.25) ctx.fire?.ignite(_p, 6, 0.7);
    if (Math.random() < 0.35) ctx.fx.flash?.(p.x, p.y + 4, p.z, 220, 7, 160);
    // a low rumble through the pad / phone when it is close
    const d = ctx.engine.camera.position.distanceTo(p);
    if (d < 500 && Math.random() < 0.3) ctx.cameraRig.blastShake?.(0.25 * (1 - d / 500), 0.25, 0);
  }

  private finish(): void {
    this.on = false;
    if (this.logEntry) this.logEntry.seconds = Math.round(this.t * 10) / 10;
  }

  /** The column, the targeting line and the ground glow (X01 tracer batch). */
  render(T: Tracers): void {
    if (!this.on) return;
    const C = DCFG.laser;
    const p = this.spot;
    const cam = this.ctx.engine.camera;
    const top = Math.min(4000, cam.far * 0.85);
    const tt = this.realT;
    if (this.phase === 'charge') {
      // a thin targeting line from orbit + a contracting ring of glows on the ground
      const k = this.t / 0.6;
      T.beam(p.x, p.y, p.z, 0, -1, 0, top, 0.6 + 2 * k, 1.6, 1.2, 2.8);
      const R = C.width * (2.5 - 1.8 * k);
      for (let i = 0; i < 16; i++) {
        const a = (i / 16) * Math.PI * 2 + tt * 2;
        T.sprite(p.x + Math.cos(a) * R, p.y + 1.2, p.z + Math.sin(a) * R, 3, 1.8, 1.2, 3);
      }
      return;
    }
    const fl = 0.88 + 0.12 * Math.sin(tt * 47) + 0.06 * Math.sin(tt * 113);
    const W = C.width;
    // head at the ground, the beam runs back UP along -dir = +y: dir = (0, -1, 0)
    T.beam(p.x, p.y, p.z, 0, -1, 0, top, W * 1.6 * fl, 1.1, 0.55, 2.2);
    T.beam(p.x, p.y, p.z, 0, -1, 0, top, W * 0.8 * fl, 2.4, 1.9, 3.4);
    T.beam(p.x, p.y, p.z, 0, -1, 0, top, W * 0.3, 4, 3.8, 4);
    // the ground: a white-hot splash and a violet halo
    T.sprite(p.x, p.y + 2, p.z, W * 3.2 * fl, 3, 2, 3.6, tt * 1.7);
    T.sprite(p.x, p.y + 1, p.z, W * 6 * fl, 1.2, 0.45, 1.6, -tt);
    const d = cam.position.distanceTo(p);
    if (d > 1500) T.sprite(p.x, p.y + 30, p.z, d * 0.03, 2, 1.4, 3);
  }

  shift(delta: THREE.Vector3): void {
    this.spot.sub(delta);
    this.tickFrom.sub(delta);
    this.decalFrom.sub(delta);
    this.craterFrom.sub(delta);
    this.aim.sub(delta);
    for (let i = 0; i < this.pts.length; i += 2) {
      this.pts[i] -= delta.x;
      this.pts[i + 1] -= delta.z;
    }
  }

  info(): { firing: boolean; left: number; phase: string; mode: string; spot: { x: number; z: number } | null } {
    const o = this.ctx.origin.offset;
    return {
      firing: this.on, left: this.on ? Math.max(0, Math.round((this.dur - this.t) * 10) / 10) : 0, phase: this.on ? this.phase : 'off', mode: this.mode,
      spot: this.on ? { x: Math.round(this.spot.x + o.x), z: Math.round(this.spot.z + o.z) } : null,
    };
  }

  log(): string | null {
    const L = this.logEntry;
    if (!L) return null;
    return `laser on ${L.name} (${L.mode}): ${L.seconds} s, ${Math.round(L.length)} m cut · ${L.beamCalls} beam damage calls + ${L.columnCalls} column calls · ${L.reached} destructibles reached · ${L.decals} trench decals · ${L.craters} molten craters${L.steam ? ` · ${L.steam} steam puffs (water)` : ''}`;
  }

  dispose(): void {
    this.on = false;
    if (this.mesh) {
      this.mesh.removeFromParent();
      this.mesh.geometry.dispose();
      this.mesh.dispose();
    }
    this.mat?.dispose();
    this.mesh = null;
  }
}

