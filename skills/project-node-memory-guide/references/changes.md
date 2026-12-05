# 版本升级说明

> 当前共同语义/技能版本：1.6.1。
> 本页记录通用版入口与节点语义变化；具体发布状态以项目 Releases 为准。

## nodekb 1.6.1 — JavaScript 通用版

通用 nodekb 的 MCP、CLI、WebUI 与测试已从 Python 迁为 JavaScript，Node.js 18+ 直接运行，无第三方运行时依赖。

- MCP 启动：`node run_mcp.mjs`；CLI：`node bin/nodekb.mjs`；WebUI：`node bin/nodekb.mjs webui`。
- 保留 11 个 MCP 工具、既有 CLI 子命令和只读 WebUI API。
- 快照在成功写入/改名/初始化后执行，读操作不 autosnap。
- 仓库附带 `skills/project-node-memory-guide/`；把整个目录复制到 Agent 技能文件夹，保留 `SKILL.md` 与 `references/`。
- CLI 的完整选项见 `references/cli.md`。

## 1.6.1 — 文件夹级归档（共享节点语义）

`kb_hide` 现在收**文件夹节点**（TID 或目录路径），把整个子目录搬进同目录的 `.hidden/<目录名>/`，整棵子树一起走（任意深度）；解析器在 `.hidden/` 里按原路径补建目录节点（`hidden_self`，物理位置记在节点上），**TID 与父子关系全不变**，`[[node=…]]` 引用不悬空；`.hidden/` 里再嵌的 `.hidden/` 原样保留（恢复外层时内部文件仍是文件级归档）。

- 恢复传**原路径**（`handover/sub`）或归档后的位置（`handover/.hidden/sub`）都认。
- 拒绝：库根目录（或 `root` 节点）、目标位置已有同名目录，以及单独恢复被套在两层 `.hidden/` 里的内层目录（先归档外层时会出现，先恢复外层）。
- `kb_write` 的 `allow_hidden` 守卫补齐：按路径写进 `.hidden/` 以前算例外，现在同样要 `allow_hidden=true`。

## 1.6.0 — 隐藏（归档）节点（共享节点语义）

给「要留档、但不想每次翻目录都被它干扰」的节点用（如 `todo`、`handover` 已完成项）。**TID 不消失、引用不悬空**，只是默认不陈列。

- **新增工具 `kb_hide`**：`kb_hide target=<TID或路径>` 归档，`kb_hide unhide=<TID或路径>` 恢复（一个工具两个方向，别同时给）。它会把正文整段搬进**同目录 `.hidden/`** 的归档文档——放得下就追加进现有文档，超 `rules.json` 的 `limits.bytes`（缺省 12288 字节）才新建；TID 与父节点不变，原位置记在侧车 `.hidden/.archive.json`，`unhide` 按锚点插回原处。文件节点整份搬进 `.hidden/`。
  - 带子节点的父节点**整支搬**；单条正文自己就超上限时单独成文（单条不能拆，否则就不是同一个节点），回执会点明，`kb_diag` 对这份归档文档报体积 warning。
  - 段标题没有编号时（位置型 TID 会与后移的段撞车）归档后改用 `<文件TID>:archived-N`，回执给 `TID 已改: from → to`；子节点里写死的 `parent` 跟着改，恢复时再改回。
- **`kb_read` 新增 `include_hidden`**（命令行 `--hidden`）：默认不列归档节点，传 `true` 才连目录/整支投影一起看（行尾标「· 隐藏」）。按 TID 直读归档节点**永远可以**，不需要这个开关（末尾多一行脚注）。
- **`kb_search` 新增 `include_hidden`**（命令行 `--hidden`）：默认归档节点不参与检索；要搜归档内容传 `true`，命中行尾标「（隐藏）」。
- **`kb_write` 新增 `allow_hidden`**（命令行 `--allow-hidden`）：写归档节点默认被拒，要改归档内容才显式打开。`.hidden/` 是写路径里唯一合法的点开头目录，但按路径写进去同样要 `allow_hidden`。
- **`kb_diag` 输出多一个 `hidden_count`**（命令行摘要多「隐藏 N」）；归档节点照常全量检查。`tscl` 定义写在隐藏支里直接报 **error**——看不见的值会改全库渲染。
- **语法**：`<node hidden="true">`、`## 标题 {hidden}`、文件放进同目录 `.hidden/` 三种载体，父隐藏整支继承。手写标记是**原地标记**；要真把正文搬进 `.hidden/`，用 `kb_hide`。
- 命令行**没有** `nodekb hide` 子命令：归档用 `kb_hide` 工具或手写标记/搬文件（手写标记没有 `.archive.json` 记录，取消时按原地去标记处理）。
- 如果有希望归档、但已经被删掉的节点，可以考虑从知识库的 git 中复原。
