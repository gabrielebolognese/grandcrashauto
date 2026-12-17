import * as THREE from 'three';
import { leakWatch } from '../../core/leakWatch';
import RAPIER from '@dimforge/rapier3d-compat';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { G, groups } from '../../core/Physics';
import { libMaterial } from '../../core/materials';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import type { FleetVehicleHandle } from '../fleet/types';
import { POLICE } from './config';
import { streamingQuiet } from './ground';
import { RoadFollower, walkAhead } from './nav';
import type { PlayerInfo, Unit, Units, UnitKind } from './Units';

/**
 * R06 · roadblocks: 3–4 units parked across the road at 35°, a row of striped sawhorse barriers in front and a taper of
 * cones before them, 300–600 m ahead on your route (the straightest road on from yours), every 45 s at heat ≥ 3.
 * Made to be smashed: barriers (18 kg) and cones (3.5 kg) are light dynamic bodies (created once you are within
 * 380 m: the ground colliders stream within 450 m; before that the instances stand at their rest pose), the cars are
 * physical fleet units with full damage. Drawn by 2 InstancedMeshes (barriers, cones) for every roadblock at once.
 * Rest poses are ABSOLUTE; bodies are LOCAL (core shifts them), the meshes are `noOriginShift` (matrices rewritten).
 */

interface Prop {
  kind: 0 | 1; // 0 barrier, 1 cone
  ax: number;
  ay: number;
  az: number;
  yaw: number;
  body: RAPIER.RigidBody | null;
  slot: number;
}

interface Block {
  id: number;
  cx: number;
  cy: number;
  cz: number;
  /** Travel tangent (the way you drive into it). */
  tx: number;
  tz: number;
  props: Prop[];
  cars: Unit[];
  /** Heat 5: parked buses broadside behind the cars (plain fleet vehicles). */
  buses: FleetVehicleHandle[];
  t: number;
  live: boolean;
  smashed: boolean;
  done: boolean;
  doneT: number;
}

const BARRIER_CAP = 64;
const CONE_CAP = 128;
const _m = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3(1, 1, 1);
const _Y = new THREE.Vector3(0, 1, 0);
const _t = new THREE.Vector3();
const _rq = new THREE.Quaternion();
const _bv = { x: 0, y: 0, z: 0 };
const _bq = { x: 0, y: 0, z: 0, w: 1 };
const _pt = { x: 0, y: 0, z: 0, tx: 0, tz: 0 };
const ZERO = new THREE.Matrix4().makeScale(0, 0, 0);

function colored(g: THREE.BufferGeometry, hex: number): THREE.BufferGeometry {
  const n = g.index ? g.toNonIndexed() : g;
  if (n !== g) g.dispose();
  const c = new THREE.Color(hex);
  const cnt = n.getAttribute('position').count;
  const a = new Float32Array(cnt * 3);
  for (let i = 0; i < cnt; i++) {
    a[i * 3] = c.r;
    a[i * 3 + 1] = c.g;
    a[i * 3 + 2] = c.b;
  }
  n.setAttribute('color', new THREE.BufferAttribute(a, 3));
  if (!n.getAttribute('uv')) n.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(cnt * 2), 2));
  return n;
}

function box(w: number, h: number, d: number, x: number, y: number, z: number, hex: number, rz = 0): THREE.BufferGeometry {
  const g = new THREE.BoxGeometry(w, h, d);
  if (rz) g.rotateZ(rz);
  g.translate(x, y, z);
  return colored(g, hex);
}

/** Striped sawhorse: 2.2 m board (red / white), A-frame legs, an amber blinker on top. Origin on the ground. */
function barrierGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const n = 7;
  const w = 2.2 / n;
  for (let i = 0; i < n; i++) parts.push(box(w, 0.3, 0.07, -1.1 + w * (i + 0.5), 0.92, 0, i % 2 ? 0xf4f2ee : 0xe8413c));
  for (let i = 0; i < n; i++) parts.push(box(w, 0.16, 0.06, -1.1 + w * (i + 0.5), 0.5, 0, i % 2 ? 0xe8413c : 0xf4f2ee));
  for (const sx of [-0.85, 0.85]) {
    parts.push(box(0.07, 1.08, 0.07, sx, 0.52, 0.2, 0x8b8d93, 0));
    parts.push(box(0.07, 1.08, 0.07, sx, 0.52, -0.2, 0x8b8d93, 0));
    parts.push(box(0.08, 0.06, 0.62, sx, 0.03, 0, 0x3d3f45));
  }
  parts.push(box(0.16, 0.14, 0.09, 0.85, 1.14, 0, 0xffb02e));
  const g = mergeGeometries(parts, false)!;
  for (const p of parts) p.dispose();
  return g;
}

/** Traffic cone: orange with a white band on a dark base. */
function coneGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const low = new THREE.CylinderGeometry(0.11, 0.2, 0.36, 10, 1, true);
  low.translate(0, 0.22, 0);
  parts.push(colored(low, 0xff6a1f));
  const band = new THREE.CylinderGeometry(0.08, 0.11, 0.14, 10, 1, true);
  band.translate(0, 0.47, 0);
  parts.push(colored(band, 0xf4f2ee));
  const top = new THREE.ConeGeometry(0.08, 0.18, 10);
  top.translate(0, 0.63, 0);
  parts.push(colored(top, 0xff6a1f));
  parts.push(box(0.42, 0.04, 0.42, 0, 0.02, 0, 0x2a2a2e));
  const g = mergeGeometries(parts, false)!;
  for (const p of parts) p.dispose();
  return g;
}

export class Roadblocks {
  readonly blocks: Block[] = [];
  private barriers: THREE.InstancedMesh | null = null;
  private cones: THREE.InstancedMesh | null = null;
  private freeB: number[] = [];
  private freeC: number[] = [];
  private nextId = 1;
  private timer = 8;
  private dirty = true;
  private walker = new RoadFollower();
  private slowT = 0;
  private offs: (() => void)[] = [];
  smashedTotal = 0;
  /** Heat bonus hook (PoliceSystem). */
  onSmash: (() => void) | null = null;

  constructor(
    private ctx: GameContext,
    private P: PlayerInfo,
    private squad: Units,
  ) {}

  init(): void {
    const ctx = this.ctx;
    const mat = libMaterial('vc.flat', ctx);
    const mk = (geo: THREE.BufferGeometry, cap: number, name: string): THREE.InstancedMesh => {
      const m = new THREE.InstancedMesh(geo, mat, cap);
      m.name = name;
      m.count = cap;
      for (let i = 0; i < cap; i++) m.setMatrixAt(i, ZERO);
      m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      m.frustumCulled = false;
      m.castShadow = true;
      m.receiveShadow = false;
      m.visible = false;
      m.userData.noOriginShift = true;
      m.userData.owner = 'police';
      ctx.engine.scene.add(m);
      return m;
    };
    this.barriers = mk(barrierGeometry(), BARRIER_CAP, 'police-barriers');
    this.cones = mk(coneGeometry(), CONE_CAP, 'police-cones');
    for (let i = BARRIER_CAP - 1; i >= 0; i--) this.freeB.push(i);
    for (let i = CONE_CAP - 1; i >= 0; i--) this.freeC.push(i);
    warmMaterials(ctx, [{ material: mat, instanced: true, shadow: true }]);
    this.offs.push(
      ctx.events.on('originShift', () => (this.dirty = true)),
      ctx.events.on('physicsBudget.cleanup', () => this.clear()),
    );
  }

  get count(): number {
    let n = 0;
    for (const b of this.blocks) if (!b.done) n++;
    return n;
  }

  // ─────────────────────────────── placing ───────────────────────────────
  /** On your route `ahead` m on (default by speed, 300–600). */
  ahead(ahead?: number): string {
    const ctx = this.ctx;
    const net = this.squad.net;
    if (!net) return 'error: no road network here';
    const off = ctx.origin.offset;
    const P = this.P;
    const px = P.pos.x + off.x, pz = P.pos.z + off.z;
    const R = POLICE.roadblock;
    const w = this.walker;
    if (!w.attach(net, px, pz, px + P.fwd.x * 200, pz + P.fwd.z * 200, 40)) return 'error: not on a road';
    const dist = ahead ?? Math.max(R.min, Math.min(R.max, R.min + P.speed * 6));
    if (!walkAhead(net, w, dist)) return 'error: the road ends before that';
    w.pointAhead(net, 0, 0, _pt);
    const r = w.road!;
    const hw = r.lat0 + Math.max(r.nF, r.nB) * r.laneW;
    return this.place(_pt.x, _pt.y, _pt.z, _pt.tx, _pt.tz, hw, Math.round(dist));
  }

  /** At a LOCAL point, facing you (Spawn menu). Snaps to the nearest road within 40 m. */
  at(p: THREE.Vector3): string {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    const net = this.squad.net;
    let tx = p.x - this.P.pos.x, tz = p.z - this.P.pos.z;
    let l = Math.sqrt(tx * tx + tz * tz);
    if (l < 5) {
      tx = this.P.fwd.x;
      tz = this.P.fwd.z;
      l = 1;
    }
    tx /= l;
    tz /= l;
    let x = p.x + off.x, z = p.z + off.z, y = p.y, hw = 7;
    const w = this.walker;
    if (net && w.attach(net, x, z, x + tx * 100, z + tz * 100, 40)) {
      w.pointAhead(net, 0, 0, _pt);
      x = _pt.x;
      y = _pt.y;
      z = _pt.z;
      tx = _pt.tx;
      tz = _pt.tz;
      const r = w.road!;
      hw = r.lat0 + Math.max(r.nF, r.nB) * r.laneW;
    }
    return this.place(x, y, z, tx, tz, hw, Math.round(l));
  }

  private place(x: number, y: number, z: number, tx: number, tz: number, hw: number, d: number): string {
    for (const b of this.blocks) {
      const dx = b.cx - x, dz = b.cz - z;
      if (!b.done && dx * dx + dz * dz < 140 * 140) return 'error: a roadblock is already there';
    }
    const R = POLICE.roadblock;
    const rx = -tz, rz = tx; // right of travel
    const yawT = Math.atan2(tx, tz);
    const b: Block = { id: this.nextId++, cx: x, cy: y, cz: z, tx, tz, props: [], cars: [], buses: [], t: 0, live: false, smashed: false, done: false, doneT: 0 };
    hw = Math.max(4.5, Math.min(hw, 14));
    // cars across the road, 35° off square, alternating
    const nCars = Math.max(2, Math.min(4, hw > 9 ? R.cars + 1 : R.cars));
    const level = this.ctx.features.police?.heat ?? 3;
    for (let i = 0; i < nCars; i++) {
      const l = -hw * 0.72 + (i * (hw * 1.44)) / (nCars - 1);
      const kind: UnitKind = level >= 4 && i === 1 ? 'swat' : i % 2 ? 'suv' : 'cruiser';
      const yaw = yawT + (i % 2 ? 1 : -1) * (Math.PI / 2 - 0.61);
      const u = this.squad.spawn(kind, 'block', { x: x + rx * l, y, z: z + rz * l, yaw, nav: null }, 0);
      if (u) b.cars.push(u);
    }
    // heat 5: a barricade of parked buses broadside 10 m behind the cars
    if (level >= 5 && this.ctx.fleet) {
      for (const sgn of [-1, 1]) {
        _p.set(x + tx * 10 + rx * sgn * hw * 0.42 - this.ctx.origin.offset.x, y + 0.3, z + tz * 10 + rz * sgn * hw * 0.42 - this.ctx.origin.offset.z);
        const h = this.ctx.fleet.spawn('bus', { position: _p, yaw: yawT + Math.PI / 2 + (Math.random() - 0.5) * 0.2 }, { ai: 'parked' });
        if (h) b.buses.push(h);
      }
    }
    // barriers 8 m in front of the cars, across the road
    const nB = R.barriers;
    for (let i = 0; i < nB; i++) {
      const slot = this.freeB.pop();
      if (slot === undefined) break;
      const l = -hw * 0.85 + (i * (hw * 1.7)) / Math.max(1, nB - 1);
      b.props.push({ kind: 0, ax: x - tx * 8 + rx * l, ay: y, az: z - tz * 8 + rz * l, yaw: yawT + (Math.random() - 0.5) * 0.12, body: null, slot });
    }
    // a taper of cones from both shoulders inward, 16–32 m before
    const nC = R.cones;
    const half = Math.ceil(nC / 2);
    for (let i = 0; i < nC; i++) {
      const slot = this.freeC.pop();
      if (slot === undefined) break;
      const side = i < half ? 1 : -1;
      const k = (i % half) / Math.max(1, half - 1);
      const l = side * hw * (0.95 - 0.5 * k);
      const a = -32 + 16 * k;
      b.props.push({ kind: 1, ax: x + tx * a + rx * l, ay: y, az: z + tz * a + rz * l, yaw: Math.random() * 6, body: null, slot });
    }
    this.blocks.push(leakWatch.track(b, 'police.roadblock'));
    this.dirty = true;
    this.ctx.events.emit('toast', { text: '🚧 Roadblock ahead!' });
    return `roadblock ${d} m ahead: ${b.cars.length} units, ${nB} barriers, ${nC} cones`;
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  update(dt: number, heat: number): void {
    const ctx = this.ctx;
    // the auto roadblock at heat ≥ 3
    if (heat >= 3 && !this.P.flying) {
      if (!streamingQuiet(ctx)) this.timer -= dt; // an arrival streams: no road walk / spawns into cold cells
      if (this.timer <= 0) {
        this.timer = POLICE.roadblock.every;
        if (this.count < 2) this.ahead();
      }
    } else this.timer = Math.max(this.timer, 8);
    if (this.slowT > 0) {
      this.slowT -= ctx.engine.realDt;
      if (this.slowT <= 0) ctx.game.holdTimeScale('police.roadblock', null);
    }
    const off = ctx.origin.offset;
    const P = this.P;
    const R = POLICE.roadblock;
    const px = P.pos.x + off.x, pz = P.pos.z + off.z;
    let any = false;
    for (let i = this.blocks.length - 1; i >= 0; i--) {
      const b = this.blocks[i];
      b.t += dt;
      const dx = px - b.cx, dz = pz - b.cz;
      const d2 = dx * dx + dz * dz;
      if (!b.live && d2 < R.live * R.live) this.materialize(b);
      if (b.live) any = this.track(b, px, pz) || any;
      // passed (60 m beyond) or too old: the cars join the chase, the props stay a while
      const past = dx * b.tx + dz * b.tz;
      if (!b.done && (past > 60 || b.t > R.life)) {
        b.done = true;
        b.doneT = 0;
        for (const u of b.cars) {
          if (u.removed || u.v.dead) continue;
          if (heat >= 2) {
            u.role = 'chase';
            u.v.setAi('cruise', 0);
          } else this.squad.release(u, false);
        }
      }
      if (b.done) {
        b.doneT += dt;
        if (b.doneT > 30 && (d2 > 250 * 250 || b.doneT > 120) && !this.squad.inView(b.cx - off.x, b.cy, b.cz - off.z, 260)) {
          this.remove(b);
          this.blocks.splice(i, 1);
        }
      }
    }
    if (this.dirty || any) this.write();
  }

  /** Bodies for the props (you are close: the ground colliders are there). */
  private materialize(b: Block): void {
    const ctx = this.ctx;
    const w = ctx.physics.world;
    const off = ctx.origin.offset;
    b.live = true;
    for (const p of b.props) {
      const cone = p.kind === 1;
      const hy = cone ? 0.35 : 0.55;
      _q.setFromAxisAngle(_Y, p.yaw);
      const body = w.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic()
          .setTranslation(p.ax - off.x, p.ay + hy + 0.03, p.az - off.z)
          .setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w })
          .setLinearDamping(0.15)
          .setAngularDamping(0.3)
          .setCanSleep(true)
          .setSleeping(true),
      );
      const col = w.createCollider(
        (cone ? RAPIER.ColliderDesc.cuboid(0.19, hy, 0.19) : RAPIER.ColliderDesc.cuboid(1.1, hy, 0.3))
          .setMass(cone ? 3.5 : 18)
          .setFriction(0.6)
          .setRestitution(0.15)
          .setCollisionGroups(groups(G.PROP, G.ALL)),
        body,
      );
      ctx.physics.tag(col, { kind: 'prop', material: cone ? 'plastic' : 'wood' });
      ctx.physicsBudget?.track(body, { owner: 'police', priority: 2 });
      p.body = body;
    }
    this.dirty = true;
  }

  /** Smash check (a prop knocked > 1.5 m off its spot). True = something moves. */
  private track(b: Block, px: number, pz: number): boolean {
    const off = this.ctx.origin.offset;
    let moving = false;
    for (const p of b.props) {
      const body = p.body;
      if (!body || body.isSleeping()) continue;
      moving = true;
      if (b.smashed) continue;
      const t = body.translation(_bv);
      const dx = t.x + off.x - p.ax, dz = t.z + off.z - p.az;
      if (dx * dx + dz * dz > 2.25) this.smash(b, px, pz);
    }
    return moving;
  }

  private smash(b: Block, px: number, pz: number): void {
    const ctx = this.ctx;
    b.smashed = true;
    this.smashedTotal++;
    const off = ctx.origin.offset;
    _p.set(b.cx - off.x, b.cy, b.cz - off.z);
    ctx.events.emit('police.roadblockSmashed', { position: _p.clone() });
    ctx.events.emit('toast', { text: '💥 ROADBLOCK SMASHED' });
    ctx.events.emit('vibrate', { pattern: [40, 30, 60] });
    this.onSmash?.();
    const dx = px - b.cx, dz = pz - b.cz;
    if (this.P.speed > 18 && dx * dx + dz * dz < 45 * 45) {
      ctx.game.holdTimeScale('police.roadblock', 0.35);
      this.slowT = 0.8;
    }
  }

  private write(): void {
    const B = this.barriers, C = this.cones;
    if (!B || !C) return;
    const off = this.ctx.origin.offset;
    let nb = 0, nc = 0;
    for (const b of this.blocks) {
      for (const p of b.props) {
        const mesh = p.kind === 0 ? B : C;
        if (p.kind === 0) nb++;
        else nc++;
        const body = p.body;
        if (body) {
          if (!this.dirty && body.isSleeping()) continue;
          const t = body.translation(_bv);
          const r = body.rotation(_bq);
          _rq.set(r.x, r.y, r.z, r.w);
          _t.set(0, p.kind === 0 ? -0.55 : -0.35, 0).applyQuaternion(_rq);
          _p.set(t.x + _t.x, t.y + _t.y, t.z + _t.z);
          _m.compose(_p, _rq, _s);
        } else {
          _q.setFromAxisAngle(_Y, p.yaw);
          _p.set(p.ax - off.x, p.ay + 0.02, p.az - off.z);
          _m.compose(_p, _q, _s);
        }
        mesh.setMatrixAt(p.slot, _m);
      }
    }
    B.visible = nb > 0;
    C.visible = nc > 0;
    B.instanceMatrix.needsUpdate = true;
    C.instanceMatrix.needsUpdate = true;
    this.dirty = false;
  }

  /** ASK-T1-mxr31enq · you teleported far: roadblocks beyond `r` m go now (their props fall through gone ground). */
  dropFar(r: number): number {
    const off = this.ctx.origin.offset;
    const px = this.P.pos.x + off.x, pz = this.P.pos.z + off.z;
    let n = 0;
    for (let i = this.blocks.length - 1; i >= 0; i--) {
      const b = this.blocks[i];
      const dx = b.cx - px, dz = b.cz - pz;
      if (dx * dx + dz * dz < r * r) continue;
      for (const u of b.cars) this.squad.release(u, true);
      this.remove(b);
      this.blocks.splice(i, 1);
      n++;
    }
    if (n) this.write();
    return n;
  }

  private remove(b: Block): void {
    const ctx = this.ctx;
    for (const p of b.props) {
      if (p.body) {
        ctx.physicsBudget?.untrack(p.body);
        ctx.physics.removeBody(p.body);
        p.body = null;
      }
      const mesh = p.kind === 0 ? this.barriers : this.cones;
      mesh?.setMatrixAt(p.slot, ZERO);
      (p.kind === 0 ? this.freeB : this.freeC).push(p.slot);
    }
    b.props.length = 0;
    for (const u of b.cars) if (!u.removed && u.role === 'block') this.squad.release(u, false);
    for (const h of b.buses) if (h.alive && !this.squad.inView(h.position.x, h.position.y, h.position.z, 300)) h.despawn();
    b.buses.length = 0;
    leakWatch.released(b);
    this.dirty = true;
  }

  clear(): void {
    for (const b of this.blocks) this.remove(b);
    this.blocks.length = 0;
    this.write();
  }

  dispose(): void {
    for (const o of this.offs) o();
    this.offs.length = 0;
    this.clear();
    for (const m of [this.barriers, this.cones]) {
      if (!m) continue;
      m.removeFromParent();
      m.geometry.dispose();
      m.dispose();
    }
    this.barriers = this.cones = null;
    this.ctx.game.holdTimeScale('police.roadblock', null);
  }
}
