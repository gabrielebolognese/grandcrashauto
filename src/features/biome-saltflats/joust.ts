import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { len3 } from '../../core/math';
import { G, groups } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { FAR_SQUASH_PARS, HORIZON_UNIFORMS } from '../../terrain/horizon';
import { STRIP, type Strip } from '../../terrain/gen/saltflats';
import type { FleetBatch, FleetVehicleHandle } from '../fleet/types';
import { FleetVehicle } from '../fleet/FleetVehicle';
import { SEMI } from '../trucks/geo';
import { trailerFor } from '../trucks/defs';
import { CFG } from './config';
import type { SpeedStrip } from './strip';

/**
 * B11 · The mirror joust: an opponent 4 km down the Speed Strip, in YOUR lane, coming at you.
 *  - tanker: a semi + fuel tanker at 140 km/h (closing ~460 km/h at full turbo) — V03's tanker death: rupture,
 *    the huge fireball, the burning fuel river, all doubled in the mirror;
 *  - bus: the school bus full of crash-test dummies;
 *  - jumbo: a pilotless jumbo skimming the mirror at 80 m/s (the sky traffic's real plane: its breakup on impact).
 * Far away (no terrain colliders out there) the tanker / bus is a STAND-IN drawn through the fleet's own instanced
 * batches (the real model, headlights on) + two headlight flares that read to the horizon (far-squashed points); within
 * ~360 m (where the ground collider exists) it becomes the real AI vehicle at the same pose and speed. The last 70 m
 * of a fast closing go slow-mo; a hard contact guarantees the tanker blows.
 */

export type JoustKind = 'tanker' | 'bus' | 'jumbo';

interface TrucksLike {
  spawnAi?(kind: 'tanker', at: THREE.Vector3, yaw: number, speed: number, snap?: boolean): { tractor: FleetVehicleHandle; trailer: { fv: FleetVehicleHandle } | null; holdHeading: boolean } | null;
}

const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _s = new THREE.Vector3(1, 1, 1);
const _c = new THREE.Color();
const _v = new THREE.Vector3();
const _rv = { x: 0, y: 0, z: 0 };
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const DOWN = new THREE.Vector3(0, -1, 0);
const UP = new THREE.Vector3(0, 1, 0);
const GROUND = groups(G.ALL, G.WORLD);

interface Joust {
  kind: JoustKind;
  strip: Strip;
  /** the opponent's travel direction along u (−1 / +1) */
  dir: number;
  u: number;
  v: number;
  speed: number;
  phase: 'far' | 'live' | 'done';
  t: number;
  /** stand-in fleet batch slots */
  slots: { b: FleetBatch; slot: number }[];
  /** the real one (fleet / trucks) */
  live: FleetVehicleHandle | null;
  trailer: FleetVehicleHandle | null;
  skyId: number;
  slowT: number;
  slowDone: boolean;
  blown: boolean;
  lastD: number;
  doneT: number;
}

export class JoustSystem {
  j: Joust | null = null;
  /** jousts started / impacts this session */
  count = 0;
  impacts = 0;
  /** closest approach speed of the last joust (km/h) */
  lastClosing = 0;
  private readonly flares: THREE.Points;
  private readonly flarePos: THREE.BufferAttribute;
  private readonly flareMat: THREE.ShaderMaterial;
  private slowHeld = false;

  constructor(
    private ctx: GameContext,
    private strip: SpeedStrip,
  ) {
    const g = new THREE.BufferGeometry();
    this.flarePos = new THREE.BufferAttribute(new Float32Array(6), 3);
    this.flarePos.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('position', this.flarePos);
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e7);
    this.flareMat = flareMaterial();
    this.flares = new THREE.Points(g, this.flareMat);
    this.flares.name = 'saltflats.joustFlares';
    this.flares.frustumCulled = false;
    this.flares.visible = false;
    this.flares.renderOrder = 5;
    strip.root.add(this.flares);
  }

  get active(): boolean {
    return !!this.j && this.j.phase !== 'done';
  }

  /** Start a joust against the focus (ABSOLUTE fx, fz, its LOCAL yaw / velocity), on the built strip. */
  start(kind: JoustKind, fx: number, fz: number, yaw: number, vel: THREE.Vector3 | null, distance = CFG.joust.distance): string {
    const s = this.strip.strip;
    if (!s) return 'error: no Speed Strip built here (speedstrip go first)';
    this.stop();
    const o = this.strip.uv(fx, fz, { u: 0, v: 0 })!;
    // the way you're heading along the strip (your velocity if you move, else your nose)
    let fu = Math.sin(yaw) * s.ux + Math.cos(yaw) * s.uz;
    if (vel && vel.x * vel.x + vel.z * vel.z > 4) fu = vel.x * s.ux + vel.z * s.uz;
    const pd = fu >= 0 ? 1 : -1;
    const lim = STRIP.half - 60;
    const u0 = Math.max(-lim, Math.min(lim, o.u + pd * distance));
    const v = Math.max(-STRIP.halfW + 2, Math.min(STRIP.halfW - 2, o.v));
    const speed = kind === 'jumbo' ? CFG.joust.jumboSpeed : CFG.joust.speed;
    const j: Joust = { kind, strip: s, dir: -pd, u: u0, v, speed, phase: 'far', t: 0, slots: [], live: null, trailer: null, skyId: -1, slowT: 0, slowDone: false, blown: false, lastD: 1e9, doneT: 0 };
    this.j = j;
    this.count++;
    if (kind === 'jumbo') {
      if (!this.spawnJumbo(j)) {
        this.j = null;
        return 'error: no sky traffic (the jumbo needs P04)';
      }
    } else if (this.makeStandIn(j)) {
      const o0 = this.ctx.origin.offset;
      const y0 = this.strip.heightAt(u0);
      this.placeStandIn(j, s.cx + s.ux * u0 - s.uz * v - o0.x, y0, s.cz + s.uz * u0 + s.ux * v - o0.z, Math.atan2(s.ux * j.dir, s.uz * j.dir));
      this.flaresAt(j, y0);
    } else {
      // no fleet batches: hand off at once (the real one wherever it lands)
      j.phase = 'live';
      if (!this.handoff(j)) {
        this.j = null;
        return 'error: the fleet / trucks features are off';
      }
    }
    const what = kind === 'tanker' ? 'a fuel tanker' : kind === 'bus' ? 'a school bus full of crash-test dummies' : 'a pilotless jumbo skimming the mirror';
    const kmh = Math.round(speed * 3.6);
    return `⚔️ JOUST: ${what} ${(Math.abs(u0 - o.u) / 1000).toFixed(1)} km down the strip, in your lane, coming at you at ${kmh} km/h · turbo on; gas`;
  }

  /** Cancel: the stand-in goes, a live opponent is left as it is. */
  stop(): void {
    const j = this.j;
    if (!j) return;
    this.dropStandIn(j);
    if (j.skyId >= 0) this.ctx.skyTraffic?.control(j.skyId, null);
    this.j = null;
    this.flares.visible = false;
    this.releaseSlow();
  }

  /** Per frame (game dt). fx, fz = ABSOLUTE focus. */
  update(dt: number, fx: number, fz: number, fy: number): void {
    const j = this.j;
    if (!j) return;
    if (this.slowHeld) {
      j.slowT -= this.ctx.engine.realDt;
      if (j.slowT <= 0) this.releaseSlow();
    }
    if (j.phase === 'done') {
      j.doneT += dt;
      if (j.doneT > 8) {
        this.j = null;
        this.flares.visible = false;
      }
      return;
    }
    j.t += dt;
    const s = j.strip;
    const o = this.ctx.origin.offset;
    if (j.phase === 'far') {
      j.u += j.dir * j.speed * dt;
      const ax = s.cx + s.ux * j.u - s.uz * j.v;
      const az = s.cz + s.uz * j.u + s.ux * j.v;
      const y = this.strip.heightAt(j.u);
      const d = Math.sqrt((ax - fx) * (ax - fx) + (az - fz) * (az - fz));
      const yaw = Math.atan2(s.ux * j.dir, s.uz * j.dir);
      this.placeStandIn(j, ax - o.x, y, az - o.z, yaw);
      this.flaresAt(j, y);
      // the ground collider under it exists: become real (or it simply ran off the strip's end)
      const ready = d < CFG.joust.handoff && (d < 120 || this.groundAt(ax - o.x, y, az - o.z));
      if (ready || Math.abs(j.u) > STRIP.half + 300) {
        j.phase = 'live';
        this.dropStandIn(j);
        if (!this.handoff(j)) {
          j.phase = 'done';
          return;
        }
      }
      return;
    }
    // live: the real opponent (fleet / trucks / sky): flares follow it a moment, slow-mo for the last metres
    const pos = this.livePos(j);
    if (!pos) {
      j.phase = 'done';
      this.flares.visible = false;
      return;
    }
    this.flares.visible = false;
    const lx = fx - o.x;
    const lz = fz - o.z;
    const d = len3(pos.x - lx, pos.y - fy, pos.z - lz);
    const closing = dt > 0 && j.lastD < 1e8 ? (j.lastD - d) / dt : 0;
    j.lastD = d;
    if (!j.slowDone && d < 70 && closing > 45) {
      j.slowDone = true;
      j.slowT = 1.5;
      this.slowHeld = true;
      this.ctx.game.holdTimeScale('saltflats.joust', 0.3);
      this.lastClosing = Math.round(closing * 3.6);
    }
    if (d < 14 && closing > 30 && !j.blown) {
      j.blown = true;
      this.impacts++;
      // a hard head-on: the tanker always goes up (V03's two-stage death: rupture → fireball → fuel river)
      if (j.kind === 'tanker') {
        const tr = j.trailer;
        const lv = j.live;
        setTimeout(() => {
          try {
            if (tr?.alive) tr.explode();
            else if (lv?.alive) lv.explode();
          } catch {
            /* gone */
          }
        }, 120);
      }
    }
    if (j.blown && d > 60) j.phase = 'done';
    if (j.t > 90) j.phase = 'done';
  }

  // ─────────────────────────────── stand-in ───────────────────────────────

  private makeStandIn(j: Joust): boolean {
    const fleet = this.ctx.fleet;
    if (!fleet) return false;
    try {
      _c.set(j.kind === 'tanker' ? 0xd84a3a : 0xffc21a);
      if (j.kind === 'tanker') {
        const spec = trailerFor('tanker');
        j.slots.push({ b: fleet.batch('semi'), slot: -1 });
        if (spec) j.slots.push({ b: fleet.batch(spec.defId), slot: -1 });
      } else j.slots.push({ b: fleet.batch('schoolbus'), slot: -1 });
      _m.identity();
      for (const sl of j.slots) {
        sl.slot = sl.b.add(_m, _c, 7);
        sl.b.setState(sl.slot, { lights: 1 });
      }
    } catch {
      this.dropStandIn(j);
      return false;
    }
    return j.slots.length > 0;
  }

  private placeStandIn(j: Joust, x: number, y: number, z: number, yaw: number): void {
    if (!j.slots.length) return;
    _q.setFromAxisAngle(UP, yaw);
    const lift = FleetVehicle.lift(1);
    for (let i = 0; i < j.slots.length; i++) {
      const sl = j.slots[i];
      let back = 0;
      if (j.kind === 'tanker' && i === 1) {
        const spec = trailerFor('tanker');
        back = spec ? SEMI.hitch.z - spec.kingpin.z : -8;
      }
      _p.set(x + Math.sin(yaw) * back, y + lift, z + Math.cos(yaw) * back);
      _m.compose(_p, _q, _s);
      sl.b.set(sl.slot, _m);
    }
  }

  private dropStandIn(j: Joust): void {
    for (const sl of j.slots) {
      try {
        if (sl.slot >= 0) sl.b.remove(sl.slot);
      } catch {
        /* batch gone */
      }
    }
    j.slots.length = 0;
  }

  /** Two headlight flares at the stand-in's nose (strip-root coordinates: x = −v, z = u). */
  private flaresAt(j: Joust, y: number): void {
    const a = this.flarePos.array as Float32Array;
    const nose = j.u + j.dir * (j.kind === 'tanker' ? 3.6 : 6);
    const hy = y + (j.kind === 'tanker' ? 1.3 : 1.1);
    a[0] = -j.v - 0.95;
    a[1] = hy;
    a[2] = nose;
    a[3] = -j.v + 0.95;
    a[4] = hy;
    a[5] = nose;
    this.flarePos.needsUpdate = true;
    this.flares.visible = true;
  }

  private groundAt(x: number, y: number, z: number): boolean {
    _p.set(x, y + 20, z);
    return !!this.ctx.physics.raycast(_p, DOWN, 60, GROUND);
  }

  // ─────────────────────────────── the real opponent ───────────────────────────────

  private handoff(j: Joust): boolean {
    const ctx = this.ctx;
    const s = j.strip;
    const o = ctx.origin.offset;
    const ax = s.cx + s.ux * j.u - s.uz * j.v;
    const az = s.cz + s.uz * j.u + s.ux * j.v;
    const y = this.strip.heightAt(j.u) + 0.4;
    const yaw = Math.atan2(s.ux * j.dir, s.uz * j.dir);
    _p.set(ax - o.x, y, az - o.z);
    _v.set(Math.sin(yaw) * j.speed, 0, Math.cos(yaw) * j.speed);
    if (j.kind === 'tanker') {
      const T = ctx.features.trucks as unknown as TrucksLike | undefined;
      const rig = T?.spawnAi?.('tanker', _p.clone(), yaw, j.speed, false);
      if (rig) {
        rig.holdHeading = true;
        j.live = rig.tractor;
        j.trailer = rig.trailer?.fv ?? null;
        return true;
      }
    }
    const fleet = ctx.fleet;
    if (!fleet) return false;
    const def = j.kind === 'bus' ? 'schoolbus' : 'tanker';
    const h = fleet.spawn(fleet.def(def) ? def : 'bus', { position: _p.clone(), yaw }, { ai: 'cruise', speed: j.speed, physics: true, velocity: _v.clone() });
    j.live = h;
    return !!h;
  }

  private spawnJumbo(j: Joust): boolean {
    const sky = this.ctx.skyTraffic;
    if (!sky) return false;
    const s = j.strip;
    const o = this.ctx.origin.offset;
    const ax = s.cx + s.ux * j.u - s.uz * j.v;
    const az = s.cz + s.uz * j.u + s.ux * j.v;
    const level = this.strip.heightAt(j.u);
    const yaw = Math.atan2(s.ux * j.dir, s.uz * j.dir);
    const pos = new THREE.Vector3(ax - o.x, level + 4.6, az - o.z);
    const quat = new THREE.Quaternion().setFromAxisAngle(UP, yaw);
    const vel = new THREE.Vector3(Math.sin(yaw) * j.speed, 0, Math.cos(yaw) * j.speed);
    try {
      j.skyId = sky.adopt({ type: 'jumbo', pos, quat, vel, pilotless: true });
    } catch {
      return false;
    }
    if (!(j.skyId >= 0)) return false;
    sky.pin(j.skyId, 180);
    j.phase = 'live';
    const hold = level + 4.6;
    const vx = vel.x;
    const vz = vel.z;
    // fly it ourselves: level, straight down your lane at 80 m/s, wheels a metre over the mirror
    sky.control(j.skyId, (p, body) => {
      if (p.hit || p.down) {
        sky.control(j.skyId, null);
        return;
      }
      const t = body.translation(_rv);
      body.setLinvel({ x: vx, y: (hold - t.y) * 2, z: vz }, true);
      body.setAngvel({ x: 0, y: 0, z: 0 }, true);
      _q.setFromAxisAngle(UP, yaw);
      _rq.x = _q.x;
      _rq.y = _q.y;
      _rq.z = _q.z;
      _rq.w = _q.w;
      body.setRotation(_rq, true);
    });
    return true;
  }

  /** LOCAL position of the live opponent (null = gone / wrecked long ago). */
  private livePos(j: Joust): THREE.Vector3 | null {
    if (j.kind === 'jumbo') {
      const p = this.ctx.skyTraffic?.byId(j.skyId);
      return p ? _p.copy(p.pos) : null;
    }
    const h = j.live;
    if (!h || !h.alive) return null;
    return _p.copy(h.position);
  }

  private releaseSlow(): void {
    if (!this.slowHeld) return;
    this.slowHeld = false;
    this.ctx.game.holdTimeScale('saltflats.joust', null);
  }

  /** Night: the flares blaze; day: a hot white glint. */
  uiUpdate(): void {
    this.flareMat.uniforms.uK.value = 1.2 + 5 * GLOBAL_UNIFORMS.uNight.value;
  }

  dispose(): void {
    this.stop();
    this.flares.removeFromParent();
    this.flares.geometry.dispose();
    this.flareMat.dispose();
  }
}

/** Headlight flares: additive round points, constant-ish pixel size, far-squashed like the terrain. */
function flareMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    name: 'saltflats.flares',
    uniforms: {
      uTSquash: HORIZON_UNIFORMS.uTSquash,
      uTHaze: HORIZON_UNIFORMS.uTHaze,
      uK: { value: 1 },
      uColor: { value: new THREE.Color(1, 0.94, 0.82) },
    },
    vertexShader: /* glsl */ `
uniform vec4 uTHaze;
${FAR_SQUASH_PARS}
void main() {
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  float d = length(mv.xyz);
  vec4 p = mv;
  if (uTHaze.z > 0.5 && d > uTSquash.x) p = farSquash(mv);
  gl_Position = projectionMatrix * p;
  gl_PointSize = clamp(2600.0 / max(d, 1.0), 3.5, 30.0);
}`,
    fragmentShader: /* glsl */ `
uniform float uK;
uniform vec3 uColor;
void main() {
  vec2 c = gl_PointCoord - 0.5;
  float r2 = dot(c, c) * 4.0;
  float a = exp(-r2 * 5.0) + 0.25 * exp(-r2 * 1.2);
  gl_FragColor = vec4(uColor * uK * a, a);
}`,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
}
