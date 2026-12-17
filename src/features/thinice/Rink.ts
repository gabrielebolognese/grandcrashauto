import * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import type { GameContext } from '../../game/contracts';
import { G, RAPIER as R, groups } from '../../core/Physics';
import { libMaterial, sharedBasic, sharedStandard } from '../../core/materials';
import { Rng } from '../../core/rng';
import { CONFIG } from '../../config';
import { lookAppearance } from '../../npc/appearance';
import { EXT, PART, STYLE } from '../../npc/model';
import type { CharacterHandle } from '../characters/types';
import '../characters/types';
import '../ragdolls/types';
import type { DestructibleHandle } from '../damage/types';
import { BROKEN, type Sheet } from './Sheet';
import { RINK_CR, RINK_HL, RINK_HW } from './shader';
import { goalHorn } from './sound';

/**
 * T6-N05-b · a hockey rink painted into a frozen lake (the lines live in the ice shader: `uRink`, so a broken tile
 * takes its paint with it): rounded boards (InstancedMesh sections, each a fixed collider + a D01 'prop' wood
 * handle: crash through them), two goals with nets, four floodlight masts, team benches, and a game: two teams of
 * three C01 players (red / blue jerseys + helmets) chasing a real Rapier puck (CCD, tiny mass: a car sends it
 * flying), shots, passes, goals with a horn, faceoffs. Players hit by a car / on a breaking tile → C03 ragdolls.
 * Rink space (u along the length, v across) = the rink group's local (x, z); the group is a child of the sheet group.
 */

const GOAL_U = 26.6;
const GOAL_HALF = 0.92;
const GOAL_DEPTH = 1.1;
const GOAL_H = 1.22;
const BOARD_H = 1.1;

const _m = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _e = new THREE.Euler();
const _hv = new THREE.Vector3();
const _hc = new THREE.Vector3();
const _t = { x: 0, y: 0, z: 0 };
const _lv = { x: 0, y: 0, z: 0 };
const _rot = { x: 0, y: 0, z: 0, w: 1 };
const _uv = { u: 0, v: 0 };
const _ct = { x: 0, y: 0, z: 0 };
const _cv = { x: 0, y: 0, z: 0 };
const Y = new THREE.Vector3(0, 1, 0);

function colored(g: THREE.BufferGeometry, hex: number): THREE.BufferGeometry {
  const ng = g.index ? g.toNonIndexed() : g;
  if (ng !== g) g.dispose();
  const c = new THREE.Color(hex);
  const n = ng.attributes.position.count;
  const a = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    a[i * 3] = c.r;
    a[i * 3 + 1] = c.g;
    a[i * 3 + 2] = c.b;
  }
  ng.setAttribute('color', new THREE.BufferAttribute(a, 3));
  ng.deleteAttribute('uv');
  return ng;
}

function merge(parts: THREE.BufferGeometry[]): THREE.BufferGeometry {
  let n = 0;
  for (const p of parts) n += p.attributes.position.count;
  const pos = new Float32Array(n * 3);
  const nor = new Float32Array(n * 3);
  const col = new Float32Array(n * 3);
  let o = 0;
  for (const p of parts) {
    pos.set(p.attributes.position.array as Float32Array, o * 3);
    nor.set(p.attributes.normal.array as Float32Array, o * 3);
    col.set(p.attributes.color.array as Float32Array, o * 3);
    o += p.attributes.position.count;
    p.dispose();
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  g.computeBoundingSphere();
  return g;
}

let boardGeo: THREE.BufferGeometry | null = null;

/** One board section, 1 m long on X (scaled per instance), thickness on Z: yellow kick plate, white, red cap. */
function boardGeometry(): THREE.BufferGeometry {
  if (boardGeo) return boardGeo;
  const kick = colored(new THREE.BoxGeometry(1, 0.22, 0.16).translate(0, 0.11, 0), 0xf2c230);
  const wall = colored(new THREE.BoxGeometry(1, BOARD_H - 0.3, 0.14).translate(0, 0.22 + (BOARD_H - 0.3) / 2, 0), 0xf4f6f8);
  const cap = colored(new THREE.BoxGeometry(1, 0.08, 0.24).translate(0, BOARD_H - 0.04, 0), 0xc8202c);
  const ad = colored(new THREE.BoxGeometry(0.62, 0.36, 0.01).translate(0, 0.62, 0.076), 0x2a62c8);
  boardGeo = merge([kick, wall, cap, ad]);
  return boardGeo;
}

interface Section {
  slot: number;
  u: number;
  v: number;
  phi: number; // local yaw of the section (X along the boards)
  len: number;
  tile: number;
  col: number; // collider handle, NaN = none
  d01: DestructibleHandle | null;
  /** -1 standing, ≥ 0 seconds falling / flying, -2 gone */
  t: number;
  vy: number;
  du: number;
  dv: number;
}

interface Player {
  h: CharacterHandle;
  team: 0 | 1;
  goalie: boolean;
  u: number;
  v: number;
  vu: number;
  vv: number;
  yaw: number; // world yaw
  cool: number;
  cheer: number;
  gone: boolean;
}

export class Rink {
  readonly group = new THREE.Group();
  readonly cx: number;
  readonly cz: number;
  readonly theta: number;
  private ux: number;
  private uz: number;
  private vx: number;
  private vz: number;
  private boards: THREE.InstancedMesh | null = null;
  private props: THREE.Mesh | null = null;
  private lamps: THREE.Mesh | null = null;
  private puckMesh: THREE.Mesh | null = null;
  private puck = NaN; // body handle
  private goalCols: number[] = [];
  readonly sections: Section[] = [];
  readonly players: Player[] = [];
  readonly score: [number, number] = [0, 0];
  private resetT = -1;
  private checkT = 0;
  private goalT = 0;
  private time = 0;
  /** live while the centre ice stands */
  alive = true;

  constructor(private ctx: GameContext, private sheet: Sheet, cx: number, cz: number, theta: number) {
    this.cx = cx;
    this.cz = cz;
    this.theta = theta;
    this.ux = Math.cos(theta);
    this.uz = -Math.sin(theta);
    this.vx = Math.sin(theta);
    this.vz = Math.cos(theta);
    this.group.name = 'thinice.rink';
    this.group.userData.owner = 'thinice';
  }

  /** Does the rink (plus a margin, m) cover this ABSOLUTE point? */
  covers(ax: number, az: number, margin: number): boolean {
    this.toRink(ax, az, _uv);
    return Math.abs(_uv.u) < RINK_HL + margin && Math.abs(_uv.v) < RINK_HW + margin;
  }

  private toRink(ax: number, az: number, out: { u: number; v: number }): void {
    const dx = ax - this.cx;
    const dz = az - this.cz;
    out.u = dx * this.ux + dz * this.uz;
    out.v = dx * this.vx + dz * this.vz;
  }

  private absX(u: number, v: number): number {
    return this.cx + u * this.ux + v * this.vx;
  }
  private absZ(u: number, v: number): number {
    return this.cz + u * this.uz + v * this.vz;
  }

  /** Every 4 m over the rink + margin is standing ice of this sheet (ABSOLUTE centre, axis angle). */
  static fits(s: Sheet, cx: number, cz: number, theta: number): boolean {
    const ux = Math.cos(theta), uz = -Math.sin(theta), vx = Math.sin(theta), vz = Math.cos(theta);
    for (let u = -RINK_HL - 6; u <= RINK_HL + 6; u += 4) {
      for (let v = -RINK_HW - 6; v <= RINK_HW + 6; v += 4) {
        const k = s.tileAtAbs(cx + u * ux + v * vx, cz + u * uz + v * vz);
        if (k < 0 || s.state[k] === BROKEN || s.shore[k] < 0.04) return false;
      }
    }
    return true;
  }

  build(): void {
    const s = this.sheet;
    const ctx = this.ctx;
    this.group.position.set(this.cx - s.ax0, 0, this.cz - s.az0);
    this.group.rotation.y = this.theta;
    s.group.add(this.group);
    s.uniforms.uRink.value.set(this.cx, this.cz, this.theta, 1);
    const mat = libMaterial('vc.flat', ctx);
    // ── the boards: a rounded rectangle walked in ~2 m sections
    const hl = RINK_HL, hw = RINK_HW, cr = RINK_CR;
    const runs: { kind: 'line' | 'arc'; a: number[]; len: number }[] = [
      { kind: 'line', a: [-(hl - cr), hw, hl - cr, hw], len: 2 * (hl - cr) },
      { kind: 'line', a: [hl - cr, -hw, -(hl - cr), -hw], len: 2 * (hl - cr) },
      { kind: 'line', a: [hl, hw - cr, hl, -(hw - cr)], len: 2 * (hw - cr) },
      { kind: 'line', a: [-hl, -(hw - cr), -hl, hw - cr], len: 2 * (hw - cr) },
    ];
    const corners = [[hl - cr, hw - cr, 0], [hl - cr, -(hw - cr), -Math.PI / 2], [-(hl - cr), -(hw - cr), Math.PI], [-(hl - cr), hw - cr, Math.PI / 2]];
    for (const [cu, cv, a0] of corners) runs.push({ kind: 'arc', a: [cu, cv, a0], len: (cr * Math.PI) / 2 });
    const list: { u: number; v: number; phi: number; len: number }[] = [];
    for (const r of runs) {
      const n = Math.max(1, Math.round(r.len / 2));
      const L = r.len / n;
      for (let i = 0; i < n; i++) {
        const f = (i + 0.5) / n;
        if (r.kind === 'line') {
          const [u0, v0, u1, v1] = r.a;
          const tu = u1 - u0, tv = v1 - v0;
          list.push({ u: u0 + tu * f, v: v0 + tv * f, phi: Math.atan2(-tv, tu), len: L * 1.03 });
        } else {
          const [cu, cv, a0] = r.a;
          const a = a0 + f * (Math.PI / 2);
          // the arc runs from a0 to a0 + 90°, the point at (cos a, sin a), the tangent (-sin a, cos a)
          list.push({ u: cu + Math.cos(a) * cr, v: cv + Math.sin(a) * cr, phi: Math.atan2(-Math.cos(a), -Math.sin(a)), len: L * 1.06 });
        }
      }
    }
    const geo = boardGeometry();
    this.boards = new THREE.InstancedMesh(geo, mat, list.length);
    const ph = ctx.physics;
    const o = ctx.origin.offset;
    for (let i = 0; i < list.length; i++) {
      const b = list[i];
      _q.setFromAxisAngle(Y, b.phi);
      _m.compose(_p.set(b.u, 0, b.v), _q, _s.set(b.len, 1, 1));
      this.boards.setMatrixAt(i, _m);
      const ax = this.absX(b.u, b.v);
      const az = this.absZ(b.u, b.v);
      const sec: Section = { slot: i, u: b.u, v: b.v, phi: b.phi, len: b.len, tile: s.tileAtAbs(ax, az), col: NaN, d01: null, t: -1, vy: 0, du: 0, dv: 0 };
      // collider (world yaw = rink + section)
      _q.setFromAxisAngle(Y, this.theta + b.phi);
      _rot.x = _q.x; _rot.y = _q.y; _rot.z = _q.z; _rot.w = _q.w;
      const c = ph.world.createCollider(
        R.ColliderDesc.cuboid(b.len / 2, BOARD_H / 2 + 0.1, 0.16)
          .setTranslation(ax - o.x, s.top + BOARD_H / 2, az - o.z)
          .setRotation(_rot)
          .setFriction(0.3)
          .setRestitution(0.55)
          .setCollisionGroups(groups(G.WORLD)),
      );
      ph.tag(c, { kind: 'staticProp', material: 'wood' });
      sec.col = c.handle;
      const d = ctx.damage;
      if (d) {
        sec.d01 = d.register({
          kind: 'prop', material: 'wood', center: _hc.set(ax - o.x, s.top + 0.6, az - o.z), half: _hv.set(b.len / 2, 0.6, 0.15),
          yaw: this.theta + b.phi, hp: 35, colliders: [c.handle], noTarget: true,
          onHit: () => {},
          onDestroyed: (_h, hit) => this.blowSection(sec, hit?.dir ?? null),
        });
      }
      this.sections.push(sec);
    }
    this.boards.userData.owner = 'thinice';
    this.boards.castShadow = true;
    this.boards.receiveShadow = true;
    this.boards.frustumCulled = false;
    this.group.add(this.boards);
    // ── goals, masts, benches (one merged mesh) + the lamp heads (always bright)
    const parts: THREE.BufferGeometry[] = [];
    const lampParts: THREE.BufferGeometry[] = [];
    for (const sg of [1, -1]) {
      const gu = GOAL_U * sg;
      const back = gu + GOAL_DEPTH * sg;
      for (const sv of [-1, 1]) {
        parts.push(colored(new THREE.CylinderGeometry(0.05, 0.05, GOAL_H, 6).translate(gu, GOAL_H / 2, GOAL_HALF * sv), 0xd0202a));
        parts.push(colored(new THREE.BoxGeometry(GOAL_DEPTH, GOAL_H * 0.9, 0.025).translate((gu + back) / 2, GOAL_H * 0.45, GOAL_HALF * sv), 0xe8ecef));
        parts.push(colored(new THREE.BoxGeometry(GOAL_DEPTH, 0.05, 0.05).translate((gu + back) / 2, 0.03, GOAL_HALF * sv), 0xd0202a));
      }
      parts.push(colored(new THREE.CylinderGeometry(0.05, 0.05, GOAL_HALF * 2, 6).rotateX(Math.PI / 2).translate(gu, GOAL_H, 0), 0xd0202a));
      parts.push(colored(new THREE.BoxGeometry(0.025, GOAL_H * 0.9, GOAL_HALF * 2).translate(back, GOAL_H * 0.45, 0), 0xe8ecef));
      parts.push(colored(new THREE.BoxGeometry(GOAL_DEPTH, 0.025, GOAL_HALF * 2).translate((gu + back) / 2, GOAL_H * 0.92, 0), 0xdde2e6));
      // the goal light on a short post behind the boards
      parts.push(colored(new THREE.CylinderGeometry(0.06, 0.06, 2.4, 6).translate(sg * (hl + 0.8), 1.2, 0), 0x50545c));
      lampParts.push(colored(new THREE.SphereGeometry(0.28, 8, 6).translate(sg * (hl + 0.8), 2.55, 0), 0xff3030));
    }
    // floodlight masts at the corners, heads leaning in
    for (const su of [-1, 1]) {
      for (const sv of [-1, 1]) {
        const mu = su * (hl + 4);
        const mv = sv * (hw + 4);
        parts.push(colored(new THREE.CylinderGeometry(0.14, 0.22, 13, 7).translate(mu, 6.5, mv), 0x6a707a));
        parts.push(colored(new THREE.BoxGeometry(2.6, 0.18, 0.18).rotateY(Math.atan2(sv, -su) + Math.PI / 2).translate(mu, 13, mv), 0x6a707a));
        const head = new THREE.BoxGeometry(2.3, 0.7, 0.35);
        head.rotateX(0.5);
        head.rotateY(Math.atan2(-su, -sv));
        lampParts.push(colored(head.translate(mu - su * 0.4, 13.3, mv - sv * 0.4), 0xfff4d8));
      }
    }
    // team benches along one long side, outside the boards
    for (const sb of [-1, 1]) {
      parts.push(colored(new THREE.BoxGeometry(9, 0.45, 0.6).translate(sb * 8, 0.45, hw + 1.6), sb < 0 ? 0x9a2028 : 0x24489a));
      parts.push(colored(new THREE.BoxGeometry(9, 1.2, 0.12).translate(sb * 8, 0.6, hw + 2.1), 0x3a3e46));
    }
    this.props = new THREE.Mesh(merge(parts), mat);
    this.props.userData.owner = 'thinice';
    this.props.castShadow = true;
    this.props.receiveShadow = true;
    this.group.add(this.props);
    this.lamps = new THREE.Mesh(merge(lampParts), sharedBasic({ color: 0xffffff, vertexColors: true }));
    this.lamps.userData.owner = 'thinice';
    this.group.add(this.lamps);
    // goal frames as colliders (back, sides, top) so the puck can go in and stay in
    for (const sg of [1, -1]) {
      const gu = GOAL_U * sg;
      const back = gu + GOAL_DEPTH * sg;
      this.goalCol((gu + back) / 2, GOAL_HALF, GOAL_DEPTH / 2, 0.04);
      this.goalCol((gu + back) / 2, -GOAL_HALF, GOAL_DEPTH / 2, 0.04);
      this.goalCol(back, 0, 0.04, GOAL_HALF);
    }
    this.makePuck();
    this.makePlayers();
  }

  private goalCol(u: number, v: number, hu: number, hv: number): void {
    const s = this.sheet;
    const o = this.ctx.origin.offset;
    _q.setFromAxisAngle(Y, this.theta);
    _rot.x = _q.x; _rot.y = _q.y; _rot.z = _q.z; _rot.w = _q.w;
    const c = this.ctx.physics.world.createCollider(
      R.ColliderDesc.cuboid(hu, GOAL_H / 2, hv)
        .setTranslation(this.absX(u, v) - o.x, s.top + GOAL_H / 2, this.absZ(u, v) - o.z)
        .setRotation(_rot)
        .setRestitution(0.1)
        .setCollisionGroups(groups(G.WORLD)),
    );
    this.ctx.physics.tag(c, { kind: 'staticProp', material: 'metal' });
    this.goalCols.push(c.handle);
  }

  // ─────────────────────────────── the puck ───────────────────────────────
  private makePuck(): void {
    const s = this.sheet;
    const o = this.ctx.origin.offset;
    const w = this.ctx.physics.world;
    const b = w.createRigidBody(
      R.RigidBodyDesc.dynamic()
        .setTranslation(this.cx - o.x, s.top + 0.1, this.cz - o.z)
        .setCcdEnabled(true)
        .setLinearDamping(0.12)
        .setAngularDamping(0.6)
        .enabledRotations(false, true, false),
    );
    const c = w.createCollider(
      R.ColliderDesc.cylinder(0.045, 0.16).setDensity(140).setFriction(0.02).setRestitution(0.45).setCollisionGroups(groups(G.DEBRIS)),
      b,
    );
    this.ctx.physics.tag(c, { kind: 'debris', material: 'plastic' });
    this.puck = b.handle;
    const m = new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.16, 0.09, 12), sharedStandard({ color: 0x15161a, roughness: 0.6 }));
    m.name = 'thinice.puck';
    m.userData.owner = 'thinice';
    m.castShadow = true;
    this.puckMesh = m;
    this.ctx.engine.scene.add(m);
  }

  private puckBody(): RAPIER.RigidBody | null {
    return Number.isNaN(this.puck) ? null : this.ctx.physics.world.getRigidBody(this.puck);
  }

  /** Faceoff: the puck back on the centre dot. */
  private faceoff(): void {
    const b = this.puckBody();
    const s = this.sheet;
    if (!b) return;
    const k = s.tileAtAbs(this.cx, this.cz);
    if (k < 0 || s.state[k] === BROKEN) {
      this.alive = false;
      return;
    }
    const o = this.ctx.origin.offset;
    _t.x = this.cx - o.x;
    _t.y = s.top + 0.6;
    _t.z = this.cz - o.z;
    b.setTranslation(_t, true);
    _lv.x = (Math.random() - 0.5) * 2;
    _lv.y = 0;
    _lv.z = (Math.random() - 0.5) * 2;
    b.setLinvel(_lv, true);
    for (const p of this.players) {
      if (p.gone) continue;
      p.u = p.goalie ? (p.team === 0 ? -GOAL_U + 1.2 : GOAL_U - 1.2) : (p.team === 0 ? -1 : 1) * (2 + Math.random() * 8);
      p.v = p.goalie ? 0 : (Math.random() - 0.5) * 14;
      p.vu = p.vv = 0;
    }
  }

  // ─────────────────────────────── the players ───────────────────────────────
  private makePlayers(): void {
    const chars = this.ctx.characters;
    if (!chars) return;
    const rng = Rng.from(CONFIG.game.seed, this.sheet.id, 4411);
    const bit = (b: number) => 2 ** b;
    for (let i = 0; i < 6; i++) {
      const team = (i % 2) as 0 | 1;
      const goalie = i < 2;
      let h: CharacterHandle;
      try {
        h = chars.create({ seed: (rng.next() * 1e9) >>> 0, rubberneck: false });
      } catch {
        return;
      }
      const a = lookAppearance('random', rng);
      a.flags &= ~(bit(PART.hairLong) | bit(PART.hairBun) | bit(PART.hairPony) | bit(PART.cap) | bit(PART.sunHat) | bit(PART.glasses) | bit(PART.bag) | bit(PART.backpack));
      a.flags |= bit(PART.jacket) | bit(STYLE.sleeves) | bit(STYLE.longSleeves) | bit(STYLE.trousers);
      a.top = team === 0 ? (goalie ? 0x7a1018 : 0xc8202c) : goalie ? 0x14306e : 0x2a5ad0;
      a.inner = 0xf4f4f4;
      a.bottom = 0x1a1c22;
      a.shoes = 0x101014;
      a.acc = team === 0 ? 0xc8202c : 0x2a5ad0;
      a.ext = (a.ext ?? 0) | bit(EXT.helmet);
      h.setLook?.(a);
      const p: Player = { h, team, goalie, u: 0, v: 0, vu: 0, vv: 0, yaw: 0, cool: 0, cheer: 0, gone: false };
      this.players.push(p);
    }
    this.faceoff();
  }

  /** A player goes down: a C03 ragdoll with this velocity (LOCAL), the handle back to the pool. */
  private fall(p: Player, vx: number, vy: number, vz: number): void {
    if (p.gone) return;
    p.gone = true;
    const o = this.ctx.origin.offset;
    const x = this.absX(p.u, p.v) - o.x;
    const z = this.absZ(p.u, p.v) - o.z;
    p.h.dispose();
    this.ctx.ragdolls?.launch({ from: { x, y: this.sheet.top, z, yaw: p.yaw }, velocity: { x: vx, y: vy, z: vz }, conscious: true });
  }

  /** A blast (LOCAL centre): players thrown, the puck too. */
  blast(x: number, z: number, r: number): void {
    const o = this.ctx.origin.offset;
    for (const p of this.players) {
      if (p.gone) continue;
      const px = this.absX(p.u, p.v) - o.x;
      const pz = this.absZ(p.u, p.v) - o.z;
      const dx = px - x;
      const dz = pz - z;
      const d = Math.sqrt(dx * dx + dz * dz);
      if (d < r) {
        const k = (1 - d / r) * 14 + 3;
        this.fall(p, (dx / Math.max(0.5, d)) * k, 4 + k * 0.4, (dz / Math.max(0.5, d)) * k);
      }
    }
  }

  // ─────────────────────────────── sections ───────────────────────────────
  private dropSectionCollider(sec: Section): void {
    if (!Number.isNaN(sec.col)) {
      const w = this.ctx.physics.world;
      const c = w.getCollider(sec.col);
      if (c) w.removeCollider(c, false);
      sec.col = NaN;
    }
    if (sec.d01) {
      const d = sec.d01;
      sec.d01 = null;
      if (!d.dead) d.unregister();
    }
  }

  /** D01 killed it (a car through the boards, a blast): it flies off in the hit direction, splinters. */
  private blowSection(sec: Section, dir: THREE.Vector3 | null): void {
    if (sec.t !== -1) return;
    sec.d01 = null;
    this.dropSectionCollider(sec);
    sec.t = 0;
    sec.vy = 4 + Math.random() * 3;
    // the hit direction into rink space (default: outward)
    let du = sec.u, dv = sec.v;
    if (dir) {
      du = dir.x * this.ux + dir.z * this.uz;
      dv = dir.x * this.vx + dir.z * this.vz;
    }
    const L = Math.max(0.01, Math.sqrt(du * du + dv * dv));
    sec.du = (du / L) * 7;
    sec.dv = (dv / L) * 7;
    const o = this.ctx.origin.offset;
    _p.set(this.absX(sec.u, sec.v) - o.x, this.sheet.top + 0.6, this.absZ(sec.u, sec.v) - o.z);
    this.ctx.damage?.debris.burst(_p, { count: 6, size: 0.35, look: 'wood', color: 0xf4f6f8, speed: 8 });
  }

  /** Its tile broke: it tips into the water. */
  private sinkSection(sec: Section): void {
    if (sec.t !== -1) return;
    this.dropSectionCollider(sec);
    sec.t = 0;
    sec.vy = 0;
    sec.du = sec.dv = 0;
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  update(dt: number): void {
    const s = this.sheet;
    if (!s.ready || !this.boards) return;
    this.time += dt;
    const o = this.ctx.origin.offset;
    // sections: tile checks (4 Hz), flying / sinking ones
    this.checkT -= dt;
    const check = this.checkT <= 0;
    if (check) this.checkT = 0.25;
    let moved = false;
    for (const sec of this.sections) {
      if (sec.t === -1) {
        if (check && (s.thawing || sec.tile < 0 || s.state[sec.tile] === BROKEN)) this.sinkSection(sec);
        continue;
      }
      if (sec.t < 0) continue;
      sec.t += dt;
      moved = true;
      const fly = sec.du !== 0 || sec.dv !== 0;
      const T = sec.t;
      let y: number;
      if (fly) {
        sec.u += sec.du * dt;
        sec.v += sec.dv * dt;
        sec.du *= 1 - Math.min(1, dt * 1.2);
        sec.dv *= 1 - Math.min(1, dt * 1.2);
        y = Math.max(-1.2, sec.vy * T - 4.9 * T * T);
      } else y = -T * T * 1.6;
      _e.set(Math.min(1.4, T * (fly ? 2.5 : 0.9)), sec.phi, fly ? T * 1.7 : 0);
      _q.setFromEuler(_e);
      const gone = T > (fly ? 2.6 : 2.2);
      _m.compose(_p.set(sec.u, y, sec.v), _q, gone ? _s.set(0, 0, 0) : _s.set(sec.len, 1, 1));
      this.boards.setMatrixAt(sec.slot, _m);
      if (gone) sec.t = -2;
    }
    if (moved) this.boards.instanceMatrix.needsUpdate = true;
    // the puck mesh follows its body
    const b = this.puckBody();
    if (b && this.puckMesh) {
      const t = b.translation(_t as RAPIER.Vector);
      const r = b.rotation(_rot as RAPIER.Rotation);
      this.puckMesh.position.set(t.x, t.y, t.z);
      this.puckMesh.quaternion.set(r.x, r.y, r.z, r.w);
    }
    if (!this.alive) {
      this.updatePlayers(dt, null, o);
      return;
    }
    this.updatePlayers(dt, b, o);
  }

  private updatePlayers(dt: number, b: RAPIER.RigidBody | null, o: THREE.Vector3): void {
    const s = this.sheet;
    let pu = 0, pv = 0, pspeed = 0, onRink = false;
    if (b) {
      const t = b.translation(_t as RAPIER.Vector);
      this.toRink(t.x + o.x, t.z + o.z, _uv);
      pu = _uv.u;
      pv = _uv.v;
      const lv = b.linvel(_lv as RAPIER.Vector);
      pspeed = Math.sqrt(lv.x * lv.x + lv.z * lv.z);
      onRink = Math.abs(pu) < RINK_HL + 0.5 && Math.abs(pv) < RINK_HW + 0.5 && t.y > s.top - 0.8 && t.y < s.top + 4;
      // a goal: over the goal line between the posts, under the bar
      if (this.resetT < 0 && Math.abs(pu) > GOAL_U + 0.1 && Math.abs(pu) < GOAL_U + GOAL_DEPTH && Math.abs(pv) < GOAL_HALF && t.y < s.top + GOAL_H) {
        const team = pu > 0 ? 0 : 1; // red (0) shoots at +u
        this.score[team]++;
        this.resetT = 3;
        this.goalT = 3;
        for (const p of this.players) if (!p.gone && p.team === team) p.cheer = 2.6;
        _p.set(t.x, t.y, t.z);
        goalHorn(this.ctx, _p);
        const f = this.ctx.control.active.focus;
        if (f && (f.x - t.x) ** 2 + (f.z - t.z) ** 2 < 200 * 200) {
          this.ctx.events.emit('toast', { text: `🏒 GOAL! ${team === 0 ? 'Red' : 'Blue'} scores · Red ${this.score[0]} – ${this.score[1]} Blue` });
        }
      } else if (this.resetT < 0 && !onRink) this.resetT = 4;
    }
    if (this.resetT >= 0) {
      this.resetT -= dt;
      if (this.resetT < 0) this.faceoff();
    }
    if (this.goalT > 0) this.goalT -= dt;
    // the player's car: knocks skaters over
    const veh = this.ctx.vehicle;
    const cb = veh?.active ? veh.chassis : null;
    let cx = 0, cz = 0, cvx = 0, cvz = 0, cvy = 0, car = false;
    if (cb && (this.ctx.game.mode ?? 'car') === 'car') {
      const ct = cb.translation(_ct as RAPIER.Vector);
      const cv = cb.linvel(_cv as RAPIER.Vector);
      if (cv.x * cv.x + cv.z * cv.z > 9 && Math.abs(ct.y - s.top) < 3) {
        car = true;
        cx = ct.x;
        cz = ct.z;
        cvx = cv.x;
        cvy = cv.y;
        cvz = cv.z;
      }
    }
    // the chasers: the nearest skater of each team
    const chaser: [Player | null, Player | null] = [null, null];
    const cd = [Infinity, Infinity];
    for (const p of this.players) {
      if (p.gone || p.goalie) continue;
      const d = (p.u - pu) ** 2 + (p.v - pv) ** 2;
      if (d < cd[p.team]) {
        cd[p.team] = d;
        chaser[p.team] = p;
      }
    }
    for (const p of this.players) {
      if (p.gone) continue;
      const x = this.absX(p.u, p.v) - o.x;
      const z = this.absZ(p.u, p.v) - o.z;
      // the ice under them
      const k = s.tileAtLocal(x, z);
      if (k < 0 || s.state[k] === BROKEN || s.crack[k] > 0.7 || s.thawing) {
        this.fall(p, p.vu * this.ux + p.vv * this.vx, 2, p.vu * this.uz + p.vv * this.vz);
        continue;
      }
      if (car && (x - cx) ** 2 + (z - cz) ** 2 < 2.4 * 2.4) {
        this.fall(p, cvx * 0.9, Math.max(3, cvy + 4), cvz * 0.9);
        continue;
      }
      const dir = p.team === 0 ? 1 : -1; // attacking +u (red) / -u (blue)
      let tu: number, tv: number, vmax: number;
      if (p.cheer > 0) {
        p.cheer -= dt;
        tu = p.u;
        tv = p.v;
        vmax = 0;
      } else if (p.goalie) {
        tu = -dir * (GOAL_U - 1.1);
        tv = Math.max(-0.8, Math.min(0.8, pv * 0.25));
        vmax = 3.5;
      } else if (!b || !onRink || this.resetT >= 0) {
        tu = -dir * 6;
        tv = p === chaser[p.team] ? -4 : 5;
        vmax = 3;
      } else if (p === chaser[p.team]) {
        // skate to the puck, a little behind it on the line to the goal
        tu = pu - dir * 0.6;
        tv = pv;
        vmax = 8.5;
      } else {
        // support: ahead of the puck on the other wing
        tu = Math.max(-GOAL_U + 4, Math.min(GOAL_U - 4, pu + dir * 7));
        tv = pv > 0 ? -6 : 6;
        vmax = 6;
      }
      const du = tu - p.u;
      const dv = tv - p.v;
      const d = Math.sqrt(du * du + dv * dv);
      const want = d > 0.3 ? Math.min(vmax, d * 2) : 0;
      const wu = d > 0.01 ? (du / d) * want : 0;
      const wv = d > 0.01 ? (dv / d) * want : 0;
      const acc = 9 * dt;
      p.vu += Math.max(-acc, Math.min(acc, wu - p.vu));
      p.vv += Math.max(-acc, Math.min(acc, wv - p.vv));
      p.u = Math.max(-RINK_HL + 1, Math.min(RINK_HL - 1, p.u + p.vu * dt));
      p.v = Math.max(-RINK_HW + 1, Math.min(RINK_HW - 1, p.v + p.vv * dt));
      const sp = Math.sqrt(p.vu * p.vu + p.vv * p.vv);
      // world yaw: face the skating direction (the puck when slow)
      const fu = sp > 0.6 ? p.vu : pu - p.u;
      const fv = sp > 0.6 ? p.vv : pv - p.v;
      const wx = fu * this.ux + fv * this.vx;
      const wz = fu * this.uz + fv * this.vz;
      if (wx * wx + wz * wz > 1e-4) {
        const ty = Math.atan2(wx, wz);
        let e = ty - p.yaw;
        e = Math.atan2(Math.sin(e), Math.cos(e));
        p.yaw += e * Math.min(1, dt * 8);
      }
      if (p.cheer > 0) p.h.play('cheer', 0.2, 1);
      else if (sp > 2.5) p.h.play('run', 0.25, 0.45 + sp * 0.05);
      else if (sp > 0.4) p.h.play('walk', 0.25, 0.7);
      else p.h.play('idle', 0.3, 1);
      p.h.setPose(x, s.top, z, p.yaw);
      // shoot / pass
      p.cool -= dt;
      if (b && onRink && this.resetT < 0 && p.cool <= 0 && (p.u - pu) ** 2 + (p.v - pv) ** 2 < 1.3 * 1.3 && pspeed < 14) {
        p.cool = 0.9 + Math.random() * 0.6;
        let au: number, av: number, sp2: number;
        const mate = this.players.find((m) => m !== p && !m.gone && !m.goalie && m.team === p.team);
        const shoot = dir * (GOAL_U - p.u) < 22 || !mate || Math.random() < 0.35;
        if (shoot) {
          au = dir * GOAL_U - p.u;
          av = (Math.random() - 0.5) * GOAL_HALF * 2.4 - p.v;
          sp2 = 17 + Math.random() * 10;
        } else {
          au = mate.u + dir * 3 - p.u;
          av = mate.v - p.v;
          sp2 = 9 + Math.random() * 5;
        }
        const L = Math.max(0.01, Math.sqrt(au * au + av * av));
        au /= L;
        av /= L;
        _lv.x = (au * this.ux + av * this.vx) * sp2;
        _lv.y = shoot && Math.random() < 0.3 ? 1.5 : 0;
        _lv.z = (au * this.uz + av * this.vz) * sp2;
        b.setLinvel(_lv, true);
      }
    }
  }

  /** Status line. */
  status(): string {
    let live = 0;
    for (const p of this.players) if (!p.gone) live++;
    let boards = 0;
    for (const s of this.sections) if (s.t === -1) boards++;
    return `rink: Red ${this.score[0]} – ${this.score[1]} Blue · ${live}/6 players · ${boards}/${this.sections.length} boards`;
  }

  /** Drop the puck on the centre dot (and bring the players back if they all went down). */
  reset(): void {
    this.alive = true;
    this.resetT = -1;
    if (Number.isNaN(this.puck)) this.makePuck();
    this.faceoff();
  }

  dispose(): void {
    for (const p of this.players) if (!p.gone) p.h.dispose();
    this.players.length = 0;
    for (const sec of this.sections) this.dropSectionCollider(sec);
    this.sections.length = 0;
    const w = this.ctx.physics.world;
    for (const h of this.goalCols) {
      const c = w.getCollider(h);
      if (c) w.removeCollider(c, false);
    }
    this.goalCols.length = 0;
    const b = this.puckBody();
    if (b) w.removeRigidBody(b);
    this.puck = NaN;
    if (this.puckMesh) {
      this.puckMesh.removeFromParent();
      this.puckMesh.geometry.dispose();
      this.puckMesh = null;
    }
    this.sheet.uniforms.uRink.value.w = 0;
    this.boards?.dispose();
    this.props?.geometry.dispose();
    this.lamps?.geometry.dispose();
    this.group.removeFromParent();
    this.boards = this.props = this.lamps = null;
  }
}
