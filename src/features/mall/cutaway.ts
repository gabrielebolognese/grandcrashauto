import * as THREE from 'three';

/**
 * T5-N05 · the indoor cutaway: every mall material shares these uniforms. Fragments above `uCutY` inside the capsule
 * from the player to the camera (radius uCutR) are discarded: the floor above never hides the car, whatever the chase
 * cam does (no extra draw). `uStrobe` (0..1) turns the lamp panels (aLamp = 1) red for the lockdown; `uTime` drives
 * the escalator steps and the fountain.
 */
export const CUT = {
  uCutA: { value: new THREE.Vector3(0, -1e5, 0) },
  uCutB: { value: new THREE.Vector3(0, -1e5, 0) },
  uCutR: { value: 1.9 },
  uCutY: { value: 1e5 },
  uStrobe: { value: 0 },
  uMallTime: { value: 0 },
};

const VS_HEAD = /* glsl */ `
varying vec3 vMallW;
`;
const VS_BODY = /* glsl */ `
{
  vec4 mcW = vec4( transformed, 1.0 );
  #ifdef USE_BATCHING
    mcW = batchingMatrix * mcW;
  #endif
  #ifdef USE_INSTANCING
    mcW = instanceMatrix * mcW;
  #endif
  vMallW = ( modelMatrix * mcW ).xyz;
}
`;
const FS_HEAD = /* glsl */ `
varying vec3 vMallW;
uniform vec3 uCutA;
uniform vec3 uCutB;
uniform float uCutR;
uniform float uCutY;
`;
const FS_CUT = /* glsl */ `
if ( vMallW.y > uCutY ) {
  vec3 mba = uCutB - uCutA;
  vec3 mpa = vMallW - uCutA;
  float mh = clamp( dot( mpa, mba ) / max( dot( mba, mba ), 1e-4 ), 0.0, 1.0 );
  if ( length( mpa - mba * mh ) < uCutR ) discard;
}
`;

function patchCut(mat: THREE.Material, key: string, extra?: (s: THREE.WebGLProgramParametersWithUniforms) => void): void {
  mat.onBeforeCompile = (s) => {
    s.uniforms.uCutA = CUT.uCutA;
    s.uniforms.uCutB = CUT.uCutB;
    s.uniforms.uCutR = CUT.uCutR;
    s.uniforms.uCutY = CUT.uCutY;
    s.vertexShader = s.vertexShader.replace('#include <common>', `#include <common>\n${VS_HEAD}`).replace('#include <project_vertex>', `#include <project_vertex>\n${VS_BODY}`);
    s.fragmentShader = s.fragmentShader.replace('#include <common>', `#include <common>\n${FS_HEAD}`).replace('#include <clipping_planes_fragment>', `#include <clipping_planes_fragment>\n${FS_CUT}`);
    extra?.(s);
  };
  mat.customProgramCacheKey = () => key;
}

let shell: THREE.MeshStandardMaterial | null = null;
let glass: THREE.MeshStandardMaterial | null = null;
let lamps: THREE.MeshBasicMaterial | null = null;
let water: THREE.MeshStandardMaterial | null = null;

/** Opaque structure (vertex colours): shell, columns, walkways, vault frame, shutters, tree, props. */
export function shellMaterial(): THREE.MeshStandardMaterial {
  if (shell) return shell;
  const m = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.78, metalness: 0.04, flatShading: true });
  m.name = 'mall.shell';
  patchCut(m, 'mall.shell');
  shell = m;
  return m;
}

/** Glass panes (instanced, instance colours). */
export function glassMaterial(): THREE.MeshStandardMaterial {
  if (glass) return glass;
  const m = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.06, metalness: 0.35, transparent: true, opacity: 0.32, side: THREE.DoubleSide, depthWrite: false });
  m.name = 'mall.glass';
  patchCut(m, 'mall.glass');
  glass = m;
  return m;
}

/** Shop signs + ceiling lamp panels (canvas atlas, unlit); aLamp = 1 vertices strobe red in a lockdown. */
export function lampMaterial(map: THREE.Texture): THREE.MeshBasicMaterial {
  if (lamps) {
    lamps.map = map;
    return lamps;
  }
  const m = new THREE.MeshBasicMaterial({ map, vertexColors: true });
  m.name = 'mall.lamps';
  patchCut(m, 'mall.lamps', (s) => {
    s.uniforms.uStrobe = CUT.uStrobe;
    s.vertexShader = s.vertexShader.replace('#include <common>', '#include <common>\nattribute float aLamp;\nvarying float vLamp;').replace('#include <begin_vertex>', '#include <begin_vertex>\nvLamp = aLamp;');
    s.fragmentShader = s.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform float uStrobe;\nvarying float vLamp;')
      .replace('#include <map_fragment>', '#include <map_fragment>\ndiffuseColor.rgb = mix( diffuseColor.rgb, vec3( 2.2, 0.08, 0.05 ), vLamp * uStrobe );');
  });
  lamps = m;
  return m;
}

/** Fountain water (transparent, gently animated normals through uMallTime). */
export function waterMaterial(): THREE.MeshStandardMaterial {
  if (water) return water;
  const m = new THREE.MeshStandardMaterial({ color: 0x6fd3e6, roughness: 0.05, metalness: 0.1, transparent: true, opacity: 0.72, depthWrite: false });
  m.name = 'mall.water';
  patchCut(m, 'mall.water', (s) => {
    s.uniforms.uMallTime = CUT.uMallTime;
    s.vertexShader = s.vertexShader
      .replace('#include <common>', '#include <common>\nuniform float uMallTime;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\ntransformed.y += sin( position.x * 1.7 + uMallTime * 3.1 ) * cos( position.z * 1.3 + uMallTime * 2.3 ) * 0.05;');
  });
  water = m;
  return m;
}
