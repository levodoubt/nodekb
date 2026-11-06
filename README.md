# NodeKB — Markdown-native, node-based knowledge base

**Your Markdown files are the database.** NodeKB turns a directory of Markdown into an addressable node graph: no database, no sync step, no duplicated state. It gives agents (MCP) and humans (CLI + a zero-dependency local WebUI) a full read/write/search/diag tool surface, sharing the same `.nodekb` library and semantics as the Node plugin [project-node-memory](../dsh-nodekb/) (DSH plugin v1.5.19).

[中文说明](README_CN.md)

---

## Why

When project memory grows past a single file, agents end up reading whole documents to find one value — and values get copy-pasted until they drift apart. NodeKB keeps the text in Markdown only, gives every block a stable address (`TID`), and renders references on demand:

- **Bounded reads** — read one node, one subtree, or one section; over-long output is truncated at a line boundary with a continuation offset.
- **Single source of truth** — a fact is defined once (`<tscl>` definition) and referenced with `[[tscl="…"]]`; structure references use `[[node="…"]]` (a link, never a copy).
- **Verifiable structure** — three-tier `diag` (errors / warnings / advice) reports dangling references, cycles, duplicate IDs and content drift before they bite.
- **Guarded writes** — `kb_write` validates TIDs and tag syntax before touching disk (four silent-corruption guards), then self-checks and auto-snapshots.

## Design baseline

- **Library root = `.nodekb/` inside a skill folder**; every Markdown file below it is parsed recursively — arbitrary directory layouts and custom types work out of the box.
- **Write through tools**: `kb_init` scaffolds → `kb_write` (append / replace / create / node) → `kb_diag`; editing Markdown directly also works (picked up on the next read), but bypasses validation.
- **Every piece of text is a node**: explicit `<node>` blocks and implicit `##` sections are first-class.
- **Zero third-party dependencies** (`http.server`, `subprocess`, `re`, `json` only).

## Requirements

- Python **3.10+**
- `git` on `PATH` (optional — version control silently degrades to read-only if missing)

## Quick start

```bash
# Register a library (creates <skill-dir>/.nodekb and initializes embedded git)
python -m kb register mykb /path/to/skill-dir

# Read a node, a subtree, a table of contents, or raw metadata
python -m kb read root            --kb mykb
python -m kb read index:entry     --kb mykb --node
python -m kb read doc             --kb mykb --toc
python -m kb read fact:modid      --kb mykb --raw

# Search (natural language works; CJK is indexed with 2-grams)
python -m kb search "proxy port"  --kb mykb --json

# Self-check
python -m kb diag                 --kb mykb
```

`--lib <skill-dir | .nodekb>` works anywhere `--kb <name>` does, for one-off libraries.

## Node model

```
.nodekb/                     ← library root (tid = root)
├── doc/                     ← folder node   (type=doc, parent=root)
│   ├── 01.md                ← file node     (tid=doc:01, parent=doc)
│   │   ├── <node name="a">  ← first <node> = file root (parent = file node)
│   │   │   └── <node name="b">  ← b.parent defaults to a
│   │   └── ## Overview      ← implicit section (parent defaults to file root)
└── ModelInfo/               ← custom folder → type=modelinfo
```

**Defaults**: `type` falls back to the folder name; `parent` falls back to the first `<node>` in the file, otherwise the file node. Section IDs prefer an explicit number (`## 3.1` → `:3.1`) and otherwise use an ordinal.

**Transclusion**: `[[TID]]` inlines any node when rendering. Referencing a **file/folder** expands its whole subtree; referencing an explicit `<node>` inlines only that atom. Cycles raise an error with the source location; dangling references are kept verbatim and reported by `diag`.

## CLI

```
read   <tid> [--node] [--toc] [--raw] [--json] [--maxlen N] [--kb NAME | --lib PATH]
search <query> [--type T] [--limit N] [--offset N] [--snippet N] [--json] [--kb …]
diag   [--strict] [--kb …]
dump   --out <dir> [--kb …]
register <name> <skill-dir>
list   [--json]
vcs    init|status|commit [--msg TEXT] [--kb …]
webui  [--host 127.0.0.1] [--port 8666]
```

- **read** — renders the subtree with references expanded. `--maxlen` (default 50000) guards against blowing up an agent's context; `0` disables the guard.
- **search** — live 2-gram inverted index with multi-term weighting and a LIKE fallback. Hits return a **stable `tid`** (positional section IDs are lifted to their file/anchor node), the actual `ref`, a `positional` flag, and a snippet that preserves newlines and indentation.
- **diag** — structural errors (dangling / positional references, cycles, orphans, duplicate IDs) fail with exit code 2; drift warnings (cross-node duplicate blocks, duplicated lines within a node) are reported separately and only fail under `--strict`. Boilerplate such as navigation lines, link-only blocks and parameter lists is ignored; per-library exemptions go in `.nodekb/diag_ignore.json`.

## MCP (agent integration)

Run one stdio MCP server for all libraries; pick a target library with `kb`:

```json
{
  "mcpServers": {
    "nodekb": {
      "command": "python",
      "args": ["/absolute/path/to/nodekb/run_mcp.py"],
      "env": { "PYTHONIOENCODING": "utf-8" }
    }
  }
}
```

Tools (10, aligned field-by-field with the Node plugin; `kb` accepts a name **or** a path): `kb_list`, `kb_read` (`mode` / `offset` / `limit` / `find` / `depth` / `maxlen`, over-limit truncates with a continuation offset), `kb_search` (`lines` hits), `kb_diag` (three tiers, `format="json"` never throws), `kb_backlinks`, `kb_write` (four modes + guards + post-write diag), `kb_rename` (reference rewriting + final diag), `kb_init` (idempotent scaffold), `kb_register` (register only), `kb_vcs_status`.

Typical flow: `kb_list` → `kb_search(kb=…, query=…)` → `kb_read(kb=…, target=…)`; to record knowledge: `kb_init` → `kb_write` → `kb_diag`.

Registry lookup order (first wins): in-package `kb_registry.json` → `<cwd>/kb_registry.json` → `<cwd>/.nodekb/kb_registry.json` → `~/.dsh/nodekb/registry.json` (read-only compat with DSH plugin registrations). `kb_register` writes `<cwd>/kb_registry.json` (safe to commit); the in-package registry contains machine-local absolute paths — do not commit it.

## Embedded version control

- The repository root is the `.nodekb/` directory itself — only knowledge is versioned, never the surrounding skill folder.
- `kb_init` initializes it automatically; existing libraries need one `kb vcs init`.
- **Auto-snapshot**: after every parse (read/search/diag/WebUI), pending changes are committed as `autosnap: N change(s)`. Writes/renames snapshot again through the caller and report it.
- **Guards**: `is_repo` compares `git rev-parse --show-toplevel` with the library dir itself (never matches a parent repo), and auto-snapshot/init only runs when the directory is literally named `.nodekb`.
- A post-write diag with errors skips the snapshot (broken states never enter history).
- `kb vcs status` shows the last commit and pending changes; `kb vcs log` shows the last N; `kb vcs commit --msg …` records a meaningful message.
- Missing `git`, or a directory that is not a repository, is a silent no-op.

## WebUI

```bash
python -m kb webui          # http://127.0.0.1:8666/
```

A read-only, single-page UI with inline CSS/JS (no CDN, works offline):

- **Left-to-right tree** (parents left, children right) computed deterministically — no animation callbacks involved.
- Boxed nodes: dark fill, type-colored outline, node `name` inside (up to 50 characters).
- Outside each box, top-left: a small label with `type · child count` (or `type ＋N` when collapsed).
- **Sidebar**: type chips to filter, a collapsible hierarchy tree for navigation, and view controls (horizontal gap, vertical gap, edge brightness, *Fit readable* / *Fit all*).
- **Click** a node for a right-side panel with rendered Markdown (references expanded; whole-subtree / node-only / raw metadata). Clicking never moves the canvas; double-click collapses or expands a branch.
- Wheel to zoom (labels scale too), drag empty space to pan, `Esc` closes the panel.

JSON endpoints: `/api/list`, `/api/graph`, `/api/tree`, `/api/toc`, `/api/read`, `/api/raw`, `/api/search`.

## Layout

```
nodekb/
├── README.md / README_CN.md / SPEC.md
├── kb/
│   ├── __main__.py     CLI entry point
│   ├── parse.py        syntax layer (3 ref syntaxes / fence tracker / attrs)
│   ├── mdlib.py        parser (.nodekb recursion → node tree + line table)
│   ├── defs.py         library-wide <tscl> definition table
│   ├── render.py       rendering (link vs value embed / line windows / toc / raw)
│   ├── diag.py         three-tier self-check (errors / warnings / advice)
│   ├── advice.py       "could be leaner" suggestions
│   ├── tidref.py       prose TID-shaped text checking
│   ├── rules.py        .nodekb/rules.json conventions check
│   ├── write.py        write path (4 modes + 4 corruption guards)
│   ├── rename.py       rename + library-wide reference rewrite
│   ├── scaffold.py     kb_init skeleton
│   ├── commands.py     read / search / registry / backlinks / dump
│   ├── mcp_server.py   MCP server (stdio, zero dependencies, 10 tools)
│   ├── webui.py        read-only WebUI (http.server, zero dependencies)
│   └── vcs.py          embedded git auto-snapshots + guards
├── run_mcp.py          standalone MCP entry point (no PYTHONPATH/cwd needed)
├── tests/test_core.py  71 regression tests
└── tests/parity_py.py  reverse parity vs the Node CLI
```

## Tests

```bash
python -m unittest discover -s tests
```

## License

[MIT](LICENSE) © 2026 levodoubt
