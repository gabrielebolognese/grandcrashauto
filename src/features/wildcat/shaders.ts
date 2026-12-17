import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';

/**
 * T7-N08 · the wildcat shaders. All noise is taken in ABSOLUTE space (world position + uOrigin) so nothing jumps on a
 * floating-origin shift. Additive / transparent, no depth write, fog-free (fire glows through the haze).
 */

const NOISE = /* glsl */ `
float h31(vec3 p){ p = fract(p * 0.1031); p += dot(p, p.zyx + 31.32); return fract((p.x + p.y) * p.z); }
float vnoise(vec3 p){
  vec3 i = floor(p); vec3 f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(h31(i), h31(i + vec3(1,0,0)), f.x), mix(h31(i + vec3(0,1,0)), h31(i + vec3(1,1,0)), f.x), f.y),
             mix(mix(h31(i + vec3(0,0,1)), h31(i + vec3(1,0,1)), f.x), mix(h31(i + vec3(0,1,1)), h31(i + vec3(1,1,1)), f.x), f.y), f.z);
}
float fbm(vec3 p){ float a = 0.5, s = 0.0; for (int i = 0; i < 4; i++){ s += a * vnoise(p); p = p * 2.03 + 11.7; a *= 0.5; } return s; }
vec3 fireRamp(float t){
  t = clamp(t, 0.0, 1.0);
  vec3 c = mix(vec3(0.35, 0.03, 0.0), vec3(1.0, 0.32, 0.03), smoothstep(0.0, 0.45, t));
  c = mix(c, vec3(1.0, 0.75, 0.25), smoothstep(0.45, 0.8, t));
  return mix(c, vec3(1.0, 0.97, 0.85), smoothstep(0.8, 1.0, t));
}
`;

/**
 * Flame on an open cylinder / cone (uv.y 0 base → 1 tip): the flare flame, the 120 m fire column, the sea tufts
 * (instanced: instanceMatrix). uBend = sideways bend at the tip (LOCAL m, wind), uPower 0..1 (0 = gone).
 */
export function flameMaterial(instanced: boolean): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    name: instanced ? 'wildcat.tuft' : 'wildcat.flame',
    uniforms: {
      uTime: GLOBAL_UNIFORMS.uTime,
      uOrigin: GLOBAL_UNIFORMS.uOrigin,
      uBend: { value: new THREE.Vector3() },
      uPower: { value: 1 },
      uSpeed: { value: 1 },
    },
    vertexShader: /* glsl */ `
      uniform vec3 uBend; uniform float uTime; uniform vec3 uOrigin;
      varying vec2 vUv; varying vec3 vW; varying float vEdge;
      void main(){
        vUv = uv;
        vec3 p = position;
        float t = uv.y;
        #ifdef USE_INSTANCING
          vec4 w = modelMatrix * instanceMatrix * vec4(p, 1.0);
          vec3 base = (modelMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
          float sw = sin(uTime * 3.0 + (base.x + uOrigin.x) * 0.31 + (base.z + uOrigin.z) * 0.17);
          w.xz += (uBend.xz * t * t) + vec2(sw, cos(sw * 1.7)) * t * 0.6;
        #else
          vec4 w = modelMatrix * vec4(p, 1.0);
          w.xyz += uBend * t * t;
          w.x += sin(uTime * 2.3 + t * 5.0) * t * 1.5;
        #endif
        vW = w.xyz;
        vec3 n = normalize(mat3(modelMatrix) * normal);
        vec3 v = normalize(cameraPosition - w.xyz);
        vEdge = abs(dot(n, v));
        gl_Position = projectionMatrix * viewMatrix * w;
      }`,
    fragmentShader: /* glsl */ `
      uniform float uTime; uniform vec3 uOrigin; uniform float uPower; uniform float uSpeed;
      varying vec2 vUv; varying vec3 vW; varying float vEdge;
      ${NOISE}
      void main(){
        vec3 a = vW + uOrigin;
        float t = vUv.y;
        float n = fbm(vec3(a.x * 0.08, a.y * 0.05 - uTime * 2.2 * uSpeed, a.z * 0.08 + vUv.x * 3.0));
        float body = smoothstep(1.0, 0.25, t + (n - 0.5) * 0.7);
        float heat = body * (1.15 - t) + n * 0.25;
        float a0 = body * smoothstep(0.0, 0.08, t) * (0.35 + 0.65 * vEdge) * uPower;
        if (a0 < 0.01) discard;
        vec3 c = fireRamp(heat * 1.1) * (1.6 + 1.2 * (1.0 - t));
        gl_FragColor = vec4(c * a0, a0);
      }`,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
  });
}

/**
 * The sea disc (a unit circle in XZ scaled to its radius): mode 0 = burning oil (dark sheen inside, a bright noisy
 * fire band at the edge, glowing patches), mode 1 = froth (the boiling sea: white churning foam + bubbles' rings).
 * uBurn 0..1 = how much fire is left (0 = a black slick), uAlpha = fade.
 */
export function discMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    name: 'wildcat.disc',
    uniforms: {
      uTime: GLOBAL_UNIFORMS.uTime,
      uOrigin: GLOBAL_UNIFORMS.uOrigin,
      uR: { value: 100 },
      uMode: { value: 0 },
      uBurn: { value: 1 },
      uAlpha: { value: 1 },
    },
    vertexShader: /* glsl */ `
      varying vec3 vW; varying vec2 vP;
      void main(){
        vec4 w = modelMatrix * vec4(position, 1.0);
        vW = w.xyz; vP = position.xz;
        gl_Position = projectionMatrix * viewMatrix * w;
      }`,
    fragmentShader: /* glsl */ `
      uniform float uTime; uniform vec3 uOrigin; uniform float uR; uniform float uMode; uniform float uBurn; uniform float uAlpha;
      varying vec3 vW; varying vec2 vP;
      ${NOISE}
      void main(){
        vec3 a = vW + uOrigin;
        float r = length(vP);
        float ang = atan(vP.y, vP.x);
        float wob = fbm(vec3(cos(ang) * 3.0 + uR * 0.004, sin(ang) * 3.0, uTime * 0.05)) - 0.5;
        float rr = r + wob * 0.18;
        if (rr > 1.0) discard;
        float edge = smoothstep(0.78, 0.97, rr) * (1.0 - smoothstep(0.97, 1.0, rr));
        if (uMode < 0.5) {
          float n = fbm(vec3(a.x * 0.02, uTime * 0.25, a.z * 0.02));
          float m = fbm(vec3(a.x * 0.09, uTime * 0.9, a.z * 0.09));
          float patches = smoothstep(0.5, 0.75, n * 0.7 + m * 0.5) * uBurn;
          float band = edge * (0.6 + 0.8 * m) * uBurn;
          vec3 oil = mix(vec3(0.015, 0.012, 0.01), vec3(0.08, 0.06, 0.09), smoothstep(0.3, 0.7, m));
          vec3 fire = fireRamp(0.4 + m * 0.6) * 2.2;
          float f = clamp(patches + band, 0.0, 1.0);
          vec3 c = mix(oil, fire, f);
          float alpha = (0.88 * smoothstep(1.0, 0.92, rr) + f * 0.2) * uAlpha;
          gl_FragColor = vec4(c, clamp(alpha, 0.0, 1.0));
        } else {
          float m = fbm(vec3(a.x * 0.12, uTime * 1.6, a.z * 0.12));
          float rings = 0.5 + 0.5 * sin(r * 40.0 - uTime * 6.0 + m * 6.0);
          float foam = smoothstep(0.35, 0.8, m + rings * 0.25) * (1.0 - smoothstep(0.85, 1.0, rr));
          vec3 c = mix(vec3(0.55, 0.72, 0.75), vec3(0.97, 0.99, 1.0), foam);
          if (uBurn > 0.01) c = mix(c, fireRamp(0.5 + m * 0.5) * 2.0, uBurn * smoothstep(0.4, 0.8, m));
          float alpha = (0.35 + foam * 0.6) * smoothstep(1.0, 0.85, rr) * uAlpha;
          gl_FragColor = vec4(c, alpha);
        }
      }`,
    transparent: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
}

/**
 * Soft billboard puffs (instanced quads; instanceColor = tint, the instance scale = size): the gas plume, bubbles,
 * the snuff's black smoke ring, steam. aAlpha per instance (0 = hidden).
 */
export function puffMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    name: 'wildcat.puff',
    uniforms: { uTime: GLOBAL_UNIFORMS.uTime },
    vertexShader: /* glsl */ `
      attribute float aAlpha;
      varying vec2 vUv; varying vec3 vCol; varying float vA;
      void main(){
        vUv = uv; vA = aAlpha;
        #ifdef USE_INSTANCING_COLOR
          vCol = instanceColor;
        #else
          vCol = vec3(1.0);
        #endif
        vec4 c = modelViewMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0);
        float s = length(instanceMatrix[0].xyz);
        c.xy += position.xy * s;
        gl_Position = projectionMatrix * c;
      }`,
    fragmentShader: /* glsl */ `
      varying vec2 vUv; varying vec3 vCol; varying float vA;
      void main(){
        vec2 p = vUv * 2.0 - 1.0;
        float d = dot(p, p);
        float a = smoothstep(1.0, 0.0, d) * vA;
        if (a < 0.01) discard;
        gl_FragColor = vec4(vCol, a);
      }`,
    transparent: true,
    depthWrite: false,
  });
}

/** Horizon flare glows of the fields that are not built (Points, size in pixels scaled by distance). */
export function glowMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    name: 'wildcat.glow',
    uniforms: { uTime: GLOBAL_UNIFORMS.uTime, uNight: GLOBAL_UNIFORMS.uNight },
    vertexShader: /* glsl */ `
      attribute float aSize;
      uniform float uTime;
      varying float vF;
      void main(){
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        float flick = 0.85 + 0.15 * sin(uTime * 7.0 + position.x * 0.01);
        vF = flick;
        gl_PointSize = aSize <= 0.0 ? 0.0 : clamp(aSize * 9000.0 / max(1.0, -mv.z), 2.0, 40.0) * flick;
        gl_Position = projectionMatrix * mv;
      }`,
    fragmentShader: /* glsl */ `
      uniform float uNight; varying float vF;
      void main(){
        vec2 p = gl_PointCoord * 2.0 - 1.0;
        float d = dot(p, p);
        float a = exp(-d * 4.0) * (0.35 + 0.65 * uNight) * vF;
        gl_FragColor = vec4(vec3(1.0, 0.55, 0.15) * a * 1.6, a);
      }`,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
}

/** Unit flame geometry: an open cone from y 0 (radius 1) to y 1 (radius 0.25), uv.y = height. */
export function flameGeometry(segs = 14, rings = 10): THREE.BufferGeometry {
  const g = new THREE.CylinderGeometry(0.25, 1, 1, segs, rings, true);
  g.translate(0, 0.5, 0);
  return g;
}

/** Tuft: two crossed vertical quads 1 × 1 (uv.y = height), base at y 0. */
export function tuftGeometry(): THREE.BufferGeometry {
  const pos: number[] = [];
  const uv: number[] = [];
  const nor: number[] = [];
  for (const [dx, dz] of [[1, 0], [0, 1]]) {
    const q = [[-0.5, 0], [0.5, 0], [0.5, 1], [-0.5, 1]];
    const idx = [0, 1, 2, 0, 2, 3];
    for (const i of idx) {
      pos.push(q[i][0] * dx, q[i][1], q[i][0] * dz);
      uv.push(q[i][0] + 0.5, q[i][1]);
      nor.push(dz, 0, -dx);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  return g;
}
