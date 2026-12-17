import * as THREE from 'three';
import type { StructureHandle } from '../../collapse/types';
import { Egg } from '../egg';
import { CARI } from '../gen';
import { COL, LIGHTHOUSE_H, lighthousePieces, paintCarDetails } from '../models';
import { Painter, type PartGeo } from '../paint';

const SEGS = 4;
const DECK = 12;
const _c = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const ID = new THREE.Quaternion();

/**
 * O03 · Car Island: the island itself is the car (terrain: a 2.4 km car outline, 12 m deck, roof plateau, windshield
 * lagoons, round wheel lagoons). Here: the two lighthouses that are its headlights (D03 columns: they topple), the
 * red taillights, the number plate and the grille. The headlights sweep (pulsing glow); `eggs hit car` fells both.
 */
export class CarEgg extends Egg {
  private hs: StructureHandle[] = [];
  private centers: THREE.Vector3[] = [];
  private t = 0;

  *build(): Generator<void, void, void> {
    const segH = LIGHTHOUSE_H / SEGS;
    const parts: PartGeo[] = [];
    // part 0: taillights / plate / grille (static)
    const st = new Painter();
    const sg = new Painter();
    paintCarDetails(st, sg, false);
    parts.push({ matte: st.build(), glow: sg.build() });
    // parts 1..8: lighthouse sections (segment frame: upright, centred)
    for (let L = 0; L < 2; L++) {
      const ms = Array.from({ length: SEGS }, () => new Painter());
      const gs = Array.from({ length: SEGS }, () => new Painter());
      for (const piece of lighthousePieces()) {
        const i = Math.max(0, Math.min(SEGS - 1, Math.floor(piece.y / segH)));
        piece.paint(ms[i], gs[i]);
      }
      for (let i = 0; i < SEGS; i++) {
        const cy = (i + 0.5) * segH;
        const mg = ms[i].build();
        const gg = gs[i].build();
        mg?.translate(0, -cy, 0);
        gg?.translate(0, -cy, 0);
        parts.push({ matte: mg, glow: gg });
      }
    }
    yield;
    this.makeBatch(parts);
    for (let i = 0; i < parts.length; i++) this.batch!.setGlow(i, 1, 1, 1);
    yield;
    const col = this.ctx.collapse;
    for (let L = 0; L < 2; L++) {
      const x = (L === 0 ? -1 : 1) * CARI.lightX;
      const cols: number[][] = [];
      for (let i = 0; i < SEGS; i++) {
        const cy = DECK + (i + 0.5) * segH;
        const c = this.toLocal(x, cy, CARI.lightZ, new THREE.Vector3());
        this.centers.push(c);
        this.setPartWorld(1 + L * SEGS + i, c, ID);
        cols.push([this.fixedBox(x, cy, CARI.lightZ, 8, segH / 2, 8, 'concrete').handle]);
      }
      if (!col) continue;
      const base = L * SEGS;
      this.hs.push(
        col.column({
          base: this.toLocal(x, DECK, CARI.lightZ, new THREE.Vector3()),
          height: LIGHTHOUSE_H,
          radius: 9,
          topRadius: 6,
          segments: SEGS,
          material: 'concrete',
          massPerM: 4e4,
          name: 'Car Island headlight',
          kind: 'tower',
          color: COL.white,
          colliders: cols,
          write: (i, m) => this.write(base + i, m),
          onFall: () => {
            this.wrecked = true;
          },
        }),
      );
      yield;
    }
  }

  private write(k: number, m: THREE.Matrix4 | null): void {
    const b = this.batch;
    if (!b || k >= 2 * SEGS) return;
    if (!m) {
      b.setVisible(1 + k, false);
      return;
    }
    b.setVisible(1 + k, true);
    m.decompose(_p, _q, _s);
    _c.copy(_p).sub(b.root);
    _m.compose(_c, _q, _s.set(1, 1, 1));
    b.setMatrix(1 + k, _m);
  }

  override update(dt: number): void {
    const b = this.batch;
    if (!b) return;
    this.t += dt;
    // headlights: a slow lighthouse sweep (alternating), taillights steady
    if (this.host.tier > 0) {
      for (let L = 0; L < 2; L++) {
        const k = 1.2 + 1.6 * Math.max(0, Math.sin(this.t * 1.3 + L * Math.PI));
        const part = 1 + L * SEGS + SEGS - 1;
        const alive = this.hs[L] ? this.hs[L].alive(SEGS - 1) : true;
        const f = alive ? k : 0.15;
        b.setGlow(part, f, f, f * 0.9);
      }
    }
    for (const h of this.hs) if (h.broken) this.wrecked = true;
  }

  hit(): string {
    if (!this.hs.length) return 'error: D03 (ctx.collapse) is not running';
    for (const h of this.hs) h.breakSegment(0);
    return 'both headlights topple into the sea';
  }

  reset(): void {
    for (const h of this.hs) h.restore();
    for (let k = 0; k < this.centers.length; k++) {
      this.batch?.setVisible(1 + k, true);
      this.setPartWorld(1 + k, this.centers[k], ID);
    }
    this.wrecked = false;
  }

  override detail(): string {
    let up = 0;
    for (const h of this.hs) if (!h.broken) up++;
    return `${up}/2 headlights standing`;
  }

  override onShift(dx: number, dz: number): void {
    super.onShift(dx, dz);
    for (const c of this.centers) {
      c.x -= dx;
      c.z -= dz;
    }
  }

  aim(out: THREE.Vector3): THREE.Vector3 {
    return out.set(0, DECK + CARI.roofH + 20, CARI.roofZ);
  }

  override dispose(): void {
    for (const h of this.hs) h.unregister();
    this.hs.length = 0;
    super.dispose();
  }
}
