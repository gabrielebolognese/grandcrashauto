import * as THREE from 'three';
import { CONFIG } from '../config';
import { CamPose, smooth01 } from '../camera/camMath';
import { groundAt, sight } from '../camera/director/Shots';
import { clamp, len3 } from '../core/math';
import { warmMaterials } from '../core/warm';
import type { GameContext } from '../game/contracts';
import { buildSegs, clipAround, NEXT_CYCLE, pickKey, ReplayCam, SEG_LABEL, type Angle, type Seg } from './AutoEdit';
import { S_AIR, S_FOCUS, S_GEN, S_M, S_VEL, S_WHEELS, SUBJ, TRK, cloneData, type Actor, type Tape, type TapeEvent } from './Tracks';

/**
 * F12 · Replay 2.0, the player (T2). Plays a Tape (the live ring or a saved clip) with the simulation frozen (Game
 * freezes while `replay.active`): every recorded actor is posed from its frames (matrixAutoUpdate off, restored on
 * stop), torn-off parts ride on the subject until the moment they came off, things born inside the clip stay hidden
 * until then, the car's wheels steer / bounce / spin as they did, the moments re-fire their effects and sound
 * (`planeExplosion` kind 'secondary' + `replay: true`: every listener that does damage ignores replays) and the fx
 * clock rewinds (Fx.replayClock). The camera follows the auto edit (AutoEdit.ts); slow motion around the key moment;
 * at the end a freeze-frame title card, then a blend back to the live camera (rig override, blendOut).
 */

interface PlayActor {
  a: Actor;
  /** Per logical frame: -1 = the subject block, k = track slot k, -2 = absent. */
  slotAt: Int16Array;
  firstI: number;
  lastI: number;
  /** Pose relative to the subject before it existed (a panel torn off the car), else null. */
  ride: THREE.Matrix4 | null;
  /** Born inside the clip (not from the subject): hidden before its first frame. */
  hideBefore: boolean;
  parentInv: THREE.Matrix4;
  savedAuto: boolean;
  savedVisible: boolean;
  savedMatrix: THREE.Matrix4;
  wheels: Float32Array | null;
  /** The on-foot avatar: one instance of an InstancedMesh (instance 0 carries the pose, not the object). */
  inst: THREE.InstancedMesh | null;
}

export interface CardInfo {
  name: string;
  topKmh: number;
  air: number;
  moment: string;
}

const _ma = new THREE.Matrix4();
const _mb = new THREE.Matrix4();
const _ms = new THREE.Matrix4();
const _pa = new THREE.Vector3();
const _pb = new THREE.Vector3();
const _qa = new THREE.Quaternion();
const _qb = new THREE.Quaternion();
const _sa = new THREE.Vector3();
const _sb = new THREE.Vector3();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);
const TRAIL_N = 96;

const MOMENT_LABEL: Record<string, string> = {
  explosion: 'Explosion', blast: 'Blast', meteorImpact: 'Meteor strike', planeExplosion: 'Plane explosion',
  engineExplode: 'Engine blast', planeImpact: 'Plane crash', impact: 'Impact', bigMoment: 'Big moment', crashLanding: 'Crash landing',
};

export class AutoReplay {
  active = false;
  speed = 1;
  phase: 'play' | 'card' = 'play';
  angle: Angle = 'auto';
  tape: Tape | null = null;
  key: TapeEvent | null = null;
  /** The clip played (recording times). */
  t = 0;
  t0 = 0;
  t1 = 0;
  tK = 0;
  quick = false;
  /** Saved slot index played (-1 = the live ring). */
  savedIdx = -1;
  card: CardInfo | null = null;
  /** Export run: no title card, ends by itself. */
  exporting = false;
  /** Called when a replay ends (by itself or stopped). */
  onEnd: (() => void) | null = null;
  readonly focus = new THREE.Vector3();
  readonly cam = new ReplayCam();
  private segs: Seg[] = [];
  private segI = 0;
  private fi = 0;
  private evIdx = 0;
  private actors: PlayActor[] = [];
  private subjectPA: PlayActor | null = null;
  private cardT = 0;
  private closer = false;
  private glassDone = false;
  private nextPending = -1;
  private camSaved: { fov: number; near: number } | null = null;
  private readonly lastPose = new CamPose();
  private line = new THREE.Vector3(0, 0, 1);
  private subjSize = 4.5;
  // ghost trail (top shot)
  private trail: THREE.Mesh | null = null;
  private trailPos: Float32Array | null = null;
  private trailCol: Float32Array | null = null;
  private trailMat: THREE.MeshBasicMaterial | null = null;

  constructor(private ctx: GameContext) {}

  init(): void {
    this.trailMat = new THREE.MeshBasicMaterial({ color: 0xffffff, vertexColors: true, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide, fog: false });
    warmMaterials(this.ctx, [{ material: this.trailMat }]);
  }

  get camName(): string {
    if (this.phase === 'card') return 'TITLE';
    const s = this.segs[this.segI];
    return s ? SEG_LABEL[s.kind] : '';
  }

  /** Can the live ring be replayed (a moment worth it)? */
  can(tape: Tape): boolean {
    const k = pickKey(tape);
    return !!k && k.score >= 0.5;
  }

  // ─────────────────────────────── start / stop ───────────────────────────────
  start(tape: Tape, opts: { seconds?: number; at?: THREE.Vector3; angle?: string; avoid?: string; saved?: number } = {}): boolean {
    if (this.active) this.stop(false);
    const key = pickKey(tape, opts.at ?? null);
    if (!key) return false;
    const R = CONFIG.replay;
    this.quick = !!opts.seconds && opts.seconds < 7;
    const lead = this.quick ? 1.2 : R.lead;
    const tail = this.quick ? Math.max(1.5, (opts.seconds ?? 4) - 1.2) : R.tail;
    const [t0, t1] = clipAround(tape, key.t, lead, tail);
    if (t1 - t0 < 1) return false;
    this.tape = tape;
    this.key = key;
    this.tK = key.t;
    this.t0 = t0;
    this.t1 = t1;
    this.savedIdx = opts.saved ?? -1;
    const a = String(opts.angle ?? '');
    this.angle = (NEXT_CYCLE as readonly string[]).includes(a) || a === 'chase' || a === 'ground' || a === 'top' ? (a as Angle) : 'auto';
    this.active = true;
    this.phase = 'play';
    this.card = null;
    document.getElementById('ui-root')?.classList.add('replaying');
    this.prepareActors();
    this.prepareScene();
    this.computeCard();
    const cam = this.ctx.engine.camera;
    this.camSaved = { fov: cam.fov, near: cam.near };
    this.restart();
    return true;
  }

  /** The quick replay's own edit: the ground lens on the hit, then the top (or orbit when top was just used). */
  private quickSegs(): void {
    const g1 = Math.min(this.t1, this.tK + 1.2);
    this.segs.length = 0;
    this.segs.push({ kind: 'ground', from: this.t0, to: g1 });
    if (this.t1 - g1 > 0.5) this.segs.push({ kind: 'top', from: g1, to: this.t1 });
  }

  restart(): void {
    if (!this.active || !this.tape) return;
    this.closer = false;
    this.glassDone = false;
    this.nextPending = -1;
    this.phase = 'play';
    if (this.quick && this.angle === 'auto') this.quickSegs();
    else buildSegs(this.angle, this.t0, this.tK, this.t1, this.segs);
    this.seek(this.t0);
    this.segI = 0;
    this.beginSeg();
  }

  private seek(t: number): void {
    const tape = this.tape!;
    this.t = t;
    this.fi = tape.frameAt(t, 0);
    const ev = tape.events;
    this.evIdx = ev.findIndex((e) => e.t >= t);
    if (this.evIdx < 0) this.evIdx = ev.length;
    this.ctx.fx.replayClock?.(this.fcAt(t), true);
    this.updateScene(0);
  }

  /** NEXT (C / pad CAM / the button): the next angle; in the ground shot a quick double = "Again, but closer". */
  next(): void {
    if (!this.active) return;
    if (this.phase === 'card') {
      this.finish();
      return;
    }
    const seg = this.segs[this.segI];
    if (seg?.kind === 'ground' && !this.closer && this.angle === 'auto') {
      if (this.nextPending >= 0) {
        this.nextPending = -1;
        this.startCloser();
        return;
      }
      this.nextPending = 0.38; // wait for a second tap
      return;
    }
    this.cycleAngle();
  }

  private cycleAngle(): void {
    const i = NEXT_CYCLE.indexOf(this.angle);
    this.setAngle(NEXT_CYCLE[(i + 1) % NEXT_CYCLE.length]);
  }

  setAngle(a: Angle): void {
    this.angle = a;
    this.restart();
  }

  /** "Again, but closer": the impact a third time at 0.1× from 4 m, glass in the foreground. */
  private startCloser(): void {
    const tape = this.tape;
    if (!tape) return;
    this.closer = true;
    this.glassDone = false;
    const from = Math.max(this.t0, this.tK - CONFIG.replay.shotChase);
    const g1 = Math.min(this.t1, this.tK + CONFIG.replay.shotGround);
    this.segs.length = 0;
    this.segs.push({ kind: 'closer', from, to: g1 });
    if (this.t1 - g1 > 0.5) this.segs.push({ kind: 'top', from: g1, to: this.t1 });
    this.seek(from);
    this.segI = 0;
    this.beginSeg();
    this.ctx.events.emit('toast', { text: '🔍 Again, but closer', ms: 1200 });
  }

  /** Stop now (blend = a 0.8 s blend back to the live camera instead of a cut). */
  stop(blend = true): void {
    if (!this.active) return;
    const { ctx } = this;
    const cam = ctx.engine.camera;
    this.lastPose.pos.copy(cam.position);
    this.lastPose.quat.copy(cam.quaternion);
    this.lastPose.fov = cam.fov;
    this.active = false;
    this.speed = 1;
    this.phase = 'play';
    this.card = null;
    document.getElementById('ui-root')?.classList.remove('replaying');
    for (const pa of this.actors) this.restoreActor(pa);
    this.actors = [];
    this.subjectPA = null;
    if (this.trail) this.trail.visible = false;
    ctx.fx.replayClock?.(null);
    if (this.camSaved) {
      cam.fov = this.camSaved.fov;
      cam.near = this.camSaved.near;
      cam.updateProjectionMatrix();
      this.camSaved = null;
    }
    try {
      ctx.cameraRig.snap();
    } catch {
      /* ignore */
    }
    if (blend && ctx.cameraRig.setOverride) {
      // hold the last replay frame for one frame, then the rig blends home from it
      const fin = this.lastPose;
      let n = 0;
      ctx.cameraRig.setOverride(
        {
          owner: 'replay',
          blendIn: 0,
          blendOut: CONFIG.replay.blendBack,
          shake: false,
          cancellable: true,
          pose: (_dt, out) => {
            if (n++ > 0) return false;
            out.pos.copy(fin.pos);
            out.quat.copy(fin.quat);
            out.fov = fin.fov;
            return true;
          },
        },
        CONFIG.replay.blendBack,
      );
    }
    this.exporting = false;
    const cb = this.onEnd;
    this.onEnd = null;
    cb?.();
  }

  private finish(): void {
    this.stop(true);
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  play(realDt: number): void {
    if (!this.active || !this.tape) return;
    const R = CONFIG.replay;
    if (this.nextPending >= 0) {
      this.nextPending -= realDt;
      if (this.nextPending < 0) this.cycleAngle();
      if (!this.active) return;
    }
    if (this.phase === 'card') {
      this.speed = 0;
      this.cardT += realDt;
      if (this.cardT >= R.card) this.finish();
      return;
    }
    // slow motion on the key moment (0.25×, 0.1× closer)
    const S = !this.ctx.game.autoSlowMo ? 1 : this.closer ? R.slowCloser : R.slowAuto; // T4 hook (FR-0015)
    const w0 = this.tK - 0.2, w1 = this.tK + 0.8;
    let sp = 1;
    if (this.t >= w0 && this.t <= w1) sp = S;
    else if (this.t < w0 && this.t > w0 - 0.25) sp = S + (1 - S) * smooth01((w0 - this.t) / 0.25);
    else if (this.t > w1 && this.t < w1 + 0.45) sp = S + (1 - S) * smooth01((this.t - w1) / 0.45);
    this.speed = sp;
    this.t += realDt * sp;
    if (this.t >= this.t1) {
      this.t = this.t1;
      this.updateScene(realDt);
      if (!this.quick && !this.exporting && this.card) {
        this.phase = 'card';
        this.cardT = 0;
        this.speed = 0;
        return;
      }
      this.finish();
      return;
    }
    // next segment
    while (this.segI < this.segs.length - 1 && this.t >= this.segs[this.segI].to) {
      this.segI++;
      this.beginSeg();
    }
    this.updateScene(realDt);
  }

  /** Pose everything at this.t, re-fire the moments, drive the lens. */
  private updateScene(realDt: number): void {
    const tape = this.tape!;
    const { ctx } = this;
    const t = this.t;
    const fi = (this.fi = tape.frameAt(t, this.fi));
    const fj = Math.min(tape.count - 1, fi + 1);
    const ta = tape.time(fi), tb = tape.time(fj);
    const u = tb > ta ? clamp((t - ta) / (tb - ta), 0, 1) : 0;
    const B = tape.buf;
    const oa = tape.off(fi), ob = tape.off(fj);
    // the subject point + velocity (the lenses), the streaming focus
    const sc = this.cam.sc;
    sc.subject.set(B[oa] + (B[ob] - B[oa]) * u, B[oa + 1] + (B[ob + 1] - B[oa + 1]) * u, B[oa + 2] + (B[ob + 2] - B[oa + 2]) * u);
    sc.subjectVel.set(B[oa + S_VEL], B[oa + S_VEL + 1], B[oa + S_VEL + 2]).multiplyScalar(this.speed);
    this.focus.copy(sc.subject);
    sc.sinceImpact = t >= this.tK ? t - this.tK : -1;
    sc.eta = t < this.tK ? this.tK - t : -1;
    // the subject's world matrix this frame (riders use it)
    let subjOk = false;
    if (B[oa + S_GEN] > 0 && B[ob + S_GEN] === B[oa + S_GEN]) {
      lerpMat(B, oa + S_M, ob + S_M, u, _ms);
      subjOk = true;
    } else if (B[oa + S_GEN] > 0) {
      _ms.fromArray(B, oa + S_M);
      subjOk = true;
    }
    for (const pa of this.actors) this.poseActor(pa, fi, fj, u, subjOk);
    // the car's wheels
    const spa = this.subjectPA;
    if (spa?.a.wheels && B[oa + S_GEN] === spa.a.gen) {
      const o = u < 0.5 ? oa : ob;
      for (let i = 0; i < Math.min(4, spa.a.wheels.length); i++) {
        const w = spa.a.wheels[i];
        const q = o + S_WHEELS + i * 3;
        w.pivot.position.y = B[q];
        w.pivot.rotation.y = B[q + 1];
        w.spin.rotation.x = B[q + 2];
      }
    }
    // fx clock + the moments
    ctx.fx.replayClock?.(tape.ffc[tape.idx(fi)] + (tape.ffc[tape.idx(fj)] - tape.ffc[tape.idx(fi)]) * u);
    const ev = tape.events;
    while (this.evIdx < ev.length && ev[this.evIdx].t <= t) this.fire(ev[this.evIdx++]);
    // the lens
    const pose = this.cam.step(ctx, realDt);
    const cam = ctx.engine.camera;
    cam.position.copy(pose.pos);
    cam.quaternion.copy(pose.quat);
    const fov = clamp(pose.fov, 8, 100);
    if (Math.abs(cam.fov - fov) > 0.01 || cam.near !== 0.1) {
      cam.fov = fov;
      cam.near = 0.1;
      cam.updateProjectionMatrix();
    }
    cam.updateMatrixWorld();
    // "closer": the glass in front of the lens shatters on the hit
    if (this.closer && !this.glassDone && t >= this.tK) {
      this.glassDone = true;
      _v.subVectors(this.key!.pos, pose.pos).normalize();
      _w.copy(pose.pos).addScaledVector(_v, 1.6);
      ctx.fx.glassShards(_w, 46);
    }
    this.updateTrail();
  }

  private beginSeg(): void {
    const seg = this.segs[this.segI];
    if (!seg) return;
    this.cam.begin(this.ctx, seg.kind);
    if (this.trail) this.trail.visible = seg.kind === 'top';
    if (seg.kind === 'top') this.ensureTrail();
  }

  private fire(e: TapeEvent): void {
    const { ctx } = this;
    switch (e.kind) {
      case 'planeExplosion':
      case 'engineExplode':
      case 'planeImpact':
        if (e.data) ctx.events.emit(e.kind, { ...cloneData(e.data), replay: true } as never);
        break;
      case 'explosion':
      case 'blast':
      case 'meteorImpact':
        ctx.events.emit('planeExplosion', { position: e.pos.clone(), velocity: new THREE.Vector3(), radius: e.radius, kind: 'secondary', replay: true });
        break;
      case 'impact':
        ctx.fx.sparks(e.pos, UP, clamp(e.score, 0.3, 1));
        ctx.fx.dust(e.pos, 0.6);
        break;
    }
  }

  private fcAt(t: number): number {
    const tape = this.tape!;
    const i = tape.frameAt(t, 0);
    const j = Math.min(tape.count - 1, i + 1);
    const ta = tape.time(i), tb = tape.time(j);
    const u = tb > ta ? clamp((t - ta) / (tb - ta), 0, 1) : 0;
    return tape.ffc[tape.idx(i)] + (tape.ffc[tape.idx(j)] - tape.ffc[tape.idx(i)]) * u;
  }

  // ─────────────────────────────── actors ───────────────────────────────
  private inScene(o: THREE.Object3D): boolean {
    let p: THREE.Object3D | null = o;
    while (p) {
      if (p === this.ctx.engine.scene) return true;
      p = p.parent;
    }
    return false;
  }

  private prepareActors(): void {
    const tape = this.tape!;
    const B = tape.buf;
    const n = tape.count;
    const i0 = tape.frameAt(this.t0, 0), i1 = Math.min(n - 1, tape.frameAt(this.t1, 0) + 1);
    const byGen = new Map<number, PlayActor>();
    const get = (g: number): PlayActor | null => {
      let pa = byGen.get(g);
      if (pa) return pa;
      const a = tape.actors.get(g);
      if (!a || !a.obj.parent || !this.inScene(a.obj)) return null;
      pa = {
        a, slotAt: new Int16Array(n).fill(-2), firstI: -1, lastI: -1, ride: null, hideBefore: false,
        parentInv: new THREE.Matrix4(), savedAuto: a.obj.matrixAutoUpdate, savedVisible: a.obj.visible,
        savedMatrix: a.obj.matrix.clone(), wheels: null,
        inst: (a.obj as THREE.InstancedMesh).isInstancedMesh ? (a.obj as THREE.InstancedMesh) : null,
      };
      if (pa.inst) pa.inst.getMatrixAt(0, pa.savedMatrix);
      byGen.set(g, pa);
      return pa;
    };
    for (let i = 0; i < n; i++) {
      const o = tape.off(i);
      const sg = B[o + S_GEN];
      if (sg > 0) {
        const pa = get(sg);
        if (pa) pa.slotAt[i] = -1;
      }
      for (let k = 0; k < tape.trackCap; k++) {
        const g = Math.abs(B[o + SUBJ + k * TRK + 16]);
        if (!g) continue;
        const pa = get(g);
        if (pa && pa.slotAt[i] === -2) pa.slotAt[i] = k;
      }
    }
    this.actors = [];
    this.subjectPA = null;
    const tStart = tape.time(i0);
    for (const pa of byGen.values()) {
      for (let i = 0; i < n; i++) {
        if (pa.slotAt[i] === -2) continue;
        if (pa.firstI < 0) pa.firstI = i;
        pa.lastI = i;
      }
      // only what the clip shows
      if (pa.firstI < 0 || pa.lastI < i0 || pa.firstI > i1) continue;
      const o = pa.a.obj;
      o.parent!.updateWorldMatrix(true, false);
      pa.parentInv.copy(o.parent!.matrixWorld).invert();
      pa.hideBefore = !pa.a.subject && pa.a.born > tStart + 0.05 && pa.firstI > i0;
      if (pa.hideBefore) {
        // a part of the subject (it showed up right next to it): it rides on the subject until it came off
        const f = tape.off(pa.firstI);
        if (B[f + S_GEN] > 0) {
          const q = f + SUBJ + pa.slotAt[pa.firstI] * TRK;
          const d = len3(B[q + 12] - B[f + S_FOCUS], B[q + 13] - B[f + S_FOCUS + 1], B[q + 14] - B[f + S_FOCUS + 2]);
          if (d < 6) {
            _ma.fromArray(B, f + S_M).invert();
            pa.ride = new THREE.Matrix4().multiplyMatrices(_ma, _mb.fromArray(B, q));
          }
        }
      }
      if (pa.a.wheels) {
        // the live wheel pose, put back on stop
        const w = pa.a.wheels;
        pa.wheels = new Float32Array(12);
        for (let i = 0; i < Math.min(4, w.length); i++) {
          pa.wheels[i * 3] = w[i].pivot.position.y;
          pa.wheels[i * 3 + 1] = w[i].pivot.rotation.y;
          pa.wheels[i * 3 + 2] = w[i].spin.rotation.x;
        }
      }
      if (!pa.inst) o.matrixAutoUpdate = false;
      this.actors.push(pa);
      if (pa.a.subject && (!this.subjectPA || pa.slotAt[clamp(tape.frameAt(this.tK, 0), 0, n - 1)] === -1)) this.subjectPA = pa;
    }
  }

  /** Offset of an actor's matrix in frame fi (s = -1 the subject block, else track slot s). */
  private at(fi: number, s: number): number {
    const tape = this.tape!;
    return s === -1 ? tape.off(fi) + S_M : tape.off(fi) + SUBJ + s * TRK;
  }

  private shown(fi: number, s: number): boolean {
    const tape = this.tape!;
    return s === -1 || tape.buf[tape.off(fi) + SUBJ + s * TRK + 16] > 0;
  }

  private poseActor(pa: PlayActor, i: number, j: number, u: number, subjOk: boolean): void {
    const B = this.tape!.buf;
    const o = pa.a.obj;
    const sa = pa.slotAt[i], sb = pa.slotAt[j];
    let vis = true;
    if (sa !== -2 && sb !== -2) {
      lerpMat(B, this.at(i, sa), this.at(j, sb), u, _ma);
      vis = u < 0.5 ? this.shown(i, sa) : this.shown(j, sb);
    } else if (sa !== -2) {
      _ma.fromArray(B, this.at(i, sa));
      vis = this.shown(i, sa);
    } else if (sb !== -2) {
      _ma.fromArray(B, this.at(j, sb));
      vis = this.shown(j, sb);
    } else if (i < pa.firstI) {
      // before it was recorded: riding on the subject (a torn-off part), not there yet, or standing where it stood
      if (pa.ride && subjOk) _ma.multiplyMatrices(_ms, pa.ride);
      else {
        _ma.fromArray(B, this.at(pa.firstI, pa.slotAt[pa.firstI]));
        vis = !pa.hideBefore;
      }
    } else {
      _ma.fromArray(B, this.at(pa.lastI, pa.slotAt[pa.lastI]));
      vis = this.shown(pa.lastI, pa.slotAt[pa.lastI]);
    }
    if (pa.inst) {
      pa.inst.setMatrixAt(0, _ma);
      pa.inst.instanceMatrix.needsUpdate = true;
      o.visible = true;
      return;
    }
    o.matrix.multiplyMatrices(pa.parentInv, _ma);
    o.matrixWorldNeedsUpdate = true;
    o.visible = vis;
  }

  private restoreActor(pa: PlayActor): void {
    const o = pa.a.obj;
    if (pa.inst) {
      pa.inst.setMatrixAt(0, pa.savedMatrix);
      pa.inst.instanceMatrix.needsUpdate = true;
      o.visible = pa.savedVisible;
      return;
    }
    o.matrixAutoUpdate = pa.savedAuto;
    o.visible = pa.savedVisible;
    if (pa.savedAuto) o.updateMatrix();
    else o.matrix.copy(pa.savedMatrix);
    o.matrixWorldNeedsUpdate = true;
    const w = pa.a.wheels;
    if (w && pa.wheels) {
      for (let i = 0; i < Math.min(4, w.length); i++) {
        w[i].pivot.position.y = pa.wheels[i * 3];
        w[i].pivot.rotation.y = pa.wheels[i * 3 + 1];
        w[i].spin.rotation.x = pa.wheels[i * 3 + 2];
      }
    }
  }

  // ─────────────────────────────── the scene the lenses read ───────────────────────────────
  private prepareScene(): void {
    const tape = this.tape!;
    const sc = this.cam.sc;
    const key = this.key!;
    const B = tape.buf;
    sc.impact.copy(key.pos);
    sc.radius = clamp(key.radius, 3, 60);
    // line of action: where the subject was heading just before the moment
    const i = tape.frameAt(Math.max(this.t0, this.tK - 0.8), 0);
    const o = tape.off(i);
    _v.set(B[o + S_VEL], 0, B[o + S_VEL + 2]);
    if (_v.lengthSq() < 1) {
      tape.focusAt(this.tK, _v, 0).sub(tape.focusAt(this.t0, _w, 0)).setY(0);
    }
    if (_v.lengthSq() < 0.01) _v.set(0, 0, 1);
    this.line.copy(_v.normalize());
    sc.line.copy(this.line);
    sc.hasSubject = true;
    sc.hasWitness = false;
    sc.sideOn = false;
    const subjObj = this.subjectPA?.a.obj;
    this.subjSize = 4.5;
    if (subjObj && !subjObj.userData.replaySize) {
      // size from the subject's bounds once (cached on the object)
      const box = new THREE.Box3().setFromObject(subjObj);
      subjObj.userData.replaySize = box.isEmpty() ? 4.5 : clamp(box.getSize(_w).length() * 0.8, 1.5, 40);
    }
    if (subjObj) this.subjSize = subjObj.userData.replaySize as number;
    sc.subjectSize = this.subjSize;
    tape.focusAt(this.tK, sc.subject, 0);
    sc.flying = sc.subject.y - groundAt(this.ctx, sc.subject.x, sc.subject.z) > 8 && this.ctx.game.mode !== 'car';
    // our side of the line: the one with a clear view of the impact
    sc.side = 1;
    sc.budget = 2;
    _w.copy(sc.impact).y += 1.5;
    sc.sideDir(_v);
    _v.multiplyScalar(20).add(sc.impact);
    _v.y = groundAt(this.ctx, _v.x, _v.z) + 1.5;
    if (sight(this.ctx, sc, _v, _w) !== Infinity) sc.side = -1;
  }

  private computeCard(): void {
    const tape = this.tape!;
    const B = tape.buf;
    let top = 0, air = 0;
    const i0 = tape.frameAt(this.t0, 0), i1 = tape.frameAt(this.t1, 0);
    for (let i = i0; i <= i1 && i < tape.count; i++) {
      const o = tape.off(i);
      const s = len3(B[o + S_VEL], B[o + S_VEL + 1], B[o + S_VEL + 2]);
      if (s > top) top = s;
      if (B[o + S_AIR] > 0.5 && i < tape.count - 1) air += tape.time(i + 1) - tape.time(i);
    }
    this.card = { name: tape.subjectName || 'You', topKmh: Math.round(top * 3.6), air: Math.round(air * 10) / 10, moment: MOMENT_LABEL[this.key!.kind] ?? this.key!.kind };
  }

  // ─────────────────────────────── ghost trail ───────────────────────────────
  private ensureTrail(): void {
    if (this.trail || !this.trailMat) return;
    const g = new THREE.BufferGeometry();
    this.trailPos = new Float32Array(TRAIL_N * 2 * 3);
    this.trailCol = new Float32Array(TRAIL_N * 2 * 3);
    g.setAttribute('position', new THREE.BufferAttribute(this.trailPos, 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('color', new THREE.BufferAttribute(this.trailCol, 3).setUsage(THREE.DynamicDrawUsage));
    const idx: number[] = [];
    for (let i = 0; i < TRAIL_N - 1; i++) {
      const a = i * 2;
      idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
    }
    g.setIndex(idx);
    const m = new THREE.Mesh(g, this.trailMat);
    m.frustumCulled = false;
    m.renderOrder = 5;
    m.userData.noOriginShift = true; // rewritten from the tape every frame
    m.userData.replayIgnore = true;
    m.userData.owner = 'replay';
    m.visible = false;
    this.ctx.engine.scene.add(m);
    this.trail = m;
  }

  /** The subject's path over the last 4 s as a fading ribbon (top shot only). */
  private updateTrail(): void {
    const m = this.trail;
    if (!m || !m.visible || !this.tape || !this.trailPos || !this.trailCol) return;
    const tape = this.tape;
    const P = this.trailPos, C = this.trailCol;
    const from = Math.max(this.t0, this.t - 4);
    let hint = tape.frameAt(from, 0);
    let px = 0, pz = 0;
    for (let k = 0; k < TRAIL_N; k++) {
      const tk = from + ((this.t - from) * k) / (TRAIL_N - 1);
      hint = tape.frameAt(tk, hint);
      tape.focusAt(tk, _v, hint);
      if (k === 0) {
        tape.focusAt(tk + 0.05, _w, hint);
        px = _w.x - _v.x;
        pz = _w.z - _v.z;
      } else {
        px = _v.x - _pa.x;
        pz = _v.z - _pa.z;
      }
      const l = Math.sqrt(px * px + pz * pz);
      if (l > 1e-4) {
        _pb.set(-pz / l, 0, px / l);
      }
      _pa.copy(_v);
      const k01 = k / (TRAIL_N - 1);
      const w = 0.35 + 0.9 * k01;
      const y = _v.y + 0.25;
      P[k * 6] = _v.x + _pb.x * w;
      P[k * 6 + 1] = y;
      P[k * 6 + 2] = _v.z + _pb.z * w;
      P[k * 6 + 3] = _v.x - _pb.x * w;
      P[k * 6 + 4] = y;
      P[k * 6 + 5] = _v.z - _pb.z * w;
      const f = k01 * k01 * 0.9;
      // warm coral → butter toward the head
      const r = 1 * f, g = (0.48 + 0.4 * k01) * f, b = (0.42 - 0.2 * k01) * f;
      C[k * 6] = C[k * 6 + 3] = r;
      C[k * 6 + 1] = C[k * 6 + 4] = g;
      C[k * 6 + 2] = C[k * 6 + 5] = b;
    }
    const g = m.geometry;
    (g.attributes.position as THREE.BufferAttribute).needsUpdate = true;
    (g.attributes.color as THREE.BufferAttribute).needsUpdate = true;
  }

  // ─────────────────────────────── floating origin ───────────────────────────────
  shift(dx: number, dz: number): void {
    this.cam.shift(dx, dz);
    this.focus.x -= dx;
    this.focus.z -= dz;
    this.lastPose.pos.x -= dx;
    this.lastPose.pos.z -= dz;
    for (const pa of this.actors) {
      if (pa.savedAuto && !pa.inst) continue;
      const e = pa.savedMatrix.elements;
      e[12] -= dx;
      e[14] -= dz;
    }
  }

  dispose(): void {
    if (this.active) this.stop(false);
    if (this.trail) {
      this.trail.removeFromParent();
      this.trail.geometry.dispose();
      this.trail = null;
    }
    this.trailMat?.dispose();
    this.trailMat = null;
  }
}

/** Interpolate two recorded world matrices (position lerp, rotation slerp, scale lerp) into out. */
function lerpMat(B: Float32Array, oa: number, ob: number, u: number, out: THREE.Matrix4): THREE.Matrix4 {
  _mb.fromArray(B, oa).decompose(_pa, _qa, _sa);
  out.fromArray(B, ob).decompose(_pb, _qb, _sb);
  _pa.lerp(_pb, u);
  _qa.slerp(_qb, u);
  _sa.lerp(_sb, u);
  return out.compose(_pa, _qa, _sa);
}
