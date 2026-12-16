import type * as THREE from 'three';

/**
 * T2-N02 · Camera followers: objects that track the MAIN camera every frame (the ocean grid, rain / snow volumes, sky
 * domes centred by hand) are moved to a second camera for its pass and back afterwards. Owners register theirs:
 *
 *   const off = registerCameraFollower(mesh, (cam) => mesh.position.set(cam.position.x, level, cam.position.z));
 *
 * `apply(cam)` places the object for `cam`; the PiP pass calls it with each inset camera, then once with the main
 * camera to put it back. Objects that follow `onBeforeRender` (env Sky) or read `cameraPosition` in their shader
 * (env Clouds) need nothing. Until env registers its own, the pass handles a name list (`TODO(T2-N02)` below).
 */
export interface CameraFollower {
  obj: THREE.Object3D;
  apply(cam: THREE.Camera): void;
}

const list: CameraFollower[] = [];

export function registerCameraFollower(obj: THREE.Object3D, apply: (cam: THREE.Camera) => void): () => void {
  const f: CameraFollower = { obj, apply };
  list.push(f);
  return () => {
    const i = list.indexOf(f);
    if (i >= 0) list.splice(i, 1);
  };
}

export function cameraFollowers(): readonly CameraFollower[] {
  return list;
}

/**
 * TODO(T2-N02): replace with T3's registerCameraFollower calls. Env meshes snapped to the main camera's XZ by name:
 * the pass offsets them by (inset − main) camera XZ, rounded to `snap` m, and restores the exact position after.
 */
export const FOLLOW_BY_NAME: readonly { name: string; snap: number }[] = [
  { name: 'env.ocean', snap: 32 },
  { name: 'env.ocean.far', snap: 32 },
];
/** Hidden during an inset pass (they only make sense around the main camera). */
export const HIDE_BY_NAME: readonly string[] = ['env.precip'];
