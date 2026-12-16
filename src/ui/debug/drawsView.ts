import { auditText } from '../../core/drawAudit';
import { lastAudit, runAudit } from '../../game/drawCommands';
import { h } from '../dom';
import type { UIHost } from '../host';
import { copyText } from './featureState';
import { setXray, xrayOn } from './xray';

const SS_OPEN = 'coastline.debugDrawsOpen';
const LIVE_S = 2;

/**
 * Z03 · ?debug panel "Draws" section: one audited frame (core/drawAudit.ts) as the top 30 owners by draw calls or by
 * triangles (main draws · triangles · shadow draws · programs · materials · geometries · instanced draws / instances)
 * and the flags (instance me, merge me, share me, casters, budgets, untagged). Buttons: audit now, live (every 2 s
 * while open), sort draws / tris, X-ray, copy JSON. Owner: T1.
 */
export class DrawsView {
  readonly el: HTMLDetailsElement;
  private body: HTMLPreElement;
  private sum: HTMLSpanElement;
  private liveBtn: HTMLButtonElement;
  private sortBtn: HTMLButtonElement;
  private xrayBtn: HTMLButtonElement;
  private live = false;
  private byTris = false;
  private t = 0;

  constructor(private host: UIHost) {
    this.sum = h('span', { class: 'dbg-fs-sum' });
    this.body = h('pre', { class: 'dbg-stats dbg-perf' });
    const btn = (label: string, fn: () => void) => {
      const b = h('button', { class: 'dbg-mini dbg-fs-btn', type: 'button', text: label });
      b.addEventListener('click', () => {
        fn();
        this.labels();
      });
      return b;
    };
    const audit = btn('Audit frame', () => this.audit());
    this.liveBtn = btn('Live', () => {
      this.live = !this.live;
      if (this.live) this.audit();
    });
    this.sortBtn = btn('By tris', () => {
      this.byTris = !this.byTris;
      this.show();
    });
    this.xrayBtn = btn('X-ray', () => setXray(host.ctx, !xrayOn()));
    const copy = btn('Copy JSON', () => {
      const r = lastAudit() ?? runAudit(host.ctx);
      void copyText(JSON.stringify(r, null, 1)).then((ok) => host.toast(ok ? 'draw audit copied' : 'copy failed'));
    });
    let open = false;
    try {
      open = sessionStorage.getItem(SS_OPEN) === '1';
    } catch {
      /* storage blocked */
    }
    this.el = h(
      'details',
      { class: 'dbg-sec', open, title: 'Z03 draw audit: the `draws` command · ?xray' },
      h('summary', null, 'Draws', this.sum),
      h('div', { class: 'dbg-fs-bar' }, audit, this.liveBtn, this.sortBtn, this.xrayBtn, copy),
      this.body,
    );
    this.el.addEventListener('toggle', () => {
      try {
        sessionStorage.setItem(SS_OPEN, this.el.open ? '1' : '0');
      } catch {
        /* storage blocked */
      }
      if (this.el.open) {
        if (!lastAudit()) this.audit();
        else this.show();
      }
    });
    this.labels();
  }

  /** Called by the panel every frame while it is open (real dt). */
  update(dt: number): void {
    if (!this.el.open || !this.live) return;
    this.t -= dt;
    if (this.t > 0) return;
    this.audit();
  }

  private audit(): void {
    this.t = LIVE_S;
    try {
      runAudit(this.host.ctx);
    } catch (err) {
      this.body.textContent = `audit failed: ${String(err)}`;
      return;
    }
    this.show();
  }

  private show(): void {
    const r = lastAudit();
    if (!r) {
      this.body.textContent = 'no audit yet ("Audit frame")';
      return;
    }
    this.sum.textContent = ` · ${r.mainDraws} main + ${r.shadowDraws} shadow · ${r.flags.length} flag${r.flags.length === 1 ? '' : 's'}`;
    this.body.textContent = auditText(r, 30, this.byTris ? 'tris' : 'draws');
  }

  private labels(): void {
    this.liveBtn.textContent = this.live ? 'Live ●' : 'Live';
    this.sortBtn.textContent = this.byTris ? 'By draws' : 'By tris';
    this.xrayBtn.textContent = xrayOn() ? 'X-ray off' : 'X-ray';
  }
}
