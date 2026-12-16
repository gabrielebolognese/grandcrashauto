import type * as THREE from 'three';
import type { Appearance, LookPreset } from '../../npc/appearance';
import type { NpcUniforms } from '../../npc/material';
import type { Animator } from './Animator';

/** A look for a pooled character: an explicit Appearance or a ready-made preset (deterministic per seed). */
export type CharacterLook = Appearance | LookPreset;

export interface CharacterSpec {
  look?: CharacterLook;
  /** Seed for preset looks (same seed = same person). */
  seed?: number;
  /** Shadows (real at close range on quality with shadows, blob elsewhere). Default true. */
  shadow?: boolean;
  /** Heads snap toward big blasts (rubberneck). Default true; heroes and ragdolls usually turn it off. */
  rubberneck?: boolean;
  /** Starting clip (clip names of src/npc/clips.ts CLIP). Default 'idle'. */
  clip?: string;
}

/**
 * One pooled procedural human. The OWNER writes its LOCAL world matrix (feet origin, yaw/tilt included, no scale:
 * the pool applies the body scale) whenever it moves; the pool shifts stored matrices on 'originShift'.
 */
export interface CharacterHandle {
  readonly id: number;
  readonly alive: boolean;
  readonly appearance: Appearance;
  /** The current LOCAL world matrix (read-only view; use setMatrix / setPose to change it). */
  readonly matrix: THREE.Matrix4;
  setMatrix(m: THREE.Matrix4): void;
  /** Upright placement: feet at (x, y, z) LOCAL, facing yaw (0 = +Z). */
  setPose(x: number, y: number, z: number, yaw: number): void;
  /** Play a clip (crossfade `fade` s, speed `rate`; same clip again only restarts with restart = true). */
  play(clip: string, fade?: number, rate?: number, restart?: boolean): void;
  readonly clip: string;
  /** The current one-shot clip has finished (loops: never). */
  readonly clipDone: boolean;
  /**
   * The CPU animator (lean, aimArm, headLook, hitSpring…) while this character is within the live distance and the
   * live budget has room; null otherwise (it then plays its baked clip: nothing pops). Call it every frame you use
   * layers: a character not asked for 1 s gives its live row back.
   */
  live(): Animator | null;
  /** Head yaw / pitch override in radians (+yaw = its left, +pitch = down) at every LOD; null = automatic. */
  setHeadLook(yaw: number | null, pitch?: number): void;
  visible: boolean;
  /** Soot 0..1 (darkens skin and clothes toward charcoal by up to 60 %); fades out over 60 s. */
  setSoot(k: number): void;
  readonly soot: number;
  /** Render a row someone else writes (C03 ragdolls: acquireRow/writeRow), -1 = back to clips. */
  useRow(row: number): void;
  /** Camera distance (m) and LOD (0 hero, 1 mid, 2 far, -1 not drawn) at the last pool update. */
  readonly distance: number;
  readonly lod: number;
  /** H04: extra iCol1.w flag bits OR-ed into the look (KI_HAIR_BIT from src/npc/material.ts = floating glowing hair); 0 = none. */
  setFlagBits?(bits: number): void;
  /** C02: wear another look in place (colours, parts, build, height). */
  setLook?(app: Appearance): void;
  /** C02: cape lift 0 (hanging still) … 1 (streaming behind at ~20 m/s); flutter is added in the shader. */
  setCape?(k: number): void;
  dispose(): void;
}

/** H04: a pooled character drawn a second time with another material (the hero's aura shell). */
export interface CharacterShell {
  /** The 1-instance mesh (a child of the pool root; the material is the caller's). */
  readonly mesh: THREE.InstancedMesh;
  /** The character it mirrors every frame (null = hidden). */
  target: CharacterHandle | null;
  /** Drawn at the last pool update. */
  readonly drawn: boolean;
  dispose(): void;
}

export interface CharacterStats {
  /** Characters posed on the CPU this frame (Animator). */
  live: number;
  /** Live texture rows in use (Animator + C03). */
  rows: number;
  /** Frozen texture rows in use (C03 settled ragdolls). */
  frozenRows: number;
  /** Pooled characters (alive handles). */
  instances: number;
  /** Instances drawn this frame per LOD (hero, mid, far). */
  drawn: [number, number, number];
  /** Draw calls this frame (≤ 4). */
  drawCalls: number;
  /** Bytes uploaded to the live/frozen textures this frame. */
  uploadBytes: number;
}

/** C01 character system: `ctx.characters` (also `ctx.features.characters`). */
export interface ICharacters {
  create(spec?: CharacterSpec): CharacterHandle;
  /** Raw pose rows for C03 ragdolls: a global row index (-1 = none free). */
  acquireRow(frozen?: boolean): number;
  releaseRow(row: number): void;
  /** Write model-space bone matrices (fkPose layout) into a row. */
  writeRow(row: number, world: readonly THREE.Matrix4[]): void;
  /** X-ray: characters within radius render as dark silhouettes with an electric rim for `seconds` (lightning). */
  xray(center: THREE.Vector3, radius: number, seconds: number): void;
  readonly stats: CharacterStats;
  /** H04: draw one character again with `material` (an aura shell sharing the skinning): +1 draw call while drawn. */
  shell?(material: THREE.Material): CharacterShell;
  /** H08: the hero-LOD skinned geometry (share its buffers like a shell; never dispose them). */
  skinGeometry?(): THREE.BufferGeometry;
  /** H08: copy what `target` drew last frame (matrix → m16, iAnimA/iAnimB/iCol0/iCol1/iExtra → a20); a live pose is
   *  copied into `row` (acquireRow) so the copy stays frozen. False = not drawn. */
  snapshot?(target: CharacterHandle, row: number, m16: Float32Array, a20: Float32Array): boolean;
  /** The uniforms every pedestrian material shares (H04 sets uNpcAura, the ki-hair glow). */
  readonly uniforms?: NpcUniforms;
  /**
   * C02: the look the player's on-foot body ('player') / the hero ('hero') wears; null = their own (the coral-topped
   * walker, Kestrel). Emits 'characters.look' so the walker avatar and the hero switch at once.
   */
  setDefaultLook?(kind: DefaultLookKind, look: Appearance | null): void;
  /** C02: the custom look set for 'player' / 'hero' (a copy), null = their own. */
  defaultLook?(kind: DefaultLookKind): Appearance | null;
}

/** C02: whose default look (`setDefaultLook`). */
export type DefaultLookKind = 'player' | 'hero';

declare module '../../core/events' {
  interface GameEvents {
    /** C02: the default look of the walker ('player') or the hero changed (read it with characters.defaultLook). */
    'characters.look': { kind: DefaultLookKind };
  }
}

declare module '../../game/contracts' {
  interface GameContext {
    /** C01 · pooled procedural humans with a live pose path (feature 'characters'). Optional: features may be off. */
    characters?: ICharacters;
  }
}
