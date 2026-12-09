// Runs dkrt (the x86 emulator + Windows runtime, compiled to wasm32-wasi) in a Web Worker. The emulator may block
// here (Sleep, frame pacing) with Atomics.wait. Everything it needs from the outside comes through:
//  - a small WASI preview1 implementation over the game folder (read-only originals + an in-memory overlay
//    for files the game writes; written files are sent to the page to keep in IndexedDB),
//  - "host" imports: frames into a shared framebuffer, input from a shared ring, audio into a shared ring.
'use strict';

let mem, u8, dv;                       // wasm memory views (refreshed after memory.grow)
function views() { if (u8 === undefined || u8.buffer !== mem.buffer) { u8 = new Uint8Array(mem.buffer); dv = new DataView(mem.buffer); } }
const td = new TextDecoder(), te = new TextEncoder();
function str(p, n) { views(); return td.decode(u8.subarray(p, p + n)); }

// ---------------- files ----------------
// nodes: '/game/<real case rel path>' or '/meta/...' -> { dir: true } | { size, read(pos,len)->Uint8Array } | { data: Uint8Array, size }
const nodes = new Map();
const lower = new Map();               // lower-case path -> real path (lookups are case-insensitive)
function put(path, node) { nodes.set(path, node); lower.set(path.toLowerCase(), path); }
function find(path) { const p = lower.get(path.toLowerCase()); return p === undefined ? null : { path: p, node: nodes.get(p) }; }
function drop(path) { const f = find(path); if (f) { nodes.delete(f.path); lower.delete(f.path.toLowerCase()); } }

// Read backends for original files: a File (picked folder; FileReaderSync), or dev mode: sync XHR Range requests.
const frs = typeof FileReaderSync !== 'undefined' ? new FileReaderSync() : null;
const CHUNK = 1 << 18;                 // 256 KB read cache per file
function cached(size, fetchRange) {
  let cpos = -1, cbuf = null;
  return (pos, len) => {
    if (pos >= size) return new Uint8Array(0);
    len = Math.min(len, size - pos);
    if (len > CHUNK) return fetchRange(pos, len);
    const start = Math.floor(pos / CHUNK) * CHUNK;
    if (cpos !== start) { cbuf = fetchRange(start, Math.min(CHUNK, size - start)); cpos = start; }
    if (pos + len <= start + cbuf.length) return cbuf.subarray(pos - start, pos - start + len);
    const out = new Uint8Array(len), first = start + cbuf.length - pos;      // straddles two chunks
    out.set(cbuf.subarray(pos - start));
    out.set(cached(size, fetchRange)(pos + first, len - first), first);
    return out;
  };
}
function fileNode(file) { return { size: file.size, read: cached(file.size, (p, n) => new Uint8Array(frs.readAsArrayBuffer(file.slice(p, p + n)))) }; }
function httpNode(url, size) {
  return { size, read: cached(size, (p, n) => {
    const x = new XMLHttpRequest();
    x.open('GET', url, false); x.responseType = 'arraybuffer';   // sync XHR is allowed in workers
    x.setRequestHeader('Range', `bytes=${p}-${p + n - 1}`); x.send();
    return new Uint8Array(x.response);
  }) };
}

// Overlay: a written file becomes { data, size } (copy of the original first unless truncated).
function writable(f, trunc) {
  if (f.node.data) { if (trunc) f.node.size = 0; return f.node; }
  const n = { data: new Uint8Array(Math.max(1024, trunc ? 0 : f.node.size)), size: trunc ? 0 : f.node.size };
  if (!trunc && f.node.size) n.data.set(f.node.read(0, f.node.size));
  put(f.path, n); return n;
}
const dirty = new Set();
function markDirty(p) { if (!/\.log$/i.test(p)) dirty.add(p); }   // logs stay out of IndexedDB
function flushDirty() {
  for (const p of dirty) { const f = find(p); if (f && f.node.data) postMessage({ type: 'save', path: p, data: f.node.data.slice(0, f.node.size) }); }
  dirty.clear();
}

// ---------------- WASI ----------------
const E = { SUCCESS: 0, BADF: 8, EXIST: 20, INVAL: 28, ISDIR: 31, NOENT: 44, NOTDIR: 54, NOTEMPTY: 55 };
const PREOPENS = ['/game', '/meta'];
let args = [], env = {};
const fds = [];                        // fd -> { path, node, pos, append, write } ; 0-2 stdio, 3.. preopens
let outbuf = { 1: '', 2: '' };

class Exit { constructor(code) { this.code = code; } }

function resolve(dirfd, p, n) {
  const base = fds[dirfd] && fds[dirfd].dir;
  if (!base) return null;
  const parts = [];
  for (const s of str(p, n).split('/')) { if (s === '' || s === '.') continue; if (s === '..') parts.pop(); else parts.push(s); }
  return parts.length ? base + '/' + parts.join('/') : base;
}
function wfilestat(ptr, node) {
  views();
  for (let i = 0; i < 64; i++) u8[ptr + i] = 0;
  dv.setUint8(ptr + 16, node.dir ? 3 : 4);
  dv.setBigUint64(ptr + 24, 1n, true);
  dv.setBigUint64(ptr + 32, BigInt(node.dir ? 0 : node.size), true);
}

const wasi = {
  args_sizes_get(pc, ps) { views(); dv.setUint32(pc, args.length, true); dv.setUint32(ps, args.reduce((a, s) => a + te.encode(s).length + 1, 0), true); return 0; },
  args_get(pv, pb) { views(); for (const s of args) { dv.setUint32(pv, pb, true); pv += 4; const b = te.encode(s); u8.set(b, pb); u8[pb + b.length] = 0; pb += b.length + 1; } return 0; },
  environ_sizes_get(pc, ps) { const l = Object.entries(env).map(([k, v]) => k + '=' + v); views(); dv.setUint32(pc, l.length, true); dv.setUint32(ps, l.reduce((a, s) => a + te.encode(s).length + 1, 0), true); return 0; },
  environ_get(pv, pb) { views(); for (const s of Object.entries(env).map(([k, v]) => k + '=' + v)) { dv.setUint32(pv, pb, true); pv += 4; const b = te.encode(s); u8.set(b, pb); u8[pb + b.length] = 0; pb += b.length + 1; } return 0; },
  clock_time_get(id, prec, out) { views(); const ns = id === 0 ? BigInt(Date.now()) * 1000000n : BigInt(Math.round(performance.now() * 1e6)); dv.setBigUint64(out, ns, true); return 0; },
  fd_fdstat_get(fd, p) {
    const f = fds[fd]; if (!f) return E.BADF;
    views(); for (let i = 0; i < 24; i++) u8[p + i] = 0;
    dv.setUint8(p, fd < 3 ? 2 : f.dir ? 3 : 4);
    dv.setBigUint64(p + 8, 0xFFFFFFFFFFFFFFFFn, true); dv.setBigUint64(p + 16, 0xFFFFFFFFFFFFFFFFn, true);
    return 0;
  },
  fd_fdstat_set_flags() { return 0; },
  fd_prestat_get(fd, p) {
    const f = fds[fd]; if (!f || !f.preopen) return E.BADF;
    views(); dv.setUint32(p, 0, true); dv.setUint32(p + 4, te.encode(f.dir).length, true); return 0;
  },
  fd_prestat_dir_name(fd, p, n) { const f = fds[fd]; if (!f || !f.preopen) return E.BADF; views(); u8.set(te.encode(f.dir).subarray(0, n), p); return 0; },
  fd_read(fd, iovs, n, out) {
    const f = fds[fd]; if (!f || f.dir) return E.BADF;
    views(); let total = 0;
    for (let i = 0; i < n; i++) {
      const buf = dv.getUint32(iovs + 8 * i, true), len = dv.getUint32(iovs + 8 * i + 4, true);
      if (fd < 3) break;
      const node = f.node, avail = Math.max(0, Math.min(len, node.size - f.pos));
      if (!avail) break;
      const chunk = node.data ? node.data.subarray(f.pos, f.pos + avail) : node.read(f.pos, avail);
      views(); u8.set(chunk, buf); f.pos += chunk.length; total += chunk.length;
      if (chunk.length < len) break;
    }
    dv.setUint32(out, total, true); return 0;
  },
  fd_write(fd, iovs, n, out) {
    const f = fds[fd]; if (!f || f.dir) return E.BADF;
    views(); let total = 0;
    for (let i = 0; i < n; i++) {
      const buf = dv.getUint32(iovs + 8 * i, true), len = dv.getUint32(iovs + 8 * i + 4, true);
      if (fd === 1 || fd === 2) {
        outbuf[fd] += td.decode(u8.subarray(buf, buf + len));
        let k; while ((k = outbuf[fd].indexOf('\n')) >= 0) { postMessage({ type: 'log', text: outbuf[fd].slice(0, k) }); outbuf[fd] = outbuf[fd].slice(k + 1); }
      } else {
        const node = f.node; if (f.append) f.pos = node.size;
        if (f.pos + len > node.data.length) { const d = new Uint8Array(Math.max(f.pos + len, node.data.length * 2)); d.set(node.data.subarray(0, node.size)); node.data = d; }
        node.data.set(u8.subarray(buf, buf + len), f.pos); f.pos += len; node.size = Math.max(node.size, f.pos);
        markDirty(f.path);
      }
      total += len;
    }
    views(); dv.setUint32(out, total, true); return 0;
  },
  fd_seek(fd, off, whence, out) {
    const f = fds[fd]; if (!f || f.dir || fd < 3) return E.BADF;
    const o = Number(off), base = whence === 0 ? 0 : whence === 1 ? f.pos : f.node.size;
    if (base + o < 0) return E.INVAL;
    f.pos = base + o; views(); dv.setBigUint64(out, BigInt(f.pos), true); return 0;
  },
  fd_close(fd) { const f = fds[fd]; if (!f || fd < 3 || f.preopen) return E.BADF; fds[fd] = undefined; if (dirty.has(f.path)) flushDirty(); return 0; },
  path_open(dirfd, dirflags, p, n, oflags, rb, ri, fdflags, out) {
    const path = resolve(dirfd, p, n); if (!path) return E.BADF;
    const CREAT = 1, DIRECTORY = 2, EXCL = 4, TRUNC = 8;
    const write = (BigInt(rb) & (1n << 6n)) !== 0n;
    let f = find(path);
    if (f && (oflags & EXCL) && (oflags & CREAT)) return E.EXIST;
    if (!f) {
      if (!(oflags & CREAT)) return E.NOENT;
      const slash = path.lastIndexOf('/'), parent = find(path.slice(0, slash));
      if (!parent || !parent.node.dir) return E.NOENT;
      put(path, { data: new Uint8Array(1024), size: 0 }); f = find(path); markDirty(f.path);
    }
    if (f.node.dir) { const fd = fds.length; fds.push({ dir: f.path }); views(); dv.setUint32(out, fd, true); return 0; }
    if (oflags & DIRECTORY) return E.NOTDIR;
    let node = f.node;
    if (write || (oflags & TRUNC)) { node = writable(f, (oflags & TRUNC) !== 0); if (oflags & TRUNC) markDirty(f.path); }
    let fd = 3; while (fds[fd]) fd++;
    fds[fd] = { path: f.path, node, pos: 0, append: (fdflags & 1) !== 0 };
    views(); dv.setUint32(out, fd, true); return 0;
  },
  path_filestat_get(dirfd, flags, p, n, buf) { const path = resolve(dirfd, p, n); const f = path && find(path); if (!f) return E.NOENT; wfilestat(buf, f.node); return 0; },
  path_create_directory(dirfd, p, n) { const path = resolve(dirfd, p, n); if (!path) return E.BADF; if (find(path)) return E.EXIST; put(path, { dir: true }); postMessage({ type: 'mkdir', path }); return 0; },
  path_remove_directory(dirfd, p, n) { const path = resolve(dirfd, p, n); const f = path && find(path); if (!f) return E.NOENT; if (!f.node.dir) return E.NOTDIR; drop(f.path); postMessage({ type: 'delete', path: f.path }); return 0; },
  path_unlink_file(dirfd, p, n) { const path = resolve(dirfd, p, n); const f = path && find(path); if (!f) return E.NOENT; if (f.node.dir) return E.ISDIR; drop(f.path); dirty.delete(f.path); postMessage({ type: 'delete', path: f.path }); return 0; },
  path_rename(fd1, p1, n1, fd2, p2, n2) {
    const a = resolve(fd1, p1, n1), b = resolve(fd2, p2, n2), f = a && find(a); if (!f || !b) return E.NOENT;
    let node = f.node; if (!node.dir && !node.data) node = writable(f, false);
    drop(f.path); drop(b); put(b, node); postMessage({ type: 'delete', path: f.path }); dirty.add(b); return 0;
  },
  proc_exit(code) { throw new Exit(code); },
};

// ---------------- host imports ----------------
let viewHdr;
importScripts('gl.js');            // WebGL2 side of the Direct3D 11 shim (imports of module "gl")
let fb, fbHdr, inRing, inHdr, auRing, auHdr, sleepCell, netRing, netHdr, frames = 0, lut = new Uint32Array(256);
// The program never returns, but the browser frees the graphics memory of a shown picture only when this thread gets back
// to its event loop: without a pause every frame leaks a full screen. WebAssembly stack switching (JSPI) suspends the
// program for one turn of the loop after each picture. gl.js does not start WebGL without it.
const canYield = typeof WebAssembly.Suspending === 'function';
const turn = new MessageChannel();
let resume = null;
turn.port1.onmessage = () => resume();
const nextTurn = () => new Promise((r) => { resume = r; turn.port2.postMessage(0); });
function glImports() {
  if (!canYield) return GLX;
  return { ...GLX, present: new WebAssembly.Suspending(async (id, w, h) => { GLX.present(id, w, h); await nextTurn(); }) };
}
const host = {
  present(px, w, h, pitch, pal) {
    views();
    if (w * h > fb.length) return;
    if (pal) { for (let i = 0; i < 256; i++) { const c = dv.getUint32(pal + 4 * i, true); lut[i] = 0xFF000000 | (c & 0xFF) << 16 | (c & 0xFF00) | (c >> 16 & 0xFF); } }
    for (let y = 0; y < h; y++) {
      const row = px + y * pitch, o = y * w;
      if (pal) for (let x = 0; x < w; x++) fb[o + x] = lut[u8[row + x]];
      else for (let x = 0; x < w; x++) { const p = u8[row + 2 * x] | u8[row + 2 * x + 1] << 8; fb[o + x] = 0xFF000000 | ((p & 31) * 255 / 31) << 16 | ((p >> 5 & 63) * 255 / 63) << 8 | ((p >> 11) * 255 / 31); }
    }
    Atomics.store(fbHdr, 0, w); Atomics.store(fbHdr, 1, h); Atomics.add(fbHdr, 2, 1);
    if (++frames % 120 === 0) flushDirty();
  },
  poll(e) {
    const head = Atomics.load(inHdr, 0), tail = Atomics.load(inHdr, 1);
    if (head === tail) return 0;
    views(); const o = (tail % 256) * 6;
    for (let i = 0; i < 6; i++) dv.setInt32(e + 4 * i, inRing[o + i], true);
    Atomics.store(inHdr, 1, tail + 1);
    return 1;
  },
  idle() { GLX.flush(); Atomics.wait(sleepCell, 0, 0, 1); },
  // lockstep relay: index.html owns the socket. netHdr = bytes written, bytes read, state (0 connecting, 1 open, 2 closed)
  net_connect(p, n) { views(); postMessage({ type: 'net_connect', url: td.decode(u8.slice(p, p + n)) }); Atomics.wait(netHdr, 2, 0, 15000); return Atomics.load(netHdr, 2) === 1 ? 1 : 0; },
  net_send(p, n) { views(); postMessage({ type: 'net_send', line: td.decode(u8.slice(p, p + n)) }); },
  net_recv(out, cap, ms) {
    const end = performance.now() + ms;
    for (;;) {
      const head = Atomics.load(netHdr, 0), tail = Atomics.load(netHdr, 1);
      for (let k = tail; k !== head; k = k + 1 | 0) {
        if (netRing[k >>> 0 & netRing.length - 1] !== 10) continue;
        views(); let n = 0;
        for (let j = tail; j !== k; j = j + 1 | 0) if (n < cap - 1) u8[out + n++] = netRing[j >>> 0 & netRing.length - 1];
        u8[out + n] = 0; Atomics.store(netHdr, 1, k + 1 | 0);
        return 1;
      }
      if (Atomics.load(netHdr, 2) === 2) return -1;
      const left = end - performance.now();
      if (left <= 0) return 0;
      Atomics.wait(netHdr, 0, head, Math.min(left, 100));
    }
  },
  ticks() { return Math.floor(performance.now()) >>> 0; },
  audio_open(rate) { postMessage({ type: 'audio', rate }); return 1; },
  audio_queued() { return Atomics.load(auHdr, 0) - Atomics.load(auHdr, 1); },
  audio_write(p, n) {
    views(); const w = Atomics.load(auHdr, 0), cap = auRing.length / 2;
    const src = new Int16Array(mem.buffer, p, n * 2);
    for (let i = 0; i < n; i++) { const k = ((w + i) % cap) * 2; auRing[k] = src[2 * i]; auRing[k + 1] = src[2 * i + 1]; }
    Atomics.store(auHdr, 0, w + n);
  },
};

// ---------------- start ----------------
onmessage = async (ev) => {
  const m = ev.data;
  if (m.type !== 'start') return;
  ({ fb, fbHdr, inRing, inHdr, auRing, auHdr, viewHdr, netRing, netHdr } = m.shared);
  sleepCell = new Int32Array(new SharedArrayBuffer(4));
  put('/game', { dir: true }); put('/meta', { dir: true });
  const index = [];
  if (m.files) {                       // picked folder: [{ rel, file }]
    for (const { rel, file } of m.files) {
      const parts = rel.split('/');
      for (let i = 1; i < parts.length; i++) { const d = '/game/' + parts.slice(0, i).join('/'); if (!nodes.has(d)) { put(d, { dir: true }); index.push('d ' + parts.slice(0, i).join('/')); } }
      put('/game/' + rel, fileNode(file)); index.push(`f ${file.size} ${rel}`);
    }
  } else {                             // dev: the local server lists and serves the game folder
    const list = await (await fetch('/gamefiles')).json();
    for (const [rel, size] of list) {
      if (size < 0) { put('/game/' + rel, { dir: true }); index.push('d ' + rel); }
      else { put('/game/' + rel, httpNode('/game/' + rel.split('/').map(encodeURIComponent).join('/'), size)); index.push(`f ${size} ${rel}`); }
    }
  }
  // A folder picker leaves out empty folders, and the game saves into save\ without creating it.
  const addDir = (p) => {               // p = '/game/...': creates it and any missing parents
    const parts = p.split('/');
    for (let i = 3; i <= parts.length; i++) { const d = parts.slice(0, i).join('/'); if (!find(d)) { put(d, { dir: true }); index.push('d ' + d.slice(6)); } }
  };
  addDir('/game/save');
  for (const [p, data] of m.saved || []) {   // what the game wrote in earlier sessions ('dir' = a folder)
    if (!p.startsWith('/game/')) continue;
    if (data === 'dir') { addDir(p); continue; }
    addDir(p.slice(0, p.lastIndexOf('/')));
    if (!find(p)) index.push(`f ${data.length} ${p.slice(6)}`);
    put(find(p) ? find(p).path : p, { data, size: data.length });
  }
  const ix = te.encode(index.join('\n') + '\n');
  put('/meta/index.txt', { data: ix, size: ix.length });
  postMessage({ type: 'log', text: `${index.length} game files` });

  fds.length = 0; fds.push({}, {}, {});
  for (const d of PREOPENS) fds.push({ dir: d, preopen: true });
  args = ['dkrt', '/game', ...(m.args || [])];
  if (m.nodkws) args.push('-nodkws');
  env = Object.assign({ DKRT_INDEX: '/meta/index.txt' }, m.env || {});
  // a captured program image in the game folder: standalone (no dkreign.exe, no x86 interpreter)
  if (find('/game/dkrt_image.bin')) env = Object.assign({ DKRT_IMAGE: '/game/dkrt_image.bin', DKRT_STRICT: '1' }, env);

  // the packaged game ships the program compressed
  const program = m.packed
    ? fetch('dkrt.wasm.z').then((r) => new Response(r.body.pipeThrough(new DecompressionStream('deflate')), { headers: { 'Content-Type': 'application/wasm' } }))
    : fetch(m.wasm || 'dkrt.wasm');
  const { instance } = await WebAssembly.instantiateStreaming(program, { wasi_snapshot_preview1: wasi, host, gl: glImports() });
  mem = instance.exports.memory;
  postMessage({ type: 'started' });
  try { await (canYield ? WebAssembly.promising(instance.exports._start) : instance.exports._start)(); flushDirty(); postMessage({ type: 'exit', code: 0 }); }
  catch (e) { flushDirty(); if (e instanceof Exit) postMessage({ type: 'exit', code: e.code }); else { postMessage({ type: 'log', text: 'crash: ' + e.stack }); postMessage({ type: 'exit', code: -1 }); } }
};
