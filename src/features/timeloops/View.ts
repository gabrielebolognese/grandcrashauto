import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { LoopRunner, LoopView } from '../../replay/loops/LoopRunner';
import type { PastSelf } from '../../replay/loops/PastSelf';
import { TAKE_CSS, type Take } from '../../replay/loops/TakeTrack';
import { LOOPS } from './config';
import type { TimeLoopsSound } from './Sound';
import './timeloops.css';

/** What the take list's buttons call (TimeLoops implements it). */
export interface PanelHost {
  run(cmd: string): string;
}

const _p = new THREE.Vector3();

/**
 * T2-N03 · DOM: the take pill (● REC TAKE n · s / limit, colour dots of every take: hollow = knocked off), the
 * 3-2-1-GO countdown, the rewind smear + flash, the PARADOX tear + stamp, "T2" tags over the 4 nearest past selves and
 * the take list (mute / solo / delete each take, loop / watch / clear, toggles). Writes only on change.
 */
export class TimeLoopsView implements LoopView {
  private root: HTMLDivElement | null = null;
  private hud: HTMLDivElement | null = null;
  private hudText: HTMLSpanElement | null = null;
  private dots: HTMLSpanElement | null = null;
  private countEl: HTMLDivElement | null = null;
  private smear: HTMLDivElement | null = null;
  private flashEl: HTMLDivElement | null = null;
  private paradoxEl: HTMLDivElement | null = null;
  private panel: HTMLDivElement | null = null;
  private tags: HTMLDivElement[] = [];
  private tagKey: number[] = [];
  private lastHud = '';
  private lastDots = '';
  private lastShow = false;
  private panelSig = '';
  private paradoxT = 0;
  private near: PastSelf[] = [];

  constructor(
    private readonly ctx: GameContext,
    private readonly runner: LoopRunner,
    private readonly sound: TimeLoopsSound,
    private readonly host: PanelHost,
  ) {}

  init(): void {
    const root = document.createElement('div');
    root.className = 'tl-root';
    root.dataset.feature = 'timeloops';
    root.innerHTML =
      '<div class="tl-smear"></div><div class="tl-flash"></div><div class="tl-paradox"></div>' +
      '<div class="tl-hud"><span class="tl-rec"></span><span class="tl-t"></span><span class="tl-dots"></span></div>' +
      '<div class="tl-count"></div><div class="tl-panel"></div>';
    for (let i = 0; i < LOOPS.tags; i++) {
      const t = document.createElement('div');
      t.className = 'tl-tag';
      root.appendChild(t);
      this.tags.push(t);
      this.tagKey.push(0);
    }
    document.body.appendChild(root);
    this.root = root;
    this.hud = root.querySelector('.tl-hud');
    this.hudText = root.querySelector('.tl-t');
    this.dots = root.querySelector('.tl-dots');
    this.countEl = root.querySelector('.tl-count');
    this.smear = root.querySelector('.tl-smear');
    this.flashEl = root.querySelector('.tl-flash');
    this.paradoxEl = root.querySelector('.tl-paradox');
    this.panel = root.querySelector('.tl-panel');
    this.panel?.addEventListener('click', this.onPanelClick);
    this.panel?.addEventListener('pointerdown', (e) => e.stopPropagation());
  }

  // ─────────────────────────────── LoopView ───────────────────────────────
  rewind(on: boolean): void {
    if (!on) return;
    restart(this.smear, 'on');
    restart(this.flashEl, 'on');
    this.sound.rewind();
  }

  count(n: number): void {
    const el = this.countEl;
    if (!el) return;
    el.classList.remove('go');
    el.innerHTML = `${n}<small>${this.runner.recordNext ? `TAKE ${this.runner.takes.length + 1}` : 'LOOP'}</small>`;
    restart(el, 'pop');
    this.sound.beep(false);
  }

  go(recording: boolean): void {
    const el = this.countEl;
    if (el) {
      el.classList.add('go');
      el.innerHTML = `GO<small>${recording ? `● REC TAKE ${this.runner.takes.length + 1}` : 'PAST SELVES ROLLING'}</small>`;
      restart(el, 'pop');
    }
    this.sound.beep(true);
    this.ctx.events.emit('vibrate', { pattern: 40 });
  }

  knock(s: PastSelf, near: boolean): void {
    if (near) this.sound.knock(s.pos);
  }

  paradox(): void {
    const el = this.paradoxEl;
    if (!el) return;
    let html = '';
    for (let i = 0; i < 7; i++) {
      const top = Math.random() * 92;
      const h = 2 + Math.random() * 9;
      html += `<b style="top:${top.toFixed(1)}%;height:${h.toFixed(1)}%;animation-delay:-${(Math.random() * 0.1).toFixed(2)}s"></b>`;
    }
    html += '<div class="tl-stamp">PARADOX<small>YOU WRECKED YOUR OWN PAST</small></div>';
    el.innerHTML = html;
    el.classList.add('on');
    this.paradoxT = performance.now() + 1700;
    this.sound.paradox();
  }

  ended(take: Take | null, why: string): void {
    if (why === 'loop done') {
      this.toast('⟲ loop over: hold , (or ⟲ chip) to loop again, , for another take');
      return;
    }
    if (!take) this.toast(why === 'too short' ? '⏺ take too short: not kept' : `⏹ ${why}`);
    else this.toast(`⏹ take ${this.runner.takes.length} kept (${take.seconds.toFixed(1)} s). , = next take · hold , = loop`);
  }

  toast(text: string): void {
    this.ctx.events.emit('toast', { text, ms: 2600 });
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  frame(): void {
    const root = this.root;
    if (!root) return;
    const r = this.runner;
    const recMode = !!this.ctx.ui.recMode;
    const show = !recMode && (r.recording || r.phase !== 'idle');
    if (show !== this.lastShow) {
      this.lastShow = show;
      root.classList.toggle('tl-show', show);
    }
    if (this.paradoxT && performance.now() > this.paradoxT) {
      this.paradoxT = 0;
      this.paradoxEl?.classList.remove('on');
      if (this.paradoxEl) this.paradoxEl.innerHTML = '';
    }
    // DOM text at 10 Hz (strings allocate), tags every frame (transforms only)
    const now = performance.now();
    if (now >= this.slowT) {
      this.slowT = now + 100;
      if (show) this.hudFrame();
      if (this.panel?.classList.contains('on')) this.panelFrame();
    }
    this.tagFrame(recMode);
  }

  private slowT = 0;

  private hudFrame(): void {
    const r = this.runner;
    let text: string;
    if (r.recording) {
      const lim = Math.min(LOOPS.maxSeconds, Math.max(10, r.settings.length));
      text = `REC TAKE ${r.takes.length + 1} · ${r.rec.time.toFixed(1)} / ${lim} s`;
    } else if (r.phase === 'run') text = `${r.watch ? 'WATCHING' : 'LOOP'} · ${r.t.toFixed(1)} s`;
    else text = r.phase === 'countdown' ? 'GET READY' : 'REWIND';
    if (text !== this.lastHud) {
      this.lastHud = text;
      if (this.hudText) this.hudText.textContent = text;
      this.hud?.classList.toggle('loop', !r.recording);
    }
    let sig = '';
    for (const tk of r.takes) sig += `${tk.colorIdx}${tk.muted ? 'm' : ''}${tk.knocked && tk.knocked !== 'end' ? 'h' : ''},`;
    if (sig !== this.lastDots && this.dots) {
      this.lastDots = sig;
      let html = '';
      for (const tk of r.takes) html += `<i style="color:${TAKE_CSS[tk.colorIdx % 8]}" class="${tk.muted ? 'off' : ''}${tk.knocked && tk.knocked !== 'end' ? ' hit' : ''}"></i>`;
      this.dots.innerHTML = html;
    }
  }

  /** "T2" tags over the nearest past selves (projected, transform only). */
  private tagFrame(recMode: boolean): void {
    const r = this.runner;
    const cam = this.ctx.engine.camera;
    const near = this.near;
    near.length = 0;
    if (!recMode) {
      for (const s of r.selves) if (s.state !== 'gone' && s.alive) near.push(s);
      if (near.length > LOOPS.tags) {
        const cp = cam.position;
        near.sort((a, b) => a.pos.distanceToSquared(cp) - b.pos.distanceToSquared(cp));
      }
    }
    const w = window.innerWidth, h = window.innerHeight;
    for (let i = 0; i < this.tags.length; i++) {
      const el = this.tags[i];
      const s = near[i];
      if (!s) {
        if (this.tagKey[i] !== 0) {
          this.tagKey[i] = 0;
          el.style.visibility = 'hidden';
        }
        continue;
      }
      _p.copy(s.pos);
      _p.y += s.take.kind === 'char' ? 2.2 : s.take.half.y * 2 + 0.9;
      _p.project(cam);
      if (_p.z > 1 || _p.x < -1.1 || _p.x > 1.1 || _p.y < -1.1 || _p.y > 1.1) {
        if (this.tagKey[i] !== -1) {
          this.tagKey[i] = -1;
          el.style.visibility = 'hidden';
        }
        continue;
      }
      const idx = r.takes.indexOf(s.take) + 1;
      const free = s.state === 'free';
      const key = 1 + idx * 64 + s.take.colorIdx * 2 + (free ? 1 : 0);
      if (key !== this.tagKey[i]) {
        this.tagKey[i] = key;
        el.textContent = free ? `T${idx} · REAL` : `T${idx}`;
        el.style.background = TAKE_CSS[s.take.colorIdx % 8];
        el.classList.toggle('free', free);
        el.style.visibility = 'visible';
      }
      el.style.transform = `translate(${((_p.x * 0.5 + 0.5) * w - 14).toFixed(0)}px, ${((-_p.y * 0.5 + 0.5) * h - 10).toFixed(0)}px)`;
    }
  }

  // ─────────────────────────────── take list ───────────────────────────────
  get panelOpen(): boolean {
    return !!this.panel?.classList.contains('on');
  }

  togglePanel(on?: boolean): boolean {
    const p = this.panel;
    if (!p) return false;
    const v = on ?? !p.classList.contains('on');
    p.classList.toggle('on', v);
    this.panelSig = '';
    if (v) this.panelFrame();
    return v;
  }

  private panelFrame(): void {
    const p = this.panel;
    if (!p) return;
    const r = this.runner;
    const s = r.settings;
    let sig = `${r.takes.length}|${r.recording}|${r.phase}|${s.keep}|${s.world}|${s.paradox}|${s.length}`;
    for (const tk of r.takes) sig += `|${tk.id}${tk.muted ? 'm' : ''}${tk.solo ? 's' : ''}${tk.knocked}`;
    if (sig === this.panelSig) return;
    this.panelSig = sig;
    let html = `<h3><span>⟲ Time loops · ${r.takes.length}/${r.maxTakes} takes</span><button data-c="close">✕</button></h3>`;
    if (!r.takes.length) html += '<div class="tl-empty">No takes yet. ● REC, do a run, stop. Then record the next one alongside it.</div>';
    r.takes.forEach((tk, i) => {
      const n = i + 1;
      html +=
        `<div class="tl-row"><span class="c" style="background:${TAKE_CSS[tk.colorIdx % 8]}"></span>` +
        `<span class="n">T${n} ${esc(tk.look.icon)} ${esc(tk.look.name)}<small>${tk.seconds.toFixed(1)} s${tk.knocked && tk.knocked !== 'end' ? ` · ${esc(tk.knocked)}` : ''}</small></span>` +
        `<button data-c="loops mute ${n}" class="${tk.muted ? 'on' : ''}" title="mute">🔇</button>` +
        `<button data-c="loops solo ${n}" class="${tk.solo ? 'on' : ''}" title="solo">S</button>` +
        `<button data-c="loops remove ${n}" title="delete">✕</button></div>`;
    });
    html +=
      '<div class="tl-foot">' +
      `<button data-c="loops take" class="rec">${r.recording ? '■ END TAKE' : '● REC'}</button>` +
      '<button data-c="loops go">⟲ Loop again</button><button data-c="loops watch">🎬 Watch</button>' +
      `<button data-c="loops world ${s.world ? 'off' : 'on'}" class="${s.world ? 'on' : ''}">Rewind the world too</button>` +
      `<button data-c="loops keep ${s.keep ? 'off' : 'on'}" class="${s.keep ? 'on' : ''}">Keep my spot</button>` +
      `<button data-c="loops paradox ${s.paradox ? 'off' : 'on'}" class="${s.paradox ? 'on' : ''}">Paradox</button>` +
      `<button data-c="loops length ${s.length >= 60 ? 15 : s.length >= 30 ? 60 : 30}">⏱ ${s.length} s</button>` +
      '<button data-c="loops clear">Clear all</button></div>';
    p.innerHTML = html;
  }

  private readonly onPanelClick = (e: MouseEvent): void => {
    const b = (e.target as HTMLElement | null)?.closest('button') as HTMLButtonElement | null;
    const c = b?.dataset.c;
    if (!c) return;
    e.stopPropagation();
    if (c === 'close') {
      this.togglePanel(false);
      return;
    }
    const res = this.host.run(c);
    if (res) this.toast(res.startsWith('error: ') ? `⟲ ${res.slice(7)}` : `⟲ ${res}`);
    this.panelSig = '';
    if (c === 'loops take' || c === 'loops go' || c === 'loops watch') this.togglePanel(false);
  };

  dispose(): void {
    this.panel?.removeEventListener('click', this.onPanelClick);
    this.root?.remove();
    this.root = null;
    this.tags.length = 0;
  }
}

function restart(el: HTMLElement | null, cls: string): void {
  if (!el) return;
  el.classList.remove(cls);
  void el.offsetWidth;
  el.classList.add(cls);
}

function esc(s: string): string {
  return s.replace(/[&<>"]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : '&quot;'));
}
