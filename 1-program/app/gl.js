// WebGL2 side of the Direct3D 11 shim (port/dkws_win/d3d11_gl.c): the "gl" imports of dkrt_web.wasm. Loaded into the worker
// with importScripts; uses worker.js's globals (mem, views(), u8, dv, fbHdr, viewHdr).
// Objects are small integer handles into tables here. Drawing goes to an OffscreenCanvas in this worker; each Present
// blits the back buffer texture (row 0 = D3D's top row) flipped into the canvas and posts transferToImageBitmap() to the page.
'use strict';

const gl_dbg = { on: /[?&]gldbg/.test(location.search), n: 0 };
const GLX = (() => {
  let canvas = null, gl = null, ok = 0, fbo = null, readFbo = null, curRt = 0, nextId = 1;
  const T = new Map();      // id -> { tex, target, fmt, w, h, levels }
  const B = new Map();      // id -> WebGLBuffer
  const P = new Map();      // id -> program
  let samLin, samLinMip, samNear, curProg = null;
  const bufSize = new Map();
  let dummyUbo = null;     // WebGL fails a draw if an active block has no buffer; D3D's unused cbuffer slots may be empty
  const dbgInfo = new Map(), bound = [], uboBound = [], seen = new Set();
  function checkDraw() {     // ?gldbg: why a draw failed, once per program
    const e = gl.getError(); if (!e) return;
    const i = dbgInfo.get(curProg); if (!i || seen.has(i.id)) return; seen.add(i.id);
    log(`draw error 0x${e.toString(16)} prog ${i.id} out ${i.out} rt fmt ${T.get(curRt)?.fmt} fb ${gl.checkFramebufferStatus(gl.FRAMEBUFFER).toString(16)} | ` +
      i.sams.map((a) => `${a.name}:k${a.kind}=fmt${T.get(bound[a.unit])?.fmt}${T.get(bound[a.unit])?.target === gl.TEXTURE_2D_ARRAY ? 'arr' : ''}${bound[a.unit] === curRt ? '(RT!)' : ''}`).join(' ') + ' | ' +
      i.blocks.map((b) => `${b.name}@${b.bind} needs ${b.size} has ${uboBound[b.bind]?.size}`).join(' ') + ' | ' + i.tail);
  }
  const log = (t) => postMessage({ type: 'log', text: 'gl: ' + t });
  const chk = (what) => {
    if (!gl_dbg.on) return;
    for (let e, i = 0; i < 8 && (e = gl.getError()) !== 0; i++) { if (gl_dbg.n++ < 60) log('GL error 0x' + e.toString(16) + ' in ' + what); }
  };

  // our format codes (d3d11_gl.c) -> [internal format, format, type]
  let FM = null;
  function formats() {
    FM = {
      1: [gl.R8, gl.RED, gl.UNSIGNED_BYTE], 2: [gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE], 3: [gl.R16UI, gl.RED_INTEGER, gl.UNSIGNED_SHORT],
      4: [gl.R32F, gl.RED, gl.FLOAT], 5: [gl.RGBA32F, gl.RGBA, gl.FLOAT], 6: [gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT],
      7: [gl.RGBA32UI, gl.RGBA_INTEGER, gl.UNSIGNED_INT],
    };
  }
  function view(type, ptr, bytes) {
    views();
    if (type === gl.UNSIGNED_BYTE) return u8.subarray(ptr, ptr + bytes);
    const el = type === gl.UNSIGNED_SHORT || type === gl.HALF_FLOAT ? 2 : 4;
    let b = mem.buffer, p = ptr;
    if (ptr % el) { b = u8.slice(ptr, ptr + bytes).buffer; p = 0; }     // unaligned: copy
    if (type === gl.FLOAT) return new Float32Array(b, p, bytes >> 2);
    if (type === gl.UNSIGNED_INT) return new Uint32Array(b, p, bytes >> 2);
    return new Uint16Array(b, p, bytes >> 1);
  }

  function init() {
    if (gl) return ok;
    ok = 0;
    if (!canYield) { log('no WebAssembly stack switching: WebGL off'); return 0; }
    try {
      canvas = new OffscreenCanvas(16, 16);
      gl = canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false, stencil: false, preserveDrawingBuffer: false, powerPreference: 'high-performance' });
    } catch (e) { log('no OffscreenCanvas WebGL2: ' + e); gl = null; return 0; }
    if (!gl) { log('webgl2 unavailable'); return 0; }
    const cbf = gl.getExtension('EXT_color_buffer_float'), cbh = gl.getExtension('EXT_color_buffer_half_float');
    if (!cbf && !cbh) { log('no float render targets'); gl = null; return 0; }
    const maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE), units = gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS);
    const dbgi = gl.getExtension('WEBGL_debug_renderer_info');
    log(`${dbgi ? gl.getParameter(dbgi.UNMASKED_RENDERER_WEBGL) : 'GPU'}, max texture ${maxTex}, ${units} units, ${gl.getParameter(gl.MAX_COMBINED_TEXTURE_IMAGE_UNITS)} combined, float RT ${cbf ? 'full' : 'half only'}`);
    if (maxTex < 8192 || units < 16) { log('GPU limits too low'); gl = null; return 0; }
    formats();
    gl.disable(gl.DITHER);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    fbo = gl.createFramebuffer(); readFbo = gl.createFramebuffer();
    const mk = (min, mag) => { const s = gl.createSampler(); gl.samplerParameteri(s, gl.TEXTURE_MIN_FILTER, min); gl.samplerParameteri(s, gl.TEXTURE_MAG_FILTER, mag);
      for (const w of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T, gl.TEXTURE_WRAP_R]) gl.samplerParameteri(s, w, gl.CLAMP_TO_EDGE); return s; };
    samLin = mk(gl.LINEAR, gl.LINEAR); samLinMip = mk(gl.LINEAR_MIPMAP_LINEAR, gl.LINEAR); samNear = mk(gl.NEAREST, gl.NEAREST);
    dummyUbo = gl.createBuffer(); gl.bindBuffer(gl.UNIFORM_BUFFER, dummyUbo); gl.bufferData(gl.UNIFORM_BUFFER, 4096, gl.STATIC_DRAW);
    gl.bindBufferBase(gl.UNIFORM_BUFFER, 0, dummyUbo); gl.bindBufferBase(gl.UNIFORM_BUFFER, 1, dummyUbo);
    uboBound[0] = uboBound[1] = { id: 0, size: 4096 };
    ok = 1;
    return 1;
  }

  // At most one picture is on its way to the page (fbHdr[3] = 1 until it has drawn it). Each is a full-screen bitmap in
  // graphics memory; sent faster than the page takes them they pile up without limit.
  let waiting = false;
  function send() {
    if (Atomics.load(fbHdr, 3)) { waiting = true; return; }
    waiting = false;
    Atomics.store(fbHdr, 3, 1);
    const bmp = canvas.transferToImageBitmap();
    postMessage({ type: 'frame', bmp }, [bmp]);
  }

  const api = {
    flush() { if (waiting) send(); },   // from the worker's waits: show the last picture once the page is ready
    init,
    canvas_size(w, h) { canvas.width = w; canvas.height = h; },
    client(p) { views(); dv.setInt32(p, Atomics.load(viewHdr, 0), true); dv.setInt32(p + 4, Atomics.load(viewHdr, 1), true); },
    view(x, y, w, h, fw, fh) { Atomics.store(viewHdr, 2, x); Atomics.store(viewHdr, 3, y); Atomics.store(viewHdr, 4, w); Atomics.store(viewHdr, 5, h);
      Atomics.store(viewHdr, 6, fw); Atomics.store(viewHdr, 7, fh); },

    tex_new(target, fmt, w, h, d, levels) {
      const [ifmt] = FM[fmt], tex = gl.createTexture(), tg = target ? gl.TEXTURE_2D_ARRAY : gl.TEXTURE_2D;
      while (gl.getError() !== 0);   // an old error must not fail this texture
      gl.bindTexture(tg, tex);
      if (target) gl.texStorage3D(tg, levels, ifmt, w, h, d); else gl.texStorage2D(tg, levels, ifmt, w, h);
      if (gl.getError() !== 0) { gl.deleteTexture(tex); log(`texture ${w}x${h}x${d} fmt ${fmt} failed`); return 0; }
      const id = nextId++;
      T.set(id, { tex, target: tg, fmt, w, h, levels });
      return id;
    },
    tex_free(id) { const t = T.get(id); if (t) { gl.deleteTexture(t.tex); T.delete(id); } },
    tex_sub(id, level, x, y, z, w, h, d, ptr, bytes, rowlen) {
      const t = T.get(id); if (!t) return;
      const [, f, ty] = FM[t.fmt], data = view(ty, ptr, bytes);
      gl.pixelStorei(gl.UNPACK_ROW_LENGTH, rowlen);
      gl.bindTexture(t.target, t.tex);
      if (t.target === gl.TEXTURE_2D_ARRAY) gl.texSubImage3D(t.target, level, x, y, z, w, h, d, f, ty, data);
      else gl.texSubImage2D(t.target, level, x, y, w, h, f, ty, data);
      gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
      chk('tex_sub');
    },
    tex_mips(id) { const t = T.get(id); if (t) { gl.bindTexture(t.target, t.tex); gl.generateMipmap(t.target); chk('mips'); } },

    buf_new(size) { const b = gl.createBuffer(); gl.bindBuffer(gl.UNIFORM_BUFFER, b); gl.bufferData(gl.UNIFORM_BUFFER, size, gl.DYNAMIC_DRAW); const id = nextId++; B.set(id, b); bufSize.set(id, size); return id; },
    buf_sub(id, ptr, bytes) { const b = B.get(id); if (!b) return; views(); gl.bindBuffer(gl.UNIFORM_BUFFER, b); gl.bufferSubData(gl.UNIFORM_BUFFER, 0, u8, ptr, bytes); },
    buf_free(id) { const b = B.get(id); if (b) { gl.deleteBuffer(b); B.delete(id); } },
    ubo(slot, id) { gl.bindBufferBase(gl.UNIFORM_BUFFER, slot, B.get(id) || dummyUbo); uboBound[slot] = { id, size: bufSize.get(id) }; },

    // vs/fs source -> program id (0 = failed); info: int n, then n x (code, kind) for each active sampler, unit = index.
    // code = slot (pixel shader tN) or 100 + slot (vertex shader vtN); kind 0 = float 2D, 1 = uint 2D, 2 = float array
    prog(vp, vl, fp, fl, info) {
      const vsrc = str(vp, vl), fsrc = str(fp, fl);
      const p = gl.createProgram();
      for (const [ty, src] of [[gl.VERTEX_SHADER, vsrc], [gl.FRAGMENT_SHADER, fsrc]]) {
        const s = gl.createShader(ty); gl.shaderSource(s, src); gl.compileShader(s);
        if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
          const lg = gl.getShaderInfoLog(s); log('shader compile failed: ' + lg);
          const lines = src.split('\n'); const m = /ERROR: \d+:(\d+)/.exec(lg || ''); if (m) log('  line ' + m[1] + ': ' + (lines[m[1] - 1] || ''));
          return 0;
        }
        gl.attachShader(p, s);
      }
      gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) { log('program link failed: ' + gl.getProgramInfoLog(p)); return 0; }
      gl.useProgram(p);
      views();
      const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
      let k = 0;
      for (let i = 0; i < n; i++) {
        const u = gl.getActiveUniform(p, i);
        const kind = u.type === gl.SAMPLER_2D ? 0 : u.type === gl.UNSIGNED_INT_SAMPLER_2D ? 1 : u.type === gl.SAMPLER_2D_ARRAY ? 2 : -1;
        if (kind < 0) continue;
        const code = u.name[0] === 'v' ? 100 + parseInt(u.name.slice(2)) : parseInt(u.name.slice(1));
        gl.uniform1i(gl.getUniformLocation(p, u.name), k);
        dv.setInt32(info + 4 + 8 * k, code, true); dv.setInt32(info + 8 + 8 * k, kind, true);
        k++;
      }
      dv.setInt32(info, k, true);
      for (const [name, bind] of [['b0', 0], ['b1', 1]]) { const bi = gl.getUniformBlockIndex(p, name); if (bi !== gl.INVALID_INDEX) gl.uniformBlockBinding(p, bi, bind); }
      curProg = p;
      chk('prog');
      const id = nextId++; P.set(id, p);
      if (gl_dbg.on) {   // what checkDraw compares against
        const sams = [], blocks = [];
        for (let i = 0, u = 0; i < n; i++) { const a = gl.getActiveUniform(p, i); if (a.type === gl.SAMPLER_2D || a.type === gl.UNSIGNED_INT_SAMPLER_2D || a.type === gl.SAMPLER_2D_ARRAY) sams.push({ name: a.name, unit: u++, kind: a.type === gl.SAMPLER_2D ? 0 : a.type === gl.UNSIGNED_INT_SAMPLER_2D ? 1 : 2 }); }
        for (let i = 0, nb = gl.getProgramParameter(p, gl.ACTIVE_UNIFORM_BLOCKS); i < nb; i++) blocks.push({ name: gl.getActiveUniformBlockName(p, i), size: gl.getActiveUniformBlockParameter(p, i, gl.UNIFORM_BLOCK_DATA_SIZE), bind: gl.getActiveUniformBlockParameter(p, i, gl.UNIFORM_BLOCK_BINDING) });
        dbgInfo.set(p, { id, sams, blocks, out: /out\s+(u?vec4)\s+\w+\s*;/.exec(fsrc)?.[1], tail: fsrc.slice(-90).replace(/\s+/g, ' ') });
      }
      return id;
    },
    use(id) { const p = P.get(id); if (p !== curProg) { gl.useProgram(p); curProg = p; } },
    // n x (unit, texture id, nearest)
    bind_units(ptr, n) {
      views();
      for (let i = 0; i < n; i++) {
        const unit = dv.getInt32(ptr + 12 * i, true), id = dv.getInt32(ptr + 12 * i + 4, true), near = dv.getInt32(ptr + 12 * i + 8, true);
        const t = T.get(id); if (!t) continue;
        bound[unit] = id;
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(t.target, t.tex);
        gl.bindSampler(unit, near ? samNear : t.levels > 1 ? samLinMip : samLin);
      }
    },
    rt(id) {
      if (curRt === id) return;
      const t = T.get(id); if (!t) return;
      curRt = id;
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t.tex, 0);
      if (gl_dbg.on) { const s = gl.checkFramebufferStatus(gl.FRAMEBUFFER); if (s !== gl.FRAMEBUFFER_COMPLETE) log('framebuffer incomplete 0x' + s.toString(16) + ' fmt ' + t.fmt + ' ' + t.w + 'x' + t.h); }
    },
    viewport(x, y, w, h) { gl.viewport(x, y, w, h); },
    blend(on, sc, dc, oc, sa, da, oa) {
      if (!on) { gl.disable(gl.BLEND); return; }
      const bf = [0, gl.ZERO, gl.ONE, gl.SRC_COLOR, gl.ONE_MINUS_SRC_COLOR, gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.DST_ALPHA, gl.ONE_MINUS_DST_ALPHA, gl.DST_COLOR, gl.ONE_MINUS_DST_COLOR];
      gl.enable(gl.BLEND);
      gl.blendFuncSeparate(bf[sc], bf[dc], bf[sa], bf[da]);
      gl.blendEquationSeparate(gl.FUNC_ADD, gl.FUNC_ADD);
    },
    clear(r, g, b, a, uint) {
      gl.disable(gl.BLEND);
      if (uint) gl.clearBufferuiv(gl.COLOR, 0, new Uint32Array([r, g, b, a]));
      else gl.clearBufferfv(gl.COLOR, 0, new Float32Array([r, g, b, a]));
      chk('clear');
    },
    draw(count, inst) {
      if (inst > 0) gl.drawArraysInstanced(gl.TRIANGLES, 0, count, inst); else gl.drawArrays(gl.TRIANGLES, 0, count);
      if (gl_dbg.on) checkDraw();
    },
    crc(id, w, h) {   // CRC32 of the finished picture, for the scripted tests
      const t = T.get(id); if (!t) return 0;
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, readFbo);
      gl.framebufferTexture2D(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t.tex, 0);
      const px = new Uint8Array(w * h * 4);
      gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
      chk('crc');
      let c = 0xffffffff;
      const tab = new Uint32Array(256).map((_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n; });
      for (let i = 0; i < px.length; i++) c = tab[(c ^ px[i]) & 255] ^ (c >>> 8);
      return (c ^ 0xffffffff) >>> 0;
    },
    present(id, w, h) {
      const t = T.get(id); if (!t) return;
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, readFbo);
      gl.framebufferTexture2D(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t.tex, 0);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
      gl.disable(gl.BLEND);
      gl.blitFramebuffer(0, 0, w, h, 0, h, w, 0, gl.COLOR_BUFFER_BIT, gl.NEAREST);   // D3D row order -> canvas
      chk('present');
      send();
      Atomics.add(fbHdr, 2, 1);
      curRt = 0;
    },
  };
  return api;
})();
