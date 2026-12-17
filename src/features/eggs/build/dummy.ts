import * as THREE from 'three';
import type { StructureHandle } from '../../collapse/types';
import { Egg } from '../egg';
import { COL, DUMMY, dummyPieces, paintPlinth } from '../models';
import { Painter, type PartGeo } from '../paint';

const SEGS = 6;
const _c = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const ID = new THREE.Quaternion();

/**
 * O03 · Golden Dummy: a 220 m gold crash-test dummy saluting from a stone plinth. Six sections (D03
 * `ctx.collapse.column`: feet → head, kinematic fall, gold debris): shoot out the knees and it topples away from the
 * hit, the saluting arm going down with the chest. The gold is the shared metal material (metalness 0.9), the crash
 * target discs and visor are matte.
 */
export class DummyEgg extends Egg {
  private h: StructureHandle | null = null;
  private centers: THREE.Vector3[] = [];

  *build(): Generator<void, void, void> {
    const segH = DUMMY.height / SEGS;
    const golds = Array.from({ length: SEGS }, () => new Painter());
    const mattes = Array.from({ length: SEGS }, () => new Painter());
    for (const piece of dummyPieces(false)) {
      const i = Math.max(0, Math.min(SEGS - 1, Math.floor((piece.y - DUMMY.plinthH) / segH)));
      piece.paint(golds[i], mattes[i]);
    }
    yield;
    const plinth = new Painter();
    paintPlinth(plinth, false);
    // segment frames: upright, centred on the axis (D03 column: identity rotation) → geometry = egg frame rotated by
    // the yaw, minus the section centre
    const parts: PartGeo[] = [{ matte: plinth.build() }];
    const rotM = new THREE.Matrix4().makeRotationFromQuaternion(this.rot);
    for (let i = 0; i < SEGS; i++) {
      const cy = DUMMY.plinthH + (i + 0.5) * segH;
      const g = golds[i].build();
      const mt = mattes[i].build();
      for (const geo of [g, mt]) {
        if (!geo) continue;
        geo.translate(0, -cy, 0);
        geo.applyMatrix4(rotM);
      }
      parts.push({ gold: g, matte: mt });
    }
    yield;
    this.makeBatch(parts);
    // plinth collider (static), body colliders per section (D03 disables them while they fall)
    this.fixedBox(0, (3 + DUMMY.plinthH) / 2, 0, 52, (DUMMY.plinthH - 3) / 2, 40, 'concrete');
    const cols: number[][] = [];
    for (let i = 0; i < SEGS; i++) {
      const cy = DUMMY.plinthH + (i + 0.5) * segH;
      const c = this.toLocal(0, cy, 0, new THREE.Vector3());
      this.centers.push(c);
      this.setPartWorld(1 + i, c, ID);
      const hw = i === 4 ? 54 : i >= 3 ? 34 : 30;
      cols.push([this.fixedBox(0, cy, 0, hw, segH / 2, 17, 'metal').handle]);
    }
    yield;
    const col = this.ctx.collapse;
    if (col) {
      this.h = col.column({
        base: this.toLocal(0, DUMMY.plinthH, 0, new THREE.Vector3()),
        height: DUMMY.height,
        radius: 34,
        topRadius: 20,
        segments: SEGS,
        material: 'metal',
        massPerM: 9e4,
        name: 'Golden Dummy',
        kind: 'tower',
        mode: 'kinematic',
        color: COL.gold,
        colliders: cols,
        write: (i, m) => this.write(i, m),
        onFall: () => {
          this.wrecked = true;
        },
      });
    }
  }

  private write(i: number, m: THREE.Matrix4 | null): void {
    const b = this.batch;
    if (!b || i >= SEGS) return;
    if (!m) {
      b.setVisible(1 + i, false);
      return;
    }
    b.setVisible(1 + i, true);
    m.decompose(_p, _q, _s);
    _c.copy(_p).sub(b.root);
    _m.compose(_c, _q, _s.set(1, 1, 1));
    b.setMatrix(1 + i, _m);
  }

  override update(): void {
    if (this.h?.broken) this.wrecked = true;
  }

  hit(): string {
    if (!this.h) return 'error: D03 (ctx.collapse) is not running';
    this.h.breakSegment(1);
    return 'its knees buckle: the Golden Dummy goes down';
  }

  reset(): void {
    this.h?.restore();
    for (let i = 0; i < this.centers.length; i++) {
      this.batch?.setVisible(1 + i, true);
      this.setPartWorld(1 + i, this.centers[i], ID);
    }
    this.wrecked = false;
  }

  override detail(): string {
    if (!this.h) return '';
    let alive = 0;
    for (let i = 0; i < SEGS; i++) if (this.h.alive(i)) alive++;
    return alive === SEGS ? 'saluting' : `${alive}/${SEGS} sections standing`;
  }

  override onShift(dx: number, dz: number): void {
    super.onShift(dx, dz);
    for (const c of this.centers) {
      c.x -= dx;
      c.z -= dz;
    }
  }

  /** Chest. */
  aim(out: THREE.Vector3): THREE.Vector3 {
    return out.set(0, DUMMY.plinthH + 128, 0);
  }

  override dispose(): void {
    this.h?.unregister();
    this.h = null;
    super.dispose();
  }
}
