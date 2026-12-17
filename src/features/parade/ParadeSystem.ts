import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { Handoff } from '../../game/registry';
import { RAPIER, G, groups } from '../../core/Physics';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { libMaterial } from '../../core/materials';
import { warmMaterials } from '../../core/warm';
import { Rng } from '../../core/rng';
import { randomAppearance, lookAppearance, type Appearance } from '../../npc/appearance';
import type { FxKit } from '../../fx/kit';
import { CELL, RAMP } from '../../fx/textures';
import type { CharacterHandle } from '../characters/types';
import type { DamageHit, DestructibleHandle } from '../damage/types';
import { bodyMatrix, canopyPose } from '../skydive/pose';
import { BAND_SECTIONS } from '../../audio/cine/ParadeSounds';
import { Balloon, Rope } from './Balloon';
import { BALLOON_BY, BALLOONS, balloonGeometry, type BalloonDef, type BalloonId } from './BalloonModels';
import { makeVinyl } from './BalloonMaterial';
import { PARADE } from './config';
import { BED_Y, FLOAT_NAMES, GAG, barrierParts, cannonParts, floatGeometry, mergeStreet, recordGeometry, type FloatId } from './FloatModels';
import { Route, cityRoute, routeAt } from './Route';

// ─────────────────────────────── types ───────────────────────────────
interface Person {
  h: CharacterHandle;
  down: boolean;
  /** Formation offsets (m): lateral (+ = right of the route), longitudinal (+ = ahead). */
  lat: number;
  lon: number;
  /** Band section index (BAND_SECTIONS), -1 = not in the band. */
  section: number;
  /** Rope index (handlers), -1 = none. */
  rope: number;
  clip: string;
  /** Rider seat in the float frame. */
  fx?: number;
  fy?: number;
  fz?: number;
  fyaw?: number;
}

interface FloatUnit {
  id: FloatId;
  group: THREE.Group;
  body: THREE.Mesh;
  lamps: THREE.Mesh;
  record: THREE.Mesh | null;
  recordBody: RAPIER.RigidBody | null;
  rolling: boolean;
  kin: RAPIER.RigidBody | null;
  dmg: DestructibleHandle | null;
  broken: boolean;
  gagCd: number;
  erupt: number;
  popped: boolean;
  spin: number;
  riders: Person[];
  target: THREE.Vector3;
  yaw: number;
}

type UnitKind = 'balloon' | 'band' | 'float';
interface Unit {
  kind: UnitKind;
  id: string;
  off: number;
  u: number;
  prevU: number;
  visible: boolean;
  fade: number;
  pos: THREE.Vector3;
  dir: THREE.Vector3;
  yaw: number;
  people: Person[];
  def: BalloonDef | null;
  balloon: Balloon | null;
  float: FloatUnit | null;
  /** Rope holding: the team follows you by this offset (LOCAL m). */
  shiftX: number;
  shiftZ: number;
  slipped: boolean;
  /** A held balloon parked (hidden) at the route start while its unit is in the side street. */
  parked: boolean;
}

interface Faller {
  h: CharacterHandle;
  st: 0 | 1 | 2 | 3; // 0 riding the rope · 1 falling · 2 under a canopy · 3 landed
  balloon: Balloon | null;
  rope: number;
  letGo: number;
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  heading: number;
  t: number;
  canopy: number;
}

interface Cannon {
  pos: THREE.Vector3;
  dir: THREE.Vector3;
  t: number;
}

interface Solo {
  balloon: Balloon;
}

// ─────────────────────────────── temps ───────────────────────────────
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _p = new THREE.Vector3();
const _d = new THREE.Vector3();
const _n = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _c = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);
const _ho: Handoff = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true };
const _rt = { x: 0, y: 0, z: 0 };
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const PASTEL: [number, number, number][] = [
  [1, 0.48, 0.42], [1, 0.7, 0.54], [0.62, 0.88, 0.78], [0.36, 0.78, 0.84], [0.72, 0.65, 0.91], [1, 0.89, 0.6], [1, 0.62, 0.78], [1, 1, 1],
];

/** Band sections and their sizes (desktop): snare 11 · bass 3 · cymbals 3 · tubas 4 · trumpets 12 · trombones 10 · glock 4 · twirler 1. */
const BAND_N = [11, 3, 3, 4, 12, 10, 4, 1];
const BAND_LOOK: Partial<Appearance> = { top: 0xd9433b, bottom: 0xfff4e0, shoes: 0x1c1c22, acc: 0xffc94a, inner: 0xffffff };

/** Column order: [kind, id, metres behind the head]. */
const LAYOUT: [UnitKind, string, number][] = [
  ['balloon', 'sunny', 0],
  ['band', 'band', 42],
  ['float', 'volcano', 98],
  ['balloon', 'clank', 142],
  ['balloon', 'puff', 215],
  ['float', 'cake', 268],
  ['balloon', 'toast', 318],
  ['balloon', 'glim', 398],
  ['float', 'pirate', 462],
  ['balloon', 'rex', 515],
  ['balloon', 'nana', 590],
  ['float', 'record', 642],
  ['balloon', 'comet', 690],
];
const PHONE_KEEP = new Set(['sunny', 'band', 'volcano', 'clank', 'puff', 'rex', 'record']);

/**
 * T8-N02 · the Giant Balloon Parade. One parade at a time on a Route (ABSOLUTE polyline): a column of units (8
 * balloons with handler teams, the marching band, 4 floats) walking at 1.4 m/s and looping (dissolve at the ends,
 * spent balloons replaced on the next lap, downed people back up), 6 street confetti cannons + barriers, two packed
 * sidewalk crowds. Free / draped balloons leave the column and stay (loose list) until Clear. Plus solo balloons.
 */
export class ParadeSystem implements FeatureSystem {
  readonly name = 'parade';
  route: Route | null = null;
  units: Unit[] = [];
  private loose: Balloon[] = [];
  private solos: Solo[] = [];
  private fallers: Faller[] = [];
  private cannons: Cannon[] = [];
  private street: THREE.Mesh | null = null;
  private ropes: THREE.LineSegments | null = null;
  private ropePos: Float32Array = new Float32Array(0);
  private head = 0;
  private baseMat: THREE.MeshStandardMaterial | null = null;
  private crowdIds: number[] = [];
  private crowdAt = -1e9;
  private offs: (() => void)[] = [];
  private low = false;
  private seq = 0;
  private filmT = 0;
  private storm: { x: number; z: number; y: number; t: number } | null = null;
  private drumsOut = false;
  private bandSilent = false;
  private finaleT = -1;
  private nightFinaleDone = false;
  /** The player holds a rope: unit + rope index, grab point (LOCAL). */
  hold: { unit: Unit | null; balloon: Balloon; rope: number; gx: number; gz: number; lifted: boolean } | null = null;
  private soundOk = true;
  private time = 0;
  stats = { pops: 0, holes: 0, cut: 0, knocked: 0, floatsBroken: 0, laps: 0 };
  private flapDone = new WeakSet<Balloon>();

  constructor(private readonly ctx: GameContext) {}

  init(): void {
    const ctx = this.ctx;
    this.low = ctx.quality.isMobile || ctx.quality.level === 'low';
    const { mat } = makeVinyl();
    this.baseMat = mat;
    try {
      warmMaterials(ctx, [{ material: mat, geometry: balloonGeometry(BALLOONS[0], this.low), shadow: true }]);
    } catch {
      /* warm */
    }
    this.offs.push(
      ctx.events.on('originShift', (e) => this.shift(e.delta.x, e.delta.z)),
      ctx.events.on('damage.hit', (e) => this.onDamage(e.input)),
      ctx.events.on('weaponHit', (e) => this.cutNear(e.position, 0.7, 'bullet')),
      ctx.events.on('physicsBudget.cleanup', () => this.clearLoose()),
    );
  }

  get live(): boolean {
    return !!this.route;
  }

  // ─────────────────────────────── spawn / clear ───────────────────────────────
  spawnCity(): string {
    const r = cityRoute(this.ctx);
    if (!r) return 'error: no city road graph (the city is not loaded yet)';
    return this.start(r);
  }

  spawnAt(p: THREE.Vector3, yaw: number): string {
    return this.start(routeAt(this.ctx, p, yaw));
  }

  private start(r: Route): string {
    this.clearParade();
    this.route = r;
    this.head = Math.min(r.length, PARADE.column) + 1;
    this.seq++;
    const ctx = this.ctx;
    const scene = ctx.engine.scene;
    // ropes: one LineSegments for every rope of the parade (2 segments each)
    let nr = 0;
    for (const [k, id] of LAYOUT) if (k === 'balloon' && this.keep(id)) nr += this.teamSize(BALLOON_BY[id as BalloonId]);
    nr += 64; // solos
    this.ropePos = new Float32Array(nr * 12);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(this.ropePos, 3).setUsage(THREE.DynamicDrawUsage));
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e7);
    this.ropes = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: 0xf3e8d0 }));
    this.ropes.frustumCulled = false;
    this.ropes.name = 'parade.ropes';
    this.ropes.userData.owner = 'parade';
    this.ropes.userData.noOriginShift = true;
    scene.add(this.ropes);
    // units
    for (const [kind, id, off] of LAYOUT) {
      if (!this.keep(id)) continue;
      const u: Unit = {
        kind, id, off, u: 0, prevU: 0, visible: false, fade: 0, pos: new THREE.Vector3(), dir: new THREE.Vector3(0, 0, 1), yaw: 0,
        people: [], def: kind === 'balloon' ? BALLOON_BY[id as BalloonId] : null, balloon: null, float: null, shiftX: 0, shiftZ: 0, slipped: false, parked: false,
      };
      this.place(u);
      if (kind === 'balloon') this.buildTeam(u);
      else if (kind === 'band') {
        this.buildBand(u);
        this.bandUnit = u;
      }
      else this.buildFloat(u);
      this.units.push(u);
    }
    this.buildStreet();
    this.crowdAt = -1e9;
    this.updateCrowd(true);
    this.drumsOut = false;
    this.bandSilent = false;
    this.nightFinaleDone = false;
    ctx.events.emit('perf.prewarm', { key: 'spawned:parade' });
    return `🎈 the Giant Balloon Parade marches down ${r.name} (${Math.round(r.length)} m): teleport parade`;
  }

  private keep(id: string): boolean {
    return !this.low || PHONE_KEEP.has(id);
  }

  private teamSize(def: BalloonDef): number {
    return Math.max(4, Math.round(def.handlers * PARADE.team.scale * (this.low ? 0.4 : 1)));
  }

  /** Unit position along the route (LOCAL) from the head clock. */
  private place(u: Unit): void {
    const r = this.route!;
    const period = r.length + PARADE.loopGap;
    let s = (this.head - u.off) % period;
    if (s < 0) s += period;
    u.prevU = u.u;
    u.u = s;
    const dis = PARADE.dissolve;
    u.visible = s <= r.length;
    u.fade = u.visible ? Math.max(0, Math.min(1, s / dis, (r.length - s) / dis)) : 0;
    u.yaw = r.sample(this.ctx, Math.min(s, r.length), u.pos, u.dir);
  }

  private look(seed: number, band: boolean): Appearance {
    const rng = new Rng(seed);
    const a = band ? randomAppearance(rng) : lookAppearance('crew', rng);
    if (band) Object.assign(a, BAND_LOOK);
    else {
      a.top = (seed & 1) ? 0xff7a6b : 0x5cc8d6;
      a.bottom = 0x2f3e66;
    }
    return a;
  }

  private person(seed: number, band: boolean, clip: string): Person | null {
    const C = this.ctx.characters;
    if (!C) return null;
    const h = C.create({ look: this.look(seed, band), clip, shadow: !this.low, rubberneck: true });
    h.play(clip, 0.2, 1);
    return { h, down: false, lat: 0, lon: 0, section: -1, rope: -1, clip };
  }

  private buildTeam(u: Unit): void {
    const def = u.def!;
    const n = this.teamSize(def);
    const hw = this.route!.halfW - 0.8;
    const per = Math.ceil(n / 2);
    const b = this.newBalloon(def, n);
    const rr = Math.min(3.5, b.radius * 0.25);
    for (let i = 0; i < n; i++) {
      const side = i % 2 ? 1 : -1;
      const k = i >> 1;
      const lat = side * Math.min(hw, 2.4 + (k % 2) * 1.7);
      const lon = (k - (per - 1) / 2) * 2.6;
      const p = this.person(this.seq * 1000 + u.off * 7 + i, false, 'walk');
      if (p) {
        p.lat = lat;
        p.lon = lon;
        p.rope = i;
        u.people.push(p);
      }
      const l = Math.sqrt(lat * lat + lon * lon) || 1;
      b.bx[i] = (-lat / l) * rr;
      b.by[i] = 0;
      b.bz[i] = (lon / l) * rr;
      const hz = Math.max(0, l - rr);
      b.len[i] = Math.sqrt(def.rope * def.rope + hz * hz);
    }
    u.balloon = b;
    this.spawnBalloonAt(u, b);
  }

  private newBalloon(def: BalloonDef, ropes: number): Balloon {
    const b = new Balloon(this.ctx, def, this.baseMat!, this.low, BALLOONS.indexOf(def), ropes);
    b.onHit = (size, pop, at, kind) => this.balloonHit(b, size, pop, at, kind);
    b.onDrape = (popped) => this.draped(b, popped);
    b.onGripLost = (i) => {
      this.ctx.audio.cineParade?.fx('snap', b.center, 0.6);
      void i;
    };
    return b;
  }

  private spawnBalloonAt(u: Unit, b: Balloon): void {
    const def = b.def;
    this.ctx.engine.scene.add(b.mesh);
    b.spawn(u.pos.x, u.pos.y + 1.3 + def.rope * 0.97, u.pos.z, u.yaw);
    b.faceYaw = u.yaw;
  }

  private buildBand(u: Unit): void {
    const sizes = BAND_N.map((n) => (this.low ? Math.max(1, Math.round(n / 2)) : n));
    let idx = 0;
    const cols = 6;
    for (let s = 0; s < sizes.length; s++) {
      for (let k = 0; k < sizes[s]; k++) {
        const twirler = s === 7;
        const p = this.person(this.seq * 7000 + idx * 13, true, twirler ? 'wave' : 'march');
        if (!p) continue;
        p.section = s;
        if (twirler) {
          p.lat = 0;
          p.lon = 4;
        } else {
          const row = Math.floor(idx / cols), c = idx % cols;
          p.lat = (c - (cols - 1) / 2) * 2.0;
          p.lon = -row * 2.4;
          idx++;
        }
        u.people.push(p);
      }
    }
  }

  private buildFloat(u: Unit): void {
    const ctx = this.ctx;
    const id = u.id as FloatId;
    const geo = floatGeometry(id);
    const group = new THREE.Group();
    group.name = `parade.float.${id}`;
    group.userData.owner = 'parade';
    const body = new THREE.Mesh(geo.body, libMaterial('vc.glossy'));
    body.castShadow = !this.low;
    body.receiveShadow = true;
    const lamps = new THREE.Mesh(geo.lamps, libMaterial('emissive.neon'));
    group.add(body, lamps);
    let record: THREE.Mesh | null = null;
    if (id === 'record') {
      record = new THREE.Mesh(recordGeometry(), libMaterial('vc.glossy'));
      record.position.set(GAG.record[0], BED_Y + 1.25, GAG.record[2]);
      group.add(record);
    }
    ctx.engine.scene.add(group);
    const f: FloatUnit = {
      id, group, body, lamps, record, recordBody: null, rolling: false, kin: null, dmg: null, broken: false, gagCd: 0, erupt: 0, popped: false,
      spin: 0, riders: [], target: new THREE.Vector3(), yaw: 0,
    };
    // riders
    const seats: [number, number, number, number, string][] =
      id === 'volcano' ? [[-1.2, BED_Y, 3.5, 0, 'wave']]
      : id === 'cake' ? [[0, BED_Y + 4.1, -0.5, 0, 'dance'], [1.2, BED_Y, 3.6, 0.3, 'wave']]
      : id === 'pirate' ? [[0.4, BED_Y + 1.9, 2.6, 0.4, 'wave'], [-0.6, BED_Y + 1.9, -3.2, -0.5, 'cheer']]
      : [0, 1, 2, 3, 4, 5].map((i) => [Math.sin((i / 6) * Math.PI * 2) * 2.6, BED_Y + (i % 2 ? 1.1 : 1.1), -0.8 + Math.cos((i / 6) * Math.PI * 2) * 2.6, (i / 6) * Math.PI * 2 + Math.PI, 'dance'] as [number, number, number, number, string]);
    for (let i = 0; i < seats.length; i++) {
      if (this.low && i > 1) break;
      const [x, y, z, yaw, clip] = seats[i];
      const p = this.person(this.seq * 9000 + u.off + i * 3, false, clip);
      if (!p) continue;
      p.fx = x;
      p.fy = y;
      p.fz = z;
      p.fyaw = yaw;
      // the cake dancer pops out on the first hit
      if (id === 'cake' && i === 0) p.h.visible = false;
      f.riders.push(p);
      u.people.push(p);
    }
    // kinematic body + D01
    f.target.copy(u.pos);
    f.yaw = u.yaw;
    try {
      _q.setFromAxisAngle(_up, u.yaw);
      const kb = ctx.physics.world.createRigidBody(
        RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(u.pos.x, u.pos.y, u.pos.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }),
      );
      const c = ctx.physics.world.createCollider(
        RAPIER.ColliderDesc.cuboid(1.8, 1.7, 5.6).setTranslation(0, 1.7, -0.2).setCollisionGroups(groups(G.WORLD, G.ALL & ~G.WORLD)),
        kb,
      );
      ctx.physics.tag(c, { kind: 'misc', material: 'wood', data: { parade: id } });
      f.kin = kb;
      if (ctx.damage) {
        f.dmg = ctx.damage.register({
          kind: 'structure', material: 'wood', center: _v.copy(u.pos).setY(u.pos.y + 2), half: new THREE.Vector3(1.9, 2.6, 5.6), yaw: u.yaw,
          hp: PARADE.floats.hp, owner: f, colliders: [c.handle], height: 6,
          onHit: (_h, hit) => this.floatHit(u, hit),
          onDestroyed: () => this.floatBroken(u),
        });
      }
    } catch {
      /* physics */
    }
    u.float = f;
  }

  private buildStreet(): void {
    const ctx = this.ctx;
    const r = this.route!;
    const parts: THREE.BufferGeometry[] = [];
    const sink = { add: (g: THREE.BufferGeometry) => parts.push(g) };
    const side = r.halfW + (r.sidewalk > 1 ? 0.8 : 1.6);
    this.cannons.length = 0;
    for (let i = 0; i < 6; i++) {
      const s = (r.length * (i + 0.5)) / 6;
      const yaw = r.sample(ctx, s, _p, _d);
      const sd = i % 2 ? 1 : -1;
      // right = (-dz, 0, dx)
      const x = _p.x - _d.z * side * sd, z = _p.z + _d.x * side * sd;
      // the cannon faces the road (toward the centre line)
      const face = yaw + (sd > 0 ? -Math.PI / 2 : Math.PI / 2);
      cannonParts(sink, x, _p.y, z, face);
      const dir = new THREE.Vector3(Math.sin(face) * 0.55, 1, Math.cos(face) * 0.55).normalize();
      this.cannons.push({ pos: new THREE.Vector3(x + Math.sin(face) * 1.1, _p.y + 2.6, z + Math.cos(face) * 1.1), dir, t: i * 3.3 });
    }
    // barriers: 2 rows at each end
    for (const end of [0, 1]) {
      const s = end ? r.length : 0;
      const yaw = r.sample(ctx, s, _p, _d);
      for (const k of [5, 9]) {
        const sg = end ? 1 : -1;
        barrierParts(sink, _p.x + _d.x * k * sg, _p.y, _p.z + _d.z * k * sg, yaw + Math.PI / 2, r.halfW * 2);
      }
    }
    const g = mergeStreet(parts);
    if (!g) return;
    this.street = new THREE.Mesh(g, libMaterial('vc.glossy'));
    this.street.name = 'parade.street';
    this.street.userData.owner = 'parade';
    this.street.castShadow = !this.low;
    this.street.receiveShadow = true;
    ctx.engine.scene.add(this.street);
  }

  // ─────────────────────────────── crowd ───────────────────────────────
  private updateCrowd(force: boolean): void {
    const N = this.ctx.npcs;
    const r = this.route;
    if (!r || !N.addCrowdArea) return;
    const C = PARADE.crowd;
    const mid = Math.max(0, Math.min(r.length, this.head - PARADE.column / 2));
    if (!force && (r.length <= C.length || Math.abs(mid - this.crowdAt) < 120)) return;
    this.dropCrowd();
    this.crowdAt = mid;
    const a = r.length <= C.length ? 0 : Math.max(0, mid - C.length / 2);
    const b = Math.min(r.length, a + C.length);
    const sw = r.sidewalk > 1 ? r.sidewalk : 3;
    const off = r.halfW + (r.sidewalk > 1 ? sw / 2 : 2.5);
    const ctx = this.ctx;
    for (let s = a; s < b - 5; s += C.chunk) {
      const e = Math.min(b, s + C.chunk);
      const yaw = r.sample(ctx, (s + e) / 2, _p, _d);
      for (const sd of [-1, 1]) {
        const x = _p.x - _d.z * off * sd, z = _p.z + _d.x * off * sd;
        try {
          const id = N.addCrowdArea({
            shape: { kind: 'rect', x, z, hw: Math.max(0.6, sw / 2 - 0.4), hd: (e - s) / 2 - 1, yaw }, density: C.density, kind: 'street',
            facing: { x: _p.x, z: _p.z },
          });
          if (id > 0) this.crowdIds.push(id);
        } catch {
          /* crowds */
        }
      }
    }
  }

  private dropCrowd(): void {
    const N = this.ctx.npcs;
    for (const id of this.crowdIds) {
      try {
        N.removeCrowdArea?.(id);
      } catch {
        /* crowds */
      }
    }
    this.crowdIds.length = 0;
  }

  // ─────────────────────────────── solo balloons ───────────────────────────────
  /** One balloon tethered to 6 stakes at a LOCAL point. */
  oneBalloon(def: BalloonDef, at: THREE.Vector3): string {
    if (!this.baseMat) return 'error: parade not ready';
    if (this.solos.length >= 6) {
      const s = this.solos.shift()!;
      s.balloon.dispose();
    }
    const n = 6;
    const b = this.newBalloon(def, n);
    const rr = Math.min(3.5, b.radius * 0.25);
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2;
      b.bx[i] = Math.sin(a) * rr;
      b.by[i] = 0;
      b.bz[i] = Math.cos(a) * rr;
      b.ax[i] = at.x + Math.sin(a) * (rr + 4);
      b.ay[i] = at.y + 0.3;
      b.az[i] = at.z + Math.cos(a) * (rr + 4);
      b.len[i] = Math.sqrt(def.rope * def.rope * 0.6 + 16);
    }
    this.ctx.engine.scene.add(b.mesh);
    b.spawn(at.x, at.y + def.rope * 0.75, at.z, 0);
    this.solos.push({ balloon: b });
    if (!this.ropes) this.ensureRopes();
    return `${def.icon} ${def.name} (${def.blurb}) is up`;
  }

  private ensureRopes(): void {
    if (this.ropes) return;
    this.ropePos = new Float32Array(64 * 12);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(this.ropePos, 3).setUsage(THREE.DynamicDrawUsage));
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e7);
    this.ropes = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: 0xf3e8d0 }));
    this.ropes.frustumCulled = false;
    this.ropes.userData.owner = 'parade';
    this.ropes.userData.noOriginShift = true;
    this.ctx.engine.scene.add(this.ropes);
  }

  // ─────────────────────────────── finding things ───────────────────────────────
  /** Every live balloon (column, loose, solo). */
  forEachBalloon(fn: (b: Balloon) => void): void {
    for (const u of this.units) if (u.balloon) fn(u.balloon);
    for (const b of this.loose) fn(b);
    for (const s of this.solos) fn(s.balloon);
  }

  findBalloon(id: string): Balloon | null {
    let best: Balloon | null = null;
    const cam = this.ctx.engine.camera.position;
    let bd = Infinity;
    this.forEachBalloon((b) => {
      if (b.def.id !== id || b.state === 'gone' || b.state === 'drape') return;
      const d = b.center.distanceToSquared(cam);
      if (d < bd) {
        bd = d;
        best = b;
      }
    });
    return best;
  }

  /** Where the column is (LOCAL): the middle visible unit. */
  columnPoint(out: THREE.Vector3): THREE.Vector3 | null {
    if (!this.route) return null;
    const r = this.route;
    const mid = Math.max(0, Math.min(r.length, this.head - PARADE.column * 0.35));
    r.sample(this.ctx, mid, out);
    return out;
  }

  // ─────────────────────────────── per step ───────────────────────────────
  fixedUpdate(dt: number): void {
    for (const u of this.units) {
      u.balloon?.fixedUpdate(dt);
      const f = u.float;
      if (f?.kin && !f.broken) {
        _q.setFromAxisAngle(_up, f.yaw);
        _rt.x = f.target.x;
        _rt.y = f.target.y;
        _rt.z = f.target.z;
        _rq.x = _q.x;
        _rq.y = _q.y;
        _rq.z = _q.z;
        _rq.w = _q.w;
        f.kin.setNextKinematicTranslation(_rt);
        f.kin.setNextKinematicRotation(_rq);
      }
    }
    for (const b of this.loose) b.fixedUpdate(dt);
    for (const s of this.solos) s.balloon.fixedUpdate(dt);
  }

  postStep(): void {
    for (const u of this.units) u.balloon?.postStep();
    for (const b of this.loose) b.postStep();
    for (const so of this.solos) so.balloon.postStep();
  }

  update(dt: number, alpha: number): void {
    const ctx = this.ctx;
    this.time += dt;
    const r = this.route;
    const night = GLOBAL_UNIFORMS.uNight.value;
    if (r) {
      this.head += PARADE.speed * dt;
      for (const u of this.units) {
        this.place(u);
        if (u.u < u.prevU - 1) this.renew(u);
        if (u.kind === 'balloon') this.updateTeam(u, dt, alpha);
        else if (u.kind === 'band') this.updateBand(u);
        else this.updateFloat(u, dt);
      }
      this.updateCrowd(false);
      this.updateAudio();
      this.cannonsUpdate(dt);
      if ((this.filmT -= dt) <= 0) {
        this.filmT = 8;
        const p = this.columnPoint(_c);
        if (p) {
          try {
            ctx.npcs.film?.({ x: p.x, y: p.y + 25, z: p.z }, false, 15, 220, 0.25);
          } catch {
            /* crowds */
          }
        }
      }
      // the night finale: fireworks above the last float as it turns out of the boulevard
      if (night > 0.6 && !this.nightFinaleDone) {
        const last = this.units[this.units.length - 1];
        if (last && last.u > r.length - 10 && last.visible) {
          this.nightFinaleDone = true;
          this.finale();
        }
      }
      if (night < 0.3) this.nightFinaleDone = false;
    }
    for (let i = this.loose.length - 1; i >= 0; i--) this.loose[i].update(dt, alpha);
    for (const s of this.solos) {
      s.balloon.update(dt, alpha);
      if (s.balloon.state === 'held') s.balloon.faceYaw = 0;
    }
    const glow = 0.2 + night * PARADE.nightGlow;
    for (const u of this.units) if (u.balloon) this.balloonTick(u.balloon, glow, dt);
    for (const b of this.loose) this.balloonTick(b, glow, dt);
    for (const so of this.solos) this.balloonTick(so.balloon, glow, dt);
    this.updateFallers(dt);
    this.knocks();
    this.updateHold();
    this.writeRopes();
    this.updateStorm(dt);
  }

  /** A unit starts a new lap: spent balloons are replaced, downed people stand back up, floats are rebuilt. */
  private renew(u: Unit): void {
    this.stats.laps++;
    for (const p of u.people) {
      if (p.down) {
        p.down = false;
        p.h.visible = true;
        p.h.play(p.clip, 0, 1, true);
      }
    }
    u.slipped = false;
    u.shiftX = u.shiftZ = 0;
    if (u.kind === 'band') {
      this.drumsOut = false;
      this.bandSilent = false;
    }
    if (u.kind === 'balloon' && u.balloon) {
      const b = u.balloon;
      if (b.state !== 'held') {
        if (this.hold?.balloon === b) this.letGo();
        this.loose.push(b);
        while (this.loose.length > 8) this.loose.shift()!.dispose();
        const nb = this.newBalloon(b.def, b.ropes);
        nb.bx.set(b.bx);
        nb.by.set(b.by);
        nb.bz.set(b.bz);
        nb.len.set(b.len);
        u.balloon = nb;
        this.spawnBalloonAt(u, nb);
      } else {
        b.slack = 0;
        b.sway = 1;
        b.ropeState.fill(Rope.Held);
        b.teleport(u.pos.x, u.pos.y + 1.3 + b.def.rope * 0.97, u.pos.z, u.yaw);
      }
    }
    if (u.kind === 'float' && u.float) {
      const f = u.float;
      if (f.broken) {
        f.broken = false;
        f.group.visible = true;
        f.dmg?.restore();
        try {
          const kc = f.kin?.collider(0);
          kc?.setEnabled(true);
        } catch {
          /* physics */
        }
      }
      if (f.record && f.rolling) this.dockRecord(f);
      f.popped = false;
      if (f.id === 'cake' && f.riders[0]) f.riders[0].h.visible = false;
    }
  }

  // ─────────────────────────────── teams ───────────────────────────────
  private updateTeam(u: Unit, dt: number, alpha: number): void {
    const r = this.route!;
    const b = u.balloon;
    const ctx = this.ctx;
    const s0 = Math.min(u.u, r.length);
    let lost = 0;
    const yaw = u.yaw, D = u.dir;
    const cam = ctx.engine.camera.position;
    const nearCam = u.pos.distanceToSquared(cam) < 90 * 90;
    void s0;
    for (const p of u.people) {
      if (p.down) {
        lost++;
        continue;
      }
      _p.copy(u.pos).addScaledVector(D, p.lon);
      _d.copy(D);
      const x = _p.x - _d.z * p.lat + u.shiftX, z = _p.z + _d.x * p.lat + u.shiftZ;
      p.h.visible = u.visible;
      p.h.setPose(x, _p.y, z, yaw);
      if (!b || p.rope < 0) continue;
      const st = b.ropeState[p.rope];
      if (st === Rope.Held && b.state === 'held') {
        b.ax[p.rope] = x + (b.wx[p.rope] - x) * 0.02;
        b.ay[p.rope] = _p.y + 1.35;
        b.az[p.rope] = z + (b.wz[p.rope] - z) * 0.02;
        if (p.clip !== 'walk') {
          p.clip = 'walk';
          p.h.play('walk', 0.3, 0.9);
        }
        const A = nearCam && p.h.distance < 45 ? p.h.live() : null;
        if (A) {
          _v.set(b.wx[p.rope], b.wy[p.rope], b.wz[p.rope]);
          A.lean(-12 - Math.min(14, b.tension[p.rope] / 900), 0).aimArmAt('R', _v).aimArmAt('L', _v);
        }
      } else if (p.clip !== 'wave' && p.clip !== 'cower') {
        // no rope: they watch it go (or cower when it flies wild)
        p.clip = b.holes ? 'cower' : 'wave';
        p.h.play(p.clip, 0.3);
      }
    }
    if (!b) return;
    // ease the team back under the balloon when nobody steers
    if (!this.hold || this.hold.unit !== u) {
      u.shiftX *= 1 - Math.min(1, dt * 0.3);
      u.shiftZ *= 1 - Math.min(1, dt * 0.3);
    }
    if (!u.slipped && u.people.length && lost / u.people.length > PARADE.team.slip && b.state === 'held') {
      u.slipped = true;
      b.slack = 8;
      b.sway = 2;
      ctx.events.emit('toast', { text: `${b.def.icon} ${b.def.name}'s team is losing it: the ropes slip`, ms: 2000 });
    }
    // hidden in the side street: keep a held balloon parked at the start, hidden
    if (b.state === 'held') {
      b.faceYaw = u.yaw;
      b.mesh.visible = u.visible;
      b.u.uFade.value = u.fade;
      if (!u.visible) {
        const yaw0 = r.sample(ctx, 0, _p);
        if (!u.parked) {
          u.parked = true;
          b.teleport(_p.x, _p.y + 1.3 + b.def.rope * 0.97, _p.z, yaw0);
        }
        for (let i = 0; i < b.ropes; i++) {
          b.ax[i] = _p.x + b.bx[i];
          b.ay[i] = _p.y + 1.3;
          b.az[i] = _p.z + b.bz[i];
        }
      } else u.parked = false;
    } else {
      b.mesh.visible = true;
      b.u.uFade.value = 1;
    }
    // a balloon that just went free leaves with up to 3 handlers still holding on
    if (b.state === 'free' && !b.freeHandled) {
      b.freeHandled = true;
      this.freed(u, b);
    }
    b.update(dt, alpha);
  }

  /** A balloon broke free: 0–3 handlers ride their ropes up, the rest let go. */
  private freed(u: Unit | null, b: Balloon): void {
    const ctx = this.ctx;
    let riders = 0;
    const want = Math.floor(Math.random() * 4);
    for (let i = 0; i < b.ropes; i++) {
      const st = b.ropeState[i];
      if (st !== Rope.Held) continue;
      const p = u?.people.find((q) => q.rope === i && !q.down) ?? null;
      if (p && riders < want) {
        riders++;
        b.ropeState[i] = Rope.Lifted;
        p.down = true;
        p.h.visible = true;
        this.fallers.push({
          h: p.h, st: 0, balloon: b, rope: i, letGo: 40 + Math.random() * 220, pos: new THREE.Vector3(b.wx[i], b.wy[i] - 4.5, b.wz[i]),
          vel: new THREE.Vector3(), heading: Math.random() * 6.28, t: 0, canopy: -1,
        });
        p.h.play('flail', 0.2);
        // the rider gets a fresh handle for the next lap
        const np = this.person(this.seq * 31 + i * 17 + Math.floor(Math.random() * 1000), false, 'wave');
        if (np && u) {
          np.lat = p.lat;
          np.lon = p.lon;
          np.rope = p.rope;
          np.down = true;
          np.h.visible = false;
          u.people[u.people.indexOf(p)] = np;
        }
      } else b.ropeState[i] = Rope.Dangling;
    }
    ctx.events.emit('toast', { text: `🎈 ${b.def.name} breaks free${riders ? ` with ${riders} handler${riders > 1 ? 's' : ''} still holding on!` : '!'}`, ms: 2600 });
    ctx.events.emit('parade.free', { position: b.center, balloon: b.def.id, riders });
    try {
      ctx.npcs.cheerAway?.(b.center, 40, 3, 500);
    } catch {
      /* crowds */
    }
  }

  // ─────────────────────────────── band ───────────────────────────────
  private bandUnit: Unit | null = null;
  private bandAlive = new Float32Array(8);
  private bandTotal = new Float32Array(8);

  private updateBand(u: Unit): void {
    const r = this.route!;
    const ctx = this.ctx;
    const s0 = Math.min(u.u, r.length);
    this.bandAlive.fill(0);
    this.bandTotal.fill(0);
    const D = u.dir;
    void r;
    void ctx;
    void s0;
    for (const p of u.people) {
      this.bandTotal[p.section]++;
      if (p.down) continue;
      this.bandAlive[p.section]++;
      _p.copy(u.pos).addScaledVector(D, p.lon);
      p.h.visible = u.visible;
      p.h.setPose(_p.x - D.z * p.lat, _p.y, _p.z + D.x * p.lat, u.yaw);
    }
  }

  private bandGains = new Float32Array(8);

  private updateAudio(): void {
    const au = this.ctx.audio.cineParade;
    const band = this.bandUnit;
    if (!band) {
      au?.band('parade', null, this.bandGains, -1);
      return;
    }
    let alive = 0, solo = -1;
    for (let s = 0; s < 8; s++) {
      alive += this.bandAlive[s];
      this.bandGains[s] = this.bandTotal[s] ? this.bandAlive[s] / this.bandTotal[s] : 0;
      if (this.bandAlive[s] > 0) solo = s;
    }
    if (alive !== 1) solo = -1;
    else for (let s = 0; s < 8; s++) this.bandGains[s] = s === solo ? 1 : 0;
    const drums = this.bandAlive[0] + this.bandAlive[1];
    if (!drums && !this.drumsOut && alive > 0) {
      this.drumsOut = true;
      this.ctx.events.emit('toast', { text: '🥁 The drums are down: the brass plays on, out of time', ms: 2600 });
    }
    if (alive === 0 && !this.bandSilent) {
      this.bandSilent = true;
      this.ctx.events.emit('toast', { text: '🎺 …silence.', ms: 2600 });
      this.ctx.events.emit('parade.silence', { position: band.pos });
      au?.fx('gasp', band.pos, 1);
    }
    if (!band.visible || alive === 0) {
      au?.band('parade', null, this.bandGains, -1);
      return;
    }
    _v.copy(band.pos).setY(band.pos.y + 2);
    au?.band('parade', _v, this.bandGains, solo);
  }

  /** Band status for `parade band`. */
  bandStatus(): Record<string, string> {
    const out: Record<string, string> = {};
    for (let s = 0; s < 8; s++) out[BAND_SECTIONS[s]] = `${this.bandAlive[s]}/${this.bandTotal[s]}`;
    return out;
  }

  // ─────────────────────────────── floats ───────────────────────────────
  private updateFloat(u: Unit, dt: number): void {
    const f = u.float!;
    const ctx = this.ctx;
    f.target.copy(u.pos);
    if (!u.visible) f.target.y -= 60;
    f.yaw = u.yaw;
    f.group.position.copy(u.pos);
    f.group.rotation.set(0, u.yaw, 0);
    f.group.visible = u.visible && !f.broken;
    f.group.updateMatrixWorld();
    if (f.dmg && !f.broken) f.dmg.setPose(_v.copy(u.pos).setY(u.pos.y + 2), u.yaw);
    f.gagCd = Math.max(0, f.gagCd - dt);
    // riders
    for (const p of f.riders) {
      if (p.down) continue;
      _v.set(p.fx!, p.fy!, p.fz!).applyMatrix4(f.group.matrixWorld);
      if (!(f.id === 'cake' && p === f.riders[0] && !f.popped)) p.h.visible = f.group.visible;
      p.h.setPose(_v.x, _v.y, _v.z, u.yaw + (p.fyaw ?? 0) + (f.id === 'record' ? f.spin : 0));
    }
    // the record spins on the platter
    if (f.record && !f.rolling) {
      f.spin += dt * 0.9;
      f.record.rotation.y = f.spin * 3;
    }
    if (f.recordBody && f.record) {
      const b = f.recordBody;
      if (!ctx.physics.world.getRigidBody(b.handle)) {
        f.recordBody = null;
      } else {
        b.translation(_rt as RAPIER.Vector);
        b.rotation(_rq as RAPIER.Rotation);
        f.record.position.set(_rt.x, _rt.y, _rt.z);
        f.record.quaternion.set(_rq.x, _rq.y, _rq.z, _rq.w);
      }
    }
    // the volcano erupts glitter
    if (f.erupt > 0) {
      f.erupt -= dt;
      _v.set(GAG.volcano[0], GAG.volcano[1], GAG.volcano[2]).applyMatrix4(f.group.matrixWorld);
      this.glitter(_v, dt);
    }
  }

  private floatHit(u: Unit, hit: DamageHit): void {
    const f = u.float!;
    if (f.broken || f.gagCd > 0) return;
    const ctx = this.ctx;
    f.gagCd = 3;
    _v.set(GAG[f.id][0], GAG[f.id][1], GAG[f.id][2]).applyMatrix4(f.group.matrixWorld);
    switch (f.id) {
      case 'volcano':
        if (f.erupt <= 0) {
          f.erupt = 6;
          ctx.audio.cineParade?.fx('erupt', _v, 1);
          ctx.events.emit('toast', { text: '🌋 The papier-mâché volcano erupts… glitter', ms: 2000 });
        }
        break;
      case 'cake': {
        const d = f.riders[0];
        if (!f.popped) {
          f.popped = true;
          if (d && !d.down) {
            d.h.visible = true;
            d.h.play('dance', 0.1, 1, true);
          }
          ctx.audio.cineParade?.fx('puff', _v, 0.6);
        }
        try {
          ctx.fx.dust(_v, 1.4, 0xfff8f0);
        } catch {
          /* fx */
        }
        this.confetti(_v, 60, 9, 0, 1, 0, 1.2, 3, 0.98);
        break;
      }
      case 'pirate': {
        // the cannon fires confetti at whoever hit it
        ctx.control.handoff(_ho);
        _d.copy(_ho.position).sub(_v);
        if (_d.lengthSq() < 1) _d.copy(hit.dir).multiplyScalar(-1);
        _d.y += _d.length() * 0.12;
        _d.normalize();
        this.confetti(_v, 220, 26, _d.x, _d.y, _d.z, 0.22, 7);
        ctx.audio.cineParade?.fx('cannon', _v, 1);
        break;
      }
      case 'record':
        if (!f.rolling && f.dmg && f.dmg.hp < PARADE.floats.hp * 0.8) this.rollRecord(u);
        break;
    }
  }

  private rollRecord(u: Unit): void {
    const f = u.float!;
    const ctx = this.ctx;
    if (!f.record || f.rolling) return;
    f.rolling = true;
    f.group.updateMatrixWorld();
    f.record.getWorldPosition(_v);
    f.group.remove(f.record);
    ctx.engine.scene.add(f.record);
    // standing on its edge: the disc axis (local Y) along the float's right
    _d.set(-Math.cos(u.yaw), 0, Math.sin(u.yaw));
    _q.setFromUnitVectors(_up, _d);
    f.record.position.set(_v.x, _v.y + 2.2, _v.z);
    f.record.quaternion.copy(_q);
    const rec = f.record;
    try {
      const body = ctx.physics.world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic().setTranslation(_v.x, _v.y + 2.2, _v.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setCcdEnabled(true).setAngularDamping(0.05),
      );
      const c = ctx.physics.world.createCollider(
        RAPIER.ColliderDesc.cylinder(0.08, 2).setMass(260).setFriction(0.9).setRestitution(0.2).setCollisionGroups(groups(G.DEBRIS, G.ALL)),
        body,
      );
      ctx.physics.tag(c, { kind: 'debris', material: 'plastic', data: { parade: 'record' } });
      const sp = 7;
      body.setLinvel({ x: Math.sin(u.yaw) * sp, y: 1, z: Math.cos(u.yaw) * sp }, true);
      body.setAngvel({ x: _d.x * -(sp / 2), y: 0, z: _d.z * -(sp / 2) }, true);
      ctx.physicsBudget.track(body, {
        owner: 'parade', priority: 5, mesh: f.record, bury: true,
        onRemove: () => {
          f.recordBody = null;
          if (rec.parent === ctx.engine.scene) rec.removeFromParent();
        },
      });
      f.recordBody = body;
      ctx.events.emit('toast', { text: '💿 The giant record rolls off down the street', ms: 2200 });
    } catch {
      f.rolling = false;
    }
  }

  private dockRecord(f: FloatUnit): void {
    const ctx = this.ctx;
    const b = f.recordBody;
    f.recordBody = null;
    if (b) {
      try {
        ctx.physicsBudget.untrack(b);
      } catch {
        /* budget */
      }
      if (ctx.physics.world.getRigidBody(b.handle)) ctx.physics.removeBody(b);
    }
    // a fresh record (the old mesh may be buried as rubble: make a new one)
    if (f.record) {
      if (f.record.parent === ctx.engine.scene) f.record.removeFromParent();
    }
    f.record = new THREE.Mesh(recordGeometry(), libMaterial('vc.glossy'));
    f.record.position.set(GAG.record[0], BED_Y + 1.25, GAG.record[2]);
    f.group.add(f.record);
    f.rolling = false;
  }

  private floatBroken(u: Unit): void {
    const f = u.float!;
    if (f.broken) return;
    const ctx = this.ctx;
    f.broken = true;
    f.erupt = 0;
    this.stats.floatsBroken++;
    f.group.updateMatrixWorld();
    _c.copy(u.pos).setY(u.pos.y + 2);
    const D = ctx.damage;
    if (D) {
      for (let i = 0; i < 6; i++) {
        _v.set((i % 2 ? 1 : -1) * 1, 1.5 + (i % 3) * 0.8, -4 + i * 1.6).applyMatrix4(f.group.matrixWorld);
        try {
          D.debris.spawn({
            position: _v, half: _s.set(0.9 + Math.random() * 0.5, 0.4 + Math.random() * 0.5, 1 + Math.random() * 0.6), shape: 'box', look: 'paint',
            color: [0xff7a6b, 0xffb38a, 0x9ee0c8, 0xb8a6e8, 0xffe39a, 0x5cc8d6][i], velocity: _w.set((Math.random() - 0.5) * 8, 4 + Math.random() * 5, (Math.random() - 0.5) * 8),
            mass: 120,
          });
        } catch {
          /* debris */
        }
      }
    }
    try {
      const kc = f.kin?.collider(0);
      kc?.setEnabled(false);
    } catch {
      /* physics */
    }
    for (const p of f.riders) if (!p.down) this.knock(p, (Math.random() - 0.5) * 8, 6, (Math.random() - 0.5) * 8, 'blast');
    this.confetti(_c, 300, 14, 0, 1, 0, 1.4, 6);
    ctx.fx.blast?.({ position: _c, tier: 'small', radius: 6, style: 'candy', damage: false, legacy: false, shock: false });
    ctx.events.emit('toast', { text: `💥 ${FLOAT_NAMES[f.id]} is in pieces`, ms: 2000 });
    if (f.id === 'volcano') {
      f.erupt = 0;
      this.glitterBurst(_c);
    }
  }

  // ─────────────────────────────── hits ───────────────────────────────
  private balloonHit(b: Balloon, size: number, pop: boolean, at: THREE.Vector3, kind: string): void {
    const ctx = this.ctx;
    const au = ctx.audio.cineParade;
    if (kind === 'puff') {
      au?.fx('puff', b.center, 1);
      ctx.events.emit('toast', { text: '🐡 Puff PUFFS UP! (hit it again…)', ms: 2200 });
      ctx.events.emit('parade.puff', { position: b.center, popped: false });
      return;
    }
    if (pop) return; // draped() handles the bang
    this.stats.holes++;
    au?.fx('squeak', at, 0.6);
    this.confetti(at, 40, 6, 0, 0.5, 0, 1.4, 3);
    if (size >= 0.3) ctx.events.emit('toast', { text: `💨 ${b.def.name} is losing air!`, ms: 1600 });
  }

  private draped(b: Balloon, popped: boolean): void {
    const ctx = this.ctx;
    const au = ctx.audio.cineParade;
    _c.copy(b.u.uDrapeC.value);
    if (this.hold?.balloon === b) this.letGo();
    if (popped) {
      this.stats.pops++;
      const puff = b.def.id === 'puff';
      au?.fx(puff ? 'bigpop' : 'pop', _c, puff ? 1.3 : 1);
      ctx.fx.blast?.({ position: _c, tier: puff ? 'medium' : 'small', radius: puff ? 10 : 5, style: 'candy', damage: false, legacy: false, shock: puff });
      this.confetti(_c, puff ? 900 : 380, puff ? 30 : 18, 0, 0, 0, 1, puff ? 14 : 8);
      try {
        ctx.npcs.scare?.(_c, 150);
        ctx.npcs.cheerAway?.(_c, 150, 3, 700);
      } catch {
        /* crowds */
      }
      au?.fx('gasp', _c, 0.9);
      if (puff) {
        this.storm = { x: _c.x, z: _c.z, y: _c.y, t: PARADE.puff.stormS };
        try {
          ctx.game.slowMo(0.4, 1.4);
        } catch {
          /* slow-mo */
        }
        ctx.events.emit('toast', { text: '🎉 PUFF POPS! Confetti everywhere', ms: 2600 });
        ctx.events.emit('parade.puff', { position: _c, popped: true });
      } else ctx.events.emit('toast', { text: `💥 ${b.def.name} POPS`, ms: 1800 });
      ctx.events.emit('parade.pop', { position: _c, balloon: b.def.id });
    } else {
      au?.fx('flap', _c, 0.8);
      ctx.events.emit('toast', { text: `🫠 ${b.def.name} drapes, empty, over whatever is below`, ms: 2200 });
    }
    // lifted riders let go now
    for (const f of this.fallers) if (f.balloon === b && f.st === 0) f.letGo = 0;
  }

  /** Every D01 apply: ropes cut, people knocked, cannons fired. */
  private onDamage(inp: { position: THREE.Vector3; radius: number; kind: string; dir?: THREE.Vector3; length?: number; source?: string }): void {
    if (inp.source === 'parade') return;
    const k = inp.kind;
    const p = inp.position;
    if (k === 'explosion') {
      this.cutNear(p, Math.max(6, inp.radius * 0.6), 'blast');
      const r = inp.radius * 1.1 + 2;
      this.knockNear(p, r, 6 + inp.radius * 0.6);
      for (const c of this.cannons) if (c.pos.distanceToSquared(p) < 14 * 14) c.t = 0;
    } else if (k === 'beam' && inp.dir) {
      this.cutAlong(p, inp.dir, inp.length ?? 60, Math.max(0.8, inp.radius));
    } else if (k === 'impact' || k === 'bullet' || k === 'crush') {
      this.cutNear(p, k === 'bullet' ? 0.6 : 1.3, 'hit');
    }
  }

  /** Cut ropes passing within r of a LOCAL point. Returns how many. */
  cutNear(p: THREE.Vector3, r: number, why: string): number {
    let n = 0;
    this.forEachBalloon((b) => {
      if (b.state === 'drape' || b.state === 'gone') return;
      for (let i = 0; i < b.ropes; i++) {
        const st = b.ropeState[i];
        if (st !== Rope.Held && st !== Rope.Player && st !== Rope.Lifted) continue;
        const d2 = segDist2(p, b.wx[i], b.wy[i], b.wz[i], b.ax[i], b.ay[i], b.az[i]);
        if (d2 > r * r) continue;
        this.cutRope(b, i);
        n++;
      }
    });
    if (n) this.ctx.audio.cineParade?.fx('snap', p, Math.min(1, 0.4 + n * 0.1));
    void why;
    return n;
  }

  /** Cut ropes crossing a LOCAL segment (beams, blades). */
  cutAlong(s: THREE.Vector3, dir: THREE.Vector3, len: number, r: number): number {
    let n = 0;
    this.forEachBalloon((b) => {
      if (b.state === 'drape' || b.state === 'gone') return;
      for (let i = 0; i < b.ropes; i++) {
        const st = b.ropeState[i];
        if (st !== Rope.Held && st !== Rope.Player && st !== Rope.Lifted) continue;
        if (segSegDist2(s, dir, len, b.wx[i], b.wy[i], b.wz[i], b.ax[i], b.ay[i], b.az[i]) > r * r) continue;
        this.cutRope(b, i);
        n++;
      }
    });
    return n;
  }

  private cutRope(b: Balloon, i: number): void {
    const st = b.ropeState[i];
    this.stats.cut++;
    if (st === Rope.Lifted) {
      b.ropeState[i] = Rope.Gone;
      for (const f of this.fallers) if (f.balloon === b && f.rope === i && f.st === 0) f.letGo = 0;
      return;
    }
    if (st === Rope.Player) this.letGo();
    b.ropeState[i] = Rope.Dangling;
  }

  /** Cut every rope of a balloon (the command / god item). */
  cutAll(b: Balloon): number {
    let n = 0;
    for (let i = 0; i < b.ropes; i++) {
      const st = b.ropeState[i];
      if (st === Rope.Held || st === Rope.Player) {
        n++;
        this.cutRope(b, i);
      }
    }
    // keep up to 3 handlers holding on for the ride
    const u = this.units.find((x) => x.balloon === b);
    if (u && b.state === 'held') {
      let keep = 1 + Math.floor(Math.random() * 3);
      for (let i = 0; i < b.ropes && keep > 0; i++) {
        const p = u.people.find((q) => q.rope === i && !q.down);
        if (!p) continue;
        b.ropeState[i] = Rope.Held;
        keep--;
      }
    }
    return n;
  }

  // ─────────────────────────────── people ───────────────────────────────
  private knock(p: Person, vx: number, vy: number, vz: number, src: 'car' | 'blast' | 'other'): void {
    if (p.down) return;
    p.down = true;
    this.stats.knocked++;
    const R = this.ctx.ragdolls;
    if (R && p.h.visible) {
      R.launch({
        look: p.h.appearance, from: { matrix: p.h.matrix, clip: p.clip }, velocity: { x: vx, y: vy, z: vz },
        spin: { x: (Math.random() - 0.5) * 5, y: 0, z: (Math.random() - 0.5) * 5 }, owner: { kind: 'none', lieTime: 12 }, source: src,
      });
    }
    p.h.visible = false;
    // a handler's rope goes with them
    if (p.rope >= 0) {
      const u = this.units.find((x) => x.people.includes(p));
      const b = u?.balloon;
      if (b && (b.ropeState[p.rope] === Rope.Held)) b.ropeState[p.rope] = Rope.Dangling;
    }
  }

  private knockNear(c: THREE.Vector3, r: number, speed: number): number {
    let n = 0;
    for (const u of this.units) {
      if (!u.visible || u.pos.distanceToSquared(c) > (r + 40) * (r + 40)) continue;
      for (const p of u.people) {
        if (p.down || !p.h.visible) continue;
        _v.setFromMatrixPosition(p.h.matrix);
        const dx = _v.x - c.x, dz = _v.z - c.z, dy = _v.y - c.y;
        const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (d > r) continue;
        const k = speed * (1 - d / r) + 2;
        const l = Math.sqrt(dx * dx + dz * dz) || 1;
        this.knock(p, (dx / l) * k, k * 0.6 + 2, (dz / l) * k, 'blast');
        n++;
      }
    }
    return n;
  }

  /** The player's mover (car, truck, hero, anything) ploughing through people and rope teams. */
  private knocks(): void {
    if (!this.route) return;
    const ctx = this.ctx;
    ctx.control.handoff(_ho);
    const v = _ho.velocity;
    const sp = v.length();
    if (sp < PARADE.team.knockSpeed) return;
    const P = _ho.position;
    const rad = ctx.game.mode === 'car' ? 2.4 : 1.4;
    for (const u of this.units) {
      if (!u.visible || u.pos.distanceToSquared(P) > 60 * 60) continue;
      for (const p of u.people) {
        if (p.down || !p.h.visible) continue;
        _v.setFromMatrixPosition(p.h.matrix);
        const dx = _v.x - P.x, dz = _v.z - P.z;
        if (dx * dx + dz * dz > rad * rad || Math.abs(_v.y + 1 - P.y) > 3) continue;
        this.knock(p, v.x * 0.9 + dx, 3 + sp * 0.25, v.z * 0.9 + dz, 'car');
        try {
          ctx.events.emit('npcHit', { position: _v, speed: sp });
        } catch {
          /* event */
        }
      }
    }
  }

  // ─────────────────────────────── fallers (lifted handlers) ───────────────────────────────
  private updateFallers(dt: number): void {
    const ctx = this.ctx;
    const kit = ctx.features.skydive?.canopies ?? null;
    for (let i = this.fallers.length - 1; i >= 0; i--) {
      const f = this.fallers[i];
      f.t += dt;
      let gy = 0;
      try {
        gy = ctx.world.groundHeightAt(f.pos.x, f.pos.z);
      } catch {
        /* world */
      }
      if (f.st === 0) {
        const b = f.balloon;
        if (!b || b.state === 'gone' || b.ropeState[f.rope] !== Rope.Lifted) f.letGo = 0;
        else {
          f.vel.set((b.wx[f.rope] - f.pos.x) / Math.max(dt, 1e-3), 0, (b.wz[f.rope] - f.pos.z) / Math.max(dt, 1e-3));
          f.vel.y = b.velocity.y;
          f.pos.set(b.wx[f.rope], b.wy[f.rope] - 4.6, b.wz[f.rope]);
          bodyMatrix(f.pos, f.heading + Math.sin(f.t * 1.3) * 0.6, 0.15 * Math.sin(f.t * 2.1), 0.2 * Math.sin(f.t * 1.7), _m, false);
          // hands up: hang from the rope (pose pivots at the feet: lift the body so the hands meet the rope)
          f.h.setMatrix(_m);
        }
        if (f.pos.y - gy > f.letGo || f.letGo === 0) {
          if (f.balloon && f.balloon.ropeState[f.rope] === Rope.Lifted) f.balloon.ropeState[f.rope] = Rope.Dangling;
          f.balloon = null;
          f.st = 1;
          f.t = 0;
          f.vel.multiplyScalar(0.8);
          f.h.play('skydive', 0.3);
          ctx.events.emit('toast', { text: `🪂 A handler lets go at ${Math.round(f.pos.y - gy)} m`, ms: 1600 });
        }
        continue;
      }
      if (f.st === 1) {
        f.vel.y -= 9.81 * dt;
        f.vel.multiplyScalar(1 / (1 + 0.004 * f.vel.length() * dt));
        f.pos.addScaledVector(f.vel, dt);
        // a soft landing on a balloon below: bounce
        for (const u of this.units) if (u.balloon) this.bounce(f, u.balloon);
        for (const b of this.loose) this.bounce(f, b);
        for (const so of this.solos) this.bounce(f, so.balloon);
        bodyMatrix(f.pos, f.heading + f.t * 2, 0.5 * Math.sin(f.t * 4), 0.6 * Math.sin(f.t * 3), _m, false);
        f.h.setMatrix(_m);
        if (f.t > 1.2 && f.pos.y - gy > 25 && kit) {
          f.st = 2;
          f.t = 0;
          f.canopy = kit.alloc(0xff7a6b);
          f.h.play('hover', 0.4);
        } else if (f.pos.y <= gy + 0.05) {
          // no chute in time: a ragdoll onto the street
          const R = ctx.ragdolls;
          f.pos.y = gy;
          if (R) {
            R.launch({ look: f.h.appearance, from: { matrix: _m, clip: 'flail' }, velocity: { x: f.vel.x, y: f.vel.y, z: f.vel.z }, owner: { kind: 'none', lieTime: 20 }, source: 'fall' });
          }
          this.dropFaller(i);
        }
        continue;
      }
      if (f.st === 2) {
        const d = Math.min(1, f.t / 1.2);
        const want = -(5.5 + 8 * Math.exp(-f.t / 2.5));
        f.vel.y += (want - f.vel.y) * Math.min(1, dt * (d < 1 ? 1 + 3 * d : 2.5));
        f.vel.x += (GLOBAL_UNIFORMS.uWind.value.x + Math.sin(f.heading) * 4 - f.vel.x) * Math.min(1, dt * 0.8);
        f.vel.z += (GLOBAL_UNIFORMS.uWind.value.z + Math.cos(f.heading) * 4 - f.vel.z) * Math.min(1, dt * 0.8);
        f.pos.addScaledVector(f.vel, dt);
        if (kit && f.canopy >= 0) {
          canopyPose(f.pos, f.heading, 0, d, f.t, kit.lineLen, _c, _q, _s, _m);
          kit.set(f.canopy, _c, _q, _s, d < 0.2 ? Math.max(0.1, d / 0.2) : 1);
        } else bodyMatrix(f.pos, f.heading, 0, 0, _m, true);
        f.h.setMatrix(_m);
        if (f.pos.y <= gy) {
          f.pos.y = gy;
          f.st = 3;
          f.t = 0;
          f.h.play('cheer', 0.3);
          if (kit && f.canopy >= 0) {
            kit.free(f.canopy);
            f.canopy = -1;
          }
        }
        continue;
      }
      // landed: cheer, then go
      bodyMatrix(f.pos, f.heading, 0, 0, _m, true);
      f.h.setMatrix(_m);
      if (f.t > 12) this.dropFaller(i);
    }
  }

  /** A falling handler lands on a balloon below: bounce. */
  private bounce(f: Faller, b: Balloon): void {
    if (b.state === 'drape' || b.state === 'gone' || f.vel.y > 0) return;
    const dx = f.pos.x - b.center.x, dy = f.pos.y - b.center.y, dz = f.pos.z - b.center.z;
    if (dx * dx + dy * dy + dz * dz < b.radius * b.radius * 0.55) {
      f.vel.y = Math.abs(f.vel.y) * 0.6 + 6;
      f.vel.x += dx * 0.3;
      f.vel.z += dz * 0.3;
      this.ctx.audio.cineParade?.fx('squeak', f.pos, 1);
    }
  }

  private dropFaller(i: number): void {
    const f = this.fallers[i];
    if (f.canopy >= 0) this.ctx.features.skydive?.canopies?.free(f.canopy);
    f.h.dispose();
    this.fallers.splice(i, 1);
  }

  // ─────────────────────────────── the player on a rope ───────────────────────────────
  /** F on foot / as the hero near a rope team: take a rope (or let go). True = handled. */
  boardFrom(kind: 'foot' | 'hero' | 'button'): boolean {
    if (this.hold) {
      this.letGo();
      return true;
    }
    if (kind === 'hero') return false;
    if (this.ctx.game.mode !== 'foot' && kind !== 'button') return false;
    const c = this.candidate();
    if (!c) return false;
    const { b, rope, unit } = c;
    this.ctx.control.handoff(_ho);
    b.ropeState[rope] = Rope.Player;
    this.hold = { unit, balloon: b, rope, gx: _ho.position.x, gz: _ho.position.z, lifted: false };
    // the handler on that rope steps back and cheers
    const p = unit?.people.find((q) => q.rope === rope);
    if (p && !p.down) {
      p.clip = 'cheer';
      p.h.play('cheer', 0.3);
    }
    this.ctx.events.emit('toast', { text: `🎈 You hold one of ${b.def.name}'s ropes: walk to steer it · Space / F lets go`, ms: 2800 });
    return true;
  }

  /** The nearest takeable rope within 7 m of the player. */
  candidate(): { b: Balloon; rope: number; unit: Unit | null } | null {
    if (!this.route && !this.solos.length) return null;
    const ctx = this.ctx;
    ctx.control.handoff(_ho);
    const P = _ho.position;
    let best: { b: Balloon; rope: number; unit: Unit | null } | null = null;
    let bd = 7 * 7;
    const test = (b: Balloon, unit: Unit | null) => {
      if (b.state !== 'held') return;
      for (let i = 0; i < b.ropes; i++) {
        const st = b.ropeState[i];
        if (st !== Rope.Held && st !== Rope.Dangling) continue;
        const dx = b.ax[i] - P.x, dz = b.az[i] - P.z;
        const d = dx * dx + dz * dz;
        if (d < bd && Math.abs(b.ay[i] - P.y) < 4) {
          bd = d;
          best = { b, rope: i, unit };
        }
      }
    };
    for (const u of this.units) if (u.visible && u.balloon && u.pos.distanceToSquared(P) < 50 * 50) test(u.balloon, u);
    for (const s of this.solos) test(s.balloon, null);
    return best;
  }

  letGo(): void {
    const h = this.hold;
    if (!h) return;
    this.hold = null;
    if (h.balloon.ropeState[h.rope] === Rope.Player) h.balloon.ropeState[h.rope] = h.lifted ? Rope.Dangling : Rope.Held;
    if (h.lifted) {
      this.ctx.events.emit('toast', { text: '🪂 You let go!', ms: 1400 });
    }
  }

  private updateHold(): void {
    const h = this.hold;
    if (!h) return;
    const ctx = this.ctx;
    const b = h.balloon;
    if (b.state === 'drape' || b.state === 'gone' || (ctx.game.mode !== 'foot' && !h.lifted)) {
      this.letGo();
      return;
    }
    const st = ctx.input.state as { jump?: boolean; up?: number };
    if (st.jump || (st.up ?? 0) > 0.5) {
      this.letGo();
      return;
    }
    ctx.control.handoff(_ho);
    const P = _ho.position;
    if (b.state === 'free') {
      // you're lifted: hang under the rope
      if (!h.lifted) {
        h.lifted = true;
        ctx.events.emit('toast', { text: `🎈 ${b.def.name} lifts you off the street! Space lets go`, ms: 2600 });
      }
      _ho.position.set(b.wx[h.rope], b.wy[h.rope] - 4.2, b.wz[h.rope]);
      _ho.velocity.copy(b.velocity);
      _ho.grounded = false;
      ctx.control.place(_ho);
      return;
    }
    b.ax[h.rope] = P.x;
    b.ay[h.rope] = P.y + 1.4;
    b.az[h.rope] = P.z;
    // the team follows you (within 25 m)
    if (h.unit) {
      let dx = P.x - h.gx, dz = P.z - h.gz;
      const l = Math.sqrt(dx * dx + dz * dz);
      if (l > 25) {
        dx *= 25 / l;
        dz *= 25 / l;
      }
      h.unit.shiftX += (dx - h.unit.shiftX) * 0.05;
      h.unit.shiftZ += (dz - h.unit.shiftZ) * 0.05;
      // the grab point walks with the column
      h.gx += h.unit.dir.x * PARADE.speed * ctx.engine.realDt;
      h.gz += h.unit.dir.z * PARADE.speed * ctx.engine.realDt;
    }
    // too far from the rope's reach: it slips out of your hands
    const dx = b.wx[h.rope] - P.x, dz = b.wz[h.rope] - P.z;
    if (dx * dx + dz * dz > (b.len[h.rope] + 30) ** 2) this.letGo();
  }

  // ─────────────────────────────── ropes ───────────────────────────────
  private rk = 0;

  private ropePush(x: number, y: number, z: number): void {
    const a = this.ropePos;
    if (this.rk + 3 > a.length) return;
    a[this.rk++] = x;
    a[this.rk++] = y;
    a[this.rk++] = z;
  }

  private ropeOf(b: Balloon, visible: boolean): void {
    const t = this.time;
    for (let i = 0; i < b.ropes; i++) {
      const st = b.ropeState[i];
      if (!visible || st === Rope.Gone || (b.state === 'drape' && b.drapeT > 1)) continue;
      const x0 = b.wx[i], y0 = b.wy[i], z0 = b.wz[i];
      let x1: number, y1: number, z1: number;
      if (st === Rope.Held || st === Rope.Player) {
        x1 = b.ax[i];
        y1 = b.ay[i];
        z1 = b.az[i];
      } else if (st === Rope.Lifted) {
        x1 = x0;
        y1 = y0 - 3.4;
        z1 = z0;
      } else {
        x1 = x0 + Math.sin(t * 1.7 + i) * 2;
        y1 = y0 - 11;
        z1 = z0 + Math.cos(t * 1.3 + i * 2) * 2;
      }
      const dx = x1 - x0, dy = y1 - y0, dz = z1 - z0;
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
      const sag = st === Rope.Held || st === Rope.Player ? Math.max(0, b.len[i] + b.slack - d) * 0.35 : 0;
      const mx = x0 + dx * 0.5, my = y0 + dy * 0.5 - sag, mz = z0 + dz * 0.5;
      this.ropePush(x0, y0, z0);
      this.ropePush(mx, my, mz);
      this.ropePush(mx, my, mz);
      this.ropePush(x1, y1, z1);
    }
  }

  private writeRopes(): void {
    const L = this.ropes;
    if (!L) return;
    this.rk = 0;
    for (const u of this.units) if (u.balloon) this.ropeOf(u.balloon, (u.visible && !u.parked) || u.balloon.state !== 'held');
    for (const b of this.loose) this.ropeOf(b, true);
    for (const so of this.solos) this.ropeOf(so.balloon, true);
    const g = L.geometry;
    g.setDrawRange(0, this.rk / 3);
    (g.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true;
  }

  // ─────────────────────────────── fx ───────────────────────────────
  private kit(): FxKit | null {
    return (this.ctx.fx as unknown as { particleKit?: FxKit | null }).particleKit ?? null;
  }

  /** Confetti: n flakes from p along (dx, dy, dz) (0 = all around), spread (rad-ish), speed m/s, life s. */
  confetti(p: THREE.Vector3, n: number, speed: number, dx: number, dy: number, dz: number, spread: number, life: number, white = 0): void {
    const kit = this.kit();
    if (!kit) return;
    const s = kit.s;
    const now = kit.time;
    const q = kit.q;
    const cnt = Math.max(1, Math.round(n * q));
    const omni = dx === 0 && dy === 0 && dz === 0;
    let gy = p.y - 30;
    try {
      gy = this.ctx.world.groundHeightAt(p.x, p.z);
    } catch {
      /* world */
    }
    for (let i = 0; i < cnt; i++) {
      s.reset();
      s.pos(p);
      let vx: number, vy: number, vz: number;
      if (omni) {
        const z = Math.random() * 2 - 1, t = Math.random() * 6.283, r = Math.sqrt(1 - z * z);
        vx = r * Math.cos(t);
        vy = z * 0.6 + 0.4;
        vz = r * Math.sin(t);
      } else {
        vx = dx + (Math.random() - 0.5) * spread;
        vy = dy + (Math.random() - 0.5) * spread;
        vz = dz + (Math.random() - 0.5) * spread;
      }
      const k = speed * (0.4 + Math.random() * 0.8);
      s.vx = vx * k;
      s.vy = vy * k;
      s.vz = vz * k;
      s.air(1.4, kit.wind, -2.2);
      s.turb = 2.2;
      s.life = life * (0.6 + Math.random() * 0.6);
      s.size0 = s.size1 = 0.22 + Math.random() * 0.2;
      s.rot = Math.random() * 6.28;
      s.spin = (Math.random() - 0.5) * 14;
      s.cell = CELL.LEAF;
      s.ramp = RAMP.SOLID;
      s.floor = gy + 0.05;
      const c = white > 0 && Math.random() < white ? PASTEL[7] : PASTEL[(Math.random() * 7) | 0];
      s.tint(c[0], c[1], c[2], 1);
      kit.main.emit(s, now);
    }
  }

  /** Glitter jet (the volcano): pink shards in the glow pool + candy confetti. */
  private glitter(p: THREE.Vector3, dt: number): void {
    const kit = this.kit();
    if (!kit) return;
    const s = kit.s;
    const now = kit.time;
    const n = Math.max(1, Math.round(70 * dt * kit.q * 2));
    for (let i = 0; i < n; i++) {
      s.reset();
      s.pos(p);
      s.vx = (Math.random() - 0.5) * 4;
      s.vy = 22 + Math.random() * 8;
      s.vz = (Math.random() - 0.5) * 4;
      s.air(0.5, kit.wind, -9);
      s.life = 2.5 + Math.random() * 1.5;
      s.size0 = s.size1 = 0.18 + Math.random() * 0.15;
      s.spin = (Math.random() - 0.5) * 12;
      s.cell = CELL.SHARD;
      s.ramp = RAMP.GLINT;
      s.heat = 1.5 + Math.random();
      const h = Math.random();
      s.tint(1, 0.45 + 0.3 * h, 0.75 + 0.2 * h, 1);
      kit.glow.emit(s, now);
    }
    if (Math.random() < dt * 8) this.confetti(p, 8, 20, 0, 1, 0, 0.3, 4);
  }

  private glitterBurst(p: THREE.Vector3): void {
    for (let i = 0; i < 20; i++) this.glitter(p, 0.05);
  }

  private balloonTick(b: Balloon, glow: number, dt: number): void {
    b.setGlow(glow);
    this.balloonFx(b, dt);
  }

  /** Holes stream confetti + dust; hisses; flaps; flight squeaks. */
  private balloonFx(b: Balloon, dt: number): void {
    const au = this.ctx.audio.cineParade;
    const id = b.key;
    if (b.state !== 'held' && b.state !== 'free') {
      au?.hiss(id, null, 0, 0);
      return;
    }
    if (!b.holes) {
      au?.hiss(id, null, 0, 0);
      return;
    }
    const size = b.holeSize();
    au?.hiss(id, b.center, size, b.P);
    if (b.P < 0.35 && !this.flapDone.has(b)) {
      this.flapDone.add(b);
      au?.fx('flap', b.center, 0.7);
    }
    const kit = this.kit();
    if (!kit) return;
    const rate = PARADE.confetti.perHole * dt * Math.min(1, b.P * 2);
    for (let i = 0; i < b.holes; i++) {
      if (Math.random() > rate * Math.min(2, b.hs[i] * 3) / Math.max(1, rate)) continue;
      b.holeWorld(i, _v, _n);
      const n = Math.max(1, Math.round(rate * Math.min(2, b.hs[i] * 3)));
      this.confetti(_v, n, 9, _n.x, _n.y, _n.z, 0.6, 4);
    }
  }

  private updateStorm(dt: number): void {
    const st = this.storm;
    if (!st) return;
    st.t -= dt;
    if (st.t <= 0) {
      this.storm = null;
      return;
    }
    const kit = this.kit();
    if (!kit) return;
    // rain it around the camera while it is inside the storm disc (that's all anyone sees)
    const cam = this.ctx.engine.camera.position;
    const R = PARADE.puff.stormR;
    const dx = cam.x - st.x, dz = cam.z - st.z;
    const inside = dx * dx + dz * dz < R * R;
    const cx = inside ? cam.x : st.x, cz = inside ? cam.z : st.z;
    const n = Math.round(220 * dt * kit.q * Math.min(1, st.t / 4));
    const s = kit.s;
    const now = kit.time;
    for (let i = 0; i < n; i++) {
      const a = Math.random() * 6.283, r = Math.sqrt(Math.random()) * 90;
      _v.set(cx + Math.cos(a) * r, 0, cz + Math.sin(a) * r);
      let gy = st.y - 40;
      try {
        gy = this.ctx.world.groundHeightAt(_v.x, _v.z);
      } catch {
        /* world */
      }
      _v.y = Math.max(gy + 12, cam.y + 10 + Math.random() * 45);
      s.reset();
      s.pos(_v);
      s.air(1.2, kit.wind, -1.6);
      s.vy = -1.5;
      s.turb = 2.5;
      s.life = 14 + Math.random() * 6;
      s.size0 = s.size1 = 0.25 + Math.random() * 0.2;
      s.rot = Math.random() * 6.28;
      s.spin = (Math.random() - 0.5) * 10;
      s.cell = CELL.LEAF;
      s.ramp = RAMP.SOLID;
      s.floor = gy + 0.05;
      const c = PASTEL[(Math.random() * 7) | 0];
      s.tint(c[0], c[1], c[2], 1);
      kit.main.emit(s, now);
    }
  }

  private cannonsUpdate(dt: number): void {
    const every = PARADE.cannons.every;
    for (const c of this.cannons) {
      c.t -= dt;
      if (c.t > 0) continue;
      c.t = every;
      const cam = this.ctx.engine.camera.position;
      if (c.pos.distanceToSquared(cam) > 700 * 700) continue;
      this.confetti(c.pos, 160, 24, c.dir.x, c.dir.y, c.dir.z, 0.35, 9);
      this.ctx.audio.cineParade?.fx('cannon', c.pos, 0.8);
    }
  }

  /** Y10 fireworks over the last float (or the column). */
  finale(): string {
    const F = this.ctx.features.fireworks;
    if (!F) return 'error: fireworks are off';
    const last = this.units[this.units.length - 1];
    const p = last ? _w.copy(last.pos) : this.columnPoint(_w);
    if (!p) return 'error: no parade';
    this.finaleT = this.time;
    return F.start('finale', p, true);
  }

  // ─────────────────────────────── commands ───────────────────────────────
  pop(id: string): string {
    const b = this.findBalloon(id);
    if (!b) return `error: no ${id} balloon flying`;
    if (b.def.id === 'puff' && !b.puffed) {
      b.puffed = true;
      this.balloonHit(b, 0, false, b.center, 'puff');
      return '🐡 Puff puffs up (pop it again for the bang)';
    }
    b.pop();
    return `💥 ${b.def.name} pops`;
  }

  cut(id: string): string {
    const b = this.findBalloon(id);
    if (!b) return `error: no ${id} balloon flying`;
    const n = this.cutAll(b);
    return `✂️ ${n} ropes of ${b.def.name} cut`;
  }

  hole(id: string, size: number): string {
    const b = this.findBalloon(id);
    if (!b) return `error: no ${id} balloon flying`;
    // a random side, a bit below the middle (it spins off sideways)
    const a = Math.random() * 6.283;
    _v.set(Math.sin(a) * b.radius, -b.radius * 0.2, Math.cos(a) * b.radius).add(b.center);
    if (b.def.id === 'puff') {
      this.ctx.damage?.apply({ position: _v, radius: 0.5, impulse: 1, kind: 'bullet', source: 'agent', damage: 1 });
      return b.puffed ? '🎉 Puff pops' : '🐡 Puff puffs up';
    }
    b.addHole(_v, size);
    this.balloonHit(b, size, false, _v, 'hole');
    return `💨 a ${size} m hole in ${b.def.name}`;
  }

  info(): Record<string, unknown> {
    const r = this.route;
    const balloons: Record<string, string> = {};
    this.forEachBalloon((b) => {
      const k = balloons[b.def.id] ? `${b.def.id}#${b.mesh.id}` : b.def.id;
      balloons[k] = `${b.state} P${b.P.toFixed(2)} holes ${b.holes} ropes ${b.heldCount()}/${b.ropes}`;
    });
    return {
      live: !!r, route: r ? r.name : null, length: r ? Math.round(r.length) : 0, head: Math.round(this.head),
      balloons, band: this.bandStatus(), floats: this.units.filter((u) => u.float).map((u) => `${u.id}${u.float!.broken ? ' broken' : ''}${u.float!.rolling ? ' (record rolling)' : ''}`),
      people: this.units.reduce((n, u) => n + u.people.length, 0), loose: this.loose.length, solos: this.solos.length, fallers: this.fallers.length,
      holding: this.hold ? `${this.hold.balloon.def.name}${this.hold.lifted ? ' (lifted)' : ''}` : null, storm: this.storm ? Math.round(this.storm.t) : 0, ...this.stats,
    };
  }

  // ─────────────────────────────── origin / clear ───────────────────────────────
  private shift(dx: number, dz: number): void {
    this.forEachBalloon((b) => b.shift(dx, dz));
    for (const f of this.fallers) {
      f.pos.x -= dx;
      f.pos.z -= dz;
    }
    for (const c of this.cannons) {
      c.pos.x -= dx;
      c.pos.z -= dz;
    }
    if (this.storm) {
      this.storm.x -= dx;
      this.storm.z -= dz;
    }
    if (this.hold) {
      this.hold.gx -= dx;
      this.hold.gz -= dz;
    }
    for (const u of this.units) {
      u.pos.x -= dx;
      u.pos.z -= dz;
      if (u.float) {
        u.float.target.x -= dx;
        u.float.target.z -= dz;
      }
    }
  }

  private clearLoose(): void {
    for (const b of this.loose) b.dispose();
    this.loose.length = 0;
  }

  private clearParade(): void {
    const ctx = this.ctx;
    this.letGo();
    for (const u of this.units) {
      for (const p of u.people) p.h.dispose();
      u.people.length = 0;
      u.balloon?.dispose();
      const f = u.float;
      if (f) {
        f.dmg?.unregister();
        if (f.kin && ctx.physics.world.getRigidBody(f.kin.handle)) ctx.physics.removeBody(f.kin);
        if (f.recordBody) {
          try {
            ctx.physicsBudget.untrack(f.recordBody);
          } catch {
            /* budget */
          }
          if (ctx.physics.world.getRigidBody(f.recordBody.handle)) ctx.physics.removeBody(f.recordBody);
        }
        if (f.record?.parent === ctx.engine.scene) f.record.removeFromParent();
        f.group.removeFromParent();
      }
    }
    this.units.length = 0;
    this.bandUnit = null;
    this.dropCrowd();
    if (this.street) {
      this.street.removeFromParent();
      this.street.geometry.dispose();
      this.street = null;
    }
    this.cannons.length = 0;
    this.route = null;
    ctx.audio.cineParade?.stopAll();
  }

  /** Clear everything (parade, loose and draped balloons, solos, riders). */
  clear(): string {
    this.clearParade();
    this.clearLoose();
    for (const s of this.solos) s.balloon.dispose();
    this.solos.length = 0;
    for (let i = this.fallers.length - 1; i >= 0; i--) this.dropFaller(i);
    if (this.ropes) {
      this.ropes.removeFromParent();
      this.ropes.geometry.dispose();
      (this.ropes.material as THREE.Material).dispose();
      this.ropes = null;
    }
    this.storm = null;
    return '🧹 the parade is cleared';
  }

  dispose(): void {
    this.clear();
    for (const o of this.offs) o();
    this.offs.length = 0;
    this.baseMat?.dispose();
    this.baseMat = null;
  }
}

/** Squared distance from p to the segment (a → b). */
function segDist2(p: THREE.Vector3, ax: number, ay: number, az: number, bx: number, by: number, bz: number): number {
  const dx = bx - ax, dy = by - ay, dz = bz - az;
  const l2 = dx * dx + dy * dy + dz * dz || 1;
  let t = ((p.x - ax) * dx + (p.y - ay) * dy + (p.z - az) * dz) / l2;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const ex = ax + dx * t - p.x, ey = ay + dy * t - p.y, ez = az + dz * t - p.z;
  return ex * ex + ey * ey + ez * ez;
}

/** Squared distance between the segment s + d·t (t ∈ [0, len], d unit) and the segment a → b (sampled, cheap). */
function segSegDist2(s: THREE.Vector3, d: THREE.Vector3, len: number, ax: number, ay: number, az: number, bx: number, by: number, bz: number): number {
  let best = Infinity;
  for (let k = 0; k <= 8; k++) {
    const t = k / 8;
    const x = ax + (bx - ax) * t, y = ay + (by - ay) * t, z = az + (bz - az) * t;
    let u = (x - s.x) * d.x + (y - s.y) * d.y + (z - s.z) * d.z;
    u = u < 0 ? 0 : u > len ? len : u;
    const ex = s.x + d.x * u - x, ey = s.y + d.y * u - y, ez = s.z + d.z * u - z;
    const e = ex * ex + ey * ey + ez * ez;
    if (e < best) best = e;
  }
  return best;
}
