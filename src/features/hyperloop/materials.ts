import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { FAR_SQUASH_PARS, HAZE_AMOUNT_PARS, HORIZON_UNIFORMS } from '../../terrain/horizon';
import { patchChainMaterial } from '../chain/farMaterial';

/**
 * Y09 · Hyperloop materials (made once per session, never disposed: warm-up programs stay alive).
 *  - `structMaterial`: vertex colours + aGlow (window bands, coral lights: a little by day, bright at night), far
 *    squash + W04 haze (S07-b's patch), so pylons 6 km away stand in front of the squashed terrain.
 *  - `tubeMaterial`: the glass tube (instanced, aState per section: 0 intact · 0..1 cracking · 1 shattered = only the
 *    ribs, the rail deck and the dark light strips stay). Fresnel glass, sun glint, interior light strips, cracks.
 *  - `farLineMaterial`: the thin far ribbon (1 draw for every line) beyond the near window.
 */

let struct: THREE.MeshStandardMaterial | null = null;

export function structMaterial(): THREE.MeshStandardMaterial {
  if (struct) return struct;
  const m = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.45, metalness: 0.12, side: THREE.DoubleSide });
  m.name = 'hyperloop';
  m.onBeforeCompile = (sh) => {
    sh.uniforms.uNight = GLOBAL_UNIFORMS.uNight;
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float aGlow;\nvarying float vGlow;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvGlow = aGlow;');
    sh.fragmentShader = sh.fragmentShader
      // uNight itself is declared by the chain far patch (FRAG_PARS) below: declaring it here too = redefinition
      .replace('#include <common>', '#include <common>\nvarying float vGlow;')
      .replace(
        '#include <emissivemap_fragment>',
        '#include <emissivemap_fragment>\ntotalEmissiveRadiance += diffuseColor.rgb * vGlow * (0.55 + 2.2 * uNight);',
      );
  };
  m.customProgramCacheKey = () => 'hyperloop-v1';
  patchChainMaterial(m, 'hyperloop-far');
  struct = m;
  return m;
}

const TUBE_VERT = /* glsl */ `
attribute float aState;
${FAR_SQUASH_PARS}
varying vec3 vW;
varying vec3 vN;
varying vec2 vTube;
varying float vState;
varying float vDist;
void main() {
  mat4 im = modelMatrix;
  #ifdef USE_INSTANCING
    im = im * instanceMatrix;
  #endif
  vec4 wp = im * vec4(position, 1.0);
  vW = wp.xyz;
  vN = normalize(mat3(im) * vec3(position.xy, 0.0));
  vTube = vec2(atan(position.y, position.x), position.z);
  vState = aState;
  vec4 mv = viewMatrix * wp;
  vDist = length(mv.xyz);
  mv = farSquash(mv);
  gl_Position = projectionMatrix * mv;
}
`;

const TUBE_FRAG = /* glsl */ `
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform float uNight;
uniform vec3 uFogColor;
uniform float uFogFar;
uniform float uOpaque;
uniform float uLen;
${HAZE_AMOUNT_PARS}
varying vec3 vW;
varying vec3 vN;
varying vec2 vTube;
varying float vState;
varying float vDist;

vec2 h2(vec2 p) {
  p = vec2(dot(p, vec2(127.1, 311.7)), dot(p, vec2(269.5, 183.3)));
  return fract(sin(p) * 43758.5453);
}
// Voronoi edge distance: crack lines
float cracks(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  float d1 = 8.0, d2 = 8.0;
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    vec2 g = vec2(float(x), float(y));
    vec2 r = g + h2(i + g) - f;
    float d = dot(r, r);
    if (d < d1) { d2 = d1; d1 = d; } else if (d < d2) d2 = d;
  }
  return 1.0 - smoothstep(0.0, 0.06, sqrt(d2) - sqrt(d1));
}

void main() {
  vec3 V = normalize(cameraPosition - vW);
  vec3 N = normalize(vN);
  if (dot(N, V) < 0.0) N = -N;
  float z = vTube.y;
  float a = vTube.x;
  float zr = min(z, 1.0 - z) * uLen;
  float rib = step(zr, 0.32) + step(abs(z - 0.5) * uLen, 0.16);
  float deck = step(abs(a + 1.5708), 0.6);
  float strip = step(abs(abs(a - 1.5708) - 0.62), 0.04);
  bool shattered = vState > 0.999;
  float lit = 0.5 + 0.6 * max(dot(N, uSunDir), 0.0) * (1.0 - uNight * 0.85);
  vec3 col;
  float alpha;
  if (rib > 0.5) {
    col = vec3(0.93, 0.92, 0.89) * lit;
    alpha = 1.0;
  } else if (deck > 0.5) {
    col = vec3(0.72, 0.73, 0.76) * lit;
    alpha = 1.0;
  } else if (strip > 0.5) {
    col = shattered ? vec3(0.15) : vec3(0.75, 0.95, 1.0) * (1.4 + 2.2 * uNight);
    alpha = 1.0;
  } else {
    if (shattered) discard;
    float fr = pow(1.0 - abs(dot(N, V)), 3.0);
    vec3 sky = mix(vec3(0.66, 0.84, 0.95), vec3(0.06, 0.08, 0.16), uNight);
    vec3 tint = vec3(0.45, 0.78, 0.86);
    col = mix(tint * (0.35 + 0.4 * (1.0 - uNight)), sky, fr);
    float spec = pow(max(dot(reflect(-V, N), uSunDir), 0.0), 90.0) * (1.0 - uNight);
    col += uSunColor * spec * 2.5;
    alpha = mix(0.1, 0.62, fr) + spec;
    if (vState > 0.0) {
      float c = cracks(vec2(a * 3.0, z * uLen * 0.6)) * smoothstep(0.0, 0.25, vState);
      col = mix(col, vec3(1.0), c * 0.85);
      alpha = max(alpha, c * 0.9);
      alpha = max(alpha, vState * 0.35);
    }
    alpha = mix(alpha, 0.82, uOpaque);
  }
  float hz = hazeAmount(vDist, cameraPosition.y, vW.y, uFogFar);
  col = mix(col, uFogColor, hz);
  gl_FragColor = vec4(col, clamp(alpha, 0.0, 1.0));
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

let tube: THREE.ShaderMaterial | null = null;

export function tubeMaterial(): THREE.ShaderMaterial {
  if (tube) return tube;
  const G = GLOBAL_UNIFORMS;
  const m = new THREE.ShaderMaterial({
    name: 'hyperloop-tube',
    uniforms: {
      uSunDir: G.uSunDir,
      uSunColor: G.uSunColor,
      uNight: G.uNight,
      uFogColor: G.uFogColor,
      uFogFar: G.uFogFar,
      uTSquash: HORIZON_UNIFORMS.uTSquash,
      uTHaze: HORIZON_UNIFORMS.uTHaze,
      uHHaze: HORIZON_UNIFORMS.uHHaze,
      uOpaque: { value: 0 },
      uLen: { value: 50 },
    },
    vertexShader: TUBE_VERT,
    fragmentShader: TUBE_FRAG,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  tube = m;
  return m;
}

const FAR_VERT = /* glsl */ `
${FAR_SQUASH_PARS}
attribute vec3 aOff;
varying vec3 vW;
varying float vDist;
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  // a hairline that stays about a pixel or two wide however far it runs
  wp.xyz += aOff * max(2.6, length(wp.xyz - cameraPosition) * 0.0011);
  vW = wp.xyz;
  vec4 mv = viewMatrix * wp;
  vDist = length(mv.xyz);
  mv = farSquash(mv);
  gl_Position = projectionMatrix * mv;
}
`;

const FAR_FRAG = /* glsl */ `
uniform float uNight;
uniform vec3 uFogColor;
uniform float uFogFar;
uniform float uNear;
${HAZE_AMOUNT_PARS}
varying vec3 vW;
varying float vDist;
void main() {
  if (vDist < uNear) discard;
  vec3 col = mix(vec3(0.95, 0.96, 0.97), vec3(0.55, 0.9, 1.0) * 1.6, uNight);
  float hz = hazeAmount(vDist, cameraPosition.y, vW.y, uFogFar);
  col = mix(col, uFogColor, hz * (1.0 - 0.6 * uNight));
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

let far: THREE.ShaderMaterial | null = null;

export function farLineMaterial(): THREE.ShaderMaterial {
  if (far) return far;
  const G = GLOBAL_UNIFORMS;
  far = new THREE.ShaderMaterial({
    name: 'hyperloop-far',
    uniforms: {
      uNight: G.uNight,
      uFogColor: G.uFogColor,
      uFogFar: G.uFogFar,
      uTSquash: HORIZON_UNIFORMS.uTSquash,
      uTHaze: HORIZON_UNIFORMS.uTHaze,
      uHHaze: HORIZON_UNIFORMS.uHHaze,
      uNear: { value: 5800 },
    },
    vertexShader: FAR_VERT,
    fragmentShader: FAR_FRAG,
    side: THREE.DoubleSide,
  });
  return far;
}
