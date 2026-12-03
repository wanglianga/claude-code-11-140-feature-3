import { applyDiff } from './ops';
import type { OctreeVolume } from './octree';
import type { Diff, HistoryEntry, Selection } from './types';

/**
 * Linear undo/redo history. Each committed entry is one atomic edit (a click,
 * a whole drag stroke merged into one diff, a box, or a scenario phase).
 * Undo/redo reapplies the exact per-cell diff and restores the selection
 * coordinate that was active on that side of the edit.
 */
export class History {
  private past: HistoryEntry[] = [];
  private future: HistoryEntry[] = [];
  private nextId = 1;
  /** Monotonic version counter incremented on every commit/undo/redo. */
  version = 0;
  /** Cap retained entries to bound memory for very long sessions. */
  maxEntries = 400;

  get depth(): number {
    return this.past.length;
  }
  get redoDepth(): number {
    return this.future.length;
  }
  get canUndo(): boolean {
    return this.past.length > 0;
  }
  get canRedo(): boolean {
    return this.future.length > 0;
  }
  get entries(): readonly HistoryEntry[] {
    return this.past;
  }
  get redoEntries(): readonly HistoryEntry[] {
    return this.future;
  }

  commit(
    label: string,
    kind: HistoryEntry['kind'],
    diff: Diff,
    selectionBefore: Selection | null,
    selectionAfter: Selection | null,
  ): HistoryEntry | null {
    if (diff.changes.length === 0) return null;
    this.version++;
    const entry: HistoryEntry = {
      id: this.nextId++,
      label,
      kind,
      diff,
      selectionBefore: selectionBefore ? cloneSelection(selectionBefore) : null,
      selectionAfter: selectionAfter ? cloneSelection(selectionAfter) : null,
      version: this.version,
      timestamp: Date.now(),
    };
    this.past.push(entry);
    if (this.past.length > this.maxEntries) this.past.shift();
    // A new branch after undo discards the redo branch — same project version
    // line; stale async tasks are guarded by the controller version token.
    this.future = [];
    return entry;
  }

  undo(vol: OctreeVolume): HistoryEntry | null {
    const entry = this.past.pop();
    if (!entry) return null;
    applyDiff(vol, entry.diff, 'inverse');
    this.future.push(entry);
    this.version++;
    return entry;
  }

  redo(vol: OctreeVolume): HistoryEntry | null {
    const entry = this.future.pop();
    if (!entry) return null;
    applyDiff(vol, entry.diff, 'forward');
    this.past.push(entry);
    this.version++;
    return entry;
  }

  clear(): void {
    this.past = [];
    this.future = [];
    this.version = 0;
  }
}

export function cloneSelection(s: Selection): Selection {
  return {
    cell: [s.cell[0], s.cell[1], s.cell[2]],
    faceNormal: s.faceNormal ? [s.faceNormal[0], s.faceNormal[1], s.faceNormal[2]] : null,
    materialId: s.materialId,
  };
}
