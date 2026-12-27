---
title: Language Tour
description: A quiet walkthrough of Keel v1.4.0 (Waves 7–13) — five strictly orthogonal axes, uniform scoped laws, explicit effects, Wave 12 comprehensions, #[cfg], #[derive], std.optics, std.lazy, and single-lowering Verified IR.
nav: Tour
order: 2
---

<!-- raw -->
<article class="container prose">
<!-- /raw -->

# A Quiet Tour of Keel v1.4.0 (Waves 7–13)

> Simplicity is not the absence of rigor; it is removing every second mechanism that tries to do the same job.

Keel separates language semantics into **five orthogonal axes**. Every feature lives on one axis, and every rule applies uniformly across all types without special-case container exceptions.

## 1. Immutable Values & Scoped Builders

Records and enums are immutable by default. When constructing collections or byte buffers efficiently, Keel provides second-class `scoped mut` builders governed by three uniform laws: they cannot escape their scope, hold exclusive access, and cannot cross `await` suspension points.

```keel
record Point(x: Int, y: Int)

pub fn norm_squares(points: List[Point]) -> List[Int] / {} =
  List[Int].build { out =>
    points.for_each(p => out.push(p.x * p.x + p.y * p.y))
  }
```

## 2. Linear Capabilities: `Data ⊂ Sendable`

Instead of a lattice of overlapping marker traits, Keel uses one linear two-predicate chain:

| Predicate | Meaning | Examples |
| --- | --- | --- |
| `Data` | Deeply immutable, value-comparable, safe for CTFE & parallel reads | `Int`, `String`, `Bytes`, immutable `record`/`enum` of `Data` |
| `Sendable` | Safe to transfer across tasks via `Channel[T]` or `async.scope` | All `Data`, `Atomic[T]`, `Mutex[T]`, `Channel[T]`, `Sendable fn` |
| Any Type | General storable types including thread-local mutable `class` | `class`, `MutList[T]`, closures capturing local `Mut` |

## 3. Single Effect Row & Structured Concurrency

Observable effects live in one row `/ {IO, Async, Mut, e}`. Pure `/ {}` functions forbid blocking I/O, async suspension, and shared `Mut` writes while still permitting local `let mut` and scoped mut builders.

```keel
import package std

pub fn greet(name: String) -> Result[Unit, String] / IO {
  std.io.println("hello, ${name}")
}
```

Blocking `io.*` (`/ IO`) and suspendable non-blocking `net.*` (`/ {IO, Async}`) are strictly separated, backed natively by `kqueue` (macOS), `epoll` (Linux), and completion-based `IOCP` (Windows).

## 4. Contextual `opaque` Types & Explicit Witnesses

Public exports require explicit signatures; internal helpers enjoy full local inference. Adding `opaque` to a `record`, `enum`, or `class` restricts representation access (construction, fields, `.copy`, destructuring) strictly to the defining module — the compiler enforces its own `pub opaque enum Verified` IR trust seal using this exact feature.

```keel
pub opaque record NonEmpty(raw: String) {
  pub fn text(self) -> String / {} = self.raw
}

pub fn parse(s: String) -> Result[NonEmpty, String] / {} =
  if s.byte_len() > 0 { .Ok(NonEmpty(s)) } else { .Err("empty") }
```

## 5. Single-Lowering Verified IR

Checked code lowers **once** into Verified SSA IR (`Ir_validate.verify`). Constant evaluation (CTFE), the reference evaluator, the WebAssembly 1.0 backend, the Native LLVM backend, and the experimental JVM and .NET CLR backends all consume the same sealed representation — and pure `/ {}` optimizations can be translation-validated live via Z3 (`--verify-opt`).

## 6. Wave 12 Ergonomics: Comprehensions, `#[cfg]`, `#[derive]`, `std.optics` & `std.lazy`

Wave 12 adds zero-new-axis surface sugar and two functional `std` modules on top of the 5-Axis Core:

- **List & map comprehensions** — support ranges (`0..<n`, `1..n`), tuple destructuring, nested `for` clauses, and short-circuiting `if` filters (keeping last value on duplicate map keys).
- **`#[cfg(...)]` conditional compilation** — filter declarations by `os`, `arch`, `target`, `feature`, `test`, and `all(...)` / `any(...)` / `not(...)` combinators (for example `#[cfg(all(os = "linux", not(feature = "disabled_feat")))]`).
- **`#[derive(Eq, Hashable, Show, Lenses)]`** — generate structural equality, hashing, string formatting, and immutable `get_<field>` / `set_<field>` / `modify_<field>` lens methods for records (`Eq`, `Hashable`, `Show` on enums).
- **`std.optics`** — composable pure `Lens[S, A]`, `Optional[S, A]`, and `Prism[S, A]` with built-ins (`tuple2_first`, `list_at`, `map_at`, `option_some`, `result_ok`, `result_err`).
- **`std.lazy`** — single-evaluation memoized `Lazy[T]` thunks and pure `/ {}` immutable lazy streams `Seq[T]` (`seq_range`, `seq_from`, `seq_iterate`, `seq_unfold`).

```keel
#[derive(Eq, Hashable, Show, Lenses)]
pub record Point(x: Int, y: Int)

#[cfg(os = "linux")]
fn host_tag() -> String / {} = "linux"

#[cfg(not(os = "linux"))]
fn host_tag() -> String / {} = "other"

pub fn wave12_demo() -> (List[Int], Map[Int, Int], Point) / {} {
  let evens = [x * x for x in 0..<6 if x % 2 == 0]
  let table = { x: x * x for x in 1..4 }
  let moved = Point(3, 4).set_x(10).modify_y(v => v * 3)
  (evens, table, moved)
}
```

## 7. Bundled `std` & Pure-Keel `packages/`

With Waves 11–13, `std` exports **20 modules** from `std.lib` (adding `str`, `fmt`, `math`, `rand`, `time`, `codec`, `algo`, `url`, `optics`, and `lazy`), complemented by **5 zero-FFI workspace packages** (`keel_json`, `keel_crypto`, `keel_regex`, `keel_toml`, `keel_csv`).

- Explore full APIs and downloads in [Ecosystem, Std & Packages](./ecosystem.html).
- Inspect the 3-OS performance matrix in [Wave 10 Benchmarks](./benchmarks.html).
- Try core language snippets interactively in the [Browser Playground](./playground/).
- Read the complete [Language Specification](https://github.com/keellang/keel/blob/main/docs/spec.md).

<!-- raw -->
</article>
<!-- /raw -->
