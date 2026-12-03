import { useCallback, useEffect, useRef, useState } from 'react';
import type { ProjectController } from '../core/controller';
import {
  SmoothDraftService,
  type DraftDiagnostics,
  type ValidationSceneReport,
  runValidationScenes,
} from '../core/smoothDraft';
import { ExactLevelError, type CancelToken, type IsoMesh } from '../core/isosurface';
import { DEFAULT_DRAFT_Q } from '../core/smoothSpec';
import type { DraftViewMode } from '../webgl/renderer';

export type DraftStatus = 'off' | 'building' | 'ready' | 'rejected' | 'cancelled';

export interface ShellInfo {
  mesh: IsoMesh | null;
  color: [number, number, number];
  q: number;
  fieldVersion: number;
  generation: number;
}

/**
 * Orchestrates the independent smooth-surface draft for one controller
 * instance. All async generation goes through monotonic generation tokens and
 * a cancel flag: a cancelled or superseded run never reaches the GPU, so old
 * fragments can never be stitched into a newer surface.
 */
export function useSmoothDraft(
  controller: ProjectController,
  pushToast: (message: string, kind?: 'info' | 'error' | 'success') => void,
) {
  const serviceRef = useRef<SmoothDraftService | null>(null);
  if (serviceRef.current === null) serviceRef.current = new SmoothDraftService();
  const service = serviceRef.current;

  const cancelRef = useRef<CancelToken>({ cancelled: false });
  const qHistoryRef = useRef<number[]>([]);

  const [status, setStatus] = useState<DraftStatus>('off');
  const [progress, setProgress] = useState(0);
  const [statusMessage, setStatusMessage] = useState('');
  const [shell, setShell] = useState<ShellInfo | null>(null);
  const [diagnostics, setDiagnostics] = useState<DraftDiagnostics | null>(null);
  const [viewMode, setViewMode] = useState<DraftViewMode>('split');
  const [showNormals, setShowNormals] = useState(false);
  const [sceneReports, setSceneReports] = useState<ValidationSceneReport[] | []>([]);
  const [scenesRunning, setScenesRunning] = useState(false);

  const spec = controller.draftSpec;

  const runGeneration = useCallback(
    async (q: number, opts: { recordHistory?: boolean; previousQ?: number } = {}) => {
      const svc = serviceRef.current!;
      // Make sure the field matches the current volume before extracting.
      svc.syncWithController(controller);
      // Supersede any in-flight run.
      cancelRef.current.cancelled = true;
      const token: CancelToken = { cancelled: false };
      cancelRef.current = token;
      if (opts.recordHistory && opts.previousQ !== undefined) {
        qHistoryRef.current.push(opts.previousQ);
        if (qHistoryRef.current.length > 32) qHistoryRef.current.shift();
      }
      setStatus('building');
      setStatusMessage(`正在以 q=${q} 提取六四面体等值面…`);
      setProgress(0);
      try {
        const result = await svc.generate(q, token, (done, total) => {
          setProgress(total > 0 ? done / total : 0);
        });
        // Stale/cancelled guard: only the newest accepted run may paint.
        if (token.cancelled || result.generation !== svc.currentGeneration) {
          setStatus((s) => (s === 'building' ? 'cancelled' : s));
          setStatusMessage('本次生成已被取消或被更新的请求取代，旧曲面保持不变。');
          return;
        }
        if (result.mesh.cancelled) {
          setStatus('cancelled');
          setStatusMessage('生成已取消。');
          return;
        }
        const field = svc.currentField!;
        controller.updateDraftSpec({ q, enabled: true, fieldVersion: field.fieldVersion });
        setShell({
          mesh: result.mesh,
          color: [...controller.draftSpec.color] as [number, number, number],
          q: result.q,
          fieldVersion: result.fieldVersion,
          generation: result.generation,
        });
        setDiagnostics(svc.diagnostics());
        setStatus('ready');
        setStatusMessage(
          `q=${q} · 场版本 fv${result.fieldVersion} · ${result.mesh.triangleCount} 三角面 / ${result.mesh.vertexCount} 顶点`,
        );
      } catch (e) {
        if (e instanceof ExactLevelError) {
          setStatus('rejected');
          setStatusMessage(e.message);
          pushToast(e.message, 'error');
        } else {
          setStatus('rejected');
          setStatusMessage((e as Error).message);
          pushToast(`曲面生成失败：${(e as Error).message}`, 'error');
        }
      }
    },
    [controller, pushToast],
  );

  // Enable/disable the draft.
  const setEnabled = useCallback(
    (on: boolean) => {
      controller.updateDraftSpec({ enabled: on });
      if (on) {
        void runGeneration(controller.draftSpec.q);
      } else {
        cancelRef.current.cancelled = true;
        serviceRef.current!.invalidate();
        setStatus('off');
        setStatusMessage('曲面稿已关闭；源体积与标量场定义均保留。');
        setShell(null);
      }
    },
    [controller, runGeneration],
  );

  // Slider / numeric threshold change: q changes never touch f or the volume.
  const setQ = useCallback(
    (q: number) => {
      const clamped = Math.min(1 - 1e-6, Math.max(1e-6, q));
      const previous = controller.draftSpec.q;
      controller.updateDraftSpec({ q: clamped });
      if (controller.draftSpec.enabled) void runGeneration(clamped, { recordHistory: true, previousQ: previous });
    },
    [controller, runGeneration],
  );

  // Undo the last threshold change (and re-extract at the previous q).
  const undoQ = useCallback(() => {
    const prev = qHistoryRef.current.pop();
    if (prev === undefined) {
      pushToast('没有可撤销的阈值变更', 'info');
      return;
    }
    controller.updateDraftSpec({ q: prev });
    if (controller.draftSpec.enabled) void runGeneration(prev);
  }, [controller, pushToast, runGeneration]);

  const cancelGeneration = useCallback(() => {
    cancelRef.current.cancelled = true;
    serviceRef.current!.invalidate();
  }, []);

  // Shell colour is independent: update spec + displayed colour, no rebuild.
  const setShellColor = useCallback(
    (rgb: [number, number, number]) => {
      controller.updateDraftSpec({ color: rgb });
      setShell((s) => (s ? { ...s, color: rgb } : s));
    },
    [controller],
  );

  // Re-sync after voxel edits AND controller replacement (load/new/import).
  // Occupancy changes propagate through the 3x3x3 halo; a replaced volume
  // triggers a full field rebuild. Initialised to -1 so mount also runs.
  const lastVolumeVersion = useRef(-1);
  const lastController = useRef<ProjectController | null>(null);
  useEffect(() => {
    const replaced = lastController.current !== controller;
    lastController.current = controller;
    if (!replaced && controller.volumeVersion === lastVolumeVersion.current) return;
    lastVolumeVersion.current = controller.volumeVersion;
    const svc = serviceRef.current!;
    const sync = svc.syncWithController(controller);
    if (replaced) qHistoryRef.current = [];
    if (sync.rebuilt || sync.fieldChanged || replaced) {
      setDiagnostics(svc.diagnostics());
      if (controller.draftSpec.enabled) {
        void runGeneration(controller.draftSpec.q);
      } else {
        setShell(null);
        setStatus('off');
      }
    }
  }, [controller, controller.volumeVersion, runGeneration]);

  const runScenes = useCallback(async () => {
    setScenesRunning(true);
    try {
      const reports = await runValidationScenes(controller.draftSpec.q || DEFAULT_DRAFT_Q);
      setSceneReports(reports);
      const rejected = reports.filter((r) => r.rejected);
      if (rejected.length > 0) pushToast(`有 ${rejected.length} 个场景触发 f==q 被拒绝`, 'error');
      else pushToast('四个校验场景已按当前 q 全部重算', 'success');
    } finally {
      setScenesRunning(false);
    }
  }, [controller.draftSpec.q, pushToast]);

  return {
    service,
    spec,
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
    qHistoryDepth: qHistoryRef.current.length,
  };
}
