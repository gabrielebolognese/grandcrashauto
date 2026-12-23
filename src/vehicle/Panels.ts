import * as THREE from 'three';
import { CONFIG } from '../config';
import type { CarVisual } from '../game/contracts';

/**
 * Hinged panels of the player car (T6 · V05 Damage 2.0): doors, hood and trunk lid that spring open when their zone
 * takes enough damage points, then swing on a real hinge until they tear off. Owner: src/vehicle.
 *
 * One rigid-pendulum per panel: θ'' = (e · dc/dθ) / (4/3 |c|²) with `e` = the felt field in car space (gravity minus
 * the chassis acceleration: braking flings doors open, accelerating slams them, the outer door swings out in a turn, a
 * car on its side lets them hang), plus wind (closes front-hinged doors, lifts a popped hood up against the
 * windshield), turbulence kicks and damping. A broken latch never catches again: the panel bounces off the frame and
 * rests ajar. Works on hero cars (part meshes recentred on their bounds) and generated vehicles (GenVisual proxies
 * with an invisible box child): the hinge comes from the part's local bounds. Visual only (no colliders).
 * Nothing here caches world positions (floating-origin safe): everything is in the car's frame.
 */

export type PanelName = 'hood' | 'trunk' | 'doorL' | 'doorR' | 'doorL2' | 'doorR2';
export const PANEL_NAMES: readonly PanelName[] = ['hood', 'trunk', 'doorL', 'doorR', 'doorL2', 'doorR2'];

/** 0 shut · 1 sprung (swinging) · 2 gone (torn off / detached). */
export type PanelState = 0 | 1 | 2;

interface Panel {
  name: PanelName;
  kind: 'door' | 'hood' | 'trunk';
  obj: THREE.Object3D | null;
  /** Home transform in the root frame (identity rotation for every supported visual). */
  homeP: THREE.Vector3;
  homeQ: THREE.Quaternion;
  /** Hinge point (root frame) and axis; `sgn` turns +θ into "opening". */
  hinge: THREE.Vector3;
  axis: THREE.Vector3;
  sgn: number;
  /** Centre of the panel relative to the hinge at θ = 0 (root frame). */
  c0: THREE.Vector3;
  /** Local z of the panel centre (which door a side hit lands on). */
  z: number;
  /** Doors: +1 left (+X), −1 right. */
  side: number;
  state: PanelState;
  dp: number;
  angle: number;
  vel: number;
  ripT: number;
  slamT: number;
}

const _box = new THREE.Box3();
const _b2 = new THREE.Box3();
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _c = new THREE.Vector3();
const _d = new THREE.Vector3();
const _v = new THREE.Vector3();
const DEG = Math.PI / 180;

/** What the panels need from the car each step. */
export interface PanelFrame {
  /** Felt field in car space: gravity − chassis acceleration (m/s²). */
  field: THREE.Vector3;
  /** Forward speed (m/s, car +Z). */
  vF: number;
}

export interface PanelHost {
  /** Tear a panel off as flying debris (the part's current pose is kept). `swing` = its angular speed (rad/s). */
  tearPanel(name: PanelName, swing: number, cause: 'damage' | 'wind'): void;
  /** A sprung panel slammed into its frame / stop (clunk). `k` 0..1. */
  panelSlam?(name: PanelName, k: number): void;
}

export class Panels {
  private list: Panel[] = [];
  private visual: CarVisual | null = null;
  /** Bit per PANEL_NAMES index: sprung. */
  openMask = 0;
  goneMask = 0;

  constructor(private host: PanelHost) {}

  /** (Re)read the panels of a visual: all shut, homes = the parts' current (pristine) transforms. */
  attach(visual: CarVisual | null): void {
    this.visual = visual;
    this.hand = null;
    this.list.length = 0;
    this.openMask = this.goneMask = 0;
    if (!visual) return;
    for (const name of PANEL_NAMES) {
      const obj = visual.parts[name];
      if (!obj || obj.parent !== visual.root) continue;
      if (!localBounds(obj, _box)) continue;
      const kind: Panel['kind'] = name === 'hood' ? 'hood' : name === 'trunk' ? 'trunk' : 'door';
      // bounds in the root frame at home (panels sit unrotated at home)
      _box.min.multiply(obj.scale).add(obj.position);
      _box.max.multiply(obj.scale).add(obj.position);
      const center = _box.getCenter(new THREE.Vector3());
      const side = center.x >= 0 ? 1 : -1;
      const hinge = new THREE.Vector3();
      const axis = new THREE.Vector3();
      let sgn = 1;
      if (kind === 'door') {
        // vertical hinge at the outer front edge; opening swings the rear edge outward
        hinge.set(side > 0 ? _box.max.x : _box.min.x, center.y, _box.max.z);
        axis.set(0, 1, 0);
        sgn = -side;
      } else if (kind === 'hood') {
        // hinge at the rear edge (the windshield base); opening lifts the front
        hinge.set(center.x, _box.max.y, _box.min.z);
        axis.set(1, 0, 0);
        sgn = -1;
      } else {
        // hinge at the front (top) edge; opening lifts the rear end
        hinge.set(center.x, _box.max.y, _box.max.z);
        axis.set(1, 0, 0);
        sgn = 1;
      }
      const c0 = center.clone().sub(hinge);
      if (c0.lengthSq() < 0.01) c0.set(0, 0, kind === 'hood' ? 0.4 : -0.4);
      this.list.push({
        name, kind, obj, homeP: obj.position.clone(), homeQ: obj.quaternion.clone(), hinge, axis, sgn, c0, z: center.z, side,
        state: 0, dp: 0, angle: 0, vel: 0, ripT: 0, slamT: 0,
      });
    }
  }

  get count(): number {
    return this.list.length;
  }

  /** The door on side `side` (+1 left / −1 right) nearest local z, else null. */
  doorAt(side: number, z: number): PanelName | null {
    let best: Panel | null = null;
    for (const p of this.list) {
      if (p.kind !== 'door' || p.side !== side || p.state === 2) continue;
      if (!best || Math.abs(p.z - z) < Math.abs(best.z - z)) best = p;
    }
    return best ? best.name : null;
  }

  has(name: PanelName): boolean {
    return this.find(name) !== null;
  }

  stateOf(name: PanelName): PanelState | -1 {
    const p = this.find(name);
    return p ? p.state : -1;
  }

  /** 0..1 how far the hood stands up (0 = shut or gone). */
  get hoodOpen(): number {
    const p = this.find('hood');
    if (!p || p.state !== 1) return 0;
    return Math.min(1, p.angle / Math.max(0.1, CONFIG.vehicle.damage2.hoodMax * DEG));
  }

  private find(name: PanelName): Panel | null {
    for (const p of this.list) if (p.name === name) return p;
    return null;
  }

  /**
   * Damage points on a panel: crossing `open` springs it (with a kick), crossing `off` tears it off.
   * `k` = threshold scale (heavier vehicles). Returns 'open' | 'off' | null.
   */
  addDp(name: PanelName, dp: number, k: number, kick = 1): 'open' | 'off' | null {
    const p = this.find(name);
    if (!p || p.state === 2 || !(dp > 0)) return null;
    const D = CONFIG.vehicle.damage2;
    const open = (p.kind === 'door' ? D.doorOpen : p.kind === 'hood' ? D.hoodOpen : D.trunkOpen) * k;
    const off = (p.kind === 'door' ? D.doorOff : p.kind === 'hood' ? D.hoodOff : D.trunkOff) * k;
    p.dp += dp;
    if (p.dp >= off) {
      if (p.state === 0) this.spring(p, kick);
      this.tear(p, 'damage');
      return 'off';
    }
    if (p.state === 0 && p.dp >= open) {
      this.spring(p, kick);
      return 'open';
    }
    if (p.state === 1) p.vel += (Math.random() < 0.5 ? -1 : 1) * Math.min(6, dp * 0.08); // another hit rattles it
    return null;
  }

  /** Spring a panel open now (commands). */
  open(name: PanelName, kick = 1): boolean {
    const p = this.find(name);
    if (!p || p.state !== 0) return false;
    this.spring(p, kick);
    return true;
  }

  /** Tear a panel off now (commands). */
  tearOff(name: PanelName): boolean {
    const p = this.find(name);
    if (!p || p.state === 2) return false;
    if (p.state === 0) this.spring(p, 1);
    this.tear(p, 'damage');
    return true;
  }

  // T8 hook (FR-0004): a door opened by hand (the character gets in): k 0 shut … 1 open, no swing physics meanwhile
  private hand: PanelName | null = null;
  pose(name: PanelName, k: number): boolean {
    const p = this.find(name);
    if (!p || p.state === 2 || !p.obj || !this.visual || p.obj.parent !== this.visual.root) return false;
    this.hand = k > 0 ? name : null;
    p.state = k > 0 ? 1 : 0;
    p.angle = Math.min(1, Math.max(0, k)) * this.max(p) * 0.92;
    p.vel = p.ripT = p.slamT = 0;
    const bit = 1 << PANEL_NAMES.indexOf(name);
    this.openMask = k > 0 ? this.openMask | bit : this.openMask & ~bit;
    this.apply(p);
    return true;
  }
  /** T8 hook (FR-0004): the panel's bounds at home, root frame. */
  boundsOf(name: PanelName, out: THREE.Box3): boolean {
    const p = this.find(name);
    if (!p || p.state === 2 || !p.obj || !localBounds(p.obj, out)) return false;
    out.min.multiply(p.obj.scale).add(p.homeP);
    out.max.multiply(p.obj.scale).add(p.homeP);
    return true;
  }

  private spring(p: Panel, kick: number): void {
    p.state = 1;
    p.angle = Math.max(p.angle, this.ajar(p) * 1.5);
    p.vel = (2.5 + Math.random() * 2.5) * Math.min(2.5, Math.max(0.4, kick));
    p.ripT = 0;
    this.openMask |= 1 << PANEL_NAMES.indexOf(p.name);
  }

  private tear(p: Panel, cause: 'damage' | 'wind'): void {
    if (p.state === 2) return;
    this.apply(p); // the debris starts from the current pose
    p.state = 2;
    const i = PANEL_NAMES.indexOf(p.name);
    this.openMask &= ~(1 << i);
    this.goneMask |= 1 << i;
    this.host.tearPanel(p.name, p.vel, cause);
  }

  /** The part was detached by someone else (explosion): stop driving it. */
  markGone(name: string): void {
    const p = this.find(name as PanelName);
    if (!p || p.state === 2) return;
    p.state = 2;
    const i = PANEL_NAMES.indexOf(p.name);
    this.openMask &= ~(1 << i);
    this.goneMask |= 1 << i;
  }

  private ajar(p: Panel): number {
    const D = CONFIG.vehicle.damage2;
    return (p.kind === 'door' ? D.doorAjar : p.kind === 'hood' ? D.hoodAjar : D.trunkAjar) * DEG;
  }

  private max(p: Panel): number {
    const D = CONFIG.vehicle.damage2;
    return (p.kind === 'door' ? D.doorMax : p.kind === 'hood' ? D.hoodMax : D.trunkMax) * DEG;
  }

  /** Integrate the sprung panels (fixed step). */
  step(dt: number, f: PanelFrame): void {
    if (!this.openMask) return;
    const D = CONFIG.vehicle.damage2;
    const vF = f.vF;
    const v2 = vF * Math.abs(vF);
    for (const p of this.list) {
      if (p.state !== 1 || p.name === this.hand) continue; // T8 hook (FR-0004): held by hand
      if (!p.obj || !this.visual || p.obj.parent !== this.visual.root) {
        this.markGone(p.name);
        continue;
      }
      // c(θ) = R(sgn θ) c0 ; dc/dθ = sgn (axis × c)
      _q.setFromAxisAngle(p.axis, p.sgn * p.angle);
      _c.copy(p.c0).applyQuaternion(_q);
      _d.crossVectors(p.axis, _c).multiplyScalar(p.sgn);
      const inertia = (4 / 3) * Math.max(0.02, p.c0.lengthSq());
      let acc = f.field.dot(_d) / inertia;
      // wind
      if (p.kind === 'door') acc -= D.windDoor * v2 * Math.sin(p.angle);
      else if (p.kind === 'hood') acc += D.windHood * v2 * Math.sin(p.angle + 0.25);
      else acc += D.windHood * 0.25 * v2 * Math.sin(p.angle);
      acc += D.turbulence * Math.abs(vF) * (Math.random() * 2 - 1);
      acc -= D.hingeDamp * p.vel;
      p.vel = Math.max(-30, Math.min(30, p.vel + acc * dt));
      p.angle += p.vel * dt;
      const lo = this.ajar(p);
      const hi = this.max(p);
      if (p.angle < lo) {
        p.angle = lo;
        if (p.vel < 0) {
          const s = -p.vel;
          p.vel = s * D.slamBounce;
          if (s > 3 && p.slamT <= 0) {
            p.slamT = 0.15;
            this.host.panelSlam?.(p.name, Math.min(1, s / 14));
          }
        }
      } else if (p.angle > hi) {
        p.angle = hi;
        if (p.vel > 0) {
          const s = p.vel;
          p.vel = -s * D.slamBounce;
          if (s > 3 && p.slamT <= 0) {
            p.slamT = 0.15;
            this.host.panelSlam?.(p.name, Math.min(1, s / 14));
          }
        }
      }
      if (p.slamT > 0) p.slamT -= dt;
      // the wind rips a wide-open door (or a hood pinned up at autobahn speed) off its hinges
      const ripSpeed = D.windRipSpeed * (p.kind === 'door' ? 1 : 1.35);
      if (vF > ripSpeed && p.angle > (p.kind === 'door' ? 40 * DEG : hi * 0.85)) {
        p.ripT += dt * (1 + (vF - ripSpeed) / 15);
        if (p.ripT > D.windRipTime) this.tear(p, 'wind');
      } else p.ripT = Math.max(0, p.ripT - dt);
    }
  }

  /** Write the sprung panels' transforms (per frame). */
  update(): void {
    if (!this.openMask) return;
    for (const p of this.list) if (p.state === 1) this.apply(p);
  }

  private apply(p: Panel): void {
    const obj = p.obj;
    if (!obj || !this.visual || obj.parent !== this.visual.root) return;
    _q.setFromAxisAngle(p.axis, p.sgn * p.angle);
    _v.copy(p.homeP).sub(p.hinge).applyQuaternion(_q).add(p.hinge);
    obj.position.copy(_v);
    obj.quaternion.copy(_q).multiply(p.homeQ);
  }

  /** Angular velocity of a panel's swing in car space (for its debris), into `out`. */
  swingAxis(name: PanelName, out: THREE.Vector3): THREE.Vector3 {
    const p = this.find(name);
    if (!p) return out.set(0, 0, 0);
    return out.copy(p.axis).multiplyScalar(p.sgn * p.vel);
  }

  /** All shut again (reset / repair, after the visual took its detached parts back): parts back home. */
  reset(): void {
    this.hand = null;
    for (const p of this.list) {
      if (p.obj && this.visual && p.obj.parent === this.visual.root) {
        p.obj.position.copy(p.homeP);
        p.obj.quaternion.copy(p.homeQ);
      }
      p.state = 0;
      p.dp = 0;
      p.angle = 0;
      p.vel = 0;
      p.ripT = 0;
      p.slamT = 0;
    }
    this.openMask = this.goneMask = 0;
  }

  /** T6 (ASK-T2 rewind): panel PANEL_NAMES[i] as one float (damage points · 8 · 4096 + (angle° + 204.8) · 10). */
  rewindPack(i: number): number {
    const p = this.find(PANEL_NAMES[i]);
    if (!p) return 0;
    const a = Math.max(0, Math.min(4095, Math.round((p.angle / DEG + 204.8) * 10)));
    return Math.round(Math.max(0, Math.min(1e9, p.dp)) * 8) * 4096 + a;
  }

  /**
   * T6 (ASK-T2 rewind): panel PANEL_NAMES[i] back to `state` with its packed dp / angle (no kick, no sound). The caller
   * re-attached / detached the part itself (state 2 = gone).
   */
  rewindSet(i: number, state: PanelState, v: number): void {
    const p = this.find(PANEL_NAMES[i]);
    if (!p) return;
    const q = Math.max(0, v);
    p.dp = Math.floor(q / 4096) / 8;
    p.vel = p.ripT = p.slamT = 0;
    p.state = state;
    p.angle = state === 1 ? ((q % 4096) / 10 - 204.8) * DEG : 0;
    const bit = 1 << i;
    this.openMask = state === 1 ? this.openMask | bit : this.openMask & ~bit;
    this.goneMask = state === 2 ? this.goneMask | bit : this.goneMask & ~bit;
    if (state === 2 || !p.obj || !this.visual || p.obj.parent !== this.visual.root) return;
    if (state === 1) this.apply(p);
    else {
      p.obj.position.copy(p.homeP);
      p.obj.quaternion.copy(p.homeQ);
    }
  }

  /** For `wreck stats`. */
  summary(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const p of this.list) out[p.name] = p.state === 0 ? `shut ${Math.round(p.dp)}dp` : p.state === 1 ? `open ${Math.round(p.angle / DEG)}°` : 'gone';
    return out;
  }
}

/** Bounds of a part in its own frame: a mesh's geometry box, else its first mesh child's (GenVisual proxy box). */
function localBounds(obj: THREE.Object3D, out: THREE.Box3): boolean {
  const mesh = obj as THREE.Mesh;
  if (mesh.isMesh && mesh.geometry) {
    if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox();
    if (!mesh.geometry.boundingBox || mesh.geometry.boundingBox.isEmpty()) return false;
    out.copy(mesh.geometry.boundingBox);
    return true;
  }
  out.makeEmpty();
  for (const c of obj.children) {
    const cm = c as THREE.Mesh;
    if (!cm.isMesh || !cm.geometry) continue;
    if (!cm.geometry.boundingBox) cm.geometry.computeBoundingBox();
    if (!cm.geometry.boundingBox) continue;
    c.updateMatrix();
    _m.copy(c.matrix);
    _b2.copy(cm.geometry.boundingBox).applyMatrix4(_m);
    out.union(_b2);
  }
  return !out.isEmpty();
}
