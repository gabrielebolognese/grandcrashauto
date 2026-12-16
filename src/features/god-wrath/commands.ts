import type { GameContext } from '../../game/contracts';
import { registerAgentCommand } from '../../game/registry';
import { parsePower, POWERS, powerDef, ringPoints, spiralPoints } from './Stroke';
import type { Wrath } from './Wrath';

export const WRATH_DOC =
  'wrath open [at <place>] | close · wrath power rift|fire|lightning|meteors|tornado|force|sinkholes|airstrike (or 1–8) · ' +
  'wrath width M · wrath speed V (m/s, 10–400) · wrath line AX AZ BX BZ [...] (ABSOLUTE) · ' +
  'wrath ahead D [across|along] [len L] (a line D m ahead of you) · wrath ring R [at <place>] · wrath spiral R [at <place>] · ' +
  'wrath word "BOOM" [size H] [at <place>] · wrath go [sync] (unleash) · wrath undo|clear|stop · wrath sign|auto|sync on|off · ' +
  'a power word first sets it: `wrath rift ahead 600 across` · `wrath` = status';

const num = (s: string | undefined): number | null => {
  if (s === undefined) return null;
  const v = Number(s);
  return Number.isFinite(v) ? v : null;
};

/** `at <place…>` / `here` → ABSOLUTE centre (default: the player). */
function centre(ctx: GameContext, w: Wrath, words: string[]): { x: number; z: number; name: string } | string {
  const k = words.indexOf('at');
  const off = ctx.origin.offset;
  if (k >= 0) {
    const rest = words.slice(k + 1).filter((x) => x !== 'here');
    const n0 = num(rest[0]);
    const n1 = num(rest[1]);
    if (n0 !== null && n1 !== null) return { x: n0, z: n1, name: `${Math.round(n0)} ${Math.round(n1)}` };
    if (rest.length) {
      const t = ctx.commands.findTarget(rest);
      if (!t) return `error: no place "${rest.join(' ')}"`;
      return t;
    }
  }
  const me = w.me();
  return { x: me.x + off.x, z: me.z + off.z, name: 'you' };
}

export function registerWrathCommands(get: () => Wrath | null): void {
  registerAgentCommand(
    'wrath',
    (args, raw, ctx) => {
      const w = get();
      if (!w) return 'error: the wrath brush is off';
      let a = args.slice();
      // a leading power word sets it (`wrath rift ahead 600 across`)
      const lead = a[0] !== 'power' ? parsePower(a[0]) : null;
      let pre = '';
      if (lead && Number.isNaN(Number(a[0]))) {
        w.setPower(lead);
        pre = `${powerDef(lead).icon} ${powerDef(lead).label} · `;
        a = a.slice(1);
      }
      const sub = a[0] ?? 'status';
      const off = ctx.origin.offset;
      const onOff = (v: string | undefined, cur: boolean) => (v === 'on' || v === 'true' || v === '1' ? true : v === 'off' || v === 'false' || v === '0' ? false : !cur);
      switch (sub) {
        case 'status':
        case 'state':
          return pre + JSON.stringify(w.json());
        case 'open': {
          const c = a.includes('at') ? centre(ctx, w, a) : null;
          if (typeof c === 'string') return c;
          return pre + w.open(c ? { ax: c.x, az: c.z } : undefined);
        }
        case 'close':
          return w.close();
        case 'power': {
          const p = parsePower(a[1]);
          if (!p) return `error: powers: ${POWERS.map((x, i) => `${i + 1} ${x.id}`).join(' · ')}`;
          w.setPower(p);
          return `${powerDef(p).icon} ${powerDef(p).label}: ${powerDef(p).blurb} (width ${w.width} m)`;
        }
        case 'width': {
          const v = num(a[1]);
          if (v === null) return `width ${w.width} m (${powerDef(w.power).minW}–${powerDef(w.power).maxW})`;
          w.setWidth(v);
          return `${pre}width ${w.width} m`;
        }
        case 'speed': {
          const v = num(a[1]);
          if (v === null) return `speed ${w.speed} m/s`;
          w.setSpeed(v);
          return `${pre}speed ${w.speed} m/s`;
        }
        case 'line': {
          const pts: number[] = [];
          for (let i = 1; i < a.length; i++) {
            const v = num(a[i]);
            if (v === null) break;
            pts.push(v);
          }
          if (pts.length < 4 || pts.length % 2) return 'error: wrath line AX AZ BX BZ [CX CZ …] (ABSOLUTE)';
          return pre + w.add(pts);
        }
        case 'ahead': {
          const d = num(a[1]) ?? 400;
          const li = a.indexOf('len');
          const along = a.includes('along');
          const len = (li >= 0 ? num(a[li + 1]) : null) ?? (along ? 400 : 260);
          const me = w.me();
          const fx = Math.sin(me.yaw);
          const fz = Math.cos(me.yaw);
          const cx = me.x + off.x + fx * d;
          const cz = me.z + off.z + fz * d;
          const pts = along
            ? [cx, cz, cx + fx * len, cz + fz * len]
            : [cx + fz * len * 0.5, cz - fx * len * 0.5, cx - fz * len * 0.5, cz + fx * len * 0.5];
          return pre + w.add(pts);
        }
        case 'ring':
        case 'circle':
        case 'spiral': {
          const r = Math.max(15, Math.min(1500, num(a[1]) ?? 120));
          const c = centre(ctx, w, a);
          if (typeof c === 'string') return c;
          const me = w.me();
          const yaw = Math.atan2(me.x + off.x - c.x, me.z + off.z - c.z);
          const pts = sub === 'spiral' ? spiralPoints(c.x, c.z, r, 1.6, yaw) : ringPoints(c.x, c.z, r, yaw);
          const rep = w.add(pts);
          return rep.startsWith('error') ? rep : `${pre}${rep} around ${c.name}`;
        }
        case 'word':
        case 'write':
        case 'text': {
          const m = /"([^"]+)"|'([^']+)'/.exec(raw);
          let text = m ? (m[1] ?? m[2]) : '';
          if (!text) {
            const stop = new Set(['size', 'at', 'height']);
            const ws: string[] = [];
            for (let i = 1; i < a.length && !stop.has(a[i]); i++) ws.push(a[i]);
            text = ws.join(' ');
          }
          if (!text.trim()) return 'error: wrath word "BOOM" [size H] [at <place>]';
          const si = a.findIndex((x) => x === 'size' || x === 'height');
          const h = si >= 0 ? num(a[si + 1]) : null;
          const c = centre(ctx, w, a);
          if (typeof c === 'string') return c;
          // without `at`: in front of you, read from where you look
          let cx = c.x;
          let cz = c.z;
          if (!a.includes('at')) {
            const me = w.me();
            const dist = Math.max(120, (h ?? w.settings.wordH) * 2.2);
            cx += Math.sin(me.yaw) * dist;
            cz += Math.cos(me.yaw) * dist;
          }
          return pre + w.word(text, cx, cz, { height: h ?? undefined });
        }
        case 'go':
        case 'unleash':
          return pre + w.unleash({ sync: a.includes('sync') ? true : undefined });
        case 'undo':
          return w.undo();
        case 'clear':
          return w.clear();
        case 'stop':
          return w.stop();
        case 'sign':
        case 'signature':
          w.setting('sign', onOff(a[1], w.settings.sign));
          return `the Signature ${w.settings.sign ? 'on' : 'off'}`;
        case 'auto':
          w.setting('auto', onOff(a[1], w.settings.auto));
          return `auto unleash ${w.settings.auto ? 'on (release = go)' : 'off'}`;
        case 'sync':
          w.setting('sync', onOff(a[1], w.settings.sync));
          return `sync ${w.settings.sync ? 'on (all strokes at once)' : 'off (0.4 s apart)'}`;
        default:
          if (pre) return `${pre}${w.width} m wide`;
          return `error: ${WRATH_DOC}`;
      }
    },
    WRATH_DOC,
    { feature: 'wrath', aliases: ['wrathbrush'] },
  );
}
