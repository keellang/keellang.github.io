---
title: Ecosystem, Downloads & Proofs
description: Download Keel v1.4.0 prebuilt archives, inspect the 64 mechanized Rocq/Iris/CompCert/VST proofs, browse the 20 bundled std modules and 5 pure-Keel Wave 13 packages, and explore companion repositories.
nav: Ecosystem
order: 4
---

<!-- raw -->
<article class="container prose">
<!-- /raw -->

# Downloads, `std`, Packages & Formal Proofs

## What's New: v1.3.0 – v1.4.0 & Waves 7–13 (`main @ 3f4b244`)

- **Waves 5–6 (`v1.3.0` – `v1.4.0`)** — shared SSA IR optimizer (`/ Mut` local opt, LICM, SROA, inductive SMT validation), cross-target Native/JVM/CLR/WASM passes, `KSIG2` caching, content-derived build stamps, and unified `keel test`.
- **Wave 7 (CI, Sanitizers, Guards & Proofs)** — ASan/UBSan/TSan CI, nightly 4-backend opt-vs-no-opt differential suite, `scripts/lint_guards.py` (`LG-001`–`LG-019`), `<= 2500` LOC module refactoring (`INV-003`), `FV-3a` leaf pretenuring / large-block pool proofs, and `FV-4` backend guard soundness (`LoopGuard` v2, `push_byte_batch`, `auto_transient`) bringing the suite to **64 / 64 exported theorems**.
- **Waves 8–10 (3-OS Performance & Arena GC)** — opt-in monotonic heap arena (`KEEL_GC_POLICY=arena`, optional `KEEL_GC_ARENA_MAX_BYTES`; default remains `generational`), `scoped fn` stack-arena closure lowering, `RoBounds` on conditional loops, `freeze_to_string` fusion, JVM `KTable` C2 specialization, and WASM Option SROA / monomorphic `Table`. See [Wave 10 Benchmarks](./benchmarks.html).
- **Wave 11 (`std` Expansion)** — added 8 pure-Keel modules (`str`, `fmt`, `math`, `rand`, `time`, `codec`, `algo`, `url`) re-exported from `std.lib`.
- **Wave 12 (Ergonomics & FP Std)** — added `std.optics` (`Lens`/`Optional`/`Prism`), `std.lazy` (`Lazy`/`Seq`), list and map comprehensions, `#[cfg(...)]` conditional compilation, and `#[derive(Eq, Hashable, Show, Lenses)]`.
- **Wave 13 (Pure-Keel `packages/`)** — added 5 zero-FFI workspace packages under `packages/` (`keel_json`, `keel_crypto`, `keel_regex`, `keel_toml`, `keel_csv`).

## Prebuilt v1.4.0 Archives

Every release archive on [GitHub Releases](https://github.com/keellang/keel/releases/tag/v1.4.0) is self-contained (`bin/keel`, `std/`, `runtime/native/`, `runtime/keel_wasm_host.mjs`, `LICENSE`, `CHANGELOG.md`). Waves 7–13 live on `main` (`3f4b244`) ahead of the next tagged release. Unpack, add `bin/` to `PATH`, and start immediately:

```sh
keel --version
keel new my_app
keel run --project my_app
```

| Platform | Archive | Notes |
| --- | --- | --- |
| Windows x64 | `keel-1.4.0-x86_64-pc-windows-msvc.zip` | Native IOCP async reactor, Clang native linkage |
| macOS arm64 | `keel-1.4.0-aarch64-apple-darwin.tar.gz` | Native `kqueue` reactor, supports `--arch universal` |
| Linux x86_64 | `keel-1.4.0-x86_64-unknown-linux-gnu.tar.gz` | Native `epoll` reactor, ELF `keel_cabi_v1` shared libs |

Verify downloads against `SHA256SUMS.txt` on the release page, or bootstrap directly from source with zero OCaml:

```sh
git clone https://github.com/keellang/keel.git
cd keel
python3 bootstrap/bootstrap.py --require-no-ocaml --out target/bootstrap/keel
KEEL_REQUIRE_Z3=1 python3 scripts/test_self_hosted.py --keel target/bootstrap/keel
```

## Package Managers

Keel Core (`keel`) ships through the official `homebrew-tap`, `scoop-bucket`, and `keel-aur` feeds. Official plugins (`keel-fmt`, `keel-lsp`, `keel-lint`) install directly via `keel install --git https://github.com/keellang/keel-<tool>`.

## Bundled `std` Library (20 Modules in `std.lib`)

Projects opt in via `std = { builtin = "std" }` in `keel.toml`. All 20 modules are re-exported from [`std/src/lib.keel`](https://github.com/keellang/keel/blob/main/std/src/lib.keel):

| Era | Module | Key Capabilities |
| --- | --- | --- |
| Core | `std.io`, `std.fs`, `std.cli`, `std.env`, `std.process`, `std.path`, `std.test` | Strict UTF-8/binary I/O, files/dirs, CLI parsing, environment, shell-free subprocesses, paths, test runner |
| Core | `std.net`, `std.http`, `std.simd` | Non-blocking TCP/timers (`kqueue`/`epoll`/`IOCP`), HTTP/1.1 helpers, portable 128-bit SIMD (`U8x16`, `I32x4`, `I64x2`, `F64x2`) |
| Wave 11 | `std.str` | Byte/rune length, slicing, prefix/suffix, `index_of`, `trim`, `split`, `lines`, `replace`, ASCII case, radix int & float parsing |
| Wave 11 | `std.fmt` | `hex_u64`, `bin_u64`, `oct_u64`, `pad_left`/`pad_right`/`center`, `format_bytes_human`, `escape_debug`, `quote_string`, `align_table` |
| Wave 11 | `std.math` | Pure IEEE-754 constants & float ops (`sqrt`, `cbrt`, `hypot`, `exp`, `ln`, `pow`, trig/hyperbolic) plus `gcd`, `lcm`, bit counts |
| Wave 11 | `std.rand` | Explicit-state `splitmix64` and `Rng` (`from_seed` pure `/ {}`, `from_entropy` `/ IO`) |
| Wave 11 | `std.time` | `Duration`, monotonic `Instant`, async `sleep`/`sleep_ms`, `PlainDate`, `PlainTime`, `PlainDateTime`, ISO-8601 parsing |
| Wave 11 | `std.codec` | Hex, Base64 / Base64URL (padded & nopad), LE/BE `u16`/`u32`/`u64` readers/writers, unsigned/signed varints |
| Wave 11 | `std.algo` | `sort_by`, `binary_search_by`, `reverse`, `dedup_by`, `chunks`, `windows`, `zip`/`unzip`, `partition`, `MinHeap`, `Deque` |
| Wave 11 | `std.url` | `percent_encode`/`percent_decode`, query encode/decode, `normalize_path`, `Url` parser |
| Wave 12 | `std.optics` | Pure composable `Lens[S, A]`, `Optional[S, A]`, `Prism[S, A]` plus tuple/list/map/`Option`/`Result` optics |
| Wave 12 | `std.lazy` | Memoized `Lazy[T]` thunk and pure immutable lazy stream `Seq[T]` (`seq_range`, `seq_from`, `seq_iterate`, `seq_unfold`) |

## Wave 13 Pure-Keel Packages (`packages/`)

Zero external or FFI dependencies — each lives in [`packages/`](https://github.com/keellang/keel/tree/main/packages) (`v0.1.0`) with unit tests run via `keel test --project packages/<name>`:

| Package | Standard / Algorithm | Key API & Highlights |
| --- | --- | --- |
| **`keel_json`** | RFC 8259 & RFC 6901 | Strict JSON parser (UTF-16 surrogate pair decoding, depth guard default 128), `Json` DOM, JSON Pointer, deterministic sorted-key compact/pretty serializer |
| **`keel_crypto`** | FIPS 180-4, RFC 2104/2898/7693 | Constant-time `ct_eq`, `sha256` & incremental `Sha256Hasher`, `hmac_sha256` (+ verify), `pbkdf2_hmac_sha256`, `blake2b_256`/`512`/`keyed` |
| **`keel_regex`** | Thompson NFA + PikeVM | Guaranteed O(N × M) ReDoS-free matching, Unicode UTF-8 ranges, greedy & lazy quantifiers, captures, `find_all`, `replace_all`, `split`, `escape` (pure `/ {}`) |
| **`keel_toml`** | TOML 1.0 | `TomlValue` DOM, comments, dotted/quoted keys, `[table]` & `[[array]]`, inline/multiline arrays & strings, hex/oct/bin ints, floats, deterministic `stringify` |
| **`keel_csv`** | RFC 4180 CSV & TSV | `parse`/`write`, `default_config()` & `tsv_config()`, header-keyed `parse_records`, embedded quotes/newlines, optional `trim_unquoted`, line-numbered errors |

## 64 Machine-Checked Proofs (`Admitted = 0`)

Keel’s formal verification suite lives in [`proofs/`](https://github.com/keellang/keel/tree/main/proofs) (see [`proofs/TCB.md`](https://github.com/keellang/keel/blob/main/proofs/TCB.md)) and runs under Rocq 9.1.1, Iris 4.5.0, CompCert 3.17, and VST 3.2beta. **42 theorems** are `Closed under the global context` (0 axioms); **22 VST C11 theorems** use only the 6 whitelisted standard classical/CompCert/VST axioms:

| Suite | Theorems | Scope | Verification |
| --- | ---: | --- | --- |
| **M1 Spike** | 8 | Iris framing sanity + 4-part C11 GC blocker spike | Rocq + CompCert 3.17 + VST 3.2beta |
| **FV-1** | 7 | 5-Axis Core semantic type soundness, `Data ⊂ Sendable`, 3 Uniform Laws of `scoped`, `opaque` erasure, zero-axis views | Rocq + Iris 4.5 · 0 axioms |
| **FV-2** | 5 | Concurrent Separation Logic: `Atomic`, `Mutex` poisoning, `Channel`, LIFO `async.scope` cancellation, `recover` | Rocq + Iris 4.5 · 0 axioms |
| **FV-3a** | 8 | Generational GC isomorphism, remset completeness, mark-sweep, ABI v2 scalar arrays, Wave 6.5 leaf pretenuring & large-block pool | Rocq + Iris 4.5 · 0 axioms |
| **FV-3b** | 24 | Deductive C11 verification & refinement of all 9 functions of `runtime/native/keel_gc_core.c` | CompCert 3.17 + VST 3.2beta |
| **FV-4** | 7 | SSA IR validator soundness, `auto_transient` non-escape, `LoopGuard` v2 & `push_byte_batch` guards + extracted oracle | Rocq · 0 axioms · `check-diff` (40/40) |
| **cabi_check** | 5 | Deductive C11 verification of strict-C11 FFI ingress `runtime/native/keel_cabi_check.c` | CompCert 3.17 + VST 3.2beta |

## Companion Repositories

Clean single-responsibility split:

- **[keellang/keel](https://github.com/keellang/keel)** (v1.4.0 · `main @ 3f4b244`) — Core language, compiler, runtime, 64 proofs, 20 `std` modules, and 5 `packages/`.
- **[keellang/keel-fmt](https://github.com/keellang/keel-fmt)** (v1.0.0) — Official source formatter (`keel fmt`).
- **[keellang/keel-lsp](https://github.com/keellang/keel-lsp)** (v1.0.0) — Official Language Server (`keel lsp` / `keel-lsp`).
- **[keellang/keel-lint](https://github.com/keellang/keel-lint)** (v1.0.0) — Official linter (`keel lint`).
- **[keellang/keel-playground](https://github.com/keellang/keel-playground)** (v1.0.0) — Self-hosted `wasm32-wasip1` Browser Playground.
- **[keellang/keel-vscode](https://github.com/keellang/keel-vscode)** (v1.2.1) — VS Code / Cursor / Open VSX extension (`keel-lsp`, `keel-fmt`, debugger).
- **[keellang/keel-web](https://github.com/keellang/keel-web)** — Pure-Keel web framework (JSON, router, middleware, live & in-memory server).
- **[keellang/keel-contract](https://github.com/keellang/keel-contract)** — Out-of-core interface & Z3-backed `opaque` invariant verifier.
- **[keellang/keel-ssg](https://github.com/keellang/keel-ssg)** — Pure-Keel static page generator that built this site.
- **[keellang/keel-benchmarks](https://github.com/keellang/keel-benchmarks)** — 19-workload × 3-OS cross-language performance matrix (`01–17` + `18` HTTP + `19` compile scale).

<!-- raw -->
</article>
<!-- /raw -->
