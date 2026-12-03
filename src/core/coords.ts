import type { Coord3, DomainSize } from './types';

/** Half edge length; also the integer offset that maps coords to array indices. */
export function halfSize(size: DomainSize | number): number {
  return size / 2;
}

/** Minimum inclusive integer coordinate on every axis. */
export function minCoord(size: number): number {
  return -size / 2;
}

/** Maximum inclusive integer cell coordinate on every axis (range is half-open). */
export function maxCellCoord(size: number): number {
  return size / 2 - 1;
}

/** True when integer cell coordinate (x,y,z) belongs to the work domain. */
export function inDomain(size: number, x: number, y: number, z: number): boolean {
  const lo = -size / 2;
  const hi = size / 2; // exclusive bound for the unit cube's far face
  return x >= lo && x < hi && y >= lo && y < hi && z >= lo && z < hi;
}

export function inDomainTuple(size: number, c: Coord3): boolean {
  return inDomain(size, c[0], c[1], c[2]);
}

/** Canonical dense key for a cell. Key order is x major, then y, then z. */
export function keyOf(size: number, x: number, y: number, z: number): number {
  const o = size / 2;
  return ((x + o) * size + (y + o)) * size + (z + o);
}

export function keyOfTuple(size: number, c: Coord3): number {
  return keyOf(size, c[0], c[1], c[2]);
}

/** Decode a canonical key back to integer cell coordinates. */
export function coordOfKey(size: number, k: number): Coord3 {
  const o = size / 2;
  const z = k % size;
  const t = Math.floor(k / size);
  const y = t % size;
  const x = Math.floor(t / size);
  return [x - o, y - o, z - o];
}

/** Centre of cell (x,y,z) in world coordinate space. */
export function cellCenter(x: number, y: number, z: number): Coord3 {
  return [x + 0.5, y + 0.5, z + 0.5];
}

/**
 * Normalise two corner cell coordinates into a half-open integer box
 * `[lo, hi)` on each axis. The dragged endpoints name inclusive cells, so the
 * far bound is max(c0,c1) + 1.
 */
export function boxBoundsFromCells(
  a: Coord3,
  b: Coord3,
): { lo: Coord3; hi: Coord3 } {
  const lo: Coord3 = [
    Math.min(a[0], b[0]),
    Math.min(a[1], b[1]),
    Math.min(a[2], b[2]),
  ];
  const hi: Coord3 = [
    Math.max(a[0], b[0]) + 1,
    Math.max(a[1], b[1]) + 1,
    Math.max(a[2], b[2]) + 1,
  ];
  return { lo, hi };
}

/**
 * Normalise an explicit half-open box given as two inclusive-ish corners or
 * already half-open bounds. Here input is treated as `[min, max)` directly
 * (used by the core ops and tests).
 */
export function normalizeHalfOpen(
  a: Coord3,
  b: Coord3,
): { lo: Coord3; hi: Coord3 } {
  return {
    lo: [
      Math.min(a[0], b[0]),
      Math.min(a[1], b[1]),
      Math.min(a[2], b[2]),
    ],
    hi: [
      Math.max(a[0], b[0]),
      Math.max(a[1], b[1]),
      Math.max(a[2], b[2]),
    ],
  };
}

export function boxVolume(lo: Coord3, hi: Coord3): number {
  return (hi[0] - lo[0]) * (hi[1] - lo[1]) * (hi[2] - lo[2]);
}

/** Stable 32-bit FNV-1a hash over a byte sequence (used for project checksums). */
export function fnv1a32(bytes: ArrayLike<number>): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i] & 0xff;
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export function rgbToCss(rgb: [number, number, number], alpha = 1): string {
  return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha})`;
}
