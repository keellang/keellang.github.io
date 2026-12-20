# keellang.github.io

Official website and interactive browser Playground for the **[Keel](https://github.com/keellang/keel)** programming language, published at **[https://keellang.github.io](https://keellang.github.io)**.

Generated entirely by **[`keel-ssg`](https://github.com/keellang/keel-ssg)** — a pure-Keel static page generator written and compiled in Keel v1.0.0.

## Rebuild Locally

```sh
keel-ssg build site .
```

- `site/content/*.md` — Markdown pages with front-matter (`index.md`, `tour.md`, `ecosystem.md`)
- `site/templates/base.html` — Wabi-sabi editorial layout template
- `site/static/` — Stylesheet, Keel Enso Mon brand assets, and self-hosted `wasm32-wasip1` Playground

## License

MIT — see [LICENSE](LICENSE).
