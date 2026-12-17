import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { prewarm } from '../../core/warm';
import { Clouds } from '../rocket/Clouds';
import { STRIP_U } from './geo';
import { TOWERS, bandsOf } from './layout';
import { STRIP } from './config';
import type { Strip, StripPart, TowerRt } from './Strip';

/**
 * T5-N04 · The implosion show (`strip implode <tower>`) + the roof fireworks (jackpots, countdowns):
 *  - countdown 10 s: a HUD banner (`fade-cine`), beeps, the facades flicker, the sign tubes blink the last 3 s, a ring
 *    of roof fireworks at T-3;
 *  - fire: charges flash round bands 0–2 bottom-up in 0.12 s steps, then the three bands break (D03): everything above
 *    loses its support and drops into the footprint, band after band (stageDelay);
 *  - the dust: an F02 ground ring (reach 400 m, 25 m/s) + our own 60 m dust wall rolling down the boulevard both ways
 *    (rocket Clouds: ONE instanced draw of big puffs), slow-mo 0.35 for 2.5 s.
 * Fireworks = ONE Points draw (24 shells × 48 stars, CPU sim, additive).
 */

const SHELLS = 24;
const STARS = 48;
const CAP = SHELLS * (STARS + 1);
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _c = new THREE.Color();
const PALETTE = [0xff4fa3, 0xffe39a, 0x7af2ff, 0x3dff9e, 0xffc94a, 0xb8a6ff, 0xff3b3b, 0xffffff];

export class Show implements StripPart {
  private s!: Strip;
  phase: 'idle' | 'countdown' | 'fire' | 'falling' = 'idle';
  private t = 0;
  private target: TowerRt | null = null;
  private charges = 0;
  private banner: HTMLDivElement | null = null;
  private lastBeep = -1;
  private clouds: Clouds | null = null;
  private dustT = -1;
  // fireworks (LOCAL)
  private pts: THREE.Points | null = null;
  private pos = new Float32Array(CAP * 3);
  private col = new Float32Array(CAP * 3);
  private vel = new Float32Array(CAP * 3);
  private life = new Float32Array(CAP);
  private age = new Float32Array(CAP);
  private base = new Float32Array(CAP * 3);
  /** per shell: 0 free · 1 rising · 2 burst */
  private shell = new Uint8Array(SHELLS);
  private queue: { at: number; x: number; y: number; z: number }[] = [];

  *build(s: Strip): Generator<void, void, void> {
    this.s = s;
    const g = new THREE.BufferGeometry();
    const pa = new THREE.BufferAttribute(this.pos, 3);
    const ca = new THREE.BufferAttribute(this.col, 3);
    pa.setUsage(THREE.DynamicDrawUsage);
    ca.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('position', pa);
    g.setAttribute('color', ca);
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6);
    const m = new THREE.PointsMaterial({ size: 2.6, vertexColors: true, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, sizeAttenuation: true, toneMapped: false, fog: false });
    m.name = 'strip.fireworks';
    const pts = new THREE.Points(g, m);
    pts.name = 'strip-fireworks';
    pts.userData.owner = 'strip';
    pts.userData.noOriginShift = true;
    pts.frustumCulled = false;
    pts.visible = false;
    s.ctx.engine.scene.add(pts);
    this.pts = pts;
    this.clouds = new Clouds();
    this.clouds.mesh.userData.noOriginShift = true;
    this.clouds.mesh.userData.owner = 'strip';
    s.ctx.engine.scene.add(this.clouds.mesh);
    // their programs compile now, in the background (both live outside the strip root's prewarm)
    try {
      pts.visible = true;
      void prewarm(s.ctx, pts);
      void prewarm(s.ctx, this.clouds.mesh);
    } catch {
      /* best effort */
    } finally {
      pts.visible = false;
    }
    yield;
  }

  // ─────────────────────────────── fireworks ───────────────────────────────
  /** `n` shells from the roofs of the standing towers over `spread` s. */
  fireworks(n: number, spread: number): void {
    const s = this.s;
    if (!s) return;
    const standing = s.towers.filter((t) => s.standing(t));
    const list = standing.length ? standing : s.towers;
    for (let k = 0; k < n; k++) {
      const t = list[k % list.length].def;
      const B = bandsOf(t);
      const h = t.kind === 'liner' ? 176 : B[B.length - 1];
      const p = s.local(t.x + (Math.random() * 2 - 1) * 10, s.dy(t.z) + h, t.z + (Math.random() * 2 - 1) * 10, _p);
      this.queue.push({ at: Math.random() * spread, x: p.x, y: p.y, z: p.z });
    }
  }

  private launch(x: number, y: number, z: number): void {
    let k = -1;
    for (let i = 0; i < SHELLS; i++) if (this.shell[i] === 0) {
      k = i;
      break;
    }
    if (k < 0) return;
    this.shell[k] = 1;
    const i = k * (STARS + 1);
    this.pos[i * 3] = this.base[i * 3] = x;
    this.pos[i * 3 + 1] = this.base[i * 3 + 1] = y;
    this.pos[i * 3 + 2] = this.base[i * 3 + 2] = z;
    this.vel[i * 3] = (Math.random() * 2 - 1) * 4;
    this.vel[i * 3 + 1] = 48 + Math.random() * 18;
    this.vel[i * 3 + 2] = (Math.random() * 2 - 1) * 4;
    this.age[i] = 0;
    this.life[i] = 1.3 + Math.random() * 0.5;
    this.col[i * 3] = 1;
    this.col[i * 3 + 1] = 0.8;
    this.col[i * 3 + 2] = 0.5;
    if (this.pts) this.pts.visible = true;
  }

  private burst(k: number): void {
    const i0 = k * (STARS + 1);
    this.shell[k] = 2;
    _c.setHex(PALETTE[Math.floor(Math.random() * PALETTE.length)]);
    const sp = 20 + Math.random() * 10;
    for (let j = 1; j <= STARS; j++) {
      const i = i0 + j;
      // even sphere (golden spiral)
      const u = (j - 0.5) / STARS, th = j * 2.39996;
      const r = Math.sqrt(1 - (1 - 2 * u) ** 2);
      this.vel[i * 3] = Math.cos(th) * r * sp;
      this.vel[i * 3 + 1] = (1 - 2 * u) * sp;
      this.vel[i * 3 + 2] = Math.sin(th) * r * sp;
      this.pos[i * 3] = this.pos[i0 * 3];
      this.pos[i * 3 + 1] = this.pos[i0 * 3 + 1];
      this.pos[i * 3 + 2] = this.pos[i0 * 3 + 2];
      this.age[i] = 0;
      this.life[i] = 2 + Math.random() * 0.8;
    }
    this.col[i0 * 3] = this.col[i0 * 3 + 1] = this.col[i0 * 3 + 2] = 0;
    // the burst colour lives in the stars' colour, refreshed per frame (fade)
    this.burstC[k * 3] = _c.r * 3;
    this.burstC[k * 3 + 1] = _c.g * 3;
    this.burstC[k * 3 + 2] = _c.b * 3;
    try {
      _p.set(this.pos[i0 * 3], this.pos[i0 * 3 + 1], this.pos[i0 * 3 + 2]);
      this.s.ctx.fx.flash?.(_p.x, _p.y, _p.z, 3, 4, 900);
      this.s.sound?.clack(_p);
    } catch {
      /* fx */
    }
  }
  private burstC = new Float32Array(SHELLS * 3);

  private stepFireworks(dt: number): void {
    if (!this.pts || !this.pts.visible) {
      if (this.queue.length) this.drain(dt);
      return;
    }
    this.drain(dt);
    let live = 0;
    for (let k = 0; k < SHELLS; k++) {
      const st = this.shell[k];
      if (st === 0) continue;
      live++;
      const i0 = k * (STARS + 1);
      if (st === 1) {
        this.age[i0] += dt;
        this.vel[i0 * 3 + 1] -= 9.81 * dt;
        for (let a = 0; a < 3; a++) this.pos[i0 * 3 + a] += this.vel[i0 * 3 + a] * dt;
        if (this.age[i0] >= this.life[i0]) this.burst(k);
        continue;
      }
      let any = false;
      for (let j = 1; j <= STARS; j++) {
        const i = i0 + j;
        this.age[i] += dt;
        const f = 1 - this.age[i] / this.life[i];
        if (f <= 0) {
          this.col[i * 3] = this.col[i * 3 + 1] = this.col[i * 3 + 2] = 0;
          continue;
        }
        any = true;
        const drag = Math.exp(-1.6 * dt);
        this.vel[i * 3] *= drag;
        this.vel[i * 3 + 1] = this.vel[i * 3 + 1] * drag - 4 * dt;
        this.vel[i * 3 + 2] *= drag;
        for (let a = 0; a < 3; a++) this.pos[i * 3 + a] += this.vel[i * 3 + a] * dt;
        const tw = f * (0.7 + 0.3 * Math.sin(this.age[i] * 30 + j));
        this.col[i * 3] = this.burstC[k * 3] * tw;
        this.col[i * 3 + 1] = this.burstC[k * 3 + 1] * tw;
        this.col[i * 3 + 2] = this.burstC[k * 3 + 2] * tw;
      }
      if (!any) this.shell[k] = 0;
    }
    const g = this.pts.geometry;
    g.getAttribute('position').needsUpdate = true;
    g.getAttribute('color').needsUpdate = true;
    if (!live && !this.queue.length) this.pts.visible = false;
  }

  private drain(dt: number): void {
    for (let q = this.queue.length - 1; q >= 0; q--) {
      const e = this.queue[q];
      e.at -= dt;
      if (e.at > 0) continue;
      this.launch(e.x, e.y, e.z);
      this.queue.splice(q, 1);
    }
  }

  // ─────────────────────────────── implosion ───────────────────────────────
  implode(kind?: string): string {
    const s = this.s;
    if (!s) return 'error: not built';
    if (this.phase !== 'idle') return `error: an implosion is already running (${this.phase})`;
    let t: TowerRt | null = null;
    const q = (kind ?? '').toLowerCase().replace(/^the /, '');
    if (q) t = s.towers.find((x) => x.def.kind === q || x.def.name.toLowerCase().includes(q)) ?? null;
    if (q && !t) return `error: no tower "${kind}" (crown, sail, corkscrew, dice, jukebox, comet, liner, giant)`;
    if (!t) {
      let best = Infinity;
      for (const x of s.towers) {
        if (!s.standing(x)) continue;
        const d = (x.def.x - s.fx) ** 2 + (x.def.z - s.fz) ** 2;
        if (d < best) {
          best = d;
          t = x;
        }
      }
    }
    if (!t) return 'error: every tower is already down (strip reset)';
    if (!s.standing(t)) return `error: ${t.def.name} is already down (strip reset)`;
    if (!t.h && !t.collapse) return 'error: the collapse system is off (?no=collapse)';
    this.target = t;
    this.phase = 'countdown';
    this.t = 0;
    this.lastBeep = -1;
    this.charges = 0;
    this.showBanner(true);
    s.ctx.events.emit('strip.implode', { strip: s.key, tower: t.def.kind, phase: 'countdown' });
    // the sidewalk crowds back off to 150 m and cheer the countdown
    s.crowds?.cheer(s.local(t.def.x, s.dy(t.def.z), t.def.z, new THREE.Vector3()), STRIP.countdown + 6, 150);
    return `💥 ${t.def.name} (${TOWERS[t.index].h} m): implosion in ${STRIP.countdown} s · charges floor by floor, then a 60 m dust wall rolls down the strip`;
  }

  private showBanner(on: boolean): void {
    if (typeof document === 'undefined') return;
    if (!on) {
      this.banner?.remove();
      this.banner = null;
      return;
    }
    if (!this.banner) {
      const el = document.createElement('div');
      el.className = 'fade-cine';
      el.style.cssText =
        'position:absolute;left:50%;top:13%;transform:translateX(-50%);padding:8px 22px;border-radius:14px;background:rgba(20,8,30,0.78);color:#ffe39a;font:800 clamp(18px,3.4vw,34px)/1.1 system-ui,sans-serif;letter-spacing:0.06em;text-shadow:0 0 12px #ff4fa3,0 0 3px #fff;border:2px solid #ff4fa3;pointer-events:none;z-index:30;white-space:nowrap';
      (document.getElementById('ui-root') ?? document.body).append(el);
      this.banner = el;
    }
  }

  private stepShow(dt: number): void {
    const s = this.s;
    const t = this.target;
    if (this.phase === 'idle' || !t) return;
    const ctx = s.ctx;
    this.t += dt;
    const C = STRIP.countdown;
    if (this.phase === 'countdown') {
      const left = Math.ceil(C - this.t);
      if (left !== this.lastBeep && left >= 0) {
        this.lastBeep = left;
        s.sound?.beep(left === 0);
        if (this.banner) this.banner.textContent = `💥 IMPLOSION · ${t.def.name.toUpperCase()} · ${left}`;
        if (left === 3) {
          this.fireworks(SHELLS, 2.5);
          // F03: an anticipation lens for the drop
          const c = s.local(t.def.x, s.dy(t.def.z) + TOWERS[t.index].h * 0.4, t.def.z, new THREE.Vector3());
          ctx.events.emit('bigMoment', { position: c, score: 3, kind: 'strip.implode', predictedAt: 4, radius: 160 });
        }
      }
      STRIP_U.uFlicker.value = 0.15 + 0.35 * Math.max(0, 1 - (C - this.t) / 3);
      if (s.tubes) s.tubes.visible = s.isNear && (C - this.t > 3 || Math.floor(this.t * 4) % 2 === 0);
      if (this.t >= C) {
        this.phase = 'fire';
        this.t = 0;
        if (s.tubes) s.tubes.visible = s.isNear;
        if (this.banner) this.banner.textContent = `💥 ${t.def.name.toUpperCase()}`;
        ctx.events.emit('strip.implode', { strip: s.key, tower: t.def.kind, phase: 'fire' });
      }
      return;
    }
    if (this.phase === 'fire') {
      // 12 charges: bands 0–2 × 4 sides, 0.12 s apart, bottom-up
      while (this.charges < 12 && this.t >= this.charges * 0.12) {
        this.charge(t, this.charges);
        this.charges++;
      }
      if (this.charges >= 12 && this.t >= 12 * 0.12 + 0.1) {
        if (t.collapse) t.collapse();
        else
          for (let b = 0; b < Math.min(3, t.bands.length); b++) {
            try {
              t.h?.breakSegment(b);
            } catch (err) {
              reportError('[strip] implosion break failed', err);
            }
          }
        ctx.game.slowMo(STRIP.slowmo, 2.5);
        ctx.cameraRig.shake(0.9, 2.2);
        this.phase = 'falling';
        this.t = 0;
        this.dustT = 0;
        try {
          const c = s.local(t.def.x, s.dy(t.def.z) + 2, t.def.z, new THREE.Vector3());
          ctx.features.shockwave?.spawn({ position: c, tier: 'huge', reach: STRIP.dustReach, speed: STRIP.dustSpeed, strength: 0.35, source: 'strip.implode', damage: false });
        } catch {
          /* F02 off */
        }
      }
      return;
    }
    // falling: the dust wall for ~6 s, then done
    STRIP_U.uFlicker.value = Math.max(0, STRIP_U.uFlicker.value - dt);
    if (this.t > 16) {
      this.phase = 'idle';
      this.target = null;
      this.showBanner(false);
      STRIP_U.uFlicker.value = 0;
    }
  }

  private charge(t: TowerRt, k: number): void {
    const s = this.s;
    const ctx = s.ctx;
    const band = Math.floor(k / 4), side = k % 4;
    const b = t.bands[Math.min(band, t.bands.length - 1)];
    const a = (side / 4) * Math.PI * 2 + Math.PI / 4;
    const r = Math.max(b.hx, b.hz) * 0.9;
    const c = Math.cos(t.yaw), sn = Math.sin(t.yaw);
    const lx = Math.cos(a) * r, lz = Math.sin(a) * r;
    const x = t.def.x + lx * c + lz * sn, z = t.def.z - lx * sn + lz * c;
    const y = s.dy(t.def.z) - 1 + b.cy - b.hy + 2;
    const p = s.local(x, y, z, new THREE.Vector3());
    try {
      ctx.fx.flash?.(p.x, p.y, p.z, 9, 6, 1600);
      ctx.fx.sparks(p, _v.set(Math.cos(a), 0.3, Math.sin(a)), 1.4);
      ctx.fx.dust(p, 1.4, 0xe9cfa6);
      ctx.glass?.shatterSphere(p, 30);
      s.sound?.thunk(p);
    } catch {
      /* fx */
    }
  }

  private stepDust(dt: number): void {
    const s = this.s;
    const cl = this.clouds;
    if (!cl) return;
    if (this.dustT >= 0 && this.target) {
      this.dustT += dt;
      const t = this.target;
      // 5 s of emission: a wall rolling both ways down the boulevard + a ring round the footprint
      if (this.dustT < 5 && cl.free > 6) {
        const n = Math.min(cl.free - 4, Math.ceil(dt * 70));
        for (let k = 0; k < n; k++) {
          const along = Math.random() < 0.7;
          const dir = Math.random() < 0.5 ? -1 : 1;
          let vx: number, vz: number;
          if (along) {
            vx = (Math.random() * 2 - 1) * 6 - Math.sign(t.def.x) * 4;
            vz = dir * STRIP.dustSpeed * (0.8 + Math.random() * 0.3);
          } else {
            const a = Math.random() * Math.PI * 2;
            vx = Math.cos(a) * STRIP.dustSpeed * 0.8;
            vz = Math.sin(a) * STRIP.dustSpeed * 0.8;
          }
          const x = t.def.x + (Math.random() * 2 - 1) * 30, z = t.def.z + (Math.random() * 2 - 1) * 30;
          const p = s.local(x, s.dy(z) + 6 + Math.random() * 20, z, _p);
          const lvx = vx * s.f.cs + vz * s.f.sn, lvz = -vx * s.f.sn + vz * s.f.cs;
          cl.add(p.x, p.y, p.z, lvx, 2 + Math.random() * 3, lvz, 22, 60, 11 + Math.random() * 5, 0, 0.85, 0.12);
        }
      } else if (this.dustT >= 5) this.dustT = -1;
    }
    cl.update(dt);
  }

  update(dt: number): void {
    if (!this.s) return;
    this.stepShow(dt);
    this.stepFireworks(dt);
    this.stepDust(dt);
  }

  shift(dx: number, dz: number): void {
    this.clouds?.shift(dx, dz);
    for (let i = 0; i < CAP; i++) {
      this.pos[i * 3] -= dx;
      this.pos[i * 3 + 2] -= dz;
    }
    for (const q of this.queue) {
      q.x -= dx;
      q.z -= dz;
    }
  }

  reset(): void {
    this.phase = 'idle';
    this.target = null;
    this.showBanner(false);
    STRIP_U.uFlicker.value = 0;
  }

  dispose(): void {
    this.showBanner(false);
    if (this.pts) {
      this.pts.removeFromParent();
      this.pts.geometry.dispose();
      (this.pts.material as THREE.Material).dispose();
    }
    if (this.clouds) {
      this.clouds.mesh.removeFromParent();
      this.clouds.dispose();
    }
    STRIP_U.uFlicker.value = 0;
  }
}
