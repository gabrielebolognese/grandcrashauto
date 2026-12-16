import { cloneObj, type LayoutObject, type LayoutStart } from './Layout';

/**
 * G06 · Undo / redo (command pattern). An op stores full object records (they are small), so applying it in either
 * direction is "make the layout look like this": add, remove, change (before → after) and the start marker.
 */
export type EditOp =
  | { kind: 'add'; objs: LayoutObject[] }
  | { kind: 'remove'; objs: LayoutObject[] }
  | { kind: 'change'; before: LayoutObject[]; after: LayoutObject[] }
  | { kind: 'start'; before: LayoutStart | null; after: LayoutStart | null };

export class History {
  private undoList: EditOp[] = [];
  private redoList: EditOp[] = [];

  constructor(private readonly max: () => number) {}

  get canUndo(): boolean {
    return this.undoList.length > 0;
  }

  get canRedo(): boolean {
    return this.redoList.length > 0;
  }

  get size(): number {
    return this.undoList.length;
  }

  push(op: EditOp): void {
    this.undoList.push(freeze(op));
    const m = Math.max(1, this.max());
    if (this.undoList.length > m) this.undoList.splice(0, this.undoList.length - m);
    this.redoList.length = 0;
  }

  /** The op to undo (apply it backwards), moved to the redo list. */
  undo(): EditOp | null {
    const op = this.undoList.pop();
    if (!op) return null;
    this.redoList.push(op);
    return op;
  }

  /** The op to redo (apply it forwards), moved back to the undo list. */
  redo(): EditOp | null {
    const op = this.redoList.pop();
    if (!op) return null;
    this.undoList.push(op);
    return op;
  }

  clear(): void {
    this.undoList.length = 0;
    this.redoList.length = 0;
  }
}

/** Own copies: later edits of the live records never change history. */
function freeze(op: EditOp): EditOp {
  switch (op.kind) {
    case 'add':
    case 'remove':
      return { kind: op.kind, objs: op.objs.map(cloneObj) };
    case 'change':
      return { kind: 'change', before: op.before.map(cloneObj), after: op.after.map(cloneObj) };
    case 'start':
      return {
        kind: 'start',
        before: op.before ? { ...op.before, p: [op.before.p[0], op.before.p[1], op.before.p[2]] } : null,
        after: op.after ? { ...op.after, p: [op.after.p[0], op.after.p[1], op.after.p[2]] } : null,
      };
  }
}
