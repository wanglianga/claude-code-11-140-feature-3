import { describe, expect, it } from 'vitest';
import { BENCH_PHASES, formatBenchReport, runBenchmark } from '../src/core/benchmark';
import { DenseVolume, OctreeVolume } from '../src/core/octree';
import { DEFAULT_MATERIALS } from '../src/core/project';
import { coordOfKey } from '../src/core/coords';
import { History } from '../src/core/history';
import { applyBox } from '../src/core/ops';

/**
 * Full 128-domain scenario: run the mandated prepare/box/cavity/toggle/
 * boundary-stroke sequence on the octree AND replay every phase on an
 * independent dense Uint8Array reference, then compare ALL 2,097,152 cells.
 * Also exercises whole-box undo through History and prints the measured report.
 */
describe('128 scenario vs dense reference', () => {
  it('matches the dense volume cell-by-cell after every phase and records real costs', () => {
    const oct = new OctreeVolume(128);
    const dense = new DenseVolume(128, 0);

    const report = runBenchmark(oct, DEFAULT_MATERIALS);

    // Replay the exact same phase functions on the dense reference.
    for (const phase of BENCH_PHASES) {
      phase.run(dense);
    }

    // 1) Checksum agreement (same canonical key order FNV).
    expect(oct.checksum()).toBe(dense.checksum());

    // 2) Cell-by-cell comparison of every one of the S^3 cells.
    const S = 128;
    let mismatches = 0;
    let first: string | null = null;
    for (let k = 0; k < S * S * S; k++) {
      const [x, y, z] = coordOfKey(S, k);
      const a = oct.get(x, y, z);
      const b = dense.get(x, y, z);
      if (a !== b) {
        mismatches++;
        if (!first) first = `key=${k} cell=(${x},${y},${z}) oct=${a} dense=${b}`;
      }
    }
    expect(mismatches, first ?? 'cell mismatch').toBe(0);

    // 3) Headline geometry invariants at the key phases.
    const byKey = new Map(report.steps.map((s) => [s.key, s]));
    expect(byKey.get('empty')?.faces).toBe(0);
    expect(byKey.get('box')?.faces).toBe(6 * 64 * 64);
    expect(byKey.get('cavity')?.faces).toBe(6 * 64 * 64 + 6 * 24 * 24);

    // toggle-1 adds a gold cell inside the closed cavity: +6 exposed faces.
    const t1 = byKey.get('toggle-1')!;
    expect(t1.label).toContain('补金格');
    expect(t1.faces).toBe(6 * 64 * 64 + 6 * 24 * 24 + 6);
    // toggle-2 deletes it again: back to cavity face count.
    expect(byKey.get('toggle-2')?.faces).toBe(6 * 64 * 64 + 6 * 24 * 24);

    // The ray probe from outside always meets the outer box (-X face cell).
    expect(t1.rayHit).toEqual([-32, -20, -20]);
    expect(t1.rayFace).toEqual([-1, 0, 0]);
    expect((t1.rayProbes ?? 0) > 0).toBe(true);

    // Boundary stroke really visited out-of-domain candidates and wrote
    // in-domain cells only.
    const edge = byKey.get('edge-stroke')!;
    expect(edge.outOfDomain).toBeGreaterThan(0);
    expect(edge.changed).toBeGreaterThan(0);
    expect(oct.get(63, 0, 0)).toBe(11);
    expect(oct.get(64, 0, 0)).toBe(0);

    // Tree accounting is real: the big box preparation created and merged many
    // nodes; cumulative split/merge counters are positive and live node count
    // is a small fraction of S^3.
    expect(report.totalSplits).toBeGreaterThan(0);
    expect(report.totalMerges).toBeGreaterThan(0);
    expect(report.finalNodes).toBeLessThan(5000);
    expect(report.finalOccupied).toBeGreaterThan(0);

    // Every step carries measured timings (numbers, non-negative).
    for (const s of report.steps) {
      expect(Number.isFinite(s.geometryMs)).toBe(true);
      expect(s.geometryMs).toBeGreaterThanOrEqual(0);
      expect(s.nodesAfter).toBeGreaterThan(0);
    }

    // Print the report so `npm test` output carries the verification evidence.
    // eslint-disable-next-line no-console
    console.log('\n' + formatBenchReport(report) + '\n');
  }, 120000);

  it('whole-box undo restores the exact empty tree checksum and redo rebuilds it', () => {
    const vol = new OctreeVolume(128);
    const h = new History();
    const box = applyBox(vol, [-32, -32, -32], [32, 32, 32], 1);
    h.commit('整盒', 'box-fill', box, null, { cell: [0, 0, 0] });
    const filledChecksum = vol.checksum();
    expect(vol.stats().occupiedCells).toBe(64 ** 3);
    expect(vol.stats().liveNodes).toBeLessThan(100);

    h.undo(vol);
    expect(vol.stats().occupiedCells).toBe(0);
    expect(vol.checksum()).toBe(new OctreeVolume(128).checksum());
    expect(vol.stats().liveNodes).toBe(1); // merged all the way back to root

    h.redo(vol);
    expect(vol.checksum()).toBe(filledChecksum);
    expect(vol.stats().occupiedCells).toBe(64 ** 3);
  }, 120000);

  it('persists and reopens the benchmark project through strict JSON validation', () => {
    const oct = new OctreeVolume(128);
    runBenchmark(oct, DEFAULT_MATERIALS);
    const doc = {
      format: 'voxel-tunnel-project' as const,
      formatVersion: 1 as const,
      id: 'bench-128',
      name: 'bench',
      domain: {
        size: 128 as const,
        coordinateOrigin: [-64, -64, -64] as [number, number, number],
        coordinateConvention: 'test',
      },
      materials: DEFAULT_MATERIALS,
      volume: { encoding: 'octree-v1' as const, root: oct.serialize() },
      checksum: oct.checksum(),
      revision: 1,
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
    };
    const json = JSON.stringify(doc);
    // Simulate refresh: parse the stored JSON again and compare every cell.
    const { volume: reopened } = await_import(json);
    for (let k = 0; k < 128 ** 3; k += 97) {
      // Spot-check a stride plus full checksum below.
      const [x, y, z] = coordOfKey(128, k);
      expect(reopened.get(x, y, z)).toBe(oct.get(x, y, z));
    }
    expect(reopened.checksum()).toBe(oct.checksum());
  }, 120000);
});

// Dynamic import keeps the test header simple; parseAndBuild is sync anyway.
import { parseAndBuild } from '../src/core/project';
function await_import(json: string) {
  return parseAndBuild(JSON.parse(json));
}
