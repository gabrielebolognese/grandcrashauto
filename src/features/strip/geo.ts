import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { sharedMaterial } from '../../core/materials';
import { FAR_SQUASH_PARS, HORIZON_UNIFORMS } from '../../terrain/horizon';

/**
 * T5-N04 · Geometry builder + the ONE facade material of the strip. Every strip mesh (deck, podiums, tower bands,
 * sign frames, the turntable) carries the same attribute set (position, normal, color, aGlow, aWin) so the movers
 * batch into one BatchedMesh and the statics merge into one mesh, all on one shared material:
 *  - aGlow = surface class (see `GL`): plain, window glass (lit window grid at night), neon (pulsing), equalizer
 *    (the Jukebox facade bars on a 120 bpm beat), gold, water, marquee bulbs (chasing), chrome;
 *  - aWin = facade coordinates (m, tower frame): horizontal run, height. Window cells / bars / bulbs read it.
 * Neon reads `uNight`: soft by day, blazing at night (bloom does the rest; no lights).
 */

export const GL = { plain: 0, window: 1, neon: 2, eq: 3, gold: 4, water: 5, bulbs: 6, chrome: 7 } as const;

const _c = new THREE.Color();

export class SG {
  pos: number[] = [];
  col: number[] = [];
  glow: number[] = [];
  win: number[] = [];
  /** > 0: aWin.x = angle × polarR around the local Y axis (round towers), else x + z. */
  polarR = 0;
  /** added to aWin (tower frame offset) */
  wx = 0;
  wy = 0;

  private winOf(x: number, y: number, z: number): void {
    const u = this.polarR > 0 ? Math.atan2(z, x) * this.polarR : x + z;
    this.win.push(u + this.wx, y + this.wy);
  }

  tri(ax: number, ay: number, az: number, bx: number, by: number, bz: number, cx: number, cy: number, cz: number, hex: number, g = 0): void {
    _c.setHex(hex);
    this.pos.push(ax, ay, az, bx, by, bz, cx, cy, cz);
    for (let i = 0; i < 3; i++) {
      this.col.push(_c.r, _c.g, _c.b);
      this.glow.push(g);
    }
    this.winOf(ax, ay, az);
    this.winOf(bx, by, bz);
    this.winOf(cx, cy, cz);
  }

  /** Quad a b c d (counter-clockwise seen from the front). */
  quad(a: ArrayLike<number>, b: ArrayLike<number>, c: ArrayLike<number>, d: ArrayLike<number>, hex: number, g = 0): void {
    this.tri(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2], hex, g);
    this.tri(a[0], a[1], a[2], c[0], c[1], c[2], d[0], d[1], d[2], hex, g);
  }

  /** Box (centre, half extents) rotated by yaw about Y; per-face classes: sides / top. */
  box(cx: number, cy: number, cz: number, hx: number, hy: number, hz: number, hex: number, g = 0, yaw = 0, top?: number, gTop?: number, bottom = true): void {
    const c = Math.cos(yaw), s = Math.sin(yaw);
    const P = (x: number, y: number, z: number): number[] => [cx + x * c + z * s, cy + y, cz - x * s + z * c];
    const p000 = P(-hx, -hy, -hz), p100 = P(hx, -hy, -hz), p110 = P(hx, hy, -hz), p010 = P(-hx, hy, -hz);
    const p001 = P(-hx, -hy, hz), p101 = P(hx, -hy, hz), p111 = P(hx, hy, hz), p011 = P(-hx, hy, hz);
    this.quad(p001, p101, p111, p011, hex, g);
    this.quad(p100, p000, p010, p110, hex, g);
    this.quad(p101, p100, p110, p111, hex, g);
    this.quad(p000, p001, p011, p010, hex, g);
    this.quad(p011, p111, p110, p010, top ?? hex, gTop ?? g);
    if (bottom) this.quad(p000, p100, p101, p001, hex, g);
  }

  /** Box from min / max corners (axis aligned). */
  boxMM(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, hex: number, g = 0, top?: number, gTop?: number): void {
    if (x1 - x0 < 1e-3 || y1 - y0 < 1e-3 || z1 - z0 < 1e-3) return;
    this.box((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2, (x1 - x0) / 2, (y1 - y0) / 2, (z1 - z0) / 2, hex, g, 0, top, gTop);
  }

  /** Oriented box by a matrix (unit cube −1..1 scaled by half extents, then m). */
  boxM(m: THREE.Matrix4, hx: number, hy: number, hz: number, hex: number, g = 0): void {
    const e = m.elements;
    const P = (x: number, y: number, z: number): number[] => {
      x *= hx;
      y *= hy;
      z *= hz;
      return [e[0] * x + e[4] * y + e[8] * z + e[12], e[1] * x + e[5] * y + e[9] * z + e[13], e[2] * x + e[6] * y + e[10] * z + e[14]];
    };
    const p000 = P(-1, -1, -1), p100 = P(1, -1, -1), p110 = P(1, 1, -1), p010 = P(-1, 1, -1);
    const p001 = P(-1, -1, 1), p101 = P(1, -1, 1), p111 = P(1, 1, 1), p011 = P(-1, 1, 1);
    this.quad(p001, p101, p111, p011, hex, g);
    this.quad(p100, p000, p010, p110, hex, g);
    this.quad(p101, p100, p110, p111, hex, g);
    this.quad(p000, p001, p011, p010, hex, g);
    this.quad(p011, p111, p110, p010, hex, g);
    this.quad(p000, p100, p101, p001, hex, g);
  }

  /** Strut (square section t) between two points. */
  strut(ax: number, ay: number, az: number, bx: number, by: number, bz: number, t: number, hex: number, g = 0): void {
    const dx = bx - ax, dy = by - ay, dz = bz - az;
    const L = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (L < 1e-3) return;
    _v.set(dx / L, dy / L, dz / L);
    _q.setFromUnitVectors(_up, _v);
    _m.compose(_p.set((ax + bx) / 2, (ay + by) / 2, (az + bz) / 2), _q, _one);
    this.boxM(_m, t / 2, L / 2, t / 2, hex, g);
  }

  /** Vertical frustum ring from y0 (radius r0) to y1 (r1), n sides, optional caps. */
  cyl(cx: number, y0: number, cz: number, r0: number, r1: number, y1: number, n: number, hex: number, g = 0, caps = true, top?: number, gTop?: number, phase = 0): void {
    for (let i = 0; i < n; i++) {
      const a = phase + (i / n) * Math.PI * 2, b = phase + ((i + 1) / n) * Math.PI * 2;
      const ca = Math.cos(a), sa = Math.sin(a), cb = Math.cos(b), sb = Math.sin(b);
      this.quad([cx + cb * r0, y0, cz + sb * r0], [cx + ca * r0, y0, cz + sa * r0], [cx + ca * r1, y1, cz + sa * r1], [cx + cb * r1, y1, cz + sb * r1], hex, g);
      if (caps) {
        if (r1 > 0) this.tri(cx, y1, cz, cx + cb * r1, y1, cz + sb * r1, cx + ca * r1, y1, cz + sa * r1, top ?? hex, gTop ?? g);
        if (r0 > 0) this.tri(cx, y0, cz, cx + ca * r0, y0, cz + sa * r0, cx + cb * r0, y0, cz + sb * r0, hex, g);
      }
    }
  }

  /** Horizontal cylinder along X (centre, radius, half length). */
  cylX(cx: number, cy: number, cz: number, r: number, hl: number, n: number, hex: number, g = 0, capHex?: number, gCap?: number): void {
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2, b = ((i + 1) / n) * Math.PI * 2;
      const ya = Math.cos(a) * r, za = Math.sin(a) * r, yb = Math.cos(b) * r, zb = Math.sin(b) * r;
      this.quad([cx - hl, cy + ya, cz + za], [cx - hl, cy + yb, cz + zb], [cx + hl, cy + yb, cz + zb], [cx + hl, cy + ya, cz + za], hex, g);
      this.tri(cx + hl, cy, cz, cx + hl, cy + ya, cz + za, cx + hl, cy + yb, cz + zb, capHex ?? hex, gCap ?? g);
      this.tri(cx - hl, cy, cz, cx - hl, cy + yb, cz + zb, cx - hl, cy + ya, cz + za, capHex ?? hex, gCap ?? g);
    }
  }

  /** Flat polygon (fan, convex) at height y facing up (+1) or down (−1). */
  poly(pts: number[][], y: number, hex: number, g = 0, up = 1): void {
    for (let k = 1; k + 1 < pts.length; k++) {
      const a = pts[0], b = pts[k], c = pts[k + 1];
      // plans run in DECREASING angle (atan2(z, x)) order (see towers.ts `rect`)
      if (up > 0) this.tri(a[0], y, a[1], b[0], y, b[1], c[0], y, c[1], hex, g);
      else this.tri(a[0], y, a[1], c[0], y, c[1], b[0], y, b[1], hex, g);
    }
  }

  /** Sphere (lat-long) */
  sphere(cx: number, cy: number, cz: number, r: number, n: number, hex: number, g = 0): void {
    const rows = Math.max(3, n >> 1);
    for (let j = 0; j < rows; j++) {
      const t0 = (j / rows) * Math.PI, t1 = ((j + 1) / rows) * Math.PI;
      for (let i = 0; i < n; i++) {
        const a = (i / n) * Math.PI * 2, b = ((i + 1) / n) * Math.PI * 2;
        const P = (t: number, p: number): number[] => [cx + Math.sin(t) * Math.cos(p) * r, cy + Math.cos(t) * r, cz + Math.sin(t) * Math.sin(p) * r];
        this.quad(P(t0, a), P(t0, b), P(t1, b), P(t1, a), hex, g);
      }
    }
  }

  get vertexCount(): number {
    return this.pos.length / 3;
  }

  /** Bounds of everything added so far → out (min x,y,z, max x,y,z). */
  bounds(out: number[]): number[] {
    let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
    const p = this.pos;
    for (let i = 0; i < p.length; i += 3) {
      if (p[i] < x0) x0 = p[i];
      if (p[i] > x1) x1 = p[i];
      if (p[i + 1] < y0) y0 = p[i + 1];
      if (p[i + 1] > y1) y1 = p[i + 1];
      if (p[i + 2] < z0) z0 = p[i + 2];
      if (p[i + 2] > z1) z1 = p[i + 2];
    }
    out[0] = x0;
    out[1] = y0;
    out[2] = z0;
    out[3] = x1;
    out[4] = y1;
    out[5] = z1;
    return out;
  }

  /** Move every vertex (not aWin). */
  translate(dx: number, dy: number, dz: number): void {
    const p = this.pos;
    for (let i = 0; i < p.length; i += 3) {
      p[i] += dx;
      p[i + 1] += dy;
      p[i + 2] += dz;
    }
  }

  build(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    g.setAttribute('aGlow', new THREE.Float32BufferAttribute(this.glow, 1));
    g.setAttribute('aWin', new THREE.Float32BufferAttribute(this.win, 2));
    g.computeVertexNormals();
    g.computeBoundingBox();
    g.computeBoundingSphere();
    return g;
  }
}

const _v = new THREE.Vector3();
const _p = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);
const _one = new THREE.Vector3(1, 1, 1);
const _q = new THREE.Quaternion();
const _m = new THREE.Matrix4();

/** Strip-wide shader state (shared by every strip: the jackpot gold flash, the implosion countdown flicker). */
export const STRIP_U = {
  uGold: { value: 0 },
  uFlicker: { value: 0 },
};

/** W04 far squash on a material's vertex shader (never clipped by the far plane: the sky beam from 15 km). */
export function squashVertex(sh: { vertexShader: string; uniforms: Record<string, THREE.IUniform> }): void {
  sh.uniforms.uTSquash = HORIZON_UNIFORMS.uTSquash;
  sh.vertexShader = sh.vertexShader
    .replace('#include <common>', `#include <common>\n${FAR_SQUASH_PARS}`)
    .replace('#include <project_vertex>', '#include <project_vertex>\nmvPosition = farSquash(mvPosition);\ngl_Position = projectionMatrix * mvPosition;');
}

/** The shared facade material (vertex colours + classes). `far`: the silhouette's variant (no fog). */
export function stripMaterial(far = false): THREE.MeshStandardMaterial {
  return sharedMaterial(far ? 'strip.facade.far' : 'strip.facade', () => {
    // DoubleSide: hand-built facades never vanish through a flipped quad (three flips the normal on back faces)
    const m = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.72, metalness: 0.05, side: THREE.DoubleSide, fog: !far });
    m.name = far ? 'strip.facade.far' : 'strip.facade';
    m.onBeforeCompile = (sh) => {
      sh.uniforms.uTime = GLOBAL_UNIFORMS.uTime;
      sh.uniforms.uNight = GLOBAL_UNIFORMS.uNight;
      sh.uniforms.uGold = STRIP_U.uGold;
      sh.uniforms.uFlicker = STRIP_U.uFlicker;
      squashVertex(sh);
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nattribute float aGlow;\nattribute vec2 aWin;\nvarying float vGlow;\nvarying vec2 vWin;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nvGlow = aGlow;\nvWin = aWin;');
      sh.fragmentShader = sh.fragmentShader
        .replace(
          '#include <common>',
          `#include <common>
uniform float uTime;
uniform float uNight;
uniform float uGold;
uniform float uFlicker;
varying float vGlow;
varying vec2 vWin;
float sHash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }`,
        )
        .replace(
          '#include <roughnessmap_fragment>',
          `#include <roughnessmap_fragment>
float sCls = floor(vGlow + 0.5);
if (sCls == 1.0) roughnessFactor = 0.12;
else if (sCls == 4.0) roughnessFactor = 0.24;
else if (sCls == 5.0) roughnessFactor = 0.04;
else if (sCls == 7.0) roughnessFactor = 0.08;`,
        )
        .replace(
          '#include <metalnessmap_fragment>',
          `#include <metalnessmap_fragment>
if (sCls == 1.0) metalnessFactor = 0.55;
else if (sCls == 4.0) metalnessFactor = 0.92;
else if (sCls == 5.0) metalnessFactor = 0.25;
else if (sCls == 7.0) metalnessFactor = 1.0;`,
        )
        .replace(
          '#include <emissivemap_fragment>',
          `#include <emissivemap_fragment>
{
  float night = clamp(uNight, 0.0, 1.0);
  float flick = 1.0 - uFlicker * step(0.5, sHash(vec2(floor(uTime * 12.0), floor(vWin.y * 0.25))));
  if (sCls == 1.0) {
    vec2 cs = vec2(3.2, 4.0);
    vec2 cell = floor(vWin / cs);
    vec2 f = fract(vWin / cs);
    float frame = step(0.1, f.x) * step(f.x, 0.9) * step(0.16, f.y) * step(f.y, 0.86);
    float lit = step(0.42, sHash(cell));
    vec3 warm = mix(vec3(1.0, 0.78, 0.5), vec3(1.0, 0.86, 0.35), uGold);
    totalEmissiveRadiance += warm * frame * lit * (0.03 + 1.1 * night) * flick;
    diffuseColor.rgb *= mix(1.0, 0.75, frame);
  } else if (sCls == 2.0) {
    float pulse = 0.82 + 0.18 * sin(uTime * 3.6 + vWin.y * 0.21 + vWin.x * 0.07);
    totalEmissiveRadiance += vColor.rgb * (0.55 + 2.6 * night) * pulse * flick;
  } else if (sCls == 3.0) {
    float col = floor(vWin.x / 4.6);
    float t = uTime;
    float beat = pow(1.0 - fract(t * 2.0), 3.0);
    float lvl = 0.25 + 0.6 * abs(sin(t * 2.7 + col * 1.31) * sin(t * 1.3 + col * 0.57)) + 0.15 * beat;
    float row = floor(vWin.y / 4.0);
    float on = step(row, lvl * 40.0) * step(0.12, fract(vWin.x / 4.6)) * step(fract(vWin.x / 4.6), 0.88) * step(0.2, fract(vWin.y / 4.0));
    vec3 c = mix(vec3(0.2, 1.0, 0.55), vec3(1.0, 0.85, 0.2), smoothstep(10.0, 26.0, row));
    c = mix(c, vec3(1.0, 0.25, 0.3), smoothstep(26.0, 36.0, row));
    totalEmissiveRadiance += c * on * (0.6 + 2.2 * night) * flick;
    diffuseColor.rgb *= 0.35;
  } else if (sCls == 5.0) {
    totalEmissiveRadiance += vec3(0.1, 0.35, 0.5) * night * (0.6 + 0.4 * sin(uTime * 0.7 + vWin.x * 0.05));
  } else if (sCls == 6.0) {
    float on = step(0.55, fract((vWin.x + vWin.y) * 0.5 - uTime * 3.0));
    totalEmissiveRadiance += vec3(1.0, 0.85, 0.55) * (0.25 + on * (0.6 + 2.0 * night)) * flick;
  } else if (sCls == 4.0) {
    totalEmissiveRadiance += vColor.rgb * uGold * 0.6;
  }
}`,
        );
    };
    m.customProgramCacheKey = () => (far ? 'strip.facade.far.v2' : 'strip.facade.v2');
    return m;
  });
}
