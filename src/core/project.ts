import { OctreeVolume, ProjectImportError } from './octree';
import { fnv1a32 } from './coords';
import { validateDraftSpec, type SmoothDraftSpec } from './smoothDraft';
import type {
  DomainSize,
  MaterialDef,
  ProjectDoc,
  SerialNode,
} from './types';

export const FORMAT_ID = 'voxel-tunnel-project';
export const FORMAT_VERSION = 1;

/** Default opaque material table (id 0 is reserved for empty). */
export const DEFAULT_MATERIALS: MaterialDef[] = [
  { id: 1, name: '石砖', rgb: [128, 134, 148] },
  { id: 2, name: '深岩', rgb: [74, 80, 96] },
  { id: 3, name: '橡木', rgb: [166, 112, 64] },
  { id: 4, name: '木板', rgb: [201, 154, 96] },
  { id: 5, name: '草皮', rgb: [96, 178, 84] },
  { id: 6, name: '树叶', rgb: [52, 120, 64] },
  { id: 7, name: '水体', rgb: [64, 140, 220] },
  { id: 8, name: '砖红', rgb: [196, 78, 64] },
  { id: 9, name: '金块', rgb: [232, 196, 72] },
  { id: 10, name: '雪白', rgb: [236, 238, 244] },
  { id: 11, name: '紫晶', rgb: [150, 96, 210] },
  { id: 12, name: '炭黑', rgb: [38, 42, 52] },
];

export function newProjectId(): string {
  const rnd =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : `p-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e9).toString(36)}`;
  return rnd;
}

/** Build a serialisable ProjectDoc from a live octree volume. */
export function docFromVolume(
  vol: OctreeVolume,
  materials: MaterialDef[],
  meta: { id?: string; name: string; revision?: number; createdAt?: string; draftSpec?: import('./smoothSpec').SmoothDraftSpec | null },
): ProjectDoc {
  const now = new Date().toISOString();
  const doc: ProjectDoc = {
    format: FORMAT_ID,
    formatVersion: FORMAT_VERSION,
    id: meta.id ?? newProjectId(),
    name: meta.name,
    domain: {
      size: vol.size,
      coordinateOrigin: [-vol.size / 2, -vol.size / 2, -vol.size / 2],
      coordinateConvention:
        'integer cell (x,y,z) is unit cube [x,x+1)x[y,y+1)x[z,z+1); range [-S/2,S/2)^3; cell centre (x+0.5,y+0.5,z+0.5)',
    },
    materials: materials.map((m) => ({ ...m, rgb: [...m.rgb] as [number, number, number] })),
    volume: { encoding: 'octree-v1', root: vol.serialize() },
    checksum: vol.checksum(),
    revision: meta.revision ?? 0,
    createdAt: meta.createdAt ?? now,
    updatedAt: now,
  };
  if (meta.draftSpec) {
    // Store a plain, triangle-free definition copy.
    doc.smoothDraft = {
      enabled: meta.draftSpec.enabled,
      q: meta.draftSpec.q,
      color: [meta.draftSpec.color[0], meta.draftSpec.color[1], meta.draftSpec.color[2]],
      kernel: meta.draftSpec.kernel,
      kernelOffsets: [-1, 0, 1],
      kernelWeights: [0.25, 0.5, 0.25],
      haloLayers: 2,
      tetraScheme: meta.draftSpec.tetraScheme,
      fieldVersion: meta.draftSpec.fieldVersion,
    };
  }
  return doc;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function validateMaterials(raw: unknown): MaterialDef[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 64) {
    throw new ProjectImportError('材料表必须是 1..64 项的数组', 'materials');
  }
  const ids = new Set<number>();
  const out: MaterialDef[] = [];
  for (let i = 0; i < raw.length; i++) {
    const m = raw[i] as unknown;
    const path = `materials[${i}]`;
    if (!isPlainObject(m)) throw new ProjectImportError('材料必须是对象', path);
    const id = m.id;
    if (typeof id !== 'number' || !Number.isInteger(id) || id < 1 || id > 255) {
      throw new ProjectImportError(`材料 id 必须是 1..255 的整数: ${String(id)}`, `${path}.id`);
    }
    if (ids.has(id)) throw new ProjectImportError(`材料 id 重复: ${id}`, `${path}.id`);
    ids.add(id);
    const name = m.name;
    if (typeof name !== 'string' || name.trim().length === 0 || name.length > 40) {
      throw new ProjectImportError('材料名称必须是 1..40 字符的字符串', `${path}.name`);
    }
    const rgb = m.rgb;
    if (
      !Array.isArray(rgb) ||
      rgb.length !== 3 ||
      !rgb.every((c) => typeof c === 'number' && Number.isInteger(c) && c >= 0 && c <= 255)
    ) {
      throw new ProjectImportError('材料 RGB 必须是三个 0..255 整数', `${path}.rgb`);
    }
    out.push({ id, name: name.trim(), rgb: [rgb[0], rgb[1], rgb[2]] });
  }
  return out;
}

/**
 * Strictly parse + validate an imported JSON document and build the live
 * octree. Everything is validated before the caller swaps the current
 * project in, so unknown materials, out-of-domain blocks and incomplete data
 * can never half-import.
 */
export function parseAndBuild(raw: unknown): { doc: ProjectDoc; volume: OctreeVolume } {
  if (!isPlainObject(raw)) {
    throw new ProjectImportError('工程 JSON 根必须是对象', '$');
  }
  if (raw.format !== FORMAT_ID) {
    throw new ProjectImportError(`不是 ${FORMAT_ID} 工程文件 (format=${String(raw.format)})`, 'format');
  }
  if (raw.formatVersion !== FORMAT_VERSION) {
    throw new ProjectImportError(
      `不支持的工程版本: ${String(raw.formatVersion)} (期望 ${FORMAT_VERSION})`,
      'formatVersion',
    );
  }

  const domain = raw.domain;
  if (!isPlainObject(domain)) throw new ProjectImportError('缺少 domain 描述', 'domain');
  const size = domain.size;
  if (size !== 32 && size !== 64 && size !== 128) {
    throw new ProjectImportError(`工作域边长必须是 32/64/128，收到 ${String(size)}`, 'domain.size');
  }
  const origin = domain.coordinateOrigin;
  const expectedO = -size / 2;
  if (
    !Array.isArray(origin) ||
    origin.length !== 3 ||
    !origin.every((v) => typeof v === 'number' && v === expectedO)
  ) {
    throw new ProjectImportError(
      `坐标原点必须是 [-${size / 2}, -${size / 2}, -${size / 2}]`,
      'domain.coordinateOrigin',
    );
  }
  if (typeof domain.coordinateConvention !== 'string' || domain.coordinateConvention.length === 0) {
    throw new ProjectImportError('缺少坐标语义说明 coordinateConvention', 'domain.coordinateConvention');
  }

  const materials = validateMaterials(raw.materials);
  const knownIds = new Set(materials.map((m) => m.id));

  const volumeRaw = raw.volume;
  if (!isPlainObject(volumeRaw)) throw new ProjectImportError('缺少 volume 数据', 'volume');
  if (volumeRaw.encoding !== 'octree-v1') {
    throw new ProjectImportError(
      `不支持的体积编码: ${String(volumeRaw.encoding)} (期望 octree-v1)`,
      'volume.encoding',
    );
  }
  if (!isPlainObject(volumeRaw.root)) {
    throw new ProjectImportError('缺少 volume.root 八叉树数据', 'volume.root');
  }

  // Deserialization performs the structural / bounds / material-reference
  // validation and throws ProjectImportError with a path.
  const volume = OctreeVolume.deserialize(size as DomainSize, volumeRaw.root as SerialNode, knownIds);

  // Cell-by-cell integrity: recompute the canonical checksum over every cell.
  if (typeof raw.checksum === 'number' && Number.isInteger(raw.checksum)) {
    const actual = volume.checksum();
    if ((raw.checksum >>> 0) !== actual) {
      throw new ProjectImportError(
        `体积校验和不一致 (文件 ${raw.checksum >>> 0} / 实际 ${actual})；数据可能损坏或不完整`,
        'checksum',
      );
    }
  } else {
    throw new ProjectImportError('缺少 checksum，无法逐格核验体积数据', 'checksum');
  }

  if (typeof raw.id !== 'string' || raw.id.length === 0) {
    throw new ProjectImportError('缺少工程 id', 'id');
  }
  if (typeof raw.name !== 'string' || raw.name.trim().length === 0) {
    throw new ProjectImportError('缺少工程名称', 'name');
  }

  // Optional smooth-surface draft: validate the triangle-free definition. A
  // malformed draft rejects the whole import rather than silently dropping it.
  let draftSpec: SmoothDraftSpec | null = null;
  if (raw.smoothDraft !== undefined) {
    try {
      draftSpec = validateDraftSpec(raw.smoothDraft, 'smoothDraft');
    } catch (e) {
      throw new ProjectImportError((e as Error).message, 'smoothDraft');
    }
  }

  const doc: ProjectDoc = {
    format: FORMAT_ID,
    formatVersion: FORMAT_VERSION,
    id: raw.id,
    name: raw.name.trim(),
    domain: {
      size: size as DomainSize,
      coordinateOrigin: [expectedO, expectedO, expectedO],
      coordinateConvention: domain.coordinateConvention,
    },
    materials,
    volume: { encoding: 'octree-v1', root: volume.serialize() },
    checksum: volume.checksum(),
    revision: typeof raw.revision === 'number' && Number.isInteger(raw.revision) ? raw.revision : 0,
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : new Date().toISOString(),
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
  };
  if (draftSpec) {
    doc.smoothDraft = {
      enabled: draftSpec.enabled,
      q: draftSpec.q,
      color: [draftSpec.color[0], draftSpec.color[1], draftSpec.color[2]],
      kernel: draftSpec.kernel,
      kernelOffsets: [-1, 0, 1],
      kernelWeights: [0.25, 0.5, 0.25],
      haloLayers: 2,
      tetraScheme: draftSpec.tetraScheme,
      fieldVersion: draftSpec.fieldVersion,
    };
  }
  return { doc, volume };
}

/** Convenience: checksum of a dense byte array (used by tests/docs). */
export function checksumBytes(bytes: ArrayLike<number>): number {
  return fnv1a32(bytes);
}
