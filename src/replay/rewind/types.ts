/**
 * T2-N05 · Rewind contract for controllables (OPTIONAL, add-only augmentation of `Playable`). A playable that has it
 * is rewound EXACTLY by its owner instead of T2's fallback (car: the chassis body + a rebuild when it blew up after
 * the cursor; other modes: `place()` on release). No allocation: the rewind keeps a preallocated Float64Array ring and
 * hands the owner a window of it.
 *  - `rewindFloats` floats per sample (≤ 32), sampled at 30 Hz game time while the playable is active;
 *  - `rewindWrite(buf, o)`: write the controllable state (pose, velocities, damage level, throttle, gear, fuel, the
 *    plane's broken parts, the hero's charge…) into buf[o … o + rewindFloats);
 *  - `rewindRead(buf, o, final)`: pose from it. final = false while scrubbing (time stands still: set the pose /
 *    visuals only, no forces), true on release (restore everything: physics resumes from here next step).
 * The rewind never crosses a Become / teleport / reset (the playable is the same for every sample it reads back).
 */
export interface IRewindable {
  readonly rewindFloats: number;
  rewindWrite(buf: Float64Array, o: number): void;
  rewindRead(buf: Float64Array, o: number, final: boolean): void;
}

export const REWIND_PLAYER_FLOATS = 32;

declare module '../../game/registry' {
  interface Playable {
    /** T2-N05 rewind (optional): see src/replay/rewind/types.ts. */
    readonly rewindable?: IRewindable;
  }
}
