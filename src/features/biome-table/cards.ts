import * as THREE from 'three';
import { len2 } from '../../core/math';
import type { GameContext } from '../../game/contracts';
import { ROOM, rugRaiseIn } from '../../terrain/gen/roomsets';
import { Furniture, GS, type SetRec } from './furniture';

/**
 * B21 · the house of cards (1 room set in 4: 5 stories, 40 cards, ~690 m) comes down in a ~20 s collapse: the bottom
 * story slides out first, every card above loses its footing a beat later; each card leans further and slides, then
 * flutters down like paper (a slow sway, a falling-leaf spin, terminal speed ~40–60 m/s at this scale), turning flat
 * as it goes, and settles on the floor in a fan away from the blow (later cards land on earlier ones). Scripted:
 * position + rotation per card per frame for the cards in the air only.
 */

export interface CardShow {
  /** A card started to go (whoosh) / landed. */
  go(at: THREE.Vector3): void;
  landed(at: THREE.Vector3, first: boolean): void;
  done(r: SetRec): void;
}

interface Card {
  i: number;
  t0: number;
  /** 0 waiting · 1 sliding · 2 falling · 3 down. */
  ph: number;
  p0: THREE.Vector3;
  q0: THREE.Quaternion;
  p: THREE.Vector3;
  q: THREE.Quaternion;
  /** Landing point (set frame, y ABSOLUTE) and its flat orientation. */
  land: THREE.Vector3;
  qEnd: THREE.Quaternion;
  vy: number;
  sway: number;
  swayF: number;
  spin: number;
  t: number;
}

interface Collapse {
  r: SetRec;
  cards: Card[];
  t: number;
  left: number;
  landed: number;
}

const _m = new THREE.Matrix4();
const _s = new THREE.Vector3(1, 1, 1);
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _v = new THREE.Vector3();

export class CardHouse {
  readonly runs: Collapse[] = [];
  show: CardShow | null = null;
  readonly stats = { collapses: 0 };

  constructor(
    private ctx: GameContext,
    private F: Furniture,
  ) {}

  /** Collapse the set's card house, the blow coming from ABSOLUTE (fx, fz) (NaN = a random side). */
  collapse(r: SetRec, fx = NaN, fz = NaN): boolean {
    const s = r.set;
    if (s.cards < 0) return false;
    const gi = s.cards;
    const g = r.groups[gi];
    if (g.state !== GS.standing) return false;
    const G = s.groups[gi];
    g.state = GS.falling;
    this.F.dropCols(g);
    g.colsState = GS.falling;
    if (g.handle) {
      try {
        g.handle.unregister();
      } catch {
        /* D01 gone */
      }
      g.handle = null;
    }
    // the cards fall away from the blow
    let ax = Number.isFinite(fx) ? G.x - fx : Math.random() - 0.5;
    let az = Number.isFinite(fz) ? G.z - fz : Math.random() - 0.5;
    const l = Math.max(1e-6, len2(ax, az));
    ax /= l;
    az /= l;
    const storyH = ROOM.card.h * Math.cos(ROOM.card.lean) + ROOM.card.t;
    const cards: Card[] = [];
    for (let k = 0; k < G.n; k++) {
      const i = G.i0 + k;
      const it = r.items[i];
      if (it.hidden) continue;
      const si = s.items[i];
      const M = it.cur ?? it.rest;
      const p0 = new THREE.Vector3();
      const q0 = new THREE.Quaternion();
      M.decompose(p0, q0, _v);
      const story = Math.max(0, Math.round((si.y - G.y) / storyH));
      // the landing: a fan away from the blow, up to 520 m out, later (higher) cards further and on top
      const ang = Math.atan2(ax, az) + (Math.random() - 0.5) * 2.2;
      const dist = 120 + Math.random() * 300 + story * 40;
      const lx = G.x - s.ax + Math.sin(ang) * dist;
      const lz = G.z - s.az + Math.cos(ang) * dist;
      const ly = ROOM.floor + rugRaiseIn(s, s.ax + lx, s.az + lz) + 1 + (k % 5) * 2.1;
      _e.set(Math.PI / 2 * (Math.random() < 0.5 ? 1 : -1), Math.random() * Math.PI * 2, 0, 'YXZ');
      const qEnd = new THREE.Quaternion().setFromEuler(_e);
      cards.push({
        i,
        t0: story * 0.75 + Math.random() * 1.6,
        ph: 0,
        p0,
        q0,
        p: p0.clone(),
        q: q0.clone(),
        land: new THREE.Vector3(lx, ly, lz),
        qEnd,
        vy: 0,
        sway: 25 + Math.random() * 45,
        swayF: 0.5 + Math.random() * 0.6,
        spin: (Math.random() - 0.5) * 1.4,
        t: 0,
      });
    }
    this.runs.push({ r, cards, t: 0, left: cards.length, landed: 0 });
    this.F.wreckedKeys.add(s.key);
    this.stats.collapses++;
    return true;
  }

  update(dt: number): void {
    if (dt <= 0) return;
    for (let k = this.runs.length - 1; k >= 0; k--) {
      const c = this.runs[k];
      c.t += dt;
      const r = c.r;
      const s = r.set;
      const o = this.ctx.origin.offset;
      for (const cd of c.cards) {
        if (cd.ph === 3 || c.t < cd.t0) continue;
        const it = r.items[cd.i];
        if (cd.ph === 0) {
          cd.ph = 1;
          cd.t = 0;
          _v.set(s.ax + cd.p.x - o.x, cd.p.y, s.az + cd.p.z - o.z);
          this.show?.go(_v);
        }
        cd.t += dt;
        if (cd.ph === 1) {
          // slide + lean for ~0.9 s
          const u = Math.min(1, cd.t / 0.9);
          cd.p.lerpVectors(cd.p0, _v.set(cd.p0.x + (cd.land.x - cd.p0.x) * 0.06, cd.p0.y - 6 * u, cd.p0.z + (cd.land.z - cd.p0.z) * 0.06), u * u);
          cd.q.slerpQuaternions(cd.q0, cd.qEnd, u * 0.18);
          if (u >= 1) {
            cd.ph = 2;
            cd.t = 0;
          }
        } else {
          // flutter down: terminal ~(40–60) m/s reached in ~1.5 s, a sway, a spin, turning flat
          const vt = 42 + (cd.i % 7) * 3;
          cd.vy = Math.min(vt, cd.vy + 26 * dt);
          const y = cd.p.y - cd.vy * dt;
          const h0 = cd.p0.y - cd.land.y;
          const f = Math.max(0, Math.min(1, 1 - (y - cd.land.y) / Math.max(1, h0)));
          const sx = Math.sin(cd.t * cd.swayF * Math.PI * 2) * cd.sway * (1 - f);
          const bx = cd.p0.x + (cd.land.x - cd.p0.x) * Math.min(1, f * 1.15);
          const bz = cd.p0.z + (cd.land.z - cd.p0.z) * Math.min(1, f * 1.15);
          // sway across the travel direction
          const tx = cd.land.x - cd.p0.x;
          const tz = cd.land.z - cd.p0.z;
          const tl = Math.max(1, len2(tx, tz));
          cd.p.set(bx - (tz / tl) * sx, y, bz + (tx / tl) * sx);
          cd.q.slerpQuaternions(cd.q0, cd.qEnd, Math.min(1, 0.18 + f * 0.9));
          _q.setFromAxisAngle(_v.set(0, 1, 0), cd.spin * cd.t * (1 - f));
          cd.q.premultiply(_q);
          if (y <= cd.land.y) {
            cd.p.copy(cd.land);
            cd.q.copy(cd.qEnd);
            cd.ph = 3;
            c.left--;
            _v.set(s.ax + cd.p.x - o.x, cd.p.y, s.az + cd.p.z - o.z);
            this.show?.landed(_v, c.landed++ === 0);
          }
        }
        if (!it.cur) it.cur = new THREE.Matrix4();
        it.cur.compose(cd.p, cd.q, _s);
        this.F.writeMatrix(r, it);
      }
      if (c.left <= 0) {
        this.runs.splice(k, 1);
        const g = r.groups[s.cards];
        g.state = GS.down;
        g.colsState = GS.down; // flat cards: no colliders
        this.show?.done(r);
      }
    }
  }

  clear(): void {
    this.runs.length = 0;
  }
}

void _m;
