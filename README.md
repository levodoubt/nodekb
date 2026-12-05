# NodeKB — Markdown-native, node-based knowledge base

**Your Markdown files are the database.** NodeKB turns a directory of Markdown into an addressable node graph: no database, no sync step, no duplicated state. It gives agents (MCP) and humans (CLI + a zero-dependency local WebUI) a full read/write/search/diag tool surface. It is the general-purpose MCP edition of the Node.js-based DeepSeek Harness plugin [project-node-memory](https://github.com/levodoubt/project-node-memory), suitable for most Harness-based workflows, and shares the same `.nodekb` libraries and node semantics with project-node-memory.

> English | [简体中文](README_CN.md)

---

## Why

When project memory grows past a single file, agents end up reading whole documents to find one value — and values get copy-pasted until they drift apart. NodeKB keeps the text in Markdown only, gives every block a stable address (`TID`), and renders references on demand:

- **Bounded reads** — read one node, one subtree, or one section; over-long output is truncated at a line boundary with a continuation offset.
- **Single source of truth** — a fact is defined once (`<tscl>` definition) and referenced with `[[tscl="…"]]`; structure references use `[[node="…"]]` (a link, never a copy).
- **Verifiable structure** — three-tier `diag` (errors / warnings / advice) reports dangling references, cycles, duplicate IDs and content drift before they bite.
- **Guarded writes** — `kb_write` validates TIDs and tag syntax before touching disk (four silent-corruption guards), then self-checks and auto-snapshots (only when the self-check is clean).

## Design baseline

- **Library root = `.nodekb/` inside a skill folder**; every Markdown file below it is parsed recursively — arbitrary directory layouts and custom types work out of the box.
- **Write through tools**: `kb_init` scaffolds → `kb_write` (append / replace / create / node) → `kb_diag`; editing Markdown directly also works (picked up on the next read), but bypasses validation.
- **Every piece of text is a node**: explicit `<node>` blocks and implicit `##` sections are first-class.
- **Zero third-party dependencies** on Node.js built-ins (`node:fs`, `node:path`, `node:http`, `node:child_process`, …).

## Requirements

- **Node.js 18+**
- `git` on `PATH` (optional — version control silently degrades to read-only if missing)

## Quick start

```bash
# Scaffold a library (creates <skill-dir>/.nodekb and initializes embedded git)
node bin/nodekb.mjs init /path/to/skill-dir/.nodekb

# Register it under a name (writes <cwd>/kb_registry.json)
node bin/nodekb.mjs register /path/to/skill-dir mykb

# Read a node, a subtree, a table of contents, or raw metadata
node bin/nodekb.mjs read root            --kb mykb
node bin/nodekb.mjs read index:entry     --kb mykb --node
node bin/nodekb.mjs read doc             --kb mykb --toc
node bin/nodekb.mjs read fact:modid      --kb mykb --raw

# Search (natural language works; CJK is indexed with 2-grams)
node bin/nodekb.mjs search "proxy port"  --kb mykb --json

# Self-check
node bin/nodekb.mjs diag                 --kb mykb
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
read   <tid> [--node] [--toc] [--raw] [--json] [--maxlen N] [--offset N] [--limit N] [--find TERM] [--depth N] [--hidden] [--kb NAME | --lib PATH]
search <query> [--type T] [--limit N] [--offset N] [--snippet N] [--lines] [--hidden] [--json] [--kb …]
diag   [--strict] [--kb …]
backlinks <tid | tscl-id> [--json] [--kb …]
write  <target> [--content TEXT | --content-file -] [--mode append|replace|create|node] [--allow-hidden] [--json] [--kb …]
rename <target> <new-name> [--dry-run] [--json] [--kb …]
rename --batch <plan.json> [--dry-run] [--json] [--kb …]
init   [dir] [--parts doc,index]
register <skill-dir> [name]
list   [--json]
dump   --out <dir> [--kb …]
vcs    init|status|log|commit [--msg TEXT] [--count N] [--kb …]
webui  [--host 127.0.0.1] [--port 8666]
```

- **read** — renders the subtree with references expanded. `--maxlen` (default 50000) guards against blowing up an agent's context; `0` disables the guard.
- **search** — live 2-gram inverted index with multi-term weighting and a LIKE fallback. Hits return a **stable `tid`** (positional section IDs are lifted to their file/anchor node), the actual `ref`, a `positional` flag, and a snippet that preserves newlines and indentation and renders `[[tscl=…]]` values.
- **diag** — structural errors (dangling / positional references, cycles, orphans, duplicate IDs) fail with exit code 2; drift warnings (cross-node duplicate blocks, duplicated lines within a node) are reported separately and only fail under `--strict`. Boilerplate such as navigation lines, link-only blocks and parameter lists is ignored; per-library exemptions go in `.nodekb/diag_ignore.json`.
- **Errors** go to stderr and exit with code 2; unknown arguments exit with code 2 (argparse-compatible messages).

## Agent skill

The repository includes `skills/project-node-memory-guide/`, which teaches an agent how to read, write, and maintain `.nodekb` knowledge bases. Copy the whole `project-node-memory-guide` directory into the skills folder used by your agent (for example, `~/.kimi-code/skills/` for Kimi Code), then reload or restart the agent as required. Keep the relative layout of `SKILL.md` and `references/` intact.

Installing the skill and configuring the MCP server are separate steps: the skill provides usage guidance, while the MCP configuration below provides the `kb_*` tools.

## MCP (agent integration)

Run one stdio MCP server for all libraries; pick a target library with `kb`:

```json
{
  "mcpServers": {
    "nodekb": {
      "command": "node",
      "args": ["/absolute/path/to/nodekb/run_mcp.mjs"],
      "env": {}
    }
  }
}
```

Tools (11, aligned field-by-field with the DSH plugin; `kb` accepts a name **or** a path): `kb_list`, `kb_read` (`mode` / `offset` / `limit` / `find` / `depth` / `maxlen`, over-limit truncates with a continuation offset), `kb_search` (`lines` hits), `kb_diag` (three tiers, `format="json"` never throws), `kb_backlinks`, `kb_rename` (reference rewriting + final diag), `kb_write` (four modes + guards + post-write diag), `kb_hide` (archive / restore one entry: whole files move into `.hidden/`, section bodies are packed into a sidecar archive, `unhide` restores them), `kb_init` (idempotent scaffold), `kb_register` (register only), `kb_vcs_status`.

Protocol: stdio JSON-RPC 2.0, `protocolVersion` `2025-03-26`; `serverInfo.version` is read from `package.json`. Only protocol messages go to stdout; logs go to stderr.

Typical flow: `kb_list` → `kb_search(kb=…, query=…)` → `kb_read(kb=…, target=…)`; to record knowledge: `kb_init` → `kb_write` → `kb_diag`.

Registry lookup order (first wins): in-package `kb_registry.json` → `<cwd>/kb_registry.json` → `<cwd>/.nodekb/kb_registry.json` → `~/.dsh/nodekb/registry.json` (read-only compat with DSH plugin registrations). `kb_register` writes `<cwd>/kb_registry.json` (safe to commit); the in-package registry contains machine-local absolute paths — do not commit it.

## Embedded version control

- The repository root is the `.nodekb/` directory itself — only knowledge is versioned, never the surrounding skill folder.
- `kb_init` initializes it automatically; existing libraries need one `node bin/nodekb.mjs vcs init`.
- **Auto-snapshot**: successful writes, renames and initialization commit pending changes as `autosnap: N change(s)`. Reading/searching/diag/WebUI never snapshots (they cannot change the library).
- A post-write diag with errors skips the snapshot (broken states never enter history).
- **Guards**: `is_repo` compares `git rev-parse --show-toplevel` with the library dir itself (never matches a parent repo), and auto-snapshot/init only runs when the directory is literally named `.nodekb`.
- `vcs status` shows the last commit and pending changes; `vcs log` shows the last N; `vcs commit --msg …` records a meaningful message.
- Missing `git`, or a directory that is not a repository, is a silent no-op.

## WebUI

```bash
node bin/nodekb.mjs webui          # http://127.0.0.1:8666/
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
├── README.md / README_CN.md
├── package.json          name/version/ESM/engines; test script
├── run_mcp.mjs           standalone MCP entry point (no PYTHONPATH/cwd needed)
├── skills/
│   └── project-node-memory-guide/  # Agent usage guide (SKILL.md + references/)
├── bin/
│   └── nodekb.mjs        CLI launcher
├── lib/
│   ├── cli.js            CLI (12 subcommands)
│   ├── mcp_server.js     MCP server (stdio, zero dependencies)
│   ├── mcp_tools.js      tool schemas (generated from the Python original, byte-for-byte)
│   ├── webui.js          read-only WebUI (node:http, zero dependencies)
│   ├── webui.html        single-page UI (inline CSS/JS)
│   ├── library.js        library resolution (registry, kb name/path, workspace defaults)
│   ├── ops.js            shared orchestration (diag after write, snapshots, backlinks, dump)
│   └── engine/           shared semantic core (identical to the DSH plugin's modules)
│       ├── parse.js      syntax layer (3 ref syntaxes / fence tracker / attrs)
│       ├── mdlib.js      parser (.nodekb recursion → node tree + line table)
│       ├── defs.js       library-wide <tscl> definition table
│       ├── render.js     rendering (link vs value embed / line windows / toc / raw)
│       ├── search.js     query, 2-gram inverted index, find
│       ├── commands.js   read / search / diag command layer
│       ├── diag.js       three-tier self-check (errors / warnings / advice)
│       ├── advice.js     "could be leaner" suggestions
│       ├── tidref.js     prose TID-shaped text checking
│       ├── rules.js      .nodekb/rules.json conventions check
│       ├── write.js      write path (4 modes + 4 corruption guards)
│       ├── rename.js     rename + library-wide reference rewrite
│       ├── hide.js       hide / restore (folder-level archival)
│       ├── scaffold.js   kb_init skeleton
│       └── vcs.js        embedded git auto-snapshots + guards
├── test/                 node:test suites (core / cli / webui / mcp)
└── testutil/             shared test helpers (fixtures, MCP stdio session, CLI runner)
```

## Tests

```bash
node --test test/core.test.mjs test/cli.test.mjs test/webui.test.mjs test/mcp.test.mjs
# or: npm test
```

The suites cover the shared engine (91 tests mirroring the original Python regression suite), the CLI (91), the WebUI (26, real HTTP), and the MCP server (17, real stdio subprocesses) — 225 tests in total via the explicit-file form above.

## License

[MIT](LICENSE) © 2026 levodoubt
