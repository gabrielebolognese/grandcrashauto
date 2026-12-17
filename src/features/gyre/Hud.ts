import './gyre.css';
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';

/**
 * T7-N06 · the sensor-station HUD (own DOM `gy-hud fade-cine`): gun, rounds, shell time of flight, slant range,
 * altitude / radius, north arrow, a target box on what the crosshair ray hits (or the pylon-locked thing), the 105 mm
 * countdown ring around the crosshair until the next impact, and (touch) the altitude / radius sliders. DOM writes
 * at 8 Hz and only on change; the box / ring every frame (transform only).
 */

export interface HudData {
  gun: string;
  rounds: string;
  tof: number;
  slant: number;
  alt: number;
  r: number;
  thermal: string;
  zoom: string;
  lock: string;
  flares: number;
  engines: number;
  phase: string;
  shells: number;
  ring: number; // 0..1 of the next shell's flight left (-1 none)
  ringS: number;
  north: number; // rad: screen angle of north
  box: { x: number; y: number; label: string; lock: boolean } | null;
}

const _v = new THREE.Vector3();

export class GyreHud {
  readonly root: HTMLDivElement;
  private tl: HTMLDivElement;
  private north: HTMLElement;
  private ring: SVGSVGElement;
  private ringC: SVGCircleElement;
  private ringT: SVGTextElement;
  private box: HTMLDivElement;
  private boxL: HTMLSpanElement;
  readonly orbit: HTMLDivElement;
  readonly altIn: HTMLInputElement;
  readonly rIn: HTMLInputElement;
  private text = '';
  private t = 0;
  private shown = false;

  constructor(ctx: GameContext, onAlt: (v: number) => void, onR: (v: number) => void) {
    const r = document.createElement('div');
    r.className = 'gy-hud fade-cine off';
    r.innerHTML = `<div class="gy-tl"></div><div class="gy-north"><b>N</b><i></i></div>
<svg class="gy-ring" viewBox="0 0 64 64"><circle cx="32" cy="32" r="28" stroke-dasharray="176" stroke-dashoffset="0"></circle><text x="32" y="60"></text></svg>
<div class="gy-box"><span></span></div>
<div class="gy-orbit fade-ext"><label>ALT <input type="range" min="1200" max="4500" step="50"></label><label>RADIUS <input type="range" min="900" max="3000" step="50"></label></div>`;
    document.body.appendChild(r);
    this.root = r;
    this.tl = r.querySelector('.gy-tl') as HTMLDivElement;
    this.north = r.querySelector('.gy-north i') as HTMLElement;
    this.ring = r.querySelector('.gy-ring') as SVGSVGElement;
    this.ringC = r.querySelector('.gy-ring circle') as SVGCircleElement;
    this.ringT = r.querySelector('.gy-ring text') as SVGTextElement;
    this.box = r.querySelector('.gy-box') as HTMLDivElement;
    this.boxL = r.querySelector('.gy-box span') as HTMLSpanElement;
    this.orbit = r.querySelector('.gy-orbit') as HTMLDivElement;
    const ins = r.querySelectorAll('.gy-orbit input');
    this.altIn = ins[0] as HTMLInputElement;
    this.rIn = ins[1] as HTMLInputElement;
    this.altIn.addEventListener('input', () => onAlt(+this.altIn.value));
    this.rIn.addEventListener('input', () => onR(+this.rIn.value));
    void ctx;
  }

  show(on: boolean): void {
    if (on === this.shown) return;
    this.shown = on;
    this.root.classList.toggle('off', !on);
  }

  toggleOrbitPanel(): void {
    this.orbit.classList.toggle('on');
  }

  update(realDt: number, d: HudData, sensor: boolean): void {
    if (!this.shown) return;
    this.t -= realDt;
    if (this.t <= 0) {
      this.t = 0.125;
      const warn = d.engines > 0 ? `\n<span class="gy-warn">⚠ ${d.engines} ENGINE${d.engines > 1 ? 'S' : ''} OUT${d.phase === 'fall' ? ' · GOING DOWN' : ''}</span>` : '';
      const txt =
        `<span class="gy-gun">${d.gun}</span>  ${d.rounds}\n` +
        `TOF ${d.tof > 0 ? d.tof.toFixed(1) + ' s' : '--'}   SLANT ${d.slant > 0 ? (d.slant / 1000).toFixed(2) + ' km' : '--'}\n` +
        `ALT ${Math.round(d.alt)} m   R ${Math.round(d.r)} m\n` +
        `${d.zoom}  ${d.thermal}${d.shells ? `  SHELLS ${d.shells}` : ''}\n` +
        `${d.lock ? `⌖ LOCK ${d.lock}\n` : ''}FLARES ${d.flares}${warn}`;
      if (txt !== this.text) {
        this.text = txt;
        this.tl.innerHTML = txt;
      }
      if (+this.altIn.value !== Math.round(d.alt) && document.activeElement !== this.altIn) this.altIn.value = String(Math.round(d.alt));
      if (+this.rIn.value !== Math.round(d.r) && document.activeElement !== this.rIn) this.rIn.value = String(Math.round(d.r));
    }
    this.north.style.transform = `rotate(${d.north.toFixed(3)}rad)`;
    // countdown ring (105 mm in the air)
    if (sensor && d.ring >= 0) {
      this.ring.style.display = '';
      this.ringC.style.strokeDashoffset = String(176 * (1 - d.ring));
      const s = d.ringS.toFixed(1);
      if (this.ringT.textContent !== s) this.ringT.textContent = s;
    } else this.ring.style.display = 'none';
    if (sensor && d.box) {
      this.box.style.display = 'block';
      this.box.style.transform = `translate(${d.box.x.toFixed(0)}px, ${d.box.y.toFixed(0)}px)`;
      this.box.classList.toggle('lock', d.box.lock);
      if (this.boxL.textContent !== d.box.label) this.boxL.textContent = d.box.label;
    } else this.box.style.display = 'none';
    void _v;
  }

  dispose(): void {
    this.root.remove();
  }
}
