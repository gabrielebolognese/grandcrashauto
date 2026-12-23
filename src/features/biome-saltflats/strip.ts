import * as THREE from 'three';
import { CONFIG } from '../../config';
import { len2 } from '../../core/math';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { newInfo, sampleTerrain } from '../../terrain/gen/height';
import { STRIP, stripsNear, type Strip } from '../../terrain/gen/saltflats';
import { addTerrainFar } from '../../terrain/material';
import { G as CG, RAPIER as RP, groups } from '../../core/Physics';
import type RAPIER from '@dimforge/rapier3d-compat';
import { CFG } from './config';

/**
 * B11 · The Speed Strip: 28 km of dead-straight ten-lane asphalt on the mirror (20 km timed + 4 km runoff each end),
 * gantries every km with split-flap speed boards (km 0 = START, km 20 = FINISH), checkered start / finish lines, a HUD
 * readout "🏁 STRIP · KM 7 · 312 km/h" and a 20 km run clock (best time saved). One strip per salt-flat site
 * (gen/saltflats.ts: pose ABSOLUTE, pure); the nearest one within 40 km is built (sliced heights, 3 draws: road,
 * gantries, digits). Root = a top-level scene object at the strip centre (core shifts it with the floating origin).
 */

const GLYPHS = '0123456789 K-';
const G_BLANK = 10;
const G_K = 11;
const G_DASH = 12;
const DIGITS_PER_FACE = 3;
const GATES = Math.round((2 * STRIP.timedHalf) / STRIP.gateEvery) + 1; // 21: km 0 … km 20
const POST_X = STRIP.halfW + 1.6;
const BEAM_Y = 8.6;
const BOARD_Y = 6.7;
const DIGIT_W = 1.5;
const DIGIT_H = 2.1;
const ROW_STEP = 100;

const _m = new THREE.Matrix4();
const _uv = { u: 0, v: 0 };
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _p = new THREE.Vector3();
const _c = new THREE.Color();
const _g = new THREE.Matrix4();
const _l = new THREE.Matrix4();
const _w = new THREE.Vector3();
const _wq = new THREE.Quaternion();
const UP = new THREE.Vector3(0, 1, 0);
const MAX_FALL = Math.PI / 2 - 0.035;

/** Per-face digit state: shown glyph, wanted glyph, flip phase (0 = settled, > 0 running). */
interface Face {
  shown: Uint8Array;
  want: Uint8Array;
  phase: Float32Array;
}

export interface StripRun {
  /** +1 = driving km 0 → km 20, −1 = the other way */
  dir: number;
  /** game seconds since the first gate */
  t: number;
  /** gates passed in this run */
  gates: number;
  lastKm: number;
  lastKmh: number;
}

export class SpeedStrip {
  readonly root = new THREE.Group();
  strip: Strip | null = null;
  private building: Strip | null = null;
  private road: THREE.Mesh | null = null;
  private gates: THREE.InstancedMesh | null = null;
  private digits: THREE.InstancedMesh | null = null;
  private glyphAttr: THREE.InstancedBufferAttribute | null = null;
  private readonly roadMat: THREE.MeshStandardMaterial;
  private readonly gateMat: THREE.MeshStandardMaterial;
  private readonly digitMat: THREE.MeshBasicMaterial;
  private readonly atlas: THREE.CanvasTexture;
  private readonly gateGeo: THREE.BufferGeometry;
  private readonly digitGeo: THREE.PlaneGeometry;
  private heights: Float32Array | null = null;
  private faces: Face[] = [];
  private holdT = new Float32Array(GATES);
  /** gate falls: angle (rad, 0 standing), angular speed, direction (+1 = toward +u), phase −1 standing / 0 falling / 1 down */
  private readonly fallA = new Float32Array(GATES);
  private readonly fallW = new Float32Array(GATES);
  private readonly fallDir = new Int8Array(GATES).fill(1);
  private readonly fallSt = new Int8Array(GATES).fill(-1);
  private readonly bodies: (RAPIER.RigidBody | null)[] = new Array(GATES).fill(null);
  private readonly bodyFallen = new Uint8Array(GATES);
  private colT = 0;
  private gatesDirty = false;
  /** gantries knocked down this session */
  felled = 0;
  private readonly unsub: (() => void)[] = [];
  private refreshT = 0;
  private readonly list: Strip[] = [];
  private readonly info = newInfo();
  /** the focus' last along / across position on the strip (u, v in m; NaN = off) */
  private lastU = NaN;
  run: StripRun | null = null;
  /** last finished run */
  last: { dir: number; time: number; avgKmh: number; topKmh: number } | null = null;
  best = 0;
  topKmh = 0;
  /** HUD readout (fades) */
  private hud: HTMLDivElement | null = null;
  private hudT = 0;
  private hudText = '';
  onBest: ((time: number) => void) | null = null;

  constructor(private ctx: GameContext) {
    this.root.name = 'saltflats.strip';
    this.root.userData.owner = 'saltflats';
    this.root.visible = false;
    this.roadMat = roadMaterial(ctx);
    this.gateMat = gateMaterial();
    this.atlas = glyphAtlas();
    this.digitMat = digitMaterial(this.atlas);
    this.gateGeo = gantryGeometry();
    this.digitGeo = new THREE.PlaneGeometry(DIGIT_W, DIGIT_H);
    ctx.engine.scene.add(this.root);
    // gantries topple: rammed posts (impacts on their colliders) and blasts reaching them
    this.unsub.push(
      ctx.events.on('impact', (e) => {
        const d = e.other?.data as { saltGate?: number } | undefined;
        if (!d || typeof d.saltGate !== 'number' || !(e.speed > 13)) return;
        const o = ctx.origin.offset;
        const uv = this.uv(e.position.x + o.x, e.position.z + o.z, _uv);
        this.topple(d.saltGate, uv && uv.u > gateU(d.saltGate) ? -1 : 1, Math.min(1.2, e.speed / 40));
      }),
      ctx.events.on('damage.hit', (e) => {
        const i = e.input;
        if (!this.strip || !i || !(i.radius >= 6)) return;
        if (i.kind !== 'explosion' && i.kind !== 'impact' && i.kind !== 'beam') return;
        const o = ctx.origin.offset;
        const uv = this.uv(i.position.x + o.x, i.position.z + o.z, _uv);
        if (!uv || Math.abs(uv.v) > POST_X + i.radius) return;
        const k = Math.round((uv.u + STRIP.timedHalf) / STRIP.gateEvery);
        if (k < 0 || k >= GATES) return;
        const du = gateU(k) - uv.u;
        if (Math.abs(du) > i.radius + 1.5 || i.position.y - this.heightAt(gateU(k)) > BEAM_Y + i.radius) return;
        this.topple(k, du >= 0 ? 1 : -1, 1 + i.radius / 30);
      }),
      ctx.events.on('damage.restored', (e) => !e.near && this.standAll()), // T1 hook (HEALTH-1207-b): a partial restore (one chain site) is not ours
    );
    warmMaterials(ctx, [
      { material: this.roadMat },
      { material: this.gateMat, instanced: 'color', shadow: true, geometry: this.gateGeo },
      { material: this.digitMat, instanced: true },
    ]);
  }

  // ─────────────────────────────── finding / building ───────────────────────────────

  /** Nearest strip to an ABSOLUTE point (within `maxD` m of its centre line), null = none. */
  nearest(ax: number, az: number, maxD = 40000): Strip | null {
    stripsNear(ax, az, CONFIG.game.seed, this.list);
    let best: Strip | null = null;
    let bd = maxD;
    for (const s of this.list) {
      const d = distToStrip(s, ax, az);
      if (d < bd) {
        bd = d;
        best = s;
      }
    }
    return best;
  }

  /** Every ~2 s: keep the nearest strip built (near = the flats are around). */
  refresh(dt: number, near: boolean, ax: number, az: number): void {
    this.refreshT -= dt;
    if (this.refreshT > 0) return;
    this.refreshT = 2;
    const s = near ? this.nearest(ax, az) : this.strip && distToStrip(this.strip, ax, az) < 45000 ? this.strip : null;
    if (s && (!this.strip || this.strip.id !== s.id) && (!this.building || this.building.id !== s.id)) this.build(s);
    if (!s && this.strip && !near) this.clear();
  }

  /** Build `s` now-ish (heights sliced through ctx.tasks, then the meshes). */
  build(s: Strip): void {
    const ctx = this.ctx;
    ctx.tasks.cancel('saltflats.strip');
    this.building = s;
    const rows = Math.round((2 * STRIP.half) / ROW_STEP) + 1;
    const h = new Float32Array(rows);
    let i = 0;
    const seed = CONFIG.game.seed;
    ctx.tasks.enqueue('saltflats.strip', () => {
      const t0 = performance.now();
      while (i < rows && performance.now() - t0 < 1.5) {
        const u = -STRIP.half + i * ROW_STEP;
        h[i] = sampleTerrain(s.cx + s.ux * u, s.cz + s.uz * u, this.info, seed);
        i++;
      }
      if (i < rows) return false;
      if (this.building !== s) return true;
      this.building = null;
      this.finish(s, h);
      return true;
    });
  }

  private finish(s: Strip, h: Float32Array): void {
    this.clear();
    this.strip = s;
    this.heights = h;
    this.road = new THREE.Mesh(roadGeometry(h), this.roadMat);
    this.road.name = 'saltflats.road';
    this.road.receiveShadow = true;
    this.road.frustumCulled = false; // 28 km long: its bounds are always on screen anyway (and the far squash moves it)
    this.root.add(this.road);
    // gantries (one instanced draw) + their split-flap digits (one instanced draw)
    const g = new THREE.InstancedMesh(this.gateGeo, this.gateMat, GATES);
    g.name = 'saltflats.gates';
    g.castShadow = true;
    g.receiveShadow = true;
    g.frustumCulled = false;
    for (let k = 0; k < GATES; k++) {
      g.setMatrixAt(k, this.gateMatrix(k, _m));
      _c.set(k === 0 ? 0x7ee08a : k === GATES - 1 ? 0xffd27a : 0xffffff);
      g.setColorAt(k, _c);
    }
    g.instanceMatrix.needsUpdate = true;
    if (g.instanceColor) g.instanceColor.needsUpdate = true;
    this.gates = g;
    this.root.add(g);
    const n = GATES * 2 * DIGITS_PER_FACE;
    const d = new THREE.InstancedMesh(this.digitGeo, this.digitMat, n);
    d.name = 'saltflats.digits';
    d.frustumCulled = false;
    const ga = new THREE.InstancedBufferAttribute(new Float32Array(n), 1);
    ga.setUsage(THREE.DynamicDrawUsage);
    d.geometry = this.digitGeo.clone();
    d.geometry.setAttribute('aGlyph', ga);
    this.glyphAttr = ga;
    this.digits = d;
    this.root.add(d);
    this.faces = [];
    for (let f = 0; f < GATES * 2; f++) {
      const face: Face = { shown: new Uint8Array(DIGITS_PER_FACE), want: new Uint8Array(DIGITS_PER_FACE), phase: new Float32Array(DIGITS_PER_FACE) };
      this.faces.push(face);
      kmGlyphs(f >> 1, face.want);
      face.shown.set(face.want);
    }
    this.holdT.fill(0);
    this.fallA.fill(0);
    this.fallW.fill(0);
    this.fallSt.fill(-1);
    this.writeDigits();
    this.place();
    this.root.visible = true;
    this.lastU = NaN;
  }

  /** Drop the built strip (meshes; materials / atlas stay for the next one). */
  clear(): void {
    if (this.road) {
      this.road.geometry.dispose();
      this.road.removeFromParent();
      this.road = null;
    }
    if (this.gates) {
      this.gates.removeFromParent();
      this.gates.dispose();
      this.gates = null;
    }
    if (this.digits) {
      this.digits.geometry.dispose();
      this.digits.removeFromParent();
      this.digits.dispose();
      this.digits = null;
    }
    this.glyphAttr = null;
    for (let k = 0; k < GATES; k++) this.dropBody(k);
    this.strip = null;
    this.heights = null;
    this.root.visible = false;
    this.run = null;
    this.lastU = NaN;
  }

  /** Root at the strip centre (LOCAL), facing along it. Call after builds and origin shifts (core moves it too). */
  place(): void {
    const s = this.strip;
    if (!s) return;
    const o = this.ctx.origin.offset;
    this.root.position.set(s.cx - o.x, 0, s.cz - o.z);
    this.root.quaternion.setFromAxisAngle(UP, Math.atan2(s.ux, s.uz));
    this.root.updateMatrixWorld(true);
  }

  /** Ground height under the strip at `u` (m along from the centre). */
  heightAt(u: number): number {
    const h = this.heights;
    if (!h) return this.strip?.level ?? 0;
    const f = (u + STRIP.half) / ROW_STEP;
    const i = Math.max(0, Math.min(h.length - 2, Math.floor(f)));
    const t = Math.max(0, Math.min(1, f - i));
    return h[i] + (h[i + 1] - h[i]) * t;
  }

  /** ABSOLUTE pose of the start gate approach: 150 m before the km 0 line, middle right-hand lane, facing down it. */
  startPose(s: Strip, back = 150): { x: number; z: number; heading: number; yaw: number } {
    const u = -STRIP.timedHalf - back;
    const v = STRIP.median / 2 + 2.5 * STRIP.laneW; // right of the centre line
    // right = (−cos yaw, sin yaw) with forward (sin yaw, cos yaw) = (ux, uz) → right = (−uz, ux)
    const x = s.cx + s.ux * u - s.uz * v;
    const z = s.cz + s.uz * u + s.ux * v;
    return { x, z, heading: headingOf(s.ux, s.uz), yaw: Math.atan2(s.ux, s.uz) };
  }

  /** (u, v) of an ABSOLUTE point on the active strip (v > 0 = right of the centre line when driving +u). */
  uv(ax: number, az: number, out: { u: number; v: number }): { u: number; v: number } | null {
    const s = this.strip;
    if (!s) return null;
    const dx = ax - s.cx;
    const dz = az - s.cz;
    out.u = dx * s.ux + dz * s.uz;
    out.v = -dx * s.uz + dz * s.ux;
    return out;
  }

  // ─────────────────────────────── timing ───────────────────────────────

  /** Per frame (game dt): gate crossings of the focus, the run clock, the boards, the HUD. */
  update(dt: number, fx: number, fz: number, speed: number): void {
    const s = this.strip;
    if (!s || !this.digits) return;
    const dx = fx - s.cx;
    const dz = fz - s.cz;
    const u = dx * s.ux + dz * s.uz;
    const v = -dx * s.uz + dz * s.ux;
    const on = Math.abs(v) < STRIP.halfW + 25 && Math.abs(u) < STRIP.half + 200;
    const lu = this.lastU;
    if (this.run) this.run.t += dt;
    if (on && lu === lu && dt > 0 && Math.abs(u - lu) < 400) {
      const vel = (u - lu) / dt; // m/s along the strip (game time)
      for (let k = 0; k < GATES; k++) {
        const g = gateU(k);
        if ((lu - g) * (u - g) > 0 || lu === g) continue;
        this.passGate(k, vel, speed);
      }
    }
    this.lastU = on ? u : NaN;
    if (!on && this.run && this.run.t > 5) this.run = null;
    // falling gantries
    let dirty = this.falls(dt);
    this.colT -= dt;
    if (this.colT <= 0) {
      this.colT = 0.25;
      this.colliders(fx, fz);
    }
    // boards: flip back to the km number after a while; flip animation
    const hold = CFG.strip.boardHold;
    for (let k = 0; k < GATES; k++) {
      if (this.holdT[k] > 0) {
        this.holdT[k] -= dt;
        if (this.holdT[k] <= 0) {
          kmGlyphs(k, this.faces[k * 2].want);
          kmGlyphs(k, this.faces[k * 2 + 1].want);
        }
      }
    }
    for (let f = 0; f < this.faces.length; f++) if (this.flip(this.faces[f], dt)) dirty = true;
    if (dirty) this.writeDigits();
    // HUD
    if (this.hudT > 0) {
      this.hudT -= this.ctx.engine.realDt;
      this.showHud(this.hudT > 0 ? this.hudText : '');
    }
  }

  private passGate(k: number, vel: number, speed: number): void {
    const kmh = Math.round(Math.min(999, Math.max(Math.abs(vel), Math.abs(speed)) * 3.6));
    if (kmh < 5) return;
    const dir = vel >= 0 ? 1 : -1;
    const km = dir > 0 ? k : GATES - 1 - k;
    // the board flips to your speed (both faces), holds, flips back
    speedGlyphs(kmh, this.faces[k * 2].want);
    speedGlyphs(kmh, this.faces[k * 2 + 1].want);
    this.holdT[k] = CFG.strip.boardHold;
    if (kmh > this.topKmh) this.topKmh = kmh;
    // the run: starts at the first gate of either end, finishes at the other end
    const startGate = dir > 0 ? 0 : GATES - 1;
    if (k === startGate) this.run = { dir, t: 0, gates: 1, lastKm: 0, lastKmh: kmh };
    else if (this.run && this.run.dir === dir) {
      this.run.gates++;
      this.run.lastKm = km;
      this.run.lastKmh = kmh;
    }
    let line = `🏁 STRIP · KM ${km} · ${kmh} km/h`;
    const r = this.run;
    if (r && r.dir === dir && km === GATES - 1 && r.gates >= GATES - 2) {
      const avg = Math.round((((GATES - 1) * STRIP.gateEvery) / Math.max(0.001, r.t)) * 3.6);
      const isBest = !this.best || r.t < this.best;
      this.last = { dir, time: r.t, avgKmh: avg, topKmh: this.topKmh };
      if (isBest) {
        this.best = r.t;
        this.onBest?.(r.t);
      }
      line = `🏁 FINISH · 20 km in ${clock(r.t)} · avg ${avg} km/h${isBest ? ' · NEW BEST' : ` · best ${clock(this.best)}`}`;
      this.run = null;
      this.ctx.events.emit('toast', { text: line, ms: 4000 });
    } else if (r && r.dir === dir && km > 0) line += ` · ${clock(r.t)}`;
    this.ctx.events.emit('saltflats.gate', { km, kmh, dir });
    this.hudText = line;
    this.hudT = 5;
  }

  /** Advance a face's split-flap digits (each digit flips through the glyphs in order, staggered). */
  private flip(face: Face, dt: number): boolean {
    let changed = false;
    for (let i = 0; i < DIGITS_PER_FACE; i++) {
      if (face.shown[i] === face.want[i] && face.phase[i] === 0) continue;
      face.phase[i] += dt * 22;
      if (face.phase[i] >= 1) {
        face.phase[i] = 0;
        // step one glyph forward (the real split-flap order), skipping ahead when far
        const cur = face.shown[i];
        face.shown[i] = cur === face.want[i] ? cur : (cur + 1) % GLYPHS.length;
      }
      changed = true;
    }
    return changed;
  }

  /** Instance matrices + glyphs of every digit (only within ~850 m: the far squash isn't applied to the boards). */
  private writeDigits(): void {
    const d = this.digits;
    const ga = this.glyphAttr;
    if (!d || !ga) return;
    const arr = ga.array as Float32Array;
    let n = 0;
    for (let k = 0; k < GATES; k++) {
      this.gateMatrix(k, _g);
      for (let side = 0; side < 2; side++) {
        const face = this.faces[k * 2 + side];
        // side 0 faces −u (seen by drivers going +u), side 1 faces +u (gate-local, then the gate's own transform)
        const zf = side === 0 ? -0.32 : 0.32;
        _q.setFromAxisAngle(UP, side === 0 ? Math.PI : 0);
        for (let i = 0; i < DIGITS_PER_FACE; i++) {
          const ph = face.phase[i];
          const sy = ph > 0 ? Math.abs(Math.cos(ph * Math.PI)) : 1;
          const xi = (i - 1) * (DIGIT_W + 0.25) * (side === 0 ? -1 : 1);
          _p.set(xi, BOARD_Y, zf);
          _s.set(1, Math.max(0.02, sy), 1);
          _l.compose(_p, _q, _s);
          _m.multiplyMatrices(_g, _l);
          d.setMatrixAt(n, _m);
          const sh = face.shown[i];
          arr[n] = ph > 0.5 && sh !== face.want[i] ? (sh + 1) % GLYPHS.length : sh;
          n++;
        }
      }
    }
    d.count = n;
    d.instanceMatrix.needsUpdate = true;
    ga.needsUpdate = true;
  }

  /** Gate k's transform in strip-root space: its foot at (0, h, u), tipped about the cross-road axis when falling. */
  private gateMatrix(k: number, out: THREE.Matrix4): THREE.Matrix4 {
    const u = gateU(k);
    out.makeRotationX(this.fallA[k] * this.fallDir[k]);
    out.setPosition(0, this.heightAt(u), u);
    return out;
  }

  /** Knock gantry k over toward ±u (`push` scales the first swing). */
  topple(k: number, dir: number, push = 1): void {
    if (k < 0 || k >= GATES || this.fallSt[k] !== -1 || !this.gates) return;
    this.fallSt[k] = 0;
    this.fallDir[k] = dir >= 0 ? 1 : -1;
    this.fallW[k] = 0.25 * push;
    this.fallA[k] = 0.01;
    this.felled++;
    this.dropBody(k);
    this.holdT[k] = 0;
  }

  /** Every standing again (world restore). */
  standAll(): void {
    this.fallA.fill(0);
    this.fallW.fill(0);
    this.fallSt.fill(-1);
    for (let k = 0; k < GATES; k++) this.dropBody(k);
    this.gatesDirty = true;
  }

  /** Advance falling gantries; returns true when the digits must be rewritten. */
  private falls(dt: number): boolean {
    const g = this.gates;
    if (!g) return false;
    let any = this.gatesDirty;
    this.gatesDirty = false;
    for (let k = 0; k < GATES; k++) {
      if (this.fallSt[k] !== 0) continue;
      any = true;
      const a = this.fallA[k];
      this.fallW[k] += (0.5 + 2.6 * Math.sin(a)) * dt;
      this.fallA[k] = Math.min(MAX_FALL, a + this.fallW[k] * dt);
      if (this.fallA[k] >= MAX_FALL) {
        this.fallSt[k] = 1;
        this.landed(k);
      }
    }
    if (!any) return false;
    for (let k = 0; k < GATES; k++) g.setMatrixAt(k, this.gateMatrix(k, _m));
    g.instanceMatrix.needsUpdate = true;
    return true;
  }

  /** A gantry hit the salt: dust along the beam, a thump near you, its fallen collider follows. */
  private landed(k: number): void {
    const ctx = this.ctx;
    const u = gateU(k);
    const h = this.heightAt(u);
    const z = u + this.fallDir[k] * BEAM_Y;
    for (let i = -3; i <= 3; i++) {
      _p.set((i / 3) * POST_X, h + 0.6, z);
      this.root.localToWorld(_p);
      try {
        ctx.fx.dust(_p, 2.2, 0xf4f2ee);
      } catch {
        /* fx busy */
      }
    }
    _p.set(0, h, z);
    this.root.localToWorld(_p);
    const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
    const d = len2(f.x - _p.x, f.z - _p.z);
    if (d < 250) ctx.cameraRig.shake(0.35 * (1 - d / 250), 0.6);
  }

  /** Fixed colliders for the gantries within 600 m (standing: posts + beam + board; fallen: lying on the salt). */
  private colliders(fx: number, fz: number): void {
    const s = this.strip;
    if (!s) return;
    const ctx = this.ctx;
    const dx = fx - s.cx;
    const dz = fz - s.cz;
    const fu = dx * s.ux + dz * s.uz;
    const fv = -dx * s.uz + dz * s.ux;
    for (let k = 0; k < GATES; k++) {
      const st = this.fallSt[k];
      const want = st !== 0 && Math.abs(gateU(k) - fu) < 600 && Math.abs(fv) < 600;
      if (!want) {
        this.dropBody(k);
        continue;
      }
      const fallen = st === 1 ? 1 : 0;
      if (this.bodies[k] && this.bodyFallen[k] === fallen) continue;
      this.dropBody(k);
      const u = gateU(k);
      const h = this.heightAt(u);
      _w.set(0, h, u);
      this.root.localToWorld(_w);
      this.root.getWorldQuaternion(_wq);
      const w = ctx.physics.world;
      const b = w.createRigidBody(RP.RigidBodyDesc.fixed().setTranslation(_w.x, _w.y, _w.z).setRotation({ x: _wq.x, y: _wq.y, z: _wq.z, w: _wq.w }));
      const add = (hx: number, hy: number, hz: number, x: number, y: number, z: number) => {
        const c = w.createCollider(RP.ColliderDesc.cuboid(hx, hy, hz).setTranslation(x, y, z).setCollisionGroups(groups(CG.WORLD, CG.ALL)), b);
        ctx.physics.tag(c, { kind: 'building', material: 'metal', data: { saltGate: k } });
      };
      if (!fallen) {
        add(0.45, (BEAM_Y + 0.6) / 2, 0.45, -POST_X, (BEAM_Y + 0.6) / 2, 0);
        add(0.45, (BEAM_Y + 0.6) / 2, 0.45, POST_X, (BEAM_Y + 0.6) / 2, 0);
        add(POST_X + 0.45, 0.55, 0.35, 0, BEAM_Y + 0.4, 0);
        add(3.1, 1.45, 0.25, 0, BOARD_Y, 0);
      } else {
        const dir = this.fallDir[k];
        add(POST_X + 0.45, 0.5, 0.45, 0, 0.5, dir * (BEAM_Y + 0.4));
        add(0.45, 0.45, BEAM_Y / 2, -POST_X, 0.45, (dir * BEAM_Y) / 2);
        add(0.45, 0.45, BEAM_Y / 2, POST_X, 0.45, (dir * BEAM_Y) / 2);
        add(3.1, 0.25, 1.45, 0, 0.25, dir * BOARD_Y);
      }
      this.bodies[k] = b;
      this.bodyFallen[k] = fallen;
    }
  }

  private dropBody(k: number): void {
    const b = this.bodies[k];
    if (!b) return;
    try {
      this.ctx.physics.world.removeRigidBody(b);
    } catch {
      /* gone */
    }
    this.bodies[k] = null;
  }

  private showHud(text: string): void {
    if (!text) {
      if (this.hud) this.hud.style.opacity = '0';
      return;
    }
    if (!this.hud) {
      const el = document.createElement('div');
      el.className = 'fade-cine';
      el.style.cssText =
        'position:fixed;left:50%;top:64px;transform:translateX(-50%);padding:6px 16px;border-radius:10px;font:700 18px/1.2 system-ui,sans-serif;letter-spacing:.06em;color:#fff8ec;background:rgba(20,22,30,.62);text-shadow:0 1px 3px rgba(0,0,0,.6);pointer-events:none;z-index:20;transition:opacity .4s;white-space:nowrap';
      document.body.appendChild(el);
      this.hud = el;
    }
    if (this.hud.textContent !== text) this.hud.textContent = text;
    this.hud.style.opacity = '1';
  }

  /** The HUD fades when the world isn't simulating (menus). */
  hideHud(): void {
    this.hudT = 0;
    this.showHud('');
  }

  dispose(): void {
    for (const u of this.unsub) u();
    this.unsub.length = 0;
    this.ctx.tasks.cancel('saltflats.strip');
    this.clear();
    this.root.removeFromParent();
    this.roadMat.dispose();
    this.gateMat.dispose();
    this.digitMat.dispose();
    this.atlas.dispose();
    this.gateGeo.dispose();
    this.digitGeo.dispose();
    this.hud?.remove();
    this.hud = null;
  }
}

// ─────────────────────────────── helpers ───────────────────────────────

/** u of gate k (km k from the −u end of the timed section). */
export function gateU(k: number): number {
  return -STRIP.timedHalf + k * STRIP.gateEvery;
}

/** Distance from an ABSOLUTE point to a strip's centreline segment. */
export function distToStrip(s: Strip, ax: number, az: number): number {
  const dx = ax - s.cx;
  const dz = az - s.cz;
  let u = dx * s.ux + dz * s.uz;
  u = u < -STRIP.half ? -STRIP.half : u > STRIP.half ? STRIP.half : u;
  return len2(dx - s.ux * u, dz - s.uz * u);
}

export function headingOf(dx: number, dz: number): number {
  return Math.round(((Math.atan2(dx, -dz) * 180) / Math.PI + 360) % 360);
}

export function clock(t: number): string {
  const m = Math.floor(t / 60);
  const s = t - m * 60;
  return `${m}:${s < 10 ? '0' : ''}${s.toFixed(1)}`;
}

function kmGlyphs(k: number, out: Uint8Array): void {
  out[0] = G_K;
  out[1] = k >= 10 ? Math.floor(k / 10) : 0;
  out[2] = k % 10;
}
function speedGlyphs(kmh: number, out: Uint8Array): void {
  const v = Math.max(0, Math.min(999, Math.round(kmh)));
  out[0] = v >= 100 ? Math.floor(v / 100) : G_BLANK;
  out[1] = v >= 10 ? Math.floor(v / 10) % 10 : G_BLANK;
  out[2] = v % 10;
}
void G_DASH;

/** Road ribbon: 2 vertices per 100 m row (local x across, z along; y = sampled ground + 4 cm), aRoad = (x, along). */
function roadGeometry(h: Float32Array): THREE.BufferGeometry {
  const rows = h.length;
  const W = STRIP.halfW;
  const pos = new Float32Array(rows * 2 * 3);
  const nrm = new Float32Array(rows * 2 * 3);
  const road = new Float32Array(rows * 2 * 2);
  for (let i = 0; i < rows; i++) {
    const z = -STRIP.half + i * ROW_STEP;
    const y = h[i] + 0.04;
    for (let s = 0; s < 2; s++) {
      const j = i * 2 + s;
      const x = s === 0 ? -W : W;
      pos[j * 3] = x;
      pos[j * 3 + 1] = y;
      pos[j * 3 + 2] = z;
      nrm[j * 3 + 1] = 1;
      road[j * 2] = x;
      road[j * 2 + 1] = z + STRIP.half;
    }
  }
  const idx = new Uint16Array((rows - 1) * 6);
  for (let i = 0; i < rows - 1; i++) {
    const a = i * 2;
    // +X = left of the driving direction (+Z): counter-clockwise seen from above
    idx.set([a, a + 2, a + 1, a + 1, a + 2, a + 3], i * 6);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
  g.setAttribute('aRoad', new THREE.BufferAttribute(road, 2));
  g.setIndex(new THREE.BufferAttribute(idx, 1));
  g.computeBoundingSphere();
  return g;
}

/** Asphalt with painted lines (procedural from aRoad): edge lines, dashed lanes, double median + chevrons, timing
 *  lines every km, checkered START / FINISH bands, faint rubber streaks. Terrain haze + far squash. */
function roadMaterial(ctx: GameContext): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.82, metalness: 0, fog: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4 });
  mat.name = 'saltflats.road';
  try {
    ctx.env.patchMaterial?.(mat, 'road');
  } catch {
    /* optional */
  }
  const prev = mat.onBeforeCompile;
  const prevKey = mat.customProgramCacheKey;
  const f = (n: number) => n.toFixed(3);
  const med = STRIP.median / 2;
  const lw = STRIP.laneW;
  const edgeX = med + STRIP.lanes * lw;
  const runoff = STRIP.half - STRIP.timedHalf;
  mat.onBeforeCompile = (shader, r) => {
    prev.call(mat, shader, r);
    addTerrainFar(shader);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec2 aRoad;\nvarying vec2 vRoad;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvRoad = aRoad;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec2 vRoad;\nfloat sfBand(float v, float a, float b, float w) { return smoothstep(a - w, a + w, v) * (1.0 - smoothstep(b - w, b + w, v)); }')
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
{
  vec2 rp = vRoad;
  float ax = abs(rp.x);
  float fw = max(fwidth(rp.x), 1e-3) * 0.75;
  float fy = max(fwidth(rp.y), 1e-3);
  float far = smoothstep(0.25, 0.9, fw);
  float line = 0.0;
  // shoulder edge lines (solid)
  line = max(line, sfBand(ax, ${f(edgeX)}, ${f(edgeX + 0.3)}, fw));
  // lane dashes: 4 m every 12 m
  float dash = sfBand(mod(rp.y, 12.0), 0.0, 4.0, fy * 0.75);
  for (int k = 1; k < ${STRIP.lanes}; k++) {
    float x = ${f(med)} + float(k) * ${f(lw)};
    line = max(line, sfBand(ax, x - 0.09, x + 0.09, fw) * dash * (1.0 - far));
  }
  // the median: two solid lines + chevrons between them
  line = max(line, sfBand(ax, ${f(med - 0.32)}, ${f(med - 0.06)}, fw));
  float chev = step(fract((rp.y + ax * 1.6) / 9.0), 0.22) * step(ax, ${f(med - 0.5)});
  line = max(line, chev * 0.85 * (1.0 - far));
  // timed section: a white timing line at every km, checkered START (km 0) / FINISH (km 20) bands 6 m deep
  float g = rp.y - ${f(runoff)};
  if (g > -10.0 && g < ${f(2 * STRIP.timedHalf + 10)}) {
    float gm = mod(g + 500.0, 1000.0) - 500.0;
    line = max(line, sfBand(gm, -0.4, 0.4, fy) * step(ax, ${f(edgeX)}));
    float ends = sfBand(g, 0.0, 6.0, fy) + sfBand(g, ${f(2 * STRIP.timedHalf - 6)}, ${f(2 * STRIP.timedHalf)}, fy);
    if (ends > 0.0) {
      vec2 cq = floor(vec2(rp.x, g) / 1.5);
      float chk = mod(cq.x + cq.y, 2.0);
      line = mix(line, chk, ends * step(ax, ${f(edgeX)}));
    }
  }
  // faint rubber streaks in the lanes, a lighter worn track
  float lane = fract((ax - ${f(med)}) / ${f(lw)});
  float wheel = sfBand(lane, 0.18, 0.34, 0.04) + sfBand(lane, 0.66, 0.82, 0.04);
  float streak = smoothstep(0.55, 0.85, fract(sin(floor(rp.y / 37.0) * 12.9898 + floor(ax / ${f(lw)}) * 78.233) * 43758.5453)) * wheel * (1.0 - far);
  vec3 asphalt = vec3(0.0273, 0.0296, 0.0368) * (1.0 + 0.06 * wheel - 0.35 * streak);
  vec3 paint = vec3(0.94, 0.94, 0.89);
  diffuseColor.rgb = mix(asphalt, paint, clamp(line, 0.0, 1.0) * (1.0 - far * 0.55));
}`,
      );
  };
  mat.customProgramCacheKey = () => {
    let k = '';
    try {
      k = prevKey.call(mat);
    } catch {
      /* default */
    }
    return k + '|saltflats-road-v1';
  };
  return mat;
}

/** Gantry steel: vertex colours (white / red stripes / black board), instance tint (start green, finish gold). */
function gateMaterial(): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.55, metalness: 0.25, fog: false });
  mat.name = 'saltflats.gate';
  mat.onBeforeCompile = (shader) => addTerrainFar(shader);
  mat.customProgramCacheKey = () => 'saltflats-gate-v1';
  return mat;
}

/** Glyph atlas: 13 amber split-flap glyphs on black (with the flap's hinge line). */
function glyphAtlas(): THREE.CanvasTexture {
  const W = 64;
  const H = 96;
  const cv = document.createElement('canvas');
  cv.width = W * GLYPHS.length;
  cv.height = H;
  const g = cv.getContext('2d')!;
  g.fillStyle = '#101012';
  g.fillRect(0, 0, cv.width, H);
  g.font = 'bold 82px system-ui, sans-serif';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  for (let i = 0; i < GLYPHS.length; i++) {
    g.fillStyle = '#1c1c20';
    g.fillRect(i * W + 3, 3, W - 6, H - 6);
    g.fillStyle = '#ffcf5a';
    g.fillText(GLYPHS[i], i * W + W / 2, H / 2 + 4);
    g.fillStyle = '#050506';
    g.fillRect(i * W + 3, H / 2 - 1, W - 6, 2);
  }
  const t = new THREE.CanvasTexture(cv);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  t.name = 'saltflats.glyphs';
  return t;
}

/** Unlit digits picking their glyph from the atlas by the instance attribute aGlyph. */
function digitMaterial(atlas: THREE.Texture): THREE.MeshBasicMaterial {
  const mat = new THREE.MeshBasicMaterial({ map: atlas, fog: false });
  mat.name = 'saltflats.digits';
  const n = GLYPHS.length.toFixed(1);
  mat.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float aGlyph;')
      .replace('#include <uv_vertex>', `#include <uv_vertex>\n#ifdef USE_MAP\nvMapUv = vec2((uv.x + aGlyph) / ${n}, uv.y);\n#endif`);
  };
  mat.customProgramCacheKey = () => 'saltflats-digits-v1';
  return mat;
}

/** One gantry (local: posts at ±POST_X, beam over the road, a black board in the middle, red/white stripes). */
function gantryGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const add = (w: number, h: number, d: number, x: number, y: number, z: number, color: number) => {
    const b = new THREE.BoxGeometry(w, h, d).toNonIndexed();
    b.translate(x, y, z);
    const c = new THREE.Color(color).convertSRGBToLinear();
    const n = b.getAttribute('position').count;
    const col = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      col[i * 3] = c.r;
      col[i * 3 + 1] = c.g;
      col[i * 3 + 2] = c.b;
    }
    b.setAttribute('color', new THREE.BufferAttribute(col, 3));
    b.deleteAttribute('uv');
    parts.push(b);
  };
  for (const sx of [-1, 1]) {
    add(0.9, BEAM_Y + 0.6, 0.9, sx * POST_X, (BEAM_Y + 0.6) / 2, 0, 0xeeeeea);
    for (let k = 0; k < 4; k++) add(0.94, 0.7, 0.94, sx * POST_X, 1.2 + k * 1.9, 0, 0xd84a3a);
    add(1.6, 0.25, 1.6, sx * POST_X, 0.12, 0, 0x8a8a8e);
  }
  add(POST_X * 2 + 0.9, 1.1, 0.7, 0, BEAM_Y + 0.4, 0, 0xeeeeea);
  for (let k = -6; k <= 6; k++) add(1.6, 1.14, 0.74, k * 3.6, BEAM_Y + 0.4, 0, 0xd84a3a);
  // the board (digits sit on both faces at z ±0.32) + its frame
  add((DIGIT_W + 0.25) * 3 + 0.8, DIGIT_H + 0.8, 0.5, 0, BOARD_Y, 0, 0x141416);
  add((DIGIT_W + 0.25) * 3 + 1.0, 0.16, 0.56, 0, BOARD_Y + DIGIT_H / 2 + 0.42, 0, 0xffd27a);
  add((DIGIT_W + 0.25) * 3 + 1.0, 0.16, 0.56, 0, BOARD_Y - DIGIT_H / 2 - 0.42, 0, 0xffd27a);
  add(0.2, BEAM_Y - BOARD_Y - DIGIT_H / 2 + 0.2, 0.2, -2.2, (BOARD_Y + DIGIT_H / 2 + BEAM_Y) / 2, 0, 0x8a8a8e);
  add(0.2, BEAM_Y - BOARD_Y - DIGIT_H / 2 + 0.2, 0.2, 2.2, (BOARD_Y + DIGIT_H / 2 + BEAM_Y) / 2, 0, 0x8a8a8e);
  let total = 0;
  for (const p of parts) total += p.getAttribute('position').count;
  const pos = new Float32Array(total * 3);
  const nrm = new Float32Array(total * 3);
  const col = new Float32Array(total * 3);
  let o = 0;
  for (const p of parts) {
    const n = p.getAttribute('position').count;
    pos.set(p.getAttribute('position').array as Float32Array, o * 3);
    nrm.set(p.getAttribute('normal').array as Float32Array, o * 3);
    col.set(p.getAttribute('color').array as Float32Array, o * 3);
    o += n;
    p.dispose();
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  g.computeBoundingSphere();
  return g;
}
