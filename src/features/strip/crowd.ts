import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { BLVD, TOWERS } from './layout';
import type { Strip, StripPart } from './Strip';

/**
 * T5-N04 · Sidewalk crowds (C04 / crowds2 `npcs.addCrowdArea`, when present): two street areas per tower (the
 * sidewalk in front of its porte-cochère and the one across the boulevard). They flee blasts by themselves (C04),
 * cheer the implosion countdowns and jackpots (Show / SlotMachine call `cheer`). No own crowd system.
 */
export class StripCrowds implements StripPart {
  private s!: Strip;
  private ids: number[] = [];

  *build(s: Strip): Generator<void, void, void> {
    this.s = s;
    const npcs = s.ctx.npcs;
    if (!npcs.addCrowdArea) return;
    const c = new THREE.Vector3();
    const w = (BLVD.walk - BLVD.road) / 2 - 0.4;
    const xc = (BLVD.walk + BLVD.road) / 2;
    for (const t of TOWERS) {
      for (const side of [Math.sign(t.x), -Math.sign(t.x)]) {
        try {
          s.local(side * xc, s.dy(t.z) + 0.14, t.z, c);
          const id = npcs.addCrowdArea({
            shape: { kind: 'rect', x: c.x, z: c.z, hw: w, hd: 46, yaw: s.f.yaw },
            y: s.root.position.y + s.dy(t.z) + 0.14, density: 0.22, kind: 'street', facing: s.local(0, 0, t.z, new THREE.Vector3()),
          });
          if (id >= 0) this.ids.push(id);
        } catch (err) {
          reportError('[strip] crowd area failed', err);
          return;
        }
      }
    }
    yield;
  }

  /** Cheer (LOCAL point) for `sec` s; the ones within `scare` m run first. */
  cheer(p: THREE.Vector3, sec: number, scare = 0): void {
    const npcs = this.s?.ctx.npcs;
    if (!npcs) return;
    try {
      if (scare > 0) npcs.scare?.(p, scare);
      npcs.cheerAway?.(p, scare, sec, 900);
      npcs.film?.(p, true, 20, 600, 0.4);
    } catch {
      /* crowds off */
    }
  }

  dispose(): void {
    const npcs = this.s?.ctx.npcs;
    for (const id of this.ids) {
      try {
        npcs?.removeCrowdArea?.(id);
      } catch {
        /* crowds gone */
      }
    }
    this.ids.length = 0;
  }
}
