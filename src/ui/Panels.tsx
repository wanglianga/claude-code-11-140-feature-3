import type { ProjectController } from '../core/controller';
import type { GeometryStatsInfo } from './Viewport';
import type { HistoryEntry } from '../core/types';

function formatTime(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(
    d.getSeconds(),
  ).padStart(2, '0')}`;
}

const KIND_LABEL: Record<HistoryEntry['kind'], string> = {
  'cell-add': '增格',
  'cell-delete': '删格',
  'cell-paint': '涂色',
  'box-fill': '框填充',
  'box-erase': '挖盒',
  'sphere-paint': '球笔',
  'sphere-erase': '球擦',
  scenario: '场景',
};

export function HistoryPanel({ controller }: { controller: ProjectController }) {
  const entries = [...controller.history.entries].reverse();
  const last = controller.history.entries[controller.history.depth - 1];
  return (
    <div className="history-panel">
      <div className="history-actions">
        <button
          className="action-btn"
          disabled={!controller.history.canUndo}
          onClick={() => controller.undo()}
          title="撤销 (Ctrl+Z)"
        >
          ↶ 撤销
        </button>
        <button
          className="action-btn"
          disabled={!controller.history.canRedo}
          onClick={() => controller.redo()}
          title="重做 (Ctrl+Shift+Z / Ctrl+Y)"
        >
          ↷ 重做
        </button>
        <span className="history-count">
          {controller.history.depth} 步 / 重做 {controller.history.redoDepth}
        </span>
      </div>
      <div className="history-list">
        {entries.length === 0 && <div className="empty-hint">还没有编辑记录。每一笔（一次点击或一次拖划）都是一个原子步骤。</div>}
        {entries.map((e) => (
          <div key={e.id} className="history-item">
            <div className="history-item-head">
              <span className={`kind-tag kind-${e.kind}`}>{KIND_LABEL[e.kind]}</span>
              <span className="history-label" title={e.label}>
                {e.label}
              </span>
            </div>
            <div className="history-item-meta">
              <span>#{e.id} · v{e.version}</span>
              <span>{formatTime(e.timestamp)}</span>
            </div>
            <div className="history-diff">
              变更 {e.diff.changes.length}
              {e.diff.added ? ` · 增 ${e.diff.added}` : ''}
              {e.diff.removed ? ` · 删 ${e.diff.removed}` : ''}
              {e.diff.recolored ? ` · 变色 ${e.diff.recolored}` : ''}
              {e.diff.visited ? ` · 访问 ${e.diff.visited}` : ''}
            </div>
          </div>
        ))}
      </div>
      {last && (
        <div className="history-note">
          撤销会恢复该笔之前的全部材料与选中坐标；重做沿同一工程版本前进，新编辑会清空重做分支。
        </div>
      )}
    </div>
  );
}

function formatNum(n: number): string {
  return n.toLocaleString('zh-CN');
}

export function StatsPanel({
  controller,
  geo,
  webgl2,
}: {
  controller: ProjectController;
  geo: GeometryStatsInfo | null;
  webgl2: boolean | null;
}) {
  const st = controller.vol.stats();
  const last = controller.history.entries[controller.history.depth - 1];
  return (
    <div className="stats-panel">
      <div className="stat-group">
        <div className="stat-group-title">选定结构：均匀叶可合并八叉树</div>
        <div className="stat-grid">
          <Stat label="工作域边长 S" value={`${st.size}³`} />
          <Stat label="常驻密集槽位 S³" value={formatNum(st.residentSlots)} />
          <Stat label="存活节点总数" value={formatNum(st.liveNodes)} accent />
          <Stat label="叶子 / 内部节点" value={`${formatNum(st.leafNodes)} / ${formatNum(st.internalNodes)}`} />
          <Stat label="占用格（非空）" value={formatNum(st.occupiedCells)} />
          <Stat label="空格" value={formatNum(st.emptyCells)} />
          <Stat label="累计拆节点" value={formatNum(st.splitCount)} warn />
          <Stat label="累计合并节点" value={formatNum(st.mergeCount)} good />
        </div>
      </div>

      <div className="stat-group">
        <div className="stat-group-title">最近一笔真实访问</div>
        {last ? (
          <div className="stat-grid">
            <Stat label="操作" value={KIND_LABEL[last.kind]} small />
            <Stat label="笔刷/框访问格数" value={formatNum(last.diff.visited)} />
            <Stat label="实际材料变更" value={formatNum(last.diff.changes.length)} />
            <Stat label="越界候选" value={formatNum(last.diff.outOfDomain)} />
            <Stat label="增 / 删 / 变色" value={`${last.diff.added} / ${last.diff.removed} / ${last.diff.recolored}`} />
          </div>
        ) : (
          <div className="empty-hint">尚无编辑；运行「128 性能基准」可得到完整的准备与更新代价记录。</div>
        )}
      </div>

      <div className="stat-group">
        <div className="stat-group-title">表面与拾取</div>
        <div className="stat-grid">
          <Stat label="外露面四边形" value={geo ? formatNum(geo.faces) : '—'} accent />
          <Stat label="网格顶点" value={geo ? formatNum(geo.vertices) : '—'} />
          <Stat label="几何构建耗时" value={geo ? `${geo.buildMs.toFixed(2)} ms` : '—'} />
          <Stat label="WebGL" value={webgl2 === null ? '—' : webgl2 ? 'WebGL2' : 'WebGL1'} small />
        </div>
        <div className="stats-note">
          只绘制实体与空格相接的外露面；两个非空材料之间不生成墙。射线拾取的 DDA
          探测步数显示在 3D 视口左下角 HUD；完整逐阶段数据见「性能基准」报告。
        </div>
      </div>

      <div className="stat-group">
        <div className="stat-group-title">工程版本</div>
        <div className="stat-grid">
          <Stat label="revision" value={`v${controller.doc.revision}`} />
          <Stat label="版本令牌" value={`#${controller.volumeVersion}`} />
          <Stat label="历史深度" value={`${controller.history.depth}`} />
          <Stat label="材料数" value={`${controller.doc.materials.length}`} />
        </div>
      </div>
    </div>
  );
}

function Stat({ label, value, accent, warn, good, small }: {
  label: string;
  value: string;
  accent?: boolean;
  warn?: boolean;
  good?: boolean;
  small?: boolean;
}) {
  const cls = accent ? 'stat-value accent' : warn ? 'stat-value warn' : good ? 'stat-value good' : 'stat-value';
  return (
    <div className="stat-item">
      <div className="stat-label">{label}</div>
      <div className={`${cls} ${small ? 'small' : ''}`}>{value}</div>
    </div>
  );
}
