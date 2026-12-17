import * as THREE from 'three';
import { S_CRUSH } from '../traffic/TrafficRender';
import { PARKING } from './config';
import { ST_HAZARD } from './Cars';
import type { Deck } from './Deck';
import type { ParkingSystem } from './ParkingSystem';

/**
 * T5-N02 · The car-alarm wave: any shake near a deck lights every parked car's hazards floor by floor up the tower
 * (15 floors/s, the colour-alpha state bit of the shared car batch: only the floors that change are written), with a
 * spatial chorus of synthesized alarms (≤ 6 voices, nearest deck first) for 20 s, then the wave dies out the same way.
 */

const _p = new THREE.Vector3();
const _l = new THREE.Vector3();

export class Alarm {
  waves = 0;
  private voiceT = 0;

  constructor(private sys: ParkingSystem) {}

  /** Start (or restart) the wave on a deck. */
  trigger(d: Deck, why: string): void {
    const now = this.sys.time;
    const A = PARKING.alarm;
    if (d.alarmT0 >= 0 && now - d.alarmT0 < A.duration * 0.6) return;
    d.alarmT0 = now;
    d.alarmLit = -1;
    d.alarmCleared = -1;
    this.waves++;
    this.sys.ctx.events.emit('parking.alarm', { deck: d.m.id, why });
  }

  /** Every deck within `radius` of a LOCAL point. */
  triggerNear(p: THREE.Vector3, radius: number, why: string): number {
    let n = 0;
    for (const d of this.sys.decks.values()) {
      const r = d.root.position;
      if ((p.x - r.x) ** 2 + (p.z - r.z) ** 2 < (radius + d.m.hx) ** 2) {
        this.trigger(d, why);
        n++;
      }
    }
    return n;
  }

  private setFloor(d: Deck, k: number, on: boolean): void {
    const cars = this.sys.cars;
    for (let i = d.floorStart[k]; i < d.floorStart[k + 1]; i++) {
      if (cars.state[i] & S_CRUSH) continue;
      if (on) cars.setState(i, ST_HAZARD, 0);
      else cars.setState(i, 0, ST_HAZARD);
    }
  }

  get active(): number {
    let n = 0;
    for (const d of this.sys.decks.values()) if (d.alarmT0 >= 0) n++;
    return n;
  }

  update(dt: number): void {
    const A = PARKING.alarm;
    const now = this.sys.time;
    let best: Deck | null = null, bd = Infinity;
    for (const d of this.sys.decks.values()) {
      if (d.alarmT0 < 0 || d.carBase < 0) continue;
      const el = now - d.alarmT0;
      const lit = Math.min(d.F, Math.floor(el * A.speed));
      while (d.alarmLit < lit) this.setFloor(d, ++d.alarmLit, true);
      if (el > A.duration) {
        const clr = Math.min(d.F, Math.floor((el - A.duration) * A.speed));
        while (d.alarmCleared < clr) this.setFloor(d, ++d.alarmCleared, false);
        if (clr >= d.F) d.alarmT0 = -1;
      }
      if (d.alarmT0 >= 0 && d.dist < bd) (bd = d.dist), (best = d);
    }
    // the chorus: a new alarm voice now and then on a lit floor of the nearest waving deck
    this.voiceT -= dt;
    if (best && this.voiceT <= 0 && bd < 600) {
      const el = now - best.alarmT0;
      const fade = el > A.duration ? 0 : 1;
      this.voiceT = 0.25 + Math.random() * 0.45 + (fade ? 0 : 99);
      if (fade) {
        const top = Math.max(0, best.alarmLit);
        // floors near the camera height first
        const camY = this.sys.ctx.engine.camera.position.y - best.root.position.y;
        const k = Math.max(0, Math.min(top, Math.round(camY / best.m.floorH + (Math.random() - 0.5) * 8)));
        const a = Math.random() * Math.PI * 2;
        _l.set(Math.cos(a) * best.m.hx * 0.6, k * best.m.floorH + 1, Math.sin(a) * best.m.hz * 0.6);
        this.sys.sound.alarm(_p.copy(_l).add(best.root.position), (k * 7 + Math.floor(Math.random() * 4)) % 4);
      }
    }
  }
}
