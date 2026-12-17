import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { InstancedPool } from '../../core/InstancedPool';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { BC, qKey } from './config';

/**
 * T4-N03 · the crystal look: ONE InstancedPool of hexagonal spires (two LOD bands, instance colour = hue variant) and
 * a small pool for the flying pieces / crown segments. Geometry is a unit hex prism (circumradius 1, base at y = 0)
 * with a pointed tip at y = 1 and a flat face toward −Z (the face that points UP on a spire leaning toward +Z: ramps).
 * Material: lit, iridescent fresnel, glow bands sliding up, emissive at night; the resonance (`uSingF`, one vec4 per
 * field: LOCAL centre x / z, radius, sing 0..1) lights crack lines and makes the crystal shiver.
 */

export const SING_UNIFORMS = {
  uSingF: { value: [new THREE.Vector4(), new THREE.Vector4(), new THREE.Vector4()] },
};

/** Unit hex spire: `rings` side segments up to the shoulder, then the tip. Non-indexed (flat shading). */
export function spireGeometry(rings: number, shoulder = 0.8): THREE.BufferGeometry {
  const pos: number[] = [];
  const ring = (y: number, r: number): number[][] => {
    const out: number[][] = [];
    for (let k = 0; k < 6; k++) {
      const a = (k * Math.PI) / 3 + Math.PI / 6;
      out.push([Math.sin(a) * r, y, Math.cos(a) * r]);
    }
    return out;
  };
  const quad = (a: number[], b: number[], c: number[], d: number[]): void => {
    pos.push(...a, ...b, ...c, ...a, ...c, ...d);
  };
  let lower = ring(0, 1);
  for (let s = 1; s <= rings; s++) {
    const y = (shoulder * s) / rings;
    const r = 1 - 0.08 * (s / rings); // a slight taper
    const upper = ring(y, r);
    for (let k = 0; k < 6; k++) {
      const k2 = (k + 1) % 6;
      quad(lower[k], lower[k2], upper[k2], upper[k]);
    }
    lower = upper;
  }
  const tip = [0, 1, 0];
  for (let k = 0; k < 6; k++) {
    const k2 = (k + 1) % 6;
    pos.push(...lower[k], ...lower[k2], ...tip);
  }
  // winding: (lower k, lower k+1, upper) is CCW seen from outside (checked: cross product points out)
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.computeVertexNormals();
  g.computeBoundingSphere();
  g.computeBoundingBox();
  return g;
}

export function makeSpireMaterial(): THREE.MeshStandardMaterial {
  const m = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.14, metalness: 0.15, flatShading: true });
  m.onBeforeCompile = (shader) => {
    shader.uniforms.uTime = GLOBAL_UNIFORMS.uTime;
    shader.uniforms.uNight = GLOBAL_UNIFORMS.uNight;
    shader.uniforms.uSingF = SING_UNIFORMS.uSingF;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nuniform float uTime;\nuniform vec4 uSingF[3];\nvarying float vH;\nvarying float vSing;\nvarying float vSeed;')
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
  vH = position.y;
  #ifdef USE_INSTANCING
    vec4 iw = modelMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0);
    float isx = length(instanceMatrix[0].xyz);
  #else
    vec4 iw = modelMatrix * vec4(0.0, 0.0, 0.0, 1.0);
    float isx = 1.0;
  #endif
  vSeed = fract(sin(dot(iw.xz, vec2(12.9898, 78.233))) * 43758.5453);
  vSing = 0.0;
  for (int k = 0; k < 3; k++) {
    vec2 dd = iw.xz - uSingF[k].xy;
    float rr = uSingF[k].z;
    if (rr > 0.0 && dot(dd, dd) < rr * rr) vSing = max(vSing, uSingF[k].w);
  }
  float wob = sin(uTime * 53.0 + vSeed * 40.0 + position.y * 9.0) * 0.04 * vSing / max(isx, 0.25);
  transformed.x += wob;
  transformed.z += wob * 0.6;`,
      );
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform float uTime;\nuniform float uNight;\nvarying float vH;\nvarying float vSing;\nvarying float vSeed;')
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
  {
    vec3 base = diffuseColor.rgb;
    float graze = 1.0 - abs(dot(normalize(vViewPosition), normal));
    float band = pow(max(0.0, sin((vH * 3.0 - uTime * 0.35 - vSeed) * 6.2831)), 18.0);
    vec3 irid = 0.5 + 0.5 * cos(6.2831 * (graze * 0.9 + uTime * 0.04 + vSeed + vec3(0.0, 0.33, 0.67)));
    float tip = smoothstep(0.7, 1.0, vH);
    totalEmissiveRadiance += base * ((0.18 + 0.85 * uNight) * (0.45 + band * 1.6) + tip * 0.35);
    totalEmissiveRadiance += irid * graze * graze * 0.42;
    float lines = pow(abs(sin(vH * 37.0 + vSeed * 9.0 - uTime * (2.0 + 10.0 * vSing))), 60.0);
    totalEmissiveRadiance += (vec3(1.0, 0.92, 1.25) * lines * 4.0 + base * 1.6) * vSing * vSing;
  }`,
      );
  };
  m.customProgramCacheKey = () => 'gca-bloom-spire';
  return m;
}

export class Spires {
  readonly pool: InstancedPool;
  readonly pieces: InstancedPool;
  readonly near: THREE.BufferGeometry;
  readonly far: THREE.BufferGeometry;
  readonly material: THREE.MeshStandardMaterial;

  constructor(ctx: GameContext) {
    this.near = spireGeometry(3);
    this.far = spireGeometry(1);
    this.material = makeSpireMaterial();
    const cap = BC.capacity[qKey(ctx.quality.level)];
    this.pool = new InstancedPool({
      owner: 'bloom',
      name: 'bloom.spires',
      geometry: this.near,
      material: this.material,
      capacity: cap,
      lods: [{ geometry: this.far, distance: BC.lodDistance }],
      maxDistance: BC.maxDraw,
      colors: true,
      castShadow: true,
      receiveShadow: true,
      ctx,
    });
    this.pieces = new InstancedPool({
      owner: 'bloom',
      name: 'bloom.piece',
      geometry: this.near,
      material: this.material,
      capacity: 64,
      colors: true,
      castShadow: true,
      ctx,
    });
    ctx.engine.scene.add(this.pool.object, this.pieces.object);
  }

  dispose(ctx: GameContext): void {
    ctx.engine.scene.remove(this.pool.object, this.pieces.object);
    this.pool.dispose();
    this.pieces.dispose();
    this.near.dispose();
    this.far.dispose();
    this.material.dispose();
  }
}
