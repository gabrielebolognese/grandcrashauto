import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { reportError } from '../../core/debugOverlay';
import { setUpdateRange } from '../../core/nogc';
import { G, RAPIER, groups } from '../../core/Physics';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { HORIZON_UNIFORMS } from '../../terrain/horizon';
import type { DamageInput } from '../damage/types';
import { AshPuffs } from '../eruption/AshPuffs';
import { ROCK_FS, ROCK_VS, blockGeometry } from '../eruption/Slide';
import { SC, type QLevel, type SlideKind } from './config';
import { MAXB, NC, NF, Slide } from './Slide';
import { findSteep, hAbs, isSnow, slopeFit, slopeQuick, thresholdOf, type SlopeOut, type SteepHit } from './slope';
import type { SlideInfo, SlideStart, SlidesApi, SlidesStatus } from './types';

/**
 * E05 · Landslides & avalanches (T4). Any explosion ≥ 8 m (or a big crash) on a steep slope (snow ≥ 24°, rock ≥ 28°)
 * releases a slide: a snow slab cracks sideways and lets go (blocks + a racing powder cloud), a rock face tears
 * loose (bouncing boulders, brown dust, up to 8 real Rapier boulders near you). The front crushes what it reaches
 * (D01 'crush': trees, chalets, people, cars pushed with the flow) and stops in a deposit: W06 mounds that raise the
 * ground 2–8 m (snow / rubble look via the T4 hook in terrain/gen/mods.ts) and bury the road, and your car if it
 * was in there (hold throttle to dig out, R frees you). Blasts ≥ 60 m release the whole face: 3–5 slides chain
 * along the ridge. Quakes / volcanic unrest shake slides loose. Simulation ABSOLUTE (Slide.ts), rendered LOCAL.
 * Draws: blocks 1 (instanced, E01's rock shader), puffs 1 (E01's AshPuffs, with its brown dust tint), crack 1, the
 * burial dome 1 only while buried.
 */

const POOL = 5;
const CRACK_V = POOL * NC * 2;
const PHYS_MAX = 8;
const COOL = 6;

const rr = (a: number, b: number): number => a + Math.random() * (b - a);
const _p = new THREE.Vector3();
const _p2 = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _ax = new THREE.Vector3();
const _s = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _v = { x: 0, y: 0, z: 0 };
const _a = { x: 0, y: 0, z: 0 };
const _b = { x: 0, y: 0, z: 0 };
const _sl: SlopeOut = { gx: 0, gz: 0, deg: 0, h: 0 };
const _hit: SteepHit = { ax: 0, az: 0, deg: 0, kind: 'rock', dx: 0, dz: 1 };
const _bt: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };
const _br: RAPIER_T.Rotation = { x: 0, y: 0, z: 0, w: 1 };
const _lv: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };
const _tq: RAPIER_T.Rotation = { x: 0, y: 0, z: 0, w: 1 };
const _rot = { x: 0, y: 0, z: 0, w: 1 };
const _imp = { x: 0, y: 0, z: 0 };
const _ev = new THREE.Vector3();
const _crossD = new THREE.Vector3();

// ── push scan (module-level visitor: no closure per call) ──
const QCAP = 24;
const qBody: number[] = [];
let qN = 0;
const qWake: number[] = [];
let qWakeN = 0;
const qTopple: number[] = [];
let qToppleN = 0;
function qVisit(col: RAPIER_T.Collider): boolean {
  const b = col.parent();
  if (!b) return true;
  if (b.isDynamic()) {
    const h = b.handle;
    for (let i = 0; i < qN; i++) if (qBody[i] === h) return true;
    if (qN < QCAP) qBody[qN++] = h;
  } else if (b.isKinematic()) {
    if (qWakeN < 8) qWake[qWakeN++] = col.handle;
  } else if (qToppleN < 8) qTopple[qToppleN++] = col.handle;
  return true;
}

interface PhysRock {
  body: RAPIER_T.RigidBody | null;
  slide: Slide | null;
  b: number;
  age: number;
}

interface Pending {
  on: boolean;
  t: number;
  ax: number;
  az: number;
  kind: SlideKind | null;
  W: number;
  face: boolean;
  source: string;
}

interface Deposit {
  ax: number;
  az: number;
  r: number;
}

export class SlidesSystem implements FeatureSystem, SlidesApi {
  readonly name = 'slides';
  readonly slides: Slide[] = [];
  private puffs: AshPuffs;
  private blocks: THREE.InstancedMesh | null = null;
  private blockGeo: THREE.BufferGeometry | null = null;
  private blockMat: THREE.ShaderMaterial | null = null;
  private aRock: THREE.InstancedBufferAttribute | null = null;
  private crack: THREE.Mesh | null = null;
  private crackGeo: THREE.BufferGeometry | null = null;
  private crackMat: THREE.MeshBasicMaterial | null = null;
  private dome: THREE.Mesh | null = null;
  private domeMat: THREE.MeshStandardMaterial | null = null;
  private white: HTMLDivElement | null = null;
  private whiteK = 0;
  private whiteHold = 0;
  private offs: (() => void)[] = [];
  private nextId = 1;
  private time = 0;
  private lastTrigger = -99;
  private lastQuake = -99;
  private phys: PhysRock[] = [];
  private physT = 0;
  private ball: RAPIER_T.Ball | null = null;
  private pending: Pending[] = [];
  readonly deposits: Deposit[] = [];
  // burial
  private buried = false;
  private buriedKind: SlideKind = 'snow';
  private digT = 0;
  private domeK = 0;
  private slowT = 0;
  private perfId = -1;
  // ragdoll / animal field (set before each call)
  private fCx = 0;
  private fCz = 0;
  private fR = 0;
  private fTx = 0;
  private fTz = 0;
  private readonly fieldFn = (x: number, _y: number, z: number, vx: number, vy: number, vz: number, out: THREE.Vector3): boolean => {
    const dx = x - this.fCx, dz = z - this.fCz;
    if (dx * dx + dz * dz > this.fR * this.fR) return false;
    out.set((this.fTx - vx) * 0.5, Math.max(0, 3 - vy) * 0.5, (this.fTz - vz) * 0.5);
    return out.lengthSq() > 0.25;
  };
  // try-it search job
  private tryGen = 0;
  /** Recent trigger points (ABSOLUTE) so a cluster of blasts makes one slide. */
  private coolX = new Float64Array(COOL);
  private coolZ = new Float64Array(COOL);
  private coolT = new Float64Array(COOL).fill(-99);
  private coolI = 0;

  constructor(readonly ctx: GameContext) {
    for (let i = 0; i < POOL; i++) this.slides.push(new Slide());
    for (let i = 0; i < PHYS_MAX; i++) this.phys.push({ body: null, slide: null, b: 0, age: 0 });
    for (let i = 0; i < 8; i++) this.pending.push({ on: false, t: 0, ax: 0, az: 0, kind: null, W: 0, face: false, source: '' });
    this.puffs = new AshPuffs(ctx, 320);
    this.puffs.wind.set(2, 0, 1);
  }

  // ─────────────────────────────── lifecycle ───────────────────────────────

  init(): void {
    const ctx = this.ctx;
    const scene = ctx.engine.scene;
    this.puffs.init();
    // blocks / boulders: ONE instanced draw (E01's rock shader: far squash + haze)
    const geo = (this.blockGeo = blockGeometry());
    this.aRock = new THREE.InstancedBufferAttribute(new Float32Array(MAXB * 4), 4).setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('aRock', this.aRock);
    const Gu = GLOBAL_UNIFORMS;
    this.blockMat = new THREE.ShaderMaterial({
      name: 'slides.blocks',
      vertexShader: ROCK_VS,
      fragmentShader: ROCK_FS,
      uniforms: {
        uSunDir: Gu.uSunDir,
        uSunColor: Gu.uSunColor,
        uNight: Gu.uNight,
        uTime: Gu.uTime,
        uFogColor: Gu.uFogColor,
        uFogFar: Gu.uFogFar,
        uTSquash: HORIZON_UNIFORMS.uTSquash,
        uTHaze: HORIZON_UNIFORMS.uTHaze,
        uHHaze: HORIZON_UNIFORMS.uHHaze,
      },
    });
    const bm = (this.blocks = new THREE.InstancedMesh(geo, this.blockMat, MAXB));
    bm.name = 'slides.blocks';
    bm.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    bm.frustumCulled = false;
    bm.count = 0;
    bm.visible = false;
    bm.userData.noOriginShift = true;
    bm.userData.owner = 'slides';
    scene.add(bm);
    // crack / scarp strips: ONE draw for every slide
    const cg = (this.crackGeo = new THREE.BufferGeometry());
    const pos = new THREE.BufferAttribute(new Float32Array(CRACK_V * 3), 3).setUsage(THREE.DynamicDrawUsage);
    const col = new THREE.BufferAttribute(new Float32Array(CRACK_V * 4), 4).setUsage(THREE.DynamicDrawUsage);
    cg.setAttribute('position', pos);
    cg.setAttribute('color', col);
    const idx: number[] = [];
    for (let s = 0; s < POOL; s++) {
      for (let k = 0; k < NC - 1; k++) {
        const a = (s * NC + k) * 2;
        idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
      }
    }
    cg.setIndex(idx);
    this.crackMat = new THREE.MeshBasicMaterial({
      name: 'slides.crack',
      vertexColors: true,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -4,
      polygonOffsetUnits: -4,
    });
    const cm = (this.crack = new THREE.Mesh(cg, this.crackMat));
    cm.name = 'slides.crack';
    cm.frustumCulled = false;
    cm.visible = false;
    cm.renderOrder = 2;
    cm.userData.noOriginShift = true;
    cm.userData.owner = 'slides';
    scene.add(cm);
    // burial dome (only while your car is buried)
    this.domeMat = new THREE.MeshStandardMaterial({ name: 'slides.dome', color: 0xeef3fb, roughness: 0.95, metalness: 0, flatShading: true });
    const dg = new THREE.SphereGeometry(1, 14, 7, 0, Math.PI * 2, 0, Math.PI / 2);
    const pa = dg.attributes.position as THREE.BufferAttribute;
    for (let i = 0; i < pa.count; i++) {
      const x = pa.getX(i), y = pa.getY(i), z = pa.getZ(i);
      const k = 1 + 0.14 * Math.sin(x * 9.1 + z * 4.3) * Math.cos(z * 7.7 - y * 3.1);
      pa.setXYZ(i, x * k, y * k, z * k);
    }
    dg.computeVertexNormals();
    const dm = (this.dome = new THREE.Mesh(dg, this.domeMat));
    dm.name = 'slides.dome';
    dm.visible = false;
    dm.castShadow = true;
    dm.userData.noOriginShift = true;
    dm.userData.owner = 'slides';
    scene.add(dm);
    for (const s of this.slides) scene.add(s.proxy);
    warmMaterials(ctx, [
      { material: this.blockMat, instanced: true, geometry: geo },
      { material: this.crackMat, geometry: cg },
      { material: this.domeMat, geometry: dg, shadow: true },
    ]);
    // whiteout (DOM, no backdrop-filter)
    if (typeof document !== 'undefined') {
      const w = document.createElement('div');
      w.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:5;opacity:0;display:none;background:radial-gradient(ellipse at center, rgba(255,255,255,0.97) 0%, rgba(236,242,250,0.93) 60%, rgba(214,224,238,0.9) 100%)';
      document.body.appendChild(w);
      this.white = w;
    }
    this.applyQuality();
    this.perfId = ctx.perf?.id?.('slides.sim') ?? -1;
    const ev = ctx.events;
    this.offs.push(
      ev.on('qualityChanged', () => this.applyQuality()),
      ev.on('damage.hit', (e) => this.onHit(e.input, e.surface)),
      ev.on('damage.restored', (e) => {
        if (e.near) return;
        // W06 clears every mound (terrain listens too): the deposits are gone, the slides end
        this.deposits.length = 0;
        this.stopAll();
      }),
      ev.on('carReset', () => this.unbury(false)),
      ev.on('modeChanged', () => this.unbury(false)),
      ev.on('heavy.quake', (e) => this.quake(e.position, Math.min(SC.quakeReach, Math.max(400, e.radius * 4)))),
      ev.on('eruptionStage', (e) => {
        if (e.stage === 'unrest' || e.stage === 'blast') this.quake(e.position, SC.quakeReach);
      }),
    );
  }

  private qLevel(): QLevel {
    const q = this.ctx.quality;
    if (q.isMobile) return 'low';
    return q.level === 'low' ? 'low' : q.level === 'medium' ? 'medium' : 'high';
  }

  private capBlocks(): number {
    return Math.min(MAXB, SC.capBlocks[this.qLevel()]);
  }

  private capBodies(): number {
    const q = this.ctx.quality;
    if (q.isMobile) return Math.min(2, PHYS_MAX);
    return Math.min(PHYS_MAX, SC.capBodies[this.qLevel()]);
  }

  private applyQuality(): void {
    this.puffs.setCap(SC.capPuffs[this.qLevel()]);
  }

  // ─────────────────────────────── triggers ───────────────────────────────

  /** FR-0021 `slide auto off`: blasts, crashes and quakes release nothing (commands still do). Session only. */
  auto = true;

  private onHit(i: Readonly<DamageInput>, surface: 'ground' | 'water' | 'air'): void {
    if (!this.auto || surface !== 'ground') return;
    const src = i.source ?? '';
    if (src.startsWith('slides')) return;
    const r = i.radius;
    if (i.kind === 'shake') {
      if (r >= SC.quakeMinR) this.quake(i.position, Math.min(SC.quakeReach, r * 3));
      return;
    }
    const isBlast = i.kind === 'explosion' && r >= SC.minBlast && !(i.innerRadius && i.innerRadius > 0);
    const isCrash = i.kind === 'impact' && r >= SC.minCrash;
    if (!isBlast && !isCrash) return;
    if (this.time - this.lastTrigger < SC.triggerGap && r < SC.faceBlast) return;
    const off = this.ctx.origin.offset;
    const ax = i.position.x + off.x, az = i.position.z + off.z;
    if (this.cooling(ax, az, Math.max(150, r * 2))) return;
    this.lastTrigger = this.time;
    try {
      slopeFit(this.ctx, ax, az, _sl);
      const kind: SlideKind = isSnow(this.ctx, ax, az, _sl.h) ? 'snow' : 'rock';
      if (r >= SC.faceBlast && isBlast) {
        // a nuke / mega bomb on a summit: the whole face (the summit itself may be flat: look around it)
        if (_sl.deg >= thresholdOf(kind) || findSteep(this.ctx, ax, az, Math.min(600, r * 2), null, _hit)) {
          this.face(ax, az, null, src || 'blast');
        }
        return;
      }
      if (_sl.deg < thresholdOf(kind)) return;
      this.start({ ax, az, kind, radius: r, snap: 0, source: src || i.kind });
    } catch (err) {
      reportError('[slides] trigger failed', err);
    }
  }

  private cooling(ax: number, az: number, r: number): boolean {
    for (let k = 0; k < COOL; k++) {
      if (this.time - this.coolT[k] > 20) continue;
      const dx = ax - this.coolX[k], dz = az - this.coolZ[k];
      if (dx * dx + dz * dz < r * r) return true;
    }
    // a slide already running there
    for (const s of this.slides) {
      if (s.state !== 'crack' && s.state !== 'flow') continue;
      const dx = ax - s.ox, dz = az - s.oz;
      const R = s.W * 0.7 + r;
      if (dx * dx + dz * dz < R * R) return true;
    }
    return false;
  }

  private cool(ax: number, az: number): void {
    const k = this.coolI++ % COOL;
    this.coolX[k] = ax;
    this.coolZ[k] = az;
    this.coolT[k] = this.time;
  }

  /** Quakes / volcanic unrest: a 15 % roll per steep slope within reach (≤ 2 slides, one roll per 4 s). */
  private quake(posLocal: THREE.Vector3, reach: number): void {
    if (!this.auto || this.time - this.lastQuake < 4) return;
    this.lastQuake = this.time;
    const off = this.ctx.origin.offset;
    const cx = posLocal.x + off.x, cz = posLocal.z + off.z;
    let made = 0;
    for (let k = 0; k < 10 && made < 2; k++) {
      const a = Math.random() * Math.PI * 2, d = Math.sqrt(Math.random()) * reach;
      const ax = cx + Math.cos(a) * d, az = cz + Math.sin(a) * d;
      slopeQuick(this.ctx, ax, az, _sl);
      const kind: SlideKind = isSnow(this.ctx, ax, az, _sl.h) ? 'snow' : 'rock';
      if (_sl.deg < thresholdOf(kind) || Math.random() > SC.quakeChance) continue;
      if (typeof this.start({ ax, az, kind, width: rr(140, 340), snap: 0, source: 'quake' }) === 'number') made++;
    }
  }

  // ─────────────────────────────── API ───────────────────────────────

  start(o: SlideStart): number | string {
    const ctx = this.ctx;
    let ax = o.ax, az = o.az;
    let kind: SlideKind | null = o.kind ?? null;
    let dx = 0, dz = 0;
    if ((o.snap ?? 0) > 0) {
      const h = findSteep(ctx, ax, az, o.snap ?? 0, kind, _hit) ?? findSteep(ctx, ax, az, o.snap ?? 0, kind, _hit, 14);
      if (!h) return `no slope steep enough within ${Math.round(o.snap ?? 0)} m (snow ≥ ${SC.snowSlope}°, rock ≥ ${SC.rockSlope}°)`;
      ax = h.ax;
      az = h.az;
      kind ??= h.kind;
    }
    slopeFit(ctx, ax, az, _sl);
    const g = Math.sqrt(_sl.gx * _sl.gx + _sl.gz * _sl.gz);
    if (g < 0.05) return 'that ground is flat: nothing to slide';
    dx = -_sl.gx / g;
    dz = -_sl.gz / g;
    kind ??= isSnow(ctx, ax, az, _sl.h) ? 'snow' : 'rock';
    const W = Math.max(SC.width[0], Math.min(SC.width[1], o.width ?? (o.radius ? SC.widthK * o.radius : kind === 'snow' ? 300 : 240)));
    const s = this.pick(!!o.face);
    if (!s) return 'too many slides at once (3)';
    // the blast is on the slab: the crown sits a little above it, the crack starts where it hit
    const up = W * 0.25;
    const cx = ax - dx * up, cz = az - dz * up;
    // blocks: share the quality cap with the slides still drawn
    let used = 0;
    for (const o2 of this.slides) if (o2 !== s && o2.state !== 'idle') used += o2.nb;
    const R = kind === 'snow' ? SC.blocks.snow : SC.blocks.rock;
    const wk = (W - SC.width[0]) / Math.max(1, SC.width[1] - SC.width[0]);
    const want = Math.round(R[0] + (R[1] - R[0]) * wk);
    const nb = Math.max(0, Math.min(want, this.capBlocks() - used));
    s.begin(ctx, { ax: cx, az: cz, dx, dz, kind, W, u0: rr(-0.15, 0.15), blocks: nb, face: !!o.face, source: o.source ?? 'command' });
    s.id = this.nextId++;
    this.cool(ax, az);
    const off = ctx.origin.offset;
    _ev.set(cx - off.x, _sl.h, cz - off.z);
    ctx.events.emit('slide', { phase: 'crack', kind, position: _ev, width: W });
    ctx.events.emit('wonders.sfx', { kind: kind === 'snow' ? 'crack' : 'groan', position: _ev, size: W });
    return s.id;
  }

  /** A free slide: idle first, else the oldest stopped one; null when maxSlides are cracking / flowing. */
  private pick(face: boolean): Slide | null {
    let active = 0;
    let idle: Slide | null = null;
    let old: Slide | null = null;
    for (const s of this.slides) {
      if (s.state === 'crack' || s.state === 'flow') active++;
      else if (s.state === 'idle') idle ??= s;
      else if (!old || s.sinceStop > old.sinceStop) old = s;
    }
    if (!face && active >= SC.maxSlides) return null;
    const s = idle ?? old;
    if (s && s !== idle) this.retire(s);
    return s;
  }

  face(ax: number, az: number, kind: SlideKind | null = null, source = 'command'): string {
    const ctx = this.ctx;
    // the face's fall line (a summit is flat on top: take the steepest flank around it)
    slopeFit(ctx, ax, az, _sl);
    let dx: number, dz: number;
    let cx = ax, cz = az;
    const k0: SlideKind = kind ?? (isSnow(ctx, ax, az, _sl.h) ? 'snow' : 'rock');
    if (_sl.deg >= thresholdOf(k0) * 0.8) {
      const g = Math.sqrt(_sl.gx * _sl.gx + _sl.gz * _sl.gz) || 1;
      dx = -_sl.gx / g;
      dz = -_sl.gz / g;
    } else {
      const h = findSteep(ctx, ax, az, 600, kind, _hit) ?? findSteep(ctx, ax, az, 600, kind, _hit, 14);
      if (!h) return 'no mountain face within 600 m';
      dx = h.dx;
      dz = h.dz;
      cx = h.ax;
      cz = h.az;
    }
    const qx = -dz, qz = dx;
    const n = Math.round(rr(SC.faceCount[0], SC.faceCount[1] + 0.49));
    const W = SC.faceWidth;
    let t = 0;
    let queued = 0;
    // the crack races along the ridge: centre first, then alternately outward
    for (let j = 0; j < n; j++) {
      const k = j === 0 ? 0 : (j % 2 === 1 ? 1 : -1) * Math.ceil(j / 2);
      const px = cx + qx * k * W * 0.92, pz = cz + qz * k * W * 0.92;
      if (this.queue(t, px, pz, kind, W, true, source)) queued++;
      t += rr(SC.faceDelay[0], SC.faceDelay[1]);
    }
    if (!queued) return 'too many slides pending';
    // slow-mo on the first release if you can see it
    const cam = ctx.engine.camera.position;
    const off = ctx.origin.offset;
    const ddx = cam.x + off.x - cx, ddz = cam.z + off.z - cz;
    if (ddx * ddx + ddz * ddz < 5000 * 5000) this.slowT = -1; // armed: set at the first release
    return `FACE RELEASE: ${queued} slides chaining along the ridge, ${Math.round(queued * W * 0.92 / 100) / 10} km of mountain coming down`;
  }

  private queue(delay: number, ax: number, az: number, kind: SlideKind | null, W: number, face: boolean, source: string): boolean {
    for (const p of this.pending) {
      if (p.on) continue;
      p.on = true;
      p.t = this.time + delay;
      p.ax = ax;
      p.az = az;
      p.kind = kind;
      p.W = W;
      p.face = face;
      p.source = source;
      return true;
    }
    return false;
  }

  stopAll(): number {
    let n = 0;
    for (const s of this.slides) {
      if (s.state === 'idle') continue;
      this.retire(s);
      n++;
    }
    for (const p of this.pending) p.on = false;
    this.faceAt = null;
    this.puffs.clear();
    this.unbury(false);
    return n;
  }

  /** Back to the pool: its physical boulders go. */
  private retire(s: Slide): void {
    for (const P of this.phys) if (P.slide === s) this.removePhys(P, false);
    s.state = 'idle';
    s.nb = 0;
  }

  status(): SlidesStatus {
    const active: SlideInfo[] = [];
    for (const s of this.slides) {
      if (s.state === 'idle') continue;
      s.centre(_v);
      active.push({ id: s.id, kind: s.kind, phase: s.state, speed: Math.round(s.speed), distM: Math.round(s.run), width: Math.round(s.W), x: Math.round(_v.x), z: Math.round(_v.z) });
    }
    let bodies = 0, blocks = 0;
    for (const P of this.phys) if (P.body) bodies++;
    for (const s of this.slides) if (s.state !== 'idle') blocks += s.nb;
    let pending = 0;
    for (const p of this.pending) if (p.on) pending++;
    return { active, deposits: this.deposits.length, bodies, blocks, puffs: this.puffs.count, buried: this.buried, pending };
  }

  // ─────────────────────────────── per frame ───────────────────────────────

  fixedUpdate(dt: number): void {
    if (!this.buried) return;
    const ctx = this.ctx;
    const body = ctx.vehicle.chassis;
    if (!body || !ctx.vehicle.active || ctx.game.mode !== 'car') {
      this.unbury(false);
      return;
    }
    const st = ctx.input.state;
    if (st.throttle > 0.3 || st.brake > 0.3) this.digT += dt;
    const k = Math.min(1, this.digT / SC.digS);
    // the snow / rubble holds the car: wheels spin, it barely moves (less as you dig)
    const v = body.linvel(_lv);
    const hold = 0.72 + 0.26 * k;
    body.setLinvel({ x: v.x * hold, y: Math.min(v.y, 2), z: v.z * hold }, true);
    const t = body.translation(_bt);
    const g = ctx.terrain ? ctx.terrain.heightAt(t.x, t.z) : ctx.world.groundHeightAt(t.x, t.z);
    if (Number.isFinite(g) && t.y < g + 0.55) body.setTranslation({ x: t.x, y: g + 0.75, z: t.z }, true);
    if (this.digT >= SC.digS) this.unbury(true);
  }

  update(dt: number): void {
    const ctx = this.ctx;
    const perf = ctx.perf;
    if (this.perfId >= 0) perf.begin(this.perfId);
    try {
      this.time += dt;
      this.checkFace();
      // pending face slides
      for (const p of this.pending) {
        if (!p.on || this.time < p.t) continue;
        p.on = false;
        this.start({ ax: p.ax, az: p.az, kind: p.kind ?? undefined, width: p.W, snap: 220, face: p.face, source: p.source });
      }
      let any = false;
      for (const s of this.slides) {
        if (s.state === 'idle') continue;
        any = true;
        this.tick(s, dt);
      }
      this.updatePhys(dt);
      this.whiteout(dt);
      if (this.slowT > 0) {
        this.slowT -= ctx.engine.realDt;
        if (this.slowT <= 0) {
          this.slowT = 0; // not < 0: that would re-arm it for the next slide of the face
          ctx.game.holdTimeScale('slides', null);
        }
      }
      this.renderBlocks(dt);
      this.renderCrack(any);
      this.renderDome(dt);
      this.puffs.update(dt);
    } catch (err) {
      reportError('[slides] update failed', err);
    } finally {
      if (this.perfId >= 0) perf.end(this.perfId);
    }
  }

  private tick(s: Slide, dt: number): void {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    s.t += dt;
    if (s.state === 'crack') {
      this.crackFx(s, dt);
      if (s.t >= s.crackS) this.release(s);
    } else if (s.state === 'flow') {
      s.stepAcc += dt;
      const h = 1 / SC.stepHz;
      let steps = 0;
      while (s.stepAcc >= h && steps < 3) {
        s.stepAcc -= h;
        steps++;
        if (s.step(ctx, h)) {
          this.halt(s);
          break;
        }
      }
      if (s.state === 'flow') {
        this.flowFx(s, dt);
        s.dmgT -= dt;
        if (s.dmgT <= 0) {
          s.dmgT = SC.damageS;
          this.damage(s);
        }
        if (!Number.isNaN(s.wetX) && !s.wetDone) this.water(s);
      }
    } else if (s.state === 'stopped') {
      s.sinceStop += dt;
      s.flowT += dt; // the tail keeps arriving on the deposit
      if (s.sinceStop > SC.settleS + 4) this.retire(s);
    }
    // director subject = the front centre (LOCAL)
    s.centre(_v);
    s.proxy.position.set(_v.x - off.x, _v.y + 10, _v.z - off.z);
  }

  /** Snow: the crack runs sideways, snow spurts at its tips. Rock: dust jets along the scar. */
  private crackFx(s: Slide, dt: number): void {
    const off = this.ctx.origin.offset;
    s.puffAcc += dt * (s.kind === 'snow' ? 14 : 22);
    while (s.puffAcc >= 1) {
      s.puffAcc -= 1;
      let k: number;
      if (s.kind === 'snow') {
        const ext = (SC.crackSpeed * s.t) / s.W;
        const tip = Math.random() < 0.5 ? s.u0 - ext : s.u0 + ext;
        k = Math.round((Math.max(-0.5, Math.min(0.5, tip)) + 0.5) * (NC - 1));
      } else k = (Math.random() * NC) | 0;
      const x = s.cx[k] - off.x, z = s.cz[k] - off.z;
      this.puffs.puff(x, s.cy[k] + 2, z, s.dx * 3, rr(4, 9), s.dz * 3, rr(3, 6), rr(1, 2.5), rr(4, 8), 0.75, s.kind === 'snow' ? 0 : 0.2, 0, 0.6, 0.4, 0.3, s.kind === 'rock' ? 1 : 0);
    }
  }

  /** The slab lets go. */
  private release(s: Slide): void {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    s.state = 'flow';
    s.t = 0;
    s.dmgT = 0;
    s.roarT = 0;
    // whoomp: a line of snow / dust bursts along the crown
    for (let k = 0; k < NC; k += 2) {
      const x = s.cx[k] - off.x, z = s.cz[k] - off.z;
      this.puffs.puff(x, s.cy[k] + 4, z, s.dx * 10, rr(5, 12), s.dz * 10, rr(6, 11), rr(2, 5), rr(10, 18), 0.8, s.kind === 'snow' ? 0 : 0.25, 0, 0.3, 0.4, 0.4, s.kind === 'rock' ? 1 : 0);
    }
    s.centre(_v);
    _ev.set(_v.x - off.x, _v.y, _v.z - off.z);
    ctx.events.emit('slide', { phase: 'release', kind: s.kind, position: _ev, width: s.W });
    ctx.events.emit('meteors.sfx', { kind: 'boom', position: _ev, seconds: 2, gain: 0.7, big: Math.min(1.5, s.W / 400), radius: s.W });
    const me = this.playerAbs(_p2);
    const d = me ? Math.sqrt((me.x - _v.x) ** 2 + (me.z - _v.z) ** 2) : 1e9;
    if (d < 3500) ctx.events.emit('toast', { text: s.kind === 'snow' ? '🏔️ AVALANCHE! The whole slope is coming down' : '🪨 LANDSLIDE! Boulders incoming', ms: 2400 });
    // the director films it from the side (unless it's coming for you: you need your camera)
    try {
      if (d > 900 && ctx.director) ctx.director.request({ position: _ev.clone(), kind: s.kind === 'snow' ? 'avalanche' : 'landslide', prefer: 'side', subject: s.proxy, duration: 6, radius: s.W });
      else ctx.events.emit('bigMoment', { position: _ev.clone(), score: s.face ? 1.2 : 0.9, kind: s.kind === 'snow' ? 'avalanche' : 'landslide', subject: s.proxy, radius: s.W });
    } catch (err) {
      reportError('[slides] director request failed', err);
    }
    if (s.face && this.slowT < 0) {
      this.slowT = 1.6;
      ctx.game.holdTimeScale('slides', 0.45);
    }
  }

  /** Powder cloud / dust, the roar, camera shake, plane whiteout. */
  private flowFx(s: Slide, dt: number): void {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    const snow = s.kind === 'snow';
    const sp = s.speed;
    const capK = SC.capPuffs[this.qLevel()] / SC.capPuffs.high;
    s.puffAcc += dt * (snow ? SC.powderRate : SC.dustRate) * Math.min(1.6, 0.25 + sp / 50) * capK * Math.min(1.6, 0.5 + s.W / 500);
    while (s.puffAcc >= 1) {
      s.puffAcc -= 1;
      const i = (Math.random() * NF) | 0;
      if (s.fst[i] && Math.random() < 0.7) continue;
      const v = s.fv[i] || sp;
      const x = s.fx[i] - off.x, z = s.fz[i] - off.z;
      if (snow) {
        const size = Math.min(60, rr(7, 12) + s.run * 0.012);
        const k = rr(0.75, 1.08);
        this.puffs.puff(x, s.fy[i] + size * 0.55, z, s.fdx[i] * v * k, rr(2, 7), s.fdz[i] * v * k, size, rr(3, 7) * (1 + s.W / 600), rr(14, 30), 0.85, 0, 0, 0.1, 0.5, 0.6, 0);
      } else {
        const size = Math.min(34, rr(5, 9) + s.run * 0.005);
        const k = rr(0.5, 0.9);
        this.puffs.puff(x, s.fy[i] + size * 0.5, z, s.fdx[i] * v * k, rr(1, 4), s.fdz[i] * v * k, size, rr(1.5, 3.5), rr(10, 22), 0.7, 0.25, 0, 0.3, 0.25, 0.8, 1);
      }
    }
    // roar (re-triggered rumble until F11), camera shake
    s.centre(_v);
    _ev.set(_v.x - off.x, _v.y, _v.z - off.z);
    s.roarT -= dt;
    const cam = ctx.engine.camera.position;
    const dc = Math.sqrt((cam.x - _ev.x) ** 2 + (cam.z - _ev.z) ** 2);
    if (s.roarT <= 0) {
      s.roarT = 2;
      if (dc < 6000) ctx.events.emit('meteors.sfx', { kind: 'roar', position: _ev, seconds: 2.6, gain: Math.min(1, 0.35 + sp / 70) * (1 - dc / 6000), big: Math.min(1.5, s.W / 400), radius: s.W });
    }
    s.shakeT -= dt;
    if (s.shakeT <= 0 && dc < SC.shakeReach) {
      s.shakeT = 0.25;
      const k = 1 - dc / SC.shakeReach;
      ctx.cameraRig.shake(0.55 * k * k * Math.min(1, 0.2 + sp / 40) * Math.min(1.5, 0.5 + s.W / 500), 0.4);
    }
  }

  // ─────────────────────────────── damage along the front ───────────────────────────────

  private damage(s: Slide): void {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    const R = Math.max(20, Math.min(110, s.W / 4));
    const npts = s.W >= 300 ? 4 : 3;
    const snowK = s.kind === 'snow' ? 0.8 : 1.3;
    for (let j = 0; j < npts; j++) {
      const i = Math.round(((j + 0.5) / npts) * (NF - 1));
      if (s.fst[i]) continue;
      const v = s.fv[i];
      if (v < 2) continue;
      const lx = s.fx[i] - off.x, lz = s.fz[i] - off.z;
      _p.set(lx, s.fy[i] + 2, lz);
      if (ctx.damage) {
        try {
          // innerRadius > 0: D04 leaves the ground alone (a crush tick every 0.2 s would pock the slope with dents)
          ctx.damage.apply({ position: _p, radius: R, impulse: (12 + v * 0.9) * snowK, kind: 'crush', source: 'slides', innerRadius: 0.5, push: false, noDedupe: true });
        } catch (err) {
          reportError('[slides] damage.apply failed', err);
        }
      } else ctx.terrain?.blastTrees?.(_p, 20);
      this.push(s, i, lx, s.fy[i], lz, Math.min(SC.pushR, R), v);
      // powder avalanches drive an air blast ahead of the snow
      if (s.kind === 'snow' && v > 25) this.push(s, i, lx + s.fdx[i] * SC.airBlast, s.fy[i], lz + s.fdz[i] * SC.airBlast, SC.pushR * 0.8, v * 0.5);
    }
    // people knocked into ragdolls and carried, animals, traffic panics (once per tick, at the centre)
    const c = NF >> 1;
    if (!s.fst[c] && s.fv[c] > 4) {
      _p.set(s.fx[c] - off.x, s.fy[c] + 1, s.fz[c] - off.z);
      const Rw = Math.min(160, s.W * 0.55);
      ctx.npcs.shock?.(_p, Math.min(80, R));
      ctx.features.traffic?.panic(_p, Rw * 2);
      this.fCx = _p.x;
      this.fCz = _p.z;
      this.fR = Rw;
      this.fTx = s.fdx[c] * s.fv[c] * 0.7;
      this.fTz = s.fdz[c] * s.fv[c] * 0.7;
      try {
        ctx.ragdolls?.vortex?.(_p.x, _p.z, Rw, this.fieldFn);
        ctx.features.animals?.vortex?.(_p.x, _p.z, Rw, this.fieldFn);
      } catch (err) {
        reportError('[slides] ragdoll / animal push failed', err);
      }
    }
  }

  /** Dynamic bodies near a front point are carried with the flow; traffic wakes up, fixed props topple. */
  private push(s: Slide, i: number, lx: number, y: number, lz: number, R: number, v: number): void {
    const ctx = this.ctx;
    const world = ctx.physics.world;
    if (!world) return;
    // ONE cached ball (created lazily: RAPIER is ready by then); smaller reaches are filtered by distance below
    if (!this.ball) this.ball = new RAPIER.Ball(SC.pushR);
    qN = qWakeN = qToppleN = 0;
    _p.set(lx, y + SC.pushR * 0.3, lz);
    try {
      world.intersectionsWithShape(_p, _rot, this.ball, qVisit, undefined, groups(G.ALL, G.PROP | G.PARKED | G.PLAYER | G.NPC | G.DEBRIS));
    } catch {
      return;
    }
    const R2 = (R + 3) * (R + 3);
    const tx = s.fdx[i] * v * 0.8, tz = s.fdz[i] * v * 0.8;
    for (let k = 0; k < qN; k++) {
      const b = world.getRigidBody(qBody[k]);
      if (!b || !b.isDynamic()) continue;
      const bt = b.translation(_bt);
      if ((bt.x - lx) * (bt.x - lx) + (bt.z - lz) * (bt.z - lz) > R2) continue;
      const m = b.mass();
      if (!(m > 0) || m > 80000) continue;
      const bv = b.linvel(_lv);
      const along = bv.x * s.fdx[i] + bv.z * s.fdz[i];
      if (along > v * 0.8) continue;
      const kk = SC.pushK;
      _imp.x = (tx - bv.x) * m * kk;
      _imp.y = Math.max(0, 3 - bv.y) * m * 0.25;
      _imp.z = (tz - bv.z) * m * kk;
      b.applyImpulse(_imp, true);
      // tumble: cars roll over in the flow
      _imp.x = s.fdz[i] * m * 0.6 * kk;
      _imp.y = 0;
      _imp.z = -s.fdx[i] * m * 0.6 * kk;
      b.applyTorqueImpulse(_imp, true);
    }
    const traffic = ctx.features.traffic;
    for (let k = 0; k < qWakeN; k++) traffic?.wake(qWake[k]);
    if (qToppleN && ctx.props.topple) {
      _crossD.set(s.fdx[i], 0.25, s.fdz[i]);
      for (let k = 0; k < qToppleN; k++) {
        const tag = ctx.physics.tagOf(qTopple[k]);
        if (!tag || tag.kind !== 'prop' || tag.id === undefined) continue;
        ctx.props.topple(tag.id, _crossD, v * 0.5);
      }
    }
  }

  /** The front ran into a lake / the sea: splashes, and a wave (E04, else E01's local ring) if the slide is big. */
  private water(s: Slide): void {
    s.wetDone = true;
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    const lx = s.wetX - off.x, lz = s.wetZ - off.z;
    const g = hAbs(ctx, s.wetX, s.wetZ);
    const lvl = ctx.terrain?.waterAt(lx, lz) ?? g;
    for (let k = 0; k < 6; k++) {
      _p.set(lx + rr(-0.3, 0.3) * s.W, lvl, lz + rr(-0.3, 0.3) * s.W);
      _p2.set(s.dx * s.wetV * 0.3, rr(15, 35), s.dz * s.wetV * 0.3);
      ctx.fx.splash?.({ position: _p, velocity: _p2, size: Math.min(40, 8 + s.W / 25) });
    }
    const A0 = Math.max(2, Math.min(30, (s.W / 25) * Math.min(1.5, s.wetV / 40)));
    const E = ctx.features as unknown as { eruption?: { tsunami?(ax: number, az: number, A0: number): string } };
    if (s.W >= 150 && typeof E.eruption?.tsunami === 'function') {
      try {
        E.eruption.tsunami(s.wetX + s.dx * 60, s.wetZ + s.dz * 60, A0);
      } catch (err) {
        reportError('[slides] wave failed', err);
      }
    }
    _ev.set(lx, lvl, lz);
    ctx.events.emit('meteors.sfx', { kind: 'boom', position: _ev, seconds: 2, gain: 0.8, big: 1, radius: s.W });
  }

  // ─────────────────────────────── stop · deposit · burial ───────────────────────────────

  private halt(s: Slide): void {
    const ctx = this.ctx;
    s.stop();
    const off = ctx.origin.offset;
    // a last cloud rolls over the lobe
    for (let i = 0; i < NF; i += 2) {
      const x = s.fx[i] - off.x, z = s.fz[i] - off.z;
      const snow = s.kind === 'snow';
      this.puffs.puff(x, s.fy[i] + 6, z, s.fdx[i] * 6, rr(2, 5), s.fdz[i] * 6, rr(10, 18), rr(2, 4), rr(12, 22), 0.75, snow ? 0 : 0.25, 0, 0.4, 0.3, 0.5, snow ? 0 : 1);
    }
    this.deposit(s);
    _ev.set(s.toeX - off.x, hAbs(ctx, s.toeX, s.toeZ), s.toeZ - off.z);
    ctx.events.emit('slide', { phase: 'stop', kind: s.kind, position: _ev, width: s.frontWidth() });
    ctx.events.emit('wonders.sfx', { kind: 'land', position: _ev, size: s.W });
  }

  /** W06 mounds over the run-out lobe (+ rubble piles for rock): the road ends under it. Buries your car. */
  private deposit(s: Slide): void {
    if (s.deposited) return;
    s.deposited = true;
    const ctx = this.ctx;
    const T = ctx.terrain;
    const off = ctx.origin.offset;
    const depS = Math.min(SC.depositS, s.tauMax);
    const groupsN = Math.max(2, Math.min(SC.mounds, s.W >= 450 ? 5 : s.W >= 250 ? 4 : 3));
    const me = this.playerAbs(_p2);
    let bury = false;
    for (let gi = 0; gi < groupsN; gi++) {
      const u = ((gi + 0.5) / groupsN) * (NF - 1);
      s.pathAt(s.stopT, u, _a);
      s.pathAt(s.stopT - depS, u, _b);
      const ax = (_a.x + _b.x) / 2, az = (_a.z + _b.z) / 2;
      const len = Math.sqrt((_a.x - _b.x) ** 2 + (_a.z - _b.z) ** 2);
      const r = Math.max(22, len * 0.6 + (s.frontWidth() / groupsN) * 0.6);
      const depth = Math.max(SC.depth[0], s.depth * rr(0.8, 1.1));
      if (T?.addModifier) {
        try {
          T.addModifier({ kind: 'mound', ax, az, r, depth, slide: s.kind === 'snow' ? 1 : 2, source: 'slides' });
          this.deposits.push({ ax, az, r });
          if (this.deposits.length > 96) this.deposits.shift();
        } catch (err) {
          reportError('[slides] deposit failed', err);
        }
      }
      if (s.kind === 'rock' && ctx.damage && gi % 2 === 0) {
        try {
          _p.set(_a.x - off.x, _a.y, _a.z - off.z);
          ctx.damage.rubble.addPile({ center: _p, halfX: Math.min(16, 6 + s.W / 60), halfZ: Math.min(10, 4 + s.W / 90), height: Math.min(6, 2 + s.depth * 0.5), yaw: Math.atan2(s.dx, s.dz), look: 'stone', smoke: 0.3 });
        } catch {
          /* rubble pool full */
        }
      }
      if (me) {
        const dx = me.x - ax, dz = me.z - az;
        if (dx * dx + dz * dz < r * r * 0.72) bury = true;
      }
    }
    if (bury && ctx.game.mode === 'car' && ctx.vehicle.active) this.bury(s.kind);
    // the blocks come to rest ON the new deposit (main-thread heights see the mounds at once)
    for (let b = 0; b < s.nb; b++) {
      if (s.bphys[b] !== -1) continue;
      s.pathAt(s.restTime(b), s.bu[b], _a);
      s.blift[b] = Math.max(0, Math.min(10, hAbs(ctx, _a.x, _a.z) - _a.y));
    }
  }

  private bury(kind: SlideKind): void {
    if (this.buried) return;
    this.buried = true;
    this.buriedKind = kind;
    this.digT = 0;
    this.domeK = 0;
    this.domeMat?.color.setHex(kind === 'snow' ? 0xeef3fb : 0x7a6450);
    this.ctx.events.emit('toast', { text: kind === 'snow' ? '❄️ BURIED under the avalanche! Hold the throttle to dig out (or R)' : '🪨 BURIED under the rubble! Hold the throttle to dig out (or R)', ms: 3200 });
    this.ctx.events.emit('vibrate', { pattern: [80, 40, 160] });
  }

  private unbury(dug: boolean): void {
    if (!this.buried) return;
    this.buried = false;
    if (!dug) return;
    const ctx = this.ctx;
    const o = ctx.vehicle.object;
    if (o) {
      const snow = this.buriedKind === 'snow';
      for (let k = 0; k < 10; k++) {
        const a = (k / 10) * Math.PI * 2;
        this.puffs.puff(o.position.x + Math.cos(a) * 3, o.position.y + 1.5, o.position.z + Math.sin(a) * 3, Math.cos(a) * 6, rr(4, 9), Math.sin(a) * 6, rr(2, 3.5), rr(1, 2), rr(3, 6), 0.8, snow ? 0 : 0.25, 0, 0.8, 0.2, 0.2, snow ? 0 : 1);
      }
    }
    ctx.events.emit('toast', { text: '💨 DUG OUT!', ms: 1500 });
  }

  // ─────────────────────────────── physical boulders ───────────────────────────────

  private updatePhys(dt: number): void {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    const me = this.playerAbs(_p2);
    // age / drop
    for (const P of this.phys) {
      const b = P.body;
      if (!b) continue;
      P.age += dt;
      const s = P.slide;
      let drop = !s || s.state === 'idle' || !b.isValid();
      if (!drop && s && s.state === 'stopped' && s.sinceStop > SC.physLife) drop = true;
      if (!drop && P.age > SC.physLife * 3) drop = true;
      if (!drop && me) {
        const t = b.translation(_bt);
        const dx = t.x + off.x - me.x, dz = t.z + off.z - me.z;
        if (dx * dx + dz * dz > SC.physDrop * SC.physDrop) drop = true;
      }
      if (drop) this.removePhys(P, true);
    }
    // promote boulders near you (rock slides in flow), nearest first
    this.physT -= dt;
    if (this.physT > 0 || !me) return;
    this.physT = 0.3;
    let free = 0, live = 0;
    for (const P of this.phys) P.body ? live++ : free++;
    const cap = this.capBodies();
    if (live >= cap || !free) return;
    const R2 = SC.physReach * SC.physReach;
    for (let n = live; n < cap; n++) {
      let best: Slide | null = null, bi = -1, bd = R2;
      for (const s of this.slides) {
        if (s.kind !== 'rock' || s.state !== 'flow') continue;
        for (let b = 0; b < s.nb; b++) {
          if (s.bphys[b] !== -1 || s.br[b] < 0.9) continue;
          const dx = s.bx[b] - me.x, dz = s.bz[b] - me.z;
          const d = dx * dx + dz * dz;
          if (d >= bd) continue;
          const sp = s.bvx[b] * s.bvx[b] + s.bvz[b] * s.bvz[b];
          if (sp < 9) continue;
          bd = d;
          best = s;
          bi = b;
        }
      }
      if (!best || bi < 0) break;
      if (!this.makePhys(best, bi)) break;
    }
  }

  private makePhys(s: Slide, b: number): boolean {
    const ctx = this.ctx;
    const world = ctx.physics.world;
    const P = this.phys.find((p) => !p.body);
    if (!world || !P) return false;
    const off = ctx.origin.offset;
    const r = Math.max(0.6, Math.min(4, (s.bsx[b] + s.bsy[b] + s.bsz[b]) / 3));
    try {
      const body = world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic()
          .setTranslation(s.bx[b] - off.x, s.by[b] + 0.3, s.bz[b] - off.z)
          .setLinvel(s.bvx[b], 2, s.bvz[b])
          .setLinearDamping(0.05)
          .setAngularDamping(0.25)
          .setCcdEnabled(true),
      );
      const vol = (4 / 3) * Math.PI * r * r * r;
      const col = world.createCollider(
        RAPIER.ColliderDesc.ball(r)
          .setDensity(Math.min(2600, 60000 / Math.max(1, vol)))
          .setFriction(0.9)
          .setRestitution(0.25)
          .setCollisionGroups(groups(G.DEBRIS, G.WORLD | G.PROP | G.PARKED | G.PLAYER | G.NPC | G.DEBRIS)),
        body,
      );
      ctx.physics.tag(col, { kind: 'debris', material: 'rock' });
      body.setAngvel({ x: s.bvz[b] / r, y: 0, z: -s.bvx[b] / r }, true);
      P.body = body;
      P.slide = s;
      P.b = b;
      P.age = 0;
      s.bphys[b] = this.phys.indexOf(P);
      return true;
    } catch (err) {
      reportError('[slides] physical boulder failed', err);
      return false;
    }
  }

  /** keep = the boulder stays drawn where it came to rest (frozen block). */
  private removePhys(P: PhysRock, keep: boolean): void {
    const s = P.slide;
    const b = P.body;
    if (s && s.state !== 'idle' && P.b < s.nb && s.bphys[P.b] >= 0) {
      if (keep && b && b.isValid()) {
        const off = this.ctx.origin.offset;
        const t = b.translation(_bt);
        const q = b.rotation(_tq);
        s.bx[P.b] = t.x + off.x;
        s.by[P.b] = t.y;
        s.bz[P.b] = t.z + off.z;
        const w = Math.max(-1, Math.min(1, q.w));
        const ang = 2 * Math.acos(w);
        const sn = Math.sqrt(1 - w * w) || 1;
        s.bax[P.b] = q.x / sn;
        s.bay[P.b] = q.y / sn;
        s.baz[P.b] = q.z / sn;
        s.bang[P.b] = ang;
        s.bphys[P.b] = -3;
      } else s.bphys[P.b] = -2;
    }
    if (b) {
      try {
        this.ctx.physics.removeBody(b);
      } catch {
        /* already gone */
      }
    }
    P.body = null;
    P.slide = null;
  }

  // ─────────────────────────────── whiteout ───────────────────────────────

  private whiteout(dt: number): void {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    let inside = false;
    let plane = false;
    let px = 0, py = 0, pz = 0;
    if (ctx.game.mode === 'plane' && ctx.planes && !ctx.planes.crashed && ctx.planes.state) {
      const p = ctx.planes.state.position;
      px = p.x + off.x;
      py = p.y;
      pz = p.z + off.z;
      plane = true;
    } else {
      const c = ctx.engine.camera.position;
      px = c.x + off.x;
      py = c.y;
      pz = c.z + off.z;
    }
    for (const s of this.slides) {
      if (s.kind !== 'snow' || (s.state !== 'flow' && !(s.state === 'stopped' && s.sinceStop < 6))) continue;
      if (this.inPowder(s, px, py, pz)) {
        inside = true;
        if (plane && !s.flameDone) {
          s.flameDone = true;
          if (Math.random() < SC.flameout) {
            try {
              ctx.planes.explodeEngine((Math.random() * 2) | 0);
              ctx.events.emit('toast', { text: '❄️ Snow in the intake: an engine flamed out!', ms: 2400 });
            } catch {
              /* no such engine */
            }
          }
        }
      }
    }
    if (inside) this.whiteHold = SC.whiteoutS;
    else this.whiteHold -= dt;
    const target = this.whiteHold > 0 ? 0.9 : 0;
    this.whiteK += (target - this.whiteK) * Math.min(1, dt * (target > this.whiteK ? 6 : 1.4));
    const w = this.white;
    if (w) {
      const k = this.whiteK < 0.01 ? 0 : this.whiteK;
      w.style.display = k > 0 ? 'block' : 'none';
      if (k > 0) w.style.opacity = k.toFixed(3);
    }
  }

  private inPowder(s: Slide, x: number, y: number, z: number): boolean {
    const H = Math.min(150, 30 + s.run * 0.03);
    const R = 30 + s.W * 0.04 + s.run * 0.01;
    const R2 = R * R;
    for (let i = 0; i < NF; i++) {
      const dx = x - s.fx[i], dz = z - s.fz[i];
      if (dx * dx + dz * dz < R2 && y - s.fy[i] < H && y > s.fy[i] - 5) return true;
    }
    // the cloud trails the front by a few seconds
    for (let i = 0; i < NF; i += 3) {
      s.pathAt(s.flowT - 3, i, _a);
      const dx = x - _a.x, dz = z - _a.z;
      if (dx * dx + dz * dz < R2 * 1.4 && y - _a.y < H * 1.2 && y > _a.y - 5) return true;
    }
    return false;
  }

  // ─────────────────────────────── rendering ───────────────────────────────

  private renderBlocks(dt: number): void {
    const mesh = this.blocks;
    const A = this.aRock;
    if (!mesh || !A) return;
    const off = this.ctx.origin.offset;
    const arr = A.array as Float32Array;
    const idt = dt > 1e-5 ? 1 / dt : 0;
    let n = 0;
    for (const s of this.slides) {
      if (s.state === 'idle' || !s.nb) continue;
      const fade = s.state === 'stopped' && s.sinceStop > SC.settleS ? Math.max(0, 1 - (s.sinceStop - SC.settleS) / 4) : 1;
      const snow = s.kind === 'snow';
      for (let b = 0; b < s.nb && n < MAXB; b++) {
        const ph = s.bphys[b];
        if (ph === -2) continue;
        if (ph >= 0) {
          const body = this.phys[ph]?.body;
          if (!body) continue;
          const t = body.translation(_bt);
          const q = body.rotation(_br);
          s.bx[b] = t.x + off.x;
          s.by[b] = t.y;
          s.bz[b] = t.z + off.z;
          _p.set(t.x, t.y, t.z);
          _q.set(q.x, q.y, q.z, q.w);
        } else {
          if (ph === -1) {
            s.pathAt(s.blockTime(b), s.bu[b], _a);
            const vx = (_a.x - s.bx[b]) * idt, vz = (_a.z - s.bz[b]) * idt;
            const sp = Math.sqrt(vx * vx + vz * vz);
            // teleport-sized jumps (pool reuse, first frame) don't count as speed
            if (sp < 200) {
              s.bvx[b] = vx;
              s.bvz[b] = vz;
            }
            const spd = sp < 200 ? sp : 0;
            const r = s.br[b];
            s.bang[b] += (spd * dt) / Math.max(0.4, r);
            let hop = 0;
            if (spd > 1) {
              const before = Math.floor(s.bph[b] / Math.PI);
              s.bph[b] += (spd * dt) / (snow ? 9 + r * 3 : 5 + r * 3);
              const amp = s.bhop[b] * Math.min(1, spd / (snow ? 40 : 28));
              hop = amp * Math.abs(Math.sin(s.bph[b]));
              // a boulder lands: a kick of dust
              if (!snow && Math.floor(s.bph[b] / Math.PI) !== before && amp > 1.5 && Math.random() < 0.25) {
                this.puffs.puff(_a.x - off.x, _a.y + 1, _a.z - off.z, vx * 0.3, rr(2, 4), vz * 0.3, r * 1.2 + 1, rr(1, 2), rr(3, 6), 0.6, 0.25, 0, 0.6, 0.2, 0.2, 1);
              }
            }
            // the slab before release: half sunk in the snow; on the lobe: on top of the deposit
            let sink = s.state === 'crack' ? -s.bsy[b] * 0.55 : 0;
            if (s.blift[b] > 0) {
              const depS = Math.max(0.5, Math.min(SC.depositS, s.tauMax));
              sink += s.blift[b] * Math.max(0, Math.min(1, 1 - (s.restTime(b) - s.blockTime(b)) / depS));
            }
            s.bx[b] = _a.x;
            s.by[b] = _a.y + s.bsy[b] * 0.75 + hop + sink;
            s.bz[b] = _a.z;
          }
          _p.set(s.bx[b] - off.x, s.by[b], s.bz[b] - off.z);
          _ax.set(s.bax[b], s.bay[b], s.baz[b]);
          _q.setFromAxisAngle(_ax, s.bang[b]);
        }
        _s.set(s.bsx[b] * fade, s.bsy[b] * fade, s.bsz[b] * fade);
        if (ph >= 0) {
          const r = Math.max(0.6, Math.min(4, (s.bsx[b] + s.bsy[b] + s.bsz[b]) / 3));
          _s.set(r, r, r);
        }
        _m.compose(_p, _q, _s);
        mesh.setMatrixAt(n, _m);
        const c = b * 3, o = n * 4;
        arr[o] = s.bcol[c];
        arr[o + 1] = s.bcol[c + 1];
        arr[o + 2] = s.bcol[c + 2];
        arr[o + 3] = 0;
        n++;
      }
    }
    mesh.count = n;
    mesh.visible = n > 0;
    if (n > 0) {
      setUpdateRange(mesh.instanceMatrix, n * 16);
      mesh.instanceMatrix.needsUpdate = true;
      setUpdateRange(A, n * 4);
      A.needsUpdate = true;
    }
  }

  private renderCrack(any: boolean): void {
    const mesh = this.crack;
    const geo = this.crackGeo;
    if (!mesh || !geo) return;
    if (!any) {
      mesh.visible = false;
      return;
    }
    const off = this.ctx.origin.offset;
    const P = geo.attributes.position.array as Float32Array;
    const C = geo.attributes.color.array as Float32Array;
    let vis = false;
    for (let si = 0; si < POOL; si++) {
      const s = this.slides[si];
      const base = si * NC * 2;
      let lo = 1, hi = 0, w = 0, alpha = 0;
      if (s.state !== 'idle') {
        if (s.state === 'crack') {
          const ext = s.kind === 'snow' ? (SC.crackSpeed * s.t) / s.W : 1;
          lo = s.u0 - ext;
          hi = s.u0 + ext;
          w = s.kind === 'snow' ? 0.7 + s.W / 400 : 1 + s.depth * 0.3;
          alpha = 0.92;
        } else {
          lo = -1;
          hi = 1;
          const since = s.state === 'flow' ? s.t : 99;
          w = (s.kind === 'snow' ? 0.7 + s.W / 400 : 1 + s.depth * 0.3) + Math.min(1, since / 2) * s.depth * 0.9;
          alpha = s.state === 'stopped' && s.sinceStop > SC.settleS ? Math.max(0, 1 - (s.sinceStop - SC.settleS) / 4) * 0.9 : 0.9;
        }
      }
      const snow = s.kind === 'snow';
      const r = snow ? 0.06 : 0.12, g = snow ? 0.08 : 0.085, b = snow ? 0.12 : 0.06;
      for (let k = 0; k < NC; k++) {
        const u = k / (NC - 1) - 0.5;
        const v0 = (base + k * 2) * 3, v1 = v0 + 3;
        const c0 = (base + k * 2) * 4, c1 = c0 + 4;
        if (alpha <= 0 || u < lo - 0.02 || u > hi + 0.02) {
          P[v0] = P[v0 + 1] = P[v0 + 2] = 0;
          P[v1] = P[v1 + 1] = P[v1 + 2] = 0;
          C[c0 + 3] = C[c1 + 3] = 0;
          continue;
        }
        vis = true;
        // soft running tips
        const tipA = Math.min(1, Math.min(u - lo, hi - u) * 40 + 0.15);
        const x = s.cx[k] - off.x, z = s.cz[k] - off.z, y = s.cy[k] + 0.7;
        const jig = Math.sin(k * 2.7 + s.id) * w * 0.25;
        P[v0] = x - s.dx * (w * 0.25 + jig);
        P[v0 + 1] = y + w * 0.12;
        P[v0 + 2] = z - s.dz * (w * 0.25 + jig);
        P[v1] = x + s.dx * (w * 0.75 - jig);
        P[v1 + 1] = y - w * 0.45;
        P[v1 + 2] = z + s.dz * (w * 0.75 - jig);
        C[c0] = C[c1] = r;
        C[c0 + 1] = C[c1 + 1] = g;
        C[c0 + 2] = C[c1 + 2] = b;
        C[c0 + 3] = alpha * tipA;
        C[c1 + 3] = alpha * tipA * 0.85;
      }
    }
    mesh.visible = vis;
    if (vis) {
      geo.attributes.position.needsUpdate = true;
      geo.attributes.color.needsUpdate = true;
    }
  }

  private renderDome(dt: number): void {
    const d = this.dome;
    if (!d) return;
    const o = this.ctx.vehicle.object;
    if (!this.buried || !o) {
      this.domeK = Math.max(0, this.domeK - dt * 3);
      if (this.domeK <= 0) {
        d.visible = false;
        return;
      }
    } else this.domeK = Math.min(1, this.domeK + dt * 2);
    if (!o) {
      d.visible = false;
      return;
    }
    const dig = this.buried ? Math.min(1, this.digT / SC.digS) : 1;
    const k = this.domeK * (1 - 0.65 * dig);
    d.visible = k > 0.01;
    d.position.set(o.position.x, o.position.y - 0.9, o.position.z);
    d.quaternion.copy(o.quaternion);
    d.scale.set(1.9 * k + 0.01, 2.3 * k + 0.01, 3.4 * k + 0.01);
    // spray while digging
    if (this.buried && (this.ctx.input.state.throttle > 0.3 || this.ctx.input.state.brake > 0.3) && Math.random() < dt * 14) {
      const snow = this.buriedKind === 'snow';
      this.puffs.puff(o.position.x + rr(-2, 2), o.position.y + 1, o.position.z + rr(-2, 2), rr(-4, 4), rr(3, 7), rr(-4, 4), rr(1.2, 2.2), 1, rr(2, 4), 0.75, snow ? 0 : 0.25, 0, 0.8, 0.1, 0.2, snow ? 0 : 1);
    }
  }

  // ─────────────────────────────── helpers ───────────────────────────────

  /** The player's ABSOLUTE position (car, plane, on foot / hero), or null. */
  playerAbs(out: THREE.Vector3): THREE.Vector3 | null {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    try {
      if (ctx.game.mode === 'car' && ctx.vehicle.active) out.copy(ctx.vehicle.state.position);
      else if (ctx.game.mode === 'plane' && ctx.planes?.state) out.copy(ctx.planes.state.position);
      else {
        const a = ctx.control?.active as unknown as { focus?: THREE.Vector3 } | undefined;
        if (a?.focus) out.copy(a.focus);
        else out.copy(ctx.engine.camera.position);
      }
      out.x += off.x;
      out.z += off.z;
      return out;
    } catch {
      return null;
    }
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs.length = 0;
    this.stopAll();
    if (this.slowT > 0) this.ctx.game.holdTimeScale('slides', null);
    this.ctx.tasks.cancel('slides');
    this.tryGen++;
    this.faceAt = null;
    this.puffs.dispose();
    for (const s of this.slides) s.proxy.removeFromParent();
    this.blocks?.removeFromParent();
    this.blockGeo?.dispose();
    this.blockMat?.dispose();
    this.crack?.removeFromParent();
    this.crackGeo?.dispose();
    this.crackMat?.dispose();
    this.dome?.removeFromParent();
    this.dome?.geometry.dispose();
    this.domeMat?.dispose();
    this.white?.remove();
    this.white = null;
  }

  // ─────────────────────────────── TRY IT ───────────────────────────────

  /**
   * Codex TRY IT / `slide try`: find a steep face (snow first) near you, else in the alpine / arctic biome, put you in
   * a car 700 m below it facing up the slope, and release the whole face 6 s later. Sliced search (ctx.tasks).
   */
  tryIt(kind: SlideKind | null): string {
    const ctx = this.ctx;
    const me = this.playerAbs(_p2);
    if (!me) return 'error: no player';
    const gen = ++this.tryGen;
    const centres: { x: number; z: number }[] = [{ x: me.x, z: me.z }];
    for (const b of ['alpine', 'arctic']) {
      try {
        const f = ctx.terrain?.findBiome?.(b, me.x, me.z);
        if (f) centres.push({ x: f.ax, z: f.az });
      } catch {
        /* no biome search */
      }
    }
    let ci = 0, ring = 1, a = 0;
    let best: { x: number; z: number; deg: number; snow: boolean; dx: number; dz: number } | null = null;
    const RING = 220, RINGS = 26;
    ctx.tasks.enqueue('slides', () => {
      if (gen !== this.tryGen) return true;
      // ~32 cheap slope probes per slice
      for (let n = 0; n < 32; n++) {
        const c = centres[ci];
        const rr2 = ring * RING;
        const na = Math.max(8, Math.round((2 * Math.PI * rr2) / 300));
        const ang = (a / na) * Math.PI * 2 + ring * 0.61;
        const x = c.x + Math.cos(ang) * rr2, z = c.z + Math.sin(ang) * rr2;
        slopeQuick(ctx, x, z, _sl, 25);
        const snow = isSnow(ctx, x, z, _sl.h);
        const okKind = kind === null || (kind === 'snow') === snow;
        const need = snow ? SC.snowSlope + 4 : SC.rockSlope + 2;
        if (okKind && _sl.deg >= need) {
          const score = _sl.deg + (snow ? 12 : 0);
          if (!best || score > best.deg + (best.snow ? 12 : 0)) {
            const g = Math.sqrt(_sl.gx * _sl.gx + _sl.gz * _sl.gz) || 1;
            best = { x, z, deg: _sl.deg, snow, dx: -_sl.gx / g, dz: -_sl.gz / g };
          }
        }
        if (++a >= na) {
          a = 0;
          ring++;
          // a good snow face close by: stop looking
          if ((best && best.snow && ring > 6) || ring > RINGS) {
            if (best) break;
            ring = 1;
            ci++;
            if (ci >= centres.length) break;
          }
        }
      }
      const done = (best && ((best.snow && ring > 6) || ring > RINGS)) || ci >= centres.length;
      if (!done) return false;
      if (!best) {
        ctx.events.emit('toast', { text: 'No mountain steep enough was found nearby (try in the alpine peaks)', ms: 2600 });
        return true;
      }
      // the car: 700 m down the fall line, facing up the slope
      const down = 700;
      const x = best.x + best.dx * down, z = best.z + best.dz * down;
      const heading = Math.round(((Math.atan2(-best.dx, best.dz) * 180) / Math.PI + 360) % 360);
      const rep = ctx.commands.exec(`teleport at ${Math.round(x)} ${Math.round(z)} exact heading ${heading}`);
      if (typeof rep === 'string' && rep.startsWith('error')) {
        ctx.events.emit('toast', { text: `Slide try: ${rep}`, ms: 2400 });
        return true;
      }
      // the whole face lets go 6 s later (after the teleport fade)
      this.faceAt = { t: this.time + 6, x: best.x, z: best.z, k: kind ?? (best.snow ? 'snow' : 'rock') };
      ctx.events.emit('toast', { text: `${best.snow ? '🏔️' : '🪨'} A ${Math.round(best.deg)}° ${best.snow ? 'snow' : 'rock'} face is above you. It lets go in 6 s: turn around and FLOOR IT`, ms: 4200 });
      return true;
    });
    return `searching for a steep face (${centres.length} areas)… you'll be put in a car below it, release in 6 s`;
  }

  private faceAt: { t: number; x: number; z: number; k: SlideKind | null } | null = null;

  /** The TRY IT face release, once its time has come (update()). */
  private checkFace(): void {
    const f = this.faceAt;
    if (!f || this.time < f.t) return;
    this.faceAt = null;
    this.face(f.x, f.z, f.k, 'try');
  }
}
