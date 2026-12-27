# keellang.github.io

Official website and interactive browser Playground for the **[Keel](https://github.com/keellang/keel)** programming language, published at **[https://keellang.github.io](https://keellang.github.io)**.

## Keel v1.4.0 & Waves 7–13 (`main @ 3f4b244`)

- **Wave 10 3-OS Benchmarks (`01–18`, `keellang/keel @ 00850b9`)**: `621/623` runnable rows OK (`0` Keel failures, `0` checksum mismatches across all Keel backends). On `01–17`, Keel Native hits **`0.950× C`** on Windows (7800X3D), **`0.919× C`** on Linux (i7-12700H), and **`1.007× C`** on macOS (M4 Pro) — beating Rust (`0.898×` / `0.821×` / `0.926×`) on all three OSes.
- **Native ABI v2, 128-bit SIMD & Arena GC**: inline bump-pointer nursery, unboxed numeric arrays, opt-in `KEEL_GC_POLICY=arena`, `scoped fn` stack-arena closures, `RoBounds` loop proofs, and `freeze_to_string` fusion.
- **Wave 11 & Wave 12 `std` (20 modules)**: adds `str`, `fmt`, `math`, `rand`, `time`, `codec`, `algo`, `url`, `optics`, and `lazy` alongside the core 10 modules, all re-exported from `std.lib`.
- **Wave 12 Syntax**: list and map comprehensions, `#[cfg(...)]` conditional compilation, and `#[derive(Eq, Hashable, Show, Lenses)]`.
- **Wave 13 Pure-Keel `packages/`**: zero-FFI `keel_json`, `keel_crypto`, `keel_regex`, `keel_toml`, and `keel_csv`.
- **Formal Verification & Tooling**: **64 / 64** exported Rocq/Iris/CompCert/VST proofs (`Admitted = 0`, 0 unapproved axioms), `lint_guards.py` (`LG-001`–`LG-019`), ASan/UBSan/TSan CI, and experimental JVM & .NET CLR backends alongside Native LLVM and WebAssembly.

## Ecosystem

- `keellang/keel` (v1.4.0 · `main @ 3f4b244`) — core language, compiler, runtime, 64 proofs, 20 `std` modules, 5 `packages/`
- `keellang/keel-fmt` (v1.0.0) — official formatter (`keel fmt`)
- `keellang/keel-lsp` (v1.0.0) — official Language Server (`keel lsp` / `keel-lsp`)
- `keellang/keel-lint` (v1.0.0) — official linter (`keel lint`)
- `keellang/keel-playground` (v1.0.0) — self-hosted `wasm32-wasip1` browser Playground
- `keellang/keel-vscode` (v1.2.1) — VS Code / Cursor / Open VSX extension with LSP, formatter, and debugger
- `keellang/keel-web`, `keellang/keel-contract`, `keellang/keel-ssg`, `keellang/keel-benchmarks` (19 workloads × 3 OSes)
- Package managers: `homebrew-tap`, `scoop-bucket`, and `keel-aur` ship `keel`; official plugins (`keel-fmt`, `keel-lsp`, `keel-lint`) install via `keel install --git ...`

Generated entirely by **[`keel-ssg`](https://github.com/keellang/keel-ssg)** — a pure-Keel static page generator written and compiled in Keel.

## Rebuild Locally

```sh
keel-ssg build site .
```

- `site/content/*.md` — Markdown pages with front-matter (`index.md`, `tour.md`, `benchmarks.md`, `ecosystem.md`)
- `site/templates/base.html` — Wabi-sabi editorial layout template
- `site/static/` — Stylesheet, Keel Enso Mon brand assets, and self-hosted `wasm32-wasip1` Playground

## License

MIT + NO CLAUDE License (MITNC-1.0, `LicenseRef-MITNC-1.0`) — see [LICENSE](LICENSE).
