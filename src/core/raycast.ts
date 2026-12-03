import { inDomain } from './coords';
import type { OctreeVolume } from './octree';
import type { Coord3, PickResult } from './types';

/**
 * Voxel ray picking via Amanatides–Woo style DDA over integer cells.
 *
 * World convention: cell (x,y,z) is the cube [x,x+1)^3. The ray is
 * `o + t*d`; `d` need not be unit length (t is then in direction units).
 *
 * Corner / edge policy (required by the task): when two or three boundary
 * crossings happen at the same parameter, all tied axes are advanced together
 * (so the ray lands in the cell it actually enters after the corner), while the
 * reported *entry face* is chosen by axis priority X > Y > Z among the tied
 * crossing axes. Rays whose origin is already inside a solid cell report
 * `originInside` instead of searching for a hit behind the origin.
 *
 * Rays may start far outside the domain and traverse empty out-of-domain
 * cells; traversal only stops at the domain slab exit or the step budget.
 */

const EPS_REL = 1e-10;
const MAX_STEPS_FACTOR = 8;

export interface Ray {
  origin: Coord3;
  dir: Coord3;
}

function tieEpsilon(t: number): number {
  return EPS_REL * Math.max(1, Math.abs(t));
}

export function raycastVolume(vol: OctreeVolume, ray: Ray): PickResult {
  const S = vol.size;
  const O = S / 2;
  const lo = -O;
  const hi = O;
  const [ox, oy, oz] = ray.origin;
  const [dx, dy, dz] = ray.dir;

  const empty: PickResult = {
    cell: null,
    faceNormal: null,
    originInside: false,
    originCell: null,
    probes: 0,
    t: null,
    addTarget: null,
    addTargetInDomain: false,
  };

  // Ray-vs-domain-slab intersection: bounds traversal and reject rays that
  // never reach the domain cube.
  let tExit = Infinity;
  const slabAxes: Array<[number, number, number]> = [
    [ox, dx, 0],
    [oy, dy, 1],
    [oz, dz, 2],
  ];
  for (const [o, d] of slabAxes) {
    if (d === 0) {
      if (o < lo || o > hi) return { ...empty, probes: 0 };
      continue;
    }
    const tA = (lo - o) / d;
    const tB = (hi - o) / d;
    tExit = Math.min(tExit, Math.max(tA, tB));
  }
  if (!Number.isFinite(tExit) || tExit < -1e-12) return { ...empty, probes: 0 };

  // Cell containing the origin (Math.floor gives the correct cell for
  // negative coordinates, e.g. floor(-0.2) = -1 → cell [-1, 0)).
  const cx0 = Math.floor(ox);
  const cy0 = Math.floor(oy);
  const cz0 = Math.floor(oz);

  if (inDomain(S, cx0, cy0, cz0) && vol.get(cx0, cy0, cz0) !== 0) {
    // Ray start is inside a solid cell: prompt the user to leave the entity;
    // never report a hit from a negative-distance traversal behind the origin.
    return {
      ...empty,
      originInside: true,
      originCell: [cx0, cy0, cz0],
      probes: 1,
    };
  }

  let cx = cx0;
  let cy = cy0;
  let cz = cz0;

  const stepX = dx > 0 ? 1 : dx < 0 ? -1 : 0;
  const stepY = dy > 0 ? 1 : dy < 0 ? -1 : 0;
  const stepZ = dz > 0 ? 1 : dz < 0 ? -1 : 0;
  const steps: Coord3 = [stepX, stepY, stepZ];

  // t at which the ray first reaches each axis's next cell boundary.
  let tMaxX = dx !== 0 ? (dx > 0 ? cx + 1 - ox : cx - ox) / dx : Infinity;
  let tMaxY = dy !== 0 ? (dy > 0 ? cy + 1 - oy : cy - oy) / dy : Infinity;
  let tMaxZ = dz !== 0 ? (dz > 0 ? cz + 1 - oz : cz - oz) / dz : Infinity;
  const tDeltaX = dx !== 0 ? Math.abs(1 / dx) : Infinity;
  const tDeltaY = dy !== 0 ? Math.abs(1 / dy) : Infinity;
  const tDeltaZ = dz !== 0 ? Math.abs(1 / dz) : Infinity;

  let probes = 0;
  const maxSteps = MAX_STEPS_FACTOR * S + 128;

  for (let iter = 0; iter < maxSteps; iter++) {
    const tMin = Math.min(tMaxX, tMaxY, tMaxZ);
    if (!Number.isFinite(tMin)) return { ...empty, probes };
    if (tMin < -1e-12) return { ...empty, probes };
    // The next boundary event is beyond the domain exit: no domain cell left.
    if (tMin > tExit + tieEpsilon(tExit)) return { ...empty, probes };

    const eps = tieEpsilon(tMin);
    // Gather all axes crossing at this same event time (edge/corner).
    const tiedAxes: number[] = [];
    if (dx !== 0 && Math.abs(tMaxX - tMin) <= eps) tiedAxes.push(0);
    if (dy !== 0 && Math.abs(tMaxY - tMin) <= eps) tiedAxes.push(1);
    if (dz !== 0 && Math.abs(tMaxZ - tMin) <= eps) tiedAxes.push(2);
    if (tiedAxes.length === 0) return { ...empty, probes };

    // X > Y > Z priority determines the displayed entry face.
    tiedAxes.sort((a, b) => a - b);
    const faceAxis = tiedAxes[0];
    const faceNormal: Coord3 = [0, 0, 0];
    // The crossed boundary is the hit cell's entry face; its outward normal
    // points back towards the ray origin, i.e. opposite the travel step.
    faceNormal[faceAxis] = -steps[faceAxis];

    // Advance every tied axis together into the true post-corner cell.
    for (const a of tiedAxes) {
      if (a === 0) {
        cx += stepX;
        tMaxX += tDeltaX;
      } else if (a === 1) {
        cy += stepY;
        tMaxY += tDeltaY;
      } else {
        cz += stepZ;
        tMaxZ += tDeltaZ;
      }
    }
    probes++;

    // get() reads out-of-domain coordinates as empty, so traversal through
    // outside cells (ray approaching from afar) is safe and continues.
    if (vol.get(cx, cy, cz) !== 0) {
      return makeHit(S, [cx, cy, cz], faceNormal, tMin, probes);
    }
  }

  return { ...empty, probes };
}

function makeHit(
  size: number,
  cell: Coord3,
  faceNormal: Coord3,
  t: number,
  probes: number,
): PickResult {
  // Outer neighbour across the entry face — where a single-cell add writes.
  const addTarget: Coord3 = [
    cell[0] + faceNormal[0],
    cell[1] + faceNormal[1],
    cell[2] + faceNormal[2],
  ];
  return {
    cell,
    faceNormal,
    originInside: false,
    originCell: null,
    probes,
    t,
    addTarget,
    addTargetInDomain: inDomain(size, addTarget[0], addTarget[1], addTarget[2]),
  };
}

/** Convenience: cast a ray and return the first solid cell pick. */
export function pickRay(vol: OctreeVolume, origin: Coord3, dir: Coord3): PickResult {
  return raycastVolume(vol, { origin, dir });
}
