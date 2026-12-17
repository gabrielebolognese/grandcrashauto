import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { kinematicStep } from '../../missiles/AirTraffic';
import type { PlaneTypeId } from '../../plane/types';
import { sharedStandard } from '../../core/materials';

export interface Ship {
  /** skyTraffic id (-1 = a virtual ship: no sky traffic, jumpers still pour out of its path). */
  id: number;
  readonly pos: THREE.Vector3;
  readonly vel: THREE.Vector3;
  yaw: number;
  alt: number;
  speed: number;
  /** Shot down / gone: its jumpers bail out at once. */
  down: boolean;
  /** Handed back to the sky (empty, flying on). */
  released: boolean;
  door: THREE.Mesh | null;
  doorOpen: number;
  /** Root-space ramp point (behind / under the tail). */
  readonly ramp: THREE.Vector3;
}

const _q = new THREE.Quaternion();
const _up = new THREE.Vector3(0, 1, 0);
const _v = new THREE.Vector3();

/**
 * T8-N09 · the jump ships: real P04 sky planes (`skyTraffic.adopt` + `control` with T7's kinematicStep: straight and
 * level at 75 m/s), so missiles, jets and D01 can shoot them down (P03 breakup); a dark ramp door is added under the
 * tail and swings open before the green light. Without sky traffic the ships are virtual (paths only).
 */
export class JumpShips {
  readonly list: Ship[] = [];
  private doorGeo: THREE.BoxGeometry | null = null;

  constructor(private ctx: GameContext) {}

  /** n ships in a wide V, flying along (dx, dz) (unit), the lead `approach` m before `over` (LOCAL), at y = alt. */
  spawn(n: number, over: THREE.Vector3, dx: number, dz: number, alt: number, approach: number, spacing: number, speed: number, type: string): void {
    this.clear();
    const sky = this.ctx.skyTraffic;
    const yaw = Math.atan2(dx, dz);
    _q.setFromAxisAngle(_up, yaw);
    // right = (−cos yaw, 0, sin yaw) per the conventions; V: the lead in front, pairs behind on both sides
    const rx = -Math.cos(yaw), rz = Math.sin(yaw);
    for (let i = 0; i < n; i++) {
      const rank = Math.ceil(i / 2);
      const side = i === 0 ? 0 : i % 2 ? 1 : -1;
      const back = rank * spacing * 0.75;
      const lat = side * rank * spacing;
      const pos = new THREE.Vector3(over.x - dx * (approach + back) + rx * lat, alt + rank * 6, over.z - dz * (approach + back) + rz * lat);
      const vel = new THREE.Vector3(dx * speed, 0, dz * speed);
      const s: Ship = { id: -1, pos, vel, yaw, alt: pos.y, speed, down: false, released: false, door: null, doorOpen: 0, ramp: new THREE.Vector3(0, -2, -14) };
      if (sky) {
        try {
          s.id = sky.adopt({ type: type as PlaneTypeId, pos: pos.clone(), quat: _q.clone(), vel: vel.clone() });
          const p = sky.byId(s.id);
          if (p) {
            p.yaw = yaw;
            const d = p.visual.dims;
            s.ramp.set(0, -d.height * 0.22, -d.length * 0.4);
            this.addDoor(s, p.visual.root, d.span);
          }
          sky.control(s.id, (pl, b, dt) => {
            if (s.released) return;
            kinematicStep(pl, b, 0, s.alt, s.speed, dt, 8);
          });
        } catch {
          s.id = -1;
        }
      }
      this.list.push(s);
    }
  }

  private addDoor(s: Ship, root: THREE.Object3D, span: number): void {
    this.doorGeo ??= new THREE.BoxGeometry(1, 0.12, 1).translate(0, 0, -0.5); // hinge at its front edge
    const m = new THREE.Mesh(this.doorGeo, sharedStandard({ color: 0x23232b, roughness: 0.7 }));
    const w = Math.max(2.2, span * 0.09);
    m.scale.set(w, 1, w * 1.5);
    m.position.copy(s.ramp).setY(s.ramp.y + 0.4);
    m.position.z += w * 0.75;
    m.userData.owner = 'skyrecord';
    m.userData.skyrecordDoor = true;
    root.add(m);
    s.door = m;
  }

  /** Per frame: positions from the sky planes (shot down → down), doors. */
  update(dt: number): void {
    const sky = this.ctx.skyTraffic;
    for (const s of this.list) {
      if (s.id >= 0 && sky && !s.released) {
        const p = sky.byId(s.id) ?? sky.pin(s.id, 30);
        if (!p || p.hit || p.down) {
          s.down = true;
          s.released = true;
          s.door = null; // goes with the wreck
          continue;
        }
        s.pos.copy(p.visual.root.position);
        s.vel.copy(p.vel);
        s.yaw = p.yaw;
      } else if (s.id < 0 && !s.down) {
        s.pos.addScaledVector(s.vel, dt);
      }
      if (s.door) s.door.rotation.x = -0.75 * s.doorOpen; // swings down at the back
    }
  }

  /** The ramp point of ship i (LOCAL) + its velocity. */
  rampOf(s: Ship, out: THREE.Vector3): THREE.Vector3 {
    _v.copy(s.ramp).applyAxisAngle(_up, s.yaw);
    return out.copy(s.pos).add(_v);
  }

  /** Everyone out: the plane flies on (back to the sky's own steering), door shut. */
  release(s: Ship): void {
    if (s.released) return;
    s.released = true;
    const sky = this.ctx.skyTraffic;
    if (s.door) {
      s.door.removeFromParent();
      s.door = null;
    }
    if (s.id >= 0 && sky) {
      const p = sky.byId(s.id);
      if (p) {
        p.alt = s.alt + 300;
        p.speed = p.cruise;
      }
      sky.control(s.id, null);
    }
  }

  /** Origin shift: virtual ships move with the data (real ones follow their sky plane). */
  shift(dx: number, dz: number): void {
    for (const s of this.list) {
      s.pos.x -= dx;
      s.pos.z -= dz;
    }
  }

  clear(): void {
    for (const s of this.list) this.release(s);
    this.list.length = 0;
  }

  dispose(): void {
    this.clear();
    this.doorGeo?.dispose();
    this.doorGeo = null;
  }
}
