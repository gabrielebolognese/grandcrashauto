import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { reportError } from '../../core/debugOverlay';
import type { FxKit } from '../kit';
import * as W from '../WorldFx';
import { WFX } from './config';
import { WaterRings } from './WaterRings';
import { waterUnder } from './standing';
import type { WaterClass, WaterImpactOpts, WaterRingOpts } from './types';
import '../../world/env/api';

const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _e = new THREE.Vector3();

/** Class of a splash from its size S (m) and speed (m/s): the first class whose minimums are met. */
export function classify(size: number, speed: number): WaterClass {
  const C = WFX.classes;
  if (size >= C.cataclysm.minSize && speed >= C.cataclysm.minSpeed) return 'cataclysm';
  if (size >= C.huge.minSize && speed >= C.huge.minSpeed) return 'huge';
  if (size >= C.big.minSize && speed >= C.big.minSpeed) return 'big';
  return 'splash';
}

const RANK: Record<WaterClass, number> = { splash: 0, big: 1, huge: 2, cataclysm: 3 };

/** What the fx module gives the water impacts (Fx implements it). */
export interface WaterHost {
  readonly kit: FxKit;
  waterYAt(p: THREE.Vector3): number;
}

/**
 * F09 · the water side of `fx.splash` (owned by Fx): classifies every splash (size + speed, or forced), runs the
 * legacy plume and adds the class's layers — spray curtain (big / huge), column + dome (cataclysm), steam (hot), fish
 * (huge+, Medium / High), ring waves — and emits `waterImpact` (+ `bigMoment` for huge+), deduped per place and time.
 */
export class WaterImpacts {
  readonly rings: WaterRings;
  /** Stats for gca.json(). */
  total = 0;
  readonly byClass: Record<WaterClass, number> = { splash: 0, big: 0, huge: 0, cataclysm: 0 };
  /** The last impact (ABSOLUTE x / z; t = fx clock; t < 0 = none yet). Mutated in place. */
  readonly last = { cls: 'splash' as WaterClass, x: 0, z: 0, y: 0, t: -1, size: 0, source: '' };
  private evX = 0;
  private evZ = 0;
  private evT = -1e9;
  private evRank = -1;
  /** The spray coming down where the camera is: a local rain burst when it falls (fx clock, strength, seconds). */
  private rainAt = -1;
  private rainK = 0;
  private rainS = 0;

  constructor(private readonly ctx: GameContext, private readonly host: WaterHost, root: THREE.Object3D) {
    // FR-0026: rings live on their own body of water (its level ± 4 m: rivers fall, tides rise), never on the land around it
    this.rings = new WaterRings(root, (x, z, level) => {
      const w = waterUnder(ctx, x, z);
      return w === w && Math.abs(w - level) < 4;
    });
    root.add(this.rings.mesh);
    this.onQuality();
  }

  onQuality(): void {
    const q = this.ctx.quality;
    const R = WFX.rings;
    this.rings.max = Math.max(1, Math.min(8, q.isMobile ? R.mobile : R.slots[q.level] ?? 4));
  }

  private get level(): 'low' | 'medium' | 'high' {
    return (this.ctx.quality.level as 'low' | 'medium' | 'high') ?? 'medium';
  }

  /** The class's ring train (count, amplitude, width, speed, life from WFX.rings). */
  ringsFor(cls: WaterClass, x: number, z: number, y: number, k: number, r0: number): void {
    const row = WFX.rings[cls];
    const now = this.host.kit.time;
    const n = Math.max(1, Math.round(row[0]));
    let amp = row[1] * k;
    for (let i = 0; i < n; i++) {
      // a cataclysm's train comes faster (all five out within 2 s)
      const every = WFX.rings.every * (cls === 'cataclysm' ? 0.45 : 1);
      const o: WaterRingOpts = { x, z, waterY: y, amp, width: row[2], speed: row[3], life: row[4], r0, delay: i * every };
      if (!this.rings.add(o, now)) break;
      amp *= WFX.rings.decay;
    }
  }

  ring(o: WaterRingOpts): boolean {
    return this.rings.add(o, this.host.kit.time);
  }

  impact(o: WaterImpactOpts): WaterClass {
    const kit = this.host.kit;
    const vel = o.velocity;
    const speed = vel.length();
    const S = Math.max(0.3, o.size);
    const cls = o.cls ?? classify(S, speed);
    const y = o.waterY ?? this.host.waterYAt(o.position);
    const p = _p.set(o.position.x, y, o.position.z);
    const lvl = this.level;
    const mobile = this.ctx.quality.isMobile;
    this.total++;
    this.byClass[cls]++;
    const o0 = this.ctx.origin.offset;
    const L = this.last;
    L.cls = cls;
    L.x = p.x + o0.x;
    L.z = p.z + o0.z;
    L.y = y;
    L.t = kit.time;
    L.size = S;
    L.source = o.source ?? 'splash';

    // 1 · the legacy plume (height ~ speed², crown, mist, splash ring, foam): every class
    // a forced class with a slow velocity (the `splash` command, events) gets the class's speed
    if (o.cls && speed < 20) {
      const vs = cls === 'cataclysm' ? 90 : cls === 'huge' ? 70 : cls === 'big' ? 35 : 14;
      _v.set(vel.x, -vs, vel.z);
    } else _v.copy(vel);
    try {
      W.splash(kit, p, _v, cls === 'cataclysm' ? Math.min(S, 60) : S, y);
    } catch (err) {
      reportError('[waterfx] plume failed', err);
    }
    const sp = _v.length();
    // plume height the way W.splash computes it (curtain / dome scale from it)
    const sc = Math.min(2.5, Math.max(0.35, Math.sqrt(S / 4)));
    const plume = Math.min(90, Math.max(1.2, (sp * sp) / 70)) * sc;

    try {
      // 2 · the class layers
      if (cls === 'big' && lvl !== 'low') {
        W.curtain(kit, p, _v, WFX.curtain.bigArc * Math.min(1.6, S / 4), Math.min(25, plume * WFX.curtain.heightK), y, WFX.curtain.hangS * 0.6);
      } else if (cls === 'huge' && lvl !== 'low') {
        const H = Math.max(40, Math.min(90, plume * WFX.curtain.heightK));
        W.curtain(kit, p, _v, WFX.curtain.hugeArc * Math.min(1.8, Math.max(0.6, S / 16)), H, y, WFX.curtain.hangS);
      } else if (cls === 'cataclysm') {
        const C = WFX.cataclysm;
        const Hc = Math.min(C.columnMax, Math.max(C.columnMin, C.columnMin + (S - WFX.classes.cataclysm.minSize) * 7.5));
        const half = mobile ? 0.5 : 1;
        W.column(kit, p, Hc, Math.max(30, Hc * 0.12), y, 900 * half);
        if (lvl !== 'low') W.dome(kit, p, Hc * C.domeK, y, 700 * half, lvl === 'high');
        else W.waterWall(kit, p, _e.set(1, 0, 0), 0, Hc * 0.25, _v, Hc * 0.3, y);
        // F10: the steam column stands over the sea for minutes
        this.ctx.fx.plume?.({ position: p, kind: 'steam', height: Hc * 0.9, width: 300, life: 180, source: 'water.cataclysm' });
      }
      // 3 · steam: hot impactors (meteors, burning wrecks, fireballs touching the water)
      if (o.hot && cls !== 'splash') {
        const hs = cls === 'cataclysm' ? WFX.cataclysm.steamHeight : cls === 'huge' ? 120 : 30;
        W.steamColumn(kit, p, hs, hs * 0.3, y, cls === 'cataclysm' ? 140 : cls === 'huge' ? 60 : 20);
      }
      // 4 · fish (huge+): Medium half, Low none
      if ((cls === 'huge' || cls === 'cataclysm') && lvl !== 'low') {
        const r = cls === 'cataclysm' ? WFX.fish.cataclysm : WFX.fish.huge;
        const n = (r[0] + Math.random() * (r[1] - r[0])) * (lvl === 'high' && !mobile ? 1 : 0.5);
        W.fishBurst(kit, p, n, cls === 'cataclysm' ? 120 : 30, cls === 'cataclysm' ? 55 : 28, y, WFX.fish.landSplash);
      }
      // 5 · ring waves on the surface
      const r0 = cls === 'cataclysm' ? Math.min(120, S * 1.2) : cls === 'huge' ? S * 0.8 : S * 0.4;
      if (cls !== 'splash' || S >= 0.8) this.ringsFor(cls, p.x, p.z, y, cls === 'splash' ? Math.min(1, S / 2.5) : 1, r0);
    } catch (err) {
      reportError('[waterfx] impact layers failed', err);
    }

    // 6 · the curtain / dome comes down on the camera: a short local downpour when it falls
    if (cls === 'huge' || cls === 'cataclysm') {
      const cam = this.ctx.engine.camera.position;
      const d = Math.sqrt((cam.x - p.x) * (cam.x - p.x) + (cam.z - p.z) * (cam.z - p.z));
      const reach = cls === 'cataclysm' ? 700 : 150;
      if (d < reach && this.ctx.env.rainBurst) {
        const k = 1 - d / reach;
        this.rainAt = kit.time + (cls === 'cataclysm' ? 3.2 : WFX.curtain.hangS + 0.4);
        this.rainK = Math.max(this.rainK, 0.5 + 0.5 * k);
        this.rainS = Math.max(this.rainS, cls === 'cataclysm' ? 9 : 4);
      }
    }

    // 7 · tell everyone (class ≥ big), once per impact
    if (o.events !== false && cls !== 'splash') this.announce(cls, p, o, S, sp);
    return cls;
  }

  private announce(cls: WaterClass, p: THREE.Vector3, o: WaterImpactOpts, S: number, speed: number): void {
    const now = this.host.kit.time;
    const rank = RANK[cls];
    const dx = p.x - this.evX, dz = p.z - this.evZ;
    if (now - this.evT < WFX.dedupeS && dx * dx + dz * dz < WFX.dedupeM * WFX.dedupeM && rank <= this.evRank) return;
    this.evT = now;
    this.evX = p.x;
    this.evZ = p.z;
    this.evRank = rank;
    // energy: given, else ½ m v² with the mass a splash of size S stands for (O01: S = 0.35 ∛m)
    const m = Math.pow(S / 0.35, 3);
    const energy = o.energy ?? 0.5 * m * speed * speed;
    const ev = this.ctx.events;
    ev.emit('waterImpact', { position: p.clone(), energy, cls, source: o.source ?? 'splash' });
    if (rank >= 2 && o.moment !== false) {
      ev.emit('bigMoment', { position: p.clone(), score: cls === 'cataclysm' ? 1.4 : 1.0, kind: 'water', radius: cls === 'cataclysm' ? 400 : 60 });
    }
  }

  update(): void {
    const now = this.host.kit.time;
    this.rings.update(now);
    if (this.rainAt >= 0 && now >= this.rainAt) {
      this.rainAt = -1;
      try {
        this.ctx.env.rainBurst?.(Math.min(1, this.rainK), this.rainS);
      } catch (err) {
        reportError('[waterfx] rain burst failed', err);
      }
      this.rainK = this.rainS = 0;
    }
  }

  clear(): void {
    this.rings.clear();
    this.rainAt = -1;
    this.rainK = this.rainS = 0;
    this.evT = -1e9;
  }

  dispose(): void {
    this.rings.dispose();
  }
}
