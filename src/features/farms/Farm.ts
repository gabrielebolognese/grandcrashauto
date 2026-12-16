import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import { registry, type SpawnHandle } from '../../game/registry';
import type { LinkDef, SegmentDef, StructureHandle } from '../collapse/types';
import type { DamageHit, DamageMaterial, DestructibleHandle } from '../damage/types';
import { FARMS } from './config';
import type { FarmLayout, FarmSite } from './gen';
import { BARN, HOUSE, LAMP_HEAD, MILL, MILL_HUB, ROOF_Q, SHED, SILO } from './models';
import type { FarmGlows } from './Glows';
import type { FarmRender, GeoName } from './render';
import { newBaleSet, type BaleSet, type Bales } from './Bales';
import { newFenceSet, type FenceSet, type Fences } from './Fences';

/**
 * S03 · One loaded farm (main thread): its instances in the shared BatchedMesh (far LOD boxes, or every section in
 * full detail), its D03 structures (barn 12 sections, house 4, shed 5, each silo a 3-segment column, the windmill a
 * 2-segment column + crown), its silo D01 destructibles (grain-dust chain), fixed colliders while the player is near
 * and the yard lamps. Layout ABSOLUTE; D03 gets LOCAL poses at registration and keeps them current itself.
 */

export interface SegSpec {
  geo: GeoName;
  /** ABSOLUTE centre x / z, y. */
  ax: number;
  y: number;
  az: number;
  yaw: number;
  hx: number;
  hy: number;
  hz: number;
  mass: number;
  hp: number;
  mat: DamageMaterial;
  /** Collider shape near the player: 0 none, 1 cuboid, 2 cylinder. */
  col: 0 | 1 | 2;
}

interface Struct {
  name: string;
  kind: 'barn' | 'house' | 'shed' | 'silo' | 'mill';
  segs: SegSpec[];
  links: LinkDef[];
  handle: StructureHandle | null;
  defs: SegmentDef[];
  ids: Int32Array;
  /** Silo index (silo columns) / −1. */
  silo: number;
}

export interface SiloRt {
  farm: Farm;
  k: number;
  ax: number;
  az: number;
  /** 0 intact, 1 burning (fuse), 2 blown. */
  state: number;
  fuse: number;
  handle: DestructibleHandle | null;
  struct: Struct | null;
  /** Roof instance + flight. */
  roof: number;
  roofFly: boolean;
  roofDown: boolean;
  rp: THREE.Vector3;
  rv: THREE.Vector3;
  rq: THREE.Quaternion;
  rw: THREE.Vector3;
  /** Direction of the hit that lit it (LOCAL, horizontal). */
  dirX: number;
  dirZ: number;
  /** Top segment frame (LOCAL) as last written. */
  top: THREE.Matrix4;
  yaw: number;
}

interface RingFire {
  t: number;
  x: number;
  z: number;
}

/** A parked machine: V04's real vehicle near the player when it exists (TODO(V04): spawnables `tractor`, `combine`),
 *  else a static model that is a D01 destructible (it blows and burns). */
interface MachineRt {
  kind: 'tractor' | 'combine';
  x: number;
  z: number;
  yaw: number;
  inst: number;
  geo: GeoName;
  spawn: SpawnHandle | null;
  dh: DestructibleHandle | null;
  dead: boolean;
}

const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _s1 = new THREE.Vector3(1, 1, 1);
const _up = new THREE.Vector3(0, 1, 0);
const _z = new THREE.Vector3(0, 0, 1);
const _e = new THREE.Euler();

/** Host services the system provides. */
export interface FarmHost {
  readonly ctx: GameContext;
  readonly render: FarmRender;
  readonly glows: FarmGlows;
  readonly bales: Bales;
  readonly fences: Fences;
  /** A silo blew (stats, chain toast, slow-mo, map mark). */
  onSiloBlast(f: Farm, s: SiloRt): void;
  /** A ring of field fire around LOCAL (x, z). */
  fieldRing(x: number, z: number, y: number): void;
}

export class Farm {
  readonly key: string;
  readonly site: FarmSite;
  readonly L: FarmLayout;
  /** Yard ground level (m). */
  readonly gy: number;
  detailed = false;
  physics = false;
  dist = Infinity;
  disposed = false;
  readonly structs: Struct[] = [];
  readonly silos: SiloRt[] = [];
  private lod: number[] = [];
  private props: number[] = [];
  private lamps: number[] = [];
  /** Night glows of the farmhouse windows and the lantern over the barn door (gone when those fall). */
  private houseLights: number[] = [];
  private barnLight = -1;
  private cols: RAPIER_T.Collider[] = [];
  private mill: Struct | null = null;
  private millHead = -1;
  private millRotor = -1;
  private millCrown = new THREE.Matrix4();
  private millCrownSet = false;
  private headYaw = 0;
  private spin = 0;
  private rings: RingFire[] = [];
  readonly machines: MachineRt[] = [];
  /** C05 herds of the pens (ids from ctx.features.animals.addHerd) while in full detail. */
  private herds: number[] = [];
  readonly baleSet: BaleSet;
  readonly fenceSet: FenceSet;
  /** Bale / fence ground heights still to compute (sliced, then they attach). */
  private prep: Generator<void, void, void> | null = null;
  prepared = false;
  /** Any section broken / any silo blown: the farm keeps full detail (wreckage stays). */
  broken = false;
  readonly stats = { silosBlown: 0, sectionsDown: 0 };
  private readonly bpos = new THREE.Vector3();
  private readonly hitPos = new THREE.Vector3();

  constructor(private host: FarmHost, site: FarmSite, layout: FarmLayout) {
    this.key = site.key;
    this.site = site;
    this.L = layout;
    this.gy = layout.ay - 0.22;
    this.headYaw = layout.windmill?.yaw ?? 0;
    this.baleSet = newBaleSet(layout.bales, host.ctx.quality.level === 'low' ? 40 : 1e9);
    this.fenceSet = newFenceSet(layout.fences);
    layout.machines.forEach((m, k) => {
      this.machines.push({ kind: m.kind, x: m.x, z: m.z, yaw: m.yaw, inst: -1, geo: m.kind === 'combine' ? 'combine' : k % 2 ? 'tractorR' : 'tractorG', spawn: null, dh: null, dead: false });
    });
    this.plan();
  }

  private get ctx(): GameContext {
    return this.host.ctx;
  }

  // ─────────────────────────────── plan (segments, links) ───────────────────────────────
  private plan(): void {
    const L = this.L;
    const H = FARMS.barnHp;
    // barn: frame = site yaw, long axis along x
    {
      const b = L.barn;
      const c = Math.cos(b.yaw), s = Math.sin(b.yaw);
      const at = (x: number, z: number) => [b.x + x * c + z * s, b.z - x * s + z * c];
      const segs: SegSpec[] = [];
      const third = BARN.L / 3;
      const wz = BARN.W / 2 - BARN.wallT / 2;
      for (let k = 0; k < 3; k++) {
        const [x, z] = at(-third + k * third, wz);
        segs.push({ geo: k === 1 ? 'barnWallDoor' : 'barnWall', ax: x, y: this.gy + BARN.eave / 2, az: z, yaw: b.yaw, hx: third / 2, hy: BARN.eave / 2, hz: BARN.wallT / 2, mass: 19000, hp: k === 1 ? H.door : H.wall, mat: 'wood', col: 1 });
      }
      for (let k = 0; k < 3; k++) {
        const [x, z] = at(-third + k * third, -wz);
        segs.push({ geo: 'barnWall', ax: x, y: this.gy + BARN.eave / 2, az: z, yaw: b.yaw + Math.PI, hx: third / 2, hy: BARN.eave / 2, hz: BARN.wallT / 2, mass: 19000, hp: H.wall, mat: 'wood', col: 1 });
      }
      for (const sx of [-1, 1]) {
        const [x, z] = at(sx * (BARN.L / 2 - BARN.wallT / 2), 0);
        segs.push({ geo: 'barnGable', ax: x, y: this.gy + BARN.H / 2, az: z, yaw: b.yaw + (sx * Math.PI) / 2, hx: BARN.W / 2, hy: BARN.H / 2, hz: BARN.wallT / 2, mass: 36000, hp: H.gable, mat: 'wood', col: 1 });
      }
      for (const [sx, sz] of [[-1, 1], [1, 1], [-1, -1], [1, -1]]) {
        const [x, z] = at(sx * ROOF_Q.hx, sz * ROOF_Q.cz);
        segs.push({ geo: 'barnRoof', ax: x, y: this.gy + ROOF_Q.cy, az: z, yaw: b.yaw + (sz < 0 ? Math.PI : 0), hx: ROOF_Q.hx, hy: 5.2, hz: 5.6, mass: 42000, hp: H.roof, mat: 'wood', col: 1 });
      }
      // a supports b: walls on the ground, each roof quarter on its wall sections + gable + the opposite quarter
      const links: LinkDef[] = [];
      for (let k = 0; k < 8; k++) links.push({ a: -1, b: k, strength: 1 });
      const roofLinks: [number, number[]][] = [[8, [0, 1, 6, 10]], [9, [2, 1, 7, 11]], [10, [3, 4, 6, 8]], [11, [5, 4, 7, 9]]];
      for (const [r, sup] of roofLinks) {
        links.push({ a: sup[0], b: r, strength: 0.3 }, { a: sup[1], b: r, strength: 0.2 }, { a: sup[2], b: r, strength: 0.3 }, { a: sup[3], b: r, strength: 0.2 });
      }
      this.structs.push(this.mkStruct('barn', 'barn', segs, links));
    }
    // farmhouse: ground floor, upper floor, roof, porch (front +z)
    {
      const h = L.house;
      const c = Math.cos(h.yaw), s = Math.sin(h.yaw);
      const hp = FARMS.houseHp;
      const pz = HOUSE.d / 2 + HOUSE.porchD / 2;
      const segs: SegSpec[] = [
        { geo: 'houseGF', ax: h.x, y: this.gy + HOUSE.gf / 2, az: h.z, yaw: h.yaw, hx: HOUSE.w / 2, hy: HOUSE.gf / 2, hz: HOUSE.d / 2, mass: 60000, hp: hp[0], mat: 'wood', col: 1 },
        { geo: 'houseUF', ax: h.x, y: this.gy + HOUSE.gf + HOUSE.uf / 2, az: h.z, yaw: h.yaw, hx: HOUSE.w / 2, hy: HOUSE.uf / 2, hz: HOUSE.d / 2, mass: 45000, hp: hp[1], mat: 'wood', col: 1 },
        { geo: 'houseRoof', ax: h.x, y: this.gy + HOUSE.gf + HOUSE.uf + HOUSE.roofH / 2, az: h.z, yaw: h.yaw, hx: HOUSE.w / 2 + 0.5, hy: HOUSE.roofH / 2, hz: HOUSE.d / 2 + 0.6, mass: 20000, hp: hp[2], mat: 'wood', col: 1 },
        { geo: 'porch', ax: h.x + pz * s, y: this.gy + 1.5, az: h.z + pz * c, yaw: h.yaw, hx: HOUSE.w / 2, hy: 1.5, hz: HOUSE.porchD / 2, mass: 6000, hp: hp[3], mat: 'wood', col: 0 },
      ];
      const links: LinkDef[] = [
        { a: -1, b: 0, strength: 1 }, { a: 0, b: 1, strength: 1 }, { a: 1, b: 2, strength: 1 },
        { a: -1, b: 3, strength: 0.5 }, { a: 0, b: 3, strength: 0.5 },
      ];
      this.structs.push(this.mkStruct('farmhouse', 'house', segs, links));
    }
    // machine shed: back wall, two side walls, front columns, roof
    {
      const h = L.shed;
      const c = Math.cos(h.yaw), s = Math.sin(h.yaw);
      const at = (x: number, z: number) => [h.x + x * c + z * s, h.z - x * s + z * c];
      const hp = FARMS.shedHp;
      const y = this.gy + SHED.h / 2;
      const [bx, bz] = at(0, -SHED.d / 2 + 0.15);
      const [lx, lz] = at(-SHED.w / 2 + 0.15, 0);
      const [rx, rz] = at(SHED.w / 2 - 0.15, 0);
      const [fx, fz] = at(0, SHED.d / 2 - 0.2);
      const segs: SegSpec[] = [
        { geo: 'shedWall24', ax: bx, y, az: bz, yaw: h.yaw + Math.PI, hx: SHED.w / 2, hy: SHED.h / 2, hz: 0.15, mass: 9000, hp: hp.wall, mat: 'metal', col: 1 },
        { geo: 'shedWall12', ax: lx, y, az: lz, yaw: h.yaw - Math.PI / 2, hx: SHED.d / 2, hy: SHED.h / 2, hz: 0.15, mass: 5000, hp: hp.wall, mat: 'metal', col: 1 },
        { geo: 'shedWall12', ax: rx, y, az: rz, yaw: h.yaw + Math.PI / 2, hx: SHED.d / 2, hy: SHED.h / 2, hz: 0.15, mass: 5000, hp: hp.wall, mat: 'metal', col: 1 },
        { geo: 'shedCols', ax: fx, y, az: fz, yaw: h.yaw, hx: SHED.w / 2, hy: SHED.h / 2, hz: 0.2, mass: 4000, hp: hp.columns, mat: 'metal', col: 0 },
        { geo: 'shedRoof', ax: h.x, y: this.gy + SHED.h + 0.1, az: h.z, yaw: h.yaw, hx: SHED.w / 2 + 0.5, hy: 0.45, hz: SHED.d / 2 + 0.5, mass: 12000, hp: hp.roof, mat: 'metal', col: 1 },
      ];
      const links: LinkDef[] = [
        { a: -1, b: 0, strength: 1 }, { a: -1, b: 1, strength: 1 }, { a: -1, b: 2, strength: 1 }, { a: -1, b: 3, strength: 1 },
        { a: 0, b: 4, strength: 0.35 }, { a: 1, b: 4, strength: 0.2 }, { a: 2, b: 4, strength: 0.2 }, { a: 3, b: 4, strength: 0.35 },
      ];
      this.structs.push(this.mkStruct('machine shed', 'shed', segs, links));
    }
    // silos: 3-segment columns (segment hp ∞: only the grain-dust blast fells them)
    L.silos.forEach((sl, k) => {
      const segs: SegSpec[] = [];
      for (let i = 0; i < SILO.n; i++) {
        segs.push({ geo: 'siloSeg', ax: sl.x, y: this.gy + SILO.seg * (i + 0.5), az: sl.z, yaw: sl.yaw, hx: SILO.r, hy: SILO.seg / 2, hz: SILO.r, mass: 260000, hp: Infinity, mat: 'metal', col: 2 });
      }
      const links: LinkDef[] = [{ a: -1, b: 0, strength: 1 }, { a: 0, b: 1, strength: 1 }, { a: 1, b: 2, strength: 1 }];
      const st = this.mkStruct(`silo ${k + 1}`, 'silo', segs, links);
      st.silo = k;
      this.structs.push(st);
      this.silos.push({
        farm: this, k, ax: sl.x, az: sl.z, state: 0, fuse: 0, handle: null, struct: st, roof: -1, roofFly: false, roofDown: false,
        rp: new THREE.Vector3(), rv: new THREE.Vector3(), rq: new THREE.Quaternion(), rw: new THREE.Vector3(), dirX: 0, dirZ: 0,
        top: new THREE.Matrix4(), yaw: sl.yaw,
      });
    });
    // windmill: lattice tower in 2 segments + the crown (head + rotor), topples when hit
    if (L.windmill) {
      const w = L.windmill;
      const hs = MILL.h / 2;
      const segs: SegSpec[] = [];
      for (let i = 0; i < 2; i++) {
        const r = MILL.r0 + ((MILL.r1 - MILL.r0) * (i + 0.5)) / 2;
        segs.push({ geo: i ? 'millSeg1' : 'millSeg0', ax: w.x, y: this.gy + hs * (i + 0.5), az: w.z, yaw: w.yaw, hx: r, hy: hs / 2, hz: r, mass: 700, hp: FARMS.mill.hp, mat: 'metal', col: i ? 0 : 1 });
      }
      const cr = MILL.crownR;
      segs.push({ geo: 'millHead', ax: w.x, y: this.gy + MILL.h + cr * 0.55, az: w.z, yaw: 0, hx: cr, hy: cr * 0.7, hz: cr, mass: 900, hp: Infinity, mat: 'metal', col: 0 });
      const links: LinkDef[] = [{ a: -1, b: 0, strength: 1 }, { a: 0, b: 1, strength: 1 }, { a: 1, b: 2, strength: 1 }];
      this.mill = this.mkStruct('windmill', 'mill', segs, links);
      this.structs.push(this.mill);
    }
  }

  private mkStruct(name: string, kind: Struct['kind'], segs: SegSpec[], links: LinkDef[]): Struct {
    return { name, kind, segs, links, handle: null, defs: [], ids: new Int32Array(segs.length).fill(-1), silo: -1 };
  }

  // ─────────────────────────────── build / dispose ───────────────────────────────
  /** Far LOD instances + D03 structures + silo destructibles (the farm is destructible from afar too). */
  build(): void {
    this.setLod(true);
    this.registerAll();
    this.registerMachines();
  }

  private registerAll(): void {
    const ctx = this.ctx;
    const C = ctx.collapse;
    const o = ctx.origin.offset;
    for (const st of this.structs) {
      if (!C || st.handle) continue;
      st.defs = st.segs.map((sg, i) => ({
        center: new THREE.Vector3(sg.ax - o.x, sg.y, sg.az - o.z),
        half: new THREE.Vector3(sg.hx, sg.hy, sg.hz),
        quat: new THREE.Quaternion().setFromAxisAngle(_up, sg.yaw),
        mass: sg.mass,
        hp: sg.hp,
        material: sg.mat,
        write: (j: number, m: THREE.Matrix4 | null) => this.onWrite(st, j, m),
        colliders: [],
      }));
      try {
        st.handle = C.register({
          name: `${this.site.name} ${st.name}`,
          kind: st.kind === 'mill' || st.kind === 'silo' ? 'tower' : 'building',
          segments: st.defs,
          links: st.links,
          stageDelay: st.kind === 'barn' ? [0.25, 1.6] : st.kind === 'house' || st.kind === 'shed' ? [0.2, 1.1] : undefined,
          debrisLook: st.kind === 'barn' || st.kind === 'house' ? 'wood' : 'metal',
          color: st.kind === 'barn' ? this.L.barnColor : st.kind === 'house' ? 0xe9e4d8 : 0xb7bcc2,
          onFall: (segs) => this.onFall(st, segs),
          onRestore: () => this.onStructRestore(st),
        });
      } catch (err) {
        reportError('[farms] structure register failed', err);
        st.handle = null;
      }
    }
    // silo destructibles (the grain-dust chain)
    const D = ctx.damage;
    if (D) {
      for (const s of this.silos) {
        if (s.handle) continue;
        try {
          s.handle = D.register({
            kind: 'structure', material: 'metal',
            center: _v.set(s.ax - o.x, this.gy + 14, s.az - o.z), half: new THREE.Vector3(SILO.r, 14, SILO.r), yaw: 0,
            hp: FARMS.silo.hp, owner: s, height: 28,
            resist: { bullet: 0.6 },
            onHit: (_h, hit) => this.onSiloHit(s, hit),
            onDestroyed: (_h, hit) => this.onSiloDead(s, hit),
            onRestore: () => this.onSiloRestored(s),
          });
        } catch (err) {
          reportError('[farms] silo register failed', err);
        }
      }
    }
  }

  /** Static machines are D01 destructibles: a hard hit blows the fuel tank, the wreck burns. */
  private registerMachines(): void {
    const D = this.ctx.damage;
    if (!D) return;
    const o = this.ctx.origin.offset;
    for (const m of this.machines) {
      if (m.dh || m.spawn) continue;
      const big = m.kind === 'combine';
      try {
        m.dh = D.register({
          kind: 'vehicle', material: 'metal', center: _v.set(m.x - o.x, this.gy + (big ? 2 : 1.4), m.z - o.z),
          half: new THREE.Vector3(big ? 1.7 : 1.1, big ? 2 : 1.4, big ? 4.2 : 2.3), yaw: m.yaw, hp: big ? 260 : 160, owner: m,
          onHit: () => undefined,
          onDestroyed: () => this.blowMachine(m),
          onRestore: () => this.unwreckMachine(m),
        });
      } catch (err) {
        reportError('[farms] machine register failed', err);
      }
    }
  }

  private blowMachine(m: MachineRt): void {
    if (m.dead || this.disposed) return;
    m.dead = true;
    const o = this.ctx.origin.offset;
    this.bpos.set(m.x - o.x, this.gy + 1.4, m.z - o.z);
    try {
      if (this.ctx.fx.blast) this.ctx.fx.blast({ position: this.bpos, radius: 12, fireball: 4.5, tier: 'medium', impulse: 12, source: 'farms.machine', sourceRef: m, damage: true });
      else this.ctx.fx.explosion(this.bpos, 1.2);
      this.ctx.fx.fuelFire?.({ position: this.bpos, size: 2.4, duration: 30, onWater: false });
    } catch {
      /* fx */
    }
    this.host.render.color(m.inst, 0.26, 0.23, 0.21);
  }

  private unwreckMachine(m: MachineRt): void {
    m.dead = false;
    this.host.render.color(m.inst, 1, 1, 1);
  }

  /** V04's real tractors / combine (enterable) while the player is near, when the spawnables exist. */
  private spawnMachines(): void {
    const o = this.ctx.origin.offset;
    for (const m of this.machines) {
      if (m.spawn || m.dead) continue;
      const def = registry.spawnable(`fleet.${m.kind}`) ?? registry.spawnable(m.kind);
      if (!def) continue;
      try {
        const h = def.spawn({ position: new THREE.Vector3(m.x - o.x, this.gy + 0.3, m.z - o.z), yaw: m.yaw, how: 'command' }, this.ctx);
        if (!h) continue;
        m.spawn = h;
        this.host.render.visible(m.inst, false);
        if (m.dh) {
          try {
            m.dh.unregister();
          } catch {
            /* gone */
          }
          m.dh = null;
        }
      } catch (err) {
        reportError('[farms] machine spawn failed', err);
      }
    }
  }

  /** Despawn V04 machines left near the yard (a machine the player drove away stays theirs). */
  private despawnMachines(): void {
    const f = this.ctx.control?.active?.focus;
    for (const m of this.machines) {
      const h = m.spawn;
      if (!h) continue;
      const p = h.alive ? h.position : null;
      if (p && f && (p.x - f.x) ** 2 + (p.z - f.z) ** 2 < 80 * 80) continue;
      try {
        h.despawn();
      } catch {
        /* gone */
      }
      m.spawn = null;
      this.host.render.visible(m.inst, true);
    }
    if (!this.disposed) this.registerMachines();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.dropPhysics();
    this.despawnMachines();
    for (const m of this.machines) {
      try {
        m.dh?.unregister();
      } catch {
        /* gone */
      }
      m.dh = null;
    }
    for (const st of this.structs) {
      try {
        st.handle?.unregister();
      } catch {
        /* collapse gone */
      }
      st.handle = null;
    }
    for (const s of this.silos) {
      try {
        s.handle?.unregister();
      } catch {
        /* damage gone */
      }
      s.handle = null;
    }
    this.setDetail(false, true);
    this.setLod(false);
  }

  // ─────────────────────────────── LOD / detail ───────────────────────────────
  private setLod(on: boolean): void {
    const R = this.host.render;
    if (!on) {
      for (const id of this.lod) R.remove(id);
      this.lod.length = 0;
      return;
    }
    if (this.lod.length) return;
    const o = this.ctx.origin.offset;
    const L = this.L;
    const add = (g: GeoName, x: number, z: number, yaw: number) => {
      const id = R.add(g);
      R.pose(id, x - o.x, this.gy, z - o.z, yaw);
      this.lod.push(id);
    };
    add('lodBarn', L.barn.x, L.barn.z, L.barn.yaw);
    add('lodHouse', L.house.x, L.house.z, L.house.yaw);
    add('lodShed', L.shed.x, L.shed.z, L.shed.yaw);
    for (const s of L.silos) add('lodSilo', s.x, s.z, s.yaw);
  }

  /** Full detail on / off (off is refused while wreckage lies around unless `force`). */
  setDetail(on: boolean, force = false): void {
    if (on === this.detailed) return;
    if (!on && this.broken && !force) return;
    const R = this.host.render;
    const o = this.ctx.origin.offset;
    if (on) {
      this.detailed = true;
      for (const st of this.structs) {
        st.segs.forEach((sg, i) => {
          const id = R.add(sg.geo);
          st.ids[i] = id;
          R.pose(id, sg.ax - o.x, sg.y, sg.az - o.z, sg.yaw);
        });
        if (st.silo >= 0) {
          const s = this.silos[st.silo];
          s.roof = R.add('siloRoof');
          this.restPoseTop(s);
          this.writeRoof(s);
          if (s.state === 2) this.charSilo(s);
        }
      }
      if (this.mill) {
        this.millHead = this.mill.ids[2];
        this.millRotor = R.add('millRotor');
        const sg = this.mill.segs[2];
        this.millCrown.makeTranslation(sg.ax - o.x, sg.y, sg.az - o.z);
        this.millCrownSet = true;
        this.writeMillCrown();
      }
      // replay D03's current poses of broken structures (a far farm hit before we were detailed)
      this.props.length = 0;
      const L = this.L;
      const prop = (g: GeoName, x: number, z: number, yaw: number, y = this.gy) => {
        const id = R.add(g);
        R.pose(id, x - o.x, y, z - o.z, yaw);
        this.props.push(id);
      };
      for (const t of L.troughs) prop('trough', t.x, t.z, t.yaw);
      for (const l of L.lamps) prop('lamp', l.x, l.z, l.yaw);
      for (const c of L.coops) prop('coop', c.x, c.z, c.yaw, this.groundAt(c.x, c.z));
      for (const m of this.machines) {
        m.inst = R.add(m.geo);
        R.pose(m.inst, m.x - o.x, this.gy, m.z - o.z, m.yaw);
        if (m.spawn) R.visible(m.inst, false);
        if (m.dead) R.color(m.inst, 0.26, 0.23, 0.21);
      }
      this.addHerds();
      // bales + fences once their ground heights are known (sliced: FarmSystem runs prepStep)
      if (this.prepared) {
        this.host.bales.attach(this.baleSet, this.groundFn);
        this.host.fences.attach(this.fenceSet, this.groundFn);
      } else if (!this.prep) this.prep = this.prepJob();
      for (const l of L.lamps) {
        const c = Math.cos(l.yaw), s = Math.sin(l.yaw);
        const slot = this.host.glows.addLamp(l.x + LAMP_HEAD.x * c - o.x, this.gy + LAMP_HEAD.y, l.z - LAMP_HEAD.x * s - o.z, FARMS.lamps.glow, FARMS.lamps.halo);
        this.lamps.push(slot);
      }
      this.lightUp();
      this.setLod(false);
    } else {
      this.detailed = false;
      for (const st of this.structs) {
        for (let i = 0; i < st.ids.length; i++) {
          R.remove(st.ids[i]);
          st.ids[i] = -1;
        }
        if (st.silo >= 0) {
          const s = this.silos[st.silo];
          R.remove(s.roof);
          s.roof = -1;
        }
      }
      R.remove(this.millRotor);
      this.millRotor = -1;
      this.millHead = -1;
      for (const id of this.props) R.remove(id);
      this.props.length = 0;
      for (const m of this.machines) {
        R.remove(m.inst);
        m.inst = -1;
      }
      this.host.bales.detach(this.baleSet);
      this.host.fences.detach(this.fenceSet);
      this.removeHerds();
      for (const s of this.lamps) this.host.glows.removeLamp(s);
      this.lamps.length = 0;
      this.lightsOut('house');
      this.lightsOut('barn');
      if (!this.disposed) this.setLod(true);
    }
  }

  /** The pens' herds through C05 (`addHerd`; nothing until the herds slice lands). Low quality: half the animals. */
  private addHerds(): void {
    const A = this.ctx.features.animals;
    if (!A?.addHerd || this.herds.length) return;
    const o = this.ctx.origin.offset;
    const k = this.ctx.quality.level === 'low' ? 0.5 : 1;
    this.L.pens.forEach((p, i) => {
      const coop = p.coop ? this.L.coops[0] : null;
      try {
        const id = A.addHerd!({
          species: p.species, count: Math.max(2, Math.round(p.count * k)),
          center: new THREE.Vector3(p.x - o.x, this.groundAt(p.x, p.z), p.z - o.z), hx: p.hx - 2, hz: p.hz - 2, yaw: p.yaw,
          seed: this.site.seed + i * 977, owner: this.key,
          coop: coop ? new THREE.Vector3(coop.x - o.x, this.groundAt(coop.x, coop.z), coop.z - o.z) : undefined,
        });
        if (id) this.herds.push(id);
      } catch (err) {
        reportError('[farms] addHerd failed', err);
      }
    });
  }

  private removeHerds(): void {
    const A = this.ctx.features.animals;
    for (const id of this.herds) {
      try {
        A?.removeHerd?.(id);
      } catch {
        /* animals gone */
      }
    }
    this.herds.length = 0;
  }

  /** Animals now (C05 herd counts), else the pens' planned herd sizes. */
  animals(): number {
    const A = this.ctx.features.animals;
    if (this.herds.length && A?.herdCount) {
      let n = 0;
      for (const id of this.herds) n += A.herdCount(id);
      return n;
    }
    let n = 0;
    for (const p of this.L.pens) n += p.count;
    return n;
  }

  /** ABSOLUTE → terrain height (bales, fences). */
  private readonly groundFn = (ax: number, az: number): number => this.groundAt(ax, az);

  /** Ground heights of every bale and fence post, ≤ 64 per step; then they appear. */
  private *prepJob(): Generator<void, void, void> {
    const B = this.baleSet, F = this.fenceSet;
    for (let i = 0; i < B.n; i++) {
      if (!(B.y[i] === B.y[i])) B.y[i] = this.groundAt(B.x[i], B.z[i]) + 0.74;
      if ((i & 31) === 31) yield;
    }
    for (let i = 0; i < F.n; i++) {
      if (!(F.y[i * 2] === F.y[i * 2])) {
        F.y[i * 2] = this.groundAt(F.p[i * 4], F.p[i * 4 + 1]);
        F.y[i * 2 + 1] = this.groundAt(F.p[i * 4 + 2], F.p[i * 4 + 3]);
      }
      if ((i & 15) === 15) yield;
    }
    this.prepared = true;
    if (this.detailed && !this.disposed) {
      this.host.bales.attach(B, this.groundFn);
      this.host.fences.attach(F, this.groundFn);
    }
  }

  /** One slice of the prep job (FarmSystem's task). True = nothing left. */
  prepStep(end: number): boolean {
    const job = this.prep;
    if (!job) return true;
    try {
      while (performance.now() < end) {
        if (job.next().done) {
          this.prep = null;
          return true;
        }
      }
    } catch (err) {
      reportError('[farms] bale / fence prep failed', err);
      this.prep = null;
      return true;
    }
    return false;
  }

  get needsPrep(): boolean {
    return !!this.prep;
  }

  private groundAt(x: number, z: number): number {
    const o = this.ctx.origin.offset;
    try {
      const h = this.ctx.terrain?.heightAt(x - o.x, z - o.z) ?? this.ctx.world.groundHeightAt(x - o.x, z - o.z);
      return Number.isFinite(h) ? h : this.gy;
    } catch {
      return this.gy;
    }
  }

  // ─────────────────────────────── D03 callbacks ───────────────────────────────
  private onWrite(st: Struct, i: number, m: THREE.Matrix4 | null): void {
    if (this.disposed) return;
    if (!this.detailed) this.setDetail(true);
    const R = this.host.render;
    const id = st.ids[i];
    if (st.kind === 'mill' && i === 2) {
      // crown = head + rotor
      if (!m) {
        R.visible(this.millHead, false);
        R.visible(this.millRotor, false);
        this.millCrownSet = false;
        return;
      }
      R.visible(this.millHead, true);
      R.visible(this.millRotor, true);
      this.millCrown.copy(m);
      this.millCrownSet = true;
      this.writeMillCrown();
      return;
    }
    if (!m) {
      R.visible(id, false);
      if (st.silo >= 0 && i === SILO.n - 1) {
        const s = this.silos[st.silo];
        if (!s.roofFly && !s.roofDown) R.visible(s.roof, false);
      }
      return;
    }
    R.visible(id, true);
    // every segment frame already carries the part's yaw (registered as its quat)
    R.matrix(id, m);
    if (st.silo >= 0 && i === SILO.n - 1) {
      const s = this.silos[st.silo];
      s.top.copy(m);
      if (!s.roofFly && !s.roofDown) {
        R.visible(s.roof, true);
        this.writeRoof(s);
      }
    }
  }

  /** Warm night glows: the farmhouse windows (front + back, both floors) and a lantern over the big barn door. */
  private lightUp(): void {
    if (!this.detailed) return;
    const G = this.host.glows;
    const o = this.ctx.origin.offset;
    const house = this.structs.find((x) => x.kind === 'house');
    if (house && !house.handle?.broken && !this.houseLights.length) {
      const h = this.L.house;
      const c = Math.cos(h.yaw), s = Math.sin(h.yaw);
      const win: [number, number, number][] = [[-3.6, 1.7, 1], [3.6, 1.7, 1], [-3.6, 4.55, 1], [0, 4.55, 1], [3.6, 4.55, 1], [0, 1.7, -1]];
      for (const [x, y, side] of win) {
        const z = side * (HOUSE.d / 2 + 0.15);
        const slot = G.addLamp(h.x + x * c + z * s - o.x, this.gy + y + 0.6, h.z - x * s + z * c - o.z, 0.75, 2.6);
        if (slot >= 0) this.houseLights.push(slot);
      }
    }
    const barn = this.structs.find((x) => x.kind === 'barn');
    if (barn && !barn.handle?.broken && this.barnLight < 0) {
      const b = this.L.barn;
      const c = Math.cos(b.yaw), s = Math.sin(b.yaw);
      const x = BARN.L / 2 + 0.6, y = 6.9;
      this.barnLight = G.addLamp(b.x + x * c - o.x, this.gy + y, b.z - x * s - o.z, 0.9, 5);
    }
  }

  private lightsOut(which: 'house' | 'barn'): void {
    const G = this.host.glows;
    if (which === 'house') {
      for (const s of this.houseLights) G.removeLamp(s);
      this.houseLights.length = 0;
    } else if (this.barnLight >= 0) {
      G.removeLamp(this.barnLight);
      this.barnLight = -1;
    }
  }

  private onFall(st: Struct, segs: number[]): void {
    this.broken = true;
    this.stats.sectionsDown += segs.length;
    const fx = this.ctx.fx;
    if (st.kind === 'house') this.lightsOut('house');
    if (st.kind === 'barn') {
      this.lightsOut('barn');
      // the hay loft spills: a golden cloud of loose hay out of a falling roof
      for (const i of segs) {
        if (st.segs[i].geo !== 'barnRoof') continue;
        const sg = st.segs[i];
        const o = this.ctx.origin.offset;
        try {
          this.hitPos.set(sg.ax - o.x, this.gy + 7, sg.az - o.z);
          fx.dust(this.hitPos, 2.2, 0xe2be6a);
          fx.debrisBurst?.({ position: this.hitPos, velocity: _v.set(0, 6, 0), count: 22, size: 0.5, kind: 'paper' });
        } catch {
          /* fx */
        }
        break;
      }
    }
    // roof sections come apart in planks
    if (st.kind === 'barn' || st.kind === 'house' || st.kind === 'shed') {
      for (const i of segs) {
        const sg = st.segs[i];
        if (sg.geo !== 'barnRoof' && sg.geo !== 'houseRoof' && sg.geo !== 'shedRoof') continue;
        const o = this.ctx.origin.offset;
        try {
          fx.debrisBurst?.({ position: this.hitPos.set(sg.ax - o.x, sg.y, sg.az - o.z), velocity: _v.set(0, 4, 0), count: 14, size: 1.3, kind: 'panel' });
        } catch {
          /* fx */
        }
      }
    }
    this.ctx.events.emit('farms.fall', { farm: this.key, part: st.kind, count: segs.length });
  }

  private onStructRestore(st: Struct): void {
    if (st.kind === 'mill') this.millCrownSet = true;
    this.recheckBroken();
    if (st.kind === 'house' || st.kind === 'barn') this.lightUp();
  }

  private recheckBroken(): void {
    let b = false;
    for (const st of this.structs) if (st.handle?.broken) b = true;
    for (const s of this.silos) if (s.state !== 0) b = true;
    this.broken = b;
  }

  // ─────────────────────────────── silos ───────────────────────────────
  private restPoseTop(s: SiloRt): void {
    const o = this.ctx.origin.offset;
    _q.setFromAxisAngle(_up, s.yaw);
    s.top.compose(_v.set(s.ax - o.x, this.gy + SILO.seg * (SILO.n - 0.5), s.az - o.z), _q, _s1);
  }

  private writeRoof(s: SiloRt): void {
    if (s.roof < 0) return;
    // roof base = top of the top segment (its frame carries the silo's yaw)
    _m.makeTranslation(0, SILO.seg / 2, 0);
    _m2.multiplyMatrices(s.top, _m);
    this.host.render.matrix(s.roof, _m2);
  }

  private onSiloHit(s: SiloRt, hit: DamageHit): void {
    if (s.state === 2 || this.disposed) return;
    const k = hit.input.kind;
    const amount = hit.amount;
    if (s.state === 0) {
      if (k === 'fire' || k === 'lava') {
        if (amount > 8) this.lightSilo(s, hit, 2 + Math.random() * 2.5);
      } else if (amount >= 0.25 * FARMS.silo.hp) this.lightSilo(s, hit, -1);
    } else if (amount >= 0.4 * FARMS.silo.hp && s.fuse > 0.3) s.fuse = 0.3;
  }

  private onSiloDead(s: SiloRt, hit: DamageHit | null): void {
    if (s.state === 2 || this.disposed) return;
    if (s.state === 0) this.lightSilo(s, hit, 0.25);
    else if (s.fuse > 0.25) s.fuse = 0.25;
  }

  /** The grain dust catches: smoke + a flicker at the hatch, then the blast after the fuse. */
  private lightSilo(s: SiloRt, hit: DamageHit | null, fuse: number): void {
    if (s.state !== 0) return;
    s.state = 1;
    this.broken = true;
    const F = FARMS.silo.fuse;
    s.fuse = fuse >= 0 ? fuse : F[0] + (F[1] - F[0]) * Math.random();
    const o = this.ctx.origin.offset;
    if (hit) {
      const dx = s.ax - o.x - hit.input.position.x, dz = s.az - o.z - hit.input.position.z;
      const l = Math.sqrt(dx * dx + dz * dz) || 1;
      s.dirX = dx / l;
      s.dirZ = dz / l;
    } else {
      s.dirX = 1;
      s.dirZ = 0;
    }
    try {
      this.ctx.fx.fuelFire?.({ position: this.hitPos.set(s.ax - o.x, this.gy + 24.5, s.az - o.z), size: 2.2, duration: s.fuse + 6, onWater: false });
      this.ctx.fx.smoke(this.hitPos, 1.2);
    } catch {
      /* fx */
    }
  }

  /** Grain-dust blast: fireball out of the top, the roof flies, the body topples (toward the next silo), embers. */
  private blowSilo(s: SiloRt): void {
    if (s.state === 2) return;
    s.state = 2;
    this.broken = true;
    this.stats.silosBlown++;
    const ctx = this.ctx;
    const F = FARMS.silo;
    const o = ctx.origin.offset;
    const lx = s.ax - o.x, lz = s.az - o.z;
    this.bpos.set(lx, this.gy + 17, lz);
    const fx = ctx.fx;
    try {
      if (fx.blast) fx.blast({ position: this.bpos, radius: F.radius, fireball: F.fireball, tier: this.host.render.ok && this.recentBlast() ? 'medium' : 'huge', impulse: F.impulse, dp: 900, source: 'farms.silo', sourceRef: s });
      else {
        ctx.damage?.apply({ position: this.bpos, radius: F.radius, impulse: F.impulse, damage: 900, kind: 'explosion', source: 'farms.silo', sourceRef: s, legacyEvent: true });
        fx.explosion(this.bpos, 2.4);
      }
    } catch (err) {
      reportError('[farms] silo blast failed', err);
    }
    this.lastBlast = performance.now();
    // the harvest-moon column of burning grain
    const E = FARMS.embers;
    this.host.glows.emit(lx, this.gy + SILO.seg * SILO.n + 1, lz, E.count, E.speed as [number, number], 7, E.life as [number, number]);
    // the roof flies
    this.launchRoof(s);
    // the body: shatter the base, the rest topples (toward the next intact silo when there is one: the domino)
    const st = s.struct;
    if (st?.handle) {
      let dx = s.dirX, dz = s.dirZ;
      const next = this.nextSilo(s);
      if (next && Math.random() < F.aimNext) {
        dx = next.ax - s.ax;
        dz = next.az - s.az;
        const l = Math.sqrt(dx * dx + dz * dz) || 1;
        dx /= l;
        dz /= l;
      }
      try {
        const h = st.handle;
        if (h.topple) h.topple(_v.set(dx, 0, dz), { segment: Math.random() < 0.5 ? 0 : 1, tilt0: 0.06, omega0: 0.3 });
        else h.breakSegment(0);
      } catch (err) {
        reportError('[farms] silo topple failed', err);
      }
    }
    if (s.handle && !s.handle.dead) {
      try {
        s.handle.kill(undefined, { silent: true });
      } catch {
        /* gone */
      }
    }
    this.charSilo(s);
    // the embers come down on the field around: a ring of fire
    const R = FARMS.ring;
    this.rings.push({ t: R.delay, x: s.ax, z: s.az });
    this.host.onSiloBlast(this, s);
  }

  private lastBlast = -1e9;
  private recentBlast(): boolean {
    return performance.now() - this.lastBlast < 3000;
  }

  private nextSilo(s: SiloRt): SiloRt | null {
    let best: SiloRt | null = null;
    let bd = Infinity;
    for (const t of this.silos) {
      if (t === s || t.state === 2) continue;
      const d = (t.ax - s.ax) ** 2 + (t.az - s.az) ** 2;
      if (d < bd) {
        bd = d;
        best = t;
      }
    }
    return best && bd < 16 * 16 ? best : null;
  }

  private charSilo(s: SiloRt): void {
    const st = s.struct;
    if (!st) return;
    const R = this.host.render;
    for (let i = 0; i < st.ids.length; i++) R.color(st.ids[i], 0.32, 0.29, 0.27);
    if (s.roofDown) R.color(s.roof, 0.35, 0.32, 0.3);
  }

  private launchRoof(s: SiloRt): void {
    if (s.roof < 0 && this.detailed) return;
    if (!this.detailed) this.setDetail(true);
    const o = this.ctx.origin.offset;
    s.roofFly = true;
    s.roofDown = false;
    s.rp.set(s.ax - o.x, this.gy + SILO.seg * SILO.n, s.az - o.z);
    const a = Math.random() * Math.PI * 2;
    s.rv.set(Math.cos(a) * (4 + Math.random() * 6) + s.dirX * 6, 34 + Math.random() * 14, Math.sin(a) * (4 + Math.random() * 6) + s.dirZ * 6);
    _e.set(0, s.yaw, 0);
    s.rq.setFromEuler(_e);
    s.rw.set((Math.random() - 0.5) * 6, (Math.random() - 0.5) * 3, (Math.random() - 0.5) * 6);
    this.host.render.visible(s.roof, true);
  }

  private flyRoof(s: SiloRt, dt: number): void {
    s.rv.y -= 9.81 * dt;
    s.rv.multiplyScalar(1 - 0.08 * dt);
    s.rp.addScaledVector(s.rv, dt);
    const w = s.rw;
    const wl = Math.sqrt(w.x * w.x + w.y * w.y + w.z * w.z);
    if (wl > 1e-4) {
      _q.setFromAxisAngle(_v.set(w.x / wl, w.y / wl, w.z / wl), wl * dt);
      s.rq.premultiply(_q);
    }
    const o = this.ctx.origin.offset;
    const g = this.groundAt(s.rp.x + o.x, s.rp.z + o.z);
    if (s.rp.y <= g + 0.4 && s.rv.y < 0) {
      // lands upside-down-ish, stays there as wreckage
      s.rp.y = g + 0.3;
      s.roofFly = false;
      s.roofDown = true;
      _e.set(Math.PI * (0.55 + Math.random() * 0.4), Math.random() * Math.PI * 2, (Math.random() - 0.5) * 0.6);
      s.rq.setFromEuler(_e);
      try {
        this.ctx.fx.dust(s.rp, 1.6);
        this.ctx.damage?.apply({ position: s.rp, radius: 6, impulse: 10, kind: 'crush', source: 'farms.siloRoof', sourceRef: s });
      } catch {
        /* fx */
      }
      this.host.render.color(s.roof, 0.35, 0.32, 0.3);
    }
    _m.compose(s.rp, s.rq, _s1);
    this.host.render.matrix(s.roof, _m);
  }

  /** D01 restored the silo's handle (restoreAll, auto-restore far away): the whole silo comes back. */
  private onSiloRestored(s: SiloRt): void {
    if (this.disposed) return;
    const h = s.struct?.handle;
    if (h?.broken) {
      try {
        h.restore();
      } catch {
        /* collapse gone */
      }
    }
    this.resetSilo(s);
  }

  /** Silo state, colour, roof on top (idempotent). */
  private resetSilo(s: SiloRt): void {
    s.state = 0;
    s.fuse = 0;
    s.roofFly = false;
    s.roofDown = false;
    const st = s.struct;
    const R = this.host.render;
    if (st) for (let i = 0; i < st.ids.length; i++) R.color(st.ids[i], 1, 1, 1);
    R.color(s.roof, 1, 1, 1);
    this.restPoseTop(s);
    R.visible(s.roof, true);
    this.writeRoof(s);
    this.recheckBroken();
  }

  // ─────────────────────────────── windmill ───────────────────────────────
  private writeMillCrown(): void {
    if (!this.millCrownSet || this.millHead < 0) return;
    const R = this.host.render;
    _q.setFromAxisAngle(_up, this.headYaw);
    _m.makeRotationFromQuaternion(_q);
    _m2.multiplyMatrices(this.millCrown, _m);
    R.matrix(this.millHead, _m2);
    // rotor: hub offset in the head frame, spinning about the head's +z
    _m.makeTranslation(0, MILL_HUB.y, MILL_HUB.z);
    _m2.multiply(_m);
    _q.setFromAxisAngle(_z, this.spin);
    _m.makeRotationFromQuaternion(_q);
    _m2.multiply(_m);
    R.matrix(this.millRotor, _m2);
  }

  // ─────────────────────────────── physics ───────────────────────────────
  setPhysics(on: boolean): void {
    if (on === this.physics) return;
    if (on) {
      this.buildPhysics();
      this.spawnMachines();
    } else {
      this.dropPhysics();
      this.despawnMachines();
    }
  }

  private buildPhysics(): void {
    const ctx = this.ctx;
    const w = ctx.physics?.world;
    if (!w) return;
    this.physics = true;
    const o = ctx.origin.offset;
    for (const st of this.structs) {
      st.segs.forEach((sg, i) => {
        if (!sg.col) return;
        _q.setFromAxisAngle(_up, sg.yaw);
        const desc = sg.col === 2 ? RAPIER.ColliderDesc.cylinder(sg.hy, sg.hx) : RAPIER.ColliderDesc.cuboid(sg.hx, sg.hy, sg.hz);
        desc.setTranslation(sg.ax - o.x, sg.y, sg.az - o.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setFriction(0.7).setCollisionGroups(groups(G.WORLD, G.ALL));
        try {
          const c = w.createCollider(desc);
          ctx.physics.tag(c, { kind: 'building', material: sg.mat === 'metal' ? 'metal' : 'wood' });
          this.cols.push(c);
          const def = st.defs[i];
          if (def?.colliders) def.colliders.length = 0; // stale handles of an earlier visit
          st.handle?.bindColliders?.(i, [c.handle]);
          if (st.silo >= 0) this.silos[st.silo].handle?.bindCollider(c.handle);
        } catch (err) {
          reportError('[farms] collider failed', err);
        }
      });
    }
    // troughs, machines, coops: solid little things
    const L = this.L;
    const box = (x: number, y: number, z: number, yaw: number, hx: number, hy: number, hz: number) => {
      _q.setFromAxisAngle(_up, yaw);
      const desc = RAPIER.ColliderDesc.cuboid(hx, hy, hz).setTranslation(x - o.x, y + hy, z - o.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setFriction(0.6).setCollisionGroups(groups(G.WORLD, G.ALL));
      try {
        const c = w.createCollider(desc);
        ctx.physics.tag(c, { kind: 'staticProp', material: 'metal' });
        this.cols.push(c);
      } catch {
        /* world gone */
      }
    };
    for (const t of L.troughs) box(t.x, this.gy, t.z, t.yaw, 1.6, 0.35, 0.55);
    for (const m of this.machines) {
      if (m.spawn) continue;
      const before = this.cols.length;
      if (m.kind === 'combine') box(m.x, this.gy, m.z, m.yaw, 1.6, 1.9, 4.0);
      else box(m.x, this.gy, m.z, m.yaw, 1.0, 1.3, 2.2);
      const c = this.cols[before];
      if (c && m.dh) m.dh.bindCollider(c.handle);
    }
  }

  private dropPhysics(): void {
    const ph = this.ctx.physics;
    for (const c of this.cols) {
      try {
        ph.removeCollider(c);
      } catch {
        /* world gone */
      }
    }
    this.cols.length = 0;
    this.physics = false;
  }

  get colliders(): number {
    return this.cols.length;
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  update(dt: number): void {
    // silo fuses
    for (const s of this.silos) {
      if (s.state === 1) {
        s.fuse -= dt;
        if (s.fuse <= 0) this.blowSilo(s);
      }
      if (s.roofFly) this.flyRoof(s, dt);
    }
    // field fire rings from the falling embers
    for (let k = this.rings.length - 1; k >= 0; k--) {
      const r = this.rings[k];
      r.t -= dt;
      if (r.t > 0) continue;
      this.rings.splice(k, 1);
      const o = this.ctx.origin.offset;
      this.host.fieldRing(r.x - o.x, r.z - o.z, this.gy);
    }
    // windmill: the head turns into the wind, the wheel spins with it
    if (this.detailed && this.mill && this.millCrownSet && this.ctx.quality.level !== 'low') {
      const intact = !this.mill.handle?.broken;
      const W = this.ctx.env?.wind;
      if (intact && W) {
        const want = Math.atan2(W.x, W.z) + Math.PI;
        let d = want - this.headYaw;
        d = Math.atan2(Math.sin(d), Math.cos(d));
        this.headYaw += d * Math.min(1, dt * 0.4);
        const ws = Math.sqrt(W.x * W.x + W.z * W.z);
        this.spin = (this.spin + dt * FARMS.mill.spin * Math.max(0.6, ws)) % (Math.PI * 2);
        this.writeMillCrown();
      }
    }
  }

  /** Floating origin: LOCAL caches (silo top frames, the windmill crown, flying roofs) move by −delta. */
  shift(dx: number, dz: number): void {
    for (const s of this.silos) {
      s.top.elements[12] -= dx;
      s.top.elements[14] -= dz;
      if (s.roofFly || s.roofDown) {
        s.rp.x -= dx;
        s.rp.z -= dz;
      }
    }
    this.millCrown.elements[12] -= dx;
    this.millCrown.elements[14] -= dz;
  }

  /** Back to the farm as built (farms reset): structures, silos, roofs. */
  restore(): void {
    for (const st of this.structs) {
      try {
        st.handle?.restore();
      } catch {
        /* collapse gone */
      }
    }
    for (const s of this.silos) {
      try {
        s.handle?.restore();
      } catch {
        /* damage gone */
      }
      this.resetSilo(s);
    }
    this.rings.length = 0;
    this.stats.silosBlown = 0;
    this.stats.sectionsDown = 0;
    this.broken = false;
    if (this.prepared) this.host.bales.reset(this.baleSet, this.L.bales, this.groundFn);
    this.host.fences.reset(this.fenceSet);
    for (const m of this.machines) {
      try {
        m.dh?.restore();
      } catch {
        /* gone */
      }
      this.unwreckMachine(m);
    }
  }

  /** Light the nearest-first silo (agent / god menu). */
  ignite(k = 0): boolean {
    const s = this.silos[Math.max(0, Math.min(this.silos.length - 1, k))];
    if (!s || s.state !== 0) return false;
    this.lightSilo(s, null, 0.8);
    return true;
  }

  /** Silos still standing. */
  get silosIntact(): number {
    let n = 0;
    for (const s of this.silos) if (s.state === 0) n++;
    return n;
  }

  /** LOCAL aim point of the next intact silo (or the barn). */
  aim(out: THREE.Vector3): THREE.Vector3 {
    const o = this.ctx.origin.offset;
    const s = this.silos.find((x) => x.state === 0);
    if (s) return out.set(s.ax - o.x, this.gy + 16, s.az - o.z);
    return out.set(this.L.barn.x - o.x, this.gy + 10, this.L.barn.z - o.z);
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** S03: sections of a farm building started to fall. */
    'farms.fall': { farm: string; part: 'barn' | 'house' | 'shed' | 'silo' | 'mill'; count: number };
    /** S03: a silo's grain dust blew (position LOCAL). */
    'farms.silo': { farm: string; silo: number; position: THREE.Vector3; chain: number };
  }
}
