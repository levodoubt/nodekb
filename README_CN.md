# NodeKB —— Markdown 即库的节点化知识库

**Markdown 文件就是资料库。** NodeKB 把 `.nodekb/` 目录解析成可寻址的节点图，不需要数据库、同步步骤或第二份状态。Agent 通过 MCP 使用，人可以使用 CLI 与本地只读 WebUI；它与 DSH 插件 [project-node-memory](https://github.com/levodoubt/project-node-memory) 共用知识库语义。

> [English](README.md) | 简体中文

## 能力

- **有界读取**：按整支、单节点、目录、行窗或命中行读取；超长输出在行边界截断并给出续读坐标。
- **单一真源**：值只在一个 `<tscl>` 定义中维护，通过 `[[tscl="…"]]` 嵌入；结构使用 `[[node="…"]]` 链接，不复制正文。
- **结构可验证**：`diag` 分 errors / warnings / advice 三档报告悬空引用、循环、重复 ID、内容漂移和库内规则违规。
- **写入有护栏**：写入前检查路径、TID、标签和段边界，写后立即诊断；仅无 error 时自动快照。
- **零运行时依赖**：只使用 Node.js 内置模块。

## 环境要求

- Node.js 18+
- `PATH` 中有 `git`（可选；没有 git 不影响读取与检索）

## 快速开始

```bash
# 建立 <dir>/.nodekb 并初始化内嵌 git
node bin/nodekb.mjs init /path/to/project/.nodekb

# 把已有库登记到 <cwd>/kb_registry.json
node bin/nodekb.mjs register /path/to/project mykb

# 读取与检索
node bin/nodekb.mjs read doc             --kb mykb --toc
node bin/nodekb.mjs read doc:01          --kb mykb --offset 3 --limit 20
node bin/nodekb.mjs read doc:01          --kb mykb --find "代理端口"
node bin/nodekb.mjs search "代理端口"     --kb mykb --lines --json

# 写入与自检
node bin/nodekb.mjs write lessons/003.md --content "# 经验" --kb mykb
node bin/nodekb.mjs diag                 --kb mykb
```

库命令接受 `--kb <名称>` 的位置通常也可使用 `--lib <技能目录 | .nodekb>`，按路径临时打开。

## 节点模型

```text
.nodekb/
├── doc/                         文件夹节点：doc
│   └── 01.md                    文件节点：doc:01
│       ├── <node name="a">      显式节点：a
│       │   └── <node name="b">  嵌套节点；parent 缺省为 a
│       └── ## 3.1 概述          段节点：doc:01:3.1
└── index/entry.md               文件节点：index:entry
```

- 文件 TID 由目录和文件名派生，ASCII 字母转小写。
- 顶层显式 `<node>` 的 `parent` 缺省为文件节点；嵌套节点缺省挂到外层节点；`##` 段恒挂文件节点。
- 显式节点 TID 不要求含冒号。`tid="…"` 是 `name="…"` 的别名，`title="…"` 设置显示标题。
- 段 TID 是位置型的，插节可能漂移；长期锚点优先使用显式节点或文件。
- ``` 与 ~~~ 围栏以及行内代码中的引用和标签都只是示例，不解析为结构。

当前引用形式：

```md
[[node="doc:01"]]    结构链接，不复制目标正文
[[tscl="fact:abi"]]  嵌入 <tscl id="fact:abi">…</tscl> 的定义体
```

旧式 `[[TID]]` 仍兼容并产生迁移 warning。定义 ID 全库唯一，且不能与节点 TID 同名。

归档节点使用 `<node hidden="true">`、`## 标题 {hidden}`，或把文件/目录放进同级 `.hidden/`。它们默认不进目录、检索与图，但按 TID 始终可读。`kb_hide` 可归档和恢复文件、文件夹、段与显式节点，并保持引用有效。

## CLI

```text
read      <TID|定义ID> [--node|--toc|--raw] [--maxlen N] [--offset N] [--limit N]
          [--find 词] [--depth N] [--hidden] [--json] [--kb 名称|--lib 路径]
search    <查询> [--type T] [--limit N] [--offset N] [--snippet N] [--lines] [--hidden] [--json]
backlinks <TID|定义ID> [--json]
write     <目标> [--content 文本|--content-file 文件|-] [--mode append|replace|create|node|def]
          [--allow-hidden]
rename    <目标|tscl:旧ID> <新文件名|新ID> [--dry-run] [--json]
rename    --batch <计划.json> [--dry-run] [--json]
plan      <计划.json|-> [--json]
diag      [--strict]
init      [目录] [--parts doc,index]
register  <技能目录> [名称]
list      [--json]
dump      --out <目录>
vcs       init|status|log|commit [--msg 文本] [--count N]
webui     [--host 127.0.0.1] [--port 8666]
```

库命令按适用范围接受 `--kb 名称` 或 `--lib 路径`。关键语义：

- `read --toc` 默认展开两层，`--depth 0` 只列目标；`--find` 整串未命中时按词退让。
- `write` 有五种模式：`node` 改显式节点或段正文，`def` 只改 `<tscl>` 定义体；整篇替换使用路径加 `replace`。
- `rename` 支持文件和定义。批量计划接受 `[{target,new_name}]`、`{"renames":[…]}` 或 `[["a","b"]]`，中途失败即停。
- `plan` 是 `split` / `move` 结构手术的纯 dry-run，输出算子、文件清单、TID 映射、引用重写与计划后诊断；不写盘，也没有 apply 模式。
- `diag` 输出 JSON report。error 使退出码为 2，`--strict` 下 warning 也为 2；advice 不影响退出码。
- 成功写入、改名和初始化可自动快照；读操作不快照，写后有 error 或定义改名部分落盘时不快照。

退出码：0 成功；1 可处理的无命中/无变更或内部错误；2 参数、库定位、校验或结构错误。参数错误写 stderr。

## Agent 技能

把完整的 `skills/project-node-memory-guide/` 复制到 Agent 技能目录，保留 `SKILL.md` 与 `references/`。Kimi Code 的典型目标是 `~/.kimi-code/skills/`。

入口只放高频读写规则；渐进式文档包含语法、写入、诊断、CLI、库规矩和当前变更。技能安装与 MCP 配置是两件事：技能教用法，MCP 提供工具。

## MCP

一个 stdio 服务可访问所有库：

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

服务提供 11 个工具：`kb_list`、`kb_read`、`kb_search`、`kb_diag`、`kb_backlinks`、`kb_write`、`kb_rename`、`kb_hide`、`kb_init`、`kb_register`、`kb_vcs_status`。`kb` 参数接受注册名或路径。读类工具接受 `format: "json"`；JSON 诊断通过 `exit_code` 表达结果，不抛异常。

注册表先到先得：包内 `kb_registry.json` → `<cwd>/kb_registry.json` → `<cwd>/.nodekb/kb_registry.json` → `~/.dsh/nodekb/registry.json`。`kb_register` 写 `<cwd>/kb_registry.json`；DSH 全局注册表仅作兼容读取。不要提交含本机绝对路径的包内注册表。

协议为 stdio JSON-RPC 2.0，协议版本 `2025-03-26`；stdout 只写协议消息，日志写 stderr。

## 内嵌版本控制

`.nodekb/` 自身是 git 根。自动快照与 `vcs init` 只针对目录名恰为 `.nodekb` 的库，并要求 git 仓库根解析到库目录自身，而不是外层项目。

`vcs status` 查看未提交改动与近期历史，`vcs log` 查看历史，`vcs commit --msg …` 显式提交；`kb_vcs_status` 通过 MCP 返回最近快照与待提交文件。

## WebUI

```bash
node bin/nodekb.mjs webui  # http://127.0.0.1:8666/
```

离线只读界面提供可筛选层级树、确定性节点布局、缩放平移、分支折叠和渲染预览。JSON 端点为 `/api/list`、`/api/graph`、`/api/tree`、`/api/toc`、`/api/read`、`/api/raw`、`/api/search`。

## 库自己的规矩

可选 `.nodekb/rules.json` 按目录声明：

- `refStyle`：引用风格（`plain` / `expand`）
- `limits.bytes`：文件体积上限
- `advice.excludeDirs`：按 advice code 排除目录
- `layout.sentenceLine`：一句一行 warning

`.nodekb/diag_ignore.json` 提供 `blocks`、`lines`、`tids`、`warnings`、`advice` 五组豁免。完整结构与示例见随包技能参考文档。

## 测试

```bash
npm test
```

共 288 项，覆盖共享引擎、CLI、结构规划器、真实 WebUI HTTP 请求与真实 MCP stdio 会话。

## 许可

[MIT](LICENSE)
