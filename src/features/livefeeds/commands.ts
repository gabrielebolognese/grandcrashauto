import * as THREE from 'three';
import { registerAgentCommand } from '../../game/registry';
import { groundAt } from '../../camera/director/Shots';
import { FEEDS } from './config';
import type { Corner, LiveFeeds } from './LiveFeeds';

export const FEEDS_DOC =
  'feeds on|off · feeds show <place | x z | plane | last> [for S] (force a live inset on it) · feeds take (cut there, 6 s) · ' +
  'feeds swap (the feed becomes your view, the inset shows you; again = back) · feeds dismiss · feeds wall on|off (2×2 multicam) · ' +
  'feeds breaking (BREAKING takeover on the live feed) · feeds size 0.2–0.4 · feeds corner tl|tr|bl|br · feeds interrupt on|off · ' +
  'feeds rec on|off (insets in recording mode) · `feeds` = status';

const _p = new THREE.Vector3();

export function registerFeedCommands(get: () => LiveFeeds | null): void {
  registerAgentCommand(
    'feeds',
    (args, _raw, ctx) => {
      const f = get();
      if (!f) return 'error: live feeds are off (?no=livefeeds)';
      const sub = args[0] ?? 'status';
      const onOff = (v: string | undefined, cur: boolean) => (v === 'on' || v === 'true' || v === '1' ? true : v === 'off' || v === 'false' || v === '0' ? false : !cur);
      switch (sub) {
        case 'status':
          return JSON.stringify(f.json());
        case 'on':
        case 'off':
          f.setOn(sub === 'on');
          return `live feeds ${sub}`;
        case 'take':
          return f.take();
        case 'swap':
          return f.swap();
        case 'dismiss':
        case 'close':
          return f.dismiss();
        case 'wall':
          return f.setWall(onOff(args[1], f.wall));
        case 'breaking':
          return f.forceBreaking();
        case 'size': {
          const v = Number(args[1]);
          if (!Number.isFinite(v)) return `size ${f.settings.data.size} (${FEEDS.sizeMin}–${FEEDS.sizeMax} of the screen width)`;
          const s = Math.min(FEEDS.sizeMax, Math.max(FEEDS.sizeMin, v > 1 ? v / 100 : v));
          f.setting('size', s);
          return `inset size ${s}`;
        }
        case 'corner': {
          const c = args[1] as Corner;
          if (c !== 'tl' && c !== 'tr' && c !== 'bl' && c !== 'br') return 'error: feeds corner tl|tr|bl|br';
          f.setting('corner', c);
          return `inset corner ${c}`;
        }
        case 'interrupt': {
          const v = onOff(args[1], f.settings.data.interrupt);
          f.setting('interrupt', v);
          return `BREAKING takeovers ${v ? 'on' : 'off'}`;
        }
        case 'rec': {
          const v = onOff(args[1], f.settings.data.rec);
          f.setting('rec', v);
          return `insets in recording mode ${v ? 'on' : 'off'}`;
        }
        case 'show': {
          let words = args.slice(1);
          let life = -1;
          const k = words.indexOf('for');
          if (k >= 0) {
            life = Number(words[k + 1]);
            words = words.slice(0, k);
          }
          const w0 = words[0] ?? 'last';
          if (w0 === 'last') return f.showLast();
          if (w0 === 'plane' || w0 === 'jumbo' || w0 === 'sky') return f.showPlane();
          const off = ctx.origin.offset;
          const n0 = Number(words[0]);
          const n1 = Number(words[1]);
          let ax: number;
          let az: number;
          let name: string;
          if (words.length >= 2 && Number.isFinite(n0) && Number.isFinite(n1)) {
            ax = n0;
            az = n1;
            name = `${Math.round(n0)} ${Math.round(n1)}`;
          } else {
            const t = ctx.commands.findTarget(words);
            if (!t) return `error: no place "${words.join(' ')}"`;
            ax = t.x;
            az = t.z;
            name = t.name;
          }
          _p.set(ax - off.x, 0, az - off.z);
          _p.y = groundAt(ctx, _p.x, _p.z);
          return f.show({ kind: 'place', title: name.toUpperCase(), pos: _p, size: 80, life: Number.isFinite(life) && life > 0 ? life : 12 });
        }
        default:
          return `error: ${FEEDS_DOC}`;
      }
    },
    FEEDS_DOC,
    { feature: 'livefeeds', aliases: ['feed', 'livefeeds'] },
  );
}
