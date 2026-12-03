import type { OctreeVolume } from './octree';
import type { Coord3, DomainSize } from './types';

/**
 * Independent smooth-surface draft — scalar field layer.
 *
 * The draft never touches the source voxel volume. It samples the occupancy
 * field b at every voxel-cell centre (x+0.5, y+0.5, z+0.5):
 *
 *   b(i,j,k) = 1  when the cell material is non-empty, else 0
 *
 * Colour / material brightness never participates — only occupancy. Samples
 * outside the work domain read 0. One smoothing pass is the separable 27-tap
 * product kernel with per-axis offsets -1,0,+1 and weights 1/4,1/2,1/4:
 *
 *   f(i,j,k) = Σ_{a,b,c ∈ {-1,0,1}} w[a] w[b] w[c] · b(i+a,j+b,k+c)
 *
 * Weights sum to 1 on every axis but border neighbourhoods are deliberately
 * NOT renormalised: the two outer zero-sample layers (the "halo") shrink the
 * field towards 0 at the domain border, exactly as the brief requires.
 *
 * The sampled node lattice covers the source domain plus TWO zero layers on
 * each side, so node indices run 0..S+3 (N = S+4 nodes per axis) and node
 * (i,j,k) sits at the centre of source cell (i-2, j-2, k-2).
 */

/** Offsets and weights of the one-dimensional smoothing kernel (index 0..2). */
export const KERNEL_OFFSETS = [-1, 0, 1] as const;
export const KERNEL_WEIGHTS = [0.25, 0.5, 0.25] as const;
/** Number of outer zero-sample layers on each side of the source domain. */
export const HALO_LAYERS = 2;
/** Default isovalue (user threshold q lives in (0,1)). */
export const DEFAULT_ISO_Q = 0.37;

export function clampQ(q: number): number {
  if (!Number.isFinite(q)) return DEFAULT_ISO_Q;
  // Keep q strictly inside (0,1); endpoints would put the surface on constant
  // zero/one regions and are not meaningful drafts.
  return Math.min(1 - 1e-6, Math.max(1e-6, q));
}

/**
 * Dense scalar field over the padded node lattice. `values` holds f at every
 * node in canonical order (i major, then j, then k); `occupancy` holds the
 * binary b samples in the same order. Both arrays are (S+4)^3 long — the
 * resident intermediate data the brief asks us to display.
 */
export class ScalarField {
  readonly size: DomainSize;
  /** Nodes per axis = S + 2*HALO_LAYERS. */
  readonly nodes: number;
  readonly occupancy: Uint8Array;
  readonly values: Float64Array;
  /** Monotonic field revision: rebuilds on occupancy changes, never on q. */
  fieldVersion: number;
  /** Multiply-accumulate operations actually performed by the chosen build. */
  macOps: number;
  /** Build path used, for the diagnostics panel. */
  buildPath: 'separable' | 'direct27';
  buildMs: number;

  constructor(size: DomainSize, fieldVersion = 1) {
    this.size = size;
    this.nodes = size + HALO_LAYERS * 2;
    const n3 = this.nodes ** 3;
    this.occupancy = new Uint8Array(n3);
    this.values = new Float64Array(n3);
    this.fieldVersion = fieldVersion;
    this.macOps = 0;
    this.buildPath = 'separable';
    this.buildMs = 0;
  }

  /** Canonical flat index of node (i,j,k). */
  idx(i: number, j: number, k: number): number {
    return (i * this.nodes + j) * this.nodes + k;
  }

  /** Node indices -> source cell coordinates (may be outside the domain). */
  nodeToCell(i: number, j: number, k: number): Coord3 {
    const O = this.size / 2;
    return [i - HALO_LAYERS - O, j - HALO_LAYERS - O, k - HALO_LAYERS - O];
  }

  /** Source cell coordinates -> node indices (valid even outside the domain). */
  cellToNode(x: number, y: number, z: number): Coord3 {
    const O = this.size / 2;
    return [x + HALO_LAYERS + O, y + HALO_LAYERS + O, z + HALO_LAYERS + O];
  }

  /** World position of node (i,j,k): centre of its source cell. */
  nodeWorld(i: number, j: number, k: number): Coord3 {
    const [x, y, z] = this.nodeToCell(i, j, k);
    return [x + 0.5, y + 0.5, z + 0.5];
  }

  f(i: number, j: number, k: number): number {
    return this.values[this.idx(i, j, k)];
  }

  b(i: number, j: number, k: number): number {
    if (i < 0 || j < 0 || k < 0 || i >= this.nodes || j >= this.nodes || k >= this.nodes) return 0;
    return this.occupancy[this.idx(i, j, k)];
  }
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

/**
 * Sample the binary occupancy lattice (non-empty material => 1; empty and
 * out-of-domain => 0). Colour ids are reduced to occupancy only — brightness
 * never enters the field.
 */
export function sampleOccupancy(vol: OctreeVolume): Uint8Array {
  const S = vol.size;
  const N = S + HALO_LAYERS * 2;
  const O = S / 2;
  const occ = new Uint8Array(N ** 3);
  for (let ix = 0; ix < S; ix++) {
    const x = ix - O;
    for (let iy = 0; iy < S; iy++) {
      const y = iy - O;
      for (let iz = 0; iz < S; iz++) {
        if (vol.get(x, y, iz - O) !== 0) {
          const i = ix + HALO_LAYERS;
          const j = iy + HALO_LAYERS;
          const k = iz + HALO_LAYERS;
          occ[(i * N + j) * N + k] = 1;
        }
      }
    }
  }
  return occ;
}

/**
 * Separable three-pass smoothing. Each pass convolves one axis with
 * (1/4, 1/2, 1/4); missing neighbours read the zero-padded boundary without
 * renormalisation. Returns the f array and the real MAC count (three
 * multiply-accumulates per node per pass).
 */
export function smoothSeparable(occ: Uint8Array, N: number): { values: Float64Array; macOps: number } {
  const W = KERNEL_WEIGHTS;
  let src: ArrayLike<number> = occ;
  let macOps = 0;

  const pass = (axis: 0 | 1 | 2): Float64Array => {
    const out = new Float64Array(N ** 3);
    const stride = axis === 0 ? N * N : axis === 1 ? N : 1;
    for (let i = 0; i < N; i++) {
      for (let j = 0; j < N; j++) {
        for (let k = 0; k < N; k++) {
          const base = (i * N + j) * N + k;
          const c = axis === 0 ? i : axis === 1 ? j : k;
          const v0 = c > 0 ? src[base - stride] : 0;
          const v2 = c < N - 1 ? src[base + stride] : 0;
          out[base] = W[0] * v0 + W[1] * src[base] + W[2] * v2;
          macOps += 3;
        }
      }
    }
    return out;
  };

  let tmp = pass(0);
  src = tmp;
  tmp = pass(1);
  src = tmp;
  tmp = pass(2);
  return { values: tmp, macOps };
}

/**
 * Direct 27-tap evaluation of f at a single node. Used both as the reference
 * implementation in tests (agrees with the separable path within 1e-10) and
 * for cheap local recomputation inside the 3x3x3 propagation halo.
 */
export function evaluateNode27(occ: ArrayLike<number>, N: number, i: number, j: number, k: number): number {
  const W = KERNEL_WEIGHTS;
  let sum = 0;
  for (let a = 0; a < 3; a++) {
    const ia = i + a - 1;
    if (ia < 0 || ia >= N) continue;
    const wa = W[a];
    for (let b = 0; b < 3; b++) {
      const jb = j + b - 1;
      if (jb < 0 || jb >= N) continue;
      const wb = W[b];
      const rowBase = (ia * N + jb) * N;
      for (let c = 0; c < 3; c++) {
        const kc = k + c - 1;
        if (kc < 0 || kc >= N) continue;
        sum += wa * wb * W[c] * occ[rowBase + kc];
      }
    }
  }
  return sum;
}

/** Full direct-27 build (diagnostics/tests): every node, all 27 taps. */
export function smoothDirect27(occ: Uint8Array, N: number): { values: Float64Array; macOps: number } {
  const values = new Float64Array(N ** 3);
  let macOps = 0;
  for (let i = 0; i < N; i++) {
    for (let j = 0; j < N; j++) {
      for (let k = 0; k < N; k++) {
        const idx = (i * N + j) * N;
        let sum = 0;
        for (let a = 0; a < 3; a++) {
          const ia = i + a - 1;
          if (ia < 0 || ia >= N) continue;
          for (let b = 0; b < 3; b++) {
            const jb = j + b - 1;
            if (jb < 0 || jb >= N) continue;
            const rowBase = (ia * N + jb) * N;
            for (let c = 0; c < 3; c++) {
              const kc = k + c - 1;
              if (kc < 0 || kc >= N) continue;
              sum += KERNEL_WEIGHTS[a] * KERNEL_WEIGHTS[b] * KERNEL_WEIGHTS[c] * occ[rowBase + kc];
              macOps++;
            }
          }
        }
        values[idx + k] = sum;
      }
    }
  }
  return { values, macOps };
}

/** Build a fresh field from a volume (separable path; resident intermediates). */
export function buildField(vol: OctreeVolume, fieldVersion = 1): ScalarField {
  const t0 = nowMs();
  const field = new ScalarField(vol.size, fieldVersion);
  field.occupancy.set(sampleOccupancy(vol));
  const { values, macOps } = smoothSeparable(field.occupancy, field.nodes);
  field.values.set(values);
  field.macOps = macOps;
  field.buildPath = 'separable';
  field.buildMs = nowMs() - t0;
  return field;
}

/** Inclusive node-index box of f values a single occupancy change can touch. */
export interface HaloBox {
  lo: Coord3;
  hi: Coord3; // inclusive
  nodeCount: number;
}

/**
 * Propagation region for flipping one source cell at node (i,j,k): f is a
 * radius-1 neighbourhood average, so only nodes within one lattice step on
 * each axis (a 3x3x3 block, clipped to the padded lattice) can change. The
 * brief calls this the halo; everything outside it is provably untouched.
 */
export function propagationHalo(N: number, i: number, j: number, k: number): HaloBox {
  const lo: Coord3 = [Math.max(0, i - 1), Math.max(0, j - 1), Math.max(0, k - 1)];
  const hi: Coord3 = [Math.min(N - 1, i + 1), Math.min(N - 1, j + 1), Math.min(N - 1, k + 1)];
  const nodeCount = (hi[0] - lo[0] + 1) * (hi[1] - lo[1] + 1) * (hi[2] - lo[2] + 1);
  return { lo, hi, nodeCount };
}

/**
 * Apply one occupancy flip to an existing field and recompute ONLY its 3x3x3
 * halo via direct 27-tap evaluation. Returns the affected node indices so the
 * UI can show the real propagation region. Threshold q is irrelevant here:
 * occupancy changes rebuild f, q changes never do.
 */
export function updateFieldForCell(
  field: ScalarField,
  cell: Coord3,
  occupied: boolean,
): { halo: HaloBox; changedNodes: Coord3[]; macOps: number } {
  const [ni, nj, nk] = field.cellToNode(cell[0], cell[1], cell[2]);
  const N = field.nodes;
  if (ni < 0 || nj < 0 || nk < 0 || ni >= N || nj >= N || nk >= N) {
    return { halo: { lo: [0, 0, 0], hi: [-1, -1, -1], nodeCount: 0 }, changedNodes: [], macOps: 0 };
  }
  field.occupancy[field.idx(ni, nj, nk)] = occupied ? 1 : 0;
  const halo = propagationHalo(N, ni, nj, nk);
  const changedNodes: Coord3[] = [];
  let macOps = 0;
  for (let i = halo.lo[0]; i <= halo.hi[0]; i++) {
    for (let j = halo.lo[1]; j <= halo.hi[1]; j++) {
      for (let k = halo.lo[2]; k <= halo.hi[2]; k++) {
        const before = field.values[field.idx(i, j, k)];
        const after = evaluateNode27(field.occupancy, N, i, j, k);
        macOps += 27;
        if (after !== before) changedNodes.push([i, j, k]);
        field.values[field.idx(i, j, k)] = after;
      }
    }
  }
  field.fieldVersion++;
  return { halo, changedNodes, macOps };
}

/** Maximum absolute difference between two same-shaped fields (1e-10 gate). */
export function maxFieldDifference(a: Float64Array, b: Float64Array): number {
  let max = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const d = Math.abs(a[i] - b[i]);
    if (d > max) max = d;
  }
  return max;
}

/** Resident intermediate data size in bytes (occupancy bytes + f64 values). */
export function residentBytes(field: ScalarField): number {
  return field.occupancy.byteLength + field.values.byteLength;
}

/** Count f nodes exactly equal to q (must be 0 for a draft to be accepted). */
export function countNodesEqualTo(field: ScalarField, q: number): number {
  let hits = 0;
  for (let i = 0; i < field.values.length; i++) {
    if (field.values[i] === q) hits++;
  }
  return hits;
}

/** Locate up to `limit` nodes whose f is exactly q (for the rejection message). */
export function findNodesEqualTo(field: ScalarField, q: number, limit = 8): Coord3[] {
  const out: Coord3[] = [];
  const N = field.nodes;
  for (let i = 0; i < N && out.length < limit; i++) {
    for (let j = 0; j < N && out.length < limit; j++) {
      for (let k = 0; k < N && out.length < limit; k++) {
        if (field.values[field.idx(i, j, k)] === q) out.push([i, j, k]);
      }
    }
  }
  return out;
}
