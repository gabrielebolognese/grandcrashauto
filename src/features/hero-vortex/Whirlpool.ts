import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { len2 } from '../../core/math';
import type { GameContext } from '../../game/contracts';
import type { ShipHold } from '../ships/types';
import { VX } from './config';

const VERT = /* glsl */ `
uniform float uDip;
varying vec2 vXY;
varying float vD;
#include <common>
#include <fog_pars_vertex>
void main() {
  // unit annulus (radius 0.06..1): the surface dips toward the centre (−uDip at the hole)
  float d = length(position.xz);
  float y = -uDip * pow(1.0 - d, 2.2);
  vec3 p = vec3(position.x, y, position.z);
  vXY = position.xz;
  vD = d;
  vec4 mvPosition = modelViewMatrix * vec4(p, 1.0);
  gl_Position = projectionMatrix * mvPosition;
  #include <fog_vertex>
}`;
const FRAG = /* glsl */ `
uniform float uTime;
uniform float uSpin;
uniform float uK;
varying vec2 vXY;
varying float vD;
#include <common>
#include <fog_pars_fragment>
float h21(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float n2(vec2 x) { vec2 i = floor(x); vec2 f = fract(x); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(h21(i), h21(i + vec2(1, 0)), f.x), mix(h21(i + vec2(0, 1)), h21(i + vec2(1, 1)), f.x), f.y); }
void main() {
  float d = vD;
  float a = atan(vXY.y, vXY.x);
  // spiral foam arms: log-spiral, faster toward the centre
  float sp = a * 4.0 + log(max(d, 0.03)) * 7.0 + uSpin * (1.0 + 1.5 * (1.0 - d));
  vec2 q = vec2(cos(sp), sin(sp)) * 2.5 + vec2(d * 12.0, uTime * 0.2);
  float n = n2(q) * 0.65 + n2(q * 2.9 + 5.3) * 0.35;
  float arms = smoothstep(0.55, 0.95, 0.5 + 0.5 * sin(sp) + (n - 0.5) * 0.8);
  vec3 deep = mix(vec3(0.02, 0.12, 0.16), vec3(0.08, 0.36, 0.42), d);
  vec3 col = mix(deep, vec3(0.92, 0.97, 1.0), arms * (0.35 + 0.65 * d) + (1.0 - smoothstep(0.06, 0.16, d)) * 0.6);
  float alpha = uK * (1.0 - smoothstep(0.78, 1.0, d)) * (0.75 + 0.25 * arms);
  gl_FragColor = vec4(col, alpha);
  #include <fog_fragment>
}`;

interface ShipSlot {
  hold: ShipHold;
  th: number;
  rho: number;
  rho0: number;
  t: number;
  yaw0: number;
}

/**
 * T8-N08 · the whirlpool: the base over deep water digs an annulus that dips to −0.12 r at the centre (1 draw, spiral
 * foam in its own polar frame) under the funnel's water spout, F09 ring waves from its rim every 2 s, and the ships
 * within reach go round it on T7's grab hold: faster and faster, heeling toward the centre, bow dipping, then flooded
 * through holes (`ships.damage`) and released into the drain. Ships are kinematic while held (written every step).
 */
export class Whirlpool {
  readonly mesh: THREE.Mesh;
  readonly material: THREE.ShaderMaterial;
  private readonly u = { uDip: { value: 4 }, uTime: { value: 0 }, uSpin: { value: 0 }, uK: { value: 0 } };
  on = false;
  k = 0;
  waterY = 0;
  R = 75;
  private ringT = 0;
  private scanT = 0;
  readonly ships: ShipSlot[] = [];
  sunk = 0;
  private readonly _p = new THREE.Vector3();
  private readonly _q = new THREE.Quaternion();
  private readonly _e = new THREE.Euler();
  private readonly _t = { x: 0, y: 0, z: 0 };
  private readonly _v = new THREE.Vector3();

  constructor(private ctx: GameContext) {
    const g = new THREE.RingGeometry(0.06, 1, 64, 12);
    g.rotateX(-Math.PI / 2);
    this.material = new THREE.ShaderMaterial({
      name: 'heroVortex.whirlpool',
      vertexShader: VERT,
      fragmentShader: FRAG,
      uniforms: THREE.UniformsUtils.merge([THREE.UniformsLib.fog]) as Record<string, THREE.IUniform>,
      transparent: true,
      depthWrite: false,
      fog: true,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });
    Object.assign(this.material.uniforms, this.u);
    this.mesh = new THREE.Mesh(g, this.material);
    this.mesh.frustumCulled = false;
    this.mesh.visible = false;
    this.mesh.renderOrder = 2;
    this.mesh.userData.owner = 'heroVortex';
  }

  /** Water level under (x, z) when it is deep water there, else null. */
  waterUnder(x: number, z: number): number | null {
    const ctx = this.ctx;
    try {
      const wy = ctx.terrain?.waterAt?.(x, z);
      const gy = ctx.world.groundHeightAt(x, z);
      if (wy !== null && wy !== undefined && wy > gy + 2) return wy;
      if (ctx.world.isDeepWater(x, z)) return Number.isFinite(wy as number) ? (wy as number) : 0;
    } catch {
      /* world */
    }
    return null;
  }

  /**
   * Fixed step. (cx, cz) = the vortex axis (LOCAL), r = its radius, alive = taking things (false = spinning down: the
   * ships held are let go). Returns true while the base is over water.
   */
  step(dt: number, cx: number, cz: number, r: number, alive: boolean, spin: number): boolean {
    const wy = this.waterUnder(cx, cz);
    const over = wy !== null && alive;
    this.on = over;
    if (over) this.waterY = wy!;
    this.R = r * VX.poolRK;
    if (!over) {
      if (this.ships.length) this.releaseAll(false);
      return false;
    }
    const ctx = this.ctx;
    // rim ring waves
    this.ringT -= dt;
    if (this.ringT <= 0) {
      this.ringT = VX.ringEveryS;
      try {
        ctx.fx.waterRing?.({ x: cx, z: cz, waterY: this.waterY, amp: 0.8 + r * 0.03, width: 6 + r * 0.2, speed: 9, life: 9, r0: this.R * 0.9 });
      } catch {
        /* f09 */
      }
    }
    // pick up ships within reach (2 Hz, ≤ 3 held)
    this.scanT -= dt;
    if (this.scanT <= 0) {
      this.scanT = 0.5;
      this.scanShips(cx, cz);
    }
    // the held ships go round, faster and closer, heeling in, bow down, then under
    for (let i = this.ships.length - 1; i >= 0; i--) {
      const s = this.ships[i];
      const h = s.hold;
      if (!h.active || !ctx.physics.world?.getRigidBody(h.body.handle)) {
        this.ships.splice(i, 1);
        continue;
      }
      s.t += dt;
      const u = Math.min(1, s.t / VX.shipSinkS);
      s.rho = s.rho0 + (this.R * 0.12 - s.rho0) * u * u;
      const vt = 6 + 30 * u;
      s.th += (vt / Math.max(8, s.rho)) * dt * spin;
      const x = cx + Math.sin(s.th) * s.rho, z = cz + Math.cos(s.th) * s.rho;
      const d = s.rho / this.R;
      const dip = VX.poolDip * r * Math.pow(Math.max(0, 1 - d), 2.2);
      const y = this.waterY - dip - u * u * 6;
      // tangent heading (counter-clockwise from above when spin > 0) + heel toward the centre + bow dipping
      const yaw = s.th + (spin > 0 ? Math.PI / 2 : -Math.PI / 2);
      this._e.set(0.1 + 0.35 * u, yaw, (spin > 0 ? -1 : 1) * (0.08 + 0.45 * u), 'YXZ');
      this._q.setFromEuler(this._e);
      this._t.x = x;
      this._t.y = y;
      this._t.z = z;
      try {
        h.body.setNextKinematicTranslation(this._t);
        h.body.setNextKinematicRotation(this._q);
      } catch {
        /* gone */
      }
      if (u >= 1) this.sink(i, cx, cz, vt);
    }
    return true;
  }

  private scanShips(cx: number, cz: number): void {
    const ctx = this.ctx;
    const ships = ctx.ships;
    if (!ships?.grab || this.ships.length >= 3) return;
    const off = ctx.origin.offset;
    const reach = this.R * VX.shipReachK * 0.9;
    let list: readonly import('../ships/types').ShipInfo[] = [];
    try {
      list = ships.list();
    } catch {
      return;
    }
    for (const info of list) {
      if (this.ships.length >= 3) break;
      if (info.state === 'sinking' || info.state === 'beached' || info.state === 'driven') continue;
      const lx = info.ax - off.x, lz = info.az - off.z;
      const d = len2(lx - cx, lz - cz);
      if (d > reach) continue;
      if (this.ships.some((s) => s.hold.id === info.id)) continue;
      let hold: ShipHold | null = null;
      try {
        hold = ships.grab(info.id);
      } catch (err) {
        reportError('[heroVortex] ships.grab failed', err);
      }
      if (!hold) continue;
      const t = hold.body.translation();
      const dx = t.x - cx, dz = t.z - cz;
      const rho = Math.max(this.R * 0.5, Math.min(this.R * 0.95, len2(dx, dz)));
      const q = hold.body.rotation();
      this._v.set(0, 0, 1).applyQuaternion(this._q.set(q.x, q.y, q.z, q.w));
      this.ships.push({ hold, th: Math.atan2(dx, dz), rho, rho0: rho, t: 0, yaw0: Math.atan2(this._v.x, this._v.z) });
      ctx.events.emit('toast', { text: `🌀 ${info.name || 'a ship'} is caught in the whirlpool`, ms: 1800 });
    }
  }

  /** Into the drain: released heading down with holes punched through her hull (she floods and goes under). */
  private sink(i: number, cx: number, cz: number, vt: number): void {
    const ctx = this.ctx;
    const s = this.ships[i];
    this.ships.splice(i, 1);
    const h = s.hold;
    const t = h.body.translation();
    try {
      for (let k = 0; k < 3; k++) {
        this._p.set(t.x + (Math.random() - 0.5) * 20, t.y - 2, t.z + (Math.random() - 0.5) * 20);
        ctx.ships?.damage?.(h.id, { point: this._p, area: 40, energy: 5e7 });
      }
      const tx = Math.cos(s.th), tz = -Math.sin(s.th);
      h.release({ x: tx * vt * 0.3, y: -6, z: tz * vt * 0.3 }, { x: 0.25, y: 0.6, z: 0.4 });
    } catch (err) {
      reportError('[heroVortex] ship sink failed', err);
    }
    try {
      this._p.set(cx, this.waterY, cz);
      this._v.set(0, 14, 0);
      ctx.fx.splash?.({ position: this._p, velocity: this._v, size: 14 });
    } catch {
      /* fx */
    }
    this.sunk++;
    ctx.events.emit('toast', { text: '🌀 the whirlpool took her down', ms: 1600 });
  }

  /** Let go of every ship (gently, or flung with the spin for a Burst). */
  releaseAll(fling: boolean, cx = 0, cz = 0): void {
    for (const s of this.ships) {
      const h = s.hold;
      if (!h.active) continue;
      try {
        const t = h.body.translation();
        const dx = t.x - cx, dz = t.z - cz;
        const d = len2(dx, dz) || 1;
        const k = fling ? 14 : 0;
        h.release({ x: (dx / d) * k + Math.cos(s.th) * 6, y: fling ? 6 : 0, z: (dz / d) * k - Math.sin(s.th) * 6 }, { x: 0, y: fling ? 0.3 : 0.05, z: 0 });
      } catch {
        /* gone */
      }
    }
    this.ships.length = 0;
  }

  /** Per frame: the mesh at the water (fades in / out). */
  render(cx: number, cz: number, r: number, realDt: number, time: number, spinAngle: number): void {
    const want = this.on ? 1 : 0;
    this.k += (want - this.k) * Math.min(1, realDt * 1.6);
    const vis = this.k > 0.01;
    this.mesh.visible = vis;
    if (!vis) return;
    this.u.uK.value = this.k;
    this.u.uTime.value = time;
    this.u.uSpin.value = spinAngle;
    this.u.uDip.value = VX.poolDip * r * this.k;
    this.mesh.position.set(cx, this.waterY + 0.08, cz);
    this.mesh.scale.set(this.R, 1, this.R);
  }

  dispose(): void {
    this.releaseAll(false);
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    this.material.dispose();
  }
}
