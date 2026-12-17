import type RAPIER_T from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { InstancedPool } from '../../core/InstancedPool';
import { sharedBasic, sharedMaterial, sharedStandard } from '../../core/materials';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { SR } from './config';
import { Breaker } from './Destruction';
import { findDeck, grip, steer, type Hint } from './Grip';
import { deckMaterial, hookGeometry, pylonGeometry, SKY_CLOCK, SKY_FLIP } from './Mesh';
import { F_KICK, nearestSample, type RoadSpec } from './Path';
import { Paver } from './Paver';
import { parsePreset, playerPose, presetSpec, PRESETS, type Pose, type PresetId } from './Presets';
import { Road, SEG_OK, type Pylon, type RoadHost } from './Road';
import { RoadSound } from './Sound';

export const PAVE_ACTION = 'skyroads.pave';

export interface SkyRoadInfo {
  id: number;
  name: string;
  length: number;
  maxAlt: number;
  elements: string[];
  broken: number;
  traffic: number;
}

/** ctx.features.skyroads */
export interface SkyRoadsApi {
  roads(): SkyRoadInfo[];
  build(points: number[], opts?: Partial<Omit<RoadSpec, 'ctrl'>> & { name?: string }): string;
  pave(on: boolean): string;
  preset(name: string): string;
  traffic(id: number, n: number): string;
  breakAt(id: number, s: number): string;
  remove(id: number): string;
  clear(): string;
  code(id: number): string;
  load(code: string): string;
  readonly paving: boolean;
}

const CARS = ['hatch', 'sedan', 'coupe2', 'wagon', 'taxi', 'police', 'micro', 'muscle2', 'sports', 'cabrio', 'van', 'suv2', 'pickup'];
const _rv = { x: 0, y: 0, z: 0 } as RAPIER_T.Vector;
const _v = new THREE.Vector3();
const _p = new THREE.Vector3();
const _pose: Pose = { x: 0, y: 0, z: 0, yaw: 0 };

/** T2-N15 · The sky-roads system: roads, build animation, grip, traffic, paving, breaking. */
export class SkyRoads implements FeatureSystem, RoadHost, SkyRoadsApi {
  readonly name = 'skyroads';
  readonly list: Road[] = [];
  clock = 0;
  pylonPool: InstancedPool | null = null;
  hookPool: InstancedPool | null = null;
  readonly sound: RoadSound;
  readonly paver: Paver;
  readonly breaker: Breaker;
  /** Phone: the 🛣 fire-slot button is armed from the god menu. */
  armed = false;
  private readonly hint: Hint = { road: -1, i: -1, scan: 0 };
  private chunkJob = false;
  private clackK = new Map<number, number>();
  private padDown = false;
  private touchDown = false;
  private keyDown = false;
  private wasOnBoost = false;
  /** Last step on a kicker's lip (for the launch moment), real seconds left of the launch slow-mo. */
  private onLip = false;
  private launchT = 0;
  private skyT = 0;
  private readonly offs: (() => void)[] = [];
  private readonly onKey = (e: KeyboardEvent) => this.key(e);
  /** Painter / presets sheet hooks (set by index.ts). */
  painter: { readonly isOpen: boolean; init(): void; uiUpdate(rdt: number): void; dispose(): void; open(): string } | null = null;
  openSheet: (() => string) | null = null;
  codeOf: ((r: Road) => string) | null = null;
  loadCode: ((code: string) => RoadSpec | string) | null = null;

  constructor(readonly ctx: GameContext) {
    this.sound = new RoadSound(ctx);
    this.paver = new Paver(this);
    this.breaker = new Breaker(ctx, (at, r) => this.loaded(at, r));
    this.breaker.onBreak = (road, at, first) => this.onBreakFx(road, at, first);
    this.breaker.onHinge = (_road, at) => this.sound.groan(this.distTo(at));
    // F9 is free in normal play (only ?featuretest binds it: then we read F9 raw instead of registering it)
    const testMode = typeof location !== 'undefined' && new URLSearchParams(location.search).has('featuretest');
    ctx.input.registerAction(PAVE_ACTION, {
      label: 'Sky roads: hold = pave (Shift = paint, Ctrl = presets)',
      keys: testMode ? [] : ['F9'],
      touch: 'fire',
      modes: 'all',
      kind: 'hold',
    });
    ctx.ui.addButton({
      id: 'skyroads.pave',
      slot: 'fire',
      label: 'PAVE',
      icon: '🛣',
      modes: 'all',
      priority: 21,
      touchOnly: true,
      visible: () => this.armed,
      active: () => this.paver.active,
      onHold: (down) => {
        this.touchDown = down;
      },
    });
  }

  init(): void {
    const ctx = this.ctx;
    SKY_FLIP.value = SR.flipS;
    const pylonMat = sharedStandard({ color: 0xe8dcc8, roughness: 0.75, metalness: 0.05 });
    this.pylonPool = new InstancedPool({ owner: 'skyroads', geometry: pylonGeometry(), material: pylonMat, capacity: 900, castShadow: true, ctx, name: 'skyroads.pylons' });
    ctx.engine.scene.add(this.pylonPool.object);
    const hookMat = sharedBasic({ vertexColors: true, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide, toneMapped: false, fog: false });
    this.hookPool = new InstancedPool({ owner: 'skyroads', geometry: hookGeometry(), material: hookMat, capacity: 300, ctx, name: 'skyroads.hooks' });
    ctx.engine.scene.add(this.hookPool.object);
    // compile the deck / glow / ghost / piece programs behind the loading bar
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(9), 3));
    g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0]), 3));
    g.setAttribute('color', new THREE.BufferAttribute(new Float32Array(9), 3));
    g.setAttribute('aT', new THREE.BufferAttribute(new Float32Array(3), 1));
    g.setAttribute('aPv', new THREE.BufferAttribute(new Float32Array(9), 3));
    g.setAttribute('aE', new THREE.BufferAttribute(new Float32Array(3), 1));
    warmMaterials(ctx, [
      { material: deckMaterial(ctx), geometry: g, shadow: true },
      { material: this.ghostMaterial() },
      { material: sharedStandard({ color: 0x4a4d57, roughness: 0.55, metalness: 0.1 }), shadow: true },
    ]);
    const ev = ctx.events;
    this.offs.push(
      ev.on('physicsBudget.cleanup', () => this.breaker.clearPieces()),
      ev.on('explosion', (e) => {
        if (!ctx.damage) this.blastNear(e.position, e.radius, e.force);
      }),
      ev.on('planeImpact', (e) => {
        if (e.replay) return;
        this.blastNear(e.position, 14, Math.max(SR.breakImpulse, e.energy));
      }),
      ev.on('stateChanged', () => {
        if (this.paver.active && ctx.game.state !== 'driving' && ctx.game.state !== 'paused') this.toast(this.paver.stop());
      }),
    );
    this.painter?.init();
    window.addEventListener('keydown', this.onKey, true);
    this.offs.push(() => window.removeEventListener('keydown', this.onKey, true));
  }

  // ───────────────────────────── host API ─────────────────────────────
  glowOn(): boolean {
    return !this.ctx.quality.isMobile;
  }

  maxLen(): number {
    return this.ctx.quality.isMobile ? SR.maxLenPhone : SR.maxLen;
  }

  ghostMaterial(): THREE.Material {
    return sharedMaterial('skyroads.ghost', () => new THREE.MeshBasicMaterial({ color: 0x8ff0ff, transparent: true, opacity: 0.28, depthWrite: false, side: THREE.DoubleSide, toneMapped: false }));
  }

  wantChunks(): void {
    if (this.chunkJob) return;
    this.chunkJob = true;
    this.ctx.tasks.enqueue('skyroads', () => {
      for (const r of this.list) if (r.buildDirtyChunk()) return false; // one chunk per slice
      this.chunkJob = false;
      return true;
    }, 1);
  }

  onSegDestroyed(road: Road, k: number, at: THREE.Vector3, impulse: number): void {
    this.breaker.queue(road, k, at, impulse);
  }

  onPylonDestroyed(road: Road, p: Pylon, at: THREE.Vector3): void {
    const c = at.clone();
    // deferred: we are inside a D01 callback
    queueMicrotask(() => {
      if (!this.list.includes(road)) return;
      this.breaker.pylonDown(road, p, c);
      this.sound.crack(this.distTo(c));
    });
  }

  toast(text: string | undefined): void {
    if (!text) return;
    this.ctx.events.emit('toast', { text: text.startsWith('error: ') ? text.slice(7) : text, ms: 2200 });
  }

  // ───────────────────────────── roads ─────────────────────────────
  /** A new road from a spec (built + committed with the flip animation unless paving). */
  createRoad(spec: RoadSpec, name: string, paving = false): Road | string {
    const max = this.ctx.quality.isMobile ? SR.maxRoadsPhone : SR.maxRoads;
    while (this.list.length >= max) {
      const old = this.list.find((r) => !r.paving) ?? this.list[0];
      this.remove(old.id);
    }
    const road = new Road(this, spec, name);
    road.t0 = this.clock + 0.15;
    road.perSeg = paving ? 0 : (SR.buildSPerKm * SR.segSamples * SR.step) / 1000;
    road.rebuildPath(this.maxLen());
    if (!paving && road.path.n < 3) return 'error: that road is too short';
    this.list.push(road);
    if (!paving) road.commit(road.segN);
    this.clackK.set(road.id, 0);
    return road;
  }

  /** Paving: the spec grew; rebuild the path and re-commit the tail. */
  growPaved(road: Road): void {
    road.t0 = this.clock;
    road.rebuildPath(this.maxLen());
    road.uncommit(Math.max(0, road.committed - 1));
    road.commit(road.segN);
  }

  /** The ending changed: rebuild + re-commit the last `nSeg` segments. */
  refreshTail(road: Road, nSeg: number): void {
    road.t0 = this.clock;
    road.rebuildPath(this.maxLen());
    road.uncommit(Math.max(0, Math.min(road.committed, road.segN) - nSeg));
    road.commit(road.segN);
  }

  roadById(id: number): Road | null {
    return this.list.find((r) => r.id === id) ?? null;
  }

  /** id ≤ 0 / NaN = the newest. */
  pick(id: number): Road | null {
    if (Number.isFinite(id) && id > 0) return this.roadById(id);
    return this.list[this.list.length - 1] ?? null;
  }

  remove(id: number): string {
    const i = this.list.findIndex((r) => r.id === id);
    if (i < 0) return `error: no sky road #${id}`;
    const r = this.list[i];
    if (this.paver.road === r) this.paver.stop('none');
    this.breaker.forgetRoad(r);
    r.dispose();
    this.list.splice(i, 1);
    this.clackK.delete(r.id);
    if (this.hint.road === r.id) this.hint.road = -1;
    return `🧹 sky road #${id} removed`;
  }

  clear(): string {
    const n = this.list.length;
    if (this.paver.active) this.paver.stop('none');
    while (this.list.length) this.remove(this.list[this.list.length - 1].id);
    return n ? `🧹 ${n} sky road${n === 1 ? '' : 's'} cleared` : 'no sky roads';
  }

  // ───────────────────────────── API ─────────────────────────────
  get paving(): boolean {
    return this.paver.active;
  }

  roads(): SkyRoadInfo[] {
    return this.list.map((r) => ({
      id: r.id,
      name: r.name,
      length: Math.round(r.path.len),
      maxAlt: Math.round(r.path.maxY - (r.path.n ? r.path.p[1] : 0)),
      elements: r.elementsSummary(),
      broken: r.breaks,
      traffic: r.traffic.length,
    }));
  }

  build(points: number[], opts: Partial<Omit<RoadSpec, 'ctrl'>> & { name?: string } = {}): string {
    if (points.length < 6) return 'error: a road needs 2 points';
    const spec: RoadSpec = { ctrl: points.slice(), elements: opts.elements ?? [], ending: opts.ending ?? 'kicker', into: opts.into ?? null, kickDeg: opts.kickDeg, rolls: opts.rolls, raw: opts.raw };
    const r = this.createRoad(spec, opts.name ?? 'custom');
    if (typeof r === 'string') return r;
    this.ctx.features.god?.usePower?.('skyroads');
    return `🛣 sky road #${r.id}: ${Math.round(r.path.len)} m, up to ${Math.round(r.path.maxY - r.path.p[1])} m, ${r.elementsSummary().join(', ') || 'plain'}`;
  }

  pave(on: boolean): string {
    this.ctx.features.god?.usePower?.('skyroads');
    if (on) {
      const r = this.paver.start();
      if (!r.startsWith('error')) this.sound.pave(true);
      return r;
    }
    this.sound.pave(false);
    return this.paver.stop();
  }

  preset(name: string): string {
    const id: PresetId | null = parsePreset(name);
    if (!id) return `error: presets: ${PRESETS.map((p) => p.id).join(' | ')}`;
    if (this.ctx.game.state !== 'driving') return 'error: presets work in the game';
    const ps = presetSpec(id, playerPose(this.ctx, _pose), this.ctx);
    const r = this.createRoad(ps.spec, ps.name);
    if (typeof r === 'string') return r;
    this.ctx.features.god?.usePower?.('skyroads');
    this.sound.whoosh();
    return `🛣 ${ps.name} (#${r.id}): ${Math.round(r.path.len)} m, ${ps.note}`;
  }

  traffic(id: number, n: number): string {
    const r = this.pick(id);
    if (!r) return 'error: no sky road (build one first: skyroad preset tower)';
    if (!this.ctx.fleet) return 'error: no fleet (V01) in this build';
    const cap = this.ctx.quality.isMobile ? SR.trafficMaxPhone : SR.trafficMax;
    const want = Math.max(1, Math.min(cap, Math.round(n || 12)));
    r.trafficLeft = Math.min(cap - r.traffic.length, want);
    r.trafficT = 0;
    if (r.trafficLeft <= 0) return `error: road #${r.id} already carries ${r.traffic.length} cars`;
    return `🚗 ${r.trafficLeft} cars onto sky road #${r.id}, one every ${SR.trafficEvery} s`;
  }

  breakAt(id: number, s: number): string {
    const r = this.pick(id);
    if (!r) return 'error: no sky road';
    const f = Number.isFinite(s) ? Math.max(0, Math.min(1, s)) : 0.5;
    // the first intact segment from the fraction (skipping gaps)
    let k = Math.min(r.committed - 1, Math.floor(f * r.committed));
    for (let j = 0; j < r.committed; j++) {
      const kk = (k + j) % r.committed;
      if (r.segState[kk] === SEG_OK) {
        k = kk;
        break;
      }
    }
    const [a, b] = r.segRange(k);
    const o = this.ctx.origin.offset;
    const m = Math.floor((a + b) / 2);
    r.sampleAbs(m, _p);
    _v.set(_p.x - o.x, _p.y - 2, _p.z - o.z);
    this.ctx.fx.explosion(_v, 1.4);
    this.ctx.damage?.apply({ position: _v, radius: 8, impulse: 600, kind: 'explosion', source: 'skyroads.break', legacyEvent: true });
    this.breaker.queue(r, k, _v, SR.breakImpulse * 1.5);
    return `💥 sky road #${r.id} broken at ${Math.round(f * 100)} % (segment ${k})`;
  }

  code(id: number): string {
    const r = this.pick(id);
    if (!r) return 'error: no sky road';
    return this.codeOf ? this.codeOf(r) : 'error: no codes';
  }

  load(code: string): string {
    if (!this.loadCode) return 'error: no codes';
    const s = this.loadCode(code);
    if (typeof s === 'string') return s;
    const r = this.createRoad(s, 'shared');
    if (typeof r === 'string') return r;
    return `🛣 sky road #${r.id} rebuilt from its code: ${Math.round(r.path.len)} m`;
  }

  json(): unknown {
    return { roads: this.roads(), paving: this.paver.active, pieces: this.breaker.pieces.length, hinges: this.breaker.hinges.length };
  }

  // ───────────────────────────── per step ─────────────────────────────
  fixedUpdate(dt: number): void {
    this.breaker.fixedUpdate(dt);
    if (!this.list.length) return;
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    // the player's car
    const b = ctx.game.mode === 'car' ? ctx.vehicle.chassis : null;
    if (b && b.isValid() && !b.isSleeping()) {
      const t = b.translation(_rv);
      const tx = t.x, ty = t.y, tz = t.z;
      const lv = b.linvel(_rv);
      if (this.hint.scan > 0) this.hint.scan--;
      const d = findDeck(this.list, tx + o.x, ty, tz + o.z, lv.x, lv.y, lv.z, this.hint, SR.gripBand);
      if (!d && this.hint.i < 0 && this.hint.scan <= 0) this.hint.scan = 6;
      if (d) {
        grip(b, d, dt, true);
        const boost = (d.road.path.f[d.i] & 2) !== 0;
        if (boost && !this.wasOnBoost) this.sound.whoosh();
        this.wasOnBoost = boost;
        this.onLip = (d.road.path.f[d.i] & F_KICK) !== 0 && d.i >= d.road.path.n - 4;
      } else {
        this.wasOnBoost = false;
        // off the end of a kicker, fast: the launch moment
        if (this.onLip && lv.x * lv.x + lv.y * lv.y + lv.z * lv.z > 25 * 25) this.launch(tx, ty, tz);
        this.onLip = false;
      }
    }
    // traffic
    const sp = SR.trafficSpeed;
    for (const r of this.list) {
      for (const c of r.traffic) {
        const body = c.h.alive ? c.h.body : null;
        if (!body || !body.isValid() || c.hint < 0) continue;
        const t = body.translation(_rv);
        const tx = t.x + o.x, ty = t.y, tz = t.z + o.z;
        const lv = body.linvel(_rv);
        const h: Hint = { road: r.id, i: c.hint, scan: 0 };
        const d = c.hint >= 0 ? findDeck([r], tx, ty, tz, lv.x, lv.y, lv.z, h, 3) : null;
        if (d && d.i < r.path.n - 3) {
          c.hint = d.i;
          c.on = true;
          steer(body, d, dt, sp);
        } else {
          c.hint = -1; // off the deck: never steered again (it flies / falls)
          c.on = false;
        }
      }
    }
  }

  update(dt: number): void {
    this.clock += dt;
    SKY_CLOCK.value = this.clock;
    SKY_FLIP.value = SR.flipS;
    this.breaker.update(dt);
    this.breaker.syncPieces();
    this.paver.update(dt);
    if (!this.list.length) return;
    const ctx = this.ctx;
    this.skySweep(dt);
    for (const r of this.list) {
      r.revealPylons(this.clock);
      // clacks follow the build front
      let k = this.clackK.get(r.id) ?? 0;
      if (k < r.committed && this.clock >= r.segT[k]) {
        while (k < r.committed && this.clock >= r.segT[k]) k++;
        if (!r.paving || k % 2 === 0) {
          r.sampleAbs(Math.min(r.path.n - 1, k * SR.segSamples), _p);
          _v.set(_p.x - ctx.origin.offset.x, _p.y, _p.z - ctx.origin.offset.z);
          this.sound.clack(k, this.distTo(_v));
        }
        this.clackK.set(r.id, k);
      }
      // traffic: spawn at the start, then age out the strays
      if (r.trafficLeft > 0) {
        r.trafficT -= dt;
        if (r.trafficT <= 0) {
          r.trafficT = SR.trafficEvery;
          if (this.spawnCar(r)) r.trafficLeft--;
          else r.trafficLeft = 0;
        }
      }
      for (let i = r.traffic.length - 1; i >= 0; i--) {
        const c = r.traffic[i];
        c.age += dt;
        if (!c.on) c.off += dt;
        if (!c.h.alive || c.off > 30 || c.age > 240) {
          try {
            if (c.h.alive && c.off > 30) c.h.despawn();
          } catch {
            /* gone */
          }
          r.traffic.splice(i, 1);
        }
      }
    }
  }

  uiUpdate(realDt: number): void {
    this.painter?.uiUpdate(realDt);
    const ctx = this.ctx;
    if (this.launchT > 0) {
      this.launchT -= realDt;
      if (this.launchT <= 0) ctx.game.holdTimeScale('skyroads.launch', null);
    }
    const inp = ctx.input;
    // PC hold (F9 without modifiers), touch hold, pad POWER while skyroads is the power
    const key = inp.held(PAVE_ACTION) && !this.modHeld;
    const g = ctx.features.god;
    const pad = !!g && g.power === 'skyroads' && inp.held('god.power');
    const want = key || this.touchDown || pad;
    if (want && !this.paver.active && !this.keyDown && !this.padDown) {
      this.toast(this.pave(true));
    } else if (!want && this.paver.active && (this.keyDown || this.padDown)) {
      this.toast(this.pave(false));
    }
    this.keyDown = want && (key || this.touchDown);
    this.padDown = want && pad;
    if (!want) this.keyDown = this.padDown = false;
  }

  private modHeld = false;
  /** Raw F9 with modifiers: Shift = paint, Ctrl = presets sheet. Delete = remove the road you look at. */
  private key(e: KeyboardEvent): void {
    if (e.repeat) return;
    const tgt = e.target as HTMLElement | null;
    if (tgt && (tgt.tagName === 'INPUT' || tgt.tagName === 'TEXTAREA')) return;
    if (this.painter?.isOpen) return; // the painter's own keys
    if (e.code === 'F9') {
      this.modHeld = e.shiftKey || e.ctrlKey;
      if (e.shiftKey) {
        e.preventDefault();
        this.toast(this.painter?.open() ?? 'error: no painter');
      } else if (e.ctrlKey) {
        e.preventDefault();
        this.toast(this.openSheet?.() ?? 'error: no presets sheet');
      }
      return;
    }
    if (e.code === 'Delete' && !e.shiftKey && this.list.length && this.ctx.game.state === 'driving' && this.ctx.game.mode !== ('editor' as typeof this.ctx.game.mode)) {
      const r = this.aimed();
      if (r) this.toast(this.remove(r.id));
    }
  }

  /** You flew off a kicker: a breath of slow-mo + a director moment. */
  private launch(x: number, y: number, z: number): void {
    if (this.launchT > 0) return;
    const ctx = this.ctx;
    this.launchT = 1.3;
    ctx.game.holdTimeScale('skyroads.launch', 0.4);
    this.sound.whoosh();
    ctx.events.emit('bigMoment', { position: new THREE.Vector3(x, y, z), score: 1.8, kind: 'skyroads.launch', radius: 30 });
  }

  /** Sky-traffic planes flying through a deck: the plane is hit, the segment breaks (5 Hz). */
  private skySweep(dt: number): void {
    this.skyT -= dt;
    if (this.skyT > 0) return;
    this.skyT = 0.2;
    const sky = this.ctx.skyTraffic;
    if (!sky) return;
    const o = this.ctx.origin.offset;
    const planes = sky.all();
    for (let j = 0; j < planes.length; j++) {
      const p = planes[j];
      if (p.hit || p.down) continue;
      const ax = p.pos.x + o.x, ay = p.pos.y, az = p.pos.z + o.z;
      for (const r of this.list) {
        const path = r.path;
        if (ax < path.minX - 20 || ax > path.maxX + 20 || az < path.minZ - 20 || az > path.maxZ + 20 || ay > path.maxY + 20) continue;
        const i = nearestSample(path, ax, ay, az, -1, 0);
        if (i < 0) continue;
        const dx = path.p[i * 3] - ax, dy = path.p[i * 3 + 1] - ay, dz = path.p[i * 3 + 2] - az;
        if (dx * dx + dy * dy + dz * dz > 10 * 10) continue;
        const k = Math.floor(Math.min(i, path.n - 2) / SR.segSamples);
        if (k >= r.committed || r.segState[k] === 2) continue;
        try {
          sky.markHit(p);
        } catch {
          /* gone */
        }
        this.breaker.queue(r, k, p.pos, SR.breakImpulse * 3);
        break;
      }
    }
  }

  /** The road under the crosshair (camera ray, 800 m), or null. */
  aimed(): Road | null {
    const ctx = this.ctx;
    const cam = ctx.engine.camera;
    const o = ctx.origin.offset;
    cam.getWorldPosition(_p);
    cam.getWorldDirection(_v);
    let best: Road | null = null;
    let bd = 18 * 18;
    for (const r of this.list) {
      const path = r.path;
      for (let i = 0; i < path.n; i += 2) {
        const x = path.p[i * 3] - o.x - _p.x, y = path.p[i * 3 + 1] - _p.y, z = path.p[i * 3 + 2] - o.z - _p.z;
        const t = x * _v.x + y * _v.y + z * _v.z;
        if (t < 0 || t > 800) continue;
        const d2 = x * x + y * y + z * z - t * t;
        if (d2 < bd) {
          bd = d2;
          best = r;
        }
      }
    }
    return best;
  }

  private spawnCar(r: Road): boolean {
    const fleet = this.ctx.fleet;
    if (!fleet || r.path.n < 8) return false;
    // first intact sample from the start
    let i = 3;
    while (i < r.path.n - 6 && r.segState[Math.floor(i / SR.segSamples)] !== SEG_OK) i += SR.segSamples;
    if (i >= r.path.n - 6) return false;
    const o = this.ctx.origin.offset;
    const k = i * 3;
    const p = r.path.p, u = r.path.u, t = r.path.t;
    // stagger across the two lanes
    const lane = (r.traffic.length & 1 ? 1 : -1) * SR.width * 0.22;
    const rx = t[k + 1] * u[k + 2] - t[k + 2] * u[k + 1], ry = t[k + 2] * u[k] - t[k] * u[k + 2], rz = t[k] * u[k + 1] - t[k + 1] * u[k];
    _v.set(p[k] - o.x + u[k] * 1.4 + rx * lane, p[k + 1] + u[k + 1] * 1.4 + ry * lane, p[k + 2] - o.z + u[k + 2] * 1.4 + rz * lane);
    const yaw = Math.atan2(t[k], t[k + 2]);
    let id = CARS[(r.traffic.length * 7 + r.id) % CARS.length];
    if (!fleet.def(id)) id = CARS.find((c) => fleet.def(c)) ?? id;
    const h = fleet.spawn(id, { position: _v, yaw }, { ai: 'none', velocity: _p.set(t[k] * SR.trafficSpeed * 0.8, t[k + 1] * SR.trafficSpeed * 0.8, t[k + 2] * SR.trafficSpeed * 0.8), seed: (r.id * 131 + r.traffic.length * 17) | 0 });
    if (!h) return false;
    r.traffic.push({ h, hint: i, on: true, off: 0, age: 0 });
    return true;
  }

  /** Is any car (yours / traffic) within r of LOCAL `at`? (hinge load) */
  private loaded(at: THREE.Vector3, r: number): boolean {
    const r2 = r * r;
    const ch = this.ctx.game.mode === 'car' ? this.ctx.vehicle.chassis : null;
    if (ch && ch.isValid()) {
      const t = ch.translation(_rv);
      if ((t.x - at.x) ** 2 + (t.y - at.y) ** 2 + (t.z - at.z) ** 2 < r2) return true;
    }
    for (const road of this.list)
      for (const c of road.traffic) {
        const b = c.h.alive ? c.h.body : null;
        if (!b || !b.isValid()) continue;
        const t = b.translation(_rv);
        if ((t.x - at.x) ** 2 + (t.y - at.y) ** 2 + (t.z - at.z) ** 2 < r2) return true;
      }
    return false;
  }

  /** Fallback breaks (no D01) and plane impacts: segments within reach of LOCAL `pos`. */
  private blastNear(pos: THREE.Vector3, radius: number, force: number): void {
    if (force < SR.breakImpulse * 0.5) return;
    const o = this.ctx.origin.offset;
    const ax = pos.x + o.x, az = pos.z + o.z;
    for (const r of this.list) {
      const path = r.path;
      const reach = radius + SR.width;
      if (ax < path.minX - reach || ax > path.maxX + reach || az < path.minZ - reach || az > path.maxZ + reach) continue;
      const i = nearestSample(path, ax, pos.y, az, -1, 0);
      if (i < 0) continue;
      const dx = path.p[i * 3] - ax, dy = path.p[i * 3 + 1] - pos.y, dz = path.p[i * 3 + 2] - az;
      if (dx * dx + dy * dy + dz * dz > reach * reach) continue;
      this.breaker.queue(r, Math.floor(Math.min(i, path.n - 2) / SR.segSamples), pos, force);
    }
  }

  private onBreakFx(road: Road, at: THREE.Vector3, first: boolean): void {
    const ctx = this.ctx;
    this.sound.crack(this.distTo(at));
    if (!first) return;
    ctx.features.slowmo?.hitStop(0.18);
    ctx.events.emit('bigMoment', { position: at.clone(), score: 2, kind: 'skyroads.break', radius: 40 });
    const dir = ctx.features.director as { cut?(at: THREE.Vector3, o?: { radius?: number; seconds?: number }): string } | undefined;
    try {
      dir?.cut?.(at.clone(), { radius: 70, seconds: 3 });
    } catch {
      /* director off */
    }
    void road;
  }

  private distTo(at: THREE.Vector3): number {
    return this.ctx.engine.camera.position.distanceTo(at);
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.ctx.tasks.cancel('skyroads');
    if (this.launchT > 0) this.ctx.game.holdTimeScale('skyroads.launch', null);
    this.painter?.dispose();
    this.paver.dispose();
    this.clear();
    this.breaker.dispose();
    for (const pool of [this.pylonPool, this.hookPool]) {
      if (!pool) continue;
      pool.object.removeFromParent();
      pool.dispose();
    }
    this.pylonPool = this.hookPool = null;
  }
}
