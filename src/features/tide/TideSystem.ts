import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import type { GameContext } from '../../game/contracts';
import { G as GR, RAPIER } from '../../core/Physics';
import type { FeatureSystem } from '../../game/features';
import type { Handoff } from '../../game/registry';
import type { HudButtonHandle } from '../../game/contracts';
import type { WalkerCarrier } from '../../walk/Walker';
import { len2 } from '../../core/math';
import { blastSpeed } from '../ragdolls/config';
import { Agents, MODE, ST, hash1 } from './Agents';
import { DIRX, DIRZ, Grid, type TideLot } from './Fluid';
import { TideRender } from './Render';
import { TideHands } from './Hands';
import { TIDE } from './config';

/**
 * T8-N07 · Human Tide: the system (feature 'tide', slot preVehicle). Owns the grid (Fluid.ts), the people (Agents.ts)
 * and their two draw calls (Render.ts); runs the crowd fluid at a fixed 30 Hz (sub-stepped, game time: slow-mo slows
 * the flood), the climbing fronts on the facades (glass bursts, the topple through D03), the vehicle plough (bow wave,
 * C03 ragdolls, drag), blast craters and beam trenches, Lead, Drain, the pyramid and the crowd-surf carry.
 * LOCAL coordinates everywhere; `originShift` moves the grid, the agents and re-anchors every person.
 */

export type TideGoal = 'line' | 'point' | 'lot' | 'lead' | 'pyramid' | 'none';

const G = 9.81;
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _rt = { x: 0, y: 0, z: 0 };
const _rv = { x: 0, y: 0, z: 0 };
const _imp = { x: 0, y: 0, z: 0 };
const _rot = { x: 0, y: 0, z: 0, w: 1 };
const _xz = { x: 0, z: 0 };
const _hd: Handoff = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true };

export interface TideStats {
  people: number;
  cap: number;
  pouring: number;
  goal: TideGoal;
  lead: boolean;
  draining: boolean;
  climbing: number;
  onRoofs: number;
  piled: number;
  maxLayers: number;
  fieldReady: boolean;
  near: number;
  /** T8-N07-b: real C01 bodies among the near people. */
  bodies: number;
  /** T8-N07-b: you ride the tide (on foot or the hero) while it follows you. */
  riding: boolean;
  ragdolls: number;
  toppled: number;
  front: { x: number; z: number } | null;
}

export class TideSystem implements FeatureSystem {
  readonly name = 'tide';
  readonly cap: number;
  A: Agents | null = null;
  grid: Grid | null = null;
  render: TideRender | null = null;
  /** T8-N07-b: C01 bodies for the nearest piled people. */
  hands: TideHands | null = null;
  /** T8-N07-b: 30 Hz step counter (the far band alternates halves) + the camera (LOCAL) for this frame's steps. */
  private stepN = 0;
  private camX = 0;
  private camZ = 0;
  /** Far-band step multiplier of the agent being moved (contact chances scale with it). */
  private stepK = 1;
  /** The player rides the tide while leading it (wave-riding: the field runs ahead of you). */
  riding = false;
  private sootT = 0;
  private rideToastT = -99;
  /** Sim clock (game s) = the GPU clock. */
  t = 0;
  private acc = 0;
  private root = new THREE.Group();
  // pour queue
  private pourLeft = 0;
  private pourX = 0;
  private pourZ = 0;
  private pourDX = 0;
  private pourDZ = 1;
  // goal
  goal: TideGoal = 'none';
  private goalLot = -1;
  private goalX = 0;
  private goalZ = 0;
  leadOn = false;
  draining = false;
  private drainT = 0;
  private leadX = 0;
  private leadZ = 0;
  private recentreT = 0;
  // stats
  private climbing = 0;
  private onRoofs = 0;
  private piled = 0;
  private maxLayers = 0;
  private ragdolls = 0;
  private toppled = 0;
  private frontX = 0;
  private frontZ = 0;
  private frontW = 0;
  /** Ragdolls launched in the current hit / blast (cap). */
  private ragLeft = 0;
  private offs: (() => void)[] = [];
  /** Lots that toppled: open their cells after a while. */
  private clearQ: { li: number; at: number }[] = [];
  // vehicle sweep
  private prevX = NaN;
  private prevZ = NaN;
  private lastBlastT = -1;
  private lastBlastX = 0;
  private lastBlastZ = 0;
  /** Surf: the player is being carried. */
  carriedNow = false;
  private meanSpeed = 0;
  // the broad scan
  private scanT = 0;
  private ownBody: RAPIER_T.RigidBody | null = null;
  private readonly movers = new Float64Array(24 * 3);
  private moverN = 0;
  private readonly found = new Float64Array(64);
  private foundN = 0;
  private cuboid: RAPIER_T.Cuboid | null = null;
  private cubH = { x: 0, z: 0 };
  /** Tide bbox (LOCAL) from the last step. */
  private bx0 = 0;
  private bx1 = -1;
  private bz0 = 0;
  private bz1 = -1;
  // the front's run direction + C04 reactions
  private fvx = 0;
  private fvz = 0;
  private panicT = 0;
  private surfOffUntil = -1;
  private carrierFn: WalkerCarrier;
  private chip: HudButtonHandle | null = null;
  private chipT = 0;
  private chipN = -1;
  // pyramid (LOCAL centre, rising front, top height)
  pyrOn = false;
  private pyrX = 0;
  private pyrZ = 0;
  private pyrBase = 0;
  private pyrH = 0;
  private pyrMax = 40;
  private pyrN = 0;

  constructor(private ctx: GameContext) {
    const mobile = ctx.quality.isMobile;
    this.cap = mobile ? TIDE.capPhone : ctx.quality.level === 'low' ? TIDE.capLow : TIDE.cap;
    this.root.name = 'tide.root';
    this.root.userData.owner = 'tide';
    this.root.userData.noOriginShift = true;
    this.carrierFn = (x, z, y, out) => this.carry(x, z, y, out);
    ctx.ui.addButton({
      id: 'tide.surfoff', slot: 'context', label: 'SURF OFF', icon: '🤸', modes: ['foot'], touchOnly: true, priority: 5,
      visible: () => this.carriedNow,
      onPress: () => {
        this.surfOffUntil = this.t + 2.5;
      },
    });
  }

  init(): void {
    const ctx = this.ctx;
    this.A = new Agents(this.cap);
    ctx.engine.scene.add(this.root);
    this.render = new TideRender(ctx, this.cap, this.root);
    this.hands = new TideHands(ctx, this.cap);
    const ev = ctx.events;
    this.offs.push(
      ev.on('originShift', (e) => this.onShift(e.delta.x, e.delta.z)),
      ev.on('explosion', (e) => this.blast(e.position, e.radius)),
      ev.on('damage.hit', (e) => {
        const inp = e.input;
        if (inp.kind === 'beam' && inp.dir) this.beam(inp.position, inp.dir, inp.length ?? 60, inp.radius);
        else if (inp.kind === 'explosion' && inp.source !== 'tide') this.blast(inp.position, inp.radius);
      }),
      ev.on('citydamage.down', (e) => this.lotDown(e.set, e.lot)),
      ev.on('tide.hit', (e) => ctx.audio.cineTide?.hit(ctx.engine.camera.position.distanceTo(e.position), e.count)),
      ev.on('tide.topple', (e) => ctx.audio.cineTide?.topple(ctx.engine.camera.position.distanceTo(e.position))),
      ev.on('tide.surf', (e) => {
        if (e.on) ctx.audio.cineTide?.surf();
      }),
    );
    this.chip = ctx.ui.addButton({
      id: 'tide.chip', slot: 'chip', label: 'TIDE', icon: '🌊', modes: 'all', priority: 4,
      visible: () => this.alive,
      onPress: () => this.directorOnFront(),
      onLongPress: () => {
        const r = this.drain();
        ctx.events.emit('toast', { text: `🌊 ${r.replace(/^tide: /, '')}`, ms: 2400 });
      },
    });
  }

  /** The director's camera on the tide's front. */
  directorOnFront(): void {
    const p = this.front(new THREE.Vector3());
    if (!p) return;
    this.ctx.features.director?.request({ position: p, kind: 'tide', radius: 60, duration: 6, score: 3, prefer: 'side' });
  }

  get live(): number {
    return this.A?.live ?? 0;
  }

  get alive(): boolean {
    return this.live > 0 || this.pourLeft > 0;
  }

  // ─────────────────────────────── API ───────────────────────────────

  /** Pour n people at a LOCAL point flowing along (dx, dz) (unless a goal is set). Report text. */
  pour(x: number, z: number, dx: number, dz: number, n: number, keepGoal = false): string {
    const A = this.A;
    if (!A) return 'error: the tide is not ready';
    const room = A.room - this.pourLeft;
    const k = Math.max(0, Math.min(Math.round(n), room));
    if (k <= 0) return `error: the tide is full (${A.live} / ${this.cap})`;
    let gy = 0;
    try {
      gy = this.ctx.world.groundHeightAt(x, z);
    } catch {
      gy = 0;
    }
    if (!this.grid) {
      const mobile = this.ctx.quality.isMobile;
      this.grid = new Grid(this.ctx, mobile ? TIDE.sidePhone : TIDE.side, mobile ? TIDE.cellPhone : TIDE.cell);
    }
    const g = this.grid;
    const first = A.live === 0 && this.pourLeft === 0;
    if (first || g.cellAt(x, z) < 0) {
      g.centre(x, z, gy);
      g.rasterBuildings();
    }
    // poured onto a roof / into a building: the nearest street
    if (g.nearestOpen(x, z, 60, _xz)) {
      x = _xz.x;
      z = _xz.z;
    }
    const l = len2(dx, dz) || 1;
    this.pourX = x;
    this.pourZ = z;
    this.pourDX = dx / l;
    this.pourDZ = dz / l;
    this.pourLeft += k;
    this.draining = false;
    if (!keepGoal || this.goal === 'none') {
      if (this.leadOn) this.setGoal('lead');
      else {
        // the line: toward a point far along the pour direction, inside the grid
        const reach = Math.min(TIDE.lineDist, g.size * 0.45);
        this.goalX = x + this.pourDX * reach;
        this.goalZ = z + this.pourDZ * reach;
        this.setGoal('line');
      }
    }
    // the burst: dust ring at the pour point
    try {
      _v.set(x, gy + 0.5, z);
      this.ctx.fx.dust(_v, 2.5, 0xd9cbb0);
      this.ctx.events.emit('npcStartled', { position: _v, count: 30, scream: true });
    } catch {
      /* fx */
    }
    this.ctx.events.emit('perf.prewarm', { key: 'tide' });
    return `tide: pouring ${k} people (${A.live + this.pourLeft} / ${this.cap})`;
  }

  /** Flow toward a LOCAL point. */
  toward(x: number, z: number): void {
    this.goalX = x;
    this.goalZ = z;
    this.setGoal('point');
  }

  /** The tide's goal becomes a building (grid lot index) → climb it. */
  climbLot(li: number): string {
    const g = this.grid;
    if (!g || li < 0 || !g.lots[li]) return 'error: no building';
    this.goalLot = li;
    const L = g.lots[li];
    this.goalX = L.cx;
    this.goalZ = L.cz;
    this.setGoal('lot');
    return `tide: climbing #${L.id} (${Math.round(L.top - L.base)} m)`;
  }

  /** The tallest building of the grid near a LOCAL point (or -1). */
  tallestLot(x: number, z: number, r: number): number {
    const g = this.grid;
    if (!g) return -1;
    let best = -1, bh = 0;
    for (let i = 0; i < g.lots.length; i++) {
      const L = g.lots[i];
      if (L.fallen) continue;
      if ((L.cx - x) ** 2 + (L.cz - z) ** 2 > r * r) continue;
      const h = L.top - L.base;
      if (h > bh) {
        bh = h;
        best = i;
      }
    }
    return best;
  }

  /** The building under a LOCAL point (or -1). */
  lotAt(x: number, z: number): number {
    const g = this.grid;
    if (!g) return -1;
    const c = g.cellAt(x, z);
    return c >= 0 ? g.wall[c] - 1 : -1;
  }

  setLead(on: boolean): void {
    this.leadOn = on;
    if (on) this.setGoal('lead');
    else if (this.goal === 'lead') {
      const h = this.ctx.control.handoff();
      this.goalX = h.position.x;
      this.goalZ = h.position.z;
      this.setGoal('point');
    }
  }

  drain(): string {
    const A = this.A;
    if (!A || !this.alive) return 'tide: nothing to drain';
    this.draining = true;
    this.pourLeft = 0;
    this.drainT = 0;
    this.goal = 'none';
    this.grid?.cancelField();
    for (let i = 0; i < A.top; i++) {
      if (A.st[i] === ST.none) continue;
      A.tm[i] = hash1(i, 3.3) * TIDE.drainS * 0.6;
    }
    return `tide: draining ${A.live} people (they cheer and walk off within ${TIDE.drainS} s)`;
  }

  /** Remove everyone now. */
  clear(): void {
    this.hands?.releaseAll(this.render);
    this.pyrOn = false;
    this.A?.clear();
    this.pourLeft = 0;
    this.draining = false;
    this.goal = 'none';
    this.grid?.cancelField();
    this.render?.all();
  }

  private setGoal(kind: TideGoal): void {
    this.goal = kind;
    const g = this.grid;
    if (!g) return;
    if (kind === 'lead') {
      this.leadPoint(_xz);
      this.leadX = _xz.x;
      this.leadZ = _xz.z;
      g.buildField(this.leadX, this.leadZ, this.riding ? 6 : 10, -1);
    } else if (kind === 'lot') g.buildField(this.goalX, this.goalZ, 0, this.goalLot);
    else if (kind === 'line' || kind === 'point' || kind === 'pyramid') g.buildField(this.goalX, this.goalZ, kind === 'line' ? 24 : 12, -1);
  }

  stats(): TideStats {
    return {
      people: this.live,
      cap: this.cap,
      pouring: this.pourLeft,
      goal: this.goal,
      lead: this.leadOn,
      draining: this.draining,
      climbing: this.climbing,
      onRoofs: this.onRoofs,
      piled: this.piled,
      maxLayers: Math.round(this.maxLayers * 10) / 10,
      fieldReady: !!this.grid?.fieldReady,
      near: this.render?.nearN ?? 0,
      bodies: this.hands?.count ?? 0,
      riding: this.riding,
      ragdolls: this.ragdolls,
      toppled: this.toppled,
      front: this.frontW > 0 ? { x: Math.round(this.frontX + this.ctx.origin.offset.x), z: Math.round(this.frontZ + this.ctx.origin.offset.z) } : null,
    };
  }

  /** The front (LOCAL, the fastest-moving edge of the crowd), for the director / chip. */
  front(out: THREE.Vector3): THREE.Vector3 | null {
    if (this.frontW <= 0 || !this.grid) return null;
    const c = this.grid.cellAt(this.frontX, this.frontZ);
    const y = c >= 0 ? this.grid.floorOf(c) : 0;
    return out.set(this.frontX, y + 1.5, this.frontZ);
  }

  // ─────────────────────────────── frame ───────────────────────────────

  update(dt: number): void {
    const A = this.A, R = this.render;
    if (!A || !R) return;
    if (!this.alive) {
      if (this.carriedNow || this.ctx.walker.carrier === this.carrierFn || this.ctx.hero?.carrier === this.carrierFn) this.surfWire();
      this.hands?.dispose(R);
      if (R.far.visible || R.near.visible) R.update(A, this.t, TIDE.refreshS, dt, 0, 0);
      return;
    }
    const g = this.grid;
    if (!g) return;
    // the ground under the grid (sliced: rows from the centre out)
    if (g.sampling) g.sampleRows(performance.now() + 1.2);
    // lead: the field follows the player
    if (this.goal === 'lead' && !g.building) {
      this.leadPoint(_xz);
      if (len2(_xz.x - this.leadX, _xz.z - this.leadZ) > TIDE.leadMove) this.setGoal('lead');
    }
    const cam = this.ctx.engine.camera.position;
    this.camX = cam.x;
    this.camZ = cam.z;
    // fixed steps
    const h = 1 / Math.max(5, TIDE.hz);
    this.acc += Math.min(dt, 0.1);
    let n = 0;
    while (this.acc >= h && n < TIDE.maxSteps) {
      this.acc -= h;
      this.step(h);
      n++;
    }
    if (n === TIDE.maxSteps) this.acc = 0;
    this.t += dt;
    // hits from the player (every frame, swept)
    this.plough(dt);
    // recentre on the crowd (1 Hz)
    this.recentreT -= dt;
    if (this.recentreT <= 0) {
      this.recentreT = 1;
      this.recentre();
    }
    // C04: crowds and walkers ahead of the front panic; props in its run get shoved (stampede line)
    this.panicT -= dt;
    if (this.panicT <= 0 && this.frontW > 0) {
      this.panicT = 1.5;
      this.reactFront();
    }
    for (let k = this.clearQ.length - 1; k >= 0; k--) {
      if (this.t < this.clearQ[k].at) continue;
      g.clearLot(this.clearQ[k].li);
      this.clearQ.splice(k, 1);
      if (this.goal !== 'none' && this.goal !== 'lead') this.setGoal(this.goal === 'lot' ? 'point' : this.goal);
    }
    A.trim();
    this.surfWire();
    // the chip: 🌊 TIDE 18 400
    this.chipT -= dt;
    if (this.chip && this.chipT <= 0) {
      this.chipT = 0.5;
      const k = Math.round(A.live / 100) * 100;
      if (k !== this.chipN) {
        this.chipN = k;
        this.chip.setLabel(`TIDE ${k.toLocaleString('en-US').replace(/,/g, ' ')}`);
      }
    }
    // soot fades (1 Hz pass; the ring re-anchors it onto the GPU)
    this.sootT -= dt;
    if (this.sootT <= 0) {
      this.sootT = 1;
      const k = Math.max(0, 1 - TIDE.sootFade), so = A.soot;
      for (let i = 0; i < A.top; i++) if (so[i] > 0) so[i] = so[i] > 0.01 ? so[i] * k : 0;
    }
    const H = this.hands;
    H?.pick(A, R, cam.x, cam.z, dt);
    R.update(A, this.t, TIDE.refreshS, dt, cam.x, cam.z);
    H?.place(A, R, this.t, dt, cam.x, cam.z);
    this.ctx.audio.cineTide?.feed(R.hear, this.meanSpeed, this.climbing);
  }

  /** The front scares the people ahead of it and shoves the props in its run. */
  private reactFront(): void {
    const ctx = this.ctx;
    const f = this.front(_v);
    if (!f) return;
    try {
      ctx.features.crowds2?.panic(f, 90);
    } catch {
      /* crowds */
    }
    const sp = len2(this.fvx, this.fvz);
    if (sp < 2) return;
    ctx.events.emit('crowds2.stampede', {
      x: f.x, z: f.z, dx: this.fvx / sp, dz: this.fvz / sp, len: Math.min(60, sp * 6), delay: 0, width: 14, people: Math.min(5000, this.live),
    });
  }

  // ─────────────────────────────── crowd-surf ───────────────────────────────

  /** On foot (you, a Become person): the walker's carrier is the tide while one lives. */
  private surfWire(): void {
    const w = this.ctx.walker;
    const want = this.alive && this.ctx.control.active.mode === 'foot';
    if (want && w.carrier !== this.carrierFn) {
      if (!w.carrier) w.carrier = this.carrierFn;
    } else if (!want && w.carrier === this.carrierFn) w.carrier = null;
    // T8-N07-b: the hero on foot rides it too (IHero.carrier, Controller.supportAt)
    const hero = this.ctx.hero;
    const heroWant = this.alive && !!hero?.active;
    if (hero) {
      if (heroWant && hero.carrier !== this.carrierFn) {
        if (!hero.carrier) hero.carrier = this.carrierFn;
      } else if (!heroWant && hero.carrier === this.carrierFn) hero.carrier = null;
    }
    const carried =
      (!!(w as unknown as { carried?: boolean }).carried && w.carrier === this.carrierFn && want) ||
      (heroWant && !!hero?.carried && hero.carrier === this.carrierFn);
    // wave-riding: carried + leading → the field runs ahead of you (Lead's point moves out to waveAhead)
    const riding = carried && this.leadOn;
    if (riding !== this.riding) {
      this.riding = riding;
      if (this.goal === 'lead') this.setGoal('lead');
      if (riding && this.t - this.rideToastT > 12) {
        this.rideToastT = this.t;
        this.ctx.events.emit('toast', { text: '🌊 Riding the tide: it runs where you look', ms: 2200 });
      }
    }
    if (carried !== this.carriedNow) {
      this.carriedNow = carried;
      if (carried) this.ctx.events.emit('tide.surf', { on: true });
      else this.ctx.events.emit('tide.surf', { on: false });
    }
  }

  /** The pile surface + its flow under a LOCAL point (Walker.carrier). */
  private carry(x: number, z: number, _y: number, out: { y: number; vx: number; vz: number }): boolean {
    const g = this.grid;
    if (!g || this.t < this.surfOffUntil) return false;
    const c = g.cellAt(x, z);
    if (c < 0 || g.wall[c] || g.water[c]) return false;
    const d = g.densAt(x, z);
    if (d / TIDE.layer < TIDE.surfLayers) return false;
    out.y = g.floorOf(c) + Grid.pileH(d, TIDE.layer, TIDE.layerH) + 0.25;
    const k = this.riding ? 0.85 * TIDE.waveK : 0.85;
    out.vx = this.flowX(g, c) * k;
    out.vz = this.flowZ(g, c) * k;
    return true;
  }

  /** Lead's point (LOCAL): you, or — riding — waveAhead m ahead of where you look (the crowd surges that way). */
  private leadPoint(out: { x: number; z: number }): void {
    const h = this.ctx.control.handoff(_hd);
    out.x = h.position.x;
    out.z = h.position.z;
    if (!this.riding) return;
    const hero = this.ctx.hero;
    const yaw = hero?.active ? hero.state.yaw : h.yaw;
    out.x += Math.sin(yaw) * TIDE.waveAhead;
    out.z += Math.cos(yaw) * TIDE.waveAhead;
  }

  /** `humantide surf`: on foot on top of the deepest pile. */
  surfNow(hero = false, lead = false): string {
    const A = this.A, g = this.grid;
    if (!A || !g || !this.alive) return 'error: no tide (pour one first: humantide 20000)';
    // the deepest cell near the front
    let best = -1, bd = 0;
    const f = this.front(_v) ?? _v.set(this.pourX, 0, this.pourZ);
    const fc = g.cellAt(f.x, f.z);
    const fi = fc >= 0 ? fc % g.n : g.n >> 1, fj = fc >= 0 ? Math.floor(fc / g.n) : g.n >> 1;
    for (let j = Math.max(0, fj - 40); j < Math.min(g.n, fj + 40); j++) {
      for (let i = Math.max(0, fi - 40); i < Math.min(g.n, fi + 40); i++) {
        const c = j * g.n + i;
        if (g.wall[c] || g.water[c]) continue;
        if (g.dens[c] > bd) {
          bd = g.dens[c];
          best = c;
        }
      }
    }
    if (best < 0 || bd / TIDE.layer < TIDE.surfLayers) return 'error: no pile deep enough to surf yet (wait for it to pile up)';
    const x = g.x0 + ((best % g.n) + 0.5) * g.cs, z = g.z0 + (Math.floor(best / g.n) + 0.5) * g.cs;
    const y = g.floorOf(best) + Grid.pileH(bd, TIDE.layer, TIDE.layerH) + 1.5;
    const ctx = this.ctx;
    if (ctx.hero?.active || (hero && ctx.hero)) {
      // the hero stands on the hands (ground mode: Controller.place → supportAt reads the carrier)
      const putHero = () => {
        this.surfWire();
        const h = ctx.control.handoff();
        h.position.set(x, y - 0.5, z);
        h.velocity.set(0, 0, 0);
        h.grounded = true;
        h.agl = 0;
        ctx.control.place(h);
        if (lead) this.setLead(true);
      };
      if (ctx.hero?.active) putHero();
      else void ctx.control.become('hero').then(() => putHero());
      return `tide: Kestrel rides ${Math.round(bd / TIDE.layer)} layers of people${lead ? ' (leading: it runs where you look)' : ''}`;
    }
    const put = () => {
      const h = ctx.control.handoff();
      h.position.set(x, y, z);
      h.velocity.set(0, 0, 0);
      h.grounded = false;
      ctx.control.place(h);
      if (lead) this.setLead(true);
    };
    if (ctx.control.active.mode === 'foot') put();
    else void ctx.control.become('foot').then(() => put());
    return `tide: surfing on ${Math.round(bd / TIDE.layer)} layers of people${lead ? ' (leading: it runs where you look)' : ''}`;
  }

  // ─────────────────────────────── pyramid ───────────────────────────────

  /** The tide builds a spire of bodies at a LOCAL point (pours people first when there is no tide). */
  pyramid(x: number, z: number, height?: number): string {
    if (!this.A) return 'error: the tide is not ready';
    let r = '';
    if (!this.alive) r = this.pour(x, z, 1, 0, Math.min(this.cap, TIDE.medium)) + ' · ';
    if (r.startsWith('error')) return r;
    const g = this.grid;
    if (!g) return 'error: no tide';
    let gy = 0;
    try {
      gy = this.ctx.world.groundHeightAt(x, z);
    } catch {
      gy = 0;
    }
    this.collapsePyramid(0, 0, false);
    this.pyrOn = true;
    this.pyrX = x;
    this.pyrZ = z;
    this.pyrBase = gy;
    this.pyrH = 0;
    const mobile = this.ctx.quality.isMobile;
    this.pyrMax = height && height > 0 ? Math.min(120, height) : mobile ? TIDE.pyramidHPhone : this.cap >= 20000 && this.live + this.pourLeft >= 15000 ? TIDE.pyramidHBig : TIDE.pyramidH;
    this.goalX = x;
    this.goalZ = z;
    this.setGoal('pyramid');
    return `${r}tide: building a ${Math.round(this.pyrMax)} m pyramid of people`;
  }

  /** Pyramid climbers this step (called from climbStep for lot −2). */
  private pyramidStep(A: Agents, i: number, h: number): void {
    if (!this.pyrOn) {
      this.fling(A, i, (Math.random() - 0.5) * 4, 1, (Math.random() - 0.5) * 4);
      return;
    }
    this.pyrN++;
    this.climbing++;
    const H = Math.max(0.1, this.pyrMax);
    const ty = this.pyrBase + this.pyrH * A.tm[i];
    const y0 = A.y[i];
    let y = y0;
    if (ty > y) y = Math.min(ty, y + TIDE.climbSpeed * (0.7 + 0.6 * A.seed[i]) * h);
    else y = Math.max(ty, y - 3 * h);
    A.y[i] = y;
    const u = Math.max(0, Math.min(1, (y - this.pyrBase) / H));
    // a cone of bodies, swaying (two sines + the wind), leaning more the higher
    const rad = 1.2 + 5.5 * (1 - u);
    const a = A.seed[i] * 6.2832 + u * 2.5;
    const t = this.t;
    const swx = (Math.sin(t * 0.9) * 0.04 + Math.sin(t * 1.7 + 1) * 0.02) * (y - this.pyrBase);
    const swz = (Math.sin(t * 0.7 + 2) * 0.03 + Math.sin(t * 1.3) * 0.02) * (y - this.pyrBase);
    let x = this.pyrX + Math.cos(a) * rad + swx, z = this.pyrZ + Math.sin(a) * rad + swz;
    // walk / scramble to the spot (≤ 4 m/s), then sway with it
    const ex = x - A.x[i], ez = z - A.z[i];
    const el = len2(ex, ez), mx = 4 * h;
    if (el > mx) {
      x = A.x[i] + (ex / el) * mx;
      z = A.z[i] + (ez / el) * mx;
    }
    A.vx[i] = (x - A.x[i]) / h;
    A.vz[i] = (z - A.z[i]) / h;
    A.vy[i] = (y - y0) / h;
    A.x[i] = x;
    A.z[i] = z;
    A.yaw[i] = Math.atan2(this.pyrX - x, this.pyrZ - z);
  }

  /** Pyramid per step: recruit climbers at the base, grow. */
  private pyramidGrow(A: Agents, g: Grid, h: number): void {
    if (!this.pyrOn) return;
    const need = 20 + this.pyrMax * 12;
    if (this.pyrN >= 15 + this.pyrH * 10) this.pyrH = Math.min(this.pyrMax, this.pyrH + TIDE.pyramidRise * h);
    if (this.pyrN >= need) return;
    // people pressing at the base start up (from the cells within 8 m)
    const c0 = g.cellAt(this.pyrX, this.pyrZ);
    if (c0 < 0) return;
    const R = Math.ceil(8 / g.cs);
    const ci = c0 % g.n, cj = Math.floor(c0 / g.n);
    let k = Math.min(30, need - this.pyrN);
    for (let j = Math.max(0, cj - R); j <= Math.min(g.n - 1, cj + R) && k > 0; j++) {
      for (let ii = Math.max(0, ci - R); ii <= Math.min(g.n - 1, ci + R) && k > 0; ii++) {
        let i = g.head[j * g.n + ii];
        while (i >= 0 && k > 0) {
          if (A.st[i] === ST.run && Math.random() < 0.25) {
            A.st[i] = ST.climb;
            A.lot[i] = -2;
            A.tm[i] = Math.sqrt(Math.random());
            A.mode[i] = MODE.surf; // on shoulders, arms up (moving: the sway is extrapolated)
            A.urgent[i] = 1;
            k--;
          }
          i = A.next[i];
        }
      }
    }
  }

  /** Hit near the pyramid → it topples like a tree along (dx, dz). */
  private collapsePyramid(dx: number, dz: number, fall: boolean): void {
    const A = this.A;
    if (!A || !this.pyrOn) return;
    this.pyrOn = false;
    if (!fall) return;
    const l = len2(dx, dz) || 1;
    dx /= l;
    dz /= l;
    this.ragLeft = 40;
    for (let i = 0; i < A.top; i++) {
      if (A.st[i] !== ST.climb || A.lot[i] !== -2) continue;
      const hgt = Math.max(0, A.y[i] - this.pyrBase);
      const sp = Math.sqrt(2 * G * hgt) * 0.75 + 1;
      this.fling(A, i, dx * sp + (Math.random() - 0.5) * 2, 1 + Math.random() * 2, dz * sp + (Math.random() - 0.5) * 2);
    }
    this.ctx.events.emit('tide.topple', { position: _v.set(this.pyrX, this.pyrBase, this.pyrZ), height: this.pyrH, lot: -2 });
    this.ctx.features.director?.request({ position: new THREE.Vector3(this.pyrX, this.pyrBase + this.pyrH * 0.5, this.pyrZ), kind: 'tide.pyramid', radius: this.pyrH, duration: 5, score: 3 });
    if (this.goal === 'pyramid') this.setGoal('point');
  }

  /** A hit at a LOCAL point with a push direction: does it bring the pyramid down? */
  private pyramidHit(x: number, z: number, y: number, dx: number, dz: number): void {
    if (!this.pyrOn || this.pyrH < 6) return;
    if (len2(x - this.pyrX, z - this.pyrZ) > 8 + 6 || y > this.pyrBase + this.pyrH + 6) return;
    this.collapsePyramid(dx || this.pyrX - x, dz || this.pyrZ - z, true);
  }

  /** One fixed sim step. */
  private step(h: number): void {
    const A = this.A!, g = this.grid!;
    const C = TIDE;
    const st = A.st;
    const t = this.t;
    // pour
    if (this.pourLeft > 0) {
      const k = Math.min(this.pourLeft, Math.max(1, Math.round(C.pourRate * h)));
      const cg = g.cellAt(this.pourX, this.pourZ);
      const gy = cg >= 0 ? g.floorOf(cg) : 0;
      for (let q = 0; q < k; q++) {
        const s = Math.random();
        const a = Math.random() * Math.PI * 2;
        const r = C.pourRing * (0.25 + 0.75 * Math.sqrt(Math.random()));
        const ox = Math.cos(a), oz = Math.sin(a);
        const x = this.pourX + ox * r, z = this.pourZ + oz * r;
        const c = g.cellAt(x, z);
        if (c >= 0 && g.wall[c]) continue;
        const sp = C.pourSpeed * (0.6 + 0.6 * Math.random());
        const i = A.spawn(x, gy + Math.random() * 1.5, z, ox * sp * 0.6 + this.pourDX * sp, oz * sp * 0.6 + this.pourDZ * sp, s, C.runMin, C.runMax);
        if (i < 0) break;
        this.render!.born(i, t);
      }
      this.pourLeft -= k;
      if (this.pourLeft < 0 || A.room === 0) this.pourLeft = 0;
    }
    // density + cell lists
    g.clearDensity();
    const head = g.head, next = A.next;
    const top = A.top;
    for (let i = 0; i < top; i++) {
      const s = st[i];
      if (s !== ST.run && s !== ST.roof && s !== ST.fallen && s !== ST.cheer) continue;
      g.splat(A.x[i], A.z[i], 1);
      const c = g.cellAt(A.x[i], A.z[i]);
      if (c >= 0) {
        next[i] = head[c];
        head[c] = i;
      }
    }
    g.gradient();
    for (const L of g.lots) {
      L.cw = L.cx2 = L.cz2 = L.cl = 0;
      L.load = 0;
    }
    this.climbing = this.onRoofs = this.piled = 0;
    this.pyrN = 0;
    this.maxLayers = 0;
    let fx = 0, fz = 0, fw = 0, spS = 0, spN = 0, fvx = 0, fvz = 0;
    let bx0 = Infinity, bx1 = -Infinity, bz0 = Infinity, bz1 = -Infinity;
    const layer = C.layer, layerH = C.layerH;
    const goalOn = this.goal !== 'none' && !this.draining;
    const P = C.pressure, relax = 1 / Math.max(0.05, C.relax);
    const wander = C.wander;
    // T8-N07-b far band: beyond farBand m from the camera a person moves every other step (2h), alternating halves
    const fb = C.farBand > 0 ? C.farBand * C.farBand : Infinity;
    const par = this.stepN++ & 1;
    const camX = this.camX, camZ = this.camZ;
    const h1 = h;
    for (let i = 0; i < top; i++) {
      const s = st[i];
      if (s === ST.none) continue;
      let x = A.x[i], z = A.z[i];
      const c = g.cellAt(x, z);
      if (c < 0) {
        // outside the grid (a re-centre left it behind): fade out
        if (A.end[i] === 0) {
          A.end[i] = t + 0.6;
          A.urgent[i] = 1;
        } else if (t >= A.end[i]) A.kill(i);
        continue;
      }
      if (A.end[i] > 0 && t >= A.end[i]) {
        A.kill(i);
        continue;
      }
      const prevMode = A.mode[i];
      if (this.draining && A.end[i] === 0 && s !== ST.run && s !== ST.roof) {
        A.end[i] = t + 1.5 + hash1(i, 5.7) * TIDE.drainS * 0.5;
        A.urgent[i] = 1;
      }
      if (s === ST.fly) {
        A.vy[i] -= G * h;
        x += A.vx[i] * h;
        z += A.vz[i] * h;
        let y = A.y[i] + A.vy[i] * h;
        const cc = g.cellAt(x, z);
        if (cc < 0 || (g.wall[cc] && y < g.top[cc])) {
          // hit a wall: drop down it
          x = A.x[i];
          z = A.z[i];
          A.vx[i] *= -0.2;
          A.vz[i] *= -0.2;
        }
        const c2 = cc >= 0 ? cc : c;
        const fl = (g.wall[c2] ? g.top[c2] : g.floorOf(c2)) + Grid.pileH(g.dens[c2], layer, layerH) * A.frac[i];
        if (y <= fl && A.vy[i] < 0) {
          y = fl;
          st[i] = ST.fallen;
          A.tm[i] = 2 + hash1(i, t) * 3;
          A.vx[i] = A.vz[i] = A.vy[i] = 0;
          A.mode[i] = MODE.fallen;
          A.urgent[i] = 1;
        }
        A.x[i] = x;
        A.z[i] = z;
        A.y[i] = y;
        continue;
      }
      if (s === ST.climb) {
        this.climbStep(A, g, i, h);
        continue;
      }
      if (s === ST.fallen) {
        A.tm[i] -= h;
        if (A.tm[i] <= 0 && !this.draining) {
          st[i] = ST.run;
          A.urgent[i] = 1;
        }
        // lying people ride the pile height
        const fl = g.floorOf(c) + Grid.pileH(g.dens[c], layer, layerH) * A.frac[i] * 0.5;
        A.y[i] = A.y[i] + (fl - A.y[i]) * Math.min(1, h * 4);
        continue;
      }
      if (s === ST.cheer) continue;
      // ── run / roof ──
      const roof = s === ST.roof;
      const lw = roof ? A.lot[i] + 1 : 0;
      if (roof && (g.wall[c] !== lw || g.lots[A.lot[i]]?.fallen)) {
        // the roof went away under them
        this.fling(A, i, A.vx[i], 2, A.vz[i]);
        continue;
      }
      const d = g.dens[c];
      const layers = d / layer;
      if (layers > this.maxLayers) this.maxLayers = layers;
      if (layers > 2) this.piled++;
      if (roof) {
        this.onRoofs++;
        const L = g.lots[A.lot[i]];
        if (L) L.load++;
      }
      let hs = h1;
      this.stepK = 1;
      if ((x - camX) * (x - camX) + (z - camZ) * (z - camZ) > fb && !this.draining) {
        if ((i & 1) === par) {
          if (x < bx0) bx0 = x;
          if (x > bx1) bx1 = x;
          if (z < bz0) bz0 = z;
          if (z > bz1) bz1 = z;
          continue;
        }
        hs = h1 * 2;
        this.stepK = 2;
      }
      let dsx = 0, dsz = 0;
      if (this.draining) {
        A.tm[i] -= hs;
        if (A.tm[i] <= 0) {
          st[i] = ST.cheer;
          A.mode[i] = MODE.cheer;
          A.end[i] = t + 2.5 + hash1(i, 9.1) * 2;
          A.vx[i] = A.vz[i] = 0;
          A.urgent[i] = 1;
          continue;
        }
      } else if (goalOn && !roof) {
        const dv = g.dir[c];
        let gx = 0, gz = 0;
        if (dv < 8) {
          gx = DIRX[dv];
          gz = DIRZ[dv];
        } else if (dv === 8 || !g.fieldReady || dv === 255) {
          // at the goal (or no field yet): press toward the goal point (lot / pyramid), mill on a point
          const ex = (this.goal === 'lead' ? this.leadX : this.goalX) - x, ez = (this.goal === 'lead' ? this.leadZ : this.goalZ) - z;
          const el = len2(ex, ez);
          const press = this.goal === 'lot' || this.goal === 'pyramid' || dv !== 8;
          if (el > 1 && press) {
            gx = ex / el;
            gz = ez / el;
          }
        }
        const sp = A.speed[i] * (g.water[c] ? C.swimK : 1);
        dsx = gx * sp;
        dsz = gz * sp;
      }
      // wander (per person, slow)
      const sd = A.seed[i] * 60;
      const wx = Math.cos(sd + t * 0.7) * wander, wz = Math.sin(sd * 1.3 + t * 0.6) * wander;
      let vx = A.vx[i], vz = A.vz[i];
      vx += ((dsx - vx) * relax - P * g.gx[c] + wx) * hs;
      vz += ((dsz - vz) * relax - P * g.gz[c] + wz) * hs;
      const vmax = C.maxSpeed * (g.water[c] ? 0.4 : 1);
      const vl = len2(vx, vz);
      if (vl > vmax) {
        vx *= vmax / vl;
        vz *= vmax / vl;
      }
      // move, blocked by walls / cliffs / roof edges
      let nx = x + vx * hs, nz = z + vz * hs;
      let nc = g.cellAt(nx, nz);
      if (nc !== c) {
        const blocked = nc < 0 || this.blocked(g, c, nc, lw, d);
        if (blocked) {
          if (nc >= 0 && !roof && g.wall[nc]) this.contact(g, g.wall[nc] - 1, x, z, layers, A, i, nc);
          const cx = g.cellAt(nx, z), cz = g.cellAt(x, nz);
          if (cx >= 0 && (cx === c || !this.blocked(g, c, cx, lw, d))) {
            nz = z;
            vz *= -0.15;
            nc = cx;
          } else if (cz >= 0 && (cz === c || !this.blocked(g, c, cz, lw, d))) {
            nx = x;
            vx *= -0.15;
            nc = cz;
          } else {
            nx = x;
            nz = z;
            vx *= -0.2;
            vz *= -0.2;
            nc = c;
          }
          if (st[i] === ST.climb) {
            A.x[i] = x;
            A.z[i] = z;
            continue;
          }
        }
      }
      A.x[i] = nx;
      A.z[i] = nz;
      A.vx[i] = vx;
      A.vz[i] = vz;
      // height: the floor (or the roof) + the pile
      const wet = !roof && g.water[nc] === 1;
      const base = roof ? g.top[nc] : g.floorOf(nc);
      const ph = Grid.pileH(g.dens[nc], layer, layerH);
      const ty = wet ? base - 1.25 + Math.min(ph, 2) * 0.3 : base + ph * A.frac[i];
      const y0 = A.y[i];
      let y = y0;
      if (ty > y) y = Math.min(ty, y + 6 * hs);
      else y = Math.max(ty, y - 12 * hs);
      A.y[i] = y;
      A.vy[i] = (y - y0) / hs;
      // pose
      let m: number = MODE.run;
      if (wet) m = MODE.swim;
      else if (layers > 1.6 && A.frac[i] > 0.62) m = MODE.surf;
      else if (layers > 1.25) m = MODE.push;
      if (m !== prevMode) {
        A.mode[i] = m;
        A.urgent[i] = 1;
      }
      if (vl > 0.3) A.yaw[i] = Math.atan2(vx, vz);
      spS += vl;
      spN++;
      // the front: where the crowd runs fastest along its goal
      const w = vl * vl;
      if (w > 9) {
        fx += nx * w;
        fz += nz * w;
        fvx += vx * w;
        fvz += vz * w;
        fw += w;
      }
      if (nx < bx0) bx0 = nx;
      if (nx > bx1) bx1 = nx;
      if (nz < bz0) bz0 = nz;
      if (nz > bz1) bz1 = nz;
    }
    this.bx0 = bx0;
    this.bx1 = bx1;
    this.bz0 = bz0;
    this.bz1 = bz1;
    if (fw > 0) {
      this.fvx = fvx / fw;
      this.fvz = fvz / fw;
    }
    if (fw > 0) {
      const k = Math.min(1, h * 2);
      if (this.frontW <= 0) {
        this.frontX = fx / fw;
        this.frontZ = fz / fw;
      } else {
        this.frontX += (fx / fw - this.frontX) * k;
        this.frontZ += (fz / fw - this.frontZ) * k;
      }
      this.frontW = fw;
    } else this.frontW = 0;
    this.meanSpeed = spN ? spS / spN : 0;
    this.lotsStep(g, h);
    this.pyramidGrow(A, g, h);
  }

  private blocked(g: Grid, c: number, nc: number, lw: number, d: number): boolean {
    if (g.wall[nc] !== lw) return true;
    if (lw) return false;
    if (!g.known[nc] || !g.known[c]) return false;
    // a cliff (the pile helps climbing a step)
    const step = g.floor[nc] - g.floor[c] - Grid.pileH(d, TIDE.layer, TIDE.layerH);
    return step > TIDE.slope * g.cs;
  }

  /** Someone pressed against lot li's facade from (x, z) with `layers` of pile behind them. */
  private contact(g: Grid, li: number, x: number, z: number, layers: number, A: Agents, i: number, wc: number): void {
    const L = g.lots[li];
    if (!L || L.fallen) return;
    L.cw++;
    L.cx2 += x;
    L.cz2 += z;
    if (layers > L.cl) L.cl = layers;
    L.touchT = this.t;
    if (layers < TIDE.climbLayers || A.frac[i] < 0.35) return;
    const chance = TIDE.climbChance * this.stepK * layers * (this.goal === 'lot' && li === this.goalLot ? 1 : 0.35);
    if (Math.random() > chance) return;
    // start climbing: face the wall
    const wx = g.x0 + ((wc % g.n) + 0.5) * g.cs, wz = g.z0 + (Math.floor(wc / g.n) + 0.5) * g.cs;
    A.st[i] = ST.climb;
    A.lot[i] = li;
    A.yaw[i] = Math.atan2(wx - x, wz - z);
    A.vx[i] = A.vz[i] = 0;
    A.mode[i] = MODE.climb;
    A.tm[i] = 0.25 + 0.75 * Math.sqrt(A.frac[i]);
    A.urgent[i] = 1;
  }

  private climbStep(A: Agents, g: Grid, i: number, h: number): void {
    if (A.lot[i] === -2) {
      this.pyramidStep(A, i, h);
      return;
    }
    const L = g.lots[A.lot[i]];
    if (!L || L.fallen) {
      this.fling(A, i, -Math.sin(A.yaw[i]) * 2, 1, -Math.cos(A.yaw[i]) * 2);
      return;
    }
    this.climbing++;
    L.load++;
    const H = L.top - L.base;
    const reach = L.roof ? H : Math.min(L.front, H) * A.tm[i];
    const ty = L.base + reach;
    const y0 = A.y[i];
    let y = y0;
    if (ty > y) y = Math.min(ty, y + TIDE.climbSpeed * (0.7 + 0.6 * A.seed[i]) * h);
    else y = Math.max(ty, y - 3 * h);
    A.y[i] = y;
    const vy = (y - y0) / h;
    if (Math.abs(vy - A.vy[i]) > 0.5) A.urgent[i] = 1;
    A.vy[i] = vy;
    // over the parapet: onto the roof
    if (L.roof && y >= L.top - 0.4) {
      const fx = Math.sin(A.yaw[i]), fz = Math.cos(A.yaw[i]);
      for (let k = 1; k <= 3; k++) {
        const nx = A.x[i] + fx * g.cs * k, nz = A.z[i] + fz * g.cs * k;
        const c = g.cellAt(nx, nz);
        if (c >= 0 && g.wall[c] === A.lot[i] + 1) {
          A.x[i] = nx;
          A.z[i] = nz;
          A.y[i] = g.top[c];
          A.vy[i] = 0;
          A.st[i] = ST.roof;
          A.mode[i] = MODE.cheer;
          A.vx[i] = fx * 2;
          A.vz[i] = fz * 2;
          A.urgent[i] = 1;
          return;
        }
      }
    }
  }

  /** Per step: climb fronts, glass, the topple. */
  private lotsStep(g: Grid, h: number): void {
    const C = TIDE;
    for (let li = 0; li < g.lots.length; li++) {
      const L = g.lots[li];
      if (L.fallen) continue;
      const H = L.top - L.base;
      if (L.cl >= C.climbLayers) {
        L.front = Math.min(H, L.front + C.climbRate * (L.cl - C.climbLayers + 1) * h);
        if (L.front >= H - 0.3 && !L.roof) {
          L.roof = true;
          this.ctx.events.emit('tide.roof', { position: _v.set(L.cx, L.top, L.cz), height: H });
        }
      } else if (this.t - L.touchT > 5 && L.front > 0 && !L.roof) L.front = Math.max(0, L.front - 0.3 * h);
      // glass bursts at the front every N floors
      if (L.front > 0 && L.front >= L.glassAt && L.cw > 0) {
        const step = L.floorH * C.glassFloors;
        L.glassAt = L.front + step;
        _v.set(L.cx2 / L.cw, L.base + L.front, L.cz2 / L.cw);
        try {
          this.ctx.glass?.shatterSphere(_v, step * 0.9, { speed: 80, source: 'tide' });
        } catch {
          /* glass */
        }
        this.ctx.events.emit('tide.climb', { position: _v, height: L.front, lot: L.id });
      }
      // a deep pile against the ground floor caves doors and shopfronts in (D01 impact)
      if (L.cl > 4 && L.cw > 0 && this.t - L.dmgT > 2) {
        L.dmgT = this.t;
        _v.set(L.cx2 / L.cw, L.base + 1.5, L.cz2 / L.cw);
        try {
          this.ctx.damage?.apply({ position: _v, radius: 4, impulse: 1 + L.cl * 0.3, kind: 'impact', source: 'tide' });
        } catch {
          /* d01 */
        }
      }
      // overloaded: it comes down toward the crowd
      if (L.load > 40 && L.load >= C.toppleK * Math.max(10, H) * (this.cap / 20000)) this.topple(g, li, L);
    }
  }

  private topple(g: Grid, li: number, L: TideLot): void {
    const A = this.A!;
    // lean toward the crowd's mean side
    let sx = 0, sz = 0, n = 0;
    for (let i = 0; i < A.top; i++) {
      if (A.lot[i] !== li || (A.st[i] !== ST.climb && A.st[i] !== ST.roof)) continue;
      sx += A.x[i];
      sz += A.z[i];
      n++;
    }
    let dx = n ? sx / n - L.cx : 1, dz = n ? sz / n - L.cz : 0;
    const dl = len2(dx, dz) || 1;
    dx /= dl;
    dz /= dl;
    const deg = (Math.atan2(dx, -dz) * 180) / Math.PI;
    let r = '';
    try {
      r = this.ctx.commands.exec(`collapse topple ${L.id} set ${L.set} dir ${deg.toFixed(1)}`);
    } catch (err) {
      r = `error: ${String(err)}`;
    }
    L.fallen = true;
    this.toppled++;
    this.clearQ.push({ li, at: this.t + 9 });
    // everyone on it rides the fall: thrown along the lean, the first ones as C03 bodies
    this.ragLeft = 40;
    const H = L.top - L.base;
    for (let i = 0; i < A.top; i++) {
      if (A.lot[i] !== li || (A.st[i] !== ST.climb && A.st[i] !== ST.roof)) continue;
      const up = (A.y[i] - L.base) / Math.max(1, H);
      const sp = 3 + 14 * up * Math.random();
      this.fling(A, i, dx * sp, 2 + 4 * Math.random(), dz * sp);
    }
    this.ctx.events.emit('tide.topple', { position: _v.set(L.cx, L.base, L.cz), height: H, lot: L.id });
    const dir = this.ctx.features.director;
    if (dir) dir.request({ position: new THREE.Vector3(L.cx, L.base + H * 0.6, L.cz), kind: 'tide.topple', radius: H, duration: 7, score: 4 });
    if (r.startsWith('error')) {
      // no D03 topple (budget / not live): pancake it through D02
      try {
        this.ctx.cityDamage?.collapse(L.set, L.id);
      } catch {
        /* d02 */
      }
    }
  }

  /** Throw person i (a C03 body while the budget lasts, else a GPU tumble). */
  private fling(A: Agents, i: number, vx: number, vy: number, vz: number): void {
    if (this.ragLeft > 0 && this.launch(A, i, vx, vy + 2, vz)) {
      this.ragLeft--;
      return;
    }
    A.st[i] = ST.fly;
    A.mode[i] = MODE.fly;
    A.vx[i] = vx;
    A.vy[i] = vy;
    A.vz[i] = vz;
    A.lot[i] = -1;
    A.urgent[i] = 1;
  }

  /** A C03 ragdoll in place of person i (the person leaves the tide). */
  private launch(A: Agents, i: number, vx: number, vy: number, vz: number): boolean {
    const rag = this.ctx.ragdolls;
    if (!rag) return false;
    let id = -1;
    try {
      id = rag.launch({
        seed: (A.seed[i] * 1e6) | 0,
        from: { x: A.x[i], y: A.y[i], z: A.z[i], yaw: A.yaw[i], clip: 'run', t: A.seed[i] },
        velocity: _v2.set(vx, vy, vz),
        spin: _v.set((Math.random() - 0.5) * 8, (Math.random() - 0.5) * 4, (Math.random() - 0.5) * 8),
        source: 'other',
        soot: A.soot[i] > 0.02 ? A.soot[i] : undefined,
      });
    } catch {
      id = -1;
    }
    if (id < 0) return false;
    this.ragdolls++;
    A.kill(i);
    return true;
  }

  // ─────────────────────────────── hits ───────────────────────────────

  /**
   * What ploughs through the tide: the player (its handoff; the car's chassis or the nearest scanned body gives the
   * drag a mass) every frame, plus up to 16 other dynamic bodies > 400 kg (one broad Rapier query over the tide every
   * 0.1 s: traffic, trucks, wrecks, spawned cars) swept from their last position. Slow bodies in a deep pile float on
   * it and drift with the crowd (≤ `carried`).
   */
  private plough(dt: number): void {
    const ctx = this.ctx;
    if (dt <= 0) return;
    const hd = ctx.control.handoff(_hd);
    const p = hd.position, v = hd.velocity;
    const px = p.x, pz = p.z;
    const sx = Number.isFinite(this.prevX) ? this.prevX : px, sz = Number.isFinite(this.prevZ) ? this.prevZ : pz;
    this.prevX = px;
    this.prevZ = pz;
    // the broad scan (10 Hz)
    this.scanT -= dt;
    if (this.scanT <= 0) {
      this.scanT = 0.1;
      this.scan(px, pz);
    }
    const mode = ctx.game.mode;
    const own = mode === 'car' ? ctx.vehicle.chassis : this.ownBody;
    if (!this.carriedNow) {
      const r = mode === 'car' ? 2.3 : mode === 'foot' ? 0.8 : own ? this.radiusOf(own.mass()) : 3;
      this.sweep(sx, sz, px, p.y, pz, v.x, v.z, r, own, dt);
    }
    if (own && len2(v.x, v.z) < 4) this.floatBody(own, this.grid!, dt);
    // the other movers
    const world = ctx.physics.world;
    for (let k = 0; k < this.moverN; k++) {
      const body = world.getRigidBody(this.movers[k * 3]);
      if (!body || body.isSleeping()) continue;
      const t = body.translation(_rt);
      const lv = body.linvel(_rv);
      const ox = this.movers[k * 3 + 1], oz = this.movers[k * 3 + 2];
      this.movers[k * 3 + 1] = t.x;
      this.movers[k * 3 + 2] = t.z;
      const sp = len2(lv.x, lv.z);
      if (sp >= TIDE.hitSpeed) this.sweep(ox, oz, t.x, t.y, t.z, lv.x, lv.z, this.radiusOf(body.mass()), body, dt);
      else if (sp < 4) this.floatBody(body, this.grid!, dt);
    }
  }

  private radiusOf(mass: number): number {
    return 1.2 + 0.95 * Math.cbrt(Math.max(0.2, mass / 1000));
  }

  /** Dynamic bodies > 400 kg over the tide (≤ `carried`), the player's own body (nearest within 4 m of the handoff). */
  private scan(px: number, pz: number): void {
    const A = this.A!, ctx = this.ctx;
    this.ownBody = null;
    this.moverN = 0;
    if (A.live === 0 || this.bx1 < this.bx0) return;
    const hx = (this.bx1 - this.bx0) / 2 + 6, hz = (this.bz1 - this.bz0) / 2 + 6;
    if (!this.cuboid || Math.abs(this.cubH.x - hx) > 2 || Math.abs(this.cubH.z - hz) > 2) {
      this.cuboid = new RAPIER.Cuboid(hx + 2, 60, hz + 2);
      this.cubH.x = hx;
      this.cubH.z = hz;
    }
    const c = this.grid!.cellAt((this.bx0 + this.bx1) / 2, (this.bz0 + this.bz1) / 2);
    const cy = c >= 0 ? this.grid!.floorOf(c) : 0;
    _v.set((this.bx0 + this.bx1) / 2, cy + 20, (this.bz0 + this.bz1) / 2);
    this.foundN = 0;
    try {
      ctx.physics.world.intersectionsWithShape(_v, _rot, this.cuboid, this.onCollider, RAPIER.QueryFilterFlags.EXCLUDE_FIXED | RAPIER.QueryFilterFlags.EXCLUDE_SENSORS);
    } catch {
      return;
    }
    const world = ctx.physics.world;
    const player = ctx.game.mode === 'car' ? ctx.vehicle.chassis : null;
    let bestD = 16;
    const cap = Math.min(TIDE.carried, this.movers.length / 3);
    for (let k = 0; k < this.foundN; k++) {
      const body = world.getRigidBody(this.found[k]);
      if (!body || body === player || !body.isDynamic() || body.isSleeping()) continue;
      const m = body.mass();
      if (m < 400) continue;
      const t = body.translation(_rt);
      const dp = (t.x - px) ** 2 + (t.z - pz) ** 2;
      if (dp < bestD) {
        // the body you drive (truck, bus, tank…): the player's sweep uses it
        bestD = dp;
        this.ownBody = body;
        continue;
      }
      if (this.moverN >= cap) continue;
      const o = this.moverN * 3;
      this.movers[o] = body.handle;
      this.movers[o + 1] = t.x;
      this.movers[o + 2] = t.z;
      this.moverN++;
    }
  }

  private readonly onCollider = (col: RAPIER_T.Collider): boolean => {
    if (this.foundN >= this.found.length) return false;
    const body = col.parent();
    if (!body || body.isFixed()) return true;
    if ((col.collisionGroups() >>> 16) & GR.NPC) return true;
    const h = body.handle;
    for (let k = 0; k < this.foundN; k++) if (this.found[k] === h) return true;
    this.found[this.foundN++] = h;
    return true;
  };

  /** One swept mover (segment s → p, radius r, velocity v): bow wave, ragdolls, drag on its body. */
  private sweep(sx: number, sz: number, px: number, py: number, pz: number, vx: number, vz: number, r: number, body: RAPIER_T.RigidBody | null, dt: number): void {
    const A = this.A!, g = this.grid!;
    const speed = len2(vx, vz);
    if (speed < TIDE.hitSpeed) return;
    const c0 = g.cellAt(px, pz);
    if (c0 < 0) return;
    const ex = px - sx, ez = pz - sz;
    const el2 = ex * ex + ez * ez;
    const R = r + 2.5;
    const i0 = Math.max(0, Math.floor((Math.min(sx, px) - R - g.x0) / g.cs)), i1 = Math.min(g.n - 1, Math.floor((Math.max(sx, px) + R - g.x0) / g.cs));
    const j0 = Math.max(0, Math.floor((Math.min(sz, pz) - R - g.z0) / g.cs)), j1 = Math.min(g.n - 1, Math.floor((Math.max(sz, pz) + R - g.z0) / g.cs));
    if ((i1 - i0 + 1) * (j1 - j0 + 1) > 400) return;
    const ux = vx / speed, uz = vz / speed;
    this.pyramidHit(px, pz, py, ux, uz);
    this.ragLeft = TIDE.hitRagdolls;
    let hits = 0;
    for (let j = j0; j <= j1; j++) {
      for (let ii = i0; ii <= i1; ii++) {
        let i = g.head[j * g.n + ii];
        while (i >= 0) {
          const nxt = A.next[i];
          const s = A.st[i];
          if (s === ST.run || s === ST.fallen || s === ST.cheer) {
            const ax = A.x[i] - sx, az = A.z[i] - sz;
            let k = el2 > 1e-6 ? (ax * ex + az * ez) / el2 : 0;
            if (k < 0) k = 0;
            else if (k > 1) k = 1;
            const qx = A.x[i] - (sx + ex * k), qz = A.z[i] - (sz + ez * k);
            const d = len2(qx, qz);
            const dy = A.y[i] - py;
            if (d < R && dy > -2.5 - r * 0.3 && dy < 3.5) {
              const nl = d || 1;
              const nx = d > 1e-3 ? qx / nl : -uz, nz = d > 1e-3 ? qz / nl : ux;
              if (d < r) {
                hits++;
                const up = 3 + Math.random() * 5 + speed * 0.12;
                if (this.ragLeft > 0 && Math.random() < 0.6 && this.launch(A, i, vx * (0.7 + 0.4 * Math.random()) + nx * 3, up, vz * (0.7 + 0.4 * Math.random()) + nz * 3)) this.ragLeft--;
                // the bow wave: sprayed sideways and up
                else this.fling(A, i, nx * speed * 0.45 + vx * 0.45, up * 0.8, nz * speed * 0.45 + vz * 0.45);
              } else if (s === ST.run) {
                // shoved aside
                A.vx[i] += nx * speed * 0.35;
                A.vz[i] += nz * speed * 0.35;
                A.urgent[i] = 1;
              }
            }
          }
          i = nxt;
        }
      }
    }
    if (hits === 0) return;
    this.ctx.events.emit('tide.hit', { position: _v.set(px, py, pz), count: hits, speed });
    if (!body) return;
    // drag ∝ the people pushed (capped at dragMaxG): a bus keeps going, a car stalls in a deep pile
    const m = body.mass();
    const dens = g.densAt(px, pz);
    const f = Math.min(TIDE.dragMaxG * G * m, TIDE.drag * Math.max(dens, hits * 0.4) * speed * speed * r * 2);
    const J = f * dt;
    _imp.x = -ux * J;
    _imp.y = 0;
    _imp.z = -uz * J;
    try {
      body.applyImpulse(_imp, true);
    } catch {
      /* body gone */
    }
  }

  private floatBody(body: RAPIER_T.RigidBody, g: Grid, dt: number): void {
    const t = body.translation(_rt);
    const c = g.cellAt(t.x, t.z);
    if (c < 0 || g.wall[c]) return;
    const d = g.dens[c];
    if (d / TIDE.layer < TIDE.surfLayers + 1) return;
    const surf = g.floorOf(c) + Grid.pileH(d, TIDE.layer, TIDE.layerH);
    if (t.y > surf + 0.5) return;
    const m = body.mass();
    const lv = body.linvel(_rv);
    // buoyancy toward the surface + the crowd's flow
    const k = Math.min(1, (surf + 0.5 - t.y) / 1.5);
    _imp.x = (this.flowX(g, c) - lv.x) * m * 0.8 * dt;
    _imp.y = (G * 1.2 * k - lv.y * 0.8) * m * dt;
    _imp.z = (this.flowZ(g, c) - lv.z) * m * 0.8 * dt;
    try {
      body.applyImpulse(_imp, true);
    } catch {
      /* body gone */
    }
  }

  /** Mean crowd velocity in cell c (from its linked list, ≤ 8 people). */
  flowX(g: Grid, c: number): number {
    return this.flow(g, c, 0);
  }
  flowZ(g: Grid, c: number): number {
    return this.flow(g, c, 1);
  }
  private flow(g: Grid, c: number, axis: number): number {
    const A = this.A!;
    let i = g.head[c], s = 0, n = 0;
    while (i >= 0 && n < 8) {
      s += axis ? A.vz[i] : A.vx[i];
      n++;
      i = A.next[i];
    }
    return n ? s / n : 0;
  }

  /** A blast: a crater in the tide (thrown outward, the inner ones as C03 bodies; big ones vaporise the core). */
  blast(pos: THREE.Vector3, radius: number): void {
    const A = this.A;
    if (!A || A.live === 0 || !(radius > 0)) return;
    // dedupe the D01 hit + its legacy event
    if (this.t - this.lastBlastT < 0.05 && len2(pos.x - this.lastBlastX, pos.z - this.lastBlastZ) < 2) return;
    this.lastBlastT = this.t;
    this.lastBlastX = pos.x;
    this.lastBlastZ = pos.z;
    const R = radius * 1.6, R2 = R * 2;
    this.pyramidHit(pos.x, pos.z, pos.y, this.pyrX - pos.x, this.pyrZ - pos.z);
    this.ragLeft = TIDE.blastRagdolls;
    const core = radius >= 60 ? R * 0.35 : 0;
    const vmax = Math.min(60, blastSpeed(radius) * 1.3);
    let n = 0;
    for (let i = 0; i < A.top; i++) {
      const s = A.st[i];
      if (s === ST.none) continue;
      const dx = A.x[i] - pos.x, dz = A.z[i] - pos.z, dy = A.y[i] - pos.y;
      if (Math.abs(dx) > R2 || Math.abs(dz) > R2) continue;
      const d = Math.sqrt(dx * dx + dz * dz + dy * dy * 0.5);
      if (d > R2) continue;
      const l = len2(dx, dz) || 1;
      const ux = dx / l, uz = dz / l;
      if (d < core) {
        A.kill(i);
        n++;
        continue;
      }
      // soot: charcoal at the core, a dusting at the knocked-flat edge
      const sk = TIDE.sootBlast * Math.min(1, 1.25 * (1 - d / R2));
      if (sk > A.soot[i]) {
        A.soot[i] = sk;
        A.urgent[i] = 1;
      }
      if (d < R) {
        const k = 1 - d / R;
        const sp = 4 + vmax * k * (0.7 + 0.5 * Math.random());
        if (s === ST.climb || s === ST.roof) A.lot[i] = -1;
        this.fling(A, i, ux * sp, sp * (0.5 + 0.4 * Math.random()), uz * sp);
        n++;
      } else if (s === ST.run || s === ST.cheer) {
        // knocked flat by the push
        A.st[i] = ST.fallen;
        A.mode[i] = MODE.fallen;
        A.tm[i] = 1.5 + Math.random() * 3;
        A.vx[i] = ux * 2;
        A.vz[i] = uz * 2;
        A.urgent[i] = 1;
      }
    }
    if (n > 0) this.ctx.events.emit('tide.hit', { position: pos, count: n, speed: vmax });
  }

  /** A beam cuts a trench along the segment. */
  beam(start: THREE.Vector3, dir: THREE.Vector3, len: number, radius: number): void {
    const A = this.A;
    if (!A || A.live === 0) return;
    const r = Math.max(2, radius) + 2;
    if (this.pyrOn) {
      // the beam's closest approach to the spire's axis
      const ex = this.pyrX - start.x, ez = this.pyrZ - start.z;
      const dl0 = len2(dir.x, dir.z) || 1;
      const k = Math.max(0, Math.min(len, (ex * dir.x + ez * dir.z) / dl0));
      this.pyramidHit(start.x + (dir.x / dl0) * k, start.z + (dir.z / dl0) * k, start.y, dir.x, dir.z);
    }
    this.ragLeft = TIDE.hitRagdolls;
    const dl = Math.sqrt(dir.x * dir.x + dir.y * dir.y + dir.z * dir.z) || 1;
    const ux = dir.x / dl, uy = dir.y / dl, uz = dir.z / dl;
    for (let i = 0; i < A.top; i++) {
      const s = A.st[i];
      if (s === ST.none || s === ST.fly) continue;
      const ax = A.x[i] - start.x, ay = A.y[i] + 1 - start.y, az = A.z[i] - start.z;
      const k = ax * ux + ay * uy + az * uz;
      if (k < 0 || k > len) continue;
      const qx = ax - ux * k, qy = ay - uy * k, qz = az - uz * k;
      if (qx * qx + qy * qy + qz * qz > r * r) continue;
      const ql = len2(qx, qz) || 1;
      if (A.soot[i] < 0.85) A.soot[i] = 0.85;
      this.fling(A, i, (qx / ql) * 9 + ux * 12, 5 + Math.random() * 6, (qz / ql) * 9 + uz * 12);
    }
  }

  /** D02 took a lot down: its cells open (the crowd floods the ruins). */
  private lotDown(set: string, id: number): void {
    const g = this.grid;
    if (!g) return;
    const li = g.lotIndex(set, id);
    if (li < 0 || g.lots[li].fallen) return;
    g.clearLot(li);
    const A = this.A!;
    for (let i = 0; i < A.top; i++) if (A.lot[i] === li && (A.st[i] === ST.climb || A.st[i] === ST.roof)) this.fling(A, i, 0, 1, 0);
    if (this.goal === 'lot' && this.goalLot === li) this.setGoal('point');
  }

  // ─────────────────────────────── grid follow ───────────────────────────────

  private recentre(): void {
    const A = this.A!, g = this.grid!;
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (let i = 0; i < A.top; i++) {
      if (A.st[i] === ST.none) continue;
      const x = A.x[i], z = A.z[i];
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (z < z0) z0 = z;
      if (z > z1) z1 = z;
    }
    if (this.pourLeft > 0) {
      x0 = Math.min(x0, this.pourX);
      x1 = Math.max(x1, this.pourX);
      z0 = Math.min(z0, this.pourZ);
      z1 = Math.max(z1, this.pourZ);
    }
    if (x0 > x1) return;
    const m = g.cs * 10;
    const gx1 = g.x0 + g.size, gz1 = g.z0 + g.size;
    if (x0 > g.x0 + m && x1 < gx1 - m && z0 > g.z0 + m && z1 < gz1 - m) return;
    // the crowd's centre (clamped toward its bulk when it outgrew the grid)
    const cx = (x0 + x1) / 2, cz = (z0 + z1) / 2;
    if (len2(cx - (g.x0 + g.size / 2), cz - (g.z0 + g.size / 2)) < g.cs * 4) return;
    let gy = 0;
    try {
      gy = this.ctx.world.groundHeightAt(cx, cz);
    } catch {
      gy = 0;
    }
    g.centre(cx, cz, gy);
    g.rasterBuildings();
    if (this.goal !== 'none') this.setGoal(this.goal);
  }

  private onShift(dx: number, dz: number): void {
    this.A?.shift(dx, dz);
    this.grid?.shift(dx, dz);
    this.pourX -= dx;
    this.pourZ -= dz;
    this.goalX -= dx;
    this.goalZ -= dz;
    this.leadX -= dx;
    this.leadZ -= dz;
    this.frontX -= dx;
    this.frontZ -= dz;
    this.prevX -= dx;
    this.prevZ -= dz;
    this.lastBlastX -= dx;
    this.lastBlastZ -= dz;
    this.pyrX -= dx;
    this.pyrZ -= dz;
    this.render?.all();
    const A = this.A;
    if (A) A.urgent.fill(1, 0, A.top);
  }

  dispose(): void {
    if (this.ctx.walker.carrier === this.carrierFn) this.ctx.walker.carrier = null;
    for (const o of this.offs) o();
    this.offs.length = 0;
    this.ctx.tasks.cancel('tide');
    this.hands?.dispose(this.render);
    if (this.ctx.hero?.carrier === this.carrierFn) this.ctx.hero.carrier = null;
    this.render?.dispose();
    this.root.removeFromParent();
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** T8-N07: people hit by a vehicle / blast (LOCAL, REUSED vector). */
    'tide.hit': { position: THREE.Vector3; count: number; speed: number };
    /** T8-N07: a climb front passed another 3 floors (glass burst). */
    'tide.climb': { position: THREE.Vector3; height: number; lot: number };
    /** T8-N07: the climbers reached a roof. */
    'tide.roof': { position: THREE.Vector3; height: number };
    /** T8-N07: the player started / stopped crowd-surfing. */
    'tide.surf': { on: boolean };
    /** T8-N07: a tower overloaded by the tide topples (lot −2 = the human pyramid). */
    'tide.topple': { position: THREE.Vector3; height: number; lot: number };
  }
}
