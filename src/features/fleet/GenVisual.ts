import * as THREE from 'three';
import type { CarBuild } from '../../vehicle/CarBuild';
import type { CarDimensions, CarVisual, WheelVisual } from '../../game/contracts';
import { FLEET } from './config';
import { finishCode, packDent } from './render/FleetMaterial';
import { F_FORCE, F_NOWHEELS, F_PART, type DefBatch, type DefInfo, type LooseWheel } from './render/FleetRenderer';
import { LIGHT, PART } from './types';
import { len3 } from '../../core/math';

/**
 * V01 Slice C · CarVisual of a generated vehicle for the PLAYER car (src/vehicle/PlayerVehicle drives it like the hero
 * cars). Nothing is drawn by Object3Ds: `root`, wheel pivots and part proxies are plain transforms whose world
 * matrices feed one always-L0 batch slot (+ the shared wheel instances); a detached / hung part is a show-only
 * instance of the same mesh following its proxy (the vehicle Debris system moves the proxy). Dents, glass, char and
 * lights write the slot's per-instance attributes.
 */

const PART_NAMES: [string, number][] = [
  ['hood', PART.hood], ['trunk', PART.trunk], ['doorL', PART.doorL], ['doorR', PART.doorR], ['doorL2', PART.doorL2],
  ['doorR2', PART.doorR2], ['bumperF', PART.bumperF], ['bumperR', PART.bumperR],
];

interface PartRec {
  name: string;
  bit: number;
  proxy: THREE.Object3D;
  home: THREE.Vector3;
  extra: number; // show-only slot or -1
}

const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _c = new THREE.Color();
const IDQ = new THREE.Quaternion();
const FLIP = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI);

let sharedBox: THREE.BoxGeometry | null = null;
let sharedMat: THREE.MeshBasicMaterial | null = null;

export class GenVisual implements CarVisual {
  readonly root = new THREE.Group();
  readonly dims: CarDimensions;
  readonly wheels: WheelVisual[] = [];
  readonly parts: Record<string, THREE.Object3D> = {};
  readonly exhaustPoints: THREE.Vector3[];
  readonly rearCorners: THREE.Vector3[];
  readonly headlightPoints: THREE.Vector3[];
  readonly slot: number;
  private recs: PartRec[] = [];
  private hide = 0;
  private lights = 0;
  private lampK = 1;
  /** V02: extra light bits (siren beacons) and hidden parts (the ice-cream van's cone after the blast). */
  private extraLights = 0;
  private extraHide = 0;
  private disposed = false;
  /** Visual wheel spot → controlling wheel (V03: axle × 2 + right; 2 axles = 0 FL, 1 FR, 2 RL, 3 RR). */
  readonly wheelOf: number[] = [];
  /** V05-b split: root-local z of the tear (the rear slice's front edge, scaled); undefined = no rear slice. */
  readonly splitZ: number | undefined;
  /** V05-b: PART bits the rear half took (hidden on this body while split). */
  private splitHide = 0;
  /** Wheel clones thrown by an explosion (vehicle Debris moves them): drawn as loose wheels. */
  private loose: { obj: THREE.Object3D; lw: LooseWheel; corner: number }[] = [];

  constructor(readonly batch: DefBatch, readonly info: DefInfo, color: THREE.Color, readonly scale: number, seed: number, private addLoose: () => LooseWheel) {
    const def = info.def;
    const r = def.body;
    const s = scale;
    this.root.name = `fleet.${def.id}`;
    this.slot = batch.add(_m.identity(), color, seed);
    batch.flags[this.slot] |= F_FORCE;
    batch.owner[this.slot] = this;
    // the anchor keeps the shared proxy box in the car's resource set (PlayerVehicle disposes unused orphans)
    sharedBox ??= new THREE.BoxGeometry(1, 1, 1);
    sharedMat ??= new THREE.MeshBasicMaterial({ visible: false });
    const anchor = new THREE.Mesh(sharedBox, sharedMat);
    anchor.visible = false;
    anchor.scale.setScalar(0.01);
    this.root.add(anchor);

    // wheels (V03 N-wheel driving): one pivot per axle side, axle by axle front → rear, LEFT (+X) first
    const ax = def.axles;
    const front = ax[0];
    const pos: THREE.Vector3[] = [];
    for (const a of ax) {
      for (const sgn of [1, -1]) {
        const p = new THREE.Vector3(sgn * a.halfTrack * s, a.radius * s, a.z * s);
        pos.push(p);
        const pivot = new THREE.Object3D();
        pivot.position.copy(p);
        const spin = new THREE.Object3D();
        pivot.add(spin);
        // wheel-sized (invisible) bounds for the debris body when the explosion throws a clone of it
        const wb = new THREE.Mesh(sharedBox, sharedMat);
        wb.visible = false;
        wb.scale.set(a.width * s, a.radius * 2 * s, a.radius * 2 * s);
        spin.add(wb);
        const corner = this.wheels.length;
        const self = this;
        (spin as unknown as { clone: (r?: boolean) => THREE.Object3D }).clone = function (this: THREE.Object3D, recursive?: boolean) {
          const c = THREE.Object3D.prototype.clone.call(this, recursive);
          self.track(c, corner);
          return c;
        };
        this.root.add(pivot);
        this.wheels.push({ pivot, spin });
      }
    }
    for (const w of info.wheels) this.wheelOf.push(w.axle * 2 + (w.right ? 1 : 0)); // dual tyres follow their side

    const H = info.centerY * 2;
    const bottom = r.ground + 0.08;
    this.dims = {
      wheelPositions: pos,
      wheelRadius: front.radius * s,
      wheelWidth: front.width * s,
      halfExtents: new THREE.Vector3((r.width / 2) * s, ((H - bottom) / 2) * s, (r.length / 2) * s),
      colliderOffset: new THREE.Vector3(0, ((H + bottom) / 2) * s, 0),
      mass: def.mass * s * s * s,
      // V03: a multi-box chassis (semi tractor: cab + low rails under the fifth wheel)
      colliders: def.colliders?.map((c) => ({ half: new THREE.Vector3(c.hx * s, c.hy * s, c.hz * s), offset: new THREE.Vector3(c.x * s, c.y * s, c.z * s) })),
    };
    // part proxies (debris bounds = an invisible box of the part's size)
    const pb = info.partBox;
    for (const [name, bit] of PART_NAMES) {
      const o = bit * 6;
      if (Number.isNaN(pb[o])) continue;
      const proxy = new THREE.Object3D();
      proxy.name = name;
      const home = new THREE.Vector3(pb[o] * s, pb[o + 1] * s, pb[o + 2] * s);
      proxy.position.copy(home);
      const box = new THREE.Mesh(sharedBox, sharedMat);
      box.visible = false;
      box.scale.set(pb[o + 3] * 2 * s, pb[o + 4] * 2 * s, pb[o + 5] * 2 * s);
      proxy.add(box);
      this.root.add(proxy);
      this.parts[name] = proxy;
      this.recs.push({ name, bit, proxy, home, extra: -1 });
    }
    const p = info.p;
    const W = r.width, L = r.length;
    const hlY = p ? Math.max(r.ground + 0.22, (p.oneBox ? Math.min(p.noseH, p.belt) : p.noseH) - 0.12) : 0.6;
    this.exhaustPoints = def.exhausts?.length
      ? def.exhausts.map((e) => new THREE.Vector3(e.x * s, e.y * s, e.z * s))
      : [new THREE.Vector3((W / 2 - 0.35) * s, (r.ground + 0.1) * s, (-L / 2 - 0.05) * s)];
    this.headlightPoints = [new THREE.Vector3((W / 2 - 0.3) * s, hlY * s, (L / 2) * s), new THREE.Vector3(-(W / 2 - 0.3) * s, hlY * s, (L / 2) * s)];
    const beltR = p ? p.beltR : H * 0.6;
    this.rearCorners = [new THREE.Vector3((W / 2) * s, beltR * s, (-L / 2) * s), new THREE.Vector3(-(W / 2) * s, beltR * s, (-L / 2) * s)];
    // V05-b: the car tears where its rear body slice starts (the same cut as a split fleet car)
    const ro = PART.rear * 6;
    this.splitZ = Number.isNaN(pb[ro]) || pb[ro + 5] < 0.2 ? undefined : (pb[ro + 2] + pb[ro + 5]) * s;
  }

  /** V05-b: the PART bits the rear half takes: the rear slice + the trunk / rear bumper still on (not flown off). */
  private rearMask(): number {
    const pb = this.info.partBox;
    let mask = 1 << PART.rear;
    for (const rec of this.recs) {
      if (rec.bit !== PART.trunk && rec.bit !== PART.bumperR) continue;
      if (rec.proxy.parent === this.root && !Number.isNaN(pb[rec.bit * 6])) mask |= 1 << rec.bit;
    }
    return mask;
  }

  /**
   * V05-b (CarVisual.setSplit): a generated car cannot clip at an arbitrary plane; its rear slice, trunk and rear
   * bumper go with the half instead (`splitZ` tells PlayerVehicle where that cut is). side 1 = this is the front,
   * 0 = whole again. The plane is ignored.
   */
  setSplit(_plane: THREE.Vector4, side: number): void {
    this.splitHide = side === 1 && this.splitZ !== undefined ? this.rearMask() : 0;
    this.batch.setHide(this.slot, this.hide | this.extraHide | this.splitHide);
  }

  /**
   * V05-b (CarVisual.splitClone): the rear half = an always-L0 instance of this car's batch showing only the rear
   * mask parts (+ its wheels; PlayerVehicle hides the front ones), following its `root` (the vehicle Debris body).
   * 0 draw calls: the same InstancedMesh. null = no rear slice (karts, odd bodies).
   */
  splitClone(): CarVisual | null {
    if (this.disposed || this.splitZ === undefined) return null;
    return new GenHalf(this, this.rearMask());
  }

  private track(obj: THREE.Object3D, corner: number): void {
    const lw = this.addLoose();
    lw.rim[0] = this.batch.rim[this.slot * 3];
    lw.rim[1] = this.batch.rim[this.slot * 3 + 1];
    lw.rim[2] = this.batch.rim[this.slot * 3 + 2];
    lw.char = 0.5;
    this.loose.push({ obj, lw, corner });
  }

  applyBuild(build: CarBuild): void {
    _c.set(build.paint.color);
    this.batch.setColor(this.slot, _c);
    // S04-b: a re-paint (paint booth, garage) carries its finish; the spawn build doesn't reach here
    this.setFinish(finishCode(build.paint.finish));
  }

  /** S04-b · paint finish code (FleetMaterial FINISH) or name. */
  setFinish(f: number | string): void {
    this.batch.setFinish(this.slot, typeof f === 'number' ? f : finishCode(f));
  }

  get finish(): number {
    return this.batch.finishOf(this.slot);
  }

  setLights(st: { brake: boolean; reverse: boolean; headlights: boolean; underglow: boolean }): void {
    this.lights = (st.headlights ? LIGHT.head : 0) | (st.brake ? LIGHT.brake : 0) | (st.reverse ? LIGHT.reverse : 0);
    this.writeLights();
  }

  setLampLevel(k: number): void {
    if (Math.abs(k - this.lampK) < 0.05) return;
    this.lampK = k;
    this.writeLights();
  }

  private writeLights(): void {
    this.batch.setState(this.slot, { lights: (this.lampK < 0.45 ? 0 : this.lights) | this.extraLights });
  }

  /** V02: OR these LIGHT bits in (LIGHT.beacon = the light bar flashes red / blue). */
  setExtraLights(bits: number): void {
    if (bits === this.extraLights) return;
    this.extraLights = bits;
    this.writeLights();
  }

  /** V02: keep these PART bits hidden (until repair). */
  setExtraHide(mask: number): void {
    this.extraHide = mask;
    this.batch.setHide(this.slot, this.hide | mask | this.splitHide);
  }

  dent(localPoint: THREE.Vector3, _localDir: THREE.Vector3, strength: number): void {
    if (this.disposed) return;
    const b = this.batch;
    const o = this.slot * 4;
    const s = this.scale;
    const x = localPoint.x / s, y = localPoint.y / s, z = localPoint.z / s;
    let best = -1;
    let bestD = 0.55;
    let weakest = 0;
    for (let i = 0; i < 4; i++) {
      if (b.ds[o + i] < b.ds[o + weakest]) weakest = i;
      if (b.ds[o + i] <= 0) continue;
      const pk = b.dp[o + i];
      const zz = Math.floor(pk / 65536);
      const rr = pk - zz * 65536;
      const yy = Math.floor(rr / 256);
      const xx = rr - yy * 256;
      const d = len3((xx / 255) * 16 - 8 - x, (yy / 255) * 16 - 8 - y, (zz / 255) * 16 - 8 - z);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    const i = best >= 0 ? best : weakest;
    if (best < 0) {
      b.dp[o + i] = packDent(x, y, z);
      b.ds[o + i] = 0;
    }
    b.ds[o + i] = Math.min(FLEET.dentMax, b.ds[o + i] + Math.max(0, strength) * 0.11);
  }

  /** V05: a big hit folds the body in: two deep dents along the impact line (the fleet dent shader's slots). */
  crumple(localPoint: THREE.Vector3, localDir: THREE.Vector3, depth: number, _radius: number): void {
    this.dent(localPoint, localDir, depth * 20);
    _p.copy(localPoint).addScaledVector(localDir, Math.min(0.6, depth) * this.scale);
    this.dent(_p, localDir, depth * 14);
  }

  setGlassDamage(level: 0 | 1 | 2): void {
    this.batch.setState(this.slot, { glass: level });
  }

  setCharred(amount: number): void {
    this.batch.setState(this.slot, { char: amount });
  }

  detachPart(name: string): THREE.Object3D | null {
    const rec = this.recs.find((r) => r.name === name);
    if (!rec || rec.proxy.parent !== this.root) return null;
    this.root.remove(rec.proxy);
    return rec.proxy;
  }

  /** T6 (ASK-T2 rewind): dents off (the rewind replays the ones it keeps). */
  resetDeform(): void {
    if (this.disposed) return;
    const o = this.slot * 4;
    this.batch.ds.fill(0, o, o + 4);
  }

  /** T6 (ASK-T2 rewind): a detached part back home on the body (update() drops its show-only instance). */
  reattachPart(name: string): boolean {
    const rec = this.recs.find((r) => r.name === name);
    if (this.disposed || !rec || rec.proxy.parent === this.root) return false;
    rec.proxy.removeFromParent();
    this.root.add(rec.proxy);
    rec.proxy.position.copy(rec.home);
    rec.proxy.quaternion.identity();
    rec.proxy.scale.set(1, 1, 1);
    return true;
  }

  repair(): void {
    for (const rec of this.recs) {
      if (rec.proxy.parent !== this.root) {
        rec.proxy.removeFromParent();
        this.root.add(rec.proxy);
      }
      rec.proxy.position.copy(rec.home);
      rec.proxy.quaternion.identity();
      rec.proxy.scale.set(1, 1, 1);
      if (rec.extra >= 0) this.batch.remove(rec.extra);
      rec.extra = -1;
    }
    this.hide = 0;
    this.extraHide = 0;
    this.splitHide = 0;
    const b = this.batch;
    const o = this.slot * 4;
    b.ds.fill(0, o, o + 4);
    b.setHide(this.slot, 0);
    b.setState(this.slot, { char: 0, glass: 0 });
    b.whHide[this.slot] = 0;
  }

  update(_dt: number): void {
    if (this.disposed) return;
    const b = this.batch;
    this.root.updateMatrixWorld(true);
    // body: root world × S(s) (T2-N10: × the root's own scale = the driven car's live size)
    _m.copy(this.root.matrixWorld).decompose(_p, _q, _s);
    const s = this.scale * _s.x;
    b.setPose(this.slot, _p.x, _p.y, _p.z, _q.x, _q.y, _q.z, _q.w, s);
    // wheels: pivot y (suspension), steer, spin; hidden when the pivot is hidden (explosion)
    const nW = b.nW;
    let wh = 0;
    for (let i = 0; i < nW; i++) {
      const wv = this.wheels[this.wheelOf[i]];
      const o = (this.slot * nW + i) * 3;
      const base = this.dims.wheelPositions[this.wheelOf[i]];
      b.wh[o] = (wv.pivot.position.y - base.y) / this.scale;
      b.wh[o + 1] = wv.pivot.rotation.y;
      b.wh[o + 2] = wv.spin.rotation.x;
      if (!wv.pivot.visible) wh |= 1 << i;
    }
    b.whHide[this.slot] = wh;
    // thrown wheels: follow their clone while it exists
    for (let i = this.loose.length - 1; i >= 0; i--) {
      const l = this.loose[i];
      if (!l.obj.parent || this.disposed) {
        l.lw.alive = false;
        this.loose.splice(i, 1);
        continue;
      }
      l.obj.updateMatrixWorld(true);
      l.obj.matrixWorld.decompose(_p, _q, _s);
      if (l.corner % 2 === 1) _q.multiply(FLIP);
      const axl = this.info.def.axles;
      const ax = axl[Math.min(axl.length - 1, l.corner >> 1)];
      _m.compose(_p, _q, _s.set(ax.width * s, ax.radius * s, ax.radius * s));
      l.lw.m.set(_m.elements);
    }
    // parts: pristine → drawn with the body; moved / detached → their own show-only instance
    let hide = 0;
    for (const rec of this.recs) {
      const px = rec.proxy;
      const pristine = px.parent === this.root && px.position.distanceToSquared(rec.home) < 1e-6 && px.quaternion.angleTo(IDQ) < 1e-3;
      // V05-b: a part that left with the split rear half is drawn there (no hung copy on the front half)
      if (pristine || this.splitHide & (1 << rec.bit)) {
        if (rec.extra >= 0) {
          b.remove(rec.extra);
          rec.extra = -1;
        }
        continue;
      }
      hide |= 1 << rec.bit;
      if (!px.parent) {
        if (rec.extra >= 0) {
          b.remove(rec.extra);
          rec.extra = -1;
        }
        continue;
      }
      if (rec.extra < 0) {
        _c.setRGB(b.col[this.slot * 3], b.col[this.slot * 3 + 1], b.col[this.slot * 3 + 2]);
        rec.extra = b.add(_m2.identity(), _c, 0);
        b.flags[rec.extra] |= F_PART | F_NOWHEELS | F_FORCE;
        b.owner[rec.extra] = this;
        b.setHide(rec.extra, -(1 << rec.bit));
      }
      const e = rec.extra;
      b.st[e * 4] = b.st[this.slot * 4];
      b.st[e * 4 + 1] = b.st[this.slot * 4 + 1];
      b.dp.set(b.dp.subarray(this.slot * 4, this.slot * 4 + 4), e * 4);
      b.ds.set(b.ds.subarray(this.slot * 4, this.slot * 4 + 4), e * 4);
      // the proxy sits at the part centre: slot origin = proxy world × T(−home)
      px.updateMatrixWorld(true);
      _m2.makeTranslation(-rec.home.x, -rec.home.y, -rec.home.z);
      _m.multiplyMatrices(px.matrixWorld, _m2).decompose(_p, _q, _s);
      b.setPose(e, _p.x, _p.y, _p.z, _q.x, _q.y, _q.z, _q.w, s);
    }
    if (hide !== this.hide) {
      this.hide = hide;
      b.setHide(this.slot, hide | this.extraHide | this.splitHide);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const l of this.loose) l.lw.alive = false;
    this.loose.length = 0;
    for (const rec of this.recs) {
      if (rec.extra >= 0) this.batch.remove(rec.extra);
      rec.extra = -1;
    }
    this.batch.remove(this.slot);
    this.root.removeFromParent();
  }
}

/**
 * V05-b · the rear half of a split generated car (GenVisual.splitClone): one F_FORCE instance of the car's batch that
 * shows only `mask` (rear slice, trunk, rear bumper) and the wheels whose pivots stay visible (PlayerVehicle hides
 * the front ones), with the car's paint / dents / char / glass at the moment of the tear. The vehicle Debris system
 * moves `root` (top-level, shifted by core); update() copies it into the slot. dispose() frees the slot.
 */
class GenHalf implements CarVisual {
  readonly root = new THREE.Group();
  readonly dims: CarDimensions;
  readonly wheels: WheelVisual[] = [];
  readonly parts: Record<string, THREE.Object3D> = {};
  private readonly batch: DefBatch;
  private readonly slot: number;
  private readonly scale: number;
  private readonly wheelOf: number[];
  private disposed = false;

  constructor(src: GenVisual, mask: number) {
    const b = src.batch;
    const o = src.slot;
    this.batch = b;
    this.scale = src.scale;
    this.dims = src.dims;
    this.wheelOf = src.wheelOf;
    this.root.name = `${src.root.name}.rearHalf`;
    _c.setRGB(b.col[o * 3], b.col[o * 3 + 1], b.col[o * 3 + 2]);
    const slot = b.add(_m.identity(), _c, 0);
    this.slot = slot;
    b.flags[slot] |= F_FORCE;
    b.rim.set(b.rim.subarray(o * 3, o * 3 + 3), slot * 3);
    b.st.set(b.st.subarray(o * 4, o * 4 + 4), slot * 4);
    b.dp.set(b.dp.subarray(o * 4, o * 4 + 4), slot * 4);
    b.ds.set(b.ds.subarray(o * 4, o * 4 + 4), slot * 4);
    b.wh.set(b.wh.subarray(o * b.nW * 3, (o + 1) * b.nW * 3), slot * b.nW * 3);
    b.setHide(slot, -mask);
    b.setState(slot, { lights: 0 });
    // the same wheel spots as the car (pivots only: their visibility picks the wheels drawn)
    for (const w of src.wheels) {
      const pivot = new THREE.Object3D();
      pivot.position.copy(w.pivot.position);
      const spin = new THREE.Object3D();
      pivot.add(spin);
      this.root.add(pivot);
      this.wheels.push({ pivot, spin });
    }
  }

  applyBuild(_build: CarBuild): void {}
  setLights(_s: { brake: boolean; reverse: boolean; headlights: boolean; underglow: boolean }): void {}
  dent(_p: THREE.Vector3, _d: THREE.Vector3, _s: number): void {}

  setGlassDamage(level: 0 | 1 | 2): void {
    if (!this.disposed) this.batch.setState(this.slot, { glass: level });
  }

  setCharred(amount: number): void {
    if (!this.disposed) this.batch.setState(this.slot, { char: amount });
  }

  detachPart(_name: string): THREE.Object3D | null {
    return null;
  }

  repair(): void {}

  setSplit(_plane: THREE.Vector4, _side: number): void {}

  splitClone(): CarVisual | null {
    return null;
  }

  update(_dt: number): void {
    if (this.disposed) return;
    // the Debris cap retired our body (root out of the scene): stop drawing a frozen half
    if (!this.root.parent) {
      this.dispose();
      return;
    }
    const b = this.batch;
    this.root.updateMatrixWorld(true);
    this.root.matrixWorld.decompose(_p, _q, _s);
    b.setPose(this.slot, _p.x, _p.y, _p.z, _q.x, _q.y, _q.z, _q.w, this.scale * _s.x);
    let wh = 0;
    for (let i = 0; i < b.nW; i++) if (!this.wheels[this.wheelOf[i]]?.pivot.visible) wh |= 1 << i;
    b.whHide[this.slot] = wh;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.batch.remove(this.slot);
    this.root.removeFromParent();
  }
}
