import { RING_COLORS } from '../../terrain/biomes/types';
import './world.css';

/**
 * W02 · The biome title card: "VIOLET FOREST" in wide tracking, a glowing rule in the biome's far colour and
 * "ring 2 · uncanny · 14.2 km from Coastline". Crossing into a new distance ring adds an "ENTERING RING 2" kicker and
 * a short glow of the ring's colour around the screen edges. DOM only, pointer-events none.
 */


export interface CardInfo {
  name: string;
  ring: number;
  ringWord: string;
  color: number;
  distKm: number;
  ringChanged: boolean;
}

const hex = (c: number) => `#${(c & 0xffffff).toString(16).padStart(6, '0')}`;

export class BiomeCard {
  private el: HTMLDivElement;
  private kicker: HTMLDivElement;
  private name: HTMLDivElement;
  private sub: HTMLDivElement;
  private veil: HTMLDivElement;
  private tOut = 0;
  private tHide = 0;
  private tVeil = 0;

  constructor() {
    const root = document.getElementById('ui-root') ?? document.body;
    this.veil = document.createElement('div');
    this.veil.className = 'wr-veil';
    this.el = document.createElement('div');
    this.el.className = 'wr-card';
    this.el.setAttribute('aria-live', 'polite');
    this.kicker = document.createElement('div');
    this.kicker.className = 'wr-kicker';
    this.name = document.createElement('div');
    this.name.className = 'wr-name';
    const rule = document.createElement('div');
    rule.className = 'wr-rule';
    rule.append(document.createElement('i'));
    this.sub = document.createElement('div');
    this.sub.className = 'wr-sub';
    this.el.append(this.kicker, this.name, rule, this.sub);
    root.append(this.veil, this.el);
  }

  show(c: CardInfo, holdMs: number): void {
    this.clearTimers();
    const ringCol = RING_COLORS[c.ring] ?? '#ffffff';
    this.el.style.setProperty('--wr-c', hex(c.color));
    this.el.style.setProperty('--wr-r', ringCol);
    this.veil.style.setProperty('--wr-r', ringCol);
    this.kicker.textContent = `Entering ring ${c.ring} · ${c.ringWord}`;
    this.name.textContent = c.name;
    const dist = c.distKm < 0.95 ? 'Coastline' : `${c.distKm < 10 ? c.distKm.toFixed(1) : Math.round(c.distKm)} km from Coastline`;
    this.sub.textContent = '';
    const b = document.createElement('b');
    b.textContent = `ring ${c.ring} · ${c.ringWord}`;
    this.sub.append(b, ` · ${dist}`);
    // restart the CSS animations
    this.el.classList.remove('on', 'out', 'ring');
    void this.el.offsetWidth;
    this.el.classList.toggle('ring', c.ringChanged);
    this.el.classList.add('on');
    if (c.ringChanged) {
      this.veil.classList.remove('on');
      void this.veil.offsetWidth;
      this.veil.classList.add('on');
      this.tVeil = window.setTimeout(() => this.veil.classList.remove('on'), 3000);
    }
    this.tOut = window.setTimeout(() => {
      this.el.classList.remove('on');
      this.el.classList.add('out');
      this.tHide = window.setTimeout(() => this.el.classList.remove('out'), 950);
    }, Math.max(1500, holdMs));
  }

  hide(): void {
    this.clearTimers();
    this.el.classList.remove('on', 'out', 'ring');
    this.veil.classList.remove('on');
  }

  private clearTimers(): void {
    window.clearTimeout(this.tOut);
    window.clearTimeout(this.tHide);
    window.clearTimeout(this.tVeil);
  }

  dispose(): void {
    this.clearTimers();
    this.el.remove();
    this.veil.remove();
  }
}
