import * as THREE from 'three';
import './weapons.css';
import type { GameContext } from '../../game/contracts';
import { WCFG } from './config';
import type { WeaponTarget } from './types';
import type { Weapons } from './Weapons';

const _v = new THREE.Vector3();
const _c = new THREE.Vector3();

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

/**
 * Weapon HUD (DOM, 0 draw calls): the crosshair at the aim point (screen centre for camera aim, the projected
 * convergence point for vehicles), the lock box, and on desktop the weapon chip (icon, name, magazine, reload /
 * heat; click = next). Phone buttons FIRE / ALT / WEAPON are Z00 HUD slot buttons (registered in Weapons).
 */
export class WeaponHud {
  readonly root: HTMLDivElement;
  private cross: HTMLDivElement;
  private lockBox: HTMLDivElement;
  private lockLabel: HTMLSpanElement;
  private chip: HTMLDivElement;
  private chipIcon: HTMLSpanElement;
  private chipName: HTMLSpanElement;
  private chipAmmo: HTMLSpanElement;
  private chipBar: HTMLElement;
  private chipState: HTMLSpanElement;
  private hint: HTMLDivElement;
  /** X08: 'ALT = ' + the weapon's altText (rebuilt only when that string changes). */
  private altSrc: string | null = null;
  altStr = '';
  private altChip(t: string | null): boolean {
    if (!t) return false;
    if (t !== this.altSrc) {
      this.altSrc = t;
      this.altStr = `ALT = ${t}`;
    }
    return true;
  }
  /** X02: an arrow on the screen edge pointing at an off-screen lock. */
  private edge: HTMLDivElement;
  private uiRoot: HTMLElement | null;
  private last = {
    id: '', ammo: -1, mag: -1, state: '', vis: false, touch: false, mode: '', cx: -1, cy: -1, con: false, lx: -1, ly: -1, ls: -1, ll: false,
    lp: -1, lon: false, hit: -1, bar: -1, hot: false, zoom: false, rec: false, red: false, fly: false, tap: false, eon: false, ex: -1, ey: -1, ea: -999,
    label: '',
  };
  private hitT = 0;
  private hintT = 6;
  /** X04: the counter string on the chip (null = the magazine is shown). */
  private lastCount: string | null = null;
  /** The target the tap-to-lock box shows (phone). */
  private tapTarget: WeaponTarget | null = null;

  /** Phone layout (#ui-root.is-touch). */
  get touch(): boolean {
    return this.last.touch;
  }

  constructor(private ctx: GameContext, private w: Weapons) {
    const root = (this.root = el('div', 'wpn-root'));
    this.cross = el('div', 'wpn-cross');
    for (const c of ['t', 'b', 'l', 'r']) this.cross.append(el('i', `wpn-tick ${c}`));
    this.cross.append(el('b', 'wpn-dot'), el('u', 'wpn-ring'));
    this.lockBox = el('div', 'wpn-lock');
    this.lockLabel = el('span', 'wpn-lock-label');
    this.lockBox.append(el('i', 'c tl'), el('i', 'c tr'), el('i', 'c bl'), el('i', 'c br'), this.lockLabel);
    // X02 phone: tap the dim box on a candidate = lock it at once
    this.lockBox.addEventListener('pointerdown', (e) => {
      const t = this.tapTarget;
      if (!t || !this.lockBox.classList.contains('hint') || !t.alive()) return;
      e.preventDefault();
      e.stopPropagation();
      this.w.lockTarget(t);
      this.ctx.events.emit('vibrate', { pattern: 25 });
    });
    this.edge = el('div', 'wpn-edge');
    this.edge.append(el('i', 'wpn-edge-arrow'));
    this.chip = el('div', 'wpn-chip');
    this.chipIcon = el('span', 'wpn-chip-icon');
    this.chipName = el('span', 'wpn-chip-name');
    this.chipAmmo = el('span', 'wpn-chip-ammo');
    this.chipState = el('span', 'wpn-chip-state');
    const bar = el('div', 'wpn-chip-bar');
    this.chipBar = el('i', '');
    bar.append(this.chipBar);
    const txt = el('div', 'wpn-chip-text');
    txt.append(this.chipName, this.chipAmmo, this.chipState);
    this.chip.append(this.chipIcon, txt, bar);
    this.hint = el('div', 'wpn-hint fade-ext', 'J / click fire · I / right-click alt · [ ] / wheel cycle · hold Z: weapon wheel · Alt+wheel zoom');
    root.append(this.lockBox, this.edge, this.cross, this.chip, this.hint);
    this.uiRoot = document.getElementById('ui-root');
    (this.uiRoot ?? document.body).append(root);
    // desktop: the chip itself cycles on click (phone: the WEAPON slot button, see Weapons)
    this.chip.addEventListener('click', () => this.w.cycle(1));
  }

  update(realDt: number, armed: boolean): void {
    const { ctx, w, last } = this;
    const touch = this.uiRoot?.classList.contains('is-touch') ?? false;
    const rec = !!ctx.ui.recMode;
    const vis = armed && !ctx.replay?.active;
    if (vis !== last.vis) {
      last.vis = vis;
      this.root.classList.toggle('on', vis);
    }
    if (touch !== last.touch) {
      last.touch = touch;
      this.root.classList.toggle('touch', touch);
    }
    if (rec !== last.rec) {
      last.rec = rec;
      this.root.classList.toggle('rec', rec);
    }
    if (!vis) return;
    const host = w.host;
    const mode = host ? (host.kind === 'foot' ? 'foot' : host.kind === 'plane' || host.kind === 'jet' ? 'plane' : 'car') : '';
    if (mode !== last.mode) {
      if (last.mode) this.root.classList.remove(`m-${last.mode}`);
      if (mode) this.root.classList.add(`m-${mode}`);
      last.mode = mode;
    }
    // chip
    const slot = w.slot;
    const def = slot?.def ?? null;
    if (def && def.id !== last.id) {
      last.id = def.id;
      this.chipIcon.textContent = def.icon;
      this.chipName.textContent = def.name;
      this.chip.classList.remove('switch');
      void this.chip.offsetWidth;
      this.chip.classList.add('switch');
    }
    if (def && slot) {
      // X04: charges out ('C4 7/10') instead of the magazine
      const cnt = def.counter ? def.counter() : null;
      if (cnt !== null) {
        if (cnt !== this.lastCount) {
          this.lastCount = cnt;
          last.ammo = -1;
          this.chipAmmo.textContent = cnt;
        }
      } else if (slot.ammo !== last.ammo || def.mag !== last.mag || this.lastCount !== null) {
        this.lastCount = null;
        last.ammo = slot.ammo;
        last.mag = def.mag;
        this.chipAmmo.textContent = `${slot.ammo}/${def.mag}`;
      }
      let state = '';
      let frac = slot.ammo / Math.max(1, def.mag);
      // X02 tube racks reload one tube at a time: RELOAD only once every tube is empty
      if (def.reloadEach && slot.reloadT > 0) frac = (slot.ammo + 1 - slot.reloadT / Math.max(0.01, def.reloadS)) / Math.max(1, def.mag);
      if (slot.reloadT > 0 && (!def.reloadEach || slot.ammo === 0)) {
        state = 'RELOAD';
        if (!def.reloadEach) frac = 1 - slot.reloadT / Math.max(0.01, def.reloadS);
      } else if (w.overheatT > 0) state = 'OVERHEAT';
      else if (def.heatMax && slot.heat > def.heatMax * 0.6) state = 'HOT';
      else if (w.lock.locked) state = 'LOCKED';
      else if (def.altText && this.altChip(def.altText())) state = this.altStr;
      else if (def.alt === 'detonate') state = 'ALT = BOOM';
      else if (def.alt === 'mark') state = 'ALT = MARK';
      else if (def.alt === 'beam') state = 'ALT = BEAM';
      if (state !== 'RELOAD' && mode === 'plane' && (ctx.planes.state.blackout ?? 0) > 0) state = 'BLACKOUT'; // E03 radome strike
      if (state !== last.state) {
        last.state = state;
        this.chipState.textContent = state;
        this.chip.dataset.state = state.toLowerCase().replace(/[^a-z]/g, '');
      }
      const bar = Math.round(Math.max(0, Math.min(1, frac)) * 200);
      if (bar !== last.bar) {
        last.bar = bar;
        this.chipBar.style.transform = `scaleX(${bar / 200})`;
      }
    }
    // hint fades after a few seconds of play (desktop)
    if (this.hintT > 0) {
      this.hintT -= realDt;
      if (this.hintT <= 0) this.hint.classList.add('gone');
    }
    // crosshair (DOM writes only on change)
    const c = w.cross;
    const cx = Math.round(c.x), cy = Math.round(c.y);
    if (cx !== last.cx || cy !== last.cy || c.on !== last.con) {
      last.cx = cx;
      last.cy = cy;
      last.con = c.on;
      this.cross.style.transform = `translate3d(${cx}px, ${cy}px, 0)`;
      this.cross.classList.toggle('off', !c.on);
    }
    if (w.lastHitT !== last.hit) {
      last.hit = w.lastHitT;
      this.hitT = 0.12;
      this.cross.classList.add('hit');
    }
    if (this.hitT > 0) {
      this.hitT -= realDt;
      if (this.hitT <= 0) this.cross.classList.remove('hit');
    }
    const hot = !!(def?.heatMax && slot && slot.heat > def.heatMax * 0.6) || w.overheatT > 0;
    if (hot !== last.hot) {
      last.hot = hot;
      this.cross.classList.toggle('hot', hot);
    }
    const zoom = w.zoomK > 0.5;
    if (zoom !== last.zoom) {
      last.zoom = zoom;
      this.cross.classList.toggle('zoom', zoom);
    }
    // lock box (X02: red style, flashing white while your missile flies at it, the phone's tap-to-lock box)
    const L = w.lock;
    const hintT = !L.target && last.touch ? w.lockHint : null;
    const t = L.target ?? hintT;
    this.tapTarget = hintT;
    const red = w.current?.lock?.style === 'red';
    if (red !== last.red) {
      last.red = red;
      this.lockBox.classList.toggle('red', red);
      this.edge.classList.toggle('red', red);
    }
    const fly = !!L.target && w.lockInFlight > 0;
    if (fly !== last.fly) {
      last.fly = fly;
      this.lockBox.classList.toggle('inflight', fly);
    }
    const tap = !!hintT;
    if (tap !== last.tap) {
      last.tap = tap;
      last.lp = -1;
      this.lockBox.classList.toggle('hint', tap);
    }
    let on = false;
    let eon = false;
    if (t) {
      const cam = ctx.engine.camera;
      _v.copy(t.pos).project(cam);
      const cv = ctx.engine.renderer.domElement;
      const W = cv.clientWidth || window.innerWidth, H = cv.clientHeight || window.innerHeight;
      if (_v.z < 1 && Math.abs(_v.x) < 1.1 && Math.abs(_v.y) < 1.1) {
        on = true;
        const x = Math.round((_v.x * 0.5 + 0.5) * W), y = Math.round((-_v.y * 0.5 + 0.5) * H);
        const dist = cam.position.distanceTo(t.pos);
        const px = (t.radius / Math.max(1, dist)) * (H / (2 * Math.tan(THREE.MathUtils.degToRad((cam as THREE.PerspectiveCamera).fov * 0.5))));
        const size = Math.round(Math.max(tap ? 56 : 34, Math.min(180, px * 2.2)) * (L.locked || tap ? 1 : 1.6 - 0.6 * L.progress));
        const prog = Math.round(L.progress * 20);
        if (x !== last.lx || y !== last.ly || size !== last.ls || L.locked !== last.ll || prog !== last.lp) {
          const dtx = dist < 1000 ? `${dist.toFixed(0)} m` : `${(dist / 1000).toFixed(1)} km`;
          last.lx = x;
          last.ly = y;
          last.ls = size;
          last.ll = L.locked;
          last.lp = prog;
          this.lockBox.style.transform = `translate3d(${x - size / 2}px, ${y - size / 2}px, 0)`;
          this.lockBox.style.width = this.lockBox.style.height = `${size}px`;
          this.lockBox.classList.toggle('locked', L.locked);
          const label = `${tap ? 'TAP TO LOCK' : L.locked ? 'LOCKED' : 'LOCKING'} · ${t.label} · ${dtx}`;
          if (label !== last.label) {
            last.label = label;
            this.lockLabel.textContent = label;
          }
        }
      } else if (L.target) {
        // off screen: an arrow on the screen edge toward it (behind the camera: the far side)
        _c.copy(t.pos).applyMatrix4(cam.matrixWorldInverse);
        const a = Math.atan2(_c.y, _c.x);
        const hx = W / 2 - 46, hy = H / 2 - 46;
        const ca = Math.cos(a), sa = Math.sin(a);
        const k = Math.min(hx / Math.max(1e-3, Math.abs(ca)), hy / Math.max(1e-3, Math.abs(sa)));
        const ex = Math.round(W / 2 + ca * k), ey = Math.round(H / 2 - sa * k);
        const ea = Math.round(-a * 50) / 50;
        eon = true;
        if (ex !== last.ex || ey !== last.ey || ea !== last.ea) {
          last.ex = ex;
          last.ey = ey;
          last.ea = ea;
          this.edge.style.transform = `translate3d(${ex - 18}px, ${ey - 18}px, 0) rotate(${ea}rad)`;
        }
        this.edge.classList.toggle('locked', L.locked);
      }
    }
    if (on !== last.lon) {
      last.lon = on;
      this.lockBox.classList.toggle('on', on);
    }
    if (eon !== last.eon) {
      last.eon = eon;
      this.edge.classList.toggle('on', eon);
    }
  }

  dispose(): void {
    this.root.remove();
  }
}
