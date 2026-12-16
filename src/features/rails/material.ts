import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';

/**
 * R03 · ONE material for everything the railways draw (wagons, bogies, track, embankments, bridges): one program.
 * Geometry (GeoBuilder 'prop' mode): `color` vertex colour, `aMat` = (tint mask, emissive code, unused, surface class).
 * Per instance: `aLive` = (livery rgb, char 0..1). Emissive codes: 1 = windows (lit at night), 2 = headlights (always),
 * 3 = red marker / tail lamps. Surface: 0 matte, 1 gloss paint, 2 metal, 3 glass.
 */

let shared: THREE.MeshStandardMaterial | null = null;

export function railMaterial(): THREE.MeshStandardMaterial {
  if (shared) return shared;
  const m = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.7, metalness: 0.1 });
  m.name = 'rails.material';
  m.onBeforeCompile = (sh) => {
    sh.uniforms.uNight = GLOBAL_UNIFORMS.uNight;
    sh.vertexShader = sh.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
attribute vec4 aMat;
attribute vec4 aLive;
varying vec4 vRMat;
varying float vRChar;`,
      )
      .replace(
        '#include <color_vertex>',
        `#include <color_vertex>
vColor.rgb *= mix(vec3(1.0), aLive.rgb, aMat.x);
vRMat = aMat;
vRChar = aLive.w;`,
      );
    sh.fragmentShader = sh.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
uniform float uNight;
varying vec4 vRMat;
varying float vRChar;`,
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.045, 0.04, 0.036), clamp(vRChar, 0.0, 1.0) * 0.88);`,
      )
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
roughnessFactor = vRMat.w > 2.5 ? 0.06 : vRMat.w > 1.5 ? 0.32 : vRMat.w > 0.5 ? 0.28 : 0.82;
roughnessFactor = mix(roughnessFactor, 0.95, clamp(vRChar, 0.0, 1.0));`,
      )
      .replace(
        '#include <metalnessmap_fragment>',
        `#include <metalnessmap_fragment>
metalnessFactor = vRMat.w > 2.5 ? 0.4 : vRMat.w > 1.5 ? 0.85 : vRMat.w > 0.5 ? 0.18 : 0.02;`,
      )
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
{
  float code = vRMat.y;
  float alive = 1.0 - clamp(vRChar * 1.5, 0.0, 1.0);
  if (code > 0.5 && code < 1.5) totalEmissiveRadiance += vec3(1.0, 0.8, 0.5) * uNight * 1.3 * alive;
  else if (code > 1.5 && code < 2.5) totalEmissiveRadiance += vec3(1.0, 0.95, 0.82) * (0.6 + uNight * 2.4) * alive;
  else if (code > 2.5) totalEmissiveRadiance += vec3(1.0, 0.12, 0.08) * (0.4 + uNight * 1.8) * alive;
}`,
      );
  };
  m.customProgramCacheKey = () => 'rails.material.v1';
  shared = m;
  return m;
}

/** Per-instance (livery, char) attribute for `cap` instances, filled with white / not charred. */
export function liveAttr(cap: number): THREE.InstancedBufferAttribute {
  const a = new Float32Array(cap * 4);
  for (let i = 0; i < cap; i++) {
    a[i * 4] = a[i * 4 + 1] = a[i * 4 + 2] = 1;
  }
  const attr = new THREE.InstancedBufferAttribute(a, 4);
  attr.setUsage(THREE.DynamicDrawUsage);
  return attr;
}

/** An InstancedMesh of `geo` (gets its own aLive) with the shared material, top-level-safe (noOriginShift). */
export function railMesh(geo: THREE.BufferGeometry, cap: number, name: string): THREE.InstancedMesh {
  geo.setAttribute('aLive', liveAttr(cap));
  const mesh = new THREE.InstancedMesh(geo, railMaterial(), cap);
  mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  mesh.count = 0;
  mesh.name = name;
  mesh.frustumCulled = false;
  mesh.userData.noOriginShift = true;
  mesh.userData.owner = 'rails';
  return mesh;
}

export function disposeRailMaterial(): void {
  shared?.dispose();
  shared = null;
}
