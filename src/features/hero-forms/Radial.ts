import './forms.css';
import type { GameContext, HudSlot } from '../../game/contracts';
import { FORM_IDS, type FormId } from './types';

type SlotRectFn = (slot: HudSlot) => DOMRect | null;
export type RadialPick = FormId | 'puppet' | 'orb';

interface Petal { id: RadialPick | string; label: string; icon: string; color: string; pick?: () => void }

const PETALS: Petal[] = [
  { id: 'gold', label: 'GOLD', icon: '✴', color: '#ffd35a' },
  { id: 'blue', label: 'BLUE', icon: '✴', color: '#5cc8ff' },
  { id: 'violet', label: 'VIOLET', icon: '✴', color: '#b06bff' },
  { id: 'base', label: 'BASE', icon: '○', color: '#fff1c8' },
  { id: 'puppet', label: 'PUPPET', icon: '🪄', color: '#8ff5ea' },
  // H07: arms the Sky Orb (then hold FIRE to gather, release to throw)
  { id: 'orb', label: 'SKY ORB', icon: '☀', color: '#fff3b0' },
];

/** T8-N01 seam: another hero power adds a petal (Atlas form). Call before the radial first opens (create / init). */
export function addRadialPetal(p: { id: string; label: string; icon: string; color: string; pick: () => void }): void {
  if (!PETALS.some((x) => x.id === p.id)) PETALS.push(p);
}

/**
 * H04 · the phone's POWER long-press: a radial of the forms by colour (GOLD / BLUE / VIOLET / BASE) plus PUPPET (H05's
 * plane pick, which used to own the long-press). Petals fan out to the left of the POWER button; a tap on a petal
 * picks it, a tap anywhere else closes it (4 s timeout). Plain DOM, no backdrop-filter over the canvas.
 */
export class PowerRadial {
  private root: HTMLDivElement | null = null;
  private petals: HTMLButtonElement[] = [];
  private openT = 0;
  private onPick: ((p: RadialPick) => void) | null = null;

  constructor(private ctx: GameContext) {}

  private build(): HTMLDivElement {
    if (this.root) return this.root;
    const root = document.createElement('div');
    root.className = 'hf-radial';
    root.addEventListener('pointerdown', (e) => {
      if (e.target === root) {
        e.preventDefault();
        this.close();
      }
    });
    for (const p of PETALS) {
      const b = document.createElement('button');
      b.className = 'hf-petal';
      b.style.setProperty('--hf', p.color);
      b.dataset.id = p.id;
      const i = document.createElement('span');
      i.className = 'hf-icon';
      i.textContent = p.icon;
      const l = document.createElement('span');
      l.className = 'hf-label';
      l.textContent = p.label;
      b.append(i, l);
      b.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const cb = this.onPick;
        this.close();
        if (p.pick) p.pick();
        else cb?.(p.id as RadialPick);
      });
      root.append(b);
      this.petals.push(b);
    }
    (document.getElementById('ui-root') ?? document.body).append(root);
    this.root = root;
    return root;
  }

  /** Open around the POWER button; `current` = the form he is in (its petal reads as "on"). */
  open(current: FormId, onPick: (p: RadialPick) => void): void {
    const root = this.build();
    this.onPick = onPick;
    this.openT = 4;
    const ui = this.ctx.ui as unknown as { slotRect?: SlotRectFn };
    const r = ui.slotRect?.('r6') ?? null;
    const cx = r && r.width > 0 ? r.left + r.width / 2 : window.innerWidth - 60;
    const cy = r && r.width > 0 ? r.top + r.height / 2 : window.innerHeight * 0.55;
    const R = Math.min(120, Math.max(86, window.innerHeight * 0.22));
    const n = this.petals.length;
    // slot rects are viewport px; the radial is positioned inside the HUD root
    const host = root.parentElement?.getBoundingClientRect();
    const hx = host ? host.left : 0;
    const hy = host ? host.top : 0;
    for (let i = 0; i < n; i++) {
      // a fan from up-left to down-left of the button (it sits in the right column)
      const a = (100 + (160 * i) / (n - 1)) * (Math.PI / 180);
      let x = cx + Math.cos(a) * R;
      let y = cy - Math.sin(a) * R;
      x = Math.max(36, Math.min(window.innerWidth - 36, x));
      y = Math.max(44, Math.min(window.innerHeight - 36, y));
      const b = this.petals[i];
      b.style.left = `${x - hx}px`;
      b.style.top = `${y - hy}px`;
      const id = b.dataset.id ?? '';
      b.classList.toggle('on', id === current);
      b.style.transitionDelay = `${i * 25}ms`;
    }
    root.classList.add('open');
  }

  get isOpen(): boolean {
    return !!this.root?.classList.contains('open');
  }

  close(): void {
    this.root?.classList.remove('open');
    this.onPick = null;
    this.openT = 0;
  }

  /** Every frame (real time): the timeout, and closed outside hero mode / menus. */
  update(realDt: number, allowed: boolean): void {
    if (!this.isOpen) return;
    this.openT -= realDt;
    if (this.openT <= 0 || !allowed) this.close();
  }

  dispose(): void {
    this.root?.remove();
    this.root = null;
    this.petals = [];
    this.onPick = null;
  }
}

/** The next form of the POWER cycle (base → gold → blue → violet → base). */
export function nextForm(f: FormId): FormId {
  return FORM_IDS[(FORM_IDS.indexOf(f) + 1) % FORM_IDS.length];
}
