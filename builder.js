// The build itself, shared by the page's worker (worker.js) and the command-line test (test_node.mjs).
// Everything happens in Pyodide's in-memory file system, with the project laid out at its root:
//   /tools, /re_tools        the Python asset extractor
//   /assets, /filesystem     what the extractor writes, and the converted files (as on a normal build)
//   /build                   the prebuilt game code, and the finished ROM
import { WasiEmfs } from './wasi_emfs.js';

export const TOOL_NAMES = ['mksprite', 'mkasset', 'gltf_to_t3d', 'audioconv64', 'mkdfs', 'n64tool', 'ed64romconfig'];

// Shares of the progress bar for each stage (they add up to 1).
const SHARE_EXTRACT = 0.45, SHARE_CONVERT = 0.53, SHARE_PACK = 0.02;

// A set of helper workers (helper.js). spawn() makes one worker: {post(msg, transfer), onMessage(fn), stop()}.
export class Pool {
  constructor(spawn, count, tools) {
    this.free = [];
    this.waiting = [];
    this.jobs = new Map();
    this.nextId = 1;
    this.workers = [];
    for (let i = 0; i < count; i++) {
      const w = spawn();
      w.onMessage((m) => this.finished(w, m));
      w.post({ type: 'init', tools });
      this.workers.push(w);
      this.free.push(w);
    }
  }

  get size() { return this.workers.length; }
  get busy() { return this.jobs.size + this.waiting.length; }

  run(job) {
    return new Promise((resolve, reject) => {
      job.id = this.nextId++;
      this.waiting.push({ job, resolve, reject });
      this.pump();
    });
  }

  pump() {
    while (this.free.length && this.waiting.length) {
      const w = this.free.pop();
      const t = this.waiting.shift();
      this.jobs.set(t.job.id, t);
      const data = t.job.input[1];
      w.post({ type: 'job', ...t.job }, [data.buffer]);
    }
  }

  finished(w, m) {
    const t = this.jobs.get(m.id);
    this.jobs.delete(m.id);
    this.free.push(w);
    if (m.type === 'done') t.resolve(m.files); else t.reject(new Error(m.message));
    this.pump();
  }

  stop() { for (const w of this.workers) w.stop(); }
}

// The -o folder of a tool's command line.
function outDirOf(args) {
  const i = args.indexOf('-o');
  return i >= 0 ? args[i + 1].replace(/\/$/, '') : null;
}

export async function buildRom({ pyodide, rom, kit, tools, progress, log, extract = true, pool = null }) {
  const FS = pyodide.FS;
  let toolOut = [];
  const runTool = (name, args) => {
    toolOut = [];
    const w = new WasiEmfs(FS, [name, ...args], {
      env: { PWD: '/' },
      stdout: (s) => toolOut.push(s),
      stderr: (s) => toolOut.push(s),
    });
    const code = w.runSync(tools[name]);
    if (code !== 0) {
      throw new Error(`${name} failed (exit code ${code}): ${args.join(' ')}\n${toolOut.slice(-20).join('\n')}`);
    }
  };

  progress(0, 'Unpacking the builder');
  pyodide.unpackArchive(kit, 'zip', { extractDir: '/' });
  FS.mkdirTree('/tmp');
  const plan = JSON.parse(FS.readFile('/plan.json', { encoding: 'utf8' }));
  const extractLines = plan.extractLines || 1;

  // 1. The Python extractor (tools/build_assets.py), exactly as build.sh runs it.
  if (extract) {
  FS.mkdirTree('/rom');
  FS.writeFile('/rom/lsw.nds', rom);
  progress(0, 'Extracting the game data from your ROM');
  let lines = 0;
  pyodide.setStdout({
    batched: (s) => {
      lines++;
      log(s);
      progress(SHARE_EXTRACT * Math.min(lines / extractLines, 1), 'Extracting the game data from your ROM');
    },
  });
  pyodide.setStderr({ batched: (s) => log(s) });
  pyodide.runPython(`
import os, sys, runpy
os.chdir('/')
sys.argv = ['tools/build_assets.py', '/rom/lsw.nds', '/re_tools']
try:
    runpy.run_path('tools/build_assets.py', run_name='__main__')
except SystemExit as e:
    if e.code not in (None, 0):
        raise
`);
  FS.unlink('/rom/lsw.nds');
  }

  // 2. The conversion steps of the Makefile, in the order make runs them (plan.json).
  pyodide.runPython(`
import sys, runpy
sys.path.insert(0, '/tools')
import sdata_share
def plan_py(script, args):
    if script == 'tools/sdata_share.py':
        if args[0] == '--prune':
            sdata_share.prune(args[1])
        else:
            for p in args:
                sdata_share.share(p)
    else:
        sys.argv = [script] + list(args)
        try:
            runpy.run_path(script, run_name='__main__')
        except SystemExit as e:
            if e.code not in (None, 0):
                raise
`);
  const planPy = pyodide.globals.get('plan_py');
  const steps = plan.steps;
  let lastShown = 0, done = 0, failure = null;
  const pending = new Set();
  const show = () => {
    const now = Date.now();
    if (now - lastShown > 250 || done === steps.length) {
      lastShown = now;
      progress(SHARE_EXTRACT + SHARE_CONVERT * done / steps.length, 'Converting the game data for the N64');
    }
  };
  const settle = async (all) => {
    while (pending.size && (all || pool.busy >= pool.size * 2)) await Promise.race(pending);
    if (failure) throw failure;
  };
  // One tool on one file can run in a helper worker: everything but the model converter (it reads the
  // models' textures too). Its result is written back here when it arrives.
  const offload = (s, next) => {
    if (!pool || s[0] !== 'tool' || s[1] === 'gltf_to_t3d') return 0;
    const args = s[2], input = args[args.length - 1], outDir = outDirOf(args);
    if (!outDir || !FS.analyzePath('/' + input).exists) return 0;
    let mv = null, used = 1;
    if (s[1] === 'mkasset') {
      if (!next || next[0] !== 'mv') return 0;
      mv = [next[1], next[2]];
      used = 2;
    }
    const job = { input: [input, FS.readFile('/' + input)], tool: s[1], args, outDir, mv };
    const p = pool.run(job).then((files) => {
      for (const [path, data] of files) {
        const full = '/' + path;
        FS.mkdirTree(full.slice(0, full.lastIndexOf('/')) || '/');
        FS.writeFile(full, data);
      }
      done += used;
      show();
    }, (e) => { failure = failure || e; }).finally(() => pending.delete(p));
    pending.add(p);
    return used;
  };
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    const n = offload(s, steps[i + 1]);
    if (n) {
      i += n - 1;
      await settle(false);
      continue;
    }
    if (s[0] === 'py' && s[1] !== 'tools/sdata_share.py' || (s[0] === 'py' && s[2][0] === '--prune')) {
      if (pool) await settle(true);
    }
    switch (s[0]) {
      case 'tool': runTool(s[1], s[2]); break;
      case 'py': planPy(s[1], pyodide.toPy(s[2])); break;
      case 'mkdir': for (const d of s[1]) FS.mkdirTree('/' + d); break;
      case 'mv': {
        const dst = FS.analyzePath('/' + s[2]).exists && FS.isDir(FS.stat('/' + s[2]).mode)
          ? '/' + s[2] + '/' + s[1].split('/').pop() : '/' + s[2];
        if (FS.analyzePath(dst).exists) FS.unlink(dst);
        FS.rename('/' + s[1], dst);
        break;
      }
      case 'touch': FS.writeFile('/' + s[1], new Uint8Array(0)); break;
      default: throw new Error('unknown plan step ' + s[0]);
    }
    done++;
    show();
    if (pool && (i & 31) === 0) await new Promise((r) => setTimeout(r, 0));
  }
  if (pool) await settle(true);
  planPy.destroy();

  // 3. The ROM: the file system image, then the game code, the image, and the symbol table (n64.mk's z64 rule).
  progress(SHARE_EXTRACT + SHARE_CONVERT, 'Putting the N64 ROM together');
  runTool('mkdfs', ['build/LegoStarWars64.dfs', 'filesystem']);
  runTool('n64tool', ['--toc', '--title', 'LegoStarWars64', '--category', 'N', '--output', 'build/LegoStarWars64.z64',
    '--align', '256', 'build/LegoStarWars64.elf.stripped', 'build/LegoStarWars64.elf.sym',
    'build/LegoStarWars64.dfs', 'build/LegoStarWars64.msym']);
  runTool('ed64romconfig', ['--savetype', 'eeprom4k', '--expansionpak', 'unspecified', '--regionfree',
    'build/LegoStarWars64.z64']);
  const z64 = FS.readFile('/build/LegoStarWars64.z64');
  progress(SHARE_EXTRACT + SHARE_CONVERT + SHARE_PACK, 'Done');
  return z64;
}
