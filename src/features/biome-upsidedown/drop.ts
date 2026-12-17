import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { G, groups, RAPIER as R } from '../../core/Physics';
import { len2 } from '../../core/math';
import type { GameContext } from '../../game/contracts';
import type { CeilPeak } from '../../terrain/gen/ceiling';
import type { Ceiling } from './ceiling';
import { ROOT_OWNER } from './ceiling';
import { UC } from './config';
import { spikeGeometry } from './geo';

/**
 * B24 · the stalactite drop. A hanging peak whose root broke detaches with a crack that echoes off the ceiling, drops
 * (accelerating, a slow twist), and IMPALES the meadow tip-first: a huge blast + shockwave at the tip, a crater, a dust
 * ring racing out, slow motion if you are close. It drives `UC.impale` of its length into the ground, snaps where it
 * enters, and the rest of the spike TOPPLES sideways about the break (rod dynamics, sped up × toppleBoost), slams down
 * along its whole length (a trench, a line of dust, crush damage) and stays: two pieces with hull colliders (drive up
 * the fallen spike, land a plane on it). ≤ 4 drops kept (the oldest goes), all until a world restore.
 */

type Phase = 'fall' | 'impale' | 'topple' | 'down';

interface Drop {
  pk: CeilPeak;
  phase: Phase;
  t: number;
  /** Root (top) y of the whole spike while it falls (m), its speed (m/s), the twist (rad). */
  y: number;
  vy: number;
  twist: number;
  /** Ground under the tip (m), impale target depth (m), impaled so far (m). */
  ground: number;
  depth: number;
  sunk: number;
  /** Break point share of the length (t = 0 root … 1 tip). */
  split: number;
  whole: THREE.Mesh | null;
  lower: THREE.Mesh | null;
  upper: THREE.Mesh | null;
  /** Topple: angle, speed, horizontal direction, end angle. */
  th: number;
  om: number;
  dx: number;
  dz: number;
  thEnd: number;
  cols: RAPIER.Collider[];
  groanT: number;
}

const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _qy = new THREE.Quaternion();
const _ax = new THREE.Vector3();
const _y = new THREE.Vector3(0, 1, 0);

export class SpikeDrops {
  readonly drops: Drop[] = [];
  private whole: THREE.BufferGeometry | null = null;
  readonly stats = { dropped: 0, impacts: 0, live: 0 };
  /** Set by the system: sounds, dust, shakes. */
  onCrack: ((at: THREE.Vector3, size: number) => void) | null = null;
  onImpact: ((at: THREE.Vector3, pk: CeilPeak, close: boolean) => void) | null = null;
  onSlam: ((a: THREE.Vector3, b: THREE.Vector3, pk: CeilPeak) => void) | null = null;
  onGroan: ((at: THREE.Vector3, size: number) => void) | null = null;

  constructor(
    readonly ctx: GameContext,
    readonly ceil: Ceiling,
  ) {}

  private geo(): THREE.BufferGeometry {
    return (this.whole ??= spikeGeometry(20, 26));
  }

  private mesh(g: THREE.BufferGeometry, name: string): THREE.Mesh {
    const m = new THREE.Mesh(g, this.ceil.mat);
    m.name = `upsidedown.spike.${name}`;
    m.userData.owner = 'upsidedown';
    m.frustumCulled = false;
    this.ctx.engine.scene.add(m);
    return m;
  }

  /** Start the drop of a peak (already hidden by the ceiling). */
  start(pk: CeilPeak): void {
    if (pk.kind === 3) return;
    while (this.drops.length >= 4) this.remove(this.drops.shift()!);
    const o = this.ctx.origin.offset;
    let ground = 150;
    try {
      ground = this.ctx.world.groundHeightAt(pk.ax - o.x, pk.az - o.z);
    } catch {
      /* streaming */
    }
    const d: Drop = {
      pk,
      phase: 'fall',
      t: 0,
      y: pk.rootY,
      vy: 0,
      twist: 0,
      ground,
      depth: pk.len * UC.impale,
      sunk: 0,
      split: 0.74 + Math.random() * 0.08,
      whole: this.mesh(this.geo(), 'whole'),
      lower: null,
      upper: null,
      th: 0,
      om: 0,
      dx: 1,
      dz: 0,
      thEnd: 1.5,
      cols: [],
      groanT: 0,
    };
    this.place(d);
    this.drops.push(d);
    this.stats.dropped++;
    _v.set(pk.ax - o.x, pk.rootY - pk.len * 0.05, pk.az - o.z);
    this.onCrack?.(_v, pk.len);
    // rock shards rain from the torn root
    try {
      this.ctx.damage?.debris.burst(_v.clone(), { count: 14, size: 9, look: 'stone', speed: 22 });
    } catch {
      /* pool full */
    }
  }

  private place(d: Drop): void {
    const o = this.ctx.origin.offset;
    const pk = d.pk;
    if (d.whole) {
      d.whole.position.set(pk.ax - o.x, d.y, pk.az - o.z);
      d.whole.quaternion.setFromAxisAngle(_y, pk.yaw + d.twist);
      d.whole.scale.set(pk.rootR, pk.len, pk.rootR);
    }
  }

  update(dt: number): void {
    const o = this.ctx.origin.offset;
    let live = 0;
    for (const d of this.drops) {
      const pk = d.pk;
      if (d.phase === 'fall') {
        live++;
        d.t += dt;
        d.vy -= 9.81 * UC.dropG * dt;
        d.y += d.vy * dt;
        d.twist += dt * 0.025;
        if (d.y - pk.len <= d.ground) {
          d.y = d.ground + pk.len;
          d.phase = 'impale';
          d.t = 0;
          this.impact(d);
        }
        this.place(d);
      } else if (d.phase === 'impale') {
        live++;
        d.t += dt;
        // drives in fast, stops hard (ease-out over 0.7 s)
        const k = Math.min(1, d.t / 0.7);
        const s = d.depth * (1 - (1 - k) * (1 - k) * (1 - k));
        d.y += d.sunk - s;
        d.sunk = s;
        this.place(d);
        if (k >= 1) this.split(d);
      } else if (d.phase === 'topple') {
        live++;
        const L = pk.len * d.split;
        const kk = ((3 * 9.81) / (2 * L)) * UC.toppleBoost;
        d.om += kk * Math.sin(d.th) * dt;
        d.th += d.om * dt;
        if ((d.groanT -= dt) <= 0) {
          d.groanT = 2.5;
          this.onGroan?.(this.breakPoint(d, _w), pk.len);
        }
        if (d.th >= d.thEnd) {
          d.th = d.thEnd;
          this.poseUpper(d);
          this.slam(d);
        } else this.poseUpper(d);
      }
    }
    this.stats.live = live;
    void o;
  }

  /** The break point (LOCAL) where the spike enters the ground. */
  private breakPoint(d: Drop, out: THREE.Vector3): THREE.Vector3 {
    const o = this.ctx.origin.offset;
    return out.set(d.pk.ax - o.x, d.y - d.pk.len * d.split, d.pk.az - o.z);
  }

  private impact(d: Drop): void {
    const pk = d.pk;
    const o = this.ctx.origin.offset;
    const at = new THREE.Vector3(pk.ax - o.x, d.ground + 4, pk.az - o.z);
    this.stats.impacts++;
    const cam = this.ctx.engine.camera.position;
    const close = len2(cam.x - at.x, cam.z - at.z) < 7000;
    try {
      this.ctx.fx.blast?.({ position: at, tier: pk.len > 1500 ? 'nuke' : 'huge', radius: pk.rootR * 0.9, source: 'upsidedown.spike', sourceRef: ROOT_OWNER, fires: false });
    } catch {
      /* fx off */
    }
    try {
      this.ctx.terrain?.addModifier?.({ kind: 'crater', ax: pk.ax, az: pk.az, r: pk.rootR * 0.75, depth: 18 + pk.len * 0.01, source: 'upsidedown' });
    } catch {
      /* no W06 */
    }
    this.onImpact?.(at, pk, close);
  }

  /** Snap at the ground: the impaled lower piece stays, the upper piece starts to topple. */
  private split(d: Drop): void {
    const pk = d.pk;
    if (d.whole) {
      d.whole.removeFromParent();
      d.whole = null;
    }
    d.lower = this.mesh(spikeGeometry(20, 8, d.split, 1), 'lower');
    d.upper = this.mesh(spikeGeometry(20, 20, 0, d.split), 'upper');
    const o = this.ctx.origin.offset;
    d.lower.position.set(pk.ax - o.x, d.y, pk.az - o.z);
    d.lower.quaternion.setFromAxisAngle(_y, pk.yaw + d.twist);
    d.lower.scale.set(pk.rootR, pk.len, pk.rootR);
    // topple away from the camera (the best view), a little random
    const cam = this.ctx.engine.camera.position;
    let dx = pk.ax - o.x - cam.x;
    let dz = pk.az - o.z - cam.z;
    const l = len2(dx, dz) || 1;
    const a = Math.atan2(dz / l, dx / l) + (Math.random() - 0.5) * 1.2;
    dx = Math.cos(a);
    dz = Math.sin(a);
    d.dx = dx;
    d.dz = dz;
    d.th = 0.05;
    d.om = 0.04;
    // lying angle: the root end touches the ground out along dir
    const L = pk.len * d.split;
    const by = d.y - pk.len * d.split;
    let gEnd = d.ground;
    try {
      gEnd = this.ctx.world.groundHeightAt(pk.ax - o.x + dx * L, pk.az - o.z + dz * L);
    } catch {
      /* streaming */
    }
    const c = Math.max(-0.99, Math.min(0.99, (gEnd + pk.rootR * 0.6 - by) / L));
    d.thEnd = Math.acos(c);
    d.phase = 'topple';
    d.groanT = 0;
    this.poseUpper(d);
    this.onCrack?.(this.breakPoint(d, _w).clone(), pk.len * 0.6);
  }

  private poseUpper(d: Drop): void {
    const U = d.upper;
    if (!U) return;
    const pk = d.pk;
    // rotation: topple about the horizontal axis ⟂ dir (up → dir), then the spike's own yaw
    _ax.set(d.dz, 0, -d.dx);
    _q.setFromAxisAngle(_ax, d.th);
    _qy.setFromAxisAngle(_y, pk.yaw + d.twist);
    U.quaternion.multiplyQuaternions(_q, _qy);
    // world = pivot + Q·(S·v − S·vp), vp = (0, −split, 0)
    const piv = this.breakPoint(d, _w);
    _v.set(0, pk.len * d.split, 0).applyQuaternion(U.quaternion);
    U.position.copy(piv).add(_v);
    U.scale.set(pk.rootR, pk.len, pk.rootR);
  }

  private slam(d: Drop): void {
    d.phase = 'down';
    const pk = d.pk;
    const piv = this.breakPoint(d, new THREE.Vector3());
    const L = pk.len * d.split;
    const end = new THREE.Vector3(piv.x + d.dx * L * Math.sin(d.th), 0, piv.z + d.dz * L * Math.sin(d.th));
    try {
      end.y = this.ctx.world.groundHeightAt(end.x, end.z);
    } catch {
      end.y = d.ground;
    }
    const o = this.ctx.origin.offset;
    // a trench along it + crush damage down its length
    try {
      this.ctx.terrain?.addModifier?.({ kind: 'trench', ax: piv.x + o.x, az: piv.z + o.z, dirX: d.dx, dirZ: d.dz, len: L * Math.sin(d.th), r: pk.rootR * 0.35, depth: 8, source: 'upsidedown' });
    } catch {
      /* no W06 */
    }
    const steps = 5;
    for (let i = 1; i <= steps; i++) {
      const k = i / (steps + 1);
      _v.lerpVectors(piv, end, k);
      try {
        this.ctx.damage?.apply({ position: _v.clone(), radius: pk.rootR * (0.5 + 0.5 * k), impulse: 40, kind: 'crush', source: 'upsidedown.spike', sourceRef: ROOT_OWNER });
      } catch {
        /* D01 off */
      }
    }
    this.onSlam?.(piv, end, pk);
    this.addColliders(d);
  }

  private addColliders(d: Drop): void {
    for (const m of [d.lower, d.upper]) {
      if (!m) continue;
      m.updateMatrixWorld(true);
      const P = m.geometry.getAttribute('position');
      const pts = new Float32Array(P.count * 3);
      for (let i = 0; i < P.count; i++) {
        _v.set(P.getX(i), P.getY(i), P.getZ(i)).applyMatrix4(m.matrixWorld);
        pts[i * 3] = _v.x;
        pts[i * 3 + 1] = _v.y;
        pts[i * 3 + 2] = _v.z;
      }
      const desc = R.ColliderDesc.convexHull(pts);
      if (!desc) continue;
      desc.setCollisionGroups(groups(G.WORLD)).setFriction(0.9);
      const c = this.ctx.physics.world.createCollider(desc);
      this.ctx.physics.tag(c, { kind: 'building', material: 'rock', data: { upsidedown: 'fallenSpike' } });
      d.cols.push(c);
    }
  }

  private remove(d: Drop): void {
    for (const m of [d.whole, d.lower, d.upper]) {
      if (!m) continue;
      m.removeFromParent();
      if (m.geometry !== this.whole) m.geometry.dispose();
    }
    d.whole = d.lower = d.upper = null;
    for (const c of d.cols) this.ctx.physics.removeCollider(c);
    d.cols.length = 0;
  }

  /** Where the newest drop is (LOCAL), for the camera / director. */
  focus(out: THREE.Vector3): THREE.Vector3 | null {
    const d = this.drops[this.drops.length - 1];
    if (!d) return null;
    const m = d.upper ?? d.whole ?? d.lower;
    if (!m) return null;
    return out.copy(m.position);
  }

  /** Hide fallen spikes far away (they stay in the list). */
  cull(fx: number, fz: number): void {
    for (const d of this.drops) {
      const vis = len2(d.pk.ax - fx, d.pk.az - fz) < 40000;
      for (const m of [d.whole, d.lower, d.upper]) if (m) m.visible = vis;
    }
  }

  clear(): void {
    for (const d of this.drops) this.remove(d);
    this.drops.length = 0;
  }

  dispose(): void {
    this.clear();
    this.whole?.dispose();
    this.whole = null;
  }
}
