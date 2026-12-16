# NodeKB — Markdown-native, node-based knowledge base

**Your Markdown files are the database.** NodeKB turns a `.nodekb/` directory into an addressable node graph, without a database, a sync step, or duplicated state. Agents use it through MCP; people can use the CLI and the local read-only WebUI. It shares library semantics with the DSH plugin [project-node-memory](https://github.com/levodoubt/project-node-memory).

> English | [简体中文](README_CN.md)

## Why

- **Bounded reads** — read a subtree, one node, a table of contents, a line window, or only matching lines. Long output is truncated at a line boundary with a continuation offset.
- **Single source of truth** — define a value once in `<tscl>` and embed it with `[[tscl="…"]]`; use `[[node="…"]]` for a structural link without copying content.
- **Verifiable structure** — `diag` reports errors, warnings, and actionable advice for dangling references, cycles, duplicate IDs, content drift, and library-specific rule violations.
- **Guarded writes** — writes validate paths, TIDs, tags, and section boundaries, run a post-write diagnosis, and create a git snapshot only when the result has no errors.
- **Zero runtime dependencies** — Node.js built-ins only.

## Requirements

- Node.js 18+
- `git` on `PATH` is optional; reading and search still work without it

## Quick start

```bash
# Create <dir>/.nodekb and initialize its embedded git repository
node bin/nodekb.mjs init /path/to/project/.nodekb

# Register an existing library in <cwd>/kb_registry.json
node bin/nodekb.mjs register /path/to/project mykb

# Read and search
node bin/nodekb.mjs read doc             --kb mykb --toc
node bin/nodekb.mjs read doc:01          --kb mykb --offset 3 --limit 20
node bin/nodekb.mjs read doc:01          --kb mykb --find "proxy port"
node bin/nodekb.mjs search "proxy port"  --kb mykb --lines --json

# Write and verify
node bin/nodekb.mjs write lessons/003.md --content "# Lesson" --kb mykb
node bin/nodekb.mjs diag                 --kb mykb
```

Any `--kb <name>` accepted by a library command can be replaced with `--lib <skill-dir | .nodekb>` for a one-off path.

## Node model

```text
.nodekb/
├── doc/                         folder node: doc
│   └── 01.md                    file node: doc:01
│       ├── <node name="a">      explicit node: a
│       │   └── <node name="b">  nested explicit node; parent defaults to a
│       └── ## 3.1 Overview      section node: doc:01:3.1
└── index/entry.md               file node: index:entry
```

- File TIDs are derived from directory and file names; ASCII letters are lowercased.
- A top-level explicit `<node>` defaults to the file node as parent. A nested explicit node defaults to its containing node. A `##` section always belongs to the file node.
- Explicit node TIDs do not need a colon. `tid="…"` is an alias for `name="…"`; `title="…"` sets a display title.
- Section TIDs are positional and can move when sections are inserted. Use explicit nodes or files for stable long-term anchors.
- Fences using backticks or tildes, and inline code, are opaque: references and tags inside them are examples, not structure.

References have two current forms:

```md
[[node="doc:01"]]    structural link; does not copy the target body
[[tscl="fact:abi"]]  embeds the body of <tscl id="fact:abi">…</tscl>
```

Legacy `[[TID]]` references remain supported and produce migration warnings. A definition ID must be unique within the library and must not collide with a node TID.

Archived nodes use `<node hidden="true">`, `## Heading {hidden}`, or a file/directory under a sibling `.hidden/` directory. They are omitted from normal outlines, search, and graphs but remain readable by TID. `kb_hide` archives and restores files, folders, sections, and explicit nodes while preserving their references.

## CLI

```text
read      <tid|definition-id> [--node|--toc|--raw] [--maxlen N] [--offset N] [--limit N]
          [--find TERM] [--depth N] [--hidden] [--json] [--kb NAME|--lib PATH]
search    <query> [--type T] [--limit N] [--offset N] [--snippet N] [--lines] [--hidden] [--json]
backlinks <tid|definition-id> [--json]
write     <target> [--content TEXT|--content-file FILE|-] [--mode append|replace|create|node|def]
          [--allow-hidden]
rename    <target|tscl:old-id> <new-name|new-id> [--dry-run] [--json]
rename    --batch <plan.json> [--dry-run] [--json]
plan      <plan.json|-> [--json]
diag      [--strict]
init      [dir] [--parts doc,index]
register  <skill-dir> [name]
list      [--json]
dump      --out <dir>
vcs       init|status|log|commit [--msg TEXT] [--count N]
webui     [--host 127.0.0.1] [--port 8666]
```

Library commands also accept `--kb NAME` or `--lib PATH` where applicable. Important details:

- `read --toc` expands two levels by default; `--depth 0` lists only the target. `--find` falls back from a whole phrase to individual terms.
- `write` has five modes. `node` replaces an explicit node or section body; `def` replaces only a `<tscl>` definition body. Existing-file replacement requires a path plus `replace`.
- `rename` handles files and definitions. Batch plans are `[{target,new_name}]`, `{"renames":[…]}`, or `[["a","b"]]`; execution stops at the first failed item.
- `plan` is a structural dry-run for `split` and `move`. It reports operators, file lists, TID mappings, reference rewrites, and projected diagnostics. It never writes and has no apply mode.
- `diag` prints a JSON report. Errors produce exit code 2; warnings do too under `--strict`. Advice never changes the exit code.
- Successful writes, renames, and initialization may snapshot. Reads never snapshot. Post-write errors and partial definition renames suppress snapshots.

Exit codes are 0 for success, 1 for a handled no-hit/no-change result or internal error, and 2 for arguments, library resolution, validation, or structural errors. Argument errors use stderr.

## Agent skill

Copy the complete `skills/project-node-memory-guide/` directory into your agent's skills folder, preserving `SKILL.md` and `references/`. For Kimi Code, a typical destination is `~/.kimi-code/skills/`.

The entry file contains high-frequency reading and writing rules. Progressive references cover syntax, writes, diagnostics, CLI usage, library rules, and current changes. Skill installation and MCP configuration are separate: the skill teaches usage, while MCP provides the tools.

## MCP

Run one stdio server for all libraries:

```json
{
  "mcpServers": {
    "nodekb": {
      "command": "node",
      "args": ["/absolute/path/to/nodekb/run_mcp.mjs"]
    }
  }
}
```

The server exposes 11 tools: `kb_list`, `kb_read`, `kb_search`, `kb_diag`, `kb_backlinks`, `kb_write`, `kb_rename`, `kb_hide`, `kb_init`, `kb_register`, and `kb_vcs_status`. The `kb` argument accepts a registered name or a path. Read-side tools accept `format: "json"`; JSON diagnosis returns `exit_code` instead of throwing.

Registry lookup is first-match-wins: in-package `kb_registry.json` → `<cwd>/kb_registry.json` → `<cwd>/.nodekb/kb_registry.json` → `~/.dsh/nodekb/registry.json`. `kb_register` writes `<cwd>/kb_registry.json`; the DSH global registry is read for compatibility. Do not commit a machine-local in-package registry containing absolute paths.

Protocol: stdio JSON-RPC 2.0, protocol version `2025-03-26`. stdout carries protocol messages only; logs use stderr.

## Embedded version control

The `.nodekb/` directory is its own git root. Auto-snapshot and `vcs init` run only for directories literally named `.nodekb`, and repository detection must resolve to that directory rather than a parent project.

Use `vcs status` for pending changes and recent history, `vcs log` for history, and `vcs commit --msg …` for an explicit commit. `kb_vcs_status` exposes recent snapshots and pending files through MCP.

## WebUI

```bash
node bin/nodekb.mjs webui  # http://127.0.0.1:8666/
```

The offline, read-only UI provides a filterable hierarchy, deterministic node layouts, zoom/pan, branch folding, and a rendered node panel. JSON endpoints are `/api/list`, `/api/graph`, `/api/tree`, `/api/toc`, `/api/read`, `/api/raw`, and `/api/search`.

## Library rules

An optional `.nodekb/rules.json` declares per-directory conventions:

- `refStyle`: allowed reference style (`plain` or `expand`)
- `limits.bytes`: file-size ceilings
- `advice.excludeDirs`: directories excluded from selected advice codes
- `layout.sentenceLine`: one-sentence-per-line warnings

`.nodekb/diag_ignore.json` provides five exemption groups: `blocks`, `lines`, `tids`, `warnings`, and `advice`. See the bundled skill references for schemas and examples.

## Tests

```bash
npm test
```

The 288 tests cover the shared engine, CLI, structural planner, real WebUI HTTP requests, and real MCP stdio sessions.

## License

[MIT](LICENSE)
