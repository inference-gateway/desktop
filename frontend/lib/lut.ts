export type Rgb = [number, number, number];

/** A parsed 3D LUT: `size` entries per axis in `.cube` order (red fastest,
 * then green, then blue), and the input range `min`..`max` they cover. */
export type Lut = { size: number; data: Float32Array; min: Rgb; max: Rgb };

const MIN_LUT_SIZE = 2;
const MAX_LUT_SIZE = 256;
const KEYWORD = /^[A-Z][A-Z0-9_]*$/;

function rgb(parts: string[]): Rgb {
  const v = parts.map(Number);
  if (v.length !== 3 || !v.every(Number.isFinite)) throw new Error(`not an RGB triple: ${parts.join(" ")}`);
  return [v[0], v[1], v[2]];
}

/** Parse a 3D `.cube` LUT: LUT_3D_SIZE, the optional DOMAIN_MIN/DOMAIN_MAX (or
 * LUT_3D_INPUT_RANGE) and one RGB triple per line, skipping `#` comments and
 * keywords it does not use. A 1D or malformed file throws the reason the
 * timeline view shows. */
export function parseCube(text: string): Lut {
  let size = 0;
  let min: Rgb = [0, 0, 0];
  let max: Rgb = [1, 1, 1];
  const values: number[] = [];
  for (const line of text.split(/\r?\n|\r/)) {
    const [word, ...rest] = line.replace(/#.*/, "").trim().split(/\s+/);
    if (!word) continue;
    if (word === "LUT_1D_SIZE") throw new Error("1D LUTs are not supported, use a 3D .cube");
    if (word === "LUT_3D_SIZE") size = Number(rest[0]);
    else if (word === "DOMAIN_MIN") min = rgb(rest);
    else if (word === "DOMAIN_MAX") max = rgb(rest);
    else if (word === "LUT_3D_INPUT_RANGE") {
      const [lo, hi] = rest.map(Number);
      min = [lo, lo, lo];
      max = [hi, hi, hi];
    } else if (!KEYWORD.test(word)) values.push(...rgb([word, ...rest]));
  }
  if (!Number.isInteger(size) || size < MIN_LUT_SIZE || size > MAX_LUT_SIZE) {
    throw new Error(size ? `LUT_3D_SIZE ${size} is outside ${MIN_LUT_SIZE}-${MAX_LUT_SIZE}` : "no LUT_3D_SIZE line");
  }
  if (values.length !== size ** 3 * 3) {
    throw new Error(`LUT_3D_SIZE ${size} needs ${size ** 3} entries, found ${values.length / 3}`);
  }
  if (!min.every((m, i) => Number.isFinite(m) && m < max[i])) throw new Error("DOMAIN_MIN must be below DOMAIN_MAX");
  return { size, data: Float32Array.from(values), min, max };
}

type Loaded = { ready: Promise<void>; lut?: Lut; error?: string };
const loaded = new Map<string, Loaded>();

/** Fetch and parse the `.cube` behind `url` once: later calls share the first
 * load, and `cachedLut` / `lutError` read its outcome without waiting.
 * shortcut: a .cube rewritten in place keeps its first parse until the app
 * restarts, key the cache by the file's size or mtime if that bites. */
export function loadLut(url: string): Promise<void> {
  const hit = loaded.get(url);
  if (hit) return hit.ready;
  const entry: Loaded = { ready: Promise.resolve() };
  entry.ready = fetch(url)
    .then((r) => (r.ok ? r.text() : Promise.reject(new Error(`cannot read it (HTTP ${r.status})`))))
    .then((text) => {
      entry.lut = parseCube(text);
    })
    .catch((e: unknown) => {
      entry.error = e instanceof Error ? e.message : String(e);
    });
  loaded.set(url, entry);
  return entry.ready;
}

export const cachedLut = (url: string): Lut | null => loaded.get(url)?.lut ?? null;
export const lutError = (url: string): string | undefined => loaded.get(url)?.error;

const VERTEX = `#version 300 es
out vec2 uv;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  uv = vec2(p.x, 1.0 - p.y);
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const FRAGMENT = `#version 300 es
precision highp float;
precision highp sampler3D;
uniform sampler2D frame;
uniform sampler3D lut;
uniform float size;
uniform vec3 domainMin;
uniform vec3 domainMax;
uniform float intensity;
in vec2 uv;
out vec4 color;
void main() {
  vec4 src = texture(frame, uv);
  vec3 at = clamp((src.rgb - domainMin) / (domainMax - domainMin), 0.0, 1.0);
  vec3 graded = texture(lut, at * ((size - 1.0) / size) + 0.5 / size).rgb;
  color = vec4(mix(src.rgb, graded, intensity), src.a);
}`;

/** The one WebGL2 context the LUT pass draws in, its program's uniforms, the
 * texture each frame is uploaded to and each LUT's 3D texture. */
type Gpu = {
  gl: WebGL2RenderingContext;
  canvas: HTMLCanvasElement;
  frame: WebGLTexture;
  uniforms: Record<"size" | "domainMin" | "domainMax" | "intensity", WebGLUniformLocation | null>;
  textures: WeakMap<Lut, WebGLTexture>;
};
let gpu: Gpu | null | undefined;

function compile(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  return gl.getShaderParameter(shader, gl.COMPILE_STATUS) ? shader : null;
}

function filterLinearClamped(gl: WebGL2RenderingContext, target: number): void {
  gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(target, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(target, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(target, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(target, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
}

function setup(): Gpu | null {
  const canvas = document.createElement("canvas");
  const gl = canvas.getContext("webgl2", { premultipliedAlpha: false, preserveDrawingBuffer: true, antialias: false });
  if (!gl) return null;
  const program = gl.createProgram();
  const vertex = compile(gl, gl.VERTEX_SHADER, VERTEX);
  const fragment = compile(gl, gl.FRAGMENT_SHADER, FRAGMENT);
  const frame = gl.createTexture();
  if (!program || !vertex || !fragment || !frame) return null;
  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
  gl.useProgram(program);
  gl.uniform1i(gl.getUniformLocation(program, "frame"), 0);
  gl.uniform1i(gl.getUniformLocation(program, "lut"), 1);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, frame);
  filterLinearClamped(gl, gl.TEXTURE_2D);
  const at = (name: string) => gl.getUniformLocation(program, name);
  return {
    gl,
    canvas,
    frame,
    uniforms: { size: at("size"), domainMin: at("domainMin"), domainMax: at("domainMax"), intensity: at("intensity") },
    textures: new WeakMap(),
  };
}

/** The LUT pass's context, made on first use, or null when the webview gives
 * no WebGL2. A lost context is dropped so the next call makes a fresh one. */
function liveGpu(): Gpu | null {
  if (gpu?.gl.isContextLost()) gpu = undefined;
  if (gpu === undefined) gpu = setup();
  return gpu;
}

/** Whether this webview can run the LUT pass. Without WebGL2 a LUT is skipped
 * in the preview and the export alike, and the timeline view says so. */
export const lutSupported = (): boolean => liveGpu() !== null;

function lutTexture(g: Gpu, lut: Lut): WebGLTexture | null {
  const hit = g.textures.get(lut);
  if (hit) return hit;
  const { gl } = g;
  const texture = gl.createTexture();
  if (!texture) return null;
  gl.activeTexture(gl.TEXTURE1);
  gl.bindTexture(gl.TEXTURE_3D, texture);
  filterLinearClamped(gl, gl.TEXTURE_3D);
  gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGB16F, lut.size, lut.size, lut.size, 0, gl.RGB, gl.FLOAT, lut.data);
  g.textures.set(lut, texture);
  return texture;
}

/** Run the picture on a 2D `canvas` through `lut` on the GPU, mixed with the
 * original by `intensity`, and write the result back into it. The hardware's
 * trilinear filtering does the lookup. The pass's own canvas only grows, so
 * passes of different sizes in one frame never reallocate it. False without
 * WebGL2, and the picture is left as it was. */
export function applyLut(canvas: HTMLCanvasElement, lut: Lut, intensity: number): boolean {
  const g = liveGpu();
  const texture = g && lutTexture(g, lut);
  const out = canvas.getContext("2d");
  if (!g || !texture || !out) return false;
  const { gl, uniforms } = g;
  const { width: w, height: h } = canvas;
  if (g.canvas.width < w || g.canvas.height < h) {
    g.canvas.width = Math.max(g.canvas.width, w);
    g.canvas.height = Math.max(g.canvas.height, h);
  }
  gl.viewport(0, g.canvas.height - h, w, h);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, g.frame);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
  gl.activeTexture(gl.TEXTURE1);
  gl.bindTexture(gl.TEXTURE_3D, texture);
  gl.uniform1f(uniforms.size, lut.size);
  gl.uniform3fv(uniforms.domainMin, lut.min);
  gl.uniform3fv(uniforms.domainMax, lut.max);
  gl.uniform1f(uniforms.intensity, intensity);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  out.save();
  out.filter = "none";
  out.globalCompositeOperation = "copy";
  out.drawImage(g.canvas, 0, 0, w, h, 0, 0, w, h);
  out.restore();
  return true;
}
