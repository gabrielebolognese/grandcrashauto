import * as THREE from 'three';
import type { CameraOverride, CameraOverridePose, GameContext } from '../../game/contracts';
import { len2 } from '../../core/math';
import { WUI } from './config';
import { kmText, type WonderEntry } from './Catalog';
import type { Thumbs } from './Thumbs';

const OWNER = 'wondersUi.postcard';

interface AudioInternals {
  ac?: AudioContext | null;
  mixer?: { buses?: { sfx?: { input?: AudioNode } } } | null;
}

/**
 * G12 · The postcard: the first time a wonder is seen within 10 km, a 3 s shot through the rig override (owner
 * 'wondersUi.postcard'): from where your camera is, a telephoto framing of the wonder with a slow drift and push-in,
 * letterbox bars, its name in big type over the sky, a soft sting, the world at 35 %. Any key / click / touch / pad
 * button skips it (C / camera drags cancel it through the rig too). The frame at 1.3 s becomes the wonder's thumbnail.
 */
export class Postcard {
  active: WonderEntry | null = null;
  private t = 0;
  private dur = 3;
  private root: HTMLDivElement | null = null;
  private title: HTMLDivElement | null = null;
  private sub: HTMLDivElement | null = null;
  private readonly start = new THREE.Vector3();
  private readonly side = new THREE.Vector3();
  private readonly look = new THREE.Vector3();
  private readonly m = new THREE.Matrix4();
  private fov0 = 30;
  private grabbed = false;
  private armT = 0;
  private padPrev = 0;
  /** Postcards shown this session (agent state). */
  shown = 0;
  lastName = '';
  private readonly ov: CameraOverride;
  private readonly onInput = (ev: Event) => {
    if (!this.active || this.t < this.armT) return;
    if (ev.type === 'keydown' && ((ev as KeyboardEvent).repeat || (ev as KeyboardEvent).key === 'Shift')) return;
    this.stop();
  };

  constructor(
    private readonly ctx: GameContext,
    private readonly thumbs: Thumbs,
  ) {
    const self = this;
    this.ov = {
      owner: OWNER,
      blendIn: 0.55,
      blendOut: 0.6,
      shake: false,
      cancellable: true,
      pose(dt: number, out: CameraOverridePose): boolean {
        return self.pose(dt, out);
      },
      onEnd: () => {
        if (self.active) self.finish();
      },
      shift: (dx: number, dz: number) => {
        self.start.x -= dx;
        self.start.z -= dz;
      },
    };
  }

  init(): void {
    const host = document.getElementById('ui-root') ?? document.body;
    const root = document.createElement('div');
    root.className = 'wui-pc';
    root.setAttribute('aria-hidden', 'true');
    root.innerHTML = '<div class="wui-pc-bar top"></div><div class="wui-pc-bar bot"></div><div class="wui-pc-tx"><div class="wui-pc-k"></div><div class="wui-pc-nm"></div><div class="wui-pc-hint">any key skips</div></div>';
    host.append(root);
    this.root = root;
    this.title = root.querySelector('.wui-pc-nm');
    this.sub = root.querySelector('.wui-pc-k');
  }

  /** Can a postcard start now (nobody else holds the camera, no menu, no replay, no warp)? */
  canStart(): boolean {
    const ctx = this.ctx;
    if (this.active || ctx.game.state !== 'driving' || ctx.replay.active) return false;
    if (ctx.cameraRig.override || !ctx.cameraRig.setOverride) return false;
    if (ctx.features.teleport?.busy || ctx.features.god?.isOpen || ctx.nav.mapOpen) return false;
    if (ctx.ui.recMode) return false;
    return true;
  }

  begin(e: WonderEntry): boolean {
    const ctx = this.ctx;
    if (!this.canStart()) return false;
    const cam = ctx.engine.camera;
    const o = ctx.origin.offset;
    this.start.copy(cam.position);
    this.anchor(e, this.look);
    const d = Math.max(200, this.start.distanceTo(this.look));
    // telephoto: the wonder fills ~55 % of the frame height
    const vis = Math.min(e.height, 4500) * 1.15;
    this.fov0 = THREE.MathUtils.clamp((2 * Math.atan(vis / 0.55 / 2 / d) * 180) / Math.PI, 7, 55);
    // drift sideways (perpendicular to the line of sight)
    const dx = e.ax - o.x - cam.position.x, dz = e.az - o.z - cam.position.z;
    const l = len2(dx, dz) || 1;
    this.side.set(-dz / l, 0, dx / l);
    this.active = e;
    this.t = 0;
    this.dur = Math.max(1.5, Math.min(3, WUI.postcardS));
    this.armT = 0.25;
    this.grabbed = false;
    this.padPrev = padMask();
    ctx.cameraRig.setOverride!(this.ov);
    ctx.game.holdTimeScale(OWNER, Math.max(0.05, Math.min(1, WUI.postcardTime)));
    if (this.root && this.title && this.sub) {
      this.title.textContent = e.name;
      this.sub.textContent = `${e.icon} ${e.kindLabel} · ${kmText(e.d)}`;
      this.root.classList.remove('on');
      void this.root.offsetWidth; // restart the CSS animations
      this.root.classList.add('on');
    }
    window.addEventListener('keydown', this.onInput, true);
    window.addEventListener('pointerdown', this.onInput, true);
    window.addEventListener('wheel', this.onInput, { capture: true, passive: true });
    this.sting();
    this.shown++;
    this.lastName = e.name;
    return true;
  }

  private anchor(e: WonderEntry, out: THREE.Vector3): THREE.Vector3 {
    const o = this.ctx.origin.offset;
    return out.set(e.ax - o.x, e.ay + Math.min(e.height, 4500) * 0.5, e.az - o.z);
  }

  private pose(dt: number, out: CameraOverridePose): boolean {
    const e = this.active;
    if (!e) return false;
    this.t += Math.min(0.1, dt);
    if (this.t >= this.dur) return false;
    const u = this.t / this.dur;
    const s = u * u * (3 - 2 * u);
    const d = this.start.distanceTo(this.anchor(e, this.look));
    out.pos.copy(this.start).addScaledVector(this.side, d * 0.012 * s);
    out.pos.y += 6 + d * 0.004 * s;
    this.m.lookAt(out.pos, this.look, THREE.Object3D.DEFAULT_UP);
    out.quat.setFromRotationMatrix(this.m);
    out.fov = this.fov0 * (1 - 0.07 * s);
    return true;
  }

  /** Per frame (real time): pad skip + the thumbnail grab. */
  update(): void {
    const e = this.active;
    if (!e) return;
    const m = padMask();
    if (this.t >= this.armT && m & ~this.padPrev) {
      this.stop();
      return;
    }
    this.padPrev = m;
    if (!this.grabbed && this.t > 1.3) {
      this.grabbed = true;
      const id = e.id;
      // after this frame's render, before the buffer is presented and cleared
      queueMicrotask(() => {
        this.thumbs.capture(id, 0.5, 0.5, 0.72);
      });
    }
  }

  /** Skip / cancel. */
  stop(): void {
    if (!this.active) return;
    const ctx = this.ctx;
    if (ctx.cameraRig.override === this.ov) ctx.cameraRig.setOverride?.(null, 0.45);
    this.finish();
  }

  private finish(): void {
    this.active = null;
    this.ctx.game.holdTimeScale(OWNER, null);
    this.root?.classList.remove('on');
    window.removeEventListener('keydown', this.onInput, true);
    window.removeEventListener('pointerdown', this.onInput, true);
    window.removeEventListener('wheel', this.onInput, true);
  }

  /** A soft two-note chime + airy swell through the game's sfx bus (silent when audio isn't running). */
  private sting(): void {
    const a = this.ctx.audio as unknown as AudioInternals;
    const ac = a?.ac;
    const dest = a?.mixer?.buses?.sfx?.input;
    if (!ac || !dest || ac.state !== 'running') return;
    const t0 = ac.currentTime + 0.02;
    const notes = [659.25, 987.77, 1318.5];
    notes.forEach((f, i) => {
      const osc = ac.createOscillator();
      osc.type = i === 2 ? 'sine' : 'triangle';
      osc.frequency.value = f;
      const g = ac.createGain();
      const t = t0 + i * 0.14;
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(0.07 / (1 + i * 0.4), t + 0.04);
      g.gain.exponentialRampToValueAtTime(0.0005, t + 1.8);
      osc.connect(g).connect(dest);
      osc.start(t);
      osc.stop(t + 1.9);
    });
  }

  dispose(): void {
    this.stop();
    this.root?.remove();
    this.root = null;
  }
}

/** Bit mask of the pressed buttons of every pad (skip on any new press). */
function padMask(): number {
  let m = 0;
  try {
    const pads = navigator.getGamepads?.();
    if (!pads) return 0;
    for (const p of pads) {
      if (!p) continue;
      for (let i = 0; i < p.buttons.length && i < 20; i++) if (p.buttons[i].pressed) m |= 1 << i;
    }
  } catch {
    /* no pads */
  }
  return m;
}
