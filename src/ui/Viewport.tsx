import { useEffect, useRef, useState } from 'react';
import type { ProjectController } from '../core/controller';
import { buildSurfaceGeometry } from '../core/geometry';
import {
  clampCamera,
  createDefaultCamera,
  rayFromScreen,
  type OrbitCamera,
} from '../core/camera';
import { raycastVolume, type Ray } from '../core/raycast';
import {
  applyBox,
  applySingleCell,
  applySphere,
  mergeDiffs,
} from '../core/ops';
import { boxBoundsFromCells, cellCenter, keyOf } from '../core/coords';
import { VoxelRenderer, type DraftViewMode } from '../webgl/renderer';
import type { OverlayState } from '../webgl/overlayGeometry';
import type { IsoMesh } from '../core/isosurface';
import type { Coord3, PickResult, SliceAxis, ToolId } from '../core/types';

export interface GeometryStatsInfo {
  faces: number;
  vertices: number;
  buildMs: number;
  webgl2: boolean;
}

interface ViewportProps {
  controller: ProjectController;
  tool: ToolId;
  sphereRadius: number;
  sectionPlane: { axis: SliceAxis; layer: number; size: number } | null;
  shellMesh: IsoMesh | null;
  shellColor: [number, number, number];
  viewMode: DraftViewMode;
  showNormals: boolean;
  onGeometryStats?: (g: GeometryStatsInfo) => void;
  onToast: (message: string, kind?: 'info' | 'error' | 'success') => void;
}

interface HudInfo {
  pick: PickResult;
  materialName: string;
  materialId: number;
}

interface EditStroke {
  tool: ToolId;
  dabs: ReturnType<typeof applySphere>[];
  paintedKeys: Set<number>;
  boxAnchor: Coord3 | null;
  boxEnd: Coord3 | null;
  lastDabKey: number | null;
  lastPick: PickResult | null;
  blockedInside: boolean;
}

interface DragState {
  kind: 'orbit' | 'edit';
  pointerId: number;
  lastX: number;
  lastY: number;
  stroke?: EditStroke;
}

const TOOL_HINTS: Record<ToolId, string> = {
  view: '视角工具：左键拖动旋转，滚轮缩放（任何工具下右键 / Shift+左键也可旋转）',
  addCell: '增格：点击实体的进入面，在该面外邻格补入当前材料；同刻跨多面按 X>Y>Z 取面',
  deleteCell: '删格：点击相机射线遇到的第一个实体格将其删除',
  paintCell: '涂色：点击或拖过实体格，把它换成当前材料（材料变化独立入历史）',
  boxFill: '拖框填充：在实体格上按下并拖到目标格，松开按半开整数框写入当前材料',
  boxErase: '挖盒：拖出半开整数框，松开清空框内所有格',
  spherePaint: '球形笔刷：在目标格上按下/拖划，格心距中心 ≤ 半径的格写入当前材料',
  sphereErase: '球形擦除：格心距中心 ≤ 半径的格清空；越出工作域的候选不计入',
};

function intersectAxisPlane(ray: Ray, axis: 0 | 1 | 2, coord: number): Coord3 | null {
  const d = ray.dir[axis];
  if (Math.abs(d) < 1e-9) return null;
  const t = (coord - ray.origin[axis]) / d;
  return [
    ray.origin[0] + ray.dir[0] * t,
    ray.origin[1] + ray.dir[1] * t,
    ray.origin[2] + ray.dir[2] * t,
  ];
}

function clampCellToDomain(size: number, c: Coord3): Coord3 {
  const lo = -size / 2;
  const hi = size / 2 - 1;
  return [
    Math.max(lo, Math.min(hi, Math.round(c[0]))),
    Math.max(lo, Math.min(hi, Math.round(c[1]))),
    Math.max(lo, Math.min(hi, Math.round(c[2]))),
  ];
}

export function Viewport(props: ViewportProps) {
  const {
    controller,
    tool,
    sphereRadius,
    sectionPlane,
    shellMesh,
    shellColor,
    viewMode,
    showNormals,
    onGeometryStats,
    onToast,
  } = props;
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rendererRef = useRef<VoxelRenderer | null>(null);
  const camRef = useRef<OrbitCamera>(createDefaultCamera(controller.doc.domain.size));
  const sizeRef = useRef(controller.doc.domain.size);
  const dragRef = useRef<DragState | null>(null);
  const hoverPickRef = useRef<PickResult | null>(null);
  const dragPreviewRef = useRef<OverlayState['box'] | OverlayState['sphere'] | null>(null);
  const hudRafRef = useRef<number | null>(null);
  const [glError, setGlError] = useState<string | null>(null);
  const [hud, setHud] = useState<HudInfo | null>(null);

  sizeRef.current = controller.doc.domain.size;

  // ---- renderer + render loop + native wheel (mount once) ----
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let renderer: VoxelRenderer;
    try {
      renderer = new VoxelRenderer(canvas);
    } catch (e) {
      setGlError((e as Error).message);
      return;
    }
    rendererRef.current = renderer;
    let raf = 0;
    const loop = (): void => {
      renderer.render(camRef.current);
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => renderer.resize()) : null;
    ro?.observe(canvas);

    const onWheel = (e: WheelEvent): void => {
      e.preventDefault();
      const cam = camRef.current;
      cam.distance *= Math.exp(e.deltaY * 0.0012);
      clampCamera(cam, sizeRef.current);
    };
    canvas.addEventListener('wheel', onWheel, { passive: false });

    return () => {
      cancelAnimationFrame(raf);
      if (hudRafRef.current !== null) cancelAnimationFrame(hudRafRef.current);
      ro?.disconnect();
      canvas.removeEventListener('wheel', onWheel);
      renderer.dispose();
      rendererRef.current = null;
    };
  }, []);

  // ---- push the volume mesh into the renderer on every version change ----
  useEffect(() => {
    const renderer = rendererRef.current;
    if (!renderer) return;
    const g = buildSurfaceGeometry(controller.vol, controller.doc.materials);
    renderer.setGeometry(g);
    onGeometryStats?.({
      faces: g.faceCount,
      vertices: g.vertexCount,
      buildMs: g.buildMs,
      webgl2: renderer.webgl2,
    });
    applyOverlay();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [controller, controller.uiTick]);

  // ---- push the independent smooth-draft shell (own colour, same field/q) ----
  useEffect(() => {
    const renderer = rendererRef.current;
    if (!renderer) return;
    renderer.setShellMesh(shellMesh, shellColor);
  }, [shellMesh, shellColor]);

  useEffect(() => {
    rendererRef.current?.setViewMode(viewMode);
  }, [viewMode]);

  useEffect(() => {
    rendererRef.current?.setShowNormals(showNormals);
  }, [showNormals]);

  // ---- reset the orbit camera only when the project instance is replaced ----
  useEffect(() => {
    camRef.current = createDefaultCamera(controller.doc.domain.size);
  }, [controller]);

  // ---- overlay state (hover / preview / section plane) ----
  useEffect(() => {
    applyOverlay();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tool, sphereRadius, sectionPlane, controller]);

  function composeOverlay(): OverlayState {
    const pick = hoverPickRef.current;
    const preview = dragPreviewRef.current;
    const base: OverlayState = {
      tool,
      sectionPlane: sectionPlane
        ? { axis: sectionPlane.axis, layer: sectionPlane.layer, size: sectionPlane.size }
        : null,
      hitCell: pick?.cell ?? null,
      hitFace: pick?.faceNormal ?? null,
      addTarget: pick?.addTarget ?? null,
      addTargetValid: pick?.addTargetInDomain ?? false,
      box: null,
      sphere: null,
    };
    if (preview && 'lo' in preview) base.box = preview;
    if (preview && 'center' in preview) base.sphere = preview;
    return base;
  }

  function applyOverlay(): void {
    rendererRef.current?.setOverlay(composeOverlay());
  }

  function eventRay(e: React.PointerEvent<HTMLCanvasElement>): Ray {
    const canvas = canvasRef.current!;
    const rect = canvas.getBoundingClientRect();
    return rayFromScreen(
      camRef.current,
      rect.width / Math.max(1, rect.height),
      rect,
      e.clientX,
      e.clientY,
    );
  }

  function updateHud(pick: PickResult): void {
    const matId = pick.cell ? controller.vol.getTuple(pick.cell) : 0;
    const mat = controller.material(matId);
    const info: HudInfo = { pick, materialName: mat?.name ?? '空', materialId: matId };
    if (hudRafRef.current !== null) return;
    hudRafRef.current = requestAnimationFrame(() => {
      hudRafRef.current = null;
      setHud(info);
    });
  }

  function clearHud(): void {
    if (hudRafRef.current !== null) {
      cancelAnimationFrame(hudRafRef.current);
      hudRafRef.current = null;
    }
    setHud(null);
  }

  // ---- pointer handlers ----
  function onPointerDown(e: React.PointerEvent<HTMLCanvasElement>): void {
    const canvas = canvasRef.current;
    if (!canvas || !rendererRef.current) return;
    try {
      canvas.setPointerCapture(e.pointerId);
    } catch {
      /* capture is best-effort */
    }
    const orbitByButton = e.button === 2 || e.button === 1;
    const orbitByModifier = e.shiftKey;
    const orbitByTool = tool === 'view';
    const orbitByButtons = (e.buttons & 4) !== 0; // middle button
    if (orbitByTool || orbitByButton || orbitByModifier || orbitByButtons) {
      dragRef.current = { kind: 'orbit', pointerId: e.pointerId, lastX: e.clientX, lastY: e.clientY };
      return;
    }
    if (e.button !== 0) return;

    const ray = eventRay(e);
    const pick = raycastVolume(controller.vol, ray);
    hoverPickRef.current = pick;
    updateHud(pick);

    if (pick.originInside) {
      onToast(
        `射线起点位于实体格 (${pick.originCell?.join(', ')}) 内，请旋转视角或拉远相机后再编辑`,
        'error',
      );
      dragRef.current = {
        kind: 'edit',
        pointerId: e.pointerId,
        lastX: e.clientX,
        lastY: e.clientY,
        stroke: {
          tool,
          dabs: [],
          paintedKeys: new Set(),
          boxAnchor: null,
          boxEnd: null,
          lastDabKey: null,
          lastPick: pick,
          blockedInside: true,
        },
      };
      applyOverlay();
      return;
    }

    const stroke: EditStroke = {
      tool,
      dabs: [],
      paintedKeys: new Set(),
      boxAnchor: null,
      boxEnd: null,
      lastDabKey: null,
      lastPick: pick,
      blockedInside: false,
    };
    dragRef.current = { kind: 'edit', pointerId: e.pointerId, lastX: e.clientX, lastY: e.clientY, stroke };

    const activeMat = controller.activeMaterialId;

    if (tool === 'addCell') {
      if (pick.cell && pick.faceNormal && pick.addTarget) {
        if (!pick.addTargetInDomain) {
          onToast(`外邻格 (${pick.addTarget.join(', ')}) 超出工作域，不能补格`, 'error');
        } else {
          const diff = applySingleCell(controller.vol, pick.addTarget, activeMat);
          controller.commitEdit(
            '单格添加',
            'cell-add',
            diff,
            { cell: pick.addTarget, faceNormal: pick.faceNormal, materialId: activeMat },
          );
        }
      }
    } else if (tool === 'deleteCell') {
      if (pick.cell) {
        const diff = applySingleCell(controller.vol, pick.cell, 0);
        controller.commitEdit('删除单格', 'cell-delete', diff, {
          cell: pick.cell,
          faceNormal: pick.faceNormal,
        });
      }
    } else if (tool === 'paintCell') {
      if (pick.cell) {
        // Collected into the stroke and committed as one atomic edit on release.
        const diff = applySingleCell(controller.vol, pick.cell, activeMat);
        stroke.dabs.push(diff);
        stroke.paintedKeys.add(keyOf(controller.doc.domain.size, pick.cell[0], pick.cell[1], pick.cell[2]));
        stroke.lastPick = pick;
      }
    } else if (tool === 'boxFill' || tool === 'boxErase') {
      if (pick.cell) {
        stroke.boxAnchor = pick.cell;
        stroke.boxEnd = pick.cell;
        dragPreviewRef.current = { lo: pick.cell, hi: [pick.cell[0] + 1, pick.cell[1] + 1, pick.cell[2] + 1] };
        applyOverlay();
      } else {
        onToast('拖框工具需要先在一个实体格上按下以确定起点', 'info');
      }
    } else if (tool === 'spherePaint' || tool === 'sphereErase') {
      if (pick.cell) {
        const center = cellCenter(pick.cell[0], pick.cell[1], pick.cell[2]);
        const mat = tool === 'sphereErase' ? 0 : activeMat;
        const diff = applySphere(controller.vol, center, sphereRadius, mat);
        stroke.dabs.push(diff);
        stroke.lastDabKey = keyOf(controller.doc.domain.size, pick.cell[0], pick.cell[1], pick.cell[2]);
        dragPreviewRef.current = { center, radius: sphereRadius };
        applyOverlay();
      }
    }
  }

  function onPointerMove(e: React.PointerEvent<HTMLCanvasElement>): void {
    const drag = dragRef.current;
    if (drag?.kind === 'orbit') {
      const dx = e.clientX - drag.lastX;
      const dy = e.clientY - drag.lastY;
      drag.lastX = e.clientX;
      drag.lastY = e.clientY;
      const cam = camRef.current;
      cam.yaw -= dx * 0.006;
      cam.pitch -= dy * 0.006;
      clampCamera(cam, sizeRef.current);
      return;
    }

    const ray = eventRay(e);
    const pick = raycastVolume(controller.vol, ray);
    hoverPickRef.current = pick;
    updateHud(pick);

    const stroke = drag?.kind === 'edit' ? drag.stroke : undefined;
    if (stroke && !stroke.blockedInside) {
      const S = controller.doc.domain.size;
      if (tool === 'boxFill' || tool === 'boxErase') {
        if (stroke.boxAnchor) {
          let end: Coord3 | null = pick.cell;
          if (!end) {
            const axis = stroke.boxAnchor && pick.faceNormal
              ? (pick.faceNormal.findIndex((v) => v !== 0) as 0 | 1 | 2)
              : ((): 0 | 1 | 2 => {
                  const ad = [Math.abs(ray.dir[0]), Math.abs(ray.dir[1]), Math.abs(ray.dir[2])];
                  return (ad.indexOf(Math.min(...ad)) as 0 | 1 | 2);
                })();
            const plane = intersectAxisPlane(ray, axis, stroke.boxAnchor[axis] + 0.5);
            if (plane) end = clampCellToDomain(S, plane);
          }
          if (end) {
            stroke.boxEnd = end;
            const { lo, hi } = boxBoundsFromCells(stroke.boxAnchor, end);
            dragPreviewRef.current = { lo, hi };
          }
        }
      } else if (tool === 'spherePaint' || tool === 'sphereErase') {
        if (pick.cell) {
          const k = keyOf(S, pick.cell[0], pick.cell[1], pick.cell[2]);
          if (k !== stroke.lastDabKey) {
            stroke.lastDabKey = k;
            const center = cellCenter(pick.cell[0], pick.cell[1], pick.cell[2]);
            const mat = tool === 'sphereErase' ? 0 : controller.activeMaterialId;
            stroke.dabs.push(applySphere(controller.vol, center, sphereRadius, mat));
            dragPreviewRef.current = { center, radius: sphereRadius };
          }
          stroke.lastPick = pick;
        }
      } else if (tool === 'paintCell') {
        if (pick.cell) {
          const k = keyOf(S, pick.cell[0], pick.cell[1], pick.cell[2]);
          if (!stroke.paintedKeys.has(k)) {
            stroke.paintedKeys.add(k);
            stroke.dabs.push(applySingleCell(controller.vol, pick.cell, controller.activeMaterialId));
          }
          stroke.lastPick = pick;
        }
      }
    }
    applyOverlay();
  }

  function finishStroke(e: React.PointerEvent<HTMLCanvasElement>): void {
    const canvas = canvasRef.current;
    if (canvas && dragRef.current) {
      try {
        canvas.releasePointerCapture(dragRef.current.pointerId);
      } catch {
        /* ignore */
      }
    }
    const drag = dragRef.current;
    dragRef.current = null;
    dragPreviewRef.current = null;
    if (drag?.kind === 'edit' && drag.stroke && !drag.stroke.blockedInside) {
      const stroke = drag.stroke;
      if (tool === 'boxFill' || tool === 'boxErase') {
        if (stroke.boxAnchor && stroke.boxEnd) {
          const { lo, hi } = boxBoundsFromCells(stroke.boxAnchor, stroke.boxEnd);
          const volume = (hi[0] - lo[0]) * (hi[1] - lo[1]) * (hi[2] - lo[2]);
          if (volume > 0) {
            const mat = tool === 'boxErase' ? 0 : controller.activeMaterialId;
            const diff = applyBox(controller.vol, lo, hi, mat);
            controller.commitEdit(
              tool === 'boxErase' ? `挖盒 [${lo}]→[${hi})` : `拖框填充 [${lo}]→[${hi})`,
              tool === 'boxErase' ? 'box-erase' : 'box-fill',
              diff,
              { cell: stroke.boxAnchor, materialId: controller.activeMaterialId },
            );
          }
        }
      } else if (tool === 'spherePaint' || tool === 'sphereErase' || tool === 'paintCell') {
        if (stroke.dabs.length > 0) {
          const merged = mergeDiffs(stroke.dabs);
          if (merged.changes.length > 0) {
            const last = stroke.lastPick ?? hoverPickRef.current;
            controller.commitEdit(
              tool === 'sphereErase'
                ? `球形擦除 r=${sphereRadius}`
                : tool === 'spherePaint'
                  ? `球形笔刷 r=${sphereRadius}`
                  : '连续涂色',
              tool === 'sphereErase' ? 'sphere-erase' : tool === 'spherePaint' ? 'sphere-paint' : 'cell-paint',
              merged,
              last?.cell
                ? { cell: last.cell, faceNormal: last.faceNormal, materialId: controller.activeMaterialId }
                : controller.selection,
            );
          }
        }
      }
    }
    applyOverlay();
    void e;
  }

  function onPointerLeave(): void {
    if (!dragRef.current) {
      hoverPickRef.current = null;
      clearHud();
      applyOverlay();
    }
  }

  return (
    <div className="viewport-wrap">
      <canvas
        ref={canvasRef}
        className={`viewport-canvas tool-${tool}`}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={finishStroke}
        onPointerCancel={finishStroke}
        onPointerLeave={onPointerLeave}
        onContextMenu={(e) => e.preventDefault()}
      />
      <div className="viewport-hint">{TOOL_HINTS[tool]}</div>
      {glError && (
        <div className="viewport-error">
          <strong>WebGL 初始化失败</strong>
          <span>{glError}</span>
          <span>核心体素逻辑与剖面仍可通过右侧面板和测试使用。</span>
        </div>
      )}
      <div className="viewport-hud">
        {hud?.pick.originInside ? (
          <span className="hud-warn">
            起点在实体格 ({hud.pick.originCell?.join(', ')}) 内 — 请离开实体
          </span>
        ) : hud?.pick.cell ? (
          <>
            <span>
              格 <b>({hud.pick.cell.join(', ')})</b>
            </span>
            <span>
              材料 #{hud.materialId} {hud.materialName}
            </span>
            <span>
              进入面 ({hud.pick.faceNormal?.join(', ')}) · 探测 {hud.pick.probes} 步
            </span>
            {tool === 'addCell' && hud.pick.addTarget && (
              <span className={hud.pick.addTargetInDomain ? 'hud-ok' : 'hud-warn'}>
                补格 → ({hud.pick.addTarget.join(', ')})
                {hud.pick.addTargetInDomain ? '' : '（越界）'}
              </span>
            )}
          </>
        ) : (
          <span className="hud-dim">射线未命中实体 · 域边长 {controller.doc.domain.size}</span>
        )}
      </div>
      <div className="viewport-legend">左键编辑 · 右键/Shift+左键/视角工具 旋转 · 滚轮缩放</div>
      {viewMode === 'split' && shellMesh && (
        <>
          <div className="split-label split-left">原体素（外露面）</div>
          <div className="split-label split-right">平滑曲面稿（同场同 q）</div>
          <div className="split-divider" />
        </>
      )}
    </div>
  );
}
