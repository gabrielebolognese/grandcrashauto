import * as THREE from 'three';

/** What the lights and guns look at. Pooled, rebuilt every frame by the raid (LOCAL positions). */
export type TargetKind = 'bomber' | 'sky' | 'player' | 'heli' | 'hero';

export interface RaidTarget {
  /** Stable key across frames: bombers 100000 + index, sky planes their id, the player −1. */
  key: number;
  kind: TargetKind;
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  /** Sky plane id (kind 'sky' / real bombers), else −1. */
  skyId: number;
  /** Stream bomber index (kind 'bomber'), else −1. */
  bomber: number;
  /** Lights on it this frame (written by Lights). */
  lit: number;
  /** Real plane (a body: guns damage its parts). */
  real: boolean;
}

export const PLAYER_KEY = -1;

export class TargetList {
  readonly list: RaidTarget[] = [];
  n = 0;

  constructor(cap: number) {
    for (let i = 0; i < cap; i++) {
      this.list.push({ key: 0, kind: 'sky', pos: new THREE.Vector3(), vel: new THREE.Vector3(), skyId: -1, bomber: -1, lit: 0, real: false });
    }
  }

  begin(): void {
    this.n = 0;
  }

  add(key: number, kind: TargetKind, x: number, y: number, z: number, vx: number, vy: number, vz: number, skyId: number, bomber: number, real: boolean): RaidTarget | null {
    if (this.n >= this.list.length) return null;
    const t = this.list[this.n++];
    t.key = key;
    t.kind = kind;
    t.pos.set(x, y, z);
    t.vel.set(vx, vy, vz);
    t.skyId = skyId;
    t.bomber = bomber;
    t.lit = 0;
    t.real = real;
    return t;
  }

  byKey(key: number): RaidTarget | null {
    for (let i = 0; i < this.n; i++) if (this.list[i].key === key) return this.list[i];
    return null;
  }
}
