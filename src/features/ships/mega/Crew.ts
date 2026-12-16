import * as THREE from 'three';
import type { AvatarGroupHandle, GameContext } from '../../../game/contracts';
import { GLOBAL_UNIFORMS } from '../../../core/uniforms';
import { DOMINION } from '../models/designs/supercarrier';
import type { ShipRec } from '../Ships';

const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3(1, 1, 1);
const _l = new THREE.Matrix4();
const _m = new THREE.Matrix4();
const _y = new THREE.Vector3(0, 1, 0);

interface Hand {
  /** design-space deck position + facing */
  x: number;
  z: number;
  yaw: number;
  hx: number;
  hz: number;
  hyaw: number;
  vx: number;
  vz: number;
  /** seconds left in the current action (run / cheer) */
  t: number;
  clip: string;
  gone: boolean;
}

/**
 * SH04-b · the Dominion's deck crew: ~22 avatars (phones 10) on the nearest supercarrier at LOD 0 — a shooter beside
 * every catapult + two hands behind its blast deflector, plane captains by the deck park, two by the island. They
 * cheer each shot off their catapult, run from blasts and cook-offs (blown away inside the fireball), brace when the
 * deck lists. One avatar group (npcs.createAvatarGroup), matrices from the ship root every frame.
 */
export class DeckCrew {
  private group: AvatarGroupHandle | null = null;
  private tried = false;
  private hands: Hand[] = [];
  private rec: ShipRec | null = null;
  private clips: string[] = [];

  constructor(private ctx: GameContext) {}

  private spots(): void {
    const add = (x: number, z: number, yaw: number) => {
      if (Math.abs(x) > 43 || Math.abs(z) > 202) return;
      this.hands.push({ x, z, yaw, hx: x, hz: z, hyaw: yaw, vx: 0, vz: 0, t: 0, clip: 'idle', gone: false });
    };
    for (const c of DOMINION.catapults) {
      const cyaw = Math.atan2(c.dx, c.dz);
      // perpendicular (to starboard of the track = −x side for a bow track)
      const px = -c.dz;
      const pz = c.dx;
      const sx = c.x + px * 13 + c.dx * 6;
      const sz = c.z + pz * 13 + c.dz * 6;
      add(sx, sz, Math.atan2(c.x - sx, c.z - sz));
      for (const k of [-6, 6]) add(c.x - c.dx * 24 + px * k, c.z - c.dz * 24 + pz * k, cyaw);
    }
    DOMINION.park.forEach((s, i) => {
      if (i % 3 !== 1) return;
      const inb = s.x > 0 ? -7 : 7;
      add(s.x + inb, s.z, Math.atan2(-inb, 0));
    });
    const [ix, iz] = DOMINION.island;
    add(ix + 9, iz - 4, Math.PI / 2);
    add(ix + 9, iz + 6, Math.PI / 2 + 0.4);
    if (this.ctx.quality.isMobile) this.hands.length = Math.min(this.hands.length, 10);
  }

  update(dt: number, rec: ShipRec | null, root: THREE.Object3D | null, com: THREE.Vector3 | null, listDeg: number): void {
    if (!root || !rec || !com) {
      if (this.group) this.group.object.visible = false;
      this.rec = null;
      return;
    }
    if (!this.hands.length) this.spots();
    if (!this.group && !this.tried) {
      this.tried = true;
      try {
        this.group = this.ctx.npcs.createAvatarGroup?.(this.hands.map(() => 'passenger' as const), 0xdec4) ?? null;
      } catch {
        this.group = null;
      }
      if (this.group) {
        const o = this.group.object;
        o.userData.noOriginShift = true;
        o.userData.owner = 'ships';
        this.ctx.engine.scene.add(o);
        this.clips = this.hands.map(() => '');
      }
    }
    const g = this.group;
    if (!g) return;
    if (rec !== this.rec) {
      this.rec = rec;
      this.reset();
    }
    g.object.visible = true;
    root.updateMatrixWorld();
    const n = Math.min(g.count, this.hands.length);
    const brace = listDeg > 8;
    for (let i = 0; i < n; i++) {
      const h = this.hands[i];
      if (h.gone) {
        g.hide(i);
        continue;
      }
      if (h.t > 0) {
        h.t -= dt;
        h.x += h.vx * dt;
        h.z += h.vz * dt;
        if (Math.abs(h.x) > 42) {
          h.x = Math.sign(h.x) * 42;
          h.vx = 0;
        }
        h.z = Math.max(-200, Math.min(200, h.z));
        if (h.t <= 0) {
          h.vx = h.vz = 0;
          h.clip = 'idle';
        }
      } else if (brace) h.clip = 'flinch';
      else if (h.clip === 'flinch') h.clip = 'idle';
      if (this.clips[i] !== h.clip) {
        this.clips[i] = h.clip;
        g.play(i, h.clip, 0.25, h.clip === 'run' ? 1.2 : 0.9 + ((i * 37) % 10) / 40, h.clip !== 'idle');
      }
      _q.setFromAxisAngle(_y, h.yaw);
      _l.compose(_p.set(h.x - com.x, DOMINION.deckY - com.y, h.z - com.z), _q, _s);
      _m.multiplyMatrices(root.matrixWorld, _l);
      g.setMatrix(i, _m);
    }
    g.setFill(Math.min(1, GLOBAL_UNIFORMS.uNight.value));
    g.update(dt);
  }

  /** A shot off a catapult (design x, z of its start): the hands within 30 m cheer it away. */
  onLaunch(rec: ShipRec, cx: number, cz: number): void {
    if (rec !== this.rec) return;
    for (const h of this.hands) {
      if (h.gone || h.t > 0) continue;
      if ((h.x - cx) ** 2 + (h.z - cz) ** 2 > 900) continue;
      h.clip = 'cheer';
      h.t = 2.6;
      h.vx = h.vz = 0;
    }
  }

  /** A blast on the deck (design x, z): inside the fireball they're gone, within 40 m they run from it. */
  onBlast(rec: ShipRec, x: number, z: number, radius: number): void {
    if (rec !== this.rec) return;
    const kill = Math.max(6, radius * 0.5);
    for (const h of this.hands) {
      if (h.gone) continue;
      const dx = h.x - x;
      const dz = h.z - z;
      const d = Math.sqrt(dx * dx + dz * dz);
      if (d < kill) {
        h.gone = true;
        continue;
      }
      if (d > 40 + radius) continue;
      const k = 5.5 / Math.max(0.5, d);
      h.vx = dx * k;
      h.vz = dz * k;
      h.yaw = Math.atan2(h.vx, h.vz);
      h.t = 3 + Math.random() * 2;
      h.clip = 'run';
    }
  }

  /** Everyone back at their station (carrier reset / another deck). */
  reset(): void {
    for (const h of this.hands) {
      h.x = h.hx;
      h.z = h.hz;
      h.yaw = h.hyaw;
      h.vx = h.vz = h.t = 0;
      h.clip = 'idle';
      h.gone = false;
    }
  }

  dispose(): void {
    if (this.group) {
      this.group.object.removeFromParent();
      this.group.dispose();
    }
    this.group = null;
    this.hands.length = 0;
  }
}
