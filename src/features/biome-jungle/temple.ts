import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { libMaterial } from '../../core/materials';
import { G, groups, RAPIER as R } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { hash2 } from '../../terrain/gen/noise';
import { templeBase, type TempleSite } from '../../terrain/gen/jungleSites';
import type { DamageInput } from '../damage/types';
import type { LinkDef, SegmentDef, StructureHandle } from '../collapse/types';
import { CFG } from './config';
import type { SiteStructure } from './streamer';

/**
 * B06 · a stepped TEMPLE ruin (site: gen/jungleSites.ts `templeAt`). ONE InstancedMesh of unit cubes (instance
 * colours): every tier = a mossy core box + its shell of 4 m blocks (a few missing or knocked askew: it's a ruin), a
 * staircase up the front with sloped balustrades, the golden shrine on top (pillars, roof, the idol). Colliders: one
 * fixed body (a cuboid per tier, an inclined slab per stair flight, the shrine). D03 (`ctx.collapse`): one segment per
 * tier + the shrine, each supporting the next: a rocketed tier gives way and everything above it slumps and slides.
 * Hits pop SHELL BLOCKS out of the faces as D01 debris (stone boxes flying away from the blast); a tier that lost a
 * third of its shell gives way. Hitting the golden shrine releases the stone balls (balls.ts).
 * Instance space: the mesh sits at the temple's base centre (LOCAL, core shifts it), unrotated; the yaw is baked in.
 */

const STONE = [0xa59a7c, 0x9c9176, 0xb0a585, 0x968b6e];
const MOSS = [0x7a8a63, 0x6f8258, 0x86946c];
const CORE = 0x6e7458;
const STAIR = 0xb8ad8e;
const GOLD = 0xe8b84a;
const GOLD_DARK = 0xc9962e;

let UNIT: THREE.BoxGeometry | null = null;
function unitBox(): THREE.BoxGeometry {
  return (UNIT ??= new THREE.BoxGeometry(1, 1, 1));
}

interface Inst {
  /** Temple-frame transform (unrotated: x right, y up, z front). */
  m: THREE.Matrix4;
  seg: number;
  color: number;
  /** A shell block (pops out of the face). */
  shell: boolean;
  /** Centre in the temple frame (shell blocks: pop tests). */
  x: number;
  y: number;
  z: number;
}

export interface TempleHooks {
  /** The golden shrine was hit: release the stone balls. */
  onIdol(t: JungleTemple): void;
  /** A tier gave way (D03): the upper tiers start to slump. */
  onCollapse(t: JungleTemple, tier: number): void;
}

const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _s = new THREE.Vector3();
const _p = new THREE.Vector3();
const _vel = new THREE.Vector3();
const _ang = new THREE.Vector3();
const _half = new THREE.Vector3();
const _col = new THREE.Color();
const ZERO = new THREE.Matrix4().makeScale(0, 0, 0);
const Y = new THREE.Vector3(0, 1, 0);

export class JungleTemple implements SiteStructure {
  readonly kind = 'temple';
  readonly key: string;
  readonly name: string;
  readonly ax: number;
  readonly az: number;
  mesh: THREE.InstancedMesh | null = null;
  private body: RAPIER.RigidBody | null = null;
  private handle: StructureHandle | null = null;
  private insts: Inst[] = [];
  /** Instance ids per segment, local (segment-frame) matrices per instance. */
  private segIds: number[][] = [];
  private local: THREE.Matrix4[] = [];
  private gone: Uint8Array = new Uint8Array(0);
  /** Segment moved by D03 (falling / fallen / broken): no more pops from its stale rest positions. */
  private moved: Uint8Array = new Uint8Array(0);
  private shellCount: number[] = [];
  private popped: number[] = [];
  /** Segment centres + half extents in the temple frame. */
  private segC: THREE.Vector3[] = [];
  private segH: THREE.Vector3[] = [];
  /** Heights in the temple frame: top of each tier, the platform. */
  readonly tierTop: number[] = [];
  platform = 0;
  /** Shrine box (temple frame). */
  private shrineC = new THREE.Vector3();
  private shrineH = new THREE.Vector3();
  idolFired = false;
  collapsed = false;
  popsTotal = 0;
  private readonly cosY: number;
  private readonly sinY: number;

  constructor(
    private ctx: GameContext,
    readonly site: TempleSite,
    private hooks: TempleHooks,
  ) {
    this.key = `temple.${site.key}`;
    this.name = site.name;
    this.ax = site.x;
    this.az = site.z;
    this.cosY = Math.cos(site.yaw);
    this.sinY = Math.sin(site.yaw);
  }

  /** Temple frame → LOCAL world. */
  toWorld(x: number, y: number, z: number, out: THREE.Vector3): THREE.Vector3 {
    const o = this.ctx.origin.offset;
    // yaw rotation about +Y (forward = +Z → (sin yaw, cos yaw))
    out.set(this.site.x - o.x + x * this.cosY + z * this.sinY, this.site.y + y, this.site.z - o.z - x * this.sinY + z * this.cosY);
    return out;
  }

  /** LOCAL world → temple frame. */
  toFrame(p: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
    const o = this.ctx.origin.offset;
    const dx = p.x + o.x - this.site.x;
    const dz = p.z + o.z - this.site.z;
    out.set(dx * this.cosY - dz * this.sinY, p.y - this.site.y, dx * this.sinY + dz * this.cosY);
    return out;
  }

  *build(): Generator<void, boolean, void> {
    const ctx = this.ctx;
    const t = this.site;
    // a highway through the footprint: no temple here
    const o = ctx.origin.offset;
    if (ctx.highways?.isOnHighway?.(t.x - o.x, t.z - o.z)) return false;
    this.plan();
    yield;
    // the mesh
    const n = this.insts.length;
    const mesh = new THREE.InstancedMesh(unitBox(), libMaterial('ic.flat', ctx), n);
    mesh.userData.owner = 'jungle.temple';
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    for (let i = 0; i < n; i++) {
      const it = this.insts[i];
      _m.makeRotationY(t.yaw).multiply(it.m);
      mesh.setMatrixAt(i, _m);
      mesh.setColorAt(i, _col.setHex(it.color));
    }
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    mesh.computeBoundingSphere();
    this.toWorld(0, 0, 0, _p);
    mesh.position.copy(_p);
    mesh.frustumCulled = true;
    ctx.engine.scene.add(mesh);
    this.mesh = mesh;
    this.gone = new Uint8Array(n);
    yield;
    // colliders: one fixed body at the base centre, yawed
    const w = ctx.physics.world;
    _q.setFromAxisAngle(Y, t.yaw);
    const body = w.createRigidBody(R.RigidBodyDesc.fixed().setTranslation(_p.x, _p.y, _p.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }));
    this.body = body;
    const segCols: number[][] = [];
    const cuboid = (hx: number, hy: number, hz: number, x: number, y: number, z: number, rotX = 0): number => {
      const d = R.ColliderDesc.cuboid(hx, hy, hz)
        .setTranslation(x, y, z)
        .setFriction(0.9)
        .setCollisionGroups(groups(G.WORLD, G.ALL));
      if (rotX) {
        const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), rotX);
        d.setRotation({ x: q.x, y: q.y, z: q.z, w: q.w });
      }
      const c = w.createCollider(d, body);
      ctx.physics.tag(c, { kind: 'building', material: 'rock' });
      return c.handle;
    };
    const base = templeBase(t);
    const run = base.run;
    for (let s = 0; s < t.n; s++) {
      const c = this.segC[s];
      const h = this.segH[s];
      const cols = [cuboid(h.x, h.y, h.z, c.x, c.y, c.z)];
      // the stair flight up this tier's front: an inclined slab under the treads
      const zf = h.z;
      const y0 = s === 0 ? 0 : this.tierTop[s - 1];
      const y1 = this.tierTop[s];
      const dz = run;
      const dy = y1 - y0;
      const L = Math.sqrt(dz * dz + dy * dy);
      const th = Math.atan2(dy, dz);
      const midZ = zf + run * 0.5;
      const midY = (y0 + y1) * 0.5;
      cols.push(cuboid((t.stairW * t.b) / 2, 0.6, L / 2, 0, midY - 0.6 * Math.cos(th), midZ - 0.6 * Math.sin(th), th));
      segCols.push(cols);
    }
    segCols.push([cuboid(this.shrineH.x, this.shrineH.y, this.shrineH.z, this.shrineC.x, this.shrineC.y, this.shrineC.z)]);
    yield;
    // D03: tiers + shrine, each supporting the next
    const collapse = ctx.collapse;
    if (collapse) {
      const segs: SegmentDef[] = [];
      const nSeg = this.segC.length;
      this.moved = new Uint8Array(nSeg);
      for (let s = 0; s < nSeg; s++) {
        const c = this.toWorld(this.segC[s].x, this.segC[s].y, this.segC[s].z, new THREE.Vector3());
        const h = this.segH[s];
        const vol = 8 * h.x * h.y * h.z;
        const tier = s < t.n;
        segs.push({
          center: c,
          half: h.clone(),
          quat: _q.clone(),
          mass: vol * (tier ? 900 : 600),
          hp: tier ? (t.great ? CFG.temple.hpGreat : CFG.temple.hp) * (s === 0 ? 2.5 : 1 - 0.08 * s) : CFG.temple.hp * 0.5,
          material: 'stone',
          colliders: segCols[s],
          write: (i: number, m: THREE.Matrix4 | null) => this.writeSeg(i, m),
        });
      }
      const links: LinkDef[] = [{ a: -1, b: 0, strength: 1 }];
      for (let s = 1; s < nSeg; s++) links.push({ a: s - 1, b: s, strength: 1 });
      try {
        this.handle = collapse.register({
          name: this.name,
          kind: 'wonder',
          segments: segs,
          links,
          mode: 'auto',
          stageDelay: [0.15, 0.9],
          damageKind: 'structure',
          debrisLook: 'stone',
          color: 0xa59a7c,
          onFall: (list) => this.onFall(list),
          onRestore: () => this.restoreInstances(),
        });
      } catch {
        this.handle = null;
      }
    }
    return true;
  }

  /** Every instance of the temple in its own frame. */
  private plan(): void {
    const t = this.site;
    const b = t.b;
    const base = templeBase(t);
    const run = base.run;
    const tierH = t.layers * b;
    // tier 0 is a plinth from the lowest footprint ground: whole blocks above the highest + one tier
    const tier0H = Math.ceil((t.top - t.y) / b) * b + tierH;
    const ins = this.insts;
    const add = (seg: number, x: number, y: number, z: number, sx: number, sy: number, sz: number, color: number, shell = false, rx = 0, ry = 0, rz = 0) => {
      const m = new THREE.Matrix4();
      _q.setFromEuler(new THREE.Euler(rx, ry, rz));
      m.compose(_v.set(x, y, z), _q, _s.set(sx, sy, sz));
      ins.push({ m, seg, color, shell, x, y, z });
    };
    let y = 0;
    for (let s = 0; s < t.n; s++) {
      const H = s === 0 ? tier0H : tierH;
      const N = t.T + 2 * t.inset * (t.n - 1 - s);
      const side = N * b;
      this.segC.push(new THREE.Vector3(0, y + H / 2, 0));
      this.segH.push(new THREE.Vector3(side / 2, H / 2, side / 2));
      this.tierTop.push(y + H);
      // the core (its top is the mossy tread band)
      add(s, 0, y + H / 2 - 0.01, 0, side - 2 * b + 0.05, H - 0.02, side - 2 * b + 0.05, CORE);
      // the shell: the perimeter blocks of every layer
      const L = Math.round(H / b);
      let shells = 0;
      for (let l = 0; l < L; l++) {
        const by = y + (l + 0.5) * b;
        for (let i = 0; i < N; i++) {
          for (let k = 0; k < N; k++) {
            if (i !== 0 && i !== N - 1 && k !== 0 && k !== N - 1) continue;
            const hsh = hash2(t.ci * 131 + s, i * 37 + l, k, 5300 + t.cj);
            // ruin: a few blocks are missing on the upper layers, a few knocked askew
            if (l === L - 1 && hsh < 0.035) continue;
            const askew = hsh > 0.955;
            const bx = (i - (N - 1) / 2) * b;
            const bz = (k - (N - 1) / 2) * b;
            const mossy = hash2(t.ci + i, t.cj + k, l * 7 + s, 5301) < 0.25 + 0.4 * (1 - l / Math.max(1, L)) * (s === 0 ? 1 : 0.5);
            const color = mossy ? MOSS[Math.floor(hsh * 997) % MOSS.length] : STONE[Math.floor(hsh * 991) % STONE.length];
            const j = askew ? (hsh - 0.955) * 8 - 0.18 : 0;
            add(s, bx + j * b * 0.6, by - (askew ? 0.12 : 0), bz - j * b * 0.4, b * 0.985, b * 0.985, b * 0.985, color, true, 0, j * 1.5, j * 0.6);
            shells++;
          }
        }
      }
      this.shellCount.push(shells);
      this.popped.push(0);
      // the stair flight up the front of this tier (resting on the tier below / the ground), and its balustrades
      const y0 = s === 0 ? 0 : this.tierTop[s - 1];
      const rise = H;
      const steps = Math.max(3, Math.round(rise / (b / 2)));
      const zf = side / 2;
      const d = run / steps;
      const sw = t.stairW * b;
      for (let k = 0; k < steps; k++) {
        const top = y0 + ((k + 1) * rise) / steps;
        const zc = zf + run - (k + 0.5) * d;
        add(s, 0, (y0 + top) / 2, zc, sw, top - y0, d + 0.04, k % 2 ? STAIR : 0xaea383);
      }
      const Ls = Math.sqrt(run * run + rise * rise);
      const th = Math.atan2(rise, run);
      for (const sx of [-1, 1]) add(s, sx * (sw / 2 + 0.55), y0 + rise / 2 + 0.45, zf + run / 2, 1.1, 1.3, Ls, MOSS[1], false, th, 0, 0);
      y += H;
    }
    this.platform = y;
    // the golden shrine: a stone pedestal, four pillars, a roof slab with gold trim, the idol
    const sb = t.great ? 3.2 : 2.6;
    const ph = t.great ? 6.5 : 5;
    const sIdx = t.n;
    const P0 = y;
    add(sIdx, 0, P0 + 0.6, 0, sb * 2.4, 1.2, sb * 2.4, STAIR);
    for (const [px, pz] of [[-1, -1], [1, -1], [-1, 1], [1, 1]] as const) add(sIdx, px * sb, P0 + 1.2 + ph / 2, pz * sb, 1.2, ph, 1.2, STONE[0]);
    add(sIdx, 0, P0 + 1.2 + ph + 0.45, 0, sb * 2.7, 0.9, sb * 2.7, STONE[2]);
    add(sIdx, 0, P0 + 1.2 + ph + 1.1, 0, sb * 2.2, 0.4, sb * 2.2, GOLD_DARK);
    add(sIdx, 0, P0 + 1.2 + ph + 1.75, 0, sb * 1.2, 0.9, sb * 1.2, GOLD, false, 0, Math.PI / 4, 0);
    add(sIdx, 0, P0 + 2.0, 0, 1.6, 1.6, 1.6, STONE[1]);
    add(sIdx, 0, P0 + 2.8 + 1.3, 0, 1.7, 2.6, 1.4, GOLD);
    add(sIdx, 0, P0 + 2.8 + 2.9, 0, 1.2, 1.0, 1.2, GOLD, false, 0, Math.PI / 4, 0);
    const shH = (1.2 + ph + 2.2) / 2;
    this.shrineC.set(0, P0 + shH, 0);
    this.shrineH.set(sb * 1.35, shH, sb * 1.35);
    this.segC.push(this.shrineC.clone());
    this.segH.push(this.shrineH.clone());
    // segment membership + local (segment-frame) matrices
    const nSeg = this.segC.length;
    for (let s = 0; s < nSeg; s++) this.segIds.push([]);
    for (let i = 0; i < ins.length; i++) {
      const it = ins[i];
      this.segIds[it.seg].push(i);
      const c = this.segC[it.seg];
      this.local.push(new THREE.Matrix4().makeTranslation(-c.x, -c.y, -c.z).multiply(it.m));
    }
  }

  /** D03 hands segment i's LOCAL world frame (null = gone). */
  private writeSeg(i: number, m: THREE.Matrix4 | null): void {
    const mesh = this.mesh;
    if (!mesh) return;
    const ids = this.segIds[i];
    if (!ids) return;
    // moved = anything but its rest frame (a re-pose at rest, e.g. on register / restore, keeps the pops alive)
    if (this.moved.length > i) {
      if (!m) this.moved[i] = 1;
      else {
        const c = this.segC[i];
        this.toWorld(c.x, c.y, c.z, _v);
        const e = m.elements;
        const off = Math.abs(e[12] - _v.x) + Math.abs(e[13] - _v.y) + Math.abs(e[14] - _v.z);
        const rot = Math.abs(e[0] - this.cosY) + Math.abs(e[1]) + Math.abs(e[5] - 1);
        this.moved[i] = off > 0.08 || rot > 0.002 ? 1 : 0;
      }
    }
    const px = mesh.position.x;
    const py = mesh.position.y;
    const pz = mesh.position.z;
    for (const k of ids) {
      if (!m || this.gone[k]) {
        mesh.setMatrixAt(k, ZERO);
        continue;
      }
      _m2.multiplyMatrices(m, this.local[k]);
      _m2.elements[12] -= px;
      _m2.elements[13] -= py;
      _m2.elements[14] -= pz;
      mesh.setMatrixAt(k, _m2);
    }
    mesh.instanceMatrix.needsUpdate = true;
    // a moving tier's bounds leave the rest sphere: never cull it while things fall
    if (this.moved[i]) mesh.frustumCulled = false;
  }

  private onFall(list: number[]): void {
    let low = Infinity;
    for (const s of list) {
      if (s < low) low = s;
      if (s < this.moved.length) this.moved[s] = 1;
    }
    if (!this.collapsed) {
      this.collapsed = true;
      this.hooks.onCollapse(this, low);
    }
  }

  /** After a D01 / D03 restore: every block back. */
  private restoreInstances(): void {
    const mesh = this.mesh;
    if (!mesh) return;
    this.gone.fill(0);
    this.moved.fill(0);
    for (let s = 0; s < this.popped.length; s++) this.popped[s] = 0;
    for (let i = 0; i < this.insts.length; i++) {
      _m.makeRotationY(this.site.yaw).multiply(this.insts[i].m);
      mesh.setMatrixAt(i, _m);
    }
    mesh.instanceMatrix.needsUpdate = true;
    mesh.frustumCulled = true;
    this.idolFired = false;
    this.collapsed = false;
  }

  /**
   * A D01 hit somewhere (LOCAL input): pop shell blocks within its reach out of the faces (D01 debris), hit the shrine
   * → the idol. Returns the blocks popped.
   */
  hit(input: Readonly<DamageInput>): number {
    const mesh = this.mesh;
    if (!mesh) return 0;
    const t = this.site;
    const p = this.toFrame(input.position, _p);
    const base = templeBase(t);
    const reach = input.radius + t.b;
    const hs = base.side / 2 + base.run + reach;
    if (Math.abs(p.x) > hs || Math.abs(p.z) > hs || p.y < -reach || p.y > this.platform + 14 + reach) return 0;
    // the golden shrine
    const sc = this.shrineC;
    const sh = this.shrineH;
    if (!this.idolFired && Math.abs(p.x - sc.x) < sh.x + input.radius + 1 && Math.abs(p.y - sc.y) < sh.y + input.radius + 1 && Math.abs(p.z - sc.z) < sh.z + input.radius + 1 && !(this.moved.length > t.n && this.moved[t.n])) {
      this.idolFired = true;
      this.hooks.onIdol(this);
    }
    const kind = input.kind;
    if (kind === 'fire' || kind === 'flood' || kind === 'electric' || kind === 'shake' || kind === 'lava') return 0;
    // small knocks (debris landing, a slow bump) never pop blocks: no chain reaction of blocks popping blocks
    if ((kind === 'impact' || kind === 'crush') && input.impulse < CFG.temple.minImpact) return 0;
    const bullet = kind === 'bullet';
    const r = bullet ? 2.2 : input.radius * (kind === 'explosion' ? 1.05 : 0.8) + t.b * 0.45;
    const maxPops = bullet ? (Math.random() < 0.3 ? 1 : 0) : Math.min(CFG.temple.popsPerHit, Math.max(2, Math.round(input.radius * 2.2)));
    if (maxPops <= 0) return 0;
    const r2 = r * r;
    let popped = 0;
    const ins = this.insts;
    // nearest first would need a sort: walk the list, keep it cheap (≤ ~1,400 blocks, per hit only)
    for (let i = 0; i < ins.length && popped < maxPops; i++) {
      const it = ins[i];
      if (!it.shell || this.gone[i] || this.moved[it.seg]) continue;
      const dx = it.x - p.x;
      const dy = it.y - p.y;
      const dz = it.z - p.z;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 > r2) continue;
      this.pop(i, p, Math.sqrt(d2), r, input.kind === 'explosion' ? 1 : 0.55);
      popped++;
    }
    if (popped) {
      mesh.instanceMatrix.needsUpdate = true;
      // a tier that lost a third of its shell gives way (D03 slumps everything above it)
      for (let s = 0; s < t.n; s++) {
        if (this.popped[s] >= this.shellCount[s] * CFG.temple.giveWay && this.handle?.alive(s) && !this.moved[s]) {
          this.handle.breakSegment(s);
          break;
        }
      }
    }
    return popped;
  }

  /** Pop one shell block out as D01 debris, flung away from `from` (temple frame). */
  private pop(i: number, from: THREE.Vector3, d: number, r: number, power: number): void {
    const ctx = this.ctx;
    const it = this.insts[i];
    this.gone[i] = 1;
    this.popped[it.seg]++;
    this.popsTotal++;
    this.mesh!.setMatrixAt(i, ZERO);
    const b = this.site.b;
    // outward: away from the blast, biased out of the face the block sits in
    let dx = it.x - from.x;
    let dy = it.y - from.y + 1.5;
    let dz = it.z - from.z;
    const h = this.segH[it.seg];
    if (Math.abs(it.x) > h.x - b) dx += Math.sign(it.x) * 4;
    if (Math.abs(it.z) > h.z - b) dz += Math.sign(it.z) * 4;
    const l = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
    const sp = (7 + 17 * Math.max(0, 1 - d / Math.max(r, 1))) * power;
    // velocity in the temple frame → world (yaw)
    const vx = (dx / l) * sp;
    const vz = (dz / l) * sp;
    _vel.set(vx * this.cosY + vz * this.sinY, (dy / l) * sp + 4 * power, -vx * this.sinY + vz * this.cosY);
    _ang.set((Math.random() - 0.5) * 4, (Math.random() - 0.5) * 4, (Math.random() - 0.5) * 4);
    this.toWorld(it.x, it.y, it.z, _v);
    _q.setFromAxisAngle(Y, this.site.yaw);
    _half.set(b * 0.49, b * 0.49, b * 0.49);
    ctx.damage?.debris.spawn({ position: _v, quaternion: _q, half: _half, shape: 'box', look: 'stone', color: it.color, velocity: _vel, angular: _ang, mass: 4000, life: CFG.temple.debrisLife, settle: 'rubble' });
  }

  /** Break tier i (default 1: everything above slumps). */
  collapseTier(i = 1): boolean {
    const h = this.handle;
    const s = Math.max(0, Math.min(this.site.n - 1, i));
    if (!h || !h.alive(s)) return false;
    // blow its front face out first (the moment reads)
    const c = this.segC[s];
    _p.set(0, c.y, this.segH[s].z);
    const p = this.toWorld(0, c.y, this.segH[s].z, new THREE.Vector3());
    this.ctx.fx.blast?.({ position: p, radius: 9, fireball: 4, damage: false, source: 'jungle.temple', fires: false });
    for (let k = 0, n = 0; k < this.insts.length && n < 18; k++) {
      const it = this.insts[k];
      if (it.seg !== s || !it.shell || this.gone[k] || it.z < this.segH[s].z - this.site.b) continue;
      this.pop(k, _p, 3, 12, 1);
      n++;
    }
    if (this.mesh) this.mesh.instanceMatrix.needsUpdate = true;
    h.breakSegment(s);
    return true;
  }

  /** The front edge of the platform (LOCAL world) and the stairs' forward direction (world, horizontal). */
  releasePoint(out: THREE.Vector3, dir: THREE.Vector3): void {
    const t = this.site;
    this.toWorld(0, this.platform + 3.3, (t.T * t.b) / 2 + 1.5, out);
    dir.set(this.sinY, 0, this.cosY);
  }

  /** A viewpoint `dist` m in front of the stairs, facing them (ABSOLUTE). */
  view(dist = 120): { x: number; z: number; heading: number; agl: number } {
    const t = this.site;
    const base = templeBase(t);
    const f = base.side / 2 + base.run + dist;
    const x = t.x + this.sinY * f;
    const z = t.z + this.cosY * f;
    // facing back toward the temple: direction (−sin, −cos) → heading = atan2(dx, −dz)
    const heading = ((Math.atan2(-this.sinY, this.cosY) * 180) / Math.PI + 360) % 360;
    return { x, z, heading, agl: 0.6 };
  }

  update(): void {}

  shift(): void {
    // the mesh / body are top-level (core shifts them); D03 keeps its own coordinates; everything cached is ABSOLUTE
  }

  restore(): void {
    this.restoreInstances();
  }

  setHidden(on: boolean): void {
    if (this.mesh) this.mesh.visible = !on;
  }

  info(): string {
    const t = this.site;
    const h = Math.round(this.platform + (t.great ? 11 : 9));
    return `🛕 ${this.name} (${t.key}) · ${t.n} tiers, ${h} m to the shrine · ${this.popsTotal} blocks blown out${this.collapsed ? ' · collapsing / collapsed' : ''}${this.idolFired ? ' · the idol has been taken' : ''}`;
  }

  dispose(): void {
    const ctx = this.ctx;
    const h = this.handle;
    this.handle = null;
    if (h) {
      // never inside D03 callbacks: the streamer disposes from its own update
      try {
        h.unregister();
      } catch {
        /* gone */
      }
    }
    if (this.body) ctx.physics.world.removeRigidBody(this.body);
    this.body = null;
    if (this.mesh) {
      this.mesh.removeFromParent();
      this.mesh.dispose();
    }
    this.mesh = null;
  }
}
