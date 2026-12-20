export const EXAMPLES = [
  {
    id: "v09_syntax_tour",
    title: "v0.9 Showcase · All Supported Syntax Tour",
    code: `// Keel v0.9 — Self-hosted, 5 orthogonal axes, zero-OCaml WASM + LLVM AOT.
// Run this file or inspect AST / Desugar / IR / LLVM / WAT / Tokens / Syntax tabs!
package tour version "0.9.0"

import extension MetricExt.*

pub opaque record Metric(name: String, value: Int): Show {
  pub fn show(self) -> String / {} = "\${self.name}=\${self.value}"
}

pub interface Score {
  fn score(self) -> Int / {}
}

pub witness MetricScore : Score for Metric {
  fn score(self) -> Int / {} = self.value * 2
}

pub extension MetricExt for Metric {
  pub fn boosted(self, delta: Int) -> Metric / {} = self.copy(value = self.value + delta)
}

pub record OpBox(apply: fn(Int) -> Int / {})

const MAGIC: Bytes = b"\\x4B\\x4C"
const SEED: Int = (0x10 + 0b0101 + 0o10) // CTFE radix int constant = 29

fn evaluate[T: Data](x: T, using s: Score[T]) -> Int / {} = s.score(x)

pub fn main() -> Result[String, String] / { IO, Async, Mut } {
  defer { trace("tour.exit") }
  let base = Metric("keel", SEED).boosted(1)
  let ops = OpBox(n => n + 12)
  let scored = evaluate(base, using: MetricScore) |> ops.apply

  let buf = Bytes.build { b =>
    use slice <- MAGIC.with_slice(0..<MAGIC.len)
    b.push_slice(slice)
    b.push_string(":\${base}")
  }

  let ch = Channel[Int].new()
  let total = await async.scope {
    let t = await async.spawn {
      await ch.send(scored)
      buf.len
    }
    let received = match await ch.recv() { .Some(v) => v, .None => 0 }
    let blen = match await t.join() { .Ok(n) => n, .Err(_) => 0 }
    received + blen
  }

  io.println("Keel v0.9 ready · \${base} · score=\${scored} · total=\${total}")?
  .Ok("\${base}:total=\${total}")
}
`,
  },
  {
    id: "v03_overview",
    title: "Axis 1–5 · Framed Packet Overview",
    code: `// Keel Core v0.3 — 5 orthogonal axes:
// 1) Value/Class/scoped   2) Data ⊂ Sendable   3) Effects + explicit await
// 4) Nominal interface/witness/extension        5) CTFE const + Verified IR
package net version "1.0.0"

pub record Header(version: Int, flags: Int)
pub record Packet(header: Header, body: Bytes)

pub interface Encode {
  fn encode(self, buf: scoped mut Bytes) -> Unit / {}
}

pub witness PacketEncode : Encode for Packet {
  fn encode(self, buf: scoped mut Bytes) -> Unit / {} {
    buf.push_byte(self.header.version)
    buf.push_byte(self.header.flags)
    use slice <- self.body.with_slice(0..<self.body.len)
    buf.push_slice(slice)
  }
}

fn write_framed[T: Data](value: T, using enc: Encode[T]) -> Bytes / {} {
  Bytes.build { buf =>
    enc.encode(value, buf)
  }
}

pub fn send_packet(
  lock: Mutex[Int],
  ch: Channel[Bytes],
  body: Bytes,
) -> Result[Int, String] / { IO, Async, Mut } {
  defer { trace("send_packet exit") }
  let seq = lock.with_lock { g =>
    let next = g.get() + 1
    g.set(next)
    next
  }
  let pkt = Packet(Header(1, seq), body)
  let raw = pkt |> write_framed(using: PacketEncode)
  await ch.send(raw)
  .Ok(seq)
}

pub fn main() -> Int / {} {
  let body = Bytes.build { buf => buf.push_byte(42) }
  let packet = Packet(Header(1, 0), body)
  write_framed(packet, using: PacketEncode).len
}
`,
  },
  {
    id: "v09_literals_ops_control",
    title: "Syntax · Literals, Math, Collections & Loops",
    code: `// Radix ints, scientific floats, raw/triple/byte/rune literals, checked/wrapping math,
// bitwise ops, ranges, while/loop/break-with-value/continue, record.copy, Set/Map/Mut*
pub record Point(x: Int, y: Int)

const HEX: Int = 0x00FF_00AA
const BIN: Int = 0b1010_0101
const OCT: Int = 0o755
const RAW_DOC: String = r#"raw \\path "\${unchanged}""#
const BYTES_LIT: Bytes = b"\\x4B\\x45\\x45\\x4C"

fn find_first_cube(limit: Int) -> Int / {} {
  let mut i = 1
  loop {
    if i > limit { break -1 }
    if i % 2 == 0 {
      i = i + 1
      continue
    }
    let cube = i * i * i
    if cube > 200 { break cube }
    i = i + 1
  }
}

pub fn main() -> String / Mut {
  // Arithmetic, wrapping/saturating/checked & bitwise operators
  let bits = ((HEX & 0xFF) ^ BIN) | (OCT >> 3)
  let wrap = 10.wrapping_add(5).saturating_sub(3)
  let checked_ok = match 20.checked_mul(3) { .Some(v) => v, .None => 0 }
  let fval = (wrap.to_float() * 1.5e+1) + 0.25

  // Record copy & structural equality
  let p1 = Point(3, 4)
  let p2 = p1.copy(y = 9)
  let eq_check = p1 != p2 && p2 == Point(3, 9)

  // Immutable Set/Map builders & mutable snapshot + ref_eq
  let tags = Set[String].build { s =>
    ignore(s.insert("keel"))
    ignore(s.insert("v0.9"))
  }
  let scores = Map[String, Int].build { m =>
    ignore(m.insert("cube", find_first_cube(20)))
    ignore(m.insert("bits", bits))
  }
  let ml = MutList[Int].new()
  ml.push(checked_ok)
  ml.push(BYTES_LIT.len)
  let snap = ml.snapshot()
  let same_ref = ref_eq(ml, ml)

  let cube = match scores.get("cube") { .Some(v) => v, .None => 0 }
  let has_tag = tags.contains("v0.9")
  let ok = eq_check && same_ref && has_tag && RAW_DOC.byte_len() > 0 && fval > 180.0
  "ok=\${ok} cube=\${cube} bits=\${bits} snap=\${snap.len}"
}
`,
  },
  {
    id: "v03_tuples",
    title: "Axis 1 · Anonymous Tuples & Correlated Match",
    code: `pub fn entries(counts: Map[String, Int]) -> List[(String, Int)] / {} = counts.entries()

pub fn describe(entry: (String, Int)) -> String / {} {
  let (name, count) = entry
  match (count == 0, name) {
    (true, _) => "empty",
    (false, label) => label
  }
}

pub fn main() -> String / {} = describe(("anchors", 2))
`,
  },
  {
    id: "v03_scoped_builders",
    title: "Axis 1 · Scoped Builders (scoped mut T)",
    code: `// Uniform scoped mut T builders freeze in O(1) on exit with zero / Mut taint.
// No affine move tracking, no freeze() calls, no Mut<h> region syntax.
pub record Config(host: String, port: Int, tls: Bool)

fn push_magic(buf: scoped mut Bytes) -> Unit / {} {
  buf.push_byte(0x4B)
  buf.push_byte(0x4C)
}

pub fn build_all(base: Config) -> Bytes / {} {
  let cfg = Config.build(base) { b =>
    b.host = "0.0.0.0"
    b.port = 8443
    b.tls = true
  }

  let nums = List[Int].build { xs =>
    let mut i = 0
    while i < 5 {
      xs.push(i * 10)
      i = i + 1
    }
  }

  Bytes.build { buf =>
    push_magic(buf)
    buf.push_string(cfg.host)
    buf.push_byte(nums.len)
  }
}

pub fn main() -> Int / {} = build_all(Config("localhost", 80, false)).len
`,
  },
  {
    id: "v09_callable_fields_closures",
    title: "v0.9 · Callable Fields, Local Mutual fn & Bounce",
    code: `// v0.9 callable function fields (r.f(x), (r.f)(x), and (b.f)(x) inside Record.build),
// local mutually recursive fn declarations, inferred return types, tail recursion,
// and O(1)-depth Bounce[T] / trampoline.
pub record Pipeline(step: fn(Int) -> Int / {}, bonus: Int)

fn sum_tail(n: Int, acc: Int) -> Int / {} =
  if n <= 0 { acc } else { sum_tail(n - 1, acc + n) }

pub fn run_pipeline(x: Int) -> Int / {} {
  // Sibling local mutually recursive functions (inferred return types)
  fn ping(n: Int) -> Bounce[Int] / {} =
    if n <= 0 { .Done(0) } else { .More(() => pong(n - 1)) }
  fn pong(n: Int) =
    if n <= 0 { .Done(1) } else { .More(() => ping(n - 1)) }

  let base = Pipeline(v => v * 3, 1)
  // Direct callable field invocation + parenthesized call inside Record.build
  let built = Pipeline.build(base) { b =>
    b.bonus = (b.step)(x) + b.step(2)
    b.step = v => v + 10
  }
  let a = built.step(built.bonus)
  let b = (built.step)(sum_tail(10, 0))
  a + b + trampoline(ping(200))
}

pub fn main() -> Int / {} = run_pipeline(5)
`,
  },
  {
    id: "v03_capabilities",
    title: "Axis 2 · Data ⊂ Sendable, Class & Concurrency",
    code: `// Only two capability predicates: Data ⊂ Sendable ⊂ Any Type.
// class is thread-confined and writes always require / Mut.
pub class Counter(label: String, mut count: Int) {
  pub fn inc(self) -> Int / Mut {
    self.count = self.count + 1
    self.count
  }
}

pub fn parallel_squares(xs: List[Int]) -> List[Int] / {} {
  par.map(xs, x => x * x)
}

pub fn run_tasks(ch: Channel[Int], lock: Mutex[Int]) -> Result[Int, Failure] / { Async, Mut } {
  recover {
    let t = await async.spawn {
      await ch.send(42)
      1
    }
    let received = await ch.recv()
    let _ = await t.join()?
    match received {
      .Some(v) => lock.with_lock { g =>
        g.set(g.get() + v)
        g.get()
      },
      .None => 0
    }
  }
}

pub fn main() -> List[Int] / {} = parallel_squares([1, 2, 3, 4])
`,
  },
  {
    id: "v09_structured_async_streams",
    title: "Axis 2 & 3 · async.scope, Cancel, defer/recover & IO",
    code: `// Structured async.scope LIFO child cancellation, Atomic CAS, Channel close,
// defer + recover with Failure.primary & Failure.suppressed, io.println/eprintln,
// and browser-sandboxed net.tcp_connect returning .Err("unsupported").
fn parse_positive(n: Int) -> Result[Int, String] / {} {
  if n > 0 { .Ok(n) } else { .Err("non-positive") }
}

fn check_pair(a: Int, b: Int) -> Result[Int, String] / {} {
  let x = parse_positive(a)?
  let y = parse_positive(b)?
  .Ok(x + y)
}

pub fn main() -> Result[String, String] / { IO, Async, Mut } {
  let flag = Atomic[Bool].new(false)
  let swapped = match flag.compare_exchange(false, true) {
    .Ok(_) => true,
    .Err(_) => false
  }
  let counter = Atomic[Int].new(10)
  let prev = counter.fetch_add(5)

  let ch = Channel[Int].new()
  let scope_val = await async.scope {
    let worker = await async.spawn {
      defer { trace("worker.defer") }
      await ch.send(prev + counter.load())
      1
    }
    let got = match await ch.recv() { .Some(v) => v, .None => 0 }
    ch.close()
    ignore(await worker.join())
    got
  }

  let recovered = recover {
    defer { trace("outer.defer") }
    defer { panic("cleanup.secondary") }
    panic("primary.boom")
    0
  }
  let fail_info = match recovered {
    .Err(f) => "\${f.primary}+\${f.suppressed.len}",
    .Ok(_) => "unexpected"
  }

  let net_tag = match await net.tcp_connect("127.0.0.1", 80) {
    .Ok(_) => "connected",
    .Err(tag) => tag
  }
  let checked = check_pair(scope_val, 7)?
  io.println("async=\${checked} cas=\${swapped} net=\${net_tag}")?
  io.eprintln("recovered=\${fail_info}")?
  .Ok("sum=\${checked}:\${fail_info}:\${net_tag}")
}
`,
  },
  {
    id: "v03_desugar",
    title: "Axis 3 · Desugar Showcase (use <-, |>, trailing)",
    code: `// Open the AST tab vs Desugar tab to verify zero syntax sugar survives Desugar!
// Note: use <-, trailing blocks, and |> all lower uniformly to E_call + E_lambda.
fn add(a: Int, b: Int) -> Int = a + b

fn with_log[e: Effect](tag: String, cb: scoped fn(String) -> Int / e) -> Int / { IO, e } {
  trace(tag)
  cb(tag)
}

pub fn pipeline(bytes: Bytes, lock: Mutex[Int]) -> Int / { IO, Mut } {
  use slice <- bytes.with_slice(0..<bytes.len)
  use guard <- lock.with_lock()
  fn double(n: Int) -> Int = n * 2

  let total = slice.len
    |> add(guard.get())
    |> double

  with_log("computed") { tag =>
    trace(tag)
    total
  }
}

pub fn main() -> Int / { IO, Mut } {
  let bytes = Bytes.build { buf => buf.push_byte(7) }
  pipeline(bytes, Mutex[Int].new(20))
}
`,
  },
  {
    id: "v09_opaque_constraints_unsafe",
    title: "Axis 4 · opaque, constraint/where, witness & unsafe",
    code: `// Contextual opaque record/enum/class (preserving ordinary identifier 'opaque'),
// constraint aliases + where clauses, standalone witnesses, lexical extensions,
// and lexical unsafe { ... } trust boundaries wrapped safely.
import extension TokenFmt.*

pub opaque record TokenId(raw: Int): Eq, Show {
  pub fn eq(self, other: TokenId) -> Bool / {} = self.raw == other.raw
  pub fn show(self) -> String / {} = "tok#\${self.raw}"
}

pub opaque enum AuthState {
  Guest,
  Signed(id: TokenId)
}

pub opaque class SessionBox(mut ticks: Int) {
  pub fn tick(self) -> Int / Mut {
    self.ticks = self.ticks + 1
    self.ticks
  }
}

pub constraint DisplayEq[T] = Show[T] + Eq[T]

pub interface Rank {
  fn rank(self) -> Int / {}
}

pub witness AuthRank : Rank for AuthState {
  fn rank(self) -> Int / {} = match self {
    .Guest => 0,
    .Signed(id) => id.raw
  }
}

pub extension TokenFmt for TokenId {
  pub fn label(self) -> String / {} = "[\${self}]"
}

unsafe fn raw_elevate(n: Int) -> Int / {} = n * 10

pub fn safe_elevate(n: Int) -> Int / {} {
  // Contextual 'opaque' remains a valid ordinary identifier:
  let opaque = if n < 0 { 0 } else { n }
  unsafe { raw_elevate(opaque) }
}

fn describe_if_same[T: Data](a: T, b: T) -> String where d: DisplayEq[T] / {} =
  if a == b { "same:\${a}" } else { "diff:\${a}!=\${b}" }

fn score_state[T: Data](st: T, using r: Rank[T]) -> Int / {} = r.rank(st)

pub fn main() -> String / Mut {
  let id = TokenId(7)
  let st = AuthState.Signed(id)
  let box = SessionBox(0)
  let t = box.tick()
  let desc = describe_if_same(id, TokenId(7))
  let elevated = safe_elevate(score_state(st, using: AuthRank))
  "\${id.label()} \${desc} score=\${elevated} tick=\${t}"
}
`,
  },
  {
    id: "v03_utf8_rune",
    title: "Axis 1 & 4 · UTF-8 String, Rune & Generic Interface",
    code: `// Strict UTF-8 String, 32-bit Unicode Rune scalars, generic interface Codec[A]
import extension TokenExt.*

pub const GREETING : String = "你好 Keel \\u{2693}"
pub const ANCHOR : Rune = '\\u{2693}'
pub const CJK_CHAR : Rune = '你'

pub interface Codec[A] {
  fn decode(self, input: scoped ByteSlice) -> Result[A, String] / {}
}

pub enum Token {
  Ident(text: String),
  Char(ch: Rune),
  Num(value: Int),
  Eof
}

pub extension TokenExt for Token {
  pub fn is_eof(self) -> Bool / {} {
    match self {
      .Eof => true,
      _ => false
    }
  }
}

pub fn classify(tok: Token) -> Int / {} {
  if tok.is_eof() { 0 } else {
    match tok {
      .Num(n) if n > 0 => n,
      .Char('你') => 1,
      _ => -1
    }
  }
}

pub fn main() -> Int / {} = classify(.Char(CJK_CHAR))
`,
  },
  {
    id: "v03_stage4d_polish",
    title: "Stages 4b–4d · Literals, Interpolation, Rune Spans & Bounce",
    code: `// Stages 4b–4d: pure container reads, String.rune_spans(), List[String].join(),
// inferred internal/local return types, scientific floats, raw/multiline/byte literals,
// "\${expr}" Show interpolation, and O(1)-depth Bounce[T] / trampoline.
record Badge(label: String, count: Int): Show {
  fn show(self) -> String / {} = "\${self.label}#\${self.count}"
}

const RAW = r#"keel\\v0.3 "raw" \${literal}"#
const PACKET: Bytes = b"\\x4B\\x4C\\x00\\xFF"

fn even(n: Int) -> Bounce[Bool] / {} =
  if n == 0 { .Done(true) } else { .More(() => odd(n - 1)) }

fn odd(n: Int) -> Bounce[Bool] / {} =
  if n == 0 { .Done(false) } else { .More(() => even(n - 1)) }

internal fn scale_ratio(x: Float) = x * 1.5e+2 + 1e-6

pub fn main() -> String / {} {
  fn summarize(xs: List[String]) = xs.join(" · ")
  let spans = "A雪🙂".rune_spans()
  let multi = """
    \${Badge("Core", spans.len)}
    packet=\${PACKET.len}B
    """
  let parity = trampoline(even(2000))
  let ok_ratio = scale_ratio(1.0) > 150.0 && RAW.byte_len() > 0 && parity
  summarize(["ok=\${ok_ratio}", multi])
}
`,
  },
  {
    id: "v09_ctfe_and_pure_opt",
    title: "Axis 5 · Bounded CTFE const & Verified Pure IR / LLVM",
    code: `// Bounded CTFE evaluates pure / {} Data expressions at compile time (10k steps / 64 depth).
// Open the IR and LLVM tabs to inspect Verified SSA IR + P3 LLVM scalar lowering!
fn fib(n: Int) -> Int / {} {
  let mut a = 0
  let mut b = 1
  let mut i = 0
  while i < n {
    let next = a + b
    a = b
    b = next
    i = i + 1
  }
  a
}

// Computed entirely at compile time via CTFE:
pub const FIB_TABLE: List[Int] = List[Int].build { xs =>
  let mut i = 0
  while i < 12 {
    xs.push(fib(i))
    i = i + 1
  }
}

pub const HEADER_BYTES: Bytes = Bytes.build { b =>
  b.push_string("KEEL")
  b.push_byte(9)
}

fn dot_weighted(xs: List[Int]) -> Int / {} {
  let mut sum = 0
  let mut i = 0
  while i < xs.len {
    sum = sum + (xs[i] * (i + 1))
    i = i + 1
  }
  sum
}

pub fn main() -> (Int, Int, Int) / {} {
  (FIB_TABLE[11], dot_weighted(FIB_TABLE), HEADER_BYTES.len)
}
`,
  },
  {
    id: "v03_e2e_five_axes",
    title: "Stages 3–9 · 5-Axis Canonical E2E Oracle",
    code: `// Canonical 5-axis E2E oracle verified across IR Eval, Wasm_vm, V8,
// Native/LLVM (Stage 5 C11 generational GC), and Stage 2/3 self-hosted compiler.
import extension PacketOps.*

record Packet(seq: Int, payload: Bytes)
enum Event { Received(packet: Packet), End }
class Counter(mut value: Int)

interface Sequence { fn number(self) -> Int / {} }
witness PacketSeq : Sequence for Packet {
  fn number(self) -> Int / {} = self.seq
}
extension PacketOps for Packet {
  fn header(self) -> (Int, Int) = (self.seq, self.payload.len)
}
fn sequence[T: Data](x: T, using w: Sequence[T]) -> Int = w.number(x)
fn relay[T: Sendable](ch: Channel[T], item: T) -> Unit / Async = await ch.send(item)
fn count(n: Int, acc: Int) -> Int = if n == 0 { acc } else { count(n - 1, acc + 1) }
const START: Int = count(3, 7)
const BODY: Bytes = Bytes.build { buf =>
  use slice <- "a雪".bytes().with_slice(1..<4)
  buf.push_slice(slice)
}
fn main() -> Int / {IO, Async, Mut} {
  defer { trace("done") }
  let pkt = Packet(START, BODY)
  let (seq, len) = pkt.header()
  let local = Counter(sequence(pkt, using: PacketSeq))
  let ch = Channel[Event].new()
  let lock = Mutex[Int].new(0)
  let seen = Atomic[Int].new(0)
  let t = await async.spawn {
    defer { trace("sent") }
    ignore(seen.fetch_add(1))
    await relay(ch, Event.Received(pkt))
  }
  let msg = await ch.recv()
  ignore(await t.join())
  let n = match msg {
    .Some(.Received(p)) => p.seq,
    _ => 0
  }
  let check = recover {
    defer { trace("cleanup") }
    panic("invalid packet")
    0
  }
  match check { .Err(f) => trace(f.primary), .Ok(_) => trace("unexpected") }
  let sum = par.reduce(par.map([seq, n], x => x * 2), (a,b) => a + b)
  let offset = lock.with_lock { g => g.set(seen.load() + len); g.get() }
  local.value = match sum { .Some(v) => v + offset, .None => 0 }
  if "雪".runes()[0] == '雪' { local.value } else { -1 }
}
`,
  },
  {
    id: "v04a_entrypoint",
    title: "Stage v0.4a · main(args) CLI Entrypoint",
    code: `// Stage v0.4a: 4-way main(args: List[String]) entrypoint (excluding argv[0]),
// Option A CLI exit codes (Unit | Int | Result[Unit, String]), and KEEL_RT_* isolation.
// Run locally via: keel --project path/to/pkg --run-native -- --flag value
pub fn format_args(args: List[String]) -> String / {} {
  if args.len == 0 {
    "no CLI args (Playground default)"
  } else {
    "args(\${args.len}): \${args.join(", ")}"
  }
}

pub fn main(args: List[String]) -> String / {} = format_args(args)
`,
  },
];
