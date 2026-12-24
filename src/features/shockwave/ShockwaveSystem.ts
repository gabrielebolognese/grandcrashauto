import * as THREE from 'three';
import { G, RAPIER, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { CONFIG } from '../../config';
import { DAMAGE } from '../damage/config';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { DamageInput } from '../damage/types';
import type { FxKit } from '../../fx/kit';
import { count, rnd } from '../../fx/kit';
import { CELL, RAMP } from '../../fx/textures';
import type { BlastKit } from '../../fx/blast/Blast';
import { SHOCK, SHOCK_TIERS, type ShockTierName } from './config';
import { RING_SEG, RING_VPR, SHELL_CAP, ShockRings, ShockShells } from './RingMesh';
import type { ShockSpawn, ShockWaveInfo, ShockwaveApi } from './types';
import { len2, len3 } from '../../npc/nogc';
import { onStructure } from '../../fx/water/standing';

/**
 * F02 · Shockwaves (`ctx.features.shockwave`). A blast is a wall of air: a ground ring (one ribbon for every wave,
 * sampling the ground each frame under a time budget), a dust wall (fx main pool puffs along the front, surface
 * coloured), an air shell (instanced fresnel spheres), a condensation ring (huge / nuke; medium over water, in rain or
 * fog), and what the front does when it gets there: pushes bodies in order of distance (ONE shape query at spawn →
 * insertion-sorted typed arrays, popped every fixed step), throws C03 ragdolls, knocks NPCs (C04 staggers by
 * `arrivalAt`), fells trees (terrain.blastTrees every 40 m inside the flatten zone), bows foliage (GLOBAL_UNIFORMS
 * .uShock), damages D01 destructibles annulus by annulus (schedule), blinks streetlights, starts car alarms, kicks and
 * shakes planes inside the shell, and punches the camera (shake + FOV kick + chromatic split + lens dust + pressure
 * duck) when it passes it. Huge fronts echo off a cliff / tall wall within 200 m. LOCAL coordinates; centres shift on
 * originShift (the meshes are noOriginShift and rebuilt each frame); uShock stores ABSOLUTE centres.
 */

const SEG = RING_SEG;
const TCAP = 512;
const MAX_WAVES = 4;
const MAX_ECHOES = 2;
const S10 = Math.pow(0.9, 1.5); // strength profile at 10 % reach
const COS = new Float32Array(SEG + 1);
const SIN = new Float32Array(SEG + 1);
for (let k = 0; k <= SEG; k++) {
  const a = (k / SEG) * Math.PI * 2;
  COS[k] = Math.cos(a);
  SIN[k] = Math.sin(a);
}
const IDENT_ROT = { x: 0, y: 0, z: 0, w: 1 };
const QUERY_GROUPS = groups(G.ALL, G.PROP | G.PARKED | G.NPC | G.DEBRIS | G.PLAYER | G.PLANE);
const WALL_GROUPS = groups(G.ALL, G.WORLD);
const FOAM = [0.93, 0.96, 1.0];

const _v = new THREE.Vector3();
const _c = new THREE.Vector3();
const _evPos = new THREE.Vector3();
const _alarmPos = new THREE.Vector3();
const _glassPos = new THREE.Vector3();
const _fwd = new THREE.Vector3();

/** D06 (`ctx.glass`, T6, not landed yet): windows pop in a ring at `speed` m/s. TODO(D06): import IGlass once it lands. */
type GlassLike = { shatterSphere?(center: THREE.Vector3, radius: number, o?: { speed?: number; chance?: number; source?: string }): number };

class Wave implements ShockWaveInfo {
  active = false;
  id = 0;
  tier: ShockTierName = 'medium';
  echo = false;
  x = 0;
  y = 0;
  z = 0;
  gy = 0;
  /** Height of the centre above the ground: the ground ring is the shell's intersection with the ground. */
  agl = 0;
  air = false;
  pure = false;
  age = 0;
  r = 0;
  prevR = 0;
  reach = 90;
  v0 = 220;
  v1 = 220;
  decay = 1;
  dv10 = 9;
  wall = 4;
  strength = 1;
  inner = 0;
  alpha = 1;
  hot = 1;
  endAt = 1;
  flattenR = 0;
  knockR = 0;
  bendR = 0;
  bend = 0;
  lampR = 0;
  shellLife = 1;
  cond = false;
  condR = 0;
  condDone = false;
  dustLeft = 0;
  dustRate = 0;
  dustAcc = 0;
  nextTreeR = 0;
  trees = 0;
  camHit = false;
  planeHit = false;
  ragR = 0;
  pops = 0;
  glass = 0;
  // echo rings: the arc faces back toward the blast (unit x/z from the image source), visual life
  ax = 0;
  az = 0;
  life = 0;
  // targets (collider handles, distances), insertion-sorted
  readonly tH = new Float64Array(TCAP);
  readonly tD = new Float32Array(TCAP);
  tN = 0;
  tHead = 0;
  // ground under the ring, per angle: outer / inner heights, water flag, dust colour
  readonly hOut = new Float32Array(SEG);
  readonly hIn = new Float32Array(SEG);
  readonly water = new Uint8Array(SEG);
  readonly wl = new Float32Array(SEG);
  readonly col = new Float32Array(SEG * 3);
  sHead = 0;
  sPass = 0;
  // pending echoes of this wave (image-source x / z, due age, wall distance)
  echoN = 0;
  readonly eX = new Float32Array(MAX_ECHOES);
  readonly eZ = new Float32Array(MAX_ECHOES);
  readonly eDue = new Float32Array(MAX_ECHOES);
  readonly eD = new Float32Array(MAX_ECHOES);
}

export class ShockwaveSystem implements FeatureSystem, ShockwaveApi {
  readonly name = 'shockwave';
  private readonly ws: Wave[] = [];
  private readonly echoes: Wave[] = [];
  private rings: ShockRings | null = null;
  private shells: ShockShells | null = null;
  private seq = 0;
  private ready = false;
  private ball: RAPIER.Ball | null = null;
  private ray: RAPIER.Ray | null = null;
  private qWave: Wave | null = null;
  private readonly seen = new Set<number>();
  private readonly qPos = { x: 0, y: 0, z: 0 };
  private readonly imp = { x: 0, y: 0, z: 0 };
  private readonly tor = { x: 0, y: 0, z: 0 };
  /** Rapier getter targets (translation / angvel(target) write here: no allocation). */
  private readonly rbT = { x: 0, y: 0, z: 0 };
  private readonly rbA = { x: 0, y: 0, z: 0 };
  private readonly dmgIn: DamageInput = { position: new THREE.Vector3(), radius: 1, impulse: 0, kind: 'explosion' };
  private realClock = 0;
  private readonly hitD = new Float32Array(24);
  private readonly hitA = new Float32Array(24);
  private echoA = 0;
  private readonly planePos = new THREE.Vector3();
  private planeOk = false;
  private readonly alarmT = new Float64Array(16).fill(-1e9);
  private alarmHead = 0;
  private turbT = 0;
  private turbK = 0;
  private sampleWave = 0;
  private offs: (() => void)[] = [];
  private perfSample = -1;
  private perfPop = -1;
  /** Stats (gca.json().features.shockwave). */
  total = 0;
  treesFelled = 0;
  popsTotal = 0;
  alarms = 0;
  camHits = 0;
  echoesTotal = 0;
  lastFront = -1;

  constructor(private readonly ctx: GameContext) {
    for (let i = 0; i < MAX_WAVES; i++) this.ws.push(new Wave());
    for (let i = 0; i < MAX_ECHOES; i++) {
      const e = new Wave();
      e.echo = true;
      this.echoes.push(e);
    }
  }

  // ─────────────────────────────── lifecycle ───────────────────────────────
  init(): void {
    const { ctx } = this;
    this.rings = new ShockRings();
    this.shells = new ShockShells();
    ctx.engine.scene.add(this.rings.mesh, this.shells.mesh);
    try {
      this.ball = new RAPIER.Ball(1);
      this.ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 });
    } catch (err) {
      reportError('[shockwave] physics shapes failed', err);
    }
    this.perfSample = ctx.perf.id('shockwave.sample');
    this.perfPop = ctx.perf.id('shockwave.pop');
    const ev = ctx.events;
    this.offs.push(
      ev.on('originShift', ({ delta }) => this.shift(delta.x, delta.z)),
      ev.on('carReset', (e) => void (e.keepScene || this.clear())),
      ev.on('qualityChanged', () => this.onQuality()),
    );
    this.ready = true;
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.clear();
    this.rings?.dispose();
    this.shells?.dispose();
    this.rings = null;
    this.shells = null;
    this.ball = null;
    this.ray = null;
    this.ready = false;
  }

  private get level(): string {
    return this.ctx.quality.level;
  }

  private get mobile(): boolean {
    return this.ctx.quality.isMobile;
  }

  private cap(): number {
    const n = SHOCK.maxWaves[this.level] ?? 4;
    return Math.max(1, Math.min(MAX_WAVES, this.mobile ? Math.min(n, SHOCK.mobileMaxWaves) : n));
  }

  private onQuality(): void {
    // fewer slots now: the extra waves end
    const cap = this.cap();
    for (let i = cap; i < MAX_WAVES; i++) this.end(this.ws[i]);
  }

  private kit(): FxKit | null {
    return this.ctx.fx.particleKit ?? null;
  }

  private blastKit(): BlastKit | null {
    return (this.ctx.fx as unknown as { blastKit?: BlastKit | null }).blastKit ?? null;
  }

  private ground(x: number, z: number): number {
    try {
      const h = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(h) ? h : 0;
    } catch {
      return 0;
    }
  }

  // ─────────────────────────────── front math ───────────────────────────────
  /** Front radius at age t: speed v0 slowing linearly with distance to v1 at `decay` m, then constant. */
  private radiusAt(w: Wave, t: number): number {
    const v0 = w.v0, v1 = w.v1, L = w.decay;
    if (!(t > 0)) return 0;
    if (Math.abs(v1 - v0) < 1e-3 || L <= 1) return v0 * t;
    const k = (v1 - v0) / L;
    const tL = Math.log(v1 / v0) / k;
    if (t <= tL) return (v0 / k) * (Math.exp(k * t) - 1);
    return L + v1 * (t - tL);
  }

  /** Age at which the front reaches distance d. */
  private timeAt(w: Wave, d: number): number {
    const v0 = w.v0, v1 = w.v1, L = w.decay;
    if (!(d > 0)) return 0;
    if (Math.abs(v1 - v0) < 1e-3 || L <= 1) return d / v0;
    const k = (v1 - v0) / L;
    if (d <= L) return Math.log(1 + (k * d) / v0) / k;
    return Math.log(v1 / v0) / k + (d - L) / v1;
  }

  private speedAt(w: Wave, d: number): number {
    if (Math.abs(w.v1 - w.v0) < 1e-3 || w.decay <= 1) return w.v0;
    return d < w.decay ? w.v0 + ((w.v1 - w.v0) * d) / w.decay : w.v1;
  }

  /** 0..1 front strength at distance d: (1 − d/reach)^1.5 × the wave's strength (capped at 1). */
  private strength01(w: Wave, d: number): number {
    const f = 1 - d / w.reach;
    return f > 0 ? Math.min(1, Math.pow(f, 1.5) * w.strength) : 0;
  }

  /** Push Δv (m/s) at distance d: dv10 at 10 % of the reach, × 1.17 at the centre, 0 at the reach. */
  private dvOf(w: Wave, d: number): number {
    const f = 1 - d / w.reach;
    return f > 0 ? (w.dv10 * Math.pow(f, 1.5) * w.strength) / S10 : 0;
  }

  /** Radius of the ring on the ground: the expanding shell's intersection with the ground (air bursts start late). */
  private rg(w: Wave): number {
    const a = w.agl;
    return a > 0.5 ? Math.sqrt(Math.max(0, w.r * w.r - a * a)) : w.r;
  }

  /** 3D distance from the centre of a ground point d m away horizontally. */
  private d3(w: Wave, d: number): number {
    return w.agl > 0.5 ? len2(d, w.agl) : d;
  }

  // ─────────────────────────────── API ───────────────────────────────
  get live(): number {
    let n = 0;
    for (const w of this.ws) if (w.active) n++;
    // H07: a power surge counts (NightLights asks lampDim only while something is live)
    if (this.surgeEnd > 0 && performance.now() / 1000 < this.surgeEnd) n++;
    return n;
  }

  // ── H07: a power surge (the Sky Orb drinking the city's light): streetlights in a disc sag and stutter ──
  private surgeX = 0;
  private surgeZ = 0;
  private surgeR = 0;
  private surgeEnd = -1;
  private surgeK = 0;

  /** Streetlights within r m of LOCAL x/z sag and flicker for `seconds` (real time), strength 0..1. */
  surge(x: number, z: number, r: number, seconds: number, strength: number): void {
    if (!(r > 0) || !(seconds > 0)) {
      this.surgeEnd = -1;
      return;
    }
    this.surgeX = x;
    this.surgeZ = z;
    this.surgeR = r;
    this.surgeEnd = performance.now() / 1000 + seconds;
    this.surgeK = Math.min(1, Math.max(0, strength));
  }

  /** The surge's multiplier for a lamp at LOCAL x/z (1 = no surge there). */
  private surgeDim(x: number, z: number): number {
    if (this.surgeEnd < 0) return 1;
    const now = performance.now() / 1000;
    if (now >= this.surgeEnd) return 1;
    const dx = x - this.surgeX, dz = z - this.surgeZ;
    const r = this.surgeR;
    if (dx * dx + dz * dz > r * r) return 1;
    const k = this.surgeK;
    // per lamp, a 12 Hz stutter (hash of its position and the tick) over a brown-out sag
    const s = Math.sin(x * 12.9898 + z * 78.233 + Math.floor(now * 12) * 37.719) * 43758.5453;
    const h = s - Math.floor(s);
    let v = 1 - 0.5 * k;
    if (h < 0.12 + 0.45 * k) v *= h < 0.05 + 0.15 * k ? 0 : 0.3;
    return v;
  }

  /** ShockwaveApi.waves (allocates: agent state / commands only). */
  get waves(): readonly ShockWaveInfo[] {
    return this.ws.filter((w) => w.active);
  }

  private near(pos: THREE.Vector3): Wave | null {
    let best: Wave | null = null;
    for (const w of this.ws) {
      if (!w.active || w.echo) continue;
      const dx = w.x - pos.x, dz = w.z - pos.z;
      if (dx * dx + dz * dz > 400) continue;
      if (!best || w.id > best.id) best = w;
    }
    return best;
  }

  frontSpeedAt(pos: THREE.Vector3): number | null {
    const w = pos ? this.near(pos) : null;
    return w ? this.speedAt(w, w.r) : null;
  }

  arrivalAt(pos: THREE.Vector3, d: number): number | null {
    const w = pos ? this.near(pos) : null;
    if (!w) return null;
    return Math.max(0, this.timeAt(w, this.d3(w, Math.max(0, d))) - w.age);
  }

  dvAt(pos: THREE.Vector3, d: number): number {
    const w = pos ? this.near(pos) : null;
    return w ? this.dvOf(w, this.d3(w, Math.max(0, d))) : 0;
  }

  knockReachAt(pos: THREE.Vector3): number {
    const w = pos ? this.near(pos) : null;
    return w ? w.knockR : 0;
  }

  lampDim(x: number, z: number): number {
    let m = this.surgeDim(x, z);
    const T = SHOCK.lampTime;
    for (const w of this.ws) {
      if (!w.active || !(w.lampR > 0)) continue;
      const dx = x - w.x, dz = z - w.z;
      const d2 = dx * dx + dz * dz;
      const g = this.rg(w);
      if (d2 > g * g || d2 > w.lampR * w.lampR) continue;
      const tau = w.age - this.timeAt(w, this.d3(w, Math.sqrt(d2)));
      if (tau > T || tau < 0) continue;
      let v: number;
      if (tau < 0.16) v = 0.5 + 0.5 * Math.cos(tau * 75); // the surge flickers them
      else if (tau < T - 0.6) v = 0; // dark
      else v = ((tau - (T - 0.6)) / 0.6) * (Math.sin(tau * 57) > -0.2 ? 1 : 0.15); // stutter back on
      if (v < m) m = v;
    }
    return m;
  }

  // ─────────────────────────────── spawn ───────────────────────────────
  spawn(o: ShockSpawn): number {
    if (!this.ready || !o) return 0;
    const p = o.position;
    if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y) || !Number.isFinite(p.z)) return 0;
    try {
      return this.spawnAt(o, p);
    } catch (err) {
      reportError('[shockwave] spawn failed', err);
      return 0;
    }
  }

  private slot(): Wave {
    const cap = this.cap();
    let weakest: Wave | null = null;
    let ws = Infinity;
    for (let i = 0; i < cap; i++) {
      const w = this.ws[i];
      if (!w.active) return w;
      // the oldest, weakest one goes: what its front still carries (a finished ring carries nothing)
      const s = w.r >= w.reach ? -w.age : this.dvOf(w, w.r) - w.age * 0.01;
      if (s < ws) {
        ws = s;
        weakest = w;
      }
    }
    const w = weakest ?? this.ws[0];
    this.end(w);
    return w;
  }

  private spawnAt(o: ShockSpawn, p: THREE.Vector3): number {
    const tierName: ShockTierName = o.tier && SHOCK_TIERS.includes(o.tier) ? o.tier : 'medium';
    const tc = SHOCK.tiers[tierName];
    const w = this.slot();
    const lvl = this.level;
    w.active = true;
    w.id = ++this.seq;
    w.tier = tierName;
    w.x = p.x;
    w.y = p.y;
    w.z = p.z;
    w.gy = this.ground(p.x, p.z);
    w.pure = !!o.pure;
    const reach = o.reach !== undefined && o.reach > 1 && Number.isFinite(o.reach) ? Math.min(20000, o.reach) : tc.reach;
    const custom = reach !== tc.reach;
    w.reach = reach;
    const sp = o.speed !== undefined && o.speed > 1 && Number.isFinite(o.speed) ? Math.min(3000, o.speed) : 0;
    w.v0 = sp || tc.speed;
    w.v1 = sp || tc.speedFar;
    w.decay = tc.decay;
    w.dv10 = o.dv !== undefined && o.dv >= 0 && Number.isFinite(o.dv) ? o.dv : tc.dv;
    w.wall = tc.wall * (custom ? Math.pow(reach / tc.reach, 0.6) : 1);
    w.strength = o.strength !== undefined && Number.isFinite(o.strength) ? Math.max(0, Math.min(4, o.strength)) : 1;
    w.inner = o.inner !== undefined && o.inner > 0 && Number.isFinite(o.inner) ? Math.min(o.inner, reach) : 0;
    const agl = Math.max(0, p.y - w.gy);
    w.agl = agl;
    // too high for the ground to feel it (F01's airOnly is a hint: the ground ring is the shell meeting the ground)
    w.air = agl > SHOCK.treeAirK * reach || (!!o.airOnly && agl > 0.6 * reach);
    w.alpha = tc.alpha;
    w.hot = tierName === 'nuke' ? 1.4 : tierName === 'huge' ? 1.1 : tierName === 'medium' ? 0.8 : 0.5;
    w.age = 0;
    w.r = 0;
    w.prevR = 0;
    w.ragR = w.inner;
    w.camHit = false;
    w.planeHit = false;
    w.pops = 0;
    w.glass = 0;
    w.trees = 0;
    w.bend = 0;
    w.echoN = 0;
    w.sHead = 0;
    w.sPass = 0;
    const lowGround = agl < SHOCK.treeAirK * reach;
    w.flattenR = lowGround ? tc.flatten * reach : 0;
    w.nextTreeR = Math.max(SHOCK.treeStep, w.inner * 0.6);
    w.bendR = lvl === 'low' || !lowGround ? 0 : Math.max(tc.knock, tierName === 'small' ? 0 : 0.25) * reach;
    // NPC knock reach: where the push still beats knockDv
    const kd = SHOCK.knockDv / Math.max(0.01, w.dv10 * w.strength);
    w.knockR = kd >= 1 / S10 ? 0 : reach * (1 - Math.pow(Math.min(1, kd * S10), 2 / 3));
    w.lampR = tc.lamps * reach;
    w.shellLife = lvl === 'low' ? 0 : tc.shell;
    // condensation ring (High quality, never on phones): huge / nuke; medium over water, in rain or in fog
    const wx = this.ctx.env?.weather;
    const lake = onStructure(this.ctx, p) ? NaN : this.waterLevel(p.x, p.z); // FR-0026: a roof over a pond is no water
    const humid = (wx ? Math.max(wx.rain, wx.fog ?? 0) : GLOBAL_UNIFORMS.uRain.value) > 0.3 || lake === lake;
    w.cond = !this.mobile && lvl === 'high' && tc.condR > 0 && (tc.cond > 0 || (tierName === 'medium' && humid));
    w.condR = tc.condR * (custom ? Math.pow(reach / tc.reach, 0.5) : 1);
    w.condDone = false;
    // dust wall budget spread over the front's run
    const kit = this.kit();
    const q = kit ? kit.q : 1;
    const run = Math.max(0.25, this.timeAt(w, reach * 0.85));
    w.dustLeft = w.air ? 0 : Math.round(tc.dust * (custom ? Math.min(3, Math.pow(reach / tc.reach, 0.7)) : 1) * q);
    w.dustRate = w.dustLeft / run;
    w.dustAcc = 0;
    // alive until the ring has faded, the shell is gone, the lamps are back and the trees sprang back
    w.endAt = Math.max(
      this.timeAt(w, reach) + 0.05,
      w.shellLife,
      w.cond ? SHOCK.condAt + 0.05 : 0,
      w.lampR > 0 ? this.timeAt(w, w.lampR) + SHOCK.lampTime : 0,
      w.bendR > 0 ? this.timeAt(w, w.bendR) + 2 : 0,
    );
    // the ground under the ring starts at the centre's height; colour = the centre's surface
    w.hOut.fill(w.gy);
    w.hIn.fill(w.gy);
    w.water.fill(lake === lake ? 1 : 0);
    w.wl.fill(lake === lake ? Math.max(w.gy, lake) : w.gy);
    if (lake === lake) {
      w.hOut.fill(w.wl[0]);
      w.hIn.fill(w.wl[0]);
      // FR-0026: a pond ends before the first samples come in: start each eighth of the ring as what lies there
      const pr = Math.min(30, 0.3 * reach);
      for (let e = 0; e < 8; e++) {
        const a = (((e + 0.5) * SEG) / 8) | 0;
        const x = p.x + COS[a] * pr, z = p.z + SIN[a] * pr;
        if (Math.abs(this.waterLevel(x, z) - lake) < 1) continue;
        const g = this.ground(x, z);
        for (let k = ((e * SEG) / 8) | 0; k < ((e + 1) * SEG) / 8; k++) {
          w.water[k] = 0;
          w.hOut[k] = w.hIn[k] = Math.max(lake, g);
        }
      }
    }
    this.ctx.fx.dustColorAt?.(p.x, p.z, w.col, 0);
    for (let k = 1; k < SEG; k++) {
      w.col[k * 3] = w.col[0];
      w.col[k * 3 + 1] = w.col[1];
      w.col[k * 3 + 2] = w.col[2];
    }

    this.query(w);
    if (o.damage ?? tierName !== 'small') this.scheduleDamage(w);
    if ((tierName === 'huge' || tierName === 'nuke') && !w.air && !this.mobile && lvl === 'high' && SHOCK.echo.enabled) this.findWalls(w);
    // D06 windows burst in order (TODO(D06): ctx.glass lands with the glass feature)
    try {
      (this.ctx as unknown as { glass?: GlassLike }).glass?.shatterSphere?.(_c.set(p.x, p.y, p.z), Math.min(1200, reach * Math.max(0.3, tc.lamps)), { speed: w.v0, source: 'shockwave' });
    } catch (err) {
      reportError('[shockwave] glass.shatterSphere threw', err);
    }
    if (w.pure) this.pureBlast(w, p);
    this.total++;
    _evPos.copy(p);
    this.ctx.events.emit('shockwave.spawned', { position: _evPos, tier: tierName, reach, pure: w.pure, id: w.id });
    return w.id;
  }

  /** Water surface height at a LOCAL x/z (lake or sea), NaN on land. */
  private waterLevel(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      const wl = this.ctx.terrain?.waterAt?.(x, z);
      if (wl !== null && wl !== undefined && wl > g) return wl;
      if (this.ctx.world.isDeepWater(x, z)) return Math.max(g, CONFIG.world.waterLevel ?? 0);
    } catch {
      /* world not ready */
    }
    return NaN;
  }

  /** A pure air blast (no fireball): a white flash + star pop, people and traffic react (no legacy event). */
  private pureBlast(w: Wave, p: THREE.Vector3): void {
    const kit = this.kit();
    const big = w.tier === 'nuke' ? 4 : w.tier === 'huge' ? 2.4 : w.tier === 'medium' ? 1.3 : 0.7;
    if (kit) {
      kit.flash(p.x, p.y + 2, p.z, 900 * big * big, 6 / big, 60 * big, 0, 0.85, 0.92, 1);
      const s = kit.s;
      s.reset();
      s.x = p.x;
      s.y = p.y + 0.5 * big;
      s.z = p.z;
      s.cell = CELL.STAR;
      s.ramp = RAMP.FLASH;
      s.size0 = 4 * big;
      s.size1 = 14 * big;
      s.life = 0.18 + 0.06 * big;
      s.heat = 3;
      s.rot = rnd(0, 6.28);
      s.tint(0.9, 0.95, 1, 1);
      kit.glow.emit(s, kit.time);
    }
    try {
      this.ctx.npcs.shock?.(p, Math.max(4, 0.1 * w.reach));
    } catch (err) {
      reportError('[shockwave] npcs.shock threw', err);
    }
    try {
      this.ctx.features.traffic?.panic(p, w.reach * 0.6);
    } catch {
      /* traffic optional */
    }
  }

  /** ONE shape query: every dynamic / kinematic body in reach, sorted by distance (popped as the front gets there). */
  private query(w: Wave): void {
    w.tN = 0;
    w.tHead = 0;
    const world = this.ctx.physics.world;
    const ball = this.ball;
    if (!world || !ball) return;
    ball.radius = Math.max(1, Math.min(w.reach, SHOCK.queryCap));
    this.qPos.x = w.x;
    this.qPos.y = w.y;
    this.qPos.z = w.z;
    this.seen.clear();
    this.qWave = w;
    try {
      world.intersectionsWithShape(this.qPos, IDENT_ROT, ball, this.onQueryHit, undefined, QUERY_GROUPS);
    } catch (err) {
      reportError('[shockwave] target query failed', err);
    }
    this.qWave = null;
    this.seen.clear();
  }

  private readonly onQueryHit = (collider: RAPIER.Collider): boolean => {
    const w = this.qWave;
    if (!w) return false;
    const body = collider.parent();
    if (!body || this.seen.has(body.handle)) return true;
    this.seen.add(body.handle);
    const t = body.translation(this.rbT);
    const d = len3(t.x - w.x, t.y - w.y, t.z - w.z);
    if (d < w.inner || d > w.reach) return true;
    this.insert(w, collider.handle, d);
    return true;
  };

  private insert(w: Wave, h: number, d: number): void {
    let n = w.tN;
    if (n >= TCAP) {
      if (d >= w.tD[TCAP - 1]) return;
      n = TCAP - 1;
    }
    let i = n;
    while (i > 0 && w.tD[i - 1] > d) {
      w.tD[i] = w.tD[i - 1];
      w.tH[i] = w.tH[i - 1];
      i--;
    }
    w.tD[i] = d;
    w.tH[i] = h;
    w.tN = Math.min(TCAP, n + 1);
  }

  /** D01: annuli of the damage zone, each applied as the front enters it (structures, props, windows break in order). */
  private scheduleDamage(w: Wave): void {
    const dmg = this.ctx.damage;
    if (!dmg) return;
    const tc = SHOCK.tiers[w.tier];
    const lowGround = w.y - w.gy < SHOCK.treeAirK * w.reach;
    if (!lowGround) return;
    const a0 = w.inner;
    const a1 = tc.damage * w.reach;
    if (!(a1 > a0 + 5)) return;
    const n = Math.max(2, Math.min(SHOCK.maxAnnuli, Math.ceil((a1 - a0) / Math.max(5, SHOCK.annulusLen))));
    const inp = this.dmgIn;
    const kScale = DAMAGE.kindScale.explosion ?? 12;
    for (let k = 1; k <= n; k++) {
      const rin = a0 + ((a1 - a0) * (k - 1)) / n;
      const rout = a0 + ((a1 - a0) * k) / n;
      const dv = this.dvOf(w, (rin + rout) * 0.5);
      if (dv < SHOCK.damageMinDv) break;
      inp.position.set(w.x, w.y, w.z);
      inp.radius = rout;
      inp.innerRadius = rin;
      inp.impulse = dv;
      inp.damage = dv * kScale * SHOCK.damageK;
      inp.kind = 'explosion';
      inp.source = 'shockwave';
      inp.falloff = 'none';
      inp.push = false;
      inp.legacyEvent = false;
      try {
        dmg.schedule(inp, this.timeAt(w, rin));
      } catch (err) {
        reportError('[shockwave] damage.schedule threw', err);
        return;
      }
    }
  }

  /** Reflected wave: the nearest cliffs / tall walls within echo.range m (ray fan at 6 m), at most 2 (≥ 1 rad apart). */
  private findWalls(w: Wave): void {
    const world = this.ctx.physics.world;
    const ray = this.ray;
    if (!world || !ray) return;
    const E = SHOCK.echo;
    const nr = Math.max(4, Math.min(24, Math.round(E.rays)));
    const HD = this.hitD, HA = this.hitA;
    let nh = 0;
    const off = rnd(0, Math.PI * 2);
    for (let i = 0; i < nr; i++) {
      const a = off + (i / nr) * Math.PI * 2;
      ray.origin.x = w.x;
      ray.origin.y = w.gy + 6;
      ray.origin.z = w.z;
      ray.dir.x = Math.cos(a);
      ray.dir.y = 0;
      ray.dir.z = Math.sin(a);
      let hit: RAPIER.RayColliderIntersection | null = null;
      try {
        hit = world.castRayAndGetNormal(ray, E.range, true, undefined, WALL_GROUPS);
      } catch {
        hit = null;
      }
      if (!hit) continue;
      const d = hit.timeOfImpact;
      // a wall or a cliff face (steep), not the ground under a slope start or the blast's own crater rim
      if (!(d > Math.max(12, w.inner * 0.5)) || Math.abs(hit.normal.y) > 0.6) continue;
      HD[nh] = d;
      HA[nh] = a;
      nh++;
    }
    for (let pass = 0; pass < MAX_ECHOES && w.echoN < MAX_ECHOES; pass++) {
      let best = -1;
      for (let i = 0; i < nh; i++) {
        if (HD[i] < 0) continue;
        if (w.echoN > 0) {
          const da = Math.abs(Math.atan2(Math.sin(HA[i] - this.echoA), Math.cos(HA[i] - this.echoA)));
          if (da < 1) continue;
        }
        if (best < 0 || HD[i] < HD[best]) best = i;
      }
      if (best < 0) break;
      const d = HD[best], a = HA[best];
      HD[best] = -1;
      this.echoA = a;
      const k = w.echoN++;
      // image source behind the wall: the echo ring is centred there and grows from the wall back toward the blast
      w.eX[k] = w.x + Math.cos(a) * 2 * d;
      w.eZ[k] = w.z + Math.sin(a) * 2 * d;
      w.eDue[k] = this.timeAt(w, this.d3(w, d));
      w.eD[k] = d;
    }
  }

  private startEcho(w: Wave, k: number): void {
    let e: Wave | null = null;
    for (const x of this.echoes) if (!x.active) e = x;
    if (!e) {
      e = this.echoes[0];
      for (const x of this.echoes) if (x.age > e.age) e = x;
    }
    const d = w.eD[k];
    e.active = true;
    e.id = ++this.seq;
    e.tier = w.tier;
    e.x = w.eX[k];
    e.z = w.eZ[k];
    e.y = w.y;
    e.gy = w.gy;
    e.agl = 0;
    e.air = false;
    e.pure = false;
    e.v0 = e.v1 = this.speedAt(w, d);
    e.decay = 1;
    e.reach = d + e.v0 * SHOCK.echo.life * 1.4;
    e.dv10 = w.dv10 * SHOCK.echo.strength;
    e.wall = w.wall * 0.5;
    e.strength = SHOCK.echo.strength * w.strength;
    e.alpha = w.alpha;
    e.hot = w.hot * 0.6;
    e.life = SHOCK.echo.life;
    e.age = 0;
    e.r = d;
    e.prevR = d;
    e.inner = 0;
    e.camHit = false;
    // the visible arc faces the blast
    const dx = w.x - e.x, dz = w.z - e.z;
    const l = len2(dx, dz) || 1;
    e.ax = dx / l;
    e.az = dz / l;
    e.hOut.set(w.hOut);
    e.hIn.set(w.hOut);
    e.water.set(w.water);
    e.col.set(w.col);
    e.sHead = 0;
    e.dustLeft = Math.round(60 * (this.kit()?.q ?? 1));
    e.dustRate = e.dustLeft / e.life;
    e.dustAcc = 0;
    this.echoesTotal++;
  }

  // ─────────────────────────────── fixed step: the front arrives ───────────────────────────────
  fixedUpdate(dt: number): void {
    if (!this.ready) return;
    const perf = this.ctx.perf;
    this.planeOk = false;
    const pl = this.ctx.planes;
    if (pl?.active) {
      const b = pl.currentTracked?.body;
      let want = false;
      for (const w of this.ws) if (w.active && !w.planeHit && w.r < w.reach) want = true;
      if (want && b && b.isValid() && b.isDynamic()) {
        const t = b.translation(this.rbT);
        this.planePos.set(t.x, t.y, t.z);
        this.planeOk = true;
      }
    }
    for (const w of this.ws) {
      if (!w.active) continue;
      w.prevR = w.r;
      w.age += dt;
      w.r = this.radiusAt(w, w.age);
      if (w.r < w.reach) {
        perf.begin(this.perfPop);
        try {
          this.pops(w);
          this.ragdolls(w);
          this.plane(w);
          this.sky(w);
          this.birds(w); // T5 hook (ASK-T8-mxpx12my): C05 flocks
          this.trees(w);
        } catch (err) {
          reportError('[shockwave] front step failed', err);
        }
        perf.end(this.perfPop);
      }
      for (let k = 0; k < w.echoN; k++) {
        if (w.eDue[k] >= 0 && w.age >= w.eDue[k]) {
          w.eDue[k] = -1;
          this.startEcho(w, k);
        }
      }
      if (w.age >= w.endAt) this.end(w);
    }
    for (const e of this.echoes) {
      if (!e.active) continue;
      e.prevR = e.r;
      e.age += dt;
      e.r += e.v0 * dt;
      if (e.age >= e.life) this.end(e);
    }
    if (this.turbT > 0) this.turbulence(dt);
  }

  private pops(w: Wave): void {
    if (w.tHead >= w.tN) return;
    const world = this.ctx.physics.world;
    if (!world) return;
    let budget = SHOCK.popsPerStep;
    while (w.tHead < w.tN && w.tD[w.tHead] <= w.r && budget-- > 0) {
      const h = w.tH[w.tHead];
      const d = w.tD[w.tHead];
      w.tHead++;
      this.pop(w, world, h, d);
    }
  }

  private pop(w: Wave, world: RAPIER.World, h: number, d: number): void {
    const col = world.getCollider(h);
    if (!col) return;
    let body = col.parent();
    if (!body) return;
    if (body.isKinematic()) {
      // R04: a kinematic traffic car becomes a physical one first
      const tr = this.ctx.features.traffic;
      if (!tr || !tr.wake(h)) return;
      body = col.parent();
      if (!body) return;
    }
    if (!body.isDynamic()) return;
    const tracked = this.ctx.planes?.currentTracked?.body;
    if (tracked && tracked.handle === body.handle) return; // the flown plane: plane() handles it
    const dv = this.dvOf(w, d);
    if (dv < 0.25) return;
    const m = body.mass();
    const t = body.translation(this.rbT);
    let dx = t.x - w.x, dz = t.z - w.z;
    const l = len2(dx, dz);
    if (l > 0.01) {
      dx /= l;
      dz /= l;
    } else {
      const a = Math.random() * Math.PI * 2;
      dx = Math.cos(a);
      dz = Math.sin(a);
    }
    const up = SHOCK.upBias;
    const k = (dv * m) / len2(1, up);
    const I = this.imp;
    I.x = dx * k;
    I.y = up * k;
    I.z = dz * k;
    body.applyImpulse(I, true);
    // tip it over away from the blast (heavy things roll, light things just tumble a bit)
    const roll = m * dv * SHOCK.rollK * (m > 200 ? 1 : 0.15) * (0.7 + 0.6 * Math.random());
    const T = this.tor;
    T.x = dz * roll + (Math.random() - 0.5) * roll * 0.3;
    T.y = (Math.random() - 0.5) * roll * 0.4;
    T.z = -dx * roll + (Math.random() - 0.5) * roll * 0.3;
    body.applyTorqueImpulse(T, true);
    w.pops++;
    this.popsTotal++;
    // alarm chorus: parked cars (not moving traffic) start their alarms, nearest the camera, ≤ max per window
    const tag = this.ctx.physics.tagOf(h);
    if (tag?.kind !== 'parkedCar') return;
    if (!(tag.data && (tag.data as { traffic?: number }).traffic !== undefined)) this.alarm(t.x, t.y, t.z);
    // their windows burst as the wall hits them (shards + crash through fx / audio), near the camera, ≤ 12 per wave
    if (dv >= SHOCK.glassDv && w.glass < 12) {
      const cp = this.ctx.engine.camera.position;
      const ex = t.x - cp.x, ez = t.z - cp.z;
      if (ex * ex + ez * ez < 220 * 220) {
        w.glass++;
        this.ctx.events.emit('glassBreak', { position: _glassPos.set(t.x, t.y + 0.9, t.z), shattered: dv > SHOCK.glassDv * 1.8 });
      }
    }
  }

  private alarm(x: number, y: number, z: number): void {
    const A = SHOCK.alarms;
    const cam = this.ctx.engine.camera.position;
    const dx = x - cam.x, dz = z - cam.z;
    if (dx * dx + dz * dz > A.range * A.range) return;
    const now = this.realClock;
    let n = 0;
    for (let i = 0; i < this.alarmT.length; i++) if (now - this.alarmT[i] < A.window) n++;
    if (n >= Math.min(this.alarmT.length, A.max)) return;
    this.alarmT[this.alarmHead] = now;
    this.alarmHead = (this.alarmHead + 1) % this.alarmT.length;
    this.alarms++;
    this.ctx.events.emit('shockwave.alarm', { position: _alarmPos.set(x, y, z) });
  }

  /** C03: active / lying ragdolls in the annulus the front swept this step are thrown. */
  private ragdolls(w: Wave): void {
    const rag = this.ctx.ragdolls;
    if (!rag?.ringImpulse || !(w.knockR > 0)) return;
    const r0 = Math.max(w.ragR, w.inner);
    const r1 = Math.min(this.rg(w), w.knockR);
    if (!(r1 > r0)) return;
    w.ragR = r1;
    _c.set(w.x, w.y, w.z);
    rag.ringImpulse(_c, r0, r1, this.dvOf(w, this.d3(w, (r0 + r1) * 0.5)), SHOCK.upBias);
  }

  /** The flown plane inside the shell: a velocity kick + turbulence. */
  private plane(w: Wave): void {
    if (w.planeHit || !this.planeOk) return;
    const b = this.ctx.planes.currentTracked?.body;
    if (!b || !b.isValid() || !b.isDynamic()) return;
    const t = this.planePos;
    const dx = t.x - w.x, dy = t.y - w.y, dz = t.z - w.z;
    const d = len3(dx, dy, dz);
    if (d > w.r) return;
    w.planeHit = true;
    if (d < w.inner * 0.5) return;
    const dv = this.dvOf(w, d) * SHOCK.planeK;
    if (dv < 0.5) return;
    const l = d || 1;
    const m = b.mass();
    const I = this.imp;
    I.x = (dx / l) * dv * m;
    I.y = (Math.max(0, dy / l) + 0.25) * dv * m;
    I.z = (dz / l) * dv * m;
    b.applyImpulse(I, true);
    this.turbT = Math.max(this.turbT, SHOCK.turbTime);
    this.turbK = Math.max(this.turbK, Math.min(1, dv / 15));
  }

  // T5 hook (ASK-T8-mxpx12my): huge / nuke fronts knock C05 bird flocks out of the sky (strength at the front; the
  // animals feature early-outs on flock bounds, knocks each bird once, scatters the rest of the flock).
  private birds(w: Wave): void {
    const an = this.ctx.features.animals;
    if (!an) return;
    _c.set(w.x, w.y, w.z);
    // C05 herds: the front sweeping the annulus throws cows, sheep… outward (every tier but small)
    if (w.tier !== 'small' && an.ringLaunch) an.ringLaunch(_c, w.prevR, w.r, 5 + 32 * this.strength01(w, w.r));
    if (w.tier !== 'huge' && w.tier !== 'nuke') return;
    an.knockFlocks(_c, w.r, Math.max(0.05, this.strength01(w, w.r)));
  }

  /** P04 sky traffic inside a big shell: hard enough and the airliner is knocked out of the sky, tumbling. */
  private sky(w: Wave): void {
    if (w.dv10 * w.strength < SHOCK.skyHitDv) return;
    const st = this.ctx.skyTraffic;
    if (!st) return;
    const all = st.all();
    for (let i = 0; i < all.length; i++) {
      const p = all[i];
      if (p.hit || p.down) continue;
      const dx = p.pos.x - w.x, dy = p.pos.y - w.y, dz = p.pos.z - w.z;
      const d = len3(dx, dy, dz);
      if (d > w.r || d < w.inner * 0.5) continue;
      const dv = this.dvOf(w, d);
      if (dv < SHOCK.skyHitDv) continue;
      st.markHit(p);
      const b = p.tracked.body;
      if (!b || !b.isValid() || !b.isDynamic()) continue;
      const l = d || 1;
      const m = b.mass();
      const I = this.imp;
      I.x = (dx / l) * dv * m * 0.6;
      I.y = (Math.max(0, dy / l) + 0.3) * dv * m * 0.6;
      I.z = (dz / l) * dv * m * 0.6;
      b.applyImpulse(I, true);
      const T = this.tor;
      T.x = (Math.random() - 0.5) * 0.8;
      T.y = (Math.random() - 0.5) * 0.4;
      T.z = (Math.random() - 0.5) * 1.6;
      b.setAngvel(T, true);
    }
  }

  private turbulence(dt: number): void {
    this.turbT -= dt;
    const pl = this.ctx.planes;
    const b = pl?.active ? pl.currentTracked?.body : null;
    if (!b || !b.isValid() || !b.isDynamic() || this.turbT <= 0) {
      if (this.turbT <= 0) this.turbK = 0;
      return;
    }
    const s = this.turbK * SHOCK.turb * Math.min(1, this.turbT / Math.max(0.1, SHOCK.turbTime)) * dt * 6;
    const av = b.angvel(this.rbA);
    const T = this.tor;
    T.x = av.x + (Math.random() - 0.5) * s;
    T.y = av.y + (Math.random() - 0.5) * s * 0.5;
    T.z = av.z + (Math.random() - 0.5) * s * 1.4;
    b.setAngvel(T, true);
  }

  /** Trees fall along the front inside the flatten zone (terrain.blastTrees every treeStep m of radius). */
  private trees(w: Wave): void {
    if (!(w.flattenR > 0)) return;
    const T = this.ctx.terrain;
    if (!T?.blastTrees) return;
    const lim = Math.min(this.rg(w), w.flattenR);
    let budget = 2;
    while (w.nextTreeR <= lim && budget-- > 0) {
      _c.set(w.x, w.gy, w.z);
      const n = T.blastTrees(_c, w.nextTreeR) || 0;
      w.trees += n;
      this.treesFelled += n;
      w.nextTreeR += Math.max(5, SHOCK.treeStep);
    }
  }

  // ─────────────────────────────── per frame: the look ───────────────────────────────
  update(dt: number): void {
    if (!this.ready) return;
    this.realClock += Math.min(0.25, Math.max(0, this.ctx.engine.realDt || 0));
    let live = 0;
    for (const w of this.ws) if (w.active) live++;
    for (const e of this.echoes) if (e.active) live++;
    if (live === 0) {
      if (this.rings?.mesh.visible) this.rings.hide();
      if (this.shells?.mesh.visible) this.shells.commit(0);
      this.writeBend(dt);
      return;
    }
    const perf = this.ctx.perf;
    perf.begin(this.perfSample);
    try {
      this.sample();
    } catch (err) {
      reportError('[shockwave] ground sampling failed', err);
    }
    perf.end(this.perfSample);
    const kit = this.kit();
    for (const w of this.ws) {
      if (!w.active) continue;
      try {
        if (kit && w.r < w.reach) this.dustWall(w, kit, dt);
        if (kit && w.cond && !w.condDone && w.age >= SHOCK.condAt) {
          w.condDone = true;
          this.condensation(w, kit);
        }
        this.camera(w);
      } catch (err) {
        reportError('[shockwave] wave look failed', err);
      }
    }
    for (const e of this.echoes) {
      if (!e.active) continue;
      if (kit) this.dustWall(e, kit, dt);
      this.camera(e);
    }
    this.draw();
    this.writeBend(dt);
  }

  /** Ground heights under the rings, round robin under a time budget (far terrain heights are expensive). */
  private sample(): void {
    const t0 = performance.now();
    const budget = Math.max(0.02, SHOCK.sampleMs);
    const fx = this.ctx.fx;
    const terrain = this.ctx.terrain;
    const sea = CONFIG.world.waterLevel ?? 0;
    const start = this.sampleWave;
    this.sampleWave = (start + 1) % MAX_WAVES; // each wave gets the first share every 4th frame
    for (let j = 0; j < MAX_WAVES; j++) {
      const w = this.ws[(start + j) % MAX_WAVES];
      if (!w.active || w.air || w.r >= w.reach) continue;
      const g = this.rg(w);
      if (g <= 0) continue;
      const wd = this.width(w);
      const ro = g + SHOCK.lead;
      const ri = Math.max(0, g - wd);
      for (let i = 0; i < SEG; i++) {
        const k = w.sHead;
        w.sHead = k + 1 >= SEG ? 0 : k + 1;
        if (w.sHead === 0) w.sPass++;
        const c = COS[k], s = SIN[k];
        const xo = w.x + c * ro, zo = w.z + s * ro;
        let ho = this.ground(xo, zo);
        // every 4th pass per angle: water + surface colour (costlier lookups)
        if (((k + w.sPass) & 3) === 0) {
          let water = 0;
          try {
            const lake = terrain?.waterAt?.(xo, zo);
            if (lake !== null && lake !== undefined && lake > ho) {
              water = 1;
              w.wl[k] = lake;
            } else if (this.ctx.world.isDeepWater(xo, zo)) {
              water = 1;
              w.wl[k] = Math.max(ho, sea);
            }
          } catch {
            /* optional */
          }
          w.water[k] = water;
          if (!water) fx.dustColorAt?.(xo, zo, w.col, k * 3);
        }
        if (w.water[k]) ho = Math.max(ho, w.wl[k]);
        w.hOut[k] = ho;
        let hi = ri > 1 ? this.ground(w.x + c * ri, w.z + s * ri) : w.gy;
        if (w.water[k]) hi = Math.max(hi, ho - 0.3);
        w.hIn[k] = hi;
        if ((i & 7) === 7 && performance.now() - t0 > budget) return;
      }
    }
  }

  private width(w: Wave): number {
    return Math.min(SHOCK.widthK * this.rg(w) + 1.5, SHOCK.widthMax * w.reach + 2);
  }

  /** Dust puffs along the front (surface coloured; spray over water), budgeted per wave, biased to what the camera sees. */
  private dustWall(w: Wave, kit: FxKit, dt: number): void {
    if (w.dustLeft <= 0 || w.air) return;
    const mob = this.mobile || this.level === 'low';
    const cap = mob ? SHOCK.lowPuffs : SHOCK.puffsPerFrame;
    w.dustAcc = Math.min(cap, w.dustAcc + w.dustRate * dt);
    let n = Math.min(Math.floor(w.dustAcc), w.dustLeft);
    if (n <= 0) return;
    w.dustAcc -= n;
    w.dustLeft -= n;
    const cam = this.ctx.engine.camera;
    const cp = cam.position;
    cam.getWorldDirection(_fwd);
    const s = kit.s;
    const now = kit.time;
    const H = w.wall;
    const g = this.rg(w);
    if (g <= 0) return;
    const vFront = this.speedAt(w, w.r);
    const wd = this.width(w);
    const fade = Math.max(0.15, 1 - w.r / w.reach);
    const lifeK = Math.max(1, Math.pow(H / 4, 0.35));
    const far = Math.max(1500, (this.ctx.quality.current.viewDistance ?? 1200) * 2.5);
    let tries = n * 3;
    while (n > 0 && tries-- > 0) {
      const a = Math.random() * Math.PI * 2;
      let k = Math.floor((a / (Math.PI * 2)) * SEG);
      if (k >= SEG) k = SEG - 1;
      const c = Math.cos(a), sn = Math.sin(a);
      if (w.echo && c * w.ax + sn * w.az < 0.2) continue; // echoes: the arc facing the blast only
      const rr = Math.max(0.5, g - rnd(0, 0.3) * wd);
      const x = w.x + c * rr, z = w.z + sn * rr;
      const ex = x - cp.x, ez = z - cp.z;
      const d2 = ex * ex + ez * ez;
      if (d2 > far * far) continue;
      if (_fwd.x * ex + _fwd.z * ez < 0 && d2 > 4 * H * H + 400 && Math.random() < 0.8) continue; // behind the camera
      const wet = w.water[k] === 1;
      if (wet && d2 < 3600 + 4 * H * H) continue; // FR-0013: no spray sheets in front of the lens
      n--;
      const y = w.hOut[k];
      s.reset();
      s.x = x;
      s.y = y + rnd(0.05, 0.3) * H;
      s.z = z;
      const out = vFront * rnd(0.1, 0.2);
      s.vx = c * out;
      s.vz = sn * out;
      s.vy = (H * rnd(0.35, 0.9)) / (1.6 * lifeK);
      s.drag = 1.3;
      s.ax = kit.wind.x * 1.3;
      s.az = kit.wind.z * 1.3;
      s.ay = wet ? -2 : 0.2;
      s.floor = y;
      s.life = rnd(1.2, 2.2) * lifeK;
      s.delay = -rnd(0, dt);
      s.rot = rnd(0, 6.28);
      s.spin = rnd(-0.6, 0.6);
      s.turb = 0.06 * H;
      if (wet) {
        s.cell = Math.random() < 0.5 ? CELL.DROP : CELL.WISP;
        s.ramp = RAMP.MIST;
        s.size0 = 0.25 * H;
        s.size1 = rnd(0.7, 1.1) * H;
        s.vy *= 1.6;
        s.tint(FOAM[0], FOAM[1], FOAM[2], 0.75 * fade);
      } else {
        s.cell = Math.random() < 0.5 ? CELL.DUST : CELL.SMOKE_B;
        s.ramp = RAMP.DUST;
        s.size0 = 0.35 * H;
        s.size1 = rnd(0.9, 1.4) * H;
        const v = rnd(0.85, 1.05);
        s.tint(w.col[k * 3] * v, w.col[k * 3 + 1] * v, w.col[k * 3 + 2] * v, (w.echo ? 0.5 : 0.8) * fade);
      }
      kit.main.emit(s, now);
      // junk the wall of air picks up: chips, leaves, paper tumbling out ahead of the dust (land only)
      if (!wet && (n & 3) === 0) {
        const junk = H * 0.1;
        s.reset();
        s.x = x;
        s.y = y + rnd(0.1, 0.5) * H;
        s.z = z;
        const jv = vFront * rnd(0.12, 0.3);
        s.vx = c * jv;
        s.vz = sn * jv;
        s.vy = rnd(2, 6) + H * rnd(0.2, 0.5);
        s.drag = 0.9;
        s.ay = kit.gravity * 0.6;
        s.floor = y;
        s.life = rnd(0.9, 1.6) * lifeK;
        s.delay = -rnd(0, dt);
        s.rot = rnd(0, 6.28);
        s.spin = rnd(-9, 9);
        const leaf = Math.random() < 0.4;
        s.cell = leaf ? CELL.LEAF : CELL.CHIP;
        s.ramp = RAMP.SOLID;
        s.size0 = s.size1 = Math.max(0.08, rnd(0.6, 1.4) * junk);
        if (leaf) s.tint(0.38, 0.48, 0.22, 1);
        else s.tint(w.col[k * 3] * 0.55, w.col[k * 3 + 1] * 0.52, w.col[k * 3 + 2] * 0.5, 1);
        kit.main.emit(s, now);
      }
    }
  }

  /** The white condensation ring (Wilson cloud): a band of vapour puffs on the shell at ±30° (air) / 30° + 10° (ground). */
  private condensation(w: Wave, kit: FxKit): void {
    const R = Math.max(3, Math.min(w.r, w.condR));
    const n = count(SHOCK.condPuffs, kit.q, 72);
    const s = kit.s;
    const now = kit.time;
    const bands = w.air ? 3 : 2;
    for (let b = 0; b < bands; b++) {
      const el = w.air ? (b === 0 ? 0.52 : b === 1 ? -0.52 : 0) : b === 0 ? 0.52 : 0.17;
      const nb = b === 0 ? n : Math.ceil(n * 0.6);
      const ce = Math.cos(el), se = Math.sin(el);
      for (let i = 0; i < nb; i++) {
        const a = (i / nb) * Math.PI * 2 + rnd(-0.08, 0.08);
        const ca = Math.cos(a), sa = Math.sin(a);
        s.reset();
        s.x = w.x + ca * ce * R;
        s.y = Math.max(w.gy + 0.2 * R * 0.2, w.y + se * R);
        s.z = w.z + sa * ce * R;
        const out = R * rnd(0.25, 0.4);
        s.vx = ca * ce * out;
        s.vy = se * out * 0.6 + R * 0.02;
        s.vz = sa * ce * out;
        s.drag = 1.4;
        s.life = SHOCK.condLife * rnd(0.85, 1.2);
        s.size0 = 0.16 * R;
        s.size1 = rnd(0.28, 0.38) * R;
        s.rot = rnd(0, 6.28);
        s.spin = rnd(-0.15, 0.15);
        s.turb = 0.03 * R;
        s.cell = i & 1 ? CELL.SMOKE_A : CELL.WISP;
        s.ramp = RAMP.VAPOR;
        s.tint(0.97, 0.98, 1, b === 0 ? 0.75 : 0.5);
        kit.main.emit(s, now);
      }
    }
  }

  /** The front passes the camera: shake, FOV kick, chromatic split, dust past the lens, the world goes muffled. */
  private camera(w: Wave): void {
    if (w.camHit) return;
    const cp = this.ctx.engine.camera.position;
    const dx = cp.x - w.x, dy = cp.y - w.y, dz = cp.z - w.z;
    const d = len3(dx, dy, dz);
    if (d > w.r) return;
    w.camHit = true;
    if (d < w.inner) return; // inside the caller's own blast: its shake already hits there
    const s = this.strength01(w, d);
    if (s < 0.02) return;
    const rig = this.ctx.cameraRig;
    const trauma = Math.min(1, SHOCK.camTrauma * s);
    try {
      if (rig.blastShake) rig.blastShake(trauma, 0.35 + 0.7 * s, SHOCK.camFov * s);
      else rig.shake(trauma, 0.35 + 0.7 * s);
    } catch (err) {
      reportError('[shockwave] camera shake failed', err);
    }
    this.blastKit()?.haze.punch(Math.min(1, s * 1.2), SHOCK.camChroma);
    const kit = this.kit();
    if (kit) this.lensGust(w, kit, s, dx, dz);
    this.camHits++;
    this.lastFront = this.realClock;
    this.ctx.events.emit('shockwave.front', { strength: s, tier: w.tier, echo: w.echo });
  }

  private lensGust(w: Wave, kit: FxKit, st: number, dx: number, dz: number): void {
    const cp = this.ctx.engine.camera.position;
    const l = len2(dx, dz) || 1;
    const ux = dx / l, uz = dz / l;
    const n = count(SHOCK.lensPuffs * (0.3 + 0.7 * st), kit.q, 48);
    const sp = 16 + 42 * st;
    let k = Math.floor(((Math.atan2(uz, ux) + Math.PI * 2) % (Math.PI * 2)) / (Math.PI * 2) * SEG);
    if (k >= SEG || k < 0) k = 0;
    if (w.water[k] === 1) return; // FR-0013: over water the gust carries no dust (the shake and the lens split stay)
    const cr = w.col[k * 3], cg = w.col[k * 3 + 1], cb = w.col[k * 3 + 2];
    const s = kit.s;
    for (let i = 0; i < n; i++) {
      const back = rnd(2, 14);
      const side = rnd(-9, 9);
      s.reset();
      s.x = cp.x - ux * back - uz * side;
      s.y = cp.y + rnd(-1.5, 3);
      s.z = cp.z - uz * back + ux * side;
      const v = sp * rnd(0.7, 1.25);
      s.vx = ux * v;
      s.vy = rnd(-1, 2.5);
      s.vz = uz * v;
      s.drag = 0.7;
      s.life = rnd(0.45, 0.95);
      s.rot = rnd(0, 6.28);
      s.spin = rnd(-4, 4);
      s.turb = 0.4;
      const leaf = i % 6 === 0;
      s.cell = leaf ? CELL.LEAF : i & 1 ? CELL.DUST : CELL.SMOKE_A;
      s.ramp = leaf ? RAMP.SOLID : RAMP.DUST;
      s.size0 = leaf ? rnd(0.08, 0.16) : rnd(0.3, 0.8);
      s.size1 = leaf ? s.size0 : rnd(1, 2.4) * (0.6 + st);
      if (leaf) s.tint(0.42, 0.5, 0.26, 1);
      else s.tint(cr, cg, cb, 0.5 * (0.5 + 0.5 * st));
      kit.main.emit(s, kit.time);
    }
  }

  /** Rings (packed into the ribbon) + shells (instances), written in LOCAL space every frame. */
  private draw(): void {
    const R = this.rings;
    const S = this.shells;
    if (!R || !S) return;
    R.begin();
    for (const w of this.ws) if (w.active && !w.air && w.r < w.reach && this.rg(w) > 0.2) this.writeRing(R, w);
    for (const e of this.echoes) if (e.active) this.writeRing(R, e);
    R.end();
    let n = 0;
    const haze = SHOCK.lens > 0 ? this.blastKit()?.haze : null;
    for (const w of this.ws) {
      if (!w.active || n >= SHELL_CAP || !(w.shellLife > 0) || w.age >= w.shellLife) continue;
      const f = 1 - w.age / w.shellLife;
      const a = SHOCK.shellAlpha * f * f * Math.min(1, w.age / 0.04) * Math.min(1.5, w.strength);
      S.set(n++, w.x, w.y, w.z, Math.max(0.5, w.r), a, Math.min(1, w.hot * (1 - w.age / Math.max(0.1, w.shellLife * 0.4))));
      // the shell's edge bends the view behind it (heat pass; Medium+ with post fx)
      haze?.shockRing(w.x, w.y, w.z, Math.max(0.5, w.r), (a / Math.max(0.01, SHOCK.shellAlpha)) * SHOCK.lens);
    }
    S.commit(n);
  }

  private writeRing(R: ShockRings, w: Wave): void {
    const base = R.take();
    if (base < 0) return;
    const P = R.pos, A = R.ring, C = R.tint;
    const g = this.rg(w);
    const wd = this.width(w);
    const ro = g + SHOCK.lead;
    const ri = Math.max(0, g - wd);
    let fade: number;
    if (w.echo) fade = SHOCK.echo.strength * 2 * Math.max(0, 1 - w.age / Math.max(0.05, w.life));
    else fade = Math.pow(Math.max(0, 1 - w.r / w.reach), 0.6) * Math.min(1, w.age / 0.05) * w.alpha * Math.min(1.5, w.strength);
    const hot = w.hot * Math.max(0, 1 - (0.8 * w.r) / w.reach);
    const circ = (Math.PI * 2 * g) / 8;
    const lin = 0.15 + 0.01 * wd, lout = 0.3 + 0.004 * wd;
    // FR-0013: over water no pale sheet may cross the frame: a faint band, faded out around the camera, and no band
    // where it would hang like a wall between a bridge deck / quay and the sea
    const W = SHOCK.water;
    const cp = this.ctx.engine.camera.position;
    const chord = (Math.PI * 2 * g) / SEG;
    const near = Math.max(W.near, 0.6 * chord);
    const maxStep = Math.max(4, 0.6 * chord), maxTilt = Math.max(4, 0.8 * wd);
    for (let k = 0; k <= SEG; k++) {
      const kk = k === SEG ? 0 : k;
      const c = COS[k], s = SIN[k];
      let a = fade;
      if (w.echo) {
        const dot = c * w.ax + s * w.az;
        a *= dot > 0.15 ? Math.min(1, (dot - 0.15) / 0.5) : 0;
      }
      const wet = w.water[kk] === 1;
      const kn = kk + 1 >= SEG ? 0 : kk + 1, kp = kk === 0 ? SEG - 1 : kk - 1;
      if (wet || w.water[kn] === 1 || w.water[kp] === 1) {
        const h = w.hOut[kk];
        if (Math.abs(h - w.hOut[kn]) > maxStep || Math.abs(h - w.hOut[kp]) > maxStep || Math.abs(h - w.hIn[kk]) > maxTilt) a = 0;
        else if (wet) {
          const f = Math.min(1, Math.max(0, (len3(w.x + c * ro - cp.x, h - cp.y, w.z + s * ro - cp.z) - near) / Math.max(1, W.nearFade)));
          a *= W.alpha * f * f * (3 - 2 * f);
        }
      }
      const vi = base + 2 * k, vo = vi + 1;
      P[vi * 3] = w.x + c * ri;
      P[vi * 3 + 1] = w.hIn[kk] + lin;
      P[vi * 3 + 2] = w.z + s * ri;
      P[vo * 3] = w.x + c * ro;
      P[vo * 3 + 1] = w.hOut[kk] + lout;
      P[vo * 3 + 2] = w.z + s * ro;
      const u = (k / SEG) * circ;
      A[vi * 4] = 0;
      A[vi * 4 + 1] = u;
      A[vi * 4 + 2] = a;
      A[vi * 4 + 3] = hot;
      A[vo * 4] = 1;
      A[vo * 4 + 1] = u;
      A[vo * 4 + 2] = a;
      A[vo * 4 + 3] = hot;
      const r = wet ? FOAM[0] : w.col[kk * 3], g = wet ? FOAM[1] : w.col[kk * 3 + 1], b = wet ? FOAM[2] : w.col[kk * 3 + 2];
      C[vi * 3] = C[vo * 3] = r;
      C[vi * 3 + 1] = C[vo * 3 + 1] = g;
      C[vi * 3 + 2] = C[vo * 3 + 2] = b;
    }
  }

  /** GLOBAL_UNIFORMS.uShock: ABSOLUTE centre, front radius, floor(spring length) + strength (0 = off). */
  private writeBend(dt: number): void {
    const U = GLOBAL_UNIFORMS.uShock.value;
    const off = this.ctx.origin.offset;
    const on = this.level !== 'low';
    for (let i = 0; i < MAX_WAVES; i++) {
      const w = this.ws[i];
      const u = U[i];
      if (!on || !w.active || !(w.bendR > 0)) {
        if (u.w !== 0) u.set(0, 0, 0, 0);
        continue;
      }
      const g = this.rg(w);
      const target = g > 0 && g < w.bendR ? Math.pow(1 - g / w.bendR, 0.8) * Math.min(1, w.strength) : 0;
      // ease toward the front's strength (rises fast, lets go over ~0.4 s once the front leaves the bend zone)
      const k = target > w.bend ? 1 : 1 - Math.exp(-dt / 0.4);
      w.bend += (target - w.bend) * k;
      const s = Math.min(0.999, Math.max(0, w.bend * SHOCK.bendK));
      if (s < 0.002) {
        u.set(0, 0, 0, 0);
        continue;
      }
      const L = Math.max(1, Math.floor(this.speedAt(w, w.r) * SHOCK.bendSpring));
      u.set(w.x + off.x, w.z + off.z, g, L + s);
    }
  }

  // ─────────────────────────────── housekeeping ───────────────────────────────
  private end(w: Wave): void {
    if (!w.active) return;
    w.active = false;
    w.tN = 0;
    w.tHead = 0;
    w.echoN = 0;
    w.dustLeft = 0;
  }

  clear(): void {
    this.surgeEnd = -1;
    for (const w of this.ws) this.end(w);
    for (const e of this.echoes) this.end(e);
    this.turbT = 0;
    this.turbK = 0;
    this.rings?.hide();
    this.shells?.commit(0);
    const U = GLOBAL_UNIFORMS.uShock.value;
    for (const u of U) u.set(0, 0, 0, 0);
  }

  private shift(dx: number, dz: number): void {
    this.surgeX -= dx;
    this.surgeZ -= dz;
    for (const w of this.ws) {
      if (!w.active) continue;
      w.x -= dx;
      w.z -= dz;
      for (let k = 0; k < w.echoN; k++) {
        w.eX[k] -= dx;
        w.eZ[k] -= dz;
      }
    }
    for (const e of this.echoes) {
      if (!e.active) continue;
      e.x -= dx;
      e.z -= dz;
    }
  }

  /** gca.json().features.shockwave (cheap). */
  state(): unknown {
    const waves: { r: number; reach: number; tier: string; age: number; pops: number; trees: number; targets: number }[] = [];
    for (const w of this.ws) {
      if (!w.active) continue;
      waves.push({ r: Math.round(w.r), reach: Math.round(w.reach), tier: w.tier, age: +w.age.toFixed(2), pops: w.pops, trees: w.trees, targets: w.tN });
    }
    let echoes = 0;
    for (const e of this.echoes) if (e.active) echoes++;
    return {
      waves,
      echoes,
      total: this.total,
      pops: this.popsTotal,
      treesFelled: this.treesFelled,
      alarms: this.alarms,
      camHits: this.camHits,
      echoesTotal: this.echoesTotal,
      sinceFront: this.lastFront < 0 ? -1 : +(this.realClock - this.lastFront).toFixed(2),
      grass: GLOBAL_UNIFORMS.uShock.value.some((u) => u.w > 0),
      drawn: (this.rings?.mesh.visible ? 1 : 0) + (this.shells?.mesh.visible ? 1 : 0),
    };
  }
}
