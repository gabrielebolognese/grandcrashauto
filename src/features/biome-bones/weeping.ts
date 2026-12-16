import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { skullSocket } from '../../terrain/models/boneGeo';
import { WonderDust } from '../wonders/Dust';
import { BONE_UNIFORMS } from './material';
import { ST, type NearSkeleton } from './skeleton';
import type { Skeletons } from './skeletons';

/**
 * B17-b · The Weeping Skull: every Leviathan skull weeps. Out of both eye sockets a jet of milky mineral water arcs
 * out and falls 50–90 m down the cheek into a pale pool in the ash, raising a drifting mist (its own WonderDust pool,
 * same program as the bone dust). At night the tears glow the cold phosphor green of the bones.
 * Destruction: any blast or hit near the skull makes it SOB (the jets surge 2.2× wide and fast, a burst of mist, the
 * pool's rings race out); break the skull and the tears stop. Fly or drive through a fall: a splash + a wet screen.
 * ONE instanced draw for every fall AND its pool (a strip + a disc in one template, the vertex shader throws the
 * parabola), LOCAL instance data rewritten each frame from the skull (origin-shift free), ≤ 4 falls.
 * Stand-in for B06's shared waterfall builder (not built yet) — TODO(B06): swap the strip for its `waterfall` builder.
 */

const MAXF = 4;
const G = 9.8;
/** Strip: rows along the fall × 2 columns; pool: a ring fan. */
const ROWS = 28;
const POOL = 24;

interface Fall {
  sk: NearSkeleton;
  side: 0 | 1;
  /** LOCAL socket point, horizontal throw dir, curtain width (m), throw speed (m/s), drop to the ground (m). */
  p: THREE.Vector3;
  dx: number;
  dz: number;
  w: number;
  v0: number;
  drop: number;
  /** Fade (0..1: grows in after a build, drains when the skull breaks), surge 0..1. */
  on: number;
  surge: number;
  mistT: number;
  hitT: number;
}

const VERT = /* glsl */ `
attribute vec3 aPart;
attribute vec4 aO;
attribute vec4 aD;
attribute vec4 aE;
uniform float uTime;
varying vec2 vUv;
varying float vKind;
varying float vA;
varying float vSurge;
varying float vD;
void main() {
  // aO: socket (LOCAL) + width · aD: dir x, dir z, throw speed, fall time · aE: on, surge, pool radius, seed
  float kind = aPart.z;
  vec3 p;
  if (kind < 0.5) {
    float v = aPart.y;
    float T = aD.w;
    float t = v * T;
    vec2 dir = aD.xy;
    vec2 side = vec2(-dir.y, dir.x);
    float spread = 1.0 + 0.9 * v + 1.2 * aE.y;
    float sway = sin(uTime * 1.3 + v * 6.0 + aE.w * 9.0) * 0.8 * v;
    p = aO.xyz + vec3(dir.x, 0.0, dir.y) * aD.z * (1.0 + 0.35 * aE.y) * t;
    p.y -= 0.5 * ${G.toFixed(1)} * t * t;
    p.xz += side * (aPart.x * aO.w * 0.5 * spread + sway);
    vUv = vec2(aPart.x, v);
  } else {
    float T = aD.w;
    vec3 land = aO.xyz + vec3(aD.x, 0.0, aD.y) * aD.z * T;
    land.y -= 0.5 * ${G.toFixed(1)} * T * T;
    float R = aE.z * (1.0 + 0.6 * aE.y);
    p = land + vec3(aPart.x * R, 0.25, aPart.y * R);
    vUv = aPart.xy;
  }
  vKind = kind;
  vA = aE.x;
  vSurge = aE.y;
  vec4 mv = viewMatrix * vec4(p, 1.0);
  vD = length(mv.xyz);
  gl_Position = projectionMatrix * mv;
}
`;

const FRAG = /* glsl */ `
uniform float uTime;
uniform float uNight;
uniform vec3 uSunColor;
uniform vec3 uFogColor;
uniform float uFogFar;
uniform float uBoneGlow;
uniform vec3 uBoneGlowColor;
varying vec2 vUv;
varying float vKind;
varying float vA;
varying float vSurge;
varying float vD;
float wHash(vec2 p) {
  p = fract(p * vec2(0.1031, 0.1030));
  p += dot(p, p.yx + 33.33);
  return fract((p.x + p.y) * p.x);
}
float wNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(wHash(i), wHash(i + vec2(1.0, 0.0)), f.x), mix(wHash(i + vec2(0.0, 1.0)), wHash(i + vec2(1.0, 1.0)), f.x), f.y);
}
void main() {
  vec3 water = vec3(0.62, 0.78, 0.76);
  vec3 foam = vec3(0.96, 0.97, 0.93);
  vec3 col;
  float a;
  float glow = uNight * uBoneGlow * 2.2;
  if (vKind < 0.5) {
    float u = vUv.x;
    float v = vUv.y;
    float speed = 0.9 + 0.8 * vSurge;
    float n = 0.55 * wNoise(vec2(u * 7.0, v * 9.0 - uTime * 2.4 * speed)) + 0.45 * wNoise(vec2(u * 19.0, v * 26.0 - uTime * 5.0 * speed));
    float streak = smoothstep(0.35, 0.85, n);
    float edge = 1.0 - smoothstep(0.55 + 0.3 * n, 1.0, abs(u));
    a = edge * (0.55 + 0.4 * streak) * smoothstep(0.0, 0.04, v) * (1.0 - smoothstep(0.92, 1.0, v) * 0.6);
    col = mix(water, foam, 0.35 + 0.55 * streak + 0.3 * v);
  } else {
    float r = length(vUv);
    float ring = sin(r * 26.0 - uTime * (3.0 + 3.0 * vSurge));
    float n = wNoise(vUv * 6.0 + uTime * 0.2);
    float foamy = (1.0 - smoothstep(0.0, 0.45, r)) * (0.6 + 0.4 * n) + smoothstep(0.85, 1.0, ring) * 0.25 * (1.0 - r);
    a = (1.0 - smoothstep(0.75 + 0.15 * n, 1.0, r)) * 0.92;
    col = mix(vec3(0.36, 0.5, 0.5), foam, clamp(foamy, 0.0, 1.0));
  }
  col *= mix(vec3(1.0), uSunColor, 0.35);
  col = mix(col, col * 0.25, uNight * 0.8);
  col += uBoneGlowColor * glow * (vKind < 0.5 ? 0.9 : 0.6);
  float fog = 1.0 - exp(-pow(vD / max(uFogFar, 1.0) * 1.6, 2.0));
  col = mix(col, uFogColor, fog * 0.8);
  a *= vA;
  if (a < 0.01) discard;
  gl_FragColor = vec4(col, a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const _p = new THREE.Vector3();
const _n = new THREE.Vector3();
const _v = new THREE.Vector3();
const _vel = new THREE.Vector3();

export class WeepingFalls {
  private mesh: THREE.Mesh | null = null;
  private geo: THREE.InstancedBufferGeometry | null = null;
  private mat: THREE.ShaderMaterial | null = null;
  private aO: THREE.InstancedBufferAttribute | null = null;
  private aD: THREE.InstancedBufferAttribute | null = null;
  private aE: THREE.InstancedBufferAttribute | null = null;
  readonly mist: WonderDust;
  readonly falls: Fall[] = [];
  private scanT = 0;
  private wetT = 0;
  readonly stats = { falls: 0, sobs: 0, splashes: 0 };

  constructor(
    private ctx: GameContext,
    private skel: Skeletons,
  ) {
    this.mist = new WonderDust(ctx, { cap: 160, color: 0xeef3f0, name: 'bones.mist' });
  }

  init(): void {
    this.mist.init();
    // the template: a strip (kind 0: x = across −1..1, y = along 0..1) + a pool fan (kind 1: x / y = unit disc)
    const part: number[] = [];
    const idx: number[] = [];
    for (let r = 0; r <= ROWS; r++) {
      const v = r / ROWS;
      part.push(-1, v, 0, 1, v, 0);
      if (r < ROWS) {
        const a = r * 2;
        idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
      }
    }
    const c0 = part.length / 3;
    part.push(0, 0, 1);
    for (let k = 0; k <= POOL; k++) {
      const a = (k / POOL) * Math.PI * 2;
      part.push(Math.cos(a), Math.sin(a), 1);
      if (k < POOL) idx.push(c0, c0 + 1 + k + 1, c0 + 1 + k);
    }
    const g = new THREE.InstancedBufferGeometry();
    // `position` = the same data (bounds / three's attribute checks); the shader reads aPart
    g.setAttribute('position', new THREE.Float32BufferAttribute(part, 3));
    g.setAttribute('aPart', new THREE.Float32BufferAttribute(part, 3));
    g.setIndex(idx);
    this.aO = new THREE.InstancedBufferAttribute(new Float32Array(MAXF * 4), 4).setUsage(THREE.DynamicDrawUsage);
    this.aD = new THREE.InstancedBufferAttribute(new Float32Array(MAXF * 4), 4).setUsage(THREE.DynamicDrawUsage);
    this.aE = new THREE.InstancedBufferAttribute(new Float32Array(MAXF * 4), 4).setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('aO', this.aO);
    g.setAttribute('aD', this.aD);
    g.setAttribute('aE', this.aE);
    g.instanceCount = 0;
    this.geo = g;
    const U = GLOBAL_UNIFORMS;
    this.mat = new THREE.ShaderMaterial({
      name: 'bones.tears',
      uniforms: { uTime: U.uTime, uNight: U.uNight, uSunColor: U.uSunColor, uFogColor: U.uFogColor, uFogFar: U.uFogFar, uBoneGlow: BONE_UNIFORMS.uBoneGlow, uBoneGlowColor: BONE_UNIFORMS.uBoneGlowColor },
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    const m = new THREE.Mesh(g, this.mat);
    m.name = 'bones.tears';
    m.frustumCulled = false;
    m.renderOrder = 1;
    m.visible = false;
    m.userData.noOriginShift = true;
    m.userData.owner = 'bones';
    m.userData.warmup = true;
    this.ctx.engine.scene.add(m);
    this.mesh = m;
  }

  /** The skull's sockets → falls (when a Leviathan skull is near and built). */
  private scan(): void {
    // drop the falls of skeletons that went away
    for (let i = this.falls.length - 1; i >= 0; i--) {
      const f = this.falls[i];
      if (!this.skel.near.has(f.sk.site.key) || this.skel.near.get(f.sk.site.key) !== f.sk) this.falls.splice(i, 1);
    }
    for (const sk of this.skel.near.values()) {
      if (!sk.ready || sk.site.species !== 0 || sk.L.skull < 0) continue;
      if (this.falls.some((f) => f.sk === sk)) continue;
      if (this.falls.length + 2 > MAXF) break;
      const b = sk.bones[sk.L.skull];
      if (!b || b.state === ST.gone) continue;
      const s = sk.site.scale;
      for (const side of [0, 1] as const) {
        skullSocket(side, _p, _n);
        _p.applyMatrix4(b.rest);
        _n.transformDirection(b.rest);
        const hl = Math.sqrt(_n.x * _n.x + _n.z * _n.z) || 1;
        const L = (b.def.dims?.[0] ?? 270) * s;
        sk.toLocal(_p, _v);
        const v0 = 13 * Math.sqrt(Math.max(0.4, s));
        let drop = 60 * s;
        // two passes: the ground where the parabola actually lands
        for (let it = 0; it < 2; it++) {
          const reach = v0 * Math.sqrt((2 * drop) / G);
          try {
            drop = Math.max(12, _v.y - this.ctx.world.groundHeightAt(_v.x + (_n.x / hl) * reach, _v.z + (_n.z / hl) * reach));
          } catch {
            /* keep */
          }
        }
        this.falls.push({ sk, side, p: _v.clone(), dx: _n.x / hl, dz: _n.z / hl, w: L * 0.07, v0, drop, on: 0, surge: 0, mistT: Math.random(), hitT: 0 });
      }
    }
    this.stats.falls = this.falls.length;
  }

  /** A blast / hit at a LOCAL point: the skulls near it sob. */
  onHit(pos: THREE.Vector3, radius: number): void {
    for (const f of this.falls) {
      const d = f.p.distanceTo(pos);
      if (d > 220 + radius) continue;
      if (f.surge < 0.5) this.stats.sobs++;
      f.surge = 1;
      // a burst of mist from the socket
      for (let k = 0; k < 5; k++) this.mist.puff(f.p.x + f.dx * 6, f.p.y, f.p.z + f.dz * 6, f.dx * 18 + (Math.random() - 0.5) * 10, 4 + Math.random() * 6, f.dz * 18 + (Math.random() - 0.5) * 10, f.w * 0.9, f.w * 0.08, 10 + 6 * Math.random(), 0.5, 0, 0.5, 0.2);
    }
  }

  /** Where the fall lands (LOCAL, out). */
  private landing(f: Fall, surge: number, out: THREE.Vector3): THREE.Vector3 {
    const T = Math.sqrt((2 * f.drop) / G);
    const k = f.v0 * (1 + 0.35 * surge) * T;
    return out.set(f.p.x + f.dx * k, f.p.y - f.drop, f.p.z + f.dz * k);
  }

  /** The nearest fall's distance from a LOCAL point (m), Infinity when none (the roar). */
  nearestDist(x: number, y: number, z: number): number {
    let best = Infinity;
    for (const f of this.falls) {
      if (f.on < 0.05) continue;
      this.landing(f, f.surge, _v);
      const mx = (f.p.x + _v.x) / 2, my = (f.p.y + _v.y) / 2, mz = (f.p.z + _v.z) / 2;
      const d = Math.sqrt((mx - x) ** 2 + (my - y) ** 2 + (mz - z) ** 2);
      if (d < best) best = d;
    }
    return best;
  }

  surgeLevel(): number {
    let s = 0;
    for (const f of this.falls) s = Math.max(s, f.surge * f.on);
    return s;
  }

  update(dt: number, realDt: number, active: boolean): void {
    this.mist.update(dt);
    if ((this.scanT -= realDt) <= 0) {
      this.scanT = 1;
      if (active) this.scan();
      else if (this.falls.length) {
        this.falls.length = 0;
        this.stats.falls = 0;
      }
    }
    const m = this.mesh;
    if (!m || !this.geo || !this.aO || !this.aD || !this.aE) return;
    const O = this.aO.array as Float32Array;
    const D = this.aD.array as Float32Array;
    const E = this.aE.array as Float32Array;
    const cam = this.ctx.engine.camera.position;
    const f0 = this.ctx.control?.active?.focus ?? cam;
    const q = this.ctx.quality.current.particleScale ?? 1;
    this.wetT = Math.max(0, this.wetT - realDt);
    let n = 0;
    for (const f of this.falls) {
      const b = f.sk.bones[f.sk.L.skull];
      const alive = !!b && b.state === ST.standing && f.sk.ready;
      f.on = Math.max(0, Math.min(1, f.on + (alive ? 0.25 : -0.5) * realDt));
      f.surge = Math.max(0, f.surge - dt / 10);
      if (f.on <= 0) continue;
      const T = Math.sqrt((2 * f.drop) / G);
      const j = n * 4;
      O[j] = f.p.x;
      O[j + 1] = f.p.y;
      O[j + 2] = f.p.z;
      O[j + 3] = f.w * (1 + 1.2 * f.surge);
      D[j] = f.dx;
      D[j + 1] = f.dz;
      D[j + 2] = f.v0;
      D[j + 3] = T;
      E[j] = f.on;
      E[j + 1] = f.surge;
      E[j + 2] = f.w * 2.6 + f.drop * 0.35;
      E[j + 3] = f.side * 0.37 + (f.sk.site.num % 7) * 0.1;
      n++;
      // mist off the pool (within 3 km of the camera)
      this.landing(f, f.surge, _v);
      const dc = Math.sqrt((_v.x - cam.x) ** 2 + (_v.z - cam.z) ** 2);
      if (dc < 3000 && (f.mistT -= dt) <= 0) {
        f.mistT = (0.22 + 0.2 * Math.random()) / Math.max(0.3, q) / (1 + f.surge);
        const a = Math.random() * Math.PI * 2;
        const r = f.w * 0.6 * Math.random();
        this.mist.puff(_v.x + Math.cos(a) * r, _v.y + 2, _v.z + Math.sin(a) * r, Math.cos(a) * 5, 3 + 4 * Math.random() + 6 * f.surge, Math.sin(a) * 5, f.w * (0.7 + 0.5 * Math.random()) * (1 + f.surge), f.w * 0.06, 9 + 6 * Math.random(), 0.42 * f.on, 0, 0.4, 0.5);
      }
      // through the curtain: splash + wet screen
      if (f.hitT > 0) f.hitT -= realDt;
      else if (this.inCurtain(f, f0.x, f0.y, f0.z, T)) {
        f.hitT = 1.2;
        this.stats.splashes++;
        _vel.set(f.dx * 6, -12, f.dz * 6);
        try {
          this.ctx.fx.splash?.({ position: f0.clone(), velocity: _vel.clone(), size: 4 + f.w * 0.15 });
        } catch {
          /* optional */
        }
        if (this.wetT <= 0) {
          this.wetT = 8;
          this.ctx.events.emit('toast', { text: '💧 Through the Weeping Skull’s tears' });
        }
        this.ctx.cameraRig.blastShake?.(0.25, 0.4, 0.05);
      }
    }
    this.geo.instanceCount = n;
    m.visible = n > 0;
    if (n > 0) {
      this.aO.needsUpdate = true;
      this.aD.needsUpdate = true;
      this.aE.needsUpdate = true;
    }
  }

  /** A LOCAL point inside the falling sheet (coarse: 8 samples along the parabola). */
  private inCurtain(f: Fall, x: number, y: number, z: number, T: number): boolean {
    const half = f.w * 0.5 * (1.9 + 1.2 * f.surge) + 3;
    if ((x - f.p.x) ** 2 + (z - f.p.z) ** 2 > (f.v0 * 2 * T + half + 20) ** 2) return false;
    for (let k = 0; k <= 8; k++) {
      const t = (k / 8) * T;
      const px = f.p.x + f.dx * f.v0 * (1 + 0.35 * f.surge) * t;
      const pz = f.p.z + f.dz * f.v0 * (1 + 0.35 * f.surge) * t;
      const py = f.p.y - 0.5 * G * t * t;
      const along = (x - px) * f.dx + (z - pz) * f.dz;
      const across = -(x - px) * f.dz + (z - pz) * f.dx;
      if (Math.abs(along) < 6 && Math.abs(across) < half && Math.abs(y - py) < f.drop / 8 + 4) return true;
    }
    return false;
  }

  /** The nearest weeping skull's socket (LOCAL) or null. */
  nearestFall(): Fall | null {
    const cam = this.ctx.engine.camera.position;
    let best: Fall | null = null;
    let bd = Infinity;
    for (const f of this.falls) {
      const d = f.p.distanceToSquared(cam);
      if (d < bd) {
        bd = d;
        best = f;
      }
    }
    return best;
  }

  /** Floating origin: the cached LOCAL sockets move with the world. */
  shift(dx: number, dz: number): void {
    for (const f of this.falls) {
      f.p.x -= dx;
      f.p.z -= dz;
    }
  }

  clear(): void {
    this.falls.length = 0;
    this.mist.clear();
  }

  dispose(): void {
    this.mesh?.removeFromParent();
    this.geo?.dispose();
    this.mat?.dispose();
    this.mist.dispose();
    this.mesh = null;
  }
}
