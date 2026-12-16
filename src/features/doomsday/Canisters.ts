import * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import type { GameContext } from '../../game/contracts';
import type { Weapons } from '../weapons/Weapons';
import type { Tracers } from '../weapons/Tracers';
import { surfaceAt } from '../airstrikes/util';
import { warmMaterials } from '../../core/warm';

/**
 * X06 · the doomsday munitions in flight: the Sunbreaker warhead (a 90 m/s arc), the nuke bomb (dropped from a jet)
 * and the black-hole / gravity / freeze / tornado canisters. A tiny pool (16) simulated on game time; each step is one
 * X01 weapon ray (colliders + the analytic ground) from the last position, then the exact surface. Render: ONE
 * InstancedMesh (body tinted per kind) + glows and smoke streaks drawn into X01's tracer batch (0 draws).
 */

export type CanKind = 'sunbreaker' | 'nukeBomb' | 'blackhole' | 'gravity' | 'freeze' | 'tornado';

/** Per kind: body tint, glow tint (rgb, may exceed 1 for bloom), length (m). */
const LOOK: Record<CanKind, { body: number; glow: [number, number, number]; len: number; smoke: boolean }> = {
  sunbreaker: { body: 0xf2efe6, glow: [3, 2.6, 1.2], len: 2.2, smoke: true },
  nukeBomb: { body: 0x5d6470, glow: [2.2, 0.5, 0.3], len: 4.2, smoke: false },
  blackhole: { body: 0x16121e, glow: [1.6, 0.6, 2.8], len: 1.4, smoke: true },
  gravity: { body: 0x7b5cd6, glow: [1.4, 0.8, 3], len: 1.3, smoke: true },
  freeze: { body: 0xcfeeff, glow: [0.8, 2.2, 3], len: 1.3, smoke: true },
  tornado: { body: 0x8a8f78, glow: [1.6, 1.7, 1.4], len: 1.5, smoke: true },
};

export interface Landing {
  kind: CanKind;
  /** LOCAL impact point (REUSED: copy it). */
  pos: THREE.Vector3;
  /** Who fired it ('weapon' | 'agent' | 'map'…). */
  source: string;
  water: boolean;
}

const CAP = 16;
const UP = new THREE.Vector3(0, 1, 0);
const _d = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _s = new THREE.Vector3();
const _c = new THREE.Color();
const _land: Landing = { kind: 'sunbreaker', pos: new THREE.Vector3(), source: '', water: false };

export class Canisters {
  private alive = new Uint8Array(CAP);
  private kind: CanKind[] = new Array(CAP).fill('sunbreaker');
  private src: string[] = new Array(CAP).fill('');
  private pos = Array.from({ length: CAP }, () => new THREE.Vector3());
  private prev = Array.from({ length: CAP }, () => new THREE.Vector3());
  private vel = Array.from({ length: CAP }, () => new THREE.Vector3());
  private t = new Float32Array(CAP);
  private drag = new Float32Array(CAP);
  private grav = new Float32Array(CAP);
  private exclude: (RAPIER.RigidBody | null)[] = new Array(CAP).fill(null);
  private mesh: THREE.InstancedMesh | null = null;
  private mat: THREE.MeshStandardMaterial | null = null;
  private n = 0;
  private clock = 0;
  /** Launched since boot. */
  launched = 0;

  constructor(private ctx: GameContext, private onLand: (l: Landing) => void) {}

  init(): void {
    const geo = new THREE.CylinderGeometry(0.32, 0.32, 1, 10, 1);
    geo.rotateX(Math.PI / 2); // along +Z
    const nose = new THREE.ConeGeometry(0.32, 0.45, 10);
    nose.rotateX(Math.PI / 2);
    nose.translate(0, 0, 0.72);
    const fin = new THREE.BoxGeometry(1.1, 0.04, 0.3);
    fin.translate(0, 0, -0.42);
    const fin2 = fin.clone().rotateZ(Math.PI / 2);
    const merged = mergeSimple([geo, nose, fin, fin2]);
    this.mat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.38, metalness: 0.55 });
    this.mesh = new THREE.InstancedMesh(merged, this.mat, CAP);
    this.mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(CAP * 3), 3);
    this.mesh.count = 0;
    this.mesh.frustumCulled = false;
    this.mesh.castShadow = false;
    this.mesh.userData.noOriginShift = true; // our own data shifts
    this.mesh.userData.owner = 'doomsday';
    this.ctx.engine.scene.add(this.mesh);
    warmMaterials(this.ctx, [{ material: this.mat, instanced: 'color' }]);
    for (const k of [nose, fin, fin2, geo]) k.dispose();
  }

  get active(): number {
    return this.n;
  }

  /** Launch: LOCAL position, velocity (m/s), drag (1/s), gravity × g. */
  launch(kind: CanKind, from: THREE.Vector3, vel: THREE.Vector3, o: { drag?: number; gravity?: number; source?: string; exclude?: RAPIER.RigidBody | null } = {}): boolean {
    let i = -1;
    for (let k = 0; k < CAP; k++) if (!this.alive[k]) {
      i = k;
      break;
    }
    if (i < 0) return false;
    this.alive[i] = 1;
    this.kind[i] = kind;
    this.src[i] = o.source ?? 'weapon';
    this.pos[i].copy(from);
    this.prev[i].copy(from);
    this.vel[i].copy(vel);
    this.t[i] = 0;
    this.drag[i] = o.drag ?? 0;
    this.grav[i] = o.gravity ?? 1;
    this.exclude[i] = o.exclude ?? null;
    this.n++;
    this.launched++;
    return true;
  }

  /**
   * The launch velocity of an arc from `from` to `to` (LOCAL) with horizontal speed ≥ `speed` m/s and a flight time
   * ≤ `maxS` s (a far target flies faster). Returns the flight time.
   */
  static arc(from: THREE.Vector3, to: THREE.Vector3, speed: number, maxS: number, out: THREE.Vector3): number {
    const dx = to.x - from.x, dz = to.z - from.z, dy = to.y - from.y;
    const D = Math.sqrt(dx * dx + dz * dz);
    const T = Math.max(0.6, Math.min(D / Math.max(1, speed), maxS));
    const g = 9.81;
    out.set(dx / T, (dy + 0.5 * g * T * T) / T, dz / T);
    return T;
  }

  /** Game dt: fly, hit (one weapon ray per canister per frame), land. */
  update(dt: number): void {
    this.clock += dt;
    if (!this.n || dt <= 0) {
      if (this.mesh) this.mesh.count = 0;
      return;
    }
    const { ctx } = this;
    const w = ctx.weapons as Weapons | undefined;
    let drawn = 0;
    for (let i = 0; i < CAP; i++) {
      if (!this.alive[i]) continue;
      const p = this.pos[i], v = this.vel[i];
      this.prev[i].copy(p);
      this.t[i] += dt;
      v.y -= 9.81 * this.grav[i] * dt;
      if (this.drag[i] > 0) v.multiplyScalar(Math.max(0, 1 - this.drag[i] * dt));
      _d.copy(v).multiplyScalar(dt);
      const step = _d.length();
      let hit = false;
      if (step > 1e-4 && w && this.t[i] > 0.06) {
        _d.multiplyScalar(1 / step);
        const h = w.hitscan(p, _d, step + 0.5, this.t[i] < 0.5 ? this.exclude[i] : null);
        if (h) {
          p.copy(h.point);
          hit = true;
        }
      }
      if (!hit) {
        p.addScaledVector(v, dt);
        const s = surfaceAt(ctx, p.x, p.z);
        if (p.y <= s) {
          p.y = s;
          hit = true;
        }
      }
      if (hit || this.t[i] > 40) {
        this.alive[i] = 0;
        this.n--;
        this.exclude[i] = null;
        _land.kind = this.kind[i];
        _land.pos.copy(p);
        _land.source = this.src[i];
        let water = false;
        try {
          const wl = ctx.terrain?.waterAt?.(p.x, p.z);
          water = wl != null && p.y <= wl + 0.6;
        } catch {
          /* no terrain */
        }
        _land.water = water;
        try {
          this.onLand(_land);
        } catch (err) {
          console.error('[doomsday] landing failed', err);
        }
        continue;
      }
      // the body: along its velocity
      if (this.mesh && drawn < CAP) {
        const L = LOOK[this.kind[i]];
        _d.copy(v).normalize();
        _q.setFromUnitVectors(_s.set(0, 0, 1), _d.lengthSq() > 0.5 ? _d : UP);
        _s.set(L.len * 0.9, L.len * 0.9, L.len);
        _m.compose(p, _q, _s);
        this.mesh.setMatrixAt(drawn, _m);
        this.mesh.setColorAt(drawn, _c.setHex(L.body));
        drawn++;
      }
    }
    if (this.mesh) {
      this.mesh.count = drawn;
      if (drawn) {
        this.mesh.instanceMatrix.needsUpdate = true;
        if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
      }
    }
  }

  /** Glows + smoke streaks (X01 tracer batch). */
  render(T: Tracers): void {
    if (!this.n) return;
    const blink = (this.clock * 3) % 1 < 0.5 ? 1 : 0.35;
    for (let i = 0; i < CAP; i++) {
      if (!this.alive[i]) continue;
      const L = LOOK[this.kind[i]];
      const p = this.pos[i], v = this.vel[i];
      const sp = v.length();
      if (sp < 0.1) continue;
      const dx = v.x / sp, dy = v.y / sp, dz = v.z / sp;
      const g = L.glow;
      T.sprite(p.x, p.y, p.z, L.len * 1.8 * blink, g[0], g[1], g[2], this.clock * 2);
      if (L.smoke) {
        const tail = Math.min(60, sp * 0.35);
        T.streak(p.x - dx * L.len * 0.5, p.y - dy * L.len * 0.5, p.z - dz * L.len * 0.5, dx, dy, dz, tail, L.len * 0.7, g[0] * 0.35, g[1] * 0.35, g[2] * 0.35);
      }
    }
  }

  shift(delta: THREE.Vector3): void {
    for (let i = 0; i < CAP; i++) {
      if (!this.alive[i]) continue;
      this.pos[i].sub(delta);
      this.prev[i].sub(delta);
    }
  }

  /** Every canister in the air goes (Reset). */
  clear(): void {
    this.alive.fill(0);
    this.exclude.fill(null);
    this.n = 0;
    if (this.mesh) this.mesh.count = 0;
  }

  /** Agent state: canisters in flight (ABSOLUTE). */
  list(): { kind: CanKind; x: number; y: number; z: number }[] {
    const o = this.ctx.origin.offset;
    const out: { kind: CanKind; x: number; y: number; z: number }[] = [];
    for (let i = 0; i < CAP; i++) if (this.alive[i]) out.push({ kind: this.kind[i], x: Math.round(this.pos[i].x + o.x), y: Math.round(this.pos[i].y), z: Math.round(this.pos[i].z + o.z) });
    return out;
  }

  dispose(): void {
    if (this.mesh) {
      this.mesh.removeFromParent();
      this.mesh.geometry.dispose();
      this.mesh.dispose();
    }
    this.mat?.dispose();
    this.mesh = null;
  }
}

/** Merge non-indexed copies of a few position/normal geometries (no uvs needed). */
function mergeSimple(list: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const parts = list.map((g) => (g.index ? g.toNonIndexed() : g));
  let n = 0;
  for (const g of parts) n += g.getAttribute('position').count;
  const pos = new Float32Array(n * 3);
  const nor = new Float32Array(n * 3);
  let o = 0;
  for (const g of parts) {
    const p = g.getAttribute('position') as THREE.BufferAttribute;
    const q = g.getAttribute('normal') as THREE.BufferAttribute;
    pos.set(p.array as Float32Array, o * 3);
    nor.set(q.array as Float32Array, o * 3);
    o += p.count;
  }
  for (let k = 0; k < parts.length; k++) if (parts[k] !== list[k]) parts[k].dispose();
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  return out;
}
