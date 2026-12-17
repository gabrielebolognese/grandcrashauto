import type { GameContext } from '../../game/contracts';
import type { LabReport } from './types';

interface LabSave {
  results: LabReport[];
  bestKmh: number;
  furthest: number;
  tests: number;
}

const TARGET_NAME: Record<string, string> = {
  block: '90 t concrete block', glass: 'glass wall 12 × 6 m', bus: 'parked school bus', stack: '10-car stack', tower: '40 m concrete tower', headon: 'head-on sled',
};

/**
 * T6-N02 · the results card (DOM, phone-readable: big touch buttons) + the last 8 results in the feature save
 * (best speed, furthest dummy) for the Codex leaderboard.
 */
export class Report {
  private el: HTMLDivElement | null = null;
  private save: { data: LabSave; update(fn: (d: LabSave) => void): void } | null = null;
  open = false;

  constructor(private ctx: GameContext, private actions: { next(): void; again(): void; close(): void }) {}

  init(): void {
    try {
      this.save = this.ctx.save.feature<LabSave>('crashlab', { results: [], bestKmh: 0, furthest: 0, tests: 0 });
    } catch {
      this.save = null;
    }
  }

  get data(): LabSave | null {
    return this.save?.data ?? null;
  }

  record(r: LabReport): void {
    this.save?.update((d) => {
      d.results.unshift(r);
      if (d.results.length > 8) d.results.length = 8;
      d.bestKmh = Math.max(d.bestKmh, r.kmh);
      d.furthest = Math.max(d.furthest, r.furthest);
      d.tests++;
    });
  }

  /** Leaderboard text (Codex / `lab report`). */
  board(): string {
    const d = this.save?.data;
    if (!d || !d.tests) return 'no tests yet';
    const rows = d.results.map((r) => `#${r.n} ${r.kmh} km/h → ${r.target}: ${r.peakG} g, ${r.mj} MJ, furthest dummy ${r.furthest} m`);
    return `tests ${d.tests} · best ${d.bestKmh} km/h · furthest dummy ${d.furthest} m\n${rows.join('\n')}`;
  }

  show(r: LabReport): void {
    this.hide();
    const host = document.getElementById('ui-root') ?? document.body;
    const el = document.createElement('div');
    el.className = 'keep crashlab-card';
    el.style.cssText = 'position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);z-index:60;pointer-events:auto;min-width:min(92vw,360px);max-width:94vw;'
      + 'background:#fff8ec;color:#1d1e22;border:3px solid #1d1e22;border-radius:14px;box-shadow:0 12px 40px #0008;font:500 14px/1.35 system-ui,sans-serif;overflow:hidden';
    const row = (k: string, v: string, big = false) => `<div style="display:flex;justify-content:space-between;gap:14px;padding:3px 0;border-bottom:1px dashed #0002"><span style="opacity:.7">${k}</span><b style="${big ? 'font-size:20px' : ''}">${v}</b></div>`;
    const btn = (id: string, label: string, bg: string) => `<button data-a="${id}" style="flex:1;min-height:52px;font:800 17px system-ui,sans-serif;border:2px solid #1d1e22;border-radius:10px;background:${bg};color:#1d1e22;cursor:pointer">${label}</button>`;
    const d = this.save?.data;
    const best = d && d.tests > 1 ? `<div style="margin-top:8px;font-size:12px;opacity:.75">LAB RECORDS · ${d.tests} tests · best ${d.bestKmh} km/h · furthest dummy ${d.furthest} m</div>` : '';
    el.innerHTML = `
      <div style="background:repeating-linear-gradient(45deg,#1d1e22 0 14px,#f2c230 14px 28px);height:12px"></div>
      <div style="padding:12px 16px 4px">
        <div style="display:flex;justify-content:space-between;align-items:baseline"><b style="font-size:18px;letter-spacing:.04em">CRASH LAB · TEST #${r.n}</b><span style="opacity:.6;font-size:12px">${r.mach ? 'MACH 1 · ' : ''}HS-12K</span></div>
        <div style="opacity:.75;margin:2px 0 8px">${esc(r.payload)} (${r.massT} t) → ${TARGET_NAME[r.target] ?? r.target}</div>
        ${row('impact speed', `${r.kmh} km/h`, true)}
        ${row('peak deceleration', `${r.peakG.toLocaleString('en-US')} g`, true)}
        ${row('energy', `${r.mj} MJ`)}
        ${row('target', r.broke ? 'BROKEN THROUGH' : 'held')}
        ${row('parts lost', String(r.parts))}
        ${row('glass panes', String(r.panes))}
        ${row('dummies thrown', `${r.thrown} / ${r.dummies}`)}
        ${row('furthest dummy', r.thrown ? `${r.furthest} m` : '—')}
        ${best}
      </div>
      <div style="display:flex;gap:8px;padding:10px 12px 12px">${btn('next', 'NEXT: 2×', '#ffe39a')}${btn('again', 'AGAIN', '#9ee0c8')}${btn('close', 'CLOSE', '#fff4e0')}</div>`;
    el.addEventListener('pointerdown', (e) => e.stopPropagation());
    el.addEventListener('click', (e) => {
      const a = (e.target as HTMLElement | null)?.closest('button')?.getAttribute('data-a');
      if (a === 'next') this.actions.next();
      else if (a === 'again') this.actions.again();
      else if (a === 'close') this.actions.close();
    });
    host.appendChild(el);
    this.el = el;
    this.open = true;
  }

  hide(): void {
    this.el?.remove();
    this.el = null;
    this.open = false;
  }

  dispose(): void {
    this.hide();
  }
}

function esc(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] ?? c);
}
