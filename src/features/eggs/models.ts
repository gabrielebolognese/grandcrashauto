import * as THREE from 'three';
import { BOWL, CARI, DOMINO, SKULL, UFO_EGG } from './gen';
import { Painter } from './paint';

/**
 * O03 · Procedural egg models (egg frame, y up, front = +z'). `lo` = the far silhouette (≤ 800 tris). Every function
 * paints into a Painter; the builders split them into parts (one per moving piece).
 */

export const COL = {
  duck: 0xffd23a,
  duckShade: 0xf2b81e,
  beak: 0xff8a2a,
  eye: 0x1a1a22,
  white: 0xffffff,
  pin: 0xf6f2ea,
  pinStripe: 0xe2373f,
  ball: 0x2f5fd0,
  ballSwirl: 0x6a3fc0,
  lane: 0xd9a86a,
  lane2: 0xcc9a5e,
  laneMark: 0x7a4a2a,
  gutter: 0x5d6270,
  ramp: 0xff7a6b,
  ramp2: 0xffb38a,
  sand: 0xe3c58c,
  sand2: 0xd2b075,
  gold: 0xffcf40,
  bone: 0xe9e1cf,
  bone2: 0xd8ccb2,
  socket: 0x221c22,
  hull: 0xaeb8c2,
  hull2: 0x8d97a3,
  dome: 0x8fe8ff,
  ufoGlow: 0x66ff99,
  ivory: 0xf7f1e3,
  pip: 0x1c1c22,
  stone: 0xd9d2c5,
  stone2: 0xc4bcae,
  black: 0x18181c,
  yellow: 0xffd800,
  red: 0xe2373f,
  lamp: 0xfff2b0,
  tail: 0xff3030,
} as const;

// ─────────────────────────────── duck ───────────────────────────────
/** The rubber duck (origin = waterline centre; ~120 m long, ~108 m tall). */
export function paintDuck(p: Painter, lo: boolean): void {
  const W = lo ? 12 : 28;
  const H = lo ? 8 : 18;
  const shade = (_x: number, y: number) => (y < 2 ? COL.duckShade : COL.duck);
  p.ball(0, 16, -6, 46, 32, 60, W, H, shade); // body
  p.ball(0, 40, -54, 24, 20, 18, lo ? 8 : 16, lo ? 6 : 10, COL.duck, -0.6); // tail flick
  p.ball(0, 76, 30, 30, 30, 30, W, H, COL.duck); // head
  p.ball(0, 70, 60, 18, 6.5, 17, lo ? 8 : 16, lo ? 4 : 8, COL.beak); // beak
  if (lo) return;
  p.ball(0, 64, 58, 14, 3.5, 12, 14, 6, COL.beak); // lower beak
  for (const s of [-1, 1]) {
    p.ball(s * 15, 84, 52, 5.5, 6.5, 4, 12, 8, COL.eye);
    p.ball(s * 15.8, 86.5, 55.2, 1.6, 1.6, 1.2, 8, 6, COL.white);
    p.ball(s * 41, 26, -8, 9, 18, 32, 14, 10, COL.duckShade, 0, 0, s * 0.2); // wings
  }
  p.ball(0, 108, 30, 6, 4, 6, 10, 6, COL.duck); // a curl of hair
}

// ─────────────────────────────── bowling ───────────────────────────────
/** Bowling pin: lathe profile (radius, y) for a 50 m pin. */
const PIN_PROFILE: [number, number][] = [
  [0, 0], [6.2, 0], [7.8, 3], [9.4, 10], [9.6, 15], [8.6, 22], [6.2, 28], [4.2, 33], [4.0, 36], [5.6, 41], [5.9, 44], [4.6, 48], [2.4, 49.6], [0, 50],
];

export function paintPin(p: Painter, x: number, z: number, lo: boolean): void {
  if (lo) {
    p.cyl(x, 3 + 22, z, 5, 8, 44, 5, COL.pin);
    return;
  }
  const pts = PIN_PROFILE.map(([r, y]) => new THREE.Vector2(r, y));
  const g = new THREE.LatheGeometry(pts, lo ? 6 : 14);
  const m = new THREE.Matrix4().makeTranslation(x, 0, z);
  p.add(g, m, (_x, y) => (y > 31.5 && y < 34 ? COL.pinStripe : y > 35.5 && y < 37 ? COL.pinStripe : COL.pin));
}

/** The ball (origin = its centre): blue with a purple swirl and three finger holes. */
export function paintBall(p: Painter, lo: boolean): void {
  const R = BOWL.ballR;
  p.ball(0, 0, 0, R, R, R, lo ? 10 : 26, lo ? 7 : 18, (x, y, z) => {
    const s = Math.sin(x * 0.35 + Math.sin(z * 0.27) * 2 + y * 0.18);
    // finger holes: three dark dots around +y
    const hx = [[0, R * 0.95, 3.2], [-3.4, R * 0.9, -2.6], [3.4, R * 0.9, -2.6]];
    for (const h of hx) {
      const dx = x - h[0];
      const dy = y - h[1];
      const dz = z - h[2];
      if (dx * dx + dy * dy + dz * dz < 4.5) return COL.black;
    }
    return s > 0.55 ? COL.ballSwirl : COL.ball;
  });
}

/** Pin spots (egg frame x', z'): 1-2-3-4 triangle pointing at the ball. */
export function pinSpots(): [number, number][] {
  const out: [number, number][] = [];
  for (let row = 0; row < 4; row++)
    for (let k = 0; k <= row; k++) out.push([(k - row / 2) * BOWL.pinRow * 1.15, BOWL.pinZ + row * BOWL.pinRow]);
  return out;
}

/** Wedge points (approach up, cradle down) in the egg frame: 6 corners each. */
export function wedges(): number[][] {
  const B = BOWL;
  const y0 = 3;
  const w = B.rampHW;
  const up = [-w, y0, B.rampZ0, w, y0, B.rampZ0, -w, y0, B.rampZ1, w, y0, B.rampZ1, -w, y0 + B.rampH, B.rampZ1, w, y0 + B.rampH, B.rampZ1];
  const down = [-w, y0, B.rampZ1, w, y0, B.rampZ1, -w, y0 + B.rampH, B.rampZ1, w, y0 + B.rampH, B.rampZ1, -w, y0, B.rampZ2, w, y0, B.rampZ2];
  return [up, down];
}

/** Lane deck, gutters, wedges, pin deck marks (static). */
export function paintLane(p: Painter, lo: boolean): void {
  const B = BOWL;
  const y = 3;
  if (!lo) {
    // boards: 8 stripes
    const n = 8;
    const bw = (B.laneHX * 2) / n;
    for (let i = 0; i < n; i++) p.box(-B.laneHX + bw * (i + 0.5), y + 0.12, 0, bw / 2, 0.12, B.laneHZ - 8, i % 2 ? COL.lane : COL.lane2);
    // arrows + dots (the aiming marks)
    for (let i = -3; i <= 3; i++) {
      const az = -30 + Math.abs(i) * 14;
      p.cyl(i * 16, y + 0.3, az, 0, 4.5, 0.12, 3, COL.laneMark, 0, Math.PI, 0);
      p.cyl(i * 16, y + 0.3, -95, 2.2, 2.2, 0.12, 8, COL.laneMark);
    }
    // foul line
    p.box(0, y + 0.3, B.rampZ2 + 20, B.laneHX - 6, 0.1, 1.2, COL.laneMark);
    // pin spots
    for (const [px, pz] of pinSpots()) p.cyl(px, y + 0.3, pz, 10.5, 10.5, 0.1, 12, COL.white);
  } else {
    p.box(0, y + 0.12, 0, B.laneHX, 0.12, B.laneHZ - 8, COL.lane);
  }
  // gutters (rounded troughs read as dark rails)
  for (const s of [-1, 1]) p.box(s * (B.laneHX - 3), y + 2, 0, 3, 2, B.laneHZ - 8, COL.gutter);
  // wedges
  const W = wedges();
  for (let k = 0; k < 2; k++) {
    const v = W[k];
    const P = (i: number) => [v[i * 3], v[i * 3 + 1], v[i * 3 + 2]];
    const tri: number[] = [];
    const face = (a: number, b: number, c: number) => tri.push(...P(a), ...P(b), ...P(c));
    if (k === 0) {
      // 0 1 bottom back, 2 3 bottom front, 4 5 top front
      face(0, 4, 1); face(1, 4, 5); // slope
      face(2, 3, 4); face(3, 5, 4); // front face (vertical, at the cradle)
      face(0, 2, 4); face(1, 5, 3); // sides
    } else {
      // 0 1 bottom back, 2 3 top back, 4 5 bottom front
      face(2, 4, 3); face(3, 4, 5); // slope
      face(0, 2, 1); face(1, 2, 3);
      face(0, 4, 2); face(1, 3, 5);
    }
    p.tris(tri, (_x, yy) => (yy > 9 ? COL.ramp : COL.ramp2));
  }
  if (!lo) {
    // a coral cradle lip that "holds" the ball
    p.box(0, y + 1.5 + 8, B.rampZ1 + 34, 12, 1.5, 2, COL.ramp);
  }
}

// ─────────────────────────────── dominoes ───────────────────────────────
/** One domino (origin = the centre of its bottom face; faces along +z' = its fall direction). */
export function dominoGeometry(): THREE.BufferGeometry {
  const p = new Painter();
  const w = DOMINO.w / 2;
  const h = DOMINO.h;
  const t = DOMINO.t / 2;
  p.box(0, h / 2, 0, w, h / 2, t, COL.ivory);
  // centre bar + pips on both faces
  for (const s of [-1, 1]) {
    p.box(0, h / 2, s * (t + 0.04), w * 0.85, 0.18, 0.06, COL.pip);
    const pip = (x: number, y: number) => p.cyl(x, y, s * (t + 0.05), 0.55, 0.55, 0.1, 6, COL.pip, Math.PI / 2, 0, 0);
    pip(-1.7, h * 0.75 + 1.4);
    pip(1.7, h * 0.75 - 1.4);
    pip(0, h * 0.75);
    pip(-1.7, h * 0.25 + 1.4);
    pip(1.7, h * 0.25 + 1.4);
    pip(-1.7, h * 0.25 - 1.4);
    pip(1.7, h * 0.25 - 1.4);
  }
  return p.build()!;
}

// ─────────────────────────────── pyramid ───────────────────────────────
export const PYR = { steps: 10, stepH: 22, base: 400, top: 76, capH: 34 } as const;
export const PYR_SECTIONS = 5;

/** Step k (0 bottom): half width and y range. */
export function pyrStep(k: number): { hw: number; y0: number; y1: number } {
  const P = PYR;
  const hw = (P.base / 2) * (1 - k / P.steps) + (P.top / 2) * (k / P.steps);
  return { hw, y0: 3 + k * P.stepH, y1: 3 + (k + 1) * P.stepH };
}

/** Section s (two steps; the last carries the gold cap). */
export function paintPyramidSection(p: Painter, gold: Painter | null, s: number, lo: boolean): void {
  const per = PYR.steps / PYR_SECTIONS;
  for (let k = s * per; k < (s + 1) * per; k++) {
    const st = pyrStep(k);
    const hh = (st.y1 - st.y0) / 2;
    p.box(0, st.y0 + hh, 0, st.hw, hh, st.hw, k % 2 ? COL.sand : COL.sand2);
    if (!lo && k % 2 === 0) {
      // a stair on the front face
      p.box(0, st.y0 + hh, st.hw + 3, 14, hh, 3, COL.stone2);
    }
  }
  if (s === PYR_SECTIONS - 1) {
    const top = pyrStep(PYR.steps - 1).y1;
    const tw = PYR.top / 2;
    const target = gold ?? p;
    target.cyl(0, top + PYR.capH / 2, 0, 0, tw * Math.SQRT2 * 0.92, PYR.capH, 4, COL.gold, 0, Math.PI / 4, 0);
  }
}

// ─────────────────────────────── dummy ───────────────────────────────
/** The Golden Dummy (220 m incl. the 24 m plinth). Pieces carry a y so the builder can sort them into sections. */
export interface DummyPiece {
  y: number;
  paint(gold: Painter, matte: Painter): void;
}

export const DUMMY = { plinthH: 24, height: 196 } as const;

export function dummyPieces(lo: boolean): DummyPiece[] {
  const b = DUMMY.plinthH;
  const S = lo ? 6 : 14;
  const out: DummyPiece[] = [];
  const add = (y: number, f: (g: Painter, m: Painter) => void) => out.push({ y, paint: f });
  for (const s of [-1, 1]) {
    // feet, shins, knees, thighs
    add(b + 4, (g) => g.box(s * 16, b + 4, 6, 9, 4, 17, COL.gold));
    add(b + 30, (g) => g.cyl(s * 16, b + 30, 0, 9, 8, 46, S, COL.gold));
    add(b + 55, (g, m) => {
      g.ball(s * 16, b + 55, 1, 10.5, 9, 10.5, S, lo ? 4 : 8, COL.gold);
      if (!lo) m.cyl(s * 16, b + 55, 10.5, 4.5, 4.5, 0.6, 12, COL.black, Math.PI / 2, 0, 0);
    });
    add(b + 78, (g) => g.cyl(s * 16, b + 78, 0, 11.5, 10, 42, S, COL.gold));
  }
  // pelvis + the crash target discs on the hips
  add(b + 104, (g, m) => {
    g.box(0, b + 104, 0, 30, 10, 15, COL.gold);
    if (!lo) for (const s of [-1, 1]) targetDisc(m, s * 30.4, b + 104, 0, 7, 'x');
  });
  // torso (chest plate + ribs belt)
  add(b + 128, (g) => g.box(0, b + 128, 0, 26, 14, 14, COL.gold));
  add(b + 152, (g, m) => {
    g.box(0, b + 152, 0, 32, 12, 17, COL.gold);
    if (!lo) m.box(0, b + 152, 17.2, 18, 1.6, 0.4, COL.black);
  });
  // left arm down at the side
  add(b + 140, (g) => {
    g.ball(36, b + 160, 0, 9, 9, 9, S, lo ? 4 : 8, COL.gold);
    g.cyl(38, b + 140, 0, 7, 6.5, 34, S, COL.gold, 0, 0, 0.06);
    g.cyl(40, b + 112, 2, 6.5, 6, 26, S, COL.gold, 0.1, 0, 0.04);
    g.ball(41, b + 96, 4, 6, 7, 5, S, lo ? 4 : 6, COL.gold);
  });
  // right arm saluting: upper arm out and up, forearm bent to the brow
  add(b + 166, (g) => {
    g.ball(-36, b + 160, 0, 9, 9, 9, S, lo ? 4 : 8, COL.gold);
    g.cyl(-50, b + 166, 4, 6.8, 6.8, 32, S, COL.gold, 0, 0, Math.PI / 2 - 0.35);
    g.cyl(-36, b + 180, 14, 6.2, 6.2, 34, S, COL.gold, 0.35, 0, -1.05);
    g.box(-14, b + 189, 22, 3, 9, 6, COL.gold, 0, 0.2, -0.3); // flat hand at the brow
  });
  // neck + head with the crash target on each side and a visor line
  add(b + 168, (g) => g.cyl(0, b + 168, 0, 7, 8, 10, S, COL.gold));
  add(b + 184, (g, m) => {
    g.ball(0, b + 184, 0, 15, 17, 16, S, lo ? 5 : 12, COL.gold);
    if (!lo) {
      for (const s of [-1, 1]) targetDisc(m, s * 15.2, b + 184, 0, 6, 'x');
      m.box(0, b + 188, 15.6, 9, 1.4, 0.5, COL.black);
    }
  });
  return out;
}

/** A yellow / black quartered crash-test target disc facing ±axis. */
function targetDisc(m: Painter, x: number, y: number, z: number, r: number, axis: 'x' | 'z'): void {
  const g = new THREE.CircleGeometry(r, 16);
  const mat = new THREE.Matrix4();
  if (axis === 'x') mat.makeRotationY(x > 0 ? Math.PI / 2 : -Math.PI / 2);
  mat.setPosition(x, y, z);
  m.add(g, mat, (px, py, pz) => {
    const a = axis === 'x' ? pz - z : px - x;
    const b2 = py - y;
    return a * b2 > 0 ? COL.yellow : COL.black;
  });
}

/** Plinth (static, matte). */
export function paintPlinth(p: Painter, lo: boolean): void {
  const b = DUMMY.plinthH;
  p.box(0, 3 + (b - 3) / 2, 0, 52, (b - 3) / 2, 40, COL.stone);
  if (!lo) {
    p.box(0, b - 1, 0, 55, 1.5, 43, COL.stone2);
    p.box(0, 8, 0, 56, 5, 44, COL.stone2);
    p.box(0, 14, 40.4, 30, 5, 0.5, COL.gold); // the plaque
  }
}

// ─────────────────────────────── ufo ───────────────────────────────
/** Saucer half (side −1 / +1 of x' = the split plane), origin = the saucer centre. Lights go to `glow`. */
export function paintSaucerHalf(p: Painter, glow: Painter | null, side: number, lo: boolean): void {
  const R = UFO_EGG.saucerR;
  const seg = lo ? 10 : 32;
  const half = (geo: THREE.BufferGeometry, y: number, color: number | ((x: number, y: number, z: number) => number)) => {
    // keep the triangles of this half (centroid x on `side`)
    const g = geo.index ? geo.toNonIndexed() : geo;
    g.translate(0, y, 0);
    const pos = g.getAttribute('position');
    const keep: number[] = [];
    for (let i = 0; i < pos.count; i += 3) {
      const cx = (pos.getX(i) + pos.getX(i + 1) + pos.getX(i + 2)) / 3;
      if (cx * side < 0) continue;
      for (let k = 0; k < 3; k++) keep.push(pos.getX(i + k), pos.getY(i + k), pos.getZ(i + k));
    }
    if (g !== geo) g.dispose();
    geo.dispose();
    p.tris(keep, color);
  };
  // lower dish, rim, upper dish, dome
  half(new THREE.CylinderGeometry(R, R * 0.42, 16, seg), -8, COL.hull2);
  half(new THREE.CylinderGeometry(R * 1.02, R, 4, seg), 2, COL.hull);
  half(new THREE.CylinderGeometry(R * 0.5, R * 1.02, 16, seg), 12, (x, _y, z) => (Math.sin(Math.atan2(z, x) * 16) > 0.7 ? COL.hull2 : COL.hull));
  half(new THREE.SphereGeometry(R * 0.34, seg, lo ? 4 : 10, 0, Math.PI * 2, 0, Math.PI / 2), 18, COL.dome);
  if (!glow || lo) return;
  for (let i = 0; i < 16; i++) {
    const a = ((i + 0.5) / 16) * Math.PI * 2;
    const x = Math.cos(a) * R * 1.02;
    if (x * side < 0) continue;
    glow.ball(x, 2, Math.sin(a) * R * 1.02, 4, 3, 4, 8, 6, COL.ufoGlow);
  }
  glow.cyl(side * 1.5, -16.5, 0, 10, 14, 2, 12, COL.ufoGlow); // the belly emitter
}

// ─────────────────────────────── car island ───────────────────────────────
/** A lighthouse (origin = its base on the 12 m deck): white / red bands, gallery, lamp room (lamp → glow). */
export function paintLighthouse(p: Painter, glow: Painter | null, lo: boolean): void {
  const S = lo ? 6 : 16;
  const H = 70;
  for (let i = 0; i < 5; i++) {
    const y0 = (i / 5) * H;
    const r0 = 9 - (i / 5) * 3;
    const r1 = 9 - ((i + 1) / 5) * 3;
    p.cyl(0, y0 + H / 10, 0, r1, r0, H / 5, S, i % 2 ? COL.red : COL.white);
  }
  p.cyl(0, H + 1, 0, 9, 7, 2, S, COL.black); // gallery
  (glow ?? p).cyl(0, H + 6, 0, 4.5, 4.5, 8, S, COL.lamp);
  p.cyl(0, H + 13, 0, 0.5, 6.5, 6, S, COL.red); // roof
}

export const LIGHTHOUSE_H = 86;

/** The lighthouse as pieces with a y (the builder sorts them into D03 column sections); lamp → glow. */
export function lighthousePieces(): { y: number; paint(m: Painter, glow: Painter): void }[] {
  const H = 70;
  const out: { y: number; paint(m: Painter, glow: Painter): void }[] = [];
  for (let i = 0; i < 5; i++) {
    const y0 = (i / 5) * H;
    const r0 = 9 - (i / 5) * 3;
    const r1 = 9 - ((i + 1) / 5) * 3;
    out.push({ y: y0 + H / 10, paint: (m) => m.cyl(0, y0 + H / 10, 0, r1, r0, H / 5, 16, i % 2 ? COL.red : COL.white) });
  }
  out.push({ y: H + 1, paint: (m) => m.cyl(0, H + 1, 0, 9, 7, 2, 16, COL.black) });
  out.push({ y: H + 6, paint: (_m, g) => g.cyl(0, H + 6, 0, 4.5, 4.5, 8, 16, COL.lamp) });
  out.push({ y: H + 13, paint: (m) => m.cyl(0, H + 13, 0, 0.5, 6.5, 6, 16, COL.red) });
  return out;
}

/** Taillights + a giant number plate on the tail cliff (static). */
export function paintCarDetails(p: Painter, glow: Painter | null, lo: boolean): void {
  const C = CARI;
  const g = glow ?? p;
  for (const s of [-1, 1]) {
    g.box(s * 340, 16, -C.hl + 22, 70, 4, 8, COL.tail);
    if (!lo) p.box(s * 340, 13, -C.hl + 26, 76, 2, 12, COL.black);
  }
  if (lo) return;
  // number plate
  p.box(0, 8, -C.hl - 2, 90, 7, 1.5, COL.white);
  p.box(0, 8, -C.hl - 3.6, 86, 5.5, 0.4, COL.yellow);
  // a radiator grille along the nose
  for (let i = -5; i <= 5; i++) p.box(i * 22, 8, C.hl - 4, 4, 5, 3, COL.black);
}

// ─────────────────────────────── skull (far LOD only: the near model is a surface-nets mesh) ───────────────────────────────
export function paintSkullLo(p: Painter): void {
  p.ball(0, 170, -12, 118, 125, 138, 10, 7, COL.bone);
  p.box(0, 60, 40, 78, 45, 70, COL.bone2);
  for (const s of [-1, 1]) p.ball(s * SKULL.eyeX, SKULL.eyeY, SKULL.eyeZ + 6, 32, 30, 10, 8, 4, COL.socket);
}
