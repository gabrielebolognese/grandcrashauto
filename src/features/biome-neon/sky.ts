import * as THREE from 'three';
import { CONFIG } from '../../config';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { BIOMES } from '../../terrain/biomes/registry';
import { neonDistrictAt, newNeonDistrict } from '../../terrain/neon/districts';
import type { Palette } from '../../world/env/atmosphere';
import { SKY_UNIFORMS } from '../../world/env/shaders';
import { NEON_CFG } from './config';

/**
 * B23 · The neon realm's perpetual night — a thin adapter until W07 lands (TODO(W07): its `neon` sky preset, driven
 * by the biome's `sky: { preset: 'neon' }`, replaces this file; `stepAside()` switches it off as soon as env exposes
 * W07's `pushSkyOverride`). It edits env's palette through the T4 hook in Environment.updateSky (after the weather and
 * biome blend, before env writes the sun, hemi, fog, sky uniforms, nightFactor and the PMREM key), so EVERYTHING sees
 * night: glow materials, windows, headlights, the reflections. Numbers = W07's neon preset (B23's sky data): ink-violet
 * zenith, hot-pink horizon band, orange glow toward the retro sun, violet key light, stars, night 1, district tint
 * of horizon / glow / fog / clouds from `neonDistrictAt`. Plus the striped retro sun (one additive billboard,
 * world-up aligned, rising out of the haze as the realm fades in). Weight = the neon-sky biomes in the camera's
 * INSTANT mix, sharpened (smoothstep 0.38..0.62) and smoothed (τ `skyTau`): a border crossing at 300 km/h turns
 * the day off in ~2 s; a teleport fades in ~1.5 s.
 */

const lin = (hex: number) => new THREE.Color(hex);
const lum = (x: THREE.Color) => 0.2126 * x.r + 0.7152 * x.g + 0.0722 * x.b;
const SKY = {
  zenith: lin(0x05030e),
  skyMid: lin(0x1a0830),
  horizon: lin(0xff3aa0),
  glow: lin(0xffb03a),
  fog: lin(0x2a0a3a),
  ground: lin(0x0b0518),
  hemiSky: lin(0x7a4dff),
  hemiGround: lin(0x1d0a3a),
  cloudLit: lin(0xff6ad5),
  cloudShade: lin(0x2a0b4f),
  waterDeep: lin(0x0a0326),
  waterMid: lin(0x1a0846),
  waterShallow: lin(0x3a1a7a),
  sunColor: lin(0x6a4aff),
};
const NUM = {
  glowStrength: 1.2,
  sunIntensity: 0.55,
  sunDisk: 0,
  hemiIntensity: 0.75,
  envIntensity: 0.85,
  exposure: 1.12,
  bloomStrength: 0.95,
  bloomThreshold: 0.8,
  stars: 1,
  night: 1,
};

const SUN_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv * 2.0 - 1.0;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;
const SUN_FRAG = /* glsl */ `
uniform float uAlpha;
uniform float uTime;
uniform float uBeat;
uniform vec3 uTop;
uniform vec3 uBottom;
varying vec2 vUv;
void main() {
  vec2 p = vUv * 1.6; // the quad spans ±1.6 disc radii (halo room)
  float r = length(p);
  float aa = fwidth(r) * 1.5;
  float disc = 1.0 - smoothstep(1.0 - aa, 1.0, r);
  // synthwave cuts: horizontal gaps from just above the middle, wider toward the bottom, drifting down
  float t = clamp((0.3 - p.y) / 1.3, 0.0, 1.0);
  float s = fract((p.y + uTime * 0.035) * 3.6);
  float cut = (1.0 - smoothstep(t * 0.55 - 0.03, t * 0.55, s)) * step(0.001, t);
  disc *= 1.0 - cut;
  vec3 col = mix(uBottom, uTop, smoothstep(-0.95, 0.9, p.y));
  float halo = exp(-max(r - 1.0, 0.0) * 3.2) * smoothstep(1.6, 1.05, r) * (1.0 - disc);
  vec3 c = col * disc * (2.2 + 0.35 * uBeat) + mix(uBottom, uTop, 0.35) * halo * (0.32 + 0.12 * uBeat);
  // premultiplied: the disc covers the sky, the halo adds
  gl_FragColor = vec4(c * uAlpha, disc * uAlpha);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const PLANET_FRAG = /* glsl */ `
uniform float uAlpha;
uniform float uTime;
varying vec2 vUv;
void main() {
  vec2 p = vUv * 2.4; // the quad spans ±2.4 planet radii (the rings)
  float r = length(p);
  float aa = fwidth(r) * 1.5;
  float disc = 1.0 - smoothstep(1.0 - aa, 1.0, r);
  // tilted ring plane: an ellipse annulus with fine bands
  float ang = -0.38;
  vec2 pr = vec2(cos(ang) * p.x - sin(ang) * p.y, sin(ang) * p.x + cos(ang) * p.y);
  float rq = length(vec2(pr.x, pr.y / 0.27));
  float ring = smoothstep(1.42, 1.5, rq) * (1.0 - smoothstep(2.12, 2.26, rq)) * (0.55 + 0.45 * sin(rq * 21.0)) * (1.0 - 0.6 * smoothstep(1.8, 1.86, rq) * (1.0 - smoothstep(1.9, 1.96, rq)));
  vec3 ringCol = vec3(1.0, 0.62, 0.95);
  // the body: lit from the retro sun's side (below), banded, a hot rim
  vec3 n = vec3(p, sqrt(max(0.0, 1.0 - r * r)));
  float lit = clamp(dot(n, normalize(vec3(-0.25, -0.62, 0.74))), 0.0, 1.0);
  float bands = 0.82 + 0.18 * sin(p.y * 13.0 + 1.7 * sin(p.x * 3.0 + uTime * 0.02));
  vec3 body = mix(vec3(0.09, 0.01, 0.16), vec3(1.0, 0.22, 0.78), lit) * bands;
  vec3 c = vec3(0.0);
  float a = 0.0;
  float rb = ring * step(0.0, pr.y) * (1.0 - disc);
  c += ringCol * rb * 0.9;
  a = max(a, rb * 0.85);
  c = mix(c, body, disc);
  a = max(a, disc);
  float rf = ring * step(pr.y, 0.0) * (0.35 + 0.65 * smoothstep(0.0, 0.25, -pr.y + 0.02));
  c = mix(c, ringCol * (0.6 + 0.6 * lit), rf * 0.85);
  a = max(a, rf * 0.85);
  float halo = exp(-max(r - 1.0, 0.0) * 8.0) * (1.0 - disc) * 0.55;
  c += vec3(1.0, 0.3, 0.9) * (smoothstep(0.72, 1.0, r) * disc * 0.5 + halo);
  gl_FragColor = vec4(c * 1.6 * uAlpha, a * uAlpha);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

export class NeonSky {
  /** Smoothed realm sky weight 0..1 (1 = full neon night). */
  weight = 0;
  /** Instant target (after the sharpening). */
  target = 0;
  /** Camera district (smoothed tint, linear). */
  readonly tint = new THREE.Color(0xff2fa0);
  district = 0;
  /** Distance from the camera to its district's border (m). */
  districtEdge = 0;
  private readonly sun: THREE.Mesh;
  private readonly sunMat: THREE.ShaderMaterial;
  private readonly planet: THREE.Mesh;
  private readonly planetMat: THREE.ShaderMaterial;
  private readonly isNeon: boolean[];
  private readonly D = newNeonDistrict();
  private readonly tmp = new THREE.Color();
  private readonly tmp2 = new THREE.Color();
  private readonly dir = new THREE.Vector3();
  private readonly v = new THREE.Vector3();
  private installed = false;
  private aside = false;
  private readonly hookFn = (p: Palette, realDt: number) => this.apply(p, realDt);
  private readonly rainFn = (c: THREE.Color) => this.rain(c);

  constructor(private readonly ctx: GameContext) {
    this.isNeon = BIOMES.map((d) => (d.sky as { preset?: string } | undefined)?.preset === 'neon');
    this.sunMat = new THREE.ShaderMaterial({
      name: 'neon.retroSun',
      uniforms: {
        uAlpha: { value: 0 },
        uTime: { value: 0 },
        uBeat: { value: 0 },
        uTop: { value: new THREE.Color(0xffe84a) },
        uBottom: { value: new THREE.Color(0xff2fd0) },
      },
      vertexShader: SUN_VERT,
      fragmentShader: SUN_FRAG,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: THREE.CustomBlending,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      fog: false,
    });
    this.sun = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.sunMat);
    this.sun.name = 'neon.retroSun';
    this.sun.frustumCulled = false;
    this.sun.visible = false;
    this.sun.userData.noOriginShift = true;
    this.sun.userData.perfOwner = 'neon';
    // W07's extra: a ringed magenta planet high in the north
    this.planetMat = new THREE.ShaderMaterial({
      name: 'neon.planet',
      uniforms: { uAlpha: { value: 0 }, uTime: { value: 0 } },
      vertexShader: SUN_VERT,
      fragmentShader: PLANET_FRAG,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: THREE.CustomBlending,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      fog: false,
    });
    this.planet = new THREE.Mesh(this.sun.geometry, this.planetMat);
    this.planet.name = 'neon.planet';
    this.planet.frustumCulled = false;
    this.planet.visible = false;
    this.planet.userData.noOriginShift = true;
    this.planet.userData.perfOwner = 'neon';
  }

  init(): void {
    this.ctx.engine.scene.add(this.sun, this.planet);
    // Z02: compiled behind the loading bar, not at the first border crossing
    warmMaterials(this.ctx, [{ material: this.sunMat }, { material: this.planetMat }]);
  }

  /** W07 landed: its preset owns the sky (this adapter goes quiet for good). */
  private stepAside(): boolean {
    if (this.aside) return true;
    const env = this.ctx.env as unknown as { pushSkyOverride?: unknown; skyHook?: unknown };
    if (typeof env.pushSkyOverride === 'function' || !('skyHook' in env)) {
      this.aside = true;
      this.uninstall();
      this.sun.visible = false;
      this.weight = 0;
    }
    return this.aside;
  }

  private install(): void {
    if (this.installed) return;
    const env = this.ctx.env as unknown as { skyHook: ((p: Palette, dt: number) => void) | null };
    if (env.skyHook && env.skyHook !== this.hookFn) return; // someone else's override is running
    env.skyHook = this.hookFn;
    const e2 = this.ctx.env as unknown as { rainHook?: ((c: THREE.Color) => void) | null };
    if ('rainHook' in e2 && !e2.rainHook) e2.rainHook = this.rainFn;
    this.installed = true;
  }

  private uninstall(): void {
    if (!this.installed) return;
    const env = this.ctx.env as unknown as { skyHook: ((p: Palette, dt: number) => void) | null };
    if (env.skyHook === this.hookFn) env.skyHook = null;
    const e2 = this.ctx.env as unknown as { rainHook?: ((c: THREE.Color) => void) | null };
    if (e2.rainHook === this.rainFn) e2.rainHook = null;
    this.installed = false;
  }

  /** Neon-sky weight in the camera's instant biome mix (0..1). */
  private instantWeight(): number {
    const here = this.ctx.terrain?.biomeHere?.();
    if (!here) return 0;
    const m = here.mix;
    let w = 0;
    if (this.isNeon[m.a]) w += 1 - m.t - m.u;
    if (m.t > 0 && this.isNeon[m.b]) w += m.t;
    if (m.u > 0 && this.isNeon[m.c]) w += m.u;
    return w;
  }

  /** Per frame (after env's update): weight, district tint, the retro sun and the sky glow toward it. */
  update(realDt: number, time: number, beat: number): void {
    if (this.stepAside()) {
      this.followW07(realDt); // T3 hook (W07)
      return;
    }
    const mode = String(NEON_CFG.sky);
    const wi = mode === 'on' ? 1 : mode === 'off' ? 0 : this.instantWeight();
    const t = wi <= 0.38 ? 0 : wi >= 0.62 ? 1 : (wi - 0.38) / 0.24;
    this.target = t * t * (3 - 2 * t);
    const k = 1 - Math.exp(-Math.max(0, realDt) / Math.max(0.05, NEON_CFG.skyTau));
    this.weight += (this.target - this.weight) * k;
    if (this.weight < 0.0005 && this.target === 0) this.weight = 0;
    if (this.weight > 0) this.install();
    else this.uninstall();

    // district of the camera → smoothed tint
    const cam = this.ctx.engine.camera;
    const o = this.ctx.origin.offset;
    const d = neonDistrictAt(cam.position.x + o.x, cam.position.z + o.z, this.D, CONFIG.game.seed);
    this.district = d.index;
    this.districtEdge = d.edge;
    this.tmp.setRGB(d.r, d.g, d.b, THREE.SRGBColorSpace);
    this.tint.lerp(this.tmp, 1 - Math.exp(-Math.max(0, realDt) / 1.2));

    // the retro sun: rises out of the horizon haze as the realm fades in
    const w = this.weight;
    const sun = this.sun;
    sun.visible = w > 0.01;
    this.planet.visible = sun.visible;
    if (!sun.visible) return;
    const az = THREE.MathUtils.degToRad(NEON_CFG.sunBearing);
    const el = THREE.MathUtils.degToRad(NEON_CFG.sunElevation - 11 * (1 - Math.min(1, w * 1.25)));
    // bearing 0 = north = −Z, 90 = east = +X
    this.dir.set(Math.sin(az) * Math.cos(el), Math.sin(el), -Math.cos(az) * Math.cos(el));
    const dist = cam.far * 0.88;
    sun.position.copy(cam.position).addScaledVector(this.dir, dist);
    sun.lookAt(cam.position);
    const half = 1.6 * dist * Math.tan(THREE.MathUtils.degToRad(NEON_CFG.sunRadius));
    sun.scale.set(half, half, 1);
    sun.updateMatrixWorld();
    // the planet: 7° wide, bearing 20°, 38° up
    {
      const pa = THREE.MathUtils.degToRad(20);
      const pe = THREE.MathUtils.degToRad(38);
      this.v.set(Math.sin(pa) * Math.cos(pe), Math.sin(pe), -Math.cos(pa) * Math.cos(pe));
      const pd = cam.far * 0.87;
      const pl = this.planet;
      pl.position.copy(cam.position).addScaledVector(this.v, pd);
      pl.lookAt(cam.position);
      const ph = 2.4 * pd * Math.tan(THREE.MathUtils.degToRad(3.5));
      pl.scale.set(ph, ph, 1);
      this.planetMat.uniforms.uAlpha.value = Math.min(1, w * 1.1);
      this.planetMat.uniforms.uTime.value = time;
    }
    const U = this.sunMat.uniforms;
    U.uAlpha.value = Math.min(1, w * 1.15);
    U.uTime.value = time;
    U.uBeat.value = beat;
    // the sky's glow follows the retro sun (env wrote the true sun this frame; it rewrites it next frame)
    const sk = SKY_UNIFORMS.uSkySun.value;
    this.v.set(Math.sin(az), Math.max(0.02, Math.sin(THREE.MathUtils.degToRad(NEON_CFG.sunElevation))), -Math.cos(az)).normalize();
    sk.lerp(this.v, Math.min(1, w * 1.2)).normalize();
  }

  // T3 hook (W07): W07's `neon` preset owns the sky now (retro sun, planet, palette, district rain); the realm (beat,
  // trails, fences, motes, drops: realm.ts) keeps reading `weight` / `district`, so mirror W07's neon weight here.
  private followW07(realDt: number): void {
    const env = this.ctx.env as unknown as { sky?: { weights?: Record<string, number> } };
    this.weight = env.sky?.weights?.neon ?? 0;
    this.target = this.weight;
    const cam = this.ctx.engine.camera;
    const o = this.ctx.origin.offset;
    const d = neonDistrictAt(cam.position.x + o.x, cam.position.z + o.z, this.D, CONFIG.game.seed);
    this.district = d.index;
    this.districtEdge = d.edge;
    this.tmp.setRGB(d.r, d.g, d.b, THREE.SRGBColorSpace);
    this.tint.lerp(this.tmp, 1 - Math.exp(-Math.max(0, realDt) / 1.2));
  }

  /** Env rain hook: glowing streaks in the district colour. */
  private rain(c: THREE.Color): void {
    const w = this.weight;
    if (w <= 0.001 || this.aside) return;
    c.lerp(this.tmp.copy(this.tint).multiplyScalar(2.2), w);
  }

  /** Env palette hook (inside env.updateSky): blend toward the neon night by the realm weight. */
  private apply(p: Palette, _realDt: number): void {
    const w = this.weight;
    if (w <= 0.0005 || this.aside) return;
    const tint = this.tint;
    const c = this.tmp2;
    // district tint WITHOUT mud: a linear lerp between two saturated hues (pink → green) reads olive, so the
    // horizon / clouds take the district hue itself at the base colour's luminance, the rest only a touch of it
    const tl = Math.max(1e-3, lum(tint));
    p.zenith.lerp(SKY.zenith, w);
    p.skyMid.lerp(SKY.skyMid, w);
    p.horizon.lerp(c.copy(tint).multiplyScalar(lum(SKY.horizon) / tl).lerp(SKY.horizon, 0.3), w);
    p.glow.lerp(c.copy(SKY.glow).lerp(tint, 0.18), w);
    p.fog.lerp(c.copy(tint).multiplyScalar(lum(SKY.fog) / tl).lerp(SKY.fog, 0.55), w);
    p.ground.lerp(SKY.ground, w);
    p.hemiSky.lerp(c.copy(SKY.hemiSky).lerp(tint, 0.15), w);
    p.hemiGround.lerp(SKY.hemiGround, w);
    p.cloudLit.lerp(c.copy(tint).multiplyScalar(lum(SKY.cloudLit) / tl).lerp(SKY.cloudLit, 0.35), w);
    p.cloudShade.lerp(SKY.cloudShade, w);
    p.waterDeep.lerp(SKY.waterDeep, w);
    p.waterMid.lerp(SKY.waterMid, w);
    p.waterShallow.lerp(c.copy(SKY.waterShallow).lerp(tint, 0.3), w);
    p.sunColor.lerp(SKY.sunColor, w);
    p.glowStrength += (NUM.glowStrength - p.glowStrength) * w;
    p.sunIntensity += (NUM.sunIntensity - p.sunIntensity) * w;
    p.sunDisk += (NUM.sunDisk - p.sunDisk) * w;
    p.hemiIntensity += (NUM.hemiIntensity - p.hemiIntensity) * w;
    p.envIntensity += (NUM.envIntensity - p.envIntensity) * w;
    p.exposure += (NUM.exposure - p.exposure) * w;
    p.bloomStrength += (NUM.bloomStrength - p.bloomStrength) * w;
    p.bloomThreshold += (NUM.bloomThreshold - p.bloomThreshold) * w;
    p.stars += (NUM.stars - p.stars) * w;
    p.night += (NUM.night - p.night) * w;
  }

  dispose(): void {
    this.uninstall();
    this.sun.removeFromParent();
    this.planet.removeFromParent();
    this.sun.geometry.dispose();
    this.sunMat.dispose();
    this.planetMat.dispose();
  }
}
