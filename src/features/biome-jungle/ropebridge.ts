import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import { registerDeck } from '../../terrain/decks';
import { sagRatio, type RopeBridgeSite } from '../../terrain/gen/jungleSites';
import { violetMaterials } from '../biome-violet/structures/kit';
import { bridgeInstanceCount, RopeBridge, type RopeLook } from '../biome-violet/structures/rope';
import type { DamageHit, DestructibleHandle } from '../damage/types';
import { CFG } from './config';
import type { SiteStructure } from './streamer';

/**
 * B06-rope · A JUNGLE ROPE BRIDGE across a ravine (60–220 m, 9–60 m of air): two hemp foot ropes with weathered planks
 * lashed across (a few missing), a hand rope on thin hangers at every node, a timber gate at each end (two posts, a
 * lintel with a sign, guy ropes to stakes, a few landing planks) and paper lanterns swinging under the hand ropes
 * (gold at night). The verlet core is the violet walkway's RopeBridge (structures/rope.ts) with the B06 options:
 * per-segment deck colliders, tethers (no stretch on a long span), the ravine's ground profile under both ropes (cut
 * halves drape over the lip and slap against the walls, dust + splinters).
 *  - Drive across (≤ ~40 km/h is calm): the deck sags into a V under the car; faster, planks pop off under the wheels;
 *    a truck over `maxLoad` frays the ropes until they snap.
 *  - Shoot a rope (any hitscan near it, or a hit on the deck / hand-rope colliders): that side lets go and the deck
 *    flips; both ropes = the halves swing down into the ravine, planks rain, slow-mo when you are on it.
 *  - Blast the gate posts at one end: the whole span drops from that side and hangs down the far wall.
 * Draws: 1 InstancedMesh (planks, ropes, hangers, gates: unit boxes) + 1 lantern InstancedMesh. Both top-level at anchor
 * A (core shifts them); nodes are LOCAL and shifted with `shift()`.
 */

const JUNGLE_LOOK: RopeLook = {
  plank: 0x9c7448,
  plank2: 0x7a5636,
  rope: 0xcbb68a,
  post: 0xb9a57a,
  planksPerSeg: 8,
  plankFill: 0.72,
  gaps: 0.04,
  postH: 1.15,
  postEvery: 1,
  postW: 0.035,
  ropeW: 0.12,
  railW: 0.08,
};

const POST_C = 0x5b3f27;
const LINTEL_C = 0x6e4c2f;
const SIGN_C = 0x9a7a4c;
const STAKE_C = 0x4a3420;
/** Static instances per end: 2 posts, lintel, sign, 2 guy ropes, 2 stakes, 6 landing planks. */
const STATIC_PER_END = 14;
const GATE_H = 4.6;
const LINTEL_Y = 4.3;
const LANDING = 6;

const _m = new THREE.Matrix4();
const _x = new THREE.Vector3();
const _y = new THREE.Vector3();
const _z = new THREE.Vector3();
const _s = new THREE.Vector3();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _c = new THREE.Color();
const UP = new THREE.Vector3(0, 1, 0);
const ZERO = new THREE.Matrix4().makeScale(0, 0, 0);

/** _m = a box from a to b (relative coordinates), w wide (horizontal side), t thick. */
function beamM(ax: number, ay: number, az: number, bx: number, by: number, bz: number, w: number, t: number): THREE.Matrix4 {
  _z.set(bx - ax, by - ay, bz - az);
  const L = _z.length();
  if (L < 1e-6) return _m.makeScale(0, 0, 0);
  _z.multiplyScalar(1 / L);
  _x.crossVectors(UP, _z);
  if (_x.lengthSq() < 1e-6) _x.set(1, 0, 0);
  _x.normalize();
  _y.crossVectors(_z, _x).normalize();
  return _m.makeBasis(_x, _y, _z).scale(_s.set(w, t, L)).setPosition((ax + bx) * 0.5, (ay + by) * 0.5, (az + bz) * 0.5);
}

function hashKey(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

export class JungleBridge implements SiteStructure {
  readonly kind = 'ropebridge';
  readonly key: string;
  readonly name = 'Rope bridge';
  readonly ax: number;
  readonly az: number;
  bridge: RopeBridge | null = null;
  private mesh: THREE.InstancedMesh | null = null;
  private lanterns: THREE.InstancedMesh | null = null;
  private lanternNode: number[] = [];
  private lanternSide: number[] = [];
  private cols: RAPIER_T.Collider[] = [];
  private endCols: RAPIER_T.Collider[][] = [[], []];
  private handle: DestructibleHandle | null = null;
  private endHandles: (DestructibleHandle | null)[] = [null, null];
  private offDeck: (() => void) | null = null;
  private hidden = false;
  /** LOCAL deck-end centres and the unit axis A → B. */
  private A = new THREE.Vector3();
  private B = new THREE.Vector3();
  private ux = 0;
  private uz = 1;
  private span = 0;
  private staticI0 = 0;
  readonly endDown = [false, false];
  private dt = 1 / 60;
  private slapT = 0;
  private popT = 0;
  private slowT = 0;
  private wasBroken = false;
  /** The player is on the deck (last touch). */
  onDeck = false;
  private nearPlayer = false;
  stats = { cuts: 0, slaps: 0, pops: 0, ends: 0 };

  constructor(
    private ctx: GameContext,
    readonly site: RopeBridgeSite,
  ) {
    this.key = `ropebridge.${site.key}`;
    this.ax = site.x;
    this.az = site.z;
  }

  private ground(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : NaN;
    } catch {
      return NaN;
    }
  }

  *build(): Generator<void, boolean, void> {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const S = this.site;
    const B = CFG.bridge;
    const ax = S.ax - o.x;
    const az = S.az - o.z;
    const bx = S.bx - o.x;
    const bz = S.bz - o.z;
    const gA = this.ground(ax, az);
    const gB = this.ground(bx, bz);
    if (!Number.isFinite(gA) || !Number.isFinite(gB)) return false;
    // a highway through a gate: no bridge (the main thread knows the streamed roads near the player)
    const H = ctx.highways;
    if (H) {
      for (let k = 0; k <= 4; k++) {
        const t = k / 4;
        if (H.isOnHighway(ax + (bx - ax) * t, az + (bz - az) * t) && (k === 0 || k === 4)) return false;
      }
    }
    this.A.set(ax, gA + 0.12, az);
    this.B.set(bx, gB + 0.12, bz);
    const dx = bx - ax;
    const dz = bz - az;
    const span = Math.sqrt(dx * dx + dz * dz);
    if (span < 20) return false;
    this.span = span;
    this.ux = dx / span;
    this.uz = dz / span;
    const sx = -this.uz;
    const sz = this.ux;
    const hw = S.width / 2;
    yield;
    // ── the ravine under both ropes (verlet floor) ──
    const step = 2;
    const s0 = -14;
    const cnt = Math.ceil((span + 28) / step) + 1;
    const hL = new Float32Array(cnt);
    const hR = new Float32Array(cnt);
    for (let k = 0; k < cnt; k++) {
      const s = s0 + k * step;
      const x = ax + this.ux * s;
      const z = az + this.uz * s;
      const l = this.ground(x - sx * hw, z - sz * hw);
      const r = this.ground(x + sx * hw, z + sz * hw);
      hL[k] = Number.isFinite(l) ? l : -1e4;
      hR[k] = Number.isFinite(r) ? r : -1e4;
      if (k % 40 === 39) yield;
    }
    // ── the rope bridge ──
    const N = Math.max(B.minSeg, Math.min(B.maxSeg, Math.round(span / B.segLen)));
    const low = ctx.quality.level === 'low';
    const look: RopeLook = { ...JUNGLE_LOOK, planksPerSeg: low ? Math.max(3, Math.round(B.planksPerSeg / 2)) : B.planksPerSeg, gaps: B.gaps };
    const aL = this.A.clone().add(_v.set(-sx * hw, 0, -sz * hw));
    const aR = this.A.clone().add(_v.set(sx * hw, 0, sz * hw));
    const bL = this.B.clone().add(_v.set(-sx * hw, 0, -sz * hw));
    const bR = this.B.clone().add(_v.set(sx * hw, 0, sz * hw));
    const br = new RopeBridge(ctx, {
      aL,
      aR,
      bL,
      bR,
      segments: N,
      slack: B.slack,
      ropeHp: B.ropeHp,
      plankBlast: B.plankBlast,
      look,
      iterations: B.iterations,
      tethers: true,
      floor: { ox: ax, oz: az, ux: this.ux, uz: this.uz, s0, step, h: [hL, hR] },
      colStride: 1,
      nodeMass: B.nodeMass,
      tagData: { jungleBridge: true },
      seed: hashKey(this.key),
    });
    this.bridge = br;
    const handles = br.buildColliders();
    yield;
    // ── one InstancedMesh: the bridge's range, then the two gates (static) ──
    const M = violetMaterials(ctx);
    const nDyn = bridgeInstanceCount(N, look);
    const mesh = new THREE.InstancedMesh(M.unitBox, M.glow, nDyn + 2 * STATIC_PER_END);
    mesh.name = 'jungle.ropebridge';
    mesh.castShadow = ctx.quality.current.shadows;
    mesh.receiveShadow = true;
    mesh.userData.owner = 'jungle';
    mesh.position.copy(this.A);
    // nodes move: a fixed generous bound (halves hang down to the floor) instead of a per-frame recompute
    mesh.boundingSphere = new THREE.Sphere(new THREE.Vector3(dx * 0.5, (this.B.y - this.A.y) * 0.5 - span * 0.2, dz * 0.5), span * 0.8 + 14);
    ctx.engine.scene.add(mesh);
    this.mesh = mesh;
    br.bindMesh(mesh, 0);
    this.staticI0 = nDyn;
    for (let k = 0; k < 2 * STATIC_PER_END; k++) mesh.setColorAt(nDyn + k, _c.set(POST_C));
    this.writeStatic();
    yield;
    // ── lanterns: under the hand ropes every k hangers (alternating sides) + one on each gate post ──
    const every = Math.max(2, B.lanternEvery | 0);
    for (let i = every; i < N; i += every) {
      this.lanternNode.push(i);
      this.lanternSide.push((i / every) % 2);
    }
    const nl = this.lanternNode.length + 4;
    const lan = new THREE.InstancedMesh(M.pod, M.glow, nl);
    lan.name = 'jungle.ropebridge.lanterns';
    lan.userData.owner = 'jungle';
    lan.position.copy(this.A);
    lan.boundingSphere = mesh.boundingSphere.clone();
    for (let k = 0; k < nl; k++) lan.setColorAt(k, _c.setRGB(1, 0.86, 0.6));
    ctx.engine.scene.add(lan);
    this.lanterns = lan;
    this.writeLanterns(true);
    // ── gate posts: colliders (a crash stops at them), destructible per end ──
    const w = ctx.physics.world;
    for (let end = 0; end < 2; end++) {
      const P = end ? this.B : this.A;
      for (let sd = -1; sd <= 1; sd += 2) {
        const px = P.x + sx * sd * (hw + 0.35);
        const pz = P.z + sz * sd * (hw + 0.35);
        const c = w.createCollider(RAPIER.ColliderDesc.cuboid(0.2, GATE_H * 0.5 + 0.45, 0.2).setTranslation(px, P.y + GATE_H * 0.5 - 0.45, pz).setCollisionGroups(groups(G.WORLD)));
        ctx.physics.tag(c, { kind: 'building', material: 'wood', data: { jungleBridge: true } });
        this.cols.push(c);
        this.endCols[end].push(c);
      }
    }
    // ── D01: the span (ropes / planks) and each gate ──
    const sag = br.sagEstimate();
    const yaw = Math.atan2(this.ux, this.uz);
    _w.set((ax + bx) * 0.5, (this.A.y + this.B.y) * 0.5 - sag * 0.5, (az + bz) * 0.5);
    this.handle =
      ctx.damage?.register({
        kind: 'structure',
        material: 'wood',
        center: _w,
        half: new THREE.Vector3(hw + 0.8, sag * 0.5 + 2.4, span * 0.5 + 0.5),
        yaw,
        hp: Infinity,
        colliders: handles,
        noTarget: true,
        onHit: (_h, hit) => this.onHit(hit),
      }) ?? null;
    for (let end = 0; end < 2; end++) {
      const P = end ? this.B : this.A;
      _w.set(P.x, P.y + 2.2, P.z);
      const e = end as 0 | 1;
      this.endHandles[end] =
        ctx.damage?.register({
          kind: 'structure',
          material: 'wood',
          center: _w,
          half: new THREE.Vector3(hw + 0.9, 2.5, 0.7),
          yaw,
          hp: 220,
          colliders: this.endCols[end].map((c) => c.handle),
          noTarget: true,
          onHit: () => undefined,
          onDestroyed: () => this.dropEnd(e),
        }) ?? null;
    }
    br.onCut = (x, y, z) => this.onCut(x, y, z);
    br.onSlap = (x, y, z, v) => this.onSlap(x, y, z, v);
    this.offDeck = registerDeck((x, z, maxY) => (this.hidden || !this.bridge ? -Infinity : this.bridge.deckAt(x, z, maxY)));
    this.applyHidden();
    return true;
  }

  // ─────────────────────────────── static gates ───────────────────────────────

  /** The two timber gates (posts, lintel, sign, guy ropes, stakes, landing planks), relative to the mesh (= A). */
  private writeStatic(): void {
    const mesh = this.mesh;
    if (!mesh) return;
    const hw = this.site.width / 2;
    const sx = -this.uz;
    const sz = this.ux;
    const o = mesh.position;
    let k = this.staticI0;
    for (let end = 0; end < 2; end++) {
      const P = end ? this.B : this.A;
      // land side: away from the span
      const lx = end ? this.ux : -this.ux;
      const lz = end ? this.uz : -this.uz;
      const down = this.endDown[end];
      const px = P.x - o.x;
      const py = P.y - o.y;
      const pz = P.z - o.z;
      const tops: number[] = [];
      for (let sd = -1; sd <= 1; sd += 2) {
        const qx = px + sx * sd * (hw + 0.35);
        const qz = pz + sz * sd * (hw + 0.35);
        tops.push(qx, py + GATE_H, qz);
        this.put(k++, down ? null : beamM(qx, py - 0.9, qz, qx, py + GATE_H, qz, 0.36, 0.36), POST_C);
      }
      // lintel + sign
      this.put(k++, down ? null : beamM(tops[0], py + LINTEL_Y, tops[2], tops[3], py + LINTEL_Y, tops[5], 0.32, 0.3), LINTEL_C);
      this.put(k++, down ? null : beamM(px - sx * 1.1, py + LINTEL_Y - 0.55, pz - sz * 1.1, px + sx * 1.1, py + LINTEL_Y - 0.55, pz + sz * 1.1, 0.08, 0.55), SIGN_C);
      // guy ropes to stakes behind the gate (instances g0, g0 + 1 = ropes; g0 + 2, g0 + 3 = stakes)
      const g0 = k;
      k += 4;
      for (let q = 0; q < 2; q++) {
        const sd = q ? 1 : -1;
        const gx = px + lx * 5.5 + sx * sd * (hw + 1.8);
        const gz = pz + lz * 5.5 + sz * sd * (hw + 1.8);
        const gy = this.groundRel(gx + o.x, gz + o.z, py, o.y);
        this.put(g0 + q, down ? null : beamM(tops[q * 3], py + GATE_H - 0.25, tops[q * 3 + 2], gx, gy + 0.45, gz, 0.06, 0.06), JUNGLE_LOOK.rope);
        this.put(g0 + 2 + q, beamM(gx, gy - 0.35, gz, gx, gy + 0.6, gz, 0.14, 0.14), STAKE_C);
      }
      // landing planks on the ground behind the deck end
      for (let q = 0; q < LANDING; q++) {
        const d = 0.6 + q * 0.62;
        const cx = px + lx * d;
        const cz = pz + lz * d;
        const gy = this.groundRel(cx + o.x, cz + o.z, py, o.y);
        const y = Math.max(gy + 0.05, py - 0.08 - q * 0.04);
        this.put(k++, beamM(cx - sx * (hw + 0.15), y, cz - sz * (hw + 0.15), cx + sx * (hw + 0.15), y, cz + sz * (hw + 0.15), 0.42, 0.09), q % 2 ? JUNGLE_LOOK.plank : JUNGLE_LOOK.plank2);
      }
    }
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  }

  /** Ground height at a LOCAL x/z relative to the mesh (falls back to the deck end height). */
  private groundRel(x: number, z: number, fallback: number, oy: number): number {
    const g = this.ground(x, z);
    return Number.isFinite(g) ? g - oy : fallback;
  }

  private put(i: number, m: THREE.Matrix4 | null, color: number): void {
    const mesh = this.mesh!;
    mesh.setMatrixAt(i, m ?? ZERO);
    mesh.setColorAt(i, _c.set(color));
  }

  // ─────────────────────────────── lanterns ───────────────────────────────

  private writeLanterns(all: boolean): void {
    const lan = this.lanterns;
    const br = this.bridge;
    if (!lan || !br) return;
    const o = lan.position;
    for (let k = 0; k < this.lanternNode.length; k++) {
      br.railPoint(this.lanternSide[k], this.lanternNode[k], _v);
      _m.makeScale(0.17, 0.2, 0.17).setPosition(_v.x - o.x, _v.y - 0.36 - o.y, _v.z - o.z);
      lan.setMatrixAt(k, _m);
    }
    if (all) {
      const hw = this.site.width / 2;
      const sx = -this.uz;
      const sz = this.ux;
      let k = this.lanternNode.length;
      for (let end = 0; end < 2; end++) {
        const P = end ? this.B : this.A;
        for (let sd = -1; sd <= 1; sd += 2) {
          if (this.endDown[end]) {
            lan.setMatrixAt(k++, ZERO);
            continue;
          }
          _m.makeScale(0.24, 0.3, 0.24).setPosition(P.x + sx * sd * (hw + 0.35) - o.x, P.y + GATE_H + 0.42 - o.y, P.z + sz * sd * (hw + 0.35) - o.z);
          lan.setMatrixAt(k++, _m);
        }
      }
    }
    lan.instanceMatrix.needsUpdate = true;
  }

  // ─────────────────────────────── runtime ───────────────────────────────

  fixedUpdate(dt: number): void {
    if (this.hidden || !this.bridge) return;
    const W = GLOBAL_UNIFORMS.uWind.value;
    this.bridge.step(dt, W.x, W.z);
  }

  private ruinSent = false;

  update(dt: number): void {
    this.dt = dt > 0 ? dt : this.dt;
    const br = this.bridge;
    if (this.slowT > 0) {
      this.slowT -= this.ctx.engine.realDt;
      if (this.slowT <= 0) this.ctx.game.holdTimeScale(`jungle.rope.${this.site.key}`, null);
    }
    if (this.hidden || !br) return;
    // W05-b: a snapped bridge = its landmark goes into the ruin log (once per break; a restore re-arms it)
    const down = this.broken;
    if (down && !this.ruinSent) this.ctx.terrain?.giants?.markRuin(this.site.x, this.site.z, 300);
    this.ruinSent = down;
    this.slapT -= dt;
    this.popT -= dt;
    if (br.awake) {
      br.writeMatrices();
      if (this.mesh) this.mesh.instanceMatrix.needsUpdate = true;
      this.writeLanterns(false);
    }
  }

  /** The player: their weight on the deck, planks popping under fast wheels, ropes fraying under trucks. */
  touch(p: THREE.Vector3, speed: number, mass: number): void {
    const br = this.bridge;
    if (this.hidden || !br) return;
    br.beginLoads();
    this.onDeck = false;
    const dx = p.x - (this.A.x + this.B.x) * 0.5;
    const dz = p.z - (this.A.z + this.B.z) * 0.5;
    this.nearPlayer = dx * dx + dz * dz < (this.span * 0.5 + CFG.bridge.slowR) ** 2;
    if (mass <= 0) return;
    const y = br.deckAt(p.x, p.z, p.y + 0.4);
    if (!(y > -Infinity) || p.y - y > 2.4) return;
    this.onDeck = true;
    br.addLoad(p.x, p.z, mass);
    const B = CFG.bridge;
    // a truck too heavy for hemp: the ropes beside it fray until they snap
    if (mass > B.maxLoad) {
      const i = br.segmentNear(p.x, p.z);
      const dp = ((mass - B.maxLoad) / 1000) * B.overloadDps * this.dt;
      br.strain(0, i, dp);
      br.strain(1, i, dp);
    }
    // too fast: planks spring off under the wheels
    if (speed > B.popSpeed && this.popT <= 0) {
      this.popT = 1 / Math.max(1, B.popsPerS);
      const q = br.plankNear(p.x, p.z);
      if (br.popPlank(q)) this.flingPlank(q, speed);
    }
  }

  /** A hitscan shot (LOCAL origin, unit dir): a rope it grazes takes a rifle hit. */
  ray(o: THREE.Vector3, d: THREE.Vector3): void {
    const br = this.bridge;
    if (this.hidden || !br) return;
    // only shots that pass near the bridge (cheap sphere test first)
    const cx = (this.A.x + this.B.x) * 0.5 - o.x;
    const cy = (this.A.y + this.B.y) * 0.5 - o.y;
    const cz = (this.A.z + this.B.z) * 0.5 - o.z;
    const t = cx * d.x + cy * d.y + cz * d.z;
    const R = this.span * 0.6 + 20;
    if (t < -R) return;
    const qx = cx - d.x * t, qy = cy - d.y * t, qz = cz - d.z * t;
    if (qx * qx + qy * qy + qz * qz > R * R) return;
    br.rayHit(o.x, o.y, o.z, d.x, d.y, d.z, 700, 0.4, CFG.bridge.ropeHp * 0.55);
  }

  private onHit(hit: DamageHit): void {
    const br = this.bridge;
    if (!br) return;
    br.hit(hit);
  }

  /** A gate is blown: that end lets go, the span swings down and hangs from the far gate. */
  dropEnd(end: 0 | 1): boolean {
    const br = this.bridge;
    if (!br || this.endDown[end]) return false;
    this.endDown[end] = true;
    this.stats.ends++;
    br.release(end);
    for (const c of this.endCols[end]) c.setEnabled(false);
    this.writeStatic();
    this.writeLanterns(true);
    const P = end ? this.B : this.A;
    const D = this.ctx.damage?.debris;
    _v.set(P.x, P.y + 2, P.z);
    D?.burst(_v, { count: 10, size: 0.6, look: 'wood', color: POST_C, speed: 9 });
    this.ctx.fx.dust(_v, 1.4, 0x8a7a5a);
    this.slowMo();
    return true;
  }

  private onCut(x: number, y: number, z: number): void {
    this.stats.cuts++;
    const ctx = this.ctx;
    const br = this.bridge;
    _v.set(x, y, z);
    ctx.fx.dust(_v, 0.7, 0xd8c89a);
    ctx.fx.sparks(_v, UP, 0.25);
    // planks rain from the torn stretch
    if (br) {
      const i = br.segmentNear(x, z);
      const PP = br.look.planksPerSeg;
      for (let k = 0; k < Math.min(6, PP + 2); k++) {
        const q = i * PP + ((k * 3) % (PP * 2)) - (PP >> 1);
        if (br.popPlank(q)) this.flingPlank(q, 6);
      }
    }
    if (!this.wasBroken) {
      this.wasBroken = true;
      this.slowMo();
    }
  }

  /** Slow-mo dip when the player is on / near the span (one per break). */
  private slowMo(): void {
    if (!(this.onDeck || this.nearPlayer) || CFG.bridge.slowMo >= 1) return;
    this.ctx.game.holdTimeScale(`jungle.rope.${this.site.key}`, CFG.bridge.slowMo);
    this.slowT = CFG.bridge.slowS;
  }

  private onSlap(x: number, y: number, z: number, v: number): void {
    if (this.slapT > 0) return;
    this.slapT = 0.14;
    this.stats.slaps++;
    _v.set(x, y, z);
    this.ctx.fx.dust(_v, Math.min(1.6, v / 10), 0x8a7a5a);
    if (v > 14 && Math.random() < 0.4) this.ctx.damage?.debris.burst(_v, { count: 3, size: 0.35, look: 'wood', color: JUNGLE_LOOK.plank, speed: 5 });
  }

  /** A popped plank flies off as D01 debris (wood slab). */
  private flingPlank(q: number, speed: number): void {
    const br = this.bridge;
    const D = this.ctx.damage?.debris;
    if (!br || !D) return;
    this.stats.pops++;
    br.plankCenter(q, _v);
    _w.set((Math.random() - 0.5) * 4, 3 + Math.random() * 3 + speed * 0.12, (Math.random() - 0.5) * 4);
    D.spawn({ position: _v, half: _s.set(br.deckWidth * 0.5, 0.045, 0.18), shape: 'slab', look: 'wood', color: JUNGLE_LOOK.plank, velocity: _w, life: 7, collide: 'world', settle: 'fade' });
  }

  // ─────────────────────────────── commands ───────────────────────────────

  /** Cut both ropes (or one side) in the middle. */
  cut(side: 'both' | 'left' | 'right' = 'both'): boolean {
    const br = this.bridge;
    if (!br || br.broken) return false;
    br.cutMiddle(side);
    return true;
  }

  /** Where a car should stand to drive across (ABSOLUTE x/z, heading deg 0 = north), from end A's land side. */
  driveIn(back = 26): { x: number; z: number; heading: number } {
    return ropeBridgeDriveIn(this.site, back);
  }

  /** A walker spot on the deck just past gate A (LOCAL) → out. */
  deckStart(out: THREE.Vector3): THREE.Vector3 {
    return out.set(this.A.x + this.ux * 3, this.A.y + 0.2, this.A.z + this.uz * 3);
  }

  /** The deck midpoint (LOCAL, intact sag) → out. */
  mid(out: THREE.Vector3): THREE.Vector3 {
    const br = this.bridge;
    if (br) {
      out.set((this.A.x + this.B.x) * 0.5, 0, (this.A.z + this.B.z) * 0.5);
      br.nearest(out.x, (this.A.y + this.B.y) * 0.5, out.z, out);
      return out;
    }
    return out.set((this.A.x + this.B.x) * 0.5, (this.A.y + this.B.y) * 0.5 - this.span * sagRatio(), (this.A.z + this.B.z) * 0.5);
  }

  get broken(): boolean {
    return !!this.bridge?.broken || this.endDown[0] || this.endDown[1];
  }

  // ─────────────────────────────── lifecycle ───────────────────────────────

  shift(dx: number, dz: number): void {
    this.A.x -= dx;
    this.A.z -= dz;
    this.B.x -= dx;
    this.B.z -= dz;
    this.bridge?.shift(dx, dz);
  }

  restore(): void {
    const br = this.bridge;
    if (!br) return;
    this.endDown[0] = this.endDown[1] = false;
    this.wasBroken = false;
    br.reset();
    br.writeMatrices();
    for (const c of this.cols) c.setEnabled(!this.hidden);
    br.setActive(!this.hidden);
    this.writeStatic();
    this.writeLanterns(true);
    if (this.mesh) this.mesh.instanceMatrix.needsUpdate = true;
  }

  private applyHidden(): void {
    if (this.mesh) this.mesh.visible = !this.hidden;
    if (this.lanterns) this.lanterns.visible = !this.hidden;
    for (let end = 0; end < 2; end++) for (const c of this.endCols[end]) c.setEnabled(!this.hidden && !this.endDown[end]);
    this.bridge?.setActive(!this.hidden);
  }

  setHidden(on: boolean): void {
    if (on === this.hidden) return;
    this.hidden = on;
    this.applyHidden();
  }

  info(): string {
    const br = this.bridge;
    const state = !br ? 'building' : this.endDown[0] || this.endDown[1] ? 'hanging from one gate' : br.broken ? `broken (${br.cuts} rope cuts)` : 'intact';
    return `🌉 ${this.name} ${this.site.key}: ${Math.round(this.span || this.site.span)} m over a ravine, ${Math.round(this.site.air)} m of air · ${state}`;
  }

  view(): { x: number; z: number; heading: number; agl: number } {
    const a = this.driveIn();
    return { x: a.x, z: a.z, heading: a.heading, agl: 1.2 };
  }

  dispose(): void {
    if (this.slowT > 0) this.ctx.game.holdTimeScale(`jungle.rope.${this.site.key}`, null);
    this.slowT = 0;
    this.offDeck?.();
    this.offDeck = null;
    this.handle?.unregister();
    this.handle = null;
    for (const h of this.endHandles) h?.unregister();
    this.endHandles = [null, null];
    this.bridge?.dispose();
    this.bridge = null;
    for (const c of this.cols) this.ctx.physics.removeCollider(c);
    this.cols.length = 0;
    this.endCols = [[], []];
    if (this.mesh) {
      this.mesh.removeFromParent();
      this.mesh.dispose();
      this.mesh = null;
    }
    if (this.lanterns) {
      this.lanterns.removeFromParent();
      this.lanterns.dispose();
      this.lanterns = null;
    }
  }
}

/**
 * Where a car should stand to drive across a rope bridge (ABSOLUTE, from the pure site: no build needed): `back` m
 * behind gate A on its land side, facing along the span (heading deg, 0 = north = −Z).
 */
export function ropeBridgeDriveIn(site: RopeBridgeSite, back = 26): { x: number; z: number; heading: number } {
  const dx = site.bx - site.ax;
  const dz = site.bz - site.az;
  const L = Math.sqrt(dx * dx + dz * dz) || 1;
  const ux = dx / L;
  const uz = dz / L;
  return { x: site.ax - ux * back, z: site.az - uz * back, heading: ((Math.atan2(ux, -uz) * 180) / Math.PI + 360) % 360 };
}
