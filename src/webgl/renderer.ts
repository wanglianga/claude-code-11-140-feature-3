import { cameraViewProj, type OrbitCamera } from '../core/camera';
import type { SurfaceGeometry } from '../core/geometry';
import type { IsoMesh } from '../core/isosurface';
import { buildOverlayParts, type OverlayPart, type OverlayState } from './overlayGeometry';

/**
 * Raw WebGL renderer (WebGL2 with a WebGL1 + OES_element_index_uint fallback).
 * Draws the extracted exposed-face mesh with simple lambert shading and a
 * flat-colour pass for interaction overlays (wireframes / translucent quads).
 * No three.js or external modelling service.
 *
 * A second, independent mesh slot holds the smooth-surface draft shell with
 * its own single shell colour (never blended from voxel materials). The view
 * mode shows voxels only, shell only, or both side by side in split viewports
 * sharing one camera.
 */

export type DraftViewMode = 'voxel' | 'smooth' | 'split';

const SOLID_VS = `
attribute vec3 aPosition;
attribute vec3 aNormal;
attribute vec3 aColor;
uniform mat4 uMVP;
varying vec3 vNormal;
varying vec3 vColor;
void main() {
  vNormal = aNormal;
  vColor = aColor;
  gl_Position = uMVP * vec4(aPosition, 1.0);
}`;

const SOLID_FS = `
precision mediump float;
varying vec3 vNormal;
varying vec3 vColor;
uniform vec3 uLightDir;
void main() {
  vec3 n = normalize(vNormal);
  float d = max(dot(n, normalize(uLightDir)), 0.0);
  float shade = 0.52 + 0.48 * d;
  gl_FragColor = vec4(vColor * shade, 1.0);
}`;

const FLAT_VS = `
attribute vec3 aPosition;
uniform mat4 uMVP;
void main() { gl_Position = uMVP * vec4(aPosition, 1.0); }`;

const FLAT_FS = `
precision mediump float;
uniform vec4 uColor;
void main() { gl_FragColor = uColor; }`;

// Smooth draft shell: per-vertex geometric normals with ONE uniform colour,
// so the shell can never be mistaken for a material-blended surface.
const SHELL_VS = `
attribute vec3 aPosition;
attribute vec3 aNormal;
uniform mat4 uMVP;
varying vec3 vNormal;
void main() {
  vNormal = aNormal;
  gl_Position = uMVP * vec4(aPosition, 1.0);
}`;

const SHELL_FS = `
precision mediump float;
varying vec3 vNormal;
uniform vec3 uColor;
uniform vec3 uLightDir;
void main() {
  vec3 n = normalize(vNormal);
  float d = max(dot(n, normalize(uLightDir)), 0.0);
  float shade = 0.5 + 0.5 * d;
  gl_FragColor = vec4(uColor * shade, 1.0);
}`;

interface MeshBuffers {
  position: WebGLBuffer;
  normal: WebGLBuffer;
  color: WebGLBuffer;
  index: WebGLBuffer;
}

interface ShellBuffers {
  position: WebGLBuffer;
  normal: WebGLBuffer;
  /** Non-indexed expanded vertices (3 per triangle); drawArrays count. */
  vertexCount: number;
  /** Debug normal line segments (pairs of vertices, flat-program drawable). */
  normalLines: WebGLBuffer | null;
  normalLineCount: number;
}

interface OverlayBuffer {
  part: OverlayPart;
  buffer: WebGLBuffer;
  count: number;
}

function compileShader(gl: WebGLRenderingContext | WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const sh = gl.createShader(type);
  if (!sh) throw new Error('无法创建着色器');
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(sh) ?? '未知着色器错误';
    gl.deleteShader(sh);
    throw new Error(`着色器编译失败: ${log}`);
  }
  return sh;
}

function linkProgram(gl: WebGLRenderingContext | WebGL2RenderingContext, vs: string, fs: string): WebGLProgram {
  const p = gl.createProgram();
  if (!p) throw new Error('无法创建程序');
  gl.attachShader(p, compileShader(gl, gl.VERTEX_SHADER, vs));
  gl.attachShader(p, compileShader(gl, gl.FRAGMENT_SHADER, fs));
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(p) ?? '未知链接错误';
    gl.deleteProgram(p);
    throw new Error(`程序链接失败: ${log}`);
  }
  return p;
}

export class VoxelRenderer {
  private readonly canvas: HTMLCanvasElement;
  private readonly gl: WebGL2RenderingContext | WebGLRenderingContext;
  private readonly isGL2: boolean;
  private readonly indexType: number;
  private readonly solidProgram: WebGLProgram;
  private readonly flatProgram: WebGLProgram;
  private readonly shellProgram: WebGLProgram;
  private readonly solidLoc: {
    aPosition: number;
    aNormal: number;
    aColor: number;
    uMVP: WebGLUniformLocation | null;
    uLightDir: WebGLUniformLocation | null;
  };
  private readonly flatLoc: {
    aPosition: number;
    uMVP: WebGLUniformLocation | null;
    uColor: WebGLUniformLocation | null;
  };
  private readonly shellLoc: {
    aPosition: number;
    aNormal: number;
    uMVP: WebGLUniformLocation | null;
    uColor: WebGLUniformLocation | null;
    uLightDir: WebGLUniformLocation | null;
  };
  private mesh: MeshBuffers | null = null;
  private indexCount = 0;
  private shell: ShellBuffers | null = null;
  private shellColor: [number, number, number] = [0.4, 0.91, 0.98];
  private viewMode: DraftViewMode = 'voxel';
  private showNormals = false;
  private overlayBuffers: OverlayBuffer[] = [];

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    const gl2 = canvas.getContext('webgl2', {
      antialias: true,
      alpha: false,
      powerPreference: 'high-performance',
    });
    if (gl2) {
      this.gl = gl2;
      this.isGL2 = true;
      this.indexType = gl2.UNSIGNED_INT;
    } else {
      const gl1 = canvas.getContext('webgl', { antialias: true, alpha: false });
      if (!gl1) throw new Error('当前浏览器不支持 WebGL');
      if (!gl1.getExtension('OES_element_index_uint')) {
        throw new Error('当前 WebGL 不支持 32 位索引');
      }
      this.gl = gl1;
      this.isGL2 = false;
      this.indexType = gl1.UNSIGNED_INT;
    }
    const gl = this.gl;
    this.solidProgram = linkProgram(gl, SOLID_VS, SOLID_FS);
    this.flatProgram = linkProgram(gl, FLAT_VS, FLAT_FS);
    this.shellProgram = linkProgram(gl, SHELL_VS, SHELL_FS);
    this.solidLoc = {
      aPosition: gl.getAttribLocation(this.solidProgram, 'aPosition'),
      aNormal: gl.getAttribLocation(this.solidProgram, 'aNormal'),
      aColor: gl.getAttribLocation(this.solidProgram, 'aColor'),
      uMVP: gl.getUniformLocation(this.solidProgram, 'uMVP'),
      uLightDir: gl.getUniformLocation(this.solidProgram, 'uLightDir'),
    };
    this.flatLoc = {
      aPosition: gl.getAttribLocation(this.flatProgram, 'aPosition'),
      uMVP: gl.getUniformLocation(this.flatProgram, 'uMVP'),
      uColor: gl.getUniformLocation(this.flatProgram, 'uColor'),
    };
    this.shellLoc = {
      aPosition: gl.getAttribLocation(this.shellProgram, 'aPosition'),
      aNormal: gl.getAttribLocation(this.shellProgram, 'aNormal'),
      uMVP: gl.getUniformLocation(this.shellProgram, 'uMVP'),
      uColor: gl.getUniformLocation(this.shellProgram, 'uColor'),
      uLightDir: gl.getUniformLocation(this.shellProgram, 'uLightDir'),
    };
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.disable(gl.CULL_FACE);
    this.resize();
  }

  get webgl2(): boolean {
    return this.isGL2;
  }

  /** Match the drawing buffer to the CSS size × DPR (capped at 2). */
  resize(): void {
    const dpr = Math.min(typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1, 2);
    const w = Math.max(1, this.canvas.clientWidth || this.canvas.parentElement?.clientWidth || 1);
    const h = Math.max(1, this.canvas.clientHeight || this.canvas.parentElement?.clientHeight || 1);
    const bw = Math.round(w * dpr);
    const bh = Math.round(h * dpr);
    if (this.canvas.width !== bw || this.canvas.height !== bh) {
      this.canvas.width = bw;
      this.canvas.height = bh;
    }
  }

  setGeometry(g: SurfaceGeometry): void {
    const gl = this.gl;
    if (this.mesh) {
      gl.deleteBuffer(this.mesh.position);
      gl.deleteBuffer(this.mesh.normal);
      gl.deleteBuffer(this.mesh.color);
      gl.deleteBuffer(this.mesh.index);
    }
    const position = gl.createBuffer();
    const normal = gl.createBuffer();
    const color = gl.createBuffer();
    const index = gl.createBuffer();
    if (!position || !normal || !color || !index) throw new Error('WebGL 缓冲区分配失败');
    gl.bindBuffer(gl.ARRAY_BUFFER, position);
    gl.bufferData(gl.ARRAY_BUFFER, g.positions, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, normal);
    gl.bufferData(gl.ARRAY_BUFFER, g.normals, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, color);
    gl.bufferData(gl.ARRAY_BUFFER, g.colors, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, index);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, g.indices, gl.STATIC_DRAW);
    this.mesh = { position, normal, color, index };
    this.indexCount = g.indices.length;
  }

  /** Upload (or clear with null) the independent smooth-draft shell mesh. */
  setShellMesh(mesh: IsoMesh | null, rgb: [number, number, number]): void {
    const gl = this.gl;
    if (this.shell) {
      gl.deleteBuffer(this.shell.position);
      gl.deleteBuffer(this.shell.normal);
      if (this.shell.normalLines) gl.deleteBuffer(this.shell.normalLines);
      this.shell = null;
    }
    this.shellColor = [rgb[0] / 255, rgb[1] / 255, rgb[2] / 255];
    if (!mesh || mesh.triangleCount === 0) return;
    const position = gl.createBuffer();
    const normal = gl.createBuffer();
    if (!position || !normal) throw new Error('WebGL 壳缓冲区分配失败');
    // Use the non-indexed expanded arrays so flat shading stays exact.
    gl.bindBuffer(gl.ARRAY_BUFFER, position);
    gl.bufferData(gl.ARRAY_BUFFER, mesh.renderPositions, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, normal);
    gl.bufferData(gl.ARRAY_BUFFER, mesh.renderNormals, gl.STATIC_DRAW);
    const lineBuf = gl.createBuffer();
    const lines = buildNormalLines(mesh, 0.35);
    if (lineBuf && lines.length > 0) {
      gl.bindBuffer(gl.ARRAY_BUFFER, lineBuf);
      gl.bufferData(gl.ARRAY_BUFFER, lines, gl.STATIC_DRAW);
    }
    this.shell = {
      position,
      normal,
      vertexCount: mesh.renderPositions.length / 3,
      normalLines: lines.length > 0 ? lineBuf : null,
      normalLineCount: lines.length / 3,
    };
  }

  setViewMode(mode: DraftViewMode): void {
    this.viewMode = mode;
  }

  setShowNormals(on: boolean): void {
    this.showNormals = on;
  }

  setOverlay(state: OverlayState | null): void {
    const gl = this.gl;
    for (const ob of this.overlayBuffers) gl.deleteBuffer(ob.buffer);
    this.overlayBuffers = [];
    if (!state) return;
    for (const part of buildOverlayParts(state)) {
      const buffer = gl.createBuffer();
      if (!buffer) continue;
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.bufferData(gl.ARRAY_BUFFER, part.positions, gl.STATIC_DRAW);
      this.overlayBuffers.push({ part, buffer, count: part.positions.length / 3 });
    }
  }

  private disableAttribs(): void {
    const gl = this.gl;
    for (let i = 0; i < 4; i++) gl.disableVertexAttribArray(i);
  }

  private drawVoxel(vp: Float32Array): void {
    const gl = this.gl;
    if (!this.mesh || this.indexCount === 0) return;
    gl.useProgram(this.solidProgram);
    this.disableAttribs();
    gl.uniformMatrix4fv(this.solidLoc.uMVP, false, vp);
    gl.uniform3f(this.solidLoc.uLightDir, 0.45, 0.85, 0.55);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.mesh.position);
    gl.enableVertexAttribArray(this.solidLoc.aPosition);
    gl.vertexAttribPointer(this.solidLoc.aPosition, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.mesh.normal);
    gl.enableVertexAttribArray(this.solidLoc.aNormal);
    gl.vertexAttribPointer(this.solidLoc.aNormal, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.mesh.color);
    gl.enableVertexAttribArray(this.solidLoc.aColor);
    gl.vertexAttribPointer(this.solidLoc.aColor, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.mesh.index);
    gl.drawElements(gl.TRIANGLES, this.indexCount, this.indexType, 0);
  }

  private drawShell(vp: Float32Array): void {
    const gl = this.gl;
    if (!this.shell) return;
    gl.useProgram(this.shellProgram);
    this.disableAttribs();
    gl.uniformMatrix4fv(this.shellLoc.uMVP, false, vp);
    gl.uniform3f(this.shellLoc.uLightDir, 0.45, 0.85, 0.55);
    gl.uniform3f(this.shellLoc.uColor, this.shellColor[0], this.shellColor[1], this.shellColor[2]);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.shell.position);
    gl.enableVertexAttribArray(this.shellLoc.aPosition);
    gl.vertexAttribPointer(this.shellLoc.aPosition, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.shell.normal);
    gl.enableVertexAttribArray(this.shellLoc.aNormal);
    gl.vertexAttribPointer(this.shellLoc.aNormal, 3, gl.FLOAT, false, 0, 0);
    gl.drawArrays(gl.TRIANGLES, 0, this.shell.vertexCount);

    if (this.showNormals && this.shell.normalLines) {
      gl.useProgram(this.flatProgram);
      this.disableAttribs();
      gl.uniformMatrix4fv(this.flatLoc.uMVP, false, vp);
      gl.uniform4f(this.flatLoc.uColor, 1, 0.9, 0.35, 1);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.shell.normalLines);
      gl.enableVertexAttribArray(this.flatLoc.aPosition);
      gl.vertexAttribPointer(this.flatLoc.aPosition, 3, gl.FLOAT, false, 0, 0);
      gl.drawArrays(gl.LINES, 0, this.shell.normalLineCount);
    }
  }

  private drawOverlays(vp: Float32Array): void {
    const gl = this.gl;
    if (this.overlayBuffers.length === 0) return;
    gl.useProgram(this.flatProgram);
    this.disableAttribs();
    gl.uniformMatrix4fv(this.flatLoc.uMVP, false, vp);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    for (const ob of this.overlayBuffers) {
      const [r, g, b, a] = ob.part.color;
      gl.uniform4f(this.flatLoc.uColor, r, g, b, a);
      gl.bindBuffer(gl.ARRAY_BUFFER, ob.buffer);
      gl.enableVertexAttribArray(this.flatLoc.aPosition);
      gl.vertexAttribPointer(this.flatLoc.aPosition, 3, gl.FLOAT, false, 0, 0);
      if (ob.part.mode === 'lines') {
        gl.drawArrays(gl.LINES, 0, ob.count);
      } else {
        gl.drawArrays(gl.TRIANGLES, 0, ob.count);
      }
    }
    gl.disable(gl.BLEND);
  }

  render(cam: OrbitCamera): void {
    const gl = this.gl;
    this.resize();
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(0.043, 0.055, 0.086, 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.SCISSOR_TEST);

    const W = this.canvas.width;
    const H = this.canvas.height;
    // Split only makes sense when a shell exists; otherwise draw the voxels
    // full-width so the viewport never shows an empty second pane.
    const split = this.viewMode === 'split' && this.shell !== null;
    const halfW = split ? Math.floor(W / 2) : W;

    if (this.viewMode === 'voxel' || split || !this.shell) {
      if (split) {
        gl.viewport(0, 0, halfW, H);
        gl.scissor(0, 0, halfW, H);
      } else {
        gl.viewport(0, 0, W, H);
        gl.scissor(0, 0, W, H);
      }
      const vp = cameraViewProj(cam, (split ? halfW : W) / Math.max(1, H));
      this.drawVoxel(vp);
      this.drawOverlays(vp);
    }
    if ((this.viewMode === 'smooth' || split) && this.shell) {
      const x0 = split ? halfW : 0;
      const width = split ? W - halfW : W;
      gl.viewport(x0, 0, width, H);
      gl.scissor(x0, 0, width, H);
      const vp = cameraViewProj(cam, width / Math.max(1, H));
      this.drawShell(vp);
      this.drawOverlays(vp);
    }
    gl.disable(gl.SCISSOR_TEST);
  }

  dispose(): void {
    const gl = this.gl;
    if (this.mesh) {
      gl.deleteBuffer(this.mesh.position);
      gl.deleteBuffer(this.mesh.normal);
      gl.deleteBuffer(this.mesh.color);
      gl.deleteBuffer(this.mesh.index);
      this.mesh = null;
    }
    if (this.shell) {
      gl.deleteBuffer(this.shell.position);
      gl.deleteBuffer(this.shell.normal);
      if (this.shell.normalLines) gl.deleteBuffer(this.shell.normalLines);
      this.shell = null;
    }
    for (const ob of this.overlayBuffers) gl.deleteBuffer(ob.buffer);
    this.overlayBuffers = [];
    gl.deleteProgram(this.solidProgram);
    gl.deleteProgram(this.flatProgram);
    gl.deleteProgram(this.shellProgram);
    // NB: do not lose the context here — React StrictMode remounts effects in
    // development and getContext() would return the same (now lost) context.
  }
}

/**
 * Debug normal sticks: for each triangle, centroid -> centroid + length*n.
 * Normals are flat (one triple per vertex) so the first vertex's normal is the
 * face normal. Sampling every triangle is bounded by mesh size; the UI only
 * enables this on demand.
 */
function buildNormalLines(mesh: IsoMesh, length: number): Float32Array {
  const out: number[] = [];
  const p = mesh.positions;
  const n = mesh.triangleNormals;
  const idx = mesh.indices;
  // Cap the stick count so a very large mesh stays readable/perf-safe.
  const maxSticks = 4000;
  const stride = Math.max(1, Math.floor(idx.length / 3 / maxSticks));
  let tri = 0;
  for (let t = 0; t < idx.length; t += 3, tri++) {
    if (tri % stride !== 0) continue;
    const a = idx[t], b = idx[t + 1], c = idx[t + 2];
    const cx = (p[a * 3] + p[b * 3] + p[c * 3]) / 3;
    const cy = (p[a * 3 + 1] + p[b * 3 + 1] + p[c * 3 + 1]) / 3;
    const cz = (p[a * 3 + 2] + p[b * 3 + 2] + p[c * 3 + 2]) / 3;
    const nx = n[tri * 3], ny = n[tri * 3 + 1], nz = n[tri * 3 + 2];
    out.push(cx, cy, cz, cx + nx * length, cy + ny * length, cz + nz * length);
  }
  return new Float32Array(out);
}
