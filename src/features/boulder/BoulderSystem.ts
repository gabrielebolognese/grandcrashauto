import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { G, RAPIER, groups } from '../../core/Physics';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { CELL, RAMP } from '../../fx/textures';
import { LiveMarks } from '../../world/liveMarks';
import { Boulder, EV_LAND, EV_LAUNCH, EV_REST, EV_WATER } from './Boulder';
import { BoulderCam } from './cam';
import { BOULDER } from './config';
import { boulderGeometry, boulderMaterial } from './mesh';
import { Descent, PeakSearch, type HeightFn } from './peak';
import { BoulderSound } from './sound';

const NAME = 'boulder';
const SOURCE = 'chaos.boulder';
const _p = new THREE.Vector3();
const _a = new THREE.Vector3();
const _v = new THREE.Vector3();
const _dmgP = new THREE.Vector3();
const _dmgV = new THREE.Vector3();
const _shP = new THREE.Vector3();
const _fxP = new THREE.Vector3();
const _col = [0.6, 0.55, 0.5];
const UP = new THREE.Vector3(0, 1, 0);
const PEAK_NAMES = ['Old Grumbler', 'The Molar', 'Thunder Knob', 'Granny Rock', 'Big Pebble', 'The Loaf', 'Rumble Crown', 'Boulder Butte'];

export interface SpawnOpts {
  /** 'peak' = search the nearest good peak around (ax, az); 'at' = right there (a slope you aim at). */
  where: 'peak' | 'at';
  ax: number;
  az: number;
  radius?: number;
  release?: boolean;
}

export interface BoulderInfo {
  id: number;
  mode: string;
  speed: number;
  topSpeed: number;
  travelled: number;
  strikes: number;
  trees: number;
  cars: number;
  bounces: number;
  radius: number;
  ax: number;
  az: number;
  y: number;
}

declare module '../../core/events' {
  interface GameEvents {
    /** Y03: a boulder is placed (waiting), released, lands hard (drop m), enters water, rests. position LOCAL (shared temp). */
    'boulder.state': { id: number; state: 'placed' | 'released' | 'landed' | 'water' | 'rest' | 'gone'; position: THREE.Vector3; drop?: number };
    /** Y03: a building bowled over (n = this run's count). */
    'boulder.strike': { id: number; n: number; position: THREE.Vector3 };
  }
}

/**
 * Y03 · Giant boulder run (T5). Boulders roll on the analytic ground (Boulder.ts) with a KINEMATIC Rapier ball that
 * shoves cars / props / planes / ragdolls; contact damage through D01, trees through terrain.blastTrees, traffic through
 * R04's blast, F02 shockwave rings + D04 craters on big bounces, D04 dirt marks as a trail, a dust plume from the fx
 * kit, shed rocks (D01 debris), a splash into lakes, the "STRIKE ×N" banner for every building bowled over.
 */
export class BoulderSystem implements FeatureSystem {
  readonly name = NAME;
  readonly list: Boulder[] = [];
  private nextId = 1;
  private geo: THREE.BufferGeometry | null = null;
  private lineMat: THREE.LineDashedMaterial | null = null;
  private line: THREE.Line | null = null;
  private lineT = 0;
  private searching: { b: Boulder; s: PeakSearch | null; d: Descent | null } | null = null;
  private queue: SpawnOpts[] = [];
  private sound: BoulderSound;
  readonly cam: BoulderCam;
  private camB: Boulder | null = null;
  private marks: LiveMarks;
  private banner: HTMLDivElement | null = null;
  private bannerT = 0;
  private bannerN = -1;
  private slowT = -1;
  private readonly H: HeightFn;
  private readonly wl: (ax: number, az: number) => number;
  private unsub: (() => void)[] = [];
  private clockS = 0;
  private markT = 0;
  private watchOnPlace = false;
  totalStrikes = 0;

  constructor(private ctx: GameContext) {
    this.sound = new BoulderSound(ctx);
    this.marks = new LiveMarks(ctx, 2, 4);
    this.H = (ax, az) => {
      const o = this.ctx.origin.offset;
      return this.ctx.world.groundHeightAt(ax - o.x, az - o.z);
    };
    this.wl = (ax, az) => {
      const o = this.ctx.origin.offset;
      const t = this.ctx.terrain;
      const w = t ? t.waterAt(ax - o.x, az - o.z) : null;
      return w === null || w === undefined ? NaN : w;
    };
    this.cam = new BoulderCam(ctx, (out, vel) => {
      const b = this.camB && this.list.includes(this.camB) ? this.camB : null;
      if (!b || b.mode === 'pending') return 0;
      const o = this.ctx.origin.offset;
      out.set(b.px - o.x, b.py, b.pz - o.z);
      vel.set(b.vx, b.vy, b.vz);
      return b.R;
    });
  }

  init(): void {
    this.geo = boulderGeometry();
    const m = boulderMaterial();
    this.lineMat = new THREE.LineDashedMaterial({ color: 0xff3b3b, dashSize: 14, gapSize: 9, transparent: true, opacity: 0.9, depthWrite: false });
    warmMaterials(this.ctx, [
      { material: m, shadow: true, geometry: this.geo },
      { material: this.lineMat, line: true },
    ]);
    const ev = this.ctx.events;
    this.unsub.push(
      ev.on('damage.destroyed', (e) => {
        if (e.source !== SOURCE) return;
        if (e.kind !== 'building' && e.kind !== 'structure' && e.kind !== 'wonder') return;
        this.strike(e.position);
      }),
      ev.on('physicsBudget.cleanup', () => this.clear()),
      ev.on('originShift', (e) => {
        // our state is ABSOLUTE: nothing to move (mesh / body / line are moved by core); re-pose now (no 1-frame jump)
        this.cam.shift(e.delta.x, e.delta.z); // T1 hook (HEALTH-739): the chase cam's smoothed pos / look are local
        this.poseAll(1);
      }),
    );
  }

  // ─────────────────────────────── spawning ───────────────────────────────

  get maxCount(): number {
    return Math.max(1, this.ctx.quality.isMobile ? BOULDER.maxMobile : BOULDER.max);
  }

  radiusOf(r?: number): number {
    const v = Number.isFinite(r) ? r! : BOULDER.radius;
    return Math.min(BOULDER.maxR, Math.max(BOULDER.minR, v));
  }

  /** Create a boulder (placed now for 'at', after a sliced peak search for 'peak'). */
  spawn(o: SpawnOpts): Boulder | null {
    if (!this.geo) return null;
    if (this.searching && o.where === 'peak') this.remove(this.searching.b); // one search at a time
    while (this.list.length >= this.maxCount) this.remove(this.list[0], true);
    const b = new Boulder(this.nextId++, this.radiusOf(o.radius));
    b.spawnedAt = this.clockS;
    b.releaseOnPlace = !!o.release;
    b.name = PEAK_NAMES[b.id % PEAK_NAMES.length];
    this.list.push(b);
    if (o.where === 'at') {
      b.place(this.H, o.ax, o.az);
      this.build(b);
      this.startPreview(b);
    } else {
      this.searching = { b, s: new PeakSearch(this.H, o.ax, o.az, (x, z) => this.wl(x, z) === this.wl(x, z)), d: null };
      this.ctx.tasks.cancel(NAME);
      this.ctx.tasks.enqueue(NAME, () => this.searchSlice(), 1);
      this.ctx.events.emit('toast', { text: '🪨 Looking for a mountain top…', ms: 1600 });
    }
    return b;
  }

  /** One ctx.tasks slice of the peak search / the downhill preview. true = finished. */
  private searchSlice(): boolean {
    const S = this.searching;
    if (!S || !this.list.includes(S.b)) {
      this.searching = null;
      return true;
    }
    const b = S.b;
    if (S.s) {
      const res = S.s.step(1.6);
      if (!S.s.done) return false;
      const ax = res ? res.ax : S.s.cx, az = res ? res.az : S.s.cz;
      S.s = null;
      b.place(this.H, ax, az);
      this.build(b);
      const o = this.ctx.origin.offset;
      const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
      const dx = ax - (f.x + o.x), dz = az - (f.z + o.z);
      const d = Math.sqrt(dx * dx + dz * dz);
      const comp = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][((Math.round(Math.atan2(dx, -dz) / (Math.PI / 4)) % 8) + 8) % 8];
      const drop = res ? Math.round(res.drop) : 0;
      this.ctx.events.emit('toast', {
        text: `🪨 ${b.name}: a ${Math.round(b.R * 2)} m boulder waits on a peak ${d < 1000 ? Math.round(d) + ' m' : (d / 1000).toFixed(1) + ' km'} ${comp} (${drop} m drop) · Tab → Chaos → Release`,
        ms: 4200,
      });
      this.startPreview(b);
      return false;
    }
    if (S.d) {
      const t0 = performance.now();
      while (!S.d.done && performance.now() - t0 < 1.5) S.d.run(4);
      if (!S.d.done) return false;
      this.showPreview(b);
      this.searching = null;
      return true;
    }
    this.searching = null;
    return true;
  }

  private startPreview(b: Boulder): void {
    const d = new Descent(this.H, b.px, b.pz, BOULDER.previewSamples, BOULDER.previewStep, b.preview);
    if (this.searching && this.searching.b === b) this.searching.d = d;
    else {
      // 'at': its own slices (another boulder's search keeps its task)
      const run = () => {
        if (!this.list.includes(b)) return true;
        const t0 = performance.now();
        while (!d.done && performance.now() - t0 < 1.5) d.run(4);
        if (!d.done) return false;
        this.showPreview(b);
        return true;
      };
      this.ctx.tasks.enqueue(`${NAME}.preview`, run, 1);
    }
    b.spawnedAt = this.clockS;
    if (this.watchOnPlace && this.camB === b) this.cam.start();
    this.watchOnPlace = false;
    this.ctx.events.emit('boulder.state', { id: b.id, state: 'placed', position: this.localOf(b, _p) });
    if (b.releaseOnPlace) this.release(b);
  }

  /** The dashed red downhill line in the world for previewS seconds (the newest boulder's). */
  private showPreview(b: Boulder): void {
    this.hideLine();
    const P = b.preview;
    const n = P.length / 3;
    if (n < 2 || !this.lineMat) return;
    const o = this.ctx.origin.offset;
    const arr = new Float32Array((n + 1) * 3);
    arr[0] = b.px - o.x;
    arr[1] = b.py - b.R + 3;
    arr[2] = b.pz - o.z;
    for (let i = 0; i < n; i++) {
      arr[(i + 1) * 3] = P[i * 3] - o.x;
      arr[(i + 1) * 3 + 1] = P[i * 3 + 1] + 3;
      arr[(i + 1) * 3 + 2] = P[i * 3 + 2] - o.z;
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(arr, 3));
    const line = new THREE.Line(g, this.lineMat);
    line.computeLineDistances();
    line.frustumCulled = false;
    line.userData.owner = NAME;
    line.renderOrder = 3;
    this.ctx.engine.scene.add(line);
    this.line = line;
    this.lineT = BOULDER.previewS;
  }

  private hideLine(): void {
    if (!this.line) return;
    this.line.removeFromParent();
    this.line.geometry.dispose();
    this.line = null;
  }

  private build(b: Boulder): void {
    const ctx = this.ctx;
    const mat = boulderMaterial();
    const mesh = new THREE.Mesh(this.geo!, mat);
    mesh.scale.setScalar(b.R);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.userData.owner = NAME;
    mesh.name = `boulder-${b.id}`;
    // a random resting orientation
    b.q.setFromEuler(new THREE.Euler(Math.random() * 6.28, Math.random() * 6.28, Math.random() * 6.28));
    b.oq.copy(b.q);
    b.mesh = mesh;
    b.material = mat;
    ctx.engine.scene.add(mesh);
    try {
      const w = ctx.physics.world;
      const o = ctx.origin.offset;
      const body = w.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(b.px - o.x, b.py, b.pz - o.z));
      const c = w.createCollider(RAPIER.ColliderDesc.ball(b.R * 0.97).setFriction(1.2).setRestitution(0.1).setCollisionGroups(groups(G.WORLD, G.ALL)), body);
      ctx.physics.tag(c, { kind: 'staticProp', material: 'rock', id: b.id });
      b.body = body;
    } catch (err) {
      reportError('[boulder] body failed', err);
    }
    this.poseOne(b, 1);
  }

  release(b?: Boulder | null): Boulder | null {
    const t = b ?? this.waiting();
    if (!t) return null;
    if (t.mode === 'pending') {
      t.releaseOnPlace = true;
      return t;
    }
    if (t.mode !== 'waiting') return null;
    t.release(this.clockS);
    this.ctx.events.emit('boulder.state', { id: t.id, state: 'released', position: this.localOf(t, _p) });
    this.ctx.events.emit('toast', { text: `🪨 ${t.name} is rolling!`, ms: 1600 });
    // the first heave: a crack of dust and a deep groan
    this.localOf(t, _fxP);
    _fxP.y -= t.R * 0.85;
    this.dustRing(t, _fxP, 1.2, 18);
    this.sound.thud(_fxP, 0.4, t.R);
    t.glow = 1;
    return t;
  }

  /** The newest boulder still waiting (or being placed). */
  waiting(): Boulder | null {
    for (let i = this.list.length - 1; i >= 0; i--) {
      const m = this.list[i].mode;
      if (m === 'waiting' || m === 'pending') return this.list[i];
    }
    return null;
  }

  newest(): Boulder | null {
    return this.list.length ? this.list[this.list.length - 1] : null;
  }

  /** Remove one; crumble = leave a rubble pile where it was. */
  remove(b: Boulder, crumble = false): void {
    const i = this.list.indexOf(b);
    if (i < 0) return;
    this.list.splice(i, 1);
    const ctx = this.ctx;
    if (crumble && b.mode !== 'pending') {
      try {
        this.localOf(b, _p);
        _p.y -= b.R * 0.9;
        ctx.damage?.rubble.addPile({ center: _p, halfX: b.R * 0.8, halfZ: b.R * 0.8, height: b.R * 0.45, look: 'stone', color: 0x9a8e82, smoke: 1 });
        this.dustRing(b, _p, 1.5, 24);
      } catch (err) {
        reportError('[boulder] rubble failed', err);
      }
    }
    if (b.mesh) {
      b.mesh.removeFromParent();
      b.mesh = null;
    }
    b.material?.dispose();
    b.material = null;
    if (b.body) {
      try {
        ctx.physics.removeBody(b.body);
      } catch {
        /* gone */
      }
      b.body = null;
    }
    this.marks.clear(`boulder:${b.id}`);
    if (this.searching?.b === b) this.searching = null;
    if (this.camB === b) this.cam.stop();
    this.ctx.events.emit('boulder.state', { id: b.id, state: 'gone', position: _p.set(0, 0, 0) });
  }

  clear(): number {
    const n = this.list.length;
    while (this.list.length) this.remove(this.list[0], false);
    this.hideLine();
    this.ctx.tasks.cancel(NAME);
    this.ctx.tasks.cancel(`${NAME}.preview`);
    this.searching = null;
    return n;
  }

  watch(b?: Boulder | null): string {
    const t = b ?? this.rolling() ?? this.newest();
    if (!t) return 'error: no boulder (boulder peak first)';
    this.camB = t;
    if (t.mode === 'pending') {
      this.watchOnPlace = true;
      return `${t.name}: the camera cuts to it as soon as it is on its peak`;
    }
    this.cam.start();
    return `watching ${t.name} (${t.mode}) · C / any camera drag hands the camera back`;
  }

  private rolling(): Boulder | null {
    for (let i = this.list.length - 1; i >= 0; i--) if (this.list[i].moving) return this.list[i];
    return null;
  }

  localOf(b: Boulder, out: THREE.Vector3): THREE.Vector3 {
    const o = this.ctx.origin.offset;
    return out.set(b.px - o.x, b.py, b.pz - o.z);
  }

  info(b: Boulder): BoulderInfo {
    return {
      id: b.id,
      mode: b.mode,
      speed: Math.round(b.speed * 10) / 10,
      topSpeed: Math.round(b.topSpeed * 10) / 10,
      travelled: Math.round(b.travelled),
      strikes: b.strikes,
      trees: b.trees,
      cars: b.cars,
      bounces: b.bounces,
      radius: b.R,
      ax: Math.round(b.px),
      az: Math.round(b.pz),
      y: Math.round(b.py),
    };
  }

  // ─────────────────────────────── simulation ───────────────────────────────

  fixedUpdate(dt: number): void {
    const L = this.list;
    for (let i = 0; i < L.length; i++) {
      const b = L[i];
      if (b.mode === 'pending') continue;
      let ev = 0;
      try {
        ev = b.step(dt, this.H, this.wl);
      } catch (err) {
        reportError('[boulder] step failed', err);
        b.mode = 'rest';
      }
      if (ev & EV_LAND) this.landed(b);
      if (ev & EV_WATER) this.splash(b);
      if (ev & EV_REST) {
        this.ctx.events.emit('boulder.state', { id: b.id, state: 'rest', position: this.localOf(b, _p) });
        this.ctx.events.emit('toast', { text: `🪨 ${b.name} came to rest · ${Math.round(b.travelled)} m · top ${Math.round(b.topSpeed * 3.6)} km/h · STRIKES ${b.strikes}`, ms: 3000 });
      }
      if (ev & EV_LAUNCH) b.airTop = b.py;
      if (b.moving) this.contact(b, dt);
      if (b.body) {
        const o = this.ctx.origin.offset;
        try {
          b.body.setNextKinematicTranslation({ x: b.px - o.x, y: b.py, z: b.pz - o.z });
          b.body.setNextKinematicRotation(b.q);
        } catch {
          b.body = null;
        }
      }
    }
  }

  /** Damage, trees, traffic, wake-ups along the way (fixed step). */
  private contact(b: Boulder, dt: number): void {
    const ctx = this.ctx;
    const C = BOULDER;
    const R = b.R;
    const sp = b.speed;
    const o = ctx.origin.offset;
    const vh = Math.sqrt(b.vx * b.vx + b.vz * b.vz);
    const ux = vh > 0.01 ? b.vx / vh : 0, uz = vh > 0.01 ? b.vz / vh : 0;
    b.treeD += vh * dt;
    b.markD += vh * dt;
    if ((b.dmgT -= dt) <= 0 && sp > C.damageMinSpeed) {
      b.dmgT = C.damageEvery;
      _dmgP.set(b.px - o.x + ux * R * 0.55, b.py - R * 0.25, b.pz - o.z + uz * R * 0.55);
      _dmgV.set(b.vx, b.vy, b.vz);
      try {
        ctx.physicsBudget?.thawNear(b.px - o.x, b.py, b.pz - o.z, R * 1.6);
      } catch {
        /* budget optional */
      }
      try {
        ctx.damage?.apply({
          position: _dmgP,
          radius: C.damageRadius * R,
          kind: 'impact',
          impulse: Math.min(C.impulseCap, sp * Math.sqrt(b.massT)),
          velocity: _dmgV,
          dir: _dmgV,
          source: SOURCE,
          sourceRef: b,
        });
      } catch (err) {
        reportError('[boulder] damage failed', err);
      }
      const tr = ctx.features.traffic;
      if (tr && b.mode !== 'air') {
        try {
          b.cars += tr.blast(_dmgP, C.trafficRadius * R, C.trafficStrength * Math.min(1.5, sp / 20));
        } catch {
          /* traffic optional */
        }
      }
    }
    if (b.mode !== 'air' && b.treeD > C.treeStep * R) {
      b.treeD = 0;
      _a.set(b.px - o.x, b.py - R * 0.8, b.pz - o.z);
      try {
        b.trees += ctx.terrain?.blastTrees?.(_a, C.treeRadius * R) ?? 0;
      } catch {
        /* terrain optional */
      }
    }
    if (b.mode === 'rolling' && b.markD > C.markStep * R && vh > 2) {
      b.markD = 0;
      _a.set(b.px - o.x, b.py - R, b.pz - o.z);
      try {
        ctx.features.craters?.mark(_a, C.markK * R, 'dirt', C.markLife);
      } catch {
        /* craters optional */
      }
    }
  }

  private landed(b: Boulder): void {
    const ctx = this.ctx;
    const C = BOULDER;
    const R = b.R;
    const o = ctx.origin.offset;
    _shP.set(b.px - o.x, b.py - R * 0.95, b.pz - o.z);
    const k = Math.min(1, Math.max(b.drop / 60, b.impact / 30));
    if (b.impact < 3 && b.drop < 4) return;
    this.dustRing(b, _shP, 0.6 + 1.4 * k, 12 + Math.round(26 * k));
    this.sound.thud(_shP, k, R);
    b.glow = Math.max(b.glow, k);
    const cam = ctx.engine.camera.position;
    const dc = cam.distanceTo(_shP);
    ctx.cameraRig.shake(Math.min(1, (k * 1.2 * R * 6) / (R * 6 + dc)), 0.6 + k);
    // a crush under the landing (buildings, cars)
    try {
      ctx.damage?.apply({ position: _shP, radius: R * 0.8, kind: 'crush', impulse: Math.min(C.impulseCap, b.impact * Math.sqrt(b.massT)), source: SOURCE, sourceRef: b });
    } catch (err) {
      reportError('[boulder] landing damage failed', err);
    }
    if (b.drop < C.shockDrop || b.waterY === b.waterY) return;
    // BOULDER BOWLING: the ring that flips every car within ~80 m, a crater, the director
    try {
      ctx.features.shockwave?.spawn({ position: _shP, tier: 'medium', reach: C.shockReach * (R / 50), dv: C.shockDv, source: SOURCE, strength: 0.6 + 0.6 * k });
    } catch (err) {
      reportError('[boulder] shockwave failed', err);
    }
    try {
      ctx.features.craters?.add({ position: _shP, radius: C.craterK * R, kind: 'crater', source: SOURCE, depth: R * 0.12 });
    } catch (err) {
      reportError('[boulder] crater failed', err);
    }
    try {
      ctx.terrain?.blastTrees?.(_shP, R * 1.4);
    } catch {
      /* optional */
    }
    ctx.events.emit('boulder.state', { id: b.id, state: 'landed', position: _shP, drop: b.drop });
    ctx.events.emit('bigMoment', { position: _shP, score: 1 + k, kind: 'boulder', radius: R * 1.5 });
    this.marks.ring('meteor', b.px, b.pz, R * 2, `🪨 ${Math.round(b.drop)} m drop`);
    if (b.drop > C.slowmoDrop && dc < C.slowmoRange && this.slowT < 0) {
      ctx.game.holdTimeScale(NAME, 0.35);
      this.slowT = 0.7;
    }
  }

  private splash(b: Boulder): void {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    _fxP.set(b.px - o.x, b.waterY, b.pz - o.z);
    _v.set(b.vx, Math.min(-5, b.vy), b.vz);
    let kind: 'sea' | 'lake' | 'river' = 'lake';
    let depth = b.R;
    try {
      const wi = ctx.terrain?.waterInfo?.(_fxP.x, _fxP.z);
      if (wi) {
        if (wi.kind === 'sea' || wi.kind === 'river' || wi.kind === 'lake') kind = wi.kind;
        if (wi.depth > 0) depth = wi.depth;
      }
    } catch {
      /* optional */
    }
    try {
      ctx.fx.splash?.({ position: _fxP, velocity: _v, size: Math.min(160, b.R * 2.6) });
      ctx.fx.steam?.(_fxP, b.R * 1.5);
    } catch {
      /* fx optional */
    }
    ctx.events.emit('waterEntry', { position: _fxP, velocity: _v, mass: b.massKg, depth, kind });
    ctx.events.emit('boulder.state', { id: b.id, state: 'water', position: _fxP });
    ctx.events.emit('bigMoment', { position: _fxP, score: 1.6, kind: 'boulder.splash', radius: b.R * 2 });
    this.sound.thud(_fxP, 0.8, b.R);
    ctx.events.emit('toast', { text: `🌊 ${b.name} hit the water!`, ms: 1800 });
  }

  private strike(pos: THREE.Vector3): void {
    // the nearest moving boulder gets it
    const o = this.ctx.origin.offset;
    let best: Boulder | null = null;
    let bd = Infinity;
    for (const b of this.list) {
      if (b.mode === 'pending' || b.mode === 'waiting') continue;
      const dx = b.px - o.x - pos.x, dz = b.pz - o.z - pos.z;
      const d = dx * dx + dz * dz;
      if (d < bd && d < (b.R * 3) ** 2) {
        bd = d;
        best = b;
      }
    }
    if (!best) return;
    best.strikes++;
    this.totalStrikes++;
    this.sound.crunch(pos);
    this.ctx.events.emit('boulder.strike', { id: best.id, n: best.strikes, position: pos });
    this.showBanner(best.strikes);
  }

  private showBanner(n: number): void {
    if (typeof document === 'undefined') return;
    let el = this.banner;
    if (!el) {
      el = document.createElement('div');
      el.style.cssText =
        'position:fixed;left:50%;top:17%;transform:translate(-50%,-50%) scale(1);pointer-events:none;z-index:40;' +
        'font:900 clamp(34px,8vw,84px)/1 system-ui,sans-serif;letter-spacing:.06em;color:#fff4e0;' +
        'text-shadow:0 0 18px rgba(255,122,107,.9),0 4px 0 #b84a3c,0 8px 22px rgba(0,0,0,.45);' +
        'transition:transform .18s cubic-bezier(.2,1.6,.4,1),opacity .4s;opacity:0;white-space:nowrap';
      document.body.appendChild(el);
      this.banner = el;
    }
    if (n !== this.bannerN) {
      this.bannerN = n;
      el.textContent = n > 1 ? `🎳 STRIKE ×${n}` : '🎳 STRIKE!';
    }
    el.style.opacity = '1';
    el.style.transform = 'translate(-50%,-50%) scale(1.25)';
    this.bannerT = 2.4;
    window.setTimeout(() => {
      if (this.banner) this.banner.style.transform = 'translate(-50%,-50%) scale(1)';
    }, 120);
  }

  // ─────────────────────────────── per frame ───────────────────────────────

  update(dt: number, alpha: number): void {
    this.poseAll(alpha);
    const ctx = this.ctx;
    const C = BOULDER;
    const kit = ctx.fx.particleKit ?? null;
    const low = ctx.quality.level === 'low';
    let loud: Boulder | null = null;
    let loudK = 0;
    const cam = ctx.engine.camera.position;
    const markNow = (this.markT -= dt) <= 0;
    if (markNow) this.markT = 0.5;
    for (const b of this.list) {
      if (b.mode === 'pending') continue;
      // vein glow: pulses after hard landings, fades
      if (b.glow > 0) b.glow = Math.max(0, b.glow - dt * 0.6);
      if (b.material) b.material.emissiveIntensity = low ? 0 : b.glow * (1.6 + 0.4 * Math.sin(this.clockS * 11));
      if (markNow) this.marks.set(`boulder:${b.id}`, 'chaos', b.px, b.pz, b.R, b.moving ? `🪨 ${b.name} · ${Math.round(b.speed * 3.6)} km/h` : `🪨 ${b.name}`);
      if (!b.moving) continue;
      const sp = b.speed;
      this.localOf(b, _p);
      const d = cam.distanceTo(_p);
      const kk = sp / (1 + d / (b.R * 6));
      if (kk > loudK) {
        loudK = kk;
        loud = b;
      }
      if (!kit || b.mode === 'air') continue;
      // dust plume at the contact, scaled by speed
      if ((b.dustT -= dt) <= 0 && sp > 1.5) {
        b.dustT = C.dustEvery;
        if (d < 4000) {
          _fxP.set(_p.x - b.vx * 0.15, _p.y - b.R * 0.85, _p.z - b.vz * 0.15);
          const n = Math.max(1, Math.round((2 + Math.min(6, sp / 6)) * (low ? C.dustLow : 1) * Math.min(1, kit.q + 0.3)));
          this.dustRing(b, _fxP, Math.min(1.6, 0.3 + sp / 30), n);
        }
      }
      // shed rocks (real debris near the camera)
      if ((b.shedT -= dt) <= 0 && sp > 6) {
        b.shedT = C.shedEvery;
        if (d < 700 && ctx.damage) {
          _a.set(_p.x - b.vx * 0.05, _p.y + b.R * 0.3, _p.z - b.vz * 0.05);
          _v.set(b.vx * 0.6, 4, b.vz * 0.6);
          try {
            ctx.damage.debris.burst(_a, { count: low ? 1 : 2, size: Math.max(0.8, b.R * 0.035), look: 'stone', color: 0x8d8178, velocity: _v, speed: 6 });
          } catch {
            /* optional */
          }
        }
      }
    }
    if (loud) this.sound.rumble(this.localOf(loud, _a), loud.speed, loud.R);
    else this.sound.rumble(null, 0, 0);
    this.marks.update();
  }

  /** Big dust puffs around a LOCAL ground point (fx kit, main pool): n puffs, k 0..2 size. */
  private dustRing(b: Boulder, at: THREE.Vector3, k: number, n: number): void {
    const kit = this.ctx.fx.particleKit;
    if (!kit) return;
    try {
      this.ctx.fx.dustColorAt?.(at.x, at.z, _col, 0);
    } catch {
      /* optional */
    }
    const s = kit.s;
    const now = kit.time;
    const R = b.R;
    const H = R * (0.35 + 0.45 * k);
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2;
      const rr = R * (0.5 + Math.random() * 0.6);
      s.reset();
      s.x = at.x + Math.cos(a) * rr;
      s.y = at.y + Math.random() * R * 0.2;
      s.z = at.z + Math.sin(a) * rr;
      s.vx = Math.cos(a) * (3 + 6 * k) + b.vx * 0.25;
      s.vz = Math.sin(a) * (3 + 6 * k) + b.vz * 0.25;
      s.vy = 2 + Math.random() * 4 * (0.5 + k);
      s.drag = 0.9;
      s.ax = kit.wind.x;
      s.az = kit.wind.z;
      s.ay = 0.3;
      s.floor = at.y - 2;
      s.life = 2.2 + Math.random() * 2.5 * (0.5 + k);
      s.rot = Math.random() * 6.28;
      s.spin = (Math.random() - 0.5) * 0.6;
      s.turb = 0.04 * H;
      s.cell = Math.random() < 0.5 ? CELL.DUST : CELL.SMOKE_B;
      s.ramp = RAMP.DUST;
      s.size0 = H * 0.3;
      s.size1 = H * (0.8 + Math.random() * 0.5);
      const v = 0.85 + Math.random() * 0.2;
      s.tint(_col[0] * v, _col[1] * v, _col[2] * v, 0.75);
      kit.main.emit(s, now);
    }
  }

  private poseAll(alpha: number): void {
    for (const b of this.list) if (b.mode !== 'pending') this.poseOne(b, alpha);
  }

  private poseOne(b: Boulder, alpha: number): void {
    const m = b.mesh;
    if (!m) return;
    const o = this.ctx.origin.offset;
    const a = b.moving ? alpha : 1;
    m.position.set(b.ox + (b.px - b.ox) * a - o.x, b.oy + (b.py - b.oy) * a, b.oz + (b.pz - b.oz) * a - o.z);
    m.quaternion.slerpQuaternions(b.oq, b.q, a);
  }

  uiUpdate(realDt: number): void {
    this.clockS += realDt;
    if (this.slowT >= 0 && (this.slowT -= realDt) < 0) this.ctx.game.holdTimeScale(NAME, null);
    if (this.line && (this.lineT -= realDt) <= 0) this.hideLine();
    else if (this.line) (this.line.material as THREE.LineDashedMaterial).opacity = Math.min(0.9, this.lineT / 2);
    if (this.banner && this.bannerT > 0 && (this.bannerT -= realDt) <= 0) this.banner.style.opacity = '0';
  }

  /** Seconds since the newest waiting boulder was placed (the RELEASE chip), Infinity = none waiting. */
  waitingAge(): number {
    const w = this.waiting();
    return w && w.mode === 'waiting' ? this.clockS - w.spawnedAt : Infinity;
  }

  dispose(): void {
    this.clear();
    for (const u of this.unsub) u();
    this.unsub.length = 0;
    this.sound.dispose();
    this.cam.stop();
    this.marks.clearAll();
    if (this.slowT >= 0) this.ctx.game.holdTimeScale(NAME, null);
    this.banner?.remove();
    this.banner = null;
    this.lineMat?.dispose();
  }
}
