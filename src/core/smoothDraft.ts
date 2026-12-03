import type { ProjectController } from './controller';
import {
  buildField,
  evaluateNode27,
  propagationHalo,
  residentBytes,
  updateFieldForCell,
  type ScalarField,
} from './smoothField';
import {
  extractIsosurface,
  ExactLevelError,
  type CancelToken,
  type IsoMesh,
} from './isosurface';
import { OctreeVolume } from './octree';
import { applyBox, applySingleCell } from './ops';
import {
  DRAFT_KERNEL_ID,
  DRAFT_TETRA_SCHEME,
  defaultDraftSpec,
  validateDraftSpec,
  type SmoothDraftSpec,
} from './smoothSpec';
import type { Coord3, MaterialDef } from './types';

export {
  DRAFT_KERNEL_ID,
  DRAFT_TETRA_SCHEME,
  defaultDraftSpec,
  validateDraftSpec,
  type SmoothDraftSpec,
};
export { DEFAULT_DRAFT_COLOR } from './smoothSpec';

/**
 * Smooth-surface draft service. The draft is a *separate* object from the
 * voxel project: it owns the scalar field and the current triangle mesh, but
 * never writes back into the octree. Persistence stores only the source
 * occupancy (already in the project), the threshold q and the generation
 * definition — never the approximated triangles.
 */

export interface DraftDiagnostics {
  fieldVersion: number;
  nodesPerAxis: number;
  totalNodes: number;
  residentBytes: number;
  separableMac: number;
  /** Direct 27-tap MAC count for the whole lattice (reference path). */
  directMac: number;
  buildMs: number;
  maxDiffVsDirect: number;
}

export interface GenerationResult {
  mesh: IsoMesh;
  generation: number;
  q: number;
  fieldVersion: number;
}

export class SmoothDraftService {
  private field: ScalarField | null = null;
  private volumeRef: OctreeVolume | null = null;
  private lastSyncedVolumeVersion = -1;
  private mesh: IsoMesh | null = null;
  /** Monotonic generation id; stale results are discarded by the UI. */
  private generation = 0;
  lastError: string | null = null;
  busy = false;

  get currentField(): ScalarField | null {
    return this.field;
  }
  get currentMesh(): IsoMesh | null {
    return this.mesh;
  }
  get currentGeneration(): number {
    return this.generation;
  }

  /** Full rebuild after a project load / when no incremental path exists. */
  rebuildField(vol: OctreeVolume, volumeVersion: number): ScalarField {
    this.field = buildField(vol, 1);
    this.volumeRef = vol;
    this.lastSyncedVolumeVersion = volumeVersion;
    this.mesh = null;
    return this.field;
  }

  /**
   * React to a controller change. A replaced volume (load/new/import) triggers
   * a full rebuild; an ordinary edit applies the history diff's occupancy
   * flips inside the 3x3x3 halo only. Recolor-only edits leave f untouched.
   * Repeated calls at the same volume version are no-ops (q-only re-extractions
   * must not bump the field revision).
   */
  syncWithController(controller: ProjectController): { rebuilt: boolean; flippedCells: number; fieldChanged: boolean } {
    if (this.volumeRef !== controller.vol || !this.field) {
      this.rebuildField(controller.vol, controller.volumeVersion);
      return { rebuilt: true, flippedCells: 0, fieldChanged: true };
    }
    if (this.lastSyncedVolumeVersion === controller.volumeVersion) {
      return { rebuilt: false, flippedCells: 0, fieldChanged: false };
    }
    const entry = controller.history.entries[controller.history.depth - 1];
    let flippedCells = 0;
    const before = this.field.fieldVersion;
    if (entry) {
      const seen = new Set<number>();
      for (const ch of entry.diff.changes) {
        if (seen.has(ch.k)) continue;
        seen.add(ch.k);
        const occupied = ch.to !== 0;
        const wasOccupied = ch.from !== 0;
        if (occupied === wasOccupied) continue; // recolor: occupancy unchanged
        const size = controller.vol.size;
        const O = size / 2;
        const z = ch.k % size;
        const t = Math.floor(ch.k / size);
        const y = t % size;
        const x = Math.floor(t / size);
        const cell: Coord3 = [x - O, y - O, z - O];
        updateFieldForCell(this.field, cell, occupied);
        flippedCells++;
      }
    }
    this.lastSyncedVolumeVersion = controller.volumeVersion;
    return { rebuilt: false, flippedCells, fieldChanged: this.field.fieldVersion !== before };
  }

  /**
   * Dry-run a single-cell occupancy flip and report the exact propagation
   * region. Does NOT mutate the field: flips, recomputes the halo, compares,
   * then restores every byte and value.
   */
  previewPropagation(cell: Coord3, occupied: boolean): {
    haloLo: Coord3;
    haloHi: Coord3;
    haloNodes: number;
    changedNodes: Coord3[];
    macOps: number;
  } | null {
    if (!this.field) return null;
    const field = this.field;
    const [ni, nj, nk] = field.cellToNode(cell[0], cell[1], cell[2]);
    const N = field.nodes;
    if (ni < 0 || nj < 0 || nk < 0 || ni >= N || nj >= N || nk >= N) return null;
    const nodeIndex = field.idx(ni, nj, nk);
    const savedOcc = field.occupancy[nodeIndex];
    const halo = propagationHalo(N, ni, nj, nk);
    const savedValues = new Float64Array(halo.nodeCount);
    let p = 0;
    for (let i = halo.lo[0]; i <= halo.hi[0]; i++) {
      for (let j = halo.lo[1]; j <= halo.hi[1]; j++) {
        for (let k = halo.lo[2]; k <= halo.hi[2]; k++) {
          savedValues[p++] = field.values[field.idx(i, j, k)];
        }
      }
    }
    const result = updateFieldForCell(field, cell, occupied);
    // Restore exactly.
    field.occupancy[nodeIndex] = savedOcc;
    p = 0;
    for (let i = halo.lo[0]; i <= halo.hi[0]; i++) {
      for (let j = halo.lo[1]; j <= halo.hi[1]; j++) {
        for (let k = halo.lo[2]; k <= halo.hi[2]; k++) {
          field.values[field.idx(i, j, k)] = savedValues[p++];
        }
      }
    }
    field.fieldVersion--; // undo the version bump from the dry run
    return {
      haloLo: halo.lo,
      haloHi: halo.hi,
      haloNodes: halo.nodeCount,
      changedNodes: result.changedNodes,
      macOps: result.macOps,
    };
  }

  diagnostics(): DraftDiagnostics | null {
    if (!this.field) return null;
    const field = this.field;
    // Reference direct-27 evaluation over the same lattice.
    const direct: number[] = [];
    let directMac = 0;
    const N = field.nodes;
    for (let i = 0; i < N; i++) {
      for (let j = 0; j < N; j++) {
        for (let k = 0; k < N; k++) {
          direct.push(evaluateNode27(field.occupancy, N, i, j, k));
          // Count only taps that landed inside the lattice.
          directMac += countInnerTaps(N, i, j, k);
        }
      }
    }
    let maxDiff = 0;
    for (let i = 0; i < direct.length; i++) {
      const d = Math.abs(direct[i] - field.values[i]);
      if (d > maxDiff) maxDiff = d;
    }
    return {
      fieldVersion: field.fieldVersion,
      nodesPerAxis: N,
      totalNodes: N ** 3,
      residentBytes: residentBytes(field),
      separableMac: field.macOps,
      directMac,
      buildMs: field.buildMs,
      maxDiffVsDirect: maxDiff,
    };
  }

  /**
   * Run an extraction. Each call gets a fresh generation id; when a newer
   * generation exists by the time it resolves (or the token was cancelled),
   * the result is rejected and the previous mesh stays on screen. Throws
   * ExactLevelError when f === q at any node — the caller must change q.
   */
  async generate(
    q: number,
    cancel: CancelToken,
    onProgress?: (done: number, total: number) => void,
  ): Promise<GenerationResult> {
    if (!this.field) throw new Error('标量场尚未建立');
    const generation = ++this.generation;
    this.busy = true;
    this.lastError = null;
    try {
      const mesh = await extractIsosurface(this.field, q, {
        cancel,
        onProgress,
      });
      if (cancel.cancelled || generation !== this.generation) {
        return { mesh, generation, q, fieldVersion: this.field.fieldVersion };
      }
      this.mesh = mesh;
      return { mesh, generation, q, fieldVersion: this.field.fieldVersion };
    } catch (e) {
      if (e instanceof ExactLevelError) this.lastError = e.message;
      throw e;
    } finally {
      if (generation === this.generation) this.busy = false;
    }
  }

  /** Bump the generation so any in-flight result is treated as stale. */
  invalidate(): number {
    return ++this.generation;
  }
}

function countInnerTaps(N: number, i: number, j: number, k: number): number {
  let taps = 0;
  for (let a = -1; a <= 1; a++) {
    if (i + a < 0 || i + a >= N) continue;
    for (let b = -1; b <= 1; b++) {
      if (j + b < 0 || j + b >= N) continue;
      for (let c = -1; c <= 1; c++) {
        if (k + c < 0 || k + c >= N) continue;
        taps++;
      }
    }
  }
  return taps;
}

// ---------------------------------------------------------------------------
// The four mandated validation scenes. Each runs the exact same field +
// extraction pipeline on a fresh volume and reports the ACTUAL connected
// components and enclosed volume, so smoothing-induced merging or thin-slab
// disappearance is shown rather than assumed.
// ---------------------------------------------------------------------------

export interface ValidationSceneReport {
  key: string;
  label: string;
  size: number;
  occupiedCells: number;
  q: number;
  triangles: number;
  vertices: number;
  components: number;
  boundaryEdges: number;
  shellVolume: number;
  /** Occupied volume in unit-cubed units, for the shrink comparison. */
  occupiedVolume: number;
  note: string;
  rejected: boolean;
  error?: string;
}

function occupiedCount(vol: OctreeVolume): number {
  return vol.stats().occupiedCells;
}

async function runScene(
  key: string,
  label: string,
  size: 32 | 64,
  q: number,
  build: (vol: OctreeVolume) => void,
  note: string,
): Promise<ValidationSceneReport> {
  const vol = new OctreeVolume(size);
  build(vol);
  const field = buildField(vol, 1);
  const base: ValidationSceneReport = {
    key,
    label,
    size,
    occupiedCells: occupiedCount(vol),
    q,
    triangles: 0,
    vertices: 0,
    components: 0,
    boundaryEdges: 0,
    shellVolume: 0,
    occupiedVolume: occupiedCount(vol),
    note,
    rejected: false,
  };
  try {
    const mesh = await extractIsosurface(field, q, { chunkBlocks: 1024 });
    return {
      ...base,
      triangles: mesh.triangleCount,
      vertices: mesh.vertexCount,
      components: mesh.components,
      boundaryEdges: mesh.boundaryEdges,
      shellVolume: mesh.volume,
    };
  } catch (e) {
    return { ...base, rejected: true, error: e instanceof Error ? e.message : String(e) };
  }
}

export function validationScenes(_q: number): Array<{
  key: string;
  label: string;
  size: 32 | 64;
  build: (vol: OctreeVolume) => void;
  note: string;
}> {
  return [
    {
      key: 'solid-box',
      label: '实心盒 8³',
      size: 32,
      build: (vol) => applyBox(vol, [-4, -4, -4], [4, 4, 4], 1),
      note: '单连通外壳；平滑把棱角收圆，壳内体积应略小于 512 格体积。',
    },
    {
      key: 'thin-slab',
      label: '薄片（单格厚 5×5 板 + 孤立单格）',
      size: 32,
      build: (vol) => {
        applyBox(vol, [-6, 0, -2], [-1, 5, -1], 1); // 5x5x1 slab, interior f peaks at 0.5
        applySingleCell(vol, [4, 0, 0], 1); // isolated cell: max f = 0.125
      },
      note: '孤立单格峰值 f=0.5³=0.125 < q 时被完全吃掉；5×5 单格板在 q=0.37 保留、q>0.5 消失，壳体积明显小于 25 格。',
    },
    {
      key: 'two-boxes',
      label: '双分离盒（远距 2 空格 + 近距 1 空格各一对）',
      size: 64,
      build: (vol) => {
        // Far pair: cells -20..-15 and -12..-7, gap cells -14,-13 (2 empty).
        applyBox(vol, [-20, -4, -4], [-14, 2, 2], 1);
        applyBox(vol, [-12, -4, -4], [-6, 2, 2], 1);
        // Near pair: cells 6..9 and 11..14, gap cell 10 (1 empty) -> bridge.
        applyBox(vol, [6, -4, -4], [10, 2, 2], 1);
        applyBox(vol, [11, -4, -4], [15, 2, 2], 1);
      },
      note: '远距对应为 2 个连通分量；近距对被晕圈搭桥合并为 1 个分量——平滑不保拓扑。',
    },
    {
      key: 'diagonal-stairs',
      label: '跨内部计算块的斜阶梯',
      size: 64,
      build: (vol) => {
        // 16-step stair crossing 32/16/8-sized octree block boundaries.
        for (let t = 0; t < 16; t++) {
          applyBox(vol, [-16 + t, -16 + t, -4], [-15 + t, -15 + t, 4], 1);
        }
      },
      note: '阶梯跨越多个八叉树计算块；水密网格要求 boundaryEdges=0，相邻块无裂缝。',
    },
  ];
}

export async function runValidationScenes(q: number): Promise<ValidationSceneReport[]> {
  const out: ValidationSceneReport[] = [];
  for (const s of validationScenes(q)) {
    out.push(await runScene(s.key, s.label, s.size, q, s.build, s.note));
  }
  return out;
}

/** Material table is irrelevant to the field: prove a recolor never changes f. */
export function recolorDoesNotChangeField(vol: OctreeVolume, materials: MaterialDef[]): { same: boolean; maxDiff: number } {
  void materials;
  const fieldA = buildField(vol, 1);
  const clone = new OctreeVolume(vol.size);
  // Recreate the same occupancy with a different non-empty material id.
  vol.forEachSolidLeaf((leaf) => {
    for (let x = leaf.x; x < leaf.x + leaf.size; x++) {
      for (let y = leaf.y; y < leaf.y + leaf.size; y++) {
        for (let z = leaf.z; z < leaf.z + leaf.size; z++) {
          clone.setCell(x, y, z, (vol.get(x, y, z) % 11) + 2);
        }
      }
    }
  });
  clone.compact();
  const fieldB = buildField(clone, 1);
  let maxDiff = 0;
  for (let i = 0; i < fieldA.values.length; i++) {
    maxDiff = Math.max(maxDiff, Math.abs(fieldA.values[i] - fieldB.values[i]));
  }
  return { same: maxDiff === 0, maxDiff };
}
