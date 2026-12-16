/**
 * B14 · lantern tree dimensions shared by its builder (builders/lanternTree.ts) and the live pods
 * (src/features/biome-violet/pods.ts derives every pod from the tree instances: base + yaw-rotated offset × scale).
 * A LEAF (no imports): features must not import builders/ for constants.
 */
export const LANTERN_H0 = 20;
/** Pod radius at scale 1 (m). */
export const LANTERN_POD_R = 0.6;

/** The three crooked branches (bearing a, base height y, tilt th from vertical, length len) at scale 1. */
export const LANTERN_BRANCHES: readonly { readonly a: number; readonly y: number; readonly th: number; readonly len: number }[] = [
  { a: 0.45, y: 10.2, th: 0.95, len: 4.4 },
  { a: 0.45 + 2.0944, y: 11.6, th: 0.85, len: 3.8 },
  { a: 0.45 + 4.1888, y: 12.8, th: 1.05, len: 3.4 },
];
/** Point at fraction f along a branch (model space, scale 1). */
export const lanternBranchTip = (b: (typeof LANTERN_BRANCHES)[number], f: number): [number, number, number] => [
  Math.sin(b.th) * Math.cos(b.a) * b.len * f,
  b.y + Math.cos(b.th) * b.len * f,
  Math.sin(b.th) * Math.sin(b.a) * b.len * f,
];

/** Pod centres (model space, scale 1): under each branch tip, half-way along each branch, one near branch 0's base. */
export const LANTERN_PODS: readonly (readonly [number, number, number])[] = (() => {
  const out: [number, number, number][] = [];
  for (const b of LANTERN_BRANCHES) {
    const t = lanternBranchTip(b, 1);
    out.push([t[0], t[1] - 1.5, t[2]]);
    const m = lanternBranchTip(b, 0.55);
    out.push([m[0], m[1] - 1.0, m[2]]);
  }
  const s = lanternBranchTip(LANTERN_BRANCHES[0], 0.25);
  out.push([s[0], s[1] - 0.9, s[2]]);
  return out;
})();
