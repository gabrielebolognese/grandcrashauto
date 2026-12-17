import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { libMaterial } from '../../core/materials';
import { len2 } from '../../core/math';
import type { GameContext } from '../../game/contracts';
import type { CharacterHandle } from '../characters/types';
import { GB } from './config';
import { Riders } from './Riders';
import { type SlabGeo, type SlabLotIn, SlabSampler, buildSlabGeometry, hideBuilding } from './SlabMesh';

export type SlabPhase = 'lift' | 'hold' | 'surf' | 'thrown' | 'settle' | 'plateau' | 'dead';

const NAME = 'heroGround';
const UP = new THREE.Vector3(0, 1, 0);
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _p = new THREE.Vector3();
const _h = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _s1 = new THREE.Vector3(1, 1, 1);
const _t = { x: 0, y: 0, z: 0 };
const _r = { x: 0, y: 0, z: 0, w: 1 };
const _tv = { x: 0, y: 0, z: 0 } as RAPIER_T.Vector;
const _tq = { x: 0, y: 0, z: 0, w: 1 } as RAPIER_T.Rotation;
/** Held / surfing: everything but the people (kinematic: only dynamics feel it). Thrown: not the PARKED cars riding it. */
const HOLD_GROUPS = groups(G.PROP, G.WORLD | G.PROP | G.PARKED | G.PLAYER | G.PLANE | G.DEBRIS);
const THROWN_GROUPS = groups(G.PROP, G.WORLD | G.PROP | G.PLAYER | G.PLANE | G.DEBRIS);
const STRATA_HEX = [0x5a3f2a, 0x8f6440, 0xb49870, 0x7c746c];

/**
 * T8-N04 · one torn-out piece of the world: the merged mesh (+ instanced trees), ONE Rapier body (kinematic while lifted /
 * held / surfed, dynamic once thrown) with a compound collider (a cylinder for the top + an inverted cone for the
 * underside + a box per building), the riders, and the ways it ends: boulders (impact / shatter) or a plateau (slam /
 * drop: a static streamed trimesh, a new ramp in the city). Pose P = the top centre (LOCAL), Q = its rotation.
 */
export class Slab {
  phase: SlabPhase = 'lift';
  readonly sm: SlabSampler;
  geo: SlabGeo | null = null;
  readonly group = new THREE.Group();
  mesh: THREE.Mesh | null = null;
  trees: THREE.InstancedMesh | null = null;
  readonly riders: Riders;
  body: RAPIER_T.RigidBody | null = null;
  /** Collider handle per building (-1 none) and the slab's own two. */
  private bCols: number[] = [];
  readonly P = new THREE.Vector3();
  readonly Q = new THREE.Quaternion();
  readonly prevP = new THREE.Vector3();
  readonly prevQ = new THREE.Quaternion();
  readonly v = new THREE.Vector3();
  readonly w = new THREE.Vector3();
  /** Real mass (kg, uncapped) for impact energies. */
  massKg = 0;
  /** Phase clock (game s) and age since the throw. */
  t = 0;
  /** Underside pour left (s). */
  pour = 0;
  /** Buildings queued to break off (indices) + the timer. */
  private breakQ: number[] = [];
  private breakT = 0;
  lastSpeed = 0;
  /** A city / town (flat zone): no terrain cut, pipes, gas. */
  flatZone = false;
  /** Dominant top colour (boulder tint). */
  topHex = 0x6fa553;
  /** Plateau: its streamed collider entry id, people kept standing on it. */
  plateauCol = 0;
  people: CharacterHandle[] = [];
  /** Lots taken (D02 restore brings them back by itself; kept for the status). */
  lots = 0;
  treesN = 0;
  /** Charge-time spin: 'discus' | 'tumble'. */
  spin = 'discus';
  /** Pit centre (LOCAL, the old ground at the centre). */
  readonly pit = new THREE.Vector3();
  readonly id: number;
  private static nextId = 1;

  constructor(private ctx: GameContext, cx: number, cz: number, readonly r: number, readonly phone: boolean) {
    this.id = Slab.nextId++;
    this.sm = new SlabSampler(ctx, cx, cz, r, phone);
    this.riders = new Riders(ctx, phone);
    this.pit.set(cx, this.sm.y0, cz);
    this.P.copy(this.pit);
    this.prevP.copy(this.P);
    this.group.name = 'heroGround-slab';
    this.group.userData.owner = NAME;
  }

  // ───────────────────────────── shape queries (slab-local) ─────────────────────────────
  /** Rim radius at a slab-local direction. */
  rimAt(lx: number, lz: number): number {
    const NS = this.sm.NS;
    let a = Math.atan2(lx, lz);
    if (a < 0) a += Math.PI * 2;
    const s = Math.round((a / (Math.PI * 2)) * NS) % NS;
    return this.sm.rim[s];
  }
  /** Top height (slab-local) at a slab-local point (nearest grid sample). */
  readonly topAt = (lx: number, lz: number): number => {
    const { NR, NS } = this.sm;
    const d = len2(lx, lz);
    let a = Math.atan2(lx, lz);
    if (a < 0) a += Math.PI * 2;
    const s = Math.round((a / (Math.PI * 2)) * NS) % NS;
    const i = Math.max(0, Math.min(NR, Math.round((d / Math.max(1, this.sm.rim[s])) * NR)));
    return (i === 0 ? this.sm.h[0] : this.sm.h[1 + (i - 1) * NS + s]) + 0.04;
  };
  readonly rimFn = (lx: number, lz: number): number => this.rimAt(lx, lz);
  /** Lowest point below the top centre (negative, m). */
  get minY(): number {
    return this.geo ? this.geo.minY : -GB.coreDepth * this.r;
  }
  get maxY(): number {
    return this.geo ? this.geo.maxY : 0;
  }

  // ───────────────────────────── build ─────────────────────────────
  /** The sampler is done: build the mesh, the trees and the kinematic body. */
  build(lots: SlabLotIn[], treeGeo: THREE.BufferGeometry, nTrees: number, flatZone: boolean): void {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    this.flatZone = flatZone;
    this.lots = lots.length;
    const geo = buildSlabGeometry(this.sm, lots, this.pit.x + off.x, this.pit.z + off.z);
    this.geo = geo;
    // dominant top colour: the centre sample
    this.topHex = this.sm.c[0];
    const mesh = new THREE.Mesh(geo.geometry, libMaterial('vc.flat'));
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.name = 'heroGround-slab-mesh';
    mesh.userData.owner = NAME;
    this.mesh = mesh;
    this.group.add(mesh);
    // trees on grass, away from the buildings
    const n = Math.min(40, nTrees);
    if (n > 0) {
      const tm = new THREE.InstancedMesh(treeGeo, libMaterial('vc.flat'), n);
      tm.name = 'heroGround-slab-trees';
      tm.userData.owner = NAME;
      tm.castShadow = true;
      let k = 0;
      for (let tries = 0; tries < n * 6 && k < n; tries++) {
        const a = Math.random() * Math.PI * 2, d = Math.sqrt(Math.random()) * 0.88;
        const lx = Math.sin(a) * d * this.rimAt(Math.sin(a), Math.cos(a)), lz = Math.cos(a) * d * this.rimAt(Math.sin(a), Math.cos(a));
        let blocked = false;
        for (const b of geo.buildings) if (len2(lx - b.x, lz - b.z) < b.rad + 3) blocked = true;
        if (blocked) continue;
        const s = 0.8 + Math.random() * 0.7;
        _m.compose(_p.set(lx, this.topAt(lx, lz) - 0.2, lz), _q.setFromAxisAngle(UP, Math.random() * 6.28), _h.set(s, s * (0.9 + Math.random() * 0.4), s));
        tm.setMatrixAt(k++, _m);
      }
      tm.count = k;
      tm.instanceMatrix.needsUpdate = true;
      tm.computeBoundingSphere();
      this.trees = tm;
      this.treesN = k;
      this.group.add(tm);
    }
    this.group.position.copy(this.P);
    this.group.quaternion.copy(this.Q);
    ctx.engine.scene.add(this.group);
    // mass: 2 000 kg/m³ × the wedge's volume (cylinder top + cone underside), capped for Rapier
    const r = this.r;
    const hh1 = (GB.rimDepth * r) / 2;
    const hh2 = ((GB.coreDepth - GB.rimDepth) * r) / 2;
    const vol = Math.PI * r * r * (2 * hh1) + (Math.PI * r * r * (2 * hh2)) / 3;
    this.massKg = vol * GB.density;
    const mass = Math.min(GB.massCap, this.massKg);
    const dens = mass / Math.max(1, vol);
    const world = ctx.physics.world;
    if (!world) return;
    try {
      const bd = RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(this.P.x, this.P.y, this.P.z);
      const body = world.createRigidBody(bd);
      this.body = body;
      const top = RAPIER.ColliderDesc.cylinder(hh1, r * 0.96).setTranslation(0, -hh1 + 0.3, 0).setDensity(dens).setCollisionGroups(HOLD_GROUPS).setFriction(0.9);
      ctx.physics.tag(world.createCollider(top, body), { kind: 'misc', material: 'rock' });
      // inverted cone (apex down) under it
      const cone = RAPIER.ColliderDesc.cone(hh2, r * 0.92).setRotation({ x: 1, y: 0, z: 0, w: 0 }).setTranslation(0, -2 * hh1 - hh2 + 0.3, 0).setDensity(dens).setCollisionGroups(HOLD_GROUPS);
      ctx.physics.tag(world.createCollider(cone, body), { kind: 'misc', material: 'rock' });
      for (const b of geo.buildings) {
        // one box per building (its footprint and height): planes and cars hit the towers riding it
        const s0 = b.secs[0];
        if (!s0 || b.top < 3) {
          this.bCols.push(-1);
          continue;
        }
        const hw = Math.max(1, b.rad * 0.7);
        const cd = RAPIER.ColliderDesc.cuboid(hw, b.top / 2, hw).setTranslation(b.x, b.top / 2, b.z).setDensity(20).setCollisionGroups(HOLD_GROUPS);
        const c = world.createCollider(cd, body);
        ctx.physics.tag(c, { kind: 'building', material: 'concrete' });
        this.bCols.push(c.handle);
      }
    } catch {
      this.body = null;
    }
  }

  private colliders(fn: (c: RAPIER_T.Collider) => void): void {
    const b = this.body;
    if (!b) return;
    const n = b.numColliders();
    for (let i = 0; i < n; i++) fn(b.collider(i));
  }

  // ───────────────────────────── motion ─────────────────────────────
  /** Kinematic step target (lift / hold / surf / settle): P, Q this step; v, w for the riders and impacts. */
  moveTo(P: THREE.Vector3, Q: THREE.Quaternion, dt: number): void {
    this.prevP.copy(this.P);
    this.prevQ.copy(this.Q);
    if (dt > 0) {
      this.v.copy(P).sub(this.P).divideScalar(dt);
      // angular velocity from the quaternion change (small angles)
      _q.copy(this.Q).invert().premultiply(Q);
      if (_q.w < 0) _q.set(-_q.x, -_q.y, -_q.z, -_q.w);
      this.w.set(_q.x, _q.y, _q.z).multiplyScalar(2 / dt);
    }
    this.P.copy(P);
    this.Q.copy(Q);
    const b = this.body;
    if (b) {
      _t.x = P.x;
      _t.y = P.y;
      _t.z = P.z;
      _r.x = Q.x;
      _r.y = Q.y;
      _r.z = Q.z;
      _r.w = Q.w;
      try {
        b.setNextKinematicTranslation(_t);
        b.setNextKinematicRotation(_r);
      } catch {
        this.body = null;
      }
    }
  }

  /** Thrown: read the dynamic body (the last physics step) into P / Q / v / w. False = the body is gone. */
  readBody(): boolean {
    const b = this.body;
    if (!b) return false;
    try {
      this.prevP.copy(this.P);
      this.prevQ.copy(this.Q);
      const t = b.translation(_tv);
      const q = b.rotation(_tq);
      this.P.set(t.x, t.y, t.z);
      this.Q.set(q.x, q.y, q.z, q.w);
      const lv = b.linvel(_tv);
      this.v.set(lv.x, lv.y, lv.z);
      const av = b.angvel(_tv);
      this.w.set(av.x, av.y, av.z);
      return true;
    } catch {
      this.body = null;
      return false;
    }
  }

  /** Becomes ONE dynamic rigid body (the throw). */
  toDynamic(v: THREE.Vector3, w: THREE.Vector3): void {
    const b = this.body;
    if (!b) return;
    try {
      b.setBodyType(RAPIER.RigidBodyType.Dynamic, true);
      this.colliders((c) => c.setCollisionGroups(THROWN_GROUPS));
      b.enableCcd(true);
      b.setLinvel({ x: v.x, y: v.y, z: v.z }, true);
      b.setAngvel({ x: w.x, y: w.y, z: w.z }, true);
      b.setLinearDamping(0.02);
      b.setAngularDamping(0.05);
      this.ctx.physicsBudget?.track(b, { owner: NAME, priority: Infinity });
    } catch {
      /* body gone */
    }
    this.v.copy(v);
    this.w.copy(w);
    this.lastSpeed = v.length();
  }

  /** Back to a kinematic body (surfing on a thrown slab, settling). */
  toKinematic(): void {
    const b = this.body;
    if (!b) return;
    try {
      b.setBodyType(RAPIER.RigidBodyType.KinematicPositionBased, true);
      this.colliders((c) => c.setCollisionGroups(HOLD_GROUPS));
    } catch {
      /* gone */
    }
  }

  /** Per frame: the interpolated pose to the group + the people riding. */
  render(alpha: number): void {
    const a = Math.max(0, Math.min(1, alpha));
    this.group.position.lerpVectors(this.prevP, this.P, a);
    this.group.quaternion.slerpQuaternions(this.prevQ, this.Q, a);
    this.riders.render(this.group.position, this.group.quaternion);
  }

  /** Fixed step: riders follow (slipping when `slip`), buildings queued to break off go one by one. */
  stepRiders(dt: number, slip: boolean): void {
    this.riders.carry(this.P, this.Q, this.v, this.w, dt, slip);
    if (this.breakQ.length) {
      this.breakT -= dt;
      if (this.breakT <= 0) {
        this.breakT = 0.18 + Math.random() * 0.2;
        this.breakOff(this.breakQ.shift()!, 6);
      }
    }
  }

  /** Every building still on it breaks off (staggered: three separate impacts, not one). */
  queueBreakAll(): void {
    const g = this.geo;
    if (!g) return;
    for (let i = 0; i < g.buildings.length; i++) if (!g.buildings[i].gone && !this.breakQ.includes(i)) this.breakQ.push(i);
  }

  get standing(): number {
    let n = 0;
    if (this.geo) for (const b of this.geo.buildings) if (!b.gone) n++;
    return n;
  }

  /** One building leaves the slab: its range collapses, its collider goes, its floors fly on as facade debris. */
  breakOff(i: number, kick: number): void {
    const g = this.geo;
    const b = g?.buildings[i];
    if (!g || !b || b.gone) return;
    b.gone = true;
    hideBuilding(g.geometry, b);
    const world = this.ctx.physics.world;
    const ch = this.bCols[i];
    if (world && ch !== undefined && ch >= 0) {
      const c = world.getCollider(ch);
      if (c) this.ctx.physics.removeCollider(c);
      this.bCols[i] = -1;
    }
    const D = this.ctx.damage?.debris;
    if (!D) return;
    const phone = this.phone;
    for (const s of b.secs) {
      const k = Math.max(1, Math.min(phone ? 3 : 6, Math.round(s.h / 14)));
      const ph = s.h / k;
      for (let j = 0; j < k; j++) {
        // slab-local piece centre → LOCAL world
        _p.set(s.x, s.y + ph * (j + 0.5), s.z).applyQuaternion(this.Q).add(this.P);
        _h.copy(_p).sub(this.P);
        _w.copy(this.w).cross(_h).add(this.v);
        const d = len2(_h.x, _h.z);
        if (d > 0.5) {
          _w.x += (_h.x / d) * kick * (0.5 + Math.random());
          _w.z += (_h.z / d) * kick * (0.5 + Math.random());
        }
        _w.y += kick * 0.3 * Math.random();
        _q.setFromAxisAngle(UP, s.yaw).premultiply(this.Q);
        try {
          D.spawn({
            position: _p.clone(),
            quaternion: _q.clone(),
            half: new THREE.Vector3(s.w / 2, ph / 2, s.d / 2),
            look: 'concrete',
            color: s.color,
            velocity: _w.clone(),
            angular: new THREE.Vector3((Math.random() - 0.5) * 1.5, (Math.random() - 0.5) * 1.5, (Math.random() - 0.5) * 1.5),
            mass: Math.min(8e4, s.w * s.d * ph * 120),
            life: 45,
            settle: 'rubble',
            facade: {
              style: s.style, seed: s.seed, floorH: s.floorH, baseOff: s.baseOff + ph * j, groundH: j === 0 ? s.groundH : 0, lit: s.lit,
              color: s.color, accent: s.accent, parent: new THREE.Vector3(s.w, s.h, s.d), offset: new THREE.Vector3(0, ph * j, 0),
            },
          });
        } catch {
          /* pool */
        }
      }
    }
    this.ctx.events.emit('heroGround.event', { kind: 'breakOff', position: _p.copy(this.P).add(_h.set(b.x, b.top * 0.5, b.z).applyQuaternion(this.Q)), r: b.rad });
  }

  // ───────────────────────────── endings ─────────────────────────────
  /**
   * The slab breaks into boulders: `dir` null = an impact (outward burst), else a shatter (a rock rain along dir at
   * `speed`). Returns the boulders spawned. Riders thrown, buildings fly as facade chunks, mesh + body gone.
   */
  shatter(dir: THREE.Vector3 | null, speed: number, onBoulder: ((pos: THREE.Vector3, vel: THREE.Vector3, size: number) => void) | null): number {
    const ctx = this.ctx;
    const g = this.geo;
    // buildings first (they ride the burst)
    if (g) for (let i = 0; i < g.buildings.length; i++) this.breakOff(i, dir ? speed * 0.4 : 9);
    this.breakQ.length = 0;
    // riders
    this.riders.releaseAll(this.P, this.Q, this.v, this.w, dir ? 4 : 9, dir ? 3 : 7);
    // boulders
    let n = Math.round(Math.max(GB.bouldersMin, Math.min(GB.bouldersMax, this.r / 3.2)));
    if (this.phone) n = Math.max(8, Math.round(n * 0.5));
    const D = ctx.damage?.debris;
    let made = 0;
    const size = this.r / Math.sqrt(n);
    for (let i = 0; i < n && D; i++) {
      const a = Math.random() * Math.PI * 2;
      const u = Math.sqrt(Math.random()) * 0.85;
      const rim = this.rimAt(Math.sin(a), Math.cos(a));
      const lx = Math.sin(a) * u * rim, lz = Math.cos(a) * u * rim;
      const top = this.topAt(lx, lz);
      const depth = (GB.rimDepth + (GB.coreDepth - GB.rimDepth) * (1 - u * u)) * this.r;
      const f = Math.random();
      const ly = top - f * depth * 0.85;
      _p.set(lx, ly, lz).applyQuaternion(this.Q).add(this.P);
      _h.copy(_p).sub(this.P);
      _w.copy(this.w).cross(_h).add(this.v);
      if (dir) {
        _w.multiplyScalar(0.5);
        _w.addScaledVector(dir, speed * (0.75 + Math.random() * 0.5));
        _w.x += (Math.random() - 0.5) * speed * 0.45;
        _w.z += (Math.random() - 0.5) * speed * 0.45;
        _w.y += 4 + Math.random() * 6;
      } else {
        _w.multiplyScalar(0.35);
        const d = len2(_h.x, _h.z);
        const out = 6 + Math.random() * 14;
        if (d > 0.5) {
          _w.x += (_h.x / d) * out;
          _w.z += (_h.z / d) * out;
        }
        _w.y += 5 + Math.random() * 10;
      }
      const s = size * (0.3 + Math.random() * 0.35);
      const hx = s * (0.7 + Math.random() * 0.6), hy = s * (0.5 + Math.random() * 0.5), hz = s * (0.7 + Math.random() * 0.6);
      const topPiece = f < 0.22;
      try {
        const id = D.spawn({
          position: _p.clone(),
          half: new THREE.Vector3(hx, hy, hz),
          shape: Math.random() < 0.5 ? 'wedge' : 'box',
          look: topPiece ? 'dirt' : 'stone',
          color: topPiece ? this.topHex : STRATA_HEX[Math.min(3, Math.floor(f * 4))],
          velocity: _w.clone(),
          angular: new THREE.Vector3((Math.random() - 0.5) * 3, (Math.random() - 0.5) * 3, (Math.random() - 0.5) * 3),
          mass: Math.min(6e4, hx * hy * hz * 8 * 1400),
          life: 40,
          settle: 'rubble',
        });
        if (id >= 0) made++;
      } catch {
        /* pool */
      }
      if (onBoulder && i % 2 === 0) onBoulder(_p, _w, s);
    }
    // a dust burst where it broke
    try {
      ctx.fx.dust(_p.copy(this.P), 2, this.topHex);
      ctx.fx.dirtFall?.(this.P, this.v, this.phone ? 20 : 50, Math.max(0.4, this.r * 0.012), 0x6a4a30);
    } catch {
      /* fx */
    }
    this.removeVisual();
    this.phase = 'dead';
    return made;
  }

  /** Slam / drop finished: a static plateau (streamed trimesh + building boxes), riders settle on it. */
  toPlateau(): void {
    const ctx = this.ctx;
    const g = this.geo;
    this.riders.carry(this.P, this.Q, this.v.set(0, 0, 0), this.w.set(0, 0, 0), 0, false);
    this.removeBody();
    this.people = this.riders.settle();
    this.prevP.copy(this.P);
    this.prevQ.copy(this.Q);
    this.render(1);
    this.phase = 'plateau';
    if (!g || !ctx.colliders) return;
    const off = ctx.origin.offset;
    const ax = this.P.x + off.x, az = this.P.z + off.z, ay = this.P.y;
    const q = this.Q.clone();
    const r = this.r;
    const pos = g.geometry.getAttribute('position') as THREE.BufferAttribute;
    const idx = g.geometry.getIndex();
    if (!idx) return;
    const nIdx = g.slabIdx;
    let maxV = 0;
    for (let i = 0; i < nIdx; i++) maxV = Math.max(maxV, idx.getX(i));
    const nV = maxV + 1;
    const src = pos.array as Float32Array;
    const indices = new Uint32Array(nIdx);
    for (let i = 0; i < nIdx; i++) indices[i] = idx.getX(i);
    const blds = g.buildings.filter((b) => !b.gone && b.top >= 3).map((b) => ({ x: b.x, z: b.z, top: b.top, hw: Math.max(1, b.rad * 0.7) }));
    const top = ay + this.maxY + 2;
    this.plateauCol = ctx.colliders.addStatic(NAME, { minX: ax - r, minY: ay + this.minY - 2, minZ: az - r, maxX: ax + r, maxY: top, maxZ: az + r }, () => {
      const world = ctx.physics.world;
      if (!world) return [];
      const o = ctx.origin.offset;
      const px = ax - o.x, pz = az - o.z;
      const verts = new Float32Array(nV * 3);
      for (let i = 0; i < nV; i++) {
        _p.set(src[i * 3], src[i * 3 + 1], src[i * 3 + 2]).applyQuaternion(q);
        verts[i * 3] = _p.x + px;
        verts[i * 3 + 1] = _p.y + ay;
        verts[i * 3 + 2] = _p.z + pz;
      }
      const out: RAPIER_T.Collider[] = [];
      try {
        const c = world.createCollider(RAPIER.ColliderDesc.trimesh(verts, indices).setCollisionGroups(groups(G.WORLD, G.ALL)).setFriction(0.9));
        ctx.physics.tag(c, { kind: 'ground', material: 'dirt' });
        out.push(c);
        for (const b of blds) {
          _p.set(b.x, b.top / 2, b.z).applyQuaternion(q);
          const cd = RAPIER.ColliderDesc.cuboid(b.hw, b.top / 2, b.hw).setTranslation(_p.x + px, _p.y + ay, _p.z + pz).setRotation({ x: q.x, y: q.y, z: q.z, w: q.w }).setCollisionGroups(groups(G.WORLD, G.ALL));
          const bc = world.createCollider(cd);
          ctx.physics.tag(bc, { kind: 'building', material: 'concrete' });
          out.push(bc);
        }
      } catch {
        /* rapier */
      }
      return out;
    });
  }

  private removeBody(): void {
    const b = this.body;
    this.body = null;
    if (!b) return;
    try {
      this.ctx.physicsBudget?.untrack(b);
    } catch {
      /* budget */
    }
    try {
      this.ctx.physics.removeBody(b);
    } catch {
      /* gone */
    }
  }

  private removeVisual(): void {
    this.removeBody();
    this.group.removeFromParent();
    this.mesh?.geometry.dispose();
    this.mesh = null;
    if (this.trees) {
      this.trees.dispose();
      this.trees = null;
    }
  }

  /** Gone for good (clear / restore / cap): riders dropped, plateau collider and people removed. */
  dispose(): void {
    this.riders.clear(false);
    this.removeVisual();
    if (this.plateauCol > 0) {
      this.ctx.colliders?.remove(this.plateauCol);
      this.plateauCol = 0;
    }
    for (const h of this.people) h.dispose();
    this.people = [];
    this.phase = 'dead';
  }

  /** Origin shift: our cached LOCAL state (the body, the group, the riders' bodies move with core). */
  shift(dx: number, dz: number): void {
    this.P.x -= dx;
    this.P.z -= dz;
    this.prevP.x -= dx;
    this.prevP.z -= dz;
    this.pit.x -= dx;
    this.pit.z -= dz;
  }

  /** The slab's up axis (world) → out. */
  upOf(out: THREE.Vector3): THREE.Vector3 {
    return out.copy(UP).applyQuaternion(this.Q);
  }
  /** World point of a slab-local one → out. */
  toWorld(lx: number, ly: number, lz: number, out: THREE.Vector3): THREE.Vector3 {
    return out.set(lx, ly, lz).applyQuaternion(this.Q).add(this.P);
  }
  /** Quaternion helper: yaw × pitch × roll (rad) → out. */
  static yawPitchRoll(yaw: number, pitch: number, roll: number, out: THREE.Quaternion): THREE.Quaternion {
    out.setFromAxisAngle(UP, yaw);
    _q2.setFromAxisAngle(_v.set(1, 0, 0), pitch);
    out.multiply(_q2);
    _q2.setFromAxisAngle(_v.set(0, 0, 1), roll);
    return out.multiply(_q2);
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** T8-N04 Groundbreaker beats (LOCAL position, slab radius r): F11 / F14 / the director can react. */
    'heroGround.event': { kind: 'tear' | 'lift' | 'throw' | 'breakOff' | 'impact' | 'shatter' | 'slam' | 'drop' | 'surf' | 'water'; position: THREE.Vector3; r: number };
  }
}
