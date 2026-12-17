import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { FAR_SQUASH_PARS, HAZE_AMOUNT_PARS, HORIZON_UNIFORMS } from '../../terrain/horizon';
import { WATER_COLORS } from '../../world/env/waterColors';

/**
 * E04 · the wave's look. ONE shader for both strips of a tsunami:
 *  - the ring (open sea → shore): a long low swell with a foam line, the face steepening, the lip curling over and
 *    throwing white water as it stands up near the shore (per-vertex profile height, foam, alpha);
 *  - the surge (on land): a dirty, turbulent sheet with a white bore rolling at its front (uMud = 1: silt brown-grey).
 * Palette water colours by reference (WATER_COLORS), sun / fog / night from GLOBAL_UNIFORMS, far squash + haze like
 * the terrain, normals from screen-space derivatives (no normal attribute to rebuild).
 */

const VS = /* glsl */ `
attribute vec3 aW; // profile height (0..1), foam, alpha
varying vec3 vW;
varying vec3 vWorld;
varying float vDist;
${FAR_SQUASH_PARS}
void main() {
  vW = aW;
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWorld = wp.xyz;
  vec4 mv = viewMatrix * wp;
  vDist = length(mv.xyz);
  gl_Position = projectionMatrix * farSquash(mv);
}`;

const FS = /* glsl */ `
uniform vec3 uDeep;
uniform vec3 uMid;
uniform vec3 uShallow;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform float uNight;
uniform float uTime;
uniform vec3 uFogColor;
uniform float uFogFar;
uniform vec3 uOrigin;
uniform float uMud;
varying vec3 vW;
varying vec3 vWorld;
varying float vDist;
${HAZE_AMOUNT_PARS}
float h2(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float n2(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(h2(i), h2(i + vec2(1, 0)), f.x), mix(h2(i + vec2(0, 1)), h2(i + vec2(1, 1)), f.x), f.y);
}
void main() {
  vec3 dx = dFdx(vWorld), dy = dFdy(vWorld);
  vec3 n = normalize(cross(dx, dy));
  if (n.y < 0.0) n = -n;
  vec3 V = normalize(cameraPosition - vWorld);
  float h = vW.x;
  float day = 1.0 - 0.8 * uNight;
  // body: deep at the foot, turquoise as the wall rises, the sun shining through the thin crest
  vec3 body = mix(uDeep, uMid, smoothstep(0.08, 0.85, h));
  body = mix(body, uShallow * 1.25, smoothstep(0.6, 0.97, h) * 0.6);
  // the surge: silt, sand and wreckage
  body = mix(body, vec3(0.30, 0.25, 0.18) + uMid * 0.25, uMud * 0.75);
  float lam = max(0.0, dot(n, uSunDir));
  vec3 col = body * (0.45 + 0.75 * lam) * day;
  float fres = pow(1.0 - max(dot(n, V), 0.0), 4.0);
  col = mix(col, uFogColor * 1.05 * (0.35 + 0.65 * day), fres * 0.5 * (1.0 - uMud * 0.6));
  vec3 Hh = normalize(uSunDir + V);
  col += uSunColor * pow(max(dot(n, Hh), 0.0), 140.0) * 1.8 * day * (1.0 - uMud * 0.7);
  // foam: the crest, streaky, + whatever the shoaling face and the bore throw up
  vec2 ap = (vWorld.xz + uOrigin.xz) * (0.03 + uMud * 0.04);
  float nz = n2(ap + vec2(uTime * 0.21, -uTime * 0.17)) * 0.6 + n2(ap * 3.3 - uTime * (0.4 + uMud * 0.9)) * 0.4;
  float foam = smoothstep(0.8, 1.0, h + (nz - 0.5) * 0.3) * (0.55 + 0.45 * vW.y);
  foam = max(foam, smoothstep(0.35, 0.9, h) * vW.y * smoothstep(0.35, 0.75, nz));
  foam = max(foam, vW.y * smoothstep(0.45, 0.8, nz) * uMud);
  foam = clamp(foam, 0.0, 1.0);
  vec3 white = vec3(0.93, 0.96, 1.0) * (0.55 + 0.45 * lam) * (0.25 + 0.75 * day);
  col = mix(col, white, foam);
  float hz = hazeAmount(vDist, cameraPosition.y, vWorld.y, uFogFar);
  col = mix(col, uFogColor, hz);
  float a = smoothstep(0.0, 0.16, h) * vW.z;
  a = max(a, foam * vW.z);
  a = max(a, uMud * vW.z * 0.92);
  if (a < 0.01) discard;
  gl_FragColor = vec4(col, a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

export function makeWaveMaterial(name: string, mud: number): THREE.ShaderMaterial {
  const G = GLOBAL_UNIFORMS;
  return new THREE.ShaderMaterial({
    name,
    vertexShader: VS,
    fragmentShader: FS,
    transparent: true,
    depthWrite: true,
    side: THREE.DoubleSide,
    uniforms: {
      uDeep: { value: WATER_COLORS.deep },
      uMid: { value: WATER_COLORS.mid },
      uShallow: { value: WATER_COLORS.shallow },
      uSunDir: G.uSunDir,
      uSunColor: G.uSunColor,
      uNight: G.uNight,
      uTime: G.uTime,
      uFogColor: G.uFogColor,
      uFogFar: G.uFogFar,
      uOrigin: G.uOrigin,
      uMud: { value: mud },
      uTSquash: HORIZON_UNIFORMS.uTSquash,
      uTHaze: HORIZON_UNIFORMS.uTHaze,
      uHHaze: HORIZON_UNIFORMS.uHHaze,
    },
  });
}

/** A closed strip of n samples × m cross-section vertices (dynamic positions + aW), ONE draw call. */
export class WaveStrip {
  readonly mesh: THREE.Mesh;
  readonly geo: THREE.BufferGeometry;
  readonly P: Float32Array;
  readonly W: Float32Array;
  private pos: THREE.BufferAttribute;
  private aw: THREE.BufferAttribute;

  constructor(readonly n: number, readonly m: number, material: THREE.Material, name: string, renderOrder: number) {
    const g = (this.geo = new THREE.BufferGeometry());
    this.P = new Float32Array(n * m * 3);
    this.W = new Float32Array(n * m * 3);
    this.pos = new THREE.BufferAttribute(this.P, 3).setUsage(THREE.DynamicDrawUsage);
    this.aw = new THREE.BufferAttribute(this.W, 3).setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('position', this.pos);
    g.setAttribute('aW', this.aw);
    const idx = new Uint32Array(n * (m - 1) * 6);
    let k = 0;
    for (let i = 0; i < n; i++) {
      const i2 = (i + 1) % n;
      for (let j = 0; j < m - 1; j++) {
        const a = i * m + j, b = i2 * m + j, c = i * m + j + 1, d = i2 * m + j + 1;
        idx[k++] = a;
        idx[k++] = b;
        idx[k++] = c;
        idx[k++] = b;
        idx[k++] = d;
        idx[k++] = c;
      }
    }
    g.setIndex(new THREE.BufferAttribute(idx, 1));
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e9);
    const mesh = (this.mesh = new THREE.Mesh(g, material));
    mesh.name = name;
    mesh.frustumCulled = false;
    mesh.renderOrder = renderOrder;
    mesh.visible = false;
    mesh.userData.noOriginShift = true; // rebuilt every frame from ABSOLUTE data minus the live origin offset
    mesh.userData.owner = 'tsunami';
  }

  upload(): void {
    this.pos.needsUpdate = true;
    this.aw.needsUpdate = true;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geo.dispose();
  }
}
