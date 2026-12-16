import * as THREE from 'three';
import './weapons.css';
import type { GameContext } from '../../game/contracts';
import { WCFG } from './config';
import type { Weapons } from './Weapons';

const _v = new THREE.Vector3();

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
  private uiRoot: HTMLElement | null;
  private last = { id: '', ammo: -1, mag: -1, state: '', vis: false, touch: false, mode: '', cx: -1, cy: -1, con: false, lx: -1, ly: -1, ls: -1, ll: false, lp: -1, lon: false, hit: -1, bar: -1, hot: false, zoom: false, rec: false };
  private hitT = 0;
  private hintT = 6;

  constructor(private ctx: GameContext, private w: Weapons) {
    const root = (this.root = el('div', 'wpn-root'));
    this.cross = el('div', 'wpn-cross');
    for (const c of ['t', 'b', 'l', 'r']) this.cross.append(el('i', `wpn-tick ${c}`));
    this.cross.append(el('b', 'wpn-dot'), el('u', 'wpn-ring'));
    this.lockBox = el('div', 'wpn-lock');
    this.lockLabel = el('span', 'wpn-lock-label');
    this.lockBox.append(el('i', 'c tl'), el('i', 'c tr'), el('i', 'c bl'), el('i', 'c br'), this.lockLabel);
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
    this.hint = el('div', 'wpn-hint', 'J / click fire · I / right-click alt · [ ] / wheel cycle · hold Z: weapon wheel · Alt+wheel zoom');
    root.append(this.lockBox, this.cross, this.chip, this.hint);
    this.uiRoot = document.getElementById('ui-root');
    (this.uiRoot ?? document.body).append(root);
    // desktop: the chip itself cycles on click (phone: the WEAPON slot button, see Weapons)
    this.chip.addEventListener('click', () => this.w.select('next'));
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
      if (slot.ammo !== last.ammo || def.mag !== last.mag) {
        last.ammo = slot.ammo;
        last.mag = def.mag;
        this.chipAmmo.textContent = `${slot.ammo}/${def.mag}`;
      }
      let state = '';
      let frac = slot.ammo / Math.max(1, def.mag);
      if (slot.reloadT > 0) {
        state = 'RELOAD';
        frac = 1 - slot.reloadT / Math.max(0.01, def.reloadS);
      } else if (w.overheatT > 0) state = 'OVERHEAT';
      else if (def.heatMax && slot.heat > def.heatMax * 0.6) state = 'HOT';
      else if (w.lock.locked) state = 'LOCKED';
      else if (def.alt === 'detonate') state = 'ALT = BOOM';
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
    // lock box
    const L = w.lock;
    const t = L.target;
    let on = false;
    if (t) {
      const cam = ctx.engine.camera;
      _v.copy(t.pos).project(cam);
      if (_v.z < 1 && Math.abs(_v.x) < 1.1 && Math.abs(_v.y) < 1.1) {
        on = true;
        const cv = ctx.engine.renderer.domElement;
        const W = cv.clientWidth || window.innerWidth, H = cv.clientHeight || window.innerHeight;
        const x = Math.round((_v.x * 0.5 + 0.5) * W), y = Math.round((-_v.y * 0.5 + 0.5) * H);
        const dist = cam.position.distanceTo(t.pos);
        const px = (t.radius / Math.max(1, dist)) * (H / (2 * Math.tan(THREE.MathUtils.degToRad((cam as THREE.PerspectiveCamera).fov * 0.5))));
        const size = Math.round(Math.max(34, Math.min(180, px * 2.2)) * (L.locked ? 1 : 1.6 - 0.6 * L.progress));
        const prog = Math.round(L.progress * 20);
        if (x !== last.lx || y !== last.ly || size !== last.ls || L.locked !== last.ll || prog !== last.lp) {
          last.lx = x;
          last.ly = y;
          last.ls = size;
          last.ll = L.locked;
          last.lp = prog;
          this.lockBox.style.transform = `translate3d(${x - size / 2}px, ${y - size / 2}px, 0)`;
          this.lockBox.style.width = this.lockBox.style.height = `${size}px`;
          this.lockBox.classList.toggle('locked', L.locked);
          this.lockLabel.textContent = `${L.locked ? 'LOCKED' : 'LOCKING'} · ${t.label} · ${dist < 1000 ? `${dist.toFixed(0)} m` : `${(dist / 1000).toFixed(1)} km`}`;
        }
      }
    }
    if (on !== last.lon) {
      last.lon = on;
      this.lockBox.classList.toggle('on', on);
    }
  }

  dispose(): void {
    this.root.remove();
  }
}
