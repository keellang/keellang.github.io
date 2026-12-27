---
title: Quiet Precision in Five Axes
description: Keel v1.4.0 (Waves 7–13 @ 3f4b244) — a GC-first, statically typed, 5-axis orthogonal programming language with a zero-OCaml self-hosted compiler (LLVM, WASM, experimental JVM & CLR), Wave 10 3-OS benchmarks (0.919×–1.007× C), 20 bundled std modules, comprehensions, #[cfg], #[derive], 5 pure-Keel packages, and 64 mechanized Rocq/Iris/CompCert/VST proofs.
nav: Home
order: 1
---

<!-- raw -->
<section class="hero">
  <div class="container hero-grid">
    <div>
      <p class="eyebrow">Keel Programming Language · v1.4.0 · Waves 7–13</p>
      <h1>Five orthogonal axes.<br />Zero OCaml.<br />Sixty-four proofs.</h1>
      <p class="hero-lead">
        Keel is a GC-first, statically typed, immutable-by-default programming language designed
        to eliminate overlapping mechanisms. Latest <code>v1.4.0</code> plus Waves 7–13
        (<code>main @ 3f4b244</code>) ship Native ABI v2, 128-bit portable SIMD, opt-in
        <code>KEEL_GC_POLICY=arena</code>, Wave 10 3-OS Native <code>01–17</code> geomeans of
        <strong>0.950× C</strong> (Win) / <strong>0.919× C</strong> (Linux) /
        <strong>1.007× C</strong> (macOS), 20 bundled <code>std</code> modules, list/map
        comprehensions, <code>#[cfg]</code> and <code>#[derive]</code>, and 5 pure-Keel
        <code>packages/</code> — self-hosted with per-host byte-identical
        <code>stage2 == stage3</code> convergence on Windows, macOS, and Linux.
      </p>
      <div class="hero-actions">
        <a class="btn btn-primary" href="#playground">Try in Playground</a>
        <a class="btn btn-secondary" href="https://github.com/keellang/keel/releases/tag/v1.4.0">Download v1.4.0</a>
        <a class="btn btn-quiet" href="./benchmarks.html">Wave 10 Benchmarks →</a>
      </div>
    </div>

    <div class="hero-stage">
      <div class="hero-mascot-wrap">
        <img
          class="hero-mascot"
          src="./assets/mascot.png"
          alt="Keel Albatross Mascot"
          width="960"
          height="670"
        />
      </div>
      <div class="ink-tablet" aria-label="Keel example program">
        <div class="ink-tablet-bar">
          <span>vault.keel</span>
          <span class="ink-tablet-tag">Core v1.4 · / {}</span>
        </div>
<!-- /raw -->

```keel
#[derive(Eq, Hashable, Show, Lenses)]
pub record Point(x: Int, y: Int)

pub fn even_squares(xs: List[Int]) -> List[Int] / {} =
  [x * x for x in xs if x % 2 == 0]

pub fn positive(n: Int)
    -> Result[Int, String] / {} =
  if n > 0 { .Ok(n) }
  else { .Err("non-positive") }

pub fn sum_even(xs: List[Int]) -> Int / {} {
  let mut acc = 0
  even_squares(xs).for_each(x => { acc = acc + x })
  acc
}
```

<!-- raw -->
      </div>
    </div>
  </div>
</section>

<section class="ledger-strip" aria-label="Verified v1.4.0 and Wave 7-13 metrics">
  <div class="container ledger-grid">
    <div class="ledger-item">
      <div class="ledger-value">64 / 64</div>
      <div class="ledger-label">Rocq 9.1 · Iris 4.5 · VST theorems (0 Admitted)</div>
    </div>
    <div class="ledger-item">
      <div class="ledger-value">0.919–1.007× C</div>
      <div class="ledger-label">Wave 10 Native 01–17 geomean (Linux · Win · Mac)</div>
    </div>
    <div class="ledger-item">
      <div class="ledger-value">20 std · 5 pkgs</div>
      <div class="ledger-label">Wave 11–13 pure-Keel modules &amp; workspace packages</div>
    </div>
    <div class="ledger-item">
      <div class="ledger-value">0% OCaml</div>
      <div class="ledger-label">Per-host stage2 == stage3 fixed point (Win · Mac · Linux)</div>
    </div>
  </div>
</section>

<section class="band" id="axes">
  <div class="container">
    <div class="section-head">
      <div>
        <p class="eyebrow">Architecture</p>
        <h2>Five strictly orthogonal axes</h2>
        <p>Every language feature belongs to exactly one axis, with uniform laws across every type and zero redundant abstractions.</p>
      </div>
      <a href="./tour.html">Explore full tour →</a>
    </div>

    <div class="axes-list">
      <article class="axis-card">
        <span class="axis-num">AXIS 01</span>
        <h3>Data &amp; Scope</h3>
        <p>Fixed-arity tuples, immutable nominal <code>record</code> and <code>enum</code>, restricted shared mutable <code>class</code> (<code>/ Mut</code>), and second-class <code>scoped</code> handles (<code>scoped mut</code>, <code>ByteSlice</code>, <code>MutexGuard</code>, <code>scoped fn</code>).</p>
      </article>
      <article class="axis-card">
        <span class="axis-num">AXIS 02</span>
        <h3>Capabilities</h3>
        <p>A linear two-predicate chain — <code>Data ⊂ Sendable ⊂ Any Type</code> — governing deep immutability, parallel safety, and cross-task channel transfer with zero predicate creep.</p>
      </article>
      <article class="axis-card">
        <span class="axis-num">AXIS 03</span>
        <h3>Effects &amp; Control</h3>
        <p>One effect row <code>/ {IO, Async, Mut, e}</code>, explicit <code>await</code>, <code>Result</code>/<code>Option</code>/<code>?</code>, LIFO <code>defer</code>, structured cancellation via <code>async.scope</code>, <code>panic</code>/<code>recover</code>, and constant-stack <code>trampoline</code>.</p>
      </article>
      <article class="axis-card">
        <span class="axis-num">AXIS 04</span>
        <h3>Abstraction</h3>
        <p>Package-internal inference with explicit <code>pub</code> boundaries, contextual <code>opaque</code> nominal types, generics, nominal <code>interface</code> + explicit <code>witness</code> (<code>using:</code>), lexical <code>import extension</code>, and lexical <code>unsafe</code>.</p>
      </article>
      <article class="axis-card">
        <span class="axis-num">AXIS 05</span>
        <h3>Execution &amp; Meta</h3>
        <p>Bounded CTFE <code>const</code>, <code>#[cfg(...)]</code> / <code>#[derive(...)]</code>, and a single-lowering Semantic Verified SSA IR (<code>pub opaque enum Verified</code>) with Z3-validated pure optimizations targeting LLVM, WASM, JVM, and CLR.</p>
      </article>
      <article class="axis-card axis-card-ethos">
        <span class="axis-num">RESTRAINT</span>
        <h3>Excluded by Design</h3>
        <p>No lifetime-polymorphic borrow checker, no HKT monad stacks, no implicit DSL receivers, and no operator overloading — every guarantee stays inspectable and small.</p>
      </article>
    </div>
  </div>
</section>

<section class="band band-tinted" id="waves">
  <div class="container">
    <div class="section-head">
      <div>
        <p class="eyebrow">Waves 7–13 · main @ 3f4b244</p>
        <h2>Recent milestones (v1.4.0 &amp; Waves 7–13)</h2>
        <p>Hardened verification, cross-OS performance parity, a broader bundled <code>std</code>, ergonomic surface sugar, and zero-FFI core packages.</p>
      </div>
      <a href="./benchmarks.html">View full Wave 10 data →</a>
    </div>

    <div class="axes-list">
      <article class="axis-card">
        <span class="axis-num">WAVES 7–10</span>
        <h3>Performance, Arena &amp; Guards</h3>
        <p>Wave 10 verified <strong>621/623</strong> runnable rows (0 Keel failures, 0 checksum mismatches) across 3 OSes, shipping <code>KEEL_GC_POLICY=arena</code>, <code>scoped fn</code> stack-arena closures, <code>lint_guards.py</code> (<code>LG-001</code>–<code>LG-019</code>), ASan/UBSan/TSan CI, and <strong>64/64</strong> mechanized proofs.</p>
      </article>
      <article class="axis-card">
        <span class="axis-num">WAVE 11</span>
        <h3>Expanded <code>std</code> (20 Modules)</h3>
        <p>Added pure-Keel <code>std.str</code>, <code>std.fmt</code>, <code>std.math</code>, <code>std.rand</code>, <code>std.time</code>, <code>std.codec</code>, <code>std.algo</code>, and <code>std.url</code> — alongside Wave 12 <code>std.optics</code> and <code>std.lazy</code>, all re-exported from <code>std.lib</code>.</p>
      </article>
      <article class="axis-card">
        <span class="axis-num">WAVE 12</span>
        <h3>Surface Ergonomics</h3>
        <p>List and map comprehensions (<code>[x * x for x in xs if ...]</code>, <code>{k: v for ...}</code>), <code>#[cfg(...)]</code> conditional compilation, and <code>#[derive(Eq, Hashable, Show, Lenses)]</code> — desugaring cleanly onto the 5-Axis Core.</p>
      </article>
      <article class="axis-card">
        <span class="axis-num">WAVE 13</span>
        <h3>Pure-Keel <code>packages/</code></h3>
        <p>Five zero-FFI workspace packages inside <code>keellang/keel</code>: <code>keel_json</code> (RFC 8259 + Pointer), <code>keel_crypto</code> (SHA-256/HMAC/PBKDF2/BLAKE2b), <code>keel_regex</code> (linear-time PikeVM), <code>keel_toml</code> (TOML 1.0), and <code>keel_csv</code> (RFC 4180 CSV/TSV).</p>
      </article>
    </div>
  </div>
</section>

<section class="band" id="playground">
  <div class="container">
    <div class="section-head">
      <div>
        <p class="eyebrow">Live Compiler · wasm32-wasip1</p>
        <h2>Try Keel right in your browser</h2>
        <p>Compiled locally in a Web Worker by Keel’s own self-hosted compiler (<code>keel_compiler.wasm</code> from <code>keel-playground v1.0.0</code>) — zero server execution, 15 interactive examples, REPL, and live IR / LLVM / WAT / AST inspection.</p>
      </div>
      <a href="./playground/" target="_blank" rel="noopener">Open full-screen Playground ↗</a>
    </div>

    <div class="playground-shell">
      <div class="playground-chrome">
        <span class="playground-chrome-title">
          <span class="dot-seiji" aria-hidden="true"></span>
          <span>keel-playground v1.0.0 · self-hosted wasm32-wasip1 · client-only sandbox</span>
        </span>
        <a href="./playground/">Full viewport ↗</a>
      </div>
      <iframe
        class="playground-frame"
        src="./playground/index.html"
        title="Keel Interactive Browser Playground"
        loading="lazy"
      ></iframe>
    </div>
  </div>
</section>

<section class="band band-tinted" id="ecosystem">
  <div class="container">
    <div class="section-head">
      <div>
        <p class="eyebrow">Repositories</p>
        <h2>Core compiler &amp; focused ecosystem</h2>
        <p>Core stays lean — language, compiler, runtime, formal proofs, bundled <code>std</code> (20 modules), and 5 pure-Keel <code>packages/</code> — while formatter, LSP, linter, Playground, and packaging live in dedicated single-responsibility repositories.</p>
        <p class="eco-map">The wider map includes <code>keel-web</code>, <code>keel-contract</code>, <code>keel-ssg</code>, <code>keel-benchmarks</code> (19 workloads × 3 OSes), and package feeds <code>homebrew-tap</code>, <code>scoop-bucket</code>, and <code>keel-aur</code>.</p>
      </div>
      <a href="./ecosystem.html">Downloads &amp; verification details →</a>
    </div>

    <div class="eco-grid">
      <a class="eco-card" href="https://github.com/keellang/keel">
        <div class="eco-card-top">
          <span class="eco-name">keellang/keel</span>
          <span class="eco-tag">v1.4.0</span>
        </div>
        <p class="eco-desc">Core language, self-hosted compiler, Native ABI v2 runtime with 128-bit SIMD &amp; opt-in arena GC, JVM &amp; CLR backends, 20 <code>std</code> modules, 5 <code>packages/</code>, and 64 Rocq/Iris/VST proofs.</p>
      </a>
      <a class="eco-card" href="https://github.com/keellang/keel-fmt">
        <div class="eco-card-top">
          <span class="eco-name">keellang/keel-fmt</span>
          <span class="eco-tag">v1.0.0</span>
        </div>
        <p class="eco-desc">Official source formatter (<code>keel fmt</code>), shipped as its own single-responsibility repository.</p>
      </a>
      <a class="eco-card" href="https://github.com/keellang/keel-lsp">
        <div class="eco-card-top">
          <span class="eco-name">keellang/keel-lsp</span>
          <span class="eco-tag">v1.0.0</span>
        </div>
        <p class="eco-desc">Official Language Server (<code>keel lsp</code> / <code>keel-lsp</code>) with incremental diagnostics and navigation.</p>
      </a>
      <a class="eco-card" href="https://github.com/keellang/keel-lint">
        <div class="eco-card-top">
          <span class="eco-name">keellang/keel-lint</span>
          <span class="eco-tag">v1.0.0</span>
        </div>
        <p class="eco-desc">Official linter (<code>keel lint</code>) with idiom and correctness rules for Keel codebases.</p>
      </a>
      <a class="eco-card" href="https://github.com/keellang/keel-vscode">
        <div class="eco-card-top">
          <span class="eco-name">keellang/keel-vscode</span>
          <span class="eco-tag">v1.2.1</span>
        </div>
        <p class="eco-desc">VS Code / Cursor / Open VSX extension bundling <code>keel-lsp</code>, <code>keel-fmt</code>, and the debugger.</p>
      </a>
      <a class="eco-card" href="https://github.com/keellang/keel-playground">
        <div class="eco-card-top">
          <span class="eco-name">keellang/keel-playground</span>
          <span class="eco-tag">v1.0.0</span>
        </div>
        <p class="eco-desc">Self-hosted <code>wasm32-wasip1</code> Browser Playground — single source of truth for this site’s embedded compiler.</p>
      </a>
    </div>
  </div>
</section>

<section class="band" id="identity">
  <div class="container">
    <div class="section-head">
      <div>
        <p class="eyebrow">Identity &amp; Craft</p>
        <h2>Logo &amp; Mascot</h2>
        <p>Drawn in warm sumi ink, seiji celadon, and bengara terracotta — echoing Japanese timber joinery and long-range oceanic flight.</p>
      </div>
      <div class="swatch-row" aria-label="Keel brand palette">
        <span class="swatch"><i style="background:#252320"></i>Sumi</span>
        <span class="swatch"><i style="background:#7c9891"></i>Seiji</span>
        <span class="swatch"><i style="background:#c45d3e"></i>Bengara</span>
        <span class="swatch"><i style="background:#f4efe6"></i>Washi</span>
      </div>
    </div>

    <div class="brand-grid">
      <figure class="brand-plate">
        <div class="brand-stage brand-stage-split">
          <div class="brand-tile brand-tile-light">
            <img src="./assets/logo.svg" alt="Keel Enso Mon Logo (Light)" width="112" height="112" />
          </div>
          <div class="brand-tile brand-tile-dark">
            <img src="./assets/logo-dark.svg" alt="Keel Enso Mon Logo (Dark)" width="112" height="112" />
          </div>
        </div>
        <figcaption class="brand-caption">
          <div>
            <strong>Keel Enso Mon</strong>
            <p>Open kamon circle framing timber keel K-joinery.</p>
          </div>
          <div class="brand-links">
            <a href="./assets/logo.svg">SVG (Light)</a>
            <a href="./assets/logo-dark.svg">SVG (Dark)</a>
          </div>
        </figcaption>
      </figure>

      <figure class="brand-plate">
        <div class="brand-stage brand-stage-mascot">
          <img src="./assets/mascot.png" alt="Keel Albatross Mascot" width="240" height="168" />
        </div>
        <figcaption class="brand-caption">
          <div>
            <strong>Keel Albatross</strong>
            <p>Steady long-haul flight with minimal effort — our language mascot.</p>
          </div>
          <div class="brand-links">
            <a href="./assets/mascot.png">PNG (960×670)</a>
          </div>
        </figcaption>
      </figure>
    </div>
  </div>
</section>
<!-- /raw -->
