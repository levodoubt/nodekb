/**
 * WebUI 真实 HTTP 验收（`node --test`）。
 *
 * 覆盖：7 个 API 的正常 / hidden / 错误参数；单页 HTML 与零外部资源；静态路径 404；
 * 夹具结构（嵌套文件夹、显式 <node>、`##` 段、<tscl>、悬空引用、归档文件/目录、中文路径）；
 * 读路径零写入（git HEAD 与工作树不变）。迁移期曾与 Python `kb/webui.py` 逐字节对拍（历史证据在 `.work/parity-logs/`），
 * 当前这组测试只启动 JS 服务，不依赖 Python。
 *
 * 夹具由 `testutil/webui.mjs` 提供（临时目录，测试后清理）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { after, before, describe, it } from 'node:test'

import { PAGE_PATH, startWebui } from '../lib/webui.js'
import * as H from '../testutil/webui.mjs'

const JSON_CT = 'application/json; charset=utf-8'

/** 夹具库根目录（绝对路径，正斜杠形式，工程内 source/链接都是这种形状）。 */
let posixKb = ''
let fx
let app
let url

/** 断言两段文本完全一致，失败时指出首个差异位置。 */
function eqText(actual, expected, label) {
  if (actual === expected) return
  const n = Math.min(actual.length, expected.length)
  let i = 0
  while (i < n && actual[i] === expected[i]) i += 1
  const lo = Math.max(0, i - 40)
  const hi = i + 80
  assert.fail(
    `${label}: 第 ${i} 个字符起不同（长度 ${actual.length} vs ${expected.length}）\n` +
      `  实际: ${JSON.stringify(actual.slice(lo, hi))}\n` +
      `  期望: ${JSON.stringify(expected.slice(lo, hi))}`,
  )
}

/** `GET url`，断言状态码与 Content-Type 后返回响应。 */
async function expectOk(p, { status = 200, ct = JSON_CT } = {}) {
  const r = await H.httpGet(url, { path: p })
  assert.equal(r.status, status, `${p} 状态码`)
  if (ct) assert.equal(r.headers['content-type'], ct, `${p} Content-Type`)
  return r
}

/** 带 `kb=<夹具>` 的 API 请求。 */
function api(name, params = {}, opts) {
  const q = H.qs({ kb: fx.nodekb, ...params })
  return expectOk(`/api/${name}?${q}`, opts)
}

describe('WebUI', () => {
  before(async () => {
    fx = H.makeFixture()
    H.initFixtureGit(fx.root) // 有提交、无改动，供「读路径零写入」验证
    posixKb = fx.nodekb.replace(/\\/g, '/')
    app = await startWebui({ port: 0, quiet: true }) // port 0 → 随机端口
    assert.ok(app.port > 0, 'port 0 应回报实际端口')
    assert.equal(app.server.address().address, '127.0.0.1', '默认只绑 127.0.0.1')
    assert.equal(app.url, `http://127.0.0.1:${app.port}/`)
    url = app.url
  })

  after(async () => {
    if (app) await app.close()
    if (fx) fx.cleanup()
  })

  // ── 页面与静态路径 ────────────────────────────────────────────────
  it('GET / 返回单页 HTML，且不依赖任何外部资源', async () => {
    const r = await expectOk('/', { ct: 'text/html; charset=utf-8' })
    const html = r.text
    eqText(html, fs.readFileSync(PAGE_PATH, 'utf8'), '页面正文应与 lib/webui.html 一致')
    for (const needle of [
      '<!doctype html>',
      '<title>NodeKB · 星图</title>',
      'id="graph"',
      'id="tree"',
      'id="panel"',
      'id="search"',
      'id="count"',
      'id="lib-select"',
      'id="btn-fitall"',
      'id="sl-hgap"',
    ]) {
      assert.ok(html.includes(needle), `页面缺少 ${needle}`)
    }
    assert.ok(!/https?:\/\//.test(html), '页面不得包含外部 URL')
    assert.ok(!/<script[^>]+\bsrc=/i.test(html), '页面不得引用外部脚本')
    assert.ok(!/<link[^>]+\bhref=/i.test(html), '页面不得引用外部样式表')
  })

  it('GET /favicon.ico 是 204 空体', async () => {
    const r = await expectOk('/favicon.ico', { status: 204, ct: null })
    assert.equal(r.text, '')
  })

  it('未知路径与静态路径都是 404「未知路径」', async () => {
    for (const p of ['/index.html', '/api/', '/api/list/', '/static/app.js', '/api/nope']) {
      const r = await expectOk(p, { status: 404 })
      assert.deepEqual(r.json, { error: `未知路径: ${p}` })
    }
  })

  // ── /api/list ────────────────────────────────────────────────────
  it('GET /api/list 返回注册表里的库（结构同 Python）', async () => {
    const r = await expectOk('/api/list')
    assert.ok(r.json && typeof r.json === 'object', '应为 JSON 对象')
    assert.deepEqual(Object.keys(r.json), ['libraries'])
    assert.equal(typeof r.json.libraries, 'object')
    assert.ok(!Array.isArray(r.json.libraries))
  })

  // ── /api/tree ────────────────────────────────────────────────────
  it('GET /api/tree 返回 17 个节点（含 root）与正确的树形', async () => {
    const { json } = await api('tree')
    assert.deepEqual(Object.keys(json), ['tree', 'total'])
    assert.equal(json.total, 17)
    assert.equal(json.tree.tid, 'root')
    assert.equal(json.tree.title, '.nodekb')
    assert.equal(json.tree.type, 'root')
    assert.equal(json.tree.source, '')
    // root 子节点按 (sort, tid)：归档目录 / 根文件 / 文件夹
    assert.deepEqual(
      json.tree.children.map((c) => c.tid),
      ['archived', 'readme', 'doc', 'facts', 'oldfolder', '文档'],
    )
    const byTid = new Map()
    const walk = (n) => {
      byTid.set(n.tid, n)
      for (const c of n.children) walk(c)
    }
    walk(json.tree)
    assert.equal(byTid.size, 17)
    const kids = (tid) => byTid.get(tid).children.map((c) => c.tid)
    assert.deepEqual(kids('doc'), ['doc:01-a', 'doc:02-b', 'doc:03-explicit'])
    assert.deepEqual(kids('doc:02-b'), ['doc:02-b:1', 'doc:02-b:2']) // `##` 段
    assert.deepEqual(kids('doc:03-explicit'), ['fact:alpha', 'fact:beta']) // 显式 <node>
    assert.deepEqual(kids('facts'), ['facts:consts'])
    assert.deepEqual(kids('oldfolder'), ['oldfolder:inner']) // 整目录归档
    assert.deepEqual(kids('文档'), ['文档:说明']) // 中文路径
    assert.equal(byTid.get('archived').title, '归档文')
    assert.equal(byTid.get('doc:02-b:1').title, '背景')
    assert.equal(byTid.get('fact:beta').title, 'fact:beta')
    assert.equal(byTid.get('doc:02-b:1').source, `${posixKb}/doc/02-b.md#L3`)
    assert.equal(byTid.get('readme').source, `${posixKb}/README.md#L1-L3`)
    assert.equal(byTid.get('archived').source, `${posixKb}/.hidden/archived.md#L1-L3`)
  })

  // ── /api/graph ───────────────────────────────────────────────────
  it('GET /api/graph 的 nodes 不含 root，nchar 按字符数', async () => {
    const { json } = await api('graph')
    assert.deepEqual(Object.keys(json), ['nodes', 'edges'])
    assert.equal(json.nodes.length, 16)
    assert.ok(json.nodes.every((n) => n.tid !== 'root'), '不应出现 root')
    assert.ok(!json.nodes.some((n) => n.tid === 'ghost:x'), '悬空引用不应成为节点')
    assert.ok(!json.nodes.some((n) => n.tid === 'k1'), 'tscl 定义不应成为节点')
    for (const n of json.nodes) {
      assert.deepEqual(Object.keys(n), ['tid', 'title', 'name', 'type', 'kind', 'nchar'], `${n.tid} 字段`)
      assert.equal(n.name, n.title)
      assert.ok(['folder', 'file', 'section', 'node'].includes(n.kind), `${n.tid} kind`)
    }
    const nchar = new Map(json.nodes.map((n) => [n.tid, n.nchar]))
    assert.equal(nchar.get('readme'), 50)
    assert.equal(nchar.get('doc:01-a'), 90)
    assert.equal(nchar.get('doc:02-b'), 0)
    assert.equal(nchar.get('doc:02-b:1'), 28)
    assert.equal(nchar.get('fact:alpha'), 32)
    assert.equal(nchar.get('fact:beta'), 10)
    assert.equal(nchar.get('facts:consts'), 30)
    assert.equal(nchar.get('文档:说明'), 33)
    assert.equal(nchar.get('doc:03-explicit'), 0)
  })

  it('GET /api/graph 的 edges = 10 条 r:p + 8 条 r:ref（去重、无悬空/tscl/自环）', async () => {
    const { json } = await api('graph')
    const got = json.edges.map((e) => `${e.s}->${e.t}:${e.r}`).sort()
    assert.deepEqual(Object.keys(json.edges[0]), ['s', 't', 'r'])
    const want = [
      // r:p 父子边（root 的子节点不产生边）
      'doc->doc:01-a:p',
      'doc->doc:02-b:p',
      'doc->doc:03-explicit:p',
      'doc:02-b->doc:02-b:1:p',
      'doc:02-b->doc:02-b:2:p',
      'doc:03-explicit->fact:alpha:p',
      'doc:03-explicit->fact:beta:p',
      'facts->facts:consts:p',
      'oldfolder->oldfolder:inner:p',
      '文档->文档:说明:p',
      // r:ref 引用边（同一节点内重复引用合并成一条）
      'archived->doc:01-a:r',
      'doc:01-a->doc:02-b:r',
      'doc:02-b:1->doc:01-a:r',
      'doc:02-b:2->fact:alpha:r',
      'fact:alpha->doc:01-a:r',
      'readme->doc:01-a:r',
      'readme->doc:02-b:r',
      '文档:说明->doc:01-a:r',
    ].sort()
    assert.deepEqual(got, want)
    assert.equal(json.edges.filter((e) => e.r === 'p').length, 10)
    assert.equal(json.edges.filter((e) => e.r === 'r').length, 8)
    assert.ok(json.edges.every((e) => e.s !== e.t), '不应有自环')
    assert.ok(!json.edges.some((e) => e.t === 'ghost:x' || e.t === 'k1'), '不应有悬空/tscl 边')
  })

  it('hidden=1 不改动 graph 的节点/边集合', async () => {
    const a = await api('graph')
    const b = await api('graph', { hidden: 1 })
    eqText(b.text, a.text, 'graph 忽略 hidden')
  })

  // ── /api/toc ─────────────────────────────────────────────────────
  it('GET /api/toc?tid=root 逐行正确（整支/折叠/隐藏标记）', async () => {
    const { json } = await api('toc', { tid: 'root' })
    assert.deepEqual(Object.keys(json), ['tid', 'lines'])
    assert.equal(json.tid, 'root')
    eqText(json.lines.join('\n'), [
      '- root · .nodekb · 0 字符 · 整支 253 字符',
      '  - readme · 测试知识库 · 46 字符（原文 50）',
      '  - doc · doc · 0 字符 · 整支 169 字符',
      '    - doc:01-a · 甲文 · 75 字符（原文 90）',
      '    - doc:02-b · 乙文 · 0 字符 · 整支 64 字符',
      '      （2 个子节未展开：继续用 kb_read target=doc:02-b mode=toc）',
      '    - doc:03-explicit · 显式节点文件 · 0 字符 · 整支 30 字符',
      '      （1 个子节未展开：继续用 kb_read target=doc:03-explicit mode=toc）',
      '  - facts · facts · 0 字符 · 整支 9 字符',
      '    - facts:consts · 常量 · 9 字符（原文 30）',
      '  - 文档 · 文档 · 0 字符 · 整支 31 字符',
      '    - 文档:说明 · 中文标题 · 31 字符（原文 33）',
    ].join('\n'), 'toc root')
  })

  it('GET /api/toc 的空 tid 等同 root，指定 tid 只展开该支', async () => {
    const rootText = (await api('toc', { tid: 'root' })).text
    eqText((await api('toc', { tid: '' })).text, rootText, 'tid= 空值等同 root')

    const { json } = await api('toc', { tid: 'doc:02-b' })
    assert.equal(json.tid, 'doc:02-b')
    assert.deepEqual(json.lines, [
      '- doc:02-b · 乙文 · 0 字符 · 整支 64 字符',
      '  - doc:02-b:1 · 背景 · 26 字符（原文 28）',
      '  - doc:02-b:2 · 细节 · 38 字符（原文 29）',
    ])
  })

  it('GET /api/toc 的 hidden=1 才列出隐藏节点', async () => {
    const off = await api('toc', { tid: 'oldfolder' })
    assert.deepEqual(off.json.lines, ['- oldfolder · oldfolder · 0 字符 · 隐藏'])
    const on = await api('toc', { tid: 'oldfolder', hidden: 1 })
    assert.deepEqual(on.json.lines, [
      '- oldfolder · oldfolder · 0 字符 · 整支 7 字符 · 隐藏',
      '  - oldfolder:inner · 内页 · 7 字符 · 隐藏',
    ])
  })

  it('GET /api/toc 不存在的 tid → 404', async () => {
    await api('toc', { tid: 'nope' }, { status: 404, ct: JSON_CT })
    const r = await api('toc', { tid: 'nope' }, { status: 404 })
    assert.deepEqual(r.json, { error: '未找到节点: nope' })
  })

  // ── /api/read ────────────────────────────────────────────────────
  it('GET /api/read?tid=<文件> 渲染整支（链接用绝对路径）', async () => {
    const { json } = await api('read', { tid: 'doc:02-b' })
    assert.deepEqual(Object.keys(json), ['tid', 'title', 'type', 'source', 'text'])
    assert.equal(json.tid, 'doc:02-b')
    assert.equal(json.title, '乙文')
    assert.equal(json.type, 'doc')
    assert.equal(json.source, `${posixKb}/doc/02-b.md#L1-L9`)
    eqText(
      json.text,
      '# 乙文\n\n\n\n## 背景\n\n背景正文，引用 [甲文](' +
        `${posixKb}/doc/01-a.md)。\n\n## 细节\n\n细节正文，引 [Alpha 事实](${posixKb}/doc/03-explicit.md)。`,
      'read doc:02-b',
    )
  })

  it('GET /api/read&node=1 只读节点自身正文', async () => {
    const { json } = await api('read', { tid: 'doc:02-b', node: 1 })
    assert.equal(json.text, '')
    assert.equal(json.title, '乙文')
  })

  it('GET /api/read 读隐藏节点本身不受 hidden 影响', async () => {
    const { json } = await api('read', { tid: 'fact:beta' })
    assert.equal(json.tid, 'fact:beta')
    assert.equal(json.title, 'fact:beta')
    assert.equal(json.text, '# fact:beta\n\nbeta 隐藏正文。')
    const on = await api('read', { tid: 'fact:beta', hidden: 'yes' })
    eqText(on.json.text, json.text, 'hidden=yes 与默认对单节点一致')
  })

  it('GET /api/read 的 hidden=1 展开归档目录里的子节点', async () => {
    const off = await api('read', { tid: 'oldfolder' })
    assert.equal(off.json.text, '# oldfolder\n\n')
    const on = await api('read', { tid: 'oldfolder', hidden: 1 })
    eqText(on.json.text, '# oldfolder\n\n\n\n## 内页\n\n旧文件夹正文。', 'oldfolder hidden=1')
  })

  it('GET /api/read 中文路径与 UTF-8 内容往返', async () => {
    const { json } = await api('read', { tid: '文档:说明' })
    assert.equal(json.tid, '文档:说明')
    assert.equal(json.title, '中文标题')
    assert.equal(json.type, '文档')
    assert.equal(json.source, `${posixKb}/文档/说明.md#L1-L3`)
    eqText(
      json.text,
      `# 中文标题\n\n中文正文：甲乙丙丁。引用 [甲文](${posixKb}/doc/01-a.md)。`,
      'read 中文',
    )
  })

  // ── /api/raw ─────────────────────────────────────────────────────
  it('GET /api/raw 返回元信息原文（段节点 sort 为行号）', async () => {
    const { json } = await api('raw', { tid: 'doc:02-b:1' })
    assert.deepEqual(json, {
      tid: 'doc:02-b:1',
      type: 'doc',
      title: '背景',
      parent_tid: 'doc:02-b',
      sort: 3,
      source: `${posixKb}/doc/02-b.md#L3`,
      content: '背景正文，引用 [[node="doc:01-a"]]。',
    })
    assert.ok(!('hidden' in json), 'raw 不带 hidden 字段')
  })

  it('GET /api/raw 显示显式 <node> 的 parent/sort/content；root 可读', async () => {
    const beta = await api('raw', { tid: 'fact:beta' })
    assert.deepEqual(beta.json, {
      tid: 'fact:beta',
      type: 'doc',
      title: 'fact:beta',
      parent_tid: 'doc:03-explicit',
      sort: 7,
      source: `${posixKb}/doc/03-explicit.md#L7`,
      content: 'beta 隐藏正文。',
    })
    const root = await api('raw', { tid: 'root' })
    assert.equal(root.json.tid, 'root')
    assert.equal(root.json.type, 'root')
    assert.equal(root.json.content, '')
  })

  // ── /api/search ──────────────────────────────────────────────────
  it('GET /api/search 命中与 snippet（链接为库内相对路径）', async () => {
    const { json } = await api('search', { q: '引用' })
    assert.deepEqual(Object.keys(json), ['total', 'count', 'offset', 'hits'])
    assert.equal(json.total, 4)
    assert.equal(json.count, 4)
    assert.equal(json.offset, 0)
    assert.deepEqual(json.hits.map((h) => h.tid), ['doc:02-b', 'fact:alpha', '文档:说明', 'readme'])
    assert.deepEqual(json.hits[0], {
      tid: 'doc:02-b',
      ref: 'doc:02-b:1',
      positional: true,
      hidden: false,
      type: 'doc',
      title: '背景',
      source: `${posixKb}/doc/02-b.md#L3`,
      snippet: '背景正文，引用 [甲文](doc/01-a.md)。',
    })
    assert.equal(json.hits[3].type, 'root') // 根目录下的文件继承 root 类型
    assert.ok(json.hits.every((h) => h.snippet.includes('引用')))
  })

  it('GET /api/search 的 hidden=1 才搜到归档正文', async () => {
    assert.equal((await api('search', { q: '归档' })).json.total, 0)
    const on = await api('search', { q: '归档', hidden: 1 })
    assert.equal(on.json.total, 1)
    assert.equal(on.json.hits[0].tid, 'archived')
    assert.equal(on.json.hits[0].hidden, true)
    assert.equal((await api('search', { q: '内页' })).json.total, 0)
    assert.equal((await api('search', { q: '内页', hidden: 1 })).json.total, 1)
  })

  it('GET /api/search 的 q/type/limit/offset 参数语义同 Python', async () => {
    const blank = await api('search', { q: '' })
    assert.deepEqual(blank.json, { count: 0, hits: [] }) // 空查询的响应只有两个键
    assert.deepEqual((await api('search', { q: '   ' })).json, { count: 0, hits: [] })
    // 没给 q 参数同样走「空查询」分支（返回体没有 total/offset）
    assert.deepEqual((await api('search', {})).json, { count: 0, hits: [] })

    const one = await api('search', { q: '引用', limit: 1 })
    assert.equal(one.json.count, 1)
    assert.equal(one.json.total, 4)
    assert.equal(one.json.hits[0].tid, 'doc:02-b')
    const second = await api('search', { q: '引用', limit: 1, offset: 1 })
    assert.equal(second.json.offset, 1)
    assert.equal(second.json.count, 1)
    assert.equal(second.json.hits[0].tid, 'fact:alpha')
    // Python 是切片语义：limit=-1 → rows[:-1]
    assert.equal((await api('search', { q: '引用', limit: -1 })).json.count, 3)
    // limit 上限 200 仍照常返回；offset 超过总数就是空
    assert.equal((await api('search', { q: '引用', limit: 9999 })).json.count, 4)
    assert.equal((await api('search', { q: '引用', offset: 50 })).json.count, 0)

    const typed = await api('search', { q: '引用', type: '文档' })
    assert.deepEqual(typed.json.hits.map((h) => h.tid), ['文档:说明'])
    assert.equal((await api('search', { q: '引用', type: 'nosuch' })).json.total, 0)

    const zh = await api('search', { q: '甲乙丙丁' })
    assert.deepEqual(zh.json.hits.map((h) => h.tid), ['文档:说明'])
    assert.ok(zh.json.hits[0].snippet.includes('中文正文：甲乙丙丁。'))
  })

  // ── 错误路径 ─────────────────────────────────────────────────────
  it('缺少 kb → 400；未知库/坏 limit/缺目录 → 500 且错误体一致', async () => {
    const noKb = await expectOk('/api/graph', { status: 400 })
    assert.deepEqual(noKb.json, { error: '缺少 kb 参数（库注册名，/api/list 查看）' })
    assert.deepEqual((await expectOk('/api/graph?kb=', { status: 400 })).json, noKb.json)

    const unknown = await expectOk('/api/graph?kb=no-such-lib-xyzzy', { status: 500 })
    assert.deepEqual(unknown.json, {
      error:
        "'未注册的库: no-such-lib-xyzzy（用 kb register <名称> <技能目录> 或传 .nodekb 路径）'",
    })

    const badLimit = await expectOk(`/api/search?${H.qs({ kb: fx.nodekb, q: 'x', limit: 'abc' })}`, {
      status: 500,
    })
    assert.deepEqual(badLimit.json, { error: "invalid literal for int() with base 10: 'abc'" })

    const missing = await expectOk('/api/graph?kb=C:/definitely/missing/lib', { status: 500 })
    assert.ok(missing.json.error.startsWith('库目录不存在: '), missing.json.error)
    assert.ok(missing.json.error.includes('C:/definitely/missing/lib'), missing.json.error)
  })

  it('非 GET 请求 → 501（http.server 风格错误页）', async () => {
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const r = await H.httpGet(url, { method, path: '/api/list' })
      assert.equal(r.status, 501, method)
      assert.ok(r.text.includes(`Unsupported method ('${method}')`), `${method} 错误页应说明不支持`)
      assert.ok(r.text.includes('<!DOCTYPE HTML>'), `${method} 应是 HTML 错误页`)
    }
  })

  it('startWebui 可重复启动/关闭（close 幂等，端口可复用）', async () => {
    const first = await startWebui({ port: 0, quiet: true })
    const port = first.port
    await first.close()
    await first.close() // 幂等
    const second = await startWebui({ port, quiet: true })
    try {
      assert.equal(second.port, port)
      const r = await H.httpGet(second.url)
      assert.equal(r.status, 200)
    } finally {
      await second.close()
    }
  })

  // ── 只读 ─────────────────────────────────────────────────────────
  it('全部读请求前后 git HEAD 与工作树不变（不 autosnap、不写库）', () => {
    assert.equal(H.gitRun(fx.root, ['rev-parse', 'HEAD']), H.gitRun(fx.root, ['rev-list', '--max-parents=0', 'HEAD']))
    assert.equal(H.gitRun(fx.root, ['rev-list', '--count', 'HEAD']), '1')
    assert.equal(H.gitRun(fx.root, ['status', '--porcelain']), '')
  })
})
