import * as THREE from 'three';
import { sharedMaterial } from '../../core/materials';
import { len2 } from '../../core/math';
import type { GameContext } from '../../game/contracts';
import { GB } from './config';

/**
 * T8-N04 · the hole a slab leaves. Open terrain: a REAL D04 cut (`craters.add({ cut: true, depth })`, colliders included,
 * healed by D01's restore). Cities / towns (flat zones the cut cannot reach): a D04 crater rim + a dark jagged pit disc
 * hugging the old ground (vertex colours fading to black: it reads as depth), 2–4 broken pipes on the wall spraying
 * water for 20 s and one gas stub burning for 15 s. Everyone gets an F10 dust plume. LOCAL positions, shifted.
 */
interface PitRec {
  x: number; y: number; z: number; r: number;
  mesh: THREE.Mesh | null;
  t: number;
  /** Pipe stubs: angles (rad) on the wall; NaN = none. */
  pipes: Float32Array;
  nextSpray: number;
}

const MAX_PITS = 6;
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();

export class Pits {
  private readonly pits: PitRec[] = [];
  private clock = 0;
  readonly material: THREE.MeshBasicMaterial;
  stats = { pits: 0, cuts: 0 };

  constructor(private ctx: GameContext) {
    this.material = sharedMaterial('heroGround.pit', () => new THREE.MeshBasicMaterial({ vertexColors: true, polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3 }));
  }

  /**
   * Open a pit at (x, y, z) LOCAL (y = the old ground at the centre), radius r, jagged rim `rim[s]` (m, NS segments).
   * `flatZone` = a city / town (no terrain cut: the disc + pipes + gas).
   */
  open(x: number, y: number, z: number, r: number, rim: Float32Array, flatZone: boolean): void {
    const ctx = this.ctx;
    _p.set(x, y, z);
    let cut = false;
    try {
      const id = ctx.craters?.add({ position: _p, radius: r, kind: 'dirt', cut: !flatZone, depth: GB.coreDepth * r, rim: Math.min(12, r * 0.08), source: 'hero.ground' }) ?? -1;
      cut = !flatZone && id >= 0;
    } catch {
      cut = false;
    }
    if (cut) this.stats.cuts++;
    let mesh: THREE.Mesh | null = null;
    if (!cut) mesh = this.disc(x, y, z, rim);
    const pipes = new Float32Array(4).fill(NaN);
    if (flatZone) {
      const n = 2 + Math.floor(Math.random() * 3);
      for (let i = 0; i < n; i++) pipes[i] = Math.random() * Math.PI * 2;
      // one gas stub burns
      const a = Math.random() * Math.PI * 2;
      try {
        ctx.fx.fuelFire?.({ position: _p.set(x + Math.sin(a) * r * 0.9, y + 0.3, z + Math.cos(a) * r * 0.9), size: 3, duration: GB.gasS, onWater: false });
      } catch {
        /* fx */
      }
    }
    try {
      ctx.fx.plume?.({ position: _p.set(x, y, z), kind: 'dust', height: Math.min(900, r * 3), width: r * 1.6, life: 50, source: 'hero.ground' });
    } catch {
      /* fx */
    }
    if (this.pits.length >= MAX_PITS) this.drop(0);
    this.pits.push({ x, y, z, r, mesh, t: this.clock, pipes, nextSpray: 0 });
    this.stats.pits++;
  }

  /** The jagged dark disc (flat zones). */
  private disc(x: number, y: number, z: number, rim: Float32Array): THREE.Mesh {
    const NS = rim.length;
    const RINGS = [1.03, 0.93, 0.72, 0.4];
    const COLS = [0x6a4a30, 0x3a2a1d, 0x1d1510, 0x0b0907];
    const pos: number[] = [];
    const col: number[] = [];
    const idx: number[] = [];
    const c = new THREE.Color();
    const world = this.ctx.world;
    for (let j = 0; j < RINGS.length; j++) {
      c.setHex(COLS[j]);
      for (let s = 0; s < NS; s++) {
        const a = (s / NS) * Math.PI * 2;
        const rr = rim[s] * RINGS[j] * (j === 0 ? 1 + 0.04 * Math.sin(s * 2.7) : 1);
        const px = x + Math.sin(a) * rr, pz = z + Math.cos(a) * rr;
        let gy = y;
        try {
          const g = world.groundHeightAt(px, pz);
          if (Number.isFinite(g)) gy = g;
        } catch {
          /* world */
        }
        pos.push(px - x, gy - y + 0.07, pz - z);
        col.push(c.r, c.g, c.b);
      }
    }
    c.setHex(0x050403);
    pos.push(0, 0.07, 0);
    col.push(c.r, c.g, c.b);
    const centre = pos.length / 3 - 1;
    for (let j = 0; j < RINGS.length - 1; j++) {
      const a0 = j * NS, b0 = (j + 1) * NS;
      for (let s = 0; s < NS; s++) {
        const s1 = (s + 1) % NS;
        idx.push(a0 + s, a0 + s1, b0 + s1, a0 + s, b0 + s1, b0 + s);
      }
    }
    const l0 = (RINGS.length - 1) * NS;
    for (let s = 0; s < NS; s++) idx.push(l0 + s, l0 + ((s + 1) % NS), centre);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    g.setIndex(idx);
    g.computeBoundingSphere();
    const m = new THREE.Mesh(g, this.material);
    m.position.set(x, y, z);
    m.name = 'heroGround-pit';
    m.userData.owner = 'heroGround';
    m.renderOrder = 1;
    this.ctx.engine.scene.add(m);
    return m;
  }

  update(dt: number): void {
    this.clock += dt;
    const fx = this.ctx.fx;
    for (const p of this.pits) {
      const age = this.clock - p.t;
      if (age > GB.pipeS || this.clock < p.nextSpray) continue;
      p.nextSpray = this.clock + 0.12;
      const k = 1 - age / GB.pipeS;
      for (let i = 0; i < 4; i++) {
        const a = p.pipes[i];
        if (!(a === a)) continue;
        const sx = Math.sin(a), sz = Math.cos(a);
        _p.set(p.x + sx * p.r * 0.9, p.y + 0.4, p.z + sz * p.r * 0.9);
        // up and inward over the pit
        _v.set(-sx * 6 * k, 10 + 8 * k, -sz * 6 * k);
        try {
          fx.spraySheet?.(_p, _v, 0.6 + 0.6 * k);
        } catch {
          /* fx */
        }
      }
    }
  }

  shift(dx: number, dz: number): void {
    for (const p of this.pits) {
      p.x -= dx;
      p.z -= dz;
    }
  }

  private drop(i: number): void {
    const p = this.pits[i];
    if (p.mesh) {
      p.mesh.removeFromParent();
      p.mesh.geometry.dispose();
    }
    this.pits.splice(i, 1);
  }

  /** Restore (D01): every pit disc goes (the craters / cuts heal through D04 / W06). near = only those within radius. */
  clear(near?: THREE.Vector3 | null, radius?: number): void {
    for (let i = this.pits.length - 1; i >= 0; i--) {
      const p = this.pits[i];
      if (near && radius !== undefined && len2(p.x - near.x, p.z - near.z) > radius + p.r) continue;
      this.drop(i);
    }
  }

  get count(): number {
    return this.pits.length;
  }

  dispose(): void {
    this.clear();
  }
}
