import type { Coord3 } from '../core/types';
import type { Ray } from '../core/raycast';

/**
 * Minimal column-major 4x4 matrix math (matches WebGL uniform layout) plus an
 * orbit camera and screen→world ray construction used by picking.
 */

export type Mat4 = Float32Array;

export function mat4Identity(): Mat4 {
  const m = new Float32Array(16);
  m[0] = m[5] = m[10] = m[15] = 1;
  return m;
}

export function mat4Multiply(a: Mat4, b: Mat4): Mat4 {
  const out = new Float32Array(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      let s = 0;
      for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k];
      out[c * 4 + r] = s;
    }
  }
  return out;
}

export function mat4Perspective(fovyRad: number, aspect: number, near: number, far: number): Mat4 {
  const f = 1 / Math.tan(fovyRad / 2);
  const m = new Float32Array(16);
  m[0] = f / aspect;
  m[5] = f;
  m[10] = (far + near) / (near - far);
  m[11] = -1;
  m[14] = (2 * far * near) / (near - far);
  return m;
}

function normalize(v: Coord3): Coord3 {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
}

function cross(a: Coord3, b: Coord3): Coord3 {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function dot(a: Coord3, b: Coord3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

export function mat4LookAt(eye: Coord3, center: Coord3, up: Coord3): Mat4 {
  const z = normalize([eye[0] - center[0], eye[1] - center[1], eye[2] - center[2]]);
  const x = normalize(cross(up, z));
  const y = cross(z, x);
  const m = new Float32Array(16);
  m[0] = x[0];
  m[1] = y[0];
  m[2] = z[0];
  m[3] = 0;
  m[4] = x[1];
  m[5] = y[1];
  m[6] = z[1];
  m[7] = 0;
  m[8] = x[2];
  m[9] = y[2];
  m[10] = z[2];
  m[11] = 0;
  m[12] = -dot(x, eye);
  m[13] = -dot(y, eye);
  m[14] = -dot(z, eye);
  m[15] = 1;
  return m;
}

/** Invert a 4x4 matrix; returns null when singular. */
export function mat4Invert(m: Mat4): Mat4 | null {
  const a = Array.from(m);
  const inv = new Float32Array(16);
  inv[0] = 1;
  inv[5] = 1;
  inv[10] = 1;
  inv[15] = 1;

  // Gauss-Jordan on [m | I].
  const mat: number[][] = [];
  for (let r = 0; r < 4; r++) {
    mat.push([
      a[r], a[4 + r], a[8 + r], a[12 + r],
      inv[r], inv[4 + r], inv[8 + r], inv[12 + r],
    ]);
  }
  for (let col = 0; col < 4; col++) {
    let pivot = col;
    for (let r = col + 1; r < 4; r++) {
      if (Math.abs(mat[r][col]) > Math.abs(mat[pivot][col])) pivot = r;
    }
    if (Math.abs(mat[pivot][col]) < 1e-12) return null;
    [mat[col], mat[pivot]] = [mat[pivot], mat[col]];
    const div = mat[col][col];
    for (let c = 0; c < 8; c++) mat[col][c] /= div;
    for (let r = 0; r < 4; r++) {
      if (r === col) continue;
      const factor = mat[r][col];
      if (factor === 0) continue;
      for (let c = 0; c < 8; c++) mat[r][c] -= factor * mat[col][c];
    }
  }
  const out = new Float32Array(16);
  for (let r = 0; r < 4; r++) {
    out[r] = mat[r][4];
    out[4 + r] = mat[r][5];
    out[8 + r] = mat[r][6];
    out[12 + r] = mat[r][7];
  }
  return out;
}

export interface OrbitCamera {
  target: Coord3;
  /** Azimuth around Y, radians. Initial view shows +X right and +Z front-ish. */
  yaw: number;
  /** Elevation above the XZ plane, radians, clamped to (-pi/2, pi/2). */
  pitch: number;
  distance: number;
  fov: number;
}

export function createDefaultCamera(size: number): OrbitCamera {
  return {
    target: [0, 0, 0],
    yaw: 0.72,
    pitch: 0.42,
    distance: size * 1.55,
    fov: (42 * Math.PI) / 180,
  };
}

export function cameraEye(cam: OrbitCamera): Coord3 {
  const cp = Math.cos(cam.pitch);
  return [
    cam.target[0] + cam.distance * cp * Math.sin(cam.yaw),
    cam.target[1] + cam.distance * Math.sin(cam.pitch),
    cam.target[2] + cam.distance * cp * Math.cos(cam.yaw),
  ];
}

export function cameraViewProj(cam: OrbitCamera, aspect: number): Mat4 {
  const eye = cameraEye(cam);
  const view = mat4LookAt(eye, cam.target, [0, 1, 0]);
  const near = Math.max(0.1, cam.distance * 0.01);
  const far = cam.distance * 6 + 4 * 128;
  const proj = mat4Perspective(cam.fov, aspect, near, far);
  return mat4Multiply(proj, view);
}

function unproject(inv: Mat4, nx: number, ny: number, nz: number): Coord3 {
  // clip = (nx, ny, nz, 1); multiply by inverse VP, then perspective divide.
  const x = inv[0] * nx + inv[4] * ny + inv[8] * nz + inv[12];
  const y = inv[1] * nx + inv[5] * ny + inv[9] * nz + inv[13];
  const z = inv[2] * nx + inv[6] * ny + inv[10] * nz + inv[14];
  const w = inv[3] * nx + inv[7] * ny + inv[11] * nz + inv[15];
  const iw = w !== 0 ? 1 / w : 1;
  return [x * iw, y * iw, z * iw];
}

/**
 * Build a world ray for a pointer position given the canvas bounding rect.
 * NDC y is flipped so client top maps to +Y in clip space.
 */
export function rayFromScreen(
  cam: OrbitCamera,
  aspect: number,
  rect: DOMRect,
  clientX: number,
  clientY: number,
): Ray {
  const nx = ((clientX - rect.left) / rect.width) * 2 - 1;
  const ny = -(((clientY - rect.top) / rect.height) * 2 - 1);
  const vp = cameraViewProj(cam, aspect);
  const inv = mat4Invert(vp);
  if (!inv) {
    return { origin: cameraEye(cam), dir: [0, 0, -1] };
  }
  const near = unproject(inv, nx, ny, -1);
  const far = unproject(inv, nx, ny, 1);
  const dir = normalize([far[0] - near[0], far[1] - near[1], far[2] - near[2]]);
  return { origin: near, dir };
}

export function clampCamera(cam: OrbitCamera, size: number): void {
  cam.pitch = Math.max(-1.45, Math.min(1.45, cam.pitch));
  cam.distance = Math.max(size * 0.55, Math.min(size * 4.5, cam.distance));
}
