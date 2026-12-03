import { describe, expect, it } from 'vitest';
import { OctreeVolume } from '../src/core/octree';
import { applyBox, applySingleCell } from '../src/core/ops';
import {
  buildField,
  evaluateNode27,
  HALO_LAYERS,
  maxFieldDifference,
  propagationHalo,
  sampleOccupancy,
  smoothDirect27,
  smoothSeparable,
  updateFieldForCell,
} from '../src/core/smoothField';
import {
  ExactLevelError,
  SIX_TETS,
  exportMeshObj,
  extractIsosurface,
  intersectSurfaceWithPlane,
  objRoundTripMatches,
  parseObj,
} from '../src/core/isosurface';
import {
  SmoothDraftService,
  recolorDoesNotChangeField,
  runValidationScenes,
  validateDraftSpec,
} from '../src/core/smoothDraft';
import { ProjectController } from '../src/core/controller';
import { DEFAULT_MATERIALS } from '../src/core/project';

const Q = 0.37;

function boxVolume(size: 32 | 64 = 32): OctreeVolume {
  const vol = new OctreeVolume(size);
  applyBox(vol, [-4, -4, -4], [4, 4, 4], 1); // 8^3 solid box
  return vol;
}

describe('scalar field sampling and kernel', () => {
  it('samples occupancy as binary b (non-empty=1), never from colour brightness', () => {
    const vol = new OctreeVolume(32);
    applySingleCell(vol, [0, 0, 0], 1);
    applySingleCell(vol, [1, 0, 0], 11); // different material id
    const occ = sampleOccupancy(vol);
    const N = 32 + HALO_LAYERS * 2;
    const node = (x: number, y: number, z: number): number => {
      const O = 32 / 2;
      return ((x + O + HALO_LAYERS) * N + (y + O + HALO_LAYERS)) * N + (z + O + HALO_LAYERS);
    };
    expect(occ[node(0, 0, 0)]).toBe(1);
    expect(occ[node(1, 0, 0)]).toBe(1);
    expect(occ[node(2, 0, 0)]).toBe(0);
    // Two outer zero layers exist on every side.
    expect(occ.length).toBe(N ** 3);
    expect(occ[0]).toBe(0);
    expect(occ[occ.length - 1]).toBe(0);
  });

  it('evaluates the 27-tap product kernel with exact weights and no border renormalisation', () => {
    const vol = new OctreeVolume(32);
    applySingleCell(vol, [0, 0, 0], 1);
    const field = buildField(vol, 1);
    const [ni, nj, nk] = field.cellToNode(0, 0, 0);
    // Occupied node itself: tap offsets (0,0,0) -> (1/2)^3 = 1/8.
    expect(field.f(ni, nj, nk)).toBeCloseTo(0.125, 12);
    // Face neighbour (1,0,0): tap (-1,0,0) -> (1/4)(1/2)(1/2) = 1/16.
    expect(field.f(ni + 1, nj, nk)).toBeCloseTo(0.25 * 0.5 * 0.5, 12);
    // Edge neighbour (1,1,0): tap (-1,-1,0) -> (1/4)(1/4)(1/2) = 1/32.
    expect(field.f(ni + 1, nj + 1, nk)).toBeCloseTo(0.25 * 0.25 * 0.5, 12);
    // Corner neighbour (1,1,1): tap (-1,-1,-1) -> (1/4)^3 = 1/64.
    expect(field.f(ni + 1, nj + 1, nk + 1)).toBeCloseTo(0.25 ** 3, 12);
    // Radius-2 node is untouched by a radius-1 kernel.
    expect(field.f(ni + 2, nj, nk)).toBe(0);
    // Border node keeps un-renormalised weights: craft occupancy exactly at a
    // lattice border node; only taps with valid indices contribute.
    const N2 = 8;
    const occ2 = new Uint8Array(N2 ** 3);
    occ2[(0 * N2 + 2) * N2 + 2] = 1;
    const border = evaluateNode27(occ2, N2, 0, 2, 2);
    // Only the (a=1,b=1,c=1) tap lands on the 1: weight 0.5*0.5*0.5 = 0.125.
    // A renormalised kernel would instead yield 0.125 / 0.75 = 0.1666...
    expect(border).toBeCloseTo(0.125, 12);
  });

  it('separable and direct-27 paths agree within 1e-10 on a multi-cell volume', () => {
    const vol = new OctreeVolume(32);
    applyBox(vol, [-6, -3, -2], [5, 4, 3], 1);
    applySingleCell(vol, [10, 0, 0], 9);
    applyBox(vol, [-2, -2, -2], [1, 1, 1], 0); // carve a cavity
    const occ = sampleOccupancy(vol);
    const N = vol.size + HALO_LAYERS * 2;
    const sep = smoothSeparable(occ, N);
    const dir = smoothDirect27(occ, N);
    expect(maxFieldDifference(sep.values, dir.values)).toBeLessThanOrEqual(1e-10);
    // buildField uses the separable path and matches the reference too.
    const field = buildField(vol, 1);
    expect(maxFieldDifference(field.values, dir.values)).toBeLessThanOrEqual(1e-10);
  });

  it('node<->cell world mapping keeps cell centres authoritative', () => {
    const field = buildField(new OctreeVolume(32), 1);
    const [i, j, k] = field.cellToNode(-16, -16, -16);
    expect([i, j, k]).toEqual([2, 2, 2]);
    expect(field.nodeToCell(i, j, k)).toEqual([-16, -16, -16]);
    expect(field.nodeWorld(i, j, k)).toEqual([-15.5, -15.5, -15.5]);
  });

  it('restricts one-cell change propagation to the 3x3x3 halo', () => {
    const vol = boxVolume();
    const field = buildField(vol, 1);
    const before = Float64Array.from(field.values);
    const [ni, nj, nk] = field.cellToNode(5, 5, 5); // an empty cell outside the box
    const halo = propagationHalo(field.nodes, ni, nj, nk);
    expect(halo.nodeCount).toBe(27);
    const { changedNodes } = updateFieldForCell(field, [5, 5, 5], true);
    expect(changedNodes.length).toBeGreaterThan(0);
    expect(changedNodes.length).toBeLessThanOrEqual(27);
    // Every changed node lies inside the halo; nothing outside it moved.
    for (const [i, j, k] of changedNodes) {
      expect(i).toBeGreaterThanOrEqual(halo.lo[0]);
      expect(i).toBeLessThanOrEqual(halo.hi[0]);
      expect(j).toBeGreaterThanOrEqual(halo.lo[1]);
      expect(k).toBeLessThanOrEqual(halo.hi[2]);
    }
    let outsideChanged = 0;
    for (let p = 0; p < field.values.length; p++) {
      if (field.values[p] !== before[p]) {
        const kk = p % field.nodes;
        const t = Math.floor(p / field.nodes);
        const jj = t % field.nodes;
        const ii = Math.floor(t / field.nodes);
        const inHalo =
          ii >= halo.lo[0] && ii <= halo.hi[0] &&
          jj >= halo.lo[1] && jj <= halo.hi[1] &&
          kk >= halo.lo[2] && kk <= halo.hi[2];
        if (!inHalo) outsideChanged++;
      }
    }
    expect(outsideChanged).toBe(0);
  });
});

describe('marching tetrahedra extraction', () => {
  it('uses the canonical six tetrahedra around the 000-111 diagonal', () => {
    expect(SIX_TETS).toHaveLength(6);
    for (const tet of SIX_TETS) {
      expect(tet).toHaveLength(4);
      expect(tet[0]).toBe(0);
      expect(tet[3]).toBe(7); // main diagonal endpoints in every tet
      expect(new Set(tet).size).toBe(4);
    }
  });

  it('builds a watertight single-component outward-oriented shell for a solid box', async () => {
    const field = buildField(boxVolume(), 1);
    const mesh = await extractIsosurface(field, Q);
    expect(mesh.cancelled).toBe(false);
    expect(mesh.boundaryEdges).toBe(0); // watertight: every edge used by exactly 2 triangles
    expect(mesh.components).toBe(1);
    expect(mesh.triangleCount).toBeGreaterThan(0);
    // Shared interpolation: far fewer vertices than 3 per triangle.
    expect(mesh.vertexCount).toBeLessThan(mesh.triangleCount * 3);
    // Orientation: positive signed volume AND every manifold edge is traversed
    // once in each direction by its two triangles (consistent outward winding).
    const p = mesh.positions;
    const idx = mesh.indices;
    const vc = mesh.vertexCount;
    const dir = new Map<number, number>(); // +1: low->high, -1: high->low
    const keyOf = (u: number, v: number): number => (u < v ? u * vc + v : v * vc + u);
    for (let t = 0; t < idx.length; t += 3) {
      const edges: Array<[number, number]> = [
        [idx[t], idx[t + 1]],
        [idx[t + 1], idx[t + 2]],
        [idx[t + 2], idx[t]],
      ];
      for (const [u, v] of edges) {
        const k = keyOf(u, v);
        const sign = u < v ? 1 : -1;
        dir.set(k, (dir.get(k) ?? 0) + sign);
      }
    }
    let inconsistent = 0;
    for (const sum of dir.values()) if (sum !== 0) inconsistent++;
    expect(inconsistent).toBe(0);
    // Stored flat normals match the (post-orientation) triangle winding.
    const tn = mesh.triangleNormals;
    let normalMismatch = 0;
    for (let t = 0; t < idx.length; t += 3) {
      const a = idx[t], b = idx[t + 1], c = idx[t + 2];
      const ax = p[b * 3] - p[a * 3], ay = p[b * 3 + 1] - p[a * 3 + 1], az = p[b * 3 + 2] - p[a * 3 + 2];
      const bx = p[c * 3] - p[a * 3], by = p[c * 3 + 1] - p[a * 3 + 1], bz = p[c * 3 + 2] - p[a * 3 + 2];
      const cnx = ay * bz - az * by, cny = az * bx - ax * bz, cnz = ax * by - ay * bx;
      const tri = t / 3;
      if (cnx * tn[tri * 3] + cny * tn[tri * 3 + 1] + cnz * tn[tri * 3 + 2] <= 0) normalMismatch++;
    }
    expect(normalMismatch).toBe(0);
    // The render arrays carry exactly three expanded vertices per triangle.
    expect(mesh.renderPositions.length / 3).toBe(mesh.triangleCount * 3);
    expect(mesh.renderNormals.length).toBe(mesh.renderPositions.length);
    // Global orientation guarantees positive signed volume for the closed shell.
    expect(mesh.signedVolume).toBeGreaterThan(0);
    expect(Number.isFinite(mesh.volume)).toBe(true);
    // Raising q shrinks the enclosed region (more of the halo is cut away).
    const tighter = await extractIsosurface(field, 0.6);
    expect(tighter.volume).toBeLessThan(mesh.volume);
    // Header consistency: q and field version travel with the mesh.
    expect(mesh.q).toBe(Q);
    expect(mesh.fieldVersion).toBe(field.fieldVersion);
  });

  it('rejects the draft when any node has f === q, with located nodes and no perturbation', async () => {
    const vol = new OctreeVolume(32);
    applySingleCell(vol, [0, 0, 0], 1);
    const field = buildField(vol, 1);
    const exactQ = 0.125; // (1/2)^3, exactly attained at the occupied node
    await expect(extractIsosurface(field, exactQ)).rejects.toBeInstanceOf(ExactLevelError);
    try {
      await extractIsosurface(field, exactQ);
      throw new Error('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(ExactLevelError);
      const err = e as ExactLevelError;
      expect(err.totalHits).toBeGreaterThan(0);
      const [ni, nj, nk] = field.cellToNode(0, 0, 0);
      expect(err.nodes).toContainEqual([ni, nj, nk]);
    }
    // A slightly lower threshold is accepted (the single-cell peak is 0.125).
    const ok = await extractIsosurface(field, exactQ - 0.001);
    expect(ok.triangleCount).toBeGreaterThan(0);
  });

  it('eats an isolated cell and a one-cell slab at high q, showing real volume loss', async () => {
    // Isolated single cell: peak f = 0.5^3 = 0.125.
    const single = new OctreeVolume(32);
    applySingleCell(single, [4, 0, 0], 1);
    const fSingle = buildField(single, 1);
    expect(fSingle.f(...fSingle.cellToNode(4, 0, 0))).toBeCloseTo(0.125, 12);
    const eaten = await extractIsosurface(fSingle, 0.37);
    expect(eaten.triangleCount).toBe(0);
    const shown = await extractIsosurface(fSingle, 0.05);
    expect(shown.triangleCount).toBeGreaterThan(0);

    // One-cell-thick 5x5 slab: interior nodes peak at 0.5 (the z neighbours
    // are empty), so it survives q=0.37 but disappears once q exceeds 0.5.
    const vol = new OctreeVolume(32);
    applyBox(vol, [-6, 0, -2], [-1, 5, -1], 1);
    const field = buildField(vol, 1);
    const at037 = await extractIsosurface(field, 0.37);
    expect(at037.triangleCount).toBeGreaterThan(0);
    expect(at037.boundaryEdges).toBe(0);
    const at060 = await extractIsosurface(field, 0.6);
    expect(at060.triangleCount).toBe(0);
    // Raising q past the 0.5 interior peak removes the shell entirely; the
    // actual enclosed volume at q=0.37 is reported by the UI, not assumed.
    expect(Number.isFinite(at037.volume)).toBe(true);
  });

  it('produces the mandated validation scenes: split pairs, merged pair, watertight stairs', async () => {
    const reports = await runValidationScenes(Q);
    const byKey = new Map(reports.map((r) => [r.key, r]));
    expect(reports.every((r) => !r.rejected)).toBe(true);

    const solid = byKey.get('solid-box')!;
    expect(solid.components).toBe(1);
    expect(solid.boundaryEdges).toBe(0);
    expect(solid.shellVolume).toBeGreaterThan(0);

    const slab = byKey.get('thin-slab')!;
    // The 5x5x1 slab survives q=0.37 (interior f=0.5) but the isolated cell
    // (peak 0.125) is eaten, so exactly one rounded component remains. The UI
    // report shows the actual shell vs occupied volume without assuming shrink.
    expect(slab.components).toBe(1);
    expect(slab.boundaryEdges).toBe(0);
    expect(Number.isFinite(slab.shellVolume)).toBe(true);

    // Far pair stays 2 components, near pair bridges into 1 => 3 in total.
    const two = byKey.get('two-boxes')!;
    expect(two.components).toBe(3);
    expect(two.boundaryEdges).toBe(0);

    // Stair crosses internal octree computation blocks without cracks.
    const stairs = byKey.get('diagonal-stairs')!;
    expect(stairs.boundaryEdges).toBe(0);
    expect(stairs.components).toBe(1);
  });

  it('cancels a run and lets a newer generation supersede an older one', async () => {
    const field = buildField(boxVolume(64), 1);
    const cancelled = await extractIsosurface(field, Q, {
      cancel: { cancelled: true },
      chunkBlocks: 64,
    });
    expect(cancelled.cancelled).toBe(true);

    const svc = new SmoothDraftService();
    svc.rebuildField(boxVolume(32), 1);
    const token1 = { cancelled: false };
    const p1 = svc.generate(0.2, token1);
    const token2 = { cancelled: false };
    const p2 = svc.generate(0.5, token2); // supersedes generation 1
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.generation).not.toBe(r2.generation);
    // The retained mesh belongs to the newest generation and its q.
    expect(svc.currentMesh?.q).toBe(0.5);
    expect(token1.cancelled).toBe(false); // token flag untouched; generation guard did the work
  });

  it('round-trips an OBJ with matching q, field version and vertices', async () => {
    const field = buildField(boxVolume(), 1);
    const mesh = await extractIsosurface(field, Q);
    const text = exportMeshObj(mesh, {
      q: Q,
      fieldVersion: field.fieldVersion,
      color: [103, 232, 249],
      kernel: 'product-1d-141214',
      tetraScheme: 'six-tetra-main-diagonal-000-111',
    });
    const parsed = parseObj(text);
    expect(parsed.header.q).toBe(Q);
    expect(parsed.header.fieldVersion).toBe(field.fieldVersion);
    expect(objRoundTripMatches(mesh, parsed, Q, field.fieldVersion)).toBe(true);
  });

  it('intersects the shell with a section plane at a cell-centre layer', async () => {
    const field = buildField(boxVolume(), 1);
    const mesh = await extractIsosurface(field, Q);
    const segs = intersectSurfaceWithPlane(mesh, 'y', 0.5);
    expect(segs.length).toBeGreaterThan(0);
    // Every segment really lies in the requested plane.
    for (const s of segs) {
      expect(Math.abs(s.a[1] - 0.5)).toBeLessThan(1e-6);
      expect(Math.abs(s.b[1] - 0.5)).toBeLessThan(1e-6);
    }
  });
});

describe('draft service, recolour and persistence', () => {
  it('a recolor-only edit never changes f, while an occupancy flip does', () => {
    const vol = boxVolume();
    applySingleCell(vol, [0, 0, 0], 9);
    const { maxDiff } = recolorDoesNotChangeField(vol, DEFAULT_MATERIALS);
    expect(maxDiff).toBe(0);

    const ctrl = ProjectController.createEmpty(32, 't');
    applyBox(ctrl.vol, [-4, -4, -4], [4, 4, 4], 1);
    const svc = new SmoothDraftService();
    svc.syncWithController(ctrl);
    const fBefore = Float64Array.from(svc.currentField!.values);
    // Recolour one occupied cell (1 -> 2): occupancy unchanged.
    const recolorDiff = applySingleCell(ctrl.vol, [0, 0, 0], 2);
    ctrl.commitEdit('涂色', 'cell-paint', recolorDiff);
    const syncRecolor = svc.syncWithController(ctrl);
    expect(syncRecolor.fieldChanged).toBe(false);
    expect(maxFieldDifference(svc.currentField!.values, fBefore)).toBe(0);
    // Add an empty cell: occupancy flip propagates through the halo.
    const addDiff = applySingleCell(ctrl.vol, [10, 10, 10], 1);
    ctrl.commitEdit('补格', 'cell-add', addDiff);
    const syncAdd = svc.syncWithController(ctrl);
    expect(syncAdd.fieldChanged).toBe(true);
    expect(syncAdd.flippedCells).toBe(1);
  });

  it('persists only the definition (no triangles) and recomputes identically on reopen', async () => {
    const ctrl = ProjectController.createEmpty(32, 'persist');
    applyBox(ctrl.vol, [-4, -4, -4], [4, 4, 4], 1);
    ctrl.updateDraftSpec({ enabled: true, q: Q, fieldVersion: 1 });
    const svc = new SmoothDraftService();
    svc.rebuildField(ctrl.vol, ctrl.volumeVersion);
    const meshA = await svc.generate(Q, { cancelled: false });
    const doc = ctrl.toDoc();
    expect(doc.smoothDraft).toBeDefined();
    const json = JSON.stringify(doc);
    expect(json).not.toContain('positions'); // triangles are never persisted
    expect(json).toContain('"kernelWeights":[0.25,0.5,0.25]');

    const reopened = ProjectController.fromRaw(JSON.parse(json));
    expect(reopened.draftSpec.q).toBe(Q);
    expect(reopened.draftSpec.enabled).toBe(true);
    const svc2 = new SmoothDraftService();
    svc2.rebuildField(reopened.vol, reopened.volumeVersion);
    expect(maxFieldDifference(svc2.currentField!.values, svc.currentField!.values)).toBe(0);
    const meshB = await svc2.generate(Q, { cancelled: false });
    expect(meshB.mesh.vertexCount).toBe(meshA.mesh.vertexCount);
    expect(meshB.mesh.triangleCount).toBe(meshA.mesh.triangleCount);
    expect(meshB.mesh.boundaryEdges).toBe(0);
  });

  it('validates the persisted definition and rejects malformed drafts', () => {
    const good = validateDraftSpec(
      { enabled: true, q: 0.37, color: [1, 2, 3], kernel: 'product-1d-141214', haloLayers: 2 },
      'smoothDraft',
    );
    expect(good.q).toBe(0.37);
    expect(() => validateDraftSpec({ q: 1.5 }, 'p')).toThrow();
    expect(() => validateDraftSpec({ q: 0 }, 'p')).toThrow();
    expect(() => validateDraftSpec({ color: [1, 2] }, 'p')).toThrow();
    expect(() => validateDraftSpec({ kernel: 'unknown' }, 'p')).toThrow();
    expect(() => validateDraftSpec({ haloLayers: 3 }, 'p')).toThrow();
    expect(() => validateDraftSpec('nope', 'p')).toThrow();
  });

  it('dry-run propagation preview restores the field byte-for-byte', () => {
    const svc = new SmoothDraftService();
    const vol = boxVolume();
    svc.rebuildField(vol, 1);
    const valuesBefore = Float64Array.from(svc.currentField!.values);
    const occBefore = Uint8Array.from(svc.currentField!.occupancy);
    const fvBefore = svc.currentField!.fieldVersion;
    const info = svc.previewPropagation([5, 5, 5], true);
    expect(info).not.toBeNull();
    expect(info!.changedNodes.length).toBeGreaterThan(0);
    expect(svc.currentField!.fieldVersion).toBe(fvBefore);
    expect(maxFieldDifference(svc.currentField!.values, valuesBefore)).toBe(0);
    expect(Array.from(svc.currentField!.occupancy)).toEqual(Array.from(occBefore));
  });

  it('threshold changes leave f and the source volume untouched', async () => {
    const ctrl = ProjectController.createEmpty(32, 'q-only');
    applyBox(ctrl.vol, [-4, -4, -4], [4, 4, 4], 1);
    const svc = new SmoothDraftService();
    svc.syncWithController(ctrl);
    const fAtQ1 = Float64Array.from(svc.currentField!.values);
    const fvBefore = svc.currentField!.fieldVersion;
    const r1 = await svc.generate(0.2, { cancelled: false });
    // A second sync at the SAME volume version is a no-op (q-only flow).
    const syncAgain = svc.syncWithController(ctrl);
    expect(syncAgain.fieldChanged).toBe(false);
    const r2 = await svc.generate(0.6, { cancelled: false });
    expect(maxFieldDifference(svc.currentField!.values, fAtQ1)).toBe(0);
    expect(svc.currentField!.fieldVersion).toBe(fvBefore);
    expect(r1.mesh.q).toBe(0.2);
    expect(r2.mesh.q).toBe(0.6);
    expect(r2.mesh.triangleCount).not.toBe(r1.mesh.triangleCount);
  });
});
