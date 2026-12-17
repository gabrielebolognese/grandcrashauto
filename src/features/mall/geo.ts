import * as THREE from 'three';
import { GB } from '../parking/geo';

/** T5-N05 · geometry helpers on top of T5-N02's vertex-colour builder (GB). Mall-local metres. */

/** Collider box (mall-local): centre, half extents, pitch about +X (rad), roll about +Z (rad). */
export interface ColBox {
  x: number;
  y: number;
  z: number;
  hx: number;
  hy: number;
  hz: number;
  pitch: number;
  /** yaw about +Y (rad, three rotY; applied before the pitch) */
  yaw?: number;
  /** 'cyl' = Rapier cylinder (hx = radius, hy = half height) */
  cyl?: boolean;
  /** D03 segment (−1 = static shell) */
  seg: number;
  /** pane index (−1 none) */
  pane: number;
  kind: 'slab' | 'wall' | 'col' | 'rail' | 'glass' | 'ramp' | 'esc' | 'misc';
}

export function col(out: ColBox[], x: number, y: number, z: number, hx: number, hy: number, hz: number, kind: ColBox['kind'], seg = -1, pitch = 0): void {
  out.push({ x, y, z, hx, hy, hz, pitch, seg, pane: -1, kind });
}

/** Box from min / max corners (axis aligned). */
export function boxMM(g: GB, x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, hex: number, top?: number): void {
  if (x1 - x0 < 1e-3 || y1 - y0 < 1e-3 || z1 - z0 < 1e-3) return;
  g.box((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2, (x1 - x0) / 2, (y1 - y0) / 2, (z1 - z0) / 2, hex, 0, top);
}

/** Same + its collider. */
export function solidMM(g: GB, cols: ColBox[], x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, hex: number, kind: ColBox['kind'], top?: number): void {
  if (x1 - x0 < 1e-3 || y1 - y0 < 1e-3 || z1 - z0 < 1e-3) return;
  boxMM(g, x0, y0, z0, x1, y1, z1, hex, top);
  col(cols, (x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2, (x1 - x0) / 2, (y1 - y0) / 2, (z1 - z0) / 2, kind);
}

/** Vertical cylinder (open or capped) from y0 to y1, radii r0 (bottom) r1 (top). */
export function cyl(g: GB, cx: number, y0: number, cz: number, r0: number, r1: number, y1: number, segs: number, hex: number, caps = true, top?: number): void {
  for (let i = 0; i < segs; i++) {
    const a = (i / segs) * Math.PI * 2, b = ((i + 1) / segs) * Math.PI * 2;
    const ca = Math.cos(a), sa = Math.sin(a), cb = Math.cos(b), sb = Math.sin(b);
    g.quad([cx + ca * r0, y0, cz + sa * r0], [cx + ca * r1, y1, cz + sa * r1], [cx + cb * r1, y1, cz + sb * r1], [cx + cb * r0, y0, cz + sb * r0], hex);
    if (caps) {
      if (r1 > 0) g.tri(cx, y1, cz, cx + cb * r1, y1, cz + sb * r1, cx + ca * r1, y1, cz + sa * r1, top ?? hex);
      if (r0 > 0) g.tri(cx, y0, cz, cx + ca * r0, y0, cz + sa * r0, cx + cb * r0, y0, cz + sb * r0, hex);
    }
  }
}

/** Ring wall (annulus band) r0..r1 from y0 to y1. */
export function ring(g: GB, cx: number, y0: number, cz: number, r0: number, r1: number, y1: number, segs: number, hex: number, top?: number): void {
  for (let i = 0; i < segs; i++) {
    const a = (i / segs) * Math.PI * 2, b = ((i + 1) / segs) * Math.PI * 2;
    const ca = Math.cos(a), sa = Math.sin(a), cb = Math.cos(b), sb = Math.sin(b);
    g.quad([cx + ca * r1, y0, cz + sa * r1], [cx + ca * r1, y1, cz + sa * r1], [cx + cb * r1, y1, cz + sb * r1], [cx + cb * r1, y0, cz + sb * r1], hex);
    g.quad([cx + cb * r0, y0, cz + sb * r0], [cx + cb * r0, y1, cz + sb * r0], [cx + ca * r0, y1, cz + sa * r0], [cx + ca * r0, y0, cz + sa * r0], hex);
    g.quad([cx + ca * r0, y1, cz + sa * r0], [cx + cb * r0, y1, cz + sb * r0], [cx + cb * r1, y1, cz + sb * r1], [cx + ca * r1, y1, cz + sa * r1], top ?? hex);
  }
}

/** Disc (flat, facing up) at y. */
export function disc(g: GB, cx: number, y: number, cz: number, r: number, segs: number, hex: number): void {
  for (let i = 0; i < segs; i++) {
    const a = (i / segs) * Math.PI * 2, b = ((i + 1) / segs) * Math.PI * 2;
    g.tri(cx, y, cz, cx + Math.cos(b) * r, y, cz + Math.sin(b) * r, cx + Math.cos(a) * r, y, cz + Math.sin(a) * r, hex);
  }
}

/** A sloped slab (ramp / escalator): x0..x1, from (za, ya) to (zb, yb) top surface, thickness th, + optional sides. */
export function slope(g: GB, x0: number, x1: number, za: number, ya: number, zb: number, yb: number, th: number, top: number, side: number): void {
  const A0 = [x0, ya, za], A1 = [x1, ya, za], B0 = [x0, yb, zb], B1 = [x1, yb, zb];
  const a0 = [x0, ya - th, za], a1 = [x1, ya - th, za], b0 = [x0, yb - th, zb], b1 = [x1, yb - th, zb];
  const up = zb > za;
  if (up) {
    g.quad(A1, A0, B0, B1, top);
    g.quad(a0, a1, b1, b0, side);
    g.quad(A0, a0, b0, B0, side);
    g.quad(a1, A1, B1, b1, side);
  } else {
    g.quad(A0, A1, B1, B0, top);
    g.quad(a1, a0, b0, b1, side);
    g.quad(a0, A0, B0, b0, side);
    g.quad(A1, a1, b1, B1, side);
  }
}

/** Unit quad (−0.5..0.5 in X and Y, normal +Z): panes, shafts. */
export function unitQuad(): THREE.BufferGeometry {
  const g = new THREE.PlaneGeometry(1, 1);
  return g;
}

/** Lamp / sign builder: quads with uv (into the sign atlas) + aLamp + colour. */
export class LB {
  pos: number[] = [];
  uv: number[] = [];
  lamp: number[] = [];
  col: number[] = [];

  /** Quad corners a b c d (ccw from the front), uv rect u0 v0 u1 v1 (a = u0 v0, b = u1 v0, c = u1 v1, d = u0 v1). */
  quad(a: ArrayLike<number>, b: ArrayLike<number>, c: ArrayLike<number>, d: ArrayLike<number>, u0: number, v0: number, u1: number, v1: number, lamp: number, r = 1, gg = 1, bb = 1): void {
    const P = [a, b, c, a, c, d];
    const U = [u0, v0, u1, v0, u1, v1, u0, v0, u1, v1, u0, v1];
    for (let i = 0; i < 6; i++) {
      this.pos.push(P[i][0], P[i][1], P[i][2]);
      this.uv.push(U[i * 2], U[i * 2 + 1]);
      this.lamp.push(lamp);
      this.col.push(r, gg, bb);
    }
  }

  build(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    g.setAttribute('aLamp', new THREE.Float32BufferAttribute(this.lamp, 1));
    g.computeBoundingBox();
    g.computeBoundingSphere();
    return g;
  }
}

/** Strip a GB geometry down to position / normal / color (BatchedMesh needs identical attribute sets). */
export function gbGeo(g: GB): THREE.BufferGeometry {
  const geo = g.build();
  return geo;
}
