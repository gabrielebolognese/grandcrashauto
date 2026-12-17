import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { sharedMaterial } from '../../core/materials';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { warmMaterials } from '../../core/warm';
import { Rng } from '../../core/rng';
import { CONFIG } from '../../config';
import type { DestructibleHandle } from '../damage/types';
import { GeoB } from '../works/geo';
import { TUBE } from './config';
import { tubeKit } from './kit';
import type { Tube } from './Tube';

/**
 * T5-N07 · the sea outside the glass gallery (drawn only while the camera is within `R_SHOW` m of it): kelp forests
 * swaying in the vertex shader, 3 fish schools circling on curves (GPU, zero CPU per frame; they scatter from a
 * breach), a sunken freighter 60 m off the gallery (D01: its hull blows), god-rays (additive gradient blades) falling
 * through the water, and the extra touch: a whale's shadow sliding over the roof every ~90 s. All children of the
 * tube's root (anchor-relative, origin-shift free). 5 draws.
 */

const R_SHOW = 520;
const KELP = 260;
const FISH_PER = 70;
const SCHOOLS = 3;
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _s = new THREE.Vector3();
const _e = new THREE.Euler();

/** School uniforms: xyz = centre (anchor-relative), w = radius; speed, height, scatter in uFishB. */
interface Kit {
  kelp: THREE.MeshStandardMaterial;
  fish: THREE.MeshStandardMaterial;
  rays: THREE.MeshBasicMaterial;
  kelpGeo: THREE.BufferGeometry;
  fishGeo: THREE.BufferGeometry;
  rayGeo: THREE.BufferGeometry;
  whaleGeo: THREE.BufferGeometry;
  wreckGeo: THREE.BufferGeometry;
}
let kit: Kit | null = null;

function kelpGeometry(): THREE.BufferGeometry {
  // a ribbon of 8 segments, 1 m wide, unit height (scaled per instance); aH = height fraction (sway grows upward)
  const pos: number[] = [], col: number[] = [], hh: number[] = [];
  const N = 8;
  for (let i = 0; i < N; i++) {
    const y0 = i / N, y1 = (i + 1) / N;
    const w0 = 0.5 * (1 - y0 * 0.5), w1 = 0.5 * (1 - y1 * 0.5);
    const c0 = [0.18 + 0.2 * y0, 0.32 + 0.18 * y0, 0.1], c1 = [0.18 + 0.2 * y1, 0.32 + 0.18 * y1, 0.1];
    for (const rot of [0, Math.PI / 2]) {
      const cx = Math.cos(rot), cz = Math.sin(rot);
      const A = [-w0 * cx, y0, -w0 * cz], B = [w0 * cx, y0, w0 * cz], C = [w1 * cx, y1, w1 * cz], D = [-w1 * cx, y1, -w1 * cz];
      pos.push(...A, ...B, ...C, ...A, ...C, ...D);
      col.push(...c0, ...c0, ...c1, ...c0, ...c1, ...c1);
      hh.push(y0, y0, y1, y0, y1, y1);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pos), 3));
  g.setAttribute('color', new THREE.BufferAttribute(new Float32Array(col), 3));
  g.setAttribute('aH', new THREE.BufferAttribute(new Float32Array(hh), 1));
  g.computeBoundingSphere();
  return g;
}

function fishGeometry(): THREE.BufferGeometry {
  // a tiny diamond fish (nose +z), 0.9 m, silver back / white belly; aTail = tail vertices wag
  const b = new GeoB();
  const silver = [0.55, 0.66, 0.72] as const, belly = [0.9, 0.92, 0.9] as const, fin = [0.95, 0.6, 0.3] as const;
  const N = [0, 0, 0.45], T = [0, 0, -0.3], U = [0, 0.14, 0], D = [0, -0.12, 0], L = [0.08, 0, 0], R = [-0.08, 0, 0];
  b.tri(N, U, L, silver);
  b.tri(N, R, U, silver);
  b.tri(N, L, D, belly);
  b.tri(N, D, R, belly);
  b.tri(T, L, U, silver);
  b.tri(T, U, R, silver);
  b.tri(T, D, L, belly);
  b.tri(T, R, D, belly);
  const n0 = b.pos.length / 3;
  b.tri([0, 0, -0.28], [0, 0.16, -0.5], [0, -0.16, -0.5], fin);
  b.tri([0, 0, -0.28], [0, -0.16, -0.5], [0, 0.16, -0.5], fin);
  const g = b.geometry();
  const tail = new Float32Array(b.pos.length / 3);
  for (let i = n0; i < tail.length; i++) tail[i] = 1;
  g.setAttribute('aTail', new THREE.BufferAttribute(tail, 1));
  return g;
}

function rayGeometry(): THREE.BufferGeometry {
  // a crossed pair of tall blades, unit height going DOWN from y = 0, bright at the top, fading to black (additive)
  const pos: number[] = [], col: number[] = [];
  for (const rot of [0, Math.PI / 2]) {
    const cx = Math.cos(rot), cz = Math.sin(rot);
    const w0 = 0.5, w1 = 1.4;
    const A = [-w0 * cx, 0, -w0 * cz], B = [w0 * cx, 0, w0 * cz], C = [w1 * cx, -1, w1 * cz], D = [-w1 * cx, -1, -w1 * cz];
    const top = [0.32, 0.42, 0.4], bot = [0, 0, 0];
    pos.push(...A, ...B, ...C, ...A, ...C, ...D);
    col.push(...top, ...top, ...bot, ...top, ...bot, ...bot);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pos), 3));
  g.setAttribute('color', new THREE.BufferAttribute(new Float32Array(col), 3));
  g.computeBoundingSphere();
  return g;
}

function whaleGeometry(): THREE.BufferGeometry {
  // a 24 m whale silhouette (nose +z): body lofted from ellipses, pectoral fins, flukes; dark slate back, pale belly
  const b = new GeoB();
  const back = [0.14, 0.18, 0.24] as const, belly = [0.5, 0.55, 0.58] as const;
  const prof: [number, number, number][] = [[12, 0.4, 0.3], [10, 2.2, 1.8], [6, 3.0, 2.6], [1, 3.1, 2.8], [-4, 2.5, 2.2], [-8, 1.3, 1.2], [-11, 0.5, 0.45]];
  const M = 10;
  for (let i = 0; i < prof.length - 1; i++) {
    const [z0, w0, h0] = prof[i], [z1, w1, h1] = prof[i + 1];
    for (let j = 0; j < M; j++) {
      const a0 = (j / M) * Math.PI * 2, a1 = ((j + 1) / M) * Math.PI * 2;
      const P = (z: number, w: number, h: number, a: number) => [Math.cos(a) * w, Math.sin(a) * h, z];
      const k = Math.sin((a0 + a1) / 2) > -0.2 ? back : belly;
      b.quad(P(z0, w0, h0, a0), P(z0, w0, h0, a1), P(z1, w1, h1, a1), P(z1, w1, h1, a0), k);
    }
  }
  for (const sd of [1, -1]) {
    b.tri([sd * 2.6, -1.2, 6], [sd * 7.5, -2.4, 3.2], [sd * 2.8, -1.4, 3.6], back);
    b.tri([0, 0, -10.6], [sd * 4.6, 0.2, -13.4], [sd * 1.2, 0, -12.2], back);
  }
  return b.geometry();
}

function wreckGeometry(): THREE.BufferGeometry {
  // a 70 m freighter lying on its side-ish (rolled 18°), rust and faded paint, broken back (two halves)
  const b = new GeoB();
  const rust = [0.38, 0.2, 0.12] as const, hull = [0.2, 0.26, 0.26] as const, deck = [0.34, 0.3, 0.24] as const, white = [0.62, 0.62, 0.58] as const, weed = [0.22, 0.3, 0.16] as const;
  const roll = 0.32;
  b.box(0, 4.2, 14, 6.2, 4.2, 20, hull, deck, roll);
  b.box(0, 3.4, -20, 6.0, 3.6, 14, rust, deck, roll + 0.1);
  b.box(0, 9.5, -26, 4.6, 3.4, 5, white, white, roll + 0.1); // bridge house
  b.box(0, 13.6, -26, 1.0, 1.4, 1.0, rust, rust, roll + 0.1); // funnel
  for (const z of [26, 8, -8]) b.box(0, 12, z, 0.35, 6, 0.35, rust, rust, roll); // masts
  b.box(0, 1.2, 33.5, 3.4, 2.2, 2.4, hull, deck, roll); // bow
  for (let i = 0; i < 8; i++) b.box((i % 2 ? 1 : -1) * 3, 8.6, 28 - i * 7.5, 1.6, 0.4, 2.4, weed, weed, roll); // weed patches
  return b.geometry();
}

function outsideKit(ctx: GameContext): Kit {
  if (kit) return kit;
  const kelp = sharedMaterial('seatube.kelp', () => {
    const m = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.8, side: THREE.DoubleSide, flatShading: true });
    m.onBeforeCompile = (sh) => {
      sh.uniforms.uTime = GLOBAL_UNIFORMS.uTime;
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nuniform float uTime;\nattribute float aH;')
        .replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>
  float ph = instanceMatrix[3].x * 0.13 + instanceMatrix[3].z * 0.11;
  float sw = aH * aH * 0.09;
  transformed.x += sin(uTime * 0.7 + ph + aH * 2.4) * sw;
  transformed.z += cos(uTime * 0.53 + ph * 1.3 + aH * 1.7) * sw * 0.7;`,
        );
    };
    m.customProgramCacheKey = () => 'seatube.kelp';
    return m;
  });
  const fish = sharedMaterial('seatube.fish', () => {
    const m = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.35, metalness: 0.4, flatShading: true, side: THREE.DoubleSide });
    m.onBeforeCompile = (sh) => {
      sh.uniforms.uTime = GLOBAL_UNIFORMS.uTime;
      sh.uniforms.uSchool = SCHOOL_U.uSchool;
      sh.uniforms.uSchoolB = SCHOOL_U.uSchoolB;
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nuniform float uTime;\nuniform vec4 uSchool[3];\nuniform vec4 uSchoolB[3];\nattribute float aTail;\nattribute vec4 aFish;')
        .replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>
  // aFish: x = school, y = phase, z = lateral offset, w = vertical offset; the school circles its centre on a wobbly loop
  int sc = int(aFish.x + 0.5);
  vec4 S = uSchool[sc];
  vec4 B = uSchoolB[sc];
  float th = uTime * B.x / max(1.0, S.w) + aFish.y;
  float rr = S.w + aFish.z * (1.0 + B.z * 3.0);
  vec3 c = vec3(cos(th) * rr, sin(th * 2.0 + aFish.y) * B.y + aFish.w, sin(th) * rr * 0.6);
  vec3 tg = normalize(vec3(-sin(th), cos(th * 2.0 + aFish.y) * 2.0 * B.y / max(1.0, S.w), cos(th) * 0.6));
  vec3 sd = normalize(cross(vec3(0.0, 1.0, 0.0), tg));
  vec3 up2 = cross(tg, sd);
  transformed.x += aTail * sin(uTime * 14.0 + aFish.y * 9.0) * 0.12;
  transformed = sd * transformed.x + up2 * transformed.y + tg * transformed.z;
  transformed *= 1.0 + fract(aFish.y * 7.31) * 0.8;
  transformed += S.xyz + c;`,
        )
        .replace('#include <beginnormal_vertex>', '#include <beginnormal_vertex>\nobjectNormal = vec3(0.0, 1.0, 0.0);');
    };
    m.customProgramCacheKey = () => 'seatube.fish';
    return m;
  });
  const rays = sharedMaterial('seatube.rays', () => new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide, fog: false }));
  kit = { kelp, fish, rays, kelpGeo: kelpGeometry(), fishGeo: fishGeometry(), rayGeo: rayGeometry(), whaleGeo: whaleGeometry(), wreckGeo: wreckGeometry() };
  const fg = kit.fishGeo.clone();
  fg.setAttribute('aFish', new THREE.InstancedBufferAttribute(new Float32Array(4), 4));
  warmMaterials(ctx, [
    { material: kelp, instanced: true, geometry: kit.kelpGeo },
    { material: fish, instanced: true, geometry: fg },
    { material: rays, instanced: true, geometry: kit.rayGeo },
  ]);
  return kit;
}

/** The fish school uniforms (one set: only the nearest gallery's sea is alive at a time). */
const SCHOOL_U = {
  uSchool: { value: [new THREE.Vector4(), new THREE.Vector4(), new THREE.Vector4()] },
  uSchoolB: { value: [new THREE.Vector4(), new THREE.Vector4(), new THREE.Vector4()] },
};

export class Outside {
  readonly group = new THREE.Group();
  private kelp: THREE.InstancedMesh;
  private fish: THREE.InstancedMesh;
  private rays: THREE.InstancedMesh;
  private whale: THREE.Mesh;
  private wreck: THREE.Mesh;
  private fishGeo: THREE.BufferGeometry;
  private wreckH: DestructibleHandle | null = null;
  private wreckDead = false;
  /** gallery centre (anchor-relative) + its frame */
  private gx: number;
  private gy: number;
  private gz: number;
  private fx: number;
  private fz: number;
  private whaleT = -1;
  private whaleNext: number;
  private scatter = 0;
  private clock = 0;
  private showing = false;

  constructor(private ctx: GameContext, private tube: Tube) {
    const k = outsideKit(ctx);
    const t = tube.t;
    const g = t.galSeg;
    tube.segPoint(g + 1, 0, 0, 0, _v);
    this.gx = _v.x;
    this.gy = _v.y;
    this.gz = _v.z;
    this.fx = tube.dx[g];
    this.fz = tube.dz[g];
    const rng = Rng.from(CONFIG.game.seed, (t.cx | 0) ^ 0x5ea, (t.cz | 0) ^ 0x7b);
    const o = ctx.origin.offset;
    const floor = (ax: number, az: number) => {
      const h = ctx.terrain?.heightAt(ax - o.x, az - o.z);
      return h === undefined || h !== h ? this.gy - 2 : h;
    };
    // kelp: on the sea floor beside the gallery (≥ 28 m off the axis: out of the trench)
    const kelp = (this.kelp = new THREE.InstancedMesh(k.kelpGeo, k.kelp, KELP));
    const rx = -this.fz, rz = this.fx;
    let n = 0;
    for (let i = 0; i < KELP * 2 && n < KELP; i++) {
      const along = rng.range(-300, 300), side = rng.chance(0.5) ? 1 : -1, off = side * rng.range(28, 160);
      const x = this.gx + this.fx * along + rx * off, z = this.gz + this.fz * along + rz * off;
      const y = floor(x + tube.ax, z + tube.az);
      if (y > t.surf - 3) continue;
      const hgt = Math.min(t.surf - y - 2, rng.range(6, 16));
      _q.setFromAxisAngle(_v.set(0, 1, 0), rng.range(0, Math.PI));
      _m.compose(_v.set(x, y - 0.3, z), _q, _s.set(rng.range(0.6, 1.3), hgt, 1));
      kelp.setMatrixAt(n++, _m);
    }
    kelp.count = n;
    kelp.computeBoundingSphere();
    kelp.frustumCulled = false;
    kelp.name = 'seatube.kelp';
    // fish (3 schools around the gallery: one each side, one over the roof)
    this.fishGeo = k.fishGeo.clone();
    const af = new Float32Array(SCHOOLS * FISH_PER * 4);
    for (let i = 0; i < SCHOOLS * FISH_PER; i++) {
      af[i * 4] = Math.floor(i / FISH_PER);
      af[i * 4 + 1] = rng.range(0, Math.PI * 2) * 0.12 + (i % FISH_PER) * 0.035;
      af[i * 4 + 2] = rng.range(-5, 5);
      af[i * 4 + 3] = rng.range(-3, 3);
    }
    this.fishGeo.setAttribute('aFish', new THREE.InstancedBufferAttribute(af, 4));
    const fish = (this.fish = new THREE.InstancedMesh(this.fishGeo, k.fish, SCHOOLS * FISH_PER));
    fish.frustumCulled = false;
    fish.name = 'seatube.fish';
    // god-rays: blades from the surface down over the gallery
    const rays = (this.rays = new THREE.InstancedMesh(k.rayGeo, k.rays, 9));
    for (let i = 0; i < 9; i++) {
      const along = (i - 4) * 28 + rng.range(-8, 8), off = rng.range(-40, 40);
      const x = this.gx + this.fx * along + rx * off, z = this.gz + this.fz * along + rz * off;
      const len = t.surf - (this.gy - 3);
      _q.setFromEuler(_e.set(rng.range(-0.15, 0.15), rng.range(0, Math.PI), rng.range(-0.25, 0.25)));
      _m.compose(_v.set(x, t.surf - 0.5, z), _q, _s.set(rng.range(5, 11), len, rng.range(5, 11)));
      rays.setMatrixAt(i, _m);
    }
    rays.frustumCulled = false;
    rays.renderOrder = 3;
    rays.name = 'seatube.rays';
    // the wreck: 60 m off the gallery on the floor, angled
    const wreck = (this.wreck = new THREE.Mesh(k.wreckGeo, tubeKit(ctx).mat));
    const side = rng.chance(0.5) ? 1 : -1;
    const wx = this.gx + rx * side * 75 + this.fx * rng.range(-60, 60), wz = this.gz + rz * side * 75 + this.fz * rng.range(-60, 60);
    wreck.position.set(wx, floor(wx + tube.ax, wz + tube.az) - 1.5, wz);
    wreck.rotation.set(0, rng.range(0, Math.PI * 2), 0);
    wreck.name = 'seatube.wreck';
    // the whale
    const whale = (this.whale = new THREE.Mesh(k.whaleGeo, tubeKit(ctx).mat));
    whale.visible = false;
    whale.name = 'seatube.whale';
    this.whaleNext = TUBE.whaleEvery * rng.range(0.2, 0.6);
    this.group.add(kelp, fish, rays, wreck, whale);
    this.group.name = 'seatube.outside';
    this.group.visible = false;
    tube.root.add(this.group);
    // the wreck can blow (D01)
    const D = ctx.damage;
    if (D) {
      _v.copy(wreck.position).add(tube.root.position);
      _v.y += 5;
      this.wreckH = D.register({
        kind: 'ship', material: 'metal', center: _v, radius: 30, hp: 900, noTarget: true,
        explodes: { radius: 22, impulse: 40 },
        onHit: () => {
          /* the hull rings */
        },
        onDestroyed: () => this.wreckBlown(),
        onRestore: () => {
          this.wreckDead = false;
          this.wreck.scale.set(1, 1, 1);
        },
      });
    }
  }

  private wreckBlown(): void {
    if (this.wreckDead) return;
    this.wreckDead = true;
    const ctx = this.ctx;
    _v.copy(this.wreck.position).add(this.tube.root.position);
    _v.y += 6;
    ctx.fx.bubbles?.(_v, 14);
    ctx.damage?.debris.burst(_v, { count: 16, size: 2.2, look: 'metal', color: 0x6a3a22, speed: 9 });
    this.wreck.scale.set(1, 0.55, 1);
    this.scatter = 1;
  }

  /** `tube reset`: the wreck back. */
  restore(): void {
    if (this.wreckH?.dead) this.wreckH.restore();
    this.wreckDead = false;
    this.wreck.visible = true;
    this.wreck.scale.set(1, 1, 1);
  }

  /** A breach near the gallery scares the fish off. */
  startle(): void {
    this.scatter = 1;
  }

  update(rdt: number): void {
    this.clock += rdt;
    const cam = this.ctx.engine.camera.position, rp = this.tube.root.position;
    const dx = cam.x - (this.gx + rp.x), dz = cam.z - (this.gz + rp.z), dy = cam.y - this.gy;
    const show = dx * dx + dz * dz + dy * dy < R_SHOW * R_SHOW && cam.y < this.tube.t.surf + 60;
    if (show !== this.showing) {
      this.showing = show;
      this.group.visible = show;
    }
    if (!show) return;
    // schools: two flanking the gallery, one over its roof
    this.scatter = Math.max(0, this.scatter - rdt * 0.05);
    const rx = -this.fz, rz = this.fx;
    const S = SCHOOL_U.uSchool.value, B = SCHOOL_U.uSchoolB.value;
    for (let s = 0; s < SCHOOLS; s++) {
      const off = s === 0 ? 34 : s === 1 ? -38 : 0, up = s === 2 ? 15 : 4 + s * 2;
      const along = Math.sin(this.clock * 0.05 + s * 2.1) * 60;
      S[s].set(this.gx + this.fx * along + rx * off, this.gy + up, this.gz + this.fz * along + rz * off, 18 + s * 6 + this.scatter * 30);
      B[s].set(6 + s * 1.5 + this.scatter * 14, 2.5 + s, this.scatter, 0);
    }
    // the whale: a 24 s pass over the gallery roof, every ~whaleEvery s
    this.whaleNext -= rdt;
    if (this.whaleT < 0 && this.whaleNext <= 0) {
      this.whaleT = 0;
      this.whaleNext = TUBE.whaleEvery * (0.7 + Math.random() * 0.6);
    }
    if (this.whaleT >= 0) {
      this.whaleT += rdt;
      const u = this.whaleT / 24;
      if (u >= 1) {
        this.whaleT = -1;
        this.whale.visible = false;
      } else {
        // crosses the tube diagonally, 9 m over the roof (or halfway to the surface when it is shallow)
        const a = 0.7;
        const dirx = this.fx * Math.cos(a) + rx * Math.sin(a), dirz = this.fz * Math.cos(a) + rz * Math.sin(a);
        const d = (u - 0.5) * 260;
        const y = Math.min(this.gy + 9.5 + 9, (this.gy + 18 + this.tube.t.surf) / 2);
        this.whale.position.set(this.gx + dirx * d, y + Math.sin(u * Math.PI * 3) * 1.2, this.gz + dirz * d);
        this.whale.rotation.set(Math.sin(this.clock * 0.9) * 0.05, Math.atan2(dirx, dirz), Math.sin(this.clock * 0.6) * 0.04);
        this.whale.visible = true;
      }
    }
  }

  dispose(): void {
    this.wreckH?.unregister();
    this.wreckH = null;
    this.group.removeFromParent();
    this.fishGeo.dispose();
    this.kelp.dispose();
    this.fish.dispose();
    this.rays.dispose();
  }
}
