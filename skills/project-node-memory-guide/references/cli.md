# 通用 nodekb 命令行

本指南只介绍通用 nodekb。在源码目录运行 `node bin/nodekb.mjs …`，完整选项以仓库 README 和实际 `--help` 为准。

不要再自己写 `kbq.py` / `kb_lint.mjs` / `kb_diag_dir.mjs` 等包装器。

## 通用 nodekb 命令

| 命令 | 作用 |
| --- | --- |
| `node bin/nodekb.mjs init [dir] [--parts doc,index]` | 建库骨架；`dir` 是 `.nodekb` 库目录本身 |
| `node bin/nodekb.mjs register <技能目录> [名字]` | 只登记已有库，写入当前工作目录的 `kb_registry.json` |
| `node bin/nodekb.mjs list [--json]` | 列注册表里的库；**没有 `list --all`** |
| `node bin/nodekb.mjs read <TID\|定义id>` | `--node/--toc/--raw`、`--offset/--limit`、`--find`、`--depth`、`--hidden`、`--json` |
| `node bin/nodekb.mjs search <查询>` | `--lines`、`--type`、`--limit/--offset`、`--snippet`、`--hidden`、`--json` |
| `node bin/nodekb.mjs diag [--strict]` | 三档自检；**没有 `diag --json`** |
| `node bin/nodekb.mjs backlinks <TID\|定义id>` | 反查引用；支持 `--json` |
| `node bin/nodekb.mjs write <TID\|定义ID\|相对路径>` | `--mode append/replace/create/node/def`、`--content` 或 `--content-file <文件\|->`、`--allow-hidden` |
| `node bin/nodekb.mjs rename <目标\|tscl:定义ID> <新文件名\|定义ID>` | `--dry-run`、`--json`；`--batch 计划.json` 批量改名 |
| `node bin/nodekb.mjs plan <计划.json\|->` | 结构手术纯 dry-run（`split`/`move`）：输出算子、文件清单、TID 映射、引用重写与计划后诊断；只读真实库、不写盘，支持 `--json` |
| `node bin/nodekb.mjs dump --out <目录>` | 导出渲染树 |
| `node bin/nodekb.mjs vcs init\|status\|log\|commit` | 内嵌 Git；`--msg`、`--count` |
| `node bin/nodekb.mjs webui [--host …] [--port …]` | 启动只读 WebUI；**没有 `--kb/--lib` 启动参数**，API 请求用 URL 的 `kb` 参数 |

库定位：多数库操作收 `--kb <注册名或路径>` 或 `--lib <技能目录或路径>`。项目注册表读取顺序为包内 `kb_registry.json` → `<cwd>/kb_registry.json` → `<cwd>/.nodekb/kb_registry.json` → `~/.dsh/nodekb/registry.json`（兼容读取 DSH 全局登记）。省略 `kb` 时 MCP 可用当前工作目录的 `.nodekb`。

通用退出码：`0` 成功；`1` 可处理的无命中/无变更或内部错误；`2` 参数、库定位、写入校验或自检错误。具体错误路径以 README 和测试为准。

## 读、写与归档语义

- `--toc` 默认展开两层，`--depth N` 调整，`0` 只看目标自身；有子节时报告「整支 N 字符」。
- `--find` 整串没中按词退让；命中给文件行号，只在当次解析快照内有效，不写进文档引用。
- 归档读取/检索用 `--hidden`；写归档用 `--allow-hidden`。**没有 `nodekb hide` CLI 子命令**，归档用 `kb_hide` MCP 工具。
- 批量改名计划收 `[{target,new_name}]`、`{"renames":[…]}` 或 `[["doc/a.md","b"]]`；逐条重读、中途失败即停，先 `--dry-run`。定义改名目标写 `tscl:<旧ID>`，新名为完整定义 ID。
- 成功写入/改名/初始化按规则快照，读操作不 autosnap，写后 diag error 或定义改名部分落盘不快照；部分落盘返回诊断，CLI 退出码为 1。
- `plan` 只做 dry-run：计划文件是算子数组或 `{"ops":[…]}`；算子为 `split {from,to,nodes,title?,pointer?}` 与 `move {node,to,after?,before?}`。成功退出码 0，计划被拒绝时为 2（`--json` 输出 `status:"rejected"` 与 `errors`）。不提供 apply/execute。

## 按需阅读与拆分

`search --profile ranked --scope doc` 限定子树。用 `read <ref> --auto`，按需加 --cursor。旧引擎使用 --limit 3 --snippet 100 与 read --find。

`diag --profile reading [--scope TID] [--limit 5] [--cursor C] [--json]` 按文件筛查。

`plan 计划.json --reading [--json]` 仅 dry-run。示例计划为 `[{"op":"split","from":"doc:a","nodes":["doc:a:2"],"to":"doc/b.md","pointer":true}]`。move 使用 node 和已有目标 to。检查最大正文、文件、子树、首屏和页数。目录页不含下钻。JSON 核对旧地址复用、定义迁移和反链，另查库外引用。冲突或新增错误退出 2。
