// A small WASI (preview 1) layer that runs command-line tools compiled to wasm32-wasi on top of an
// Emscripten file system (the one Pyodide uses), so the tools and the Python code share the same files.
// Only "/" is offered to the tool (file descriptor 3); every path the tool opens resolves under it.

const ESUCCESS = 0, EBADF = 8, EEXIST = 20, EINVAL = 28, EIO = 29, EISDIR = 31, ENOENT = 44, ENOSYS = 52,
  ENOTDIR = 54, ENOTEMPTY = 55;
const FT_UNKNOWN = 0, FT_CHAR = 2, FT_DIR = 3, FT_FILE = 4;
const O_CREAT = 1, O_DIRECTORY = 2, O_EXCL = 4, O_TRUNC = 8;
const FD_APPEND = 1;
const RIGHTS_ALL = 0x1fffffffn;

class ExitError {
  constructor(code) { this.code = code; }
}

function errnoOf(e) {
  if (e && typeof e.errno === 'number') {
    // Emscripten keeps the same errno numbering as WASI (both come from musl's list)
    return e.errno;
  }
  return EIO;
}

export class WasiEmfs {
  constructor(FS, args, { stdout = () => {}, stderr = () => {}, env = {} } = {}) {
    this.FS = FS;
    this.args = args;
    this.env = Object.entries(env).map(([k, v]) => `${k}=${v}`);
    this.out = { 1: stdout, 2: stderr };
    this.lineBuf = { 1: '', 2: '' };
    this.fds = new Map();
    this.fds.set(3, { dir: true, path: '/', preopen: '/' });
    this.nextFd = 4;
    this.mem = null;
    this.dec = new TextDecoder();
    this.enc = new TextEncoder();
  }

  view() { return new DataView(this.mem.buffer); }
  bytes() { return new Uint8Array(this.mem.buffer); }
  str(ptr, len) { return this.dec.decode(this.bytes().subarray(ptr, ptr + len)); }

  resolve(dirfd, ptr, len) {
    const d = this.fds.get(dirfd);
    if (!d || !d.dir) return null;
    const rel = this.str(ptr, len);
    const parts = (rel.startsWith('/') ? rel : d.path + '/' + rel).split('/');
    const out = [];
    for (const p of parts) {
      if (p === '' || p === '.') continue;
      if (p === '..') out.pop(); else out.push(p);
    }
    return '/' + out.join('/');
  }

  flush(fd) {
    if (this.lineBuf[fd]) { this.out[fd](this.lineBuf[fd]); this.lineBuf[fd] = ''; }
  }

  writeOut(fd, data) {
    this.lineBuf[fd] += this.dec.decode(data, { stream: true });
    let i;
    while ((i = this.lineBuf[fd].indexOf('\n')) >= 0) {
      this.out[fd](this.lineBuf[fd].slice(0, i));
      this.lineBuf[fd] = this.lineBuf[fd].slice(i + 1);
    }
  }

  filestat(ptr, st) {
    const v = this.view();
    const ft = this.FS.isDir(st.mode) ? FT_DIR : this.FS.isFile(st.mode) ? FT_FILE : FT_UNKNOWN;
    v.setBigUint64(ptr, BigInt(st.dev || 0), true);
    v.setBigUint64(ptr + 8, BigInt(st.ino || 0), true);
    v.setUint8(ptr + 16, ft);
    v.setBigUint64(ptr + 24, BigInt(st.nlink || 1), true);
    v.setBigUint64(ptr + 32, BigInt(st.size || 0), true);
    const ns = (t) => BigInt(Math.floor((t instanceof Date ? t.getTime() : Number(t || 0)))) * 1000000n;
    v.setBigUint64(ptr + 40, ns(st.atime), true);
    v.setBigUint64(ptr + 48, ns(st.mtime), true);
    v.setBigUint64(ptr + 56, ns(st.ctime), true);
  }

  imports() {
    const self = this, FS = this.FS;
    const w = {
      args_sizes_get(argc, bufSize) {
        const v = self.view();
        v.setUint32(argc, self.args.length, true);
        v.setUint32(bufSize, self.args.reduce((n, a) => n + self.enc.encode(a).length + 1, 0), true);
        return ESUCCESS;
      },
      args_get(argv, buf) {
        const v = self.view(), b = self.bytes();
        for (const a of self.args) {
          const e = self.enc.encode(a);
          v.setUint32(argv, buf, true); argv += 4;
          b.set(e, buf); b[buf + e.length] = 0; buf += e.length + 1;
        }
        return ESUCCESS;
      },
      environ_sizes_get(cnt, bufSize) {
        const v = self.view();
        v.setUint32(cnt, self.env.length, true);
        v.setUint32(bufSize, self.env.reduce((n, a) => n + self.enc.encode(a).length + 1, 0), true);
        return ESUCCESS;
      },
      environ_get(envp, buf) {
        const v = self.view(), b = self.bytes();
        for (const a of self.env) {
          const e = self.enc.encode(a);
          v.setUint32(envp, buf, true); envp += 4;
          b.set(e, buf); b[buf + e.length] = 0; buf += e.length + 1;
        }
        return ESUCCESS;
      },
      clock_time_get(id, prec, out) {
        const t = id === 0 ? BigInt(Date.now()) * 1000000n : BigInt(Math.round(performance.now() * 1e6));
        self.view().setBigUint64(out, t, true);
        return ESUCCESS;
      },
      proc_exit(code) { throw new ExitError(code); },
      fd_prestat_get(fd, out) {
        const d = self.fds.get(fd);
        if (!d || !d.preopen) return EBADF;
        const v = self.view();
        v.setUint8(out, 0);
        v.setUint32(out + 4, self.enc.encode(d.preopen).length, true);
        return ESUCCESS;
      },
      fd_prestat_dir_name(fd, ptr, len) {
        const d = self.fds.get(fd);
        if (!d || !d.preopen) return EBADF;
        self.bytes().set(self.enc.encode(d.preopen).subarray(0, len), ptr);
        return ESUCCESS;
      },
      fd_fdstat_get(fd, out) {
        const v = self.view();
        let ft = FT_UNKNOWN, flags = 0;
        if (fd <= 2) ft = FT_CHAR;
        else {
          const d = self.fds.get(fd);
          if (!d) return EBADF;
          ft = d.dir ? FT_DIR : FT_FILE;
          flags = d.append ? FD_APPEND : 0;
        }
        v.setUint8(out, ft);
        v.setUint16(out + 2, flags, true);
        v.setBigUint64(out + 8, RIGHTS_ALL, true);
        v.setBigUint64(out + 16, RIGHTS_ALL, true);
        return ESUCCESS;
      },
      fd_fdstat_set_flags(fd, flags) {
        const d = self.fds.get(fd);
        if (!d) return fd <= 2 ? ESUCCESS : EBADF;
        d.append = (flags & FD_APPEND) !== 0;
        return ESUCCESS;
      },
      fd_filestat_get(fd, out) {
        if (fd <= 2) { self.view().setUint8(out + 16, FT_CHAR); return ESUCCESS; }
        const d = self.fds.get(fd);
        if (!d) return EBADF;
        try { self.filestat(out, d.dir ? FS.stat(d.path) : FS.fstat(d.stream.fd)); } catch (e) { return errnoOf(e); }
        return ESUCCESS;
      },
      path_filestat_get(dirfd, flags, ptr, len, out) {
        const p = self.resolve(dirfd, ptr, len);
        if (p === null) return EBADF;
        try { self.filestat(out, FS.stat(p)); } catch (e) { return errnoOf(e); }
        return ESUCCESS;
      },
      path_open(dirfd, dirflags, ptr, len, oflags, rightsBase, rightsInh, fdflags, outFd) {
        const p = self.resolve(dirfd, ptr, len);
        if (p === null) return EBADF;
        let st = null;
        try { st = FS.stat(p); } catch (e) { st = null; }
        if (st && (oflags & O_CREAT) && (oflags & O_EXCL)) return EEXIST;
        if (st && FS.isDir(st.mode)) {
          if (oflags & (O_CREAT | O_TRUNC)) return EISDIR;
          const fd = self.nextFd++;
          self.fds.set(fd, { dir: true, path: p });
          self.view().setUint32(outFd, fd, true);
          return ESUCCESS;
        }
        if (oflags & O_DIRECTORY) return st ? ENOTDIR : ENOENT;
        if (!st && !(oflags & O_CREAT)) return ENOENT;
        let flags = 'r+';
        if (!st || (oflags & O_TRUNC)) flags = 'w+';
        let stream;
        try { stream = FS.open(p, flags); } catch (e) {
          try { stream = FS.open(p, 'r'); } catch (e2) { return errnoOf(e2); }
        }
        const fd = self.nextFd++;
        self.fds.set(fd, { dir: false, path: p, stream, append: (fdflags & FD_APPEND) !== 0 });
        self.view().setUint32(outFd, fd, true);
        return ESUCCESS;
      },
      fd_close(fd) {
        const d = self.fds.get(fd);
        if (!d) return fd <= 2 ? ESUCCESS : EBADF;
        if (d.preopen) return ESUCCESS;
        if (d.stream) { try { FS.close(d.stream); } catch (e) { /* already closed */ } }
        self.fds.delete(fd);
        return ESUCCESS;
      },
      fd_read(fd, iovs, n, outN) {
        if (fd === 0) { self.view().setUint32(outN, 0, true); return ESUCCESS; }
        const d = self.fds.get(fd);
        if (!d || d.dir) return EBADF;
        const v = self.view();
        let total = 0;
        try {
          for (let i = 0; i < n; i++) {
            const ptr = v.getUint32(iovs + i * 8, true), len = v.getUint32(iovs + i * 8 + 4, true);
            const got = FS.read(d.stream, self.bytes(), ptr, len);
            total += got;
            if (got < len) break;
          }
        } catch (e) { return errnoOf(e); }
        self.view().setUint32(outN, total, true);
        return ESUCCESS;
      },
      fd_write(fd, iovs, n, outN) {
        const v = self.view();
        let total = 0;
        if (fd === 1 || fd === 2) {
          for (let i = 0; i < n; i++) {
            const ptr = v.getUint32(iovs + i * 8, true), len = v.getUint32(iovs + i * 8 + 4, true);
            self.writeOut(fd, self.bytes().slice(ptr, ptr + len));
            total += len;
          }
          v.setUint32(outN, total, true);
          return ESUCCESS;
        }
        const d = self.fds.get(fd);
        if (!d || d.dir) return EBADF;
        try {
          if (d.append) FS.llseek(d.stream, 0, 2);
          for (let i = 0; i < n; i++) {
            const ptr = v.getUint32(iovs + i * 8, true), len = v.getUint32(iovs + i * 8 + 4, true);
            total += FS.write(d.stream, self.bytes(), ptr, len);
          }
        } catch (e) { return errnoOf(e); }
        self.view().setUint32(outN, total, true);
        return ESUCCESS;
      },
      fd_seek(fd, offset, whence, out) {
        const d = self.fds.get(fd);
        if (!d || d.dir) return EBADF;
        let pos;
        try { pos = FS.llseek(d.stream, Number(offset), whence); } catch (e) { return errnoOf(e); }
        self.view().setBigUint64(out, BigInt(pos), true);
        return ESUCCESS;
      },
      fd_tell(fd, out) {
        const d = self.fds.get(fd);
        if (!d || d.dir) return EBADF;
        self.view().setBigUint64(out, BigInt(d.stream.position), true);
        return ESUCCESS;
      },
      fd_readdir(fd, buf, bufLen, cookie, outUsed) {
        const d = self.fds.get(fd);
        if (!d || !d.dir) return EBADF;
        if (!d.entries || cookie === 0n) {
          try {
            d.entries = FS.readdir(d.path).map((name) => {
              let ft = FT_UNKNOWN, ino = 0;
              try {
                const st = FS.stat(d.path === '/' ? '/' + name : d.path + '/' + name);
                ft = FS.isDir(st.mode) ? FT_DIR : FS.isFile(st.mode) ? FT_FILE : FT_UNKNOWN;
                ino = st.ino || 0;
              } catch (e) { ft = FT_UNKNOWN; }
              return { name: self.enc.encode(name), ft, ino };
            });
          } catch (e) { return errnoOf(e); }
        }
        const v = self.view(), b = self.bytes();
        let used = 0;
        for (let i = Number(cookie); i < d.entries.length; i++) {
          const e = d.entries[i];
          const head = new Uint8Array(24), hv = new DataView(head.buffer);
          hv.setBigUint64(0, BigInt(i + 1), true);
          hv.setBigUint64(8, BigInt(e.ino), true);
          hv.setUint32(16, e.name.length, true);
          hv.setUint8(20, e.ft);
          const rec = new Uint8Array(24 + e.name.length);
          rec.set(head); rec.set(e.name, 24);
          const take = Math.min(rec.length, bufLen - used);
          b.set(rec.subarray(0, take), buf + used);
          used += take;
          if (used >= bufLen) break;
        }
        v.setUint32(outUsed, used, true);
        return ESUCCESS;
      },
      path_create_directory(dirfd, ptr, len) {
        const p = self.resolve(dirfd, ptr, len);
        if (p === null) return EBADF;
        try { FS.mkdir(p); } catch (e) { return errnoOf(e); }
        return ESUCCESS;
      },
      path_remove_directory(dirfd, ptr, len) {
        const p = self.resolve(dirfd, ptr, len);
        if (p === null) return EBADF;
        try { FS.rmdir(p); } catch (e) { return errnoOf(e); }
        return ESUCCESS;
      },
      path_unlink_file(dirfd, ptr, len) {
        const p = self.resolve(dirfd, ptr, len);
        if (p === null) return EBADF;
        try { FS.unlink(p); } catch (e) { return errnoOf(e); }
        return ESUCCESS;
      },
      path_rename(fd1, p1, l1, fd2, p2, l2) {
        const a = self.resolve(fd1, p1, l1), b = self.resolve(fd2, p2, l2);
        if (a === null || b === null) return EBADF;
        try { FS.rename(a, b); } catch (e) { return errnoOf(e); }
        return ESUCCESS;
      },
    };
    const missing = new Proxy(w, {
      get(target, name) {
        if (name in target) return target[name];
        return () => ENOSYS;
      },
    });
    return { wasi_snapshot_preview1: missing };
  }

  // Runs the tool's _start; returns its exit code.
  async run(module) {
    return this.start(await WebAssembly.instantiate(module, this.imports()));
  }

  // The same, without waiting (a compiled WebAssembly.Module, instantiated on the spot).
  runSync(module) {
    return this.start(new WebAssembly.Instance(module, this.imports()));
  }

  start(inst) {
    this.mem = inst.exports.memory;
    let code = 0;
    try {
      inst.exports._start();
    } catch (e) {
      if (e instanceof ExitError) code = e.code;
      else { this.flush(1); this.flush(2); throw e; }
    }
    this.flush(1); this.flush(2);
    for (const [fd, d] of this.fds) if (d.stream) { try { this.FS.close(d.stream); } catch (e) { /* closed */ } }
    return code;
  }
}

export { EINVAL, ENOTEMPTY };
