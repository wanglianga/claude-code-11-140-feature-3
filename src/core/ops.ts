import { coordOfKey, keyOf } from './coords';
import type { Coord3, Diff } from './types';

/**
 * Minimal storage interface shared by the octree and a dense reference store
 * (the latter used by the cell-by-cell verification suite).
 */
export interface VoxelStore {
  readonly size: number;
  get(x: number, y: number, z: number): number;
  setCell(x: number, y: number, z: number, mat: number): boolean;
  compact?(): number;
}

/**
 * Editing operations. Every mutating operation returns a `Diff` recording the
 * exact per-cell old/new materials plus real traversal counters, so a whole
 * stroke/box/sphere dab sequence is one atomic undo entry.
 */

export function emptyDiff(): Diff {
  return { changes: [], added: 0, removed: 0, recolored: 0, visited: 0, outOfDomain: 0 };
}

/**
 * Apply one material write to a cell and append a change record when the
 * material actually changes. Returns true when the cell changed.
 */
function writeCell(
  vol: VoxelStore,
  diff: Diff,
  x: number,
  y: number,
  z: number,
  mat: number,
): boolean {
  const size = vol.size;
  // Count every candidate cell the brush visits, including out-of-domain ones.
  diff.visited++;
  const lo = -size / 2;
  const hi = size / 2;
  if (x < lo || x >= hi || y < lo || y >= hi || z < lo || z >= hi) {
    diff.outOfDomain++;
    return false;
  }
  const from = vol.get(x, y, z);
  if (from === mat) return false;
  const ok = vol.setCell(x, y, z, mat);
  if (!ok) {
    diff.outOfDomain++;
    return false;
  }
  diff.changes.push({ k: keyOf(size, x, y, z), from, to: mat });
  if (from === 0 && mat !== 0) diff.added++;
  else if (from !== 0 && mat === 0) diff.removed++;
  else diff.recolored++;
  return true;
}

/**
 * Fill/erase a half-open integer box `[lo, hi)³`-style per axis.
 * `mat === 0` is box excavation. The range is interpreted exactly as given
 * (callers build it from drag corners via boxBoundsFromCells).
 */
export function applyBox(
  vol: VoxelStore,
  lo: Coord3,
  hi: Coord3,
  mat: number,
): Diff {
  const diff = emptyDiff();
  const [x0, y0, z0] = lo;
  const [x1, y1, z1] = hi;
  for (let x = x0; x < x1; x++) {
    for (let y = y0; y < y1; y++) {
      for (let z = z0; z < z1; z++) {
        writeCell(vol, diff, x, y, z, mat);
      }
    }
  }
  vol.compact?.();
  return diff;
}

/**
 * Spherical brush. A cell (x,y,z) (unit cube with centre (x+0.5,...)) is
 * included iff the distance from its centre to the given centre is <= radius.
 * No screen pixels are involved. `center` is in world cell-centre coordinates
 * (typically the targeted cell centre). Radius may be fractional.
 */
export function applySphere(
  vol: VoxelStore,
  center: Coord3,
  radius: number,
  mat: number,
): Diff {
  const diff = emptyDiff();
  const [cx, cy, cz] = center;
  const r2 = radius * radius;
  // Conservative integer candidate range over cell coordinates.
  const xMin = Math.floor(cx - radius - 0.5);
  const xMax = Math.ceil(cx + radius - 0.5);
  const yMin = Math.floor(cy - radius - 0.5);
  const yMax = Math.ceil(cy + radius - 0.5);
  const zMin = Math.floor(cz - radius - 0.5);
  const zMax = Math.ceil(cz + radius - 0.5);
  for (let x = xMin; x <= xMax; x++) {
    const dx = x + 0.5 - cx;
    for (let y = yMin; y <= yMax; y++) {
      const dy = y + 0.5 - cy;
      for (let z = zMin; z <= zMax; z++) {
        const dz = z + 0.5 - cz;
        if (dx * dx + dy * dy + dz * dz <= r2 + 1e-12) {
          writeCell(vol, diff, x, y, z, mat);
        }
      }
    }
  }
  vol.compact?.();
  return diff;
}

/** Write exactly one cell (single-cell add/delete/paint). No compaction needed
 *  for correctness, but compact keeps the tree merge statistics honest. */
export function applySingleCell(
  vol: VoxelStore,
  cell: Coord3,
  mat: number,
  compact = true,
): Diff {
  const diff = emptyDiff();
  writeCell(vol, diff, cell[0], cell[1], cell[2], mat);
  if (compact) vol.compact?.();
  return diff;
}

/**
 * Merge several dabs (e.g. a dragged sphere stroke) into one atomic diff.
 * The volume is mutated directly by each dab; `mergeDiffs` combines records so
 * undo restores the pre-stroke materials for every touched cell.
 */
export function mergeDiffs(diffs: Diff[]): Diff {
  const merged = emptyDiff();
  // First record per key wins for `from`; last record wins for `to`.
  const byKey = new Map<number, CellChangeLike>();
  for (const d of diffs) {
    merged.visited += d.visited;
    merged.outOfDomain += d.outOfDomain;
    for (const ch of d.changes) {
      const existing = byKey.get(ch.k);
      if (existing) {
        existing.to = ch.to;
      } else {
        byKey.set(ch.k, { k: ch.k, from: ch.from, to: ch.to });
      }
    }
  }
  for (const ch of byKey.values()) {
    if (ch.from === ch.to) continue;
    merged.changes.push({ k: ch.k, from: ch.from, to: ch.to });
    if (ch.from === 0 && ch.to !== 0) merged.added++;
    else if (ch.from !== 0 && ch.to === 0) merged.removed++;
    else merged.recolored++;
  }
  return merged;
}

interface CellChangeLike {
  k: number;
  from: number;
  to: number;
}

/** Apply a diff forward (redo) or inverse (undo) to the volume. */
export function applyDiff(vol: VoxelStore, diff: Diff, direction: 'forward' | 'inverse'): void {
  for (const ch of diff.changes) {
    const [x, y, z] = coordOfKey(vol.size, ch.k);
    vol.setCell(x, y, z, direction === 'forward' ? ch.to : ch.from);
  }
  vol.compact?.();
}

/** Number of cells a sphere brush would include (pure, for UI previews/tests). */
export function sphereIncludedCells(
  size: number,
  center: Coord3,
  radius: number,
): Coord3[] {
  const out: Coord3[] = [];
  const [cx, cy, cz] = center;
  const r2 = radius * radius;
  const lo = -size / 2;
  const hi = size / 2;
  const xMin = Math.max(lo, Math.floor(cx - radius - 0.5));
  const xMax = Math.min(hi - 1, Math.ceil(cx + radius - 0.5));
  const yMin = Math.max(lo, Math.floor(cy - radius - 0.5));
  const yMax = Math.min(hi - 1, Math.ceil(cy + radius - 0.5));
  const zMin = Math.max(lo, Math.floor(cz - radius - 0.5));
  const zMax = Math.min(hi - 1, Math.ceil(cz + radius - 0.5));
  for (let x = xMin; x <= xMax; x++) {
    const dx = x + 0.5 - cx;
    for (let y = yMin; y <= yMax; y++) {
      const dy = y + 0.5 - cy;
      for (let z = zMin; z <= zMax; z++) {
        const dz = z + 0.5 - cz;
        if (dx * dx + dy * dy + dz * dz <= r2 + 1e-12) out.push([x, y, z]);
      }
    }
  }
  return out;
}
