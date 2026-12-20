// Client-side Web Worker: compiles Keel -> WebAssembly 1.0 MVP via self-hosted wasm32-wasip1
// and executes the resulting .wasm bytes natively in the browser's WebAssembly engine.

importScripts("./keel_compiler.js");

let hostModulePromise = null;
function getHostModule() {
  if (!hostModulePromise) {
    hostModulePromise = import("./keel_wasm_host.mjs");
  }
  return hostModulePromise;
}

function base64ToUint8Array(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

self.onmessage = async (event) => {
  const msg = event.data;
  if (!msg || typeof msg !== "object") return;

  const { id, rev = 0, type, source = "playground.keel", code = "", phase = "ir" } = msg;

  try {
    if (!self.KeelCompiler) {
      throw new Error("KeelCompiler failed to initialize in worker.");
    }

    if (type === "check") {
      const t0 = performance.now();
      const checked = JSON.parse(self.KeelCompiler.check(source, code));
      const checkMs = performance.now() - t0;
      self.postMessage({
        id,
        rev,
        type: "check",
        checkMs,
        ...checked,
      });
      return;
    }

    if (type === "repl") {
      const t0 = performance.now();
      const decls = typeof msg.decls === "string" ? msg.decls : "";
      const compiled = JSON.parse(self.KeelCompiler.compileRepl(source, decls, code));
      const compileMs = performance.now() - t0;

      if (!compiled.ok) {
        self.postMessage({
          id,
          type: "repl",
          ok: false,
          compileMs,
          diagnostic: compiled.diagnostic,
        });
        return;
      }

      if (compiled.kind === "empty" || compiled.kind === "decl") {
        self.postMessage({
          id,
          type: "repl",
          ok: true,
          kind: compiled.kind,
          decl: compiled.decl || "",
          compileMs,
          wasmByteLength: compiled.wasmBytes || 0,
          ctfeDbg: compiled.ctfeDbg || [],
        });
        return;
      }

      const wasmBytes = base64ToUint8Array(compiled.wasmBase64);
      const { runKeelWasm } = await getHostModule();
      const t1 = performance.now();
      const result = await runKeelWasm(wasmBytes, {
        captureOutput: true,
        maxOutputBytes: 1024 * 1024,
        stdin: typeof msg.stdin === "string" ? msg.stdin : null,
      });
      const runMs = performance.now() - t1;

      self.postMessage({
        id,
        type: "repl",
        ok: true,
        kind: compiled.kind,
        inferredType: compiled.inferredType || "",
        compileMs,
        runMs,
        wasmByteLength: compiled.wasmBytes,
        ctfeDbg: compiled.ctfeDbg || [],
        result,
      });
      return;
    }

    if (type === "run") {
      const t0 = performance.now();
      const compiled = JSON.parse(self.KeelCompiler.compile(source, code));
      const compileMs = performance.now() - t0;

      if (!compiled.ok) {
        self.postMessage({
          id,
          rev,
          type: "run",
          ok: false,
          compileMs,
          diagnostic: compiled.diagnostic,
        });
        return;
      }

      const wasmBytes = base64ToUint8Array(compiled.wasmBase64);
      const { runKeelWasm } = await getHostModule();
      const t1 = performance.now();
      const result = await runKeelWasm(wasmBytes, {
        captureOutput: true,
        maxOutputBytes: 1024 * 1024,
        stdin: typeof msg.stdin === "string" ? msg.stdin : null,
      });
      const runMs = performance.now() - t1;

      self.postMessage({
        id,
        rev,
        type: "run",
        ok: true,
        compileMs,
        runMs,
        wasmByteLength: compiled.wasmBytes,
        ctfeDbg: compiled.ctfeDbg || [],
        hovers: compiled.hovers || [],
        result,
      });
      return;
    }

    if (type === "dump") {
      const t0 = performance.now();
      if (phase === "syntax") {
        const syntaxData = JSON.parse(self.KeelCompiler.exportSyntax(source, code));
        const dumpMs = performance.now() - t0;
        self.postMessage({
          id,
          rev,
          type: "dump",
          phase,
          dumpMs,
          ok: true,
          syntaxData,
          text: JSON.stringify(syntaxData, null, 2),
        });
        return;
      }
      if (phase === "suggest") {
        const suggested = JSON.parse(self.KeelCompiler.suggestSignatures(source, code));
        const dumpMs = performance.now() - t0;
        self.postMessage({
          id,
          rev,
          type: "dump",
          phase,
          dumpMs,
          ...suggested,
        });
        return;
      }
      const dumped = JSON.parse(self.KeelCompiler.dumpPhase(source, phase, code));
      const dumpMs = performance.now() - t0;

      self.postMessage({
        id,
        rev,
        type: "dump",
        phase,
        dumpMs,
        ...dumped,
      });
    }
  } catch (err) {
    self.postMessage({
      id,
      rev,
      type,
      ok: false,
      diagnostic: {
        code: "E_RUNTIME_HOST",
        message: err && err.message ? err.message : String(err),
        formatted: String(err && err.stack ? err.stack : err),
        locations: [],
      },
    });
  }
};
