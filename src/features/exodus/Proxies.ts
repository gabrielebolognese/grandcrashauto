import type * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { Rng } from '../../core/rng';
import { lookAppearance } from '../../npc/appearance';
import type { CharacterHandle } from '../characters/types';
import { EX } from './config';
import { WK, WM, type Walkers } from './Walkers';

/**
 * T8-N06-b · the walkers nearest the camera become real C01 pool people (skinned, baked clips, rubberneck, soot,
 * X-ray): every 0.25 s the K nearest live walkers within `proxyDist` are bound to K pool handles; the GPU stick
 * person hides (Walkers.setProxy → iC.w) and the handle copies its closed-form position / heading every frame and
 * plays the clip of its mode (panic run, phone, film, wave, dive). A walker that dies, fades, boards or walks out of
 * reach gives its handle back and the GPU person shows again. Root space in, LOCAL out (root.position added).
 */
export class Proxies {
  private readonly hs: (CharacterHandle | null)[] = [];
  /** Handle → walker slot (-1 free) and the walker's seed at bind time (slot reuse check). */
  private bound: Int32Array;
  private bSeed: Float32Array;
  private clip: string[];
  /** Walker slot → handle (-1 none). */
  private owner: Int16Array;
  private cand: Int32Array;
  private candD: Float32Array;
  private nCand = 0;
  private scanT = 0;
  private made = false;
  private dead = false;
  readonly K: number;
  binds = 0;

  constructor(private ctx: GameContext, private w: Walkers, private root: THREE.Object3D) {
    const K = ctx.quality.isMobile ? EX.proxiesPhone : ctx.quality.level === 'low' ? Math.round(EX.proxies / 2) : EX.proxies;
    this.K = Math.max(0, Math.min(64, K));
    this.bound = new Int32Array(this.K).fill(-1);
    this.bSeed = new Float32Array(this.K);
    this.clip = new Array<string>(this.K).fill('');
    this.owner = new Int16Array(w.cap).fill(-1);
    this.cand = new Int32Array(this.K);
    this.candD = new Float32Array(this.K);
  }

  /** Handles bound right now. */
  get active(): number {
    let n = 0;
    for (let k = 0; k < this.K; k++) if (this.bound[k] >= 0) n++;
    return n;
  }

  /** Lazily: the pool handles (none when C01 is off). */
  private ensure(): boolean {
    if (this.made) return !this.dead;
    this.made = true;
    const C = this.ctx.characters;
    if (!C || this.K === 0) {
      this.dead = true;
      return false;
    }
    const shadow = !this.ctx.quality.isMobile;
    for (let k = 0; k < this.K; k++) {
      try {
        const h = C.create({ look: 'random', seed: 7001 + k * 131, clip: 'flee', shadow, rubberneck: true });
        h.visible = false;
        this.hs.push(h);
      } catch {
        this.hs.push(null);
      }
    }
    return true;
  }

  /** Per frame (game dt). cam = camera in ROOT space. */
  update(dt: number, camX: number, camZ: number): void {
    const w = this.w;
    if (this.K === 0 || (w.live === 0 && this.active === 0)) return;
    if (!this.ensure()) return;
    this.scanT -= dt;
    if (this.scanT <= 0) {
      this.scanT = 0.25;
      this.scan(camX, camZ);
      this.rebind(camX, camZ);
    }
    // follow: the closed-form walker → the handle (LOCAL)
    const R = this.root.position;
    for (let k = 0; k < this.K; k++) {
      const i = this.bound[k];
      if (i < 0) continue;
      const h = this.hs[k];
      if (!h || !this.valid(k, i)) {
        this.unbind(k);
        continue;
      }
      const a = i * 4;
      const vx = w.A[a + 2], vz = w.A[a + 3];
      const sp = Math.sqrt(vx * vx + vz * vz);
      const yaw = sp > 0.05 ? Math.atan2(vx, vz) : w.C[a];
      h.setPose(w.px(i) + R.x, w.py(i) + R.y, w.pz(i) + R.z, yaw);
      const mode = w.mode(i);
      let c: string, rate = 1;
      if (mode === WM.move) {
        if (sp > 3.1) {
          c = 'flee';
          rate = Math.min(1.5, sp / 4);
        } else if (sp > 1.6) {
          c = 'run';
          rate = Math.min(1.3, sp / 3);
        } else if (sp > 0.1) {
          c = 'walk';
          rate = Math.max(0.6, sp / 1.4);
        } else c = 'lookAround';
      } else if (mode === WM.look) c = 'phone';
      else if (mode === WM.film) c = 'phoneFilm';
      else if (mode === WM.wave) c = 'wave';
      else if (mode === WM.dive) c = 'dive';
      else c = 'idle';
      if (c !== this.clip[k]) {
        this.clip[k] = c;
        h.play(c, 0.25, rate, c === 'dive');
      }
    }
  }

  private valid(k: number, i: number): boolean {
    const w = this.w;
    if (!w.alive(i) || w.B[i * 4 + 3] !== this.bSeed[k]) return false;
    if (w.C[i * 4 + 2] > 0) return false; // fading out (exit / bus / heli)
    const kd = w.kind[i];
    return kd !== WK.board && kd !== WK.lift;
  }

  /** The K nearest live walkers within reach (insertion into a sorted K list). */
  private scan(cx: number, cz: number): void {
    const w = this.w;
    const n = w.slots();
    const reach = EX.proxyDist;
    let lim = reach * reach;
    const K = this.K;
    let m = 0;
    for (let i = 0; i < n; i++) {
      const kd = w.kind[i];
      if (kd === 255 || kd === WK.board || kd === WK.lift) continue;
      const a = i * 4;
      if (w.B[a + 2] === WM.hidden || w.C[a + 2] > 0) continue;
      const dx = w.px(i) - cx, dz = w.pz(i) - cz;
      const d = dx * dx + dz * dz;
      if (d >= lim) continue;
      let j = m < K ? m++ : K - 1;
      while (j > 0 && this.candD[j - 1] > d) {
        this.candD[j] = this.candD[j - 1];
        this.cand[j] = this.cand[j - 1];
        j--;
      }
      this.candD[j] = d;
      this.cand[j] = i;
      if (m === K) lim = this.candD[K - 1];
    }
    this.nCand = m;
  }

  private rebind(cx: number, cz: number): void {
    const w = this.w;
    const keep = EX.proxyDist * 1.15;
    // let go of the ones that walked out of reach (with a little hysteresis) and aren't among the nearest any more
    for (let k = 0; k < this.K; k++) {
      const i = this.bound[k];
      if (i < 0) continue;
      if (!this.valid(k, i)) {
        this.unbind(k);
        continue;
      }
      let inSet = false;
      for (let c = 0; c < this.nCand; c++)
        if (this.cand[c] === i) {
          inSet = true;
          break;
        }
      if (inSet) continue;
      const dx = w.px(i) - cx, dz = w.pz(i) - cz;
      if (dx * dx + dz * dz > keep * keep || this.nCand === this.K) this.unbind(k);
    }
    // bind the nearest unbound
    let free = 0;
    for (let c = 0; c < this.nCand; c++) {
      const i = this.cand[c];
      if (this.owner[i] >= 0) continue;
      while (free < this.K && (this.bound[free] >= 0 || !this.hs[free])) free++;
      if (free >= this.K) break;
      this.bind(free, i);
    }
  }

  private bind(k: number, i: number): void {
    const h = this.hs[k]!;
    const w = this.w;
    const seed = w.B[i * 4 + 3];
    this.bound[k] = i;
    this.bSeed[k] = seed;
    this.owner[i] = k;
    this.clip[k] = '';
    this.binds++;
    try {
      // a person of their own (deterministic per walker seed)
      h.setLook?.(lookAppearance('random', new Rng((Math.floor(seed * 7919) ^ 0x5bd1e995) >>> 0)));
    } catch {
      /* C02 optional */
    }
    h.visible = true;
    w.setProxy(i, true);
  }

  private unbind(k: number): void {
    const i = this.bound[k];
    if (i < 0) return;
    this.bound[k] = -1;
    this.clip[k] = '';
    if (this.owner[i] === k) this.owner[i] = -1;
    const h = this.hs[k];
    if (h) h.visible = false;
    // the GPU person shows again (only if the slot still holds the same walker)
    if (this.w.kind[i] !== 255 && this.w.B[i * 4 + 3] === this.bSeed[k]) this.w.setProxy(i, false);
  }

  /** Everyone back to the GPU (walkers cleared / reset). */
  clear(): void {
    for (let k = 0; k < this.K; k++) this.unbind(k);
    this.owner.fill(-1);
  }

  dispose(): void {
    this.clear();
    for (const h of this.hs) h?.dispose();
    this.hs.length = 0;
  }
}
