import * as THREE from 'three';
import type { CharacterHandle } from '../characters/types';
import { randomAppearance, type Appearance } from '../../npc/appearance';
import { EXT } from '../../npc/model';
import { Rng } from '../../core/rng';
import type { Plant } from './Plant';
import type { GigaSystem } from './GigaSystem';

interface Worker {
  h: CharacterHandle | null;
  look: Appearance;
  u: number;
  v: number;
  tu: number;
  tv: number;
  yaw: number;
  wait: number;
  /** C03 body id while flying / lying, else -1; gone = respawn timer (s). */
  rag: number;
  gone: number;
  clip: string;
}

const _uv = { x: 0, y: 0 };
const _p = new THREE.Vector3();

/**
 * T6-N09 · Line workers: C01 characters in hi-vis and helmets walking the hall's two walkways between stations
 * (24 per city plant, 8 per town plant). A car (yours, a thrown one) or a blast sends them flying as C03 ragdolls;
 * they lie a while, get up and walk on. In HAYWIRE they run for the doors.
 */
export class Workers {
  private readonly st = new Map<Plant, Worker[]>();

  constructor(private sys: GigaSystem) {}

  siteBuilt(p: Plant): void {
    const ch = this.sys.ctx.characters;
    if (!ch) return;
    const L = p.layout;
    const n = p.size === 'city' ? 24 : 8;
    const rng = new Rng((p.seed ^ 0x77e1) >>> 0);
    const list: Worker[] = [];
    for (let i = 0; i < n; i++) {
      const look = randomAppearance(rng);
      look.top = rng.next() < 0.6 ? 0xffd21f : 0xff8a2a; // hi-vis
      look.bottom = 0x2c3e66;
      look.acc = 0xf4f2ee;
      look.ext = (look.ext ?? 0) | (1 << EXT.helmet);
      const u = L.lineU0 + rng.next() * (L.lineU1 - L.lineU0);
      const v = this.walkway(p, i);
      let h: CharacterHandle | null = null;
      try {
        h = ch.create({ look, seed: (p.seed + i * 7919) | 0, clip: 'walk' });
      } catch {
        h = null;
      }
      list.push({ h, look, u, v, tu: u, tv: v, yaw: 0, wait: rng.next() * 4, rag: -1, gone: 0, clip: 'walk' });
    }
    this.st.set(p, list);
    for (const w of list) this.place(p, w);
  }

  private walkway(p: Plant, i: number): number {
    const H = p.layout.hall;
    return (i % 2 ? 1 : -1) * (H.v1 - (p.size === 'city' ? 9 : 4)) + (((i * 37) % 5) - 2) * 0.4;
  }

  siteGone(p: Plant): void {
    const list = this.st.get(p);
    if (!list) return;
    const rd = this.sys.ctx.ragdolls;
    for (const w of list) {
      if (w.rag >= 0) rd?.release(w.rag);
      w.h?.dispose();
      w.h = null;
    }
    this.st.delete(p);
  }

  private place(p: Plant, w: Worker): void {
    if (!w.h) return;
    p.toWorld(w.u, 0.06, w.v, _p);
    w.h.setPose(_p.x, _p.y, _p.z, p.worldYaw(w.yaw));
  }

  private play(w: Worker, clip: string, rate = 1): void {
    if (w.clip === clip || !w.h) return;
    w.clip = clip;
    w.h.play(clip, 0.25, rate);
  }

  update(p: Plant, dt: number, animate: boolean): void {
    const list = this.st.get(p);
    if (!list) return;
    const ctx = this.sys.ctx;
    const L = p.layout;
    const hay = this.sys.isHaywire(p);
    if (!animate) return;
    // the player's car (a hit sends a worker flying)
    let cx = 0, cz = 0, cy = 0, vx = 0, vz = 0, csp = 0;
    const car = ctx.game.mode === 'car' && ctx.vehicle.active && !ctx.vehicle.state.exploded;
    if (car) {
      const s = ctx.vehicle.state;
      cx = s.position.x;
      cy = s.position.y;
      cz = s.position.z;
      vx = s.velocity.x;
      vz = s.velocity.z;
      csp = Math.sqrt(vx * vx + vz * vz);
    }
    for (let i = 0; i < list.length; i++) {
      const w = list[i];
      if (!w.h) continue;
      if (w.rag >= 0) continue;
      if (w.gone > 0) {
        w.gone -= dt;
        if (w.gone <= 0) {
          w.u = L.lineU0 + Math.random() * (L.lineU1 - L.lineU0);
          w.v = this.walkway(p, i);
          w.h.visible = true;
          this.place(p, w);
        }
        continue;
      }
      // walk / run toward the target
      let du = w.tu - w.u, dv = w.tv - w.v;
      let d = Math.sqrt(du * du + dv * dv);
      if (hay) {
        // run for the nearest end of the hall
        const exitU = w.u - L.hall.u0 < L.hall.u1 - w.u ? L.hall.u0 - 25 : L.hall.u1 + 2;
        w.tu = exitU;
        w.tv = w.v;
        du = w.tu - w.u;
        dv = 0;
        d = Math.abs(du);
      }
      if (d < 0.4) {
        w.wait -= dt;
        this.play(w, hay ? 'flee' : 'lookAround');
        if (w.wait <= 0) {
          w.wait = 2 + Math.random() * 6;
          w.tu = Math.max(L.lineU0, Math.min(L.lineU1, w.u + (Math.random() - 0.5) * 80));
          w.tv = this.walkway(p, i);
        }
      } else {
        const sp = hay ? 4.2 : 1.35;
        const k = Math.min(1, (sp * dt) / d);
        w.u += du * k;
        w.v += dv * k;
        w.yaw = Math.atan2(dv, du);
        this.play(w, hay ? 'flee' : 'walk', hay ? 1.1 : 1);
      }
      this.place(p, w);
      // hit by the car
      if (car && csp > 3) {
        p.toWorld(w.u, 0, w.v, _p);
        const dx = _p.x - cx, dz = _p.z - cz;
        if (dx * dx + dz * dz < 2.6 && Math.abs(_p.y - cy) < 2.5) this.launch(p, w, vx * 1.1, 2.5 + csp * 0.25, vz * 1.1);
      }
    }
  }

  /** Throw a worker (C03 ragdoll), hide the character until it gets up. */
  launch(p: Plant, w: Worker, vx: number, vy: number, vz: number): void {
    const rd = this.sys.ctx.ragdolls;
    if (!rd || !w.h || w.rag >= 0) return;
    p.toWorld(w.u, 0.06, w.v, _p);
    let id = -1;
    try {
      id = rd.launch({
        look: w.look, from: { x: _p.x, y: _p.y, z: _p.z, yaw: p.worldYaw(w.yaw) },
        velocity: { x: vx, y: vy, z: vz }, spin: { x: (Math.random() - 0.5) * 8, y: (Math.random() - 0.5) * 4, z: (Math.random() - 0.5) * 8 },
        source: 'car',
        owner: {
          kind: 'char', lieTime: 4 + Math.random() * 4,
          onReturn: (r) => {
            w.rag = -1;
            if (!w.h) return;
            p.toSite(r.x, r.z, _uv);
            w.u = _uv.x;
            w.v = _uv.y;
            w.tu = w.u;
            w.tv = w.v;
            w.wait = 2;
            w.h.visible = true;
            w.h.setPose(r.x, r.y, r.z, r.yaw);
            w.clip = r.front ? 'getUpFront' : 'getUpBack';
            if (!r.standing) w.h.play(w.clip, 0.1, 1, true);
          },
          onLost: () => {
            w.rag = -1;
            w.gone = 12;
          },
        },
      });
    } catch {
      id = -1;
    }
    if (id < 0) return;
    w.rag = id;
    w.h.visible = false;
  }

  /** HAYWIRE: an arm snatches the worker nearest LOCAL (x, z) within r and flings them (true = someone flew). */
  snatch(p: Plant, x: number, z: number, r: number, vx: number, vy: number, vz: number): boolean {
    const list = this.st.get(p);
    if (!list) return false;
    let best: Worker | null = null, bd = r * r;
    for (const w of list) {
      if (!w.h || w.rag >= 0 || w.gone > 0) continue;
      p.toWorld(w.u, 0, w.v, _p);
      const dx = _p.x - x, dz = _p.z - z;
      const d = dx * dx + dz * dz;
      if (d < bd) {
        bd = d;
        best = w;
      }
    }
    if (!best) return false;
    this.launch(p, best, vx, vy, vz);
    return best.rag >= 0;
  }

  /** A blast near workers: they fly outward. */
  blast(p: Plant, at: THREE.Vector3, r: number, strength: number): void {
    const list = this.st.get(p);
    if (!list) return;
    for (const w of list) {
      if (!w.h || w.rag >= 0 || w.gone > 0) continue;
      p.toWorld(w.u, 0.5, w.v, _p);
      const dx = _p.x - at.x, dy = _p.y - at.y, dz = _p.z - at.z;
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (d > r) continue;
      const k = (1 - d / r) * strength + 3;
      const l = d || 1;
      this.launch(p, w, (dx / l) * k, 4 + k * 0.5, (dz / l) * k);
    }
  }

  dispose(): void {
    for (const p of [...this.st.keys()]) this.siteGone(p);
  }
}
