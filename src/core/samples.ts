import { applyBox, applySingleCell } from './ops';
import { OctreeVolume } from './octree';
import { DEFAULT_MATERIALS, docFromVolume, parseAndBuild } from './project';
import { ProjectController } from './controller';
import type { ProjectDoc } from './types';

/**
 * Curated opening scene: a 128 domain with a 72^3 solid stone block, a tunnel
 * bored all the way through along X (a real through-hole), a plank deck and a
 * few repaired cells inside — the "dig a tunnel, look inside, patch a few
 * cells" narrative from the task brief.
 */
export function buildTunnelScene(): { doc: ProjectDoc; volume: OctreeVolume } {
  const size = 128 as const;
  const vol = new OctreeVolume(size, 0);

  // Solid block centred in the domain: [-36, 36)^3 (edge 72).
  applyBox(vol, [-36, -36, -36], [36, 36, 36], 1);

  // Tunnel through the whole block along X: bore Y ∈ [-8,8), Z ∈ [-6,6).
  applyBox(vol, [-36, -8, -6], [36, 8, 6], 0);

  // Plank deck along the tunnel floor: Y ∈ [-8,-6), spanning the bore.
  applyBox(vol, [-16, -8, -6], [16, -6, 6], 4);

  // Two oak support frames inside the tunnel (single-cell-thick X layers).
  applyBox(vol, [-12, -6, -6], [-11, 6, 6], 3);
  applyBox(vol, [11, -6, -6], [12, 6, 6], 3);

  // A few deliberately patched cells (gold markers + stone plug) that the
  // author can later add/delete individually.
  applySingleCell(vol, [0, -6, 0], 9);
  applySingleCell(vol, [0, -6, 1], 9);
  applySingleCell(vol, [2, -6, -1], 2);
  applySingleCell(vol, [-2, -6, 2], 2);
  applySingleCell(vol, [6, 5, 0], 8); // red brick repair on the tunnel ceiling

  const doc = docFromVolume(vol, DEFAULT_MATERIALS, { name: '隧道示范 · 128', revision: 0 });
  return { doc, volume: vol };
}

export function buildTunnelSample(): ProjectDoc {
  return buildTunnelScene().doc;
}

/** Ready-to-use controller for the tunnel sample (re-validates the doc). */
export function createTunnelController(): ProjectController {
  const { doc } = buildTunnelScene();
  const { volume } = parseAndBuild(JSON.parse(JSON.stringify(doc)));
  return new ProjectController(doc, volume);
}

/** Empty 128 project doc used by the benchmark runner. */
export function buildEmpty128(name: string): ProjectDoc {
  const vol = new OctreeVolume(128 as const, 0);
  return docFromVolume(vol, DEFAULT_MATERIALS, { name, revision: 0 });
}
