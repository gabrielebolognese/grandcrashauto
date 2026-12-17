import * as THREE from 'three';
import { G, RAPIER, groups } from '../../core/Physics';
import { InstancedPool } from '../../core/InstancedPool';
import { libMaterial } from '../../core/materials';
import { hash32 } from '../../core/rng';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import type { DestructibleHandle } from '../damage/types';
import { CFG } from './config';
import { CAP_CX, CAP_R, CAP_Y, HUT, beam, capTop, deck, hutRoof, hutTrim, hutWalls, hutWindows, merge, paint } from './geo';

/** A village parasol (ABSOLUTE): the giant's base, yaw, scale, and the derived cap frame. */
export interface VillageSite {
  id: string;
  num: number;
  ax: number;
  ay: number;
  az: number;
  yaw: number;
  scale: number;
  height: number;
  /** Cap centre (ABSOLUTE x/z), dome top (y), cap radius (m). */
  cx: number;
  cz: number;
  top: number;
  R: number;
}

export function siteOf(id: string, num: number, ax: number, ay: number, az: number, yaw: number, scale: number, height: number): VillageSite {
  const cx = ax + CAP_CX * scale * Math.cos(yaw);
  const cz = az - CAP_CX * scale * Math.sin(yaw);
  return { id, num, ax, ay, az, yaw, scale, height, cx, cz, top: ay + (CAP_Y + capTop(0)) * scale, R: CAP_R * scale };
}

/** Shared hut pools + the glow material (created once, kept for the session). */
export class HutPools {
  readonly walls: InstancedPool;
  readonly windows: InstancedPool;
  readonly roofs: InstancedPool;
  readonly trims: InstancedPool;
  readonly glow: THREE.MeshBasicMaterial;
  private geos: THREE.BufferGeometry[];

  constructor(ctx: GameContext) {
    const owner = 'capvillage';
    this.glow = new THREE.MeshBasicMaterial({ vertexColors: true, toneMapped: false });
    const gw = hutWalls(), gn = hutWindows(), gr = hutRoof(), gt = hutTrim();
    this.geos = [gw, gn, gr, gt];
    const shadow = !!ctx.quality.current.shadows;
    const cap = 48;
    this.walls = new InstancedPool({ owner, geometry: gw, material: libMaterial('vc.flat'), capacity: cap, castShadow: shadow, receiveShadow: true, maxDistance: 3200, ctx });
    this.windows = new InstancedPool({ owner, geometry: gn, material: this.glow, capacity: cap, maxDistance: 3200, ctx });
    this.roofs = new InstancedPool({ owner, geometry: gr, material: libMaterial('vc.smooth'), capacity: cap, colors: true, castShadow: shadow, receiveShadow: true, maxDistance: 3200, ctx });
    this.trims = new InstancedPool({ owner, geometry: gt, material: libMaterial('vc.flat'), capacity: cap, maxDistance: 1600, ctx });
    for (const p of [this.walls, this.windows, this.roofs, this.trims]) ctx.engine.scene.add(p.object);
  }

  dispose(): void {
    for (const p of [this.walls, this.windows, this.roofs, this.trims]) p.dispose();
    for (const g of this.geos) g.dispose();
    this.glow.dispose();
  }
}

const enum HS {
  Standing,
  Sliding,
  Wreck,
  Gone,
}

interface Hut {
  /** ABSOLUTE base, yaw, scale. */
  ax: number;
  ay: number;
  az: number;
  yaw: number;
  s: number;
  color: THREE.Color;
  slots: [number, number, number, number];
  cols: RAPIER.Collider[];
  dmg: DestructibleHandle | null;
  state: HS;
  /** Sliding: time, duration, direction (unit, ABSOLUTE frame). */
  t: number;
  dur: number;
  dx: number;
  dz: number;
  wall: RAPIER.RigidBody | null;
  roof: RAPIER.RigidBody | null;
  life: number;
  worldOn: boolean;
  landed: boolean;
  prevVy: number;
}

/** The deck floats this far over the dome profile (the cap's hull collider is jittered up to ~1.7 m). */
const DECK_LIFT = 1.4;
const ROOF_COLORS = [0xd4483c, 0xe88a3a, 0x8a5ab8, 0x3aa6a0, 0xffb38a, 0xb8a6e8, 0xff7a6b, 0x9ee0c8];
const SPORE = new THREE.Color(0xc8ff9a);
const _m = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _ax = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);
const _tv = new THREE.Vector3();
const _lv = new THREE.Vector3();
const _rq = new THREE.Quaternion();
const WRECK_ALL = groups(G.DEBRIS, G.WORLD | G.PLAYER | G.DEBRIS | G.PROP | G.PARKED | G.NPC | G.PLANE);
const WRECK_NONE = groups(G.DEBRIS, 0);

/**
 * B12-b · one cap-top village: a wooden deck on the dome (no trampoline on it), 6–10 round huts with mushroom-cap roofs,
 * a lantern pole with string lights to every roof, two rope ladders down the stem, a windsock. Huts are D01
 * destructibles: ram / blast one and it collapses (roof off, walls tumbling, planks). Fell the parasol and the whole
 * village skids downhill, the huts sliding off the tilting cap one after another, lit windows streaking 250 m down.
 */
export class Village {
  readonly huts: Hut[] = [];
  body: RAPIER.RigidBody | null = null;
  deckCol: RAPIER.Collider | null = null;
  private deckMesh: THREE.Mesh | null = null;
  private props: THREE.Mesh | null = null;
  private propsGlow: THREE.Mesh | null = null;
  fallen = false;
  collapsed = 0;
  /** Deck radius (m). */
  readonly deckR: number;

  constructor(private ctx: GameContext, private pools: HutPools, readonly site: VillageSite) {
    this.deckR = site.R * CFG.deck;
  }

  /** Deck height (ABSOLUTE y) at r m from the cap centre. */
  deckY(r: number): number {
    const S = this.site;
    return S.top - capTop(0) * S.scale + capTop(Math.min(r, this.deckR) / S.scale) * S.scale + DECK_LIFT;
  }

  build(): void {
    const ctx = this.ctx;
    const S = this.site;
    const o = ctx.origin.offset;
    const lx = S.cx - o.x, lz = S.cz - o.z;
    const scene = ctx.engine.scene;
    // deck (visual + trimesh collider on one fixed body at the dome top)
    const d = deck(this.deckR, S.scale, DECK_LIFT);
    this.deckMesh = new THREE.Mesh(d.geo, libMaterial('vc.flat'));
    this.deckMesh.position.set(lx, S.top, lz);
    this.deckMesh.receiveShadow = true;
    this.deckMesh.userData.owner = 'capvillage';
    scene.add(this.deckMesh);
    const W = ctx.physics.world;
    this.body = W.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(lx, S.top, lz));
    try {
      const cd = RAPIER.ColliderDesc.trimesh(d.pos, d.idx).setRestitution(0).setFriction(1.1);
      this.deckCol = W.createCollider(cd, this.body);
      ctx.physics.tag(this.deckCol, { kind: 'building', material: 'wood' });
    } catch (err) {
      reportError('[capvillage] deck collider failed', err);
    }
    // huts
    const rnd = mulberry(hash32(S.num % 2147483647, 7121));
    const n = CFG.hutsMin + Math.floor(rnd() * (CFG.hutsMax - CFG.hutsMin + 1));
    const a0 = rnd() * Math.PI * 2;
    for (let i = 0; i < n; i++) {
      const a = a0 + (i / n) * Math.PI * 2 + (rnd() - 0.5) * 0.35;
      const rr = S.R * (CFG.ringIn + (CFG.ringOut - CFG.ringIn) * (i % 2 ? rnd() * 0.5 : 0.5 + rnd() * 0.5));
      const hs = 0.85 + rnd() * 0.4;
      const ax = S.cx + Math.cos(a) * rr, az = S.cz + Math.sin(a) * rr;
      // the door faces the plaza
      const yaw = Math.atan2(S.cx - ax, S.cz - az) + (rnd() - 0.5) * 0.5;
      const hut: Hut = {
        // level with the deck on the uphill (door) side: the stone plinth fills the downhill side
        ax, ay: this.deckY(Math.max(0, rr - HUT.r * hs)) - 0.25, az, yaw, s: hs,
        color: new THREE.Color(ROOF_COLORS[Math.floor(rnd() * ROOF_COLORS.length)]),
        slots: [-1, -1, -1, -1], cols: [], dmg: null, state: HS.Standing,
        t: 0, dur: 0, dx: 0, dz: 0, wall: null, roof: null, life: 0, worldOn: false, landed: false, prevVy: 0,
      };
      this.huts.push(hut);
      this.placeHut(i, hut);
    }
    this.buildProps(lx, lz);
  }

  private placeHut(i: number, h: Hut): void {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    _p.set(h.ax - o.x, h.ay, h.az - o.z);
    _q.setFromAxisAngle(UP, h.yaw);
    _s.setScalar(h.s);
    _m.compose(_p, _q, _s);
    const P = this.pools;
    h.slots[0] = P.walls.add(_m);
    h.slots[1] = P.windows.add(_m);
    h.slots[2] = P.roofs.add(_m, h.color);
    h.slots[3] = P.trims.add(_m);
    const b = this.body;
    if (!b) return;
    const bt = b.translation(_tv);
    const rx = _p.x - bt.x, ry = _p.y - bt.y, rz = _p.z - bt.z;
    const W = ctx.physics.world;
    // walls + the stone plinth under them (down to -3.5 m on the downhill side)
    const cw = W.createCollider(RAPIER.ColliderDesc.cylinder(3.85 * h.s, HUT.r * h.s).setTranslation(rx, ry + 0.35 * h.s, rz), b);
    const cr = W.createCollider(RAPIER.ColliderDesc.cone(2.4 * h.s, HUT.roofR * h.s).setTranslation(rx, ry + HUT.roofY * h.s, rz), b);
    ctx.physics.tag(cw, { kind: 'building', material: 'wood', id: i });
    ctx.physics.tag(cr, { kind: 'building', material: 'wood', id: i });
    h.cols.push(cw, cr);
    const dmg = ctx.damage;
    if (!dmg) return;
    _v.set(_p.x, _p.y + 4 * h.s, _p.z);
    h.dmg = dmg.register({
      kind: 'structure',
      material: 'wood',
      center: _v,
      radius: 6.5 * h.s,
      height: 9 * h.s,
      hp: CFG.hutHp,
      colliders: [cw.handle, cr.handle],
      owner: this,
      onHit: () => {},
      onDestroyed: (_hd, hit) => {
        const dx = hit ? hit.dir.x : 0, dz = hit ? hit.dir.z : 0;
        const l = Math.sqrt(dx * dx + dz * dz);
        this.collapse(h, l > 0.01 ? dx / l : 0, l > 0.01 ? dz / l : 0, Math.min(14, 4 + (hit ? hit.amount / 60 : 0)), true);
      },
    });
  }

  /** Lantern pole + string lights to every roof, two rope ladders down the stem, a windsock on the rim. */
  private buildProps(lx: number, lz: number): void {
    const ctx = this.ctx;
    const S = this.site;
    const vc: THREE.BufferGeometry[] = [];
    const glow: THREE.BufferGeometry[] = [];
    const y0 = this.deckY(0) - S.top; // deck top relative to the mesh origin
    // the plaza: lantern pole with a glowing lantern
    vc.push(paint(new THREE.CylinderGeometry(0.22, 0.32, 9, 8), 0x6a4a34, 0, y0 + 4.5, 0));
    vc.push(paint(new THREE.CylinderGeometry(1.4, 1.6, 0.6, 10), 0x9a8f80, 0, y0 + 0.2, 0));
    glow.push(paint(new THREE.IcosahedronGeometry(0.9, 1), 0xffd890, 0, y0 + 9.4, 0));
    const top = new THREE.Vector3(0, y0 + 8.8, 0);
    const bulbs = [0xff9ae0, 0x7af0ff, 0xffd890];
    let bi = 0;
    for (const h of this.huts) {
      const end = new THREE.Vector3(h.ax - S.cx, h.ay - S.top + 8.2 * h.s, h.az - S.cz);
      const mid = top.clone().lerp(end, 0.5);
      mid.y -= 1.6;
      vc.push(beam(top, mid, 0.05, 0x3a3030), beam(mid, end, 0.05, 0x3a3030));
      const len = top.distanceTo(end);
      const nb = Math.max(3, Math.floor(len / 2.6));
      for (let k = 1; k < nb; k++) {
        const u = k / nb;
        const p = u < 0.5 ? top.clone().lerp(mid, u * 2) : mid.clone().lerp(end, (u - 0.5) * 2);
        glow.push(paint(new THREE.IcosahedronGeometry(0.2, 0), bulbs[bi++ % 3], p.x, p.y - 0.2, p.z));
      }
    }
    // rope ladders: from the rim down to the ground, opposite each other
    const low = ctx.quality.current.particleScale < 0.6;
    for (let L = 0; L < 2; L++) {
      const a = S.yaw * 0.37 + L * Math.PI + 0.6;
      const rr = S.R * 0.95;
      const x = Math.cos(a) * rr, z = Math.sin(a) * rr;
      const rimY = (capTop(CAP_R * 0.95) - capTop(0)) * S.scale - 6 * S.scale;
      const gy = ctx.terrain ? ctx.terrain.heightAt(lx + x, lz + z) - S.top : rimY - 200;
      const len = rimY - gy;
      if (!(len > 4)) continue;
      // tangent across the ladder
      const tx = -Math.sin(a) * 0.65, tz = Math.cos(a) * 0.65;
      const A = new THREE.Vector3(x + tx, rimY + 6 * S.scale, z + tz), B = new THREE.Vector3(x + tx, gy, z + tz);
      const C = new THREE.Vector3(x - tx, rimY + 6 * S.scale, z - tz), D = new THREE.Vector3(x - tx, gy, z - tz);
      vc.push(beam(A, B, 0.12, 0xc8b890), beam(C, D, 0.12, 0xc8b890));
      if (!low) {
        const rung = new THREE.Vector3(), rung2 = new THREE.Vector3();
        for (let y = gy + 0.8; y < rimY; y += 1.5) {
          rung.set(x + tx, y, z + tz);
          rung2.set(x - tx, y, z - tz);
          vc.push(beam(rung, rung2, 0.1, 0x8a6a4c));
        }
      }
      // a windsock where the first ladder tops out
      if (L === 0) {
        const wx = Math.cos(a) * this.deckR * 0.97, wz = Math.sin(a) * this.deckR * 0.97;
        const wy = this.deckY(this.deckR) - S.top;
        vc.push(paint(new THREE.CylinderGeometry(0.1, 0.12, 7, 6), 0x6a6a70, wx, wy + 3.5, wz));
        vc.push(paint(new THREE.ConeGeometry(0.7, 3.2, 8, 1, true), 0xff7a3a, wx + 1.6, wy + 6.6, wz, 0, 0, Math.PI / 2 + 0.25));
      }
    }
    const mk = (geo: THREE.BufferGeometry, mat: THREE.Material): THREE.Mesh => {
      const m = new THREE.Mesh(geo, mat);
      m.position.set(lx, S.top, lz);
      m.userData.owner = 'capvillage';
      ctx.engine.scene.add(m);
      return m;
    };
    this.props = mk(merge(vc), libMaterial('vc.flat'));
    this.propsGlow = mk(merge(glow), this.pools.glow);
  }

  /** The parasol is falling toward (dirX, dirZ): the deck splinters, every hut skids downhill and goes over the rim. */
  fall(dirX: number, dirZ: number): void {
    if (this.fallen) return;
    this.fallen = true;
    const ctx = this.ctx;
    const S = this.site;
    const o = ctx.origin.offset;
    let l = Math.sqrt(dirX * dirX + dirZ * dirZ);
    if (l < 1e-3) {
      dirX = 1;
      dirZ = 0;
      l = 1;
    }
    const ux = dirX / l, uz = dirZ / l;
    // the deck and the props go: splinters + rope
    this.removeStatic();
    if (this.deckMesh) this.deckMesh.visible = false;
    if (this.props) this.props.visible = false;
    if (this.propsGlow) this.propsGlow.visible = false;
    const deb = ctx.damage?.debris;
    if (deb) {
      for (let k = 0; k < 8; k++) {
        const a = (k / 8) * Math.PI * 2;
        _p.set(S.cx - o.x + Math.cos(a) * this.deckR * 0.7, this.deckY(this.deckR * 0.7) + 1, S.cz - o.z + Math.sin(a) * this.deckR * 0.7);
        _v.set(ux * 10, 4, uz * 10);
        deb.burst(_p, { count: 5, size: 1.6, look: 'wood', velocity: _v, speed: 6 });
      }
    }
    // the huts: the downhill ones go first
    for (const h of this.huts) {
      if (h.state !== HS.Standing) continue;
      const along = ((h.ax - S.cx) * ux + (h.az - S.cz) * uz) / Math.max(1, S.R * CFG.ringOut);
      h.state = HS.Sliding;
      h.t = 0;
      h.dur = CFG.slideMin + (CFG.slideMax - CFG.slideMin) * Math.min(1, Math.max(0, (1 - along) * 0.5)) + Math.random() * 0.15;
      h.dx = ux;
      h.dz = uz;
    }
  }

  /** Drop the village's static colliders (the cap is moving). */
  private removeStatic(): void {
    for (const h of this.huts) {
      for (const c of h.cols) this.ctx.physics.removeCollider(c);
      h.cols.length = 0;
    }
    if (this.deckCol) this.ctx.physics.removeCollider(this.deckCol);
    this.deckCol = null;
  }

  private dropDestructible(h: Hut): void {
    if (h.dmg) {
      try {
        h.dmg.unregister();
      } catch {
        /* gone */
      }
    }
    h.dmg = null;
  }

  /**
   * A hut goes: its colliders off, the roof and the walls become two tumbling bodies, planks fly. `onCap` = knocked
   * over on a standing cap (collides with everything at once); else falling past the cap (world only near the ground).
   */
  collapse(h: Hut, ux: number, uz: number, speed: number, onCap: boolean): void {
    if (h.state === HS.Wreck || h.state === HS.Gone) return;
    const ctx = this.ctx;
    const W = ctx.physics.world;
    const o = ctx.origin.offset;
    for (const c of h.cols) ctx.physics.removeCollider(c);
    h.cols.length = 0;
    const slide = h.state === HS.Sliding ? this.slideOffset(h) : 0;
    const vSlide = h.state === HS.Sliding ? CFG.slideAcc * h.t : 0;
    const bx = h.ax - o.x + h.dx * slide, bz = h.az - o.z + h.dz * slide;
    const by = h.ay - (h.state === HS.Sliding ? slide * 0.25 : 0);
    this.poseQuat(h, _q);
    const s = h.s;
    const spin = CFG.spin;
    const mk = (y: number, shape: RAPIER.ColliderDesc, up: number): RAPIER.RigidBody => {
      _v.set(0, y * s, 0).applyQuaternion(_q);
      const desc = RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(bx + _v.x, by + _v.y, bz + _v.z)
        .setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w })
        .setLinvel(ux * speed + h.dx * vSlide + (Math.random() - 0.5) * 3, up, uz * speed + h.dz * vSlide + (Math.random() - 0.5) * 3)
        .setAngvel({ x: (Math.random() - 0.5) * spin * 2 + uz * spin, y: (Math.random() - 0.5) * spin, z: (Math.random() - 0.5) * spin * 2 - ux * spin })
        .setCcdEnabled(true)
        .setLinearDamping(0.05)
        .setAngularDamping(0.2);
      const b = W.createRigidBody(desc);
      const c = W.createCollider(shape.setDensity(70).setFriction(0.8).setRestitution(0.1).setCollisionGroups(onCap ? WRECK_ALL : WRECK_NONE), b);
      ctx.physics.tag(c, { kind: 'debris', material: 'wood' });
      return b;
    };
    h.wall = mk(HUT.wallY, RAPIER.ColliderDesc.cylinder(HUT.wallH * 0.5 * s, HUT.r * s), 1 + Math.random() * 2);
    h.roof = mk(HUT.roofY, RAPIER.ColliderDesc.cone(2.4 * s, HUT.roofR * s), 5 + Math.random() * 5);
    h.state = HS.Wreck;
    h.worldOn = onCap;
    h.landed = false;
    h.life = 0;
    h.prevVy = 0;
    this.collapsed++;
    _p.set(bx, by + 3 * s, bz);
    ctx.damage?.debris.burst(_p, { count: 8, size: 1.1 * s, look: 'wood', speed: 7 });
    ctx.fx.dust(_p, 1.6, SPORE);
  }

  private slideOffset(h: Hut): number {
    return 0.5 * CFG.slideAcc * h.t * h.t;
  }

  /** The hut's rotation (yaw, plus the lean while it skids). */
  private poseQuat(h: Hut, out: THREE.Quaternion): THREE.Quaternion {
    out.setFromAxisAngle(UP, h.yaw);
    if (h.state === HS.Sliding) {
      _ax.set(h.dz, 0, -h.dx);
      _q2.setFromAxisAngle(_ax, Math.min(0.45, h.t * 0.35));
      out.premultiply(_q2);
    }
    return out;
  }

  update(dt: number): void {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    for (const h of this.huts) {
      if (h.state === HS.Standing || h.state === HS.Gone) continue;
      // destructibles of huts that went are dropped here, never inside D01's own callbacks
      if (h.dmg) this.dropDestructible(h);
      if (h.state === HS.Sliding) {
        h.t += dt;
        if (h.t >= h.dur) {
          this.collapse(h, h.dx, h.dz, CFG.push * (0.7 + Math.random() * 0.6), false);
          continue;
        }
        const d = this.slideOffset(h);
        _p.set(h.ax - o.x + h.dx * d, h.ay - d * 0.25, h.az - o.z + h.dz * d);
        this.poseQuat(h, _q);
        _s.setScalar(h.s);
        _m.compose(_p, _q, _s);
        this.setHut(h, _m, _m);
        continue;
      }
      // wreck
      const w = h.wall, r = h.roof;
      if (!w || !r || !ctx.physics.world.bodies.contains(w.handle) || !ctx.physics.world.bodies.contains(r.handle)) {
        this.finish(h, false);
        continue;
      }
      h.life += dt;
      const t = w.translation(_tv);
      if (!h.worldOn) {
        const gy = ctx.terrain ? ctx.terrain.heightAt(t.x, t.z) : -1e9;
        if (t.y - gy < CFG.worldAgl || h.life > 12) {
          h.worldOn = true;
          for (const b of [w, r]) for (let i = 0; i < b.numColliders(); i++) b.collider(i).setCollisionGroups(WRECK_ALL);
        }
      }
      const vy = w.linvel(_lv).y;
      if (!h.landed && h.prevVy < -16 && vy - h.prevVy > 9) {
        h.landed = true;
        this.thud(t.x, t.y, t.z, h.s, -h.prevVy);
      }
      h.prevVy = vy;
      this.poseFromBody(w, HUT.wallY, h.s, _m);
      this.poseFromBody(r, HUT.roofY, h.s, _m2);
      this.setHut(h, _m, _m2);
      if (h.life > CFG.wreckLife) this.finish(h, true);
    }
  }

  private poseFromBody(b: RAPIER.RigidBody, y: number, s: number, out: THREE.Matrix4): THREE.Matrix4 {
    const t = b.translation(_tv);
    const q = b.rotation(_rq);
    _q.set(q.x, q.y, q.z, q.w);
    _v.set(0, -y * s, 0).applyQuaternion(_q);
    _p.set(t.x + _v.x, t.y + _v.y, t.z + _v.z);
    _s.setScalar(s);
    return out.compose(_p, _q, _s);
  }

  private setHut(h: Hut, walls: THREE.Matrix4, roof: THREE.Matrix4): void {
    const P = this.pools;
    if (h.slots[0] >= 0) P.walls.set(h.slots[0], walls);
    if (h.slots[1] >= 0) P.windows.set(h.slots[1], walls);
    if (h.slots[2] >= 0) P.roofs.set(h.slots[2], roof);
    if (h.slots[3] >= 0) P.trims.set(h.slots[3], roof);
  }

  /** A hut hits the ground after the long drop: planks, a spore puff, things under it crushed. */
  private thud(x: number, y: number, z: number, s: number, v: number): void {
    const ctx = this.ctx;
    _p.set(x, y, z);
    ctx.damage?.debris.burst(_p, { count: 10, size: 1.3 * s, look: 'wood', speed: 4 + v * 0.15 });
    ctx.fx.dust(_p, Math.min(4, 1.5 + v / 20), SPORE);
    try {
      ctx.damage?.apply({ kind: 'crush', position: _p, radius: 7 * s, impulse: 0, damage: 120, source: 'capvillage.hut', noDedupe: true, push: false });
    } catch {
      /* optional */
    }
    const f = ctx.control?.active?.focus;
    if (f && (f.x - x) * (f.x - x) + (f.z - z) * (f.z - z) < 160 * 160) ctx.events.emit('vibrate', { pattern: 35 });
  }

  /** Wreck → rubble pile (or just gone), bodies and instances removed. */
  finish(h: Hut, pile: boolean): void {
    const ctx = this.ctx;
    if (pile && h.wall && ctx.physics.world.bodies.contains(h.wall.handle)) {
      const t = h.wall.translation(_tv);
      _p.set(t.x, t.y - 1.5 * h.s, t.z);
      try {
        ctx.damage?.rubble.addPile({ center: _p, halfX: 4 * h.s, halfZ: 4 * h.s, height: 1.6 * h.s, look: 'wood', color: h.color.getHex() });
      } catch {
        /* optional */
      }
    }
    ctx.physics.removeBody(h.wall);
    ctx.physics.removeBody(h.roof);
    h.wall = h.roof = null;
    for (const c of h.cols) ctx.physics.removeCollider(c);
    h.cols.length = 0;
    this.dropDestructible(h);
    this.freeSlots(h);
    h.state = HS.Gone;
  }

  private freeSlots(h: Hut): void {
    const P = this.pools;
    const pools = [P.walls, P.windows, P.roofs, P.trims];
    for (let i = 0; i < 4; i++) if (h.slots[i] >= 0) pools[i].remove(h.slots[i]);
    h.slots[0] = h.slots[1] = h.slots[2] = h.slots[3] = -1;
  }

  /** Wrecks → rubble now (physicsBudget.cleanup). */
  cleanup(): void {
    for (const h of this.huts) if (h.state === HS.Wreck) this.finish(h, true);
  }

  get standing(): number {
    let n = 0;
    for (const h of this.huts) if (h.state === HS.Standing) n++;
    return n;
  }

  get busy(): boolean {
    for (const h of this.huts) if (h.state === HS.Sliding || h.state === HS.Wreck) return true;
    return false;
  }

  /** The hut nearest to a LOCAL point (commands). */
  nearestHut(x: number, z: number): Hut | null {
    const o = this.ctx.origin.offset;
    let best: Hut | null = null;
    let bd = Infinity;
    for (const h of this.huts) {
      if (h.state !== HS.Standing) continue;
      const d = (h.ax - o.x - x) ** 2 + (h.az - o.z - z) ** 2;
      if (d < bd) {
        bd = d;
        best = h;
      }
    }
    return best;
  }

  /** Knock one standing hut over (command / god item). */
  smash(h: Hut): void {
    const S = this.site;
    const dx = h.ax - S.cx, dz = h.az - S.cz;
    const l = Math.sqrt(dx * dx + dz * dz) || 1;
    this.collapse(h, dx / l, dz / l, 9, true);
  }

  dispose(): void {
    const ctx = this.ctx;
    for (const h of this.huts) {
      ctx.physics.removeBody(h.wall);
      ctx.physics.removeBody(h.roof);
      h.wall = h.roof = null;
      this.dropDestructible(h);
      this.freeSlots(h);
      h.cols.length = 0;
    }
    ctx.physics.removeBody(this.body);
    this.body = null;
    this.deckCol = null;
    for (const m of [this.deckMesh, this.props, this.propsGlow]) {
      if (!m) continue;
      m.removeFromParent();
      m.geometry.dispose();
    }
    this.deckMesh = this.props = this.propsGlow = null;
  }
}

const _m2 = new THREE.Matrix4();

/** Small seeded PRNG (layout only). */
export function mulberry(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
