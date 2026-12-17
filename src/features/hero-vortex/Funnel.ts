import * as THREE from 'three';

/**
 * T8-N08 · the Maelstrom funnel: ONE draw (two merged open shells, 24 × 32), the profile r(y) = r0 · (0.35 + 0.65 ·
 * (y / H)^0.7) and the top sway in the vertex shader, swirl + streaks + debris silhouettes + glitter + ki ribbons +
 * a rain band in the fragment. Unit geometry (y 0..1, unit circle); the mesh sits at the base, its +Y along the axis
 * (upright, or tipped for the Spear). Patterns are in the funnel's own polar frame (no world position): no origin jump.
 */
const VERT = /* glsl */ `
uniform float uR0;
uniform float uH;
uniform float uTime;
uniform float uGrow;
uniform float uSway;
attribute float aShell;
attribute float aU;
varying vec3 vP;
varying float vY;
varying float vShell;
varying float vFres;
varying float vAng;
#include <common>
#include <fog_pars_vertex>
void main() {
  float y = position.y;
  float ang = aU * 6.2831853;
  float prof = 0.35 + 0.65 * pow(max(y, 0.0005), 0.7);
  float wob = 1.0 + 0.07 * sin(ang * 3.0 + y * 9.0 - uTime * 4.0) + 0.045 * sin(ang * 5.0 - y * 13.0 + uTime * 3.1);
  float g = clamp(uGrow, 0.0, 1.0);
  float r = uR0 * prof * mix(1.0, 0.7, aShell) * wob * (0.15 + 0.85 * g);
  vec3 p = vec3(position.x * r, y * uH * g, position.z * r);
  // the top sways (the CPU orbit mirrors this: Capture.swayX/Z)
  p.x += sin(uTime * 0.6) * y * y * uR0 * 0.35 * uSway;
  p.z += cos(uTime * 0.45) * y * y * uR0 * 0.3 * uSway;
  vec4 mvPosition = modelViewMatrix * vec4(p, 1.0);
  gl_Position = projectionMatrix * mvPosition;
  vec3 n = normalize(normalMatrix * vec3(position.x, 0.0, position.z));
  vFres = 1.0 - abs(dot(n, normalize(-mvPosition.xyz)));
  vP = vec3(cos(ang), sin(ang), y);
  vY = y;
  vShell = aShell;
  vAng = ang;
  #include <fog_vertex>
}`;

const FRAG = /* glsl */ `
uniform float uTime;
uniform float uSpin;
uniform float uAlpha;
uniform float uGrow;
uniform vec3 uKi;
uniform vec3 uDust;
uniform float uWater;
uniform float uRain;
uniform float uLoad;
uniform float uGlass;
varying vec3 vP;
varying float vY;
varying float vShell;
varying float vFres;
varying float vAng;
#include <common>
#include <fog_pars_fragment>
float h31(vec3 p) { p = fract(p * 0.3183099 + 0.1); p *= 17.0; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
float vnoise(vec3 x) {
  vec3 i = floor(x); vec3 f = fract(x); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(h31(i), h31(i + vec3(1, 0, 0)), f.x), mix(h31(i + vec3(0, 1, 0)), h31(i + vec3(1, 1, 0)), f.x), f.y),
             mix(mix(h31(i + vec3(0, 0, 1)), h31(i + vec3(1, 0, 1)), f.x), mix(h31(i + vec3(0, 1, 1)), h31(i + vec3(1, 1, 1)), f.x), f.y), f.z);
}
void main() {
  float y = vY;
  // faster at the bottom; the spiral twists up the wall
  float s = vAng - uSpin * (1.0 + (1.0 - y) * 0.7) + y * 4.0 + vShell * 1.7;
  vec3 q = vec3(cos(s) * 2.2, sin(s) * 2.2, y * 9.0 - uTime * 0.35);
  float n = vnoise(q) * 0.6 + vnoise(q * 2.3 + 7.1) * 0.3 + vnoise(q * 5.1 + 3.3) * 0.1;
  float streak = pow(abs(sin(s * 7.0 + y * 26.0 + n * 3.0)), 3.0);
  float dens = mix(0.28, 0.2, vShell) + 0.42 * n + 0.25 * streak;
  // silhouettes of the debris riding the wall (more when it is full)
  float u = s / 6.2831853;
  vec3 cq = vec3(mod(floor(u * 35.0), 35.0), floor(y * 34.0 - uTime * 1.2), vShell);
  float cell = h31(cq);
  vec2 cf = vec2(fract(u * 35.0), fract(y * 34.0 - uTime * 1.2)) - 0.5;
  float blob = (cell > 1.0 - 0.18 * uLoad) ? (1.0 - smoothstep(0.12, 0.32, length(cf))) : 0.0;
  // ki ribbons
  float rib = pow(abs(sin(s * 3.0 + y * 14.0 - uTime * 2.0)), 48.0) * (1.0 - vShell * 0.5);
  // glitter (glass sucked out of the windows)
  float glit = step(0.985 - 0.02 * uGlass, h31(vec3(mod(floor(u * 251.0), 251.0), floor(y * 160.0), floor(uTime * 12.0))));
  vec3 dust = mix(uDust, vec3(0.80, 0.90, 1.0), uWater);
  vec3 col = dust * (0.55 + 0.6 * n) + uKi * (0.25 * (1.0 - y) + 0.15 * vShell);
  col = mix(col, vec3(0.06, 0.05, 0.05), blob * 0.85);
  col += uKi * rib * 2.6;
  col += vec3(1.6, 1.8, 2.0) * glit * (0.35 + uGlass);
  // rain pulled into the spiral
  float rain = uRain * pow(abs(sin(s * 23.0 + y * 90.0 - uTime * 6.0)), 18.0);
  col = mix(col, vec3(0.62, 0.68, 0.78), rain * 0.6);
  float a = dens * (0.45 + 0.75 * vFres);
  a = max(a, blob * 0.9) + rib * 0.5 + glit * 0.6;
  a *= smoothstep(0.0, 0.05, y) * (1.0 - smoothstep(0.86, 1.0, y));
  a *= uAlpha * smoothstep(0.0, 0.25, uGrow);
  gl_FragColor = vec4(col, clamp(a, 0.0, 1.0));
  #include <fog_fragment>
}`;

export class FunnelMesh {
  readonly mesh: THREE.Mesh;
  readonly material: THREE.ShaderMaterial;
  readonly u: {
    uR0: { value: number };
    uH: { value: number };
    uTime: { value: number };
    uGrow: { value: number };
    uSway: { value: number };
    uSpin: { value: number };
    uAlpha: { value: number };
    uKi: { value: THREE.Color };
    uDust: { value: THREE.Color };
    uWater: { value: number };
    uRain: { value: number };
    uLoad: { value: number };
    uGlass: { value: number };
  };

  constructor() {
    const geo = buildGeometry(24, 32);
    this.u = {
      uR0: { value: 30 },
      uH: { value: 160 },
      uTime: { value: 0 },
      uGrow: { value: 0 },
      uSway: { value: 1 },
      uSpin: { value: 0 },
      uAlpha: { value: 1 },
      uKi: { value: new THREE.Color(1, 0.8, 0.4) },
      uDust: { value: new THREE.Color(0.72, 0.64, 0.55) },
      uWater: { value: 0 },
      uRain: { value: 0 },
      uLoad: { value: 0 },
      uGlass: { value: 0 },
    };
    this.material = new THREE.ShaderMaterial({
      name: 'heroVortex.funnel',
      vertexShader: VERT,
      fragmentShader: FRAG,
      uniforms: THREE.UniformsUtils.merge([THREE.UniformsLib.fog]) as Record<string, THREE.IUniform>,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      fog: true,
    });
    // merge() clones: put our live objects in after it
    Object.assign(this.material.uniforms, this.u);
    this.mesh = new THREE.Mesh(geo, this.material);
    this.mesh.frustumCulled = false;
    this.mesh.visible = false;
    this.mesh.renderOrder = 3;
    this.mesh.userData.owner = 'heroVortex';
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    this.material.dispose();
  }
}

/** Two open shells (outer aShell 0, inner aShell 1) of a unit cylinder, y 0..1. */
function buildGeometry(radial: number, rings: number): THREE.BufferGeometry {
  const per = (radial + 1) * (rings + 1);
  const pos = new Float32Array(per * 2 * 3);
  const shell = new Float32Array(per * 2);
  const uu = new Float32Array(per * 2);
  const idx: number[] = [];
  for (let s = 0; s < 2; s++) {
    const o = s * per;
    for (let j = 0; j <= rings; j++) {
      const y = j / rings;
      for (let i = 0; i <= radial; i++) {
        const a = (i / radial) * Math.PI * 2;
        const k = o + j * (radial + 1) + i;
        pos[k * 3] = Math.cos(a);
        pos[k * 3 + 1] = y;
        pos[k * 3 + 2] = Math.sin(a);
        shell[k] = s;
        uu[k] = i / radial;
      }
    }
    for (let j = 0; j < rings; j++) {
      for (let i = 0; i < radial; i++) {
        const a = o + j * (radial + 1) + i, b = a + 1, c = a + radial + 1, d = c + 1;
        idx.push(a, c, b, b, c, d);
      }
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('aShell', new THREE.BufferAttribute(shell, 1));
  g.setAttribute('aU', new THREE.BufferAttribute(uu, 1));
  g.setIndex(idx);
  g.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 0.5, 0), 1e5);
  return g;
}
