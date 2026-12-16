import { registry } from '../../game/registry';
import { readAgentState, safeJson, StateFlattener } from '../../game/stateFormat';
import { h } from '../dom';
import type { UIHost } from '../host';

/** Refresh period while the section is open (s, real time). */
const PERIOD = 0.5;
/** A reader slower than this (ms) turns coral: the video maker polls gca.json(), which runs every reader. */
const SLOW_MS = 1;
const SS_OPEN = 'coastline.debugFsOpen';
const SS_FILTER = 'coastline.debugFsFilter';
const SS_FOLD = 'coastline.debugFsFold';

/**
 * ?debug panel · "Feature state" (ASK from T6): every registerAgentState value (= gca.json().features) as
 * `path value` chips per key, refreshed every 0.5 s while the section is open. Changed values flash (numbers show
 * ↑ / ↓), every reader is timed (slow ones turn coral), a click on a key folds it (folded keys are not read at all),
 * the filter matches keys and paths, Pause freezes the view to copy from it, Copy puts the whole JSON on the
 * clipboard. Open state, filter and folds survive the live preview's reloads (sessionStorage).
 */
export class FeatureStateView {
  readonly el: HTMLDetailsElement;
  private body: HTMLDivElement;
  private sum: HTMLSpanElement;
  private filterIn: HTMLInputElement;
  private pauseBtn: HTMLButtonElement;
  private flat = new StateFlattener();
  /** Formatted value per `key|path` from the previous refresh (change flashes) and the one being built. */
  private prev = new Map<string, string>();
  private next = new Map<string, string>();
  private folded: Set<string>;
  private filter: string;
  private t = 0;
  private paused = false;

  constructor(private host: UIHost) {
    this.folded = new Set(ssGet(SS_FOLD)?.split('\n').filter(Boolean) ?? []);
    this.filter = (ssGet(SS_FILTER) ?? '').trim().toLowerCase();
    this.sum = h('span', { class: 'dbg-fs-sum' });
    this.body = h('div', { class: 'dbg-fs' });
    this.filterIn = h('input', { type: 'search', class: 'dbg-text', placeholder: 'filter: key or path', value: ssGet(SS_FILTER) ?? '' });
    this.filterIn.addEventListener('input', () => {
      this.filter = this.filterIn.value.trim().toLowerCase();
      ssSet(SS_FILTER, this.filterIn.value);
      this.refresh();
    });
    this.pauseBtn = h('button', { class: 'dbg-mini dbg-fs-btn', type: 'button', text: 'Pause' });
    this.pauseBtn.addEventListener('click', () => {
      this.paused = !this.paused;
      this.pauseBtn.textContent = this.paused ? 'Live' : 'Pause';
      this.el.classList.toggle('dbg-fs-paused', this.paused);
      if (!this.paused) this.refresh();
      else this.sum.textContent = `${this.sum.textContent} · paused`;
    });
    const copy = h('button', { class: 'dbg-mini dbg-fs-btn', type: 'button', text: 'Copy JSON' });
    copy.addEventListener('click', () => void this.copy());
    this.body.addEventListener('click', (e) => {
      const hd = (e.target as HTMLElement | null)?.closest?.('.dbg-fs-h') as HTMLElement | null;
      const k = hd?.dataset.k;
      if (!k) return;
      if (!this.folded.delete(k)) this.folded.add(k);
      ssSet(SS_FOLD, [...this.folded].join('\n'));
      this.refresh();
    });
    const open = ssGet(SS_OPEN) !== '0';
    this.el = h(
      'details',
      { class: 'dbg-sec', open, title: 'registerAgentState values = gca.json().features · click a key to fold it' },
      h('summary', null, 'Feature state', this.sum),
      h('div', { class: 'dbg-fs-bar' }, this.filterIn, this.pauseBtn, copy),
      this.body,
    );
    this.el.addEventListener('toggle', () => {
      ssSet(SS_OPEN, this.el.open ? '1' : '0');
      if (this.el.open) this.refresh();
    });
  }

  /** Called by the panel every frame while it is open (real dt). */
  update(dt: number): void {
    if (!this.el.open || this.paused) return;
    this.t -= dt;
    if (this.t > 0) return;
    this.refresh();
  }

  refresh(): void {
    this.t = PERIOD;
    if (this.paused) return;
    const ctx = this.host.ctx;
    const readers = registry.agentStateReaders();
    const f = this.filter;
    const fl = this.flat;
    const next = this.next;
    next.clear();
    let html = '';
    let shown = 0;
    let total = 0;
    for (const [key, r] of readers) {
      const keyHit = !f || key.toLowerCase().includes(f);
      if (this.folded.has(key)) {
        if (keyHit) {
          html += `<div class="dbg-fs-f folded">${head(key, true, 0)}</div>`;
          shown++;
        }
        continue;
      }
      const t0 = performance.now();
      const v = readAgentState(r.read, ctx);
      const ms = performance.now() - t0;
      total += ms;
      fl.run(v);
      let chips = '';
      for (let i = 0; i < fl.n; i++) {
        const t = fl.toks[i];
        const id = `${key}|${t.k}`;
        const old = this.prev.get(id);
        next.set(id, t.v);
        if (!keyHit && !t.k.toLowerCase().includes(f)) continue;
        const chg = old !== undefined && old !== t.v;
        let arrow = '';
        if (chg && t.cls === 'num') {
          const a = parseFloat(old);
          const b = parseFloat(t.v);
          if (b > a) arrow = '<u class="up">↑</u>';
          else if (b < a) arrow = '<u class="dn">↓</u>';
        }
        chips += `<span class="dbg-fs-t${chg ? ' chg' : ''}">${t.k ? `<i>${esc(t.k)}</i> ` : ''}<b class="${t.cls}">${esc(t.v)}</b>${arrow}</span>`;
      }
      if (!chips) continue;
      if (keyHit && fl.over) chips += `<span class="dbg-fs-t"><b class="nil">+${fl.over} more (Copy JSON)</b></span>`;
      html += `<div class="dbg-fs-f">${head(key, false, ms)}<div class="dbg-fs-b">${chips}</div></div>`;
      shown++;
    }
    this.next = this.prev;
    this.prev = next;
    this.body.innerHTML =
      html ||
      `<div class="dbg-fs-empty">${readers.size ? `nothing matches "${esc(f)}"` : 'no feature has registered an agent state yet (registerAgentState)'}</div>`;
    this.sum.textContent = `${shown === readers.size ? shown : `${shown}/${readers.size}`} · ${total.toFixed(1)} ms`;
  }

  private async copy(): Promise<void> {
    const json = safeJson(registry.agentState(this.host.ctx), 2);
    const ok = await copyText(json);
    this.host.toast(ok ? 'Feature state JSON copied' : 'Copy failed — see console');
    if (!ok) console.log(json);
  }
}

function head(key: string, folded: boolean, ms: number): string {
  const t = ms >= 0.1 ? `<span class="dbg-fs-ms${ms > SLOW_MS ? ' slow' : ''}">${ms.toFixed(1)} ms</span>` : '';
  return `<div class="dbg-fs-h" data-k="${esc(key)}"><span class="dbg-fs-car">${folded ? '▸' : '▾'}</span><b>${esc(key)}</b>${t}</div>`;
}

/** Clipboard with the old textarea fallback (insecure origins, phones). */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = h('textarea', { style: 'position:fixed;left:-9999px;top:0' });
    ta.value = text;
    document.body.append(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    ta.remove();
    return ok;
  }
}

const ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ESC[c]);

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
