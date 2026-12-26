/**
 * CLI 验收（`node --test`）：全部走真实子进程 `node bin/nodekb.mjs …`。
 *
 * 覆盖：12 个子命令的成功 / 失败路径、文本与 `--json` 两种输出、退出码、
 * read 的模式推断与行窗、write 五种 mode（含 def）、rename 单条与 `--batch`（含中途失败即停）、
 * init --parts、register → list → read --kb、dump --out、vcs 四动作与快照规则（HEAD 前后）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'

import {
  BROKEN_FILES,
  FIXTURE_FILES,
  gitHead,
  json,
  listFiles,
  makeFixture,
  norm,
  runCli,
  startCli,
  WARN_FILES,
} from '../testutil/cli.mjs'

// ---------------------------------------------------------------- 参数解析

describe('参数解析与退出码（argparse 契约）', () => {
  it('--help 退出 0，列出全部子命令', () => {
    const res = runCli(['--help'])
    assert.equal(res.code, 0)
    assert.match(res.stdout, /usage: nodekb \[-h\] \{read,search,diag,plan,backlinks,write,rename,init,register,list,dump,webui,vcs\}/)
    for (const cmd of ['read', 'search', 'diag', 'plan', 'backlinks', 'write', 'rename', 'init', 'register', 'list', 'dump', 'webui', 'vcs']) {
      assert.match(res.stdout, new RegExp(`\\b${cmd}\\b`))
    }
    assert.equal(res.stderr, '')
  })

  it('子命令 --help 退出 0，带该命令的 usage', () => {
    const res = runCli(['read', '--help'])
    assert.equal(res.code, 0)
    assert.match(res.stdout, /usage: nodekb read \[-h\] \[--node \| --toc\]/)
    assert.match(res.stdout, /--maxlen/)
  })

  it('没有子命令：stderr + 退出码 2，stdout 为空', () => {
    const res = runCli([])
    assert.equal(res.code, 2)
    assert.equal(res.stdout, '')
    assert.match(res.stderr, /usage: nodekb/)
    assert.match(res.stderr, /nodekb: error: the following arguments are required: command/)
  })

  it('未知子命令 / 未知选项 / 多余位置参数：退出码 2', () => {
    const bad = runCli(['bogus'])
    assert.equal(bad.code, 2)
    assert.match(bad.stderr, /argument command: invalid choice: 'bogus'/)
    const opt = runCli(['read', '.', '--nope'])
    assert.equal(opt.code, 2)
    assert.match(opt.stderr, /unrecognized arguments: --nope/)
    const extra = runCli(['list', 'extra'])
    assert.equal(extra.code, 2)
    assert.match(extra.stderr, /unrecognized arguments: extra/)
  })

  it('webui --kb 不在契约里：按未知参数拒绝（退出码 2）', () => {
    const res = runCli(['webui', '--kb', 'x'])
    assert.equal(res.code, 2)
    assert.match(res.stderr, /unrecognized arguments: --kb/)
  })

  it('缺必填位置参数 / 互斥组 / 非法 int / 非法 choice：退出码 2', () => {
    const miss = runCli(['read'])
    assert.equal(miss.code, 2)
    assert.match(miss.stderr, /the following arguments are required: target/)
    const both = runCli(['read', '.', '--node', '--toc'])
    assert.equal(both.code, 2)
    assert.match(both.stderr, /argument --toc: not allowed with argument --node/)
    const int = runCli(['search', 'x', '--limit', 'abc'])
    assert.equal(int.code, 2)
    assert.match(int.stderr, /argument --limit: invalid int value: 'abc'/)
    const choice = runCli(['write', 'a.md', '--mode', 'bogus', '--content', 'x'])
    assert.equal(choice.code, 2)
    assert.match(choice.stderr, /argument --mode: invalid choice: 'bogus'/)
    const vcsChoice = runCli(['vcs', 'bogus'])
    assert.equal(vcsChoice.code, 2)
    assert.match(vcsChoice.stderr, /argument action: invalid choice: 'bogus'/)
    const missingValue = runCli(['read', '.', '--find'])
    assert.equal(missingValue.code, 2)
    assert.match(missingValue.stderr, /argument --find: expected one argument/)
  })

  it('没有任何库定位时：退出码 2（Python 的「未指定库」语义）', () => {
    const fx = makeFixture()
    try {
      const res = runCli(['read', '.', '--toc'], { cwd: fx.proj })
      assert.equal(res.code, 2)
      assert.match(res.stderr, /未指定库/)
    } finally {
      fx.cleanup()
    }
  })
})

// ---------------------------------------------------------------- read

describe('read：模式推断 / 行窗 / find / 隐藏 / 定位', () => {
  let fx
  before(() => {
    fx = makeFixture()
  })
  after(() => fx.cleanup())

  const read = (args) => runCli(['read', ...args, '--lib', fx.lib])

  it('默认整支：库根投影带标题与正文', () => {
    const res = read(['.'])
    assert.equal(res.code, 0)
    assert.match(res.stdout, /测试知识库/)
    assert.match(res.stdout, /甲文/)
  })

  it('--toc：目录视图（tid · 标题 · 字符数）', () => {
    const res = read(['.', '--toc'])
    assert.equal(res.code, 0)
    assert.match(res.stdout, /^- root · \.nodekb/)
    assert.match(res.stdout, /doc:01-甲 · 甲文/)
    assert.match(res.stdout, /doc:02-乙 · 乙文/)
  })

  it('--toc --depth 0 只列目标节点', () => {
    const res = read(['doc:02-乙', '--toc', '--depth', '0'])
    assert.equal(res.code, 0)
    assert.match(res.stdout, /doc:02-乙 · 乙文/)
    assert.doesNotMatch(res.stdout, /背景/)
  })

  it('--node：只回该节点正文', () => {
    const res = read(['doc:01-甲', '--node'])
    assert.equal(res.code, 0)
    assert.match(res.stdout, /正文第一行/)
    assert.doesNotMatch(res.stdout, /^# 甲文/)
  })

  it('--raw：节点元信息（JSON，含 source 行号）', () => {
    const res = read(['doc:01-甲', '--raw'])
    assert.equal(res.code, 0)
    const info = json(res)
    assert.equal(info.tid, 'doc:01-甲')
    assert.equal(info.type, 'doc')
    assert.equal(info.title, '甲文')
    assert.match(info.source, /doc\/01-甲\.md#L1-L\d+/)
    assert.match(info.content, /正文第一行/)
  })

  it('--json：只打印 JSON，形状 {tid,text}', () => {
    const res = read(['doc:01-甲', '--json'])
    assert.equal(res.code, 0)
    const payload = json(res)
    assert.deepEqual(Object.keys(payload).sort(), ['text', 'tid'])
    assert.equal(payload.tid, 'doc:01-甲')
    assert.match(payload.text, /正文第一行/)
    assert.equal(res.stderr, '')
  })

  it('--json 只包正文：--toc / --raw 时不套外壳', () => {
    const toc = read(['.', '--toc', '--json'])
    assert.equal(toc.code, 0)
    assert.match(toc.stdout, /^- root · \.nodekb/m)
  })

  it('位置参数只认 TID：给路径按 Python 口径报「未找到节点」退出 2', () => {
    const res = read(['doc/01-甲.md'])
    assert.equal(res.code, 2)
    assert.match(res.stdout, /未找到节点: doc\/01-甲\.md/)
  })

  it('中文路径的库（--lib 带中文目录）照常可读', () => {
    const cn = makeFixture({ prefix: 'nodekb-cli-中文库-' })
    try {
      const res = runCli(['read', '.', '--toc', '--lib', cn.lib])
      assert.equal(res.code, 0)
      assert.match(res.stdout, /doc:01-甲 · 甲文/)
      // 文件节点带子节时，--node 只回子节提示；正文要去子节里取
      const container = runCli(['read', 'doc:02-乙', '--node', '--lib', cn.lib])
      assert.equal(container.code, 0)
      assert.match(container.stdout, /子节/)
      const section = runCli(['read', 'doc:02-乙:2', '--node', '--lib', cn.lib])
      assert.equal(section.code, 0)
      assert.match(section.stdout, /细节正文/)
    } finally {
      cn.cleanup()
    }
  })

  it('--find 命中：回文件行号 + 行文本', () => {
    const res = read(['doc:01-甲', '--find', '正文第二行'])
    assert.equal(res.code, 0)
    assert.match(res.stdout, /找到 1 处/)
    assert.match(res.stdout, /doc\/01-甲\.md#L\d+/)
  })

  it('--find 未命中：退出码 1（不是 2）', () => {
    const res = read(['doc:01-甲', '--find', '这段文字不存在'])
    assert.equal(res.code, 1)
    assert.match(res.stdout, /未命中/)
  })

  it('--offset/--limit 行窗：给续读坐标', () => {
    const res = read(['.', '--offset', '2', '--limit', '3'])
    assert.equal(res.code, 0)
    assert.match(res.stdout, /\[整支第 2–4 行 \/ 共 \d+ 行\]/)
    assert.match(res.stdout, /继续用 offset=5/)
  })

  it('--maxlen 截断 vs --maxlen 0 全量', () => {
    const cut = read(['.', '--maxlen', '60'])
    assert.equal(cut.code, 0)
    assert.match(cut.stdout, /后面还有 \d+ 行/)
    const full = read(['.', '--maxlen', '0'])
    assert.equal(full.code, 0)
    assert.doesNotMatch(full.stdout, /后面还有/)
    assert.ok(full.stdout.length > cut.stdout.length)
  })

  it('--hidden：归档节点默认不陈列，开了才出现', () => {
    const off = read(['.', '--toc'])
    assert.doesNotMatch(off.stdout, /归档文/)
    const on = read(['.', '--toc', '--hidden'])
    assert.equal(on.code, 0)
    assert.match(on.stdout, /归档 · 归档文 · .*· 隐藏/)
  })

  it('按 TID 直读归档节点永远可以', () => {
    const res = read(['归档', '--node'])
    assert.equal(res.code, 0)
    assert.match(res.stdout, /藏起来的独特句子/)
  })

  it('失败：TID 不存在 → 退出码 2，消息在 stdout（与 Python 一致）', () => {
    const res = read(['doc:没有这个'])
    assert.equal(res.code, 2)
    assert.equal(res.stderr, '')
    assert.match(res.stdout, /未找到节点: doc:没有这个/)
  })

  it('失败：--kb 未注册 → 退出码 2', () => {
    const res = runCli(['read', '.', '--kb', '这个库名没登记过'], { cwd: fx.proj })
    assert.equal(res.code, 2)
    assert.match(res.stderr, /没登记/)
  })
})

// ---------------------------------------------------------------- search

describe('search：全文检索 / JSON / 退出码', () => {
  let fx
  before(() => {
    fx = makeFixture()
  })
  after(() => fx.cleanup())

  const search = (args) => runCli(['search', ...args, '--lib', fx.lib])

  it('文本命中：退出码 0', () => {
    const res = search(['踩坑'])
    assert.equal(res.code, 0)
    assert.match(res.stdout, /lessons:001-坑/)
    assert.match(res.stdout, /踩坑记录/)
  })

  it('--json：{total,count,offset,hits}，只打印 JSON', () => {
    const res = search(['踩坑', '--json'])
    assert.equal(res.code, 0)
    const payload = json(res)
    for (const key of ['total', 'count', 'offset', 'hits']) assert.ok(key in payload, `缺字段 ${key}`)
    assert.equal(payload.count, payload.hits.length)
    assert.ok(payload.total >= 1)
    assert.equal(payload.hits[0].tid, 'lessons:001-坑')
    assert.equal(res.stderr, '')
  })

  it('无命中：文本退出码 1；--json 仍退出码 0 且 count=0', () => {
    const text = search(['海伯利安'])
    assert.equal(text.code, 1)
    assert.match(text.stdout, /无匹配/)
    const asJson = search(['海伯利安', '--json'])
    assert.equal(asJson.code, 0)
    assert.equal(json(asJson).count, 0)
  })

  it('--lines / --type / --limit / --offset / --snippet', () => {
    const lines = search(['踩坑', '--lines'])
    assert.equal(lines.code, 0)
    assert.match(lines.stdout, /#L\d+/)
    const typed = search(['正文', '--type', 'doc', '--json'])
    assert.equal(typed.code, 0)
    assert.ok(json(typed).hits.every((h) => h.type === 'doc'))
    const limited = search(['正文', '--limit', '1', '--json'])
    assert.equal(limited.code, 0)
    assert.equal(json(limited).hits.length, 1)
    const offset = search(['正文', '--offset', '1', '--json'])
    assert.equal(offset.code, 0)
    assert.equal(json(offset).offset, 1)
    const snippet = search(['正文', '--snippet', '8', '--json'])
    assert.equal(snippet.code, 0)
  })

  it('--hidden：归档节点默认不进检索', () => {
    const off = search(['藏起来的独特句子', '--json'])
    assert.equal(off.code, 0)
    assert.equal(json(off).count, 0)
    const on = search(['藏起来的独特句子', '--json', '--hidden'])
    assert.equal(on.code, 0)
    assert.equal(json(on).hits[0].tid, '归档')
  })

  it('片段里的 [[tscl]] 渲染成值（Python cmd_search 传 defs）', () => {
    const res = search(['背景正文', '--json'])
    assert.equal(res.code, 0)
    const hit = json(res).hits.find((h) => h.tid === 'doc:02-b') || json(res).hits[0]
    assert.equal(hit.snippet.includes('[[tscl="k1"]]'), false, `片段应已渲染: ${hit.snippet}`)
    assert.ok(hit.snippet.includes('42'), `片段应含定义值 42: ${hit.snippet}`)
    const text = search(['背景正文'])
    assert.equal(text.code, 0)
    assert.equal(text.stdout.includes('[[tscl="k1"]]'), false)
    assert.match(text.stdout, /42/)
  })

  it('失败：缺 query → 退出码 2', () => {
    const res = runCli(['search', '--lib', fx.lib])
    assert.equal(res.code, 2)
    assert.match(res.stderr, /the following arguments are required: query/)
  })
})

// ---------------------------------------------------------------- diag

describe('diag：三档报告 / --strict / error 退出码', () => {
  let fx
  let warn
  let broken
  before(() => {
    fx = makeFixture()
    warn = makeFixture({ files: WARN_FILES })
    broken = makeFixture({ files: BROKEN_FILES })
  })
  after(() => {
    fx.cleanup()
    warn.cleanup()
    broken.cleanup()
  })

  it('干净库：exit_code 0 / status ok / 无 error 无 warning（只有 advice）', () => {
    const res = runCli(['diag', '--lib', fx.lib])
    assert.equal(res.code, 0)
    const report = json(res)
    assert.equal(report.exit_code, 0)
    assert.deepEqual(report.errors, [])
    assert.deepEqual(report.warnings, [])
    assert.equal(report.status, 'ok')
    assert.ok(report.node_count >= 7)
    assert.ok(Array.isArray(report.advice))
  })

  it('只有 warning：退出码 0，报告是 JSON，没有 status 键', () => {
    const res = runCli(['diag', '--lib', warn.lib])
    assert.equal(res.code, 0)
    const report = json(res)
    assert.equal(report.exit_code, 0)
    assert.deepEqual(report.errors, [])
    assert.ok(report.warnings.length >= 1, 'WARN_FILES 应有一条「未被引用的定义」')
    assert.match(report.warnings[0], /未被引用的定义/)
    assert.equal('status' in report, false)
  })

  it('--strict：warning 也算失败，退出码 2', () => {
    const res = runCli(['diag', '--lib', warn.lib, '--strict'])
    assert.equal(res.code, 2)
    assert.equal(json(res).exit_code, 2)
    // 干净库加 --strict 仍是 0
    assert.equal(runCli(['diag', '--lib', fx.lib, '--strict']).code, 0)
  })

  it('真损坏（未闭合 <node>）：退出码 2 且 errors 非空', () => {
    const res = runCli(['diag', '--lib', broken.lib])
    assert.equal(res.code, 2)
    const report = json(res)
    assert.ok(report.errors.length >= 1)
    assert.match(report.errors[0], /未闭合的 <node>/)
  })

  it('diag 没有 --json（Python 契约如此）', () => {
    const res = runCli(['diag', '--lib', fx.lib, '--json'])
    assert.equal(res.code, 2)
    assert.match(res.stderr, /unrecognized arguments: --json/)
  })

  it('失败：库路径不存在 → 退出码 2', () => {
    const res = runCli(['diag', '--lib', path.join(fx.root, 'no-such-lib')])
    assert.equal(res.code, 2)
    assert.equal(res.stdout, '')
  })
})

describe('rules：advice.excludeDirs / layout.sentenceLine 经 CLI diag 生效', () => {
  let plain
  let ruled
  before(() => {
    const files = {
      ...FIXTURE_FILES,
      'doc/04-wrapped.md': '# 折行\n\n第一行还没写完\n第二行补完。\n',
    }
    for (const dir of ['git-history', 'git-history-notes']) {
      for (let i = 0; i < 10; i++) {
        files[`${dir}/g${i}.md`] = `# ${dir} ${i}\n\n这是 ${dir} 的第 ${i} 个片段。\n重复出现在很多文件里的同一句正文，长度超过三十个字符以验证重复提炼建议。\n`
      }
    }
    plain = makeFixture({ files })
    ruled = makeFixture({
      files: {
        ...files,
        'rules.json': JSON.stringify({
          advice: { excludeDirs: { 'merge-fragments': ['git-history/'] } },
          layout: { sentenceLine: { doc: true } },
        }),
      },
    })
  })
  after(() => {
    plain.cleanup()
    ruled.cleanup()
  })

  it('无 rules.json 时 git-history 有 merge-fragments，且没有 sentenceLine 警告', () => {
    const res = runCli(['diag', '--lib', plain.lib])
    assert.equal(res.code, 0)
    const report = json(res)
    assert.ok(report.advice.some((a) => a.code === 'merge-fragments' && a.node === 'git-history'))
    assert.ok(!report.warnings.some((w) => /rules-sentence-line|sentenceLine/.test(w)))
  })

  it('有 rules.json 时 git-history 被排除、相似名与其它 advice 保留、sentenceLine 只查 doc', () => {
    const res = runCli(['diag', '--lib', ruled.lib])
    assert.equal(res.code, 0)
    const report = json(res)
    assert.ok(!report.advice.some((a) => a.code === 'merge-fragments' && a.node === 'git-history'))
    assert.ok(report.advice.some((a) => a.code === 'merge-fragments' && a.node === 'git-history-notes'))
    assert.ok(report.advice.some((a) => a.code === 'extract-tscl'))
    assert.ok(report.warnings.some((w) => /doc\/04-wrapped\.md 第 3 行/.test(w)))
    assert.ok(!report.warnings.some((w) => /git-history/.test(w)))
    assert.equal(report.exit_code, 0)
  })

  it('--strict 下 sentenceLine warning 使退出码为 2', () => {
    const res = runCli(['diag', '--lib', ruled.lib, '--strict'])
    assert.equal(res.code, 2)
    assert.equal(json(res).exit_code, 2)
  })
})

// ---------------------------------------------------------------- backlinks

describe('backlinks：反查 / JSON / 未找到', () => {
  let fx
  before(() => {
    fx = makeFixture()
  })
  after(() => fx.cleanup())

  it('文本命中：列出引用者', () => {
    const res = runCli(['backlinks', 'doc:01-甲', '--lib', fx.lib])
    assert.equal(res.code, 0)
    assert.match(res.stdout, /引用 doc:01-甲 的节点/)
    assert.match(res.stdout, /readme/)
  })

  it('--json：{target,count,backlinks}，不带 text 键', () => {
    const res = runCli(['backlinks', 'doc:01-甲', '--lib', fx.lib, '--json'])
    assert.equal(res.code, 0)
    const payload = json(res)
    assert.equal(payload.target, 'doc:01-甲')
    assert.ok(payload.count >= 2)
    assert.equal(payload.backlinks.length, payload.count)
    assert.ok(!('text' in payload))
  })

  it('tscl 定义也能反查', () => {
    const res = runCli(['backlinks', 'k1', '--lib', fx.lib, '--json'])
    assert.equal(res.code, 0)
    assert.equal(json(res).kind, 'def')
  })

  it('失败：查不到 → 退出码 2，消息在 stdout（Python 口径）', () => {
    const res = runCli(['backlinks', 'nope:nope', '--lib', fx.lib])
    assert.equal(res.code, 2)
    assert.match(res.stdout, /未找到节点或定义: nope:nope/)
  })
})

// ---------------------------------------------------------------- write

describe('write：五种 mode（含 def）/ 归档守卫 / stdin', () => {
  let fx
  before(() => {
    fx = makeFixture()
  })
  after(() => fx.cleanup())

  const write = (args, opts = {}) => runCli(['write', ...args, '--lib', fx.lib], opts)

  it('mode=create：新建文件', () => {
    const res = write(['lessons/002-新增.md', '--content', '# 新增\n\n新正文\n', '--mode', 'create'])
    assert.equal(res.code, 0)
    assert.match(res.stdout, /已写入 lessons\/002-新增\.md（\d+ 字节，mode=create，新建文件）/)
    assert.match(res.stdout, /库状态: \d+ 节点，0 error \/ 0 warning/)
    assert.equal(fx.read('lessons/002-新增.md'), '# 新增\n\n新正文\n')
  })

  it('mode=append：追加', () => {
    const res = write(['lessons/002-新增.md', '--content', '\n再追加一行\n', '--mode', 'append'])
    assert.equal(res.code, 0)
    assert.match(res.stdout, /mode=append）/)
    assert.match(fx.read('lessons/002-新增.md'), /再追加一行/)
  })

  it('mode=replace：整篇替换（Python 口径：不回 节点: 行）', () => {
    const res = write(['lessons/002-新增.md', '--content', '# 换掉\n\n整篇新内容\n', '--mode', 'replace'])
    assert.equal(res.code, 0)
    assert.match(res.stdout, /mode=replace）/)
    assert.doesNotMatch(res.stdout, /节点: /)
    assert.match(fx.read('lessons/002-新增.md'), /整篇新内容/)
  })

  it('mode=node：写进段节点（回执带 节点: TID）', () => {
    const toc = runCli(['read', 'doc:02-乙', '--toc', '--lib', fx.lib])
    assert.equal(toc.code, 0)
    const m = toc.stdout.match(/-\s+(doc:02-乙:\d+)\s+·\s+背景/)
    assert.ok(m, `toc 里找不到「背景」段的 TID：\n${toc.stdout}`)
    const res = write([m[1], '--content', '## 背景\n\n改后的背景正文\n', '--mode', 'node'])
    assert.equal(res.code, 0)
    assert.match(res.stdout, new RegExp(`节点: ${m[1].replace(/:/g, '\\:')}`))
    assert.match(fx.read('doc/02-乙.md'), /改后的背景正文/)
  })

  it('mode=node 也能写显式 <node> 块', () => {
    const res = write(['fact:alpha', '--content', 'alpha 换过的正文\n', '--mode', 'node'])
    assert.equal(res.code, 0)
    assert.match(fx.read('doc/03-显式.md'), /alpha 换过的正文/)
  })

  it('mode=def：只换 <tscl> 定义体（回执给 定义: 行）', () => {
    // 用自己的夹具：同 describe 前面的用例会把「背景」段整段换掉，连带删掉 [[tscl="k1"]] 引用
    const own = makeFixture()
    try {
      const res = runCli(['write', 'k1', '--content', '43', '--mode', 'def', '--lib', own.lib])
      assert.equal(res.code, 0)
      assert.match(res.stdout, /定义: <tscl id="k1">/)
      assert.equal(own.read('facts/常量.md'), '# 常量\n\n<tscl id="k1">43</tscl>\n\n常量说明。\n')
      // 引用端渲染新值
      const rd = runCli(['read', 'doc:02-乙', '--lib', own.lib])
      assert.equal(rd.code, 0)
      assert.match(rd.stdout, /值见 43/)
    } finally {
      own.cleanup()
    }
  })

  it('失败：mode=def 指向不存在的定义 → 2', () => {
    const res = write(['k9', '--content', 'x', '--mode', 'def'])
    assert.equal(res.code, 2)
    assert.match(res.stderr, /没有 <tscl id="k9"> 这个定义/)
    assert.equal(res.stdout, '')
  })

  it('--content-file -：从 stdin 读内容', () => {
    const res = write(['lessons/003-管道.md', '--content-file', '-', '--mode', 'create'], {
      input: '# 管道\n\n来自 stdin\n',
    })
    assert.equal(res.code, 0)
    assert.match(fx.read('lessons/003-管道.md'), /来自 stdin/)
  })

  it('归档目录默认不写，--allow-hidden 才放行', () => {
    const bad = write(['.hidden/归档.md', '--content', 'x\n', '--mode', 'append'])
    assert.equal(bad.code, 2)
    assert.match(bad.stderr, /默认不写/)
    const ok = write(['.hidden/归档.md', '--content', '\n追加到归档\n', '--mode', 'append', '--allow-hidden'])
    assert.equal(ok.code, 0)
    assert.match(fx.read('.hidden/归档.md'), /追加到归档/)
  })

  it('失败：create 已存在的文件 → 2', () => {
    const res = write(['lessons/002-新增.md', '--content', 'x\n', '--mode', 'create'])
    assert.equal(res.code, 2)
    assert.match(res.stderr, /已存在/)
  })

  it('失败：TID 只能配 mode=node → 2', () => {
    const res = write(['doc:01-甲', '--content', 'x\n', '--mode', 'append'])
    assert.equal(res.code, 2)
    assert.match(res.stderr, /只能配 mode=node/)
  })

  it('append 到不存在的 .md 路径算新建（与 Python 一致）', () => {
    const res = write(['no/such/file.md', '--content', 'x\n', '--mode', 'append'])
    assert.equal(res.code, 0)
    assert.match(res.stdout, /新建文件/)
    assert.equal(fx.exists('no/such/file.md'), true)
  })

  it('失败：既不是 TID 也不像库内路径 → 2', () => {
    const res = write(['no_such_bare', '--content', 'x\n', '--mode', 'append'])
    assert.equal(res.code, 2)
    assert.match(res.stderr, /没有名为「no_such_bare」的节点/)
    assert.equal(res.stdout, '')
  })
})

// ---------------------------------------------------------------- rename

describe('rename：单条 / dry-run / --batch（含中途失败即停）', () => {
  let fx
  before(() => {
    fx = makeFixture()
  })
  after(() => fx.cleanup())

  const rename = (args, opts = {}) => runCli(['rename', ...args, '--lib', fx.lib], opts)

  it('--new 不在契约里：按未知参数拒绝（退出码 2）', () => {
    const res = rename(['doc/01-甲.md', '--new', 'x.md'])
    assert.equal(res.code, 2)
    assert.match(res.stderr, /unrecognized arguments: --new/)
  })

  it('单条：改名 + 改写全库引用', () => {
    const res = rename(['doc/01-甲.md', '01-甲改.md'])
    assert.equal(res.code, 0)
    assert.match(res.stdout, /已重命名「doc\/01-甲\.md」→「doc\/01-甲改\.md」/)
    assert.match(res.stdout, /TID: doc:01-甲 → doc:01-甲改/)
    assert.match(res.stdout, /更新了 \d+ 处引用/)
    assert.equal(fx.exists('doc/01-甲改.md'), true)
    assert.equal(fx.exists('doc/01-甲.md'), false)
    assert.match(fx.read('README.md'), /doc:01-甲改/)
  })

  it('--json：只打印报告', () => {
    const res = rename(['doc/01-甲改.md', '01-甲.md', '--json'])
    assert.equal(res.code, 0)
    const report = json(res)
    assert.equal(report.from, 'doc/01-甲改.md')
    assert.equal(report.to, 'doc/01-甲.md')
    assert.equal(report.renamed, true)
    assert.ok(Array.isArray(report.rewritten))
  })

  it('--dry-run：不动文件，回执写「演练」', () => {
    const before = fx.read('doc/02-乙.md')
    const res = rename(['doc/02-乙.md', '02-乙改.md', '--dry-run'])
    assert.equal(res.code, 0)
    assert.match(res.stdout, /演练，未落盘/)
    assert.equal(fx.exists('doc/02-乙.md'), true)
    assert.equal(fx.exists('doc/02-乙改.md'), false)
    assert.equal(fx.read('doc/02-乙.md'), before)
  })

  it('定义改名：tscl:旧ID → 完整新 ID，只改定义与 [[tscl]] 引用', () => {
    const before = fx.read('facts/常量.md')
    const dry = rename(['tscl:k1', 'k9', '--dry-run'])
    assert.equal(dry.code, 0)
    assert.match(dry.stdout, /演练，未落盘/)
    assert.match(dry.stdout, /已重命名定义 <tscl id="k1"> → <tscl id="k9">/)
    assert.equal(fx.read('facts/常量.md'), before)

    const res = rename(['tscl:k1', 'k9'])
    assert.equal(res.code, 0)
    assert.match(res.stdout, /已重命名定义 <tscl id="k1"> → <tscl id="k9">/)
    assert.match(res.stdout, /定义在 facts\/常量\.md/)
    // 回执按文件逐行给「改引用」，与审阅稿第三节一致
    assert.match(res.stdout, /改引用: doc\/02-乙\.md（1 处）/)
    assert.equal(fx.read('facts/常量.md'), '# 常量\n\n<tscl id="k9">42</tscl>\n\n常量说明。\n')
    assert.match(fx.read('doc/02-乙.md'), /\[\[tscl="k9"\]\]/)
  })

  it('失败：定义改名的新 ID 不可表示 / 撞节点 TID → 2，且不动盘', () => {
    const bad = rename(['tscl:k9', 'K9:大写'])
    assert.equal(bad.code, 2)
    assert.match(bad.stderr, /无法被现行定义\/引用语法安全表示/)
    assert.equal(fx.read('facts/常量.md'), '# 常量\n\n<tscl id="k9">42</tscl>\n\n常量说明。\n')
  })

  it('失败：目标不存在 → 2', () => {
    const res = rename(['doc/没有.md', 'x.md'])
    assert.equal(res.code, 2)
    assert.match(res.stderr, /没有/)
  })

  it('定义改名部分落盘：退出码 1、回执写 partial，未写的文件原样保留', () => {
    const refFile = fx.abs('doc/02-乙.md')
    const beforeRef = fs.readFileSync(refFile, 'utf8')
    fs.chmodSync(refFile, 0o444) // Windows 上就是只读属性：写盘必然 EPERM
    let res
    try {
      res = rename(['tscl:k9', 'k10'])
    } finally {
      fs.chmodSync(refFile, 0o666)
    }
    assert.equal(res.code, 1)
    assert.match(res.stdout, /已部分完成（不是全部成功）：定义名已改成 <tscl id="k10">，但还有文件没写/)
    assert.match(res.stdout, /跳过 1 个文件（未写全）：/)
    assert.match(res.stdout, /部分写入不回滚、也不自动快照/)
    // 部分落盘恒不快照：回执里不能出现快照行（哪怕诊断偶然 0 error）
    assert.doesNotMatch(res.stdout, /快照: /)
    // 定义标签先落盘、引用文件没写：两种状态都看得见，别谎报全部成功
    assert.match(fx.read('facts/常量.md'), /<tscl id="k10">42<\/tscl>/)
    assert.equal(fs.readFileSync(refFile, 'utf8'), beforeRef)
    // 复原，后面的用例继续用 k9/02-乙
    const back = rename(['tscl:k10', 'k9'])
    assert.equal(back.code, 0)
  })

  it('定义改名部分落盘的 --json 同样返回退出码 1（脚本不能读成成功）', () => {
    const refFile = fx.abs('doc/02-乙.md')
    fs.chmodSync(refFile, 0o444)
    let res
    try {
      res = rename(['tscl:k9', 'k10', '--json'])
    } finally {
      fs.chmodSync(refFile, 0o666)
    }
    assert.equal(res.code, 1)
    const rep = JSON.parse(res.stdout)
    assert.equal(rep.status, 'partial')
    assert.equal(rep.partial, true)
    assert.equal(rep.renamed, true)
    // 机读诊断：脚本要能直接看到缺陷（悬空引用），不用再去猜回执文字
    assert.ok(rep.diagnosis, '--json 部分落盘必须带 diagnosis')
    assert.ok(Array.isArray(rep.diagnosis.errors) && Array.isArray(rep.diagnosis.warnings))
    assert.equal(rep.diagnosis.error_count, rep.diagnosis.errors.length)
    assert.equal(rep.diagnosis.warning_count, rep.diagnosis.warnings.length)
    assert.ok(rep.diagnosis.error_count >= 1, '未改写的引用应作为 error 报出')
    assert.ok(rep.diagnosis.errors.some((e) => /k9/.test(e)), JSON.stringify(rep.diagnosis.errors))
    const back = rename(['tscl:k10', 'k9'])
    assert.equal(back.code, 0)
  })

  it('--batch：按计划逐条改名，重读库后引用连续改写', () => {
    const plan = path.join(fx.root, 'plan.json')
    fs.writeFileSync(plan, JSON.stringify([{ target: 'doc/02-乙.md', new_name: '02-乙改.md' }, ['lessons/001-坑.md', '001-坑改.md']]), 'utf8')
    const res = rename(['--batch', plan])
    assert.equal(res.code, 0)
    assert.match(res.stdout, /已批量重命名 2 个文件：/)
    assert.match(res.stdout, /doc\/02-乙\.md → doc\/02-乙改\.md/)
    assert.match(res.stdout, /lessons\/001-坑\.md → lessons\/001-坑改\.md/)
    assert.equal(fx.exists('doc/02-乙改.md'), true)
    assert.equal(fx.exists('lessons/001-坑改.md'), true)
  })

  it('--batch --json：{kb,dry_run,count,reports}', () => {
    const plan = path.join(fx.root, 'plan-dry.json')
    fs.writeFileSync(plan, JSON.stringify({ renames: [{ target: 'doc/02-乙改.md', new_name: '02-乙.md' }] }), 'utf8')
    const res = rename(['--batch', plan, '--dry-run', '--json'])
    assert.equal(res.code, 0)
    const payload = json(res)
    assert.equal(payload.dry_run, true)
    assert.equal(payload.count, 1)
    assert.equal(payload.reports.length, 1)
    assert.equal(fx.exists('doc/02-乙.md'), false)
  })

  it('--batch 中途失败：停在该条，报出已落盘的前几条', () => {
    const plan = path.join(fx.root, 'plan-fail.json')
    fs.writeFileSync(
      plan,
      JSON.stringify([
        { target: 'doc/03-显式.md', new_name: '03-显式改.md' },
        { target: 'doc/不存在.md', new_name: 'x.md' },
      ]),
      'utf8',
    )
    const res = rename(['--batch', plan])
    assert.equal(res.code, 2)
    assert.match(res.stderr, /执行到第 2 \/ 2 条失败/)
    assert.match(res.stderr, /（前 1 条已落盘：doc\/03-显式\.md→doc\/03-显式改\.md）/)
    // 第一条确实落盘了：中途失败不回收已完成的改名
    assert.equal(fx.exists('doc/03-显式改.md'), true)
    assert.equal(fx.exists('doc/03-显式.md'), false)
  })

  it('--batch 校验：缺文件 / 空计划 / 缺字段 都是退出码 2', () => {
    const missing = rename(['--batch', path.join(fx.root, 'nope.json')])
    assert.equal(missing.code, 2)
    assert.match(missing.stderr, /读不了计划文件/)

    const empty = path.join(fx.root, 'plan-empty.json')
    fs.writeFileSync(empty, '[]', 'utf8')
    const emptyRes = rename(['--batch', empty])
    assert.equal(emptyRes.code, 2)
    assert.match(emptyRes.stderr, /计划是空的/)

    const badItem = path.join(fx.root, 'plan-bad.json')
    fs.writeFileSync(badItem, JSON.stringify([{ target: 'doc/01-甲.md' }]), 'utf8')
    const badRes = rename(['--batch', badItem])
    assert.equal(badRes.code, 2)
    assert.match(badRes.stderr, /计划第 1 项缺 target \/ new_name/)
  })

  it('--batch 计划形态：[[路径, 新名]] 与 {"renames":[[…]]}（Python _read_rename_plan 的两种写法）', () => {
    const tuplePlan = path.join(fx.root, 'plan-tuple.json')
    fs.writeFileSync(tuplePlan, JSON.stringify([['lessons/001-坑改.md', '001-坑.md']]), 'utf8')
    const dry = rename(['--batch', tuplePlan, '--dry-run', '--json'])
    assert.equal(dry.code, 0)
    const payload = json(dry)
    assert.equal(payload.count, 1)
    assert.equal(payload.reports[0].from, 'lessons/001-坑改.md')
    assert.equal(payload.reports[0].to, 'lessons/001-坑.md')
    assert.equal(payload.reports[0].dry_run, true)

    const wrappedTuple = path.join(fx.root, 'plan-wrapped-tuple.json')
    fs.writeFileSync(wrappedTuple, JSON.stringify({ renames: [['lessons/001-坑改.md', '001-坑.md']] }), 'utf8')
    const wrapped = rename(['--batch', wrappedTuple, '--dry-run', '--json'])
    assert.equal(wrapped.code, 0)
    assert.equal(json(wrapped).count, 1)

    // 非数组 / 非 {"renames":[…]} → 计划文件必须是数组
    const badShape = path.join(fx.root, 'plan-shape.json')
    fs.writeFileSync(badShape, '{}', 'utf8')
    const bad = rename(['--batch', badShape])
    assert.equal(bad.code, 2)
    assert.match(bad.stderr, /计划文件必须是数组，或 \{"renames":\[…\]\}/)
  })
})

// ---------------------------------------------------------------- init

describe('init：骨架 / --parts / 护栏', () => {
  let fx
  before(() => {
    fx = makeFixture()
  })
  after(() => fx.cleanup())

  it('默认 .nodekb：铺骨架并初始化版本控制', () => {
    const res = runCli(['init'], { cwd: fx.proj })
    assert.equal(res.code, 0)
    assert.match(res.stdout, new RegExp(`库目录: ${path.join(fx.proj, '.nodekb').replace(/\\/g, '\\\\')}`))
    assert.match(res.stdout, /版本控制: /)
    assert.match(res.stdout, /新建 6 个文件:/)
    for (const rel of ['README.md', 'index/entry.md', 'doc/00-overview.md', 'lessons/README.md', 'todo/README.md', 'diag_ignore.json']) {
      assert.equal(fs.existsSync(path.join(fx.proj, '.nodekb', ...rel.split('/'))), true, `缺 ${rel}`)
    }
    assert.equal(fs.existsSync(path.join(fx.proj, '.nodekb', '.git')), true)
  })

  it('幂等：再跑一次报「骨架已存在」并把已存在项列成跳过', () => {
    const res = runCli(['init', '.nodekb'], { cwd: fx.proj })
    assert.equal(res.code, 0)
    assert.match(res.stdout, /新建 0 个文件（骨架已存在）/)
    assert.match(res.stdout, /跳过（已存在）: README\.md/)
  })

  it('--parts doc,index：只铺这两组', () => {
    const res = runCli(['init', 'parts/.nodekb', '--parts', 'doc,index'], { cwd: fx.proj })
    assert.equal(res.code, 0)
    const files = listFiles(path.join(fx.proj, 'parts', '.nodekb'))
    assert.ok(files.includes('README.md'))
    assert.ok(files.includes('index/entry.md'))
    assert.ok(files.includes('doc/00-overview.md'))
    assert.ok(!files.some((f) => f.startsWith('lessons/')), `不该铺 lessons/: ${files.join(',')}`)
    assert.ok(!files.some((f) => f.startsWith('todo/')), `不该铺 todo/: ${files.join(',')}`)
  })

  it('位置参数 dir：显式给出库目录', () => {
    const res = runCli(['init', 'pos/.nodekb', '--parts', 'index'], { cwd: fx.proj })
    assert.equal(res.code, 0)
    assert.equal(fs.existsSync(path.join(fx.proj, 'pos', '.nodekb', 'index', 'entry.md')), true)
  })

  it('护栏：目录名不是 .nodekb → 退出码 2', () => {
    const res = runCli(['init', 'notkb'], { cwd: fx.proj })
    assert.equal(res.code, 2)
    assert.match(res.stderr, /目录名应叫 \.nodekb/)
  })

  it('护栏：把上级目录当库目录传 → 退出码 2', () => {
    const parent = path.join(fx.root, 'projlike')
    fs.mkdirSync(path.join(parent, 'doc'), { recursive: true })
    fs.writeFileSync(path.join(parent, 'README.md'), '# 已有项目\n', 'utf8')
    const res = runCli(['init', parent], { cwd: fx.proj })
    assert.equal(res.code, 2)
    assert.match(res.stderr, /库目录本身/)
  })

  it('--dir 不在契约里：按未知参数拒绝（退出码 2）', () => {
    const res = runCli(['init', 'a/.nodekb', '--dir', 'b/.nodekb'], { cwd: fx.proj })
    assert.equal(res.code, 2)
    assert.match(res.stderr, /unrecognized arguments: --dir/)
  })
})

// ---------------------------------------------------------------- register / list

describe('register / list：注册表落在 cwd', () => {
  let fx
  before(() => {
    fx = makeFixture()
  })
  after(() => fx.cleanup())

  it('register：打印已登记 + 写入路径，并在 cwd 生成 kb_registry.json', () => {
    const reg = path.join(fx.proj, 'kb_registry.json')
    assert.equal(fs.existsSync(reg), false)
    const res = runCli(['register', fx.lib, '我的库'], { cwd: fx.proj })
    assert.equal(res.code, 0)
    assert.match(res.stdout, /已登记: 我的库 -> /)
    assert.match(res.stdout, new RegExp(`写入: .*proj.*kb_registry\\.json`))
    // 文件格式与 Python 一致：{"libraries": {名字: {path, hidden?}}}
    const saved = JSON.parse(fs.readFileSync(reg, 'utf8'))
    assert.equal(saved.libraries['我的库'].path, fx.lib)
  })

  it('list 文本：`名字\\t路径\\t库根=…`；--json 打扁平注册表', () => {
    const regFile = path.join(fx.proj, 'kb_registry.json')
    const reg = JSON.parse(fs.readFileSync(regFile, 'utf8'))
    reg.libraries['隐藏库'] = { path: path.join(fx.root, 'hidden-lib'), hidden: true }
    fs.writeFileSync(regFile, JSON.stringify(reg, null, 2), 'utf8')

    const text = runCli(['list'], { cwd: fx.proj })
    assert.equal(text.code, 0)
    assert.match(text.stdout, new RegExp(`我的库\\t${fx.lib.replace(/\\/g, '\\\\')}\\t库根=`))
    // --json 打的是 load_registry() 的扁平结果（Python 也是），不带 libraries 外壳
    const asJson = runCli(['list', '--json'], { cwd: fx.proj })
    assert.equal(asJson.code, 0)
    const payload = json(asJson)
    assert.equal(payload['我的库'].path, fx.lib)
    assert.equal(payload['隐藏库'].hidden, true)
    assert.equal('libraries' in payload, false)
  })

  it('注册名可直接给 --kb 用', () => {
    const res = runCli(['read', '.', '--toc', '--kb', '我的库'], { cwd: fx.proj })
    assert.equal(res.code, 0)
    assert.match(res.stdout, /doc:01-甲 · 甲文/)
  })

  it('register 不给名字：取目录名', () => {
    const other = makeFixture({ prefix: 'nodekb-cli-other-' })
    try {
      const res = runCli(['register', other.lib], { cwd: fx.proj })
      assert.equal(res.code, 0)
      const name = path.basename(other.lib)
      assert.match(res.stdout, new RegExp(`已登记: ${name} -> `))
      const saved = JSON.parse(fs.readFileSync(path.join(fx.proj, 'kb_registry.json'), 'utf8'))
      assert.ok(saved.libraries[name], `注册表里应有 ${name}`)
      assert.equal(saved.libraries[name].path, other.lib)
      assert.equal('hidden' in saved.libraries[name], false)
    } finally {
      other.cleanup()
    }
  })

  it('--hidden 不在契约里：按未知参数拒绝（退出码 2）', () => {
    const other = makeFixture({ prefix: 'nodekb-cli-other-' })
    try {
      const res = runCli(['register', other.lib, '--hidden'], { cwd: fx.proj })
      assert.equal(res.code, 2)
      assert.match(res.stderr, /unrecognized arguments: --hidden/)
    } finally {
      other.cleanup()
    }
  })

  it('失败：register 一个不存在 / 没有 .nodekb 的目录 → 2', () => {
    const res = runCli(['register', path.join(fx.root, 'nowhere'), 'x'], { cwd: fx.proj })
    assert.equal(res.code, 2)
    assert.equal(res.stdout, '')
  })
})

// ---------------------------------------------------------------- dump

describe('dump：导出渲染树', () => {
  let fx
  before(() => {
    fx = makeFixture()
  })
  after(() => fx.cleanup())

  it('--out 绝对目录：回执是 {written:[…]}，文件真的写出来', () => {
    const outDir = path.join(fx.root, 'dump')
    const res = runCli(['dump', '--out', outDir, '--lib', fx.lib])
    assert.equal(res.code, 0)
    const payload = json(res)
    assert.ok(Array.isArray(payload.written))
    assert.ok(payload.written.length >= 1)
    for (const p of payload.written) {
      assert.equal(path.isAbsolute(p), true)
      assert.equal(fs.existsSync(p), true, `没写出来: ${p}`)
    }
  })

  it('--out 相对目录：回执按 Python 口径给相对路径', () => {
    const res = runCli(['dump', '--out', 'rel-dump', '--lib', fx.lib], { cwd: fx.proj })
    assert.equal(res.code, 0)
    const payload = json(res)
    assert.ok(payload.written.length >= 1)
    for (const p of payload.written) {
      assert.equal(path.isAbsolute(p), false, `应给相对路径: ${p}`)
      // 相对路径是相对进程 cwd（这里就是临时 proj），文件真的落在那里
      assert.equal(fs.existsSync(path.join(fx.proj, p)), true, `没写出来: ${p}`)
    }
    assert.ok(payload.written.every((p) => !p.includes(fx.root)))
  })

  it('失败：缺 --out → 2', () => {
    const res = runCli(['dump', '--lib', fx.lib])
    assert.equal(res.code, 2)
    assert.match(res.stderr, /arguments are required: --out/)
  })

  it('失败：库不存在 → 2', () => {
    const res = runCli(['dump', '--out', path.join(fx.root, 'x'), '--lib', path.join(fx.root, 'nope')])
    assert.equal(res.code, 2)
  })

  it('失败：--out 是已存在的文件（内部错误）→ 1，且 stderr 带 nodekb: 前缀', () => {
    const file = path.join(fx.root, 'not-a-dir')
    fs.writeFileSync(file, 'x')
    const res = runCli(['dump', '--out', file, '--lib', fx.lib])
    assert.equal(res.code, 1)
    assert.match(res.stderr, /^nodekb: /)
  })

  it('--lib 传「以 .nodekb 结尾」的目录：与 Python 一样再拼一层（退出 2）', () => {
    // 只有 basename 恰好是 .nodekb 才算库根本身（那两个都指向同一处，退出 0）
    const same = runCli(['read', '.', '--toc', '--lib', fx.kbRoot])
    assert.equal(same.code, 0)
    const odd = path.join(fx.root, 'skills.nodekb')
    fs.mkdirSync(odd, { recursive: true })
    const res = runCli(['read', '.', '--toc', '--lib', odd])
    assert.equal(res.code, 2)
    assert.match(res.stderr, /库目录不存在: .*skills\.nodekb\\\.nodekb（你传入: /)
  })
})

// ---------------------------------------------------------------- vcs / 快照

describe('vcs：init/status/log/commit 与快照规则', () => {
  let fx
  before(() => {
    fx = makeFixture()
  })
  after(() => fx.cleanup())

  const vcs = (args) => runCli(['vcs', ...args, '--lib', fx.lib])

  it('status：非 git 仓库也退出 0，JSON 里 repo=false', () => {
    const res = vcs(['status'])
    assert.equal(res.code, 0)
    const payload = json(res)
    assert.equal(payload.repo, false)
    assert.ok(typeof payload.error === 'string')
  })

  it('init：建仓并提交初始快照；之后 status 认仓库', () => {
    const res = vcs(['init'])
    assert.equal(res.code, 0)
    assert.match(res.stdout, /已初始化/)
    assert.equal(fs.existsSync(path.join(fx.kbRoot, '.git')), true)
    const status = json(vcs(['status']))
    assert.equal(status.repo, true)
  })

  it('log：JSON 数组；commit：显式提交', () => {
    const head0 = gitHead(fx.kbRoot)
    assert.ok(head0, 'vcs init 后应有 HEAD')
    const log = vcs(['log', '--count', '5'])
    assert.equal(log.code, 0)
    const entries = json(log)
    assert.ok(Array.isArray(entries))
    assert.ok(entries.length >= 1)
    const commit = vcs(['commit', '--msg', '显式提交一次'])
    assert.equal(commit.code, 0)
    assert.match(commit.stdout, /无变更|已提交/)
  })

  it('快照规则：读命令前后 HEAD 不变', () => {
    const head0 = gitHead(fx.kbRoot)
    const reads = [
      ['read', '.', '--toc', '--lib', fx.lib],
      ['search', '踩坑', '--lib', fx.lib],
      ['diag', '--lib', fx.lib],
      ['backlinks', 'doc:01-甲', '--lib', fx.lib],
      ['dump', '--out', path.join(fx.root, 'dump-head'), '--lib', fx.lib],
      ['list'],
    ]
    for (const argv of reads) {
      const res = runCli(argv, { cwd: fx.proj })
      assert.equal(res.code <= 2, true, `意外退出码 ${res.code}: ${argv.join(' ')}`)
    }
    assert.equal(gitHead(fx.kbRoot), head0, '读命令不该产生快照')
  })

  it('快照规则：成功 write 后 HEAD 前进并回执「快照:」', () => {
    const head0 = gitHead(fx.kbRoot)
    const res = runCli(['write', 'lessons/004-快照.md', '--content', '# 快照\n\n这条写入应触发快照\n', '--lib', fx.lib])
    assert.equal(res.code, 0)
    assert.match(res.stdout, /快照: /)
    const head1 = gitHead(fx.kbRoot)
    assert.ok(head1 && head1 !== head0, `HEAD 应前进：${head0} -> ${head1}`)
  })

  it('快照规则：成功 rename 后 HEAD 再次前进', () => {
    const head0 = gitHead(fx.kbRoot)
    const res = runCli(['rename', 'lessons/004-快照.md', '004-改名.md', '--lib', fx.lib])
    assert.equal(res.code, 0)
    assert.match(res.stdout, /快照: /)
    const head1 = gitHead(fx.kbRoot)
    assert.ok(head1 && head1 !== head0, `HEAD 应前进：${head0} -> ${head1}`)
  })

  it('快照规则：写后自检有 error 时不提交坏状态', () => {
    const head0 = gitHead(fx.kbRoot)
    // 重复定义 → 写后 diag 1 error；CLI 应回「未快照」且 HEAD 不动（冻结决策⑨，与 MCP 一致）
    const res = runCli([
      'write',
      'facts/重复.md',
      '--content',
      '<tscl id="k1">99</tscl>\n\n重复定义的常量。\n',
      '--lib',
      fx.lib,
    ])
    assert.equal(res.code, 0)
    assert.match(res.stdout, /未快照：写后自检有 error/)
    assert.match(res.stdout, /库状态: .*1 error/)
    assert.equal(gitHead(fx.kbRoot), head0, '坏的写后状态不该进历史')
    // 修掉：写回不重复的内容后，下一次写入会一并快照
    const fix = runCli(['write', 'facts/重复.md', '--content', '修好的正文。\n', '--mode', 'replace', '--lib', fx.lib])
    assert.equal(fix.code, 0)
    assert.match(fix.stdout, /快照: /)
    assert.ok(gitHead(fx.kbRoot) !== head0)
  })

  it('vcs 失败路径：未知动作 → 2；没有库 → 2', () => {
    const bad = runCli(['vcs', 'bogus'])
    assert.equal(bad.code, 2)
    assert.match(bad.stderr, /invalid choice/)
    const noLib = runCli(['vcs', 'status'], { cwd: fx.proj })
    assert.equal(noLib.code, 2)
    assert.match(noLib.stderr, /未指定库/)
  })
})

// ---------------------------------------------------------------- webui

describe('webui：动态 import 接线到 lib/webui.js', () => {
  it('起服务并打印与 Python 同构的横幅（端口 0 由系统分配）', async () => {
    const mod = await import('../lib/webui.js').catch(() => null)
    if (!mod || typeof mod.startWebui !== 'function') {
      // WebUI 工作流还没交付时，只验「干净失败」：退出码 1 + 明确说明
      const res = runCli(['webui', '--port', '0'])
      assert.equal(res.code, 1)
      assert.match(res.stderr, /lib\/webui\.js/)
      return
    }
    const fx = makeFixture()
    // 先建仓，才能核对「WebUI 任何请求都不 autosnap / 不改库」
    const init = runCli(['vcs', 'init', '--lib', fx.lib])
    assert.equal(init.code, 0)
    const head0 = gitHead(fx.kbRoot)
    assert.ok(head0, 'vcs init 后应有 HEAD')
    const proc = await startCli(['webui', '--port', '0'], {
      cwd: fx.proj,
      pattern: /NodeKB WebUI（只读星图，md 即库无编辑）→ http:\/\/127\.0\.0\.1:\d+\//,
    })
    try {
      const banner = proc.chunks.join('')
      assert.match(banner, /NodeKB WebUI（只读星图，md 即库无编辑）→ http:\/\/127\.0\.0\.1:\d+\/  Ctrl\+C 退出/)
      const url = banner.match(/http:\/\/127\.0\.0\.1:\d+/)[0]
      const res = await fetch(`${url}/api/list`)
      assert.equal(res.status, 200)
      const payload = await res.json()
      assert.equal(typeof payload.libraries, 'object')
      const kb = encodeURIComponent(fx.lib)
      for (const api of [
        `/api/graph?kb=${kb}`,
        `/api/tree?kb=${kb}`,
        `/api/toc?kb=${kb}&tid=root`,
        `/api/read?kb=${kb}&tid=doc:01-甲`,
        `/api/raw?kb=${kb}&tid=doc:01-甲`,
        `/api/search?kb=${kb}&q=踩坑`,
      ]) {
        const r = await fetch(url + api)
        assert.equal(r.status, 200, `API 失败：${api}`)
        await r.text()
      }
      const missing = await fetch(`${url}/api/read?kb=${kb}&tid=没有这个`)
      assert.ok(missing.status >= 400, '不存在的节点应当是 4xx')
      assert.equal(gitHead(fx.kbRoot), head0, 'WebUI 请求不该产生快照')
    } finally {
      proc.kill()
      fx.cleanup()
    }
  })

  it('失败：--port 非整数 → 退出码 2', () => {
    const res = runCli(['webui', '--port', 'abc'])
    assert.equal(res.code, 2)
    assert.match(res.stderr, /invalid int value/)
  })
})

// ---------------------------------------------------------------- 20261216-3-G 点开头语义

describe('20261216-3-G：点开头路径语义（保留解析器行为）', () => {
  it('点文件进 TOC / 可按 TID 读 / 真实引用不悬空；点目录仍不可见', () => {
    const fx = makeFixture({
      files: {
        '.hidden.md': '# 点文件\n\n点文件正文。\n',
        'doc/入口.md': '# 入口\n\n引用点文件 [[node=".hidden"]]。\n',
        '.draft/secret.md': '# 点目录\n\n不该被解析。\n',
      },
    })
    try {
      const toc = runCli(['read', '.', '--toc', '--lib', fx.lib])
      assert.equal(toc.code, 0, toc.stdout + toc.stderr)
      assert.ok(toc.stdout.includes('.hidden'))
      assert.ok(toc.stdout.includes('点文件'))
      assert.ok(!toc.stdout.includes('secret'))
      const rd = runCli(['read', '.hidden', '--lib', fx.lib])
      assert.equal(rd.code, 0, rd.stdout + rd.stderr)
      assert.match(rd.stdout, /点文件正文。/)
      const dg = runCli(['diag', '--lib', fx.lib])
      assert.equal(dg.code, 0, dg.stdout)
      const report = json(dg)
      assert.equal(report.exit_code, 0)
      assert.deepEqual(report.errors, [])
    } finally {
      fx.cleanup()
    }
  })

  it('点目录/点文件仍拒写且理由准确；.hidden/ 仍需 --allow-hidden', () => {
    const fx = makeFixture({ files: { 'doc/a.md': '# A\n\n正文。\n' } })
    try {
      const byDir = runCli(['write', '.draft/x.md', '--content', '# x\n\n正文\n', '--mode', 'create', '--lib', fx.lib])
      assert.equal(byDir.code, 2)
      assert.match(byDir.stderr, /路径里有以点开头的目录（「\.draft」在 \.draft\/x\.md 里）：解析器会跳过点目录/)
      assert.equal(fx.exists('.draft/x.md'), false)
      const byFile = runCli(['write', '.hidden.md', '--content', '# x\n\n正文\n', '--mode', 'create', '--lib', fx.lib])
      assert.equal(byFile.code, 2)
      assert.match(byFile.stderr, /文件名以点开头（「\.hidden\.md」在 \.hidden\.md 里）：解析器会照常解析点文件，但本项目约定知识库文件不以点开头/)
      assert.equal(fx.exists('.hidden.md'), false)
      const hidden = runCli(['write', 'todo/.hidden/002-x.md', '--content', '# 新归档\n\n新。\n', '--mode', 'create', '--lib', fx.lib])
      assert.equal(hidden.code, 2)
      assert.match(hidden.stderr, /在归档目录 \.hidden\/ 里，默认不写/)
      const ok = runCli(['write', 'todo/.hidden/002-x.md', '--content', '# 新归档\n\n新。\n', '--mode', 'create', '--allow-hidden', '--lib', fx.lib])
      assert.equal(ok.code, 0, ok.stdout + ok.stderr)
      assert.ok(fx.exists('todo/.hidden/002-x.md'))
    } finally {
      fx.cleanup()
    }
  })

  it('rename 点开头 new_name 仍拒绝（命名约定）；plan 点目标仍拒绝且零写入', () => {
    const fx = makeFixture({ files: { 'doc/a.md': '# A\n\n## 段\n\n正文。\n' } })
    try {
      const ren = runCli(['rename', 'doc/a.md', '.hidden', '--lib', fx.lib])
      assert.equal(ren.code, 2)
      assert.match(ren.stderr, /new_name 不能是 \. \/ \.\. 或以 \. 开头（知识库文件命名约定：文件名不以点开头）：「\.hidden」/)
      assert.ok(fx.exists('doc/a.md'))
      assert.ok(!fx.exists('doc/.hidden.md'))
      const planFile = path.join(fx.root, 'dot-plan.json')
      fs.writeFileSync(
        planFile,
        JSON.stringify({ ops: [{ op: 'split', from: 'doc/a', to: 'doc/.draft/new', nodes: ['doc:a:1'] }] }),
        'utf8',
      )
      const plan = runCli(['plan', planFile, '--lib', fx.lib, '--json'])
      assert.equal(plan.code, 2)
      const out = json(plan)
      assert.equal(out.status, 'rejected')
      assert.ok(
        out.errors.some((e) => e.includes('目录段不能以点开头（解析器会跳过点目录，规划器也不接受；.hidden/ 是归档目录，不参与结构手术）：「doc/.draft/new」')),
        out.errors.join('\n'),
      )
      assert.ok(!fx.exists('doc/.draft/new.md'))
      assert.match(fx.read('doc/a.md'), /正文。/)
    } finally {
      fx.cleanup()
    }
  })
})
