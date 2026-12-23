/**
 * G06 · World editor (T2). A build mode with a free-fly camera: open it from the god menu (World → Editor), `editor
 * on`, or `put …`; the HUD folds away, a soft grid follows the cursor, the palette lists everything the game can
 * spawn, and you place / move / rotate / scale / duplicate / delete with gizmos, grid snap and undo. ▶ PLAY drops you
 * in as the start playable and everything you built goes live; ⏸ BUILD (`) rewinds it all exactly as placed, the
 * camera where you left it and the last run as a ghost ribbon, ready for the next take.
 * Files: Editor.ts (session, selection, gizmo, input), EditorCamera.ts (free fly, reusable), Placed.ts (spawn via G04's
 * registry + capture / freeze), Layout.ts (model), History.ts (undo), Overlay.ts (boxes, grid, ghost: 3 draws),
 * Palette.ts + editor.css (DOM), commands.ts (`editor`, `put`, `undo`, `redo`, `play`, `build`).
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentState, registerBookmarkPart, registerCodex, registerGodItem, registerPlayable } from '../../game/registry';
import { registerEditorCommands } from './commands';
import './config';
import type { Editor, EditorState } from './Editor';
import type { Layout } from './Layout';

const NAME = 'editor';

declare module '../../game/contracts' {
  interface PlayerModes {
    editor: true;
  }
}

/** ctx.features.editor */
export interface EditorApi {
  readonly state: EditorState;
  readonly layout: Layout | null;
  count(): number;
  open(): string;
  close(): string;
  play(): string;
  build(): string;
  toggle(): string;
}

declare module '../../game/features' {
  interface FeatureMap {
    editor: EditorApi;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** The editor session changed state (BUILD, PLAY, closed). */
    'editor.state': { state: 'off' | 'build' | 'play' };
    /** PLAY pressed: the layout went live. */
    'editor.play': { objects: number; playable: string };
    /** Something was placed from the palette. */
    'editor.placed': { id: string; count: number };
    /** A saved / shared layout was opened. */
    'editor.loaded': { name: string; objects: number };
  }
}

let sys: Editor | null = null;

registerFeature({
  name: NAME,
  ids: ['G06'],
  // after the camera + walker + missiles: the free-fly camera composes last (it calls the rig's lateUpdate itself)
  slot: 'postCamera',
  order: -10,
  load: 'firstUse', // Z12: its own chunk, fetched on first use / in idle time
  bootIf: (params) => params.has('layout') || /[#&]layout=/.test(location.hash), // a shared scene opens at once
  module: async () => {
    const { Editor } = await import('./Editor');
    return {
      default: (ctx: GameContext) => {
        sys = new Editor(ctx);
        ctx.features.editor = sys;
        return sys;
      },
    };
  },
});

// the editor is a playable (player mode 'editor'): Become routes the camera, streaming focus, X / R / F to it
registerPlayable({
  id: 'editor',
  name: 'World editor (free camera)',
  icon: '🏗️',
  group: 'Other',
  mode: 'editor',
  feature: NAME,
  get: () => {
    if (!sys) throw new Error('the editor feature is off');
    return sys.playable;
  },
});

registerEditorCommands(() => sys);

registerGodItem({
  id: 'editor.open',
  tab: 'world',
  section: 'Editor',
  label: 'World editor: build · ▶ play · rewind',
  icon: '🏗️',
  feature: NAME,
  kind: 'toggle',
  get: () => sys?.state === 'build',
  set: (v) => {
    if (!sys) return;
    const r = v ? sys.open() : sys.close();
    if (r.startsWith('error')) sys.toastPublic(r);
  },
  command: 'editor on',
});

registerCodex({
  id: 'G06',
  title: 'World editor',
  pitch: 'Build any crash scene, play it, rewind, play again.',
  category: 'God mode',
  feature: NAME,
  controls: {
    pc: 'Tab → World → World editor (or `editor on`) · WASD fly · Space up · Ctrl down · Shift ×4 · wheel = fly speed · hold right mouse = look · middle drag = pan · click a palette item, then left click = place (it stays armed; drag = a row of them; Esc drops it) · left click = select (Shift adds; grouped things come together) · drag on empty ground = box select · Ctrl+A all · Ctrl+G group / ungroup · drag the gizmo arrows · 1 move · 2 rotate · 3 scale · Q / E turn 15° · G grid snap 1 · 5 · 0.5 m · off · Ctrl+D duplicate · Delete remove · Ctrl+Z / Ctrl+Shift+Z undo / redo · 🚩 Start here + Start-as chips · Enter (or F) PLAY · ` BUILD ⇄ PLAY from anywhere',
    pad: 'View → World → World editor · left stick fly · right stick look · RT / LT up / down · A fast · RB place / select at the centre ring · D-pad ↓ tap = next item, hold = the palette wheel (a stick points, LB / RB turn the page, let go of ↓ to pick, B cancels) · LB cycles move → rotate → scale → fly (the left stick then drags the selection, triggers up / down) · B drop the tool · D-pad ← duplicate · → delete · ↑ tap undo / hold redo · X PLAY · View+X back to BUILD',
    phone: '☰ → World → World editor · left thumb stick flies · drag = look · pinch = dolly · two fingers = pan · tap = select / place · hold a finger still, then drag = box select (or, with an item picked, a row of them) · ➕ the palette (pick, then tap the world) · ↔ gizmo mode (drag its big handles) · ⧉ copy · 🗑 delete · ↶ undo (hold = redo) · ▶ PLAY · ⏸ BUILD (top) rewinds',
  },
  actions: ['editor.move', 'editor.rotate', 'editor.scale', 'editor.snap', 'editor.rotL', 'editor.rotR', 'editor.delete', 'editor.dup', 'editor.undo', 'editor.play', 'editor.cancel', 'editor.palette'],
  tryIt: 'flat studio; wait 2; editor on; put start ahead 6; editor start speed 70 kmh; put god.ramp ahead 34; put explosives.barrelstack ahead 80 count 8 spacing 2.1; put explosives.barrel ahead 86 count 20 spacing 1.1',
  caption: {
    pc: 'Press Enter to PLAY, floor it over the ramp, then ` to rewind',
    pad: 'X to PLAY, then View+X rewinds the scene',
    phone: '▶ PLAY, crash, then ⏸ BUILD rewinds it',
  },
  icon: '🏗️',
});

registerAgentState(NAME, () => sys?.json() ?? { off: true });

// G14: a bookmarked moment brings the open layout back (one `layout load GL…` line)
registerBookmarkPart('layout', () => sys?.lib.bookmarkLine() ?? '');

export { registerLayoutPart } from './parts';
