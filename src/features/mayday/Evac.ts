import * as THREE from 'three';
import type { AvatarGroupHandle, GameContext } from '../../game/contracts';
import type { PlaneVisual } from '../../plane/types';
import '../ragdolls/types';
import { sharedStandard } from '../../core/materials';
import { len2 } from '../../core/math';
import { MCFG } from './config';

/** Person states. */
const enum P {
  Off,
  Wait, // inside, queued at a door
  Slide, // going down the slide
  Run, // running to the muster point
  Safe, // at the muster point
  Wing, // standing on a wing (ditching)
  Raft, // in a life raft (ditching)
  Gone, // caught (ragdoll) or lost
}

interface Person {
  st: P;
  door: number;
  t: number;
  x: number;
  y: number;
  z: number;
  yaw: number;
  speed: number;
  tx: number;
  tz: number;
  gy: number;
  gyT: number;
  clip: string;
  /** wing spot (root space) / raft index */
  wx: number;
  wz: number;
  side: number;
  raft: number;
}

interface Door {
  /** Sill point in its part's local space, outward direction (part local), part object. */
  local: THREE.Vector3;
  out: THREE.Vector3;
  part: THREE.Object3D;
  side: number;
  /** World (LOCAL coords) door point and slide foot this frame. */
  w: THREE.Vector3;
  foot: THREE.Vector3;
  inflate: number;
  delay: number;
  next: number;
}

const MAX_DOORS = 8;
const MAX_RAFTS = 4;
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _s = new THREE.Vector3();
const _p = new THREE.Vector3();
const _d = new THREE.Vector3();
const _y = new THREE.Vector3(0, 1, 0);
const _one = new THREE.Vector3(1, 1, 1);
const _w = new THREE.Vector3();

/** A unit slide: bed + two side tubes along +Z (0..1), 1.9 m wide, inflated yellow. */
function slideGeometry(): THREE.BufferGeometry {
  const bed = new THREE.BoxGeometry(1.5, 0.22, 1, 1, 1, 1);
  bed.translate(0, -0.05, 0.5);
  const tubeL = new THREE.CylinderGeometry(0.28, 0.28, 1, 8, 1);
  tubeL.rotateX(Math.PI / 2);
  tubeL.translate(0.86, 0.12, 0.5);
  const tubeR = tubeL.clone();
  tubeR.translate(-1.72, 0, 0);
  const parts = [bed, tubeL, tubeR];
  // merge by hand (non-indexed concat)
  const geos = parts.map((g) => g.toNonIndexed());
  let n = 0;
  for (const g of geos) n += g.getAttribute('position').count;
  const pos = new Float32Array(n * 3), nor = new Float32Array(n * 3);
  let o = 0;
  for (const g of geos) {
    pos.set(g.getAttribute('position').array as Float32Array, o * 3);
    nor.set(g.getAttribute('normal').array as Float32Array, o * 3);
    o += g.getAttribute('position').count;
    g.dispose();
  }
  for (const g of parts) g.dispose();
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  return out;
}

/**
 * T7-N05 · the evacuation: up to 8 inflatable slides (ONE instanced mesh, inflating with an overshoot over 1.5 s), the
 * cabin crowd (ONE npcs.createAvatarGroup: ≤ 120 desktop / 40 phone) going down the slides and running to a muster
 * point 150 m upwind; on water they stand on the wings, then take to the life rafts (one more instanced mesh). The
 * final blast throws whoever is still close (C03 ragdolls) and counts them. LOCAL coordinates, shifted on originShift.
 */
export class Evac {
  private group: AvatarGroupHandle | null = null;
  private tried = false;
  private slides: THREE.InstancedMesh | null = null;
  private rafts: THREE.InstancedMesh | null = null;
  private readonly people: Person[] = [];
  private readonly doors: Door[] = [];
  private readonly raftPos: THREE.Vector3[] = [];
  private visual: PlaneVisual | null = null;
  private n = 0;
  active = false;
  water = false;
  waterY = 0;
  t = 0;
  /** avatars out (safe), caught by the blast, never out */
  out = 0;
  caught = 0;
  inside = 0;
  private musterX = 0;
  private musterZ = 0;
  private offShift: (() => void) | null = null;

  constructor(private ctx: GameContext) {
    this.offShift = ctx.events.on('originShift', ({ delta }) => {
      for (const p of this.people) {
        p.x -= delta.x;
        p.z -= delta.z;
        p.tx -= delta.x;
        p.tz -= delta.z;
      }
      this.musterX -= delta.x;
      this.musterZ -= delta.z;
      for (const r of this.raftPos) {
        r.x -= delta.x;
        r.z -= delta.z;
      }
    });
  }

  get cap(): number {
    const mob = this.ctx.quality.isMobile || this.ctx.quality.level === 'low';
    return mob ? MCFG.crowdPhone : this.ctx.quality.level === 'medium' ? Math.round((MCFG.crowdDesktop + MCFG.crowdPhone) / 2) : MCFG.crowdDesktop;
  }

  private ensure(): boolean {
    if (this.tried) return !!this.group;
    this.tried = true;
    const N = this.cap;
    const looks = Array.from({ length: N }, (_, i) => (i % 9 === 4 ? 'hostess' : 'passenger') as 'passenger' | 'hostess');
    try {
      this.group = this.ctx.npcs.createAvatarGroup?.(looks, 0x3a7d) ?? null;
    } catch {
      this.group = null;
    }
    if (this.group) {
      const o = this.group.object;
      o.userData.noOriginShift = true;
      o.userData.owner = 'mayday';
      o.visible = false;
      for (let i = 0; i < N; i++) this.group.hide(i);
      this.ctx.engine.scene.add(o);
    }
    for (let i = 0; i < N; i++) {
      this.people.push({ st: P.Off, door: 0, t: 0, x: 0, y: 0, z: 0, yaw: 0, speed: 4, tx: 0, tz: 0, gy: 0, gyT: 0, clip: '', wx: 0, wz: 0, side: 1, raft: 0 });
    }
    const sm = sharedStandard({ color: 0xffc23a, roughness: 0.55, metalness: 0 });
    this.slides = new THREE.InstancedMesh(slideGeometry(), sm, MAX_DOORS);
    this.slides.count = 0;
    this.slides.frustumCulled = false;
    this.slides.userData.owner = 'mayday';
    this.slides.userData.noOriginShift = true; // matrices written in LOCAL world space every frame
    this.slides.castShadow = false;
    this.ctx.engine.scene.add(this.slides);
    const rg = new THREE.TorusGeometry(1.5, 0.42, 6, 14);
    rg.rotateX(Math.PI / 2);
    const rm = sharedStandard({ color: 0xff6a1f, roughness: 0.6, metalness: 0 });
    this.rafts = new THREE.InstancedMesh(rg, rm, MAX_RAFTS);
    this.rafts.count = 0;
    this.rafts.frustumCulled = false;
    this.rafts.userData.owner = 'mayday';
    this.rafts.userData.noOriginShift = true;
    this.ctx.engine.scene.add(this.rafts);
    for (let i = 0; i < MAX_RAFTS; i++) this.raftPos.push(new THREE.Vector3());
    return !!this.group;
  }

  /** Warm-up template (slide + raft materials) for the predictive prewarm. */
  warmObjects(): THREE.Material[] {
    return [sharedStandard({ color: 0xffc23a, roughness: 0.55, metalness: 0 }), sharedStandard({ color: 0xff6a1f, roughness: 0.6, metalness: 0 })];
  }

  /**
   * Open the doors of this wreck: the slides inflate (land) or the rafts (water at waterY), `count` people come out.
   * windX/windZ: the muster point lies upwind.
   */
  start(visual: PlaneVisual, count: number, water: boolean, waterY: number): void {
    this.ensure();
    this.stop();
    this.visual = visual;
    this.water = water;
    this.waterY = waterY;
    this.active = true;
    this.t = 0;
    this.out = this.caught = this.inside = 0;
    visual.root.updateMatrixWorld(true);
    // doors (root space → part local)
    this.doors.length = 0;
    const cab = visual.cabin;
    const L = visual.dims.length;
    const zs: number[] = [];
    let floorY = -0.4;
    if (cab) {
      floorY = cab.floorY;
      const f = cab.frontZ - 1.6, r = cab.rearZ + 1.6, mid = (cab.frontZ + cab.rearZ) * 0.5;
      zs.push(f, mid + L * 0.06, mid - L * 0.06, r);
    } else zs.push(L * 0.25, -L * 0.15);
    for (const z of zs) {
      for (const side of [1, -1]) {
        if (this.doors.length >= MAX_DOORS) break;
        let hw = Math.max(1, visual.dims.span * 0.04);
        let partName = 'fuselageCenter';
        if (cab) {
          const k = Math.max(0, Math.min(cab.halfW.length - 1, Math.round((z - cab.rearZ) / cab.step)));
          hw = cab.halfW[k] + 0.25;
          for (const s of cab.sections) if (z >= Math.min(s.z0, s.z1) && z <= Math.max(s.z0, s.z1)) partName = s.part;
        }
        const part = visual.partByName[partName] ?? visual.partByName.fuselageCenter ?? visual.parts[0];
        if (!part) continue;
        _p.set(hw * side, floorY, z);
        visual.root.localToWorld(_p);
        const local = part.object.worldToLocal(_p.clone());
        _d.set(side, 0, 0).transformDirection(visual.root.matrixWorld);
        const outW = _d.clone();
        // outward direction in part space
        const inv = new THREE.Matrix4().copy(part.object.matrixWorld).invert();
        const out = outW.transformDirection(inv);
        this.doors.push({ local, out, part: part.object, side, w: new THREE.Vector3(), foot: new THREE.Vector3(), inflate: 0, delay: this.doors.length * 0.25 + Math.random() * 0.3, next: 1.6 + this.doors.length * 0.2 });
      }
    }
    // muster point: upwind of the wreck (else off the door side)
    visual.root.getWorldPosition(_w);
    const wind = this.ctx.env.wind;
    let mx = wind ? -wind.x : 0, mz = wind ? -wind.z : 0;
    let ml = len2(mx, mz);
    if (ml < 0.5) {
      _d.set(1, 0, 0).transformDirection(visual.root.matrixWorld);
      mx = _d.x;
      mz = _d.z;
      ml = len2(mx, mz) || 1;
    }
    this.musterX = _w.x + (mx / ml) * MCFG.musterM;
    this.musterZ = _w.z + (mz / ml) * MCFG.musterM;
    // people
    const N = Math.min(this.people.length, Math.max(1, count));
    this.n = N;
    for (let i = 0; i < this.people.length; i++) {
      const p = this.people[i];
      p.st = i < N ? P.Wait : P.Off;
      p.door = this.doors.length ? i % this.doors.length : 0;
      p.t = 0;
      p.clip = '';
      p.speed = 3.2 + Math.random() * 2.4;
      p.gyT = 0;
      p.side = this.doors[p.door]?.side ?? 1;
      p.raft = i % MAX_RAFTS;
      // wing spot (root space): along the span, a little behind the leading edge
      p.wx = p.side * (2.5 + Math.random() * visual.dims.span * 0.3);
      p.wz = -1 + Math.random() * 3;
      this.group?.hide(i);
    }
    this.inside = N;
    if (this.group) this.group.object.visible = true;
    if (this.slides) this.slides.count = water ? 0 : this.doors.length;
    if (this.rafts) {
      this.rafts.count = water ? MAX_RAFTS : 0;
      for (let r = 0; r < MAX_RAFTS; r++) {
        const side = r % 2 ? -1 : 1;
        _p.set(side * (visual.dims.span * 0.38 + 3), 0, (r < 2 ? 1 : -1) * visual.dims.length * 0.18);
        visual.root.localToWorld(_p);
        this.raftPos[r].set(_p.x, waterY, _p.z);
      }
    }
  }

  /** People still inside / in the doors (not out yet). */
  get waiting(): number {
    return this.inside;
  }

  update(dt: number, flood: number): void {
    if (!this.active || !this.visual || !this.group) return;
    this.t += dt;
    const g = this.group;
    const t = this.t;
    // doors + slides
    for (let i = 0; i < this.doors.length; i++) {
      const d = this.doors[i];
      d.part.updateWorldMatrix(true, false);
      d.w.copy(d.local).applyMatrix4(d.part.matrixWorld);
      _d.copy(d.out).transformDirection(d.part.matrixWorld);
      _d.y = 0;
      const dl = _d.length() || 1;
      _d.multiplyScalar(1 / dl);
      let gy = d.w.y - 4;
      try {
        const g0 = this.ctx.world.groundHeightAt(d.w.x + _d.x * 6, d.w.z + _d.z * 6);
        if (Number.isFinite(g0)) gy = g0;
      } catch {
        /* keep */
      }
      const h = Math.max(0.4, d.w.y - gy);
      const run = h / Math.tan(0.62);
      d.foot.set(d.w.x + _d.x * run, gy, d.w.z + _d.z * run);
      const k = Math.max(0, t - d.delay) / 1.5;
      // inflate with an overshoot
      d.inflate = k <= 0 ? 0.02 : k >= 1 ? 1 : Math.min(1.12, 1 - Math.cos(k * Math.PI * 1.15) * Math.exp(-k * 2.2) * 0.98 + 0.02);
      if (this.slides && !this.water) {
        const len = Math.sqrt(h * h + run * run);
        _e.set(Math.atan2(h, run), Math.atan2(_d.x, _d.z), 0);
        _q.setFromEuler(_e);
        const inf = Math.max(0.02, d.inflate);
        _s.set(inf, inf, len * Math.min(1, inf + 0.05));
        _m.compose(d.w, _q, _s);
        this.slides.setMatrixAt(i, _m);
      }
    }
    if (this.slides && !this.water) this.slides.instanceMatrix.needsUpdate = true;
    // rafts drift on the water
    if (this.rafts && this.water) {
      for (let r = 0; r < MAX_RAFTS; r++) {
        const rp = this.raftPos[r];
        const inf = Math.min(1, Math.max(0.02, (t - 4 - r * 0.6) / 1.5));
        rp.y = this.waterY + 0.15 + Math.sin(t * 1.3 + r) * 0.12;
        rp.x += Math.sin(t * 0.1 + r) * 0.08 * dt;
        _q.setFromAxisAngle(_y, r + t * 0.05);
        _s.set(inf, inf, inf);
        _m.compose(rp, _q, _s);
        this.rafts.setMatrixAt(r, _m);
      }
      this.rafts.instanceMatrix.needsUpdate = true;
    }
    // people
    const root = this.visual.root;
    let inside = 0;
    for (let i = 0; i < this.n; i++) {
      const p = this.people[i];
      const d = this.doors[p.door];
      if (p.st === P.Wait) {
        inside++;
        if (!d || d.inflate < 0.95 || t < d.next) continue;
        d.next = t + 0.75 + Math.random() * 0.4;
        p.st = this.water ? P.Wing : P.Slide;
        p.t = 0;
        this.play(i, this.water ? 'walk' : 'sit');
      } else if (p.st === P.Slide && d) {
        p.t += dt / 1.3;
        const k = Math.min(1, p.t);
        p.x = d.w.x + (d.foot.x - d.w.x) * k;
        p.y = d.w.y + (d.foot.y - d.w.y) * k + 0.25;
        p.z = d.w.z + (d.foot.z - d.w.z) * k;
        p.yaw = Math.atan2(d.foot.x - d.w.x, d.foot.z - d.w.z);
        if (k >= 1) {
          p.st = P.Run;
          p.tx = this.musterX + (Math.random() - 0.5) * 40;
          p.tz = this.musterZ + (Math.random() - 0.5) * 40;
          p.gy = d.foot.y;
          this.play(i, 'run', p.speed / 4.2);
        }
      } else if (p.st === P.Run) {
        const dx = p.tx - p.x, dz = p.tz - p.z;
        const l = len2(dx, dz);
        if (l < 1.5) {
          p.st = P.Safe;
          this.out++;
          this.play(i, Math.random() < 0.35 ? 'cheer' : 'idle');
        } else {
          const s = Math.min(l, p.speed * dt);
          p.x += (dx / l) * s;
          p.z += (dz / l) * s;
          p.yaw = Math.atan2(dx, dz);
          p.gyT -= dt;
          if (p.gyT <= 0) {
            p.gyT = 0.3 + (i % 7) * 0.03;
            try {
              const gg = this.ctx.world.groundHeightAt(p.x, p.z);
              if (Number.isFinite(gg)) p.gy = gg;
            } catch {
              /* keep */
            }
          }
          p.y += (p.gy - p.y) * Math.min(1, dt * 8);
        }
      } else if (p.st === P.Wing) {
        // walk out onto the wing (root space spot), stand there while it floats
        p.t += dt / 2.2;
        const k = Math.min(1, p.t);
        _p.set(p.wx * k, 0.35, p.wz);
        root.localToWorld(_p);
        if (d && k < 1) {
          p.x = d.w.x + (_p.x - d.w.x) * k;
          p.y = d.w.y + (_p.y - d.w.y) * k;
          p.z = d.w.z + (_p.z - d.w.z) * k;
        } else {
          p.x = _p.x;
          p.y = _p.y;
          p.z = _p.z;
        }
        _d.set(p.side, 0, 0).transformDirection(root.matrixWorld);
        p.yaw = Math.atan2(_d.x, _d.z);
        if (k >= 1 && p.clip !== 'idle') this.play(i, 'idle');
        if (flood > 0.55 && t > 8) {
          p.st = P.Raft;
          p.t = 0;
          this.out++;
          this.play(i, 'walk');
        }
      } else if (p.st === P.Raft) {
        const rp = this.raftPos[p.raft];
        p.t += dt / 2.5;
        const k = Math.min(1, p.t);
        const ang = (i * 2.399) % (Math.PI * 2);
        const tx = rp.x + Math.cos(ang) * 1.1, tz = rp.z + Math.sin(ang) * 1.1;
        p.x += (tx - p.x) * Math.min(1, k * 0.6 + dt * 2);
        p.z += (tz - p.z) * Math.min(1, k * 0.6 + dt * 2);
        p.y += (rp.y + 0.1 - p.y) * Math.min(1, dt * 3);
        if (k >= 1 && p.clip !== 'sit') this.play(i, 'sit');
      } else continue;
      _q.setFromAxisAngle(_y, p.yaw);
      _p.set(p.x, p.y, p.z);
      _m.compose(_p, _q, _one);
      g.setMatrix(i, _m);
    }
    this.inside = inside;
    g.update(dt);
  }

  private play(i: number, clip: string, rate = 1): void {
    const p = this.people[i];
    if (p.clip === clip) return;
    p.clip = clip;
    this.group?.play(i, clip, 0.25, rate);
  }

  /** People out of the cabin who have not reached the muster point yet (still near the wreck). */
  nearCount(x: number, z: number, r: number): number {
    let n = 0;
    for (let i = 0; i < this.n; i++) {
      const p = this.people[i];
      if ((p.st === P.Run || p.st === P.Slide) && len2(p.x - x, p.z - z) < r) n++;
    }
    return n;
  }

  /** The final blast at LOCAL (x, y, z): everyone still inside is lost, those within r are thrown (ragdolls). */
  blast(x: number, y: number, z: number, r: number): void {
    if (!this.active) return;
    const rd = this.ctx.ragdolls;
    for (let i = 0; i < this.n; i++) {
      const p = this.people[i];
      if (p.st === P.Wait || p.st === P.Slide) {
        p.st = P.Gone;
        this.caught++;
        this.group?.hide(i);
        continue;
      }
      if (p.st !== P.Run && p.st !== P.Safe) continue;
      const dx = p.x - x, dz = p.z - z;
      const l = len2(dx, dz);
      if (l > r) continue;
      if (p.st === P.Safe) this.out--;
      p.st = P.Gone;
      this.caught++;
      let id = -1;
      if (rd) {
        const k = 1 - l / r;
        const sp = 8 + 22 * k;
        _q.setFromAxisAngle(_y, p.yaw);
        _p.set(p.x, p.y, p.z);
        _m.compose(_p, _q, _one);
        try {
          id = rd.launch({
            look: 'passenger', seed: 0x3a7d + i * 17, from: { matrix: _m, clip: 'run', t: 0.2 },
            velocity: { x: (dx / Math.max(1, l)) * sp, y: 4 + 8 * k, z: (dz / Math.max(1, l)) * sp },
            spin: { x: (Math.random() - 0.5) * 4, y: (Math.random() - 0.5) * 3, z: (Math.random() - 0.5) * 4 },
            owner: { kind: 'none', lieTime: Infinity }, source: 'blast', conscious: true, soot: 0.7 * k,
          });
        } catch {
          id = -1;
        }
      }
      this.group?.hide(i);
      void id;
    }
    void y;
  }

  /** Water: the plane went down with whoever was still inside. */
  sinkInside(): number {
    let n = 0;
    for (let i = 0; i < this.n; i++) {
      const p = this.people[i];
      if (p.st !== P.Wait && p.st !== P.Wing) continue;
      if (p.st === P.Wing) {
        // they swim to the rafts
        p.st = P.Raft;
        p.t = 0;
        this.out++;
        continue;
      }
      p.st = P.Gone;
      this.group?.hide(i);
      n++;
    }
    this.caught += n;
    return n;
  }

  /** Clears everything (people hidden, slides deflated). */
  stop(): void {
    this.active = false;
    this.visual = null;
    if (this.group) {
      for (let i = 0; i < this.people.length; i++) {
        this.people[i].st = P.Off;
        this.group.hide(i);
      }
      this.group.object.visible = false;
    }
    if (this.slides) this.slides.count = 0;
    if (this.rafts) this.rafts.count = 0;
  }

  /** Avatars in the crowd (the share of the real people they stand for is the caller's). */
  get count(): number {
    return this.n;
  }

  dispose(): void {
    this.stop();
    this.offShift?.();
    this.offShift = null;
    this.group?.dispose();
    this.group?.object.removeFromParent();
    this.group = null;
    if (this.slides) {
      this.slides.removeFromParent();
      this.slides.geometry.dispose();
      this.slides.dispose();
    }
    if (this.rafts) {
      this.rafts.removeFromParent();
      this.rafts.geometry.dispose();
      this.rafts.dispose();
    }
  }
}
