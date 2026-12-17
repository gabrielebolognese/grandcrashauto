import * as THREE from 'three';

/**
 * S12 · The exhaust plume: ONE additive ShaderMaterial (shared by every site) on a stretched open cone (engine at
 * y = 0, the flame down to y = −1; scale it to the length / width you want). White-hot at the nozzle, butter →
 * coral → transparent at the tail, shock diamonds in the core, a fast flicker. `uI` = throttle (0 hides).
 */

export interface PlumeUniforms {
  uT: { value: number };
  uI: { value: number };
}

let shared: { mat: THREE.ShaderMaterial; geo: THREE.BufferGeometry; u: PlumeUniforms } | null = null;

export function plumeKit(): { mat: THREE.ShaderMaterial; geo: THREE.BufferGeometry; u: PlumeUniforms } {
  if (shared) return shared;
  const u: PlumeUniforms = { uT: { value: 0 }, uI: { value: 0 } };
  const mat = new THREE.ShaderMaterial({
    name: 'rocket-plume',
    uniforms: u as unknown as Record<string, THREE.IUniform>,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    toneMapped: false,
    fog: false,
    vertexShader: /* glsl */ `
      varying float vAlong;
      varying float vRim;
      varying float vAng;
      void main() {
        vAlong = -position.y;
        vAng = atan(position.z, position.x);
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vec3 n = normalize(mat3(modelMatrix) * normal);
        vec3 v = normalize(cameraPosition - wp.xyz);
        vRim = abs(dot(n, v));
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uT;
      uniform float uI;
      varying float vAlong;
      varying float vRim;
      varying float vAng;
      void main() {
        float a = clamp(vAlong, 0.0, 1.0);
        float flick = 0.82 + 0.18 * sin(uT * 61.0 + vAng * 5.0 + a * 23.0) * sin(uT * 37.0 - a * 11.0);
        float diamonds = 0.75 + 0.25 * cos(a * 48.0 - uT * 4.0) * (1.0 - smoothstep(0.0, 0.35, a));
        float core = pow(vRim, 1.6);
        float fade = (1.0 - smoothstep(0.15, 1.0, a)) * smoothstep(0.0, 0.02, a + 0.01);
        vec3 hot = vec3(1.0, 0.97, 0.9);
        vec3 mid = vec3(1.0, 0.82, 0.42);
        vec3 tail = vec3(1.0, 0.42, 0.22);
        vec3 col = mix(hot, mid, smoothstep(0.0, 0.25, a));
        col = mix(col, tail, smoothstep(0.25, 0.8, a));
        float k = uI * fade * core * flick * diamonds;
        gl_FragColor = vec4(col * k * 2.2, k);
      }
    `,
  });
  // engine end (radius 0.35) at y = 0, the tail (radius 1) at y = −1
  const g = new THREE.CylinderGeometry(0.35, 1, 1, 18, 6, true);
  g.translate(0, -0.5, 0);
  g.deleteAttribute('uv');
  shared = { mat, geo: g, u };
  return shared;
}
