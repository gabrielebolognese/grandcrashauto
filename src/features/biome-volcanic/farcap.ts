import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import '../../terrain/api';
import type { FarModelHandle } from '../../terrain/giants/Giants';
import type { VolcanoRegistry } from './volcanoes';

/**
 * B09-b · VOLCANOES ON THE HORIZON. The W04 horizon ring samples the land every few km, so a 7 km cone 40 km away
 * melts into a soft hump and its summit is lost. Every registered (unblown) volcano 11.5–`REACH` km away is drawn as
 * a W04 far silhouette (`terrain.giants.registerFarModel`: the giants' far band program = horizon squash + haze,
 * one instanced draw per steepness bin): the concave cone, its rim and crater, the lava lake glowing in the pit and a
 * LAVA TONGUE spilling down from the breach (dark crust by day, a red-hot thread on the night skyline).
 * One reference shape per steepness bin (H/R 0.24 / 0.32 / 0.43 / 0.58); an instance takes the smallest bin at least as
 * steep as its cone and is scaled to its height, so the silhouette never pokes out of the real cone where the
 * terrain tiles still draw it (flanks also sit up to 12 % low, the pit deeper than the real one).
 */

const BINS = [0.24, 0.32, 0.43, 0.58];
const R_REF = 1000;
/** crater radius / cone radius of the reference (the hash sites span 0.033–0.1) */
const CR = 0.06;
const SEGS = 28;
/** half-width (rad) of the breach tongue */
const TONGUE = 0.045;
const MIN_D = 11500;

interface Inst {
  ax: number;
  ay: number;
  az: number;
  yaw: number;
  scale: number;
}

/** One reference cone (R 1000 m, H = k × 1000 m), breach at local +X, vertex colours + aGlow, ~600 tris. */
function capGeometry(k: number): THREE.BufferGeometry {
  const H = k * R_REF;
  const prof = (q: number) => H * Math.pow(Math.max(0, 1 - q), 1.4);
  const flank = [CR, 0.1, 0.16, 0.24, 0.34, 0.47, 0.63, 0.82, 1.0];
  const low = (q: number) => 1 - 0.12 * Math.min(1, Math.max(0, (q - 0.03) / 0.22));
  // angles: SEGS even + the two tongue edges
  const angs: number[] = [];
  for (let s = 0; s < SEGS; s++) angs.push((s / SEGS) * Math.PI * 2);
  angs.push(TONGUE, Math.PI * 2 - TONGUE);
  angs.sort((a, b) => a - b);
  const A = angs.length;
  const rimY = prof(CR) * low(CR) - 40;
  const floorY = rimY - 0.16 * H;
  // rows: 0 = floor edge, 1 = rim, 2.. = flank (from 0.1 out), last = skirt
  const rows: { r: number; y: (th: number) => number; kind: 'floor' | 'rim' | 'flank' | 'skirt'; q: number }[] = [];
  rows.push({ r: CR * 0.42 * R_REF, y: () => floorY, kind: 'floor', q: 0 });
  const breachDip = (th: number) => {
    const c = Math.cos(th);
    return c > 0 ? 0.035 * H * Math.pow(c, 8) : 0;
  };
  rows.push({ r: CR * R_REF, y: (th) => rimY - breachDip(th), kind: 'rim', q: CR });
  for (let i = 1; i < flank.length; i++) {
    const q = flank[i];
    rows.push({ r: q * R_REF, y: (th) => prof(q) * low(q) - (q < 0.2 ? breachDip(th) * (1 - q / 0.2) : 0), kind: 'flank', q });
  }
  rows.push({ r: 1.08 * R_REF, y: () => -0.025 * H, kind: 'skirt', q: 1.08 });
  const pos: number[] = [];
  const col: number[] = [];
  const glw: number[] = [];
  const colorOf = (kind: string, q: number, th: number, out: number[]): number => {
    // returns glow, writes rgb
    const tongue = Math.abs(Math.atan2(Math.sin(th), Math.cos(th))) < TONGUE * 0.5;
    if (kind === 'floor') {
      out[0] = 0.75;
      out[1] = 0.22;
      out[2] = 0.05;
      return 1.5;
    }
    if (tongue && q <= 0.47) {
      const f = 1 - q / 0.47;
      out[0] = 0.45 + 0.2 * f;
      out[1] = 0.12 + 0.05 * f;
      out[2] = 0.04;
      return 0.4 + 1.3 * f;
    }
    if (kind === 'rim') {
      out[0] = 0.42;
      out[1] = 0.36;
      out[2] = 0.2;
      return 0;
    }
    // basalt foot → rusty tephra near the summit
    const t = Math.min(1, Math.max(0, (0.5 - q) / 0.4));
    out[0] = 0.15 + 0.15 * t;
    out[1] = 0.135 + 0.06 * t;
    out[2] = 0.13 + 0.03 * t;
    return 0;
  };
  const rgb = [0, 0, 0];
  const vert = (row: number, a: number) => {
    const R = rows[row];
    const th = angs[a % A];
    const g = colorOf(R.kind, R.q, th, rgb);
    // breach at local +X: x = cos θ, z = −sin θ (rotation by −breach puts it on the site's bearing)
    pos.push(Math.cos(th) * R.r, R.y(th), -Math.sin(th) * R.r);
    col.push(rgb[0], rgb[1], rgb[2]);
    glw.push(g);
  };
  // crater floor fan (centre → floor edge), facing up
  for (let a = 0; a < A; a++) {
    pos.push(0, floorY, 0);
    col.push(0.85, 0.28, 0.06);
    glw.push(1.8);
    vert(0, a);
    vert(0, a + 1);
  }
  // rows: inner wall (floor → rim) and the flanks, outward-facing
  for (let r = 0; r + 1 < rows.length; r++) {
    for (let a = 0; a < A; a++) {
      vert(r, a);
      vert(r + 1, a);
      vert(r, a + 1);
      vert(r, a + 1);
      vert(r + 1, a);
      vert(r + 1, a + 1);
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  geo.setAttribute('aGlow', new THREE.Float32BufferAttribute(glw, 1));
  geo.computeVertexNormals();
  return geo;
}

export class FarCaps {
  private handles: (FarModelHandle | null)[] = BINS.map(() => null);
  private lists: Inst[][] = BINS.map(() => []);
  private t = 0;
  private lastX = NaN;
  private lastZ = NaN;
  private failed = false;
  drawn = 0;

  constructor(
    private readonly ctx: GameContext,
    private readonly registry: VolcanoRegistry,
  ) {}

  private reach(): number {
    const lvl = this.ctx.quality.level;
    return lvl === 'low' ? 45000 : lvl === 'medium' ? 70000 : 90000;
  }

  /** Every 2 s or after a 1 km move: the list of far volcanoes per bin. */
  update(dt: number, cx: number, cz: number, volcanicSomewhere: boolean): void {
    if (this.failed) return;
    this.t -= dt;
    const moved = !(Math.abs(cx - this.lastX) < 1000 && Math.abs(cz - this.lastZ) < 1000);
    if (this.t > 0 && !moved) return;
    this.t = 2;
    this.lastX = cx;
    this.lastZ = cz;
    for (const l of this.lists) l.length = 0;
    let n = 0;
    if (volcanicSomewhere) {
      const recs = this.registry.near(cx, cz, this.reach());
      for (const r of recs) {
        if (r.blown) continue;
        const dx = r.ax - cx;
        const dz = r.az - cz;
        if (dx * dx + dz * dz < MIN_D * MIN_D) continue;
        const e = this.registry.entry(r.id);
        if (!e) continue;
        const s = e.site;
        const H = s.H;
        const k = H / s.coneR;
        let b = BINS.findIndex((kb) => kb >= k);
        if (b < 0) b = BINS.length - 1;
        this.lists[b].push({ ax: s.ax, ay: s.baseY, az: s.az, yaw: -s.breach, scale: H / (BINS[b] * R_REF) });
        n++;
      }
    }
    this.drawn = n;
    const g = this.ctx.terrain?.giants;
    if (!g) return;
    for (let b = 0; b < BINS.length; b++) {
      const list = this.lists[b];
      let h = this.handles[b];
      if (!h) {
        if (!list.length) continue;
        try {
          const geo = capGeometry(BINS[b]);
          h = g.registerFarModel(`volcanoes.farCap${b}`, geo);
          geo.dispose();
          this.handles[b] = h;
        } catch (err) {
          console.warn('[volcanoes] far cap model failed', err);
          this.failed = true;
          return;
        }
      }
      h.set(list);
    }
  }

  /** A summit blew / the world was restored: rebuild the list now. */
  invalidate(): void {
    this.t = 0;
  }

  dispose(): void {
    for (const h of this.handles) h?.dispose();
    this.handles = BINS.map(() => null);
  }
}
