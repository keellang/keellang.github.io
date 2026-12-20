---
title: Quiet Precision in Five Axes
description: Keel v1.0.0 — a GC-first, statically typed, 5-axis orthogonal programming language with a zero-OCaml self-hosted compiler (LLVM + WASM) and 58 mechanized Rocq/Iris/VST proofs.
nav: Home
order: 1
---

<!-- raw -->
<section class="hero">
  <div class="container hero-grid">
    <div>
      <p class="eyebrow">Keel Programming Language · v1.0.0</p>
      <h1>Five orthogonal axes.<br />Zero OCaml.<br />Fifty-eight proofs.</h1>
      <p class="hero-lead">
        Keel is a GC-first, statically typed, immutable-by-default programming language designed
        to eliminate overlapping mechanisms. One verified SSA pipeline compiles to Native LLVM and
        WebAssembly, self-hosted to a byte-identical fixed point across Windows, macOS, and Linux.
      </p>
      <div class="hero-actions">
        <a class="btn btn-primary" href="#playground">Try in Playground</a>
        <a class="btn btn-secondary" href="https://github.com/keellang/keel/releases/tag/v1.0.0">Download v1.0.0</a>
        <a class="btn btn-quiet" href="./tour.html">Read the 5-Axis Tour →</a>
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
          <span class="ink-tablet-tag">Core v1.0 · / {}</span>
        </div>
        <pre><code class="language-keel">pub opaque record Positive(value: Int) {
  pub fn inc(self) -> Positive / {} =
    self.copy(value = self.value + 1)
  pub fn raw(self) -> Int / {} = self.value
}

pub fn positive(n: Int)
    -> Result[Positive, String] / {} =
  if n > 0 { .Ok(Positive(n)) }
  else { .Err("non-positive") }

pub fn sum_even(xs: List[Int]) -> Int / {} {
  let picked = List[Int].build { out =>
    xs.for_each(x => if x % 2 == 0 { out.push(x) })
  }
  picked |> (ys => ys.fold(0, (acc, x) => acc + x))
}</code></pre>
      </div>
    </div>
  </div>
</section>

<section class="ledger-strip" aria-label="Verified v1.0.0 metrics">
  <div class="container ledger-grid">
    <div class="ledger-item">
      <div class="ledger-value">58 / 58</div>
      <div class="ledger-label">Rocq 9.1 · Iris 4.5 · VST theorems (0 Admitted)</div>
    </div>
    <div class="ledger-item">
      <div class="ledger-value">0% OCaml</div>
      <div class="ledger-label">3-stage fixed point identical on Win · Mac · Linux</div>
    </div>
    <div class="ledger-item">
      <div class="ledger-value">ABI v1</div>
      <div class="ledger-label">Locked C11/C++17 FFI, KMI1 &amp; WASM ABI v3</div>
    </div>
    <div class="ledger-item">
      <div class="ledger-value">5 Axes</div>
      <div class="ledger-label">Linear Data ⊂ Sendable · 3 Uniform Laws of scoped</div>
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
        <p>Bounded CTFE <code>const</code> and a single-lowering Semantic Verified SSA IR (<code>pub opaque enum Verified</code>) with Z3-validated pure optimizations targeting Native LLVM and WebAssembly.</p>
      </article>
      <article class="axis-card axis-card-ethos">
        <span class="axis-num">RESTRAINT</span>
        <h3>Excluded by Design</h3>
        <p>No lifetime-polymorphic borrow checker, no HKT monad stacks, no implicit DSL receivers, and no operator overloading — every guarantee stays inspectable and small.</p>
      </article>
    </div>
  </div>
</section>

<section class="band band-tinted" id="playground">
  <div class="container">
    <div class="section-head">
      <div>
        <p class="eyebrow">Live Compiler · wasm32-wasip1</p>
        <h2>Run Keel v1.0.0 right in your browser</h2>
        <p>Compiled locally in a Web Worker by Keel’s own self-hosted compiler (<code>keel_compiler.wasm</code>) — zero server execution, 15 interactive examples, REPL, and live IR / LLVM / WAT / AST inspection.</p>
      </div>
      <a href="./playground/" target="_blank" rel="noopener">Open full-screen Playground ↗</a>
    </div>

    <div class="playground-shell">
      <div class="playground-chrome">
        <span class="playground-chrome-title">
          <span class="dot-seiji" aria-hidden="true"></span>
          <span>keel 1.0.0 · self-hosted wasm32-wasip1 · client-only sandbox</span>
        </span>
        <a href="./playground/">Full viewport ↗</a>
      </div>
      <iframe
        class="playground-frame"
        src="./playground/index.html"
        title="Keel v1.0.0 Interactive Browser Playground"
        loading="lazy"
      ></iframe>
    </div>
  </div>
</section>

<section class="band" id="ecosystem">
  <div class="container">
    <div class="section-head">
      <div>
        <p class="eyebrow">Repositories</p>
        <h2>Core compiler &amp; focused ecosystem</h2>
        <p>Core stays lean — language, self-hosted compiler, runtime, formal proofs, Playground, and bundled <code>std</code> — while companion tools live in dedicated repositories.</p>
      </div>
      <a href="./ecosystem.html">Downloads &amp; verification details →</a>
    </div>

    <div class="eco-grid">
      <a class="eco-card" href="https://github.com/keellang/keel">
        <div class="eco-card-top">
          <span class="eco-name">keellang/keel</span>
          <span class="eco-tag">v1.0.0</span>
        </div>
        <p class="eco-desc">Self-hosted compiler, C11 generational GC runtime, OS async reactor (kqueue/epoll/IOCP), bundled <code>std</code>, Playground, and 58 Rocq/Iris/VST proofs.</p>
      </a>
      <a class="eco-card" href="https://github.com/keellang/keel-ssg">
        <div class="eco-card-top">
          <span class="eco-name">keellang/keel-ssg</span>
          <span class="eco-tag">v0.1.0</span>
        </div>
        <p class="eco-desc">Pure-Keel static page generator (Markdown, front-matter, safe templating) dogfooded to generate this very website.</p>
      </a>
      <a class="eco-card" href="https://github.com/keellang/keel-web">
        <div class="eco-card-top">
          <span class="eco-name">keellang/keel-web</span>
          <span class="eco-tag">v0.1.0</span>
        </div>
        <p class="eco-desc">Pure-Keel web framework built on <code>std.http</code> &amp; <code>std.net</code>: RFC 8259 JSON, router, onion middleware, and in-memory test client.</p>
      </a>
      <a class="eco-card" href="https://github.com/keellang/keel-contract">
        <div class="eco-card-top">
          <span class="eco-name">keellang/keel-contract</span>
          <span class="eco-tag">v0.1.0</span>
        </div>
        <p class="eco-desc">Out-of-core interface &amp; dirty-boundary checker with Z3-backed <code>opaque</code> legal-representation invariant proofs.</p>
      </a>
      <a class="eco-card" href="https://github.com/keellang/keel-vscode">
        <div class="eco-card-top">
          <span class="eco-name">keellang/keel-vscode</span>
          <span class="eco-tag">v1.0.0</span>
        </div>
        <p class="eco-desc">TextMate syntax highlighting, bracket configuration, and built-in incremental Workspace LSP (<code>keel lsp</code>) for VS Code &amp; Cursor.</p>
      </a>
      <a class="eco-card" href="https://github.com/keellang/keel-benchmarks">
        <div class="eco-card-top">
          <span class="eco-name">keellang/keel-benchmarks</span>
          <span class="eco-tag">v1.0.0</span>
        </div>
        <p class="eco-desc">7-benchmark × 3-OS cross-language comparison against C, Rust, Go, Java/GraalVM, C# NativeAOT, Node.js, OCaml, and Haskell.</p>
      </a>
    </div>
  </div>
</section>

<section class="band band-tinted" id="identity">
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
