import * as THREE from 'three';
import type { SlabInfo } from './models/monoliths';
import { ST_INTACT, type Sec, type Wonder } from './Wonder';

/**
 * S01 · Kind-specific collapse behaviour on top of Wonder's generic engine (installed once a wonder is built):
 *  - monoliths: a toppling slab knocks over the slabs in its path (dominoes along the rows).
 * TODO(D03): these become D03 `links` / `chain()` once ctx.collapse lands.
 */
export function installPlan(w: Wonder): void {
  if (w.kind === 'monoliths') dominoes(w);
}

const _v = new THREE.Vector3();

function dominoes(w: Wonder): void {
  const slabs = (w.model as typeof w.model & { slabs?: SlabInfo[] }).slabs;
  if (!slabs) return;
  const slabOf = new Map<number, SlabInfo>();
  for (const s of slabs) for (const i of s.secs) slabOf.set(i, s);
  w.kindTopple = (comp: Sec[], dir: THREE.Vector3, pivot: THREE.Vector3) => {
    const me = slabOf.get(comp[0].i);
    if (!me) return;
    let reach = 0;
    for (const s of comp) reach = Math.max(reach, s.p.y - pivot.y + s.size * 0.5);
    for (const o of slabs) {
      if (o === me) continue;
      const base = w.secs[o.secs[0]];
      if (!base || base.st !== ST_INTACT) continue;
      _v.set(o.x - pivot.x, 0, o.z - pivot.z);
      const along = _v.dot(dir);
      if (along <= 0 || along > reach + o.t) continue;
      const lateral = Math.abs(_v.x * dir.z - _v.z * dir.x);
      if (lateral > me.w * 0.5 + o.w * 0.45) continue;
      // the falling slab sweeps down onto it: later the farther it stands
      const delay = 1.2 + 3.6 * Math.sqrt(along / Math.max(1, reach));
      const d = dir.clone();
      w.after(delay, () => {
        if (base.st !== ST_INTACT) return;
        const group = o.secs.map((i) => w.secs[i]).filter((s) => s.st === ST_INTACT);
        if (!group.length) return;
        const top = group[group.length - 1];
        w.center(top, _v).add(w.mesh!.position);
        w.hostSpill(_v, 80 + o.w * 0.3);
        w.hostSfx('crack', _v, o.h);
        w.toppleGroup(group, null, d);
      });
    }
  };
}
