import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { NEON_UNIFORMS } from '../../terrain/neon/shader';

/**
 * Shared GLSL + uniform objects for every environment material (sky, ocean, clouds, scenery).
 * The same uniform OBJECTS are referenced by all materials, so the Environment updates them once per frame.
 * Note: GLOBAL uSunDir is the LIGHT direction (sun by day, moon by night); uSkySun is the true sun (sky glow).
 */

export const SKY_UNIFORMS = {
  uZenith: { value: new THREE.Color() },
  uSkyMid: { value: new THREE.Color() },
  uHorizon: { value: new THREE.Color() },
  uSkyGround: { value: new THREE.Color() },
  uGlow: { value: new THREE.Color() },
  uGlowStrength: { value: 0.5 },
  uSkySun: { value: new THREE.Vector3(0, 1, 0) },
  uMoonDir: { value: new THREE.Vector3(0, 1, 0) },
  uSunDisk: { value: 20 },
  uSunSize: { value: 1 },
  uMoon: { value: 0 },
  uStars: { value: 0 },
  uMilky: { value: 0 },
  /** 0..1 cloud cover (sky deck). */
  uCover: { value: 0 },
  uCloudOff: { value: new THREE.Vector2() },
  uCloudTex: { value: null as THREE.Texture | null },
  uCloudLit: { value: new THREE.Color(1, 1, 1) },
  uCloudShade: { value: new THREE.Color(0.6, 0.6, 0.75) },
  /** 0..1 — camera inside a cloud: everything turns to fog colour. */
  uWhiteout: { value: 0 },
  /** F17: 0..1 the camera is above the sea of clouds (CloudDeck): the dome's weather deck fades (the slab is the floor). */
  uDeckHide: { value: 0 },
  // ── F16 · sky spectacle (src/world/env/spectacle writes them; 0 = off, uniform-gated branches) ──
  /** Aurora curtains (already × night), storm mode 0..1, ray detail (octaves 1..3). */
  uAurora: { value: 0 },
  uAuroraStorm: { value: 0 },
  uAuroraDetail: { value: 2 },
  /** Solar eclipse: coverage 0..1, the moon disc's direction, corona 0..1, diamond ring 0..1 (+ its bead direction). */
  uEclipse: { value: 0 },
  uEclipseDir: { value: new THREE.Vector3(0, 1, 0) },
  uCorona: { value: 0 },
  uDiamond: { value: 0 },
  /** The moon's shadow sweeping over the dome: xyz = where the darkness comes from, w = 0..1 how far it has come. */
  uEclipseSweep: { value: new THREE.Vector4(1, 0, 0, 0) },
  /** Moon colour multiplier (lunar eclipse: copper). */
  uMoonTint: { value: new THREE.Color(1, 1, 1) },
  /** Medium-quality god-ray fan in the sky (0..1). */
  uRays: { value: 0 },
  /** The great comet: weight 0..1, head direction, tail direction (unit, tangent at the head). */
  uComet: { value: 0 },
  uCometDir: { value: new THREE.Vector3(0.3, 0.4, -0.86).normalize() },
  uCometTail: { value: new THREE.Vector3(0, 1, 0) },
  /** Sun radiance (colour × intensity, linear) — for env materials doing their own lighting. */
  uSunLight: { value: new THREE.Color(3, 3, 3) },
  /** Ambient irradiance (hemisphere sky colour × intensity). */
  uAmbient: { value: new THREE.Color(1, 1, 1) },
  uAmbientGround: { value: new THREE.Color(0.5, 0.5, 0.6) },
  // ── W07 · biome sky extras (src/world/env/skyOverride.ts writes them; 0 = off, uniform-gated branches) ──
  /** Retro synthwave sun + neon horizon band weight. */
  uOvNeon: { value: 0 },
  /** Ringed planet weight. */
  uOvPlanet: { value: 0 },
  /** Ash deck weight (volcanic). */
  uOvAsh: { value: 0 },
  /** Aurora curtains (× night). F16 upgrades them. */
  uOvAurora: { value: 0 },
  /** Cumulonimbus anvil silhouettes on the horizon (storm), lit by the flashes. */
  uOvAnvil: { value: 0 },
  /** Square-ish stars (B23) 0..1. */
  uStarSquare: { value: 0 },
  /** T4 hook (B22): the pixel sky 0..1 (square sun / moon, 8 flat bands, cube clouds > 0.5, stepped bolts). */
  uPixelSky: { value: 0 },
  uRetroSunDir: { value: new THREE.Vector3(0, 0.05, 1).normalize() },
  uPlanetDir: { value: new THREE.Vector3(0.2, 0.6, -0.8).normalize() },
  /** Where the planet is lit from (the retro sun, else the preset light). */
  uPlanetLight: { value: new THREE.Vector3(0, 0.05, 1).normalize() },
  /** x = retro sun radius, y = planet radius (radians). */
  uOvSizes: { value: new THREE.Vector2(0.122, 0.061) },
  uOvSunTop: { value: new THREE.Color(1, 0.8, 0.07) },
  uOvSunBottom: { value: new THREE.Color(1, 0.03, 0.63) },
  /** Neon horizon band colour (the mixed horizon). */
  uOvTint: { value: new THREE.Color() },
  /** Underglow (lava-lit cloud bases, horizon glow): colour × strength. */
  uOvTint2: { value: new THREE.Color(0, 0, 0) },
  /** Colour of the current sky flash (lightning blue-white; `env.addFlash` colours: blasts, bolides). */
  uFlashTint: { value: new THREE.Color(0.75, 0.8, 1.0) },
  /** B23's realm beat (the SAME uniform object as NEON_UNIFORMS.uNeonBeat): the retro sun throbs with it. */
  uOvBeat: NEON_UNIFORMS.uNeonBeat,
};

/** Uniforms every env material gets (globals + sky). Spread into a material's uniforms (keeps object identity). */
export function envUniforms(): Record<string, THREE.IUniform> {
  return {
    uTime: GLOBAL_UNIFORMS.uTime,
    uNight: GLOBAL_UNIFORMS.uNight,
    uSunDir: GLOBAL_UNIFORMS.uSunDir,
    uSunColor: GLOBAL_UNIFORMS.uSunColor,
    uFogColor: GLOBAL_UNIFORMS.uFogColor,
    uFogNear: GLOBAL_UNIFORMS.uFogNear,
    uFogFar: GLOBAL_UNIFORMS.uFogFar,
    uOrigin: GLOBAL_UNIFORMS.uOrigin,
    uWind: GLOBAL_UNIFORMS.uWind,
    uLightning: GLOBAL_UNIFORMS.uLightning,
    uFogDensity: GLOBAL_UNIFORMS.uFogDensity,
    ...SKY_UNIFORMS,
  };
}

export const GLSL_ENV_PARS = /* glsl */ `
uniform float uTime;
uniform float uNight;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uFogColor;
uniform float uFogNear;
uniform float uFogFar;
uniform vec3 uOrigin;
uniform vec3 uWind;
uniform float uLightning;
uniform float uFogDensity;
uniform vec3 uZenith;
uniform vec3 uSkyMid;
uniform vec3 uHorizon;
uniform vec3 uSkyGround;
uniform vec3 uGlow;
uniform float uGlowStrength;
uniform vec3 uSkySun;
uniform vec3 uMoonDir;
uniform float uSunDisk;
uniform float uSunSize;
uniform float uMoon;
uniform float uStars;
uniform float uMilky;
uniform float uCover;
uniform vec2 uCloudOff;
uniform sampler2D uCloudTex;
uniform vec3 uCloudLit;
uniform vec3 uCloudShade;
uniform float uWhiteout;
uniform float uDeckHide;
uniform float uAurora;
uniform float uAuroraStorm;
uniform float uAuroraDetail;
uniform float uEclipse;
uniform vec3 uEclipseDir;
uniform float uCorona;
uniform float uDiamond;
uniform vec4 uEclipseSweep;
uniform vec3 uMoonTint;
uniform float uRays;
uniform float uComet;
uniform vec3 uCometDir;
uniform vec3 uCometTail;
uniform vec3 uSunLight;
uniform vec3 uAmbient;
uniform vec3 uAmbientGround;
uniform float uOvNeon;
uniform float uOvPlanet;
uniform float uOvAsh;
uniform float uOvAurora;
uniform float uOvAnvil;
uniform float uStarSquare;
uniform float uPixelSky; // T4 hook (B22)
uniform vec3 uRetroSunDir;
uniform vec3 uPlanetDir;
uniform vec3 uPlanetLight;
uniform vec2 uOvSizes;
uniform vec3 uOvSunTop;
uniform vec3 uOvSunBottom;
uniform vec3 uOvTint;
uniform vec3 uOvTint2;
uniform vec3 uFlashTint;
uniform float uOvBeat;

float envHash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
float envHash13(vec3 p3) {
  p3 = fract(p3 * 0.1031);
  p3 += dot(p3, p3.zyx + 31.32);
  return fract((p3.x + p3.y) * p3.z);
}

// Clear-sky radiance (linear HDR) in a direction, without sun disk / moon / stars / cloud deck.
// Below the horizon it stays at the horizon haze colour (seamless with sea haze and fog).
vec3 skyColor(vec3 dir) {
  float h = dir.y;
  float hp = max(h, 0.0);
  vec3 col = mix(uHorizon, uSkyMid, smoothstep(0.0, 0.28, pow(hp, 0.85)));
  col = mix(col, uZenith, smoothstep(0.18, 1.0, hp));
  float sd = max(dot(normalize(vec3(dir.x, hp, dir.z)), uSkySun), 0.0);
  float band = exp(-hp * 4.0);
  col += uGlow * uGlowStrength * (0.6 * pow(sd, 4.0) * band + 0.3 * pow(sd, 20.0) + 0.5 * pow(sd, 180.0));
  return col;
}

// Cloud deck (weather): density 0..1 and its colour. Cheap: two taps of a tileable noise texture.
float cloudDeck(vec3 dir, out vec3 deckCol) {
  float hp = max(dir.y, 0.0);
  vec2 uv = dir.xz / (hp + 0.09) * 0.22 + uCloudOff;
  float n = textureLod(uCloudTex, uv, 0.0).b * 0.62 + textureLod(uCloudTex, uv * 2.9 + 0.37, 0.0).b * 0.38;
  float th = 1.0 - uCover * 1.05;
  float c = smoothstep(th, th + 0.32, n);
  c = mix(c, 1.0, smoothstep(0.72, 0.98, uCover));
  float sd = max(dot(dir, uSkySun), 0.0);
  float dens = smoothstep(0.35, 1.0, n) * uCover;
  deckCol = mix(uCloudLit, uCloudShade, 0.35 + 0.5 * dens);
  deckCol += uGlow * uGlowStrength * pow(sd, 6.0) * (1.0 - dens) * 0.6;
  deckCol += uFlashTint * uLightning * 1.1 * (0.4 + n);
  if (uOvAsh > 0.001) {
    // W07 ash deck: dark brown-grey, lit from below by the lava glow toward the horizon
    deckCol = mix(deckCol, vec3(0.042, 0.023, 0.018), uOvAsh * 0.55);
    deckCol += uOvTint2 * (0.35 + 0.65 * (1.0 - smoothstep(0.0, 0.5, hp))) * (0.5 + 0.5 * dens);
  }
  return c * smoothstep(-0.02, 0.12, dir.y) * (1.0 - uDeckHide);
}

// ── W07 · biome sky extras: sky dome, its env-map capture and the ocean's reflection all call skyExtras() ──
// Frame around a sky direction d: right (horizontal) and up, for small-angle disc coordinates.
vec3 ovRight(vec3 d) {
  return normalize(vec3(-d.z, 0.0, d.x) + vec3(1e-5, 0.0, 0.0));
}

// The striped synthwave sun sitting on the horizon (px = angular pixel size, radians).
vec3 ovRetroSun(vec3 dir, vec3 col, float px) {
  vec3 d = uRetroSunDir;
  if (dot(dir, d) < 0.8) return col;
  vec3 rt = ovRight(d);
  vec3 up = cross(rt, d);
  float R = uOvSizes.x;
  vec2 p = vec2(dot(dir, rt), dot(dir, up)) / R;
  float r = length(p);
  if (r > 2.6) return col;
  float aa = max(px / R, 0.004) * 1.5;
  float disc = 1.0 - smoothstep(1.0 - aa, 1.0, r);
  // 7 cut stripes from just above the middle, wider toward the bottom, drifting down
  float t = clamp((0.25 - p.y) / 1.25, 0.0, 1.0);
  float s = fract((p.y + uTime * 0.035) * 5.6);
  float duty = t * 0.55;
  float cut = (1.0 - smoothstep(duty - aa * 5.6, duty, s)) * step(0.001, t);
  disc *= 1.0 - cut;
  vec3 sc = mix(uOvSunBottom, uOvSunTop, smoothstep(-0.95, 0.9, p.y));
  float halo = exp(-max(r - 1.0, 0.0) * 3.2) * (1.0 - smoothstep(1.05, 2.6, r)) * (1.0 - disc);
  float vis = uOvNeon * smoothstep(-0.035, 0.02, dir.y); // the haze eats its lower edge
  float beat = min(uOvBeat, 2.5);
  col = mix(col, sc * (2.2 + 0.45 * beat), disc * vis);
  return col + mix(uOvSunBottom, uOvSunTop, 0.35) * halo * (0.32 + 0.16 * beat) * vis;
}

// A ringed magenta planet: banded body with a terminator, a tilted banded ring in front of / behind it.
vec3 ovPlanet(vec3 dir, vec3 col, float px) {
  vec3 d = uPlanetDir;
  if (dot(dir, d) < 0.8) return col;
  vec3 rt = ovRight(d);
  vec3 up = cross(rt, d);
  float R = uOvSizes.y;
  vec2 p = vec2(dot(dir, rt), dot(dir, up)) / R;
  float r = length(p);
  if (r > 2.5) return col;
  float aa = max(px / R, 0.004) * 1.5;
  float disc = 1.0 - smoothstep(1.0 - aa, 1.0, r);
  float ang = -0.38;
  vec2 pr = vec2(cos(ang) * p.x - sin(ang) * p.y, sin(ang) * p.x + cos(ang) * p.y);
  float rq = length(vec2(pr.x, pr.y / 0.27));
  float ring = smoothstep(1.42, 1.5, rq) * (1.0 - smoothstep(2.12, 2.26, rq)) * (0.55 + 0.45 * sin(rq * 21.0))
    * (1.0 - 0.6 * smoothstep(1.8, 1.86, rq) * (1.0 - smoothstep(1.9, 1.96, rq)));
  vec3 n = vec3(p, sqrt(max(0.0, 1.0 - r * r)));
  vec3 Lf = vec3(dot(uPlanetLight, rt), dot(uPlanetLight, up), -dot(uPlanetLight, d));
  float lit = clamp(dot(n, normalize(Lf + vec3(0.0, 0.0, 1e-4))), 0.0, 1.0);
  float bands = 0.82 + 0.18 * sin(p.y * 13.0 + 1.7 * sin(p.x * 3.0 + uTime * 0.02));
  vec3 body = mix(vec3(0.09, 0.01, 0.16), vec3(1.0, 0.22, 0.78), lit) * bands * 1.6;
  vec3 ringCol = vec3(1.0, 0.62, 0.95) * 1.5;
  float w = uOvPlanet * smoothstep(-0.02, 0.03, dir.y);
  float rb = ring * step(0.0, pr.y) * (1.0 - disc);
  col = mix(col, ringCol * 0.9, rb * 0.85 * w);
  col = mix(col, body, disc * w);
  float rf = ring * step(pr.y, 0.0) * (0.35 + 0.65 * smoothstep(0.0, 0.25, -pr.y + 0.02));
  col = mix(col, ringCol * (0.6 + 0.6 * lit), rf * 0.85 * w);
  float halo = exp(-max(r - 1.0, 0.0) * 8.0) * (1.0 - disc) * 0.55;
  return col + vec3(1.0, 0.3, 0.9) * (smoothstep(0.72, 1.0, r) * disc * 0.5 + halo) * w;
}

// F16 aurora curtains (W07's weight or F16's): curtain centre line e0(φ) = 28° + 10°·n1, folds φ' = φ + 0.25·n2,
// vertical rays pow(n3(φ'·60), 3), sharp bottom hem, soft top 15–25°, green → magenta above; storm ×2.5, faster,
// two bands over ~70 % of the sky. u = φ / 2π with integer frequencies: seamless around the horizon.
float auroraBand(float u, float el, float t, float off, float storm) {
  float n1 = textureLod(uCloudTex, vec2(u * 1.0 + t + off, 0.17 + off), 0.0).b;
  float n2 = textureLod(uCloudTex, vec2(u * 4.0 - t * 4.0 + off, 0.53), 0.0).b;
  float uf = u + 0.04 * (n2 * 2.0 - 1.0);
  float e0 = radians(28.0 + 10.0 * (n1 * 2.0 - 1.0)) + off * 0.9;
  float above = el - e0;
  float hem = smoothstep(-0.012, 0.004, above);
  float H = radians(15.0 + 10.0 * n2);
  float body = hem * exp(-max(above, 0.0) / H);
  float r3 = textureLod(uCloudTex, vec2(uf * 60.0, 0.71 + t * 30.0), 0.0).b;
  float rays = pow(r3, 3.0) * 2.2;
  if (uAuroraDetail > 1.5) rays += pow(textureLod(uCloudTex, vec2(uf * 140.0, 0.31 - t * 50.0), 0.0).b, 4.0) * 1.4;
  float patchy = smoothstep(0.42 - 0.35 * storm, 0.68 - 0.2 * storm, textureLod(uCloudTex, vec2(u * 2.0 + t * 0.5 + off, 0.91), 0.0).b);
  return body * (0.3 + rays) * patchy;
}
vec3 ovAurora(vec3 dir, vec3 col) {
  float A = max(uOvAurora, uAurora);
  float h = dir.y;
  if (h < 0.02) return col;
  float el = asin(min(h, 1.0));
  float u = atan(dir.x, -dir.z) / 6.2831853;
  float storm = uAuroraStorm;
  float t = uTime * 0.0016 * (1.0 + 2.0 * storm);
  float c = auroraBand(u, el, t, 0.0, storm);
  if (storm > 0.01) c = max(c, auroraBand(u, el, t * 1.3, 0.27, storm) * storm);
  float e0 = radians(28.0);
  float above = el - e0;
  vec3 ac = mix(vec3(0.15, 1.0, 0.45), vec3(0.9, 0.2, 0.75), smoothstep(0.08, 0.4, above));
  ac = mix(ac, vec3(1.0, 0.25, 0.3), smoothstep(0.45, 0.8, above) * 0.5);
  return col + ac * c * A * (1.0 + 1.5 * storm) * smoothstep(0.02, 0.1, h);
}

// F16 the great comet: a bright head, a curved white-yellow dust tail and a straight blue ion tail (25–40°).
vec3 ovComet(vec3 dir, vec3 col) {
  vec3 hd = uCometDir;
  float cosA = dot(dir, hd);
  if (cosA < 0.8) return col;
  vec3 tl = normalize(uCometTail - hd * dot(uCometTail, hd));
  vec3 sd = cross(hd, tl);
  vec3 v = dir - hd * cosA;
  float s = dot(v, tl);
  float y = dot(v, sd);
  float r = length(v);
  float head = exp(-r * r / 0.000004) * 6.0 + exp(-r / 0.006) * 0.9;
  float L = 0.62;
  float dust = 0.0;
  float ion = 0.0;
  if (s > 0.0 && s < L) {
    float q = s / L;
    float yc = 0.09 * q * q;
    float w = 0.004 + 0.06 * q;
    dust = exp(-pow((y - yc) / w, 2.0)) * (1.0 - q) * (1.0 - q) * 0.9 * (0.8 + 0.2 * sin(s * 90.0));
    float wi = 0.0025 + 0.008 * q;
    ion = exp(-pow(y / wi, 2.0)) * (1.0 - q) * 0.75 * (0.7 + 0.3 * sin(s * 260.0 - uTime * 0.2));
  }
  vec3 cc = vec3(1.0, 0.95, 0.8) * (head + dust) + vec3(0.35, 0.6, 1.0) * ion;
  return col + cc * uComet * smoothstep(-0.01, 0.06, dir.y);
}

// F16 medium-quality god rays: a fan of light / shadow streaks from the sun through the deck's gaps (sky only).
vec3 ovRays(vec3 dir, vec3 col) {
  float sd = dot(dir, uSkySun);
  if (sd < 0.2 || uSkySun.y < -0.05) return col;
  vec3 rt = normalize(cross(uSkySun, vec3(0.0, 1.0, 0.0)) + vec3(1e-5, 0.0, 0.0));
  vec3 up = cross(rt, uSkySun);
  float ang = atan(dot(dir, up), dot(dir, rt)) / 6.2831853;
  float n = textureLod(uCloudTex, vec2(ang * 9.0 + uCloudOff.x * 0.3, 0.44), 0.0).b;
  float n2 = textureLod(uCloudTex, vec2(ang * 23.0 - uCloudOff.y * 0.2, 0.62), 0.0).b;
  float fan = smoothstep(0.35, 0.8, n * 0.65 + n2 * 0.35);
  float fall = pow(max(sd, 0.0), 6.0);
  return col + uGlow * uGlowStrength * fan * fall * uRays * 0.9;
}

// Cumulonimbus anvils on the horizon: dark towers with flat spreading tops, lit from inside by the flashes.
vec3 ovAnvils(vec3 dir, vec3 col) {
  float h = dir.y;
  if (h > 0.42 || h < -0.08) return col;
  float u = atan(dir.x, -dir.z) / 6.2831853;
  float n = textureLod(uCloudTex, vec2(u * 5.0, 0.37), 0.0).b;
  float cell = smoothstep(0.42, 0.62, n);
  float detail = textureLod(uCloudTex, vec2(u * 31.0, 0.81), 0.0).b;
  float top = (0.05 + 0.22 * cell) * (0.85 + 0.3 * detail);
  float plate = smoothstep(0.4, 0.58, textureLod(uCloudTex, vec2(u * 5.0 + 0.013, 0.37), 2.0).b);
  float pTop = 0.075 + 0.23 * plate;
  float inTower = cell * (1.0 - smoothstep(top - 0.012, top + 0.004, h));
  float inPlate = plate * smoothstep(pTop - 0.04, pTop - 0.022, h) * (1.0 - smoothstep(pTop - 0.004, pTop + 0.008, h));
  float a = clamp(max(inTower, inPlate), 0.0, 1.0) * smoothstep(-0.08, -0.02, h);
  vec3 dark = mix(vec3(0.012, 0.014, 0.02), uHorizon * 0.45, 0.35);
  dark += uFlashTint * uLightning * (0.25 + 0.75 * detail) * 0.9;
  return mix(col, dark, a * uOvAnvil);
}

// Everything above in one call (uniform branches: ~5 tests when every weight is 0). px = angular pixel size (rad).
vec3 skyExtras(vec3 dir, vec3 col, float px) {
  if (uOvAurora > 0.001 || uAurora > 0.001) col = ovAurora(dir, col);
  if (uComet > 0.001) col = ovComet(dir, col);
  if (uRays > 0.001) col = ovRays(dir, col);
  if (uEclipseSweep.w > 0.001) {
    // F16: the moon's shadow racing across the dome from one side
    float k = smoothstep(1.0 - 2.2 * uEclipseSweep.w, 1.15 - 2.2 * uEclipseSweep.w, dot(dir, uEclipseSweep.xyz));
    col *= 1.0 - 0.75 * k * uEclipseSweep.w;
  }
  if (uOvPlanet > 0.001) col = ovPlanet(dir, col, px);
  if (uOvNeon > 0.001) {
    col = ovRetroSun(dir, col, px);
    col += uOvTint * exp(-max(dir.y, 0.0) * 12.0) * uOvNeon * (0.35 + 0.2 * min(uOvBeat, 2.5)); // hot horizon band, on the beat
  }
  if (uOvTint2.r + uOvTint2.g + uOvTint2.b > 0.001) col += uOvTint2 * exp(-max(dir.y, 0.0) * 9.0) * 0.45; // lava glow
  if (uOvAnvil > 0.001) col = ovAnvils(dir, col);
  return col;
}

// Aerial perspective: blend toward the sky colour at the horizon in that direction.
vec3 envHaze(vec3 col, vec3 viewDir, float amount) {
  vec3 hz = skyColor(normalize(vec3(viewDir.x, max(viewDir.y, 0.0) * 0.35, viewDir.z)));
  hz = mix(hz, uFogColor, smoothstep(0.4, 1.0, uCover) * 0.7);
  col = mix(col, hz, clamp(amount, 0.0, 1.0));
  return mix(col, uFogColor, max(uWhiteout, uFogDensity * smoothstep(0.0, 0.5, amount)));
}
`;

/** Tone mapping + colour space for custom ShaderMaterials (no-ops when rendering into the post composer target). */
export const GLSL_OUTPUT = /* glsl */ `
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
`;
