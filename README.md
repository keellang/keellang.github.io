# keellang.github.io

Official website and interactive browser Playground for the **[Keel](https://github.com/keellang/keel)** programming language, published at **[https://keellang.github.io](https://keellang.github.io)**.
## Keel v1.2.0

Native ABI v2 adds an inline bump-pointer nursery and unboxed numeric arrays, with 128-bit portable SIMD and Wave 1–4 performance optimizations across four targets (unlocking workloads `10`/`11` on Native, JVM JDK 21 / API 34, .NET 10/11 CoreCLR, and WASM). Cargo-style plugins provide `keel install`, `keel --list`, `keel fmt`, `keel lsp`, and `keel lint`; `-j` / `--jobs` enables deterministic DAG-wave parallel compilation. Experimental JVM and .NET CLR backends join Native LLVM and WebAssembly. The release includes 59 machine-checked Rocq/Iris/CompCert/VST proofs with `Admitted = 0`.

## Ecosystem

- `keellang/keel` (v1.2.0) — core language, compiler, runtime, formal proofs, bundled `std`
- `keellang/keel-fmt` (v1.0.0) — official formatter (`keel fmt`)
- `keellang/keel-lsp` (v1.0.0) — official Language Server (`keel lsp` / `keel-lsp`)
- `keellang/keel-lint` (v1.0.0) — official linter (`keel lint`)
- `keellang/keel-playground` (v1.0.0) — self-hosted `wasm32-wasip1` browser Playground
- `keellang/keel-vscode` (v1.2.1) — VS Code / Cursor / Open VSX extension with LSP, formatter, and debugger
- `keellang/keel-web`, `keellang/keel-contract`, `keellang/keel-ssg`, `keellang/keel-benchmarks` (11 workloads × 3 OSes)
- Package managers: `homebrew-tap`, `scoop-bucket`, and `keel-aur` ship `keel`; official plugins (`keel-fmt`, `keel-lsp`, `keel-lint`) install via `keel install --git ...`

Generated entirely by **[`keel-ssg`](https://github.com/keellang/keel-ssg)** — a pure-Keel static page generator written and compiled in Keel v1.2.0.

## Rebuild Locally

```sh
keel-ssg build site .
```

- `site/content/*.md` — Markdown pages with front-matter (`index.md`, `tour.md`, `ecosystem.md`)
- `site/templates/base.html` — Wabi-sabi editorial layout template
- `site/static/` — Stylesheet, Keel Enso Mon brand assets, and self-hosted `wasm32-wasip1` Playground

## License

MIT + NO CLAUDE License (MITNC-1.0, `LicenseRef-MITNC-1.0`) — see [LICENSE](LICENSE).
