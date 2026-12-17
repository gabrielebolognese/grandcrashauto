import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { warmMaterials } from '../../core/warm';
import { len2 } from '../../core/math';
import type { GameContext } from '../../game/contracts';
import type { HostKind, WeaponDef } from '../weapons/types';
import { makePlane } from './clip';
import { SEVER } from './config';
import type { SeverSystem } from './Sever';
import type { CutRegion } from './types';

export const WEAPON_ID = 'sever';
const HOSTS: HostKind[] = ['foot', 'hero', 'car', 'truck', 'heli', 'plane', 'jet', 'ship'];

interface WeaponsLike {
  current?: WeaponDef | null;
  armed?: boolean;
  aimPoint?: THREE.Vector3;
  altHeld?: () => boolean;
  registerWeapon(def: WeaponDef): void;
  select(id: string): boolean;
}

const _plane = makePlane();
const _region: CutRegion = { ax: 0, ay: 0, az: 0, bx: 0, by: 0, bz: 0, reach: 8 };
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _o = new THREE.Vector3();
const _n = new THREE.Vector3();
const _l = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _up = new THREE.Vector3(0, 1, 0);

/**
 * The Sever wire (X01 weapon 'sever', like D07's charges): FIRE = quick cut through the aim point (tilted
 * SEVER.quickTilt away from you, + the wheel tilt), ALT hold = draw: the plane passes through the aim point at the
 * press and follows the aim until release (it contains both aim rays: a flick draws a slant), the wheel tilts it
 * ±60° round the drawn line. A white-hot guide line + a faint plane disc show the cut before it happens.
 */
export class SeverWeapon {
  private registered = false;
  private drawing = false;
  private tiltDeg = 0;
  readonly a0 = new THREE.Vector3();
  private guide: THREE.Mesh | null = null;
  private disc: THREE.Mesh | null = null;
  private mat: THREE.MeshBasicMaterial | null = null;
  private discMat: THREE.MeshBasicMaterial | null = null;
  private altPrev = false;

  constructor(private ctx: GameContext, private sys: SeverSystem) {}

  init(): void {
    const ctx = this.ctx;
    this.mat = new THREE.MeshBasicMaterial({ color: 0xfff1d6, transparent: true, opacity: 0.95, depthWrite: false, toneMapped: false });
    this.discMat = new THREE.MeshBasicMaterial({ color: 0xffb070, transparent: true, opacity: 0.1, depthWrite: false, side: THREE.DoubleSide, toneMapped: false });
    const box = new THREE.BoxGeometry(1, 1, 1);
    this.guide = new THREE.Mesh(box, this.mat);
    this.guide.name = 'sever-guide';
    this.guide.visible = false;
    this.guide.frustumCulled = false;
    this.guide.userData.owner = 'sever';
    this.guide.renderOrder = 5;
    this.disc = new THREE.Mesh(new THREE.CircleGeometry(1, 40), this.discMat);
    this.disc.name = 'sever-plane';
    this.disc.visible = false;
    this.disc.frustumCulled = false;
    this.disc.userData.owner = 'sever';
    ctx.engine.scene.add(this.guide, this.disc);
    try {
      warmMaterials(ctx, [{ material: this.mat }, { material: this.discMat }]);
    } catch {
      /* warm */
    }
    this.register();
  }

  private get weapons(): WeaponsLike | null {
    return (this.ctx.weapons as unknown as WeaponsLike | undefined) ?? null;
  }

  register(): void {
    if (this.registered) return;
    const w = this.weapons;
    if (!w) return;
    this.registered = true;
    const def: WeaponDef = {
      id: WEAPON_ID, name: 'Sever wire', icon: '〰️', hosts: HOSTS, category: 'weird',
      fire: { mode: 'semi', rate: 2.5, spreadRad: 0 },
      alt: 'mark', mag: 999, reloadS: 0.2,
      projectile: { kind: 'hitscan', speed: 3000, life: 0.1, tracerEvery: 0, range: SEVER.range },
      hit: { kind: 'beam', radius: 1, impulse: 0, fx: 'none' },
      aim: 'camera', color: 0xfff1d6, sound: 'none',
      blurb: 'Cut anything in half along a plane: FIRE = a quick slanted cut through the crosshair, hold ALT to draw the cut (flick the aim for a slant, wheel to tilt). The top holds a beat, then slides off.',
      custom: (f) => this.quickCut(f.aim),
      onWheel: (dir) => {
        if (!this.drawing) return false;
        this.tiltDeg = Math.max(-SEVER.maxTilt, Math.min(SEVER.maxTilt, this.tiltDeg + dir * SEVER.tiltStep));
        return true;
      },
      altText: () => (this.drawing ? 'CUT' : 'DRAW'),
      counter: () => (this.tiltDeg !== 0 ? `${this.tiltDeg > 0 ? '+' : ''}${this.tiltDeg}°` : null),
    };
    try {
      w.registerWeapon(def);
    } catch (err) {
      reportError('[sever] weapon registration failed', err);
    }
  }

  selectWeapon(): boolean {
    try {
      return !!this.weapons?.select(WEAPON_ID);
    } catch {
      return false;
    }
  }

  private weaponOn(): boolean {
    const w = this.weapons;
    return !!w && w.current?.id === WEAPON_ID && w.armed !== false;
  }

  /** FIRE: a quick cut through the aim point. */
  quickCut(at?: THREE.Vector3): number {
    const aim = at ?? this.weapons?.aimPoint;
    if (!aim) return 0;
    return this.quickCutAt(aim, this.ctx.engine.camera.position, SEVER.quickTilt + this.tiltDeg);
  }

  quickCutAt(aim: THREE.Vector3, from: THREE.Vector3, tiltDeg: number): number {
    let fx = aim.x - from.x, fz = aim.z - from.z;
    const fl = len2(fx, fz) || 1;
    fx /= fl;
    fz /= fl;
    const t = (tiltDeg * Math.PI) / 180;
    const p = _plane;
    p.px = aim.x;
    p.py = aim.y;
    p.pz = aim.z;
    p.nx = Math.sin(t) * fx;
    p.ny = Math.cos(t);
    p.nz = Math.sin(t) * fz;
    const h = Math.max(4, SEVER.quickHalf);
    const r = _region;
    r.ax = aim.x - fz * h;
    r.az = aim.z + fx * h;
    r.bx = aim.x + fz * h;
    r.bz = aim.z - fx * h;
    r.ay = r.by = aim.y;
    r.reach = 8;
    return this.sys.cut(p, { region: r, source: 'weapon' });
  }

  /** A drawn cut: the plane through the eye and both aim points (a0 → a1), tilted round the line. */
  drawnCut(a0: THREE.Vector3, a1: THREE.Vector3, eye: THREE.Vector3, tiltDeg: number): number {
    if (a0.distanceTo(a1) < 3) return this.quickCutAt(a1, eye, SEVER.quickTilt + tiltDeg);
    if (!this.planeFor(a0, a1, eye, tiltDeg, _n)) return 0;
    const p = _plane;
    p.px = a0.x;
    p.py = a0.y;
    p.pz = a0.z;
    p.nx = _n.x;
    p.ny = _n.y;
    p.nz = _n.z;
    const m = Math.max(2, SEVER.drawMargin);
    _l.copy(a1).sub(a0).normalize();
    const r = _region;
    r.ax = a0.x - _l.x * m;
    r.ay = a0.y - _l.y * m;
    r.az = a0.z - _l.z * m;
    r.bx = a1.x + _l.x * m;
    r.by = a1.y + _l.y * m;
    r.bz = a1.z + _l.z * m;
    r.reach = m;
    return this.sys.cut(p, { region: r, source: 'weapon' });
  }

  /** Normal of the drawn plane (the falling side: up, or away from the eye when vertical). */
  private planeFor(a0: THREE.Vector3, a1: THREE.Vector3, eye: THREE.Vector3, tiltDeg: number, out: THREE.Vector3): boolean {
    _a.copy(a0).sub(eye);
    _b.copy(a1).sub(eye);
    out.crossVectors(_a, _b);
    if (out.lengthSq() < 1e-8) return false;
    out.normalize();
    if (tiltDeg !== 0) {
      _l.copy(a1).sub(a0).normalize();
      _q.setFromAxisAngle(_l, (tiltDeg * Math.PI) / 180);
      out.applyQuaternion(_q);
    }
    if (Math.abs(out.y) < 0.1) {
      _o.copy(a0).add(a1).multiplyScalar(0.5).sub(eye);
      if (out.dot(_o) < 0) out.negate();
    } else if (out.y < 0) out.negate();
    return true;
  }

  /** Per frame: register late, ALT draw, the guide. */
  update(): void {
    if (!this.registered) this.register();
    const w = this.weapons;
    const on = this.weaponOn();
    let alt = false;
    if (on) {
      try {
        alt = !!w?.altHeld?.();
      } catch {
        alt = false;
      }
    }
    const aim = w?.aimPoint;
    const eye = this.ctx.engine.camera.position;
    if (on && aim) {
      if (alt && !this.altPrev) {
        this.drawing = true;
        this.a0.copy(aim);
      } else if (!alt && this.altPrev && this.drawing) {
        this.drawing = false;
        try {
          this.drawnCut(this.a0, aim, eye, this.tiltDeg);
        } catch (err) {
          reportError('[sever] drawn cut failed', err);
        }
      }
    } else this.drawing = false;
    this.altPrev = alt && on;
    this.drawGuide(on && !!aim, aim ?? null, eye);
  }

  private drawGuide(show: boolean, aim: THREE.Vector3 | null, eye: THREE.Vector3): void {
    const g = this.guide, d = this.disc;
    if (!g || !d) return;
    if (!show || !aim) {
      g.visible = d.visible = false;
      return;
    }
    let a: THREE.Vector3, b: THREE.Vector3;
    if (this.drawing) {
      a = _a.copy(this.a0);
      b = _b.copy(aim);
      if (a.distanceTo(b) < 1) b.x += 0.5;
    } else {
      // the quick cut line: across the view through the aim point
      let fx = aim.x - eye.x, fz = aim.z - eye.z;
      const fl = len2(fx, fz) || 1;
      fx /= fl;
      fz /= fl;
      const h = Math.max(4, SEVER.quickHalf);
      a = _a.set(aim.x - fz * h, aim.y, aim.z + fx * h);
      b = _b.set(aim.x + fz * h, aim.y, aim.z - fx * h);
    }
    const len = a.distanceTo(b);
    const dist = Math.max(5, eye.distanceTo(aim));
    const th = Math.max(0.05, dist * 0.0022) * (this.drawing ? 1.6 : 0.8);
    g.position.copy(a).add(b).multiplyScalar(0.5);
    _l.copy(b).sub(a).normalize();
    g.quaternion.setFromUnitVectors(_up.set(0, 0, 1), _l);
    g.scale.set(th, th, len);
    g.visible = true;
    if (this.mat) this.mat.opacity = this.drawing ? 0.95 : 0.45 + 0.15 * Math.sin(this.ctx.engine.time * 6);
    // the plane disc (drawing only)
    if (this.drawing && this.planeFor(this.a0, aim, eye, this.tiltDeg, _n)) {
      d.position.copy(g.position);
      d.quaternion.setFromUnitVectors(_up.set(0, 0, 1), _n);
      d.scale.setScalar(Math.max(12, len * 0.6 + SEVER.drawMargin));
      d.visible = true;
    } else d.visible = false;
  }

  dispose(): void {
    this.guide?.removeFromParent();
    this.disc?.removeFromParent();
    this.guide?.geometry.dispose();
    this.disc?.geometry.dispose();
    this.mat?.dispose();
    this.discMat?.dispose();
    this.guide = this.disc = null;
  }
}
