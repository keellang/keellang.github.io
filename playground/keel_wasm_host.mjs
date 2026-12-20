// Keel v0.3 WebAssembly host. Wasm owns control flow within a frame.
// Values, suspended calls, lexical guards and task queues live in this module.
const CONTINUE = -1, DONE = 0, SUSPENDED = 1, PANICKED = 2;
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

function floatBits64(f) {
  const buf = new ArrayBuffer(8);
  const dv = new DataView(buf);
  dv.setFloat64(0, f, true);
  return dv.getBigInt64(0, true);
}

function bits64ToFloat(bits) {
  const buf = new ArrayBuffer(8);
  const dv = new DataView(buf);
  dv.setBigInt64(0, bits, true);
  return dv.getFloat64(0, true);
}

// Scalars use their JS primitive except for Rune, whose numeric payload
// must stay distinguishable from Float in polymorphic code.
const unit = Object.freeze({ k: "unit" });
const list = items => ({ k: "list", items });
const tuple = items => ({ k: "tuple", items });
const variant = (owner, tag, items) => ({ k: "variant", owner, tag, items });
const none = variant("Option", "None", []);
const some = value => variant("Option", "Some", [value]);
const ok = value => variant("Result", "Ok", [value]);
const err = value => variant("Result", "Err", [value]);
const closure = (name, captures = []) => ({ k: "closure", name, captures });
const bytes = data => ({ k: "bytes", data });
const quote = s => ocamlEscapeBytes(utf8Encoder.encode(s));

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
    case "variant": return "." + v.tag + (v.items.length ? "(" + items(v.items) + ")" : "");
    case "record": return "{" + [...v.fields].map(([n, x]) => n + " = " + show(x)).join(", ") + "}";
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
    case "rune": return { k: "rune", value };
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
  return typeof value === "number" ? ocamlFloatString(value) : String(value);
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

// Hash buckets use portable Keel hashes. Entries also belong to an
// insertion-ordered set, so replacement leaves the original key in place.
const table = k => ({ k, ordered: new Set(), buckets: new Map() });

function addEntry(t, hash, key, item) {
  const entry = { hash, key, item };
  if (!t.buckets.has(hash)) t.buckets.set(hash, []);
  t.buckets.get(hash).unshift(entry);
  t.ordered.add(entry);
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
    case "tuple": case "list":
      h = fnvInt64(fnvByte(h, v.k === "tuple" ? 0x18 : 0x14), BigInt(v.items.length));
      for (const x of v.items) h = yield* hashValue(call, h, x);
      return h;
    case "variant":
      if (v.owner === "Option") {
        if (v.tag === "None") return fnvByte(h, 0x10);
        return yield* hashValue(call, fnvByte(h, 0x11), v.items[0]);
      }
      if (v.owner === "Result") {
        return yield* hashValue(call, fnvByte(h, v.tag === "Ok" ? 0x12 : 0x13), v.items[0]);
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
        sum += v.k === "set" ? e.hash : yield* hashValue(call, fnvInt64(FNV_OFFSET, e.hash), e.item);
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

function* equal(call, key, a, b) {
  if (typeof a !== "object" || typeof b !== "object") return a === b;
  if (a.k !== b.k) return false;
  switch (a.k) {
    case "unit": return true;
    case "rune": return a.value === b.value;
    case "bytes": return bytesEqual(a.data, b.data);
    case "range": return a.start === b.start && a.stop === b.stop && a.inclusive === b.inclusive;
    case "failure":
      return a.message === b.message && a.suppressed.length === b.suppressed.length &&
        a.suppressed.every(([message], i) => message === b.suppressed[i][0]);
    case "record": case "variant":
      if (a.owner !== b.owner) return false;
      if (key && a.owner !== "Option" && a.owner !== "Result") return yield call(a.owner + ".eq", [a, b]);
      if (a.k === "record") {
        for (const [n, x] of a.fields) if (!(yield* equal(call, key, x, b.fields.get(n)))) return false;
        return true;
      }
      if (a.tag !== b.tag) return false;
      // Variant payloads compare element by element, like tuples.
    case "list": case "tuple":
      if (a.items.length !== b.items.length) return false;
      for (let i = 0; i < a.items.length; ++i) {
        if (!(yield* equal(call, key, a.items[i], b.items[i]))) return false;
      }
      return true;
    case "map": case "set":
      if (a.ordered.size !== b.ordered.size) return false;
      for (const e of a.ordered) {
        const other = yield* findEntry(call, b, e.hash, e.key);
        if (!other || (a.k === "map" && !(yield* equal(call, key, e.item, other.item)))) return false;
      }
      return true;
    default: return false;
  }
}

function* tableMember(call, t, op, key, value) {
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

function field(at, recv, name) {
  const v = contents(recv);
  if (v.k === "record" || v.k === "class") return v.fields.get(name);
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
  return { k: borrow ? "slice" : "bytes", data: byteView(v).subarray(lo, hi) };
}

function appendBytes(builder, data) {
  const used = builder.used + data.length;
  if (used > builder.data.length) {
    const buffer = new Uint8Array(Math.max(used, 16, 2 * builder.data.length));
    buffer.set(builder.data);
    builder.data = buffer;
  }
  builder.data.set(data, builder.used);
  builder.used = used;
}

function asByte(at, n) {
  if (n < 0n || n > 255n) throw new Panic("byte out of range", at);
  return Number(n);
}

function stringOp(at, op, args) {
  const [recv, b, c] = args;
  const a = recv === undefined ? undefined : contents(recv);
  switch (op) {
    case "show": return scalarString(recv);
    case "empty": return bytes(new Uint8Array());
    case "from_string": case "bytes": return bytes(utf8Encoder.encode(a));
    case "byte_len": return BigInt(utf8Encoder.encode(a).length);
    case "concat": return a + b;
    case "rune_spans": {
      let stop = 0n;
      return list(Array.from(a, s => {
        const value = s.codePointAt(0);
        const start = stop;
        stop += value < 0x80 ? 1n : value < 0x800 ? 2n : value < 0x10000 ? 3n : 4n;
        return tuple([{ k: "rune", value }, start, stop]);
      }));
    }
    case "runes": return list(Array.from(a, s => ({ k: "rune", value: s.codePointAt(0) })));
    case "to_string":
      try { return ok(utf8Decoder.decode(a.data)); }
      catch (error) {
        if (!(error instanceof TypeError)) throw error;
        return err("invalid UTF-8");
      }
    case "len": return BigInt(length(a));
    case "byte_at": return BigInt(a.data[index(at, length(a), b)]);
    case "push_byte": appendBytes(a, Uint8Array.of(asByte(at, b))); break;
    case "set_byte": {
      const value = asByte(at, c);
      a.data[index(at, a.used, b)] = value;
      break;
    }
    case "push_string": appendBytes(a, utf8Encoder.encode(b)); break;
    case "push_slice": appendBytes(a, b.data); break;
    case "write_int": a.value = fnvInt64(fnvByte(a.value, 3), b); break;
    case "write_bytes": a.value = writeData(a.value, 0x42, b.data); break;
    default: return invalid(op);
  }
  return unit;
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
    case "snapshot": {
      if (v.k === "list") return list(v.items.slice());
      const copy = table(v.k);
      for (const e of v.ordered) addEntry(copy, e.hash, e.key, e.item);
      return copy;
    }
    default: return stringOp(at, op, args);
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

// Batch incoming entries in reverse order when the current batch is empty.
// Each queued message or action moves once, even under sustained traffic.
class Fifo {
  constructor() {
    this.incoming = [];
    this.outgoing = [];
  }

  get length() {
    return this.incoming.length + this.outgoing.length;
  }

  push(value) {
    this.incoming.push(value);
  }

  take() {
    if (!this.outgoing.length) {
      this.outgoing = this.incoming.reverse();
      this.incoming = [];
    }
    return this.outgoing.pop();
  }
}

// A yielded generator is a call on the current task. A yielded registration
// parks the whole task. Only a park gives another task a turn.
const park = register => ({ register });
const yieldTurn = park(wake => { wake(); });

class Scheduler {
  constructor() {
    this.ready = new Fifo();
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
      } else if (step.value.register) {
        this.suspend(task, step.value.register);
        return;
      } else {
        task.stack.push(step.value);
      }
    }
    this.finish(task, { value });
  }

  suspend(task, register) {
    let waiting = true, runnable = true;
    const wake = value => {
      if (!waiting) return false;
      waiting = false;
      this.ready.push(() => {
        if (!runnable) return;
        task.interrupt = null;
        this.drive(task, "next", value);
      });
      return true;
    };
    const unregister = register(wake);
    task.interrupt = reason => {
      if (waiting) unregister?.();
      waiting = runnable = false;
      task.interrupt = null;
      this.ready.push(() => this.drive(task, "throw", reason));
    };
    if (task.pending) {
      const reason = task.pending;
      task.pending = null;
      task.interrupt(reason);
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
      const action = this.ready.take();
      action();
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

class Runtime {
  constructor(options) {
    this.maxDepth = options.maxCallDepth ?? 4096;
    this.frames = new Map();
    this.nextId = 0;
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
  }

  closeFileLocks() {}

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
    const imports = {
      pc: id => frames.get(id).pc,
      op: (id, pc) => this.op(frames.get(id), pc),
      truth: (id, slot) => Number(frames.get(id).slots[slot]),
      tag(id, slot, i) {
        const f = frames.get(id);
        if (i < 0 || i >= f.fn.tags.length) invalid("tag index out of bounds");
        return Number(f.slots[slot].tag === f.fn.tags[i]);
      },
      edge(id, i) {
        const f = frames.get(id);
        if (i < 0 || i >= f.fn.edges.length) invalid("edge index out of bounds");
        const [dst, src] = f.fn.edges[i];
        if (dst.length !== src.length) invalid("edge arity mismatch");
        const values = src.map(slot => f.slots[slot]);
        dst.forEach((slot, j) => { f.slots[slot] = values[j]; });
      },
      finish(id, slot) {
        const f = frames.get(id);
        f.result = f.slots[slot];
      },
      tick: id => this.tick(frames.get(id)),
    };
    const { instance } = await WebAssembly.instantiate(bytes, { keel_rt: imports });
    const exports = instance.exports;
    if (!exports || !exports.memory || !exports.__keel_table ||
        typeof exports.__keel_meta_ptr !== "function" || typeof exports.__keel_meta_len !== "function") {
      throw new Error("invalid Keel WASM exports");
    }
    this.memory = exports.memory;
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
    if (typeof process !== "undefined" && process.versions?.node &&
        metadata.functions.some(fn => Array.isArray(fn?.sites) && fn.sites.some(site => site?.[0] === "Io_op"))) {
      this.fs = await import("node:fs").catch(() => null);
      this.childProcess = await import("node:child_process").catch(() => null);
      this.os = await import("node:os").catch(() => null);
      this.path = await import("node:path").catch(() => null);
    }
    const spans = metadata.spans.map(entry => {
      if (!Array.isArray(entry) || entry.length !== 5) throw new Error("invalid Keel WASM metadata");
      const [src, start, stop, line, col] = entry;
      if (!Number.isInteger(src) || src < 0 || src >= metadata.sources.length) {
        throw new Error("Keel WASM metadata span source index out of bounds");
      }
      return { source: metadata.sources[src], start, stop, line, col };
    });
    const tableLen = exports.__keel_table.length;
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
        return { op, imm, ty, dst, args, at: spans[at], next: pc + 1 };
      });
      return [fn.name, { ...fn, sites, step }];
    }));
    this.schemas = new Map(metadata.schemas.map(entry => {
      if (!Array.isArray(entry) || entry.length !== 3) throw new Error("invalid Keel WASM metadata");
      const [name, kind, fields] = entry;
      if (typeof name !== "string" || (kind !== "record" && kind !== "class" && kind !== "enum") || !Array.isArray(fields)) {
        throw new Error("invalid Keel WASM metadata");
      }
      return [name, { kind, fields }];
    }));
    this.initializers = new Map(metadata.consts);
  }

  tick(frame) {
    const budget = frame.budget;
    if (budget && budget.steps-- === 0) {
      diagnostic("E_CTFE", "constant evaluation step budget exceeded", "initializer", frame.at);
    }
  }

  op(frame, pc) {
    if (pc < 0 || pc >= frame.fn.sites.length) invalid("op pc out of bounds");
    const site = frame.fn.sites[pc];
    if (!site) invalid("op at terminator");
    frame.pc = site.next;
    frame.at = site.at;
    this.tick(frame);
    const scratch = new DataView(this.memory.buffer, 0, 32);
    const args = site.args.map((slot, i) => frame.slots[i < 8 ? scratch.getInt32(4 * i, true) : slot]);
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
    const id = this.nextId++;
    const f = { fn, task, budget, depth, at, slots: [], pc: fn.entry, guards: [], pending: null, failure: null };
    fn.params.forEach((slot, i) => { f.slots[slot] = args[i]; });
    this.frames.set(id, f);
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
      this.frames.delete(id);
      if (this.frames.size === 0) this.nextId = 1;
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
      case "Io_op": {
        if (f.budget) diagnostic("E_CTFE", "IO operation io." + imm + " is not allowed in constant evaluation", "io", at);
        if (imm === "net_close" || imm === "net_shutdown_write" || imm === "net_local_addr" ||
            imm === "net_peer_addr" || imm === "net_tcp_set_nodelay") {
          return err("unsupported");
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
          // JavaScript runtimes lack a native cross-process OS flock/LockFileEx
          // primitive; fail closed rather than entering the callback unlocked.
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
                const v = opt.items[0];
                if (v.includes("\0")) return err("io error");
                variables.set(envKey(k), [k, v]);
              }
            }
            if (args[4].tag === "Some") {
              cwd = args[4].items[0];
              if (cwd === "" || cwd.includes("\0")) return err("io error");
              try { cwd = realpath(cwd); }
              catch (error) { return err(mapOsError(error)); }
            }
            if (args[5] > 0n) timeout = Math.min(Number(args[5]), Number.MAX_SAFE_INTEGER);
            // Windows otherwise searches the parent's PATH when the child
            // unsets it. Resolve relative entries against the child's cwd.
            const windows = process.platform === "win32";
            if (!a.includes("/") && !(windows && a.includes("\\"))) {
              if (!this.path) return err("io error");
              const path = variables.get("PATH")?.[1] ?? (windows ? "" : "/bin:/usr/bin");
              const name = windows && !this.path.extname(a) ? a + ".exe" : a;
              let failure = "missing";
              program = undefined;
              for (const dir of path.split(this.path.delimiter)) {
                // Let the OS resolve ".." after any symlink in the path.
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
            // POSIX uses a detached process group (-pid); Windows uses taskkill /T
            // against the live child tree (pure Node lacks native Win32 Job Objects,
            // so detached Windows grandchildren whose direct parent already exited
            // cannot be tracked; native C and OCaml hosts use Job Objects directly).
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
          // spawnSync counts stdout and stderr together. Allow both to
          // reach the limit, then enforce each stream's cap independently.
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
          // An early exit may close stdin before the last write completes.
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
            this.fs.writeFileSync(a, imm === "write_file" ? utf8Encoder.encode(b) : b.data);
            return ok(unit);
          }
          if (imm !== "read_file" && imm !== "read_file_bytes") return invalid(imm);
          fileBytes = this.fs.readFileSync(a);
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
      case "Async_io_op": {
        if (f.budget) diagnostic("E_CTFE", "async IO operation net." + imm + " is not allowed in constant evaluation", "net", at);
        return err("unsupported");
      }
      case "Int_op": return numberMember(at, imm, a, b);
      case "String_op": case "Slice_op": return stringOp(at, imm, args);
      case "Tuple_make": return tuple(args);
      case "Tuple_get": case "Payload": return a.items[imm];
      case "Construct": {
        const schema = this.schemas.get(imm);
        return { k: schema.kind, owner: imm, fields: new Map(schema.fields.map((n, i) => [n, args[i]])) };
      }
      case "Field_get": return field(at, a, imm);
      case "Field_set":
        if (a.k === "class") a.fields.set(imm, b);
        else {
          const record = contents(a);
          a.value = { ...record, fields: new Map(record.fields).set(imm, b) };
        }
        return unit;
      case "Copy": {
        const fields = new Map(a.fields);
        imm.forEach((key, i) => fields.set(key, args[i + 1]));
        return { ...a, fields };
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
        const value = a ?? (target === "Bytes" ? { k: "byte_builder", data: new Uint8Array(), used: 0 } : newCollection(target));
        return { k: "builder", value };
      }
      case "Builder_freeze": {
        const value = contents(a);
        a.value = undefined;
        return value.k === "byte_builder" ? bytes(byteView(value)) : value;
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
      case "Par_map": return yield* collectionMember(at, call, "map", args);
      case "Par_reduce": return a.items.length ? some(yield* reduce(call, a.items, b, 0, a.items.length)) : none;
      default: return invalid(op);
    }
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
    this.initConsts();
    const fn = this.functions.get(entry);
    const initArgs =
      fn && fn.accepts_cli_args === true && fn.params.length === 1
        ? [list(Array.from(userArgs, String))]
        : [];
    return this.scheduler.run(task => scope(noSpan, task, () => this.call(task, null, 1, noSpan, entry, initArgs)));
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
      return { k: "rune", value: val };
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
    if (!val || val.k !== "variant" || (val.tag !== "Ok" && val.tag !== "Err") || val.items.length < 1) {
      throw new TypeError(`${fnName}: expected Result[T, String] return`);
    }
    if (val.tag === "Ok") {
      return { ok: true, value: marshalKeelScalarToJs(retSpec.ok, val.items[0], fnName) };
    }
    const errVal = val.items[0];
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
  try {
    rt.initConsts();
  } catch (e) {
    if (e instanceof Panic || e?.code === "E_CTFE" || e?.code === "E_RUNTIME") {
      throw new KeelPanicError(e.message, e.at ?? noSpan, e.suppressed ?? [], e.code ?? "E_CTFE");
    }
    throw e;
  } finally {
    rt.scheduler.ready = new Fifo();
    rt.frames.clear();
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
        rt.frames.clear();
        rt.nextId = 1;
      }
    };
  }
  api.lastTrace = () => lastTrace.slice();
  api.lastOutput = () => lastOutput.slice();
  api.dispose = () => {
    disposed = true;
    rt.closeFileLocks();
    rt.frames.clear();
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
    result = { status: "ok", value: show(rt.run(entry, args)) };
  } catch (e) {
    if (!(e instanceof Panic) && e.code !== "E_CTFE" && e.code !== "E_RUNTIME") throw e;
    const suppressed = e.suppressed ?? [];
    result = { status: "panic", failure: {
      primary: e.message, at: e.at, suppressed,
    } };
  } finally {
    rt.closeFileLocks();
  }
  return { ...result, trace: rt.trace, output: rt.output, dbg: [] };
}

// Node.js CLI runner (browser-safe via dynamic imports)
if (typeof process !== "undefined" && process.versions?.node && process.argv[1]) {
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
      const opts = { liveStdin: true };
      if (process.env.KEEL_WASM_ENTRY) opts.entry = process.env.KEEL_WASM_ENTRY;
      if (process.env.KEEL_WASM_ARGS_JSON) opts.args = JSON.parse(process.env.KEEL_WASM_ARGS_JSON);
      const res = await runKeelWasm(new Uint8Array(bytes), opts);
      process.stdout.write(JSON.stringify(res) + "\n");
    }
  }
}
