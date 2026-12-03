/**
 * Deterministic smooth-draft verification report generator.
 *
 * Not an assertion suite — it writes the real computed numbers (kernel levels,
 * separable-vs-direct MAC counts and maximum field difference, solid-box shell
 * topology, the four validation scenes) to verification/smooth-report.txt and
 * prints them. Run with:  npm run report:smooth
 */
import { describe, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { OctreeVolume } from '../src/core/octree';
import { applyBox, applySingleCell } from '../src/core/ops';
import {
  HALO_LAYERS,
  buildField,
  maxFieldDifference,
  sampleOccupancy,
  smoothDirect27,
  smoothSeparable,
} from '../src/core/smoothField';
import { extractIsosurface } from '../src/core/isosurface';
import { runValidationScenes } from '../src/core/smoothDraft';

const Q = 0.37;

describe('smooth report', () => {
  it('writes verification/smooth-report.txt with real numbers', async () => {
    const lines: string[] = [];
    const log = (s = ''): void => {
      lines.push(s);
    };

    log('==== 独立平滑曲面稿 · 确定性内核验证 ====');
    log(`生成时间(UTC) ${new Date().toISOString()}`);
    log('');

    // 1. Kernel numeric levels on a single occupied cell.
    {
      const vol = new OctreeVolume(32);
      applySingleCell(vol, [0, 0, 0], 1);
      const f = buildField(vol, 1);
      const [ni, nj, nk] = f.cellToNode(0, 0, 0);
      log('1) 单格核权重量级（节点相对占用格的偏移）');
      log(`   自身 (0,0,0)    f=${f.f(ni, nj, nk).toFixed(6)}  期望 0.125 = (1/2)^3`);
      log(`   面邻 (+1,0,0)   f=${f.f(ni + 1, nj, nk).toFixed(6)}  期望 0.0625 = (1/4)(1/2)^2`);
      log(`   棱邻 (+1,+1,0)  f=${f.f(ni + 1, nj + 1, nk).toFixed(6)}  期望 0.03125 = (1/4)^2(1/2)`);
      log(`   角邻 (+1,+1,+1) f=${f.f(ni + 1, nj + 1, nk + 1).toFixed(6)}  期望 0.015625 = (1/4)^3`);
      log(`   半径2 (+2,0,0)  f=${f.f(ni + 2, nj, nk).toFixed(6)}  期望 0（半径1核不可达）`);
      log('');
    }

    // 2. Separable vs direct 27-tap agreement + MAC counts.
    {
      const vol = new OctreeVolume(32);
      applyBox(vol, [-6, -3, -2], [5, 4, 3], 1);
      applySingleCell(vol, [10, 0, 0], 9);
      applyBox(vol, [-2, -2, -2], [1, 1, 1], 0);
      const N = vol.size + HALO_LAYERS * 2;
      const occ = sampleOccupancy(vol);
      const sep = smoothSeparable(occ, N);
      const dir = smoothDirect27(occ, N);
      const f = buildField(vol, 1);
      log('2) 两条计算路径一致性（同体积 f 最大差，门槛 1e-10）');
      log(`   节点轴 N=${N}（S=${vol.size} + 2*2 零晕圈），总节点 ${N ** 3}`);
      log(`   可分离三趟 MAC=${sep.macOps}（每节点每趟 3 次乘加）`);
      log(`   27 项直接 MAC=${dir.macOps}（只计落入格内的 tap）`);
      log(`   两路径最大差=${maxFieldDifference(sep.values, dir.values).toExponential(2)}`);
      log(`   buildField(可分离) vs 直接 最大差=${maxFieldDifference(f.values, dir.values).toExponential(2)}`);
      log('');
    }

    // 3. Solid box shell stats at q=0.37.
    {
      const vol = new OctreeVolume(32);
      applyBox(vol, [-4, -4, -4], [4, 4, 4], 1);
      const f = buildField(vol, 1);
      const mesh = await extractIsosurface(f, Q);
      log('3) 8x8x8 实心盒在 q=0.37 的等值面');
      log(`   三角面=${mesh.triangleCount} 共享顶点=${mesh.vertexCount} 跨边=${mesh.crossedEdges}`);
      log(`   边界边=${mesh.boundaryEdges}（水密=0） 连通分量=${mesh.components}`);
      log(`   有向体积=${mesh.signedVolume.toFixed(3)}（外法向为正） 重复三角面丢弃=${mesh.duplicateTriangles}`);
      log('');
    }

    // 4. The four mandated scenes with ACTUAL connectivity/volume.
    log('4) 四个校验场景（真实连通与体积，不宣称保拓扑）');
    const reports = await runValidationScenes(Q);
    for (const r of reports) {
      if (r.rejected) {
        log(`   [${r.key}] 被拒绝: ${r.error}`);
      } else {
        log(
          `   [${r.key}] ${r.label}: 占用${r.occupiedVolume}格 壳体积=${r.shellVolume.toFixed(2)} ` +
            `分量=${r.components} 边界边=${r.boundaryEdges} 面=${r.triangles} 顶点=${r.vertices}`,
        );
      }
    }
    log('');
    log('说明：近距双盒（隔 1 空格）被晕圈搭桥合并，远距双盒（隔 2 空格）保持分离；');
    log('     孤立单格峰值 f=0.125 < 0.37 被吃掉；斜阶梯跨多个八叉树计算块仍水密。');

    const text = lines.join('\n') + '\n';
    // eslint-disable-next-line no-console
    console.log('\n' + text);
    writeFileSync(join(process.cwd(), 'verification', 'smooth-report.txt'), text, 'utf8');
  }, 120000);
});
