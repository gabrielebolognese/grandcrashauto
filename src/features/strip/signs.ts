import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { sharedMaterial } from '../../core/materials';
import { GL, SG } from './geo';
import type { SignDef, SignShape } from './layout';

/**
 * T5-N04 · Neon signs: a small vector library (all drawn in code, original), the sign frame (lattice pylon + backing
 * panel + bulb border, one BatchedMesh geometry per sign) and the tube list (one instanced prism per polyline segment;
 * every sign on a strip shares ONE InstancedMesh). Sign frame: origin at the pylon foot, panel in the x-y plane facing
 * −Z (toward the welcome end: what you see driving down the strip), hinge axis = Z at the foot.
 */

type Poly = number[][];

const circle = (cx: number, cy: number, r: number, n = 12, a0 = 0, a1 = Math.PI * 2): Poly => {
  const out: Poly = [];
  for (let k = 0; k <= n; k++) {
    const a = a0 + ((a1 - a0) * k) / n;
    out.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r]);
  }
  return out;
};

const star = (cx: number, cy: number, R: number, r: number, n = 5, rot = Math.PI / 2): Poly => {
  const out: Poly = [];
  for (let k = 0; k <= n * 2; k++) {
    const a = rot + (k / (n * 2)) * Math.PI * 2;
    const rr = k % 2 ? r : R;
    out.push([cx + Math.cos(a) * rr, cy + Math.sin(a) * rr]);
  }
  return out;
};

const heart = (cx: number, cy: number, s: number, n = 20): Poly => {
  const out: Poly = [];
  for (let k = 0; k <= n; k++) {
    const t = (k / n) * Math.PI * 2;
    const x = 16 * Math.pow(Math.sin(t), 3);
    const y = 13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t);
    out.push([cx + (x / 17) * s, cy + (y / 17) * s]);
  }
  return out;
};

/** Stroke font (unit cell 0..1 × 0..1.4) for the welcome sign. */
const FONT: Record<string, Poly[]> = {
  J: [[[0.9, 1.4], [0.9, 0.3], [0.7, 0], [0.25, 0], [0.05, 0.3]]],
  A: [[[0, 0], [0.5, 1.4], [1, 0]], [[0.22, 0.6], [0.78, 0.6]]],
  C: [[[1, 1.15], [0.75, 1.4], [0.25, 1.4], [0, 1.05], [0, 0.35], [0.25, 0], [0.75, 0], [1, 0.25]]],
  K: [[[0, 0], [0, 1.4]], [[1, 1.4], [0, 0.6], [1, 0]]],
  P: [[[0, 0], [0, 1.4], [0.75, 1.4], [1, 1.15], [1, 0.85], [0.75, 0.62], [0, 0.62]]],
  O: [[[0.25, 0], [0.75, 0], [1, 0.35], [1, 1.05], [0.75, 1.4], [0.25, 1.4], [0, 1.05], [0, 0.35], [0.25, 0]]],
  T: [[[0, 1.4], [1, 1.4]], [[0.5, 1.4], [0.5, 0]]],
};

function text(s: string, cx: number, cy: number, h: number): Poly[] {
  const out: Poly[] = [];
  const w = h / 1.4, gap = w * 0.35;
  const total = s.length * w + (s.length - 1) * gap;
  let x = cx - total / 2;
  for (const ch of s) {
    for (const p of FONT[ch] ?? []) out.push(p.map((q) => [x + q[0] * w, cy - h / 2 + q[1] * (h / 1.4)]));
    x += w + gap;
  }
  return out;
}

/** Shape polylines in panel units (x, y ∈ [−1, 1]) + which colour each uses (0 = c1, 1 = c2). */
function shapeOf(s: SignShape): { p: Poly; c: number }[] {
  const L = (p: Poly, c = 0) => ({ p, c });
  switch (s) {
    case 'cocktail':
      return [L([[-0.75, 0.75], [0, -0.1], [0.75, 0.75], [-0.75, 0.75]]), L([[0, -0.1], [0, -0.72]]), L([[-0.42, -0.8], [0.42, -0.8]]), L(circle(0.22, 0.48, 0.13, 8), 1), L([[0.32, 0.62], [0.7, 1.0]], 1), L([[-0.55, 0.6], [0.55, 0.6]], 1)];
    case 'star':
      return [L(star(0, 0.05, 0.85, 0.36)), L(circle(-0.18, 0.12, 0.07, 6), 1), L([[0.08, 0.12], [0.28, 0.12]], 1), L(circle(0, -0.05, 0.16, 8, Math.PI * 1.15, Math.PI * 1.85), 1)];
    case 'hand':
      return [L([[-0.9, -0.5], [-0.9, 0.3], [-0.5, 0.45], [-0.1, 0.45], [0.85, 0.45], [0.95, 0.3], [0.85, 0.15], [0.1, 0.15], [0.15, -0.05], [0.1, -0.25], [-0.05, -0.45], [-0.5, -0.55], [-0.9, -0.5]]), L([[-0.1, 0.15], [-0.05, -0.05]], 1), L([[-0.35, 0.45], [-0.35, 0.7]], 1), L([[-0.95, -0.85], [0.95, -0.85]], 1)];
    case 'horseshoe':
      return [L(circle(0, 0.05, 0.8, 16, -0.35, Math.PI + 0.35)), L(circle(0, 0.05, 0.48, 12, -0.25, Math.PI + 0.25)), L([[0.75, -0.24], [0.45, -0.07]]), L([[-0.75, -0.24], [-0.45, -0.07]]), ...[0.3, 1.0, 1.6, 2.2, 2.85].map((a) => L(circle(Math.cos(a) * 0.64, 0.05 + Math.sin(a) * 0.64, 0.05, 5), 1))];
    case 'cards': {
      const out: { p: Poly; c: number }[] = [];
      for (let k = -1; k <= 1; k++) {
        const a = k * 0.35, c = Math.cos(a), sn = Math.sin(a);
        const R = (x: number, y: number) => [x * c - (y + 0.6) * sn, (x * sn + (y + 0.6) * c) - 0.6];
        out.push(L([R(-0.38, -0.55), R(0.38, -0.55), R(0.38, 0.75), R(-0.38, 0.75), R(-0.38, -0.55)], k === 0 ? 1 : 0));
      }
      out.push(L(heart(0, 0.12, 0.28, 12), 1));
      return out;
    }
    case 'rocket':
      return [L([[0, 1], [0.28, 0.55], [0.28, -0.45], [-0.28, -0.45], [-0.28, 0.55], [0, 1]]), L([[0.28, -0.1], [0.55, -0.55], [0.28, -0.45]]), L([[-0.28, -0.1], [-0.55, -0.55], [-0.28, -0.45]]), L(circle(0, 0.35, 0.12, 8), 1), L([[-0.2, -0.5], [-0.1, -0.85], [0, -0.6], [0.1, -0.95], [0.2, -0.5]], 1)];
    case 'heart':
      return [L(heart(0, 0.05, 0.92)), L([[0.15, 0.6], [-0.2, 0.05], [0.12, 0.05], [-0.15, -0.55]], 1)];
    case 'crown':
      return [L([[-0.85, -0.5], [-0.85, 0.55], [-0.45, 0.05], [0, 0.75], [0.45, 0.05], [0.85, 0.55], [0.85, -0.5], [-0.85, -0.5]]), L([[-0.85, -0.25], [0.85, -0.25]], 1), ...[-0.85, 0, 0.85].map((x) => L(circle(x, x === 0 ? 0.88 : 0.66, 0.1, 6), 1))];
    case 'dice': {
      const out: { p: Poly; c: number }[] = [];
      const sq = (cx: number, cy: number, s: number, a: number): Poly => {
        const c = Math.cos(a), sn = Math.sin(a);
        return [[-1, -1], [1, -1], [1, 1], [-1, 1], [-1, -1]].map(([x, y]) => [cx + (x * c - y * sn) * s, cy + (x * sn + y * c) * s]);
      };
      out.push(L(sq(-0.42, -0.1, 0.38, 0.2)), L(sq(0.45, 0.15, 0.36, -0.3)));
      for (const [x, y] of [[-0.55, 0.05], [-0.3, -0.25], [-0.42, -0.1]]) out.push(L(circle(x, y, 0.06, 5), 1));
      for (const [x, y] of [[0.33, 0.3], [0.6, 0.0]]) out.push(L(circle(x, y, 0.06, 5), 1));
      return out;
    }
    case 'spade': {
      const h = heart(0, 0.05, 0.75, 18).map(([x, y]) => [x, 0.1 - y]);
      return [L(h), L([[0, -0.3], [-0.25, -0.85], [0.25, -0.85], [0, -0.3]], 1)];
    }
    case 'moon':
      return [L(circle(-0.1, 0, 0.82, 18, Math.PI * 0.3, Math.PI * 1.7)), L(circle(0.25, 0, 0.62, 14, Math.PI * 0.42, Math.PI * 1.58)), L(star(0.55, 0.45, 0.25, 0.1), 1), L(star(0.7, -0.35, 0.15, 0.06), 1)];
    case 'cactus':
      return [L([[-0.18, -0.9], [-0.18, 0.75], [0, 0.92], [0.18, 0.75], [0.18, -0.9]]), L([[-0.18, -0.05], [-0.55, -0.05], [-0.62, 0.1], [-0.62, 0.45]]), L([[0.18, 0.2], [0.55, 0.2], [0.62, 0.35], [0.62, 0.65]]), L([[-0.8, -0.9], [0.8, -0.9]], 1), L(circle(0.62, 0.72, 0.08, 6), 1)];
    case 'welcome':
      return [...text('JACKPOT', 0, -0.2, 0.62).map((p) => L(p, 0)), L(star(0, 0.72, 0.26, 0.11), 1), L([[-0.95, 0.5], [-0.35, 0.5]], 1), L([[0.35, 0.5], [0.95, 0.5]], 1)];
  }
  return [];
}

/** One tube (panel frame, metres): centre, direction, length, colour slot. */
export interface Tube {
  x: number;
  y: number;
  dx: number;
  dy: number;
  len: number;
  c: number;
}

/** The tubes of a sign in its frame (x across, y up from the foot, on the panel's −Z face). */
export function signTubes(d: SignDef, maxSeg = 4): Tube[] {
  const out: Tube[] = [];
  const cy = d.h + d.ph;
  for (const { p, c } of shapeOf(d.shape)) {
    for (let k = 0; k + 1 < p.length; k++) {
      // x mirrored: the tubes face −Z, so a viewer there has +X on the left (text reads right way round)
      const ax = -p[k][0] * d.w * 0.9, ay = cy + p[k][1] * d.ph * 0.9;
      const bx = -p[k + 1][0] * d.w * 0.9, by = cy + p[k + 1][1] * d.ph * 0.9;
      const L = Math.sqrt((bx - ax) ** 2 + (by - ay) ** 2);
      if (L < 0.05) continue;
      const n = Math.max(1, Math.ceil(L / maxSeg));
      for (let q = 0; q < n; q++) {
        const t0 = q / n, t1 = (q + 1) / n;
        const x0 = ax + (bx - ax) * t0, y0 = ay + (by - ay) * t0, x1 = ax + (bx - ax) * t1, y1 = ay + (by - ay) * t1;
        out.push({ x: (x0 + x1) / 2, y: (y0 + y1) / 2, dx: (x1 - x0) / (L / n), dy: (y1 - y0) / (L / n), len: L / n + 0.25, c });
      }
    }
  }
  return out;
}

/** The welcome sign's legs stand on the sidewalks (strip-frame |x|), clear of the lanes. */
export const WELCOME_LEG = 19;

/** Sign frame geometry (pylon, backing panel, bulb border), sign frame. */
export function signFrame(d: SignDef): THREE.BufferGeometry {
  const g = new SG();
  const W = d.w, PH = d.ph, top = d.h + 2 * PH;
  if (d.shape === 'welcome') {
    // two legs on the sidewalks (an arch over all six lanes) + the big panel
    for (const sx of [-1, 1]) {
      g.strut(sx * WELCOME_LEG, 0, 0, sx * (W * 0.8), d.h, 0, 1.6, 0xd9dee4, GL.chrome);
      g.box(sx * WELCOME_LEG, 0.6, 0, 1.8, 0.6, 1.8, 0x9aa1ab);
    }
  } else {
    // lattice pylon: two posts + cross bracing
    for (const sx of [-1, 1]) g.boxMM(sx * 1.4 - 0.35, 0, -0.35, sx * 1.4 + 0.35, d.h + 0.5, 0.35, 0x9aa1ab, GL.chrome);
    for (let y = 2; y + 3 < d.h; y += 3.2) {
      g.strut(-1.4, y, 0, 1.4, y + 3.2, 0, 0.18, 0x7d848e);
      g.strut(1.4, y, 0, -1.4, y + 3.2, 0, 0.18, 0x7d848e);
    }
    g.box(0, 0.5, 0, 2.4, 0.5, 1.2, 0x9aa1ab);
  }
  // backing panel (dark) + chrome frame + bulb border (both faces)
  g.boxMM(-W, d.h, -0.25, W, top, 0.35, 0x17121f, GL.plain);
  g.boxMM(-W - 0.4, d.h - 0.4, -0.45, W + 0.4, d.h, 0.45, 0xd9dee4, GL.chrome);
  g.boxMM(-W - 0.4, top, -0.45, W + 0.4, top + 0.4, 0.45, 0xd9dee4, GL.chrome);
  for (const sx of [-1, 1]) g.boxMM(sx > 0 ? W : -W - 0.4, d.h, -0.45, sx > 0 ? W + 0.4 : -W, top, 0.45, 0xd9dee4, GL.chrome);
  g.boxMM(-W + 0.3, d.h + 0.3, -0.36, W - 0.3, d.h + 0.75, -0.26, 0xffe39a, GL.bulbs);
  g.boxMM(-W + 0.3, top - 0.75, -0.36, W - 0.3, top - 0.3, -0.26, 0xffe39a, GL.bulbs);
  return g.build();
}

/** The open tube prism (unit: radius 1, length 1 along Y, centred). */
export function tubeGeometry(sides: number): THREE.BufferGeometry {
  const pos: number[] = [];
  for (let i = 0; i < sides; i++) {
    const a = (i / sides) * Math.PI * 2, b = ((i + 1) / sides) * Math.PI * 2;
    const ca = Math.cos(a), sa = Math.sin(a), cb = Math.cos(b), sb = Math.sin(b);
    pos.push(cb, -0.5, sb, ca, -0.5, sa, ca, 0.5, sa, cb, -0.5, sb, ca, 0.5, sa, cb, 0.5, sb);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.computeVertexNormals();
  g.computeBoundingSphere();
  return g;
}

/** Shared neon tube material: instance colour × (soft by day, blazing at night), past 1.0 for the bloom. */
export function tubeMaterial(): THREE.MeshBasicMaterial {
  return sharedMaterial('strip.tube', () => {
    const m = new THREE.MeshBasicMaterial({ color: 0xffffff, toneMapped: false });
    m.name = 'strip.tube';
    m.onBeforeCompile = (sh) => {
      sh.uniforms.uNight = GLOBAL_UNIFORMS.uNight;
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\nuniform float uNight;')
        .replace('#include <opaque_fragment>', 'outgoingLight *= 0.75 + 2.4 * clamp(uNight, 0.0, 1.0);\n#include <opaque_fragment>');
    };
    m.customProgramCacheKey = () => 'strip.tube.v1';
    return m;
  });
}

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3(0, 1, 0);
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();

/** A tube's matrix in its sign frame → out (tube radius r). */
export function tubeLocal(t: Tube, r: number, out: THREE.Matrix4): THREE.Matrix4 {
  _a.set(t.dx, t.dy, 0).normalize();
  _q.setFromUnitVectors(_b, _a);
  return out.compose(_p.set(t.x, t.y, -0.55), _q, _s.set(r, t.len, r));
}

export { _m as SIGN_TMP };
