/**
 * fluid.ts
 * ------------------------------------------------------------------
 * A compact GPU fluid simulation (WebGL2) — the same family of solver
 * that powers "Liquid Ether": a real, grain-free flowing liquid.
 *
 * Per frame we run a Stable-Fluids style step on two grids:
 *   velocity  (coarse) : advect → vorticity → divergence → pressure
 *                        solve (Jacobi) → subtract gradient. The result
 *                        is a smooth, divergence-free flow field.
 *   dye       (fine)   : the colored ink, advected by that velocity.
 *
 * Ink behaviour the brief asks for falls out naturally:
 *   • accumulation — the dye grid persists; new splats add to it.
 *   • mixing       — splats blend their color into the dye (weighted),
 *                    so overlapping inks combine instead of replacing.
 *   • slow fade    — dye density dissipates a little each frame
 *                    (driven by "persistence").
 *
 * The canvas is drawn with mix-blend-mode: multiply (see CSS), so the
 * dye darkens the washi paper underneath like real pigment.
 *
 * Everything here is plain WebGL — no per-frame React work.
 */

export interface FluidParams {
  color: [number, number, number]; // ink color, 0..1
  intensity: number; // 0..1 — dye amount per splat
  size: number; // 0..1 — splat radius
  fluidity: number; // 0..1 — flow strength / swirl / momentum
  persistence: number; // 0..1 — how long ink lingers
}

export interface FluidOptions {
  autoAnimate?: boolean;
}

const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

// Simulation grid sizes. Velocity is coarse (fast, smooth); dye is finer
// so the color stays crisp. Both are tiny compared to the screen — the
// GPU upscales them with bilinear filtering, which is what looks liquid.
const SIM_RESOLUTION = 128;
const DYE_RESOLUTION = 512;
const PRESSURE_ITERATIONS = 20;

// ---------------------------------------------------------------- GLSL

const VERT = `#version 300 es
precision highp float;
layout(location = 0) in vec2 aPosition;
out vec2 vUv;
out vec2 vL;
out vec2 vR;
out vec2 vT;
out vec2 vB;
uniform vec2 texelSize;
void main() {
  vUv = aPosition * 0.5 + 0.5;
  vL = vUv - vec2(texelSize.x, 0.0);
  vR = vUv + vec2(texelSize.x, 0.0);
  vT = vUv + vec2(0.0, texelSize.y);
  vB = vUv - vec2(0.0, texelSize.y);
  gl_Position = vec4(aPosition, 0.0, 1.0);
}`;

const COPY_FRAG = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uTexture;
out vec4 fragColor;
void main() { fragColor = texture(uTexture, vUv); }`;

// Final pass to the screen. A soft cross-blur smooths the dye, and the ink
// is gently desaturated + lightened so the multiply onto paper stays
// refined rather than harsh. CSS multiply does the pigment compositing.
const DISPLAY_FRAG = `#version 300 es
precision highp float;
in vec2 vUv; in vec2 vL; in vec2 vR; in vec2 vT; in vec2 vB;
uniform sampler2D uTexture;
out vec4 fragColor;
void main() {
  // soft 5-tap cross blur → silkier edges, no hard blobs
  vec4 c = texture(uTexture, vUv);
  vec4 dye = (c * 4.0 + texture(uTexture, vL) + texture(uTexture, vR)
                       + texture(uTexture, vT) + texture(uTexture, vB)) / 8.0;

  float a = clamp(dye.a, 0.0, 1.0) * 0.82;   // keep ink translucent (paper breathes)

  float lum = dot(dye.rgb, vec3(0.299, 0.587, 0.114));
  vec3 rgb = mix(dye.rgb, vec3(lum), 0.14);  // calmer, less aggressive saturation
  rgb = mix(rgb, vec3(1.0), 0.10);           // soften the pigment for a gentle multiply

  fragColor = vec4(clamp(rgb, 0.0, 1.0), a);
}`;

// Add a gaussian of velocity (a "push") at a point.
const SPLAT_VEL_FRAG = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uTarget;
uniform float aspectRatio;
uniform vec3 uColor;     // (dx, dy, 0)
uniform vec2 point;
uniform float radius;
out vec4 fragColor;
void main() {
  vec2 p = vUv - point;
  p.x *= aspectRatio;
  vec3 splat = exp(-dot(p, p) / radius) * uColor;
  vec3 base = texture(uTarget, vUv).xyz;
  fragColor = vec4(base + splat, 1.0);
}`;

// Add ink at a point. Weighted blend: color is averaged by density so it
// stays a valid hue, while density (alpha) accumulates → inks mix & build.
const SPLAT_DYE_FRAG = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uTarget;
uniform float aspectRatio;
uniform vec3 uColor;     // ink rgb
uniform vec2 point;
uniform float radius;
uniform float amount;    // peak density added
out vec4 fragColor;
void main() {
  vec2 p = vUv - point;
  p.x *= aspectRatio;
  float w = exp(-dot(p, p) / radius) * amount;
  vec4 base = texture(uTarget, vUv);
  float a = base.a + w;
  vec3 rgb = (base.rgb * base.a + uColor * w) / max(a, 1e-4);
  fragColor = vec4(rgb, a);
}`;

// Semi-Lagrangian advection: trace back along the velocity field.
const ADVECTION_FRAG = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uVelocity;
uniform sampler2D uSource;
uniform vec2 texelSize;
uniform float dt;
uniform float dissipation;
out vec4 fragColor;
void main() {
  vec2 coord = vUv - dt * texture(uVelocity, vUv).xy * texelSize;
  vec4 result = texture(uSource, coord);
  fragColor = result / (1.0 + dissipation * dt);
}`;

// Dye advection: same trace, but only the *density* (alpha) dissipates —
// the color hue is preserved as it fades, so ink never turns muddy.
const ADVECTION_DYE_FRAG = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uVelocity;
uniform sampler2D uSource;
uniform vec2 texelSize;
uniform float dt;
uniform float dissipation;
out vec4 fragColor;
void main() {
  vec2 coord = vUv - dt * texture(uVelocity, vUv).xy * texelSize;
  vec4 result = texture(uSource, coord);
  result.a /= (1.0 + dissipation * dt);
  fragColor = result;
}`;

const DIVERGENCE_FRAG = `#version 300 es
precision highp float;
in vec2 vUv; in vec2 vL; in vec2 vR; in vec2 vT; in vec2 vB;
uniform sampler2D uVelocity;
out vec4 fragColor;
void main() {
  float L = texture(uVelocity, vL).x;
  float R = texture(uVelocity, vR).x;
  float T = texture(uVelocity, vT).y;
  float B = texture(uVelocity, vB).y;
  float div = 0.5 * (R - L + T - B);
  fragColor = vec4(div, 0.0, 0.0, 1.0);
}`;

const CURL_FRAG = `#version 300 es
precision highp float;
in vec2 vUv; in vec2 vL; in vec2 vR; in vec2 vT; in vec2 vB;
uniform sampler2D uVelocity;
out vec4 fragColor;
void main() {
  float L = texture(uVelocity, vL).y;
  float R = texture(uVelocity, vR).y;
  float T = texture(uVelocity, vT).x;
  float B = texture(uVelocity, vB).x;
  float vorticity = R - L - T + B;
  fragColor = vec4(0.5 * vorticity, 0.0, 0.0, 1.0);
}`;

// Vorticity confinement — re-injects the small swirls the solver damps,
// giving the ink its living, curling volutes.
const VORTICITY_FRAG = `#version 300 es
precision highp float;
in vec2 vUv; in vec2 vL; in vec2 vR; in vec2 vT; in vec2 vB;
uniform sampler2D uVelocity;
uniform sampler2D uCurl;
uniform float curl;
uniform float dt;
out vec4 fragColor;
void main() {
  float L = texture(uCurl, vL).x;
  float R = texture(uCurl, vR).x;
  float T = texture(uCurl, vT).x;
  float B = texture(uCurl, vB).x;
  float C = texture(uCurl, vUv).x;
  vec2 force = 0.5 * vec2(abs(T) - abs(B), abs(R) - abs(L));
  force /= length(force) + 1e-4;
  force *= curl * C;
  force.y *= -1.0;
  vec2 vel = texture(uVelocity, vUv).xy;
  vel += force * dt;
  vel = clamp(vel, -1000.0, 1000.0);
  fragColor = vec4(vel, 0.0, 1.0);
}`;

const PRESSURE_FRAG = `#version 300 es
precision highp float;
in vec2 vUv; in vec2 vL; in vec2 vR; in vec2 vT; in vec2 vB;
uniform sampler2D uPressure;
uniform sampler2D uDivergence;
out vec4 fragColor;
void main() {
  float L = texture(uPressure, vL).x;
  float R = texture(uPressure, vR).x;
  float T = texture(uPressure, vT).x;
  float B = texture(uPressure, vB).x;
  float divergence = texture(uDivergence, vUv).x;
  float pressure = (L + R + T + B - divergence) * 0.25;
  fragColor = vec4(pressure, 0.0, 0.0, 1.0);
}`;

const GRADIENT_FRAG = `#version 300 es
precision highp float;
in vec2 vUv; in vec2 vL; in vec2 vR; in vec2 vT; in vec2 vB;
uniform sampler2D uPressure;
uniform sampler2D uVelocity;
out vec4 fragColor;
void main() {
  float L = texture(uPressure, vL).x;
  float R = texture(uPressure, vR).x;
  float T = texture(uPressure, vT).x;
  float B = texture(uPressure, vB).x;
  vec2 vel = texture(uVelocity, vUv).xy;
  vel -= 0.5 * vec2(R - L, T - B);
  fragColor = vec4(vel, 0.0, 1.0);
}`;

const CLEAR_FRAG = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uTexture;
uniform float value;
out vec4 fragColor;
void main() { fragColor = value * texture(uTexture, vUv); }`;

// ---------------------------------------------------------------- helpers

interface FBO {
  texture: WebGLTexture;
  fbo: WebGLFramebuffer;
  width: number;
  height: number;
  texelSizeX: number;
  texelSizeY: number;
  attach: (id: number) => number;
}

interface DoubleFBO {
  read: FBO;
  write: FBO;
  width: number;
  height: number;
  texelSizeX: number;
  texelSizeY: number;
  swap: () => void;
}

class Program {
  program: WebGLProgram;
  uniforms: Record<string, WebGLUniformLocation | null> = {};

  constructor(gl: WebGL2RenderingContext, vert: WebGLShader, fragSrc: string) {
    const frag = compileShader(gl, gl.FRAGMENT_SHADER, fragSrc);
    const program = gl.createProgram();
    if (!program) throw new Error("Failed to create program");
    gl.attachShader(program, vert);
    gl.attachShader(program, frag);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error("Program link error: " + gl.getProgramInfoLog(program));
    }
    this.program = program;

    const count = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS) as number;
    for (let i = 0; i < count; i++) {
      const info = gl.getActiveUniform(program, i);
      if (info) this.uniforms[info.name] = gl.getUniformLocation(program, info.name);
    }
  }
}

function compileShader(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new Error("Failed to create shader");
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    throw new Error("Shader compile error: " + gl.getShaderInfoLog(shader));
  }
  return shader;
}

// ---------------------------------------------------------------- engine

export class FluidSimulation {
  private canvas: HTMLCanvasElement;
  private gl: WebGL2RenderingContext;

  private cssWidth = 1;
  private cssHeight = 1;

  // programs
  private copyProgram: Program;
  private displayProgram: Program;
  private splatVelProgram: Program;
  private splatDyeProgram: Program;
  private advectionProgram: Program;
  private advectionDyeProgram: Program;
  private divergenceProgram: Program;
  private curlProgram: Program;
  private vorticityProgram: Program;
  private pressureProgram: Program;
  private gradientProgram: Program;
  private clearProgram: Program;

  // framebuffers
  private velocity!: DoubleFBO;
  private dye!: DoubleFBO;
  private divergence!: FBO;
  private curl!: FBO;
  private pressure!: DoubleFBO;

  private params: FluidParams = {
    color: [0.15, 0.2, 0.37],
    intensity: 0.62,
    size: 0.5,
    fluidity: 0.58,
    persistence: 0.74,
  };

  private autoAnimate: boolean;

  private raf = 0;
  private last = 0;
  private running = false;

  constructor(canvas: HTMLCanvasElement, opts: FluidOptions = {}) {
    this.canvas = canvas;
    this.autoAnimate = opts.autoAnimate ?? true;

    const gl = canvas.getContext("webgl2", {
      alpha: true,
      premultipliedAlpha: false, // we output straight alpha for CSS multiply
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false,
    });
    if (!gl) throw new Error("WebGL2 is not supported in this browser.");
    this.gl = gl;

    // Half-float render targets — needed for a smooth, signed velocity field.
    if (!gl.getExtension("EXT_color_buffer_float")) {
      throw new Error("EXT_color_buffer_float is not supported.");
    }

    // Fullscreen quad (two triangles) shared by every pass.
    const quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, -1, 1, 1, 1, -1, -1, 1, 1, 1, -1]),
      gl.STATIC_DRAW
    );
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    gl.disable(gl.BLEND);
    gl.clearColor(0, 0, 0, 0);

    const vert = compileShader(gl, gl.VERTEX_SHADER, VERT);
    this.copyProgram = new Program(gl, vert, COPY_FRAG);
    this.displayProgram = new Program(gl, vert, DISPLAY_FRAG);
    this.splatVelProgram = new Program(gl, vert, SPLAT_VEL_FRAG);
    this.splatDyeProgram = new Program(gl, vert, SPLAT_DYE_FRAG);
    this.advectionProgram = new Program(gl, vert, ADVECTION_FRAG);
    this.advectionDyeProgram = new Program(gl, vert, ADVECTION_DYE_FRAG);
    this.divergenceProgram = new Program(gl, vert, DIVERGENCE_FRAG);
    this.curlProgram = new Program(gl, vert, CURL_FRAG);
    this.vorticityProgram = new Program(gl, vert, VORTICITY_FRAG);
    this.pressureProgram = new Program(gl, vert, PRESSURE_FRAG);
    this.gradientProgram = new Program(gl, vert, GRADIENT_FRAG);
    this.clearProgram = new Program(gl, vert, CLEAR_FRAG);
  }

  // ---------------------------------------------------------------- public

  setParams(p: Partial<FluidParams>): void {
    this.params = { ...this.params, ...p };
  }

  setAutoAnimate(v: boolean): void {
    this.autoAnimate = v;
  }

  /** Resize the drawing buffer (CSS px) and (re)build the simulation grids. */
  resize(cssWidth: number, cssHeight: number): void {
    this.cssWidth = Math.max(1, Math.round(cssWidth));
    this.cssHeight = Math.max(1, Math.round(cssHeight));

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(1, Math.floor(this.cssWidth * dpr));
    const h = Math.max(1, Math.floor(this.cssHeight * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    this.canvas.style.width = this.cssWidth + "px";
    this.canvas.style.height = this.cssHeight + "px";

    this.initFramebuffers();
  }

  /**
   * One continuous deposit. `x,y` are normalized (0..1, origin bottom-left,
   * i.e. WebGL UV). `dx,dy` is the pointer delta → drives the flow. `strength`
   * scales how much ink is laid down (lower on hover, full when pressing).
   */
  splat(x: number, y: number, dx: number, dy: number, strength = 1): void {
    const p = this.params;
    const force = lerp(1900, 5400, p.fluidity); // gentler push → calmer flow
    const radius = this.splatRadius();
    this.splatVelocity(x, y, dx * force, dy * force, radius);

    const amount = lerp(0.05, 0.28, p.intensity) * strength; // less ink → softer build-up
    this.splatDye(x, y, p.color, amount, radius);  }

  /** A single bloom (used for taps / the "add a drop" button). */
  burst(x: number, y: number): void {
    const a = Math.random() * Math.PI * 2;
    const speed = lerp(90, 280, this.params.fluidity);
    const radius = this.splatRadius() * 1.4;
    this.splatVelocity(x, y, Math.cos(a) * speed, Math.sin(a) * speed, radius);
    this.splatDye(x, y, this.params.color, lerp(0.12, 0.42, this.params.intensity), radius);  }

  reset(): void {
    this.clearFBO(this.dye.read);
    this.clearFBO(this.dye.write);
    this.clearFBO(this.velocity.read);
    this.clearFBO(this.velocity.write);
  }

  /** A few gentle drops so the canvas is already alive on the first frame. */
  seedAmbient(): void {
    if (!this.autoAnimate) return;
    const spots: Array<[number, number]> = [
      [0.42, 0.55],
      [0.58, 0.45],
      [0.5, 0.62],
    ];
    for (const [x, y] of spots) {
      const a = Math.random() * Math.PI * 2;
      this.splatVelocity(x, y, Math.cos(a) * 110, Math.sin(a) * 110, this.splatRadius());
      this.splatDye(x, y, this.params.color, 0.15, this.splatRadius());
    }  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.last = performance.now();
    this.raf = requestAnimationFrame(this.frame);
  }

  stop(): void {
    this.running = false;
    cancelAnimationFrame(this.raf);
  }

  destroy(): void {
    this.stop();
  }

  // -------------------------------------------------------------- internals

  private splatRadius(): number {
    // Aspect-correct so the gaussian stays circular on wide screens.
    let r = lerp(0.0015, 0.012, this.params.size);
    const aspect = this.gl.drawingBufferWidth / this.gl.drawingBufferHeight;
    if (aspect > 1) r *= aspect;
    return r;
  }

  private aspectRatio(): number {
    return this.gl.drawingBufferWidth / this.gl.drawingBufferHeight;
  }

  private frame = (now: number): void => {
    if (!this.running) return;
    let dt = (now - this.last) / 1000;
    this.last = now;
    if (dt > 0.02) dt = 0.02; // keep the solver stable on slow frames
    if (dt < 0) dt = 0;

    this.step(dt);
    this.render();

    this.raf = requestAnimationFrame(this.frame);
  };

  private step(dt: number): void {
    const gl = this.gl;
    const p = this.params;
    const velocityDissipation = lerp(0.55, 0.14, p.fluidity);
    const densityDissipation = lerp(1.6, 0.06, p.persistence);
    const curlStrength = lerp(7, 24, p.fluidity); // calmer swirls, less aggressive

    gl.disable(gl.BLEND);
    const tx = this.velocity.texelSizeX;
    const ty = this.velocity.texelSizeY;

    // curl of the velocity field
    gl.useProgram(this.curlProgram.program);
    gl.uniform2f(this.curlProgram.uniforms.texelSize, tx, ty);
    gl.uniform1i(this.curlProgram.uniforms.uVelocity, this.velocity.read.attach(0));
    this.blit(this.curl);

    // vorticity confinement
    gl.useProgram(this.vorticityProgram.program);
    gl.uniform2f(this.vorticityProgram.uniforms.texelSize, tx, ty);
    gl.uniform1i(this.vorticityProgram.uniforms.uVelocity, this.velocity.read.attach(0));
    gl.uniform1i(this.vorticityProgram.uniforms.uCurl, this.curl.attach(1));
    gl.uniform1f(this.vorticityProgram.uniforms.curl, curlStrength);
    gl.uniform1f(this.vorticityProgram.uniforms.dt, dt);
    this.blit(this.velocity.write);
    this.velocity.swap();

    // divergence
    gl.useProgram(this.divergenceProgram.program);
    gl.uniform2f(this.divergenceProgram.uniforms.texelSize, tx, ty);
    gl.uniform1i(this.divergenceProgram.uniforms.uVelocity, this.velocity.read.attach(0));
    this.blit(this.divergence);

    // decay the previous pressure a touch, then Jacobi-solve
    gl.useProgram(this.clearProgram.program);
    gl.uniform1i(this.clearProgram.uniforms.uTexture, this.pressure.read.attach(0));
    gl.uniform1f(this.clearProgram.uniforms.value, 0.8);
    this.blit(this.pressure.write);
    this.pressure.swap();

    gl.useProgram(this.pressureProgram.program);
    gl.uniform2f(this.pressureProgram.uniforms.texelSize, tx, ty);
    gl.uniform1i(this.pressureProgram.uniforms.uDivergence, this.divergence.attach(0));
    for (let i = 0; i < PRESSURE_ITERATIONS; i++) {
      gl.uniform1i(this.pressureProgram.uniforms.uPressure, this.pressure.read.attach(1));
      this.blit(this.pressure.write);
      this.pressure.swap();
    }

    // make the velocity field divergence-free
    gl.useProgram(this.gradientProgram.program);
    gl.uniform2f(this.gradientProgram.uniforms.texelSize, tx, ty);
    gl.uniform1i(this.gradientProgram.uniforms.uPressure, this.pressure.read.attach(0));
    gl.uniform1i(this.gradientProgram.uniforms.uVelocity, this.velocity.read.attach(1));
    this.blit(this.velocity.write);
    this.velocity.swap();

    // advect velocity by itself
    gl.useProgram(this.advectionProgram.program);
    gl.uniform2f(this.advectionProgram.uniforms.texelSize, tx, ty);
    gl.uniform1i(this.advectionProgram.uniforms.uVelocity, this.velocity.read.attach(0));
    gl.uniform1i(this.advectionProgram.uniforms.uSource, this.velocity.read.attach(0));
    gl.uniform1f(this.advectionProgram.uniforms.dt, dt);
    gl.uniform1f(this.advectionProgram.uniforms.dissipation, velocityDissipation);
    this.blit(this.velocity.write);
    this.velocity.swap();

    // advect the dye by the flow (alpha-only dissipation)
    gl.useProgram(this.advectionDyeProgram.program);
    gl.uniform2f(this.advectionDyeProgram.uniforms.texelSize, tx, ty);
    gl.uniform1i(this.advectionDyeProgram.uniforms.uVelocity, this.velocity.read.attach(0));
    gl.uniform1i(this.advectionDyeProgram.uniforms.uSource, this.dye.read.attach(1));
    gl.uniform1f(this.advectionDyeProgram.uniforms.dt, dt);
    gl.uniform1f(this.advectionDyeProgram.uniforms.dissipation, densityDissipation);
    this.blit(this.dye.write);
    this.dye.swap();
  }

  private render(): void {
    const gl = this.gl;
    gl.useProgram(this.displayProgram.program);
    // Spread the soft blur a touch beyond one texel for a smoother sheen.
    const spread = 1.5;
    gl.uniform2f(
      this.displayProgram.uniforms.texelSize,
      this.dye.texelSizeX * spread,
      this.dye.texelSizeY * spread
    );
    gl.uniform1i(this.displayProgram.uniforms.uTexture, this.dye.read.attach(0));
    this.blit(null);
  }

  private splatVelocity(x: number, y: number, dx: number, dy: number, radius: number): void {
    const gl = this.gl;
    gl.useProgram(this.splatVelProgram.program);
    gl.uniform1i(this.splatVelProgram.uniforms.uTarget, this.velocity.read.attach(0));
    gl.uniform1f(this.splatVelProgram.uniforms.aspectRatio, this.aspectRatio());
    gl.uniform2f(this.splatVelProgram.uniforms.point, x, y);
    gl.uniform3f(this.splatVelProgram.uniforms.uColor, dx, dy, 0);
    gl.uniform1f(this.splatVelProgram.uniforms.radius, radius);
    this.blit(this.velocity.write);
    this.velocity.swap();
  }

  private splatDye(
    x: number,
    y: number,
    color: [number, number, number],
    amount: number,
    radius: number
  ): void {
    const gl = this.gl;
    gl.useProgram(this.splatDyeProgram.program);
    gl.uniform1i(this.splatDyeProgram.uniforms.uTarget, this.dye.read.attach(0));
    gl.uniform1f(this.splatDyeProgram.uniforms.aspectRatio, this.aspectRatio());
    gl.uniform2f(this.splatDyeProgram.uniforms.point, x, y);
    gl.uniform3f(this.splatDyeProgram.uniforms.uColor, color[0], color[1], color[2]);
    gl.uniform1f(this.splatDyeProgram.uniforms.amount, amount);
    gl.uniform1f(this.splatDyeProgram.uniforms.radius, radius);
    this.blit(this.dye.write);
    this.dye.swap();
  }

  // --- framebuffer plumbing ---------------------------------------------

  private blit(target: FBO | null): void {
    const gl = this.gl;
    if (target) {
      gl.viewport(0, 0, target.width, target.height);
      gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
    } else {
      gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }
    gl.drawArrays(gl.TRIANGLES, 0, 6);
  }

  private getResolution(target: number): { width: number; height: number } {
    const gl = this.gl;
    let aspect = gl.drawingBufferWidth / gl.drawingBufferHeight;
    if (aspect < 1) aspect = 1 / aspect;
    const min = Math.round(target);
    const max = Math.round(target * aspect);
    return gl.drawingBufferWidth > gl.drawingBufferHeight
      ? { width: max, height: min }
      : { width: min, height: max };
  }

  private createFBO(w: number, h: number): FBO {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0);
    const texture = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, null);

    const fbo = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    gl.viewport(0, 0, w, h);
    gl.clear(gl.COLOR_BUFFER_BIT);

    return {
      texture,
      fbo,
      width: w,
      height: h,
      texelSizeX: 1 / w,
      texelSizeY: 1 / h,
      attach(id: number) {
        gl.activeTexture(gl.TEXTURE0 + id);
        gl.bindTexture(gl.TEXTURE_2D, texture);
        return id;
      },
    };
  }

  private createDoubleFBO(w: number, h: number): DoubleFBO {
    let read = this.createFBO(w, h);
    let write = this.createFBO(w, h);
    return {
      width: w,
      height: h,
      texelSizeX: 1 / w,
      texelSizeY: 1 / h,
      get read() {
        return read;
      },
      set read(v) {
        read = v;
      },
      get write() {
        return write;
      },
      set write(v) {
        write = v;
      },
      swap() {
        const tmp = read;
        read = write;
        write = tmp;
      },
    };
  }

  private clearFBO(target: FBO): void {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
    gl.clear(gl.COLOR_BUFFER_BIT);
  }

  /** Copy one FBO's contents into a freshly sized FBO. */
  private copyInto(source: FBO, w: number, h: number): FBO {
    const gl = this.gl;
    const dst = this.createFBO(w, h);
    gl.useProgram(this.copyProgram.program);
    gl.uniform1i(this.copyProgram.uniforms.uTexture, source.attach(0));
    this.blit(dst);
    return dst;
  }

  private initFramebuffers(): void {
    const sim = this.getResolution(SIM_RESOLUTION);
    const dye = this.getResolution(DYE_RESOLUTION);

    // Velocity / pressure are transient — rebuild fresh.
    this.velocity = this.createDoubleFBO(sim.width, sim.height);
    this.pressure = this.createDoubleFBO(sim.width, sim.height);
    this.divergence = this.createFBO(sim.width, sim.height);
    this.curl = this.createFBO(sim.width, sim.height);

    // Dye holds the painting — preserve it across a resize.
    if (this.dye) {
      const read = this.copyInto(this.dye.read, dye.width, dye.height);
      const next = this.createDoubleFBO(dye.width, dye.height);
      next.read = read;
      this.dye = next;
    } else {
      this.dye = this.createDoubleFBO(dye.width, dye.height);
    }
  }
}
