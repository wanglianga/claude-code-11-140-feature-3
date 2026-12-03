import type { OctreeVolume, OctLeaf } from './octree';
import type { Coord3, MaterialDef } from './types';

/**
 * Pure surface extraction: emits ONLY quads between a non-empty cell and an
 * empty cell (or the outside of the domain). Adjacent non-empty materials
 * (even different colours) produce no internal wall.
 *
 * Extraction walks uniform octree leaves and tessellates each leaf face into
 * unit quads only where the exact unit neighbour is empty. The result is a
 * compact indexed mesh ready for a raw WebGL buffer upload.
 */

export interface SurfaceGeometry {
  positions: Float32Array;
  normals: Float32Array;
  colors: Float32Array;
  indices: Uint32Array;
  faceCount: number;
  vertexCount: number;
  triangleCount: number;
  buildMs: number;
}

/** Face templates: 4 corner local offsets (0/1) in the order whose first two
 *  edges cross to the outward normal, plus that normal. Index pattern is
 *  [0,1,2, 0,2,3] for every face. */
interface FaceTemplate {
  n: Coord3;
  corners: ReadonlyArray<Coord3>;
}

const FACES: readonly FaceTemplate[] = [
  // +X
  { n: [1, 0, 0], corners: [[1, 0, 0], [1, 1, 0], [1, 1, 1], [1, 0, 1]] },
  // -X
  { n: [-1, 0, 0], corners: [[0, 0, 0], [0, 0, 1], [0, 1, 1], [0, 1, 0]] },
  // +Y
  { n: [0, 1, 0], corners: [[0, 1, 0], [0, 1, 1], [1, 1, 1], [1, 1, 0]] },
  // -Y
  { n: [0, -1, 0], corners: [[0, 0, 0], [1, 0, 0], [1, 0, 1], [0, 0, 1]] },
  // +Z
  { n: [0, 0, 1], corners: [[0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]] },
  // -Z
  { n: [0, 0, -1], corners: [[0, 0, 0], [0, 1, 0], [1, 1, 0], [1, 0, 0]] },
];

export function colorMapOf(materials: MaterialDef[]): Map<number, Coord3> {
  const m = new Map<number, Coord3>();
  for (const mat of materials) m.set(mat.id, mat.rgb);
  return m;
}

export function buildSurfaceGeometry(
  vol: OctreeVolume,
  materials: MaterialDef[],
): SurfaceGeometry {
  const t0 = nowMs();
  const colorMap = colorMapOf(materials);
  const positions: number[] = [];
  const normals: number[] = [];
  const colors: number[] = [];
  const indices: number[] = [];
  let faceCount = 0;

  const emitQuad = (
    ux: number,
    uy: number,
    uz: number,
    faceIndex: number,
    rgb: Coord3,
  ): void => {
    const f = FACES[faceIndex];
    const base = positions.length / 3;
    const cr = rgb[0] / 255;
    const cg = rgb[1] / 255;
    const cb = rgb[2] / 255;
    for (const c of f.corners) {
      positions.push(ux + c[0], uy + c[1], uz + c[2]);
      normals.push(f.n[0], f.n[1], f.n[2]);
      colors.push(cr, cg, cb);
    }
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
    faceCount++;
  };

  const processLeaf = (leaf: OctLeaf): void => {
    const rgb = colorMap.get(leaf.mat) ?? ([255, 0, 255] as Coord3);
    const { x, y, z, size: s } = leaf;
    const v = vol;

    // +X face: owning layer x+s-1, neighbour at x+s.
    for (let j = 0; j < s; j++) {
      for (let k = 0; k < s; k++) {
        if (v.get(x + s, y + j, z + k) === 0) {
          emitQuad(x + s - 1, y + j, z + k, 0, rgb);
        }
      }
    }
    // -X face: owning layer x, neighbour at x-1.
    for (let j = 0; j < s; j++) {
      for (let k = 0; k < s; k++) {
        if (v.get(x - 1, y + j, z + k) === 0) {
          emitQuad(x, y + j, z + k, 1, rgb);
        }
      }
    }
    // +Y face.
    for (let i = 0; i < s; i++) {
      for (let k = 0; k < s; k++) {
        if (v.get(x + i, y + s, z + k) === 0) {
          emitQuad(x + i, y + s - 1, z + k, 2, rgb);
        }
      }
    }
    // -Y face.
    for (let i = 0; i < s; i++) {
      for (let k = 0; k < s; k++) {
        if (v.get(x + i, y - 1, z + k) === 0) {
          emitQuad(x + i, y, z + k, 3, rgb);
        }
      }
    }
    // +Z face.
    for (let i = 0; i < s; i++) {
      for (let j = 0; j < s; j++) {
        if (v.get(x + i, y + j, z + s) === 0) {
          emitQuad(x + i, y + j, z + s - 1, 4, rgb);
        }
      }
    }
    // -Z face.
    for (let i = 0; i < s; i++) {
      for (let j = 0; j < s; j++) {
        if (v.get(x + i, y + j, z - 1) === 0) {
          emitQuad(x + i, y + j, z, 5, rgb);
        }
      }
    }
  };

  vol.forEachSolidLeaf(processLeaf);

  const vertexCount = positions.length / 3;
  return {
    positions: new Float32Array(positions),
    normals: new Float32Array(normals),
    colors: new Float32Array(colors),
    indices: new Uint32Array(indices),
    faceCount,
    vertexCount,
    triangleCount: indices.length / 3,
    buildMs: nowMs() - t0,
  };
}

function nowMs(): number {
  // performance.now exists in both browsers and Node 18+ / vitest.
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

/** Validate triangle winding against vertex normals (used by tests). */
export function checkWinding(g: SurfaceGeometry): { ok: boolean; bad: number } {
  let bad = 0;
  const p = g.positions;
  const n = g.normals;
  const idx = g.indices;
  for (let t = 0; t < idx.length; t += 3) {
    const i0 = idx[t] * 3;
    const i1 = idx[t + 1] * 3;
    const i2 = idx[t + 2] * 3;
    const ax = p[i1] - p[i0];
    const ay = p[i1 + 1] - p[i0 + 1];
    const az = p[i1 + 2] - p[i0 + 2];
    const bx = p[i2] - p[i0];
    const by = p[i2 + 1] - p[i0 + 1];
    const bz = p[i2 + 2] - p[i0 + 2];
    const cx = ay * bz - az * by;
    const cy = az * bx - ax * bz;
    const cz = ax * by - ay * bx;
    // Expected normal is the first vertex normal of the face.
    const nx = n[i0];
    const ny = n[i0 + 1];
    const nz = n[i0 + 2];
    if (cx * nx + cy * ny + cz * nz <= 0) bad++;
  }
  return { ok: bad === 0, bad };
}
