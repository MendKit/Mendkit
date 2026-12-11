'use strict';
// The graphics load for the burn-in: a WebGL 2 fragment shader heavy enough to keep the graphics card busy,
// drawn again and again in MendKit's own window, so nothing has to be installed. Each frame is timed (the
// frame is read back, so the time includes the card finishing it), the amount of work per frame is adjusted
// to about 25 ms so the card stays fully loaded but the desktop keeps responding, and a small check picture
// is drawn every few seconds and compared with the first one: a different picture means the card made an
// error. Loaded by gpuload.html; the same file is loaded by the tests with a stand-in WebGL context.

(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.MkGpuLoad = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const VERT = `#version 300 es
in vec2 aPos;
void main() { gl_Position = vec4(aPos, 0.0, 1.0); }`;

  // A Julia-set style iteration with trigonometry in every step: arithmetic and special-function units both
  // work, and the loop count (uIter) sets how heavy each frame is.
  const FRAG = `#version 300 es
precision highp float;
uniform float uTime;
uniform int uIter;
uniform vec2 uRes;
out vec4 outColor;
void main() {
  vec2 uv = gl_FragCoord.xy / uRes;
  vec2 z = (uv - 0.5) * vec2(3.2, 2.0);
  vec2 c = vec2(0.7885 * cos(uTime * 0.21), 0.7885 * sin(uTime * 0.17));
  vec3 col = vec3(0.0);
  for (int i = 0; i < 8192; i++) {
    if (i >= uIter) break;
    z = vec2(z.x * z.x - z.y * z.y, 2.0 * z.x * z.y) + c;
    z = clamp(z, vec2(-4.0), vec2(4.0));
    col += 0.5 + 0.5 * cos(vec3(0.0, 2.1, 4.2) + dot(z, z) * 0.35 + float(i) * 0.013);
  }
  col /= float(max(uIter, 1));
  outColor = vec4(col, 1.0);
}`;

  const TARGET_MS = 25;
  const MIN_ITER = 16;
  const MAX_ITER = 8192;
  const CHECK_SIZE = 64;
  const CHECK_TIME = 1.234;
  const CHECK_ITER = 96;

  /** Frame-time statistics from a list of milliseconds. */
  function frameStats(times) {
    if (!times.length) return { frames: 0, p50: 0, p95: 0, p99: 0, max: 0, spikes: 0, stalls: 0 };
    const s = [...times].sort((a, b) => a - b);
    const q = (p) => s[Math.min(s.length - 1, Math.floor(p * (s.length - 1)))];
    const p50 = q(0.5);
    return { frames: times.length, p50, p95: q(0.95), p99: q(0.99), max: s[s.length - 1], spikes: times.filter((t) => t > Math.max(50, p50 * 2.5)).length, stalls: times.filter((t) => t > 1000).length };
  }

  /** The next amount of work per frame: steer towards TARGET_MS, in small steps. */
  function nextIterations(iter, ms) {
    if (!(ms > 0)) return iter;
    const want = Math.round(iter * Math.max(0.8, Math.min(1.25, TARGET_MS / ms)));
    return Math.max(MIN_ITER, Math.min(MAX_ITER, want));
  }

  /** True when the renderer is a software one (no hardware graphics driver): the card is not being used. */
  function isSoftware(renderer) {
    return /swiftshader|llvmpipe|softpipe|software|basic render driver|microsoft basic|mesa offscreen/i.test(String(renderer || ''));
  }

  /** Pictures that differ by more than a step or two in any channel. Tiny rounding differences are allowed. */
  function picturesDiffer(a, b) {
    if (!a || !b || a.length !== b.length) return true;
    let bad = 0;
    for (let i = 0; i < a.length; i++) if (Math.abs(a[i] - b[i]) > 2) bad++;
    return bad > a.length / 2000;
  }

  function compile(gl, type, src) {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(`the graphics driver could not compile the test shader: ${gl.getShaderInfoLog(sh) || 'no reason given'}`);
    return sh;
  }

  /**
   * Sets up the load on a canvas. `opts.now` gives milliseconds (performance.now in the window), `opts.size`
   * the drawing size. Returns { frame(), stats(), stop() }.
   */
  function create(canvas, opts = {}) {
    const now = opts.now || (() => Date.now());
    const gl = canvas.getContext('webgl2', { antialias: false, preserveDrawingBuffer: false, powerPreference: 'high-performance', failIfMajorPerformanceCaveat: false });
    if (!gl) throw new Error('WebGL 2 is not available: the graphics driver is missing, too old, or turned off for MendKit.');
    const st = { times: [], iterations: opts.iterations || 64, mismatches: 0, contextLost: 0, checks: 0, reference: null, renderer: '', software: false, started: now(), lastCheck: 0, error: '' };
    if (canvas.addEventListener) {
      canvas.addEventListener('webglcontextlost', (e) => {
        st.contextLost++;
        if (e && e.preventDefault) e.preventDefault();
      });
    }
    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    st.renderer = String((dbg && gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)) || gl.getParameter(gl.RENDERER) || '');
    st.software = isSoftware(st.renderer);
    const prog = gl.createProgram();
    gl.attachShader(prog, compile(gl, gl.VERTEX_SHADER, VERT));
    gl.attachShader(prog, compile(gl, gl.FRAGMENT_SHADER, FRAG));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(`the graphics driver could not link the test shader: ${gl.getProgramInfoLog(prog) || 'no reason given'}`);
    gl.useProgram(prog);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, 'aPos');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    const uTime = gl.getUniformLocation(prog, 'uTime');
    const uIter = gl.getUniformLocation(prog, 'uIter');
    const uRes = gl.getUniformLocation(prog, 'uRes');
    // The check picture is drawn into its own small framebuffer so it is the same whatever the window size.
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, CHECK_SIZE, CHECK_SIZE, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    const one = new Uint8Array(4);

    function checkPicture() {
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.viewport(0, 0, CHECK_SIZE, CHECK_SIZE);
      gl.uniform1f(uTime, CHECK_TIME);
      gl.uniform1i(uIter, CHECK_ITER);
      gl.uniform2f(uRes, CHECK_SIZE, CHECK_SIZE);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
      const px = new Uint8Array(CHECK_SIZE * CHECK_SIZE * 4);
      gl.readPixels(0, 0, CHECK_SIZE, CHECK_SIZE, gl.RGBA, gl.UNSIGNED_BYTE, px);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      st.checks++;
      if (!st.reference) st.reference = px;
      else if (picturesDiffer(st.reference, px)) st.mismatches++;
    }

    function frame() {
      if (gl.isContextLost && gl.isContextLost()) return false;
      const t = now();
      if (!st.reference || t - st.lastCheck > 5000) {
        checkPicture();
        st.lastCheck = t;
      }
      const w = opts.size ? opts.size[0] : canvas.width;
      const h = opts.size ? opts.size[1] : canvas.height;
      gl.viewport(0, 0, w, h);
      gl.uniform1f(uTime, (t - st.started) / 1000);
      gl.uniform1i(uIter, st.iterations);
      gl.uniform2f(uRes, w, h);
      const t0 = now();
      gl.drawArrays(gl.TRIANGLES, 0, 6);
      // Reading one pixel back waits for the card to finish the frame, so the time is the card's.
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, one);
      const ms = now() - t0;
      st.times.push(ms);
      if (st.times.length > 20000) st.times.splice(0, 10000);
      st.iterations = nextIterations(st.iterations, ms);
      return true;
    }

    function stats() {
      return { ...frameStats(st.times), mismatches: st.mismatches, contextLost: st.contextLost, renderer: st.renderer, software: st.software, iterations: st.iterations, checks: st.checks, error: st.error };
    }
    return { frame, stats, gl, state: st };
  }

  /** Runs the load in the window until stop(): one frame after another without waiting for the screen. */
  function runInWindow(canvas, opts = {}) {
    let load;
    const st = { running: true, error: '' };
    try {
      load = create(canvas, opts);
    } catch (e) {
      st.error = String((e && e.message) || e);
      return { stats: () => ({ frames: 0, p50: 0, p95: 0, p99: 0, max: 0, spikes: 0, stalls: 0, mismatches: 0, contextLost: 0, renderer: '', software: false, iterations: 0, error: st.error }), stop() {} };
    }
    const ch = typeof MessageChannel !== 'undefined' ? new MessageChannel() : null;
    const loop = () => {
      if (!st.running) return;
      try {
        load.frame();
      } catch (e) {
        load.state.error = String((e && e.message) || e);
      }
      if (ch) ch.port2.postMessage(0);
      else setTimeout(loop, 0);
    };
    if (ch) ch.port1.onmessage = loop;
    loop();
    return {
      stats: () => load.stats(),
      stop() {
        st.running = false;
        return load.stats();
      },
    };
  }

  return { VERT, FRAG, TARGET_MS, CHECK_SIZE, create, runInWindow, frameStats, nextIterations, isSoftware, picturesDiffer };
});
