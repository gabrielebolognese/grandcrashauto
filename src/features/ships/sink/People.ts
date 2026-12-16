import * as THREE from 'three';
import type { AvatarGroupHandle, GameContext } from '../../../game/contracts';
import { SHIP_SPECS, SHIPS_CFG } from '../config';
import type { ShipRec } from '../Ships';
import '../../ragdolls/types';

const N = 24;
const _m = new THREE.Matrix4();
const _l = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _w = new THREE.Vector3();
const _s = new THREE.Vector3(1, 1, 1);
const _y = new THREE.Vector3(0, 1, 0);

const enum Ph {
  Off = 0,
  Deck = 1,
  Fall = 2,
  Gone = 3,
}

interface Person {
  ph: Ph;
  /** on deck: root-space position; falling (no C03): LOCAL world position + velocity */
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  yaw: number;
  /** its region (deck floor y, half extents) */
  reg: number;
  clip: string;
  speed: number;
  t: number;
}

/**
 * SH03 · people on a sinking ship: ONE avatar group (≤ 24 people, one draw) on the decks of the nearest sinking big ship
 * near the camera. They mill about, then RUN to the high side as she lists (uphill toward the stern as she trims), and
 * once she lists past `jumpListDeg`, after the split or on ABANDON SHIP they go over the rail one by one (≤ 24, phones
 * 8): C03 ragdolls when that feature runs (they splash and float), else a tumbling ballistic arc that vanishes in a
 * small splash. LOCAL world coordinates for the fallers (shifted on originShift).
 */
export class Crowd {
  private group: AvatarGroupHandle | null = null;
  private tried = false;
  rec: ShipRec | null = null;
  private readonly p: Person[] = [];
  private jumpT = 0;
  /** people over the side since the start (agent state) */
  jumped = 0;
  private alive = 0;

  constructor(private ctx: GameContext) {
    for (let i = 0; i < N; i++) this.p.push({ ph: Ph.Off, x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, yaw: 0, reg: 0, clip: 'idle', speed: 3, t: 0 });
  }

  private ensure(): AvatarGroupHandle | null {
    if (this.group || this.tried) return this.group;
    this.tried = true;
    const looks = Array.from({ length: N }, (_, i) => (i % 7 === 3 ? 'hostess' : 'passenger') as 'passenger' | 'hostess');
    try {
      this.group = this.ctx.npcs.createAvatarGroup?.(looks, 0x51a4) ?? null;
    } catch {
      this.group = null;
    }
    if (this.group) {
      const o = this.group.object;
      o.userData.noOriginShift = true;
      o.userData.owner = 'ships';
      o.visible = false;
      this.ctx.engine.scene.add(o);
    }
    return this.group;
  }

  /** People on this ship's decks (a new ship takes the crowd: the old one's people are gone). */
  attach(r: ShipRec): void {
    if (this.rec === r) return;
    const g = this.ensure();
    const rail = r.rail;
    if (!g || !rail) return;
    const tpl = rail.tpl;
    const regs = tpl.regions.length ? tpl.regions : null;
    this.rec = r;
    this.alive = 0;
    const spec = SHIP_SPECS[r.type];
    const want = Math.min(N, Math.max(6, Math.round(spec.L / 12)));
    for (let i = 0; i < N; i++) {
      const pp = this.p[i];
      if (i >= want) {
        pp.ph = Ph.Off;
        g.hide(i);
        continue;
      }
      pp.ph = Ph.Deck;
      pp.reg = regs ? i % regs.length : -1;
      if (regs) {
        const R = regs[pp.reg];
        pp.x = R.center.x + (Math.random() * 2 - 1) * R.half.x * 0.85;
        pp.z = R.center.z + (Math.random() * 2 - 1) * R.half.z * 0.85;
        pp.y = R.center.y - R.half.y;
      } else {
        pp.x = (Math.random() * 2 - 1) * spec.B * 0.3;
        pp.z = (Math.random() * 2 - 1) * spec.L * 0.25;
        pp.y = tpl.deckY;
      }
      pp.yaw = Math.random() * Math.PI * 2;
      pp.speed = 2.6 + Math.random() * 1.8;
      pp.clip = '';
      pp.t = Math.random() * 3;
      this.alive++;
    }
    this.jumpT = 1.5;
  }

  detach(): void {
    this.rec = null;
    if (this.group) {
      for (let i = 0; i < N; i++) {
        this.p[i].ph = Ph.Off;
        this.group.hide(i);
      }
      this.group.object.visible = false;
    }
  }

  shift(dx: number, dz: number): void {
    for (const pp of this.p) {
      if (pp.ph !== Ph.Fall) continue;
      pp.x -= dx;
      pp.z -= dz;
    }
  }

  private play(i: number, clip: string, rate = 1): void {
    const pp = this.p[i];
    if (pp.clip === clip) return;
    pp.clip = clip;
    this.group?.play(i, clip, 0.25, rate);
  }

  /**
   * Per frame while attached. list / trim in deg (list + = starboard down, trim + = bow down); `jump` = they may go
   * over the side now.
   */
  update(dt: number, listDeg: number, trimDeg: number, jump: boolean): void {
    const g = this.group;
    const r = this.rec;
    if (!g) return;
    const rail = r && !r.dead ? r.rail : null;
    const ctx = this.ctx;
    const C = SHIPS_CFG;
    const regs = rail?.tpl.regions ?? [];
    g.object.visible = true;
    if (rail) rail.visual.root.updateMatrixWorld();
    // the high side (+x port when she lists to starboard) and uphill along the hull
    const high = listDeg > 2.5 ? 1 : listDeg < -2.5 ? -1 : 0;
    const uphill = trimDeg > 3 ? -1 : trimDeg < -3 ? 1 : 0;
    const cap = ctx.quality.isMobile ? C.jumpersPhone : C.jumpers;
    if (jump && this.jumped < cap) this.jumpT -= dt;
    for (let i = 0; i < N; i++) {
      const pp = this.p[i];
      if (pp.ph === Ph.Off || pp.ph === Ph.Gone) continue;
      if (pp.ph === Ph.Deck) {
        if (!rail) {
          pp.ph = Ph.Gone;
          g.hide(i);
          continue;
        }
        const R = pp.reg >= 0 ? regs[pp.reg] : null;
        const pc = rail.piece;
        if (pc && (pp.z < pc.z0 || pp.z > pc.z1)) {
          // their deck went with the other half
          pp.ph = Ph.Gone;
          g.hide(i);
          continue;
        }
        const hx = R ? R.half.x : SHIP_SPECS[r!.type].B * 0.35;
        const cx = R ? R.center.x : 0;
        const cz = R ? R.center.z : 0;
        const hz = R ? R.half.z : SHIP_SPECS[r!.type].L * 0.25;
        // where they run: the high rail / uphill; calm: wander
        let tx = pp.x;
        let tz = pp.z;
        if (high !== 0) tx = cx + high * (hx - 0.6);
        if (uphill !== 0) tz = cz + uphill * (hz - 1);
        if (high === 0 && uphill === 0) {
          pp.t -= dt;
          if (pp.t <= 0) {
            pp.t = 2 + Math.random() * 4;
            pp.vx = cx + (Math.random() * 2 - 1) * hx * 0.8;
            pp.vz = cz + (Math.random() * 2 - 1) * hz * 0.8;
          }
          tx = pp.vx || pp.x;
          tz = pp.vz || pp.z;
        }
        const dx = tx - pp.x;
        const dz = tz - pp.z;
        const d = Math.sqrt(dx * dx + dz * dz);
        const panic = high !== 0 || uphill !== 0 || jump;
        if (d > 0.4) {
          const v = (panic ? pp.speed : 1.2) * dt;
          const k = Math.min(1, v / d);
          pp.x += dx * k;
          pp.z += dz * k;
          pp.yaw = Math.atan2(dx, dz);
          this.play(i, panic ? 'run' : 'walk', panic ? 1.1 : 1);
        } else this.play(i, panic ? 'flail' : 'idle');
        // over the side
        if (jump && this.jumpT <= 0 && this.jumped < cap) {
          this.jumpT = 0.35 + Math.random() * 0.9;
          this.overboard(i, high !== 0 ? high : pp.x >= cx ? 1 : -1);
          continue;
        }
        _q.setFromAxisAngle(_y, pp.yaw);
        _l.compose(_p.set(pp.x, pp.y, pp.z), _q, _s);
        _m.multiplyMatrices(rail.visual.root.matrixWorld, _l);
        g.setMatrix(i, _m);
      } else if (pp.ph === Ph.Fall) {
        // no C03: a tumbling arc into the sea, gone in a small splash
        pp.vy -= 9.81 * dt;
        pp.x += pp.vx * dt;
        pp.y += pp.vy * dt;
        pp.z += pp.vz * dt;
        const lvl = r ? r.level : 0;
        if (pp.y <= lvl) {
          pp.ph = Ph.Gone;
          g.hide(i);
          try {
            ctx.fx.splash?.({ position: _p.set(pp.x, lvl, pp.z), velocity: _w.set(pp.vx, pp.vy, pp.vz), size: 0.4 });
          } catch {
            /* fx gone */
          }
          continue;
        }
        _q.setFromAxisAngle(_y, pp.yaw);
        _m.compose(_p.set(pp.x, pp.y, pp.z), _q, _s);
        g.setMatrix(i, _m);
      }
    }
    g.setFill(0.6);
    g.update(dt);
  }

  /** Person i goes over the rail on `side` (+1 port). */
  private overboard(i: number, side: number): void {
    const pp = this.p[i];
    const r = this.rec;
    const rail = r?.rail;
    const g = this.group;
    if (!r || !rail || !g) return;
    const ctx = this.ctx;
    this.jumped++;
    // the launch: from the deck, out over the side, with the ship's motion
    rail.toWorld(_p.set(pp.x, pp.y + 0.05, pp.z), _w);
    _p.set(side, 0, 0).applyQuaternion(rail.curQ);
    _p.y = 0;
    _p.normalize();
    const out = 3.5 + Math.random() * 2;
    const vx = rail.vel.x + _p.x * out + (Math.random() - 0.5) * 1.2;
    const vy = rail.vel.y + 2.2 + Math.random() * 1.8;
    const vz = rail.vel.z + _p.z * out + (Math.random() - 0.5) * 1.2;
    const yaw = Math.atan2(_p.x, _p.z);
    let id = -1;
    const rd = ctx.ragdolls;
    if (rd) {
      _q.setFromAxisAngle(_y, yaw);
      _m.compose(_w, _q, _s);
      try {
        id = rd.launch({
          look: 'passenger', seed: 0x51a4 + i * 31 + this.jumped, from: { matrix: _m, clip: 'run', t: 0.2 },
          velocity: { x: vx, y: vy, z: vz }, spin: { x: (Math.random() - 0.5) * 3, y: (Math.random() - 0.5) * 2, z: (Math.random() - 0.5) * 3 },
          owner: { kind: 'none', lieTime: Infinity }, source: 'fall', conscious: true,
        });
      } catch {
        id = -1;
      }
    }
    if (id >= 0) {
      pp.ph = Ph.Gone;
      g.hide(i);
      return;
    }
    // fallback: a tumbling arc (LOCAL world)
    pp.ph = Ph.Fall;
    pp.x = _w.x;
    pp.y = _w.y;
    pp.z = _w.z;
    pp.vx = vx;
    pp.vy = vy;
    pp.vz = vz;
    pp.yaw = yaw;
    this.play(i, 'tumble', 1.2);
  }

  /** people still aboard */
  get aboard(): number {
    let n = 0;
    for (const pp of this.p) if (pp.ph === Ph.Deck) n++;
    return n;
  }

  dispose(): void {
    if (this.group) {
      this.group.object.removeFromParent();
      this.group.dispose();
    }
    this.group = null;
  }
}
