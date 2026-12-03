import { useEffect, useRef, useState } from 'react';
import type { ProjectController } from '../core/controller';
import { buildSectionImage, type SectionImage } from '../core/section';
import { rgbToCss } from '../core/coords';
import type { IsoMesh } from '../core/isosurface';
import { intersectSurfaceWithPlane } from '../core/isosurface';
import type { SliceAxis } from '../core/types';

interface SectionPanelProps {
  controller: ProjectController;
  axis: SliceAxis;
  layer: number;
  onAxisChange: (a: SliceAxis) => void;
  onLayerChange: (l: number) => void;
  showPlane: boolean;
  onShowPlaneChange: (v: boolean) => void;
  /** Smooth-draft mesh for the f=q intersection contour (same q/field version). */
  shellMesh: IsoMesh | null;
  shellQ: number | null;
  shellFieldVersion: number | null;
}

const AXES: Array<{ id: SliceAxis; label: string; desc: string }> = [
  { id: 'y', label: 'Y 水平', desc: '平面 XZ · 横轴 X(−S/2→) · 纵轴 Z(+S/2−1 在顶)' },
  { id: 'z', label: 'Z 正视', desc: '平面 XY · 横轴 X · 纵轴 Y(+Y 在顶，与 3D 朝上一致)' },
  { id: 'x', label: 'X 侧视', desc: '平面 YZ · 横轴 Y · 纵轴 Z(+Z 在顶)' },
];

export function SectionPanel({
  controller,
  axis,
  layer,
  onAxisChange,
  onLayerChange,
  showPlane,
  onShowPlaneChange,
  shellMesh,
  shellQ,
  shellFieldVersion,
}: SectionPanelProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const offscreenRef = useRef<HTMLCanvasElement | null>(null);
  const imageRef = useRef<SectionImage | null>(null);
  const hoverUvRef = useRef<{ u: number; v: number } | null>(null);
  const jobRef = useRef(0);
  const [hoverInfo, setHoverInfo] = useState<string>('在剖面上移动可查看真实材料；点击可定位选中坐标（不改体积）');
  const [buildMs, setBuildMs] = useState<number | null>(null);
  const [canvasSize, setCanvasSize] = useState(320);
  const [showContour, setShowContour] = useState(true);
  const [contourCount, setContourCount] = useState(0);

  const S = controller.doc.domain.size;
  const minLayer = -S / 2;
  const maxLayer = S / 2 - 1;

  // Keep the backing canvas square and CSS-pixel sized via ResizeObserver.
  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    const update = (): void => {
      const w = Math.max(160, Math.floor(wrap.clientWidth));
      setCanvasSize(w);
    };
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(update);
    ro.observe(wrap);
    return () => ro.disconnect();
  }, []);

  // Guarded section build: a monotonic job id + controller volume token ensure
  // an old slice task can never paint over a newer model revision.
  useEffect(() => {
    const job = ++jobRef.current;
    const token = controller.currentJobToken();
    const timer = window.setTimeout(() => {
      if (job !== jobRef.current) return; // a newer slice request superseded this
      const img = buildSectionImage(controller.vol, axis, layer, controller.doc.materials);
      if (job !== jobRef.current || token !== controller.currentJobToken()) return; // stale model
      imageRef.current = img;
      setBuildMs(img.buildMs);
      paint();
    }, 0);
    return () => window.clearTimeout(timer);
    // volumeVersion drives rebuilds after edits/undo/redo/load.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [controller, axis, layer, controller.volumeVersion, canvasSize]);

  function paint(): void {
    const canvas = canvasRef.current;
    const img = imageRef.current;
    if (!canvas || !img) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const css = canvasSize;
    const backing = Math.round(css * dpr);
    if (canvas.width !== backing || canvas.height !== backing) {
      canvas.width = backing;
      canvas.height = backing;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.imageSmoothingEnabled = false;

    if (!offscreenRef.current) offscreenRef.current = document.createElement('canvas');
    const off = offscreenRef.current;
    if (off.width !== img.size || off.height !== img.size) {
      off.width = img.size;
      off.height = img.size;
    }
    const octx = off.getContext('2d');
    if (octx) {
      // Copy into an ArrayBuffer-backed clamp array for the DOM ImageData type.
      const pixels = new Uint8ClampedArray(img.rgba);
      octx.putImageData(new ImageData(pixels, img.size, img.size), 0, 0);
    }

    ctx.clearRect(0, 0, css, css);
    ctx.drawImage(off, 0, 0, css, css);

    // Grid lines.
    const cell = css / img.size;
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.10)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = 0; i <= img.size; i++) {
      const p = Math.round(i * cell) + 0.5;
      ctx.moveTo(p, 0);
      ctx.lineTo(p, css);
      ctx.moveTo(0, p);
      ctx.lineTo(css, p);
    }
    ctx.stroke();

    // Smooth-draft f=q contour at the cell-centre plane (same q/field version
    // as the 3D shell). World coords map to fractional image pixels, then scale.
    if (showContour && shellMesh) {
      const planeCoord = layer + 0.5;
      const segments = intersectSurfaceWithPlane(shellMesh, axis, planeCoord);
      setContourCount(segments.length);
      const O = img.size / 2;
      // World coordinate -> fractional pixel: pixel u covers cell u-O, whose
      // centre is u-O+0.5, hence u = world + O - 0.5 (same half-cell on v).
      const toCanvas = (pt: [number, number, number]): [number, number] => {
        let u: number, v: number;
        if (axis === 'y') {
          u = pt[0] + O - 0.5;
          v = O - 0.5 - pt[2];
        } else if (axis === 'z') {
          u = pt[0] + O - 0.5;
          v = O - 0.5 - pt[1];
        } else {
          u = pt[1] + O - 0.5;
          v = O - 0.5 - pt[2];
        }
        return [u * cell, v * cell];
      };
      const col = controller.draftSpec.color;
      ctx.strokeStyle = `rgb(${col[0]},${col[1]},${col[2]})`;
      ctx.lineWidth = 2;
      ctx.beginPath();
      for (const seg of segments) {
        const [ax, ay] = toCanvas(seg.a);
        const [bx, by] = toCanvas(seg.b);
        ctx.moveTo(ax, ay);
        ctx.lineTo(bx, by);
      }
      ctx.stroke();
    } else {
      setContourCount(0);
    }

    // Hover cell highlight.
    const uv = hoverUvRef.current;
    if (uv) {
      ctx.strokeStyle = 'rgba(255,255,255,0.95)';
      ctx.lineWidth = 1.5;
      ctx.strokeRect(uv.u * cell + 0.5, uv.v * cell + 0.5, cell - 1, cell - 1);
    }
  }

  // Repaint hover highlight when size changes / after hover moves.
  useEffect(() => {
    paint();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canvasSize]);

  // Repaint the contour when the shell, threshold, field version or the
  // contour toggle changes (q changes do not bump volumeVersion).
  useEffect(() => {
    paint();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shellMesh, showContour, shellQ, shellFieldVersion, axis, layer]);

  function eventToUv(e: React.PointerEvent<HTMLCanvasElement>): { u: number; v: number } | null {
    const canvas = canvasRef.current;
    const img = imageRef.current;
    if (!canvas || !img) return null;
    const rect = canvas.getBoundingClientRect();
    const u = Math.floor(((e.clientX - rect.left) / rect.width) * img.size);
    const v = Math.floor(((e.clientY - rect.top) / rect.height) * img.size);
    if (u < 0 || v < 0 || u >= img.size || v >= img.size) return null;
    return { u, v };
  }

  function onMove(e: React.PointerEvent<HTMLCanvasElement>): void {
    const uv = eventToUv(e);
    hoverUvRef.current = uv;
    const img = imageRef.current;
    if (uv && img) {
      const coord = img.coordAtPixel(uv.u, uv.v);
      const matId = img.cellIds[uv.v * img.size + uv.u];
      const mat = controller.material(matId);
      setHoverInfo(
        `(${coord.join(', ')}) · ${matId === 0 ? '空' : `#${matId} ${mat?.name ?? '未知'}`}` +
          (mat ? ` ${rgbToCss(mat.rgb)}` : ''),
      );
    }
    paint();
  }

  function onClick(e: React.PointerEvent<HTMLCanvasElement>): void {
    const uv = eventToUv(e);
    const img = imageRef.current;
    if (!uv || !img) return;
    const coord = img.coordAtPixel(uv.u, uv.v);
    controller.setSelection({ cell: coord });
  }

  return (
    <div className="section-panel">
      <div className="segmented">
        {AXES.map((a) => (
          <button
            key={a.id}
            className={axis === a.id ? 'seg-btn active' : 'seg-btn'}
            onClick={() => onAxisChange(a.id)}
            title={a.desc}
          >
            {a.label}
          </button>
        ))}
      </div>
      <div className="slice-row">
        <button
          className="mini-btn"
          onClick={() => onLayerChange(Math.max(minLayer, layer - 1))}
          title="上一层"
        >
          ◀
        </button>
        <input
          type="range"
          min={minLayer}
          max={maxLayer}
          step={1}
          value={layer}
          onChange={(e) => onLayerChange(Number(e.target.value))}
          className="slice-slider"
          aria-label="剖面层坐标"
        />
        <button
          className="mini-btn"
          onClick={() => onLayerChange(Math.min(maxLayer, layer + 1))}
          title="下一层"
        >
          ▶
        </button>
        <span className="slice-value">y={layer}</span>
      </div>
      <div className="section-canvas-wrap" ref={wrapRef}>
        <canvas
          ref={canvasRef}
          className="section-canvas"
          style={{ width: canvasSize, height: canvasSize }}
          onPointerMove={onMove}
          onPointerLeave={() => {
            hoverUvRef.current = null;
            setHoverInfo('在剖面上移动可查看真实材料；点击可定位选中坐标（不改体积）');
            paint();
          }}
          onClick={onClick}
        />
      </div>
      <div className="section-meta">
        <label className="check-row">
          <input type="checkbox" checked={showPlane} onChange={(e) => onShowPlaneChange(e.target.checked)} />
          在 3D 视图中显示切面位置
        </label>
        <label className="check-row">
          <input
            type="checkbox"
            checked={showContour}
            onChange={(e) => setShowContour(e.target.checked)}
            disabled={!shellMesh}
          />
          叠加平滑曲面 f=q 截面交点（{contourCount} 段{shellQ !== null ? ` · q=${shellQ.toFixed(3)}` : ''}
          {shellFieldVersion !== null ? ` · fv${shellFieldVersion}` : ''}）
        </label>
        <div className="section-readout">{hoverInfo}</div>
        <div className="section-axis-desc">{AXES.find((a) => a.id === axis)?.desc}</div>
        <div className="section-cost">
          S={S} · 剖面构建 {buildMs === null ? '…' : `${buildMs.toFixed(2)} ms`} · 只读观察，不改源体积
        </div>
      </div>
    </div>
  );
}
