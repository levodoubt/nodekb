# NodeKB —— Markdown 即库的节点化知识库

**Markdown 文件就是资料库。** NodeKB 把一个 Markdown 目录解析成可寻址的节点图：没有数据库、没有同步步骤、没有第二份状态。它向 Agent（MCP）与人类（CLI + 零依赖本地 WebUI）提供读、写、检索、自检的完整工具面，与 Node 版插件 [project-node-memory](../dsh-nodekb/)（DSH 插件 v1.5.19）共用同一份 `.nodekb` 库、同一套语义。

[English](README.md)

---

## 为什么

当项目记忆超过单文件容量后，Agent 为了找一个值往往要整篇读入，而同一个值被多处拷贝后又必然漂移。NodeKB 让文本只存在于 Markdown 中，为每个文本块分配稳定地址（`TID`），并在需要时展开引用：

- **读取量有上限** —— 读一个节点、一支子树或一个小节，而不是一篇 200 KB 文档；超长内容自动截断并给续读坐标。
- **单一真源** —— 一个事实只定义一次（`<tscl>` 定义），其它页面用 `[[tscl="…"]]` 引用；结构用 `[[node="…"]]` 指过去，不复制正文。
- **结构可验证** —— `diag` 三档自检（errors / warnings / advice）在悬空引用、循环、重复 ID、内容漂移变成事故前就报出来。
- **写入有护栏** —— `kb_write` 写前校验 TID 与标签规范（四道静默损坏拦截），写后立刻自检并自动快照。

## 设计基线

- **库根 = 技能目录下的 `.nodekb/`**，递归解析其内全部 Markdown——任意目录结构与自定义类型天然支持。
- **写走工具**：`kb_init` 建骨架 → `kb_write`（append / replace / create / node 四种模式）→ `kb_diag`；直接改 Markdown 也可以，下一次读取即生效，但不会被校验。
- **所有文本皆节点**：显式 `<node>` 块与隐式 `##` 小节都是一等公民。
- **零第三方依赖**（仅用 `http.server`、`subprocess`、`re`、`json`）。

## 环境要求

- Python **3.10+**
- `PATH` 中有 `git`（可选——缺失时版本控制静默降级，只读功能不受影响）

## 快速开始

```bash
# 建库（幂等铺设 doc/ lessons/ todo/ index/entry.md + 落位约定，自动 git init）
python -m kb init /path/to/skill-dir/.nodekb

# 登记已存在的库（写入 <cwd>/kb_registry.json；不建库）
python -m kb register /path/to/skill-dir mykb

# 读整支 / 单节点 / 目录视图 / 元信息 / 行窗 / 找词
python -m kb read root            --kb mykb
python -m kb read index:entry     --kb mykb --node
python -m kb read doc             --kb mykb --toc
python -m kb read fact:modid      --kb mykb --raw
python -m kb read doc:01          --kb mykb --offset 3 --limit 20
python -m kb read doc:01          --kb mykb --find "关键词"

# 写（四种模式；写前校验、写后自检 + 自动快照）
python -m kb write lessons/003.md --content "…" --kb mykb
python -m kb write fact:abi       --content "…" --mode node --kb mykb

# 检索（中文自然语言可用，2-gram 倒排）
python -m kb search "代理端口"     --kb mykb --json

# 反查谁引用了它（改前必看）/ 改名（全库引用一起搬）
python -m kb backlinks fact:abi   --kb mykb
python -m kb rename doc:01 02-新名 --kb mykb

# 自检（errors / warnings / advice 三档）
python -m kb diag                 --kb mykb
```

任何 `--kb <名称>` 的位置都可以换成库路径（技能目录或 `.nodekb`），用于一次性读取。

## 节点模型

```
.nodekb/                     ← 库根（tid = root）
├── doc/                     ← 文件夹节点（type=doc，parent=root）
│   ├── 01.md                ← 文件节点（tid=doc:01，parent=doc）
│   │   ├── <node name="a">  ← 第一个 <node> = 文件根（parent = 文件节点）
│   │   │   └── <node name="b">  ← b.parent 缺省 = a
│   │   └── ## 概述           ← 隐式小节（parent 缺省 = 文件根）
└── ModelInfo/               ← 自定义文件夹 → type=modelinfo
```

**缺省规则**：`type` 缺省 = 所在文件夹名；**`parent` 缺省由结构决定**——顶层平铺的显式 `<node>` 并列挂**文件节点**，写进另一个 `<node>` 里的挂外层节点，`##` 小节**恒挂文件节点**。属性单双引号等价，`tid=` 是 `name=` 的别名，`title=` 另给显示名。小节 ID 优先取显式编号（`## 3.1` → `:3.1`），否则用序号；`###` 及更深不建节点。

**三种引用（1.1 起双语法 + 旧语法兼容）**：

- `[[node="tid 或相对路径"]]` —— 渲染成一个链接，**不展开**（内容不复制）。
- `[[tscl="id"]]` —— 值嵌入：替换成 `<tscl id="…">…</tscl>` 的定义体；同一个 id 全库只能定义一次。
- `[[旧TID]]` —— 旧语法，1.x 兼容（指向定义则展开、指向节点则出链接），`diag` 报 warning 提示迁移，2.0 移除。

围栏与行内代码里的标记一律当示例：不解析、不计引用、改名不动。循环引用报错并带源位置；悬空引用保留原文并由 `diag` 报告。

## 命令

```
read      <tid> [--node] [--toc] [--raw] [--json] [--hidden] [--maxlen N] [--offset N] [--limit N]
          [--find TERM] [--depth N] [--kb NAME | --lib PATH]
search    <query> [--type T] [--limit N] [--offset N] [--snippet N] [--lines] [--hidden] [--json] [--kb …]
diag      [--strict] [--kb …]
backlinks <tid> [--json] [--kb …]
write     <target> --content TEXT|--content-file F [--mode append|replace|create|node] [--allow-hidden] [--kb …]
rename    <target> <new_name> [--dry-run] [--json] [--kb …]
rename    --batch <计划.json> [--dry-run] [--json] [--kb …]   # 批量改名（逐条执行，中途失败即停）
init      [<dir>] [--parts doc,index]                # 建库骨架（幂等）
register  <skill-dir> [<name>]                       # 只登记（写 <cwd>/kb_registry.json）
dump      --out <dir> [--kb …]
list      [--json]
vcs       init|status|log|commit [--msg TEXT] [--count N] [--kb …]
webui     [--host 127.0.0.1] [--port 8666]
```

- **read** —— 默认渲染整支。`--maxlen`（默认 50000）超限**不再报错**，截断到行边界并给 `offset=` 续读坐标；`--offset/--limit` 分窗读（`--node` 按本节点正文行、整支按渲染行，头部写明两套坐标）；`--find` 只回命中行（整串没中按词退让）；`--toc` 默认展开两层；`--hidden` 才把归档节点列进目录/整支（按 TID 直读归档节点不受此限）。target 也可以是 `<tscl>` 定义 id（回定义体与被引列表）。
- **write** —— 四道静默损坏拦截：CRLF 归一、`<node>`/`<tscl>` 标签成对且独占一行、路径必须小写 `.md` 且无点开头段、段写入幂等；`mode=node` 的标题规则（首行同级可换、同标题剥掉、更深拒绝）。写后自检有 error 不进快照。归档（隐藏）节点默认拒写，要改归档内容才加 `--allow-hidden`。
- **rename** —— 只能同目录文件名；`[[node=]]`/`[[tscl=]]`/旧引用与 `tid=`/`name=`/`parent=` 属性一起重写；slug 撞名拒绝；只改大小写走中转名；写前重读校验，别人刚改过的文件跳过。`--batch <计划.json>` 批量改名：计划是 `[{"target":…,"new_name":…}]`（或 `{"renames":[…]}`、`[["a","b"]]`），逐条重新读库执行，**中途失败即停**并列出已完成条目（`--dry-run` 演练）。
- **search** —— 实时 2-gram 倒排 + 多词加权 + LIKE 兜底。命中返回**稳定 `tid`**（位置型小节 ID 自动上溯到文件/锚点节点）、实际命中 `ref`、`positional` 标记、`--lines` 行级命中，以及**保留换行与缩进**的片段（片段已渲染：`[[tscl=]]` 嵌成值）。
- **diag** —— 三档：**errors**（悬空引用、悬空/重复/冲突的 tscl 定义、循环、孤儿、树环、未闭合标签）以退出码 2 失败；**warnings**（旧语法迁移提示、位置型引用、跨节点重复块、节点内重复行、tidref 散文 TID 核对、rules.json 违规）默认只报，仅 `--strict` 时失败；**advice**（碎片文件、重复字面值、缺入口、缺 H1、超长小节、示例误写成定义）不影响退出码。导航行、纯链接块、参数列表等样板自动忽略；单库豁免写在 `.nodekb/diag_ignore.json`（`blocks` / `lines` / `tids` / `warnings` / `advice` 五组）。

## MCP（Agent 接入）

只需配置一个 stdio MCP 服务，用 `kb` 参数选择目标库：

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

工具（11 个，与 Node 版插件对齐；`kb` 参数同时收库名与路径）：

| 工具            | 干什么                                                                                                                                                                                                                                                  |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kb_list`       | 有哪些库（含绝对路径与来源）、本次调用实际命中的库；不确定传什么 `kb` 时先调它                                                                                                                                                                          |
| `kb_read`       | `target` + `mode`（`subtree` 默认 / `node` / `toc` / `raw`）+ `maxlen`；`toc` 默认只展开两层（`depth` 可调，`0` = 只看本节点），有子节的节点会报「整支 N 字符」；另有 `offset` / `limit`（行窗）与 `find`（只回命中行，带文件行号；整串没中时按词退让）；`include_hidden: true` 才把归档节点列进目录 |
| `kb_search`     | 中文友好检索（2-gram + 多词加权 + 少见时退化子串），返回稳定 TID、类型、源行、片段；`lines: true` 再加每节点 ≤3 条行级命中；归档节点默认不参与（`include_hidden: true` 才搜）                                                                             |
| `kb_diag`       | 结构自检：`errors` / `warnings` / `advice` 三档；`advice` 是「还能更省」的改进建议，不影响退出码                                                                                                                                                        |
| `kb_backlinks`  | 谁引用了它。改 TID / 删节点前先跑                                                                                                                                                                                                                       |
| `kb_init`       | 建 `.nodekb` 骨架（幂等），默认铺出 `doc/ lessons/ todo/ index/` 与落位约定；`parts` 只要其中几个                                                                                                                                                       |
| `kb_register`   | 把已有的库登记进**项目自己**的 `kb_registry.json`（不写全局表、不改配置）                                                                                                                                                                               |
| `kb_write`      | 写库：`append` / `replace` / `create` / `node`（就地改写一个 `<node>` 块或 `##` 段）；写前校验、写后自检、**成功后自动快照**；写归档（隐藏）节点要显式 `allow_hidden: true`                                                              |
| `kb_rename`     | 文件改名 + 全库引用一起改写；写前重读，别人刚改的不覆盖                                                                                                                                                                                                 |
| `kb_hide`       | 归档 / 取消归档一个入口：`target` 归档——正文整段搬进同目录 `.hidden/` 的归档文档（放得下就复用现有文档，超 `limits.bytes` 才新建；TID 不变，未编号的段改用 `<文件TID>:archived-N`），`unhide` 按侧车记录插回原位置                                                                 |
| `kb_vcs_status` | 内嵌 git 的最近几条快照 + 未提交改动（`count` 默认 5）；`kb_write` / `kb_rename` 成功后自动快照；git 缺失时只说明，不报错                                                                                                            |

读类工具（`kb_list` / `kb_read` / `kb_search` / `kb_backlinks` / `kb_diag`）都接受 `format: "json"`：直接把算好的结构化字段给出来（`tid/source/lines/chars/hits`，diag 为 `{errors, warnings, advice, exit_code}`），Agent 不用再回头解析散文；`kb_diag` 在 json 模式下不抛异常，成败看 `exit_code`。

典型流程：`kb_list` → `kb_search(kb=…, query=…)` → `kb_read(kb=…, target=…)`；沉淀知识走 `kb_init` → `kb_write` → `kb_diag`。

注册表读取顺序（先到先得）：包内 `kb_registry.json` → `<cwd>/kb_registry.json` → `<cwd>/.nodekb/kb_registry.json` → `~/.dsh/nodekb/registry.json`（只读兼容 DSH 插件登记）。`kb_register` 写 `<cwd>/kb_registry.json`，建议随项目提交；**注意包内注册表含本机绝对路径，不要提交**。

## 内嵌版本控制

- 仓库根就是 `.nodekb/` 目录本身——只版本化知识，不碰外层技能目录。
- `kb_init` 自动初始化；既有库执行一次 `kb vcs init`。
- **自动快照**：每次解析（read/search/diag/WebUI）后若有变更就提交为 `autosnap: N 处变更`，无需手动 git；写入/改名成功后由调用层再快照一次并写进回执。
- **护栏**：`is_repo` 用 `--show-toplevel` 与库目录自身比对（不会误命中父仓库）；且只有目录本身叫 `.nodekb` 才允许自动快照/init——防止把项目仓库当知识库。
- 写后自检有 error 时不快照（坏状态不进历史），修好后的下一次写入一并提交。
- `kb vcs status` 查看最近提交与待提交变更；`kb vcs log` 看最近 N 条；`kb vcs commit --msg …` 记录有意义的提交信息。
- git 缺失或目录不是仓库时全部静默跳过。

## WebUI

```bash
python -m kb webui          # http://127.0.0.1:8666/
```

纯只读单页界面，内联 CSS/JS（零 CDN，可离线）：

- **左→右树状布局**（父左子右），确定性同步计算，不依赖动画回调。
- 方形节点：深色底 + 类型色描边，框内显示 `name`（上限 50 字符）。
- 框外左上角小字标注 `类型 · 子分支数`（折叠时显示 `类型 ＋N`）。
- **左侧栏**：类型 chip 筛选、可展开的层级树导航、视图调节（横向间距 / 纵向间距 / 线明度，「重新适配」可读优先、「全部适配」全貌优先）。
- **点击节点**右侧滑出面板，渲染 Markdown（引用已展开；整支/仅节点/元信息）。点击不会移动画布；双击折叠/展开分支。
- 滚轮缩放（文字同步缩放）、拖空白平移、`Esc` 关闭面板。

JSON 接口：`/api/list`、`/api/graph`、`/api/tree`、`/api/toc`、`/api/read`、`/api/raw`、`/api/search`。

## 目录结构

```
nodekb/
├── README.md / README_CN.md / SPEC.md
├── kb/
│   ├── __main__.py     CLI 入口
│   ├── parse.py        语法层（三语法引用 / 围栏状态机 / 属性解析）
│   ├── mdlib.py        解析层（.nodekb 递归 → 节点树 + 行号表）
│   ├── defs.py         全库 <tscl> 定义表
│   ├── render.py       渲染（链接 vs 值嵌入 / 行窗 / toc / raw）
│   ├── search 逻辑     commands.py 内（2-gram 倒排 + find 退让）
│   ├── diag.py         三档自检（errors / warnings / advice）
│   ├── advice.py       「还能更省」的改进建议
│   ├── tidref.py       散文 TID 文本核对
│   ├── rules.py        .nodekb/rules.json 库规矩检查
│   ├── write.py        写路径（四 mode + 四道拦截）
│   ├── rename.py       改名 + 全库引用重写
│   ├── scaffold.py     kb_init 骨架
│   ├── commands.py     读 / 检索 / 注册表 / backlinks / dump
│   ├── mcp_server.py   MCP server（stdio，零依赖，10 工具）
│   ├── webui.py        只读 WebUI（http.server，零依赖）
│   └── vcs.py          内嵌 git 自动快照 + 护栏
├── run_mcp.py          独立 MCP 入口（不依赖 PYTHONPATH/cwd）
├── tests/test_core.py  71 项回归测试
└── tests/parity_py.py  与 Node 版 CLI 的反向对拍
```

## 测试

```bash
python -m unittest discover -s tests
```

## 许可

[MIT](LICENSE) © 2026 levodoubt
