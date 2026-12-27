// Runs the build off the page's main thread, so the page stays responsive for the whole build.
import { loadPyodide } from './pyodide/pyodide.mjs';
import { buildRom, TOOL_NAMES, Pool } from './builder.js';

const post = (msg, transfer) => self.postMessage(msg, transfer || []);

self.onmessage = async (ev) => {
  const { rom, version } = ev.data;
  try {
    post({ type: 'progress', value: 0, stage: 'Loading the builder' });
    const base = new URL('./', import.meta.url);
    const [pyodide, kit, tools] = await Promise.all([
      loadPyodide({ indexURL: new URL('pyodide/', base).href, env: { PYTHONHASHSEED: '0', HOME: '/' } }),
      fetch(new URL(`kit/kit-${version}.zip`, base)).then((r) => {
        if (!r.ok) throw new Error('Could not download the builder files.');
        return r.arrayBuffer();
      }),
      Promise.all(TOOL_NAMES.map((n) => WebAssembly.compileStreaming(fetch(new URL(`tools/${n}.wasm`, base)))))
        .then((mods) => Object.fromEntries(TOOL_NAMES.map((n, i) => [n, mods[i]]))),
    ]);
    await pyodide.loadPackage(['numpy', 'pillow'], { messageCallback: () => {} });
    const helpers = Math.max(1, Math.min(6, navigator.hardwareConcurrency || 2));
    const pool = new Pool(() => {
      const w = new Worker(new URL('helper.js', base), { type: 'module' });
      return { post: (m, t) => w.postMessage(m, t), onMessage: (fn) => { w.onmessage = (e) => fn(e.data); }, stop: () => w.terminate() };
    }, helpers, tools);
    const z64 = await buildRom({
      pyodide,
      rom: new Uint8Array(rom),
      kit,
      tools,
      progress: (value, stage) => post({ type: 'progress', value, stage }),
      log: (line) => post({ type: 'log', line }),
      pool,
    });
    pool.stop();
    const out = z64.slice().buffer;
    post({ type: 'done', rom: out }, [out]);
  } catch (e) {
    post({ type: 'error', message: String(e && e.message ? e.message : e) });
  }
};
