/**
 * WP02 结构手术纯 dry-run 回归测试。
 *
 * 覆盖：split 迁移段 TID 与引用重写；位置型 TID 漂移；显式节点稳定 TID 与父节点变化；
 * 嵌套显式节点拒绝与引用保留；围栏/行内代码示例不改；目标冲突/重复 TID 拒绝；
 * 计划后新增 error 拒绝；tscl 定义 owner 变化；CLI dry-run 零写入与临时副本清理。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'

import { formatPlan, planStructure, rewriteReferences } from '../lib/engine/plan.js'
import { json, makeFixture, norm, runCli } from '../testutil/cli.mjs'

const FILES = {
  'index.md': [
    '# 入口',
    '',
    '段一 [[node="doc:a:1"]]，段二 [[node="doc:a:2"]]，旧语法 [[doc:a:2]]，文件 [[node="doc:a"]]，定义 [[tscl="fact:x"]]，显式 [[node="fact:alpha"]]。',
    '',
  ].join('\n'),
  'doc/a.md': [
    '# 源文件',
    '',
    '<node name="fact:alpha" title="Alpha">',
    'alpha 正文，引用 [[node="doc:a:1"]]。',
    '</node>',
    '',
    '## 第一节',
    '',
    '第一节正文，引用 [[node="doc:b:1"]] 与 [[node="fact:alpha"]]。',
    '',
    '## 第二节',
    '',
    '第二节正文，定义如下：',
    '',
    '<tscl id="fact:x">见 [[node="doc:b:1"]]</tscl>',
    '',
    '代码示例：',
    '',
    '```md',
    '[[node="doc:a:2"]]',
    '```',
    '',
    '行内 `[[node="doc:a:2"]]` 不改。',
    '',
  ].join('\n'),
  'doc/b.md': [
    '# 目标',
    '',
    '## 目标节',
    '',
    '目标正文。',
    '',
  ].join('\n'),
}

function fixture(files = FILES) {
  return makeFixture({ files, prefix: 'nodekb-plan-' })
}

function tmpPlanDirs() {
  return new Set(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('nodekb-plan-')))
}

function snapshot(root) {
  const out = {}
  const walk = (dir, rel) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const r = rel ? `${rel}/${ent.name}` : ent.name
      if (ent.isDirectory()) walk(path.join(dir, ent.name), r)
      else out[r] = fs.readFileSync(path.join(dir, ent.name), 'utf8')
    }
  }
  walk(root, '')
  return out
}

describe('结构手术 dry-run：split', () => {
  it('拆出含 tscl 定义的段：TID 映射、owner 变化、引用重写，代码区示例不改', () => {
    const fx = fixture()
    try {
      const before = snapshot(fx.kbRoot)
      const r = planStructure(fx.kbRoot, {
        ops: [{ op: 'split', from: 'doc/a', to: 'doc/new', nodes: ['doc:a:2'], title: '新文件' }],
      })
      assert.equal(r.status, 'dry-run')
      assert.equal(r.dry_run, true)
      assert.equal(r.operators.length, 1)
      assert.equal(r.operators[0].to_tid, 'doc:new')
      assert.deepEqual(r.files.create, ['doc/new.md'])
      assert.deepEqual(r.files.modify, ['doc/a.md', 'index.md'])
      assert.deepEqual(r.files.delete, [])
      assert.equal(r.tid_map['doc:a:2'], 'doc:new:1')
      assert.equal(r.tid_map['doc:a:1'], undefined)
      assert.ok(r.tscl_definitions.owner_changes.some((x) => x.id === 'fact:x' && x.from === 'doc:a:2' && x.to === 'doc:new:1'))
      // 真实引用重写：index.md 的 node 与旧语法
      const indexRewrites = r.reference_rewrites.filter((x) => x.file === 'index.md')
      assert.ok(indexRewrites.some((x) => x.kind === 'node' && x.before === '[[node="doc:a:2"]]' && x.after === '[[node="doc:new:1"]]'))
      assert.ok(indexRewrites.some((x) => x.kind === 'legacy' && x.before === '[[doc:a:2]]' && x.after === '[[doc:new:1]]'))
      // 文件节点与 tscl 引用不变
      assert.equal(indexRewrites.some((x) => x.before.includes('doc:a"') && x.after.includes('doc:a"')), false)
      assert.equal(indexRewrites.some((x) => x.before.includes('tscl')), false)
      // 新文件里的围栏与行内代码示例不能改（否则会出现 doc/new.md 的重写条目）
      assert.deepEqual(r.reference_rewrites.filter((x) => x.file === 'doc/new.md'), [])
      // 计划后无新增 error
      assert.deepEqual(r.diagnostics.new_errors, [])
      assert.deepEqual(r.diagnostics.after.errors, [])
      // 真实库零写入
      assert.deepEqual(snapshot(fx.kbRoot), before)
      assert.equal(fx.exists('doc/new.md'), false)
      // 人读输出与机读不矛盾
      const text = formatPlan(r)
      assert.match(text, /结构手术 dry-run（未写入真实库）/)
      assert.match(text, /doc\/a\.md → doc\/new\.md/)
      assert.match(text, /doc:a:2 → doc:new:1/)
      assert.match(text, /新增 error：无/)
    } finally {
      fx.cleanup()
    }
  })

  it('拆出前面的段：位置型 TID 漂移与引用重写', () => {
    const fx = fixture()
    try {
      const r = planStructure(fx.kbRoot, {
        ops: [{ op: 'split', from: 'doc/a', to: 'doc/c', nodes: ['doc:a:1'], title: '拆出' }],
      })
      assert.equal(r.status, 'dry-run')
      assert.equal(r.tid_map['doc:a:1'], 'doc:c:1')
      assert.equal(r.tid_map['doc:a:2'], 'doc:a:1')
      const rw = r.reference_rewrites
      assert.ok(rw.some((x) => x.kind === 'node' && x.before === '[[node="doc:a:1"]]' && x.after === '[[node="doc:c:1"]]'))
      assert.ok(rw.some((x) => x.kind === 'node' && x.before === '[[node="doc:a:2"]]' && x.after === '[[node="doc:a:1"]]'))
      // 显式节点引用不变，且原节点留在源文件
      assert.equal(rw.some((x) => x.before.includes('fact:alpha')), false)
      assert.equal(r.stable_tids.includes('fact:alpha'), false)
      assert.deepEqual(r.diagnostics.new_errors, [])
      assert.ok(r.parent_changes.some((p) => p.tid === 'doc:c:1' && p.from === 'doc:a' && p.to === 'doc:c'))
    } finally {
      fx.cleanup()
    }
  })

  it('pointer=true 时源文件保留指针行', () => {
    const fx = fixture({
      'doc/solo.md': ['# 单篇', '', '## 唯一段', '', '正文。', ''].join('\n'),
    })
    try {
      const r = planStructure(fx.kbRoot, {
        ops: [{ op: 'split', from: 'doc/solo', to: 'doc/fork', nodes: ['doc:solo:1'], pointer: true }],
      })
      assert.equal(r.status, 'dry-run')
      assert.deepEqual(r.files.create, ['doc/fork.md'])
      assert.deepEqual(r.files.keep_pointer, ['doc/solo.md'])
      assert.ok(r.steps.some((s) => s.op === 'keep_pointer' && s.path === 'doc/solo.md'))
      assert.deepEqual(r.diagnostics.new_errors, [])
      assert.match(formatPlan(r), /保留指针 doc\/solo\.md/)
    } finally {
      fx.cleanup()
    }
  })

  it('拆空且 pointer=false 时删除源文件并映射文件 TID', () => {
    const fx = fixture({
      'doc/solo.md': ['# 单篇', '', '## 唯一段', '', '见 [[node="doc:b"]]。', ''].join('\n'),
      'doc/b.md': ['# 目标', '', '## 目标节', '', '正文。', ''].join('\n'),
      'index.md': '# 入口\n\n见 [[node="doc:solo"]]。\n',
    })
    try {
      const r = planStructure(fx.kbRoot, {
        ops: [{ op: 'split', from: 'doc/solo', to: 'doc/fork', nodes: ['doc:solo:1'] }],
      })
      assert.equal(r.status, 'dry-run')
      assert.deepEqual(r.files.delete, ['doc/solo.md'])
      assert.equal(r.tid_map['doc:solo'], 'doc:fork')
      assert.equal(r.tid_map['doc:solo:1'], 'doc:fork:1')
      assert.ok(r.reference_rewrites.some((x) => x.file === 'index.md' && x.before === '[[node="doc:solo"]]' && x.after === '[[node="doc:fork"]]'))
      assert.deepEqual(r.diagnostics.new_errors, [])
    } finally {
      fx.cleanup()
    }
  })
})

describe('结构手术 dry-run：move 与显式节点', () => {
  it('搬顶层显式节点：稳定 TID、父节点变化、不重写 tid/name', () => {
    const fx = fixture()
    try {
      const r = planStructure(fx.kbRoot, {
        ops: [{ op: 'move', node: 'fact:alpha', to: 'doc/b', after: 'doc:b:1' }],
      })
      assert.equal(r.status, 'dry-run')
      assert.ok(r.stable_tids.includes('fact:alpha'))
      assert.equal(r.tid_map['fact:alpha'], undefined)
      const pc = r.parent_changes.find((p) => p.tid === 'fact:alpha')
      assert.ok(pc)
      assert.equal(pc.from, 'doc:a')
      assert.equal(pc.to, 'doc:b')
      assert.equal(r.operators[0].position, 'after')
      assert.equal(r.operators[0].anchor, 'doc:b:1')
      assert.equal(r.reference_rewrites.some((x) => x.before.includes('fact:alpha')), false)
      assert.deepEqual(r.diagnostics.new_errors, [])
    } finally {
      fx.cleanup()
    }
  })

  it('嵌套显式节点不能单独搬；搬外层保留嵌套引用', () => {
    const fx = fixture({
      'doc/nest.md': [
        '# 嵌套',
        '',
        '<node name="outer" title="外">',
        '外正文，引用 [[node="inner"]]。',
        '<node name="inner" title="内">内正文</node>',
        '</node>',
        '',
        '## 段',
        '',
        '段正文。',
        '',
      ].join('\n'),
      'doc/b.md': '# 目标\n\n## 目标节\n\n目标正文。\n',
    })
    try {
      const rejected = planStructure(fx.kbRoot, { ops: [{ op: 'move', node: 'inner', to: 'doc/b' }] })
      assert.equal(rejected.status, 'rejected')
      assert.ok(rejected.errors.some((e) => /嵌套显式节点/.test(e)))
      assert.deepEqual(rejected.operators, [])

      const ok = planStructure(fx.kbRoot, { ops: [{ op: 'move', node: 'outer', to: 'doc/b' }] })
      assert.equal(ok.status, 'dry-run')
      assert.ok(ok.stable_tids.includes('outer'))
      assert.equal(ok.reference_rewrites.some((x) => x.before.includes('inner')), false)
      assert.deepEqual(ok.diagnostics.new_errors, [])
    } finally {
      fx.cleanup()
    }
  })
})

describe('结构手术 dry-run：拒绝条件', () => {
  it('目标已存在 / 目标是源文件本身 / 空计划 / 未知算子 均拒绝且不给部分计划', () => {
    const fx = fixture()
    try {
      const exists = planStructure(fx.kbRoot, {
        ops: [{ op: 'split', from: 'doc/a', to: 'doc/b', nodes: ['doc:a:1'] }],
      })
      assert.equal(exists.status, 'rejected')
      assert.ok(exists.errors.some((e) => /目标已存在/.test(e)))
      assert.deepEqual(exists.operators, [])
      assert.deepEqual(exists.files.create, [])

      const same = planStructure(fx.kbRoot, { ops: [{ op: 'move', node: 'doc:a:1', to: 'doc/a' }] })
      assert.equal(same.status, 'rejected')
      assert.ok(same.errors.some((e) => /目标文件不能是源文件本身/.test(e)))

      const empty = planStructure(fx.kbRoot, { ops: [] })
      assert.equal(empty.status, 'rejected')
      assert.ok(empty.errors.some((e) => /计划是空的/.test(e)))

      const unknown = planStructure(fx.kbRoot, { ops: [{ op: 'copy' }] })
      assert.equal(unknown.status, 'rejected')
      assert.ok(unknown.errors.some((e) => /未知的 op/.test(e)))
      assert.match(formatPlan(unknown), /已拒绝/)
    } finally {
      fx.cleanup()
    }
  })

  it('重复 TID / 目标 TID 冲突拒绝', () => {
    const fx = fixture({
      'doc/a.md': ['# A', '', '## 段', '', '<node name="dup">一</node>', '', '<node name="dup">二</node>', ''].join('\n'),
      'doc/b.md': ['# B', '', '## 段', '', '正文。', ''].join('\n'),
    })
    try {
      const dup = planStructure(fx.kbRoot, { ops: [{ op: 'move', node: 'dup', to: 'doc/b' }] })
      assert.equal(dup.status, 'rejected')
      assert.ok(dup.errors.some((e) => /重复/.test(e)))
    } finally {
      fx.cleanup()
    }
    const fx2 = fixture({
      'doc/a.md': ['# A', '', '## 段', '', '正文。', ''].join('\n'),
      'doc/b.md': ['# B', '', '<node name="doc:c">c</node>', ''].join('\n'),
    })
    try {
      const coll = planStructure(fx2.kbRoot, {
        ops: [{ op: 'split', from: 'doc/a', to: 'doc/c', nodes: ['doc:a:1'] }],
      })
      assert.equal(coll.status, 'rejected')
      assert.ok(coll.errors.some((e) => /重复 TID/.test(e)), coll.errors.join('\n'))
    } finally {
      fx2.cleanup()
    }
  })

  it('计划后诊断新增 error 时拒绝（重复 tscl 定义的 owner 变化暴露新冲突文案）', () => {
    const fx = fixture({
      'doc/a.md': ['# A', '', '## 段', '', '<tscl id="x">1</tscl>', ''].join('\n'),
      'doc/b.md': ['# B', '', '## 段二', '', '<tscl id="x">2</tscl>', ''].join('\n'),
    })
    try {
      const r = planStructure(fx.kbRoot, {
        ops: [{ op: 'split', from: 'doc/a', to: 'doc/c', nodes: ['doc:a:1'] }],
      })
      assert.equal(r.status, 'rejected')
      assert.ok(r.diagnostics.new_errors.length > 0, JSON.stringify(r.errors))
      assert.ok(r.errors.some((e) => /新增/.test(e)))
      assert.deepEqual(r.operators, [])
    } finally {
      fx.cleanup()
    }
  })

  it('引用或 parent 属性的旧目标在投影中没有去向时重写拒绝', () => {
    const oldNodes = new Map([['gone:folder', { tid: 'gone:folder', kind: 'folder' }]])
    const projNodes = new Map()
    const states = new Map([
      [
        'index.md',
        {
          rel: 'index.md',
          deleted: false,
          lines: [
            { text: '见 [[node="gone:folder"]]。' },
            { text: '<node name="x" parent="gone:folder">x</node>' },
          ],
        },
      ],
    ])
    const r = rewriteReferences({
      states,
      oldNodes,
      oldDefs: new Map(),
      projNodes,
      projDefs: new Map(),
      tidMap: new Map(),
    })
    assert.equal(r.rewrites.length, 0)
    assert.ok(r.errors.some((e) => /无法安全映射引用 \[\[node="gone:folder"\]\]/.test(e)), r.errors.join('\n'))
    assert.ok(r.errors.some((e) => /无法安全映射 parent 属性/.test(e)), r.errors.join('\n'))
  })
})

describe('结构手术 dry-run：点开头目标拒绝', () => {
  it('点目录段被拒绝（理由准确），真实库零写入', () => {
    const fx = fixture()
    try {
      const before = snapshot(fx.kbRoot)
      const r = planStructure(fx.kbRoot, {
        ops: [{ op: 'split', from: 'doc/a', to: 'doc/.draft/new', nodes: ['doc:a:2'], title: '新文件' }],
      })
      assert.equal(r.status, 'rejected')
      assert.ok(
        r.errors.some((e) =>
          e.includes('目录段不能以点开头（解析器会跳过点目录，规划器也不接受；.hidden/ 是归档目录，不参与结构手术）：「doc/.draft/new」'),
        ),
        r.errors.join('\n'),
      )
      assert.deepEqual(snapshot(fx.kbRoot), before)
      assert.equal(fx.exists('doc/.draft/new.md'), false)
    } finally {
      fx.cleanup()
    }
  })

  it('点文件名被拒绝（命名约定），真实库零写入', () => {
    const fx = fixture()
    try {
      const before = snapshot(fx.kbRoot)
      const r = planStructure(fx.kbRoot, {
        ops: [{ op: 'split', from: 'doc/a', to: '.hidden.md', nodes: ['doc:a:2'] }],
      })
      assert.equal(r.status, 'rejected')
      assert.ok(
        r.errors.some((e) => e.includes('文件名不能以点开头（知识库文件命名约定，规划器不接受）：「.hidden.md」')),
        r.errors.join('\n'),
      )
      assert.deepEqual(snapshot(fx.kbRoot), before)
      assert.equal(fx.exists('.hidden.md'), false)
    } finally {
      fx.cleanup()
    }
  })
})

describe('结构手术 dry-run：CLI 入口', () => {
  it('plan 命令只暴露 dry-run、JSON/人读一致、退出码正确、零写入且临时副本清理', () => {
    const fx = fixture()
    try {
      const before = snapshot(fx.kbRoot)
      const planFile = path.join(fx.root, 'plan.json')
      const plan = { ops: [{ op: 'split', from: 'doc/a', to: 'doc/new', nodes: ['doc:a:2'], title: '新文件' }] }
      fs.writeFileSync(planFile, JSON.stringify(plan), 'utf8')

      const tmpBefore = tmpPlanDirs()
      const res = runCli(['plan', planFile, '--lib', fx.lib, '--json'])
      assert.equal(res.code, 0, res.stderr)
      const out = json(res)
      assert.equal(out.status, 'dry-run')
      assert.equal(out.dry_run, true)
      assert.deepEqual(out.files.create, ['doc/new.md'])
      assert.equal(fx.exists('doc/new.md'), false)
      assert.deepEqual(snapshot(fx.kbRoot), before)

      const human = runCli(['plan', planFile, '--lib', fx.lib])
      assert.equal(human.code, 0, human.stderr)
      assert.match(human.stdout, /结构手术 dry-run（未写入真实库）/)
      assert.match(human.stdout, /新增 error：无/)

      // stdin 支持
      const stdin = runCli(['plan', '-', '--lib', fx.lib, '--json'], { input: JSON.stringify(plan) })
      assert.equal(stdin.code, 0, stdin.stderr)
      assert.equal(json(stdin).status, 'dry-run')

      // 拒绝路径退出码 2
      const bad = runCli(['plan', '-', '--lib', fx.lib], { input: JSON.stringify({ ops: [] }) })
      assert.equal(bad.code, 2)
      assert.match(bad.stdout, /已拒绝/)

      // 不存在 apply/execute 逃生口
      for (const flag of ['--apply', '--execute']) {
        const esc = runCli(['plan', planFile, '--lib', fx.lib, flag])
        assert.equal(esc.code, 2)
        assert.match(esc.stderr, /unrecognized arguments/)
      }

      // 临时副本已清理
      const leftover = [...tmpPlanDirs()].filter((n) => !tmpBefore.has(n))
      assert.deepEqual(leftover, [])
      // 命令列表只多出 plan
      const help = runCli(['--help'])
      assert.match(help.stdout, /plan/)
    } finally {
      fx.cleanup()
    }
  })
})
