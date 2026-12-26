---
name: project-node-memory-guide
version: 1.8.1
description: 建立或维护 .nodekb 项目知识库时使用，指导查重、分篇、引用、写入和验收。普通查询直接用 kb_search、kb_read，遇到定位或续读问题再查本技能。
---

# 项目知识库工作指南

记录能让下次会话少走弯路的结论，例如设计取舍及理由、故障根因和修复办法、需跨文档共享的事实、尚待处理的事项。省略对话原文、临时输出和能直接从源码读出的清单。

## 找到已有知识

库名不明时先用 `kb_list`。指定了 `kb` 就在后续调用中沿用，尤其是写入和诊断。已知节点直接读取，只有浏览时才从根目录展开。

```text
kb_search query="打包失败" profile=ranked
kb_read target=<命中的 ref> mode=auto
kb_read target=. mode=toc depth=1
```

片段足够回答就停。要修改内容，先读目标并确认范围。auto 返回目录时选择相关子节点，返回 cursor 时保持原参数续读。落库引用用 `kb_search format=json` 的稳定 `tid`，位置编号和行号会随编辑变化。

## 建库和组织内容

先确认目标位置没有现成库。用 `kb_init dir=.nodekb` 建库，dir 指向库目录本身。已有库可直接按路径访问，需要名字时再用 `kb_register`。登记传包含 .nodekb 的父目录，例如建库用 demo/.nodekb，登记用 demo。

优先遵循库内 README、入口和 rules.json 的约定。新库可按以下方式组织。

| 位置 | 内容 |
| --- | --- |
| `index/entry.md` | 导航和落位约定 |
| `doc/` | 架构、决策、流程和配置 |
| `lessons/` | 症状、根因、对策与验证 |
| `todo/` | 阻塞、交接和明确的下一步 |

一个主题一个文件，按可独立回答的问题分节。已有同主题文档就更新原文。待办完成后移出 todo，结论只保留一份，其他地方链接过去。

## 建立稳定引用

- 文件 `doc/api.md` 的 TID 是 `doc:api`。编号标题 `## 2 限流` 对应 `doc:api:2`。无编号段会随插节漂移，长期引用可给段编号或用显式节点 `<node name="rate-limit">…</node>`。
- 链接用 `[[node="doc:api"]]`，写完整 TID。需要在多处展示同一短值时，只定义一次 `<tscl id="fact:timeout">30s</tscl>`，用 `[[tscl="fact:timeout"]]` 嵌入。归档支内不能定义 tscl。

## 选择最小写入范围

| 意图 | kb_write 参数 | content |
| --- | --- | --- |
| 新建文件 | `target=doc/api.md mode=create` | 完整 Markdown，已有文件会拒绝 |
| 补充独立内容 | `target=doc/api.md mode=append` | 新增部分 |
| 修改段或显式节点 | `target=doc:api:2 mode=node` | 仅正文，保留原标题 |
| 修改共享值 | `target=fact:timeout mode=def` | 仅定义体，不带标签 |

路径使用小写 `.md` 扩展名。文件 TID 不能用于局部写入。段内含更深标题或嵌套标签时先查写入限制。确需 `mode=replace` 时先读取最新源文件，按路径提交完整内容，避免用渲染结果覆盖原始标签和引用。

## 维护与验收

- 改名先用 `kb_backlinks` 查影响，再用 `kb_rename dry_run=true` 预览。文件只可同目录改名。定义改名用 `target=tscl:fact:timeout` 和完整新 ID。批量操作见 CLI。
- 还要按 TID 找回的旧内容用 `kb_hide target=…` 归档，恢复用 `unhide=…`。未编号段归档后检查回执中的新 TID。
- 先看写入回执。发现 errors 时检查已落盘内容并修复，避免盲目重试追加。warnings 逐项判断，advice 按需采纳。用 `kb_vcs_status` 核对快照和未提交变更。
- 直接编辑文件、批量操作结束、需要完整报告或库规要求时跑 `kb_diag`。单次写入自检正常且无额外验收要求时无需重复检查。评估阅读成本用 `kb_diag profile=reading`，拆分前可用 CLI `plan 计划.json --reading` 只读预演。

## 按需查阅

以下路径相对本技能目录，只读与当前任务有关的文件。

- `references/read.md` 检索范围、阅读模式、行号、翻页与续读
- `references/write.md` 写入被拒、段标题、定义体、改名及部分落盘
- `references/syntax.md` TID、引用、代码示例和归档规则
- `references/diag.md` 诊断分级、阅读成本与豁免
- `references/rules.md` 库规则、搜索别名和写后提示
- `references/cli.md` 命令行、批量改名和拆分预演
- `references/changes.md` 版本变化
