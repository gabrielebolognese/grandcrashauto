import * as THREE from 'three';
import { CONFIG } from '../../config';
import { sharedMaterial } from '../../core/materials';
import { G, RAPIER, groups } from '../../core/Physics';
import { hashString, Rng } from '../../core/rng';
import type { GameContext } from '../../game/contracts';
import type { DestructibleHandle } from '../damage/types';
import { PL, type PlanetDef } from './config';
import { ColMesh, icosphere, planetMaterial, Soup } from './mesh';
import { Shape } from './shape';

const OWNER = 'planetoid';
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();
const _d = new THREE.Vector3();
const _n = new THREE.Vector3();
const _t = new THREE.Vector3();
const _s = new THREE.Vector3();
const _col = new THREE.Color();
const _col2 = new THREE.Color();
const _m = new THREE.Matrix4();

/** One tectonic plate: a mesh + its buildings + one kinematic body (rest pose = the planet centre, identity). */
export interface Plate {
  index: number;
  mesh: THREE.Mesh;
  /** Buildings on this plate (merged, castShadow), null if none. */
  bmesh: THREE.Mesh | null;
  body: RAPIER.RigidBody;
  /** Unit direction of the plate's centroid (crack drift direction). */
  dir: THREE.Vector3;
  /** Mass (kg) from its cone volume (crack impulses on what it hits). */
  mass: number;
  /** Crack state: offset from the rest pose (m) + velocity, spin axis / angle. prev* = last fixed step (render lerp). */
  off: THREE.Vector3;
  vel: THREE.Vector3;
  axis: THREE.Vector3;
  ang: number;
  spin: number;
  prevOff: THREE.Vector3;
  prevAng: number;
  q: THREE.Quaternion;
}

export interface Building {
  plate: number;
  /** Centre (planet frame, m from the planet centre), half extents, orientation. */
  c: THREE.Vector3;
  half: THREE.Vector3;
  q: THREE.Quaternion;
  roof: number;
  wall: number;
  pitched: boolean;
  alive: boolean;
  collider: RAPIER.Collider | null;
  dmg: DestructibleHandle | null;
}

export interface Kicker {
  kind: 'orbit' | 'jump' | 'launcher';
  /** Planet frame: the lip (top of the ramp end), the travel direction (tangent), up. */
  lip: THREE.Vector3;
  fwd: THREE.Vector3;
  up: THREE.Vector3;
  plate: number;
}

/** A small extra world (Twin's moon): fixed body, one mesh. */
export interface Moon {
  shape: Shape;
  /** Offset of its centre from the planet centre (m). */
  off: THREE.Vector3;
  mesh: THREE.Mesh;
  bmesh: THREE.Mesh | null;
  body: RAPIER.RigidBody;
}

const PALETTE_WALLS = [0xfff4e0, 0xffb38a, 0x9ee0c8, 0xb8a6e8, 0xffe39a, 0x8fd0ec, 0xff7a6b, 0xf3dcb2];
const PALETTE_ROOFS = [0xd9634f, 0x7a6a8a, 0x4f9a5a, 0xc9774a, 0x5a6a8a];

/**
 * T2-N14 · one pocket planet, generated from the seed: an icosphere (subdiv by quality) with hills, roads, a lake and a
 * north-pole plaza, pre-fractured into 12 Voronoi plates (surface + walls down to the core: one mesh, one trimesh
 * collider, one kinematic body each, so the crack just moves bodies), road ribbons (smooth driving surface, in the
 * colliders), kickers, a town of radially oriented buildings (D01 destructibles) and, on Twin, a moon.
 * Coordinates: everything is built in the PLANET FRAME (relative to the centre); bodies / meshes sit at the centre.
 */
export class Planet {
  readonly shape: Shape;
  readonly plates: Plate[] = [];
  readonly buildings: Building[] = [];
  readonly kickers: Kicker[] = [];
  moon: Moon | null = null;
  /** The lava core's ball (enabled while cracked: what falls into the gaps lands on the core). */
  coreBody: RAPIER.RigidBody | null = null;
  coreCol: RAPIER.Collider | null = null;
  /** LOCAL centre (shifts with the origin). */
  readonly centre = new THREE.Vector3();
  readonly root = new THREE.Group();
  /** Seeds of the 12 plates (unit). */
  private seeds: THREE.Vector3[] = [];
  private dirtyPlates = new Set<number>();
  tris = 0;

  constructor(
    private ctx: GameContext,
    readonly def: PlanetDef,
    centre: THREE.Vector3,
  ) {
    this.centre.copy(centre);
    this.shape = new Shape(def.R, seedOf(ctx), def.id);
    this.root.name = `planetoid.${def.id}`;
    this.root.userData.owner = OWNER;
    this.root.userData.noOriginShift = true; // the plates are posed from the (shifted) centre every frame
  }

  /** Builds everything (meshes + bodies). Heavy: run behind the warp's cover. */
  build(): void {
    const ctx = this.ctx;
    const q = ctx.quality;
    const lvl = q.isMobile ? 2 : q.level === 'low' ? 2 : q.level === 'medium' ? 1 : 0;
    const subdiv = PL.subdiv[lvl] ?? 4;
    const rng = Rng.from(seedOf(ctx), hashString('planet.layout'), hashString(this.def.id));
    this.makeSeeds(rng);
    const soups: Soup[] = [];
    const cols: ColMesh[] = [];
    for (let i = 0; i < PL.plates; i++) {
      soups.push(new Soup(4096));
      cols.push(new ColMesh());
    }
    this.surface(subdiv, soups, cols);
    this.roads(lvl, soups, cols);
    this.makeKickers(soups);
    this.lamps(lvl, soups);
    this.town(rng, lvl);
    const mat = planetMaterial();
    const world = ctx.physics.world;
    const C = this.centre;
    for (let i = 0; i < PL.plates; i++) {
      const g = soups[i].geometry();
      this.tris += soups[i].n / 3;
      const mesh = new THREE.Mesh(g, mat);
      mesh.name = `planetoid.plate${i}`;
      mesh.receiveShadow = true;
      mesh.castShadow = false;
      mesh.userData.owner = OWNER;
      mesh.position.copy(C);
      this.root.add(mesh);
      const body = world.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(C.x, C.y, C.z));
      const cm = cols[i];
      if (!cm.empty) {
        const v = new Float32Array(cm.v), ix = new Uint32Array(cm.i);
        let col: RAPIER.Collider | null = null;
        try {
          col = world.createCollider(RAPIER.ColliderDesc.trimesh(v, ix, RAPIER.TriMeshFlags.FIX_INTERNAL_EDGES).setCollisionGroups(groups(G.WORLD, G.ALL)).setFriction(0.95), body);
        } catch {
          // a pinched plate border (non-manifold edge): plain triangles then
          col = world.createCollider(RAPIER.ColliderDesc.trimesh(v, ix).setCollisionGroups(groups(G.WORLD, G.ALL)).setFriction(0.95), body);
        }
        if (col) ctx.physics.tag(col, { kind: 'ground', material: 'grass' });
      }
      const d = this.seeds[i];
      this.plates.push({
        index: i, mesh, bmesh: null, body, dir: d.clone(), mass: 1,
        off: new THREE.Vector3(), vel: new THREE.Vector3(), axis: new THREE.Vector3(0, 1, 0), ang: 0, spin: 0,
        prevOff: new THREE.Vector3(), prevAng: 0, q: new THREE.Quaternion(),
      });
    }
    this.kickerColliders();
    this.buildingBodies();
    for (let i = 0; i < PL.plates; i++) this.rebuildBuildings(i);
    // plate masses (cone volume share × rock density) for the crack's shoves
    const vol = ((4 / 3) * Math.PI * this.def.R ** 3) / PL.plates;
    for (const p of this.plates) p.mass = vol * 2000;
    if (this.def.moon) this.makeMoon(lvl);
    this.lakeWater(lvl);
    this.coreBody = world.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(C.x, C.y, C.z));
    this.coreCol = world.createCollider(RAPIER.ColliderDesc.ball(this.def.R * 0.19).setCollisionGroups(groups(G.WORLD, G.ALL)).setFriction(0.6), this.coreBody);
    ctx.physics.tag(this.coreCol, { kind: 'ground', material: 'concrete' });
    this.coreCol.setEnabled(false);
  }

  /** The lava core ball on / off (stale handles after a world reset are ignored). */
  setCore(on: boolean): void {
    const c = this.coreCol;
    if (c && this.ctx.physics.world.colliders.contains(c.handle)) c.setEnabled(on);
  }

  // ─────────────────────────────── seeds / plates ───────────────────────────────
  private makeSeeds(rng: Rng): void {
    const n = PL.plates;
    const golden = Math.PI * (3 - Math.sqrt(5));
    for (let i = 0; i < n; i++) {
      const y = 1 - ((i + 0.5) / n) * 2;
      const r = Math.sqrt(1 - y * y);
      const th = golden * i + rng.range(-0.35, 0.35);
      const v = new THREE.Vector3(Math.cos(th) * r, y + rng.range(-0.12, 0.12), Math.sin(th) * r).normalize();
      this.seeds.push(v);
    }
  }

  /** Plate of a unit direction (nearest seed). */
  plateOf(x: number, y: number, z: number): number {
    let best = 0;
    let bd = -2;
    for (let i = 0; i < this.seeds.length; i++) {
      const s = this.seeds[i];
      const d = s.x * x + s.y * y + s.z * z;
      if (d > bd) {
        bd = d;
        best = i;
      }
    }
    return best;
  }

  // ─────────────────────────────── the surface ───────────────────────────────
  private surface(subdiv: number, soups: Soup[], cols: ColMesh[]): void {
    const { v, f } = icosphere(subdiv);
    const S = this.shape;
    const nv = v.length / 3;
    const P = new Float64Array(nv * 3);
    for (let i = 0; i < nv; i++) {
      const x = v[i * 3], y = v[i * 3 + 1], z = v[i * 3 + 2];
      const r = S.r(x, y, z);
      P[i * 3] = x * r;
      P[i * 3 + 1] = y * r;
      P[i * 3 + 2] = z * r;
    }
    const nf = f.length / 3;
    const plateOfFace = new Uint8Array(nf);
    for (let i = 0; i < nf; i++) {
      const a = f[i * 3], b = f[i * 3 + 1], c = f[i * 3 + 2];
      const x = v[a * 3] + v[b * 3] + v[c * 3], y = v[a * 3 + 1] + v[b * 3 + 1] + v[c * 3 + 1], z = v[a * 3 + 2] + v[b * 3 + 2] + v[c * 3 + 2];
      plateOfFace[i] = this.plateOf(x, y, z);
    }
    // edge → faces (for the walls and the seam glow)
    const edges = new Map<number, number>();
    const other = new Int32Array(nf * 3).fill(-1);
    for (let i = 0; i < nf; i++) {
      for (let e = 0; e < 3; e++) {
        const a = f[i * 3 + e], b = f[i * 3 + ((e + 1) % 3)];
        const k = a < b ? a * nv + b : b * nv + a;
        const j = edges.get(k);
        if (j === undefined) edges.set(k, i * 3 + e);
        else {
          other[i * 3 + e] = Math.floor(j / 3);
          other[j] = i;
        }
      }
    }
    // seam vertices glow a little (cracks light up along the plate borders)
    const seam = new Uint8Array(nv);
    for (let i = 0; i < nf; i++) {
      for (let e = 0; e < 3; e++) {
        const o = other[i * 3 + e];
        if (o >= 0 && plateOfFace[o] !== plateOfFace[i]) {
          seam[f[i * 3 + e]] = 1;
          seam[f[i * 3 + ((e + 1) % 3)]] = 1;
        }
      }
    }
    // collider vertex remap per plate (shared vertices inside a plate)
    const remap: Int32Array[] = [];
    for (let p = 0; p < PL.plates; p++) remap.push(new Int32Array(nv).fill(-1));
    const centreIdx = new Int32Array(PL.plates).fill(-1);
    const pal = this.def.palette;
    for (let i = 0; i < nf; i++) {
      const p = plateOfFace[i];
      const ia = f[i * 3], ib = f[i * 3 + 1], ic = f[i * 3 + 2];
      _a.set(P[ia * 3], P[ia * 3 + 1], P[ia * 3 + 2]);
      _b.set(P[ib * 3], P[ib * 3 + 1], P[ib * 3 + 2]);
      _c.set(P[ic * 3], P[ic * 3 + 1], P[ic * 3 + 2]);
      this.faceColor(_d.copy(_a).add(_b).add(_c).normalize(), (_a.length() + _b.length() + _c.length()) / 3 - S.R, i, pal, _col);
      soups[p].tri(_a, _b, _c, _col, seam[ia] * 0.45, seam[ib] * 0.45, seam[ic] * 0.45);
      const cm = cols[p];
      const rm = remap[p];
      const idx = [ia, ib, ic].map((vi) => {
        if (rm[vi] < 0) rm[vi] = cm.add(P[vi * 3], P[vi * 3 + 1], P[vi * 3 + 2]);
        return rm[vi];
      });
      cm.tri(idx[0], idx[1], idx[2]);
      // walls down to the core along every border edge
      for (let e = 0; e < 3; e++) {
        const o = other[i * 3 + e];
        if (o < 0 || plateOfFace[o] === p) continue;
        const va = f[i * 3 + e], vb = f[i * 3 + ((e + 1) % 3)], vc = f[i * 3 + ((e + 2) % 3)];
        _a.set(P[va * 3], P[va * 3 + 1], P[va * 3 + 2]);
        _b.set(P[vb * 3], P[vb * 3 + 1], P[vb * 3 + 2]);
        _c.set(P[vc * 3], P[vc * 3 + 1], P[vc * 3 + 2]);
        // outward (toward the neighbour = away from this face's third vertex): (b, a, O) when (a, b, O) faces c
        _n.subVectors(_b, _a).cross(_t.copy(_a).negate());
        const flip = _n.dot(_s.subVectors(_c, _a)) > 0;
        const A = flip ? _b : _a;
        const B = flip ? _a : _b;
        _d.set(0, 0, 0);
        // rock at the top → glowing magma toward the core (vertex colours interpolate)
        this.wallTri(soups[p], A, B, pal.rock);
        if (centreIdx[p] < 0) centreIdx[p] = cm.add(0, 0, 0);
        cm.tri(rm[flip ? vb : va], rm[flip ? va : vb], centreIdx[p]);
      }
    }
  }

  private wallTri(s: Soup, a: THREE.Vector3, b: THREE.Vector3, rock: number): void {
    // split the wall in two bands: crust (rock) and mantle (dark red, glowing) so the seam reads as layers
    const k = 0.18;
    _t.copy(a).multiplyScalar(1 - k);
    _s.copy(b).multiplyScalar(1 - k);
    _col.setHex(rock).multiplyScalar(0.62);
    s.tri(a, b, _s, _col, 0.1, 0.1, 0.55);
    s.tri(a, _s, _t, _col, 0.1, 0.55, 0.55);
    _col2.setHex(0x5a1d12);
    s.vert(_t.x, _t.y, _t.z, _col2, 0.55);
    s.vert(_s.x, _s.y, _s.z, _col2, 0.55);
    _col2.setHex(0xff7a2a);
    s.vert(0, 0, 0, _col2, 1);
  }

  private faceColor(d: THREE.Vector3, h: number, i: number, pal: PlanetDef['palette'], out: THREE.Color): void {
    const S = this.shape;
    const jit = 0.94 + ((Math.imul(i + 1, 2654435761) >>> 0) % 1000) / 1000 * 0.12;
    const lw = S.lakeW(d.x, d.y, d.z);
    const rd = S.road(d.x, d.y, d.z);
    if (lw > 0.04) out.setHex(lw > 0.3 ? 0x6a8a8a : pal.sand);
    else if (d.y < -0.88) out.setHex(pal.snow); // the south ice cap
    else if (h > S.hMax * 0.62) out.setHex(pal.snow);
    else if (h > S.hMax * 0.38) out.setHex(pal.rock);
    else if (rd > 0.35) out.setHex(0xa9b08a); // road shoulders (dry verge)
    else if (Math.abs(d.y) < 0.12 && h < S.hMax * 0.1) out.setHex(pal.sand); // equator dunes
    else {
      out.setHex(pal.grass);
      const t = 0.5 + 0.5 * Math.sin(d.x * 9.1 + d.z * 7.3 + d.y * 5.7);
      out.lerp(_col2.setHex(pal.grass2), t * 0.7);
    }
    out.multiplyScalar(jit);
  }

  // ─────────────────────────────── roads ───────────────────────────────
  /** A great circle param t → unit dir (+ its tangent). which: 0 equator, 1 meridian x = 0, 2 meridian z = 0. */
  static circle(which: number, t: number, out: THREE.Vector3, tan?: THREE.Vector3): THREE.Vector3 {
    const s = Math.sin(t), c = Math.cos(t);
    if (which === 0) {
      out.set(s, 0, c);
      tan?.set(c, 0, -s);
    } else if (which === 1) {
      out.set(0, s, c);
      tan?.set(0, c, -s);
    } else {
      out.set(s, c, 0);
      tan?.set(c, -s, 0);
    }
    return out;
  }

  private roads(lvl: number, soups: Soup[], cols: ColMesh[]): void {
    const R = this.shape.R;
    const w = PL.roadW - 1;
    const step = lvl === 2 ? 8 : lvl === 1 ? 5 : 4;
    const n = Math.max(64, Math.ceil((Math.PI * 2 * R) / step));
    const cKerb = new THREE.Color(0xe9e2d2);
    const cAsph = new THREE.Color(this.def.palette.road);
    const cLine = new THREE.Color(0xfff4e0);
    const lanes = lvl === 2 ? [-w, -0.2, 0.2, w] : [-w, -w + 0.7, -0.2, 0.2, w - 0.7, w];
    const lc = lvl === 2 ? [cAsph, cLine, cAsph] : [cKerb, cAsph, cLine, cAsph, cKerb];
    const L = lanes.length;
    const pa: THREE.Vector3[] = [];
    const pb: THREE.Vector3[] = [];
    for (let k = 0; k < L; k++) {
      pa.push(new THREE.Vector3());
      pb.push(new THREE.Vector3());
    }
    for (let which = 0; which < 3; which++) {
      const lift = 0.07 + which * 0.04;
      for (let i = 0; i < n; i++) {
        const t0 = (i / n) * Math.PI * 2, t1 = ((i + 1) / n) * Math.PI * 2;
        Planet.circle(which, (t0 + t1) / 2, _d);
        // the plaza at the north pole is open ground: meridians stop at its rim, the lake breaks the road (a ford)
        const lw = this.shape.lakeW(_d.x, _d.y, _d.z);
        if (which > 0 && _d.y > this.shape.plazaCos) continue;
        const p = this.plateOf(_d.x, _d.y, _d.z);
        this.ribbonEnd(which, t0, R + lift - lw * this.shape.lake.depth, lanes, pa);
        this.ribbonEnd(which, t1, R + lift - lw * this.shape.lake.depth, lanes, pb);
        const dash = (i & 3) < 2;
        for (let k = 0; k < L - 1; k++) {
          const c = lc[k] === cLine && !dash ? cAsph : lc[k];
          soups[p].quad(pa[k], pa[k + 1], pb[k + 1], pb[k], c);
        }
        const cm = cols[p];
        const a0 = cm.add(pa[0].x, pa[0].y, pa[0].z);
        const a1 = cm.add(pa[L - 1].x, pa[L - 1].y, pa[L - 1].z);
        const b0 = cm.add(pb[0].x, pb[0].y, pb[0].z);
        const b1 = cm.add(pb[L - 1].x, pb[L - 1].y, pb[L - 1].z);
        cm.tri(a0, a1, b1);
        cm.tri(a0, b1, b0);
      }
    }
  }

  /** Street lamps along the roads (alternating sides, every `step` m): a pole + a glowing head (aGlow < 0). */
  private lamps(lvl: number, soups: Soup[]): void {
    const S = this.shape;
    const R = S.R;
    const step = lvl === 2 ? 90 : 46;
    const n = Math.max(12, Math.round((Math.PI * 2 * R) / step));
    const pole = new THREE.Color(0x5a5f6e);
    const head = new THREE.Color(0xffe0a0);
    const off = (PL.roadW + 1.6) / R;
    const up = new THREE.Vector3(), tan = new THREE.Vector3(), side = new THREE.Vector3(), ax = new THREE.Vector3();
    const c = new THREE.Vector3(), hy = new THREE.Vector3(), hz = new THREE.Vector3(), hx = new THREE.Vector3();
    for (let which = 0; which < 3; which++) {
      for (let i = 0; i < n; i++) {
        const t = ((i + 0.5 * which) / n) * Math.PI * 2;
        Planet.circle(which, t, up, tan);
        side.crossVectors(tan, up).normalize();
        const sg = i & 1 ? 1 : -1;
        up.addScaledVector(side, sg * off).normalize();
        if (up.y > S.plazaCos - 0.005 && which > 0) continue;
        if (S.lakeW(up.x, up.y, up.z) > 0) continue;
        // not on another road (crossings), not on a kicker
        let bad = Math.min(Math.abs(up.x), Math.abs(up.y), Math.abs(up.z)) < S.roadA * 0.9;
        for (const k of this.kickers) if (k.up.dot(up) > Math.cos(28 / R)) bad = true;
        if (bad) continue;
        const r0 = S.r(up.x, up.y, up.z) - 0.3;
        tan.addScaledVector(up, -tan.dot(up)).normalize();
        ax.crossVectors(up, tan); // ax × up = tan (right-handed box)
        c.copy(up).multiplyScalar(r0 + 3.2);
        soups[this.plateOf(up.x, up.y, up.z)].box(c, hx.copy(ax).multiplyScalar(0.14), hy.copy(up).multiplyScalar(3.2), hz.copy(tan).multiplyScalar(0.14), pole);
        // the head leans over the road
        c.copy(up).multiplyScalar(r0 + 6.3).addScaledVector(side, -sg * 0.9);
        soups[this.plateOf(up.x, up.y, up.z)].box(c, hx.copy(ax).multiplyScalar(0.5), hy.copy(up).multiplyScalar(0.18), hz.copy(tan).multiplyScalar(0.5), head, -1.6);
      }
    }
  }

  /** Cross-section points of a road at circle param t (on the sphere of radius r). */
  private ribbonEnd(which: number, t: number, r: number, lanes: number[], out: THREE.Vector3[]): void {
    Planet.circle(which, t, _d, _t);
    _s.crossVectors(_t, _d).normalize(); // sideways (tangent to the sphere, ⊥ the road)
    for (let k = 0; k < lanes.length; k++) {
      const o = lanes[k] / this.shape.R;
      out[k].copy(_d).addScaledVector(_s, o).normalize().multiplyScalar(r);
    }
  }

  // ─────────────────────────────── kickers ───────────────────────────────
  private kickerSpec(): { kind: Kicker['kind']; which: number; t: number; dirSign: number; len: number; h: number; w: number }[] {
    const twin = !!this.def.moon;
    const list: { kind: Kicker['kind']; which: number; t: number; dirSign: number; len: number; h: number; w: number }[] = [
      // the orbit kicker on the equator (low and long: you leave nearly level at orbital speed)
      { kind: 'orbit', which: 0, t: twin ? -Math.PI / 2 : Math.PI / 2, dirSign: -1, len: 26, h: 3.6, w: 13 },
      // two jumps on the meridians
      { kind: 'jump', which: 1, t: Math.PI / 4, dirSign: -1, len: 14, h: 3.4, w: 11 },
      { kind: 'jump', which: 2, t: (Math.PI * 3) / 4, dirSign: 1, len: 15, h: 4.2, w: 11 },
    ];
    // Twin: the moon launcher on the equator under the moon's longitude (a steep ramp: the "space cannon")
    if (twin) list.push({ kind: 'launcher', which: 0, t: Math.PI / 2, dirSign: -1, len: 22, h: 9, w: 12 });
    return list;
  }

  private makeKickers(soups: Soup[]): void {
    const R = this.shape.R;
    for (const k of this.kickerSpec()) {
      Planet.circle(k.which, k.t, _d, _t);
      const up = _d.clone();
      const fwd = _t.clone().multiplyScalar(k.dirSign);
      const side = new THREE.Vector3().crossVectors(fwd, up).normalize();
      const base = up.clone().multiplyScalar(R + 0.12);
      // wedge corners: start (flush) → lip (high), along fwd; the deck curves with the sphere a little (ignored)
      const s0 = base.clone().addScaledVector(fwd, -k.len / 2);
      const s1 = base.clone().addScaledVector(fwd, k.len / 2);
      const hw = k.w / 2;
      const A = s0.clone().addScaledVector(side, -hw);
      const B = s0.clone().addScaledVector(side, hw);
      const Cc = s1.clone().addScaledVector(side, hw);
      const D = s1.clone().addScaledVector(side, -hw);
      const Ct = Cc.clone().addScaledVector(up, k.h);
      const Dt = D.clone().addScaledVector(up, k.h);
      const p = this.plateOf(up.x, up.y, up.z);
      const S = soups[p];
      const top = new THREE.Color(k.kind === 'launcher' ? 0xff5a8a : k.kind === 'orbit' ? 0xffc23a : 0xff8a3a);
      const side1 = new THREE.Color(0xfff4e0);
      const dark = new THREE.Color(0x3a3d47);
      // ramp deck in 6 stripes (chevron feel), sides, back face
      const n = 6;
      for (let i = 0; i < n; i++) {
        const u0 = i / n, u1 = (i + 1) / n;
        const a = _a.copy(A).lerp(Dt, u0), b = _b.copy(B).lerp(Ct, u0), c = _c.copy(B).lerp(Ct, u1), d = _n.copy(A).lerp(Dt, u1);
        S.quad(a, b, c, d, i % 2 ? top : side1);
      }
      S.tri(A, Dt, D, side1);
      S.tri(B, Cc, Ct, side1);
      S.quad(D, Dt, Ct, Cc, dark);
      this.kickers.push({ kind: k.kind, lip: s1.clone().addScaledVector(up, k.h), fwd, up, plate: p });
      // collider points kept on the kicker for kickerColliders()
      (this.kickers[this.kickers.length - 1] as Kicker & { pts?: number[] }).pts = [A, B, Cc, D, Ct, Dt].flatMap((v) => [v.x, v.y, v.z]);
    }
  }

  private kickerColliders(): void {
    const ctx = this.ctx;
    for (const k of this.kickers as (Kicker & { pts?: number[] })[]) {
      if (!k.pts) continue;
      const desc = RAPIER.ColliderDesc.convexHull(new Float32Array(k.pts));
      k.pts = undefined;
      if (!desc) continue;
      desc.setCollisionGroups(groups(G.WORLD, G.ALL)).setFriction(0.9);
      ctx.physics.tag(ctx.physics.world.createCollider(desc, this.plates[k.plate].body), { kind: 'ground', material: 'asphalt' });
    }
  }

  // ─────────────────────────────── town ───────────────────────────────
  private town(rng: Rng, lvl: number): void {
    const S = this.shape;
    const R = S.R;
    const [lo, hi] = this.def.buildings;
    const want = Math.round((lo + rng.range(0, hi - lo)) * (lvl === 2 ? 0.6 : 1));
    const big = this.def.id === 'town';
    let tries = 0;
    while (this.buildings.length < want && tries++ < want * 30) {
      const which = rng.next() < 0.5 ? 0 : rng.next() < 0.5 ? 1 : 2;
      const t = rng.range(0, Math.PI * 2);
      Planet.circle(which, t, _d, _t);
      _s.crossVectors(_t, _d).normalize();
      const side = rng.next() < 0.5 ? -1 : 1;
      const hw = rng.range(3, big ? 9 : 6);
      const hd = rng.range(3, big ? 8 : 5.5);
      const hh = big && rng.next() < 0.3 ? rng.range(9, 22) : rng.range(2.6, big ? 7 : 5);
      const dist = PL.roadW + 3 + hd + rng.range(0, big ? 26 : 10);
      const up = _a.copy(_d).addScaledVector(_s, (side * dist) / R).normalize();
      if (up.y > S.plazaCos - 0.01) continue;
      if (S.road(up.x, up.y, up.z) > 0 || S.lakeW(up.x, up.y, up.z) > 0) continue;
      // footprint corners must stay off the roads too
      const fwdR = _b.copy(_s).multiplyScalar(-side); // facing the road
      const along = _c.crossVectors(up, fwdR).normalize();
      let bad = false;
      for (const [sx, sz] of [[1, 1], [1, -1], [-1, 1], [-1, -1]]) {
        _n.copy(up).multiplyScalar(R).addScaledVector(along, sx * hw).addScaledVector(fwdR, sz * hd).normalize();
        if (S.road(_n.x, _n.y, _n.z) > 0.05) bad = true;
      }
      if (bad) continue;
      // keep clear of other buildings and of the kickers
      const rad = Math.max(hw, hd) + 2;
      for (const b of this.buildings) {
        const ang = Math.acos(Math.min(1, b.c.clone().normalize().dot(up)));
        if (ang * R < rad + Math.max(b.half.x, b.half.z) + 2) {
          bad = true;
          break;
        }
      }
      for (const k of this.kickers) if (Math.acos(Math.min(1, k.up.dot(up))) * R < rad + 22) bad = true;
      if (bad) continue;
      // ground under the footprint: the lowest corner (the base sinks into slopes)
      let r0 = S.r(up.x, up.y, up.z);
      for (const [sx, sz] of [[1, 1], [1, -1], [-1, 1], [-1, -1]]) {
        _n.copy(up).multiplyScalar(R).addScaledVector(along, sx * hw).addScaledVector(fwdR, sz * hd).normalize();
        r0 = Math.min(r0, S.r(_n.x, _n.y, _n.z));
      }
      const c = up.clone().multiplyScalar(r0 - 0.6 + hh);
      // orientation: local X = along, Y = up, Z = toward the road
      _m.makeBasis(along, up, fwdR);
      const q = new THREE.Quaternion().setFromRotationMatrix(_m);
      this.buildings.push({
        plate: this.plateOf(up.x, up.y, up.z),
        c,
        half: new THREE.Vector3(hw, hh, hd),
        q,
        wall: rng.pick(PALETTE_WALLS),
        roof: rng.pick(PALETTE_ROOFS),
        pitched: hh < 8 && rng.next() < 0.75,
        alive: true,
        collider: null,
        dmg: null,
      });
    }
  }

  private buildingBodies(): void {
    const ctx = this.ctx;
    const world = ctx.physics.world;
    for (let i = 0; i < this.buildings.length; i++) {
      const b = this.buildings[i];
      const desc = RAPIER.ColliderDesc.cuboid(b.half.x, b.half.y, b.half.z)
        .setTranslation(b.c.x, b.c.y, b.c.z)
        .setRotation({ x: b.q.x, y: b.q.y, z: b.q.z, w: b.q.w })
        .setCollisionGroups(groups(G.WORLD, G.ALL))
        .setFriction(0.8);
      b.collider = world.createCollider(desc, this.plates[b.plate].body);
      ctx.physics.tag(b.collider, { kind: 'building', material: 'concrete' });
    }
  }

  /** Buildings of one plate merged into one mesh (rebuilt when one is destroyed / restored). */
  rebuildBuildings(plate: number): void {
    const p = this.plates[plate];
    if (!p) return;
    const s = new Soup(512);
    for (const b of this.buildings) if (b.plate === plate && b.alive) this.houseSoup(s, b);
    if (p.bmesh) {
      p.mesh.remove(p.bmesh);
      p.bmesh.geometry.dispose();
      p.bmesh = null;
    }
    if (!s.n) return;
    const m = new THREE.Mesh(s.geometry(), planetMaterial());
    m.castShadow = true;
    m.receiveShadow = true;
    m.userData.owner = OWNER;
    p.bmesh = m;
    p.mesh.add(m);
  }

  markDirty(plate: number): void {
    this.dirtyPlates.add(plate);
  }

  /** Rebuild the building meshes of plates marked dirty (≤ 2 per call). */
  flushDirty(): void {
    let n = 0;
    for (const p of this.dirtyPlates) {
      this.dirtyPlates.delete(p);
      this.rebuildBuildings(p);
      if (++n >= 2) break;
    }
  }

  private houseSoup(s: Soup, b: Building): void {
    const { x: hw, y: hh, z: hd } = b.half;
    const P: THREE.Vector3[] = [];
    const v = (x: number, y: number, z: number): THREE.Vector3 => {
      const o = new THREE.Vector3(x, y, z).applyQuaternion(b.q).add(b.c);
      P.push(o);
      return o;
    };
    const p0 = v(-hw, -hh, -hd), p1 = v(hw, -hh, -hd), p2 = v(hw, -hh, hd), p3 = v(-hw, -hh, hd);
    const p4 = v(-hw, hh, -hd), p5 = v(hw, hh, -hd), p6 = v(hw, hh, hd), p7 = v(-hw, hh, hd);
    const wall = new THREE.Color().setHex(b.wall);
    const wallS = wall.clone().multiplyScalar(0.84);
    const roof = new THREE.Color().setHex(b.roof);
    s.quad(p3, p2, p6, p7, wall); // front (+z: toward the road)
    s.quad(p1, p0, p4, p5, wallS); // back
    s.quad(p2, p1, p5, p6, wallS); // +x
    s.quad(p0, p3, p7, p4, wall); // -x
    // window bands on the front (slightly proud)
    const wc = new THREE.Color(0x3a4a6a);
    const lit = new THREE.Color(0xffc978);
    let k = Math.floor(Math.abs(b.c.x * 13.7 + b.c.z * 7.1 + b.c.y * 3.3)) | 0;
    for (let y0 = -hh + 1.2; y0 + 1.3 < hh - 0.4; y0 += 3.2) {
      k = (Math.imul(k + 1, 2654435761) >>> 0) % 1000;
      const on = k < 560; // dusk: most windows are lit
      s.quad(v(-hw * 0.8, y0, hd + 0.05), v(hw * 0.8, y0, hd + 0.05), v(hw * 0.8, y0 + 1.3, hd + 0.05), v(-hw * 0.8, y0 + 1.3, hd + 0.05), on ? lit : wc, on ? -1.1 : 0);
    }
    if (b.pitched) {
      const rise = Math.min(hw, hd) * 0.7;
      const r0 = v(0, hh + rise, -hd), r1 = v(0, hh + rise, hd);
      s.quad(p7, r1, r0, p4, roof); // left slope
      s.quad(p6, p5, r0, r1, roof); // right slope
      s.tri(p7, p6, r1, wall); // gables
      s.tri(p5, p4, r0, wallS);
    } else {
      s.quad(p7, p6, p5, p4, roof);
    }
  }

  /** Building i destroyed: collider off, mesh rebuilt (deferred). Returns its centre (planet frame) or null. */
  killBuilding(i: number): Building | null {
    const b = this.buildings[i];
    if (!b || !b.alive) return null;
    b.alive = false;
    if (b.collider) b.collider.setEnabled(false);
    this.markDirty(b.plate);
    return b;
  }

  restoreBuilding(i: number): void {
    const b = this.buildings[i];
    if (!b || b.alive) return;
    b.alive = true;
    if (b.collider && this.ctx.physics.world.colliders.contains(b.collider.handle)) b.collider.setEnabled(true);
    this.markDirty(b.plate);
  }

  // ─────────────────────────────── lake ───────────────────────────────
  private lakeWater(lvl: number): void {
    const S = this.shape;
    const L = S.lake;
    if (L.r <= 0) return;
    const rings = lvl === 2 ? 5 : 9;
    const segs = lvl === 2 ? 16 : 32;
    const rW = S.R - L.depth * 0.3;
    const centre = new THREE.Vector3(L.x, L.y, L.z);
    const e1 = new THREE.Vector3().crossVectors(centre, Math.abs(centre.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0)).normalize();
    const e2 = new THREE.Vector3().crossVectors(centre, e1);
    const pos: number[] = [];
    const pt = (ri: number, si: number, out: THREE.Vector3) => {
      const a = (ri / rings) * L.r * 0.98;
      const th = (si / segs) * Math.PI * 2;
      out.copy(centre).multiplyScalar(Math.cos(a)).addScaledVector(e1, Math.sin(a) * Math.cos(th)).addScaledVector(e2, Math.sin(a) * Math.sin(th)).normalize().multiplyScalar(rW);
      return out;
    };
    for (let ri = 0; ri < rings; ri++) {
      for (let si = 0; si < segs; si++) {
        const a = pt(ri, si, _a), b = pt(ri + 1, si, _b), c = pt(ri + 1, si + 1, _c), d = pt(ri, si + 1, _d);
        pos.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z, a.x, a.y, a.z, c.x, c.y, c.z, d.x, d.y, d.z);
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.computeVertexNormals();
    const mat = waterMaterial();
    const m = new THREE.Mesh(g, mat);
    m.userData.owner = OWNER;
    m.renderOrder = 2;
    const plate = this.plates[this.plateOf(L.x, L.y, L.z)];
    plate.mesh.add(m);
  }

  // ─────────────────────────────── moon ───────────────────────────────
  private makeMoon(lvl: number): void {
    const md = this.def.moon;
    if (!md) return;
    const ctx = this.ctx;
    const shape = new Shape(md.R, seedOf(ctx), `${this.def.id}.moon`, 0.07, false);
    const { v, f } = icosphere(Math.max(2, (PL.subdiv[lvl] ?? 4) - 1));
    const soup = new Soup(4096);
    const cm = new ColMesh();
    const nv = v.length / 3;
    const P = new Float32Array(nv * 3);
    for (let i = 0; i < nv; i++) {
      const x = v[i * 3], y = v[i * 3 + 1], z = v[i * 3 + 2];
      const r = shape.r(x, y, z);
      P[i * 3] = x * r;
      P[i * 3 + 1] = y * r;
      P[i * 3 + 2] = z * r;
      cm.add(P[i * 3], P[i * 3 + 1], P[i * 3 + 2]);
    }
    for (let i = 0; i < f.length; i += 3) {
      const ia = f[i], ib = f[i + 1], ic = f[i + 2];
      _a.set(P[ia * 3], P[ia * 3 + 1], P[ia * 3 + 2]);
      _b.set(P[ib * 3], P[ib * 3 + 1], P[ib * 3 + 2]);
      _c.set(P[ic * 3], P[ic * 3 + 1], P[ic * 3 + 2]);
      const h = (_a.length() + _b.length() + _c.length()) / 3 - md.R;
      _col.setHex(h < -shape.hMax * 0.3 ? 0x8a84a8 : h > shape.hMax * 0.4 ? 0xe8e4f4 : 0xb8b2cc);
      _col.multiplyScalar(0.92 + ((i * 7919) % 100) / 100 * 0.16);
      soup.tri(_a, _b, _c, _col);
      cm.tri(ia, ib, ic);
    }
    const off = new THREE.Vector3(md.dir[0], md.dir[1], md.dir[2]).normalize().multiplyScalar(md.dist);
    const mesh = new THREE.Mesh(soup.geometry(), planetMaterial());
    mesh.receiveShadow = true;
    mesh.userData.owner = OWNER;
    this.tris += soup.n / 3;
    this.root.add(mesh);
    const C = this.centre;
    const body = ctx.physics.world.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(C.x + off.x, C.y + off.y, C.z + off.z));
    const desc = RAPIER.ColliderDesc.trimesh(new Float32Array(cm.v), new Uint32Array(cm.i), RAPIER.TriMeshFlags.FIX_INTERNAL_EDGES)
      .setCollisionGroups(groups(G.WORLD, G.ALL))
      .setFriction(0.95);
    ctx.physics.tag(ctx.physics.world.createCollider(desc, body), { kind: 'ground', material: 'concrete' });
    // three little houses on the moon's "north" (toward the planet: you land on them upside down)
    const hs = new Soup(256);
    const toPlanet = off.clone().negate().normalize();
    const rng = Rng.from(seedOf(ctx), hashString('planet.moon'));
    for (let i = 0; i < md.houses; i++) {
      _s.set(rng.range(-1, 1), rng.range(-1, 1), rng.range(-1, 1)).normalize();
      const up = toPlanet.clone().addScaledVector(_s, 0.35).normalize();
      const along = new THREE.Vector3().crossVectors(up, Math.abs(up.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0)).normalize();
      const fwd = new THREE.Vector3().crossVectors(along, up);
      _m.makeBasis(along, up, fwd);
      const half = new THREE.Vector3(rng.range(3, 4.5), rng.range(2.5, 3.5), rng.range(3, 4));
      const b: Building = {
        plate: -1, c: up.clone().multiplyScalar(shape.r(up.x, up.y, up.z) - 0.5 + half.y), half, q: new THREE.Quaternion().setFromRotationMatrix(_m),
        wall: PALETTE_WALLS[i % PALETTE_WALLS.length], roof: PALETTE_ROOFS[i % PALETTE_ROOFS.length], pitched: true, alive: true, collider: null, dmg: null,
      };
      this.houseSoup(hs, b);
      const cd = RAPIER.ColliderDesc.cuboid(half.x, half.y, half.z).setTranslation(b.c.x, b.c.y, b.c.z).setRotation({ x: b.q.x, y: b.q.y, z: b.q.z, w: b.q.w }).setCollisionGroups(groups(G.WORLD, G.ALL));
      ctx.physics.tag(ctx.physics.world.createCollider(cd, body), { kind: 'building', material: 'concrete' });
    }
    let bmesh: THREE.Mesh | null = null;
    if (hs.n) {
      bmesh = new THREE.Mesh(hs.geometry(), planetMaterial());
      bmesh.castShadow = true;
      bmesh.userData.owner = OWNER;
      mesh.add(bmesh);
    }
    this.moon = { shape, off, mesh, bmesh, body };
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  /** Pose every mesh from the centre + the plates' crack state (alpha = render interpolation). */
  pose(alpha: number): void {
    const C = this.centre;
    for (const p of this.plates) {
      const ox = p.prevOff.x + (p.off.x - p.prevOff.x) * alpha;
      const oy = p.prevOff.y + (p.off.y - p.prevOff.y) * alpha;
      const oz = p.prevOff.z + (p.off.z - p.prevOff.z) * alpha;
      p.mesh.position.set(C.x + ox, C.y + oy, C.z + oz);
      const ang = p.prevAng + (p.ang - p.prevAng) * alpha;
      if (ang !== 0) p.mesh.quaternion.setFromAxisAngle(p.axis, ang);
      else p.mesh.quaternion.identity();
    }
    const m = this.moon;
    if (m) m.mesh.position.copy(C).add(m.off);
  }

  /** The origin moved by −delta: our cached centre follows (bodies were shifted by core). */
  shift(dx: number, dz: number): void {
    this.centre.x -= dx;
    this.centre.z -= dz;
  }

  /** Plate bodies to the crack pose (call from fixedUpdate after changing off / ang). */
  drive(): void {
    const C = this.centre;
    for (const p of this.plates) {
      p.body.setNextKinematicTranslation({ x: C.x + p.off.x, y: C.y + p.off.y, z: C.z + p.off.z });
      if (p.ang !== 0) p.q.setFromAxisAngle(p.axis, p.ang);
      else p.q.identity();
      p.body.setNextKinematicRotation({ x: p.q.x, y: p.q.y, z: p.q.z, w: p.q.w });
    }
    const m = this.moon;
    if (m) m.body.setNextKinematicTranslation({ x: C.x + m.off.x, y: C.y + m.off.y, z: C.z + m.off.z });
  }

  /** Snap the plates' kinematic bodies to rest NOW (origin shifts / reform end). */
  settle(): void {
    const C = this.centre;
    for (const p of this.plates) {
      p.body.setTranslation({ x: C.x + p.off.x, y: C.y + p.off.y, z: C.z + p.off.z }, true);
      p.body.setRotation({ x: p.q.x, y: p.q.y, z: p.q.z, w: p.q.w }, true);
    }
    const m = this.moon;
    if (m) m.body.setTranslation({ x: C.x + m.off.x, y: C.y + m.off.y, z: C.z + m.off.z }, true);
  }

  dispose(): void {
    const ctx = this.ctx;
    for (const b of this.buildings) {
      try {
        b.dmg?.unregister();
      } catch {
        /* damage gone */
      }
      b.dmg = null;
    }
    for (const p of this.plates) {
      ctx.physics.removeBody(p.body);
      p.mesh.geometry.dispose();
      p.bmesh?.geometry.dispose();
      for (const ch of p.mesh.children) (ch as THREE.Mesh).geometry?.dispose();
    }
    this.plates.length = 0;
    ctx.physics.removeBody(this.coreBody);
    this.coreBody = null;
    this.coreCol = null;
    if (this.moon) {
      ctx.physics.removeBody(this.moon.body);
      this.moon.mesh.geometry.dispose();
      this.moon.bmesh?.geometry.dispose();
      this.moon = null;
    }
    this.root.removeFromParent();
    this.root.clear();
    this.buildings.length = 0;
    this.kickers.length = 0;
  }
}

function seedOf(_ctx: GameContext): number {
  return CONFIG.game.seed ?? 1;
}

/** The lake's water shell (shared, transparent). */
function waterMaterial(): THREE.Material {
  return sharedMaterial('planetoid.water', () => new THREE.MeshStandardMaterial({ color: 0x2aa3c4, roughness: 0.08, metalness: 0.1, transparent: true, opacity: 0.78 }));
}
