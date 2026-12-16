import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { RAPIER, G, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import type { DamageHit, DestructibleHandle } from '../damage/types';
import type { LinkDef, SegmentDef, StructureHandle } from '../collapse/types';
import type { FleetVehicleHandle } from '../fleet/types';
import { CHAIN_KINDS } from '../chain/gen';
import { BASES } from './config';
import type { CookOff, CookSource } from './cookoff';
import type { SamBattery, SamLauncher } from './sam';
import { BaseFence } from './fence';
import type { WeaponTarget } from '../weapons/types';
import { HANGAR, type BaseLayout, type BasePose } from './gen';
import { frameAt, type Kit, type Piece } from './kit';

/**
 * S09 · one loaded military base (built when its S02 military airport renders, gone when it unloads): instanced pieces
 * in the shared Kit, D03 structures (hangars: walls + hidden ribs + 6 roof sections that fold one after another onto the
 * jet inside; watchtowers; radars whose dish falls off the mast), D01 things (bunkers 20 000 hp, ammo dumps that cook
 * off, air-defence turrets, fuel bladders), streamed static colliders, parked V04 tanks (real fleet vehicles while the
 * tank park is within ~1.3 km). Layout ABSOLUTE (gen.ts); instance / D01 / D03 / collider coordinates LOCAL at the time
 * they are made (the pools, D01, D03 and the collider streamer follow origin shifts themselves).
 */

const CONCRETE = 0xb3ad9f, CONCRETE_D = 0x8f8a7e, OLIVE = 0x5f6a45, OLIVE_D = 0x495236, BERM = 0x8d9a5e, BERM_D = 0x9d8f63;
const STEEL = 0x7e858a, WHITE = 0xe9e6dc, RED = 0xc8473b, ROOF = 0x8d978b, ROOF_B = 0x7f8a7f, CRATE = 0x7a6844, BLADDER = 0x2f3a2a, DARK = 0x34372f;

const _f = new THREE.Matrix4();
const _f2 = new THREE.Matrix4();
const _r = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);
// dedicated D01 positions (never a temp an onHit path could reuse mid-apply)
const bPos = new THREE.Vector3();
const crushPos = new THREE.Vector3();
const visPos = new THREE.Vector3();
const visVel = new THREE.Vector3();
const dirV = new THREE.Vector3();

interface ColSpec {
  /** Segment index (D03) or −1 = the thing itself. */
  seg: number;
  /** Frame-local centre + half extents (box). */
  x: number;
  y: number;
  z: number;
  hx: number;
  hy: number;
  hz: number;
}

type StructKind = 'hangar' | 'tower' | 'radar';

interface StructRt {
  kind: StructKind;
  pose: BasePose;
  /** Pieces per segment. */
  segs: Piece[][];
  /** Rest centre (frame-local) per segment. */
  rest: THREE.Vector3[];
  half: THREE.Vector3[];
  hp: number[];
  mass: number[];
  links: LinkDef[];
  handle: StructureHandle | null;
  cols: ColSpec[];
  colEntry: number;
  /** Alive bits last seen (poll). */
  alive: number;
  // hangar
  crushed: boolean;
  jet: { x: number; z: number } | null;
  // radar
  ang: number;
  loose: Loose | null;
}

interface Loose {
  pieces: Piece[];
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  q: THREE.Quaternion;
  w: THREE.Vector3;
  halfH: number;
  landed: number;
  rest: boolean;
}

type ThingKind = 'bunker' | 'dump' | 'turret' | 'bladder' | 'gatehouse';

interface ThingRt {
  kind: ThingKind;
  pose: BasePose;
  pieces: Piece[];
  /** Turret head (yaws), dump shed + crates (hidden after the blast). */
  head: Piece[];
  dh: DestructibleHandle | null;
  cols: ColSpec[];
  colEntry: number;
  /** 0 intact · 1 cooking (dumps) · 2 dead / spent / cracked. */
  state: number;
  cook: CookSource | null;
  yaw: number;
  loose: Loose | null;
  /** Turret target (ABSOLUTE, NaN = scan), refreshed at 5 Hz. */
  tx: number;
  tz: number;
  /** S09-b live turrets: the SAM launcher, its target, s to the next salvo, rounds left in this salvo + gap timer. */
  sam: SamLauncher | null;
  target: WeaponTarget | null;
  cool: number;
  salvo: number;
  salvoT: number;
}

interface TankRt {
  pose: BasePose;
  h: FleetVehicleHandle | null;
  stolen: boolean;
  destroyed: boolean;
}

interface Timer {
  t: number;
  fn: () => void;
}

export interface BaseStats {
  hangars: number;
  hangarsIntact: number;
  ammo: number;
  ammoIntact: number;
  cooking: number;
  tanks: number;
  tanksParked: number;
  radarsUp: number;
  bunkersIntact: number;
  towersUp: number;
  turretsUp: number;
}

export class Base {
  readonly structs: StructRt[] = [];
  readonly things: ThingRt[] = [];
  readonly tanks: TankRt[] = [];
  private timers: Timer[] = [];
  private time = 0;
  private pollT = 0;
  private built = false;
  disposed = false;
  alerted = false;
  /** ABSOLUTE distance of the focus to the base centre (updated by the system). */
  dist = Infinity;
  finals = 0;
  /** s until any turret of this base may launch again (salvos interleave). */
  private launchGap = 0;
  /** S09-b breakable perimeter fence + gate boom (null until built). */
  fence: BaseFence | null = null;

  constructor(
    private ctx: GameContext,
    private kit: Kit,
    private cook: CookOff,
    readonly L: BaseLayout,
    private quality: () => { tanks: number; radars: number },
    private onFinalBlast: (b: Base, p: THREE.Vector3) => void,
    private onAlert: (b: Base) => void,
    private sam: SamBattery,
    private onLaunch: (b: Base, t: WeaponTarget) => void,
  ) {}

  get id(): string {
    return this.L.id;
  }

  /** The kit is up (the far silhouette hides). */
  get isBuilt(): boolean {
    return this.built && !this.disposed;
  }

  // ─────────────────────────────── build ───────────────────────────────
  /** Sliced build (ctx.tasks): one structure / thing per step. */
  *build(): Generator<void> {
    const L = this.L;
    const q = this.quality();
    for (const h of L.hangars) {
      if (this.disposed) return;
      this.makeHangar(h);
      yield;
    }
    for (const t of L.towers) {
      if (this.disposed) return;
      this.makeTower(t);
    }
    yield;
    L.radars.slice(0, q.radars).forEach((r, i) => {
      if (!this.disposed) this.makeRadar(r, i);
    });
    yield;
    for (const t of L.turrets) if (!this.disposed) this.makeTurret(t);
    for (const b of L.bunkers) if (!this.disposed) this.makeBunker(b);
    yield;
    for (const d of L.dumps) if (!this.disposed) this.makeDump(d);
    for (const b of L.bladders) if (!this.disposed) this.makeBladder(b);
    if (!this.disposed) this.makeGatehouse(L.gatehouse);
    yield;
    if (this.disposed) return;
    this.fence = new BaseFence(this.ctx, this.kit, L);
    this.fence.build();
    yield;
    for (const p of L.tanks.slice(0, q.tanks)) this.tanks.push({ pose: p, h: null, stolen: false, destroyed: false });
    this.built = true;
  }

  private newStruct(kind: StructKind, pose: BasePose): StructRt {
    return { kind, pose, segs: [], rest: [], half: [], hp: [], mass: [], links: [], handle: null, cols: [], colEntry: -1, alive: 0, crushed: false, jet: null, ang: 0, loose: null };
  }

  private seg(st: StructRt, x: number, y: number, z: number, hx: number, hy: number, hz: number, hp: number, mass: number, pieces: Piece[]): number {
    st.segs.push(pieces);
    st.rest.push(new THREE.Vector3(x, y, z));
    st.half.push(new THREE.Vector3(hx, hy, hz));
    st.hp.push(hp);
    st.mass.push(mass);
    return st.segs.length - 1;
  }

  private makeHangar(h: BasePose & { jx: number; jz: number }): void {
    const k = this.kit;
    const { w: W, d: D, wallH, rise } = HANGAR;
    const st = this.newStruct('hangar', h);
    st.jet = { x: h.jx, z: h.jz };
    const H = BASES.hangar;
    const wl = this.seg(st, -W / 2 + 0.5, wallH / 2, 0, 0.5, wallH / 2, D / 2, H.wallHp, 1.5e5, [k.piece('box', 0, 0, 0, 1, wallH, D, CONCRETE)]);
    const wr = this.seg(st, W / 2 - 0.5, wallH / 2, 0, 0.5, wallH / 2, D / 2, H.wallHp, 1.5e5, [k.piece('box', 0, 0, 0, 1, wallH, D, CONCRETE)]);
    const bk = this.seg(st, 0, wallH / 2, D / 2 - 0.5, W / 2, wallH / 2, 0.5, H.wallHp, 1.8e5, [
      k.piece('box', 0, 0, 0, W, wallH, 1, CONCRETE_D),
      k.piece('half', 0, wallH / 2, 0, W / 2, rise, 0.8, ROOF_B),
    ]);
    for (const s of [wl, wr, bk]) st.links.push({ a: -1, b: s, strength: 1 });
    // hidden ribs (they hold the roof sections: breaking one lets its section drop), then the 6 roof sections
    const n = 6, dz = D / n;
    const ribs: number[] = [];
    for (let i = 0; i < n; i++) {
      const z = -D / 2 + dz / 2 + i * dz;
      const r = this.seg(st, 0, wallH + 0.2, z, W / 2, 0.2, 0.2, Infinity, 2000, []);
      ribs.push(r);
      st.links.push({ a: wl, b: r, strength: 0.5 }, { a: wr, b: r, strength: 0.5 });
    }
    for (let i = 0; i < n; i++) {
      const z = -D / 2 + dz / 2 + i * dz;
      const s = this.seg(st, 0, wallH + rise / 2, z, W / 2, rise / 2, dz / 2, H.roofHp, 2.6e4, [k.piece('arch', 0, -rise / 2, 0, W / 2, rise, dz * 1.01, i % 2 ? ROOF : ROOF_B)]);
      st.links.push({ a: ribs[i], b: s, strength: 1 });
    }
    st.cols.push({ seg: wl, x: -W / 2 + 0.5, y: wallH / 2, z: 0, hx: 0.5, hy: wallH / 2, hz: D / 2 });
    st.cols.push({ seg: wr, x: W / 2 - 0.5, y: wallH / 2, z: 0, hx: 0.5, hy: wallH / 2, hz: D / 2 });
    st.cols.push({ seg: bk, x: 0, y: wallH / 2, z: D / 2 - 0.5, hx: W / 2, hy: wallH / 2, hz: 0.5 });
    this.finishStruct(st, `${this.L.name} hangar`, 'building', [0.35, 1.2], 'metal', ROOF);
  }

  private makeTower(t: BasePose): void {
    const k = this.kit;
    const st = this.newStruct('tower', t);
    const hp = BASES.tower.hp;
    const legs = (): Piece[] => {
      const p: Piece[] = [];
      for (const sx of [-1, 1]) for (const sz of [-1, 1]) p.push(k.piece('box', sx * 1.7, 0, sz * 1.7, 0.32, 5, 0.32, STEEL));
      p.push(k.piece('box', 0, 2.3, 1.7, 3.6, 0.18, 0.18, STEEL), k.piece('box', 0, 2.3, -1.7, 3.6, 0.18, 0.18, STEEL));
      p.push(k.piece('box', 1.7, 0, 0, 0.14, 5.2, 0.14, STEEL, 0.62, 0, 0), k.piece('box', -1.7, 0, 0, 0.14, 5.2, 0.14, STEEL, -0.62, 0, 0));
      return p;
    };
    const s0 = this.seg(st, 0, 2.5, 0, 1.9, 2.5, 1.9, hp, 5000, legs());
    const s1 = this.seg(st, 0, 7.5, 0, 1.9, 2.5, 1.9, hp, 5000, legs());
    const s2 = this.seg(st, 0, 11.5, 0, 2.6, 1.5, 2.6, hp, 4000, [
      k.piece('box', 0, -0.4, 0, 4.4, 2.2, 4.4, OLIVE),
      k.piece('box', 0, -0.1, 0, 4.5, 0.7, 4.5, DARK),
      k.piece('box', 0, 0.95, 0, 5.4, 0.35, 5.4, OLIVE_D),
      k.piece('box', 0, 1.35, 0, 0.5, 0.5, 0.7, WHITE),
    ]);
    st.links.push({ a: -1, b: s0, strength: 1 }, { a: s0, b: s1, strength: 1 }, { a: s1, b: s2, strength: 1 });
    st.cols.push({ seg: s0, x: 0, y: 2.5, z: 0, hx: 1.9, hy: 2.5, hz: 1.9 }, { seg: s1, x: 0, y: 7.5, z: 0, hx: 1.9, hy: 2.5, hz: 1.9 });
    this.finishStruct(st, `${this.L.name} watchtower`, 'tower', undefined, 'metal', OLIVE);
  }

  private makeRadar(r: BasePose, i: number): void {
    const k = this.kit;
    const st = this.newStruct('radar', r);
    st.ang = i * 2.1;
    const s0 = this.seg(st, 0, 4, 0, 1.2, 4, 1.2, 1800, 2.2e4, [k.piece('box', 0, 0, 0, 2.2, 8, 2.2, WHITE), k.piece('box', 0, -3.4, 0, 3.4, 1.2, 3.4, CONCRETE_D)]);
    const s1 = this.seg(st, 0, 11, 0, 1.0, 3, 1.0, 1800, 1.2e4, [
      k.piece('box', 0, 0, 0, 1.6, 6, 1.6, RED),
      k.piece('box', 0, 0.8, 0, 1.7, 1.2, 1.7, WHITE),
      k.piece('box', 0, 3.1, 0, 4.2, 0.4, 4.2, STEEL),
    ]);
    const s2 = this.seg(st, 0, 18.5, 0, 4.5, 4.5, 2, BASES.radarDishHp, 6000, [
      k.piece('dish', 0, 0.6, 0.4, 4.6, 4.6, 4.6, WHITE, -0.3, 0, 0),
      k.piece('box', 0, 0.9, 2.4, 0.22, 0.22, 3.4, STEEL, -0.3, 0, 0),
      k.piece('box', 0, -2.6, -0.3, 1.2, 3, 1.2, STEEL),
      k.piece('box', 0, -0.1, -1.6, 1.6, 1.6, 1.0, OLIVE_D),
    ]);
    st.links.push({ a: -1, b: s0, strength: 1 }, { a: s0, b: s1, strength: 1 }, { a: s1, b: s2, strength: 1 });
    st.cols.push({ seg: s0, x: 0, y: 4, z: 0, hx: 1.2, hy: 4, hz: 1.2 });
    this.finishStruct(st, `${this.L.name} radar`, 'tower', undefined, 'metal', WHITE);
  }

  /** Instances at rest + D03 registration + streamed colliders. */
  private finishStruct(st: StructRt, name: string, kind: 'building' | 'tower', stage: [number, number] | undefined, debris: 'metal' | 'concrete', color: number): void {
    const ctx = this.ctx;
    const { pose } = st;
    const E = this.L.E;
    const o = ctx.origin.offset;
    for (let i = 0; i < st.segs.length; i++) this.kit.add(st.segs[i], this.restFrame(st, i, _f));
    const C = ctx.collapse;
    if (C) {
      _q.setFromAxisAngle(_up, pose.yaw);
      const c = Math.cos(pose.yaw), s = Math.sin(pose.yaw);
      const defs: SegmentDef[] = st.rest.map((p, i) => ({
        // frame-local → LOCAL world (rotation about y by yaw: local x → (c, −s), local z → (s, c))
        center: new THREE.Vector3(pose.ax - o.x + p.x * c + p.z * s, E + p.y, pose.az - o.z - p.x * s + p.z * c),
        half: st.half[i].clone(),
        quat: _q.clone(),
        mass: st.mass[i],
        hp: st.hp[i],
        material: kind === 'building' && st.half[i].y > 2 && i < 3 ? 'concrete' : 'metal',
        write: (j: number, m: THREE.Matrix4 | null) => this.onWrite(st, j, m),
      }));
      try {
        st.handle = C.register({
          name, kind, segments: defs, links: st.links, stageDelay: stage, debrisLook: debris, color,
          onRestore: () => this.onStructRestore(st),
        });
      } catch (err) {
        reportError('[bases] structure register failed', err);
        st.handle = null;
      }
    }
    st.alive = (1 << Math.min(30, st.segs.length)) - 1;
    st.colEntry = this.addColliders(st.cols, pose, (seg) => !st.handle || st.handle.alive(seg));
    this.structs.push(st);
  }

  /** Rest frame of segment i (LOCAL), with the radar's dish turn. */
  private restFrame(st: StructRt, i: number, out: THREE.Matrix4): THREE.Matrix4 {
    const p = st.rest[i];
    const { pose } = st;
    const c = Math.cos(pose.yaw), s = Math.sin(pose.yaw);
    frameAt(this.ctx, pose.ax + p.x * c + p.z * s, this.L.E + p.y, pose.az - p.x * s + p.z * c, pose.yaw, out);
    if (st.kind === 'radar' && i === 2) out.multiply(_r.makeRotationY(st.ang));
    return out;
  }

  private onWrite(st: StructRt, i: number, m: THREE.Matrix4 | null): void {
    if (this.disposed) return;
    const pieces = st.segs[i];
    if (!pieces || !pieces.length) return;
    if (st.kind === 'radar' && i === 2) {
      if (m) {
        st.loose = null;
        this.kit.place(pieces, _f2.copy(m).multiply(_r.makeRotationY(st.ang)));
        return;
      }
      // the dish was shot off a standing mast: it falls (own tumble) instead of vanishing
      if (st.handle?.alive(1) && !st.loose) {
        this.restFrame(st, 2, _f2);
        st.loose = this.makeLoose(pieces, _f2, 4.5, 6);
        return;
      }
    }
    this.kit.place(pieces, m);
  }

  private onStructRestore(st: StructRt): void {
    st.loose = null;
    st.crushed = false;
    st.alive = (1 << Math.min(30, st.segs.length)) - 1;
    for (let i = 0; i < st.segs.length; i++) this.kit.place(st.segs[i], this.restFrame(st, i, _f));
    this.syncColliders(st.colEntry, st.cols, () => true);
  }

  // ─────────────────────────────── D01 things ───────────────────────────────
  private newThing(kind: ThingKind, pose: BasePose): ThingRt {
    return { kind, pose, pieces: [], head: [], dh: null, cols: [], colEntry: -1, state: 0, cook: null, yaw: pose.yaw, loose: null, tx: NaN, tz: NaN, sam: null, target: null, cool: 0, salvo: 0, salvoT: 0 };
  }

  private thingFrame(t: ThingRt, out: THREE.Matrix4, dy = 0): THREE.Matrix4 {
    return frameAt(this.ctx, t.pose.ax, this.L.E + dy, t.pose.az, t.pose.yaw, out);
  }

  private register(t: ThingRt, cy: number, half: THREE.Vector3, hp: number, material: 'concrete' | 'metal', resist?: Partial<Record<'bullet' | 'fire' | 'beam' | 'impact' | 'explosion', number>>): void {
    const D = this.ctx.damage;
    if (!D) return;
    const o = this.ctx.origin.offset;
    try {
      t.dh = D.register({
        kind: 'structure', material, center: bPos.set(t.pose.ax - o.x, this.L.E + cy, t.pose.az - o.z), half, yaw: t.pose.yaw, hp, owner: t, height: cy * 2,
        resist,
        onHit: (_h, hit) => this.onThingHit(t, hit),
        onDestroyed: (_h, hit) => this.onThingDead(t, hit),
        onRestore: () => this.onThingRestore(t),
      });
    } catch (err) {
      reportError('[bases] destructible register failed', err);
    }
  }

  private place(t: ThingRt): void {
    this.kit.add(t.pieces, this.thingFrame(t, _f));
    if (t.head.length) this.kit.add(t.head, this.headFrame(t, _f));
    t.colEntry = this.addColliders(t.cols, t.pose, (seg) => t.state !== 2 || (t.kind === 'dump' ? seg !== -2 : t.kind === 'bunker'));
    this.things.push(t);
  }

  private headFrame(t: ThingRt, out: THREE.Matrix4): THREE.Matrix4 {
    if (t.kind === 'turret') return frameAt(this.ctx, t.pose.ax, this.L.E + 3.3, t.pose.az, t.yaw, out);
    return this.thingFrame(t, out);
  }

  private makeTurret(p: BasePose): void {
    const k = this.kit;
    const t = this.newThing('turret', p);
    const n = this.things.reduce((a, x) => a + (x.kind === 'turret' ? 1 : 0), 0);
    t.sam = this.sam.launcher(`${this.L.id}.turret${n}`);
    t.cool = 1.5 + n * 1.7;
    t.pieces.push(k.piece('box', 0, 1.1, 0, 5, 2.2, 5, OLIVE_D), k.piece('box', 0, 2.55, 0, 3.4, 0.7, 3.4, DARK));
    t.head.push(
      k.piece('box', 0, 0.3, 0, 2.6, 1.5, 2.4, OLIVE),
      k.piece('box', 1.95, 0.8, 0.2, 0.95, 1.1, 3.8, OLIVE_D, -0.45, 0, 0),
      k.piece('box', -1.95, 0.8, 0.2, 0.95, 1.1, 3.8, OLIVE_D, -0.45, 0, 0),
      k.piece('box', 1.95, 1.65, 2.1, 0.7, 0.7, 0.12, RED, -0.45, 0, 0),
      k.piece('box', -1.95, 1.65, 2.1, 0.7, 0.7, 0.12, RED, -0.45, 0, 0),
      k.piece('box', 0, 1.7, -0.9, 1.7, 1.2, 0.14, WHITE, 0.2, 0, 0),
    );
    t.cols.push({ seg: -1, x: 0, y: 1.6, z: 0, hx: 2.5, hy: 1.6, hz: 2.5 });
    this.register(t, 2, new THREE.Vector3(2.6, 2, 2.6), BASES.turret.hp, 'metal');
    this.place(t);
  }

  private makeBunker(p: BasePose): void {
    const k = this.kit;
    const t = this.newThing('bunker', p);
    t.pieces.push(
      k.piece('box', 0, 3, 0, 22, 6, 14, CONCRETE),
      k.piece('prism', 0, 3.7, -1.6, 32, 7.8, 12.4, BERM),
      k.piece('box', 0, 1.9, 7.05, 5, 3.8, 0.3, DARK),
      k.piece('box', 0, 4.4, 7.1, 7, 0.5, 0.5, CONCRETE_D),
      k.piece('box', 5, 8.1, -2, 0.8, 1.8, 0.8, CONCRETE_D),
      k.piece('box', -5, 8.1, -2, 0.8, 1.8, 0.8, CONCRETE_D),
    );
    t.cols.push({ seg: -1, x: 0, y: 3.8, z: -0.4, hx: 13, hy: 3.8, hz: 7.4 });
    this.register(t, 3.5, new THREE.Vector3(13, 4, 7.5), BASES.bunkerHp, 'concrete', { bullet: 0.02, fire: 0.05, beam: 0.3, impact: 0.2 });
    this.place(t);
  }

  private makeDump(p: BasePose): void {
    const k = this.kit;
    const t = this.newThing('dump', p);
    t.pieces.push(
      k.piece('prism', 0, 2.25, -14, 8, 4.5, 34, BERM_D, 0, Math.PI / 2, 0),
      k.piece('prism', -17, 2.25, 0, 8, 4.5, 28, BERM_D),
      k.piece('prism', 17, 2.25, 0, 8, 4.5, 28, BERM_D),
    );
    t.head.push(
      k.piece('box', 0, 2, -3, 14, 4, 10, OLIVE),
      k.piece('box', 0, 4.25, -3, 15, 0.5, 11, OLIVE_D),
      k.piece('box', 0, 1.6, 2.05, 4, 3.2, 0.2, DARK),
      k.piece('box', -5, 0.8, 5, 2.2, 1.6, 1.6, CRATE),
      k.piece('box', -2.4, 0.8, 5.4, 2.2, 1.6, 1.6, CRATE),
      k.piece('box', -3.7, 2.4, 5.2, 2.2, 1.6, 1.6, CRATE),
      k.piece('box', 3, 0.8, 5, 2.2, 1.6, 1.6, CRATE),
      k.piece('box', 5.6, 0.8, 5.3, 2.2, 1.6, 1.6, CRATE),
      k.piece('box', 4.3, 2.4, 5.1, 2.2, 1.6, 1.6, RED),
    );
    t.cols.push(
      { seg: -1, x: 0, y: 2.25, z: -14, hx: 17, hy: 2.25, hz: 3 },
      { seg: -1, x: -17, y: 2.25, z: 0, hx: 3, hy: 2.25, hz: 14 },
      { seg: -1, x: 17, y: 2.25, z: 0, hx: 3, hy: 2.25, hz: 14 },
      { seg: -2, x: 0, y: 2, z: -3, hx: 7, hy: 2, hz: 5 },
    );
    this.register(t, 2, new THREE.Vector3(8, 2.6, 8), CHAIN_KINDS.ammo.hp, 'metal');
    this.place(t);
  }

  private makeBladder(p: BasePose): void {
    const t = this.newThing('bladder', p);
    t.pieces.push(this.kit.piece('cyl', 0, 0.65, 0, 2.6, 1.3, 4.4, BLADDER));
    this.register(t, 0.7, new THREE.Vector3(2.6, 0.7, 4.4), BASES.bladder.hp, 'metal');
    this.place(t);
  }

  private makeGatehouse(p: BasePose): void {
    const k = this.kit;
    const t = this.newThing('gatehouse', p);
    t.pieces.push(k.piece('box', 0, 1.4, 0, 4, 2.8, 4, WHITE), k.piece('box', 0, 2.95, 0, 4.8, 0.3, 4.8, OLIVE_D), k.piece('box', 0, 1.7, 2.02, 3, 1, 0.08, 0x4f6f80));
    t.cols.push({ seg: -1, x: 0, y: 1.4, z: 0, hx: 2, hy: 1.4, hz: 2 });
    this.place(t);
  }

  private onThingHit(t: ThingRt, hit: DamageHit): void {
    const src = hit.input.source ?? '';
    if (!src.startsWith('bases') && !this.alerted && hit.amount > 0) {
      this.alerted = true;
      this.onAlert(this);
    }
    if (t.kind === 'dump' && t.state === 0) {
      const kind = hit.input.kind;
      if (hit.amount >= CHAIN_KINDS.ammo.hp * 0.25 || kind === 'fire' || kind === 'lava') this.ignite(t);
    }
  }

  private onThingDead(t: ThingRt, _hit: DamageHit | null): void {
    if (this.disposed) return;
    const fx = this.ctx.fx;
    const o = this.ctx.origin.offset;
    if (t.kind === 'dump') {
      this.ignite(t);
      return;
    }
    if (t.state === 2) return;
    t.state = 2;
    if (t.kind === 'turret') {
      t.salvo = 0;
      t.target = null;
      visPos.set(t.pose.ax - o.x, this.L.E + 3, t.pose.az - o.z);
      try {
        fx.blast?.({ position: visPos, tier: 'medium', radius: 14, fireball: 5, impulse: 12, source: 'bases.turret', sourceRef: t });
      } catch {
        /* fx */
      }
      this.kit.tint(t.pieces, 0.3);
      this.headFrame(t, _f2);
      t.loose = this.makeLoose(t.head, _f2, 1.6, 16);
      this.syncColliders(t.colEntry, t.cols, () => false);
    } else if (t.kind === 'bunker') {
      visPos.set(t.pose.ax - o.x, this.L.E + 3, t.pose.az - o.z);
      try {
        fx.blast?.({ position: visPos, tier: 'huge', radius: 40, fireball: 16, impulse: 26, source: 'bases.bunker', sourceRef: t });
        this.ctx.damage?.rubble.addPile({ center: visPos, halfX: 12, halfZ: 8, height: 3.5, yaw: t.pose.yaw, look: 'concrete', color: CONCRETE, smoke: 1 });
        this.ctx.damage?.debris.burst(visPos, { count: 14, size: 1.6, look: 'concrete', speed: 18, hot: 0.4 });
      } catch {
        /* fx */
      }
      // cracked: sunk, tilted, scorched
      this.thingFrame(t, _f2, -2.2).multiply(_r.makeRotationX(0.07));
      this.kit.place(t.pieces, _f2);
      this.kit.tint(t.pieces, 0.45);
      this.ctx.events.emit('toast', { text: `💥 ${this.L.name}: a bunker cracked open`, ms: 2200 });
    } else if (t.kind === 'bladder') {
      visPos.set(t.pose.ax - o.x, this.L.E + 1, t.pose.az - o.z);
      try {
        fx.blast?.({ position: visPos, tier: 'medium', radius: BASES.bladder.radius, fireball: 9, impulse: 16, source: 'bases.bladder', sourceRef: t });
        fx.fuelFire?.({ position: visPos, size: 7, duration: 30, onWater: false });
      } catch {
        /* fx */
      }
      this.thingFrame(t, _f2, -0.55);
      this.kit.place(t.pieces, _f2.multiply(_r.makeScale(1.15, 0.12, 1.1)));
      this.kit.tint(t.pieces, 0.25);
    }
  }

  private onThingRestore(t: ThingRt): void {
    if (t.cook) {
      t.cook.done = true;
      t.cook = null;
    }
    t.state = 0;
    t.loose = null;
    t.yaw = t.pose.yaw;
    this.kit.place(t.pieces, this.thingFrame(t, _f));
    this.kit.tint(t.pieces, 1);
    if (t.head.length) {
      this.kit.place(t.head, this.headFrame(t, _f));
      this.kit.tint(t.head, 1);
    }
    this.syncColliders(t.colEntry, t.cols, () => true);
  }

  /** Light an ammo dump: the 20 s cook-off, then the big blast. */
  ignite(t: ThingRt): boolean {
    if (t.kind !== 'dump' || t.state !== 0 || this.disposed) return false;
    t.state = 1;
    this.kit.tint(t.head, 0.55);
    t.cook = this.cook.start(t.pose.ax, this.L.E + 4.5, t.pose.az, t, () => this.dumpFinal(t));
    this.ctx.events.emit('toast', { text: `🔥 COOK-OFF · ${this.L.name}: an ammo dump is burning, ${BASES.cook.seconds} s to the big one`, ms: 3200 });
    this.ctx.events.emit('bases.cookoff', { base: this.L.id, phase: 'start' });
    return true;
  }

  private dumpFinal(t: ThingRt): void {
    if (this.disposed || t.state !== 1) return;
    t.state = 2;
    t.cook = null;
    this.finals++;
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const C = BASES.cook;
    bPos.set(t.pose.ax - o.x, this.L.E + 2, t.pose.az - o.z);
    try {
      if (ctx.fx.blast) ctx.fx.blast({ position: bPos, tier: 'huge', radius: C.finalR, fireball: C.finalFireball, impulse: 36, source: 'bases.cookoff', sourceRef: t, shock: true });
      else ctx.fx.explosion(bPos, 6);
      ctx.fx.fuelFire?.({ position: bPos, size: 12, duration: 45, onWater: false });
      ctx.damage?.rubble.addPile({ center: bPos, halfX: 8, halfZ: 6, height: 1.6, yaw: t.pose.yaw, look: 'ash', smoke: 1 });
    } catch (err) {
      reportError('[bases] final blast', err);
    }
    this.kit.place(t.head, null);
    this.syncColliders(t.colEntry, t.cols, (seg) => seg !== -2);
    // the mushroom: a rising stem, then the cap rolling out on top (visual blasts only)
    const ax = t.pose.ax, az = t.pose.az, E = this.L.E;
    this.after(0.22, () => this.visual(ax, E + 26, az, 0, 38, 0, C.finalFireball * 0.7));
    this.after(0.6, () => this.visual(ax, E + 62, az, 0, 16, 0, C.finalFireball * 1.05));
    this.after(1.05, () => this.visual(ax, E + 84, az, 0, 6, 0, C.finalFireball * 1.2));
    // the shock ring flattens the base's watchtowers, nearest first
    for (const st of this.structs) {
      if (st.kind !== 'tower' || !st.handle || st.handle.broken) continue;
      const dx = st.pose.ax - ax, dz = st.pose.az - az;
      const d = Math.sqrt(dx * dx + dz * dz);
      this.after(d / BASES.tower.shock, () => this.toppleTower(st, dx / (d || 1), dz / (d || 1)));
    }
    this.onFinalBlast(this, bPos);
  }

  private visual(ax: number, y: number, az: number, vx: number, vy: number, vz: number, fireball: number): void {
    const o = this.ctx.origin.offset;
    try {
      this.ctx.fx.blast?.({ position: visPos.set(ax - o.x, y, az - o.z), velocity: visVel.set(vx, vy, vz), tier: 'huge', fireball, damage: false, legacy: false, shock: false, sound: false, camera: false, chunks: false, fires: false, source: 'bases.mushroom' });
    } catch {
      /* fx */
    }
  }

  private toppleTower(st: StructRt, dx: number, dz: number): void {
    const h = st.handle;
    if (!h || h.broken || this.disposed) return;
    try {
      if (h.topple) h.topple(dirV.set(dx, 0, dz), { segment: 0, tilt0: 0.08, omega0: 0.5 });
      else h.breakSegment(0);
    } catch (err) {
      reportError('[bases] topple', err);
    }
  }

  private after(s: number, fn: () => void): void {
    this.timers.push({ t: this.time + s, fn });
  }

  // ─────────────────────────────── loose pieces (dish, turret heads) ───────────────────────────────
  private makeLoose(pieces: Piece[], frame: THREE.Matrix4, halfH: number, up: number): Loose {
    const o = this.ctx.origin.offset;
    const q = new THREE.Quaternion();
    frame.decompose(_v, q, _w);
    const a = Math.random() * Math.PI * 2;
    return {
      pieces, x: _v.x + o.x, y: _v.y, z: _v.z + o.z,
      vx: Math.sin(a) * 6, vy: up, vz: Math.cos(a) * 6,
      q, w: new THREE.Vector3((Math.random() - 0.5) * 4, (Math.random() - 0.5) * 3, (Math.random() - 0.5) * 4),
      halfH, landed: 0, rest: false,
    };
  }

  private stepLoose(l: Loose, dt: number): void {
    if (l.rest) return;
    l.vy -= 9.81 * dt;
    l.x += l.vx * dt;
    l.y += l.vy * dt;
    l.z += l.vz * dt;
    const wl = l.w.length();
    if (wl > 1e-4) l.q.premultiply(_q.setFromAxisAngle(_v.copy(l.w).divideScalar(wl), wl * dt));
    const floor = this.L.E + l.halfH * 0.45;
    if (l.y < floor) {
      l.y = floor;
      const o = this.ctx.origin.offset;
      if (l.landed++ === 0) {
        crushPos.set(l.x - o.x, this.L.E + 0.5, l.z - o.z);
        try {
          this.ctx.fx.dust(crushPos, 2.4);
          this.ctx.damage?.apply({ position: crushPos, radius: l.halfH + 2, impulse: 6, kind: 'crush', damage: 400, source: 'bases.falling' });
        } catch {
          /* fx */
        }
      }
      if (Math.abs(l.vy) < 2.5 || l.landed > 3) {
        l.rest = true;
        l.vx = l.vy = l.vz = 0;
      } else {
        l.vy = -l.vy * 0.25;
        l.vx *= 0.4;
        l.vz *= 0.4;
        l.w.multiplyScalar(0.35);
      }
    }
    const o = this.ctx.origin.offset;
    _f.compose(_v.set(l.x - o.x, l.y, l.z - o.z), l.q, _w.set(1, 1, 1));
    this.kit.place(l.pieces, _f);
  }

  // ─────────────────────────────── colliders ───────────────────────────────
  private addColliders(cols: ColSpec[], pose: BasePose, enabled: (seg: number) => boolean): number {
    if (!cols.length) return -1;
    const ctx = this.ctx;
    const E = this.L.E;
    const c = Math.cos(pose.yaw), s = Math.sin(pose.yaw);
    let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity, maxY = E;
    for (const cs of cols) {
      const r = Math.sqrt(cs.hx * cs.hx + cs.hz * cs.hz);
      const x = pose.ax + cs.x * c + cs.z * s, z = pose.az - cs.x * s + cs.z * c;
      minX = Math.min(minX, x - r);
      maxX = Math.max(maxX, x + r);
      minZ = Math.min(minZ, z - r);
      maxZ = Math.max(maxZ, z + r);
      maxY = Math.max(maxY, E + cs.y + cs.hy);
    }
    const grp = groups(G.WORLD, G.ALL);
    try {
      return ctx.colliders.addStatic('bases', { minX, minY: E - 1, minZ, maxX, maxY, maxZ }, () => {
        const o = ctx.origin.offset;
        const out: RAPIER_T.Collider[] = [];
        const rot = { x: 0, y: Math.sin(pose.yaw / 2), z: 0, w: Math.cos(pose.yaw / 2) };
        for (const cs of cols) {
          const x = pose.ax + cs.x * c + cs.z * s - o.x, z = pose.az - cs.x * s + cs.z * c - o.z;
          const desc = RAPIER.ColliderDesc.cuboid(cs.hx, cs.hy, cs.hz).setTranslation(x, E + cs.y, z).setRotation(rot).setCollisionGroups(grp).setFriction(0.8);
          const col = ctx.physics.world.createCollider(desc);
          ctx.physics.tag(col, { kind: 'building', material: 'concrete' });
          if (!enabled(cs.seg)) col.setEnabled(false);
          out.push(col);
        }
        return out;
      });
    } catch (err) {
      reportError('[bases] colliders', err);
      return -1;
    }
  }

  private syncColliders(entry: number, cols: ColSpec[], enabled: (seg: number) => boolean): void {
    if (entry < 0) return;
    const list = this.ctx.colliders.collidersOf(entry);
    if (!list) return;
    for (let k = 0; k < list.length && k < cols.length; k++) {
      const on = enabled(cols[k].seg);
      try {
        if (list[k].isEnabled() !== on) list[k].setEnabled(on);
      } catch {
        /* removed */
      }
    }
  }

  // ─────────────────────────────── tanks ───────────────────────────────
  private tankParkDist(fx: number, fz: number): number {
    const t = this.L.tanks[0];
    if (!t) return Infinity;
    const dx = t.ax - fx, dz = t.az - fz;
    return Math.sqrt(dx * dx + dz * dz);
  }

  private updateTanks(fx: number, fz: number): void {
    const fleet = this.ctx.fleet;
    if (!fleet || !this.tanks.length) return;
    const d = this.tankParkDist(fx, fz);
    const o = this.ctx.origin.offset;
    for (const t of this.tanks) {
      const h = t.h;
      if (h) {
        if (!h.alive) {
          t.h = null;
          if ((h as { dead?: boolean }).dead) t.destroyed = true;
          continue;
        }
        const p = h.position;
        const dx = p.x + o.x - t.pose.ax, dz = p.z + o.z - t.pose.az;
        if (!t.stolen && dx * dx + dz * dz > 64) t.stolen = true;
        if ((h as { dead?: boolean }).dead) t.destroyed = true;
        if (d > BASES.tankFar && !t.stolen && !t.destroyed && !this.isDriven(h)) {
          try {
            h.despawn();
          } catch {
            /* gone */
          }
          t.h = null;
        }
        continue;
      }
      if (t.stolen || t.destroyed || d > BASES.tankNear) continue;
      try {
        t.h = fleet.spawn('tank', { position: { x: t.pose.ax - o.x, y: this.L.E + 0.4, z: t.pose.az - o.z }, yaw: t.pose.yaw }, { ai: 'parked', color: '#5b6640' });
      } catch (err) {
        reportError('[bases] tank spawn', err);
        t.destroyed = true;
      }
    }
  }

  private isDriven(h: FleetVehicleHandle): boolean {
    const m = (this.ctx.features as { heavy?: { machine?: { fv?: unknown } | null } }).heavy?.machine;
    return !!m && m.fv === h;
  }

  /** The nearest parked base tank within r m of a LOCAL point. */
  parkedTankNear(p: THREE.Vector3, r: number): FleetVehicleHandle | null {
    let best: FleetVehicleHandle | null = null;
    let bd = r * r;
    for (const t of this.tanks) {
      const h = t.h;
      if (!h || !h.alive || t.destroyed || (h as { dead?: boolean }).dead || this.isDriven(h)) continue;
      const d = h.position.distanceToSquared(p);
      if (d < bd) {
        bd = d;
        best = h;
      }
    }
    return best;
  }

  /** Force the parked tanks in now (commands). */
  spawnTanksNow(): void {
    const t = this.L.tanks[0];
    if (t && this.built) this.updateTanks(t.ax, t.az);
  }

  // ─────────────────────────────── update ───────────────────────────────
  update(dt: number, fx: number, fz: number): void {
    if (!this.built || this.disposed) return;
    this.time += dt;
    // timers (mushroom, tower ring, roof folds, jet crush)
    for (let i = this.timers.length - 1; i >= 0; i--) {
      const tm = this.timers[i];
      if (tm.t > this.time) continue;
      this.timers.splice(i, 1);
      try {
        tm.fn();
      } catch (err) {
        reportError('[bases] timer', err);
      }
    }
    // radar dishes turn; loose pieces tumble
    const spin = BASES.radarSpin;
    for (const st of this.structs) {
      if (st.kind !== 'radar') continue;
      if (st.loose) {
        this.stepLoose(st.loose, dt);
        continue;
      }
      const h = st.handle;
      if (h && (h.broken || !h.alive(2))) continue;
      st.ang += spin * dt;
      if (this.dist < 6000) this.kit.place(st.segs[2], this.restFrame(st, 2, _f));
    }
    for (const t of this.things) {
      if (t.loose) this.stepLoose(t.loose, dt);
      else if (t.kind === 'turret' && t.state === 0 && this.dist < 6000) {
        this.aimTurret(t, dt);
        this.fireTurret(t, dt);
      }
    }
    if (this.launchGap > 0) this.launchGap -= dt;
    if (this.fence && this.dist < 4000) this.fence.update(dt, this.ctx.control.active.focus);
    // structure polls (5 Hz): roof folds, jet crush, colliders of fallen segments
    this.pollT -= dt;
    if (this.pollT <= 0) {
      this.pollT = 0.2;
      for (const st of this.structs) this.poll(st);
      if (this.dist < 6000) this.retargetAll();
      this.updateTanks(fx, fz);
    }
  }

  private poll(st: StructRt): void {
    const h = st.handle;
    if (!h) return;
    let mask = 0;
    const n = Math.min(30, st.segs.length);
    for (let i = 0; i < n; i++) if (h.alive(i)) mask |= 1 << i;
    const lost = st.alive & ~mask;
    st.alive = mask;
    if (!lost) return;
    this.syncColliders(st.colEntry, st.cols, (seg) => seg < 0 || (mask & (1 << seg)) !== 0);
    if (st.kind !== 'hangar') return;
    // roof sections 9..14, ribs 3..8: a lost section folds its neighbours one after another
    const F = BASES.hangar.fold;
    // a side wall went: the roof caves in from that side, section by section
    if (lost & 3) {
      for (let k = 0; k < 6; k++) {
        const kk = lost & 1 ? k : 5 - k;
        this.after(0.15 + k * (F[0] + Math.random() * (F[1] - F[0])), () => {
          if (!this.disposed && h.alive(3 + kk)) h.breakSegment(3 + kk);
        });
      }
    }
    for (let k = 0; k < 6; k++) {
      if (!(lost & (1 << (9 + k)))) continue;
      for (const nb of [k - 1, k + 1]) {
        if (nb < 0 || nb > 5 || !(mask & (1 << (9 + nb)))) continue;
        this.after(F[0] + Math.random() * (F[1] - F[0]), () => {
          if (!this.disposed && h.alive(3 + nb) && h.alive(9 + nb)) h.breakSegment(3 + nb);
        });
      }
      if (!st.crushed && st.jet) {
        st.crushed = true;
        const jet = st.jet;
        this.after(0.7, () => {
          const o = this.ctx.origin.offset;
          crushPos.set(jet.x - o.x, this.L.E + 2, jet.z - o.z);
          try {
            this.ctx.damage?.apply({ position: crushPos, radius: 9, impulse: 4, kind: 'crush', damage: 5000, source: 'bases.hangar' });
          } catch {
            /* damage */
          }
        });
      }
    }
  }

  /**
   * S09-b turret targets (5 Hz): one gather per base (X01's sky + player sources), then per turret YOU once the base is
   * on alert and within `playerRange`, else the nearest sky-traffic plane within `range`. No weapon system → the old
   * visual-only tracking.
   */
  private retargetAll(): void {
    const T = BASES.turret;
    const o = this.ctx.origin.offset;
    const hostile = this.alerted && BASES.hostile;
    if (!this.sam.ready) {
      for (const t of this.things) if (t.kind === 'turret' && t.state === 0) this.retarget(t);
      return;
    }
    const list = this.sam.gather(this.L.ax - o.x, this.L.E, this.L.az - o.z, T.range + 1800, hostile);
    const pr2 = T.playerRange * T.playerRange;
    for (const t of this.things) {
      if (t.kind !== 'turret' || t.state !== 0) continue;
      let best: WeaponTarget | null = null;
      let bd = T.range * T.range;
      let you: WeaponTarget | null = null;
      for (let i = 0; i < list.length; i++) {
        const g = list[i];
        if (!g.alive() || g.stealth >= 1) continue;
        const dx = g.pos.x + o.x - t.pose.ax, dz = g.pos.z + o.z - t.pose.az;
        const d = dx * dx + dz * dz;
        if (g.key === 'player') {
          if (d < pr2) you = g;
        } else if (d < bd) {
          bd = d;
          best = g;
        }
      }
      const pick = you ?? best;
      if (pick !== t.target) t.salvo = 0;
      t.target = pick;
      if (pick) {
        t.tx = pick.pos.x + o.x;
        t.tz = pick.pos.z + o.z;
      } else t.tx = t.tz = NaN;
    }
  }

  /** S09-b: salvos (2 SAMs 0.45 s apart) once the head is on the target and it is within reach. */
  private fireTurret(t: ThingRt, dt: number): void {
    const T = BASES.turret;
    if (t.cool > 0) t.cool -= dt;
    const g = t.target;
    if (!t.sam || !g) return;
    if (t.salvo > 0) {
      t.salvoT -= dt;
      if (t.salvoT > 0 || this.launchGap > 0) return;
      if (!g.alive()) {
        t.salvo = 0;
        return;
      }
      this.headFrame(t, _f2);
      if (this.sam.fire(t.sam, _f2, g)) this.onLaunch(this, g);
      t.salvo--;
      t.salvoT = T.salvoGap;
      this.launchGap = T.baseGap;
      return;
    }
    const you = g.key === 'player';
    if (t.cool > 0 || (!you && !T.skyFire) || !g.alive()) return;
    const want = Math.atan2(t.tx - t.pose.ax, t.tz - t.pose.az);
    let e = want - t.yaw;
    e = Math.atan2(Math.sin(e), Math.cos(e));
    if (Math.abs(e) > 0.15) return;
    const o = this.ctx.origin.offset;
    const dx = g.pos.x + o.x - t.pose.ax, dy = g.pos.y - this.L.E, dz = g.pos.z + o.z - t.pose.az;
    const d2 = dx * dx + dy * dy + dz * dz;
    const R = you ? T.playerRange : T.skyRange;
    if (d2 > R * R || d2 < T.minRange * T.minRange) return;
    t.salvo = T.salvo;
    t.salvoT = 0;
    t.cool = you ? T.reloadPlayer : T.reloadSky;
  }

  /** Visual-only tracking (no X01): you once the base is on alert, else the nearest sky-traffic plane within range. */
  private retarget(t: ThingRt): void {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    t.tx = t.tz = NaN;
    if (this.alerted && BASES.hostile) {
      const f = ctx.control.active.focus;
      if (f) {
        t.tx = f.x + o.x;
        t.tz = f.z + o.z;
      }
      return;
    }
    const sky = ctx.missiles?.sky;
    if (!sky) return;
    let bd = BASES.turret.range * BASES.turret.range;
    for (let i = 0; i < sky.length; i++) {
      const p = sky[i];
      const dx = p.ax - t.pose.ax, dz = p.az - t.pose.az;
      const d = dx * dx + dz * dz;
      if (d < bd) {
        bd = d;
        t.tx = p.ax;
        t.tz = p.az;
      }
    }
  }

  private aimTurret(t: ThingRt, dt: number): void {
    const tx = t.tx, tz = t.tz;
    let want: number;
    if (tx === tx) want = Math.atan2(tx - t.pose.ax, tz - t.pose.az);
    else want = t.pose.yaw + Math.sin(this.time * 0.25 + t.pose.ax * 0.01) * 1.2; // scanning
    let d = want - t.yaw;
    d = Math.atan2(Math.sin(d), Math.cos(d));
    const step = BASES.turret.turn * dt;
    if (Math.abs(d) < 1e-3) return;
    t.yaw += Math.max(-step, Math.min(step, d));
    this.kit.place(t.head, this.headFrame(t, _f));
  }

  // ─────────────────────────────── queries ───────────────────────────────
  /** ABSOLUTE aim point of the first intact thing of a kind (null = none left). */
  aim(kind: 'dump' | 'hangar' | 'radar' | 'bunker' | 'tower' | 'turret'): { x: number; y: number; z: number } | null {
    const E = this.L.E;
    if (kind === 'hangar' || kind === 'radar' || kind === 'tower') {
      for (const st of this.structs) {
        if (st.kind !== kind) continue;
        if (st.handle?.broken) continue;
        const y = kind === 'hangar' ? E + HANGAR.wallH + HANGAR.rise * 0.6 : kind === 'radar' ? E + 17 : E + 10;
        return { x: st.pose.ax, y, z: st.pose.az };
      }
      return null;
    }
    for (const t of this.things) if (t.kind === kind && t.state === 0) return { x: t.pose.ax, y: E + (kind === 'bunker' ? 6 : 3), z: t.pose.az };
    return null;
  }

  /** Light the first intact ammo dump (command). */
  igniteNext(): boolean {
    for (const t of this.things) if (t.kind === 'dump' && t.state === 0) return this.ignite(t);
    return false;
  }

  igniteAll(): number {
    let n = 0;
    for (const t of this.things) if (t.kind === 'dump' && t.state === 0 && this.ignite(t)) n++;
    return n;
  }

  get stats(): BaseStats {
    let hangars = 0, hangarsIntact = 0, radarsUp = 0, towersUp = 0;
    for (const st of this.structs) {
      const broken = !!st.handle?.broken;
      if (st.kind === 'hangar') {
        hangars++;
        if (!broken) hangarsIntact++;
      } else if (st.kind === 'radar' && !broken) radarsUp++;
      else if (st.kind === 'tower' && !broken) towersUp++;
    }
    let ammo = 0, ammoIntact = 0, cooking = 0, bunkersIntact = 0, turretsUp = 0;
    for (const t of this.things) {
      if (t.kind === 'dump') {
        ammo++;
        if (t.state === 0) ammoIntact++;
        else if (t.state === 1) cooking++;
      } else if (t.kind === 'bunker' && t.state === 0) bunkersIntact++;
      else if (t.kind === 'turret' && t.state === 0) turretsUp++;
    }
    let tanksParked = 0;
    for (const t of this.tanks) if (!t.stolen && !t.destroyed) tanksParked++;
    return { hangars, hangarsIntact, ammo, ammoIntact, cooking, tanks: this.tanks.length, tanksParked, radarsUp, bunkersIntact, towersUp, turretsUp };
  }

  /** `bases reset`: D01 / D03 restore around the base (structures, things, the airport's planes), tanks back on their spots. */
  reset(): void {
    const o = this.ctx.origin.offset;
    for (const t of this.things) {
      if (t.cook) {
        t.cook.done = true;
        t.cook = null;
      }
      this.cook.cancel(t);
    }
    this.timers.length = 0;
    try {
      this.ctx.damage?.restoreAll({ near: bPos.set(this.L.ax - o.x, this.L.E, this.L.az - o.z), radius: 2000 });
    } catch (err) {
      reportError('[bases] restore', err);
    }
    // anything D01 did not bring back (no handle: a missing D01)
    for (const t of this.things) if (t.state !== 0) this.onThingRestore(t);
    for (const st of this.structs) if (st.loose) this.onStructRestore(st);
    for (const t of this.tanks) {
      if (t.h && !this.isDriven(t.h)) {
        try {
          t.h.despawn();
        } catch {
          /* gone */
        }
        t.h = null;
      }
      if (!t.h) {
        t.stolen = false;
        t.destroyed = false;
      }
    }
    this.fence?.restore();
    this.alerted = false;
    this.finals = 0;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const t of this.things) {
      if (t.cook) t.cook.done = true;
      this.cook.cancel(t);
      try {
        t.dh?.unregister();
      } catch {
        /* gone */
      }
      t.dh = null;
      this.kit.remove(t.pieces);
      this.kit.remove(t.head);
      if (t.colEntry >= 0) this.ctx.colliders.remove(t.colEntry);
    }
    for (const st of this.structs) {
      try {
        st.handle?.unregister();
      } catch {
        /* gone */
      }
      st.handle = null;
      for (const p of st.segs) this.kit.remove(p);
      if (st.colEntry >= 0) this.ctx.colliders.remove(st.colEntry);
    }
    // parked tanks go; the ones you drove off stay yours
    for (const t of this.tanks) {
      const h = t.h;
      if (!h || t.stolen || this.isDriven(h)) continue;
      try {
        h.despawn();
      } catch {
        /* gone */
      }
    }
    this.fence?.dispose();
    this.fence = null;
    this.tanks.length = 0;
    this.things.length = 0;
    this.structs.length = 0;
    this.timers.length = 0;
  }
}
