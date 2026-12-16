/**
 * R06 · the wanted meter: a small row of 5 siren dots under the top bar (top-right), the lit ones flashing red / blue
 * while units chase you. Hidden at heat 0, outside 'driving', in rec mode. DOM only, no backdrop-filter.
 */
const CSS = `
.r06-heat{position:absolute;right:max(14px,env(safe-area-inset-right));top:calc(var(--gt,10px) + 58px);z-index:3;display:none;
gap:5px;padding:4px 8px;border-radius:10px;background:rgba(24,22,40,.55);pointer-events:none;align-items:center}
.r06-heat.on{display:flex;animation:r06-in .3s ease-out}
.r06-heat i{width:11px;height:11px;border-radius:50%;background:rgba(255,255,255,.18);box-shadow:inset 0 0 0 1.5px rgba(255,255,255,.35)}
.r06-heat i.lit{background:#ff4a4a;box-shadow:0 0 8px #ff4a4a;animation:r06-flash .5s steps(1) infinite}
.r06-heat i.lit:nth-child(even){animation-delay:.25s}
.r06-heat b{font:800 11px ui-rounded,'Segoe UI',system-ui,sans-serif;color:#fff4e0;margin-right:3px;letter-spacing:.04em}
@keyframes r06-flash{0%{background:#ff4a4a;box-shadow:0 0 9px #ff4a4a}50%{background:#3d7bff;box-shadow:0 0 9px #3d7bff}}
@keyframes r06-in{from{transform:translateY(-6px);opacity:0}to{transform:none;opacity:1}}
@media (max-width:900px){.r06-heat{top:calc(var(--gt,10px) + 50px);padding:3px 6px;gap:4px}.r06-heat i{width:9px;height:9px}.r06-heat b{display:none}}
`;

export class Hud {
  private root: HTMLDivElement | null = null;
  private dots: HTMLElement[] = [];
  private shown = -1;
  private on = false;

  private build(): void {
    if (this.root || typeof document === 'undefined') return;
    const st = document.createElement('style');
    st.textContent = CSS;
    document.head.appendChild(st);
    const r = document.createElement('div');
    r.className = 'r06-heat';
    const b = document.createElement('b');
    b.textContent = 'WANTED';
    r.appendChild(b);
    for (let i = 0; i < 5; i++) {
      const d = document.createElement('i');
      r.appendChild(d);
      this.dots.push(d);
    }
    (document.getElementById('ui-root') ?? document.body).appendChild(r);
    this.root = r;
  }

  update(level: number, visible: boolean): void {
    const want = visible && level > 0;
    if (!want && !this.root) return;
    this.build();
    if (want !== this.on) {
      this.on = want;
      this.root!.classList.toggle('on', want);
    }
    if (want && level !== this.shown) {
      this.shown = level;
      for (let i = 0; i < 5; i++) this.dots[i].classList.toggle('lit', i < level);
    }
  }

  dispose(): void {
    this.root?.remove();
    this.root = null;
    this.dots.length = 0;
  }
}
