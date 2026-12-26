# 版本升级说明

> 当前包与技能版本：1.8.0。
> 本页记录 Agent 使用方式与节点语义变化；正式发布状态、版本说明和历史公告以项目 GitHub Releases 为准。

## 1.8.0 — 按需检索、阅读与结构预演

新增 compact / ranked、auto 与续读、阅读诊断、可选写后提示及两端 CLI plan --reading。原调用默认行为不变。用法见 cli.md、diag.md、rules.md。

## 1.7.1 — 节点阅读成本与写入

- 目录与超长诊断按展开后的正文统计，原文长度供对照。仅对符合条件的 31–80 字符重复行建议提取 tscl。
- 节点搜索忽略大小写，精确寻址规则不变。
- 写入显式节点时自动补齐标签与正文间的空行。路径写入回执省略缺失的 tid，避免无损 JSON 校验失败。

## 1.7.0 — 维护链路更新

### tscl 定义写入与改名

- `kb_write` 新增 `mode=def`：target 为精确定义 ID，只替换 `<tscl>` 开闭标签之间的定义体，保留标签外文本与原文件换行；通用 nodekb CLI/MCP 与 DSH 共用核心语义。
- `kb_rename` 新增 `target="tscl:<旧ID>"`：修改定义 ID 与真实 `[[tscl]]` / 旧语法引用，代码区示例不动。
- 定义改名在写盘前统一预检，并发变化整次拒绝且零写入；部分落盘标记 `partial`，附写后诊断且不自动快照。
- DSH 面板把定义显示为所属文件下的虚拟定义项，支持文件、段、显式与嵌套 owner；虚拟项不计入真实 TID、诊断、结构边或电路板。

### 结构规划与库内规则

- 通用 nodekb 新增 `plan` 子命令：`nodekb plan <plan_file> [--json] [--kb <name|dir>] [--lib <dir>]`，只做 `split` / `move` 结构手术 dry-run，不写真实库，不提供 apply/execute；该批次 DSH 尚未暴露，后续已接入。
- `rules.json` 新增 `advice.excludeDirs`，目前只支持按 `merge-fragments` 排除库根相对 POSIX 目录及其后代。
- `rules.json` 新增 `layout.sentenceLine`，按顶层目录声明一句一行；违规产生 `rules-sentence-line` warning，不改文，`--strict` 时计入失败。

### DSH 预览与快照

- 新增只读 `GET /nodekb/api/vcs`，支持 `action=status` / `action=log`，与 `kb_vcs_status` 共用宿主侧 VCS 组合层。
- 诊断面板同时显示结构自检和当前库版本快照；快照请求失败不影响诊断结果，旧库的慢响应不会覆盖新选择。
- 面板 Markdown 与数学块解析同时接受 ``` 和 ~~~ 围栏。

### 诊断链路与路径语义

- DSH 工具层把解析期 problems 传入诊断，重复 TID、未闭合结构等不再在工具入口丢失。
- 点目录仍被解析器跳过，点文件仍会被解析；`write` / `rename` / `plan` 继续按维护约定拒绝点开头路径，拒绝理由已分别说明真实语义，没有放宽写入边界。

### 电路板引用排线

- 电路板排线由 `boardLinks()` 统一生成。
- 悬停或选中 hot 节点时，先从全部真实引用边中筛选相关边，再应用 600 条上限和路由；避免默认截断后相关边消失。

### 写入与渲染安全

- 共享核心新增真实路径边界工具：写入同时检查词法位置和 realpath，拒绝经符号链接或目录 junction 落到库外；落盘前再次校验。
- 同一渲染操作的 tscl 展开预算调整为 512 次，递归与兄弟节点共享预算；`render_subtree` 的不同渲染 pass 各自计数。
- 升级提醒写 `.git/info/exclude` 前检查真实路径，`.git` 普通文件指针不跟随。
- CLI 配置、已见库索引与全局注册表按私有文件处理：文件模式 `0o600`，新建父目录和默认状态目录 `0o700`。Windows mode 位不等于 ACL。

### 全局库登记

- DSH `kb_register` 新增 `global: true`，写 `~/.dsh/nodekb/registry.json`，供其它工作区按名读取。
- 完全相同的重复登记幂等，不改文件字节或 mtime；同名但 path/hidden 不同、坏 JSON 或无法安全合并的结构均拒绝覆盖。
- 默认项目登记行为不变，仍写当前项目 `kb_registry.json`。

### 文档与技能

- 两仓 README 只描述当前功能、配置与使用方式；版本沿革交由 GitHub Releases。
- 通用技能保留高频入口与渐进式 `references/`；DSH 副本新增宿主和面板参考文档，CLI 文档改为 DSH 实际命令面。
- 发版文案审阅稿覆盖两仓全部工具描述、参数描述、默认提示词和诊断打印。
- 按人工审查修正读取、诊断、改名、建库与 VCS 描述，明确文件/定义改名的不同并发策略；DSH 解析问题前缀不再把重复定义误称为 TID 冲突。
- 工具 description 与参数 description 去重：调用细节只保留在参数说明中，工具说明仅保留用途和独有语义；同步精简 DSH 默认提示词。
- 按最新审阅稿同步 DSH 与通用版的改名、写入和归档描述；批量改名提示共用，注册表、工作区等宿主参数差异保留。

## nodekb 1.6.1 — JavaScript 通用版

通用 nodekb 的 MCP、CLI、WebUI 与测试已从 Python 迁为 JavaScript，Node.js 18+ 直接运行，无第三方运行时依赖。

- MCP 启动：`node run_mcp.mjs`；CLI：`node bin/nodekb.mjs`；WebUI：`node bin/nodekb.mjs webui`。
- 保留 11 个 MCP 工具、既有 CLI 子命令和只读 WebUI API。
- 快照在成功写入/改名/初始化后执行，读操作不 autosnap。
- 仓库附带 `skills/project-node-memory-guide/`；把整个目录复制到 Agent 技能文件夹，保留 `SKILL.md` 与 `references/`。
- CLI 的完整选项见 `references/cli.md`。

## 1.6.1 — 文件夹级归档（共享节点语义）

`kb_hide` 收**文件夹节点**（TID 或目录路径），把整个子目录搬进同目录的 `.hidden/<目录名>/`，整棵子树一起走（任意深度）；解析器在 `.hidden/` 里按原路径补建目录节点（`hidden_self`，物理位置记在节点上），**TID 与父子关系全不变**，`[[node=…]]` 引用不悬空；`.hidden/` 里再嵌的 `.hidden/` 原样保留（恢复外层时内部文件仍是文件级归档）。

- 恢复传**原路径**（`handover/sub`）或归档后的位置（`handover/.hidden/sub`）都认。
- 拒绝：库根目录（或 `root` 节点）、目标位置已有同名目录，以及单独恢复被套在两层 `.hidden/` 里的内层目录（先恢复外层）。
- `kb_write` 的 `allow_hidden` 守卫覆盖按路径写进 `.hidden/` 的情况。

## 1.6.0 — 隐藏（归档）节点（共享节点语义）

给「要留档、但不想每次翻目录都被它干扰」的节点用（如 `todo`、`handover` 已完成项）。**TID 不消失、引用不悬空**，只是默认不陈列。

- **`kb_hide`**：`kb_hide target=<TID或路径>` 归档，`kb_hide unhide=<TID或路径>` 恢复。段/显式节点正文搬进同目录 `.hidden/` 的归档文档，按 `rules.json` 的 `limits.bytes`（缺省 12288 字节）打包；TID 与父节点不变，原位置记在 `.hidden/.archive.json`，`unhide` 按锚点插回。文件节点整份搬进 `.hidden/`。
- 带子节点的父节点整支搬；单条正文超上限时单独成文，不拆分节点。
- 未编号段归档后使用 `<文件TID>:archived-N`，避免与后移段撞 TID；子节点显式 `parent` 随归档/恢复改写。
- **`kb_read` / `kb_search` 的 `include_hidden`**（CLI `--hidden`）控制归档节点是否进入目录、整支投影或检索；按 TID 直读始终可用。
- **`kb_write` 的 `allow_hidden`**（CLI `--allow-hidden`）控制归档写入；按路径写 `.hidden/` 也需要它。
- **`kb_diag` 的 `hidden_count`** 报告归档节点数；归档节点照常检查，隐藏支中的 `tscl` 定义是 error。
- 语法载体为 `<node hidden="true">`、`## 标题 {hidden}` 和同级 `.hidden/` 文件；父隐藏整支继承。
- 命令行没有 `nodekb hide` 子命令；归档使用 `kb_hide` 工具或手动标记/搬文件。
