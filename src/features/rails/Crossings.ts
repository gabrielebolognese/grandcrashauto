import * as THREE from 'three';
import { setUpdateRange } from '../../core/nogc';
import type { GameContext } from '../../game/contracts';
import { box, cyl, cylZ, GeoBuilder, M } from '../../world/props/GeoBuilder';
import { EARTH_HALF, EARTH_TOP, type Earthworks } from './demoLine';
import { railMesh } from './material';
import type { Track } from './Track';
import type { TrackMesh } from './TrackMesh';
import type { Train } from './Train';

/**
 * R03 · Level crossings on a line R03 draws (the Lakeside Loop). Roads are streamed by R01 around the player, so the
 * crossings are found at RUNTIME: a sliced scan of the line points near the focus asks `highways.roadHeightAt` (again
 * whenever the road graph grows). A road at the line's level → the line dips to the road (±3.5 % ramps, earthworks
 * and bed colliders rebuilt), and the crossing gets a flush deck between the rails, two crossbuck posts facing the
 * traffic with red lamps that blink and striped barrier arms that drop while a train comes (`rails.crossing` event,
 * the AI driver sounds its horn). A road far below / above the line is left alone (it passes under / over).
 * 4 draw calls (deck, posts, lamps, arms), all anchor-relative in one noOriginShift group.
 */

export interface Crossing {
  i: number;
  s: number;
  /** ABSOLUTE centre on the rail tops, track yaw, road direction yaw. */
  x: number;
  y: number;
  z: number;
  yaw: number;
  roadYaw: number;
  /** 0 up … 1 down. */
  arm: number;
  active: boolean;
  /** Seconds since the last train cleared (arms lift after 2 s). */
  clearT: number;
  /** Post poses (ABSOLUTE x, ground y, z, facing yaw) for the two approaches. */
  post: Float64Array;
}

const CAP = 16;
const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _s = new THREE.Vector3(1, 1, 1);
const _v = new THREE.Vector3();

function deckGeo(): THREE.BufferGeometry {
  const b = new GeoBuilder('prop', 0, 0);
  const asphalt = 0x55585f;
  // flush panels: between the rails and outside them (flangeway gaps let the rail heads show)
  b.add(box(1.28, 0.12, 12), asphalt, { surf: 0, jitter: 0.04 }, M(0, -0.065, 0));
  for (const e of [-1, 1]) b.add(box(2.4, 0.12, 12), asphalt, { surf: 0, jitter: 0.04 }, M(e * 2.0, -0.065, 0));
  return b.build();
}

/** Post: +Z faces the traffic, the arm housing on the −X side (toward the road centre). Origin on the ground. */
function postGeo(): THREE.BufferGeometry {
  const b = new GeoBuilder('prop', 0.3, 0.25);
  const white = 0xf4f1ea, red = 0xd23a2c, black = 0x1d1f22;
  b.add(cyl(0.08, 0.09, 4.3, 10), white, { surf: 2 }, M(0, 2.15, 0));
  for (let k = 0; k < 5; k++) b.add(cyl(0.085, 0.085, 0.3, 10), red, { surf: 1 }, M(0, 0.45 + k * 0.7, 0));
  // crossbuck (X of two boards, red rims)
  for (const r of [0.62, -0.62]) {
    b.add(box(1.7, 0.24, 0.05), white, { surf: 1 }, M(0, 3.85, 0.1, 0, 0, r));
    b.add(box(1.72, 0.05, 0.06), red, { surf: 1 }, M(0, 3.85, 0.1, 0, 0, r));
  }
  // lamp bar, two hooded black lamp housings
  b.add(box(1.3, 0.12, 0.08), black, { surf: 2 }, M(0, 2.9, 0.06));
  for (const x of [-0.45, 0.45]) {
    b.add(cylZ(0.24, 0.14, 14), black, { surf: 1 }, M(x, 2.9, 0.12));
    b.add(cylZ(0.26, 0.22, 14), black, { surf: 1 }, M(x, 2.98, 0.24, 0, 0, 0, 1, 0.55, 1));
  }
  // barrier drive housing (yellow / black)
  b.add(box(0.5, 1.1, 0.45), 0xffc93c, { surf: 1 }, M(-0.42, 0.55, 0));
  b.add(box(0.52, 0.18, 0.47), black, { surf: 1 }, M(-0.42, 1.0, 0));
  return b.build();
}

function lampGeo(): THREE.BufferGeometry {
  const b = new GeoBuilder('prop', 0, 0);
  b.add(cylZ(0.17, 0.04, 14), 0xff3a28, { surf: 3, emit: 3 }, M(0, 0, 0));
  return b.build();
}

/** Barrier arm: pivot at the origin, the boom along −X (6.4 m), red / white stripes, a counterweight on +X. */
function armGeo(): THREE.BufferGeometry {
  const b = new GeoBuilder('prop', 0, 0);
  for (let k = 0; k < 8; k++) b.add(box(0.8, 0.13, 0.09), k % 2 ? 0xd23a2c : 0xf6f3ec, { surf: 1 }, M(-0.5 - k * 0.8, 0, 0));
  b.add(box(0.7, 0.32, 0.22), 0x3a3d42, { surf: 2 }, M(0.45, 0, 0));
  b.add(box(0.12, 0.12, 0.12), 0xff3a28, { surf: 3, emit: 3 }, M(-6.75, 0.1, 0));
  return b.build();
}

export class Crossings {
  readonly list: Crossing[] = [];
  readonly group = new THREE.Group();
  private deck: THREE.InstancedMesh;
  private posts: THREE.InstancedMesh;
  private lamps: THREE.InstancedMesh;
  private arms: THREE.InstancedMesh;
  /** Road-graph version each point was last checked against (0 = never). */
  private checked: Int32Array;
  private ignored: Uint8Array;
  private cursor = 0;
  private winA = 0;
  private winN = 0;
  private winT = 0;
  private t = 0;
  private readonly ax: number;
  private readonly ay: number;
  private readonly az: number;

  constructor(
    private ctx: GameContext,
    private track: Track,
    private earth: Earthworks,
    private mesh: TrackMesh,
    private onReprofile: (i0: number, r: number) => void,
  ) {
    this.ax = track.px[0];
    this.ay = track.py[0];
    this.az = track.pz[0];
    this.checked = new Int32Array(track.n);
    this.ignored = new Uint8Array(track.n);
    this.group.name = 'rails.crossings';
    this.group.userData.noOriginShift = true;
    this.group.userData.owner = 'rails';
    this.deck = railMesh(deckGeo(), CAP, 'rails.crossing.deck');
    this.posts = railMesh(postGeo(), CAP * 2, 'rails.crossing.posts');
    this.lamps = railMesh(lampGeo(), CAP * 4, 'rails.crossing.lamps');
    this.arms = railMesh(armGeo(), CAP * 2, 'rails.crossing.arms');
    const shadows = !!ctx.quality.current.shadows;
    this.posts.castShadow = this.arms.castShadow = shadows;
    this.group.add(this.deck, this.posts, this.lamps, this.arms);
  }

  /** Road surface height at ABSOLUTE (ax, az) near y (R01's streamed roads), or null. */
  private roadAt(ax: number, az: number, y: number): number | null {
    const hw = this.ctx.highways;
    if (!hw) return null;
    const off = this.ctx.origin.offset;
    try {
      const r = hw.roadHeightAt(ax - off.x, az - off.z, y);
      return r !== null && Number.isFinite(r) ? r : null;
    } catch {
      return null;
    }
  }

  private near = { s: 0, d2: 0 };

  /** focus: ABSOLUTE. */
  update(dt: number, focus: THREE.Vector3, trains: readonly Train[]): void {
    this.t += dt;
    const T = this.track;
    // the scan window: ±1.3 km of line around the focus (every 2 s)
    this.winT -= dt;
    if (this.winT <= 0) {
      this.winT = 2;
      const near = T.nearest(focus.x, focus.z, this.near);
      if (near.d2 < 1500 * 1500) {
        const i0 = Math.floor((T.wrap(near.s) / T.length) * T.n);
        this.winA = i0 - 130;
        this.winN = 261;
      } else this.winN = 0;
    }
    const ver = ((this.ctx.highways as unknown as { graphVersion?: number } | undefined)?.graphVersion ?? 0) + 1;
    // ASK-T1-mxr2b6oo (Z09-e): roadHeightAt in a fresh region fetches cold highway corridors: wait while an arrival
    // streams / was just revealed, then check against a 1.5 ms budget (was a fixed 24 per frame)
    if (this.winN > 0 && !this.ctx.streaming?.quiet) {
      const t0 = performance.now();
      for (let k = 0; k < 24 && performance.now() - t0 < 1.5; k++) {
        this.cursor = (this.cursor + 1) % this.winN;
        const i = T.idx(this.winA + this.cursor);
        if (this.checked[i] === ver || this.ignored[i]) continue;
        this.checked[i] = ver;
        this.check(i);
      }
    }
    this.animate(dt, trains);
  }

  private check(i: number): void {
    const T = this.track;
    for (const c of this.list) if (Math.abs(c.i - i) < 4 || Math.abs(c.i - i) > T.n - 4) return;
    const j = T.idx(i + 1);
    let road = this.roadAt(T.px[i], T.pz[i], T.py[i]);
    if (road === null) road = this.roadAt((T.px[i] + T.px[j]) / 2, (T.pz[i] + T.pz[j]) / 2, T.py[i]);
    if (road === null) return;
    const y = T.py[i];
    if (road < y - 6.5 || road > y + 2.5 || this.list.length >= CAP) {
      // passes under / over the line (or too many): leave it, never ask again here
      for (let d = -3; d <= 3; d++) this.ignored[T.idx(i + d)] = 1;
      return;
    }
    // centre the crossing on the run of road points
    let a = i, b = i;
    for (let d = 1; d <= 3; d++) if (this.roadAt(T.px[T.idx(i - d)], T.pz[T.idx(i - d)], y) !== null) a = i - d;
    for (let d = 1; d <= 3; d++) if (this.roadAt(T.px[T.idx(i + d)], T.pz[T.idx(i + d)], y) !== null) b = i + d;
    this.add(T.idx(Math.round((a + b) / 2)), road);
  }

  private add(i: number, roadY: number): void {
    const T = this.track;
    const target = roadY + 0.1;
    // the road's direction first: probe a circle around the crossing (doubled-angle mean = an axis)
    let sx = 0, sz = 0;
    const cx = T.px[i], cz = T.pz[i];
    for (let k = 0; k < 24; k++) {
      const a = (k / 24) * Math.PI * 2;
      if (this.roadAt(cx + Math.sin(a) * 15, cz + Math.cos(a) * 15, roadY) === null) continue;
      sx += Math.cos(2 * a);
      sz += Math.sin(2 * a);
    }
    const j = T.idx(i + 1);
    const yaw = Math.atan2(T.px[j] - T.px[i], T.pz[j] - T.pz[i]);
    const roadYaw = sx * sx + sz * sz > 0.01 ? Math.atan2(sz, sx) / 2 : yaw + Math.PI / 2;
    // a road running alongside the line is no crossing
    if (Math.abs(Math.sin(roadYaw - yaw)) < 0.42) {
      for (let d = -8; d <= 8; d++) this.ignored[T.idx(i + d)] = 1;
      return;
    }
    // dip (or lift) the line to the road: ±3.5 % ramps
    const R = Math.ceil(Math.abs(T.py[i] - target) / (0.035 * 10)) + 2;
    const E = this.earth;
    for (let d = -R; d <= R; d++) {
      const q = T.idx(i + d);
      const dist = Math.abs(d) * 10;
      const lo = target - 0.035 * dist, hi = target + 0.035 * dist;
      const y = Math.max(lo, Math.min(hi, T.py[q]));
      if (y === T.py[q]) continue;
      T.py[q] = y;
      if (T.closed && q === 0) T.py[T.n] = y;
      T.line.points[q * 3 + 1] = y;
      // earthworks follow (lower fill → shorter slopes; the feet are taken at the centre ground)
      const fill = Math.max(0, y - EARTH_TOP - E.ground[q]);
      E.reach[q] = Math.min(40, EARTH_HALF + 1.6 * fill + 0.8);
      E.sideL[q] = Math.min(E.sideL[q], E.ground[q]);
      E.sideR[q] = Math.min(E.sideR[q], E.ground[q]);
    }
    // the two posts: the right shoulder of each approach, facing the traffic (ground = the road beside them)
    const post = new Float64Array(8);
    for (let k = 0; k < 2; k++) {
      const sd = k ? -1 : 1;
      const ux = Math.sin(roadYaw) * sd, uz = Math.cos(roadYaw) * sd; // traffic direction
      const rx = -uz, rz = ux; // its right
      const px = cx - ux * 10 + rx * 5.4, pz = cz - uz * 10 + rz * 5.4;
      const road = this.roadAt(px - rx * 1.5, pz - rz * 1.5, target);
      post[k * 4] = px;
      post[k * 4 + 1] = road ?? target - 0.1;
      post[k * 4 + 2] = pz;
      post[k * 4 + 3] = Math.atan2(-ux, -uz);
    }
    this.list.push({ i, s: T.cum[i], x: cx, y: target, z: cz, yaw, roadYaw, arm: 0, active: false, clearT: 99, post });
    T.line.crossings.push(T.cum[i]);
    this.mesh.reprofile();
    this.onReprofile(i, R * 10 + 20);
  }

  /** Arms, lamps, events, horns; instance matrices (≤ 16 crossings: written every frame). */
  private animate(dt: number, trains: readonly Train[]): void {
    const off = this.ctx.origin.offset;
    this.group.position.set(this.ax - off.x, this.ay, this.az - off.z);
    const T = this.track;
    let nd = 0, np = 0, nl = 0, na = 0;
    const blink = Math.floor(this.t * 1.6) % 2;
    for (const c of this.list) {
      let coming = false;
      for (const t of trains) {
        if (t.track !== T || t.derailed) continue;
        const ahead = T.ahead(t.s, c.s, t.dir); // crossing ahead of the front
        const onIt = T.ahead(t.s - t.dir * t.totalLen, c.s, t.dir) <= t.totalLen;
        if ((ahead < 700 && t.v > 1) || onIt) coming = true;
        // the driver sounds the horn ~400 m out (once per pass)
        if (ahead < 420 && ahead > 300 && t.v > 6 && t.ai && t.hornT <= 0 && t.honkCd <= 8) {
          t.hornT = 2.4;
          t.honkCd = 12;
        }
      }
      if (coming && !c.active) {
        _p.set(c.x - off.x, c.y, c.z - off.z);
        this.ctx.events.emit('rails.crossing', { position: _p });
      }
      c.active = coming;
      c.clearT = coming ? 0 : c.clearT + dt;
      const want = coming || c.clearT < 2 ? 1 : 0;
      c.arm += Math.sign(want - c.arm) * Math.min(Math.abs(want - c.arm), dt / (want ? 4 : 3));
      // deck along the track
      _q.setFromEuler(_e.set(0, c.yaw, 0));
      _p.set(c.x - this.ax, c.y - this.ay, c.z - this.az);
      this.deck.setMatrixAt(nd++, _m.compose(_p, _q, _s));
      // posts (both approaches), lamps alternating while a train comes, the arms
      for (let k = 0; k < 2; k++) {
        const P = c.post;
        _q.setFromEuler(_e.set(0, P[k * 4 + 3], 0));
        _p.set(P[k * 4] - this.ax, P[k * 4 + 1] - this.ay, P[k * 4 + 2] - this.az);
        _m.compose(_p, _q, _s);
        this.posts.setMatrixAt(np++, _m);
        if (c.active || c.arm > 0.05) {
          _m2.makeTranslation(blink ? 0.45 : -0.45, 2.9, 0.2);
          this.lamps.setMatrixAt(nl++, _m2.premultiply(_m));
        }
        // arm: pivot at the housing top, raised = −80° about the post's z
        _q.setFromEuler(_e.set(0, 0, -1.4 * (1 - c.arm)));
        _m2.compose(_v.set(-0.42, 1.05, 0.3), _q, _s);
        this.arms.setMatrixAt(na++, _m2.premultiply(_m));
      }
    }
    this.deck.count = nd;
    this.posts.count = np;
    this.lamps.count = nl;
    this.arms.count = na;
    this.deck.visible = nd > 0;
    this.posts.visible = np > 0;
    this.lamps.visible = nl > 0;
    this.arms.visible = na > 0;
    if (nd) setUpdateRange(this.deck.instanceMatrix, nd * 16);
    if (np) setUpdateRange(this.posts.instanceMatrix, np * 16);
    if (nl) setUpdateRange(this.lamps.instanceMatrix, nl * 16);
    if (na) setUpdateRange(this.arms.instanceMatrix, na * 16);
  }

  dispose(): void {
    this.group.removeFromParent();
    for (const m of [this.deck, this.posts, this.lamps, this.arms]) {
      m.geometry.dispose();
      m.dispose();
    }
  }
}
