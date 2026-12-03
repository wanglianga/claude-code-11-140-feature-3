import { describe, expect, it } from 'vitest';
import {
  boxBoundsFromCells,
  coordOfKey,
  inDomain,
  keyOf,
} from '../src/core/coords';
import { OctreeVolume, ProjectImportError } from '../src/core/octree';
import {
  applyBox,
  applySingleCell,
  applySphere,
  mergeDiffs,
  sphereIncludedCells,
} from '../src/core/ops';
import { raycastVolume } from '../src/core/raycast';
import { buildSurfaceGeometry, checkWinding } from '../src/core/geometry';
import { buildSectionImage } from '../src/core/section';
import { ProjectController } from '../src/core/controller';
import {
  DEFAULT_MATERIALS,
  docFromVolume,
  parseAndBuild,
} from '../src/core/project';
import { buildTunnelSample } from '../src/core/samples';
import type { ProjectDoc } from '../src/core/types';

describe('coordinate semantics', () => {
  it('uses half-open [-S/2, S/2) integer cell ranges for all sizes', () => {
    for (const S of [32, 64, 128] as const) {
      const lo = -S / 2;
      expect(inDomain(S, lo, 0, 0)).toBe(true);
      expect(inDomain(S, S / 2 - 1, S / 2 - 1, S / 2 - 1)).toBe(true);
      expect(inDomain(S, lo - 1, 0, 0)).toBe(false);
      expect(inDomain(S, S / 2, 0, 0)).toBe(false);
      expect(inDomain(S, 0, S / 2, 0)).toBe(false);
    }
  });

  it('round-trips keys including negative coordinates', () => {
    const S = 128;
    const cases: Array<[number, number, number]> = [
      [-64, -64, -64],
      [63, 63, 63],
      [-1, 0, 1],
      [0, -32, 47],
      [63, -64, 0],
    ];
    for (const [x, y, z] of cases) {
      const k = keyOf(S, x, y, z);
      expect(coordOfKey(S, k)).toEqual([x, y, z]);
    }
  });

  it('builds half-open box bounds from dragged inclusive cells', () => {
    expect(boxBoundsFromCells([3, 5, 1], [7, 2, 9])).toEqual({
      lo: [3, 2, 1],
      hi: [8, 6, 10],
    });
  });
});

describe('octree storage', () => {
  it('starts as one uniform empty root node with S^3 resident slots', () => {
    const vol = new OctreeVolume(128);
    const st = vol.stats();
    expect(st.liveNodes).toBe(1);
    expect(st.leafNodes).toBe(1);
    expect(st.residentSlots).toBe(128 ** 3);
    expect(st.occupiedCells).toBe(0);
    expect(vol.checksum()).toBe(new OctreeVolume(128).checksum());
  });

  it('reads/writes negative-side corner cells and rejects out-of-domain', () => {
    const vol = new OctreeVolume(32);
    expect(vol.setCell(-16, -16, -16, 1)).toBe(true);
    expect(vol.setCell(15, 15, 15, 2)).toBe(true);
    expect(vol.get(-16, -16, -16)).toBe(1);
    expect(vol.get(15, 15, 15)).toBe(2);
    expect(vol.setCell(-17, 0, 0, 1)).toBe(false);
    expect(vol.setCell(16, 0, 0, 1)).toBe(false);
    expect(vol.get(16, 0, 0)).toBe(0); // OOB reads as empty
  });

  it('splits on write and merges uniform siblings back (real counters)', () => {
    const vol = new OctreeVolume(32);
    // Eight unit cells of a 2^3 block at the negative corner.
    for (const x of [-16, -15])
      for (const y of [-16, -15])
        for (const z of [-16, -15]) vol.setCell(x, y, z, 1);
    expect(vol.stats().splitCount).toBeGreaterThan(0);
    expect(vol.stats().occupiedCells).toBe(8);
    const mergesBefore = vol.stats().mergeCount;
    vol.compact();
    const st = vol.stats();
    expect(st.mergeCount).toBeGreaterThan(mergesBefore);
    // The 2^3 block is now one size-2 uniform leaf.
    let size2Leaves = 0;
    vol.forEachSolidLeaf((l) => {
      if (l.size === 2 && l.mat === 1) size2Leaves++;
    });
    expect(size2Leaves).toBe(1);
    for (const x of [-16, -15])
      for (const y of [-16, -15])
        for (const z of [-16, -15]) expect(vol.get(x, y, z)).toBe(1);
  });

  it('keeps split/merge counters cumulative across edit+undo-style rewrites', () => {
    const vol = new OctreeVolume(64);
    const d1 = applySingleCell(vol, [0, 0, 0], 1);
    expect(d1.changes).toHaveLength(1);
    const splitsAfterAdd = vol.stats().splitCount;
    applySingleCell(vol, [0, 0, 0], 0);
    expect(vol.stats().mergeCount).toBeGreaterThan(0);
    // Re-adding splits the merged leaf again.
    applySingleCell(vol, [0, 0, 0], 1);
    expect(vol.stats().splitCount).toBeGreaterThan(splitsAfterAdd);
  });
});

describe('box and sphere brushes', () => {
  it('applies half-open ranges exactly', () => {
    const vol = new OctreeVolume(32);
    const d = applyBox(vol, [-1, -1, -1], [2, 2, 2], 1);
    expect(d.changes).toHaveLength(27);
    expect(vol.get(-1, -1, -1)).toBe(1);
    expect(vol.get(1, 1, 1)).toBe(1);
    expect(vol.get(2, 0, 0)).toBe(0); // hi exclusive
    const erased = applyBox(vol, [0, 0, 0], [1, 1, 1], 0);
    expect(erased.removed).toBe(1);
    expect(vol.get(0, 0, 0)).toBe(0);
    expect(vol.get(0, 1, 0)).toBe(1);
  });

  it('includes sphere cells by cell-centre distance <= radius', () => {
    const vol = new OctreeVolume(32);
    const included = sphereIncludedCells(32, [0.5, 0.5, 0.5], 1);
    // Centre cell + 6 face neighbours at distance exactly 1; edge neighbours
    // are at sqrt(2) and excluded.
    expect(included).toHaveLength(7);
    const d = applySphere(vol, [0.5, 0.5, 0.5], 1, 9);
    expect(d.changes).toHaveLength(7);
    expect(vol.get(0, 0, 0)).toBe(9);
    expect(vol.get(1, 0, 0)).toBe(9);
    expect(vol.get(0, 1, 0)).toBe(9);
    expect(vol.get(1, 1, 0)).toBe(0);
  });

  it('counts and skips sphere candidates crossing the domain boundary', () => {
    const vol = new OctreeVolume(32); // x ∈ [-16, 16)
    const d = applySphere(vol, [15.5, 0.5, 0.5], 2, 11);
    expect(d.outOfDomain).toBeGreaterThan(0);
    expect(vol.get(15, 0, 0)).toBe(11);
    // No write ever lands outside the domain.
    expect(vol.get(16, 0, 0)).toBe(0);
    for (let x = 16; x < 20; x++) expect(vol.get(x, 0, 0)).toBe(0);
  });

  it('merges overlapping dabs into one atomic diff with correct from/to', () => {
    const vol = new OctreeVolume(32);
    const d1 = applySphere(vol, [0.5, 0.5, 0.5], 1, 1); // 0 -> 1
    const d2 = applySingleCell(vol, [0, 0, 0], 2); // 1 -> 2
    const merged = mergeDiffs([d1, d2]);
    const center = merged.changes.find((c) => c.k === keyOf(32, 0, 0, 0));
    // Net atomic change restores the original empty cell on undo.
    expect(center?.from).toBe(0);
    expect(center?.to).toBe(2);
    // Net result: all 7 sphere cells are occupied afterwards (centre gold→...→id2).
    expect(merged.added).toBe(7);
    expect(merged.recolored).toBe(0);
    expect(merged.changes).toHaveLength(7);
  });
});

describe('ray picking', () => {
  function boxScene(): OctreeVolume {
    const vol = new OctreeVolume(128);
    applyBox(vol, [-8, -2, -2], [-4, 2, 2], 1); // 4^3 box at negative x
    return vol;
  }

  it('hits the first solid cell and reports the entry face (positive ray)', () => {
    const vol = boxScene();
    const hit = raycastVolume(vol, { origin: [-20, 0, 0], dir: [1, 0, 0] });
    expect(hit.cell).toEqual([-8, 0, 0]);
    expect(hit.faceNormal).toEqual([-1, 0, 0]);
    expect(hit.addTarget).toEqual([-9, 0, 0]);
    expect(hit.addTargetInDomain).toBe(true);
    expect(hit.originInside).toBe(false);
    expect(hit.probes).toBeGreaterThan(0);
  });

  it('works travelling negative and picks the far-side entry face', () => {
    const vol = boxScene();
    const hit = raycastVolume(vol, { origin: [20, 0, 0], dir: [-1, 0, 0] });
    expect(hit.cell).toEqual([-5, 0, 0]);
    expect(hit.faceNormal).toEqual([1, 0, 0]);
    expect(hit.addTarget).toEqual([-4, 0, 0]);
  });

  it('picks cells on the negative side of the domain', () => {
    const vol = new OctreeVolume(32);
    applySingleCell(vol, [-16, -16, -16], 1);
    const hit = raycastVolume(vol, { origin: [-20, -16, -16], dir: [1, 0, 0] });
    expect(hit.cell).toEqual([-16, -16, -16]);
    expect(hit.faceNormal).toEqual([-1, 0, 0]);
  });

  it('resolves a ray exactly through a cell corner with X>Y>Z face priority', () => {
    const vol = new OctreeVolume(32);
    applySingleCell(vol, [0, 0, 0], 1);
    // Line o=(-2,-2,-2) + t*(1,1,1) passes the corner (0,0,0) then enters C.
    const hit = raycastVolume(vol, { origin: [-2, -2, -2], dir: [1, 1, 1] });
    expect(hit.cell).toEqual([0, 0, 0]);
    expect(hit.faceNormal).toEqual([-1, 0, 0]); // X priority among 3 tied faces
  });

  it('resolves an exact edge crossing with X priority over Y', () => {
    const vol = new OctreeVolume(32);
    applySingleCell(vol, [0, 0, 0], 1);
    const hit = raycastVolume(vol, { origin: [-2, -2, 0], dir: [1, 1, 0] });
    expect(hit.cell).toEqual([0, 0, 0]);
    expect(hit.faceNormal).toEqual([-1, 0, 0]);
  });

  it('reports origin-inside instead of hitting behind the camera', () => {
    const vol = new OctreeVolume(32);
    applySingleCell(vol, [5, 5, 5], 1);
    const hit = raycastVolume(vol, { origin: [5.5, 5.5, 5.5], dir: [0, 0, -1] });
    expect(hit.originInside).toBe(true);
    expect(hit.originCell).toEqual([5, 5, 5]);
    expect(hit.cell).toBeNull();
  });

  it('returns miss for rays through empty space and degenerate directions', () => {
    const vol = new OctreeVolume(32);
    expect(raycastVolume(vol, { origin: [0, 0, 0], dir: [1, 0, 0] }).cell).toBeNull();
    expect(raycastVolume(vol, { origin: [0, 0, 0], dir: [0, 0, 0] }).cell).toBeNull();
  });
});

describe('surface geometry', () => {
  it('emits 6 faces for an isolated cell with correct winding', () => {
    const vol = new OctreeVolume(32);
    applySingleCell(vol, [0, 0, 0], 1);
    const geo = buildSurfaceGeometry(vol, DEFAULT_MATERIALS);
    expect(geo.faceCount).toBe(6);
    expect(geo.triangleCount).toBe(12);
    expect(checkWinding(geo).ok).toBe(true);
  });

  it('does not build a wall between two adjacent different materials', () => {
    const vol = new OctreeVolume(32);
    applySingleCell(vol, [0, 0, 0], 1);
    applySingleCell(vol, [1, 0, 0], 2);
    const geo = buildSurfaceGeometry(vol, DEFAULT_MATERIALS);
    // Each cell loses its shared +X/-X face → 5 + 5 = 10 exposed quads.
    expect(geo.faceCount).toBe(10);
    expect(checkWinding(geo).ok).toBe(true);
    // No emitted quad lies on the shared plane x=1 (all its vertices x=1).
    const p = geo.positions;
    // Directly verify via positions: no emitted quad lies on the shared plane
    // x=1 with an ±X normal (the interface between the two different materials).
    let interfaceQuads = 0;
    for (let v = 0; v < geo.vertexCount; v += 4) {
      const px = [0, 1, 2, 3].map((i) => p[(v + i) * 3]);
      const nx = geo.normals[v * 3];
      if (px.every((x) => Math.abs(x - 1) < 1e-6) && Math.abs(nx) === 1) interfaceQuads++;
    }
    expect(interfaceQuads).toBe(0);
  });

  it('renders a through-hole and a closed cavity with the expected face counts', () => {
    const vol = new OctreeVolume(128);
    applyBox(vol, [-32, -32, -32], [32, 32, 32], 1);
    // Through tunnel along X.
    applyBox(vol, [-32, -8, -6], [32, 8, 6], 0);
    const tunnel = buildSurfaceGeometry(vol, DEFAULT_MATERIALS);
    const outerIntact = 6 * 64 * 64;
    // The bore spans the full X extent, so it removes two 16*12 openings from
    // the outer ±X faces and adds the four tunnel walls (perimeter 28 * 64).
    const openings = 2 * (2 * 8) * (2 * 6);
    const tunnelWall = 2 * 64 * (2 * 8 + 2 * 6); // perimeter 28 * length 64
    expect(tunnel.faceCount).toBe(outerIntact - openings + tunnelWall);

    const vol2 = new OctreeVolume(128);
    applyBox(vol2, [-32, -32, -32], [32, 32, 32], 1);
    applyBox(vol2, [-12, -12, -12], [12, 12, 12], 0);
    const cavity = buildSurfaceGeometry(vol2, DEFAULT_MATERIALS);
    expect(cavity.faceCount).toBe(6 * 64 * 64 + 6 * 24 * 24);
  });
});

describe('section image', () => {
  it('maps a marked cell to the documented pixel and reads real materials', () => {
    const vol = new OctreeVolume(32);
    applySingleCell(vol, [3, -4, 5], 9); // gold
    const img = buildSectionImage(vol, 'y', -4, DEFAULT_MATERIALS);
    // axis y: u = x + O = 3+16 = 19; v = O-1-z = 15-5 = 10.
    expect(img.coordAtPixel(19, 10)).toEqual([3, -4, 5]);
    expect(img.cellIds[10 * 32 + 19]).toBe(9);
    const p = (10 * 32 + 19) * 4;
    expect([img.rgba[p], img.rgba[p + 1], img.rgba[p + 2]]).toEqual([232, 196, 72]);
    // A different layer does not see the cell (observation is layer-specific).
    const other = buildSectionImage(vol, 'y', -3, DEFAULT_MATERIALS);
    expect(other.cellIds[10 * 32 + 19]).toBe(0);
  });
});

describe('history and controller', () => {
  it('undoes a whole box and restores selection; redo restores it', () => {
    const ctrl = ProjectController.createEmpty(64, 't');
    const diff = applyBox(ctrl.vol, [-16, -16, -16], [16, 16, 16], 1);
    ctrl.commitEdit('整盒填充', 'box-fill', diff, { cell: [0, 0, 0], materialId: 1 });
    // [-16,16)^3 is 32^3 = 32768 cells (half-open).
    expect(ctrl.vol.stats().occupiedCells).toBe(32768);
    expect(ctrl.selection?.cell).toEqual([0, 0, 0]);

    expect(ctrl.undo()).toBe(true);
    expect(ctrl.vol.stats().occupiedCells).toBe(0);
    expect(ctrl.selection).toBeNull(); // selectionBefore was null
    expect(ctrl.history.canRedo).toBe(true);

    expect(ctrl.redo()).toBe(true);
    expect(ctrl.vol.stats().occupiedCells).toBe(32768);
    expect(ctrl.selection?.cell).toEqual([0, 0, 0]);
  });

  it('discards the redo branch after a new edit and bumps version tokens', () => {
    const ctrl = ProjectController.createEmpty(32, 't');
    const d1 = applySingleCell(ctrl.vol, [0, 0, 0], 1);
    ctrl.commitEdit('add', 'cell-add', d1, { cell: [0, 0, 0] });
    const v1 = ctrl.volumeVersion;
    ctrl.undo();
    expect(ctrl.history.redoDepth).toBe(1);
    const d2 = applySingleCell(ctrl.vol, [1, 0, 0], 2);
    ctrl.commitEdit('paint', 'cell-paint', d2, { cell: [1, 0, 0] });
    expect(ctrl.history.redoDepth).toBe(0);
    expect(ctrl.volumeVersion).toBeGreaterThan(v1);
    // The undone cell stays empty; the new cell exists.
    expect(ctrl.vol.get(0, 0, 0)).toBe(0);
    expect(ctrl.vol.get(1, 0, 0)).toBe(2);
  });

  it('round-trips a populated project JSON cell-by-cell', () => {
    const vol = new OctreeVolume(32);
    applyBox(vol, [-8, -8, -8], [8, 8, 8], 1);
    applyBox(vol, [-4, -4, -4], [4, 4, 4], 0);
    applySphere(vol, [0.5, 8.5, 0.5], 3, 11);
    applySingleCell(vol, [0, 0, 0], 9);
    const doc = docFromVolume(vol, DEFAULT_MATERIALS, { name: 'roundtrip' });
    const json = JSON.stringify(doc);
    const parsed = parseAndBuild(JSON.parse(json));
    expect(parsed.doc.checksum).toBe(doc.checksum);
    for (let k = 0; k < 32 ** 3; k++) {
      expect(parsed.volume.getByKey(k)).toBe(vol.getByKey(k));
    }
  });

  it('rejects unknown materials, bad sizes, missing checksum and truncated data', () => {
    const doc = buildTunnelSample();
    const raw: ProjectDoc = JSON.parse(JSON.stringify(doc));

    // Unknown material id referenced by the tree.
    const badUnknown = JSON.parse(JSON.stringify(raw)) as ProjectDoc;
    const root = badUnknown.volume.root as { l?: number; c?: unknown[] };
    root.l = 99;
    expect(() => parseAndBuild(badUnknown)).toThrow(ProjectImportError);

    // Wrong domain size with a mismatched checksum.
    const badSize = JSON.parse(JSON.stringify(raw)) as ProjectDoc;
    badSize.domain.size = 64;
    expect(() => parseAndBuild(badSize)).toThrow();

    // Missing checksum.
    const noChecksum = JSON.parse(JSON.stringify(raw)) as ProjectDoc;
    delete (noChecksum as Partial<ProjectDoc>).checksum;
    expect(() => parseAndBuild(noChecksum)).toThrow(ProjectImportError);

    // Bad RGB.
    const badRgb = JSON.parse(JSON.stringify(raw)) as ProjectDoc;
    badRgb.materials[0].rgb = [300, 0, 0];
    expect(() => parseAndBuild(badRgb)).toThrow(ProjectImportError);

    // Truncated JSON cannot parse at all.
    expect(() => parseAndBuild(JSON.parse(JSON.stringify(doc).slice(0, 500)))).toThrow();

    // A failed parse is atomic: the good document still builds and a controller
    // constructed from it keeps its checksum.
    expect(() => ProjectController.fromRaw(badUnknown)).toThrow(ProjectImportError);
    const ctrl = ProjectController.fromRaw(JSON.parse(JSON.stringify(doc)));
    expect(ctrl.vol.checksum()).toBe(doc.checksum);
  });

  it('loads the tunnel sample with a real through-hole and patched cells', () => {
    const doc = buildTunnelSample();
    const { volume } = parseAndBuild(JSON.parse(JSON.stringify(doc)));
    // Tunnel bore along X at y=0,z=0 is open except where the two oak support
    // frames (single X layers at x=-12 and x=11) cross the centreline.
    for (let x = -36; x < 36; x++) {
      if (x === -12 || x === 11) continue;
      expect(volume.get(x, 0, 0)).toBe(0);
    }
    expect(volume.get(-12, 0, 0)).toBe(3);
    expect(volume.get(11, 0, 0)).toBe(3);
    // Block material remains around the bore.
    expect(volume.get(-36, 20, 0)).toBe(1);
    expect(volume.get(0, 30, 0)).toBe(1);
    // Patched gold cells inside.
    expect(volume.get(0, -6, 0)).toBe(9);
    expect(volume.get(6, 5, 0)).toBe(8);
  });
});
