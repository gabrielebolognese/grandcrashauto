import * as THREE from 'three';
import { CONFIG } from '../../config';
import { Rng } from '../../core/rng';
import type { GameContext } from '../../game/contracts';
import { lookAppearance, PHONE_BIT, type Appearance } from '../../npc/appearance';
import { CLIP, clipId, type ClipInfo } from '../../npc/clips';
import { makeBlobMaterial, makeNpcDepthMaterial, makeNpcMaterial } from '../../npc/material';
import { buildFar, buildHero, buildMid } from '../../npc/model';
import type { NpcSkin } from '../../npc/skin';
import { AnimatorImpl, type Animator, type AnimatorHost, type ClipState } from './Animator';
import { CHAR_CFG } from './config';
import type { CharacterHandle, CharacterSpec, CharacterStats } from './types';

/** Instance caps per LOD mesh: hero (detailed, real shadows), mid (GPU skinned), far (rigid boxes). */
const CAPS = [16, 256, 256] as const;
const XRAY_BIT = 2 ** 21;
const TAU = Math.PI * 2;
const wrap = (a: number) => {
  a = (a + Math.PI) % TAU;
  if (a < 0) a += TAU;
  return a - Math.PI;
};
const sstep = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};
/** Clips with a horizontal body (blob shadow stretched along it, no rubberneck). */
const FLAT = new Set<number>([CLIP.flyFwd, CLIP.skydive, CLIP.lieBack, CLIP.lieFront, CLIP.relaxB, CLIP.relaxF, CLIP.tumble]);
/** Clips with a phone in hand. */
const PHONE = new Set<number>([CLIP.phone, CLIP.sitPhone, CLIP.phoneFilm]);
const _inv = new THREE.Matrix4();
const _scale = new THREE.Matrix4();

interface Lod {
  mesh: THREE.InstancedMesh;
  animA: THREE.InstancedBufferAttribute;
  animB: THREE.InstancedBufferAttribute;
  col0: THREE.InstancedBufferAttribute;
  col1: THREE.InstancedBufferAttribute;
  extra: THREE.InstancedBufferAttribute;
  attrs: THREE.InstancedBufferAttribute[];
}

class Handle implements CharacterHandle, ClipState, AnimatorHost {
  alive = true;
  readonly matrix = new THREE.Matrix4();
  clipA: number = CLIP.idle;
  tA = 0;
  rateA = 1;
  clipB: number = CLIP.idle;
  tB = 0;
  rateB = 1;
  wB = 0;
  fadeRate = 5;
  /** Dither fade-in after creation. */
  fade = 0;
  vis = true;
  soot = 0;
  xrayT = 0;
  // rubberneck
  rnT = -1;
  rnX = 0;
  rnY = 0;
  rnZ = 0;
  // head (radians): owner override / current
  ownY: number | null = null;
  ownP = 0;
  hy = 0;
  hp = 0;
  // live pose
  row = -1;
  extRow = -1;
  liveIdle = 0;
  animator: AnimatorImpl | null = null;
  // render bookkeeping
  dist = Infinity;
  lodNow = -1;
  gy = 0;
  gx = 1e9;
  gz = 1e9;
  gT = 0;

  constructor(
    private pool: CharacterPool,
    readonly id: number,
    readonly appearance: Appearance,
    readonly shadow: boolean,
    readonly rubberneck: boolean,
  ) {}

  get visible(): boolean {
    return this.vis;
  }
  set visible(v: boolean) {
    this.vis = v;
  }
  get distance(): number {
    return this.dist;
  }
  get lod(): number {
    return this.lodNow;
  }
  get clip(): string {
    return this.pool.clips[this.clipA]?.name ?? 'idle';
  }
  get clipDone(): boolean {
    const c = this.pool.clips[this.clipA];
    return !!c && !c.loop && this.tA >= c.duration;
  }
  setMatrix(m: THREE.Matrix4): void {
    this.matrix.copy(m);
  }
  setPose(x: number, y: number, z: number, yaw: number): void {
    const c = Math.cos(yaw);
    const s = Math.sin(yaw);
    this.matrix.set(c, 0, s, x, 0, 1, 0, y, -s, 0, c, z, 0, 0, 0, 1);
  }
  play(clip: string, fade = 0.2, rate = 1, restart = false): void {
    const id = clipId(clip);
    if (id < 0 || !this.pool.clips[id]) return;
    if (this.clipA === id && !restart) {
      this.rateA = rate;
      return;
    }
    if (fade <= 0) this.wB = 0;
    else if (this.wB < 0.5) {
      this.clipB = this.clipA;
      this.tB = this.tA;
      this.rateB = this.rateA;
      this.wB = 1;
    }
    this.fadeRate = fade > 0 ? 1 / fade : 1e6;
    this.clipA = id;
    this.tA = 0;
    this.rateA = rate;
  }
  live(): Animator | null {
    if (!this.alive) return null;
    this.liveIdle = 0;
    if (this.row >= 0) return this.animator;
    return this.pool.goLive(this) ? this.animator : null;
  }
  setHeadLook(yaw: number | null, pitch = 0): void {
    this.ownY = yaw;
    this.ownP = pitch;
  }
  setSoot(k: number): void {
    this.soot = Math.max(0, Math.min(1, k));
  }
  useRow(row: number): void {
    this.extRow = row;
  }
  worldToModel(world: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
    const s = this.appearance.scale;
    _scale.makeScale(s, s, s);
    _inv.multiplyMatrices(this.matrix, _scale).invert();
    return out.copy(world).applyMatrix4(_inv);
  }
  dispose(): void {
    if (!this.alive) return;
    this.pool.remove(this);
  }
}

/**
 * C01 · the character pool: every pooled human in 3 instanced LOD meshes + 1 blob-shadow mesh (≤ 4 draw calls, 0
 * when empty). Baked clips run on the GPU for free; characters near the camera can be posed live on the CPU
 * (Animator → LivePoses row). Owners write LOCAL matrices; the pool shifts stored matrices on 'originShift'.
 */
export class CharacterPool {
  readonly root = new THREE.Group();
  readonly clips: ClipInfo[];
  readonly stats: CharacterStats = { live: 0, rows: 0, frozenRows: 0, instances: 0, drawn: [0, 0, 0], drawCalls: 0, uploadBytes: 0 };
  private lods: Lod[] = [];
  private blob: THREE.InstancedMesh;
  private blobA: THREE.InstancedBufferAttribute;
  private list: Handle[] = [];
  private seq = 0;
  private liveNow = 0;
  private visIdx = new Int32Array(64);
  private visKey = new Float32Array(64);
  private camPos = new THREE.Vector3();
  private frustum = new THREE.Frustum();
  private proj = new THREE.Matrix4();
  private sphere = new THREE.Sphere();

  constructor(private ctx: GameContext, private skin: NpcSkin) {
    this.clips = skin.baked.clips;
    const geos = [buildHero(), buildMid(), buildFar()];
    geos.forEach((g, li) => {
      const cap = CAPS[li];
      const mk = () => {
        const a = new THREE.InstancedBufferAttribute(new Float32Array(cap * 4), 4);
        a.setUsage(THREE.DynamicDrawUsage);
        return a;
      };
      const L = { animA: mk(), animB: mk(), col0: mk(), col1: mk(), extra: mk() } as Lod;
      L.attrs = [L.animA, L.animB, L.col0, L.col1, L.extra];
      g.setAttribute('iAnimA', L.animA);
      g.setAttribute('iAnimB', L.animB);
      g.setAttribute('iCol0', L.col0);
      g.setAttribute('iCol1', L.col1);
      g.setAttribute('iExtra', L.extra);
      const mesh = new THREE.InstancedMesh(g, makeNpcMaterial(skin.uniforms, li === 2), cap);
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.frustumCulled = false;
      mesh.count = 0;
      mesh.visible = false;
      mesh.receiveShadow = true;
      mesh.name = `characters-lod${li}`;
      if (li === 0) mesh.customDepthMaterial = makeNpcDepthMaterial(skin.uniforms, false);
      L.mesh = mesh;
      this.lods.push(L);
      this.root.add(mesh);
    });
    const plane = new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2);
    const nBlob = CAPS[0] + CAPS[1] + CAPS[2];
    this.blobA = new THREE.InstancedBufferAttribute(new Float32Array(nBlob), 1);
    this.blobA.setUsage(THREE.DynamicDrawUsage);
    plane.setAttribute('iShadow', this.blobA);
    this.blob = new THREE.InstancedMesh(plane, makeBlobMaterial(), nBlob);
    this.blob.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.blob.frustumCulled = false;
    this.blob.count = 0;
    this.blob.visible = false;
    this.blob.renderOrder = -1;
    this.blob.name = 'characters-blobs';
    this.root.add(this.blob);
    this.root.name = 'characters';
    this.root.userData.noOriginShift = true; // instance matrices are written from handle matrices (shifted below)
    this.applyQuality();
  }

  applyQuality(): void {
    const q = this.ctx.quality;
    this.lods[0].mesh.castShadow = !!q.current.shadows && CONFIG.npc.castShadows;
  }

  /** Live distance (m): 60, 40 on 'low'. */
  liveDist(): number {
    return this.ctx.quality.level === 'low' ? CHAR_CFG.liveDistLow : CHAR_CFG.liveDist;
  }
  /** CPU-posed characters at once: 32 on phones, 64 on desktop. */
  liveBudget(): number {
    return this.ctx.quality.isMobile ? CHAR_CFG.liveBudgetPhone : CHAR_CFG.liveBudgetDesktop;
  }

  get count(): number {
    return this.list.length;
  }
  handles(): readonly CharacterHandle[] {
    return this.list;
  }

  create(spec: CharacterSpec = {}): CharacterHandle {
    const seed = spec.seed ?? ++this.seq * 7919;
    const look = spec.look ?? 'random';
    const app = typeof look === 'string' ? lookAppearance(look, Rng.from(CONFIG.game.seed, 0x43303121, seed)) : { ...look };
    const h = new Handle(this, ++this.seq, app, spec.shadow !== false, spec.rubberneck !== false);
    if (spec.clip) h.play(spec.clip, 0);
    h.tA = (seed % 997) * 0.0131; // desync loops
    this.list.push(h);
    if (this.visIdx.length < this.list.length) {
      this.visIdx = new Int32Array(this.list.length * 2);
      this.visKey = new Float32Array(this.list.length * 2);
    }
    return h;
  }

  /** Internal: free a handle's resources. */
  remove(h: Handle): void {
    h.alive = false;
    this.dropLive(h);
    const i = this.list.indexOf(h);
    if (i >= 0) {
      this.list[i] = this.list[this.list.length - 1];
      this.list.pop();
    }
  }

  /** Internal: try to give a handle a live row (within liveDist, under the budget). */
  goLive(h: Handle): boolean {
    if (h.dist === Infinity) {
      const e = h.matrix.elements;
      h.dist = Math.hypot(e[12] - this.camPos.x, e[13] + 0.9 - this.camPos.y, e[14] - this.camPos.z);
    }
    if (h.dist > this.liveDist() || this.liveNow >= this.liveBudget()) return false;
    const row = this.skin.live.acquire(false);
    if (row < 0) return false;
    h.row = row;
    h.liveIdle = 0;
    this.liveNow++;
    h.animator ??= new AnimatorImpl(h);
    h.animator.snap();
    return true;
  }

  private dropLive(h: Handle): void {
    if (h.row < 0) return;
    this.skin.live.release(h.row);
    h.row = -1;
    this.liveNow--;
  }

  /** A blast (LOCAL position, radius m): rubberneck within 25 r (≤ 1200 m), soot within 1.5 r. */
  blast(pos: THREE.Vector3, radius: number): void {
    const range = Math.min(CHAR_CFG.rubberneckMax, CHAR_CFG.rubberneckRadii * radius);
    const sootR = CHAR_CFG.sootRadii * radius;
    for (const h of this.list) {
      const e = h.matrix.elements;
      const d = Math.hypot(e[12] - pos.x, e[14] - pos.z);
      if (d < sootR) h.soot = Math.max(h.soot, Math.min(1, 1.15 - d / sootR));
      if (h.rubberneck && d < range && d > 0.5) {
        h.rnX = pos.x;
        h.rnY = pos.y;
        h.rnZ = pos.z;
        h.rnT = 0;
      }
    }
  }

  xray(center: THREE.Vector3, radius: number, seconds: number): void {
    const r2 = radius * radius;
    for (const h of this.list) {
      const e = h.matrix.elements;
      if ((e[12] - center.x) ** 2 + (e[13] - center.y) ** 2 + (e[14] - center.z) ** 2 < r2) h.xrayT = Math.max(h.xrayT, seconds);
    }
  }

  onOriginShift(dx: number, dz: number): void {
    for (const h of this.list) {
      const e = h.matrix.elements;
      e[12] -= dx;
      e[14] -= dz;
      h.rnX -= dx;
      h.rnZ -= dz;
      h.gx -= dx;
      h.gz -= dz;
    }
  }

  update(dt: number, realDt: number): void {
    const C = CONFIG.npc;
    const q = this.ctx.quality;
    const cam = this.ctx.engine.camera;
    cam.updateMatrixWorld();
    this.camPos.setFromMatrixPosition(cam.matrixWorld);
    this.proj.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.proj);
    const lodScale = q.level === 'low' ? 0.7 : q.level === 'medium' ? 0.85 : 1;
    const lod0D = C.lod0Dist * lodScale;
    const lod1D = C.lod1Dist * lodScale;
    const heroCap = Math.min(CAPS[0], (C.maxLod0 as Record<string, number>)[q.level] ?? 12);
    const liveDist = this.liveDist();
    const cull = CHAR_CFG.cullDist;
    // clocks, timers, visibility, sort by distance
    let nv = 0;
    for (let i = 0; i < this.list.length; i++) {
      const h = this.list[i];
      h.tA += dt * h.rateA;
      h.tB += dt * h.rateB;
      h.wB = Math.max(0, h.wB - dt * h.fadeRate);
      h.fade = Math.min(1, h.fade + realDt * 4);
      if (h.soot > 0) h.soot = Math.max(0, h.soot - dt / CHAR_CFG.sootFade);
      if (h.xrayT > 0) h.xrayT -= dt;
      if (h.rnT >= 0) {
        h.rnT += dt;
        if (h.rnT > 2.6) h.rnT = -1;
      }
      if (h.row >= 0) {
        h.liveIdle += realDt;
        if (h.liveIdle > 1 || h.dist > liveDist * 1.15) this.dropLive(h);
      }
      if (!h.vis) {
        h.lodNow = -1;
        continue;
      }
      const e = h.matrix.elements;
      const s = h.appearance.scale;
      const cx = e[12] + e[4] * 0.9 * s;
      const cy = e[13] + e[5] * 0.9 * s;
      const cz = e[14] + e[6] * 0.9 * s;
      const d = Math.hypot(cx - this.camPos.x, cy - this.camPos.y, cz - this.camPos.z);
      h.dist = d;
      if (d > cull) {
        h.lodNow = -1;
        continue;
      }
      this.sphere.center.set(cx, cy, cz);
      this.sphere.radius = 1.4 * s + d * 0.03;
      if (!this.frustum.intersectsSphere(this.sphere)) {
        h.lodNow = -1;
        continue;
      }
      let j = nv++;
      while (j > 0 && this.visKey[j - 1] > d) {
        this.visKey[j] = this.visKey[j - 1];
        this.visIdx[j] = this.visIdx[j - 1];
        j--;
      }
      this.visKey[j] = d;
      this.visIdx[j] = i;
    }
    // LOD assignment, live poses, instance writes
    const counts = [0, 0, 0];
    let nb = 0;
    let nLive = 0;
    const shadowD = C.shadowDist;
    for (let k = 0; k < nv; k++) {
      const h = this.list[this.visIdx[k]];
      let lod = h.dist < lod0D && counts[0] < heroCap ? 0 : h.dist < lod1D && counts[1] < CAPS[1] ? 1 : 2;
      if (lod === 2 && counts[2] >= CAPS[2]) lod = counts[1] < CAPS[1] ? 1 : -1;
      if (lod < 0) {
        h.lodNow = -1;
        continue;
      }
      h.lodNow = lod;
      let row = h.extRow;
      if (row < 0 && h.row >= 0 && h.animator && h.dist <= liveDist * 1.15) {
        this.skin.live.write(h.row, h.animator.evaluate(h, dt));
        row = h.row;
        nLive++;
      }
      this.headLook(h, realDt);
      this.writeInstance(h, this.lods[lod], counts[lod]++, row);
      if (h.shadow && h.dist < shadowD && this.writeBlob(h, nb, realDt)) nb++;
    }
    let dc = 0;
    for (let li = 0; li < 3; li++) {
      const L = this.lods[li];
      const n = counts[li];
      L.mesh.count = n;
      L.mesh.visible = n > 0;
      if (n > 0) {
        dc++;
        for (const a of L.attrs) {
          a.clearUpdateRanges();
          a.addUpdateRange(0, n * 4);
          a.needsUpdate = true;
        }
        L.mesh.instanceMatrix.clearUpdateRanges();
        L.mesh.instanceMatrix.addUpdateRange(0, n * 16);
        L.mesh.instanceMatrix.needsUpdate = true;
      }
    }
    this.blob.count = nb;
    this.blob.visible = nb > 0;
    if (nb > 0) {
      dc++;
      this.blob.instanceMatrix.clearUpdateRanges();
      this.blob.instanceMatrix.addUpdateRange(0, nb * 16);
      this.blob.instanceMatrix.needsUpdate = true;
      this.blobA.clearUpdateRanges();
      this.blobA.addUpdateRange(0, nb);
      this.blobA.needsUpdate = true;
    }
    const st = this.stats;
    st.live = nLive;
    st.rows = this.skin.live.liveCount;
    st.frozenRows = this.skin.live.frozenCount;
    st.instances = this.list.length;
    st.drawn[0] = counts[0];
    st.drawn[1] = counts[1];
    st.drawn[2] = counts[2];
    st.drawCalls = dc;
    st.uploadBytes = this.skin.live.update(realDt);
  }

  private headLook(h: Handle, realDt: number): void {
    let ty = h.ownY ?? 0;
    let tp = h.ownY === null ? 0 : h.ownP;
    if (h.rnT >= 0 && h.rubberneck) {
      const e = h.matrix.elements;
      const dom = h.wB > 0.5 ? h.clipB : h.clipA;
      if (e[5] > 0.7 && !FLAT.has(dom)) {
        const s = h.appearance.scale;
        const hx = e[12] + e[4] * 1.6 * s;
        const hy = e[13] + e[5] * 1.6 * s;
        const hz = e[14] + e[6] * 1.6 * s;
        const dx = h.rnX - hx;
        const dz = h.rnZ - hz;
        const hd = Math.hypot(dx, dz);
        const rel = wrap(Math.atan2(dx, dz) - Math.atan2(e[8], e[10]));
        const env = sstep(0, 0.3, h.rnT) * (1 - sstep(2.3, 2.6, h.rnT));
        const ry = Math.max(-1.3, Math.min(1.3, rel));
        const rp = Math.max(-0.6, Math.min(0.4, Math.atan2(hy - h.rnY, hd + 0.1)));
        ty += (ry - ty) * env;
        tp += (rp - tp) * env;
        h.hy = ty;
        h.hp = tp;
        return;
      }
    }
    const k = Math.min(1, realDt * 14);
    h.hy += (ty - h.hy) * k;
    h.hp += (tp - h.hp) * k;
  }

  private frameRows(clip: number, t: number, out: Float32Array, o: number): void {
    const c = this.clips[clip] ?? this.clips[0];
    let f = t * c.fps;
    let i0: number, i1: number, fr: number;
    if (c.loop) {
      f %= c.frames;
      if (f < 0) f += c.frames;
      i0 = Math.floor(f);
      fr = f - i0;
      i1 = (i0 + 1) % c.frames;
    } else {
      const max = c.frames - 1;
      if (f >= max) {
        i0 = i1 = max;
        fr = 0;
      } else {
        if (f < 0) f = 0;
        i0 = Math.floor(f);
        i1 = i0 + 1;
        fr = f - i0;
      }
    }
    out[o] = c.start + i0;
    out[o + 1] = c.start + i1;
    out[o + 2] = fr;
  }

  private writeInstance(h: Handle, L: Lod, k: number, row: number): void {
    const m = L.mesh.instanceMatrix.array as Float32Array;
    const e = h.matrix.elements;
    const s = h.appearance.scale;
    const o = k * 16;
    m[o] = e[0] * s;
    m[o + 1] = e[1] * s;
    m[o + 2] = e[2] * s;
    m[o + 3] = 0;
    m[o + 4] = e[4] * s;
    m[o + 5] = e[5] * s;
    m[o + 6] = e[6] * s;
    m[o + 7] = 0;
    m[o + 8] = e[8] * s;
    m[o + 9] = e[9] * s;
    m[o + 10] = e[10] * s;
    m[o + 11] = 0;
    m[o + 12] = e[12];
    m[o + 13] = e[13];
    m[o + 14] = e[14];
    m[o + 15] = 1;
    const q4 = k * 4;
    const a = L.animA.array as Float32Array;
    const b = L.animB.array as Float32Array;
    if (row >= 0) {
      a[q4] = -(row + 1);
      a[q4 + 1] = 0;
      a[q4 + 2] = 0;
      a[q4 + 3] = 0;
      b[q4] = 0;
      b[q4 + 1] = 0;
      b[q4 + 2] = 0;
    } else {
      this.frameRows(h.clipA, h.tA, a, q4);
      a[q4 + 3] = h.wB;
      if (h.wB > 0.002) this.frameRows(h.clipB, h.tB, b, q4);
      else this.frameRows(h.clipA, h.tA, b, q4);
    }
    b[q4 + 3] = h.fade;
    const app = h.appearance;
    const c0 = L.col0.array as Float32Array;
    c0[q4] = app.skin;
    c0[q4 + 1] = app.top;
    c0[q4 + 2] = app.bottom;
    c0[q4 + 3] = app.shoes;
    const c1 = L.col1.array as Float32Array;
    c1[q4] = app.hair;
    c1[q4 + 1] = app.acc;
    c1[q4 + 2] = app.inner;
    const dom = h.wB > 0.5 ? h.clipB : h.clipA;
    let flags = PHONE.has(dom) ? app.flags | PHONE_BIT : app.flags;
    if (h.xrayT > 0) flags += XRAY_BIT;
    c1[q4 + 3] = flags;
    const ex = L.extra.array as Float32Array;
    ex[q4] = h.hy;
    ex[q4 + 1] = h.hp;
    ex[q4 + 2] = app.shape;
    ex[q4 + 3] = h.xrayT > 0 ? 1 : h.soot;
  }

  /** Blob shadow on the ground under the character (fades with height). Returns false when nothing was written. */
  private writeBlob(h: Handle, k: number, realDt: number): boolean {
    const e = h.matrix.elements;
    const s = h.appearance.scale;
    const x = e[12];
    const y = e[13];
    const z = e[14];
    h.gT -= realDt;
    if (h.gT <= 0 || Math.abs(x - h.gx) + Math.abs(z - h.gz) > 1) {
      h.gy = this.ctx.world.groundHeightAt(x, z);
      h.gx = x;
      h.gz = z;
      h.gT = 0.25;
    }
    let gy = h.gy;
    const above = y - gy;
    if (above < 0.6) gy = Math.min(y, Math.max(gy, y - 0.6));
    const air = Math.max(0, above - 0.6);
    const alpha = Math.max(0, 1 - air / 10) * h.fade;
    if (alpha <= 0.01) return false;
    const dom = h.wB > 0.5 ? h.clipB : h.clipA;
    const grow = 1 + air * 0.05;
    const w = 0.72 * s * grow;
    const l = (FLAT.has(dom) ? 1.7 : 0.78) * s * grow;
    const yaw = Math.atan2(e[8], e[10]);
    const c = Math.cos(yaw);
    const sn = Math.sin(yaw);
    const arr = this.blob.instanceMatrix.array as Float32Array;
    const o = k * 16;
    arr[o] = c * w;
    arr[o + 1] = 0;
    arr[o + 2] = -sn * w;
    arr[o + 3] = 0;
    arr[o + 4] = 0;
    arr[o + 5] = 1;
    arr[o + 6] = 0;
    arr[o + 7] = 0;
    arr[o + 8] = sn * l;
    arr[o + 9] = 0;
    arr[o + 10] = c * l;
    arr[o + 11] = 0;
    arr[o + 12] = x;
    arr[o + 13] = gy + 0.03;
    arr[o + 14] = z;
    arr[o + 15] = 1;
    (this.blobA.array as Float32Array)[k] = alpha;
    return true;
  }

  /** Every handle back to nothing (feature dispose). */
  clear(): void {
    for (const h of [...this.list]) h.dispose();
  }

  dispose(): void {
    this.clear();
    for (const L of this.lods) {
      L.mesh.geometry.dispose();
      (L.mesh.material as THREE.Material).dispose();
      L.mesh.customDepthMaterial?.dispose();
      L.mesh.dispose();
    }
    this.blob.geometry.dispose();
    (this.blob.material as THREE.Material).dispose();
    this.blob.dispose();
    this.root.removeFromParent();
  }
}
