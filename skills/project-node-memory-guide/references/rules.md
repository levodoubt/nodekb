# 库自己的规矩（`.nodekb/rules.json`）

`diag_ignore.json` 负责忽略警告，`rules.json` 负责库内规范。没有这个文件时行为完全不变。

```json
{
  "refStyle": { "default": "plain", "doc": "expand", "lessons": "expand" },
  "limits": { "bytes": { "default": 12288, "lessons": 4096 } },
  "advice": { "excludeDirs": { "merge-fragments": ["git-history"] } },
  "layout": { "sentenceLine": { "default": false, "doc": true } }
}
```

- 目录键是文件相对库根的**第一段目录**（`doc`、`lessons`…）；库根下的散文件在 `refStyle` / `limits.bytes` 里用 `.` 表示，`layout.sentenceLine` 不接受 `.`，根目录只能通过 `default` 开关。没列出的目录回落到 `default`，连 `default` 都没有就不查。
- `refStyle`：
  - `expand` —— 允许 `[[node="…"]]`；`[[tscl="…"]]` **只允许指向 `fact:` 开头的定义**（随手写的常量不许到处展开）。
  - `plain` —— 不许写 `[[…]]`，要写就写反引号里的纯文本（TID 仍可读，只是不建链接）。
- `limits.bytes`：单个文件的体积上限（字节）。超了报 warning，fix 是「拆成几个文件，或把这条规则改掉」。**`kb_hide` 归档打包也读它**：往 `.hidden/` 里挑放得下的归档文档，放不下就新建——所以给某目录设小上限，也会让该目录的归档文档更快分家。
- `advice.excludeDirs`：按 advice code 排除目录，支持 `merge-fragments`、`long-body`、`long-file`、`long-subtree`、`long-entry`。值是库根相对的 POSIX 目录数组，目录自身及其全部后代都豁免；例如 `["git-history"]` 不影响 `git-history-notes`。拒绝绝对路径、`..`、空段或 `.` 段；非法项被跳过并经 rules 诊断报 warning。
- `layout.sentenceLine`：按顶层目录声明「一句一行」，默认关闭。目录键必须是顶层目录名（不能含路径分隔符，也不能是 `.` 或 `..`；可以含点如 `a.b`），值为 `true`/`false`，未列出的目录回落到 `default`，没有 `default` 就关闭。启用后检查同一段内「上一行结尾不是句子边界而下一行仍在同一段」的续行，报带文件行号的 `rules-sentence-line` warning（不改文；`--strict` 时也失败）。豁免围栏、行内代码、front matter、数学块、`tscl` 定义块（含引用块内的定义块）、标题、表格、列表及其续行、缩进代码、引用标签行、HTML 与 `node`/`tscl` 标签行、跨行链接与硬换行；行尾的句末引号/括号、冒号、句号/省略号视为句子边界（小数 `3.14` 中的点不算；行内 Markdown 链接按链接文字判定）。
- 围栏里的示例、行内代码里的写法都不算违规；报错带库内相对路径与文件行号。
- `rules.json` 写坏了（不是 JSON、字段非法）只报一条 warning，不会让库读不了。

规则是**声明式检查**，工具不会替你自动改写：违规照常报出来，改不改由你决定。

## 换个库抄这里的现成配置

- 单库小项目（值不值得拆）：不用建。
- 多目录、只有 `doc/` 需要展开引用、`lessons/` 要纯文本：`{"refStyle":{"default":"plain","doc":"expand"}}`。
- 文件体积门禁（例如 doc 12 KB、lessons 4 KB）：`{"limits":{"bytes":{"default":65536,"doc":12288,"lessons":4096}}}`。

## 阅读与检索

`advice.reading` 可设正整数 bodyChars、fileChars、subtreeChars、entryChars，默认 1500、4000、5000、800。onWrite 为布尔值，默认 false。超线只建议，旧客户端可能告警。

`search.aliases` 配单向词表，每词至多八个别名，展开一次。search.roles 按最长文件或目录路径匹配。仅 ranked 使用。
