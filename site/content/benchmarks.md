---
title: Wave 10 Benchmarks
description: Keel Wave 10 3-OS benchmark report (01–17 cross-language matrix + 18 HTTP stream) at keellang/keel @ 00850b9 across Windows (7800X3D), Linux (i7-12700H), and macOS (M4 Pro), including KEEL_GC_POLICY=arena and bootstrap convergence.
nav: Benchmarks
order: 3
---

<!-- raw -->
<article class="container prose prose-wide">
<!-- /raw -->

# Wave 10 — 3-OS Performance & Arena Verification

> Measured on **`keellang/keel @ 00850b9`** (`keel_dirty: false` on all 3 hosts) with `keel-benchmarks --scale full --keel-vm-reps jit`. **621 / 623** runnable rows OK (`0` Keel failures; peer `Java 25` timed out and `Node V8` exited 1 on macOS `11_async_heavy`), **0 checksum mismatches** across all Keel backends on Windows, Linux, and macOS.

## 1. Headline `01–17` Geomean Summary (Wave 8 → Wave 9 → Wave 10)

All ratios are geometric mean warm median wall time relative to **C (`Clang -O3`)** and **Peer** runtimes (`Rust -O3`, `Java 25`, `Node V8`, `.NET 11`). Lower is faster.

| Platform | Backend | `01–17` vs C (W8 → W9 → **W10**) | `01–17` vs Peer (W9 → **W10**) |
| --- | --- | --- | --- |
| **Windows (7800X3D)** | **Keel Native** | `0.967× → 0.982× →` **`0.950× C`** *(all-time low)* | vs Rust: `0.855× →` **`0.898×`** |
| **Windows (7800X3D)** | **Keel JVM** | `1.383× → 1.803× →` **`1.643× C`** | vs Java 25: `1.726× →` **`1.662×`** |
| **Windows (7800X3D)** | **Keel WASM (V8)** | `4.856× → 6.114× →` **`5.349× C`** | vs Node V8: `0.848× →` **`0.805×`** |
| **Windows (7800X3D)** | **Keel CLR** | `1.437× → 1.793× →` **`1.548× C`** | vs .NET 11: `1.118× →` **`1.027×`** |
| **Linux (i7-12700H)** | **Keel Native** | `0.939× → 0.925× →` **`0.919× C`** *(all-time low)* | vs Rust: `0.836× →` **`0.821×`** *(all-time low)* |
| **Linux (i7-12700H)** | **Keel JVM** | `1.478× → 1.431× →` **`1.485× C`** | vs Java 25: `1.437× →` **`1.449×`** |
| **Linux (i7-12700H)** | **Keel WASM (V8)** | `5.829× → 5.855× →` **`5.503× C`** | vs Node V8: `0.935× →` **`0.866×`** *(all-time low)* |
| **macOS (M4 Pro)** | **Keel Native** | `0.933× → 0.988× →` **`1.007× C`** | vs Rust: `0.936× →` **`0.926×`** |
| **macOS (M4 Pro)** | **Keel JVM** | `0.796× → 0.844× →` **`0.879× C`** | vs Java 25: `1.216× →` **`1.231×`** |
| **macOS (M4 Pro)** | **Keel WASM (V8)** | `2.875× → 2.971× →` **`2.971× C`** | vs Node V8: `0.863× →` **`0.778×`** *(all-time low)* |

## 2. Targeted Wave 10 Improvements (W9 → W10 Warm Median)

| Benchmark | Backend | Windows (7800X3D) | Linux (i7-12700H) | macOS (M4 Pro) |
| --- | --- | --- | --- | --- |
| **`03_json_ast_utf8`** | **Keel WASM (V8)** | `109.46 → 70.03 ms` (**1.56×**) | `96.84 → 69.91 ms` (**1.39×**, `3.80× V8`) | `49.96 → 33.10 ms` (**1.51×**) |
| **`13_table_churn`** | **Keel WASM (V8)** | `89.57 → 71.93 ms` (**1.25×**, `1.38× V8`) | `98.11 → 83.72 ms` (**1.17×**, `1.57× V8`) | `39.85 → 31.62 ms` (**1.26×**, `1.36× V8`) |
| **`13_table_churn`** | **Keel JVM** | `11.36 → 9.12 ms` (**1.25×**, **`1.07× Java`**) | `16.34 → 9.91 ms` (**1.65×**, **`1.21× Java`**) | `7.19 → 5.29 ms` (**1.36×**, **`1.21× Java`**) |
| **`17_dispatch_cleanup`** | **Keel WASM (V8)** | `37.64 → 32.70 ms` (**1.15×**, `0.36× V8`) | `38.90 → 37.26 ms` (**1.04×**, `0.44× V8`) | `21.99 → 21.10 ms` (**1.04×**, `0.49× V8`) |
| **`18_http_utf8_stream`** | **Keel WASM (V8)** | `108.62 → 93.76 ms` (**1.16×**) | `88.96 → 79.31 ms` (**1.12×**) | `48.13 → 42.16 ms` (**1.14×**) |
| **`12_gc_lifecycle`** | **Keel Native** | `76.61 → 73.70 ms` (**1.04×**, `0.80× C`) | `80.41 → 66.74 ms` (**1.20×**, `0.53× C`) | `35.31 → 35.94 ms` (`0.98×`) |
| **`17_dispatch_cleanup`** | **Keel Native** | `2.95 → 2.96 ms` | `4.72 → 5.24 ms` | `8.96 → 6.83 ms` (**1.31×**, `1.35× C`) |

Key Wave 10 changes (`PR #132`–`#135` in `keellang/keel`):

- **PR #132 — Arena GC & `scoped fn` stack-arena closures**: opt-in `KEEL_GC_POLICY=arena` (optional `KEEL_GC_ARENA_MAX_BYTES`; default stays `generational`) eliminates 100% of minor/major GCs (`0`/`0`) and cut warm `03_json_ast_utf8` min latency `-25%` (`18.67 → 13.96 ms`). Generational stays default because 32 MiB L3 locality wins on 1+ GB churn (`02_gc_trees_barriers`).
- **PR #133 — JVM `13_table_churn`**: split monomorphic `tableLookup{I64,Str,Obj}` & `map*{I64,Str,Obj}`, fine-grained `KTable.sharedFlags` CoW (`6.1×` less CoW alloc on `Int->Int` overwrites), 0.50 max load factor, and FNV-1a unrolling.
- **PR #134 — WASM `13_table_churn` + `03_json_ast_utf8`**: monomorphic `Table`, flat primitive fast paths, sync JIT `Option` SROA, `OP_BR_TAG`/`OP_BR_EQ_K` switch collapse, `s.runes().len -> countRunes` fusion, and short ASCII/UTF-8 fast paths.
- **PR #135 — Native `15_loop_matrix` + `03_json_ast_utf8`**: conditional-loop `RoBounds` (`6/6` kernels, `11/11` hoisted loads `proven=1`, `-12.6%` in isolated 15-sample A/B) and `BuilderFreeze + to_string()` -> `freeze_to_string_unwrap` fusion (`-18.1%` / `-19.8%` young allocs in isolated A/B).

## 3. Full `01–17` 3-OS Warm Median Tables (ms)

All values are warm median wall times in milliseconds from the raw Wave 10 JSON datasets (`*` `18_http_utf8_stream` is Keel-only across backends and excluded from `01–17` geomeans).

### Windows amd64 — AMD Ryzen 7 7800X3D (16T) · `239/239 OK`

Tooling: Clang 23.1.7, Rust 1.90.0, Go 1.27.5, Temurin Java 25.0.5.1, .NET 11.0.101, Node v26.15.1.

| Workload | Keel Native | Keel JVM | Keel WASM | Keel CLR | C -O3 | Rust -O3 | Go | Java 25 | .NET 11 | Node V8 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `01 scalar_hash` | **6.78** | 20.63 | 25.76 | 8.57 | 5.41 | 5.65 | 7.40 | 8.16 | 8.37 | 197.38 |
| `02 gc_trees_barriers` | **34.80** | 37.23 | 74.12 | 49.34 | 123.24 | 119.80 | 54.38 | 18.55 | 49.67 | 184.86 |
| `03 json_ast_utf8` | **14.35** | 10.86 | 70.03 | 8.26 | 8.30 | 5.44 | 5.25 | 4.82 | 10.78 | 14.47 |
| `04 async_concurrency` | **2.22** | 5.64 | 28.02 | 5.95 | 2.25 | 4.65 | 2.08 | 4.51 | 11.46 | 13.71 |
| `05 nbody_f64` | **33.15** | 38.82 | 35.17 | 36.43 | 30.04 | 31.65 | 33.50 | 32.77 | 29.68 | 34.14 |
| `06 fannkuch_redux` | **10.39** | 16.20 | 37.03 | 11.70 | 8.28 | 8.24 | 9.32 | 11.16 | 9.69 | 11.05 |
| `07 ds_dijkstra_sort` | **5.70** | 12.88 | 20.64 | 12.22 | 4.37 | 5.47 | 5.68 | 7.94 | 6.41 | 24.97 |
| `08 cpu_parallel_simd` | **1.16** | 3.62 | 24.03 | 3.06 | 1.32 | 1.45 | 1.67 | 1.48 | 16.82 | 716.90 |
| `09 concurrent_heavy` | **16.02** | 20.66 | 48.53 | 46.44 | 7.99 | 23.09 | 8.82 | 6.77 | 56.10 | 35.95 |
| `10 io_bound_net_fs` | **163.65** | 241.58 | 395.99 | 208.03 | 168.75 | 141.85 | 158.46 | 162.95 | 76.49 | 214.71 |
| `11 async_heavy` | **30.83** | 43.80 | 124.05 | 49.92 | 27.14 | 23.72 | 8.90 | 11.69 | 15.96 | 42.39 |
| `12 gc_lifecycle` | **73.70** | 109.92 | 591.28 | 132.40 | 91.84 | 106.20 | 89.67 | 71.94 | 84.52 | 1211.54 |
| `13 table_churn` | **8.77** | 9.12 | 71.93 | 12.69 | 26.67 | 9.71 | 29.13 | 8.53 | 46.04 | 52.15 |
| `14 async_pipeline` | **5.31** | 11.05 | 55.06 | 17.72 | 37.32 | 46.02 | 5.18 | 14.91 | 5.39 | 14.51 |
| `15 loop_matrix` | **2.55** | 4.82 | 11.68 | 3.15 | 1.46 | 1.70 | 5.19 | 3.33 | 5.02 | 20.11 |
| `16 parallel_skew` | **1.11** | 3.09 | 43.96 | 2.54 | 0.85 | 0.81 | 1.05 | 3.69 | 2.29 | 341.54 |
| `17 dispatch_cleanup` | **2.96** | 8.78 | 32.70 | 4.18 | 1.27 | 1.37 | 2.56 | 3.79 | 3.85 | 90.74 |
| `18 http_utf8_stream*` | **9.16** | 12.02 | 93.76 | 7.48 | — | — | — | — | — | — |
| **GM 01–17 vs C** | **0.950×** | 1.643× | 5.349× | 1.548× | 1.000× | 1.058× | 0.935× | 0.989× | 1.507× | 6.648× |
| **GM 01–17 vs Rust** | **0.898×** | 1.553× | 5.055× | 1.463× | 0.945× | 1.000× | 0.884× | 0.934× | 1.425× | 6.283× |

### Linux x86_64 — Intel Core i7-12700H (20T) · `197/197 runnable OK`

Tooling: Clang 23.1.7, Rust 1.101.0, Go 1.27.5, OpenJDK 25.0.5.1, .NET 11.0.101, Node v26.15.1. (`Keel CLR` skipped: `ilasm` not installed.)

| Workload | Keel Native | Keel JVM | Keel WASM | C -O3 | Rust -O3 | Go | Java 25 | .NET 11 | Node V8 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `01 scalar_hash` | **8.00** | 21.60 | 20.39 | 5.92 | 5.51 | 7.34 | 12.52 | 10.42 | 239.56 |
| `02 gc_trees_barriers` | **54.84** | 27.46 | 73.00 | 69.64 | 62.57 | 99.78 | 16.56 | 54.56 | 199.79 |
| `03 json_ast_utf8` | **13.05** | 33.34 | 69.91 | 4.65 | 4.32 | 10.94 | 5.45 | 14.50 | 18.40 |
| `04 async_concurrency` | **2.04** | 6.61 | 29.98 | 9.62 | 20.84 | 2.08 | 7.74 | 19.69 | 10.19 |
| `05 nbody_f64` | **24.72** | 29.95 | 29.78 | 23.27 | 23.20 | 23.17 | 22.79 | 59.62 | 36.45 |
| `06 fannkuch_redux` | **11.91** | 14.80 | 31.83 | 10.13 | 10.23 | 9.86 | 14.38 | 13.06 | 17.22 |
| `07 ds_dijkstra_sort` | **9.14** | 15.61 | 23.91 | 5.54 | 7.03 | 7.22 | 8.65 | 9.84 | 22.26 |
| `08 cpu_parallel_simd` | **1.17** | 4.54 | 28.05 | 1.57 | 2.23 | 2.78 | 2.35 | 8.40 | 744.97 |
| `09 concurrent_heavy` | **14.69** | 14.68 | 50.97 | 37.54 | 110.09 | 10.42 | 18.65 | 79.06 | 33.49 |
| `10 io_bound_net_fs` | **42.40** | 42.59 | 260.16 | 11.76 | 13.50 | 24.72 | 30.66 | 14.49 | 103.61 |
| `11 async_heavy` | **8.00** | 14.40 | 125.86 | 9.05 | 5.13 | 3.72 | 5.44 | 4.73 | 12.10 |
| `12 gc_lifecycle` | **66.74** | 115.13 | 1076.84 | 125.84 | 106.34 | 105.04 | 74.92 | 90.61 | 1412.37 |
| `13 table_churn` | **11.82** | 9.91 | 83.72 | 14.59 | 8.58 | 39.77 | 8.21 | 37.29 | 53.32 |
| `14 async_pipeline` | **5.00** | 10.65 | 51.69 | 36.61 | 55.57 | 9.96 | 29.49 | 14.10 | 16.24 |
| `15 loop_matrix` | **3.18** | 5.20 | 10.28 | 1.52 | 2.16 | 6.67 | 5.12 | 6.88 | 25.61 |
| `16 parallel_skew` | **1.36** | 3.99 | 45.77 | 1.42 | 1.51 | 1.95 | 2.75 | 3.80 | 299.38 |
| `17 dispatch_cleanup` | **5.24** | 6.23 | 37.26 | 3.18 | 3.28 | 7.39 | 2.31 | 6.95 | 85.21 |
| `18 http_utf8_stream*` | **7.24** | 12.73 | 79.31 | — | — | — | — | — | — |
| **GM 01–17 vs C** | **0.919×** | 1.485× | 5.503× | 1.000× | 1.120× | 1.089× | 1.025× | 1.684× | 6.356× |
| **GM 01–17 vs Rust** | **0.821×** | 1.327× | 4.915× | 0.893× | 1.000× | 0.972× | 0.916× | 1.504× | 5.677× |

*Note*: Linux single-run `JVM 03_json_ast_utf8` hit a transient HotSpot C2 tier-4 GC pause (`33.34 ms`); steady-state isolated OpenJDK 25 runs measured `9.13 ms` vs `9.33 ms` in Wave 9 (zero regression).

### macOS arm64 — Apple M4 Pro (14T) · `185/187 runnable OK`

Tooling: Apple Clang 21.0.0, Rust 1.100.1, Go 1.27.5, OpenJDK 25.0.5.1, .NET 11.0.101, Node v26.15.1. (`Keel CLR` skipped: `ilasm` not installed. On `11_async_heavy`, peer `Java 25` timed out (`TO`) and `Node V8` exited 1 (`ERR`).)

| Workload | Keel Native | Keel JVM | Keel WASM | C -O3 | Rust -O3 | Go | Java 25 | .NET 11 | Node V8 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `01 scalar_hash` | **4.82** | 9.12 | 16.59 | 4.24 | 4.23 | 7.32 | 6.63 | 5.09 | 112.55 |
| `02 gc_trees_barriers` | **26.00** | 20.78 | 36.85 | 43.19 | 38.12 | 31.73 | 12.01 | 37.81 | 91.39 |
| `03 json_ast_utf8` | **12.46** | 8.80 | 33.10 | 6.90 | 4.66 | 4.71 | 3.71 | 8.54 | 7.26 |
| `04 async_concurrency` | **4.25** | 2.98 | 14.75 | 7.26 | 13.12 | 1.92 | 6.99 | 12.41 | 5.96 |
| `05 nbody_f64` | **16.79** | 13.02 | 13.26 | 16.16 | 16.32 | 11.82 | 12.66 | 53.05 | 16.48 |
| `06 fannkuch_redux` | **14.46** | 9.98 | 29.98 | 14.03 | 14.03 | 7.22 | 8.53 | 7.45 | 9.95 |
| `07 ds_dijkstra_sort` | **9.41** | 10.55 | 15.04 | 5.69 | 8.74 | 5.40 | 5.02 | 5.70 | 14.60 |
| `08 cpu_parallel_simd` | **1.74** | 3.01 | 16.84 | 1.79 | 1.72 | 2.58 | 1.43 | 4.98 | 347.86 |
| `09 concurrent_heavy` | **13.47** | 9.91 | 25.66 | 16.25 | 18.56 | 5.02 | 10.26 | 67.24 | 19.66 |
| `10 io_bound_net_fs` | **44.01** | 45.80 | 173.35 | 33.58 | 29.79 | 48.15 | 60.70 | 45.81 | 67.47 |
| `11 async_heavy` | **13.17** | 9.51 | 41.62 | 12.09 | 13.96 | 7.78 | TO | 8.50 | ERR |
| `12 gc_lifecycle` | **35.94** | 66.05 | 448.69 | 17.93 | 47.45 | 53.96 | 31.30 | 60.64 | 911.69 |
| `13 table_churn` | **10.83** | 5.29 | 31.62 | 11.73 | 9.00 | 18.39 | 4.39 | 27.83 | 23.19 |
| `14 async_pipeline` | **8.06** | 6.50 | 25.62 | 29.82 | 33.72 | 5.20 | 13.61 | 10.08 | 7.41 |
| `15 loop_matrix` | **4.58** | 3.49 | 6.08 | 4.33 | 4.10 | 7.70 | 6.76 | 3.89 | 25.01 |
| `16 parallel_skew` | **3.95** | 3.03 | 29.74 | 3.67 | 3.75 | 3.70 | 1.98 | 2.39 | 125.01 |
| `17 dispatch_cleanup` | **6.83** | 3.66 | 21.10 | 5.06 | 5.03 | 11.05 | 1.18 | 4.72 | 42.83 |
| `18 http_utf8_stream*` | **10.15** | 6.31 | 42.16 | — | — | — | — | — | — |
| **GM 01–17 vs C** | **1.007×** | 0.879× | 2.971× | 1.000× | 1.087× | 0.878× | 0.719× (n=16) | 1.277× | 3.785× (n=16) |
| **GM 01–17 vs Rust** | **0.926×** | 0.808× | 2.733× | 0.920× | 1.000× | 0.807× | 0.663× (n=16) | 1.174× | 3.494× (n=16) |

## 4. 3-OS Bootstrap Convergence (`00850b9`)

All 3 hosts bootstrapped cleanly from archived Wave 7.2 seeds (`847e2de`) with bit-exact `stage2.ll == stage3.ll` and `68` compiled JVM `.class` files (`javac --release 21 -g:none`). Linux and macOS produce byte-identical LLVM IR:

| Host | Target | `stage2.ll == stage3.ll` Size | SHA-256 | Total Time |
| --- | --- | ---: | --- | ---: |
| **Windows (7800X3D)** | `x86_64-windows` | `477,055,202 B` | `3a5ce112e8a44e0c0239d5094c707488acc5c32ed2b2f1165509dee49eabfdba` | `224.70s` |
| **Linux (i7-12700H)** | `x86_64-linux` | `477,055,190 B` | `5561c1cdb0dfd3c21e2457925a4497155fcb07ced23d76b21e6bea02f7297310` | `232.01s` |
| **macOS (M4 Pro)** | `arm64-macos` | `477,055,190 B` | `5561c1cdb0dfd3c21e2457925a4497155fcb07ced23d76b21e6bea02f7297310` | `129.93s` |

## 5. Harness & Raw Data

- Suite repository: **[keellang/keel-benchmarks](https://github.com/keellang/keel-benchmarks)** (`01–17` cross-language, `18` HTTP UTF-8 stream, `19` compile scale).
- See [Ecosystem, Std & Packages](./ecosystem.html) for downloads, formal proofs, and Wave 11–13 libraries.

<!-- raw -->
</article>
<!-- /raw -->
