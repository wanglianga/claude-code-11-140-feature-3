import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { ProjectController } from './core/controller';
import { createTunnelController } from './core/samples';
import {
  BENCH_PHASES,
  measurePhase,
  summarizeBench,
  type BenchReport,
  type StepReport,
} from './core/benchmark';
import type { DomainSize, SliceAxis, ToolId } from './core/types';
import {
  idbDeleteProject,
  idbGetProject,
  idbListProjects,
  idbPutProject,
  getLastOpenId,
  setLastOpenId,
  downloadProjectJson,
  readJsonFile,
  type ProjectMeta,
} from './storage/idb';
import { Toolbar } from './ui/Toolbar';
import { Viewport, type GeometryStatsInfo } from './ui/Viewport';
import { SectionPanel } from './ui/SectionPanel';
import { HistoryPanel, StatsPanel } from './ui/Panels';
import { SmoothPanel } from './ui/SmoothPanel';
import { useSmoothDraft } from './ui/useSmoothDraft';
import { BenchModal, HelpModal, ProjectsModal, ToastStack, type ToastItem } from './ui/Overlays';

type RightTab = 'section' | 'smooth' | 'history' | 'stats';
type ModalKind = 'projects' | 'bench' | 'help' | null;

const TOOL_KEY_MAP: Record<string, ToolId> = {
  v: 'view',
  '1': 'addCell',
  '2': 'deleteCell',
  '3': 'paintCell',
  '4': 'boxFill',
  '5': 'boxErase',
  '6': 'spherePaint',
  '7': 'sphereErase',
};

export function App() {
  const [controller, setController] = useState<ProjectController>(() => createTunnelController());
  const controllerRef = useRef(controller);
  controllerRef.current = controller;

  const [, forceTick] = useReducer((x: number) => x + 1, 0);
  useEffect(() => controller.subscribe(forceTick), [controller]);

  const [tool, setTool] = useState<ToolId>('addCell');
  const [radius, setRadius] = useState(3);
  const [axis, setAxis] = useState<SliceAxis>('y');
  const [layer, setLayer] = useState(0);
  const [showPlane, setShowPlane] = useState(true);
  const [rightTab, setRightTab] = useState<RightTab>('section');

  const [modal, setModal] = useState<ModalKind>(null);
  const [projects, setProjects] = useState<ProjectMeta[]>([]);
  const [projectsLoading, setProjectsLoading] = useState(false);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [geo, setGeo] = useState<GeometryStatsInfo | null>(null);

  const [benchRunning, setBenchRunning] = useState(false);
  const [benchProgress, setBenchProgress] = useState('');
  const [benchReport, setBenchReport] = useState<BenchReport | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const saveTimerRef = useRef<number | null>(null);
  const toastIdRef = useRef(0);

  const pushToast = useCallback((message: string, kind: ToastItem['kind'] = 'info') => {
    const id = ++toastIdRef.current;
    setToasts((ts) => [...ts.slice(-4), { id, message, kind }]);
    window.setTimeout(() => setToasts((ts) => ts.filter((t) => t.id !== id)), 5600);
  }, []);
  const dismissToast = useCallback((id: number) => {
    setToasts((ts) => ts.filter((t) => t.id !== id));
  }, []);

  const smooth = useSmoothDraft(controller, pushToast);

  // ---- autosave (debounced; always serialises the LATEST volume) ----
  const scheduleSave = useCallback((c: ProjectController) => {
    c.setSaveState('saving');
    if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
    saveTimerRef.current = window.setTimeout(() => {
      const doc = c.toDoc();
      idbPutProject(doc)
        .then(() => {
          setLastOpenId(doc.id);
          c.setSaveState('saved', `已自动保存 ${new Date().toLocaleTimeString('zh-CN')}`);
        })
        .catch((e: unknown) => {
          c.setSaveState('error', (e as Error).message);
          pushToast(`自动保存失败：${(e as Error).message}`, 'error');
        });
    }, 450);
  }, [pushToast]);

  useEffect(() => {
    controller.onDirty = () => scheduleSave(controller);
    return () => {
      controller.onDirty = null;
    };
  }, [controller, scheduleSave]);

  // Flush a save when the page is hidden.
  useEffect(() => {
    const flush = (): void => {
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      const c = controllerRef.current;
      void idbPutProject(c.toDoc()).catch(() => undefined);
    };
    const onVis = (): void => {
      if (document.visibilityState === 'hidden') flush();
    };
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('beforeunload', flush);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('beforeunload', flush);
    };
  }, []);

  // ---- initial IndexedDB restore (or persist the built-in sample) ----
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const lastId = getLastOpenId();
        if (lastId) {
          const doc = await idbGetProject(lastId);
          if (doc) {
            const restored = ProjectController.fromRaw(doc); // strict validation
            if (alive) {
              setController(restored);
              setLayer(0);
            }
            return;
          }
        }
        const initial = controllerRef.current;
        await idbPutProject(initial.toDoc());
        setLastOpenId(initial.doc.id);
      } catch (e) {
        if (alive) pushToast(`IndexedDB 初始化失败：${(e as Error).message}`, 'error');
      }
    })();
    return () => {
      alive = false;
    };
  }, [pushToast]);

  // ---- keyboard shortcuts ----
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) {
        return;
      }
      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();
      if (mod && key === 'z') {
        e.preventDefault();
        if (e.shiftKey) controllerRef.current.redo();
        else controllerRef.current.undo();
        return;
      }
      if (mod && key === 'y') {
        e.preventDefault();
        controllerRef.current.redo();
        return;
      }
      if (mod) return;
      const t = TOOL_KEY_MAP[key];
      if (t) setTool(t);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Keep the slice layer inside the current domain when the project changes.
  useEffect(() => {
    const S = controller.doc.domain.size;
    setLayer((l) => Math.max(-S / 2, Math.min(S / 2 - 1, l)));
  }, [controller]);

  const sectionPlane = useMemo(
    () => (showPlane ? { axis, layer, size: controller.doc.domain.size } : null),
    [showPlane, axis, layer, controller],
  );

  // ---- project actions ----
  const newProject = useCallback(
    (size: DomainSize) => {
      const c = ProjectController.createEmpty(size, `空工程 ${size}³`);
      c.onDirty = () => scheduleSave(c);
      setController(c);
      setLayer(0);
      setModal(null);
      void idbPutProject(c.toDoc()).then(() => setLastOpenId(c.doc.id)).catch(() => undefined);
      pushToast(`已新建 ${size}×${size}×${size} 空工程（坐标 [−${size / 2}, ${size / 2})³）`, 'success');
    },
    [pushToast, scheduleSave],
  );

  const loadTunnel = useCallback(() => {
    const c = createTunnelController();
    c.onDirty = () => scheduleSave(c);
    setController(c);
    setLayer(0);
    setModal(null);
    void idbPutProject(c.toDoc()).then(() => setLastOpenId(c.doc.id)).catch(() => undefined);
    pushToast('已载入隧道示范：128 实心盒 + 贯通隧道 + 补回格', 'success');
  }, [pushToast, scheduleSave]);

  const refreshProjects = useCallback(async () => {
    setProjectsLoading(true);
    try {
      setProjects(await idbListProjects());
    } finally {
      setProjectsLoading(false);
    }
  }, []);

  const openProjectsModal = useCallback(() => {
    setModal('projects');
    void refreshProjects();
  }, [refreshProjects]);

  const openProject = useCallback(
    async (id: string) => {
      try {
        const doc = await idbGetProject(id);
        if (!doc) throw new Error('IndexedDB 中找不到该工程');
        const c = ProjectController.fromRaw(doc);
        c.onDirty = () => scheduleSave(c);
        setController(c);
        setLayer(0);
        setLastOpenId(id);
        setModal(null);
        pushToast(`已打开工程「${c.doc.name}」并逐格核验通过`, 'success');
      } catch (e) {
        pushToast(`打开失败，当前工程保持不变：${(e as Error).message}`, 'error');
      }
    },
    [pushToast, scheduleSave],
  );

  const deleteProject = useCallback(
    async (id: string) => {
      await idbDeleteProject(id);
      await refreshProjects();
      pushToast('工程记录已删除', 'info');
    },
    [refreshProjects, pushToast],
  );

  const onImportFile = useCallback(
    async (file: File) => {
      try {
        const raw = await readJsonFile(file);
        const c = ProjectController.fromRaw(raw); // throws on any validation problem
        c.onDirty = () => scheduleSave(c);
        setController(c);
        setLayer(0);
        await idbPutProject(c.toDoc());
        setLastOpenId(c.doc.id);
        pushToast(
          `导入成功：「${c.doc.name}」· S=${c.doc.domain.size} · ${c.vol.stats().occupiedCells.toLocaleString()} 个占用格`,
          'success',
        );
      } catch (e) {
        pushToast(`导入被拒绝，当前工程未受影响：${(e as Error).message}`, 'error');
      }
    },
    [pushToast, scheduleSave],
  );

  const exportDoc = useCallback(() => {
    downloadProjectJson(controller.toDoc());
    pushToast('已导出工程 JSON（含坐标语义、材料表、八叉树体积与校验和）', 'success');
  }, [controller, pushToast]);

  const saveNow = useCallback(async () => {
    const c = controller;
    c.setSaveState('saving');
    try {
      await idbPutProject(c.toDoc());
      setLastOpenId(c.doc.id);
      c.setSaveState('saved', '手动保存');
      pushToast('工程已保存到 IndexedDB', 'success');
    } catch (e) {
      c.setSaveState('error', (e as Error).message);
      pushToast(`保存失败：${(e as Error).message}`, 'error');
    }
  }, [controller, pushToast]);

  // ---- the mandated 128 scenario benchmark, phased with atomic commits ----
  const runBenchmark = useCallback(async () => {
    setModal('bench');
    setBenchReport(null);
    setBenchRunning(true);
    setBenchProgress('创建 128 空工程…');
    const c = ProjectController.createEmpty(128, `性能基准 128 · ${new Date().toLocaleString('zh-CN')}`);
    c.onDirty = () => scheduleSave(c);
    setController(c);
    await new Promise((r) => setTimeout(r, 60));

    const steps: StepReport[] = [];
    const t0 = performance.now();
    for (let i = 0; i < BENCH_PHASES.length; i++) {
      const phase = BENCH_PHASES[i];
      setBenchProgress(`[${i + 1}/${BENCH_PHASES.length}] ${phase.label}`);
      const { report, diff } = measurePhase(c.vol, c.doc.materials, phase);
      steps.push(report);
      c.commitEdit(phase.label, phase.kind, diff);
      await new Promise((r) => setTimeout(r, 20));
    }
    const totalMs = performance.now() - t0;
    const report = summarizeBench(c.vol, steps, totalMs);
    setBenchReport(report);
    setBenchRunning(false);
    try {
      await idbPutProject(c.toDoc());
      setLastOpenId(c.doc.id);
    } catch {
      /* autosave retry will handle */
    }
    pushToast('128 基准场景完成，报告已生成；每个阶段都是可撤销步骤', 'success');
  }, [pushToast, scheduleSave]);

  const S = controller.doc.domain.size;
  const saveLabel =
    controller.saveState === 'saving'
      ? '保存中…'
      : controller.saveState === 'saved'
        ? `已保存${controller.lastSavedAt ? ` ${new Date(controller.lastSavedAt).toLocaleTimeString('zh-CN')}` : ''}`
        : controller.saveState === 'error'
          ? '保存失败'
          : '未保存更改';

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark" aria-hidden>
            <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="#7dd3fc" strokeWidth="1.7" strokeLinejoin="round">
              <path d="M12 2 22 7.5v9L12 22 2 16.5v-9L12 2Z" />
              <path d="M12 12 22 7.5M12 12v10M12 12 2 7.5" />
            </svg>
          </div>
          <div className="brand-text">
            <div className="brand-title">体素隧道工坊</div>
            <div className="brand-sub">React · TypeScript 体积 · WebGL 三维 · Canvas 剖面 · IndexedDB 工程</div>
          </div>
        </div>
        <div className="top-actions">
          <MenuButton
            label="新建"
            items={([32, 64, 128] as DomainSize[]).map((s) => ({
              label: `空工程 ${s}³`,
              onClick: () => newProject(s),
            }))}
          />
          <MenuButton
            label="示例 / 基准"
            items={[
              { label: '隧道示范（128 贯通孔 + 补格）', onClick: loadTunnel },
              { label: '128 性能基准（准备/更新代价）', onClick: () => void runBenchmark() },
            ]}
          />
          <button className="top-btn" onClick={openProjectsModal}>
            工程库
          </button>
          <button className="top-btn" onClick={() => fileInputRef.current?.click()}>
            导入 JSON
          </button>
          <button className="top-btn" onClick={exportDoc}>
            导出 JSON
          </button>
          <button className="top-btn primary" onClick={() => void saveNow()}>
            保存
          </button>
          <button className="top-btn icon-btn" onClick={() => setModal('help')} title="帮助 / 验证说明">
            ?
          </button>
          <span className={`save-badge save-${controller.saveState}`} title={controller.saveMessage}>
            {saveLabel}
          </span>
          <input
            ref={fileInputRef}
            type="file"
            accept="application/json,.json"
            style={{ display: 'none' }}
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void onImportFile(f);
              e.target.value = '';
            }}
          />
        </div>
      </header>

      <main className="main-grid">
        <Toolbar
          controller={controller}
          tool={tool}
          onToolChange={setTool}
          sphereRadius={radius}
          onSphereRadiusChange={setRadius}
        />
        <section className="center-col">
          <Viewport
            controller={controller}
            tool={tool}
            sphereRadius={radius}
            sectionPlane={sectionPlane}
            shellMesh={smooth.shell?.mesh ?? null}
            shellColor={smooth.shell?.color ?? controller.draftSpec.color}
            viewMode={smooth.viewMode}
            showNormals={smooth.showNormals}
            onGeometryStats={setGeo}
            onToast={pushToast}
          />
        </section>
        <aside className="right-panel">
          <div className="right-tabs">
            <button className={rightTab === 'section' ? 'rtab active' : 'rtab'} onClick={() => setRightTab('section')}>
              逐层截面
            </button>
            <button className={rightTab === 'smooth' ? 'rtab active' : 'rtab'} onClick={() => setRightTab('smooth')}>
              平滑曲面
            </button>
            <button className={rightTab === 'history' ? 'rtab active' : 'rtab'} onClick={() => setRightTab('history')}>
              历史 {controller.history.depth > 0 ? `(${controller.history.depth})` : ''}
            </button>
            <button className={rightTab === 'stats' ? 'rtab active' : 'rtab'} onClick={() => setRightTab('stats')}>
              结构 / 代价
            </button>
          </div>
          <div className="right-content">
            {rightTab === 'section' && (
              <SectionPanel
                controller={controller}
                axis={axis}
                layer={layer}
                onAxisChange={setAxis}
                onLayerChange={setLayer}
                showPlane={showPlane}
                onShowPlaneChange={setShowPlane}
                shellMesh={smooth.shell?.mesh ?? null}
                shellQ={smooth.shell?.q ?? null}
                shellFieldVersion={smooth.shell?.fieldVersion ?? null}
              />
            )}
            {rightTab === 'smooth' && (
              <SmoothPanel
                controller={controller}
                service={smooth.service}
                status={smooth.status}
                statusMessage={smooth.statusMessage}
                progress={smooth.progress}
                shell={smooth.shell}
                diagnostics={smooth.diagnostics}
                viewMode={smooth.viewMode}
                setViewMode={smooth.setViewMode}
                showNormals={smooth.showNormals}
                setShowNormals={smooth.setShowNormals}
                sceneReports={smooth.sceneReports}
                scenesRunning={smooth.scenesRunning}
                runScenes={smooth.runScenes}
                setEnabled={smooth.setEnabled}
                setQ={smooth.setQ}
                undoQ={smooth.undoQ}
                cancelGeneration={smooth.cancelGeneration}
                setShellColor={smooth.setShellColor}
                qHistoryDepth={smooth.qHistoryDepth}
                onToast={pushToast}
              />
            )}
            {rightTab === 'history' && <HistoryPanel controller={controller} />}
            {rightTab === 'stats' && <StatsPanel controller={controller} geo={geo} webgl2={geo?.webgl2 ?? null} />}
          </div>
        </aside>
      </main>

      <footer className="statusbar">
        <span className="status-chip">
          工作域 S={S} · 坐标 [−{S / 2}, {S / 2})³
        </span>
        <span className="status-chip name-chip" title={controller.doc.name}>
          工程：{controller.doc.name}
        </span>
        <span className="status-chip">
          选中：{controller.selection ? `(${controller.selection.cell.join(', ')})` : '无'}
        </span>
        <span className="status-chip">
          选材：#{controller.activeMaterialId} {controller.material()?.name ?? ''}
        </span>
        <span className="status-spacer" />
        <span className="status-chip">历史 {controller.history.depth} 步 · revision v{controller.doc.revision}</span>
        <span className={`save-badge save-${controller.saveState}`}>{saveLabel}</span>
      </footer>

      <ToastStack toasts={toasts} onDismiss={dismissToast} />
      <ProjectsModal
        open={modal === 'projects'}
        projects={projects}
        loading={projectsLoading}
        onClose={() => setModal(null)}
        onOpen={(id) => void openProject(id)}
        onDelete={(id) => void deleteProject(id)}
        onRefresh={() => void refreshProjects()}
      />
      <BenchModal
        open={modal === 'bench'}
        running={benchRunning}
        progress={benchProgress}
        report={benchReport}
        onClose={() => setModal(null)}
      />
      <HelpModal open={modal === 'help'} onClose={() => setModal(null)} />
    </div>
  );
}

function MenuButton({
  label,
  items,
}: {
  label: string;
  items: Array<{ label: string; onClick: () => void }>;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="menu">
      <button className="top-btn" onClick={() => setOpen((o) => !o)} aria-haspopup="menu" aria-expanded={open}>
        {label} <span className="menu-caret">▾</span>
      </button>
      {open && (
        <>
          <div className="menu-backdrop" onClick={() => setOpen(false)} />
          <div className="menu-items" role="menu">
            {items.map((it) => (
              <button
                key={it.label}
                className="menu-item"
                role="menuitem"
                onClick={() => {
                  setOpen(false);
                  it.onClick();
                }}
              >
                {it.label}
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
