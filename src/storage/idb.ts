import type { ProjectDoc } from '../core/types';

/**
 * Minimal promise-based IndexedDB persistence for projects.
 * Database: voxel-tunnel-studio-db ; object store: projects (keyPath id).
 * The browser owns this data; no server or external modelling service.
 */

const DB_NAME = 'voxel-tunnel-studio-db';
const DB_VERSION = 1;
const STORE = 'projects';
const LAST_OPEN_KEY = 'voxel-tunnel-studio:lastOpenId';

let dbPromise: Promise<IDBDatabase> | null = null;

function openDB(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('当前环境不支持 IndexedDB'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const store = db.createObjectStore(STORE, { keyPath: 'id' });
        store.createIndex('updatedAt', 'updatedAt', { unique: false });
        store.createIndex('name', 'name', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB 打开失败'));
  });
  return dbPromise;
}

function tx<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return openDB().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const transaction = db.transaction(STORE, mode);
        const store = transaction.objectStore(STORE);
        const request = run(store);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error ?? new Error('IndexedDB 请求失败'));
        transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB 事务中止'));
      }),
  );
}

export async function idbPutProject(doc: ProjectDoc): Promise<void> {
  await tx('readwrite', (store) => store.put(doc));
}

export async function idbGetProject(id: string): Promise<ProjectDoc | undefined> {
  return tx<ProjectDoc | undefined>('readonly', (store) => store.get(id) as IDBRequest<ProjectDoc | undefined>);
}

export interface ProjectMeta {
  id: string;
  name: string;
  updatedAt: string;
  size: number;
  revision: number;
}

export async function idbListProjects(): Promise<ProjectMeta[]> {
  const docs = await tx<ProjectDoc[]>('readonly', (store) => store.getAll() as IDBRequest<ProjectDoc[]>);
  return docs
    .map((d) => ({
      id: d.id,
      name: d.name,
      updatedAt: d.updatedAt,
      size: d.domain.size,
      revision: d.revision,
    }))
    .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
}

export async function idbDeleteProject(id: string): Promise<void> {
  await tx('readwrite', (store) => store.delete(id));
  if (getLastOpenId() === id) setLastOpenId(null);
}

export function getLastOpenId(): string | null {
  try {
    return localStorage.getItem(LAST_OPEN_KEY);
  } catch {
    return null;
  }
}

export function setLastOpenId(id: string | null): void {
  try {
    if (id) localStorage.setItem(LAST_OPEN_KEY, id);
    else localStorage.removeItem(LAST_OPEN_KEY);
  } catch {
    // private mode etc.: persistence of the pointer is best-effort.
  }
}

/** Download a project document as a JSON file (export). */
export function downloadProjectJson(doc: ProjectDoc): void {
  const blob = new Blob([JSON.stringify(doc, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const safe = doc.name.replace(/[^\w一-龥.-]+/g, '_').slice(0, 60) || 'voxel-project';
  a.href = url;
  a.download = `${safe}.voxel.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

/** Read a File into parsed unknown JSON (validation happens in core). */
export function readJsonFile(file: File): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      try {
        resolve(JSON.parse(String(reader.result)));
      } catch (e) {
        reject(new Error(`JSON 解析失败: ${(e as Error).message}`));
      }
    };
    reader.onerror = () => reject(reader.error ?? new Error('文件读取失败'));
    reader.readAsText(file);
  });
}
