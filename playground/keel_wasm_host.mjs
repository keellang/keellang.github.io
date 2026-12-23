// Keel v0.3 WebAssembly host. Wasm owns control flow within a frame.
// Values, suspended calls, lexical guards and task queues live in this module.
const CONTINUE = -1, DONE = 0, SUSPENDED = 1, PANICKED = 2;
const FAST_DEOPT_SENTINEL = Symbol("fast_deopt");
const I64_MAX = (1n << 63n) - 1n, I64_MIN = -(1n << 63n);
const FNV_OFFSET = 0xcbf29ce484222325n, FNV_PRIME = 0x100000001b3n;
const noSpan = { source: "", start: 0, stop: 0, line: 0, col: 0 };
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const MAX_STDIN_LINE_BYTES = 16 * 1024 * 1024;
const MAX_STDIN_BYTES = 64 * 1024 * 1024;
const MAX_META_BYTES = 64 * 1024 * 1024;
const MAX_JSON_DEPTH = 64;

function checkJsonDepth(bytes, maxDepth) {
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (inStr) {
      if (esc) { esc = false; }
      else if (b === 0x5c) { esc = true; }
      else if (b === 0x22) { inStr = false; }
    } else if (b === 0x22) {
      inStr = true;
    } else if (b === 0x7b || b === 0x5b) {
      depth++;
      if (depth > maxDepth) throw new Error("Keel WASM metadata JSON nesting depth exceeded");
    } else if (b === 0x7d || b === 0x5d) {
      depth--;
      if (depth < 0) throw new Error("invalid Keel WASM metadata");
    }
  }
}

function isWellFormedUtf16(s) {
  if (typeof s.isWellFormed === "function") return s.isWellFormed();
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      if (i + 1 >= s.length) return false;
      const next = s.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return false;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function writeAllSync(fsMod, fd, bytes) {
  let offset = 0;
  while (offset < bytes.length) {
    try {
      const n = fsMod.writeSync(fd, bytes, offset, bytes.length - offset);
      if (n <= 0) return false;
      offset += n;
    } catch (err) {
      if (err && (err.code === "EAGAIN" || err.code === "EINTR")) continue;
      return false;
    }
  }
  return true;
}

// Captured events retain the [stream, string] ABI. Binary writes use one
// code unit per byte so JSON round trips even malformed UTF-8 losslessly.
function binaryString(data) {
  let text = "";
  for (let pos = 0; pos < data.length; pos += 16384) {
    text += String.fromCharCode(...data.subarray(pos, pos + 16384));
  }
  return text;
}

// Node drops environment entries whose names are not valid UTF-8. Linux
// exposes the original bytes for validation, including undecodable names.
function* rawLinuxEnv(fs) {
  if (process.platform !== "linux") return;
  let raw;
  try { raw = fs.readFileSync("/proc/self/environ"); }
  catch { return; } // procfs is optional
  for (let start = 0; start < raw.length;) {
    const nul = raw.indexOf(0, start);
    const end = nul < 0 ? raw.length : nul;
    const entry = raw.subarray(start, end);
    const eq = entry.indexOf(61);
    if (eq > 0 && entry.indexOf("KEEL_RT_") !== 0)
      yield [entry.subarray(0, eq), entry.subarray(eq + 1)];
    start = end + 1;
  }
}

function bytesEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function bytesCompare(a, b) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return a.length === b.length ? 0 : a.length < b.length ? -1 : 1;
}

function ocamlEscapeBytes(bytes) {
  let out = '"';
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (b === 0x22) out += '\\"';
    else if (b === 0x5c) out += "\\\\";
    else if (b === 0x0a) out += "\\n";
    else if (b === 0x0d) out += "\\r";
    else if (b === 0x09) out += "\\t";
    else if (b === 0x08) out += "\\b";
    else if (b >= 0x20 && b <= 0x7e) out += String.fromCharCode(b);
    else out += "\\" + String(b).padStart(3, "0");
  }
  return out + '"';
}

function ocamlFloatString(f) {
  if (Number.isNaN(f)) return "NaN";
  if (f === Infinity) return "+inf";
  if (f === -Infinity) return "-inf";
  if (f === 0) return Object.is(f, -0) ? "-0." : "0.";
  const sign = f < 0 ? "-" : "";
  const abs = Math.abs(f);
  // Exact IEEE-754 dyadic rational -> 12 significant decimal digits with round-half-to-even (C %.12g)
  const bits = BigInt.asUintN(64, floatBits64(abs));
  const rawExp = Number((bits >> 52n) & 0x7ffn);
  const frac = bits & ((1n << 52n) - 1n);
  const mant = rawExp === 0 ? frac : (1n << 52n) | frac;
  const e2 = rawExp === 0 ? -1074 : rawExp - 1075;
  let exp10 = Math.floor(Math.log10(abs));
  const p10 = 11 - exp10;
  let num = mant * (e2 >= 0 ? 1n << BigInt(e2) : 1n) * (p10 >= 0 ? 10n ** BigInt(p10) : 1n);
  let den = (e2 < 0 ? 1n << BigInt(-e2) : 1n) * (p10 < 0 ? 10n ** BigInt(-p10) : 1n);
  const ten11 = 100000000000n;
  const ten12 = 1000000000000n;
  while (num >= ten12 * den) {
    exp10 += 1;
    den *= 10n;
  }
  while (num < ten11 * den) {
    exp10 -= 1;
    num *= 10n;
  }
  let q = num / den;
  const r = num % den;
  const twiceR = r * 2n;
  if (twiceR > den || (twiceR === den && (q & 1n) === 1n)) {
    q += 1n;
  }
  if (q === ten12) {
    q = ten11;
    exp10 += 1;
  }
  let mantissa = q.toString();
  while (mantissa.length > 1 && mantissa.endsWith("0")) {
    mantissa = mantissa.slice(0, -1);
  }
  if (exp10 < -4 || exp10 >= 12) {
    const m = mantissa.length === 1 ? mantissa : mantissa[0] + "." + mantissa.slice(1);
    const eSign = exp10 >= 0 ? "+" : "-";
    const eDigits = String(Math.abs(exp10)).padStart(2, "0");
    return `${sign}${m}e${eSign}${eDigits}`;
  }
  if (exp10 < 0) {
    return `${sign}0.${"0".repeat(-exp10 - 1)}${mantissa}`;
  }
  if (exp10 + 1 >= mantissa.length) {
    return `${sign}${mantissa}${"0".repeat(exp10 + 1 - mantissa.length)}.`;
  }
  return `${sign}${mantissa.slice(0, exp10 + 1)}.${mantissa.slice(exp10 + 1)}`;
}

function fnvByte(h, b) {
  return BigInt.asIntN(64, (h ^ BigInt(b & 0xff)) * FNV_PRIME);
}

function fnvInt64(h, n) {
  let acc = h;
  const u = BigInt.asUintN(64, n);
  for (let i = 0; i < 8; i++) {
    acc = fnvByte(acc, Number((u >> BigInt(i * 8)) & 0xffn));
  }
  return acc;
}

const scratchF64Buf = new ArrayBuffer(16);
const scratchF64Dv = new DataView(scratchF64Buf);
const scratchSimdBufB = new ArrayBuffer(16);
const scratchSimdDvB = new DataView(scratchSimdBufB);
const scratchSimdBufOut = new ArrayBuffer(16);
const scratchSimdDvOut = new DataView(scratchSimdBufOut);
const emptyU8 = new Uint8Array(0);
const BYTE_BIG = Array.from({ length: 256 }, (_, i) => BigInt(i));
const ASCII_RUNES = Array.from({ length: 128 }, (_, i) => Object.freeze({ k: "rune", value: i }));
const makeRune = value => (value >= 0 && value < 128) ? ASCII_RUNES[value] : { k: "rune", value };

function floatBits64(f) {
  scratchF64Dv.setFloat64(0, f, true);
  return scratchF64Dv.getBigInt64(0, true);
}

function bits64ToFloat(bits) {
  scratchF64Dv.setBigInt64(0, bits, true);
  return scratchF64Dv.getFloat64(0, true);
}

// Monomorphic fixed-arity Variant (zero extra items array for 0..3 args) + bounded 0-arg cache
// + optional lazy linear-memory handle (_wPtr/_wLayout/_wRt) for Layer B flat recursive enums.
class Variant {
  constructor(owner, tag, len, a0, a1, a2, rest, wPtr = 0, wLayout = null, wRt = null) {
    this.k = "variant";
    this.owner = owner;
    this.tag = tag;
    this.len = len;
    this.a0 = a0;
    this.a1 = a1;
    this.a2 = a2;
    this.rest = rest;
    this._wPtr = wPtr;
    this._wLayout = wLayout;
    this._wRt = wRt;
  }
}

function wrapWasmEnum(rt, layout, ptr, register = true) {
  ptr = ptr >>> 0;
  if (rt.fastBuf !== rt.memory.buffer) rt.refreshFastViews();
  const bufLen = rt.fastBuf.byteLength;
  if ((ptr & 7) !== 0 || ptr < rt.fastInitBase || ptr + 8 > bufLen) {
    throw new Error("invalid Keel WASM enum handle pointer");
  }
  const tagIdx = rt.fastI32[ptr >> 2];
  if (tagIdx < 0 || tagIdx >= layout.cases.length) {
    throw new Error("invalid Keel WASM enum tag index");
  }
  const c = layout.cases[tagIdx];
  const n = c.types.length;
  if (ptr + 8 + n * 8 > bufLen) {
    throw new Error("Keel WASM enum handle out of memory bounds");
  }
  const v = new Variant(layout.owner, c.tag, n, undefined, undefined, undefined, null, ptr, n === 0 ? null : layout, rt);
  if (register) {
    if (typeof WeakRef !== "undefined") {
      rt.registerLiveEnumHandle(v);
    } else if (n > 0) {
      materializeWasmVariantDeep(v);
    } else {
      v._wPtr = 0;
      v._wRt = null;
    }
  }
  return v;
}

function materializeWasmVariant(v, registerChildren = true) {
  const layout = v._wLayout;
  if (layout === null) return;
  const rt = v._wRt;
  const ptr = v._wPtr >>> 0;
  if (!rt || rt.fastBuf !== rt.memory.buffer) {
    if (!rt) throw new Error("invalid Keel WASM enum handle runtime");
    rt.refreshFastViews();
  }
  const bufLen = rt.fastBuf.byteLength;
  if ((ptr & 7) !== 0 || ptr < rt.fastInitBase || ptr + 8 > bufLen) {
    throw new Error("invalid Keel WASM enum handle pointer");
  }
  const i32 = rt.fastI32, i64 = rt.fastI64, f64 = rt.fastF64;
  const tagIdx = i32[ptr >> 2];
  if (tagIdx < 0 || tagIdx >= layout.cases.length) {
    throw new Error("invalid Keel WASM enum tag index");
  }
  const types = layout.cases[tagIdx].types;
  const n = types.length;
  if (ptr + 8 + n * 8 > bufLen) {
    throw new Error("Keel WASM enum handle out of memory bounds");
  }
  const readField = idx => {
    const off = ptr + 8 + idx * 8;
    const t = types[idx];
    if (t === 0) return i64[off >> 3];
    if (t === 1) return f64[off >> 3];
    if (t === 2) return i32[off >> 2] !== 0;
    if (t === 3) return makeRune(i32[off >> 2]);
    if (t === 4) return unit;
    return wrapWasmEnum(rt, layout, i32[off >> 2], registerChildren);
  };
  if (n > 0) v.a0 = readField(0);
  if (n > 1) v.a1 = readField(1);
  if (n > 2) v.a2 = readField(2);
  if (n > 3) {
    const rest = [];
    for (let i = 3; i < n; i++) rest.push(readField(i));
    v.rest = rest;
  }
  v._wLayout = null;
}

function materializeWasmVariantDeep(v) {
  if (!v || v.k !== "variant" || v._wPtr === 0) return;
  const rt = v._wRt;
  const maxNodes = rt && rt.fastBuf ? Math.max(1024, (rt.fastBuf.byteLength >>> 3) + 1) : 1048576;
  const stack = [v];
  let visited = 0;
  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur || cur._wPtr === 0) continue;
    if (++visited > maxNodes) throw new Error("Keel WASM enum handle graph exceeds memory bounds");
    if (cur._wLayout !== null) materializeWasmVariant(cur, false);
    cur._wPtr = 0;
    cur._wRt = null;
    const len = cur.len;
    if (len > 0 && cur.a0 && cur.a0.k === "variant" && cur.a0._wPtr !== 0) stack.push(cur.a0);
    if (len > 1 && cur.a1 && cur.a1.k === "variant" && cur.a1._wPtr !== 0) stack.push(cur.a1);
    if (len > 2 && cur.a2 && cur.a2.k === "variant" && cur.a2._wPtr !== 0) stack.push(cur.a2);
    if (len > 3 && cur.rest) {
      for (let i = 0; i < cur.rest.length; i++) {
        const x = cur.rest[i];
        if (x && x.k === "variant" && x._wPtr !== 0) stack.push(x);
      }
    }
  }
}

function parseFastEnumSpec(spec, schemas, schemaTypes) {
  const parts = spec.split("|");
  if (parts.length !== 3 || parts[0] !== "E" || parts[1].length === 0 || parts[2].length === 0) {
    throw new Error("invalid Keel WASM enum spec");
  }
  const owner = parts[1];
  const sc = schemas.get(owner);
  if (!sc || sc.kind !== "enum") throw new Error("invalid Keel WASM enum schema");
  const st = schemaTypes.get(owner);
  if (!st || st.kind !== "enum" || st.entries.length === 0) {
    throw new Error("missing or invalid trusted Keel WASM enum schema types");
  }
  const caseStrs = parts[2].split(",");
  if (caseStrs.length !== st.entries.length || caseStrs.length === 0 || caseStrs.length > 256) {
    throw new Error("Keel WASM enum spec case count mismatch");
  }
  const seenTags = new Set();
  const cases = [];
  for (let i = 0; i < caseStrs.length; i++) {
    if (caseStrs[i] !== st.entries[i]) {
      throw new Error("Keel WASM enum spec does not match trusted schema");
    }
    const colon = caseStrs[i].indexOf(":");
    if (colon <= 0 || caseStrs[i].indexOf(":", colon + 1) !== -1) {
      throw new Error("invalid Keel WASM enum case spec");
    }
    const tag = caseStrs[i].slice(0, colon);
    if (seenTags.has(tag)) throw new Error("duplicate Keel WASM enum case tag");
    seenTags.add(tag);
    const fstr = caseStrs[i].slice(colon + 1);
    if (fstr.length > 64) throw new Error("Keel WASM enum case arity exceeds limit");
    const types = new Int32Array(fstr.length);
    for (let j = 0; j < fstr.length; j++) {
      const ch = fstr[j];
      if (ch === "J") types[j] = 0;
      else if (ch === "D") types[j] = 1;
      else if (ch === "B") types[j] = 2;
      else if (ch === "R") types[j] = 3;
      else if (ch === "U") types[j] = 4;
      else if (ch === "E") types[j] = 5;
      else throw new Error("invalid Keel WASM enum field code: " + ch);
    }
    cases.push({ tag, types });
  }
  return { owner, cases };
}

function makePacked(n, fillVal) {
  const out = [];
  for (let i = 0; i < n; i++) out.push(fillVal);
  return out;
}

const zeroVariantCache = new Map();
const MAX_ZERO_VARIANTS = 4096;

function variant0(owner, tag) {
  const key = owner + "\0" + tag;
  let v = zeroVariantCache.get(key);
  if (v === undefined) {
    v = new Variant(owner, tag, 0, undefined, undefined, undefined, null);
    if (zeroVariantCache.size < MAX_ZERO_VARIANTS) zeroVariantCache.set(key, v);
  }
  return v;
}

function variant(owner, tag, items) {
  const n = items.length;
  if (n === 0) return variant0(owner, tag);
  if (n === 1) return new Variant(owner, tag, 1, items[0], undefined, undefined, null);
  if (n === 2) return new Variant(owner, tag, 2, items[0], items[1], undefined, null);
  if (n === 3) return new Variant(owner, tag, 3, items[0], items[1], items[2], null);
  return new Variant(owner, tag, n, items[0], items[1], items[2], items.slice(3));
}

function variantItem(v, i) {
  if (v._wLayout !== null) materializeWasmVariant(v);
  if (i === 0) return v.a0;
  if (i === 1) return v.a1;
  if (i === 2) return v.a2;
  return v.rest[i - 3];
}

// Scalars use their JS primitive except for Rune, whose numeric payload
// must stay distinguishable from Float in polymorphic code.
const unit = Object.freeze({ k: "unit" });
const list = items => ({ k: "list", items });
const tuple = items => ({ k: "tuple", items });
const none = variant0("Option", "None");
const some = value => new Variant("Option", "Some", 1, value, undefined, undefined, null);
const ok = value => new Variant("Result", "Ok", 1, value, undefined, undefined, null);
const err = value => new Variant("Result", "Err", 1, value, undefined, undefined, null);
const closure = (name, captures = []) => ({ k: "closure", name, captures });
const bytes = data => ({ k: "bytes", data, _wPtr: 0, _wRt: null });
const quote = s => ocamlEscapeBytes(utf8Encoder.encode(s));
const QNAN_BITS = 0x7ff8000000000000n;
const simd = (kind, lo, hi) => ({ k: "simd", kind, lo: BigInt.asIntN(64, lo), hi: BigInt.asIntN(64, hi) });

function loadSimdDv(dv, lo, hi) {
  dv.setBigInt64(0, lo, true);
  dv.setBigInt64(8, hi, true);
  return dv;
}

function viewToSimd(kind, dv) {
  return simd(kind, dv.getBigInt64(0, true), dv.getBigInt64(8, true));
}

function showSimd(v) {
  const dv = loadSimdDv(scratchF64Dv, v.lo, v.hi);
  if (v.kind === 0) {
    const out = [];
    for (let i = 0; i < 16; i++) out.push(String(dv.getUint8(i)));
    return "U8x16(" + out.join(", ") + ")";
  }
  if (v.kind === 1) {
    const out = [];
    for (let i = 0; i < 4; i++) out.push(String(dv.getInt32(i * 4, true)));
    return "I32x4(" + out.join(", ") + ")";
  }
  if (v.kind === 2) return `I64x2(${v.lo}, ${v.hi})`;
  if (v.kind === 3) {
    return `F64x2(${ocamlFloatString(dv.getFloat64(0, true))}, ${ocamlFloatString(dv.getFloat64(8, true))})`;
  }
  return invalid("simd kind " + v.kind);
}

function invalid(operation) {
  throw new Error("invalid verified IR: " + operation);
}

class Panic extends Error {
  constructor(message, at, suppressed = []) {
    super(message);
    this.k = "failure";
    this.at = at;
    this.suppressed = suppressed;
  }
}

function diagnostic(code, message, label, at) {
  const error = new Error(message);
  Object.assign(error, { code, locations: [[label, at]], at });
  throw error;
}

function show(v) {
  const items = xs => xs.map(show).join(", ");
  switch (typeof v) {
    case "boolean": case "bigint": return String(v);
    case "number": return ocamlFloatString(v);
    case "string": return quote(v);
  }
  switch (v.k) {
    case "unit": return "unit";
    case "rune": return "'" + String.fromCodePoint(v.value) + "'";
    case "bytes": return "Bytes(" + ocamlEscapeBytes(v.data) + ")";
    case "range": return v.start + (v.inclusive ? ".." : "..<") + v.stop;
    case "failure": return "Failure(" + quote(v.message) + ", [" + items(v.suppressed.map(([s]) => s)) + "])";
    case "tuple": return "(" + items(v.items) + ")";
    case "variant": {
      if (v._wLayout !== null) materializeWasmVariant(v);
      if (v.len === 0) return "." + v.tag;
      if (v.len === 1) return "." + v.tag + "(" + show(v.a0) + ")";
      if (v.len === 2) return "." + v.tag + "(" + show(v.a0) + ", " + show(v.a1) + ")";
      if (v.len === 3) return "." + v.tag + "(" + show(v.a0) + ", " + show(v.a1) + ", " + show(v.a2) + ")";
      const parts = [show(v.a0), show(v.a1), show(v.a2)];
      for (let i = 0; i < v.rest.length; i++) parts.push(show(v.rest[i]));
      return "." + v.tag + "(" + parts.join(", ") + ")";
    }
    case "record": {
      const fs = v.schema.fields, vals = v.vals;
      const parts = new Array(fs.length);
      for (let i = 0; i < fs.length; i++) parts[i] = fs[i] + " = " + show(vals[i]);
      return "{" + parts.join(", ") + "}";
    }
    case "class": return "<" + v.owner + ">";
    case "list": return "[" + items(v.items) + "]";
    case "set": return "Set[" + items(Array.from(v.ordered, e => e.key)) + "]";
    case "map": return "Map[" + items(Array.from(v.ordered, e => tuple([e.key, e.item]))) + "]";
    case "closure": return "<fn " + v.name + ">";
    case "evidence": return "<witness " + v.name + ">";
    case "mutable": return "<mutable collection>";
    case "builder": return "<builder>";
    case "slice": return "<ByteSlice>";
    case "cell": return "<cell>";
    case "atomic": return "<Atomic>";
    case "mutex": return "<Mutex>";
    case "guard": return "<MutexGuard>";
    case "channel": return "<Channel>";
    case "task": return "<Task>";
    case "scope": return "<scope>";
    case "hash": return "<HashState>";
    case "simd": return showSimd(v);
    default: return invalid("show " + v.k);
  }
}

function literal([kind, value]) {
  switch (kind) {
    case "unit": return unit;
    case "int": return BigInt(value);
    case "float": return bits64ToFloat(BigInt(value));
    case "bytes": return bytes(Uint8Array.from(value));
    case "bool": case "string": return value;
    case "rune": return makeRune(value);
    default: return invalid(kind);
  }
}

function intResult(at, mode, n) {
  const fits = n >= I64_MIN && n <= I64_MAX;
  switch (mode) {
    case "checked": return fits ? some(n) : none;
    case "wrapping": return BigInt.asIntN(64, n);
    case "saturating": return fits ? n : n < I64_MIN ? I64_MIN : I64_MAX;
    default:
      if (!fits) throw new Panic("integer overflow", at);
      return n;
  }
}

function intOp(at, mode, op, a, b) {
  let n;
  switch (op) {
    case "neg": n = -a; break;
    case "add": n = a + b; break;
    case "sub": n = a - b; break;
    case "mul": n = a * b; break;
    case "div": case "rem":
      if (b === 0n) {
        if (mode === "checked") return none;
        throw new Panic("division by zero", at);
      }
      if (mode === "checked" && a === I64_MIN && b === -1n) return none;
      n = op === "div" ? a / b : a % b;
      break;
    case "shl": case "shr": case "ushr":
      if (mode === "wrapping") b &= 63n;
      if (b < 0n || b > 63n) {
        if (mode === "checked") return none;
        throw new Panic("shift count out of range", at);
      }
      n = op === "shl" ? a << b : (op === "shr" ? a : BigInt.asUintN(64, a)) >> b;
      n = BigInt.asIntN(64, n);
      break;
    default: return invalid(op);
  }
  return intResult(at, mode, n);
}

function scalarString(value) {
  if (value === unit) return "unit";
  if (value.k === "rune") return String.fromCodePoint(value.value);
  if (value.k === "simd") return showSimd(value);
  return typeof value === "number" ? ocamlFloatString(value) : String(value);
}

function simdOp(at, op, args) {
  const dot = op.indexOf(".");
  if (dot < 0) return invalid(op);
  const prefix = op.slice(0, dot);
  const method = op.slice(dot + 1);
  const kind = prefix === "u8x16" ? 0 : prefix === "i32x4" ? 1 : prefix === "i64x2" ? 2 : prefix === "f64x2" ? 3 : -1;
  if (kind < 0) return invalid(op);
  if (method === "load_bytes" || method === "load_slice") {
    const mem = byteView(args[0]);
    const len = BigInt(mem.length);
    const offB = args[1];
    if (offB < 0n || offB > len || (len - offB) < 16n) throw new Panic("index out of bounds", at);
    const off = Number(offB);
    new Uint8Array(scratchSimdBufOut).set(mem.subarray(off, off + 16));
    return viewToSimd(kind, scratchSimdDvOut);
  }
  if (method === "from_bits") return simd(3, args[0].lo, args[0].hi);
  if (method === "splat") {
    if (kind === 2) return simd(2, args[0], args[0]);
    if (kind === 3) {
      const b = floatBits64(args[0]);
      return simd(3, b, b);
    }
    const dv = scratchSimdDvOut;
    if (kind === 0) {
      const b = Number(args[0] & 0xffn);
      for (let i = 0; i < 16; i++) dv.setUint8(i, b);
    } else {
      const x = Number(BigInt.asIntN(32, args[0]));
      for (let i = 0; i < 4; i++) dv.setInt32(i * 4, x, true);
    }
    return viewToSimd(kind, dv);
  }
  if (method === "from_lanes") {
    if (kind === 2) return simd(2, args[0], args[1]);
    if (kind === 3) return simd(3, floatBits64(args[0]), floatBits64(args[1]));
    const dv = scratchSimdDvOut;
    if (kind === 0) for (let i = 0; i < 16; i++) dv.setUint8(i, Number(args[i] & 0xffn));
    else for (let i = 0; i < 4; i++) dv.setInt32(i * 4, Number(BigInt.asIntN(32, args[i])), true);
    return viewToSimd(kind, dv);
  }
  const a = args[0];
  switch (method) {
    case "to_bytes": {
      const buf = new ArrayBuffer(16);
      const dv = new DataView(buf);
      dv.setBigInt64(0, a.lo, true);
      dv.setBigInt64(8, a.hi, true);
      return bytes(new Uint8Array(buf));
    }
    case "to_u8x16": return simd(0, a.lo, a.hi);
    case "to_i32x4": return simd(1, a.lo, a.hi);
    case "to_i64x2": case "to_bits": return simd(2, a.lo, a.hi);
    case "to_f64x2": return simd(3, a.lo, a.hi);
    case "not": return simd(kind, ~a.lo, ~a.hi);
    case "and": return simd(kind, a.lo & args[1].lo, a.hi & args[1].hi);
    case "or": return simd(kind, a.lo | args[1].lo, a.hi | args[1].hi);
    case "xor": return simd(kind, a.lo ^ args[1].lo, a.hi ^ args[1].hi);
    case "bitselect":
      return simd(kind, (a.lo & args[1].lo) | ((~a.lo) & args[2].lo), (a.hi & args[1].hi) | ((~a.hi) & args[2].hi));
  }
  if (kind === 2) {
    if (method === "extract") return (Number(args[1]) & 1) === 0 ? a.lo : a.hi;
    if (method === "replace") return (Number(args[1]) & 1) === 0 ? simd(2, args[2], a.hi) : simd(2, a.lo, args[2]);
    if (method === "wrapping_sum") return BigInt.asIntN(64, a.lo + a.hi);
    if (method === "neg") return simd(2, -a.lo, -a.hi);
    if (method === "shl" || method === "shr" || method === "ushr") {
      const sh = BigInt(Number(args[1] & 63n));
      if (method === "shl") return simd(2, a.lo << sh, a.hi << sh);
      if (method === "shr") return simd(2, a.lo >> sh, a.hi >> sh);
      return simd(2, BigInt.asUintN(64, a.lo) >> sh, BigInt.asUintN(64, a.hi) >> sh);
    }
    const b = args[1];
    switch (method) {
      case "add": return simd(2, a.lo + b.lo, a.hi + b.hi);
      case "sub": return simd(2, a.lo - b.lo, a.hi - b.hi);
      case "mul": return simd(2, a.lo * b.lo, a.hi * b.hi);
      case "eq_mask": return simd(2, a.lo === b.lo ? -1n : 0n, a.hi === b.hi ? -1n : 0n);
      case "lt_mask": return simd(2, a.lo < b.lo ? -1n : 0n, a.hi < b.hi ? -1n : 0n);
      case "le_mask": return simd(2, a.lo <= b.lo ? -1n : 0n, a.hi <= b.hi ? -1n : 0n);
      case "gt_mask": return simd(2, a.lo > b.lo ? -1n : 0n, a.hi > b.hi ? -1n : 0n);
      case "ge_mask": return simd(2, a.lo >= b.lo ? -1n : 0n, a.hi >= b.hi ? -1n : 0n);
      default: return invalid(op);
    }
  }
  const dvA = loadSimdDv(scratchF64Dv, a.lo, a.hi);
  if (method === "extract") {
    const idx = Number(args[1]);
    if (kind === 0) return BigInt(dvA.getUint8(idx & 15));
    if (kind === 1) return BigInt(dvA.getInt32((idx & 3) * 4, true));
    return dvA.getFloat64((idx & 1) * 8, true);
  }
  if (method === "replace") {
    const idx = Number(args[1]);
    if (kind === 0) dvA.setUint8(idx & 15, Number(args[2] & 0xffn));
    else if (kind === 1) dvA.setInt32((idx & 3) * 4, Number(BigInt.asIntN(32, args[2])), true);
    else dvA.setFloat64((idx & 1) * 8, args[2], true);
    return viewToSimd(kind, dvA);
  }
  const out = scratchSimdDvOut;
  if (kind === 0) {
    if (method === "sum_u64" || method === "wrapping_sum") {
      let s = 0;
      for (let i = 0; i < 16; i++) s += dvA.getUint8(i);
      return BigInt(method === "wrapping_sum" ? (s & 0xff) : s);
    }
    if (method === "shl" || method === "shr") {
      const sh = Number(args[1] & 7n);
      for (let i = 0; i < 16; i++) {
        const x = dvA.getUint8(i);
        out.setUint8(i, method === "shl" ? ((x << sh) & 0xff) : ((x >>> sh) & 0xff));
      }
      return viewToSimd(0, out);
    }
    const dvB = loadSimdDv(scratchSimdDvB, args[1].lo, args[1].hi);
    for (let i = 0; i < 16; i++) {
      const x = dvA.getUint8(i), y = dvB.getUint8(i);
      let r = 0;
      switch (method) {
        case "add": r = (x + y) & 0xff; break;
        case "sub": r = (x - y) & 0xff; break;
        case "mul": r = (x * y) & 0xff; break;
        case "sat_add": r = Math.min(255, x + y); break;
        case "sat_sub": r = Math.max(0, x - y); break;
        case "min": r = Math.min(x, y); break;
        case "max": r = Math.max(x, y); break;
        case "eq_mask": r = x === y ? 0xff : 0; break;
        case "lt_mask": r = x < y ? 0xff : 0; break;
        case "le_mask": r = x <= y ? 0xff : 0; break;
        case "gt_mask": r = x > y ? 0xff : 0; break;
        case "ge_mask": r = x >= y ? 0xff : 0; break;
        default: return invalid(op);
      }
      out.setUint8(i, r);
    }
    return viewToSimd(0, out);
  }
  if (kind === 1) {
    if (method === "wrapping_sum" || method === "sum_i64") {
      let s = 0n;
      for (let i = 0; i < 4; i++) {
        const x = BigInt(dvA.getInt32(i * 4, true));
        s = method === "wrapping_sum" ? BigInt.asIntN(32, s + x) : (s + x);
      }
      return s;
    }
    if (method === "neg") {
      for (let i = 0; i < 4; i++) out.setInt32(i * 4, (-dvA.getInt32(i * 4, true)) | 0, true);
      return viewToSimd(1, out);
    }
    if (method === "shl" || method === "shr" || method === "ushr") {
      const sh = Number(args[1] & 31n);
      for (let i = 0; i < 4; i++) {
        const x = dvA.getInt32(i * 4, true);
        out.setInt32(i * 4, method === "shl" ? (x << sh) : method === "shr" ? (x >> sh) : (x >>> sh), true);
      }
      return viewToSimd(1, out);
    }
    const dvB = loadSimdDv(scratchSimdDvB, args[1].lo, args[1].hi);
    for (let i = 0; i < 4; i++) {
      const x = dvA.getInt32(i * 4, true), y = dvB.getInt32(i * 4, true);
      let r = 0;
      switch (method) {
        case "add": r = (x + y) | 0; break;
        case "sub": r = (x - y) | 0; break;
        case "mul": r = Math.imul(x, y); break;
        case "sat_add": r = Math.max(-2147483648, Math.min(2147483647, x + y)); break;
        case "sat_sub": r = Math.max(-2147483648, Math.min(2147483647, x - y)); break;
        case "min": r = Math.min(x, y); break;
        case "max": r = Math.max(x, y); break;
        case "eq_mask": r = x === y ? -1 : 0; break;
        case "lt_mask": r = x < y ? -1 : 0; break;
        case "le_mask": r = x <= y ? -1 : 0; break;
        case "gt_mask": r = x > y ? -1 : 0; break;
        case "ge_mask": r = x >= y ? -1 : 0; break;
        default: return invalid(op);
      }
      out.setInt32(i * 4, r, true);
    }
    return viewToSimd(1, out);
  }
  // kind === 3 (F64x2)
  const a0 = dvA.getFloat64(0, true), a1 = dvA.getFloat64(8, true);
  if (method === "sum") return a0 + a1;
  if (method === "neg") return simd(3, a.lo ^ (-9223372036854775808n), a.hi ^ (-9223372036854775808n));
  if (method === "abs") return simd(3, a.lo & 0x7fffffffffffffffn, a.hi & 0x7fffffffffffffffn);
  if (method === "sqrt") {
    const r0 = Math.sqrt(a0), r1 = Math.sqrt(a1);
    return simd(3, Number.isNaN(r0) ? QNAN_BITS : floatBits64(r0), Number.isNaN(r1) ? QNAN_BITS : floatBits64(r1));
  }
  const dvB = loadSimdDv(scratchSimdDvB, args[1].lo, args[1].hi);
  const b0 = dvB.getFloat64(0, true), b1 = dvB.getFloat64(8, true);
  if (method.endsWith("_mask")) {
    const cmp = (x, y) => {
      switch (method) {
        case "eq_mask": return x === y ? -1n : 0n;
        case "lt_mask": return x < y ? -1n : 0n;
        case "le_mask": return x <= y ? -1n : 0n;
        case "gt_mask": return x > y ? -1n : 0n;
        case "ge_mask": return x >= y ? -1n : 0n;
        default: return invalid(op);
      }
    };
    return simd(2, cmp(a0, b0), cmp(a1, b1));
  }
  const fminBits = (x, y) => {
    if (Number.isNaN(x) || Number.isNaN(y)) return QNAN_BITS;
    if (x === 0 && y === 0) return (Object.is(x, -0) || Object.is(y, -0)) ? -9223372036854775808n : 0n;
    return floatBits64(x < y ? x : y);
  };
  const fmaxBits = (x, y) => {
    if (Number.isNaN(x) || Number.isNaN(y)) return QNAN_BITS;
    if (x === 0 && y === 0) return (Object.is(x, 0) || Object.is(y, 0)) ? 0n : -9223372036854775808n;
    return floatBits64(x > y ? x : y);
  };
  const fbin = (x, y) => {
    switch (method) {
      case "add": return floatBits64(x + y);
      case "sub": return floatBits64(x - y);
      case "mul": return floatBits64(x * y);
      case "div": return floatBits64(x / y);
      case "min": return fminBits(x, y);
      case "max": return fmaxBits(x, y);
      default: return invalid(op);
    }
  };
  return simd(3, fbin(a0, b0), fbin(a1, b1));
}

function numberMember(at, op, a, b) {
  switch (op) {
    case "to_bits": return floatBits64(a);
    case "to_int":
      if (!(a >= -(2 ** 63) && a < 2 ** 63)) throw new Panic("float to int out of range", at);
      return BigInt(Math.trunc(a));
    case "to_string": return scalarString(a);
    case "to_float": return Number(a);
    default: {
      const [mode, operation] = op.split("_");
      return intOp(at, mode, operation, a, b);
    }
  }
}

const intOps = new Map(Object.entries({
  "+": "add", "-": "sub", "*": "mul", "/": "div", "%": "rem",
  "<<": "shl", ">>": "shr", ">>>": "ushr",
}));

function binary(at, op, a, b) {
  if (typeof a === "bigint" && intOps.has(op)) return intOp(at, null, intOps.get(op), a, b);
  if (typeof a === "string") {
    a = bytesCompare(utf8Encoder.encode(a), utf8Encoder.encode(b));
    b = 0;
  } else if (a.k === "rune") {
    a = a.value;
    b = b.value;
  }
  switch (op) {
    case "+": return a + b;
    case "-": return a - b;
    case "*": return a * b;
    case "/": return a / b;
    case "&": return a & b;
    case "|": return a | b;
    case "^": return a ^ b;
    case "&&": return a && b;
    case "||": return a || b;
    case "<": return a < b;
    case "<=": return a <= b;
    case ">": return a > b;
    case ">=": return a >= b;
    case "..": case "..<": return { k: "range", start: a, stop: b, inclusive: op === ".." };
    default: return invalid(op);
  }
}

// Hash buckets use portable Keel hashes. Primitive keys (String/Int/Bool) use
// a direct JS Map for O(1) lookup without UTF-8 encoding or BigInt FNV hashing,
// computing e.hash lazily only if the Map/Set itself is hashed.
const table = k => ({ k, ordered: new Set(), buckets: new Map(), prim: new Map() });

function isPrimKey(key) {
  const t = typeof key;
  return t === "string" || t === "bigint" || t === "boolean";
}

function primKeyHash(v) {
  if (typeof v === "bigint") return fnvInt64(fnvByte(FNV_OFFSET, 3), v);
  if (typeof v === "boolean") return fnvByte(fnvByte(FNV_OFFSET, 2), Number(v));
  return writeData(FNV_OFFSET, 0x53, utf8Encoder.encode(v));
}

function entryHash(e) {
  return e.hash !== null ? e.hash : (e.hash = primKeyHash(e.key));
}

function addPrimEntry(t, key, item, hash = null) {
  const entry = { hash, key, item };
  t.prim.set(key, entry);
  t.ordered.add(entry);
}

function addEntry(t, hash, key, item) {
  const entry = { hash, key, item };
  if (!t.buckets.has(hash)) t.buckets.set(hash, []);
  t.buckets.get(hash).unshift(entry);
  t.ordered.add(entry);
}

function tablePrimInsertDirect(recv, key, value) {
  const t = recv.k === "builder" || recv.k === "mutable" ? recv.value : recv;
  const found = t.prim.get(key);
  if (t.k === "set") {
    if (found === undefined) {
      addPrimEntry(t, key, unit, null);
      if (recv.k === "mutable") ++recv.version;
      return true;
    }
    return false;
  }
  if (found === undefined) {
    addPrimEntry(t, key, value, null);
    if (recv.k === "mutable") ++recv.version;
    return none;
  }
  const prev = some(found.item);
  found.item = value;
  if (recv.k === "mutable") ++recv.version;
  return prev;
}

function tablePrimOp(t, op, key, value) {
  const found = t.prim.get(key);
  switch (op) {
    case "get": return [found !== undefined ? some(found.item) : none, false];
    case "contains": return [found !== undefined, false];
    case "insert": {
      if (t.k === "set") {
        if (found === undefined) {
          addPrimEntry(t, key, unit, null);
          return [true, true];
        }
        return [false, false];
      }
      if (found === undefined) {
        addPrimEntry(t, key, value, null);
        return [none, true];
      }
      const prev = some(found.item);
      found.item = value;
      return [prev, true];
    }
    case "remove": {
      if (found === undefined) return [t.k === "map" ? none : false, false];
      t.ordered.delete(found);
      t.prim.delete(key);
      return [t.k === "map" ? some(found.item) : true, true];
    }
    default: return invalid(op);
  }
}

function writeData(h, tag, data) {
  h = fnvInt64(fnvByte(h, tag), BigInt(data.length));
  for (const b of data) h = fnvByte(h, b);
  return h;
}

function* hashValue(call, h, v) {
  switch (typeof v) {
    case "bigint": return fnvInt64(fnvByte(h, 3), v);
    case "boolean": return fnvByte(fnvByte(h, 2), Number(v));
    case "string": return writeData(h, 0x53, utf8Encoder.encode(v));
  }
  switch (v.k) {
    case "unit": return fnvByte(h, 1);
    case "rune": return fnvInt64(fnvByte(h, 5), BigInt(v.value));
    case "bytes": return writeData(h, 0x42, v.data);
    case "simd":
      if (v.kind === 3) return invalid("value has no inherent Hashable");
      return fnvInt64(fnvInt64(fnvByte(h, 0x30 + v.kind), v.lo), v.hi);
    case "tuple": case "list":
      h = fnvInt64(fnvByte(h, v.k === "tuple" ? 0x18 : 0x14), BigInt(v.items.length));
      for (const x of v.items) h = yield* hashValue(call, h, x);
      return h;
    case "variant":
      if (v.owner === "Option") {
        if (v.tag === "None") return fnvByte(h, 0x10);
        return yield* hashValue(call, fnvByte(h, 0x11), v.a0);
      }
      if (v.owner === "Result") {
        return yield* hashValue(call, fnvByte(h, v.tag === "Ok" ? 0x12 : 0x13), v.a0);
      }
      // Nominal enum and record keys use their inherent implementation.
    case "record": {
      const state = { k: "hash", value: h };
      yield call(v.owner + ".hash", [v, state]);
      return state.value;
    }
    case "set": case "map": {
      let sum = 0n;
      for (const e of v.ordered) {
        const eh = entryHash(e);
        sum += v.k === "set" ? eh : yield* hashValue(call, fnvInt64(FNV_OFFSET, eh), e.item);
      }
      h = fnvInt64(fnvByte(h, v.k === "set" ? 0x15 : 0x16), BigInt(v.ordered.size));
      return fnvInt64(h, sum);
    }
    default: return invalid("value has no inherent Hashable");
  }
}

function hashValueSync(syncCall, h, v) {
  switch (typeof v) {
    case "bigint": return fnvInt64(fnvByte(h, 3), v);
    case "boolean": return fnvByte(fnvByte(h, 2), Number(v));
    case "string": return writeData(h, 0x53, utf8Encoder.encode(v));
  }
  switch (v.k) {
    case "unit": return fnvByte(h, 1);
    case "rune": return fnvInt64(fnvByte(h, 5), BigInt(v.value));
    case "bytes": return writeData(h, 0x42, v.data);
    case "simd":
      if (v.kind === 3) return invalid("value has no inherent Hashable");
      return fnvInt64(fnvInt64(fnvByte(h, 0x30 + v.kind), v.lo), v.hi);
    case "tuple": case "list":
      h = fnvInt64(fnvByte(h, v.k === "tuple" ? 0x18 : 0x14), BigInt(v.items.length));
      for (let i = 0; i < v.items.length; i++) h = hashValueSync(syncCall, h, v.items[i]);
      return h;
    case "variant":
      if (v.owner === "Option") {
        if (v.tag === "None") return fnvByte(h, 0x10);
        return hashValueSync(syncCall, fnvByte(h, 0x11), v.a0);
      }
      if (v.owner === "Result") {
        return hashValueSync(syncCall, fnvByte(h, v.tag === "Ok" ? 0x12 : 0x13), v.a0);
      }
      // Nominal enum and record keys use their inherent implementation.
    case "record": {
      const state = { k: "hash", value: h };
      syncCall(v.owner + ".hash", [v, state]);
      return state.value;
    }
    case "set": case "map": {
      let sum = 0n;
      for (const e of v.ordered) {
        const eh = entryHash(e);
        sum += v.k === "set" ? eh : hashValueSync(syncCall, fnvInt64(FNV_OFFSET, eh), e.item);
      }
      h = fnvInt64(fnvByte(h, v.k === "set" ? 0x15 : 0x16), BigInt(v.ordered.size));
      return fnvInt64(h, sum);
    }
    default: return invalid("value has no inherent Hashable");
  }
}

function* findEntry(call, t, hash, key) {
  for (const e of t.buckets.get(hash) || []) {
    if (yield* equal(call, true, e.key, key)) return e;
  }
}

function findEntrySync(syncCall, t, hash, key) {
  const bucket = t.buckets.get(hash);
  if (!bucket) return undefined;
  for (let i = 0; i < bucket.length; i++) {
    const e = bucket[i];
    if (equalFullSync(syncCall, true, e.key, key)) return e;
  }
  return undefined;
}

function* equal(call, key, a, b) {
  if (typeof a !== "object" || typeof b !== "object") return a === b;
  if (a.k !== b.k) return false;
  switch (a.k) {
    case "unit": return true;
    case "rune": return a.value === b.value;
    case "bytes": return bytesEqual(a.data, b.data);
    case "simd": {
      if (a.kind !== b.kind) return false;
      if (a.kind === 3) {
        return bits64ToFloat(a.lo) === bits64ToFloat(b.lo) && bits64ToFloat(a.hi) === bits64ToFloat(b.hi);
      }
      return a.lo === b.lo && a.hi === b.hi;
    }
    case "range": return a.start === b.start && a.stop === b.stop && a.inclusive === b.inclusive;
    case "failure":
      return a.message === b.message && a.suppressed.length === b.suppressed.length &&
        a.suppressed.every(([message], i) => message === b.suppressed[i][0]);
    case "record": case "variant":
      if (a.owner !== b.owner) return false;
      if (key && a.owner !== "Option" && a.owner !== "Result") return yield call(a.owner + ".eq", [a, b]);
      if (a.k === "record") {
        const av = a.vals, bv = b.vals;
        for (let i = 0; i < av.length; i++) {
          if (!(yield* equal(call, key, av[i], bv[i]))) return false;
        }
        return true;
      }
      if (a.tag !== b.tag || a.len !== b.len) return false;
      if (a.len === 0) return true;
      if (a._wLayout !== null) materializeWasmVariant(a);
      if (b._wLayout !== null) materializeWasmVariant(b);
      if (!(yield* equal(call, key, a.a0, b.a0))) return false;
      if (a.len === 1) return true;
      if (!(yield* equal(call, key, a.a1, b.a1))) return false;
      if (a.len === 2) return true;
      if (!(yield* equal(call, key, a.a2, b.a2))) return false;
      if (a.len === 3) return true;
      for (let i = 0; i < a.rest.length; ++i) {
        if (!(yield* equal(call, key, a.rest[i], b.rest[i]))) return false;
      }
      return true;
    case "list": case "tuple":
      if (a.items.length !== b.items.length) return false;
      for (let i = 0; i < a.items.length; ++i) {
        if (!(yield* equal(call, key, a.items[i], b.items[i]))) return false;
      }
      return true;
    case "map": case "set":
      if (a.ordered.size !== b.ordered.size) return false;
      for (const e of a.ordered) {
        const other = isPrimKey(e.key)
          ? b.prim.get(e.key)
          : yield* findEntry(call, b, entryHash(e), e.key);
        if (!other || (a.k === "map" && !(yield* equal(call, key, e.item, other.item)))) return false;
      }
      return true;
    default: return false;
  }
}

function equalFullSync(syncCall, key, a, b) {
  if (typeof a !== "object" || typeof b !== "object") return a === b;
  if (a.k !== b.k) return false;
  switch (a.k) {
    case "unit": return true;
    case "rune": return a.value === b.value;
    case "bytes": return bytesEqual(a.data, b.data);
    case "simd":
      if (a.kind !== b.kind) return false;
      if (a.kind === 3) return bits64ToFloat(a.lo) === bits64ToFloat(b.lo) && bits64ToFloat(a.hi) === bits64ToFloat(b.hi);
      return a.lo === b.lo && a.hi === b.hi;
    case "range": return a.start === b.start && a.stop === b.stop && a.inclusive === b.inclusive;
    case "failure":
      return a.message === b.message && a.suppressed.length === b.suppressed.length &&
        a.suppressed.every(([message], i) => message === b.suppressed[i][0]);
    case "record": case "variant":
      if (a.owner !== b.owner) return false;
      if (key && a.owner !== "Option" && a.owner !== "Result") return syncCall(a.owner + ".eq", [a, b]);
      if (a.k === "record") {
        const av = a.vals, bv = b.vals;
        for (let i = 0; i < av.length; i++) {
          if (!equalFullSync(syncCall, key, av[i], bv[i])) return false;
        }
        return true;
      }
      if (a.tag !== b.tag || a.len !== b.len) return false;
      if (a.len === 0) return true;
      if (a._wLayout !== null) materializeWasmVariant(a);
      if (b._wLayout !== null) materializeWasmVariant(b);
      if (!equalFullSync(syncCall, key, a.a0, b.a0)) return false;
      if (a.len === 1) return true;
      if (!equalFullSync(syncCall, key, a.a1, b.a1)) return false;
      if (a.len === 2) return true;
      if (!equalFullSync(syncCall, key, a.a2, b.a2)) return false;
      if (a.len === 3) return true;
      for (let i = 0; i < a.rest.length; ++i) {
        if (!equalFullSync(syncCall, key, a.rest[i], b.rest[i])) return false;
      }
      return true;
    case "list": case "tuple":
      if (a.items.length !== b.items.length) return false;
      for (let i = 0; i < a.items.length; ++i) {
        if (!equalFullSync(syncCall, key, a.items[i], b.items[i])) return false;
      }
      return true;
    case "map": case "set":
      if (a.ordered.size !== b.ordered.size) return false;
      for (const e of a.ordered) {
        const other = isPrimKey(e.key)
          ? b.prim.get(e.key)
          : findEntrySync(syncCall, b, entryHash(e), e.key);
        if (!other || (a.k === "map" && !equalFullSync(syncCall, key, e.item, other.item))) return false;
      }
      return true;
    default: return false;
  }
}

function* tableMember(call, t, op, key, value) {
  if (isPrimKey(key)) return tablePrimOp(t, op, key, value);
  const hash = yield* hashValue(call, FNV_OFFSET, key);
  const found = yield* findEntry(call, t, hash, key);
  const previous = found ? some(found.item) : none;
  switch (op) {
    case "get": return [previous, false];
    case "contains": return [!!found, false];
    case "insert":
      if (!found) addEntry(t, hash, key, value ?? unit);
      else if (t.k === "map") found.item = value;
      return t.k === "map" ? [previous, true] : [!found, !found];
    case "remove":
      if (found) {
        t.ordered.delete(found);
        const bucket = t.buckets.get(hash);
        bucket.splice(bucket.indexOf(found), 1);
        if (!bucket.length) t.buckets.delete(hash);
      }
      return [t.k === "map" ? previous : !!found, !!found];
    default: return invalid(op);
  }
}

function tableMemberSync(syncCall, t, op, key, value) {
  if (isPrimKey(key)) return tablePrimOp(t, op, key, value);
  const hash = hashValueSync(syncCall, FNV_OFFSET, key);
  const found = findEntrySync(syncCall, t, hash, key);
  const previous = found ? some(found.item) : none;
  switch (op) {
    case "get": return [previous, false];
    case "contains": return [!!found, false];
    case "insert":
      if (!found) addEntry(t, hash, key, value ?? unit);
      else if (t.k === "map") found.item = value;
      return t.k === "map" ? [previous, true] : [!found, !found];
    case "remove":
      if (found) {
        t.ordered.delete(found);
        const bucket = t.buckets.get(hash);
        bucket.splice(bucket.indexOf(found), 1);
        if (!bucket.length) t.buckets.delete(hash);
      }
      return [t.k === "map" ? previous : !!found, !!found];
    default: return invalid(op);
  }
}

function newCollection(ty) {
  switch (ty) {
    case "List": return list([]);
    case "Set": return table("set");
    case "Map": return table("map");
    case "Bytes": return bytes(new Uint8Array());
    case "Mut_list": case "Mut_set": case "Mut_map":
      return { k: "mutable", version: 0, value: newCollection(ty[4].toUpperCase() + ty.slice(5)) };
    default: return invalid("collection type " + ty);
  }
}

function contents(v) {
  if (v.k === "builder" && v.value === undefined) invalid("frozen builder");
  return v.k === "builder" || v.k === "mutable" ? v.value : v;
}

function length(v) {
  switch (v.k) {
    case "list": return v.items.length;
    case "map": case "set": return v.ordered.size;
    case "bytes": case "slice": return v.data.length;
    case "byte_builder": return v.used;
    default: return invalid("len");
  }
}

function index(at, len, i) {
  if (i < 0n || i >= len) throw new Panic("index out of bounds", at);
  return Number(i);
}

function equalSync(a, b) {
  if (typeof a !== "object" || typeof b !== "object") return a === b;
  if (a.k !== b.k) return false;
  switch (a.k) {
    case "unit": return true;
    case "rune": return a.value === b.value;
    case "bytes": return bytesEqual(a.data, b.data);
    case "simd":
      if (a.kind !== b.kind) return false;
      if (a.kind === 3) return bits64ToFloat(a.lo) === bits64ToFloat(b.lo) && bits64ToFloat(a.hi) === bits64ToFloat(b.hi);
      return a.lo === b.lo && a.hi === b.hi;
    case "range": return a.start === b.start && a.stop === b.stop && a.inclusive === b.inclusive;
    case "failure":
      return a.message === b.message && a.suppressed.length === b.suppressed.length &&
        a.suppressed.every(([message], i) => message === b.suppressed[i][0]);
    case "record": {
      if (a.owner !== b.owner) return false;
      const av = a.vals, bv = b.vals;
      for (let i = 0; i < av.length; i++) {
        const r = equalSync(av[i], bv[i]);
        if (!r) return r;
      }
      return true;
    }
    case "variant": {
      if (a.owner !== b.owner || a.tag !== b.tag || a.len !== b.len) return false;
      const len = a.len;
      if (len === 0) return true;
      if (a._wLayout !== null) materializeWasmVariant(a);
      if (b._wLayout !== null) materializeWasmVariant(b);
      let r = equalSync(a.a0, b.a0);
      if (!r) return r;
      if (len === 1) return true;
      r = equalSync(a.a1, b.a1);
      if (!r) return r;
      if (len === 2) return true;
      r = equalSync(a.a2, b.a2);
      if (!r) return r;
      if (len === 3) return true;
      const ar = a.rest, br = b.rest;
      for (let i = 0; i < ar.length; ++i) {
        r = equalSync(ar[i], br[i]);
        if (!r) return r;
      }
      return true;
    }
    case "list": case "tuple":
      if (a.items.length !== b.items.length) return false;
      for (let i = 0; i < a.items.length; ++i) {
        const r = equalSync(a.items[i], b.items[i]);
        if (!r) return r;
      }
      return true;
    default: return null; // fall back to generator equal for map/set
  }
}

function fieldOther(at, v, name) {
  if (v.k === "failure") {
    if (name === "primary") return v.message;
    if (name === "suppressed") return list(v.suppressed.map(([s]) => s));
  }
  if (v.k === "range") {
    if (name !== "len") return v[name];
    const n = v.stop - v.start + BigInt(v.inclusive);
    if (v.stop < v.start || n > I64_MAX) throw new Panic("range length overflow", at);
    return n;
  }
  if (name === "len") return BigInt(length(v));
  return invalid(name);
}

function field(at, recv, name) {
  const v = contents(recv);
  if (v.k === "record" || v.k === "class") return v.vals[v.schema.indexMap.get(name)];
  return fieldOther(at, v, name);
}

function byteView(v) {
  return v.k === "byte_builder" ? v.data.subarray(0, v.used) : v.data;
}

function slice(at, v, r, borrow) {
  const len = length(v);
  if (r.start < 0n || r.start > r.stop || r.stop + BigInt(r.inclusive) > len) {
    throw new Panic("slice range out of bounds", at);
  }
  const lo = Number(r.start), hi = Number(r.stop) + Number(r.inclusive);
  if (v.k === "list") return list(v.items.slice(lo, hi));
  if (v.k === "byte_builder") v.borrowed = true;
  return { k: borrow ? "slice" : "bytes", data: byteView(v).subarray(lo, hi) };
}

const bbPool = [];
const BB_POOL_MAX = 16;

function allocByteBuf(minCap) {
  for (let i = bbPool.length - 1; i >= 0; i--) {
    const b = bbPool[i];
    if (b.length >= minCap) {
      bbPool.splice(i, 1);
      return b;
    }
  }
  return new Uint8Array(Math.max(64, minCap));
}

function releaseByteBuf(buf) {
  if (buf && buf.length >= 64 && buf.length <= 65536 && bbPool.length < BB_POOL_MAX) {
    bbPool.push(buf);
  }
}

function newByteBuilder() {
  return { k: "byte_builder", data: allocByteBuf(64), used: 0, borrowed: false };
}

function growByteBuilder(bb, need) {
  const old = bb.data;
  const next = allocByteBuf(Math.max(need, 64, old.length * 2));
  next.set(old.subarray(0, bb.used));
  bb.data = next;
  if (!bb.borrowed) releaseByteBuf(old);
}

function freezeByteBuilder(bb) {
  const used = bb.used;
  const buf = bb.data;
  bb.data = emptyU8;
  bb.used = 0;
  if (used === 0) {
    if (!bb.borrowed) releaseByteBuf(buf);
    return bytes(emptyU8);
  }
  if (used <= 256) {
    const copy = buf.slice(0, used);
    if (!bb.borrowed) releaseByteBuf(buf);
    return bytes(copy);
  }
  return bytes(buf.subarray(0, used));
}

function appendBytes(builder, data) {
  const used = builder.used + data.length;
  if (used > builder.data.length) {
    if (builder.k === "byte_builder") {
      growByteBuilder(builder, used);
    } else {
      const buffer = new Uint8Array(Math.max(used, 16, 2 * builder.data.length));
      buffer.set(builder.data);
      builder.data = buffer;
    }
  }
  builder.data.set(data, builder.used);
  builder.used = used;
}

function asByte(at, n) {
  if (n < 0n || n > 255n) throw new Panic("byte out of range", at);
  return Number(n);
}

const HAS_NODE_BUFFER = typeof Buffer !== "undefined";

function countRunes(s) {
  const len = s.length;
  let cnt = 0;
  for (let i = 0; i < len; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < len) {
      const lo = s.charCodeAt(i + 1);
      if (lo >= 0xdc00 && lo <= 0xdfff) i++;
    }
    cnt++;
  }
  return cnt;
}

function bytesToStringFast(d) {
  const dlen = d.length;
  if (dlen === 0) return ok("");
  if (dlen <= 256) {
    let ascii = true;
    for (let i = 0; i < dlen; i++) {
      if (d[i] >= 0x80) { ascii = false; break; }
    }
    if (ascii) {
      if (HAS_NODE_BUFFER) return ok(Buffer.from(d.buffer, d.byteOffset, dlen).toString("latin1"));
      if (dlen === 1) return ok(String.fromCharCode(d[0]));
      if (dlen === 2) return ok(String.fromCharCode(d[0], d[1]));
      if (dlen === 3) return ok(String.fromCharCode(d[0], d[1], d[2]));
      if (dlen === 4) return ok(String.fromCharCode(d[0], d[1], d[2], d[3]));
      return ok(String.fromCharCode.apply(null, d));
    }
  }
  try { return ok(utf8Decoder.decode(d)); }
  catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return err("invalid UTF-8");
  }
}

function stringToBytesFast(a) {
  const len = a.length;
  if (len === 0) return bytes(emptyU8);
  if (len <= 256) {
    const out = new Uint8Array(len);
    let ascii = true;
    for (let i = 0; i < len; i++) {
      const ch = a.charCodeAt(i);
      if (ch >= 0x80) { ascii = false; break; }
      out[i] = ch;
    }
    if (ascii) return bytes(out);
  }
  return bytes(utf8Encoder.encode(a));
}

function pushStringFast(bb, s) {
  const slen = s.length;
  if (slen === 0) return;
  if (slen <= 256) {
    const used = bb.used;
    const need = used + slen;
    if (need > bb.data.length) growByteBuilder(bb, need);
    const dst = bb.data;
    let ascii = true;
    for (let i = 0; i < slen; i++) {
      const ch = s.charCodeAt(i);
      if (ch >= 0x80) { ascii = false; break; }
      dst[used + i] = ch;
    }
    if (ascii) {
      bb.used = need;
      return;
    }
  }
  appendBytes(bb, utf8Encoder.encode(s));
}

function stringOp(at, op, recv, b, c) {
  const a = recv === undefined ? undefined : contents(recv);
  switch (op) {
    case "show": return scalarString(recv);
    case "empty": return bytes(emptyU8);
    case "from_string": case "bytes": return stringToBytesFast(a);
    case "byte_len": {
      const len = a.length;
      if (len <= 256) {
        let ascii = true;
        for (let i = 0; i < len; i++) {
          if (a.charCodeAt(i) >= 0x80) { ascii = false; break; }
        }
        if (ascii) return BigInt(len);
      }
      return BigInt(utf8Encoder.encode(a).length);
    }
    case "concat": return a + b;
    case "rune_spans": {
      let stop = 0n;
      const out = [];
      for (let i = 0, len = a.length; i < len; i++) {
        let value = a.charCodeAt(i);
        if (value >= 0xd800 && value <= 0xdbff && i + 1 < len) {
          const lo = a.charCodeAt(i + 1);
          if (lo >= 0xdc00 && lo <= 0xdfff) {
            value = ((value - 0xd800) << 10) + (lo - 0xdc00) + 0x10000;
            i++;
          }
        }
        const start = stop;
        stop += value < 0x80 ? 1n : value < 0x800 ? 2n : value < 0x10000 ? 3n : 4n;
        out.push(tuple([makeRune(value), start, stop]));
      }
      return list(out);
    }
    case "runes": {
      const len = a.length;
      const out = [];
      for (let i = 0; i < len; i++) {
        let value = a.charCodeAt(i);
        if (value >= 0xd800 && value <= 0xdbff && i + 1 < len) {
          const lo = a.charCodeAt(i + 1);
          if (lo >= 0xdc00 && lo <= 0xdfff) {
            value = ((value - 0xd800) << 10) + (lo - 0xdc00) + 0x10000;
            i++;
          }
        }
        out.push(makeRune(value));
      }
      return list(out);
    }
    case "to_string": return bytesToStringFast(a.data);
    case "len": return BigInt(length(a));
    case "byte_at": return BigInt(a.data[index(at, length(a), b)]);
    case "push_byte": {
      const bv = asByte(at, b);
      const used = a.used;
      if (used >= a.data.length) growByteBuilder(a, used + 1);
      a.data[used] = bv;
      a.used = used + 1;
      break;
    }
    case "set_byte": {
      const value = asByte(at, c);
      a.data[index(at, a.used, b)] = value;
      break;
    }
    case "push_string": pushStringFast(a, b); break;
    case "push_slice": appendBytes(a, b.data); break;
    case "write_int": a.value = fnvInt64(fnvByte(a.value, 3), b); break;
    case "write_bytes": a.value = writeData(a.value, 0x42, b.data); break;
    default: return invalid(op);
  }
  return unit;
}

function snapshotTable(v) {
  const copy = table(v.k);
  for (const e of v.ordered) {
    if (isPrimKey(e.key)) addPrimEntry(copy, e.key, e.item, e.hash);
    else addEntry(copy, e.hash, e.key, e.item);
  }
  return copy;
}

function collectionMemberSync(at, syncCall, op, recv, b, c) {
  const v = contents(recv);
  let result = unit, changed = false;
  switch (op) {
    case "push": v.items.push(b); changed = true; break;
    case "pop":
      changed = v.items.length !== 0;
      result = changed ? some(v.items.pop()) : none;
      break;
    case "set": v.items[index(at, v.items.length, b)] = c; changed = true; break;
    case "map": case "for_each": {
      const items = v.items;
      const mapped = op === "map" ? new Array(items.length) : null;
      for (let i = 0; i < items.length; i++) {
        const before = recv.version;
        const value = syncCall(b.name, b.captures.length ? b.captures.concat([items[i]]) : [items[i]]);
        if (recv.version !== before) throw new Panic("collection modified during iteration", at);
        if (mapped) mapped[i] = value;
      }
      return mapped ? list(mapped) : unit;
    }
    case "join": return v.items.join(b);
    case "insert": case "remove": case "contains": case "get":
      if (op === "get" && v.k === "list") {
        return b >= 0n && b < v.items.length ? some(v.items[Number(b)]) : none;
      }
      [result, changed] = tableMemberSync(syncCall, v, op, b, c);
      break;
    case "entries": {
      const out = new Array(v.ordered.size);
      let idx = 0;
      for (const e of v.ordered) out[idx++] = tuple([e.key, e.item]);
      return list(out);
    }
    case "snapshot":
      return v.k === "list" ? list(v.items.slice()) : snapshotTable(v);
    default: return stringOp(at, op, recv, b, c);
  }
  if (changed && recv.k === "mutable") ++recv.version;
  return result;
}

function* collectionMember(at, call, op, args) {
  const [recv, b, c] = args;
  const v = contents(recv);
  let result = unit, changed = false;
  switch (op) {
    case "push": v.items.push(b); changed = true; break;
    case "pop":
      changed = v.items.length !== 0;
      result = changed ? some(v.items.pop()) : none;
      break;
    case "set": v.items[index(at, v.items.length, b)] = c; changed = true; break;
    case "map": case "for_each": {
      const mapped = [];
      for (const x of v.items) {
        const before = recv.version;
        const value = yield call(b.name, b.captures.concat([x]));
        if (recv.version !== before) throw new Panic("collection modified during iteration", at);
        if (op === "map") mapped.push(value);
      }
      return op === "map" ? list(mapped) : unit;
    }
    case "join": return v.items.join(b);
    case "insert": case "remove": case "contains": case "get":
      if (op === "get" && v.k === "list") {
        return b >= 0n && b < v.items.length ? some(v.items[Number(b)]) : none;
      }
      [result, changed] = yield* tableMember(call, v, op, b, c);
      break;
    case "entries": return list(Array.from(v.ordered, e => tuple([e.key, e.item])));
    case "snapshot":
      return v.k === "list" ? list(v.items.slice()) : snapshotTable(v);
    default: return stringOp(at, op, recv, b, c);
  }
  if (changed && recv.k === "mutable") ++recv.version;
  return result;
}

function* reduce(call, xs, cb, start, count) {
  if (count === 1) return xs[start];
  const half = Math.floor(count / 2);
  const left = yield* reduce(call, xs, cb, start, half);
  const right = yield* reduce(call, xs, cb, start + half, count - half);
  return yield call(cb.name, cb.captures.concat([left, right]));
}

// Ring-buffer FIFO: O(1) push/take with zero array reversals or per-batch allocations.
class Fifo {
  constructor() {
    this.buf = new Array(16);
    this.head = 0;
    this.tail = 0;
    this.count = 0;
  }

  get length() {
    return this.count;
  }

  push(value) {
    const cap = this.buf.length;
    if (this.count === cap) {
      const next = new Array(cap << 1);
      const h = this.head;
      const first = cap - h;
      for (let i = 0; i < first; i++) next[i] = this.buf[h + i];
      for (let i = 0; i < h; i++) next[first + i] = this.buf[i];
      this.buf = next;
      this.head = 0;
      this.tail = cap;
    }
    this.buf[this.tail] = value;
    this.tail = (this.tail + 1) & (this.buf.length - 1);
    this.count++;
  }

  take() {
    if (this.count === 0) return undefined;
    const h = this.head;
    const val = this.buf[h];
    this.buf[h] = undefined;
    this.head = (h + 1) & (this.buf.length - 1);
    this.count--;
    return val;
  }
}

// A yielded generator is a call on the current task. A yielded registration
// parks the whole task. Only a park gives another task a turn.
const park = register => ({ register, isIo: false });
const parkIo = register => ({ register, isIo: true });
const yieldTurn = Object.freeze({ yieldOnly: true });

class Scheduler {
  constructor() {
    this.ready = new Fifo();
    this.pendingAsync = 0;
    this._waitResolve = null;
  }

  notifyIo() {
    if (this._waitResolve) {
      const r = this._waitResolve;
      this._waitResolve = null;
      r();
    }
  }

  finish(task, outcome) {
    task.outcome = outcome;
    task.interrupt = null;
    for (const wake of task.waiters) wake();
    task.waiters.clear();
  }

  launch(scope, body) {
    const task = {
      k: "task", scope, joined: false, waiters: new Set(), outcome: null,
      interrupt: reason => this.finish(task, { failure: reason }), pending: null, stack: [],
      yielded: false,
    };
    this.ready.push(() => {
      if (task.outcome) return;
      task.interrupt = null;
      task.stack.push(body(task));
      this.drive(task);
    });
    return task;
  }

  drive(task, method = "next", value) {
    while (task.stack.length) {
      const gen = task.stack[task.stack.length - 1];
      let step;
      try {
        step = gen[method](value);
      } catch (error) {
        task.stack.pop();
        if (!task.stack.length) {
          if (!(error instanceof Panic)) throw error;
          this.finish(task, { failure: error });
          return;
        }
        method = "throw";
        value = error;
        continue;
      }
      method = "next";
      value = undefined;
      if (step.done) {
        task.stack.pop();
        value = step.value;
      } else if (step.value === yieldTurn) {
        if (task.pending) {
          const reason = task.pending;
          task.pending = null;
          method = "throw";
          value = reason;
          continue;
        }
        task.yielded = true;
        this.ready.push(task);
        return;
      } else if (step.value.register) {
        this.suspend(task, step.value.register, step.value.isIo === true);
        return;
      } else {
        task.stack.push(step.value);
      }
    }
    this.finish(task, { value });
  }

  suspend(task, register, isIo = false) {
    let waiting = true, runnable = true, settled = false;
    if (isIo) this.pendingAsync++;
    const settleIo = () => {
      if (isIo && !settled) {
        settled = true;
        this.pendingAsync--;
      }
    };
    const wake = value => {
      if (!waiting) return false;
      waiting = false;
      settleIo();
      this.ready.push(() => {
        if (!runnable) return;
        task.interrupt = null;
        this.drive(task, "next", value);
      });
      if (isIo) this.notifyIo();
      return true;
    };
    const unregister = register(wake);
    task.interrupt = reason => {
      if (waiting) unregister?.();
      waiting = runnable = false;
      settleIo();
      task.interrupt = null;
      this.ready.push(() => this.drive(task, "throw", reason));
      if (isIo) this.notifyIo();
    };
    if (task.pending) {
      const reason = task.pending;
      task.pending = null;
      task.interrupt(reason);
    }
  }

  _drainStep() {
    const item = this.ready.take();
    if (typeof item === "function") {
      item();
    } else {
      item.yielded = false;
      if (item.outcome) return;
      if (item.pending) {
        const reason = item.pending;
        item.pending = null;
        this.drive(item, "throw", reason);
      } else {
        this.drive(item, "next", undefined);
      }
    }
  }

  run(body) {
    const root = this.launch([], body);
    while (!root.outcome) {
      if (!this.ready.length) {
        const reason = new Panic("async deadlock: no runnable tasks", noSpan);
        if (!root.interrupt) throw reason;
        root.interrupt(reason);
      }
      this._drainStep();
    }
    if (root.outcome.failure) throw root.outcome.failure;
    return root.outcome.value;
  }

  async runAsync(body) {
    const root = this.launch([], body);
    while (!root.outcome) {
      while (!root.outcome && this.ready.length) {
        this._drainStep();
      }
      if (root.outcome) break;
      if (this.pendingAsync > 0) {
        await new Promise(resolve => { this._waitResolve = resolve; });
        this._waitResolve = null;
      } else {
        const reason = new Panic("async deadlock: no runnable tasks", noSpan);
        if (!root.interrupt) throw reason;
        root.interrupt(reason);
      }
    }
    if (root.outcome.failure) throw root.outcome.failure;
    return root.outcome.value;
  }
}

function cancel(at, t) {
  if (t.outcome) return;
  const reason = new Panic("cancelled", at);
  if (t.interrupt) t.interrupt(reason);
  else t.pending = reason;
}

function* waitTask(t) {
  if (!t.outcome) yield park(wake => {
    t.waiters.add(wake);
    return () => t.waiters.delete(wake);
  });
  return t.outcome;
}

function* scope(at, task, body) {
  const previous = task.scope, children = [];
  task.scope = children;
  let value, failure;
  const addFailure = f => {
    const messages = f.message === "cancelled" ? f.suppressed : [[f.message, f.at], ...f.suppressed];
    if (!messages.length) return;
    if (failure) failure = new Panic(failure.message, failure.at, failure.suppressed.concat(messages));
    else failure = new Panic(messages[0][0], messages[0][1], messages.slice(1));
  };
  try {
    try { value = yield body(children); }
    catch (e) {
      if (!(e instanceof Panic)) throw e;
      failure = e;
    }
    while (children.length) {
      const batch = children.splice(0).reverse();
      for (const child of batch) cancel(at, child);
      for (const child of batch) {
        for (;;) {
          try {
            const outcome = yield* waitTask(child);
            if (outcome.failure && !child.joined) addFailure(outcome.failure);
            break;
          } catch (e) {
            if (!(e instanceof Panic)) throw e;
            addFailure(e);
            cancel(at, child);
          }
        }
      }
    }
  } finally {
    task.scope = previous;
  }
  if (failure) throw failure;
  return value;
}

function* concurrency(at, call, op, imm, args) {
  const [a, b, c] = args;
  switch (op) {
    case "Atomic_op":
      switch (imm) {
        case "new": return { k: "atomic", value: a };
        case "load": return a.value;
        case "store": a.value = b; return unit;
        case "compare_exchange": {
          const old = a.value;
          if (old !== b) return err(old);
          a.value = c;
          return ok(old);
        }
        case "fetch_add": {
          const old = a.value;
          a.value = intOp(at, null, "add", old, b);
          return old;
        }
      }
      break;
    case "Mutex_op":
      switch (imm) {
        case "new": return { k: "mutex", value: a, locked: false, poisoned: false };
        case "get": return a.mutex.value;
        case "set": a.mutex.value = b; return unit;
        case "with_lock":
          if (a.poisoned) throw new Panic("mutex poisoned", at);
          if (a.locked) throw new Panic("mutex already locked", at);
          a.locked = true;
          try {
            return yield call(b.name, b.captures.concat([{ k: "guard", mutex: a }]));
          } catch (e) {
            if (e instanceof Panic) a.poisoned = true;
            throw e;
          } finally {
            a.locked = false;
          }
      }
      break;
    case "Channel_op":
      switch (imm) {
        case "new": return { k: "channel", messages: new Fifo(), readers: new Set(), closed: false };
        case "send":
          if (a.closed) throw new Panic("send on closed channel", at);
          for (const wake of a.readers) {
            a.readers.delete(wake);
            if (wake(some(b))) return unit;
          }
          a.messages.push(b);
          return unit;
        case "recv":
          if (a.messages.length) return some(a.messages.take());
          if (a.closed) return none;
          return yield park(wake => {
            a.readers.add(wake);
            return () => a.readers.delete(wake);
          });
        case "close":
          a.closed = true;
          for (const wake of a.readers) wake(none);
          a.readers.clear();
          return unit;
      }
      break;
    case "Task_op":
      if (imm === "cancel") { cancel(at, a); return unit; }
      if (imm === "join") {
        const result = yield* waitTask(a);
        a.joined = true;
        return result.failure ? err(result.failure) : ok(result.value);
      }
  }
  return invalid(op + " " + imm);
}

function* resumeInstruction(iterator, step) {
  // op() consumed the first step inside Wasm to distinguish an immediate
  // value from a suspension. Forward the remaining sends and throws here.
  while (!step.done) {
    let value;
    try { value = yield step.value; }
    catch (e) {
      step = iterator.throw(e);
      continue;
    }
    step = iterator.next(value);
  }
  return step.value;
}

const OP_OTHER = 0;
const OP_LIT = 1;
const OP_CONST_GET = 2;
const OP_UNARY = 3;
const OP_BIN_INT_ADD = 4;
const OP_BIN_INT_SUB = 5;
const OP_BIN_INT_MUL = 6;
const OP_BIN_DIV = 7;
const OP_BIN_REM = 8;
const OP_BIN_BIT_AND = 9;
const OP_BIN_BIT_OR = 10;
const OP_BIN_BIT_XOR = 11;
const OP_BIN_SHL = 12;
const OP_BIN_SHR = 13;
const OP_BIN_USHR = 14;
const OP_BIN_LT = 15;
const OP_BIN_LE = 16;
const OP_BIN_GT = 17;
const OP_BIN_GE = 18;
const OP_BIN_EQ = 19;
const OP_BIN_NE = 20;
const OP_BIN_OTHER = 21;
const OP_INT_WRAP_ADD = 22;
const OP_INT_WRAP_SUB = 23;
const OP_INT_WRAP_MUL = 24;
const OP_INT_WRAP_SHL = 25;
const OP_INT_WRAP_SHR = 26;
const OP_INT_WRAP_USHR = 27;
const OP_INT_TO_FLOAT = 28;
const OP_INT_TO_INT = 29;
const OP_INT_TO_BITS = 30;
const OP_INT_OTHER = 31;
const OP_TUPLE_MAKE = 32;
const OP_TUPLE_GET = 33;
const OP_CONSTRUCT = 34;
const OP_FIELD_GET = 35;
const OP_FIELD_SET = 36;
const OP_COPY = 37;
const OP_VARIANT = 38;
const OP_TAG_IS = 39;
const OP_LIST_MAKE = 40;
const OP_INDEX = 41;
const OP_COLL_NEW = 42;
const OP_COLL_PUSH = 43;
const OP_COLL_POP = 44;
const OP_COLL_SET = 45;
const OP_COLL_GET_LIST = 46;
const OP_COLL_BYTE_AT = 47;
const OP_COLL_LEN = 48;
const OP_COLL_PUSH_BYTE = 49;
const OP_COLL_SET_BYTE = 50;
const OP_BUILDER_NEW = 51;
const OP_BUILDER_FREEZE = 52;
const OP_SLICE_BORROW = 53;
const OP_STRING_OP = 54;
const OP_CELL_NEW = 55;
const OP_CELL_GET = 56;
const OP_CELL_SET = 57;
const OP_CLOSURE_MAKE = 58;
const OP_CALL_DIRECT = 59;
const OP_REF_EQ = 60;
const OP_PANIC = 61;
const OP_TRACE = 62;
const OP_RECOVER_ENTER = 63;
const OP_RECOVER_EXIT = 64;
const OP_SIMD_OP = 65;
const OP_EVIDENCE_MAKE = 66;
const OP_DEFER_PUSH = 67;
const OP_COLL_SYNC = 68;
const OP_CALL_INDIRECT = 69;
const OP_CALL_WITNESS = 70;
const OP_PAYLOAD = 71;
const OP_PAYLOAD_0 = 72;
const OP_PAYLOAD_1 = 73;
const OP_PAYLOAD_2 = 74;
const OP_VARIANT_1 = 75;
const OP_VARIANT_2 = 76;
const OP_VARIANT_3 = 77;
const OP_BIN_INT_ADD_K = 78;
const OP_BIN_INT_SUB_K = 79;
const OP_BIN_BIT_AND_K = 80;
const OP_BIN_BIT_XOR_K = 81;
const OP_BIN_LT_K = 82;
const OP_BIN_LE_K = 83;
const OP_BIN_GT_K = 84;
const OP_BIN_GE_K = 85;
const OP_BIN_EQ_K = 86;
const OP_BIN_NE_K = 87;
const OP_INT_WRAP_ADD_K = 88;
const OP_INT_WRAP_SUB_K = 89;
const OP_INT_WRAP_MUL_K = 90;
const OP_CALL_DIRECT_VM = 91;
const OP_CALL_DIRECT_FAST = 92;
const OP_LOCAL_CELL_NEW = 93;
const OP_LOCAL_CELL_GET = 94;
const OP_LOCAL_CELL_SET = 95;
const OP_TERM_GOTO = 96;
const OP_TERM_BRANCH = 97;
const OP_TERM_SWITCH = 98;
const OP_TERM_RETURN = 99;
const OP_TERM_UNREACHABLE = 100;
const OP_BR_LE_K = 101;
const OP_BR_LT_K = 102;
const OP_BR_EQ_K = 103;
const OP_BR_TAG = 104;
const OP_FIELD_LEN = 105;
const OP_STR_PUSH = 106;
const OP_STR_BYTES = 107;
const OP_STR_TO_STRING = 108;
const OP_STR_RUNE_LEN = 109;
const OP_IO_OP = 110;
const OP_COLL_INSERT_PRIM = 111;
const OP_BR_LT = 112;
const OP_BR_EQ_K_EDGE = 113;
const OP_LOCAL_CELL_ADD_K = 114;
const OP_COLL_PUSH_BYTE_K = 115;
const CELL_FWD_MODE = new Uint8Array(116);
for (const op of [
  OP_TERM_BRANCH, OP_TERM_SWITCH, OP_TERM_RETURN,
  OP_BR_LE_K, OP_BR_LT_K, OP_BR_EQ_K, OP_BR_EQ_K_EDGE, OP_BR_TAG,
  OP_BIN_INT_ADD_K, OP_BIN_INT_SUB_K, OP_BIN_BIT_AND_K, OP_BIN_BIT_XOR_K,
  OP_BIN_LT_K, OP_BIN_LE_K, OP_BIN_GT_K, OP_BIN_GE_K, OP_BIN_EQ_K, OP_BIN_NE_K,
  OP_INT_WRAP_ADD_K, OP_INT_WRAP_SUB_K, OP_INT_WRAP_MUL_K,
  OP_FIELD_GET, OP_FIELD_LEN, OP_COLL_LEN, OP_PAYLOAD_0, OP_PAYLOAD_1, OP_PAYLOAD_2, OP_PAYLOAD,
  OP_TUPLE_GET, OP_TAG_IS, OP_STR_RUNE_LEN, OP_STR_BYTES, OP_STR_TO_STRING,
  OP_INT_TO_FLOAT, OP_INT_TO_INT, OP_INT_TO_BITS, OP_UNARY, OP_LOCAL_CELL_NEW,
  OP_COLL_PUSH_BYTE_K, OP_VARIANT_1,
]) CELL_FWD_MODE[op] = 1;
for (const op of [
  OP_BR_LT,
  OP_BIN_INT_ADD, OP_BIN_INT_SUB, OP_BIN_INT_MUL, OP_BIN_DIV, OP_BIN_REM,
  OP_BIN_BIT_AND, OP_BIN_BIT_OR, OP_BIN_BIT_XOR, OP_BIN_SHL, OP_BIN_SHR, OP_BIN_USHR,
  OP_BIN_LT, OP_BIN_LE, OP_BIN_GT, OP_BIN_GE, OP_BIN_EQ, OP_BIN_NE,
  OP_INT_WRAP_ADD, OP_INT_WRAP_SUB, OP_INT_WRAP_MUL, OP_INT_WRAP_SHL, OP_INT_WRAP_SHR, OP_INT_WRAP_USHR,
  OP_LOCAL_CELL_SET, OP_FIELD_SET, OP_COLL_BYTE_AT, OP_COLL_GET_LIST,
  OP_COLL_PUSH, OP_COLL_PUSH_BYTE, OP_STR_PUSH, OP_INDEX, OP_REF_EQ, OP_VARIANT_2,
]) CELL_FWD_MODE[op] = 2;
CELL_FWD_MODE[OP_CALL_DIRECT_VM] = 3;
const NEED_GEN = Symbol("need_gen");

const TERM_GOTO = 1;
const TERM_BRANCH = 2;
const TERM_SWITCH = 3;
const TERM_RETURN = 4;
const TERM_UNREACHABLE = 5;

function applyEdge(slots, edges, edgeIdx, edgeTmp) {
  const pair = edges[edgeIdx];
  const dst = pair[0], src = pair[1];
  const n = dst.length;
  if (n === 1) {
    slots[dst[0]] = slots[src[0]];
  } else if (n === 2) {
    const v0 = slots[src[0]], v1 = slots[src[1]];
    slots[dst[0]] = v0;
    slots[dst[1]] = v1;
  } else if (n === 3) {
    const v0 = slots[src[0]], v1 = slots[src[1]], v2 = slots[src[2]];
    slots[dst[0]] = v0;
    slots[dst[1]] = v1;
    slots[dst[2]] = v2;
  } else {
    for (let j = 0; j < n; j++) edgeTmp[j] = slots[src[j]];
    for (let j = 0; j < n; j++) slots[dst[j]] = edgeTmp[j];
  }
}

function prepareStepDecoder(bytes, fnCount) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 8) return null;
  if (bytes[0] !== 0x00 || bytes[1] !== 0x61 || bytes[2] !== 0x73 || bytes[3] !== 0x6d ||
      bytes[4] !== 0x01 || bytes[5] !== 0x00 || bytes[6] !== 0x00 || bytes[7] !== 0x00) return null;
  let pos = 8;
  const readUleb = () => {
    let val = 0, shift = 0;
    for (;;) {
      if (pos >= bytes.length) return -1;
      const b = bytes[pos++];
      val |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) return val >>> 0;
      shift += 7;
      if (shift > 35) return -1;
    }
  };
  const skipName = () => {
    const len = readUleb();
    if (len < 0 || pos + len > bytes.length) { pos = bytes.length + 1; return; }
    pos += len;
  };
  const skipLimits = () => {
    const flags = bytes[pos++];
    readUleb();
    if (flags & 1) readUleb();
  };

  let numFuncImports = 0;
  let elemFuncs = null;
  let codeStart = -1, codeEnd = -1;
  while (pos < bytes.length) {
    const secId = bytes[pos++];
    const secLen = readUleb();
    if (secLen < 0 || pos + secLen > bytes.length) return null;
    const secEnd = pos + secLen;
    if (secId === 2) {
      const cnt = readUleb();
      for (let i = 0; i < cnt && pos < secEnd; i++) {
        skipName();
        skipName();
        const kind = bytes[pos++];
        if (kind === 0x00) { readUleb(); numFuncImports++; }
        else if (kind === 0x01) { pos++; skipLimits(); }
        else if (kind === 0x02) { skipLimits(); }
        else if (kind === 0x03) { pos += 2; }
        else { pos = secEnd; break; }
      }
      pos = secEnd;
    } else if (secId === 9) {
      const cnt = readUleb();
      if (cnt === 1 && bytes[pos] === 0x00 && bytes[pos + 1] === 0x41 && bytes[pos + 2] === 0x00 && bytes[pos + 3] === 0x0b) {
        pos += 4;
        const n = readUleb();
        elemFuncs = new Int32Array(n);
        for (let i = 0; i < n; i++) elemFuncs[i] = readUleb();
      }
      pos = secEnd;
    } else if (secId === 10) {
      codeStart = pos;
      codeEnd = secEnd;
      pos = secEnd;
    } else {
      pos = secEnd;
    }
  }
  if (numFuncImports !== 7 || codeStart < 0) return null;

  pos = codeStart;
  const bodyCount = readUleb();
  if (bodyCount < fnCount) return null;
  const bodyRanges = new Int32Array(bodyCount * 2);
  for (let i = 0; i < bodyCount; i++) {
    const bsz = readUleb();
    if (bsz < 0 || pos + bsz > codeEnd) return null;
    bodyRanges[i * 2] = pos;
    bodyRanges[i * 2 + 1] = pos + bsz;
    pos += bsz;
  }
  return { bytes, numFuncImports, elemFuncs, bodyCount, bodyRanges };
}

function decodeFnTerms(dec, fn) {
  if (!dec || fn.termsDecoded) return;
  fn.termsDecoded = true;
  const fi = fn.fnIndex;
  const defIdx = dec.elemFuncs ? (dec.elemFuncs[fi] - dec.numFuncImports) : fi;
  if (defIdx < 0 || defIdx >= dec.bodyCount) return;
  const bytes = dec.bytes;
  let pos = dec.bodyRanges[defIdx * 2];
  const bEnd = dec.bodyRanges[defIdx * 2 + 1];
  const readUleb = () => {
    let val = 0, shift = 0;
    for (;;) {
      if (pos >= bEnd) return -1;
      const b = bytes[pos++];
      val |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) return val >>> 0;
      shift += 7;
      if (shift > 35) return -1;
    }
  };
  const readSleb32 = () => {
    let val = 0, shift = 0, b = 0;
    for (;;) {
      if (pos >= bEnd) return 0;
      b = bytes[pos++];
      val |= (b & 0x7f) << shift;
      shift += 7;
      if ((b & 0x80) === 0) break;
      if (shift > 35) return 0;
    }
    if (shift < 32 && (b & 0x40) !== 0) val |= (~0 << shift);
    return val | 0;
  };
  const localGroups = readUleb();
  for (let g = 0; g < localGroups; g++) {
    readUleb();
    pos++;
  }
  if (pos >= bEnd || bytes[bEnd - 1] !== 0x0b) return;
  const limitPos = bEnd - 1;
  const ops = [];
  const vals = [];
  let ok = true;
  while (pos < limitPos) {
    const op = bytes[pos++];
    let v = 0;
    switch (op) {
      case 0x00: case 0x05: case 0x0b: case 0x0f:
      case 0x47: case 0x49: case 0x4d:
        break;
      case 0x03: case 0x04:
        v = bytes[pos++];
        if (v !== 0x40) ok = false;
        break;
      case 0x0c: case 0x10: case 0x20: case 0x21: case 0x22:
        v = readUleb();
        break;
      case 0x36: {
        const al = readUleb();
        const off = readUleb();
        if (al !== 2 || off !== 0) ok = false;
        break;
      }
      case 0x41:
        v = readSleb32();
        break;
      default:
        ok = false;
        break;
    }
    if (!ok) break;
    ops.push(op);
    vals.push(v);
  }
  if (!ok || pos !== limitPos) return;

  let nonNullSites = 0;
  const nullPcs = [];
  for (let pc = 0; pc < fn.sites.length; pc++) {
    if (fn.sites[pc] === null) nullPcs.push(pc);
    else nonNullSites++;
  }

  let opCalls = 0;
  const parsedTerms = [];
  let ti = 0;
  const tlen = ops.length;
  const parseJump = () => {
    if (ti + 1 < tlen && ops[ti] === 0x41 && ops[ti + 1] === 0x21 && vals[ti + 1] === 1) {
      const target = vals[ti];
      ti += 2;
      return { edge: -1, target };
    }
    if (ti + 4 < tlen &&
        ops[ti] === 0x20 && vals[ti] === 0 &&
        ops[ti + 1] === 0x41 &&
        ops[ti + 2] === 0x10 && vals[ti + 2] === 4 &&
        ops[ti + 3] === 0x41 &&
        ops[ti + 4] === 0x21 && vals[ti + 4] === 1) {
      const edge = vals[ti + 1];
      const target = vals[ti + 3];
      ti += 5;
      return { edge, target };
    }
    return null;
  };
  const parseSwitchRest = (slot, cases) => {
    if (ti + 4 < tlen &&
        ops[ti] === 0x20 && vals[ti] === 0 &&
        ops[ti + 1] === 0x41 && vals[ti + 1] === slot &&
        ops[ti + 2] === 0x41 &&
        ops[ti + 3] === 0x10 && vals[ti + 3] === 3 &&
        ops[ti + 4] === 0x04) {
      const tix = vals[ti + 2];
      if (tix < 0 || tix >= fn.tags.length) return null;
      ti += 5;
      const yes = parseJump();
      if (!yes || ti >= tlen || ops[ti] !== 0x05) return null;
      ti++;
      cases.push(fn.tags[tix], yes.edge, yes.target);
      const res = parseSwitchRest(slot, cases);
      if (!res || ti >= tlen || ops[ti] !== 0x0b) return null;
      ti++;
      return res;
    }
    const other = parseJump();
    if (!other) return null;
    return { k: TERM_SWITCH, slot, cases, otherEdge: other.edge, otherTarget: other.target };
  };

  while (ti < tlen) {
    if (ops[ti] === 0x10 && vals[ti] === 1) {
      opCalls++;
      ti++;
      continue;
    }
    if (ops[ti] === 0x10 && vals[ti] === 6) {
      ti++;
      if (ti >= tlen) { ok = false; break; }
      if (ops[ti] === 0x00) {
        parsedTerms.push({ k: TERM_UNREACHABLE });
        ti++;
        continue;
      }
      const jmp = parseJump();
      if (jmp) {
        parsedTerms.push({ k: TERM_GOTO, edge: jmp.edge, target: jmp.target });
        continue;
      }
      if (ti + 4 < tlen &&
          ops[ti] === 0x20 && vals[ti] === 0 &&
          ops[ti + 1] === 0x41 &&
          ops[ti + 2] === 0x10 && vals[ti + 2] === 5 &&
          ops[ti + 3] === 0x41 && vals[ti + 3] === 0 &&
          ops[ti + 4] === 0x0f) {
        parsedTerms.push({ k: TERM_RETURN, slot: vals[ti + 1] });
        ti += 5;
        continue;
      }
      if (ti + 3 < tlen &&
          ops[ti] === 0x20 && vals[ti] === 0 &&
          ops[ti + 1] === 0x41 &&
          ops[ti + 2] === 0x10 && vals[ti + 2] === 2 &&
          ops[ti + 3] === 0x04) {
        const slot = vals[ti + 1];
        ti += 4;
        const yes = parseJump();
        if (!yes || ti >= tlen || ops[ti] !== 0x05) { ok = false; break; }
        ti++;
        const no = parseJump();
        if (!no || ti >= tlen || ops[ti] !== 0x0b) { ok = false; break; }
        ti++;
        parsedTerms.push({
          k: TERM_BRANCH, slot,
          yesEdge: yes.edge, yesTarget: yes.target,
          noEdge: no.edge, noTarget: no.target,
        });
        continue;
      }
      if (ti + 4 < tlen &&
          ops[ti] === 0x20 && vals[ti] === 0 &&
          ops[ti + 1] === 0x41 &&
          ops[ti + 2] === 0x41 &&
          ops[ti + 3] === 0x10 && vals[ti + 3] === 3 &&
          ops[ti + 4] === 0x04) {
        const slot = vals[ti + 1];
        const tix = vals[ti + 2];
        if (tix < 0 || tix >= fn.tags.length) { ok = false; break; }
        ti += 5;
        const yes = parseJump();
        if (!yes || ti >= tlen || ops[ti] !== 0x05) { ok = false; break; }
        ti++;
        const cases = [fn.tags[tix], yes.edge, yes.target];
        const sw = parseSwitchRest(slot, cases);
        if (!sw || ti >= tlen || ops[ti] !== 0x0b) { ok = false; break; }
        ti++;
        parsedTerms.push(sw);
        continue;
      }
      ok = false;
      break;
    }
    ti++;
  }
  if (!ok || opCalls !== nonNullSites || parsedTerms.length !== nullPcs.length) return;

  const siteLen = fn.sites.length;
  const edgeLen = fn.edges.length;
  const checkJump = (edge, target) =>
    target >= 0 && target < siteLen && (edge === -1 || (edge >= 0 && edge < edgeLen));
  for (let bi = 0; bi < parsedTerms.length; bi++) {
    const t = parsedTerms[bi];
    if (t.k === TERM_GOTO && !checkJump(t.edge, t.target)) { ok = false; break; }
    if (t.k === TERM_BRANCH && (!checkJump(t.yesEdge, t.yesTarget) || !checkJump(t.noEdge, t.noTarget))) {
      ok = false;
      break;
    }
    if (t.k === TERM_SWITCH) {
      if (!checkJump(t.otherEdge, t.otherTarget)) { ok = false; break; }
      for (let ci = 0; ci < t.cases.length; ci += 3) {
        if (!checkJump(t.cases[ci + 1], t.cases[ci + 2])) { ok = false; break; }
      }
    }
  }
  if (!ok) return;

  const terms = makePacked(siteLen, null);
  let maxSlot = fn.slotCount - 1;
  for (let bi = 0; bi < nullPcs.length; bi++) {
    const t = parsedTerms[bi];
    terms[nullPcs[bi]] = t;
    if (t && t.slot !== undefined && t.slot > maxSlot) maxSlot = t.slot;
  }
  fn.slotCount = maxSlot + 1;
  fn.terms = terms;
}

class Runtime {
  constructor(options) {
    this.maxDepth = options.maxCallDepth ?? 4096;
    this.frames = [];
    this.frameCount = 0;
    this.nextId = 1;
    this.syncDepth = 0;
    this.vmStack = [];
    this.vmSp = 0;
    this.edgeTmp = [];
    this.scheduler = new Scheduler();
    this.constants = new Map();
    this.active = new Set();
    this.trace = [];
    this.output = [];
    this.outputBytes = 0;
    this.captureOutput = options.captureOutput !== false;
    this.maxOutputBytes = options.maxOutputBytes ?? Infinity;
    if (typeof options.stdinBase64 === "string") {
      const bin = atob(options.stdinBase64);
      const raw = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) raw[i] = bin.charCodeAt(i);
      this.stdinSource = raw;
    } else {
      this.stdinSource = options.stdin;
    }
    this.liveStdin = options.liveStdin === true && this.stdinSource == null;
    if (this.liveStdin) this.stdinSource = new Uint8Array();
    this.stdinPos = 0;
    this.scratchBuffer = null;
    this.scratch = null;
    this.fastBase = 0;
    this.fastEnd = 0;
    this.fastReady = false;
    this.fastBuf = null;
    this.fastU8 = null;
    this.fastI32 = null;
    this.fastI64 = null;
    this.fastF64 = null;
    this.fastActive = false;
    this.allowAsyncIo = false;
    this.allowNet = options.allowNet === true;
    this.netMod = null;
    this.netHandles = new Map();
    this.nextNetHandle = 1n;
    this.activeTimers = new Set();
    this.wasmModule = null;
    this.parWorkers = null;
    this.parActiveJobs = new Set();
    this.parClosing = false;
    this.parInSab = null;
    this.parOutSab = null;
    this.parJobId = 1;
    this.reachCompiled = false;
    this.eqHashCallees = [];
    this.witnessMap = new Map();
    this.stepDecoder = null;
    this.fastEnumLayouts = new Map();
    this.schemaTypes = new Map();
    this.hasSchemaTypes = false;
    this.fastInitBase = 0;
    this.liveEnumHandles = [];
    this.cachedBytes = [];
  }

  registerLiveEnumHandle(v) {
    if (typeof WeakRef !== "undefined" && v && v._wPtr !== 0) {
      this.liveEnumHandles.push(new WeakRef(v));
    }
    return v;
  }

  _onParWorkerFail(_worker, _err) {
    const ws = this.parWorkers;
    this.parWorkers = null;
    this.parClosing = true;
    if (ws) {
      for (const w of ws) {
        try { w.terminate().catch(() => {}); } catch (_) {}
      }
    }
    if (this.parActiveJobs.size > 0) {
      const jobs = Array.from(this.parActiveJobs);
      this.parActiveJobs.clear();
      for (const failJob of jobs) {
        try { failJob(); } catch (_) {}
      }
    }
  }

  closeFileLocks() {}

  async closeResources() {
    this.closeFileLocks();
    for (const t of this.activeTimers) {
      if (t.isImm) clearImmediate(t.id);
      else clearTimeout(t.id);
    }
    this.activeTimers.clear();
    for (const h of this.netHandles.values()) {
      try {
        if (h.kind === "listener") h.server.close();
        else if (h.kind === "stream") h.socket.destroy();
      } catch (_) {}
    }
    this.netHandles.clear();
    this.parClosing = true;
    if (this.parActiveJobs.size > 0) {
      const jobs = Array.from(this.parActiveJobs);
      this.parActiveJobs.clear();
      for (const failJob of jobs) {
        try { failJob(); } catch (_) {}
      }
    }
    if (this.parWorkers) {
      const ws = this.parWorkers;
      this.parWorkers = null;
      await Promise.all(ws.map(w => w.terminate().catch(() => {})));
    }
  }

  // All three reads share the unread suffix, including any body bytes in
  // the same chunk as a header. Only refill on demand, never wait for EOF
  // when a line or a fixed-size body is already complete.
  readStdin(op, count) {
    const line = op === "read_stdin_line";
    const binary = op === "read_stdin_bytes";
    if (binary && count < 0n) return err("io error");
    if (binary && count === 0n) return ok(bytes(new Uint8Array()));
    if (typeof this.stdinSource === "string") {
      if (!isWellFormedUtf16(this.stdinSource)) {
        this.stdinSource = new Uint8Array();
        return err("invalid UTF-8");
      }
      this.stdinSource = utf8Encoder.encode(this.stdinSource);
    }
    if (!(this.stdinSource instanceof Uint8Array)) return err("io error");
    const result = { data: new Uint8Array(), used: 0 };
    const maxCap = line ? MAX_STDIN_LINE_BYTES : MAX_STDIN_BYTES;
    const requested = binary ? Number(count) : maxCap;
    const limit = Math.min(requested, maxCap);
    let sawNewline = false;
    while (result.used < limit) {
      if (this.stdinPos === this.stdinSource.length) {
        if (!this.liveStdin) {
          if (line && !result.used) return ok(none);
          break;
        }
        if (!this.fs) return err("io error");
        const chunk = new Uint8Array(8192);
        try {
          const n = this.fs.readSync(0, chunk, 0, chunk.length, null);
          this.stdinSource = chunk.subarray(0, n);
          this.stdinPos = 0;
          if (n === 0) this.liveStdin = false;
        } catch (error) {
          if (error.code === "EINTR" || error.code === "EAGAIN") continue;
          return err("io error");
        }
      }
      const input = this.stdinSource;
      const lf = line ? input.indexOf(10, this.stdinPos) : -1;
      const rem = limit - result.used;
      const end = lf >= 0 && lf - this.stdinPos <= rem ? lf : Math.min(input.length, this.stdinPos + rem);
      appendBytes(result, input.subarray(this.stdinPos, end));
      this.stdinPos = end;
      if (lf >= 0 && lf === end) {
        this.stdinPos++;
        if (result.used && result.data[result.used - 1] === 13) result.used--;
        sawNewline = true;
        break;
      }
    }
    if (line && !sawNewline && result.used >= MAX_STDIN_LINE_BYTES) {
      if (this.stdinPos < this.stdinSource.length) {
        if (this.stdinSource[this.stdinPos] === 10) {
          this.stdinPos++;
          if (result.used && result.data[result.used - 1] === 13) result.used--;
        } else {
          return err("io error");
        }
      } else if (this.liveStdin) {
        return err("io error");
      }
    }
    if (!line && !binary && result.used >= MAX_STDIN_BYTES &&
        (this.stdinPos < this.stdinSource.length || this.liveStdin)) {
      return err("io error");
    }
    const data = result.data.subarray(0, result.used);
    if (binary) return ok(bytes(data));
    try {
      const text = utf8Decoder.decode(data);
      return ok(line ? some(text) : text);
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      return err("invalid UTF-8");
    }
  }

  async load(bytes) {
    const frames = this.frames;
    const edgeTmp = this.edgeTmp;
    const imports = {
      pc: id => frames[id].pc,
      op: (id, pc) => this.op(frames[id], pc),
      truth: (id, slot) => Number(frames[id].slots[slot]),
      tag(id, slot, i) {
        const f = frames[id];
        if (i < 0 || i >= f.fn.tags.length) invalid("tag index out of bounds");
        return Number(f.slots[slot].tag === f.fn.tags[i]);
      },
      edge(id, i) {
        const f = frames[id];
        if (i < 0 || i >= f.fn.edges.length) invalid("edge index out of bounds");
        const pair = f.fn.edges[i];
        const dst = pair[0], src = pair[1];
        const n = dst.length;
        if (n !== src.length) invalid("edge arity mismatch");
        const slots = f.slots;
        if (n === 1) {
          slots[dst[0]] = slots[src[0]];
        } else if (n === 2) {
          const v0 = slots[src[0]], v1 = slots[src[1]];
          slots[dst[0]] = v0;
          slots[dst[1]] = v1;
        } else if (n === 3) {
          const v0 = slots[src[0]], v1 = slots[src[1]], v2 = slots[src[2]];
          slots[dst[0]] = v0;
          slots[dst[1]] = v1;
          slots[dst[2]] = v2;
        } else {
          for (let j = 0; j < n; j++) edgeTmp[j] = slots[src[j]];
          for (let j = 0; j < n; j++) slots[dst[j]] = edgeTmp[j];
        }
      },
      finish(id, slot) {
        const f = frames[id];
        f.result = f.slots[slot];
      },
      tick: id => {
        const f = frames[id];
        const budget = f.budget;
        if (budget && budget.steps-- === 0) {
          diagnostic("E_CTFE", "constant evaluation step budget exceeded", "initializer", f.at);
        }
      },
    };
    this.wasmModule = await WebAssembly.compile(bytes);
    const instance = await WebAssembly.instantiate(this.wasmModule, { keel_rt: imports });
    const exports = instance.exports;
    if (!exports || !exports.memory || !exports.__keel_table ||
        typeof exports.__keel_meta_ptr !== "function" || typeof exports.__keel_meta_len !== "function") {
      throw new Error("invalid Keel WASM exports");
    }
    this.memory = exports.memory;
    this.scratchBuffer = this.memory.buffer;
    this.scratch = new Int32Array(this.memory.buffer, 0, 8);
    const metaPtr = exports.__keel_meta_ptr() >>> 0;
    const metaLen = exports.__keel_meta_len() >>> 0;
    if (metaLen > MAX_META_BYTES || metaPtr + metaLen > this.memory.buffer.byteLength) {
      throw new Error("Keel WASM metadata out of memory bounds");
    }
    const data = new Uint8Array(this.memory.buffer, metaPtr, metaLen);
    checkJsonDepth(data, MAX_JSON_DEPTH);
    const metadata = JSON.parse(utf8Decoder.decode(data));
    if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
      throw new Error("invalid Keel WASM metadata");
    }
    if (metadata.version !== 3) throw new Error("unsupported Keel WASM ABI version");
    if (!Array.isArray(metadata.sources) || !Array.isArray(metadata.spans) ||
        !Array.isArray(metadata.functions) || !Array.isArray(metadata.schemas) ||
        !Array.isArray(metadata.consts)) {
      throw new Error("invalid Keel WASM metadata");
    }
    this.defaultEntry = typeof metadata.entry === "string" && metadata.entry.length > 0 ? metadata.entry : "main";
    let hasIoOp = false, hasAsyncIoOp = false, hasParOp = false, hasFast = false;
    for (let fi = 0; fi < metadata.functions.length; fi++) {
      const mfn = metadata.functions[fi];
      if (mfn?.fast != null) hasFast = true;
      if (Array.isArray(mfn?.sites)) {
        for (let si = 0; si < mfn.sites.length; si++) {
          const op = mfn.sites[si]?.[0];
          if (op === "Io_op") hasIoOp = true;
          else if (op === "Async_io_op") hasAsyncIoOp = true;
          else if (op === "Par_map" || op === "Par_reduce") hasParOp = true;
        }
      }
    }
    const isNode = typeof process !== "undefined" && !!process.versions?.node;
    if (isNode && (hasIoOp || hasAsyncIoOp)) {
      this.fs = await import("node:fs").catch(() => null);
      this.childProcess = await import("node:child_process").catch(() => null);
      this.os = await import("node:os").catch(() => null);
      this.path = await import("node:path").catch(() => null);
      if (hasAsyncIoOp) {
        this.netMod = await import("node:net").catch(() => null);
      }
    }
    if (isNode && hasParOp && hasFast && !this.os) {
      this.os = await import("node:os").catch(() => null);
    }
    const spans = metadata.spans.map(entry => {
      if (!Array.isArray(entry) || entry.length !== 5) throw new Error("invalid Keel WASM metadata");
      const [src, start, stop, line, col] = entry;
      if (!Number.isInteger(src) || src < 0 || src >= metadata.sources.length) {
        throw new Error("Keel WASM metadata span source index out of bounds");
      }
      return { source: metadata.sources[src], start, stop, line, col };
    });
    this.schemas = new Map(metadata.schemas.map(entry => {
      if (!Array.isArray(entry) || entry.length !== 3) throw new Error("invalid Keel WASM metadata");
      const [name, kind, fields] = entry;
      if (typeof name !== "string" || (kind !== "record" && kind !== "class" && kind !== "enum") || !Array.isArray(fields)) {
        throw new Error("invalid Keel WASM metadata");
      }
      const indexMap = new Map();
      for (let i = 0; i < fields.length; i++) indexMap.set(fields[i], i);
      return [name, { name, kind, fields, indexMap }];
    }));
    this.schemaTypes = new Map();
    this.hasSchemaTypes = metadata.schema_types !== undefined;
    if (this.hasSchemaTypes) {
      if (!Array.isArray(metadata.schema_types)) throw new Error("invalid Keel WASM schema_types metadata");
      for (let si = 0; si < metadata.schema_types.length; si++) {
        const entry = metadata.schema_types[si];
        if (!Array.isArray(entry) || entry.length !== 3) throw new Error("invalid Keel WASM schema_types entry");
        const [name, kind, entries] = entry;
        if (typeof name !== "string" || (kind !== "class" && kind !== "enum" && kind !== "poly_enum") || !Array.isArray(entries)) {
          throw new Error("invalid Keel WASM schema_types entry");
        }
        if (this.schemaTypes.has(name)) throw new Error("duplicate Keel WASM schema_types entry");
        for (let ei = 0; ei < entries.length; ei++) {
          if (typeof entries[ei] !== "string") throw new Error("invalid Keel WASM schema_types item");
        }
        this.schemaTypes.set(name, { kind, entries });
      }
    }
    const tableLen = exports.__keel_table.length;
    const fnList = [];
    this.functions = new Map(metadata.functions.map((fn, i) => {
      if (!fn || typeof fn !== "object" || typeof fn.name !== "string" ||
          !Array.isArray(fn.sites) || !Array.isArray(fn.edges) || !Array.isArray(fn.tags) ||
          !Number.isInteger(fn.entry) || fn.entry < 0 || fn.entry >= fn.sites.length) {
        throw new Error("invalid Keel WASM metadata");
      }
      if (i >= tableLen) throw new Error("Keel WASM function table index out of bounds");
      const step = exports.__keel_table.get(i);
      if (typeof step !== "function") throw new Error("invalid Keel WASM function table entry");
      const sites = fn.sites.map((packed, pc) => {
        if (packed === null) return null;
        if (!Array.isArray(packed) || packed.length !== 6) throw new Error("invalid Keel WASM metadata");
        const [op, imm, ty, dst, args, at] = packed;
        if (!Number.isInteger(at) || at < 0 || at >= spans.length ||
            !Number.isInteger(dst) || dst < 0 || !Array.isArray(args)) {
          throw new Error("Keel WASM metadata site index out of bounds");
        }
        const argc = args.length;
        return {
          op, imm, ty, dst, args, argc,
          a0: argc > 0 ? args[0] : -1,
          a1: argc > 1 ? args[1] : -1,
          a2: argc > 2 ? args[2] : -1,
          at: spans[at], next: pc + 1, opId: OP_OTHER, aux: null, icSchema: null, icIdx: -1,
        };
      });
      let fastExec = null;
      if (fn.fast != null) {
        if (!Array.isArray(fn.fast) || fn.fast.length !== 4) throw new Error("invalid Keel WASM metadata");
        const [ftIdx, fParams, fRet, fMut] = fn.fast;
        const fnCount = metadata.functions.length;
        const isRetEnum = typeof fRet === "string" && fRet.startsWith("E|");
        if (!Number.isInteger(ftIdx) || ftIdx < fnCount || ftIdx >= tableLen ||
            !Array.isArray(fParams) || fParams.length !== fn.params.length ||
            (!isRetEnum && fRet !== "J" && fRet !== "D" && fRet !== "B" && fRet !== "R" && fRet !== "U") ||
            typeof fMut !== "boolean") {
          throw new Error("invalid Keel WASM fast metadata");
        }
        const getEnumLayout = spec => {
          let el = this.fastEnumLayouts.get(spec);
          if (!el) {
            el = parseFastEnumSpec(spec, this.schemas, this.schemaTypes);
            this.fastEnumLayouts.set(spec, el);
          }
          return el;
        };
        const retEnum = isRetEnum ? getEnumLayout(fRet) : null;
        const fFunc = exports.__keel_table.get(ftIdx);
        if (typeof fFunc !== "function") throw new Error("invalid Keel WASM fast table entry");
        let wasmArity = 3; // trailing (depth, arena_ptr, arena_end)
        const parsedParams = fParams.map(sp => {
          if (sp === "J") { wasmArity += 1; return { k: 0 }; }
          if (sp === "D") { wasmArity += 1; return { k: 1 }; }
          if (sp === "B") { wasmArity += 1; return { k: 2 }; }
          if (sp === "R") { wasmArity += 1; return { k: 3 }; }
          if (sp === "U") { wasmArity += 1; return { k: 4 }; }
          if (sp === "Y") { wasmArity += 2; return { k: 5 }; }
          if (sp === "LI") { wasmArity += 2; return { k: 6 }; }
          if (sp === "LF") { wasmArity += 2; return { k: 7 }; }
          if (typeof sp === "string" && sp.startsWith("LC|")) {
            const parts = sp.split("|");
            if (parts.length !== 3 || parts[1].length === 0 || parts[2].length === 0) {
              throw new Error("invalid Keel WASM LC spec");
            }
            const sc = this.schemas.get(parts[1]);
            const fspec = parts[2];
            if (!sc || sc.kind !== "class" || sc.fields.length !== fspec.length) {
              throw new Error("invalid Keel WASM LC schema");
            }
            const st = this.schemaTypes.get(parts[1]);
            if (this.hasSchemaTypes) {
              if (!st || st.kind !== "class" || st.entries.length !== fspec.length) {
                throw new Error("Keel WASM LC schema type mismatch");
              }
            }
            const isF64 = new Array(fspec.length);
            let allF64 = true;
            for (let fi = 0; fi < fspec.length; fi++) {
              const ch = fspec[fi];
              if (ch !== "D" && ch !== "J") throw new Error("invalid Keel WASM LC field code");
              if (st && st.entries[fi] !== ch) throw new Error("Keel WASM LC field type mismatch");
              isF64[fi] = ch === "D";
              if (!isF64[fi]) allF64 = false;
            }
            wasmArity += 2;
            return { k: 8, owner: parts[1], fields: sc.fields, isF64, allF64 };
          }
          if (typeof sp === "string" && sp.startsWith("E|")) {
            wasmArity += 1;
            return { k: 9, enumLayout: getEnumLayout(sp) };
          }
          if (typeof sp === "string" && sp.startsWith("C|")) {
            const parts = sp.split("|");
            if (parts.length !== 3 || parts[1].length === 0 || parts[2].length === 0) {
              throw new Error("invalid Keel WASM C spec");
            }
            const sc = this.schemas.get(parts[1]);
            const fspec = parts[2];
            if (!sc || sc.kind !== "class" || sc.fields.length !== fspec.length) {
              throw new Error("invalid Keel WASM C schema");
            }
            const st = this.schemaTypes.get(parts[1]);
            if (!st || st.kind !== "class" || st.entries.length !== fspec.length) {
              throw new Error("missing or invalid trusted Keel WASM C schema types");
            }
            const codes = new Int32Array(fspec.length);
            for (let fi = 0; fi < fspec.length; fi++) {
              const ch = fspec[fi];
              if (st.entries[fi] !== ch) throw new Error("Keel WASM C field type mismatch");
              if (ch === "J") codes[fi] = 0;
              else if (ch === "D") codes[fi] = 1;
              else if (ch === "B") codes[fi] = 2;
              else if (ch === "Y") codes[fi] = 3;
              else throw new Error("invalid Keel WASM C field code: " + ch);
            }
            wasmArity += 1;
            return { k: 10, owner: parts[1], codes };
          }
          if (sp === "SB") {
            wasmArity += 1;
            return { k: 11 };
          }
          throw new Error("invalid Keel WASM fast param spec: " + sp);
        });
        if (fFunc.length !== wasmArity) throw new Error("invalid Keel WASM fast table arity");
        fastExec = {
          fn: fFunc, tableIdx: ftIdx, params: parsedParams, ret: fRet, retEnum, mutates: fMut, wasmArity,
          argBuf: makePacked(wasmArity, 0), wbItems: [], wbPtr: [], wbIsF64: [], wbAllF64: [],
          wbClasses: [], wbClassPtrs: [], wbClassCodes: [],
          wbSbs: [], wbSbPtrs: [], wbSbInitUsed: [],
        };
      }
      const fnObj = {
        ...fn, fnIndex: i, sites, step, canSuspend: false, localCanSuspend: false, fastExec,
        terms: null, termsDecoded: false,
        vmCode: null, vmAux: null, vmBig: null, vmCall: null, vmSchema: null, vmSites: null, vmEntry: 0, slotCount: 0,
        usesEqHash: false, usesClosures: false, directCallees: [], closureTargets: [], hasUnknownClosure: false,
      };
      fnList.push(fnObj);
      return [fn.name, fnObj];
    }));
    this.fastBase = (this.memory.buffer.byteLength + 7) & ~7;
    this.fastInitBase = this.fastBase;
    this.fastEnd = this.memory.buffer.byteLength;
    this.initializers = new Map(metadata.consts);
    this.stepDecoder = prepareStepDecoder(bytes, fnList.length);
    this.compileSites();
    if (isNode && hasParOp && hasFast) {
      await this.initParWorkers();
    }
  }

  async initParWorkers() {
    const spawned = [];
    try {
      const wt = await import("node:worker_threads");
      if (!wt.isMainThread) return;
      const cpus = this.os?.cpus?.()?.length || 4;
      const nWorkers = Math.min(4, Math.max(2, cpus));
      const url = new URL(import.meta.url);
      this.parClosing = false;
      const readyPromises = [];
      for (let i = 0; i < nWorkers; i++) {
        const w = new wt.Worker(url, {
          workerData: { keelWasmWorker: true, wasmModule: this.wasmModule },
        });
        w.unref?.();
        spawned.push(w);
        let ready = false;
        const p = new Promise((resolve, reject) => {
          const onMsg = msg => {
            if (msg && msg.ready) {
              ready = true;
              w.off("message", onMsg);
              resolve();
            }
          };
          w.on("message", onMsg);
          // Persistent error and unexpected-exit handlers stay attached for the full worker lifetime.
          w.on("error", err => {
            if (!ready) { w.off("message", onMsg); reject(err); }
            else this._onParWorkerFail(w, err);
          });
          w.on("exit", code => {
            if (!ready) { w.off("message", onMsg); reject(new Error("worker exited during startup: " + code)); }
            else if (!this.parClosing) this._onParWorkerFail(w, new Error("worker exited unexpectedly: " + code));
          });
        });
        readyPromises.push(p);
      }
      await Promise.all(readyPromises);
      this.parWorkers = spawned;
    } catch (_) {
      this.parClosing = true;
      this.parWorkers = null;
      await Promise.all(spawned.map(w => w.terminate().catch(() => {})));
    }
  }

  compileSites() {
    const eqHashCallees = [];
    const witnessMap = new Map();
    for (const fn of this.functions.values()) {
      const dot = fn.name.lastIndexOf(".");
      if (dot >= 0) {
        const m = fn.name.slice(dot + 1);
        let arr = witnessMap.get(m);
        if (!arr) { arr = []; witnessMap.set(m, arr); }
        arr.push(fn);
        if (m === "eq" || m === "hash") eqHashCallees.push(fn);
      }
    }
    this.eqHashCallees = eqHashCallees;
    this.witnessMap = witnessMap;

    for (const fn of this.functions.values()) {
      let maySuspend = false;
      const directCallees = [];
      const fnClosureTargets = [];
      let maxSlot = -1;
      for (let i = 0; i < fn.params.length; i++) {
        if (fn.params[i] > maxSlot) maxSlot = fn.params[i];
      }
      for (let ei = 0; ei < fn.edges.length; ei++) {
        const [dst, src] = fn.edges[ei];
        for (let j = 0; j < dst.length; j++) if (dst[j] > maxSlot) maxSlot = dst[j];
        for (let j = 0; j < src.length; j++) if (src[j] > maxSlot) maxSlot = src[j];
      }
      for (const site of fn.sites) {
        if (!site) continue;
        if (site.dst > maxSlot) maxSlot = site.dst;
        for (let ai = 0; ai < site.args.length; ai++) {
          if (site.args[ai] > maxSlot) maxSlot = site.args[ai];
        }
        const { op, imm, ty } = site;
        switch (op) {
          case "Literal":
            site.opId = OP_LIT;
            site.aux = literal(imm);
            break;
          case "Const_get":
            site.opId = OP_CONST_GET;
            break;
          case "Unary":
            site.opId = OP_UNARY;
            break;
          case "Binary":
            if (imm === "+") site.opId = OP_BIN_INT_ADD;
            else if (imm === "-") site.opId = OP_BIN_INT_SUB;
            else if (imm === "*") site.opId = OP_BIN_INT_MUL;
            else if (imm === "/") site.opId = OP_BIN_DIV;
            else if (imm === "%") site.opId = OP_BIN_REM;
            else if (imm === "&") site.opId = OP_BIN_BIT_AND;
            else if (imm === "|") site.opId = OP_BIN_BIT_OR;
            else if (imm === "^") site.opId = OP_BIN_BIT_XOR;
            else if (imm === "<<") site.opId = OP_BIN_SHL;
            else if (imm === ">>") site.opId = OP_BIN_SHR;
            else if (imm === ">>>") site.opId = OP_BIN_USHR;
            else if (imm === "<") site.opId = OP_BIN_LT;
            else if (imm === "<=") site.opId = OP_BIN_LE;
            else if (imm === ">") site.opId = OP_BIN_GT;
            else if (imm === ">=") site.opId = OP_BIN_GE;
            else if (imm === "==") { site.opId = OP_BIN_EQ; fn.usesEqHash = true; }
            else if (imm === "!=") { site.opId = OP_BIN_NE; fn.usesEqHash = true; }
            else site.opId = OP_BIN_OTHER;
            break;
          case "Int_op":
            if (imm === "wrapping_add") site.opId = OP_INT_WRAP_ADD;
            else if (imm === "wrapping_sub") site.opId = OP_INT_WRAP_SUB;
            else if (imm === "wrapping_mul") site.opId = OP_INT_WRAP_MUL;
            else if (imm === "wrapping_shl") site.opId = OP_INT_WRAP_SHL;
            else if (imm === "wrapping_shr") site.opId = OP_INT_WRAP_SHR;
            else if (imm === "wrapping_ushr") site.opId = OP_INT_WRAP_USHR;
            else if (imm === "to_float") site.opId = OP_INT_TO_FLOAT;
            else if (imm === "to_int") site.opId = OP_INT_TO_INT;
            else if (imm === "to_bits") site.opId = OP_INT_TO_BITS;
            else site.opId = OP_INT_OTHER;
            break;
          case "Tuple_make": site.opId = OP_TUPLE_MAKE; break;
          case "Tuple_get": site.opId = OP_TUPLE_GET; break;
          case "Payload":
            site.opId = imm === 0 ? OP_PAYLOAD_0 : imm === 1 ? OP_PAYLOAD_1 : imm === 2 ? OP_PAYLOAD_2 : OP_PAYLOAD;
            break;
          case "Construct":
            site.opId = OP_CONSTRUCT;
            site.aux = this.schemas.get(imm);
            break;
          case "Field_get": site.opId = imm === "len" ? OP_FIELD_LEN : OP_FIELD_GET; break;
          case "Field_set": site.opId = OP_FIELD_SET; break;
          case "Copy": site.opId = OP_COPY; break;
          case "Variant":
            if (site.argc === 0) {
              site.opId = OP_LIT;
              site.aux = variant0(imm[0], imm[1]);
            } else if (site.argc === 1) {
              site.opId = OP_VARIANT_1;
              site.vOwner = imm[0];
              site.vTag = imm[1];
            } else if (site.argc === 2) {
              site.opId = OP_VARIANT_2;
              site.vOwner = imm[0];
              site.vTag = imm[1];
            } else if (site.argc === 3) {
              site.opId = OP_VARIANT_3;
              site.vOwner = imm[0];
              site.vTag = imm[1];
            } else {
              site.opId = OP_VARIANT;
              site.vOwner = imm[0];
              site.vTag = imm[1];
            }
            break;
          case "Tag_is": site.opId = OP_TAG_IS; break;
          case "List_make": site.opId = OP_LIST_MAKE; break;
          case "Index": site.opId = OP_INDEX; break;
          case "Collection_new": site.opId = OP_COLL_NEW; break;
          case "Collection_op": case "Builder_op":
            if (imm === "push") site.opId = OP_COLL_PUSH;
            else if (imm === "pop") site.opId = OP_COLL_POP;
            else if (imm === "set") site.opId = OP_COLL_SET;
            else if (imm === "byte_at") site.opId = OP_COLL_BYTE_AT;
            else if (imm === "len") site.opId = OP_COLL_LEN;
            else if (imm === "push_byte") site.opId = OP_COLL_PUSH_BYTE;
            else if (imm === "set_byte") site.opId = OP_COLL_SET_BYTE;
            else if (imm === "get") { site.opId = OP_COLL_GET_LIST; fn.usesEqHash = true; }
            else if (imm === "insert" || imm === "remove" || imm === "contains") {
              site.opId = OP_COLL_SYNC;
              fn.usesEqHash = true;
            } else if (imm === "map" || imm === "for_each") {
              site.opId = OP_COLL_SYNC;
              fn.usesClosures = true;
            } else {
              site.opId = OP_COLL_SYNC;
            }
            break;
          case "Builder_new":
            site.opId = OP_BUILDER_NEW;
            site.aux = ty.slice("Scoped_mut:".length);
            break;
          case "Builder_freeze": site.opId = OP_BUILDER_FREEZE; break;
          case "Slice_borrow": site.opId = OP_SLICE_BORROW; break;
          case "String_op": case "Slice_op":
            if (imm === "byte_at") site.opId = OP_COLL_BYTE_AT;
            else if (imm === "push_string") site.opId = OP_STR_PUSH;
            else if (imm === "bytes" || imm === "from_string") site.opId = OP_STR_BYTES;
            else if (imm === "to_string") site.opId = OP_STR_TO_STRING;
            else site.opId = OP_STRING_OP;
            break;
          case "Io_op": site.opId = OP_IO_OP; break;
          case "Cell_new": site.opId = OP_CELL_NEW; break;
          case "Cell_get": site.opId = OP_CELL_GET; break;
          case "Cell_set": site.opId = OP_CELL_SET; break;
          case "Closure_make": {
            site.opId = OP_CLOSURE_MAKE;
            const ct = this.functions.get(imm);
            if (!ct) fn.hasUnknownClosure = true;
            else fnClosureTargets.push(ct);
            break;
          }
          case "Call_direct": {
            site.opId = OP_CALL_DIRECT;
            const target = this.functions.get(imm);
            site.aux = target ?? null;
            if (target) directCallees.push(target);
            else maySuspend = true;
            break;
          }
          case "Call_indirect":
            site.opId = OP_CALL_INDIRECT;
            fn.usesClosures = true;
            break;
          case "Evidence_make": site.opId = OP_EVIDENCE_MAKE; break;
          case "Call_witness": {
            site.opId = OP_CALL_WITNESS;
            const impls = witnessMap.get(imm);
            if (impls) {
              for (let wi = 0; wi < impls.length; wi++) directCallees.push(impls[wi]);
            }
            if (imm === "eq" || imm === "hash") fn.usesEqHash = true;
            break;
          }
          case "Ref_eq": site.opId = OP_REF_EQ; break;
          case "Panic": site.opId = OP_PANIC; break;
          case "Trace": site.opId = OP_TRACE; break;
          case "Recover_enter":
            site.opId = OP_RECOVER_ENTER;
            if (Array.isArray(imm) && imm[1] > maxSlot) maxSlot = imm[1];
            break;
          case "Recover_exit": site.opId = OP_RECOVER_EXIT; break;
          case "Simd_op": site.opId = OP_SIMD_OP; break;
          case "Defer_push":
            site.opId = OP_DEFER_PUSH;
            maySuspend = true;
            break;
          default:
            maySuspend = true;
            break;
        }
      }
      if (fn.terms) {
        for (let ti = 0; ti < fn.terms.length; ti++) {
          const t = fn.terms[ti];
          if (t && t.slot !== undefined && t.slot > maxSlot) maxSlot = t.slot;
        }
      }
      fn.slotCount = maxSlot + 1;
      fn.localCanSuspend = maySuspend;
      fn.canSuspend = maySuspend;
      fn.directCallees = directCallees;
      fn.closureTargets = fnClosureTargets;
    }
    // Conservative default until finalizeReachability(roots) narrows to reachable subgraph.
    this.finalizeReachability(null);
  }

  finalizeReachability(rootNames) {
    let reach;
    if (rootNames === null) {
      reach = Array.from(this.functions.values());
    } else {
      const seen = new Set();
      const q = [];
      const enqueue = fn => {
        if (fn && !seen.has(fn)) { seen.add(fn); q.push(fn); }
      };
      for (let i = 0; i < rootNames.length; i++) enqueue(this.functions.get(rootNames[i]));
      for (const initFn of this.initializers.values()) enqueue(this.functions.get(initFn));
      let addedEqHash = false;
      for (let qi = 0; qi < q.length; qi++) {
        const fn = q[qi];
        for (let i = 0; i < fn.directCallees.length; i++) enqueue(fn.directCallees[i]);
        for (let i = 0; i < fn.closureTargets.length; i++) enqueue(fn.closureTargets[i]);
        if (fn.usesEqHash && !addedEqHash) {
          addedEqHash = true;
          for (let i = 0; i < this.eqHashCallees.length; i++) enqueue(this.eqHashCallees[i]);
        }
      }
      reach = q;
    }
    const reachSet = new Set(reach);
    const closureTargets = [];
    let hasUnknownClosure = false;
    for (let i = 0; i < reach.length; i++) {
      const fn = reach[i];
      fn.canSuspend = fn.localCanSuspend;
      if (fn.hasUnknownClosure) hasUnknownClosure = true;
      for (let j = 0; j < fn.closureTargets.length; j++) closureTargets.push(fn.closureTargets[j]);
    }
    let changed = true;
    while (changed) {
      changed = false;
      let anyEqHashSuspends = false;
      for (let i = 0; i < this.eqHashCallees.length; i++) {
        const eh = this.eqHashCallees[i];
        if (reachSet.has(eh) && eh.canSuspend) { anyEqHashSuspends = true; break; }
      }
      let anyClosureSuspends = hasUnknownClosure;
      if (!anyClosureSuspends) {
        for (let i = 0; i < closureTargets.length; i++) {
          if (closureTargets[i].canSuspend) { anyClosureSuspends = true; break; }
        }
      }
      for (let i = 0; i < reach.length; i++) {
        const fn = reach[i];
        if (fn.canSuspend) continue;
        if ((fn.usesEqHash && anyEqHashSuspends) || (fn.usesClosures && anyClosureSuspends)) {
          fn.canSuspend = true;
          changed = true;
          continue;
        }
        for (let ci = 0; ci < fn.directCallees.length; ci++) {
          if (fn.directCallees[ci].canSuspend) {
            fn.canSuspend = true;
            changed = true;
            break;
          }
        }
      }
    }
    // Decode step terminators ONLY for reachable functions & reset vmCode so call specializations update.
    for (let i = 0; i < reach.length; i++) {
      const fn = reach[i];
      if (rootNames !== null && !fn.termsDecoded) decodeFnTerms(this.stepDecoder, fn);
      fn.vmCode = null;
      fn.vmAux = null;
      fn.vmBig = null;
      fn.vmSites = null;
    }
  }

  ensureVmOps(fn) {
    if (fn.vmCode !== null) return fn.vmCode;
    if (!fn.termsDecoded) decodeFnTerms(this.stepDecoder, fn);
    const sites = fn.sites;
    const terms = fn.terms;
    const n = sites.length;
    const slotCount = fn.slotCount;

    let hasRecover = false;
    const isTarget = new Uint8Array(n);
    isTarget[fn.entry] = 1;
    const edgeWritten = new Uint8Array(slotCount);
    for (let i = 0; i < fn.params.length; i++) edgeWritten[fn.params[i]] = 1;
    for (let ei = 0; ei < fn.edges.length; ei++) {
      const dst = fn.edges[ei][0];
      for (let j = 0; j < dst.length; j++) edgeWritten[dst[j]] = 1;
    }
    const useCount = new Int32Array(slotCount);
    const cellCand = new Uint8Array(slotCount);
    const cellBad = new Uint8Array(slotCount);
    const litDefCount = new Int32Array(slotCount);
    const litBigInt = new Array(slotCount);

    for (let pc = 0; pc < n; pc++) {
      const s = sites[pc];
      if (s === null) {
        const t = terms[pc];
        if (t.k === TERM_GOTO) { isTarget[t.target] = 1; }
        else if (t.k === TERM_BRANCH) {
          useCount[t.slot]++; cellBad[t.slot] = 1;
          isTarget[t.yesTarget] = 1; isTarget[t.noTarget] = 1;
        } else if (t.k === TERM_SWITCH) {
          useCount[t.slot]++; cellBad[t.slot] = 1;
          isTarget[t.otherTarget] = 1;
          for (let ci = 0; ci < t.cases.length; ci += 3) isTarget[t.cases[ci + 2]] = 1;
        } else if (t.k === TERM_RETURN) {
          useCount[t.slot]++; cellBad[t.slot] = 1;
        }
        continue;
      }
      if (s.opId === OP_RECOVER_ENTER || s.opId === OP_DEFER_PUSH) hasRecover = true;
      if (s.opId === OP_CELL_NEW) cellCand[s.dst] = 1;
      if (s.opId === OP_LIT && typeof s.aux === "bigint" && !edgeWritten[s.dst]) {
        litDefCount[s.dst]++;
        litBigInt[s.dst] = s.aux;
      } else {
        litDefCount[s.dst] = 2;
      }
      const sargs = s.args;
      for (let ai = 0; ai < sargs.length; ai++) {
        const arg = sargs[ai];
        useCount[arg]++;
        if (!((s.opId === OP_CELL_GET || s.opId === OP_CELL_SET) && ai === 0)) {
          cellBad[arg] = 1;
        }
      }
    }
    for (let ei = 0; ei < fn.edges.length; ei++) {
      const src = fn.edges[ei][1];
      for (let j = 0; j < src.length; j++) { useCount[src[j]]++; cellBad[src[j]] = 1; }
    }
    const promoCell = new Uint8Array(slotCount);
    if (!hasRecover) {
      for (let s = 0; s < slotCount; s++) {
        if (cellCand[s] && !cellBad[s] && !edgeWritten[s]) promoCell[s] = 1;
      }
    }
    const isConstBig = s => s >= 0 && litDefCount[s] === 1 && !edgeWritten[s];

    const rawOp = new Int32Array(n);
    const rawD = new Int32Array(n);
    const rawA = new Int32Array(n);
    const rawB = new Int32Array(n);
    const rawAux = makePacked(n, null);
    const rawBig = makePacked(n, 0n);
    const rawSite = makePacked(n, null);
    const dead = new Uint8Array(n);

    for (let pc = 0; pc < n; pc++) {
      const s = sites[pc];
      rawSite[pc] = s;
      if (s === null) {
        const t = terms[pc];
        if (t.k === TERM_GOTO) {
          rawOp[pc] = OP_TERM_GOTO; rawD[pc] = t.target; rawA[pc] = t.edge;
        } else if (t.k === TERM_BRANCH) {
          rawOp[pc] = OP_TERM_BRANCH; rawD[pc] = t.yesTarget; rawA[pc] = t.slot; rawB[pc] = t.noTarget;
          rawAux[pc] = (t.yesEdge >= 0 || t.noEdge >= 0) ? [t.yesEdge, t.noEdge] : null;
        } else if (t.k === TERM_SWITCH) {
          rawOp[pc] = OP_TERM_SWITCH; rawD[pc] = t.otherTarget; rawA[pc] = t.slot; rawB[pc] = t.otherEdge;
          rawAux[pc] = t.cases.slice();
        } else if (t.k === TERM_RETURN) {
          rawOp[pc] = OP_TERM_RETURN; rawA[pc] = t.slot;
        } else {
          rawOp[pc] = OP_TERM_UNREACHABLE;
        }
        continue;
      }
      let opId = s.opId;
      let d = s.dst, a0 = s.a0, a1 = s.a1;
      let aux = s;
      let big = 0n;
      if (opId === OP_LIT) {
        aux = s.aux;
      } else if (opId === OP_CELL_NEW && promoCell[s.dst]) {
        opId = OP_LOCAL_CELL_NEW;
      } else if (opId === OP_CELL_GET && promoCell[s.a0]) {
        opId = OP_LOCAL_CELL_GET;
      } else if (opId === OP_CELL_SET && promoCell[s.a0]) {
        opId = OP_LOCAL_CELL_SET;
      } else if (opId === OP_PAYLOAD || opId === OP_TUPLE_GET) {
        a1 = s.imm;
      } else if (opId === OP_TAG_IS) {
        aux = s.imm;
      } else if (opId === OP_VARIANT_1 || opId === OP_VARIANT_2 || opId === OP_VARIANT_3) {
        aux = { owner: s.vOwner, tag: s.vTag, a2: s.a2 };
      } else if (opId === OP_COLL_SYNC && s.imm === "insert") {
        opId = OP_COLL_INSERT_PRIM;
        aux = s;
      } else if (opId === OP_CALL_DIRECT && s.aux && s.argc === s.aux.params.length) {
        const callee = s.aux;
        if (callee.fastExec) {
          opId = OP_CALL_DIRECT_FAST;
          aux = s;
        } else {
          if (!callee.termsDecoded) decodeFnTerms(this.stepDecoder, callee);
          if (!callee.canSuspend && callee.terms !== null) {
            opId = OP_CALL_DIRECT_VM;
            const cp = callee.params;
            aux = {
              callee, argc: s.argc, args: s.args, a2: s.a2, at: s.at,
              cparams: cp, p0: cp.length > 0 ? cp[0] : -1, p1: cp.length > 1 ? cp[1] : -1, p2: cp.length > 2 ? cp[2] : -1,
            };
          }
        }
      } else if (s.argc === 2 && isConstBig(s.a1)) {
        const k = litBigInt[s.a1];
        if (opId === OP_BIN_INT_ADD) { opId = OP_BIN_INT_ADD_K; big = k; useCount[s.a1]--; }
        else if (opId === OP_BIN_INT_SUB) { opId = OP_BIN_INT_SUB_K; big = k; useCount[s.a1]--; }
        else if (opId === OP_BIN_BIT_AND) { opId = OP_BIN_BIT_AND_K; big = k; useCount[s.a1]--; }
        else if (opId === OP_BIN_BIT_XOR) { opId = OP_BIN_BIT_XOR_K; big = k; useCount[s.a1]--; }
        else if (opId === OP_BIN_LT) { opId = OP_BIN_LT_K; big = k; useCount[s.a1]--; }
        else if (opId === OP_BIN_LE) { opId = OP_BIN_LE_K; big = k; useCount[s.a1]--; }
        else if (opId === OP_BIN_GT) { opId = OP_BIN_GT_K; big = k; useCount[s.a1]--; }
        else if (opId === OP_BIN_GE) { opId = OP_BIN_GE_K; big = k; useCount[s.a1]--; }
        else if (opId === OP_BIN_EQ) { opId = OP_BIN_EQ_K; big = k; useCount[s.a1]--; }
        else if (opId === OP_BIN_NE) { opId = OP_BIN_NE_K; big = k; useCount[s.a1]--; }
        else if (opId === OP_INT_WRAP_ADD) { opId = OP_INT_WRAP_ADD_K; big = k; useCount[s.a1]--; }
        else if (opId === OP_INT_WRAP_SUB) { opId = OP_INT_WRAP_SUB_K; big = k; useCount[s.a1]--; }
        else if (opId === OP_INT_WRAP_MUL) { opId = OP_INT_WRAP_MUL_K; big = k; useCount[s.a1]--; }
        else if (opId === OP_COLL_PUSH_BYTE && k >= 0n && k <= 255n) {
          opId = OP_COLL_PUSH_BYTE_K; a1 = Number(k); useCount[s.a1]--;
        }
      }
      rawOp[pc] = opId; rawD[pc] = d; rawA[pc] = a0; rawB[pc] = a1; rawAux[pc] = aux; rawBig[pc] = big;
    }

    if (!hasRecover) {
      // Eliminate dead OP_LITs first so fusion passes see adjacent live ops across folded immediates.
      for (let pc = 0; pc < n; pc++) {
        if (!dead[pc] && rawOp[pc] === OP_LIT && useCount[rawD[pc]] === 0 && !isTarget[pc]) {
          dead[pc] = 1;
        }
      }
      const nextLiveSameBlock = i => {
        while (i < n && dead[i]) {
          if (isTarget[i]) return n;
          i++;
        }
        return (i < n && !isTarget[i]) ? i : n;
      };
      for (let pc = 0; pc + 1 < n; pc++) {
        if (dead[pc]) continue;
        const p1 = nextLiveSameBlock(pc + 1);
        if (p1 >= n) continue;
        // Fuse String_op("runes") followed by .len into OP_STR_RUNE_LEN (zero List[Rune] alloc!).
        if (rawOp[pc] === OP_STRING_OP && rawSite[pc] && rawSite[pc].imm === "runes" &&
            (rawOp[p1] === OP_FIELD_LEN || rawOp[p1] === OP_COLL_LEN) &&
            rawA[p1] === rawD[pc] && useCount[rawD[pc]] === 1) {
          rawOp[pc] = OP_STR_RUNE_LEN;
          rawD[pc] = rawD[p1];
          dead[p1] = 1;
          continue;
        }
        if (rawOp[p1] !== OP_TERM_BRANCH) continue;
        const dst = rawD[pc];
        if (rawA[p1] !== dst || useCount[dst] !== 1) continue;
        const op = rawOp[pc];
        const eb = rawAux[p1];
        if (eb === null) {
          if (op === OP_BIN_LE_K) rawOp[pc] = OP_BR_LE_K;
          else if (op === OP_BIN_LT_K) rawOp[pc] = OP_BR_LT_K;
          else if (op === OP_BIN_EQ_K) rawOp[pc] = OP_BR_EQ_K;
          else if (op === OP_TAG_IS) rawOp[pc] = OP_BR_TAG;
          else if (op === OP_BIN_LT) {
            rawOp[pc] = OP_BR_LT;
            rawAux[pc] = [rawD[p1], rawB[p1]];
            dead[p1] = 1;
            continue;
          } else continue;
          rawD[pc] = rawD[p1];
          rawB[pc] = rawB[p1];
          dead[p1] = 1;
        } else if (op === OP_BIN_EQ_K) {
          rawOp[pc] = OP_BR_EQ_K_EDGE;
          rawD[pc] = rawD[p1];
          rawB[pc] = rawB[p1];
          rawAux[pc] = eb;
          dead[p1] = 1;
        }
      }
      for (let pc = 0; pc + 2 < n; pc++) {
        // Fuse LOCAL_CELL_GET(cell) + BIN_INT_ADD_K(k) + LOCAL_CELL_SET(cell) -> OP_LOCAL_CELL_ADD_K
        if (dead[pc] || rawOp[pc] !== OP_LOCAL_CELL_GET) continue;
        const p1 = nextLiveSameBlock(pc + 1);
        if (p1 >= n || rawOp[p1] !== OP_BIN_INT_ADD_K) continue;
        const p2 = nextLiveSameBlock(p1 + 1);
        if (p2 >= n || rawOp[p2] !== OP_LOCAL_CELL_SET) continue;
        if (rawA[p1] === rawD[pc] && useCount[rawD[pc]] === 1 &&
            rawA[p2] === rawA[pc] && rawB[p2] === rawD[p1] && useCount[rawD[p1]] === 1) {
          rawOp[pc] = OP_LOCAL_CELL_ADD_K;
          rawD[pc] = rawD[p2];
          rawBig[pc] = rawBig[p1];
          rawSite[pc] = rawSite[p1];
          dead[p1] = 1;
          dead[p2] = 1;
        }
      }
      // Forward single-use LOCAL_CELL_GET(cell) directly into the immediately following live op (sync VM only).
      if (!fn.canSuspend) for (let pc = n - 2; pc >= 0; pc--) {
        if (dead[pc] || rawOp[pc] !== OP_LOCAL_CELL_GET) continue;
        const tmp = rawD[pc];
        if (useCount[tmp] !== 1) continue;
        const p1 = nextLiveSameBlock(pc + 1);
        if (p1 >= n) continue;
        const mode = CELL_FWD_MODE[rawOp[p1]];
        if (mode === 0) continue;
        const cell = rawA[pc];
        if (mode === 1) {
          if (rawA[p1] === tmp) { rawA[p1] = cell; dead[pc] = 1; }
        } else if (mode === 2) {
          if (rawA[p1] === tmp) { rawA[p1] = cell; dead[pc] = 1; }
          else if (rawB[p1] === tmp) { rawB[p1] = cell; dead[pc] = 1; }
        } else {
          const argc = rawAux[p1].argc;
          if (argc === 1 && rawA[p1] === tmp) { rawA[p1] = cell; dead[pc] = 1; }
          else if (argc === 2) {
            if (rawA[p1] === tmp) { rawA[p1] = cell; dead[pc] = 1; }
            else if (rawB[p1] === tmp) { rawB[p1] = cell; dead[pc] = 1; }
          }
        }
      }
      // Eliminate fallthrough no-edge GOTOs pointing directly to the next live instruction!
      for (let pc = 0; pc < n; pc++) {
        if (!dead[pc] && rawOp[pc] === OP_TERM_GOTO && rawA[pc] < 0) {
          let nxt = pc + 1;
          while (nxt < n && dead[nxt]) nxt++;
          if (rawD[pc] === nxt) dead[pc] = 1;
        }
      }
    }

    const pcMap = new Int32Array(n);
    let outLen = 0;
    if (hasRecover) {
      for (let pc = 0; pc < n; pc++) pcMap[pc] = pc * 4;
      outLen = n;
    } else {
      for (let pc = 0; pc < n; pc++) {
        pcMap[pc] = outLen * 4;
        if (!dead[pc]) outLen++;
      }
    }
    const resolveT = t => {
      if (hasRecover) return pcMap[t];
      let cur = t;
      for (let step = 0; step < 8; step++) {
        if (cur < n && !dead[cur] && rawOp[cur] === OP_TERM_GOTO && rawA[cur] < 0 && rawD[cur] !== cur) {
          cur = rawD[cur];
        } else break;
      }
      return pcMap[cur];
    };

    const code = new Int32Array(outLen * 4);
    const auxArr = makePacked(outLen, null);
    const bigArr = makePacked(outLen, 0n);
    const callArr = makePacked(outLen, null);
    const schemaArr = makePacked(outLen, null);
    const siteArr = makePacked(outLen, null);
    let idx = 0;
    for (let pc = 0; pc < n; pc++) {
      if (!hasRecover && dead[pc]) continue;
      const op = rawOp[pc];
      let d = rawD[pc], a = rawA[pc], b = rawB[pc], ax = rawAux[pc];
      if (op === OP_TERM_GOTO) d = resolveT(d);
      else if (op === OP_TERM_BRANCH || op === OP_BR_LE_K || op === OP_BR_LT_K || op === OP_BR_EQ_K || op === OP_BR_EQ_K_EDGE || op === OP_BR_TAG) {
        d = resolveT(d); b = resolveT(b);
      } else if (op === OP_BR_LT) {
        ax = [resolveT(ax[0]), resolveT(ax[1])];
      } else if (op === OP_TERM_SWITCH) {
        d = resolveT(d);
        for (let ci = 0; ci < ax.length; ci += 3) ax[ci + 2] = resolveT(ax[ci + 2]);
      }
      if (op === OP_FIELD_GET) { b = -1; ax = null; }
      const p = idx * 4;
      code[p] = op; code[p + 1] = d; code[p + 2] = a; code[p + 3] = b;
      if (op === OP_CALL_DIRECT_VM) {
        callArr[idx] = ax;
      } else {
        auxArr[idx] = ax;
      }
      bigArr[idx] = rawBig[pc];
      siteArr[idx] = rawSite[pc];
      idx++;
    }
    fn.vmCode = code;
    fn.vmAux = auxArr;
    fn.vmBig = bigArr;
    fn.vmCall = callArr;
    fn.vmSchema = schemaArr;
    fn.vmSites = siteArr;
    fn.vmEntry = pcMap[fn.entry];
    return code;
  }

  tick(frame) {
    const budget = frame.budget;
    if (budget && budget.steps-- === 0) {
      diagnostic("E_CTFE", "constant evaluation step budget exceeded", "initializer", frame.at);
    }
  }

  refreshFastViews() {
    const buf = this.memory.buffer;
    this.fastBuf = buf;
    this.fastU8 = new Uint8Array(buf);
    this.fastI32 = new Int32Array(buf);
    this.fastI64 = new BigInt64Array(buf);
    this.fastF64 = new Float64Array(buf);
    this.scratchBuffer = buf;
    this.scratch = new Int32Array(buf, 0, 8);
  }

  ensureFastMem(minBytes) {
    if (!this.fastReady) {
      const targetPages = Math.max(256, Math.ceil((minBytes + 65535) / 65536));
      try {
        this.memory.grow(targetPages);
        this.fastEnd = this.memory.buffer.byteLength;
        this.fastReady = true;
      } catch {
        return false;
      }
    } else if (this.fastBase + minBytes > this.fastEnd) {
      const needPages = Math.ceil((this.fastBase + minBytes - this.fastEnd) / 65536) + 64;
      try {
        this.memory.grow(needPages);
        this.fastEnd = this.memory.buffer.byteLength;
      } catch {
        return false;
      }
    }
    if (this.fastBuf !== this.memory.buffer) this.refreshFastViews();
    return true;
  }

  compactFastArena() {
    const handles = this.liveEnumHandles;
    if (handles.length > 0) {
      for (let i = 0; i < handles.length; i++) {
        const v = handles[i].deref();
        if (v !== undefined && v._wPtr !== 0) materializeWasmVariantDeep(v);
      }
      handles.length = 0;
    }
    const cbs = this.cachedBytes;
    if (cbs.length > 0) {
      for (let i = 0; i < cbs.length; i++) {
        const b = cbs[i].deref();
        if (b !== undefined) { b._wPtr = 0; b._wRt = null; }
      }
      cbs.length = 0;
    }
    this.fastBase = this.fastInitBase;
  }

  tryCallFast(fe, args, depth) {
    if (this.fastActive) return FAST_DEOPT_SENTINEL;
    if (this.fastBase > 180 * 1024 * 1024) this.compactFastArena();
    const ps = fe.params;
    let extraBytes = 64;
    let seenObjs = null;
    let prevLcItems = null;
    for (let i = 0; i < ps.length; i++) {
      const p = ps[i];
      if (p.k === 0) {
        if (typeof args[i] !== "bigint") return FAST_DEOPT_SENTINEL;
      } else if (p.k === 1) {
        if (typeof args[i] !== "number") return FAST_DEOPT_SENTINEL;
      } else if (p.k === 2) {
        if (typeof args[i] !== "boolean") return FAST_DEOPT_SENTINEL;
      } else if (p.k === 3) {
        const a = args[i];
        if (!a || a.k !== "rune") return FAST_DEOPT_SENTINEL;
      } else if (p.k === 5) {
        const a = args[i];
        if (!a || a.k !== "bytes" || !(a.data instanceof Uint8Array)) return FAST_DEOPT_SENTINEL;
        if (a._wPtr === 0 || a._wRt !== this) extraBytes += ((a.data.length + 7) & ~7);
      } else if (p.k === 6 || p.k === 7) {
        const a = args[i];
        if (!a || a.k !== "list") return FAST_DEOPT_SENTINEL;
        const items = a.items;
        const wantTy = p.k === 6 ? "bigint" : "number";
        for (let j = 0; j < items.length; j++) {
          if (typeof items[j] !== wantTy) return FAST_DEOPT_SENTINEL;
        }
        extraBytes += items.length * 8;
      } else if (p.k === 8) {
        const a = args[i];
        if (!a || a.k !== "list") return FAST_DEOPT_SENTINEL;
        const items = a.items;
        const isF64 = p.isF64;
        const nf = isF64.length;
        for (let j = 0; j < items.length; j++) {
          const elem = items[j];
          if (!elem || elem.k !== "class" || elem.owner !== p.owner || elem.vals.length !== nf) {
            return FAST_DEOPT_SENTINEL;
          }
          const vals = elem.vals;
          for (let k = 0; k < nf; k++) {
            if (typeof vals[k] !== (isF64[k] ? "number" : "bigint")) return FAST_DEOPT_SENTINEL;
          }
        }
        if (fe.mutates) {
          if (!seenObjs && !prevLcItems && items.length <= 16) {
            for (let j = 1; j < items.length; j++) {
              const x = items[j];
              for (let k = 0; k < j; k++) {
                if (items[k] === x) return FAST_DEOPT_SENTINEL;
              }
            }
            prevLcItems = items;
          } else if (items.length > 0) {
            if (!seenObjs) {
              seenObjs = new Set();
              if (prevLcItems) {
                for (let j = 0; j < prevLcItems.length; j++) seenObjs.add(prevLcItems[j]);
                prevLcItems = null;
              }
            }
            for (let j = 0; j < items.length; j++) {
              if (seenObjs.has(items[j])) return FAST_DEOPT_SENTINEL;
              seenObjs.add(items[j]);
            }
          }
        }
        extraBytes += items.length * nf * 8;
      } else if (p.k === 9) {
        const a = args[i];
        if (!a || a._wPtr === 0 || a._wRt !== this || a.owner !== p.enumLayout.owner) {
          return FAST_DEOPT_SENTINEL;
        }
      } else if (p.k === 10) {
        const a = args[i];
        if (!a || a.k !== "class" || a.owner !== p.owner) return FAST_DEOPT_SENTINEL;
        const codes = p.codes, vals = a.vals;
        if (!Array.isArray(vals) || vals.length !== codes.length) return FAST_DEOPT_SENTINEL;
        extraBytes += codes.length * 8;
        for (let k = 0; k < codes.length; k++) {
          const c = codes[k];
          const v = vals[k];
          if (c === 0) { if (typeof v !== "bigint") return FAST_DEOPT_SENTINEL; }
          else if (c === 1) { if (typeof v !== "number") return FAST_DEOPT_SENTINEL; }
          else if (c === 2) { if (typeof v !== "boolean") return FAST_DEOPT_SENTINEL; }
          else {
            if (!v || v.k !== "bytes" || !(v.data instanceof Uint8Array)) return FAST_DEOPT_SENTINEL;
            if (v._wPtr === 0 || v._wRt !== this) extraBytes += ((v.data.length + 7) & ~7);
          }
        }
      } else if (p.k === 11) {
        const a = args[i];
        if (!a || a.k !== "builder" || !a.value || a.value.k !== "byte_builder") return FAST_DEOPT_SENTINEL;
        extraBytes += 16 + ((a.value.used + 7) & ~7);
      }
    }
    const wantHeadroom = fe.retEnum !== null ? 4194304 : 65536;
    const needTotal = extraBytes + wantHeadroom;
    if (!this.fastReady || this.fastBase + needTotal > this.fastEnd || this.fastBuf !== this.memory.buffer) {
      if (!this.ensureFastMem(needTotal)) {
        if (fe.retEnum === null || !this.ensureFastMem(extraBytes + 65536)) return FAST_DEOPT_SENTINEL;
      }
    }
    // Pre-cache immutable Bytes >= 64 bytes at persistent fastBase (zero copy on repeat calls!).
    const u8 = this.fastU8;
    for (let i = 0; i < ps.length; i++) {
      const p = ps[i];
      if (p.k === 5) {
        const b = args[i];
        if (b._wPtr === 0 || b._wRt !== this) {
          const raw = b.data;
          if (raw.length >= 64 && this.fastBase + raw.length + 65536 < 160 * 1024 * 1024) {
            const ptr = this.fastBase;
            u8.set(raw, ptr);
            this.fastBase = (ptr + raw.length + 7) & ~7;
            b._wPtr = ptr;
            b._wRt = this;
            if (typeof WeakRef !== "undefined") this.cachedBytes.push(new WeakRef(b));
          }
        }
      } else if (p.k === 10) {
        const codes = p.codes, vals = args[i].vals;
        for (let k = 0; k < codes.length; k++) {
          if (codes[k] === 3) {
            const b = vals[k];
            if (b._wPtr === 0 || b._wRt !== this) {
              const raw = b.data;
              if (raw.length >= 64 && this.fastBase + raw.length + 65536 < 160 * 1024 * 1024) {
                const ptr = this.fastBase;
                u8.set(raw, ptr);
                this.fastBase = (ptr + raw.length + 7) & ~7;
                b._wPtr = ptr;
                b._wRt = this;
                if (typeof WeakRef !== "undefined") this.cachedBytes.push(new WeakRef(b));
              }
            }
          }
        }
      }
    }
    let cur = this.fastBase;
    const wasmArgs = fe.argBuf;
    let ai = 0;
    let wbCount = 0;
    let wbClassCount = 0;
    let wbSbCount = 0;
    const i32 = this.fastI32;
    const i64 = this.fastI64;
    const f64 = this.fastF64;
    for (let i = 0; i < ps.length; i++) {
      const p = ps[i];
      const a = args[i];
      switch (p.k) {
        case 0: wasmArgs[ai++] = a; break;
        case 1: wasmArgs[ai++] = a; break;
        case 2: wasmArgs[ai++] = a ? 1 : 0; break;
        case 3: wasmArgs[ai++] = a.value; break;
        case 4: wasmArgs[ai++] = 0; break;
        case 5: {
          const raw = a.data;
          let ptr;
          if (a._wPtr !== 0 && a._wRt === this) {
            ptr = a._wPtr;
          } else {
            ptr = cur;
            u8.set(raw, ptr);
            cur = (ptr + raw.length + 7) & ~7;
          }
          wasmArgs[ai++] = ptr;
          wasmArgs[ai++] = raw.length;
          break;
        }
        case 6: {
          const items = a.items;
          const ptr = cur;
          let off = ptr >> 3;
          for (let j = 0; j < items.length; j++) i64[off + j] = items[j];
          cur = ptr + items.length * 8;
          wasmArgs[ai++] = ptr;
          wasmArgs[ai++] = items.length;
          break;
        }
        case 7: {
          const items = a.items;
          const ptr = cur;
          let off = ptr >> 3;
          for (let j = 0; j < items.length; j++) f64[off + j] = items[j];
          cur = ptr + items.length * 8;
          wasmArgs[ai++] = ptr;
          wasmArgs[ai++] = items.length;
          break;
        }
        case 8: {
          const items = a.items;
          const isF64 = p.isF64;
          const nf = isF64.length;
          const ptr = cur;
          let off = ptr >> 3;
          if (p.allF64) {
            for (let j = 0; j < items.length; j++) {
              const vals = items[j].vals;
              for (let k = 0; k < nf; k++) f64[off++] = vals[k];
            }
          } else {
            for (let j = 0; j < items.length; j++) {
              const vals = items[j].vals;
              for (let k = 0; k < nf; k++) {
                if (isF64[k]) f64[off++] = vals[k];
                else i64[off++] = vals[k];
              }
            }
          }
          cur = ptr + items.length * nf * 8;
          wasmArgs[ai++] = ptr;
          wasmArgs[ai++] = items.length;
          if (fe.mutates) {
            fe.wbItems[wbCount] = items;
            fe.wbPtr[wbCount] = ptr;
            fe.wbIsF64[wbCount] = isF64;
            fe.wbAllF64[wbCount] = p.allF64;
            wbCount++;
          }
          break;
        }
        case 9: wasmArgs[ai++] = a._wPtr; break;
        case 10: {
          const codes = p.codes, vals = a.vals, nf = codes.length;
          const ptr = cur;
          cur = ptr + nf * 8;
          for (let k = 0; k < nf; k++) {
            const c = codes[k];
            const fOff = ptr + k * 8;
            if (c === 0) i64[fOff >> 3] = vals[k];
            else if (c === 1) f64[fOff >> 3] = vals[k];
            else if (c === 2) i32[fOff >> 2] = vals[k] ? 1 : 0;
            else {
              const b = vals[k];
              const raw = b.data;
              let bPtr;
              if (b._wPtr !== 0 && b._wRt === this) {
                bPtr = b._wPtr;
              } else {
                bPtr = cur;
                u8.set(raw, bPtr);
                cur = (bPtr + raw.length + 7) & ~7;
              }
              i32[fOff >> 2] = bPtr;
              i32[(fOff >> 2) + 1] = raw.length;
            }
          }
          wasmArgs[ai++] = ptr;
          if (fe.mutates) {
            fe.wbClasses[wbClassCount] = a;
            fe.wbClassPtrs[wbClassCount] = ptr;
            fe.wbClassCodes[wbClassCount] = codes;
            wbClassCount++;
          }
          break;
        }
        case 11: {
          const bb = a.value;
          const dPtr = cur;
          cur = dPtr + 16;
          if (bb.used === 0) {
            i32[dPtr >> 2] = 0;
            i32[(dPtr >> 2) + 1] = 0;
            i32[(dPtr >> 2) + 2] = 0;
          } else {
            const bCap = Math.max(64, (bb.used + 7) & ~7);
            const bPtr = cur;
            u8.set(bb.data.subarray(0, bb.used), bPtr);
            cur = bPtr + bCap;
            i32[dPtr >> 2] = bPtr;
            i32[(dPtr >> 2) + 1] = bb.used;
            i32[(dPtr >> 2) + 2] = bCap;
          }
          wasmArgs[ai++] = dPtr;
          fe.wbSbs[wbSbCount] = bb;
          fe.wbSbPtrs[wbSbCount] = dPtr;
          fe.wbSbInitUsed[wbSbCount] = bb.used;
          wbSbCount++;
          break;
        }
      }
    }
    const arenaPtr = (cur + 7) & ~7;
    wasmArgs[ai++] = depth;
    wasmArgs[ai++] = arenaPtr;
    wasmArgs[ai++] = this.fastEnd;
    const ffn = fe.fn;
    this.fastI32[7] = 0;
    this.fastActive = true;
    let raw;
    try {
      switch (ai) {
        case 3: raw = ffn(wasmArgs[0], wasmArgs[1], wasmArgs[2]); break;
        case 4: raw = ffn(wasmArgs[0], wasmArgs[1], wasmArgs[2], wasmArgs[3]); break;
        case 5: raw = ffn(wasmArgs[0], wasmArgs[1], wasmArgs[2], wasmArgs[3], wasmArgs[4]); break;
        case 6: raw = ffn(wasmArgs[0], wasmArgs[1], wasmArgs[2], wasmArgs[3], wasmArgs[4], wasmArgs[5]); break;
        case 7: raw = ffn(wasmArgs[0], wasmArgs[1], wasmArgs[2], wasmArgs[3], wasmArgs[4], wasmArgs[5], wasmArgs[6]); break;
        case 8: raw = ffn(wasmArgs[0], wasmArgs[1], wasmArgs[2], wasmArgs[3], wasmArgs[4], wasmArgs[5], wasmArgs[6], wasmArgs[7]); break;
        case 9: raw = ffn(wasmArgs[0], wasmArgs[1], wasmArgs[2], wasmArgs[3], wasmArgs[4], wasmArgs[5], wasmArgs[6], wasmArgs[7], wasmArgs[8]); break;
        default: raw = ffn(...wasmArgs); break;
      }
      if (this.fastI32[7] === 2 && fe.retEnum !== null && wbCount === 0 && wbClassCount === 0 && wbSbCount === 0) {
        this.fastI32[7] = 0;
        if (this.ensureFastMem((this.fastEnd - this.fastBase) + 16777216)) {
          wasmArgs[ai - 1] = this.fastEnd;
          switch (ai) {
            case 3: raw = ffn(wasmArgs[0], wasmArgs[1], wasmArgs[2]); break;
            case 4: raw = ffn(wasmArgs[0], wasmArgs[1], wasmArgs[2], wasmArgs[3]); break;
            case 5: raw = ffn(wasmArgs[0], wasmArgs[1], wasmArgs[2], wasmArgs[3], wasmArgs[4]); break;
            case 6: raw = ffn(wasmArgs[0], wasmArgs[1], wasmArgs[2], wasmArgs[3], wasmArgs[4], wasmArgs[5]); break;
            case 7: raw = ffn(wasmArgs[0], wasmArgs[1], wasmArgs[2], wasmArgs[3], wasmArgs[4], wasmArgs[5], wasmArgs[6]); break;
            case 8: raw = ffn(wasmArgs[0], wasmArgs[1], wasmArgs[2], wasmArgs[3], wasmArgs[4], wasmArgs[5], wasmArgs[6], wasmArgs[7]); break;
            case 9: raw = ffn(wasmArgs[0], wasmArgs[1], wasmArgs[2], wasmArgs[3], wasmArgs[4], wasmArgs[5], wasmArgs[6], wasmArgs[7], wasmArgs[8]); break;
            default: raw = ffn(...wasmArgs); break;
          }
        } else {
          this.fastI32[7] = 1;
        }
      }
    } finally {
      this.fastActive = false;
    }
    if (this.fastI32[7] !== 0) {
      this.fastI32[7] = 0;
      return FAST_DEOPT_SENTINEL;
    }
    const wi32 = this.fastI32;
    const wf64 = this.fastF64;
    const wi64 = this.fastI64;
    const wu8 = this.fastU8;
    for (let wi = 0; wi < wbCount; wi++) {
      const items = fe.wbItems[wi];
      const ptr = fe.wbPtr[wi];
      const isF64 = fe.wbIsF64[wi];
      const allF64 = fe.wbAllF64[wi];
      fe.wbItems[wi] = null;
      const nf = isF64.length;
      let off = ptr >> 3;
      if (allF64) {
        for (let j = 0; j < items.length; j++) {
          const vals = items[j].vals;
          for (let k = 0; k < nf; k++) vals[k] = wf64[off++];
        }
      } else {
        for (let j = 0; j < items.length; j++) {
          const vals = items[j].vals;
          for (let k = 0; k < nf; k++) {
            vals[k] = isF64[k] ? wf64[off++] : wi64[off++];
          }
        }
      }
    }
    for (let wi = 0; wi < wbClassCount; wi++) {
      const obj = fe.wbClasses[wi];
      const ptr = fe.wbClassPtrs[wi];
      const codes = fe.wbClassCodes[wi];
      fe.wbClasses[wi] = null;
      const vals = obj.vals;
      for (let k = 0; k < codes.length; k++) {
        const c = codes[k];
        const fOff = ptr + k * 8;
        if (c === 0) vals[k] = wi64[fOff >> 3];
        else if (c === 1) vals[k] = wf64[fOff >> 3];
        else if (c === 2) vals[k] = wi32[fOff >> 2] !== 0;
      }
    }
    for (let wi = 0; wi < wbSbCount; wi++) {
      const bb = fe.wbSbs[wi];
      const dPtr = fe.wbSbPtrs[wi];
      const initUsed = fe.wbSbInitUsed[wi];
      fe.wbSbs[wi] = null;
      const outPtr = wi32[dPtr >> 2] >>> 0;
      const outUsed = wi32[(dPtr >> 2) + 1] >>> 0;
      if (outUsed > initUsed) {
        appendBytes(bb, wu8.subarray(outPtr + initUsed, outPtr + outUsed));
      }
    }
    if (fe.retEnum !== null) {
      this.fastBase = (wi32[6] + 7) & ~7;
      return wrapWasmEnum(this, fe.retEnum, raw >>> 0, true);
    }
    switch (fe.ret) {
      case "J": return raw;
      case "D": return raw;
      case "B": return raw !== 0;
      case "R": return makeRune(raw);
      case "U": return unit;
      default: return FAST_DEOPT_SENTINEL;
    }
  }

  tryCallFastFromSlots(fe, slots, sargs, offset, nargs, depth) {
    let fastArgs = this.fastSlotArgs;
    if (!fastArgs || fastArgs.length < nargs) {
      fastArgs = new Array(Math.max(8, nargs));
      this.fastSlotArgs = fastArgs;
    }
    for (let i = 0; i < nargs; i++) fastArgs[i] = slots[sargs[offset + i]];
    return this.tryCallFast(fe, fastArgs, depth);
  }

  tryCallFastWithPrefix(fe, prefix, slots, sargs, offset, restLen, depth) {
    const plen = prefix.length;
    const total = plen + restLen;
    let fastArgs = this.fastSlotArgs;
    if (!fastArgs || fastArgs.length < total) {
      fastArgs = new Array(Math.max(8, total));
      this.fastSlotArgs = fastArgs;
    }
    for (let i = 0; i < plen; i++) fastArgs[i] = prefix[i];
    for (let i = 0; i < restLen; i++) fastArgs[plen + i] = slots[sargs[offset + i]];
    return this.tryCallFast(fe, fastArgs, depth);
  }

  execSlowSyncOp(op, site, slots, a0, a1, bigVal, depth) {
    const at = site.at;
    const n = site.argc;
    const a = n > 0 ? slots[a0] : undefined;
    const b = n > 1 ? slots[a1] : undefined;
    switch (op) {
      case OP_CONST_GET: {
        const cname = site.imm;
        if (!this.constants.has(cname)) diagnostic("E_RUNTIME", "missing constant " + cname, "read", at);
        return this.constants.get(cname);
      }
      case OP_UNARY: {
        const imm = site.imm;
        if (imm === "!") return !a;
        if (imm === "~") return ~a;
        if (imm === "-") return typeof a === "number" ? -a : intResult(at, null, -a);
        return invalid(imm);
      }
      case OP_BIN_INT_ADD:
        if (typeof a === "bigint") {
          const r = a + b;
          if (r < I64_MIN || r > I64_MAX) throw new Panic("integer overflow", at);
          return r;
        }
        return a + b;
      case OP_BIN_INT_SUB:
        if (typeof a === "bigint") {
          const r = a - b;
          if (r < I64_MIN || r > I64_MAX) throw new Panic("integer overflow", at);
          return r;
        }
        return a - b;
      case OP_BIN_INT_MUL:
        if (typeof a === "bigint") {
          const r = a * b;
          if (r < I64_MIN || r > I64_MAX) throw new Panic("integer overflow", at);
          return r;
        }
        return a * b;
      case OP_BIN_DIV:
        if (typeof a === "bigint") {
          if (b === 0n) throw new Panic("division by zero", at);
          const r = a / b;
          if (r < I64_MIN || r > I64_MAX) throw new Panic("integer overflow", at);
          return r;
        }
        return a / b;
      case OP_BIN_REM:
        if (typeof a === "bigint") {
          if (b === 0n) throw new Panic("division by zero", at);
          const r = a % b;
          if (r < I64_MIN || r > I64_MAX) throw new Panic("integer overflow", at);
          return r;
        }
        return a % b;
      case OP_BIN_BIT_AND: return a & b;
      case OP_BIN_BIT_OR: return a | b;
      case OP_BIN_BIT_XOR: return a ^ b;
      case OP_BIN_BIT_AND_K: return a & bigVal;
      case OP_BIN_BIT_XOR_K: return a ^ bigVal;
      case OP_BIN_LT: return (typeof a === "bigint" || typeof a === "number") ? a < b : binary(at, "<", a, b);
      case OP_BIN_LE: return (typeof a === "bigint" || typeof a === "number") ? a <= b : binary(at, "<=", a, b);
      case OP_BIN_GT: return (typeof a === "bigint" || typeof a === "number") ? a > b : binary(at, ">", a, b);
      case OP_BIN_GE: return (typeof a === "bigint" || typeof a === "number") ? a >= b : binary(at, ">=", a, b);
      case OP_BIN_LT_K: return a < bigVal;
      case OP_BIN_LE_K: return a <= bigVal;
      case OP_BIN_GT_K: return a > bigVal;
      case OP_BIN_GE_K: return a >= bigVal;
      case OP_BIN_EQ_K: return a === bigVal;
      case OP_BIN_NE_K: return a !== bigVal;
      case OP_BIN_SHL:
        if (b < 0n || b > 63n) throw new Panic("shift count out of range", at);
        return BigInt.asIntN(64, a << b);
      case OP_BIN_SHR:
        if (b < 0n || b > 63n) throw new Panic("shift count out of range", at);
        return BigInt.asIntN(64, a >> b);
      case OP_BIN_USHR:
        if (b < 0n || b > 63n) throw new Panic("shift count out of range", at);
        return BigInt.asIntN(64, BigInt.asUintN(64, a) >> b);
      case OP_BIN_EQ: {
        const eq = equalSync(a, b);
        return eq !== null ? eq : equalFullSync((nm, vs) => this.callSyncByName(depth + 1, at, nm, vs), false, a, b);
      }
      case OP_BIN_NE: {
        const eq = equalSync(a, b);
        return eq !== null ? !eq : !equalFullSync((nm, vs) => this.callSyncByName(depth + 1, at, nm, vs), false, a, b);
      }
      case OP_BIN_OTHER: return binary(at, site.imm, a, b);
      case OP_INT_WRAP_ADD: return BigInt.asIntN(64, a + b);
      case OP_INT_WRAP_SUB: return BigInt.asIntN(64, a - b);
      case OP_INT_WRAP_MUL: return BigInt.asIntN(64, a * b);
      case OP_INT_WRAP_ADD_K: return BigInt.asIntN(64, a + bigVal);
      case OP_INT_WRAP_SUB_K: return BigInt.asIntN(64, a - bigVal);
      case OP_INT_WRAP_MUL_K: return BigInt.asIntN(64, a * bigVal);
      case OP_INT_WRAP_SHL: return BigInt.asIntN(64, a << (b & 63n));
      case OP_INT_WRAP_SHR: return BigInt.asIntN(64, a >> (b & 63n));
      case OP_INT_WRAP_USHR: return BigInt.asIntN(64, BigInt.asUintN(64, a) >> (b & 63n));
      case OP_INT_TO_FLOAT: return Number(a);
      case OP_INT_TO_INT:
        if (!(a >= -(2 ** 63) && a < 2 ** 63)) throw new Panic("float to int out of range", at);
        return BigInt(Math.trunc(a));
      case OP_INT_TO_BITS: return floatBits64(a);
      case OP_INT_OTHER: return numberMember(at, site.imm, a, b);
      case OP_CELL_NEW: return { k: "cell", value: a };
      case OP_CELL_GET: return a.value;
      case OP_CELL_SET: a.value = b; return unit;
      case OP_PAYLOAD: return variantItem(a, a1);
      case OP_TAG_IS: return a.tag === site.imm;
      case OP_VARIANT_1: return new Variant(site.vOwner, site.vTag, 1, a, undefined, undefined, null);
      case OP_VARIANT_2: return new Variant(site.vOwner, site.vTag, 2, a, b, undefined, null);
      case OP_VARIANT_3: return new Variant(site.vOwner, site.vTag, 3, a, b, slots[site.a2], null);
      case OP_COLL_LEN: return BigInt(length(contents(a)));
      case OP_INDEX: {
        const v = contents(a);
        if (typeof b === "bigint") {
          if (v.k === "list") {
            if (b < 0n || b >= v.items.length) throw new Panic("index out of bounds", at);
            return v.items[Number(b)];
          }
          if (b < 0n || b >= v.data.length) throw new Panic("index out of bounds", at);
          return BYTE_BIG[v.data[Number(b)]];
        }
        if (b.k === "range") return slice(at, v, b, false);
        const idx = index(at, length(v), b);
        return v.k === "list" ? v.items[idx] : BYTE_BIG[v.data[idx]];
      }
      case OP_BUILDER_NEW:
        return { k: "builder", value: (n > 0 ? a : undefined) ?? (site.aux === "Bytes" ? newByteBuilder() : newCollection(site.aux)) };
      case OP_BUILDER_FREEZE: {
        const value = contents(a);
        a.value = undefined;
        return value.k === "byte_builder" ? freezeByteBuilder(value) : value;
      }
      case OP_CONSTRUCT: {
        const schema = site.aux, sargs = site.args, vals = new Array(n);
        for (let i = 0; i < n; i++) vals[i] = slots[sargs[i]];
        return { k: schema.kind, owner: schema.name, schema, vals };
      }
      case OP_COPY: {
        let idxs = site.icIdx;
        if (site.icSchema !== a.schema) {
          const keys = site.imm;
          idxs = new Int32Array(keys.length);
          for (let i = 0; i < keys.length; i++) idxs[i] = a.schema.indexMap.get(keys[i]);
          site.icSchema = a.schema;
          site.icIdx = idxs;
        }
        const vals = a.vals.slice(), sargs = site.args;
        for (let i = 0; i < idxs.length; i++) vals[idxs[i]] = slots[sargs[i + 1]];
        return { k: a.k, owner: a.owner, schema: a.schema, vals };
      }
      case OP_VARIANT: {
        const sargs = site.args, rest = new Array(n - 3);
        for (let i = 3; i < n; i++) rest[i - 3] = slots[sargs[i]];
        return new Variant(site.vOwner, site.vTag, n, a, b, slots[site.a2], rest);
      }
      case OP_TUPLE_MAKE: {
        const sargs = site.args, items = new Array(n);
        for (let i = 0; i < n; i++) items[i] = slots[sargs[i]];
        return tuple(items);
      }
      case OP_LIST_MAKE: {
        const sargs = site.args, items = new Array(n);
        for (let i = 0; i < n; i++) items[i] = slots[sargs[i]];
        return list(items);
      }
      case OP_COLL_NEW: return newCollection(site.ty);
      case OP_COLL_POP: {
        const v = contents(a);
        if (v.items.length === 0) return none;
        const r = some(v.items.pop());
        if (a.k === "mutable") ++a.version;
        return r;
      }
      case OP_COLL_SET: {
        const v = contents(a);
        if (b < 0n || b >= v.items.length) throw new Panic("index out of bounds", at);
        v.items[Number(b)] = slots[site.a2];
        if (a.k === "mutable") ++a.version;
        return unit;
      }
      case OP_COLL_GET_LIST: {
        const v = contents(a);
        if (v.k === "list") return b >= 0n && b < v.items.length ? some(v.items[Number(b)]) : none;
        if (isPrimKey(b)) {
          const found = v.prim.get(b);
          return found !== undefined ? some(found.item) : none;
        }
        const [r] = tableMemberSync((nm, vs) => this.callSyncByName(depth + 1, at, nm, vs), v, "get", b, undefined);
        return r;
      }
      case OP_COLL_SYNC: {
        const c = n > 2 ? slots[site.a2] : undefined;
        const sop = site.imm;
        if ((sop === "insert" || sop === "contains" || sop === "remove") && isPrimKey(b)) {
          if (sop === "insert") return tablePrimInsertDirect(a, b, c);
          const v = contents(a);
          const [r, changed] = tablePrimOp(v, sop, b, c);
          if (changed && a.k === "mutable") ++a.version;
          return r;
        }
        if (sop === "entries") {
          const v = contents(a), out = [];
          for (const e of v.ordered) out.push(tuple([e.key, e.item]));
          return list(out);
        }
        if (sop === "snapshot") {
          const v = contents(a);
          return v.k === "list" ? list(v.items.slice()) : snapshotTable(v);
        }
        if (sop === "join") return contents(a).items.join(b);
        if (sop !== "insert" && sop !== "contains" && sop !== "remove" && sop !== "get" && sop !== "map" && sop !== "for_each") {
          return stringOp(at, sop, a, b, c);
        }
        return collectionMemberSync(at, (nm, vs) => this.callSyncByName(depth + 1, at, nm, vs), sop, a, b, c);
      }
      case OP_COLL_INSERT_PRIM: {
        const c = n > 2 ? slots[site.a2] : undefined;
        if (isPrimKey(b)) return tablePrimInsertDirect(a, b, c);
        return collectionMemberSync(at, (nm, vs) => this.callSyncByName(depth + 1, at, nm, vs), "insert", a, b, c);
      }
      case OP_FIELD_LEN: return field(at, a, "len");
      case OP_STR_PUSH: pushStringFast(contents(a), b); return unit;
      case OP_STR_BYTES: return stringToBytesFast(a);
      case OP_STR_TO_STRING: return bytesToStringFast(contents(a).data);
      case OP_STR_RUNE_LEN: return BigInt(countRunes(a));
      case OP_IO_OP: {
        const sargs = site.args, cargs = new Array(n);
        for (let i = 0; i < n; i++) cargs[i] = slots[sargs[i]];
        return this.execIoOp(null, at, site.imm, cargs);
      }
      case OP_COLL_SET_BYTE: {
        const v = contents(a);
        const bv = asByte(at, slots[site.a2]);
        if (b < 0n || b >= v.used) throw new Panic("index out of bounds", at);
        v.data[Number(b)] = bv;
        return unit;
      }
      case OP_SLICE_BORROW: return slice(at, contents(a), b, true);
      case OP_STRING_OP: return stringOp(at, site.imm, a, b, n > 2 ? slots[site.a2] : undefined);
      case OP_CLOSURE_MAKE: {
        const sargs = site.args, caps = new Array(n);
        for (let i = 0; i < n; i++) caps[i] = slots[sargs[i]];
        return closure(site.imm, caps);
      }
      case OP_EVIDENCE_MAKE: {
        const sargs = site.args, deps = new Array(n);
        for (let i = 0; i < n; i++) deps[i] = slots[sargs[i]];
        return { k: "evidence", name: site.imm, deps };
      }
      case OP_REF_EQ: return a === b;
      case OP_PANIC: throw new Panic(a, at);
      case OP_TRACE: this.trace.push(a); return unit;
      case OP_SIMD_OP: {
        const sargs = site.args, args = new Array(n);
        for (let i = 0; i < n; i++) args[i] = slots[sargs[i]];
        return simdOp(at, site.imm, args);
      }
      case OP_CALL_DIRECT: {
        const callee = site.aux, sargs = site.args, cargs = new Array(n);
        for (let i = 0; i < n; i++) cargs[i] = slots[sargs[i]];
        return this.callSync(null, null, depth + 1, at, callee, cargs, n);
      }
      case OP_CALL_WITNESS: {
        const wname = a.name + "." + site.imm;
        const callee = this.functions.get(wname);
        if (callee) {
          const deps = a.deps, depLen = deps.length, restLen = n - 1, total = depLen + restLen;
          const cargs = new Array(total), sargs = site.args;
          for (let i = 0; i < depLen; i++) cargs[i] = deps[i];
          for (let i = 0; i < restLen; i++) cargs[depLen + i] = slots[sargs[1 + i]];
          return this.callSync(null, null, depth + 1, at, callee, cargs, total);
        }
        if (site.imm === "show") return scalarString(b);
        const c = n > 2 ? slots[site.a2] : undefined;
        if (site.imm === "eq") return equalFullSync((nm, vs) => this.callSyncByName(depth + 1, at, nm, vs), true, b, c);
        if (site.imm === "hash") {
          c.value = hashValueSync((nm, vs) => this.callSyncByName(depth + 1, at, nm, vs), c.value, b);
          return unit;
        }
        return invalid(wname);
      }
      default:
        throw new Error("unexpected opcode in runSyncVM: " + op);
    }
  }

  runSyncVM(baseDepth, entryAt, entryFn, entryArgs, entryNargs) {
    const maxDepth = this.maxDepth;
    if (baseDepth > maxDepth) throw new Panic("stack overflow", entryAt);
    if (entryNargs !== entryFn.params.length) {
      diagnostic("E_RUNTIME", "wrong number of arguments for " + entryFn.name, "call", entryAt);
    }
    const vmStack = this.vmStack;
    const spBase = this.vmSp;
    let sp = spBase;
    let maxSp = spBase;
    let cur = vmStack[sp];
    if (!cur) {
      cur = { fn: null, slots: makePacked(Math.max(entryFn.slotCount, 32), undefined), pc: 0, guards: null, retDst: 0 };
      vmStack[sp] = cur;
    } else if (!cur.slots || cur.slots.length < entryFn.slotCount) {
      cur.slots = makePacked(Math.max(entryFn.slotCount, 32), undefined);
    }
    let fn = entryFn;
    let slots = cur.slots;
    const eparams = fn.params;
    for (let i = 0; i < entryNargs; i++) slots[eparams[i]] = entryArgs[i];
    let code = fn.vmCode || this.ensureVmOps(fn);
    let aux = fn.vmAux;
    let big = fn.vmBig;
    let vcall = fn.vmCall;
    let vschema = fn.vmSchema;
    let sites = fn.vmSites;
    let edges = fn.edges;
    let pc = fn.vmEntry;
    cur.fn = fn;
    cur.pc = pc;
    cur.guards = null;
    cur.retDst = 0;
    this.vmSp = sp + 1;

    let depth = baseDepth;
    const edgeTmp = this.edgeTmp;

    try {
      outer: for (;;) {
        try {
          for (;;) {
            const p = pc;
            const op = code[p];
            const d = code[p + 1];
            const a0 = code[p + 2];
            const a1 = code[p + 3];
            pc = p + 4;
            switch (op) {
              case OP_TERM_GOTO:
                if (a0 >= 0) applyEdge(slots, edges, a0, edgeTmp);
                pc = d;
                continue;
              case OP_TERM_BRANCH: {
                const eb = aux[p >> 2];
                if (slots[a0]) {
                  if (eb !== null && eb[0] >= 0) applyEdge(slots, edges, eb[0], edgeTmp);
                  pc = d;
                } else {
                  if (eb !== null && eb[1] >= 0) applyEdge(slots, edges, eb[1], edgeTmp);
                  pc = a1;
                }
                continue;
              }
              case OP_BR_LE_K: pc = slots[a0] <= big[p >> 2] ? d : a1; continue;
              case OP_BR_LT_K: pc = slots[a0] < big[p >> 2] ? d : a1; continue;
              case OP_BR_EQ_K: pc = slots[a0] === big[p >> 2] ? d : a1; continue;
              case OP_BR_EQ_K_EDGE: {
                const eb = aux[p >> 2];
                if (slots[a0] === big[p >> 2]) {
                  if (eb[0] >= 0) applyEdge(slots, edges, eb[0], edgeTmp);
                  pc = d;
                } else {
                  if (eb[1] >= 0) applyEdge(slots, edges, eb[1], edgeTmp);
                  pc = a1;
                }
                continue;
              }
              case OP_BR_LT: {
                const ts = aux[p >> 2];
                pc = slots[a0] < slots[a1] ? ts[0] : ts[1];
                continue;
              }
              case OP_BR_TAG: pc = slots[a0].tag === aux[p >> 2] ? d : a1; continue;
              case OP_TERM_SWITCH: {
                const vtag = slots[a0].tag;
                const cs = aux[p >> 2];
                let matched = false;
                for (let ci = 0; ci < cs.length; ci += 3) {
                  if (cs[ci] === vtag) {
                    if (cs[ci + 1] >= 0) applyEdge(slots, edges, cs[ci + 1], edgeTmp);
                    pc = cs[ci + 2];
                    matched = true;
                    break;
                  }
                }
                if (!matched) {
                  if (a1 >= 0) applyEdge(slots, edges, a1, edgeTmp);
                  pc = d;
                }
                continue;
              }
              case OP_TERM_RETURN: {
                const retVal = slots[a0];
                cur.guards = null;
                if (sp === spBase) return retVal;
                const retDst = cur.retDst;
                sp--;
                depth--;
                this.vmSp = sp + 1;
                cur = vmStack[sp];
                fn = cur.fn;
                code = fn.vmCode;
                aux = fn.vmAux;
                big = fn.vmBig;
                vcall = fn.vmCall;
                vschema = fn.vmSchema;
                sites = fn.vmSites;
                edges = fn.edges;
                slots = cur.slots;
                pc = cur.pc;
                slots[retDst] = retVal;
                continue;
              }
              case OP_TERM_UNREACHABLE: throw new Error("unreachable verified IR");

              case OP_LIT: slots[d] = aux[p >> 2]; continue;
              case OP_LOCAL_CELL_NEW:
              case OP_LOCAL_CELL_GET: slots[d] = slots[a0]; continue;
              case OP_LOCAL_CELL_SET: slots[a0] = slots[a1]; slots[d] = unit; continue;
              case OP_LOCAL_CELL_ADD_K: {
                const r = slots[a0] + big[p >> 2];
                if (r < I64_MIN || r > I64_MAX) throw new Panic("integer overflow", sites[p >> 2].at);
                slots[a0] = r; slots[d] = unit; continue;
              }
              case OP_PAYLOAD_0: { const va = slots[a0]; if (va._wLayout !== null) materializeWasmVariant(va); slots[d] = va.a0; continue; }
              case OP_PAYLOAD_1: { const va = slots[a0]; if (va._wLayout !== null) materializeWasmVariant(va); slots[d] = va.a1; continue; }
              case OP_PAYLOAD_2: { const va = slots[a0]; if (va._wLayout !== null) materializeWasmVariant(va); slots[d] = va.a2; continue; }
              case OP_TUPLE_GET: slots[d] = slots[a0].items[a1]; continue;

              case OP_BIN_INT_ADD_K: {
                const r = slots[a0] + big[p >> 2];
                if (r < I64_MIN || r > I64_MAX) throw new Panic("integer overflow", sites[p >> 2].at);
                slots[d] = r; continue;
              }
              case OP_BIN_INT_SUB_K: {
                const r = slots[a0] - big[p >> 2];
                if (r < I64_MIN || r > I64_MAX) throw new Panic("integer overflow", sites[p >> 2].at);
                slots[d] = r; continue;
              }
              case OP_BIN_EQ_K: slots[d] = slots[a0] === big[p >> 2]; continue;
              case OP_INT_WRAP_ADD_K: slots[d] = BigInt.asIntN(64, slots[a0] + big[p >> 2]); continue;
              case OP_INT_WRAP_MUL_K: slots[d] = BigInt.asIntN(64, slots[a0] * big[p >> 2]); continue;
              case OP_INT_WRAP_ADD: slots[d] = BigInt.asIntN(64, slots[a0] + slots[a1]); continue;
              case OP_BIN_USHR: {
                const vb = slots[a1];
                if (vb < 0n || vb > 63n) throw new Panic("shift count out of range", sites[p >> 2].at);
                slots[d] = BigInt.asIntN(64, BigInt.asUintN(64, slots[a0]) >> vb);
                continue;
              }

              case OP_FIELD_LEN: {
                const va = slots[a0];
                const k = va.k;
                let nlen;
                if (k === "bytes") nlen = va.data.length;
                else if (k === "list") nlen = va.items.length;
                else if (k === "map" || k === "set") nlen = va.ordered.size;
                else {
                  slots[d] = field(sites[p >> 2].at, va, "len");
                  continue;
                }
                slots[d] = nlen < 256 ? BYTE_BIG[nlen] : BigInt(nlen);
                continue;
              }
              case OP_FIELD_GET: {
                const va = slots[a0];
                if (a1 >= 0 && va.schema === vschema[p >> 2]) {
                  slots[d] = va.vals[a1];
                  continue;
                }
                const site = sites[p >> 2];
                const v = (va.k === "class" || va.k === "record") ? va : contents(va);
                if (v.k === "class" || v.k === "record") {
                  const idx = v.schema.indexMap.get(site.imm);
                  if (va === v) { code[p + 3] = idx; vschema[p >> 2] = v.schema; }
                  slots[d] = v.vals[idx];
                } else {
                  slots[d] = fieldOther(site.at, v, site.imm);
                }
                continue;
              }
              case OP_FIELD_SET: {
                const site = sites[p >> 2];
                const va = slots[a0], vb = slots[a1];
                if (va.k === "class") {
                  let idx = site.icIdx;
                  if (site.icSchema !== va.schema) {
                    idx = va.schema.indexMap.get(site.imm);
                    site.icSchema = va.schema;
                    site.icIdx = idx;
                  }
                  va.vals[idx] = vb;
                } else {
                  const rec = contents(va);
                  const idx = rec.schema.indexMap.get(site.imm);
                  const vals = rec.vals.slice();
                  vals[idx] = vb;
                  va.value = { k: rec.k, owner: rec.owner, schema: rec.schema, vals };
                }
                slots[d] = unit;
                continue;
              }
              case OP_COLL_BYTE_AT: {
                const va = slots[a0], vb = slots[a1];
                const v = va.k === "bytes" ? va : contents(va);
                const len = v.k === "byte_builder" ? v.used : v.data.length;
                if (vb < 0n || vb >= len) throw new Panic("index out of bounds", sites[p >> 2].at);
                slots[d] = BYTE_BIG[v.data[Number(vb)]];
                continue;
              }
              case OP_COLL_GET_LIST: {
                const va = slots[a0], vb = slots[a1];
                const v = va.k === "list" ? va : contents(va);
                if (v.k === "list") {
                  slots[d] = vb >= 0n && vb < v.items.length ? some(v.items[Number(vb)]) : none;
                } else {
                  cur.pc = pc;
                  this.vmSp = sp + 1;
                  slots[d] = this.execSlowSyncOp(op, sites[p >> 2], slots, a0, a1, 0n, depth);
                }
                continue;
              }
              case OP_COLL_INSERT_PRIM: {
                const va = slots[a0], vb = slots[a1];
                if (isPrimKey(vb)) {
                  const site = sites[p >> 2];
                  slots[d] = tablePrimInsertDirect(va, vb, site.argc > 2 ? slots[site.a2] : undefined);
                } else {
                  cur.pc = pc;
                  this.vmSp = sp + 1;
                  slots[d] = this.execSlowSyncOp(op, sites[p >> 2], slots, a0, a1, 0n, depth);
                }
                continue;
              }
              case OP_COLL_PUSH: {
                const va = slots[a0];
                (va.k === "builder" || va.k === "mutable" ? va.value : va).items.push(slots[a1]);
                if (va.k === "mutable") ++va.version;
                slots[d] = unit;
                continue;
              }
              case OP_COLL_PUSH_BYTE: {
                const va = slots[a0], vb = slots[a1];
                const v = va.k === "builder" ? va.value : contents(va);
                if (vb < 0n || vb > 255n) throw new Panic("byte out of range", sites[p >> 2].at);
                const used = v.used;
                if (used >= v.data.length) growByteBuilder(v, used + 1);
                v.data[used] = Number(vb);
                v.used = used + 1;
                slots[d] = unit;
                continue;
              }
              case OP_COLL_PUSH_BYTE_K: {
                const va = slots[a0];
                const v = va.k === "builder" ? va.value : contents(va);
                const used = v.used;
                if (used >= v.data.length) growByteBuilder(v, used + 1);
                v.data[used] = a1;
                v.used = used + 1;
                slots[d] = unit;
                continue;
              }
              case OP_STR_PUSH: {
                const va = slots[a0];
                pushStringFast(va.k === "builder" ? va.value : contents(va), slots[a1]);
                slots[d] = unit;
                continue;
              }
              case OP_STR_RUNE_LEN: slots[d] = BigInt(countRunes(slots[a0])); continue;

              case OP_CALL_DIRECT_VM: {
                const ci = vcall[p >> 2];
                const nextDepth = depth + 1;
                if (nextDepth > maxDepth) throw new Panic("stack overflow", ci.at);
                const callee = ci.callee;
                const n = ci.argc;
                cur.pc = pc;
                sp++;
                if (sp > maxSp) maxSp = sp;
                depth = nextDepth;
                this.vmSp = sp + 1;
                let nextFrame = vmStack[sp];
                const needSlots = callee.slotCount;
                if (!nextFrame) {
                  nextFrame = { fn: null, slots: makePacked(Math.max(needSlots, 32), undefined), pc: 0, guards: null, retDst: 0 };
                  vmStack[sp] = nextFrame;
                } else if (!nextFrame.slots || nextFrame.slots.length < needSlots) {
                  nextFrame.slots = makePacked(Math.max(needSlots, 32), undefined);
                }
                const cslots = nextFrame.slots;
                if (n === 1) { cslots[ci.p0] = slots[a0]; }
                else if (n === 2) { cslots[ci.p0] = slots[a0]; cslots[ci.p1] = slots[a1]; }
                else if (n === 3) { cslots[ci.p0] = slots[a0]; cslots[ci.p1] = slots[a1]; cslots[ci.p2] = slots[ci.a2]; }
                else if (n > 0) {
                  const cp = ci.cparams, sargs = ci.args;
                  for (let i = 0; i < n; i++) cslots[cp[i]] = slots[sargs[i]];
                }
                code = callee.vmCode || this.ensureVmOps(callee);
                aux = callee.vmAux;
                big = callee.vmBig;
                vcall = callee.vmCall;
                vschema = callee.vmSchema;
                sites = callee.vmSites;
                edges = callee.edges;
                nextFrame.fn = callee;
                nextFrame.pc = callee.vmEntry;
                nextFrame.guards = null;
                nextFrame.retDst = d;
                cur = nextFrame;
                fn = callee;
                slots = cslots;
                pc = callee.vmEntry;
                continue;
              }
              case OP_CALL_DIRECT_FAST: {
                const site = sites[p >> 2];
                const nextDepth = depth + 1;
                if (nextDepth > maxDepth) throw new Panic("stack overflow", site.at);
                const callee = site.aux;
                if (maxDepth > 260 && nextDepth < 256) {
                  const fastRes = this.tryCallFastFromSlots(callee.fastExec, slots, site.args, 0, site.argc, nextDepth);
                  if (fastRes !== FAST_DEOPT_SENTINEL) {
                    slots[d] = fastRes;
                    continue;
                  }
                }
                cur.pc = pc;
                this.vmSp = sp + 1;
                const sargs = site.args, n = site.argc, cargs = new Array(n);
                for (let i = 0; i < n; i++) cargs[i] = slots[sargs[i]];
                slots[d] = this.callSync(null, null, nextDepth, site.at, callee, cargs, n);
                continue;
              }
              case OP_CALL_INDIRECT: {
                const site = sites[p >> 2];
                const va = slots[a0];
                const callee = this.functions.get(va.name);
                if (!callee) diagnostic("E_RUNTIME", "unknown function " + va.name, "call", site.at);
                const nextDepth = depth + 1;
                if (nextDepth > maxDepth) throw new Panic("stack overflow", site.at);
                const caps = va.captures, capLen = caps.length, restLen = site.argc - 1, total = capLen + restLen;
                if (total !== callee.params.length) diagnostic("E_RUNTIME", "wrong number of arguments for " + va.name, "call", site.at);
                if (callee.fastExec && maxDepth > 260 && nextDepth < 256) {
                  const fastRes = this.tryCallFastWithPrefix(callee.fastExec, caps, slots, site.args, 1, restLen, nextDepth);
                  if (fastRes !== FAST_DEOPT_SENTINEL) { slots[d] = fastRes; continue; }
                }
                if (!callee.termsDecoded) decodeFnTerms(this.stepDecoder, callee);
                if (callee.terms && !callee.canSuspend) {
                  cur.pc = pc;
                  sp++;
                  if (sp > maxSp) maxSp = sp;
                  depth = nextDepth;
                  this.vmSp = sp + 1;
                  let nextFrame = vmStack[sp];
                  const needSlots = callee.slotCount;
                  if (!nextFrame) {
                    nextFrame = { fn: null, slots: makePacked(Math.max(needSlots, 32), undefined), pc: 0, guards: null, retDst: 0 };
                    vmStack[sp] = nextFrame;
                  } else if (!nextFrame.slots || nextFrame.slots.length < needSlots) {
                    nextFrame.slots = makePacked(Math.max(needSlots, 32), undefined);
                  }
                  const cslots = nextFrame.slots, cp = callee.params, sargs = site.args;
                  for (let i = 0; i < capLen; i++) cslots[cp[i]] = caps[i];
                  for (let i = 0; i < restLen; i++) cslots[cp[capLen + i]] = slots[sargs[1 + i]];
                  code = callee.vmCode || this.ensureVmOps(callee);
                  aux = callee.vmAux;
                  big = callee.vmBig;
                  vcall = callee.vmCall;
                  vschema = callee.vmSchema;
                  sites = callee.vmSites;
                  edges = callee.edges;
                  nextFrame.fn = callee;
                  nextFrame.pc = callee.vmEntry;
                  nextFrame.guards = null;
                  nextFrame.retDst = d;
                  cur = nextFrame;
                  fn = callee;
                  slots = cslots;
                  pc = callee.vmEntry;
                  continue;
                }
                cur.pc = pc;
                this.vmSp = sp + 1;
                const cargs = new Array(total), sargs = site.args;
                for (let i = 0; i < capLen; i++) cargs[i] = caps[i];
                for (let i = 0; i < restLen; i++) cargs[capLen + i] = slots[sargs[1 + i]];
                slots[d] = this.callSync(null, null, nextDepth, site.at, callee, cargs, total);
                continue;
              }
              case OP_RECOVER_ENTER:
                if (!cur.guards) cur.guards = [];
                cur.guards.push(sites[p >> 2].imm);
                slots[d] = unit;
                continue;
              case OP_RECOVER_EXIT:
                cur.guards.pop();
                slots[d] = unit;
                continue;
              default:
                cur.pc = pc;
                this.vmSp = sp + 1;
                slots[d] = this.execSlowSyncOp(op, sites[p >> 2], slots, a0, a1, big[p >> 2], depth);
                continue;
            }
          }
        } catch (err) {
          if (!(err instanceof Panic)) throw err;
          while (sp >= spBase) {
            const f = vmStack[sp];
            if (f.guards && f.guards.length > 0) {
              const handler = f.guards.pop();
              cur = f;
              fn = f.fn;
              code = fn.vmCode;
              aux = fn.vmAux;
              big = fn.vmBig;
              vcall = fn.vmCall;
              vschema = fn.vmSchema;
              sites = fn.vmSites;
              edges = fn.edges;
              slots = f.slots;
              slots[handler[1]] = err;
              pc = handler[0] * 4;
              f.pc = pc;
              this.vmSp = sp + 1;
              continue outer;
            }
            f.guards = null;
            sp--;
            depth--;
          }
          throw err;
        }
      }
    } finally {
      for (let i = spBase; i <= maxSp && i < vmStack.length; i++) {
        const f = vmStack[i];
        if (f) {
          if (f.slots) f.slots.fill(undefined);
          f.guards = null;
        }
      }
      this.vmSp = spBase;
    }
  }

  *runAsyncVM(task, depth, at, fn, args) {
    const code = fn.vmCode || this.ensureVmOps(fn);
    const aux = fn.vmAux;
    const big = fn.vmBig;
    const vcall = fn.vmCall;
    const sites = fn.vmSites;
    const edges = fn.edges;
    const edgeTmp = this.edgeTmp;
    const slots = new Array(fn.slotCount);
    const params = fn.params;
    for (let i = 0; i < args.length; i++) slots[params[i]] = args[i];
    const guards = [];
    const fProxy = { fn, task, budget: null, depth, at, slots, guards };
    let pc = fn.vmEntry;
    const maxDepth = this.maxDepth;

    outer: for (;;) {
      try {
        for (;;) {
          const p = pc;
          const op = code[p];
          const d = code[p + 1];
          const a0 = code[p + 2];
          const a1 = code[p + 3];
          pc = p + 4;
          switch (op) {
            case OP_TERM_GOTO:
              if (a0 >= 0) applyEdge(slots, edges, a0, edgeTmp);
              pc = d;
              continue;
            case OP_TERM_BRANCH: {
              const eb = aux[p >> 2];
              if (slots[a0]) {
                if (eb !== null && eb[0] >= 0) applyEdge(slots, edges, eb[0], edgeTmp);
                pc = d;
              } else {
                if (eb !== null && eb[1] >= 0) applyEdge(slots, edges, eb[1], edgeTmp);
                pc = a1;
              }
              continue;
            }
            case OP_BR_LE_K: pc = slots[a0] <= big[p >> 2] ? d : a1; continue;
            case OP_BR_LT_K: pc = slots[a0] < big[p >> 2] ? d : a1; continue;
            case OP_BR_EQ_K: pc = slots[a0] === big[p >> 2] ? d : a1; continue;
            case OP_BR_EQ_K_EDGE: {
              const eb = aux[p >> 2];
              if (slots[a0] === big[p >> 2]) {
                if (eb[0] >= 0) applyEdge(slots, edges, eb[0], edgeTmp);
                pc = d;
              } else {
                if (eb[1] >= 0) applyEdge(slots, edges, eb[1], edgeTmp);
                pc = a1;
              }
              continue;
            }
            case OP_BR_LT: {
              const ts = aux[p >> 2];
              pc = slots[a0] < slots[a1] ? ts[0] : ts[1];
              continue;
            }
            case OP_BR_TAG: pc = slots[a0].tag === aux[p >> 2] ? d : a1; continue;
            case OP_TERM_SWITCH: {
              const vtag = slots[a0].tag, cs = aux[p >> 2];
              let matched = false;
              for (let ci = 0; ci < cs.length; ci += 3) {
                if (cs[ci] === vtag) {
                  if (cs[ci + 1] >= 0) applyEdge(slots, edges, cs[ci + 1], edgeTmp);
                  pc = cs[ci + 2];
                  matched = true;
                  break;
                }
              }
              if (!matched) {
                if (a1 >= 0) applyEdge(slots, edges, a1, edgeTmp);
                pc = d;
              }
              continue;
            }
            case OP_TERM_RETURN: return slots[a0];
            case OP_TERM_UNREACHABLE: throw new Error("unreachable verified IR");

            case OP_LIT: slots[d] = aux[p >> 2]; continue;
            case OP_LOCAL_CELL_NEW:
            case OP_LOCAL_CELL_GET: slots[d] = slots[a0]; continue;
            case OP_LOCAL_CELL_SET: slots[a0] = slots[a1]; slots[d] = unit; continue;
            case OP_LOCAL_CELL_ADD_K: {
              const r = slots[a0] + big[p >> 2];
              if (r < I64_MIN || r > I64_MAX) throw new Panic("integer overflow", sites[p >> 2].at);
              slots[a0] = r; slots[d] = unit; continue;
            }
            case OP_CELL_NEW: slots[d] = { k: "cell", value: slots[a0] }; continue;
            case OP_CELL_GET: slots[d] = slots[a0].value; continue;
            case OP_CELL_SET: slots[a0].value = slots[a1]; slots[d] = unit; continue;
            case OP_PAYLOAD_0: { const va = slots[a0]; if (va._wLayout !== null) materializeWasmVariant(va); slots[d] = va.a0; continue; }
            case OP_PAYLOAD_1: { const va = slots[a0]; if (va._wLayout !== null) materializeWasmVariant(va); slots[d] = va.a1; continue; }
            case OP_PAYLOAD_2: { const va = slots[a0]; if (va._wLayout !== null) materializeWasmVariant(va); slots[d] = va.a2; continue; }
            case OP_PAYLOAD: slots[d] = variantItem(slots[a0], a1); continue;
            case OP_TUPLE_GET: slots[d] = slots[a0].items[a1]; continue;
            case OP_TAG_IS: slots[d] = slots[a0].tag === aux[p >> 2]; continue;
            case OP_VARIANT_1: { const vi = aux[p >> 2]; slots[d] = new Variant(vi.owner, vi.tag, 1, slots[a0], undefined, undefined, null); continue; }
            case OP_VARIANT_2: { const vi = aux[p >> 2]; slots[d] = new Variant(vi.owner, vi.tag, 2, slots[a0], slots[a1], undefined, null); continue; }
            case OP_VARIANT_3: { const vi = aux[p >> 2]; slots[d] = new Variant(vi.owner, vi.tag, 3, slots[a0], slots[a1], slots[vi.a2], null); continue; }
            case OP_BIN_INT_ADD_K: { const r = slots[a0] + big[p >> 2]; if (r < I64_MIN || r > I64_MAX) throw new Panic("integer overflow", sites[p >> 2].at); slots[d] = r; continue; }
            case OP_BIN_INT_SUB_K: { const r = slots[a0] - big[p >> 2]; if (r < I64_MIN || r > I64_MAX) throw new Panic("integer overflow", sites[p >> 2].at); slots[d] = r; continue; }
            case OP_BIN_BIT_AND_K: slots[d] = slots[a0] & big[p >> 2]; continue;
            case OP_BIN_BIT_XOR_K: slots[d] = slots[a0] ^ big[p >> 2]; continue;
            case OP_BIN_LT_K: slots[d] = slots[a0] < big[p >> 2]; continue;
            case OP_BIN_LE_K: slots[d] = slots[a0] <= big[p >> 2]; continue;
            case OP_BIN_GT_K: slots[d] = slots[a0] > big[p >> 2]; continue;
            case OP_BIN_GE_K: slots[d] = slots[a0] >= big[p >> 2]; continue;
            case OP_BIN_EQ_K: slots[d] = slots[a0] === big[p >> 2]; continue;
            case OP_BIN_NE_K: slots[d] = slots[a0] !== big[p >> 2]; continue;
            case OP_INT_WRAP_ADD_K: slots[d] = BigInt.asIntN(64, slots[a0] + big[p >> 2]); continue;
            case OP_INT_WRAP_SUB_K: slots[d] = BigInt.asIntN(64, slots[a0] - big[p >> 2]); continue;
            case OP_INT_WRAP_MUL_K: slots[d] = BigInt.asIntN(64, slots[a0] * big[p >> 2]); continue;
            case OP_STR_RUNE_LEN: slots[d] = BigInt(countRunes(slots[a0])); continue;
            case OP_COLL_PUSH_BYTE_K: {
              const va = slots[a0];
              const v = va.k === "builder" ? va.value : contents(va);
              const used = v.used;
              if (used >= v.data.length) growByteBuilder(v, used + 1);
              v.data[used] = a1;
              v.used = used + 1;
              slots[d] = unit;
              continue;
            }
            case OP_FIELD_LEN: slots[d] = field(sites[p >> 2].at, slots[a0], "len"); continue;
            case OP_IO_OP: {
              const site = sites[p >> 2];
              const sargs = site.args, n = site.argc, cargs = new Array(n);
              for (let i = 0; i < n; i++) cargs[i] = slots[sargs[i]];
              slots[d] = this.execIoOp(null, site.at, site.imm, cargs);
              continue;
            }
            case OP_BIN_INT_ADD: {
              const va = slots[a0], vb = slots[a1];
              if (typeof va === "bigint") {
                const r = va + vb;
                if (r < I64_MIN || r > I64_MAX) throw new Panic("integer overflow", sites[p >> 2].at);
                slots[d] = r;
              } else slots[d] = va + vb;
              continue;
            }
            case OP_BIN_INT_SUB: {
              const va = slots[a0], vb = slots[a1];
              if (typeof va === "bigint") {
                const r = va - vb;
                if (r < I64_MIN || r > I64_MAX) throw new Panic("integer overflow", sites[p >> 2].at);
                slots[d] = r;
              } else slots[d] = va - vb;
              continue;
            }
            case OP_BIN_BIT_AND: slots[d] = slots[a0] & slots[a1]; continue;
            case OP_BIN_BIT_OR: slots[d] = slots[a0] | slots[a1]; continue;
            case OP_BIN_BIT_XOR: slots[d] = slots[a0] ^ slots[a1]; continue;
            case OP_BIN_LT: { const va = slots[a0], vb = slots[a1]; slots[d] = (typeof va === "bigint" || typeof va === "number") ? va < vb : binary(sites[p >> 2].at, "<", va, vb); continue; }
            case OP_BIN_LE: { const va = slots[a0], vb = slots[a1]; slots[d] = (typeof va === "bigint" || typeof va === "number") ? va <= vb : binary(sites[p >> 2].at, "<=", va, vb); continue; }
            case OP_BIN_GT: { const va = slots[a0], vb = slots[a1]; slots[d] = (typeof va === "bigint" || typeof va === "number") ? va > vb : binary(sites[p >> 2].at, ">", va, vb); continue; }
            case OP_BIN_GE: { const va = slots[a0], vb = slots[a1]; slots[d] = (typeof va === "bigint" || typeof va === "number") ? va >= vb : binary(sites[p >> 2].at, ">=", va, vb); continue; }
            case OP_INT_WRAP_ADD: slots[d] = BigInt.asIntN(64, slots[a0] + slots[a1]); continue;
            case OP_INT_WRAP_SUB: slots[d] = BigInt.asIntN(64, slots[a0] - slots[a1]); continue;
            case OP_INT_WRAP_MUL: slots[d] = BigInt.asIntN(64, slots[a0] * slots[a1]); continue;
            case OP_CALL_DIRECT_FAST: {
              const site = aux[p >> 2];
              const nextDepth = depth + 1;
              if (nextDepth > maxDepth) throw new Panic("stack overflow", site.at);
              const callee = site.aux;
              if (maxDepth > 260 && nextDepth < 256) {
                const fastRes = this.tryCallFastFromSlots(callee.fastExec, slots, site.args, 0, site.argc, nextDepth);
                if (fastRes !== FAST_DEOPT_SENTINEL) { slots[d] = fastRes; continue; }
              }
              const sargs = site.args, cargs = new Array(site.argc);
              for (let i = 0; i < site.argc; i++) cargs[i] = slots[sargs[i]];
              slots[d] = this.callSync(task, null, nextDepth, site.at, callee, cargs, site.argc);
              continue;
            }
            case OP_CALL_DIRECT_VM: {
              const ci = vcall[p >> 2];
              const nextDepth = depth + 1;
              if (nextDepth > maxDepth) throw new Panic("stack overflow", ci.at);
              const sargs = ci.args, cargs = new Array(ci.argc);
              for (let i = 0; i < ci.argc; i++) cargs[i] = slots[sargs[i]];
              slots[d] = this.runSyncVM(nextDepth, ci.at, ci.callee, cargs, ci.argc);
              continue;
            }
            case OP_RECOVER_ENTER: guards.push({ handler: aux[p >> 2].imm }); slots[d] = unit; continue;
            case OP_RECOVER_EXIT: guards.pop(); slots[d] = unit; continue;
            case OP_DEFER_PUSH: guards.push({ cleanup: slots[a0] }); slots[d] = unit; continue;
            default: {
              const site = sites[p >> 2];
              const sop = site.op;
              if (sop === "Async_await") {
                yield yieldTurn;
                slots[d] = slots[a0];
                continue;
              }
              if (sop === "Atomic_op") {
                const imm = site.imm, va = slots[a0];
                if (imm === "fetch_add") {
                  const old = va.value;
                  va.value = intOp(site.at, null, "add", old, slots[a1]);
                  slots[d] = old;
                  continue;
                }
                if (imm === "load") { slots[d] = va.value; continue; }
                if (imm === "store") { va.value = slots[a1]; slots[d] = unit; continue; }
                if (imm === "new") { slots[d] = { k: "atomic", value: va }; continue; }
              }
              if (sop === "Channel_op") {
                const imm = site.imm, va = slots[a0];
                if (imm === "send") {
                  if (va.closed) throw new Panic("send on closed channel", site.at);
                  const vb = slots[a1];
                  let delivered = false;
                  for (const wake of va.readers) {
                    va.readers.delete(wake);
                    if (wake(some(vb))) { delivered = true; break; }
                  }
                  if (!delivered) va.messages.push(vb);
                  slots[d] = unit;
                  continue;
                }
                if (imm === "recv") {
                  if (va.messages.length) { slots[d] = some(va.messages.take()); continue; }
                  if (va.closed) { slots[d] = none; continue; }
                  slots[d] = yield park(wake => {
                    va.readers.add(wake);
                    return () => va.readers.delete(wake);
                  });
                  continue;
                }
                if (imm === "close") {
                  va.closed = true;
                  for (const wake of va.readers) wake(none);
                  va.readers.clear();
                  slots[d] = unit;
                  continue;
                }
                if (imm === "new") {
                  slots[d] = { k: "channel", messages: new Fifo(), readers: new Set(), closed: false };
                  continue;
                }
              }
              if (sop === "Mutex_op") {
                const imm = site.imm, va = slots[a0];
                if (imm === "get") { slots[d] = va.mutex.value; continue; }
                if (imm === "set") { va.mutex.value = slots[a1]; slots[d] = unit; continue; }
                if (imm === "new") { slots[d] = { k: "mutex", value: va, locked: false, poisoned: false }; continue; }
                if (imm === "with_lock") {
                  if (va.poisoned) throw new Panic("mutex poisoned", site.at);
                  if (va.locked) throw new Panic("mutex already locked", site.at);
                  const cb = slots[a1];
                  const cbFn = this.functions.get(cb.name);
                  if (cbFn && !cbFn.canSuspend) {
                    va.locked = true;
                    try {
                      const guard = { k: "guard", mutex: va };
                      const cargs = cb.captures.length ? cb.captures.concat([guard]) : [guard];
                      slots[d] = this.callSync(task, null, depth + 1, site.at, cbFn, cargs, cargs.length);
                    } catch (e) {
                      if (e instanceof Panic) va.poisoned = true;
                      throw e;
                    } finally {
                      va.locked = false;
                    }
                    continue;
                  }
                }
              }
              if (sop === "Builder_new") {
                const va = site.argc > 0 ? slots[a0] : undefined;
                slots[d] = { k: "builder", value: va ?? (site.aux === "Bytes" ? newByteBuilder() : newCollection(site.aux)) };
                continue;
              }
              if (sop === "Builder_freeze") {
                const va = slots[a0], value = contents(va);
                va.value = undefined;
                slots[d] = value.k === "byte_builder" ? freezeByteBuilder(value) : value;
                continue;
              }
              if (sop === "Collection_op" && site.imm === "push") {
                const va = slots[a0];
                contents(va).items.push(slots[a1]);
                if (va.k === "mutable") ++va.version;
                slots[d] = unit;
                continue;
              }
              if (sop === "Field_get") {
                const va = slots[a0];
                const v = (va.k === "class" || va.k === "record") ? va : contents(va);
                if (v.k === "class" || v.k === "record") {
                  let idx = site.icIdx;
                  if (site.icSchema !== v.schema) {
                    idx = v.schema.indexMap.get(site.imm);
                    site.icSchema = v.schema;
                    site.icIdx = idx;
                  }
                  slots[d] = v.vals[idx];
                } else {
                  slots[d] = fieldOther(site.at, v, site.imm);
                }
                continue;
              }
              if (sop === "Closure_make") {
                const sargs = site.args, n = site.argc, caps = new Array(n);
                for (let i = 0; i < n; i++) caps[i] = slots[sargs[i]];
                slots[d] = closure(site.imm, caps);
                continue;
              }
              const sargs = site.args, n = site.argc, callArgs = new Array(n);
              for (let i = 0; i < n; i++) callArgs[i] = slots[sargs[i]];
              fProxy.at = site.at;
              slots[d] = yield* this.instruction(fProxy, site, callArgs);
              continue;
            }
          }
        }
      } catch (e) {
        if (!(e instanceof Panic)) throw e;
        let failure = e;
        while (guards.length) {
          const guard = guards.pop();
          if (guard.handler) {
            pc = guard.handler[0] * 4;
            slots[guard.handler[1]] = failure;
            failure = null;
            continue outer;
          }
          const cb = guard.cleanup;
          try { yield this.call(task, null, depth, failure.at, cb.name, cb.captures); }
          catch (ce) {
            if (!(ce instanceof Panic)) throw ce;
            const messages = failure.suppressed.concat([[ce.message, ce.at]], ce.suppressed);
            failure = new Panic(failure.message, failure.at, messages);
          }
        }
        if (failure) throw failure;
      }
    }
  }

  callSyncByName(depth, at, name, args) {
    const fn = this.functions.get(name);
    if (!fn) diagnostic("E_RUNTIME", "unknown function " + name, "call", at);
    return this.callSync(null, null, depth, at, fn, args, args.length);
  }

  callSync(task, budget, depth, at, fn, args, nargs) {
    if (depth > (budget ? 64 : this.maxDepth)) {
      if (budget) diagnostic("E_CTFE", "constant evaluation call depth budget exceeded", "initializer", at);
      throw new Panic("stack overflow", at);
    }
    if (nargs !== fn.params.length) diagnostic("E_RUNTIME", "wrong number of arguments for " + fn.name, "call", at);
    if (!budget && fn.fastExec && this.maxDepth > 260 && depth < 256) {
      const fastRes = this.tryCallFast(fn.fastExec, args, depth);
      if (fastRes !== FAST_DEOPT_SENTINEL) return fastRes;
    }
    if (!budget && !fn.canSuspend) {
      if (!fn.termsDecoded) decodeFnTerms(this.stepDecoder, fn);
      if (fn.terms !== null) return this.runSyncVM(depth, at, fn, args, nargs);
    }
    const id = this.nextId++;
    const slots = [];
    const params = fn.params;
    for (let i = 0; i < nargs; i++) slots[params[i]] = args[i];
    const f = { fn, task, budget, depth, at, slots, pc: fn.entry, guards: [], pending: null, failure: null, result: undefined };
    this.frames[id] = f;
    this.frameCount++;
    this.syncDepth++;
    try {
      for (;;) {
        const status = fn.step(id);
        if (status === DONE) return f.result;
        if (!f.failure || (status !== SUSPENDED && status !== PANICKED)) {
          throw new Error("Keel ABI: step status does not match frame state");
        }
        let failure = f.failure;
        f.failure = null;
        while (f.guards.length) {
          const guard = f.guards.pop();
          if (guard.handler) {
            f.pc = guard.handler[0];
            f.slots[guard.handler[1]] = failure;
            failure = null;
            break;
          }
        }
        if (failure) throw failure;
      }
    } finally {
      this.syncDepth--;
      this.frames[id] = undefined;
      this.frameCount--;
      if (this.frameCount === 0) {
        this.frames.length = 0;
        this.nextId = 1;
      }
    }
  }

  execSyncOp(frame, site, scratch) {
    const slots = frame.slots;
    const sargs = site.args;
    const n = sargs.length;
    const a = n > 0 ? slots[scratch[0]] : undefined;
    const b = n > 1 ? slots[scratch[1]] : undefined;
    const c = n > 2 ? slots[scratch[2]] : undefined;
    const at = site.at;
    switch (site.opId) {
      case OP_LIT: return site.aux;
      case OP_CONST_GET: {
        const name = site.imm;
        if (this.constants.has(name)) return this.constants.get(name);
        return NEED_GEN;
      }
      case OP_UNARY: {
        const imm = site.imm;
        if (imm === "!") return !a;
        if (imm === "~") return ~a;
        if (imm === "-") return typeof a === "number" ? -a : intResult(at, null, -a);
        return invalid(imm);
      }
      case OP_BIN_INT_ADD:
        if (typeof a === "bigint") {
          const r = a + b;
          if (r < I64_MIN || r > I64_MAX) throw new Panic("integer overflow", at);
          return r;
        }
        return a + b;
      case OP_BIN_INT_SUB:
        if (typeof a === "bigint") {
          const r = a - b;
          if (r < I64_MIN || r > I64_MAX) throw new Panic("integer overflow", at);
          return r;
        }
        return a - b;
      case OP_BIN_INT_MUL:
        if (typeof a === "bigint") {
          const r = a * b;
          if (r < I64_MIN || r > I64_MAX) throw new Panic("integer overflow", at);
          return r;
        }
        return a * b;
      case OP_BIN_DIV:
        if (typeof a === "bigint") {
          if (b === 0n) throw new Panic("division by zero", at);
          const r = a / b;
          if (r < I64_MIN || r > I64_MAX) throw new Panic("integer overflow", at);
          return r;
        }
        return a / b;
      case OP_BIN_REM:
        if (typeof a === "bigint") {
          if (b === 0n) throw new Panic("division by zero", at);
          const r = a % b;
          if (r < I64_MIN || r > I64_MAX) throw new Panic("integer overflow", at);
          return r;
        }
        return a % b;
      case OP_BIN_BIT_AND: return a & b;
      case OP_BIN_BIT_OR: return a | b;
      case OP_BIN_BIT_XOR: return a ^ b;
      case OP_BIN_SHL:
        if (b < 0n || b > 63n) throw new Panic("shift count out of range", at);
        return BigInt.asIntN(64, a << b);
      case OP_BIN_SHR:
        if (b < 0n || b > 63n) throw new Panic("shift count out of range", at);
        return BigInt.asIntN(64, a >> b);
      case OP_BIN_USHR:
        if (b < 0n || b > 63n) throw new Panic("shift count out of range", at);
        return BigInt.asIntN(64, BigInt.asUintN(64, a) >> b);
      case OP_BIN_LT:
        if (typeof a === "bigint" || typeof a === "number") return a < b;
        return binary(at, "<", a, b);
      case OP_BIN_LE:
        if (typeof a === "bigint" || typeof a === "number") return a <= b;
        return binary(at, "<=", a, b);
      case OP_BIN_GT:
        if (typeof a === "bigint" || typeof a === "number") return a > b;
        return binary(at, ">", a, b);
      case OP_BIN_GE:
        if (typeof a === "bigint" || typeof a === "number") return a >= b;
        return binary(at, ">=", a, b);
      case OP_BIN_EQ: {
        const eq = equalSync(a, b);
        return eq === null ? NEED_GEN : eq;
      }
      case OP_BIN_NE: {
        const eq = equalSync(a, b);
        return eq === null ? NEED_GEN : !eq;
      }
      case OP_BIN_OTHER: return binary(at, site.imm, a, b);
      case OP_INT_WRAP_ADD: return BigInt.asIntN(64, a + b);
      case OP_INT_WRAP_SUB: return BigInt.asIntN(64, a - b);
      case OP_INT_WRAP_MUL: return BigInt.asIntN(64, a * b);
      case OP_INT_WRAP_SHL: return BigInt.asIntN(64, a << (b & 63n));
      case OP_INT_WRAP_SHR: return BigInt.asIntN(64, a >> (b & 63n));
      case OP_INT_WRAP_USHR: return BigInt.asIntN(64, BigInt.asUintN(64, a) >> (b & 63n));
      case OP_INT_TO_FLOAT: return Number(a);
      case OP_INT_TO_INT:
        if (!(a >= -(2 ** 63) && a < 2 ** 63)) throw new Panic("float to int out of range", at);
        return BigInt(Math.trunc(a));
      case OP_INT_TO_BITS: return floatBits64(a);
      case OP_INT_OTHER: return numberMember(at, site.imm, a, b);
      case OP_TUPLE_GET: return a.items[site.imm];
      case OP_PAYLOAD_0: if (a._wLayout !== null) materializeWasmVariant(a); return a.a0;
      case OP_PAYLOAD_1: if (a._wLayout !== null) materializeWasmVariant(a); return a.a1;
      case OP_PAYLOAD_2: if (a._wLayout !== null) materializeWasmVariant(a); return a.a2;
      case OP_PAYLOAD: return variantItem(a, site.imm);
      case OP_FIELD_LEN: return field(at, a, "len");
      case OP_STR_PUSH: pushStringFast(contents(a), b); return unit;
      case OP_STR_BYTES: return stringToBytesFast(a);
      case OP_STR_TO_STRING: return bytesToStringFast(contents(a).data);
      case OP_STR_RUNE_LEN: return BigInt(countRunes(a));
      case OP_IO_OP: {
        const args = new Array(n);
        for (let i = 0; i < n; i++) args[i] = slots[i < 8 ? scratch[i] : sargs[i]];
        return this.execIoOp(frame.budget, at, site.imm, args);
      }
      case OP_CONSTRUCT: {
        const schema = site.aux;
        const nFields = schema.fields.length;
        const vals = new Array(nFields);
        for (let i = 0; i < nFields; i++) {
          vals[i] = slots[i < 8 ? scratch[i] : sargs[i]];
        }
        return { k: schema.kind, owner: schema.name, schema, vals };
      }
      case OP_FIELD_GET: return field(at, a, site.imm);
      case OP_FIELD_SET:
        if (a.k === "class") a.vals[a.schema.indexMap.get(site.imm)] = b;
        else {
          const record = contents(a);
          const vals = record.vals.slice();
          vals[record.schema.indexMap.get(site.imm)] = b;
          a.value = { k: record.k, owner: record.owner, schema: record.schema, vals };
        }
        return unit;
      case OP_COPY: {
        const vals = a.vals.slice();
        const keys = site.imm;
        const idxMap = a.schema.indexMap;
        for (let i = 0; i < keys.length; i++) {
          const idx = i + 1;
          vals[idxMap.get(keys[i])] = slots[idx < 8 ? scratch[idx] : sargs[idx]];
        }
        return { k: a.k, owner: a.owner, schema: a.schema, vals };
      }
      case OP_VARIANT_1: return new Variant(site.vOwner, site.vTag, 1, a, undefined, undefined, null);
      case OP_VARIANT_2: return new Variant(site.vOwner, site.vTag, 2, a, b, undefined, null);
      case OP_VARIANT_3: return new Variant(site.vOwner, site.vTag, 3, a, b, c, null);
      case OP_VARIANT: {
        const rest = new Array(n - 3);
        for (let i = 3; i < n; i++) rest[i - 3] = slots[i < 8 ? scratch[i] : sargs[i]];
        return new Variant(site.vOwner, site.vTag, n, a, b, c, rest);
      }
      case OP_TAG_IS: return a.tag === site.imm;
      case OP_TUPLE_MAKE: {
        const items = new Array(n);
        for (let i = 0; i < n; i++) items[i] = slots[i < 8 ? scratch[i] : sargs[i]];
        return tuple(items);
      }
      case OP_LIST_MAKE: {
        const items = new Array(n);
        for (let i = 0; i < n; i++) items[i] = slots[i < 8 ? scratch[i] : sargs[i]];
        return list(items);
      }
      case OP_INDEX: {
        const v = contents(a);
        if (typeof b === "bigint") {
          if (v.k === "list") {
            const len = v.items.length;
            if (b < 0n || b >= len) throw new Panic("index out of bounds", at);
            return v.items[Number(b)];
          }
          const len = v.data.length;
          if (b < 0n || b >= len) throw new Panic("index out of bounds", at);
          return BigInt(v.data[Number(b)]);
        }
        if (b.k === "range") return slice(at, v, b, false);
        const i = index(at, length(v), b);
        return v.k === "list" ? v.items[i] : BigInt(v.data[i]);
      }
      case OP_COLL_NEW: return newCollection(site.ty);
      case OP_COLL_PUSH: {
        const v = contents(a);
        v.items.push(b);
        if (a.k === "mutable") ++a.version;
        return unit;
      }
      case OP_COLL_POP: {
        const v = contents(a);
        if (v.items.length === 0) return none;
        const r = some(v.items.pop());
        if (a.k === "mutable") ++a.version;
        return r;
      }
      case OP_COLL_SET: {
        const v = contents(a);
        const len = v.items.length;
        if (b < 0n || b >= len) throw new Panic("index out of bounds", at);
        v.items[Number(b)] = c;
        if (a.k === "mutable") ++a.version;
        return unit;
      }
      case OP_COLL_GET_LIST: {
        const v = contents(a);
        if (v.k === "list") {
          return b >= 0n && b < v.items.length ? some(v.items[Number(b)]) : none;
        }
        return NEED_GEN;
      }
      case OP_COLL_SYNC: {
        const op = site.imm;
        if (op === "entries" || op === "snapshot" || op === "join") {
          return collectionMemberSync(at, null, op, a, b, c);
        }
        if ((op === "insert" || op === "contains" || op === "remove") && isPrimKey(b)) {
          const v = contents(a);
          const [r, changed] = tablePrimOp(v, op, b, c);
          if (changed && a.k === "mutable") ++a.version;
          return r;
        }
        if (op !== "insert" && op !== "contains" && op !== "remove" && op !== "get" && op !== "map" && op !== "for_each") {
          return stringOp(at, op, a, b, c);
        }
        return NEED_GEN;
      }
      case OP_COLL_BYTE_AT: {
        const v = contents(a);
        const len = v.k === "byte_builder" ? v.used : v.data.length;
        if (b < 0n || b >= len) throw new Panic("index out of bounds", at);
        return BigInt(v.data[Number(b)]);
      }
      case OP_COLL_LEN: return BigInt(length(contents(a)));
      case OP_COLL_PUSH_BYTE: {
        const v = contents(a);
        const bv = asByte(at, b);
        const used = v.used;
        if (used >= v.data.length) growByteBuilder(v, used + 1);
        v.data[used] = bv;
        v.used = used + 1;
        return unit;
      }
      case OP_COLL_SET_BYTE: {
        const v = contents(a);
        const bv = asByte(at, c);
        if (b < 0n || b >= v.used) throw new Panic("index out of bounds", at);
        v.data[Number(b)] = bv;
        return unit;
      }
      case OP_BUILDER_NEW: {
        const target = site.aux;
        const value = a ?? (target === "Bytes" ? newByteBuilder() : newCollection(target));
        return { k: "builder", value };
      }
      case OP_BUILDER_FREEZE: {
        const value = contents(a);
        a.value = undefined;
        return value.k === "byte_builder" ? freezeByteBuilder(value) : value;
      }
      case OP_SLICE_BORROW: return slice(at, contents(a), b, true);
      case OP_STRING_OP:
        return stringOp(at, site.imm, a, b, c);
      case OP_CELL_NEW: return { k: "cell", value: a };
      case OP_CELL_GET: return a.value;
      case OP_CELL_SET: a.value = b; return unit;
      case OP_CLOSURE_MAKE: {
        const args = new Array(n);
        for (let i = 0; i < n; i++) args[i] = slots[i < 8 ? scratch[i] : sargs[i]];
        return closure(site.imm, args);
      }
      case OP_CALL_DIRECT: {
        const callee = site.aux;
        if (frame.budget || !callee || callee.canSuspend || this.syncDepth >= 160) return NEED_GEN;
        const args = new Array(n);
        for (let i = 0; i < n; i++) args[i] = slots[i < 8 ? scratch[i] : sargs[i]];
        return this.callSync(frame.task, frame.budget, frame.depth + 1, at, callee, args, n);
      }
      case OP_EVIDENCE_MAKE: {
        const args = new Array(n);
        for (let i = 0; i < n; i++) args[i] = slots[i < 8 ? scratch[i] : sargs[i]];
        return { k: "evidence", name: site.imm, deps: args };
      }
      case OP_REF_EQ: return a === b;
      case OP_PANIC: throw new Panic(a, at);
      case OP_TRACE: if (!frame.budget) this.trace.push(a); return unit;
      case OP_RECOVER_ENTER: frame.guards.push({ handler: site.imm }); return unit;
      case OP_RECOVER_EXIT: frame.guards.pop(); return unit;
      case OP_DEFER_PUSH: frame.guards.push({ cleanup: a }); return unit;
      case OP_SIMD_OP: {
        const args = new Array(n);
        for (let i = 0; i < n; i++) args[i] = slots[i < 8 ? scratch[i] : sargs[i]];
        return simdOp(at, site.imm, args);
      }
      default: return NEED_GEN;
    }
  }

  op(frame, pc) {
    if (pc < 0 || pc >= frame.fn.sites.length) invalid("op pc out of bounds");
    const site = frame.fn.sites[pc];
    if (!site) invalid("op at terminator");
    frame.pc = site.next;
    frame.at = site.at;
    const budget = frame.budget;
    if (budget && budget.steps-- === 0) {
      diagnostic("E_CTFE", "constant evaluation step budget exceeded", "initializer", frame.at);
    }
    if (!this.scratch || this.scratchBuffer.byteLength === 0) {
      this.scratchBuffer = this.memory.buffer;
      this.scratch = new Int32Array(this.memory.buffer, 0, 8);
    }
    const scratch = this.scratch;
    if (site.opId !== OP_OTHER) {
      try {
        const res = this.execSyncOp(frame, site, scratch);
        if (res !== NEED_GEN) {
          frame.slots[site.dst] = res;
          return CONTINUE;
        }
      } catch (error) {
        if (!(error instanceof Panic)) throw error;
        frame.failure = error;
        return frame.guards.length ? SUSPENDED : PANICKED;
      }
    }
    const sargs = site.args;
    const args = new Array(sargs.length);
    for (let i = 0; i < sargs.length; i++) {
      args[i] = frame.slots[i < 8 ? scratch[i] : sargs[i]];
    }
    const iterator = this.instruction(frame, site, args);
    try {
      const step = iterator.next();
      if (step.done) {
        frame.slots[site.dst] = step.value;
        return CONTINUE;
      }
      frame.pending = { dst: site.dst, iterator, step };
      return SUSPENDED;
    } catch (error) {
      if (!(error instanceof Panic)) throw error;
      frame.failure = error;
      return frame.guards.length ? SUSPENDED : PANICKED;
    }
  }

  *call(task, budget, depth, at, name, args) {
    if (depth > (budget ? 64 : this.maxDepth)) {
      if (budget) diagnostic("E_CTFE", "constant evaluation call depth budget exceeded", "initializer", at);
      throw new Panic("stack overflow", at);
    }
    const fn = this.functions.get(name);
    if (!fn) diagnostic("E_RUNTIME", "unknown function " + name, "call", at);
    if (args.length !== fn.params.length) diagnostic("E_RUNTIME", "wrong number of arguments for " + name, "call", at);
    if (!budget && fn.fastExec && this.maxDepth > 260 && depth < 256) {
      const fastRes = this.tryCallFast(fn.fastExec, args, depth);
      if (fastRes !== FAST_DEOPT_SENTINEL) return fastRes;
    }
    if (!budget && !fn.canSuspend) {
      if (!fn.termsDecoded) decodeFnTerms(this.stepDecoder, fn);
      if (fn.terms !== null || this.syncDepth < 160) {
        return this.callSync(task, budget, depth, at, fn, args, args.length);
      }
    }
    if (!budget) {
      if (!fn.termsDecoded) decodeFnTerms(this.stepDecoder, fn);
      if (fn.terms !== null) return yield* this.runAsyncVM(task, depth, at, fn, args);
    }
    const id = this.nextId++;
    const f = { fn, task, budget, depth, at, slots: [], pc: fn.entry, guards: [], pending: null, failure: null };
    fn.params.forEach((slot, i) => { f.slots[slot] = args[i]; });
    this.frames[id] = f;
    this.frameCount++;
    try {
      for (;;) {
        const status = fn.step(id);
        if (status === DONE) return f.result;
        if (status === SUSPENDED && f.pending) {
          const { dst, iterator, step } = f.pending;
          f.pending = null;
          try {
            f.slots[dst] = yield* resumeInstruction(iterator, step);
            continue;
          } catch (e) {
            if (!(e instanceof Panic)) throw e;
            f.failure = e;
          }
        }
        if (!f.failure || (status !== SUSPENDED && status !== PANICKED)) {
          throw new Error("Keel ABI: step status does not match frame state");
        }
        let failure = f.failure;
        f.failure = null;
        while (f.guards.length) {
          const guard = f.guards.pop();
          if (guard.handler) {
            const [pc, slot] = guard.handler;
            f.pc = pc;
            f.slots[slot] = failure;
            failure = null;
            break;
          }
          const cb = guard.cleanup;
          try { yield this.call(task, budget, depth, failure.at, cb.name, cb.captures); }
          catch (e) {
            if (!(e instanceof Panic)) throw e;
            const messages = failure.suppressed.concat([[e.message, e.at]], e.suppressed);
            failure = new Panic(failure.message, failure.at, messages);
          }
        }
        if (failure) throw failure;
      }
    } finally {
      this.frames[id] = undefined;
      this.frameCount--;
      if (this.frameCount === 0) {
        this.frames.length = 0;
        this.nextId = 1;
      }
    }
  }

  *constant(at, name, evaluate) {
    if (this.constants.has(name)) return this.constants.get(name);
    if (this.active.has(name)) diagnostic("E_CTFE", "cyclic constant " + name, "read", at);
    this.active.add(name);
    try {
      const v = yield evaluate(this.initializers.get(name), []);
      this.constants.set(name, v);
      return v;
    } finally {
      this.active.delete(name);
    }
  }

  execIoOp(budget, at, imm, args) {
    if (budget) diagnostic("E_CTFE", "IO operation io." + imm + " is not allowed in constant evaluation", "io", at);
    const a = args[0], b = args[1], c = args[2];
    if (imm === "net_close" || imm === "net_shutdown_write" || imm === "net_local_addr" ||
        imm === "net_peer_addr" || imm === "net_tcp_set_nodelay") {
      return this.syncNetOp(imm, a, b);
    }
    if (imm === "println" || imm === "eprintln" || imm === "write_stdout_bytes") {
      const stderr = imm === "eprintln";
      const line = imm === "write_stdout_bytes" ? null : a + "\n";
      const encoded = line === null ? a.data : utf8Encoder.encode(line);
      if (this.captureOutput) {
        if (this.outputBytes + encoded.length > this.maxOutputBytes) return err("io error");
        this.outputBytes += encoded.length;
        this.output.push([stderr ? "stderr" : "stdout", line ?? binaryString(encoded)]);
        return ok(unit);
      }
      if (!this.fs) return err("io error");
      return writeAllSync(this.fs, stderr ? 2 : 1, encoded) ? ok(unit) : err("io error");
    }
    if (imm === "read_stdin" || imm === "read_stdin_line" || imm === "read_stdin_bytes") {
      return this.readStdin(imm, a);
    }
    const node = typeof process !== "undefined" && process.versions?.node;
    if (imm === "platform") {
      if (!node) return tuple(["wasm", "wasm32"]);
      const os = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : process.platform;
      return tuple([os, process.arch === "x64" ? "x86_64" : process.arch]);
    }
    if (imm === "pid") return node ? BigInt(process.pid) : 0n;
    if (imm === "monotonic_ns") return node ? process.hrtime.bigint() : 0n;
    if (!this.fs) return err("io error");
    const mapOsError = (error) => {
      if (error?.code === "ENOENT") return "missing";
      if (error?.code === "EACCES" || error?.code === "EPERM") return "denied";
      if (error?.code === "EEXIST") return "exists";
      if (error?.code === "ENOTDIR") return "not a directory";
      if (error?.code === "ENOTEMPTY") return "not empty";
      if (error?.code === "ERR_ENCODING_INVALID_ENCODED_DATA") return "invalid UTF-8";
      return "io error";
    };
    const realpath = path => utf8Decoder.decode(this.fs.realpathSync.native(path, { encoding: "buffer" }));
    const mapSpawnError = (error) => {
      if (error?.code === "ENOENT") return "missing";
      if (error?.code === "EACCES" || error?.code === "EPERM") return "denied";
      return "io error";
    };
    const envKey = k => process.platform === "win32" ? k.toUpperCase() : k;
    const isReservedEnv = k => envKey(k).startsWith("KEEL_RT_");
    const validEnvKey = k => k !== "" && !k.includes("\0") && !k.includes("=") && !isReservedEnv(k);
    const readRawEnvBytes = (key) => {
      const wanted = utf8Encoder.encode(key);
      for (const [name, value] of rawLinuxEnv(this.fs)) {
        if (bytesEqual(name, wanted)) return value;
      }
      if (process.platform !== "win32" && this.childProcess) {
        try {
          const pr = this.childProcess.spawnSync("/usr/bin/printenv", [key], {
            shell: false,
            stdio: ["ignore", "pipe", "ignore"],
          });
          if (!pr.error && pr.status === 0 && pr.stdout) {
            const buf = new Uint8Array(pr.stdout.buffer, pr.stdout.byteOffset, pr.stdout.byteLength);
            return buf.length > 0 && buf[buf.length - 1] === 0x0a ? buf.subarray(0, buf.length - 1) : buf;
          }
        } catch (_) {}
      }
      return null;
    };
    const validEnvValue = (key, v) => {
      if (!isWellFormedUtf16(v)) return false;
      if (v.includes("\uFFFD")) {
        const rawVal = readRawEnvBytes(key);
        if (rawVal) {
          try { utf8Decoder.decode(rawVal); }
          catch (error) {
            if (!(error instanceof TypeError)) throw error;
            return false;
          }
        }
      }
      return true;
    };
    if (imm === "get_env") {
      if (a === "" || a.includes("\0") || a.includes("=")) return err("io error");
      if (isReservedEnv(a)) return ok(none);
      if (!Object.hasOwn(process.env, a)) return ok(none);
      const v = process.env[a];
      if (v === undefined) return ok(none);
      return validEnvValue(a, v) ? ok(some(v)) : err("invalid UTF-8");
    }
    if (imm === "all_env") {
      for (const [name] of rawLinuxEnv(this.fs)) {
        try { utf8Decoder.decode(name); }
        catch (error) { return err(mapOsError(error)); }
      }
      const entries = Object.entries(process.env).filter(([k]) => validEnvKey(k));
      for (const [key, value] of entries) {
        if (!isWellFormedUtf16(key) || !validEnvValue(key, value)) return err("invalid UTF-8");
      }
      entries.sort(([x], [y]) => bytesCompare(utf8Encoder.encode(x), utf8Encoder.encode(y)));
      return ok(list(entries.map(tuple)));
    }
    if (imm === "realpath" || imm === "executable_path") {
      const path = imm === "realpath" ? a : process.execPath;
      if (path === "" || path.includes("\0")) return err("io error");
      try { return ok(realpath(path)); }
      catch (error) { return err(mapOsError(error)); }
    }
    if (imm === "create_file_excl") {
      if (a === "" || a.includes("\0")) return err("io error");
      try {
        this.fs.writeFileSync(a, b.data, { flag: "wx" });
        return ok(unit);
      } catch (error) {
        return err(mapOsError(error));
      }
    }
    if (imm === "file_lock" || imm === "file_unlock") {
      return err("io error");
    }
    if (imm === "current_dir") {
      try {
        const cwd = process.cwd();
        if (!isWellFormedUtf16(cwd)) return err("invalid UTF-8");
        return ok(cwd);
      } catch (error) {
        return err(mapOsError(error));
      }
    }
    if (imm === "read_dir") {
      if (a === "" || a.includes("\0")) return err("io error");
      try {
        const rawNames = this.fs.readdirSync(a, { encoding: "buffer" });
        const decoded = [];
        for (const buf of rawNames) {
          try { decoded.push(utf8Decoder.decode(buf)); }
          catch (error) {
            if (!(error instanceof TypeError)) throw error;
            return err("invalid UTF-8");
          }
        }
        decoded.sort((x, y) => bytesCompare(utf8Encoder.encode(x), utf8Encoder.encode(y)));
        return ok(list(decoded));
      } catch (error) {
        return err(mapOsError(error));
      }
    }
    if (imm === "create_dir" || imm === "remove_dir" || imm === "remove_file") {
      if (a === "" || a.includes("\0")) return err("io error");
      try {
        if (imm === "create_dir") this.fs.mkdirSync(a);
        else if (imm === "remove_dir") this.fs.rmdirSync(a);
        else this.fs.unlinkSync(a);
        return ok(unit);
      } catch (error) {
        return err(mapOsError(error));
      }
    }
    if (imm === "rename") {
      if (a === "" || b === "" || a.includes("\0") || b.includes("\0")) return err("io error");
      try {
        this.fs.renameSync(a, b);
        return ok(unit);
      } catch (error) {
        return err(mapOsError(error));
      }
    }
    if (imm === "metadata") {
      if (a === "" || a.includes("\0")) return err("io error");
      try {
        const st = this.fs.lstatSync(a, { bigint: true });
        const kind = st.isFile() ? "file" : st.isDirectory() ? "dir" : st.isSymbolicLink() ? "symlink" : "other";
        return ok(tuple([kind, st.size]));
      } catch (error) {
        return err(mapOsError(error));
      }
    }
    if (imm === "run" || imm === "run_with") {
      if (!this.childProcess || a === "" || a.includes("\0")) return err("io error");
      const withOptions = imm === "run_with";
      if (b.items.some(item => item.includes("\0"))) return err("io error");
      const variables = new Map();
      for (const [k, v] of Object.entries(process.env)) {
        if (validEnvKey(k)) variables.set(envKey(k), [k, v]);
      }
      let program = a, cwd, timeout = 0;
      if (withOptions) {
        for (const { items: [k, opt] } of args[3].items) {
          if (!validEnvKey(k)) continue;
          if (opt.tag === "None") variables.delete(envKey(k));
          else {
            const v = opt.a0;
            if (v.includes("\0")) return err("io error");
            variables.set(envKey(k), [k, v]);
          }
        }
        if (args[4].tag === "Some") {
          cwd = args[4].a0;
          if (cwd === "" || cwd.includes("\0")) return err("io error");
          try { cwd = realpath(cwd); }
          catch (error) { return err(mapOsError(error)); }
        }
        if (args[5] > 0n) timeout = Math.min(Number(args[5]), Number.MAX_SAFE_INTEGER);
        const windows = process.platform === "win32";
        if (!a.includes("/") && !(windows && a.includes("\\"))) {
          if (!this.path) return err("io error");
          const path = variables.get("PATH")?.[1] ?? (windows ? "" : "/bin:/usr/bin");
          const name = windows && !this.path.extname(a) ? a + ".exe" : a;
          let failure = "missing";
          program = undefined;
          for (const dir of path.split(this.path.delimiter)) {
            let directory = dir || ".";
            if (cwd && !this.path.isAbsolute(directory)) directory = cwd + this.path.sep + directory;
            const candidate = directory + this.path.sep + name;
            try {
              if (!this.fs.statSync(candidate).isFile()) {
                failure = "denied";
                continue;
              }
              this.fs.accessSync(candidate, this.fs.constants.X_OK);
              program = candidate;
              break;
            } catch (error) {
              if (mapSpawnError(error) === "denied") failure = "denied";
            }
          }
          if (!program) return err(failure);
        }
      }
      const maxPerStream = 16 * 1024 * 1024;
      const childEnv = Object.fromEntries(variables.values());
      if (withOptions && timeout > 0) {
        const supScript = [
          'const fs=require("node:fs"),cp=require("node:child_process");',
          'const raw=fs.readFileSync(0);',
          'const mlen=raw.readUInt32BE(0);',
          'const meta=JSON.parse(raw.subarray(4,4+mlen).toString("utf8"));',
          'const input=raw.subarray(4+mlen);',
          'const win=process.platform==="win32";',
          'let child,sin=null,timedOut=false,overflow=false,errorCode=null,done=false,closed=false,closeCode=null,closeSig=null,stdinDone=(input.length===0);',
          'const outC=[],errC=[];let outN=0,errN=0;',
          'const killTree=()=>{if(!child||!child.pid)return;if(win){try{cp.spawnSync("taskkill",["/T","/F","/PID",String(child.pid)],{stdio:"ignore",windowsHide:true});}catch{}try{child.kill("SIGKILL");}catch{}}else{try{process.kill(-child.pid,"SIGKILL");}catch{try{child.kill("SIGKILL");}catch{}}}};',
          'const writeAll=(fd,b)=>{for(let off=0;off<b.length;){const n=fs.writeSync(fd,b,off,b.length-off);if(n<=0)break;off+=n;}};',
          'const finish=(status,signal)=>{if(done)return;done=true;if(timer)clearTimeout(timer);try{sin&&sin.destroy();}catch{}if(child){try{child.stdin&&child.stdin.destroy();}catch{}try{child.stdout&&child.stdout.destroy();}catch{}try{child.stderr&&child.stderr.destroy();}catch{}}const ob=(timedOut||overflow)?Buffer.alloc(0):Buffer.concat(outC,outN);const eb=(timedOut||overflow)?Buffer.alloc(0):Buffer.concat(errC,errN);const h=Buffer.from(JSON.stringify({timedOut,overflow,errorCode,status,signal,outLen:ob.length,errLen:eb.length}),"utf8");const lb=Buffer.alloc(4);lb.writeUInt32BE(h.length,0);writeAll(1,lb);writeAll(1,h);writeAll(1,ob);writeAll(1,eb);process.exit(0);};',
          'const MAX_TIMER=2147483647,deadline=performance.now()+meta.timeout;let timer=null;',
          'const armTimer=()=>{const rem=deadline-performance.now();if(rem<=0){timedOut=true;killTree();finish(null,"SIGKILL");return;}timer=setTimeout(armTimer,Math.min(rem,MAX_TIMER));};armTimer();',
          'try{child=cp.spawn(meta.program,meta.args,{shell:false,detached:!win,stdio:["pipe","pipe","pipe"],env:meta.env,cwd:meta.cwd,windowsHide:true});}catch(e){errorCode=e&&e.code||"EIO";finish(null,null);}',
          'const maybeFinish=()=>{if(closed&&stdinDone)finish(closeCode,closeSig);};',
          'sin=child.stdin;child.stdin=null;',
          'child.on("error",(e)=>{errorCode=e&&e.code||"EIO";finish(null,null);});',
          'sin.on("error",()=>{stdinDone=true;maybeFinish();});',
          'sin.on("finish",()=>{stdinDone=true;maybeFinish();});',
          'sin.on("close",()=>{stdinDone=true;maybeFinish();});',
          'child.stdout.on("data",(d)=>{outN+=d.length;if(outN>meta.maxPerStream){overflow=true;killTree();finish(null,"SIGKILL");return;}outC.push(d);});',
          'child.stderr.on("data",(d)=>{errN+=d.length;if(errN>meta.maxPerStream){overflow=true;killTree();finish(null,"SIGKILL");return;}errC.push(d);});',
          'child.on("close",(code,sig)=>{closed=true;closeCode=code;closeSig=sig;maybeFinish();});',
          'if(input.length>0)sin.end(input);else sin.end();',
        ].join("\n");
        const metaBytes = utf8Encoder.encode(JSON.stringify({
          program, args: b.items, env: childEnv, cwd, timeout, maxPerStream,
        }));
        const req = new Uint8Array(4 + metaBytes.length + c.data.length);
        new DataView(req.buffer).setUint32(0, metaBytes.length, false);
        req.set(metaBytes, 4);
        req.set(c.data, 4 + metaBytes.length);
        let sup;
        try {
          sup = this.childProcess.spawnSync(process.execPath, ["-e", supScript], {
            shell: false,
            stdio: ["pipe", "pipe", "ignore"],
            input: req,
            maxBuffer: maxPerStream * 2 + 65536,
            timeout: Math.min(timeout + 15000, Number.MAX_SAFE_INTEGER),
            killSignal: "SIGKILL",
          });
        } catch (error) {
          return err(mapSpawnError(error));
        }
        if (sup.error?.code === "ETIMEDOUT") return err("timeout");
        if (sup.error || sup.status !== 0 || !sup.stdout || sup.stdout.length < 4) return err("io error");
        const raw = new Uint8Array(sup.stdout.buffer, sup.stdout.byteOffset, sup.stdout.byteLength);
        const hlen = new DataView(raw.buffer, raw.byteOffset, 4).getUint32(0, false);
        if (4 + hlen > raw.length) return err("io error");
        const hdr = JSON.parse(utf8Decoder.decode(raw.subarray(4, 4 + hlen)));
        if (hdr.overflow) return err("io error");
        if (hdr.timedOut) return err("timeout");
        if (hdr.errorCode) return err(mapSpawnError({ code: hdr.errorCode }));
        const outStart = 4 + hlen;
        const errStart = outStart + hdr.outLen;
        if (errStart + hdr.errLen > raw.length) return err("io error");
        const outB = raw.slice(outStart, errStart);
        const errB = raw.slice(errStart, errStart + hdr.errLen);
        let code;
        if (hdr.status !== null && hdr.status !== undefined) {
          code = BigInt(hdr.status);
        } else if (hdr.signal) {
          const sigNum = this.os?.constants?.signals?.[hdr.signal] ?? 0;
          code = BigInt(128 + sigNum);
        } else {
          code = 1n;
        }
        return ok(tuple([code, bytes(outB), bytes(errB)]));
      }
      let res;
      try {
        res = this.childProcess.spawnSync(program, b.items, {
          shell: false,
          stdio: [withOptions ? "pipe" : "ignore", "pipe", "pipe"],
          input: withOptions ? c.data : undefined,
          maxBuffer: maxPerStream * 2 + 1,
          env: childEnv,
          cwd, timeout, killSignal: "SIGKILL",
        });
      } catch (error) {
        return err(mapSpawnError(error));
      }
      const outB = res.stdout ? new Uint8Array(res.stdout.buffer, res.stdout.byteOffset, res.stdout.byteLength) : new Uint8Array(0);
      const errB = res.stderr ? new Uint8Array(res.stderr.buffer, res.stderr.byteOffset, res.stderr.byteLength) : new Uint8Array(0);
      if (outB.length > maxPerStream || errB.length > maxPerStream) return err("io error");
      if (res.error?.code === "ETIMEDOUT") return err("timeout");
      const earlyClose = withOptions && res.status !== null &&
        (res.error?.code === "EPIPE" || res.error?.code === "EOF");
      if (res.error && !earlyClose) return err(mapSpawnError(res.error));
      let code;
      if (res.status !== null) {
        code = BigInt(res.status);
      } else if (res.signal) {
        const sigNum = this.os?.constants?.signals?.[res.signal] ?? 0;
        code = BigInt(128 + sigNum);
      } else {
        code = 1n;
      }
      return ok(tuple([code, bytes(outB), bytes(errB)]));
    }
    if ((imm === "read_file_bytes" || imm === "write_file_bytes") &&
        (a === "" || a.includes("\0"))) return err("io error");
    let fileBytes;
    try {
      if (imm === "write_file" || imm === "write_file_bytes") {
        const payload = imm === "write_file" ? utf8Encoder.encode(b) : b.data;
        const fd = this.fs.openSync(a, "w");
        try {
          if (!writeAllSync(this.fs, fd, payload)) return err("io error");
        } finally {
          this.fs.closeSync(fd);
        }
        return ok(unit);
      }
      if (imm !== "read_file" && imm !== "read_file_bytes") return invalid(imm);
      const fd = this.fs.openSync(a, "r");
      try {
        const st = this.fs.fstatSync(fd);
        if (st.isFile()) {
          const sz = st.size;
          if (sz === 0) {
            fileBytes = emptyU8;
          } else {
            const buf = HAS_NODE_BUFFER ? Buffer.allocUnsafe(sz) : new Uint8Array(sz);
            let off = 0;
            while (off < sz) {
              const n = this.fs.readSync(fd, buf, off, sz - off, null);
              if (n <= 0) break;
              off += n;
            }
            fileBytes = new Uint8Array(buf.buffer, buf.byteOffset, off);
          }
        } else {
          const raw = this.fs.readFileSync(fd);
          fileBytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
        }
      } finally {
        this.fs.closeSync(fd);
      }
    } catch (error) {
      if (error.code === "ENOENT" && (imm === "read_file" || imm === "read_file_bytes")) return err("missing");
      if (error.code === "EACCES" || error.code === "EPERM") return err("denied");
      return err("io error");
    }
    if (imm === "read_file_bytes") return ok(bytes(fileBytes));
    try { return ok(utf8Decoder.decode(fileBytes)); }
    catch (error) {
      if (!(error instanceof TypeError)) throw error;
      return err("invalid UTF-8");
    }
  }

  *instruction(f, { op, imm, at, ty }, args) {
    const [a, b, c] = args;
    const call = (name, vs) => this.call(f.task, f.budget, f.depth + 1, at, name, vs);
    switch (op) {
      case "Literal": return literal(imm);
      case "Const_get":
        if (!f.budget && !this.constants.has(imm)) diagnostic("E_RUNTIME", "missing constant " + imm, "read", at);
        return yield* this.constant(at, imm, call);
      case "Unary":
        if (imm === "!") return !a;
        if (imm === "~") return ~a;
        if (imm === "-") return typeof a === "number" ? -a : intResult(at, null, -a);
        return invalid(imm);
      case "Binary":
        if (imm === "==" || imm === "!=") return (yield* equal(call, false, a, b)) === (imm === "==");
        return binary(at, imm, a, b);
      case "Io_op": return this.execIoOp(f.budget, at, imm, args);
      case "Async_io_op": {
        if (f.budget) diagnostic("E_CTFE", "async IO operation net." + imm + " is not allowed in constant evaluation", "net", at);
        return yield* this.asyncIoOp(imm, args);
      }
      case "Int_op": return numberMember(at, imm, a, b);
      case "Simd_op": return simdOp(at, imm, args);
      case "String_op": case "Slice_op": return stringOp(at, imm, a, b, c);
      case "Tuple_make": return tuple(args);
      case "Tuple_get": return a.items[imm];
      case "Payload": return variantItem(a, imm);
      case "Construct": {
        const schema = this.schemas.get(imm);
        const vals = args.slice(0, schema.fields.length);
        return { k: schema.kind, owner: imm, schema, vals };
      }
      case "Field_get": return field(at, a, imm);
      case "Field_set":
        if (a.k === "class") a.vals[a.schema.indexMap.get(imm)] = b;
        else {
          const record = contents(a);
          const vals = record.vals.slice();
          vals[record.schema.indexMap.get(imm)] = b;
          a.value = { k: record.k, owner: record.owner, schema: record.schema, vals };
        }
        return unit;
      case "Copy": {
        const vals = a.vals.slice();
        const idxMap = a.schema.indexMap;
        for (let i = 0; i < imm.length; i++) vals[idxMap.get(imm[i])] = args[i + 1];
        return { k: a.k, owner: a.owner, schema: a.schema, vals };
      }
      case "Variant": return variant(imm[0], imm[1], args);
      case "Tag_is": return a.tag === imm;
      case "List_make": return list(args);
      case "Index": {
        const v = contents(a);
        if (b.k === "range") return slice(at, v, b, false);
        const i = index(at, length(v), b);
        return v.k === "list" ? v.items[i] : BigInt(v.data[i]);
      }
      case "Collection_new": return newCollection(ty);
      case "Collection_op": case "Builder_op": return yield* collectionMember(at, call, imm, args);
      case "Builder_new": {
        const target = ty.slice("Scoped_mut:".length);
        const value = a ?? (target === "Bytes" ? newByteBuilder() : newCollection(target));
        return { k: "builder", value };
      }
      case "Builder_freeze": {
        const value = contents(a);
        a.value = undefined;
        return value.k === "byte_builder" ? freezeByteBuilder(value) : value;
      }
      case "Slice_borrow": return slice(at, contents(a), b, true);
      case "Cell_new": return { k: "cell", value: a };
      case "Cell_get": return a.value;
      case "Cell_set": a.value = b; return unit;
      case "Closure_make": return closure(imm, args);
      case "Call_direct": return yield call(imm, args);
      case "Call_indirect": return yield call(a.name, a.captures.concat(args.slice(1)));
      case "Evidence_make": return { k: "evidence", name: imm, deps: args };
      case "Call_witness": {
        const name = a.name + "." + imm;
        if (this.functions.has(name)) return yield call(name, a.deps.concat(args.slice(1)));
        if (imm === "show") return scalarString(b);
        if (imm === "eq") return yield* equal(call, true, b, c);
        if (imm === "hash") {
          c.value = yield* hashValue(call, c.value, b);
          return unit;
        }
        return invalid(name);
      }
      case "Defer_push": f.guards.push({ cleanup: a }); return unit;
      case "Defer_run": {
        const cb = f.guards.pop().cleanup;
        yield this.call(f.task, f.budget, f.depth, at, cb.name, cb.captures);
        return unit;
      }
      case "Recover_enter": f.guards.push({ handler: imm }); return unit;
      case "Recover_exit": f.guards.pop(); return unit;
      case "Panic": throw new Panic(a, at);
      case "Trace": if (!f.budget) this.trace.push(a); return unit;
      case "Ref_eq": return a === b;
      case "Atomic_op": case "Mutex_op": case "Channel_op": case "Task_op":
        return yield* concurrency(at, call, op, imm, args);
      case "Async_spawn": {
        const child = this.scheduler.launch(f.task.scope, task => this.call(task, f.budget, 1, at, a.name, a.captures));
        f.task.scope.push(child);
        return child;
      }
      case "Async_await": yield yieldTurn; return a;
      case "Async_scope":
        return yield* scope(at, f.task, children => {
          const params = this.functions.get(a.name).params;
          return call(a.name, params.length === a.captures.length ? a.captures : a.captures.concat([{ k: "scope", children }]));
        });
      case "Par_map": return yield* this.execParMap(f, at, call, a, b);
      case "Par_reduce": return yield* this.execParReduce(f, at, call, a, b);
      default: return invalid(op);
    }
  }

  _mapNetError(error) {
    const code = error?.code;
    if (code === "EADDRINUSE") return "in use";
    if (code === "ECONNREFUSED") return "refused";
    if (code === "EPIPE" || code === "ECONNRESET" || code === "ERR_STREAM_WRITE_AFTER_END") return "broken pipe";
    if (code === "ETIMEDOUT") return "timeout";
    if (code === "EADDRNOTAVAIL" || code === "EINVAL") return "invalid address";
    return "io error";
  }

  _wrapStream(socket) {
    try { socket.setNoDelay(true); } catch (_) {}
    const st = {
      kind: "stream",
      socket,
      chunks: new Fifo(),
      chunkOff: 0,
      eof: false,
      error: null,
      closed: false,
      readWaiters: new Set(),
      localIp: socket.localAddress || "127.0.0.1",
      localPort: socket.localPort || 0,
      peerIp: socket.remoteAddress || "127.0.0.1",
      peerPort: socket.remotePort || 0,
    };
    const drain = () => {
      while (st.readWaiters.size > 0) {
        if (st.chunks.length === 0 && !st.eof && !st.closed && !st.error) break;
        const w = st.readWaiters.values().next().value;
        st.readWaiters.delete(w);
        if (st.chunks.length > 0) {
          w.wake(ok(bytes(this._takeStreamBytes(st, w.need))));
        } else if (st.error) {
          w.wake(err(this._mapNetError(st.error)));
        } else {
          w.wake(ok(bytes(emptyU8)));
        }
      }
    };
    socket.on("data", buf => {
      st.chunks.push(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
      drain();
    });
    socket.on("end", () => { st.eof = true; drain(); });
    socket.on("close", () => { st.eof = true; st.closed = true; drain(); });
    socket.on("error", e => { st.error = e; st.eof = true; drain(); });
    const h = this.nextNetHandle++;
    this.netHandles.set(h, st);
    return [h, st];
  }

  _takeStreamBytes(st, need) {
    const front = st.chunks.buf[st.chunks.head];
    const avail = front.length - st.chunkOff;
    if (avail <= need) {
      st.chunks.take();
      const out = st.chunkOff === 0 ? front : front.subarray(st.chunkOff);
      st.chunkOff = 0;
      return out;
    }
    const out = front.subarray(st.chunkOff, st.chunkOff + need);
    st.chunkOff += need;
    return out;
  }

  syncNetOp(imm, a, b) {
    if (!this.netMod || !this.allowAsyncIo || !this.allowNet) return err("unsupported");
    const entry = this.netHandles.get(a);
    if (!entry) return err("io error");
    if (imm === "net_close") {
      this.netHandles.delete(a);
      entry.closed = true;
      if (entry.kind === "listener") {
        try { entry.server.close(); } catch (_) {}
        for (const w of entry.waiters) w(err("io error"));
        entry.waiters.clear();
      } else {
        try { entry.socket.destroy(); } catch (_) {}
        for (const w of entry.readWaiters) w.wake(ok(bytes(emptyU8)));
        entry.readWaiters.clear();
      }
      return ok(unit);
    }
    if (imm === "net_shutdown_write") {
      if (entry.kind !== "stream" || entry.closed) return err("io error");
      try { entry.socket.end(); return ok(unit); }
      catch (e) { return err(this._mapNetError(e)); }
    }
    if (imm === "net_local_addr") {
      if (entry.kind === "listener") {
        const addr = entry.server.address();
        if (!addr || typeof addr === "string") return err("io error");
        return ok(tuple([addr.address, BigInt(addr.port)]));
      }
      const ip = entry.socket.localAddress || entry.localIp;
      const port = entry.socket.localPort || entry.localPort;
      return ok(tuple([ip, BigInt(port)]));
    }
    if (imm === "net_peer_addr") {
      if (entry.kind !== "stream") return err("io error");
      const ip = entry.socket.remoteAddress || entry.peerIp;
      const port = entry.socket.remotePort || entry.peerPort;
      return ok(tuple([ip, BigInt(port)]));
    }
    if (imm === "net_tcp_set_nodelay") {
      if (entry.kind !== "stream" || entry.closed) return err("io error");
      try { entry.socket.setNoDelay(Boolean(b)); return ok(unit); }
      catch (e) { return err(this._mapNetError(e)); }
    }
    return err("unsupported");
  }

  *asyncIoOp(imm, args) {
    const [a, b] = args;
    if (imm === "sleep_ms") {
      if (!this.allowAsyncIo || !this.allowNet) return err("unsupported");
      if (a < 0n) return err("invalid argument");
      const ms = Number(a);
      return yield parkIo(wake => {
        let entry;
        if (ms <= 0 && typeof setImmediate === "function") {
          const id = setImmediate(() => {
            this.activeTimers.delete(entry);
            wake(ok(unit));
          });
          entry = { id, isImm: true };
          this.activeTimers.add(entry);
          return () => { this.activeTimers.delete(entry); clearImmediate(id); };
        }
        const id = setTimeout(() => {
          this.activeTimers.delete(entry);
          wake(ok(unit));
        }, Math.min(ms, 2147483647));
        entry = { id, isImm: false };
        this.activeTimers.add(entry);
        return () => { this.activeTimers.delete(entry); clearTimeout(id); };
      });
    }
    if (!this.netMod || !this.allowAsyncIo || !this.allowNet) return err("unsupported");
    if (imm === "tcp_listen") {
      if (typeof a !== "string" || a === "" || a.includes("\0") || b < 0n || b > 65535n) {
        return err("invalid address");
      }
      const server = this.netMod.createServer({ allowHalfOpen: true, pauseOnConnect: false });
      const entry = { kind: "listener", server, queue: new Fifo(), waiters: new Set(), closed: false };
      server.on("connection", socket => {
        const [sh, st] = this._wrapStream(socket);
        const item = tuple([sh, st.peerIp, BigInt(st.peerPort)]);
        if (entry.waiters.size > 0) {
          const wake = entry.waiters.values().next().value;
          entry.waiters.delete(wake);
          if (wake(ok(item))) return;
        }
        entry.queue.push(item);
      });
      server.on("close", () => {
        entry.closed = true;
        for (const w of entry.waiters) w(err("io error"));
        entry.waiters.clear();
      });
      return yield parkIo(wake => {
        const onListen = () => {
          server.off("error", onErr);
          const h = this.nextNetHandle++;
          this.netHandles.set(h, entry);
          wake(ok(h));
        };
        const onErr = e => {
          server.off("listening", onListen);
          try { server.close(); } catch (_) {}
          wake(err(this._mapNetError(e)));
        };
        server.once("listening", onListen);
        server.once("error", onErr);
        try { server.listen({ host: a, port: Number(b), exclusive: true }); }
        catch (e) { onErr(e); }
        return () => {
          server.off("listening", onListen);
          server.off("error", onErr);
          try { server.close(); } catch (_) {}
        };
      });
    }
    if (imm === "tcp_accept") {
      const entry = this.netHandles.get(a);
      if (!entry || entry.kind !== "listener" || entry.closed) return err("io error");
      if (entry.queue.length > 0) return ok(entry.queue.take());
      return yield parkIo(wake => {
        entry.waiters.add(wake);
        return () => entry.waiters.delete(wake);
      });
    }
    if (imm === "tcp_connect") {
      if (typeof a !== "string" || a === "" || a.includes("\0") || b < 1n || b > 65535n) {
        return err("invalid address");
      }
      return yield parkIo(wake => {
        let socket;
        try {
          socket = this.netMod.createConnection({ host: a, port: Number(b), allowHalfOpen: true });
        } catch (e) {
          wake(err(this._mapNetError(e)));
          return () => {};
        }
        const onConnect = () => {
          socket.off("error", onErr);
          const [sh] = this._wrapStream(socket);
          wake(ok(sh));
        };
        const onErr = e => {
          socket.off("connect", onConnect);
          try { socket.destroy(); } catch (_) {}
          wake(err(this._mapNetError(e)));
        };
        socket.once("connect", onConnect);
        socket.once("error", onErr);
        return () => {
          socket.off("connect", onConnect);
          socket.off("error", onErr);
          try { socket.destroy(); } catch (_) {}
        };
      });
    }
    if (imm === "tcp_read") {
      const st = this.netHandles.get(a);
      if (!st || st.kind !== "stream") return err("io error");
      if (b <= 0n) return ok(bytes(emptyU8));
      const need = Math.min(Number(b), 4 * 1024 * 1024);
      if (st.chunks.length > 0) return ok(bytes(this._takeStreamBytes(st, need)));
      if (st.error) return err(this._mapNetError(st.error));
      if (st.eof || st.closed) return ok(bytes(emptyU8));
      return yield parkIo(wake => {
        const waiter = { wake, need };
        st.readWaiters.add(waiter);
        return () => st.readWaiters.delete(waiter);
      });
    }
    if (imm === "tcp_write") {
      const st = this.netHandles.get(a);
      if (!st || st.kind !== "stream" || st.closed || st.socket.destroyed) return err("broken pipe");
      const raw = b.data;
      if (raw.length === 0) return ok(0n);
      let wroteOk;
      try { wroteOk = st.socket.write(raw); }
      catch (e) { return err(this._mapNetError(e)); }
      if (wroteOk) return ok(BigInt(raw.length));
      return yield parkIo(wake => {
        const onDrain = () => { cleanup(); wake(ok(BigInt(raw.length))); };
        const onErr = e => { cleanup(); wake(err(this._mapNetError(e))); };
        const onClose = () => { cleanup(); wake(err("broken pipe")); };
        const cleanup = () => {
          st.socket.off("drain", onDrain);
          st.socket.off("error", onErr);
          st.socket.off("close", onClose);
        };
        st.socket.once("drain", onDrain);
        st.socket.once("error", onErr);
        st.socket.once("close", onClose);
        return cleanup;
      });
    }
    return err("unsupported");
  }

  *execParMap(f, at, call, recv, cb) {
    const v = contents(recv);
    const items = v.items;
    const len = items.length;
    if (len === 0) return list([]);
    if (!f.budget) {
      const callee = this.functions.get(cb.name);
      // Multi-core worker_threads fast path for pure Int -> Int Layer B kernels!
      if (this.allowAsyncIo && this.parWorkers && this.parWorkers.length > 0 && len >= 16 &&
          cb.captures.length === 0 && callee && callee.fastExec &&
          !callee.fastExec.mutates && callee.fastExec.ret === "J" &&
          callee.fastExec.params.length === 1 && callee.fastExec.params[0].k === 0 &&
          typeof items[0] === "bigint") {
        let allBig = true;
        for (let i = 1; i < len; i++) {
          if (typeof items[i] !== "bigint") { allBig = false; break; }
        }
        if (allBig) {
          const byteLen = len * 8;
          if (!this.parInSab || this.parInSab.byteLength < byteLen) {
            this.parInSab = new SharedArrayBuffer(Math.max(byteLen, 65536));
            this.parOutSab = new SharedArrayBuffer(Math.max(byteLen, 65536));
          }
          const inI64 = new BigInt64Array(this.parInSab, 0, len);
          const outI64 = new BigInt64Array(this.parOutSab, 0, len);
          for (let i = 0; i < len; i++) inI64[i] = items[i];
          const workers = this.parWorkers;
          const nW = Math.min(workers.length, len);
          const chunk = Math.ceil(len / nW);
          const jobId = this.parJobId++;
          const tableIdx = callee.fastExec.tableIdx;
          const deopted = yield parkIo(wake => {
            let pending = 0;
            let anyDeopt = false;
            let settled = false;
            const handlers = [];
            const cleanup = () => {
              this.parActiveJobs.delete(failJob);
              for (const [w, onMsg] of handlers) w.off("message", onMsg);
            };
            const finish = val => {
              if (settled) return;
              settled = true;
              cleanup();
              wake(val);
            };
            const failJob = () => finish(true);
            this.parActiveJobs.add(failJob);
            for (let wi = 0; wi < nW; wi++) {
              const start = wi * chunk;
              const end = Math.min(len, start + chunk);
              if (start >= end) continue;
              pending++;
              const w = workers[wi];
              const onMsg = msg => {
                if (!msg || msg.id !== jobId) return;
                w.off("message", onMsg);
                if (msg.deopt || msg.error) anyDeopt = true;
                if (--pending === 0) finish(anyDeopt);
              };
              handlers.push([w, onMsg]);
              w.on("message", onMsg);
              try {
                w.postMessage({ id: jobId, mode: "map_i64", tableIdx, inSab: this.parInSab, outSab: this.parOutSab, start, end });
              } catch (err) {
                this._onParWorkerFail(w, err);
                return cleanup;
              }
            }
            if (pending === 0) finish(false);
            return cleanup;
          });
          if (!deopted) {
            const out = new Array(len);
            for (let i = 0; i < len; i++) out[i] = outI64[i];
            return list(out);
          }
        }
      }
      // Fast synchronous sequential path when callback cannot suspend (zero generator yields!).
      if (callee && !callee.canSuspend) {
        const caps = cb.captures;
        const capLen = caps.length;
        const callArgs = new Array(capLen + 1);
        for (let i = 0; i < capLen; i++) callArgs[i] = caps[i];
        const out = new Array(len);
        const fe = callee.fastExec;
        const useFast = fe && this.maxDepth > 260 && (f.depth + 1) < 256;
        for (let i = 0; i < len; i++) {
          const before = recv.version;
          callArgs[capLen] = items[i];
          let val;
          if (useFast) {
            val = this.tryCallFast(fe, callArgs, f.depth + 1);
            if (val === FAST_DEOPT_SENTINEL) val = this.callSync(f.task, null, f.depth + 1, at, callee, callArgs, capLen + 1);
          } else {
            val = this.callSync(f.task, null, f.depth + 1, at, callee, callArgs, capLen + 1);
          }
          if (recv.version !== before) throw new Panic("collection modified during iteration", at);
          out[i] = val;
        }
        return list(out);
      }
    }
    return yield* collectionMember(at, call, "map", [recv, cb]);
  }

  *execParReduce(f, at, call, recv, cb) {
    const items = recv.items;
    const len = items.length;
    if (len === 0) return none;
    if (len === 1) return some(items[0]);
    if (!f.budget) {
      const callee = this.functions.get(cb.name);
      if (callee && !callee.canSuspend) {
        const caps = cb.captures;
        const capLen = caps.length;
        const callArgs = new Array(capLen + 2);
        for (let i = 0; i < capLen; i++) callArgs[i] = caps[i];
        const redSync = (start, count) => {
          if (count === 1) return items[start];
          const half = count >> 1;
          const left = redSync(start, half);
          const right = redSync(start + half, count - half);
          callArgs[capLen] = left;
          callArgs[capLen + 1] = right;
          return this.callSync(f.task, null, f.depth + 1, at, callee, callArgs, capLen + 2);
        };
        return some(redSync(0, len));
      }
    }
    return some(yield* reduce(call, items, cb, 0, len));
  }

  initConsts() {
    for (const name of this.initializers.keys()) {
      if (this.constants.has(name)) continue;
      const budget = { steps: 10000 };
      try {
        this.scheduler.run(task => this.constant(noSpan, name, (fn, vs) => this.call(task, budget, 1, noSpan, fn, vs)));
      } catch (e) {
        if (!(e instanceof Panic)) throw e;
        diagnostic("E_CTFE", "constant " + name + " panicked: " + e.message, "panic", e.at);
      }
    }
  }

  run(entry, userArgs = []) {
    this.finalizeReachability([entry]);
    this.initConsts();
    const fn = this.functions.get(entry);
    const initArgs =
      fn && fn.accepts_cli_args === true && fn.params.length === 1
        ? [list(Array.from(userArgs, String))]
        : [];
    return this.scheduler.run(task => scope(noSpan, task, () => this.call(task, null, 1, noSpan, entry, initArgs)));
  }

  async runAsync(entry, userArgs = []) {
    this.finalizeReachability([entry]);
    this.initConsts();
    this.allowAsyncIo = true;
    const fn = this.functions.get(entry);
    const initArgs =
      fn && fn.accepts_cli_args === true && fn.params.length === 1
        ? [list(Array.from(userArgs, String))]
        : [];
    return await this.scheduler.runAsync(task => scope(noSpan, task, () => this.call(task, null, 1, noSpan, entry, initArgs)));
  }
}

export class KeelPanicError extends Error {
  constructor(message, at = noSpan, suppressed = [], code = "E_PANIC") {
    super(message);
    this.name = "KeelPanicError";
    this.code = code;
    this.at = at;
    this.suppressed = suppressed;
  }
}

function marshalJsToKeel(ty, val, fnName, idx) {
  switch (ty) {
    case "bool":
      if (typeof val !== "boolean") {
        throw new TypeError(`${fnName}: arg ${idx} expected boolean`);
      }
      return val;
    case "int":
      if (typeof val !== "bigint") {
        throw new TypeError(`${fnName}: arg ${idx} expected bigint (Int64)`);
      }
      if (val < I64_MIN || val > I64_MAX) {
        throw new RangeError(`${fnName}: arg ${idx} out of signed 64-bit integer range`);
      }
      return val;
    case "float":
      if (typeof val !== "number") {
        throw new TypeError(`${fnName}: arg ${idx} expected number (Float64)`);
      }
      return val;
    case "rune":
      if (
        typeof val !== "number" ||
        !Number.isInteger(val) ||
        val < 0 ||
        val > 0x10ffff ||
        (val >= 0xd800 && val <= 0xdfff)
      ) {
        throw new RangeError(`${fnName}: arg ${idx} expected valid Unicode scalar codepoint`);
      }
      return makeRune(val);
    case "string":
      if (typeof val !== "string") {
        throw new TypeError(`${fnName}: arg ${idx} expected string`);
      }
      if (!isWellFormedUtf16(val)) {
        throw new RangeError(`${fnName}: arg ${idx} contains unpaired UTF-16 surrogate`);
      }
      return val;
    case "bytes":
      if (!(val instanceof Uint8Array)) {
        throw new TypeError(`${fnName}: arg ${idx} expected Uint8Array`);
      }
      return bytes(new Uint8Array(val));
    default:
      throw new TypeError(`${fnName}: unsupported ABI parameter type ${ty}`);
  }
}

function marshalKeelScalarToJs(ty, val, fnName) {
  switch (ty) {
    case "unit":
      if (!val || val.k !== "unit") throw new TypeError(`${fnName}: expected Unit return`);
      return undefined;
    case "bool":
      if (typeof val !== "boolean") throw new TypeError(`${fnName}: expected Bool return`);
      return val;
    case "int":
      if (typeof val !== "bigint") throw new TypeError(`${fnName}: expected Int return`);
      return val;
    case "float":
      if (typeof val !== "number") throw new TypeError(`${fnName}: expected Float return`);
      return val;
    case "rune":
      if (!val || val.k !== "rune") throw new TypeError(`${fnName}: expected Rune return`);
      return val.value;
    case "string":
      if (typeof val !== "string") throw new TypeError(`${fnName}: expected String return`);
      return val;
    case "bytes":
      if (!val || val.k !== "bytes") throw new TypeError(`${fnName}: expected Bytes return`);
      return new Uint8Array(val.data);
    default:
      throw new TypeError(`${fnName}: unsupported ABI return type ${ty}`);
  }
}

function marshalKeelRetToJs(retSpec, val, fnName) {
  if (retSpec && typeof retSpec === "object" && retSpec.kind === "result_str") {
    if (!val || val.k !== "variant" || (val.tag !== "Ok" && val.tag !== "Err") || val.len < 1) {
      throw new TypeError(`${fnName}: expected Result[T, String] return`);
    }
    if (val.tag === "Ok") {
      return { ok: true, value: marshalKeelScalarToJs(retSpec.ok, val.a0, fnName) };
    }
    const errVal = val.a0;
    if (typeof errVal !== "string") {
      throw new TypeError(`${fnName}: expected String payload in Result.Err`);
    }
    return { ok: false, error: errVal };
  }
  return marshalKeelScalarToJs(retSpec, val, fnName);
}

const RESERVED_INSTANCE_PROPS = new Set([
  "then", "catch", "finally", "dispose", "lastTrace", "lastOutput",
  "constructor", "__proto__", "prototype", "toString", "valueOf",
]);

export async function createKeelInstance(wasmBytes, manifest, options = {}) {
  if (!Array.isArray(manifest) || manifest.length === 0) {
    throw new TypeError("createKeelInstance requires a non-empty export manifest");
  }
  const rt = new Runtime(options);
  await rt.load(wasmBytes instanceof Uint8Array ? wasmBytes : new Uint8Array(wasmBytes));
  const manifestIrNames = manifest.filter(s => s && typeof s.irName === "string").map(s => s.irName);
  rt.finalizeReachability(manifestIrNames);
  try {
    rt.initConsts();
  } catch (e) {
    if (e instanceof Panic || e?.code === "E_CTFE" || e?.code === "E_RUNTIME") {
      throw new KeelPanicError(e.message, e.at ?? noSpan, e.suppressed ?? [], e.code ?? "E_CTFE");
    }
    throw e;
  } finally {
    rt.scheduler.ready = new Fifo();
    rt.frames.length = 0;
    rt.frameCount = 0;
    rt.nextId = 1;
  }

  let disposed = false;
  let lastTrace = [];
  let lastOutput = [];

  const VALID_SCALARS = new Set(["bool", "int", "float", "rune", "string", "bytes"]);
  const VALID_RETS = new Set(["unit", "bool", "int", "float", "rune", "string", "bytes"]);
  const snapshots = [];
  const seenNames = new Set();
  for (const spec of manifest) {
    if (!spec || typeof spec.name !== "string" || typeof spec.irName !== "string" || !Array.isArray(spec.params)) {
      throw new TypeError("invalid export manifest entry");
    }
    const exportName = spec.name;
    const irName = spec.irName;
    if (RESERVED_INSTANCE_PROPS.has(exportName)) {
      throw new TypeError(`export name '${exportName}' collides with reserved JS/ESM property`);
    }
    if (seenNames.has(exportName)) {
      throw new TypeError(`duplicate export name '${exportName}' in manifest`);
    }
    seenNames.add(exportName);
    if (!rt.functions.has(irName)) {
      throw new Error(`exported function '${exportName}' (${irName}) not found in WASM module`);
    }
    const paramTypes = spec.params.map(p => {
      if (typeof p !== "string" || !VALID_SCALARS.has(p)) {
        throw new TypeError(`invalid parameter type '${p}' in export '${exportName}'`);
      }
      return p;
    });
    let retSpec;
    if (typeof spec.ret === "string" && VALID_RETS.has(spec.ret)) {
      retSpec = spec.ret;
    } else if (
      spec.ret && typeof spec.ret === "object" &&
      spec.ret.kind === "result_str" &&
      typeof spec.ret.ok === "string" && VALID_RETS.has(spec.ret.ok)
    ) {
      retSpec = Object.freeze({ kind: "result_str", ok: spec.ret.ok });
    } else {
      throw new TypeError(`invalid return descriptor in export '${exportName}'`);
    }
    snapshots.push({ exportName, irName, paramTypes: Object.freeze(paramTypes), retSpec });
  }

  const api = Object.create(null);
  for (const { exportName, irName, paramTypes, retSpec } of snapshots) {
    const expectedArity = paramTypes.length;
    api[exportName] = (...jsArgs) => {
      if (disposed) throw new Error("Keel instance disposed");
      if (jsArgs.length !== expectedArity) {
        throw new TypeError(`${exportName}: expected ${expectedArity} argument(s), got ${jsArgs.length}`);
      }
      const keelArgs = new Array(expectedArity);
      for (let i = 0; i < expectedArity; i++) {
        keelArgs[i] = marshalJsToKeel(paramTypes[i], jsArgs[i], exportName, i);
      }
      rt.trace = [];
      rt.output = [];
      rt.outputBytes = 0;
      try {
        const raw = rt.scheduler.run(task =>
          scope(noSpan, task, () => rt.call(task, null, 1, noSpan, irName, keelArgs))
        );
        lastTrace = rt.trace.slice();
        lastOutput = rt.output.slice();
        return marshalKeelRetToJs(retSpec, raw, exportName);
      } catch (e) {
        lastTrace = rt.trace.slice();
        lastOutput = rt.output.slice();
        if (e instanceof Panic || e?.code === "E_CTFE" || e?.code === "E_RUNTIME") {
          throw new KeelPanicError(e.message, e.at ?? noSpan, e.suppressed ?? [], e.code ?? "E_PANIC");
        }
        throw e;
      } finally {
        rt.scheduler.ready = new Fifo();
        rt.frames.length = 0;
        rt.nextId = 1;
      }
    };
  }
  api.lastTrace = () => lastTrace.slice();
  api.lastOutput = () => lastOutput.slice();
  api.dispose = () => {
    disposed = true;
    rt.closeResources().catch(() => {});
    rt.frames.length = 0;
    rt.scheduler.ready = new Fifo();
  };
  return Object.freeze(api);
}

export async function runKeelWasm(wasmBytes, options = {}) {
  const rt = new Runtime(options);
  await rt.load(wasmBytes instanceof Uint8Array ? wasmBytes : new Uint8Array(wasmBytes));
  let result;
  try {
    const entry = options.entry ?? rt.defaultEntry ?? "main";
    const args = Array.isArray(options.args) ? options.args : [];
    result = { status: "ok", value: show(await rt.runAsync(entry, args)) };
  } catch (e) {
    if (!(e instanceof Panic) && e.code !== "E_CTFE" && e.code !== "E_RUNTIME") throw e;
    const suppressed = e.suppressed ?? [];
    result = { status: "panic", failure: {
      primary: e.message, at: e.at, suppressed,
    } };
  } finally {
    await rt.closeResources();
  }
  return { ...result, trace: rt.trace, output: rt.output, dbg: [] };
}

// Node.js worker_threads kernel runner + CLI runner (browser-safe via dynamic imports, zero eval)
if (typeof process !== "undefined" && process.versions?.node) {
  const wt = await import("node:worker_threads").catch(() => null);
  if (wt && !wt.isMainThread && wt.workerData?.keelWasmWorker) {
    const dummyRt = { pc: () => 0, op: () => 0, truth: () => 0, tag: () => 0, edge: () => {}, finish: () => {}, tick: () => {} };
    const inst = await WebAssembly.instantiate(wt.workerData.wasmModule, { keel_rt: dummyRt });
    const mem = inst.exports.memory;
    const table = inst.exports.__keel_table;
    const base = (mem.buffer.byteLength + 7) & ~7;
    try { mem.grow(64); } catch (_) {}
    const end = mem.buffer.byteLength;
    const scratchI32 = new Int32Array(mem.buffer, 0, 8);
    wt.parentPort.on("message", msg => {
      if (!msg || msg.mode !== "map_i64") return;
      try {
        const ffn = table.get(msg.tableIdx);
        if (typeof ffn !== "function") {
          wt.parentPort.postMessage({ id: msg.id, deopt: true, error: "invalid fast table entry" });
          return;
        }
        const inI64 = new BigInt64Array(msg.inSab);
        const outI64 = new BigInt64Array(msg.outSab);
        scratchI32[7] = 0;
        let deopt = false;
        for (let i = msg.start; i < msg.end; i++) {
          const r = ffn(inI64[i], 1, base, end);
          if (scratchI32[7] !== 0) {
            scratchI32[7] = 0;
            deopt = true;
            break;
          }
          outI64[i] = r;
        }
        wt.parentPort.postMessage({ id: msg.id, deopt });
      } catch (err) {
        scratchI32[7] = 0;
        wt.parentPort.postMessage({ id: msg.id, deopt: true, error: String(err?.message || err) });
      }
    });
    wt.parentPort.postMessage({ ready: true });
  } else if (process.argv[1]) {
    const isMain = import.meta.main ?? await (async () => {
      const { fileURLToPath } = await import("node:url");
      const { realpathSync } = await import("node:fs");
      try {
        return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
      } catch {
        return false;
      }
    })();
    if (isMain) {
      const { readFile } = await import("node:fs/promises");
      const file = process.argv[2];
      if (!file) {
        console.error("usage: node runtime/keel_wasm_host.mjs <path.wasm>");
        process.exitCode = 2;
      } else {
        const bytes = await readFile(file);
        const opts = { liveStdin: true, allowNet: true };
        if (process.env.KEEL_WASM_ENTRY) opts.entry = process.env.KEEL_WASM_ENTRY;
        if (process.env.KEEL_WASM_ARGS_JSON) opts.args = JSON.parse(process.env.KEEL_WASM_ARGS_JSON);
        const res = await runKeelWasm(new Uint8Array(bytes), opts);
        process.stdout.write(JSON.stringify(res) + "\n");
      }
    }
  }
}
