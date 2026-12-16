import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { CONFIG } from '../../../config';
import { G, RAPIER, groups } from '../../../core/Physics';
import { GLOBAL_UNIFORMS } from '../../../core/uniforms';
import { warmMaterials } from '../../../core/warm';
import type { GameContext } from '../../../game/contracts';
import { DRIFT, type DriftTower } from '../models/designs/driftcity';
import type { ShipRail } from '../ShipRail';
import type { ShipRec, ShipsSystem } from '../Ships';
import type { DeckSound } from './DeckSound';
import './events';

/**
 * SH04-b · Driftcity's towers topple (segmented like src/towers/Towers.ts): every tower is its own template part, so
 * one can go: its part is hidden (uPartOff) and its colliders disabled, a stub stays on the deck and the rest becomes
 * 2–7 dynamic segments (one InstancedMesh for every segment of every tower: unit box scaled per instance, procedural
 * windows + lit ones at night, torn tops dark) that start rotating about the base away from the hit and tumble over
 * the city, the runway or over the rim into the sea (a splash). Settled on the deck (slow relative to the ship for
 * 1.5 s) a segment RIDES the ship: root-space matrix + a cuboid collider on the ship's body (rubble you can drive on).
 * A falling segment that hits another standing tower knocks it over too (DOMINO). Triggers: D01 hits on a tower part
 * (`ships.hit`: blasts / impacts / bullets add up to its strength), blasts / plane explosions near a tower, commands.
 * The fallen set is per ship record (copied to split pieces) and re-applied to a rebuilt rail; `rebuild` restores.
 */

const CAP_DESK = 150;
const CAP_PHONE = 50;
const RIDE_S = 1.5;

const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _u = new THREE.Vector3();
const _d = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _qi = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _sc = new THREE.Matrix4();
const _one = new THREE.Vector3(1, 1, 1);
const _c = new THREE.Color();
const _rt: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };
const _rl: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };
const _rr: RAPIER_T.Rotation = { x: 0, y: 0, z: 0, w: 1 };

interface Seg {
  rec: ShipRec;
  rail: ShipRail;
  tower: number;
  /** full size (m) */
  sx: number;
  sy: number;
  sz: number;
  color: THREE.Color;
  /** flying: its body handle (−1 = riding / gone) */
  body: number;
  /** riding: root-space transform (no scale) + its collider on the ship body */
  local: THREE.Matrix4 | null;
  col: number;
  slowT: number;
  lastV: number;
  t: number;
  stub: boolean;
}

export class DriftTowers {
  private fallen = new Map<string, Set<number>>();
  private dmg = new Map<string, Float32Array>();
  private applied = new WeakMap<ShipRail, number>();
  private partIdx = new WeakMap<object, Int16Array>();
  private segs: Seg[] = [];
  private mesh: THREE.InstancedMesh | null = null;
  private mat: THREE.MeshStandardMaterial | null = null;
  private checkT = 0;
  private slowT = 0;
  private toastT = -99;
  private clock = 0;
  /** glows hidden on the shared LOD-0 glow geometry (tower indices) */
  private hiddenGlow = new Set<number>();
  private roots = new Set<THREE.Object3D>();
  private queue: { rec: ShipRec; tower: number; at: number }[] = [];
  readonly counts = { toppled: 0, domino: 0, segments: 0, splashed: 0, pancaked: 0 };
  lastTopple: { tower: number; height: number; cause: string; segments: number } | null = null;

  constructor(private ctx: GameContext, private sys: ShipsSystem, private snd: DeckSound) {}

  private get cap(): number {
    return this.ctx.quality.isMobile ? CAP_PHONE : CAP_DESK;
  }

  init(): void {
    const ctx = this.ctx;
    const geo = new THREE.BoxGeometry(1, 1, 1);
    const mat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.75, metalness: 0.05 });
    mat.name = 'ships.driftTower';
    const uNight = GLOBAL_UNIFORMS.uNight;
    mat.onBeforeCompile = (sh) => {
      sh.uniforms.uDtNight = uNight;
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vDtP;\nvarying vec3 vDtN;')
        .replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>
#ifdef USE_INSTANCING
  vec3 dtS = vec3(length(instanceMatrix[0].xyz), length(instanceMatrix[1].xyz), length(instanceMatrix[2].xyz));
#else
  vec3 dtS = vec3(1.0);
#endif
  vDtP = position * dtS;
  vDtN = normal;`,
        );
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vDtP;\nvarying vec3 vDtN;\nuniform float uDtNight;')
        .replace(
          '#include <color_fragment>',
          `#include <color_fragment>
  float dtWin = 0.0;
  float dtLit = 0.0;
  if (abs(vDtN.y) < 0.5) {
    float dtU = abs(vDtN.x) > 0.5 ? vDtP.z : vDtP.x;
    vec2 dtC = vec2(dtU / 2.9, vDtP.y / 3.3);
    vec2 dtF = fract(dtC);
    dtWin = step(0.16, dtF.x) * step(dtF.x, 0.84) * step(0.24, dtF.y) * step(dtF.y, 0.8);
    vec2 dtCell = floor(dtC) + floor(vDtN.xz * 3.0) * 17.0;
    dtLit = step(0.55, fract(sin(dot(dtCell, vec2(12.9898, 78.233))) * 43758.5453));
    diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.13, 0.18, 0.26), dtWin * 0.8);
  } else {
    diffuseColor.rgb *= 0.5;
  }`,
        )
        .replace(
          '#include <emissivemap_fragment>',
          '#include <emissivemap_fragment>\n  totalEmissiveRadiance += dtWin * dtLit * clamp(uDtNight, 0.0, 1.0) * vec3(1.0, 0.78, 0.45) * 0.9;',
        );
    };
    mat.customProgramCacheKey = () => 'gca-drifttower-v1';
    const mesh = new THREE.InstancedMesh(geo, mat, CAP_DESK);
    mesh.name = 'ships:drift-towers';
    mesh.count = 0;
    mesh.visible = false;
    mesh.frustumCulled = false;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.userData.noOriginShift = true;
    mesh.userData.owner = 'ships';
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.setColorAt(0, _c.setRGB(1, 1, 1));
    mesh.instanceColor!.setUsage(THREE.DynamicDrawUsage);
    ctx.engine.scene.add(mesh);
    this.mesh = mesh;
    this.mat = mat;
    try {
      warmMaterials(ctx, [{ material: mat, instanced: 'color', geometry: geo, shadow: true }]);
    } catch {
      /* best effort */
    }
    const ev = ctx.events;
    ev.on('ships.hit', (e) => this.onHit(e.id, e.type, e.part, e.point, e.amount, e.kind, e.radius ?? 0));
    ev.on('ships.split', (e) => {
      const set = this.fallen.get(e.id);
      if (!set) return;
      for (const id of e.pieces) {
        const s = this.fallenOf(id);
        for (const t of set) s.add(t);
      }
    });
    ev.on('blast', ({ position, radius }) => this.onBlast(position, radius ?? 8, 'blast'));
    ev.on('planeExplosion', ({ position, radius }) => this.onBlast(position, radius, 'plane'));
  }

  private fallenOf(id: string): Set<number> {
    let s = this.fallen.get(id);
    if (!s) {
      s = new Set();
      this.fallen.set(id, s);
    }
    return s;
  }

  /** template part index of each tower (−1 = not in this template) */
  private parts(rail: ShipRail): Int16Array {
    let a = this.partIdx.get(rail.tpl);
    if (!a) {
      a = new Int16Array(DRIFT.towers.length).fill(-1);
      DRIFT.towers.forEach((t, i) => {
        a![i] = rail.tpl.parts.findIndex((p) => p.name === t.part);
      });
      this.partIdx.set(rail.tpl, a);
    }
    return a;
  }

  private standing(r: ShipRec, i: number): boolean {
    const rail = r.rail;
    if (!rail) return false;
    const pi = this.parts(rail)[i];
    return pi >= 0 && rail.partIdx.includes(pi) && !this.fallen.get(r.id)?.has(i);
  }

  // ─────────────────────────────── triggers ───────────────────────────────

  private onHit(id: string, type: string, part: number, point: THREE.Vector3 | undefined, amount: number, kind: string, radius: number): void {
    if (type !== 'driftcity' || !point) return;
    const r = this.sys.rec(id);
    const rail = r?.rail;
    if (!r || !rail || !DRIFT.towers.length) return;
    const ti = this.parts(rail).indexOf(part);
    if (ti < 0 || !this.standing(r, ti)) return;
    let d = this.dmg.get(id);
    if (!d) {
      d = new Float32Array(DRIFT.towers.length);
      this.dmg.set(id, d);
    }
    const T = DRIFT.towers[ti];
    d[ti] += kind === 'explosion' ? amount * 1.5 + radius * 12 : kind === 'bullet' ? amount * 0.25 : kind === 'beam' ? amount * 0.6 : amount;
    const hp = 90 + T.tall * 0.8;
    if (d[ti] < hp) return;
    this.towerPush(rail, T, point, _d);
    this.topple(r, ti, _d.x, _d.z, kind);
  }

  /** a blast near the city: towers within ~half its radius of their walls go over, away from it */
  private onBlast(pos: THREE.Vector3, radius: number, cause: string): void {
    if (radius < 9 || !DRIFT.towers.length) return;
    for (const r of this.sys.recs) {
      const rail = r.rail;
      if (r.type !== 'driftcity' || !rail || r.dead) continue;
      if (rail.curP.distanceToSquared(pos) > 1300 * 1300) continue;
      rail.frame(pos, _u);
      const com = rail.tpl.com;
      const x = _u.x + com.x;
      const z = _u.z + com.z;
      const y = _u.y + com.y - DRIFT.deckY;
      const reach = radius * 0.5;
      for (let i = 0; i < DRIFT.towers.length; i++) {
        const T = DRIFT.towers[i];
        const b = T.tiers[0];
        if (y > T.tall + reach || y < -reach) continue;
        const dx = Math.max(0, Math.abs(x - T.x) - b.hw);
        const dz = Math.max(0, Math.abs(z - T.z) - b.hd);
        if (dx * dx + dz * dz > reach * reach || !this.standing(r, i)) continue;
        this.towerPush(rail, T, pos, _d);
        this.topple(r, i, _d.x, _d.z, cause);
      }
    }
  }

  /** LOCAL horizontal unit direction from a point to the tower (the way it falls) → out */
  private towerPush(rail: ShipRail, T: DriftTower, from: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
    const com = rail.tpl.com;
    rail.toWorld(_w.set(T.x - com.x, DRIFT.deckY - com.y, T.z - com.z), _w);
    out.set(_w.x - from.x, 0, _w.z - from.z);
    if (out.lengthSq() < 1) out.set(Math.random() - 0.5, 0, Math.random() - 0.5);
    return out.normalize();
  }

  // ─────────────────────────────── topple ───────────────────────────────

  /** Tower `ti` of a near Driftcity goes over toward the LOCAL horizontal direction (px, pz). */
  topple(r: ShipRec, ti: number, px: number, pz: number, cause: string): boolean {
    const ctx = this.ctx;
    const rail = r.rail;
    const T = DRIFT.towers[ti];
    if (!rail || !T || !this.standing(r, ti)) return false;
    this.fallenOf(r.id).add(ti);
    this.hidePart(rail, ti, true);
    this.applied.set(rail, (this.applied.get(rail) ?? 0) + 1);
    this.glow(rail, ti, true);
    this.counts.toppled++;
    if (cause === 'domino') this.counts.domino++;
    const root = rail.visual.root;
    root.updateMatrixWorld();
    const com = rail.tpl.com;
    // the fall direction + rotation axis in the ship frame (top moves along d: ω = Y × d)
    _qi.copy(rail.curQ).invert();
    _d.set(px, 0, pz).applyQuaternion(_qi).setY(0);
    if (_d.lengthSq() < 1e-4) _d.set(1, 0, 0);
    _d.normalize();
    const dWorld = _w.copy(_d).applyQuaternion(rail.curQ).clone();
    const axis = new THREE.Vector3(_d.z, 0, -_d.x).applyQuaternion(rail.curQ);
    const spin = 0.16 + Math.random() * 0.08;
    // base stub (rides at once) + flying segments as the budget allows
    const stubH = Math.min(24, T.tall * 0.2);
    let room = this.cap - this.segs.length;
    if (room < 3) room += this.evict(3 - room);
    let n = Math.max(2, Math.min(7, Math.ceil((T.tall - stubH) / 34)));
    n = Math.min(n, room - 1);
    const colorOf = new THREE.Color(T.color[0], T.color[1], T.color[2]);
    const base = rail.toWorld(_v.set(T.x - com.x, DRIFT.deckY - com.y, T.z - com.z), new THREE.Vector3());
    if (n >= 1) {
      this.addSeg(r, rail, ti, T, 0, stubH, colorOf, null, null, 0, true);
      const h = (T.tall - stubH) / n;
      for (let k = 0; k < n; k++) {
        const y0 = stubH + k * h;
        this.addSeg(r, rail, ti, T, y0, y0 + h * 0.985, colorOf, dWorld, axis, spin, false);
      }
    } else this.counts.pancaked++;
    // the moment: dust at the base, glass down the facade, a shudder, the rumble, a breath of slow-mo when it's yours
    const s = Math.min(1, T.tall / 300);
    ctx.fx.dust(base, 2 + 3 * s, 0xd8d0c4);
    ctx.fx.debrisBurst?.({ position: _u.copy(base).setY(base.y + stubH), velocity: _v.copy(rail.vel).setY(12), count: 28, size: 1.6, kind: 'panel' });
    for (let k = 1; k <= 3; k++) ctx.fx.glassShards(_u.copy(base).addScaledVector(dWorld, 4).setY(base.y + (T.tall * k) / 4), 18);
    if (n < 1) {
      // no room for segments: it pancakes straight down in its own dust cloud
      for (let k = 0; k < 4; k++) ctx.fx.dust(_u.copy(base).setY(base.y + (T.tall * k) / 5), 3);
    }
    const cam = ctx.engine.camera.position;
    const dist = cam.distanceTo(base);
    if (dist < 2500) ctx.cameraRig.shake(0.5 * (1 - dist / 2500) * (0.5 + s), 2.5);
    this.snd.topple(base, s);
    ctx.events.emit('driftTower', { position: base, height: T.tall, tower: ti });
    if (this.clock - this.toastT > 4) {
      this.toastT = this.clock;
      ctx.events.emit('toast', { text: `🏙️ A ${Math.round(T.tall)} m tower is coming down!`, ms: 2200 });
      if (dist < 1500 && cause !== 'domino') {
        ctx.game.holdTimeScale('driftTower', 0.45);
        this.slowT = 1.3;
      }
    }
    this.lastTopple = { tower: ti + 1, height: Math.round(T.tall), cause, segments: n };
    return true;
  }

  private addSeg(r: ShipRec, rail: ShipRail, ti: number, T: DriftTower, y0: number, y1: number, color: THREE.Color, dWorld: THREE.Vector3 | null, axis: THREE.Vector3 | null, spin: number, stub: boolean): void {
    const ym = (y0 + y1) / 2;
    let tier = T.tiers[0];
    for (const t of T.tiers) if (ym >= t.y0) tier = t;
    const sx = tier.hw * 2;
    const sz = tier.hd * 2;
    const sy = y1 - y0;
    const com = rail.tpl.com;
    const seg: Seg = { rec: r, rail, tower: ti, sx, sy, sz, color, body: -1, local: null, col: -1, slowT: 0, lastV: 0, t: 0, stub };
    _v.set(T.x - com.x, DRIFT.deckY - com.y + ym, T.z - com.z);
    if (stub || !dWorld || !axis) {
      seg.local = new THREE.Matrix4().makeTranslation(_v.x, _v.y, _v.z);
      this.rideCollider(seg);
      this.segs.push(seg);
      return;
    }
    const w = this.ctx.physics.world;
    rail.toWorld(_v, _u);
    const vel = _w.copy(rail.vel).addScaledVector(dWorld, spin * ym);
    const body = w.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(_u.x, _u.y, _u.z)
        .setRotation({ x: rail.curQ.x, y: rail.curQ.y, z: rail.curQ.z, w: rail.curQ.w })
        .setLinvel(vel.x, vel.y, vel.z)
        .setAngvel({ x: axis.x * spin, y: axis.y * spin, z: axis.z * spin })
        .setLinearDamping(0.05)
        .setAngularDamping(0.2),
    );
    const col = w.createCollider(
      RAPIER.ColliderDesc.cuboid(sx / 2, sy / 2, sz / 2)
        .setDensity(2)
        .setFriction(0.8)
        .setRestitution(0.05)
        .setCollisionGroups(groups(G.DEBRIS, G.WORLD | G.PLAYER | G.PROP | G.PARKED | G.DEBRIS | G.NPC | G.PLANE)),
      body,
    );
    this.ctx.physics.tag(col, { kind: 'misc', material: 'concrete' });
    seg.body = body.handle;
    seg.lastV = vel.length();
    this.segs.push(seg);
    this.counts.segments++;
  }

  /** a riding segment's cuboid on the ship's own body (rubble you can drive on / crash into) */
  private rideCollider(seg: Seg): void {
    const b = seg.rail.body;
    if (!b || !seg.local) return;
    seg.local.decompose(_v, _q, _u);
    try {
      const c = this.ctx.physics.world.createCollider(
        RAPIER.ColliderDesc.cuboid(seg.sx / 2, seg.sy / 2, seg.sz / 2)
          .setTranslation(_v.x, _v.y, _v.z)
          .setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w })
          .setDensity(0)
          .setFriction(0.8)
          .setCollisionGroups(groups(G.WORLD, G.PLAYER | G.PROP | G.PARKED | G.DEBRIS | G.NPC | G.PLANE)),
        b,
      );
      this.ctx.physics.tag(c, { kind: 'misc', material: 'concrete' });
      seg.col = c.handle;
    } catch {
      seg.col = -1;
    }
  }

  private hidePart(rail: ShipRail, ti: number, hidden: boolean): void {
    const pi = this.parts(rail)[ti];
    if (pi < 0) return;
    rail.visual.setPartHidden(pi, hidden);
    const w = this.ctx.physics.world;
    for (let k = 0; k < rail.colliders.length; k++) {
      if (rail.colliderPart[k] !== pi) continue;
      const c = rail.colliders[k];
      if (w.colliders.contains(c.handle)) c.setEnabled(!hidden);
    }
  }

  /** the tower's red beacon on the shared LOD-0 glow geometry: moved far below while it's down */
  private glow(rail: ShipRail, ti: number, hide: boolean): void {
    const T = DRIFT.towers[ti];
    const g = rail.tpl.glowGeo;
    if (!T || T.glow < 0 || !g) return;
    if (hide === this.hiddenGlow.has(ti)) return;
    const pos = g.getAttribute('position') as THREE.BufferAttribute;
    const dy = hide ? -1e5 : 1e5;
    for (let k = 0; k < 4; k++) {
      const v = T.glow * 4 + k;
      if (v < pos.count) pos.setY(v, pos.getY(v) + dy);
    }
    pos.needsUpdate = true;
    if (hide) this.hiddenGlow.add(ti);
    else this.hiddenGlow.delete(ti);
  }

  /** remove the oldest riding segments (n wanted) → how many went */
  private evict(n: number): number {
    let k = 0;
    for (let i = 0; i < this.segs.length && k < n; ) {
      const s = this.segs[i];
      if (s.body < 0 && !s.stub) {
        this.drop(i);
        k++;
      } else i++;
    }
    return k;
  }

  private drop(i: number): void {
    const s = this.segs[i];
    const w = this.ctx.physics.world;
    if (s.body >= 0) {
      const b = w.getRigidBody(s.body);
      if (b) w.removeRigidBody(b);
    }
    if (s.col >= 0) {
      const c = w.getCollider(s.col);
      if (c) w.removeCollider(c, false);
    }
    s.body = -1;
    s.col = -1;
    this.segs.splice(i, 1);
  }

  /**
   * `driftcity topple|domino`: tower `pick` (−1 tallest standing, −2 random) falls across the runway (toward the
   * spine); domino = the tallest falls toward its nearest standing neighbour.
   */
  command(r: ShipRec, pick: number, domino: boolean): string {
    const rail = r.rail;
    if (!rail || !DRIFT.towers.length) return 'error: Driftcity is not ready';
    const up: number[] = [];
    for (let i = 0; i < DRIFT.towers.length; i++) if (this.standing(r, i)) up.push(i);
    if (!up.length) return 'error: every tower is down (driftcity rebuild)';
    let ti = pick >= 0 ? pick : pick === -2 ? up[(Math.random() * up.length) | 0] : up.reduce((a, b) => (DRIFT.towers[b].tall > DRIFT.towers[a].tall ? b : a), up[0]);
    if (!up.includes(ti)) return `error: tower ${ti + 1} is ${ti < DRIFT.towers.length ? 'already down' : 'not there (1–' + DRIFT.towers.length + ')'}`;
    const T = DRIFT.towers[ti];
    // root-frame direction: across the runway, or at the nearest neighbour
    let dx = -Math.sign(T.x) || 1;
    let dz = 0;
    if (domino) {
      let bd = Infinity;
      for (const j of up) {
        if (j === ti) continue;
        const o = DRIFT.towers[j];
        const d = (o.x - T.x) ** 2 + (o.z - T.z) ** 2;
        if (d < bd) {
          bd = d;
          dx = o.x - T.x;
          dz = o.z - T.z;
        }
      }
    }
    _d.set(dx, 0, dz).normalize().applyQuaternion(rail.curQ);
    const ok = this.topple(r, ti, _d.x, _d.z, domino ? 'command-domino' : 'command');
    if (!ok) return 'error: that tower would not go';
    ti = ti + 1;
    return `tower ${ti} (${Math.round(T.tall)} m) is going over${domino ? ' into its neighbour' : ' across the runway'}: ${this.lastTopple?.segments ?? 0} segments`;
  }

  /** `driftcity topple all`: every standing tower, one every 0.6 s, each across the runway. */
  toppleAll(r: ShipRec): string {
    let n = 0;
    for (let i = 0; i < DRIFT.towers.length; i++) {
      if (!this.standing(r, i)) continue;
      this.queue.push({ rec: r, tower: i, at: this.clock + n * 0.6 });
      n++;
    }
    return n ? `${n} towers coming down, one every 0.6 s` : 'error: every tower is down (driftcity rebuild)';
  }

  /** Every tower of that city back up (rubble cleared). */
  rebuild(r: ShipRec): number {
    const set = this.fallen.get(r.id);
    const n = set?.size ?? 0;
    const rail = r.rail;
    if (set && rail) for (const t of set) this.hidePart(rail, t, false);
    if (rail) for (const t of [...this.hiddenGlow]) this.glow(rail, t, false);
    this.fallen.delete(r.id);
    this.dmg.delete(r.id);
    this.queue = this.queue.filter((q) => q.rec !== r);
    if (rail) this.applied.set(rail, 0);
    for (let i = this.segs.length - 1; i >= 0; i--) if (this.segs[i].rec === r) this.drop(i);
    return n;
  }

  // ─────────────────────────────── per frame ───────────────────────────────

  update(dt: number): void {
    const ctx = this.ctx;
    this.clock += dt;
    if (this.slowT > 0) {
      this.slowT -= ctx.engine.realDt;
      if (this.slowT <= 0) ctx.game.holdTimeScale('driftTower', null);
    }
    for (let i = this.queue.length - 1; i >= 0; i--) {
      const q = this.queue[i];
      if (q.at > this.clock) continue;
      this.queue.splice(i, 1);
      const rail = q.rec.rail;
      const T = DRIFT.towers[q.tower];
      if (!rail || !T || !this.standing(q.rec, q.tower)) continue;
      _d.set(-Math.sign(T.x) || 1, 0, 0).applyQuaternion(rail.curQ);
      this.topple(q.rec, q.tower, _d.x, _d.z, 'command');
    }
    // a rebuilt / split rail: hide what's down on it
    for (const r of this.sys.recs) {
      const rail = r.rail;
      if (r.type !== 'driftcity' || !rail) continue;
      const set = this.fallen.get(r.id);
      const n = set?.size ?? 0;
      if ((this.applied.get(rail) ?? 0) === n) continue;
      if (set) for (const t of set) this.hidePart(rail, t, true);
      this.applied.set(rail, n);
    }
    if (!this.segs.length) {
      if (this.mesh?.visible) {
        this.mesh.visible = false;
        this.mesh.count = 0;
      }
      return;
    }
    const w = ctx.physics.world;
    const lvl = CONFIG.world.waterLevel;
    this.checkT -= dt;
    const check = this.checkT <= 0;
    if (check) this.checkT = 0.1;
    for (let i = this.segs.length - 1; i >= 0; i--) {
      const s = this.segs[i];
      s.t += dt;
      // its ship went (out of the near tier, sunk, rebuilt): the rubble goes with it
      if (s.rec.rail !== s.rail || s.rec.dead) {
        this.drop(i);
        continue;
      }
      if (s.body < 0) continue;
      const b = w.getRigidBody(s.body);
      if (!b) {
        this.drop(i);
        continue;
      }
      const p = b.translation(_rt);
      if (p.y < lvl - 2) {
        // over the rim: one big splash, gone
        _u.set(p.x, lvl, p.z);
        ctx.fx.splash?.({ position: _u, velocity: _v.set(0, -10, 0), size: Math.min(40, 6 + s.sx) });
        this.counts.splashed++;
        this.drop(i);
        continue;
      }
      if (!check) continue;
      const lv = b.linvel(_rl);
      const rv = s.rail.vel;
      const rel = Math.sqrt((lv.x - rv.x) ** 2 + (lv.y - rv.y) ** 2 + (lv.z - rv.z) ** 2);
      const p2 = b.translation(_rt);
      // a hard landing: dust + chunks
      if (s.lastV - rel > 7) {
        _u.set(p2.x, p2.y, p2.z);
        ctx.fx.dust(_u, 1.5, 0xd8d0c4);
        ctx.fx.debrisBurst?.({ position: _u, velocity: _v.copy(rv).setY(6), count: 10, size: 1.2, kind: 'panel' });
      }
      s.lastV = rel;
      // domino: a falling segment that reaches another standing tower knocks it over
      if (rel > 5) this.domino(s, p2.x, p2.y, p2.z, lv.x - rv.x, lv.z - rv.z);
      if (rel < 0.8 && s.t > 2) s.slowT += 0.1;
      else s.slowT = 0;
      if (s.slowT >= RIDE_S || s.t > 40) this.ride(s, b);
    }
    this.render();
  }

  private domino(s: Seg, x: number, y: number, z: number, vx: number, vz: number): void {
    const rail = s.rail;
    const com = rail.tpl.com;
    rail.frame(_u.set(x, y, z), _w);
    const dx0 = _w.x + com.x;
    const dz0 = _w.z + com.z;
    const hy = _w.y + com.y - DRIFT.deckY;
    const half = Math.max(s.sx, s.sz) * 0.5;
    for (let j = 0; j < DRIFT.towers.length; j++) {
      if (j === s.tower) continue;
      const T = DRIFT.towers[j];
      const b = T.tiers[0];
      if (hy > T.tall || hy < -5) continue;
      if (Math.abs(dx0 - T.x) > b.hw + half || Math.abs(dz0 - T.z) > b.hd + half) continue;
      if (!this.standing(s.rec, j)) continue;
      this.topple(s.rec, j, vx, vz, 'domino');
    }
  }

  /** a settled segment rides the ship: root-space matrix + a collider on its body */
  private ride(s: Seg, b: RAPIER_T.RigidBody): void {
    const root = s.rail.visual.root;
    root.updateMatrixWorld();
    const p = b.translation(_rt);
    const q = b.rotation(_rr);
    _m.compose(_v.set(p.x, p.y, p.z), _q.set(q.x, q.y, q.z, q.w), _one);
    s.local = new THREE.Matrix4().copy(root.matrixWorld).invert().multiply(_m);
    this.ctx.physics.world.removeRigidBody(b);
    s.body = -1;
    this.rideCollider(s);
  }

  private render(): void {
    const mesh = this.mesh;
    if (!mesh) return;
    const w = this.ctx.physics.world;
    let n = 0;
    const roots = this.roots;
    roots.clear();
    for (const s of this.segs) {
      if (n >= CAP_DESK) break;
      if (s.body >= 0) {
        const b = w.getRigidBody(s.body);
        if (!b) continue;
        const p = b.translation(_rt);
        _v.set(p.x, p.y, p.z);
        const q = b.rotation(_rr);
        _q.set(q.x, q.y, q.z, q.w);
        _m.compose(_v, _q, _u.set(s.sx, s.sy, s.sz));
      } else if (s.local) {
        const root = s.rail.visual.root;
        if (!roots.has(root)) {
          root.updateMatrixWorld();
          roots.add(root);
        }
        _m.multiplyMatrices(root.matrixWorld, s.local).multiply(_sc.makeScale(s.sx, s.sy, s.sz));
      } else continue;
      mesh.setMatrixAt(n, _m);
      mesh.setColorAt(n, s.color);
      n++;
    }
    mesh.count = n;
    mesh.visible = n > 0;
    if (n) {
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    }
  }

  info(): Record<string, unknown> {
    const fallen: Record<string, number[]> = {};
    for (const [id, s] of this.fallen) if (s.size) fallen[id] = [...s].map((t) => t + 1);
    return { towers: DRIFT.towers.length, fallen, segments: this.segs.length, flying: this.segs.filter((s) => s.body >= 0).length, counts: { ...this.counts }, last: this.lastTopple };
  }

  dispose(): void {
    for (let i = this.segs.length - 1; i >= 0; i--) this.drop(i);
    if (this.slowT > 0) this.ctx.game.holdTimeScale('driftTower', null);
    if (this.mesh) {
      this.mesh.removeFromParent();
      this.mesh.geometry.dispose();
      this.mesh.dispose();
    }
    this.mat?.dispose();
    this.mesh = null;
    this.mat = null;
  }
}
