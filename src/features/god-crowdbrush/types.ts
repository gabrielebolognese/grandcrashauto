/** G05 · Crowd brush: shared types (strokes are ABSOLUTE, members LOCAL). */

export type Shape = 'line' | 'block' | 'circle' | 'spray' | 'text';
export type Behaviour = 'stand' | 'dance' | 'cheer' | 'film' | 'march' | 'panic' | 'domino';
export type LookMode = 'random' | 'me' | 'teams' | 'uniform';

export const SHAPES: readonly { id: Shape; icon: string; label: string; key: string }[] = [
  { id: 'line', icon: '〰', label: 'Line', key: '1' },
  { id: 'block', icon: '▦', label: 'Block', key: '2' },
  { id: 'circle', icon: '◯', label: 'Circle', key: '3' },
  { id: 'spray', icon: '✺', label: 'Spray', key: '4' },
  { id: 'text', icon: '🔤', label: 'Text', key: '5' },
];

export const BEHAVIOURS: readonly { id: Behaviour; icon: string; label: string }[] = [
  { id: 'stand', icon: '🧍', label: 'Stand' },
  { id: 'cheer', icon: '🙌', label: 'Cheer' },
  { id: 'dance', icon: '💃', label: 'Dance' },
  { id: 'film', icon: '📱', label: 'Film' },
  { id: 'march', icon: '🥁', label: 'March' },
  { id: 'panic', icon: '😱', label: 'Panic' },
  { id: 'domino', icon: '🁢', label: 'Domino' },
];

export const LOOKS: readonly { id: LookMode; icon: string; label: string }[] = [
  { id: 'random', icon: '🎲', label: 'Random' },
  { id: 'me', icon: '🙋', label: 'Me' },
  { id: 'teams', icon: '🔴', label: 'Teams' },
  { id: 'uniform', icon: '👕', label: 'Uniform' },
];

export const isShape = (s: string): s is Shape => SHAPES.some((x) => x.id === s);
export const isBehaviour = (s: string): s is Behaviour => BEHAVIOURS.some((x) => x.id === s);
export const isLook = (s: string): s is LookMode => LOOKS.some((x) => x.id === s);

/**
 * Facing of the people in a stroke: 0 auto (by shape + behaviour), 1 toward the focus (the camera when painted),
 * 2 along the shape (its forward / the path), 3 random, 4 in (circle centre), 5 out.
 */
export type Facing = 0 | 1 | 2 | 3 | 4 | 5;

/**
 * One painted stroke, everything needed to rebuild it exactly (undo / redo / bookmarks): ABSOLUTE coordinates.
 *  - line: pts = the path (x, z pairs), w = spacing (m)
 *  - block: pts = [cx, cz], w × d = size (m), rot = its forward axis (0 = +Z)
 *  - circle: pts = [cx, cz], w = radius, d = rows (0 = filled disc)
 *  - spray: pts = (x, z, people) triples (one per emission), w = brush radius
 *  - text: pts = [cx, cz], w = cell (m), rot = the letters' up axis (away from the reader), word
 */
export interface StrokeDef {
  id: number;
  shape: Shape;
  beh: Behaviour;
  look: LookMode;
  seed: number;
  /** People (target; the shape may place fewer). */
  n: number;
  pts: number[];
  w: number;
  d: number;
  rot: number;
  face: Facing;
  word: string;
  /** ABSOLUTE focus point (the camera's ground point when painted): faces and phones point here. */
  fx: number;
  fz: number;
}

/** A placed person (LOCAL x/z, facing yaw; k = 0..1 order along the stroke for the pop-in wave). */
export interface Placement {
  x: number;
  z: number;
  yaw: number;
  k: number;
}
