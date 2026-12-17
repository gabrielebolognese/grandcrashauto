/**
 * E07-b · wet canopy: steam condensing on your windscreen / canopy. A pooled DOM layer of droplets (radial-gradient
 * beads with a bright rim, no backdrop-filter) that land, swell and are blown OUTWARD from the screen centre by the
 * airflow, stretching into streaks. Each droplet is one element re-armed with the Web Animations API (no per-frame JS).
 * Hidden in cinematic moments (`fade-cine`).
 */

const N = 28;

export class CanopyDrops {
  private root: HTMLDivElement | null = null;
  private readonly drops: HTMLDivElement[] = [];
  private readonly anims: (Animation | null)[] = [];
  private next = 0;
  private acc = 0;

  init(): void {
    if (typeof document === 'undefined') return;
    const root = document.createElement('div');
    root.className = 'lava-drops fade-cine';
    root.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:7;overflow:hidden';
    for (let i = 0; i < N; i++) {
      const d = document.createElement('div');
      d.style.cssText =
        'position:absolute;left:0;top:0;border-radius:50%;opacity:0;will-change:transform,opacity;' +
        'background:radial-gradient(circle at 38% 32%,rgba(255,255,255,.75) 0,rgba(255,255,255,.12) 22%,rgba(210,225,235,.10) 55%,rgba(255,255,255,.55) 68%,rgba(255,255,255,0) 72%);' +
        'box-shadow:0 2px 3px rgba(20,30,40,.18)';
      root.appendChild(d);
      this.drops.push(d);
      this.anims.push(null);
    }
    document.body.appendChild(root);
    this.root = root;
  }

  /** Throw `n` droplets on the glass (speed 0..1 = how fast the airflow blows them off). */
  splash(n: number, speed = 0.6): void {
    if (!this.root || typeof window === 'undefined') return;
    const W = window.innerWidth, H = window.innerHeight;
    const S = Math.min(W, H);
    for (let k = 0; k < n; k++) {
      const i = this.next;
      this.next = (this.next + 1) % N;
      const d = this.drops[i];
      this.anims[i]?.cancel();
      const size = S * (0.012 + Math.random() * Math.random() * 0.045);
      const x = Math.random() * W, y = Math.random() * H;
      // blown outward from the centre (the canopy's airflow), a little upward
      let vx = x - W * 0.5, vy = y - H * 0.55;
      const l = Math.sqrt(vx * vx + vy * vy) || 1;
      vx /= l;
      vy /= l;
      const run = S * (0.15 + 0.5 * speed) * (0.5 + Math.random());
      const ang = (Math.atan2(vy, vx) * 180) / Math.PI - 90;
      d.style.width = d.style.height = `${size.toFixed(1)}px`;
      d.style.left = `${(x - size / 2).toFixed(0)}px`;
      d.style.top = `${(y - size / 2).toFixed(0)}px`;
      const dur = 900 + Math.random() * 1600 * (1.2 - speed);
      try {
        this.anims[i] = d.animate(
          [
            { transform: `rotate(${ang.toFixed(0)}deg) scale(0.4)`, opacity: 0 },
            { transform: `rotate(${ang.toFixed(0)}deg) scale(1)`, opacity: 0.95, offset: 0.08 },
            { transform: `translate(${(vx * run * 0.15).toFixed(0)}px,${(vy * run * 0.15).toFixed(0)}px) rotate(${ang.toFixed(0)}deg) scale(1,1.15)`, opacity: 0.9, offset: 0.45 },
            { transform: `translate(${(vx * run).toFixed(0)}px,${(vy * run).toFixed(0)}px) rotate(${ang.toFixed(0)}deg) scale(0.55,2.4)`, opacity: 0 },
          ],
          { duration: dur, easing: 'ease-in', fill: 'forwards' },
        );
      } catch {
        this.anims[i] = null;
      }
    }
  }

  /** While inside steam: a steady trickle of new droplets (rate per second). */
  rain(dt: number, rate: number, speed: number): void {
    this.acc += dt * rate;
    if (this.acc < 1) return;
    const n = Math.min(6, Math.floor(this.acc));
    this.acc -= n;
    this.splash(n, speed);
  }

  clear(): void {
    for (let i = 0; i < N; i++) {
      this.anims[i]?.cancel();
      this.anims[i] = null;
    }
  }

  dispose(): void {
    this.clear();
    this.root?.remove();
    this.root = null;
    this.drops.length = 0;
  }
}
