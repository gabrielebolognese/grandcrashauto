import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { libMaterial, sharedBasic, sharedStandard } from '../../core/materials';
import { G, groups, RAPIER as R, type SurfaceMaterial } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { hash2 } from '../../terrain/gen/noise';
import type { CampSite } from '../../terrain/gen/jungleSites';
import type { DamageInput } from '../damage/types';
import type { LinkDef, SegmentDef, StructureHandle } from '../collapse/types';
import { CFG } from './config';
import type { SiteStructure } from './streamer';

/**
 * B06-b · a jungle RESEARCH CAMP (site: gen/jungleSites.ts `campAt`, its clearing is kept free of trees). Built from
 * shared primitives in 4 draw calls: unit cubes + 8-sided cylinders (instance colours, ic.flat), small glowing lamps
 * (basic, instance colours: the mast's blinking red beacon, porch / helipad lights) and the weather balloon.
 *  - A lab hut on stilts, a 21 m red-and-white radio mast (3 sections, guy wires), a water tower: D03 (`ctx.collapse`)
 *    segments: rocket the mast's foot and it topples, the hut and the tower fold.
 *  - Three canvas tents (flatten under a blast or a car), crates (fly off as D01 debris), a helipad with its H, a
 *    generator, a satellite dish, a flag.
 *  - The FUEL DUMP: 8 drums; any blast / bullet / hard knock lights one and they go off in a chain (each drum blows,
 *    its blast lights the next, the empty drum rockets into the air), slow-mo when you are close.
 *  - The WEATHER BALLOON on a 26 m tether: a blast near it, a hit on the tether foot or the mast falling sets it free:
 *    it drifts up into the sky with the wind (the touch nobody asked for).
 * Camp frame: x right, y up from the site's mean ground, z = the front (yaw baked in instance matrices).
 */

const ZERO = new THREE.Matrix4().makeScale(0, 0, 0);
const Y = new THREE.Vector3(0, 1, 0);
const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _v = new THREE.Vector3();
const _s = new THREE.Vector3();
const _p = new THREE.Vector3();
const _vel = new THREE.Vector3();
const _ang = new THREE.Vector3();
const _half = new THREE.Vector3();
const _col = new THREE.Color();
const _tf = new THREE.Vector3();
const _hp = new THREE.Vector3();

let CUBE: THREE.BoxGeometry | null = null;
let CYL: THREE.CylinderGeometry | null = null;
let LAMP: THREE.SphereGeometry | null = null;
let BALLOON: THREE.BufferGeometry | null = null;
const cube = () => (CUBE ??= new THREE.BoxGeometry(1, 1, 1));
const cyl = () => (CYL ??= new THREE.CylinderGeometry(0.5, 0.5, 1, 8));
const lampGeo = () => (LAMP ??= new THREE.SphereGeometry(0.5, 8, 6));
function balloonGeo(): THREE.BufferGeometry {
  if (BALLOON) return BALLOON;
  // a 3.2 m sphere with its tether hanging 26 m below (origin = the tether foot)
  const s = new THREE.SphereGeometry(1.6, 14, 10);
  s.translate(0, 26 + 1.6, 0);
  const t = new THREE.CylinderGeometry(0.025, 0.025, 26, 3);
  t.translate(0, 13, 0);
  const ss = s.toNonIndexed();
  const tt = t.toNonIndexed();
  s.dispose();
  t.dispose();
  const pos = new Float32Array(ss.getAttribute('position').count * 3 + tt.getAttribute('position').count * 3);
  pos.set(ss.getAttribute('position').array as Float32Array, 0);
  pos.set(tt.getAttribute('position').array as Float32Array, ss.getAttribute('position').count * 3);
  const nor = new Float32Array(pos.length);
  nor.set(ss.getAttribute('normal').array as Float32Array, 0);
  nor.set(tt.getAttribute('normal').array as Float32Array, ss.getAttribute('normal').count * 3);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  ss.dispose();
  tt.dispose();
  return (BALLOON = g);
}
const balloonMat = () => sharedStandard({ color: 0xf6f3ea, roughness: 0.45, metalness: 0 });
const lampMat = () => sharedBasic({ color: 0xffffff });

/** Warm the camp's materials behind the loading bar (instanced cubes / cylinders share ic.flat's program). */
export function campWarmList(ctx: GameContext): { material: THREE.Material; instanced?: true | 'color'; geometry?: THREE.BufferGeometry }[] {
  return [
    { material: libMaterial('ic.flat', ctx), instanced: 'color', geometry: cyl() },
    { material: lampMat(), instanced: 'color', geometry: lampGeo() },
    { material: balloonMat(), geometry: balloonGeo() },
  ];
}

type Kind = 'solid' | 'tent' | 'crate' | 'wire' | 'beacon';

interface Inst {
  /** 0 = cube mesh, 1 = cylinder mesh. */
  mesh: 0 | 1;
  /** Index inside its mesh. */
  id: number;
  /** Camp-frame transform. */
  m: THREE.Matrix4;
  /** D03 segment (−1 = none). */
  seg: number;
  kind: Kind;
  color: number;
  x: number;
  y: number;
  z: number;
  sx: number;
  sy: number;
  sz: number;
  /** Tents: group id (a tent = floor + body). */
  group: number;
}

interface Drum {
  inst: number;
  x: number;
  y: number;
  z: number;
  state: 0 | 1 | 2;
  t: number;
}

export interface CampHooks {
  /** The fuel dump went up (first drum). */
  onFuel(c: JungleCamp): void;
  /** The balloon broke free. */
  onBalloon(c: JungleCamp): void;
}

const CANVAS = [0x6f7a3e, 0xe07a32, 0xc8b47a];
const HUT = 0xa9b892;
const ROOF = 0x8c9298;
const WOOD = 0x8a6a45;
const RED = 0xd8452f;
const WHITE = 0xf0eee8;
const DRUMS = [0xb8322a, 0x2f5fa8, 0xd8a02a, 0xb8322a];

export class JungleCamp implements SiteStructure {
  readonly kind = 'camp';
  readonly key: string;
  readonly name: string;
  readonly ax: number;
  readonly az: number;
  private cubes: THREE.InstancedMesh | null = null;
  private cyls: THREE.InstancedMesh | null = null;
  private lamps: THREE.InstancedMesh | null = null;
  private balloon: THREE.Mesh | null = null;
  private body: RAPIER.RigidBody | null = null;
  private handle: StructureHandle | null = null;
  private insts: Inst[] = [];
  private nCube = 0;
  private nCyl = 0;
  private segIds: number[][] = [];
  private segC: THREE.Vector3[] = [];
  private segH: THREE.Vector3[] = [];
  private local: THREE.Matrix4[] = [];
  private gone: Uint8Array = new Uint8Array(0);
  private moved: Uint8Array = new Uint8Array(0);
  private drums: Drum[] = [];
  /** Lamps: camp-frame positions, colours, segment (−1 none), beacon flag. */
  private lampList: { x: number; y: number; z: number; color: number; seg: number; beacon: boolean; size: number }[] = [];
  /** Ground under each planned point (camp frame y, from LOCAL heights at build). */
  private ground: (x: number, z: number) => number = () => 0;
  private readonly cosY: number;
  private readonly sinY: number;
  /** Balloon: 0 tethered, 1 free (rising), 2 gone. LOCAL position of the tether foot while free. */
  private bState = 0;
  private bPos = new THREE.Vector3();
  private bT = 0;
  private blinkT = 0;
  private blinkOn = true;
  private wiresDown = false;
  private mastFoot = new THREE.Vector3();
  private balloonFoot = new THREE.Vector3();
  fuelGone = false;
  drumsBlown = 0;
  tentsDown = 0;
  cratesFlown = 0;

  constructor(
    private ctx: GameContext,
    readonly site: CampSite,
    private hooks: CampHooks,
  ) {
    this.key = `camp.${site.key}`;
    this.name = site.name;
    this.ax = site.x;
    this.az = site.z;
    this.cosY = Math.cos(site.yaw);
    this.sinY = Math.sin(site.yaw);
  }

  /** Camp frame → LOCAL world. */
  toWorld(x: number, y: number, z: number, out: THREE.Vector3): THREE.Vector3 {
    const o = this.ctx.origin.offset;
    out.set(this.site.x - o.x + x * this.cosY + z * this.sinY, this.site.y + y, this.site.z - o.z - x * this.sinY + z * this.cosY);
    return out;
  }

  /** LOCAL world → camp frame. */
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
    const o = ctx.origin.offset;
    if (ctx.highways?.isOnHighway?.(t.x - o.x, t.z - o.z)) return false;
    // the live ground (camp frame y) under a camp-frame point
    this.ground = (x: number, z: number) => {
      this.toWorld(x, 0, z, _p);
      let h = t.y;
      try {
        h = ctx.world.groundHeightAt(_p.x, _p.z);
      } catch {
        /* keep */
      }
      return h - t.y;
    };
    this.plan();
    yield;
    // meshes
    const mk = (geo: THREE.BufferGeometry, n: number): THREE.InstancedMesh => {
      const m = new THREE.InstancedMesh(geo, libMaterial('ic.flat', ctx), Math.max(1, n));
      m.userData.owner = 'jungle.camp';
      m.castShadow = true;
      m.receiveShadow = true;
      m.count = n;
      return m;
    };
    this.cubes = mk(cube(), this.nCube);
    this.cyls = mk(cyl(), this.nCyl);
    this.toWorld(0, 0, 0, _p);
    for (const mesh of [this.cubes, this.cyls]) mesh.position.copy(_p);
    for (const it of this.insts) {
      const mesh = it.mesh ? this.cyls : this.cubes;
      _m.makeRotationY(t.yaw).multiply(it.m);
      mesh.setMatrixAt(it.id, _m);
      mesh.setColorAt(it.id, _col.setHex(it.color));
    }
    for (const mesh of [this.cubes, this.cyls]) {
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      mesh.computeBoundingSphere();
      ctx.engine.scene.add(mesh);
    }
    // lamps
    const L = this.lampList;
    const lamps = new THREE.InstancedMesh(lampGeo(), lampMat(), Math.max(1, L.length));
    lamps.userData.owner = 'jungle.camp';
    lamps.castShadow = false;
    lamps.position.copy(_p);
    for (let i = 0; i < L.length; i++) {
      const l = L[i];
      _m.makeRotationY(t.yaw).multiply(_m2.compose(_v.set(l.x, l.y, l.z), _q.identity(), _s.setScalar(l.size)));
      lamps.setMatrixAt(i, _m);
      lamps.setColorAt(i, _col.setHex(l.color));
    }
    lamps.instanceMatrix.needsUpdate = true;
    if (lamps.instanceColor) lamps.instanceColor.needsUpdate = true;
    lamps.computeBoundingSphere();
    ctx.engine.scene.add(lamps);
    this.lamps = lamps;
    // the weather balloon on its tether (origin = the tether foot)
    const bx = 19, bz = -1;
    const by = this.ground(bx, bz);
    this.toWorld(bx, by, bz, this.balloonFoot);
    const balloon = new THREE.Mesh(balloonGeo(), balloonMat());
    balloon.userData.owner = 'jungle.camp';
    balloon.castShadow = true;
    balloon.position.copy(this.balloonFoot);
    ctx.engine.scene.add(balloon);
    this.balloon = balloon;
    this.gone = new Uint8Array(this.insts.length);
    yield;
    this.colliders();
    return true;
  }

  /** Every piece of the camp in its own frame. */
  private plan(): void {
    const ins = this.insts;
    const g = this.ground;
    const add = (mesh: 0 | 1, seg: number, kind: Kind, x: number, y: number, z: number, sx: number, sy: number, sz: number, color: number, rx = 0, ry = 0, rz = 0, group = -1) => {
      const m = new THREE.Matrix4();
      _q.setFromEuler(_e.set(rx, ry, rz));
      m.compose(_v.set(x, y, z), _q, _s.set(sx, sy, sz));
      const id = mesh ? this.nCyl++ : this.nCube++;
      ins.push({ mesh, id, m, seg, kind, color, x, y, z, sx, sy, sz, group });
      return ins.length - 1;
    };
    const lamp = (x: number, y: number, z: number, color: number, seg = -1, beacon = false, size = 0.35) => this.lampList.push({ x, y, z, color, seg, beacon, size });
    const segBox = (cx: number, cy: number, cz: number, hx: number, hy: number, hz: number) => {
      this.segC.push(new THREE.Vector3(cx, cy, cz));
      this.segH.push(new THREE.Vector3(hx, hy, hz));
      return this.segC.length - 1;
    };
    // ── 0 · the lab hut on stilts (back left), front door + porch light toward +z
    {
      const hx = -10, hz = -7, W = 9, D = 6;
      let gmax = -Infinity;
      const corners: number[] = [];
      for (const [cx, cz] of [[-1, -1], [1, -1], [-1, 1], [1, 1], [0, -1], [0, 1]] as const) {
        const gy = g(hx + cx * W * 0.45, hz + cz * D * 0.45);
        corners.push(gy);
        gmax = Math.max(gmax, gy);
      }
      const fy = gmax + 1.3;
      const s = segBox(hx, fy + 1.9, hz, W / 2 + 0.3, 2.3, D / 2 + 0.3);
      let k = 0;
      for (const [cx, cz] of [[-1, -1], [1, -1], [-1, 1], [1, 1], [0, -1], [0, 1]] as const) {
        const gy = corners[k++];
        const h = fy - gy + 0.3;
        add(0, s, 'solid', hx + cx * W * 0.45, gy + h / 2 - 0.3, hz + cz * D * 0.45, 0.3, h, 0.3, WOOD);
      }
      add(0, s, 'solid', hx, fy, hz, W + 0.6, 0.3, D + 0.6, WOOD);
      add(0, s, 'solid', hx, fy + 1.6, hz, W, 3.0, D, HUT);
      // windows (front + sides), the door
      for (const wx of [-2.8, 2.6]) add(0, s, 'solid', hx + wx, fy + 1.9, hz + D / 2 + 0.03, 1.6, 0.9, 0.08, 0x30404a);
      add(0, s, 'solid', hx - W / 2 - 0.03, fy + 1.9, hz, 0.08, 0.9, 1.8, 0x30404a);
      add(0, s, 'solid', hx + 0.2, fy + 1.15, hz + D / 2 + 0.04, 1.0, 2.0, 0.08, 0x5a4330);
      // a corrugated roof (two slopes, ridge along x)
      for (const sz of [-1, 1]) add(0, s, 'solid', hx, fy + 3.55, hz + sz * (D / 4 + 0.15), W + 0.9, 0.14, D / 2 + 0.9, ROOF, sz * -0.32, 0, 0);
      // steps down to the ground at the door
      const gs = g(hx + 0.2, hz + D / 2 + 1.8);
      const steps = Math.max(1, Math.round((fy - gs) / 0.35));
      for (let i = 0; i < steps; i++) {
        const y = fy - ((i + 0.5) * (fy - gs)) / steps;
        add(0, s, 'solid', hx + 0.2, y, hz + D / 2 + 0.5 + i * 0.4, 1.4, 0.15, 0.4, WOOD);
      }
      lamp(hx + 1.2, fy + 2.7, hz + D / 2 + 0.3, 0xffd9a0, s);
      // a flag on a pole beside the hut
      const gf = g(hx + 6, hz + 4);
      add(0, -1, 'solid', hx + 6, gf + 4, hz + 4, 0.12, 8, 0.12, 0xd8d4cc);
      add(0, -1, 'solid', hx + 6.8, gf + 7.4, hz + 4, 1.5, 0.9, 0.04, 0xff7a2a);
      // the satellite dish behind the hut
      const gd = g(hx - 2, hz - 6);
      add(0, -1, 'solid', hx - 2, gd + 1.1, hz - 6, 0.25, 2.2, 0.25, 0x9aa0a6);
      add(1, -1, 'solid', hx - 2, gd + 2.6, hz - 5.9, 2.4, 0.18, 2.4, WHITE, -0.9, 0, 0);
    }
    // ── 1–3 · the radio mast (right back): 3 sections of 7 m, red / white, guy wires, a blinking beacon
    {
      const mx = 13, mz = -12;
      const gy = g(mx, mz);
      const sec = 7, half = 0.62;
      for (let k = 0; k < 3; k++) {
        const y0 = gy + k * sec;
        const s = segBox(mx, y0 + sec / 2, mz, 0.75, sec / 2, 0.75);
        const c = k % 2 ? WHITE : RED;
        for (let i = 0; i < 3; i++) {
          const a = (i / 3) * Math.PI * 2;
          add(0, s, 'solid', mx + Math.cos(a) * half, y0 + sec / 2, mz + Math.sin(a) * half, 0.14, sec, 0.14, c);
        }
        for (const yy of [1.8, 4.2, 6.4]) add(0, s, 'solid', mx, y0 + yy, mz, 1.25, 0.08, 1.25, c, 0, (yy * 0.7) % 1.2, 0);
      }
      const top = gy + 3 * sec;
      const sTop = 3;
      add(0, sTop, 'solid', mx, top + 1.5, mz, 0.08, 3, 0.08, 0xc8ccd0);
      lamp(mx, top + 3.1, mz, 0xff2a1a, sTop, true, 0.45);
      lamp(mx, gy + 14.2, mz, 0xff2a1a, 2, true, 0.3);
      this.mastFoot.set(mx, gy, mz);
      // guy wires from 2/3 of the height to three ground anchors (they go slack when the mast moves)
      for (let i = 0; i < 3; i++) {
        const a = (i / 3) * Math.PI * 2 + 0.5;
        const axx = mx + Math.cos(a) * 9, azz = mz + Math.sin(a) * 9;
        const ag = g(axx, azz);
        const ty = gy + 14;
        const dx = mx - axx, dy = ty - ag, dz = mz - azz;
        const L = Math.sqrt(dx * dx + dy * dy + dz * dz);
        _v.set(dx, dy, dz).normalize();
        _q.setFromUnitVectors(Y, _v);
        const m = new THREE.Matrix4().compose(new THREE.Vector3((mx + axx) / 2, (ty + ag) / 2, (mz + azz) / 2), _q.clone(), new THREE.Vector3(0.04, L, 0.04));
        const id = this.nCube++;
        ins.push({ mesh: 0, id, m, seg: -1, kind: 'wire', color: 0x2a2a2a, x: (mx + axx) / 2, y: (ty + ag) / 2, z: (mz + azz) / 2, sx: 0.04, sy: L, sz: 0.04, group: -1 });
        add(0, -1, 'solid', axx, ag + 0.2, azz, 0.5, 0.4, 0.5, 0x8a8a84);
      }
    }
    // ── 4 · the water tower (left front): four legs, a tank, a ladder
    {
      const wx = -17, wz = 9;
      const gy = Math.max(g(wx - 1.3, wz - 1.3), g(wx + 1.3, wz - 1.3), g(wx - 1.3, wz + 1.3), g(wx + 1.3, wz + 1.3));
      const s = segBox(wx, gy + 4.4, wz, 1.9, 4.4, 1.9);
      for (const [cx, cz] of [[-1, -1], [1, -1], [-1, 1], [1, 1]] as const) {
        const lg = g(wx + cx * 1.3, wz + cz * 1.3);
        const h = gy + 6 - lg;
        add(0, s, 'solid', wx + cx * 1.3, lg + h / 2, wz + cz * 1.3, 0.22, h, 0.22, WOOD);
      }
      add(0, s, 'solid', wx, gy + 6, wz, 3.2, 0.25, 3.2, WOOD);
      add(1, s, 'solid', wx, gy + 7.4, wz, 3.4, 2.6, 3.4, 0x6f8a9a);
      add(1, s, 'solid', wx, gy + 8.85, wz, 3.6, 0.3, 3.6, 0x4f6470);
    }
    // ── tents (soft: they flatten)
    const tents: [number, number, number][] = [[5, 8, 0.2], [11.5, 2.5, -0.5], [1.5, 14, 0.4]];
    tents.forEach(([x, z, yaw], k) => {
      const gy = g(x, z);
      const c = CANVAS[k % CANVAS.length];
      add(0, -1, 'tent', x, gy + 0.05, z, 3.4, 0.1, 4.4, 0x3f4a2a, 0, yaw, 0, k);
      // a cube turned 45° about its long axis: an A-frame (the lower half under the ground)
      add(0, -1, 'tent', x, gy + 0.05, z, 2.3, 2.3, 4.0, c, 0, yaw, Math.PI / 4, k);
    });
    // ── crates by the hut + a generator
    {
      const base: [number, number, number, number][] = [[-3, -9, 1.1, 0], [-1.8, -9.2, 1.0, 0], [-2.5, -7.8, 0.9, 0], [-2.4, -8.9, 0.9, 1], [-4.4, -8.4, 0.8, 0], [-0.4, -10.4, 0.8, 0]];
      for (const [x, z, sz, lvl] of base) {
        const gy = g(x, z);
        add(0, -1, 'crate', x, gy + sz / 2 + lvl * 1.05, z, sz * 1.2, sz, sz, hash2(x | 0, z | 0, lvl, 5440) < 0.5 ? 0x9c7a4a : 0x7d8a52, 0, (x * 0.37) % 0.4, 0);
      }
      const gg = g(-4, -2.5);
      add(0, -1, 'crate', -4, gg + 0.55, -2.5, 1.7, 1.1, 1.0, 0xd8b13a);
      add(1, -1, 'solid', -4.5, gg + 1.6, -2.2, 0.16, 1.0, 0.16, 0x303030);
    }
    // ── the helipad (front left) with its H and corner lights
    {
      const px = -3, pz = 20, S = 12;
      let lo = Infinity, hi = -Infinity;
      for (const [cx, cz] of [[-1, -1], [1, -1], [-1, 1], [1, 1], [0, 0]] as const) {
        const gy = g(px + (cx * S) / 2, pz + (cz * S) / 2);
        lo = Math.min(lo, gy);
        hi = Math.max(hi, gy);
      }
      const top = hi + 0.18;
      const th = top - lo + 0.4;
      add(0, -1, 'solid', px, top - th / 2, pz, S, th, S, 0x9a978e);
      for (const sx of [-1, 1]) add(0, -1, 'solid', px + sx * 1.9, top + 0.01, pz, 0.7, 0.03, 5, 0xffd23a);
      add(0, -1, 'solid', px, top + 0.01, pz, 3.1, 0.03, 0.7, 0xffd23a);
      for (const [cx, cz] of [[-1, -1], [1, -1], [-1, 1], [1, 1]] as const) lamp(px + cx * (S / 2 - 0.4), top + 0.25, pz + cz * (S / 2 - 0.4), 0x9fe6ff, -1, false, 0.25);
      this.padTop = top;
      this.padAt.set(px, top, pz);
    }
    // ── the fuel dump: 8 drums in two rows (right front)
    for (let k = 0; k < 8; k++) {
      const x = 15.5 + (k % 4) * 0.75, z = 9 + Math.floor(k / 4) * 0.8;
      const gy = g(x, z);
      const i = add(1, -1, 'solid', x, gy + 0.45, z, 0.62, 0.9, 0.62, DRUMS[k % DRUMS.length]);
      this.drums.push({ inst: i, x, y: gy + 0.45, z, state: 0, t: 0 });
    }
    // segment membership + segment-frame matrices
    const nSeg = this.segC.length;
    for (let s = 0; s < nSeg; s++) this.segIds.push([]);
    this.moved = new Uint8Array(nSeg);
    for (let i = 0; i < ins.length; i++) {
      const it = ins[i];
      if (it.seg >= 0) {
        this.segIds[it.seg].push(i);
        const c = this.segC[it.seg];
        this.local.push(new THREE.Matrix4().makeTranslation(-c.x, -c.y, -c.z).multiply(it.m));
      } else this.local.push(it.m);
    }
  }

  padTop = 0;
  readonly padAt = new THREE.Vector3();

  /** Fully built (meshes + colliders). */
  get ready(): boolean {
    return !!this.body;
  }

  /** One fixed body (hut, mast sections, tower, helipad, generator) + D03 for the hut / mast / tower. */
  private colliders(): void {
    const ctx = this.ctx;
    const t = this.site;
    const w = ctx.physics.world;
    this.toWorld(0, 0, 0, _p);
    _q.setFromAxisAngle(Y, t.yaw);
    const body = w.createRigidBody(R.RigidBodyDesc.fixed().setTranslation(_p.x, _p.y, _p.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }));
    this.body = body;
    const cuboid = (hx: number, hy: number, hz: number, x: number, y: number, z: number, material: SurfaceMaterial): number => {
      const d = R.ColliderDesc.cuboid(hx, hy, hz).setTranslation(x, y, z).setFriction(0.8).setCollisionGroups(groups(G.WORLD, G.ALL));
      const c = w.createCollider(d, body);
      ctx.physics.tag(c, { kind: 'building', material });
      return c.handle;
    };
    const segCols: number[][] = [];
    for (let s = 0; s < this.segC.length; s++) {
      const c = this.segC[s];
      const h = this.segH[s];
      segCols.push([cuboid(h.x, h.y, h.z, c.x, c.y, c.z, s === 0 ? 'wood' : 'metal')]);
    }
    // the helipad (drivable), the generator
    const pa = this.padAt;
    cuboid(6, 0.3, 6, pa.x, this.padTop - 0.3, pa.z, 'concrete');
    const collapse = ctx.collapse;
    if (!collapse) return;
    const segs: SegmentDef[] = [];
    for (let s = 0; s < this.segC.length; s++) {
      const c = this.toWorld(this.segC[s].x, this.segC[s].y, this.segC[s].z, new THREE.Vector3());
      const h = this.segH[s];
      const mast = s >= 1 && s <= 3;
      segs.push({
        center: c,
        half: h.clone(),
        quat: _q.clone(),
        mass: mast ? 900 : s === 0 ? 14000 : 9000,
        hp: mast ? CFG.camp.mastHp : CFG.camp.hutHp,
        material: s === 0 ? 'wood' : 'metal',
        colliders: segCols[s],
        write: (i: number, m: THREE.Matrix4 | null) => this.writeSeg(i, m),
      });
    }
    const links: LinkDef[] = [
      { a: -1, b: 0, strength: 1 },
      { a: -1, b: 1, strength: 1 },
      { a: 1, b: 2, strength: 1 },
      { a: 2, b: 3, strength: 1 },
      { a: -1, b: 4, strength: 1 },
    ];
    try {
      this.handle = collapse.register({
        name: this.name,
        kind: 'misc',
        segments: segs,
        links,
        mode: 'auto',
        damageKind: 'structure',
        debrisLook: 'wood',
        color: HUT,
        onFall: (list) => this.onFall(list),
        onRestore: () => this.restoreInstances(),
      });
    } catch {
      this.handle = null;
    }
  }

  /** D03 hands segment i's LOCAL world frame (null = gone). */
  private writeSeg(i: number, m: THREE.Matrix4 | null): void {
    const ids = this.segIds[i];
    if (!ids || !this.cubes || !this.cyls) return;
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
    const P = this.cubes.position;
    for (const k of ids) {
      const it = this.insts[k];
      const mesh = it.mesh ? this.cyls : this.cubes;
      if (!m || this.gone[k]) {
        mesh.setMatrixAt(it.id, ZERO);
        continue;
      }
      _m2.multiplyMatrices(m, this.local[k]);
      _m2.elements[12] -= P.x;
      _m2.elements[13] -= P.y;
      _m2.elements[14] -= P.z;
      mesh.setMatrixAt(it.id, _m2);
    }
    this.cubes.instanceMatrix.needsUpdate = true;
    this.cyls.instanceMatrix.needsUpdate = true;
    if (this.moved[i]) {
      this.cubes.frustumCulled = false;
      this.cyls.frustumCulled = false;
    }
    this.syncLamps();
    if (i >= 1 && i <= 3 && this.moved[i]) this.mastDown();
  }

  /** Lamps on a moving / gone segment go dark (the beacon stops blinking when the mast falls). */
  private syncLamps(): void {
    const lamps = this.lamps;
    if (!lamps) return;
    const L = this.lampList;
    for (let i = 0; i < L.length; i++) {
      const l = L[i];
      const off = (l.seg >= 0 && this.moved[l.seg]) || (l.beacon && !this.blinkOn);
      if (off) lamps.setMatrixAt(i, ZERO);
      else {
        _m.makeRotationY(this.site.yaw).multiply(_m2.compose(_v.set(l.x, l.y, l.z), _q.identity(), _s.setScalar(l.size)));
        lamps.setMatrixAt(i, _m);
      }
    }
    lamps.instanceMatrix.needsUpdate = true;
  }

  /** The mast moved: its guy wires go slack (hidden), the balloon tether (tied to the mast's foot) lets go. */
  private mastDown(): void {
    if (this.wiresDown) return;
    this.wiresDown = true;
    for (const it of this.insts) if (it.kind === 'wire') this.cubes?.setMatrixAt(it.id, ZERO);
    if (this.cubes) this.cubes.instanceMatrix.needsUpdate = true;
    this.freeBalloon();
  }

  private onFall(list: number[]): void {
    for (const s of list) if (s < this.moved.length) this.moved[s] = 1;
    this.syncLamps();
  }

  /** D01 / D03 restore: everything back (drums refilled, tents up, the balloon on its tether again). */
  private restoreInstances(): void {
    if (!this.cubes || !this.cyls) return;
    this.gone.fill(0);
    this.moved.fill(0);
    for (const it of this.insts) {
      const mesh = it.mesh ? this.cyls : this.cubes;
      _m.makeRotationY(this.site.yaw).multiply(it.m);
      mesh.setMatrixAt(it.id, _m);
    }
    this.cubes.instanceMatrix.needsUpdate = true;
    this.cyls.instanceMatrix.needsUpdate = true;
    this.cubes.frustumCulled = true;
    this.cyls.frustumCulled = true;
    for (const d of this.drums) d.state = 0;
    this.fuelGone = false;
    this.wiresDown = false;
    this.drumsBlown = 0;
    this.tentsDown = 0;
    this.cratesFlown = 0;
    this.bState = 0;
    this.bT = 0;
    if (this.balloon) {
      this.balloon.visible = true;
      this.balloon.position.copy(this.balloonFoot);
      this.balloon.scale.setScalar(1);
    }
    this.syncLamps();
  }

  /**
   * A D01 hit somewhere (LOCAL input): drums light (chain), tents flatten, crates fly, the balloon breaks free.
   */
  hit(input: Readonly<DamageInput>): void {
    if (!this.cubes) return;
    const p = this.toFrame(input.position, _hp);
    const reach = input.radius + 4;
    if (p.x * p.x + p.z * p.z > (40 + reach) * (40 + reach) || p.y < -reach - 6 || p.y > 40 + reach) return;
    const kind = input.kind;
    if (kind === 'flood' || kind === 'shake') return;
    const bullet = kind === 'bullet';
    const hard = kind === 'explosion' || kind === 'fire' || kind === 'lava' || ((kind === 'impact' || kind === 'crush') && input.impulse >= CFG.camp.minImpact);
    if (!bullet && !hard) return;
    const r = bullet ? 1.3 : input.radius + 0.8;
    const r2 = r * r;
    // the fuel drums (a bullet holes one: it burns a moment, then goes)
    for (const d of this.drums) {
      if (d.state) continue;
      const dx = d.x - p.x, dy = d.y - p.y, dz = d.z - p.z;
      if (dx * dx + dy * dy + dz * dz > r2) continue;
      this.light(d, bullet ? 0.9 : 0.08 + Math.random() * 0.22);
    }
    if (bullet) return;
    this.soften(p, r, kind === 'explosion' ? 1 : 0.55);
    // the balloon: a blast near its tether foot
    if (kind === 'explosion' && this.bState === 0) {
      const bx = 19 - p.x, bz = -1 - p.z;
      if (bx * bx + bz * bz < (input.radius + 10) ** 2) this.freeBalloon();
    }
  }

  /** Tents flatten, crates fly as D01 debris (camp-frame centre, reach, power). */
  private soften(p: THREE.Vector3, r: number, power: number): void {
    const cubes = this.cubes!;
    let changed = false;
    for (let i = 0; i < this.insts.length; i++) {
      const it = this.insts[i];
      if (this.gone[i] || (it.kind !== 'tent' && it.kind !== 'crate')) continue;
      const dx = it.x - p.x, dy = it.y - p.y, dz = it.z - p.z;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 > (r + 2) * (r + 2)) continue;
      this.gone[i] = 1;
      changed = true;
      if (it.kind === 'crate') {
        cubes.setMatrixAt(it.id, ZERO);
        const d = Math.sqrt(d2) || 1;
        const sp = (6 + 14 * Math.max(0, 1 - d / Math.max(r, 1))) * power;
        const vx = (dx / d) * sp, vz = (dz / d) * sp;
        _vel.set(vx * this.cosY + vz * this.sinY, 5 + sp * 0.5, -vx * this.sinY + vz * this.cosY);
        _ang.set((Math.random() - 0.5) * 6, (Math.random() - 0.5) * 6, (Math.random() - 0.5) * 6);
        this.toWorld(it.x, it.y, it.z, _v);
        _q.setFromAxisAngle(Y, this.site.yaw);
        _half.set(it.sx / 2, it.sy / 2, it.sz / 2);
        this.ctx.damage?.debris.spawn({ position: _v, quaternion: _q, half: _half, shape: 'box', look: 'wood', color: it.color, velocity: _vel, angular: _ang, mass: 60, life: 12, settle: 'rubble' });
        this.cratesFlown++;
      } else {
        // a tent body slumps flat (its floor stays)
        if (it.sy > 0.5) {
          _q.setFromEuler(_e.set(0, Math.atan2(it.m.elements[8], it.m.elements[10]), 0));
          _m.makeRotationY(this.site.yaw).multiply(_m2.compose(_v.set(it.x, it.y + 0.12, it.z), _q, _s.set(it.sx * 1.25, 0.22, it.sz * 1.05)));
          cubes.setMatrixAt(it.id, _m);
          this.tentsDown++;
          this.toWorld(it.x, it.y + 1, it.z, _v);
          this.ctx.damage?.debris.burst(_v, { count: 3, size: 0.4, look: 'foliage', color: it.color, speed: 5 });
        }
      }
    }
    if (changed) cubes.instanceMatrix.needsUpdate = true;
  }

  /** Light a drum (it blows after `delay` s). */
  private light(d: Drum, delay: number): void {
    d.state = 1;
    d.t = delay;
    if (!this.fuelGone) {
      this.fuelGone = true;
      this.hooks.onFuel(this);
    }
  }

  /** Light the whole dump (command). */
  igniteFuel(): boolean {
    const d = this.drums.find((x) => x.state === 0);
    if (!d) return false;
    this.light(d, 0.05);
    return true;
  }

  /** Free the weather balloon (command / blast / the mast falling). */
  freeBalloon(): boolean {
    if (this.bState !== 0 || !this.balloon) return false;
    this.bState = 1;
    this.bT = 0;
    this.bPos.copy(this.balloon.position);
    this.hooks.onBalloon(this);
    return true;
  }

  /** The player drives / flies through: drums go off under a hard hit, tents flatten, crates fly. */
  touch(p: THREE.Vector3, speed: number, mass: number): void {
    if (!this.cubes || speed < 4 || mass <= 0) return;
    const f = this.toFrame(p, _tf);
    if (f.x * f.x + f.z * f.z > 45 * 45 || f.y > 12) return;
    this.soften(f, 1.6, Math.min(1, speed / 20));
    if (speed > 9) {
      for (const d of this.drums) {
        if (d.state) continue;
        const dx = d.x - f.x, dz = d.z - f.z;
        if (dx * dx + dz * dz < 2.2 * 2.2 && Math.abs(d.y - f.y) < 2.5) this.light(d, 0.35);
      }
    }
  }

  /** Bullets / beams along a ray (LOCAL): the balloon pops off its tether, a drum is holed. */
  ray(o: THREE.Vector3, d: THREE.Vector3): void {
    if (!this.balloon || this.bState !== 0) return;
    // the balloon's sphere (26 + 1.6 m over the tether foot)
    _v.copy(this.balloon.position);
    _v.y += 27.6;
    _p.copy(_v).sub(o);
    const t = _p.dot(d);
    if (t < 0 || t > 2500) return;
    const d2 = _p.lengthSq() - t * t;
    if (d2 < 1.8 * 1.8) {
      // shot: it bursts
      this.bState = 2;
      this.balloon.visible = false;
      this.ctx.damage?.debris.burst(_v, { count: 6, size: 0.5, look: 'paint', color: 0xf6f3ea, speed: 9 });
      this.ctx.events.emit('toast', { text: '🎈 POP: the weather balloon bursts', ms: 1800 });
    }
  }

  update(dt: number): void {
    // the beacon blinks (1 s cycle, 0.25 s lit)
    this.blinkT += this.ctx.engine.realDt;
    const on = this.blinkT % 1.2 < 0.3;
    if (on !== this.blinkOn) {
      this.blinkOn = on;
      this.syncLamps();
    }
    // drums: count down, blow, light the neighbours through the blast's own D01 hit
    for (const d of this.drums) {
      if (d.state !== 1) continue;
      d.t -= dt;
      if (d.t > 0) continue;
      d.state = 2;
      this.blowDrum(d);
    }
    // the free balloon rises with the wind
    if (this.bState === 1 && this.balloon) {
      this.bT += dt;
      const w = this.ctx.env.wind;
      const up = Math.min(6, 1 + this.bT * 0.6);
      this.bPos.x += (w ? w.x * 0.6 : 1.2) * dt;
      this.bPos.z += (w ? w.z * 0.6 : 0.6) * dt;
      this.bPos.y += up * dt;
      this.balloon.position.copy(this.bPos);
      this.balloon.rotation.z = Math.sin(this.bT * 0.7) * 0.12;
      this.balloon.rotation.x = Math.cos(this.bT * 0.5) * 0.1;
      if (this.bT > 90) {
        this.bState = 2;
        this.balloon.visible = false;
      }
    }
  }

  private blowDrum(d: Drum): void {
    const ctx = this.ctx;
    const it = this.insts[d.inst];
    this.gone[d.inst] = 1;
    this.cyls?.setMatrixAt(it.id, ZERO);
    if (this.cyls) this.cyls.instanceMatrix.needsUpdate = true;
    this.drumsBlown++;
    this.toWorld(d.x, d.y, d.z, _v);
    ctx.fx.blast?.({ position: _v.clone(), radius: CFG.camp.drumRadius, fireball: 4.5, damage: true, source: 'jungle.camp', fires: true });
    // the empty drum rockets up, tumbling
    _vel.set((Math.random() - 0.5) * 8, 16 + Math.random() * 10, (Math.random() - 0.5) * 8);
    _ang.set((Math.random() - 0.5) * 10, (Math.random() - 0.5) * 10, (Math.random() - 0.5) * 10);
    _half.set(0.31, 0.45, 0.31);
    ctx.damage?.debris.spawn({ position: _v.clone(), half: _half, shape: 'cylinder', look: 'metal', color: it.color, velocity: _vel, angular: _ang, mass: 40, life: 14, hot: 1, settle: 'rubble' });
  }

  /** A viewpoint `dist` m in front of the camp, facing it (ABSOLUTE). */
  view(dist = 70): { x: number; z: number; heading: number; agl: number } {
    const t = this.site;
    const x = t.x + this.sinY * dist;
    const z = t.z + this.cosY * dist;
    const heading = ((Math.atan2(-this.sinY, this.cosY) * 180) / Math.PI + 360) % 360;
    return { x, z, heading, agl: 0.6 };
  }

  /** The fuel dump (LOCAL) for commands. */
  fuelPoint(out: THREE.Vector3): THREE.Vector3 {
    return this.toWorld(16.6, this.drums[0]?.y ?? 0.5, 9.4, out);
  }

  /** The mast's foot (LOCAL). */
  mastPoint(out: THREE.Vector3): THREE.Vector3 {
    return this.toWorld(this.mastFoot.x, this.mastFoot.y + 2, this.mastFoot.z, out);
  }

  /** Topple the mast away from the camp centre (command). */
  toppleMast(): boolean {
    const h = this.handle;
    if (!h || !h.alive(1)) return false;
    this.mastPoint(_p);
    this.ctx.fx.blast?.({ position: _p.clone(), radius: 5, fireball: 2.5, damage: false, source: 'jungle.camp', fires: false });
    h.breakSegment(1);
    return true;
  }

  shift(dx: number, dz: number): void {
    // meshes / body are top-level (core shifts them); the balloon's tether foot + free position are LOCAL state
    this.balloonFoot.x -= dx;
    this.balloonFoot.z -= dz;
    this.bPos.x -= dx;
    this.bPos.z -= dz;
  }

  restore(): void {
    this.restoreInstances();
  }

  setHidden(on: boolean): void {
    for (const m of [this.cubes, this.cyls, this.lamps, this.balloon]) if (m) m.visible = !on && (m !== this.balloon || this.bState < 2);
  }

  info(): string {
    return `⛺ ${this.name} (${this.site.key}) · research camp: lab hut on stilts, 21 m radio mast, water tower, 3 tents, helipad, a fuel dump of 8 drums · ${this.drumsBlown}/8 drums blown, ${this.tentsDown} tents down, ${this.cratesFlown} crates flown${this.handle?.broken ? ' · structures down' : ''} · balloon ${['tethered', 'drifting away', 'gone'][this.bState]}`;
  }

  dispose(): void {
    const ctx = this.ctx;
    const h = this.handle;
    this.handle = null;
    if (h) {
      try {
        h.unregister();
      } catch {
        /* gone */
      }
    }
    if (this.body) ctx.physics.world.removeRigidBody(this.body);
    this.body = null;
    for (const m of [this.cubes, this.cyls, this.lamps]) {
      if (!m) continue;
      m.removeFromParent();
      m.dispose();
    }
    this.cubes = null;
    this.cyls = null;
    this.lamps = null;
    this.balloon?.removeFromParent();
    this.balloon = null;
  }
}
