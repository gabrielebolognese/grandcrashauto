import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { Design, FinDef, WingDef } from './designs';
import type { RGB } from './builder';
import { len3 } from '../../core/math';

/**
 * P04 sky impostors: a ~150–300 triangle plane built from the design curves (fuselage tube from the profile, wing /
 * tailplane / fin planforms as thin plates, engine pods, nozzles) in ROOT space (design − centre of mass, nose +Z, left
 * wing +X), coloured from the livery. At 6–25 km a plane is 2–20 px: this reads exactly like the real thing for 1/15 of
 * the merged LOD's triangles. A warm window strip glows at night (`aEm` × uNight). Non-indexed, flat normals.
 */
export function buildImpostorGeometry(D: Design, com: THREE.Vector3): THREE.BufferGeometry {
  const pos: number[] = [];
  const col: number[] = [];
  const em: number[] = [];
  const gr: number[] = [];
  const cx = -com.x, cy = -com.y, cz = -com.z;
  const tri = (a: number[], b: number[], c: number[], k: RGB, e = 0, gear = 0) => {
    pos.push(a[0] + cx, a[1] + cy, a[2] + cz, b[0] + cx, b[1] + cy, b[2] + cz, c[0] + cx, c[1] + cy, c[2] + cz);
    for (let i = 0; i < 3; i++) {
      col.push(k[0], k[1], k[2]);
      em.push(e);
      gr.push(gear);
    }
  };
  /** A triangle wound to face away from the inside point o (closed solids built without thinking about winding). */
  const faceOut = (a: number[], b: number[], c: number[], o: number[], k: RGB, gear: number) => {
    const e1x = b[0] - a[0], e1y = b[1] - a[1], e1z = b[2] - a[2];
    const e2x = c[0] - a[0], e2y = c[1] - a[1], e2z = c[2] - a[2];
    const nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
    if (nx * (a[0] - o[0]) + ny * (a[1] - o[1]) + nz * (a[2] - o[2]) < 0) tri(a, c, b, k, 0, gear);
    else tri(a, b, c, k, 0, gear);
  };
  /** Both faces of a quad a-b-c-d (thin plates are seen from above and below). */
  const plate = (a: number[], b: number[], c: number[], d: number[], top: RGB, bottom: RGB) => {
    tri(a, b, c, top);
    tri(a, c, d, top);
    tri(a, c, b, bottom);
    tri(a, d, c, bottom);
  };

  // ── fuselage: 9 stations × 8-sided super-ellipse rings, top in the livery's top colour, belly in its bottom colour
  const P = D.profile;
  const L = D.liv.colors;
  const topC = L[0] ?? [0.95, 0.95, 0.95];
  const botC = L[L.length - 1] ?? topC;
  const U = [0, 0.035, 0.1, 0.25, 0.45, 0.65, 0.83, 0.94, 1];
  const SEG = 8;
  const rings: number[][][] = [];
  for (const u of U) {
    const z = P.zTail + (P.zNose - P.zTail) * u;
    const w = Math.max(0.02, P.w(z));
    const yt = P.yTop(z), yb = P.yBot(z);
    const ym = P.yMid ? P.yMid(z) : yb + 0.45 * (yt - yb);
    const ring: number[][] = [];
    for (let s = 0; s < SEG; s++) {
      const a = (s / SEG) * Math.PI * 2;
      const c = Math.cos(a), sn = Math.sin(a);
      ring.push([w * c, sn >= 0 ? ym + (yt - ym) * sn : ym + (ym - yb) * sn, z]);
    }
    rings.push(ring);
  }
  for (let k = 0; k < rings.length - 1; k++) {
    const r0 = rings[k], r1 = rings[k + 1];
    for (let s = 0; s < SEG; s++) {
      const s1 = (s + 1) % SEG;
      const upper = Math.sin(((s + 0.5) / SEG) * Math.PI * 2) > -0.2;
      const c = upper ? topC : botC;
      // outward winding: ring order is counter-clockwise seen from the nose (+Z)
      tri(r0[s], r0[s1], r1[s1], c);
      tri(r0[s], r1[s1], r1[s], c);
    }
  }
  // tail end: the livery's tail colour (a cap so the tube is closed)
  const tailEnd = D.colors.tailEnd ?? topC;
  const r0 = rings[0];
  const tc = [0, (r0[2][1] + r0[6][1]) / 2, P.zTail];
  for (let s = 0; s < SEG; s++) tri(tc, r0[(s + 1) % SEG], r0[s], tailEnd);
  const rn = rings[rings.length - 1];
  const nc = [0, (rn[2][1] + rn[6][1]) / 2, P.zNose];
  for (let s = 0; s < SEG; s++) tri(nc, rn[s], rn[(s + 1) % SEG], topC);

  // ── the cabin window strips (warm at night) on civil planes
  if (D.win) {
    const z0 = P.zTail + (P.zNose - P.zTail) * 0.18, z1 = P.zTail + (P.zNose - P.zTail) * 0.84;
    const winC: RGB = [0.1, 0.12, 0.16];
    const N = 4;
    for (let side = -1; side <= 1; side += 2) {
      for (let i = 0; i < N; i++) {
        const za = z0 + ((z1 - z0) * i) / N, zb = z0 + ((z1 - z0) * (i + 1)) / N;
        const wa = P.w(za) + 0.03, wb = P.w(zb) + 0.03;
        const ya = P.yBot(za) + 0.62 * (P.yTop(za) - P.yBot(za)), yb = P.yBot(zb) + 0.62 * (P.yTop(zb) - P.yBot(zb));
        const h = Math.max(0.12, (P.yTop(za) - P.yBot(za)) * 0.07);
        const a = [side * wa, ya - h, za], b = [side * wb, yb - h, zb], c = [side * wb, yb + h, zb], d = [side * wa, ya + h, za];
        if (side > 0) {
          tri(a, c, b, winC, 1);
          tri(a, d, c, winC, 1);
        } else {
          tri(a, b, c, winC, 1);
          tri(a, c, d, winC, 1);
        }
      }
    }
  }

  // ── wings + tailplanes: planform plates at the root, every break and the tip (mirrored)
  const wing = (W: WingDef, top: RGB, bottom: RGB) => {
    const xs = [W.x0, ...W.breaks.filter((b) => b > W.x0 && b < W.x1), W.x1];
    for (const side of [1, -1]) {
      for (let i = 0; i < xs.length - 1; i++) {
        const xa = xs[i], xb = xs[i + 1];
        const la = [side * xa, W.y(xa), W.le(xa)], lb = [side * xb, W.y(xb), W.le(xb)];
        const ta = [side * xa, W.y(xa), W.le(xa) - W.chord(xa)], tb = [side * xb, W.y(xb), W.le(xb) - W.chord(xb)];
        if (side > 0) plate(la, ta, tb, lb, top, bottom);
        else plate(la, lb, tb, ta, top, bottom);
      }
    }
  };
  wing(D.wing, D.colors.wingTop, D.colors.wingBottom);
  wing(D.tailplane, D.colors.tail, D.colors.wingBottom);

  // ── fin(s): a vertical plate on the centre line, or twin canted fins
  const fin = (F: FinDef, x: number, cant: number) => {
    const ys = [F.y0, (F.y0 + F.y1) / 2, F.y1];
    for (let i = 0; i < ys.length - 1; i++) {
      const ya = ys[i], yb = ys[i + 1];
      const xa = x + Math.tan(cant) * (ya - F.y0), xb = x + Math.tan(cant) * (yb - F.y0);
      const la = [xa, ya, F.le(ya)], lb = [xb, yb, F.le(yb)];
      const ta = [xa, ya, F.le(ya) - F.chord(ya)], tb = [xb, yb, F.le(yb) - F.chord(yb)];
      plate(la, ta, tb, lb, D.colors.tail, D.colors.tail);
    }
  };
  if (D.fin) fin(D.fin, 0, 0);
  if (D.fins) {
    const cant = (D.fins.cantDeg * Math.PI) / 180;
    fin(D.fins, D.fins.x, cant);
    fin(D.fins, -D.fins.x, -cant);
  }

  // ── engines: 6-sided pods (fans), nozzle cans (jets), a spinner (props)
  const pod = (fx: number, fy: number, fz: number, len: number, r0: number, r1: number, c: RGB, lip: RGB) => {
    const S = 6;
    const front: number[][] = [], back: number[][] = [];
    for (let s = 0; s < S; s++) {
      const a = (s / S) * Math.PI * 2;
      front.push([fx + Math.cos(a) * r0, fy + Math.sin(a) * r0, fz]);
      back.push([fx + Math.cos(a) * r1, fy + Math.sin(a) * r1, fz - len]);
    }
    // outward winding (the rings run front → back, toward −Z)
    for (let s = 0; s < S; s++) {
      const s1 = (s + 1) % S;
      tri(front[s], back[s1], front[s1], c);
      tri(front[s], back[s], back[s1], c);
    }
    const fcx = [fx, fy, fz];
    for (let s = 0; s < S; s++) tri(fcx, front[s], front[(s + 1) % S], lip);
  };
  for (const e of D.engines) {
    if (e.kind === 'fan') pod(e.front.x, e.front.y, e.front.z, e.length, e.rMax, e.rMax * 0.8, D.colors.nacelle, D.colors.nacelleLip ?? D.colors.nacelle);
    else if (e.kind === 'jet') pod(e.front.x, e.front.y, e.front.z, e.length, e.rFront, e.rNozzle, [0.18, 0.18, 0.2], [0.18, 0.18, 0.2]);
    else pod(e.front.x, e.front.y, e.front.z + e.spinnerLen, e.spinnerLen, 0.02, e.spinnerR, D.colors.nacelle, D.colors.nacelle);
  }

  // ── landing gear (P04-b): a strut prism + one wheel block per leg (twin / bogie sets as one wider block). Retractable
  // legs carry aGear = 1: the shader folds them into the centre of mass while the instance's gear is up; fixed gear
  // (the prop's spring legs + wheel pants) always shows.
  const box = (bx: number, by: number, bz: number, hx: number, hy: number, hz: number, k: RGB, gear: number) => {
    const o = [bx, by, bz];
    const P = (sx: number, sy: number, sz: number) => [bx + sx * hx, by + sy * hy, bz + sz * hz];
    for (const sx of [-1, 1]) {
      const a = P(sx, -1, -1), b = P(sx, 1, -1), c = P(sx, 1, 1), d = P(sx, -1, 1);
      faceOut(a, b, c, o, k, gear);
      faceOut(a, c, d, o, k, gear);
    }
    for (const sy of [-1, 1]) {
      const a = P(-1, sy, -1), b = P(1, sy, -1), c = P(1, sy, 1), d = P(-1, sy, 1);
      faceOut(a, b, c, o, k, gear);
      faceOut(a, c, d, o, k, gear);
    }
    for (const sz of [-1, 1]) {
      const a = P(-1, -1, sz), b = P(1, -1, sz), c = P(1, 1, sz), d = P(-1, 1, sz);
      faceOut(a, b, c, o, k, gear);
      faceOut(a, c, d, o, k, gear);
    }
  };
  const strut = (A: number[], B: number[], r: number, k: RGB, gear: number) => {
    const ax = B[0] - A[0], ay = B[1] - A[1], az = B[2] - A[2];
    const L = len3(ax, ay, az) || 1;
    const ux = ax / L, uy = ay / L, uz = az / L;
    // two unit vectors across the strut
    let px = 0, py = uz, pz = -uy;
    if (Math.abs(ux) > 0.9) {
      px = -uz;
      py = 0;
      pz = ux;
    }
    const pl = len3(px, py, pz) || 1;
    px /= pl;
    py /= pl;
    pz /= pl;
    const qx = uy * pz - uz * py, qy = uz * px - ux * pz, qz = ux * py - uy * px;
    const o = [(A[0] + B[0]) / 2, (A[1] + B[1]) / 2, (A[2] + B[2]) / 2];
    const ring = (C: number[]) => {
      const out: number[][] = [];
      for (let i = 0; i < 4; i++) {
        const t = (i + 0.5) * (Math.PI / 2);
        const c = Math.cos(t) * r, sn = Math.sin(t) * r;
        out.push([C[0] + px * c + qx * sn, C[1] + py * c + qy * sn, C[2] + pz * c + qz * sn]);
      }
      return out;
    };
    const r0 = ring(A), r1 = ring(B);
    for (let i = 0; i < 4; i++) {
      const j = (i + 1) % 4;
      faceOut(r0[i], r0[j], r1[j], o, k, gear);
      faceOut(r0[i], r1[j], r1[i], o, k, gear);
    }
  };
  const STRUT_C: RGB = [0.62, 0.63, 0.66];
  const TYRE_C: RGB = [0.07, 0.07, 0.075];
  for (const gd of D.gear ?? []) {
    const gear = gd.retractAxis ? 1 : 0;
    const top = [gd.top.x, gd.top.y, gd.top.z], wh = [gd.wheel.x, gd.wheel.y, gd.wheel.z];
    strut(top, wh, Math.max(0.06, gd.strutR * 1.6), STRUT_C, gear);
    const hw = gd.layout === 'single' ? gd.wheelW / 2 : (gd.track ?? gd.wheelW * 2.2) / 2 + gd.wheelW / 2;
    const hl = gd.layout === 'bogie' ? (gd.axleSpacing ?? gd.wheelR * 2.4) / 2 + gd.wheelR : gd.wheelR;
    box(wh[0], wh[1], wh[2], hw, gd.wheelR, hl, gd.pant ?? TYRE_C, gear);
  }

  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.setAttribute('aEm', new THREE.Float32BufferAttribute(em, 1));
  g.setAttribute('aGear', new THREE.Float32BufferAttribute(gr, 1));
  g.computeVertexNormals();
  g.computeBoundingSphere();
  return g;
}

/** Impostor haze length (m, clear air): SkyImpostors writes it from CONFIG.missiles.traffic.hazeL every frame. */
export const IMPOSTOR_UNIFORMS = {
  uHazeL: { value: 26000 },
  /** Draw audit: the per-instance (gear, true distance) of the ONE BatchedMesh of every type, by instance id (RGBA float). */
  uImpGd: { value: null as THREE.Texture | null },
};

/**
 * The impostor material: ONE MeshStandardMaterial program for every type (vertex colours), the window strips glowing
 * warm at night. Shared by all impostor meshes, which must carry the per-instance `iGd` attribute (x = gear down 0..1,
 * y = TRUE camera distance in m): instances beyond the clip range are radially squashed (same direction and angular
 * size, nearer: SkyImpostors), so the scene fog would read the squashed depth — the haze here uses the true distance
 * (fog: false). Gear up = the aGear vertices fold into the centre of mass.
 */
export function createImpostorMaterial(): THREE.MeshStandardMaterial {
  const m = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.42, metalness: 0.3, side: THREE.FrontSide });
  m.fog = false;
  m.onBeforeCompile = (shader) => {
    shader.uniforms.uNight = GLOBAL_UNIFORMS.uNight;
    shader.uniforms.uFogColor = GLOBAL_UNIFORMS.uFogColor;
    shader.uniforms.uFogDensity = GLOBAL_UNIFORMS.uFogDensity;
    shader.uniforms.uHazeL = IMPOSTOR_UNIFORMS.uHazeL;
    shader.uniforms.uImpGd = IMPOSTOR_UNIFORMS.uImpGd;
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        '#include <common>\nattribute float aEm;\nattribute float aGear;\nuniform float uHazeL;\nuniform float uFogDensity;\nvarying float vEm;\nvarying float vHaze;\n' +
          // BatchedMesh (every type, one multi-draw): the per-instance data comes from a texture by instance id
          '#ifdef USE_BATCHING\nuniform highp sampler2D uImpGd;\nvec2 impGdAt(const in float i) { int sz = textureSize(uImpGd, 0).x; int j = int(i); return texelFetch(uImpGd, ivec2(j % sz, j / sz), 0).xy; }\n#else\nattribute vec2 iGd;\n#endif',
      )
      .replace(
        '#include <begin_vertex>',
        '#include <begin_vertex>\n#ifdef USE_BATCHING\nvec2 impGd = impGdAt(getIndirectIndex(gl_DrawID));\n#else\nvec2 impGd = iGd;\n#endif\n' +
          'vEm = aEm;\ntransformed *= 1.0 - aGear * (1.0 - clamp(impGd.x, 0.0, 1.0));\nvHaze = 1.0 - exp(-impGd.y / max(600.0, uHazeL * (1.0 - 0.85 * uFogDensity)));',
      );
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying float vEm;\nvarying float vHaze;\nuniform float uNight;\nuniform vec3 uFogColor;')
      .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance += vEm * uNight * vec3(1.0, 0.74, 0.42) * 2.2;')
      .replace('#include <fog_fragment>', '#include <fog_fragment>\ngl_FragColor.rgb = mix(gl_FragColor.rgb, uFogColor, vHaze);');
  };
  m.customProgramCacheKey = () => 'sky-impostor-v3';
  return m;
}
