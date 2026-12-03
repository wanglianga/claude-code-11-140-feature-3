// Core domain types for the voxel tunnel studio.
//
// Coordinate semantics (authoritative):
//   * Work domain edge length S ∈ {32, 64, 128}; the integer cell coordinates
//     are x,y,z ∈ [-S/2, S/2)  (half-open, so S=128 gives -64..63).
//   * Cell (x, y, z) denotes the unit cube [x, x+1) × [y, y+1) × [z, z+1).
//     Its centre is therefore (x+0.5, y+0.5, z+0.5).
//   * Material id 0 means empty; ids >= 1 index the project material table and
//     carry an opaque RGB colour.

export type DomainSize = 32 | 64 | 128;

export const DOMAIN_SIZES: readonly DomainSize[] = [32, 64, 128];

export interface Vec3 {
  0: number;
  1: number;
  2: number;
}

export type Coord3 = [number, number, number];

export interface MaterialDef {
  id: number;
  name: string;
  /** Opaque sRGB colour, components 0..255. */
  rgb: [number, number, number];
}

/** A picked voxel result from a camera ray. */
export interface PickResult {
  /** First solid cell hit, or null when the ray never meets a solid cell. */
  cell: Coord3 | null;
  /**
   * Outward normal of the hit cell's entry face — points back towards the
   * ray origin, i.e. the outer neighbour across that face is cell + normal.
   * When several faces are crossed at the same parameter (edge/corner), the
   * axis is chosen by X > Y > Z priority.
   */
  faceNormal: Coord3 | null;
  /** True when the ray origin itself lies inside a solid cell. */
  originInside: boolean;
  /** The solid cell containing the ray origin when originInside is true. */
  originCell: Coord3 | null;
  /** DDA boundary events / voxel probes performed. */
  probes: number;
  /** Parameter t of the first hit (in ray-direction units). */
  t: number | null;
  /**
   * The coordinate that a single-cell "add" would write to (outer neighbour
   * of the entry face), or null when that neighbour is outside the domain.
   */
  addTarget: Coord3 | null;
  /** Whether addTarget is inside the work domain. */
  addTargetInDomain: boolean;
}

export type SliceAxis = 'x' | 'y' | 'z';

export type ToolId =
  | 'view'
  | 'addCell'
  | 'deleteCell'
  | 'paintCell'
  | 'boxFill'
  | 'boxErase'
  | 'spherePaint'
  | 'sphereErase';

export type EditKind =
  | 'cell-add'
  | 'cell-delete'
  | 'cell-paint'
  | 'box-fill'
  | 'box-erase'
  | 'sphere-paint'
  | 'sphere-erase'
  | 'scenario';

/** Selection remembered across undo/redo (the last picked coordinate). */
export interface Selection {
  cell: Coord3;
  faceNormal?: Coord3 | null;
  /** Material that was active when the selection was made. */
  materialId?: number;
}

/** Compact per-cell change: canonical dense key + old/new material ids. */
export interface CellChange {
  /** Canonical key ((x+O)*S + (y+O))*S + (z+O), O = S/2. */
  k: number;
  from: number;
  to: number;
}

export interface Diff {
  changes: CellChange[];
  /** Number of cells 0 -> nonzero (occupancy added). */
  added: number;
  /** Number of cells nonzero -> 0 (occupancy removed). */
  removed: number;
  /** Number of cells whose nonzero material id changed. */
  recolored: number;
  /** Cells examined by the brush/box traversal (real visit count). */
  visited: number;
  /** Candidate cells rejected because they fall outside the domain. */
  outOfDomain: number;
}

export interface HistoryEntry {
  id: number;
  label: string;
  kind: EditKind;
  diff: Diff;
  selectionBefore: Selection | null;
  selectionAfter: Selection | null;
  /** Monotonic project version this entry was committed at. */
  version: number;
  timestamp: number;
}

/** Serialised octree node: `{ l: mat }` uniform leaf or `{ c: [8 nodes] }`. */
export type SerialNode = { l: number } | { c: SerialNode[] };

export interface ProjectDoc {
  format: 'voxel-tunnel-project';
  formatVersion: 1;
  id: string;
  name: string;
  domain: {
    size: DomainSize;
    coordinateOrigin: Coord3;
    coordinateConvention: string;
  };
  materials: MaterialDef[];
  volume: {
    encoding: 'octree-v1';
    root: SerialNode;
  };
  /**
   * Optional smooth-surface draft definition. Only the generation parameters
   * (threshold q, shell colour, kernel/tetra scheme) are persisted — never the
   * approximated triangles. On reopen the scalar field and mesh are recomputed
   * from the source occupancy, so the draft can never overwrite the project.
   */
  smoothDraft?: {
    enabled: boolean;
    q: number;
    color: [number, number, number];
    kernel: string;
    kernelOffsets: [-1, 0, 1];
    kernelWeights: [0.25, 0.5, 0.25];
    haloLayers: 2;
    tetraScheme: string;
    fieldVersion: number;
  };
  /** FNV-1a-ish checksum over all S^3 material bytes in canonical key order. */
  checksum: number;
  revision: number;
  createdAt: string;
  updatedAt: string;
}
