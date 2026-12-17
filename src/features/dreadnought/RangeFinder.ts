import * as THREE from 'three';
import type { CameraOverride, CameraOverridePose, GameContext } from '../../game/contracts';
import { warmMaterials } from '../../core/warm';
import { skySurface } from '../../missiles/ground';
import { CONFIG } from '../../config';
import { DN } from './config';
import type { DreadSystem, War } from './Dread';
import './dreadnought.css';

/**
 * T7-N01 · RANGE FINDER: hold ALT with a gun battery out. The camera goes up to the gun director (zoom 2× → 16× with
 * the wheel / [ ]), the mouse / right stick / a drag on the right half of the phone walks the mark, the fall-of-shot
 * ellipse (1.4 % × 0.4 % of the range) sits on the water / ground there, the readout gives range, time of flight,
 * bearing and which turrets bear ("A ✓ B ✓ C ✗"). Release = FIRE. The mark is kept ABSOLUTE (LMB fires at it after).
 * Also: `farAim` = where the plain camera ray meets the sea / land out to 34 km (LMB without a mark).
 */

const DEG = Math.PI / 180;
const SEG = 48;
const _o = new THREE.Vector3();
const _d = new THREE.Vector3();
const _p = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _up = new THREE.Vector3(0, 1, 0);
const _t = new THREE.Vector3();

/** March a ray over the surface (sea counts) out to `max` m: the first point under the surface (LOCAL). */
export function farRay(ctx: GameContext, o: THREE.Vector3, d: THREE.Vector3, max: number, out: THREE.Vector3): boolean {
  let s = 20;
  let prev = 0;
  while (s < max) {
    const x = o.x + d.x * s;
    const y = o.y + d.y * s;
    const z = o.z + d.z * s;
    if (y < CONFIG.world.waterLevel - 50) break;
    if (y <= skySurface(ctx, x, z)) {
      // refine between prev and s
      let a = prev;
      let b = s;
      for (let i = 0; i < 7; i++) {
        const m = (a + b) / 2;
        if (o.y + d.y * m <= skySurface(ctx, o.x + d.x * m, o.z + d.z * m)) b = m;
        else a = m;
      }
      out.copy(o).addScaledVector(d, b);
      return true;
    }
    prev = s;
    s += Math.max(20, s * 0.018);
  }
  // below the horizon but nothing hit before max: the sea level at that distance
  if (d.y < -1e-4) {
    const t = (CONFIG.world.waterLevel - o.y) / d.y;
    if (t > 0 && t < max * 1.2) {
      out.copy(o).addScaledVector(d, t);
      return true;
    }
  }
  return false;
}

export class RangeFinder implements CameraOverride {
  readonly owner = 'dreadnought.rf';
  blendIn = 0.25;
  blendOut = 0.3;
  shake = true;
  cancellable = false;
  /** ABSOLUTE mark (x, z) + its height; valid = there is one */
  mark = { ax: 0, ay: 0, az: 0, valid: false, t: -1e9 };
  active = false;
  zoom = 2;
  private yaw = 0;
  private pitch = 0;
  private wasHeld = false;
  private ring: THREE.LineLoop | null = null;
  private el: HTMLDivElement | null = null;
  private txt: HTMLDivElement | null = null;
  private dot: HTMLDivElement | null = null;
  private frame = 0;
  private ringT = 0;
  private lastTxt = '';
  /** mouse motion without pointer lock (RMB held: the rig's drag does not move us) */
  private mdx = 0;
  private mdy = 0;
  private readonly onMove = (e: PointerEvent): void => {
    if (!this.active || e.pointerType !== 'mouse' || document.pointerLockElement) return;
    this.mdx += e.movementX || 0;
    this.mdy += e.movementY || 0;
  };

  constructor(private ctx: GameContext, private dread: DreadSystem) {}

  init(): void {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(SEG * 3), 3).setUsage(THREE.DynamicDrawUsage));
    const m = new THREE.LineBasicMaterial({ color: 0xffd25a, transparent: true, opacity: 0.95, depthTest: false, fog: false, toneMapped: false });
    const ln = new THREE.LineLoop(g, m);
    ln.name = 'dreadnought:fallOfShot';
    ln.frustumCulled = false;
    ln.visible = false;
    ln.renderOrder = 20;
    ln.userData.owner = 'dreadnought';
    ln.userData.noOriginShift = true;
    this.ctx.engine.scene.add(ln);
    this.ring = ln;
    window.addEventListener('pointermove', this.onMove, { passive: true });
    try {
      warmMaterials(this.ctx, [{ material: m, line: true, geometry: g }]);
    } catch {
      /* best effort */
    }
  }

  dispose(): void {
    window.removeEventListener('pointermove', this.onMove);
    if (this.ctx.cameraRig.override === this) this.ctx.cameraRig.setOverride?.(null, 0);
    if (this.ring) {
      this.ring.removeFromParent();
      this.ring.geometry.dispose();
      (this.ring.material as THREE.Material).dispose();
    }
    this.ring = null;
    this.el?.remove();
    this.el = null;
  }

  /** The director's eye (LOCAL) of a warship. */
  private eye(w: War, out: THREE.Vector3): THREE.Vector3 {
    const rail = w.rec.rail;
    if (!rail) return out.copy(w.pos);
    return out.copy(rail.tpl.helm).add(_t.set(0, 9, -5)).applyMatrix4(w.M);
  }

  /** The battery the range finder works for right now (null = not armed with a gun battery). */
  private battery(): 'main' | 'secondary' | null {
    const id = this.ctx.weapons?.current?.id;
    return id === 'dread.main' ? 'main' : id === 'dread.secondary' ? 'secondary' : null;
  }

  zoomStep(dir: 1 | -1): boolean {
    if (!this.active) return false;
    this.zoom = Math.max(2, Math.min(16, dir > 0 ? this.zoom / 2 : this.zoom * 2));
    return true;
  }

  /** Every frame (game dt). */
  update(_dt: number): void {
    const ctx = this.ctx;
    const W = ctx.weapons as (import('../weapons/types').IWeapons & { altHeld?: () => boolean }) | undefined;
    const w = this.dread.mine;
    const bat = this.battery();
    const held = !!w && !!bat && !!W?.altHeld?.() && ctx.game.mode === 'ship';
    if (held && !this.wasHeld) this.begin(w!);
    if (!held && this.wasHeld) this.end(!!w && !!bat, bat);
    this.wasHeld = held;
    if (!this.active || !w) {
      this.showRing(w);
      return;
    }
    // look: mouse / right stick / touch drag (slower when zoomed in)
    const s = ctx.input.state;
    const k = 0.0022 / this.zoom;
    const lx = (s.lookX ?? 0) + this.mdx;
    const ly = (s.lookY ?? 0) + this.mdy;
    this.mdx = this.mdy = 0;
    this.yaw -= lx * k;
    this.pitch = Math.max(-25 * DEG, Math.min(8 * DEG, this.pitch - ly * k));
    if ((this.frame++ & 1) === 0) {
      this.eye(w, _o);
      const cp = Math.cos(this.pitch);
      _d.set(Math.sin(this.yaw) * cp, Math.sin(this.pitch), Math.cos(this.yaw) * cp);
      const off = ctx.origin.offset;
      if (farRay(ctx, _o, _d, this.dread.reach(w, bat ?? 'main') * 1.15, _p)) {
        this.mark.ax = _p.x + off.x;
        this.mark.ay = _p.y;
        this.mark.az = _p.z + off.z;
        this.mark.valid = true;
        this.mark.t = this.dread.clock;
      }
    }
    this.showRing(w);
  }

  private begin(w: War): void {
    const ctx = this.ctx;
    const cam = ctx.engine.camera;
    _d.set(0, 0, -1).applyQuaternion(cam.quaternion);
    this.yaw = Math.atan2(_d.x, _d.z);
    this.pitch = Math.max(-25 * DEG, Math.min(8 * DEG, Math.asin(Math.max(-1, Math.min(1, _d.y)))));
    if (this.pitch > -0.2 * DEG) this.pitch = -0.6 * DEG;
    this.active = true;
    // the range finder replaces a V target
    this.dread.playerTgt = null;
    this.dread.fixedMark = null;
    if (ctx.cameraRig.setOverride && ctx.cameraRig.override !== this) ctx.cameraRig.setOverride(this);
    void w;
  }

  private end(fire: boolean, bat: 'main' | 'secondary' | null): void {
    this.active = false;
    if (this.ctx.cameraRig.override === this) this.ctx.cameraRig.setOverride?.(null, this.blendOut);
    const w = this.dread.mine;
    if (fire && w && bat && this.mark.valid) {
      const ok = this.dread.order(w, bat, this.mark.ax, this.mark.ay, this.mark.az, { cam: bat === 'main' && DN.shellCam && this.rangeOf(w) > 8000 });
      if (!ok) this.ctx.events.emit('toast', { text: '✗ no turret can bear', ms: 1200 });
    }
  }

  private rangeOf(w: War): number {
    const off = this.ctx.origin.offset;
    const dx = this.mark.ax - off.x - w.pos.x;
    const dz = this.mark.az - off.z - w.pos.z;
    return Math.sqrt(dx * dx + dz * dz);
  }

  pose(_dt: number, out: CameraOverridePose): boolean {
    const w = this.dread.mine;
    if (!this.active || !w) return false;
    this.eye(w, out.pos);
    const cp = Math.cos(this.pitch);
    _d.set(Math.sin(this.yaw) * cp, Math.sin(this.pitch), Math.cos(this.yaw) * cp);
    _t.copy(out.pos).add(_d);
    _m.lookAt(out.pos, _t, _up);
    out.quat.setFromRotationMatrix(_m);
    out.fov = 60 / this.zoom;
    return true;
  }

  onEnd(): void {
    this.active = false;
  }

  /** The fall-of-shot ellipse at the mark (while aiming, and while a salvo is in the air). */
  private showRing(w: War | null): void {
    const ln = this.ring;
    if (!ln) return;
    const inAir = !!w && this.dread.clock - this.dread.lastSalvo.t < this.dread.lastSalvo.impactIn + 2;
    const show = !!w && this.mark.valid && (this.active || inAir);
    ln.visible = show;
    if (!show || !w) return;
    this.ringT += 1;
    const off = this.ctx.origin.offset;
    const cx = this.mark.ax - off.x;
    const cz = this.mark.az - off.z;
    const dx = cx - w.pos.x;
    const dz = cz - w.pos.z;
    const R = Math.sqrt(dx * dx + dz * dz) || 1;
    const ux = dx / R;
    const uz = dz / R;
    const a = Math.max(30, DN.dispLong * R * 2);
    const b = Math.max(14, DN.dispWide * R * 2);
    const y = this.mark.ay + 3 + R * 0.0006;
    const pos = ln.geometry.getAttribute('position') as THREE.BufferAttribute;
    for (let i = 0; i < SEG; i++) {
      const t = (i / SEG) * Math.PI * 2;
      const ca = Math.cos(t) * a;
      const sb = Math.sin(t) * b;
      pos.setXYZ(i, cx + ux * ca - uz * sb, y, cz + uz * ca + ux * sb);
    }
    pos.needsUpdate = true;
  }

  /** The readout (real time, DOM). */
  uiUpdate(): void {
    const w = this.dread.mine;
    const on = this.active && !!w;
    if (!on) {
      if (this.el && this.el.style.display !== 'none') this.el.style.display = 'none';
      return;
    }
    if (!this.el) this.build();
    const el = this.el!;
    if (el.style.display !== 'block') el.style.display = 'block';
    const bat = this.battery() ?? 'main';
    const R = this.mark.valid ? this.rangeOf(w!) : 0;
    const reach = this.dread.reach(w!, bat);
    const ord = w!.orders[bat];
    const tof = ord?.tof ?? 0;
    const brg = (((Math.atan2(Math.sin(this.yaw), -Math.cos(this.yaw)) / DEG) % 360) + 360) % 360;
    const txt = `${bat === 'main' ? 'MAIN' : 'SECONDARY'} · ×${this.zoom}\nRANGE ${this.mark.valid ? (R / 1000).toFixed(1) : '--'} km${R > reach ? ' · OUT OF RANGE' : ''}${tof ? ` · TOF ${Math.round(tof)} s` : ''}\nBRG ${Math.round(brg)}° · ${this.dread.status(w!, bat)}\nrelease = FIRE · wheel / [ ] zoom`;
    if (txt !== this.lastTxt && this.txt) {
      this.lastTxt = txt;
      this.txt.textContent = txt;
    }
  }

  private build(): void {
    const el = document.createElement('div');
    el.className = 'dn-rf fade-cine';
    const ret = document.createElement('div');
    ret.className = 'dn-rf-ret';
    el.appendChild(ret);
    const dot = document.createElement('div');
    dot.className = 'dn-rf-dot';
    el.appendChild(dot);
    const t = document.createElement('div');
    t.className = 'dn-rf-txt';
    el.appendChild(t);
    (document.getElementById('ui-root') ?? document.body).appendChild(el);
    this.el = el;
    this.txt = t;
    this.dot = dot;
  }
}
