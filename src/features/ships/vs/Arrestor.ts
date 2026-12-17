import * as THREE from 'three';
import type { GameContext } from '../../../game/contracts';
import { sharedBasic } from '../../../core/materials';
import { warmMaterials } from '../../../core/warm';
import { DOMINION } from '../models/designs/supercarrier';
import type { ShipTypeId } from '../types';
import type { ShipRec } from '../Ships';

/**
 * SH05 slice B · the arrestor's deck geometry (design space: keel baseline y = 0, x port +, z bow +; root = design −
 * template.com) for every ship with wires, and the glideslope light ("meatball"). The trap itself (wire crossing →
 * trap / snap, bolter, rollout, ride, LSO autopilot) lives in mega/Carrier.ts, which reads these.
 */
export interface DeckGeo {
  type: ShipTypeId;
  /** flight deck top (design y) */
  deckY: number;
  /** angled-deck angle (rad, toward port) and its axis origin at the round-down (design x, z) */
  angle: number;
  ax0: number;
  az0: number;
  /** wire positions s along the axis (m), half span (m) */
  wires: number[];
  wireHalf: number;
  /** the deck's half size (design x / z) for rollouts; beyond + 3 m the plane goes over the edge */
  halfX: number;
  halfZ: number;
  /** the lens (meatball) on the port edge: s along the axis, offset to port (m) */
  lensS: number;
  lensOff: number;
}

export const DECK_GEO: Partial<Record<ShipTypeId, DeckGeo>> = {
  supercarrier: {
    type: 'supercarrier', deckY: DOMINION.deckY, angle: DOMINION.angle, ax0: DOMINION.axis.x, az0: DOMINION.axis.z,
    wires: [52, 64, 76, 88], wireHalf: 15, halfX: 44, halfZ: 205, lensS: 120, lensOff: 24,
  },
  // SH01 Bastion: 9° angled deck from (−2, −158), wires at s 40 / 52 / 64 / 76 (models/designs/carrier.ts markings)
  carrier: {
    type: 'carrier', deckY: 29, angle: (9 * Math.PI) / 180, ax0: -2, az0: -158,
    wires: [40, 52, 64, 76], wireHalf: 13, halfX: 37, halfZ: 158, lensS: 100, lensOff: 20,
  },
};

/** glide path (rad): 3.5° */
export const GLIDE = (3.5 * Math.PI) / 180;

/** design (x, z) of a point s along the angled axis, `off` to port */
export function axisPt(g: DeckGeo, s: number, off: number, out: { x: number; z: number }): { x: number; z: number } {
  const SA = Math.sin(g.angle);
  const CA = Math.cos(g.angle);
  out.x = g.ax0 + SA * s + CA * off;
  out.z = g.az0 + CA * s - SA * off;
  return out;
}

/** where the LSO aims the wheels: 20 m past the third wire (the hook catches wire 2–3) */
export const touchS = (g: DeckGeo): number => g.wires[Math.min(2, g.wires.length - 1)] + 20;

const N_DATUM = 10;
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _w = new THREE.Vector3();
const _s = new THREE.Vector3();
const _c = new THREE.Color();
const _a = { x: 0, z: 0 };
const ORANGE = new THREE.Color(0xffa21f).multiplyScalar(2.2);
const RED = new THREE.Color(0xff2a1a).multiplyScalar(2.4);
const GREEN = new THREE.Color(0x3dff6a).multiplyScalar(2);

/**
 * The Fresnel lens on the port edge: one orange ball (red when dangerously low) between two rows of green datum
 * lights. The ball sits ±1.6 m off the datum by your angle off the 3.5° glide path (full scale ±0.75°). ONE instanced
 * draw (11 glow spheres, basic material with instance colours, bloom does the glow), shown only for the deck you are
 * approaching (within 3 km, in front of you, below you).
 */
export class Meatball {
  private mesh: THREE.InstancedMesh | null = null;
  /** −1 low … +1 high (0 = on the ball), NaN = not shown */
  dev = NaN;

  constructor(private ctx: GameContext) {}

  init(): void {
    const geo = new THREE.SphereGeometry(0.55, 10, 8);
    const mat = sharedBasic({ color: 0xffffff, toneMapped: false, fog: false });
    const m = new THREE.InstancedMesh(geo, mat, N_DATUM + 1);
    m.name = 'ships:meatball';
    m.count = 0;
    m.visible = false;
    m.frustumCulled = false;
    m.userData.noOriginShift = true;
    m.userData.owner = 'ships';
    m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    for (let i = 0; i <= N_DATUM; i++) m.setColorAt(i, i === 0 ? ORANGE : GREEN);
    this.ctx.engine.scene.add(m);
    this.mesh = m;
    try {
      warmMaterials(this.ctx, [{ material: mat, instanced: 'color', geometry: geo }]);
    } catch {
      /* best effort */
    }
  }

  hide(): void {
    this.dev = NaN;
    const m = this.mesh;
    if (m && m.visible) {
      m.visible = false;
      m.count = 0;
    }
  }

  /**
   * Show the lens of `r` (rail ship with deck geometry g) for a plane at LOCAL `pos` whose wheels are `rest` above
   * its origin; `sAx` / `h` = the plane's s along the axis and its height over the deck (from the caller's frame math).
   */
  update(r: ShipRec, g: DeckGeo, sAx: number, h: number, rest: number): void {
    const m = this.mesh;
    const rail = r.rail;
    if (!m || !rail) return this.hide();
    const dist = touchS(g) - sAx;
    if (dist < 30 || dist > 3200 || h < -2) return this.hide();
    const ang = Math.atan2(h - rest - 0.5, dist);
    const dev = THREE.MathUtils.clamp((ang - GLIDE) / ((0.75 * Math.PI) / 180), -1.3, 1.3);
    this.dev = dev;
    const com = rail.tpl.com;
    axisPt(g, g.lensS, g.lensOff, _a);
    const SA = Math.sin(g.angle);
    const CA = Math.cos(g.angle);
    // apparent size grows with distance so the lens stays readable (≥ ~3 px at 3 km)
    const k = Math.max(1, Math.min(6, dist / 450));
    _s.set(k, k, k);
    _q.identity();
    const y0 = g.deckY - com.y + 1.8;
    for (let i = 0; i <= N_DATUM; i++) {
      let off = 0;
      let y = y0;
      if (i === 0) y = y0 + THREE.MathUtils.clamp(dev, -1.2, 1.2) * 1.6 * k;
      else {
        const j = i - 1;
        const side = j < N_DATUM / 2 ? -1 : 1;
        const n = j % (N_DATUM / 2);
        off = side * (2.2 + n * 1.3) * k;
      }
      // the datum row runs across the approach (the axis normal), the lens faces aft
      _p.set(_a.x + CA * off - com.x, y, _a.z - SA * off - com.z);
      rail.toWorld(_p, _w);
      _m.compose(_w, _q, _s);
      m.setMatrixAt(i, _m);
    }
    _c.copy(dev < -0.8 ? RED : ORANGE);
    m.setColorAt(0, _c);
    if (m.instanceColor) m.instanceColor.needsUpdate = true;
    m.count = N_DATUM + 1;
    m.visible = true;
    m.instanceMatrix.needsUpdate = true;
  }

  dispose(): void {
    const m = this.mesh;
    if (!m) return;
    m.removeFromParent();
    m.geometry.dispose();
    m.dispose();
    this.mesh = null;
  }
}
