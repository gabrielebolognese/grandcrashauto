import RAPIER from '@dimforge/rapier3d-compat';
import type { GameContext } from '../../game/contracts';
import { G, groups } from '../../core/Physics';
import * as THREE from 'three';
import type { DamageHit, DamageInput, DestructibleHandle } from '../damage/types';
import type { FleetVehicle } from '../fleet/FleetVehicle';
import type { FleetVehicleHandle } from '../fleet/types';
import type { PlayerVehicle } from '../../vehicle/PlayerVehicle';
import { fxKit } from '../meteors/util';
import { CELL, RAMP } from '../../fx/textures';
import { GIGA } from './config';
import { CONTROL_PANES, type Plant } from './Plant';
import type { GigaSystem } from './GigaSystem';
import { glassSound, groanSound, klaxon, pressSlam } from './sound';

const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _n = new THREE.Vector3(0, 1, 0);
const _q = new THREE.Quaternion();
const _c = new THREE.Color();
const _ax = new THREE.Vector3();
const _uv = { x: 0, y: 0 };
const NEAR: FleetVehicleHandle[] = [];
const ROOF_PANES_OFF = CONTROL_PANES;

interface PlantBreak {
  booths: (DestructibleHandle | null)[];
  presses: (DestructibleHandle | null)[];
  control: DestructibleHandle | null;
  silo: DestructibleHandle | null;
  controlDead: boolean;
  /** Presses: stroke clock, toppling (s since destroyed, −1 = standing). */
  pressT: number[];
  pressFall: number[];
  /** Silo: damage taken (slides start), lean: −1 standing, else seconds since it started to go; lean direction (site). */
  siloDp: number;
  leanT: number;
  leanU: number;
  leanV: number;
  pourI: number;
  pourT: number;
  openT: number;
  openLeft: number;
  /** Flying panes (indices). */
  flying: number[];
  breakId: number;
  siloFallId: number;
}

/**
 * T6-N09 · What breaks in a plant: the three paint booths (solvent: coral / mint / lilac fireballs + fire), the
 * presses (they stamp what rolls under them flat; destroyed = they topple), the glass control room (destroyed =
 * HAYWIRE), the glass roof (panes lift off panel by panel in any blast's shockwave and smash where they land) and
 * the car silo (hits slide cars off the shelves inside; destroyed / rammed = it leans and pours 80 cars across the yard).
 */
export class Breakables {
  private readonly st = new Map<Plant, PlantBreak>();

  constructor(private sys: GigaSystem) {}

  siteBuilt(p: Plant): void {
    const B: PlantBreak = {
      booths: [], presses: [], control: null, silo: null, controlDead: false,
      pressT: p.layout.presses.map((_x, i) => i * 1.7), pressFall: p.layout.presses.map(() => -1),
      siloDp: 0, leanT: -1, leanU: 0, leanV: 1, pourI: 0, pourT: 0, openT: 0, openLeft: 0, flying: [], breakId: -1, siloFallId: -1,
    };
    this.st.set(p, B);
    this.register(p, B);
    this.rebuildColliders(p);
  }

  siteGone(p: Plant): void {
    const B = this.st.get(p);
    if (!B) return;
    for (const h of [...B.booths, ...B.presses, B.control, B.silo]) h?.unregister();
    const cs = this.sys.ctx.colliders;
    if (B.breakId >= 0) cs.remove(B.breakId);
    if (B.siloFallId >= 0) cs.remove(B.siloFallId);
    this.st.delete(p);
  }

  private register(p: Plant, B: PlantBreak): void {
    const dmg = this.sys.ctx.damage;
    if (!dmg) return;
    const L = p.layout;
    L.booths.forEach((b, i) => {
      p.toWorld(b.u, 4.5, 0, _p);
      B.booths[i] = dmg.register({
        kind: 'structure', material: 'metal', center: _p.clone(), radius: 10, hp: GIGA.boothHp, owner: this,
        onHit: (_h, hit) => this.sys.hallHit(p, hit.amount),
        onDestroyed: (_h, hit) => this.boothBlow(p, i, hit),
        onRestore: () => this.restoreBooth(p, i),
      });
    });
    L.presses.forEach((pr, i) => {
      p.toWorld(pr.u, 5.5, pr.v, _p);
      B.presses[i] = dmg.register({
        kind: 'structure', material: 'metal', center: _p.clone(), radius: 5.5, hp: GIGA.pressHp, owner: this, resist: { fire: 0.1, bullet: 0.3 },
        onHit: () => undefined,
        onDestroyed: () => this.topple(p, i),
        onRestore: () => this.restorePress(p, i),
      });
    });
    const K = L.control;
    p.toWorld(K.u, K.y + K.h / 2, K.v, _p);
    B.control = dmg.register({
      kind: 'glass', material: 'glass', center: _p.clone(), radius: 6.5, hp: GIGA.controlHp, owner: this,
      onHit: () => undefined,
      onDestroyed: () => this.controlBlow(p),
      onRestore: () => this.restoreControl(p),
    });
    if (L.silo) {
      const S = L.silo;
      p.toWorld(S.u, S.h / 2 + 1.2, S.v, _p);
      B.silo = dmg.register({
        kind: 'structure', material: 'metal', center: _p.clone(), half: new THREE.Vector3(S.r, S.h / 2, S.r), yaw: p.yaw, hp: GIGA.siloHp, owner: this,
        onHit: (_h, hit) => this.siloHit(p, hit.amount, hit.point),
        onDestroyed: (_h, hit) => this.siloFall(p, hit ? hit.point : null),
        onRestore: () => this.restoreSilo(p),
      });
    }
  }

  /** One ctx.colliders entry for the booths + presses + silo (rebuilt whenever one breaks). */
  rebuildColliders(p: Plant): void {
    const B = this.st.get(p);
    if (!B) return;
    const ctx = this.sys.ctx;
    if (B.breakId >= 0) ctx.colliders.remove(B.breakId);
    const r = p.radius + 10;
    p.sync(ctx);
    B.breakId = ctx.colliders.addStatic('gigafactory', { minX: p.ax - r, maxX: p.ax + r, minY: p.y - 20, maxY: p.y + 80, minZ: p.az - r, maxZ: p.az + r }, () => this.buildColliders(p));
  }

  private buildColliders(p: Plant): RAPIER.Collider[] {
    const ctx = this.sys.ctx;
    const L = p.layout;
    const out: RAPIER.Collider[] = [];
    p.sync(ctx);
    const half = (L.lineV[1] - L.lineV[0]) / 2 + 8;
    L.booths.forEach((b, i) => {
      if (p.boothDead[i]) return;
      for (const s of [-1, 1]) out.push(p.cuboid(ctx, b.u, 4.25, s * half, b.len / 2, 4.25, 0.25, 'building', 'metal'));
    });
    L.presses.forEach((pr, i) => {
      const tilt = p.pressTilt[i];
      if (tilt < 0.05) {
        for (const s of [-1, 1]) out.push(p.cuboid(ctx, pr.u + s * 3.3, 5.5, pr.v, 0.7, 5.5, 2.75, 'building', 'metal'));
        out.push(p.cuboid(ctx, pr.u, 0.6, pr.v, 2.8, 0.6, 2.75, 'building', 'metal'));
      } else if (tilt > 1.3) {
        // lying on its side (fallen south)
        out.push(p.cuboid(ctx, pr.u, 2.75, pr.v + 2.75 + 6, 4, 2.75, 6, 'building', 'metal'));
      }
    });
    const S = L.silo;
    if (S && !p.siloGone && p.siloLean < 0.01) {
      const c = p.toWorld(S.u, S.h / 2 + 1.2, S.v, _p);
      out.push(cylinder(ctx, c, S.h / 2, S.r));
    }
    return out;
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  update(p: Plant, dt: number, animate: boolean): void {
    const B = this.st.get(p);
    if (!B) return;
    this.presses(p, B, dt, animate);
    if (B.flying.length) this.panes(p, B, dt);
    if (B.leanT >= 0) this.lean(p, B, dt);
    if (B.openLeft > 0) this.openStep(p, B, dt);
    if (p.layout.silo && B.leanT < 0 && !p.siloGone) this.ramCheck(p, B);
  }

  // ─────────────────────────────── paint booths ───────────────────────────────
  private boothBlow(p: Plant, i: number, hit: DamageHit | null): void {
    if (p.boothDead[i]) return;
    p.boothDead[i] = true;
    const ctx = this.sys.ctx;
    const b = p.layout.booths[i];
    p.toWorld(b.u, 4, 0, _p);
    const pos = _p.clone();
    // a coloured fireball over the F01 blast (solvent burns in the booth's colour)
    try {
      ctx.fx.blast?.({ position: pos.clone(), tier: 'huge', radius: GIGA.boothBlastR, source: 'gigafactory.booth', impulse: 22 });
    } catch {
      /* fx */
    }
    this.colourBall(pos, b.color, 9);
    try {
      ctx.fx.fuelFire?.({ position: pos.clone().setY(p.y + 0.3), size: 7, duration: GIGA.boothFireS, onWater: false });
      for (let k = 0; k < 6; k++) ctx.damage?.debris.burst(pos, { count: 2, size: 1.2, look: 'paint', color: b.color, speed: 14, hot: 0.8 });
    } catch {
      /* fx */
    }
    p.drawBooths();
    this.rebuildColliders(p);
    this.liftPanes(p, pos, GIGA.boothBlastR * 1.4, true);
    ctx.events.emit('toast', { text: `🔥 The ${b.name.toUpperCase()} paint booth went up` });
    ctx.events.emit('bigMoment', { position: pos, score: 1.8, kind: 'gigafactory.booth', radius: 26 });
    this.sys.haywire(p, true, 'damage');
    void hit;
  }

  /** A slow, rising fireball tinted in a colour (fx glow pool). */
  colourBall(pos: THREE.Vector3, color: number, R: number): void {
    const K = fxKit(this.sys.ctx);
    if (!K) return;
    _c.setHex(color);
    const n = Math.max(10, Math.round(26 * K.q));
    for (let k = 0; k < n; k++) {
      const sp = K.s.reset();
      const a = Math.random() * Math.PI * 2, r = Math.random() * R * 0.6;
      sp.x = pos.x + Math.cos(a) * r;
      sp.y = pos.y + Math.random() * R * 0.4;
      sp.z = pos.z + Math.sin(a) * r;
      sp.vx = Math.cos(a) * (3 + Math.random() * 6);
      sp.vz = Math.sin(a) * (3 + Math.random() * 6);
      sp.vy = 6 + Math.random() * 10;
      sp.air(1.1, K.wind, 3);
      sp.life = 1.4 + Math.random() * 1.2;
      sp.size0 = R * 0.4;
      sp.size1 = R * (0.9 + Math.random() * 0.6);
      sp.cell = Math.random() < 0.5 ? CELL.FLAME_A : CELL.BILLOW;
      sp.ramp = RAMP.FIREBALL;
      sp.heat = 1.6;
      sp.tint(Math.min(2, _c.r * 1.8 + 0.2), Math.min(2, _c.g * 1.8 + 0.2), Math.min(2, _c.b * 1.8 + 0.2), 1);
      K.glow.emit(sp, K.time);
    }
    // a coloured smoke column
    for (let k = 0; k < Math.round(10 * K.q) + 4; k++) {
      const sp = K.s.reset();
      sp.x = pos.x + (Math.random() - 0.5) * R;
      sp.y = pos.y + R * 0.5;
      sp.z = pos.z + (Math.random() - 0.5) * R;
      sp.vy = 5 + Math.random() * 6;
      sp.air(0.5, K.wind, 1.5);
      sp.life = 6 + Math.random() * 4;
      sp.size0 = R * 0.6;
      sp.size1 = R * 2.2;
      sp.cell = CELL.SMOKE_A;
      sp.ramp = RAMP.SMOKE_LIGHT;
      sp.heat = 0.2;
      sp.tint(_c.r * 0.8 + 0.2, _c.g * 0.8 + 0.2, _c.b * 0.8 + 0.2, 0.7);
      K.main.emit(sp, K.time);
    }
  }

  private restoreBooth(p: Plant, i: number): void {
    if (!p.boothDead[i]) return;
    p.boothDead[i] = false;
    p.drawBooths();
    this.rebuildColliders(p);
  }

  // ─────────────────────────────── presses ───────────────────────────────
  private presses(p: Plant, B: PlantBreak, dt: number, animate: boolean): void {
    const L = p.layout;
    const hay = this.sys.isHaywire(p);
    const ctx = this.sys.ctx;
    for (let i = 0; i < L.presses.length; i++) {
      if (B.pressFall[i] >= 0) {
        if (p.pressTilt[i] >= 1.45) continue;
        B.pressFall[i] += dt;
        const t = B.pressFall[i];
        const tilt = Math.min(1.45, 0.5 * 2.4 * t * t);
        p.pressTilt[i] = tilt;
        p.drawPress(i, 0, tilt);
        if (tilt >= 1.45) {
          // it lands: dust, a slam, everything under it crushed
          const P = L.presses[i];
          p.toWorld(P.u, 1, P.v + 9, _p);
          pressSlam(ctx, _p, 1.3);
          ctx.cameraRig.shake(0.5, 0.6);
          try {
            ctx.fx.dust(_p, 2.2, 0xb3ab9f);
            ctx.damage?.apply({ position: _p.clone(), radius: 7, impulse: 14, kind: 'crush', source: 'gigafactory.press' });
          } catch {
            /* fx */
          }
          this.rebuildColliders(p);
        }
        continue;
      }
      // the stroke: production = slow, HAYWIRE = slamming anything under it
      const period = hay ? 2.4 : 6;
      B.pressT[i] += dt;
      const ph = B.pressT[i] % period;
      const down = hay ? 0.25 : 0.6;
      let drop: number;
      if (ph < down) drop = (ph / down) ** 2 * 5;
      else if (ph < down + 0.3) drop = 5;
      else drop = Math.max(0, 5 * (1 - (ph - down - 0.3) / (period * 0.5)));
      const prevPh = (B.pressT[i] - dt) % period;
      if (animate) p.drawPress(i, drop, 0);
      if (prevPh < down && ph >= down) this.stamp(p, i, hay);
    }
  }

  /** The ram bottoms out: stamp whatever is on the bed (HAYWIRE: anything that rolled under). */
  private stamp(p: Plant, i: number, hay: boolean): void {
    const ctx = this.sys.ctx;
    const P = p.layout.presses[i];
    p.toWorld(P.u, 1.4, P.v, _p);
    if (p.dist < 300) pressSlam(ctx, _p, hay ? 1 : 0.45);
    if (p.dist < 60) ctx.cameraRig.shake(hay ? 0.25 : 0.08, 0.3);
    // the player's car on the bed
    const pv = ctx.vehicle as unknown as PlayerVehicle;
    if (ctx.game.mode === 'car' && pv.active && !pv.state.exploded) {
      const sp = pv.state.position;
      p.toSite(sp.x, sp.z, _uv);
      if (Math.abs(_uv.x - P.u) < 3.2 && Math.abs(_uv.y - P.v) < 3.2 && sp.y - p.y < 3) {
        pv.crushRoof();
        const d = pv.visual?.dims;
        if (d) for (const sx of [-1, 1]) pv.crumpleAt(_v.set(sx * d.halfExtents.x, d.colliderOffset.y + 0.4, 0), _ax.set(-sx, -0.6, 0).normalize(), 0.4, 1.3);
        ctx.game.slowMo(0.4, 0.9);
        ctx.events.emit('toast', { text: '🔨 STAMPED by a 1 200 t press' });
        this.sys.stats.stamped++;
      }
    }
    if (!ctx.fleet) return;
    ctx.fleet.near(_p, 4.2, NEAR);
    for (const h of NEAR) {
      const f = h as FleetVehicle;
      if (!h.alive || f.dead) continue;
      p.toSite(h.position.x, h.position.z, _uv);
      if (Math.abs(_uv.x - P.u) > 3.4 || Math.abs(_uv.y - P.v) > 3.4) continue;
      f.crush();
      for (let k = 0; k < 2; k++) f.dent(_v.set((Math.random() - 0.5) * 1.6, 1.3, (Math.random() - 0.5) * 3), 0.7);
      this.sys.stats.stamped++;
    }
    NEAR.length = 0;
    try {
      _n.set(0, 1, 0);
      if (hay || Math.random() < 0.3) ctx.fx.sparks(_p, _n, hay ? 0.9 : 0.3);
    } catch {
      /* fx */
    }
  }

  private topple(p: Plant, i: number): void {
    const B = this.st.get(p);
    if (!B || p.pressDead[i]) return;
    p.pressDead[i] = true;
    B.pressFall[i] = 0;
    this.rebuildColliders(p);
    const P = p.layout.presses[i];
    p.toWorld(P.u, 6, P.v, _p);
    try {
      this.sys.ctx.fx.sparks(_p, _n, 1);
      this.sys.ctx.fx.smoke(_p, 1);
    } catch {
      /* fx */
    }
    groanSound(this.sys.ctx, _p);
  }

  private restorePress(p: Plant, i: number): void {
    const B = this.st.get(p);
    if (!B) return;
    p.pressDead[i] = false;
    p.pressTilt[i] = 0;
    B.pressFall[i] = -1;
    p.drawPress(i, 0, 0);
    this.rebuildColliders(p);
  }

  // ─────────────────────────────── the control room ───────────────────────────────
  private controlBlow(p: Plant): void {
    const B = this.st.get(p);
    if (!B || B.controlDead) return;
    B.controlDead = true;
    const ctx = this.sys.ctx;
    const n = p.paneList.length;
    for (let k = n - CONTROL_PANES; k < n; k++) {
      p.paneList[k].st = 2;
      p.drawPane(k);
    }
    const K = p.layout.control;
    p.toWorld(K.u, K.y + 1.5, K.v, _p);
    try {
      ctx.fx.glassShards(_p, 60);
      for (let k = 0; k < 3; k++) ctx.fx.sparks(_p, _n, 1);
      ctx.fx.smoke(_p, 0.8);
    } catch {
      /* fx */
    }
    glassSound(ctx, _p, 1.2);
    klaxon(ctx, _p);
    ctx.events.emit('toast', { text: '💥 The CONTROL ROOM is gone — the robots are on their own' });
    this.sys.haywire(p, true, 'control');
  }

  private restoreControl(p: Plant): void {
    const B = this.st.get(p);
    if (!B) return;
    B.controlDead = false;
    const n = p.paneList.length;
    for (let k = n - CONTROL_PANES; k < n; k++) {
      p.paneList[k].st = 0;
      p.drawPane(k);
    }
  }

  // ─────────────────────────────── the glass roof ───────────────────────────────
  /** A blast at `at` (LOCAL) lifts the roof panes within radius R (they fly, spin and smash where they come down). */
  liftPanes(p: Plant, at: THREE.Vector3, R: number, big = false): number {
    const B = this.st.get(p);
    if (!B) return 0;
    p.toSite(at.x, at.z, _uv);
    const ay = at.y - p.y;
    const n = p.paneList.length - ROOF_PANES_OFF;
    let lifted = 0;
    for (let i = 0; i < n; i++) {
      const P = p.paneList[i];
      if (P.st !== 0) continue;
      const du = P.u - _uv.x, dv = P.v - _uv.y, dy = P.y - ay;
      const d2 = du * du + dv * dv + dy * dy;
      if (d2 > R * R) continue;
      if (B.flying.length >= GIGA.paneFly) {
        // over the flying cap: these just shatter in place
        P.st = 2;
        p.drawPane(i);
        continue;
      }
      const d = Math.sqrt(d2) || 1;
      const k = (1 - d / R) * (big ? 1.6 : 1);
      P.st = 1;
      P.t = 0;
      P.vu = (du / d) * (6 + 14 * k);
      P.vv = (dv / d) * (6 + 14 * k);
      P.vy = 9 + 22 * k + Math.random() * 6;
      P.wa = (Math.random() - 0.5) * 5;
      P.wb = (Math.random() - 0.5) * 5;
      // delay by distance: the shockwave arrives panel by panel
      P.t = -d / 120;
      B.flying.push(i);
      lifted++;
    }
    if (lifted) {
      p.toWorld(_uv.x, p.layout.hall.h, _uv.y, _p);
      glassSound(this.sys.ctx, _p, Math.min(1.5, 0.4 + lifted / 20));
    }
    return lifted;
  }

  private panes(p: Plant, B: PlantBreak, dt: number): void {
    const ctx = this.sys.ctx;
    for (let k = B.flying.length - 1; k >= 0; k--) {
      const i = B.flying[k];
      const P = p.paneList[i];
      P.t += dt;
      if (P.t < 0) continue;
      P.vy -= 9.81 * dt;
      P.u += P.vu * dt;
      P.v += P.vv * dt;
      P.y += P.vy * dt;
      P.a += P.wa * dt;
      P.b += P.wb * dt;
      // land on the floor / the pad, or a little above the roof line on the way down after 0.6 s
      if (P.y < 0.3 || P.t > 7) {
        P.st = 2;
        p.toWorld(P.u, Math.max(0.3, P.y), P.v, _p);
        try {
          if (p.dist < 400) ctx.fx.glassShards(_p, 10);
        } catch {
          /* fx */
        }
        if (Math.random() < 0.25) glassSound(ctx, _p, 0.4);
        B.flying.splice(k, 1);
      }
      p.drawPane(i);
    }
  }

  // ─────────────────────────────── the silo ───────────────────────────────
  private siloHit(p: Plant, amount: number, at: THREE.Vector3 | null): void {
    const B = this.st.get(p);
    if (!B || B.leanT >= 0 || p.siloGone) return;
    B.siloDp += amount;
    const ctx = this.sys.ctx;
    const S = p.layout.silo!;
    p.toWorld(S.u, 10, S.v, _p);
    if (p.dist < 200) ctx.cameraRig.shake(Math.min(0.4, amount / 400), 0.5);
    ctx.events.emit('gigafactory.silo', { site: p.id, phase: 'shudder', position: _p.clone() });
    // the shelves keep turning, cars start sliding off inside the glass
    const slide = Math.min(8, Math.floor(amount / 60));
    if (slide > 0) {
      const S2 = this.sys.line.state(p);
      if (S2) {
        let n = 0;
        for (const c of S2.silo) {
          if (n >= slide) break;
          if (c.st !== 0 || Math.random() < 0.6) continue;
          this.sys.line.release(p, c, 'slide', 0, 0);
          n++;
        }
        if (n) ctx.events.emit('gigafactory.silo', { site: p.id, phase: 'slide', position: _p.clone() });
      }
    }
    void at;
  }

  /** The tower goes: lean away from the hit, burst the glass, pour every car across the yard. */
  siloFall(p: Plant, at: THREE.Vector3 | null): void {
    const B = this.st.get(p);
    const S = p.layout.silo;
    if (!B || !S || B.leanT >= 0 || p.siloGone) return;
    const ctx = this.sys.ctx;
    // lean direction (site frame): away from the hit, default toward the yard (−u side … the south-west)
    let du = -0.4, dv = 1;
    if (at) {
      p.toSite(at.x, at.z, _uv);
      du = S.u - _uv.x;
      dv = S.v - _uv.y;
    }
    const l = Math.sqrt(du * du + dv * dv) || 1;
    B.leanU = du / l;
    B.leanV = dv / l;
    B.leanT = 0;
    B.pourI = 0;
    B.pourT = 0;
    p.toWorld(S.u, 20, S.v, _p);
    groanSound(ctx, _p);
    ctx.events.emit('toast', { text: '🗼 The CAR SILO is going over…' });
    ctx.events.emit('bigMoment', { position: _p.clone(), score: 2, kind: 'gigafactory.silo', radius: 60 });
    ctx.events.emit('gigafactory.silo', { site: p.id, phase: 'pour', position: _p.clone() });
    ctx.game.slowMo(0.5, 2.2);
    this.rebuildColliders(p);
  }

  private lean(p: Plant, B: PlantBreak, dt: number): void {
    const S = p.layout.silo!;
    const sr = p.siloRoot;
    const ctx = this.sys.ctx;
    B.leanT += dt;
    const t = B.leanT;
    const max = 1.42;
    const prev = p.siloLean;
    // slow start (it groans), then it goes
    const ang = Math.min(max, 0.03 * t + 0.16 * t * t * t);
    p.siloLean = ang;
    // pivot about the base edge on the lean side
    _ax.set(B.leanV, 0, -B.leanU); // horizontal axis ⟂ lean direction (rotating +y toward the lean)
    _q.setFromAxisAngle(_ax, ang);
    if (sr) {
      sr.quaternion.copy(_q);
      // base centre relative to the pivot edge, rotated
      _v.set(-B.leanU * S.r, 0, -B.leanV * S.r).applyQuaternion(_q);
      sr.position.set(S.u + B.leanU * S.r + _v.x, _v.y, S.v + B.leanV * S.r + _v.z);
    }
    // the glass lets go
    if (prev < 0.12 && ang >= 0.12) {
      if (p.siloGlass) p.siloGlass.visible = false;
      for (let k = 0; k < 6; k++) {
        _v.set(0, 6 + k * 9, 0).applyQuaternion(_q);
        p.toWorld(S.u + _v.x, _v.y, S.v + _v.z, _p);
        try {
          ctx.fx.glassShards(_p, 40);
        } catch {
          /* fx */
        }
      }
      glassSound(ctx, _p, 1.5);
    }
    // pour: the shelf cars go, top levels first
    if (ang > 0.15) {
      const L = this.sys.line.state(p);
      if (L) {
        B.pourT -= dt;
        const order = L.silo;
        while (B.pourT <= 0 && B.pourI < order.length) {
          B.pourT += 0.045;
          // top levels first
          const c = order[order.length - 1 - B.pourI++];
          if (c.st !== 0) continue;
          const dirX = B.leanU * p.c + B.leanV * p.s, dirZ = -B.leanU * p.s + B.leanV * p.c;
          if (this.sys.liveRoom(true) > 0 && Math.random() < 0.55) {
            this.sys.line.release(p, c, 'pour', dirX, dirZ);
            const f = this.sys.spawnLive(p.layout.lineDefs[c.def], c.x, c.y, c.z, c.ry, -1, true);
            if (f) {
              const col = this.sys.line.colorOf(p, c);
              if (col !== null) (f.batch as unknown as { setColor(s: number, c: THREE.Color): void }).setColor(f.slot, _c.setHex(col));
              f.body?.setLinvel({ x: c.vx, y: c.vy, z: c.vz }, true);
              this.sys.line.take(p, c);
              this.sys.stats.poured++;
              continue;
            }
          }
          this.sys.line.release(p, c, 'pour', dirX, dirZ);
          this.sys.stats.poured++;
        }
      }
    }
    if (ang >= max && prev < max) {
      // it lands: dust along the fall line, everything under it crushed
      p.siloGone = true;
      groanSound(ctx, _p);
      ctx.cameraRig.shake(0.8, 1.2);
      ctx.events.emit('vibrate', { pattern: [120, 60, 200] });
      for (let k = 1; k <= 5; k++) {
        const d = S.r + (k * S.h) / 5;
        p.toWorld(S.u + B.leanU * d, 1, S.v + B.leanV * d, _p);
        try {
          ctx.fx.dust(_p, 2.4, 0xd9d2c5);
          ctx.damage?.apply({ position: _p.clone(), radius: S.r * 0.9, impulse: 16, kind: 'crush', source: 'gigafactory.silo' });
        } catch {
          /* fx */
        }
      }
      pressSlam(ctx, _p, 1.5);
      // the fallen tower: one box collider along the fall line
      const cs = ctx.colliders;
      if (B.siloFallId >= 0) cs.remove(B.siloFallId);
      const mid = S.r + S.h / 2;
      p.toWorld(S.u + B.leanU * mid, 0, S.v + B.leanV * mid, _p);
      const o = ctx.origin.offset;
      const r = S.h / 2 + S.r + 4;
      const yaw = Math.atan2(B.leanV, B.leanU);
      B.siloFallId = cs.addStatic('gigafactory', { minX: _p.x + o.x - r, maxX: _p.x + o.x + r, minY: p.y - 5, maxY: p.y + 30, minZ: _p.z + o.z - r, maxZ: _p.z + o.z + r }, () => {
        p.sync(ctx);
        _q.setFromAxisAngle(_n.set(0, 1, 0), -yaw);
        return [p.cuboid(ctx, S.u + B.leanU * mid, S.r * 0.8, S.v + B.leanV * mid, S.h / 2, S.r * 0.8, S.r * 0.8, 'building', 'metal', _q.clone())];
      });
    }
  }

  /** `giga silo open`: cars roll out of the delivery door one by one (live fleet cars, cruising away). */
  openSilo(p: Plant): string {
    const B = this.st.get(p);
    if (!B || !p.layout.silo) return 'error: this plant has no silo';
    if (p.siloGone || B.leanT >= 0) return 'error: the silo is down';
    B.openLeft = this.sys.line.siloCount(p);
    B.openT = 0;
    p.toWorld(p.layout.silo.u, 2, p.layout.silo.v - p.layout.silo.r, _p);
    this.sys.ctx.events.emit('gigafactory.silo', { site: p.id, phase: 'open', position: _p.clone() });
    return `the silo doors are open: ${B.openLeft} cars rolling out`;
  }

  private openStep(p: Plant, B: PlantBreak, dt: number): void {
    const L = this.sys.line.state(p);
    const S = p.layout.silo;
    if (!L || !S) {
      B.openLeft = 0;
      return;
    }
    B.openT -= dt;
    if (B.openT > 0) return;
    B.openT = 0.5;
    if (this.sys.liveRoom(true) <= 0) {
      B.openLeft = 0;
      return;
    }
    const c = L.silo.find((x) => x.st === 0);
    if (!c) {
      B.openLeft = 0;
      return;
    }
    B.openLeft--;
    p.toWorld(S.u + (Math.random() - 0.5) * 3, 0.3, S.v - S.r - 3, _p);
    const yaw = p.worldYaw(-Math.PI / 2) + (Math.random() - 0.5) * 0.4;
    const col = this.sys.line.colorOf(p, c);
    const f = this.sys.spawnLive(p.layout.lineDefs[c.def], _p.x, _p.y, _p.z, yaw, col ?? -1, true);
    if (!f) {
      B.openLeft = 0;
      return;
    }
    this.sys.line.take(p, c);
    f.setAi('cruise', 10 + Math.random() * 6);
  }

  /** The player's car rams the tower (≥ siloRamKmh = it goes; slower = it shudders and sheds cars inside). */
  private ramCheck(p: Plant, B: PlantBreak): void {
    const ctx = this.sys.ctx;
    if (ctx.game.mode !== 'car' || !ctx.vehicle.active || p.dist > 200) return;
    const S = p.layout.silo!;
    const st = ctx.vehicle.state;
    p.toSite(st.position.x, st.position.z, _uv);
    const du = _uv.x - S.u, dv = _uv.y - S.v;
    const d = Math.sqrt(du * du + dv * dv);
    if (d > S.r + 3.2 || st.position.y - p.y > S.h) return;
    const v = st.velocity;
    // closing speed toward the axis
    const wx = du * p.c + dv * p.s, wz = -du * p.s + dv * p.c;
    const closing = -(v.x * wx + v.z * wz) / Math.max(0.1, d);
    if (closing * 3.6 >= GIGA.siloRamKmh) {
      this.siloFall(p, st.position);
      B.silo?.kill();
      ctx.events.emit('toast', { text: `🚗💥 RAMMED at ${Math.round(closing * 3.6)} km/h` });
    } else if (closing > 6 && B.siloDp < 1e9) {
      this.siloHit(p, closing * 12, st.position);
    }
  }

  private restoreSilo(p: Plant): void {
    const B = this.st.get(p);
    if (!B) return;
    B.leanT = -1;
    B.siloDp = 0;
    B.openLeft = 0;
    p.siloLean = 0;
    p.siloGone = false;
    if (p.siloRoot && p.layout.silo) {
      p.siloRoot.quaternion.identity();
      p.siloRoot.position.set(p.layout.silo.u, 0, p.layout.silo.v);
    }
    if (p.siloGlass) p.siloGlass.visible = true;
    if (B.siloFallId >= 0) this.sys.ctx.colliders.remove(B.siloFallId);
    B.siloFallId = -1;
    this.sys.line.restore(p);
    this.rebuildColliders(p);
  }

  /** D01 damage anywhere: panes near a blast lift off (the shockwave); big hits in the hall make it haywire. */
  onDamage(p: Plant, input: Readonly<DamageInput>): void {
    const k = input.kind;
    if (k === 'fire' || k === 'lava' || k === 'flood') return;
    const r = input.radius;
    if (r < 2.5 && k !== 'explosion') return;
    const H = p.layout.hall;
    p.toSite(input.position.x, input.position.z, _uv);
    const R = r * GIGA.paneK + GIGA.paneAdd;
    if (_uv.x < H.u0 - R || _uv.x > H.u1 + R || _uv.y < H.v0 - R || _uv.y > H.v1 + R) return;
    if (k === 'explosion' || k === 'shake' || k === 'beam' || r >= 6) this.liftPanes(p, input.position, R, r > 12);
  }

  /** Restore everything (D01 restoreAll calls the handles' onRestore; this covers our own state too). */
  restore(p: Plant): void {
    const B = this.st.get(p);
    if (!B) return;
    for (const h of [...B.booths, ...B.presses, B.control, B.silo]) if (h?.dead) h.restore();
    for (let i = 0; i < p.layout.booths.length; i++) this.restoreBooth(p, i);
    for (let i = 0; i < p.layout.presses.length; i++) this.restorePress(p, i);
    this.restoreControl(p);
    if (B.leanT >= 0 || p.siloGone || B.siloDp > 0) this.restoreSilo(p);
    else this.sys.line.restore(p);
    for (let i = 0; i < p.paneList.length; i++) {
      const P = p.paneList[i];
      if (P.st === 0) continue;
      P.st = 0;
      P.a = P.b = 0;
      P.vu = P.vv = P.vy = 0;
    }
    this.reseatPanes(p);
    B.flying.length = 0;
  }

  private reseatPanes(p: Plant): void {
    const H = p.layout.hall;
    const across = 6;
    const pw = (H.v1 - H.v0) / across;
    const pl = p.layout.S / 2;
    let i = 0;
    for (let u = H.u0 + pl / 2; u < H.u1; u += pl) {
      for (let k = 0; k < across; k++) {
        const P = p.paneList[i++];
        if (!P) return;
        P.u = u;
        P.y = H.h + 0.25;
        P.v = H.v0 + pw * (k + 0.5);
        P.a = P.b = 0;
      }
    }
    for (let k = 0; k < p.paneList.length; k++) p.drawPane(k);
  }

  isControlDead(p: Plant): boolean {
    return !!this.st.get(p)?.controlDead;
  }

  dispose(): void {
    for (const p of [...this.st.keys()]) this.siteGone(p);
  }
}

function cylinder(ctx: GameContext, c: THREE.Vector3, hh: number, r: number): RAPIER.Collider {
  const col = ctx.physics.world.createCollider(RAPIER.ColliderDesc.cylinder(hh, r).setTranslation(c.x, c.y, c.z).setCollisionGroups(groups(G.WORLD, G.ALL)));
  ctx.physics.tag(col, { kind: 'building', material: 'metal' });
  return col;
}
