import * as THREE from 'three';
import type { StructureHandle } from '../../collapse/types';
import { Egg } from '../egg';
import { COL, paintPyramidSection, PYR, PYR_SECTIONS, pyrStep } from '../models';
import { Painter, type PartGeo } from '../paint';

const _c = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const STONE_DENSITY = 1900;

/**
 * O03 · Pyramid Island: a stepped 400 m pyramid (10 steps, 22 m each) with a gold capstone, five stacked sections
 * registered with D03 (`ctx.collapse.register`, staged failure 0.6–3.5 s): break a section (missiles, a crash, a
 * bomb: D03's own D01 destructible) and everything above it crumbles in stages; the gold cap tumbles off last.
 */
export class PyramidEgg extends Egg {
  private h: StructureHandle | null = null;
  private centers: THREE.Vector3[] = [];

  *build(): Generator<void, void, void> {
    const per = PYR.steps / PYR_SECTIONS;
    const parts: PartGeo[] = [];
    // section boxes (egg frame) → centres
    const boxes: { cy: number; hy: number; hw: number }[] = [];
    for (let s = 0; s < PYR_SECTIONS; s++) {
      const a = pyrStep(s * per);
      const b = pyrStep((s + 1) * per - 1);
      const top = s === PYR_SECTIONS - 1 ? b.y1 + PYR.capH : b.y1;
      boxes.push({ cy: (a.y0 + top) / 2, hy: (top - a.y0) / 2, hw: a.hw });
    }
    for (let s = 0; s < PYR_SECTIONS; s++) {
      const matte = new Painter();
      const gold = new Painter();
      paintPyramidSection(matte, gold, s, false);
      // segment frame: origin = the section centre, axes = the egg frame
      const mg = matte.build();
      const gg = gold.build();
      mg?.translate(0, -boxes[s].cy, 0);
      gg?.translate(0, -boxes[s].cy, 0);
      parts.push({ matte: mg, gold: gg });
      if (s % 2 === 1) yield;
    }
    this.makeBatch(parts);
    yield;
    // rest poses + one fixed box collider per step (two per section) handed to D03
    const segs = [];
    for (let s = 0; s < PYR_SECTIONS; s++) {
      const B = boxes[s];
      const c = this.toLocal(0, B.cy, 0, new THREE.Vector3());
      this.centers.push(c.clone());
      this.setPartWorld(s, c, this.rot);
      const cols: number[] = [];
      for (let k = s * per; k < (s + 1) * per; k++) {
        const st = pyrStep(k);
        cols.push(this.fixedBox(0, (st.y0 + st.y1) / 2, 0, st.hw, (st.y1 - st.y0) / 2, st.hw, 'rock').handle);
      }
      const vol = 4 * B.hw * B.hw * 2 * B.hy * 0.8;
      segs.push({
        center: c,
        half: new THREE.Vector3(B.hw, B.hy, B.hw),
        quat: this.rot.clone(),
        mass: vol * STONE_DENSITY,
        hp: 2600 + (PYR_SECTIONS - s) * 600,
        material: 'stone' as const,
        colliders: cols,
        write: (i: number, m: THREE.Matrix4 | null) => this.write(i, m),
      });
    }
    yield;
    const col = this.ctx.collapse;
    if (col) {
      const links = [{ a: -1, b: 0, strength: 1 }];
      for (let s = 1; s < PYR_SECTIONS; s++) links.push({ a: s - 1, b: s, strength: 1 });
      this.h = col.register({
        name: 'Pyramid Island',
        kind: 'wonder',
        segments: segs,
        links,
        stageDelay: [0.6, 3.5],
        mode: 'kinematic',
        color: COL.sand,
        debrisLook: 'stone',
        onFall: () => {
          this.wrecked = true;
        },
      });
    }
  }

  private write(i: number, m: THREE.Matrix4 | null): void {
    const b = this.batch;
    if (!b) return;
    if (!m) {
      b.setVisible(i, false);
      return;
    }
    b.setVisible(i, true);
    m.decompose(_p, _q, _s);
    _c.copy(_p).sub(b.root);
    _m.compose(_c, _q, _s.set(1, 1, 1));
    b.setMatrix(i, _m);
  }

  override update(): void {
    if (this.h?.broken) this.wrecked = true;
  }

  hit(): string {
    if (!this.h) return 'error: D03 (ctx.collapse) is not running';
    this.h.breakSegment(1);
    return 'the second tier gives way: everything above it crumbles';
  }

  reset(): void {
    this.h?.restore();
    for (let s = 0; s < this.centers.length; s++) {
      this.batch?.setVisible(s, true);
      this.setPartWorld(s, this.centers[s], this.rot);
    }
    this.wrecked = false;
  }

  override detail(): string {
    if (!this.h) return '';
    let alive = 0;
    for (let s = 0; s < PYR_SECTIONS; s++) if (this.h.alive(s)) alive++;
    return `${alive}/${PYR_SECTIONS} tiers standing`;
  }

  override onShift(dx: number, dz: number): void {
    super.onShift(dx, dz);
    for (const c of this.centers) {
      c.x -= dx;
      c.z -= dz;
    }
  }

  aim(out: THREE.Vector3): THREE.Vector3 {
    return out.set(0, 140, 0);
  }

  override dispose(): void {
    this.h?.unregister();
    this.h = null;
    super.dispose();
  }
}
