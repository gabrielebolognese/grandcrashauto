import { hitchLine } from '../../core/Perf';
import { perfHudVisible, showPerfHud } from '../../game/perfCommands';
import { h } from '../dom';
import type { UIHost } from '../host';
import { copyText } from './featureState';

const PERIOD = 1;
const SS_OPEN = 'coastline.debugPerfOpen';

/**
 * Z01 · ?debug panel "Perf" section: the ctx.perf window as numbers (p50 / p95 frame, JS, physics, render ms, draw
 * calls, triangles, counters) + every system / feature by p95 ms (the owner table), refreshed every second while
 * open. Buttons: recording on/off, new window, the live graph (PerfHud), copy the summary JSON. Z02: the last 20
 * hitch records with their attribution (kind, culprit, JS / render / physics ms, deltas, marks) + the last origin
 * shift's cost. Owner: T1.
 */
export class PerfView {
  readonly el: HTMLDetailsElement;
  private body: HTMLPreElement;
  private sum: HTMLSpanElement;
  private onBtn: HTMLButtonElement;
  private hudBtn: HTMLButtonElement;
  private t = 0;

  constructor(private host: UIHost) {
    this.sum = h('span', { class: 'dbg-fs-sum' });
    this.body = h('pre', { class: 'dbg-stats dbg-perf' });
    const btn = (label: string, fn: () => void) => {
      const b = h('button', { class: 'dbg-mini dbg-fs-btn', type: 'button', text: label });
      b.addEventListener('click', () => {
        fn();
        this.refresh();
      });
      return b;
    };
    const perf = () => host.ctx.perf;
    this.onBtn = btn('Stop', () => (perf().enabled ? perf().stop() : perf().start()));
    const reset = btn('New window', () => {
      perf().reset();
      perf().start();
    });
    this.hudBtn = btn('Graph', () => showPerfHud(host.ctx, !perfHudVisible()));
    const copy = btn('Copy JSON', () => void copyText(JSON.stringify(perf().summary(), null, 1)).then((ok) => host.toast(ok ? 'perf summary copied' : 'copy failed')));
    const open = ssGet(SS_OPEN) === '1';
    this.el = h(
      'details',
      { class: 'dbg-sec', open, title: 'ctx.perf (Z01): gca.perf() / the "perf" command · systems = ms per frame by owner' },
      h('summary', null, 'Perf', this.sum),
      h('div', { class: 'dbg-fs-bar' }, this.onBtn, reset, this.hudBtn, copy),
      this.body,
    );
    this.el.addEventListener('toggle', () => {
      ssSet(SS_OPEN, this.el.open ? '1' : '0');
      if (this.el.open) this.refresh();
    });
  }

  /** Called by the panel every frame while it is open (real dt). */
  update(dt: number): void {
    if (!this.el.open) return;
    this.t -= dt;
    if (this.t > 0) return;
    this.refresh();
  }

  refresh(): void {
    this.t = PERIOD;
    const p = this.host.ctx.perf;
    this.onBtn.textContent = p.enabled ? 'Stop' : 'Start';
    this.hudBtn.textContent = perfHudVisible() ? 'Hide graph' : 'Graph';
    if (!p.count) {
      this.sum.textContent = p.enabled ? ' · recording' : ' · off';
      this.body.textContent = `${p.text()}\n\n${this.host.ctx.physicsBudget.report()}`;
      return;
    }
    const s = p.summary();
    this.sum.textContent = ` · ${s.fps} fps · p95 ${s.frameMs.p95} ms · ${Math.round(s.calls.p95)} calls${s.hitchCount ? ` · ${s.hitchCount} hitch${s.hitchCount > 1 ? 'es' : ''}` : ''}`;
    const rows = s.systems.slice(0, 24).map((x) => `${x.name.padEnd(22).slice(0, 22)} ${x.p95.toFixed(2).padStart(6)} ${x.p50.toFixed(2).padStart(6)} ${x.max.toFixed(1).padStart(6)}`);
    const sh = this.host.ctx.origin.lastCost;
    const shift = sh ? `\norigin shift ${sh.total} ms (budget 8): bodies ${sh.bodies} · colliders ${sh.colliders} · CityData ${sh.data} · listeners ${sh.listeners} (${sh.top.slice(0, 3).map((x) => `${x[0]} ${x[1]}`).join(', ')})` : '';
    const hitches = s.hitches.length ? s.hitches.slice(0, 20).map((h) => hitchLine(h)).join('\n') : 'none in this window';
    this.body.textContent = `${p.text(0).split('\n').slice(0, 5).join('\n')}${shift}\n\n${this.host.ctx.physicsBudget.report()}\n\nsystem / feature        p95 ms    p50    max\n${rows.join('\n')}\n\nhitches (${s.hitchCount}, newest first: ms · kind · culprit · js / render / physics × steps · deltas · marks)\n${hitches}`;
  }
}

function ssGet(k: string): string | null {
  try {
    return sessionStorage.getItem(k);
  } catch {
    return null;
  }
}
function ssSet(k: string, v: string): void {
  try {
    sessionStorage.setItem(k, v);
  } catch {
    /* storage blocked */
  }
}
