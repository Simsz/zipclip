import type {
  BaseTransform,
  OverlayShape,
  TransitionType,
  VideoOverlayConfig,
} from "../types/project";

const QUAD_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec2 aPos;
layout(location = 1) in vec2 aUv;

uniform vec2 uCenter;
uniform vec2 uHalfSize;
uniform float uAngle;
uniform float uAspect;
uniform vec4 uCrop;

out vec2 vUv;
out vec2 vLocalUv;

void main() {
  vec2 p = aPos * uHalfSize;
  p.x *= uAspect;
  float c = cos(uAngle);
  float s = sin(uAngle);
  vec2 rot = vec2(p.x * c - p.y * s, p.x * s + p.y * c);
  rot.x /= uAspect;

  vec2 ndc = (uCenter + rot) * 2.0 - 1.0;
  ndc.y = -ndc.y;
  gl_Position = vec4(ndc, 0.0, 1.0);

  vLocalUv = aUv;
  vUv = uCrop.xy + aUv * uCrop.zw;
}`;

const LAYER_FS = `#version 300 es
precision highp float;
in vec2 vUv;
in vec2 vLocalUv;

uniform sampler2D uTex;
uniform float uOpacity;
uniform float uBorderNormX;
uniform float uBorderNormY;
uniform vec3 uBorderColor;
uniform int uShape; // 0=rect, 1=circle, 2=triangle, 3=star
uniform float uShapeAngle;
uniform float uFeather;

out vec4 fragColor;

float sdSeg(vec2 p, vec2 a, vec2 b) {
  vec2 pa = p - a;
  vec2 ba = b - a;
  float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-6), 0.0, 1.0);
  return length(pa - ba * h);
}

float sdTriangleUpright(vec2 p) {
  // Note: vLocalUv.y=0 is bottom in WebGL quad, vLocalUv.y=1 is top -> flip Y to match screen space
  vec2 v0 = vec2(0.0, -0.98);
  vec2 v1 = vec2(0.98, 0.96);
  vec2 v2 = vec2(-0.98, 0.96);
  float d = min(min(sdSeg(p, v0, v1), sdSeg(p, v1, v2)), sdSeg(p, v2, v0));
  float c0 = (v1.x - v0.x) * (p.y - v0.y) - (v1.y - v0.y) * (p.x - v0.x);
  float c1 = (v2.x - v1.x) * (p.y - v1.y) - (v2.y - v1.y) * (p.x - v1.x);
  float c2 = (v0.x - v2.x) * (p.y - v2.y) - (v0.y - v2.y) * (p.x - v2.x);
  bool inside = (c0 >= 0.0 && c1 >= 0.0 && c2 >= 0.0) || (c0 <= 0.0 && c1 <= 0.0 && c2 <= 0.0);
  return inside ? -d : d;
}

float sdStar5(vec2 p) {
  float rOut = 0.98;
  float rf = 0.42;
  vec2 pts[10];
  for (int i = 0; i < 10; i++) {
    float ang = -1.57079632679 + float(i) * 0.62831853071;
    float rad = (i % 2 == 0) ? rOut : rOut * rf;
    pts[i] = vec2(rad * cos(ang), rad * sin(ang));
  }
  float d2 = 1e9;
  float s = 1.0;
  int j = 9;
  for (int i = 0; i < 10; i++) {
    vec2 a = pts[i];
    vec2 b = pts[j];
    vec2 e = b - a;
    vec2 w = p - a;
    float t = clamp(dot(w, e) / max(dot(e, e), 1e-6), 0.0, 1.0);
    vec2 q = w - e * t;
    d2 = min(d2, dot(q, q));
    bool c1 = p.y >= a.y;
    bool c2 = p.y < b.y;
    bool c3 = e.x * w.y > e.y * w.x;
    if ((c1 && c2 && c3) || (!c1 && !c2 && !c3)) {
      s = -s;
    }
    j = i;
  }
  return s * sqrt(d2);
}

void main() {
  if (vUv.x < 0.0 || vUv.x > 1.0 || vUv.y < 0.0 || vUv.y > 1.0) {
    discard;
  }
  vec4 col = texture(uTex, vUv);

  // Convert local UV to screen-oriented [-1, 1] (y=-1 top, y=+1 bottom)
  vec2 p = vec2(vLocalUv.x * 2.0 - 1.0, (1.0 - vLocalUv.y) * 2.0 - 1.0);

  if (uShape == 0 && uFeather <= 0.001 && abs(uShapeAngle) <= 0.001) {
    if (uBorderNormX > 0.0 || uBorderNormY > 0.0) {
      bool onEdge = vLocalUv.x < uBorderNormX || vLocalUv.x > (1.0 - uBorderNormX)
                 || vLocalUv.y < uBorderNormY || vLocalUv.y > (1.0 - uBorderNormY);
      if (onEdge) {
        fragColor = vec4(uBorderColor, uOpacity);
        return;
      }
    }
    fragColor = vec4(col.rgb, col.a * uOpacity);
    return;
  }

  float sc = cos(uShapeAngle);
  float ss = sin(uShapeAngle);
  vec2 sp = vec2(p.x * sc + p.y * ss, -p.x * ss + p.y * sc);

  float sd;
  if (uShape == 1) {
    sd = length(sp) - 1.0;
  } else if (uShape == 2) {
    sd = sdTriangleUpright(sp);
  } else if (uShape == 3) {
    sd = sdStar5(sp);
  } else {
    sd = max(abs(sp.x), abs(sp.y)) - 1.0;
  }

  float f = clamp(uFeather, 0.0, 0.35);
  float mask = (f > 0.001)
    ? (1.0 - smoothstep(-f * 2.0, 0.0, sd))
    : (1.0 - smoothstep(-0.014, 0.004, sd));

  if (mask <= 0.002) {
    discard;
  }

  vec3 rgb = col.rgb;
  float bNorm = max(uBorderNormX, uBorderNormY) * 2.0;
  if (bNorm > 0.001) {
    float borderMix = smoothstep(-bNorm - 0.01, -bNorm + 0.005, sd);
    rgb = mix(rgb, uBorderColor, clamp(borderMix, 0.0, 1.0));
  }

  fragColor = vec4(rgb, col.a * uOpacity * mask);
}`;

const FULL_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec2 aPos;
layout(location = 1) in vec2 aUv;
out vec2 vUv;
void main() {
  gl_Position = vec4(aPos, 0.0, 1.0);
  vUv = aUv;
}`;

const TRANSITION_FS = `#version 300 es
precision highp float;
in vec2 vUv;

uniform sampler2D uOutgoing;
uniform sampler2D uIncoming;
uniform int uType; // 1=fade_black, 2=crossfade, 3=checkerboard, 4=glitch, 5=whip_zoom, 6=wipe
uniform float uProgress;

out vec4 fragColor;

float tileHash(uint tx, uint ty) {
  uint n = tx * 374761393u + ty * 668265263u;
  uint m = (n ^ (n >> 13u)) * 1274126177u;
  uint h = m ^ (m >> 16u);
  return float(h) / 4294967295.0;
}

void main() {
  vec4 outCol = texture(uOutgoing, vUv);
  vec4 inCol = texture(uIncoming, vUv);
  float p = clamp(uProgress, 0.0, 1.0);

  if (uType == 1) {
    if (p < 0.5) {
      fragColor = mix(outCol, vec4(0.0, 0.0, 0.0, 1.0), p * 2.0);
    } else {
      fragColor = mix(vec4(0.0, 0.0, 0.0, 1.0), inCol, (p - 0.5) * 2.0);
    }
  } else if (uType == 2) {
    fragColor = mix(outCol, inCol, p);
  } else if (uType == 3) {
    uint tx = uint(clamp(floor(vUv.x * 24.0), 0.0, 23.0));
    uint ty = uint(clamp(floor((1.0 - vUv.y) * 14.0), 0.0, 13.0));
    float th = tileHash(tx, ty) * 0.85 + 0.05;
    fragColor = (p >= th) ? inCol : outCol;
  } else if (uType == 4) {
    float wave = sin(vUv.y * 42.0 + p * 30.0) * 0.02 * sin(p * 3.14159);
    vec2 uvA = vec2(clamp(vUv.x + wave, 0.0, 1.0), vUv.y);
    vec2 uvB = vec2(clamp(vUv.x - wave, 0.0, 1.0), vUv.y);
    float r = mix(texture(uOutgoing, uvA + vec2(0.012, 0.0)).r, texture(uIncoming, uvB - vec2(0.012, 0.0)).r, p);
    float g = mix(texture(uOutgoing, uvA).g, texture(uIncoming, uvB).g, p);
    float b = mix(texture(uOutgoing, uvA - vec2(0.012, 0.0)).b, texture(uIncoming, uvB + vec2(0.012, 0.0)).b, p);
    fragColor = vec4(r, g, b, 1.0);
  } else if (uType == 5) {
    float zOut = 1.0 + p * 0.35;
    float zIn = 1.35 - p * 0.35;
    vec2 cOut = (vUv - 0.5) / zOut + 0.5;
    vec2 cIn = (vUv - 0.5) / zIn + 0.5;
    fragColor = mix(texture(uOutgoing, clamp(cOut, 0.0, 1.0)), texture(uIncoming, clamp(cIn, 0.0, 1.0)), smoothstep(0.15, 0.85, p));
  } else if (uType == 6) {
    float edge = smoothstep(p - 0.06, p + 0.06, vUv.x);
    fragColor = mix(inCol, outCol, edge);
  } else {
    fragColor = inCol;
  }
}`;

function compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const s = gl.createShader(type)!;
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    throw new Error(gl.getShaderInfoLog(s) || "Shader compile error");
  }
  return s;
}

function linkProgram(gl: WebGL2RenderingContext, vsSrc: string, fsSrc: string): WebGLProgram {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
  const prog = gl.createProgram()!;
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    throw new Error(gl.getProgramInfoLog(prog) || "Program link error");
  }
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  return prog;
}

function hexToRgb(hex: string): [number, number, number] {
  const c = hex.replace("#", "").trim();
  if (c.length === 6) {
    const n = parseInt(c, 16);
    if (!Number.isNaN(n)) {
      return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
    }
  }
  return [1, 1, 1];
}

const SHAPE_INT: Record<OverlayShape, number> = {
  rect: 0,
  circle: 1,
  triangle: 2,
  star: 3,
};

export class WebGLCompositor {
  private gl: WebGL2RenderingContext;
  private layerProg: WebGLProgram;
  private transProg: WebGLProgram;
  private quadVao: WebGLVertexArrayObject;
  private fullVao: WebGLVertexArrayObject;
  private videoTex: WebGLTexture;
  private outgoingTex: WebGLTexture;
  private incomingTex: WebGLTexture;
  private outgoingFbo: WebGLFramebuffer;
  private incomingFbo: WebGLFramebuffer;
  private fboW = 0;
  private fboH = 0;
  private hasVideoFrame = false;
  private lastUploadedTime = -1;
  private lastUploadedSrc = "";

  constructor(canvas: HTMLCanvasElement) {
    const gl = canvas.getContext("webgl2", {
      alpha: false,
      antialias: true,
      premultipliedAlpha: false,
      preserveDrawingBuffer: false,
    });
    if (!gl) {
      throw new Error("WebGL2 is required for ZippyClip preview");
    }
    this.gl = gl;

    this.layerProg = linkProgram(gl, QUAD_VS, LAYER_FS);
    this.transProg = linkProgram(gl, FULL_VS, TRANSITION_FS);

    this.quadVao = this.createQuadVao(
      new Float32Array([
        -1, -1, 0, 0,
         1, -1, 1, 0,
        -1,  1, 0, 1,
         1,  1, 1, 1,
      ])
    );

    this.fullVao = this.createQuadVao(
      new Float32Array([
        -1, -1, 0, 0,
         1, -1, 1, 0,
        -1,  1, 0, 1,
         1,  1, 1, 1,
      ])
    );

    this.videoTex = this.createTexture(gl.LINEAR);
    this.outgoingTex = this.createTexture(gl.LINEAR);
    this.incomingTex = this.createTexture(gl.LINEAR);
    this.outgoingFbo = gl.createFramebuffer()!;
    this.incomingFbo = gl.createFramebuffer()!;

    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
  }

  private createQuadVao(verts: Float32Array): WebGLVertexArrayObject {
    const gl = this.gl;
    const vao = gl.createVertexArray()!;
    gl.bindVertexArray(vao);
    const vbo = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 16, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 16, 8);
    gl.bindVertexArray(null);
    return vao;
  }

  private createTexture(filter: number): WebGLTexture {
    const gl = this.gl;
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    return tex;
  }

  private ensureFboSize(w: number, h: number) {
    if (this.fboW === w && this.fboH === h && w > 0 && h > 0) return;
    const gl = this.gl;
    this.fboW = w;
    this.fboH = h;

    for (const [fbo, tex] of [
      [this.outgoingFbo, this.outgoingTex],
      [this.incomingFbo, this.incomingTex],
    ] as const) {
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  uploadVideoFrameIfNeeded(video: HTMLVideoElement, force = false): boolean {
    if (video.readyState < 2 || video.videoWidth === 0) return false;
    const curSrc = video.currentSrc || video.src;
    if (
      !force &&
      this.hasVideoFrame &&
      curSrc === this.lastUploadedSrc &&
      Math.abs(video.currentTime - this.lastUploadedTime) < 1e-5
    ) {
      return false;
    }
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.videoTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
    this.hasVideoFrame = true;
    this.lastUploadedTime = video.currentTime;
    this.lastUploadedSrc = curSrc;
    return true;
  }

  captureOutgoingFrame(
    canvasW: number,
    canvasH: number,
    base: BaseTransform,
    overlays: VideoOverlayConfig[]
  ) {
    if (!this.hasVideoFrame) return;
    this.ensureFboSize(canvasW, canvasH);
    this.renderSceneToTarget(this.outgoingFbo, canvasW, canvasH, base, overlays);
  }

  private renderSceneToTarget(
    targetFbo: WebGLFramebuffer | null,
    w: number,
    h: number,
    base: BaseTransform,
    overlays: VideoOverlayConfig[]
  ) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, targetFbo);
    gl.viewport(0, 0, w, h);
    if (targetFbo === null) {
      gl.clearColor(0.125, 0.125, 0.125, 1.0); // #202020 dark grey preview canvas
    } else {
      gl.clearColor(0.0, 0.0, 0.0, 1.0);
    }
    gl.clear(gl.COLOR_BUFFER_BIT);

    if (!this.hasVideoFrame) return;

    const aspect = w / Math.max(h, 1);
    gl.useProgram(this.layerProg);
    gl.bindVertexArray(this.quadVao);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.videoTex);
    gl.uniform1i(gl.getUniformLocation(this.layerProg, "uTex"), 0);
    gl.uniform1f(gl.getUniformLocation(this.layerProg, "uAspect"), aspect);

    // 1. Base Video Layer
    gl.uniform2f(
      gl.getUniformLocation(this.layerProg, "uCenter"),
      0.5 + base.offsetX,
      0.5 + base.offsetY
    );
    gl.uniform2f(
      gl.getUniformLocation(this.layerProg, "uHalfSize"),
      0.5 * base.scaleX,
      0.5 * base.scaleY
    );
    gl.uniform1f(gl.getUniformLocation(this.layerProg, "uAngle"), 0);
    gl.uniform4f(gl.getUniformLocation(this.layerProg, "uCrop"), 0, 0, 1, 1);
    gl.uniform1f(gl.getUniformLocation(this.layerProg, "uOpacity"), 1.0);
    gl.uniform1f(gl.getUniformLocation(this.layerProg, "uBorderNormX"), 0);
    gl.uniform1f(gl.getUniformLocation(this.layerProg, "uBorderNormY"), 0);
    gl.uniform1i(gl.getUniformLocation(this.layerProg, "uShape"), 0);
    gl.uniform1f(gl.getUniformLocation(this.layerProg, "uShapeAngle"), 0);
    gl.uniform1f(gl.getUniformLocation(this.layerProg, "uFeather"), 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

    // 2. HUD Zoom Overlays
    for (const ov of overlays) {
      if (!ov.enabled) continue;
      const [br, bg, bb] = hexToRgb(ov.borderColor);
      const ovPxW = Math.max(ov.dest.w * w, 4);
      const ovPxH = Math.max(ov.dest.h * h, 4);
      const shapeId = SHAPE_INT[ov.shape ?? "rect"] ?? 0;
      const feather = ov.feather ?? 0;

      gl.uniform2f(
        gl.getUniformLocation(this.layerProg, "uCenter"),
        ov.dest.x,
        ov.dest.y
      );
      gl.uniform2f(
        gl.getUniformLocation(this.layerProg, "uHalfSize"),
        ov.dest.w * 0.5,
        ov.dest.h * 0.5
      );
      gl.uniform1f(
        gl.getUniformLocation(this.layerProg, "uAngle"),
        (ov.dest.rotationDeg * Math.PI) / 180
      );
      gl.uniform4f(
        gl.getUniformLocation(this.layerProg, "uCrop"),
        ov.sourceCrop.x,
        ov.sourceCrop.y,
        ov.sourceCrop.w,
        ov.sourceCrop.h
      );
      gl.uniform1f(gl.getUniformLocation(this.layerProg, "uOpacity"), ov.opacity);
      gl.uniform1f(
        gl.getUniformLocation(this.layerProg, "uBorderNormX"),
        ov.borderWidth > 0 ? ov.borderWidth / ovPxW : 0
      );
      gl.uniform1f(
        gl.getUniformLocation(this.layerProg, "uBorderNormY"),
        ov.borderWidth > 0 ? ov.borderWidth / ovPxH : 0
      );
      gl.uniform3f(gl.getUniformLocation(this.layerProg, "uBorderColor"), br, bg, bb);
      gl.uniform1i(gl.getUniformLocation(this.layerProg, "uShape"), shapeId);
      gl.uniform1f(
        gl.getUniformLocation(this.layerProg, "uShapeAngle"),
        ((ov.shapeRotationDeg ?? 0) * Math.PI) / 180
      );
      gl.uniform1f(gl.getUniformLocation(this.layerProg, "uFeather"), feather);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }

    gl.bindVertexArray(null);
  }

  render(
    canvasW: number,
    canvasH: number,
    base: BaseTransform,
    overlays: VideoOverlayConfig[],
    activeTransition?: { type: TransitionType; progress: number } | null
  ) {
    this.ensureFboSize(canvasW, canvasH);

    if (
      activeTransition &&
      activeTransition.type !== "hard" &&
      activeTransition.progress > 0 &&
      activeTransition.progress < 1
    ) {
      this.renderSceneToTarget(this.incomingFbo, canvasW, canvasH, base, overlays);

      const gl = this.gl;
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, canvasW, canvasH);
      gl.clearColor(0, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);

      const typeMap: Record<TransitionType, number> = {
        hard: 0,
        fade_black: 1,
        crossfade: 2,
        checkerboard: 3,
        glitch: 4,
        whip_zoom: 5,
        wipe: 6,
      };

      gl.useProgram(this.transProg);
      gl.bindVertexArray(this.fullVao);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.outgoingTex);
      gl.uniform1i(gl.getUniformLocation(this.transProg, "uOutgoing"), 0);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.incomingTex);
      gl.uniform1i(gl.getUniformLocation(this.transProg, "uIncoming"), 1);
      gl.uniform1i(
        gl.getUniformLocation(this.transProg, "uType"),
        typeMap[activeTransition.type] ?? 2
      );
      gl.uniform1f(
        gl.getUniformLocation(this.transProg, "uProgress"),
        activeTransition.progress
      );
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.bindVertexArray(null);
    } else {
      this.renderSceneToTarget(null, canvasW, canvasH, base, overlays);
    }
  }

  isContextLost(): boolean {
    return this.gl.isContextLost();
  }

  dispose() {
    const gl = this.gl;
    gl.deleteTexture(this.videoTex);
    gl.deleteTexture(this.outgoingTex);
    gl.deleteTexture(this.incomingTex);
    gl.deleteFramebuffer(this.outgoingFbo);
    gl.deleteFramebuffer(this.incomingFbo);
    gl.deleteProgram(this.layerProg);
    gl.deleteProgram(this.transProg);
  }
}
