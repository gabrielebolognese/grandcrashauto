import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, groups, RAPIER } from '../../core/Physics';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { PHYS } from './config';
import type { GravityZoneInfo, GravityZoneOpts } from './types';

/**
 * G09 · Gravity zones: bubbles of scaled gravity (Moon, zero-g, reversed, crushing). Up to 4 live. A discovery pass
 * (4 Hz, real time) asks Rapier for the DYNAMIC bodies inside each zone (one ball shape per zone, reused): a body seen
 * for the first time keeps its own gravity scale as `base`, gets base × (product of the zones it is in), and goes back
 * to `base` the pass it is in no zone (or the zone ends). If its owner rewrote the scale meanwhile (crippled-plane
 * fall ramp, ships), the owner's value becomes the new base; on exit a scale the owner changed after us is left alone.
 * C03 ragdolls and the walker read `gravityAt` (hooks in their step). Lift zones (≤ 0.2) also knock standing people
 * off their feet and wake kinematic traffic cars so they can float. Zones are ABSOLUTE (floating origin safe); the
 * dome is one additive draw per zone. Handles are plain numbers (Rapier bit-cast f64): Maps only.
 */

interface Zone {
  id: number;
  ax: number;
  ay: number;
  az: number;
  r: number;
  scale: number;
  /** Game-time end (Infinity = until removed). */
  until: number;
  source: string;
  lift: boolean;
  ball: RAPIER_T.Ball;
  dome: Dome | null;
  bodies: number;
  lifted: number;
}

interface BodyRec {
  base: number;
  applied: number;
  mult: number;
  stamp: number;
  zone: number;
}

interface Dome {
  mesh: THREE.Mesh;
  mat: THREE.ShaderMaterial;
  /** 0..1 fade (real time); dir +1 fading in, -1 fading out, 0 steady (or hidden). */
  k: number;
  dir: number;
  zone: Zone | null;
  /** ABSOLUTE centre + radius (kept while it fades out after its zone ended). */
  ax: number;
  ay: number;
  az: number;
  r: number;
}

const VERT = /* glsl */ `
varying vec3 vN;
varying vec3 vV;
varying vec3 vP;
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vN = normalize(mat3(modelMatrix) * normal);
  vV = normalize(cameraPosition - wp.xyz);
  vP = position;
  gl_Position = projectionMatrix * viewMatrix * wp;
}`;

const FRAG = /* glsl */ `
uniform float uK;
uniform float uR;
uniform float uDir;
uniform float uTime;
uniform vec3 uCol;
varying vec3 vN;
varying vec3 vV;
varying vec3 vP;
void main() {
  float f = 1.0 - abs(dot(normalize(vN), normalize(vV)));
  float rim = pow(f, 3.0);
  float y = vP.y * uR;
  // thin bands drifting up (light / reversed gravity) or down (heavy), ~11 m apart
  float band = smoothstep(0.82, 1.0, 0.5 + 0.5 * sin(y * 0.55 - uTime * 2.4 * uDir));
  // hex-ish shimmer cells around the dome
  float cell = 0.5 + 0.5 * sin(atan(vP.z, vP.x) * 36.0 + vP.y * 14.0 + uTime * 0.7);
  // the seam where the bubble meets the ground (its centre height)
  float seam = exp(-abs(y) * 0.35);
  float a = (rim * (0.5 + 0.25 * cell) + band * (0.05 + rim * 0.35) + seam * 0.45) * uK;
  gl_FragColor = vec4(uCol * 1.3, a);
}`;

const _pos = { x: 0, y: 0, z: 0 };
const _rot = { x: 0, y: 0, z: 0, w: 1 };
const _c = new THREE.Vector3();
const _o = new THREE.Vector3();
const _d = new THREE.Vector3();
const _t = new THREE.Vector3();

/** Dome colours by scale: reversed (pink-violet), zero / Moon (lilac), mild (aqua), heavy (ember). */
function domeColor(scale: number, out: THREE.Color): THREE.Color {
  if (scale < 0) return out.set('#e08bff');
  if (scale < 0.6) return out.set('#b8a6e8');
  if (scale <= 1.4) return out.set('#5cc8d6');
  return out.set('#ff8a4b');
}

export class Zones {
  private readonly zones: Zone[] = [];
  private readonly recs = new Map<number, BodyRec>();
  private readonly pool: BodyRec[] = [];
  private readonly domes: Dome[] = [];
  private geo: THREE.SphereGeometry | null = null;
  private nextId = 1;
  private stamp = 0;
  private passT = 0;
  private clock = 0;
  private cur: Zone | null = null;
  private curCount = 0;
  private liftCars = 0;
  /** Bumps on every add / remove (the HUD badge and the god menu banner re-read). */
  version = 0;

  constructor(private readonly ctx: GameContext) {}

  init(): void {
    this.geo = new THREE.SphereGeometry(1, 48, 28);
    const mats: THREE.ShaderMaterial[] = [];
    for (let i = 0; i < Math.max(1, PHYS.zone.max | 0); i++) {
      const mat = new THREE.ShaderMaterial({
        vertexShader: VERT,
        fragmentShader: FRAG,
        uniforms: { uK: { value: 0 }, uR: { value: 150 }, uDir: { value: 1 }, uTime: GLOBAL_UNIFORMS.uTime, uCol: { value: new THREE.Color('#b8a6e8') } },
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        side: THREE.DoubleSide,
      });
      const mesh = new THREE.Mesh(this.geo, mat);
      mesh.name = 'physicsSliders.zone';
      mesh.visible = false;
      mesh.frustumCulled = false;
      mesh.renderOrder = 4;
      mesh.userData.noOriginShift = true; // placed from its ABSOLUTE centre every frame
      mesh.userData.perfOwner = 'physicsSliders';
      this.ctx.engine.scene.add(mesh);
      this.domes.push({ mesh, mat, k: 0, dir: 0, zone: null, ax: 0, ay: 0, az: 0, r: 1 });
      mats.push(mat);
    }
    // domes appear long after boot: compile the program behind the loading bar (one program for all of them)
    warmMaterials(this.ctx, [{ material: mats[0], geometry: this.geo }]);
  }

  get count(): number {
    return this.zones.length;
  }

  /** Product of the zone scales at a LOCAL point (1 outside every zone). Hot: ragdoll / walker steps call it. */
  gravityAt(x: number, y: number, z: number): number {
    const zs = this.zones;
    if (zs.length === 0) return 1;
    const off = this.ctx.origin.offset;
    const ax = x + off.x, az = z + off.z;
    let m = 1;
    for (let i = 0; i < zs.length; i++) {
      const q = zs[i];
      const dx = ax - q.ax, dy = y - q.ay, dz = az - q.az;
      if (dx * dx + dy * dy + dz * dz <= q.r * q.r) m *= q.scale;
    }
    return m;
  }

  /** `center` LOCAL. Returns the id. */
  add(center: THREE.Vector3, radius: number, scale: number, seconds?: number, opts?: GravityZoneOpts): number {
    const Z = PHYS.zone;
    const r = Math.max(5, Math.min(20000, Number.isFinite(radius) ? radius : Z.radius));
    const s = Math.max(-2, Math.min(5, Number.isFinite(scale) ? scale : 0.17));
    while (this.zones.length >= Math.max(1, Z.max | 0)) this.remove(this.zones[0].id);
    const off = this.ctx.origin.offset;
    const id = this.nextId++;
    const zone: Zone = {
      id,
      ax: center.x + off.x,
      ay: center.y,
      az: center.z + off.z,
      r,
      scale: s,
      until: seconds && seconds > 0 && Number.isFinite(seconds) ? this.clock + seconds : Infinity,
      source: opts?.source ?? 'god',
      lift: opts?.lift ?? s <= Z.liftBelow,
      ball: new RAPIER.Ball(r),
      dome: null,
      bodies: 0,
      lifted: 0,
    };
    this.zones.push(zone);
    const wantDome = opts?.dome ?? r <= Z.domeMax;
    if (wantDome) zone.dome = this.takeDome(zone);
    this.version++;
    // wake what lies around (lying people float up with the rest) and discover the bodies right away
    if (zone.lift) this.ctx.ragdolls?.impulseAt(center, r, 2, 1);
    // Z05: settled far bodies are frozen (Fixed inside Rapier) and ONLY_DYNAMIC misses them: thaw the zone first
    // (all of them when things should float, else the budget's per-pass cap)
    try {
      this.ctx.physicsBudget.thawNear(center.x, center.y, center.z, r, s < 0.6 ? Infinity : undefined);
    } catch {
      /* budget not ready */
    }
    this.passT = 0;
    this.pass();
    this.ctx.events.emit('physicsSliders.zone', { id, on: true, scale: s, radius: r, position: _c.copy(center) });
    return id;
  }

  remove(id: number): void {
    const i = this.zones.findIndex((z) => z.id === id);
    if (i < 0) return;
    const z = this.zones[i];
    this.zones.splice(i, 1);
    if (z.dome) {
      z.dome.dir = -1;
      z.dome.zone = null;
    }
    this.version++;
    // everything inside goes back at once ("switch it off at 200 m and it all comes down")
    this.pass();
    const off = this.ctx.origin.offset;
    _c.set(z.ax - off.x, z.ay, z.az - off.z);
    if (z.lift || z.scale < 0.3) this.ctx.ragdolls?.impulseAt(_c, z.r, 0.5, 0);
    this.ctx.events.emit('physicsSliders.zone', { id, on: false, scale: z.scale, radius: z.r, position: _c });
  }

  clear(): void {
    while (this.zones.length) this.remove(this.zones[this.zones.length - 1].id);
  }

  list(): GravityZoneInfo[] {
    return this.zones.map((z) => ({
      id: z.id,
      ax: Math.round(z.ax),
      ay: Math.round(z.ay),
      az: Math.round(z.az),
      radius: z.r,
      scale: z.scale,
      left: z.until === Infinity ? Infinity : Math.max(0, Math.round((z.until - this.clock) * 10) / 10),
      bodies: z.bodies,
      source: z.source,
    }));
  }

  /** Game-time step (zone lifetimes) + the real-time discovery cadence. */
  update(dt: number, realDt: number): void {
    this.clock += dt;
    for (let i = this.zones.length - 1; i >= 0; i--) {
      const z = this.zones[i];
      if (this.clock >= z.until) this.remove(z.id);
    }
    if (this.zones.length || this.recs.size) {
      this.passT -= realDt;
      if (this.passT <= 0) {
        this.passT = 1 / Math.max(0.5, PHYS.zone.hz);
        this.pass();
      }
    }
  }

  /** Domes: fade + placement (real time; every frame in every state). */
  updateDomes(realDt: number): void {
    const off = this.ctx.origin.offset;
    const fade = Math.max(0.05, PHYS.zone.fadeS);
    for (const d of this.domes) {
      if (!d.mesh.visible) continue;
      if (d.dir !== 0) {
        d.k = Math.max(0, Math.min(1, d.k + (d.dir * realDt) / fade));
        const e = d.k * d.k * (3 - 2 * d.k);
        if (d.dir > 0) {
          // the bubble blooms out from 70 % of its size
          d.mat.uniforms.uK.value = e;
          d.mesh.scale.setScalar(d.r * (0.7 + 0.3 * e));
        } else {
          // it collapses: a bright flash as it shrinks away
          d.mat.uniforms.uK.value = e * (1 + 3 * d.k * (1 - d.k));
          d.mesh.scale.setScalar(d.r * (0.72 + 0.28 * d.k));
        }
        if (d.dir < 0 && d.k <= 0) {
          d.dir = 0;
          d.mesh.visible = false;
          continue;
        }
        if (d.dir > 0 && d.k >= 1) {
          d.dir = 0;
          d.mesh.scale.setScalar(d.r);
        }
      }
      d.mesh.position.set(d.ax - off.x, d.ay, d.az - off.z);
    }
  }

  private takeDome(zone: Zone): Dome | null {
    let d = this.domes.find((q) => !q.mesh.visible) ?? null;
    if (!d) d = this.domes.find((q) => q.zone === null) ?? null;
    if (!d) return null;
    d.zone = zone;
    d.k = 0;
    d.dir = 1;
    d.ax = zone.ax;
    d.ay = zone.ay;
    d.az = zone.az;
    d.r = zone.r;
    d.mat.uniforms.uK.value = 0;
    d.mesh.visible = true;
    d.mesh.scale.setScalar(zone.r * 0.7);
    const off = this.ctx.origin.offset;
    d.mesh.position.set(zone.ax - off.x, zone.ay, zone.az - off.z);
    d.mat.uniforms.uR.value = zone.r;
    d.mat.uniforms.uDir.value = zone.scale < 1 ? 1 : -1;
    domeColor(zone.scale, d.mat.uniforms.uCol.value as THREE.Color);
    return d;
  }

  // ─────────────────────────────── discovery ───────────────────────────────
  private pass(): void {
    const world = this.ctx.physics.world;
    const off = this.ctx.origin.offset;
    this.stamp++;
    for (let i = 0; i < this.zones.length; i++) {
      const z = this.zones[i];
      _pos.x = z.ax - off.x;
      _pos.y = z.ay;
      _pos.z = z.az - off.z;
      this.cur = z;
      this.curCount = 0;
      try {
        world.intersectionsWithShape(_pos, _rot, z.ball, this.onDynamic, RAPIER.QueryFilterFlags.ONLY_DYNAMIC | RAPIER.QueryFilterFlags.EXCLUDE_SENSORS);
      } catch {
        /* a stale shape mid-dispose */
      }
      z.bodies = this.curCount;
      if (z.lift) this.lift(z);
    }
    this.cur = null;
    // sweep: apply base × product, restore what left every zone
    for (const [h, r] of this.recs) {
      const b = world.getRigidBody(h);
      if (!b) {
        this.recs.delete(h);
        this.pool.push(r);
        continue;
      }
      const cur = b.gravityScale();
      if (r.stamp !== this.stamp) {
        if (Number.isNaN(r.applied) || Math.abs(cur - r.applied) < 1e-6) b.setGravityScale(r.base, true);
        this.recs.delete(h);
        this.pool.push(r);
        continue;
      }
      if (!Number.isNaN(r.applied) && Math.abs(cur - r.applied) > 1e-6) r.base = cur; // its owner rewrote it
      const target = r.base * r.mult;
      if (Math.abs(cur - target) > 1e-6) b.setGravityScale(target, true);
      r.applied = target;
    }
  }

  private readonly onDynamic = (c: RAPIER_T.Collider): boolean => {
    const z = this.cur;
    if (!z) return false;
    const b = c.parent();
    if (!b) return true;
    const h = b.handle;
    let r = this.recs.get(h);
    if (!r) {
      r = this.pool.pop() ?? { base: 1, applied: NaN, mult: 1, stamp: -1, zone: -1 };
      r.base = b.gravityScale();
      r.applied = NaN;
      r.stamp = -1;
      r.zone = -1;
      r.mult = 1;
      this.recs.set(h, r);
    }
    if (r.stamp !== this.stamp) {
      r.stamp = this.stamp;
      r.mult = 1;
      r.zone = -1;
    }
    if (r.zone === z.id) return true; // another collider of the same body
    r.zone = z.id;
    r.mult *= z.scale;
    this.curCount++;
    return this.curCount < Math.max(1, PHYS.zone.maxBodies | 0);
  };

  /** Lift zones: people off their feet (a few per pass), kinematic traffic cars turned physical so they float. */
  private lift(z: Zone): void {
    const Z = PHYS.zone;
    const off = this.ctx.origin.offset;
    _c.set(z.ax - off.x, z.ay, z.az - off.z);
    if (z.lifted < Z.liftPeopleMax) {
      try {
        const n = this.ctx.npcs.knockNearest?.(_c, Math.min(Z.liftPeople, Z.liftPeopleMax - z.lifted), 1.5) ?? 0;
        z.lifted += Math.max(1, n); // also counts empty passes, so a quiet zone stops asking
      } catch {
        z.lifted = Z.liftPeopleMax;
      }
    }
    const traffic = this.ctx.features.traffic;
    if (!traffic) return;
    this.liftCars = 0;
    _pos.x = _c.x;
    _pos.y = _c.y;
    _pos.z = _c.z;
    try {
      this.ctx.physics.world.intersectionsWithShape(_pos, _rot, z.ball, this.onKinematic, RAPIER.QueryFilterFlags.ONLY_KINEMATIC | RAPIER.QueryFilterFlags.EXCLUDE_SENSORS, groups(G.ALL, G.PARKED));
    } catch {
      /* shape gone */
    }
    // turned physical AFTER the query (a body-type change inside a Rapier query callback is a wasm borrow error)
    for (let i = 0; i < this.liftCars; i++) {
      try {
        traffic.wake(this.carQ[i]);
      } catch {
        /* traffic busy */
      }
    }
  }

  /** Kinematic traffic colliders found by the lift query (handles: plain f64). */
  private readonly carQ = new Float64Array(32);

  private readonly onKinematic = (c: RAPIER_T.Collider): boolean => {
    const tag = this.ctx.physics.tagOf(c.handle);
    if (!tag || tag.kind !== 'parkedCar') return true;
    const max = Math.min(this.carQ.length, Math.max(0, PHYS.zone.liftCars | 0));
    if (this.liftCars >= max) return false;
    this.carQ[this.liftCars++] = c.handle;
    return this.liftCars < max;
  };

  /** Crosshair point (LOCAL): physics ray from the camera (G.WORLD), then a march over the ground; else ahead. */
  crosshair(out: THREE.Vector3, fallbackAhead: THREE.Vector3 | null): boolean {
    const ctx = this.ctx;
    const cam = ctx.engine.camera;
    cam.getWorldPosition(_o);
    cam.getWorldDirection(_d);
    const range = Math.max(100, PHYS.zone.crosshairRange);
    let t = -1;
    try {
      const hit = ctx.physics.raycast(_o, _d, range, groups(G.ALL, G.WORLD));
      if (hit) t = hit.toi;
    } catch {
      t = -1;
    }
    if (t < 0) {
      let a = 1;
      let s = 4;
      for (let d = 4; d <= range; d += s) {
        _t.copy(_o).addScaledVector(_d, d);
        if (_t.y <= ground(ctx, _t.x, _t.z)) {
          let lo = a;
          let hi = d;
          for (let k = 0; k < 6; k++) {
            const m = (lo + hi) / 2;
            _t.copy(_o).addScaledVector(_d, m);
            if (_t.y <= ground(ctx, _t.x, _t.z)) hi = m;
            else lo = m;
          }
          t = hi;
          break;
        }
        a = d;
        s = 4 + d * 0.03;
      }
    }
    if (t < 0) {
      if (fallbackAhead) out.copy(fallbackAhead);
      else out.copy(_o).addScaledVector(_d, 80);
      out.y = ground(ctx, out.x, out.z);
      return false;
    }
    out.copy(_o).addScaledVector(_d, t);
    return true;
  }

  dispose(): void {
    // every scale back, every dome gone
    this.zones.length = 0;
    const world = this.ctx.physics.world;
    for (const [h, r] of this.recs) {
      const b = world.getRigidBody(h);
      if (b && (Number.isNaN(r.applied) || Math.abs(b.gravityScale() - r.applied) < 1e-6)) b.setGravityScale(r.base, true);
    }
    this.recs.clear();
    for (const d of this.domes) {
      d.mesh.removeFromParent();
      d.mat.dispose();
    }
    this.domes.length = 0;
    this.geo?.dispose();
    this.geo = null;
  }
}

function ground(ctx: GameContext, x: number, z: number): number {
  try {
    const g = ctx.world.groundHeightAt(x, z);
    return Number.isFinite(g) ? g : 0;
  } catch {
    return 0;
  }
}
