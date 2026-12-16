import type * as THREE from 'three';
/**
 * G05 · Crowd brush (T2). Paint people onto the world: lines, blocks, circles, sprays and WORDS (a 5 × 7 font read
 * from the air), then give them something to do: stand, cheer, dance, film, march in step, panic in circles, or stand
 * as dominoes. They are pure GPU instances while calm (clip + motion in the vertex shader, zero CPU per frame); the
 * moment anything hits them (your car, any fast body, blasts, lightning, the hero, flying ragdolls) they become C03
 * ragdolls. A crowd sees a threat coming 3 s out, turns to look, and the front rows try to run.
 * Files: CrowdBrush.ts (the system, strokes, undo), Crowd.ts (renderer + members, TODO(C04) adapter), Hits.ts,
 * Brush.ts (the modal tool) + BrushCam.ts + Panel.ts, Shapes.ts + font.ts, material.ts, Sound.ts, commands.ts.
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentState, registerBookmarkPart, registerCodex } from '../../game/registry';
import { registerCrowdCommands } from './commands';
import './config';
import { CrowdBrush } from './CrowdBrush';

declare module '../../game/features' {
  interface FeatureMap {
    crowdbrush: CrowdBrushApi;
  }
}

/** Public API (ctx.features.crowdbrush): god cards, other lanes (C04 `people count` may add `count().painted`). */
export interface CrowdBrushApi {
  readonly version: number;
  readonly brush: { readonly isOpen: boolean; open(o?: Parameters<CrowdBrush['brush']['open']>[0]): string; close(): string };
  count(): { painted: number; standing: number; down: number; strokes: number; cap: number };
  undo(): string;
  redo(): string;
  clear(fade?: boolean): string;
  restore(): string;
  poke(last?: boolean): string;
  /** C04's stadium wave on the painted strokes within 3 km of the camera: a report, '' when none. */
  wave(): string;
  /** C04 reactions on the painted crowd alone round a LOCAL point: phones up / cheer / the panic wave. Returns how many. */
  react(kind: 'film' | 'cheer' | 'panic', at: THREE.Vector3): number;
}

const NAME = 'crowdbrush';
let sys: CrowdBrush | null = null;

registerFeature({
  name: NAME,
  ids: ['G05'],
  // after the NPCs (uNpcTime is this frame's) and the camera (culling with this frame's view)
  slot: 'fx',
  create: (ctx: GameContext) => {
    sys = new CrowdBrush(ctx);
    ctx.features.crowdbrush = sys;
    return sys;
  },
});

registerCrowdCommands(() => sys);

registerCodex({
  id: 'G05',
  title: 'Crowd brush',
  pitch: 'Paint people anywhere (lines, blocks, circles, words), make them dance or march, then crash into them.',
  category: 'God mode',
  feature: NAME,
  controls: {
    pc: 'Tab → Spawn → Crowd brush · left drag = paint · 1 line · 2 block · 3 circle · 4 spray · 5 text (type the word) · wheel = size / spacing · Ctrl+wheel or +/− = people · B = behaviour · L = look · V = facing (you / along / random / in / out) · Ctrl+Z / Ctrl+Y = undo / redo · right drag = orbit · Shift+wheel = zoom · WASD = pan · P = poke the dominoes · Esc or Enter = done',
    pad: 'GOD → Spawn → Crowd brush · right stick = cursor · left stick = pan · RB (FIRE) or A hold = paint · LB (ALT) = next shape (hold + left stick = orbit / zoom) · D-pad ↓ (WHEEL) = behaviour · ↑ = look · ←/→ = size · LT (DOWN) = undo · RT = redo · Y = people · X = poke · B or View (GOD) = done',
    phone: '☰ GOD → Spawn → Crowd brush · one finger paints · two fingers pan / pinch-zoom / twist · bottom sheet: shape chips, people slider (the word in text mode), behaviour chips, look chips, UNDO, DONE',
  },
  tryIt: 'car; teleport city; wait 1; crowd brush open block 300 cheer ahead 150',
  caption: {
    pc: 'Drag a block of 300 cheering people, press Esc, then floor it',
    pad: 'Hold RB to paint a block of 300, View when done, then floor it',
    phone: 'Paint a block with one finger, DONE, then floor it',
  },
  icon: '🖌',
});

registerAgentState(NAME, () => (sys ? sys.json() : { off: true }));

// G14: a bookmarked moment keeps its painted crowds (exact strokes, seeded, ABSOLUTE)
registerBookmarkPart(NAME, () => sys?.serialize() ?? '');
