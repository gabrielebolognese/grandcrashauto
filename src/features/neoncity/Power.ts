import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, groups, RAPIER } from '../../core/Physics';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import type { DestructibleHandle } from '../damage/types';
import { FAR_SQUASH_PARS, HAZE_AMOUNT_PARS, HORIZON_UNIFORMS } from '../../terrain/horizon';
import { NC_UNIFORMS } from './materials';
import type { Metro } from './gen';

/**
 * B27 · The city's power: the reactor tower beside the plaza (420 m, white-hot slits, three coil rings, a beam of
 * light 3 km into the sky) and 6 substations on the inner ring road, ONE mesh / draw call; their colliders and D01
 * handles; and the blackouts:
 *  - a wave (`blackout(ax, az, R)`): from a blast ≥ 40 m or a dead substation, every emissive in the city (towers,
 *    windows, billboards, decks, the ground grid) dies as the front rolls out at 400 m/s up to 2.5 km, sparks crackling
 *    along it; 6–10 s later the lights flicker back, staggered;
 *  - the city (`cityBlackout()`): the reactor destroyed: the wave rolls across the whole metropolis and it stays dark
 *    (only fires, the sky, the cars' lights and the drone show) until God → World → Restore.
 * Uniforms are shared by every neon material (NC_UNIFORMS.uCut / uCutB / uCity = the grid ground's NEON_UNIFORMS).
 */

const SUBS = 6;
const PLANT_H = 420;

const VERT = /* glsl */ `
${FAR_SQUASH_PARS}
attribute vec4 aP;
uniform float uDead[${SUBS + 1}];
uniform float uTime;
varying vec4 vP;
varying vec3 vN;
varying vec3 vWorld;
varying float vDist;
varying float vDeadV;
void main() {
  vec3 p = position;
  int id = int(aP.y + 0.5);
  float dead = uDead[id];
  float part = aP.x;
  if (dead > 0.5) {
    if (id > 0) p.y *= 0.12;
    else {
      // the reactor: everything above a third of the tower comes down to a jagged stump, the beam is gone
      float cut = ${(PLANT_H * 0.33).toFixed(1)} + 25.0 * sin(p.x * 0.13 + p.z * 0.09);
      if (part > 3.5 && part < 4.5) p = vec3(0.0, -50.0, 0.0);
      else p.y = min(p.y, cut);
    }
  }
  vec4 wp = modelMatrix * vec4(p, 1.0);
  vWorld = wp.xyz;
  vN = normalize(mat3(modelMatrix) * normal);
  vP = aP;
  vDeadV = dead;
  vDist = length(wp.xyz - cameraPosition);
  gl_Position = projectionMatrix * farSquash(viewMatrix * wp);
}
`;

const FRAG = /* glsl */ `
${HAZE_AMOUNT_PARS}
uniform float uTime;
uniform float uBeat;
uniform float uFogFar;
uniform vec3 uFogColor;
uniform vec4 uCity;
varying vec4 vP;
varying vec3 vN;
varying vec3 vWorld;
varying float vDist;
varying float vDeadV;
float h1(float n) { return fract(sin(n * 12.9898 + 4.1414) * 43758.5453); }
void main() {
  float part = vP.x;
  float u = vP.z;
  float v = vP.w;
  vec3 N = normalize(vN);
  vec3 V = normalize(cameraPosition - vWorld);
  float fres = pow(1.0 - abs(dot(N, V)), 3.0);
  vec3 base = vec3(0.012, 0.012, 0.02) + vec3(0.06, 0.05, 0.12) * fres;
  vec3 e = vec3(0.0);
  float px = length(fwidth(vec2(u, v)));
  vec3 core = vec3(0.55, 0.95, 1.0);
  float hum = 0.85 + 0.15 * sin(uTime * 9.0) + 0.25 * uBeat;
  if (part < 0.5) {
    // dark metal, faint panel seams
    float seam = 1.0 - smoothstep(0.0, 0.02 + px, abs(fract(v * 24.0) - 0.5) - 0.47);
    e += core * seam * 0.05;
  } else if (part < 1.5) {
    // the slits: a white-hot core seen through the hull, a pulse climbing it
    float slit = 1.0 - smoothstep(0.12, 0.16 + px, abs(u - 0.5));
    float climb = 0.6 + 0.4 * smoothstep(0.85, 1.0, fract(v * 3.0 - uTime * 0.7));
    e += mix(core, vec3(1.0), 0.5) * slit * 4.0 * climb * hum;
  } else if (part < 2.5) {
    // coil rings: bright, a hot spot racing round
    float spot = 1.0 - smoothstep(0.0, 0.08, abs(fract(u - uTime * 0.6 + v * 0.3) - 0.5) - 0.42);
    e += core * (2.0 + 4.0 * spot) * hum;
  } else if (part < 3.5) {
    e += vec3(1.0) * 8.0 * hum;
  } else if (part < 4.5) {
    // the beam into the sky, flickering, fading with height
    float f = (1.0 - smoothstep(0.55, 1.0, v)) * (0.85 + 0.15 * step(0.1, h1(floor(uTime * 20.0))));
    e += mix(vec3(1.0), core, v) * 5.0 * f;
  } else if (part < 5.5) {
    // substation body: amber edge lines
    float ln = 1.0 - smoothstep(0.03, 0.05 + px, min(min(u, 1.0 - u), min(v, 1.0 - v)));
    e += vec3(1.0, 0.55, 0.12) * ln * 2.0;
  } else {
    // substation coils
    float pulse = 0.6 + 0.4 * sin(uTime * 6.0 + vP.y * 2.0);
    e += vec3(1.0, 0.62, 0.2) * 3.0 * pulse;
  }
  if (vDeadV > 0.5) {
    // a dead installation: dark, embers glowing in the wreck
    e = vec3(1.0, 0.35, 0.08) * step(0.93, h1(floor(vWorld.x * 0.2) + floor(vWorld.y * 0.2) * 7.0 + floor(uTime * 3.0))) * 2.0;
    base *= 0.6;
  }
  float hz = hazeAmount(vDist, cameraPosition.y, vWorld.y, uFogFar);
  vec3 c = mix(base, uFogColor, hz) + e * (1.0 - 0.7 * hz);
  gl_FragColor = vec4(c, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

class PG {
  pos: number[] = [];
  nor: number[] = [];
  ap: number[] = [];
  idx: number[] = [];
  v(x: number, y: number, z: number, nx: number, ny: number, nz: number, part: number, id: number, u: number, vv: number): number {
    this.pos.push(x, y, z);
    this.nor.push(nx, ny, nz);
    this.ap.push(part, id, u, vv);
    return this.pos.length / 3 - 1;
  }
  /** n-gon prism around (cx, cz) from r0 at y0 to r1 at y1; partOf(k) picks the part per face. */
  prism(cx: number, cz: number, n: number, r0: number, r1: number, y0: number, y1: number, id: number, partOf: (k: number) => number, vScale = 1): void {
    for (let k = 0; k < n; k++) {
      const a0 = (k / n) * Math.PI * 2;
      const a1 = ((k + 1) / n) * Math.PI * 2;
      const am = (a0 + a1) / 2;
      const nx = Math.sin(am);
      const nz = Math.cos(am);
      const part = partOf(k);
      const A = this.v(cx + Math.sin(a0) * r0, y0, cz + Math.cos(a0) * r0, nx, 0.1, nz, part, id, 0, 0);
      const B = this.v(cx + Math.sin(a1) * r0, y0, cz + Math.cos(a1) * r0, nx, 0.1, nz, part, id, 1, 0);
      const C = this.v(cx + Math.sin(a1) * r1, y1, cz + Math.cos(a1) * r1, nx, 0.1, nz, part, id, 1, vScale);
      const D = this.v(cx + Math.sin(a0) * r1, y1, cz + Math.cos(a0) * r1, nx, 0.1, nz, part, id, 0, vScale);
      this.idx.push(A, B, C, A, C, D);
    }
  }
  torus(cx: number, cy: number, cz: number, R: number, tube: number, id: number, part: number): void {
    const RS = 24;
    const TS = 6;
    const b0 = this.pos.length / 3;
    for (let i = 0; i <= RS; i++) {
      const u = (i / RS) * Math.PI * 2;
      for (let j = 0; j <= TS; j++) {
        const v = (j / TS) * Math.PI * 2;
        const nx = Math.sin(u) * Math.cos(v);
        const ny = Math.sin(v);
        const nz = Math.cos(u) * Math.cos(v);
        this.v(cx + Math.sin(u) * R + nx * tube, cy + ny * tube, cz + Math.cos(u) * R + nz * tube, nx, ny, nz, part, id, i / RS, j / TS);
      }
    }
    for (let i = 0; i < RS; i++) {
      for (let j = 0; j < TS; j++) {
        const a = b0 + i * (TS + 1) + j;
        const b = a + TS + 1;
        this.idx.push(a, b, a + 1, b, b + 1, a + 1);
      }
    }
  }
  box(cx: number, y0: number, cz: number, w: number, h: number, d: number, yaw: number, id: number, part: number): void {
    const c = Math.cos(yaw);
    const s = Math.sin(yaw);
    const P = (lx: number, ly: number, lz: number) => [cx + c * lx + s * lz, y0 + ly, cz - s * lx + c * lz];
    const faces: [number, number, number, number[][]][] = [
      [0, 0, 1, [[-w / 2, 0, d / 2], [w / 2, 0, d / 2], [w / 2, h, d / 2], [-w / 2, h, d / 2]]],
      [1, 0, 0, [[w / 2, 0, d / 2], [w / 2, 0, -d / 2], [w / 2, h, -d / 2], [w / 2, h, d / 2]]],
      [0, 0, -1, [[w / 2, 0, -d / 2], [-w / 2, 0, -d / 2], [-w / 2, h, -d / 2], [w / 2, h, -d / 2]]],
      [-1, 0, 0, [[-w / 2, 0, -d / 2], [-w / 2, 0, d / 2], [-w / 2, h, d / 2], [-w / 2, h, -d / 2]]],
      [0, 1, 0, [[-w / 2, h, d / 2], [w / 2, h, d / 2], [w / 2, h, -d / 2], [-w / 2, h, -d / 2]]],
    ];
    for (const [fx, fy, fz, q] of faces) {
      const nx = c * fx + s * fz;
      const nz = -s * fx + c * fz;
      const uv = [[0, 0], [1, 0], [1, 1], [0, 1]];
      const ids = q.map((pt, i) => {
        const p = P(pt[0], pt[1], pt[2]);
        return this.v(p[0], p[1], p[2], nx, fy, nz, part, id, uv[i][0], uv[i][1]);
      });
      this.idx.push(ids[0], ids[1], ids[2], ids[0], ids[2], ids[3]);
    }
  }
  geometry(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nor, 3));
    g.setAttribute('aP', new THREE.Float32BufferAttribute(this.ap, 4));
    g.setIndex(this.idx);
    g.computeBoundingSphere();
    return g;
  }
}

export interface Site {
  /** 0 = the reactor, 1..6 substations. */
  id: number;
  ax: number;
  az: number;
  /** Footprint radius (m) and height. */
  r: number;
  h: number;
  dead: boolean;
  handle: DestructibleHandle | null;
  cols: number[];
}

export class Power {
  mesh: THREE.Mesh | null = null;
  private mat: THREE.ShaderMaterial | null = null;
  private dead: number[] = new Array(SUBS + 1).fill(0);
  metro: Metro | null = null;
  readonly sites: Site[] = [];
  // the wave (ABSOLUTE centre)
  waveOn = false;
  wx = 0;
  wz = 0;
  wT0 = 0;
  wMax = 0;
  restoreAt = 0;
  spread = 3.5;
  // the whole city
  cityDark = false;
  private cityAt = 0;
  blackouts = 0;
  /** Called when the reactor dies / comes back (the system adds the show: blasts, slow-mo, toasts). */
  onPlant: ((dead: boolean) => void) | null = null;
  onSub: ((s: Site) => void) | null = null;

  constructor(private readonly ctx: GameContext) {}

  init(): void {
    this.mat = new THREE.ShaderMaterial({
      name: 'neoncity.power',
      uniforms: {
        uTime: GLOBAL_UNIFORMS.uTime,
        uFogFar: GLOBAL_UNIFORMS.uFogFar,
        uFogColor: GLOBAL_UNIFORMS.uFogColor,
        uTSquash: HORIZON_UNIFORMS.uTSquash,
        uTHaze: HORIZON_UNIFORMS.uTHaze,
        uHHaze: HORIZON_UNIFORMS.uHHaze,
        uBeat: NC_UNIFORMS.uBeat,
        uCity: NC_UNIFORMS.uCity,
        uDead: { value: this.dead },
      },
      vertexShader: VERT,
      fragmentShader: FRAG,
      fog: false,
    });
  }

  material(): THREE.ShaderMaterial | null {
    return this.mat;
  }

  /** Build the reactor + substations of a metropolis (geometry relative to the city centre). */
  setMetro(m: Metro | null): void {
    this.clearPhysics();
    this.sites.length = 0;
    if (this.mesh) {
      this.mesh.removeFromParent();
      this.mesh.geometry.dispose();
      this.mesh = null;
    }
    this.metro = m;
    this.cityDark = false;
    this.waveOn = false;
    this.dead.fill(0);
    this.writeUniforms(0, 0);
    if (!m || !this.mat) return;
    const g = new PG();
    // the reactor (id 0), relative to the city centre
    const px = m.plantX - m.ax;
    const pz = m.plantZ - m.az;
    g.prism(px, pz, 12, 96, 88, 0, 14, 0, () => 0);
    g.prism(px, pz, 12, 46, 36, 14, 400, 0, (k) => (k % 2 === 0 ? 1 : 0), 4);
    g.prism(px, pz, 12, 36, 10, 400, 420, 0, () => 0);
    for (const y of [120, 232, 336]) g.torus(px, y, pz, 60 - y * 0.03, 5.5, 0, 2);
    g.prism(px, pz, 8, 9, 7, 420, 434, 0, () => 3);
    g.prism(px, pz, 8, 5, 4, 434, 3200, 0, () => 4);
    for (let k = 0; k < 4; k++) {
      const a = (k / 4) * Math.PI * 2 + Math.PI / 4;
      g.box(px + Math.sin(a) * 66, 0, pz + Math.cos(a) * 66, 6, 130, 44, a + Math.PI / 2, 0, 0);
    }
    this.sites.push({ id: 0, ax: m.plantX, az: m.plantZ, r: 60, h: PLANT_H, dead: false, handle: null, cols: [] });
    // substations on the inner ring road, between the diameters
    const rA = m.ways[0]?.r ?? m.R * 0.28;
    for (let k = 0; k < SUBS; k++) {
      const a = m.rot + Math.PI / 8 + (k / SUBS) * Math.PI * 2 + 0.2;
      const r = rA + 60;
      const sx = Math.sin(a) * r;
      const sz = Math.cos(a) * r;
      g.box(sx, 0, sz, 36, 16, 24, a, k + 1, 5);
      for (let c = -1; c <= 1; c++) {
        const cx = sx + Math.cos(a) * c * 10;
        const cz = sz - Math.sin(a) * c * 10;
        g.prism(cx, cz, 8, 3.2, 2.6, 16, 28, k + 1, () => 6);
      }
      this.sites.push({ id: k + 1, ax: m.ax + sx, az: m.az + sz, r: 22, h: 28, dead: false, handle: null, cols: [] });
    }
    const mesh = new THREE.Mesh(g.geometry(), this.mat);
    mesh.name = 'neoncity.power';
    mesh.frustumCulled = false;
    mesh.userData.perfOwner = 'neoncity';
    mesh.userData.noOriginShift = true;
    this.ctx.engine.scene.add(mesh);
    this.mesh = mesh;
    this.buildPhysics();
  }

  geometry(): THREE.BufferGeometry | null {
    return this.mesh?.geometry ?? null;
  }

  private buildPhysics(): void {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const phys = ctx.physics;
    const dmg = ctx.damage;
    for (const s of this.sites) {
      const x = s.ax - o.x;
      const z = s.az - o.z;
      const y0 = this.metro?.y ?? 0;
      try {
        if (phys?.world) {
          const grp = groups(G.WORLD);
          const mk = (d: RAPIER_T.ColliderDesc) => {
            d.setCollisionGroups(grp).setFriction(0.5);
            const col = phys.world.createCollider(d);
            phys.tag(col, { kind: 'building', material: 'metal', data: { neoncity: s.id === 0 ? 'reactor' : 'substation' } });
            s.cols.push(col.handle);
          };
          if (s.id === 0) {
            mk(RAPIER.ColliderDesc.cylinder(7, 92).setTranslation(x, y0 + 7, z));
            mk(RAPIER.ColliderDesc.cylinder(200, 42).setTranslation(x, y0 + 214, z));
          } else mk(RAPIER.ColliderDesc.cuboid(18, 8, 12).setTranslation(x, y0 + 8, z));
        }
      } catch {
        /* physics not ready */
      }
      if (!dmg) continue;
      const site = s;
      s.handle = dmg.register({
        kind: 'structure',
        material: 'metal',
        center: new THREE.Vector3(x, y0 + s.h * 0.5, z),
        half: new THREE.Vector3(s.r, s.h * 0.5, s.r),
        hp: s.id === 0 ? 2600 : 320,
        height: s.h,
        owner: s,
        colliders: s.cols.slice(),
        onHit: () => {},
        onDestroyed: () => this.kill(site),
        onRestore: () => this.revive(site),
      });
    }
  }

  private clearPhysics(): void {
    const w = this.ctx.physics?.world;
    for (const s of this.sites) {
      if (w) {
        for (const h of s.cols) {
          const c = w.getCollider(h);
          if (c) w.removeCollider(c, false);
        }
      }
      s.cols.length = 0;
      s.handle?.unregister();
      s.handle = null;
    }
  }

  /** A site died (D01 or a command). */
  kill(s: Site): void {
    if (s.dead) return;
    s.dead = true;
    this.dead[s.id] = 1;
    if (s.id === 0) {
      // the stump: the core collider above it goes
      const c = s.cols[1] !== undefined ? this.ctx.physics.world.getCollider(s.cols[1]) : null;
      c?.setEnabled(false);
      this.cityBlackout();
      this.onPlant?.(true);
    } else {
      this.blackout(s.ax, s.az, 2500);
      this.onSub?.(s);
    }
  }

  private revive(s: Site): void {
    if (!s.dead) return;
    s.dead = false;
    this.dead[s.id] = 0;
    if (s.id === 0) {
      const c = s.cols[1] !== undefined ? this.ctx.physics.world.getCollider(s.cols[1]) : null;
      c?.setEnabled(true);
      this.restore();
      this.onPlant?.(false);
    }
  }

  /** A rolling blackout from an ABSOLUTE point (lights back after 6–10 s). */
  blackout(ax: number, az: number, maxR = 2500, hold = 6 + Math.random() * 4): void {
    const t = GLOBAL_UNIFORMS.uTime.value;
    this.waveOn = true;
    this.wx = ax;
    this.wz = az;
    this.wT0 = t;
    this.wMax = maxR;
    this.restoreAt = this.cityDark ? 1e9 : t + maxR / 400 + hold;
    this.spread = 3.5;
    this.blackouts++;
    this.sfx(ax, az, 1);
  }

  /** The reactor is gone: the wave rolls across the whole city and it stays dark until restore(). */
  cityBlackout(): void {
    const m = this.metro;
    if (!m) return;
    const d = Math.sqrt((m.plantX - m.ax) ** 2 + (m.plantZ - m.az) ** 2);
    this.blackout(m.plantX, m.plantZ, m.R + d + 1500, 0);
    this.restoreAt = 1e9;
    this.cityDark = true;
    this.cityAt = GLOBAL_UNIFORMS.uTime.value + (m.R + d + 1500) / 400;
  }

  /** Power back everywhere (staggered flicker); a dead reactor stays dead (the city stays dark). */
  restore(): void {
    if (this.sites[0]?.dead) return;
    this.cityDark = false;
    if (this.waveOn) this.restoreAt = Math.min(this.restoreAt, GLOBAL_UNIFORMS.uTime.value);
    this.ctx.events.emit('neon.sfx', { kind: 'chime', gain: 1 });
  }

  /** Everything back: the reactor, the substations, the light (world restore / neoncity restore). */
  reviveAll(): void {
    for (const s of this.sites) {
      if (s.dead) {
        s.handle?.restore();
        this.revive(s);
      }
    }
    this.cityDark = false;
    this.restore();
  }

  private sfx(ax: number, az: number, gain: number): void {
    const o = this.ctx.origin.offset;
    const y = this.metro?.y ?? 0;
    this.ctx.events.emit('neon.sfx', { kind: 'drop', gain });
    this.ctx.events.emit('lightning.sfx', { kind: 'zap', position: new THREE.Vector3(ax - o.x, y + 20, az - o.z), radius: 40 });
  }

  /** Per frame: uniforms (LOCAL centres), the wave's end, the mesh pose. */
  update(offX: number, offZ: number): void {
    const t = GLOBAL_UNIFORMS.uTime.value;
    if (this.waveOn && !this.cityDark && t > this.restoreAt + this.spread + 1) this.waveOn = false;
    this.writeUniforms(offX, offZ);
    const m = this.metro;
    if (this.mesh && m) this.mesh.position.set(m.ax - offX, m.y, m.az - offZ);
  }

  private writeUniforms(offX: number, offZ: number): void {
    const t = GLOBAL_UNIFORMS.uTime.value;
    const U = NC_UNIFORMS;
    if (this.waveOn) {
      U.uCut.value.set(this.wx - offX, this.wz - offZ, this.wT0, this.wMax);
      U.uCutB.value.set(this.restoreAt, this.spread, 400, 1);
    } else U.uCutB.value.w = 0;
    const m = this.metro;
    const dark = this.cityDark && t >= this.cityAt ? 1 : 0;
    if (m && dark > 0) U.uCity.value.set(m.ax - offX, m.az - offZ, m.R + 1200, dark);
    else U.uCity.value.w = 0;
  }

  /** CPU mirror of the shaders' power at an ABSOLUTE point (0..1). */
  powerAt(ax: number, az: number): number {
    const t = GLOBAL_UNIFORMS.uTime.value;
    let p = 1;
    if (this.waveOn) {
      const d = Math.sqrt((ax - this.wx) ** 2 + (az - this.wz) ** 2);
      const r = Math.min(this.wMax, Math.max(0, t - this.wT0) * 400);
      if (d < r && t < this.restoreAt + this.spread * 0.5) p = 0;
    }
    const m = this.metro;
    if (m && this.cityDark && t >= this.cityAt && (ax - m.ax) ** 2 + (az - m.az) ** 2 < (m.R + 1200) ** 2) p = 0;
    return p;
  }

  /** Seconds until the light comes back (0 = on, Infinity = the reactor is down). */
  blackoutT(): number {
    if (this.cityDark) return Infinity;
    if (!this.waveOn) return 0;
    return Math.max(0, this.restoreAt + this.spread - GLOBAL_UNIFORMS.uTime.value);
  }

  dispose(): void {
    this.clearPhysics();
    this.mesh?.removeFromParent();
    this.mesh?.geometry.dispose();
    this.mat?.dispose();
    NC_UNIFORMS.uCutB.value.w = 0;
    NC_UNIFORMS.uCity.value.w = 0;
  }
}
