import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import { newInfo, sampleTerrain } from '../../terrain/gen/height';
import { FAR_SQUASH_PARS, HORIZON_UNIFORMS } from '../../terrain/horizon';
import { registerSkyPreset } from '../../world/env/skyOverride';
import type { SkyOverrideHandle } from '../../world/env/skyOverride';
import { CFG } from './config';

/**
 * B05 · the HABOOB: a 1.2 km high wall of ochre dust rolling across the desert at 20 m/s. One curved billboard shell
 * (≈ 1.3k tris, ONE draw: boiling fbm billows in the fragment shader, lit tops, a cauliflower crest, soft sides, the
 * W04 far squash so it stands over the horizon), its position ABSOLUTE (origin-shift safe: the mesh is placed every
 * frame). Behind the front the dust takes over: the W07 sky preset 'desert.haboob' (ochre sky + fog floor → ~85 m
 * visibility, a dimmed sun), the ambient particles become thick dust, the tumbleweeds get the gale. It comes with
 * G10's 'sandstorm' weather (when that kind exists), by itself now and then on desert afternoons, or on command.
 */

registerSkyPreset({
  id: 'desert.haboob',
  label: '🌪️ Haboob',
  mode: 'tint',
  tintStrength: 0.92,
  nightDim: 0.3,
  colors: { zenith: 0x7e5232, skyMid: 0xa06a3e, horizon: 0xbc8450, fog: 0xb07a48, glow: 0xd08a50, sunColor: 0xd89a60, hemiSky: 0xc08850, hemiGround: 0x6e4a2c, cloudLit: 0xc89060, cloudShade: 0x7a5034 },
  mul: { sunIntensity: 0.35, stars: 0, sunDisk: 0.25 },
  weatherFloor: { fog: 1, wind: 18, cover: 0.55 },
  fogFarMul: 0.4,
  cloudsMul: 0.6,
});

const VERT = /* glsl */ `
${FAR_SQUASH_PARS}
varying vec2 vUv;
varying float vDist;
void main() {
  vUv = uv;
  vec4 mv = viewMatrix * modelMatrix * vec4(position, 1.0);
  vDist = length(mv.xyz);
  gl_Position = projectionMatrix * farSquash(mv);
}
`;

const FRAG = /* glsl */ `
uniform float uTime;
uniform float uAlpha;
uniform vec2 uSize;
uniform vec3 uLit;
uniform vec3 uShade;
uniform vec3 uHaze;
uniform float uNight;
varying vec2 vUv;
varying float vDist;
float hh(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
float nn(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hh(i), hh(i + vec2(1.0, 0.0)), f.x), mix(hh(i + vec2(0.0, 1.0)), hh(i + vec2(1.0, 1.0)), f.x), f.y);
}
float fbm(vec2 p) {
  float a = 0.5;
  float s = 0.0;
  for (int i = 0; i < 5; i++) {
    s += a * nn(p);
    p = p * 2.03 + vec2(17.1, 9.7);
    a *= 0.5;
  }
  return s;
}
void main() {
  vec2 m = vUv * uSize;
  float t = uTime;
  // billows boiling up and rolling over (two scales drifting at different speeds)
  float f1 = fbm(m / 260.0 + vec2(0.0, -t * 0.045));
  float f2 = fbm(m / 95.0 + vec2(t * 0.02, -t * 0.12));
  float dens = f1 * 0.62 + f2 * 0.38;
  // cauliflower crest: the top edge wanders with the billows
  float crest = 0.7 + 0.3 * fbm(vec2(m.x / 700.0, t * 0.015));
  float y = vUv.y + (dens - 0.5) * 0.32;
  float a = 1.0 - smoothstep(crest - 0.2, crest, y);
  a *= smoothstep(0.0, 0.1, vUv.x) * (1.0 - smoothstep(0.9, 1.0, vUv.x));
  a = clamp(a * (0.75 + 0.5 * dens), 0.0, 1.0) * uAlpha;
  // lit billow tops, a dark churning base
  float lit = smoothstep(0.32, 0.8, dens) * (0.35 + 0.65 * vUv.y);
  vec3 col = mix(uShade, uLit, lit) * mix(1.0, 0.22, uNight);
  col = mix(col, uHaze, clamp(vDist / 40000.0, 0.0, 0.55));
  gl_FragColor = vec4(col, a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const INFO = newInfo();

export class Haboob {
  private mesh: THREE.Mesh | null = null;
  private mat: THREE.ShaderMaterial | null = null;
  /** ABSOLUTE front centre and the unit travel direction. */
  active = false;
  ax = 0;
  az = 0;
  dx = 1;
  dz = 0;
  travelled = 0;
  /** 0..1 how deep the camera is in the dust (smoothed). */
  inside = 0;
  /** B05-b: 0..1 nearness of the wall to the camera (sound: the roar swells over the last 4 km, fades behind it). */
  wall = 0;
  private sky: SkyOverrideHandle | null = null;
  private hitToast = false;
  private particles = false;
  readonly stats = { started: 0 };

  constructor(private ctx: GameContext) {}

  build(): void {
    const C = CFG.haboob;
    const W = C.width;
    const H = C.height;
    const g = new THREE.PlaneGeometry(W, H, 56, 12);
    const P = g.getAttribute('position') as THREE.BufferAttribute;
    for (let i = 0; i < P.count; i++) {
      const x = P.getX(i);
      const y = P.getY(i) + H / 2;
      // the front leads at the centre and leans forward toward the top (a rolling front)
      const z = -(x * x) / (2 * C.curve) + 0.1 * y - 0.00004 * y * y;
      P.setXYZ(i, x, y, z);
    }
    g.computeVertexNormals();
    g.computeBoundingSphere();
    const mat = new THREE.ShaderMaterial({
      uniforms: {
        uTime: GLOBAL_UNIFORMS.uTime,
        uTSquash: HORIZON_UNIFORMS.uTSquash,
        uAlpha: { value: 0 },
        uSize: { value: new THREE.Vector2(W, H) },
        uLit: { value: new THREE.Color(0xd9a56c) },
        uShade: { value: new THREE.Color(0x7a4c2a) },
        uHaze: { value: new THREE.Color(0xe2b48a) },
        uNight: { value: 0 },
      },
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      fog: false,
    });
    mat.name = 'desert.haboob';
    const m = new THREE.Mesh(g, mat);
    m.name = 'desert.haboob';
    m.userData.owner = 'desert';
    m.userData.noOriginShift = true; // placed from its ABSOLUTE front every frame
    m.frustumCulled = false;
    m.renderOrder = 5;
    m.visible = false;
    this.ctx.engine.scene.add(m);
    this.mesh = m;
    this.mat = mat;
  }

  get material(): THREE.Material | null {
    return this.mat;
  }

  /** Start a wall `dist` m away, coming toward the camera from the upwind side (or a given heading, deg). */
  start(dist: number, headingDeg?: number): string {
    const ctx = this.ctx;
    const cam = ctx.engine.camera.position;
    const o = ctx.origin.offset;
    let dx: number;
    let dz: number;
    if (headingDeg !== undefined && Number.isFinite(headingDeg)) {
      const h = (headingDeg * Math.PI) / 180;
      dx = Math.sin(h);
      dz = -Math.cos(h);
    } else {
      const w = GLOBAL_UNIFORMS.uWind.value;
      const l = Math.sqrt(w.x * w.x + w.z * w.z);
      if (l > 0.5) {
        dx = w.x / l;
        dz = w.z / l;
      } else {
        const a = Math.random() * Math.PI * 2;
        dx = Math.cos(a);
        dz = Math.sin(a);
      }
    }
    this.dx = dx;
    this.dz = dz;
    this.ax = cam.x + o.x - dx * dist;
    this.az = cam.z + o.z - dz * dist;
    this.travelled = 0;
    this.active = true;
    this.hitToast = false;
    this.stats.started++;
    const from = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(((Math.atan2(-dx, dz) * 180) / Math.PI + 360) / 45) % 8];
    ctx.events.emit('toast', { text: `🌪️ A haboob is coming from the ${from}: a 1.2 km wall of dust, ${(dist / 1000).toFixed(1)} km out`, ms: 3200 });
    return `🌪️ haboob: a ${CFG.haboob.height} m wall of dust ${(dist / 1000).toFixed(1)} km away (from the ${from}), rolling at ${CFG.haboob.speed} m/s · reaches you in ~${Math.round(dist / CFG.haboob.speed)} s · visibility drops to ~80 m inside`;
  }

  stop(): void {
    this.active = false;
    if (this.mesh) this.mesh.visible = false;
  }

  /** Per frame (game dt). `gust` gets the gale near / inside the front (tumbleweeds). */
  update(dt: number, gust: THREE.Vector3): void {
    const ctx = this.ctx;
    const C = CFG.haboob;
    const mesh = this.mesh;
    const mat = this.mat;
    let target = 0;
    let wall = 0;
    gust.set(0, 0, 0);
    if (this.active && mesh && mat) {
      const step = C.speed * dt;
      this.ax += this.dx * step;
      this.az += this.dz * step;
      this.travelled += step;
      const o = ctx.origin.offset;
      mesh.visible = true;
      // the natural ground under the front (pure: never a cold terrain fetch kilometres away)
      mesh.position.set(this.ax - o.x, sampleTerrain(this.ax, this.az, INFO) - 30, this.az - o.z);
      mesh.rotation.set(0, Math.atan2(this.dx, this.dz), 0);
      // fade in / out at the ends of its life
      const life = C.start + C.travel;
      const k = Math.min(1, this.travelled / 400) * (1 - Math.min(1, Math.max(0, (this.travelled - life + 1500) / 1500)));
      mat.uniforms.uAlpha.value = k;
      mat.uniforms.uNight.value = GLOBAL_UNIFORMS.uNight.value;
      const env = ctx.env as { fog?: THREE.Fog } & typeof ctx.env;
      const fog = (ctx.engine.scene.fog as THREE.Fog | null)?.color ?? env.fog?.color;
      if (fog) (mat.uniforms.uHaze.value as THREE.Color).copy(fog);
      // how deep the camera is behind the front
      const cam = ctx.engine.camera.position;
      const px = cam.x + o.x - this.ax;
      const pz = cam.z + o.z - this.az;
      const along = px * this.dx + pz * this.dz;
      const across = px * this.dz - pz * this.dx;
      const front = -(across * across) / (2 * C.curve);
      const depth = front - along;
      const camAgl = cam.y - groundOf(ctx, cam.x, cam.z);
      const side = 1 - smooth(C.width * 0.5 - 1200, C.width * 0.5, Math.abs(across));
      const top = 1 - smooth(C.height * 0.75, C.height * 1.05, camAgl);
      target = smooth(0, C.fade, depth) * (1 - smooth(6000, 8000, depth)) * side * top * k;
      wall = (depth < 0 ? 1 - smooth(0, 4000, -depth) : 1 - smooth(0, 1800, depth)) * side * k * (1 - 0.6 * smooth(C.height * 0.8, C.height * 1.6, camAgl));
      // the gale: ahead of the front (≤ 600 m) and inside
      const g = Math.max(target, (1 - smooth(0, 600, -depth)) * side * k) * 16;
      gust.set(this.dx * g, 0, this.dz * g);
      if (!this.hitToast && depth > 0 && side > 0.5) {
        this.hitToast = true;
        ctx.events.emit('toast', { text: '🌪️ The haboob hits: everything goes ochre', ms: 2600 });
        (ctx.cameraRig as { blastShake?(t: number, d: number, f: number): void }).blastShake?.(0.35, 2.2, 0);
      }
      if (this.travelled > life) this.stop();
    }
    // smoothed takeover (τ ≈ 0.6 s)
    this.inside += (target - this.inside) * Math.min(1, dt / 0.6 + 0.02);
    if (this.inside < 0.002 && target === 0) this.inside = 0;
    this.wall += (wall - this.wall) * Math.min(1, dt / 0.3 + 0.02);
    if (this.wall < 0.002 && wall === 0) this.wall = 0;
    this.applyFog();
  }

  private applyFog(): void {
    const env = this.ctx.env;
    const w = this.inside;
    if (w > 0.01) {
      if (!this.sky) this.sky = env.pushSkyOverride?.('desert.haboob', w, 0.9) ?? null;
      else env.setSkyOverrideWeight?.(this.sky, w);
      env.setParticleOverride?.({ kind: 'dust', density: 1, color: 0xc89060 }, Math.min(1, w * 1.2));
      this.particles = true;
    } else {
      if (this.sky) {
        env.releaseSkyOverride?.(this.sky, 2);
        this.sky = null;
      }
      if (this.particles) {
        env.setParticleOverride?.(null);
        this.particles = false;
      }
    }
  }

  dispose(): void {
    this.inside = 0;
    this.applyFog();
    if (this.mesh) {
      this.mesh.removeFromParent();
      this.mesh.geometry.dispose();
      this.mesh = null;
    }
    this.mat?.dispose();
    this.mat = null;
  }
}

function smooth(a: number, b: number, v: number): number {
  const t = v <= a ? 0 : v >= b ? 1 : (v - a) / (b - a);
  return t * t * (3 - 2 * t);
}

/** Ground under a LOCAL point (the loaded terrain; a cheap call). */
function groundOf(ctx: GameContext, x: number, z: number): number {
  try {
    return ctx.terrain?.heightAt(x, z) ?? 0;
  } catch {
    return 0;
  }
}

