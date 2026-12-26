# 阅读成本专项诊断

普通 diag 沿用原契约。主动整理知识库时使用以下命令。

```text
nodekb diag --kb <库路径> --profile reading
nodekb diag --kb <库路径> --profile reading --scope doc --limit 3 --json
kb_diag kb=<库> profile=reading scope=doc limit=3 format=json
```

默认跳过归档，工具传 include_hidden=true，CLI 加 --hidden 可纳入。scope 使用完整 TID。先按文件归组，每组显示最重的两个节点。查看其余节点时指定该文件 TID 为 scope。续页保持原参数并加 cursor 或 --cursor。limit 为 1–20，默认 5，长页会减少组数。完整诊断仍覆盖全库，strict 只改变原有告警的退出语义。

reading.totals 统计豁免后各信号数，files 为合并后候选文件数。counts.unknown 是测量失败次数。原文按 UTF-8 解码后的 JS 字符串长度计算。展开正文不含标题，整支包含标题、跨文件子节点与内联消重。局部检查仍显示所属文件的完整物理原文与整支指标，原文包含同文件中的隐藏段。库外 SKILL 另行检查。

rules.json 可选配置如下。旧客户端可能提示未知字段，升级后再启用。

```json
{"advice":{"reading":{"bodyChars":1500,"fileChars":4000,"subtreeChars":5000,"entryChars":800},"excludeDirs":{"long-file":["archive"]}}}
```

各阈值为正整数，严格超过才提示。long-body 按节点 TID 豁免，long-file、long-subtree、long-entry 按文件 TID 豁免。沿用 diag_ignore.json 的 advice 数组。review-sections 建议按问题复核分节，review-embeds 建议核对内联定义。embeds 只列贡献最大的两项直接展开，包含重复次数及其嵌套内容。体检不会执行任何修改。

## 写后提示

在 advice.reading 设置 onWrite 为 true，默认关闭。首次超过阈值或已经超限且本次增长至少 300 字符时显示一行，最多两个定位。工具 JSON 增加 reading_delta，未触发时省略。变更定义影响超过 20 个文件时返回 partial 和文件数，请按需运行专项检查。unavailable 表示提示计算未完成，写入状态以原回执为准。

## 拆分与移动预演

两侧 CLI 支持 `nodekb plan plan.json --kb <库路径> --reading`，计划文件名用 `-` 可从 stdin 读取。追加 `--json` 输出完整结构和 reading 字段。省略 --reading 保留原计划报告。只读预演，临时投影结束后清理，无 apply 或 execute。冲突或投影新增错误时退出码为 2。DSH 的 plan 不接受 --out。

计划示例。实际使用时替换为当前库已有的完整 TID 与尚未占用的目标路径。

```json
[{"op":"split","from":"doc:guide","nodes":["doc:guide:2"],"to":"doc/setup.md","title":"安装","pointer":true}]
```

move 将二级节或顶层显式节点移到已有文件，例如 `[{"op":"move","node":"doc:guide:2","to":"doc:setup"}]`。多步计划用上一步投影中的 TID。不能把三级标题直接当作段节点。

- reading.files 按物理路径列出前后指标。缺失一侧为 null，含间接影响。只统计可见内容，文件原文包含同文件内的隐藏段。最大正文为该文件内单个节点的最大展开长度。整支从文件节点渲染，含标题、跨文件子节点及定义消重。碎片为原文少于 500 字符的可见文件。
- reading.moved 包含跨文件节点及位置变化节点的正文、auto、显式节点链接的来源 TID 和旧地址复用标记。正文之外仍须核对上层 tid_map、reference_rewrites、parent_changes 和 tscl_definitions.owner_changes。
- auto.first_chars 包含首屏续读提示。pages 含第一页，total_chars 含所有续读提示。目录视图只计目录，进入正文另计。渲染失败或超过 256 页的 auto 标为 null。基线结构错误未消除时可能返回 unavailable。
- 文本最多展示五个文件和三个节点。最大文件缩短不能直接折算为问答节省量。仍需核对外部脚本、旧地址同名错指和真实问题的导航路径。
