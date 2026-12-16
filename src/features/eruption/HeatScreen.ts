/**
 * E02 · the cockpit in the crater: the canopy frame glows orange-red with heat (a screen-edge vignette, strength =
 * heat) and, past heat 0.8, the windscreen crazes (a fixed web of hairline cracks, generated once). Plain DOM over
 * the canvas (no backdrop-filter), under the HUD; only opacity is written, and only when it changes.
 */
export class HeatScreen {
  private glow: HTMLDivElement | null = null;
  private craze: HTMLDivElement | null = null;
  private g = -1;
  private c = -1;

  init(): void {
    if (typeof document === 'undefined') return;
    const g = document.createElement('div');
    g.className = 'e02-heat';
    g.style.cssText =
      'position:fixed;inset:0;pointer-events:none;z-index:5;opacity:0;display:none;' +
      'background:radial-gradient(ellipse 72% 66% at 50% 52%, rgba(255,120,30,0) 52%, rgba(255,96,24,0.42) 76%, rgba(214,40,10,0.86) 100%)';
    document.body.appendChild(g);
    this.glow = g;
    const c = document.createElement('div');
    c.className = 'e02-craze';
    c.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:5;opacity:0;display:none';
    c.innerHTML = crazeSvg();
    document.body.appendChild(c);
    this.craze = c;
  }

  /** glow 0..1 (heat × view factor), craze 0..1 (cracked windscreen). */
  set(glow: number, craze: number): void {
    const g = Math.round(Math.max(0, Math.min(1, glow)) * 50) / 50;
    if (g !== this.g && this.glow) {
      this.g = g;
      this.glow.style.display = g > 0 ? 'block' : 'none';
      this.glow.style.opacity = String(g);
    }
    const c = Math.round(Math.max(0, Math.min(1, craze)) * 25) / 25;
    if (c !== this.c && this.craze) {
      this.c = c;
      this.craze.style.display = c > 0 ? 'block' : 'none';
      this.craze.style.opacity = String(c * 0.85);
    }
  }

  dispose(): void {
    this.glow?.remove();
    this.craze?.remove();
    this.glow = this.craze = null;
  }
}

/** A windscreen crazing web: two impact stars with branching hairlines (viewBox 0 0 100 100, stretched). */
function crazeSvg(): string {
  const paths: string[] = [];
  const star = (cx: number, cy: number, arms: number, len: number) => {
    for (let k = 0; k < arms; k++) {
      const a = (k / arms) * Math.PI * 2 + Math.random() * 0.5;
      let x = cx, y = cy;
      let d = `M${x.toFixed(1)} ${y.toFixed(1)}`;
      const segs = 4 + Math.floor(Math.random() * 4);
      let ang = a;
      for (let s = 0; s < segs; s++) {
        ang += (Math.random() - 0.5) * 0.7;
        const l = (len / segs) * (0.6 + Math.random() * 0.8);
        x += Math.cos(ang) * l;
        y += Math.sin(ang) * l;
        d += ` L${x.toFixed(1)} ${y.toFixed(1)}`;
        if (Math.random() < 0.35) {
          const b = ang + (Math.random() < 0.5 ? 1 : -1) * (0.5 + Math.random() * 0.6);
          const bl = l * (0.8 + Math.random());
          paths.push(`M${x.toFixed(1)} ${y.toFixed(1)} L${(x + Math.cos(b) * bl).toFixed(1)} ${(y + Math.sin(b) * bl).toFixed(1)}`);
        }
      }
      paths.push(d);
    }
    // concentric rings around the impact
    for (let r = 2.5; r < len * 0.5; r += 2.8 + Math.random() * 2) {
      const pts: string[] = [];
      const n = 9;
      for (let k = 0; k <= n; k++) {
        const a = (k / n) * Math.PI * 2;
        const rr = r * (0.8 + Math.random() * 0.4);
        pts.push(`${(cx + Math.cos(a) * rr).toFixed(1)} ${(cy + Math.sin(a) * rr).toFixed(1)}`);
      }
      paths.push(`M${pts.join(' L')}`);
    }
  };
  star(28 + Math.random() * 10, 30 + Math.random() * 12, 9, 34);
  star(66 + Math.random() * 10, 24 + Math.random() * 14, 7, 26);
  return (
    '<svg viewBox="0 0 100 100" preserveAspectRatio="none" style="width:100%;height:100%">' +
    `<path d="${paths.join(' ')}" fill="none" stroke="rgba(255,140,60,0.35)" stroke-width="3" vector-effect="non-scaling-stroke" stroke-linejoin="round"/>` +
    `<path d="${paths.join(' ')}" fill="none" stroke="rgba(255,236,214,0.7)" stroke-width="1.1" vector-effect="non-scaling-stroke" stroke-linejoin="round"/>` +
    '</svg>'
  );
}
