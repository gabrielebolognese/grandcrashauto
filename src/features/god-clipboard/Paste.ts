import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import type { DestructibleHandle } from '../damage/types';
import { CB } from './config';
import { chunkTexture, pasteMaterials, type PasteUniforms } from './Look';
import type { ClipData } from './Scan';
import type { ClipSound } from './Sound';

/**
 * T2-N17 · pastes: a clip made solid. ONE dynamic body (compound of ≤ 64 coarse boxes from the occupancy grid, mass
 * from the scanned surface / soil, Rapier's centre of mass from the collider masses) + ONE mesh (Look.ts: the clip's
 * shared geometry through a per-paste chunk-matrix texture). Breaking: contact forces (a landing Δv or a rammer's
 * speed), D01 hits on the paste's destructible, `damage.destroyed` next to it, `clip break`. Every cell within the
 * break radius becomes its own body (Z05 `track`, owner 'clipboard'); big landings cascade from the contact point
 * outward over CB.cascadeSeconds while the rest keeps CB.keepGoing of its fall (it hits again: floor by floor) and
 * topples; the parent is rebuilt from the remaining cells and islands no longer connected split off. Settled chunks
 * stay where they are as part of the paste mesh (no draw call per chunk: frozen / removed bodies leave their matrix).
 * Floating origin: bodies shift with core, the matrices in the textures are shifted here.
 */

const CFE = RAPIER.ActiveEvents.CONTACT_FORCE_EVENTS;
const PASTE_GROUPS = groups(G.PROP, G.WORLD | G.PROP | G.PARKED | G.PLAYER | G.NPC | G.DEBRIS | G.PLANE);
const CHUNK_GROUPS = groups(G.DEBRIS, G.WORLD | G.PROP | G.PARKED | G.PLAYER | G.NPC | G.DEBRIS | G.PLANE);

export interface PBody {
  paste: Paste;
  body: RAPIER_T.RigidBody;
  h: number;
  cells: number[];
  cols: number[];
  main: boolean;
  vx: number;
  vy: number;
  vz: number;
  hitF: number;
  hitOther: number;
  hitCd: number;
  dirty: boolean;
  moved: boolean;
  gone: boolean;
  mass: number;
}

export interface Paste {
  id: number;
  clip: ClipData;
  scale: number;
  flip: boolean;
  yaw: number;
  mesh: THREE.Mesh;
  mat: THREE.MeshStandardMaterial;
  depth: THREE.MeshDepthMaterial;
  u: PasteUniforms;
  tex: THREE.DataTexture;
  data: Float32Array;
  cellBody: (PBody | null)[];
  bodies: PBody[];
  /** Real clock at birth; shimmer progress 0..1. */
  born: number;
  reveal: number;
  top: number;
  bot: number;
  broken: number;
  dh: DestructibleHandle | null;
  /** Director anticipation: armed while it falls from high. */
  watch: boolean;
  dead: boolean;
  mass: number;
  landed: boolean;
  /** Cells already in the break queue. */
  qd: Uint8Array;
}

export interface PasteInfo {
  id: number;
  clip: number;
  ax: number;
  ay: number;
  az: number;
  scale: number;
  mass: number;
  pieces: number;
  broken: number;
}

interface BreakItem {
  p: Paste;
  cell: number;
  at: number;
  vx: number;
  vy: number;
  vz: number;
  until: number;
}

const _t = { x: 0, y: 0, z: 0 };
const _r = { x: 0, y: 0, z: 0, w: 1 };
const _lv = { x: 0, y: 0, z: 0 };
const _ov = { x: 0, y: 0, z: 0 };
const _ot = { x: 0, y: 0, z: 0 };
const _av = { x: 0, y: 0, z: 0 };
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _dir = new THREE.Vector3();

export class Pastes {
  readonly list: Paste[] = [];
  private nextId = 1;
  private readonly byCol = new Map<number, PBody>();
  private readonly byBody = new Map<number, PBody>();
  private readonly hits: PBody[] = [];
  private readonly queue: BreakItem[] = [];
  private readonly dirty: PBody[] = [];
  private readonly due: BreakItem[] = [];
  private clock = 0;
  /** Awake chunk bodies (last frame). */
  awakeChunks = 0;
  chunkBodies = 0;
  totalBroken = 0;
  private readonly offs: (() => void)[] = [];
  phone = false;

  constructor(private readonly ctx: GameContext, private readonly sound: ClipSound) {}

  init(): void {
    const ev = this.ctx.events;
    this.offs.push(
      ev.on('contact', (e) => this.onContact(e.h1, e.h2, e.force)),
      ev.on('damage.destroyed', (e) => this.near(e.position, Math.max(4, e.size * 1.2), 6)),
    );
  }

  // ─────────────────────────────── spawn ───────────────────────────────
  /**
   * Paste `clip` with its lowest point at LOCAL (x, y, z) (y = ground → it drops 0.5 m; higher = it falls).
   * yaw (rad), scale, flip (upside-down). Returns the paste.
   */
  spawn(clip: ClipData, x: number, y: number, z: number, yaw: number, scale: number, flip: boolean): Paste {
    const ctx = this.ctx;
    const s = scale;
    const bb = clip.geo.boundingBox!;
    const top = bb.max.y, bot = bb.min.y;
    const oy = y + (flip ? top : -bot) * s + 0.5;
    _q.setFromAxisAngle(_a.set(0, 1, 0), yaw);
    if (flip) _q.multiply(new THREE.Quaternion().setFromAxisAngle(_b.set(1, 0, 0), Math.PI));
    const tex = chunkTexture(clip.cells);
    const { mat, depth, u } = pasteMaterials(tex);
    u.uReveal.value = bot - 1;
    u.uScan.value = 1;
    const mesh = new THREE.Mesh(clip.geo, mat);
    mesh.customDepthMaterial = depth;
    const q = ctx.quality.current as unknown as { shadows?: boolean | string | number };
    mesh.castShadow = !!q.shadows;
    mesh.receiveShadow = true;
    mesh.frustumCulled = false;
    mesh.matrixAutoUpdate = false;
    mesh.userData.noOriginShift = true;
    mesh.userData.owner = 'clipboard';
    mesh.name = `clipboard.paste.${this.nextId}`;
    ctx.engine.scene.add(mesh);
    const p: Paste = {
      id: this.nextId++,
      clip,
      scale: s,
      flip,
      yaw,
      mesh,
      mat,
      depth,
      u,
      tex,
      data: tex.image.data as unknown as Float32Array,
      cellBody: new Array(clip.cells).fill(null),
      bodies: [],
      born: this.clock,
      reveal: 0,
      top,
      bot,
      broken: 0,
      dh: null,
      watch: false,
      dead: false,
      mass: 0,
      landed: false,
      qd: new Uint8Array(clip.cells),
    };
    clip.refs++;
    const all: number[] = [];
    for (let c = 0; c < clip.cells; c++) all.push(c);
    const pb = this.makeBody(p, all, x, oy, z, _q, true);
    pb.body.setLinvel({ x: 0, y: -0.5, z: 0 }, true);
    p.mass = pb.mass;
    // write every chunk matrix once
    this.writeBody(pb);
    tex.needsUpdate = true;
    // D01: weapons / blasts break it where they hit
    const dmg = ctx.damage;
    if (dmg) {
      try {
        const R = (clip.geo.boundingSphere?.radius ?? 20) * s;
        p.dh = dmg.register({
          kind: 'structure',
          material: 'concrete',
          center: _p.set(x, oy, z),
          radius: R,
          hp: Infinity,
          owner: this,
          height: (top - bot) * s,
          noTarget: false,
          onHit: (_h, hit) => {
            if (p.dead) return;
            const r = Math.max(clip.cell * s * 0.8, Math.min(60, (hit.input.radius || 2) * 0.8));
            this.breakAt(p, hit.point, r, 4 + Math.min(20, Math.sqrt(Math.max(0, hit.amount)) * 0.4), true);
          },
        });
      } catch (err) {
        reportError('[clipboard] damage.register failed', err);
      }
    }
    this.list.push(p);
    // director: a heavy paste falling far gets an anticipation shot
    const g = this.groundAt(x, z);
    if (p.mass >= CB.directorMass && y - g > CB.directorDrop) p.watch = true;
    return p;
  }

  /** A body carrying `cells` of p at a pose (origin = the clip centre); main = the paste's big body. */
  private makeBody(p: Paste, cells: number[], x: number, y: number, z: number, q: THREE.Quaternion, main: boolean): PBody {
    const w = this.ctx.physics.world;
    const desc = RAPIER.RigidBodyDesc.dynamic()
      .setTranslation(x, y, z)
      .setRotation({ x: q.x, y: q.y, z: q.z, w: q.w })
      .setLinearDamping(0.02)
      .setAngularDamping(main ? 0.25 : 0.6)
      .setCcdEnabled(main);
    const body = w.createRigidBody(desc);
    const pb: PBody = { paste: p, body, h: body.handle, cells, cols: [], main, vx: 0, vy: 0, vz: 0, hitF: 0, hitOther: NaN, hitCd: 0, dirty: false, moved: true, gone: false, mass: 0 };
    this.byBody.set(body.handle, pb);
    p.bodies.push(pb);
    for (const c of cells) p.cellBody[c] = pb;
    this.buildColliders(pb);
    try {
      if (main) this.ctx.physicsBudget.track(body, { owner: 'clipboard', priority: 3 });
      else {
        this.chunkBodies++;
        this.ctx.physicsBudget.track(body, { owner: 'clipboard', priority: cells.length > 1 ? 0.8 : 0.4, onRemove: (b) => this.onBudgetRemove(b) });
      }
    } catch {
      /* budget optional */
    }
    return pb;
  }

  /** (Re)build pb's colliders: one box per cell when few, else coarse boxes (≤ CB.maxColliders). */
  private buildColliders(pb: PBody): void {
    const w = this.ctx.physics.world;
    for (const h of pb.cols) {
      const c = w.getCollider(h);
      if (c) w.removeCollider(c, false);
      this.byCol.delete(h);
    }
    pb.cols.length = 0;
    const p = pb.paste, C = p.clip, s = p.scale;
    const n = pb.cells.length;
    if (!n) return;
    let f = n <= 24 ? 1 : 2;
    let groupsMap: Map<number, number[]>;
    for (;;) {
      groupsMap = new Map();
      for (const c of pb.cells) {
        const key = ((C.ck[c] / f) | 0) * 1048576 + ((C.cj[c] / f) | 0) * 1024 + ((C.ci[c] / f) | 0);
        const g = groupsMap.get(key);
        if (g) g.push(c);
        else groupsMap.set(key, [c]);
      }
      if (groupsMap.size <= CB.maxColliders || f > 64) break;
      f *= 2;
    }
    let mass = 0;
    const scaleMass = Math.pow(s, 2.5);
    const thrCap = 1.5e6;
    for (const cells of groupsMap.values()) {
      let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity, m = 0;
      for (const c of cells) {
        x0 = Math.min(x0, C.ccx[c] - C.chx[c]);
        x1 = Math.max(x1, C.ccx[c] + C.chx[c]);
        y0 = Math.min(y0, C.ccy[c] - C.chy[c]);
        y1 = Math.max(y1, C.ccy[c] + C.chy[c]);
        z0 = Math.min(z0, C.ccz[c] - C.chz[c]);
        z1 = Math.max(z1, C.ccz[c] + C.chz[c]);
        m += C.cmass[c];
      }
      m = Math.min(CB.massCap, m * scaleMass);
      mass += m;
      const desc = RAPIER.ColliderDesc.cuboid(Math.max(0.2, ((x1 - x0) / 2) * s), Math.max(0.2, ((y1 - y0) / 2) * s), Math.max(0.2, ((z1 - z0) / 2) * s))
        .setTranslation(((x0 + x1) / 2) * s, ((y0 + y1) / 2) * s, ((z0 + z1) / 2) * s)
        .setMass(m)
        .setFriction(0.9)
        .setRestitution(0.04)
        .setCollisionGroups(pb.main || pb.cells.length > 1 ? PASTE_GROUPS : CHUNK_GROUPS);
      // single chunks never break further: no contact events from them
      if (pb.cells.length > 1) desc.setActiveEvents(CFE).setContactForceEventThreshold(Math.min(thrCap, m * CB.forcePerKg * 0.25));
      const col = w.createCollider(desc, pb.body);
      this.ctx.physics.tag(col, { kind: 'wreck', material: 'concrete', data: { clipboard: p.id } });
      pb.cols.push(col.handle);
      this.byCol.set(col.handle, pb);
    }
    pb.mass = mass;
  }

  // ─────────────────────────────── breaking ───────────────────────────────
  private onContact(h1: number, h2: number, force: number): void {
    let pb = this.byCol.get(h1);
    let other = h2;
    if (!pb) {
      pb = this.byCol.get(h2);
      other = h1;
    }
    if (!pb || pb.gone) return;
    if (pb.hitF === 0) this.hits.push(pb);
    if (force > pb.hitF) {
      pb.hitF = force;
      pb.hitOther = other;
    }
    // a contact between two of our own bodies of different pastes counts for both
    const o = this.byCol.get(other);
    if (o && o !== pb && !o.gone) {
      if (o.hitF === 0) this.hits.push(o);
      if (force > o.hitF) {
        o.hitF = force;
        o.hitOther = other === h2 ? h1 : h2;
      }
    }
  }

  /** Break every cell of p within r (m) of a LOCAL point; extra = outward spread (m/s). */
  breakAt(p: Paste, at: THREE.Vector3, r: number, extra: number, now: boolean): number {
    if (p.dead) return 0;
    const C = p.clip;
    let n = 0;
    for (const pb of p.bodies) {
      if (pb.gone) continue;
      pb.body.translation(_t);
      pb.body.rotation(_r);
      _q.set(_r.x, _r.y, _r.z, _r.w);
      pb.body.linvel(_lv);
      for (const c of pb.cells) {
        _a.set(C.ccx[c] * p.scale, C.ccy[c] * p.scale, C.ccz[c] * p.scale).applyQuaternion(_q);
        const wx = _a.x + _t.x, wy = _a.y + _t.y, wz = _a.z + _t.z;
        const dx = wx - at.x, dy = wy - at.y, dz = wz - at.z;
        const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (d > r || p.qd[c]) continue;
        p.qd[c] = 1;
        const k = 1 - d / r;
        const inv = d > 1e-3 ? 1 / d : 0;
        const sp = extra * (0.35 + k) * (0.7 + Math.random() * 0.6);
        this.queue.push({
          p,
          cell: c,
          at: now ? this.clock : this.clock + (d / r) * CB.cascadeSeconds,
          vx: _lv.x + dx * inv * sp + (Math.random() - 0.5) * 2,
          vy: _lv.y + Math.abs(dy * inv) * sp * 0.4 + sp * 0.3,
          vz: _lv.z + dz * inv * sp + (Math.random() - 0.5) * 2,
          until: this.clock + 3,
        });
        n++;
      }
    }
    return n;
  }

  /** Everything near a LOCAL point (D01 destroyed things next to a paste). */
  near(at: THREE.Vector3, r: number, extra: number): void {
    for (const p of this.list) {
      if (p.dead || !p.bodies.length) continue;
      const pb = p.bodies[0];
      if (pb.gone) continue;
      pb.body.translation(_t);
      const R = (p.clip.geo.boundingSphere?.radius ?? 20) * p.scale + r;
      if ((_t.x - at.x) ** 2 + (_t.y - at.y) ** 2 + (_t.z - at.z) ** 2 > R * R) continue;
      this.breakAt(p, at, r, extra, true);
    }
  }

  /** Break the whole paste apart (bottom first, 0.6 s). */
  breakAll(p: Paste, extra = 3): number {
    if (p.dead) return 0;
    const C = p.clip;
    let n = 0;
    for (const pb of p.bodies) {
      if (pb.gone || pb.cells.length <= 1) continue;
      pb.body.linvel(_lv);
      for (const c of pb.cells) {
        if (p.qd[c]) continue;
        p.qd[c] = 1;
        const k = (C.cj[c] + 0.5) / Math.max(1, C.gy);
        const a = Math.random() * Math.PI * 2;
        this.queue.push({ p, cell: c, at: this.clock + k * CB.cascadeSeconds, vx: _lv.x + Math.cos(a) * extra, vy: _lv.y + extra * 0.5, vz: _lv.z + Math.sin(a) * extra, until: this.clock + 4 });
        n++;
      }
    }
    return n;
  }

  /** Impacts of this frame → breaks. */
  private stepHits(): void {
    const w = this.ctx.physics.world;
    for (const pb of this.hits) {
      const force = pb.hitF;
      pb.hitF = 0;
      if (pb.gone || pb.paste.dead || pb.hitCd > this.clock) continue;
      const b = pb.body;
      b.linvel(_lv);
      const dvx = pb.vx - _lv.x, dvy = pb.vy - _lv.y, dvz = pb.vz - _lv.z;
      const dv = Math.sqrt(dvx * dvx + dvy * dvy + dvz * dvz);
      let speed = dv;
      let rammer = false;
      let ram = 0;
      // something else hit us: its speed matters (a car into a tower)
      const oc = w.getCollider(pb.hitOther);
      const ob = oc ? oc.parent() : null;
      if (ob && !this.byBody.has(ob.handle) && ob.isDynamic()) {
        const ov = ob.linvel(_ov);
        const rel = Math.sqrt((ov.x - _lv.x) ** 2 + (ov.y - _lv.y) ** 2 + (ov.z - _lv.z) ** 2);
        if (rel > speed) {
          speed = rel;
          rammer = true;
          ram = ob.mass();
        }
      }
      if (speed < CB.breakSpeed || force <= 0) continue;
      if (pb.cells.length <= 1) continue;
      pb.hitCd = this.clock + 0.08;
      const p = pb.paste;
      const cellR = p.clip.cell * p.scale;
      if (rammer && ob) {
        const t = ob.translation(_ot);
        _p.set(t.x, t.y, t.z);
        const r = THREE.MathUtils.clamp(1.5 + speed * 0.12 * Math.cbrt(Math.max(1, ram) / 1500), cellR * 0.6, 20);
        this.breakAt(p, _p, r, Math.min(14, speed * 0.25), true);
        this.sound.crunch(Math.min(1, speed / 40), _p, this.listener());
        continue;
      }
      // a landing / a hit: the support point along the pre-impact velocity
      _dir.set(pb.vx, pb.vy, pb.vz);
      if (_dir.lengthSq() < 1e-6) _dir.set(0, -1, 0);
      _dir.normalize();
      this.support(pb, _dir, _p);
      const big = speed > CB.cascadeSpeed;
      const r = THREE.MathUtils.clamp(CB.breakR0 + CB.breakRk * speed, CB.breakRMin, CB.breakRMax) * Math.max(0.5, Math.sqrt(p.scale));
      const n = this.breakAt(p, _p, Math.max(r, cellR * 1.2), Math.min(16, speed * 0.18), !big);
      if (n && big && pb.cells.length > n) {
        // the rest keeps going: it hits again (floor by floor) and topples
        b.setLinvel({ x: pb.vx * CB.keepGoing, y: pb.vy * CB.keepGoing, z: pb.vz * CB.keepGoing }, true);
        const a = Math.random() * Math.PI * 2;
        const av = b.angvel(_av);
        const tk = CB.topple * Math.min(1.5, speed / 40);
        b.setAngvel({ x: av.x + Math.cos(a) * tk, y: av.y, z: av.z + Math.sin(a) * tk }, true);
      }
      if (n) this.landed(p, _p, speed, pb.mass);
    }
    this.hits.length = 0;
  }

  /** The cell of pb farthest along dir (LOCAL world) → out. */
  private support(pb: PBody, dir: THREE.Vector3, out: THREE.Vector3): void {
    const p = pb.paste, C = p.clip;
    pb.body.translation(_t);
    pb.body.rotation(_r);
    _q.set(_r.x, _r.y, _r.z, _r.w);
    let best = -Infinity;
    for (const c of pb.cells) {
      _a.set(C.ccx[c] * p.scale, C.ccy[c] * p.scale, C.ccz[c] * p.scale).applyQuaternion(_q);
      const d = _a.dot(dir);
      if (d > best) {
        best = d;
        out.set(_a.x + _t.x, _a.y + _t.y, _a.z + _t.z);
      }
    }
  }

  /** The big landing show: hit-stop, bigMoment, dust ring, a blast without fire, the roar. */
  private landed(p: Paste, at: THREE.Vector3, speed: number, mass: number): void {
    const ctx = this.ctx;
    const first = !p.landed;
    p.landed = true;
    const k = Math.min(1, mass / 20000000);
    this.sound.rubble(Math.min(1, 0.25 + k * 0.75), Math.min(1, speed / 60), at, this.listener());
    if (!first && speed < CB.cascadeSpeed) return;
    try {
      const R = (p.clip.geo.boundingSphere?.radius ?? 20) * p.scale;
      if (mass >= CB.bigMass && speed > 12) {
        if (first) ctx.features.slowmo?.hitStop?.(0.1);
        ctx.events.emit('bigMoment', { position: at.clone(), score: 1.2 + k * 2, kind: 'clipboard.land', radius: R });
      }
      const fx = ctx.fx;
      const n = mass >= CB.dustMass ? 8 : 4;
      for (let i = 0; i < n; i++) {
        const a = (i / n) * Math.PI * 2;
        _b.set(at.x + Math.cos(a) * R * 0.5, at.y + 1, at.z + Math.sin(a) * R * 0.5);
        fx.dust(_b, 1 + k * 3, 0xcdbda4);
      }
      // what is under it gets crushed (pastes are skipped: sourceRef = their owner)
      if (first && speed > 12)
        ctx.damage?.apply({ position: at.clone(), radius: Math.min(60, 4 + R * 0.6), impulse: Math.min(2e5, (mass / 1000) * speed * 0.2), kind: 'crush', source: 'clipboard.land', sourceRef: this, falloff: 'linear' });
      if (mass >= CB.dustMass && speed > CB.cascadeSpeed && first) fx.explosionEx?.({ position: at.clone(), radius: Math.min(60, 10 + R * 0.4), kind: 'impact', nearSurface: 'ground', light: false });
    } catch (err) {
      reportError('[clipboard] landing fx failed', err);
    }
  }

  /**
   * Execute due breaks: ≤ CB.perFrame new bodies and no more awake chunks than Z05's debrisBodies; when more cells are
   * due than that, neighbouring cells leave together (clusters of 2³, 4³… cells): the break still reads whole.
   */
  private stepQueue(): void {
    const Q = this.queue;
    if (!Q.length) return;
    const cap = Math.max(48, this.ctx.physicsBudget.debrisBodies ?? 64);
    const room = Math.min(CB.perFrame, cap - this.awakeChunks);
    const due = this.due;
    due.length = 0;
    let w = 0;
    for (let i = 0; i < Q.length; i++) {
      const it = Q[i];
      if (it.p.dead) continue;
      if (it.at > this.clock) Q[w++] = it;
      else due.push(it);
    }
    Q.length = w;
    if (!due.length) return;
    if (room <= 0) {
      for (const it of due) {
        if (it.until > this.clock) Q.push(it);
        else it.p.qd[it.cell] = 0;
      }
      due.length = 0;
      return;
    }
    // group the due cells per body (and per coarse grid block when over the room)
    let f = 1;
    let groupsMap: Map<string, BreakItem[]> = new Map();
    for (;;) {
      groupsMap = new Map();
      for (const it of due) {
        const pb = it.p.cellBody[it.cell];
        if (!pb || pb.gone || pb.cells.length <= 1) {
          it.p.qd[it.cell] = 0;
          continue;
        }
        const C = it.p.clip;
        const key = `${pb.h}:${(C.ci[it.cell] / f) | 0}:${(C.cj[it.cell] / f) | 0}:${(C.ck[it.cell] / f) | 0}`;
        const g = groupsMap.get(key);
        if (g) g.push(it);
        else groupsMap.set(key, [it]);
      }
      if (groupsMap.size <= room || f >= 16) break;
      f *= 2;
    }
    let made = 0;
    for (const g of groupsMap.values()) {
      if (made >= room) {
        for (const it of g) {
          if (it.until > this.clock) Q.push(it);
          else it.p.qd[it.cell] = 0;
        }
        continue;
      }
      if (this.detachGroup(g)) made++;
    }
    due.length = 0;
    // parents: rebuild colliders + split islands
    for (const pb of this.dirty) {
      pb.dirty = false;
      if (pb.gone) continue;
      this.rebuild(pb);
    }
    this.dirty.length = 0;
  }

  /** Cells (all due, same body) off their body into a new one (their mean velocity); false = nothing to do. */
  private detachGroup(items: BreakItem[]): boolean {
    const p = items[0].p;
    const pb = p.cellBody[items[0].cell];
    if (!pb || pb.gone || pb.cells.length <= 1) return false;
    const cells: number[] = [];
    let vx = 0, vy = 0, vz = 0;
    for (const it of items) {
      p.qd[it.cell] = 0;
      if (p.cellBody[it.cell] !== pb) continue;
      const i = pb.cells.indexOf(it.cell);
      if (i < 0) continue;
      cells.push(it.cell);
      vx += it.vx;
      vy += it.vy;
      vz += it.vz;
    }
    if (!cells.length) return false;
    vx /= cells.length;
    vy /= cells.length;
    vz /= cells.length;
    if (cells.length >= pb.cells.length) {
      // the whole body goes: just throw it
      pb.body.setLinvel({ x: vx, y: vy, z: vz }, true);
      return false;
    }
    for (const c of cells) pb.cells.splice(pb.cells.indexOf(c), 1);
    if (!pb.dirty) {
      pb.dirty = true;
      this.dirty.push(pb);
    }
    pb.body.translation(_t);
    pb.body.rotation(_r);
    _q.set(_r.x, _r.y, _r.z, _r.w);
    const nb = this.makeBody(p, cells, _t.x, _t.y, _t.z, _q, false);
    nb.body.setLinvel({ x: vx, y: vy, z: vz }, true);
    const sp = cells.length > 1 ? 1.2 : 2.5;
    nb.body.setAngvel({ x: (Math.random() - 0.5) * sp, y: (Math.random() - 0.5) * sp, z: (Math.random() - 0.5) * sp }, true);
    nb.vx = vx;
    nb.vy = vy;
    nb.vz = vz;
    p.broken += cells.length;
    this.totalBroken += cells.length;
    return true;
  }

  /** pb lost cells: new colliders; islands not attached to the biggest one become their own bodies. */
  private rebuild(pb: PBody): void {
    const p = pb.paste, C = p.clip;
    if (!pb.cells.length) {
      this.dropBody(pb, false);
      return;
    }
    // connectivity flood over the 6-neighbourhood of the grid
    const mark = new Map<number, number>();
    for (const c of pb.cells) mark.set(c, -1);
    const islands: number[][] = [];
    const stack: number[] = [];
    for (const c0 of pb.cells) {
      if (mark.get(c0) !== -1) continue;
      const isl: number[] = [];
      const id = islands.length;
      mark.set(c0, id);
      stack.push(c0);
      while (stack.length) {
        const c = stack.pop()!;
        isl.push(c);
        const i = C.ci[c], j = C.cj[c], k = C.ck[c];
        for (let d = 0; d < 6; d++) {
          const ni = i + (d === 0 ? 1 : d === 1 ? -1 : 0), nj = j + (d === 2 ? 1 : d === 3 ? -1 : 0), nk = k + (d === 4 ? 1 : d === 5 ? -1 : 0);
          if (ni < 0 || nj < 0 || nk < 0 || ni >= C.gx || nj >= C.gy || nk >= C.gz) continue;
          const nc = C.grid[(nk * C.gy + nj) * C.gx + ni];
          if (nc < 0 || mark.get(nc) !== -1) continue;
          mark.set(nc, id);
          stack.push(nc);
        }
      }
      islands.push(isl);
    }
    let big = 0;
    for (let i = 1; i < islands.length; i++) if (islands[i].length > islands[big].length) big = i;
    if (islands.length > 1) {
      pb.body.translation(_t);
      pb.body.rotation(_r);
      pb.body.linvel(_lv);
      const av = pb.body.angvel(_av);
      _q.set(_r.x, _r.y, _r.z, _r.w);
      const com = pb.body.worldCom();
      for (let i = 0; i < islands.length; i++) {
        if (i === big) continue;
        const isl = islands[i];
        // island velocity = the parent's velocity at the island's centre
        let cx = 0, cy = 0, cz = 0;
        for (const c of isl) {
          cx += C.ccx[c];
          cy += C.ccy[c];
          cz += C.ccz[c];
        }
        _a.set((cx / isl.length) * p.scale, (cy / isl.length) * p.scale, (cz / isl.length) * p.scale).applyQuaternion(_q);
        const rx = _a.x + _t.x - com.x, ry = _a.y + _t.y - com.y, rz = _a.z + _t.z - com.z;
        const vx = _lv.x + av.y * rz - av.z * ry, vy = _lv.y + av.z * rx - av.x * rz, vz = _lv.z + av.x * ry - av.y * rx;
        const nb = this.makeBody(p, isl.slice(), _t.x, _t.y, _t.z, _q, false);
        nb.body.setLinvel({ x: vx, y: vy, z: vz }, true);
        nb.body.setAngvel(av, true);
        nb.vx = vx;
        nb.vy = vy;
        nb.vz = vz;
      }
      pb.cells = islands[big];
      for (const c of pb.cells) p.cellBody[c] = pb;
    }
    this.buildColliders(pb);
    pb.body.wakeUp();
  }

  private dropBody(pb: PBody, removeBody: boolean): void {
    if (pb.gone) return;
    pb.gone = true;
    const w = this.ctx.physics.world;
    for (const h of pb.cols) this.byCol.delete(h);
    this.byBody.delete(pb.h);
    if (!pb.main) this.chunkBodies--;
    const p = pb.paste;
    for (const c of pb.cells) if (p.cellBody[c] === pb) p.cellBody[c] = null;
    const i = p.bodies.indexOf(pb);
    if (i >= 0) p.bodies.splice(i, 1);
    if (removeBody) {
      const b = w.getRigidBody(pb.h);
      if (b) {
        try {
          this.ctx.physicsBudget.untrack(b);
        } catch {
          /* optional */
        }
        w.removeRigidBody(b);
      }
    }
  }

  /** Z05 removes one of our chunk bodies (cleanup / over maxBodies): its cells stay as static rubble. */
  private onBudgetRemove(b: RAPIER_T.RigidBody): void {
    const pb = this.byBody.get(b.handle);
    if (pb) this.dropBody(pb, false);
  }

  // ─────────────────────────────── frame ───────────────────────────────
  update(realDt: number): void {
    this.clock += realDt;
    if (!this.list.length) return;
    this.stepHits();
    this.stepQueue();
    let awake = 0;
    for (let i = 0; i < this.list.length; i++) {
      const p = this.list[i];
      if (p.dead) continue;
      // shimmer-in
      if (p.reveal < 1) {
        p.reveal = Math.min(1, p.reveal + realDt / CB.revealSeconds);
        p.u.uReveal.value = p.reveal >= 1 ? 1e6 : p.bot - 1 + (p.top - p.bot + 2) * p.reveal;
        p.u.uScan.value = p.reveal >= 1 ? 0 : 1;
      }
      let wrote = false;
      for (let k = 0; k < p.bodies.length; k++) {
        const pb = p.bodies[k];
        const b = pb.body;
        if (b.isSleeping() && !pb.moved) continue;
        pb.moved = false;
        if (!pb.main) awake++;
        b.linvel(_lv);
        pb.vx = _lv.x;
        pb.vy = _lv.y;
        pb.vz = _lv.z;
        this.writeBody(pb);
        wrote = true;
      }
      if (wrote) p.tex.needsUpdate = true;
      // D01 pose + director anticipation (main body)
      let main: PBody | null = null;
      for (let k = 0; k < p.bodies.length; k++) if (p.bodies[k].main) main = p.bodies[k];
      if (main && !main.body.isSleeping()) {
        main.body.translation(_t);
        if (p.dh) p.dh.setPose(_p.set(_t.x, _t.y, _t.z));
        if (p.watch) this.watchFall(p, main);
      }
    }
    this.awakeChunks = awake;
  }

  private watchFall(p: Paste, pb: PBody): void {
    if (pb.vy > -15) return;
    pb.body.translation(_t);
    const g = this.groundAt(_t.x, _t.z);
    const low = _t.y + p.bot * p.scale;
    const eta = (low - g) / -pb.vy;
    if (eta > 1.7 || eta < 0.2) return;
    p.watch = false;
    try {
      this.ctx.director?.request({ position: _p.set(_t.x, g, _t.z), kind: 'clipboard', predictedAt: eta, radius: (p.top - p.bot) * p.scale, score: 2.5 });
    } catch {
      /* director optional */
    }
  }

  /** pb's body pose × scale → the matrix of every cell it carries. */
  private writeBody(pb: PBody): void {
    const b = pb.body;
    b.translation(_t);
    b.rotation(_r);
    const s = pb.paste.scale;
    _m.compose(_p.set(_t.x, _t.y, _t.z), _q.set(_r.x, _r.y, _r.z, _r.w), _s.set(s, s, s));
    const e = _m.elements;
    const D = pb.paste.data;
    const cells = pb.cells;
    for (let i = 0; i < cells.length; i++) {
      const o = cells[i] * 16;
      for (let k = 0; k < 16; k++) D[o + k] = e[k];
    }
  }

  // ─────────────────────────────── lifecycle ───────────────────────────────
  /** Remove a paste: bodies, D01, mesh, its material / texture (the clip geometry is the clip's). */
  remove(p: Paste): void {
    if (p.dead) return;
    p.dead = true;
    for (const pb of p.bodies.slice()) this.dropBody(pb, true);
    p.bodies.length = 0;
    try {
      p.dh?.unregister();
    } catch {
      /* optional */
    }
    p.dh = null;
    p.mesh.removeFromParent();
    p.mat.dispose();
    p.depth.dispose();
    p.tex.dispose();
    p.clip.refs--;
    if (p.clip.dropped && p.clip.refs <= 0) p.clip.geo.dispose();
    const i = this.list.indexOf(p);
    if (i >= 0) this.list.splice(i, 1);
  }

  clear(): number {
    const n = this.list.length;
    for (const p of this.list.slice()) this.remove(p);
    this.queue.length = 0;
    this.hits.length = 0;
    return n;
  }

  /** A paste still standing (its main body holds more than a third of the cells). */
  alive(p: Paste): boolean {
    if (p.dead) return false;
    const m = p.bodies.find((x) => x.main);
    return !!m && m.cells.length > p.clip.cells / 3;
  }

  shift(dx: number, dz: number): void {
    for (const p of this.list) {
      const D = p.data;
      for (let c = 0; c < p.clip.cells; c++) {
        D[c * 16 + 12] -= dx;
        D[c * 16 + 14] -= dz;
      }
      p.tex.needsUpdate = true;
    }
  }

  info(): PasteInfo[] {
    const o = this.ctx.origin.offset;
    return this.list.map((p) => {
      const m = p.bodies.find((x) => x.main) ?? p.bodies[0];
      if (m) m.body.translation(_t);
      else {
        _t.x = p.data[12];
        _t.y = p.data[13];
        _t.z = p.data[14];
      }
      return {
        id: p.id,
        clip: p.clip.id,
        ax: Math.round(_t.x + o.x),
        ay: Math.round(_t.y),
        az: Math.round(_t.z + o.z),
        scale: p.scale,
        mass: Math.round(p.mass / 1000),
        pieces: p.bodies.length,
        broken: p.broken,
      };
    });
  }

  private groundAt(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  }

  private listener(): THREE.Vector3 {
    return this.ctx.engine.camera.getWorldPosition(_b);
  }

  dispose(): void {
    this.clear();
    for (const f of this.offs) f();
    this.offs.length = 0;
  }
}
