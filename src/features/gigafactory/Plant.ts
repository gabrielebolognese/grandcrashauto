import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { G, groups } from '../../core/Physics';
import { libMaterial } from '../../core/materials';
import { ovalAt, plantLayout, type PlantLayout } from './layout';
import { armLinkGeos, hangerGeo, paneGeo, plantStatics, siloGeos } from './geo';
import type { GigaSiteInfo, PlantSize } from './types';

const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _e = new THREE.Euler();
const _v = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _col = new THREE.Color();
const UP = new THREE.Vector3(0, 1, 0);
const _o = { u: 0, v: 0, yaw: 0 };

/** Breakable-box slots of the parts InstancedMesh: booths 0..14 (5 each), presses 15..34 (5 each), lifts 35..36, shuttle 37. */
export const SLOT = { booth: 0, press: 15, lift: 35, shuttle: 37, count: 40 } as const;

let armGeos: THREE.BufferGeometry[] | null = null;
let unitBox: THREE.BufferGeometry | null = null;
let paneShared: THREE.BufferGeometry | null = null;

export function sharedArmGeos(): THREE.BufferGeometry[] {
  return (armGeos ??= armLinkGeos());
}

export function sharedUnitBox(): THREE.BufferGeometry {
  return (unitBox ??= new THREE.BoxGeometry(1, 1, 1));
}

export function solidMaterial(): THREE.Material {
  return libMaterial('vc.flat');
}

export function armMaterial(): THREE.Material {
  return libMaterial('vc.glossy');
}

export function glassMaterial(): THREE.Material {
  return libMaterial('glass');
}

export function glowMaterial(): THREE.Material {
  return libMaterial('emissive.neon');
}

export function partsMaterial(): THREE.Material {
  return libMaterial('ic.flat');
}

/** One roof / control-room pane: 0 intact, 1 flying, 2 gone. Flight state in the site frame. */
export interface PaneState {
  u: number;
  y: number;
  v: number;
  sx: number;
  sz: number;
  /** Vertical (control room walls): rotation about X / Z to stand it up. */
  rx: number;
  ry: number;
  st: 0 | 1 | 2;
  vu: number;
  vy: number;
  vv: number;
  a: number;
  b: number;
  wa: number;
  wb: number;
  t: number;
}

/**
 * T6-N09 · One gigafactory: ABSOLUTE anchor + yaw (seeded layout), and while built: the root group at the pad (site
 * frame children: statics, glass, glow, arms ×6, hangers, panes, parts, the silo group), the static colliders and the
 * breakable colliders (one ctx.colliders entry each: booths, presses, the silo).
 */
export class Plant implements GigaSiteInfo {
  readonly position = new THREE.Vector3();
  built = false;
  building = false;
  layout: PlantLayout;
  root: THREE.Group | null = null;
  arms: THREE.InstancedMesh[] = [];
  hangers: THREE.InstancedMesh | null = null;
  panes: THREE.InstancedMesh | null = null;
  parts: THREE.InstancedMesh | null = null;
  siloRoot: THREE.Group | null = null;
  siloGlass: THREE.Mesh | null = null;
  paneList: PaneState[] = [];
  staticId = -1;
  breakIds: number[] = [];
  y = 0;
  skirt = 2;
  /** Ground drop at the west entry road (a ramp up onto the pad). */
  entryDrop = 0;
  c = 1;
  s = 0;
  town = '';
  dist = Infinity;
  /** Seconds the plant stays built however far the focus is (a command is teleporting there). */
  hold = 0;
  /** Broken state (Breakables writes it; colliders read it). */
  boothDead: boolean[] = [];
  pressTilt: number[] = [];
  pressDead: boolean[] = [];
  siloLean = 0;
  siloGone = false;

  constructor(
    readonly id: number,
    readonly name: string,
    readonly size: PlantSize,
    readonly seed: number,
    public ax: number,
    public az: number,
    readonly yaw: number,
  ) {
    this.c = Math.cos(yaw);
    this.s = Math.sin(yaw);
    this.layout = plantLayout(size, seed);
    this.boothDead = this.layout.booths.map(() => false);
    this.pressTilt = this.layout.presses.map(() => 0);
    this.pressDead = this.layout.presses.map(() => false);
  }

  get W(): number {
    return this.layout.W;
  }

  get D(): number {
    return this.layout.D;
  }

  get radius(): number {
    return Math.sqrt(this.W * this.W + this.D * this.D) / 2;
  }

  sync(ctx: GameContext): void {
    const o = ctx.origin.offset;
    this.position.set(this.ax - o.x, this.y, this.az - o.z);
    if (this.root) this.root.position.copy(this.position);
  }

  /** Site frame (u, y above the pad, v) → LOCAL world. */
  toWorld(u: number, y: number, v: number, out: THREE.Vector3): THREE.Vector3 {
    const p = this.position;
    return out.set(p.x + u * this.c + v * this.s, p.y + y, p.z - u * this.s + v * this.c);
  }

  /** LOCAL world x / z → site u (out.x), v (out.y). */
  toSite(x: number, z: number, out: { x: number; y: number }): { x: number; y: number } {
    const dx = x - this.position.x, dz = z - this.position.z;
    out.x = dx * this.c - dz * this.s;
    out.y = dx * this.s + dz * this.c;
    return out;
  }

  /** Direction (du, dv) in the site frame → world (x, z) into out.x / out.z. */
  dirToWorld(du: number, dv: number, out: THREE.Vector3): THREE.Vector3 {
    return out.set(du * this.c + dv * this.s, 0, -du * this.s + dv * this.c);
  }

  /** World yaw of a site heading h (angle from +u toward +v). */
  worldYaw(h: number): number {
    return this.yaw + Math.PI / 2 - h;
  }

  /** Site heading of a world yaw. */
  siteHeading(worldYaw: number): number {
    return this.yaw + Math.PI / 2 - worldYaw;
  }

  inHall(x: number, z: number, pad = 0): boolean {
    const H = this.layout.hall;
    this.toSite(x, z, _uv);
    return _uv.x > H.u0 - pad && _uv.x < H.u1 + pad && _uv.y > H.v0 - pad && _uv.y < H.v1 + pad;
  }

  inSite(x: number, z: number, pad = 0): boolean {
    this.toSite(x, z, _uv);
    return Math.abs(_uv.x) < this.W / 2 + pad && Math.abs(_uv.y) < this.D / 2 + pad;
  }

  /** Measure the ground under the plant: pad height (the highest sample), skirt depth, the entry road's drop. */
  survey(ctx: GameContext): void {
    const o = ctx.origin.offset;
    let max = -Infinity, min = Infinity;
    const W = this.W, D = this.D;
    for (let i = 0; i <= 12; i++) {
      for (let j = 0; j <= 6; j++) {
        const u = -W / 2 + (W * i) / 12, v = -D / 2 + (D * j) / 6;
        const x = this.ax + u * this.c + v * this.s, z = this.az - u * this.s + v * this.c;
        const h = groundAt(ctx, x - o.x, z - o.z);
        if (h > max) max = h;
        if (h < min) min = h;
      }
    }
    this.y = Math.max(0.05, max + 0.08);
    this.skirt = Math.max(1.5, this.y - min + 1.5);
    const u = -W / 2 - 8, v = this.layout.plate.v;
    const x = this.ax + u * this.c + v * this.s, z = this.az - u * this.s + v * this.c;
    this.entryDrop = Math.max(0, this.y - groundAt(ctx, x - o.x, z - o.z));
  }

  /** Root + meshes in the site frame (added to the scene by the caller). */
  buildMeshes(ctx: GameContext): void {
    const L = this.layout;
    const st = plantStatics(L, this.skirt);
    const root = new THREE.Group();
    root.name = `gigafactory.${this.id}`;
    root.userData.owner = 'gigafactory';
    this.sync(ctx);
    root.position.copy(this.position);
    root.rotation.y = this.yaw;
    const shadows = !!ctx.quality.current.shadows;
    const solid = new THREE.Mesh(st.solid, solidMaterial());
    solid.castShadow = shadows;
    solid.receiveShadow = true;
    const glass = new THREE.Mesh(st.glass, glassMaterial());
    glass.renderOrder = 2;
    const glow = new THREE.Mesh(st.glow, glowMaterial());
    root.add(solid, glass, glow);
    // robot arms: one InstancedMesh per link kind (all arms of this plant)
    const geos = sharedArmGeos();
    const n = L.arms.length;
    this.arms = geos.map((g, k) => {
      const m = new THREE.InstancedMesh(g, armMaterial(), n);
      m.castShadow = shadows && k >= 2;
      m.receiveShadow = true;
      m.frustumCulled = false;
      m.name = `gigafactory.arm${k}`;
      for (let i = 0; i < n; i++) m.setColorAt(i, _col.setHex(0xffffff));
      root.add(m);
      return m;
    });
    // line A hangers (one per station's body)
    const hg = hangerGeo(L.railY - L.hangY - 1.6);
    this.hangers = new THREE.InstancedMesh(hg, solidMaterial(), L.N + 2);
    this.hangers.frustumCulled = false;
    this.hangers.castShadow = false;
    root.add(this.hangers);
    // roof + control-room panes
    this.paneList = makePanes(L);
    paneShared ??= paneGeo();
    this.panes = new THREE.InstancedMesh(paneShared, glassMaterial(), this.paneList.length);
    this.panes.frustumCulled = false;
    this.panes.renderOrder = 2;
    for (let i = 0; i < this.paneList.length; i++) this.drawPane(i);
    root.add(this.panes);
    // breakable boxes
    this.parts = new THREE.InstancedMesh(sharedUnitBox(), partsMaterial(), SLOT.count);
    this.parts.frustumCulled = false;
    this.parts.castShadow = shadows;
    this.parts.receiveShadow = true;
    _m.makeScale(0, 0, 0);
    for (let i = 0; i < SLOT.count; i++) {
      this.parts.setMatrixAt(i, _m);
      this.parts.setColorAt(i, _col.setHex(0x9aa0a8));
    }
    root.add(this.parts);
    this.drawBooths();
    for (let i = 0; i < L.presses.length; i++) this.drawPress(i, 0, 0);
    // the silo
    if (L.silo) {
      const S = L.silo;
      const sg = siloGeos(S.r, S.h, S.levels);
      const sr = new THREE.Group();
      sr.position.set(S.u, 0, S.v);
      const frame = new THREE.Mesh(sg.frame, solidMaterial());
      frame.castShadow = shadows;
      const gl = new THREE.Mesh(sg.glass, glassMaterial());
      gl.renderOrder = 2;
      sr.add(frame, gl);
      root.add(sr);
      this.siloRoot = sr;
      this.siloGlass = gl;
    }
    root.traverse((o) => (o.userData.owner = 'gigafactory'));
    this.root = root;
  }

  /** A breakable / moving box: site-frame centre, size, euler (YXZ), colour. */
  part(i: number, u: number, y: number, v: number, sx: number, sy: number, sz: number, rx = 0, ry = 0, rz = 0, color = -1): void {
    const m = this.parts;
    if (!m) return;
    _e.set(rx, ry, rz, 'YXZ');
    _q.setFromEuler(_e);
    m.setMatrixAt(i, _m.compose(_p.set(u, y, v), _q, _s.set(sx, sy, sz)));
    m.instanceMatrix.needsUpdate = true;
    if (color >= 0) {
      m.setColorAt(i, _col.setHex(color));
      if (m.instanceColor) m.instanceColor.needsUpdate = true;
    }
  }

  hidePart(i: number): void {
    const m = this.parts;
    if (!m) return;
    _m.makeScale(0, 0, 0);
    m.setMatrixAt(i, _m);
    m.instanceMatrix.needsUpdate = true;
  }

  /** Paint booths: two walls, a roof and two lintels each (hidden once it blew up). */
  drawBooths(): void {
    const L = this.layout;
    const half = (L.lineV[1] - L.lineV[0]) / 2 + 8;
    for (let b = 0; b < L.booths.length; b++) {
      const B = L.booths[b];
      const k = SLOT.booth + b * 5;
      if (this.boothDead[b]) {
        for (let j = 0; j < 5; j++) this.hidePart(k + j);
        continue;
      }
      const h = 8.5;
      this.part(k, B.u, h / 2, -half, B.len, h, 0.4, 0, 0, 0, B.color);
      this.part(k + 1, B.u, h / 2, half, B.len, h, 0.4, 0, 0, 0, B.color);
      this.part(k + 2, B.u, h + 0.2, 0, B.len, 0.4, half * 2 + 0.4, 0, 0, 0, B.color);
      this.part(k + 3, B.u - B.len / 2, h - 1.2, 0, 0.5, 2.4, half * 2, 0, 0, 0, 0xfff4e0);
      this.part(k + 4, B.u + B.len / 2, h - 1.2, 0, 0.5, 2.4, half * 2, 0, 0, 0, 0xfff4e0);
    }
  }

  /** One 1 200 t press: two columns, the crown, the ram (at ramY above the bed), the bed; tilted by `tilt` (rad, toppling south). */
  drawPress(i: number, ramDrop: number, tilt: number): void {
    const P = this.layout.presses[i];
    if (!P || !this.parts) return;
    const k = SLOT.press + i * 5;
    const H = 11, w = 8, d = 5.5;
    const ramY = 6.4 - ramDrop;
    const boxes: [number, number, number, number, number, number, number][] = [
      [-w / 2 + 0.7, H / 2, 0, 1.4, H, d, 0x5b6068],
      [w / 2 - 0.7, H / 2, 0, 1.4, H, d, 0x5b6068],
      [0, H + 0.8, 0, w + 0.6, 2.2, d + 0.4, 0xff8a2a],
      [0, ramY, 0, w - 3, 1.6, d - 0.6, 0xffc93c],
      [0, 0.6, 0, w - 2.4, 1.2, d, 0x2c2e33],
    ];
    // pivot: the south foot edge (v + d/2), toppling about +u axis toward +v
    _q2.setFromAxisAngle(_ax, tilt);
    for (let j = 0; j < 5; j++) {
      const [x, y, z, sx, sy, sz, col] = boxes[j];
      _v.set(x, y, z - d / 2);
      if (tilt) _v.applyQuaternion(_q2);
      _p.set(P.u + _v.x, _v.y, P.v + d / 2 + _v.z);
      this.parts.setMatrixAt(k + j, _m.compose(_p, _q2, _s.set(sx, sy, sz)));
      this.parts.setColorAt(k + j, _col.setHex(this.pressDead[i] ? darken(col) : col));
    }
    this.parts.instanceMatrix.needsUpdate = true;
    if (this.parts.instanceColor) this.parts.instanceColor.needsUpdate = true;
  }

  drawPane(i: number): void {
    const m = this.panes;
    const P = this.paneList[i];
    if (!m || !P) return;
    if (P.st === 2) {
      _m.makeScale(0, 0, 0);
    } else {
      _e.set(P.rx + P.a, P.ry, P.b, 'YXZ');
      _q.setFromEuler(_e);
      _m.compose(_p.set(P.u, P.y, P.v), _q, _s.set(P.sx, 1, P.sz));
    }
    m.setMatrixAt(i, _m);
    m.instanceMatrix.needsUpdate = true;
  }

  /** Static colliders (LOCAL at call time; ctx.colliders build callback). */
  buildColliders(ctx: GameContext): RAPIER.Collider[] {
    const L = this.layout;
    const out: RAPIER.Collider[] = [];
    this.sync(ctx);
    const box = (u: number, y: number, v: number, hx: number, hy: number, hz: number, kind: 'ground' | 'building' | 'staticProp', mat: 'concrete' | 'metal' | 'gravel', rot?: THREE.Quaternion) => {
      out.push(this.cuboid(ctx, u, y, v, hx, hy, hz, kind, mat, rot));
    };
    const H = L.hall;
    // pad
    box(0, -0.5, 0, L.W / 2 + 0.5, 0.5, L.D / 2 + 0.5, 'ground', 'concrete');
    // entry ramp off the pad's west edge (drop = ground below)
    if (this.entryDrop > 0.12) {
      const h = this.entryDrop, len = Math.max(5, h * 5);
      _q2.setFromAxisAngle(_z, Math.atan2(h, len));
      box(-L.W / 2 - len / 2, -h / 2 - 0.2, L.plate.v, Math.sqrt(len * len + h * h) / 2, 0.2, 7, 'ground', 'concrete', _q2);
    }
    // hall walls: north full, south with doors, the two ends with lane openings
    const hc = (H.u0 + H.u1) / 2, hl = (H.u1 - H.u0) / 2;
    box(hc, H.h / 2, H.v0, hl, H.h / 2, 0.3, 'building', 'concrete');
    let last = H.u0;
    for (const d of [...L.doors].sort((a, b) => a.u - b.u)) {
      const a = d.u - d.w / 2;
      if (a > last) box((a + last) / 2, H.h / 2, H.v1, (a - last) / 2, H.h / 2, 0.3, 'building', 'concrete');
      box(d.u, (H.h + 6) / 2, H.v1, d.w / 2, (H.h - 6) / 2, 0.3, 'building', 'concrete');
      last = d.u + d.w / 2;
    }
    if (H.u1 > last) box((H.u1 + last) / 2, H.h / 2, H.v1, (H.u1 - last) / 2, H.h / 2, 0.3, 'building', 'concrete');
    this.endWallColliders(ctx, out, H.u0, [L.lineV[1]], 9);
    this.endWallColliders(ctx, out, H.u1, [L.lineV[0], L.lineV[1]], 8);
    // arm pedestals
    for (const a of L.arms) {
      const p = this.toWorld(a.u, 0.8, a.v, _v);
      const c = ctx.physics.world.createCollider(RAPIER.ColliderDesc.cylinder(0.8, 0.8).setTranslation(p.x, p.y, p.z).setCollisionGroups(groups(G.WORLD, G.ALL)));
      ctx.physics.tag(c, { kind: 'staticProp', material: 'metal' });
      out.push(c);
    }
    // press shop shell
    const PS = L.pressShop;
    const pc = (PS.u0 + PS.u1) / 2, pv = (PS.v0 + PS.v1) / 2;
    box(pc, PS.h / 2, PS.v0, (PS.u1 - PS.u0) / 2, PS.h / 2, 0.3, 'building', 'concrete');
    box(PS.u0, PS.h / 2, pv, 0.3, PS.h / 2, (PS.v1 - PS.v0) / 2, 'building', 'concrete');
    box(PS.u1, PS.h / 2, pv, 0.3, PS.h / 2, (PS.v1 - PS.v0) / 2, 'building', 'concrete');
    box(pc, PS.h + 0.4, pv, (PS.u1 - PS.u0) / 2, 0.4, (PS.v1 - PS.v0) / 2, 'building', 'concrete');
    // lift tower columns
    for (const v of L.lineV) for (const sx of [-1, 1]) for (const sz of [-1, 1]) box(L.lift.u + sx * 4, (L.lift.top + 5) / 2, v + sz * 3.4, 0.25, (L.lift.top + 5) / 2, 0.25, 'staticProp', 'metal');
    // the deck, its parapets, banks, the exit plateau and ramp
    const Dk = L.deck;
    box((Dk.u0 + Dk.u1) / 2, Dk.h / 2, (Dk.v0 + Dk.v1) / 2, (Dk.u1 - Dk.u0) / 2, Dk.h / 2, (Dk.v1 - Dk.v0) / 2, 'ground', 'concrete');
    const X = L.exit;
    box((Dk.u0 + Dk.u1) / 2, Dk.h + 0.5, Dk.v0, (Dk.u1 - Dk.u0) / 2, 0.5, 0.25, 'building', 'concrete');
    box((Dk.u0 + X.u1 - X.plateau) / 2, Dk.h + 0.5, Dk.v1, (X.u1 - X.plateau - Dk.u0) / 2, 0.5, 0.25, 'building', 'concrete');
    box(Dk.u1, Dk.h + 0.5, 0, 0.25, 0.5, (Dk.v1 - Dk.v0) / 2, 'building', 'concrete');
    // west parapet with the lift gaps (v ±7, 8 m)
    {
      const gaps = [...L.lineV].sort((a, b) => a - b);
      let lv = Dk.v0;
      for (const c of gaps) {
        if (c - 4 > lv) box(Dk.u0, Dk.h + 0.5, (c - 4 + lv) / 2, 0.25, 0.5, (c - 4 - lv) / 2, 'building', 'concrete');
        lv = c + 4;
      }
      if (Dk.v1 > lv) box(Dk.u0, Dk.h + 0.5, (Dk.v1 + lv) / 2, 0.25, 0.5, (Dk.v1 - lv) / 2, 'building', 'concrete');
    }
    for (const end of [-1, 1]) {
      const cx = Dk.cu + end * (Dk.straight / 2);
      for (let k = 0; k < 10; k++) {
        const a = -Math.PI / 2 + ((k + 0.5) * Math.PI) / 10;
        const ang = end > 0 ? a : a + Math.PI;
        const rr = Dk.r + Dk.tw / 2 + 1.2;
        _q2.setFromEuler(_e.set(0.32, -(ang + Math.PI / 2), 0, 'YXZ'));
        box(cx + Math.cos(ang) * rr, Dk.h + 0.25, Dk.cv + Math.sin(ang) * rr, (Math.PI * rr) / 20 + 0.1, 0.25, 1.4, 'ground', 'concrete', _q2);
      }
    }
    box(X.u1 - X.plateau / 2, Dk.h / 2, (X.v0 + X.v1) / 2, X.plateau / 2, Dk.h / 2, (X.v1 - X.v0) / 2, 'ground', 'concrete');
    {
      const rl = X.u1 - X.plateau - X.u0;
      const hyp = Math.sqrt(rl * rl + Dk.h * Dk.h);
      _q2.setFromAxisAngle(_z, -Math.atan2(Dk.h, rl));
      box(X.u0 + rl / 2, Dk.h / 2 - 0.25, (X.v0 + X.v1) / 2, hyp / 2, 0.25, (X.v1 - X.v0) / 2, 'ground', 'concrete', _q2);
      box(X.u0 + rl / 2, Dk.h / 2 + 0.4, X.v1, hyp / 2, 0.5, 0.15, 'building', 'concrete', _q2);
    }
    // silo plinth (the tower is a breakable entry), yard trucks
    if (L.silo) {
      const S = L.silo;
      const p = this.toWorld(S.u, 0.6, S.v, _v);
      const c = ctx.physics.world.createCollider(RAPIER.ColliderDesc.cylinder(0.6, S.r + 2).setTranslation(p.x, p.y, p.z).setCollisionGroups(groups(G.WORLD, G.ALL)));
      ctx.physics.tag(c, { kind: 'ground', material: 'concrete' });
      out.push(c);
    }
    for (const t of L.yard.trucks) box(t.u, 2, t.v - 1, 1.3, 2, 9, 'building', 'metal');
    return out;
  }

  private endWallColliders(ctx: GameContext, out: RAPIER.Collider[], u: number, gaps: number[], gw: number): void {
    const H = this.layout.hall;
    let last = H.v0;
    for (const c of [...gaps].sort((a, b) => a - b)) {
      const a = c - gw / 2;
      if (a > last) out.push(this.cuboid(ctx, u, H.h / 2, (a + last) / 2, 0.3, H.h / 2, (a - last) / 2, 'building', 'concrete'));
      out.push(this.cuboid(ctx, u, (H.h + 7) / 2, c, 0.3, (H.h - 7) / 2, gw / 2, 'building', 'concrete'));
      last = c + gw / 2;
    }
    if (H.v1 > last) out.push(this.cuboid(ctx, u, H.h / 2, (H.v1 + last) / 2, 0.3, H.h / 2, (H.v1 - last) / 2, 'building', 'concrete'));
  }

  cuboid(ctx: GameContext, u: number, y: number, v: number, hx: number, hy: number, hz: number, kind: 'ground' | 'building' | 'staticProp', mat: 'concrete' | 'metal' | 'gravel', rot?: THREE.Quaternion): RAPIER.Collider {
    const p = this.toWorld(u, y, v, _v);
    _q.setFromAxisAngle(UP, this.yaw);
    if (rot) _q.multiply(rot);
    const c = ctx.physics.world.createCollider(
      RAPIER.ColliderDesc.cuboid(Math.max(0.05, hx), Math.max(0.05, hy), Math.max(0.05, hz))
        .setTranslation(p.x, p.y, p.z)
        .setRotation(_q)
        .setFriction(kind === 'ground' ? 1.0 : 0.7)
        .setCollisionGroups(groups(G.WORLD, G.ALL)),
    );
    ctx.physics.tag(c, { kind, material: mat });
    return c;
  }

  /** Oval point → LOCAL world (deck top), heading → world yaw. */
  ovalWorld(s: number, out: THREE.Vector3): number {
    const L = this.layout;
    ovalAt(L, s, _o);
    this.toWorld(_o.u, L.deck.h, _o.v, out);
    return this.worldYaw(_o.yaw);
  }

  dispose(): void {
    const r = this.root;
    if (r) {
      r.removeFromParent();
      r.traverse((o) => {
        const m = o as THREE.Mesh;
        if ((o as THREE.InstancedMesh).isInstancedMesh) (o as THREE.InstancedMesh).dispose(); // shared geometries stay
        else if (m.isMesh) m.geometry.dispose();
      });
    }
    this.hangers?.geometry.dispose();
    this.root = null;
    this.arms = [];
    this.hangers = null;
    this.panes = null;
    this.parts = null;
    this.siloRoot = null;
    this.siloGlass = null;
  }
}

const _uv = { x: 0, y: 0 };
const _ax = new THREE.Vector3(1, 0, 0);
const _z = new THREE.Vector3(0, 0, 1);

function darken(c: number): number {
  return _col.setHex(c).multiplyScalar(0.35).getHex();
}

/** Roof panes (2 per station along u, 6 across) + the control room's 4 walls. */
function makePanes(L: PlantLayout): PaneState[] {
  const out: PaneState[] = [];
  const H = L.hall;
  const across = 6;
  const pw = (H.v1 - H.v0) / across;
  const pl = L.S / 2;
  for (let u = H.u0 + pl / 2; u < H.u1; u += pl) {
    for (let k = 0; k < across; k++) {
      out.push(pane(u, H.h + 0.25, H.v0 + pw * (k + 0.5), pl - 0.3, pw - 0.3, 0, 0));
    }
  }
  const K = L.control;
  out.push(pane(K.u, K.y + K.h / 2, K.v - K.d / 2, K.w, K.h, Math.PI / 2, 0));
  out.push(pane(K.u, K.y + K.h / 2, K.v + K.d / 2, K.w, K.h, Math.PI / 2, 0));
  out.push(pane(K.u - K.w / 2, K.y + K.h / 2, K.v, K.h, K.d, Math.PI / 2, Math.PI / 2));
  out.push(pane(K.u + K.w / 2, K.y + K.h / 2, K.v, K.h, K.d, Math.PI / 2, Math.PI / 2));
  return out;
}

/** Number of control-room panes (the last ones of the pane list). */
export const CONTROL_PANES = 4;

function pane(u: number, y: number, v: number, sx: number, sz: number, rx: number, ry: number): PaneState {
  return { u, y, v, sx, sz, rx, ry, st: 0, vu: 0, vy: 0, vv: 0, a: 0, b: 0, wa: 0, wb: 0, t: 0 };
}

export function groundAt(ctx: GameContext, x: number, z: number): number {
  try {
    const h = ctx.world.groundHeightAt(x, z);
    return Number.isFinite(h) ? h : 0;
  } catch {
    return 0;
  }
}
