import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { ShipsSystem } from '../ships/Ships';
import { SHIP_SPECS } from '../ships/config';
import type { ShipTypeId } from '../ships/types';
import { AB } from './config';
import type { AbyssSystem } from './System';

/**
 * T7-N04 · the WRECK GARDEN. Every ship (or broken piece) that sinks in water deeper than 20 m leaves a static wreck on
 * the seabed for the session: its type's merged LOD-2 hull (SH01 template), tilted and half buried in silt, ONE
 * InstancedMesh per ship type used (≤ 6 types → ≤ 6 draws, SH01's impostor material: no new program), ≤ 40 wrecks,
 * records ABSOLUTE (matrices rebuilt on originShift). With none of yours yet, a seeded wreck field lies off the south
 * coast. The wreck cam follows the last ship you broke down to the bottom; places list the deepest wreck.
 */

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _p = new THREE.Vector3();
const _s = new THREE.Vector3(1, 1, 1);

export interface WreckRec {
  type: ShipTypeId;
  name: string;
  ax: number;
  ay: number;
  az: number;
  yaw: number;
  pitch: number;
  roll: number;
  depth: number;
  seeded: boolean;
}

export class Wrecks {
  readonly list: WreckRec[] = [];
  private meshes = new Map<ShipTypeId, THREE.InstancedMesh>();
  /** the same meshes as a list (per-frame loop without a Map iterator) */
  private arr: THREE.InstancedMesh[] = [];
  private dirty = false;
  private offs: (() => void)[] = [];
  private seeded = false;

  constructor(
    private ctx: GameContext,
    private sys: AbyssSystem,
  ) {}

  get count(): number {
    return this.list.length;
  }

  private get ships(): ShipsSystem | null {
    return (this.ctx.ships as unknown as ShipsSystem | undefined) ?? null;
  }

  init(): void {
    const ev = this.ctx.events;
    this.offs.push(
      ev.on('ships.sunk', (e) => this.onSunk(e.id, e.type, e.position)),
      ev.on('originShift', () => (this.dirty = true)),
    );
  }

  private onSunk(id: string, type: ShipTypeId, at: THREE.Vector3): void {
    const I = this.sys.water(at.x, at.z);
    if (I.kind === 'none' || I.depth < AB.wreckMin) return;
    const r = this.ships?.rec(id);
    const o = this.ctx.origin.offset;
    const spec = SHIP_SPECS[type];
    const piece = !!r?.rail?.piece;
    this.add({
      type, name: `${spec.name}${piece ? ' (half)' : ''}`,
      ax: at.x + o.x, az: at.z + o.z, ay: I.ground - spec.T * 0.25, yaw: r?.yaw ?? Math.random() * 6.28,
      pitch: (piece ? 0.25 : 0.06) * (Math.random() < 0.5 ? -1 : 1), roll: (0.15 + Math.random() * 0.35) * (Math.random() < 0.5 ? -1 : 1),
      depth: I.depth, seeded: false,
    });
    // a silt cloud if you are watching it land
    if (this.ctx.engine.camera.position.distanceTo(_p.set(at.x, I.ground, at.z)) < 500) this.sys.uw.silt(at.x, I.ground + 2, at.z, 30, spec.L * 0.4);
  }

  add(w: WreckRec): void {
    this.list.push(w);
    // the session cap: drop the oldest seeded ones first, then the oldest
    while (this.list.length > AB.wreckMax) {
      const k = this.list.findIndex((x) => x.seeded);
      this.list.splice(k >= 0 ? k : 0, 1);
    }
    this.dirty = true;
  }

  /** A seeded field of 6 wrecks off the south coast (once). Returns its ABSOLUTE centre, or null (no deep sea). */
  seedField(): { ax: number; az: number } | null {
    if (this.center) return this.center;
    const o = this.ctx.origin.offset;
    const f = this.sys.findWater(0 - o.x, 2600 - o.z, 45, 3000, 200);
    if (!f) return null;
    const cx = f.x + o.x, cz = f.z + o.z;
    this.center = { ax: cx, az: cz };
    if (this.seeded) return this.center;
    this.seeded = true;
    const types: ShipTypeId[] = ['container', 'tanker', 'liner', 'trawler', 'ferry', 'yacht'];
    let k = 0;
    for (const t of types) {
      const a = k * 1.05 + 0.4;
      const r = 120 + k * 70;
      const x = f.x + Math.cos(a) * r, z = f.z + Math.sin(a) * r;
      const I = this.sys.water(x, z);
      k++;
      if (I.kind === 'none' || I.depth < 15) continue;
      const spec = SHIP_SPECS[t];
      this.add({ type: t, name: `${spec.name} (old wreck)`, ax: x + o.x, az: z + o.z, ay: I.ground - spec.T * 0.3, yaw: a * 2.3, pitch: 0.05 * (k % 2 ? 1 : -1), roll: 0.2 + 0.1 * k, depth: I.depth, seeded: true });
    }
    return this.center;
  }
  /** the seeded field's ABSOLUTE centre (once found) */
  private center: { ax: number; az: number } | null = null;

  /** The deepest wreck you made (else null). */
  deepest(): WreckRec | null {
    let best: WreckRec | null = null;
    for (const w of this.list) if (!w.seeded && (!best || w.depth > best.depth)) best = w;
    return best;
  }

  /** Wreck cam target (LOCAL): the last ship you broke while she sinks, then her wreck. */
  camTarget(out: THREE.Vector3): boolean {
    const lb = this.sys.keel.lastBreak;
    if (lb) {
      const info = this.ctx.ships?.get(lb.ship);
      const root = info?.visual?.root;
      if (root) {
        out.copy(root.position);
        return true;
      }
    }
    const last = this.list.length ? this.list[this.list.length - 1] : null;
    if (!last) return false;
    const o = this.ctx.origin.offset;
    out.set(last.ax - o.x, last.ay, last.az - o.z);
    return true;
  }

  private meshFor(t: ShipTypeId): THREE.InstancedMesh | null {
    let m = this.meshes.get(t);
    if (m) return m;
    const f = this.ships?.factory;
    if (!f) return null;
    const tpl = f.template(t);
    m = new THREE.InstancedMesh(tpl.geo[2], f.impostorMat, 8);
    m.name = `abyss.wrecks.${t}`;
    m.count = 0;
    // T1 hook (HEALTH-1065-b): culled on the instances' bounding sphere (refreshed on every rebuild) + hidden beyond
    // AB.wreckViewDist: the seeded field 2.7 km south was 6 draws in every frame, the spawn view included.
    m.visible = false;
    m.castShadow = false;
    m.receiveShadow = true;
    m.userData.noOriginShift = true;
    m.userData.owner = 'abyss';
    this.ctx.engine.scene.add(m);
    this.meshes.set(t, m);
    this.arr.push(m);
    return m;
  }

  update(_dt: number): void {
    if (this.dirty) this.rebuild();
    // T1 hook (HEALTH-1065-b): distance cull (the seabed is only seen from close by / under water)
    const cam = this.ctx.engine.camera.position;
    const far = AB.wreckViewDist;
    for (let i = 0; i < this.arr.length; i++) {
      const m = this.arr[i];
      const bs = m.boundingSphere;
      m.visible = m.count > 0 && !!bs && cam.distanceTo(bs.center) - bs.radius < far;
    }
  }

  private rebuild(): void {
    this.dirty = false;
    const o = this.ctx.origin.offset;
    for (const m of this.meshes.values()) m.count = 0;
    for (const w of this.list) {
      const m = this.meshFor(w.type);
      if (!m || m.count >= 8) continue;
      _e.set(w.pitch, w.yaw, w.roll, 'YXZ');
      _q.setFromEuler(_e);
      _m.compose(_p.set(w.ax - o.x, w.ay, w.az - o.z), _q, _s);
      m.setMatrixAt(m.count++, _m);
    }
    for (const m of this.meshes.values()) {
      m.instanceMatrix.needsUpdate = true;
      if (m.count > 0) m.computeBoundingSphere(); // reuses the sphere after the first call
    }
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs.length = 0;
    for (const m of this.meshes.values()) {
      m.removeFromParent();
      m.dispose(); // the geometry + material belong to SH01's factory
    }
    this.meshes.clear();
    this.arr.length = 0;
  }
}
