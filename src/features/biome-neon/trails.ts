import * as THREE from 'three';
import { CONFIG } from '../../config';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { neonDistrictAt, newNeonDistrict } from '../../terrain/neon/districts';
import { NEON_UNIFORMS } from '../../terrain/neon/shader';
import { NEON_CFG } from './config';
import { addUpdateRange } from '../../core/nogc';

/**
 * B23 · Light trails: in the neon realm you and the nearest traffic cars leave ribbons of light (10 s), coloured by
 * the district each piece was laid in. Cars and anything on the ground draw a light WALL (body height, bright at the
 * foot); planes draw a flat light sheet between the wingtips. ONE additive draw for every trail (≤ 13 × 96 segments,
 * each segment owns its 4 vertices so a ring buffer never stitches head to tail). Only the newest segment of each
 * trail is uploaded per sample (update ranges). Purely visual (no colliders). LOCAL positions, shifted on originShift.
 * Traffic positions come from `features.traffic.queryNear` at 5 Hz, matched to trails by proximity.
 */

const SEG = 96;
const MAX_TRAILS = 13;

const VERT = /* glsl */ `
attribute float aBirth;
attribute float aEdge;
attribute vec3 aCol;
uniform float uTrailTime;
uniform float uLife;
varying vec3 vCol;
varying float vA;
varying float vEdge;
void main() {
  float age = uTrailTime - aBirth;
  float a = clamp(1.0 - age / uLife, 0.0, 1.0);
  vA = a * a * step(0.0, age);
  vEdge = aEdge;
  vCol = aCol;
  gl_Position = projectionMatrix * viewMatrix * vec4(position, 1.0);
}
`;
const FRAG = /* glsl */ `
uniform float uNeonBeat;
varying vec3 vCol;
varying float vA;
varying float vEdge;
void main() {
  float e = vEdge;
  float prof = 0.22 + 0.5 * (1.0 - e) + 1.3 * (smoothstep(0.86, 1.0, e) + smoothstep(0.14, 0.0, e));
  gl_FragColor = vec4(vCol * vA * prof * (1.0 + 0.35 * uNeonBeat), 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

interface Trail {
  on: boolean;
  has: boolean;
  /** Last sample: LOCAL point, side offsets (lo / hi), colour. */
  x: number;
  y: number;
  z: number;
  lx: number;
  ly: number;
  lz: number;
  hx: number;
  hy: number;
  hz: number;
  r: number;
  g: number;
  b: number;
  t: number;
  cursor: number;
  /** Traffic matching: seen in this query round. */
  seen: boolean;
}

const DQ = newNeonDistrict();
const _c = new THREE.Color();
const UP = new THREE.Vector3(0, 1, 0);

export class NeonTrails {
  readonly mesh: THREE.Mesh;
  private readonly geo: THREE.BufferGeometry;
  private readonly mat: THREE.ShaderMaterial;
  private readonly pos: THREE.BufferAttribute;
  private readonly birth: THREE.BufferAttribute;
  private readonly col: THREE.BufferAttribute;
  private readonly trails: Trail[] = [];
  private time = 0;
  private trafficT = 0;
  private readonly cars: THREE.Vector3[] = [];
  private readonly prevFocus = new THREE.Vector3();
  private hasPrev = false;
  private readonly vel = new THREE.Vector3();
  private readonly side = new THREE.Vector3();
  private liveUntil = -1;
  private offs: (() => void)[] = [];

  constructor(private readonly ctx: GameContext) {
    const nv = MAX_TRAILS * SEG * 4;
    const pos = new Float32Array(nv * 3);
    const birth = new Float32Array(nv).fill(-1e6);
    const edge = new Float32Array(nv);
    const col = new Float32Array(nv * 3);
    const idx = new Uint32Array(MAX_TRAILS * SEG * 6);
    for (let s = 0; s < MAX_TRAILS * SEG; s++) {
      const v = s * 4;
      edge[v] = 0;
      edge[v + 1] = 1;
      edge[v + 2] = 0;
      edge[v + 3] = 1;
      const i = s * 6;
      idx[i] = v;
      idx[i + 1] = v + 2;
      idx[i + 2] = v + 1;
      idx[i + 3] = v + 1;
      idx[i + 4] = v + 2;
      idx[i + 5] = v + 3;
    }
    const geo = new THREE.BufferGeometry();
    this.pos = new THREE.BufferAttribute(pos, 3).setUsage(THREE.DynamicDrawUsage);
    this.birth = new THREE.BufferAttribute(birth, 1).setUsage(THREE.DynamicDrawUsage);
    this.col = new THREE.BufferAttribute(col, 3).setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('position', this.pos);
    geo.setAttribute('aBirth', this.birth);
    geo.setAttribute('aEdge', new THREE.BufferAttribute(edge, 1));
    geo.setAttribute('aCol', this.col);
    geo.setIndex(new THREE.BufferAttribute(idx, 1));
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e9);
    this.geo = geo;
    this.mat = new THREE.ShaderMaterial({
      name: 'neon.trails',
      uniforms: { uTrailTime: { value: 0 }, uLife: { value: 10 }, uNeonBeat: NEON_UNIFORMS.uNeonBeat },
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      fog: false,
    });
    this.mesh = new THREE.Mesh(geo, this.mat);
    this.mesh.name = 'neon.trails';
    this.mesh.frustumCulled = false;
    this.mesh.visible = false;
    this.mesh.userData.noOriginShift = true;
    this.mesh.userData.perfOwner = 'neon';
    for (let k = 0; k < MAX_TRAILS; k++) {
      this.trails.push({ on: false, has: false, x: 0, y: 0, z: 0, lx: 0, ly: 0, lz: 0, hx: 0, hy: 0, hz: 0, r: 0, g: 0, b: 0, t: 0, cursor: 0, seen: false });
    }
  }

  init(): void {
    this.ctx.engine.scene.add(this.mesh);
    warmMaterials(this.ctx, [{ material: this.mat }]);
    this.offs.push(this.ctx.events.on('originShift', (e) => this.shift(e.delta.x, e.delta.z)));
  }

  private shift(dx: number, dz: number): void {
    const P = this.pos.array as Float32Array;
    for (let i = 0; i < P.length; i += 3) {
      P[i] -= dx;
      P[i + 2] -= dz;
    }
    this.pos.clearUpdateRanges();
    this.pos.needsUpdate = true;
    for (const t of this.trails) {
      t.x -= dx;
      t.z -= dz;
    }
    this.prevFocus.x -= dx;
    this.prevFocus.z -= dz;
  }

  private qIndex(): number {
    const l = this.ctx.quality.level;
    return l === 'low' ? 0 : l === 'medium' ? 1 : 2;
  }

  /** Lay one sample of trail k at a LOCAL point with side offsets (lo, hi). */
  private sample(k: number, x: number, y: number, z: number, lox: number, loy: number, loz: number, hix: number, hiy: number, hiz: number): void {
    const t = this.trails[k];
    const o = this.ctx.origin.offset;
    const d = neonDistrictAt(x + o.x, z + o.z, DQ, CONFIG.game.seed);
    _c.setRGB(d.r, d.g, d.b, THREE.SRGBColorSpace).multiplyScalar(2.2);
    // a jump (teleport, respawn, a new car in this slot): start a fresh ribbon, never one across the map
    if (t.has && (t.x - x) * (t.x - x) + (t.y - y) * (t.y - y) + (t.z - z) * (t.z - z) > 250 * 250) t.has = false;
    if (t.has) {
      const s = k * SEG + t.cursor;
      t.cursor = (t.cursor + 1) % SEG;
      const v = s * 4;
      this.wv(v, t.x + t.lx, t.y + t.ly, t.z + t.lz, t.t, t.r, t.g, t.b);
      this.wv(v + 1, t.x + t.hx, t.y + t.hy, t.z + t.hz, t.t, t.r, t.g, t.b);
      this.wv(v + 2, x + lox, y + loy, z + loz, this.time, _c.r, _c.g, _c.b);
      this.wv(v + 3, x + hix, y + hiy, z + hiz, this.time, _c.r, _c.g, _c.b);
      addUpdateRange(this.pos, v * 3, 12);
      addUpdateRange(this.birth, v, 4);
      addUpdateRange(this.col, v * 3, 12);
      this.pos.needsUpdate = true;
      this.birth.needsUpdate = true;
      this.col.needsUpdate = true;
      this.liveUntil = this.time + NEON_CFG.trailLife;
    }
    t.has = true;
    t.x = x;
    t.y = y;
    t.z = z;
    t.lx = lox;
    t.ly = loy;
    t.lz = loz;
    t.hx = hix;
    t.hy = hiy;
    t.hz = hiz;
    t.r = _c.r;
    t.g = _c.g;
    t.b = _c.b;
    t.t = this.time;
  }

  private wv(vi: number, px: number, py: number, pz: number, b: number, r: number, g: number, bb: number): void {
    const P = this.pos.array as Float32Array;
    const B = this.birth.array as Float32Array;
    const C = this.col.array as Float32Array;
    P[vi * 3] = px;
    P[vi * 3 + 1] = py;
    P[vi * 3 + 2] = pz;
    B[vi] = b;
    C[vi * 3] = r;
    C[vi * 3 + 1] = g;
    C[vi * 3 + 2] = bb;
  }

  /** Per frame (game dt). `active` = in the realm. */
  update(dt: number, active: boolean): void {
    this.time += Math.max(0, dt);
    const life = Math.max(1, NEON_CFG.trailLife);
    this.mat.uniforms.uTrailTime.value = this.time;
    this.mat.uniforms.uLife.value = life;
    this.mesh.visible = this.time < this.liveUntil;
    const maxT = Math.min(MAX_TRAILS, NEON_CFG.trails[this.qIndex()] ?? 8);
    const interval = life / SEG;
    // ── you ──
    const f = this.ctx.control?.active?.focus;
    const me = this.trails[0];
    if (!active || !f) {
      me.has = false;
      this.hasPrev = false;
    } else {
      if (this.hasPrev && dt > 0) this.vel.copy(f).sub(this.prevFocus).multiplyScalar(1 / dt);
      this.prevFocus.copy(f);
      this.hasPrev = true;
      const moving = this.vel.lengthSq() > 4;
      if (!moving) me.has = false;
      else if (this.time - me.t >= interval || !me.has) {
        if (this.ctx.game.mode === 'plane') {
          // a flat light sheet between the wingtips
          this.side.crossVectors(this.vel, UP);
          if (this.side.lengthSq() < 1e-4) this.side.set(1, 0, 0);
          this.side.normalize().multiplyScalar(7);
          this.sample(0, f.x, f.y, f.z, -this.side.x, -this.side.y, -this.side.z, this.side.x, this.side.y, this.side.z);
        } else {
          this.sample(0, f.x, f.y, f.z, 0, -0.5, 0, 0, 0.75, 0);
        }
      }
    }
    // ── traffic (5 Hz) ──
    this.trafficT -= dt;
    if (this.trafficT > 0) return;
    this.trafficT = Math.max(0.12, interval * 1.5);
    const traffic = (this.ctx.features as unknown as { traffic?: { queryNear(p: THREE.Vector3, r: number, out: THREE.Vector3[]): number } }).traffic;
    for (let k = 1; k < MAX_TRAILS; k++) this.trails[k].seen = false;
    if (active && f && traffic && maxT > 1) {
      let n = 0;
      try {
        n = traffic.queryNear(f, 500, this.cars);
      } catch {
        n = 0;
      }
      // nearest first, at most maxT − 1 (queryNear refills the array with fresh vectors; 5 Hz)
      const list = this.cars;
      if (n > 1) {
        list.length = n;
        list.sort((a, b) => a.distanceToSquared(f) - b.distanceToSquared(f));
      }
      const take = Math.min(n, maxT - 1);
      for (let c = 0; c < take; c++) {
        const p = list[c];
        let best = -1;
        let bd = 30 * 30;
        for (let k = 1; k < maxT; k++) {
          const t = this.trails[k];
          if (!t.on || t.seen) continue;
          const d = (t.x - p.x) * (t.x - p.x) + (t.z - p.z) * (t.z - p.z);
          if (d < bd) {
            bd = d;
            best = k;
          }
        }
        if (best < 0) {
          for (let k = 1; k < maxT; k++) {
            if (!this.trails[k].on) {
              best = k;
              const t = this.trails[k];
              t.on = true;
              t.has = false;
              break;
            }
          }
        }
        if (best < 0) continue;
        const t = this.trails[best];
        t.seen = true;
        this.sample(best, p.x, p.y + 0.6, p.z, 0, -0.55, 0, 0, 0.7, 0);
      }
    }
    for (let k = 1; k < MAX_TRAILS; k++) {
      const t = this.trails[k];
      if (t.on && !t.seen) {
        t.on = false;
        t.has = false;
      }
    }
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs = [];
    this.mesh.removeFromParent();
    this.geo.dispose();
    this.mat.dispose();
  }
}
