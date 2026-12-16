import * as THREE from 'three';

/**
 * P01 · afterburner flame: ONE additive cone per engine (1 draw call), no light (the glow is emissive + bloom).
 * Unit cone along −Z (z 0 at the nozzle exit → −1 at the tip, radius 1 at the nozzle); the visual scales it to
 * (radius, radius, length). Blue-white core at the nozzle fading to a coral tip, 4 shock diamonds scrolling slowly,
 * a soft volumetric edge (view-angle fade) and a flicker. Uniforms per engine: uLevel (0..1 burn), uTime.
 */

let geo: THREE.BufferGeometry | null = null;

/** Shared unit plume (never disposed: tiny, used by every jet instance). */
export function flameGeometry(): THREE.BufferGeometry {
  if (geo) return geo;
  // lathe profile (r, h) with h = distance aft of the nozzle (0..1): a short straight plume then a long taper
  const pts: THREE.Vector2[] = [];
  const N = 14;
  for (let i = 0; i <= N; i++) {
    const h = i / N;
    const r = h < 0.08 ? 0.96 + 0.3 * h : 1.0 * Math.pow(1 - (h - 0.08) / 0.92, 0.75) * (1 - 0.15 * h) + 0.02;
    pts.push(new THREE.Vector2(Math.max(0.015, r), h));
  }
  const g = new THREE.LatheGeometry(pts, 16);
  g.rotateX(-Math.PI / 2); // lathe axis +Y → −Z (h grows aft)
  g.computeBoundingSphere();
  geo = g;
  return g;
}

export interface FlameUniforms {
  uLevel: { value: number };
  uTime: { value: number };
  uSeed: { value: number };
}

export function createFlameMaterial(): { mat: THREE.ShaderMaterial; uniforms: FlameUniforms } {
  const uniforms: FlameUniforms = { uLevel: { value: 0 }, uTime: { value: 0 }, uSeed: { value: Math.random() * 10 } };
  const mat = new THREE.ShaderMaterial({
    uniforms: uniforms as unknown as Record<string, THREE.IUniform>,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    toneMapped: false,
    fog: false,
    vertexShader: /* glsl */ `
      varying float vT;
      varying vec3 vN;
      varying vec3 vV;
      void main() {
        vT = clamp(-position.z, 0.0, 1.0);
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        vN = normalize(normalMatrix * normal);
        vV = normalize(-mv.xyz);
        gl_Position = projectionMatrix * mv;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uLevel;
      uniform float uTime;
      uniform float uSeed;
      varying float vT;
      varying vec3 vN;
      varying vec3 vV;
      void main() {
        float edge = abs(dot(normalize(vN), normalize(vV)));
        float body = smoothstep(0.0, 0.85, edge);
        float fall = pow(1.0 - vT, 1.35);
        // four shock diamonds, drifting slowly aft
        float ph = vT * 4.0 - uTime * 0.35;
        float diamond = pow(0.5 + 0.5 * cos(6.2831853 * ph), 10.0) * smoothstep(0.0, 0.08, vT) * (1.0 - smoothstep(0.55, 0.95, vT));
        float flicker = 0.86 + 0.14 * sin(uTime * 53.0 + uSeed + vT * 9.0) * sin(uTime * 31.0 + uSeed * 1.7);
        vec3 core = vec3(0.72, 0.84, 1.0);
        vec3 mid = vec3(1.0, 0.62, 0.86);
        vec3 tail = vec3(1.0, 0.48, 0.3);
        vec3 col = mix(core, mid, smoothstep(0.05, 0.45, vT));
        col = mix(col, tail, smoothstep(0.4, 0.95, vT));
        col += vec3(0.9, 0.95, 1.0) * diamond * 1.6;
        float a = uLevel * flicker * body * (fall * 1.15 + diamond * 0.9);
        gl_FragColor = vec4(col * 1.6, clamp(a, 0.0, 1.0));
      }
    `,
  });
  return { mat, uniforms };
}
