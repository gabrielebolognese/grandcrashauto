import * as THREE from 'three';
import { InstancedPool } from '../../core/InstancedPool';
import { sharedMaterial } from '../../core/materials';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import type { Chain, Head } from './Chain';

/**
 * T6-N14 · The steel cables: ONE InstancedPool of thin cylinders (1 draw call), two segments per link so a slack
 * cable sags and a taut one is a straight bar; instance colour = dark steel, flashing hot orange when it snaps
 * taut, white-blue when the link is whipping fast. Plus the glowing tow-hitch puck on your car while Whiplash is on.
 * Poses come from the interpolated visuals (fleet position / quaternion, the player car's visual root).
 */

const CAP = 260;
const UPY = new THREE.Vector3(0, 1, 0);
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _m = new THREE.Vector3();
const _d = new THREE.Vector3();
const _s = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _mat = new THREE.Matrix4();
const _col = new THREE.Color();
const STEEL = new THREE.Color(0.08, 0.085, 0.095);
const HOT = new THREE.Color(3.2, 1.3, 0.35);
const FAST = new THREE.Color(1.6, 2.2, 3.2);

/** A visual pose: position + quaternion of what the head / link is drawn at. */
export interface PoseLike {
  position: THREE.Vector3;
  quaternion: THREE.Quaternion;
}

export class Cable {
  private pool: InstancedPool;
  private geo: THREE.BufferGeometry;
  private slots: number[] = [];
  private used = 0;
  private t = 0;

  constructor(private ctx: GameContext) {
    const geo = (this.geo = new THREE.CylinderGeometry(1, 1, 1, 6, 1, false));
    geo.translate(0, 0.5, 0);
    const mat = sharedMaterial('whiplash.cable', () => new THREE.MeshBasicMaterial({ color: 0xffffff, toneMapped: false }));
    this.pool = new InstancedPool({ owner: 'whiplash', geometry: geo, material: mat, capacity: CAP, colors: true, name: 'whiplash.cables', ctx });
    this.pool.object.userData.owner = 'whiplash';
    ctx.engine.scene.add(this.pool.object);
    try {
      warmMaterials(ctx, [{ material: mat, instanced: 'color' }]);
    } catch {
      /* warm-up optional */
    }
  }

  /** Begin a frame. */
  begin(realDt: number): void {
    this.used = 0;
    this.t += realDt;
  }

  private seg(a: THREE.Vector3, b: THREE.Vector3, r: number, c: THREE.Color): void {
    _d.subVectors(b, a);
    const len = _d.length();
    if (len < 1e-3) return;
    _q.setFromUnitVectors(UPY, _d.multiplyScalar(1 / len));
    _s.set(r, len, r);
    _mat.compose(a, _q, _s);
    let slot: number;
    if (this.used < this.slots.length) {
      slot = this.slots[this.used];
      this.pool.set(slot, _mat);
      this.pool.setColor(slot, c);
    } else {
      slot = this.pool.add(_mat, c);
      if (slot < 0) return;
      this.slots.push(slot);
    }
    this.used++;
  }

  /** Draw one chain: head pose (visual) + every link (fleet visual pose). */
  chain(ch: Chain, head: Head, headPose: PoseLike, dt: number): void {
    const n = ch.links.length;
    for (let i = 0; i < n; i++) {
      const l = ch.links[i];
      if (i === 0) _a.copy(head.rear).applyQuaternion(headPose.quaternion).add(headPose.position);
      else {
        const p = ch.links[i - 1];
        _a.copy(p.rear).applyQuaternion(p.fv.quaternion).add(p.fv.position);
      }
      _b.copy(l.front).applyQuaternion(l.fv.quaternion).add(l.fv.position);
      const d = _a.distanceTo(_b);
      const sag = Math.max(0, l.len - d) * 0.55;
      _m.addVectors(_a, _b).multiplyScalar(0.5);
      _m.y -= sag;
      // colour: steel → hot on a snap → cold-white when whipping fast
      l.glow = Math.max(0, l.glow - dt * 2.2);
      const fast = Math.min(1, Math.max(0, (l.speed - 40) / 120));
      _col.copy(STEEL).lerp(FAST, fast * 0.6).lerp(HOT, l.glow);
      const r = 0.05 + l.glow * 0.03;
      this.seg(_a, _m, r, _col);
      this.seg(_m, _b, r, _col);
    }
  }

  /** The glowing tow-hitch puck on the head's rear (pulses while it waits for a car). */
  hitch(head: Head, headPose: PoseLike, links: number): void {
    _a.copy(head.rear).applyQuaternion(headPose.quaternion).add(headPose.position);
    _b.set(0, 0, -1).applyQuaternion(headPose.quaternion).multiplyScalar(0.18).add(_a);
    const pulse = links ? 1 : 0.65 + 0.35 * Math.sin(this.t * 6);
    _col.setRGB(0.4 * pulse, 2.2 * pulse, 2.6 * pulse);
    this.seg(_a, _b, 0.2, _col);
  }

  /** End a frame: unused instances go. */
  end(): void {
    while (this.slots.length > this.used) {
      const s = this.slots.pop()!;
      this.pool.remove(s);
    }
  }

  dispose(): void {
    this.slots.length = 0;
    this.pool.object.removeFromParent();
    this.pool.dispose();
    this.geo.dispose();
  }
}
