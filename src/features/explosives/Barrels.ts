import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import type { GameContext, TrailHandle } from '../../game/contracts';
import type { SpawnHandle } from '../../game/registry';
import type { DamageHit, DebrisSpawn, DestructibleHandle } from '../damage/types';
import type { WeaponDef } from '../weapons/types';
import type { Weapons } from '../weapons/Weapons';
import { XCFG } from './config';
import { barrelGeo } from './models';
import type { ExplosivesSound } from './sound';

const UP = new THREE.Vector3(0, 1, 0);
const DOWN = new THREE.Vector3(0, -1, 0);
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _p = new THREE.Vector3();
const _t = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _qi = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _c = new THREE.Color();
const _ray = new THREE.Vector3();
const _e = new THREE.Euler();
const _lq = new THREE.Quaternion();
const _gs = new THREE.Vector3();
const _sc = new THREE.Vector3();
const _cm = new THREE.Matrix4();
const _corner = new THREE.Vector3();
const _rz = { x: 0, y: 0, z: 0 };
const PROXIES = 10;
const SPOTS = 12;
/** Fire spot stride: LOCAL x, y, z, until, reach (m). */
const SPOT = 5;

const FATE_CALM = 0, FATE_LEAK = 1, FATE_ROCKET = 2;

interface Barrel {
  slot: number;
  body: RAPIER_T.RigidBody;
  col: number;
  dmg: DestructibleHandle | null;
  group: BarrelGroup;
  /** Offset in the group frame at scale 1, and the drum's orientation in that frame (G06 setPose / setScale). */
  bx: number;
  by: number;
  bz: number;
  lq: THREE.Quaternion;
  pp: THREE.Vector3;
  pq: THREE.Quaternion;
  cp: THREE.Vector3;
  cq: THREE.Quaternion;
  /** Linear velocity at the last step (hard-impact test). */
  lv: THREE.Vector3;
  awake: boolean;
  dead: boolean;
  waiting: boolean;
  fate: number;
  /** Leak: s left · rocket: s since the lid blew. */
  fateT: number;
  hits: number;
  /** s spent standing in a barrel fire. */
  fireT: number;
  /** Bullet hole (point + outward normal) in the barrel's frame. */
  hole: THREE.Vector3;
  holeN: THREE.Vector3;
  /** Blast due (game clock), -1 = none. */
  pending: number;
  trail: TrailHandle | null;
  proxy: THREE.Object3D | null;
  heat: number;
  rocket: boolean;
  /** Steps left during which a velocity jump is a blast shove, not an impact. */
  grace: number;
}

interface BarrelGroup {
  kind: BarrelKind;
  live: number;
  barrels: Barrel[];
  handle: SpawnHandle;
  /** Group frame (LOCAL placement point, rotation) and its per-axis scale (G06 editor; 1 for plain spawns). */
  gp: THREE.Vector3;
  gq: THREE.Quaternion;
  gs: THREE.Vector3;
  /** Drum size at scale 1 (the config when it was spawned) and now: radius, half height, mass, mass ÷ base mass,
   *  linear size factor (blast, fireball, puddle, debris and jets grow with it). */
  br: number;
  bhh: number;
  bm: number;
  r: number;
  hh: number;
  mass: number;
  mk: number;
  k: number;
  /** G06 BUILD: bodies disabled at their poses, fuses held. */
  frozen: boolean;
  /** An editor layout's barrels: R (carReset) keeps them (the take restarts, the scene stays). */
  editor: boolean;
  /** Origin-shift stamp (gp is shifted once per shift). */
  shifted: number;
}

export type BarrelKind = 'one' | 'stack' | 'pyramid';

export interface BarrelSpawnOpts {
  /** Dropped from at.y: they tumble and go off where they land. */
  sky?: boolean;
  velocity?: THREE.Vector3;
  /** G06: full rotation (pitch / roll too); else the yaw. */
  rotation?: THREE.Quaternion;
  /** G06: uniform or per-axis scale (0.1–10). */
  scale?: number | THREE.Vector3;
  /** G06 BUILD: disabled at their poses, fuses held, until setFrozen(false). */
  frozen?: boolean;
  /** Owned by the editor's layout (survives carReset). */
  editor?: boolean;
}

/** SpawnAt.scale / setScale → per-axis factors (0.1–10). */
function scaleOf(s: number | THREE.Vector3 | undefined, out: THREE.Vector3): THREE.Vector3 {
  const c = (v: number) => (Number.isFinite(v) ? Math.max(0.1, Math.min(10, v)) : 1);
  if (s === undefined) return out.set(1, 1, 1);
  if (typeof s === 'number') return out.setScalar(c(s));
  return out.set(c(s.x), c(s.y), c(s.z));
}

/** The hit block X01's damage() reads for a barrel blast (not a registered weapon: hosts []). */
const BARREL_DEF: WeaponDef = {
  id: 'barrel', name: 'Explosive barrel', icon: '🛢️', hosts: [], category: 'explosive',
  fire: { mode: 'semi', rate: 1, spreadRad: 0 }, alt: 'none', mag: 1, reloadS: 1,
  projectile: { kind: 'thrown', speed: 0, life: 1 },
  hit: { kind: 'explosion', radius: 9, impulse: 17500, fx: 'medium', dp: 160, merge: 5 },
};

/**
 * X04 · explosive barrels (spawnables `explosives.barrel | barrelStack | barrelPyramid`): pooled Rapier cylinders
 * (r 0.3, 0.9 m, 80 kg, sleeping when still), drawn by two InstancedMeshes (the 16 nearest cast shadows, the rest
 * don't), each one a D01 destructible (prop / metal, hp 30, bullets × 0.35, pushed by every blast). What sets one off:
 * 3 bullet hits (the first starts a LEAK: a flame jet from the hole shoves it for 2 s, then it blows), a hard impact
 * (> 12 m/s in one step: a car, a fall, a shove from a blast), 2 s in a barrel fire, any blast that kills it.
 * 20 % of bullet / fire triggered barrels become ROCKET BARRELS: the lid blows off, the drum flies bottom-first on a
 * jet of flame, spinning, and goes off where it lands (often in the next stack). Blasts run through X01's damage()
 * (F01 fireball + D01 damage, which chains into the neighbours) with the fx merge rule: ≤ 8 fireballs per 0.25 s
 * (4 on low), damage always applied. Not D01's `explodes` field: that would draw one fireball per barrel.
 */
export class Barrels {
  private list: Barrel[] = [];
  private byCol = new Map<number, Barrel>();
  private near: THREE.InstancedMesh | null = null;
  private far: THREE.InstancedMesh | null = null;
  private geo: THREE.BufferGeometry | null = null;
  readonly mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.42, metalness: 0.3 });
  private root = new THREE.Group();
  private proxies: THREE.Object3D[] = [];
  private freeProxies: THREE.Object3D[] = [];
  private waitAcc = 0;
  private fireAcc = 0;
  private clock = 0;
  /** Fire spots (LOCAL x, y, z, until, reach): barrel fires that cook the next barrel. */
  private spots = new Float32Array(SPOTS * SPOT).fill(-1e9);
  private spotHead = 0;
  private shiftN = 0;
  /** The drum size the shared geometry was built at (instance scale = a group's size ÷ these). */
  private geoR = 0.3;
  private geoHH = 0.45;
  private lastPuddle = -9;
  private d2 = new Float32Array(128);
  private nearSet = new Float32Array(32);
  private spawnTmp: DebrisSpawn & { velocity: THREE.Vector3; angular: THREE.Vector3 } = {
    position: new THREE.Vector3(), half: new THREE.Vector3(), velocity: new THREE.Vector3(), angular: new THREE.Vector3(),
    look: 'paint', color: 0xe5462f, hot: 1, shape: 'slab',
  };
  private offs: (() => void)[] = [];
  private blastPos = new THREE.Vector3();
  /** Stats / acceptance logs. */
  stats = { blasts: 0, rockets: 0, leaks: 0, fx: 0, fxMax250: 0, chainStart: -1, chainLen: 0 };
  private fxWin = new Float64Array(32).fill(-9);
  private fxHead = 0;

  constructor(private ctx: GameContext, private sound: ExplosivesSound, private w: () => Weapons | null) {}

  get count(): number {
    return this.list.length;
  }

  private cap(): number {
    return (XCFG.barrels.cap as Record<string, number>)[this.ctx.quality.level as string] ?? 64;
  }

  init(): void {
    const { ctx } = this;
    const B = XCFG.barrels;
    this.geoR = B.radius;
    this.geoHH = B.halfHeight;
    this.geo = barrelGeo(B.radius, B.halfHeight);
    this.mat.name = 'explosives-barrel';
    this.root.name = 'explosives-barrels';
    this.root.userData.noOriginShift = true;
    ctx.engine.scene.add(this.root);
    const mk = (name: string, shadow: boolean) => {
      const m = new THREE.InstancedMesh(this.geo!, this.mat, 64);
      m.name = name;
      m.count = 0;
      m.visible = false;
      m.frustumCulled = false;
      m.castShadow = shadow;
      m.receiveShadow = true;
      m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      m.setColorAt(0, _c.setRGB(1, 1, 1));
      m.instanceColor?.setUsage(THREE.DynamicDrawUsage);
      m.userData.noOriginShift = true;
      m.userData.owner = 'explosives';
      m.userData.warmup = true;
      this.root.add(m);
      return m;
    };
    this.near = mk('explosives-barrels-near', !!ctx.quality.current.shadows);
    this.far = mk('explosives-barrels-far', false);
    for (let i = 0; i < PROXIES; i++) {
      const o = new THREE.Object3D();
      o.name = 'explosives-trail-proxy';
      this.root.add(o);
      this.proxies.push(o);
      this.freeProxies.push(o);
    }
    this.offs.push(
      ctx.events.on('qualityChanged', () => {
        if (this.near) this.near.castShadow = !!ctx.quality.current.shadows;
      }),
      // a barrel fireball shown by F01 (the rest were merged into it): the ≤ 8 per 0.25 s log
      ctx.events.on('blast', (e) => {
        if (e.source !== 'explosives.barrel') return;
        this.stats.fx++;
        this.fxWin[this.fxHead] = this.clock;
        this.fxHead = (this.fxHead + 1) % this.fxWin.length;
        let n = 0;
        for (let i = 0; i < this.fxWin.length; i++) if (this.clock - this.fxWin[i] < 0.25) n++;
        if (n > this.stats.fxMax250) this.stats.fxMax250 = n;
      }),
    );
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.clear();
    for (const m of [this.near, this.far]) {
      if (!m) continue;
      m.removeFromParent();
      m.dispose();
    }
    this.near = this.far = null;
    this.geo?.dispose();
    this.mat.dispose();
    this.root.removeFromParent();
  }

  // ─────────────────────────────── spawning ───────────────────────────────
  /**
   * Barrels with their base at `at` (LOCAL ground): 'one', 'stack' (2 × 2 × 2) or 'pyramid' (4² + 3² + 2² + 1 = 30).
   * sky = dropped from at.y (they go off on landing). The oldest barrels make room past the cap (editor layouts last).
   * Every spawn is a rigid GROUP (placement point + rotation + per-axis scale; each drum keeps its offset in that
   * frame), so G06's editor can freeze it, move it and re-size it live and get exact bounds from the handle.
   */
  spawn(kind: BarrelKind, at: THREE.Vector3, yaw: number, o: BarrelSpawnOpts = {}): SpawnHandle | null {
    if (!this.geo) return null;
    const B = XCFG.barrels;
    const layers = kind === 'pyramid' ? [4, 3, 2, 1] : kind === 'stack' ? [2, 2] : [1];
    let need = 0;
    for (const m of layers) need += m * m;
    const cap = this.cap();
    need = Math.min(need, cap);
    while (this.list.length + need > cap && this.list.length) this.remove(this.oldest());
    const sky = !!o.sky;
    // a zero velocity (editor / command spawns) is no velocity: no CCD on 30 resting drums
    const vel = o.velocity && o.velocity.lengthSq() > 0.01 ? o.velocity : null;
    const group: BarrelGroup = {
      kind, live: 0, barrels: [], handle: null as unknown as SpawnHandle,
      gp: at.clone(), gq: new THREE.Quaternion(), gs: scaleOf(o.scale, new THREE.Vector3()),
      br: B.radius, bhh: B.halfHeight, bm: B.mass, r: B.radius, hh: B.halfHeight, mass: B.mass, mk: 1, k: 1,
      frozen: false, editor: !!o.editor, shifted: this.shiftN,
    };
    // G06: banked / tilted placements carry a full rotation; everything else turns about Y only
    if (o.rotation && !sky) group.gq.copy(o.rotation);
    else group.gq.setFromAxisAngle(UP, yaw);
    this.sizeGroup(group);
    group.handle = this.handleOf(group);
    const pitch = B.radius * 2 + 0.03;
    const h = B.halfHeight * 2 + 0.006;
    let made = 0;
    for (let L = 0; L < layers.length; L++) {
      const m = layers[L];
      for (let a = 0; a < m; a++) {
        for (let b = 0; b < m; b++) {
          if (made >= need) break;
          const ox = (a - (m - 1) / 2) * pitch;
          const oz = (b - (m - 1) / 2) * pitch;
          const oy = B.halfHeight + 0.004 + L * h;
          // sky drops tumble; on the ground every drum stands upright in the group frame
          if (sky) _lq.setFromEuler(_e.set(Math.random() * 6, 0, Math.random() * 6));
          else _lq.identity();
          if (this.make(group, ox, oy, oz, _lq, vel, sky, kind !== 'one' && !sky && !vel)) made++;
        }
      }
    }
    if (!made) return null;
    if (o.frozen) this.freezeGroup(group, true);
    else {
      // nothing to stand on yet (far crosshair / map spawns): wait, disabled, until the terrain streams in
      const first = group.barrels[0];
      if (first && !this.groundBelow(first.cp, sky ? first.cp.y + 400 : 30)) for (const b of group.barrels) this.hold(b);
    }
    return group.handle;
  }

  /** One drum at offset (bx, by, bz) (group frame, scale 1), orientation lq in that frame. */
  private make(group: BarrelGroup, bx: number, by: number, bz: number, lq: THREE.Quaternion, vel: THREE.Vector3 | null, sky: boolean, sleep: boolean): boolean {
    const { ctx } = this;
    const B = XCFG.barrels;
    const world = ctx.physics.world;
    this.frame(group, bx, by, bz, lq, _p, _q);
    const x = _p.x, y = _p.y, z = _p.z;
    let body: RAPIER_T.RigidBody;
    let col: RAPIER_T.Collider;
    try {
      const bd = RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(x, y, z)
        .setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w })
        .setLinearDamping(0.05)
        .setAngularDamping(0.25)
        .setCanSleep(true)
        .setCcdEnabled(sky || !!vel);
      if (sleep) bd.setSleeping(true);
      if (vel) bd.setLinvel(vel.x, vel.y, vel.z);
      if (sky) bd.setAngvel({ x: (Math.random() - 0.5) * 3, y: (Math.random() - 0.5) * 2, z: (Math.random() - 0.5) * 3 });
      body = world.createRigidBody(bd);
      col = world.createCollider(
        RAPIER.ColliderDesc.cylinder(group.hh, group.r).setMass(group.mass).setFriction(0.8).setRestitution(0.12).setCollisionGroups(groups(G.PROP, G.ALL)),
        body,
      );
    } catch (err) {
      reportError('[explosives] barrel body failed', err);
      return false;
    }
    ctx.physics.tag(col, { kind: 'prop', material: 'metal', data: 'explosives.barrel' });
    (ctx as unknown as { physicsBudget?: { track?(b: RAPIER_T.RigidBody, o: { owner: string; priority: number }): void } }).physicsBudget?.track?.(body, { owner: 'explosives', priority: 2 });
    const b: Barrel = {
      slot: this.list.length, body, col: col.handle, dmg: null, group, bx, by, bz, lq: lq.clone(),
      pp: new THREE.Vector3(x, y, z), pq: _q.clone(), cp: new THREE.Vector3(x, y, z), cq: _q.clone(), lv: new THREE.Vector3(),
      awake: !sleep, dead: false, waiting: false, fate: FATE_CALM, fateT: 0, hits: 0, fireT: 0,
      hole: new THREE.Vector3(group.r, 0, 0), holeN: new THREE.Vector3(1, 0, 0), pending: -1, trail: null, proxy: null, heat: 0, rocket: false, grace: 0,
    };
    if (vel) b.lv.copy(vel);
    this.list.push(b);
    this.byCol.set(col.handle, b);
    group.barrels.push(b);
    group.live++;
    const dmg = ctx.damage;
    if (dmg) {
      try {
        b.dmg = dmg.register({
          kind: 'prop', material: 'metal', center: _p.set(x, y, z), radius: dmgRadius(group), hp: B.hp,
          resist: { bullet: 0.35, explosion: B.blastResist }, pushBody: body, owner: b, colliders: [col.handle],
          onHit: (_h, hit) => this.onHit(b, hit),
          onDestroyed: () => this.onDestroyed(b),
          onRestore: () => this.onRestore(b),
        });
      } catch (err) {
        reportError('[explosives] barrel D01 registration failed', err);
      }
    }
    return true;
  }

  private handleOf(g: BarrelGroup): SpawnHandle {
    const self = this;
    const pos = new THREE.Vector3();
    return {
      get alive() {
        return g.live > 0;
      },
      get position() {
        for (const b of g.barrels) if (!b.dead) return pos.copy(b.cp);
        return null;
      },
      despawn() {
        for (const b of g.barrels) if (!b.dead) self.remove(b);
      },
      scaled: true,
      rotated: true,
      setFrozen: (on: boolean) => self.freezeGroup(g, on),
      setPose: (p: THREE.Vector3, q: THREE.Quaternion) => self.poseGroup(g, p, q),
      setScale: (s: number | THREE.Vector3) => self.scaleGroup(g, s),
      bounds: (toFrame: THREE.Matrix4, out: THREE.Box3) => self.boundsGroup(g, toFrame, out),
    };
  }

  /** The cap makes room with the oldest loose barrel (an editor layout's drums go last). */
  private oldest(): Barrel {
    for (const b of this.list) if (!b.group.editor) return b;
    return this.list[0];
  }

  // ─────────────────────────────── G06 editor ops ───────────────────────────────
  /** A drum's LOCAL pose from its group frame: offset (scale 1) × the group's per-axis scale, rotated, placed. */
  private frame(g: BarrelGroup, bx: number, by: number, bz: number, lq: THREE.Quaternion, p: THREE.Vector3, q: THREE.Quaternion): void {
    p.set(bx * g.gs.x, by * g.gs.y, bz * g.gs.z).applyQuaternion(g.gq).add(g.gp);
    q.copy(g.gq).multiply(lq);
  }

  /**
   * The group's drum size at its scale. Drums stay ROUND (the collider is a cylinder): a stack's radius follows its
   * smaller horizontal axis so neighbours never overlap (a wider axis spreads the stack), a lone barrel takes the
   * footprint's mean. Mass by volume; the linear factor k scales the blast, fireball, puddle, debris and flame jets.
   */
  private sizeGroup(g: BarrelGroup): void {
    const s = g.gs;
    const rk = g.kind === 'one' ? Math.sqrt(s.x * s.z) : Math.min(s.x, s.z);
    const vol = rk * rk * s.y;
    g.r = g.br * rk;
    g.hh = g.bhh * s.y;
    g.mass = Math.max(0.2, g.bm * vol);
    g.mk = g.mass / g.bm;
    g.k = Math.cbrt(vol);
  }

  /** BUILD: every drum of the group disabled at its exact pose (fuses held); PLAY: live again, at rest. */
  private freezeGroup(g: BarrelGroup, on: boolean): void {
    g.frozen = on;
    let first: Barrel | null = null;
    for (const b of g.barrels) {
      if (b.dead) continue;
      first ??= b;
      const body = b.body;
      b.lv.set(0, 0, 0);
      if (on) {
        if (body.isValid()) {
          // where it is right now (an awake drum's cp is a step old)
          if (!b.waiting && body.isEnabled()) {
            body.translation(_t);
            body.rotation(_q);
            b.cp.copy(_t);
            b.cq.copy(_q);
          }
          body.setLinvel(_rz, false);
          body.setAngvel(_rz, false);
          body.setEnabled(false);
        }
        b.waiting = false; // frozen wins over the ground wait (PLAY checks the ground again)
        b.awake = false;
      } else if (body.isValid()) {
        body.setLinvel(_rz, false);
        body.setAngvel(_rz, false);
        body.setEnabled(true);
        body.wakeUp();
        b.awake = true;
        // settling / depenetration on the first steps is not a hard knock
        b.grace = Math.max(b.grace, XCFG.barrels.graceSteps);
      }
      b.pp.copy(b.cp);
      b.pq.copy(b.cq);
      if (b.dmg && !b.dmg.dead) b.dmg.setPose(b.cp);
    }
    if (!on && first && !this.groundBelow(first.cp, 30)) for (const b of g.barrels) this.hold(b);
  }

  /** Move the whole group rigidly: its placement point to p, its rotation to q (LOCAL). Live drums restart at rest. */
  private poseGroup(g: BarrelGroup, p: THREE.Vector3, q: THREE.Quaternion): void {
    g.gp.copy(p);
    g.gq.copy(q);
    for (const b of g.barrels) {
      if (b.dead) continue;
      this.frame(g, b.bx, b.by, b.bz, b.lq, b.cp, b.cq);
      b.pp.copy(b.cp);
      b.pq.copy(b.cq);
      b.lv.set(0, 0, 0);
      const body = b.body;
      if (body.isValid()) {
        body.setTranslation(b.cp, false);
        body.setRotation(b.cq, false);
        if (!g.frozen && !b.waiting) {
          body.setLinvel(_rz, false);
          body.setAngvel(_rz, false);
          body.wakeUp();
          b.grace = Math.max(b.grace, XCFG.barrels.graceSteps);
        }
      }
      if (b.dmg && !b.dmg.dead) b.dmg.setPose(b.cp);
    }
  }

  /** Re-size the group live: drum radius / height (colliders + mass), D01 bounds, offsets; then re-placed in its frame. */
  private scaleGroup(g: BarrelGroup, s: number | THREE.Vector3): void {
    const k = scaleOf(s, _gs);
    if (Math.abs(k.x - g.gs.x) < 1e-4 && Math.abs(k.y - g.gs.y) < 1e-4 && Math.abs(k.z - g.gs.z) < 1e-4) return;
    const r0 = g.r, hh0 = g.hh;
    g.gs.copy(k);
    this.sizeGroup(g);
    const world = this.ctx.physics.world;
    const dr = g.r / (r0 || 1), dh = g.hh / (hh0 || 1);
    for (const b of g.barrels) {
      if (b.dead) continue;
      const col = world.getCollider(b.col);
      if (col) {
        try {
          col.setRadius(g.r);
          col.setHalfHeight(g.hh);
          col.setMass(g.mass);
        } catch {
          /* removed under us */
        }
      }
      b.hole.set(b.hole.x * dr, b.hole.y * dh, b.hole.z * dr);
      b.dmg?.setBounds(dmgRadius(g));
    }
    this.poseGroup(g, g.gp, g.gq);
  }

  /** Exact bounds: every live drum's box corners (radius × half height × radius) through `toFrame`. */
  private boundsGroup(g: BarrelGroup, toFrame: THREE.Matrix4, out: THREE.Box3): void {
    const r = g.r, hh = g.hh;
    for (const b of g.barrels) {
      if (b.dead) continue;
      _cm.compose(b.cp, b.cq, _sc.set(1, 1, 1)).premultiply(toFrame);
      for (let i = 0; i < 8; i++) out.expandByPoint(_corner.set(i & 1 ? r : -r, i & 2 ? hh : -hh, i & 4 ? r : -r).applyMatrix4(_cm));
    }
  }

  // ─────────────────────────────── triggers ───────────────────────────────
  private onHit(b: Barrel, hit: DamageHit): void {
    // G06 BUILD (frozen): hits don't start leaks / rockets; a kill still arms it (the fuse waits for PLAY)
    if (b.dead || b.pending >= 0 || b.group.frozen) return;
    const k = hit.input.kind;
    // a blast shove is not a hard impact: it flies, and the LANDING sets it off
    if (k === 'explosion' || k === 'shake' || k === 'flood') b.grace = XCFG.barrels.graceSteps;
    if (k === 'bullet') {
      b.hits++;
      try {
        this.ctx.fx.sparks(hit.point, _v.copy(hit.dir).negate(), 0.6);
      } catch {
        /* fx */
      }
      if (b.fate === FATE_CALM) this.ignite(b, hit.point, hit.dir);
      else if (b.fate === FATE_LEAK && b.hits >= XCFG.barrels.bulletHits) this.kill(b);
    } else if (k === 'fire' || k === 'beam' || k === 'lava') {
      if (b.fate === FATE_CALM) this.ignite(b, hit.point, hit.dir);
    }
  }

  private onDestroyed(b: Barrel): void {
    if (b.dead || b.pending >= 0) return;
    const [a, c] = XCFG.barrels.delay;
    b.pending = this.clock + (b.fate === FATE_ROCKET ? 0 : a + (c - a) * Math.random());
    b.heat = 1;
  }

  private onRestore(b: Barrel): void {
    if (b.dead) return;
    b.pending = -1;
    b.heat = 0;
    b.hits = 0;
    b.fireT = 0;
    if (b.fate !== FATE_CALM) this.calm(b);
  }

  /** Set it off (through D01 so its death is counted; a blast follows after the cook-off delay). */
  kill(b: Barrel): void {
    if (b.dead || b.pending >= 0) return;
    if (b.dmg && !b.dmg.dead) b.dmg.kill();
    else this.onDestroyed(b);
  }

  /** A hole: 80 % leak (a flame jet shoves it, then it blows), 20 % rocket barrel. */
  private ignite(b: Barrel, point: THREE.Vector3, dir: THREE.Vector3): void {
    const B = XCFG.barrels;
    b.body.translation(_t);
    b.body.rotation(_q);
    _qi.copy(_q).invert();
    b.hole.copy(point).sub(_t).applyQuaternion(_qi);
    // keep the hole on the drum's side wall, its normal facing the shooter
    b.holeN.copy(dir).negate().applyQuaternion(_qi);
    b.holeN.y *= 0.3;
    if (b.holeN.lengthSq() < 1e-4) b.holeN.set(1, 0, 0);
    b.holeN.normalize();
    const g = b.group;
    b.hole.set(b.holeN.x * g.r, THREE.MathUtils.clamp(b.hole.y, -g.hh * 0.8, g.hh * 0.8), b.holeN.z * g.r);
    b.body.wakeUp();
    if (Math.random() < B.rocketChance) {
      this.rocket(b, dir);
      return;
    }
    b.fate = FATE_LEAK;
    b.fateT = B.leakS;
    b.heat = 0.4;
    this.stats.leaks++;
    this.trail(b, b.hole, 0.8, 0.5, 0.32 * fxK(g));
    this.sound.roar(this.cpNow(b), B.leakS, false);
  }

  /** ROCKET BARREL: the lid blows, it turns its closed bottom to the sky and flies on a jet of flame. */
  private rocket(b: Barrel, from: THREE.Vector3): void {
    const B = XCFG.barrels;
    const { ctx } = this;
    const g = b.group;
    const kf = fxK(g);
    b.fate = FATE_ROCKET;
    b.fateT = 0;
    b.rocket = true;
    b.heat = 0.8;
    this.stats.rockets++;
    // launch line: away from the shot, 50–72° up, a random swerve
    _v.set(from.x, 0, from.z);
    if (_v.lengthSq() < 1e-4) _v.set(Math.random() - 0.5, 0, Math.random() - 0.5);
    _v.normalize().applyAxisAngle(UP, (Math.random() - 0.5) * 1.2);
    const el = THREE.MathUtils.degToRad(50 + Math.random() * 22);
    _v2.set(_v.x * Math.cos(el), Math.sin(el), _v.z * Math.cos(el));
    // body −Y (the closed bottom) leads: rotate it onto the launch line
    _q.setFromUnitVectors(DOWN, _v2);
    b.body.setRotation(_q, true);
    b.cq.copy(_q);
    b.pq.copy(_q);
    b.body.setLinvel({ x: _v2.x * 5, y: _v2.y * 5, z: _v2.z * 5 }, true);
    _v.copy(_v2).multiplyScalar(B.rocketSpin / Math.max(1, g.k)); // a giant drum turns slower
    b.body.setAngvel({ x: _v.x + (Math.random() - 0.5) * 1.5, y: _v.y, z: _v.z + (Math.random() - 0.5) * 1.5 }, true);
    b.body.enableCcd(true);
    b.lv.set(_v2.x * 5, _v2.y * 5, _v2.z * 5);
    // the lid flies off the other way
    _p.copy(UP).multiplyScalar(g.hh).applyQuaternion(_q).add(this.cpNow(b));
    const deb = ctx.damage?.debris;
    if (deb) {
      const s = this.spawnTmp;
      s.position.copy(_p);
      s.half.set(g.r, 0.02 * kf, g.r);
      s.shape = 'cylinder';
      s.look = 'metal';
      s.color = 0x3a3d44;
      s.velocity.copy(_v2).multiplyScalar(-16).add(_v.set((Math.random() - 0.5) * 6, 6, (Math.random() - 0.5) * 6));
      s.angular.set((Math.random() - 0.5) * 30, (Math.random() - 0.5) * 30, (Math.random() - 0.5) * 30);
      s.hot = 0.6;
      deb.spawn(s);
    }
    try {
      ctx.fx.flash?.(_p.x, _p.y, _p.z, 10 * kf, 10, 12); // decay = a rate (1/s)
      ctx.fx.sparks(_p, _v.copy(_v2).negate(), Math.min(2, kf));
      ctx.fx.smoke(_p, 0.4 * kf);
    } catch {
      /* fx */
    }
    this.trail(b, _v.set(0, g.hh, 0), 1.6, 1.3, 0.6 * kf);
    this.sound.roar(_p, B.rocketS + 0.4, true);
  }

  private trail(b: Barrel, local: THREE.Vector3, fire: number, smoke: number, size: number): void {
    if (b.trail || !this.ctx.fx.attachTrail) return;
    const p = this.freeProxies.pop();
    if (!p) return;
    b.proxy = p;
    this.syncProxy(b, 1);
    try {
      b.trail = this.ctx.fx.attachTrail(p, local.clone(), { fire, smoke, size, cap: 6 });
    } catch {
      b.trail = null;
    }
  }

  private untrail(b: Barrel): void {
    b.trail?.stop();
    b.trail = null;
    if (b.proxy) {
      this.freeProxies.push(b.proxy);
      b.proxy = null;
    }
  }

  private calm(b: Barrel): void {
    b.fate = FATE_CALM;
    b.fateT = 0;
    this.untrail(b);
  }

  private cpNow(b: Barrel): THREE.Vector3 {
    return _t.copy(b.cp);
  }

  // ─────────────────────────────── blast ───────────────────────────────
  private blast(b: Barrel): void {
    const { ctx } = this;
    const B = XCFG.barrels;
    // its own vector: D01 / F01 callbacks run inside damage() and may use the module temps
    const pos = this.blastPos.copy(b.cp);
    const rocket = b.rocket;
    const g = b.group;
    // a scaled drum blows to scale (G06 editor: a 6 m barrel goes off like a fuel depot, a 10 cm one pops)
    const kb = Math.max(0.35, Math.min(4, g.k));
    const kd = Math.max(0.4, Math.min(3, g.k));
    const hh = g.hh;
    b.body.linvel(_v2);
    this.remove(b);
    this.stats.blasts++;
    if (this.stats.chainStart < 0 || this.clock - this.stats.chainStart > 6) {
      this.stats.chainStart = this.clock;
      this.stats.chainLen = 0;
    }
    this.stats.chainLen++;
    const def = BARREL_DEF;
    const radius = B.blastRadius * kb;
    // Δv = impulse ÷ 700: × kb keeps a 6 m drum's kick at ~100 m/s at its heart (× kb² would be 400)
    const impulse = B.blastImpulse * kb;
    def.hit.radius = radius;
    def.hit.impulse = impulse;
    def.hit.dp = B.blastDp * Math.min(kb, 3);
    def.hit.fx = kb < 0.6 ? 'small' : kb < 1.7 ? 'medium' : kb < 2.8 ? 'big' : 'huge';
    // big drums always get their own fireball (never merged into a small one, never over the 0.25 s cap)
    def.hit.merge = kb < 1.7 ? 5 : 0;
    const w = this.w();
    try {
      if (w) w.damage({ position: pos, radius, impulse, kind: 'explosion', source: 'explosives.barrel', dir: UP, normal: UP }, def, null, null);
      else if (ctx.damage) {
        ctx.damage.apply({ position: pos, radius, impulse: impulse / 700, kind: 'explosion', source: 'explosives.barrel', damage: def.hit.dp, legacyEvent: true });
        ctx.fx.explosionEx?.({ position: pos, radius: 4 * kb, kind: 'secondary', light: true });
      } else ctx.fx.explosion(pos, 0.8 * kb);
    } catch (err) {
      reportError('[explosives] barrel blast failed', err);
    }
    // the drum tears into hot plates; its lid goes up
    const deb = ctx.damage?.debris;
    if (deb) {
      const lvl = ctx.quality.level;
      const n = (lvl === 'low' ? 2 : lvl === 'high' ? 5 : 3) + (kb >= 1.7 ? 2 : 0);
      const s = this.spawnTmp;
      for (let i = 0; i < n + 1; i++) {
        const lid = i === n;
        const a = Math.random() * Math.PI * 2;
        _v.set(Math.cos(a), lid ? 2.2 : 0.3 + Math.random() * 0.9, Math.sin(a)).normalize();
        s.position.copy(pos).addScaledVector(_v, 0.3 * kd);
        s.shape = lid ? 'cylinder' : 'slab';
        if (lid) s.half.set(g.r, 0.02 * kd, g.r);
        else s.half.set((0.22 + Math.random() * 0.12) * kd, 0.02 * kd, (0.18 + Math.random() * 0.1) * kd);
        s.look = lid ? 'metal' : 'paint';
        s.color = lid ? 0x3a3d44 : i % 2 ? 0xe5462f : 0xffd23a;
        s.velocity.copy(_v).multiplyScalar(12 + Math.random() * 14).addScaledVector(_v2, 0.5);
        s.angular.set((Math.random() - 0.5) * 24, (Math.random() - 0.5) * 24, (Math.random() - 0.5) * 24);
        s.hot = 1;
        deb.spawn(s);
      }
    }
    // a burning fuel puddle where it stood: it cooks the next barrel (2 s in it)
    if (this.clock - this.lastPuddle > 0.15 || kb >= 1.7) {
      this.lastPuddle = this.clock;
      const gy = this.groundY(pos, 6 + hh);
      _v.set(pos.x, gy, pos.z);
      try {
        ctx.fx.fuelFire?.({ position: _v, size: B.puddle * kb, duration: B.puddleS, onWater: false });
        ctx.fx.scorch?.(_v, UP, 2.2 * kb);
      } catch {
        /* fx */
      }
      const o = this.spotHead * SPOT;
      this.spots[o] = pos.x;
      this.spots[o + 1] = gy;
      this.spots[o + 2] = pos.z;
      this.spots[o + 3] = this.clock + B.puddleS;
      this.spots[o + 4] = 2.4 * kb;
      this.spotHead = (this.spotHead + 1) % SPOTS;
    }
    if (!ctx.damage) this.fallbackChain(pos, B.blastRadius * 0.8 * kb);
    ctx.events.emit('explosives.barrel', { position: pos, rocket });
  }

  /** No D01: the blast sets off the barrels well inside it directly. */
  private fallbackChain(c: THREE.Vector3, r: number): void {
    for (const b of this.list) if (!b.dead && b.pending < 0 && b.cp.distanceToSquared(c) < r * r) this.onDestroyed(b);
  }

  private groundY(p: THREE.Vector3, depth = 6): number {
    _ray.set(p.x, p.y + 0.5, p.z);
    try {
      const h = this.ctx.physics.raycast(_ray, DOWN, depth, groups(G.ALL, G.WORLD));
      if (h) return _ray.y - h.toi;
    } catch {
      /* world */
    }
    try {
      return this.ctx.world.groundHeightAt(p.x, p.z);
    } catch {
      return p.y - 0.45;
    }
  }

  // ─────────────────────────────── removal ───────────────────────────────
  remove(b: Barrel): void {
    if (b.dead) return;
    const { ctx } = this;
    b.dead = true;
    b.group.live--;
    this.untrail(b);
    this.byCol.delete(b.col);
    (ctx as unknown as { physicsBudget?: { untrack?(b: RAPIER_T.RigidBody): void } }).physicsBudget?.untrack?.(b.body);
    try {
      b.dmg?.unregister();
    } catch {
      /* gone */
    }
    b.dmg = null;
    ctx.physics.removeBody(b.body);
    const list = this.list;
    const last = list.pop()!;
    if (last !== b) {
      list[b.slot] = last;
      last.slot = b.slot;
    }
  }

  clear(): void {
    while (this.list.length) this.remove(this.list[this.list.length - 1]);
    this.spots.fill(-1e9);
  }

  /** carReset (R, car teleports): every barrel but an editor layout's (R in an editor take keeps the scene). */
  clearLoose(): void {
    const list = this.list;
    // backwards: a swap-remove moves the (already kept) last drum into the freed slot
    for (let i = list.length - 1; i >= 0; i--) {
      const b = list[i];
      if (b && !b.group.editor) this.remove(b);
    }
    this.spots.fill(-1e9);
  }

  // ─────────────────────────────── ground wait ───────────────────────────────
  private groundBelow(p: THREE.Vector3, depth: number): boolean {
    _ray.set(p.x, p.y + 1, p.z);
    try {
      return !!this.ctx.physics.raycast(_ray, DOWN, depth + 1, groups(G.ALL, G.WORLD));
    } catch {
      return true;
    }
  }

  private hold(b: Barrel): void {
    if (b.waiting || b.dead || b.group.frozen) return;
    b.waiting = true;
    b.body.setEnabled(false);
  }

  // ─────────────────────────────── per fixed step ───────────────────────────────
  fixedUpdate(dt: number): void {
    this.clock += dt;
    const list = this.list;
    if (!list.length) return;
    const B = XCFG.barrels;
    // waiting for ground (2 Hz)
    this.waitAcc += dt;
    const waitCheck = this.waitAcc >= 0.5;
    if (waitCheck) this.waitAcc = 0;
    this.fireAcc += dt;
    const fireCheck = this.fireAcc >= 0.25;
    if (fireCheck) this.fireAcc = 0;
    for (let i = list.length - 1; i >= 0; i--) {
      const b = list[i];
      if (!b || b.dead) continue;
      if (b.group.frozen) {
        // G06 BUILD: fuses held (an armed drum goes off that much later, after PLAY); no leaks, flights or cooking
        if (b.pending >= 0) b.pending += dt;
        continue;
      }
      if (b.pending >= 0) {
        if (b.pending <= this.clock) this.blast(b);
        continue;
      }
      if (b.waiting) {
        if (waitCheck && this.groundBelow(b.cp, b.cp.y + 400)) {
          b.waiting = false;
          b.body.setEnabled(true);
          b.body.wakeUp();
        }
        continue;
      }
      if (b.fate === FATE_LEAK) {
        b.fateT -= dt;
        // the flame jet shoves it away from the hole (off-centre: it spins as it skids)
        b.body.rotation(_q);
        b.body.translation(_t);
        _v.copy(b.holeN).applyQuaternion(_q).multiplyScalar(-B.leakForce * b.group.mk * dt);
        _v2.copy(b.hole).applyQuaternion(_q).add(_t);
        b.body.applyImpulseAtPoint(_v, _v2, true);
        b.heat = Math.min(1, b.heat + dt * 0.4);
        if (b.fateT <= 0) this.kill(b);
      } else if (b.fate === FATE_ROCKET) {
        b.fateT += dt;
        if (b.fateT < B.rocketS) {
          // thrust along the drum toward its closed bottom; the spin keeps it on a corkscrew
          b.body.rotation(_q);
          _v.copy(DOWN).applyQuaternion(_q).multiplyScalar(B.rocketForce * b.group.mk * dt);
          b.body.applyImpulse(_v, true);
        } else if (b.trail) this.untrail(b);
        if (b.fateT > B.rocketS + 3) this.kill(b);
      } else if (fireCheck) this.cook(b, 0.25);
    }
  }

  /** Standing in a barrel fire: after fireS s it catches (leak / rocket). */
  private cook(b: Barrel, dt: number): void {
    const S = this.spots;
    let hot = false;
    const top = 1.5 + b.group.hh;
    for (let k = 0; k < SPOTS; k++) {
      const o = k * SPOT;
      if (S[o + 3] < this.clock) continue;
      const dx = b.cp.x - S[o], dz = b.cp.z - S[o + 2], dy = b.cp.y - S[o + 1];
      const rr = S[o + 4];
      if (dx * dx + dz * dz < rr * rr && dy > -1 && dy < top) {
        hot = true;
        break;
      }
    }
    if (!hot) {
      b.fireT = Math.max(0, b.fireT - dt);
      return;
    }
    b.fireT += dt;
    b.heat = Math.min(1, b.fireT / XCFG.barrels.fireS);
    if (b.fireT >= XCFG.barrels.fireS) {
      _v.set(Math.random() - 0.5, -0.2, Math.random() - 0.5);
      this.ignite(b, _v2.copy(b.cp).add(_v), _v.negate());
    }
  }

  // ─────────────────────────────── after the step ───────────────────────────────
  postStep(): void {
    const list = this.list;
    const B = XCFG.barrels;
    for (let i = list.length - 1; i >= 0; i--) {
      const b = list[i];
      if (!b || b.dead || b.waiting || b.group.frozen) continue;
      const body = b.body;
      if (body.isSleeping()) {
        if (b.awake) {
          b.awake = false;
          b.pp.copy(b.cp);
          b.pq.copy(b.cq);
          b.lv.set(0, 0, 0);
        }
        continue;
      }
      b.awake = true;
      b.pp.copy(b.cp);
      b.pq.copy(b.cq);
      body.translation(_t);
      b.cp.copy(_t);
      body.rotation(_q);
      b.cq.copy(_q);
      body.linvel(_v);
      const dvx = _v.x - b.lv.x, dvy = _v.y - b.lv.y, dvz = _v.z - b.lv.z;
      const dv2 = dvx * dvx + dvy * dvy + dvz * dvz;
      b.lv.copy(_v);
      if (b.grace > 0) b.grace--;
      else if (b.pending < 0) {
        if (b.fate === FATE_ROCKET) {
          // a rocket barrel goes off where it lands (or hits anything)
          if (b.fateT > 0.35 && dv2 > 36) this.kill(b);
        } else if (dv2 > B.impactDv * B.impactDv) this.kill(b);
      }
      if (b.cp.y < -1000) this.remove(b);
    }
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  update(alpha: number): void {
    const near = this.near, far = this.far;
    if (!near || !far) return;
    const list = this.list;
    const n = list.length;
    if (!n) {
      if (near.visible || far.visible) {
        near.count = far.count = 0;
        near.visible = far.visible = false;
      }
      return;
    }
    // the 16 nearest cast shadows: the 16th smallest distance is the threshold
    const cam = this.ctx.engine.camera.position;
    const K = Math.min(XCFG.barrels.shadows | 0, 32);
    const d2 = this.d2;
    let thr = Infinity;
    if (n > K && K > 0) {
      const best = this.nearSet;
      let m = 0;
      for (let i = 0; i < n && i < d2.length; i++) {
        const d = list[i].cp.distanceToSquared(cam);
        d2[i] = d;
        // insertion into the K smallest (sorted ascending)
        if (m < K) {
          let j = m++;
          while (j > 0 && best[j - 1] > d) {
            best[j] = best[j - 1];
            j--;
          }
          best[j] = d;
        } else if (d < best[K - 1]) {
          let j = K - 1;
          while (j > 0 && best[j - 1] > d) {
            best[j] = best[j - 1];
            j--;
          }
          best[j] = d;
        }
      }
      thr = best[K - 1];
    } else for (let i = 0; i < n && i < d2.length; i++) d2[i] = 0;
    let nn = 0, nf = 0;
    const now = this.clock;
    for (let i = 0; i < n; i++) {
      const b = list[i];
      const a = b.awake && !b.waiting ? alpha : 1;
      _p.lerpVectors(b.pp, b.cp, a);
      _q.slerpQuaternions(b.pq, b.cq, a);
      // a scaled group's drums: the shared geometry stretched to its radius / height
      const g = b.group;
      const sr = g.r / this.geoR;
      _m.compose(_p, _q, _sc.set(sr, g.hh / this.geoHH, sr));
      const toNear = K > 0 && d2[i] <= thr && nn < 64;
      const mesh = toNear ? near : far;
      const idx = toNear ? nn++ : nf++;
      if (idx >= 64) continue;
      mesh.setMatrixAt(idx, _m);
      // heat: a pulsing orange glow while it leaks / cooks / is about to go
      const h = b.pending >= 0 ? 1 : b.heat;
      if (h > 0.01) {
        const pulse = 0.75 + 0.25 * Math.sin(now * 18 + i);
        _c.setRGB(1 + 1.4 * h * pulse, 1 + 0.5 * h * pulse, 1 + 0.1 * h);
      } else _c.setRGB(1, 1, 1);
      mesh.setColorAt(idx, _c);
      if (b.proxy) this.syncProxy(b, a);
      // D01 follows the moving drum (once per frame; it re-buckets only on a cell change)
      if (b.awake && b.dmg && !b.dmg.dead) b.dmg.setPose(b.cp);
    }
    finish(near, nn);
    finish(far, nf);
  }

  private syncProxy(b: Barrel, a: number): void {
    const p = b.proxy;
    if (!p) return;
    p.position.lerpVectors(b.pp, b.cp, a);
    p.quaternion.slerpQuaternions(b.pq, b.cq, a);
    p.updateMatrixWorld(true);
  }

  /** Floating origin: cached positions and fire spots (bodies are moved by core). */
  shift(dx: number, dz: number): void {
    const n = ++this.shiftN;
    for (const b of this.list) {
      const g = b.group;
      if (g.shifted !== n) {
        g.shifted = n;
        g.gp.x -= dx;
        g.gp.z -= dz;
      }
      b.pp.x -= dx;
      b.pp.z -= dz;
      b.cp.x -= dx;
      b.cp.z -= dz;
    }
    for (let k = 0; k < SPOTS; k++) {
      this.spots[k * SPOT] -= dx;
      this.spots[k * SPOT + 2] -= dz;
    }
  }

  /** The barrel nearest to p (LOCAL) within r, for commands / setups. */
  nearest(p: THREE.Vector3, r: number): THREE.Vector3 | null {
    let best: Barrel | null = null;
    let bd = r * r;
    for (const b of this.list) {
      const d = b.cp.distanceToSquared(p);
      if (d < bd) {
        bd = d;
        best = b;
      }
    }
    return best ? best.cp : null;
  }

  /** Set off the barrel nearest to p (agent: "barrels boom"). */
  ignite1(p: THREE.Vector3): boolean {
    let best: Barrel | null = null;
    let bd = Infinity;
    for (const b of this.list) {
      if (b.dead || b.pending >= 0) continue;
      const d = b.cp.distanceToSquared(p);
      if (d < bd) {
        bd = d;
        best = b;
      }
    }
    if (!best) return false;
    this.kill(best);
    return true;
  }

  info(): Record<string, unknown> {
    let leaking = 0, rockets = 0, waiting = 0, frozen = 0, editor = 0;
    for (const b of this.list) {
      if (b.fate === FATE_LEAK) leaking++;
      if (b.fate === FATE_ROCKET) rockets++;
      if (b.waiting) waiting++;
      if (b.group.frozen) frozen++;
      if (b.group.editor) editor++;
    }
    return { live: this.list.length, cap: this.cap(), leaking, flying: rockets, waiting, frozen, editor, ...this.stats };
  }
}

function finish(mesh: THREE.InstancedMesh, c: number): void {
  mesh.count = Math.min(c, 64);
  mesh.visible = c > 0;
  if (!c) return;
  mesh.instanceMatrix.clearUpdateRanges();
  mesh.instanceMatrix.needsUpdate = true;
  if (mesh.instanceColor) {
    mesh.instanceColor.clearUpdateRanges();
    mesh.instanceColor.needsUpdate = true;
  }
}

/** D01 bounds sphere of a drum (0.55 m at scale 1: blastResist is tuned to it). */
function dmgRadius(g: BarrelGroup): number {
  return Math.max(g.hh, g.r) + 0.1 * g.k;
}

/** Visual size factor of a group's fx (flame jets, lids, sparks): its linear size, kept sane. */
function fxK(g: BarrelGroup): number {
  return Math.max(0.4, Math.min(4, g.k));
}
