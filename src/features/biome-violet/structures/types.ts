import type * as THREE from 'three';
import type { VioletSiteKind } from '../../../terrain/gen/violetSites';

/**
 * B14-b · A built violet structure (walkway, lodge, dome, arch, pillar garden). Built by the streamer in ctx.tasks
 * slices (`build()` yields between chunks of work), then updated every frame while it stands within view. Same shape
 * as S01's StructureInstance (root top-level, dispose, setHidden) so W05 can adopt the builders later.
 */
export interface VStructure {
  readonly kind: VioletSiteKind;
  /** 'walkway.12_-40' … (place / command ids). */
  readonly key: string;
  /** Display name ("Lantern Walk", "Glass Lodge"…). */
  readonly name: string;
  /** ABSOLUTE centre. */
  readonly ax: number;
  readonly az: number;
  /** Sliced build: yield between chunks (≤ ~1–2 ms each); returns false to give up (site unusable). */
  build(): Generator<void, boolean, void>;
  /** Every frame while built (game dt). */
  update(dt: number): void;
  /** Fixed 60 Hz step before physics (rope bridges). */
  fixedUpdate?(dt: number): void;
  /** Floating origin: LOCAL state this structure caches (top-level objects / colliders are moved by core). */
  shift(dx: number, dz: number): void;
  /** A weapon ray (LOCAL origin, unit dir): pods / panes on it react. */
  ray?(o: THREE.Vector3, d: THREE.Vector3): void;
  /** The player passes (LOCAL position, speed m/s, mass kg: 0 = not standing on anything). */
  touch?(p: THREE.Vector3, speed: number, mass: number): void;
  /** D01 restored the world: back to intact. */
  restore(): void;
  setHidden(on: boolean): void;
  dispose(): void;
  /** One status line (commands). */
  info(): string;
  /** Where to stand to see it (ABSOLUTE x/z, heading deg 0 = north, agl m). */
  view(): { x: number; z: number; heading: number; agl: number };
}
