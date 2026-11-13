# NodeKB —— 节点化项目知识库 接口设计（SPEC v0.3.0，.nodekb 递归）

## 1. 目标与定位

**md 文件即资料库，节点是 md 中以标记标定的文本块**；NodeKB 是纯解析/渲染层（零持久化状态），提供 read / search / diag 供 Agent（MCP）与人类（dump/WebUI）使用。

设计基线：

- **库根 = 技能文件夹下 `.nodekb/`**，递归解析其内全部 md——任意目录结构、任意嵌套、自定义类型天然支持。
- **写 = 直接写 `.nodekb` 下的 md**；无 edit 命令；版本/回滚由编辑工具链的文件追踪承担。
- **所有文本皆节点**：显式 `<node>` 段 + 隐式 `##` H2 段统一成节点。
- 单一真源天然成立：无第二存储、无同步、无单点故障。

## 2. 节点模型（.nodekb 递归）

```
.nodekb/                     ← 库根（tid=root）
├── doc/                     ← 文件夹节点（type=doc，parent=root）
│   ├── 01.md                ← 文件节点（tid=doc:01，parent=doc）
│   │   ├── <node name="a">  ← 第一个 <node> = 文件根（parent=文件节点）
│   │   │   └── <node name="b">   ← b.parent 缺省 = a（文件根）
│   │   └── ## 概述           ← 隐式段（parent 缺省 = 文件根）
├── ModelInfo/               ← 自定义文件夹（type=modelinfo）
│   └── readme.md
```

### 层级与缺省规则（1.5.8 起：parent 缺省由**结构**决定）

| 元素 | 节点 | type | parent 缺省 |
|---|---|---|---|
| 文件夹（递归） | 文件夹节点 | **文件夹名** | 父文件夹 |
| md 文件 | 文件节点 | 文件夹名 | 所在文件夹 |
| `<node name="X">` 顶层平铺 | 显式节点 | 文件夹名 | **文件节点**（彼此并列兄弟） |
| `<node name="X">` 嵌套写法 | 显式节点 | 文件夹名 | **外层 `<node>`**（栈顶） |
| `## 标题`（非节点文本） | 隐式段节点 | 文件夹名 | **恒为文件节点**（1.5.7） |

- 段边界只认 `#` / `##`：`###` 及更深不建节点、也不切段，属于段正文。
- 属性单双引号等价；`tid=` 是 `name=` 的别名；`title=` 另给显示名。
- 缺 name（或 tid）的 `<node>` 整段按正文处理并报 warning；未闭合的 `<node>` / `<tscl>` 由解析器收尾兜底报 error。

### 引用（1.1 起双语法 + 旧语法兼容）

- `[[node="tid 或相对路径"]]` —— 渲染成 Markdown 链接，**不复制正文**。
- `[[tscl="id"]]` —— 值嵌入：替换成 `<tscl id="…">…</tscl>` 的定义体；同一个 id 全库只能定义一次。
- `[[旧TID]]` —— 旧语法，1.x 兼容（指向定义则展开、指向节点则出链接），diag 报 warning，2.0 移除。
- 围栏（``` 与 ~~~，同一份 fence 状态机）与行内代码里的标记一律当示例：不解析、不计引用、改名不动。
- 循环引用报错（含重复节点源行号）；悬空引用保留原文 + diag 报告。
- 物理唯一、逻辑多态：文本只存在于 `.nodekb` 的 md 一处，投影出现在所有引用处。

## 3. TID 规范

- 文件夹/文件/段节点由程序派生：`{文件夹tid}:{文件名slug}`、`{文件tid}:{章节号}`。
- 显式 `<node name>` 即完整 TID（全局唯一，重复解析报错）。
- 命名字符集：`a-z0-9 中文 . _ - :`；段级优先章节号（`## 3.1` → `:3.1`），否则序号。

## 4. 命令接口（CLI 与 MCP 同签名）

```
read <tid> [--node] [--toc] [--raw] [--hidden] [--json] [--kb N | --lib 技能目录或.nodekb]
search <query> [--type T] [--limit N] [--hidden] [--json] [--kb N | --lib …]
diag [--json] [--kb N | --lib …]
dump --out <dir> [--kb N | --lib …]
register <name> <技能目录>      # 自动创建 .nodekb 库根 + 初始化内嵌 git
list [--json]
vcs init|status|commit [--msg …] [--kb N | --lib …]   # 版本控制
webui [--host 127.0.0.1] [--port 8666]   # 只读本地 WebUI
```

- read：默认整支渲染投影（[[TID]] 展开，文件/文件夹引用展开整支子树）；`--toc` 目录视图；`--raw` 元信息（含 source 行号）；`--maxlen` 整支字符上限（默认 50000，`0`=不限；超限报错并建议 `--node`/小节）。
- search：自建 2-gram 倒排（实时），中文自然语言可用，多词加权，LIKE 兜底；`offset` 分页续读、`snippet` 片段窗口；命中 `tid` 为稳定句柄（位置型段落上溯到文件/显式节点）、`ref` 为实际命中节点、`positional` 标记；片段保留换行/缩进。
- diag：悬空/循环引用（循环含源行号）、孤儿节点、树环、重复 TID、位置型 TID 引用（`文件:序号`）、内容漂移（≥40 字符跨节点物理重复块，最多报 20 条）、节点内重复行（≥40 字符正文/命令行同节点 2+ 次，跳过围栏/表格/纯符号行，最多报 20 条）。
- 解析健壮性：` ``` ` 围栏内不切分（`##`/`<node>` 按原文）、BOM 剥除、重复 TID 可在传入 problems 时降级「跳过冲突项 + 其余照读」。
- 错误语义：未找到/前缀歧义时列出候选；`--lib` 路径不存在时报错同时给出原参数。

## 5. MCP 通用化

- 只配置一个 nodekb 本体 MCP（stdio），目标库通过 `kb`（注册名或路径）选择。
- 十一工具（与 Node 版 dsh-nodekb 1.6.0 插件逐字对齐）：
  `kb_list` / `kb_read` / `kb_search` / `kb_diag` / `kb_backlinks` /
  `kb_rename` / `kb_write` / `kb_hide` / `kb_init` / `kb_register` / `kb_vcs_status`。
- `kb_read`：`mode`（subtree/node/toc/raw）+ `offset/limit` 行窗（两套坐标：本节点正文行 / 渲染行）+
  `find`（只回命中行，整串没中按词退让）+ `depth`（toc 层数）+ `maxlen`（超限截断 + 续读 offset）。
- `kb_diag` 三档（errors/warnings/advice）；`format="json"` 不抛异常，按 `exit_code` 分支。
- `kb_write` 四 mode（append/replace/create/node）+ 四道静默损坏拦截，写后自检有 error 不快照；
  归档（隐藏）节点默认拒写，`allow_hidden: true` 才写。
- `kb_rename` 同目录约束 + 三语法引用与 `tid=/name=/parent=` 属性重写 + 收尾自检；
  CLI `rename --batch <计划.json>` 批量改名（计划数组逐条重读库执行，中途失败即停并列出已完成）。
- `kb_hide` 归档/恢复一个入口（`target` 归档、`unhide` 恢复，二选一互斥）：正文整段搬进同目录
  `.hidden/` 归档文档（按 `rules.json` `limits.bytes` 打包，放不下才新建；单条超上限仍归档、
  回执带 oversize）；TID 与父节点不变，未编号段改 `<文件TID>:archived-N` 并回写子节点 `parent`；
  锚点（前后兄弟）记在侧车 `.hidden/.archive.json`，`unhide` 按锚点插回原位；文件节点整份移进/移出
  `.hidden/`；手写 `{hidden}`/`hidden="true"` 的 unhide 只去标记。读/检索默认不含归档节点，
  `include_hidden` 才见（按 TID 直读归档节点不受限）。
- `kb_init` 幂等铺骨架（README/entry/overview/lessons/todo/diag_ignore）+ git init；
  `kb_register` 只登记已存在的库，写 `<cwd>/kb_registry.json`。
- 注册表多源合并（先到先得）：包内 → `<cwd>/kb_registry.json` → `<cwd>/.nodekb/kb_registry.json`
  → `~/.dsh/nodekb/registry.json`（只读兼容 DSH 插件登记）。
- Agent 典型流程：读 = `kb_list` → `kb_search` → `kb_read`；写 = `kb_init` → `kb_write` → `kb_diag`。
- **不移植**（DSH 宿主专属，理由存档）：notice.js（插件版本升级提醒——MCP 无版本契约）与
  config.js（宿主 YAML 配置桥接——MCP 直接读文件注册表、advice 用默认阈值）。
- 行为差异存档：Python 侧**每次解析后**都 autosnap（Node 只在写/改名后）——不影响「共用同一份库」的判据，
  且 vcs 护栏（show-toplevel 比对 + 目录必须叫 .nodekb）已消除误提交父仓库的隐患。

## 6. WebUI（人类只读界面 · 树状图）

`python -m kb webui`：纯只读本地 HTTP server（stdlib http.server，零依赖；单 HTML 内联 CSS/JS 零 CDN）。仅绑 127.0.0.1，默认端口 8666。

- **树状图**（暗色）：**父左子右**的确定性布局（同步计算，无动画依赖）；节点 = 方形文本框（深色底 + 类型色描边，显示 `name` 上限 50 字符）。
- **折叠**：默认全部展开；双击节点折叠/展开子分支（折叠时框外左上角标注显示 `类型 ＋N`）；类型筛选时隐藏分支整支跳过。
- **节点标注**：外框描边显示类型色，框外左上角小字显示 `类型 · 子分支数`。
- **画布尺寸**：显式写入 px 宽高（canvas 是替换元素，仅给 top/right/bottom 会退回属性尺寸）；窄屏（<900px）侧栏自动收窄；左侧栏类型筛选区固定 180px 高度滚动，保证「层级/视图调节」始终可见。
- **右侧详情面板**：`top:47px` 起，避开顶部毛玻璃横栏；点击节点只更新面板与高亮，不移动画布（不再重置视图）。
- **适配**：「重新适配」可读优先（≥0.3，必要时左上对齐）；「全部适配」全貌优先（允许缩到 0.03）。
- **左侧栏**：类型 chip 筛选 + 层级树（点击定位居中）+ 视图调节（横向/纵向间距、线明度）。
- **详情**：点击节点 → 右侧面板（markdown 渲染，引用展开；整支/仅节点/元信息）；滚轮缩放（文本同步缩放）、拖空白平移、Esc 关闭。
- 无任何编辑入口；改文档 = 直接改 `.nodekb` 下的 md。

只读接口（JSON，错误统一 `{"error": …}`）：

| 路由 | 参数 | 返回 |
|---|---|---|
| `/api/list` | – | `{"libraries": {name: 技能目录}}` |
| `/api/graph` | `kb` | `{"nodes": [{tid,title,name,type,kind,nchar}], "edges": [{s,t,r: p|r}]}`（r=p 父链 / r=ref 转译引用） |
| `/api/tree` | `kb` | `{"tree": 递归树, "total": N}`（每节点 tid/title/type/source/children） |
| `/api/toc` | `kb, tid` | `{"tid", "lines": [目录行]}`（tid 缺省 root） |
| `/api/read` | `kb, tid, node` | `{"tid", "title", "type", "source", "text"}`（渲染文本，node=1 仅单节点） |
| `/api/raw` | `kb, tid` | `{"tid", "type", "title", "parent_tid", "sort", "source", "content"}` |
| `/api/search` | `kb, q, type, limit, offset` | `{"total", "count", "offset", "hits"}`（hit: tid 稳定句柄/ref/positional/type/title/source/snippet） |

## 7. 版本控制（内嵌 git，自动快照）

- 仓库根 = `.nodekb/` 自身（只版本化知识库，不碰技能目录其它文件）；`.git` 等点目录解析时跳过。
- 初始化：`register` 自动；既有库 `kb vcs init` / MCP `kb_vcs_init` 一次即可。
- 自动快照：每次解析库后若仓库有变更即 `commit`（`autosnap: N 处变更`），零手动操作；线程锁防并发（WebUI）。
- 手动：`vcs status`（repo/last_commit/dirty/kinds）、`vcs commit --msg`。
- git 缺失或非仓库：全部静默跳过，只读功能不受影响。

## 8. 存储位置

- 库 = 技能文件夹下 `.nodekb/`，md 递归组织（任意目录结构）。
- 技能目录原 doc/ 等保留为备份（迁移时复制，不删除）。
- 版本历史由 `.nodekb` 内嵌 git 仓库承担（自动快照，见 §7）。

## 9. 验证清单（回归门禁）

- [x] `.nodekb` 递归解析：文件夹/文件/隐式段/显式 `<node>` 四级。
- [x] 缺省规则：type=文件夹名；parent=文件内第一个 `<node>` name，否则文件节点。
- [x] 自定义文件夹类型（ModelInfo → modelinfo）与嵌套子目录。
- [x] `<node>` 单行/多行/嵌套（内层单行闭合）。
- [x] `[[TID]]` 展开；循环报错；悬空 diag 检出。
- [x] 引用文件/文件夹展开整支子树（`[[文件TID]]` 不再丢 `##` 小节）；显式 `<node>` 原子引用只展开自身（kind 规则，不连带同文件兄弟）。
- [x] read 整支 / --toc / --raw / --maxlen（超限报错、0=不限）；search 中文多词；dump 导出。
- [x] 围栏内 `##` 不切分、BOM 剥除；重复 TID 降级（problems 收集）实测。
- [x] diag 结构 + 内容级实测（三个真实库，508 / 342 / 154 节点）：结构 0 错误；漂移/节点内重复实测检出模板类与整段拷贝。
- [x] 显式节点转译不连带兄弟 / 节点内重复行 lint 回归测试通过；真实库入口页渲染 13.2k→8.9k 字符（-33%），重复命令块 4→1、3→1。
- [x] 位置型 TID 引用 / 内容漂移 / 循环源行号 / 前缀歧义候选 回归测试通过。
- [x] search 稳定句柄实测：命中 `tid` 为文件/锚点节点（非位置型），`ref` 为位置型小节，`positional` 标记，片段保留换行；裸前缀查询（如 `fact:mod`）列出候选。
- [x] MCP 六工具交互正常；重复 TID 报错。
- [x] vcs：register 自动 init；改动后读取自动快照（`autosnap: N 处变更`）实测；`.git` 点目录不污染节点树；三个真实库已初始化并含初始快照。
- [x] WebUI：/api/list·graph·tree·toc·read·raw·search 全接口实测通过；树状图（父左子右/确定性布局/折叠/类型标注/chip 筛选/详情面板/间距与线明度滑杆/两种适配）浏览器实测通过。
