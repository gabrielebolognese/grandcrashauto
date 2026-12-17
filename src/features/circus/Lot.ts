import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { Geo, PAL } from './geo';
import { L } from './layout';

const D = Math.PI / 180;

/**
 * T8-N03 · the circus lot's static, merged geometry (built ONCE per session, shared by every circus): bleachers, the
 * sawdust ring, the band stand, rigging, wire masts, the Globe's cradle, the torch pile, the cannon wagon + loading
 * ramp, the landing net, the ferris legs, wagons, caravans, the entrance arch, the ticket booth. Plus the separate
 * moving parts' geometries (cannon turret / barrel, Globe lattice, bike, ferris wheel, gondola, safety net).
 */
export function buildLot(): THREE.BufferGeometry {
  const g = new Geo();
  // ── sawdust ring + curb ──
  g.cyl(L.ringR, L.ringR, 0.08, 40, 0, 0.04, 0, PAL.sawdust);
  for (let k = 0; k < 32; k++) {
    const a = (k / 32) * Math.PI * 2;
    const r = L.ringR + 0.2;
    g.box(1.65, 0.5, 0.35, Math.sin(a) * r, 0.25, Math.cos(a) * r, k % 2 ? PAL.red : PAL.gold, a);
  }
  // ── bleachers: 4 stepped blocks (10 rows), coloured risers ──
  const B = L.bleach;
  const blockCol = [PAL.red, PAL.aqua, PAL.butter, PAL.lilac];
  B.angles.forEach((deg, bi) => {
    const a = deg * D;
    const ax = Math.sin(a), az = Math.cos(a);
    for (let i = 0; i < 10; i++) {
      const r = B.r0 + 0.45 + i * 0.9;
      const h = 0.5 * (i + 1);
      g.box(B.hw * 2, h, 0.9, ax * r, h / 2, az * r, i % 2 ? PAL.woodDark : PAL.wood, a);
      g.box(B.hw * 2, 0.06, 0.92, ax * r, h + 0.03, az * r, blockCol[bi], a);
    }
    // back wall + side rails
    const rb = B.r1 + 0.1;
    g.box(B.hw * 2, 5.6, 0.2, ax * rb, 2.8, az * rb, PAL.redDark, a);
    for (const s of [-1, 1]) {
      const ux = az * s * (B.hw + 0.1), uz = -ax * s * (B.hw + 0.1);
      const rm = (B.r0 + B.r1) / 2;
      g.box(0.15, 1, B.r1 - B.r0, ux + ax * rm, 3.2, uz + az * rm, PAL.gold, a, Math.atan2(4.5, 9) * 0.0);
    }
  });
  // ── band stand at the back ──
  const bs = L.band;
  g.box(bs.w, 0.3, bs.d, bs.x, bs.h, bs.z, PAL.red);
  g.box(bs.w + 0.2, bs.h - 0.15, bs.d + 0.2, bs.x, (bs.h - 0.15) / 2, bs.z, PAL.redDark);
  for (let k = 0; k < 7; k++) g.box(0.08, 0.9, 0.08, bs.x - bs.w / 2 + k * (bs.w / 6), bs.h + 0.6, bs.z + bs.d / 2, PAL.gold);
  g.box(bs.w, 0.08, 0.08, bs.x, bs.h + 1.05, bs.z + bs.d / 2, PAL.gold);
  // instruments: a big tuba bell, drums, the calliope organ with its pipes
  g.cyl(0.5, 0.12, 0.9, 10, bs.x - 1.8, bs.h + 1.2, bs.z, PAL.gold, 0, -0.5);
  g.cyl(0.4, 0.4, 0.35, 12, bs.x - 0.5, bs.h + 0.5, bs.z + 0.6, PAL.white);
  g.cyl(0.55, 0.55, 0.5, 12, bs.x + 0.4, bs.h + 0.55, bs.z - 0.4, PAL.red, 0, Math.PI / 2);
  g.box(1.6, 1.1, 0.8, bs.x + 2, bs.h + 0.7, bs.z - 0.5, PAL.mint);
  for (let k = 0; k < 8; k++) g.cyl(0.07, 0.07, 0.6 + k * 0.12, 6, bs.x + 1.35 + k * 0.18, bs.h + 1.55 + k * 0.06, bs.z - 0.7, PAL.gold);
  // ── trapeze rigging: crossbars between the king poles + platforms ──
  for (const s of [-1, 1]) {
    g.rod(s * L.trapeze.x, L.trapeze.pivotY, -6, s * L.trapeze.x, L.trapeze.pivotY, 6, 0.22, PAL.steelDark);
    g.box(1.6, 0.15, 1.6, s * 7.4, 21, -6, PAL.gold);
    g.rod(s * 7.4, 0, -6.9, s * 7.4, 21, -6.9, 0.08, PAL.steel); // rope ladder rail
  }
  // ── high wire masts ──
  for (const s of [-1, 1]) {
    const x = s * L.wire.x;
    g.rod(x, 0, L.wire.z, x, L.wire.h + 1.2, L.wire.z, 0.3, PAL.red);
    g.box(1.4, 0.15, 1.4, x + s * 0.6, L.wire.h - 0.08, L.wire.z, PAL.gold);
    g.rod(x, L.wire.h + 1.2, L.wire.z, x + s * 5, 0, L.wire.z + 3, 0.05, PAL.rope);
    g.rod(x, L.wire.h + 1.2, L.wire.z, x + s * 5, 0, L.wire.z - 3, 0.05, PAL.rope);
  }
  // ── the Globe's cradle ──
  const gl = L.globe;
  g.cyl(3.2, 3.6, gl.standH, 16, gl.x, gl.standH / 2, gl.z, PAL.steelDark);
  g.cyl(3.0, 3.0, 0.12, 16, gl.x, gl.standH + 0.06, gl.z, PAL.gold);
  for (let k = 0; k < 6; k++) {
    const a = (k / 6) * Math.PI * 2;
    g.rod(gl.x + Math.sin(a) * 3.2, gl.standH, gl.z + Math.cos(a) * 3.2, gl.x + Math.sin(a) * 2.3, gl.standH + 1.6, gl.z + Math.cos(a) * 2.3, 0.18, PAL.steel);
  }
  // ramp up to the Globe's gate (the riders' entrance)
  g.box(1.6, 0.12, 3.2, gl.x, gl.standH * 0.5, gl.z - 5.6, PAL.steel, 0, -0.32);
  // ── torch pile: crates, a barrel of torches ──
  const tp = L.torch;
  g.box(1.2, 0.8, 0.9, tp.x, 0.4, tp.z, PAL.woodDark);
  g.box(0.9, 0.6, 0.8, tp.x + 1.1, 0.3, tp.z + 0.2, PAL.wood, 0.4);
  g.cyl(0.4, 0.4, 0.9, 10, tp.x - 0.2, 1.25, tp.z, PAL.redDark);
  for (let k = 0; k < 6; k++) {
    const a = k * 1.05;
    g.rod(tp.x - 0.2, 1.2, tp.z, tp.x - 0.2 + Math.sin(a) * 0.35, 2.3, tp.z + Math.cos(a) * 0.35, 0.06, PAL.wood);
    g.box(0.12, 0.2, 0.12, tp.x - 0.2 + Math.sin(a) * 0.36, 2.35, tp.z + Math.cos(a) * 0.36, PAL.navy);
  }
  // ── cannon wagon + loading ramp ──
  const c = L.cannon;
  g.box(6.5, 1.2, 3.2, c.x + 0.6, 1.1, c.z, PAL.navy);
  g.box(6.7, 0.18, 3.4, c.x + 0.6, 1.75, c.z, PAL.gold);
  for (const [wx, wz] of [
    [c.x - 1.8, c.z - 1.8],
    [c.x + 3.0, c.z - 1.8],
    [c.x - 1.8, c.z + 1.8],
    [c.x + 3.0, c.z + 1.8],
  ]) {
    g.cyl(0.95, 0.95, 0.3, 14, wx, 0.95, wz, PAL.red, 0, Math.PI / 2);
    g.cyl(0.25, 0.25, 0.36, 8, wx, 0.95, wz, PAL.gold, 0, Math.PI / 2);
  }
  const rp = L.ramp;
  const rl = Math.sqrt((rp.x0 - rp.x1) ** 2 + rp.h * rp.h);
  const ra = Math.atan2(rp.h, rp.x0 - rp.x1);
  g.box(rl, 0.25, rp.w, (rp.x0 + rp.x1) / 2, rp.h / 2, c.z, PAL.wood, 0, 0, -ra);
  for (const s of [-1, 1]) g.box(rl, 0.35, 0.12, (rp.x0 + rp.x1) / 2, rp.h / 2 + 0.25, c.z + s * (rp.w / 2), PAL.gold, 0, 0, -ra);
  g.box(1.4, rp.h, rp.w, rp.x1 - 0.7, rp.h / 2, c.z, PAL.woodDark);
  // ── landing net outside ──
  const ln = L.landing;
  for (const [px, pz] of [
    [ln.x - ln.hx, ln.z - ln.hz],
    [ln.x + ln.hx, ln.z - ln.hz],
    [ln.x - ln.hx, ln.z + ln.hz],
    [ln.x + ln.hx, ln.z + ln.hz],
  ]) {
    g.rod(px, 0, pz, px, ln.y + 1.2, pz, 0.22, PAL.red);
  }
  g.rod(ln.x - ln.hx, ln.y, ln.z - ln.hz, ln.x + ln.hx, ln.y, ln.z - ln.hz, 0.18, PAL.gold);
  g.rod(ln.x - ln.hx, ln.y, ln.z + ln.hz, ln.x + ln.hx, ln.y, ln.z + ln.hz, 0.18, PAL.gold);
  g.rod(ln.x - ln.hx, ln.y, ln.z - ln.hz, ln.x - ln.hx, ln.y, ln.z + ln.hz, 0.18, PAL.gold);
  g.rod(ln.x + ln.hx, ln.y, ln.z - ln.hz, ln.x + ln.hx, ln.y, ln.z + ln.hz, 0.18, PAL.gold);
  for (let k = 1; k < 12; k++) g.rod(ln.x - ln.hx + k, ln.y - 0.05, ln.z - ln.hz, ln.x - ln.hx + k, ln.y - 0.05, ln.z + ln.hz, 0.05, PAL.net);
  for (let k = 1; k < 8; k++) g.rod(ln.x - ln.hx, ln.y - 0.05, ln.z - ln.hz + k, ln.x + ln.hx, ln.y - 0.05, ln.z - ln.hz + k, 0.05, PAL.net);
  g.box(ln.hx * 2 + 0.6, 0.9, 0.3, ln.x, 0.45, ln.z - ln.hz - 0.3, PAL.red);
  g.box(ln.hx * 2 + 0.6, 0.9, 0.3, ln.x, 0.45, ln.z + ln.hz + 0.3, PAL.red);
  // ── ferris legs (two A-frames) + base + booth ──
  const fe = L.ferris;
  for (const s of [-1, 1]) {
    const z = fe.z + s * fe.legW;
    g.rod(fe.x - 9.5, 0, z, fe.x, 16.5, z, 0.55, PAL.white);
    g.rod(fe.x + 9.5, 0, z, fe.x, 16.5, z, 0.55, PAL.white);
    g.rod(fe.x - 5, 7.8, z, fe.x + 5, 7.8, z, 0.3, PAL.white);
  }
  g.rod(fe.x, 16.5, fe.z - fe.legW - 0.6, fe.x, 16.5, fe.z + fe.legW + 0.6, 0.7, PAL.steelDark);
  g.box(22, 0.5, 7.5, fe.x, 0.25, fe.z, PAL.peach);
  g.box(3, 2.6, 2.4, fe.x + 13, 1.3, fe.z + 3, PAL.aqua);
  g.box(3.4, 0.3, 2.8, fe.x + 13, 2.75, fe.z + 3, PAL.coral);
  // ── circus wagons (back row) ──
  const wagonCol = [PAL.red, PAL.aqua, PAL.lilac, PAL.mint, PAL.coral];
  L.wagons.forEach((x, k) => {
    const z = L.wagonZ;
    g.box(7, 3, 2.8, x, 2.3, z, wagonCol[k]);
    g.box(7.4, 0.3, 3.2, x, 3.95, z, PAL.gold);
    g.box(7.1, 0.25, 2.9, x, 0.85, z, PAL.gold);
    for (let b = 0; b < 5; b++) g.box(0.12, 2.6, 0.1, x - 2.8 + b * 1.4, 2.3, z + 1.42, PAL.gold); // cage bars
    for (const wx of [x - 2.4, x + 2.4]) for (const wz of [z - 1.5, z + 1.5]) g.cyl(0.75, 0.75, 0.22, 12, wx, 0.75, wz, PAL.butter, 0, Math.PI / 2);
  });
  // ── caravans (east row) ──
  const carCol = [PAL.coral, PAL.mint, PAL.lilac, PAL.aqua, PAL.butter];
  L.caravans.forEach((z, k) => {
    const x = L.caravanX;
    g.box(2.6, 2.6, 7, x, 1.9, z, PAL.cream);
    g.box(2.62, 0.6, 7.02, x, 1.4, z, carCol[k]);
    g.cyl(1.3, 1.3, 7, 12, x, 3.2, z, PAL.cream, 0, Math.PI / 2, 0);
    g.box(0.1, 1.9, 0.9, x - 1.32, 1.6, z + 1.8, carCol[k]);
    g.box(0.1, 0.7, 1.4, x - 1.32, 2.3, z - 1.6, PAL.navy);
    g.cyl(0.6, 0.6, 0.25, 10, x - 1.25, 0.6, z, PAL.steelDark, 0, 0, Math.PI / 2);
    g.cyl(0.6, 0.6, 0.25, 10, x + 1.25, 0.6, z, PAL.steelDark, 0, 0, Math.PI / 2);
    g.rod(x, 0.55, z - 3.5, x, 0.4, z - 5, 0.12, PAL.steelDark);
  });
  // ── entrance arch + ticket booth ──
  const ar = L.arch;
  for (const s of [-1, 1]) {
    for (let k = 0; k < 6; k++) g.box(1.3, ar.h / 6, 1.3, s * ar.x, (k + 0.5) * (ar.h / 6), ar.z, k % 2 ? PAL.cream : PAL.red);
    g.ball(0.8, s * ar.x, ar.h + 0.6, ar.z, PAL.gold, 10);
  }
  g.box(ar.x * 2 + 1.6, 1.8, 0.6, 0, ar.h - 0.4, ar.z, PAL.red);
  g.box(ar.x * 2 + 1.9, 0.25, 0.7, 0, ar.h + 0.62, ar.z, PAL.gold);
  g.box(ar.x * 2 + 1.9, 0.25, 0.7, 0, ar.h - 1.42, ar.z, PAL.gold);
  for (let k = 0; k < 9; k++) g.ball(0.18, -ar.x + 0.2 + k * ((ar.x * 2 - 0.4) / 8), ar.h - 0.4, ar.z + 0.32, k % 2 ? PAL.butter : PAL.white, 6);
  const bo = L.booth;
  g.box(2.4, 2.4, 2.2, bo.x, 1.2, bo.z, PAL.aqua);
  g.box(2.8, 0.25, 2.6, bo.x, 2.55, bo.z, PAL.red);
  g.box(1.4, 0.7, 0.08, bo.x, 1.5, bo.z + 1.12, PAL.navy);
  g.cyl(0.05, 1.6, 1.2, 8, bo.x, 3.25, bo.z, PAL.red);
  // ── pennant strings (thin rods) from the arch toward the tent ──
  for (let k = 0; k < 14; k++) {
    const t = k / 13;
    const x = -ar.x + t * ar.x * 2;
    g.box(0.5, 0.6, 0.04, x, ar.h - 1.7 - Math.sin(t * Math.PI) * 0.8, ar.z, k % 3 === 0 ? PAL.coral : k % 3 === 1 ? PAL.butter : PAL.aqua, 0, 0, Math.PI / 4);
  }
  // stakes (ground pins of the guy ropes)
  for (let i = 0; i < L.sideN; i++) {
    const a = (i / L.sideN) * Math.PI * 2;
    g.box(0.2, 0.6, 0.2, Math.sin(a) * L.stakeR, 0.3, Math.cos(a) * L.stakeR, PAL.woodDark, a);
  }
  return g.toGeometry();
}

/**
 * ASK-T1 (draw calls) · the far LOD: the lot + every pole at rest + the cannon (turret + barrel at its rest aim)
 * merged into ONE vertex-coloured mesh (1 draw instead of 4, no shadow). Shared by every site; used while the site is
 * far and nothing in it has moved (poles up, cannon whole and idle).
 */
export function buildLotFar(lot: THREE.BufferGeometry, turret: THREE.BufferGeometry, barrel: THREE.BufferGeometry): THREE.BufferGeometry {
  const g = new Geo();
  const kh = L.topH + 1;
  for (const [kx, kz] of L.kings) g.cyl(0.32, 0.32, kh, 8, kx, kh / 2, kz, PAL.red);
  const sh = L.eaveH + 0.6;
  for (let i = 0; i < L.sideN; i++) {
    const a = (i / L.sideN) * Math.PI * 2;
    g.cyl(0.14, 0.14, sh, 8, Math.sin(a) * L.tentR, sh / 2, Math.cos(a) * L.tentR, 0xf3dcb2);
  }
  const poles = g.toGeometry();
  const c = L.cannon;
  const mT = new THREE.Matrix4().compose(
    new THREE.Vector3(c.x, c.pivotY, c.z),
    new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), c.yaw),
    new THREE.Vector3(1, 1, 1),
  );
  const mB = mT.clone().multiply(new THREE.Matrix4().makeRotationX(-38 * D)); // Cannon's rest elevation
  const t = turret.clone().applyMatrix4(mT);
  const b = barrel.clone().applyMatrix4(mB);
  const merged = mergeGeometries([lot, poles, t, b]) ?? lot.clone();
  poles.dispose();
  t.dispose();
  b.dispose();
  merged.computeBoundingSphere();
  merged.computeBoundingBox();
  return merged;
}

/** The safety net under the trapeze / wire (rigged for those acts only). */
export function buildSafetyNet(): THREE.BufferGeometry {
  const g = new Geo();
  const s = L.safety;
  for (const [px, pz] of [
    [-s.hx, -s.hz],
    [s.hx, -s.hz],
    [-s.hx, s.hz],
    [s.hx, s.hz],
  ])
    g.rod(px, 0, pz, px, s.y + 0.3, pz, 0.14, PAL.steel);
  g.rod(-s.hx, s.y, -s.hz, s.hx, s.y, -s.hz, 0.1, PAL.steel);
  g.rod(-s.hx, s.y, s.hz, s.hx, s.y, s.hz, 0.1, PAL.steel);
  g.rod(-s.hx, s.y, -s.hz, -s.hx, s.y, s.hz, 0.1, PAL.steel);
  g.rod(s.hx, s.y, -s.hz, s.hx, s.y, s.hz, 0.1, PAL.steel);
  for (let k = 1; k < 22; k++) g.rod(-s.hx + k, s.y - 0.15, -s.hz, -s.hx + k, s.y - 0.15, s.hz, 0.035, PAL.white);
  for (let k = 1; k < 8; k++) g.rod(-s.hx, s.y - 0.15, -s.hz + k * 0.9, s.hx, s.y - 0.15, -s.hz + k * 0.9, 0.035, PAL.white);
  return g.toGeometry();
}

/** Cannon turret (turntable + trunnion cheeks), origin at the pivot. */
export function buildTurret(): THREE.BufferGeometry {
  const g = new Geo();
  const py = L.cannon.pivotY;
  g.cyl(1.5, 1.6, 0.35, 18, 0, 1.97 - py, 0, PAL.gold);
  g.box(0.35, 1.4, 1.6, 1.0, 0, 0, PAL.red);
  g.box(0.35, 1.4, 1.6, -1.0, 0, 0, PAL.red);
  g.cyl(0.22, 0.22, 2.4, 10, 0, 0, 0, PAL.gold, 0, 0, Math.PI / 2);
  return g.toGeometry();
}

/** The barrel along +Z (muzzle at z = L.cannon.barrel − 2.4), the breech behind the pivot. */
export function buildBarrel(): THREE.BufferGeometry {
  const g = new Geo();
  const len = L.cannon.barrel;
  const z0 = -2.4;
  g.cyl(0.78, 0.95, len, 20, 0, 0, z0 + len / 2, PAL.red, 0, Math.PI / 2);
  g.cyl(0.55, 0.55, 0.3, 20, 0, 0, z0 + len + 0.02, 0x1d1f24, 0, Math.PI / 2); // the bore
  for (const t of [0.04, 0.33, 0.62, 0.97]) {
    const r = 0.95 + (0.78 - 0.95) * t + 0.08;
    g.cyl(r, r, 0.35, 20, 0, 0, z0 + len * t, PAL.gold, 0, Math.PI / 2);
  }
  g.ball(0.95, 0, 0, z0, PAL.gold, 12);
  // painted stars down both sides
  for (let k = 0; k < 4; k++) for (const s of [-1, 1]) g.box(0.06, 0.42, 0.42, s * 0.88, 0.05, z0 + 1.6 + k * 1.6, PAL.white, 0, Math.PI / 4);
  return g.toGeometry();
}

/** The Globe of Speed: a steel lattice sphere (meridians + parallels), origin at its centre. */
export function buildGlobe(R: number, low: boolean): THREE.BufferGeometry {
  const g = new Geo();
  const mer = low ? 10 : 14, par = low ? 6 : 8, seg = low ? 16 : 24, sides = low ? 3 : 4;
  for (let m = 0; m < mer; m++) {
    const a = (m / mer) * Math.PI;
    for (let k = 0; k < seg; k++) {
      const t0 = (k / seg) * Math.PI * 2, t1 = ((k + 1) / seg) * Math.PI * 2;
      g.tube(
        Math.cos(a) * Math.sin(t0) * R, Math.cos(t0) * R, Math.sin(a) * Math.sin(t0) * R,
        Math.cos(a) * Math.sin(t1) * R, Math.cos(t1) * R, Math.sin(a) * Math.sin(t1) * R,
        0.05, sides, m % 2 ? PAL.steel : PAL.white,
      );
    }
  }
  for (let p = 1; p < par; p++) {
    const lat = (p / par) * Math.PI - Math.PI / 2;
    const y = Math.sin(lat) * R, rr = Math.cos(lat) * R;
    for (let k = 0; k < seg; k++) {
      const t0 = (k / seg) * Math.PI * 2, t1 = ((k + 1) / seg) * Math.PI * 2;
      g.tube(Math.sin(t0) * rr, y, Math.cos(t0) * rr, Math.sin(t1) * rr, y, Math.cos(t1) * rr, 0.05, sides, p === par >> 1 ? PAL.gold : PAL.steel);
    }
  }
  // the gate frame
  g.box(1.8, 0.12, 0.12, 0, -R * 0.55, -R * 0.83, PAL.red);
  g.box(0.12, 2.0, 0.12, 0.9, -R * 0.38, -R * 0.9, PAL.red);
  g.box(0.12, 2.0, 0.12, -0.9, -R * 0.38, -R * 0.9, PAL.red);
  return g.toGeometry();
}

/** A stunt motorbike, wheels on the ground at y = 0, nose +Z. */
export function buildBike(): THREE.BufferGeometry {
  const g = new Geo();
  g.cyl(0.32, 0.32, 0.12, 12, 0, 0.32, 0.62, 0x1d1f24, 0, 0, Math.PI / 2);
  g.cyl(0.32, 0.32, 0.12, 12, 0, 0.32, -0.62, 0x1d1f24, 0, 0, Math.PI / 2);
  g.box(0.22, 0.32, 0.9, 0, 0.62, 0, PAL.red);
  g.box(0.3, 0.22, 0.42, 0, 0.82, 0.12, PAL.gold);
  g.box(0.24, 0.1, 0.5, 0, 0.84, -0.3, 0x1d1f24);
  g.rod(0, 0.32, 0.62, 0, 1.0, 0.42, 0.06, PAL.steel);
  g.box(0.62, 0.05, 0.05, 0, 1.0, 0.42, PAL.steel);
  g.cyl(0.07, 0.07, 0.5, 6, 0.12, 0.42, -0.45, PAL.steel, 0, Math.PI / 2 - 0.3);
  return g.toGeometry();
}

/** The ferris wheel (rims, spokes, hub, bulbs) in the XY plane, axle along Z, origin at the hub. */
export function buildWheel(R: number, n: number): THREE.BufferGeometry {
  const g = new Geo();
  const seg = 48;
  for (const z of [-1.0, 1.0]) {
    for (let k = 0; k < seg; k++) {
      const a0 = (k / seg) * Math.PI * 2, a1 = ((k + 1) / seg) * Math.PI * 2;
      g.tube(Math.sin(a0) * R, Math.cos(a0) * R, z, Math.sin(a1) * R, Math.cos(a1) * R, z, 0.16, 4, PAL.white);
      g.tube(Math.sin(a0) * R * 0.62, Math.cos(a0) * R * 0.62, z, Math.sin(a1) * R * 0.62, Math.cos(a1) * R * 0.62, z, 0.08, 4, PAL.coral);
    }
    for (let k = 0; k < n; k++) {
      const a = (k / n) * Math.PI * 2;
      g.tube(0, 0, z * 0.5, Math.sin(a) * R, Math.cos(a) * R, z, 0.07, 4, PAL.steel);
      g.ball(0.22, Math.sin(a) * R, Math.cos(a) * R, z * 1.15, k % 2 ? PAL.butter : PAL.white, 6);
    }
  }
  for (let k = 0; k < n; k++) {
    const a = (k / n) * Math.PI * 2;
    g.rod(Math.sin(a) * R, Math.cos(a) * R, -1.1, Math.sin(a) * R, Math.cos(a) * R, 1.1, 0.1, PAL.steel);
  }
  g.cyl(1.1, 1.1, 2.6, 16, 0, 0, 0, PAL.gold, 0, Math.PI / 2);
  return g.toGeometry();
}

/** A gondola hanging from its pivot (origin at the pivot, body below). */
export function buildGondola(): THREE.BufferGeometry {
  const g = new Geo();
  g.box(2.0, 1.2, 1.4, 0, -1.9, 0, PAL.white);
  g.box(2.1, 0.2, 1.5, 0, -1.25, 0, PAL.gold);
  g.cyl(0.05, 1.25, 0.6, 10, 0, -0.35, 0, PAL.white);
  g.rod(0, 0, 0, 0, -1.25, 0, 0.08, PAL.steel);
  return g.toGeometry();
}

// ─────────────────────────────── colliders ───────────────────────────────
export interface SiteFrame {
  /** LOCAL origin and yaw at build time. */
  x: number;
  y: number;
  z: number;
  yaw: number;
}

const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _p = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);

function placed(f: SiteFrame, lx: number, ly: number, lz: number, desc: RAPIER_T.ColliderDesc, rx = 0, ry = 0, rz = 0): RAPIER_T.ColliderDesc {
  _p.set(lx, ly, lz).applyAxisAngle(_up, f.yaw);
  _e.set(rx, ry + f.yaw, rz, 'YXZ');
  _q.setFromEuler(_e);
  return desc.setTranslation(f.x + _p.x, f.y + _p.y, f.z + _p.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w });
}

/**
 * Static colliders of one lot (built by the collider streamer: LOCAL frame at build time). The landing net is bouncy;
 * the king poles are tagged with their index (disabled when they fall). `poleAlive(k)` 0..27.
 */
export function buildLotColliders(ctx: GameContext, f: SiteFrame, poleAlive: (k: number) => boolean): RAPIER_T.Collider[] {
  const world = ctx.physics.world;
  const out: RAPIER_T.Collider[] = [];
  const grp = groups(G.WORLD);
  const mk = (desc: RAPIER_T.ColliderDesc, material: 'wood' | 'metal' | 'plastic' | 'concrete', data?: unknown) => {
    const c = world.createCollider(desc.setCollisionGroups(grp).setFriction(0.8));
    ctx.physics.tag(c, { kind: 'staticProp', material, data });
    out.push(c);
    return c;
  };
  for (let k = 0; k < 4; k++) {
    if (!poleAlive(k)) continue;
    const [kx, kz] = L.kings[k];
    mk(placed(f, kx, L.topH / 2, kz, RAPIER.ColliderDesc.cylinder(L.topH / 2, 0.35)), 'wood', { circusPole: k });
  }
  for (let i = 0; i < L.sideN; i++) {
    if (!poleAlive(4 + i)) continue;
    const a = (i / L.sideN) * Math.PI * 2;
    mk(placed(f, Math.sin(a) * L.tentR, L.eaveH / 2, Math.cos(a) * L.tentR, RAPIER.ColliderDesc.cylinder(L.eaveH / 2, 0.16)), 'wood', { circusPole: 4 + i });
  }
  const B = L.bleach;
  for (const deg of B.angles) {
    const a = deg * D;
    const r = (B.r0 + B.r1) / 2;
    // two boxes: the low front half and the high back half (a car can bump up the first rows)
    mk(placed(f, Math.sin(a) * (r - 2.25), 1.4, Math.cos(a) * (r - 2.25), RAPIER.ColliderDesc.cuboid(B.hw, 1.4, 2.25), 0, a, 0), 'wood');
    mk(placed(f, Math.sin(a) * (r + 2.25), 2.6, Math.cos(a) * (r + 2.25), RAPIER.ColliderDesc.cuboid(B.hw, 2.6, 2.25), 0, a, 0), 'wood');
  }
  const bs = L.band;
  mk(placed(f, bs.x, bs.h / 2, bs.z, RAPIER.ColliderDesc.cuboid(bs.w / 2, bs.h / 2, bs.d / 2)), 'wood');
  mk(placed(f, L.globe.x, L.globe.standH / 2, L.globe.z, RAPIER.ColliderDesc.cylinder(L.globe.standH / 2, 3.4)), 'metal');
  const c = L.cannon;
  mk(placed(f, c.x + 0.6, 1.0, c.z, RAPIER.ColliderDesc.cuboid(3.25, 1.0, 1.6)), 'metal');
  const rp = L.ramp;
  const rl = Math.sqrt((rp.x0 - rp.x1) ** 2 + rp.h * rp.h);
  mk(placed(f, (rp.x0 + rp.x1) / 2, rp.h / 2 - 0.1, c.z, RAPIER.ColliderDesc.cuboid(rl / 2, 0.15, rp.w / 2), 0, 0, -Math.atan2(rp.h, rp.x0 - rp.x1)), 'wood');
  mk(placed(f, rp.x1 - 0.7, rp.h / 2, c.z, RAPIER.ColliderDesc.cuboid(0.7, rp.h / 2, rp.w / 2)), 'wood');
  const ln = L.landing;
  const net = mk(placed(f, ln.x, ln.y - 0.15, ln.z, RAPIER.ColliderDesc.cuboid(ln.hx, 0.12, ln.hz)), 'plastic', { circusNet: 1 });
  net.setRestitution(0.85);
  net.setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Max);
  for (const x of L.wagons) mk(placed(f, x, 2.0, L.wagonZ, RAPIER.ColliderDesc.cuboid(3.5, 2.0, 1.45)), 'wood');
  for (const z of L.caravans) mk(placed(f, L.caravanX, 2.0, z, RAPIER.ColliderDesc.cuboid(1.35, 2.0, 3.5)), 'metal');
  for (const s of [-1, 1]) mk(placed(f, s * L.arch.x, L.arch.h / 2, L.arch.z, RAPIER.ColliderDesc.cuboid(0.65, L.arch.h / 2, 0.65)), 'wood');
  mk(placed(f, L.booth.x, 1.2, L.booth.z, RAPIER.ColliderDesc.cuboid(1.2, 1.2, 1.1)), 'wood');
  const fe = L.ferris;
  for (const s of [-1, 1]) {
    const z = fe.z + s * fe.legW;
    const legL = Math.sqrt(9.5 * 9.5 + 16.5 * 16.5);
    const la = Math.atan2(9.5, 16.5);
    mk(placed(f, fe.x - 4.75, 8.25, z, RAPIER.ColliderDesc.cuboid(0.3, legL / 2, 0.3), 0, 0, -la), 'metal');
    mk(placed(f, fe.x + 4.75, 8.25, z, RAPIER.ColliderDesc.cuboid(0.3, legL / 2, 0.3), 0, 0, la), 'metal');
  }
  for (const s of [-1, 1]) mk(placed(f, s * L.wire.x, (L.wire.h + 1.2) / 2, L.wire.z, RAPIER.ColliderDesc.cylinder((L.wire.h + 1.2) / 2, 0.2)), 'metal');
  return out;
}

/** The pinned ferris wheel's own collider (a thin cylinder in the XY plane) — removed when it breaks loose. */
export function buildWheelCollider(ctx: GameContext, f: SiteFrame, R: number): RAPIER_T.Collider[] {
  const world = ctx.physics.world;
  const fe = L.ferris;
  const desc = placed(f, fe.x, 16.5, fe.z, RAPIER.ColliderDesc.cylinder(1.1, R), Math.PI / 2, 0, 0).setCollisionGroups(groups(G.WORLD)).setFriction(0.6);
  const c = world.createCollider(desc);
  ctx.physics.tag(c, { kind: 'staticProp', material: 'metal', data: { circusWheel: 1 } });
  return [c];
}
