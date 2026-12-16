import * as THREE from 'three';
import type { DamageHit } from '../damage/types';
import { RIBBON_FOOT } from './models/tether';
import type { SlabInfo } from './models/monoliths';
import { TETHER } from './gen';
import { ST_INTACT, type Sec, type Wonder } from './Wonder';

/**
 * S01 · Kind-specific collapse behaviour on top of Wonder's generic engine (installed once a wonder is built):
 *  - monoliths: a toppling slab knocks over the slabs in its path (dominoes along the rows);
 *  - tether: climbers ride the ribbon; a cut sends the top whipping up into the sky and drops the rest in coils
 *    across ~10 km, from the top down;
 *  - ring wall: a breached arc cracks its neighbours, the breach widens;
 *  - Sentinel awakening: hit a head and its eyes flare, it turns to look at you, cracks at the neck, and the hood
 *    falls and rolls downhill like a boulder, flattening the forest.
 * D03 (`ctx.collapse`) landed; these timelines stay ours (ASK-T6-mxq0t8zz: they are kind-specific, and D03's rigid
 * blocks would land a 36 km ribbon or a rolling hood as one piece). D03's staged rule runs in Wonder.stageGroup.
 */
export function installPlan(w: Wonder): void {
  if (w.kind === 'monoliths') dominoes(w);
  else if (w.kind === 'tether') tether(w);
  else if (w.kind === 'ringwall') ringwall(w);
  else if (w.kind === 'sentinel') sentinel(w);
}

const UP = new THREE.Vector3(0, 1, 0);
const _v = new THREE.Vector3();
const _d = new THREE.Vector3();

/** Horizontal unit direction of a hit (or seeded). */
function hitDir(hit: DamageHit | null, out: THREE.Vector3): THREE.Vector3 {
  out.set(hit ? hit.dir.x : Math.random() - 0.5, 0, hit ? hit.dir.z : Math.random() - 0.5);
  if (out.lengthSq() < 1e-6) out.set(1, 0, 0);
  return out.normalize();
}

// ─────────────────────────────── monoliths ───────────────────────────────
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

// ─────────────────────────────── tether ───────────────────────────────
function tether(w: Wonder): void {
  const n = TETHER.segments;
  const segs = w.secs.slice(1, n + 1);
  const pods = w.secs.filter((s) => s.spec.role === 'pod');
  let t = 0;
  const foot = RIBBON_FOOT;
  /** Top of the ribbon still standing from the station up (mesh frame y). */
  const standingTop = () => {
    if (w.secs[0].st !== ST_INTACT) return foot;
    let top = foot;
    for (const s of segs) {
      if (s.st !== ST_INTACT) break;
      top = s.spec.pos.y + TETHER.segLen / 2;
    }
    return top;
  };
  let topCache = standingTop();
  let topT = 0;
  w.kindUpdate = (dt) => {
    t += dt;
    topT -= dt;
    if (topT <= 0) {
      topT = 0.5;
      topCache = standingTop();
    }
    const span = topCache - foot - 80;
    for (let k = 0; k < pods.length; k++) {
      const p = pods[k];
      if (p.st !== ST_INTACT || !w.mesh) continue;
      if (span < 300) {
        // nothing left to cling to
        w.detach(p, (Math.random() - 0.5) * 20, 0, (Math.random() - 0.5) * 20, Math.random() * 0.3, 0, Math.random() * 0.3);
        continue;
      }
      // ping-pong along the standing ribbon at 40 m/s, two going up while two come down
      const u = (t * 40 + k * span * 0.5) % (2 * span);
      const y = foot + 40 + (u < span ? u : 2 * span - u);
      p.p.set(p.spec.pos.x, y, p.spec.pos.z);
      w.writeMatrix(p);
    }
  };
  w.kindBreak = (s, hit) => {
    if (s.spec.role === 'pod') return true;
    const k = s.i; // 0 = station, 1..n segments
    hitDir(hit, _d);
    const fall = _d.clone();
    const perp = new THREE.Vector3(-fall.z, 0, fall.x);
    const axis = new THREE.Vector3().crossVectors(UP, fall).normalize();
    // above the cut: the counterweight pulls everything up and away
    for (let j = k + 1; j <= n; j++) {
      const sg = w.secs[j];
      if (sg.st !== ST_INTACT) continue;
      const h = sg.p.y;
      w.detach(sg, fall.x * 25 + perp.x * Math.sin(j) * 8, 40 + h * 0.004, fall.z * 25 + perp.z * Math.sin(j) * 8, (Math.random() - 0.5) * 0.04, 0, (Math.random() - 0.5) * 0.04);
      sg.gScale = -0.5 - (0.9 * (j - k)) / n;
    }
    // below the cut: the ribbon falls from the top down, in coils across the land
    const gEff = 9.81 * 0.85;
    for (let j = k - 1; j >= 1; j--) {
      const sg = w.secs[j];
      if (sg.st !== ST_INTACT) continue;
      const h = Math.max(50, sg.p.y);
      const T = Math.sqrt((2 * h) / gEff);
      const vh = h / 24;
      const coil = Math.sin((h / 2300) * Math.PI * 2) * (h / 95);
      const delay = (k - 1 - j) * 0.16;
      const spin = (Math.PI / 2) / Math.max(4, T);
      w.after(delay, () => {
        if (sg.st !== ST_INTACT) return;
        w.detach(sg, fall.x * vh + perp.x * coil, 0, fall.z * vh + perp.z * coil, axis.x * spin, 0, axis.z * spin);
      });
    }
    // climbers ride their part of the ribbon away
    for (const p of pods) {
      if (p.st !== ST_INTACT) continue;
      const above = p.p.y > s.p.y;
      if (above) {
        w.detach(p, fall.x * 25, 50, fall.z * 25, 0.05, 0, 0.05);
        p.gScale = -0.8;
      } else w.after(0.5, () => p.st === ST_INTACT && w.detach(p, fall.x * 30 + (Math.random() - 0.5) * 20, 5, fall.z * 30, Math.random() * 0.3, 0, Math.random() * 0.3));
    }
    if (w.mesh) {
      w.center(s, _v).add(w.mesh.position);
      w.hostSpill(_v, 60);
      w.hostSfx('crack', _v, 900);
    }
    w.ctx.features.chaos?.news?.(k === 0 ? `${w.site.name} is torn from its anchor and whips into space` : `${w.site.name} has snapped ${(s.p.y / 1000).toFixed(1)} km up`, 'BREAKING');
    return true;
  };
}

// ─────────────────────────────── ring wall ───────────────────────────────
function ringwall(w: Wonder): void {
  const N = w.secs.length;
  /** Arc k (stepping `step` = ±1 away from the breach) may crack and fall; the chance fades along the wall. */
  const crack = (k: number, step: number, chance: number, hit: DamageHit | null, delay: number) => {
    if (chance < 0.12) return;
    const s = w.secs[((k % N) + N) % N];
    if (s.st !== ST_INTACT || Math.random() > chance) return;
    w.after(delay, () => {
      if (s.st !== ST_INTACT || !w.mesh) return;
      // falls away from the blow: outward when hit from inside the ring, inward when hit from outside
      w.center(s, _v);
      const out = _d.set(_v.x, 0, _v.z).normalize();
      const wallR = (w.mesh.position.x + _v.x) * out.x + (w.mesh.position.z + _v.z) * out.z;
      const fromInside = hit ? hit.input.position.x * out.x + hit.input.position.z * out.z < wallR : Math.random() < 0.5;
      const dir = out.clone().multiplyScalar(fromInside ? 1 : -1);
      _v.add(w.mesh.position);
      w.hostSpill(_v, 120);
      w.hostSfx('crack', _v, 600);
      w.toppleGroup([s], null, dir);
      crack(k + step, step, chance * 0.6, hit, 1.6 + Math.random() * 1.8);
    });
  };
  w.kindBreak = (s, hit) => {
    crack(s.i - 1, -1, 0.6, hit, 1.4 + Math.random() * 1.2);
    crack(s.i + 1, 1, 0.6, hit, 1.8 + Math.random() * 1.2);
    return true;
  };
}

// ─────────────────────────────── Sentinel awakening ───────────────────────────────
function sentinel(w: Wonder): void {
  const statues = new Map<number, { head: Sec; eyes: Sec | null; neck: Sec | null; awake: boolean }>();
  for (const s of w.secs) {
    const g = s.spec.group ?? 0;
    let st = statues.get(g);
    if (!st) {
      st = { head: s, eyes: null, neck: null, awake: false };
      statues.set(g, st);
    }
    if (s.spec.role === 'head') st.head = s;
    if (s.spec.role === 'eyes') st.eyes = s;
    if (s.spec.role === 'neck') st.neck = s;
  }
  for (const st of statues.values()) {
    if (st.eyes) w.attach(st.eyes, st.head);
    st.head.rollR = Math.max(60, Math.max(st.head.spec.half.x, st.head.spec.half.z) * 1.05);
  }
  const glow = (e: Sec | null, v: number) => {
    if (!e) return;
    e.glow = v;
    w.writeColor(e);
  };
  w.kindRestore = () => {
    for (const st of statues.values()) {
      st.awake = false;
      glow(st.eyes, 0);
    }
  };
  w.kindHit = (s, hit) => {
    if (s.spec.role !== 'head' || hit.amount < 25) return;
    const st = statues.get(s.spec.group ?? 0);
    if (!st || st.awake || st.head.st !== ST_INTACT || !w.mesh) return;
    st.awake = true;
    const { ctx } = w;
    // 1 · the eyes flare
    for (let i = 1; i <= 6; i++) w.after(i * 0.15, () => glow(st.eyes, (3.4 * i) / 6));
    ctx.features.chaos?.news?.(`${w.site.name}: a Sentinel opens its eyes`, 'HEADS UP');
    // 2 · it turns to look at whoever hit it
    const me = ctx.control?.active?.focus ?? ctx.engine.camera.position;
    const head = st.head;
    w.center(head, _v).add(w.mesh.position);
    const dx = me.x - _v.x, dz = me.z - _v.z;
    const fwd = new THREE.Vector3(0, 0, 1).applyQuaternion(head.q);
    let dYaw = Math.atan2(dx, dz) - Math.atan2(fwd.x, fwd.z);
    while (dYaw > Math.PI) dYaw -= Math.PI * 2;
    while (dYaw < -Math.PI) dYaw += Math.PI * 2;
    dYaw = THREE.MathUtils.clamp(dYaw, -0.75, 0.75);
    const qYaw = new THREE.Quaternion().setFromAxisAngle(UP, dYaw);
    const side = new THREE.Vector3(1, 0, 0).applyQuaternion(head.q).applyQuaternion(qYaw);
    const qTilt = new THREE.Quaternion().setFromAxisAngle(side, me.y < _v.y ? 0.16 : -0.08);
    const q1 = qTilt.multiply(qYaw);
    const pivot = w.center(head, new THREE.Vector3());
    pivot.y -= head.spec.half.y * head.scale.y * 0.85;
    w.hostSfx('groan', _v, 2400);
    w.turn([head], pivot, q1, 2.6, () => {
      // 3 · it cracks at the neck…
      if (!w.mesh) return;
      _v.copy(pivot).add(w.mesh.position);
      w.hostSfx('crack', _v, 1200);
      w.hostSpill(_v, 140);
      w.hostSpill(_v, 110);
      w.after(0.9, () => {
        if (!w.mesh) return;
        // 4 · …and the hood comes off, toward you, to roll downhill
        const f = new THREE.Vector3(dx, 0, dz).normalize();
        w.detach(head, f.x * 16, 6, f.z * 16, f.z * 0.12, 0, -f.x * 0.12);
        if (st.neck && st.neck.st === ST_INTACT) st.neck.scorch = 0.6;
      });
    });
  };
  w.kindBreak = (s) => {
    // a destroyed head falls and rolls (detach() already did it); the eyes ride along
    if (s.spec.role === 'head') return true;
    return false;
  };
}
