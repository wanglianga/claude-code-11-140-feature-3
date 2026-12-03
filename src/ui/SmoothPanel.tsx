import { useState } from 'react';
import type { ProjectController } from '../core/controller';
import {
  exportMeshObj,
  intersectSurfaceWithPlane,
  objRoundTripMatches,
  parseObj,
  type IsoMesh,
} from '../core/isosurface';
import { DEFAULT_DRAFT_Q } from '../core/smoothSpec';
import type { DraftViewMode } from '../webgl/renderer';
import type { DraftDiagnostics, ValidationSceneReport } from '../core/smoothDraft';
import type { SmoothDraftService } from '../core/smoothDraft';
import { rgbToCss } from '../core/coords';

export interface SmoothPanelProps {
  controller: ProjectController;
  service: SmoothDraftService;
  status: string;
  statusMessage: string;
  progress: number;
  shell: { mesh: IsoMesh | null; color: [number, number, number]; q: number; fieldVersion: number } | null;
  diagnostics: DraftDiagnostics | null;
  viewMode: DraftViewMode;
  setViewMode: (m: DraftViewMode) => void;
  showNormals: boolean;
  setShowNormals: (v: boolean) => void;
  sceneReports: ValidationSceneReport[];
  scenesRunning: boolean;
  runScenes: () => void;
  setEnabled: (on: boolean) => void;
  setQ: (q: number) => void;
  undoQ: () => void;
  cancelGeneration: () => void;
  setShellColor: (rgb: [number, number, number]) => void;
  qHistoryDepth: number;
  onToast: (message: string, kind?: 'info' | 'error' | 'success') => void;
}

function rgbToHex(rgb: [number, number, number]): string {
  return '#' + rgb.map((c) => c.toString(16).padStart(2, '0')).join('');
}
function hexToRgb(hex: string): [number, number, number] {
  return [
    parseInt(hex.slice(1, 3), 16),
    parseInt(hex.slice(3, 5), 16),
    parseInt(hex.slice(5, 7), 16),
  ];
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

export function SmoothPanel(props: SmoothPanelProps) {
  const {
    controller,
    service,
    status,
    statusMessage,
    progress,
    shell,
    diagnostics,
    viewMode,
    setViewMode,
    showNormals,
    setShowNormals,
    sceneReports,
    scenesRunning,
    runScenes,
    setEnabled,
    setQ,
    undoQ,
    cancelGeneration,
    setShellColor,
    qHistoryDepth,
    onToast,
  } = props;

  const spec = controller.draftSpec;
  const enabled = spec.enabled;
  const [propInfo, setPropInfo] = useState<string>('');

  const previewPropagation = (): void => {
    const sel = controller.selection;
    if (!sel) {
      onToast('请先在 3D 视图或截面中选中一个格', 'info');
      return;
    }
    const occupied = controller.vol.getTuple(sel.cell) !== 0;
    const info = service.previewPropagation(sel.cell, !occupied);
    if (!info) {
      onToast('该格不在标量场节点范围内', 'error');
      return;
    }
    setPropInfo(
      `格 (${sel.cell.join(', ')}) ${occupied ? '删除' : '补入'} → 影响节点盒 [${info.haloLo.join(',')}]..[${info.haloHi.join(
        ',',
      )}]，共 ${info.haloNodes} 个候选节点，实际变化 ${info.changedNodes.length} 个，27 项核乘加 ${info.macOps} 次；盒外 f 严格不变。`,
    );
  };

  const exportObj = (): void => {
    if (!shell?.mesh) {
      onToast('当前没有可导出的曲面', 'info');
      return;
    }
    const mesh = shell.mesh;
    const text = exportMeshObj(
      mesh,
      {
        q: shell.q,
        fieldVersion: shell.fieldVersion,
        color: shell.color,
        kernel: spec.kernel,
        tetraScheme: spec.tetraScheme,
      },
      `${controller.doc.name.replace(/[^\w一-龥.-]+/g, '_')}-q${shell.q}`,
    );
    const blob = new Blob([text], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `smooth-q${shell.q}-fv${shell.fieldVersion}.obj`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);

    // Immediate re-read verification against the in-memory mesh.
    const parsed = parseObj(text);
    const ok = objRoundTripMatches(mesh, parsed, shell.q, shell.fieldVersion);
    onToast(
      ok
        ? `OBJ 已导出并重读校验：${parsed.vertexCount} 顶点 / ${parsed.triangleCount} 三角面，q 与场版本一致`
        : 'OBJ 重读校验失败：顶点或阈值/场版本不一致',
      ok ? 'success' : 'error',
    );
  };

  return (
    <div className="smooth-panel">
      <div className="panel-section">
        <label className="check-row draft-enable">
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
          <span>启用独立平滑曲面稿（不改原体素）</span>
        </label>
        <div className="draft-note">
          采样节点 = 每个原格中心 (x+0.5,y+0.5,z+0.5)，材料非空 b=1 否则 0，域外 0；含源域外两层零采样。
        </div>
      </div>

      <div className="panel-section">
        <div className="panel-title">
          等值阈值 q <span className="param-value">{spec.q.toFixed(4)}</span>
        </div>
        <input
          type="range"
          min={0.01}
          max={0.99}
          step={0.005}
          value={spec.q}
          disabled={!enabled}
          onChange={(e) => setQ(Number(e.target.value))}
          className="q-slider"
          aria-label="等值阈值 q"
        />
        <div className="q-row">
          <button className="mini-btn" disabled={!enabled} onClick={() => setQ(DEFAULT_DRAFT_Q)} title="恢复默认 0.37">
            默认 0.37
          </button>
          <button className="mini-btn" disabled={!enabled || qHistoryDepth === 0} onClick={undoQ}>
            撤销阈值 ({qHistoryDepth})
          </button>
          <button className="mini-btn danger" disabled={status !== 'building'} onClick={cancelGeneration}>
            取消生成
          </button>
        </div>
        {status === 'building' && (
          <div className="draft-progress">
            <div className="progress-bar">
              <div className="progress-fill" style={{ width: `${Math.round(progress * 100)}%` }} />
            </div>
            <span>{Math.round(progress * 100)}%</span>
          </div>
        )}
        <div className={`draft-status status-${status}`}>{statusMessage}</div>
      </div>

      <div className="panel-section">
        <div className="panel-title">显示与曲面颜色</div>
        <div className="segmented">
          {(
            [
              ['voxel', '原体素'],
              ['smooth', '曲面'],
              ['split', '并排'],
            ] as Array<[DraftViewMode, string]>
          ).map(([m, label]) => (
            <button
              key={m}
              className={viewMode === m ? 'seg-btn active' : 'seg-btn'}
              onClick={() => setViewMode(m)}
              disabled={!shell?.mesh && m !== 'voxel'}
            >
              {label}
            </button>
          ))}
        </div>
        <label className="check-row">
          <input type="checkbox" checked={showNormals} onChange={(e) => setShowNormals(e.target.checked)} disabled={!shell?.mesh} />
          显示三角面法向（高值实体 → 低值）
        </label>
        <div className="color-row">
          <input
            type="color"
            value={rgbToHex(spec.color)}
            onChange={(e) => setShellColor(hexToRgb(e.target.value))}
            className="color-input"
            title="曲面单独配色，不与材料混色"
          />
          <span className="color-swatch-name" style={{ color: rgbToCss(spec.color) }}>
            {rgbToCss(spec.color)}
          </span>
          <span className="draft-note">曲面独立颜色，不按材料亮度猜混色</span>
        </div>
        <button className="mini-btn primary" onClick={exportObj} disabled={!shell?.mesh}>
          导出 OBJ 并重读校验
        </button>
      </div>

      <div className="panel-section">
        <div className="panel-title">核乘加与常驻中间数据</div>
        {diagnostics ? (
          <div className="stat-grid">
            <Stat label="场版本 fieldVersion" value={`fv${diagnostics.fieldVersion}`} />
            <Stat label="节点/轴 · 总节点" value={`${diagnostics.nodesPerAxis} · ${diagnostics.totalNodes.toLocaleString()}`} />
            <Stat label="常驻 b+f 内存" value={formatBytes(diagnostics.residentBytes)} accent />
            <Stat label="可分离乘加 (3 趟)" value={diagnostics.separableMac.toLocaleString()} />
            <Stat label="27 项核乘加 (参考)" value={diagnostics.directMac.toLocaleString()} />
            <Stat label="两路径最大差" value={diagnostics.maxDiffVsDirect.toExponential(1)} good={diagnostics.maxDiffVsDirect <= 1e-10} />
            <Stat label="建场耗时" value={`${diagnostics.buildMs.toFixed(2)} ms`} />
          </div>
        ) : (
          <div className="empty-hint">启用曲面稿后显示真实计算组织数据。</div>
        )}
        <button className="mini-btn" onClick={previewPropagation}>
          预览选中格改一格的传播区
        </button>
        {propInfo && <div className="prop-info">{propInfo}</div>}
      </div>

      <div className="panel-section">
        <div className="panel-title">校验场景（真实连通与体积，不宣称保拓扑）</div>
        <button className="mini-btn primary" onClick={runScenes} disabled={scenesRunning}>
          {scenesRunning ? '计算中…' : '按当前 q 跑四场景'}
        </button>
        <div className="scene-list">
          {sceneReports.map((r) => (
            <div key={r.key} className={`scene-item ${r.rejected ? 'rejected' : ''}`}>
              <div className="scene-head">
                <b>{r.label}</b>
                {r.rejected && <span className="scene-tag reject">f==q 拒绝</span>}
              </div>
              {r.rejected ? (
                <div className="scene-err">{r.error}</div>
              ) : (
                <div className="scene-meta">
                  占用 {r.occupiedVolume} 格 · 壳体积 {r.shellVolume.toFixed(2)} · 连通分量 {r.components} · 边界边{' '}
                  {r.boundaryEdges} · {r.triangles} 面 / {r.vertices} 顶点
                </div>
              )}
              <div className="scene-note">{r.note}</div>
            </div>
          ))}
        </div>
      </div>

      {shell?.mesh && (
        <div className="panel-section">
          <div className="panel-title">当前曲面拓扑</div>
          <div className="stat-grid">
            <Stat label="三角面" value={shell.mesh.triangleCount.toLocaleString()} accent />
            <Stat label="共享顶点" value={shell.mesh.vertexCount.toLocaleString()} />
            <Stat label="跨边数" value={shell.mesh.crossedEdges.toLocaleString()} />
            <Stat label="边界边（水密=0）" value={String(shell.mesh.boundaryEdges)} good={shell.mesh.boundaryEdges === 0} />
            <Stat label="连通分量" value={String(shell.mesh.components)} />
            <Stat label="有向体积" value={shell.mesh.signedVolume.toFixed(3)} />
          </div>
        </div>
      )}
    </div>
  );
}

function Stat({ label, value, accent, good }: { label: string; value: string; accent?: boolean; good?: boolean }) {
  const cls = accent ? 'stat-value accent' : good ? 'stat-value good' : 'stat-value';
  return (
    <div className="stat-item">
      <div className="stat-label">{label}</div>
      <div className={cls}>{value}</div>
    </div>
  );
}

// Re-export for the section overlay: plane intersection at a cell-centre layer.
export { intersectSurfaceWithPlane };
