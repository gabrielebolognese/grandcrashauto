import { LivePoses } from '../features/characters/LivePoses';
import { bakeClips, type BakedClips } from './clips';
import { makeNpcUniforms, type NpcUniforms } from './material';

/**
 * The ONE shared pedestrian skin of the session (C01): baked clip texture + clip table, the NpcUniforms object every
 * pedestrian-style material uses (NPCs, static crowds, the player avatar, cabin people, the C01 character pool, C03
 * ragdolls) and the live/frozen pose rows. Ref-counted: the first acquire bakes, the last release disposes.
 */
export interface NpcSkin {
  readonly baked: BakedClips;
  readonly uniforms: NpcUniforms;
  readonly live: LivePoses;
}

let shared: (NpcSkin & { refs: number }) | null = null;

export function acquireNpcSkin(mobile: boolean): NpcSkin {
  if (!shared) {
    const baked = bakeClips();
    const live = new LivePoses(mobile);
    const uniforms = makeNpcUniforms(baked.texture, { live: live.live, frozen: live.frozen, liveRows: live.liveRows });
    shared = { baked, uniforms, live, refs: 0 };
  }
  shared.refs++;
  return shared;
}

/** The shared skin if someone holds it (no ref taken). */
export function peekNpcSkin(): NpcSkin | null {
  return shared;
}

export function releaseNpcSkin(): void {
  if (!shared) return;
  shared.refs--;
  if (shared.refs > 0) return;
  shared.baked.texture.dispose();
  shared.live.dispose();
  shared = null;
}
