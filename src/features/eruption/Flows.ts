import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import type { AshPuffs } from './AshPuffs';
import { EC } from './config';
import type { VolcanoRec } from './types';
import { waterDepthAbs } from './volcanoes';

/**
 * E01 · pyroclastic flows: when the column partly collapses, 3–6 grey-brown lobes pour down the volcano's fall lines
 * (B09's, or E01's steepest-descent lines) at up to 160 m/s: v' = g·sinθ − 0.002·v², start 60 m/s; width 300 → 900 m,
 * height 120 → 400 m; they stop when the slope is < 3° and v < 15 (or after 10 km), and over water run on as a white
 * steam surge for 1.5 km. Fronts live in ABSOLUTE coordinates (no origin bookkeeping); the body of each lobe is the
 * billowing puffs it leaves behind in the shared AshPuffs draw. Every 0.25 s at each front: D01 'lava' (buildings,
 * props, cars burn and break), `terrain.blastTrees` (the forest goes flat), and near the camera the legacy blast
 * people react to. Your car inside a lobe is shoved and rolled; a plane inside for 1.5 s loses an engine.
 */

const MAX_LOBES = 16;

interface Lobe {
  on: boolean;
  key: number;
  line: number[];
  /** Current segment (point index), distance along it (m). */
  seg: number;
  along: number;
  v: number;
  run: number;
  w: number;
  h: number;
  /** ABSOLUTE front and unit XZ direction. */
  fx: number;
  fy: number;
  fz: number;
  dx: number;
  dz: number;
  power: number;
  puffAcc: number;
  dmgT: number;
  legacyT: number;
  /** Steam surge metres left over water (−1 = not on water yet). */
  surge: number;
  stopping: boolean;
  fade: number;
  delay: number;
}

const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const rr = (a: number, b: number): number => a + Math.random() * (b - a);

export class Flows {
  private lobes: Lobe[] = [];
  readonly stats = { blastTrees: 0, started: 0, damage: 0 };
  private inPlane = 0;
  private engineDone = false;
  /** E01-b: the plane visual we are charring and our own accumulated value (setCharred is absolute). */
  private charVis: object | null = null;
  private char = 0;
  private charSet = 0;

  constructor(private ctx: GameContext, private puffs: AshPuffs) {
    for (let i = 0; i < MAX_LOBES; i++) {
      this.lobes.push({ on: false, key: 0, line: [], seg: 0, along: 0, v: 0, run: 0, w: 0, h: 0, fx: 0, fy: 0, fz: 0, dx: 0, dz: 1, power: 1, puffAcc: 0, dmgT: 0, legacyT: 0, surge: -1, stopping: false, fade: 1, delay: 0 });
    }
  }

  init(): void {
    /* pools are built in the constructor */
  }

  /** n lobes for eruption `key` along distinct fall lines (ABSOLUTE x, y, z triplets). */
  start(key: number, lines: number[][], n: number, power: number, _rec: VolcanoRec): number {
    const order = lines.map((_, i) => i).sort(() => Math.random() - 0.5);
    let made = 0;
    for (let k = 0; k < order.length && made < n; k++) {
      const line = lines[order[k]];
      if (!line || line.length < 6) continue;
      const L = this.lobes.find((l) => !l.on);
      if (!L) break;
      L.on = true;
      L.key = key;
      L.line = line;
      L.seg = 0;
      L.along = 0;
      L.v = EC.flow.v0 * rr(0.85, 1.15);
      L.run = 0;
      L.w = EC.flow.w0;
      L.h = EC.flow.h0;
      L.fx = line[0];
      L.fy = line[1];
      L.fz = line[2];
      const dx = line[3] - line[0], dz = line[5] - line[2];
      const l = Math.sqrt(dx * dx + dz * dz) || 1;
      L.dx = dx / l;
      L.dz = dz / l;
      L.power = power * rr(0.85, 1.15);
      L.puffAcc = EC.flow.puffEvery;
      L.dmgT = 0;
      L.legacyT = 0;
      L.surge = -1;
      L.stopping = false;
      L.fade = 1;
      L.delay = made * rr(1.5, 4); // the lobes spill over the rim one after another
      made++;
      this.stats.started++;
    }
    return made;
  }

  /** Fronts of eruption `key` still moving. */
  count(key: number): number {
    let c = 0;
    for (const L of this.lobes) if (L.on && L.key === key && !L.stopping) c++;
    return c;
  }

  /** Distance travelled (m) by each live lobe of eruption `key`. */
  runs(key: number): number[] {
    const out: number[] = [];
    for (const L of this.lobes) if (L.on && L.key === key) out.push(Math.round(L.run));
    return out;
  }

  stop(key: number, fast: boolean): void {
    for (const L of this.lobes) {
      if (!L.on || L.key !== key) continue;
      if (fast) L.on = false;
      else L.stopping = true;
    }
  }

  clear(): void {
    for (const L of this.lobes) L.on = false;
  }

  update(dt: number): void {
    if (dt <= 0) return;
    let any = false;
    for (const L of this.lobes) {
      if (!L.on) continue;
      any = true;
      if (L.delay > 0) {
        L.delay -= dt;
        continue;
      }
      try {
        this.advance(L, dt);
      } catch (err) {
        L.on = false;
        reportError('[eruption] flow failed', err);
      }
    }
    if (!any) this.inPlane = 0;
  }

  private advance(L: Lobe, dt: number): void {
    const F = EC.flow;
    if (L.stopping) {
      L.fade -= dt / 6;
      if (L.fade <= 0) L.on = false;
      L.v *= Math.exp(-dt * 0.8);
    } else {
      // slope along the current segment
      const line = L.line;
      const n = (line.length / 3) | 0;
      let i = L.seg;
      if (i >= n - 1) {
        // end of the line: over water → steam surge, else it piles up and stops
        if (L.surge < 0 && waterDepthAbs(this.ctx, L.fx, L.fz) > 1) L.surge = F.surge;
        if (L.surge > 0) {
          const step = L.v * dt;
          L.surge -= step;
          L.fx += L.dx * step;
          L.fz += L.dz * step;
          L.run += step;
          L.v = Math.max(20, L.v * Math.exp(-dt * 0.25));
          this.emit(L, dt, true);
          if (L.surge <= 0) L.stopping = true;
          return;
        }
        L.stopping = true;
        return;
      }
      const x0 = line[i * 3], y0 = line[i * 3 + 1], z0 = line[i * 3 + 2];
      const x1 = line[i * 3 + 3], y1 = line[i * 3 + 4], z1 = line[i * 3 + 5];
      const hl = Math.sqrt((x1 - x0) ** 2 + (z1 - z0) ** 2) || 1;
      const len = Math.sqrt(hl * hl + (y1 - y0) ** 2);
      const sin = (y0 - y1) / len; // > 0 downhill
      const cos = hl / len;
      const a = 9.81 * (sin - F.mu * cos) - F.drag * L.v * L.v + (L.run < 600 ? 6 : 0);
      L.v = Math.max(0, Math.min(F.vMax * L.power, L.v + a * dt));
      let move = L.v * dt;
      L.run += move;
      while (move > 0 && i < n - 1) {
        const ax = line[i * 3], az = line[i * 3 + 2];
        const bx = line[i * 3 + 3], bz = line[i * 3 + 5];
        const sl = Math.sqrt((bx - ax) ** 2 + (bz - az) ** 2) || 1;
        const left = sl - L.along;
        if (move < left) {
          L.along += move;
          move = 0;
        } else {
          move -= left;
          L.along = 0;
          i++;
        }
      }
      L.seg = i;
      if (i < n - 1) {
        const ax = line[i * 3], ay = line[i * 3 + 1], az = line[i * 3 + 2];
        const bx = line[i * 3 + 3], by = line[i * 3 + 4], bz = line[i * 3 + 5];
        const sl = Math.sqrt((bx - ax) ** 2 + (bz - az) ** 2) || 1;
        const t = Math.min(1, L.along / sl);
        L.fx = ax + (bx - ax) * t;
        L.fy = ay + (by - ay) * t;
        L.fz = az + (bz - az) * t;
        L.dx = (bx - ax) / sl;
        L.dz = (bz - az) / sl;
      } else {
        L.fx = line[(n - 1) * 3];
        L.fy = line[(n - 1) * 3 + 1];
        L.fz = line[(n - 1) * 3 + 2];
      }
      const ku = Math.min(1, L.run / 6000);
      L.w = F.w0 + (F.w1 - F.w0) * ku;
      L.h = F.h0 + (F.h1 - F.h0) * Math.min(1, L.run / 5000);
      if (L.run >= F.runout || (sin < Math.sin((F.stopSlopeDeg * Math.PI) / 180) && L.v < F.stopV && L.run > 800)) L.stopping = true;
    }
    this.emit(L, dt, false);
    this.hit(L, dt);
  }

  /** The lobe's body: billowing puffs across the front every `puffEvery` m. */
  private emit(L: Lobe, dt: number, steam: boolean): void {
    if (L.fade < 0.3) return;
    L.puffAcc += L.v * dt;
    const every = EC.flow.puffEvery * (this.ctx.quality.level === 'low' ? 2.2 : this.ctx.quality.level === 'medium' ? 1.5 : 1);
    if (L.puffAcc < every) return;
    L.puffAcc = 0;
    const off = this.ctx.origin.offset;
    const lx = L.fx - off.x, lz = L.fz - off.z;
    const px = -L.dz, pz = L.dx; // across the flow
    // budget: one puff per step (two on high once the lobe is wide); the column keeps most of the shared cap
    const n = this.ctx.quality.level === 'high' && L.w > 520 ? 2 : 1;
    for (let k = 0; k < n; k++) {
      const s = rr(-0.5, 0.5) * L.w;
      const size = L.h * rr(0.75, 1.15);
      const sp = L.v * rr(0.35, 0.6);
      this.puffs.puff(
        lx + px * s, L.fy + size * 0.3, lz + pz * s,
        L.dx * sp, rr(2, 6), L.dz * sp,
        size, L.h * 0.025, rr(26, 44), steam ? 0.6 : 0.88, steam ? 0.05 : rr(0.5, 0.68), steam ? 0 : 0.55, 0.35, steam ? 2.2 : 0.7, 0.5,
      );
    }
  }

  /** Damage at the front + the player's car / plane inside the lobe. */
  private hit(L: Lobe, dt: number): void {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    const lx = L.fx - off.x, lz = L.fz - off.z;
    if (L.stopping) return;
    L.dmgT -= dt;
    if (L.dmgT <= 0) {
      L.dmgT = EC.flow.damageEvery;
      _p.set(lx, L.fy + 10, lz);
      const cam = ctx.engine.camera.position;
      const dc = Math.sqrt((cam.x - lx) ** 2 + (cam.z - lz) ** 2);
      L.legacyT -= EC.flow.damageEvery;
      const legacy = dc < 1200 && L.legacyT <= 0;
      if (legacy) L.legacyT = 1;
      _v.set(L.dx * L.v, 0, L.dz * L.v);
      // D01 'lava' (its damage.hit reaches terrain.breakAt: the forest goes flat, huts melt); without D01: blastTrees
      if (ctx.damage) {
        ctx.damage.apply({ position: _p, radius: L.w * 0.5, impulse: 10, kind: 'lava', source: 'eruption.flow', velocity: _v, legacyEvent: legacy });
        this.stats.damage++;
        this.stats.blastTrees++;
      } else if (ctx.terrain?.blastTrees) {
        ctx.terrain.blastTrees(_p, L.w * 0.5);
        this.stats.blastTrees++;
      }
    }
    // the player inside the lobe (within half a width of the front, up to 600 m behind it, under its height)
    const mode = ctx.game.mode;
    if (mode === 'car' && ctx.vehicle.active) {
      const c = ctx.vehicle.state.position;
      if (this.inside(L, c.x + off.x, c.y, c.z + off.z)) this.shoveCar(L, dt);
    } else if (mode === 'plane') {
      const s = ctx.planes?.state;
      if (s && this.inside(L, s.position.x + off.x, s.position.y, s.position.z + off.z)) {
        this.inPlane += dt;
        this.charPlane(dt);
        if (this.inPlane > EC.flow.plane && !this.engineDone && !ctx.planes.crashed) {
          this.engineDone = true;
          try {
            ctx.planes.explodeEngine(0);
          } catch {
            /* plane without engines */
          }
          ctx.events.emit('toast', { text: '🔥 The burning cloud ate an engine', ms: 2200 });
        }
      }
    }
  }

  /** E01-b: the burning cloud blackens the airframe (+charRate / s on every part, kept across lobes). */
  private charPlane(dt: number): void {
    const vis = this.ctx.planes?.visual;
    if (!vis) return;
    if (vis !== this.charVis) {
      // a new plane (respawn, Become): its own charring and its own engine to lose
      this.charVis = vis;
      this.char = this.charSet = 0;
      this.engineDone = false;
      this.inPlane = 0;
    }
    this.char = Math.min(1, this.char + EC.flow.charRate * dt);
    if (this.char - this.charSet < 0.02 && this.char < 1) return;
    if (this.charSet >= 1) return;
    this.charSet = this.char;
    try {
      vis.setCharred('*', this.char);
    } catch {
      /* a visual without charring */
    }
  }

  private inside(L: Lobe, ax: number, y: number, az: number): boolean {
    const rx = ax - L.fx, rz = az - L.fz;
    const along = rx * L.dx + rz * L.dz; // > 0 ahead of the front
    const across = Math.abs(rx * -L.dz + rz * L.dx);
    return along < 30 && along > -700 && across < L.w * 0.55 && y < L.fy + L.h * 1.2 + 150;
  }

  private shoveCar(L: Lobe, dt: number): void {
    const ctx = this.ctx;
    const b = ctx.vehicle.chassis;
    if (!b) return;
    const m = b.mass();
    const acc = EC.flow.push[0] + (EC.flow.push[1] - EC.flow.push[0]) * Math.min(1, L.v / 120);
    const j = acc * m * dt;
    b.applyImpulse({ x: L.dx * j, y: j * 0.35, z: L.dz * j }, true);
    // roll it like a leaf: torque about the axis across the flow
    const tq = m * 2.2 * dt * Math.min(1, L.v / 80);
    b.applyTorqueImpulse({ x: -L.dz * tq * 4, y: (Math.random() - 0.5) * tq, z: L.dx * tq * 4 }, true);
  }

  dispose(): void {
    this.clear();
  }
}
