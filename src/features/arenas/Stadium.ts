import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { reportError } from '../../core/debugOverlay';
import { G, RAPIER, groups } from '../../core/Physics';
import type { LinkDef, SegmentDef, StructureHandle } from '../collapse/types';
import type { DestructibleHandle } from '../damage/types';
import type { StructureSite } from '../structures/types';
import { stadiumBowlGeometry } from './bowlGeo';
import { ARENAS } from './config';
import { Crowd, type ArcDef, type SectionDef } from './Crowd';
import { STADIUM, teamsOf, standSection } from './gen';
import { glowGeometry, glowMaterial, makeSolid, type Flood } from './kit';
import { Match, type MatchHost } from './Match';
import type { Arena, ArenaHost } from './types';

/**
 * S06 · A stadium (arena-local frame: pitch along X, the gate at +Z; floor y = 0 at the site height). Draws: the bowl
 * (merged, static), the 64 stand sections (one InstancedMesh), the crowd (one card draw), the props (one BatchedMesh:
 * floodlight masts + heads, goals, ball, scoreboard frame, cables), the glows (halos + light pools) and the scoreboard
 * screen = 6 + the C01 pool. Each stand is a D03 structure (16 sections: ground + neighbour supports, staged failure),
 * each floodlight a D03 column, the scoreboard + its 4 cables D01 destructibles: shoot a cable and the board swings,
 * the rest snap, it drops onto the pitch and explodes, and the floodlights flicker out one tower at a time.
 */

const UP = new THREE.Vector3(0, 1, 0);
const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _inv = new THREE.Matrix4();
const _t = new THREE.Matrix4();
const _s = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _c = new THREE.Color();
const _e = new THREE.Euler();
const _seg = { center: new THREE.Vector3(), half: new THREE.Vector3(), quat: new THREE.Quaternion() };
const _sec = { fx: 0, fz: 0, yaw: 0, w: 0, ax: 0, az: 0 };

/** Section box (section-local, origin = front-bottom-centre): centre height / depth and half extents. */
const BOX_HY = (STADIUM.roofY + STADIUM.roofT) / 2;
const BOX_HZ = (STADIUM.depth + 1) / 2;
const NSEC = STADIUM.sections;
const ROWS = 4 * NSEC + 4;

type BoardState = 'hung' | 'swing' | 'fall' | 'down';

interface Tower {
  i: number;
  /** Arena-local base. */
  x: number;
  z: number;
  handle: StructureHandle | null;
  /** Batch instance ids: 5 mast segments + the head. */
  inst: number[];
  /** Lamp level now / target, flicker timer. */
  lvl: number;
  on: boolean;
  flick: number;
  dark: boolean;
  /** Head centre (arena-local) for halos / cables. */
  hx: number;
  hy: number;
  hz: number;
  headYaw: number;
  /** Rest head centre (arena-local): a write away from it = the tower moved. */
  rx: number;
  ry: number;
  rz: number;
  /** Last lamp level written to the head instance colour. */
  shown: number;
}

export class Stadium implements Arena {
  readonly kind = 'stadium' as const;
  readonly key: string;
  readonly name: string;
  readonly ax: number;
  readonly ay: number;
  readonly az: number;
  readonly yaw: number;
  readonly root = new THREE.Group();
  readonly teams: [string, string];
  private readonly flood: Flood = { value: 1 };
  private bowlMat: THREE.MeshStandardMaterial | null = null;
  private standMat: THREE.MeshStandardMaterial | null = null;
  private propsMat: THREE.MeshStandardMaterial | null = null;
  private bowl: THREE.Mesh | null = null;
  private stands: THREE.InstancedMesh | null = null;
  private props: THREE.BatchedMesh | null = null;
  private glow: THREE.Mesh | null = null;
  private glowGeo: THREE.InstancedBufferGeometry | null = null;
  private screen: THREE.Mesh | null = null;
  private screenTex: THREE.CanvasTexture | null = null;
  private screenCanvas: HTMLCanvasElement | null = null;
  crowd: Crowd | null = null;
  match: Match | null = null;
  private standHandles: (StructureHandle | null)[] = [null, null, null, null];
  private standDefs: SegmentDef[][] = [[], [], [], []];
  /** Arena-local rest frame inverse of every section row (crowd ride-along). */
  private restInv: THREE.Matrix4[] = [];
  /** Section width per row (instance scale). */
  private secW: number[] = [];
  private towers: Tower[] = [];
  private geoIds: Record<string, number> = {};
  private ballInst = -1;
  private boardInst = -1;
  private cableInst: number[] = [];
  private goalInst: number[] = [];
  // scoreboard
  board: BoardState = 'hung';
  private boardT = 0;
  private cables = [true, true, true, true];
  private cutFirst = -1;
  private boardPos = new THREE.Vector3(0, STADIUM.boardY, 0);
  private ballQ = new THREE.Quaternion();
  private boardQ = new THREE.Quaternion();
  private boardVel = 0;
  private boardSpin = 0;
  private boardH: DestructibleHandle | null = null;
  private cableH: (DestructibleHandle | null)[] = [null, null, null, null];
  private snapQueue: number[] = [];
  private snapT = 0;
  private blackout: number[] = [];
  private blackoutT = 0;
  private boardFire = 0;
  // crowd mood
  private waveT = 12;
  private waveOn = 0;
  private waveHead = 0;
  private cheer = 0;
  private panic = 0;
  private screamT = 0;
  /** Falling sections: row → seconds until its remaining fans are gone. */
  private spill = new Map<number, number>();
  // physics
  private cols: RAPIER_T.Collider[] = [];
  private physJob = false;
  private physOn = false;
  private hidden = false;
  private disposed = false;
  private scoreVersion = -1;
  private screenT = 0;
  private dist = 0;
  private lastGoalFlash = 0;
  private flashT = 0;
  /** Section rows whose fans spilled (stats). */
  spilled = 0;
  launched = 0;
  readonly site: StructureSite;

  constructor(private host: ArenaHost, site: StructureSite) {
    this.site = site;
    this.key = site.key;
    this.name = site.name;
    this.ax = site.ax;
    this.ay = site.ay;
    this.az = site.az;
    this.yaw = site.yaw;
    this.teams = teamsOf(site.seed);
    const o = host.ctx.origin.offset;
    this.root.name = `arena-${site.key}`;
    this.root.userData.perfOwner = 'arenas';
    this.root.position.set(site.ax - o.x, site.ay, site.az - o.z);
    this.root.rotation.y = site.yaw;
    this.root.updateMatrixWorld(true);
  }

  // ─────────────────────────────── frames ───────────────────────────────
  /** Arena-local → LOCAL. */
  toLocal(x: number, y: number, z: number, out: THREE.Vector3): THREE.Vector3 {
    const p = this.root.position, c = Math.cos(this.yaw), s = Math.sin(this.yaw);
    return out.set(p.x + x * c + z * s, p.y + y, p.z - x * s + z * c);
  }

  /** LOCAL → arena-local. */
  toArena(x: number, y: number, z: number, out: THREE.Vector3): THREE.Vector3 {
    const p = this.root.position, c = Math.cos(this.yaw), s = Math.sin(this.yaw);
    const dx = x - p.x, dz = z - p.z;
    return out.set(dx * c - dz * s, y - p.y, dx * s + dz * c);
  }

  /** Inverse of the root's transform (fresh: an origin shift may have moved the root since the last render). */
  private rootInv(out: THREE.Matrix4): THREE.Matrix4 {
    const p = this.root.position;
    out.makeRotationY(-this.yaw);
    return out.multiply(_t.makeTranslation(-p.x, -p.y, -p.z));
  }

  // ─────────────────────────────── build ───────────────────────────────
  *build(): Generator<void, void, void> {
    const ctx = this.host.ctx;
    const kit = this.host.kit;
    const q = ctx.quality.level;
    this.bowlMat = makeSolid('bowl', this.flood);
    this.standMat = makeSolid('stand', this.flood);
    this.propsMat = makeSolid('props', this.flood);
    // bowl
    const bg = stadiumBowlGeometry(this.site.seed);
    this.bowl = new THREE.Mesh(bg, this.bowlMat);
    this.bowl.name = 'stadium-bowl';
    this.bowl.receiveShadow = true;
    this.bowl.castShadow = true;
    this.bowl.frustumCulled = false; // far squash: vertices are pulled inside the far plane
    this.root.add(this.bowl);
    yield;
    // stands: 64 sections (rows 0..63), seat colours per stand
    const seatHex = this.seatColours();
    const st = new THREE.InstancedMesh(kit.stand, this.standMat, 4 * NSEC);
    st.name = 'stadium-stands';
    st.castShadow = true;
    st.receiveShadow = true;
    st.frustumCulled = false;
    const sections: SectionDef[] = [];
    for (let s = 0; s < 4; s++) {
      for (let i = 0; i < NSEC; i++) {
        const row = s * NSEC + i;
        standSection(s, i, _sec);
        _m.compose(_v.set(_sec.fx, 0, _sec.fz), _q.setFromAxisAngle(UP, _sec.yaw), _v2.set(_sec.w, 1, 1));
        st.setMatrixAt(row, _m);
        st.setColorAt(row, _c.setHex(seatHex[s]));
        // rest frame (box centre, section yaw) → inverse for the crowd deltas
        const cx = _sec.fx + Math.sin(_sec.yaw) * BOX_HZ, cz = _sec.fz + Math.cos(_sec.yaw) * BOX_HZ;
        this.restInv[row] = new THREE.Matrix4().compose(_v.set(cx, BOX_HY, cz), _q.setFromAxisAngle(UP, _sec.yaw), _v2.set(1, 1, 1)).invert();
        this.secW[row] = _sec.w;
        sections.push({ row, x: _sec.fx, z: _sec.fz, yaw: _sec.yaw, w: _sec.w, home: s === 1 ? 0.86 : s === 3 ? 0.08 : 0.46 });
      }
    }
    for (let k = 0; k < 4; k++) this.restInv[4 * NSEC + k] = new THREE.Matrix4();
    st.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.stands = st;
    this.root.add(st);
    yield;
    // crowd (corner fans = rows 64..67)
    const S = STADIUM;
    const arcs: ArcDef[] = [
      { row: 4 * NSEC, cx: S.frontX, cz: S.frontZ, a0: 0, a1: Math.PI / 2, home: 0.7 },
      { row: 4 * NSEC + 1, cx: S.frontX, cz: -S.frontZ, a0: Math.PI / 2, a1: Math.PI, home: 0.7 },
      { row: 4 * NSEC + 2, cx: -S.frontX, cz: -S.frontZ, a0: Math.PI, a1: Math.PI * 1.5, home: 0.2 },
      { row: 4 * NSEC + 3, cx: -S.frontX, cz: S.frontZ, a0: Math.PI * 1.5, a1: Math.PI * 2, home: 0.2 },
    ];
    const fans = ARENAS.fans[q] ?? 9000;
    this.crowd = new Crowd(sections, arcs, fans, ROWS, this.site.seed, this.flood, (x, z) => Math.atan2(x, z) + Math.PI);
    this.crowd.uniforms.uWaveW.value = ARENAS.waveWidth;
    this.root.add(this.crowd.mesh);
    yield;
    // props: masts + heads, goals, ball, board, cables
    this.buildProps();
    yield;
    this.buildGlow();
    this.buildScreen();
    yield;
    // D03 stands + towers, D01 board + cables
    this.registerStands();
    yield;
    this.registerTowers();
    this.registerBoard();
    yield;
    // the match
    const self = this;
    const mh: MatchHost = {
      ctx,
      toLocal: (x, y, z, out) => self.toLocal(x, y, z, out),
      toArena: (x, y, z, out) => self.toArena(x, y, z, out),
      get yaw() {
        return self.yaw;
      },
      onGoal: (team) => self.onGoal(team),
      onWhistle: (kind) => self.host.sound?.whistle(kind, self.root.position),
      takeRagdoll: () => self.host.takeRagdoll(),
      noteRagdoll: (id) => self.host.noteRagdoll(id),
    };
    this.match = new Match(mh, this.site.seed);
    const kits = this.teamColours();
    this.crowd?.uniforms.uHome.value.setHex(kits[0]);
    this.crowd?.uniforms.uAway.value.setHex(kits[1]);
    this.scoreVersion = -1;
    if (this.hidden) this.setHidden(true);
  }

  private seatColours(): number[] {
    const P = [0xff7a6b, 0x5cc8d6, 0xb8a6e8, 0xffe39a, 0x9ee0c8, 0xffb38a, 0x8fd0ec, 0xf4a6c0];
    const k = this.site.seed % P.length;
    const long = P[k], ends = P[(k + 3) % P.length];
    return [long, ends, long, ends];
  }

  private teamColours(): [number, number] {
    const m = this.match;
    const SH = [0xff7a6b, 0x5cc8d6, 0xffe39a, 0xb8a6e8, 0x2a9d8f, 0xd9534f, 0xf4f2ee, 0x2f3e66];
    if (m) return [SH[m.kit[0]], SH[m.kit[1]]];
    const a = this.site.seed % SH.length;
    return [SH[a], SH[(a + 3) % SH.length]];
  }

  private buildProps(): void {
    const kit = this.host.kit;
    const mat = this.propsMat!;
    let verts = 0;
    const geos: [string, THREE.BufferGeometry][] = [['head', kit.head], ['ball', kit.ball], ['goal', kit.goal], ['box', kit.box], ['board', kit.board]];
    kit.mast.forEach((g, i) => geos.push([`mast${i}`, g]));
    for (const [, g] of geos) verts += g.getAttribute('position').count;
    const b = new THREE.BatchedMesh(64, verts + 16, 0, mat);
    b.name = 'stadium-props';
    b.frustumCulled = false;
    b.perObjectFrustumCulled = false;
    b.sortObjects = false;
    b.castShadow = true;
    b.receiveShadow = true;
    for (const [n, g] of geos) this.geoIds[n] = b.addGeometry(g);
    this.props = b;
    this.root.add(b);
    const S = STADIUM;
    // towers (rest poses; D03 takes over when they move)
    const segH = S.towerH / kit.mast.length;
    for (let t = 0; t < 4; t++) {
      const [x, z] = S.towers[t];
      const inst: number[] = [];
      for (let i = 0; i < kit.mast.length; i++) {
        const id = b.addInstance(this.geoIds[`mast${i}`]);
        b.setMatrixAt(id, _m.makeTranslation(x, segH * (i + 0.5), z));
        b.setColorAt(id, _c.setRGB(1, 1, 1));
        inst.push(id);
      }
      const headYaw = Math.atan2(-x, -z);
      const hy = S.towerH + 3.5;
      const hid = b.addInstance(this.geoIds.head);
      b.setMatrixAt(hid, this.headMatrix(_m, _v.set(x, hy, z), headYaw, null));
      b.setColorAt(hid, _c.setRGB(1, 1, 1));
      inst.push(hid);
      this.towers.push({ i: t, x, z, handle: null, inst, lvl: 1, on: true, flick: 0, dark: false, hx: x, hy, hz: z, headYaw, rx: x, ry: hy, rz: z, shown: 1 });
    }
    // goals (opening toward the pitch), ball
    for (const sx of [-1, 1]) {
      const id = b.addInstance(this.geoIds.goal);
      b.setMatrixAt(id, _m.compose(_v.set(sx * S.pitchHX, 0, 0), _q.setFromAxisAngle(UP, sx > 0 ? -Math.PI / 2 : Math.PI / 2), _v2.set(1, 1, 1)));
      b.setColorAt(id, _c.setRGB(1, 1, 1));
      this.goalInst.push(id);
    }
    this.ballInst = b.addInstance(this.geoIds.ball);
    b.setMatrixAt(this.ballInst, _m.compose(_v.set(0, 0.25, 0), _q.identity(), _v2.set(0.25, 0.25, 0.25)));
    b.setColorAt(this.ballInst, _c.setRGB(1, 1, 1));
    // scoreboard + cables
    this.boardInst = b.addInstance(this.geoIds.board);
    b.setColorAt(this.boardInst, _c.setRGB(1, 1, 1));
    for (let k = 0; k < 4; k++) {
      const id = b.addInstance(this.geoIds.box);
      b.setColorAt(id, _c.setHex(0x3a3d45));
      this.cableInst.push(id);
    }
    this.poseBoard();
  }

  /** Head instance matrix: centre p (arena-local), facing the pitch (yaw), tilted down; `frame` = D03's moved frame. */
  private headMatrix(out: THREE.Matrix4, p: THREE.Vector3, yaw: number, frame: THREE.Matrix4 | null): THREE.Matrix4 {
    _e.set(0.34, yaw, 0, 'YXZ');
    _q.setFromEuler(_e);
    if (!frame) return out.compose(p, _q, _v3.set(1, 1, 1));
    // frame = arena-local crown frame (D03, already includes the root yaw in its rest rotation): × (root yaw) × head rot
    _m2.makeRotationFromQuaternion(_q2.setFromAxisAngle(UP, this.yaw).multiply(_q));
    return out.multiplyMatrices(frame, _m2);
  }

  private buildGlow(): void {
    const g = glowGeometry(16);
    const aG = g.getAttribute('aG') as THREE.InstancedBufferAttribute;
    const aG2 = g.getAttribute('aG2') as THREE.InstancedBufferAttribute;
    const lvl = g.getAttribute('aLvl') as THREE.InstancedBufferAttribute;
    let n = 0;
    for (const t of this.towers) {
      // halo at the head
      aG.setXYZW(n, t.hx, t.hy, t.hz, 9);
      aG2.setXYZW(n, 1, 0.97, 0.9, 0);
      lvl.setX(n, 2.4);
      n++;
    }
    for (const t of this.towers) {
      // light pool on the pitch, aimed a third of the way in
      aG.setXYZW(n, t.x * 0.3, 0.12, t.z * 0.3, 78);
      aG2.setXYZW(n, 0.55, 0.6, 0.62, 1);
      lvl.setX(n, 0.5);
      n++;
    }
    g.instanceCount = n;
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 30, 0), 220);
    const mesh = new THREE.Mesh(g, glowMaterial());
    mesh.name = 'stadium-glow';
    mesh.renderOrder = 5;
    mesh.frustumCulled = false;
    this.glowGeo = g;
    this.glow = mesh;
    this.root.add(mesh);
  }

  private buildScreen(): void {
    const canvas = document.createElement('canvas');
    canvas.width = 512;
    canvas.height = 176;
    this.screenCanvas = canvas;
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    this.screenTex = tex;
    const S = STADIUM;
    const w = S.boardW / 2, h = S.boardH / 2, t = S.boardT / 2 + 0.03;
    const pos = [
      // front (+z)
      -w, -h, t, w, -h, t, w, h, t, -w, h, t,
      // back (−z), mirrored u so it reads correctly from behind
      w, -h, -t, -w, -h, -t, -w, h, -t, w, h, -t,
    ];
    const uv = [0, 0, 1, 0, 1, 1, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1];
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    g.setIndex([0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7]);
    const mat = new THREE.MeshBasicMaterial({ map: tex, toneMapped: false });
    mat.name = 'arena-screen';
    const m = new THREE.Mesh(g, mat);
    m.name = 'stadium-screen';
    m.matrixAutoUpdate = false;
    this.screen = m;
    this.root.add(m);
    this.drawScreen();
    this.poseBoard();
  }

  // ─────────────────────────────── D03 / D01 ───────────────────────────────
  private registerStands(): void {
    const C = this.host.ctx.collapse;
    if (!C) return;
    const A = ARENAS;
    for (let s = 0; s < 4; s++) {
      const defs: SegmentDef[] = [];
      for (let i = 0; i < NSEC; i++) {
        standSection(s, i, _sec);
        const cx = _sec.fx + Math.sin(_sec.yaw) * BOX_HZ, cz = _sec.fz + Math.cos(_sec.yaw) * BOX_HZ;
        const row = s * NSEC + i;
        defs.push({
          center: this.toLocal(cx, BOX_HY, cz, new THREE.Vector3()),
          half: new THREE.Vector3(_sec.w / 2, BOX_HY, BOX_HZ),
          quat: new THREE.Quaternion().setFromAxisAngle(UP, this.yaw + _sec.yaw),
          mass: A.sectionMass,
          hp: A.sectionHp,
          material: 'concrete',
          write: (_j: number, m: THREE.Matrix4 | null) => this.writeSection(row, m),
          colliders: [],
        });
      }
      const links: LinkDef[] = [];
      for (let i = 0; i < NSEC; i++) {
        links.push({ a: -1, b: i, strength: A.groundShare });
        if (i > 0) links.push({ a: i - 1, b: i, strength: A.sideShare });
        if (i < NSEC - 1) links.push({ a: i + 1, b: i, strength: A.sideShare });
      }
      this.standDefs[s] = defs;
      try {
        this.standHandles[s] = C.register({
          name: `${this.name} ${['north', 'east', 'south', 'west'][s]} stand`,
          kind: 'building',
          segments: defs,
          links,
          stageDelay: [A.stage[0], A.stage[1]],
          debrisLook: 'concrete',
          color: 0xd9d2c5,
          onFall: (segs) => this.onStandFall(s, segs),
          onLand: (p, e) => this.onStandLand(p, e),
          onRestore: () => this.onStandRestore(s),
        });
      } catch (err) {
        reportError('[arenas] stand register failed', err);
      }
    }
  }

  /** D03 moved / hid stand section `row`: its instance and its fans follow. */
  private writeSection(row: number, m: THREE.Matrix4 | null): void {
    const st = this.stands;
    if (!st || this.disposed) return;
    if (!m) {
      st.setMatrixAt(row, _m.makeScale(0, 0, 0));
      st.instanceMatrix.needsUpdate = true;
      this.crowd?.setSection(row, null);
      return;
    }
    // A = arena-local segment frame now
    const A = _m.multiplyMatrices(this.rootInv(_inv), m);
    // instance: A × T(front-bottom offset) × S(width)
    _s.makeScale(this.secW[row], 1, 1);
    _t.makeTranslation(0, -BOX_HY, -BOX_HZ);
    _m2.multiplyMatrices(A, _t).multiply(_s);
    st.setMatrixAt(row, _m2);
    st.instanceMatrix.needsUpdate = true;
    // fans: delta = A × rest⁻¹
    _m2.multiplyMatrices(A, this.restInv[row]);
    this.crowd?.setSection(row, _m2);
  }

  private registerTowers(): void {
    const C = this.host.ctx.collapse;
    if (!C) return;
    const kit = this.host.kit;
    const S = STADIUM;
    for (const t of this.towers) {
      const base = this.toLocal(t.x, 0, t.z, new THREE.Vector3());
      try {
        t.handle = C.column({
          base, height: S.towerH, radius: 1.3, topRadius: 0.75, segments: kit.mast.length,
          crown: { radius: 4.5, mass: 14000 }, material: 'metal', massPerM: 2200, hp: ARENAS.towerHp,
          name: `${this.name} floodlight ${t.i + 1}`, kind: 'pylon', color: 0xc6cbd2,
          write: (i, m) => this.writeTower(t, i, m),
          onFall: () => this.towerDown(t, true),
          onLand: (p, e) => this.onTowerLand(p, e),
          onRestore: () => this.towerRestore(t),
        });
      } catch (err) {
        reportError('[arenas] floodlight register failed', err);
        t.handle = null;
      }
      // the crown's rest frame (D03's own placement) → the head and its halo sit there
      const h = t.handle;
      if (h?.segment && h.segment(kit.mast.length, _seg)) {
        this.toArena(_seg.center.x, _seg.center.y, _seg.center.z, _v);
        t.hx = t.rx = _v.x;
        t.hy = t.ry = _v.y;
        t.hz = t.rz = _v.z;
        this.props?.setMatrixAt(t.inst[kit.mast.length], this.headMatrix(_m, _v, t.headYaw, null));
      }
    }
    this.refreshGlow();
    this.poseBoard();
  }

  private writeTower(t: Tower, i: number, m: THREE.Matrix4 | null): void {
    const b = this.props;
    if (!b || this.disposed) return;
    const n = this.host.kit.mast.length;
    const id = t.inst[i];
    if (id === undefined) return;
    if (!m) {
      b.setVisibleAt(id, false);
      if (i === n) this.towerDown(t, true);
      return;
    }
    b.setVisibleAt(id, true);
    const A = _m.multiplyMatrices(this.rootInv(_inv), m);
    if (i < n) {
      // the mast geometry is centred on the segment: A is its frame (already carries the root yaw: undo it)
      _m2.makeRotationY(this.yaw);
      b.setMatrixAt(id, _m2.premultiply(A));
    } else {
      b.setMatrixAt(id, this.headMatrix(_m2, _v, t.headYaw, A));
      _v.setFromMatrixPosition(A);
      t.hx = _v.x;
      t.hy = _v.y;
      t.hz = _v.z;
      this.refreshGlow();
      // moved off its rest place (a fall, not D03's restore re-pose): the lamps die
      const moved = (_v.x - t.rx) ** 2 + (_v.y - t.ry) ** 2 + (_v.z - t.rz) ** 2 > 0.25;
      if (moved && !t.dark) this.towerDown(t, true);
    }
  }

  /** A floodlight dies: flicker, sparks, dark. */
  private towerDown(t: Tower, now: boolean): void {
    if (t.dark || !t.on) return;
    t.on = false;
    t.flick = now ? 0.7 : 1.1;
    const ctx = this.host.ctx;
    this.toLocal(t.hx, t.hy, t.hz, _v);
    try {
      ctx.fx.sparks(_v, _v2.set(0, -1, 0), 2.4);
      ctx.fx.sparks(_v, _v2.set(0.4, 0.3, -0.2), 1.6);
    } catch {
      /* fx */
    }
    this.host.sound?.zap(_v);
    this.host.ctx.events.emit('arenaBroken', { id: `arena-${this.key}`, part: 'floodlight', position: _v.clone() });
  }

  private towerRestore(t: Tower): void {
    t.on = true;
    t.dark = false;
    t.flick = 0;
    t.lvl = 1;
    const b = this.props;
    if (!b) return;
    for (const id of t.inst) b.setVisibleAt(id, true);
    // D03 re-posed the segments before this; the head back at its rest place
    const kit = this.host.kit;
    if (t.handle?.segment && t.handle.segment(kit.mast.length, _seg)) {
      this.toArena(_seg.center.x, _seg.center.y, _seg.center.z, _v);
      t.hx = _v.x;
      t.hy = _v.y;
      t.hz = _v.z;
      b.setMatrixAt(t.inst[kit.mast.length], this.headMatrix(_m, _v, t.headYaw, null));
    }
    const segH = STADIUM.towerH / kit.mast.length;
    for (let i = 0; i < kit.mast.length; i++) b.setMatrixAt(t.inst[i], _m.makeTranslation(t.x, segH * (i + 0.5), t.z));
    this.refreshGlow();
  }

  private onTowerLand(p: THREE.Vector3, energy: number): void {
    const ctx = this.host.ctx;
    try {
      ctx.fx.sparks(p, _v2.set(0, 1, 0), 3);
      ctx.fx.dust(p, Math.min(4, 1 + energy * 0.05), 0xcfc2a5);
    } catch {
      /* fx */
    }
    this.panicAt(p, 60);
  }

  private registerBoard(): void {
    const D = this.host.ctx.damage;
    if (!D) return;
    const S = STADIUM;
    try {
      this.boardH = D.register({
        kind: 'structure', material: 'metal',
        center: this.toLocal(0, S.boardY, 0, new THREE.Vector3()),
        half: new THREE.Vector3(S.boardW / 2 + 0.6, S.boardH / 2 + 1, S.boardT / 2 + 0.6), yaw: this.yaw,
        hp: 700, owner: this, height: S.boardY,
        onHit: () => undefined,
        onDestroyed: () => this.dropBoard(-1),
        onRestore: () => this.restoreBoard(),
      });
    } catch (err) {
      reportError('[arenas] scoreboard register failed', err);
    }
    for (let k = 0; k < 4; k++) this.registerCable(k);
  }

  /** Cable k: a generous D01 box along it (bullets find it). */
  private registerCable(k: number): void {
    const D = this.host.ctx.damage;
    if (!D || this.cableH[k]) return;
    this.cableEnds(k, _v, _v2);
    const mx = (_v.x + _v2.x) / 2, my = (_v.y + _v2.y) / 2, mz = (_v.z + _v2.z) / 2;
    const dx = _v2.x - _v.x, dz = _v2.z - _v.z;
    const L = Math.sqrt(dx * dx + dz * dz);
    try {
      this.cableH[k] = D.register({
        kind: 'misc', material: 'metal',
        center: this.toLocal(mx, my, mz, new THREE.Vector3()),
        half: new THREE.Vector3(1.1, Math.abs(_v2.y - _v.y) / 2 + 2.5, L / 2), yaw: this.yaw + Math.atan2(dx, dz),
        hp: 45, owner: this, resist: { bullet: 1.6 },
        onHit: () => undefined,
        onDestroyed: () => this.cutCable(k),
        onRestore: () => undefined,
      });
    } catch (err) {
      reportError('[arenas] cable register failed', err);
    }
  }

  /** Board corner k (arena-local, from the board's live pose) and its tower head. */
  private cableEnds(k: number, a: THREE.Vector3, b: THREE.Vector3): void {
    const S = STADIUM;
    const sx = k === 0 || k === 3 ? 1 : -1, sz = k === 0 || k === 1 ? 1 : -1;
    a.set(sx * (S.boardW / 2 - 0.5), S.boardH / 2 + 0.6, sz * 0.6).applyQuaternion(this.boardQ).add(this.boardPos);
    const t = this.towers[k];
    if (t) b.set(t.hx, t.hy + 1.5, t.hz);
    else b.set(S.towers[k][0], S.towerH, S.towers[k][1]);
  }

  // ─────────────────────────────── the scoreboard drop ───────────────────────────────
  /** A cable snaps: the board swings on the others, then they go too. */
  cutCable(k: number): void {
    if (!this.cables[k] || this.board === 'down') return;
    this.cables[k] = false;
    const ctx = this.host.ctx;
    this.cableEnds(k, _v, _v2);
    this.toLocal(_v.x, _v.y, _v.z, _v3);
    try {
      ctx.fx.sparks(_v3, _v.set(0, -1, 0), 2.2);
    } catch {
      /* fx */
    }
    this.host.sound?.snap(_v3);
    this.props?.setVisibleAt(this.cableInst[k], false);
    // the whiplash makes its floodlight stutter
    const t = this.towers[k];
    if (t && t.on && t.flick <= 0) t.flick = -0.35;
    if (this.board === 'hung') {
      this.board = 'swing';
      this.boardT = 0;
      this.cutFirst = k;
      this.panic = Math.max(this.panic, 0.5);
    }
  }

  /** Every remaining cable goes (the board was destroyed, or the swing tore them). */
  dropBoard(first: number): void {
    if (this.board === 'down' || this.board === 'fall') return;
    if (first >= 0) this.cutCable(first);
    this.snapQueue.length = 0;
    for (let k = 0; k < 4; k++) if (this.cables[k]) this.snapQueue.push(k);
    this.snapT = 0;
    if (this.board === 'hung') {
      this.board = 'swing';
      this.boardT = 1.6;
      this.cutFirst = this.snapQueue[0] ?? 0;
    }
  }

  private restoreBoard(): void {
    this.board = 'hung';
    this.boardT = 0;
    this.cables.fill(true);
    this.cutFirst = -1;
    this.snapQueue.length = 0;
    this.blackout.length = 0;
    this.boardPos.set(0, STADIUM.boardY, 0);
    this.boardQ.identity();
    this.boardVel = 0;
    this.boardSpin = 0;
    this.boardFire = 0;
    for (let k = 0; k < 4; k++) {
      this.props?.setVisibleAt(this.cableInst[k], true);
      const h = this.cableH[k];
      if (h?.dead) {
        try {
          h.restore();
        } catch {
          /* gone */
        }
      }
    }
    for (const t of this.towers) if (!t.handle?.broken) this.towerRestore(t);
    this.poseBoard();
    this.scoreVersion = -1;
  }

  private updateBoard(dt: number): void {
    if (this.board === 'hung' || this.board === 'down') {
      this.updateBlackout(dt);
      return;
    }
    const S = STADIUM;
    this.boardT += dt;
    if (this.board === 'swing') {
      // the corner that lost its cable drops: a damped swing about the opposite top edge
      const k = this.cutFirst;
      const sx = k === 0 || k === 3 ? 1 : -1;
      const t = this.boardT;
      const ang = 0.62 * (1 - Math.exp(-2.4 * t) * Math.cos(6.5 * t));
      const twist = 0.14 * Math.sin(3.1 * t) * Math.exp(-0.6 * t);
      // rotate about the arena z axis through the far top edge (−sx · W/2, +H/2)
      _q.setFromAxisAngle(_v.set(0, 0, 1), -sx * ang);
      _q2.setFromAxisAngle(UP, twist);
      this.boardQ.copy(_q2).multiply(_q);
      const px = -sx * (S.boardW / 2), py = S.boardH / 2;
      _v.set(px, py, 0).applyQuaternion(this.boardQ);
      this.boardPos.set(px - _v.x, S.boardY + py - _v.y, -_v.z);
      // the others tear after a couple of swings
      if (t > 2.3 && !this.snapQueue.length) for (let q = 0; q < 4; q++) if (this.cables[q]) this.snapQueue.push(q);
      if (this.snapQueue.length) {
        this.snapT -= dt;
        if (this.snapT <= 0) {
          const q = this.snapQueue.shift()!;
          this.cutCable(q);
          this.snapT = 0.22;
          if (!this.snapQueue.length) {
            this.board = 'fall';
            this.boardT = 0;
            this.boardVel = 0;
            this.boardSpin = 0.9 * sx;
            this.host.sound?.groan(this.toLocal(0, S.boardY, 0, _v3));
          }
        }
      }
    } else if (this.board === 'fall') {
      this.boardVel += 9.81 * dt;
      this.boardPos.y -= this.boardVel * dt;
      _q.setFromAxisAngle(_v.set(0, 0, 1), -this.boardSpin * dt);
      this.boardQ.premultiply(_q);
      _q.setFromAxisAngle(_v.set(1, 0, 0), -0.7 * dt);
      this.boardQ.premultiply(_q);
      // lowest corner on the pitch → impact
      let low = Infinity;
      for (let c = 0; c < 4; c++) {
        _v.set((c & 1 ? 1 : -1) * S.boardW / 2, (c & 2 ? 1 : -1) * S.boardH / 2, 0).applyQuaternion(this.boardQ).add(this.boardPos);
        low = Math.min(low, _v.y);
      }
      if (low <= 0.2) this.boardImpact();
    }
    this.poseBoard();
    this.updateBlackout(dt);
  }

  private boardImpact(): void {
    const ctx = this.host.ctx;
    const S = STADIUM;
    this.board = 'down';
    // it lies face down, propped on its crown, a little askew
    _e.set(-1.42, (this.site.seed % 7) * 0.09 - 0.3, 0.06, 'YXZ');
    this.boardQ.setFromEuler(_e);
    this.boardPos.set(this.boardPos.x, 1.6, this.boardPos.z);
    this.poseBoard();
    const p = this.toLocal(this.boardPos.x, 1, this.boardPos.z, new THREE.Vector3());
    try {
      if (ctx.fx.blast) ctx.fx.blast({ position: p, radius: 28, fireball: 11, tier: 'huge', impulse: 20, source: 'arenas.scoreboard', sourceRef: this });
      else ctx.fx.explosion(p, 2.2);
      for (let k = 0; k < 10; k++) {
        const a = (k / 10) * Math.PI * 2;
        _v.set(p.x + Math.cos(a) * S.boardW * 0.4, p.y + 1, p.z + Math.sin(a) * S.boardH * 0.5);
        ctx.fx.sparks(_v, _v2.set(Math.cos(a) * 0.6, 1, Math.sin(a) * 0.6), 2.6);
      }
      ctx.fx.dust(p, 4, 0xbfb6a0);
      ctx.fx.fuelFire?.({ position: p, size: 9, duration: 90, onWater: false });
    } catch {
      /* fx */
    }
    this.boardFire = 90;
    this.match?.blast(this.boardPos.x, 1, this.boardPos.z, 24, 16);
    this.panicAt(p, 200);
    this.host.moment('📺 SCOREBOARD DOWN', 0.3, p);
    this.host.ctx.events.emit('arenaBroken', { id: `arena-${this.key}`, part: 'scoreboard', position: p });
    // the floodlights go one tower at a time
    this.blackout.length = 0;
    const order = [0, 1, 2, 3].sort(() => Math.random() - 0.5);
    for (const i of order) if (this.towers[i]?.on) this.blackout.push(i);
    this.blackoutT = 0.9;
    this.drawScreen();
  }

  private updateBlackout(dt: number): void {
    if (!this.blackout.length) return;
    this.blackoutT -= dt;
    if (this.blackoutT > 0) return;
    const i = this.blackout.shift()!;
    const t = this.towers[i];
    if (t) this.towerDown(t, false);
    this.blackoutT = 0.85 + Math.random() * 0.5;
  }

  /** Board + screen + cables from the board pose. */
  private poseBoard(): void {
    const b = this.props;
    if (!b || this.boardInst < 0) return;
    _m.compose(this.boardPos, this.boardQ, _v.set(1, 1, 1));
    b.setMatrixAt(this.boardInst, _m);
    if (this.screen) this.screen.matrix.copy(_m);
    for (let k = 0; k < 4; k++) {
      if (!this.cables[k]) continue;
      this.cableEnds(k, _v, _v2);
      const L = _v.distanceTo(_v2);
      _v3.addVectors(_v, _v2).multiplyScalar(0.5);
      _m2.lookAt(_v2, _v, UP);
      _q.setFromRotationMatrix(_m2);
      b.setMatrixAt(this.cableInst[k], _m.compose(_v3, _q, _v2.set(0.22, 0.22, L)));
    }
  }

  private drawScreen(): void {
    const cv = this.screenCanvas;
    const tex = this.screenTex;
    if (!cv || !tex) return;
    const g = cv.getContext('2d');
    if (!g) return;
    const W = cv.width, H = cv.height;
    if (this.board === 'down' || this.board === 'fall') {
      g.fillStyle = '#07080a';
      g.fillRect(0, 0, W, H);
      g.strokeStyle = 'rgba(200,220,255,0.35)';
      g.lineWidth = 2;
      for (let k = 0; k < 7; k++) {
        g.beginPath();
        g.moveTo(W * 0.5, H * 0.45);
        g.lineTo(W * (0.5 + Math.cos(k * 0.9) * 0.6), H * (0.45 + Math.sin(k * 0.9) * 0.8));
        g.stroke();
      }
      tex.needsUpdate = true;
      return;
    }
    const m = this.match;
    const [ka, kb] = this.teamColours();
    const hex = (c: number) => `#${c.toString(16).padStart(6, '0')}`;
    g.fillStyle = '#10131a';
    g.fillRect(0, 0, W, H);
    // scanline glow frame
    g.strokeStyle = '#2b3550';
    g.lineWidth = 6;
    g.strokeRect(3, 3, W - 6, H - 6);
    const flash = this.flashT > 0 && Math.floor(this.flashT * 4) % 2 === 0;
    if (flash) {
      g.fillStyle = this.lastGoalFlash === 0 ? hex(ka) : hex(kb);
      g.font = 'bold 96px sans-serif';
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.fillText('GOAL!', W / 2, H / 2 + 4);
      tex.needsUpdate = true;
      return;
    }
    const short = (s: string) => s.split(' ')[0].slice(0, 9).toUpperCase();
    g.textBaseline = 'middle';
    g.font = 'bold 34px sans-serif';
    g.textAlign = 'left';
    g.fillStyle = hex(ka);
    g.fillRect(18, 26, 10, 46);
    g.fillStyle = '#f4f2ee';
    g.fillText(short(this.teams[0]), 36, 50);
    g.textAlign = 'right';
    g.fillStyle = hex(kb);
    g.fillRect(W - 28, 26, 10, 46);
    g.fillStyle = '#f4f2ee';
    g.fillText(short(this.teams[1]), W - 36, 50);
    g.textAlign = 'center';
    g.font = 'bold 74px sans-serif';
    g.fillStyle = '#ffe39a';
    g.fillText(m ? `${m.score[0]} – ${m.score[1]}` : '0 – 0', W / 2, 112);
    g.font = 'bold 26px sans-serif';
    g.fillStyle = '#9ee0c8';
    const ph = m?.phase;
    g.fillText(ph === 'fulltime' ? 'FULL TIME' : ph === 'goal' ? 'GOAL' : `${m ? m.minute : 0}'`, W / 2, 158);
    tex.needsUpdate = true;
  }

  // ─────────────────────────────── crowd reactions ───────────────────────────────
  private onGoal(team: 0 | 1): void {
    this.cheer = 1;
    this.flashT = 3;
    this.lastGoalFlash = team;
    this.scoreVersion = -1;
    this.host.sound?.cheer(1, this.root.position);
  }

  /** Something terrible at a LOCAL point: the crowd panics and screams. */
  private panicAt(p: THREE.Vector3, r: number): void {
    const d = p.distanceTo(this.root.position);
    if (d > 220 + r) return;
    this.panic = Math.min(1, this.panic + 0.6);
    if (this.screamT <= 0) {
      this.screamT = 1.2;
      this.host.ctx.events.emit('npcStartled', { position: p.clone(), count: 400, scream: true, level: 1.6 });
      this.host.sound?.scream(p, 1);
    }
  }

  /** Throw up to `max` visible fans near an arena-local point as ragdolls (away from it). */
  private throwFans(x: number, y: number, z: number, r: number, speed: number, max: number): number {
    const cr = this.crowd;
    const R = this.host.ctx.ragdolls;
    if (!cr || !R) return 0;
    let n = 0;
    const list = FAN_SCRATCH;
    list.length = 0;
    cr.near(x, y, z, r, (i, d) => {
      if (list.length < 600) list.push(i, d);
    });
    // nearest first (pairs)
    const idx: number[] = IDX_SCRATCH;
    idx.length = 0;
    for (let k = 0; k < list.length; k += 2) idx.push(k);
    idx.sort((a, b) => list[a + 1] - list[b + 1]);
    for (const k of idx) {
      if (n >= max) break;
      const i = list[k], d = list[k + 1];
      if (!this.host.takeRagdoll()) break;
      cr.fanPos(i, _v);
      const dx = _v.x - x, dy = _v.y - y, dz = _v.z - z;
      const L = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
      const k2 = (0.35 + 0.65 * Math.max(0, 1 - d / r)) * speed;
      const c = Math.cos(this.yaw), s = Math.sin(this.yaw);
      const vx = (dx / L) * k2, vz = (dz / L) * k2;
      this.toLocal(_v.x, _v.y, _v.z, _v2);
      let id = -1;
      try {
        id = R.launch({
          look: 'random',
          seed: (this.site.seed * 31 + i) | 0,
          from: { x: _v2.x, y: _v2.y - 0.45, z: _v2.z, yaw: Math.atan2(-_v.x, -_v.z) + this.yaw, clip: 'sit', t: 0 },
          velocity: { x: vx * c + vz * s, y: Math.max(2, (dy / L) * k2 + 3 + Math.random() * 3), z: -vx * s + vz * c },
          spin: { x: (Math.random() - 0.5) * 6, y: (Math.random() - 0.5) * 3, z: (Math.random() - 0.5) * 6 },
          source: 'blast',
          owner: { kind: 'none', lieTime: 30 + Math.random() * 30 },
        });
      } catch {
        id = -1;
      }
      cr.hide(i);
      if (id >= 0) {
        this.host.noteRagdoll(id);
        this.launched++;
      }
      n++;
    }
    return n;
  }

  private onStandFall(s: number, segs: number[]): void {
    const cr = this.crowd;
    for (const i of segs) {
      const row = s * NSEC + i;
      if (this.spill.has(row)) continue;
      this.spill.set(row, 2.4);
      this.spilled++;
      // a dozen fans fly off as it tips; the rest ride it down and are gone when it lands
      if (cr) {
        standSection(s, i, _sec);
        const cx = _sec.fx + Math.sin(_sec.yaw) * 20, cz = _sec.fz + Math.cos(_sec.yaw) * 20;
        this.throwFans(cx - Math.sin(_sec.yaw) * 30, 4, cz - Math.cos(_sec.yaw) * 30, 60, 9, Math.min(14, ARENAS.ragPerHit));
      }
    }
    standSection(s, segs[0] ?? 0, _sec);
    const p = this.toLocal(_sec.fx, 12, _sec.fz, new THREE.Vector3());
    this.host.ctx.events.emit('arenaBroken', { id: `arena-${this.key}`, part: 'stand', position: p });
    this.panicAt(p, 100);
    this.match?.threat(_sec.fx, _sec.fz, 70);
    this.host.moment('🏟️ THE STAND IS GOING', 0.4, p);
  }

  private onStandLand(p: THREE.Vector3, energy: number): void {
    try {
      this.host.ctx.fx.dust(p, Math.min(5, 1.5 + energy * 0.02), 0xcfc2a5);
    } catch {
      /* fx */
    }
  }

  private onStandRestore(s: number): void {
    const cr = this.crowd;
    for (let i = 0; i < NSEC; i++) {
      const row = s * NSEC + i;
      this.spill.delete(row);
      // D03 re-posed every segment (write) before this; make sure the instance + fans are back at rest
      standSection(s, i, _sec);
      _m.compose(_v.set(_sec.fx, 0, _sec.fz), _q.setFromAxisAngle(UP, _sec.yaw), _v2.set(_sec.w, 1, 1));
      this.stands?.setMatrixAt(row, _m);
      cr?.setSection(row, _m.identity());
    }
    if (this.stands) this.stands.instanceMatrix.needsUpdate = true;
  }

  // ─────────────────────────────── commands ───────────────────────────────
  /** The floodlights flicker out one tower at a time. */
  blackoutNow(): void {
    this.blackout.length = 0;
    for (const t of this.towers) if (t.on) this.blackout.push(t.i);
    this.blackoutT = 0.2;
  }

  startWave(): void {
    this.waveOn = (Math.PI * 2) / Math.max(0.2, ARENAS.waveSpeed) + 1.5;
    this.waveHead = Math.random() * Math.PI * 2;
    this.waveT = ARENAS.waveEvery;
    this.host.sound?.cheer(0.5, this.root.position);
  }

  forceGoal(): string {
    const m = this.match;
    if (!m) return 'error: the match has not started yet';
    m.score[0]++;
    m.version++;
    this.onGoal(0);
    this.host.sound?.whistle('goal', this.root.position);
    return `⚽ GOAL for ${this.teams[0]}: ${m.score[0]}–${m.score[1]}`;
  }

  // ─────────────────────────────── Arena API ───────────────────────────────
  /** Crowd mood for the sound bed (0..1). */
  get panicLevel(): number {
    return this.panic;
  }
  get cheerLevel(): number {
    return Math.max(this.cheer, this.waveOn > 0 ? 0.35 : 0);
  }

  onHit(pos: THREE.Vector3, radius: number, impulse: number, kind: string): void {
    if (this.hidden || !this.crowd) return;
    const a = this.toArena(pos.x, pos.y, pos.z, _v3);
    const S = STADIUM;
    const X = S.frontX + S.depth + radius, Z = S.frontZ + S.depth + radius;
    if (Math.abs(a.x) > X || Math.abs(a.z) > Z || a.y > 60 + radius) return;
    const ax = a.x, ay = a.y, az = a.z;
    const big = kind === 'explosion' || kind === 'impact' || kind === 'crush';
    if (big) {
      const r = Math.max(6, radius * 1.1);
      this.throwFans(ax, ay, az, r, Math.min(32, 8 + impulse * 0.5), ARENAS.ragPerHit);
      this.match?.blast(ax, ay, az, Math.max(5, radius * 0.9), Math.min(26, 6 + impulse * 0.4));
      this.panicAt(pos, radius);
    } else if (kind === 'bullet' && Math.abs(ax) < S.frontX + S.depth && Math.abs(az) < S.frontZ + S.depth) {
      this.panic = Math.min(1, this.panic + 0.08);
    }
    // a blast near the board shakes the cables loose
    if (big && this.board === 'hung') {
      const dy = ay - S.boardY;
      if (ax * ax + az * az + dy * dy < (radius + 18) * (radius + 18)) this.dropBoard(-1);
    }
  }

  state(): string {
    const m = this.match;
    if (!m) return 'building';
    const sc = `${m.score[0]}–${m.score[1]}`;
    const extra = this.board === 'down' ? ' · scoreboard down' : '';
    const st = this.brokenSections();
    const fans = this.crowd ? `${this.crowd.count - this.crowd.hidden} fans` : '';
    return `match ${sc} · ${m.phase === 'fulltime' ? 'full time' : `${m.minute}'`} · ${fans}${st ? ` · ${st} sections down` : ''}${extra}`;
  }

  private brokenSections(): number {
    let n = 0;
    for (let s = 0; s < 4; s++) {
      const h = this.standHandles[s];
      if (!h?.broken) continue;
      for (let i = 0; i < NSEC; i++) if (!h.alive(i)) n++;
    }
    return n;
  }

  aim(part: string): { x: number; y: number; z: number; name: string } | null {
    const o = this.host.ctx.origin.offset;
    const abs = (x: number, y: number, z: number, name: string) => {
      this.toLocal(x, y, z, _v);
      return { x: _v.x + o.x, y: _v.y, z: _v.z + o.z, name };
    };
    if (part === 'scoreboard') return abs(this.boardPos.x, this.boardPos.y, this.boardPos.z, `${this.name} scoreboard`);
    if (part === 'stand' || part === 'grandstand') return abs(0, 16, STADIUM.frontZ + 18, `${this.name} north stand`);
    if (part === 'floodlight' || part === 'tower') {
      const t = this.towers.find((x) => x.on) ?? this.towers[0];
      return t ? abs(t.x, STADIUM.towerH * 0.6, t.z, `${this.name} floodlight`) : null;
    }
    return abs(0, 0, 0, `${this.name} pitch`);
  }

  restore(): void {
    this.crowd?.showAll();
    this.crowd?.flush();
    this.spill.clear();
    this.panic = 0;
    this.match?.reset();
    if (this.board !== 'hung') {
      const h = this.boardH;
      if (h?.dead) {
        try {
          h.restore();
        } catch {
          /* gone */
        }
      }
      this.restoreBoard();
    }
    for (const t of this.towers) if (!t.on && !t.handle?.broken) this.towerRestore(t);
  }

  setHidden(on: boolean): void {
    this.hidden = on;
    this.root.visible = !on;
    this.match?.setVisible(!on);
    if (on) this.dropPhysics();
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  update(dt: number): void {
    if (this.disposed || !this.crowd) return;
    const host = this.host;
    const f = host.focus;
    const dx = f.x - this.root.position.x, dz = f.z - this.root.position.z;
    this.dist = Math.sqrt(dx * dx + dz * dz);
    if (this.hidden) return;
    // physics near
    const R = ARENAS.physRadius + 220;
    if (!this.physOn && this.dist < R) this.buildPhysics();
    else if (this.physOn && this.dist > R + ARENAS.physHysteresis) this.dropPhysics();
    // crowd mood
    const U = this.crowd.uniforms;
    this.waveT -= dt;
    if (this.waveT <= 0 && this.waveOn <= 0 && this.panic < 0.2) {
      this.waveOn = (Math.PI * 2) / Math.max(0.2, ARENAS.waveSpeed) + 1.5;
      this.waveHead = Math.random() * Math.PI * 2;
      this.waveT = ARENAS.waveEvery;
      if (this.dist < 900) host.sound?.cheer(0.45, this.root.position);
    }
    if (this.waveOn > 0) {
      this.waveOn -= dt;
      this.waveHead += ARENAS.waveSpeed * dt;
      U.uWave.value.set(this.waveHead % (Math.PI * 2), Math.min(1, this.waveOn * 0.8) * (1 - this.panic));
    } else U.uWave.value.y = 0;
    this.cheer = Math.max(0, this.cheer - dt * 0.12);
    this.panic = Math.max(0, this.panic - dt * 0.05);
    this.screamT -= dt;
    U.uCheer.value = this.cheer;
    U.uPanic.value = this.panic;
    // spilling sections: their remaining fans are gone once the fall is under way
    if (this.spill.size) {
      for (const [row, t] of this.spill) {
        const n = t - dt;
        if (n <= 0 && t > 0) this.crowd.hideRow(row);
        this.spill.set(row, n);
      }
    }
    // a plane coming in low at the stadium: the players scatter, the crowd gasps
    const pl = host.ctx.planes;
    if (pl?.active && this.match) {
      const ps = pl.state;
      const a = this.toArena(ps.position.x, ps.position.y, ps.position.z, _v);
      const d2 = a.x * a.x + a.z * a.z;
      if (d2 < 700 * 700 && ps.altitudeAgl < 160) {
        // where it will be in ~3 s
        const c = Math.cos(this.yaw), s = Math.sin(this.yaw);
        const vx = ps.velocity.x * c - ps.velocity.z * s, vz = ps.velocity.x * s + ps.velocity.z * c;
        const px = a.x + vx * 3, pz = a.z + vz * 3;
        if (px * px + pz * pz < 160 * 160) {
          this.match.threat(px, pz, 80);
          this.panic = Math.min(1, this.panic + dt * 0.6);
        }
      }
    }
    // the match (the player's controllable bowls players over)
    if (this.match) {
      const a = this.toArena(f.x, f.y, f.z, _v);
      const v = host.focusVel;
      const c = Math.cos(this.yaw), s = Math.sin(this.yaw);
      const near = this.dist < 700;
      const body = near && ARENAS.ballBodyRadius > 0 && host.ctx.quality.level !== 'low' && this.dist < ARENAS.ballBodyRadius;
      if (body !== this.match.ballBody) this.match.setBallBody(body);
      this.match.update(this.dist < 2500 ? dt : dt * 0.5, near, a.x, a.z, a.y, v.x * c - v.z * s, v.x * s + v.z * c);
      const b = this.match.ball;
      const sp = Math.sqrt(b.vx * b.vx + b.vz * b.vz);
      if (sp > 0.05) this.ballQ.premultiply(_q.setFromAxisAngle(_v2.set(b.vz / sp, 0, -b.vx / sp), (sp * dt) / 0.25));
      this.props?.setMatrixAt(this.ballInst, _m.compose(_v.set(b.x, b.y + 0.14, b.z), this.ballQ, _v3.set(0.25, 0.25, 0.25)));
    }
    // floodlights
    let sum = 0;
    for (const t of this.towers) {
      if (t.flick > 0) {
        t.flick -= dt;
        t.lvl = Math.random() < 0.45 ? 0.05 : 0.7 + Math.random() * 0.4;
        if (t.flick <= 0) {
          t.lvl = 0;
          t.dark = true;
        }
      } else if (t.flick < 0) {
        // stutter (whiplash): back on afterwards
        t.flick = Math.min(0, t.flick + dt);
        t.lvl = Math.random() < 0.5 ? 0.15 : 1;
        if (t.flick >= 0) t.lvl = 1;
      } else t.lvl = t.on ? 1 : 0;
      sum += t.lvl;
      if (Math.abs(t.shown - t.lvl) > 0.02) {
        t.shown = t.lvl;
        this.props?.setColorAt(t.inst[t.inst.length - 1], _c.setScalar(0.12 + 0.88 * t.lvl));
      }
    }
    const fireGlow = this.boardFire > 0 ? 0.18 : 0;
    this.boardFire = Math.max(0, this.boardFire - dt);
    this.flood.value = Math.max(fireGlow, (sum / 4) * ARENAS.flood);
    this.refreshGlow();
    this.updateBoard(dt);
    // scoreboard text
    this.flashT = Math.max(0, this.flashT - dt);
    this.screenT -= dt;
    const ver = (this.match?.version ?? 0) + (this.flashT > 0 ? 1000 + Math.floor(this.flashT * 4) : 0);
    if (this.screenT <= 0 && ver !== this.scoreVersion && this.board !== 'down' && this.dist < 2500) {
      this.scoreVersion = ver;
      this.screenT = 0.25;
      this.drawScreen();
    }
    this.crowd.flush();
    // the crowd is sub-pixel beyond ~1.8 km
    this.crowd.mesh.visible = this.dist < 1800;
    if (this.glow) this.glow.visible = true;
  }

  private refreshGlow(): void {
    const g = this.glowGeo;
    if (!g) return;
    const aG = g.getAttribute('aG') as THREE.InstancedBufferAttribute;
    const lvl = g.getAttribute('aLvl') as THREE.InstancedBufferAttribute;
    for (let k = 0; k < this.towers.length; k++) {
      const t = this.towers[k];
      aG.setXYZW(k, t.hx, t.hy, t.hz, 9);
      lvl.setX(k, 2.4 * t.lvl);
      lvl.setX(k + 4, 0.5 * t.lvl);
    }
    aG.needsUpdate = true;
    lvl.needsUpdate = true;
  }

  // ─────────────────────────────── physics ───────────────────────────────
  private buildPhysics(): void {
    if (this.physJob || this.physOn) return;
    this.physOn = true;
    this.physJob = true;
    const job = this.physicsJob();
    this.host.ctx.tasks.enqueue(`arenas.phys.${this.key}`, () => {
      if (this.disposed || !this.physOn) {
        this.physJob = false;
        return true;
      }
      const r = job.next();
      if (r.done) this.physJob = false;
      return !!r.done;
    });
  }

  private *physicsJob(): Generator<void, void, void> {
    const ctx = this.host.ctx;
    const w = ctx.physics?.world;
    if (!w) return;
    const S = STADIUM;
    let n = 0;
    const box = (x: number, y: number, z: number, yaw: number, hx: number, hy: number, hz: number, kind: 'building' | 'ground', mat: 'concrete' | 'grass' | 'metal'): RAPIER_T.Collider | null => {
      this.toLocal(x, y, z, _v);
      _q.setFromAxisAngle(UP, this.yaw + yaw);
      try {
        const c = w.createCollider(RAPIER.ColliderDesc.cuboid(hx, hy, hz).setTranslation(_v.x, _v.y, _v.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setFriction(0.8).setCollisionGroups(groups(G.WORLD, G.ALL)));
        ctx.physics.tag(c, { kind, material: mat });
        this.cols.push(c);
        return c;
      } catch {
        return null;
      }
    };
    // floor: the pitch + apron (grass) inside the bowl, the plaza ring (concrete)
    const X = S.frontX + S.depth, Z = S.frontZ + S.depth, P = S.plaza;
    box(0, -0.5, 0, 0, X, 0.5, Z, 'ground', 'grass');
    box(0, -0.5, (Z + P) / 2, 0, P, 0.5, (P - Z) / 2, 'ground', 'concrete');
    box(0, -0.5, -(Z + P) / 2, 0, P, 0.5, (P - Z) / 2, 'ground', 'concrete');
    box((X + P) / 2, -0.5, 0, 0, (P - X) / 2, 0.5, Z, 'ground', 'concrete');
    box(-(X + P) / 2, -0.5, 0, 0, (P - X) / 2, 0.5, Z, 'ground', 'concrete');
    yield;
    // stand sections (bound to their D03 segments)
    for (let s = 0; s < 4; s++) {
      const h = this.standHandles[s];
      const defs = this.standDefs[s];
      for (let i = 0; i < NSEC; i++) {
        standSection(s, i, _sec);
        const cx = _sec.fx + Math.sin(_sec.yaw) * BOX_HZ, cz = _sec.fz + Math.cos(_sec.yaw) * BOX_HZ;
        const c = box(cx, BOX_HY, cz, _sec.yaw, _sec.w / 2, BOX_HY, BOX_HZ, 'building', 'concrete');
        if (c) {
          const def = defs[i];
          if (def?.colliders) def.colliders.length = 0;
          try {
            h?.bindColliders?.(i, [c.handle]);
          } catch {
            /* collapse gone */
          }
        }
        if (++n % 24 === 0) yield;
      }
    }
    // corner fans: two boxes each
    const corners: [number, number, number][] = [[S.frontX, S.frontZ, 0], [S.frontX, -S.frontZ, Math.PI / 2], [-S.frontX, -S.frontZ, Math.PI], [-S.frontX, S.frontZ, Math.PI * 1.5]];
    for (const [cx, cz, a0] of corners) {
      for (const f of [0.25, 0.75]) {
        const a = a0 + (Math.PI / 2) * f;
        box(cx + Math.sin(a) * 22, BOX_HY, cz + Math.cos(a) * 22, a, 9, BOX_HY, 18, 'building', 'concrete');
      }
    }
    yield;
    // floodlight masts (bound to their D03 column segments)
    const kit = this.host.kit;
    const segH = S.towerH / kit.mast.length;
    for (const t of this.towers) {
      for (let i = 0; i < kit.mast.length; i++) {
        const c = box(t.x, segH * (i + 0.5), t.z, 0, 1.3, segH / 2, 1.3, 'building', 'metal');
        if (c && t.handle) {
          try {
            t.handle.bindColliders?.(i, [c.handle]);
          } catch {
            /* collapse gone */
          }
        }
      }
    }
  }

  private dropPhysics(): void {
    if (!this.physOn) return;
    this.physOn = false;
    const ph = this.host.ctx.physics;
    for (const c of this.cols) {
      try {
        ph.removeCollider(c);
      } catch {
        /* world gone */
      }
    }
    this.cols.length = 0;
    // D03 keeps the handle arrays: empty them (stale handles of a later visit are never toggled)
    for (const defs of this.standDefs) for (const d of defs) if (d.colliders) d.colliders.length = 0;
    this.match?.setBallBody(false);
  }

  stats(): Record<string, number | string | boolean> {
    return {
      fans: this.crowd?.count ?? 0,
      hidden: this.crowd?.hidden ?? 0,
      launched: this.launched,
      sectionsDown: this.brokenSections(),
      towersLit: this.towers.filter((t) => t.on).length,
      board: this.board,
      colliders: this.cols.length,
      score: this.match ? `${this.match.score[0]}-${this.match.score[1]}` : '',
      minute: this.match?.minute ?? 0,
      dist: Math.round(this.dist),
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.dropPhysics();
    this.host.ctx.tasks.cancel(`arenas.phys.${this.key}`);
    for (const h of this.standHandles) {
      try {
        h?.unregister();
      } catch {
        /* gone */
      }
    }
    for (const t of this.towers) {
      try {
        t.handle?.unregister();
      } catch {
        /* gone */
      }
      t.handle = null;
    }
    for (const h of [this.boardH, ...this.cableH]) {
      try {
        h?.unregister();
      } catch {
        /* gone */
      }
    }
    this.match?.dispose();
    this.match = null;
    this.crowd?.dispose();
    this.crowd = null;
    this.bowl?.geometry.dispose();
    this.props?.dispose();
    this.glowGeo?.dispose();
    this.screen?.geometry.dispose();
    (this.screen?.material as THREE.Material | undefined)?.dispose();
    this.screenTex?.dispose();
    this.bowlMat?.dispose();
    this.standMat?.dispose();
    this.propsMat?.dispose();
    this.root.removeFromParent();
  }
}

const FAN_SCRATCH: number[] = [];
const IDX_SCRATCH: number[] = [];
