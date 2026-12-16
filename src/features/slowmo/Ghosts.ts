import * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import type { GameContext } from '../../game/contracts';
import type { SlowMoConfig } from './config';
import { len3 } from '../../core/math';

/** Reused Rapier getter targets (no garbage per sample). */
const _rt = { x: 0, y: 0, z: 0 } as RAPIER.Vector;
const _rv = { x: 0, y: 0, z: 0 } as RAPIER.Vector;

const SAMPLES = 4; // ring of trail samples per tracked object (3 segments between head and the 3 older points)
const SEGS = 3;

interface Track {
  handle: number;
  body: RAPIER.RigidBody | null;
  /** SAMPLES × xyz, newest first. */
  pos: Float32Array;
  n: number;
  vel: THREE.Vector3;
  size: number;
  seen: boolean;
  /** GAME seconds between samples (≈ `ghostSpacing` body lengths of travel per after-image) and time since the last one. */
  step: number;
  acc: number;
}

const VERT = /* glsl */ `
attribute vec3 aA;
attribute vec3 aB;
attribute vec2 aW;
attribute float aAlpha;
varying vec2 vUv;
varying float vAlpha;
void main() {
  vec4 vA = viewMatrix * vec4(aA, 1.0);
  vec4 vB = viewMatrix * vec4(aB, 1.0);
  vec4 vP = mix(vA, vB, position.x);
  // screen-aligned ribbon: widen perpendicular to the segment as seen by the camera
  vec2 d = vB.xy / max(0.05, -vB.z) - vA.xy / max(0.05, -vA.z);
  float len = length(d);
  vec2 side = len > 1e-5 ? vec2(-d.y, d.x) / len : vec2(0.0, 1.0);
  float w = mix(aW.x, aW.y, position.x);
  vP.xy += side * w * position.y;
  gl_Position = projectionMatrix * vP;
  vUv = vec2(position.x, position.y * 2.0);
  // vanish right in front of the lens (chase cam looking down a trail)
  vAlpha = aAlpha * smoothstep(2.5, 14.0, -vP.z);
}
`;

const FRAG = /* glsl */ `
uniform vec3 uColor;
varying vec2 vUv;
varying float vAlpha;
void main() {
  float across = 1.0 - vUv.y * vUv.y;
  float core = across * across * (0.55 + 0.45 * across);
  float ends = smoothstep(0.0, 0.18, vUv.x) * (1.0 - smoothstep(0.82, 1.0, vUv.x) * 0.6);
  float a = core * ends * vAlpha;
  if (a < 0.004) discard;
  gl_FragColor = vec4(uColor * a, a);
}
`;

/**
 * Bullet-time after-images (F08): while the effective time scale is below `ghostBelow`, the ≤ 12 fastest moving
 * physics bodies near the camera (> `ghostSpeed` m/s: your car or plane, wreck pieces, debris, ragdolls, anything
 * dynamic) leave 3 fading streaks along where they were. Trail samples are taken on GAME time, so the streaks crawl
 * with the world and hold still in a freeze. One instanced draw (36 quads, additive, no depth write); hidden and
 * free otherwise. Off on Low quality.
 */
export class Ghosts {
  private mesh: THREE.Mesh | null = null;
  private geom: THREE.InstancedBufferGeometry | null = null;
  private mat: THREE.ShaderMaterial | null = null;
  private aA!: THREE.InstancedBufferAttribute;
  private aB!: THREE.InstancedBufferAttribute;
  private aW!: THREE.InstancedBufferAttribute;
  private aAlpha!: THREE.InstancedBufferAttribute;
  private tracks: Track[] = [];
  private scanAcc = 1e9;
  private gameSinceScan = 0;
  private active = false;
  private enabled = true;
  count = 0;

  // scan scratch (no per-frame allocation)
  private candH = new Float64Array(16); // T1 hook (HEALTH-257): Rapier handles are bit-cast f64s, an Int32Array made every one 0
  private candScore = new Float32Array(16);
  private candN = 0;
  private readonly camPos = new THREE.Vector3();
  private readonly visit = (b: RAPIER.RigidBody) => this.consider(b);

  constructor(
    private readonly ctx: GameContext,
    private readonly cfg: SlowMoConfig,
  ) {}

  init(): void {
    const max = Math.max(1, Math.min(16, this.cfg.ghostMax | 0));
    const inst = max * SEGS;
    const g = new THREE.InstancedBufferGeometry();
    // quad: x along the segment 0..1, y across -0.5..0.5
    g.setAttribute('position', new THREE.Float32BufferAttribute([0, -0.5, 0, 1, -0.5, 0, 0, 0.5, 0, 1, 0.5, 0], 3));
    g.setIndex([0, 1, 2, 2, 1, 3]);
    const mk = (size: number) => {
      const a = new THREE.InstancedBufferAttribute(new Float32Array(inst * size), size);
      a.setUsage(THREE.DynamicDrawUsage);
      return a;
    };
    this.aA = mk(3);
    this.aB = mk(3);
    this.aW = mk(2);
    this.aAlpha = mk(1);
    g.setAttribute('aA', this.aA);
    g.setAttribute('aB', this.aB);
    g.setAttribute('aW', this.aW);
    g.setAttribute('aAlpha', this.aAlpha);
    g.instanceCount = 0;
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e9);
    this.geom = g;
    this.mat = new THREE.ShaderMaterial({
      vertexShader: VERT,
      fragmentShader: FRAG,
      uniforms: { uColor: { value: new THREE.Color(0.72, 0.88, 1.0) } },
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: THREE.AdditiveBlending,
      fog: false,
      toneMapped: false,
    });
    const m = new THREE.Mesh(g, this.mat);
    m.name = 'slowmo-ghosts';
    m.frustumCulled = false;
    m.renderOrder = 900;
    m.visible = false;
    m.userData.noOriginShift = true; // the trail data is shifted in shift()
    this.mesh = m;
    this.ctx.engine.scene.add(m);
    for (let i = 0; i < max; i++) {
      this.tracks.push({ handle: -1, body: null, pos: new Float32Array(SAMPLES * 3), n: 0, vel: new THREE.Vector3(), size: 1, seen: false, step: 0.05, acc: 0 });
    }
    this.onQuality();
  }

  onQuality(): void {
    this.enabled = this.ctx.quality.level !== 'low';
    if (!this.enabled) this.clear();
  }

  clear(): void {
    for (const t of this.tracks) this.release(t);
    this.count = 0;
    this.active = false;
    if (this.mesh) this.mesh.visible = false;
    if (this.geom) this.geom.instanceCount = 0;
  }

  /** dt = game time this frame, rdt = real time, eff = effective time scale. */
  update(dt: number, rdt: number, eff: number): void {
    if (!this.mesh || !this.geom) return;
    const want = this.enabled && eff < this.cfg.ghostBelow;
    if (!want) {
      if (this.active) this.clear();
      return;
    }
    if (!this.active) {
      this.active = true;
      this.scanAcc = 1e9;
      this.gameSinceScan = 1;
    }
    this.scanAcc += rdt;
    this.gameSinceScan += dt;
    // rescan at most every ghostScan real seconds, and only when game time moved (nothing to find in a freeze)
    if (this.scanAcc >= this.cfg.ghostScan && this.gameSinceScan > 0) {
      this.scanAcc = 0;
      this.gameSinceScan = 0;
      this.scan();
    }
    if (dt > 0) this.sample(dt);
    this.build(eff);
  }

  shift(dx: number, dz: number): void {
    for (const t of this.tracks) {
      for (let i = 0; i < SAMPLES; i++) {
        t.pos[i * 3] -= dx;
        t.pos[i * 3 + 2] -= dz;
      }
    }
  }

  dispose(): void {
    this.mesh?.removeFromParent();
    this.geom?.dispose();
    this.mat?.dispose();
    this.mesh = null;
    this.geom = null;
    this.mat = null;
    this.tracks = [];
  }

  // ─────────────────────────────── tracking ───────────────────────────────
  private release(t: Track): void {
    t.handle = -1;
    t.body = null;
    t.n = 0;
    t.seen = false;
  }

  /** Pick the fastest bodies near the camera (score = speed / (1 + d / 150)). */
  private scan(): void {
    const world = this.ctx.physics.world;
    if (!world) return;
    this.camPos.copy(this.ctx.engine.camera.position);
    this.candN = 0;
    world.bodies.forEachActiveRigidBody(world.islands, this.visit); // awake bodies only
    for (const t of this.tracks) t.seen = false;
    // keep tracks that are still candidates
    for (let i = 0; i < this.candN; i++) {
      const h = this.candH[i];
      const t = this.tracks.find((k) => k.handle === h);
      if (t) t.seen = true;
    }
    for (const t of this.tracks) if (!t.seen && t.handle !== -1) this.release(t);
    // new candidates into free tracks
    for (let i = 0; i < this.candN; i++) {
      const h = this.candH[i];
      if (this.tracks.some((k) => k.handle === h)) continue;
      const free = this.tracks.find((k) => k.handle === -1);
      if (!free) break;
      const b = world.bodies.get(h);
      if (!b) continue;
      free.handle = h;
      free.body = b;
      free.n = 0;
      free.seen = true;
      const m = b.mass();
      free.size = Math.min(14, Math.max(0.3, 0.55 * Math.cbrt(Math.max(1, m) / 100)));
      const v = b.linvel();
      const sp = Math.max(1, len3(v.x, v.y, v.z));
      free.step = Math.min(0.2, Math.max(0.025, (free.size * 3.2 * this.cfg.ghostSpacing) / sp));
      free.acc = free.step; // sample right away
    }
  }

  private consider(b: RAPIER.RigidBody): void {
    if (!b.isDynamic() || b.isSleeping()) return;
    const v = b.linvel();
    const sp = len3(v.x, v.y, v.z);
    if (sp < this.cfg.ghostSpeed) return;
    const p = b.translation();
    const d = len3(p.x - this.camPos.x, p.y - this.camPos.y, p.z - this.camPos.z);
    if (d > 1200) return;
    const score = sp / (1 + d / 150);
    const cap = Math.min(this.candH.length, this.tracks.length);
    // insertion into the best-N list
    let i = this.candN < cap ? this.candN++ : cap;
    if (i === cap && score <= this.candScore[cap - 1]) return;
    if (i === cap) i = cap - 1;
    while (i > 0 && this.candScore[i - 1] < score) {
      this.candScore[i] = this.candScore[i - 1];
      this.candH[i] = this.candH[i - 1];
      i--;
    }
    this.candScore[i] = score;
    this.candH[i] = b.handle;
  }

  /** Every track whose step elapsed (game time) pushes its body's current position into its ring (newest first). */
  private sample(dt: number): void {
    const world = this.ctx.physics.world;
    for (const t of this.tracks) {
      if (t.handle === -1) continue;
      t.acc += dt;
      if (t.acc < t.step) continue;
      t.acc = Math.min(t.acc - t.step, t.step);
      const b = t.body;
      if (!b || !world.bodies.contains(t.handle)) {
        this.release(t);
        continue;
      }
      const p = b.translation(_rt);
      const v = b.linvel(_rv);
      t.vel.set(v.x, v.y, v.z);
      t.pos.copyWithin(3, 0, (SAMPLES - 1) * 3);
      t.pos[0] = p.x;
      t.pos[1] = p.y;
      t.pos[2] = p.z;
      t.n = Math.min(SAMPLES, t.n + 1);
    }
  }

  /**
   * Streak k runs from the point `k·step` behind the head to `(k+1)·step` behind it, lerped along the sample ring
   * with the same fraction u for every point, so the after-images keep a constant length between samples.
   */
  private build(eff: number): void {
    const { aA, aB, aW, aAlpha } = this;
    const A = aA.array as Float32Array;
    const B = aB.array as Float32Array;
    const W = aW.array as Float32Array;
    const AL = aAlpha.array as Float32Array;
    const alphas = this.cfg.ghostAlpha;
    // fade in as time slows below the threshold (no pop at 0.3)
    const k = Math.min(1, Math.max(0, (this.cfg.ghostBelow - eff) / Math.max(0.01, this.cfg.ghostBelow * 0.5)));
    let n = 0;
    for (const t of this.tracks) {
      if (t.handle === -1 || t.n < 2) continue;
      const P = t.pos;
      const u = Math.min(1, t.acc / t.step);
      const age = t.acc; // game time since the newest sample
      // head = newest sample extrapolated by its velocity
      let hx = P[0] + t.vel.x * age;
      let hy = P[1] + t.vel.y * age;
      let hz = P[2] + t.vel.z * age;
      for (let s = 0; s < SEGS && s + 1 < t.n; s++) {
        // point s+1 behind the head: lerp between samples s+1 (older) and s (newer)
        const i0 = s * 3;
        const i1 = (s + 1) * 3;
        const tx = P[i1] + (P[i0] - P[i1]) * u;
        const ty = P[i1 + 1] + (P[i0 + 1] - P[i1 + 1]) * u;
        const tz = P[i1 + 2] + (P[i0 + 2] - P[i1 + 2]) * u;
        const o3 = n * 3;
        A[o3] = hx;
        A[o3 + 1] = hy;
        A[o3 + 2] = hz;
        B[o3] = tx;
        B[o3 + 1] = ty;
        B[o3 + 2] = tz;
        W[n * 2] = t.size * (1 - 0.2 * s);
        W[n * 2 + 1] = t.size * (1 - 0.2 * (s + 1));
        AL[n] = (alphas[s] ?? 0.1) * k;
        n++;
        hx = tx;
        hy = ty;
        hz = tz;
      }
    }
    this.count = n;
    this.geom!.instanceCount = n;
    this.mesh!.visible = n > 0;
    if (n > 0) {
      aA.needsUpdate = true;
      aB.needsUpdate = true;
      aW.needsUpdate = true;
      aAlpha.needsUpdate = true;
    }
  }
}
