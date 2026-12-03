/**
 * Persisted smooth-surface draft definition (no triangles, no field arrays).
 * Kept free of controller/DOM imports so the project persistence layer can
 * validate it without an import cycle.
 */

export const DRAFT_KERNEL_ID = 'product-1d-141214';
export const DRAFT_TETRA_SCHEME = 'six-tetra-main-diagonal-000-111';
/** Distinct shell colour (user-overridable); never auto-blended from materials. */
export const DEFAULT_DRAFT_COLOR: [number, number, number] = [103, 232, 249];
export const DEFAULT_DRAFT_Q = 0.37;

/** Persisted draft definition. The approximated mesh is intentionally absent. */
export interface SmoothDraftSpec {
  enabled: boolean;
  q: number;
  color: [number, number, number];
  kernel: typeof DRAFT_KERNEL_ID;
  kernelOffsets: [-1, 0, 1];
  kernelWeights: [0.25, 0.5, 0.25];
  haloLayers: 2;
  tetraScheme: typeof DRAFT_TETRA_SCHEME;
  /** Field revision this spec was last matched against (diagnostics only). */
  fieldVersion: number;
}

export function defaultDraftSpec(): SmoothDraftSpec {
  return {
    enabled: false,
    q: DEFAULT_DRAFT_Q,
    color: [...DEFAULT_DRAFT_COLOR] as [number, number, number],
    kernel: DRAFT_KERNEL_ID,
    kernelOffsets: [-1, 0, 1],
    kernelWeights: [0.25, 0.5, 0.25],
    haloLayers: 2,
    tetraScheme: DRAFT_TETRA_SCHEME,
    fieldVersion: 0,
  };
}

export function validateDraftSpec(raw: unknown, path: string): SmoothDraftSpec {
  if (typeof raw !== 'object' || raw === null) {
    throw new Error(`${path}: 平滑曲面稿定义必须是对象`);
  }
  const o = raw as Record<string, unknown>;
  const spec = defaultDraftSpec();
  if (typeof o.enabled === 'boolean') spec.enabled = o.enabled;
  if (typeof o.q === 'number' && Number.isFinite(o.q) && o.q > 0 && o.q < 1) {
    spec.q = o.q;
  } else if (o.q !== undefined) {
    throw new Error(`${path}.q: 阈值必须是 (0,1) 之间的数`);
  }
  if (
    Array.isArray(o.color) &&
    o.color.length === 3 &&
    o.color.every((c) => typeof c === 'number' && Number.isInteger(c) && c >= 0 && c <= 255)
  ) {
    spec.color = [o.color[0], o.color[1], o.color[2]];
  } else if (o.color !== undefined) {
    throw new Error(`${path}.color: 曲面颜色必须是三个 0..255 整数`);
  }
  if (o.kernel !== undefined && o.kernel !== DRAFT_KERNEL_ID) {
    throw new Error(`${path}.kernel: 不支持的平滑核 ${String(o.kernel)}`);
  }
  if (o.tetraScheme !== undefined && o.tetraScheme !== DRAFT_TETRA_SCHEME) {
    throw new Error(`${path}.tetraScheme: 不支持的四面体划分 ${String(o.tetraScheme)}`);
  }
  if (typeof o.fieldVersion === 'number' && Number.isInteger(o.fieldVersion) && o.fieldVersion >= 0) {
    spec.fieldVersion = o.fieldVersion;
  }
  if (o.haloLayers !== undefined && o.haloLayers !== 2) {
    throw new Error(`${path}.haloLayers: 外层零采样固定为 2 层`);
  }
  if (
    o.kernelWeights !== undefined &&
    (!Array.isArray(o.kernelWeights) ||
      o.kernelWeights.length !== 3 ||
      o.kernelWeights.some((w, i) => w !== spec.kernelWeights[i]))
  ) {
    throw new Error(`${path}.kernelWeights: 平滑核权重必须固定为 [0.25,0.5,0.25]`);
  }
  return spec;
}
