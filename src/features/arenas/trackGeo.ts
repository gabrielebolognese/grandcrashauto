import type * as THREE from 'three';
import { Geo } from '../farms/models';
import { ARENA_SIZE, TRACK, type TrackPath } from './gen';
import { PAL } from './kit';

/**
 * S06 · The racetrack's static ground (one merged mesh per track, arena-local, floor y = 0): grass, the asphalt
 * ribbon, white edge lines, red / white kerbs on the corners, gravel traps outside the tight ones, the chequered start
 * line + grid boxes, the pit lane / pit wall / pit building with its garages and control tower, the start gantry, Armco
 * along both sides and tyre walls at the hairpins.
 */

const AD = [0xff7a6b, 0x5cc8d6, 0xffe39a, 0xb8a6e8, 0x9ee0c8, 0xffb38a];

export function trackGroundGeometry(P: TrackPath, seed: number): THREE.BufferGeometry {
  const g = new Geo();
  const S = ARENA_SIZE.track;
  const HX = S.hx + 10, HZ = S.hz + 10;
  // grass (8 mown bands)
  for (let k = 0; k < 8; k++) {
    const x0 = -HX + ((2 * HX) / 8) * k, x1 = x0 + (2 * HX) / 8;
    g.quad([x0, -0.02, -HZ], [x0, -0.02, HZ], [x1, -0.02, HZ], [x1, -0.02, -HZ], k % 2 ? PAL.grassA : PAL.grassB);
  }
  const n = P.n;
  const nx = (k: number) => Math.cos(P.yaw[k]); // LEFT normal of the travel direction (sin y, cos y): (cos y, −sin y)
  const nz = (k: number) => -Math.sin(P.yaw[k]);
  const at = (k: number, lat: number, y: number) => [P.x[k] + nx(k) * lat, y, P.z[k] + nz(k) * lat];
  const W = TRACK.halfW;
  const step = 2;
  for (let k = 0; k < n; k += step) {
    const j = (k + step) % n;
    // asphalt
    g.quad(at(k, -W, 0.03), at(k, W, 0.03), at(j, W, 0.03), at(j, -W, 0.03), PAL.asphalt);
    // edge lines
    g.quad(at(k, -W + 0.15, 0.05), at(k, -W + 0.4, 0.05), at(j, -W + 0.4, 0.05), at(j, -W + 0.15, 0.05), PAL.line);
    g.quad(at(k, W - 0.4, 0.05), at(k, W - 0.15, 0.05), at(j, W - 0.15, 0.05), at(j, W - 0.4, 0.05), PAL.line);
    const c = P.curv[k];
    const tight = Math.abs(c) > 1 / 150;
    if (tight) {
      // kerbs both sides, red / white blocks every 2 m (alternating with the sample index)
      const hex = (k / step) % 2 ? PAL.kerbR : PAL.kerbW;
      g.quad(at(k, -W - TRACK.kerbW, 0.06), at(k, -W, 0.06), at(j, -W, 0.06), at(j, -W - TRACK.kerbW, 0.06), hex);
      g.quad(at(k, W, 0.06), at(k, W + TRACK.kerbW, 0.06), at(j, W + TRACK.kerbW, 0.06), at(j, W, 0.06), hex);
    }
    if (Math.abs(c) > 1 / 70) {
      // gravel trap on the outside of the turn: lat > 0 is the LEFT of travel, curv > 0 = a left turn → outside = −lat
      const out = c > 0 ? -1 : 1;
      const a0 = W + TRACK.kerbW, a1 = TRACK.barrier - 0.6;
      if (out > 0) g.quad(at(k, a0, 0.02), at(k, a1, 0.02), at(j, a1, 0.02), at(j, a0, 0.02), PAL.gravel);
      else g.quad(at(k, -a1, 0.02), at(k, -a0, 0.02), at(j, -a0, 0.02), at(j, -a1, 0.02), PAL.gravel);
    }
  }
  // Armco both sides (double-sided strips, 0.8 m), every 4 m; tyre walls on the outside of the hairpins
  const B = TRACK.barrier;
  for (let k = 0; k < n; k += 2) {
    const j = (k + 2) % n;
    for (const side of [-1, 1]) {
      const a = at(k, side * B, 0), b = at(j, side * B, 0);
      g.quad([a[0], 0.25, a[2]], [b[0], 0.25, b[2]], [b[0], 0.95, b[2]], [a[0], 0.95, a[2]], PAL.armco);
      g.quad([b[0], 0.25, b[2]], [a[0], 0.25, a[2]], [a[0], 0.95, a[2]], [b[0], 0.95, b[2]], PAL.armco, 0.85);
    }
    if (k % 4 === 0) {
      for (const side of [-1, 1]) {
        const p = at(k, side * B, 0);
        g.box(p[0] - 0.08, 0, p[2] - 0.08, p[0] + 0.08, 0.95, p[2] + 0.08, PAL.steelDark);
      }
    }
    if (Math.abs(P.curv[k]) > 1 / 45 && k % 2 === 0) {
      const out = P.curv[k] > 0 ? -1 : 1;
      const p = at(k, out * (B - 0.7), 0);
      g.box(p[0] - 0.55, 0, p[2] - 0.55, p[0] + 0.55, 1.1, p[2] + 0.55, k % 4 ? PAL.tyre : 0xd9534f);
    }
  }
  // chequered start line + grid boxes
  const ks = Math.round(P.sStart / P.ds) % n;
  for (let i = 0; i < 10; i++) {
    for (let r = 0; r < 2; r++) {
      const l0 = -W + (2 * W * i) / 10, l1 = l0 + (2 * W) / 10;
      const kk = (ks + r) % n, jj = (ks + r + 1) % n;
      g.quad(at(kk, l0, 0.06), at(kk, l1, 0.06), at(jj, l1, 0.06), at(jj, l0, 0.06), (i + r) % 2 ? 0x1c1d22 : 0xf4f2ee);
    }
  }
  for (let q = 0; q < 12; q++) {
    const kk = (ks - 5 - q * 4 + n * 4) % n;
    const lat = q % 2 ? 2.6 : -2.6;
    const jj = (kk + 1) % n;
    g.quad(at(kk, lat - 1.3, 0.055), at(kk, lat + 1.3, 0.055), at(jj, lat + 1.3, 0.055), at(jj, lat - 1.3, 0.055), PAL.line);
  }
  // pit lane, pit wall (the main straight's inner Armco stands in front of it), pit building with garages + tower
  const pit = TRACK.pit;
  g.quad([pit.x0 - 80, 0.03, pit.laneZ - 6], [pit.x0 - 80, 0.03, pit.laneZ + 6], [pit.x1 + 80, 0.03, pit.laneZ + 6], [pit.x1 + 80, 0.03, pit.laneZ - 6], PAL.asphalt);
  g.quad([pit.x0 - 80, 0.05, pit.laneZ - 0.2], [pit.x0 - 80, 0.05, pit.laneZ + 0.2], [pit.x1 + 80, 0.05, pit.laneZ + 0.2], [pit.x1 + 80, 0.05, pit.laneZ - 0.2], 0xffe39a);
  g.box(pit.x0 - 60, 0, pit.laneZ + 6.2, pit.x1 + 60, 1.2, pit.laneZ + 6.8, PAL.concrete);
  g.box(pit.x0, 0, pit.z0, pit.x1, 9, pit.z1, [0xf3e6d0, 0xf3e6d0, 0xf4f1ea, 0xf4f1ea, 0xf3e6d0, 0xf3e6d0]);
  const nG = 16;
  for (let i = 0; i < nG; i++) {
    const x0 = pit.x0 + 4 + ((pit.x1 - pit.x0 - 8) * i) / nG, x1 = x0 + (pit.x1 - pit.x0 - 8) / nG - 2;
    g.rectZ(x0, 0.2, x1, 5.5, pit.z1 + 0.05, 0x2a2d35, 1);
    g.rectZ(x0, 6.4, x1, 7.4, pit.z1 + 0.05, AD[(i + seed) % AD.length], 1);
  }
  // pit roof terrace + control tower at the start line
  g.box(pit.x0, 9, pit.z0 - 1, pit.x1, 9.6, pit.z1 + 3, 0xd9d2c5);
  g.box(-14, 9.6, pit.z0 + 2, 14, 22, pit.z1 - 2, [0xf3e6d0, 0xf3e6d0, 0xf4f1ea, 0xf4f1ea, 0x8fd0ec, 0xf3e6d0]);
  g.box(-15, 22, pit.z0 + 1, 15, 23, pit.z1 - 1, 0xff7a6b);
  // start gantry over the main straight: two posts, a beam with five red lights
  const gk = ks;
  const pL = at(gk, -W - 1.5, 0), pR = at(gk, W + 1.5, 0);
  g.box(pL[0] - 0.4, 0, pL[2] - 0.4, pL[0] + 0.4, 8.5, pL[2] + 0.4, PAL.steel);
  g.box(pR[0] - 0.4, 0, pR[2] - 0.4, pR[0] + 0.4, 8.5, pR[2] + 0.4, PAL.steel);
  g.beam(pL[0], 7.8, pL[2], pR[0], 7.8, pR[2], 1.3, 0x2a2d35);
  for (let i = 0; i < 5; i++) {
    const t = 0.3 + 0.1 * i;
    const x = pL[0] + (pR[0] - pL[0]) * t, z = pL[2] + (pR[2] - pL[2]) * t;
    g.box(x - 0.35, 7.3, z - 0.35, x + 0.35, 8.1, z + 0.35, 0xd9534f);
  }
  // sponsor boards along the outside of the main straight
  for (let i = 0; i < 12; i++) {
    const x0 = -300 + i * 50, x1 = x0 + 40;
    g.box(x0, 0, 163.2, x1, 2.2, 163.6, [0x2a2d35, 0x2a2d35, 0x2a2d35, 0x2a2d35, 0x2a2d35, AD[(i + seed) % AD.length]]);
  }
  return g.build();
}
