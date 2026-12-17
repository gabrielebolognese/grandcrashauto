import type * as THREE from 'three';

/**
 * T2-N02 · Camera followers: objects that track the MAIN camera every frame (the ocean grid, rain / snow volumes, sky
 * domes centred by hand) are moved to a second camera for its pass and back afterwards. Owners register theirs:
 *
 *   const off = registerCameraFollower(mesh, (cam) => mesh.position.set(cam.position.x, level, cam.position.z));
 *
 * `apply(cam)` places the object for `cam`; the PiP pass calls it with each inset camera, then once with the main
 * camera to put it back. Objects that follow `onBeforeRender` (env Sky) or read `cameraPosition` in their shader
 * (env Clouds) need nothing. Env registers its own (Environment.registerPipFollowers); the name lists below are empty.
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
 * Env meshes snapped to the main camera's XZ by name: the pass offsets them by (inset − main) camera XZ, rounded to
 * `snap` m, and restores the exact position after. Empty since env registers its own followers (ocean + far seas,
 * precip volume, ambient particles, lens drops: Environment.registerPipFollowers). Kept as a fallback hook.
 */
// T3 hook (ASK-T2-mxqs0yqi): env now calls registerCameraFollower itself, the by-name fallback is off
export const FOLLOW_BY_NAME: readonly { name: string; snap: number }[] = [];
/** Hidden during an inset pass (they only make sense around the main camera). */
export const HIDE_BY_NAME: readonly string[] = [];
