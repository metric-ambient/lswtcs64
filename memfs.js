// A minimal in-memory file system with the part of Emscripten's FS interface that WasiEmfs uses.
// The helper workers run one conversion at a time in it.

const S_IFDIR = 0o040000, S_IFREG = 0o100000;

class ErrnoError extends Error {
  constructor(errno) { super('errno ' + errno); this.errno = errno; }
}
const ENOENT = 44, EEXIST = 20, ENOTDIR = 54, EISDIR = 31, ENOTEMPTY = 55;

function norm(p) {
  const out = [];
  for (const part of p.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') out.pop(); else out.push(part);
  }
  return '/' + out.join('/');
}

export class MemFS {
  constructor() {
    this.nodes = new Map([['/', { dir: true, mtime: Date.now(), ino: 1 }]]);
    this.nextIno = 2;
  }

  parent(p) { const i = p.lastIndexOf('/'); return i <= 0 ? '/' : p.slice(0, i); }

  node(p) {
    const n = this.nodes.get(norm(p));
    if (!n) throw new ErrnoError(ENOENT);
    return n;
  }

  isDir(mode) { return (mode & 0o170000) === S_IFDIR; }
  isFile(mode) { return (mode & 0o170000) === S_IFREG; }

  statOf(n) {
    return {
      dev: 1, ino: n.ino, nlink: 1, mode: n.dir ? S_IFDIR | 0o755 : S_IFREG | 0o644,
      size: n.dir ? 4096 : n.size, atime: n.mtime, mtime: n.mtime, ctime: n.mtime,
    };
  }

  stat(p) { return this.statOf(this.node(p)); }
  fstat(fd) { return this.statOf(this.streams.get(fd).node); }

  mkdir(p) {
    p = norm(p);
    if (this.nodes.has(p)) throw new ErrnoError(EEXIST);
    const par = this.nodes.get(this.parent(p));
    if (!par) throw new ErrnoError(ENOENT);
    if (!par.dir) throw new ErrnoError(ENOTDIR);
    this.nodes.set(p, { dir: true, mtime: Date.now(), ino: this.nextIno++ });
  }

  mkdirTree(p) {
    let cur = '';
    for (const part of norm(p).split('/').filter(Boolean)) {
      cur += '/' + part;
      if (!this.nodes.has(cur)) this.mkdir(cur);
    }
  }

  writeFile(p, data) {
    p = norm(p);
    this.mkdirTree(this.parent(p));
    const buf = new Uint8Array(data);
    this.nodes.set(p, { dir: false, data: buf, size: buf.length, mtime: Date.now(), ino: this.nextIno++ });
  }

  readFile(p) {
    const n = this.node(p);
    if (n.dir) throw new ErrnoError(EISDIR);
    return n.data.slice(0, n.size);
  }

  readdir(p) {
    p = norm(p);
    const n = this.node(p);
    if (!n.dir) throw new ErrnoError(ENOTDIR);
    const pre = p === '/' ? '/' : p + '/';
    const names = ['.', '..'];
    for (const k of this.nodes.keys()) {
      if (k !== p && k.startsWith(pre) && !k.slice(pre.length).includes('/')) names.push(k.slice(pre.length));
    }
    return names;
  }

  // Every file under p, as paths relative to p.
  walk(p, rel = '') {
    const out = [];
    for (const name of this.readdir(p)) {
      if (name === '.' || name === '..') continue;
      const full = norm(p + '/' + name), r = rel ? rel + '/' + name : name;
      if (this.nodes.get(full).dir) out.push(...this.walk(full, r)); else out.push(r);
    }
    return out;
  }

  unlink(p) {
    const n = this.node(p);
    if (n.dir) throw new ErrnoError(EISDIR);
    this.nodes.delete(norm(p));
  }

  rmdir(p) {
    p = norm(p);
    const n = this.node(p);
    if (!n.dir) throw new ErrnoError(ENOTDIR);
    if (this.readdir(p).length > 2) throw new ErrnoError(ENOTEMPTY);
    this.nodes.delete(p);
  }

  rename(a, b) {
    a = norm(a); b = norm(b);
    const n = this.node(a);
    if (n.dir) {
      for (const [k, v] of [...this.nodes]) {
        if (k === a || k.startsWith(a + '/')) { this.nodes.delete(k); this.nodes.set(b + k.slice(a.length), v); }
      }
    } else {
      this.nodes.delete(a);
      this.nodes.set(b, n);
    }
  }

  open(p, flags) {
    p = norm(p);
    let n = this.nodes.get(p);
    if (flags[0] === 'w') {
      const par = this.nodes.get(this.parent(p));
      if (!par) throw new ErrnoError(ENOENT);
      if (n && n.dir) throw new ErrnoError(EISDIR);
      n = { dir: false, data: new Uint8Array(4096), size: 0, mtime: Date.now(), ino: n ? n.ino : this.nextIno++ };
      this.nodes.set(p, n);
    } else if (!n) throw new ErrnoError(ENOENT);
    if (!this.streams) { this.streams = new Map(); this.nextFd = 1; }
    const s = { fd: this.nextFd++, node: n, position: 0 };
    this.streams.set(s.fd, s);
    return s;
  }

  close(s) { this.streams.delete(s.fd); }

  read(s, buf, off, len) {
    const n = s.node;
    const got = Math.max(0, Math.min(len, n.size - s.position));
    buf.set(n.data.subarray(s.position, s.position + got), off);
    s.position += got;
    return got;
  }

  write(s, buf, off, len) {
    const n = s.node, end = s.position + len;
    if (end > n.data.length) {
      const grown = new Uint8Array(Math.max(end, n.data.length * 2));
      grown.set(n.data.subarray(0, n.size));
      n.data = grown;
    }
    n.data.set(buf.subarray(off, off + len), s.position);
    s.position = end;
    if (end > n.size) n.size = end;
    n.mtime = Date.now();
    return len;
  }

  llseek(s, off, whence) {
    const base = whence === 0 ? 0 : whence === 1 ? s.position : s.node.size;
    const pos = base + off;
    if (pos < 0) throw new ErrnoError(28);
    s.position = pos;
    return pos;
  }
}
