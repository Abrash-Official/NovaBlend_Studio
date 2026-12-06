/**
 * GPU preview for colour grading.
 *
 * One canvas per graded clip, styled exactly like the clip's <video> element
 * (position, transform, opacity, blend, clip-path) by PreviewPlayer. Each frame
 * the video is uploaded as a texture and drawn through:
 *   sharpen → clarity → baked 3D LUT → particles → vignette → mask blend
 * which is the same order the FFmpeg export uses.
 */

import {
  bakeGradeLut,
  ColorGrade,
  gradeLutKey,
  LUT_SIZE,
  MASK_SHAPE_CODE,
  maskFeatherWidth,
  spatialParams,
} from "./colorGrade";

const VS = `#version 300 es
in vec2 aPos;
out vec2 vUv;
void main() {
  vUv = aPos * 0.5 + 0.5;
  gl_Position = vec4(aPos, 0.0, 1.0);
}`;

const FS = `#version 300 es
precision highp float;
precision highp sampler3D;
in vec2 vUv;
out vec4 outColor;

uniform sampler2D uSrc;
uniform sampler3D uLut;
uniform int uUseLut;
uniform float uLutSize;
uniform vec2 uTexSize;
uniform float uSharpen;
uniform float uClarity;
uniform float uGrain;
uniform float uVignette;
uniform float uSeed;
uniform int uMaskShape;
uniform vec4 uMask;      // cx, cy, w, h
uniform vec3 uMaskP;     // rotation (rad), feather width, invert

const vec3 Y601 = vec3(0.299, 0.587, 0.114);

vec3 src(vec2 uv) { return texture(uSrc, uv).rgb; }

float hash(vec2 p) {
  p = fract(p * vec2(443.897, 441.423));
  p += dot(p, p.yx + 19.19);
  return fract((p.x + p.y) * p.x);
}

float maskWeight(vec2 img) {
  if (uMaskShape == 0) return 1.0;
  float a = uTexSize.x / uTexSize.y;
  vec2 p = vec2((img.x - uMask.x) * a, img.y - uMask.y);
  float cs = cos(uMaskP.x);
  float sn = sin(uMaskP.x);
  vec2 q = vec2(p.x * cs + p.y * sn, -p.x * sn + p.y * cs);
  vec2 r = vec2(uMask.z * a * 0.5, uMask.w * 0.5);
  float fw = max(uMaskP.y, 0.0015);
  float d;
  if (uMaskShape == 1) {
    d = q.y;
  } else if (uMaskShape == 2) {
    d = abs(q.y) - r.y;
  } else if (uMaskShape == 3) {
    d = (length(q / max(r, vec2(1e-4))) - 1.0) * min(r.x, r.y);
  } else {
    vec2 e = abs(q) - r;
    d = length(max(e, 0.0)) + min(max(e.x, e.y), 0.0);
  }
  float t = clamp((d + fw) / (2.0 * fw), 0.0, 1.0);
  float m = 1.0 - t * t * (3.0 - 2.0 * t);
  return uMaskP.z > 0.5 ? 1.0 - m : m;
}

void main() {
  vec2 uv = vUv;
  vec2 texel = 1.0 / uTexSize;
  vec3 orig = src(uv);
  vec3 c = orig;

  // Sharpen: 5x5 luma unsharp (FFmpeg unsharp=5:5:a)
  if (uSharpen > 0.0) {
    float sum = 0.0;
    for (int y = -2; y <= 2; y++) {
      for (int x = -2; x <= 2; x++) {
        sum += dot(src(uv + vec2(float(x), float(y)) * texel), Y601);
      }
    }
    float yv = dot(c, Y601);
    c += (yv - sum / 25.0) * uSharpen;
  }

  // Clarity: wide (~13px) luma unsharp
  if (uClarity > 0.0) {
    float sum = 0.0;
    for (int y = -3; y <= 3; y++) {
      for (int x = -3; x <= 3; x++) {
        sum += dot(src(uv + (vec2(float(x), float(y)) * 2.0 + 0.5) * texel), Y601);
      }
    }
    float yv = dot(c, Y601);
    c += (yv - sum / 49.0) * uClarity;
  }

  c = clamp(c, 0.0, 1.0);

  if (uUseLut == 1) {
    float s = (uLutSize - 1.0) / uLutSize;
    c = texture(uLut, c * s + 0.5 / uLutSize).rgb;
  }

  // Particles: per-pixel uniform luma noise (FFmpeg noise=c0f=t+u)
  if (uGrain > 0.0) {
    float n = hash(floor(uv * uTexSize) + uSeed);
    c += (n * 2.0 - 1.0) * uGrain;
  }

  // Vignette: FFmpeg vignette factor cos(angle * d)^4
  if (uVignette != 0.0) {
    vec2 img = vec2(uv.x, 1.0 - uv.y);
    float d = length((img - 0.5) * uTexSize) / length(uTexSize * 0.5);
    float k = cos(abs(uVignette) * min(d, 1.0));
    float f = k * k * k * k;
    c = uVignette > 0.0 ? c * f : 1.0 - (1.0 - c) * f;
  }

  c = clamp(c, 0.0, 1.0);
  float m = maskWeight(vec2(uv.x, 1.0 - uv.y));
  // Keep the source transparency (PNG / WebP stickers): alpha 1.0 here
  // turned every transparent pixel of a graded image into black.
  outColor = vec4(mix(orig, c, m), texture(uSrc, uv).a);
}`;

const MAX_SIDE = 2560;
/** Coarse LUT used only while a slider is moving. */
const DRAG_LUT_SIZE = 17;

type Uniforms = Record<string, WebGLUniformLocation | null>;

export class GradeRenderer {
  readonly canvas: HTMLCanvasElement;
  private gl: WebGL2RenderingContext;
  private prog: WebGLProgram;
  private u: Uniforms = {};
  private srcTex: WebGLTexture;
  private lutTex: WebGLTexture;
  private lutKey = "";
  private hasLut = false;
  private lutSize = LUT_SIZE;
  private lutChangedAt = 0;
  private lastParams = "";
  private lastTime = -1;
  private dirtyUntil = 0;
  private lost = false;
  /** At least one frame has been drawn (canvas content is valid). */
  hasFrame = false;
  lastUsed = performance.now();

  constructor() {
    const canvas = document.createElement("canvas");
    const gl = canvas.getContext("webgl2", {
      alpha: true,
      antialias: false,
      depth: false,
      stencil: false,
      premultipliedAlpha: false,
      preserveDrawingBuffer: true,
      powerPreference: "high-performance",
    });
    if (!gl) throw new Error("WebGL2 is not available");
    this.canvas = canvas;
    this.gl = gl;
    canvas.addEventListener("webglcontextlost", (e) => {
      e.preventDefault();
      this.lost = true;
      this.hasFrame = false;
    });

    const prog = gl.createProgram();
    if (!prog) throw new Error("createProgram failed");
    for (const [type, code] of [
      [gl.VERTEX_SHADER, VS],
      [gl.FRAGMENT_SHADER, FS],
    ] as const) {
      const sh = gl.createShader(type);
      if (!sh) throw new Error("createShader failed");
      gl.shaderSource(sh, code);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
        throw new Error(`Shader compile failed: ${gl.getShaderInfoLog(sh)}`);
      }
      gl.attachShader(prog, sh);
    }
    gl.bindAttribLocation(prog, 0, "aPos");
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      throw new Error(`Program link failed: ${gl.getProgramInfoLog(prog)}`);
    }
    this.prog = prog;
    gl.useProgram(prog);
    for (const name of [
      "uSrc",
      "uLut",
      "uUseLut",
      "uLutSize",
      "uTexSize",
      "uSharpen",
      "uClarity",
      "uGrain",
      "uVignette",
      "uSeed",
      "uMaskShape",
      "uMask",
      "uMaskP",
    ]) {
      this.u[name] = gl.getUniformLocation(prog, name);
    }

    // Full-screen triangle
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    const srcTex = gl.createTexture();
    const lutTex = gl.createTexture();
    if (!srcTex || !lutTex) throw new Error("createTexture failed");
    this.srcTex = srcTex;
    this.lutTex = lutTex;

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, srcTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_3D, lutTex);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);

    gl.uniform1i(this.u.uSrc, 0);
    gl.uniform1i(this.u.uLut, 1);
  }

  /** Force redraws for a short while (after seeks / new data). */
  markDirty(ms = 350) {
    this.dirtyUntil = Math.max(this.dirtyUntil, performance.now() + ms);
  }

  get isLost() {
    return this.lost;
  }

  /**
   * Re-bake the LUT when the grade changed. While a slider is being dragged
   * (changes < 200 ms apart) a coarse 17³ LUT keeps the preview responsive;
   * the full 33³ LUT is baked once the value settles. Returns true if the
   * texture changed.
   */
  private uploadLut(grade: ColorGrade, now: number): boolean {
    const key = gradeLutKey(grade);
    let size: number;
    if (key !== this.lutKey) {
      size = now - this.lutChangedAt < 200 ? DRAG_LUT_SIZE : LUT_SIZE;
      this.lutChangedAt = now;
      this.lutKey = key;
    } else if (this.hasLut && this.lutSize !== LUT_SIZE && now - this.lutChangedAt > 180) {
      size = LUT_SIZE;
    } else {
      return false;
    }
    const data = bakeGradeLut(grade, size);
    this.hasLut = !!data;
    this.lutSize = size;
    if (!data) return true;
    const n = size;
    const rgba = new Float32Array(n * n * n * 4);
    for (let i = 0, j = 0; i < data.length; i += 3, j += 4) {
      rgba[j] = data[i];
      rgba[j + 1] = data[i + 1];
      rgba[j + 2] = data[i + 2];
      rgba[j + 3] = 1;
    }
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_3D, this.lutTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA16F, n, n, n, 0, gl.RGBA, gl.FLOAT, rgba);
    return true;
  }

  /**
   * Draw the current video frame graded. Returns true when the canvas holds a
   * valid image (possibly the previous frame while the video is seeking).
   */
  render(video: HTMLVideoElement, grade: ColorGrade, playing: boolean): boolean {
    if (this.lost) return false;
    this.lastUsed = performance.now();
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (!vw || !vh || video.readyState < 2) return this.hasFrame;

    const scale = Math.min(1, MAX_SIDE / Math.max(vw, vh));
    const cw = Math.max(1, Math.round(vw * scale));
    const ch = Math.max(1, Math.round(vh * scale));
    let resized = false;
    if (this.canvas.width !== cw || this.canvas.height !== ch) {
      this.canvas.width = cw;
      this.canvas.height = ch;
      resized = true;
    }

    const sp = spatialParams(grade);
    const params = `${sp.sharpen},${sp.clarity},${sp.grain},${sp.vignette}|${JSON.stringify(grade.mask)}`;
    const t = video.currentTime;
    const now = performance.now();
    const gl = this.gl;
    gl.useProgram(this.prog);
    const lutChanged = this.uploadLut(grade, now);
    const needDraw =
      lutChanged ||
      playing ||
      resized ||
      !this.hasFrame ||
      params !== this.lastParams ||
      t !== this.lastTime ||
      now < this.dirtyUntil;
    if (!needDraw) return true;
    this.lastParams = params;
    this.lastTime = t;

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.srcTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    try {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
    } catch {
      return this.hasFrame;
    }

    const m = grade.mask;
    gl.uniform1i(this.u.uUseLut, this.hasLut ? 1 : 0);
    gl.uniform1f(this.u.uLutSize, this.lutSize);
    gl.uniform2f(this.u.uTexSize, vw, vh);
    gl.uniform1f(this.u.uSharpen, sp.sharpen);
    gl.uniform1f(this.u.uClarity, sp.clarity);
    gl.uniform1f(this.u.uGrain, sp.grain / 255);
    gl.uniform1f(this.u.uVignette, sp.vignette);
    gl.uniform1f(this.u.uSeed, playing ? (t * 97.13) % 1000 : 0);
    gl.uniform1i(this.u.uMaskShape, MASK_SHAPE_CODE[m.shape] ?? 0);
    gl.uniform4f(this.u.uMask, m.x, m.y, m.w, m.h);
    gl.uniform3f(this.u.uMaskP, (m.rotation * Math.PI) / 180, maskFeatherWidth(m.feather), m.invert ? 1 : 0);

    gl.viewport(0, 0, cw, ch);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    this.hasFrame = true;
    return true;
  }

  dispose() {
    try {
      this.gl.getExtension("WEBGL_lose_context")?.loseContext();
    } catch {
      /* ignore */
    }
    this.canvas.remove();
  }
}
