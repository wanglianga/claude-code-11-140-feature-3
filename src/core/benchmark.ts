import { buildSectionImage } from './section';
import { buildSurfaceGeometry } from './geometry';
import { applyBox, applySingleCell, applySphere, mergeDiffs, emptyDiff, type VoxelStore } from './ops';
import { raycastVolume } from './raycast';
import { OctreeVolume } from './octree';
import { DEFAULT_MATERIALS } from './project';
import type { Coord3, Diff, EditKind, MaterialDef, SliceAxis } from './types';

/**
 * The mandated 128-domain demonstration:
 *   1. empty S=128 domain (single uniform root node);
 *   2. place a solid 64^3 box centred in the domain;
 *   3. carve a 24^3 central closed cavity;
 *   4. repeatedly add/delete one cell inside the cavity (alternating);
 *   5. stroke spheres that cross the work-domain boundary and the box surface;
 *   6. build a section through the cavity.
 * Every phase records real resident nodes, split/merge deltas, brush visits,
 * geometry build cost, ray-probe steps and section cost.
 */

export interface StepReport {
  key: string;
  label: string;
  kind: EditKind;
  mutateMs: number;
  visited: number;
  changed: number;
  added: number;
  removed: number;
  recolored: number;
  outOfDomain: number;
  nodesAfter: number;
  leavesAfter: number;
  occupiedAfter: number;
  splitsDelta: number;
  mergesDelta: number;
  geometryMs: number;
  faces: number;
  vertices: number;
  sectionMs: number | null;
  sectionCells: number | null;
  rayProbes: number | null;
  rayHit: Coord3 | null;
  rayFace: Coord3 | null;
  phaseMs: number;
}

export interface BenchReport {
  size: 128;
  steps: StepReport[];
  totalMs: number;
  finalChecksum: number;
  finalNodes: number;
  finalLeaves: number;
  finalOccupied: number;
  totalSplits: number;
  totalMerges: number;
}

export interface BenchPhase {
  key: string;
  label: string;
  kind: EditKind;
  run: (vol: VoxelStore) => Diff;
  probe?: (vol: OctreeVolume) => { probes: number; cell: Coord3 | null; face: Coord3 | null };
  section?: { axis: SliceAxis; layer: number };
}

const TOGGLE_COUNT = 12;
const BOUNDARY_DABS = 8;

function axisRayProbe(vol: OctreeVolume): { probes: number; cell: Coord3 | null; face: Coord3 | null } {
  // Clean negative-coordinate axis ray from outside toward the box's -X face
  // (box occupies [-32,32)^3; the ray at y=-20,z=-20 first meets cell (-32,-20,-20)).
  const hit = raycastVolume(vol, { origin: [-70, -20, -20], dir: [1, 0, 0] });
  return { probes: hit.probes, cell: hit.cell, face: hit.faceNormal };
}

export const BENCH_PHASES: BenchPhase[] = [
  {
    key: 'empty',
    label: '准备：128 空域（单一根叶）',
    kind: 'scenario',
    run: () => emptyDiff(),
  },
  {
    key: 'box',
    label: '放置 64³ 实心盒 [-32,32)³',
    kind: 'box-fill',
    run: (vol) => applyBox(vol, [-32, -32, -32], [32, 32, 32], 1),
  },
  {
    key: 'cavity',
    label: '挖中心 24³ 封闭腔 [-12,12)³',
    kind: 'box-erase',
    run: (vol) => applyBox(vol, [-12, -12, -12], [12, 12, 12], 0),
    section: { axis: 'y', layer: 0 },
  },
  ...Array.from({ length: TOGGLE_COUNT }, (_, i): BenchPhase => {
    const add = i % 2 === 0;
    return {
      key: `toggle-${i + 1}`,
      label: `反复补删格 (0,0,0)：${add ? '补金格' : '删除'} #${i + 1}`,
      kind: add ? 'cell-add' : 'cell-delete',
      run: (vol) => applySingleCell(vol, [0, 0, 0], add ? 9 : 0),
      probe: axisRayProbe,
      section: i === TOGGLE_COUNT - 1 ? { axis: 'y', layer: 0 } : undefined,
    };
  }),
  {
    key: 'edge-stroke',
    label: `球笔拖划穿过工作域 +X 边界（${BOUNDARY_DABS} 个 dab, r=3）`,
    kind: 'sphere-paint',
    run: (vol) => {
      const diffs: Diff[] = [];
      for (let i = 0; i < BOUNDARY_DABS; i++) {
        // Centre path in cell-centre space from x=58.5 to 65.5: crosses the
        // domain edge at x=64 (last valid cell coordinate is 63, centre 63.5).
        const center: Coord3 = [58.5 + i, 0.5, 0.5];
        diffs.push(applySphere(vol, center, 3, 11));
      }
      return mergeDiffs(diffs);
    },
    probe: axisRayProbe,
  },
  {
    key: 'box-surface-stroke',
    label: '球笔穿过实心盒表面 x=-32（r=3，换色+外补）',
    kind: 'sphere-paint',
    run: (vol) => applySphere(vol, [-32, 0.5, 0.5], 3, 9),
    probe: axisRayProbe,
    section: { axis: 'x', layer: -32 },
  },
];

function now(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

export function measurePhase(
  vol: OctreeVolume,
  materials: MaterialDef[],
  phase: BenchPhase,
): { report: StepReport; diff: Diff } {
  const phaseT0 = now();
  const statsBefore = vol.stats();
  const mutT0 = now();
  const diff = phase.run(vol);
  const mutateMs = now() - mutT0;
  const statsAfter = vol.stats();

  const geo = buildSurfaceGeometry(vol, materials);

  let sectionMs: number | null = null;
  let sectionCells: number | null = null;
  if (phase.section) {
    const img = buildSectionImage(vol, phase.section.axis, phase.section.layer, materials);
    sectionMs = img.buildMs;
    let nonBg = 0;
    for (let i = 0; i < img.cellIds.length; i++) if (img.cellIds[i] !== 0) nonBg++;
    sectionCells = nonBg;
  }

  let rayProbes: number | null = null;
  let rayHit: Coord3 | null = null;
  let rayFace: Coord3 | null = null;
  if (phase.probe) {
    const r = phase.probe(vol);
    rayProbes = r.probes;
    rayHit = r.cell;
    rayFace = r.face;
  }

  const report: StepReport = {
    key: phase.key,
    label: phase.label,
    kind: phase.kind,
    mutateMs: round3(mutateMs),
    visited: diff.visited,
    changed: diff.changes.length,
    added: diff.added,
    removed: diff.removed,
    recolored: diff.recolored,
    outOfDomain: diff.outOfDomain,
    nodesAfter: statsAfter.liveNodes,
    leavesAfter: statsAfter.leafNodes,
    occupiedAfter: statsAfter.occupiedCells,
    splitsDelta: statsAfter.splitCount - statsBefore.splitCount,
    mergesDelta: statsAfter.mergeCount - statsBefore.mergeCount,
    geometryMs: round3(geo.buildMs),
    faces: geo.faceCount,
    vertices: geo.vertexCount,
    sectionMs: sectionMs === null ? null : round3(sectionMs),
    sectionCells,
    rayProbes,
    rayHit,
    rayFace,
    phaseMs: round3(now() - phaseT0),
  };
  return { report, diff };
}

export function runBenchmark(
  vol: OctreeVolume,
  materials: MaterialDef[] = DEFAULT_MATERIALS,
  onPhase?: (report: StepReport, index: number, total: number) => void,
): BenchReport {
  const t0 = now();
  const steps: StepReport[] = [];
  BENCH_PHASES.forEach((phase, i) => {
    const { report } = measurePhase(vol, materials, phase);
    steps.push(report);
    onPhase?.(report, i, BENCH_PHASES.length);
  });
  const st = vol.stats();
  return {
    size: 128,
    steps,
    totalMs: round3(now() - t0),
    finalChecksum: vol.checksum(),
    finalNodes: st.liveNodes,
    finalLeaves: st.leafNodes,
    finalOccupied: st.occupiedCells,
    totalSplits: st.splitCount,
    totalMerges: st.mergeCount,
  };
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

/** Assemble a BenchReport from phased measure results (UI runs phases one by
 *  one with yielding so progress stays visible and each phase is an undo entry). */
export function summarizeBench(vol: OctreeVolume, steps: StepReport[], totalMs: number): BenchReport {
  const st = vol.stats();
  return {
    size: 128,
    steps,
    totalMs: round3(totalMs),
    finalChecksum: vol.checksum(),
    finalNodes: st.liveNodes,
    finalLeaves: st.leafNodes,
    finalOccupied: st.occupiedCells,
    totalSplits: st.splitCount,
    totalMerges: st.mergeCount,
  };
}

/** Human-readable report for the UI modal and README verification evidence. */
export function formatBenchReport(r: BenchReport): string {
  const lines: string[] = [];
  lines.push('==== 128 边长八叉树准备与更新代价基准 ====');
  lines.push(
    `总耗时 ${r.totalMs} ms | 最终节点 ${r.finalNodes}（叶 ${r.finalLeaves}）| 占用格 ${r.finalOccupied}` +
      ` | 累计拆分 ${r.totalSplits} / 合并 ${r.totalMerges} | checksum ${r.finalChecksum}`,
  );
  lines.push('');
  lines.push(
    '阶段 | 笔刷访问 | 变更 | 越界 | 存活节点 | 拆/并(增量) | 几何ms | 外露面 | 射线探测步',
  );
  for (const s of r.steps) {
    lines.push(
      [
        s.label,
        `visit=${s.visited}`,
        `changed=${s.changed}`,
        `oob=${s.outOfDomain}`,
        `nodes=${s.nodesAfter}`,
        `split/merge=${s.splitsDelta}/${s.mergesDelta}`,
        `geo=${s.geometryMs}ms`,
        `faces=${s.faces}`,
        `ray=${s.rayProbes ?? '-'}`,
        s.sectionMs !== null ? `section=${s.sectionMs}ms(${s.sectionCells}非空像素)` : '',
      ]
        .filter(Boolean)
        .join(' | '),
    );
  }
  const t1 = r.steps.find((s) => s.key === 'toggle-1');
  lines.push('');
  lines.push(
    `射线探针（toggle-1，origin [-70,-20,-20] dir +X）: hit=${JSON.stringify(t1?.rayHit ?? null)}` +
      ` face=${JSON.stringify(t1?.rayFace ?? null)} steps=${t1?.rayProbes ?? '-'}`,
  );
  return lines.join('\n');
}
