import * as THREE from 'three';
import { CONFIG } from '../../config';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { biomeIndexOf } from '../../terrain/biomes/registry';
import { newBiomeMix, sampleBiome, weightOf } from '../../terrain/gen/field';
import { saltLevelAt } from '../../terrain/gen/saltflats';
import { MIRROR_UNIFORMS } from '../../terrain/material';
import { CFG } from './config';

/**
 * B11 · Salt shatter: a blast ≥ 10 m on the salt flats cracks the crust. Up to 24 hexagon plates (2–5 m across,
 * white tops, grey edges) flip up out of the crater, tumble and clatter down around it (CPU ballistics in one
 * instanced draw, ≤ 120 plates alive: no physics bodies), a white salt-dust ring rolls out, and the crater stays on the
 * mirror as a pattern of missing plates over dark wet mud (the terrain shader's uSaltHoles: 8 craters, ABSOLUTE,
 * fading after `craterLife`). Plates are reflected in the mirror. A world restore / clean-up clears it all.
 */

const MIX = newBiomeMix();
const G = 9.81;
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _qs = new THREE.Quaternion();
const _ax = new THREE.Vector3();
const _s = new THREE.Vector3();
const _m = new THREE.Matrix4();
const UP = new THREE.Vector3(0, 1, 0);

export class SaltShatter {
  private readonly root = new THREE.Group();
  private readonly mesh: THREE.InstancedMesh;
  private readonly geo: THREE.BufferGeometry;
  private readonly mat: THREE.MeshStandardMaterial;
  private readonly cap: number;
  // plates (ABSOLUTE x/z: the root never moves; matrices are LOCAL = abs − origin)
  private readonly ax: Float64Array;
  private readonly az: Float64Array;
  private readonly y: Float32Array;
  private readonly v: Float32Array; // vx vy vz
  private readonly rot: Float32Array; // quaternion xyzw
  private readonly spin: Float32Array; // axis xyz + rate
  private readonly size: Float32Array;
  private readonly floor: Float32Array;
  /** 0 = free slot, 1 = flying, 2 = resting */
  private readonly state: Uint8Array;
  private readonly age: Float32Array;
  private next = 0;
  private live = 0;
  private dirty = false;
  // craters (mirror uniforms ring)
  private readonly holeAge = new Float32Array(8);
  private readonly holeR = new Float32Array(8);
  private holeNext = 0;
  private holes = 0;
  private readonly queue: { x: number; y: number; z: number; r: number }[] = [];
  private saltIdx = -2;
  /** blasts that cracked the crust this session */
  count = 0;
  private readonly unsub: (() => void)[] = [];

  constructor(private ctx: GameContext) {
    this.cap = Math.max(24, Math.min(240, CFG.shatter.plates | 0));
    const cap = this.cap;
    this.ax = new Float64Array(cap);
    this.az = new Float64Array(cap);
    this.y = new Float32Array(cap);
    this.v = new Float32Array(cap * 3);
    this.rot = new Float32Array(cap * 4);
    this.spin = new Float32Array(cap * 4);
    this.size = new Float32Array(cap);
    this.floor = new Float32Array(cap);
    this.state = new Uint8Array(cap);
    this.age = new Float32Array(cap);
    this.geo = plateGeometry();
    this.mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.62, metalness: 0, flatShading: true });
    this.mat.name = 'saltflats.plates';
    this.mesh = new THREE.InstancedMesh(this.geo, this.mat, cap);
    this.mesh.name = 'saltflats.plates';
    this.mesh.count = 0;
    this.mesh.castShadow = true;
    this.mesh.receiveShadow = true;
    this.mesh.frustumCulled = false;
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.root.name = 'saltflats.shatter';
    this.root.userData.owner = 'saltflats';
    this.root.userData.noOriginShift = true;
    this.root.add(this.mesh);
    ctx.engine.scene.add(this.root);
    warmMaterials(ctx, [{ material: this.mat, instanced: true, shadow: true, geometry: this.geo }]);
    this.unsub.push(
      ctx.events.on('damage.hit', (e) => {
        const i = e.input;
        if (!i || !(i.radius >= CFG.shatter.minRadius) || e.surface === 'water') return;
        if (i.kind !== 'explosion' && i.kind !== 'impact' && i.kind !== 'beam') return;
        if (this.queue.length < 6) this.queue.push({ x: i.position.x, y: i.position.y, z: i.position.z, r: i.radius });
      }),
    );
    this.unsub.push(ctx.events.on('originShift', () => (this.dirty = true)));
    this.unsub.push(ctx.events.on('damage.restored', (e) => !e.near && this.clear())); // T1 hook (HEALTH-1207-b): a partial restore (one chain site) is not ours
    this.unsub.push(ctx.events.on('physicsBudget.cleanup', () => this.clear()));
  }

  /** Is the salt flats' crust under this ABSOLUTE point (dominant enough)? */
  private onSalt(ax: number, az: number): boolean {
    if (this.saltIdx === -2) this.saltIdx = biomeIndexOf('saltflats');
    if (this.saltIdx < 0) return false;
    return weightOf(sampleBiome(ax, az, CONFIG.game.seed, MIX), this.saltIdx) > 0.5;
  }

  update(dt: number): void {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    // one queued blast per frame (biome test + spawn)
    const b = this.queue.shift();
    if (b) {
      const ax = b.x + o.x;
      const az = b.z + o.z;
      if (this.onSalt(ax, az)) {
        const level = saltLevelAt(ax, az, CONFIG.game.seed);
        if (b.y - level < b.r * 0.8 + 3) this.crack(ax, az, level, Math.min(80, b.r));
      }
    }
    // craters fade at the end of their life
    const life = CFG.shatter.craterLife;
    const H = MIRROR_UNIFORMS.uSaltHoles.value;
    for (let i = 0; i < this.holes; i++) {
      this.holeAge[i] += dt;
      H[i].w = this.holeAge[i] > life ? 0 : 1 - Math.max(0, (this.holeAge[i] - life * 0.8) / (life * 0.2));
    }
    // plates: ballistics, bounce, settle; resting plates sink away after the crater's life
    if (this.live === 0 && !this.dirty) return;
    let moved = this.dirty;
    this.dirty = false;
    const cap = this.cap;
    let n = 0;
    let maxUsed = 0;
    for (let i = 0; i < cap; i++) {
      const st = this.state[i];
      if (st === 0) continue;
      maxUsed = i + 1;
      this.age[i] += dt;
      if (st === 1) {
        moved = true;
        const k = i * 3;
        this.v[k + 1] -= G * dt;
        this.ax[i] += this.v[k] * dt;
        this.az[i] += this.v[k + 2] * dt;
        this.y[i] += this.v[k + 1] * dt;
        const s4 = i * 4;
        _ax.set(this.spin[s4], this.spin[s4 + 1], this.spin[s4 + 2]);
        _qs.setFromAxisAngle(_ax, this.spin[s4 + 3] * dt);
        _q.set(this.rot[s4], this.rot[s4 + 1], this.rot[s4 + 2], this.rot[s4 + 3]).premultiply(_qs).normalize();
        this.rot[s4] = _q.x;
        this.rot[s4 + 1] = _q.y;
        this.rot[s4 + 2] = _q.z;
        this.rot[s4 + 3] = _q.w;
        const fl = this.floor[i];
        if (this.y[i] < fl && this.v[k + 1] < 0) {
          this.y[i] = fl;
          this.v[k + 1] *= -0.32;
          this.v[k] *= 0.55;
          this.v[k + 2] *= 0.55;
          this.spin[s4 + 3] *= 0.5;
          if (Math.abs(this.v[k + 1]) < 1.4) {
            // settle flat (a random yaw, a slight tilt: plates lying on each other)
            this.state[i] = 2;
            _q.setFromAxisAngle(UP, Math.random() * Math.PI * 2);
            _ax.set(Math.random() - 0.5, 0, Math.random() - 0.5).normalize();
            _qs.setFromAxisAngle(_ax, (Math.random() - 0.5) * 0.12);
            _q.premultiply(_qs);
            this.rot[s4] = _q.x;
            this.rot[s4 + 1] = _q.y;
            this.rot[s4 + 2] = _q.z;
            this.rot[s4 + 3] = _q.w;
            this.y[i] = fl + Math.random() * 0.06;
          }
        }
      } else if (this.age[i] > life) {
        // sink into the brine
        this.y[i] -= dt * 0.05;
        moved = true;
        if (this.age[i] > life + 6) {
          this.state[i] = 0;
          this.live--;
          continue;
        }
      }
      n++;
    }
    if (!moved) return;
    // write matrices (compact: instances 0..maxUsed−1, free slots scaled to zero)
    for (let i = 0; i < maxUsed; i++) {
      if (this.state[i] === 0) {
        _m.makeScale(0, 0, 0);
        this.mesh.setMatrixAt(i, _m);
        continue;
      }
      const s4 = i * 4;
      _q.set(this.rot[s4], this.rot[s4 + 1], this.rot[s4 + 2], this.rot[s4 + 3]);
      _p.set(this.ax[i] - o.x, this.y[i], this.az[i] - o.z);
      const sz = this.size[i];
      _s.set(sz, 1, sz);
      _m.compose(_p, _q, _s);
      this.mesh.setMatrixAt(i, _m);
    }
    this.mesh.count = maxUsed;
    this.mesh.instanceMatrix.needsUpdate = true;
    void n;
  }

  /** Crack the crust at an ABSOLUTE point: plates fly, dust rolls, the crater stays on the mirror. */
  crack(ax: number, az: number, level: number, R: number): void {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    this.count++;
    // the crater on the mirror
    const hi = this.holeNext;
    this.holeNext = (this.holeNext + 1) % 8;
    if (this.holes < 8) this.holes++;
    const H = MIRROR_UNIFORMS.uSaltHoles.value[hi];
    H.set(ax, az, R * 0.95, 1);
    this.holeAge[hi] = 0;
    this.holeR[hi] = R;
    MIRROR_UNIFORMS.uSaltHoleN.value = this.holes;
    // plates
    const n = Math.max(8, Math.min(24, Math.round(R * 1.1)));
    const kick = Math.sqrt(Math.max(1, R / 10));
    for (let k = 0; k < n; k++) {
      const i = this.slot();
      const a = Math.random() * Math.PI * 2;
      const d = R * (0.25 + 0.7 * Math.random());
      this.ax[i] = ax + Math.cos(a) * d;
      this.az[i] = az + Math.sin(a) * d;
      this.y[i] = level + 0.1;
      this.floor[i] = level + 0.11;
      const out = (6 + 12 * Math.random()) * kick * (1.2 - d / R);
      this.v[i * 3] = Math.cos(a) * out;
      this.v[i * 3 + 2] = Math.sin(a) * out;
      this.v[i * 3 + 1] = (8 + 14 * Math.random()) * kick;
      _ax.set(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5).normalize();
      this.spin[i * 4] = _ax.x;
      this.spin[i * 4 + 1] = _ax.y;
      this.spin[i * 4 + 2] = _ax.z;
      this.spin[i * 4 + 3] = 3 + 7 * Math.random();
      _q.setFromAxisAngle(UP, Math.random() * Math.PI);
      this.rot[i * 4] = _q.x;
      this.rot[i * 4 + 1] = _q.y;
      this.rot[i * 4 + 2] = _q.z;
      this.rot[i * 4 + 3] = _q.w;
      this.size[i] = 1 + 1.5 * Math.random();
      this.state[i] = 1;
      this.age[i] = 0;
    }
    // a white salt-dust ring rolling out
    const fx = ctx.fx;
    for (let k = 0; k < 6; k++) {
      const a = (k / 6) * Math.PI * 2 + Math.random() * 0.5;
      _p.set(ax - o.x + Math.cos(a) * R * 0.7, level + 0.5, az - o.z + Math.sin(a) * R * 0.7);
      try {
        fx.dust(_p, Math.min(3, 0.8 + R / 20), 0xf4f2ee);
      } catch {
        /* fx busy */
      }
    }
    this.dirty = true;
  }

  /** A plate slot: a free one, else the oldest resting one, else round-robin. */
  private slot(): number {
    const cap = this.cap;
    for (let k = 0; k < cap; k++) {
      const i = (this.next + k) % cap;
      if (this.state[i] === 0) {
        this.next = (i + 1) % cap;
        this.live++;
        return i;
      }
    }
    const i = this.next;
    this.next = (i + 1) % cap;
    return i;
  }

  clear(): void {
    this.state.fill(0);
    this.live = 0;
    this.mesh.count = 0;
    this.holes = 0;
    this.holeNext = 0;
    MIRROR_UNIFORMS.uSaltHoleN.value = 0;
    this.queue.length = 0;
  }

  get stats(): { plates: number; craters: number; blasts: number } {
    return { plates: this.live, craters: this.holes, blasts: this.count };
  }

  dispose(): void {
    for (const u of this.unsub) u();
    this.unsub.length = 0;
    this.clear();
    this.root.removeFromParent();
    this.mesh.dispose();
    this.geo.dispose();
    this.mat.dispose();
  }
}

/** Hexagonal plate (unit radius, 0.22 m thick): white top, grey-beige crumbly edges, darker underside. */
function plateGeometry(): THREE.BufferGeometry {
  const g = new THREE.CylinderGeometry(1, 0.94, 0.22, 6, 1).toNonIndexed();
  const pos = g.getAttribute('position');
  const nrm = g.getAttribute('normal');
  const col = new Float32Array(pos.count * 3);
  const top = new THREE.Color(0xfbfaf6).convertSRGBToLinear();
  const side = new THREE.Color(0xc8c2b8).convertSRGBToLinear();
  const bot = new THREE.Color(0x6f7a86).convertSRGBToLinear();
  for (let i = 0; i < pos.count; i++) {
    const ny = nrm.getY(i);
    const c = ny > 0.5 ? top : ny < -0.5 ? bot : side;
    col[i * 3] = c.r;
    col[i * 3 + 1] = c.g;
    col[i * 3 + 2] = c.b;
  }
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  g.deleteAttribute('uv');
  g.computeBoundingSphere();
  return g;
}
