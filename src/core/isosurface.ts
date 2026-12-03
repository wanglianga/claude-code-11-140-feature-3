import type { ScalarField } from './smoothField';
import type { Coord3, SliceAxis } from './types';

/**
 * Six-tetrahedra marching-tetrahedra isosurface extraction.
 *
 * Every sampled node cube (the cube whose corners are eight adjacent lattice
 * nodes) is split into SIX tetrahedra around the 000→111 main diagonal. The
 * decomposition is identical for every cube, so neighbouring cubes can never
 * disagree on a shared face: each face quad's diagonal joins its lowest-
 * numbered corner to that corner's opposite (a rule fixed by endpoint ids,
 * never by field values).
 *
 * Inside a linear tetrahedron the f=q cut is found by linearly interpolating
 * each crossed edge; an edge intersection vertex is computed once and shared
 * through a global node-pair cache, so adjacent cubes and tets share the exact
 * same vertex — no cracks, no duplicate samples.
 *
 * Triangle orientation is chosen geometrically: the face normal points from
 * the high-value side toward the low-value side. If any lattice node has
 * f === q exactly, the draft is rejected up front (no random perturbation);
 * the caller must ask for a different q.
 */

/** Cube corner bit masks: bit = (dx<<2)|(dy<<1)|dz, matching octree child order. */
export const CORNER_MASK = [1, 2, 4, 8, 16, 32, 64, 128] as const;

/** Canonical six tetrahedra around the 000(0)→111(7) main diagonal. */
export const SIX_TETS: ReadonlyArray<readonly [number, number, number, number]> = [
  [0, 1, 3, 7],
  [0, 1, 5, 7],
  [0, 2, 3, 7],
  [0, 2, 6, 7],
  [0, 4, 5, 7],
  [0, 4, 6, 7],
];

/** Thrown when one or more lattice nodes sit exactly on the requested level. */
export class ExactLevelError extends Error {
  constructor(
    public readonly q: number,
    public readonly nodes: Coord3[],
    public readonly totalHits: number,
  ) {
    super(
      `阈值 q=${q} 与 ${totalHits} 个采样节点的 f 完全相等，已拒绝本次曲面稿（不做随机扰动），请调整阈值`,
    );
    this.name = 'ExactLevelError';
  }
}

/** Cooperative cancellation token: every extraction chunk polls `cancelled`. */
export interface CancelToken {
  cancelled: boolean;
}

export interface IsoMesh {
  /** Compact, shared-edge vertex positions (one entry per crossed lattice edge). */
  positions: Float32Array;
  /** Triangle indices into `positions` (OBJ export + topology statistics). */
  indices: Uint32Array;
  /**
   * Render-ready expanded arrays: 3 standalone vertices per triangle, each
   * carrying that triangle's flat normal. Vertices are deliberately expanded
   * so flat shading does not fight the shared (crack-free) vertex positions.
   */
  renderPositions: Float32Array;
  renderNormals: Float32Array;
  /** One flat normal per triangle, aligned with triangle index t. */
  triangleNormals: Float32Array;
  triangleCount: number;
  vertexCount: number;
  /** Distinct lattice edges crossed by the f=q surface. */
  crossedEdges: number;
  /** Mesh boundary edges (manifold watertight mesh => 0). */
  boundaryEdges: number;
  /** Connected components of the triangle mesh (vertex union-find). */
  components: number;
  /** Total enclosed volume (sum of per-component absolute signed volumes). */
  signedVolume: number;
  /** Absolute volume (|signedVolume|), for shrink/merge comparisons. */
  volume: number;
  /** Cube blocks that contained at least one crossed edge. */
  activeBlocks: number;
  /** Duplicate triangles dropped from shared tet/cube faces. */
  duplicateTriangles: number;
  /** Threshold and field revision this mesh was built from. */
  q: number;
  fieldVersion: number;
  buildMs: number;
  cancelled: boolean;
}

interface EdgeVertex {
  vertex: number;
  /** Global lattice node ids of the high and low endpoints. */
  highNode: number;
  lowNode: number;
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

export interface ExtractOptions {
  cancel?: CancelToken;
  /** Await a yield every `chunkBlocks` processed cubes (UI responsiveness). */
  chunkBlocks?: number;
  onProgress?: (done: number, total: number) => void;
}

/**
 * Extract the f=q triangle mesh. Rejects with ExactLevelError before touching
 * any triangle when a node equals q exactly. Cancellation leaves a partial
 * result flagged `cancelled: true` (the UI discards it and keeps the old mesh).
 */
export async function extractIsosurface(
  field: ScalarField,
  q: number,
  opts: ExtractOptions = {},
): Promise<IsoMesh> {
  const t0 = nowMs();
  const N = field.nodes;
  const cancel = opts.cancel ?? { cancelled: false };
  const chunkBlocks = opts.chunkBlocks ?? 4096;

  // Up-front exact-level scan: locate and reject, never perturb.
  const exact: number[] = [];
  for (let p = 0; p < field.values.length; p++) {
    if (field.values[p] === q) exact.push(p);
  }
  if (exact.length > 0) {
    const nodes: Coord3[] = exact.slice(0, 8).map((p) => {
      const k = p % N;
      const t = Math.floor(p / N);
      const j = t % N;
      const i = Math.floor(t / N);
      return [i, j, k];
    });
    throw new ExactLevelError(q, nodes, exact.length);
  }

  const positions: number[] = [];
  const indices: number[] = [];
  // Global edge -> vertex cache. Key packs the two global node ids (order
  // independent: smaller id first), guaranteeing shared interpolation.
  const edgeCache = new Map<number, EdgeVertex>();
  // The six tets share internal triangular faces, and cubes sharing a face
  // regenerate the same interface triangles; dedupe by the sorted vertex triple
  // (identical lattice edges resolve to identical cached vertices), so every
  // surface triangle is emitted exactly once and no internal wall survives.
  const seenTriangles = new Set<string>();
  let crossedEdges = 0;
  let activeBlocks = 0;
  let duplicateTriangles = 0;
  let processed = 0;
  const totalBlocks = (N - 1) ** 3;

  const nodeId = (i: number, j: number, k: number): number => (i * N + j) * N + k;
  const nodePos = (id: number): Coord3 => {
    const k = id % N;
    const t = Math.floor(id / N);
    const j = t % N;
    const i = Math.floor(t / N);
    return field.nodeWorld(i, j, k);
  };
  const nodeF = (id: number): number => field.values[id];

  const edgeKey = (a: number, b: number): number => {
    const lo = a < b ? a : b;
    const hi = a < b ? b : a;
    // N^3 <= 132^3 < 2^22, so 22 bits per node id fit a JS safe integer pair.
    return lo * N * N * N + hi;
  };

  const edgeVertex = (a: number, b: number): EdgeVertex => {
    const key = edgeKey(a, b);
    const cached = edgeCache.get(key);
    if (cached) return cached;
    const fa = nodeF(a);
    const fb = nodeF(b);
    // Order high/low by value; the exact-equality case was rejected above.
    const high = fa > fb ? a : b;
    const low = fa > fb ? b : a;
    const fh = nodeF(high);
    const fl = nodeF(low);
    const t = (fh - q) / (fh - fl); // 0..1, from the high endpoint toward low
    const ph = nodePos(high);
    const pl = nodePos(low);
    const px = ph[0] + t * (pl[0] - ph[0]);
    const py = ph[1] + t * (pl[1] - ph[1]);
    const pz = ph[2] + t * (pl[2] - ph[2]);
    const vertex = positions.length / 3;
    positions.push(px, py, pz);
    const rec: EdgeVertex = { vertex, highNode: high, lowNode: low };
    edgeCache.set(key, rec);
    crossedEdges++;
    return rec;
  };

  /**
   * Emit one triangle with a fixed, deterministic local vertex ordering. The
   * cut is a closed orientable surface (the two outer zero layers guarantee
   * f=0 beyond it), so coherent orientation is fixed afterwards by BFS over
   * the manifold dual graph plus per-component signed-volume sign.
   */
  const pushTriangle = (verts: EdgeVertex[]): void => {
    const v = verts.map((e) => e.vertex);
    const sorted = [v[0], v[1], v[2]].sort((a, b) => a - b);
    const triKey = `${sorted[0]}|${sorted[1]}|${sorted[2]}`;
    if (seenTriangles.has(triKey)) {
      duplicateTriangles++;
      return;
    }
    seenTriangles.add(triKey);
    indices.push(v[0], v[1], v[2]);
  };

  blockLoop:
  for (let i = 0; i < N - 1; i++) {
    for (let j = 0; j < N - 1; j++) {
      for (let k = 0; k < N - 1; k++) {
        if (processed % chunkBlocks === 0) {
          if (cancel.cancelled) break blockLoop;
          opts.onProgress?.(processed, totalBlocks);
          // Yield to the browser every chunk.
          await new Promise((r) => setTimeout(r, 0));
        }
        processed++;
        // Corner global node ids in CORNER_MASK order.
        const corners = [
          nodeId(i, j, k),         // 0 000
          nodeId(i + 1, j, k),     // 1 100
          nodeId(i, j + 1, k),     // 2 010
          nodeId(i + 1, j + 1, k), // 3 110
          nodeId(i, j, k + 1),     // 4 001
          nodeId(i + 1, j, k + 1), // 5 101
          nodeId(i, j + 1, k + 1), // 6 011
          nodeId(i + 1, j + 1, k + 1), // 7 111
        ];
        const fs = corners.map((id) => nodeF(id));
        const inside = fs.map((v) => v > q);
        if (inside.every((s) => s) || inside.every((s) => !s)) continue;

        let blockCrossed = 0;
        for (const tet of SIX_TETS) {
          const [a, b, c, d] = tet;
          const globalIds = [corners[a], corners[b], corners[c], corners[d]];
          const s = [inside[a], inside[b], inside[c], inside[d]];
          const inCount = s.filter(Boolean).length;
          if (inCount === 0 || inCount === 4) continue;
          // All six tet edges; keep those straddling the level.
          const pairs: Array<[number, number]> = [
            [0, 1], [0, 2], [0, 3], [1, 2], [1, 3], [2, 3],
          ];
          const crossing: Array<{ u: number; v: number }> = [];
          for (const [u, v] of pairs) {
            if (s[u] !== s[v]) crossing.push({ u, v });
          }
          if (crossing.length < 3) continue;
          blockCrossed += crossing.length;
          if (crossing.length === 3) {
            // 1 or 3 inside vertices: the cut is one triangle.
            pushTriangle(crossing.map(({ u, v }) => edgeVertex(globalIds[u], globalIds[v])));
            continue;
          }
          // 2 inside / 2 outside: the cut is a quadrilateral. Build its cyclic
          // order from the tet's inside (A,B) and outside (C,D) vertices:
          // AC -> AD -> BD -> BC (consecutive cut points share a tet vertex).
          const insideLocal = [0, 1, 2, 3].filter((x) => s[x]);
          const outsideLocal = [0, 1, 2, 3].filter((x) => !s[x]);
          const [A, B] = insideLocal;
          const [C, D] = outsideLocal;
          const cycle: EdgeVertex[] = [
            edgeVertex(globalIds[A], globalIds[C]),
            edgeVertex(globalIds[A], globalIds[D]),
            edgeVertex(globalIds[B], globalIds[D]),
            edgeVertex(globalIds[B], globalIds[C]),
          ];
          // Two candidate diagonals; choose by stable endpoint numbering so
          // neighbouring blocks never disagree: smaller minimum node id wins,
          // ties broken by the maximum node id.
          const rank = (e: EdgeVertex): [number, number] => {
            const lo = Math.min(e.highNode, e.lowNode);
            const hi = Math.max(e.highNode, e.lowNode);
            return [lo, hi];
          };
          const diag01: [EdgeVertex, EdgeVertex] = [cycle[0], cycle[2]];
          const diag13: [EdgeVertex, EdgeVertex] = [cycle[1], cycle[3]];
          const r01 = [rank(diag01[0]), rank(diag01[1])].sort((x, y) => x[0] - y[0] || x[1] - y[1]);
          const r13 = [rank(diag13[0]), rank(diag13[1])].sort((x, y) => x[0] - y[0] || x[1] - y[1]);
          const use01 =
            r01[0][0] < r13[0][0] || (r01[0][0] === r13[0][0] && r01[0][1] <= r13[0][1]);
          if (use01) {
            // Diagonal cycle[0]-cycle[2]: fan triangles in cyclic order.
            pushTriangle([cycle[0], cycle[1], cycle[2]]);
            pushTriangle([cycle[0], cycle[2], cycle[3]]);
          } else {
            // Diagonal cycle[1]-cycle[3].
            pushTriangle([cycle[1], cycle[2], cycle[3]]);
            pushTriangle([cycle[1], cycle[3], cycle[0]]);
          }
        }
        if (blockCrossed > 0) activeBlocks++;
      }
    }
  }

  opts.onProgress?.(processed, totalBlocks);
  const cancelled = cancel.cancelled;
  const vertexCount = positions.length / 3;
  const triangleCount = indices.length / 3;

  // ---- coherent orientation over the manifold dual graph ----
  // Each manifold edge joins exactly two triangles. BFS over triangle
  // adjacency forces the neighbour to traverse every shared edge in the
  // opposite direction; a global flip at the end fixes inside/outside via the
  // signed volume. This makes the per-tet local ordering globally consistent.
  const edgeTris = new Map<number, number[]>();
  const edgeKeyOf = (u: number, v: number): number => (u < v ? u * vertexCount + v : v * vertexCount + u);
  for (let t = 0; t < triangleCount; t++) {
    const a = indices[t * 3], b = indices[t * 3 + 1], c = indices[t * 3 + 2];
    for (const [u, v] of [[a, b], [b, c], [c, a]] as Array<[number, number]>) {
      const key = edgeKeyOf(u, v);
      const arr = edgeTris.get(key);
      if (arr) arr.push(t);
      else edgeTris.set(key, [t]);
    }
  }
  const adjacency = new Map<number, Array<{ other: number; sameDirection: boolean }>>();
  for (const [key, tris] of edgeTris) {
    if (tris.length !== 2) continue; // boundary edge handled in statistics
    const [t1, t2] = tris;
    const lo = Math.floor(key / vertexCount);
    const hi = key % vertexCount;
    const directed = (t: number): boolean => {
      const tri = [indices[t * 3], indices[t * 3 + 1], indices[t * 3 + 2]];
      // true when this triangle walks the canonical edge lo->hi.
      for (let e = 0; e < 3; e++) {
        if (tri[e] === lo && tri[(e + 1) % 3] === hi) return true;
      }
      return false;
    };
    const same = directed(t1) === directed(t2);
    for (const [x, y] of [[t1, t2], [t2, t1]] as Array<[number, number]>) {
      const list = adjacency.get(x) ?? [];
      list.push({ other: y, sameDirection: same });
      adjacency.set(x, list);
    }
  }
  const flip = new Uint8Array(triangleCount);
  const visited = new Uint8Array(triangleCount);
  const triComponent = new Int32Array(triangleCount);
  let componentSeed = 0;
  for (let seed = 0; seed < triangleCount; seed++) {
    if (visited[seed]) continue;
    visited[seed] = 1;
    triComponent[seed] = componentSeed;
    const queue = [seed];
    while (queue.length > 0) {
      const t = queue.shift()!;
      for (const { other, sameDirection } of adjacency.get(t) ?? []) {
        const required = flip[t] ^ (sameDirection ? 1 : 0);
        if (!visited[other]) {
          visited[other] = 1;
          triComponent[other] = componentSeed;
          flip[other] = required;
          queue.push(other);
        }
      }
    }
    componentSeed++;
  }
  for (let t = 0; t < triangleCount; t++) {
    if (!flip[t]) continue;
    const tmp = indices[t * 3 + 1];
    indices[t * 3 + 1] = indices[t * 3 + 2];
    indices[t * 3 + 2] = tmp;
  }

  // ---- per-component inside/outside: positive signed volume = outward ----
  const componentVolumes = new Float64Array(componentSeed);
  for (let t = 0; t < triangleCount; t++) {
    const a = indices[t * 3], b = indices[t * 3 + 1], c = indices[t * 3 + 2];
    const ax = positions[a * 3], ay = positions[a * 3 + 1], az = positions[a * 3 + 2];
    const bx = positions[b * 3], by = positions[b * 3 + 1], bz = positions[b * 3 + 2];
    const cx = positions[c * 3], cy = positions[c * 3 + 1], cz = positions[c * 3 + 2];
    componentVolumes[triComponent[t]] +=
      (ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx)) / 6;
  }
  const componentFlip = Uint8Array.from(componentVolumes, (v) => (v < 0 ? 1 : 0));
  if (componentFlip.some((v) => v === 1)) {
    for (let t = 0; t < triangleCount; t++) {
      if (!componentFlip[triComponent[t]]) continue;
      const tmp = indices[t * 3 + 1];
      indices[t * 3 + 1] = indices[t * 3 + 2];
      indices[t * 3 + 2] = tmp;
    }
  }
  const signedVolume = componentVolumes.reduce((acc, v) => acc + Math.abs(v), 0);

  // ---- flat normals from the FINAL oriented winding, plus render expansion ----
  const renderPositions: number[] = [];
  const renderNormals: number[] = [];
  const triNormals: number[] = [];
  for (let t = 0; t < triangleCount; t++) {
    const a = indices[t * 3], b = indices[t * 3 + 1], c = indices[t * 3 + 2];
    const ax = positions[b * 3] - positions[a * 3];
    const ay = positions[b * 3 + 1] - positions[a * 3 + 1];
    const az = positions[b * 3 + 2] - positions[a * 3 + 2];
    const bx = positions[c * 3] - positions[a * 3];
    const by = positions[c * 3 + 1] - positions[a * 3 + 1];
    const bz = positions[c * 3 + 2] - positions[a * 3 + 2];
    let nx = ay * bz - az * by;
    let ny = az * bx - ax * bz;
    let nz = ax * by - ay * bx;
    const len = Math.hypot(nx, ny, nz) || 1;
    nx /= len; ny /= len; nz /= len;
    triNormals.push(nx, ny, nz);
    for (const vi of [a, b, c]) {
      renderPositions.push(positions[vi * 3], positions[vi * 3 + 1], positions[vi * 3 + 2]);
      renderNormals.push(nx, ny, nz);
    }
  }

  // ---- mesh topology statistics (union-find components, boundary edges) ----
  const parent = new Int32Array(vertexCount);
  for (let v = 0; v < vertexCount; v++) parent[v] = v;
  const find = (x: number): number => {
    let r = x;
    while (parent[r] !== r) r = parent[r];
    while (parent[x] !== r) {
      const next = parent[x];
      parent[x] = r;
      x = next;
    }
    return r;
  };
  const union = (a: number, b: number): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };
  const edgeUse = new Map<number, number>();
  const triEdgeKey = (a: number, b: number): number => (a < b ? a * vertexCount + b : b * vertexCount + a);
  for (let t = 0; t < indices.length; t += 3) {
    const [a, b, c] = [indices[t], indices[t + 1], indices[t + 2]];
    union(a, b);
    union(b, c);
    union(a, c);
    for (const [u, v] of [[a, b], [b, c], [a, c]] as Array<[number, number]>) {
      const key = triEdgeKey(u, v);
      edgeUse.set(key, (edgeUse.get(key) ?? 0) + 1);
    }
  }
  let components = 0;
  for (let v = 0; v < vertexCount; v++) if (find(v) === v) components++;
  let boundaryEdges = 0;
  for (const useCount of edgeUse.values()) if (useCount !== 2) boundaryEdges++;

  return {
    positions: new Float32Array(positions),
    indices: new Uint32Array(indices),
    renderPositions: new Float32Array(renderPositions),
    renderNormals: new Float32Array(renderNormals),
    triangleNormals: new Float32Array(triNormals),
    triangleCount: indices.length / 3,
    vertexCount,
    crossedEdges,
    boundaryEdges,
    components,
    signedVolume,
    volume: Math.abs(signedVolume),
    activeBlocks,
    duplicateTriangles,
    q,
    fieldVersion: field.fieldVersion,
    buildMs: nowMs() - t0,
    cancelled,
  };
}

/** Segment of the isosurface crossing an axis plane (for section checks). */
export interface PlaneSegment {
  a: Coord3;
  b: Coord3;
}

/**
 * Intersect every surface triangle with the plane `coord` along `axis`.
 * A triangle straddling the plane contributes one segment joining its two
 * edge-plane intersections; the section canvas draws these to check the
 * surface contour against the real material raster.
 */
export function intersectSurfaceWithPlane(
  mesh: IsoMesh,
  axis: SliceAxis,
  coord: number,
): PlaneSegment[] {
  const out: PlaneSegment[] = [];
  const p = mesh.positions;
  const idx = mesh.indices;
  const axisIx = axis === 'x' ? 0 : axis === 'y' ? 1 : 2;
  const EPS = 1e-9;
  for (let t = 0; t < idx.length; t += 3) {
    const verts = [idx[t], idx[t + 1], idx[t + 2]];
    const pts: Coord3[] = verts.map((v) => [p[v * 3], p[v * 3 + 1], p[v * 3 + 2]]);
    const d = pts.map((v) => v[axisIx] - coord);
    // Collect unique plane intersections: an exact-on-plane vertex counts once.
    const hits: Coord3[] = [];
    const onPlane: number[] = [];
    for (let e = 0; e < 3; e++) {
      if (Math.abs(d[e]) <= EPS) onPlane.push(e);
    }
    const lerp = (u: number, v: number): Coord3 => {
      const tt = d[u] / (d[u] - d[v]);
      return [
        pts[u][0] + tt * (pts[v][0] - pts[u][0]),
        pts[u][1] + tt * (pts[v][1] - pts[u][1]),
        pts[u][2] + tt * (pts[v][2] - pts[u][2]),
      ];
    };
    if (onPlane.length >= 2) {
      // Edge (or whole face) lying in the plane: use the first two vertices.
      hits.push(pts[onPlane[0]], pts[onPlane[1]]);
    } else {
      for (let e = 0; e < 3; e++) {
        const u = e;
        const v = (e + 1) % 3;
        if (Math.abs(d[u]) <= EPS || Math.abs(d[v]) <= EPS) continue; // handled below
        if ((d[u] < 0 && d[v] > 0) || (d[u] > 0 && d[v] < 0)) hits.push(lerp(u, v));
      }
      if (onPlane.length === 1) hits.push(pts[onPlane[0]]);
    }
    if (hits.length >= 2) out.push({ a: hits[0], b: hits[1] });
  }
  return out;
}

// ---------------------------------------------------------------------------
// OBJ export / re-read. The file header pins the threshold and field revision
// so an imported mesh can never silently belong to a different field version.
// ---------------------------------------------------------------------------

export interface ObjHeader {
  q: number;
  fieldVersion: number;
  color: [number, number, number];
  kernel: string;
  tetraScheme: string;
}

export function exportMeshObj(mesh: IsoMesh, header: ObjHeader, name = 'smooth-draft'): string {
  const lines: string[] = [];
  lines.push(`# voxel-tunnel-studio smooth surface draft`);
  lines.push(`# q=${header.q}`);
  lines.push(`# fieldVersion=${header.fieldVersion}`);
  lines.push(`# color=${header.color.join(',')}`);
  lines.push(`# kernel=${header.kernel}`);
  lines.push(`# tetraScheme=${header.tetraScheme}`);
  lines.push(`o ${name}`);
  for (let v = 0; v < mesh.vertexCount; v++) {
    const x = mesh.positions[v * 3];
    const y = mesh.positions[v * 3 + 1];
    const z = mesh.positions[v * 3 + 2];
    lines.push(`v ${trimNum(x)} ${trimNum(y)} ${trimNum(z)}`);
  }
  for (let t = 0; t < mesh.indices.length; t += 3) {
    // OBJ faces are 1-indexed.
    lines.push(`f ${mesh.indices[t] + 1} ${mesh.indices[t + 1] + 1} ${mesh.indices[t + 2] + 1}`);
  }
  return lines.join('\n') + '\n';
}

function trimNum(n: number): string {
  // 9 decimals is well below float32 vertex precision but keeps files compact.
  return Number(n.toFixed(9)).toString();
}

export interface ParsedObj {
  header: Partial<ObjHeader>;
  positions: Float32Array;
  indices: Uint32Array;
  vertexCount: number;
  triangleCount: number;
}

/** Parse an OBJ produced by exportMeshObj back into GPU-ready arrays. */
export function parseObj(text: string): ParsedObj {
  const header: Record<string, string> = {};
  const positions: number[] = [];
  const faceIdx: number[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith('#')) {
      const m = /^#\s*(\w+)=(\S+)/.exec(line);
      if (m) header[m[1]] = m[2];
      continue;
    }
    if (!line || line.startsWith('o ') || line.startsWith('mtllib') || line.startsWith('usemtl')) continue;
    const parts = line.split(/\s+/);
    if (parts[0] === 'v') {
      positions.push(Number(parts[1]), Number(parts[2]), Number(parts[3]));
    } else if (parts[0] === 'f') {
      const ids = parts.slice(1).map((tok) => parseInt(tok.split('/')[0], 10) - 1);
      // Triangulate fan-wise (our export only writes triangles).
      for (let i = 1; i < ids.length - 1; i++) faceIdx.push(ids[0], ids[i], ids[i + 1]);
    }
  }
  const colorParts = (header.color ?? '').split(',').map(Number);
  return {
    header: {
      q: header.q !== undefined ? Number(header.q) : undefined,
      fieldVersion: header.fieldVersion !== undefined ? Number(header.fieldVersion) : undefined,
      color: colorParts.length === 3 && colorParts.every(Number.isFinite)
        ? [colorParts[0], colorParts[1], colorParts[2]]
        : undefined,
      kernel: header.kernel,
      tetraScheme: header.tetraScheme,
    },
    positions: new Float32Array(positions),
    indices: new Uint32Array(faceIdx),
    vertexCount: positions.length / 3,
    triangleCount: faceIdx.length / 3,
  };
}

/**
 * Verify that a re-read OBJ matches the in-memory mesh: same q/field version
 * and bit-identical vertex coordinates after the export rounding.
 */
export function objRoundTripMatches(mesh: IsoMesh, parsed: ParsedObj, q: number, fieldVersion: number): boolean {
  if (parsed.vertexCount !== mesh.vertexCount) return false;
  if (parsed.triangleCount !== mesh.triangleCount) return false;
  if (parsed.header.q !== q) return false;
  if (parsed.header.fieldVersion !== fieldVersion) return false;
  for (let i = 0; i < parsed.positions.length; i++) {
    if (Math.abs(parsed.positions[i] - mesh.positions[i]) > 1e-7) return false;
  }
  for (let i = 0; i < parsed.indices.length; i++) {
    if (parsed.indices[i] !== mesh.indices[i]) return false;
  }
  return true;
}
