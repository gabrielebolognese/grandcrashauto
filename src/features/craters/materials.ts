import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';

/**
 * D04 materials.
 *  - Marks (scorch, crater floors / walls / ejecta, molten cracks, glass, glitter, burn scars, lightning figures): ONE
 *    program for both decal buffers. Blend = src·1 + dst·srcAlpha: the shader outputs a premultiplied tint + glow in
 *    rgb and the fraction of the ground that SHOWS THROUGH in alpha, so one pass darkens (soot), tints (soil, dust)
 *    and glows (molten) while the ground keeps its own lighting, wetness and shadows.
 *  - Rims: a lit vertex-coloured MeshStandardMaterial (env-patched for wet / snow).
 *  - Ponds: rain water in the bowls (instanced discs, muddy, sky fresnel, sun glint, rain rings, hot glow).
 */

export const MARK_KIND = { scorch: 0, crater: 1, molten: 2, glass: 3, burnscar: 4, glitter: 5, lightning: 6, dirt: 7 } as const;

export const MARK_UNIFORMS = {
  uT: { value: 0 },
  uQ: { value: 1 },
  uCool: { value: 20 },
};

const MARK_VERT = /* glsl */ `
attribute vec2 aUv;
attribute vec4 aMark;
attribute vec4 aMark2;
attribute vec4 aMark3;
varying vec2 vUv;
varying vec4 vMark;
varying vec4 vMark2;
varying vec4 vMark3;
varying vec3 vN;
varying vec3 vWorld;
#include <fog_pars_vertex>
void main() {
  vUv = aUv;
  vMark = aMark;
  vMark2 = aMark2;
  vMark3 = aMark3;
  vN = normalize(mat3(modelMatrix) * normal);
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWorld = wp.xyz;
  vec4 mvPosition = viewMatrix * wp;
  gl_Position = projectionMatrix * mvPosition;
  if (aMark.x < -0.5) gl_Position = vec4(2.0, 2.0, 2.0, 1.0); // dead slot: outside the clip volume
  #include <fog_vertex>
}
`;

const NOISE = /* glsl */ `
float h12(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
float vn(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float a = h12(i), b = h12(i + vec2(1.0, 0.0)), c = h12(i + vec2(0.0, 1.0)), d = h12(i + vec2(1.0, 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}
float fbm(vec2 p) {
  float s = 0.5 * vn(p);
  p = p * 2.03 + 17.1;
  s += 0.25 * vn(p);
  p = p * 2.01 + 9.7;
  s += 0.125 * vn(p);
  return s / 0.875;
}
`;

const MARK_FRAG = /* glsl */ `
uniform float uT;
uniform float uQ;
uniform float uCool;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform float uNight;
varying vec2 vUv;
varying vec4 vMark;
varying vec4 vMark2;
varying vec4 vMark3;
varying vec3 vN;
varying vec3 vWorld;
#include <fog_pars_fragment>
${NOISE}
// distance to the nearest cell border (F2 − F1) and the cell's id
vec2 cells(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  float d1 = 8.0, d2 = 8.0, id = 0.0;
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      vec2 g = vec2(float(x), float(y));
      vec2 o = vec2(h12(i + g), h12(i + g + 31.7));
      vec2 r = g + o - f;
      float d = dot(r, r);
      if (d < d1) { d2 = d1; d1 = d; id = h12(i + g + 7.3); }
      else if (d < d2) d2 = d;
    }
  }
  return vec2(sqrt(d2) - sqrt(d1), id);
}
vec4 acc = vec4(0.0);
void over(vec3 c, float a) {
  a = clamp(a, 0.0, 1.0);
  acc.rgb = c * a + acc.rgb * (1.0 - a);
  acc.a = a + acc.a * (1.0 - a);
}
const vec3 SOOT = vec3(0.016, 0.014, 0.013);
const vec3 ASH = vec3(0.085, 0.08, 0.075);
const vec3 SOIL = vec3(0.2, 0.13, 0.075);
const vec3 DUST = vec3(0.4, 0.35, 0.28);
const vec3 GLASS = vec3(0.012, 0.03, 0.024);
const vec3 CRUST = vec3(0.028, 0.022, 0.02);
/** Shadowed ground: dark and cool (the game's shade is lavender-blue, never black). */
const vec3 SHADE = vec3(0.018, 0.02, 0.036);

void main() {
  float kind = vMark.x;
  float age = max(uT - vMark.y, 0.0);
  float life = vMark.z;
  float seed = vMark.w;
  float R = max(vMark2.x, 0.5);
  float flags = vMark2.z;
  float sinkAt = vMark2.w;
  float rho = length(vUv);
  float ang = atan(vUv.y, vUv.x);
  vec2 m = vUv * R;
  float fade = smoothstep(0.0, 0.35, age);
  if (life > 0.0) fade *= 1.0 - smoothstep(max(life - 20.0, life * 0.6), life, age);
  if (sinkAt > 0.0) fade *= 1.0 - smoothstep(sinkAt, sinkAt + 3.0, uT);
  vec3 N = normalize(vN);
  float lit = (1.0 - 0.85 * uNight) * (0.38 + 0.62 * max(dot(N, uSunDir), 0.0));
  float heat = vMark2.y * exp(-age / max(uCool, 1.0));
  vec3 glow = vec3(0.0);

  if (kind < 0.5) {
    // ── scorch: a soot star with ragged rays, grain, a scoured ash ring around the core
    float n = fbm(vUv * 2.6 + seed * 13.0);
    float nr = 7.0 + floor(seed * 6.0);
    float rays = pow(0.5 + 0.5 * sin(ang * nr + n * 5.0 + seed * 40.0), 2.5);
    float reach = 0.5 + 0.55 * rays + 0.3 * (n - 0.5);
    float core = 1.0 - smoothstep(0.12, reach, rho);
    float a = 0.95 * pow(clamp(core, 0.0, 1.0), 0.6) * (0.78 + 0.3 * vn(m * 1.7 + seed * 31.0));
    a *= 1.0 - smoothstep(1.05, 1.25, rho);
    over(SOOT * lit, a);
    over(ASH * lit, 0.3 * smoothstep(0.05, 0.22, rho) * (1.0 - smoothstep(0.22, 0.45, rho)) * n);
    glow += vec3(1.0, 0.3, 0.06) * step(0.986, h12(floor(m * 2.5) + seed)) * exp(-age / 6.0) * 2.5 * a;
  } else if (kind < 3.5 || kind > 6.5) {
    // ── craters (1 crater · 2 molten · 3 glass · 7 dirt): floor, wall foot AO, rim blanket, ejecta rays
    float cut = mod(flags, 2.0);                // bit 0: a real (terrain) bowl under it
    float paved = step(3.5, mod(flags, 8.0));   // bit 2: a street / plaza (broken asphalt slabs)
    float dirt = step(6.5, kind);
    float D = vMark3.x, rimU = vMark3.y, L = max(vMark3.z, 0.3);
    float n = fbm(vUv * 3.0 + seed * 7.0);
    float n2 = vn(m * 0.8 + seed * 19.0);
    // The bowl. A rim-mesh crater lies on flat ground, so its paraboloid (depth D, lip L, units of rc) is FAKED:
    // its normal shades the walls (the sun side dark, the far wall lit) and the sun shadow of the wall + rim is
    // solved analytically: a crescent that swings round with the time of day. Terrain cuts have the real slope
    // in N already: they only get the shadow.
    float inBowl = 1.0 - smoothstep(L - 0.05, L + 0.02, rho);
    vec3 Nb = N;
    if (cut < 0.5) {
      float g = 2.0 * D / (L * L);
      Nb = normalize(mix(N, normalize(vec3(-g * vUv.x, 1.0, -g * vUv.y)), inBowl));
    }
    float sunK = (1.0 - uNight) * smoothstep(0.01, 0.1, uSunDir.y);
    float flatL = 0.38 + 0.62 * max(dot(N, uSunDir), 0.0);
    float rel = (0.38 + 0.62 * max(dot(Nb, uSunDir), 0.0)) / flatL;
    float litB = lit * mix(1.0, rel, sunK);
    float sh = 0.0;
    float C = L + (1.0 - cut) * 0.15;           // the rim crest (rim meshes: 0.97 rc; cuts: the lip)
    vec2 s2 = uSunDir.xz;
    float sl = length(s2);
    if (sunK > 0.0 && sl > 1e-3 && rho < C) {
      vec2 sd = s2 / sl;
      float ps = dot(vUv, sd);
      float tc = -ps + sqrt(max(ps * ps - rho * rho + C * C, 0.0)); // run to the crest, toward the sun
      float z = rho < L ? -D * (1.0 - rho * rho / (L * L)) : rimU * (1.0 - cut) * clamp((rho - L) / 0.15, 0.0, 1.0);
      float clear = z + tc * uSunDir.y / sl - rimU;                   // the sun ray's height over the crest
      float w = max(0.3 / R, 0.006);
      sh = (1.0 - smoothstep(-w, w, clear)) * (1.0 - smoothstep(C - 0.06, C, rho)) * sunK;
    }
    float nr = 19.0 + floor(seed * 9.0);
    float sw = fbm(vec2(ang * 2.0, rho * 1.5) + seed * 3.0);
    float ray = pow(0.5 + 0.5 * sin(ang * nr + sw * 7.0), 7.0);
    float ej = ray * (1.0 - smoothstep(1.15, 2.2 - 0.45 * sw, rho)) * smoothstep(0.92, 1.2, rho);
    float blanket = (1.0 - smoothstep(1.0, 1.5 + 0.3 * n, rho)) * smoothstep(0.8, 0.98, rho);
    float floorM = 1.0 - smoothstep(0.78, 0.92, rho);
    float bowl = mix(0.5, 0.88, 1.0 - smoothstep(0.0, 0.82, rho));
    float ao = (1.0 - cut) * smoothstep(0.5, 0.8, rho) * (1.0 - smoothstep(0.8, 0.9, rho));
    vec3 floorC = mix(ASH, SOOT, 0.55 + 0.45 * n);
    // the sunlit far wall shows more of the ground through the soot
    float floorA = floorM * bowl * (0.85 + 0.25 * n2) * (1.0 - 0.35 * clamp(rel - 1.0, 0.0, 1.0) * sunK * (1.0 - cut));
    vec3 soilC = mix(SOIL, ASH, 0.3 + 0.45 * n2);
    if (dirt > 0.5) { floorC = DUST; floorA *= 0.5; soilC = mix(DUST, SOIL, 0.4 * n2); }
    over(floorC * litB, floorA);
    over(SOOT * litB, ao * 0.55 * (1.0 - dirt));
    over(soilC * lit, (blanket * (0.55 + 0.35 * n) + ej * 0.55) * mix(0.45, 0.8, cut));
    over(SOOT * lit, (1.0 - dirt) * ej * 0.5 * (1.0 - smoothstep(1.0, 1.9, rho)));
    float band = paved * (1.0 - cut) * smoothstep(0.5, 0.66, rho + 0.08 * n) * (1.0 - smoothstep(1.12, 1.32 + 0.2 * n, rho));
    if (band > 0.001) {
      // broken asphalt: slabs heaved up round the edge, each tilted its own way (catching or losing the sun),
      // black cracks between them, soil where a slab is gone
      float cs = clamp(0.11 * R, 0.45, 3.5);
      vec2 cl = cells(m / cs + seed * 13.0);
      vec3 pn = normalize(vec3(h12(vec2(cl.y, 1.7)) - 0.5, 1.1, h12(vec2(cl.y, 5.3)) - 0.5) + vec3(vUv.x, 0.0, vUv.y) * (0.45 / max(rho, 0.3)));
      float pr = (0.38 + 0.62 * max(dot(pn, uSunDir), 0.0)) / flatL;
      over(SHADE * lit, clamp(1.0 - pr, 0.0, 0.55) * band * (0.4 + 0.6 * sunK));
      glow += vec3(0.05, 0.05, 0.055) * clamp(pr - 1.0, 0.0, 0.8) * band * lit * sunK;
      over(SOOT * lit, (1.0 - smoothstep(0.0, 0.06, cl.x)) * band * 0.92);
      over(soilC * lit, step(0.8, cl.y) * band * smoothstep(0.6, 0.72, rho) * 0.9);
    }
    if (kind > 2.5 && kind < 3.5) {
      // glass: the fused floor of a nuke, dark green-black with a sun glint and a sky sheen
      float gm = 1.0 - smoothstep(0.42, 0.6, rho + 0.06 * n);
      vec3 gN = normalize(N + vec3(n - 0.5, 0.0, n2 - 0.5) * 0.12);
      vec3 V = normalize(cameraPosition - vWorld);
      vec3 H = normalize(V + uSunDir);
      float spec = pow(max(dot(gN, H), 0.0), 90.0) * 5.0 * (1.0 - uNight);
      float fr = pow(1.0 - max(dot(gN, V), 0.0), 5.0);
      over(GLASS * lit, gm * 0.95);
      glow += (uSunColor * spec + vec3(0.3, 0.42, 0.5) * fr * 0.45 * (1.0 - 0.8 * uNight)) * gm;
    }
    // the wall's shadow + the faked self-shading, over everything below (the ground keeps its own light)
    over(SHADE * lit, sh * 0.6);
    over(SHADE * lit, clamp(1.0 - rel, 0.0, 0.6) * inBowl * (1.0 - cut) * (1.0 - sh) * sunK);
    if (heat > 0.004) {
      // molten: a dark crust broken by glowing cracks, cooling over a minute (low quality: ridged noise)
      float hot = 1.0 - smoothstep(0.5, 0.95, rho + 0.1 * n);
      float edge;
      float id;
      if (uQ > 0.5) {
        vec2 c = cells(m * (7.0 / R) + seed * 11.0);
        edge = c.x;
        id = c.y;
      } else {
        edge = abs(fbm(m * (3.0 / R) + seed * 5.0) - 0.5) * 1.6;
        id = n2;
      }
      float crack = 1.0 - smoothstep(0.0, 0.04 + 0.16 * heat, edge);
      float pulse = 0.78 + 0.22 * sin(uT * (1.3 + id * 2.0) + id * 40.0);
      vec3 hotC = mix(vec3(1.0, 0.22, 0.03), vec3(1.0, 0.72, 0.3), clamp(heat, 0.0, 1.0));
      over(CRUST * lit, hot * 0.9 * min(1.0, heat * 6.0));
      glow += hotC * (crack * pulse * 6.0 * heat + heat * heat * 1.1) * hot;
    }
  } else if (kind < 4.5) {
    // ── burn scar (D05): wide blackened ground, ragged edge, ash speckles, dying embers
    float n = fbm(vUv * 2.2 + seed * 5.0);
    float edge = 0.78 + 0.4 * (n - 0.5);
    float a = (1.0 - smoothstep(edge - 0.28, edge, rho)) * 0.82 * (0.7 + 0.4 * vn(m * 1.3 + seed));
    over(mix(SOOT, ASH, n) * lit, a);
    glow += vec3(1.0, 0.3, 0.05) * step(0.984, h12(floor(m * 2.0) + seed)) * exp(-age / 12.0) * 3.0 * a;
  } else if (kind < 5.5) {
    // ── glitter (D06 shards): a faint dust, and glints that twinkle toward the sun
    float disk = 1.0 - smoothstep(0.55, 1.2, rho);
    over(ASH * lit, disk * 0.1);
    vec2 g = m * 3.0;
    vec2 cell = floor(g);
    float h = h12(cell + seed * 17.0);
    if (h > 0.72) {
      vec2 pt = vec2(h12(cell + 1.1), h12(cell + 2.2));
      float pd = length(fract(g) - pt);
      vec3 sn = normalize(vec3(h12(cell + 3.1) - 0.5, 1.0, h12(cell + 7.7) - 0.5));
      vec3 V = normalize(cameraPosition - vWorld);
      float s = pow(max(dot(reflect(-V, sn), uSunDir), 0.0), 60.0);
      float tw = 0.55 + 0.45 * sin(uT * 7.0 + h * 50.0);
      glow += vec3(1.0, 0.97, 0.9) * (1.0 - smoothstep(0.0, 0.09, pd)) * (s * 8.0 + 0.15) * tw * disk * (1.0 - 0.6 * uNight);
    }
  } else {
    // ── lightning (fulgurite): a branching figure burnt into the ground, glowing blue then ember
    float n = fbm(vUv * 3.0 + seed * 9.0);
    float k = 8.0 + floor(seed * 5.0);
    float w = fbm(vec2(rho * 3.0, seed * 7.0)) - 0.5;
    float br = abs(fract(ang / 6.2832 * k + w * 1.2 + n * 0.3) - 0.5);
    float br2 = abs(fract(ang / 6.2832 * k * 2.3 + w * 2.0 + n * 0.6) - 0.5);
    float line = (1.0 - smoothstep(0.0, 0.05 * (1.3 - rho), br)) * (1.0 - smoothstep(0.2, 1.15, rho));
    line = max(line, (1.0 - smoothstep(0.0, 0.03, br2)) * smoothstep(0.25, 0.4, rho) * (1.0 - smoothstep(0.4, 0.95, rho)) * 0.7);
    float core = 1.0 - smoothstep(0.05, 0.3, rho + 0.1 * n);
    over(SOOT * lit, max(line * 0.9, core * 0.95));
    glow += vec3(0.55, 0.75, 1.0) * line * exp(-age * 1.2) * 3.0 + vec3(1.0, 0.45, 0.1) * core * exp(-age / 6.0) * 2.0;
  }

  float fogF = 0.0;
  #ifdef USE_FOG
    #ifdef FOG_EXP2
      fogF = 1.0 - exp(-fogDensity * fogDensity * vFogDepth * vFogDepth);
    #else
      fogF = smoothstep(fogNear, fogFar, vFogDepth);
    #endif
  #endif
  float k = fade * (1.0 - fogF);
  float A = acc.a * k;
  vec3 rgb = (acc.rgb + glow) * k;
  if (A < 0.002 && dot(rgb, rgb) < 1e-6) discard;
  gl_FragColor = vec4(rgb, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  gl_FragColor = vec4(gl_FragColor.rgb, 1.0 - A);
}
`;

export function createMarkMaterial(): THREE.ShaderMaterial {
  const G = GLOBAL_UNIFORMS;
  return new THREE.ShaderMaterial({
    name: 'craters-marks',
    uniforms: {
      uT: MARK_UNIFORMS.uT,
      uQ: MARK_UNIFORMS.uQ,
      uCool: MARK_UNIFORMS.uCool,
      uSunDir: G.uSunDir,
      uSunColor: G.uSunColor,
      uNight: G.uNight,
      ...THREE.UniformsUtils.clone(THREE.UniformsLib.fog),
    },
    vertexShader: MARK_VERT,
    fragmentShader: MARK_FRAG,
    transparent: true,
    depthWrite: false,
    depthTest: true,
    fog: true,
    blending: THREE.CustomBlending,
    blendEquation: THREE.AddEquation,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.SrcAlphaFactor,
    blendEquationAlpha: THREE.AddEquation,
    blendSrcAlpha: THREE.ZeroFactor,
    blendDstAlpha: THREE.OneFactor,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -6,
  });
}

/** Rims: fresh soil / broken asphalt, lit, wet in the rain, white in the snow. */
export function createRimMaterial(): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({ name: 'craters-rims', vertexColors: true, roughness: 0.96, metalness: 0 });
}

const POND_VERT = /* glsl */ `
varying vec2 vP;
varying vec3 vWorld;
varying float vHot;
varying float vScale;
#include <fog_pars_vertex>
void main() {
  vec4 lp = vec4(position, 1.0);
  #ifdef USE_INSTANCING
    lp = instanceMatrix * lp;
    vScale = length(instanceMatrix[0].xyz);
  #else
    vScale = 1.0;
  #endif
  #ifdef USE_INSTANCING_COLOR
    vHot = instanceColor.r;
  #else
    vHot = 0.0;
  #endif
  vP = position.xz;
  vec4 wp = modelMatrix * lp;
  vWorld = wp.xyz;
  vec4 mvPosition = viewMatrix * wp;
  gl_Position = projectionMatrix * mvPosition;
  #include <fog_vertex>
}
`;

const POND_FRAG = /* glsl */ `
uniform float uT;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform float uNight;
uniform float uRain;
varying vec2 vP;
varying vec3 vWorld;
varying float vHot;
varying float vScale;
#include <fog_pars_fragment>
${NOISE}
// expanding rain rings on a grid (0 when it doesn't rain)
float rings(vec2 p, float t) {
  vec2 c = floor(p);
  vec2 f = fract(p) - 0.5;
  float h = h12(c);
  vec2 o = vec2(h12(c + 3.7), h12(c + 9.1)) - 0.5;
  float ph = fract(t * (0.9 + 0.4 * h) + h);
  float d = length(f - o * 0.5);
  float r = ph * 0.55;
  return sin((d - r) * 48.0) * (1.0 - smoothstep(0.0, 0.08, abs(d - r))) * (1.0 - ph);
}
void main() {
  float r = length(vP);
  float edge = 1.0 - smoothstep(0.88, 1.0, r);
  vec2 p = vP * vScale;
  float n = fbm(p * 0.35 + uT * 0.05);
  vec3 N = normalize(vec3((n - 0.5) * 0.12, 1.0, (fbm(p * 0.35 + 7.3 - uT * 0.04) - 0.5) * 0.12));
  if (uRain > 0.02) {
    float e = 0.04;
    vec2 q = p * 1.6;
    float r0 = rings(q, uT) + rings(q * 1.37 + 5.1, uT * 1.13);
    float rx = rings(q + vec2(e, 0.0), uT) + rings((q + vec2(e, 0.0)) * 1.37 + 5.1, uT * 1.13);
    float rz = rings(q + vec2(0.0, e), uT) + rings((q + vec2(0.0, e)) * 1.37 + 5.1, uT * 1.13);
    N = normalize(N + vec3(r0 - rx, 0.0, r0 - rz) * 0.6 * uRain);
  }
  vec3 V = normalize(cameraPosition - vWorld);
  float fr = 0.03 + 0.97 * pow(1.0 - max(dot(N, V), 0.0), 5.0);
  float day = 1.0 - 0.85 * uNight;
  vec3 deep = vec3(0.075, 0.062, 0.042) * day * (0.55 + 0.45 * max(uSunDir.y, 0.0));
  vec3 sky = vec3(0.6, 0.72, 0.8) * day;
  vec3 c = mix(deep, sky, fr);
  float spec = pow(max(dot(reflect(-V, N), uSunDir), 0.0), 220.0) * 5.0 * (1.0 - uNight);
  c += uSunColor * spec;
  c += vec3(1.0, 0.32, 0.07) * vHot * (0.35 + 0.25 * sin(uT * 2.0 + n * 6.0));
  float a = edge * mix(0.82, 0.97, fr);
  #ifdef USE_FOG
    #ifdef FOG_EXP2
      float fogF = 1.0 - exp(-fogDensity * fogDensity * vFogDepth * vFogDepth);
    #else
      float fogF = smoothstep(fogNear, fogFar, vFogDepth);
    #endif
    c = mix(c, fogColor, fogF);
    a = mix(a, a * 0.6, fogF);
  #endif
  gl_FragColor = vec4(c, a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

export function createPondMaterial(): THREE.ShaderMaterial {
  const G = GLOBAL_UNIFORMS;
  return new THREE.ShaderMaterial({
    name: 'craters-ponds',
    uniforms: {
      uT: MARK_UNIFORMS.uT,
      uSunDir: G.uSunDir,
      uSunColor: G.uSunColor,
      uNight: G.uNight,
      uRain: G.uRain,
      ...THREE.UniformsUtils.clone(THREE.UniformsLib.fog),
    },
    vertexShader: POND_VERT,
    fragmentShader: POND_FRAG,
    transparent: true,
    depthWrite: false,
    depthTest: true,
    fog: true,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -2,
  });
}
