import * as THREE from 'three';
import { CONFIG } from '../config';
import type { GameContext } from '../game/contracts';
import { warmMaterials } from '../core/warm';
import { sfxWhoomph } from './sfx';

/**
 * Fuel trails (T6 · V05 Damage 2.0, "the fuse chase"). Owner: src/vehicle.
 *
 * A leaking vehicle drops a glossy dark segment every ~1.5 m: ONE InstancedMesh of flat quads (ring of 512) with a
 * thin-film sheen, soft blobby edges and an evaporation fade. Segments of one leak form a chain with an arc length
 * `s`; lighting any wet segment (a scrape spark within 2 m, a blast / fire hit, turbo flames, an engine fire, D05 fire,
 * `wreck ignite`) sends a flame front along the chain at 12 m/s in BOTH directions: every segment gets a burn time
 * min(T_i + |s − s_i| / speed). New segments of a burning chain take the forward front's time, so a car faster than
 * the flame outruns it; when the front reaches the tank of the vehicle still drawing the chain, its `caught` callback
 * runs (the player car explodes). Burning segments glow and flicker in the shader, every 4th one lights an fx fuel
 * fire (+ D05 `ctx.fire.ignite` when it exists) and a D01 'fire' hit, then they char into a scorch line.
 * FR-0032: a line lies ON the ground, always. `drop()` wants the ground height under the leak; a leaker in the air
 * calls `lift()` (no segment up to it, none across the jump), and a step steeper than 45° between two drops is a gap
 * too. Before that, cars thrown up by a pile-up drew their trail through the air: dark ribbons standing over the wreck.
 * Floating origin: the mesh is `noOriginShift`; the LOCAL segment data and instance matrices are shifted here.
 */

const N = 512;
const WET = 1e7; // burnAt of a segment that is not burning
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _v = new THREE.Vector3();

interface Chain {
  id: number;
  /** min over ignitions of (T − s / speed): the forward flame front (Infinity = not burning). */
  front: number;
  /** Arc length of the last drop. */
  headS: number;
  /** Last drop point (LOCAL). */
  last: THREE.Vector3;
  hasLast: boolean;
  /** Still being drawn (the owner leaks): the front reaching it calls `caught`. */
  active: boolean;
  caught: (() => void) | null;
  /** Owner's tank point now (LOCAL) for the catch distance, or null. */
  tank: (() => THREE.Vector3 | null) | null;
  /** Width multiplier of its segments (a ruptured tanker draws a river). */
  widthK: number;
  /** FR-0032: the source left the ground since its last drop: the next drop starts a new piece. */
  air: boolean;
}

/** FR-0032: (rise / run)² above which two drops are not joined (45°: a ledge, a ramp end, a wreck's roof). */
const STEEP2 = 1;

const byCtx = new WeakMap<GameContext, FuelTrail>();

export class FuelTrail {
  /** The one trail system of a game (created by the player vehicle at init). */
  static of(ctx: GameContext): FuelTrail {
    let t = byCtx.get(ctx);
    if (!t) byCtx.set(ctx, (t = new FuelTrail(ctx)));
    return t;
  }

  readonly mesh: THREE.InstancedMesh;
  private mat: THREE.MeshStandardMaterial;
  private aFuel: THREE.InstancedBufferAttribute;
  private uTime = { value: 0 };
  private time = 0;
  // SoA, LOCAL world
  private ax = new Float32Array(N);
  private ay = new Float32Array(N);
  private az = new Float32Array(N);
  private bx = new Float32Array(N);
  private by = new Float32Array(N);
  private bz = new Float32Array(N);
  private s0 = new Float32Array(N);
  private s1 = new Float32Array(N);
  private chainOf = new Int32Array(N).fill(-1);
  private born = new Float32Array(N);
  private wk = new Float32Array(N).fill(1);
  private burnAt = new Float32Array(N).fill(WET);
  private lit = new Uint8Array(N);
  private head = 0;
  private used = 0;
  private chains = new Map<number, Chain>();
  private nextChain = 1;
  private litCount = 0;
  private dirty = false;
  private checkT = 0;
  private sweepT = 2;
  // ignition sources since the last check (LOCAL): x, y, z, r
  private src = new Float32Array(8 * 4);
  private nSrc = 0;
  private inited = false;
  /** FR-0032 `fuel leaks off`: crashes and blasts rupture no tank (session only; `wreck leak` still works). */
  leaks = true;

  private constructor(private ctx: GameContext) {
    const geo = new THREE.PlaneGeometry(1, 1, 1, 1).rotateX(-Math.PI / 2);
    this.aFuel = new THREE.InstancedBufferAttribute(new Float32Array(N * 4), 4);
    this.aFuel.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('aFuel', this.aFuel);
    this.mat = makeFuelMaterial(this.uTime);
    this.mesh = new THREE.InstancedMesh(geo, this.mat, N);
    this.mesh.name = 'fuelTrail';
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 1;
    this.mesh.count = 0;
    this.mesh.visible = false;
    this.mesh.userData.noOriginShift = true;
    this.mesh.userData.perfOwner = 'vehicle';
    _m.makeScale(0, 0, 0);
    for (let i = 0; i < N; i++) this.mesh.setMatrixAt(i, _m);
  }

  /** Scene + listeners + shader warm-up (idempotent). */
  init(): void {
    if (this.inited) return;
    this.inited = true;
    const { ctx } = this;
    ctx.engine.scene.add(this.mesh);
    warmMaterials(ctx, [{ material: this.mat, instanced: true, geometry: this.mesh.geometry }]);
    ctx.events.on('originShift', ({ delta }) => this.shift(delta.x, delta.z));
    ctx.events.on('scrape', (e) => {
      if (this.used && e.intensity > 0.05) this.addSource(e.position, CONFIG.vehicle.fuel.scrapeR);
    });
    ctx.events.on('damage.hit', (e) => {
      if (!this.used) return;
      const k = e.input.kind;
      if (k !== 'explosion' && k !== 'fire' && k !== 'beam' && k !== 'lava' && k !== 'electric') return;
      this.addSource(e.input.position, Math.max(2, e.input.radius));
    });
    ctx.events.on('explosion', (e) => {
      if (this.used) this.addSource(e.position, Math.max(3, (e.radius || 6) * 0.8));
    });
  }

  get segments(): number {
    return this.used;
  }

  get burning(): number {
    return this.litCount;
  }

  // ─────────────────────────────── chains ───────────────────────────────
  /** A source starts leaking: a new chain. `caught` runs once when the flame reaches `tank()` (≤ catchR m). */
  begin(caught: (() => void) | null, tank: (() => THREE.Vector3 | null) | null, widthK = 1): number {
    const id = this.nextChain++;
    this.chains.set(id, { id, front: Infinity, headS: 0, last: new THREE.Vector3(), hasLast: false, active: true, caught, tank, widthK, air: false });
    return id;
  }

  /** The source stopped leaking (repaired, despawned, out of fuel): the flame no longer chases it. */
  end(id: number): void {
    const c = this.chains.get(id);
    if (!c) return;
    c.active = false;
    c.caught = null;
    c.tank = null;
  }

  /**
   * The source is `spacing` m (XZ) from its last drop, or has none yet: a drop now would do something. Ask before a
   * ground probe so a leaker pays for one per segment, not per frame.
   */
  due(id: number, x: number, z: number): boolean {
    const c = this.chains.get(id);
    if (!c) return false;
    if (!c.hasLast) return true;
    const dx = x - c.last.x, dz = z - c.last.z;
    const sp = CONFIG.vehicle.fuel.spacing;
    return dx * dx + dz * dz >= sp * sp;
  }

  /** FR-0032: the source is in the air (thrown, tumbling, on top of a pile): its next drop starts a new piece. */
  lift(id: number): void {
    const c = this.chains.get(id);
    if (c) c.air = true;
  }

  /**
   * The leak at LOCAL point (x, y = GROUND height under it, z): drops a segment from the last drop once it is
   * `spacing` m away. A jump (`lift()`), a gap > `gap` m (teleport) or a step steeper than 45° starts a new piece of
   * the chain without a segment across it. Never pass the height of a body that may be in the air.
   */
  drop(id: number, x: number, y: number, z: number): void {
    const c = this.chains.get(id);
    if (!c) return;
    const F = CONFIG.vehicle.fuel;
    if (!c.hasLast) {
      c.last.set(x, y, z);
      c.hasLast = true;
      c.air = false;
      return;
    }
    const dx = x - c.last.x, dy = y - c.last.y, dz = z - c.last.z;
    const d2 = dx * dx + dz * dz;
    if (d2 < F.spacing * F.spacing) return;
    const d = Math.sqrt(d2 + dy * dy);
    if (c.air || d > F.gap || dy * dy > d2 * STEEP2) {
      // jumped / teleported / fell off a ledge: no segment across the gap, the chain continues from here
      c.last.set(x, y, z);
      c.headS += d;
      c.air = false;
      return;
    }
    const i = this.head;
    this.head = (this.head + 1) % N;
    if (this.used < N) this.used++;
    if (this.lit[i]) this.litCount--;
    this.ax[i] = c.last.x;
    this.ay[i] = c.last.y;
    this.az[i] = c.last.z;
    this.bx[i] = x;
    this.by[i] = y;
    this.bz[i] = z;
    this.s0[i] = c.headS;
    this.s1[i] = c.headS + d;
    c.headS += d;
    this.chainOf[i] = id;
    this.wk[i] = c.widthK;
    this.born[i] = this.time;
    this.lit[i] = 0;
    // a burning chain: the new segment takes the forward front's time (a car faster than the flame outruns it)
    this.burnAt[i] = Number.isFinite(c.front) ? Math.max(this.time, c.front + this.s0[i] / F.speed) : WET;
    c.last.set(x, y, z);
    this.writeSeg(i);
    this.mesh.count = Math.max(this.mesh.count, this.used === N ? N : this.head);
    this.mesh.visible = true;
    this.dirty = true;
  }

  /** Light the wet segment nearest LOCAL p within r (true = something caught). */
  igniteNear(p: THREE.Vector3, r: number): boolean {
    return this.igniteAt(p.x, p.y, p.z, r);
  }

  /** Light the far (oldest) end of a chain: the fuse. */
  igniteFar(id: number): boolean {
    const c = this.chains.get(id);
    if (!c) return false;
    let best = -1;
    for (let i = 0; i < this.used; i++) {
      if (this.chainOf[i] !== id || this.burnAt[i] < WET) continue;
      if (best < 0 || this.s0[i] < this.s0[best]) best = i;
    }
    if (best < 0) return false;
    this.igniteSeg(best, this.s0[best]);
    return true;
  }

  /** Chain id of the newest chain still being drawn by someone (commands), else 0. */
  get lastActive(): number {
    let id = 0;
    for (const c of this.chains.values()) if (c.active && c.id > id) id = c.id;
    return id;
  }

  private addSource(p: THREE.Vector3, r: number): void {
    if (this.nSrc >= 8) return;
    const o = this.nSrc++ * 4;
    this.src[o] = p.x;
    this.src[o + 1] = p.y;
    this.src[o + 2] = p.z;
    this.src[o + 3] = r;
  }

  private igniteAt(x: number, y: number, z: number, r: number): boolean {
    let best = -1;
    let bd = r * r;
    let bs = 0;
    for (let i = 0; i < this.used; i++) {
      if (this.chainOf[i] < 0 || this.burnAt[i] < WET) continue;
      // closest point on the segment
      const ex = this.bx[i] - this.ax[i], ey = this.by[i] - this.ay[i], ez = this.bz[i] - this.az[i];
      const ll = ex * ex + ey * ey + ez * ez;
      let t = ll > 1e-6 ? ((x - this.ax[i]) * ex + (y - this.ay[i]) * ey + (z - this.az[i]) * ez) / ll : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const qx = this.ax[i] + ex * t - x, qy = (this.ay[i] + ey * t - y) * 0.5, qz = this.az[i] + ez * t - z;
      const d2 = qx * qx + qy * qy + qz * qz;
      if (d2 < bd) {
        bd = d2;
        best = i;
        bs = this.s0[i] + (this.s1[i] - this.s0[i]) * t;
      }
    }
    if (best < 0) return false;
    this.igniteSeg(best, bs);
    return true;
  }

  /** Flame fronts from arc length `s` of segment i's chain, both ways. */
  private igniteSeg(i: number, s: number): void {
    const id = this.chainOf[i];
    const c = this.chains.get(id);
    const F = CONFIG.vehicle.fuel;
    const T = this.time;
    if (c) c.front = Math.min(c.front, T - s / F.speed);
    let first = true;
    for (let j = 0; j < this.used; j++) {
      if (this.chainOf[j] !== id) continue;
      const mid = (this.s0[j] + this.s1[j]) * 0.5;
      const t = T + Math.abs(mid - s) / F.speed;
      if (t < this.burnAt[j]) {
        if (this.burnAt[j] < WET) first = false;
        this.burnAt[j] = t;
        this.writeAttr(j);
      }
    }
    this.dirty = true;
    if (first) {
      sfxWhoomph(this.ctx, 0.8);
      this.ctx.events.emit('vibrate', { pattern: [30, 20, 40] });
    }
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  update(dt: number): void {
    if (!this.used) return;
    const F = CONFIG.vehicle.fuel;
    this.time += dt;
    this.uTime.value = this.time;
    // ignition checks every 0.1 s
    this.checkT -= dt;
    if (this.checkT <= 0 && this.nSrc) {
      this.checkT = 0.1;
      for (let k = 0; k < this.nSrc; k++) {
        const o = k * 4;
        this.igniteAt(this.src[o], this.src[o + 1], this.src[o + 2], this.src[o + 3]);
      }
      this.nSrc = 0;
    } else if (this.checkT <= 0) this.checkT = 0.1;
    // segments catching fire now: fx flames on every 4th, D05 fire, a D01 heat hit
    const fire = this.ctx.fire; // D05 (B03's forest stand-in has only ignite: keep the optional calls)
    const T = this.time;
    for (let i = 0; i < this.used; i++) {
      if (this.lit[i] || this.burnAt[i] > T) continue;
      this.lit[i] = 1;
      this.litCount++;
      if ((i & 3) !== 0) continue;
      _p.set((this.ax[i] + this.bx[i]) * 0.5, (this.ay[i] + this.by[i]) * 0.5, (this.az[i] + this.bz[i]) * 0.5);
      try {
        this.ctx.fx.fuelFire?.({ position: _p, size: F.flameSize, duration: F.burnTime * (0.8 + Math.random() * 0.4), onWater: false });
      } catch {
        /* fx not ready */
      }
      try {
        fire?.ignite?.(_p, 2, 1);
      } catch {
        /* D05 not ready */
      }
      this.ctx.damage?.apply({ position: _p, radius: 2.2, impulse: 0, damage: F.heatDp, kind: 'fire', source: 'vehicle.fuel', push: false, noDedupe: true });
    }
    // fronts reaching the vehicles still drawing their chains
    for (const c of this.chains.values()) {
      if (!c.active || !Number.isFinite(c.front) || !c.caught) continue;
      const tank = c.tank?.() ?? null;
      let sCar = c.headS;
      if (tank && c.hasLast) {
        _v.copy(tank).sub(c.last);
        _v.y = 0;
        sCar += _v.length();
      }
      if (T < c.front + sCar / F.speed) continue;
      const cb = c.caught;
      this.end(c.id);
      try {
        cb();
      } catch {
        /* owner gone */
      }
    }
    // retire evaporated / burnt-out segments, drop dead chains
    if (this.dirty) {
      this.aFuel.needsUpdate = true;
      this.mesh.instanceMatrix.needsUpdate = true;
      this.dirty = false;
    }
    this.sweepT -= dt;
    if (this.sweepT <= 0) {
      this.sweepT = 2;
      this.sweep();
    }
  }

  /** Free slots of segments past their life (wet: evaporated · burnt: the scorch faded). */
  private sweep(): void {
    const F = CONFIG.vehicle.fuel;
    const T = this.time;
    for (let i = 0; i < this.used; i++) {
      if (this.chainOf[i] < 0) continue;
      const dead = this.burnAt[i] < WET ? T - this.burnAt[i] > F.burnTime + F.scorchTime : T - this.born[i] > F.life;
      if (!dead) continue;
      if (this.lit[i]) this.litCount--;
      this.lit[i] = 0;
      this.chainOf[i] = -1;
      this.burnAt[i] = WET;
      _m.makeScale(0, 0, 0);
      this.mesh.setMatrixAt(i, _m);
      this.mesh.instanceMatrix.needsUpdate = true;
    }
    for (const [id, c] of this.chains) {
      if (c.active) continue;
      let alive = false;
      for (let i = 0; i < this.used && !alive; i++) if (this.chainOf[i] === id) alive = true;
      if (!alive) this.chains.delete(id);
    }
  }

  private writeSeg(i: number): void {
    const dx = this.bx[i] - this.ax[i], dy = this.by[i] - this.ay[i], dz = this.bz[i] - this.az[i];
    const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
    const F = CONFIG.vehicle.fuel;
    _p.set((this.ax[i] + this.bx[i]) * 0.5, (this.ay[i] + this.by[i]) * 0.5 + 0.03, (this.az[i] + this.bz[i]) * 0.5);
    _e.set(-Math.atan2(dy, Math.sqrt(dx * dx + dz * dz)), Math.atan2(dx, dz), 0);
    _q.setFromEuler(_e);
    const w = F.width * this.wk[i] * (0.75 + 0.5 * ((i * 0.618) % 1));
    _s.set(w, 1, len + w * 0.6);
    _m.compose(_p, _q, _s);
    this.mesh.setMatrixAt(i, _m);
    this.writeAttr(i);
  }

  private writeAttr(i: number): void {
    const a = this.aFuel.array as Float32Array;
    const o = i * 4;
    a[o] = this.born[i];
    a[o + 1] = this.burnAt[i];
    a[o + 2] = (i * 0.37) % 1;
    a[o + 3] = CONFIG.vehicle.fuel.burnTime;
  }

  private shift(dx: number, dz: number): void {
    if (!this.used) {
      for (const c of this.chains.values()) (c.last.x -= dx), (c.last.z -= dz);
      return;
    }
    for (let i = 0; i < this.used; i++) {
      this.ax[i] -= dx;
      this.az[i] -= dz;
      this.bx[i] -= dx;
      this.bz[i] -= dz;
      if (this.chainOf[i] >= 0) this.writeSeg(i);
    }
    for (const c of this.chains.values()) (c.last.x -= dx), (c.last.z -= dz);
    this.mesh.instanceMatrix.needsUpdate = true;
    this.aFuel.needsUpdate = true;
  }

  /** Chains alive (leaking sources + lines not yet evaporated). */
  get chainCount(): number {
    return this.chains.size;
  }

  /**
   * FR-0032 `fuel clear`: every line gone now (wet, burning, burnt). Sources still leaking keep their chain and start
   * a fresh, unlit line at their next drop. Flames already lit burn out by themselves. Returns the segments removed.
   */
  wipe(): number {
    let n = 0;
    for (let i = 0; i < this.used; i++) {
      if (this.chainOf[i] >= 0) n++;
      this.chainOf[i] = -1;
      this.burnAt[i] = WET;
      this.lit[i] = 0;
    }
    this.used = this.head = this.litCount = 0;
    this.nSrc = 0;
    this.mesh.count = 0;
    this.mesh.visible = false;
    for (const [id, c] of this.chains) {
      if (!c.active) {
        this.chains.delete(id);
        continue;
      }
      c.front = Infinity;
      c.headS = 0;
      c.hasLast = false;
      c.air = false;
    }
    return n;
  }

  /** Everything gone (not used by reset: trails stay on the road and evaporate). */
  clear(): void {
    for (let i = 0; i < N; i++) {
      this.chainOf[i] = -1;
      this.burnAt[i] = WET;
      this.lit[i] = 0;
    }
    this.used = this.head = this.litCount = 0;
    this.chains.clear();
    this.mesh.count = 0;
    this.mesh.visible = false;
  }
}

/** Dark glossy fuel with a thin-film sheen; burning = flickering orange glow; burnt = a matte scorch line. */
function makeFuelMaterial(uTime: { value: number }): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({
    color: 0x0c0b0e,
    roughness: 0.05,
    metalness: 0.35,
    transparent: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
  mat.name = 'fuelTrail';
  mat.onBeforeCompile = (sh) => {
    sh.uniforms.uFuelTime = uTime;
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec4 aFuel;\nvarying vec4 vFuel;\nvarying vec2 vFuv;')
      .replace('#include <uv_vertex>', '#include <uv_vertex>\nvFuel = aFuel;\nvFuv = uv;');
    sh.fragmentShader = sh.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
uniform float uFuelTime;
varying vec4 vFuel;
varying vec2 vFuv;
float fuelHash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
float fuelNoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(fuelHash(i), fuelHash(i + vec2(1.0, 0.0)), f.x), mix(fuelHash(i + vec2(0.0, 1.0)), fuelHash(i + vec2(1.0, 1.0)), f.x), f.y);
}`,
      )
      .replace(
        '#include <map_fragment>',
        `#include <map_fragment>
float fAge = uFuelTime - vFuel.x;
float fTb = uFuelTime - vFuel.y;
float fBurn = fTb > 0.0 ? 1.0 - smoothstep(vFuel.w * 0.6, vFuel.w, fTb) : 0.0;
float fScorch = fTb > 0.0 ? smoothstep(0.0, vFuel.w * 0.8, fTb) : 0.0;
float fN = fuelNoise(vec2(vFuv.x * 3.0, vFuv.y * 5.0) + vFuel.z * 31.0);
float fEdge = 1.0 - smoothstep(0.18 + 0.22 * fN, 0.5, abs(vFuv.x - 0.5));
fEdge *= 1.0 - smoothstep(0.38 + 0.1 * fN, 0.5, abs(vFuv.y - 0.5));
float fLife = smoothstep(0.0, 0.35, fAge) * (fTb > 0.0 ? 1.0 - smoothstep(vFuel.w + 18.0, vFuel.w + 25.0, fTb) : 1.0 - smoothstep(75.0, 90.0, fAge));
vec3 fFilm = 0.5 + 0.5 * cos(6.2831 * (vec3(0.0, 0.33, 0.67) + fN * 1.7 + vFuv.y * 0.6));
diffuseColor.rgb = mix(diffuseColor.rgb + fFilm * 0.035, vec3(0.025, 0.022, 0.02), fScorch);
diffuseColor.a *= fEdge * fLife * mix(0.88, 0.75, fScorch);`,
      )
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
roughnessFactor = mix(roughnessFactor, 0.95, fScorch);`,
      )
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
if (fBurn > 0.0) {
  float fl = fuelNoise(vec2(vFuv.x * 4.0, vFuv.y * 6.0 - uFuelTime * 7.0) + vFuel.z * 13.0);
  float fl2 = fuelNoise(vec2(vFuv.x * 9.0 + 3.0, vFuv.y * 11.0 - uFuelTime * 13.0));
  float k = fBurn * (0.55 + 0.6 * fl * fl2 + 0.35 * fl) * fEdge;
  totalEmissiveRadiance += vec3(4.2, 1.35, 0.25) * k * (1.0 + 2.5 * smoothstep(0.0, 0.25, 0.25 - fTb));
}`,
      );
  };
  return mat;
}
