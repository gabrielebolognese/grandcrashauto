import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { RoadSpec } from './Path';

/**
 * T2-N15 · Preset roads, seeded from your position and heading (ABSOLUTE). Each starts 25 m ahead of you on the
 * ground so you can drive straight onto it.
 */

export type PresetId = 'tower' | 'loops' | 'drop' | 'bay' | 'spiral';

export const PRESETS: { id: PresetId; label: string; icon: string; blurb: string }[] = [
  { id: 'tower', label: 'Tower run', icon: '🏙', blurb: 'loop, corkscrew, then a kicker into the nearest tall tower' },
  { id: 'loops', label: 'Loop-the-loop city', icon: '🎢', blurb: 'three loops over the avenue' },
  { id: 'drop', label: 'Kilometre drop', icon: '⬇️', blurb: 'climbs to 800 m, then a 70° dive kicker at the ground' },
  { id: 'bay', label: 'Bay jump', icon: '🌊', blurb: 'a 300 m gap jump' },
  { id: 'spiral', label: 'Spiral to the sky', icon: '🌀', blurb: 'a 6-turn helix around you to 600 m, then a launch' },
];

const ALIAS: Record<string, PresetId> = {
  tower: 'tower', towerrun: 'tower', run: 'tower',
  loops: 'loops', loop: 'loops', coaster: 'loops', city: 'loops',
  drop: 'drop', kilometre: 'drop', kilometer: 'drop', dive: 'drop',
  bay: 'bay', jump: 'bay', gap: 'bay',
  spiral: 'spiral', helix: 'spiral', sky: 'spiral',
};
export const parsePreset = (w: string | undefined): PresetId | null => (w ? (ALIAS[w.toLowerCase()] ?? null) : null);

export interface Pose {
  /** ABSOLUTE position on the ground (y = ground). */
  x: number;
  y: number;
  z: number;
  yaw: number;
}

export function presetSpec(id: PresetId, at: Pose, ctx: GameContext): { spec: RoadSpec; name: string; note: string } {
  const fx = Math.sin(at.yaw), fz = Math.cos(at.yaw);
  const rx = -Math.cos(at.yaw), rz = Math.sin(at.yaw);
  const ctrl: number[] = [];
  const pt = (fwd: number, right: number, y: number) => ctrl.push(at.x + fx * fwd + rx * right, at.y + y, at.z + fz * fwd + rz * right);
  const name = PRESETS.find((p) => p.id === id)?.label ?? id;
  switch (id) {
    case 'tower': {
      const t = towerTarget(ctx, at);
      pt(25, 0, 0.06);
      pt(110, 0, 8);
      pt(260, 0, 45);
      pt(420, 0, 80);
      pt(620, 0, 90);
      let into: { x: number; y: number; z: number } | null = null;
      let note = 'no tower ≥ 60 m near: it ends in a kicker 1.4 km out';
      if (t) {
        // swing toward the tower: a waypoint 350 m short of it on the line from the last point
        const lx = ctrl[ctrl.length - 3], lz = ctrl[ctrl.length - 1];
        const dx = t.x - lx, dz = t.z - lz;
        const d = Math.sqrt(dx * dx + dz * dz);
        if (d > 450) {
          const k = (d - 300) / d;
          ctrl.push(lx + dx * k * 0.5, at.y + 95, lz + dz * k * 0.5, lx + dx * k, at.y + 95, lz + dz * k);
        }
        into = { x: t.x, y: Math.max(at.y + 30, t.y), z: t.z };
        note = `into ${t.name} at ${Math.round(into.y - at.y)} m`;
      } else {
        pt(1000, -120, 90);
        pt(1350, -200, 90);
      }
      return {
        spec: { ctrl, elements: [{ kind: 'boost', at: 0.04, len: 30 }, { kind: 'loop', at: 0.42, r: 24 }, { kind: 'corkscrew', at: 0.62, len: 120 }, { kind: 'boost', at: 0.8, len: 30 }], ending: into ? 'into' : 'kicker', into },
        name,
        note,
      };
    }
    case 'loops':
      pt(25, 0, 0.06);
      pt(150, 0, 12);
      pt(320, 0, 30);
      pt(700, 0, 30);
      pt(1100, 0, 30);
      pt(1300, 0, 34);
      return { spec: { ctrl, elements: [{ kind: 'boost', at: 0.05, len: 30 }, { kind: 'loop', at: 0.3, r: 20 }, { kind: 'loop', at: 0.5, r: 26 }, { kind: 'boost', at: 0.62, len: 25 }, { kind: 'loop', at: 0.72, r: 32 }], ending: 'kicker' }, name, note: '3 loops, keep your speed up' };
    case 'drop':
      pt(25, 0, 0.06);
      pt(220, 0, 30);
      pt(900, 0, 330);
      pt(1500, 0, 650);
      pt(1850, 0, 800);
      pt(2050, 0, 790);
      pt(2160, 0, 560);
      pt(2280, 0, 230);
      pt(2340, 0, 60);
      pt(2420, 0, 12);
      return { spec: { ctrl, elements: [{ kind: 'boost', at: 0.02, len: 60 }, { kind: 'boost', at: 0.3, len: 40 }, { kind: 'boost', at: 0.55, len: 40 }], ending: 'kicker', kickDeg: 28 }, name, note: 'turbo up the climb, then hold on' };
    case 'bay':
      pt(25, 0, 0.06);
      pt(160, 0, 14);
      pt(400, 20, 40);
      pt(900, 60, 45);
      pt(1400, 40, 45);
      pt(1750, 0, 40);
      return { spec: { ctrl, elements: [{ kind: 'boost', at: 0.12, len: 60 }, { kind: 'boost', at: 0.28, len: 60 }, { kind: 'gap', at: 0.45, len: 300 }], ending: 'wall' }, name, note: 'a 300 m gap: full turbo before the lip' };
    case 'spiral': {
      const R = 90;
      const cx = at.x + rx * R, cz = at.z + rz * R;
      const turns = 6;
      const N = turns * 12;
      for (let i = 0; i <= N; i++) {
        const th = (i / N) * turns * Math.PI * 2;
        // start at you (θ = 0, on the circle left of the centre), heading forward, turning right
        const px = cx - rx * R * Math.cos(th) + fx * R * Math.sin(th);
        const pz = cz - rz * R * Math.cos(th) + fz * R * Math.sin(th);
        const y = 0.06 + (600 * i) / N;
        ctrl.push(i === 0 ? at.x + fx * 25 : px, at.y + y, i === 0 ? at.z + fz * 25 : pz);
      }
      return { spec: { ctrl, elements: [{ kind: 'boost', at: 0.02, len: 40 }, { kind: 'boost', at: 0.35, len: 40 }, { kind: 'boost', at: 0.7, len: 40 }], ending: 'kicker', kickDeg: 30 }, name, note: '6 turns up to 600 m' };
    }
  }
}

/** The nearest tower ≥ 60 m (via commands.findTarget + aimAt), 40th-floor-ish height. */
function towerTarget(ctx: GameContext, at: Pose): { x: number; y: number; z: number; name: string } | null {
  let t: { x: number; z: number; name: string } | null = null;
  try {
    t = ctx.commands.findTarget(['tallest', 'tower']) ?? ctx.commands.findTarget(['tower']);
  } catch {
    t = null;
  }
  if (!t) return null;
  const d = Math.sqrt((t.x - at.x) ** 2 + (t.z - at.z) ** 2);
  if (d > 4000 || d < 250) return null;
  let top: number | null = null;
  try {
    top = ctx.commands.aimAt(t.x, t.z);
  } catch {
    top = null;
  }
  if (top === null || !Number.isFinite(top)) return null;
  const h = top - at.y;
  if (h < 60) return null;
  return { x: t.x, y: at.y + Math.min(h * 0.65, 140), z: t.z, name: t.name };
}

/** Your pose for presets (ABSOLUTE, y = ground under you). */
export function playerPose(ctx: GameContext, out: Pose): Pose {
  const o = ctx.origin.offset;
  const cam = ctx.engine.camera;
  const v = new THREE.Vector3();
  let yaw = 0;
  if (ctx.game.mode === 'car' && ctx.vehicle.chassis) {
    v.copy(ctx.vehicle.state.position);
    yaw = Math.atan2(ctx.vehicle.state.forward.x, ctx.vehicle.state.forward.z);
  } else {
    const f = ctx.control.active.focus;
    if (f) v.copy(f);
    else cam.getWorldPosition(v);
    const d = cam.getWorldDirection(new THREE.Vector3());
    yaw = Math.atan2(d.x, d.z);
  }
  let g = v.y;
  try {
    const gh = ctx.world.groundHeightAt(v.x, v.z);
    if (Number.isFinite(gh)) g = gh;
  } catch {
    /* keep */
  }
  out.x = v.x + o.x;
  out.y = g;
  out.z = v.z + o.z;
  out.yaw = yaw;
  return out;
}
