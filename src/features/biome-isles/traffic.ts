import * as THREE from 'three';
import { RAPIER, G, groups } from '../../core/Physics';
import { libMaterial } from '../../core/materials';
import type { GameContext } from '../../game/contracts';
import { buildFallbackCar } from '../../world/props/carModels';
import { buildBus } from '../traffic/models';
import { localAngle, topH } from './geo';
import { rimR, type IsleRec } from './layout';

/**
 * B15 gap pass (T7) · the falling sky road: traffic on the isle roads and the chain bridges.
 * The isles' dirt roads run from every bridge pad to the isle's centre (geo.ts ribbons), so the isles + bridges are
 * a road graph: cars drive pad → centre (a curve through the village green, a hairpin at a dead end) → another pad →
 * across the chain bridge → the next isle. While they drive they are KINEMATIC rails (exact on the deck / the road,
 * no physics glitches, they queue behind each other, wrecks and the player). Anything that disturbs one makes it a
 * real dynamic body with its rail velocity: the player ramming it (proximity + impact), bullets (it stalls and
 * skids), blasts (thrown), its isle breaking loose (it rides the tilting meadow and slides), and above all its
 * chain bridge dropping: the deck halves swing down and the cars tumble off them into the cloud sea, where they
 * vanish with a puff of cloud. Rail cars that reach a pad whose bridge is gone stop at the edge, nose over the void.
 * ≤ 16 cars (quality 4 / 8 / 12, 1 bus), 2 instanced draws, all positions ABSOLUTE on the rails (LOCAL bodies).
 */

export interface TBridge {
  readonly key: string;
  readonly a: number;
  readonly b: number;
  /** ABSOLUTE pad points (deck level). */
  readonly pa: THREE.Vector3;
  readonly pb: THREE.Vector3;
  readonly len: number;
  readonly split: number;
  readonly body: RAPIER.RigidBody | null;
}

export interface TIsle {
  readonly I: IsleRec;
  readonly near: boolean;
  readonly body: RAPIER.RigidBody | null;
  readonly fate: { readonly drift: unknown; readonly fallen: boolean };
}

export interface TrafficHost {
  readonly live: ReadonlyMap<number, TIsle>;
  readonly bridges: ReadonlyMap<string, TBridge>;
  /** The player's focus (LOCAL). */
  focus(out: THREE.Vector3): THREE.Vector3;
  /** Deck point u ∈ [0, 1] of an intact bridge (ABSOLUTE). */
  deckAt(B: TBridge, u: number, out: THREE.Vector3): THREE.Vector3;
  /** Cloud sea top (m). */
  seaLevel(): number;
  /** Something vanished into the cloud sea at a LOCAL point (splash, dust, whump). */
  puff(p: THREE.Vector3, size: number): void;
  /** Rail cars wanted now (quality, config). */
  target(): number;
}

const CAP = 16;
const FREE = 0;
const RAIL = 1;
const LOOSE = 2;
const OUT = 0;
const DECK = 1;
const IN = 2;
const TURN = 3;
/** Around an isle's centre the cars leave the radial road for a curve (m). */
const D0 = 12;
/** Bridge pads sit at this fraction of the rim radius (system.padOf). */
const PAD_RHO = 0.86;
const LANE_ROAD = 1.75;
const LANE_DECK = 2.4;
const CRUISE_ROAD = 12;
const CRUISE_DECK = 9;
const CRUISE_TURN = 6;
const PALETTE = [0xff7a6b, 0xffb38a, 0x9ee0c8, 0x5cc8d6, 0xb8a6e8, 0xffe39a, 0xfff4e0, 0x8fd0ec, 0x4a4d57, 0xf3f1ec, 0xb8302a, 0x3f6e9e, 0x2e3a55, 0x6b8f5e];
const BUS_COLORS = [0xffb38a, 0x5cc8d6, 0xffe39a, 0xff7a6b];

interface Dims {
  hx: number;
  hy: number;
  hz: number;
  y0: number;
  mass: number;
}

const _p = new THREE.Vector3();
const _h = new THREE.Vector3();
const _f = new THREE.Vector3();
const _v = new THREE.Vector3();
const _fc = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _eu = new THREE.Euler(0, 0, 0, 'YXZ');
const _m = new THREE.Matrix4();
const _col = new THREE.Color();
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const ONE = new THREE.Vector3(1, 1, 1);
const _frustum = new THREE.Frustum();
const _pm = new THREE.Matrix4();
const _sphere = new THREE.Sphere(new THREE.Vector3(), 7);
const _b0 = new THREE.Vector3();
const _b1 = new THREE.Vector3();
const _b2 = new THREE.Vector3();

function dimsOf(g: THREE.BufferGeometry, mass: number): Dims {
  if (!g.boundingBox) g.computeBoundingBox();
  const bb = g.boundingBox!;
  const h = bb.max.y - Math.max(0, bb.min.y);
  return {
    hx: Math.max(0.6, (bb.max.x - bb.min.x) * 0.47),
    hz: Math.max(1.2, (bb.max.z - bb.min.z) * 0.47),
    hy: Math.max(0.4, (h - 0.3) * 0.5),
    y0: 0.3,
    mass,
  };
}

export class IsleTraffic {
  readonly cars: THREE.InstancedMesh;
  readonly buses: THREE.InstancedMesh;
  private readonly mat: THREE.Material;
  private readonly carGeo: THREE.BufferGeometry;
  private readonly busGeo: THREE.BufferGeometry;
  private readonly ownCarGeo: boolean;
  private readonly dims: [Dims, Dims];
  private st = new Uint8Array(CAP);
  private kind = new Uint8Array(CAP);
  private leg = new Uint8Array(CAP);
  private dir = new Uint8Array(CAP);
  private qInit = new Uint8Array(CAP);
  private isle = new Float64Array(CAP);
  private th = new Float64Array(CAP);
  private s = new Float64Array(CAP);
  private len = new Float64Array(CAP);
  private v = new Float32Array(CAP);
  private age = new Float32Array(CAP);
  /** TURN legs: the quadratic Bézier P0 P1 P2 (ABSOLUTE). */
  private bez = new Float64Array(CAP * 9);
  /** LOCAL position (ground point) and horizontal forward of every live car. */
  private pos = new Float64Array(CAP * 3);
  private fwd = new Float32Array(CAP * 2);
  private col = new Float32Array(CAP * 3);
  private quat: THREE.Quaternion[] = [];
  private br: (TBridge | null)[] = new Array(CAP).fill(null);
  private body: (RAPIER.RigidBody | null)[] = new Array(CAP).fill(null);
  private cand: TBridge[] = [];
  private tickT = 0;
  private clock = 0;
  private lastRail = -100;
  private lastFocus = new THREE.Vector3(1e9, 0, 0);
  private focusSpeed = 0;
  readonly stats = { rail: 0, loose: 0, fell: 0, spawned: 0, stranded: 0 };

  constructor(private ctx: GameContext, private host: TrafficHost, owner: string) {
    let g: THREE.BufferGeometry | null = null;
    try {
      g = ctx.cars?.instancingGeometry?.('coupe') ?? null;
    } catch {
      g = null;
    }
    this.ownCarGeo = !g || !g.getAttribute('position') || !g.getAttribute('color');
    this.carGeo = this.ownCarGeo ? buildFallbackCar('coupe') : g!;
    this.busGeo = buildBus();
    this.dims = [dimsOf(this.carGeo, 1350), dimsOf(this.busGeo, 12000)];
    this.mat = libMaterial('vc.glossy');
    const mk = (geo: THREE.BufferGeometry, cap: number, name: string): THREE.InstancedMesh => {
      const m = new THREE.InstancedMesh(geo, this.mat, cap);
      m.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(cap * 3).fill(1), 3);
      m.instanceColor.setUsage(THREE.DynamicDrawUsage);
      m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      m.name = name;
      m.userData.owner = owner;
      m.userData.noOriginShift = true;
      m.frustumCulled = false;
      m.castShadow = true;
      m.count = 0;
      return m;
    };
    this.cars = mk(this.carGeo, CAP, `${owner}.traffic`);
    this.buses = mk(this.busGeo, 2, `${owner}.buses`);
    for (let i = 0; i < CAP; i++) this.quat.push(new THREE.Quaternion());
  }

  /** Materials to compile behind the loading bar. */
  warmList(): { material: THREE.Material; instanced: 'color'; shadow: true; geometry: THREE.BufferGeometry }[] {
    return [
      { material: this.mat, instanced: 'color', shadow: true, geometry: this.carGeo },
      { material: this.mat, instanced: 'color', shadow: true, geometry: this.busGeo },
    ];
  }

  // ─────────────────────────────── geometry of the rails ───────────────────────────────

  /** The local polar angle of bridge B's pad on isle I. */
  private padTh(I: IsleRec, B: TBridge): number {
    const pad = B.a === I.key ? B.pa : B.pb;
    return localAngle(I.yaw, pad.x - I.ax, pad.z - I.az);
  }

  /** ABSOLUTE lane point on isle I's road toward angle th, d m from the centre (outbound = driving away from it). */
  private roadPoint(I: IsleRec, th: number, d: number, lane: number, outbound: boolean, out: THREE.Vector3): THREE.Vector3 {
    const rim = rimR(I, th);
    const rho = d / rim;
    const taper = Math.min(1, Math.max(0, (PAD_RHO - rho) / 0.16));
    const wob = d > 0 ? Math.sin(rho * 9 + th * 3) * 0.04 * rim * (1 - rho) * taper : 0;
    const cs = Math.cos(th);
    const sn = Math.sin(th);
    const k = outbound ? lane : -lane;
    const lx = cs * d - sn * wob - sn * k;
    const lz = sn * d + cs * wob + cs * k;
    const y = I.top + topH(I, lx, lz) + 0.12;
    const c = Math.cos(I.yaw);
    const s = Math.sin(I.yaw);
    return out.set(I.ax + lx * c + lz * s, y, I.az - lx * s + lz * c);
  }

  /** ABSOLUTE lane point on bridge B's deck, s m from the start of the car's direction. */
  private deckPoint(B: TBridge, s: number, rev: boolean, lane: number, out: THREE.Vector3): THREE.Vector3 {
    const u = Math.min(1, Math.max(0, s / B.len));
    this.host.deckAt(B, rev ? 1 - u : u, out);
    let dx = B.pb.x - B.pa.x;
    let dz = B.pb.z - B.pa.z;
    const l = Math.sqrt(dx * dx + dz * dz) || 1;
    dx /= l;
    dz /= l;
    if (rev) {
      dx = -dx;
      dz = -dz;
    }
    out.x += -dz * lane;
    out.z += dx * lane;
    return out;
  }

  /** Car i's lane point s m along its current leg (ABSOLUTE); false = the leg is gone. */
  private legPoint(i: number, s: number, out: THREE.Vector3): boolean {
    const leg = this.leg[i];
    if (leg === DECK) {
      const B = this.br[i];
      if (!B) return false;
      this.deckPoint(B, s, this.dir[i] === 1, LANE_DECK, out);
      return true;
    }
    if (leg === TURN) {
      const t = Math.min(1, Math.max(0, s / this.len[i]));
      const o = i * 9;
      const z = this.bez;
      const a = (1 - t) * (1 - t);
      const b = 2 * (1 - t) * t;
      const c = t * t;
      out.set(a * z[o] + b * z[o + 3] + c * z[o + 6], a * z[o + 1] + b * z[o + 4] + c * z[o + 7], a * z[o + 2] + b * z[o + 5] + c * z[o + 8]);
      return true;
    }
    const L = this.host.live.get(this.isle[i]);
    if (!L) return false;
    const d = leg === OUT ? D0 + s : D0 + this.len[i] - s;
    this.roadPoint(L.I, this.th[i], d, LANE_ROAD, leg === OUT, out);
    return true;
  }

  /** A bridge cars may drive onto: intact, its deck collider built, both isles hanging with their colliders. */
  routable(B: TBridge | null): boolean {
    if (!B || B.split >= 0 || !B.body || this.host.bridges.get(B.key) !== B) return false;
    const A = this.host.live.get(B.a);
    const C = this.host.live.get(B.b);
    return !!A && !!C && !!A.body && !!C.body && !A.fate.drift && !C.fate.drift && !A.fate.fallen && !C.fate.fallen;
  }

  private cruise(i: number): number {
    const leg = this.leg[i];
    const c = leg === DECK ? CRUISE_DECK : leg === TURN ? CRUISE_TURN : CRUISE_ROAD;
    return this.kind[i] === 1 ? c * 0.8 : c;
  }

  /** The leg after the current one; false = nowhere to go (the car waits at the end). */
  private advance(i: number): boolean {
    const host = this.host;
    const leg = this.leg[i];
    if (leg === OUT) {
      const B = this.br[i];
      if (!B || !this.routable(B)) return false;
      this.leg[i] = DECK;
      this.dir[i] = B.a === this.isle[i] ? 0 : 1;
      this.len[i] = B.len;
      return true;
    }
    if (leg === DECK) {
      const B = this.br[i];
      if (!B) return false;
      const k = this.dir[i] === 1 ? B.a : B.b;
      const L = host.live.get(k);
      if (!L || !L.body || L.fate.drift || L.fate.fallen) return false;
      this.isle[i] = k;
      this.leg[i] = IN;
      this.th[i] = this.padTh(L.I, B);
      this.len[i] = Math.max(1, PAD_RHO * rimR(L.I, this.th[i]) - D0);
      return true;
    }
    if (leg === IN) {
      const L = host.live.get(this.isle[i]);
      if (!L) return false;
      const key = L.I.key;
      const from = this.br[i];
      // another routable bridge of this isle (random), else back the way it came
      let n = 0;
      for (const B of host.bridges.values()) if ((B.a === key || B.b === key) && B !== from && this.routable(B)) n++;
      let next: TBridge | null = null;
      if (n > 0) {
        let pick = Math.floor(Math.random() * n);
        for (const B of host.bridges.values()) {
          if ((B.a === key || B.b === key) && B !== from && this.routable(B) && pick-- === 0) {
            next = B;
            break;
          }
        }
      } else if (from && host.bridges.get(from.key) === from) next = from;
      if (!next) return false;
      const I = L.I;
      const thIn = this.th[i];
      const thOut = this.padTh(I, next);
      const o = i * 9;
      this.roadPoint(I, thIn, D0, LANE_ROAD, false, _b0);
      this.roadPoint(I, thOut, D0, LANE_ROAD, true, _b2);
      if (next === from) this.roadPoint(I, thIn, -9, 0, false, _b1); // a hairpin past the centre
      else this.roadPoint(I, thIn, 0, 0, false, _b1);
      const z = this.bez;
      z[o] = _b0.x;
      z[o + 1] = _b0.y;
      z[o + 2] = _b0.z;
      z[o + 3] = _b1.x;
      z[o + 4] = _b1.y;
      z[o + 5] = _b1.z;
      z[o + 6] = _b2.x;
      z[o + 7] = _b2.y;
      z[o + 8] = _b2.z;
      this.leg[i] = TURN;
      this.len[i] = 1;
      // arc length (8 chords)
      let L2 = 0;
      this.legPoint(i, 0, _h);
      for (let k = 1; k <= 8; k++) {
        this.legPoint(i, k / 8, _f);
        L2 += _f.distanceTo(_h);
        _h.copy(_f);
      }
      this.len[i] = Math.max(1, L2);
      this.br[i] = next;
      this.th[i] = thOut;
      return true;
    }
    // TURN → out along the chosen road
    const L = host.live.get(this.isle[i]);
    if (!L) return false;
    this.leg[i] = OUT;
    this.len[i] = Math.max(1, PAD_RHO * rimR(L.I, this.th[i]) - D0);
    return true;
  }

  /** Place car i on its rail at s (ABSOLUTE pos → LOCAL pos / forward / quaternion, kinematic target). */
  private pose(i: number, dt: number): boolean {
    const s = this.s[i];
    if (!this.legPoint(i, s, _p)) return false;
    const len = this.len[i];
    if (s + 1.5 <= len) {
      this.legPoint(i, s + 1.5, _h);
      _f.subVectors(_h, _p);
    } else {
      this.legPoint(i, Math.max(0, s - 1.5), _h);
      _f.subVectors(_p, _h);
    }
    const hl = Math.sqrt(_f.x * _f.x + _f.z * _f.z);
    if (hl > 1e-3) {
      this.fwd[i * 2] = _f.x / hl;
      this.fwd[i * 2 + 1] = _f.z / hl;
      _eu.set(-Math.atan2(_f.y, hl), Math.atan2(_f.x, _f.z), 0, 'YXZ');
      _q.setFromEuler(_eu);
      const Q = this.quat[i];
      if (!this.qInit[i]) {
        Q.copy(_q);
        this.qInit[i] = 1;
      } else Q.slerp(_q, 1 - Math.exp(-12 * dt));
    }
    const o = this.ctx.origin.offset;
    const lx = _p.x - o.x;
    const lz = _p.z - o.z;
    this.pos[i * 3] = lx;
    this.pos[i * 3 + 1] = _p.y;
    this.pos[i * 3 + 2] = lz;
    const b = this.body[i];
    if (b) {
      _v.set(lx, _p.y, lz);
      b.setNextKinematicTranslation(_v);
      b.setNextKinematicRotation(this.quat[i]);
    }
    return true;
  }

  // ─────────────────────────────── spawning ───────────────────────────────

  private freeSlot(): number {
    for (let i = 0; i < CAP; i++) if (this.st[i] === FREE) return i;
    // steal the farthest rail car
    const f = this.host.focus(_fc);
    let best = -1;
    let bd = -1;
    for (let i = 0; i < CAP; i++) {
      if (this.st[i] !== RAIL) continue;
      const dx = this.pos[i * 3] - f.x;
      const dz = this.pos[i * 3 + 2] - f.z;
      const d = dx * dx + dz * dz;
      if (d > bd) {
        bd = d;
        best = i;
      }
    }
    if (best >= 0) this.free(best);
    return best;
  }

  /** Too close to another car (LOCAL x, z)? */
  private crowded(x: number, z: number, r: number): boolean {
    for (let j = 0; j < CAP; j++) {
      if (this.st[j] === FREE) continue;
      const dx = this.pos[j * 3] - x;
      const dz = this.pos[j * 3 + 2] - z;
      if (dx * dx + dz * dz < r * r) return true;
    }
    return false;
  }

  /** A car on bridge B's deck (s m along, rev = driving b → a) or on isle `isleKey`'s road in from B. */
  private spawn(i: number, B: TBridge, leg: number, rev: boolean, s: number, bus: boolean): boolean {
    this.st[i] = RAIL;
    this.kind[i] = bus ? 1 : 0;
    this.leg[i] = leg;
    this.br[i] = B;
    this.dir[i] = rev ? 1 : 0;
    this.qInit[i] = 0;
    this.age[i] = 0;
    if (leg === DECK) {
      this.isle[i] = rev ? B.b : B.a;
      this.len[i] = B.len;
    } else {
      // IN on the isle at the far end of B (rev → a, else b)
      const key = rev ? B.a : B.b;
      const L = this.host.live.get(key);
      if (!L) {
        this.st[i] = FREE;
        return false;
      }
      this.isle[i] = key;
      this.th[i] = this.padTh(L.I, B);
      this.len[i] = Math.max(1, PAD_RHO * rimR(L.I, this.th[i]) - D0);
    }
    this.s[i] = Math.min(this.len[i] - 0.5, Math.max(0, s));
    this.v[i] = this.cruise(i) * 0.8;
    const c = bus ? BUS_COLORS[Math.floor(Math.random() * BUS_COLORS.length)] : PALETTE[Math.floor(Math.random() * PALETTE.length)];
    _col.setHex(c);
    this.col[i * 3] = _col.r;
    this.col[i * 3 + 1] = _col.g;
    this.col[i * 3 + 2] = _col.b;
    if (!this.pose(i, 0)) {
      this.st[i] = FREE;
      this.br[i] = null;
      return false;
    }
    // the kinematic body at the pose
    const ph = this.ctx.physics;
    const d = this.dims[this.kind[i]];
    const Q = this.quat[i];
    _rq.x = Q.x;
    _rq.y = Q.y;
    _rq.z = Q.z;
    _rq.w = Q.w;
    const body = ph.world.createRigidBody(
      RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(this.pos[i * 3], this.pos[i * 3 + 1], this.pos[i * 3 + 2]).setRotation(_rq),
    );
    const cd = RAPIER.ColliderDesc.cuboid(d.hx, d.hy, d.hz)
      .setTranslation(0, d.hy + d.y0, 0)
      .setCollisionGroups(groups(G.PARKED))
      .setFriction(0.7)
      .setRestitution(0.1)
      .setDensity(d.mass / (8 * d.hx * d.hy * d.hz));
    ph.tag(ph.world.createCollider(cd, body), { kind: 'parkedCar', material: 'metal', data: { isles: 'car', c: i } });
    this.body[i] = body;
    this.stats.spawned++;
    return true;
  }

  /** Keep the wanted number of rail cars around the focus; drop the ones whose road is gone. */
  private manage(): void {
    const host = this.host;
    const f = host.focus(_fc);
    const o = this.ctx.origin.offset;
    let rail = 0;
    let bus = 0;
    for (let i = 0; i < CAP; i++) {
      if (this.st[i] === FREE) continue;
      if (this.kind[i] === 1) bus++;
      if (this.st[i] !== RAIL) continue;
      const B = this.br[i];
      const gone = !B || host.bridges.get(B.key) !== B || (this.leg[i] !== DECK && !host.live.get(this.isle[i]));
      const dx = this.pos[i * 3] - f.x;
      const dz = this.pos[i * 3 + 2] - f.z;
      if (gone || dx * dx + dz * dz > 2400 * 2400) {
        this.free(i);
        continue;
      }
      rail++;
    }
    if (rail > 0) this.lastRail = this.clock;
    const want = this.host.target();
    if (rail >= want) return;
    const cand = this.cand;
    cand.length = 0;
    for (const B of host.bridges.values()) {
      if (!this.routable(B)) continue;
      const mx = (B.pa.x + B.pb.x) / 2 - o.x - f.x;
      const mz = (B.pa.z + B.pb.z) / 2 - o.z - f.z;
      if (mx * mx + mz * mz < 1900 * 1900) cand.push(B);
    }
    if (!cand.length) return;
    // just arrived (no rail car for a while): fill at once, anywhere; later only out of sight
    const fresh = this.clock - this.lastRail > 6;
    if (!fresh) {
      const camera = this.ctx.engine.camera;
      _pm.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
      _frustum.setFromProjectionMatrix(_pm);
    }
    const cam = this.ctx.engine.camera.position;
    let n = fresh ? want - rail : 1;
    for (let tries = 0; n > 0 && tries < 12; tries++) {
      const B = cand[Math.floor(Math.random() * cand.length)];
      const rev = Math.random() < 0.5;
      const onDeck = Math.random() < 0.6;
      const s = onDeck ? B.len * (0.1 + Math.random() * 0.8) : Math.random() * 40;
      // probe the spawn point
      if (onDeck) this.deckPoint(B, s, rev, LANE_DECK, _p);
      else {
        const L = host.live.get(rev ? B.a : B.b);
        if (!L) continue;
        const th = this.padTh(L.I, B);
        const len = Math.max(1, PAD_RHO * rimR(L.I, th) - D0);
        this.roadPoint(L.I, th, D0 + len - Math.min(len - 0.5, s), LANE_ROAD, false, _p);
      }
      const lx = _p.x - o.x;
      const lz = _p.z - o.z;
      if (this.crowded(lx, lz, 16) || (lx - f.x) ** 2 + (lz - f.z) ** 2 < 22 * 22) continue;
      if (!fresh) {
        _sphere.center.set(lx, _p.y, lz);
        const dc = _sphere.center.distanceTo(cam);
        if (dc < 480 && _frustum.intersectsSphere(_sphere)) continue;
      }
      const i = this.freeSlot();
      if (i < 0) return;
      if (this.spawn(i, B, onDeck ? DECK : IN, rev, s, bus === 0 && Math.random() < 0.14)) {
        if (this.kind[i] === 1) bus++;
        n--;
      }
    }
  }

  /** Fill bridge B with n cars now (the `isles bridge drop` money shot). Returns how many rolled on. */
  fill(B: TBridge, n: number): number {
    if (B.split >= 0) return 0;
    let made = 0;
    let bus = 0;
    for (let i = 0; i < CAP; i++) if (this.st[i] !== FREE && this.kind[i] === 1) bus++;
    for (let k = 0; k < n; k++) {
      const u = 0.18 + (0.64 * (k + 0.5)) / n;
      const rev = k % 2 === 1;
      const s = (rev ? 1 - u : u) * B.len;
      const i = this.freeSlot();
      if (i < 0) break;
      if (this.spawn(i, B, DECK, rev, s, bus === 0 && k === 1)) {
        if (this.kind[i] === 1) bus++;
        made++;
      }
    }
    if (made) this.lastRail = this.clock;
    return made;
  }

  // ─────────────────────────────── loose cars ───────────────────────────────

  private onRemove = (b: RAPIER.RigidBody): void => {
    for (let i = 0; i < CAP; i++) {
      if (this.body[i] !== b) continue;
      this.body[i] = null;
      this.st[i] = FREE;
      this.br[i] = null;
    }
  };

  /** Car i leaves its rail: a real dynamic body with its rail velocity + a kick (m/s) and a spin (rad/s). */
  private loosen(i: number, kx: number, ky: number, kz: number, spin: number): boolean {
    const b = this.body[i];
    if (this.st[i] !== RAIL || !b) return false;
    this.st[i] = LOOSE;
    this.age[i] = 0;
    b.setBodyType(RAPIER.RigidBodyType.Dynamic, true);
    b.setLinearDamping(0.08);
    b.setAngularDamping(0.35);
    b.enableCcd(true);
    const v = this.v[i];
    _v.set(this.fwd[i * 2] * v + kx, ky, this.fwd[i * 2 + 1] * v + kz);
    b.setLinvel(_v, true);
    _v.set(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5).multiplyScalar(spin * 2);
    b.setAngvel(_v, true);
    this.ctx.physicsBudget?.track(b, { owner: 'isles', priority: 4, onRemove: this.onRemove });
    return true;
  }

  /** Bridge B split: every car on its deck goes physical (the halves swing them off). Returns the count. */
  onBridgeBreak(B: TBridge): number {
    let n = 0;
    for (let i = 0; i < CAP; i++) if (this.st[i] === RAIL && this.leg[i] === DECK && this.br[i] === B && this.loosen(i, 0, 0, 0, 0.35)) n++;
    return n;
  }

  /** Isle `key` broke loose: its road traffic rides the tilting meadow (and slides off it). */
  onIsleDrift(key: number): void {
    for (let i = 0; i < CAP; i++) if (this.st[i] === RAIL && this.leg[i] !== DECK && this.isle[i] === key) this.loosen(i, 0, 0, 0, 0.2);
  }

  /** A blast at a LOCAL point: rail cars are thrown, loose ones pushed. */
  blast(p: THREE.Vector3, r: number): void {
    const R = r * 1.6 + 6;
    for (let i = 0; i < CAP; i++) {
      const st = this.st[i];
      if (st === FREE) continue;
      const dx = this.pos[i * 3] - p.x;
      const dy = this.pos[i * 3 + 1] - p.y;
      const dz = this.pos[i * 3 + 2] - p.z;
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (d > R) continue;
      const k = 1 - d / R;
      const h = Math.sqrt(dx * dx + dz * dz) || 1;
      const kx = (dx / h) * 18 * k;
      const kz = (dz / h) * 18 * k;
      const ky = 4 + 10 * k;
      if (st === RAIL) this.loosen(i, kx, ky, kz, 3 * k);
      else {
        const b = this.body[i];
        if (!b) continue;
        b.linvel(_v);
        _v.x += kx;
        _v.y += ky;
        _v.z += kz;
        b.setLinvel(_v, true);
      }
    }
  }

  /** A bullet / beam hit at a LOCAL point: a car within 3 m stalls and skids (goes physical). */
  hit(p: THREE.Vector3): void {
    for (let i = 0; i < CAP; i++) {
      if (this.st[i] !== RAIL) continue;
      const dx = this.pos[i * 3] - p.x;
      const dy = this.pos[i * 3 + 1] + 0.8 - p.y;
      const dz = this.pos[i * 3 + 2] - p.z;
      if (dx * dx + dy * dy + dz * dz < 3.2 * 3.2 + this.dims[this.kind[i]].hz ** 2) this.loosen(i, 0, 0, 0, 0.5);
    }
  }

  /** Something hit car c's collider (impact event): it leaves the rail. */
  impact(c: number): void {
    if (c >= 0 && c < CAP) this.loosen(c, 0, 0, 0, 0.2);
  }

  // ─────────────────────────────── per frame ───────────────────────────────

  update(dt: number): void {
    this.clock += dt;
    const realDt = this.ctx.engine.realDt ?? dt;
    if ((this.tickT -= realDt) <= 0) {
      this.tickT = 0.4;
      this.manage();
    }
    // the player's focus speed (for rams: a rail car the player is about to hit goes physical first)
    const f = this.host.focus(_fc);
    if (dt > 0) {
      const d = f.distanceTo(this.lastFocus);
      this.focusSpeed = d > 60 ? 0 : d / dt;
    }
    this.lastFocus.copy(f);
    const sea = this.host.seaLevel();
    let rail = 0;
    let loose = 0;
    let stranded = 0;
    for (let i = 0; i < CAP; i++) {
      const st = this.st[i];
      if (st === RAIL) {
        if (this.stepRail(i, dt, f)) {
          rail++;
          if (this.v[i] < 0.1 && this.leg[i] === OUT && !this.routable(this.br[i])) stranded++;
        }
      } else if (st === LOOSE) {
        if (this.stepLoose(i, dt, f, sea)) loose++;
      }
    }
    this.stats.rail = rail;
    this.stats.loose = loose;
    this.stats.stranded = stranded;
    this.write();
  }

  private stepRail(i: number, dt: number, f: THREE.Vector3): boolean {
    const px = this.pos[i * 3];
    const py = this.pos[i * 3 + 1];
    const pz = this.pos[i * 3 + 2];
    const fx = this.fwd[i * 2];
    const fz = this.fwd[i * 2 + 1];
    const hl = this.dims[this.kind[i]].hz;
    // the player about to ram it: physical before the contact
    {
      const dx = f.x - px;
      const dy = f.y - py;
      const dz = f.z - pz;
      if (this.focusSpeed > 4 && dy > -3 && dy < 4 && dx * dx + dz * dz < (hl + 3.5) ** 2) {
        this.loosen(i, 0, 0, 0, 0.2);
        return false;
      }
    }
    // the gap to whatever is ahead in the lane (cars going the same way, wrecks, the player, a missing bridge)
    let gap = Infinity;
    if (this.leg[i] === OUT && !this.routable(this.br[i])) gap = this.len[i] - 5 - this.s[i];
    for (let j = 0; j < CAP; j++) {
      if (j === i || this.st[j] === FREE) continue;
      const dx = this.pos[j * 3] - px;
      const dz = this.pos[j * 3 + 2] - pz;
      const along = dx * fx + dz * fz;
      if (along <= 0 || along > 34) continue;
      if (Math.abs(dz * fx - dx * fz) > 2.3 || Math.abs(this.pos[j * 3 + 1] - py) > 6) continue;
      // rail cars: only those going our way (oncoming / crossing ones never block: no deadlocks)
      if (this.st[j] === RAIL && this.fwd[j * 2] * fx + this.fwd[j * 2 + 1] * fz < 0.5) continue;
      gap = Math.min(gap, along - hl - this.dims[this.kind[j]].hz);
    }
    {
      const dx = f.x - px;
      const dz = f.z - pz;
      const along = dx * fx + dz * fz;
      if (along > 0 && along < 34 && Math.abs(dz * fx - dx * fz) < 2.6 && Math.abs(f.y - py) < 5) gap = Math.min(gap, along - hl - 2.4);
    }
    // ease into the curve at the centre / onto the planks
    let cr = this.cruise(i);
    if (this.leg[i] === IN) cr = Math.min(cr, CRUISE_TURN + (this.len[i] - this.s[i]) * 0.45);
    else if (this.leg[i] === OUT) cr = Math.min(cr, CRUISE_DECK + (this.len[i] - this.s[i]) * 0.45);
    const target = Math.min(cr, Math.max(0, (gap - 4) * 0.9));
    const dv = target - this.v[i];
    this.v[i] += Math.max(-9 * dt, Math.min(2.5 * dt, dv));
    if (this.v[i] < 0) this.v[i] = 0;
    this.s[i] += this.v[i] * dt;
    for (let guard = 0; this.s[i] >= this.len[i] && guard < 3; guard++) {
      const over = this.s[i] - this.len[i];
      if (!this.advance(i)) {
        this.s[i] = this.len[i];
        this.v[i] = 0;
        break;
      }
      this.s[i] = over;
    }
    this.age[i] += dt;
    if (!this.pose(i, dt)) {
      this.free(i);
      return false;
    }
    return true;
  }

  private stepLoose(i: number, dt: number, f: THREE.Vector3, sea: number): boolean {
    const b = this.body[i];
    if (!b) {
      this.st[i] = FREE;
      return false;
    }
    b.translation(_v);
    const r = b.rotation(_rq);
    this.quat[i].set(r.x, r.y, r.z, r.w);
    this.pos[i * 3] = _v.x;
    this.pos[i * 3 + 1] = _v.y;
    this.pos[i * 3 + 2] = _v.z;
    this.age[i] += dt;
    if (_v.y < sea - 30) {
      // gone into the cloud sea with a puff
      _p.set(_v.x, sea + 4, _v.z);
      this.host.puff(_p, this.kind[i] === 1 ? 14 : 7);
      this.stats.fell++;
      this.free(i);
      return false;
    }
    const dx = _v.x - f.x;
    const dz = _v.z - f.z;
    const d2 = dx * dx + dz * dz;
    if (d2 > 2400 * 2400 || (this.age[i] > 120 && d2 > 350 * 350)) {
      this.free(i);
      return false;
    }
    return true;
  }

  private write(): void {
    let nc = 0;
    let nb = 0;
    for (let i = 0; i < CAP; i++) {
      if (this.st[i] === FREE) continue;
      _p.set(this.pos[i * 3], this.pos[i * 3 + 1], this.pos[i * 3 + 2]);
      _m.compose(_p, this.quat[i], ONE);
      _col.setRGB(this.col[i * 3], this.col[i * 3 + 1], this.col[i * 3 + 2]);
      if (this.kind[i] === 1) {
        if (nb >= 2) continue;
        this.buses.setMatrixAt(nb, _m);
        this.buses.setColorAt(nb++, _col);
      } else {
        this.cars.setMatrixAt(nc, _m);
        this.cars.setColorAt(nc++, _col);
      }
    }
    this.flush(this.cars, nc);
    this.flush(this.buses, nb);
  }

  private flush(m: THREE.InstancedMesh, n: number): void {
    if (m.count === 0 && n === 0) return;
    m.count = n;
    m.instanceMatrix.needsUpdate = true;
    if (m.instanceColor) m.instanceColor.needsUpdate = true;
  }

  /** Floating origin: the cached LOCAL positions follow (bodies are shifted by core). */
  shift(dx: number, dz: number): void {
    for (let i = 0; i < CAP; i++) {
      this.pos[i * 3] -= dx;
      this.pos[i * 3 + 2] -= dz;
    }
    this.lastFocus.x -= dx;
    this.lastFocus.z -= dz;
  }

  private free(i: number): void {
    const b = this.body[i];
    this.body[i] = null;
    if (b) {
      try {
        this.ctx.physics.removeBody(b);
      } catch {
        /* already gone */
      }
    }
    this.st[i] = FREE;
    this.br[i] = null;
  }

  /** Remove the cars that left their rails (physicsBudget cleanup). */
  clearLoose(): void {
    for (let i = 0; i < CAP; i++) if (this.st[i] === LOOSE) this.free(i);
  }

  clear(): void {
    for (let i = 0; i < CAP; i++) if (this.st[i] !== FREE) this.free(i);
    this.cars.count = 0;
    this.buses.count = 0;
    this.lastRail = -100;
  }

  dispose(): void {
    this.clear();
    this.cars.removeFromParent();
    this.buses.removeFromParent();
    this.cars.dispose();
    this.buses.dispose();
    if (this.ownCarGeo) this.carGeo.dispose();
    this.busGeo.dispose();
  }
}
