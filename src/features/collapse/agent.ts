import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { focusPose, groundAt } from '../damage/agent';
import type { Chimneys } from './Chimneys';
import type { Collapse } from './Collapse';
import { S_INTACT, type Structure } from './Structure';

export const COLLAPSE_DOC =
  'collapse spawn chimney [ahead 80] [h 120] · a 120 m brick chimney (blast or ram its base: it topples away from you) · ' +
  'collapse spawn column [1000] [ahead 300] [stand] · a 1 km concrete test column that topples at once (stand = it waits) · ' +
  'collapse topple <id|nearest|chimney|column> [dir DEG | toward nearest | away] [segment N] · cut it at that segment and fell it (DEG: 0 = north, 90 = east; default: to the right of your view) · ' +
  'collapse break <id> <segment> · destroy one segment (support solve) · collapse list · collapse stats → registered, falling, toppled, domino · collapse restore';

/** `collapse …` agent command. args = words after "collapse" (lowercased). */
export function runCollapseCommand(ctx: GameContext, sys: Collapse, chim: Chimneys | null, args: string[]): string {
  const w = args;
  const sub = w[0] ?? 'stats';
  const num = (key: string, d: number): number => {
    const i = w.indexOf(key);
    if (i < 0) return d;
    const n = parseFloat(w[i + 1] ?? '');
    return Number.isFinite(n) ? n : d;
  };
  const pos = new THREE.Vector3();
  const fwd = new THREE.Vector3();
  focusPose(ctx, pos, fwd);
  const o = ctx.origin.offset;
  const ahead = (d: number): THREE.Vector3 => {
    const p = pos.clone().addScaledVector(fwd, d);
    p.y = groundAt(ctx, p.x, pos.y, p.z);
    return p;
  };
  const label = (st: Structure): string => {
    let off = 0;
    for (let i = 0; i < st.n; i++) if (st.state[i] !== S_INTACT) off++;
    const d = Math.hypot(st.hc.x - pos.x, st.hc.z - pos.z);
    return `#${st.id} ${st.name} (${st.spec.kind}, ${Math.round(st.topY - st.baseY)} m, ${st.n} segments${off ? `, ${off} down` : ''}, ${Math.round(d)} m away)`;
  };
  const pick = (q: string | undefined): Structure | null => {
    const list = sys.structs;
    if (!list.length) return null;
    if (!q || q === 'nearest' || q === 'near' || q === 'it' || q === 'chimney' || q === 'column' || q === 'tallest') {
      let best: Structure | null = null, bs = Infinity;
      for (const st of list) {
        if (q === 'chimney' && st.name !== 'chimney') continue;
        if (q === 'column' && !st.name.startsWith('column')) continue;
        const d = Math.hypot(st.hc.x - pos.x, st.hc.z - pos.z);
        const s = q === 'tallest' ? -(st.topY - st.baseY) + d * 0.01 : d;
        if (s < bs) {
          bs = s;
          best = st;
        }
      }
      return best;
    }
    const id = parseInt(q.replace('#', ''), 10);
    return Number.isFinite(id) ? sys.byIdOf(id) : null;
  };
  const dirFrom = (st: Structure, out: THREE.Vector3): THREE.Vector3 => {
    const di = w.indexOf('dir');
    if (di >= 0 && Number.isFinite(parseFloat(w[di + 1] ?? ''))) {
      // compass: 0 = north (-Z), 90 = east (+X)
      const a = (parseFloat(w[di + 1]) * Math.PI) / 180;
      return out.set(Math.sin(a), 0, -Math.cos(a));
    }
    const ti = w.indexOf('toward');
    if (ti >= 0) {
      // toward the nearest other structure (or away from you)
      let best: Structure | null = null, bd = Infinity;
      for (const s of sys.structs) {
        if (s === st) continue;
        const d = Math.hypot(s.hc.x - st.hc.x, s.hc.z - st.hc.z);
        if (d < bd) {
          bd = d;
          best = s;
        }
      }
      if (best) return out.set(best.hc.x - st.hc.x, 0, best.hc.z - st.hc.z).normalize();
    }
    if (w.includes('away')) return out.set(st.hc.x - pos.x, 0, st.hc.z - pos.z).normalize();
    if (w.includes('at') || w.includes('me')) return out.set(pos.x - st.hc.x, 0, pos.z - st.hc.z).normalize();
    return sys.sideOfView(out);
  };
  switch (sub) {
    case 'stats':
    case 'state': {
      const s = sys.stats;
      return `registered ${s.registered}, falling ${s.falling}, toppled ${s.toppled}, domino ${s.domino}, rigid ${s.rigid}, landed ${s.landed}`;
    }
    case 'list': {
      if (!sys.structs.length) return 'no structures registered (collapse spawn chimney ahead 80)';
      const all = [...sys.structs].sort((a, b) => Math.hypot(a.hc.x - pos.x, a.hc.z - pos.z) - Math.hypot(b.hc.x - pos.x, b.hc.z - pos.z));
      return all.slice(0, 10).map(label).join(' · ');
    }
    case 'restore':
    case 'repair':
    case 'reset': {
      if (ctx.damage) ctx.damage.restoreAll();
      else for (const st of sys.structs) st.restore();
      return 'structures restored';
    }
    case 'spawn': {
      if (!chim) return 'error: demo structures not ready';
      const what = w[1] ?? 'chimney';
      if (what === 'column' || what === 'pillar' || what === 'test') {
        const hNum = parseFloat(w[2] ?? '');
        const H = Math.max(100, Math.min(5000, Number.isFinite(hNum) ? hNum : num('h', 1000)));
        const at = ahead(num('ahead', Math.max(200, H * 0.3)));
        const c = chim.spawn(at, 'column', H);
        if (!c) return 'error: no room for a column';
        if (!w.includes('stand')) {
          // the test fall: to the right of your view, from 4° with a nudge
          const d = sys.sideOfView(new THREE.Vector3());
          c.st.topple?.(d, { segment: 0, omega0: 0.03 });
        }
        return `column #${c.st.id} ${Math.round(H)} m at (${Math.round(at.x + o.x)}, ${Math.round(at.z + o.z)})${w.includes('stand') ? ' standing' : ' toppling to the right of your view'}`;
      }
      const at = ahead(num('ahead', 80));
      const H = num('h', num('height', 120));
      const c = chim.spawn(at, 'chimney', H);
      if (!c) return 'error: no room for a chimney';
      return `chimney #${c.st.id} ${Math.round(H)} m at (${Math.round(at.x + o.x)}, ${Math.round(at.z + o.z)}): blast or ram its base`;
    }
    case 'topple':
    case 'fell':
    case 'drop': {
      const st = pick(w[1]);
      if (!st) return 'error: collapse topple <id|nearest|chimney|column> [dir DEG | toward nearest | away]';
      const seg = Math.max(0, Math.min(st.n - 1, Math.round(num('segment', 0))));
      const d = dirFrom(st, new THREE.Vector3());
      st.topple?.(d, { segment: seg });
      const deg = Math.round(((Math.atan2(d.x, -d.z) * 180) / Math.PI + 360) % 360);
      return `toppling ${label(st)} from segment ${seg} toward ${deg}°`;
    }
    case 'break':
    case 'cut': {
      const st = pick(w[1]);
      if (!st) return 'error: collapse break <id> <segment>';
      const seg = Math.max(0, Math.min(st.n - 1, Math.round(parseFloat(w[2] ?? '0') || 0)));
      st.breakSegment(seg);
      return `segment ${seg} of ${label(st)} destroyed`;
    }
    case 'state-of':
    case 'segments': {
      const st = pick(w[1]);
      if (!st) return 'error: collapse segments <id>';
      const ch = ['intact', 'broken', 'falling', 'landed', 'doomed'];
      let s = '';
      for (let i = 0; i < st.n; i++) s += `${i}:${ch[st.state[i]] ?? '?'} `;
      return `${label(st)} · ${s.trim()}`;
    }
    default:
      return `error: unknown "collapse ${sub}". ${COLLAPSE_DOC}`;
  }
}
