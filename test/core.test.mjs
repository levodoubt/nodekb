/**
 * NodeKB 核心回归测试（md 即库：.nodekb 递归解析 → 节点树 → 命令）。
 *
 * 迁移自 `tests/test_core.py`（Python 1.6.1 实现，91 个 test 方法），类名/方法名逐一保留。
 * 语义以 `lib/engine/*`（逐字节复制自 DSH，语义冻结）为准；两端行为差异见
 * `D:\desktop\1\1\.work\core-test-mapping.md` 的「迁移差异」列与文件内 `迁移差异` 注释。
 */

import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

import { cmdDiag, cmdRead, cmdSearch } from '../lib/engine/commands.js'
import { collectDefs } from '../lib/engine/defs.js'
import { diag as diagEngine } from '../lib/engine/diag.js'
import { parse_library } from '../lib/engine/mdlib.js'
import {
  expand,
  render_node,
  render_subtree,
  resolve_path,
  toc_lines,
  TransclusionError,
} from '../lib/engine/render.js'
import { formatRename, renameFileNode } from '../lib/engine/rename.js'
import { scaffold } from '../lib/engine/scaffold.js'
import {
  commit as vcsCommit,
  gitAvailable,
  init as vcsInit,
  maybeAutosnap,
  status as vcsStatus,
} from '../lib/engine/vcs.js'
import { KbError, loadLibrary, loadRegistry, openLibrary, registerExisting } from '../lib/library.js'
import { backlinks, diagLibrary, looksLikeExistingProject } from '../lib/ops.js'
import {
  cleanupAll,
  ctxOf,
  exists,
  gitHead,
  globFiles,
  hideAt,
  libOf,
  makeLib,
  mkTemp,
  nodekbOf,
  parse,
  parseSoft,
  readJson,
  readText,
  writeAt,
  writeBytes,
  writeText,
} from '../testutil/core.mjs'

after(cleanupAll)

/** 引擎 diag 的 JSON 文本（Python `commands.cmd_diag` 直接回 JSON 字符串） */
function diagText(nodes, opts = {}) {
  const { report, code } = cmdDiag(nodes, opts)
  return { out: JSON.stringify(report, null, 2), code, report }
}

/** `lib/ops.js` 的编排版 diag：自己算 advice 且让引擎自己收集定义表问题 */
function libDiagText(nodes, nodekb, opts = {}) {
  const { report, code } = diagLibrary(nodes, { nodekb, ...opts })
  return { out: JSON.stringify(report, null, 2), code, report }
}

// ---------------------------------------------------------------------------
// TestParse
// ---------------------------------------------------------------------------
describe('TestParse', () => {
  it('test_folder_and_file_nodes', () => {
    const tmp = makeLib({ '01-概述.md': '# 概述\n\n## 1.1 目标\n\n正文A。\n' })
    const nodes = parse(tmp)
    assert.ok(nodes.has('root'))
    assert.ok(nodes.has('doc')) // 文件夹节点
    assert.equal(nodes.get('doc').type, 'doc')
    assert.ok(nodes.has('doc:01-概述')) // 文件节点
    assert.equal(nodes.get('doc:01-概述').parent_tid, 'doc')
    assert.ok(nodes.has('doc:01-概述:1.1'))
    assert.equal(nodes.get('doc:01-概述:1.1').content, '正文A。')
  })

  it('test_custom_folder_type', () => {
    // ModelInfo 自定义文件夹 → type=modelinfo
    const tmp = makeLib({ 'readme.md': '# 模型信息\n' }, 'ModelInfo')
    const nodes = parse(tmp)
    assert.ok(nodes.has('modelinfo'))
    assert.equal(nodes.get('modelinfo').type, 'modelinfo')
    assert.ok(nodes.has('modelinfo:readme'))
    assert.equal(nodes.get('modelinfo:readme').type, 'modelinfo')
  })

  it('test_explicit_node_nested_defaults_to_outer', () => {
    // 嵌套显式节点缺省挂**外层节点**
    const tmp = makeLib({ '02.md': '<node name="a">根\n<node name="b">子</node>\n</node>\n' })
    const nodes = parse(tmp)
    assert.equal(nodes.get('a').parent_tid, 'doc:02')
    assert.equal(nodes.get('b').parent_tid, 'a')
    assert.equal(nodes.get('b').content, '子')
  })

  it('test_top_level_nodes_are_siblings', () => {
    // 1.5.8：顶层平铺的显式节点并列挂**文件节点**（不再链到第一个 <node>）
    const tmp = makeLib({ '02.md': '<node name="a">一</node>\n<node name="b">二</node>\n' })
    const nodes = parse(tmp)
    assert.equal(nodes.get('a').parent_tid, 'doc:02')
    assert.equal(nodes.get('b').parent_tid, 'doc:02')
  })

  it('test_section_parent_is_file_node', () => {
    // 1.5.7：## 段的父节点**恒为文件节点**（不挂显式节点）
    const tmp = makeLib({ '01.md': '<node name="a">一</node>\n\n## 1.1\n\n段正文\n' })
    const nodes = parse(tmp)
    assert.equal(nodes.get('doc:01:1.1').parent_tid, 'doc:01')
  })

  it('test_no_node_parent_to_file', () => {
    // 无 <node> 的文件：H2 段 parent = 文件节点
    const tmp = makeLib({ '01.md': '## 1.1\n\n正文。\n' })
    const nodes = parse(tmp)
    assert.equal(nodes.get('doc:01:1.1').parent_tid, 'doc:01')
  })

  it('test_explicit_node_full_attrs', () => {
    const tmp = makeLib({ '03.md': '<node name="a" parent="b" type="fact">值</node>\n' })
    const nodes = parse(tmp)
    assert.equal(nodes.get('a').parent_tid, 'b')
    assert.equal(nodes.get('a').type, 'fact')
  })

  it('test_attrs_single_quote_and_aliases', () => {
    // 单双引号等价；tid= 是 name= 的别名；title= 给显示名
    const tmp = makeLib({
      '01.md': "<node name='a' title='显示名'>正文</node>\n<node tid=\"b\">另一节</node>\n",
    })
    const nodes = parse(tmp)
    assert.equal(nodes.get('a').title, '显示名')
    assert.ok(nodes.has('b'))
    assert.equal(nodes.get('b').parent_tid, 'doc:01')
  })

  it('test_h3_does_not_split', () => {
    // 段边界只认 #/##：### 及更深不建节点、不切段
    const tmp = makeLib({ '01.md': '## 1.1\n\n正文\n\n### 1.1.1\n\n深正文\n' })
    const nodes = parse(tmp)
    assert.ok(nodes.has('doc:01:1.1'))
    assert.ok(!nodes.has('doc:01:1.1.1'))
    assert.ok(nodes.get('doc:01:1.1').content.includes('深正文'))
  })

  it('test_lines_track_source', () => {
    // lines 与 content 逐行对齐（H1/标签行被剔除后行号仍指源文件）
    const tmp = makeLib({ '01.md': '# 标\n\n## 1.1\n\n第一行\n第二行\n' })
    const nodes = parse(tmp)
    const sec = nodes.get('doc:01:1.1')
    assert.equal(sec.content, '第一行\n第二行')
    assert.deepEqual(sec.lines, [5, 6])
    assert.equal(sec.content_line, 5)
  })

  it('test_unclosed_node_is_problem', () => {
    // 未闭合 <node>：解析收尾兜底报问题（diag 定级 error）
    const probs = []
    const tmp = makeLib({ '01.md': '<node name="a">没闭合\n\n## 1.1\n\n被吞\n' })
    const nodes = parseSoft(tmp, probs)
    assert.ok(probs.some((p) => String(p).includes('未闭合的 <node>')))
    assert.ok(!nodes.has('doc:01:1.1')) // 段被吞进节点正文
    const { report, code } = diagEngine(nodes, { problems: probs })
    assert.equal(code, 2)
    assert.ok(report.errors.some((e) => e.includes('未闭合的 <node>')))
  })

  it('test_unclosed_tscl_is_problem', () => {
    const probs = []
    const tmp = makeLib({ '01.md': '<tscl id="v">1\n\n## 1.1\n\n被吞\n' })
    parseSoft(tmp, probs)
    assert.ok(probs.some((p) => String(p).includes('未闭合的 <tscl>')))
  })

  it('test_tscl_body_is_verbatim', () => {
    // 宏体内 ## 与 </node> 一律原文（tscl_open 状态机）
    const tmp = makeLib({
      '01.md': '## 1\n\n<tscl id="v">\n## 不是标题\n</node> 也不是\n</tscl>\n\n## 2\n\n真段\n',
    })
    const nodes = parse(tmp)
    const cnt = (nodes.get('doc:01:1').content.match(/## 不是标题/g) || []).length
    assert.equal(cnt, 1)
    assert.ok(nodes.has('doc:01:2'))
  })

  it('test_fence_tilde', () => {
    // ~~~ 围栏与 ``` 同等：内部 ## 不切分
    const tmp = makeLib({ '01.md': '# F\n\n~~~\n## not a heading\n~~~\n\n## Real\n正文\n' })
    const nodes = parse(tmp)
    assert.ok(!nodes.has('doc:01:not a heading'))
    assert.ok(nodes.has('doc:01:1'))
    assert.equal(nodes.get('doc:01:1').title, 'Real')
  })

  it('test_duplicate_tid_raises', () => {
    const tmp = makeLib({
      '01.md': '<node name="x">1</node>\n',
      '02.md': '<node name="x">2</node>\n',
    })
    // Python ValueError → JS 普通 Error（引擎约定：解析期冲突直接抛）
    assert.throws(() => parse(tmp), /重复 TID: x/)
  })
})

// ---------------------------------------------------------------------------
// TestRender
// ---------------------------------------------------------------------------
describe('TestRender', () => {
  it('test_tscl_ref_expands_value', () => {
    const tmp = makeLib({ '02.md': '## 2.1\n\n版本是 [[tscl="fact:ver"]]。\n' })
    writeText(path.join(nodekbOf(tmp), 'doc', '00.md'), '<tscl id="fact:ver">20261003.0.0</tscl>\n')
    const nodes = parse(tmp)
    const text = render_node(nodes, 'doc:02:2.1', ctxOf(tmp, nodes))
    assert.ok(text.includes('版本是 20261003.0.0。'))
    assert.ok(!text.includes('[[tscl='))
  })

  it('test_legacy_def_ref_still_expands', () => {
    // 旧语法指向定义：先查定义再查节点（1.x 兼容）
    const tmp = makeLib({ '02.md': '## 2.1\n\n版本是 [[fact:ver]]。\n' })
    writeText(path.join(nodekbOf(tmp), 'doc', '00.md'), '<tscl id="fact:ver">20261003.0.0</tscl>\n')
    const nodes = parse(tmp)
    const text = render_node(nodes, 'doc:02:2.1', ctxOf(tmp, nodes))
    assert.ok(text.includes('20261003.0.0'))
  })

  it('test_node_ref_renders_link_not_value', () => {
    // 1.1 起 [[node="x"]] 只渲染链接，不复制正文
    const tmp = makeLib({ '02.md': '# Alpha\n\n## A\n\nAAA\n' })
    writeText(path.join(nodekbOf(tmp), 'doc', 'entry.md'), '# 入口\n\n[[node="doc:02"]]\n')
    const nodes = parse(tmp)
    const text = render_node(nodes, 'doc:entry', ctxOf(tmp, nodes))
    assert.ok(text.includes('[Alpha]'))
    assert.ok(text.includes('doc/02.md'))
    assert.ok(!text.includes('AAA'))
  })

  it('test_subtree_two_pass_no_def_dup', () => {
    // 两遍渲染：定义体只出现一次（不在输出中出现两遍）
    const tmp = makeLib({
      '01.md': '# 文件\n\n<tscl id="v">V1</tscl>\n\n<node name="a">值是 [[tscl="v"]]</node>\n',
    })
    const nodes = parse(tmp)
    const text = render_subtree(nodes, 'doc:01', 1, ctxOf(tmp, nodes))
    assert.equal((text.match(/V1/g) || []).length, 1)
  })

  it('test_cycle_detected', () => {
    // tscl 定义互引成环
    const tmp = makeLib({
      'a.md': '<tscl id="x">见 [[tscl="y"]]</tscl>\n',
      'b.md': '<tscl id="y">见 [[tscl="x"]]</tscl>\n',
    })
    const nodes = parse(tmp)
    const defs = collectDefs(nodes).defs
    assert.throws(
      () => expand('见 [[tscl="x"]]', nodes, [], { defs }),
      (e) => e instanceof TransclusionError && String(e.message).includes('循环引用'),
    )
  })

  it('test_dangling_ref_diag', () => {
    const tmp = makeLib({ '01.md': '见 [[node="nope"]]。\n' })
    const { out, code } = diagText(parse(tmp))
    assert.equal(code, 2)
    assert.ok(out.includes('悬空引用'))
  })

  it('test_render_subtree', () => {
    const tmp = makeLib({ '01.md': '# 标题\n\n## 1.1\n\n正文。\n' })
    const nodes = parse(tmp)
    const text = render_subtree(nodes, 'doc:01')
    assert.ok(text.includes('# 标题'))
    assert.ok(text.includes('## 1.1'))
  })

  it('test_resolve_path_root_forms', () => {
    const tmp = makeLib({ '01.md': '# A\n' })
    const nodes = parse(tmp)
    assert.equal(resolve_path(nodes, ''), 'root')
    assert.equal(resolve_path(nodes, '.'), 'root')
    assert.equal(resolve_path(nodes, './'), 'root')
  })
})

// ---------------------------------------------------------------------------
// TestCommands
// ---------------------------------------------------------------------------
describe('TestCommands', () => {
  it('test_read_node_and_toc', () => {
    const tmp = makeLib({ '01.md': '# 概述\n\n## 1.1\n\n正文A。\n' })
    const nodes = parse(tmp)
    const res = cmdRead(nodes, 'doc:01:1.1', { node: true })
    assert.equal(res.code, 0)
    assert.equal(res.text, '正文A。')
    const toc = cmdRead(nodes, 'doc', { toc: true })
    assert.ok(toc.text.includes('doc:01'))
  })

  it('test_read_window_and_offsets', () => {
    // 1.5.9：offset/limit 行窗 + 两套坐标
    const body = Array.from({ length: 30 }, (_, i) => `第${i + 1}行`).join('\n')
    const tmp = makeLib({ '01.md': '# 大\n\n' + body + '\n' })
    const nodes = parse(tmp)
    const res = cmdRead(nodes, 'doc:01', { offset: 3, limit: 5 })
    assert.equal(res.code, 0)
    assert.ok(res.text.includes('[整支第 3–7 行 / 共 '))
    assert.ok(res.text.includes('继续用 offset=8'))
  })

  it('test_read_find_with_fallback', () => {
    const tmp = makeLib({ '01.md': '# F\n\n## 1.1\n\nFresnel reflection coefficient 是 0.3。\n' })
    const nodes = parse(tmp)
    const res = cmdRead(nodes, 'doc:01', { find: 'Fresnel coefficient' })
    assert.equal(res.code, 0)
    assert.ok(res.loose) // 整串没中 → 按词退让
    assert.ok(res.text.includes('找到 1 处'))
    assert.ok(res.text.includes('#L'))
  })

  it('test_read_target_is_def_id', () => {
    // target 是 tscl 定义 id → 回定义体 + 被引列表
    const tmp = makeLib({
      '01.md': '<tscl id="fact:ver">1.5.19</tscl>\n\n<node name="a">版本 [[tscl="fact:ver"]]</node>\n',
    })
    const nodes = parse(tmp)
    const res = cmdRead(nodes, 'fact:ver', {})
    assert.equal(res.code, 0)
    assert.ok(res.text.includes('定义体 <tscl id="fact:ver">'))
    assert.ok(res.text.includes('被引用 1 处'))
  })

  it('test_toc_depth', () => {
    const tmp = makeLib({ '01.md': '# 概述\n\n## 1.1\n\nA\n' })
    const nodes = parse(tmp)
    const res = cmdRead(nodes, 'root', { toc: true, depth: 0 })
    assert.ok(res.text.includes('个子节未展开'))
  })

  it('test_search_chinese', () => {
    const tmp = makeLib({ '01.md': '## 1.1\n\n出图后脸崩了应该修脸。\n' })
    const nodes = parse(tmp)
    const res = cmdSearch(nodes, '脸崩')
    assert.equal(res.code, 0)
    // Python `as_json=True` 回 JSON 文本；JS `cmdSearch` 回 `{result,text}`，JSON 由调用方序列化
    assert.ok(JSON.stringify(res.result).includes('doc:01:1.1'))
  })

  it('test_search_multiword', () => {
    const tmp = makeLib({
      '01.md': '## 1.1\n\n白模测试 denoise 参数。\n',
      '02.md': '## 2.1\n\n白模控制。\n',
    })
    const nodes = parse(tmp)
    const hits = cmdSearch(nodes, '白模 denoise').result.hits
    assert.equal(hits[0].ref, 'doc:01:1.1') // 命中节点
    assert.equal(hits[0].tid, 'doc:01') // 稳定句柄（位置型段落上溯到文件）
    assert.ok(hits[0].positional)
  })

  it('test_search_lines', () => {
    const tmp = makeLib({ '01.md': '## 1\n\nreconcile 出现。\n' })
    const nodes = parse(tmp)
    const hit = cmdSearch(nodes, 'reconcile', { lines: true }).result.hits[0]
    assert.equal(hit.lines[0].line, 3) // 文件行号（## 1=1、空=2、正文=3）
  })

  it('test_backlinks_node_and_def', () => {
    const tmp = makeLib({
      '01.md':
        '<tscl id="fact:v">V</tscl>\n\n<node name="a">用 [[tscl="fact:v"]] 与 [[node="doc:02"]]</node>\n',
      '02.md': '# 二号\n',
    })
    const nodes = parse(tmp)
    const res = backlinks(nodes, 'fact:v')
    assert.equal(res.count, 1)
    assert.equal(res.backlinks[0].tid, 'a')
    const res2 = backlinks(nodes, 'doc:02')
    assert.equal(res2.count, 1)
    assert.equal(res2.backlinks[0].tid, 'a')
  })

  it('test_register_requires_existing_nodekb', () => {
    const tmp = mkTemp()
    // 没有 .nodekb → 拒绝（KbError 对应 Python ValueError）
    assert.throws(() => registerExisting(tmp), (e) => e instanceof KbError)
    fs.mkdirSync(path.join(tmp, '.nodekb'))
    const oldCwd = process.cwd()
    try {
      process.chdir(tmp)
      const entry = registerExisting(tmp)
      assert.equal(entry.path, fs.realpathSync(tmp))
      const reg = loadRegistry()
      assert.equal(reg[path.basename(tmp)].path, fs.realpathSync(tmp))
    } finally {
      process.chdir(oldCwd)
    }
  })

  it('test_kb_init_scaffold', () => {
    const tmp = mkTemp()
    const res = scaffold(path.join(tmp, '.nodekb'))
    assert.ok(res.created.includes('README.md'))
    assert.ok(res.created.includes('index/entry.md'))
    assert.ok(res.created.includes('doc/00-overview.md'))
    // 幂等：再铺一次全部跳过
    const res2 = scaffold(path.join(tmp, '.nodekb'))
    assert.deepEqual(res2.created, [])
    // Python: 误传上级目录（有 README.md/doc 但没有 .nodekb）→ 拒。
    // JS 引擎 scaffold.js 没有这道护栏，护栏在 ops 层（CLI/MCP 的 init 入口调用它）。
    const parent = mkTemp()
    fs.writeFileSync(path.join(parent, 'README.md'), '# 项目\n', 'utf8')
    assert.equal(looksLikeExistingProject(parent), true)
  })
})

// ---------------------------------------------------------------------------
// TestWrite
// ---------------------------------------------------------------------------
describe('TestWrite', () => {
  it('test_create_and_append', () => {
    const tmp = makeLib({ '01.md': '# A\n' })
    const res = writeAt(tmp, { target: 'notes/x.md', content: '第一行\n', mode: 'create' })
    assert.equal(res.created, true)
    assert.equal(res.rel, 'notes/x.md')
    // create 已存在 → 拒
    assert.throws(() => writeAt(tmp, { target: 'notes/x.md', content: '再建', mode: 'create' }), /已存在/)
    // append 由工具补结尾换行
    writeAt(tmp, { target: 'notes/x.md', content: '第二行', mode: 'append' })
    const text = readText(path.join(nodekbOf(tmp), 'notes', 'x.md'))
    assert.equal(text, '第一行\n\n第二行\n')
    // 不带 .md 的路径拒（与 Node 一致：库文件必须小写 .md）
    assert.throws(() => writeAt(tmp, { target: 'notes/y', content: '内容', mode: 'create' }))
  })

  it('test_crlf_normalized', () => {
    // 四道拦截①：CRLF 归一 LF，落盘按原文件 eol 拼回
    const tmp = makeLib({ '01.md': '# A\n' })
    const f = path.join(nodekbOf(tmp), 'doc', 'crlf.md')
    writeBytes(f, Buffer.from('# CRLF 文件\r\n\r\n原文\r\n', 'utf8'))
    writeAt(tmp, { target: 'doc/crlf.md', content: '追加内容\r\n', mode: 'append' })
    const raw = readText(f)
    assert.ok(!raw.includes('\r\r'))
    assert.ok(raw.endsWith('\r\n'))
  })

  it('test_unbalanced_tags_rejected', () => {
    // 四道拦截②：闭标签多于开标签 → 拒（截断节点）
    const tmp = makeLib({ '01.md': '# A\n' })
    assert.throws(() => writeAt(tmp, { target: 'doc/01.md', content: '正文\n</node>\n', mode: 'append' }))
  })

  it('test_dot_segment_rejected', () => {
    // 四道拦截③：点开头路径 = 隐形文件
    const tmp = makeLib({ '01.md': '# A\n' })
    assert.throws(() => writeAt(tmp, { target: '.draft/x.md', content: '内容', mode: 'create' }), /点开头/)
  })

  it('test_uppercase_md_rejected', () => {
    const tmp = makeLib({ '01.md': '# A\n' })
    assert.throws(() => writeAt(tmp, { target: 'doc/X.MD', content: '内容', mode: 'create' }), /\.md/)
  })

  it('test_bare_target_does_not_create_file', () => {
    // TID 判定顺序：既非已有 TID 也非路径 → 报错，不在库根造文件
    const tmp = makeLib({ '01.md': '# A\n' })
    assert.throws(() => writeAt(tmp, { target: 'readme', content: '内容', mode: 'append' }))
    assert.ok(!exists(path.join(nodekbOf(tmp), 'readme.md')))
  })

  it('test_node_mode_in_place', () => {
    const tmp = makeLib({ '01.md': '<node name="a">旧正文</node>\n' })
    writeAt(tmp, { target: 'a', content: '新正文', mode: 'node' })
    assert.ok(readText(path.join(nodekbOf(tmp), 'doc', '01.md')).includes('新正文'))
    // file 节点的 TID 拒 mode=node
    assert.throws(() => writeAt(tmp, { target: 'doc:01', content: '整篇', mode: 'node' }), /file 节点/)
  })

  it('test_section_write_idempotent', () => {
    // 段写入幂等：连写同一段不累积空行
    const tmp = makeLib({ '01.md': '# A\n\n## 1.1\n\n旧正文\n' })
    writeAt(tmp, { target: 'doc:01:1.1', content: '新正文', mode: 'node' })
    writeAt(tmp, { target: 'doc:01:1.1', content: '再改', mode: 'node' })
    const text = readText(path.join(nodekbOf(tmp), 'doc', '01.md'))
    assert.ok(text.includes('## 1.1\n\n再改\n'))
    assert.ok(!text.includes('旧正文'))
    assert.ok(!text.includes('\n\n\n'))
  })

  it('test_section_heading_rules', () => {
    const tmp = makeLib({ '01.md': '# A\n\n## 1.1 旧名\n\n正文\n' })
    const file = path.join(nodekbOf(tmp), 'doc', '01.md')
    // 首行 = 本段标题 → 剥掉（kb_read 回贴不插第二段）
    writeAt(tmp, { target: 'doc:01:1.1', content: '## 1.1 旧名\n\n新正文', mode: 'node' })
    assert.equal((readText(file).match(/## 1\.1 旧名/g) || []).length, 1)
    // 首行同级标题 → 连标题一起换
    writeAt(tmp, { target: 'doc:01:1.1', content: '## 1.1 新名\n\n更新', mode: 'node' })
    const text = readText(file)
    assert.ok(text.includes('## 1.1 新名'))
    assert.ok(!text.includes('## 1.1 旧名'))
    // 首行更深标题 → 拒
    assert.throws(
      () => writeAt(tmp, { target: 'doc:01:1.1', content: '### 更深\n\nx', mode: 'node' }),
      /更深/,
    )
  })
})

// ---------------------------------------------------------------------------
// TestRename
// ---------------------------------------------------------------------------
describe('TestRename', () => {
  it('test_rename_rewrites_refs', () => {
    const tmp = makeLib({
      '01.md':
        '<node name="a">见 [[node="doc:02"]] 与 [[node="doc:02:1"]] 与旧写法 [[doc:02]]</node>\n',
      '02.md': '# 二号\n\n<node name="b" parent="doc:02">子</node>\n',
    })
    const dir = path.join(nodekbOf(tmp), 'doc')
    const report = renameFileNode(libOf(tmp), 'doc:02', '03-新名')
    assert.ok(report.renamed)
    assert.equal(report.new_tid, 'doc:03-新名')
    const text = readText(path.join(dir, '01.md'))
    assert.ok(text.includes('[[node="doc:03-新名"]]'))
    assert.ok(text.includes('[[node="doc:03-新名:1"]]'))
    assert.ok(text.includes('[[doc:03-新名]]'))
    assert.ok(!text.includes('doc:02'))
    // 子节点的 parent= 也跟着走
    assert.ok(readText(path.join(dir, '03-新名.md')).includes('parent="doc:03-新名"'))
  })

  it('test_rename_fence_untouched', () => {
    const tmp = makeLib({ '01.md': '# 一\n\n```\n[[node="doc:02"]] 是示例\n```\n' })
    const dir = path.join(nodekbOf(tmp), 'doc')
    writeText(path.join(dir, '02.md'), '# 二\n')
    renameFileNode(libOf(tmp), 'doc:02', '03-x')
    assert.ok(readText(path.join(dir, '01.md')).includes('[[node="doc:02"]]')) // 围栏内示例不动
  })

  it('test_rename_slug_collision_rejected', () => {
    const tmp = makeLib({ '01.md': '# 一\n' })
    const dir = path.join(nodekbOf(tmp), 'doc')
    writeText(path.join(dir, '02.md'), '# 二\n')
    writeText(path.join(dir, '02 a.md'), '# 二空格\n')
    // 目标文件存在 → 拒（Python ValueError / JS Error）
    assert.throws(() => renameFileNode(libOf(tmp), 'doc:02', '02 a'))
  })

  it('test_rename_case_only', () => {
    const tmp = makeLib({ '01.md': '# 一\n' })
    const dir = path.join(nodekbOf(tmp), 'doc')
    writeText(path.join(dir, 'Readme.md'), '# R\n')
    const report = renameFileNode(libOf(tmp), 'doc:readme', 'README')
    assert.ok(report.case_only)
    assert.equal(report.new_tid, report.tid)
    assert.ok(exists(path.join(dir, 'README.md')))
  })

  it('test_rename_dry_run', () => {
    const tmp = makeLib({
      '01.md': '<node name="a">[[node="doc:02"]]</node>\n',
      '02.md': '# 二\n',
    })
    const report = renameFileNode(libOf(tmp), 'doc:02', '03-x', { dryRun: true })
    assert.ok(!report.renamed)
    assert.equal(report.rewritten.length, 1)
    assert.ok(exists(path.join(nodekbOf(tmp), 'doc', '02.md'))) // 未动文件
  })
})

// ---------------------------------------------------------------------------
// TestDiag
// ---------------------------------------------------------------------------
describe('TestDiag', () => {
  it('test_diag_legacy_warnings', () => {
    // 旧语法迁移提示：实为宏 → [[tscl=]]；实为节点 → [[node=]]
    const tmp = makeLib({
      '01.md': '<tscl id="v">V</tscl>\n\n<node name="a">[[v]] 与 [[b]]</node>\n',
      '02.md': '<node name="b">B</node>\n',
    })
    const { report, code } = diagText(parse(tmp))
    assert.equal(code, 0) // 旧语法只是 warning
    const warns = report.warnings.join('\n')
    assert.ok(warns.includes('旧语法（实为宏）'))
    assert.ok(warns.includes('旧语法:'))
    assert.ok(warns.includes('[[tscl="v"]]'))
  })

  it('test_diag_positional_ref_downgraded', () => {
    // 1.1 起 node 引用只是链接 → 位置型引用降为 warning
    const tmp = makeLib({ '01.md': '## 3.1\n\n见 [[node="doc:01:3.1"]]。\n' })
    const nodes = parse(tmp)
    const r1 = diagText(nodes)
    assert.equal(r1.code, 0)
    assert.ok(r1.out.includes('位置型 TID 链接'))
    const r2 = diagText(nodes, { strict: true })
    assert.equal(r2.code, 2)
  })

  it('test_diag_dup_def_and_namespace', () => {
    const tmp = makeLib({ '01.md': '<tscl id="v">1</tscl>\n', '02.md': '<tscl id="v">2</tscl>\n' })
    const r1 = diagText(parse(tmp))
    assert.equal(r1.code, 2)
    assert.ok(r1.out.includes('重复定义'))
    // 定义与节点 TID 撞名
    const tmp2 = makeLib({
      '01.md': '<node name="fact:a">A</node>\n',
      '02.md': '<tscl id="fact:a">撞名</tscl>\n',
    })
    const r2 = diagText(parse(tmp2))
    assert.equal(r2.code, 2)
    assert.ok(r2.out.includes('命名空间冲突'))
  })

  it('test_diag_unreferenced_def_and_dangling_tscl', () => {
    const tmp = makeLib({
      '01.md': '<tscl id="v">V</tscl>\n\n<node name="a">用 [[tscl="nosuch"]]</node>\n',
    })
    const { out, code } = diagText(parse(tmp))
    assert.equal(code, 2)
    assert.ok(out.includes('悬空 tscl 引用'))
    assert.ok(out.includes('未被引用的定义'))
  })

  it('test_diag_advice_in_report', () => {
    const tmp = makeLib({ '01.md': '# A\n' })
    const nodes = parse(tmp)
    // 迁移差异④：JS `cmdDiag` 不算 advice，只透传；要 Python `cmd_diag` 的超集
    // 语义（advice 一并收集）走 `lib/ops.js` 的 diagLibrary —— 它让引擎自己收集定义表问题。
    const { out } = libDiagText(nodes, nodekbOf(tmp))
    assert.ok(out.includes('"advice"'))
    assert.ok(out.includes('missing-entry')) // 库根没有 index/entry.md
    assert.ok(out.includes('"def_count"'))
  })

  it('test_diag_tidref_prose', () => {
    const tmp = makeLib({ '01.md': '# A\n\n参见 doc:01x:1.1 的说明。\n' })
    const { out } = diagText(parse(tmp))
    assert.ok(out.includes('不可解析的 TID 文本'))
  })

  it('test_diag_ignore_warnings_group', () => {
    // 1.5.17：warnings 组按整条文案豁免
    const tmp = makeLib({ '01.md': '<node name="a">[[b]]</node>\n', '02.md': '<node name="b">B</node>\n' })
    writeText(path.join(nodekbOf(tmp), 'diag_ignore.json'), JSON.stringify({ warnings: ['旧语法'] }))
    const { out } = diagText(parse(tmp))
    assert.ok(!out.includes('旧语法'))
  })

  it('test_diag_ignore_advice_group', () => {
    const tmp = makeLib({ '01.md': '# A\n' })
    writeText(
      path.join(nodekbOf(tmp), 'diag_ignore.json'),
      JSON.stringify({ advice: [{ code: 'missing-entry' }] }),
    )
    const nodes = parse(tmp)
    // advice 组只在 advice 真的被算出来时才起作用 → 走 diagLibrary
    const { out } = libDiagText(nodes, nodekbOf(tmp))
    assert.ok(!out.includes('missing-entry'))
  })

  it('test_diag_duplicate_blocks', () => {
    const blk = '这是完全相同的长文本块用于漂移检测，必须超过四十个字符才会被记录并上报，请勿删改。'
    const tmp = makeLib({ '01.md': '## 1\n\n' + blk + '\n', '02.md': '## 2\n\n' + blk + '\n' })
    const nodes = parse(tmp)
    const r1 = diagText(nodes)
    assert.equal(r1.code, 0)
    assert.ok(r1.out.includes('内容重复'))
    const r2 = diagText(nodes, { strict: true })
    assert.equal(r2.code, 2)
  })

  it('test_diag_ignores_shared_boilerplate', () => {
    const nav = '> 上级索引：[README.md](../README.md) ｜ 简介原文：[intro.md](intro.md)'
    const params = "- KSampler: sampler=['36', 0] scheduler=sgm_uniform steps=50 cfg=6.0"
    const tmp = makeLib({
      '01.md': '## 1\n\n' + nav + '\n\n' + params + '\n\n真正的正文第一段，足够长以便对比。\n',
      '02.md': '## 2\n\n' + nav + '\n\n' + params + '\n\n另一段正文。\n',
    })
    const { out, code } = diagText(parse(tmp))
    assert.equal(code, 0)
    assert.ok(!out.includes('内容重复'))
    assert.ok(out.includes('"status": "ok"'))
  })

  it('test_diag_ignore_file', () => {
    const blk =
      '这段文字在两个节点里都一样，但属于有意复制的共用说明，需要本地豁免才不报警，长度够四十字符。'
    const tmp = makeLib({ '01.md': '## 1\n\n' + blk + '\n', '02.md': '## 2\n\n' + blk + '\n' })
    writeText(
      path.join(nodekbOf(tmp), 'diag_ignore.json'),
      JSON.stringify({ blocks: ['属于有意复制的共用说明'] }),
    )
    const { out, code } = diagText(parse(tmp), { strict: true })
    assert.equal(code, 0)
    assert.ok(!out.includes('内容重复'))
  })

  it('test_duplicate_degrade_with_problems', () => {
    const tmp = makeLib({
      '01.md': '<node name="x">1</node>\n',
      '02.md': '<node name="x">2</node>\n',
    })
    const probs = []
    const nodes = loadLibrary({ lib: tmp, problems: probs })
    assert.equal(nodes.get('x').content, '1') // 首见者生效
    assert.ok(probs.some((p) => String(p).includes('重复 TID: x')))
    const { out, code } = diagText(nodes, { problems: probs })
    assert.equal(code, 2)
    assert.ok(out.includes('重复 TID: x'))
  })

  it('test_cycle_error_has_source', () => {
    const tmp = makeLib({
      'a.md': '<tscl id="x">见 [[tscl="y"]]</tscl>\n',
      'b.md': '<tscl id="y">见 [[tscl="x"]]</tscl>\n',
    })
    const { out, code } = diagText(parse(tmp))
    assert.equal(code, 2)
    assert.ok(out.includes('循环引用'))
  })

  it('test_ambiguous_prefix_lists_candidates', () => {
    const n = (tid) => ({
      tid,
      title: tid,
      type: 'doc',
      parent_tid: 'root',
      sort: 0,
      content: '',
      source: 'x.md#L1',
      kind: 'section',
      lines: [],
      hidden: false,
      hidden_self: false,
      positional: false,
    })
    const nodes = new Map(['root', 'a:1', 'a:2', 'b:1'].map((t) => [t, n(t)]))
    const res = cmdRead(nodes, 'a', { maxlen: 0 }) // 前缀同时命中 a:1 / a:2
    assert.equal(res.code, 2)
    assert.ok(res.text.includes('候选'))
    assert.ok(res.text.includes('a:1'))
    assert.ok(res.text.includes('a:2'))
  })

  it('test_resolve_fuzzy_unique', () => {
    const tmp = makeLib({ '01.md': '<node name="fact:modid">1</node>\n' })
    const nodes = parse(tmp)
    const res = cmdRead(nodes, 'fact:mod', { node: true, maxlen: 0 })
    assert.equal(res.code, 0)
    assert.equal(res.text, '1') // 唯一模糊命中直接解析
  })

  it('test_prefix_fallback_hits_container', () => {
    // 1.4.2 前缀兜底：doc:01 唯一命中文件节点 doc:01-xx
    const tmp = makeLib({ '01-概述.md': '# 概述\n\n正文\n' })
    const nodes = parse(tmp)
    const res = cmdRead(nodes, 'doc:01', { maxlen: 0 })
    assert.equal(res.code, 0)
    assert.ok(res.text.includes('# 概述'))
  })

  it('test_diag_intra_node_dup_lines', () => {
    const ln = '这条命令行内容足够长，超过四十个字符，用于测试节点内部重复行的漂移检测必须达标。'
    const tmp = makeLib({ '01.md': '## 1\n\n' + ln + '\n' + ln + '\n' })
    const nodes = parse(tmp)
    const r1 = diagText(nodes)
    assert.equal(r1.code, 0)
    assert.ok(r1.out.includes('节点内重复行'))
    const r2 = diagText(nodes, { strict: true })
    assert.equal(r2.code, 2)
    assert.ok(r2.out.includes('节点内重复行'))
  })

  it('test_parse_skips_dot_dirs', () => {
    const tmp = makeLib({ '01.md': '# A\n' })
    const nodekb = nodekbOf(tmp)
    fs.mkdirSync(path.join(nodekb, '.git'))
    writeText(path.join(nodekb, '.git', 'x.md'), '# 不该出现\n')
    const nodes = parse(tmp)
    assert.ok(!nodes.has('git'))
    assert.ok(!nodes.has('git:x'))
  })

  it('test_rules_json_checks', () => {
    const tmp = makeLib({ '01.md': '# A\n\n[[node="doc:01"]]自引\n', '02.md': '# B\n' })
    writeText(
      path.join(nodekbOf(tmp), 'rules.json'),
      JSON.stringify({ refStyle: { default: 'plain' } }),
    )
    const { out } = diagText(parse(tmp))
    assert.ok(out.includes('rules.json'))
    assert.ok(out.includes('纯文本引用'))
  })

  it('test_read_maxlen_truncates', () => {
    // Python 把这条放在 TestDiag 类里（1.5.9：超 maxlen 不再报错，改截断 + 续读坐标）
    const body = Array.from({ length: 40 }, (_, i) => `## 1.${i + 1}\n\n${'正文'.repeat(30)}`).join(
      '\n\n',
    )
    const tmp = makeLib({ '01.md': '# 大\n\n' + body + '\n' })
    const nodes = parse(tmp)
    const t1 = cmdRead(nodes, 'doc:01', { maxlen: 1000 })
    assert.equal(t1.code, 0)
    assert.ok(t1.text.includes('继续用 offset='))
    const t2 = cmdRead(nodes, 'doc:01', { maxlen: 0 })
    assert.equal(t2.code, 0)
    assert.ok(t2.text.includes('## 1.1'))
  })
})

// ---------------------------------------------------------------------------
// TestVcs
// ---------------------------------------------------------------------------
const gitSkip = gitAvailable() ? false : 'git 不可用（与 Python 的 @skipUnless 同口径）'

describe('TestVcs', () => {
  it('test_autosnap_commits_change', { skip: gitSkip }, () => {
    const tmp = makeLib({ '01.md': '# A\n' })
    const nodekb = nodekbOf(tmp)
    assert.match(vcsInit(nodekb), /已初始化并提交初始快照/)
    writeText(path.join(nodekb, 'doc', '01.md'), '# A\n\n## 2\n\n新增。\n')
    const head0 = gitHead(nodekb)
    // 迁移差异①（冻结决策）：Python `commands.load_library` 读后 autosnap；
    // JS 读路径禁止快照 → 这里断言「读后 HEAD 不变」，快照由调用方显式触发。
    const nodes = openLibrary({ lib: tmp }).nodes
    assert.ok(nodes.has('doc:01:2'))
    assert.equal(gitHead(nodekb), head0, '读路径不应产生快照')
    let st = vcsStatus(nodekb)
    assert.equal(st.repo, true)
    assert.equal(st.dirty, true, '读之后改动仍未提交')
    // 旧 Python 断言「dirty === false」由显式快照调用达成：
    assert.match(maybeAutosnap(nodekb), /autosnap/)
    st = vcsStatus(nodekb)
    assert.equal(st.dirty, false)
    assert.ok(st.last_commit.includes('autosnap'))
  })

  it('test_autosnap_guard_non_nodekb', { skip: gitSkip }, () => {
    // 护栏：目录不叫 .nodekb 时不自动提交（防止把项目仓库当知识库）
    const tmp = mkTemp()
    const kb = path.join(tmp, 'kb')
    fs.mkdirSync(kb)
    execFileSync('git', ['-C', kb, 'init', '-q'])
    writeText(path.join(kb, 'a.md'), 'x')
    assert.equal(maybeAutosnap(kb), null)
    // 迁移差异②：Python 回「拒绝…」，JS 引擎回「不是 .nodekb 目录（已跳过版本控制）」。
    // 同一道护栏（basename !== '.nodekb'），文案以冻结的 JS 引擎为准（不为过测试改引擎）。
    assert.match(vcsInit(kb), /不是 \.nodekb 目录/)
  })

  it('test_vcs_status_and_commit', () => {
    const tmp = makeLib({ '01.md': '# A\n' })
    const nodekb = nodekbOf(tmp)
    vcsInit(nodekb)
    // Python `commands.cmd_vcs(None, tmp, "status")` 回 JSON 文本；JS 直接给对象
    const st = vcsStatus(nodekb)
    assert.equal(st.repo, true)
    assert.ok(JSON.stringify(st).includes('last_commit'))
    assert.match(vcsCommit(nodekb, '手动提交'), /无变更/)
  })
})

// ---------------------------------------------------------------------------
// TestHide
// ---------------------------------------------------------------------------
describe('TestHide', () => {
  it('test_file_archive_and_restore', () => {
    const tmp = makeLib({ 'a.md': '# A\n', 'b.md': '# B\n' })
    const nodekb = nodekbOf(tmp)
    const res = hideAt(tmp, 'doc:a', true)
    assert.equal(res.hidden, true)
    assert.equal(res.kind, 'file')
    assert.ok('moved' in res)
    const hd = path.join(nodekb, 'doc', '.hidden')
    assert.ok(exists(path.join(hd, 'a.md')))
    assert.ok(!exists(path.join(nodekb, 'doc', 'a.md')))
    assert.equal(parse(tmp).get('doc:a').hidden_self, true)
    const res2 = hideAt(tmp, 'doc:a', false)
    assert.equal(res2.hidden, false)
    assert.ok(exists(path.join(nodekb, 'doc', 'a.md')))
    assert.ok(!exists(path.join(hd, 'a.md')))
  })

  it('test_section_archive_restore_anchor', () => {
    const tmp = makeLib({ '01.md': '# F\n\n## 1.1 甲\n\n正文甲。\n\n## 1.2 乙\n\n正文乙。\n' })
    const nodekb = nodekbOf(tmp)
    const res = hideAt(tmp, 'doc:01:1.1', true)
    assert.equal(res.tid, 'doc:01:1.1') // 编号标题 TID 不漂移
    assert.equal(res.created, true)
    // 原文搬走、归档落 .hidden/ 显式节点容器
    const text = readText(path.join(nodekb, 'doc', '01.md'))
    assert.ok(!text.includes('正文甲'))
    const hiddenDir = path.join(nodekb, 'doc', '.hidden')
    const doc = readText(globFiles(hiddenDir)[0])
    assert.ok(doc.includes('<node name="doc:01:1.1"'))
    assert.ok(doc.includes('hidden="true"'))
    assert.ok(doc.includes('正文甲'))
    const idx = readJson(path.join(hiddenDir, '.archive.json'))
    const entry = idx.entries['doc:01:1.1']
    assert.equal(entry.file, 'doc/01.md')
    assert.equal(entry.kind, 'section')
    assert.equal(entry.after, null)
    assert.equal(entry.before.kind, 'section')
    // 归档段默认不进目录，includeHidden 才出现
    const nodesH = parse(tmp)
    assert.equal(nodesH.get('doc:01:1.1').hidden, true)
    assert.ok(!toc_lines(nodesH, 'doc:01').join('\n').includes('甲'))
    assert.ok(toc_lines(nodesH, 'doc:01', 0, { includeHidden: true }).join('\n').includes('甲'))
    // 恢复：按锚点插回「1.2 乙」前面
    const res2 = hideAt(tmp, 'doc:01:1.1', false)
    assert.equal(res2.hidden, false)
    const text2 = readText(path.join(nodekb, 'doc', '01.md'))
    assert.ok(text2.indexOf('正文甲') < text2.indexOf('正文乙'))
    assert.ok(!exists(path.join(hiddenDir, '.archive.json')))
  })

  it('test_unnumbered_section_renamed_and_reparented', () => {
    const tmp = makeLib({
      '01.md':
        '# F\n\n## 走你\n\n正文一。\n\n<node name="kid" parent="doc:01:1">子内容</node>\n\n## 落定\n\n正文二。\n',
    })
    const nodekb = nodekbOf(tmp)
    const res = hideAt(tmp, 'doc:01:1', true)
    // 段标题没编号 → 位置序号会与后移的段撞 TID，改用 :archived-1
    assert.equal(res.tid, 'doc:01:archived-1')
    assert.equal(res.renamed.from, 'doc:01:1')
    const doc = readText(globFiles(path.join(nodekb, 'doc', '.hidden'))[0])
    assert.ok(doc.includes('parent="doc:01:archived-1"')) // 子节点跟着改挂
    // 恢复后 parent 改回新的稳定 TID
    hideAt(tmp, 'doc:01:archived-1', false)
    const text = readText(path.join(nodekb, 'doc', '01.md'))
    assert.ok(text.includes('正文一'))
    assert.ok(text.includes('parent="doc:01:1"'))
  })

  it('test_explicit_node_span_with_children', () => {
    const tmp = makeLib({
      '01.md':
        '# F\n\n<node name="a">甲\n<node name="b" parent="a">乙</node>\n尾行\n</node>\n\n<node name="c">丙</node>\n',
    })
    const nodekb = nodekbOf(tmp)
    const res = hideAt(tmp, 'a', true)
    assert.equal(res.tid, 'a')
    const text = readText(path.join(nodekb, 'doc', '01.md'))
    assert.ok(!text.includes('尾行')) // 带子节点整支搬走（含配对 </node>）
    assert.ok(text.includes('丙'))
    const doc = readText(globFiles(path.join(nodekb, 'doc', '.hidden'))[0])
    assert.ok(doc.includes('乙'))
    // 恢复插回「c」前面
    hideAt(tmp, 'a', false)
    const text2 = readText(path.join(nodekb, 'doc', '01.md'))
    assert.ok(text2.indexOf('尾行') < text2.indexOf('丙'))
  })

  it('test_unhide_handwritten_markers', () => {
    const tmp = makeLib({
      '01.md': '# F\n\n## 隐藏段 {hidden}\n\n秘密。\n\n<node name="n" hidden="true">藏</node>\n',
    })
    const nodekb = nodekbOf(tmp)
    const sec = [...parse(tmp).values()].find((n) => n.kind === 'section' && n.hidden_self)
    assert.ok(sec, '应找到带手写 {hidden} 标记的段')
    const res = hideAt(tmp, sec.tid, false)
    assert.equal(res.kind, 'section')
    const res2 = hideAt(tmp, 'n', false)
    assert.equal(res2.kind, 'node')
    const text = readText(path.join(nodekb, 'doc', '01.md'))
    assert.ok(!text.includes('{hidden}'))
    assert.ok(!text.includes('hidden='))
    assert.ok(text.includes('秘密。'))
    assert.ok(text.includes('藏'))
    assert.ok(!exists(path.join(nodekb, 'doc', '.hidden'))) // 手写标记不动文件
  })

  it('test_oversize_single_piece', () => {
    const tmp = makeLib({ '01.md': '# F\n\n## 1 大\n\n' + '长正文。'.repeat(40) + '\n' })
    const nodekb = nodekbOf(tmp)
    writeText(path.join(nodekb, 'rules.json'), JSON.stringify({ limits: { bytes: { doc: 100 } } }))
    const res = hideAt(tmp, 'doc:01:1', true)
    assert.notEqual(res.oversize ?? null, null) // 单条超上限仍归档、回执带 oversize
    assert.equal(res.oversize.limit, 100)
    assert.ok(res.oversize.bytes > 100)
  })

  it('test_error_messages', () => {
    const tmp = makeLib({ '01.md': '# F\n\n## 1 甲\n\n正文。\n' })
    assert.throws(() => hideAt(tmp, '', true), /target 必填/)
    assert.throws(() => hideAt(tmp, 'doc:01', false), /不在 \.hidden\/ 里/) // 文件节点
    assert.throws(() => hideAt(tmp, 'doc:01:1', false), /本来就不是隐藏节点/) // 段节点
    assert.throws(() => hideAt(tmp, 'doc:zzz', true), /库里没有节点/)
  })

  it('test_search_include_hidden_and_write_guard', () => {
    const tmp = makeLib({ '01.md': '# F\n\n## 1 甲\n\n正文甲。\n' })
    const nodekb = nodekbOf(tmp)
    hideAt(tmp, 'doc:01:1', true)
    const nodes = parse(tmp)
    assert.ok(!JSON.stringify(cmdSearch(nodes, '正文甲').result).includes('正文甲')) // 默认不搜归档
    assert.ok(
      JSON.stringify(cmdSearch(nodes, '正文甲', { includeHidden: true }).result).includes('正文甲'),
    )
    // 归档节点默认拒写
    assert.throws(() => writeAt(tmp, { target: 'doc:01:1', content: '改', mode: 'node' }), /allow_hidden/)
    const res = writeAt(tmp, {
      target: 'doc:01:1',
      content: '改',
      mode: 'node',
      allowHidden: true,
    })
    assert.equal(res.tid, 'doc:01:1')
  })
})

// ---------------------------------------------------------------------------
// TestHideFolder
// ---------------------------------------------------------------------------
function makeHandoverLib() {
  const tmp = mkTemp()
  const h = path.join(tmp, '.nodekb', 'handover')
  fs.mkdirSync(path.join(h, 'sub', '.hidden'), { recursive: true })
  fs.mkdirSync(path.join(h, 'sub', 'plans', '2025'), { recursive: true })
  writeText(path.join(h, 'README.md'), '# 交接\n\n导航。\n')
  writeText(path.join(h, 'sub', '00-main.md'), '# 主\n\n甲。\n')
  writeText(path.join(h, 'sub', '.hidden', 'old.md'), '# 旧\n\n乙。\n')
  writeText(path.join(h, 'sub', 'plans', '2025', 'x.md'), '# X\n\n丙。\n')
  return tmp
}

describe('TestHideFolder', () => {
  it('test_archive_keeps_tids_and_restores', () => {
    const tmp = makeHandoverLib()
    const nodekb = nodekbOf(tmp)
    const before = new Set(parse(tmp).keys())
    assert.ok(before.has('handover:sub:old')) // 目录里自带的文件级归档
    const res = hideAt(tmp, 'handover:sub', true)
    assert.equal(res.kind, 'folder')
    assert.equal(res.hidden, true)
    assert.ok(exists(path.join(nodekb, 'handover', '.hidden', 'sub', '00-main.md')))
    const nodes = parse(tmp)
    assert.deepEqual([...nodes.keys()].sort(), [...before].sort()) // TID 一个不少
    for (const tid of [
      'handover:sub',
      'handover:sub:00-main',
      'handover:sub:old',
      'handover:sub:plans',
      'handover:sub:plans:2025',
      'handover:sub:plans:2025:x',
    ]) {
      assert.equal(nodes.get(tid).hidden_self, true, tid)
      assert.equal(nodes.get(tid).hidden, true, tid)
    }
    const para = parse_library(nodekb, [])
    assert.equal([...para.values()].filter((n) => n.hidden).length, 6)
    assert.ok(!toc_lines(para, 'handover').join('\n').includes('sub'))
    assert.ok(toc_lines(para, 'handover', 0, { includeHidden: true }).join('\n').includes('handover:sub'))
    const res2 = hideAt(tmp, 'handover:sub', false)
    assert.equal(res2.hidden, false)
    assert.ok(exists(path.join(nodekb, 'handover', 'sub', '00-main.md')))
    assert.ok(exists(path.join(nodekb, 'handover', 'sub', '.hidden', 'old.md'))) // 内部归档原样
    const nodes2 = parse(tmp)
    assert.equal([...nodes2.values()].filter((n) => n.hidden).length, 1)
  })

  it('test_path_target_and_inner_restore_rejected', () => {
    const tmp = makeHandoverLib()
    const res = hideAt(tmp, 'handover/sub', true) // 路径也能定位文件夹
    assert.equal(res.kind, 'folder')
    assert.throws(() => hideAt(tmp, 'handover:sub:plans', false), /在归档目录内部/)
    assert.throws(() => hideAt(tmp, 'handover:sub:plans', true), /已经属于归档内容/)
  })

  it('test_nested_folder_archive', () => {
    const tmp = makeHandoverLib()
    const nodekb = nodekbOf(tmp)
    const res = hideAt(tmp, 'handover:sub:plans:2025', true)
    assert.equal(res.hidden, true)
    assert.ok(exists(path.join(nodekb, 'handover', 'sub', 'plans', '.hidden', '2025', 'x.md')))
    const nodes = parse(tmp)
    assert.ok(nodes.has('handover:sub:plans:2025:x'))
    assert.equal(nodes.get('handover:sub:plans:2025').hidden_self, true)
    assert.equal(nodes.get('handover:sub').hidden, false)
    hideAt(tmp, 'handover:sub:plans:2025', false)
    assert.ok(exists(path.join(nodekb, 'handover', 'sub', 'plans', '2025', 'x.md')))
  })

  it('test_restore_by_original_path', () => {
    const tmp = makeHandoverLib()
    const nodekb = nodekbOf(tmp)
    hideAt(tmp, 'handover:sub', true)
    const res = hideAt(tmp, 'handover/sub', false) // 直觉路径也能恢复
    assert.equal(res.kind, 'folder')
    assert.equal(res.hidden, false)
    assert.ok(exists(path.join(nodekb, 'handover', 'sub', '00-main.md')))
  })

  it('test_nested_hidden_restore_rejected', () => {
    const tmp = makeHandoverLib()
    const nodekb = nodekbOf(tmp)
    hideAt(tmp, 'handover:sub:plans:2025', true)
    hideAt(tmp, 'handover:sub:plans', true) // 外层再归档，内层被套两层
    assert.ok(
      exists(
        path.join(nodekb, 'handover', 'sub', '.hidden', 'plans', '.hidden', '2025', 'x.md'),
      ),
    )
    assert.throws(() => hideAt(tmp, 'handover:sub:plans:2025', false), /在归档目录内部/)
  })

  it('test_same_name_collision_rejected', () => {
    const tmp = makeHandoverLib()
    const nodekb = nodekbOf(tmp)
    // 归档目录里已经有同名的非 md 条目（解析器不认，但搬过去会撞名）
    const hd = path.join(nodekb, 'handover', '.hidden')
    fs.mkdirSync(hd, { recursive: true })
    writeText(path.join(hd, 'sub'), 'x')
    assert.throws(() => hideAt(tmp, 'handover:sub', true), /同名目录/)
  })

  it('test_write_into_archive_needs_allow_hidden', () => {
    const tmp = makeHandoverLib()
    hideAt(tmp, 'handover:sub', true)
    assert.throws(
      () => writeAt(tmp, { target: 'handover/.hidden/sub/00-main.md', content: '补一句。', mode: 'append' }),
      /allow_hidden/,
    )
    const res = writeAt(tmp, {
      target: 'handover/.hidden/sub/00-main.md',
      content: '补一句。',
      mode: 'append',
      allowHidden: true,
    })
    assert.equal(res.mode, 'append')
  })
})

// ---------------------------------------------------------------------------
// TestHideTool
//
// 迁移差异⑤：这两个用例在 Python 里测的是 MCP 工具层（`kb.mcp_server._call_tool` /
// `_call_kb_hide` 的 isError 包装、`kb_hide` 的 target/unhide 互斥、`--json` 回执、
// 「已归档 + 库状态」文案）。JS 侧的 MCP 入口归**工作包 2**，本文件只落引擎层等价物：
// 参数护栏（空 target 必须拒绝）+ 归档回执字段 + 读/检索入口默认不含归档。
// 每条用例顶部注明了「工具层断言 → 责任工作包 2」，没有删除任何一条。
// ---------------------------------------------------------------------------
describe('TestHideTool', () => {
  it('test_kb_hide_mutual_exclusion', () => {
    const tmp = makeLib({ '01.md': '# F\n' })
    // 工具层断言「target 与 unhide 只能给一个」「没有参数」→ 责任工作包 2（lib/mcp.js）。
    // 引擎层对应护栏：target 缺失/为空一律拒绝，绝不静默归档任何东西。
    assert.throws(() => hideAt(tmp, '', true), /target 必填/)
    assert.throws(() => hideAt(tmp, '', false), /target 必填/)
    // 未知 target 同样拒绝（不会因为参数写错就归档别的节点）
    assert.throws(() => hideAt(tmp, 'doc:zzz', true), /库里没有节点/)
  })

  it('test_kb_hide_receipt_and_read_hidden', () => {
    const tmp = makeLib({ '01.md': '# F\n\n## 1 甲\n\n正文甲。\n\n## 2 乙\n\n正文乙。\n' })
    const nodekb = nodekbOf(tmp)
    // 工具层 `_call_kb_hide({format:'json'})` → 责任工作包 2；引擎回执字段等价：
    const res = hideAt(tmp, 'doc:01:1', true)
    assert.equal(res.hidden, true)
    assert.equal(res.tid, 'doc:01:1')
    assert.equal(JSON.parse(JSON.stringify(res)).hidden, true) // 回执可序列化（JSON 输出前提）
    hideAt(tmp, 'doc:01:2', true)
    // 工具层文案「已归档 / 库状态」→ 责任工作包 2；底层事实是两条都在归档索引里：
    const idx = readJson(path.join(nodekb, 'doc', '.hidden', '.archive.json'))
    assert.deepEqual(Object.keys(idx.entries).sort(), ['doc:01:1', 'doc:01:2'])
    // 读/检索入口与 CLI 一致：默认不含归档节点，include_hidden 才出现
    const nodes = parse(tmp)
    assert.ok(!cmdRead(nodes, 'doc:01', { toc: true }).text.includes('甲'))
    assert.ok(cmdRead(nodes, 'doc:01', { toc: true, includeHidden: true }).text.includes('甲'))
    assert.match(cmdSearch(nodes, '正文甲').text, /无匹配/)
    assert.ok(cmdSearch(nodes, '正文甲', { includeHidden: true }).text.includes('正文甲'))
  })
})

// ---------------------------------------------------------------------------
// TestRenameBatch
//
// 迁移差异⑥：这两个用例在 Python 里测 CLI（`kb.__main__._read_rename_plan` 的计划
// 文件形态校验、`rename --batch --json` 的 count/dry_run/reports、失败时
// 「执行到第 2 / 2 条失败 / 前 1 条已落盘 / doc/01.md→doc/03-x.md」的 stderr 文案）。
// JS 的 CLI 入口（bin/nodekb.mjs）归**工作包 3**。此处落引擎层等价物：
// 两种 target 形态（TID / 库内路径）都能改名、批量「改一条重解析一次」的语义、
// 中途失败时前面已落盘/后面不动。计划文件的形态错误属 CLI 参数层，已在映射表注明。
// ---------------------------------------------------------------------------
describe('TestRenameBatch', () => {
  it('test_plan_formats', () => {
    // 工具层：`_read_rename_plan` 接受 [{"target","new_name"}] 与 {"renames":[[target,name]]}
    // 两种形态并归一到同一结构 → 责任工作包 3。引擎层等价：两种 target 形态都认。
    const t1 = makeLib({ '01.md': '# 一\n', '02.md': '# 二\n' })
    const r1 = renameFileNode(libOf(t1), 'doc:02', '03-a') // TID 形态
    assert.equal(r1.new_tid, 'doc:03-a')
    assert.equal(r1.tid, 'doc:02')
    const t2 = makeLib({ '01.md': '# 一\n', '02.md': '# 二\n' })
    const r2 = renameFileNode(libOf(t2), 'doc/02.md', '03-a') // 路径形态
    assert.equal(r2.new_tid, 'doc:03-a')
    assert.equal(r2.tid, 'doc:02')
  })

  it('test_batch_rename_json', () => {
    const tmp = makeLib({
      '01.md': '<node name="a">[[node="doc:02"]]</node>\n',
      '02.md': '# 二\n',
      '04.md': '# 四\n',
    })
    const plan = [
      { target: 'doc:02', new_name: '03-x' },
      { target: 'doc:04', new_name: '05-y' },
    ]
    // CLI 的批量语义：逐条执行，每条前后都重新解析（TID/文件号都会变）
    const reports = plan.map((item) => renameFileNode(libOf(tmp), item.target, item.new_name))
    assert.equal(reports.length, 2) // JSON 的 count
    assert.equal(reports[0].dry_run, false)
    assert.ok(reports[0].renamed)
    assert.ok(exists(path.join(nodekbOf(tmp), 'doc', '03-x.md')))
    assert.ok(exists(path.join(nodekbOf(tmp), 'doc', '05-y.md')))
    assert.ok(readText(path.join(nodekbOf(tmp), 'doc', '01.md')).includes('doc:03-x')) // 引用也改了
  })

  it('test_batch_stops_on_error', () => {
    const tmp = makeLib({ '01.md': '# 一\n', '02.md': '# 二\n' })
    const r1 = renameFileNode(libOf(tmp), 'doc:01', '03-x')
    assert.ok(r1.renamed)
    // 第二条 target 不存在 → 抛错（Python ValueError / CLI exit 2）
    assert.throws(() => renameFileNode(libOf(tmp), 'doc:zzz', '06-z'), /未找到节点/)
    // 第一条已落盘、第二条没动
    assert.ok(exists(path.join(nodekbOf(tmp), 'doc', '03-x.md')))
    assert.ok(!exists(path.join(nodekbOf(tmp), 'doc', '06-z.md')))
    // CLI stderr 文案「doc/01.md→doc/03-x.md」的引擎来源：
    assert.match(formatRename(r1), /已重命名「doc\/01\.md」→「doc\/03-x\.md」/)
  })
})
