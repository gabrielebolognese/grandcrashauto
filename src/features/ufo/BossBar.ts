/**
 * Y04 · the slim boss bar at the top while the mothership lives: "MOTHERSHIP · PODS 6/8" (cyan) → "CORE" (magenta).
 * Plain DOM over the canvas, pointer-events none, no backdrop-filter. Written only when the numbers change.
 */
export class BossBar {
  private root: HTMLDivElement | null = null;
  private fill: HTMLDivElement | null = null;
  private label: HTMLDivElement | null = null;
  private lastText = '';
  private lastW = -1;
  private lastCol = '';

  private ensure(): void {
    if (this.root || typeof document === 'undefined') return;
    const r = document.createElement('div');
    r.style.cssText =
      'position:fixed;left:50%;top:calc(env(safe-area-inset-top,0px) + 58px);transform:translateX(-50%);width:min(44vw,420px);' +
      'pointer-events:none;z-index:40;font:700 11px/1.2 system-ui,sans-serif;letter-spacing:.12em;color:#e9fbff;' +
      'text-align:center;text-shadow:0 1px 3px rgba(0,0,0,.8);display:none';
    const l = document.createElement('div');
    l.style.cssText = 'margin-bottom:3px';
    const track = document.createElement('div');
    track.style.cssText = 'height:6px;border-radius:3px;background:rgba(10,14,30,.55);overflow:hidden;box-shadow:0 0 0 1px rgba(160,240,255,.35)';
    const f = document.createElement('div');
    f.style.cssText = 'height:100%;width:100%;border-radius:3px;transition:width .25s ease-out';
    track.appendChild(f);
    r.appendChild(l);
    r.appendChild(track);
    document.body.appendChild(r);
    this.root = r;
    this.fill = f;
    this.label = l;
  }

  show(text: string, frac: number, color: string): void {
    this.ensure();
    if (!this.root || !this.fill || !this.label) return;
    if (this.root.style.display !== 'block') this.root.style.display = 'block';
    if (text !== this.lastText) {
      this.label.textContent = text;
      this.lastText = text;
    }
    const w = Math.round(Math.max(0, Math.min(1, frac)) * 200) / 2;
    if (w !== this.lastW) {
      this.fill.style.width = `${w}%`;
      this.lastW = w;
    }
    if (color !== this.lastCol) {
      this.fill.style.background = color;
      this.fill.style.boxShadow = `0 0 8px ${color}`;
      this.lastCol = color;
    }
  }

  hide(): void {
    if (this.root && this.root.style.display !== 'none') this.root.style.display = 'none';
  }

  dispose(): void {
    this.root?.remove();
    this.root = this.fill = this.label = null;
    this.lastText = '';
    this.lastW = -1;
    this.lastCol = '';
  }
}
