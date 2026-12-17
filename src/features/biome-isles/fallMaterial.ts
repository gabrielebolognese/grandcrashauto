import * as THREE from 'three';
import { GLSL_ENV_PARS, GLSL_OUTPUT, envUniforms } from '../../world/env/shaders';

/**
 * B15 · the waterfall ribbons (ONE instanced draw for every isle's falls): streaks scrolling down, white foam at the
 * lip, the sheet unravelling into mist (alpha) before it reaches the clouds, sun-lit, env haze. Transparent, no depth
 * write, double-sided.
 */
const VERT = /* glsl */ `
uniform float uTime;
varying vec2 vUv;
varying vec3 vWorld;
varying float vSeed;
void main() {
  vUv = uv;
  vec4 wp = modelMatrix * instanceMatrix * vec4(position, 1.0);
  vSeed = fract(instanceMatrix[3].x * 0.0137 + instanceMatrix[3].z * 0.0091);
  vWorld = wp.xyz;
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

const FRAG = /* glsl */ `
${GLSL_ENV_PARS}
varying vec2 vUv;
varying vec3 vWorld;
varying float vSeed;
float h1(float x) { return fract(sin(x * 91.17) * 43758.5453); }
float vn1(float x) { float i = floor(x); float f = fract(x); f = f * f * (3.0 - 2.0 * f); return mix(h1(i), h1(i + 1.0), f); }
void main() {
  float v = vUv.y;
  float u = vUv.x;
  // streaks: columns of falling water at different speeds
  float col = vn1(u * 23.0 + vSeed * 50.0);
  float flow = vn1(u * 11.0 + 7.0 + vSeed * 13.0) * 0.5 + 0.5;
  float s = vn1((v * 26.0 - uTime * (2.2 + flow * 1.6)) + col * 9.0);
  float streak = smoothstep(0.25, 0.9, s * 0.7 + col * 0.5);
  float edge = smoothstep(0.0, 0.14, u) * smoothstep(1.0, 0.86, u);
  // unravel into mist: thinner and wider toward the bottom
  float mist = smoothstep(0.45, 1.0, v);
  float a = edge * mix(0.35 + 0.6 * streak, 0.25 * streak + 0.18, mist) * (1.0 - smoothstep(0.82, 1.0, v));
  a *= 0.92;
  vec3 c = mix(vec3(0.78, 0.9, 0.98), vec3(1.0), streak * 0.6 + (1.0 - smoothstep(0.0, 0.08, v)) * 0.6);
  float day = clamp(uSunDir.y * 2.5 + 0.25, 0.12, 1.0);
  c *= mix(uAmbient * 0.6, uSunLight * 0.35 + uAmbient * 0.5, day);
  vec3 toCam = cameraPosition - vWorld;
  float dist = length(toCam);
  c = envHaze(c, -toCam / max(dist, 1.0), 1.0 - exp(-dist / 7000.0));
  if (a < 0.01) discard;
  gl_FragColor = vec4(c, a);
  ${GLSL_OUTPUT}
}
`;

export function makeFallMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    name: 'isles.falls',
    uniforms: { ...envUniforms() },
    vertexShader: VERT,
    fragmentShader: FRAG,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    fog: false,
  });
}
