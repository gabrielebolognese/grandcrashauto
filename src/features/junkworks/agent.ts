import * as THREE from 'three';
import { PARTS, partDef } from './parts';
import { BLUEPRINTS, blueprint } from './blueprints';
import { cloneJunk, decodeJunk, encodeJunk, junkStats, normalizeJunkBuild, type JunkBuild } from './Build';
import { TUNE, type JunkSystem } from './System';

export const JUNK_DOC = [
  'junk list · the 13 blueprints (+ `junk parts` = the part ids)',
  'junk drive [blueprint|code] · drive it now (no argument: the current studio build)',
  'junk spawn [blueprint|code] · park one 14 m ahead (no driver: ram it, blow it up, X / junk explode = exploded view for all)',
  'junk add <part> <x> <y> <z> [rot r] [mirror] · bolt a part onto the current build (0.5 m cells, min corner), then `junk drive`',
  'junk remove <i> · junk clear · junk load <blueprint|code> · junk name <text>',
  'junk boost [s] · all jets / rockets for s seconds (default 6)',
  'junk explode · the EXPLODED VIEW (slow-mo blueprint in the air, then it all crashes down)',
  'junk detach <part|index> · tear one part off its bolts',
  'junk code · the current build as a share code · junk status',
  'junk tune [<key> <value>|reset] · live tuning, saved (keys: bolts wing stall skid skidrate scrub thrust balloon recoil); no argument = the list',
  'junk guns · where the car\'s weapons fire from (gun / turret parts = the X01 mounts while driving)',
  'junk pop · pop every balloon on the driven machine',
].join('\n');

export function junkCommand(sys: JunkSystem, args: string[], raw: string): string {
  const sub = (args[0] ?? 'status').toLowerCase();
  const rest = args.slice(1);
  const pick = (w: string | undefined): JunkBuild | null => {
    if (!w) return null;
    const bp = blueprint(w);
    if (bp) return cloneJunk(bp.build);
    // share codes are case-sensitive: take it from the raw text
    const m = /\b(J[A-Za-z0-9_-]{6,})/.exec(raw);
    return m ? decodeJunk(m[1]) : null;
  };
  switch (sub) {
    case 'list':
    case 'blueprints':
      return BLUEPRINTS.map((b) => `${b.id} · ${b.name}: ${b.pitch}`).join('\n');
    case 'parts':
      return PARTS.map((p) => `${p.id} (${p.cat}, ${p.size.join('×')} cells, ${p.mass} kg)`).join('\n');
    case 'spawn':
    case 'park': {
      const b = rest[0] ? pick(rest[0]) : cloneJunk(sys.build);
      if (!b) return `error: no blueprint or code "${rest[0]}" (junk list)`;
      const ctx = sys.ctx;
      const s = ctx.vehicle.state;
      const f = s.forward;
      const l = Math.sqrt(f.x * f.x + f.z * f.z) || 1;
      const x = s.position.x + (f.x / l) * 14, z = s.position.z + (f.z / l) * 14;
      let y = s.position.y;
      try {
        const g = ctx.world.groundHeightAt(x, z);
        if (Number.isFinite(g)) y = g;
      } catch {
        /* keep */
      }
      const pm = sys.spawnParked(b, new THREE.Vector3(x, y, z), Math.atan2(f.x, f.z) + Math.PI / 2);
      return pm ? `parked "${b.name}" 14 m ahead (${pm.L.parts.length} parts)` : 'error: could not spawn it';
    }
    case 'drive':
    case 'become': {
      if (!rest[0]) return sys.drive();
      const b = pick(rest[0]);
      if (!b) return `error: no blueprint or code "${rest[0]}" (junk list)`;
      return sys.drive(b);
    }
    case 'load': {
      const b = pick(rest[0]);
      if (!b) return `error: no blueprint or code "${rest[0] ?? ''}"`;
      sys.setBuild(b);
      return `loaded "${b.name}" into the studio (${b.parts.length} parts)`;
    }
    case 'add': {
      const id = rest[0];
      const d = id ? partDef(id) : null;
      if (!d) return `error: unknown part "${id ?? ''}" (junk parts)`;
      const [x, y, z] = [Number(rest[1]), Number(rest[2]), Number(rest[3])];
      if (![x, y, z].every(Number.isFinite)) return 'error: junk add <part> <x> <y> <z> [rot r] [mirror]';
      const ri = rest.indexOf('rot');
      const rot = ri >= 0 ? Number(rest[ri + 1]) || 0 : 0;
      const b = cloneJunk(sys.build);
      b.parts.push({ id: d.id, x, y, z, rot, ...(rest.includes('mirror') ? { mirror: true } : {}) });
      const n = normalizeJunkBuild(b, sys.cap);
      if (!n) return 'error: invalid build';
      sys.setBuild(n);
      return `added ${d.name} as part ${n.parts.length - 1} (${n.parts.length} parts)`;
    }
    case 'remove': {
      const i = Number(rest[0]);
      const b = cloneJunk(sys.build);
      if (!Number.isInteger(i) || i < 0 || i >= b.parts.length) return `error: no part ${rest[0] ?? ''}`;
      const [p] = b.parts.splice(i, 1);
      sys.setBuild(b);
      return `removed ${p.id} (${b.parts.length} parts left)`;
    }
    case 'clear':
      sys.setBuild({ v: 1, name: 'My machine', parts: [] });
      return 'the studio build is empty';
    case 'name': {
      const b = cloneJunk(sys.build);
      b.name = raw.replace(/^\s*junk\s+name\s*/i, '').slice(0, 24) || b.name;
      sys.setBuild(b);
      return `named "${b.name}"`;
    }
    case 'boost': {
      const s = Number(rest[0]);
      sys.boostT = Number.isFinite(s) && s > 0 ? s : 6;
      return sys.driving ? `boosters on for ${sys.boostT} s` : `boosters armed for ${sys.boostT} s (drive a Junkworks machine)`;
    }
    case 'explode':
    case 'exploded':
      return sys.explodeView() ? 'exploded view!' : 'error: not driving a Junkworks machine (junk drive rocket-truck)';
    case 'detach':
      return sys.detach(rest[0] ?? '');
    case 'code':
      return encodeJunk(sys.build);
    case 'tune': {
      const k = (rest[0] ?? '').toLowerCase();
      if (!k || k === 'list') return Object.keys(TUNE).map((x) => `${x} = ${+sys.tuneGet(x).toFixed(3)} (${TUNE[x].what}, ${TUNE[x].min}..${TUNE[x].max})`).join('\n');
      if (k === 'reset') {
        sys.tuneReset();
        return 'tuning back to the defaults';
      }
      if (!TUNE[k]) return `error: unknown tune key "${k}" (${Object.keys(TUNE).join(' ')})`;
      if (rest[1] === undefined) return `${k} = ${+sys.tuneGet(k).toFixed(3)} (${TUNE[k].what})`;
      const v = sys.tuneSet(k, Number(rest[1]));
      return v === null ? `error: "${rest[1]}" is not a number` : `${k} = ${v} (${TUNE[k].what}, live + saved)`;
    }
    case 'guns': {
      const st = sys.state();
      return st.driving ? `${st.barrels} barrels on gun / turret parts${sys.guns.active ? ' (the car loadout fires from them: FIRE / weapon …)' : ''}, ${st.gunShots} shots so far` : 'error: not driving a Junkworks machine';
    }
    case 'pop':
      return sys.popAll();
    case 'status':
    case 'stats': {
      const s = junkStats(sys.build, sys.cap);
      const st = sys.state();
      return `studio "${sys.build.name}": ${s.parts} parts, ${s.mass} kg, ${s.wheels} wheel rays, thrust ${s.thrustKN.toFixed(0)} kN (T/W ${s.tw.toFixed(2)}), ~${s.topKmh} km/h · ${st.driving ? `driving "${st.build}": ${st.attached}/${st.parts} parts on, ${st.mass} kg, ${st.loose} loose` : 'not driving'}`;
    }
    default: {
      const b = pick(sub);
      if (b) return sys.drive(b);
      return `error: unknown sub-command "${sub}"\n${JUNK_DOC}`;
    }
  }
}
