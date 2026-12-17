import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { FireHandle, GameContext } from '../../game/contracts';
import { G, RAPIER, groups } from '../../core/Physics';
import { libMaterial, sharedStandard } from '../../core/materials';
import { warmMaterials } from '../../core/warm';
import type { DestructibleHandle } from '../damage/types';
import type { Field } from './Field';
import type { ClashTheme } from './Render';
import { CLASH } from './config';

/**
 * T8-N12 · siege engines. Per side: four catapults behind the archers (merged low-poly wood, an arm that swings, a
 * boulder pile; one per side is the HUMAN catapult: it throws soldiers) and one 12 m siege tower that rolls toward the
 * enemy at 0.6 m/s. All are D01 targets with hp (fixed Rapier colliders: you can ram them): a wrecked catapult tilts and
 * its boulder pile cooks off, a wrecked tower burns (F10 plume + a fire) and falls on its hinge onto the block in front
 * of it. Boulders: Rapier balls (1.2 m, 900 kg) with a flame ribbon, F01 'small' blast + D04 scorch where they land,
 * then they roll on through the ranks. Themes: robots fire shells from cannons, toys bounce corks, snow throws snowballs.
 * 4 draws (frames, arms, towers, boulders). Root noOriginShift: positions are shifted here, bodies by core.
 */

export interface SiegeHost {
  readonly t: number;
  /** Where catapult (side) at LOCAL (x, z) should aim now; null = hold fire. */
  aim(side: number, x: number, z: number, human: boolean, out: { x: number; z: number }): boolean;
  /** Soldiers thrown by the human catapult (C03 bodies). */
  human(side: number, x: number, y: number, z: number, vx: number, vy: number, vz: number): void;
  /** A boulder / shell / cork / snowball lands (LOCAL point, impact speed). */
  impact(side: number, x: number, y: number, z: number, speed: number, theme: ClashTheme): void;
  /** A rolling boulder ploughs through the ranks. */
  sweep(x: number, y: number, z: number, vx: number, vz: number, r: number): void;
  /** A siege engine was wrecked. */
  engineDown(side: number, kind: 'catapult' | 'tower', x: number, z: number, source: string): void;
  /** The catapult released (sound / camera). */
  launched(side: number, x: number, y: number, z: number, human: boolean): void;
}

interface Engine {
  side: number;
  kind: 'catapult' | 'tower';
  human: boolean;
  x: number;
  y: number;
  z: number;
  yaw: number;
  alive: boolean;
  next: number;
  /** Arm swing clock (s since release started, −1 = cocked). */
  arm: number;
  fired: boolean;
  aimX: number;
  aimZ: number;
  handle: DestructibleHandle | null;
  collider: number;
  /** Tower: fall clock (−1 standing), burning, the fire anchor. */
  fall: number;
  burning: boolean;
  fire: FireHandle | null;
  anchor: THREE.Object3D | null;
  plume: number;
  cook: number;
}

interface Boulder {
  body: RAPIER_T.RigidBody | null;
  side: number;
  born: number;
  landed: number;
  bounces: number;
  ribbon: number;
  slot: number;
}

const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3(1, 1, 1);
const _v = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);
const _rt = { x: 0, y: 0, z: 0 };
const _rv = { x: 0, y: 0, z: 0 };
const _rr = { x: 0, y: 0, z: 0, w: 1 };
const _aim = { x: 0, z: 0 };
const _hid = new THREE.Matrix4().makeScale(0, 0, 0);

type Part = THREE.BufferGeometry;
function box(sx: number, sy: number, sz: number, x: number, y: number, z: number, color: number, rx = 0, ry = 0, rz = 0): Part {
  const g = new THREE.BoxGeometry(sx, sy, sz).toNonIndexed();
  g.deleteAttribute('uv');
  _e.set(rx, ry, rz);
  _q.setFromEuler(_e);
  _m.compose(_p.set(x, y, z), _q, _s);
  g.applyMatrix4(_m);
  const n = g.getAttribute('position').count;
  const c = new THREE.Color(color);
  const col = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    col[i * 3] = c.r;
    col[i * 3 + 1] = c.g;
    col[i * 3 + 2] = c.b;
  }
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  return g;
}
function merge(parts: Part[]): THREE.BufferGeometry {
  const g = mergeGeometries(parts, false) ?? new THREE.BufferGeometry();
  for (const p of parts) p.dispose();
  return g;
}

function catapultGeometry(theme: ClashTheme): THREE.BufferGeometry {
  const metal = theme === 'robots';
  const wood = metal ? 0x5a636e : theme === 'toys' ? 0xd94a3a : theme === 'bones' ? 0xd9cfb8 : 0x7a5434;
  const dark = metal ? 0x2e333a : theme === 'toys' ? 0xf2c230 : theme === 'bones' ? 0xa89c84 : 0x4a321e;
  const stone = theme === 'snow' ? 0xf4f8ff : theme === 'toys' ? 0xc8925a : metal ? 0x3a3a40 : 0x8a8478;
  const P: Part[] = [];
  for (const sx of [-1, 1]) {
    P.push(box(0.3, 0.35, 4.4, sx * 1.1, 0.75, 0, wood));
    P.push(box(0.25, 2.2, 0.3, sx * 1.1, 1.6, -0.2, dark, 0.18 * 0));
    for (const sz of [-1, 1]) {
      P.push(box(0.16, 1.1, 1.1, sx * 1.35, 0.55, sz * 1.5, dark));
      P.push(box(0.16, 1.1, 1.1, sx * 1.35, 0.55, sz * 1.5, dark, Math.PI / 4));
    }
  }
  P.push(box(2.5, 0.3, 0.3, 0, 0.75, 1.8, wood));
  P.push(box(2.5, 0.3, 0.3, 0, 0.75, -1.8, wood));
  P.push(box(2.4, 0.25, 0.25, 0, 2.6, -0.2, wood));
  // the pile beside it
  for (let k = 0; k < 5; k++) P.push(box(0.9, 0.9, 0.9, 2.3 + (k % 2) * 0.7, 0.45 + (k > 2 ? 0.7 : 0), -1 + k * 0.45, stone, k, k * 0.7, k * 0.3));
  return merge(P);
}

function armGeometry(theme: ClashTheme): THREE.BufferGeometry {
  const P: Part[] = [];
  if (theme === 'robots') {
    P.push(box(0.75, 3.4, 0.75, 0, 1.2, 0, 0x3a4048));
    P.push(box(0.95, 0.5, 0.95, 0, 2.8, 0, 0x22262c));
    P.push(box(1.4, 1.0, 1.4, 0, 0, 0, 0x6a7480));
  } else {
    const wood = theme === 'toys' ? 0xf2c230 : theme === 'bones' ? 0xe6dcc4 : 0x8a6038;
    P.push(box(0.28, 4.6, 0.28, 0, 2.0, 0, wood));
    P.push(box(0.9, 0.25, 0.9, 0, 4.3, 0.2, wood));
    P.push(box(0.9, 0.4, 0.12, 0, 4.45, 0.62, wood));
    P.push(box(1.4, 0.3, 0.3, 0, 0, 0, 0x4a321e));
  }
  return merge(P);
}

function towerGeometry(theme: ClashTheme, H: number): THREE.BufferGeometry {
  const metal = theme === 'robots';
  const wood = metal ? 0x67717d : theme === 'toys' ? 0x3d8bff : theme === 'bones' ? 0xd8ceb4 : 0x80583a;
  const dark = metal ? 0x30363e : theme === 'toys' ? 0xffd23a : theme === 'bones' ? 0x9c917a : 0x4a321e;
  const hide = metal ? 0x8a949e : theme === 'snow' ? 0xeaf2ff : 0xa8764a;
  const P: Part[] = [];
  // four corner posts, leaning in
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) P.push(box(0.4, H, 0.4, sx * 1.9, H / 2, sz * 1.9, dark, -sz * 0.04, 0, sx * 0.04));
  // planked walls (three sides covered with hides), floors
  for (let f = 0; f < 4; f++) {
    const y = 1 + f * (H / 4);
    P.push(box(4.2, 0.25, 4.2, 0, y, 0, wood));
    P.push(box(4.0, H / 4 - 0.5, 0.15, 0, y + H / 8, -1.95, hide));
    P.push(box(0.15, H / 4 - 0.5, 4.0, 1.95, y + H / 8, 0, hide));
    P.push(box(0.15, H / 4 - 0.5, 4.0, -1.95, y + H / 8, 0, hide));
  }
  // the front drawbridge (up) and the top crenels
  P.push(box(3.4, 3.6, 0.2, 0, H - 1.6, 2.05, wood, 0.12));
  for (let k = 0; k < 4; k++) P.push(box(0.6, 0.8, 0.6, -1.5 + k, H + 0.4, -1.9, wood));
  // wheels
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
    P.push(box(0.3, 1.6, 1.6, sx * 2.25, 0.8, sz * 1.4, dark));
    P.push(box(0.3, 1.6, 1.6, sx * 2.25, 0.8, sz * 1.4, dark, Math.PI / 4));
  }
  return merge(P);
}

export class Siege {
  readonly root = new THREE.Group();
  private engines: Engine[] = [];
  private boulders: Boulder[] = [];
  private frames: THREE.InstancedMesh | null = null;
  private arms: THREE.InstancedMesh | null = null;
  private towers: THREE.InstancedMesh | null = null;
  private stones: THREE.InstancedMesh | null = null;
  private owned: THREE.BufferGeometry[] = [];
  private theme: ClashTheme = 'legion';
  /** Shots fired (session), engines down. */
  shots = 0;
  humans = 0;
  down = 0;
  /** Everyone aims at you (the truce). */
  allOnPlayer = false;
  private F: Field | null = null;

  constructor(private ctx: GameContext, private host: SiegeHost) {
    this.root.name = 'clash.siege';
    this.root.userData.owner = 'clash';
    this.root.userData.noOriginShift = true;
  }

  get engineCount(): number {
    return this.engines.length;
  }

  /** Build both sides' engines. rearU[s] = field u behind the archers, frontU[s] = the spear front. */
  build(F: Field, theme: ClashTheme, rearU: readonly number[], frontU: readonly number[], lineHalf: number): void {
    this.clear();
    this.F = F;
    this.theme = theme;
    const fg = catapultGeometry(theme), ag = armGeometry(theme), tg = towerGeometry(theme, CLASH.towerH);
    const bg = new THREE.IcosahedronGeometry(theme === 'robots' ? 0.38 : CLASH.boulderR, 0);
    this.owned.push(fg, ag, tg, bg);
    const vc = libMaterial('vc.flat', this.ctx);
    const stoneMat =
      theme === 'snow' ? sharedStandard({ color: 0xf6fbff, roughness: 0.8, flatShading: true })
      : theme === 'toys' ? sharedStandard({ color: 0xc8925a, roughness: 0.95, flatShading: true })
      : theme === 'robots' ? sharedStandard({ color: 0x2a2d33, emissive: 0xff8a3a, emissiveIntensity: 0.9, metalness: 0.6, roughness: 0.4, flatShading: true })
      : sharedStandard({ color: 0x5a4a3c, emissive: 0xff5a1a, emissiveIntensity: 1.5, roughness: 0.9, flatShading: true });
    this.frames = new THREE.InstancedMesh(fg, vc, 8);
    this.arms = new THREE.InstancedMesh(ag, vc, 8);
    this.towers = new THREE.InstancedMesh(tg, vc, 2);
    this.stones = new THREE.InstancedMesh(bg, stoneMat, CLASH.boulderCap);
    for (const m of [this.frames, this.arms, this.towers, this.stones]) {
      m.frustumCulled = false;
      m.userData.owner = 'clash';
      m.castShadow = m !== this.stones;
      m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      this.root.add(m);
    }
    for (let k = 0; k < CLASH.boulderCap; k++) this.stones.setMatrixAt(k, _hid);
    try {
      warmMaterials(this.ctx, [{ material: vc, instanced: true }, { material: stoneMat, instanced: true }]);
    } catch {
      /* best effort */
    }
    for (let s = 0; s < 2; s++) {
      const sign = s === 0 ? -1 : 1;
      const fx = s === 0 ? F.ax : -F.ax, fz = s === 0 ? F.az : -F.az;
      const yaw = Math.atan2(fx, fz);
      for (let k = 0; k < 4; k++) {
        const u = rearU[s] + sign * 26, v = (k - 1.5) * Math.max(40, lineHalf * 0.5);
        this.addEngine(F, s, 'catapult', k === (s === 0 ? 1 : 2), u, v, yaw);
      }
      // the tower in the middle gap, just behind the spears
      this.addEngine(F, s, 'tower', false, frontU[s] + sign * 6, 0, yaw);
    }
  }

  private addEngine(F: Field, side: number, kind: 'catapult' | 'tower', human: boolean, u: number, v: number, yaw: number): void {
    const x = F.wx(u, v), z = F.wz(u, v);
    const y = F.ground(x, z);
    const e: Engine = {
      side, kind, human, x, y, z, yaw, alive: true, next: this.host.t + 4 + Math.random() * 6, arm: -1, fired: false, aimX: 0, aimZ: 0,
      handle: null, collider: -1, fall: -1, burning: false, fire: null, anchor: null, plume: 0, cook: -1,
    };
    const ctx = this.ctx;
    const tower = kind === 'tower';
    const hx = tower ? 2.2 : 1.5, hy = tower ? CLASH.towerH / 2 : 1.4, hz = tower ? 2.2 : 2.3;
    try {
      const desc = RAPIER.ColliderDesc.cuboid(hx, hy, hz)
        .setTranslation(x, y + hy, z)
        .setRotation({ x: 0, y: Math.sin(yaw / 2), z: 0, w: Math.cos(yaw / 2) })
        .setCollisionGroups(groups(G.WORLD, G.ALL));
      const c = ctx.physics.world.createCollider(desc);
      ctx.physics.tag(c, { kind: 'staticProp', material: 'wood' });
      e.collider = c.handle;
    } catch {
      e.collider = -1;
    }
    const dmg = ctx.damage;
    if (dmg) {
      try {
        e.handle = dmg.register({
          kind: 'structure', material: 'wood', center: new THREE.Vector3(x, y + hy, z), half: new THREE.Vector3(hx, hy, hz), yaw,
          hp: tower ? CLASH.towerHp : CLASH.catapultHp, height: hy * 2,
          colliders: e.collider >= 0 ? [e.collider] : undefined,
          onHit: (h) => {
            if (tower && !e.burning && h.hp < CLASH.towerHp * 0.7) this.ignite(e);
          },
          onDestroyed: (_h, hit) => this.wreck(e, hit?.input.source ?? 'kill'),
        });
      } catch {
        e.handle = null;
      }
    }
    this.engines.push(e);
  }

  /** A burning tower: an F10 plume + a fire at its top that rides it down. */
  private ignite(e: Engine): void {
    if (e.burning) return;
    e.burning = true;
    const ctx = this.ctx;
    try {
      e.plume = ctx.fx.plume?.({ position: _p.set(e.x, e.y, e.z), kind: 'fire', height: 45, width: 18, life: 140, glow: 1, source: 'clash.tower' }) ?? 0;
    } catch {
      e.plume = 0;
    }
    const a = new THREE.Object3D();
    a.position.set(e.x, e.y + CLASH.towerH * 0.6, e.z);
    a.userData.owner = 'clash';
    ctx.engine.scene.add(a);
    e.anchor = a;
    try {
      e.fire = ctx.fx.attachFire(a, undefined, 2.4);
    } catch {
      e.fire = null;
    }
  }

  /** Wrecked (D01 hp out, or the command). */
  wreck(e: Engine, source: string): void {
    if (!e.alive) return;
    e.alive = false;
    this.down++;
    const ctx = this.ctx;
    if (e.collider >= 0 && e.kind === 'tower') {
      const c = ctx.physics.world.getCollider(e.collider);
      if (c) {
        try {
          ctx.physics.world.removeCollider(c, false);
        } catch {
          /* gone */
        }
      }
      e.collider = -1;
    }
    if (e.kind === 'tower') {
      this.ignite(e);
      e.fall = 0;
    } else {
      // the pile cooks off: three small blasts over a second and a half
      e.cook = 0;
      try {
        ctx.fx.plume?.({ position: _p.set(e.x, e.y, e.z), kind: 'smoke', height: 30, width: 12, life: 90, glow: 0.7, source: 'clash.catapult' });
      } catch {
        /* optional */
      }
    }
    this.host.engineDown(e.side, e.kind, e.x, e.z, source);
  }

  /** Wreck the nearest live engine of a side (or any) to a LOCAL point (the command). */
  wreckNearest(x: number, z: number, kind?: 'catapult' | 'tower'): boolean {
    let best: Engine | null = null, bd = Infinity;
    for (const e of this.engines) {
      if (!e.alive || (kind && e.kind !== kind)) continue;
      const d = (e.x - x) ** 2 + (e.z - z) ** 2;
      if (d < bd) {
        bd = d;
        best = e;
      }
    }
    if (!best) return false;
    if (best.handle && !best.handle.dead) best.handle.kill();
    else this.wreck(best, 'command');
    return true;
  }

  /** Fire every live catapult now (the god item). human = only the human catapults. */
  fireAll(human = false): number {
    let n = 0;
    for (const e of this.engines) {
      if (e.kind !== 'catapult' || !e.alive || e.arm >= 0) continue;
      if (human && !e.human) continue;
      e.next = this.host.t;
      n++;
    }
    return n;
  }

  /** Per frame (game dt, sim clock t). active = the battle is on (catapults shoot, towers roll). */
  update(dt: number, t: number, active: boolean): void {
    const ctx = this.ctx;
    const F = this.F;
    if (!F || !this.frames) return;
    let ci = 0, ti = 0;
    for (const e of this.engines) {
      if (e.kind === 'catapult') {
        if (e.alive && active && e.arm < 0 && t >= e.next) {
          if (this.host.aim(e.side, e.x, e.z, e.human, _aim)) {
            e.aimX = _aim.x;
            e.aimZ = _aim.z;
            e.arm = 0;
            e.fired = false;
            // turn to face the target (catapults pivot on their wheels)
            e.yaw = Math.atan2(_aim.x - e.x, _aim.z - e.z);
          }
          e.next = t + CLASH.catapultMin + Math.random() * (CLASH.catapultMax - CLASH.catapultMin);
        }
        let ang = this.theme === 'robots' ? 0.85 : -1.25;
        if (e.arm >= 0) {
          e.arm += dt;
          const a = e.arm;
          if (this.theme !== 'robots') ang = a < 0.32 ? -1.25 + (a / 0.32) ** 2 * 1.6 : a < 0.6 ? 0.35 : 0.35 - Math.min(1, (a - 0.6) / 2.2) * 1.6;
          if (!e.fired && a >= 0.3) {
            e.fired = true;
            this.release(e);
          }
          if (a > 3) e.arm = -1;
        }
        if (!e.alive) ang = -0.3;
        if (e.cook >= 0) {
          const c0 = e.cook;
          e.cook += dt;
          for (const k of [0, 0.6, 1.4]) {
            if (c0 < k && e.cook >= k) {
              _p.set(e.x + (Math.random() - 0.5) * 3, e.y + 1, e.z + (Math.random() - 0.5) * 3);
              ctx.fx.blast?.({ position: _p, tier: 'small', radius: 7, source: 'clash.cookoff' });
            }
          }
          if (e.cook > 2) e.cook = -1;
        }
        // frame
        _e.set(e.alive ? 0 : 0.25, e.yaw, e.alive ? 0 : 0.3, 'YXZ');
        _q.setFromEuler(_e);
        _m.compose(_p.set(e.x, e.y, e.z), _q, _s);
        this.frames.setMatrixAt(ci, _m);
        // arm: pivot (0, 1.6, −0.2) in the frame, rotation about the frame's X
        _m2.makeRotationX(ang);
        _m2.setPosition(0, 1.6, -0.2);
        _m.multiply(_m2);
        this.arms!.setMatrixAt(ci, _m);
        ci++;
      } else {
        // tower: rolls toward the enemy while the battle is on, then falls when wrecked
        if (e.alive && active) {
          const fx = Math.sin(e.yaw), fz = Math.cos(e.yaw);
          const u = F.uOf(e.x, e.z);
          const limit = e.side === 0 ? -12 : 12;
          if ((e.side === 0 && u < limit) || (e.side === 1 && u > limit)) {
            e.x += fx * CLASH.towerSpeed * dt;
            e.z += fz * CLASH.towerSpeed * dt;
            e.y = F.ground(e.x, e.z);
            if (e.handle && !e.handle.dead) e.handle.setPose(_p.set(e.x, e.y + CLASH.towerH / 2, e.z), e.yaw);
            const c = e.collider >= 0 ? ctx.physics.world.getCollider(e.collider) : null;
            if (c) c.setTranslation({ x: e.x, y: e.y + CLASH.towerH / 2, z: e.z });
          }
        }
        let lean = 0;
        if (e.fall >= 0) {
          const f0 = e.fall;
          e.fall += dt;
          const k = Math.min(1, e.fall / 2.4);
          lean = k * k * (Math.PI / 2 - 0.08);
          if (f0 < 2.4 && e.fall >= 2.4) this.towerLanded(e);
        }
        // hinge at the front edge: rotate about the local X axis through (0, 0, 2.2)
        _e.set(0, e.yaw, 0);
        _q.setFromEuler(_e);
        _m.compose(_p.set(e.x, e.y, e.z), _q, _s);
        if (lean > 0) {
          _m2.makeTranslation(0, 0, 2.2);
          _m.multiply(_m2);
          _m2.makeRotationX(lean);
          _m.multiply(_m2);
          _m2.makeTranslation(0, 0, -2.2);
          _m.multiply(_m2);
        }
        this.towers!.setMatrixAt(ti, _m);
        if (e.anchor) {
          // the fire rides the top of the tower down
          _p.set(0, CLASH.towerH * 0.75, 0).applyMatrix4(_m);
          e.anchor.position.copy(_p);
        }
        ti++;
      }
    }
    this.frames.count = ci;
    this.arms!.count = ci;
    this.towers!.count = ti;
    this.frames.instanceMatrix.needsUpdate = true;
    this.arms!.instanceMatrix.needsUpdate = true;
    this.towers!.instanceMatrix.needsUpdate = true;
    this.updateBoulders(t);
  }

  private release(e: Engine): void {
    const ctx = this.ctx;
    const F = this.F!;
    const fx = Math.sin(e.yaw), fz = Math.cos(e.yaw);
    // the bucket at the top of the swing
    const sx = e.x + fx * 1.2, sy = e.y + 5.6, sz = e.z + fz * 1.2;
    const tx = e.aimX, tz = e.aimZ;
    const ty = F.ground(tx, tz);
    const d = Math.sqrt((tx - sx) ** 2 + (tz - sz) ** 2);
    const robots = this.theme === 'robots';
    const T = robots ? Math.min(3.6, Math.max(1.6, d / 80)) : Math.min(7.5, Math.max(2.6, d / 52));
    const vx = (tx - sx) / T, vz = (tz - sz) / T, vy = (ty - sy + 4.9 * T * T) / T;
    this.shots++;
    this.host.launched(e.side, sx, sy, sz, e.human);
    if (robots) {
      _p.set(sx, sy, sz);
      ctx.fx.smoke(_p, 1.2);
      ctx.fx.flash?.(sx, sy, sz, 6, 0.12, 40);
    }
    if (e.human) {
      this.humans++;
      for (let k = 0; k < CLASH.humanCount; k++) {
        const j = (k - 1) * 0.12;
        this.host.human(e.side, sx, sy, sz, vx * (1 + j) + (Math.random() - 0.5) * 2, vy * (1 + j * 0.5), vz * (1 + j) + (Math.random() - 0.5) * 2);
      }
      return;
    }
    this.spawnBoulder(e.side, sx, sy, sz, vx, vy, vz);
  }

  private spawnBoulder(side: number, x: number, y: number, z: number, vx: number, vy: number, vz: number): void {
    const ctx = this.ctx;
    let slot = -1;
    for (let k = 0; k < CLASH.boulderCap && slot < 0; k++) {
      let taken = false;
      for (const b of this.boulders) if (b.slot === k) taken = true;
      if (!taken) slot = k;
    }
    if (slot < 0) {
      // the oldest goes
      const old = this.boulders.shift();
      if (old) {
        this.removeBoulder(old);
        slot = old.slot;
      } else return;
    }
    const robots = this.theme === 'robots', toys = this.theme === 'toys';
    let body: RAPIER_T.RigidBody | null = null;
    try {
      const r = robots ? 0.38 : CLASH.boulderR;
      const vol = (4 / 3) * Math.PI * r * r * r;
      body = ctx.physics.world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic().setTranslation(x, y, z).setLinvel(vx, vy, vz)
          .setAngvel({ x: (Math.random() - 0.5) * 6, y: (Math.random() - 0.5) * 6, z: (Math.random() - 0.5) * 6 }).setCcdEnabled(true),
      );
      const c = ctx.physics.world.createCollider(
        RAPIER.ColliderDesc.ball(r).setDensity((robots ? 300 : CLASH.boulderMass) / vol).setRestitution(toys ? 0.85 : 0.15).setFriction(0.8)
          .setCollisionGroups(groups(G.DEBRIS, G.WORLD | G.PLAYER | G.PARKED | G.PROP | G.DEBRIS | G.PLANE)),
        body,
      );
      ctx.physics.tag(c, { kind: 'debris', material: this.theme === 'snow' ? 'snow' : 'rock' });
    } catch {
      body = null;
    }
    if (!body) return;
    let ribbon = -1;
    if (this.theme === 'legion' || this.theme === 'bones' || robots) {
      try {
        ribbon = ctx.fx.ribbon?.open({ width: robots ? 0.6 : 1.4, color: robots ? 0xb0b0b0 : 0x3a2a22, life: robots ? 1.2 : 2.2, kind: 'smoke', alpha: 0.7 }) ?? -1;
      } catch {
        ribbon = -1;
      }
    }
    this.boulders.push({ body, side, born: this.host.t, landed: -1, bounces: 0, ribbon, slot });
  }

  private updateBoulders(t: number): void {
    const ctx = this.ctx;
    const F = this.F!;
    const st = this.stones!;
    const world = ctx.physics.world;
    for (let k = this.boulders.length - 1; k >= 0; k--) {
      const b = this.boulders[k];
      const body = b.body && world.getRigidBody(b.body.handle) === b.body ? b.body : null;
      if (!body) {
        this.boulders.splice(k, 1);
        this.removeBoulder(b, true);
        continue;
      }
      const p = body.translation(_rt);
      const v = body.linvel(_rv);
      const r = body.rotation(_rr);
      _q.set(r.x, r.y, r.z, r.w);
      _m.compose(_p.set(p.x, p.y, p.z), _q, _s);
      st.setMatrixAt(b.slot, _m);
      if (b.ribbon >= 0 && b.landed < 0) ctx.fx.ribbon?.push(b.ribbon, p.x, p.y, p.z);
      const g = F.ground(p.x, p.z);
      const age = t - b.born;
      const sp = Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z);
      if (b.landed < 0) {
        if (this.theme === 'legion' || this.theme === 'bones') {
          // embers falling off the flaming stone
          if (Math.random() < 0.25) ctx.fx.sparks(_p, _up, 0.25);
        }
        if (age > 0.5 && p.y - g < CLASH.boulderR + 0.5) {
          b.landed = t;
          this.host.impact(b.side, p.x, g, p.z, sp, this.theme);
          if (b.ribbon >= 0) {
            ctx.fx.ribbon?.close(b.ribbon);
            b.ribbon = -1;
          }
          if (this.theme === 'robots' || this.theme === 'snow') {
            this.boulders.splice(k, 1);
            this.removeBoulder(b);
            continue;
          }
        }
        if (age > 14) {
          this.boulders.splice(k, 1);
          this.removeBoulder(b);
        }
        continue;
      }
      // rolling on through the ranks (toys: every bounce is a new impact)
      const hs = Math.sqrt(v.x * v.x + v.z * v.z);
      if (hs > CLASH.hitSpeed) this.host.sweep(p.x, p.y, p.z, v.x, v.z, CLASH.boulderR + 0.4);
      if (this.theme === 'toys' && v.y < -3 && p.y - g < CLASH.boulderR + 0.3 && b.bounces < 4 && t - b.landed > 0.3) {
        b.bounces++;
        b.landed = t;
        this.host.impact(b.side, p.x, g, p.z, sp, 'toys');
      }
      if (t - b.landed > 6 || (hs < 0.4 && t - b.landed > 1.5)) {
        this.boulders.splice(k, 1);
        this.removeBoulder(b);
      }
    }
    st.instanceMatrix.needsUpdate = true;
  }

  private removeBoulder(b: Boulder, gone = false): void {
    const ctx = this.ctx;
    if (b.ribbon >= 0) {
      ctx.fx.ribbon?.close(b.ribbon);
      b.ribbon = -1;
    }
    if (!gone && b.body) {
      const body = ctx.physics.world.getRigidBody(b.body.handle);
      if (body === b.body) {
        try {
          ctx.physics.world.removeRigidBody(body);
        } catch {
          /* gone */
        }
      }
    }
    b.body = null;
    this.stones?.setMatrixAt(b.slot, _hid);
  }

  private towerLanded(e: Engine): void {
    const ctx = this.ctx;
    const fx = Math.sin(e.yaw), fz = Math.cos(e.yaw);
    for (const d of [4, 8, 12]) {
      _p.set(e.x + fx * (2.2 + d), e.y + 1, e.z + fz * (2.2 + d));
      ctx.damage?.apply({ position: _p, radius: 5.5, impulse: 12, kind: 'crush', source: 'clash.tower', push: true });
      ctx.fx.dust(_p, 3, 0xcdb898);
    }
    _p.set(e.x + fx * 9, e.y, e.z + fz * 9);
    ctx.craters?.mark(_p, 7, 'dirt');
    ctx.cameraRig.shake(0.5, 0.8);
  }

  /** Live engines (for stats / the truce). */
  liveEngines(): number {
    let n = 0;
    for (const e of this.engines) if (e.alive) n++;
    return n;
  }

  /** LOCAL position of a live engine of a kind / side (for `teleport clash …` and the director). */
  find(kind: 'catapult' | 'tower', side: number, out: THREE.Vector3): THREE.Vector3 | null {
    for (const e of this.engines) if (e.kind === kind && (side < 0 || e.side === side)) return out.set(e.x, e.y, e.z);
    return null;
  }

  shift(dx: number, dz: number): void {
    for (const e of this.engines) {
      e.x -= dx;
      e.z -= dz;
      e.aimX -= dx;
      e.aimZ -= dz;
    }
  }

  clear(): void {
    const ctx = this.ctx;
    for (const b of this.boulders) this.removeBoulder(b);
    this.boulders.length = 0;
    for (const e of this.engines) {
      try {
        e.handle?.unregister();
      } catch {
        /* gone */
      }
      if (e.collider >= 0) {
        const c = ctx.physics.world.getCollider(e.collider);
        if (c) {
          try {
            ctx.physics.world.removeCollider(c, false);
          } catch {
            /* gone */
          }
        }
      }
      e.fire?.stop();
      e.anchor?.removeFromParent();
    }
    this.engines.length = 0;
    for (const m of [this.frames, this.arms, this.towers, this.stones]) {
      if (!m) continue;
      m.removeFromParent();
      m.dispose();
    }
    this.frames = this.arms = this.towers = this.stones = null;
    for (const g of this.owned) g.dispose();
    this.owned.length = 0;
    this.F = null;
  }
}
