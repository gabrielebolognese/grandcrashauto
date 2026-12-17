import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { sharedMaterial } from '../../core/materials';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import { PINBALL } from './config';
import { Geo } from './geo';
import { ARC_Z, BACKBOX, bumpers, flippers, HALF_W, LANES, LEG_U, LEG_Z, loop, ramps, walls, X, Z0, Z_TOP } from './layout';
import { SEC_STATIC, secMaterial } from './materials';

/**
 * T6-N06-b · the far LOD of a table (> 2 km from the camera): ONE merged low mesh (playfield, rails, ramps, loop,
 * legs, backbox, in the shared section material so no new program) + its neon outline (the neon section material)
 * + the scoreboard as a GLOW CARD (an additive vertex-colour quad with a soft halo, fog-free, brighter at night: the
 * table is the brightest thing in the valley). Root-space geometry: the group carries the frame (top-level, core
 * shifts it). Built once per table (~3 k triangles), also used by the system for the surveyed table beyond the
 * 4.5 km lazy build radius.
 */

const C = {
  field: 0x1b2350, field2: 0x232c63, chrome: 0xd8dde4, steel: 0x3a3f4a, cream: 0xfff4e0, dark: 0x14182a,
  coral: 0xff7a6b, aqua: 0x5cc8d6, lilac: 0xb8a6e8, butter: 0xffe39a, mint: 0x9ee0c8, legs: 0x4a4f5c,
};
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3(1, 1, 1);
const AX_X = new THREE.Vector3(1, 0, 0);
const AX_Y = new THREE.Vector3(0, 1, 0);

export function glowMaterial(): THREE.MeshBasicMaterial {
  return sharedMaterial('pinball.glowcard', () => new THREE.MeshBasicMaterial({
    vertexColors: true, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false, fog: false, side: THREE.DoubleSide,
  }));
}

/** Glow card intensity: the neon pulse × day / night (one shared material, written once per frame by the system). */
export function setGlow(pulse: number): void {
  const night = Math.min(1, Math.max(0, GLOBAL_UNIFORMS.uNight.value));
  glowMaterial().color.setScalar(pulse * (0.35 + 1.25 * night));
}

export class FarLod {
  readonly root = new THREE.Group();
  private readonly meshes: THREE.Mesh[] = [];

  constructor(ctx: GameContext, f: { ax: number; ay: number; az: number; yaw: number }) {
    const tilt = (PINBALL.tiltDeg * Math.PI) / 180;
    const off = ctx.origin.offset;
    this.root.name = 'pinball.far';
    this.root.userData.owner = 'pinball';
    this.root.position.set(f.ax - off.x, f.ay, f.az - off.z);
    this.root.rotation.y = f.yaw;
    const sinT = Math.sin(tilt), cosT = Math.cos(tilt);
    // ── deck-space parts (rotated by the tilt afterwards)
    const vc = new Geo(), ne = new Geo(), rs = new Geo(), rn = new Geo();
    vc.s = ne.s = rs.s = rn.s = SEC_STATIC;
    const z0 = Z0, z1 = Z_TOP + 20;
    vc.box(0, -3, (z0 + z1) / 2, HALF_W, 3, (z1 - z0) / 2, C.field, 0, 0b110111); // no bottom face
    for (let z = 200; z < 1600; z += 580) vc.quad(0, 0.06, z + 145, HALF_W - 6, 145, C.field2);
    vc.ring(X(-20), 0.08, 640, 0, 40, C.cream, 12);
    vc.box(0, -10, (z0 + z1) / 2, LEG_U + 3, 3, (z1 - z0) / 2 - 20, C.steel, 0, 0b001011);
    let wi = 0;
    for (const w of walls()) {
      vc.beam(w.ax, w.h / 2, w.az, w.bx, w.h / 2, w.bz, w.t / 2, w.h / 2, w.chrome ? C.chrome : C.cream);
      ne.beam(w.ax, w.h + 0.6, w.az, w.bx, w.h + 0.6, w.bz, 1.2, 0.6, wi++ % 2 ? C.lilac : C.aqua, 2.4);
    }
    bumpers(PINBALL.bumper.radius).forEach((b, i) => {
      vc.cyl(b.x, 0, b.z, b.r, 7, C.cream, 8);
      ne.ring(b.x, 0.2, b.z, b.r + 2, b.r + 7, i % 2 ? C.coral : C.lilac, 10, 2.2);
    });
    for (const fd of flippers()) {
      const tx = fd.px + Math.cos(fd.rest) * fd.len, tz = fd.pz - Math.sin(fd.rest) * fd.len;
      ne.beam(fd.px, 4.5, fd.pz, tx, 4.5, tz, 6, 4.5, fd.color, 1.6);
    }
    for (const r of ramps()) {
      for (let j = 0; j + 1 < r.pts.length; j++) {
        const a = r.pts[j], b = r.pts[j + 1];
        vc.beam(a.x, a.y + 1, a.z, b.x, b.y + 1, b.z, r.width / 2, 1, C.chrome);
        if (a.y > 3) vc.beam(a.x, 0, a.z, a.x, a.y, a.z, 1.2, 1.2, C.steel);
      }
    }
    {
      const L = loop();
      const N = 12;
      for (let j = 0; j < N; j++) {
        const t0 = j / N, t1 = (j + 1) / N;
        const a0 = t0 * Math.PI * 2, a1 = t1 * Math.PI * 2;
        vc.beam(L.x - L.shift * t0, L.r - L.r * Math.cos(a0), L.z + L.r * Math.sin(a0), L.x - L.shift * t1, L.r - L.r * Math.cos(a1), L.z + L.r * Math.sin(a1), L.width / 2, 1.2, C.chrome);
      }
      ne.ring(L.x, 0.2, L.z - 30, 6, 10, C.mint, 8, 2);
    }
    for (const u of LANES.u) ne.ring(X(u), 0.2, LANES.lampZ, 0, 6, C.butter, 8, 1.6);
    void ARC_Z;
    // ── root-space parts: legs (to the ground), backbox (vertical)
    _q.setFromAxisAngle(AX_Y, f.yaw);
    _q2.setFromAxisAngle(AX_X, -tilt);
    _q.multiply(_q2);
    const M = new THREE.Matrix4().compose(this.root.position, _q, _s);
    const leg = (x: number, y: number, z: number, w: number) => {
      const ty = y * cosT + z * sinT, tz = -y * sinT + z * cosT;
      _p.set(x, y, z).applyMatrix4(M);
      let g = 0;
      try {
        g = ctx.world.groundHeightAt(_p.x, _p.z);
        if (!Number.isFinite(g)) g = 0;
      } catch {
        g = 0;
      }
      const base = Math.max(g, _p.y - PINBALL.survey.maxLeg) - 3 - this.root.position.y;
      const h = Math.max(4, ty - base);
      rs.box(x, base + h / 2, tz, w / 2, h / 2, w / 2, C.legs, 0, 0b110011);
    };
    for (const z of LEG_Z) for (const u of [-LEG_U, LEG_U]) leg(X(u), -12, z, 8);
    const B = BACKBOX;
    const by = B.z * sinT, bz = B.z * cosT;
    leg(X(-70), 0, B.z + 8, 9);
    leg(X(70), 0, B.z + 8, 9);
    rs.box(0, by + B.h / 2 + 6, bz + 8, B.w / 2 + 3, B.h / 2 + 4, 8, C.dark);
    rs.box(0, by + B.h + 34, bz + 6, 21, 21, 2, C.cream);
    const bw = (B.board.cols * B.board.pitch) / 2 + 3, b0 = by + B.board.y0 - 2, b1 = by + B.board.y0 + B.board.rows * B.board.pitch + 1;
    rn.box(0, b0, bz - 0.5, bw, 0.9, 0.9, C.coral, 0, 63, 2.6);
    rn.box(0, b1, bz - 0.5, bw, 0.9, 0.9, C.coral, 0, 63, 2.6);
    rn.box(bw, (b0 + b1) / 2, bz - 0.5, 0.9, (b1 - b0) / 2, 0.9, C.coral, 0, 63, 2.6);
    rn.box(-bw, (b0 + b1) / 2, bz - 0.5, 0.9, (b1 - b0) / 2, 0.9, C.coral, 0, 63, 2.6);
    rn.ring(0, by + B.h + 34, bz + 3.5, 19, 25, C.butter, 14, 2.2);
    // ── merge: tilt the deck parts into root space
    _m.makeRotationAxis(AX_X, -tilt);
    const mk = (deck: Geo, root: Geo): THREE.BufferGeometry => {
      const a = deck.build().applyMatrix4(_m);
      const b = root.build();
      const g = mergeGeometries([a, b]) ?? a;
      if (g !== a) a.dispose();
      b.dispose();
      g.computeBoundingSphere();
      return g;
    };
    const kinds: [THREE.BufferGeometry, THREE.Material][] = [[mk(vc, rs), secMaterial('vc')], [mk(ne, rn), secMaterial('neon')]];
    for (const [g, mat] of kinds) {
      const mesh = new THREE.Mesh(g, mat);
      mesh.userData.owner = 'pinball';
      mesh.castShadow = false;
      mesh.receiveShadow = false;
      this.meshes.push(mesh);
      this.root.add(mesh);
    }
    // ── the glow card over the board: bright core + a halo fading to black (additive)
    {
      const cy = by + B.board.y0 + (B.board.rows * B.board.pitch) / 2, cz = bz - 1.5;
      const hw = (B.board.cols * B.board.pitch) / 2, hh = (B.board.rows * B.board.pitch) / 2;
      const H = 70; // halo reach (m)
      const pos: number[] = [], col: number[] = [];
      const core = [2.4, 1.05, 0.25], rim = [1.2, 0.5, 0.12];
      const v = (x: number, y: number, c: number[]) => {
        pos.push(x, cy + y, cz);
        col.push(c[0], c[1], c[2]);
      };
      const zero = [0, 0, 0];
      // core quad (faces −Z: the table side)
      const quad = (ax: number, ay: number, ca: number[], bx: number, by2: number, cb: number[], cx: number, cy2: number, cc: number[], dx: number, dy: number, cd: number[]) => {
        v(ax, ay, ca); v(cx, cy2, cc); v(bx, by2, cb);
        v(ax, ay, ca); v(dx, dy, cd); v(cx, cy2, cc);
      };
      quad(-hw, -hh, core, hw, -hh, core, hw, hh, core, -hw, hh, core);
      // halo: 4 trapezoids from the core edge (rim colour) out to H (black)
      quad(-hw, hh, rim, hw, hh, rim, hw + H, hh + H, zero, -hw - H, hh + H, zero);
      quad(hw, -hh, rim, -hw, -hh, rim, -hw - H, -hh - H, zero, hw + H, -hh - H, zero);
      quad(hw, hh, rim, hw, -hh, rim, hw + H, -hh - H, zero, hw + H, hh + H, zero);
      quad(-hw, -hh, rim, -hw, hh, rim, -hw - H, hh + H, zero, -hw - H, -hh - H, zero);
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
      g.computeBoundingSphere();
      const card = new THREE.Mesh(g, glowMaterial());
      card.name = 'pinball.glowcard';
      card.userData.owner = 'pinball';
      card.renderOrder = 2;
      this.meshes.push(card);
      this.root.add(card);
    }
  }

  get visible(): boolean {
    return this.root.visible;
  }
  set visible(on: boolean) {
    this.root.visible = on;
  }

  dispose(): void {
    for (const m of this.meshes) m.geometry.dispose();
    this.meshes.length = 0;
    this.root.removeFromParent();
  }
}
