import { leakWatch } from '../../core/leakWatch';
import { forceGc, memDelta, memoryDetail, memorySnapshot, topGrowth, type MemDetail, type MemSnapshot } from '../../game/memory';
import { h } from '../dom';
import type { UIHost } from '../host';
import { copyText } from './featureState';

const PERIOD = 1;
const SS_OPEN = 'coastline.debugMemOpen';

/**
 * Z08 · ?debug panel "Memory" section: the leak guard's live counters (heap, GPU / WASM MB, geometries / textures /
 * programs, bodies / colliders / tags, scene objects, event handlers, DOM nodes, frozen bodies, leakWatch), refreshed
 * every second while open. "Baseline" (forced gc when exposed) → every row shows its delta and the panel names what
 * grew (event handlers by type · owner, scene objects by owner); "GC + survivors" lists despawned objects still
 * reachable. Owner: T1.
 */
export class MemoryView {
  readonly el: HTMLDetailsElement;
  private body: HTMLPreElement;
  private sum: HTMLSpanElement;
  private t = 0;
  private base: { snap: MemSnapshot; detail: MemDetail } | null = null;
  private survivors = '';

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
    const ctx = () => host.ctx;
    const baseline = btn('Baseline', () => {
      forceGc();
      this.base = { snap: memorySnapshot(ctx()), detail: memoryDetail(ctx()) };
      host.toast('memory baseline set');
    });
    const clear = btn('Clear', () => {
      this.base = null;
      this.survivors = '';
    });
    const gc = btn('GC + survivors', () => {
      const ran = forceGc();
      if (!leakWatch.enabled) {
        this.survivors = 'leakWatch off';
        return;
      }
      const s = leakWatch.survivors();
      this.survivors = `${ran ? '' : '(gc not exposed) '}${s.length ? s.slice(0, 12).map((x) => `${x.label} ×${x.n} (${x.oldestS} s)`).join(' · ') : 'no survivors'}`;
    });
    const copy = btn('Copy JSON', () => void copyText(JSON.stringify({ snapshot: memorySnapshot(ctx()), detail: memoryDetail(ctx()) }, null, 1)).then((ok) => host.toast(ok ? 'memory snapshot copied' : 'copy failed')));
    const open = ssGet(SS_OPEN) === '1';
    this.el = h(
      'details',
      { class: 'dbg-sec', open, title: 'Z08 leak guard: the "mem" command · scripts/perf/leak.mjs' },
      h('summary', null, 'Memory', this.sum),
      h('div', { class: 'dbg-fs-bar' }, baseline, clear, gc, copy),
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
    const ctx = this.host.ctx;
    let s: MemSnapshot;
    try {
      s = memorySnapshot(ctx);
    } catch {
      this.body.textContent = 'not ready';
      return;
    }
    const d = this.base ? memDelta(this.base.snap, s) : null;
    const v = (k: keyof MemSnapshot, unit = '') => {
      const x = s[k];
      const dv = d?.[k];
      return `${x === null ? '-' : x}${unit}${dv ? ` (${dv > 0 ? '+' : ''}${dv})` : ''}`;
    };
    this.sum.textContent = ` · heap ${s.heapMB ?? '-'} MB · ${s.events} handlers${d?.heapMB ? ` · Δ ${d.heapMB > 0 ? '+' : ''}${d.heapMB} MB` : ''}`;
    const L = [
      `heap ${v('heapMB', ' MB')} · gpu ${v('gpuMB', ' MB')} · wasm ${v('wasmMB', ' MB')}`,
      `geometries ${v('geometries')} · textures ${v('textures')} · programs ${v('programs')}`,
      `bodies ${v('bodies')} · colliders ${v('colliders')} · joints ${v('joints')} · tags ${v('tags')}`,
      `tracked ${v('tracked')} · frozen ${v('frozen')} · grave pieces ${v('gravePieces')}`,
      `scene ${v('scene')} (top ${v('sceneTop')}) · events ${v('events')} · dom ${v('dom')} · registry ${v('registry')}`,
      `leakWatch ${leakWatch.enabled ? `${v('leakTracked')} tracked · ${v('leakReleased')} released` : 'off'}`,
    ];
    if (this.base) {
      const det = memoryDetail(ctx);
      const ev = topGrowth(this.base.detail.eventOwners, det.eventOwners, 5).filter(([, n]) => n > 0);
      const sc = topGrowth(this.base.detail.sceneOwners, det.sceneOwners, 5).filter(([, n]) => n > 0);
      L.push(`since baseline ${Math.round(s.at - this.base.snap.at)} s`);
      if (ev.length) L.push(`handlers grew: ${ev.map(([k, n]) => `${k} +${n}`).join(' · ')}`);
      if (sc.length) L.push(`scene grew: ${sc.map(([k, n]) => `${k} +${n}`).join(' · ')}`);
    }
    if (this.survivors) L.push(`survivors: ${this.survivors}`);
    this.body.textContent = L.join('\n');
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
