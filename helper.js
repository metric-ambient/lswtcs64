// A helper worker: runs single conversions (one tool on one input file) in its own memory, so several can run
// at once on computers with more than one processor core.
//   {type: 'init', tools: {name: WebAssembly.Module}}
//   {type: 'job', id, input: [path, bytes], tool, args, outDir, mv: [from, to] | null}
//      -> {type: 'done', id, files: [[path, bytes], ...]} or {type: 'error', id, message}
import { MemFS } from './memfs.js';
import { WasiEmfs } from './wasi_emfs.js';

let tools = null;

export function handle(msg, reply) {
  if (msg.type === 'init') { tools = msg.tools; return; }
  const { id, input, tool, args, outDir, mv } = msg;
  try {
    const fs = new MemFS();
    fs.mkdirTree('/tmp');
    fs.writeFile('/' + input[0], input[1]);
    fs.mkdirTree('/' + outDir);
    const out = [];
    const w = new WasiEmfs(fs, [tool, ...args], { env: { PWD: '/' }, stdout: (s) => out.push(s), stderr: (s) => out.push(s) });
    const code = w.runSync(tools[tool]);
    if (code !== 0) throw new Error(`${tool} failed (exit code ${code}): ${args.join(' ')}\n${out.slice(-20).join('\n')}`);
    if (mv) {
      const from = '/' + mv[0];
      const data = fs.readFile(from);
      reply({ type: 'done', id, files: [[mv[1], data]] }, [data.buffer]);
      return;
    }
    const files = [];
    const transfer = [];
    for (const rel of fs.walk('/' + outDir)) {
      const p = (outDir.endsWith('/') ? outDir : outDir + '/') + rel;
      if (p === input[0]) continue;
      const data = fs.readFile('/' + p);
      files.push([p, data]);
      transfer.push(data.buffer);
    }
    reply({ type: 'done', id, files }, transfer);
  } catch (e) {
    reply({ type: 'error', id, message: String(e && e.message ? e.message : e) });
  }
}

if (typeof self !== 'undefined' && typeof self.postMessage === 'function' && typeof window === 'undefined') {
  self.onmessage = (ev) => handle(ev.data, (m, t) => self.postMessage(m, t || []));
}
