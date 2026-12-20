---
title: Language Tour
description: A quiet walkthrough of Keel v1.0.0 — five strictly orthogonal axes, uniform scoped laws, explicit effects, opaque boundaries, and single-lowering Verified IR.
nav: Tour
order: 2
---

<!-- raw -->
<article class="container prose">
<!-- /raw -->

# A Quiet Tour of Keel v1.0.0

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

Observable effects live in one row `/ {IO, Async, Mut, e}`. Pure `/ {}` functions forbid blocking I/O, async suspension, and shared `Mut` writes while still permitting local `let mut` and `scoped mut` builders.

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

Checked code lowers **once** into Verified SSA IR (`Ir_validate.verify`). Constant evaluation (CTFE), the reference evaluator, the WebAssembly 1.0 backend, and the Native LLVM backend all consume the same sealed representation — and pure `/ {}` optimizations can be translation-validated live via Z3 (`--verify-opt`).

- Try any snippet interactively in the [Browser Playground](./playground/).
- Read the complete [Language Specification](https://github.com/keellang/keel/blob/main/docs/spec.md).

<!-- raw -->
</article>
<!-- /raw -->
