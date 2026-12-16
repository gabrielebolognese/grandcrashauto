import * as THREE from 'three';
import type { GameContext } from '../../../game/contracts';
import type { FleetVehicleHandle } from '../../fleet/types';
import { mulberry } from '../build';
import { KIT } from '../config';
import type { Kit, Prefab, PrefabPart } from '../Kit';

/** Car models a random wall mixes (only what V01 has; missing ids are skipped). */
const CARS = ['hatch', 'sedan', 'coupe2', 'wagon', 'suv2', 'taxi', 'police', 'van', 'minivan', 'micro', 'muscle2', 'sports', 'pickup', 'cabrio'];

interface Slot {
  def: string;
  x: number;
  y: number;
  z: number;
  yaw: number;
  h: FleetVehicleHandle | null;
}

interface Wall {
  pf: Prefab;
  slots: Slot[];
  next: number;
  frozen: boolean;
  alive: boolean;
  half: THREE.Vector3;
}

type Freezable = FleetVehicleHandle & { freeze?: () => void; unfreeze?: () => void };

const _v = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _corner = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);

/**
 * G08 · `kit.carwall`: 1–4 rows (stacked layers) × 5–40 parked V01 cars, side by side across your path (broadside:
 * you T-bone the wall). Each column is one model stacked on itself (stable), random mix or one model. Cars spawn ≤ 8
 * per frame, then sleep until something hits them; frozen (G06 BUILD) = V01's fixed-body freeze. Phones 24 cars,
 * desktop 80 ("reduced for your device").
 */
export class CarWalls {
  private walls: Wall[] = [];

  constructor(private readonly kit: Kit) {}

  private get ctx(): GameContext {
    return this.kit.ctx;
  }

  make(pf: Prefab): PrefabPart | null {
    const fleet = this.ctx.fleet;
    if (!fleet) return null;
    const v = pf.params;
    let rows = Math.max(1, Math.min(4, Math.round((v.rows as number) ?? 2)));
    let cols = Math.max(1, Math.min(40, Math.round((v.cols as number) ?? 12)));
    pf.asked = rows * cols;
    const max = this.ctx.quality.isMobile ? KIT.carWall.maxPhone : KIT.carWall.maxDesktop;
    while (rows * cols > max && cols > 3) cols--;
    while (rows * cols > max && rows > 1) rows--;
    pf.reduced = Math.max(0, pf.asked - rows * cols);
    const mix = (v.mix as string) || 'random';
    const rnd = mulberry(pf.seed ^ 0x51ed);
    const pick = (): string => {
      if (mix !== 'random' && fleet.def(mix)) return mix;
      for (let k = 0; k < 6; k++) {
        const id = CARS[Math.floor(rnd() * CARS.length)];
        if (fleet.def(id)) return id;
      }
      return 'random';
    };
    // columns along the frame's X (your left/right), cars broadside: yaw = frame yaw ± 90°
    const colDefs: string[] = [];
    const lens: number[] = [];
    const hts: number[] = [];
    let width = 0;
    let depth = 2;
    for (let c = 0; c < cols; c++) {
      const id = pick();
      const d = fleet.def(id);
      colDefs.push(id);
      const len = d ? d.body.length : 4.4;
      lens.push(len);
      hts.push(d ? d.body.height : 1.5);
      width += len + KIT.carWall.gap;
      depth = Math.max(depth, d ? d.body.width : 1.9);
    }
    const s = Math.max(0.5, Math.min(4, pf.scale));
    width *= s;
    const yaw0 = Math.atan2(2 * (pf.q.w * pf.q.y + pf.q.x * pf.q.z), 1 - 2 * (pf.q.y * pf.q.y + pf.q.x * pf.q.x));
    const rx = Math.cos(yaw0); // frame +X (your left) in world space
    const rz = -Math.sin(yaw0);
    const fx = Math.sin(yaw0);
    const fz = Math.cos(yaw0);
    const slots: Slot[] = [];
    let x = -width / 2;
    for (let c = 0; c < cols; c++) {
      const len = lens[c] * s;
      const cx = x + len / 2;
      x += len + KIT.carWall.gap * s;
      const wx = pf.p.x + rx * cx + fx * depth * 0.5 * s;
      const wz = pf.p.z + rz * cx + fz * depth * 0.5 * s;
      const g = this.kit.surfaceY(wx, wz, pf.p.y);
      const face = rnd() < 0.5 ? Math.PI / 2 : -Math.PI / 2;
      for (let r = 0; r < rows; r++) {
        slots.push({ def: colDefs[c], x: wx, y: g + r * (hts[c] + KIT.carWall.rowGap) * s, z: wz, yaw: yaw0 + face, h: null });
      }
    }
    const wall: Wall = { pf, slots, next: 0, frozen: pf.frozen, alive: true, half: new THREE.Vector3(width / 2, (rows * 1.8 * s) / 2, depth * 0.5 * s) };
    this.walls.push(wall);
    return {
      alive: () => wall.alive,
      setFrozen: (on: boolean) => this.setFrozen(wall, on),
      bounds: (toFrame: THREE.Matrix4, out: THREE.Box3) => this.bounds(wall, toFrame, out),
      position: (out: THREE.Vector3) => out.copy(wall.pf.p),
      update: () => this.build(wall),
      remove: () => this.remove(wall),
      stats: () => ({ cars: wall.slots.filter((x) => x.h?.alive).length, of: wall.slots.length }),
    };
  }

  /** ≤ 8 cars per frame. */
  private build(w: Wall): void {
    const fleet = this.ctx.fleet;
    if (!fleet || !w.alive || w.next >= w.slots.length) return;
    const s = Math.max(0.5, Math.min(4, w.pf.scale));
    for (let n = 0; n < 8 && w.next < w.slots.length; n++) {
      const sl = w.slots[w.next++];
      _v.set(sl.x, sl.y, sl.z);
      let h: FleetVehicleHandle | null = null;
      try {
        h = fleet.spawn(sl.def, { position: _v, yaw: sl.yaw }, { ai: 'none', scale: s !== 1 ? s : undefined, seed: (w.pf.seed + w.next * 7919) | 0 });
      } catch (err) {
        console.warn('[kit] car wall spawn failed', err);
      }
      sl.h = h;
      if (!h) continue;
      if (w.frozen) (h as Freezable).freeze?.();
      else h.body?.sleep();
    }
  }

  private setFrozen(w: Wall, on: boolean): void {
    if (w.frozen === on) return;
    w.frozen = on;
    for (const sl of w.slots) {
      const h = sl.h as Freezable | null;
      if (!h || !h.alive) continue;
      if (on) h.freeze?.();
      else {
        h.unfreeze?.();
        h.body?.sleep();
      }
    }
  }

  private bounds(w: Wall, toFrame: THREE.Matrix4, out: THREE.Box3): void {
    _q.copy(w.pf.q);
    _m.compose(_v.set(w.pf.p.x, w.pf.p.y + w.half.y, w.pf.p.z), _q.setFromAxisAngle(_up, Math.atan2(2 * (w.pf.q.w * w.pf.q.y + w.pf.q.x * w.pf.q.z), 1 - 2 * (w.pf.q.y * w.pf.q.y + w.pf.q.x * w.pf.q.x))), _corner.set(1, 1, 1)).premultiply(toFrame);
    const { x: hx, y: hy, z: hz } = w.half;
    for (let i = 0; i < 8; i++) out.expandByPoint(_corner.set(i & 1 ? hx : -hx, i & 2 ? hy : -hy, (i & 4 ? hz : -hz) + hz).applyMatrix4(_m));
  }

  private remove(w: Wall): void {
    if (!w.alive) return;
    w.alive = false;
    for (const sl of w.slots) {
      try {
        if (sl.h?.alive) sl.h.despawn();
      } catch {
        /* fleet gone */
      }
      sl.h = null;
    }
    const i = this.walls.indexOf(w);
    if (i >= 0) this.walls.splice(i, 1);
  }

  dispose(): void {
    for (const w of [...this.walls]) this.remove(w);
  }
}
