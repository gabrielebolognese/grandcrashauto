import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { Handoff } from '../../game/registry';
import type { ShowroomSystem } from './Sites';

export const SHOWROOM_DOC = [
  'showroom list · every showroom (id, name, distance, broken panes)',
  'showroom go nearest|<name|id> [dist M] · arrive on its forecourt facing the glass (default 45 m)',
  'showroom smash [speed KMH] · 160 m in front of the nearest glass wall, facing it, at 150 km/h',
  'showroom open [nearest|<name>] · open the garage on its Showroom tab (drive out of that door)',
  'showroom pick <defId|coupe|hatch|muscle|suv…> [color #hex] [size 2] [finish gloss|metallic|matte|pearl|chrome] [mounts none|interceptor|wasteland|artillery|sentinel] · choose in the open showroom',
  'showroom drive · drive out of the service door in the picked vehicle',
  'showroom paint · a paint-booth job on your car now',
  'showroom wall roof|back|side|door|mezzanine|booth · knock one part down · showroom collapse · walls go, the roof lands on the cars',
  'showroom restore · rebuild glass, sign, walls, roof and display cars',
].join('\n');

const _h: Handoff = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true };
const _p = new THREE.Vector3();
const _d = new THREE.Vector3();

type GarageShowroom = {
  isOpen: boolean;
  showroomPick?(id: string, color?: string, scale?: number, mounts?: string, finish?: string): string;
  drive?(): void;
};

function num(args: string[], key: string): number | undefined {
  const i = args.indexOf(key);
  if (i < 0) return undefined;
  const v = Number(args[i + 1]);
  return Number.isFinite(v) ? v : undefined;
}

export function showroomCommand(sys: ShowroomSystem, ctx: GameContext, line: string): string {
  const args = line.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const sub = args[0] ?? 'list';
  const focus = ctx.control.handoff(_h).position;
  const pickSite = (word?: string) => (!word || word === 'nearest' || word === 'dist' ? sys.nearest(focus) : sys.byName(word));
  switch (sub) {
    case 'list':
    case 'status': {
      if (!sys.sites.length) return 'no showrooms yet';
      return sys.sites
        .map((s) => `#${s.id} ${s.name}: ${Math.round(s.position.distanceTo(focus))} m, glass ${s.panes - s.broken}/${s.panes}`)
        .join('\n');
    }
    case 'go':
    case 'smash': {
      const s = pickSite(sub === 'go' ? args.slice(1).filter((w) => w !== 'dist' && !/^\d+$/.test(w)).join(' ') || 'nearest' : 'nearest');
      if (!s) return 'error: no showroom found (showroom list)';
      const smash = sub === 'smash';
      let dist = smash ? (num(args, 'dist') ?? 160) : (num(args, 'dist') ?? 45);
      if (smash) {
        // a clear run-up: stop short of the first wall / prop on the line out of the glass
        const site0 = sys.byName(String(s.id))!;
        site0.toWorld(0, 1.1, 1.5, _p);
        const dir = site0.dirToWorld(0, 1, _d);
        try {
          const hit = ctx.physics.raycast(_p, dir, dist + 5);
          if (hit) dist = Math.max(45, Math.min(dist, hit.toi - 7));
        } catch {
          /* keep */
        }
      }
      const kmh = smash ? (num(args, 'speed') ?? 150) : 0;
      const site = sys.byName(String(s.id))!;
      const pose = site.forecourt(dist);
      _p.set(pose.position.x, pose.position.y, pose.position.z);
      let g = _p.y;
      try {
        const gg = ctx.world.groundHeightAt(_p.x, _p.z);
        if (Number.isFinite(gg)) g = gg;
      } catch {
        /* keep */
      }
      _h.position.set(_p.x, g + 0.3, _p.z);
      _h.yaw = pose.yaw;
      _h.pitch = 0;
      _h.agl = 0;
      _h.grounded = true;
      const v = kmh / 3.6;
      _h.velocity.set(Math.sin(pose.yaw) * v, 0, Math.cos(pose.yaw) * v);
      if (ctx.game.state !== 'driving') ctx.game.play();
      ctx.control.place(_h);
      // the hero / foot modes keep their own speed rules; cars get the run-up
      const b = ctx.game.mode === 'car' ? ctx.vehicle.chassis : null;
      if (b && v > 0) b.setLinvel({ x: _h.velocity.x, y: 0, z: _h.velocity.z }, true);
      return smash ? `run-up at ${kmh} km/h toward ${s.name} (${dist} m)` : `at ${s.name}, facing the glass`;
    }
    case 'open': {
      const s = pickSite(args.slice(1).join(' ') || 'nearest');
      return sys.open(s ? sys.byName(String(s.id)) : null);
    }
    case 'pick': {
      const g = ctx.garage as unknown as GarageShowroom;
      if (!g.isOpen) return 'error: the showroom is not open (showroom open)';
      const id = args[1];
      if (!id) return 'error: showroom pick <defId>';
      let color: string | undefined;
      const ci = args.indexOf('color');
      if (ci >= 0 && args[ci + 1]) color = args[ci + 1].startsWith('#') ? args[ci + 1] : `#${args[ci + 1]}`;
      const mi = args.indexOf('mounts');
      const mounts = mi >= 0 ? args[mi + 1] : undefined;
      if (mounts && !['keep', 'none', 'interceptor', 'wasteland', 'artillery', 'sentinel'].includes(mounts)) return 'error: mounts keep|none|interceptor|wasteland|artillery|sentinel';
      const fi = args.indexOf('finish');
      const FIN = ['stock', 'gloss', 'metallic', 'matte', 'pearl', 'chrome'];
      const finish = fi >= 0 ? args[fi + 1] : args.find((w, i) => i > 1 && w !== 'stock' && FIN.includes(w));
      if (finish && !FIN.includes(finish)) return `error: finish ${FIN.join('|')}`;
      return g.showroomPick?.(id, color, num(args, 'size'), mounts, finish) ?? 'error: garage has no showroom tab';
    }
    case 'drive': {
      const g = ctx.garage as unknown as GarageShowroom;
      if (!g.isOpen) return 'error: the showroom is not open (showroom open)';
      g.drive?.();
      return `driving out: ${ctx.control.active.id}`;
    }
    case 'paint':
      return sys.paint(sys.nearest(focus));
    case 'collapse':
    case 'wall': {
      const site = sys.nearest(focus);
      if (!site) return 'error: no showroom';
      if (sub === 'collapse') {
        site.collapse();
        return `${site.name}: the walls give, the roof comes down`;
      }
      const which = args[1] ?? 'back';
      const map: Record<string, number> = { roof: 1, back: 2, side: 3, door: 4, mezzanine: 5, booth: 6 };
      const p = map[which];
      if (!p) return 'error: showroom wall roof|back|side|door|mezzanine|booth';
      site.breakPart(p, null, 120);
      return `${site.name}: ${which} down`;
    }
    case 'restore':
      sys.restore();
      return 'showrooms restored';
    default:
      return `error: unknown showroom command "${sub}"\n${SHOWROOM_DOC}`;
  }
}
