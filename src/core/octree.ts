import { coordOfKey, fnv1a32, inDomain, keyOf } from './coords';
import type { Coord3, DomainSize, SerialNode } from './types';

/**
 * Uniform-leaf mergeable octree over the cubic work domain.
 *
 * Invariants:
 *  - The root cube is exactly [-S/2, S/2)^3 with edge S ∈ {32,64,128}.
 *  - Every internal node has exactly 8 children partitioning its cube; the
 *    child index is `(dx << 2) | (dy << 1) | dz`, dx/dy/dz = 1 for the upper
 *    half along that axis. This ordering matches canonical dense key order
 *    (x major, then y, then z).
 *  - Every leaf is uniform: `mat === 0` is a uniform empty region, any other
 *    id is a uniform opaque material region. Adjacent equal-material leaves
 *    are merged back by `compact()`.
 *  - Unit leaves (size 1) correspond one-to-one with integer cells.
 */

export interface OctLeaf {
  kind: 'leaf';
  x: number;
  y: number;
  z: number;
  size: number;
  mat: number;
}

export interface OctInternal {
  kind: 'internal';
  x: number;
  y: number;
  z: number;
  size: number;
  children: OctNode[];
}

export type OctNode = OctLeaf | OctInternal;

export interface OctreeStats {
  size: DomainSize;
  /** Real dense-equivalent resident slots: S^3 material bytes. */
  residentSlots: number;
  /** Live octree nodes (internal + leaves) right now. */
  liveNodes: number;
  leafNodes: number;
  internalNodes: number;
  /** Cells whose material != 0, counted from leaf volumes. */
  occupiedCells: number;
  emptyCells: number;
  /** Cumulative node splits performed since construction/load. */
  splitCount: number;
  /** Cumulative 8-child -> uniform-leaf merges performed. */
  mergeCount: number;
}

export class ProjectImportError extends Error {
  constructor(message: string, public readonly path: string) {
    super(message);
    this.name = 'ProjectImportError';
  }
}

export function octantIndex(
  nx: number,
  ny: number,
  nz: number,
  half: number,
  x: number,
  y: number,
  z: number,
): number {
  const dx = x >= nx + half ? 1 : 0;
  const dy = y >= ny + half ? 1 : 0;
  const dz = z >= nz + half ? 1 : 0;
  return (dx << 2) | (dy << 1) | dz;
}

export class OctreeVolume {
  readonly size: DomainSize;
  readonly root: OctNode;
  splitCount = 0;
  mergeCount = 0;

  constructor(size: DomainSize, initialMat = 0) {
    this.size = size;
    const o = -size / 2;
    this.root = { kind: 'leaf', x: o, y: o, z: o, size, mat: initialMat };
  }

  /** Material of cell (x,y,z); out-of-domain coordinates read as empty (0). */
  get(x: number, y: number, z: number): number {
    if (!inDomain(this.size, x, y, z)) return 0;
    let n: OctNode = this.root;
    while (n.kind === 'internal') {
      const half = n.size / 2;
      n = n.children[octantIndex(n.x, n.y, n.z, half, x, y, z)];
    }
    return n.mat;
  }

  getTuple(c: Coord3): number {
    return this.get(c[0], c[1], c[2]);
  }

  getByKey(k: number): number {
    const [x, y, z] = coordOfKey(this.size, k);
    return this.get(x, y, z);
  }

  /**
   * Write one cell, splitting uniform leaves down to unit leaves as needed.
   * Returns false when the coordinate is outside the work domain (no write).
   * Does not merge; call `compact()` after a batch of edits.
   */
  setCell(x: number, y: number, z: number, mat: number): boolean {
    if (!inDomain(this.size, x, y, z)) return false;
    let n: OctNode = this.root;
    while (n.kind === 'internal') {
      const half = n.size / 2;
      n = n.children[octantIndex(n.x, n.y, n.z, half, x, y, z)];
    }
    while (n.size > 1) {
      const parent = n as OctLeaf;
      const kids = this.splitLeaf(parent);
      const half = parent.size / 2;
      n = kids[octantIndex(parent.x, parent.y, parent.z, half, x, y, z)];
    }
    const leaf = n as OctLeaf;
    leaf.mat = mat;
    return true;
  }

  setByKey(k: number, mat: number): boolean {
    const [x, y, z] = coordOfKey(this.size, k);
    return this.setCell(x, y, z, mat);
  }

  /** Split a uniform leaf into 8 uniform children; counts one real split. */
  private splitLeaf(leaf: OctLeaf): OctNode[] {
    const half = leaf.size / 2;
    const kids: OctNode[] = [];
    for (let i = 0; i < 8; i++) {
      const dx = (i >> 2) & 1;
      const dy = (i >> 1) & 1;
      const dz = i & 1;
      kids.push({
        kind: 'leaf',
        x: leaf.x + dx * half,
        y: leaf.y + dy * half,
        z: leaf.z + dz * half,
        size: half,
        mat: leaf.mat,
      });
    }
    const internal: OctInternal = {
      kind: 'internal',
      x: leaf.x,
      y: leaf.y,
      z: leaf.z,
      size: leaf.size,
      children: kids,
    };
    // Replace the leaf in its parent is handled by the caller via the returned
    // kids; but the root case needs root replacement. We mutate via a trick:
    // callers always hold `n` which may be root or a child referenced by its
    // parent. To keep references stable we instead convert in place.
    Object.assign(leaf, internal);
    this.splitCount++;
    return kids;
  }

  /**
   * Bottom-up merge of every internal node whose 8 children are uniform leaves
   * with the same material. Cascades upwards in one pass. Returns merge count.
   */
  compact(): number {
    let merges = 0;
    const walk = (n: OctNode): void => {
      if (n.kind === 'leaf') return;
      for (const ch of n.children) walk(ch);
      const kids = n.children;
      const m = kids[0].kind === 'leaf' ? kids[0].mat : -1;
      if (
        m >= 0 &&
        kids.every((c) => c.kind === 'leaf' && c.mat === m)
      ) {
        // Convert the internal node back into a uniform leaf in place.
        const leaf: OctLeaf = {
          kind: 'leaf',
          x: n.x,
          y: n.y,
          z: n.z,
          size: n.size,
          mat: m,
        };
        Object.assign(n, leaf);
        merges++;
        this.mergeCount++;
      }
    };
    walk(this.root);
    return merges;
  }

  stats(): OctreeStats {
    let liveNodes = 0;
    let leafNodes = 0;
    let internalNodes = 0;
    let occupiedCells = 0;
    const walk = (n: OctNode): void => {
      liveNodes++;
      if (n.kind === 'leaf') {
        leafNodes++;
        if (n.mat !== 0) occupiedCells += n.size * n.size * n.size;
      } else {
        internalNodes++;
        for (const ch of n.children) walk(ch);
      }
    };
    walk(this.root);
    const slots = this.size * this.size * this.size;
    return {
      size: this.size,
      residentSlots: slots,
      liveNodes,
      leafNodes,
      internalNodes,
      occupiedCells,
      emptyCells: slots - occupiedCells,
      splitCount: this.splitCount,
      mergeCount: this.mergeCount,
    };
  }

  /** Iterate all non-empty uniform leaves (surface extraction input). */
  forEachSolidLeaf(cb: (leaf: OctLeaf) => void): void {
    const walk = (n: OctNode): void => {
      if (n.kind === 'leaf') {
        if (n.mat !== 0) cb(n);
        return;
      }
      for (const ch of n.children) walk(ch);
    };
    walk(this.root);
  }

  /** Canonical-key-order FNV-1a checksum over all S^3 material bytes.
   *  Note: octree DFS order is bit-interleaved (Morton-like), so the checksum
   *  walks the dense canonical key order explicitly via coordinate gets. */
  checksum(): number {
    let h = 0x811c9dc5;
    const S = this.size;
    const O = S / 2;
    for (let ix = 0; ix < S; ix++) {
      const x = ix - O;
      for (let iy = 0; iy < S; iy++) {
        const y = iy - O;
        for (let iz = 0; iz < S; iz++) {
          const mat = this.get(x, y, iz - O);
          h ^= mat & 0xff;
          h = Math.imul(h, 0x01000193);
        }
      }
    }
    return h >>> 0;
  }

  serialize(): SerialNode {
    const ser = (n: OctNode): SerialNode =>
      n.kind === 'leaf' ? { l: n.mat } : { c: n.children.map(ser) };
    return ser(this.root);
  }

  /**
   * Build an OctreeVolume from validated serialized data. Throws
   * ProjectImportError (with a JSON-ish path) on any structural / material /
   * bounds problem. The caller must validate the whole document before
   * replacing the live project (no half import).
   */
  static deserialize(
    size: DomainSize,
    rootSer: SerialNode,
    knownMaterialIds: ReadonlySet<number>,
  ): OctreeVolume {
    const vol = new OctreeVolume(size, 0);
    const lo = -size / 2;

    const build = (ser: SerialNode, x: number, y: number, z: number, s: number, path: string): OctNode => {
      if (typeof ser !== 'object' || ser === null || Array.isArray(ser)) {
        throw new ProjectImportError('节点必须是对象', path);
      }
      const node = ser as Record<string, unknown>;
      const hasLeaf = Object.prototype.hasOwnProperty.call(node, 'l');
      const hasChildren = Object.prototype.hasOwnProperty.call(node, 'c');
      if (hasLeaf === hasChildren) {
        throw new ProjectImportError('节点必须恰好包含 l（叶子）或 c（8 个子节点）之一', path);
      }
      if (hasLeaf) {
        const mat = node.l;
        if (typeof mat !== 'number' || !Number.isInteger(mat) || mat < 0 || mat > 255) {
          throw new ProjectImportError(`叶子材料 id 非法: ${String(mat)}`, `${path}.l`);
        }
        if (mat !== 0 && !knownMaterialIds.has(mat)) {
          throw new ProjectImportError(`引用了材料表中不存在的材料 id: ${mat}`, `${path}.l`);
        }
        return { kind: 'leaf', x, y, z, size: s, mat };
      }
      const kids = node.c;
      if (!Array.isArray(kids) || kids.length !== 8) {
        throw new ProjectImportError('内部节点必须有恰好 8 个子节点', `${path}.c`);
      }
      if (s < 2) {
        throw new ProjectImportError('单位格节点不能继续拆分', path);
      }
      const half = s / 2;
      const children: OctNode[] = [];
      for (let i = 0; i < 8; i++) {
        const dx = (i >> 2) & 1;
        const dy = (i >> 1) & 1;
        const dz = i & 1;
        children.push(
          build(
            kids[i] as SerialNode,
            x + dx * half,
            y + dy * half,
            z + dz * half,
            half,
            `${path}.c[${i}]`,
          ),
        );
      }
      return { kind: 'internal', x, y, z, size: s, children };
    };

    const root = build(rootSer, lo, lo, lo, size, 'volume.root');
    // Replace the constructor's default root with the built one.
    (vol as { root: OctNode }).root = root;
    return vol;
  }
}

/** Dense reference volume used by tests to cross-check octree cell results. */
export class DenseVolume {
  readonly size: DomainSize;
  readonly data: Uint8Array;
  constructor(size: DomainSize, initial = 0) {
    this.size = size;
    this.data = new Uint8Array(size * size * size);
    if (initial) this.data.fill(initial);
  }
  idx(x: number, y: number, z: number): number {
    return keyOf(this.size, x, y, z);
  }
  get(x: number, y: number, z: number): number {
    if (!inDomain(this.size, x, y, z)) return 0;
    return this.data[this.idx(x, y, z)];
  }
  set(x: number, y: number, z: number, mat: number): boolean {
    if (!inDomain(this.size, x, y, z)) return false;
    this.data[this.idx(x, y, z)] = mat;
    return true;
  }
  /** VoxelStore adapter for the op layer. */
  setCell(x: number, y: number, z: number, mat: number): boolean {
    return this.set(x, y, z, mat);
  }
  compact(): number {
    return 0;
  }
  checksum(): number {
    return fnv1a32(this.data);
  }
}
