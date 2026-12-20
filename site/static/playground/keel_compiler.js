// Self-hosted Keel compiler WASI preview1 shim for Browser Web Workers and Node.js.
// Loads ./keel_compiler.wasm (compiled from Keel via --target wasm32-wasip1)
// and exposes the synchronous global KeelCompiler API.
(function (globalScope) {
  "use strict";

  const ERRNO_SUCCESS = 0;
  const ERRNO_BADF = 8;
  const ERRNO_NOSYS = 52;
  const FILETYPE_CHARACTER_DEVICE = 2;

  const textEncoder = new TextEncoder();
  const textDecoder = new TextDecoder("utf-8");

  let cachedModule = null;

  function loadWasmBytesSync() {
    if (typeof process !== "undefined" && process.versions && process.versions.node) {
      const fs =
        typeof process.getBuiltinModule === "function"
          ? process.getBuiltinModule("fs")
          : typeof require === "function"
            ? require("fs")
            : null;
      const pathMod =
        typeof process.getBuiltinModule === "function"
          ? process.getBuiltinModule("path")
          : typeof require === "function"
            ? require("path")
            : null;
      if (fs) {
        const candidates = [];
        if (typeof __dirname === "string" && pathMod) {
          candidates.push(pathMod.join(__dirname, "keel_compiler.wasm"));
        }
        if (process.argv && process.argv.length > 1 && pathMod) {
          for (let i = 1; i < process.argv.length; i++) {
            const arg = process.argv[i];
            if (typeof arg === "string" && arg.endsWith("keel_compiler.js")) {
              candidates.push(pathMod.join(pathMod.dirname(arg), "keel_compiler.wasm"));
            }
          }
        }
        candidates.push("./playground/keel_compiler.wasm");
        candidates.push("../playground/keel_compiler.wasm");
        candidates.push("./keel_compiler.wasm");
        for (const p of candidates) {
          if (fs.existsSync(p)) {
            return fs.readFileSync(p);
          }
        }
        throw new Error("keel_compiler.wasm not found (checked " + candidates.join(", ") + ")");
      }
    }
    if (typeof XMLHttpRequest !== "undefined") {
      const url =
        typeof self !== "undefined" && self.location && self.location.href
          ? new URL("./keel_compiler.wasm", self.location.href).href
          : "./keel_compiler.wasm";
      const xhr = new XMLHttpRequest();
      xhr.open("GET", url, false);
      xhr.responseType = "arraybuffer";
      xhr.send(null);
      if (xhr.status >= 200 && xhr.status < 300 && xhr.response) {
        return new Uint8Array(xhr.response);
      }
      throw new Error("Failed to fetch " + url + " (HTTP " + xhr.status + ")");
    }
    throw new Error("Unsupported environment: cannot load keel_compiler.wasm synchronously");
  }

  function getWasmModule() {
    if (!cachedModule) {
      cachedModule = new WebAssembly.Module(loadWasmBytesSync());
    }
    return cachedModule;
  }

  function concatChunks(chunks) {
    let total = 0;
    for (let i = 0; i < chunks.length; i++) total += chunks[i].length;
    const out = new Uint8Array(total);
    let offset = 0;
    for (let i = 0; i < chunks.length; i++) {
      out.set(chunks[i], offset);
      offset += chunks[i].length;
    }
    return out;
  }

  function runWasiRequest(reqObj) {
    const mod = getWasmModule();
    const stdinBytes = textEncoder.encode(JSON.stringify(reqObj));
    let stdinPos = 0;
    const stdoutChunks = [];
    const stderrChunks = [];
    const argv0 = textEncoder.encode("keel_playground_compiler\0");

    let memory = null;
    const view = () => new DataView(memory.buffer);
    const bytes = () => new Uint8Array(memory.buffer);

    const wasi = {
      args_sizes_get(argcPtr, argvBufSizePtr) {
        const dv = view();
        dv.setUint32(argcPtr, 1, true);
        dv.setUint32(argvBufSizePtr, argv0.length, true);
        return ERRNO_SUCCESS;
      },
      args_get(argvPtr, argvBufPtr) {
        const dv = view();
        dv.setUint32(argvPtr, argvBufPtr, true);
        bytes().set(argv0, argvBufPtr);
        return ERRNO_SUCCESS;
      },
      environ_sizes_get(countPtr, bufSizePtr) {
        const dv = view();
        dv.setUint32(countPtr, 0, true);
        dv.setUint32(bufSizePtr, 0, true);
        return ERRNO_SUCCESS;
      },
      environ_get(_environPtr, _environBufPtr) {
        return ERRNO_SUCCESS;
      },
      clock_time_get(_clockId, _precision, timePtr) {
        const dv = view();
        const ns = BigInt(Date.now()) * 1000000n;
        dv.setBigUint64(timePtr, ns, true);
        return ERRNO_SUCCESS;
      },
      fd_fdstat_get(fd, statPtr) {
        if (fd < 0 || fd > 2) return ERRNO_BADF;
        const dv = view();
        bytes().fill(0, statPtr, statPtr + 24);
        dv.setUint8(statPtr, FILETYPE_CHARACTER_DEVICE);
        return ERRNO_SUCCESS;
      },
      fd_fdstat_set_flags(_fd, _flags) {
        return ERRNO_SUCCESS;
      },
      fd_filestat_get(_fd, _bufPtr) {
        return ERRNO_BADF;
      },
      fd_prestat_get(_fd, _bufPtr) {
        return ERRNO_BADF;
      },
      fd_prestat_dir_name(_fd, _pathPtr, _pathLen) {
        return ERRNO_BADF;
      },
      fd_close(_fd) {
        return ERRNO_SUCCESS;
      },
      fd_seek(_fd, _offset, _whence, _newOffsetPtr) {
        return ERRNO_BADF;
      },
      fd_readdir(_fd, _bufPtr, _bufLen, _cookie, _bufUsedPtr) {
        return ERRNO_BADF;
      },
      fd_read(fd, iovsPtr, iovsLen, nreadPtr) {
        if (fd !== 0) return ERRNO_BADF;
        const dv = view();
        const mem = bytes();
        let total = 0;
        for (let i = 0; i < iovsLen; i++) {
          const ptr = dv.getUint32(iovsPtr + i * 8, true);
          const len = dv.getUint32(iovsPtr + i * 8 + 4, true);
          const avail = stdinBytes.length - stdinPos;
          if (avail <= 0) break;
          const n = Math.min(len, avail);
          mem.set(stdinBytes.subarray(stdinPos, stdinPos + n), ptr);
          stdinPos += n;
          total += n;
        }
        dv.setUint32(nreadPtr, total, true);
        return ERRNO_SUCCESS;
      },
      fd_write(fd, iovsPtr, iovsLen, nwrittenPtr) {
        if (fd !== 1 && fd !== 2) return ERRNO_BADF;
        const dv = view();
        const mem = bytes();
        let total = 0;
        for (let i = 0; i < iovsLen; i++) {
          const ptr = dv.getUint32(iovsPtr + i * 8, true);
          const len = dv.getUint32(iovsPtr + i * 8 + 4, true);
          if (len > 0) {
            const copy = mem.slice(ptr, ptr + len);
            if (fd === 1) stdoutChunks.push(copy);
            else stderrChunks.push(copy);
            total += len;
          }
        }
        dv.setUint32(nwrittenPtr, total, true);
        return ERRNO_SUCCESS;
      },
      path_create_directory() { return ERRNO_NOSYS; },
      path_filestat_get() { return ERRNO_NOSYS; },
      path_open() { return ERRNO_NOSYS; },
      path_remove_directory() { return ERRNO_NOSYS; },
      path_rename() { return ERRNO_NOSYS; },
      path_unlink_file() { return ERRNO_NOSYS; },
      poll_oneoff() { return ERRNO_NOSYS; },
      proc_exit(code) {
        throw { __wasiExit: true, code: code | 0 };
      },
    };

    const instance = new WebAssembly.Instance(mod, { wasi_snapshot_preview1: wasi });
    memory = instance.exports.memory;
    let exitCode = 0;
    try {
      instance.exports._start();
    } catch (err) {
      if (err && err.__wasiExit) {
        exitCode = err.code;
      } else {
        throw err;
      }
    }
    if (exitCode !== 0) {
      const errText = textDecoder.decode(concatChunks(stderrChunks));
      throw new Error("keel_compiler.wasm exited with code " + exitCode + (errText ? ": " + errText : ""));
    }
    return textDecoder.decode(concatChunks(stdoutChunks));
  }

  const api = {
    version: "1.0.0",
    compile(source, code) {
      return runWasiRequest({ op: "compile", source: String(source), code: String(code) });
    },
    check(source, code) {
      return runWasiRequest({ op: "check", source: String(source), code: String(code) });
    },
    compileRepl(source, decls, code) {
      return runWasiRequest({
        op: "compileRepl",
        source: String(source),
        decls: String(decls),
        code: String(code),
      });
    },
    dumpPhase(source, phase, code) {
      return runWasiRequest({
        op: "dumpPhase",
        source: String(source),
        phase: String(phase),
        code: String(code),
      });
    },
    exportSyntax(source, code) {
      return runWasiRequest({ op: "exportSyntax", source: String(source), code: String(code) });
    },
    suggestSignatures(source, code) {
      return runWasiRequest({ op: "suggestSignatures", source: String(source), code: String(code) });
    },
  };

  globalScope.KeelCompiler = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = { KeelCompiler: api };
  }
})(typeof globalThis !== "undefined" ? globalThis : self);
