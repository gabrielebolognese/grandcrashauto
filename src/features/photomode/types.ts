/** G15 shared types + constants (no imports: View.ts and Photo.ts both use them). */
export type PhotoMode = 'off' | 'free' | 'drone';
export type MaskId = 'off' | '2.39' | '1.85' | '4:3' | '9:16';
export const MASKS: MaskId[] = ['off', '2.39', '1.85', '4:3', '9:16'];
export const MASK_RATIO: Record<MaskId, number> = { off: 0, '2.39': 2.39, '1.85': 1.85, '4:3': 4 / 3, '9:16': 9 / 16 };
/** FR-0001 tracking shot: where the camera rides, as an angle from his front toward his right (rad). */
export type TrackAngle = 'side' | 'left' | 'behind' | 'front' | 'low';
export const TRACK_ANGLE: Record<TrackAngle, number> = { front: 0, low: 0.6, side: Math.PI / 2, behind: Math.PI, left: -Math.PI / 2 };
export const APERTURES = [1.4, 2, 2.8, 4, 5.6, 8, 11, 16, 22];

export function fmtDist(m: number): string {
  return m >= 1000 ? `${(m / 1000).toFixed(m >= 10000 ? 0 : 1)} km` : m >= 10 ? `${Math.round(m)} m` : `${m.toFixed(1)} m`;
}
