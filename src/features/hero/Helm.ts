import * as THREE from 'three';
import type { GameContext, HudButtonHandle } from '../../game/contracts';
import type { Handoff } from '../../game/registry';
import type { IShips, ShipInfo, ShipVisual } from '../ships/types';
import { shipOfCollider } from '../hero-planes/shipLink';
import { HERO } from './config';
import { HIP } from './Controller';
import type { HeroSystem } from './HeroSystem';

const _p = new THREE.Vector3();
const _q = new THREE.Vector3();
const _r = new THREE.Vector3();

/**
 * Kestrel takes a ship's helm (T7 SH02 ask: `ctx.ships.boardFrom('hero')` / `boardable(pos)`).
 *  - F next to a hull (a boarding point within 12 m, big ships 30 m, or her side) = a ki streak to her bridge and the
 *    helm is yours (mode 'ship'). The context slot shows ⚓ TAKE THE HELM · <name> (F badge on desktop, a tap on phones).
 *  - F with a ship in the crosshair (≤ HERO.helmReach m) = the SWOOP: he launches at her bridge (dash acceleration, a
 *    sonic boom on long runs, through her own rigging: `ignoreShip`), lands on the roof over her helm and takes it.
 *    S / DOWN cancels it; F again (or a 5 s timeout) blinks the rest of the way.
 *  - Leaving the helm with F gives Kestrel back (T8 hook in T7's ShipPlayer.exitToShore): he bursts up off the roof
 *    over the helm with her speed (`leap`, called by HeroSystem.enter when the previous mode was 'ship').
 * The swoop's arrival is latched inside the controller step and boarded in the next frame (never Become mid-step).
 */
export class HeroHelm {
  /** the context button (TAKE THE HELM / FLY TO HER HELM) */
  btn: HudButtonHandle | null = null;
  private pollT = 0;
  /** in reach (boardable) */
  nearId = '';
  private nearName = '';
  private nearDist = Infinity;
  /** in the crosshair, beyond reach */
  farId = '';
  private farName = '';
  private farDist = 0;
  private label = '';
  /** the swoop: ship id ('' = none), seconds left, arrived (latched in the step) */
  runId = '';
  private runT = 0;
  private arrived = false;
  private readonly onArrive = () => {
    this.arrived = true;
  };
  readonly stats = { boarded: 0, swoops: 0, leaps: 0, last: '' };

  constructor(
    private ctx: GameContext,
    private sys: HeroSystem,
  ) {}

  private ships(): IShips | null {
    const s = this.ctx.ships;
    return s && typeof s.boardFrom === 'function' && typeof s.boardable === 'function' ? s : null;
  }

  /** The context button (registered with the hero's own buttons). */
  register(): HudButtonHandle | null {
    this.btn = this.ctx.ui.addButton({
      id: 'hero.helm', slot: 'context', label: 'TAKE THE HELM', icon: '⚓', modes: ['hero'], priority: 8,
      action: 'interact', // the F badge on desktop (the press itself goes through onPress)
      visible: () => this.sys.active && !this.runId && (this.nearId !== '' || this.farId !== ''),
      onPress: () => void this.interact(Infinity),
    });
    return this.btn;
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  /** HeroSystem.update (active): 5 Hz prompt poll, the swoop's moving aim point, arrival, cancel / timeout. */
  update(realDt: number): void {
    if (this.runId) this.runStep(realDt);
    this.pollT -= realDt;
    if (this.pollT > 0) return;
    this.pollT = 0.2;
    this.poll();
  }

  private poll(): void {
    const ships = this.ships();
    const sys = this.sys;
    this.nearId = this.farId = '';
    this.nearDist = Infinity;
    if (!ships || !sys.active) return this.setLabel('');
    const c = sys.centerOf(_p);
    try {
      const b = ships.boardable!(c);
      if (b) {
        this.nearId = b.id;
        this.nearName = b.name;
        this.nearDist = b.dist;
      }
    } catch {
      /* ships rebuilt */
    }
    if (!this.nearId) {
      const t = sys.target;
      if (t && t.kind === 'ship' && t.distance <= HERO.helmReach && typeof t.ref === 'number') {
        const id = shipOfCollider(this.ctx, t.ref);
        const info = id ? ships.get(id) : null;
        if (info && info.visual && this.boardableState(info)) {
          this.farId = id;
          this.farName = info.name;
          this.farDist = t.distance;
        }
      }
    }
    this.setLabel(this.nearId ? `TAKE THE HELM · ${this.nearName}` : this.farId ? `FLY TO HER HELM · ${this.farName}` : '');
  }

  /** Worth a prompt / a swoop: not in someone's hands, not a far data ship, not yours already (T7's candidate() has the
   * final word: wrecks and pieces refuse; a sinking ship can still be steered as she goes down). */
  private boardableState(info: ShipInfo): boolean {
    return info.state !== 'held' && info.state !== 'far' && info.state !== 'driven';
  }

  private setLabel(t: string): void {
    if (!t || t === this.label) return;
    this.label = t;
    this.btn?.setLabel(t);
  }

  // ─────────────────────────────── F ───────────────────────────────
  /**
   * F (or the button): the helm in reach (unless your car is nearer: `carDist`), else the swoop to the ship in the
   * crosshair, F during a swoop = blink the rest of the way. false = nothing to board (the car / toast path runs).
   */
  interact(carDist: number): boolean {
    if (!this.ships() || !this.sys.active) return false;
    if (this.runId) {
      this.finish(true);
      return true;
    }
    this.poll();
    if (this.nearId && this.nearDist <= carDist) return this.take(this.nearId);
    if (carDist < 7) return false;
    if (this.farId) return this.swoop(this.farId);
    return false;
  }

  /** `hero helm [nearest|<id>]`: the helm of that ship (in reach: at once; else the swoop). */
  command(word: string): string {
    const ships = this.ships();
    if (!ships) return 'error: no drivable ships in this build (SH02)';
    const sys = this.sys;
    let id = word && word !== 'nearest' ? word.replace(/^#/, '') : '';
    if (!id) {
      const c = sys.centerOf(_p);
      const off = this.ctx.origin.offset;
      const n = ships.nearest(c.x + off.x, c.z + off.z, HERO.helmCommandReach);
      if (!n) return `error: no ship within ${Math.round(HERO.helmCommandReach / 1000)} km (teleport to a sea, or "ship spawn liner")`;
      id = n.id;
    }
    const info = ships.get(id);
    if (!info) return `error: no ship #${id}`;
    if (!info.visual) return `error: #${id} ${info.name} is still far away / being built: fly closer first`;
    if (!this.boardableState(info)) return `error: #${id} ${info.name} cannot be boarded now (${info.state})`;
    const name = `#${id} ${info.name}`;
    if (this.runId) this.cancel();
    this.poll();
    if (this.nearId === id) return this.take(id) ? `⚓ Kestrel takes the helm of ${name}` : `error: ${name} refused the helm (wreck / held)`;
    const d = this.helmPoint(info.visual, _q).distanceTo(sys.centerOf(_p));
    if (d > HERO.helmCommandReach) return `error: ${name} is ${Math.round(d)} m away (max ${HERO.helmCommandReach})`;
    return this.swoop(id) ? `⚓ swooping ${Math.round(d)} m to the helm of ${name}` : `error: ${name} cannot be boarded`;
  }

  /** Take the helm of a ship in reach now: a ki streak to her bridge, then ctx.ships.boardFrom('hero'). */
  private take(id: string): boolean {
    const ships = this.ships();
    if (!ships) return false;
    const sys = this.sys;
    const info = ships.get(id);
    const from = sys.centerOf(_r);
    const at = info?.visual ? this.helmPoint(info.visual, _q) : _q.copy(from);
    // the streak + flares + the blink sound: he zips to the bridge as the camera cuts to her
    try {
      sys.fxs.streak(from, at, sys.kiColor);
      sys.fxs.flare(at, 0.6, sys.kiColor);
      this.ctx.events.emit('heroAction', { kind: 'blink', position: at, power: 0.7 });
    } catch {
      /* fx gone */
    }
    let ok = false;
    try {
      ok = ships.boardFrom!('hero', info?.visual ? at : from);
    } catch (err) {
      console.warn('[hero] boardFrom threw', err);
    }
    if (ok) {
      this.stats.boarded++;
      this.stats.last = info ? `#${id} ${info.name}` : `#${id}`;
    } else this.ctx.events.emit('toast', { text: '⚓ She cannot be boarded (a wreck, or in someone\'s hands)', ms: 1800 });
    return ok;
  }

  /** Launch at her bridge: autopilot to the roof over the helm (dash acceleration from far), arrival → take(). */
  private swoop(id: string): boolean {
    const ships = this.ships();
    const info = ships?.get(id);
    if (!ships || !info?.visual) return false;
    const sys = this.sys;
    const at = this.helmPoint(info.visual, _q);
    const d = at.distanceTo(sys.centerOf(_p));
    const speed = Math.max(HERO.boost, Math.min(HERO.helmMaxSpeed, d / HERO.helmTime));
    this.runId = id;
    this.runT = HERO.helmTimeout;
    this.arrived = false;
    sys.ignoreShip(id);
    sys.flyTo(at, speed, Math.max(6, Math.min(40, speed * 0.04)), this.onArrive);
    // long runs: dash acceleration (5×) without a velocity jump, a sonic boom on the way
    if (d > 150) sys.dash(Math.min(3, 0.6 + d / 800), false);
    this.stats.swoops++;
    this.ctx.events.emit('toast', { text: `⚓ To the helm of the ${info.name}!`, ms: 1300 });
    return true;
  }

  private runStep(realDt: number): void {
    const sys = this.sys;
    const ships = this.ships();
    const info = ships?.get(this.runId);
    if (!ships || !info?.visual || !this.boardableState(info) || !sys.active) return this.cancel();
    if (this.arrived) {
      this.finish(false);
      return;
    }
    const ap = sys.ctl.ap;
    // something else took the autopilot (a power, a command): the swoop is over
    if (!ap.on || ap.onArrive !== this.onArrive) return this.cancel();
    // S / DOWN calls it off (W / A / D are ignored: players fly toward her holding W when they press F)
    const st = this.ctx.input.state;
    if (st.moveY < -0.5 || st.down > 0.6) {
      this.cancel();
      return;
    }
    // she moves: aim at the roof over her helm NOW
    this.helmPoint(info.visual, ap.target);
    sys.ignoreShip(this.runId);
    this.runT -= realDt;
    if (this.runT <= 0) this.finish(true);
  }

  /** Arrived (or F again / timeout = blink there first): take the helm. */
  private finish(blink: boolean): void {
    const id = this.runId;
    const sys = this.sys;
    this.runId = '';
    this.arrived = false;
    const ap = sys.ctl.ap;
    if (ap.onArrive === this.onArrive) {
      ap.on = false;
      ap.onArrive = null;
    }
    const info = id ? this.ships()?.get(id) : null;
    if (info?.visual && blink) sys.blinkTo(this.helmPoint(info.visual, _q), { vel: null, punch: 6 });
    if (id) this.take(id);
    // never carry the ignore into the next hero session (the leap off her bridge must stand on her roof)
    sys.ignoreShip('');
  }

  cancel(): void {
    if (!this.runId) return;
    this.runId = '';
    this.arrived = false;
    const ap = this.sys.ctl.ap;
    if (ap.onArrive === this.onArrive) {
      ap.on = false;
      ap.onArrive = null;
    }
    this.sys.ignoreShip('');
  }

  // ─────────────────────────────── leaving the helm ───────────────────────────────
  /**
   * HeroSystem.enter from a helm (previous mode 'ship'): start on the roof over her helm (+ clearance) with her speed
   * and a leap up. false = no ship found there (the normal enter runs).
   */
  leap(h: Handoff, pos: THREE.Vector3, vel: THREE.Vector3): boolean {
    const ships = this.ships() ?? this.ctx.ships ?? null;
    if (!ships) return false;
    let found: ShipVisual | null = null;
    try {
      for (const s of ships.list()) {
        const v = s.visual;
        if (!v) continue;
        _p.copy(h.position);
        v.root.worldToLocal(_p);
        if (this.insideHull(v, _p, 3)) {
          found = v;
          break;
        }
      }
    } catch {
      return false;
    }
    if (!found) return false;
    // the roof over the point in her frame → world, then clear it
    found.root.worldToLocal(_p.copy(h.position));
    _p.y = this.roofOver(found, _p.x, _p.z, _p.y);
    found.root.localToWorld(_p);
    pos.set(h.position.x, _p.y + 2.2 + HIP, h.position.z);
    vel.copy(h.velocity);
    vel.y = Math.max(0, vel.y) + HERO.helmLeap;
    this.stats.leaps++;
    return true;
  }

  // ─────────────────────────────── her geometry ───────────────────────────────
  /** The roof over her helm (world, LOCAL coordinates) + 1.6 m: where the swoop lands. */
  private helmPoint(v: ShipVisual, out: THREE.Vector3): THREE.Vector3 {
    const e = v.helmEye;
    const top = this.roofOver(v, e.x, e.z, e.y);
    out.set(e.x, top + 1.6, e.z);
    return v.root.localToWorld(out);
  }

  /** Highest part-box top (root space) over (x, z) at or above `floor` (no box: floor). */
  private roofOver(v: ShipVisual, x: number, z: number, floor: number): number {
    let top = floor;
    for (const p of v.parts) {
      const c = p.boxCenter;
      const hx = p.halfExtents;
      if (Math.abs(x - c.x) > hx.x || Math.abs(z - c.z) > hx.z) continue;
      const y = c.y + hx.y;
      // masts / antennas far above the bridge: land on the deck house, not on a 40 m spar
      if (y > top && y < floor + 14) top = y;
    }
    return top;
  }

  private insideHull(v: ShipVisual, p: THREE.Vector3, margin: number): boolean {
    for (const part of v.parts) {
      const c = part.boxCenter;
      const hx = part.halfExtents;
      if (Math.abs(p.x - c.x) <= hx.x + margin && Math.abs(p.y - c.y) <= hx.y + margin && Math.abs(p.z - c.z) <= hx.z + margin) return true;
    }
    return false;
  }

  /** `hero status` / agent state. */
  status(): Record<string, unknown> {
    return {
      near: this.nearId ? { id: this.nearId, name: this.nearName, dist: Math.round(this.nearDist) } : null,
      sights: this.farId ? { id: this.farId, name: this.farName, dist: Math.round(this.farDist) } : null,
      swoop: this.runId || null,
      boarded: this.stats.boarded,
      swoops: this.stats.swoops,
      leaps: this.stats.leaps,
      last: this.stats.last || null,
    };
  }

  dispose(): void {
    this.cancel();
    this.btn?.remove();
    this.btn = null;
  }
}
