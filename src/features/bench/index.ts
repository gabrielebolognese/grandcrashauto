import * as THREE from 'three';
import type { PerfRecent } from '../../core/Perf';
import type { GameContext } from '../../game/contracts';
import { blankHandoff } from '../../game/control/carPlayable';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registry, type SpawnableDef, type SpawnHandle } from '../../game/registry';

/**
 * Z01 · Benchmark Boulevard (`bench`): the stress benchmark is itself a show. The nearest highway is packed with
 * every registered vehicle spawnable (4 lanes, nose to tail), a crowd lines the hard shoulder, your car parks behind
 * the jam, then a jumbo comes in low along the road and ploughs into the middle of it, in slow motion. The run
 * measures itself (ctx.perf, from the jumbo's spawn to the aftermath) and shows the numbers as a result card; it is a
 * filmable clip too (`rec on; bench; wait 16`). `bench stop` clears it. Owner: T1.
 */

const NAME = 'bench';
/** Spawn-menu groups that count as road vehicles (V01 uses Cars / Big / Service; later lanes add their own). */
const VEHICLES = /car|big|service|truck|van|bus|machine|vehicle|tank|military/i;
const PEOPLE = /people|animal|crowd|character/i;
/** Lateral lane offsets (m, + = right): the right lane first, then toward the median. */
const LANES = [0, -3.7, -7.4, -11.1];
const ROWS = 10;
const PACK_START = 30; // m along the road from the boulevard point to the first row
const CAR_BEHIND = 26; // your car parks this far before the boulevard point
const SHOULDER = 5.8; // m right of the right lane: the crowd
const PEOPLE_N = 28;
const SPAWNS_PER_FRAME = 5;
const JUMBO_IN = 5; // s from the jumbo's spawn to the impact
const JUMBO_AGL = 60; // start height: a ~7° dive that touches down inside the pack
const JUMBO_SPEED = 95;
const SLOW = 0.3;
const SLOW_RANGE = 115; // m (horizontal) from the aim point: slow motion on
const SLOW_REAL_S = 4.5;
const AFTERMATH_S = 7;

type Phase = 'idle' | 'placing' | 'spawning' | 'waiting' | 'inbound' | 'impact';

interface Pending {
  def: SpawnableDef;
  pos: THREE.Vector3;
  yaw: number;
  kind: 'vehicle' | 'person';
}

export interface BenchResult {
  vehicles: number;
  people: number;
  bodies: number;
  perf: PerfRecent;
  text: string;
}

declare module '../../game/features' {
  interface FeatureMap {
    bench: BenchApi;
  }
}

export interface BenchApi {
  readonly phase: Phase;
  readonly last: BenchResult | null;
  start(): string;
  stop(): string;
}

let sys: BenchSystem | null = null;

class BenchSystem implements FeatureSystem, BenchApi {
  readonly name = NAME;
  phase: Phase = 'idle';
  last: BenchResult | null = null;
  vehicles = 0;
  people = 0;
  private t = 0;
  private placed = false;
  /** Boulevard point (LOCAL), road direction, right vector, the first row and the jumbo's aim point. */
  private P = new THREE.Vector3();
  private dir = new THREE.Vector3();
  private right = new THREE.Vector3();
  private yaw = 0;
  private aim = new THREE.Vector3();
  private pending: Pending[] = [];
  private handles: SpawnHandle[] = [];
  private startFrame = 0;
  private slowOn = false;
  private slowT = 0;
  private offs: (() => void)[] = [];
  private readonly _d = new THREE.Vector3();

  constructor(private ctx: GameContext) {}

  init(): void {
    this.offs.push(
      this.ctx.events.on('originShift', ({ delta }) => {
        this.P.sub(delta);
        this.aim.sub(delta);
        for (const q of this.pending) q.pos.sub(delta);
      }),
    );
  }

  dispose(): void {
    this.stop();
    for (const off of this.offs) off();
    this.offs.length = 0;
  }

  // ─────────────────────────────── commands ───────────────────────────────
  start(): string {
    const { ctx } = this;
    this.stop();
    if (ctx.game.state !== 'driving') ctx.game.play();
    if (ctx.game.state !== 'driving') return 'error: cannot start the bench now';
    const all = registry.spawnables();
    const vehicles = all.filter((s) => VEHICLES.test(s.group) && !/random/.test(s.id));
    if (!vehicles.length) return 'error: no vehicle spawnables registered yet';
    const people = all.filter((s) => PEOPLE.test(s.group));
    if (ctx.control.active.id !== 'car') ctx.commands.exec('become car');
    this.findBoulevard();
    this.plan(vehicles, people);
    ctx.perf.start();
    this.vehicles = 0;
    this.people = 0;
    this.placed = false;
    this.setPhase('placing');
    let done = false;
    const go = () => {
      if (done) return;
      done = true;
      this.placeCar();
    };
    ctx.ui.fade(go);
    window.setTimeout(go, 1500);
    ctx.events.emit('toast', { text: '🏁 BENCHMARK BOULEVARD', ms: 2400 });
    const nv = this.pending.filter((q) => q.kind === 'vehicle').length;
    return `Benchmark Boulevard: ${nv} vehicles (${vehicles.length} kinds) + ${this.pending.length - nv} people on the highway, a jumbo ploughs in ≈ ${Math.round(1.6 + 1 + JUMBO_IN)} s from now, in slow motion · the numbers pop up after (bench last) · bench stop clears it`;
  }

  stop(): string {
    const was = this.phase;
    this.slow(false);
    for (const h of this.handles) {
      try {
        if (h.alive) h.despawn();
      } catch {
        /* already gone */
      }
    }
    const n = this.handles.length;
    this.handles.length = 0;
    this.pending.length = 0;
    this.phase = 'idle';
    return was === 'idle' ? `bench: cleared ${n} spawned thing(s)` : `bench: stopped, cleared ${n} spawned thing(s)`;
  }

  // ─────────────────────────────── set-up ───────────────────────────────
  /** The nearest highway lane (right lane, travel direction), else the map's highway, else right where you are. */
  private findBoulevard(): void {
    const { ctx } = this;
    const me = ctx.control.handoff(blankHandoff());
    let pose: { position: { x: number; y: number; z: number }; yaw: number } | null = null;
    try {
      pose = ctx.highways.findRespawn(me.position, me.yaw, 2500);
    } catch {
      pose = null;
    }
    if (!pose) pose = ctx.nav.pois.find((p) => p.id === 'highway')?.pose ?? ctx.nav.pois.find((p) => /highway/i.test(p.id))?.pose ?? null;
    if (pose) {
      this.P.set(pose.position.x, pose.position.y, pose.position.z);
      this.yaw = pose.yaw;
    } else {
      this.P.copy(me.position);
      this.yaw = me.yaw;
    }
    this.dir.set(Math.sin(this.yaw), 0, Math.cos(this.yaw));
    this.right.set(-Math.cos(this.yaw), 0, Math.sin(this.yaw));
  }

  /** Rows of 4 vehicles (every kind, cycling) nose to tail, the crowd on the shoulder, the jumbo's aim point. */
  private plan(vehicles: SpawnableDef[], people: SpawnableDef[]): void {
    let along = PACK_START;
    let i = 0;
    for (let row = 0; row < ROWS; row++) {
      let gap = 9;
      for (let l = 0; l < LANES.length; l++) gap = Math.max(gap, (vehicles[(i + l) % vehicles.length].footprint ?? 2.5) * 1.6 + 2);
      const mid = along + gap / 2;
      for (const lx of LANES) {
        const def = vehicles[i++ % vehicles.length];
        const pos = new THREE.Vector3().copy(this.P).addScaledVector(this.dir, mid + ((i * 7) % 3) * 0.4).addScaledVector(this.right, lx);
        this.pending.push({ def, pos, yaw: this.yaw + (((i * 13) % 5) - 2) * 0.025, kind: 'vehicle' });
      }
      along += gap;
    }
    const len = along - PACK_START;
    // the crowd faces the road from the hard shoulder
    const face = Math.atan2(-this.right.x, -this.right.z);
    for (let k = 0; people.length && k < PEOPLE_N; k++) {
      const pos = new THREE.Vector3()
        .copy(this.P)
        .addScaledVector(this.dir, PACK_START - 6 + (k * (len + 12)) / PEOPLE_N)
        .addScaledVector(this.right, SHOULDER + (k % 3) * 0.9);
      this.pending.push({ def: people[k % people.length], pos, yaw: face, kind: 'person' });
    }
    this.aim.copy(this.P).addScaledVector(this.dir, PACK_START + len * 0.45);
  }

  private roadY(x: number, z: number, near: number): number {
    const { ctx } = this;
    let y: number | null = null;
    try {
      y = ctx.highways.roadHeightAt(x, z, near);
    } catch {
      y = null;
    }
    if (y === null || !Number.isFinite(y)) {
      try {
        y = ctx.world.groundHeightAt(x, z);
      } catch {
        y = near;
      }
    }
    return Number.isFinite(y) ? y : near;
  }

  private placeCar(): void {
    const { ctx } = this;
    if (this.phase !== 'placing') return;
    const h = blankHandoff();
    h.position.copy(this.P).addScaledVector(this.dir, -CAR_BEHIND);
    h.position.y = this.roadY(h.position.x, h.position.z, this.P.y) + 0.4;
    h.yaw = this.yaw;
    h.agl = 0.4;
    h.grounded = false;
    try {
      ctx.control.place(h);
      ctx.fx.clearAll();
    } catch (err) {
      console.error('[bench] could not park the car', err);
    }
    this.placed = true;
    this.t = 0;
  }

  // ─────────────────────────────── the show ───────────────────────────────
  update(dt: number): void {
    if (this.phase === 'idle') return;
    this.t += dt;
    switch (this.phase) {
      case 'placing':
        if (this.placed && this.t > 0.35) this.setPhase('spawning');
        break;
      case 'spawning':
        this.spawnSome();
        if (!this.pending.length) this.setPhase('waiting');
        break;
      case 'waiting':
        if (this.t > 1) this.launch();
        break;
      case 'inbound':
        this.watchInbound();
        break;
      case 'impact':
        if (this.slowOn) {
          this.slowT += this.ctx.engine.realDt;
          if (this.slowT > SLOW_REAL_S) this.slow(false);
        }
        if (this.t > AFTERMATH_S) this.finish();
        break;
    }
  }

  private setPhase(p: Phase): void {
    this.phase = p;
    this.t = 0;
  }

  private spawnSome(): void {
    const { ctx } = this;
    for (let k = 0; k < SPAWNS_PER_FRAME && this.pending.length; k++) {
      const q = this.pending.shift()!;
      q.pos.y = this.roadY(q.pos.x, q.pos.z, this.P.y);
      const prev = ctx.perf.owner;
      ctx.perf.owner = q.def.feature; // draw-call owner: the feature that made it
      try {
        const h = q.def.spawn({ position: q.pos, yaw: q.yaw, velocity: new THREE.Vector3(), how: 'command' }, ctx);
        if (h) {
          this.handles.push(h);
          if (q.kind === 'vehicle') this.vehicles++;
          else this.people++;
        }
      } catch (err) {
        console.warn(`[bench] ${q.def.id} refused to spawn`, err);
      } finally {
        ctx.perf.owner = prev;
      }
    }
  }

  /** The jumbo: from behind your car, along the road, a shallow dive into the middle of the pack (homing). */
  private launch(): void {
    const { ctx } = this;
    const o = ctx.origin.offset;
    const ax = Math.round(this.aim.x + o.x);
    const az = Math.round(this.aim.z + o.z);
    const from = Math.round(((Math.atan2(-this.dir.x, this.dir.z) * 180) / Math.PI + 360) % 360); // target → start = back along the road
    const r = ctx.commands.exec(`fly jumbo target ${ax} ${az} in ${JUMBO_IN} from ${from} agl ${JUMBO_AGL} speed ${JUMBO_SPEED}`);
    if (r.startsWith('error')) {
      ctx.events.emit('toast', { text: `🏁 bench: ${r}`, ms: 3000 });
      this.phase = 'idle';
      return;
    }
    this.startFrame = ctx.perf.frameNo;
    this.setPhase('inbound');
  }

  private watchInbound(): void {
    const { planes } = this.ctx;
    const p = planes.state?.position;
    let near = false;
    if (p && this.ctx.game.mode === 'plane') {
      this._d.copy(p).sub(this.aim);
      this._d.y = 0;
      near = this._d.lengthSq() < SLOW_RANGE * SLOW_RANGE;
    }
    if (near || planes.crashed || this.t > JUMBO_IN + 6) {
      this.slow(true);
      this.setPhase('impact');
    }
  }

  private slow(on: boolean): void {
    if (on === this.slowOn) return;
    this.slowOn = on;
    this.slowT = 0;
    this.ctx.game.holdTimeScale(NAME, on ? SLOW : null);
  }

  /** The result card: the frames from the jumbo's spawn to now (ctx.perf.recent, the window is not reset). */
  private finish(): void {
    const { ctx } = this;
    this.slow(false);
    const perf = ctx.perf.recent(ctx.perf.frameNo - this.startFrame);
    let bodies = 0;
    try {
      bodies = ctx.physics.world.bodies.len();
    } catch {
      bodies = 0;
    }
    const text = `🏁 Benchmark Boulevard · ${this.vehicles} vehicles · ${this.people} people · ${perf.fps} fps · p95 ${perf.p95FrameMs} ms · worst ${perf.maxFrameMs} ms · ${perf.over33} frames > 33 ms · ${perf.maxCalls} draw calls · ${bodies} bodies`;
    this.last = { vehicles: this.vehicles, people: this.people, bodies, perf, text };
    ctx.events.emit('toast', { text, ms: 7000 });
    console.info(`[bench] ${text}`);
    this.phase = 'idle';
  }
}

registerFeature({
  name: NAME,
  ids: ['Z01'],
  slot: 'fx',
  create: (ctx) => {
    sys = new BenchSystem(ctx);
    ctx.features.bench = sys;
    return sys;
  },
});

registerAgentCommand(
  'bench',
  (args) => {
    if (!sys) return 'error: the bench is off (?no=bench)';
    const a = args[0] ?? '';
    if (a === 'stop' || a === 'clear') return sys.stop();
    if (a === 'last' || a === 'result') return sys.last?.text ?? 'bench: no run yet ("bench")';
    if (a && a !== 'run' && a !== 'start') return 'error: bench [stop | last]';
    return sys.start();
  },
  'bench [stop | last] · Benchmark Boulevard: the nearest highway packed with every vehicle kind (4 lanes), a crowd on the shoulder, then a jumbo ploughs into it in slow motion; the run measures itself (fps, p95 frame ms, draw calls, bodies) and shows the numbers · filmable: rec on; bench; wait 16',
  { feature: NAME },
);

registerAgentState(NAME, () => {
  if (!sys) return null;
  const l = sys.last;
  return { phase: sys.phase, vehicles: sys.vehicles, people: sys.people, last: l ? { fps: l.perf.fps, p95FrameMs: l.perf.p95FrameMs, maxFrameMs: l.perf.maxFrameMs, over33: l.perf.over33, maxCalls: l.perf.maxCalls, bodies: l.bodies } : null };
});

registerCodex({
  id: 'Z01',
  title: 'Benchmark Boulevard',
  pitch: 'The stress test is the show: a packed highway, a crowd, and a jumbo that ploughs through it all in slow motion.',
  category: 'Destruction',
  feature: NAME,
  controls: {
    pc: 'Tab → Chaos → Showpieces → Benchmark Boulevard (or the command bench). The jumbo hits ≈ 8 s later; the numbers (fps, p95 frame, draw calls, bodies) pop up when the dust settles. bench stop clears the highway.',
    pad: 'GOD → Chaos → Showpieces → Benchmark Boulevard. Sit back: R3 cycles the camera views.',
    phone: '☰ GOD → Chaos → Showpieces → Benchmark Boulevard, then watch: the run measures itself.',
  },
  tryIt: 'sunset; weather clear; director on; bench',
});

registerGodItem({
  id: 'bench.run',
  tab: 'chaos',
  section: 'Showpieces',
  label: 'Benchmark Boulevard',
  icon: '🏁',
  feature: NAME,
  kind: 'button',
  onPress: () => {
    sys?.start();
  },
  command: 'bench',
});
