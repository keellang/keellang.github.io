---
title: Ecosystem, Downloads & Proofs
description: Download Keel v1.2.0 prebuilt archives, inspect the 59 mechanized Rocq/Iris/VST proofs, and explore the single-responsibility ecosystem repositories.
nav: Ecosystem
order: 3
---

<!-- raw -->
<article class="container prose">
<!-- /raw -->

# Downloads, Formal Verification & Ecosystem

## What's New in v1.2.0

- **Native ABI v2** — inline bump-pointer nursery and unboxed numeric arrays.
- **128-bit portable SIMD** — stable cross-platform vector intrinsics.
- **Wave 1–4 performance optimizations** across all 4 compilation targets (unlocking workloads `10`/`11` across Native, JVM JDK 21 / API 34, .NET 10/11 CoreCLR, and WASM).
- **Cargo-style plugins** — `keel install`, `keel --list`, and `keel fmt` / `lsp` / `lint` tool routing with inherited stdio (`KEEL_HOST_INHERIT_STDIO=1`).
- **Parallel compilation** — `-j` / `--jobs` over a deterministic DAG-wave schedule.
- **Experimental JVM & .NET CLR backends**, alongside Native LLVM and WebAssembly.
- **59 machine-checked proofs** (`Admitted = 0`) under Rocq/Iris/CompCert/VST.

## Prebuilt v1.2.0 Archives

Every release archive on [GitHub Releases](https://github.com/keellang/keel/releases/tag/v1.2.0) is self-contained (`bin/keel`, `std/`, `runtime/native/`, `runtime/keel_wasm_host.mjs`, `LICENSE`, `CHANGELOG.md`). Unpack, add `bin/` to `PATH`, and start immediately with zero extra environment variables:

```sh
keel --version
keel new my_app
keel run --project my_app
```

| Platform | Archive | Notes |
| --- | --- | --- |
| Windows x64 | `keel-1.2.0-x86_64-pc-windows-msvc.zip` | Native IOCP async reactor, Clang native linkage |
| macOS arm64 | `keel-1.2.0-aarch64-apple-darwin.tar.gz` | Native `kqueue` reactor, supports `--arch universal` |
| Linux x86_64 | `keel-1.2.0-x86_64-unknown-linux-gnu.tar.gz` | Native `epoll` reactor, ELF `keel_cabi_v1` shared libs |

Verify downloads against `SHA256SUMS.txt` on the release page, or bootstrap directly from source with zero OCaml:

```sh
git clone https://github.com/keellang/keel.git
cd keel
python3 bootstrap/bootstrap.py --require-no-ocaml --out target/bootstrap/keel
KEEL_REQUIRE_Z3=1 python3 scripts/test_self_hosted.py --keel target/bootstrap/keel
```

## Package Managers

Keel Core (`keel`) ships through the official `homebrew-tap`, `scoop-bucket`, and `keel-aur` feeds. Official plugins (`keel-fmt`, `keel-lsp`, `keel-lint`) install directly via `keel install --git https://github.com/keellang/keel-<tool>`.

## 59 Machine-Checked Proofs (`Admitted = 0`)

Keel’s formal verification suite lives in [`proofs/`](https://github.com/keellang/keel/tree/main/proofs) and runs under Rocq 9.1.1, Iris 4.5.0, CompCert 3.17, and VST 3.2beta:

| Suite | Scope | Verification |
| --- | --- | --- |
| **FV-1** | 5-Axis Core semantic type soundness, `Data ⊂ Sendable`, 3 Uniform Laws of `scoped`, `opaque` erasure | Rocq + Iris 4.5 · 0 axioms |
| **FV-2** | Concurrent Separation Logic: `Atomic`, `Mutex` poisoning, `Channel`, LIFO `async.scope` cancellation, `recover` | Rocq + Iris 4.5 · 0 axioms |
| **FV-3a** | Abstract generational GC isomorphism, write-barrier remset completeness, mark-sweep reclamation | Rocq + Iris 4.5 · 0 axioms |
| **FV-3b** | Deductive C11 verification & refinement of all 9 functions of `runtime/native/keel_gc_core.c` | CompCert 3.17 + VST 3.2beta |
| **FV-4** | SSA IR validator soundness + extracted OCaml oracle differentially verified against `compiler/ir/` | Rocq + `check-diff` (34/34) |
| **cabi_check** | Deductive C11 verification of all 5 functions in strict-C11 FFI ingress `runtime/native/keel_cabi_check.c` | CompCert 3.17 + VST 3.2beta |

## Companion Repositories

Clean single-responsibility split:

- **[keellang/keel](https://github.com/keellang/keel)** (v1.2.0) — Core language, compiler, runtime, formal proofs, and bundled `std`.
- **[keellang/keel-fmt](https://github.com/keellang/keel-fmt)** (v1.0.0) — Official source formatter (`keel fmt`).
- **[keellang/keel-lsp](https://github.com/keellang/keel-lsp)** (v1.0.0) — Official Language Server (`keel lsp` / `keel-lsp`).
- **[keellang/keel-lint](https://github.com/keellang/keel-lint)** (v1.0.0) — Official linter (`keel lint`).
- **[keellang/keel-playground](https://github.com/keellang/keel-playground)** (v1.0.0) — Self-hosted `wasm32-wasip1` Browser Playground.
- **[keellang/keel-vscode](https://github.com/keellang/keel-vscode)** (v1.2.1) — VS Code / Cursor / Open VSX extension (`keel-lsp`, `keel-fmt`, debugger).
- **[keellang/keel-web](https://github.com/keellang/keel-web)** — Pure-Keel web framework (JSON, router, middleware, live & in-memory server).
- **[keellang/keel-contract](https://github.com/keellang/keel-contract)** — Out-of-core interface & Z3-backed `opaque` invariant verifier.
- **[keellang/keel-ssg](https://github.com/keellang/keel-ssg)** — Pure-Keel static page generator that built this site.
- **[keellang/keel-benchmarks](https://github.com/keellang/keel-benchmarks)** — 11 workloads × 3 OSes cross-language performance matrix.

<!-- raw -->
</article>
<!-- /raw -->
