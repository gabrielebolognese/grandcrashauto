import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { RAPIER } from '../../../core/Physics';
import { warmMaterials } from '../../../core/warm';
import { GLOBAL_UNIFORMS } from '../../../core/uniforms';
import type { GameContext } from '../../../game/contracts';
import { SHIPS_CFG } from '../config';

const MAX = 4;
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _c = new THREE.Color();
const _v = { x: 0, y: 0, z: 0 };
const _imp = { x: 0, y: 0, z: 0 };
const _lv = { x: 0, y: 0, z: 0 };
const _rot = { x: 0, y: 0, z: 0, w: 1 };

const VERT = /* glsl */ `
varying vec2 vUv;
varying vec3 vI;
void main() {
  vUv = uv;
  vI = vec3(1.0);
  #ifdef USE_INSTANCING_COLOR
    vI = instanceColor;
  #endif
  vec3 p = position;
  // a shallow dip toward the eye of the vortex (the depth is mostly painted)
  float r = length(p.xz);
  p.y -= (1.0 - smoothstep(0.0, 1.0, r)) * 0.35;
  vec4 w = vec4(p, 1.0);
  #ifdef USE_INSTANCING
    w = instanceMatrix * w;
  #endif
  gl_Position = projectionMatrix * viewMatrix * modelMatrix * w;
}
`;

const FRAG = /* glsl */ `
uniform float uTime;
uniform float uNight;
varying vec2 vUv;
varying vec3 vI;
float h21(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float n2(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(h21(i), h21(i + vec2(1, 0)), f.x), mix(h21(i + vec2(0, 1)), h21(i + vec2(1, 1)), f.x), f.y);
}
void main() {
  vec2 q = vUv * 2.0 - 1.0;
  float r = length(q);
  if (r > 1.0) discard;
  float a = atan(q.y, q.x);
  float strength = vI.x;
  float t = uTime * (0.55 + 0.25 * vI.z) + vI.y * 10.0;
  // log spiral arms, spinning faster toward the eye
  float sp = a * 3.0 + log(max(r, 0.02)) * 5.5 + t * (2.4 / (0.25 + r));
  float arms = 0.5 + 0.5 * sin(sp);
  float streak = n2(vec2(sp * 1.3, r * 18.0 - t * 2.0));
  float foam = smoothstep(0.55, 0.95, arms * 0.7 + streak * 0.55) * smoothstep(0.08, 0.35, r);
  foam += smoothstep(0.82, 0.97, r) * 0.35 * n2(vec2(a * 12.0, t * 1.5));
  vec3 deep = vec3(0.012, 0.05, 0.07);
  vec3 water = mix(deep, vec3(0.05, 0.2, 0.25), smoothstep(0.0, 0.9, r));
  float lit = mix(1.0, 0.25, uNight);
  vec3 col = mix(water, vec3(0.92, 0.97, 1.0) * lit, foam);
  // the dark eye
  col *= mix(0.15, 1.0, smoothstep(0.03, 0.22, r));
  float alpha = (1.0 - smoothstep(0.8, 1.0, r)) * strength * (0.55 + 0.45 * max(foam, 1.0 - smoothstep(0.0, 0.5, r)));
  gl_FragColor = vec4(col, clamp(alpha, 0.0, 1.0));
}
`;

interface Vortex {
  on: boolean;
  /** LOCAL centre on the surface */
  x: number;
  y: number;
  z: number;
  R: number;
  t: number;
  life: number;
  seed: number;
  bubT: number;
  popT: number;
  /** the ship's id (debris pop-up kind) */
  big: boolean;
}

/**
 * SH03 · whirlpools where big hulls went under: one InstancedMesh (≤ 4 foam-spiral disks, 1 draw), each pulling every
 * floating dynamic body within its radius into a spiral (tangential `whirlSwirl` + inward `whirlIn` m/s, a downward
 * suck in the eye) at 20 Hz through one Rapier ball query; bubbles boil up every 0.2 s; 5–15 s after it opened, debris
 * pops up (cushions = deck chairs, panels). Centres are LOCAL (shifted on originShift; the mesh is noOriginShift).
 */
export class Whirlpool {
  private mesh: THREE.InstancedMesh | null = null;
  private mat: THREE.ShaderMaterial | null = null;
  private readonly v: Vortex[] = [];
  private ball: RAPIER_T.Ball | null = null;
  private forceT = 0;
  private readonly seen = new Float64Array(64);
  private nSeen = 0;
  private qx = 0;
  private qy = 0;
  private qz = 0;
  private qR = 0;
  private qS = 0;
  private qdt = 0;
  /** bodies pulled in the last force tick (agent state) */
  pulled = 0;
  spawned = 0;
  private readonly cb = (col: RAPIER_T.Collider): boolean => {
    this.pullCollider(col);
    return true;
  };

  constructor(private ctx: GameContext) {
    for (let i = 0; i < MAX; i++) this.v.push({ on: false, x: 0, y: 0, z: 0, R: 1, t: 0, life: 1, seed: 0, bubT: 0, popT: 0, big: false });
  }

  init(): void {
    const ctx = this.ctx;
    // a disk of rings (the dip toward the eye reads)
    const geo = new THREE.RingGeometry(0.001, 1, 64, 6);
    geo.rotateX(-Math.PI / 2);
    const mat = new THREE.ShaderMaterial({
      vertexShader: VERT,
      fragmentShader: FRAG,
      uniforms: { uTime: { value: 0 }, uNight: GLOBAL_UNIFORMS.uNight },
      transparent: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -4,
    });
    const mesh = new THREE.InstancedMesh(geo, mat, MAX);
    mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(MAX * 3), 3);
    mesh.count = 0;
    mesh.frustumCulled = false;
    mesh.renderOrder = -5;
    mesh.name = 'ships:whirlpool';
    mesh.userData.noOriginShift = true;
    mesh.userData.owner = 'ships';
    mesh.visible = false;
    ctx.engine.scene.add(mesh);
    this.mesh = mesh;
    this.mat = mat;
    this.ball = new RAPIER.Ball(1);
    try {
      warmMaterials(ctx, [{ material: mat, instanced: 'color', geometry: geo }]);
    } catch {
      /* best effort */
    }
  }

  get active(): number {
    let n = 0;
    for (const w of this.v) if (w.on) n++;
    return n;
  }

  /** The nearest live vortex to a LOCAL point: its distance + radius (agent state), null = none. */
  nearest(p: THREE.Vector3): { d: number; R: number; t: number } | null {
    let best: Vortex | null = null;
    let bd = Infinity;
    for (const w of this.v) {
      if (!w.on) continue;
      const d = Math.sqrt((w.x - p.x) ** 2 + (w.z - p.z) ** 2);
      if (d < bd) {
        bd = d;
        best = w;
      }
    }
    return best ? { d: bd, R: best.R, t: best.t } : null;
  }

  /**
   * The vortex flow at a LOCAL x / z (m/s, out.x / out.z: tangential + inward) for things we move ourselves (lifeboats);
   * returns how close to an eye it is (0 outside … 1 in the eye).
   */
  velocityAt(x: number, z: number, out: { x: number; z: number }): number {
    out.x = 0;
    out.z = 0;
    let eye = 0;
    const C = SHIPS_CFG;
    for (const w of this.v) {
      if (!w.on) continue;
      const dx = x - w.x;
      const dz = z - w.z;
      const d = Math.sqrt(dx * dx + dz * dz);
      if (d > w.R || d < 1e-3) continue;
      const s = this.env(w) * (1 - Math.max(0, (d - 0.7 * w.R) / (0.3 * w.R)));
      const ix = -dx / d;
      const iz = -dz / d;
      const vt = C.whirlSwirl * s * Math.min(1, d / (0.15 * w.R));
      const vin = C.whirlIn * s * Math.min(1, d / 4);
      out.x += -iz * vt + ix * vin;
      out.z += ix * vt + iz * vin;
      const e = s * (1 - d / (0.12 * w.R));
      if (e > eye) eye = e;
    }
    return eye;
  }

  /** A vortex at a LOCAL surface point, radius R (m), for life s. */
  spawn(at: THREE.Vector3, R: number, life: number, big: boolean): void {
    let w = this.v.find((x) => !x.on);
    if (!w) {
      // the oldest one makes room
      w = this.v[0];
      for (const x of this.v) if (x.t > w.t) w = x;
    }
    w.on = true;
    w.x = at.x;
    w.y = at.y;
    w.z = at.z;
    w.R = Math.max(15, R);
    w.t = 0;
    w.life = life;
    w.seed = Math.random();
    w.bubT = 0;
    w.popT = 5 + Math.random() * 10;
    w.big = big;
    this.spawned++;
  }

  clear(): void {
    for (const w of this.v) w.on = false;
    if (this.mesh) {
      this.mesh.count = 0;
      this.mesh.visible = false;
    }
  }

  shift(dx: number, dz: number): void {
    for (const w of this.v) {
      w.x -= dx;
      w.z -= dz;
    }
  }

  /** strength envelope 0..1 (ramps in 2 s, fades over the last 5 s) */
  private env(w: Vortex): number {
    return Math.min(1, w.t / 2) * Math.min(1, (w.life - w.t) / 5);
  }

  update(dt: number): void {
    const mesh = this.mesh;
    if (!mesh || !this.mat) return;
    const ctx = this.ctx;
    const fx = ctx.fx;
    let n = 0;
    this.mat.uniforms.uTime.value += dt;
    this.forceT -= dt;
    const tick = this.forceT <= 0;
    if (tick) this.forceT = 0.05;
    this.pulled = tick ? 0 : this.pulled;
    for (const w of this.v) {
      if (!w.on) continue;
      w.t += dt;
      if (w.t >= w.life) {
        w.on = false;
        continue;
      }
      const s = this.env(w);
      // follow the swell at the eye
      const env = ctx.env;
      const y = w.y + 0.3 + (env.waveHeightAt ? env.waveHeightAt(w.x, w.z, w.y) * 0.9 : 0);
      _p.set(w.x, y, w.z);
      _q.identity();
      _s.set(w.R, 1, w.R);
      _m.compose(_p, _q, _s);
      mesh.setMatrixAt(n, _m);
      _c.setRGB(s, w.seed, 0.5);
      mesh.setColorAt(n, _c);
      n++;
      // bubbles boil up
      w.bubT -= dt;
      if (w.bubT <= 0) {
        w.bubT = 0.2;
        const a = Math.random() * Math.PI * 2;
        const rr = Math.random() * w.R * 0.35;
        _p.set(w.x + Math.cos(a) * rr, w.y, w.z + Math.sin(a) * rr);
        try {
          fx.bubbles?.(_p, Math.max(2, w.R * 0.08) * (0.5 + s));
        } catch {
          /* fx gone */
        }
      }
      // debris pops up once
      if (w.popT > 0) {
        w.popT -= dt;
        if (w.popT <= 0) {
          for (let k = 0; k < 3; k++) {
            const a = Math.random() * Math.PI * 2;
            const rr = Math.random() * w.R * 0.5;
            _p.set(w.x + Math.cos(a) * rr, w.y + 0.5, w.z + Math.sin(a) * rr);
            _v.x = 0;
            _v.y = 7 + Math.random() * 5;
            _v.z = 0;
            try {
              fx.debrisBurst?.({ position: _p, velocity: _p.clone().set(0, _v.y, 0), count: 10 + Math.round(Math.random() * 8), size: 0.9, kind: k === 1 ? 'panel' : 'cushion' });
              fx.splash?.({ position: _p, velocity: _p.clone().set(0, 4, 0), size: 1.2 });
            } catch {
              /* fx gone */
            }
          }
        }
      }
      if (tick) this.pull(w, s, 0.05);
    }
    mesh.count = n;
    mesh.visible = n > 0;
    if (n) {
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    }
  }

  /** One ball query: every floating dynamic body inside gets steered into the spiral. */
  private pull(w: Vortex, s: number, dt: number): void {
    const ball = this.ball;
    if (!ball || s <= 0.01) return;
    const world = this.ctx.physics.world;
    ball.radius = w.R;
    this.nSeen = 0;
    this.qx = w.x;
    this.qy = w.y;
    this.qz = w.z;
    this.qR = w.R;
    this.qS = s;
    this.qdt = dt;
    _v.x = w.x;
    _v.y = w.y;
    _v.z = w.z;
    try {
      world.intersectionsWithShape(_v, _rot, ball, this.cb);
    } catch {
      /* query failed (world rebuilt) */
    }
  }

  private pullCollider(col: RAPIER_T.Collider): void {
    const b = col.parent();
    if (!b || !b.isDynamic()) return;
    const h = b.handle;
    for (let i = 0; i < this.nSeen; i++) if (this.seen[i] === h) return;
    if (this.nSeen < this.seen.length) this.seen[this.nSeen++] = h;
    const t = b.translation(_imp);
    const tx = t.x;
    const ty = t.y;
    const tz = t.z;
    // floating: near the surface only (a sinking hull far below is left alone)
    if (Math.abs(ty - this.qy) > 12) return;
    const dx = tx - this.qx;
    const dz = tz - this.qz;
    const d = Math.sqrt(dx * dx + dz * dz);
    const R = this.qR;
    if (d > R || d < 1e-3) return;
    const C = SHIPS_CFG;
    const edge = 1 - Math.max(0, (d - 0.7 * R) / (0.3 * R));
    const k = this.qS * edge;
    // unit inward (−r̂) and tangential (counter-clockwise from above)
    const ix = -dx / d;
    const iz = -dz / d;
    const tvx = -iz;
    const tvz = ix;
    const vt = C.whirlSwirl * k * Math.min(1, d / (0.15 * R));
    const vin = C.whirlIn * k * Math.min(1, d / 4);
    const wx = tvx * vt + ix * vin;
    const wz = tvz * vt + iz * vin;
    const lv = b.linvel(_lv);
    const m = b.mass();
    const g = Math.min(1, 1.6 * this.qdt);
    let dvy = 0;
    // the eye sucks things down
    if (d < 0.18 * R) dvy = (-3.5 * k - lv.y) * g * (1 - d / (0.18 * R));
    _imp.x = m * (wx - lv.x) * g;
    _imp.y = m * dvy;
    _imp.z = m * (wz - lv.z) * g;
    b.applyImpulse(_imp, true);
    this.pulled++;
  }

  dispose(): void {
    if (this.mesh) {
      this.mesh.removeFromParent();
      this.mesh.geometry.dispose();
      this.mesh.dispose();
    }
    this.mat?.dispose();
    this.mesh = null;
    this.mat = null;
  }
}
