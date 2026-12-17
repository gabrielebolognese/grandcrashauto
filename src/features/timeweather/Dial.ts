import type { GodItem } from '../../game/registry';
import { h } from '../../ui/dom';
import type { GodWidget } from '../god/widgets';
import './dial.css';

/**
 * G10 · the round sun / moon dial of God → Time & Weather (a G01 card widget on the clock slider). Noon at the top,
 * midnight at the bottom, sunrise on the left, sunset on the right: the sun rides the ring like it rides the sky.
 *  - drag anywhere on the dial: the clock follows your finger (the sky sweeps live over whatever you look at)
 *  - tap a point of the ring / a quick chip: the sun GLIDES there in ~3 s (the whole scene turns gold, not a jump cut)
 *  - mouse wheel over the dial: ±15 min per notch · keyboard / pad: the range under it (← / → = 15 min)
 * The centre disc wears the sky colour of that hour and names the light (golden hour, blue hour…).
 */

export interface DialHost {
  sweepTo(h: number, seconds?: number): void;
  speed(): number;
  locked(): boolean;
}

const D2R = Math.PI / 180;
const NUDGE_H = 0.25;

/** Sky colour of the dial's centre by hour (r, g, b 0..255), lerped. */
const SKY: [number, number, number, number][] = [
  [0, 16, 22, 52],
  [4.3, 26, 30, 70],
  [5.3, 70, 64, 128],
  [6.0, 255, 150, 150],
  [6.8, 255, 210, 150],
  [8.5, 160, 214, 240],
  [12, 120, 200, 240],
  [16.5, 150, 205, 235],
  [17.8, 255, 205, 130],
  [18.9, 255, 140, 90],
  [19.5, 220, 90, 110],
  [20.2, 90, 70, 140],
  [21.2, 30, 32, 76],
  [24, 16, 22, 52],
];

const JUMPS: { h: number; label: string }[] = [
  { h: 6.2, label: '🌅 Dawn' },
  { h: 12, label: '☀️ Noon' },
  { h: 18.4, label: '🌇 Golden' },
  { h: 19.3, label: '🌆 Sunset' },
  { h: 0, label: '🌙 Midnight' },
];

export function fmtHours(v: number): string {
  const x = ((v % 24) + 24) % 24;
  let hh = Math.floor(x);
  let mm = Math.round((x - hh) * 60);
  if (mm >= 60) {
    mm -= 60;
    hh = (hh + 1) % 24;
  }
  return `${hh < 10 ? '0' : ''}${hh}:${mm < 10 ? '0' : ''}${mm}`;
}

export function phaseOf(v: number): string {
  const x = ((v % 24) + 24) % 24;
  if (x < 4.4) return 'Deep night';
  if (x < 5.8) return 'Blue hour';
  if (x < 6.9) return 'Dawn';
  if (x < 10.5) return 'Morning';
  if (x < 13.5) return 'High noon';
  if (x < 17.5) return 'Afternoon';
  if (x < 19.0) return 'Golden hour';
  if (x < 19.8) return 'Sunset';
  if (x < 21) return 'Blue hour';
  return 'Night';
}

function skyRgb(v: number): string {
  const x = ((v % 24) + 24) % 24;
  let i = 0;
  while (i < SKY.length - 2 && SKY[i + 1][0] < x) i++;
  const a = SKY[i];
  const b = SKY[i + 1];
  const k = Math.max(0, Math.min(1, (x - a[0]) / Math.max(1e-3, b[0] - a[0])));
  const r = Math.round(a[1] + (b[1] - a[1]) * k);
  const g = Math.round(a[2] + (b[2] - a[2]) * k);
  const bl = Math.round(a[3] + (b[3] - a[3]) * k);
  return `rgb(${r},${g},${bl})`;
}

const isDay = (v: number) => {
  const x = ((v % 24) + 24) % 24;
  return x >= 6.2 && x <= 19.3;
};

export function mountDial(range: HTMLInputElement, item: GodItem, host: DialHost): GodWidget {
  range.dataset.nudge = String(NUDGE_H);
  const orb = h('span', { class: 'tw-orb', text: '☀️' });
  const arm = h('div', { class: 'tw-arm' }, orb);
  const time = h('b', { class: 'tw-time', text: '12:00' });
  const phase = h('span', { class: 'tw-phase', text: '' });
  const sky = h('div', { class: 'tw-sky' }, time, phase);
  const ticks = [0, 3, 6, 9, 12, 15, 18, 21].map((t) =>
    h('i', { class: `tw-tick${t % 6 === 0 ? ' big' : ''}`, style: `--t:${((t - 12) / 24) * 360}deg` }, t % 6 === 0 ? h('em', { text: t === 0 ? '0' : String(t) }) : null),
  );
  const dial = h('div', { class: 'tw-dial', role: 'slider', 'aria-label': 'Time of day dial', 'aria-valuemin': '0', 'aria-valuemax': '24' }, h('div', { class: 'tw-ring' }), h('div', { class: 'tw-horizon' }), ...ticks, sky, arm);
  const meta = h('div', { class: 'tw-meta', text: '' });
  const jumps = JUMPS.map((j) =>
    h('button', {
      class: 'gc-opt tw-jump', type: 'button', text: j.label, title: `Glide to ${fmtHours(j.h)} in 3 s`,
      onClick: (e: MouseEvent) => {
        e.stopPropagation();
        host.sweepTo(j.h, 3);
      },
    }),
  );
  const side = h('div', { class: 'tw-side' }, meta, h('div', { class: 'tw-jumps' }, ...jumps), h('div', { class: 'tw-help', text: 'Drag the sun · tap the ring to glide there' }));
  const el = h('div', { class: 'tw-wrap' }, dial, side);

  let lastV = NaN;
  let lastMeta = '';
  const draw = (v: number) => {
    if (Math.abs(v - lastV) < 0.004) return;
    lastV = v;
    dial.style.setProperty('--r', `${(((v - 12) / 24) * 360).toFixed(1)}deg`);
    const t = fmtHours(v);
    if (time.textContent !== t) time.textContent = t;
    const p = phaseOf(v);
    if (phase.textContent !== p) phase.textContent = p;
    const day = isDay(v);
    const o = day ? '☀️' : '🌙';
    if (orb.textContent !== o) orb.textContent = o;
    sky.style.background = skyRgb(v);
    dial.classList.toggle('night', !day);
    dial.setAttribute('aria-valuenow', v.toFixed(2));
  };
  const drawMeta = () => {
    const s = host.speed();
    const m = host.locked() ? '🔒 Time locked' : Math.abs(s - 1) < 0.01 ? '▶ Running · a 24-min day' : s >= 30 ? `⏩ ×${Math.round(s)} timelapse` : `⏩ ×${Math.round(s * 100) / 100}`;
    if (m !== lastMeta) {
      lastMeta = m;
      meta.textContent = m;
    }
  };

  const read = (): number => {
    try {
      return Number(item.get?.() ?? 12);
    } catch {
      return 12;
    }
  };
  const set = (v: number) => {
    try {
      item.set?.(v);
    } catch (err) {
      console.error('[timeweather] dial set failed', err);
    }
    range.value = String(v);
    const out = range.parentElement?.querySelector('.gc-val');
    if (out) out.textContent = fmtHours(v);
    draw(v);
  };
  const hoursAt = (x: number, y: number): number => {
    const r = dial.getBoundingClientRect();
    const dx = x - (r.left + r.width / 2);
    const dy = y - (r.top + r.height / 2);
    const a = Math.atan2(dx, -dy) / D2R; // 0 = top (noon), clockwise
    return ((12 + (a / 360) * 24) % 24 + 24) % 24;
  };

  // drag = direct, tap = glide
  let pid = -1;
  let sx = 0;
  let sy = 0;
  let dragging = false;
  dial.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    e.preventDefault();
    e.stopPropagation();
    pid = e.pointerId;
    sx = e.clientX;
    sy = e.clientY;
    dragging = false;
    try {
      dial.setPointerCapture(e.pointerId);
    } catch {
      /* not capturable */
    }
    dial.classList.add('grab');
  });
  dial.addEventListener('pointermove', (e) => {
    if (e.pointerId !== pid) return;
    if (!dragging && (e.clientX - sx) ** 2 + (e.clientY - sy) ** 2 < 36) return;
    dragging = true;
    set(hoursAt(e.clientX, e.clientY));
  });
  const end = (e: PointerEvent, tap: boolean) => {
    if (e.pointerId !== pid) return;
    pid = -1;
    dial.classList.remove('grab');
    if (tap && !dragging) host.sweepTo(hoursAt(e.clientX, e.clientY), 2.5);
    else if (dragging) range.dispatchEvent(new Event('input', { bubbles: true })); // once: recents + click
    dragging = false;
  };
  dial.addEventListener('pointerup', (e) => end(e, true));
  dial.addEventListener('pointercancel', (e) => end(e, false));
  dial.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      e.stopPropagation();
      set((((read() + (e.deltaY > 0 ? NUDGE_H : -NUDGE_H)) % 24) + 24) % 24);
    },
    { passive: false },
  );

  draw(read());
  drawMeta();
  return {
    el,
    refresh: (v) => {
      draw(v);
      drawMeta();
    },
    format: fmtHours,
  };
}
