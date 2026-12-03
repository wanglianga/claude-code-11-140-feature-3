import { History, cloneSelection } from './history';
import { OctreeVolume } from './octree';
import { docFromVolume, parseAndBuild, DEFAULT_MATERIALS } from './project';
import { defaultDraftSpec, type SmoothDraftSpec } from './smoothSpec';
import type {
  Diff,
  EditKind,
  MaterialDef,
  ProjectDoc,
  Selection,
} from './types';

export type SaveState = 'idle' | 'saving' | 'saved' | 'error';

/**
 * Framework-agnostic project controller: owns the live octree, material table,
 * selection and undo/redo history. React subscribes via `subscribe`; async view
 * jobs capture `volumeVersion` and must refuse to paint when it changes.
 * Persistence is wired by the UI layer through `onDirty`.
 */
export class ProjectController {
  doc: ProjectDoc;
  vol: OctreeVolume;
  readonly history = new History();
  selection: Selection | null = null;
  activeMaterialId: number;
  /** Triangle-free smooth draft definition (q, colour, kernel/tetra scheme). */
  draftSpec: SmoothDraftSpec = defaultDraftSpec();
  saveState: SaveState = 'idle';
  saveMessage = '';
  lastSavedAt: number | null = null;
  /** Increments on every volume-affecting change / project load. */
  volumeVersion = 0;
  /** Increments on every emit (including save-state / material edits). */
  uiTick = 0;

  onDirty: (() => void) | null = null;
  onSaveStateChange: ((s: SaveState, message?: string) => void) | null = null;

  private listeners = new Set<() => void>();

  constructor(doc: ProjectDoc, vol: OctreeVolume) {
    this.doc = doc;
    this.vol = vol;
    this.activeMaterialId = doc.materials[0]?.id ?? DEFAULT_MATERIALS[0].id;
    if (doc.smoothDraft) {
      this.draftSpec = {
        enabled: doc.smoothDraft.enabled,
        q: doc.smoothDraft.q,
        color: [doc.smoothDraft.color[0], doc.smoothDraft.color[1], doc.smoothDraft.color[2]],
        kernel: doc.smoothDraft.kernel as SmoothDraftSpec['kernel'],
        kernelOffsets: [-1, 0, 1],
        kernelWeights: [0.25, 0.5, 0.25],
        haloLayers: 2,
        tetraScheme: doc.smoothDraft.tetraScheme as SmoothDraftSpec['tetraScheme'],
        fieldVersion: doc.smoothDraft.fieldVersion,
      };
    }
  }

  static createEmpty(size: 32 | 64 | 128, name: string): ProjectController {
    const vol = new OctreeVolume(size);
    const doc = docFromVolume(vol, DEFAULT_MATERIALS, { name });
    return new ProjectController(doc, vol);
  }

  static fromRaw(raw: unknown): ProjectController {
    const { doc, volume } = parseAndBuild(raw);
    return new ProjectController(doc, volume);
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Notify React that something observable changed. */
  emit(): void {
    this.uiTick++;
    for (const fn of this.listeners) fn();
  }

  material(id: number = this.activeMaterialId): MaterialDef | undefined {
    return this.doc.materials.find((m) => m.id === id);
  }

  setActiveMaterial(id: number): void {
    this.activeMaterialId = id;
    if (this.selection) this.selection = { ...this.selection, materialId: id };
    this.emit();
  }

  addMaterial(name: string, rgb: [number, number, number]): MaterialDef {
    const nextId = this.doc.materials.reduce((max, m) => Math.max(max, m.id), 0) + 1;
    const def: MaterialDef = { id: nextId, name: name.trim() || `材料 ${nextId}`, rgb };
    this.doc.materials.push(def);
    this.activeMaterialId = def.id;
    this.emit();
    this.onDirty?.();
    return def;
  }

  /**
   * Patch the smooth-draft definition. Threshold/colour edits deliberately do
   * NOT bump volumeVersion: q never changes the source volume or f, and the
   * shell colour is independent of the material table. They do mark the
   * project dirty so autosave persists the new definition.
   */
  updateDraftSpec(patch: Partial<SmoothDraftSpec>): void {
    this.draftSpec = { ...this.draftSpec, ...patch };
    this.emit();
    this.onDirty?.();
  }

  setSelection(sel: Selection | null): void {
    this.selection = sel ? cloneSelection(sel) : null;
    this.emit();
  }

  /**
   * Commit one atomic edit. Empty diffs are ignored (e.g. a click that hit no
   * cell). Returns the history entry id, or null when nothing changed.
   */
  commitEdit(
    label: string,
    kind: EditKind,
    diff: Diff,
    selectionAfter: Selection | null = this.selection,
  ): number | null {
    const before = this.selection;
    const entry = this.history.commit(label, kind, diff, before, selectionAfter);
    if (!entry) return null;
    this.selection = selectionAfter ? cloneSelection(selectionAfter) : null;
    this.doc.revision = this.history.version;
    this.volumeVersion++;
    this.emit();
    this.onDirty?.();
    return entry.id;
  }

  undo(): boolean {
    const entry = this.history.undo(this.vol);
    if (!entry) return false;
    this.selection = entry.selectionBefore ? cloneSelection(entry.selectionBefore) : null;
    this.doc.revision = this.history.version;
    this.volumeVersion++;
    this.emit();
    this.onDirty?.();
    return true;
  }

  redo(): boolean {
    const entry = this.history.redo(this.vol);
    if (!entry) return false;
    this.selection = entry.selectionAfter ? cloneSelection(entry.selectionAfter) : null;
    this.doc.revision = this.history.version;
    this.volumeVersion++;
    this.emit();
    this.onDirty?.();
    return true;
  }

  /** Replace the whole project (open / import / sample / benchmark). */
  loadProject(doc: ProjectDoc, vol: OctreeVolume): void {
    this.doc = doc;
    this.vol = vol;
    this.history.clear();
    this.selection = null;
    this.activeMaterialId = doc.materials[0]?.id ?? DEFAULT_MATERIALS[0].id;
    this.draftSpec = doc.smoothDraft
      ? {
          enabled: doc.smoothDraft.enabled,
          q: doc.smoothDraft.q,
          color: [doc.smoothDraft.color[0], doc.smoothDraft.color[1], doc.smoothDraft.color[2]],
          kernel: doc.smoothDraft.kernel as SmoothDraftSpec['kernel'],
          kernelOffsets: [-1, 0, 1],
          kernelWeights: [0.25, 0.5, 0.25],
          haloLayers: 2,
          tetraScheme: doc.smoothDraft.tetraScheme as SmoothDraftSpec['tetraScheme'],
          fieldVersion: doc.smoothDraft.fieldVersion,
        }
      : defaultDraftSpec();
    this.saveState = 'idle';
    this.saveMessage = '';
    this.lastSavedAt = null;
    this.volumeVersion++;
    this.emit();
  }

  setSaveState(state: SaveState, message = ''): void {
    this.saveState = state;
    this.saveMessage = message;
    if (state === 'saved') this.lastSavedAt = Date.now();
    this.onSaveStateChange?.(state, message);
    this.emit();
  }

  /** Serialise the CURRENT volume/materials (never a stale snapshot). */
  toDoc(): ProjectDoc {
    return docFromVolume(this.vol, this.doc.materials, {
      id: this.doc.id,
      name: this.doc.name,
      revision: this.history.version || this.doc.revision,
      createdAt: this.doc.createdAt,
      draftSpec: this.draftSpec,
    });
  }

  /** Stable token for async view jobs (section render, etc.). */
  currentJobToken(): number {
    return this.volumeVersion;
  }
}
